'use strict'
// EXTERNAL LIVENESS SUPERVISOR - pure decision core + thin stdlib I/O (REDESIGN §8, layer d).
//
// run.js is the out-of-process parent of main.js. It looks after a PROCESS THAT HANGS (its event loop stands: no watchdog inside
// can catch that, being on the same loop) or that never gets into the world. run.js polls two
// out-of-band signals (the heartbeat FILE main.js writes every 5s, and a cheap GET /health) and feeds them to `decide`, which
// returns one of ok / grace / kill / kill-suppressed; kill = child.kill() -> run.js's exit handler restarts with its backoff.
//
// A BODY THAT DOES NOT MOVE IS NOT ASKED ABOUT HERE: it stands still for hours with nothing to build, or because the operator stopped
// it, and from outside that looks like a wedge - a check for it stopped the bot four times in twenty minutes while it rightly sat a night out
// (2026-08-25). The bot minds its own body (main.js relogs after 30s of unbroken pinning).
//
// House style (route-mem.js / arbiter.js): the decision core is PURE - no bot, no timers, no
// sockets, `now` injected (no Date.now() inside decide, mirroring arbiter's testability). Only
// the three I/O helpers touch fs/http, stdlib only. No side effects at require time.
//
// SAFETY: the supervisor's only verb is child.kill(). It never pauses: that is the operator's word (commands.js), and nobody
// would lift one given from here. Everything is bounded: one kill / 10 min (unless the child exits on its own), streaks of
// polls, 5s probe timeout, 120s startup grace, every intervention logged.

const fs = require('fs')
const path = require('path')
const http = require('http')

// ---- CONSTANTS (every tunable a named export so the test pins them) -----------------
const T = {
  POLL_MS: 15000, //            ladder cadence (§8.2)
  HB_STALE_MS: 90000, //        heartbeat file silent (its t older than this) -> kill class
  START_GRACE_MS: 120000, //    no verdicts right after (re)start - login/auth/device-code
  KILL_COOLDOWN_MS: 600000, //  >= 10 min between supervisor kills (§8.2 item 4)
  PROBE_TIMEOUT_MS: 5000, //    GET /health hard timeout
  DOWN_POLLS_KILL: 3, //        probe down 3 consecutive polls (~45s) -> kill
  OFFLINE_POLLS_KILL: 4 //     consecutive polls with hb.connected === false (not in the world yet) before restarting
}

// ---- freshState: the threaded supervisor state -------------------------------------
function freshState (now) {
  return {
    startedAt: now,
    lastKillAt: 0,
    downPolls: 0,
    offlinePolls: 0
  }
}

// ---- decide: the PURE liveness ladder (§8.2) ---------------------------------------
// hb    : parsed heartbeat object (§2.1 shape) or null (missing/unreadable/STATE_HISTORY=0).
//         null is NEVER stale - it just means "no heartbeat signal".
// probe : 'ok' | 'down'. ANY HTTP response (incl. 500) = 'ok' (event loop is alive);
//         timeout / refused / socket error = 'down'.
// now   : ms epoch (injected).
// st    : threaded state (mutated + returned every call; caller stores r.st).
// returns { action, st, why? }.
function decide (hb, probe, now, st) {
  // 1. Startup grace - no verdicts: a LEFTOVER stale heartbeat from before a restart is harmless (a fresh write lands ~5s in).
  if (now - st.startedAt < T.START_GRACE_MS) {
    st.downPolls = 0
    st.offlinePolls = 0
    return { action: 'grace', st }
  }

  // 2. Down-streak (probe silence).
  if (probe === 'down') st.downPolls++
  else st.downPolls = 0

  // 3. OFFLINE-streak: up and answering, and not in the world. It covers a login that hangs, and only that: `connected` is
  //    !!bot.entity (main.js), never cleared once the body has spawned. A connection lost later ends the process by itself - the
  //    library, from the server's first keep-alive on, gives a silent one 60s (checkTimeoutInterval) and at most 30s more to close, and main.js exits on 'end'.
  const offline = probe === 'ok' && hb != null && hb.connected === false
  if (offline) st.offlinePolls = (st.offlinePolls || 0) + 1
  else st.offlinePolls = 0

  // 4. Kill class: a stale heartbeat (a live file whose t stopped advancing; null hb is never stale), sustained probe silence, or an offline streak.
  const stale = hb != null && typeof hb.t === 'number' && now - hb.t > T.HB_STALE_MS
  if (stale || st.downPolls >= T.DOWN_POLLS_KILL || st.offlinePolls >= T.OFFLINE_POLLS_KILL) {
    const why = stale ? 'heartbeat-stale' : (st.downPolls >= T.DOWN_POLLS_KILL ? 'probe-silent' : 'offline-streak')
    if (st.lastKillAt > 0 && now - st.lastKillAt < T.KILL_COOLDOWN_MS) {
      // Rate-limited: do NOT reset counters - re-evaluated next poll so a crash-looping bug
      // surfaces in the log instead of masking itself.
      return { action: 'kill-suppressed', st, why }
    }
    st.lastKillAt = now
    st.downPolls = 0
    st.offlinePolls = 0
    return { action: 'kill', st, why }
  }

  // 5. Nothing to do.
  return { action: 'ok', st }
}

// ---- I/O helpers (stdlib only; each independently testable) -------------------------

// Read + parse the heartbeat file. Any throw (missing / unreadable / garbage / STATE_HISTORY=0
// absent) -> null. No caching.
function readHeartbeat (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

// GET /health with a hard timeout. ANY response (any status incl. 500) proves the event loop
// is alive -> 'ok'. Timeout / connection refused / socket error -> 'down'. Never rejects.
function probeHealth (host, port, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const req = http.get({ host, port, path: '/health', timeout: timeoutMs || T.PROBE_TIMEOUT_MS }, (res) => {
      res.on('data', () => {}) // consume + discard
      res.on('end', () => finish('ok'))
      res.on('error', () => finish('ok')) // we already have a response - loop is alive
      res.resume()
    })
    req.on('timeout', () => { try { req.destroy() } catch {}; finish('down') })
    req.on('error', () => finish('down'))
  })
}

// Append one intervention as a JSON line to logs/supervisor.log. Same defensive shape as
// loghistory.appendSample: recreate a vanished logs/ dir + retry once, swallow all errors so
// logging can never harm the parent. No rotation (interventions are rare by construction).
function logIntervention (entry, file) {
  const f = file || path.join(__dirname, '..', 'logs', 'supervisor.log')
  const line = JSON.stringify(entry) + '\n'
  try { fs.appendFileSync(f, line); return true } catch {
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, line); return true } catch { return false }
  }
}

module.exports = { decide, freshState, readHeartbeat, probeHealth, logIntervention, T }
