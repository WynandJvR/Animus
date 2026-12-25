'use strict'
// THE CANE FARM: sugar cane that grows back by home. Wild cane is cut a player's way (the stalk's foot left - craft.GATHER),
// but its patches lie out along the shores, and the castle wants ~600 for its books. A player plants a row of cane at the
// water's edge by the base and cuts it as it grows (a block every ~18 minutes of a loaded day, three high).
//   spots: a soil block (grass, dirt, sand...) with water beside it at its own level, and air over it - the cane's cell -
//          within FARM_R of home, outside every protected zone, off the home grounds, never under or in the build, never
//          in someone else's place. Found by the bot's own look at the water round home, once a day (no operator spot).
//   beds:  no such water (a base on a mountain: "0 wild cane spots", 606 cane short and not one stalk by home, 2026-12-22) -
//          a trench of our own on flat ground by home, one bucket poured in its middle: the water runs seven blocks each way
//          and stands beside every soil block along it. Our own zone ('cane'): no scaffold dirt is dug out of it.
//   size:  what the build is short of, over a stalk's cuts (stalksWanted); each planted from the pack's cane (the bank's
//          drawn), a few at a time, and a cut-down spot (its cell empty) planted again.
//   seed:  the first handful from the wild, once a day while there is none - asked for EARLY: cane takes hours to grow, and
//          the build's own order (cheapest cells first) comes to a book's cell last of all.
//   cut:   the grown blocks over the foot, as they stand.
//   work() is the one rule: the director's trigger and the task both read it.
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const FARM_R = 40
const CANE_MAX = 64
const PER_RUN = 8
const CUTS = 8 // (blocks a stalk is asked for over the build: two a cut, a cut about every 36 minutes of a loaded day)
const RIPE_MIN = 8 // (blocks grown before a walk to cut them, at the most, while there is room to plant them - ripeEnough)
const BED_MIN = 5; const BED_MAX = 15 // (a trench's length: seven blocks of flow each way from the bucket in its middle)
const BED_R = 64 // (as far as the director calls it home: the farm's work starts from there, and the castle's site lies between)
const BED_TRIES = 3
const BUILD_MARGIN = 10 // (the pen's: past the build's own ring - underBuild's +8, the site's snapshot +6. A trench inside it is ground the site work
//  took away: on the builder's list of holes, filled at the end or the build never complete; and its scaffold stands there)
const NEAR = 20 // (a dig's and a placement's own reach walk is for what stands beside us: past this it is walked to first)
const OWN = ['cane']
const SOIL_RE = /^(grass_block|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|sand|red_sand|mud|moss_block)$/

function farm () { return mem.get().caneFarm || { spots: [] } }
function beds () { return farm().beds || [] }
function save (change) { mem.update(m => { m.caneFarm = m.caneFarm || { spots: [] }; change(m.caneFarm) }) }
function stalksWanted (short) { return short > 0 ? Math.min(CANE_MAX, Math.max(PER_RUN, Math.ceil(short / CUTS))) : 0 }
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
function key (p) { return `${p.x},${p.y},${p.z}` }
// (a cell the cane may stand in: air, with soil under it and water beside the soil at the soil's own level; ours to use)
function caneCellOK (bot, c) { return soilCellOK(bot, c) && SIDES.some(([dx, dz]) => world.isWaterBlock(world.at(bot, c.x + dx, c.y - 1, c.z + dz))) }
function soilCellOK (bot, c) {
  const cell = world.at(bot, c.x, c.y, c.z); const soil = world.at(bot, c.x, c.y - 1, c.z)
  if (!cell || !soil || !SOIL_RE.test(soil.name)) return false
  if (!world.isAirish(cell) && cell.name !== 'sugar_cane') return false
  if (move.inZone(c, 1, OWN) || move.inForeign(c) || move.underBuild(c)) return false
  try { if (require('./gather').onGrounds(c)) return false } catch {}
  return true
}
// WILD WATER ONLY (anti-grief): no solid block a hand made within 3 of the spot - our own cane and our own zones aside -
// and the water beside it open to the sky: a riverbank or a pond, never someone's moat, fountain, canal or garden by
// home (audit 2026-10-07). Asked of the day's candidates only (the scan's own pass).
const WILD_R = 3
function wildWater (bot, c) {
  if (handNear(bot, c)) return false
  const water = SIDES.map(([dx, dz]) => ({ x: c.x + dx, y: c.y - 1, z: c.z + dz })).filter(w => world.isWaterBlock(world.at(bot, w.x, w.y, w.z)))
  return water.some(w => world.openSky(bot, { x: w.x, y: w.y - 1, z: w.z }))
}
// (what the bot itself left there - its scaffold and litter ledgers - is no one's work: one cobblestone of ours on it ruled the
//  only flat ground by home out, 2026-12-22)
function ourLeftovers () { const m = mem.get(); return new Set([...(m.litter || []), ...(m.scaffold || [])].map(key)) }
function handNear (bot, c, left = ourLeftovers()) {
  for (let dx = -WILD_R; dx <= WILD_R; dx++) for (let dz = -WILD_R; dz <= WILD_R; dz++) for (let dy = -2; dy <= 2; dy++) {
    const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    const b = world.at(bot, p.x, p.y, p.z)
    if (!b || !world.isSolid(b) || (world.NATURAL_RE.test(b.name) && !/^(mossy_)?cobblestone$|_log$|_wood$|_planks$/.test(b.name)) || b.name === 'sugar_cane') continue // (cobblestone and logs read as natural there: a walled moat is built; audit)
    if (move.inZone(p, 0) || left.has(key(p))) continue // (our own: the farm's fence, the pen, our leftovers)
    return true
  }
  return false
}
// NEW SPOTS: the water round home looked at once a game day - by the planting task itself (`scan`), never by a decision:
// decide() reads the day's list when there is one, and with none yet only says "maybe" (plantable)
let scanned = null // { day, list }
function scannedToday (bot) { return !!scanned && scanned.day === require('./day').dayNo(bot) }
function freshSpots (bot, { scan = false } = {}) {
  const day = require('./day').dayNo(bot)
  const home = mem.get().home
  if (!home) return []
  if (scanned && scanned.day === day) return scanned.list.filter(c => caneCellOK(bot, c) && !farm().spots.some(s => key(s) === key(c)))
  if (!scan) return []
  const list = []
  const seen = new Set()
  const water = world.findBlocks(bot, /^water$/, { maxDistance: FARM_R, count: 400, point: new (require('vec3').Vec3)(home.x, home.y, home.z) })
  for (const w of water) {
    if (Math.abs(w.position.y - home.y) > 10) continue // (by home, not down a cliff)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const c = { x: w.position.x + dx, y: w.position.y + 1, z: w.position.z + dz }
      if (seen.has(key(c))) continue
      seen.add(key(c))
      if (caneCellOK(bot, c)) list.push(c)
    }
  }
  list.sort((a, b) => world.dist3(a, home) - world.dist3(b, home))
  const wild = list.slice(0, 64).filter(c => wildWater(bot, c))
  scanned = { day, list: wild }
  log('cane', `the water by home looked at: ${wild.length} wild cane spot(s) of ${Math.min(list.length, 64)} by water`)
  return scanned.list.filter(c => !farm().spots.some(s => key(s) === key(c)))
}
// A SPOT THAT COULD NOT BE PLANTED - no walk to it, the block refused - sits out the day: offered again at once it was the
// farm's one job for ever, no bed was ever dug for it, and the seed was kept back from the books for it
let sitting = { day: -1, keys: new Set() }
function satOut (bot, c) { return sitting.keys.has(key(c)) && sitting.day === require('./day').dayNo(bot) }
function sitOut (bot, c) { const day = require('./day').dayNo(bot); if (sitting.day !== day) sitting = { day, keys: new Set() }; sitting.keys.add(key(c)) }
// Spots with no cane in them now (cut to the ground, trampled) that can take it again
// (cane itself reads "airish" - it has no box: a spot with a stalk standing in it counted as empty, every spot of a planted
//  farm so, and the planter below "planted" them all again each pass - see plant)
function emptySpots (bot) { return farm().spots.filter(s => { if (satOut(bot, s)) return false; const b = world.at(bot, s.x, s.y, s.z); return b && b.name !== 'sugar_cane' && world.isAirish(b) && caneCellOK(bot, s) }) }
// ---- the beds ----------------------------------------------------------------------------
// A BED: a trench of `cells` (one row, soil level), the bucket's source in the middle one. Its stalks stand on the soil
// along both sides and at both ends. Kept in the record from before the first block is dug, so a pass cut short goes on
// with it - never a second trench beside a half-dug one.
function bedSides (bed) {
  const inTrench = new Set(bed.cells.map(key)); const out = new Map()
  for (const w of bed.cells) for (const [dx, dz] of SIDES) { const s = { x: w.x + dx, y: w.y, z: w.z + dz }; if (!inTrench.has(key(s))) out.set(key(s), s) }
  return [...out.values()]
}
function zones () {
  return beds().map(b => ({ x1: Math.min(...b.cells.map(c => c.x)) - 1, x2: Math.max(...b.cells.map(c => c.x)) + 1, y1: b.src.y - 1, y2: b.src.y + 4, z1: Math.min(...b.cells.map(c => c.z)) - 1, z2: Math.max(...b.cells.map(c => c.z)) + 1 }))
}
function byBuild (x, z) { let j = null; try { j = require('./build').getJob() } catch {} const b = j && j.box; return !!b && x >= b.x1 - BUILD_MARGIN && x <= b.x2 + BUILD_MARGIN && z >= b.z1 - BUILD_MARGIN && z <= b.z2 + BUILD_MARGIN }
// To a spot of the farm: a bed lies up to 64 from home, the search for its stalks sees 48 round us
async function walkTo (bot, c, shouldStop) {
  if (world.dist3(bot.entity.position, c) <= NEAR) return true
  const r = await move.travel(bot, c, { range: 3, shouldStop, label: 'to the cane' })
  return !!(r && r.ok) || world.dist3(bot.entity.position, c) <= NEAR
}
// (null: not loaded - no word on it)
function bedDry (bot, bed) {
  const bs = bed.cells.map(c => world.at(bot, c.x, c.y, c.z))
  return bs.some(b => !b) ? null : bs.some(b => !world.isWaterBlock(b))
}
// FLAT GROUND FOR ONE, by home: a row of soil under open air and sky with a solid floor below it, held in by solid ground on
// both sides at its own level and at both ends (the water stays in); ours to dig (soilCellOK: no zone, no build, no one's
// place, not the grounds) and no hand's block near it. Most stalks first, then nearest. Looked for once a day, by the
// task, yielding every few columns: 17000 of them are no one tick's work.
let bedNone = -1 // (the day a look found none, or no water could be had)
async function findBed (bot, keepOff = null) {
  const kept = (x, z) => !!keepOff && x >= keepOff.x1 && x <= keepOff.x2 && z >= keepOff.z1 && z <= keepOff.z2 // (with its stalks: a pen's site to come)
  const home = mem.get().home; if (!home) return null
  const top = new Map() // "x,z" -> { y, ok, solid }
  let n = 0
  for (let x = home.x - BED_R - 1; x <= home.x + BED_R + 1; x++) for (let z = home.z - BED_R - 1; z <= home.z + BED_R + 1; z++) {
    if (++n % 60 === 0) await move.sleep(5)
    const y = world.groundY(bot, x, z, home.y + 12)
    if (y == null || Math.abs(y - home.y) > 10) continue
    const c = { x, y: y + 1, z }
    top.set(x + ',' + z, { y, ok: Math.hypot(x - home.x, z - home.z) <= BED_R && !kept(x, z) && soilCellOK(bot, c) && move.utilitySpotOK(c, { except: OWN }) && [1, 2].every(d => { const b = world.at(bot, x, c.y + d, z); return !!b && world.isAirish(b) }) && world.openSky(bot, c) && world.isSolid(world.at(bot, x, y - 1, z)) })
  }
  const holds = (x, y, z) => { const t = top.get(x + ',' + z); if (t && t.y === y) return true; const b = world.at(bot, x, y, z); return !!b && world.isSolid(b) && b.boundingBox === 'block' && world.floorTop(b) === 1 }
  const good = (x, y, z) => { const t = top.get(x + ',' + z); return !!t && t.ok && t.y === y }
  const list = []
  for (const [k, t] of top) {
    if (!t.ok || byBuild(...k.split(',').map(Number))) continue
    const [x, z] = k.split(',').map(Number)
    for (const [ax, az] of [[1, 0], [0, 1]]) {
      if (!holds(x - ax, t.y, z - az)) continue
      const cells = []; let best = null; let stalks = good(x - ax, t.y, z - az) ? 1 : 0
      for (let i = 0; i < BED_MAX; i++) {
        const cx = x + ax * i; const cz = z + az * i
        if (!good(cx, t.y, cz) || byBuild(cx, cz) || !holds(cx + az, t.y, cz + ax) || !holds(cx - az, t.y, cz - ax)) break
        cells.push({ x: cx, y: t.y, z: cz })
        stalks += (good(cx + az, t.y, cz + ax) ? 1 : 0) + (good(cx - az, t.y, cz - ax) ? 1 : 0)
        if (cells.length >= BED_MIN && holds(cx + ax, t.y, cz + az)) best = { cells: cells.slice(), stalks: stalks + (good(cx + ax, t.y, cz + az) ? 1 : 0) }
      }
      if (best && best.stalks >= PER_RUN) list.push(Object.assign(best, { d: Math.hypot(x - home.x, z - home.z) }))
    }
  }
  list.sort((a, b) => b.stalks - a.stalks || a.d - b.d)
  const left = ourLeftovers()
  for (const b of list.slice(0, 40)) {
    await move.sleep(5)
    if ((farm().badBeds || []).some(p => b.cells.some(c => world.dist3(p, c) < 2))) continue
    if (b.cells.some(c => handNear(bot, { x: c.x, y: c.y + 1, z: c.z }, left))) continue
    return { cells: b.cells, src: b.cells[b.cells.length >> 1], stalks: b.stalks, tries: 0 }
  }
  return null
}
// The water first, then the spade: a bucket that cannot be had leaves no dry trench behind. True when water stands in it all.
async function workBed (bot, { shouldStop } = {}) {
  const farmer = require('./farm'); const day = require('./day').dayNo(bot)
  let bed = beds().find(b => bedDry(bot, b))
  const failed = () => save(f => { const b = (f.beds || []).find(q => key(q.src) === key(bed.src)); if (b) b.tries = (b.tries || 0) + 1 })
  if (bed && bed.tries >= BED_TRIES) {
    log('cane', `the bed at ${move.fmt(bed.src)} would not hold its water ${bed.tries} times - given up, its trench to be put back`)
    save(f => { f.beds = f.beds.filter(b => key(b.src) !== key(bed.src)); f.badBeds = (f.badBeds || []).concat([{ x: bed.src.x, y: bed.src.y, z: bed.src.z }]).slice(-8) }); applyZones()
    // (a ditch by home, or its water let run, is never left behind: the holes' own task puts the ground back - craters.js, which passes over a cell never dug)
    mem.update(m => { const have = new Set((m.craters || []).map(key)); m.craters = (m.craters || []).concat(bed.cells.filter(c => !have.has(key(c)) && !world.isSolid(world.at(bot, c.x, c.y, c.z))).map(c => ({ x: c.x, y: c.y, z: c.z, was: 'dirt' }))) })
    return false
  }
  if (!await farmer.waterInHand(bot, { shouldStop })) { if (!(shouldStop && shouldStop())) bedNone = day; return false }
  if (!bed) {
    // (never on the cattle pen's one site: both are for the same books)
    const plan = mem.get().orchardPlan
    bed = await findBed(bot, await require('./pen').cows.siteWanted(bot, (plan && plan.leather) || 0))
    if (!bed) { bedNone = day; log('cane', `no flat ground by home for a cane bed (${BED_MIN}+ blocks of soil in a row, held in on its sides) - looked again tomorrow`); return false }
    log('cane', `a cane bed by home: a trench of ${bed.cells.length} at ${move.fmt(bed.cells[0])}, room for ${bed.stalks} stalks`)
    save(f => { f.beds = (f.beds || []).concat([bed]) }); applyZones()
    require('./orchard').giveUpGround(zones()) // (the orchard's zones stand again when a tree grows: a spot by the bed would then own its stalks)
  }
  const r = await move.travel(bot, { x: bed.src.x, y: bed.src.y + 1, z: bed.src.z }, { range: 3, shouldStop, label: 'to the cane bed' })
  // (a bed no walk reaches is counted too: uncounted it was tried for ever)
  if (!r.ok && !act.reach(bot, bed.src, 4.3)) { if (!(shouldStop && shouldStop())) failed(); return false }
  for (const c of bed.cells) {
    if (shouldStop && shouldStop()) return false
    if (world.isWaterBlock(world.at(bot, c.x, c.y, c.z))) continue
    if (!await act.dig(bot, c, { allowZones: OWN, timeoutMs: 12000 })) { log('cane', `the bed's trench at ${move.fmt(c)} would not dig (${act.lastDigWhy()})`); if (!(shouldStop && shouldStop())) failed(); return false }
  }
  const sides = SIDES.map(([dx, dz]) => ({ off: [dx, 0, dz] }))
  const poured = await act.pour(bot, bed.src, 'water_bucket', { plans: [{ off: [0, -1, 0] }].concat(sides), accept: farmer.isSource, allowZones: OWN })
  // (the flow: a block every quarter second, seven of them)
  if (poured) for (let i = 0; i < 20 && bedDry(bot, bed); i++) await move.sleep(250)
  const ok = poured && bedDry(bot, bed) === false
  if (!ok) { if (!(shouldStop && shouldStop())) failed() } else save(f => { const b = (f.beds || []).find(q => key(q.src) === key(bed.src)); if (b) b.tries = 0 })
  log('cane', ok ? `the cane bed at ${move.fmt(bed.src)} is watered: ${bed.cells.length} blocks from one bucket` : `the cane bed at ${move.fmt(bed.src)} did not fill (${poured ? 'the water ran short' : 'the bucket did not pour'})`)
  return ok
}
function applyZones () { move.setZones('cane', zones()) }
// (the beds' own room: soil along the water with no stalk on it, not in the record yet)
function bedSpots (bot) { const have = new Set(farm().spots.map(key)); return beds().filter(b => bedDry(bot, b) === false).flatMap(bedSides).map(s => ({ x: s.x, y: s.y + 1, z: s.z })).filter(c => !have.has(key(c)) && caneCellOK(bot, c)) }
function newSpots (bot, opts) { return bedSpots(bot).concat(freshSpots(bot, opts)).filter(c => !satOut(bot, c)) }
// the blocks grown over the feet of our stalks
function ripe (bot) { let n = 0; for (const s of farm().spots) for (const d of [1, 2]) { const b = world.at(bot, s.x, s.y + d, s.z); if (b && b.name === 'sugar_cane') n++; else break } return n }
function ownCane (b) { const p = b.position; return b.name === 'sugar_cane' && (farm().spots.some(s => s.x === p.x && s.z === p.z && p.y > s.y && p.y <= s.y + 3)) }

// HOW MUCH GROWN IS WORTH THE WALK: a block a stalk - never more than the stalks can grow (two each). Eight, whatever stood there, was a
// farm that never began: the one stalk of 01:05 stood three high, uncut and unplanted, the bed of 26 empty beside it and 597 short,
// 2026-12-23 03:41. While there is room each block cut is a stalk more, so eight are enough; full, the cane only waits to be fetched
function ripeEnough (bot, short) {
  const growing = farm().spots.filter(s => { const b = world.at(bot, s.x, s.y, s.z); return b && b.name === 'sugar_cane' }).length
  const room = seedKeep(bot, short) > 0 // (room it can really be planted in: with the bed full and no second one to be had, a walk for every 8 brought
  //  nothing into the ground; audit)
  return Math.max(1, Math.min(room ? Math.min(RIPE_MIN, growing) : growing, short))
}
// WHAT THE FARM WANTS NOW, or null - with `cane` to hand (pack and bank) and `short` of it in the build. In order: what
// has grown cut, a watered bed's room or a cut-down spot planted, a bed dug (or a dry one filled), the first handful fetched.
function work (bot, { cane = 0, short = 0 } = {}) {
  if (short <= 0) return null
  const r = ripe(bot)
  if (r >= ripeEnough(bot, short)) return { kind: 'cut', n: r, why: `${r} sugar cane grown at home, the build is short of ${short}` }
  const day = require('./day').dayNo(bot); const want = stalksWanted(short); const f = farm()
  if (cane > 0) {
    if (emptySpots(bot).length || (f.spots.length < want && newSpots(bot).length)) return { kind: 'plant', why: `${cane} sugar cane to hand, ${f.spots.length} of ${want} stalks planted` }
    if (f.spots.length < want && !scannedToday(bot)) return { kind: 'plant', why: `${cane} sugar cane to hand - the water by home looked at for it` }
  }
  // (A BED FOR A HANDFUL, never for one: a second trip of 240 blocks for water, two minutes of a day with nothing built, had one cane to put
  //  beside it, 2026-12-23 05:48. A dry bed with stalks on it is their water, whatever is to hand)
  const handful = Math.min(cane, want - f.spots.length) >= PER_RUN
  if (bedNone !== day && (beds().some(b => bedDry(bot, b) && (handful || bedSides(b).some(s => f.spots.some(q => q.x === s.x && q.z === s.z)))) || handful) && require('./farm').canWater(bot)) return { kind: 'bed', why: `${cane} sugar cane to hand and no water by home for it - a watered bed` }
  if (cane <= 0 && !f.spots.length && f.seedDay !== day && world.ticksUntilNight(bot) > 6000 && (require('./farm').canWater(bot) || newSpots(bot).length)) return { kind: 'seed', n: PER_RUN, why: `the build is short of ${short} sugar cane and none grows by home - the first ${PER_RUN} from the wild` }
  return null
}
// The grown blocks cut, walked to patch by patch (nearest first). What was cut
async function cut (bot, n, { shouldStop } = {}) {
  const had = inv.count(bot, 'sugar_cane'); const got = () => inv.count(bot, 'sugar_cane') - had
  const left = new Set()
  while (got() < n && !(shouldStop && shouldStop())) {
    const s = farm().spots.filter(q => { const b = world.at(bot, q.x, q.y + 1, q.z); return !left.has(key(q)) && b && b.name === 'sugar_cane' }).sort((a, b) => world.dist3(a, bot.entity.position) - world.dist3(b, bot.entity.position))[0]
    if (!s) break
    const g0 = got()
    if (await walkTo(bot, s, shouldStop)) await require('./gather').pickPlants(bot, /^sugar_cane$/, 'sugar_cane', n - g0, { filter: ownCane, noExplore: true, shouldStop })
    // (what the trench carried off: a stalk's blocks fall into the water beside it and drift to its end, up to 14 off - past the pick's own 4; audit)
    if (!(shouldStop && shouldStop())) await act.collectDrops(bot, { radius: 16, maxMs: 10000, only: e => { try { return e.getDroppedItem().name === 'sugar_cane' } catch { return false } } }).catch(() => 0)
    if (got() <= g0) for (const q of farm().spots) if (world.dist3(q, s) <= NEAR) left.add(key(q)) // (none from this patch: the next)
  }
  return got()
}
// THE SEED: of the cane to hand, what the farm has still to put in the ground - never the build's to spend while there is
// room for it (a spot at the water or that water not looked at yet today, or a bucket for a bed and ground for one). The first nine canes ever brought home
// were nine paper a minute later, with 606 short and not a stalk planted, 2026-12-23. No room: nothing is seed
// (a bucket and ground for a bed are room for a handful only, as in work(): with three wanted and no bed ever dug for them they were kept from the
// paper, and the grown cane fetched by eights for a place in the ground there was not; audit)
function seedKeep (bot, short = (mem.get().orchardPlan || {}).cane || 0) {
  const more = stalksWanted(short) - farm().spots.length + emptySpots(bot).length
  if (more <= 0) return 0
  return emptySpots(bot).length || newSpots(bot).length || !scannedToday(bot) || (more >= PER_RUN && bedNone !== require('./day').dayNo(bot) && require('./farm').canWater(bot)) ? more : 0
}
function seedTried (bot) { const day = require('./day').dayNo(bot); save(f => { f.seedDay = day }) }

// A BED'S PLACE UNDER ONE BLOCK - earth, or a block of our own by the ledgers, open over it and soil under it - is dug free before the
// planting: two of 26 lay under dirt a pickup had laid (the litter's tidy neither works in this zone nor looks 8 under home, and dirt grown to
// grass is off its ledger), more under the ground's own bumps, 2026-12-23. Anything else standing there is left alone
function buried (bot) {
  const left = ourLeftovers()
  return beds().filter(b => bedDry(bot, b) === false).flatMap(bedSides).map(c => ({ x: c.x, y: c.y + 1, z: c.z })).filter(c => {
    const b = world.at(bot, c.x, c.y, c.z); const up = world.at(bot, c.x, c.y + 1, c.z); const soil = world.at(bot, c.x, c.y - 1, c.z)
    return b && up && soil && world.isSolid(b) && (SOIL_RE.test(b.name) || left.has(key(c))) && world.isAirish(up) && SOIL_RE.test(soil.name) && !satOut(bot, c)
  })
}
async function unbury (bot, shouldStop) {
  for (const c of buried(bot)) {
    if (shouldStop && shouldStop()) return
    await reflex.waitClear()
    if (await walkTo(bot, c, shouldStop) && await act.dig(bot, c, { allowZones: OWN, timeoutMs: 12000 })) { log('cane', `dug the block off the bed's place at ${move.fmt(c)}`); continue }
    if (!(shouldStop && shouldStop())) sitOut(bot, c)
  }
}

async function plant (bot, { shouldStop, short = 0 } = {}) {
  await unbury(bot, shouldStop)
  const max = Math.max(stalksWanted(short), farm().spots.length)
  // (forgotten: a spot whose soil or water is gone)
  const f = farm()
  const keep = f.spots.filter(s => { const b = world.at(bot, s.x, s.y, s.z); return !b || caneCellOK(bot, s) })
  if (keep.length !== f.spots.length) { log('cane', `forgot ${f.spots.length - keep.length} cane spot(s) - no soil or water there now`); save(q => { q.spots = keep }) }
  // (wild cane already standing in one of the day's spots is the farm's from here on, nothing put in the ground: the planter
  //  below took it in by "placing" on it - act.place answers done for a cell that holds the block - and counted it planted)
  for (const c of newSpots(bot, { scan: true })) {
    if (farm().spots.length >= max) break
    const b0 = world.at(bot, c.x, c.y, c.z)
    if (b0 && b0.name === 'sugar_cane') save(q => { q.spots.push({ x: c.x, y: c.y, z: c.z }) })
  }
  const todo = emptySpots(bot).concat(newSpots(bot, { scan: true }).slice(0, Math.max(0, max - farm().spots.length))).slice(0, PER_RUN)
  let planted = 0
  for (const c of todo) {
    if (shouldStop && shouldStop()) break
    if (!inv.count(bot, 'sugar_cane')) break
    await reflex.waitClear()
    if (satOut(bot, c) || !caneCellOK(bot, c)) continue
    // (a stalk already there is not planted again, nor counted: a task that put nothing in the ground succeeded on every pass)
    { const b0 = world.at(bot, c.x, c.y, c.z); if (b0 && b0.name === 'sugar_cane') continue }
    const there = await walkTo(bot, c, shouldStop)
    if (!there || !await act.place(bot, c, 'sugar_cane', { faceHint: [[0, -1, 0]], allowZones: OWN })) {
      if (shouldStop && shouldStop()) break
      // (no walk to it: nor to the ones beside it - the same walk again for each)
      const out = there ? [c] : [c].concat(emptySpots(bot), newSpots(bot)).filter(q => world.dist3(q, c) <= NEAR)
      for (const q of out) sitOut(bot, q)
      log('cane', `the spot at ${move.fmt(c)} could not be ${there ? 'planted' : 'walked to'} - left till tomorrow`); continue
    }
    await new Promise(r => setTimeout(r, 300))
    const now = world.at(bot, c.x, c.y, c.z)
    if (now && now.name === 'sugar_cane') {
      planted++
      if (!farm().spots.some(s => key(s) === key(c))) save(q => { q.spots.push({ x: c.x, y: c.y, z: c.z }) })
    }
  }
  if (planted) log('cane', `planted ${planted} sugar cane at the water by home (${farm().spots.length} of ${max} stalks)`)
  return planted
}
function info () { return { spots: farm().spots.length, beds: beds().length, max: CANE_MAX } }
module.exports = { work, cut, plant, workBed, seedTried, seedKeep, ripe, ownCane, applyZones, findBed, info, byBuild, handNear, PER_RUN }
