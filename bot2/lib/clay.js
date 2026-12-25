'use strict'
// CLAY - the long pole of a brick build (~310 blocks for the basilica). Clay lies in discs on the bottom of
// shallow water: rivers, lakes, swamps, beaches. A player finds it by looking (the client sees through water:
// findBlocks lists it), walks to the water's edge and digs it with a shovel from the bank or wading, head above
// the surface - or, where the clay lies under 2-4 blocks of water (the common case: bank digging reaches only
// the clay right beside the bank), by DIVING like a player: swim out over it, sink to the bed, dig every clay
// block in reach on one breath, swim straight up, and pick the balls off the surface where they bob up. The dive is
// a declared, bounded exception to the air reflex (reflex.startDive); every walk here still keeps the head in air
// (a surface swim has the feet in the top water cell, the head out). The pier causeway this replaced cost a day
// for four balls (2026-09-22: the planner would not step between submerged pier blocks; the balls floated off).
// One trip is a big batch (the walk costs more than the digging): up to ~64 blocks, 256 balls.
// SAND too (2026-09-25): round the Notre-Dame site ~4000 sand blocks lie in sight - all but a dozen on the sea and lake
// beds, y44-61 - and the dry-land gather brought 5-23 a trip toward 2300 glass. The same skill takes a bed material
// by KIND: the block, the item it drops and how many, and its own memory of deposits dug out and ground scouted.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const control = require('./control')
const { log } = require('./log')

const gatherLib = () => require('./gather')
const craft = () => require('./craft')
const base = () => require('./base')

const KINDS = {
  clay: { name: 'clay', re: /^clay$/, item: 'clay_ball', dropRe: /^clay_ball$/, per: 4, unit: 'balls' },
  sand: { name: 'sand', re: /^sand$/, item: 'sand', dropRe: /^sand$/, per: 1, unit: 'sand' },
  ink: { name: 'ink', re: /(?!)/, item: 'ink_sac', dropRe: /^ink_sac$/, per: 2, unit: 'ink sacs', afloat: true }, // (a squid's, no block's: huntInk)
  kelp: { name: 'kelp', re: /^(kelp|kelp_plant)$/, item: 'kelp', dropRe: /^kelp$/, per: 1, unit: 'kelp', afloat: true },
  pickle: { name: 'pickle', re: /^sea_pickle$/, item: 'sea_pickle', dropRe: /^sea_pickle$/, per: 1, unit: 'sea pickles', afloat: true, deep: true } // (off the sea's bed by a breath each: divePickles)
}
let K = KINDS.clay // the kind this trip gathers (one trip at a time; gather() sets it)
function withKind (kind, fn) { const prev = K; K = KINDS[kind] || KINDS.clay; try { return fn() } finally { K = prev } }
const SEARCH_RADIUS = 320 // from home: past that a trip is most of a day
const REACH = 4.3 // eye to block centre: act.dig's own reach (depth-2 clay one block off the bank is 4.24)
// (4 while the body only let itself sink, 6s to a bed 4 deep. Pressed down it is there in one: 40 of 46 clay left at a deposit whose bed its own digs had deepened,
//  2026-12-23 13:06. In the test pool 5 and 6 deep give a ball a second with 8s of air left; 7 leaves no time for the balls)
const MAX_DIVE_DEPTH = 6 // water over the bed: deeper, the way down and up eats the breath
const DIVE_MS = 8000 // back at the surface by 8s of the 15s of air (the reflex's own hard limit is 11s)
const AIR_FULL_MS = 14000 // a dive starts on a full breath (a quick surface does not refill the air)
const EXHAUSTED_AFTER = 18 // scouting legs without a single diggable clay block: nothing within range

function balls (bot) { return inv.count(bot, K.item) }
function home () { return mem.get().home }
function key (p) { return `${p.x},${p.y},${p.z}` }

// Never in the base or the build (their ground is not ours to dig), nor in the safehouse.
function outOfZones (p) { return !move.inZone(p, 3) && !move.insideHut(p) }

// Clay we may dig without harm:
//  - under water: the hole just fills with water, nothing spreads onto land
//  - dry, with no water touching it at its level: ordinary ground
// but never a dry block beside the water (the bank): opening it lets the water out over the path we stand on.
function diggable (bot, p) {
  const up = world.at(bot, p.x, p.y + 1, p.z)
  if (!up) return false
  if (world.isWaterBlock(up)) return true
  if (!world.isAirish(up)) return false // buried: not ours to tunnel for
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (world.isWaterBlock(world.at(bot, p.x + dx, p.y, p.z + dz))) return false
  }
  return true
}

// Can a player stand here and breathe? Solid floor, feet in air or shallow water, HEAD IN AIR, outside the zones.
// The rule for every cell this skill walks to (a swim goes to a surface cell: floatCell).
function breathStand (bot, x, y, z) {
  const floor = world.at(bot, x, y - 1, z); const feet = world.at(bot, x, y, z); const head = world.at(bot, x, y + 1, z)
  if (!floor || !feet || !head) return false
  if (!world.isSolid(floor) || world.DANGER_FLOOR_RE.test(floor.name)) return false
  if (!(world.isAirish(feet) || world.isWaterBlock(feet)) || !world.isAirish(head)) return false
  return outOfZones({ x, y, z })
}
function eyeDist (s, x, y, z) { const ex = s.x + 0.5 - x; const ey = s.y + 1.62 - y; const ez = s.z + 0.5 - z; return Math.sqrt(ex * ex + ey * ey + ez * ez) }
// From the stand `s`, is the block `p` within dig reach? Never in our own column: the block under the feet is our
// floor.
function digsFrom (s, p) { return !(s.x === p.x && s.z === p.z) && eyeDist(s, p.x + 0.5, p.y + 0.5, p.z + 0.5) <= REACH }

// A cell to dig `p` from: a breathing stand with the block's centre within reach of the eye. Dry feet first, then
// the nearest to us.
function standFor (bot, p) {
  const me = bot.entity.position
  let best = null
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let fy = p.y + 1; fy <= p.y + 4; fy++) {
    const x = p.x + dx; const z = p.z + dz
    if (!breathStand(bot, x, fy, z) || !digsFrom({ x, y: fy, z }, p)) continue
    const wet = world.isWaterBlock(world.at(bot, x, fy, z)) ? 3 : 0
    const d = Math.hypot(x + 0.5 - me.x, fy - me.y, z + 0.5 - me.z) + wet
    if (!best || d < best.d) best = { x, y: fy, z, d }
  }
  return best
}

// Deposits dug out (or left with only clay no head-in-air cell reaches): not counted again.
function spent () { return mem.get()[K.name + 'Spent'] || [] }
function markSpent (p) { const k = K.name + 'Spent'; mem.update(m => { m[k] = (m[k] || []).concat([{ x: p.x, y: p.y, z: p.z }]).slice(-40) }); gatherLib().forgetResource(K.name, p) }
function nearSpent (p) { return spent().some(s => world.dist3(s, p) < 12) }
function inRange (p) { const h = home(); return !h || world.dist2(p, h) <= SEARCH_RADIUS }

// The clay we can see from here that is worth a walk, nearest first.
// Clay (and the water it lies under) that is under the open sky - a river, a lake, a beach. Water in a cave
// has air over it too: 2026-09-22 the scout walked to "water" at y33, y-2 and y-28 in a cave system and the bot
// died to zombies at y29. The height test first: it is the cheap one, and it runs on every water block in range.
// (the floor is the sea bed's, not home's level less 20: on a mountain home at y116 that ruled out every lake and
//  sea bed in sight - the open-sky test is what keeps the caves out)
function nearSurface (p) { const h = home(); return !h || p.y >= Math.min(h.y - 20, 40) }
function underSky (bot, p, most = MAX_DIVE_DEPTH + 2) {
  let y = p.y + 1
  for (let i = 0; i < most; i++, y++) { const b = world.at(bot, p.x, y, p.z); if (!b || !world.isWaterBlock(b)) break } // (the holes dug in the bed too)
  const top = world.at(bot, p.x, y, p.z)
  return !!top && world.isAirish(top) && world.openSky(bot, { x: p.x, y: y - 1, z: p.z })
}
// (sky: false inside a deposit already chosen from the surface - a block under the bank's lip is still ours)
// THE rule for clay worth going to - the scan here and the explore's "found some" test both use it. With two rules
// the explore stopped at clay of a deposit already dug out (the scan skips those), the scan saw nothing, and the bot
// explored again every 8s with a findBlocks each tick until the event loop starved and the supervisor killed the
// process - it came back up in the river and drowned (2026-09-23).
// (the cheap tests first: a sand bed is thousands of blocks, nearly all buried - diggable rules those out in a few reads)
// (under more water than a dive goes down it is no clay worth a walk; the diver at work digs on into its own holes, two deeper: `water`; audit)
function sought (bot, p, { sky = true, minY = -Infinity, water = MAX_DIVE_DEPTH } = {}) {
  return p.y >= minY && nearSurface(p) && diggable(bot, p) && outOfZones(p) && inRange(p) && !nearSpent(p) && (!sky || underSky(bot, p, water))
}
function claySought (bot, p, opts) { return withKind('clay', () => sought(bot, p, opts)) }
// (sky:false - clay under other clay at a deposit being dug - stays within a few blocks under that deposit: the same bed,
//  never the cave under the lake - audit #29, 2026-09-27)
function visibleClay (bot, maxDistance = 128, point, { sky = true, water } = {}) {
  const from = point || bot.entity.position
  const minY = sky ? -Infinity : Math.floor(from.y) - 4
  return world.findBlocks(bot, K.re, { maxDistance, count: 48, point: point ? new Vec3(point.x, point.y, point.z) : undefined, filter: b => sought(bot, b.position, { sky, minY, water }) })
}
// (`tried`: this trip's deposits left 'stuck' - the next one, never the same block again: see gatherInner)
function findDeposit (bot, tried = null) {
  const away = p => !tried || !tried.some(t => world.dist2(t, p) < 24)
  const seen = visibleClay(bot).find(b => away(b.position))
  if (seen) return seen.position
  const known = gatherLib().knownResource(K.name, bot.entity.position, { maxFromHome: SEARCH_RADIUS, filter: tried ? away : null })
  return known && !nearSpent(known) ? known : null
}

// Ticks to walk home from here (a little over walking pace, for the detours).
function walkTicks (bot) { const h = home(); return h ? world.walkTicks(bot.entity.position, h) : 0 }
// Stop digging when the daylight left is only the walk home and a margin: the director wants the bot home
// before dusk, and a clay bank far from home is no place to meet the night.
function mustTurnBack (bot) { return world.phase(bot) !== 'day' || world.ticksUntilNight(bot) < walkTicks(bot) + world.homeMargin(walkTicks(bot)) }
// Worth setting out now? There and back plus a minute at the water (the other trips' TRIP_WORK), with daylight to spare.
function tripFits (bot, kind = 'clay') {
  const h = home() || bot.entity.position
  const dep = gatherLib().knownResource(kind, h, { maxFromHome: SEARCH_RADIUS })
  // (the walk home's climb and its margin in it, as mustTurnBack has them: a bank 300b off and 57 under home left 20s of digging before the turn; audit)
  const w = dep ? world.walkTicks(dep, h) : world.walkTicks({ x: h.x + 160, y: h.y, z: h.z }, h)
  // (and a body fit to dive: most clay here lies 2-3 deep, and a walk out to find the dive refused is a trip wasted)
  return world.phase(bot) === 'day' && world.ticksUntilNight(bot) > 2 * w + 1200 + world.homeMargin(w) && bot.health >= 14 && bot.food >= 6
}
// The whole reach round home was walked and no clay seen: bricks cannot be made here. Kept per home (a new
// home is new ground); only the operator can decide what stands in for bricks.
function exhausted (kind = K.name) { const s = mem.get()[kind + 'Search']; const h = home(); return !!(s && s.exhausted && h && world.dist2(s.home, h) < 16) }

async function ensureShovel (bot, ctx) {
  if (inv.bestTool(bot, 'shovel', 4)) return true
  for (const n of ['iron_shovel', 'stone_shovel']) if (base().bankCount(n) > 0) { await base().withdraw(bot, n, 1).catch(() => 0); if (inv.bestTool(bot, 'shovel', 4)) return true }
  // (the bank's cobblestone and sticks are fair game: noWithdraw here reached the whole recipe tree and sent the bot
  //  to dig stone for a shovel with a chest full of cobblestone, 2026-09-23 - the shovels were already looked for above)
  await craft().ensure(bot, 'stone_shovel', inv.count(bot, 'stone_shovel') + 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
  return !!inv.bestTool(bot, 'shovel', 4)
}

// The head is under water (knocked in, a current): the reflex brings it up - wait for that, never dig meanwhile.
async function breathe (bot) {
  const t0 = Date.now()
  while ((world.headInWater(bot) || reflex.active()) && Date.now() - t0 < 15000) { await reflex.waitClear(); await move.sleep(250) }
  return !world.headInWater(bot)
}

// Swimming (feet in water, nothing solid under them): a player holds jump to keep the head out - let go and the
// body sinks, and two seconds later the air reflex has it. Wading on a floor it holds nothing: a hop off the ground
// digs five times slower.
function swimming (bot) { const p = bot.entity.position; return world.feetInWater(bot) && !world.isSolid(world.at(bot, p.x, p.y - 1, p.z)) }
function float (bot) { if (swimming(bot) && !reflex.active()) bot.setControlState('jump', true) }
async function idle (bot, ms) { float(bot); await move.sleep(ms) }

// Walk to a breathing stand - or swim to a surface cell (c.float: feet in the top water cell, head in air) - never
// under the water on the way (dryHead: the planner may not route a node with the head submerged), digging and
// bridging nothing: the river bank is not ours to cut. A step that failed is not asked for again this session
// (`sess.noGo`): the same walk retried from the same spot looped "to the shore" seven times a minute for five
// minutes (2026-09-22); the caller picks another cell or gives the block a strike.
async function stepTo (bot, c, stop, label, sess) {
  const at = () => { const p = world.feetPos(bot); return p.x === c.x && p.z === c.z && Math.abs(p.y - c.y) <= 1 }
  if (at()) { float(bot); return true }
  if (sess && sess.noGo.has(key(c))) return false
  // (a swim ends over the column at whatever height the bobbing leaves the feet)
  const goal = c.float ? new goals.GoalNearXZ(c.x, c.z, 0) : new goals.GoalBlock(c.x, c.y, c.z)
  const r = await move.goTo(bot, goal, { timeoutMs: Math.max(30000, world.dist2(bot.entity.position, c) * 1200), stuckMs: 8000, dig: false, place: false, dryHead: true, label, shouldStop: stop })
  const ok = r.ok || at()
  if (!ok && sess && r.why !== 'stopped') sess.noGo.add(key(c))
  float(bot)
  return ok
}

// Drops of `re` near us.
function dropsNear (bot, re, r = 12) {
  return Object.values(bot.entities).filter(e => {
    if (!e || e.name !== 'item' || !e.position || e.position.distanceTo(bot.entity.position) > r) return false
    try { return re.test(e.getDroppedItem().name) } catch { return false }
  })
}
function dropCount (e) { try { return e.getDroppedItem().count } catch { return 1 } }
// Still coming up: water over it too.
function rising (bot, e) { const p = e.position; return world.isWaterBlock(world.at(bot, p.x, p.y, p.z)) && world.isWaterBlock(world.at(bot, p.x, p.y + 1, p.z)) }
// A surface cell: the top water cell with air over it - a swimmer there has the head out.
function floatCell (bot, x, y, z) {
  return world.isWaterBlock(world.at(bot, x, y, z)) && world.isAirish(world.at(bot, x, y + 1, z)) && outOfZones({ x, y, z })
}
// A breathing stand or a surface cell from which the player takes a drop at `pos` (the server hands over an item
// within about a block of the hitbox: 1.0 out from its sides, 0.5 above and below), nearest to us. Never a cell
// under the water: a ball still on the bottom or rising is waited on, not dived for.
function pickupCell (bot, pos) {
  const me = bot.entity.position
  const bx = Math.floor(pos.x); const by = Math.floor(pos.y); const bz = Math.floor(pos.z)
  let best = null
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let fy = by - 2; fy <= by + 1; fy++) {
    const x = bx + dx; const z = bz + dz
    if (Math.abs(x + 0.5 - pos.x) > 1.2 || Math.abs(z + 0.5 - pos.z) > 1.2 || pos.y < fy - 0.4 || pos.y > fy + 2.2) continue
    const stand = breathStand(bot, x, fy, z)
    if (!stand && !floatCell(bot, x, fy, z)) continue
    const d = Math.hypot(x + 0.5 - me.x, fy - me.y, z + 0.5 - me.z)
    if (!best || d < best.d) best = { x, y: fy, z, d, float: !stand }
  }
  return best
}

// A dug block's balls start on the river bottom and float up (about a block a second): wait for the ones round
// it to reach the surface - beside our stand they are handed over there and then, before the current takes them.
async function settle (bot, p) {
  const re = K.dropRe
  const t0 = Date.now()
  const here = () => dropsNear(bot, re).filter(e => world.dist3(e.position, { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 }) < 5)
  // (a moment for the drop to exist at all: the server spawns it with the block's break)
  while (Date.now() - t0 < 600 && !here().length) await move.sleep(100)
  await whileRising(bot, here, 5000)
}
// WAIT WHILE A BALL UNDER WATER IS STILL GOING UP - read by its height a second apart (an item's moves come about once a
// second; a look sooner reads it still), never by the water over it alone: on this server a ball lies on the bed of the
// cell it was dug from (y61.00, still, water over it, the whole 30s pickup - 2026-11-15 07:09-07:11; the dive's own note,
// 2026-09-28), and "water over it" waited 5s on every block dug and 6s on every pickup, for balls that never came up.
// None higher than at the last look: what is down there stays down - bedBalls/dipForBed take it
async function whileRising (bot, here, maxMs, stop = () => false) {
  const t0 = Date.now(); let prev = null
  while (!stop() && Date.now() - t0 < maxMs) {
    const ds = here().filter(e => rising(bot, e))
    if (!ds.length) return
    const now = new Map(ds.map(e => [e.id, e.position.y]))
    if (prev && ds.every(e => prev.has(e.id) && now.get(e.id) <= prev.get(e.id) + 0.01)) return
    prev = now
    await idle(bot, 1100)
  }
}

// Collect what floated up. From breathing stands and surface cells only - a ball is swum after once it bobs at the
// surface, never while it is still on the bottom or rising: a walk aimed at a ball on the river bottom dove, the
// head went under and the air reflex took the body seven times in a minute (2026-09-22). A drop no such cell
// reaches is waited on while the current still carries it; once it lies still out of reach it is lost (the
// balls-per-block lines count it). Returns the count left in the water.
async function pickUp (bot, stop, sess) {
  const re = K.dropRe
  const t0 = Date.now()
  await whileRising(bot, () => dropsNear(bot, re, K.deep ? 24 : 12), K.deep ? 20000 : 6000, stop) // (up from a sea's bed: a block a second, and out of the twelve's sight at first)
  const tries = new Map()
  let swimSaid = false
  let seen = new Map() // id -> where it was at the last look
  while (!stop() && Date.now() - t0 < 30000) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    await breathe(bot)
    const me = bot.entity.position
    const ds = dropsNear(bot, re).filter(e => (tries.get(e.id) || 0) < 2 && !rising(bot, e)).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
    if (!ds.length) {
      // (the bed's balls, under water and still - one bounded breath for them, then the surface again: dipForBed)
      if (!K.afloat && await dipForBed(bot, stop)) continue // (ink: what sinks is left - no head under for it)
      // (why the pickup ends with balls left: all "rising" - under water still, or the client's copy of where they are gone
      //  stale - or tried twice. 12 of 12 lost at 13:59 and no swim ever tried, 2026-09-28: said once, with where they are)
      const left = dropsNear(bot, re)
      if (left.length && !swimSaid) {
        swimSaid = true
        const d0 = left.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
        log(K.name, `pickup ends with ${left.length} ball(s) left: ${left.filter(e => rising(bot, e)).length} read as under water (nearest at y${d0.position.y.toFixed(2)}, its cell ${(world.at(bot, d0.position.x, d0.position.y, d0.position.z) || {}).name}, over it ${(world.at(bot, d0.position.x, d0.position.y + 1, d0.position.z) || {}).name}; moved ${d0.velocity ? Math.hypot(d0.velocity.x, d0.velocity.y, d0.velocity.z).toFixed(3) : '?'} b/t), ${left.filter(e => (tries.get(e.id) || 0) >= 2).length} tried twice`)
      }
      break
    }
    let go = null
    for (const d of ds) { const c = pickupCell(bot, d.position); if (c) { go = { d, c }; break } }
    if (!go) {
      // (afloat over deep water - no cell to stand for it: SWIM to it, as a player does. Half of every dive's balls were
      //  "afloat out of reach" and left for the current, 12-28 a dive, 2026-09-28. At the surface, head up, one ball at
      //  a time, within 10 blocks and 5s; the session's own walk back to the shore stays the way out)
      // (at the surface only - air over its cell: under ice, a lily mat or an overhang the head-out swim does not hold)
      const f = ds.find(d => d.position.distanceTo(me) < 10 && world.isWaterBlock(world.at(bot, d.position.x, d.position.y, d.position.z)) && world.isAirish(world.at(bot, d.position.x, d.position.y + 1, d.position.z)))
      // (why no swim, said once a pickup - the swim was built at 07:40 and has never fired: 28 of 72 lost at 11:26, 2026-09-28)
      if (!swimSaid) {
        swimSaid = true
        const rf = require('./reflex'); const d0 = ds[0]; const c0 = world.at(bot, d0.position.x, d0.position.y, d0.position.z); const a0 = world.at(bot, d0.position.x, d0.position.y + 1, d0.position.z)
        log(K.name, `swim check, nearest ball ${d0.position.distanceTo(me).toFixed(1)}b at y${d0.position.y.toFixed(2)}: its cell ${c0 ? c0.name : '?'}, over it ${a0 ? a0.name : '?'}, ${f ? 'swimmable' : 'not swimmable'}; phase ${world.phase(bot)}, reflex ${rf.active() ? 'ACTIVE' : 'idle'}, hostiles ${rf.hostiles(8).filter(h => h.e.name !== 'bat').map(h => h.e.name).join(',') || 'none'}`)
      }
      if (f && world.phase(bot) === 'day') {
        tries.set(f.id, (tries.get(f.id) || 0) + 1)
        const ts = Date.now()
        const rf = require('./reflex')
        try {
          // (never against a mob - a drowned in the water above all - nor against the reflex: it has the body, the swim ends)
          while (!stop() && f.isValid && Date.now() - ts < 5000 && f.position.distanceTo(bot.entity.position) > 0.8 && !rf.active() && !rf.hostiles(8).some(h => h.e.name !== 'bat')) {
            const p = bot.entity.position
            await bot.look(Math.atan2(-(f.position.x - p.x), -(f.position.z - p.z)), 0, true)
            bot.setControlState('forward', true); bot.setControlState('jump', true) // (jump: the head stays out)
            await idle(bot, 100)
          }
        } finally { bot.setControlState('forward', false); bot.setControlState('jump', false) }
        if (!f.isValid) log(K.name, 'swam to a ball afloat and took it'); else log(K.name, `swim to a ball ended without it (${rf.active() ? 'the reflex took the body' : rf.hostiles(8).some(h => h.e.name !== 'bat') ? 'a mob' : Date.now() - ts >= 5000 ? '5s up' : 'stopped'})`)
        continue
      }
      const drifting = ds.some(d => { const q = seen.get(d.id); return !q || q.distanceTo(d.position) > 0.2 })
      seen = new Map(ds.map(d => [d.id, d.position.clone()]))
      if (!drifting) break
      await idle(bot, 700)
      continue
    }
    tries.set(go.d.id, (tries.get(go.d.id) || 0) + 1)
    if (!await stepTo(bot, go.c, stop, K.name + ' pickup', sess)) continue
    // (handed over on the server's next ticks once we stand beside it)
    const t1 = Date.now()
    while (go.d.isValid && Date.now() - t1 < 1200) await idle(bot, 100)
  }
  return dropsNear(bot, re).reduce((s, e) => s + dropCount(e), 0)
}

const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// ---- the dive ----
// Still water: a source cell (level 0) with no collision box (a waterlogged stair is "water" to isWaterBlock too).
// A current pushes a diver off the bed and carries the balls off; falling water pours down on the way up.
function stillWater (b) {
  if (!b || b.name !== 'water' || b.boundingBox !== 'empty') return false
  try { const l = b.getProperties().level; return l == null || Number(l) === 0 } catch { return true }
}
// A column a player can dive at (x,z) near height y: still water from the surface `s` (air over it) down to a solid
// bed `f`, 2..MAX_DIVE_DEPTH deep (1 deep is wading - a breathing stand reaches that), under the open sky: the way
// up must be straight up, whatever happens down there. Null when not.
function diveColumn (bot, x, z, y) {
  let s = null
  for (let k = y + MAX_DIVE_DEPTH + 1; k >= y; k--) {
    if (stillWater(world.at(bot, x, k, z)) && world.isAirish(world.at(bot, x, k + 1, z))) { s = k; break }
  }
  if (s == null) return null
  let f = s
  while (f > s - MAX_DIVE_DEPTH - 1 && stillWater(world.at(bot, x, f, z))) f--
  const bed = world.at(bot, x, f, z)
  const depth = s - f
  if (!bed || !world.isSolid(bed) || world.DANGER_FLOOR_RE.test(bed.name) || depth < 2 || depth > MAX_DIVE_DEPTH) return null
  if (!world.openSky(bot, { x, y: s - 1, z }) || !outOfZones({ x, y: f + 1, z })) return null
  return { x, z, s, f, depth, bed: bed.name }
}
// Nothing afloat or swimming in the column (a boat, a squid, another player): a lid on the way up.
function columnClear (bot, col) {
  return !Object.values(bot.entities).some(e => e && e !== bot.entity && e.name !== 'item' && e.position &&
    Math.abs(e.position.x - col.x - 0.5) < 1.3 && Math.abs(e.position.z - col.z - 0.5) < 1.3 && e.position.y > col.f && e.position.y < col.s + 3)
}
// Where to dive for the clay `cands` (positions): the bed cell with the most of them in dig reach of the eye standing
// there (never the bed under the feet), each with open water over it to the sky so its balls float up where they
// can be taken. Nearer breaks a tie, and a bed that is not clay itself goes first (standing on it keeps it).
function diveSpot (bot, cands, sess) {
  const me = bot.entity.position
  const seen = new Set(); const sky = new Map(); const spots = []
  const opens = p => { const k = key(p); if (!sky.has(k)) sky.set(k, underSky(bot, p)); return sky.get(k) }
  for (const p of cands) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    const x = p.x + dx; const z = p.z + dz; const ck = `${x},${z}`
    if (seen.has(ck)) continue
    seen.add(ck)
    const col = diveColumn(bot, x, z, p.y)
    if (!col || sess.badCols.has(ck) || sess.noGo.has(key({ x, y: col.s, z }))) continue
    const feet = { x, y: col.f + 1, z }
    const targets = cands.filter(q => digsFrom(feet, q) && opens(q))
    if (!targets.length) continue
    spots.push({ col, targets, score: targets.length * 100 - Math.hypot(x + 0.5 - me.x, z + 0.5 - me.z) - (K.re.test(col.bed) ? 50 : 0) })
  }
  return spots.sort((a, b) => b.score - a.score).find(s => columnClear(bot, s.col)) || null
}
// The body fit to go under: day (the dark brings the drowned and hides the way), no thunderstorm, hp and food to
// spare (a drowned's hit down there must not be the last), nothing hostile within 16. Null when fit.
function bodyUnfit (bot) {
  if (world.phase(bot) !== 'day') return 'not day'
  if (bot.thunderState > 0) return 'thunderstorm'
  if (bot.health < 14) return `hp ${Math.round(bot.health)}`
  if (bot.food < 6) return `food ${bot.food}`
  const h = reflex.hostiles(16)[0]
  return h ? `${h.e.name} ${h.d.toFixed(0)}b away` : null
}
// Standing on the bed: on the ground (off it the dig is five times slower again, on top of the five under water),
// a solid block under the feet, the feet in water.
function onBed (bot) {
  const p = bot.entity.position
  return !!bot.entity.onGround && world.isSolid(world.at(bot, p.x, p.y - 0.2, p.z)) && world.feetInWater(bot)
}
// Steer toward the column's centre: holding jump at the surface, letting go to sink. Returns how far off it we are.
function steerOver (bot, col, jump) {
  const p = bot.entity.position; const dx = col.x + 0.5 - p.x; const dz = col.z + 0.5 - p.z
  const off = Math.hypot(dx, dz)
  if (off > 0.2) bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {})
  bot.setControlState('forward', off > 0.2)
  bot.setControlState('jump', jump)
  return off
}

// Open to the sky over the whole body, its shoulders too: the middle clear of a ledge and a shoulder under it is held down all the same (audit)
function clearAbove (bot) {
  const p = bot.entity.position
  return [-0.3, 0.3].every(a => [-0.3, 0.3].every(b => { const c = { x: Math.floor(p.x + a), y: Math.floor(p.y), z: Math.floor(p.z + b) }; const w = world.at(bot, c.x, c.y, c.z); return (w && world.isSolid(w)) || underSky(bot, c) }))
}

// DOWN AS A PLAYER GOES DOWN: sneak held in water adds 0.04 a tick downward, and the physics here has no such key - the body only let go of the stroke and sank at
// half a block a second, 6.0s to a bed 4 deep, and nine dives in ten dug one block of the breath's eight seconds, 40% of the balls left lying, 2026-12-23 13:05.
// Held, 0.8s. Every tick in water and off the ground; answers what lets it go
function pressDown (bot) {
  const tick = () => { const e = bot.entity; if (e && e.isInWater && !e.onGround && !bot.getControlState('jump') && !reflex.active() && !reflex.diveBroken()) e.velocity.y -= 0.04 } // (never against a reflex that has the body; audit)
  bot.on('physicsTick', tick)
  return () => bot.removeListener('physicsTick', tick)
}

// Afloat over the spot until the breath is full (a quick surface does not refill it) and we are over the column -> null, or what ended it
async function fullBreath (bot, col, stop, sess) {
  let best = Infinity; let bestAt = Date.now()
  for (;;) {
    if (stop()) return { end: 'stopped' }
    if (reflex.active()) return { end: `${reflex.active()} reflex` }
    const unfit = bodyUnfit(bot)
    if (unfit) return { end: unfit, unfit: true }
    const off = steerOver(bot, col, true)
    if (off < best - 0.05) { best = off; bestAt = Date.now() }
    const over = Math.floor(bot.entity.position.x) === col.x && Math.floor(bot.entity.position.z) === col.z
    if (reflex.airLeftMs() >= AIR_FULL_MS && !world.headInWater(bot) && (off < 0.3 || (over && Date.now() - bestAt > 1500))) return null
    // pushed off and not steering back: a current the column check could not see
    if (!over && Date.now() - bestAt > 3000) { sess.badCols.add(`${col.x},${col.z}`); return { end: 'drifted off the spot' } }
    await move.sleep(50)
  }
}

// One breath: swim out over `plan.col`, fill the lungs, sink to the bed, dig every clay block in reach while the air
// left covers the dig and the way up, swim straight up, and take the balls off the surface. The reflex holds the
// breath's hard limit (startDive): past it, or hurt, or a hostile close, the dive is broken and the air reflex has
// the body - the dive never waits on the reflex (it holds the body; act.dig would wait on it forever).
async function dive (bot, plan, sess, stop) {
  const { col } = plan
  const res = { dug: 0, clean: false, end: null, broken: null, unfit: false, underMs: 0, balls: 0 }
  if (!await stepTo(bot, { x: col.x, y: col.s, z: col.z, float: true }, stop, 'over the ' + K.name, sess)) { res.end = 'could not swim there'; return res }
  const first = plan.targets.length ? world.at(bot, plan.targets[0].x, plan.targets[0].y, plan.targets[0].z) : null // (none: a dive for the balls alone)
  if (first) await inv.equipFor(bot, first).catch(() => {}) // (the shovel in hand up here: the air is for digging)
  { const no = await fullBreath(bot, col, stop, sess); if (no) return Object.assign(res, no) }
  const before = balls(bot) // (a ball rising past us on the way up is handed over too)
  const riseMs = 500 + col.depth * 350
  let wentUnder = 0
  const under = () => wentUnder ? Date.now() - wentUnder : 0
  const broke = () => reflex.diveBroken() || (reflex.active() ? `${reflex.active()} reflex` : null)
  // (from a hole two under the bed it is that much further up)
  const lowMs = () => 500 + Math.max(col.depth, col.s - Math.floor(bot.entity.position.y)) * 350
  const bedOf = () => dropsNear(bot, K.dropRe, 4).filter(e => { const dy = e.position.y - bot.entity.position.y; return Math.hypot(e.position.x - bot.entity.position.x, e.position.z - bot.entity.position.z) <= 3.2 && dy < 1.5 && dy > -2.2 && underSky(bot, { x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z) }) })
  reflex.startDive(reflex.DIVE_HARD_MS)
  const letGo = pressDown(bot)
  try {
    // DOWN: let go of jump and sink, keeping over the column
    let lastY = bot.entity.position.y; let fallAt = Date.now()
    while (!res.end) {
      await move.sleep(50)
      if (!wentUnder && world.headInWater(bot)) wentUnder = Date.now()
      const y = bot.entity.position.y
      if (y < lastY - 0.02) { lastY = y; fallAt = Date.now() }
      if (broke()) res.end = broke()
      else if (stop()) res.end = 'stopped'
      else if (onBed(bot)) break
      else if (under() + riseMs > DIVE_MS) res.end = 'no air left to reach the bed'
      else if (Date.now() - fallAt > 1500) res.end = 'stopped sinking short of the bed'
      else steerOver(bot, col, false)
    }
    if (!broke()) bot.clearControlStates()
    // (the balls the last dive's digs left lying, first: the digging takes the breath to its end. Its column or the next one's, whichever dive is by them; audit)
    if (!res.end && bedOf().length) { const n = await takeOffBed(bot, { list: bedOf, under, broke, stop, riseMs: riseMs + 700, max: 4 }); if (n) res.gathered = n }
    sess.lastCol = col
    // (a dive for the balls alone digs nothing: it dug the breath away beside the one ball it came for and left five; audit)
    if (!res.end && !plan.targets.length) res.end = 'the balls only'
    // DIG: nearest first, never the bed under the feet, each only while the air left covers its dig and the way up
    const skip = new Set()
    while (!res.end) {
      if (broke()) { res.end = broke(); break }
      if (stop()) { res.end = 'stopped'; break }
      if (!onBed(bot)) { if (under() + lowMs() > DIVE_MS) res.end = 'knocked off the bed'; else await move.sleep(50); continue }
      const fp = world.feetPos(bot)
      const t = visibleClay(bot, 6, undefined, { sky: true, water: MAX_DIVE_DEPTH + 2 }).find(b => !skip.has(key(b.position)) && !(b.position.x === fp.x && b.position.z === fp.z) && act.reach(bot, b.position, REACH))
      if (!t) { res.end = res.dug ? 'all in reach dug' : 'nothing in reach'; break }
      const digMs = typeof bot.digTime === 'function' ? bot.digTime(t) : 1500
      if (under() + digMs + lowMs() > DIVE_MS) { res.end = 'breath'; break }
      if (await act.digBlock(bot, t)) res.dug++; else skip.add(key(t.position))
    }
    // GATHER: the balls lie on the bed in the cells just dug - they do not float up (12 of 12 left down there, "its cell
    // air, over it water", 2026-09-28). Walked over one at a time, each step only while the air left covers it and the
    // way up, never with a mob within 6 (a drowned); inside the dive, so the air reflex knows it is meant; audit
    if (!broke() && !stop()) {
      const n = await takeOffBed(bot, { list: bedOf, under, broke, stop, riseMs: riseMs + 700 })
      if (n) res.gathered = (res.gathered || 0) + n
    }
    // UP: straight up - the column is open to the sky, and from under a ledge (a ball beyond it, the air run low half way) back toward the column first; audit. The reflex's hard limit bounds this: past it the dive breaks
    // and the air reflex has the body.
    letGo()
    if (!broke()) {
      bot.clearControlStates(); bot.setControlState('jump', true)
      while (world.headInWater(bot) && !broke()) {
        if (!clearAbove(bot)) steerOver(bot, col, true); else bot.setControlState('forward', false)
        await move.sleep(50)
      }
    }
    res.underMs = under()
  } finally {
    letGo()
    res.broken = reflex.endDive() || (reflex.active() ? `${reflex.active()} reflex` : null)
    res.clean = !res.broken && !world.headInWater(bot)
  }
  const where = `${col.x},${col.f + 1},${col.z}`
  sess.badDives = res.clean ? 0 : sess.badDives + 1
  if (!res.clean) {
    log(K.name, `dive at ${where} did not surface cleanly (${res.broken || 'head still under'}; dug ${res.dug}, stopped digging: ${res.end}) - ${sess.badDives} in a row`)
    await breathe(bot)
    return res
  }
  const afloat = await pickUp(bot, stop, sess)
  res.balls = balls(bot) - before
  log(K.name, `dive at ${where} (${col.depth} deep): dug ${res.dug} ${K.name} in ${(res.underMs / 1000).toFixed(1)}s under (${res.end}) -> +${res.balls} ${K.unit}${res.dug ? ` (${(res.balls / res.dug).toFixed(1)} a block)` : ''}${res.gathered ? `, ${res.gathered} taken off the bed` : ''}${afloat ? `, ${afloat} afloat out of reach` : ''}`)
  return res
}

// THE LAST DIVE'S BALLS: each dive takes up what the one before it left, and nobody came for the last one's - 4 to 8 of a deposit. A breath for them alone,
// again only while it brings some; audit
async function sweepBed (bot, sess, stop) {
  const col = sess.lastCol; let n = 0
  if (!col) return 0
  const lying = () => Object.values(bot.entities).some(e => { const p = e && e.name === 'item' && e.position; if (!p || !(p.y < col.f + 1.6 && p.y > col.f - 1.3) || Math.hypot(p.x - col.x - 0.5, p.z - col.z - 0.5) > 3) return false; try { return K.dropRe.test(e.getDroppedItem().name) && underSky(bot, { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }) } catch { return false } })
  while (n < 3 && lying() && !stop() && !bodyUnfit(bot) && sess.badDives < 2 && columnClear(bot, col)) { n++; const r = await dive(bot, { col, targets: [] }, sess, stop); if (!r.clean || !(r.balls > 0)) break }
  return n
}

// TAKE THE BALLS OFF THE BED, one at a time - the dive's and the dip's one walk: each walked over with jump let go (the
// body sinks onto it), each step only while the air left covers it and the way up (`riseMs`), never with a mob within 6
// (a drowned). Only inside a declared dive (reflex.startDive), so the air reflex knows the head under is meant; audit.
// `list()`: the balls it may go for, read afresh each step. `onTick`: the caller's own reading each tick. Returns the count.
async function takeOffBed (bot, { list, under, broke, stop, riseMs, stepMs = 1200, max = 12, onTick = null, breathMs = DIVE_MS }) {
  let n = 0
  for (let k = 0; k < max; k++) {
    if (broke() || stop() || reflex.hostiles(6).some(h => h.e.name !== 'bat')) break
    if (under() + stepMs + riseMs + 500 > breathMs) break
    const me = bot.entity.position
    const d = list().sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
    if (!d) break
    const t0 = Date.now()
    while (d.isValid && Date.now() - t0 < stepMs && !broke()) {
      if (onTick) onTick()
      const p = bot.entity.position
      await bot.look(Math.atan2(-(d.position.x - p.x), -(d.position.z - p.z)), 0, true)
      bot.setControlState('jump', false)
      bot.setControlState('forward', Math.hypot(d.position.x - p.x, d.position.z - p.z) > 0.3)
      await move.sleep(50)
    }
    bot.setControlState('forward', false)
    // (probe 63: a dip from a bank stand took 0 in 0.0s under, 4 times running, 2026-11-15 10:29 - where the body got to)
    if (d.isValid) { const p = bot.entity.position; log(K.name, `(probe) the ball at ${d.position.x.toFixed(1)},${d.position.y.toFixed(1)},${d.position.z.toFixed(1)} not taken in ${stepMs}ms: the body at ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}, ${Math.hypot(d.position.x - p.x, d.position.z - p.z).toFixed(2)} out and ${(p.y - d.position.y).toFixed(2)} over, inWater ${!!bot.entity.isInWater}, onGround ${!!bot.entity.onGround}, under ${under()}ms`); break } // (not taken in its step: the rest are no nearer)
    n++
  }
  return n
}

// THE BED'S BALLS FROM A WADING OR BANK STAND: on this server a ball does not float up - it lies on the bed of the cell it
// was dug from. The wading dig left them a block or two under the feet, read as "rising" and waited on: 32 of 56 lost at
// x,y,z, "8 read as under water (nearest at y61.00, its cell water, over it water; moved 0.000 b/t)", 2026-11-15
// 07:11 - 1.7 balls a block of the 4. Taken as the dive takes them: one bounded breath, down into the hole, each ball
// walked over (takeOffBed), then up and back onto the stand it left from.
// The balls it goes for: under water and still (whileRising has waited out any coming up), at most DIP_DEPTH under the
// feet and 4 out, each in a cell open to the sky (the way up is straight up), outside the zones.
const DIP_DEPTH = 2 // deeper is the dive's: its column check, its breath plan
function bedBalls (bot, me = bot.entity.position) {
  return dropsNear(bot, K.dropRe, 6).filter(e => {
    const p = e.position; const c = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
    return rising(bot, e) && p.y >= me.y - DIP_DEPTH - 0.1 && p.y <= me.y + 0.5 && Math.hypot(p.x - me.x, p.z - me.z) <= 4 && underSky(bot, c) && outOfZones(c) && openWayTo(bot, me, c)
  })
}
// (and the body's way to it open over the head too: a ball 4 out past an undercut bank lip has its own column open while
//  the walk to it passes under the lip, and "straight up" there is a roof. Each column on the line: the body passes at
//  its lowest open cell from the ball's height up to the stand's feet (over the wading floor, down into the hole), and
//  nothing solid over that up to the sky; a column solid all the way to the stand's feet is a wall. The stand's own
//  column and the ball's are read elsewhere; audit L45-1)
function openWayTo (bot, me, c) {
  const dx = c.x + 0.5 - me.x; const dz = c.z + 0.5 - me.z; const steps = Math.ceil(Math.hypot(dx, dz) * 2)
  const own = { x: Math.floor(me.x), z: Math.floor(me.z) }; const top = Math.floor(me.y)
  for (let i = 1; i < steps; i++) {
    const x = Math.floor(me.x + dx * i / steps); const z = Math.floor(me.z + dz * i / steps)
    if ((x === own.x && z === own.z) || (x === c.x && z === c.z)) continue
    let y = c.y
    while (y <= top && world.isSolid(world.at(bot, x, y, z))) y++
    if (y > top || !world.openSky(bot, { x, y: y - 1, z })) return false
  }
  return true
}
async function dipForBed (bot, stop) {
  if (!bedBalls(bot).length) return 0
  // (the body fit to go under, as for a dive: day, hp and food, no hostile near - and the reflex not holding the body)
  const unfit = bodyUnfit(bot) || (reflex.active() ? `${reflex.active()} reflex` : null) || (world.headInWater(bot) ? 'head under already' : null)
  if (unfit) { log(K.name, `${bedBalls(bot).length} ball(s) on the bed under me - not going down for them: ${unfit}`); return 0 }
  // (a full breath first, head out on the stand - a dip right after the last does not start on what is left of it)
  { const t0 = Date.now(); while (!stop() && reflex.airLeftMs() < AIR_FULL_MS && Date.now() - t0 < 6000) await idle(bot, 200) }
  if (stop() || reflex.airLeftMs() < AIR_FULL_MS) return 0
  const back = world.feetPos(bot) // (the stand it came down from: the way up ends on it)
  const from = bot.entity.position.clone() // (the depth bound from the stand, not from wherever the sinking body is)
  const before = balls(bot)
  const riseMs = 500 + DIP_DEPTH * 350 + 1500 // (straight up, and the climb out onto the stand)
  let wentUnder = 0
  const mark = () => { if (!wentUnder && world.headInWater(bot)) wentUnder = Date.now() }
  const under = () => wentUnder ? Date.now() - wentUnder : 0
  const broke = () => reflex.diveBroken() || (reflex.active() ? `${reflex.active()} reflex` : null)
  let taken = 0; let outOn = false; let broken = null; let underMs = 0
  reflex.startDive(reflex.DIVE_HARD_MS)
  try {
    taken = await takeOffBed(bot, { list: () => bedBalls(bot, from), under, broke, stop, riseMs, stepMs: 1500, onTick: mark })
    // UP AND BACK: jump held (a swimmer rises; against the hole's side it climbs out), toward the stand it left
    if (!broke()) {
      const t0 = Date.now()
      while (!broke() && Date.now() - t0 < 4000) {
        mark()
        const p = bot.entity.position; const f = world.feetPos(bot)
        if (!world.headInWater(bot) && f.x === back.x && f.z === back.z && f.y >= back.y) { outOn = true; break }
        const dx = back.x + 0.5 - p.x; const dz = back.z + 0.5 - p.z
        await bot.look(Math.atan2(-dx, -dz), 0, true)
        bot.setControlState('forward', Math.hypot(dx, dz) > 0.2)
        bot.setControlState('jump', true)
        await move.sleep(50)
      }
    }
  } finally {
    underMs = under()
    if (!broke()) bot.clearControlStates()
    broken = reflex.endDive() || (reflex.active() ? `${reflex.active()} reflex` : null)
  }
  if (!outOn) await breathe(bot)
  const got = balls(bot) - before
  log(K.name, `dipped for the bed's balls under ${move.fmt(back)}: ${taken} taken (+${got} ${K.unit}) in ${(underMs / 1000).toFixed(1)}s under - ${broken ? `broken: ${broken}` : outOn ? 'back on the stand' : 'up, off the stand'}${bedBalls(bot).length ? `; ${bedBalls(bot).length} still down there` : ''}`)
  return taken
}

// Dig the deposit round `center` until `target` balls are held, the deposit gives out, or it is time to go home.
// Returns 'done' | 'spent' (nothing left a stand or a dive reaches) | 'stuck' (walks/dives kept failing)
// | 'unfit' (the body or the day is not fit to dive: the deep clay waits) | 'stopped'.
async function digDeposit (bot, center, target, stop) {
  // where we came in dry-shod: the walk home starts from there, and so the session ends there - never afloat (a
  // session that ended in the river beside a steep bank could not walk out, and the night found the bot there)
  const ashore = dryCellNear(bot)
  const sess = { noGo: new Set(), badCols: new Set(), badDives: 0 }
  try { return await digDepositInner(bot, center, target, stop, ashore, sess) } finally {
    await breathe(bot).catch(() => false)
    if (ashore && !await stepTo(bot, ashore, () => false, 'up the bank').catch(() => false)) log(K.name, `couldn't get back up the bank to ${move.fmt(ashore)} - at ${move.fmt(bot.entity.position)}`)
  }
}
// The nearest dry standing cell (feet and head in air) round us - the bank we walked in on.
function dryCellNear (bot) {
  const p = world.feetPos(bot)
  let best = null
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -2; dy <= 2; dy++) {
    const x = p.x + dx; const y = p.y + dy; const z = p.z + dz
    if (!world.standable(bot, x, y, z) || !outOfZones({ x, y, z })) continue
    const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy)
    if (!best || d < best.d) best = { x, y, z, d }
  }
  return best
}
// Standing in the water, the step back toward the bank is the neighbouring stand nearer to it: its floor is not dug
// from here (the bot would be left with deep water between it and the shore).
function wayBack (bot, feet, ashore, p) {
  if (!ashore || !world.isWaterBlock(world.at(bot, feet.x, feet.y, feet.z))) return false
  const here = Math.abs(feet.x - ashore.x) + Math.abs(feet.z - ashore.z)
  for (const [dx, dz] of DIRS) {
    const x = feet.x + dx; const z = feet.z + dz
    if (p.x !== x || p.z !== z || p.y !== feet.y - 1) continue
    if (Math.abs(x - ashore.x) + Math.abs(z - ashore.z) < here) return true
  }
  return false
}
async function digDepositInner (bot, center, target, stop, ashore, sess) {
  const bad = new Set() // blocks no stand and no dive reaches: their geometry, for this visit
  const misses = new Map() // block -> failed tries (a walk the reflex interrupted is no verdict: two strikes)
  const strike = p => { const k = key(p); misses.set(k, (misses.get(k) || 0) + 1); if (misses.get(k) >= 2) bad.add(k) }
  const start = balls(bot); let digs = 0; let dives = 0; let stopped = false; let unfit = null
  let endAt = 'target' // (probe: which way out of the loop - a trip of +0 with one block in sight said nothing of why, 2026-11-15 10:01)
  log(K.name, `${visibleClay(bot, 20, center, { sky: false }).length} diggable ${K.name} block(s) in sight round ${move.fmt(center)}`)
  while (balls(bot) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (stop()) { stopped = true; endAt = 'stop'; break }
    if (inv.freeSlots(bot) <= 1) { await base().tossJunk(bot); if (inv.freeSlots(bot) <= 1) { stopped = true; endAt = 'pack full'; break } }
    await breathe(bot)
    const cands = visibleClay(bot, 20, center, { sky: false }).filter(b => !bad.has(key(b.position)))
    if (!cands.length) { endAt = 'none left unbarred'; break }
    // the nearest one that has somewhere to stand, head in air (the bank, or wading)
    let pick = null; let stand = null
    const near = cands.sort((a, c) => a.position.distanceTo(bot.entity.position) - c.position.distanceTo(bot.entity.position)).slice(0, 10)
    for (const b of near) {
      const s = standFor(bot, b.position)
      if (s && !sess.noGo.has(key(s))) { pick = b; stand = s; break }
    }
    if (pick) {
      if (!await stepTo(bot, stand, stop, 'to the ' + K.name, sess)) { strike(pick.position); continue }
      // everything diggable within reach from this spot (a disc is two or three stands' worth), never our own column
      const feet = world.feetPos(bot)
      const reachable = visibleClay(bot, 6, undefined, { sky: false }).filter(b => digsFrom(feet, b.position) && !wayBack(bot, feet, ashore, b.position))
      // (planned from the stand's middle, dug from the body's eye: drifted off the middle in the shallows, every block of a
      //  deposit was "out of reach (no walk)" to act.dig - +0 balls with 1-3 reachable, 2026-11-15 10:22. The body to the
      //  middle of its stand first, as a player steps in to reach)
      if (reachable.some(b => !act.reach(bot, b.position, REACH))) await act.centre(bot, 0.12, { water: true }).catch(() => {})
      let here = 0
      for (const b of reachable) {
        if (stop() || balls(bot) >= target || inv.freeSlots(bot) <= 1) break
        if (!await breathe(bot)) break
        if (!diggable(bot, b.position)) continue // the one before it changed the water round it
        if (await act.dig(bot, b.position, { noWalk: true, timeoutMs: 8000 })) { here++; digs++; await settle(bot, b.position) }
      }
      if (!here) {
        // (probe: a stand reached and nothing dug from it - standFor's stand and this reach disagree somewhere; 2026-11-15 10:13)
        const pp = pick.position; const k0 = key(pp)
        if (!misses.has(k0)) { const eye = bot.entity.position.offset(0, 1.62, 0); log(K.name, `(probe) at ${move.fmt(feet)} for the stand ${move.fmt(stand)}, nothing dug of ${move.fmt(pp)}: digsFrom ${digsFrom(feet, pp)}, wayBack ${wayBack(bot, feet, ashore, pp)}, diggable ${diggable(bot, pp)}, ${reachable.length} reachable here; the eye ${eye.distanceTo({ x: pp.x + 0.5, y: pp.y + 0.5, z: pp.z + 0.5 }).toFixed(2)} off, act: ${act.lastDigWhy() || '-'}`) }
        strike(pp)
      } else await pickUp(bot, stop, sess)
      continue
    }
    // nothing a breathing stand reaches: dive for it
    if (sess.badDives >= 2) { unfit = 'two dives in a row did not surface cleanly'; endAt = 'bad dives'; break }
    unfit = bodyUnfit(bot)
    if (unfit) { endAt = 'unfit'; break }
    const plan = diveSpot(bot, cands.map(b => b.position), sess)
    if (!plan) { for (const b of cands) bad.add(key(b.position)); endAt = 'no dive spot'; continue }
    const r = await dive(bot, plan, sess, stop)
    dives++; digs += r.dug
    if (r.unfit) { unfit = r.end; break }
    if (!r.dug) for (const q of plan.targets) strike(q)
  }
  if (!unfit && !stopped && balls(bot) < target) dives += await sweepBed(bot, sess, stop)
  // (not with the body unfit to be out there: a drowned about, the dusk)
  const afloat = unfit ? 0 : await pickUp(bot, stop, sess)
  const got = balls(bot) - start
  const left = visibleClay(bot, 20, center, { sky: false })
  const unreached = left.filter(b => bad.has(key(b.position))).length
  // (four balls a block of clay, one sand: what the current took is the difference)
  if (digs) log(K.name, `dug ${digs} ${K.name} at ${move.fmt(center)}${dives ? ` (${dives} dive(s))` : ''} -> ${got} ${K.unit} (${(got / digs).toFixed(1)} a block; ${Math.max(0, digs * K.per - got)} lost to the water, ${afloat} of them seen afloat out of reach) - holding ${balls(bot)}; ${left.length} left in sight, ${unreached} out of reach`)
  if (!digs) log(K.name, `(probe) no ${K.name} dug at ${move.fmt(center)}: out by '${endAt}'${stop() ? ' (stop holds)' : ''} - ${left.length} in sight, ${bad.size} barred (${unreached} of them), ${[...misses.values()].filter(v => v >= 2).length} at two misses, ${dives} dive(s)${unfit ? ', unfit: ' + unfit : ''}`)
  if (stopped || stop()) return 'stopped'
  if (balls(bot) >= target) return 'done'
  if (unfit) { log(K.name, `not diving now: ${unfit} - the deep ${K.name} at ${move.fmt(center)} waits`); return 'unfit' }
  if (left.some(b => (misses.get(key(b.position)) || 0) >= 2)) return 'stuck'
  return 'spent'
}

// Walk toward water not looked at yet (clay sits under it); with no water in sight, the widening explore
// rings, out to ~300 blocks. The client only knows loaded chunks: finding more means walking.
async function scout (bot, stop) {
  const h = home() || bot.entity.position
  const scouted = mem.get()[K.name + 'Scouted'] || []
  const fresh = p => !scouted.some(s => world.dist2(s, p) < 48)
  // (surface water only - see underSky; and a smaller scan: 128 blocks x 200 hits over a sea stalled the event loop 10s)
  const water = (await world.scanBlocks(bot, /^water$/, { maxDistance: 96, count: 60, filter: b => nearSurface(b.position) && world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && world.openSky(bot, b.position) && inRange(b.position) && outOfZones(b.position) && fresh(b.position) }))
    .filter(b => world.dist2(b.position, bot.entity.position) > 48) // water close by is already in view
  const noteScouted = () => { const p = world.feetPos(bot); const k = K.name + 'Scouted'; mem.update(m => { m[k] = (m[k] || []).concat([{ x: p.x, y: p.y, z: p.z }]).slice(-60) }) }
  if (water.length) {
    const w = water[0].position
    log(K.name, `no ${K.name} in sight - heading to the water at ${move.fmt(w)} to look`)
    await move.travel(bot, w, { range: 8, shouldStop: () => stop() || visibleClay(bot, 64).length > 0, label: 'to water for ' + K.name })
  } else {
    await gatherLib().explore(bot, b => K.re.test(b.name), { shouldStop: stop, label: K.name, rings: 9, accept: b => sought(bot, b.position) })
  }
  noteScouted()
  const found = visibleClay(bot).length > 0
  if (!found) {
    const sk = K.name + 'Search'
    mem.update(m => {
      const s = m[sk] && m[sk].home && world.dist2(m[sk].home, h) < 16 ? m[sk] : { home: { x: h.x, y: h.y, z: h.z }, legs: 0 }
      s.legs++
      if (s.legs >= EXHAUSTED_AFTER) s.exhausted = true
      m[sk] = s
    })
    if (exhausted()) log(K.name, `NO ${K.name.toUpperCase()} within ${SEARCH_RADIUS} blocks of home after ${mem.get()[sk].legs} scouting legs - what needs it cannot be made here; the operator must choose what stands in for it`)
  } else mem.update(m => { if (m[K.name + 'Search']) m[K.name + 'Search'].legs = 0 })
  return found
}

// Get `n` more of the kind's item (clay balls, sand): find a deposit (in sight, remembered, or scouted for), walk there,
// dig from the bank and dive for the rest.
async function gather (bot, n, ctx = {}, kind = 'clay') {
  const prev = K; K = KINDS[kind] || KINDS.clay
  try { return await gatherInner(bot, n, ctx) } finally { K = prev }
}
// Dry sand: its top open to the sky, no water beside or over it, out of the zones - a beach, a desert, a dune.
// (gather's own takeable rule - lava, footing, water over or beside - plus the open sky: one rule for loose ground; the
//  copy here had drifted from it, audit #28)
function drySought (bot, p) {
  const b = world.at(bot, p.x, p.y, p.z)
  return !!b && inRange(p) && gatherLib().takeable(bot, b) && !world.waterNear(bot, p, 1, 0, 1) && world.openSky(bot, { x: p.x, y: p.y, z: p.z })
}
function dryExhausted () { const s = mem.get().sandDrySearch; const h = home(); return !!(s && s.exhausted && h && world.dist2(s.home, h) < 16) }
async function drySand (bot, target, stop) {
  const g = gatherLib()
  const refused = new Set(); const k = p => `${p.x},${p.y},${p.z}`
  // (a column dug once this trip is done: each pass bared the next layer and took that too - a crater; audit #28)
  const dugCols = new Set(); const col = p => `${p.x},${p.z}`
  for (let legs = 0; balls(bot) < target && !stop();) {
    await reflex.waitClear()
    if (inv.freeSlots(bot) <= 1) { await base().tossJunk(bot); if (inv.freeSlots(bot) <= 1) return }
    const seen = world.findBlocks(bot, K.re, { maxDistance: 64, count: 24, filter: b => !refused.has(k(b.position)) && !move.inForeign(b.position) && !dugCols.has(col(b.position)) && drySought(bot, b.position) })
    if (seen.length) {
      const me = bot.entity.position
      const b = seen.sort((x, y) => x.position.distanceTo(me) - y.position.distanceTo(me))[0]
      g.noteResource('sand_dry', b.position)
      if (b.position.distanceTo(me) > 12) { const r = await move.travel(bot, b.position, { range: 3, shouldStop: stop, label: 'to dry sand' }); if (!r.ok && b.position.distanceTo(bot.entity.position) > 6) { refused.add(k(b.position)); continue } }
      // everything dry within reach here, top down
      let dug = 0
      // (the top layer and the one under it: digging on down cratered the beach, audit #28)
      for (const t of world.findBlocks(bot, K.re, { maxDistance: 5, count: 40, filter: x => x.position.y >= b.position.y - 1 && !dugCols.has(col(x.position)) && drySought(bot, x.position) }).sort((a, c) => c.position.y - a.position.y)) {
        if (stop() || balls(bot) >= target || inv.freeSlots(bot) <= 1) break
        if (await act.dig(bot, t.position, { timeoutMs: 8000 })) { dug++; dugCols.add(col(t.position)) } else refused.add(k(t.position))
      }
      if (!dug) refused.add(k(b.position))
      await act.collectDrops(bot, { radius: 6, maxMs: 4000 })
      continue
    }
    const known = g.knownResource('sand_dry', bot.entity.position, { maxFromHome: SEARCH_RADIUS })
    if (known && world.dist3(known, bot.entity.position) > 24) { log('sand', `dry sand remembered at ${move.fmt(known)} - going there`); const r = await move.travel(bot, known, { range: 6, shouldStop: stop, label: 'to dry sand' }); if (move.isVerdict(r)) g.forgetResource('sand_dry', known); continue }
    if (known) g.forgetResource('sand_dry', known)
    // none in sight nor remembered: explore outward for it (the widening rings, out to ~300 blocks)
    const found = await g.explore(bot, b => K.re.test(b.name), { shouldStop: stop, label: 'dry sand', rings: 9, accept: b => drySought(bot, b.position) })
    if (found) { mem.update(m => { if (m.sandDrySearch) m.sandDrySearch.legs = 0 }); continue }
    const h = home() || bot.entity.position
    mem.update(m => {
      const s = m.sandDrySearch && m.sandDrySearch.home && world.dist2(m.sandDrySearch.home, h) < 16 ? m.sandDrySearch : { home: { x: h.x, y: h.y, z: h.z }, legs: 0 }
      s.legs++; if (s.legs >= 9) s.exhausted = true
      m.sandDrySearch = s
    })
    if (dryExhausted()) { log('sand', 'no dry sand within reach of home - diving for it'); return }
    if (++legs >= 3) return
  }
}
async function gatherInner (bot, n, ctx) {
  const start = balls(bot); const target = start + n
  if (exhausted()) { log(K.name, `no ${K.name} within ${SEARCH_RADIUS} blocks of home (searched) - not looking again for this home`); return false }
  if (!await ensureShovel(bot, ctx)) { log(K.name, 'no shovel and could not make one'); return false }
  // room for the haul before the walk (the builder's window may be sitting in the pack): empty it at home
  const slots = Math.ceil(n / 64) + 3
  if (inv.freeSlots(bot) < slots && base().distHome(bot) < 32) await base().depositAll(bot).catch(() => false)
  const stop = () => (ctx.shouldStop && ctx.shouldStop()) || mustTurnBack(bot)
  // SAND ON DRY LAND FIRST: a dive fits one dig in a breath and the current carries half of it off (16 dives, 6 sand,
  // 2026-09-26); a beach or a desert gives a block every half second. Only when no dry sand is found out to the
  // search radius do the dives start.
  if (K.name === 'sand') { await drySand(bot, target, stop); if (balls(bot) >= target || stop() || !dryExhausted()) { log(K.name, `sand trip: +${balls(bot) - start} sand (${balls(bot)} held)`); return balls(bot) > start } }
  // (A DEPOSIT 'stuck' IS THAT DEPOSIT, NOT THE TRIP: one block no stand dug ended the whole trip, 113b out with ~8 deposits
  //  known, "+0 balls" twice in a morning, 2026-11-15 10:01 and 10:13 - tried for this trip, and on to the next; two of them
  //  stuck in a row for nothing is the trip's own "not today" - the cause is then ours, not a deposit's; audit)
  const tried = []; let stuckRun = 0
  for (let round = 0; round < 8 && balls(bot) < target; round++) {
    if (stop()) break
    await reflex.waitClear()
    const dep = findDeposit(bot, tried)
    if (!dep) { if (!await scout(bot, stop) && exhausted()) break; continue }
    if (world.dist2(bot.entity.position, dep) > 12) {
      log(K.name, `${K.name} at ${move.fmt(dep)} (${Math.round(world.dist2(dep, home() || bot.entity.position))}b from home) - going to dig ${target - balls(bot)} ${K.unit}`)
      const r = await move.travel(bot, dep, { range: 6, shouldStop: stop, label: 'to ' + K.name })
      if (!r.ok && world.dist2(bot.entity.position, dep) > 16) { if (r.why !== 'stopped') markSpent(dep); continue }
    }
    gatherLib().noteResource(K.name, dep)
    const b0 = balls(bot)
    const why = await digDeposit(bot, dep, target, stop)
    if (why === 'spent') { log(K.name, `the ${K.name} at ${move.fmt(dep)} is dug out, or none left that a stand or a dive reaches`); markSpent(dep) }
    else if (why === 'unfit') break // (not spent: another hour, or another day, reaches it)
    else if (why === 'stuck') {
      tried.push({ x: dep.x, y: dep.y, z: dep.z })
      stuckRun = balls(bot) > b0 ? 0 : stuckRun + 1
      log(K.name, `the ${K.name} at ${move.fmt(dep)} is stuck for now (+${balls(bot) - b0} here)${stuckRun >= 2 ? ' - two stuck in a row, not today' : ' - on to the next one'}`)
      if (stuckRun >= 2) break
    } else stuckRun = 0
  }
  const got = balls(bot) - start
  log(K.name, `${K.name} trip: +${got} ${K.unit} (${balls(bot)} held)${stop() && got < n ? ' - heading home before dark' : ''}`)
  return got > 0
}

// ---- the squid ----
// INK FROM THE SURFACE, AND A BREATH FOR ONE THAT STAYS UNDER: a squid under the open sky is swum over and struck when it comes within the arm's
// reach; one that keeps deeper is dived for (diveAtSquid), the clay's own breath and the air reflex's exception. The hunt on land followed it with a walk that has no way under water, and looked
// within 160 of home; 150 cells of gray glass and three black candles waited on seven sacs, 2026-12-23
const INK_REACH = 3; const INK_DEEP = 5
// How far out from the bank it went in at. 40: 35 blocks swum are 19s out and 25s back (the real physics over the river's snapshot) - for a body
// whole and in armour. At 16 a third of the river's water was in reach of any bank - 45 wide, and the first trip's squid was 35 from the
// nearest: five minutes for nothing, 2026-12-23. A drowned swims as fast as we do: hurt or bare, no further than 16 (audit)
const INK_OUT = 40; const NEAR_OUT = 16
function inkOut (bot) { return bot.health >= 18 && inv.armorPoints(bot) >= 10 ? INK_OUT : NEAR_OUT }
// the surface cell over a squid: still water from it up, air and the sky over that
function squidTop (bot, e) {
  const x = Math.floor(e.position.x); const z = Math.floor(e.position.z); const y0 = Math.floor(e.position.y + 0.4)
  for (let y = y0; y <= y0 + INK_DEEP; y++) {
    if (!stillWater(world.at(bot, x, y, z))) return null
    if (floatCell(bot, x, y, z)) return world.openSky(bot, { x, y, z }) && !move.inForeign({ x, y, z }) ? { x, y, z, float: true } : null
  }
  return null
}
// A BANK TO GO IN FROM AND COME OUT AT: dry, one step over the water's surface, the water beside it, within `out` of the squid's place. Whatever
// dry cell lay within 4 of where the walk ended was none out on the water, and the top of a cliff over it; audit
// (the swim counts three times the way there: it is half as fast, and swum back - a bank 39 off the squid was taken for one 35 off; audit)
function inkBank (bot, at, out) {
  const ax = Math.floor(at.x); const az = Math.floor(at.z); let wy = null
  for (let y = Math.floor(at.y) - 1; y <= at.y + 14 && wy === null; y++) if (floatCell(bot, ax, y, az)) wy = y
  if (wy === null) return null
  const me = bot.entity.position; let best = null
  for (let dx = -out; dx <= out; dx++) for (let dz = -out; dz <= out; dz++) {
    const far = Math.hypot(dx, dz); if (far > out) continue
    const c = { x: ax + dx, y: wy + 1, z: az + dz }; const d = 3 * far + world.dist2(c, me)
    if ((best && d >= best.d) || !world.standable(bot, c.x, c.y, c.z) || !outOfZones(c) || move.inForeign(c)) continue
    if (DIRS.some(([x, z]) => floatCell(bot, c.x + x, wy, c.z + z))) best = { ...c, d }
  }
  return best
}
function squidNear (bot, skip, r = 32) {
  const me = bot.entity.position; const out = []
  for (const e of Object.values(bot.entities)) {
    if (!e || e.name !== 'squid' || !e.position || e.isValid === false || e.position.distanceTo(me) > r) continue
    // (one that stayed too deep is taken again once it is up; those near the top first)
    const top = squidTop(bot, e); const deep = top ? top.y - e.position.y > 2 : true; if (top && !(deep && skip.has(e.id))) out.push({ e, top, deep, d: Math.hypot(e.position.x - me.x, e.position.z - me.z) })
  }
  return out.sort((a, b) => a.deep - b.deep || a.d - b.d)
}
// ONE BREATH DOWN AFTER IT. Every squid listed is within 5 of the surface and the arm reaches two of those: hung over it afloat until the clock ran out,
// three hunts of a day brought 2, 0 and 3 sacs in 23 minutes, 2026-12-23. Down as to the clay's bed, struck as it comes in reach, up while the breath still
// covers the way - straight up, so never from under anything. The hits given; the reflex breaks it as any dive (hurt, a hostile within 8, the air low)
async function diveAtSquid (bot, e, stop, from, out) {
  const top = bot.entity.position.y; let wentUnder = 0; let hits = 0; let lastHit = 0
  let open = { x: Math.floor(bot.entity.position.x), z: Math.floor(bot.entity.position.z) } // (the last column of the chase with the sky over the whole body: the way up)
  const under = () => wentUnder ? Date.now() - wentUnder : 0
  const riseMs = () => 500 + Math.max(0, top - bot.entity.position.y) * 350
  const broke = () => reflex.diveBroken() || (reflex.active() ? `${reflex.active()} reflex` : null)
  reflex.startDive(reflex.DIVE_HARD_MS)
  const letGo = pressDown(bot); const t0 = Date.now()
  try {
    while (e.isValid !== false && !broke() && !stop() && clearAbove(bot) && under() + riseMs() <= DIVE_MS && Date.now() - t0 < DIVE_MS + 2000) {
      if (!wentUnder && world.headInWater(bot)) wentUnder = Date.now()
      const p = bot.entity.position; if (clearAbove(bot)) open = { x: Math.floor(p.x), z: Math.floor(p.z) }
      const eye = p.offset(0, bot.entity.eyeHeight || 1.62, 0); const at = e.position.offset(0, 0.4, 0); const d = eye.distanceTo(at)
      if (d > 7 || world.dist2(e.position, from) > out || move.inForeign(e.position)) break
      const off = Math.hypot(at.x - p.x, at.z - p.z)
      if (d <= INK_REACH && Date.now() - lastHit > 650) { await bot.lookAt(at, true).catch(() => {}); if (e.isValid !== false) { bot.attack(e); lastHit = Date.now(); hits++ } } else if (off > 0.6 && Date.now() - lastHit > 100) await bot.look(Math.atan2(-(at.x - p.x), -(at.z - p.z)), 0, true).catch(() => {})
      bot.setControlState('forward', off > 0.6); bot.setControlState('jump', at.y > eye.y + 0.5) // (held level with it, never sunk past it)
      await move.sleep(50)
    }
    letGo()
    // (under a ledge the chase ran beneath: back to the open column as it rises, as the clay's dive does; audit)
    if (!broke()) { bot.setControlState('jump', true); while (world.headInWater(bot) && !broke()) { if (!clearAbove(bot)) steerOver(bot, open, true); else bot.setControlState('forward', false); await move.sleep(50) } }
  } finally { letGo(); const b = reflex.endDive(); if (b) log('ink', `the dive after a squid was broken off: ${b}`) }
  return hits
}
// After one squid, afloat and by dives, until it is dead: true. False: it stayed out of reach, or the body, the day or a mob ended it
async function strikeSquid (bot, e, stop, from, out) {
  await inv.equipWeapon(bot).catch(() => {})
  const cancelled = control.token()
  const t0 = Date.now(); let lastHit = 0; let nearAt = Date.now(); let dry = 0
  try {
    while (e.isValid !== false && Date.now() - t0 < 45000) {
      if (cancelled() || stop() || reflex.active() || bodyUnfit(bot) || world.dist2(e.position, from) > out || move.inForeign(e.position)) return false
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0); const at = e.position.offset(0, 0.4, 0); const d = eye.distanceTo(at)
      if (d <= INK_REACH) {
        nearAt = Date.now()
        if (Date.now() - lastHit > 650) { await bot.lookAt(at, true).catch(() => {}); if (e.isValid !== false) { bot.attack(e); lastHit = Date.now() } }
      } else if (Date.now() - nearAt > 10000) return false
      const p = bot.entity.position; const off = Math.hypot(at.x - p.x, at.z - p.z)
      // (over it, a full breath, the water clear up to the sky: down. Two dives without a hit: this one is too quick for us)
      if (d > INK_REACH && off < 1.5 && reflex.airLeftMs() >= AIR_FULL_MS && !world.headInWater(bot) && clearAbove(bot) && squidTop(bot, e)) {
        const n = await diveAtSquid(bot, e, () => cancelled() || stop(), from, out)
        if (n) { lastHit = Date.now(); dry = 0 } else if (++dry >= 2) return false
        nearAt = Date.now(); continue
      }
      if (off > 0.6 && Date.now() - lastHit > 100) await bot.look(Math.atan2(-(at.x - p.x), -(at.z - p.z)), 0, true).catch(() => {})
      bot.setControlState('forward', off > 0.6); bot.setControlState('jump', true) // (jump: the head stays out)
      await move.sleep(50)
    }
    return e.isValid === false && lastHit > 0 // (gone unstruck: out of sight, no kill)
  } finally { bot.setControlState('forward', false); bot.setControlState('sprint', false); if (swimming(bot) && !reflex.active()) float(bot); else bot.setControlState('jump', false) } // (afloat: the head stays out to the next step)
}
// The squid round here until `target` sacs are held: 'done' | 'none' (none in the open for 8s, 3 minutes at most) | 'unfit' | 'full' | 'stopped'
async function squidHere (bot, target, stop, ashore, seen, out) {
  const sess = { noGo: new Set(), badCols: new Set() }; const skip = new Set(); let seenAt = Date.now(); let killed = 0
  const from = ashore; const t0 = Date.now()
  try {
    while (balls(bot) < target) {
      await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
      if (stop()) return 'stopped'
      if (!inv.fits(bot, K.item)) return 'full'
      if (Date.now() - t0 > 180000) return 'none'
      float(bot); await breathe(bot)
      const unfit = bodyUnfit(bot); if (unfit) { log('ink', `not into the water: ${unfit}`); return 'unfit' }
      const q = squidNear(bot, skip, Math.max(32, out + 8)).find(s => world.dist2(s.top, from) <= out)
      // (squid here, all of them deep, or past what is struck from the top: half a minute for one to come up)
      if (!q) { if (Date.now() - seenAt > (Object.values(bot.entities).some(e => e && e.name === 'squid' && e.position && e.isValid !== false && world.dist2(e.position, from) <= out) ? 30000 : 8000)) return 'none'; await idle(bot, 500); continue }
      seenAt = Date.now(); seen.any = true
      if (q.d > 3 && !await stepTo(bot, q.top, () => stop() || q.e.isValid === false || !!bodyUnfit(bot), 'over the squid', sess)) { skip.add(q.e.id); continue }
      const b0 = balls(bot)
      if (!await strikeSquid(bot, q.e, stop, from, out)) { if (!reflex.active()) skip.add(q.e.id); continue } // (the reflex had the body: no verdict on the squid)
      killed++; seenAt = Date.now()
      await idle(bot, 600) // (the drop is the server's, a moment after)
      await pickUp(bot, stop, sess)
      log('ink', `a squid killed at ${move.fmt(q.top)}: +${balls(bot) - b0} ink sacs (${balls(bot)} held)`)
      seenAt = Date.now()
    }
    return 'done'
  } finally {
    float(bot); await breathe(bot).catch(() => false)
    if (!await stepTo(bot, ashore, () => false, 'up the bank').catch(() => false)) log('ink', `couldn't get back up the bank to ${move.fmt(ashore)} - at ${move.fmt(bot.entity.position)}`)
    if (!swimming(bot) && !reflex.active()) bot.setControlState('jump', false)
    if (!killed && skip.size) log('ink', `${skip.size} squid in sight, none came within reach`)
  }
}
// The remembered squid within a day trip of home, nearest to us first. A SIGHTING IS OF THE WATER, not of the one squid - they come and go
// by the minute: a visit that met none passes it for the day, three such days running and it is forgotten (audit)
const INK_DRY = 3; const INK_FAR = 480 // (the sea nearest home lies past the clay's 320; the daylight - mustTurnBack - is the real bound)
// (`met`: ink taken - come again; `seen`: squid there, none taken - passed for the day, and no step toward forgotten)
function inkVisit (bot, spot, met, seen) {
  const today = require('./day').dayNo(bot)
  mem.update(m => { const l = (m.mobs || {}).squid; const q = l && l.find(x => x.x === spot.x && x.z === spot.z); if (!q) return; if (met) { delete q.dry; delete q.dryDay } else { q.dry = seen ? 0 : (q.dry || 0) + 1; q.dryDay = today; if (q.dry >= INK_DRY) l.splice(l.indexOf(q), 1) } })
}
function squidSpots (bot) { const h = home() || bot.entity.position; const today = require('./day').dayNo(bot); return ((mem.get().mobs || {}).squid || []).filter(q => world.dist2(q, h) <= INK_FAR && q.dryDay !== today).sort((a, b) => world.dist2(a, bot.entity.position) - world.dist2(b, bot.entity.position)) }
async function huntInk (bot, n, ctx = {}) {
  const prev = K; K = KINDS.ink
  try {
    const start = balls(bot); const target = start + n; const tried = []
    if (!inv.fits(bot, K.item) && !await base().makeRoom(bot, 1).catch(() => false)) { log('ink', 'no room in the pack for ink - no hunt'); return false }
    const cancelled = control.token()
    const stop = () => cancelled() || (ctx.shouldStop && ctx.shouldStop()) || mustTurnBack(bot)
    for (let i = 0; i < 6 && balls(bot) < target && !stop(); i++) {
      await reflex.waitClear()
      const here = tried.some(t => t.here) ? null : squidNear(bot, new Set())[0] // (once: one in sight that cannot be had shut the known spots out)
      const spot = here ? null : squidSpots(bot).find(q => !tried.some(t => world.dist2(t, q) < 32))
      if (!here && !spot) { log('ink', tried.length ? 'no other squid known within a day trip' : 'no squid in sight and none known within a day trip'); break }
      if (spot) {
        tried.push(spot); log('ink', `squid seen at ${move.fmt(spot)} (${Math.round(world.dist2(spot, home() || spot))}b from home) - going for ${target - balls(bot)} ink sacs`)
      } else tried.push({ x: here.top.x, y: here.top.y, z: here.top.z, here: true })
      const at = tried[tried.length - 1]
      // (near enough to read the water first, then to its bank: a walk to the squid's own place swam out over a lake with no bank near)
      if (world.dist2(bot.entity.position, at) > 32) {
        const r = await move.travel(bot, at, { range: 24, shouldStop: stop, label: 'to the squid', anyY: true })
        if (!r.ok && world.dist2(bot.entity.position, at) > 40) continue
      }
      if (stop()) break
      const out = inkOut(bot); const bank = inkBank(bot, at, out)
      if (bank && world.dist2(bot.entity.position, bank) > 12) await move.travel(bot, bank, { range: 3, shouldStop: stop, label: 'to the bank' })
      if (!bank || !await stepTo(bot, bank, stop, 'to the bank')) {
        if (stop()) break
        log('ink', bank ? `could not get to the bank at ${move.fmt(bank)}` : `no bank within ${out} of ${move.fmt(at)} to come out at - not into the water`)
        if (spot) inkVisit(bot, spot, false, out < INK_OUT) // (out of reach for the body as it is: passed for today, no step toward forgotten; audit)
        continue
      }
      const b0 = balls(bot); const seen = { any: false }
      const letGo = reflex.holdShore(bank); let why // (the flee's way out, out there: the bank we went in from; audit)
      try { why = await squidHere(bot, target, stop, bank, seen, out) } finally { letGo() }
      const met = balls(bot) > b0
      if (spot && (why === 'none' || met)) inkVisit(bot, spot, met, seen.any)
      if (why === 'none' && spot && !met) log('ink', `${seen.any ? 'squid but no ink' : 'no squid met'} at ${move.fmt(spot)} - passed for today`)
      if (why === 'unfit' || why === 'full') break
    }
    log('ink', `ink trip: +${balls(bot) - start} ink sacs (${balls(bot)} held)`)
    return balls(bot) > start
  } finally { K = prev }
}

// ---- the kelp ----
// CUT FROM THE SURFACE, the head out: a stem cut low drops all of it above the cut, and what drops floats up. Only stems within NEAR_OUT of a
// dry bank, each cut as deep as the arm reaches from the top water cell, the foot left to grow again. Three dried kelp blocks of the
// castle had no way to them at all, 2026-12-23
const KELP_CUT = 3 // (cells under the surface cell: the eye is 0.6 over it, act.dig reaches 4.3)
// the stem in a column: its surface cell and where to cut, or null (roofed, someone's, too deep down)
function kelpStem (bot, x, y, z) {
  if (K.deep) return pickleAt(bot, x, y, z)
  let s = y; while (s < y + 32 && world.isWaterBlock(world.at(bot, x, s + 1, z))) s++
  if (!floatCell(bot, x, s, z) || !world.openSky(bot, { x, y: s, z }) || move.inForeign({ x, y: s, z })) return null
  const is = k => { const b = world.at(bot, x, k, z); return !!b && K.re.test(b.name) }
  let cut = null; let n = 0
  for (let k = s - KELP_CUT; k <= s; k++) if (is(k) && is(k - 1)) { if (cut == null) cut = k; n++ } // (over another of its own: the foot stays)
  if (cut == null) return null
  // (swum to over plain water: the planner's swim is water only, and a stem grown to the surface was a cell it has no way to - from beside it; audit)
  const at = [[0, 0], ...DIRS].find(([dx, dz]) => world.isLiquidWater(world.at(bot, x + dx, s, z + dz)) && floatCell(bot, x + dx, s, z + dz))
  return at ? { x, z, s, cut, n, top: { x: x + at[0], y: s, z: z + at[1], float: true } } : null
}
async function kelpStems (bot, R) {
  const cols = new Map()
  for (const b of await world.scanBlocks(bot, K.re, { maxDistance: R, count: 400 })) { const p = b.position; const k = `${p.x},${p.z}`; if (!cols.has(k)) cols.set(k, p) }
  const out = []; let i = 0
  for (const p of cols.values()) { if (!(++i & 15)) await new Promise(r => setImmediate(r)); const st = kelpStem(bot, p.x, p.y, p.z); if (st) out.push(st) }
  return out
}
// ---- the sea pickles ----
// OFF THE BED OF THE WARM SEA, a breath for each patch: they stand on the sand under the open sky, deeper than the arm reaches and mostly than the clay's six. A pickle is off at the
// first blow, so the breath is all way down and up: under by 9.5s of it (the reflex holds 11), 3.5 blocks a second down and three up, reaches one 15 under the top water cell
const PLUCK_MS = 9500; const PLUCK_DEEP = 15
// (its own column still water and weed up to the sky; on the sea's own ground, nobody's lamp on a floor)
const SEA_BED_RE = /^(sand|red_sand|gravel|dirt|clay|stone|sandstone|(dead_)?(tube|brain|bubble|fire|horn)_coral_block)$/
function pickleAt (bot, x, y, z) {
  let s = y; while (s <= y + PLUCK_DEEP && world.isWaterBlock(world.at(bot, x, s + 1, z))) s++
  const bed = world.at(bot, x, y - 1, z)
  if (s - y > PLUCK_DEEP || s === y || !bed || !SEA_BED_RE.test(bed.name) || !floatCell(bot, x, s, z) || !world.openSky(bot, { x, y: s, z }) || move.inForeign({ x, y: s, z })) return null
  for (let k = y + 1; k <= s; k++) { const b = world.at(bot, x, k, z); if (b.boundingBox !== 'empty') return null } // (a waterlogged slab reads as water)
  return { x, z, s, cut: y, n: 1, top: { x, y: s, z, float: true } }
}
// Down its column till the arm has it, every other in reach there with it, what they drop taken where it lies while the breath covers it, and straight up -> how many blocks came off
async function pluck (bot, st, stop, sess) {
  const col = { x: st.x, z: st.z, s: st.s, f: st.cut - 1, depth: st.s - st.cut + 1 }
  const no = await fullBreath(bot, col, stop, sess); if (no) { log(K.name, `no dive at ${st.x},${st.cut},${st.z}: ${no.end}`); return 0 }
  const near = []; for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -3; dy <= 3; dy++) { const b = world.at(bot, st.x + dx, st.cut + dy, st.z + dz); if (b && K.re.test(b.name) && pickleAt(bot, st.x + dx, st.cut + dy, st.z + dz)) near.push(new Vec3(st.x + dx, st.cut + dy, st.z + dz)) }
  const top = bot.entity.position.y; let wentUnder = 0; let off = 0; let end = null; const b0 = balls(bot)
  const under = () => wentUnder ? Date.now() - wentUnder : 0
  const riseMs = () => 500 + Math.max(0, top - bot.entity.position.y) * 350
  const broke = () => reflex.diveBroken() || (reflex.active() ? `${reflex.active()} reflex` : null)
  const drops = () => dropsNear(bot, K.dropRe, 5).filter(e => { const p = bot.entity.position; return Math.hypot(e.position.x - p.x, e.position.z - p.z) <= 3.2 && e.position.y < p.y + 1.5 && underSky(bot, { x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z) }, PLUCK_DEEP + 2) })
  reflex.startDive(reflex.DIVE_HARD_MS)
  const letGo = pressDown(bot)
  try {
    let lastY = bot.entity.position.y; let fallAt = Date.now()
    while (!end) {
      if (!wentUnder && world.headInWater(bot)) wentUnder = Date.now()
      const y = bot.entity.position.y; if (y < lastY - 0.02) { lastY = y; fallAt = Date.now() }
      if (broke()) { end = broke(); break }
      if (stop()) { end = 'stopped'; break }
      if (under() + riseMs() + 400 > PLUCK_MS) { end = 'breath'; break }
      const i = near.findIndex(p => act.reach(bot, p, REACH))
      if (i >= 0) { const p = near.splice(i, 1)[0]; const b = world.at(bot, p.x, p.y, p.z); if (b && K.re.test(b.name) && await act.digBlock(bot, b)) off++; fallAt = Date.now(); continue }
      if (!near.length) { end = 'all in reach off'; break }
      if (Date.now() - fallAt > 1500) { end = 'on the bed'; break }
      steerOver(bot, col, false)
      await move.sleep(50)
    }
    // (they float up by themselves, a block a second: the ones by us are ours down here)
    if (off && !broke() && !stop()) { await move.sleep(150); await takeOffBed(bot, { list: drops, under, broke, stop, riseMs: riseMs() + 700, max: 8, breathMs: PLUCK_MS }) }
    letGo()
    if (!broke()) { bot.clearControlStates(); bot.setControlState('jump', true); while (world.headInWater(bot) && !broke()) { if (!clearAbove(bot)) steerOver(bot, col, true); else bot.setControlState('forward', false); await move.sleep(50) } }
  } finally {
    letGo(); const s = (under() / 1000).toFixed(1); const b = reflex.endDive()
    log(K.name, `dive at ${st.x},${st.cut},${st.z} (${col.depth} deep): ${off} off in ${s}s under (${b || end}), +${balls(bot) - b0} on the way`)
  }
  return off
}

// How far out from its bank a stem or a patch is gone for: the squid's own reach for the pickles (their patches are a chunk in sixteen)
function outOf (bot) { return K.deep ? inkOut(bot) : NEAR_OUT }
// The bank to go in from, and to come out at: the squid's own rule (a stand two over the water is no way out of it; audit)
function kelpBank (bot, st) { return inkBank(bot, st.top, outOf(bot)) } // (16, not the squid's 40: kelpHere looks 24 round, and what lay within the reach of a bank done was passed over for good; audit)
// From the bank we stand on: 'done' | 'none' | 'unfit' | 'full' | 'stopped'
async function kelpHere (bot, target, stop, ashore) {
  const sess = { noGo: new Set(), badCols: new Set() }; const cancelled = control.token(); let cuts = 0; const n0 = balls(bot)
  try {
    while (balls(bot) < target) {
      await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
      if (cancelled() || stop()) return 'stopped'
      if (!inv.fits(bot, K.item)) return 'full'
      float(bot); await breathe(bot)
      const unfit = bodyUnfit(bot); if (unfit) { log(K.name, `not into the water: ${unfit}`); return 'unfit' }
      const me = bot.entity.position; const out = outOf(bot)
      const st = (await kelpStems(bot, Math.max(24, K.deep ? out + 8 : 0))).filter(q => !sess.badCols.has(`${q.x},${q.z}`) && world.dist2(q, ashore) <= out).sort((a, b) => world.dist2(a, me) - world.dist2(b, me))[0]
      if (!st) return 'none'
      sess.badCols.add(`${st.x},${st.z}`) // (one go a stem: what is left of it is out of reach, or grows again)
      if (!await stepTo(bot, st.top, () => stop() || !!bodyUnfit(bot), 'over the ' + K.name, sess)) continue
      const got = K.deep ? await pluck(bot, st, stop, sess) : await act.dig(bot, new Vec3(st.x, st.cut, st.z), { noWalk: true, timeoutMs: 6000 }) ? 1 : 0
      if (!got) continue
      cuts += got
      await idle(bot, 600)
      await pickUp(bot, stop, sess)
    }
    return 'done'
  } finally {
    float(bot); await breathe(bot).catch(() => false)
    if (!await stepTo(bot, ashore, () => false, 'up the bank').catch(() => false)) log(K.name, `couldn't get back up the bank to ${move.fmt(ashore)} - at ${move.fmt(bot.entity.position)}`)
    if (!swimming(bot) && !reflex.active()) bot.setControlState('jump', false)
    log(K.name, `${cuts} ${K.deep ? 'taken off the bed' : 'stem(s) cut'} from ${move.fmt(ashore)}: +${balls(bot) - n0} ${K.unit} (${balls(bot)} held)`)
  }
}
// `n` more kelp: a remembered shore first, then the stems in sight, a bank at a time
function cutKelp (bot, n, ctx = {}) { return offBank(bot, n, ctx, 'kelp') }
function divePickles (bot, n, ctx = {}) { return offBank(bot, n, ctx, 'pickle') }
async function offBank (bot, n, ctx, kind) {
  const prev = K; K = KINDS[kind]
  try {
    const start = balls(bot); const target = start + n; const cancelled = control.token(); const stop = () => cancelled() || (ctx.shouldStop && ctx.shouldStop()) || (!ctx.noTurnBack && mustTurnBack(bot))
    if (!inv.fits(bot, K.item) && !await base().makeRoom(bot, 1).catch(() => false)) { log(K.name, `no room in the pack for ${K.unit}`); return false }
    const done = []; let known = ctx.noExplore ? null : gatherLib().knownResource(K.item, bot.entity.position, { maxFromHome: INK_FAR })
    for (let i = 0; i < 5 && balls(bot) < target && !stop(); i++) {
      await reflex.waitClear()
      if (known && world.dist2(known, bot.entity.position) > 40) {
        const r = await move.travel(bot, known, { range: 4, shouldStop: stop, label: 'to the ' + K.name })
        if (!r.ok) return balls(bot) > start
      }
      const me = bot.entity.position
      const stems = (await kelpStems(bot, Math.max(48, Math.min(world.sightReach(bot) || 48, 128)))).filter(q => !done.some(d => world.dist2(d, q) <= outOf(bot))).sort((a, b) => world.dist2(a, me) - world.dist2(b, me))
      let bank = null
      // (a patch of pickles is twenty on one bed: one that has no bank speaks for those within 4 of it, or the two nearest patches take all 24 looks. Each look 40 out is 6 to 20ms: a breath between)
      const no = []; for (let j = 0; j < stems.length && no.length < 24 && !bank; j++) { if (K.deep && no.some(q => world.dist2(q, stems[j]) < 4)) continue; bank = kelpBank(bot, stems[j]); if (!bank) no.push(stems[j]); if (K.deep || !(j & 3)) await new Promise(r => setImmediate(r)) }
      if (!bank) { if (known && !stems.length && !done.length) gatherLib().forgetResource(K.item, known); log(K.name, stems.length ? `${stems.length} in sight, none by a bank` : `no ${K.unit} in sight`); break }
      known = null; done.push(bank)
      log(K.name, `${K.unit} off the bank at ${move.fmt(bank)}, ${stems.length} in sight - ${target - balls(bot)} wanted`)
      const r = await move.travel(bot, bank, { range: 1, shouldStop: stop, label: `to the ${K.name} bank`, maxMs: 180000 })
      if ((!r.ok && world.dist2(bot.entity.position, bank) > 6) || !await stepTo(bot, bank, stop, 'onto the bank')) { log(K.name, `could not get to the bank at ${move.fmt(bank)}`); continue }
      gatherLib().noteResource(K.item, bank)
      const why = await kelpHere(bot, target, stop, bank)
      if (why === 'unfit' || why === 'full' || why === 'stopped') { if (ctx.onCut) ctx.onCut(why); break } // (kelp seen, the cutting called off: no empty sea; audit)
    }
    return balls(bot) > start
  } finally { K = prev }
}

async function digDepositKind (bot, center, target, stop, kind = 'clay') { const prev = K; K = KINDS[kind] || KINDS.clay; try { return await digDeposit(bot, center, target, stop) } finally { K = prev } }

module.exports = { gather, cutKelp, divePickles, pickleAt, kelpStem, kelpBank, huntInk, squidSpots, squidTop, claySought, tripFits, exhausted, diggable, standFor, _digDeposit: digDepositKind, _dive: dive, pickupCell, floatCell, breathStand, pickUp, digsFrom, diveColumn, diveSpot, bodyUnfit, onBed, mustTurnBack }
