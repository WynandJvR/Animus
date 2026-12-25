'use strict'
// BOATS - a player crosses open water in a boat. Swimming 1500 blocks of ocean drowned the bot twice and covered
// 55 blocks in ten minutes the third time (2026-09-23). move.travel asks decideLeg() at every leg; when the line
// ahead runs over open water it calls cross(): get a boat (pack, bank, craft), put it on the water by the shore,
// get in, steer for the target, step off onto land at the far shore and break the boat to carry it on.
//
// THE RIDE IS OURS TO SIMULATE. A boat with a player in it is moved by that player's CLIENT: the server stops
// ticking it and takes the client's `vehicle_move` packets as the truth, answering a refused one with its own
// `vehicle_move` (the correction). mineflayer switches its physics off on `mount` and its moveVehicle only sends
// player_input, which a boat ignores - so drive() is the boat's physics: accelerate along the heading, stop at
// anything solid, stay on the water level it was launched on, and send the position every tick.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const { log } = require('./log')
const control = require('./control')
const mem = require('./memory')

const BOAT_ITEM_RE = /_(boat|raft)$/ // (chest boats are boats too)
const BOAT_ENTITY_RE = /_(boat|raft)$/
const OPEN_WATER = 12 // a water run this long on the line ahead is a crossing, not a puddle to swim
const LAUNCH_NEAR = 5 // the water starts within this many blocks: launch here (further: walk to the shore first)
const SCAN = 64 // how far ahead a leg looks (loaded chunks only)
const HALF = 0.6875; const HEIGHT = 0.5625 // the boat's box (minecraft-data: 1.375 x 0.5625)
// vanilla on water: +0.04 a tick forward, x0.9 friction a tick -> ~0.36 b/tick (7 b/s)
const ACCEL = 0.04; const FRICTION = 0.9; const TURN = 0.12
const BIG_LAND = 8 // land ahead this deep along the line is a shore to land on, not an islet to steer round

const sleep = ms => new Promise(r => setTimeout(r, ms))
function fmt (p) { return p ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : '?' }
function angDiff (a, b) { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d }
// mineflayer yaw: 0 faces -z, the direction of travel is (-sin, -cos)
function bearing (from, to) { return Math.atan2(-(to.x - from.x), -(to.z - from.z)) }

let riding = false // drive() owns the body (main.js keeps body.js's paralysis check off a boat)
let provisioning = false // ensureBoat is fetching one: the walks it makes are walks, not crossings
function driving () { return riding }
function busy () { return provisioning }
function swimming (bot) {
  if (bot.vehicle) return false
  const p = bot.entity.position
  return world.feetInWater(bot) && !world.isSolid(world.at(bot, p.x, p.y - 1, p.z))
}
// on land: feet out of the water and ground under them (within a jump's height). `!onGround` is also every jump on dry
// land - read as "afloat", it sent the bot on a walk to the beach it stood on (audit, 2026-09-27)
function onLand (bot) {
  if (bot.vehicle || world.feetInWater(bot)) return false
  const p = bot.entity.position
  for (let dy = 0; dy <= 2; dy++) {
    const b = world.at(bot, p.x, p.y - 0.01 - dy, p.z)
    if (!b || world.isWaterBlock(b) || world.isLavaBlock(b)) return false
    if (world.isSolid(b)) return true
  }
  return false
}
function inBoat (bot) { return !!(bot.vehicle && BOAT_ENTITY_RE.test(bot.vehicle.name || '')) }

// ---- reading the way ahead -------------------------------------------------------------------
// The surface columns on the straight line from `from` toward `to`, one per block: 'w' water on top, 'l' land,
// '?' not loaded. Index 0 is one block ahead.
function scanLine (bot, from, to, maxDist = SCAN) {
  const d = Math.min(maxDist, Math.floor(world.dist2(from, to)))
  const ux = (to.x - from.x) / (world.dist2(from, to) || 1); const uz = (to.z - from.z) / (world.dist2(from, to) || 1)
  const refY = Math.floor(from.y) + 12
  let s = ''
  for (let k = 1; k <= d; k++) {
    const x = Math.floor(from.x + ux * k); const z = Math.floor(from.z + uz * k)
    const gy = world.groundY(bot, x, z, refY)
    if (gy == null) { s += '?'; continue }
    s += world.isWaterBlock(world.at(bot, x, gy, z)) ? 'w' : 'l'
  }
  return s
}

// PURE: walk this leg, or cross by boat? `kinds` is scanLine's string.
//   boat - open water starts right here (or we are already swimming in it)
//   walk with legLen - open water further on: walk to the shore (stop short of the water) and decide there
//   walk - no open water on the line
// Unloaded columns past the water's edge count as more water (an ocean runs on into chunks we do not have).
function decideLeg (kinds, { swimming = false, step = 40 } = {}) {
  // the FIRST run long enough to be a crossing decides, wherever it lies on the line - a creek before the sea
  // ("lll www llllllll wwwwwwww...") read as a 3-block puddle, the 40-block leg ended out over the sea and the bot swam
  // it (audit B1, 2026-09-27); shorter runs before it are walked or swum
  const first = kinds.indexOf('w')
  if (first < 0) return { mode: 'walk', legLen: step }
  let i = -1; let run = 0; let firstRun = 0
  for (let k = first; k < kinds.length;) {
    if (kinds[k] !== 'w') { k++; continue }
    let j = k; while (j < kinds.length && kinds[j] !== 'l') j++
    if (k === first) firstRun = j - k
    if (j - k >= OPEN_WATER) { i = k; run = j - k; break }
    k = j
  }
  if (i < 0) return { mode: 'walk', legLen: step, waterAt: first + 1, run: firstRun }
  if ((swimming && i === first && first === 0) || i + 1 <= LAUNCH_NEAR) return { mode: 'boat', waterAt: i + 1, run }
  return { mode: 'walk', legLen: Math.max(2, Math.min(step, i - 1)), waterAt: i + 1, run, toShore: true }
}

// PURE: from the boat's bow, is the land ahead a shore to step onto (true) or an islet to steer round (false)?
// Deep land along the line, or the target itself on it.
function bigLandAhead (kinds, distToTarget) {
  const i = kinds.indexOf('l')
  if (i < 0) return false
  if (distToTarget <= i + 1 + BIG_LAND) return true
  let run = 0; for (let k = i; k < kinds.length && kinds[k] !== 'w'; k++) run++
  return run >= BIG_LAND
}

// Open water to put a boat on: a surface water cell (air over it) whose 3x3 has nothing solid at the boat's
// height - a boat box touching the bank is refused. Near us, toward the target.
function openCell (bot, x, z, refY) {
  const gy = world.groundY(bot, x, z, refY)
  if (gy == null || !world.isWaterBlock(world.at(bot, x, gy, z))) return null
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    const a = world.at(bot, x + dx, gy, z + dz); const b = world.at(bot, x + dx, gy + 1, z + dz)
    if (!a || !b || world.isSolid(a) || world.isSolid(b) || !world.isAirish(b)) return null
  }
  return { x, y: gy, z }
}
// THE BOAT'S BOX CLEARS OURS: the server sets the boat down at the look's hit on the water and refuses it - the item kept,
// "no boat appeared" - when its box (1.375 wide) meets a body's (0.6 wide): apart by less than 0.6875 + 0.3 on BOTH level
// axes. The pick below keeps 1.5 off at the choosing; the walk to the edge (GoalNear 2) and the shallows' drift then stood the
// bot within a block of the cell - one launch in four failed, each the moment's retry from the new spot launching,
// 2026-11-15; audit R2. A margin for the hit falling short of the aim (0.85, under the water's 8/9 top) and the body's drift
const BOAT_CLEAR = 0.6875 + 0.3 + 0.1
function clearOfUs (me, c) { return Math.max(Math.abs(c.x + 0.5 - me.x), Math.abs(c.z + 0.5 - me.z)) >= BOAT_CLEAR }
function sepOf (me, c) { return `${Math.abs(c.x + 0.5 - me.x).toFixed(2)}/${Math.abs(c.z + 0.5 - me.z).toFixed(2)}` } // (level x/z apart, for the log)
// THE LOOK TO THE WATER PASSES NOTHING: the server's ray for the boat stops on a block's OUTLINE, not its collision - sugar
// cane, grass, a flower - and sets the boat there, against our own box: refused, the item kept. Six in a row from inside a
// cane column at x,y,z, the look right and the cell 2.00 clear, 2026-11-15 18:43 (the client's own ray saw the
// sand past it); audit F85-A. Walked eye to aim in tenths: anything but air or water before the cell itself (an unloaded
// block too) is in the way
const RAY_PASS_RE = /^(air|cave_air|void_air|light)$/
function rayPass (b) { return !!b && (RAY_PASS_RE.test(b.name) || world.isWaterBlock(b)) }
function rayBlock (bot, from, to, c) {
  const n = Math.max(1, Math.ceil(from.distanceTo(to) / 0.1))
  for (let i = 0; i <= n; i++) {
    const x = Math.floor(from.x + (to.x - from.x) * i / n); const y = Math.floor(from.y + (to.y - from.y) * i / n); const z = Math.floor(from.z + (to.z - from.z) * i / n)
    if (x === c.x && y === c.y && z === c.z) return null
    const b = world.at(bot, x, y, z)
    if (!rayPass(b)) return b || { name: 'an unloaded block', position: new Vec3(x, y, z) }
  }
  return null
}
function chooseLaunch (bot, target, radius = 8, ok = null) {
  const me = bot.entity.position
  const refY = Math.floor(me.y) + 6
  const direct = world.dist2(me, target)
  let best = null; let bs = Infinity
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    const x = Math.floor(me.x) + dx; const z = Math.floor(me.z) + dz
    const c = openCell(bot, x, z, refY)
    if (!c) continue
    const p = { x: x + 0.5, z: z + 0.5 }
    if (world.dist2(me, p) < 1.5 || !clearOfUs(me, { x, z })) continue // (not on top of ourselves: the server refuses a boat in our box)
    if (ok && !ok(c)) continue // (the launch's own test from where it stands: in reach, clear of us, the look to it open)
    const s = world.dist2(me, p) * 1.3 - (direct - world.dist2(p, target))
    if (s < bs) { bs = s; best = c }
  }
  return best
}

// WHERE THE SERVER LETS A RIDER OFF: one point, 1.272 from the boat's middle (the larger of dx and dz) on the side the rider
// faces, on ground at the water's level, with room for the body - else it stands them ON the boat, which no client of ours
// knows as solid: sinking, put back each tick, the boat broken under our own feet and the body in the water under the bank.
// 48 of 202 landings, two of them drowned (2026-12-23 15:52, 16:15); in the log every landing is 1.2-1.3 or 0.0 from the boat.
const STEP_OFF = (HALF * 2 * Math.SQRT2 + 0.6) / 2
const YAWS = Array.from({ length: 48 }, (_, i) => i * Math.PI / 24)
function offPoint (pos, wy, yaw) {
  const sx = -Math.sin(yaw); const sz = -Math.cos(yaw); const h = Math.max(Math.abs(sx), Math.abs(sz))
  return { x: pos.x + sx * STEP_OFF / h, y: wy + 1, z: pos.z + sz * STEP_OFF / h }
}
// (what stands in the body's room at that point: the solid blocks its box is in; null = not loaded)
function inRoom (bot, p) {
  const out = []
  for (let x = Math.floor(p.x - 0.3); x <= Math.floor(p.x + 0.3); x++) for (let z = Math.floor(p.z - 0.3); z <= Math.floor(p.z + 0.3); z++) for (const y of [p.y, p.y + 1]) {
    const b = world.at(bot, x, y, z); if (!b) return null
    if (world.isSolid(b)) out.push(b)
  }
  return out
}
// (never on the very edge of a cell: the server's own sum may land in the next)
function onEdge (p) { return Math.max(Math.abs(p.x - Math.floor(p.x) - 0.5), Math.abs(p.z - Math.floor(p.z) - 0.5)) > 0.45 }
function offSpot (bot, pos, wy, target) {
  let best = null; let bs = Infinity
  for (const yaw of YAWS) {
    const p = offPoint(pos, wy, yaw); const x = Math.floor(p.x); const z = Math.floor(p.z)
    if (onEdge(p)) continue
    if (!world.standable(bot, x, p.y, z) || world.isWaterBlock(world.at(bot, x, wy, z))) continue // (a floor that holds water - mangrove roots - is water to the server: on the boat; audit)
    const room = inRoom(bot, p); if (!room || room.length) continue
    const s = Math.hypot(x + 0.5 - p.x, z + 0.5 - p.z) + (target ? world.dist2(p, target) * 0.1 : 0)
    if (s < bs) { bs = s; best = { x, y: p.y, z, yaw } }
  }
  return best
}
// A BANK TOO HIGH TO STEP ONTO: a step cut into it from the boat, as a player does - the blocks in the body's room over solid
// ground at the water's level. The quickest cut; nothing of anybody's, nothing that brings sand down, none past 15s.
function stepCut (bot, pos, wy) {
  const act = require('./act'); let best = null; let bs = 15000
  for (const yaw of YAWS) {
    const p = offPoint(pos, wy, yaw); const x = Math.floor(p.x); const z = Math.floor(p.z)
    const floor = world.at(bot, x, wy, z)
    if (onEdge(p) || !floor || !world.isSolid(floor) || world.isWaterBlock(floor) || world.FALLING_RE.test(floor.name)) continue
    const room = inRoom(bot, p); if (!room || !room.length) continue
    if (room.some(b => act.digRefusal(bot, b) || !b.diggable)) continue
    if (room.some(b => { const up = world.at(bot, b.position.x, b.position.y + 1, b.position.z); return !up || world.FALLING_RE.test(up.name) || world.isWaterBlock(up) || world.isLavaBlock(up) })) continue
    let ms = 0; try { for (const b of room) ms += bot.digTime(b) } catch { continue }
    if (ms < bs) { bs = ms; best = { yaw, blocks: room.sort((a, b) => b.position.y - a.position.y), ms } }
  }
  return best
}
// THE NEAREST PLACE ALONG THE WATER TO GET OFF AT: a flood of half blocks the boat's box fits, 16 out at most, to the first with a
// spot (offSpot). Returns the points to ride and their length; null: none. (yields: a wide bay is a few thousand reads)
// (`from`: where the boat was boarded - a place no nearer the target than that is the bank we came from: a river 12 wide under a cliff was crossed
//  back again, and again; audit)
let boarded = null // { id, x, z }: the boat of the last launch and where we stood
async function landingWay (bot, pos, wy, target, cancelled, from = null) {
  const k = (i, j) => i + ',' + j; const seen = new Set([k(0, 0)]); const q = [{ i: 0, j: 0, d: 0, from: null }]
  const at = n => ({ x: pos.x + n.i * 0.5, y: pos.y, z: pos.z + n.j * 0.5 })
  for (let h = 0; h < q.length && h < 2500; h++) {
    if (h % 40 === 39) { await sleep(5); if (cancelled()) return null }
    const c = q[h]
    const sp = offSpot(bot, at(c), wy, target)
    if (sp && !(from && target && world.dist2({ x: sp.x + 0.5, z: sp.z + 0.5 }, target) > world.dist2(from, target) - 2)) { const path = []; for (let n = c; n.from; n = n.from) path.unshift(at(n)); return { path, len: c.d } }
    for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const i = c.i + di; const j = c.j + dj; const key = k(i, j)
      if (seen.has(key) || Math.hypot(i, j) > 32) continue
      seen.add(key); const p = at({ i, j }); if (boxClear(bot, p.x, p.y, p.z, wy) === true) q.push({ i, j, d: c.d + 0.5, from: c })
    }
  }
  return null
}
// The boat ridden point by point (short, slow: beside a bank). `pos` moves along; false = stopped, thrown out or put back
const SLOW = 0.2 // blocks a tick
async function rideAlong (bot, pos, wy, path, cancelled) {
  const e = bot.vehicle; let fixes = 0; const onFix = p => { pos.set(p.x, p.y, p.z); fixes++ }
  bot._client.on('vehicle_move', onFix); riding = true
  try {
    for (const p of path) {
      while (Math.hypot(p.x - pos.x, p.z - pos.z) > 0.02) {
        if (bot.vehicle !== e || cancelled() || fixes > 5) return false
        const d = Math.hypot(p.x - pos.x, p.z - pos.z); const f = Math.min(1, SLOW / d); const nx = pos.x + (p.x - pos.x) * f; const nz = pos.z + (p.z - pos.z) * f
        if (boxClear(bot, nx, pos.y, nz, wy) !== true) return false
        const yaw = bearing(pos, p); pos.set(nx, pos.y, nz)
        sendRide(bot, pos, yaw, SLOW); e.position.set(pos.x, pos.y, pos.z); bot.entity.position.set(pos.x, pos.y, pos.z)
        await sleep(50)
      }
    }
  } finally { bot._client.removeListener('vehicle_move', onFix); riding = false }
  return bot.vehicle === e
}
// A bank that hangs over the water keeps the boat's bow off the ground behind it: what hangs in the way of one block on, cut, and
// the boat ridden in under where it was. (the same rules as a step; the side with ground behind it at the water's level)
function hangCut (bot, pos, wy) {
  const act = require('./act'); let best = null; let bs = 15000
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const p = { x: pos.x + dx, y: pos.y, z: pos.z + dz }; const f = world.at(bot, pos.x + dx * 2, wy, pos.z + dz * 2)
    if (!f || !world.isSolid(f) || !world.isWaterBlock(world.at(bot, p.x, wy, p.z))) continue
    const out = []; let no = false; let ms = 0
    for (let x = Math.floor(p.x - HALF); x <= Math.floor(p.x + HALF); x++) for (let z = Math.floor(p.z - HALF); z <= Math.floor(p.z + HALF); z++) for (const y of [wy, wy + 1]) {
      const b = world.at(bot, x, y, z); if (!b) { no = true; continue }
      if (!world.isSolid(b)) continue
      const up = world.at(bot, x, y + 1, z)
      if (y === wy || act.digRefusal(bot, b) || !b.diggable || !up || world.FALLING_RE.test(up.name) || world.isWaterBlock(up) || world.isLavaBlock(up)) { no = true; continue }
      try { ms += bot.digTime(b) } catch { no = true } out.push(b)
    }
    if (!no && out.length && ms < bs) { bs = ms; best = { blocks: out, ms, to: p } }
  }
  return best
}
async function cutStep (bot, cut) {
  const e = bot.vehicle; const act = require('./act')
  log('move', `boat: ${cut.to ? 'the bank hangs over the water - cutting the edge' : 'the bank is too high to step onto - cutting a step'}: ${cut.blocks.map(b => `${b.name} ${fmt(b.position)}`).join(', ')} (${Math.round(cut.ms / 100) / 10}s)`)
  riding = true
  try { for (const b of cut.blocks) if (bot.vehicle !== e || !await act.dig(bot, b.position, { noWalk: true })) return false } finally { riding = false }
  return bot.vehicle === e
}

// The nearest dry ground to stand on (the director's "get out of the sea" at night). Loaded columns only.
function nearestLand (bot, radius = 48) {
  const me = bot.entity.position
  const refY = Math.floor(me.y) + 12
  for (let r = 1; r <= radius; r++) {
    let best = null; let bd = Infinity
    for (let dx = -r; dx <= r; dx++) for (const dz of (Math.abs(dx) === r ? rangeInt(-r, r) : [-r, r])) {
      const x = Math.floor(me.x) + dx; const z = Math.floor(me.z) + dz
      const gy = world.groundY(bot, x, z, refY)
      if (gy == null || !world.standable(bot, x, gy + 1, z)) continue
      const fl = world.at(bot, x, gy, z); if (!fl || world.isWaterBlock(fl)) continue // (the water's own surface is no land)
      const d = Math.hypot(dx, dz)
      if (d < bd) { bd = d; best = { x, y: gy + 1, z } }
    }
    if (best) return best
  }
  return null
}
function rangeInt (a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o }

// Can the boat's box stand at (x,y,z)? true / false (something solid, or no water under it - aground or over a
// drop) / null (not loaded: unknown is never "clear").
function boxClear (bot, x, y, z, wy) {
  for (let cx = Math.floor(x - HALF); cx <= Math.floor(x + HALF); cx++) {
    for (let cz = Math.floor(z - HALF); cz <= Math.floor(z + HALF); cz++) {
      for (let cy = Math.floor(y); cy <= Math.floor(y + HEIGHT); cy++) {
        const b = world.at(bot, cx, cy, cz)
        if (!b) return null
        if (world.isSolid(b)) return false
      }
    }
  }
  const w = world.at(bot, x, wy, z)
  if (!w) return null
  return world.isWaterBlock(w)
}
// (every quarter block from the bow on: a boat already alongside a bank must not "see" open water two blocks out
//  through the corner it is touching - it never moved, pressed against an islet)
function aheadClear (bot, pos, yaw, wy, dist = 3) {
  for (let k = 0.25; k <= dist; k += 0.25) {
    const c = boxClear(bot, pos.x - Math.sin(yaw) * k, pos.y, pos.z - Math.cos(yaw) * k, wy)
    if (c !== true) return c
  }
  return true
}

// Where to point the bow: the target's bearing, else the smallest turn off it with open water ahead. An islet on
// the line is steered round; deep land (bigLandAhead) or nothing open at all is the shore.
// (out to square across and a little back: alongside a bank the only way off it is sideways)
const OFFSETS = [0, 0.3, -0.3, 0.6, -0.6, 0.9, -0.9, 1.2, -1.2, 1.57, -1.57, 2.0, -2.0]
function heading (bot, pos, wy, target) {
  const b = bearing(pos, target)
  const straight = aheadClear(bot, pos, b, wy)
  if (straight === true) return { yaw: b }
  if (straight === null) return { unknown: true }
  if (bigLandAhead(scanLine(bot, pos, target, 32), world.dist2(pos, target))) return { shore: true, yaw: b }
  for (const o of OFFSETS.slice(1)) if (aheadClear(bot, pos, b + o, wy) === true) return { yaw: b + o, round: true }
  return { shore: true, yaw: b }
}

// ---- ocean monuments -----------------------------------------------------------------------------
// ROUND A MONUMENT, NOT OVER IT: an elder guardian lays five minutes of slow digging on anyone within 50 blocks, and the guardians shoot what floats by. Three hits of 4.9 in twelve minutes'
// sailing, at three monuments, and a night's hole that took a minute to dig, 2026-12-24 16:05-16:17. Its own bricks tell it from as far as the chunks are loaded (some 165 blocks), long before
// a guardian is in view. A few of them are somebody's wall: three chunks of them together, at the sea's own depth, are a monument
const MONUMENT_RE = /^(prismarine_bricks|dark_prismarine)$/
const KEEP_OFF = 48 // (from its chunks' edge: the elders sit well inside them)
const MON_SIGHT = 11 // (chunks)
let monSeen = null // ({ x, z, at, boxes }: looked for anew every 16 blocks, or as the chunks come in)
const monSaid = [] // (where: said once each - its middle moves as its chunks come in)
function monuments (bot) {
  const me = bot.entity.position
  if (monSeen && monSeen.bot === bot && Date.now() - monSeen.at < 5000 && world.dist2(monSeen, me) < 16) return monSeen.boxes
  const states = world.stateIds(bot, MONUMENT_RE); const hit = []
  if (states.size) {
    const c0x = Math.floor(me.x) >> 4; const c0z = Math.floor(me.z) >> 4; const base = bot.game.minY >> 4
    for (let cx = c0x - MON_SIGHT; cx <= c0x + MON_SIGHT; cx++) for (let cz = c0z - MON_SIGHT; cz <= c0z + MON_SIGHT; cz++) {
      const col = bot.world.getColumn(cx, cz); if (!col || !col.sections) continue
      if ([2, 3].some(sy => { const s = col.sections[sy - base]; return !!s && world.sectionMay(s, states) })) hit.push({ cx, cz })
    }
  }
  const boxes = []
  while (hit.length) {
    const grp = [hit.pop()]
    for (let i = 0; i < grp.length; i++) for (let k = hit.length - 1; k >= 0; k--) if (Math.abs(hit[k].cx - grp[i].cx) <= 2 && Math.abs(hit[k].cz - grp[i].cz) <= 2) grp.push(...hit.splice(k, 1))
    if (grp.length < 3) continue
    const xs = grp.map(g => g.cx * 16); const zs = grp.map(g => g.cz * 16)
    boxes.push({ x1: Math.min(...xs) - KEEP_OFF, x2: Math.max(...xs) + 15 + KEEP_OFF, z1: Math.min(...zs) - KEEP_OFF, z2: Math.max(...zs) + 15 + KEEP_OFF, y1: -64, y2: 320 })
    const mx = Math.round((Math.min(...xs) + Math.max(...xs) + 15) / 2); const mz = Math.round((Math.min(...zs) + Math.max(...zs) + 15) / 2)
    if (!monSaid.some(q => world.dist2(q, { x: mx, z: mz }) < 96)) { monSaid.push({ x: mx, z: mz }); log('move', `boat: an ocean monument about ${mx},${mz}, ${Math.round(Math.hypot(mx - me.x, mz - me.z))}b off - ${KEEP_OFF}b kept from it`) }
  }
  // (two whose rims overlap are one to go round)
  for (let i = 0; i < boxes.length; i++) for (let k = boxes.length - 1; k > i; k--) { const a = boxes[i]; const b = boxes[k]; if (a.x1 <= b.x2 && b.x1 <= a.x2 && a.z1 <= b.z2 && b.z1 <= a.z2) { a.x1 = Math.min(a.x1, b.x1); a.x2 = Math.max(a.x2, b.x2); a.z1 = Math.min(a.z1, b.z1); a.z2 = Math.max(a.z2, b.z2); boxes.splice(k, 1); k = boxes.length } }
  monSeen = { bot, x: me.x, z: me.z, at: Date.now(), boxes }
  return boxes
}
const inRim = (b, p, by = 0) => p.x >= b.x1 - by && p.x <= b.x2 + by && p.z >= b.z1 - by && p.z <= b.z2 + by
// The next point to steer for round a monument between `from` and `target`: null with none in the way, with the target inside its rim, or where the way round is over land (a coast's
// monument: past it as before - better a hit than a shore nobody asked for)
function roundMonument (bot, from, target) {
  const bs = monuments(bot); if (!bs.length) return null
  const q = require('./move').roundTheirs(from, target, bs); if (!q || (q.x === target.x && q.z === target.z)) return null
  return /l{8}/.test(scanLine(bot, from, q, 160)) ? null : q
}
// A PLACE ONLY LOOKED AT (a lead's end: a point of the map) INSIDE A MONUMENT'S RIM is seen from the rim: is `from` there?
function rimReached (bot, from, target, by = 12) { return monuments(bot).some(b => inRim(b, target) && inRim(b, from, by)) }

// ---- getting a boat ------------------------------------------------------------------------------
function boatItem (bot) { return inv.items(bot).find(i => BOAT_ITEM_RE.test(i.name)) || null }
async function ensureBoat (bot, { shouldStop } = {}) {
  if (boatItem(bot)) return true
  // a boat takes a crafting table, and a table takes ground: in the water there is no making one - so step back onto the
  // beach first (in the shallows at the shore it gave up at once and swam 500 blocks of open sea, 2026-09-27)
  if (!onLand(bot)) {
    const land = nearestLand(bot, 8)
    if (!land) { log('move', 'boat: afloat with no land within 8 to make one on'); return false }
    await require('./move').goTo(bot, new goals.GoalBlock(land.x, land.y, land.z), { timeoutMs: 15000, stuckMs: 5000, dig: false, place: false, label: 'onto the beach', shouldStop })
    if (!onLand(bot)) { log('move', `boat: couldn't get onto the beach at ${fmt(land)}`); return false }
  }
  const craft = require('./craft')
  const w = craft.preferredWood(bot, 5)
  const start = bot.entity.position.clone()
  log('move', `boat: getting one of ${w} or the nearest wood for the crossing`)
  provisioning = true
  try {
    // (the bank within a short walk, else planks from the pack or the nearest trees - never a trek back home)
    await craft.ensureWooden(bot, '_boat', { shouldStop: () => (shouldStop && shouldStop()) || world.dist2(bot.entity.position, start) > 80 })
  } catch (e) { log('move', `boat: getting one threw: ${e.message}`) } finally { provisioning = false }
  return !!boatItem(bot)
}

// ---- launching ----------------------------------------------------------------------------------
function boatNear (bot, p, r, exclude) {
  let best = null; let bd = Infinity
  for (const e of Object.values(bot.entities)) {
    if (!e || !e.position || !BOAT_ENTITY_RE.test(e.name || '') || exclude.has(e.id)) continue
    const d = Math.hypot(e.position.x - p.x, e.position.z - p.z)
    if (d <= r && d < bd) { bd = d; best = e }
  }
  return best
}
// A BOAT BESIDE ME IN THE WATER, in the click's reach (further, mount() walks - and a walk waits on the reflex that asked; audit). `own`: only the one I put on
// the water myself - just left, or left by a restart in the middle of its pickup. Another player's at its mooring is not mine to ride off with (audit)
function beside (bot, { own = false } = {}) {
  if (!bot.entity || bot.vehicle || !world.feetInWater(bot)) return null
  const e = boatNear(bot, bot.entity.position, 2.5, new Set())
  return e && e.position.distanceTo(bot.entity.position) < 2.8 && (!own || isMine(e)) ? e : null
}
function isMine (e) { return !!(e && e.uuid) && mem.get().myBoat === e.uuid }
// THE HULL OVER THE BODY: 1.375 across, the body 0.6 - the server lays the body flat under it and refuses every stroke up
function hullOver (bot, e) { const p = bot.entity.position; return !!e && Math.abs(e.position.x - p.x) < 1 && Math.abs(e.position.z - p.z) < 1 && e.position.y > p.y + 0.3 }
// Broken from below, no stroke needed (mount refused): a sword's one blow, a fist's five. Its item floats up; taken by whoever comes by it
async function breakHull (bot, e) {
  await inv.equipWeapon(bot).catch(() => {})
  for (let i = 0; i < 8 && bot.entities[e.id] && !bot.vehicle; i++) { await bot.lookAt(e.position.offset(0, 0.3, 0), true).catch(() => {}); bot.attack(e); await sleep(250) }
  return !bot.entities[e.id]
}
async function mount (bot, e) {
  for (let i = 0; i < 3 && bot.vehicle !== e; i++) {
    if (!e.isValid && !bot.entities[e.id]) return false
    const d = bot.entity.position.distanceTo(e.position)
    if (d > 2.8) await require('./move').goTo(bot, new goals.GoalNear(e.position.x, e.position.y, e.position.z, 1), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'to the boat' })
    // (no crouch from the click until we are seated: seated, sneak is the dismount key, and until bot.vehicle is set
    //  the edge guard's ledge crouch pressed it again at a launch from a bank - a declared hold, 2026-09-27)
    const letGo = require('./reflex').holdNoSneak()
    try {
      try { bot.setControlState('sneak', false) } catch {}
      await bot.lookAt(e.position.offset(0, 0.3, 0), true).catch(() => {})
      try { bot.mount(e) } catch {}
      for (let k = 0; k < 20 && bot.vehicle !== e; k++) await sleep(100)
    } finally { letGo() }
  }
  return bot.vehicle === e
}
// Put the boat on the water and get in. Returns the boat entity, or null with the reason logged.
const WILD_RE = /^(vine|bamboo|leaf_litter|short_grass|tall_grass|fern|large_fern|short_dry_grass|tall_dry_grass|bush|firefly_bush|dead_bush|cave_vines|cave_vines_plant|glow_lichen|hanging_roots|pale_hanging_moss|small_dripleaf|big_dripleaf|big_dripleaf_stem)$/
function wildPlant (b) {
  if (!b || !b.diggable) return false
  if (WILD_RE.test(b.name)) return true
  if (!world.LEAF_RE.test(b.name)) return false
  let p = {}; try { p = b.getProperties() || {} } catch {} return p.persistent === false || p.persistent === 'false'
}
// ANOTHER SHORE TO LAUNCH FROM, past where the boat's failures are this one's (16 blocks, travel's own count): dry ground beside open water, the look to it clear. The least walk
// and way on, of what is loaded; `not`: the shores tried. Every retry from the old one is refused before a boat is taken in hand, so a walk home stood there for good (audit)
// (ONE THE FEET GET TO: the ground walked from here, a stream of four cells swum - out of the night's hole too. By distance alone it sent the walk twice at a
//  bank it had no way to, 2026-12-24 16:34)
const SWUM = 4
async function footing (bot, far = 64) {
  const s = world.standCell(bot); const seen = new Map(); const q = []; let n = 0
  const add = (x, y, z, wet) => { const k = x + ',' + y + ',' + z; if (seen.has(k) && seen.get(k) <= wet) return; seen.set(k, wet); q.push([x, y, z, wet]) }
  add(s.x, s.y, s.z, 0); let hole = true
  for (let i = 0; i < q.length || hole; i++) {
    if (i >= q.length) { // (nowhere to go from here: shut in or in a hole - the walk digs itself out, and goes on from the ground round it)
      hole = false; if (seen.size > 40) break
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) { const g = world.groundY(bot, s.x + dx, s.z + dz, s.y + 8); if (g != null && g + 1 > s.y && world.standable(bot, s.x + dx, g + 1, s.z + dz)) add(s.x + dx, g + 1, s.z + dz, 0) }
      if (i >= q.length) break
    }
    if (++n % 200 === 0) await new Promise(resolve => setImmediate(resolve))
    const [x, y, z, wet] = q[i]; if (seen.get(x + ',' + y + ',' + z) < wet) continue
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const X = x + dx; const Z = z + dz; if (Math.abs(X - s.x) > far || Math.abs(Z - s.z) > far) continue
      for (const Y of [y + 1, y, y - 1, y - 2, y - 3]) {
        const c = world.at(bot, X, Y, Z); const h = world.at(bot, X, Y + 1, Z); if (!c || !h) continue
        if (world.isWaterBlock(c)) { if (world.isAirish(h) && wet < SWUM) add(X, Y, Z, wet + 1); if (Y <= y) break; continue }
        if (world.standable(bot, X, Y, Z)) { if (Y <= y || world.isAirish(world.at(bot, x, y + 2, z))) add(X, Y, Z, 0); break }
        if (Y < y && c.boundingBox === 'block') break
      }
    }
  }
  return seen
}
async function otherShore (bot, from, target, not = []) {
  const walked = await footing(bot)
  const me = bot.entity.position; const refY = Math.floor(me.y) + 6; const move = require('./move'); let best = null; let bs = Infinity; let n = 0
  for (let dx = -45; dx <= 45; dx += 3) for (let dz = -45; dz <= 45; dz += 3) {
    if (++n % 60 === 0) await new Promise(resolve => setImmediate(resolve))
    const x = Math.floor(from.x) + dx; const z = Math.floor(from.z) + dz; const p = { x: x + 0.5, z: z + 0.5 }
    const s = world.dist2(me, p) + world.dist2(p, target); if (s >= bs || world.dist2(from, p) < 21) continue
    const c = openCell(bot, x, z, refY); if (!c) continue
    for (let ox = -3; ox <= 3; ox++) for (let oz = -3; oz <= 3; oz++) for (const y of [c.y + 1, c.y + 2]) {
      const q = { x: x + ox, y, z: z + oz }; const at = new Vec3(q.x + 0.5, y, q.z + 0.5)
      if (s >= bs || !clearOfUs(at, c) || world.dist2(from, at) < 18 || not.some(o => world.dist2(o, at) < 12) || !world.standable(bot, q.x, y, q.z) || world.isWaterBlock(world.at(bot, q.x, y, q.z)) || !walked.has(q.x + ',' + y + ',' + q.z)) continue
      const eye = at.offset(0, 1.62, 0); const aim = new Vec3(c.x + 0.5, c.y + 0.85, c.z + 0.5)
      if (eye.distanceTo(aim) > 3.8 || rayBlock(bot, eye, aim, c) || move.inForeign(at)) continue
      bs = s; best = q
    }
  }
  return best
}
async function launch (bot, target, { shouldStop } = {}) {
  const move = require('./move')
  let c = chooseLaunch(bot, target)
  if (!c) { log('move', `boat: no open water to launch on near ${fmt(bot.entity.position)}`); return null }
  const aim = () => new Vec3(c.x + 0.5, c.y + 0.85, c.z + 0.5) // (the top face of the water: source water is 8/9 high)
  const eyeTo = () => bot.entity.position.offset(0, 1.62, 0).distanceTo(aim())
  if (eyeTo() > 4) {
    await move.goTo(bot, new goals.GoalNear(c.x, c.y + 1, c.z, 2), { timeoutMs: 20000, stuckMs: 6000, dig: false, place: false, label: 'to the water\'s edge', shouldStop })
    c = (eyeTo() > 4 && chooseLaunch(bot, target, 4)) || c
    if (eyeTo() > 4.3) { log('move', `boat: couldn't get within reach of the water at ${fmt(c)}`); return null }
  }
  const it = boatItem(bot)
  if (!it) return null
  const before = new Set(Object.values(bot.entities).filter(e => e && BOAT_ENTITY_RE.test(e.name || '')).map(e => e.id))
  const n0 = inv.count(bot, it.name) // (the item before the use: kept means the server refused it - the failure line's evidence)
  try { await bot.equip(it, 'hand') } catch (e) { log('move', `boat: couldn't hold the ${it.name}: ${e.message}`); return null }
  move.stopMoving(bot)
  // (STANDING, and nobody else at the look: set down while still falling off the bank's lip, and twice with the air row turning the head to the bank, no boat came of it, 2026-12-24 16:31)
  { const rf = require('./reflex'); if (rf.active()) { await rf.waitClear(20000); if (rf.active() || (shouldStop && shouldStop())) return null; try { await bot.equip(it, 'hand') } catch { return null } move.stopMoving(bot) } }
  if (!swimming(bot)) await require('./gather').landed(bot, 1000)
  // (THE CELL FITS WHERE WE STAND NOW - after the walk to the edge, or a drift in the shallows: in reach, clear of our box,
  //  the look to it open; else the nearest from here that fits. Standing in the plant that blocks every look - a cane
  //  column - a step out of it first, onto a free cell beside)
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const aimOf = cc => new Vec3(cc.x + 0.5, cc.y + 0.85, cc.z + 0.5)
  const whyNot = cc => {
    if (!clearOfUs(bot.entity.position, cc)) return `too close under me (${sepOf(bot.entity.position, cc)} apart, ${BOAT_CLEAR.toFixed(2)} wanted)`
    if (eye().distanceTo(aimOf(cc)) > 4) return 'out of reach'
    const b = rayBlock(bot, eye(), aimOf(cc), cc); return b ? `the look to it meets the ${b.name} at ${fmt(b.position)}` : null
  }
  const why0 = whyNot(c)
  if (why0) {
    const was = c; const fits = cc => !whyNot(cc)
    let c2 = chooseLaunch(bot, target, 4, fits)
    // (A VINE IN THE LOOK is cut, as a hand does: three refusals in 20 ms were "the boat keeps failing here", and the walk home ended at the shore, 2026-12-24 15:13. A wild
    //  plant only, by act.dig's own rules: a cane is somebody's crop, a leaf that was set by hand somebody's hedge. Afloat a vine takes 1.5s, five times the ground's; audit)
    let cut = 0
    for (let k = 0; k < 3 && !c2 && !(shouldStop && shouldStop()); k++) {
      const b = clearOfUs(bot.entity.position, was) && eye().distanceTo(aimOf(was)) <= 4 ? rayBlock(bot, eye(), aimOf(was), was) : null
      if (!b || !wildPlant(b) || !await require('./act').dig(bot, b.position, { noWalk: true, timeoutMs: 9000 }).catch(() => false)) break
      cut++
      log('move', `boat: cut the ${b.name} at ${fmt(b.position)} out of the look to the water`)
      c2 = fits(was) ? was : chooseLaunch(bot, target, 4, fits)
    }
    if (!c2) {
      const me = bot.entity.position; const fx = Math.floor(me.x); const fy = Math.floor(me.y); const fz = Math.floor(me.z)
      if (!rayPass(world.at(bot, fx, fy, fz)) || !rayPass(world.at(bot, fx, fy + 1, fz))) {
        let st = null; let sd = Infinity
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const y of [fy, fy + 1, fy - 1]) {
          if (!dx && !dz) continue
          const x = fx + dx; const z = fz + dz
          if (!world.standable(bot, x, y, z) || !rayPass(world.at(bot, x, y, z)) || !rayPass(world.at(bot, x, y + 1, z))) continue
          const d = world.dist2({ x: x + 0.5, z: z + 0.5 }, target); if (d < sd) { sd = d; st = { x, y, z } }
        }
        if (st) {
          { const hb = world.at(bot, fx, fy + 1, fz); const fb = world.at(bot, fx, fy, fz); const inB = !rayPass(hb) ? hb : fb; log('move', `boat: standing in the ${(inB && inB.name) || '?'} - a step out of it to ${fmt(st)}`) }
          await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'out of the plant', shouldStop })
          move.stopMoving(bot)
          c2 = chooseLaunch(bot, target, 4, fits)
        }
      }
    }
    if (!c2) { log('move', `boat: the water at ${fmt(was)}: ${why0} - and no other fits from here, not set down`); return null }
    if (cut) { const again = boatItem(bot); if (!again) return null; try { await bot.equip(again, 'hand') } catch { return null } } // (the dig took a tool in hand - whichever cell it is now)
    c = c2
    log('move', `boat: the water at ${fmt(was)}: ${why0} - setting it down at ${fmt(c)} instead`)
  }
  await bot.lookAt(aim(), true).catch(() => {})
  await sleep(150) // (the look goes out on the next physics tick; use_item carries it too, belt and braces)
  bot.activateItem()
  const atUse = { p: bot.entity.position.clone(), yaw: bot.entity.yaw, pitch: bot.entity.pitch, g: bot.entity.onGround, w: bot.entity.isInWater } // (the body AT the use - the wait below is 2.5s)
  let e = null
  for (let k = 0; k < 25 && !e; k++) { await sleep(100); e = boatNear(bot, aim(), 3, before) }
  try { bot.deactivateItem() } catch {}
  // (EVIDENCE: one launch in four made no boat - 20 against 58 launched on 2026-11-15, three in a row in the water after a
  //  fall ending the flower forest expedition at 15:47. Where the body stood, the eye against the water's top, what the look
  //  hits first, the look sent against the one wanted, the item kept or spent, a boat spawned off the aim - the cause from
  //  the next failures, not a guess; audit R2)
  if (!e) {
    let why = ''
    try {
      const me = atUse.p; const feet = world.at(bot, Math.floor(me.x), Math.floor(me.y), Math.floor(me.z))
      const head = world.at(bot, Math.floor(me.x), Math.floor(me.y + 1.62), Math.floor(me.z))
      const hit = bot.blockAtCursor ? bot.blockAtCursor(5) : null
      const want = aim().minus(me.offset(0, 1.62, 0)); const wYaw = Math.atan2(-want.x, -want.z); const wPitch = Math.atan2(want.y, Math.hypot(want.x, want.z))
      const boats = Object.values(bot.entities).filter(x => x && x.position && BOAT_ENTITY_RE.test(x.name || '') && !before.has(x.id) && x.position.distanceTo(me) < 8).map(x => `${x.name} ${x.position.distanceTo(aim()).toFixed(1)}b from the aim`)
      why = ` (at the use: me ${fmt(me)} ${sepOf(me, c)} apart from the cell${atUse.w ? ' in water' : ''}${atUse.g ? ' on ground' : ''}, feet ${feet ? feet.name : '?'}, head ${head ? head.name : '?'}, eye ${(me.y + 1.62 - (c.y + 0.89)).toFixed(2)} over the water's top, ${me.offset(0, 1.62, 0).distanceTo(aim()).toFixed(2)}b to it, the look now hits ${hit ? hit.name + '@' + fmt(hit.position) : 'nothing solid'}, yaw/pitch ${atUse.yaw.toFixed(2)}/${atUse.pitch.toFixed(2)} for ${wYaw.toFixed(2)}/${wPitch.toFixed(2)} (now ${bot.entity.yaw.toFixed(2)}/${bot.entity.pitch.toFixed(2)}), ${it.name} ${n0} -> ${inv.count(bot, it.name)}${boats.length ? ', new boats near: ' + boats.join('; ') : ', no new boat within 8'})`
    } catch {}
    log('move', `boat: placed the ${it.name} at ${fmt(c)} but no boat appeared${why}`); return null
  }
  if (e.uuid) mem.set('myBoat', e.uuid) // (the server's own name for it: the same after a login)
  await sleep(400) // (let it settle on the surface before stepping in)
  if (!await mount(bot, e)) { log('move', `boat: couldn't get into the boat at ${fmt(e.position)}`); await pickUp(bot, e); return null }
  log('move', `boat: launched at ${fmt(e.position)} (${Math.round(world.dist2(e.position, target))}b to ${fmt(target)}; ${sepOf(atUse.p, c)} apart at the use)`)
  return e
}

// ---- the ride ------------------------------------------------------------------------------------
// (26.3: a server counts the client's movement by CLIENT TICK - a second position between two tick_ends is a kick - and
//  this ride has its own 50ms clock, which a slow turn of the event loop runs twice inside one tick. So on 26.3 the ride's
//  latest state waits for the tick ('clientTick', the patched physics' hook) and goes out once inside it, as a player's
//  client sends it; older servers get it at once, as before; audit)
let rideDue = null; let rideHook = null
function sendRide (bot, pos, yaw, v) {
  if (!bot._client.__mc263compat) return writeRide(bot, pos, yaw, v)
  rideDue = { x: pos.x, y: pos.y, z: pos.z, yaw, v }
  if (rideHook !== bot) {
    rideHook = bot
    bot.on('clientTick', () => { const r = rideDue; rideDue = null; if (r && bot.vehicle) writeRide(bot, r, r.yaw, r.v) })
  }
}
function writeRide (bot, pos, yaw, v) {
  const conv = require('mineflayer/lib/conversions')
  const y = conv.toNotchianYaw(yaw)
  try {
    bot._client.write('vehicle_move', { x: pos.x, y: pos.y, z: pos.z, yaw: y, pitch: 0, onGround: false })
    bot._client.write('look', { yaw: y, pitch: 0, flags: { onGround: false, hasHorizontalCollision: false } })
    bot._client.write('steer_boat', { leftPaddle: v > 0.02, rightPaddle: v > 0.02 }) // (the paddles others see)
  } catch {}
}
// Steer for the target until the shore (or the target) is reached. Returns { ok, why, pos, wy }:
//   ok  'shore' (land ahead to step onto) / 'arrived'
//   !ok 'stopped' / 'thrown out' / 'no headway' / 'unloaded' / 'server refuses' / 'not on water'
async function drive (bot, target, { range = 3, cancelled = () => false, look = false } = {}) {
  const e = bot.vehicle
  const pos = e.position.clone()
  let wy = Math.floor(pos.y - 0.2)
  if (!world.isWaterBlock(world.at(bot, pos.x, wy, pos.z))) wy--
  if (!world.isWaterBlock(world.at(bot, pos.x, wy, pos.z))) return { ok: false, why: 'not on water', pos, wy }
  let yaw = bearing(pos, target); let v = 0
  const start = pos.clone(); const t0 = Date.now()
  let best = world.dist2(pos, target); let bestAt = t0; let unknownSince = 0; let lastLog = t0
  let asked = pos.clone() // (where the way was last looked over for a monument: the caller did as it set out)
  let still = { p: pos.clone(), at: t0 } // (where it last lay still, and since when)
  let fixes = []
  const onFix = p => { pos.set(p.x, p.y, p.z); fixes.push(Date.now()) } // the server put the boat back
  bot._client.on('vehicle_move', onFix)
  riding = true
  const done = (ok, why) => ({ ok, why, pos: pos.clone(), wy, travelled: Math.round(world.dist2(start, pos)) })
  try {
    for (;;) {
      await sleep(50)
      const now = Date.now()
      if (bot.vehicle !== e) return done(false, 'thrown out')
      if (cancelled()) { sendRide(bot, pos, yaw, 0); return done(false, 'stopped') }
      const d = world.dist2(pos, target)
      if (d < best - 1) { best = d; bestAt = now }
      // (a wide one with two to spare: the walk's own arrival counts whole cells, and just inside it by water was a swim of one block to go)
      if (d <= (range > 8 ? range - 2 : range) || (look && rimReached(bot, pos, target))) return done(true, 'arrived')
      // (A MONUMENT COME INTO VIEW ON THE LINE: the caller takes the next point round it, still in the boat. Inside its rim already: on, the shortest way out is as good as ours)
      if (world.dist2(asked, pos) >= 16) { asked = pos.clone(); if (!monuments(bot).some(b => inRim(b, pos)) && roundMonument(bot, pos, target)) return done(true, 'monument') }
      if (world.dist2(still.p, pos) > 0.5) still = { p: pos.clone(), at: now }
      if (now - bestAt > 20000 || now - still.at > 8000) return done(false, 'no headway')
      fixes = fixes.filter(t => now - t < 5000)
      if (fixes.length > 20) return done(false, 'server refuses')
      const h = heading(bot, pos, wy, target)
      if (h.unknown) {
        // chunks ahead not here yet: wait for them, as a player does
        v = 0; bestAt = now; still.at = now; if (!unknownSince) unknownSince = now // (waiting is not a lack of headway)
        if (now - unknownSince > 20000) return done(false, 'unloaded')
        sendRide(bot, pos, yaw, 0); continue
      }
      unknownSince = 0
      if (h.shore) {
        // deep land ahead: close in until the bow touches or a step-off cell is right alongside (the boat is picked
        // up from the bank after)
        if (offSpot(bot, pos, wy, target) || boxClear(bot, pos.x - Math.sin(h.yaw) * 0.3, pos.y, pos.z - Math.cos(h.yaw) * 0.3, wy) !== true) return done(true, 'shore')
      }
      const turn = angDiff(h.yaw, yaw)
      yaw += Math.max(-TURN, Math.min(TURN, turn))
      v = (v + (Math.abs(turn) < 0.6 ? ACCEL : ACCEL / 4)) * FRICTION
      if (h.shore) v = Math.min(v, 0.1)
      const nx = pos.x - Math.sin(yaw) * v; const nz = pos.z - Math.cos(yaw) * v
      if (boxClear(bot, nx, pos.y, nz, wy) === true) pos.set(nx, pos.y, nz); else v = 0
      sendRide(bot, pos, yaw, v)
      e.position.set(pos.x, pos.y, pos.z)
      bot.entity.position.set(pos.x, pos.y, pos.z)
      bot.entity.yaw = yaw
      if (now - lastLog > 30000) { lastLog = now; log('move', `boat: ${Math.round(d)}b to go, at ${fmt(pos)}${h.round ? ' (steering round land)' : ''}`) }
    }
  } finally {
    bot._client.removeListener('vehicle_move', onFix)
    riding = false
  }
}

// Step off onto `spot` (offSpot: the way to face for it); none: the server stands us on the boat.
// (`from`: where the boat lies, as the spot was reckoned from. e.position is no such thing for long: every entity packet about the boat rewrites it with where the
//  server had it a few ticks ago, and it was sent back as the truth - 0.07 off, the point 0.03 past the edge of the bank's cell, over water: put on the boat, 2026-12-23 16:52)
async function dismount (bot, spot, from = null) {
  const conv = require('mineflayer/lib/conversions')
  const e = bot.vehicle
  if (!e) return true
  riding = true // (still ours until the server lets go)
  try {
    if (spot) {
      // (the boat turned that way first: the server holds a rider within 105 degrees of the bow)
      const at = (from || e.position).clone()
      for (let k = 0; k < 3; k++) { sendRide(bot, at, spot.yaw, 0); await sleep(50) }
      const y = conv.toNotchianYaw(spot.yaw)
      try { bot._client.write('look', { yaw: y, pitch: 0, flags: { onGround: false, hasHorizontalCollision: false } }) } catch {}
    }
    // 1.21.6+: getting out is the sneak key (player_input shift); mineflayer's dismount() still sends jump
    for (let i = 0; i < 3 && bot.vehicle; i++) {
      try { bot._client.write('player_input', { inputs: { shift: true } }) } catch {}
      for (let k = 0; k < 15 && bot.vehicle; k++) await sleep(100)
      try { bot._client.write('player_input', { inputs: { shift: false } }) } catch {}
    }
  } finally { riding = false }
  if (bot.vehicle) return false
  // the server's teleport switches mineflayer's physics back on; give it a moment to land us
  for (let k = 0; k < 20 && !bot.entity.onGround; k++) await sleep(100)
  return true
}

// Break the boat we left (a boat hit enough drops itself) and pick it up.
async function pickUp (bot, e) {
  const move = require('./move')
  const act = require('./act')
  const had = inv.count(bot, n => BOAT_ITEM_RE.test(n))
  const t0 = Date.now()
  let last = e.position.clone()
  await inv.equipWeapon(bot).catch(() => {})
  while (Date.now() - t0 < 12000 && bot.entities[e.id]) {
    last = e.position.clone()
    if (bot.entity.position.offset(0, 1.62, 0).distanceTo(e.position) > 3.4) { // (reach is to the boat's box, 0.7 round its middle)
      const bp = e.position.clone(); const mp = bot.entity.position.clone()
      const r = await move.goTo(bot, new goals.GoalNear(e.position.x, e.position.y, e.position.z, 2), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'to the boat' })
      // (again only if something changed - the boat drifted, or we got somewhere: a boat left behind is cheap, a 12s
      //  loop at a shore is not; audit 2026-09-28)
      if (move.isVerdict(r) && e.position.distanceTo(bp) < 0.5 && bot.entity.position.distanceTo(mp) < 1) { log('boat', `the boat at ${Math.floor(e.position.x)},${Math.floor(e.position.z)} can't be reached (${r.why}) - left`); break }
      continue
    }
    await bot.lookAt(e.position.offset(0, 0.3, 0), true).catch(() => {})
    bot.attack(e)
    await sleep(350)
  }
  if (bot.entities[e.id]) { log('move', `boat: couldn't break the boat at ${fmt(last)} - left it`); return false }
  // the boat item floats where the boat was and DRIFTS (twice on 2026-09-24 it floated off while the walk aimed at the
  // spot the boat had been): follow the boat item itself, wherever it has got to, for a few tries
  const boatDrop = () => act.droppedItems(bot, 10).filter(d => { try { return BOAT_ITEM_RE.test(d.getDroppedItem().name) } catch { return false } })
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
  for (let k = 0; k < 6 && inv.count(bot, n => BOAT_ITEM_RE.test(n)) <= had; k++) {
    const drop = boatDrop()
    if (!drop) { await sleep(400); continue }
    await move.goTo(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.5), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'pickup' })
    await sleep(300)
  }
  const ok = inv.count(bot, n => BOAT_ITEM_RE.test(n)) > had
  log('move', ok ? 'boat: picked the boat back up' : `boat: broke the boat but didn't get it back (at ${fmt(last)})`)
  return ok
}

// ---- the crossing -----------------------------------------------------------------------------------
// Launch (unless already afloat), ride to the far shore, step off, take the boat. `cancelled` is the operator's
// stop only: a crossing is never abandoned mid-water for anything else (night on open water in a boat is safer
// than any shore we could reach by swimming). Returns { ok, why }.
async function cross (bot, target, { range = 3, through = false, look = false, shouldStop } = {}) { // (through: a point on the way - with no land at it, stay in the boat: 'afloat')
  const cancelled = control.token()
  { const b = beside(bot, { own: true }); if (b && !require('./move').inForeign(b.position)) log('move', `boat: one lies beside me in the water - ${await mount(bot, b) ? 'into it' : 'could not get into it'}`) }
  if (!inBoat(bot)) {
    if (!await ensureBoat(bot, { shouldStop })) { log('move', `boat: none to be had here (${fmt(bot.entity.position)}) - one goes in the kit from now on`); mem.set('wantBoat', true); return { ok: false, why: 'no boat' } }
    if (cancelled()) return { ok: false, why: 'stopped' }
    const from0 = bot.entity.position.clone()
    const e0 = await launch(bot, target, { shouldStop })
    if (!e0) return { ok: false, why: 'launch failed' }
    if (bot.vehicle) boarded = { id: bot.vehicle.id, x: from0.x, z: from0.z }
  }
  const e = bot.vehicle
  const r = await drive(bot, target, { range, cancelled, look })
  if (r.why === 'monument' && bot.vehicle === e) return { ok: true, why: 'afloat', travelled: r.travelled }
  if (r.why === 'stopped') { log('move', `boat: stopped afloat at ${fmt(r.pos)}`); return { ok: false, why: 'stopped' } }
  if (r.why === 'thrown out') { log('move', `boat: out of the boat at ${fmt(bot.entity.position)} (+${r.travelled} blocks)`); return { ok: false, why: 'thrown out' } }
  let spot = offSpot(bot, r.pos, r.wy, target)
  if (!spot && r.ok && !(through && r.why === 'arrived')) {
    // (the quicker of the two: along the shore to a place to get off, or a step cut into the bank here)
    const way = await landingWay(bot, r.pos, r.wy, target, cancelled, boarded && boarded.id === e.id ? boarded : null)
    // (a cut is timed with what the hand holds: the pickaxe, as the dig itself will - with a boat or a sword in it a stone bank read 37s a block and was never cut; audit)
    const pick = inv.bestTool(bot, 'pickaxe', 0); if (pick && r.why === 'shore' && (!bot.heldItem || bot.heldItem.name !== pick.name)) await bot.equip(pick, 'hand').catch(() => {})
    const cut = r.why === 'shore' && !cancelled() && bot.vehicle === e ? stepCut(bot, r.pos, r.wy) : null
    if (cut && (!way || cut.ms < way.len / SLOW * 50) ? await cutStep(bot, cut) : way && await rideAlong(bot, r.pos, r.wy, way.path, cancelled)) spot = offSpot(bot, r.pos, r.wy, target)
    else if (!cut && !way && r.why === 'shore' && !cancelled() && bot.vehicle === e) {
      const hang = hangCut(bot, r.pos, r.wy)
      if (hang && await cutStep(bot, hang) && await rideAlong(bot, r.pos, r.wy, [hang.to], cancelled) && !(spot = offSpot(bot, r.pos, r.wy, target))) {
        const c2 = stepCut(bot, r.pos, r.wy); if (c2 && !cancelled() && await cutStep(bot, c2)) spot = offSpot(bot, r.pos, r.wy, target)
      }
    }
  }
  if (bot.vehicle !== e) return { ok: false, why: 'thrown out' }
  if (cancelled()) return { ok: false, why: 'stopped' }
  if (through && r.ok && r.why === 'arrived' && !spot) return { ok: true, why: 'afloat', travelled: r.travelled }
  const wet = !spot && r.ok && r.why === 'arrived' // (where we were going is on the water: out of the boat there)
  if (!r.ok || (!spot && !wet)) log('move', `boat: ${r.ok ? 'no ground to step onto within 16' : r.why} at ${fmt(r.pos)} after +${r.travelled} blocks${spot ? ' - stepping ashore' : ''}`)
  if (!spot && !wet) return { ok: false, why: r.ok ? 'no landing' : r.why, travelled: r.travelled } // (afloat: travel decides - another heading, or swim)
  if (wet) await offBank(bot, r.pos, r.wy, cancelled)
  if (!await dismount(bot, spot, r.pos)) { log('move', `boat: couldn't get out at ${fmt(r.pos)}`); return { ok: false, why: 'stuck in the boat' } }
  const ashore = wet || onLand(bot)
  log('move', `boat: +${r.travelled} blocks, ${wet ? 'out on the water' : ashore ? 'landed' : `NOT ashore (meant ${spot.x},${spot.y},${spot.z})`} at ${fmt(bot.entity.position)} (${r.why})`)
  await pickUp(bot, e)
  return { ok: ashore, why: ashore ? r.why : 'not ashore', travelled: r.travelled }
}

// Clear of any bank before the boat is left on the water: the body comes down where the boat was, and a bank's edge over it is the
// one place it could not come up from. The shortest ride to open water, 8 at most; none: here.
async function offBank (bot, pos, wy, cancelled) {
  const open = p => { for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const y of [wy, wy + 1]) { const b = world.at(bot, p.x + dx, y, p.z + dz); if (!b || world.isSolid(b)) return false } return true }
  if (open(pos)) return
  for (let d = 1; d <= 8; d++) for (const o of YAWS.filter((_, i) => i % 3 === 0)) {
    const p = { x: pos.x - Math.sin(o) * d, y: pos.y, z: pos.z - Math.cos(o) * d }
    if (open(p) && aheadClear(bot, pos, o, wy, d) === true) { await rideAlong(bot, pos, wy, [p], cancelled); return }
  }
}
// Out of the boat wherever we are (travel giving up on it): swim from here.
async function leave (bot) {
  const e = bot.vehicle
  if (!e) return true
  const pos = e.position.clone(); const wy = Math.floor(pos.y - 0.2); const spot = offSpot(bot, pos, wy, null)
  if (!spot) await offBank(bot, pos, wy, control.token())
  const ok = await dismount(bot, spot, pos)
  if (ok) await pickUp(bot, e)
  return ok
}

module.exports = { footing, monuments, roundMonument, rimReached, otherShore, wildPlant, beside, isMine, hullOver, breakHull, mount, boatItem, scanLine, decideLeg, bigLandAhead, chooseLaunch, offSpot, stepCut, hangCut, offPoint, landingWay, offBank, nearestLand, boxClear, heading, ensureBoat, launch, drive, dismount, pickUp, cross, leave, swimming, inBoat, driving, busy, OPEN_WATER, LAUNCH_NEAR }
