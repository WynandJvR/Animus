'use strict'
// Supervisor: keeps main.js (the bot + control API + dashboard) running, and
// restarts it when it exits - which is how the dashboard's "Save & reconnect"
// applies new server/account settings (main.js writes config.json, exits, and
// we bring it right back up with the new config). Rapid crashes back off so a
// bad config doesn't spin the CPU. Ctrl+C stops for good.
//
// LIVENESS: a restart on exit is blind to a process that hangs. When
// SUPERVISE !== '0' we also poll two out-of-band signals every T.POLL_MS - the
// heartbeat file main.js writes, and GET /health - feed them to the PURE
// supervise.decide, and act: kill = child.kill()
// (the EXISTING exit handler then restarts with the existing backoff). SUPERVISE=0
// creates NO interval and behaves byte-for-byte as before (the require is inert).
const { spawn } = require('child_process')
const path = require('path')
const supervise = require('./supervise.js')

const SUPERVISE = process.env.SUPERVISE !== '0'

let stopping = false
let quickCrashes = 0
let authRefusals = 0
let lastStart = 0
let child = null
let st = supervise.freshState(Date.now())
let killedBySupervisor = false

// ---- probe target: mirror main.js's control-API + heartbeat-file resolution ------
// (read again at every (re)start, as main.js reads it: a "Save + Reconnect" that moved the control port restarted the body
//  on the new one while this probe still asked the old - three silent polls, and the supervisor killed a healthy bot)
let host = '127.0.0.1'
let port = 3001
function readTarget () {
  let cfg = {}
  try { cfg = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'config.json'), 'utf8')) } catch { cfg = {} }
  host = process.env.CONTROL_HOST || cfg.controlHost || '127.0.0.1'
  port = parseInt(process.env.CONTROL_PORT || cfg.controlPort || 3001, 10)
}
readTarget()
const HB_FILE = process.env.HEARTBEAT_FILE || path.join(__dirname, 'heartbeat.json') // the file main.js writes

function start () {
  lastStart = Date.now()
  readTarget()
  // Re-arm the grace window on every (re)start, but PRESERVE the kill rate-limit across a
  // supervisor-kill restart (else kill -> restart -> grace-ends -> kill would loop at
  // grace-speed).
  st = Object.assign(supervise.freshState(Date.now()), { lastKillAt: st.lastKillAt })
  // the runtime: main.js beside this supervisor (the old index.js runtime and its runtime.json switch are gone)
  const entry = path.join(__dirname, 'main.js')
  child = spawn(process.execPath, [entry], {
    stdio: 'inherit', // pass through console - incl. the microsoft.com/link device code
    env: process.env
  })
  child.on('exit', (code, signal) => {
    // ">= 10 min between kills UNLESS the child exited on its own": a natural exit clears the
    // cooldown so it never delays a legitimate restart; a supervisor kill keeps it.
    if (!killedBySupervisor) st.lastKillAt = 0
    killedBySupervisor = false
    if (stopping) return
    // (78: the body says a restart cannot help - the server on another Minecraft version, main.js. Its own line says why)
    if (code === 78) { console.log('[run] the bot stopped for a reason a restart cannot fix (the FATAL line above) - not restarting'); process.exit(78) }
    const ranMs = Date.now() - lastStart
    if (ranMs < 4000) quickCrashes++; else quickCrashes = 0
    // (75: the account service refused the login - main.js. Each try is another call to it: 2 min, doubling to 30)
    if (code === 75) {
      authRefusals++
      const wait = Math.min(120000 * 2 ** (authRefusals - 1), 1800000)
      console.log(`[run] the login was refused by the account service (${authRefusals} in a row); trying again in ${Math.round(wait / 60000)} min`)
      setTimeout(start, wait)
      return
    }
    authRefusals = 0
    // exit(0) = intentional restart (reconnect) -> come back fast; crashes back off
    const delay = code === 0 && quickCrashes === 0 ? 500 : Math.min(2000 * Math.max(1, quickCrashes), 15000)
    console.log(`[run] bot exited (code ${code}${signal ? ', ' + signal : ''}); restarting in ${delay}ms...`)
    setTimeout(start, delay)
  })
}
// (registered ONCE, on the child of the moment: inside start() every restart added another pair - eleven restarts in and
//  Node warned of a listener leak, each old one still holding its closure)
const stop = () => { stopping = true; try { child && child.kill() } catch {}; process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

// ---- the liveness poll (only armed when SUPERVISE) ---------------------------------
async function pollTick () {
  // (signalCode too: a child the supervisor killed exits with a signal and NO exit code - in the gap before its restart
  //  the next poll judged the dead child's stale heartbeat and logged a kill-suppressed for a process already gone)
  if (stopping || !child || child.exitCode != null || child.signalCode != null) return // no live child - nothing to supervise
  const hb = supervise.readHeartbeat(HB_FILE)
  const probe = await supervise.probeHealth(host, port, supervise.T.PROBE_TIMEOUT_MS)
  const r = supervise.decide(hb, probe, Date.now(), st)
  st = r.st
  if (r.action === 'ok' || r.action === 'grace') return

  const now = Date.now()
  if (r.action === 'kill') {
    supervise.logIntervention({ t: now, action: 'kill', reason: r.why })
    console.log('[run] SUPERVISOR kill (' + r.why + ') - restarting via the exit handler')
    killedBySupervisor = true
    try { child.kill() } catch {}
    return
  }
  if (r.action === 'kill-suppressed') {
    // the operator's crash-loop alarm: rate-limited kill, do nothing else.
    supervise.logIntervention({ t: now, action: 'kill-suppressed', reason: r.why, lastKillAgoSec: Math.round((now - st.lastKillAt) / 1000) })
    console.log('[run] SUPERVISOR kill-suppressed (' + r.why + ') - within the ' + Math.round(supervise.T.KILL_COOLDOWN_MS / 60000) + '-min kill cooldown')
  }
}

console.log('[run] supervising the bot (Ctrl+C to stop). The dashboard\'s "Save & reconnect" restarts through here.')
if (SUPERVISE) setInterval(pollTick, supervise.T.POLL_MS) // plain interval; the child holds the process open
start()
