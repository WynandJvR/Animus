'use strict'
// ==== BODY LIVENESS - is the body being SIMULATED at all? ===================================
//
// mineflayer's physics plugin (lib/plugins/physics.js) gates its entire simulation on one private
// closure variable, `shouldUsePhysics`. FOUR events set it false - `login`, `death`, the `respawn`
// packet and `mount` - and exactly ONE thing sets it true again: a clientbound `position` packet.
// Nothing re-arms it on `dismount` (a seat/vehicle entity that simply disappears - entityGone -
// dismounts the bot with no teleport), and nothing checks that a `position` packet actually
// followed a respawn or a login. While it is false, `physicsTick` never fires: mineflayer-
// pathfinder's monitorMovement never runs, control states move nothing, gravity does not apply,
// the position freezes to the decimal and `onGround` stays at the `false` the position handler
// left it. The library's assumption - "the server always teleports you before it matters" - is
// not true on a plugin server, and when it breaks the bot is PARALYSED, not stuck.
//
// Live 2026-08-26 (state-history + bot-events): 30 stretches of 2-36 minutes with the position
// frozen to 0.1b while `moving:true`, `onGround:false` at an integer y on open grass, hp falling
// under zombie hits with no knockback. Every layer above read that as terrain: unstick ran 2,352
// rescue lines that day ("in the open ... plan climb > nudge > stepout", `reactive-move netted
// 0.0b in 2000ms`), recorded the cells as wedges, the arbiter revoked the jobs for "no world
// delta", the supervisor killed and reconnected the process 32 times - and a reconnect is the one
// thing that does send a fresh `position`, which is why it "worked" for a while each time.
//
// THIS MODULE IS THE ONE OWNER of that fact (DESIGN-PRINCIPLES #4). It answers `simulating()` from
// the physicsTick heartbeat - the thing itself, not a proxy - keeps a short tape of the events
// that can switch the simulation off so the log names the trigger (#7), and when an alive,
// connected, positioned body has stopped ticking it RE-ARMS the simulation through the library's
// own switch: a dismount if it is mounted, else a synthesized position sync at its current
// coordinates (the same handler a server teleport runs). That is not a guard in front of
// behaviour (#1): it is the state transition the library is missing, made explicit, in one place.
// The nav layer asks `simulating()` before treating stillness as evidence of a wedge.

const { dbg, setDebugSink } = require('./debug-sink.js').makeDebug('[body]')

// physicsTick is every 50ms. Three seconds of none while alive + connected + positioned is not lag
// (a bad tick is hundreds of ms) and clears mineflayer's own 1.5s post-respawn delay with margin.
const SILENCE_MS = 3000
// A re-arm is judged by whether ticks resume; a second one inside this window would be spam on a
// body that is dead for a reason we cannot fix from here (a hung event loop, no physics interval).
const REARM_GAP_MS = 5000
const TAPE_MAX = 24

let lastTickAt = 0
let ticks = 0
let hzTicks = 0
let hzAt = 0
let hz = 0
let lastPositionAt = 0       // last clientbound position sync THIS connection (0 = none yet)
let lastTeleportId = 0
let rearming = false // rearm() is running the library's position handler: its teleport accept stays off the wire
let connected = false
let deadSince = 0            // when the current silence began (0 = ticking)
let lastRearmAt = 0
let rearms = 0
let rearmsFailed = 0
let tape = []                // ring of { t, ev, detail } - the events that can switch simulation off
// SERVER CORRECTIONS (2026-08-26): a clientbound position sync that MOVES the body is the server
// refusing what the client did ("moved wrongly") - the client walked into cells the server does
// not agree are passable, or the server holds the player somewhere else entirely. Live: the bot
// walked 1.8b and was put back at the same 0.1b-exact spot every 3s for minutes, with the planner
// re-planning a perfectly good path each time. Without this ring the log says only 'stuck'.
let corrections = []         // ring of { t, from, to } for syncs that displaced the body >= 0.5b
// THE CLIENT MUST NOT LIE ABOUT THE GROUND (2026-08-26, live). mineflayer's position handler sets
// bot.entity.onGround = false and in the same call replies to the server's teleport with a
// position_look packet carrying that false - for a body standing on a block. A vanilla server
// ignores the flag; a movement enforcer (anti-cheat) reads 'not on ground while on the ground' as
// spoofing, sets the player back (a teleport), the handler replies false again, and the loop
// sustains itself at ~16 syncs/s: jump-ups refused with and without sprint, the body held at
// mid-jump heights, pinned within seconds of every login. groundFixes counts the packets whose flag
// was corrected to what the world says.
let groundFixes = 0
let lastGroundNoteAt = 0
let syncs = []               // ring of t for EVERY position sync (a per-tick correction is < 0.5b and still a refusal)
let syncIds = []             // ring of { t, id } - a REAL server teleport carries a NEW id every time; repeats of one id are re-sends
// PACKET TRACE (2026-08-26): the last ~80 movement-related packets in BOTH directions - clientbound
// position syncs (id, pos, flags) and serverbound teleport_confirm / position / position_look - so
// a pin can be read at the wire: did the client ack every sync with the exact id, and what did it
// send next? Dumped as ONE line when pinned, at most once per 60s.
let trace = []
let lastTraceDumpAt = 0
function traceAdd (e) { trace.push(e); if (trace.length > 120) trace.shift() }
let lastPinNoteAt = 0
let lastCorrectionNoteAt = 0
let noteFn = null            // index.js injects note() so transitions land in the main log
let installed = false        // install() ran on a real bot. Until then nothing is MEASURED, and an
                             // unmeasured body is not a paralysed one (DESIGN-PRINCIPLES #10) - the
                             // offline harnesses drive fake bots with no physics at all.

function setNoteSink (fn) { noteFn = fn }
function note (msg) { if (noteFn) noteFn('(body) ' + msg); else dbg(msg) }
function record (ev, detail) {
  tape.push({ t: Date.now(), ev, detail: detail || null })
  if (tape.length > TAPE_MAX) tape.shift()
}
function lastEvent (now) {
  const e = tape.length ? tape[tape.length - 1] : null
  return e ? e.ev + (e.detail ? '(' + e.detail + ')' : '') + ' ' + Math.round(((now || Date.now()) - e.t) / 1000) + 's ago' : 'none'
}

// PURE (unit-tested): is the simulation ticking, judged from the heartbeat alone?
function simulatingAt (lastTick, now) { return lastTick > 0 && now - lastTick < SILENCE_MS }
function simulating (now) { return !installed || simulatingAt(lastTickAt, now || Date.now()) }

// PURE (unit-tested): should check() re-arm now? Every condition is a fact about the body, none
// is a timer on its own: alive + connected + has had a real position this connection + silent for
// SILENCE_MS + the library's own position path is not in flight + not re-armed a moment ago.
function shouldRearm (s, now) {
  if (!s.connected || !s.alive || !s.hasEntity) return false
  if (s.lastPositionAt <= 0) return false                    // no server position yet: the library's login path owns this
  if (simulatingAt(s.lastTickAt, now)) return false
  if (s.deadSince <= 0 || now - s.deadSince < SILENCE_MS) return false
  if (now - s.lastPositionAt < SILENCE_MS) return false      // a sync just arrived; its (possibly delayed) re-arm is pending
  if (now - s.lastRearmAt < REARM_GAP_MS) return false
  return true
}

function install (bot) {
  installed = true
  // Every outgoing position/position_look packet is checked against the world: standing on a
  // block (feet on its top, not rising) => onGround true, whatever the entity flag says right now.
  try {
    const rawWrite = bot._client.write.bind(bot._client)
    bot._client.write = (name, params) => {
      // (the re-arm's accept never goes out: the server took this id's accept long ago, and a second accept of the same id
      //  is its "invalid_player_movement" kick - seen on a 26.3 server with a bare client, 2026-11-14. The re-arm is for the
      //  library's switch alone)
      if (name === 'teleport_confirm' && rearming) { traceAdd({ t: Date.now(), d: '>', n: 'ack-kept', id: params && params.teleportId }); return }
      // (the digs and the hand too: a pin at a block dug on this side only had nothing of the dig in it, 2026-12-23)
      if (name === 'block_dig' && params && params.location) traceAdd({ t: Date.now(), d: '>', n: 'dig' + params.status, x: params.location.x, y: params.location.y, z: params.location.z })
      if (name === 'held_item_slot' && params) traceAdd({ t: Date.now(), d: '>', n: 'hand', id: params.slotId })
      if (name === 'teleport_confirm' && params) traceAdd({ t: Date.now(), d: '>', n: 'ack', id: params.teleportId })
      if ((name === 'position' || name === 'position_look') && params) {
        traceAdd({ t: Date.now(), d: '>', n: name === 'position' ? 'pos' : 'posl', x: params.x, y: params.y, z: params.z, g: params.flags && typeof params.flags === 'object' ? params.flags.onGround : params.onGround })
        const flagged = params.flags && typeof params.flags === 'object' ? params.flags.onGround : params.onGround
        if (flagged === false && standing(bot)) {
          groundFixes++
          params = Object.assign({}, params, { onGround: true }, params.flags && typeof params.flags === 'object' ? { flags: Object.assign({}, params.flags, { onGround: true }) } : {})
          const now = Date.now()
          if (now - lastGroundNoteAt >= 5000) { lastGroundNoteAt = now; note('ground flag corrected to TRUE on an outgoing position packet (' + groundFixes + ' so far) - mineflayer answered a teleport with onGround=false while standing on ' + (standingOn(bot) || 'a block')) }
        }
      }
      return rawWrite(name, params)
    }
  } catch {}
  bot.on('physicsTick', () => {
    const now = Date.now()
    lastTickAt = now
    ticks++
    hzTicks++
    if (now - hzAt >= 1000) { hz = hzTicks; hzTicks = 0; hzAt = now }
  })
  bot.on('login', () => { connected = true; lastPositionAt = 0; lastTickAt = 0; deadSince = 0; record('login') })
  bot.on('end', (why) => { connected = false; lastTickAt = 0; deadSince = 0; record('end', why) })
  bot.on('death', () => record('death'))
  bot.on('respawn', () => record('respawn'))
  bot.on('spawn', () => record('spawn'))
  bot.on('mount', () => record('mount', bot.vehicle ? (bot.vehicle.name || bot.vehicle.type || 'entity') + '#' + bot.vehicle.id : 'entity'))
  bot.on('dismount', (v) => record('dismount', v ? (v.name || v.type || 'entity') + '#' + v.id : 'unknown'))
  // PREPENDED so it runs before mineflayer's own handler moves bot.entity - `from` is where the
  // client had the body, `to` is where the server puts it.
  bot._client.on('acknowledge_player_digging', () => traceAdd({ t: Date.now(), d: '<', n: 'digack' }))
  bot._client.prependListener('position', (p) => {
    const now = Date.now()
    lastPositionAt = now
    if (p && typeof p.teleportId === 'number') lastTeleportId = p.teleportId
    try {
      const e = bot.entity && bot.entity.position
      if (!e || !p || typeof p.x !== 'number') return
      const rel = p.flags && typeof p.flags === 'object' ? p.flags : {}
      const to = { x: rel.x ? e.x + p.x : p.x, y: rel.y ? e.y + p.y : p.y, z: rel.z ? e.z + p.z : p.z }
      const d = Math.hypot(to.x - e.x, to.y - e.y, to.z - e.z)
      syncs.push(now); while (syncs.length && now - syncs[0] > 10000) syncs.shift()
      syncIds.push({ t: now, id: p.teleportId }); while (syncIds.length && now - syncIds[0].t > 2000) syncIds.shift()
      traceAdd({ t: now, d: '<', n: 'sync', id: p.teleportId, x: to.x, y: to.y, z: to.z, f: Object.keys(rel).filter(k => rel[k]).join('') || '-' })
      // PINNED: the server answers (nearly) every client move with a teleport back. Ten in two seconds is
      // five a second - no legitimate teleport rate - and it is why the body 'cannot reach' a node 1.7b away.
      const recent = syncs.filter(t => now - t <= 2000).length
      if (recent >= 10 && now - lastPinNoteAt >= 3000) {
        lastPinNoteAt = now
        const f = v => v.x.toFixed(2) + ',' + v.y.toFixed(2) + ',' + v.z.toFixed(2)
        // teleportId is the server's own counter: a real teleport increments it every time. flags say
        // absolute vs relative; yaw/pitch say whether the sender restores a stored look (a
        // cancelled-move plugin teleports to `from` WITH from's yaw/pitch).
        const hist = {}; for (const r of syncIds) hist[r.id] = (hist[r.id] || 0) + 1
        const idsTxt = Object.entries(hist).map(([k, n]) => k + 'x' + n).join(' ')
        if (now - lastTraceDumpAt >= 60000) {
          lastTraceDumpAt = now
          const t0 = trace.length ? trace[0].t : now
          const line = trace.map(e => '+' + (e.t - t0) + 'ms ' + e.d + e.n + (e.id != null ? '#' + e.id : '') + (e.x != null ? '@' + e.x.toFixed(2) + ',' + e.y.toFixed(2) + ',' + e.z.toFixed(2) : '') + (e.f ? '/' + e.f : '') + (e.g != null ? (e.g ? '/g' : '/air') : '')).join(' ')
          note('PACKET TRACE while pinned (< from server, > to server; ack = teleport_confirm): ' + line)
        }
        // what the CLIENT believes is round the body (feet level and the floor, 3x3): the server sees something else there -
        // the pins on shore leaves and wall tops kept recurring with nothing in the log to say what (2026-09-27)
        let around = ''
        try {
          const cx = Math.floor(e.x); const cy = Math.floor(e.y); const cz = Math.floor(e.z); const seen = {}
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
            const b = bot.blockAt(new (require('vec3').Vec3)(cx + dx, cy + dy, cz + dz))
            if (b && b.name !== 'air') (seen[b.name + '/' + b.stateId] = seen[b.name + '/' + b.stateId] || []).push(dx + ',' + dy + ',' + dz)
          }
          around = ' around (client, dx,dy,dz): ' + Object.entries(seen).map(([k, v]) => k + '@' + v.join(' ')).join(' | ')
        } catch {}
        const pose = bot.entity.metadata && bot.entity.metadata[6]
        note('PINNED by the server (pose ' + (pose == null ? '?' : typeof pose === 'object' ? JSON.stringify(pose) : pose) + '): ' + recent + ' position syncs in 2s (ids ' + idsTxt + '), last one moved me ' + d.toFixed(3) + 'b to ' + f(to) + ' (client had ' + f(e) + ') flags=' + JSON.stringify(rel) + ' yaw=' + (typeof p.yaw === 'number' ? p.yaw.toFixed(1) : '?') + ' pitch=' + (typeof p.pitch === 'number' ? p.pitch.toFixed(1) : '?') + ' - the server refuses every move from here' + around)
      }
      while (corrections.length && now - corrections[0].t > 10000) corrections.shift()
      if (d < 0.5) return
      corrections.push({ t: now, from: { x: e.x, y: e.y, z: e.z }, to })
      if (now - lastCorrectionNoteAt >= 3000) {
        lastCorrectionNoteAt = now
        const f = v => v.x.toFixed(1) + ',' + v.y.toFixed(1) + ',' + v.z.toFixed(1)
        note('SERVER CORRECTION: the client had me at ' + f(e) + ', the server put me at ' + f(to) + ' (' + d.toFixed(1) + 'b; ' + corrections.length + ' in 10s) - the server refuses that movement: client/server world or state disagree there')
        { let pr = ''; try { pr = require('./offset-shapes.js').probe(bot, e, to) } catch {} if (pr) note(pr) } // (batch 66's 0.25-or-0.125 question; evidence only)
      }
    } catch {}
  })
}

// PURE over world reads: are the feet resting on the top of a solid block, and not rising?
function standingOn (bot) {
  try {
    const e = bot.entity; if (!e || !e.position) return null
    const v = e.velocity; if (v && v.y > 0.001) return null
    const p = e.position
    const { Vec3 } = require('vec3')
    const cell = new Vec3(Math.floor(p.x), Math.floor(p.y - 0.01), Math.floor(p.z))
    const b = bot.blockAt(cell)
    if (!b || b.boundingBox !== 'block') return null
    let top = cell.y + 1
    if (Array.isArray(b.shapes) && b.shapes.length) top = cell.y + Math.max(...b.shapes.map(sh => sh[4]))
    return Math.abs(p.y - top) <= 0.02 ? b.name : null
  } catch { return null }
}
function standing (bot) { return !!standingOn(bot) }

function snapshot (bot, now) {
  return {
    connected,
    alive: bot.isAlive === true,
    hasEntity: !!(bot.entity && bot.entity.position),
    lastPositionAt,
    lastTickAt,
    deadSince,
    lastRearmAt
  }
}

// THE ONE RE-ARM. Mounted -> dismount (the server then teleports us and the library re-arms
// itself). Otherwise run the library's own position handler with our current coordinates: it
// flips shouldUsePhysics (and before 26.3 sends one position_look the server already agrees with);
// its accept of the stale teleport id is kept off the wire (`rearming`, in the write wrapper).
// Returns what it did, for the log; the verdict is read from the ticks.
function rearm (bot) {
  lastRearmAt = Date.now()
  rearms++
  if (bot.vehicle) {
    // (1.21.6+: getting off anything is the sneak key held - player_input shift - and mineflayer's dismount() still sends
    //  jump: four minutes on a sit plugin's armor-stand seat under the hub's stairs, the re-arm's dismount every 5s doing
    //  nothing, 2026-10-03. Held ~1.5s and let go, as boat.js gets out of a boat; the old packet only on old versions; audit)
    const name = bot.vehicle.name || 'vehicle'
    try {
      if (bot.supportFeature && bot.supportFeature('newPlayerInputPacket')) {
        bot._client.write('player_input', { inputs: { shift: true } })
        setTimeout(() => { try { bot._client.write('player_input', { inputs: { shift: false } }) } catch {} }, 1500)
        return 'shift-dismount(' + name + ')'
      }
      bot.dismount(); return 'dismount(' + name + ')'
    } catch (e) { return 'dismount threw: ' + e.message }
  }
  try {
    const conv = require('mineflayer/lib/conversions')
    const p = bot.entity.position
    rearming = true
    try {
      bot._client.emit('position', {
        teleportId: lastTeleportId,
        x: p.x, y: p.y, z: p.z, dx: 0, dy: 0, dz: 0,
        yaw: conv.toNotchianYaw(bot.entity.yaw), pitch: conv.toNotchianPitch(bot.entity.pitch),
        flags: { x: false, y: false, z: false, yaw: false, pitch: false }
      })
    } finally { rearming = false }
    return 'position-sync at ' + p.floored()
  } catch (e) { return 'position-sync threw: ' + e.message }
}

// Called from the 1s trackTick. Logs the OFF transition once (with the event that preceded it),
// re-arms when the facts say so, and logs the verdict of the previous re-arm from the ticks.
let pendingVerdict = null // { at, how } - a re-arm whose outcome the next tick reports
function check (bot) {
  const now = Date.now()
  if (pendingVerdict && now - pendingVerdict.at >= 1000) {
    const ok = simulating(now)
    if (ok) { note('re-armed via ' + pendingVerdict.how + ' -> ticking again (' + hz + '/s); the body was paralysed ' + Math.round((pendingVerdict.at - pendingVerdict.deadSince) / 1000) + 's'); record('rearmed', pendingVerdict.how) } else { rearmsFailed++; note('re-arm via ' + pendingVerdict.how + ' did NOT restore ticks (vehicle=' + (bot.vehicle ? 'yes' : 'no') + ', alive=' + bot.isAlive + ', last event ' + lastEvent(now) + ') - a reconnect is the only lever left') }
    pendingVerdict = null
  }
  const s = snapshot(bot, now)
  if (!s.connected || !s.alive || !s.hasEntity) { deadSince = 0; return }
  if (simulatingAt(lastTickAt, now)) { deadSince = 0; return }
  // First tick of silence: after a fresh login/respawn the library's own (1.5s-delayed) re-arm is
  // still due, so this is not yet a fact about the body - the alarm is SILENCE_MS later.
  if (!deadSince) { deadSince = now; return }
  // Announce ONCE per silence, at the moment it became a fact: the tape's last entry is the
  // announcement until something else (a successful re-arm, an event) follows it.
  if (now - deadSince >= SILENCE_MS && (!tape.length || tape[tape.length - 1].ev !== 'paralysed')) {
    const p = bot.entity.position
    note('SIMULATION OFF - no physicsTick for ' + Math.round((now - deadSince) / 1000) + 's while alive+connected at ' + p.floored() +
      ' (last position sync ' + (lastPositionAt ? Math.round((now - lastPositionAt) / 1000) + 's ago' : 'never') + ', vehicle=' + (bot.vehicle ? 'yes' : 'no') + ', last event ' + lastEvent(now) + ')')
    record('paralysed', lastEvent(now))
  }
  if (!pendingVerdict && shouldRearm({ ...s, deadSince }, now)) {
    const how = rearm(bot)
    pendingVerdict = { at: now, how, deadSince }
  }
}

// For /state and the nav layer.
function info (bot) {
  const now = Date.now()
  const sim = simulating(now)
  return {
    measured: installed,
    simulating: sim,
    hz: sim ? hz : 0,
    offForSec: sim || !deadSince ? 0 : Math.round((now - deadSince) / 1000),
    lastEvent: lastEvent(now),
    vehicle: !!(bot && bot.vehicle),
    corrections10s: corrections.filter(c => now - c.t <= 10000).length,
    groundFixes,
    syncs2s: syncs.filter(t => now - t <= 2000).length,
    pinned: pinned(now),
    rearms,
    rearmsFailed
  }
}
// PINNED: the server is answering (nearly) every move with a teleport back - ten syncs in two
// seconds is five a second, no legitimate rate. The nav layer asks this before calling anything a wedge.
function pinned (now) { now = now || Date.now(); return syncs.filter(t => now - t <= 2000).length >= 10 }
// How long the body has been silent (0 when ticking) - the nav layer's one question.
function offForMs (now) { now = now || Date.now(); return simulating(now) || !deadSince ? 0 : now - deadSince }
// Bounded wait for the simulation to come back (the re-arm is check()'s job; this only waits).
async function waitSimulating (ms, isStopped) {
  const t0 = Date.now()
  while (!simulating() && Date.now() - t0 < ms && !(isStopped && isStopped())) await new Promise(r => setTimeout(r, 200))
  return simulating()
}

// test hooks
function _reset () { trace = []; lastTraceDumpAt = 0; syncIds = []; groundFixes = 0; lastGroundNoteAt = 0; syncs = []; lastPinNoteAt = 0; corrections = []; lastCorrectionNoteAt = 0; installed = false; lastTickAt = 0; ticks = 0; hzTicks = 0; hzAt = 0; hz = 0; lastPositionAt = 0; lastTeleportId = 0; connected = false; deadSince = 0; lastRearmAt = 0; rearms = 0; rearmsFailed = 0; tape = []; pendingVerdict = null }

module.exports = { install, check, info, simulating, simulatingAt, shouldRearm, offForMs, waitSimulating, pinned, standing, standingOn, setNoteSink, setDebugSink, SILENCE_MS, REARM_GAP_MS, _reset }
