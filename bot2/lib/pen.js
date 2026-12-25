'use strict'
// THE SHEEP PEN: wool that grows back. Every wool was a kill until 2026-09-29 - one wool, the sheep gone - and the flocks
// round home were empty while the castle still wanted ~480. A player fences a few sheep in by the base, leads more in
// with wheat, breeds them, and shears them where they stand; the wool grows back when they eat the grass.
//   the site: a 5x5 paddock (7x7 with its fence ring) of grass 12-30 blocks from home, one level, open sky, clear of the
//             build's ground (+10), every protected zone, the door apron and the mine; the gate on the side facing home.
//             Registered as the 'pen' zone: nothing digs or places there, and walks go round it (a gate opened on the way
//             lets the flock out)
//   stock:    under STOCK_MIN sheep inside, wild ones are led in with wheat in hand (vanilla: a sheep follows a player
//             holding wheat within ~10 blocks), in short legs they keep up with
//   breed:    two adults inside and wheat - each fed once; a sheep fed stays out of love for 5 minutes (vanilla's own
//             rule, by entity id - not a timer on the bot), up to CAP
//   shear:    food.woolFor comes here first when a woolly sheep is inside
// Counted only from close by (SEE): farther off the server may not send the penned sheep, and an unseen pen is not an
// empty one - the last count seen is kept in memory (pen.seen).
const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const craft = () => require('./craft')
const base = () => require('./base')
const food = () => require('./food')
const boat = () => require('./boat')

const HALF = 2 // the paddock: centre +-2 (5x5); the ring one further out
const SITE_MIN = 12
const SITE_MAX = 30
// (then further out, only when the near ring has none: round home the only ground near level was the castle's own apron,
//  inside its margin - 22 centres - and the rest 5-20 high across the 7x7, 2026-09-29. A pen 60 off is a walk on the wool
//  trips, not a loss)
const SITE_FAR = 64
const BUILD_MARGIN = 10 // (past the build's own ring: underBuild's +8, the site region's +6)
// THE GROUNDWORK'S BUDGET: a player levels the handiest patch - blocks dug off the mounds and dirt put in the dips, two
// high at most (ground.prepare clears two over the floor and fills a hole two deep). "Six columns a block off, none two"
// found no site in the hills round home: 269 centres "not level" of 600, 2026-09-29
const LEVEL_MAX = 2
// (48: round home the 7x7s within two of level took 25-48 blocks - 21 of them - and every other centre was 5-20 high
//  from its lowest column to its highest, or trees; at 24, no site at all, 2026-09-29. A few minutes of spade work)
const LEVEL_BUDGET = 48 // blocks moved, the ring's columns with the paddock's
const STOCK_MIN = 2
const CAP = 8
const LOVE_MS = 5 * 60000 // vanilla: a sheep bred (or fed into love) takes no more wheat for 6000 ticks
const SEE = 40
// (a flock remembered farther from home than this is not led home. 96 at first: the flocks round home were killed for wool
//  before there were shears, and the nearest left were 238-277 out - the pen stood empty. Two led home once, then bred, is
//  the one long walk a player makes; it starts only with the daylight for it: leadTicks)
const leadTicks = d => Math.round(d * 30) + 1200 // (a sheep's pace with the waits, ~1.5s a block, and the walk out)
// (the reach is the lead a whole working day holds - leadTicks within the daylight, ~360 blocks - never a fixed 320: the
//  flock is walked home only with the day left for it, wildKnown's own test, so the farthest one a morning can bring is
//  the bound; operator 2026-10-07)
const DAY_TICKS = 12000
const LURE_REACH = Math.floor((DAY_TICKS - 1200) / 30)
const FENCE_RE = /_fence$/
const GATE_RE = /_fence_gate$/

// THE KINDS PENNED, one definition of a pen for both. SHEEP: wool, shorn where they stand. COW: leather for the books, ~200 of
// them short with 16 cows known round home and none of them coming back once killed, 2026-12-22 - so a herd is kept and only
// what it grows over that is taken. (keep: the breeders; cap: a paddock of 25 cells takes 24, one a cell; a calf is 20 minutes growing, and it is the calves growing that fill the paddock:
// 200 leather in ~11.5h with 6 kept, ~9h with 8, for the same ~420 wheat - a visit feeds the kept ones only, the spare is gone before, 2026-12-23;
// then 8 of 16: eight and their two feedings' calves filled the paddock, and every third visit fell out till the calves had grown. The cap holds the breeders
// and three feedings' calves nearly: by these rules, a visit every ~12 min, the 155 still wanted take ~11h with 8 of 16, ~8h with 12 of 24 (full again), ~6h with 10 of 24 (~7h if the farm brings 0.6 wheat a minute);
// lead: wild ones are led in up to here, the rest of the breeders are its own calves - a lead is minutes and most come to nothing; audit;
// feedEvery: a visit's worth, not every five minutes of love; least: below it the wild cows by home are the shorter way)
const SHEEP = { name: 'sheep', many: 'sheep', re: /^sheep$/, key: 'pen', zone: 'pen', gives: 'wool', failDay: 'leadFailDay', cap: CAP, least: 1, feedEvery: 0 }
const COW = { name: 'cow', many: 'cows', re: /^cow$/, key: 'cowPen', zone: 'cowpen', gives: 'leather', failDay: 'cowLeadFailDay', cap: 24, least: 24, feedEvery: 8 * 60000, keep: 10, lead: 6 }

function makePen (K) {
function pen () { return mem.get()[K.key] || null }
function centreOf (p) { return { x: (p.box.x1 + p.box.x2) / 2, y: p.box.y, z: (p.box.z1 + p.box.z2) / 2 } }
function outline (p) { return { x1: p.box.x1 - 1, x2: p.box.x2 + 1, z1: p.box.z1 - 1, z2: p.box.z2 + 1, y1: p.box.y - 1, y2: p.box.y + 3 } }
function setZone () { const p = pen(); move.setZone(K.zone, p ? outline(p) : null) }
// The ring's cells at the paddock's level, the gate's among them.
function ringCells (p) {
  const out = []; const b = p.box
  for (let x = b.x1 - 1; x <= b.x2 + 1; x++) for (let z = b.z1 - 1; z <= b.z2 + 1; z++) {
    if (x >= b.x1 && x <= b.x2 && z >= b.z1 && z <= b.z2) continue
    out.push({ x, y: b.y, z })
  }
  return out
}
const isGate = (p, c) => c.x === p.gate.x && c.z === p.gate.z
// Inside the paddock (an entity's position: its feet in one of the 25 cells)
// (TO THE MIDDLE OF THE FENCE, not to its cell: a fence is a post's width in the middle of its cell, and a calf against it stands with its
//  own middle in that cell. Read as outside it was not counted - 11 in the pen, eight fed, 16 at the next visit - and was put down as a wild
//  cow beside the pen, 2026-12-23; audit)
function inPen (pos, p = pen()) {
  if (!p || !pos) return false
  const b = p.box
  return pos.x >= b.x1 - 0.5 && pos.x < b.x2 + 1.5 && pos.z >= b.z1 - 0.5 && pos.z < b.z2 + 1.5 && pos.y >= b.y - 1 && pos.y < b.y + 2
}
function outerStep (p) { return { x: p.gate.x + p.dir.x, y: p.box.y, z: p.gate.z + p.dir.z } }
function innerStep (p) { return { x: p.gate.x - p.dir.x, y: p.box.y, z: p.gate.z - p.dir.z } }

// ---- the site ------------------------------------------------------------------------------------
// The paddock centred on (cx,cz), or null. Pure over the world: every block read through world.at.
// (why a centre was refused, tallied by chooseSite for its "no site" line: the first live try found none and said nothing
//  of why, 2026-09-29)
const siteWhy = {}
const no = w => { siteWhy[w] = (siteWhy[w] || 0) + 1; return null }
function siteAt (bot, cx, cz, home) {
  const cols = []
  for (let dx = -HALF - 1; dx <= HALF + 1; dx++) for (let dz = -HALF - 1; dz <= HALF + 1; dz++) {
    const x = cx + dx; const z = cz + dz
    const gy = world.groundY(bot, x, z, home.y + 12)
    if (gy == null) return no('unloaded')
    const g = world.at(bot, x, gy, z)
    // (natural solid ground - water's surface is no ground, nor sand that falls from under a fence)
    if (!g || !world.isSolid(g) || !world.NATURAL_RE.test(g.name) || world.FALLING_RE.test(g.name) || world.LEAF_RE.test(g.name)) return no('ground not natural solid')
    // (feet and head clear: air, or a tuft or flower the groundwork takes - never a bush, a boulder, a trunk)
    for (let dy = 1; dy <= 2; dy++) { const b = world.at(bot, x, gy + dy, z); if (!b || !(world.isAirish(b) || act.PLANT_RE.test(b.name))) return no('something standing on it') }
    cols.push({ x, z, gy, g, inner: Math.abs(dx) <= HALF && Math.abs(dz) <= HALF })
  }
  // one level: the cheapest to level to (blocks dug and filled), none more than LEVEL_MAX off it, within the budget
  const cost = l => cols.reduce((a, c) => a + Math.abs(c.gy - l), 0)
  const levels = [...new Set(cols.map(c => c.gy))].filter(l => cols.every(c => Math.abs(c.gy - l) <= LEVEL_MAX))
  if (!levels.length) { const ys = cols.map(c => c.gy); return no(`not level (${Math.max(...ys) - Math.min(...ys)} high between the lowest and the highest)`) }
  const level = levels.sort((a, b) => cost(a) - cost(b))[0]
  const work = cost(level)
  if (work > LEVEL_BUDGET) return no(`not level (${work > 48 ? 'over 48' : work > 32 ? '33-48' : '25-32'} blocks of groundwork)`)
  // grass inside: a sheep grows its wool back by eating it
  if (cols.filter(c => c.inner && c.g.name === 'grass_block').length < 15) return no('too little grass')
  const y = level + 1
  if (Math.abs(y - home.y) > 6) return no('not at home height')
  for (const [dx, dz] of [[0, 0], [-HALF, -HALF], [HALF, -HALF], [-HALF, HALF], [HALF, HALF]]) if (!world.openSky(bot, { x: cx + dx, y, z: cz + dz })) return no('no open sky')
  if (world.lavaNear(bot, { x: cx, y: level, z: cz }, 5) || world.waterNear(bot, { x: cx, y: level, z: cz }, 4, -1, 1)) return no('water or lava near')
  // clear of every zone, the door apron, the mine's way (utilitySpotOK), the safehouse, the build's ground
  let job = null; try { job = require('./build').getJob() } catch {}
  const jb = job && job.box
  const hb = mem.get().hut && mem.get().hut.box
  const near = (b, pad, x, z) => !!b && x >= b.x1 - pad && x <= b.x2 + pad && z >= b.z1 - pad && z <= b.z2 + pad
  for (const c of cols) {
    const p = { x: c.x, y, z: c.z }
    if (move.inZone(p, 1, [K.zone]) || !move.utilitySpotOK(p, { except: [K.zone] }) || near(jb, BUILD_MARGIN, c.x, c.z) || near(hb, 3, c.x, c.z)) return no(near(jb, BUILD_MARGIN, c.x, c.z) ? 'the build' : 'a zone, the hut or its apron')
  }
  // the gate on the side facing home, and ground to stand on in front of it
  const hx = home.x - cx; const hz = home.z - cz
  const dir = Math.abs(hx) >= Math.abs(hz) ? { x: Math.sign(hx) || 1, z: 0 } : { x: 0, z: Math.sign(hz) || 1 }
  const gate = { x: cx + dir.x * (HALF + 1), y, z: cz + dir.z * (HALF + 1) }
  const out = { x: gate.x + dir.x, y, z: gate.z + dir.z }
  const og = world.groundY(bot, out.x, out.z, home.y + 12)
  if (og == null || Math.abs(og + 1 - y) > 1 || !world.isSolid(world.at(bot, out.x, og, out.z)) || move.inZone({ x: out.x, y: og + 1, z: out.z }, 0, [K.zone])) return no('no ground before the gate')
  return { box: { x1: cx - HALF, z1: cz - HALF, x2: cx + HALF, z2: cz + HALF, y }, gate, dir, work }
}

// The nearest paddock in the ring round home (12..30 out), or null. A step of 2 between centres; the scan yields between
// candidates (body first).
async function chooseSite (bot) {
  for (const k of Object.keys(siteWhy)) delete siteWhy[k]
  return (await siteIn(bot, SITE_MIN, SITE_MAX, 2)) || siteIn(bot, SITE_MAX, SITE_FAR, 3)
}
async function siteIn (bot, rMin, rMax, stepXZ) {
  const home = mem.get().home
  if (!home) return null
  const cands = []
  for (let dx = -rMax; dx <= rMax; dx += stepXZ) for (let dz = -rMax; dz <= rMax; dz += stepXZ) {
    const d = Math.hypot(dx, dz)
    if (d >= rMin && d <= rMax) cands.push({ x: home.x + dx, z: home.z + dz, d })
  }
  cands.sort((a, b) => a.d - b.d)
  // (the handiest: the least groundwork, a block of it worth two blocks of walk - not the first that passes)
  let best = null
  for (let i = 0; i < cands.length; i++) {
    if (i % 8 === 0) await new Promise(r => setImmediate(r))
    const s = siteAt(bot, cands[i].x, cands[i].z, home)
    if (s && (!best || s.work * 2 + cands[i].d < best.score)) best = { s, score: s.work * 2 + cands[i].d }
  }
  if (best) { const { work, ...site } = best.s; log('pen', `${K.name} pen site at ${site.box.x1},${site.box.z1} - ${work} blocks of groundwork`); return site }
  return null
}

// Ring cells with no fence (or gate) standing - only where the chunk is loaded: an unread cell is unknown, never missing.
function missing (bot, p = pen()) {
  if (!p) return []
  return ringCells(p).filter(c => { const b = world.at(bot, c.x, c.y, c.z); return b && !(isGate(p, c) ? GATE_RE : FENCE_RE).test(b.name) })
}

// A STEP OVER THE FENCE: a block of mine standing in the paddock - a walk's stepping stone - lifts a sheep a block, and from there the fence is half a one: the flock led in was out again within the hour, day after day,
//  over one cobblestone in the corner, 2026-12-25. By the ledger only: a trough or a bale somebody sets in here is theirs
// (in the paddock itself, by its cell: the tidy leaves what lies here to this task - it may not dig in a pen, and walked to one for nothing every day)
function paddock (c, p = pen()) { return !!p && c.x >= p.box.x1 && c.x <= p.box.x2 && c.z >= p.box.z1 && c.z <= p.box.z2 && c.y >= p.box.y && c.y <= p.box.y + 1 }
function steps (bot, p = pen()) {
  const out = []; if (!p) return out
  for (let x = p.box.x1; x <= p.box.x2; x++) for (let z = p.box.z1; z <= p.box.z2; z++) for (const y of [p.box.y, p.box.y + 1]) { const c = { x, y, z }; if (world.isSolid(world.at(bot, x, y, z)) && require('./litter').has(c)) out.push(c) }
  return out
}
// THE FLOOR IS PART OF THE PEN: a hole in it by the back fence, three deep, with a tunnel from its foot out to the slope - the fence whole, the gate shut, and every sheep led in was gone by the next look, 2026-12-25.
//  The ground cells of the paddock that hold nothing up, by the groundwork's own rule (a fill it may place, no lava, nothing crafted in it)
const floorArea = p => ({ x1: p.box.x1, z1: p.box.z1, x2: p.box.x2, z2: p.box.z2, groundY: p.box.y - 1, height: 0, allowZones: [K.zone] })
function holes (bot, p = pen()) { return p ? require('./ground').work(bot, floorArea(p)).filter(j => j.kind === 'fill') : [] }
let floorNot = null // (the day a hole would not close: asked again tomorrow, as clearNot)
async function floor (bot, { shouldStop } = {}) {
  const p = pen(); setZone(); const l = holes(bot, p); if (!l.length) return true
  const today = require('./day').dayNo(bot); const stop = () => !!(shouldStop && shouldStop())
  const earth = () => inv.items(bot).find(i => /^(dirt|coarse_dirt)$/.test(i.name))
  await require('./ground').dirtInHand(bot, l, shouldStop) // (before the walk in: the chests are out through the shut gate)
  if (stop()) return false
  if (!earth()) { floorNot = today; log('pen', `no dirt for ${l.length} hole${l.length > 1 ? 's' : ''} in the ${K.name} pen's floor`); return false }
  if (!await enter(bot)) { if (!stop()) floorNot = today; await leave(bot); log('pen', `could not get into the ${K.name} pen for its floor`); return false }
  let n = 0; let cut = false
  for (const c of l) {
    if (stop()) { cut = true; break }
    await reflex.waitClear()
    // (the hole itself only: what runs under the pen is no gap in it. From where I stand in here, no walk of the placer's own out by the gate)
    if (!act.reach(bot, new Vec3(c.x, c.y, c.z), 4)) await move.goTo(bot, new goals.GoalNear(c.x, c.y + 1, c.z, 2), { timeoutMs: 8000, dig: false, place: false, allowZones: [K.zone], label: 'to a hole in the pen' })
    const it = earth(); if (!it) break
    if (await act.place(bot, c, it.name, { allowZones: [K.zone], sneak: false, noWalk: true }).catch(() => false)) n++ // (the placer notes nothing for the tidy: the pen's ground, none of mine to take away)
  }
  await leave(bot); if (n < l.length && !cut) floorNot = today
  log('pen', `closed ${n} of ${l.length} holes in the ${K.name} pen's floor (${l.map(c => move.fmt(c)).join(' ')})`)
  return n === l.length
}
let clearNot = null // (the day one of them would not come out: asked again tomorrow - work() names this before the lead, the shearing and the feeding, and none of them came to its turn)
async function clear (bot, { shouldStop } = {}) {
  const p = pen(); setZone(); const l = steps(bot, p).sort((a, b) => b.y - a.y); if (!l.length) return true
  const today = require('./day').dayNo(bot)
  if (!await enter(bot)) { clearNot = today; await leave(bot); log('pen', 'could not get into the pen'); return false }
  let n = 0; let cut = false
  for (const c of l) {
    if (shouldStop && shouldStop()) { cut = true; break }
    await reflex.waitClear()
    if (!act.reach(bot, new Vec3(c.x, c.y, c.z), 4.3)) await move.goTo(bot, new goals.GoalNear(c.x, c.y, c.z, 2), { timeoutMs: 8000, dig: false, place: false, allowZones: [K.zone], label: 'to a block in the pen' })
    if (await act.dig(bot, new Vec3(c.x, c.y, c.z), { noWalk: true, timeoutMs: 8000, allowZones: [K.zone] }).catch(() => false)) n++
  }
  await leave(bot); if (n < l.length && !cut) clearNot = today
  log('pen', `took ${n} of ${l.length} blocks of mine out of the ${K.name} pen - a step over its fence (${l.map(c => move.fmt(c)).join(' ')})`)
  return n === l.length
}

// ---- the flock -----------------------------------------------------------------------------------
function sheepIn (bot, p = pen()) {
  if (!p || !bot.entity || world.dist2(bot.entity.position, centreOf(p)) > SEE) return null
  return Object.values(bot.entities).filter(e => e && e.name === K.name && e.position && inPen(e.position, p))
}
// (where each one counted stands, for the log: the few, and the ones on the threshold by name)
const whereAll = (list, p) => list.length ? '; at ' + list.slice(0, 4).map(e => `${spot(e.position)}${Math.floor(e.position.x) === p.gate.x && Math.floor(e.position.z) === p.gate.z ? ' IN THE GATEWAY' : ''}`).join(' ') : ''
// The flock as last seen (the live count when close; memory otherwise): { n, woolly, adults, at } or null
function observe (bot) {
  const p = pen(); const list = sheepIn(bot, p)
  if (!list) return p ? p.seen || null : null
  const seen = { n: list.length, woolly: woolly(bot, list).length, adults: list.filter(e => !food().isBaby(bot, e)).length, at: Date.now() }
  const was = p.seen || {}
  // (EVERY CHANGE OF THE COUNT, and from how far it was counted: a sheep not told to me yet, or no more, reads as one that got out. With no "got out" line before it, it went while I was away or never went at all)
  if (was.n != null && was.n !== seen.n) log('pen', `${was.n} ${K.many} in the pen, now ${seen.n} - counted from ${world.dist2(bot.entity.position, centreOf(p)).toFixed(0)}b off; it last changed ${was.at ? Math.round((Date.now() - was.at) / 1000) + 's ago' : 'at no known time'}${whereAll(list, p)}`)
  if (was.n !== seen.n || was.woolly !== seen.woolly || was.adults !== seen.adults) mem.update(m => { if (m[K.key]) m[K.key].seen = seen })
  return seen
}

// LOVE: the entity ids fed and when. Vanilla's own rule - a sheep fed wheat is in love, bred or not, and takes none again
// for 5 minutes; fed then, it keeps the wheat and nothing happens. Kept here, not in memory: an id is only good while
// the entity is loaded, and a restart sees new ids.
const fedAt = new Map()
function inLove (id, now = Date.now()) { const t = fedAt.get(id); return t != null && now - t < LOVE_MS }
function noteFed (id, now = Date.now()) { fedAt.set(id, now); for (const [k, t] of fedAt) if (now - t >= LOVE_MS) fedAt.delete(k) }
function breedable (bot, list) { return (list || []).filter(e => !food().isBaby(bot, e) && !inLove(e.id)) }

// A FLOCK THE PEN MAY LEAD FROM - ONE rule for the trigger (wildKnown) and the lead (stock): never inside the build, never
// someone else's (foreign.js; anti-grief), and on the open ground by the sighting's own reading (food.surfaceSpot), never by
// its height against home's. The lead kept the old "above home's ground less 12" while the trigger had none: every flock
// round the hilltop home grazes at y71-101 under its y119 - "0 sheep in the pen - leading more in" chosen and "no sheep in
// sight or remembered near home" refused, seven times in an hour, while the wool trips walked 240 blocks to the same
// flocks to shear them bare, red_carpet waiting on wool, 2026-11-15 17:46-18:40 (food.js dropped the height rule at 07:21)
function inBuild (p) { const z = move.inZone(p, 0); return !!z && /^buil[dt]$/.test(z.label) }
// THE LEAD'S WAY HOME ON LAND: the lead walks the straight line to the gate in 6-block legs, sheep at its heels - no boat
// (it would lose them). A crossing on that line - boat.OPEN_WATER of water in a run, the walker's own "a crossing, not a
// puddle" - is a lake to swim with a flock trailing off past 14 blocks, where a drowned killed the wading bot at 18:14 (the
// wool trip crosses to these flocks by boat, 17:25 and 18:43, 2026-11-15; audit F86-1). Read on the loaded columns (an
// unloaded one is no water seen); a flock found across one is marked on its sightings (lake), so the trigger and the lead
// both pass it by from then on
// (read from the LOWER end: scanLine reads each column's ground down 64 from its start's height + 12 - from the hilltop pen
//  at y120 a lake at y62 is out of reach, unseen; from the low end the hill's columns read as ground at once)
function lakeOnLine (bot, from, to) {
  let run = 0
  const ya = from.y != null ? from.y : to.y; const yb = to.y != null ? to.y : from.y
  const [lo, hi] = ya <= yb ? [{ x: from.x, y: ya, z: from.z }, to] : [{ x: to.x, y: yb, z: to.z }, from]
  for (const k of boat().scanLine(bot, lo, hi, Infinity)) { if (k !== 'w') { run = 0; continue } if (++run >= boat().OPEN_WATER) return true }
  return false
}
// (THE LEGS' OWN READ: the line's two reads - from home before the walk, from the flock on arrival - each see only their
//  loaded half; a lake in the middle of a 250b line is ~120b from both, unseen by either ('?' is no water). Before each leg,
//  from where the lead stands now, the next two legs and a crossing's length: never a leg into one; audit F86-2)
function lakeAhead (bot, out) {
  let run = 0
  for (const k of boat().scanLine(bot, bot.entity.position, out, 12 + boat().OPEN_WATER)) { if (k !== 'w') { run = 0; continue } if (++run >= boat().OPEN_WATER) return true }
  return false
}
// ROUND THE BUILD, NEVER THROUGH IT (move.wayRound): the straight line from the herds west of the castle to the gate east of it
// led up its steps and through its doors, and the cows stood at the shut door - lost at y124 and at y123 inside it, 2026-12-23
// 01:22 and 01:53. Its points, its length and its water are asked of the same way.
function leadWay (from, out) { let j = null; try { j = require('./build').getJob() } catch {} return move.wayRound(from, out, j && j.box) }
function leadLen (from, out) { let l = 0; let p = from; for (const q of leadWay(from, out)) { l += world.dist2(p, q); p = q } return l }
// the point `len` blocks along the way's points from `from` (a body's position; the points are cells): pure
function alongWay (from, way, len) {
  let p = from
  for (const c of way) { const q = { x: c.x + 0.5, z: c.z + 0.5 }; const d = world.dist2(p, q); if (d > len) return { x: Math.floor(p.x + (q.x - p.x) * len / d), z: Math.floor(p.z + (q.z - p.z) * len / d) }; len -= d; p = q }
  return way[way.length - 1]
}
function lakeOnWay (bot, from, out) { let p = from; for (const q of leadWay(from, out)) { if (lakeOnLine(bot, p, q)) return true; p = q } return false }
function markLake (at) { mem.update(m => { for (const q of ((m.mobs || {})[K.name] || [])) if (world.dist2(q, at) < 32) q.lake = true }) }
function leadSpot (q) { return !q.lake && !inBuild(q) && food().surfaceSpot(q) && !move.inForeign(q) }
// Sheep out in the open: in sight, or a flock remembered near home.
function wildKnown (bot, reach = LURE_REACH) {
  if (food().animals(bot, K.re, 48).length) return true
  const home = mem.get().home || bot.entity.position
  // (a remembered flock only with the daylight to lead it home - a condition, not a failure: without it the task ran and
  //  refused, "did not succeed" every pass; audit rule)
  const p = pen()
  if (mem.get()[K.failDay] === require('./day').dayNo(bot)) return false
  return ((mem.get().mobs || {})[K.name] || []).some(q => world.dist2(q, home) < reach && leadSpot(q) && (!p || world.ticksUntilNight(bot) >= leadTicks(leadLen(q, outerStep(p)))))
}

// ---- what the pen wants now ----------------------------------------------------------------------
// ONE rule for the director's trigger and the task: { kind, why } or null.
//   woolWanted: wool the build still needs; wheat: wheat to spare for the pen (pack + bank, bread's share kept back)
function work (bot, { wanted = 0, wheat = 0 } = {}) {
  const p = pen()
  // (and only with a flock within the wool reach to lead into it - the morning went on a pen's fence wood 120 blocks out
  //  with the nearest sheep ~190 off, 2026-10-03)
  if (!p) return wanted >= K.least && wheat >= STOCK_MIN && wildKnown(bot, food().WOOL_REACH) ? { kind: 'build', why: `${wanted} ${K.gives} wanted and no ${K.name} pen - building one by home` } : null
  const gap = missing(bot, p)
  // (an unfinished, empty pen is finished only on the same terms as one is begun: begun before the flock condition, the
  //  hub's pen drove fence-wood trips with no sheep to put in it; audit 2026-10-03)
  if (gap.length) return (wanted > 0 && wildKnown(bot, food().WOOL_REACH)) || (observe(bot) || { n: 0 }).n > 0 ? { kind: 'build', why: `the ${K.name} pen's fence has ${gap.length} gap${gap.length > 1 ? 's' : ''}` } : null
  // an open gate, whoever opened it: shut before the flock walks out (audit)
  if (gateOpen(bot, p) && !inPen(bot.entity.position, p)) return { kind: 'gate', why: `the ${K.name} pen gate stands open` }
  { const l = clearNot === require('./day').dayNo(bot) ? [] : steps(bot, p); if (l.length) return { kind: 'clear', why: `${l.length} block${l.length > 1 ? 's' : ''} of mine in the ${K.name} pen - a step over its fence` } }
  // (one that would not close is let be for the day, and nothing is led in over it: the next lead went out by it as the last)
  const l = holes(bot, p); const leaks = l.length > 0
  if (leaks && floorNot !== require('./day').dayNo(bot)) return { kind: 'floor', why: `${l.length} hole${l.length > 1 ? 's' : ''} in the ${K.name} pen's floor - the way out under its fence` }
  const seen = observe(bot) || { n: 0 }
  if (!leaks && seen.n < STOCK_MIN && wheat >= 1 && (K === SHEEP || wanted > 0) && wildKnown(bot)) return { kind: 'stock', why: `${seen.n} ${K.many} in the pen - leading more in with wheat` }
  // THE PEN SHORN BY ITS OWN TASK: woolFor's pen-first call is reached only through the wool trip, and a trip that found no
  // wild sheep is put off for the day - the pen's regrown wool would wait for tomorrow (audit). Out of sight, its last
  // count and the regrowth: a shorn sheep grows it back grazing, most within a few minutes
  if (K === SHEEP && wanted > 0 && (inv.has(bot, 'shears') || base().bankCount('shears') > 0) && woolReady(bot, p) && visitFits(bot, p)) return { kind: 'shear', why: 'the penned sheep have wool - shearing' }
  const list = sheepIn(bot, p)
  const b = list ? breedable(bot, list).length : 0
  if (list && b >= 2 && list.length - over(bot, p) < K.cap && wheat >= 2 && (wanted > 0 || list.length < 4) && fedLongAgo(p) && visitFits(bot, p)) return { kind: 'breed', why: `${b} ${K.many} in the pen ready to breed (${list.length} of ${K.cap})` }
  // (the cattle's pen out of sight of home: by its last count and its last feeding, or it is never bred from there)
  // (and with the day left for it: begun at tod 11100, the evening called the bot off at the gate with the wheat in its hand, 2026-12-23)
  if (K === COW && !list && wanted > 0 && visitFits(bot, p) && seen.adults >= 2 && seen.n - over(bot, p) < K.cap && wheat >= 2 && fedLongAgo(p)) return { kind: 'breed', why: `${seen.adults} grown cows in the pen when last seen, not fed since (${seen.n} of ${K.cap})` }
  // THE CATTLE'S YIELD: the grown ones over the breeding herd, a couple at least a visit (after the feeding, which takes the spare on its own visit)
  // (when a feeding is due and cannot be: else the feeding visit takes them, minutes later and without a walk of their own; audit)
  // (and with the day left for the walk: a feeding too late to begin left this one to set out in its place; audit)
  if (K === COW && wanted > 0 && fedLongAgo(p) && visitFits(bot, p) && grown(bot, p) - K.keep >= Math.min(2, wanted)) return { kind: 'cull', why: `${grown(bot, p)} grown cows in the pen, ${K.keep} kept to breed - ${wanted} leather wanted` }
  // (a herd below its breeders grows faster by a lead than by its calves - after the breeding: a lead waits its day, the feeding does not)
  if (!leaks && K === COW && wanted > 0 && seen.n < K.lead && wheat >= 1 && wildKnown(bot)) return { kind: 'stock', why: `${seen.n} cows in the pen, ${K.lead} wanted to breed - leading more in with wheat` }
  return null
}

// ---- the gate ------------------------------------------------------------------------------------
// The gate's state as the world has it (null: not loaded or not a gate)
function gateOpen (bot, p = pen()) {
  const b = p && world.at(bot, p.gate.x, p.gate.y, p.gate.z)
  if (!b || !GATE_RE.test(b.name)) return null
  try { return String(b.getProperties().open) === 'true' } catch { return null }
}
async function setGate (bot, open) {
  const p = pen()
  const ok = b => GATE_RE.test(b.name) && (() => { try { return String(b.getProperties().open) === String(open) } catch { return false } })()
  return act.useOn(bot, p.gate, null, { accept: ok, timeoutMs: 8000 })
}
// (the column, not the block: a step a block off the paddock's level is still the step)
// (from afar - the pen may stand 30-64 out, home the far side of it - the long walk's legs first, then the step: a 20s walk
//  from 100 blocks off failed every time; audit 2026-09-29)
const walk = async (bot, c, label, timeoutMs = 20000, shouldStop) => {
  if (world.dist2(bot.entity.position, c) > 24) await move.travel(bot, { x: c.x, y: c.y, z: c.z }, { range: 3, label, maxMs: 180000, shouldStop }).catch(() => null)
  return move.goTo(bot, new goals.GoalXZ(c.x, c.z), { timeoutMs, stuckMs: 6000, dig: false, place: false, allowZones: [K.zone], label, shouldStop })
}
// In through the gate, shut behind us. False (and the gate shut) when the way in failed.
async function enter (bot) {
  const p = pen()
  // (in the gateway is not in: the gate behind me is still to be shut)
  { const f = bot.entity.position.floored(); if (inPen(bot.entity.position, p) && !(f.x === p.gate.x && f.z === p.gate.z)) return true }
  if (bot.heldItem && bot.heldItem.name === 'wheat') await bot.unequip('hand').catch(() => {}) // (the flock crowds a gate opened with wheat in sight)
  if (!(await walk(bot, outerStep(p), 'to the pen gate')).ok) return false
  if (!await setGate(bot, true)) return false
  const r = await walk(bot, innerStep(p), 'into the pen', 8000)
  await setGate(bot, false)
  return r.ok
}
// Out through the gate, shut behind us. Wheat out of the hand first: the flock follows it.
async function leave (bot) {
  const p = pen()
  if (bot.heldItem && bot.heldItem.name === 'wheat') await bot.unequip('hand').catch(() => {})
  // (outside already - a lead that failed before the bot was in, a stop on the way: the gate it opened is shut all the
  //  same; left open, the flock walked out after it; audit)
  if (!inPen(bot.entity.position, p)) { if (gateOpen(bot, p)) await shutGate(bot); return true }
  await walk(bot, innerStep(p), 'to the pen gate', 10000)
  await setGate(bot, true)
  const r = await walk(bot, outerStep(p), 'out of the pen', 8000)
  await setGate(bot, false)
  return r.ok
}
// Shut an open gate from whichever side we are on - whoever opened it: our own walk (the planner opens fence gates and
// never shuts them), a failed lead, a player. One rule, work()'s first rung (audit)
async function shutGate (bot) {
  const p = pen()
  if (!gateOpen(bot, p)) return true
  if (!act.reach(bot, new Vec3(p.gate.x, p.gate.y, p.gate.z), 4.3)) await walk(bot, inPen(bot.entity.position, p) ? innerStep(p) : outerStep(p), 'to the open pen gate', 20000)
  const ok = await setGate(bot, false)
  if (ok) log('pen', 'shut the pen gate')
  return ok
}
async function haveWheat (bot, n) {
  if (inv.count(bot, 'wheat') < n) await base().withdraw(bot, 'wheat', Math.max(n, Math.min(16, n + 4)) - inv.count(bot, 'wheat')).catch(() => 0)
  return inv.count(bot, 'wheat') >= n
}
async function wheatInHand (bot, n) {
  if (!await haveWheat(bot, n)) return false
  const w = inv.items(bot).find(i => i.name === 'wheat')
  if (!w) return false
  try { await bot.equip(w, 'hand'); return true } catch { return false }
}

// ---- build ---------------------------------------------------------------------------------------
async function build (bot, { shouldStop } = {}) {
  let p = pen()
  if (!p) {
    const s = await chooseSite(bot)
    if (!s) { log('pen', `no site for a ${K.name} pen ${SITE_MIN}-${SITE_FAR} blocks from home - ${Object.entries(siteWhy).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} x${v}`).join(', ')}`); return false }
    s.wood = craft().preferredWood(bot, 44)
    mem.set(K.key, s); p = s
    log('pen', `a ${K.name} pen at ${move.fmt(centreOf(p))}, the gate at ${move.fmt(p.gate)} (${p.wood} fence)`)
  }
  setZone()
  const gap = missing(bot, p)
  if (!gap.length) return true
  const fence = `${p.wood}_fence`; const gateItem = `${p.wood}_fence_gate`
  const fences = gap.filter(c => !isGate(p, c)).length
  const gateGap = gap.some(c => isGate(p, c))
  // (any wood's fence already in the pack does: a fence is a fence)
  const held = () => inv.items(bot).filter(i => FENCE_RE.test(i.name)).reduce((a, i) => a + i.count, 0)
  if (held() < fences && !await craft().ensure(bot, fence, inv.count(bot, fence) + fences - held(), { shouldStop }).catch(() => false)) { log('pen', `no ${fence} for the ${fences} gaps`); return false }
  if (gateGap && !inv.items(bot).some(i => GATE_RE.test(i.name)) && !await craft().ensure(bot, gateItem, 1, { shouldStop }).catch(() => false)) { log('pen', `no ${gateItem}`); return false }
  if (shouldStop && shouldStop()) return false
  // (A REPAIR FROM INSIDE: the gate stands and a post has no ground under it, or none outside it. In by the gate as every
  //  visit goes - the reach walk's own way through a shut gate stood in front of it for its 20s, the last post never set, 2026-12-23)
  const inside = c => !world.isSolid(world.at(bot, c.x, c.y - 1, c.z)) || ![0, 1, -1].some(d => world.standable(bot, c.x + (c.x < p.box.x1 ? -1 : c.x > p.box.x2 ? 1 : 0), c.y + d, c.z + (c.z < p.box.z1 ? -1 : c.z > p.box.z2 ? 1 : 0)))
  const o = outline(p); const ground = require('./ground')
  const area = { x1: o.x1, z1: o.z1, x2: o.x2, z2: o.z2, groundY: p.box.y - 1, height: 2, allowZones: [K.zone], keep: b => FENCE_RE.test(b.name) || GATE_RE.test(b.name) }
  // (its dirt first: fetched from in there, the walk to the chests is out through the shut gate)
  if (!gateGap && gap.some(inside)) await ground.dirtInHand(bot, ground.work(bot, area), shouldStop)
  if (!gateGap && !inPen(bot.entity.position, p) && gap.some(inside) && !await enter(bot)) { log('pen', `could not get into the ${K.name} pen for its fence`); return false }
  // the ground first: tufts and flowers off the ring, a bump taken down, a dip filled - natural blocks only (the groundwork
  // never takes a crafted one), the fences kept
  await ground.prepare(bot, area, { shouldStop, label: `the ${K.name} pen ground` }).catch(() => 0)
  let placed = 0
  // the gate first: whatever happens after, the ring has a way out of it
  // (then the posts with no level ground outside them - a hillside under the ring: by x,z alone the walk "round the pen" went
  //  down to the slope's foot, 15 blocks under and 24 off, for three of them, 2026-12-23 - set from inside, while the ring is
  //  still open to come out by; the rest from outside)
  const spot = c => {
    const ox = c.x < p.box.x1 ? -1 : c.x > p.box.x2 ? 1 : 0; const oz = c.z < p.box.z1 ? -1 : c.z > p.box.z2 ? 1 : 0
    const dy = [0, 1, -1].find(d => world.standable(bot, c.x + ox, c.y + d, c.z + oz))
    return dy == null ? { x: c.x - ox, y: c.y, z: c.z - oz, inside: true } : { x: c.x + ox, y: c.y + dy, z: c.z + oz, inside: false }
  }
  const from = new Map(gap.map(c => [c, spot(c)]))
  gap.sort((a, b) => (isGate(p, b) - isGate(p, a)) || (from.get(b).inside - from.get(a).inside))
  for (const c of gap) {
    if (shouldStop && shouldStop()) break
    await reflex.waitClear()
    const gateCell = isGate(p, c)
    // placed from OUTSIDE the ring where there is ground (the cell beyond it, a corner's diagonal): never fenced in by our own fence
    // (in the pen with its gate standing: every post from in here - the walk out to the next one is through the shut gate)
    const indoors = !gateGap && inPen(bot.entity.position, p)
    const stand = indoors ? { x: Math.max(p.box.x1, Math.min(p.box.x2, c.x)), y: c.y, z: Math.max(p.box.z1, Math.min(p.box.z2, c.z)), inside: true } : from.get(c)
    const me = world.feetPos(bot)
    // (in the pen and in reach of it: from here - leave() is by the gate)
    const here = indoors && act.reach(bot, new Vec3(c.x, c.y, c.z), 4)
    if (!here && (me.x !== stand.x || me.z !== stand.z || Math.abs(me.y - stand.y) > 1)) await move.goTo(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), { timeoutMs: 15000, stuckMs: 6000, dig: false, place: false, allowZones: stand.inside ? [K.zone] : [], label: 'round the pen' })
    const item = gateCell ? (inv.items(bot).find(i => GATE_RE.test(i.name)) || {}).name : (inv.items(bot).find(i => FENCE_RE.test(i.name)) || {}).name
    if (!item) break
    // the gate faces into the pen (its bar along the ring): placed looking in from the outer step
    const opts = gateCell
      ? { plans: [{ off: [0, -1, 0], yaw: Math.atan2(p.dir.x, p.dir.z) }], accept: b => GATE_RE.test(b.name), allowZones: [K.zone] }
      : { faceHint: [[0, -1, 0]], accept: b => FENCE_RE.test(b.name), allowZones: [K.zone] }
    if (await act.place(bot, c, item, opts)) placed++
  }
  const left = missing(bot, p).length
  log('pen', `placed ${placed} of ${gap.length} (${left ? left + ' gaps left' : 'the ring is whole'})`)
  // (outside, with the gate a walk between two posts opened: leave shuts it)
  if (inPen(bot.entity.position, p) || gateOpen(bot, p)) await leave(bot)
  return left === 0
}

// ---- stock: lead wild sheep in with wheat ---------------------------------------------------------
// The lead in legs: the path to the gate planned (half a second's search at most - the body's loop waits on it; a partial
// path is walked and planned on from its end), walked a few nodes at a time; after each leg the followers are
// waited for (within 4), a sheep more than 14 behind is let go. None left following: the lead is over.
// ONE LONG LEAD A DAY: a lead from a remembered flock (out of sight) that failed - a river, the laggards dropped, a fight -
// is not walked again today: each is ~10 minutes of the day away from the build, and the failure cooling was all that
// stood between it and the next (day.js, as the shears; audit)
// (leadFailDay: in memory.json - a restart wiped it; mem.persistedMap's reason)
async function stock (bot, opts = {}) {
  const ctx = { far: false }
  const ok = await stockInner(bot, opts, ctx)
  if (!ok && ctx.far && !(opts.shouldStop && opts.shouldStop())) { mem.set(K.failDay, require('./day').dayNo(bot)); log('pen', 'the long lead failed - no more long leads today') }
  return ok
}
async function stockInner (bot, { shouldStop } = {}, ctx = {}) {
  const p = pen()
  if (!await wheatInHand(bot, 1)) { log('pen', `no wheat to lead ${K.many} with`); return false }
  const stop = () => !!(shouldStop && shouldStop())
  // (never a sheep inside the build: fallen into a hole in the hub's floor, one was walked to and "lost on the way" ~40
  //  times, and the walks to it stuck four minutes at a 21-block drop, 2026-10-04 - the builder takes it, build.placeCell)
  // (and never one down a cave or a hole: no lead out of there - the walk "to sheep" went into the cave under home after
  //  one at y41, the bot fell into its lake and was stuck at y34 for 8 minutes, twice, 2026-10-04. A sheep under the open
  //  sky, at the home's own ground level or near it)
  // (in sight: on the column's top ground, its chunk loaded - reflex.onSurface, the cave under home's sheep below it; never
  //  the height against home's, as leadSpot)
  const onTop = p => { let surf = true; try { surf = require('./reflex').onSurface({ position: p }) } catch {} return surf } // (the column's top ground, leaves and logs no ground - a forest flock is on top; audit)
  // (never someone else's: a sheep standing in another player's place is their flock - foreign.js; anti-grief)
  const leadable = p => !inBuild(p) && onTop(p) && !move.inForeign(p)
  let wild = food().animals(bot, K.re, 48).filter(e => leadable(e.position))
  // (those I do see and may not lead, with why: "none in sight" was said with three standing 12 blocks off, 2026-12-25)
  const unfit = () => { const l = Object.values(bot.entities).filter(e => e && e.name === K.name && e.position && !inPen(e.position, p) && e.position.distanceTo(bot.entity.position) <= 48); return l.length ? ` - ${l.length} seen: ` + l.slice(0, 5).map(e => `${spot(e.position)} ${module.exports.penned(e.position) ? 'in a pen of ours' : inBuild(e.position) ? 'in the build' : !onTop(e.position) ? 'under the ground' : move.inForeign(e.position) ? "someone else's" : food().isBaby(bot, e) ? 'a lamb' : 'not reached lately'}`).join(', ') : '' }
  if (!wild.length) {
    const home = mem.get().home || bot.entity.position
    const cands = ((mem.get().mobs || {})[K.name] || []).filter(q => world.dist2(q, home) < LURE_REACH && leadSpot(q)).sort((a, b) => world.dist2(a, bot.entity.position) - world.dist2(b, bot.entity.position))
    let known = null; let lakes = 0
    for (const q of cands) {
      if (q.lake) continue // (marked a moment ago with a sighting within 32 of it: the same flock's spot)
      if (lakeOnWay(bot, q, outerStep(p))) { markLake(q); lakes++; log('pen', `the flock at ${q.x},${q.z} is across open water from the pen - no lead from there (marked)`); await new Promise(r => setImmediate(r)); continue }
      known = q; break
    }
    if (!known) { log('pen', lakes ? `no ${K.many} in sight, and every flock remembered near home is across open water from the pen` : `no ${K.many} in sight or remembered near home to lead in${unfit()}`); return false }
    const far = leadLen(known, outerStep(p))
    if (world.ticksUntilNight(bot) < leadTicks(far)) { log('pen', `the nearest flock is ${Math.round(far)} blocks from the pen - not enough daylight left to lead it home today`); return false }
    ctx.far = true
    await move.travel(bot, known, { range: 8, shouldStop, label: 'to ' + K.many })
    wild = food().animals(bot, K.re, 48).filter(e => leadable(e.position))
    if (!wild.length) {
      mem.update(m => { if (m.mobs && m.mobs[K.name]) m.mobs[K.name] = m.mobs[K.name].filter(q => world.dist2(q, known) >= 32) })
      log('pen', `no ${K.many} where they were seen at ${known.x},${known.z} - forgotten`)
      ctx.far = false // (a stale memory is no failed lead: the next remembered flock may still be walked today; audit)
      // (and is, now: the one a spot 35b off, gone, was the herd's whole long job of the day with nine more spots remembered,
      //  2026-12-23. Each empty one is forgotten, the daylight asked anew for the next)
      // (only from a spot really reached: a walk that never got there - stuck, shut in - says nothing of the next one, and one
      //  after another they would all be forgotten from where I stand)
      return stop() || world.dist2(bot.entity.position, known) > 32 ? false : stockInner(bot, { shouldStop }, ctx)
    }
  }
  if (stop()) return false
  // (the way home from here, its columns loaded now: across open water, no lead - knowledge, not a failed lead: no
  //  leadFailDay, the next flock may still be walked today)
  if (lakeOnWay(bot, bot.entity.position, outerStep(p))) { markLake(bot.entity.position); ctx.far = false; log('pen', `the ${K.many} at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.z)} are across open water from the pen - no lead from here (marked)`); return false }
  // to within tempting range of the nearest, wheat in hand
  const first = wild[0]
  // (never a spot inside the build: 5 off through its wall is near it too, and the lead then began among the rooms; audit)
  const by = new goals.GoalNear(first.position.x, first.position.y, first.position.z, 5); const byEnd = by.isEnd.bind(by); by.isEnd = n => byEnd(n) && !inBuild(n)
  if (first.position.distanceTo(bot.entity.position) > 6 || inBuild(bot.entity.position)) await move.goTo(bot, by, { timeoutMs: 30000, stuckMs: 8000, dig: false, place: false, label: 'to ' + K.many })
  await wheatInHand(bot, 1)
  const room = K.cap - ((observe(bot) || { n: 0 }).n || 0)
  const t1 = Date.now()
  while (Date.now() - t1 < 6000 && !stop()) { await move.sleep(400); if (food().animals(bot, K.re, 5).length) break }
  const followers = new Map(food().animals(bot, K.re, 8).slice(0, Math.max(1, room)).map(e => [e.id, e]))
  if (!followers.size) { log('pen', `the ${K.many} did not come to the wheat`); return false }
  const lag = () => { let far = 0; for (const [id, e] of followers) { const d = e.isValid === false ? Infinity : e.position.distanceTo(bot.entity.position); if (d > 14) followers.delete(id); else far = Math.max(far, d) } return far }
  const waitUp = async (within, ms) => { const t = Date.now(); while (Date.now() - t < ms && !stop()) { await wheatInHand(bot, 1); if (lag() <= within || !followers.size) return; await move.sleep(300) } }
  const out = outerStep(p)
  const deadline = Date.now() + Math.max(4 * 60000, leadLen(bot.entity.position, out) * 1500) // (the lead's own length: a flock 250 out)
  let still = 0; let backs = 0 // (legs in a row that got nowhere; walks back to the followers since they last caught up)
  const leadFrom = bot.entity.position.clone() // (the flock's ground: a lake met on the way is marked against it, not the spot the lead stopped)
  // (there by the CELL I stand in, as the walk's own goal counts: by the body's middle 1.58 was not there and the walk, one cell off, was)
  while (world.dist2(world.feetPos(bot), out) > 1.5 && Date.now() < deadline && !stop()) {
    await reflex.waitClear()
    if (!followers.size) break
    const way = leadWay(bot.entity.position, out); const next = way[0] // (the gate, or the build's corner on the way to it)
    if (lakeAhead(bot, next)) { markLake(leadFrom); ctx.far = false; log('pen', `open water ahead on the lead at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.z)} - stopping short of it (marked)`); return false }
    // (a leg: 6 blocks along the line to the gate, planned by goTo as any walk is - a synchronous path search here held the
    //  event loop up to 500ms a leg, the reflexes with it, out in the open; audit - body first)
    const me = bot.entity.position; const dx = next.x + 0.5 - me.x; const dz = next.z + 0.5 - me.z; const d = Math.hypot(dx, dz)
    // (A POINT NOBODY CAN STAND AT - under a tree's leaves, in a rock - is passed by, not asked for again: each leg that got nowhere
    //  puts the next one's point 6 further on, the planner's way round it; the leaves off the castle's north-west corner hang at
    //  head height over the line. A leg is cut when the followers fall back: past 10 they no longer see the wheat)
    const leg = 6 * (1 + still); const from = me.clone()
    // (and past a CORNER nobody can stand at, on along the way's next side - orchard trees on the south-east one, the point stayed that
    //  corner however far the leg, and five legs ended the lead there; audit)
    const node = still ? alongWay(me, way, leg) : d <= leg ? next : { x: Math.floor(me.x + dx * leg / d), z: Math.floor(me.z + dz * leg / d) }
    await wheatInHand(bot, 1)
    await move.goTo(bot, new goals.GoalNearXZ(node.x, node.z, 1), { timeoutMs: 10000, stuckMs: 5000, dig: false, place: false, label: 'leading ' + K.many, shouldStop: () => stop() || lag() > 8 })
    if (world.dist2(from, bot.entity.position) > 2) still = 0; else if (++still > 4) break
    await waitUp(4, 8000)
    // (waited for and still far: it does not see the wheat, or something is between us - back to it, as a player goes)
    if (!followers.size || stop()) continue
    if (lag() <= 8) { backs = 0; continue }
    if (++backs > 3) break
    const last = [...followers.values()].sort((a, b) => b.position.distanceTo(bot.entity.position) - a.position.distanceTo(bot.entity.position))[0]
    if (last) await move.goTo(bot, new goals.GoalNear(last.position.x, last.position.y, last.position.z, 3), { timeoutMs: 10000, stuckMs: 5000, dig: false, place: false, label: 'back to the ' + K.many, shouldStop: stop })
  }
  if (!followers.size || world.dist2(bot.entity.position, out) > 2) { log('pen', `lost the ${K.many} on the way (${followers.size} still following, ${Math.round(world.dist2(bot.entity.position, out))}b from the gate, me at ${move.fmt(bot.entity.position)}${inBuild(bot.entity.position) ? ' in the build' : ''}${stop() ? ', told to stop' : ''})`); return false }
  await waitUp(3, 8000)
  const before = (sheepIn(bot, p) || []).length
  // in, to the far side, and the followers after us; out with the wheat stowed
  if (!await setGate(bot, true)) return false
  const far = { x: p.gate.x - p.dir.x * (2 * HALF), y: p.box.y, z: p.gate.z - p.dir.z * (2 * HALF) }
  await wheatInHand(bot, 1)
  await walk(bot, far, 'into the pen', 10000)
  const t2 = Date.now()
  while (Date.now() - t2 < 10000 && !stop()) { if ([...followers.values()].every(e => e.isValid === false || inPen(e.position, p))) break; await move.sleep(300) }
  await leave(bot)
  const now = (sheepIn(bot, p) || []).length
  observe(bot)
  log('pen', `led ${Math.max(0, now - before)} ${K.many} in (${now} in the pen${whereAll(sheepIn(bot, p) || [], p)}; the gate ${gateOpen(bot, p) ? 'OPEN' : 'shut'})`)
  return now > before
}

// ---- breed ---------------------------------------------------------------------------------------
// (there and the feeding before the day's stop, tod 12000 - the walk home after it is the dusk rule's)
// (eight killed and eight fed took ~28s at the pen, 2026-12-23: ten of each ~35s; audit)
const VISIT_WORK = 700
// (IN SIGHT OR NOT, and by way of the chests when the pack has no wheat: from the castle, the herd in view, a visit was begun at any hour and
//  walked home for its wheat first - the cull done, the dusk came before the feeding; audit)
function visitFits (bot, p) {
  let t = world.tod(bot); if (t >= 23000) t -= 24000
  const me = bot.entity.position; const h = mem.get().home; const to = outerStep(p)
  const walk = K === COW && h && inv.count(bot, 'wheat') < 2 ? world.walkTicks(me, h) + world.walkTicks(h, to) : world.walkTicks(me, to)
  return DAY_TICKS - t > walk + VISIT_WORK
}
async function breed (bot, { shouldStop } = {}) {
  const p = pen(); const fedBefore = p.fedAt || 0
  // THE WHEAT GOES ALONG: the chest is at home and the herd out of its sight, so every visit walked to the pen, back to the chest and to
  // the pen again - ~65s each, two of its three walks for the wheat, 2026-12-23. By the last count; what the pen shows more waits for next time
  const inSight = !!sheepIn(bot, p)
  if (!inSight) {
    const n = 2 * Math.min(Math.floor((K === COW ? Math.min(grown(bot, p), K.keep) : grown(bot, p)) / 2), Math.floor((inv.count(bot, 'wheat') + base().bankCount('wheat')) / 2))
    if (n >= 2) await haveWheat(bot, n)
    if (shouldStop && shouldStop()) return false
  }
  if (!sheepIn(bot, p)) await walk(bot, outerStep(p), `to the ${K.name} pen`, 20000, shouldStop)
  if (shouldStop && shouldStop()) return false // (called off on the way, or before it with the herd in sight: the turn not used up; audit)
  const list = sheepIn(bot, p) || []
  if (K === COW) { observe(bot); mem.update(m => { if (m[K.key]) m[K.key].fedAt = Date.now() }) } // (looked at now, fed or not: the next visit waits its turn)
  const kept = breedable(bot, list).length - over(bot, p) // (the spare goes before the feeding: no wheat fetched for it, and its places are the calves'; audit)
  const room = K.cap - list.length + over(bot, p)
  const held = inv.count(bot, 'wheat'); const have = held >= 2 && !inSight ? held : held + base().bankCount('wheat') // (some in the pack: those are fed - no walk back for the rest. With the pen in sight from the start nothing was fetched yet: two stray sheaves are not the visit's; audit)
  const pairs = Math.min(Math.floor(kept / 2), room, Math.floor(have / 2)) // (and as many as there is wheat for, not none; audit)
  if (pairs < 1) { log('pen', `no feeding: ${list.length} ${K.many} in the pen (room for ${room} more), ${kept} to pair, ${have} wheat`); return false }
  if (!await haveWheat(bot, pairs * 2)) { log('pen', 'no wheat to breed with'); return false }
  if (!await enter(bot)) { log('pen', 'could not get into the pen'); return false }
  // (the spare first, the feeding after: a cow just fed and killed takes its calf with it)
  if (K === COW && spare(bot, p) > 0 && inPen(bot.entity.position, p)) { const l0 = inv.count(bot, 'leather'); const k = await killSpare(bot, p, shouldStop); if (k) log('pen', `culled ${k} of the cattle on the feeding visit: +${inv.count(bot, 'leather') - l0} leather`) }
  let fed = 0; let cut = false; const now = sheepIn(bot, p) || []; const most = 2 * Math.max(0, Math.min(pairs, K.cap - now.length))
  for (const e of breedable(bot, now).slice(0, most)) { // (the room as it is now: a cull that fell short leaves less; audit)
    if (shouldStop && shouldStop()) { cut = true; break }
    await reflex.waitClear()
    if (e.isValid === false) continue
    if (e.position.distanceTo(bot.entity.position) > 2.5) await move.goTo(bot, new goals.GoalFollow(e, 1.5), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, allowZones: [K.zone], label: 'to a ' + K.name })
    if (!await wheatInHand(bot, 1)) break
    const w0 = inv.count(bot, 'wheat')
    try { await bot.lookAt(e.position.offset(0, 0.8, 0), true); bot.activateEntity(e) } catch {}
    await move.sleep(400)
    // (fed or not, it is in love or in its cooldown now - vanilla keeps the wheat of one that cannot breed)
    noteFed(e.id)
    if (inv.count(bot, 'wheat') < w0) fed++
  }
  await move.sleep(1500) // (the pairs find each other)
  await leave(bot)
  observe(bot)
  // (called off before half of them: no visit - the herd's turn is not used up. As it was when the feeding ended: asked again out at the gate, the
  //  stop had let go and three empty visits each took the herd's next eight minutes, 2026-12-23)
  if (K === COW && cut && fed * 2 < most) mem.update(m => { if (m[K.key]) m[K.key].fedAt = fedBefore })
  log('pen', `fed wheat to ${fed} ${K.many} (${(sheepIn(bot, p) || []).length} in the pen)`)
  return fed > 0
}

// ---- shear (for food.woolFor) ---------------------------------------------------------------------
// (a lamb has no wool to shear - vanilla's readyForShearing)
function woolly (bot, list) { return (list || []).filter(e => { const w = food().sheepWool(bot, e); return !!w && !w.sheared && !food().isBaby(bot, e) }) }
// Would a trip to the pen find wool? Seen from here, or the last count seen.
const REGROW_MS = 3 * 60000
function woolReady (bot, p = pen()) {
  const list = sheepIn(bot, p)
  if (list) return woolly(bot, list).length > 0
  const s = p && p.seen
  return !!s && s.adults > 0 && (s.woolly > 0 || Date.now() - (s.at || 0) > REGROW_MS)
}
function hasWool (bot) {
  const p = pen(); if (!p) return false
  const list = sheepIn(bot, p)
  if (list) return woolly(bot, list).length > 0
  return !!(p.seen && p.seen.woolly > 0)
}
async function shear (bot, { shouldStop } = {}) {
  const p = pen()
  if (!p || !inv.has(bot, 'shears')) return 0
  const wool = () => inv.count(bot, /_wool$/)
  const w0 = wool()
  if (!sheepIn(bot, p)) await walk(bot, outerStep(p), `to the ${K.name} pen`, 20000, shouldStop)
  if (!woolly(bot, sheepIn(bot, p)).length) { observe(bot); return 0 }
  if (!await enter(bot)) { log('pen', 'could not get into the pen to shear'); return 0 }
  const tried = new Set() // (one try a sheep: one the shears did not take stays skipped this visit)
  for (let i = 0; i < K.cap * 2; i++) {
    if (shouldStop && shouldStop()) break
    await reflex.waitClear()
    const e = woolly(bot, sheepIn(bot, p)).filter(q => !tried.has(q.id)).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
    if (!e) break
    if (e.position.distanceTo(bot.entity.position) > 2.5) await move.goTo(bot, new goals.GoalFollow(e, 1.5), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, allowZones: [K.zone], label: 'to a ' + K.name })
    const s = inv.items(bot).find(it => it.name === 'shears')
    if (!s) break
    try { await bot.equip(s, 'hand'); await bot.lookAt(e.position.offset(0, 0.8, 0), true); bot.activateEntity(e) } catch {}
    tried.add(e.id)
    await move.sleep(600)
  }
  await pickInside(bot, p)
  await leave(bot)
  observe(bot)
  const got = wool() - w0
  log('pen', `sheared the pen: +${got} wool`)
  return got
}
// what fell inside, each drop walked at once (never a chase out through the gate)
async function pickInside (bot, p) {
  const walked = new Set()
  // (the hides first, and as many as a full cull leaves: each cow drops beef and leather apart, sixteen walks were eight cows; audit)
  const hide = e => { try { return e.getDroppedItem().name === K.gives ? 0 : 1 } catch { return 1 } }
  for (let i = 0; i < K.cap * 2; i++) {
    const d = act.droppedItems(bot, 8).filter(it => !walked.has(it.id) && inPen(it.position, p)).sort((a, b) => hide(a) - hide(b) || a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
    if (!d) break
    walked.add(d.id)
    await move.goTo(bot, new goals.GoalNear(d.position.x, d.position.y, d.position.z, 0.5), { timeoutMs: 4000, stuckMs: 2000, dig: false, place: false, allowZones: [K.zone], label: 'pickup' })
    await move.sleep(250)
  }
}
// ---- cull (the cattle: leather, and the beef with it) ----------------------------------------------
// The grown cows in the pen: seen from here, or the last count - and its calves, once the time a calf takes to grow is past
const GROW_MS = 20 * 60000
function grown (bot, p = pen()) {
  const list = sheepIn(bot, p); if (list) return list.filter(e => !food().isBaby(bot, e)).length
  const s = p && p.seen; return !s ? 0 : Date.now() - (s.at || 0) > GROW_MS ? s.n : s.adults
}
// (the spare a visit takes before it feeds: its places are free)
function over (bot, p) { return K === COW ? Math.max(0, grown(bot, p) - K.keep) : 0 }
function fedLongAgo (p) { return !K.feedEvery || Date.now() - (p.fedAt || 0) > K.feedEvery }
// (with the AXE: a sword's sweep cuts everything beside the one it hits, and a cow does not heal - the breeders would go
//  with the cull. Never below the herd kept)
function spare (bot, p) { return (sheepIn(bot, p) || []).filter(e => e.isValid !== false && !food().isBaby(bot, e)).length - K.keep }
// (from inside the pen. No axe in the pack: none killed - killAnimal would take the sword to them)
async function killSpare (bot, p, shouldStop) {
  let killed = 0; const tried = new Set()
  if (!inv.bestTool(bot, 'axe', 0)) { log('pen', 'no axe to cull with'); return 0 }
  // (NONE KILLED FOR A HIDE THE PACK CANNOT TAKE: it lives to the next visit; audit)
  const place = () => ['leather', 'beef'].filter(n => !inv.items(bot).some(i => i.name === n && i.count + 16 <= (i.stackSize || 64))).length <= inv.freeSlots(bot)
  if (K === COW && spare(bot, p) > 0 && !place()) { log('pen', 'no room in the pack for the hides - none culled'); return 0 }
  while (spare(bot, p) > 0 && tried.size < K.cap && !(shouldStop && shouldStop())) {
    await reflex.waitClear()
    const e = sheepIn(bot, p).filter(q => q.isValid !== false && !tried.has(q.id) && !food().isBaby(bot, q)).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
    if (!e) break
    tried.add(e.id)
    if (await food().killAnimal(bot, e, { maxMs: 15000, allowZones: [K.zone], axe: true, collect: false })) killed++
  }
  await pickInside(bot, p)
  return killed
}
// THE HERD STILL FORMING: the wild ones known are its first breeders, and no game - each killed for one hide is a herd's
// worth of hides lost. Only while a lead is possible: one that failed today leaves the hunt its share (its last-two rule)
function wantsWild (bot) {
  const p = pen(); if (!p || !K.keep || mem.get()[K.failDay] === require('./day').dayNo(bot)) return false
  const s = observe(bot) || p.seen || { n: 0 }
  // (at any hour: the ones no lead has the daylight for this evening are tomorrow's - freed by the clock, the hunt walked to them)
  return s.n < K.lead && (food().animals(bot, K.re, 48).some(e => mayLead(e.position)) || ((mem.get().mobs || {})[K.name] || []).some(q => world.dist2(q, mem.get().home || bot.entity.position) < LURE_REACH && leadSpot(q)))
}
// THE HERD GROWS IT: the pen's fence whole and its breeders in - what the build still wants of its hides comes of the calves
function growing (bot) { const p = pen(); if (!p || !K.keep) return false; const s = observe(bot) || p.seen || { n: 0 }; return s.n >= K.lead && !missing(bot, p).length }
// (one in sight that a lead may take: not in the build, no one else's, not across the water a lead was turned back at)
function mayLead (pos) { return !inBuild(pos) && !move.inForeign(pos) && !((mem.get().mobs || {})[K.name] || []).some(q => q.lake && world.dist2(q, pos) < 32) }
// THE GROUND A PEN STILL TO COME WANTS: other works by home keep off it (the cane bed lay across the one site there was: a
// second snapshot, 2026-12-22). Its box, its fence and a step round it, the gate's approach; null - a pen stands, or none is due
async function siteWanted (bot, wanted) {
  if (pen() || wanted < K.least) return null
  const s = await chooseSite(bot); if (!s) return null
  const o = outline(s); return { x1: o.x1 - 2, x2: o.x2 + 2, z1: o.z1 - 2, z2: o.z2 + 2 }
}
async function cull (bot, { shouldStop } = {}) {
  const p = pen(); if (!p) return 0
  if (!sheepIn(bot, p)) await walk(bot, outerStep(p), `to the ${K.name} pen`, 20000, shouldStop)
  observe(bot)
  if (spare(bot, p) < 1) return 0
  if (!await enter(bot)) { log('pen', `could not get into the ${K.name} pen`); return 0 }
  const h0 = inv.count(bot, 'leather')
  const killed = await killSpare(bot, p, shouldStop)
  await leave(bot)
  observe(bot)
  const got = inv.count(bot, 'leather') - h0
  log('pen', `culled ${killed} of the cattle: +${got} leather (${(sheepIn(bot, p) || []).length} left in the pen)`)
  return got
}

// The slots a visit fills, free before it: the wheat, the hides, the beef; one to feed alone with the wheat still to fetch. False: called off
async function visitRoom (bot, kind, { shouldStop } = {}) {
  const feedOnly = kind === 'breed' && !!sheepIn(bot) && over(bot, pen()) === 0
  const slots = feedOnly ? (inv.count(bot, 'wheat') >= 2 ? 0 : 1) : 3
  if (inv.freeSlots(bot) >= slots) return true
  // (FROM THE CASTLE'S FAR SIDE TOO: the pen in sight, home past makeRoom's 48 - nothing but junk was let go there, and the hides were
  //  the pack's to miss again. The chests are a walk of the visit's own; audit)
  const d = base().distHome(bot)
  if (d >= 48 && d < 96) await base().goHome(bot, { shouldStop }).catch(() => null)
  if (!(shouldStop && shouldStop())) await base().makeRoom(bot, slots).catch(() => false)
  return !(shouldStop && shouldStop())
}
async function run (bot, kind, opts = {}) {
  if (kind === 'build') return build(bot, opts)
  if (kind === 'stock') return stock(bot, opts)
  if (kind === 'gate') return shutGate(bot)
  if (kind === 'clear') return clear(bot, opts)
  if (kind === 'floor') return floor(bot, opts)
  // (ROOM FOR WHAT THE VISIT TAKES, before the walk: the wheat, the hides, the beef. 36 slots full, two cows culled, the beef took the
  //  one slot that came free and the leather lay in the pen, 2026-12-23 07:20 and 05:38. The herd out of sight may have grown since;
  //  in sight, only for a spare one. None to be made: the visit goes on as it is, and kills none - killSpare)
  if ((kind === 'cull' || kind === 'shear' || (kind === 'breed' && K === COW)) && !await visitRoom(bot, kind, opts)) return false
  if (kind === 'breed') return breed(bot, opts)
  if (kind === 'cull') return (await cull(bot, opts)) > 0
  if (kind === 'shear') {
    if (!inv.has(bot, 'shears')) await base().withdraw(bot, 'shears', 1).catch(() => 0)
    const got = await shear(bot, opts)
    observe(bot); if (!got) mem.update(m => { if (m[K.key] && m[K.key].seen) m[K.key].seen.at = Date.now() }) // (none to take: the regrowth clock starts again)
    return got > 0
  }
  return false
}

// WHERE ONE GOT OUT, the moment it does: led in day after day and gone by the next look, and nobody had seen by which way (2026-12-25). The last place inside, the first outside, how high it stood, the gate, and who was by. Evidence only:
//  nothing is done about it here. Told by the entity's own movement, so it costs a look at its name, and a dozen numbers for a sheep
const inside = new Map() // entity id -> its last place in the paddock
const spot = v => `${v.x.toFixed(1)},${v.y.toFixed(1)},${v.z.toFixed(1)}`
function within (b, v) { return v.x >= b.x1 && v.x < b.x2 + 1 && v.z >= b.z1 && v.z < b.z2 + 1 && v.y >= b.y - 1 && v.y < b.y + 3 }
function moved (bot, e) {
  if (!e || e.name !== K.name || !e.position) return
  const p = pen(); if (!p) return
  const v = e.position; if (within(p.box, v) || inPen(v, p)) { inside.set(e.id, { x: v.x, y: v.y, z: v.z }); return }
  // (in the gateway it is counted as in - inPen - so it is heard from there too: one led no further than the threshold and off again was counted and gave no word, 2026-12-25)
  // (on the fence's own cells it is neither in nor out: a post fills the middle of its cell, and one that leans on it is still in)
  // (DOWN THROUGH ITS FLOOR: a hole by the back fence, three deep, a tunnel from its foot out to the slope - the fence whole, the gate shut and the sheep gone, 2026-12-25)
  { const w = inside.get(e.id); const b = p.box; if (w && !w.under && v.y < b.y - 1 && v.x >= b.x1 && v.x < b.x2 + 1 && v.z >= b.z1 && v.z < b.z2 + 1) { w.under = true; log('pen', `a ${K.name} fell through the floor of the pen at ${spot(v)}`) } }
  const was = inside.get(e.id); if (!was || (v.x >= p.box.x1 - 1 && v.x < p.box.x2 + 2 && v.z >= p.box.z1 - 1 && v.z < p.box.z2 + 2)) return
  inside.delete(e.id)
  const by = Object.values(bot.entities).filter(o => o && o !== e && o.position && (o.type === 'player' || o === bot.entity) && o.position.distanceTo(v) < 12).map(o => `${o === bot.entity ? 'me' : 'a player'} ${o.position.distanceTo(v).toFixed(0)}b off`)
  // (the gate asked first: the slope outside it stands a block higher than the paddock)
  const over = Math.max(was.y, v.y) >= p.box.y + 0.9; const atGate = Math.hypot((was.x + v.x) / 2 - p.gate.x - 0.5, (was.z + v.z) / 2 - p.gate.z - 0.5) < 1.6
  log('pen', `a ${K.name} got out: from ${spot(was)} to ${spot(v)} (${was.under ? 'under the fence, by a hole in the floor' : atGate ? 'by the gate' : over ? 'over the fence' : 'through the ring'}; the gate ${gateOpen(bot, p) ? 'OPEN' : 'shut'}, ${missing(bot, p).length} gaps; ${by.join(', ') || 'nobody by'}${e.vehicle ? '; carried' : ''})`)
}
const dead = new Set() // (mineflayer gives a mob no health: its death is an event of its own, a second before it goes)
function died (e) { if (inside.has(e.id)) dead.add(e.id) }
function gone (bot, e) {
  if (!e || !inside.has(e.id)) return
  const was = inside.get(e.id); inside.delete(e.id); const p = pen(); const isDead = dead.delete(e.id)
  const by = Object.values(bot.entities).filter(o => o && o !== e && o.position && o.name !== K.name && !/^(item|experience_orb)$/.test(o.name) && o.position.distanceTo(e.position) < 6).map(o => `${o === bot.entity ? 'me' : o.type === 'player' ? 'a player' : o.name} ${o.position.distanceTo(e.position).toFixed(0)}b off`)
  if (p && bot.entity && world.dist2(bot.entity.position, centreOf(p)) <= SEE) log('pen', `a ${K.name} is gone from inside the pen at ${spot(was)}: ${isDead ? 'dead' : 'no longer there'} (me ${world.dist2(bot.entity.position, centreOf(p)).toFixed(0)}b from the pen; ${by.join(', ') || 'nobody by'})`) // (from afar it is only out of my sight)
}

return { moved, died, gone, steps, clear, holes, floor, paddock, pen, setZone, inPen, siteAt, chooseSite, missing, sheepIn, observe, inLove, noteFed, breedable, growing, work, run, build, stock, breed, shear, cull, wantsWild, mayLead, siteWanted, hasWool, ringCells, STOCK_MIN, CAP: K.cap, LOVE_MS }
}

const sheep = makePen(SHEEP); const cows = makePen(COW)
// (wired once, at the spawn - main.js)
let wired = null
function install (bot) {
  if (wired === bot) return
  wired = bot
  bot.on('entityMoved', e => { if (e && (e.name === 'sheep' || e.name === 'cow')) (e.name === 'cow' ? cows : sheep).moved(bot, e) })
  bot.on('entityDead', e => { if (e && (e.name === 'sheep' || e.name === 'cow')) (e.name === 'cow' ? cows : sheep).died(e) })
  bot.on('entityGone', e => { if (e && (e.name === 'sheep' || e.name === 'cow')) (e.name === 'cow' ? cows : sheep).gone(bot, e) })
}
// (any pen of ours: its stock is no game, wherever a hunt looks)
module.exports = Object.assign({}, sheep, { install, cows, penned: p => sheep.inPen(p) || cows.inPen(p), inPaddock: c => sheep.paddock(c) || cows.paddock(c) })
