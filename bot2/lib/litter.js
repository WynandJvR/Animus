'use strict'
// LITTER: the blocks the bot put down to stand on outside any build - a tower's pillar to a tall trunk's top logs, the
// planner's stepping stones - in ONE ledger, taken down by ONE task. The chop's own teardown only works when the body
// ends on its pillar; left on the crown beside it, pillars of 3-5 cobblestone stood on the felled spruces' spots in both
// orchards and the orchard dropped them one by one ("cobblestone there now", 2026-09-28).
// (in memory, saved at most every 30s: a planner laying a bridge notes a block a tick - never a file write each)
const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const world = require('./world')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const { log } = require('./log')

// (ROOM FOR ALL OF IT: at 400, 236 of them under rock where nobody looks, each new block pushed an old one out, and what was pushed out stood round the castle on no list: some 110 cobblestone, 2026-12-25)
const MAX = 2000
const RADIUS = 96 // (the ledger's reach round home - and the tidy's)
// A column the tidy could not reach, or reached and could not take, twice is given up on (kept in the ledger, out of the
// count): six 30s walks in a row to the same west-orchard blocks, and the tidy came back for them every run, the castle
// idle 40 minutes (2026-09-28)
const TRIES = 2
// (the tries are a DAY's: given up for good, a column stayed given up after the tidy learnt to reach it (a ground stand
//  beside a floating stair, 2026-09-30) - the operator's reported stair among them. Two tries a column a day, as the rest
//  of the bot's rests go; a new day, another two)
const today = bot => require('./day').dayNo(bot)
const triesOf = (bot, q) => q.triedDay === today(bot) ? (q.tries || 0) : 0
const addTry = (bot, q) => { const d = today(bot); q.tries = (q.triedDay === d ? (q.tries || 0) : 0) + 1; q.triedDay = d }
const COLUMNS_A_RUN = 12
const k = p => `${p.x},${p.y},${p.z}`
const ledger = new Map((mem.get().litter || []).map(q => [k(q), q]))
let dirty = false
function save () { if (!dirty) return; dirty = false; mem.set('litter', [...ledger.values()]) } // (memory.save coalesces the writes; a throttle here dropped the last of a burst - audit 2026-09-29)
const filler = () => require('./build').FILLER_ITEMS // (THE scaffold list)
// (EARTH OF OURS TURNS GREEN where it stands: the ledger says dirt, the world grass. Struck off for its new name it stood for good, and with the blocks under it taken it hung in the air, audit 404)
const GREEN_RE = /^(grass_block|podzol)$/
const kin = n => GREEN_RE.test(n) ? 'dirt' : n

// (AND WHAT WENT WHILE I DID NOT LOOK - offline, or its ground not loaded: read again as the chunk comes in, and before each tidy. A cell not loaded says nothing)
function prune (bot, of = () => true) {
  if (bot.game && bot.game.dimension && !/overworld$/.test(bot.game.dimension)) return 0 // (the same numbers in another world are other cells)
  let n = 0
  for (const [kk, q] of ledger) { if (!of(q)) continue; const b = world.at(bot, q.x, q.y, q.z); if (b && kin(b.name) !== q.name) { ledger.delete(kk); n++ } }
  if (n) { dirty = true; save(); log('litter', `${n} block${n > 1 ? 's' : ''} of ours gone since I last looked - off the list`) }
  return n
}
// the ledger forgets a block the moment it is no longer there - dug by the chop's own teardown, by us, by anyone
// (FROM THE SPAWN, wired where the reflexes are - main.js: wired by whoever asked the list first, the cobblestone the pen's own task took a minute after a restart was still on it, 2026-12-25. An entry for a block
//  that is gone is a claim on the cell: what somebody sets there next is "ours" and is taken)
let listening = null
function install (bot) {
  if (listening === bot) return
  listening = bot
  prune(bot) // (wired at the spawn: the first chunks are in by then, and no load of theirs comes any more)
  bot.on('chunkColumnLoad', c => { if (c && ledger.size) prune(bot, q => q.x >= c.x && q.x < c.x + 16 && q.z >= c.z && q.z < c.z + 16) })
  bot.on('blockUpdate', (o, n) => {
    if (!ledger.size) return
    const p = (n && n.position) || (o && o.position); if (!p) return
    const q = ledger.get(k(p)); if (q && (!n || kin(n.name) !== q.name)) { ledger.delete(k(p)); dirty = true; save() }
    // (a change round a column proven out of reach: its verdict is asked again - stuckSeen)
    // (a change of BLOCK only - a state update (a leaf's distance, a door) changes nothing the verdict read, and each one
    //  re-hashed ~600 cells a column at the next count; audit)
    if (stuckSeen.size && (!o || !n || o.name !== n.name)) for (const [ck, v] of stuckSeen) if (Math.abs(p.x - v.x) <= STUCK_R && Math.abs(p.z - v.z) <= STUCK_R && p.y >= v.y1 && p.y <= v.y2) stuckSeen.delete(ck)
  })
}

// A COLUMN PROVEN OUT OF REACH, until the world round it changes. The tidy reached its stand and the climb could not go up
// from there - open air beside the tower (a block in the air: a one-wide tower in the open is refused), no head room over
// the stand, no ground within a climb - and that is the ground's answer, not the day's: each new day the same 22 blocks
// counted toward the 48 that sends the tidy ahead of the castle, the same climbs failed in the same ms, "took down 0, 22
// left", 2026-10-07. The verdict is kept with the ground it was read from (stuckSig: the column's surroundings - the stands'
// and the climb's cells); a block changed there and the column counts again. ONE count for the trigger and the tidy: pending()
const STUCK_R = 3
const waits = new Set() // columns 'x,z' whose climb waits for its hour or for health: out of the count till then, no try of the day spent (climbNow)
const STUCK_RULE = 6 // (the climb's rules the verdict was read under: changed - the climb learns a new way up - and every mark is read again; audit)
function stuckBox (col) { const ys = col.map(q => q.y); return { y1: Math.min(...ys) - 9, y2: Math.max(...ys) + 2 } }
function stuckSig (bot, x, z, box) {
  let h = (5381 * 33 + STUCK_RULE) >>> 0
  for (let dx = -STUCK_R; dx <= STUCK_R; dx++) for (let dz = -STUCK_R; dz <= STUCK_R; dz++) for (let y = box.y1; y <= box.y2; y++) {
    const b = world.at(bot, x + dx, y, z + dz); const nm = b ? b.name : '?'
    for (let i = 0; i < nm.length; i++) h = ((h * 33) ^ nm.charCodeAt(i)) >>> 0
    h = ((h * 33) ^ 124) >>> 0
  }
  return h.toString(36)
}
// (A WALK THAT FAILED, COUNTED OVER THE DAYS while the ground round the column stays as it was: one run a day is one try a day, so the day's two were never reached - columns walked at
//  every day stood at "tries 1"; audit 351. Three, not two: a walk of 30s from the far side of the castle is short of time, not of a way)
const WALKS = 3
function walkMissed (bot, col) {
  const low = col[col.length - 1]; const sig = stuckSig(bot, low.x, low.z, stuckBox(col))
  const n = low.missSig === sig ? (low.misses || 0) + 1 : 1; low.missSig = sig; low.misses = n; return n
}
const stuckSeen = new Map() // column 'x,z' -> {x, z, y1, y2}: its verdict read against the world since the last change near it
function markStuck (bot, col, why, day = null) { // (day: the word holds for it alone - what my feet get to can change a hill away, where no block by the column tells of it)
  const left = col.filter(q => ledger.has(k(q))); if (!left.length) return
  const box = stuckBox(left); const sig = stuckSig(bot, left[0].x, left[0].z, box)
  for (const q of left) { q.stuck = sig; q.stuckWhy = why; if (day == null) delete q.stuckDay; else q.stuckDay = day }
  stuckSeen.set(left[0].x + ',' + left[0].z, { x: left[0].x, z: left[0].z, ...box }); dirty = true
  log('litter', `the column at ${left[0].x},${left[0].z} (${left.length} block${left.length > 1 ? 's' : ''}, y${box.y1 + 9}-${box.y2 - 2}) is out of reach from its ground: ${why} - out of the count ${day == null ? 'until a block round it changes' : 'for today'}`)
}
// still proven? - read once a column after a boot or a change near it (the listener above), then kept
function stillStuck (bot, q, colOf) {
  if (!q.stuck) return false
  if (q.stuckDay != null && q.stuckDay !== today(bot)) { for (const c of colOf(q.x + ',' + q.z)) { delete c.stuck; delete c.stuckWhy; delete c.stuckDay } stuckSeen.delete(q.x + ',' + q.z); dirty = true; return false }
  const ck = q.x + ',' + q.z
  if (stuckSeen.has(ck)) return true
  const col = colOf(ck).filter(c => c.stuck === q.stuck); const box = stuckBox(col) // (the blocks the verdict was read for: the box it was read in)
  if (stuckSig(bot, q.x, q.z, box) === q.stuck) { stuckSeen.set(ck, { x: q.x, z: q.z, ...box }); return true }
  for (const c of col) { delete c.stuck; delete c.stuckWhy }
  dirty = true
  return false
}

// A block of ours put down to stand on, outside the build (the build's ledger and snapshot take its own).
// (placed: the item the placer held - its own word for the block, when the server's update has not landed yet: a
//  tower's body stood on the block while the client still read air, and the re-read refused it, audit 2026-09-28)
function note (bot, p, placed = null) {
  const b = world.at(bot, p.x, p.y, p.z)
  const name = b && filler().test(b.name) ? b.name : placed && filler().test(placed) && (!b || world.isAirish(b)) ? placed : null
  if (!name) return
  if (ours(p.x, p.y, p.z)) return
  if (require('./craters').healed(p, name)) return // (earth of mine in a hole of the ground is the ground put back: a shaft filled on the way up out of it went on this list, and the tidy would have opened it again, 2026-12-25)
  // (round home only: a far trip's bridges are never walked back to - noted, they would push home's out of the ledger)
  const home = mem.get().home
  if (!home || world.dist3(p, home) > RADIUS) return
  ledger.set(k(p), { x: p.x, y: p.y, z: p.z, name, at: Date.now() })
  // (full: the oldest deep one goes first - a mine's or a cave's climb-out 8+ under home is never the tidy's (pending), and
  //  they were 85% of a full ledger, 2026-09-29: dropped oldest-first, the surface's stairs would have gone next)
  if (ledger.size > MAX) { const floorY = home.y - 8; let drop = null; for (const [kk, q] of ledger) if (q.y < floorY) { drop = kk; break } ledger.delete(drop || ledger.keys().next().value) }
  dirty = true; save()
}

// Cobble of ours placed ON PURPOSE, never litter: a light's post (a torch or lantern on or beside it), a water's edge or
// lid (the farm's, a spring's), and anything within 1 of the infrastructure memory knows (audit 2026-09-28).
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
function infraPoints () {
  const m = mem.get(); const pts = []
  for (const p of [m.home, m.bed, m.spawnSetAt, m.mine && m.mine.entrance, m.farm && m.farm.water]) if (p) pts.push(p)
  for (const l of [m.chests, m.furnaces, m.tables, m.farm && m.farm.cells, m.caps]) if (Array.isArray(l)) pts.push(...l) // (caps: the hole lids fillShaft laid - their top and the block under both within 1)
  return pts
}
function kept (bot, p, pts = infraPoints()) {
  for (const [dx, dy, dz] of SIX) {
    const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (b && (/torch|lantern/.test(b.name) || world.isWaterBlock(b))) return true
  }
  const hut = mem.get().hut
  if (hut && hut.box && p.x >= hut.box.x1 - 1 && p.x <= hut.box.x2 + 1 && p.z >= hut.box.z1 - 1 && p.z <= hut.box.z2 + 1 && p.y >= hut.box.y1 - 1 && p.y <= hut.box.y2 + 1) return true
  return pts.some(q => Math.abs(q.x - p.x) <= 1 && Math.abs(q.y - p.y) <= 1 && Math.abs(q.z - p.z) <= 1)
}

// A block with a drop under it that hurts is a lid - a hole's cap, a shaft's plug - not a pillar: a pillar's blocks stand
// on the next of them or on the ground. Taken out, the lid is a hole to fall down (the widened seed found 219, 69 of
// them lone blocks, 2026-09-28)
// (set IN the ground, that is: GROUND beside it at its level - natural terrain, never a build's wall: a dirt block of ours
//  stuck to the castle's west wall at y132 read as a lid and was let go, 2026-09-30. A block of ours standing in the air - a stair a tower left
//  when a reflex stepped the body off it, a crown's stand - has a drop under it too, and read as a lid it left the
//  ledger unsaid: three-block stairs 4-6 up stood by the orchard and home for good, "why are there still random
//  cobblestone pillars", 2026-09-29. Taking such a block out opens no fall the air beside it has not already)
// (a cell of our own build is no ground either, whatever it is made of - the castle's cobble walls are where the escape
//  pillars stand; a player's cobble wall still reads as ground, the block kept; audit)
function buildCell (q) { try { const j = require('./build').getJob(); const c = j && j.index && j.index.get(q.x + ',' + q.y + ',' + q.z); return !!c && !c.clear } catch { return false } }
function capsADrop (bot, p) {
  if (act.fallBelow(bot, p) <= world.SAFE_DROP) return false
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const q = { x: p.x + dx, y: p.y, z: p.z + dz }; const b = world.at(bot, q.x, q.y, q.z); return !!b && b.boundingBox === 'block' && world.NATURAL_RE.test(b.name) && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name) && !ledger.has(k(q)) && !buildCell(q) && (b.name !== 'cobblestone' || act.fallBelow(bot, q) <= world.SAFE_DROP) }) // (cobblestone is a rim with ground under it: two side by side in the air were each the other's, and neither was ever listed, 2026-12-25. Earth and stone are one over a cave too: its roof is a block thick in places)
}

// the build's own ground (its zone, its cells) is the build's ledger's and snapshot's - never litter's (an orchard's area
// widened by 3 reaches into the castle's north edge)
// (and everything under the build's footprint at any depth: its foundation is below the build zone's floor, its cells are
//  the job's only once the builder has laid them out after a boot - 42 of the ledger's blocks stood there, y112-117)
function ours (x, y, z) {
  // (ANOTHER BUILD'S PLACE, finished or put by: all of it and all under it. Only the one in hand is known cell by cell; with the next begun, or none loaded, the castle's own cobblestone read as litter)
  { const j = require('./build').getJob(); const b = j && j.box; for (const q of mem.get().buildPlaces || []) if (x >= q.x1 - 1 && x <= q.x2 + 1 && z >= q.z1 - 1 && z <= q.z2 + 1 && y <= q.y2 + 3 && !(b && b.x1 === q.x1 && b.y1 === q.y1 && b.z1 === q.z1 && b.x2 === q.x2 && b.z2 === q.z2)) return true }
  const zn = move.inZone({ x, y, z }); if ((zn && zn.label === 'build') || require('./build').isOpenCell({ x, y, z }) || require('./build').isBuiltCell({ x, y, z })) return true // (isBuiltCell: a step to its door stands farther out than its box)
  // (THE BUILD'S AS FAR DOWN AS ITS OWN TEARDOWN LOOKS, build.siteFloor: under that it was nobody's. Litter left it to the build at any depth, the site diff starts two under the floor, and 243
  //  blocks stood on the slope under the castle's edge, 208 of them cobblestone, 2026-12-25. Its footing's own cells are in the index, isOpenCell above; not worked out yet, all of it is the build's)
  // (the grass's stair by its own ledger, as the site's teardown asks it: its zone is not seen where the build's zone lies over it, move.inZone gives the first)
  if (require('./grassway').holds(k({ x, y, z }))) return true
  const bd = require('./build'); const j = bd.getJob(); const b = j && j.box
  return !!b && x >= b.x1 - 1 && x <= b.x2 + 1 && z >= b.z1 - 1 && z <= b.z2 + 1 && y <= b.y2 + 3 && (y >= bd.siteFloor() || !j.foundation)
}

// The orchards' ground, spot clusters and all between - not the spots' own boxes: a pillar on a spot is why the orchard
// dropped that spot, so it stood outside every box left (four columns of 3-5 missed by the first seed, 2026-09-28).
// Clusters of spots 6 apart or less, each box widened by 3 (the two orchards apart: home between them is never swept).
function orchardAreas () {
  const spots = ((mem.get().orchard || {}).spots || []).slice()
  const boxes = []
  while (spots.length) {
    const c = [spots.pop()]
    for (let i = 0; i < c.length; i++) for (let j = spots.length - 1; j >= 0; j--) if (Math.abs(spots[j].x - c[i].x) <= 6 && Math.abs(spots[j].z - c[i].z) <= 6) c.push(spots.splice(j, 1)[0])
    const xs = c.map(q => q.x); const ys = c.map(q => q.y); const zs = c.map(q => q.z)
    boxes.push({ x1: Math.min(...xs) - 3, x2: Math.max(...xs) + 3, z1: Math.min(...zs) - 3, z2: Math.max(...zs) + 3, y1: Math.min(...ys) - 2, y2: Math.max(...ys) + 14 })
  }
  return boxes
}

// What was put down before the ledger: in an orchard (the only place a pillar of ours stands on a spot), cobblestone
// out in the open - it never lies on the surface there by itself - with nothing but air, leaves or more of it above.
// (ONCE, AND NEVER AGAIN: by its looks alone a hut of cobblestone somebody builds by home is ours too, and was on the list at the next boot. The old litter is found; from then on ours is what I wrote down when I set it: note)
function seed (bot) {
  // (and what I put back into the ground is ground: cobblestone in the hill's cut was on the list half an hour after it went in, 2026-12-25 10:31)
  for (const c of mem.get().scarsPut || []) if (ledger.delete(c)) dirty = true
  if (mem.get().homeSeeded) return 0
  let n = 0; const pts = infraPoints()
  for (const zb of orchardAreas()) {
    for (let x = zb.x1; x <= zb.x2; x++) for (let z = zb.z1; z <= zb.z2; z++) for (let y = zb.y1; y <= zb.y2; y++) {
      const b = world.at(bot, x, y, z)
      if (!b || b.name !== 'cobblestone' || ledger.has(k({ x, y, z })) || putBack({ x, y, z })) continue
      const up = world.at(bot, x, y + 1, z)
      const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const s = world.at(bot, x + dx, y, z + dz); return s && world.isAirish(s) })
      if (!open || !up || !(world.isAirish(up) || world.LEAF_RE.test(up.name) || up.name === 'cobblestone') || kept(bot, { x, y, z }, pts) || ours(x, y, z) || capsADrop(bot, { x, y, z })) continue
      ledger.set(k({ x, y, z }), { x, y, z, name: b.name, at: Date.now(), seeded: true }); n++
    }
  }
  // (each one said: an inferred owner - by shape and place, no record of the placing - must be findable if it is wrong; audit)
  if (n) { dirty = true; save(); log('litter', `found ${n} cobblestone of ours standing in the orchard: ${[...ledger.values()].filter(q => q.seeded && Date.now() - q.at < 5000).map(q => k(q)).join(' ')}`) }
  seedHome(bot, pts).catch(e => log('litter', `the look round home: ${e.message}`))
  return n
}
// AND ROUND HOME, what the ledger lost: cobblestone in the open - it lies nowhere on the surface here by itself - and earth or stone standing free on all four sides, as no ground does. Never in a place of ours (home, a pen, the farm: any zone but the
// orchard's) or by one, nor in anyone else's; near what a base's own list knows it is kept
const SEED_R = 72
const MINE_DOOR = 6 // (of the mine its way in alone: its one box round all levels goes up to the hillside, and 198 blocks on the slope under the castle read as the mine's)
// (in slices, the loop given back between them: 0.6 s in one piece on the scanned ground)
// (until a look finds nothing new: a block shut in by others of ours stands free only once those are on the list - 219 at one boot, 26 more at the next, 2026-12-25)
const wholeSeen = bot => { const h = mem.get().home; return [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]].every(([a, b]) => !!world.at(bot, h.x + a * SEED_R, h.y, h.z + b * SEED_R)) } // (every chunk of it here: a look at half the ground is not the last. Nor is one while there is work: old litter shows as its neighbours go)
const putBack = p => (mem.get().scarsPut || []).includes(k(p))
// (asked when nothing is left to do, once a day: the last block can go by another's hand than the tidy's - the pen's task, somebody passing - and no tidy ends after it)
let lookedOn = null
function lastLook (bot) { const d = today(bot); if ((mem.get().homeSeeded && mem.get().homeDrift) || lookedOn === d) return; lookedOn = d; if (mem.get().homeSeeded) driftOnce(bot).catch(e => log('litter', `the look for what hangs free: ${e.message}`)); else seed(bot) }
// (what waits for its hour or for health is work as well, out of pending() or not: the look of the evening is not the last while three blocks hang in the crowns)
function later (bot) { let n = 0; for (const q of ledger.values()) { if (!waits.has(q.x + ',' + q.z) || climbNow(bot) >= MAX_CLIMB || q.stuck || triesOf(bot, q) >= TRIES) continue; const b = world.at(bot, q.x, q.y, q.z); if (b && kin(b.name) === q.name) n++ } return n }
// WHAT HANGS FREE OF THE GROUND: earth or stone with nothing under any of it, joined to no ground - a stand of mine, or the rest of a hill I dug through. By the shape of the thing, not block by block: "open on all four sides" is a word on
//  a lone block, and 35 blocks in pairs and rows hung round the castle on no list (2026-12-25). A group with one crafted block in it, a build's cell, a place of ours or of somebody else's is theirs: all of it left
const ADRIFT = 12
const EARTH_RE = /^(dirt|coarse_dirt|grass_block|podzol|rooted_dirt|stone|cobblestone|andesite|diorite|granite|tuff|cobbled_deepslate|gravel)$/
const GROWS_RE = /^(short_grass|tall_grass|fern|large_fern|snow|dead_bush|leaf_litter|(cave_)?vines?(_plant)?|glow_lichen|hanging_roots|short_dry_grass|tall_dry_grass|bush|firefly_bush|sweet_berry_bush|wildflowers|pink_petals|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|brown_mushroom|red_mushroom|moss_carpet|sugar_cane)$|_tulip$|_eyeblossom$/ // (what grows by itself on earth)
function adrift (bot, p, also = null) { // (also: cells counted as earth that are open now - what a hole's fill would be, craters.prune)
  const l = [{ x: p.x, y: p.y, z: p.z }]; const seen = new Set([k(p)])
  for (let i = 0; i < l.length; i++) for (const [a, b, c] of SIX) {
    const q = { x: l[i].x + a, y: l[i].y + b, z: l[i].z + c }; const kq = k(q); if (seen.has(kq)) continue; seen.add(kq)
    const w = world.at(bot, q.x, q.y, q.z); if (!w) return null // (not loaded: what it hangs on is not known)
    if (also && also.has(kq)) { l.push(q); if (l.length > ADRIFT) return null; continue }
    if (!world.isSolid(w) || world.LEAF_RE.test(w.name) || world.LOG_RE.test(w.name)) { if ((b === 1 && /_sapling$|azalea$|^bamboo/.test(w.name)) || !(world.LEAF_RE.test(w.name) || world.LOG_RE.test(w.name) || GROWS_RE.test(w.name) || /^(cave_|void_)?air$/.test(w.name) || world.isLavaBlock(w) || world.isLiquidWater(w))) return null; continue } // (a sign, a banner, a rail, a ladder, a carpet on it: somebody's, and it would fall with the block)
    if (!EARTH_RE.test(w.name)) return null
    l.push(q); if (l.length > ADRIFT) return null
  }
  return l
}
async function driftLook (bot, pts) {
  const bd = require('./build'); const home = mem.get().home; const door = (mem.get().mine || {}).entrance; const j = bd.getJob(); if (!home || !j || !j.foundation) return 0
  const look = inSight(bot); const theirs = p => putBack(p) || move.inZone(p, 1, ['orchard', 'build']) || move.inForeign(p) || ours(p.x, p.y, p.z) || bd.othersWork(p, { mine: false }) || (door && world.dist3(p, door) < MINE_DOOR) || kept(bot, p, pts) || carries(bot, p)
  const got = []; const asked = new Set()
  await world.scanBlocks(bot, EARTH_RE, { point: new Vec3(home.x, home.y, home.z), maxDistance: SEED_R, count: MAX, filter: b => {
    const p = b.position; if (p.y < home.y - PIT || asked.has(k(p))) return false
    const u = world.at(bot, p.x, p.y - 1, p.z); if (!u || (world.isSolid(u) && !world.LEAF_RE.test(u.name) && !world.LOG_RE.test(u.name))) return false // (its lowest block has nothing under it)
    const g = adrift(bot, p); if (!g) return false
    for (const q of g) asked.add(k(q))
    if (g.some(theirs) || g.some(q => tooDeep(bot, q)) || !g.some(look)) return false
    for (const q of g) if (!ledger.has(k(q))) got.push(q)
    return false
  } })
  for (const q of got) ledger.set(k(q), { ...q, name: kin(world.at(bot, q.x, q.y, q.z).name), at: Date.now(), seeded: true })
  if (got.length) { dirty = true; save(); log('litter', `found ${got.length} blocks hanging free of the ground round home: ${got.map(k).join(' ')}`) }
  return got.length
}
// (ONE LOOK OF ITS OWN, whether the look round home is over or not: that one ended the day before this was written, and tied to it none of the 26 would ever have been seen. Done once with all the ground loaded: what hangs there later is
//  mine by the list or it is somebody else's)
let drifting = false
async function driftOnce (bot) {
  if (mem.get().homeDrift || drifting) return 0
  drifting = true
  try {
    const j = require('./build').getJob(); if (!j || !j.foundation || !wholeSeen(bot)) { log('litter', `the look for what hangs free waits: ${!j || !j.foundation ? 'no build loaded' : 'not all of the ground round home is loaded from here'}`); return 0 }
    const n = await driftLook(bot, infraPoints()); if (wholeSeen(bot)) mem.set('homeDrift', Date.now()); return n
  } finally { drifting = false }
}
async function seedHome (bot, pts) { let n = await driftOnce(bot); for (;;) { const f = await seedLook(bot, pts); if (f === null) { log('litter', 'the look round home waits: no build loaded, what stands here is not known'); return n } if (!f) { const w = pending(bot, mem.get().home, RADIUS).length + later(bot); const why = !wholeSeen(bot) ? 'not all of the ground round home is loaded from here' : w ? `${w} still to take` : null; if (!why) mem.set('homeSeeded', Date.now()); log('litter', why ? `the look round home was not the last: ${why}` : 'the last look round home: from now on only what I set down myself is mine'); return n } n += f; await new Promise(resolve => setImmediate(resolve)) } }
async function seedLook (bot, pts) {
  const bd = require('./build'); const look = inSight(bot); const home = mem.get().home; const door = (mem.get().mine || {}).entrance; const j = bd.getJob(); if (!home || !j || !j.foundation) return null // (no build loaded: what stands here is not known, nothing is guessed)
  const found = await world.scanBlocks(bot, /^(cobblestone|dirt|coarse_dirt|grass_block|podzol|andesite|diorite)$/, { point: new Vec3(home.x, home.y, home.z), maxDistance: SEED_R, count: MAX, filter: b => {
    const p = b.position; if (p.y < home.y - 8 || ledger.has(k(p)) || putBack(p)) return false
    if (move.inZone(p, 1, ['orchard', 'build']) || move.inForeign(p) || ours(p.x, p.y, p.z) || bd.othersWork(p, { mine: false }) || (door && world.dist3(p, door) < MINE_DOOR) || kept(bot, p, pts) || carries(bot, p)) return false
    const n = openSides(bot, p); if (n < (b.name === 'cobblestone' ? 1 : 4) || isGround(bot, { x: p.x, y: p.y, z: p.z, name: b.name })) return false
    // (green: only on a block that stands free itself, or on nothing - every knoll is a green block open on four sides)
    if (GREEN_RE.test(b.name)) { const u = world.at(bot, p.x, p.y - 1, p.z); if (!u || (world.isSolid(u) && !world.LEAF_RE.test(u.name) && !ledger.has(k(u.position)) && !(filler().test(u.name) && openSides(bot, u.position) === 4))) return false }
    // (under something: only a pillar's own next block, itself standing out - what the ground lies on is the ground's)
    const up = world.at(bot, p.x, p.y + 1, p.z); if (!up || (world.isSolid(up) && !world.LEAF_RE.test(up.name) && !(filler().test(kin(up.name)) && openSides(bot, up.position) >= 2))) return false
    return look(p) && !capsADrop(bot, p)
  } })
  for (const b of found) { const p = b.position || b; ledger.set(k(p), { x: p.x, y: p.y, z: p.z, name: kin(b.name), at: Date.now(), seeded: true }) }
  if (found.length) { dirty = true; save(); log('litter', `found ${found.length} blocks of ours standing round home: ${found.map(b => k(b.position || b)).join(' ')}`) }
  return found.length
}
// WHAT THE BUILD STANDS ON, whoever put it there: block on block up to a cell of it. The footing's scan took such a block for its ground and ends on it; taken away, the wall would hang and the scan want more
function carries (bot, p) {
  const j = require('./build').getJob(); if (!j || !j.index) return false
  for (let y = p.y + 1; y < p.y + 24; y++) { const c = j.index.get(p.x + ',' + y + ',' + p.z); if (c && !c.clear) return true; if (!world.isSolid(world.at(bot, p.x, y, p.z))) return false }
  return false
}
// the sides nothing but air, a plant or more of ours stands against
function openSides (bot, p) { return [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => { const q = { x: p.x + dx, y: p.y, z: p.z + dz }; const b = world.at(bot, q.x, q.y, q.z); return !!b && (!world.isSolid(b) || world.LEAF_RE.test(b.name) || ledger.has(k(q))) }).length }
// WHAT IS SEEN: a side in the open, or within a few steps of it through air - by the way anyone looks at it, not straight up. Asked for the sky over its own column, a tree's crown hid the pillar
// under it (113 blocks) and the castle's edge what stands on the slope below (222), 2026-12-25. Further in is a cave's dark, and the tidy has no business there. One look serves many blocks
const SIGHT_IN = 6
function inSight (bot) {
  const sky = new Map() // column -> the lowest height the sky reaches, crowns let through
  const thru = b => !world.isSolid(b) || world.LEAF_RE.test(b.name) || world.LOG_RE.test(b.name)
  const open = (x, y, z) => { const c = x + ',' + z; let l = sky.get(c); if (l === undefined || y < l.y) { if (l && l.shut) return false; if (l || world.openSky(bot, { x, y, z }, { throughTrees: true })) { let v = y; if (l) { for (v = l.y - 1; v >= y; v--) { const b = at(bot, x, v, z); if (!b || !thru(b)) { l.shut = true; return false } } l.y = y } else { l = { y }; sky.set(c, l) } return true } return false } return true }
  return p => {
    const seen = new Set([k(p)]); let q = [{ x: p.x, y: p.y, z: p.z }]
    for (let d = 0; d <= SIGHT_IN && q.length; d++) {
      const nx = []
      for (const c of q) for (const [a, e, f] of SIX) { const n = { x: c.x + a, y: c.y + e, z: c.z + f }; const kn = k(n); if (seen.has(kn)) continue; seen.add(kn); const b = at(bot, n.x, n.y, n.z); if (!b || (world.isSolid(b) && !world.LEAF_RE.test(b.name))) continue; if (open(n.x, n.y, n.z)) return true; nx.push(n) }
      q = nx
    }
    return false
  }
}
const at = world.at
// GROUND BY NOW, not litter: earth of ours let into the hillside (one side open at most), and what a tree or a sapling stands on
function isGround (bot, q) {
  // (through the earth between: a sapling's own block is green, and the dirt under that would have gone from beneath it)
  let up = world.at(bot, q.x, q.y + 1, q.z); for (let y = q.y + 2; y < q.y + 6 && up && (GREEN_RE.test(up.name) || filler().test(up.name)); y++) up = world.at(bot, q.x, y, q.z)
  if (up && (world.LOG_RE.test(up.name) || /_sapling$|^azalea$|^flowering_azalea$/.test(up.name))) return true
  return q.name !== 'cobblestone' && openSides(bot, q) <= 1
}

// The ledger's blocks still standing within `radius` of `from`.
// DEEP UNDER HOME, a pit's floor or a ravine's - 8 and more below its level - is out of sight and the ground of the day's falls. But a hillside goes down as well: on the slope west of the castle four blocks of ours stood
//  in plain view at y108 to y110 and were nobody's work for good (2026-12-25). There the ground round it lies no higher than the block itself, on most sides; in a pit it does
const PIT = 16
// (AND UNDER THE SKY as the block is, on dry ground: the floor of a cave beside a shaft lies level with it too)
function tooDeep (bot, p) {
  const h = mem.get().home; if (!h || p.y >= h.y - 8) return false
  if (p.y < h.y - PIT) return true
  let open = 0
  for (const [dx, dz] of [[6, 0], [-6, 0], [0, 6], [0, -6], [4, 4], [4, -4], [-4, 4], [-4, -4]]) for (let y = p.y + 3; y > p.y - 6; y--) {
    const b = world.at(bot, p.x + dx, y, p.z + dz); if (!b || world.isLavaBlock(b) || world.isWaterBlock(b)) break
    if (!world.isSolid(b) || world.LEAF_RE.test(b.name) || world.LOG_RE.test(b.name)) continue
    if (y <= p.y + 1 && world.openSky(bot, { x: p.x + dx, y: y + 1, z: p.z + dz }, { throughTrees: true })) open++
    break
  }
  return open < 5
}
function pending (bot, from, radius = RADIUS) {
  const out = []
  const mine = mem.get().mine
  // (litter is what is SEEN: a column of ours with rock over its top is underground - a cave's climb-out, an old mine's
  //  shaft - out of sight and no one's eyesore, and the tidy walked down to y84 in a cave for it and was killed there by a
  //  zombie in the dark, 2026-09-28. Judged by the column's top block: under the sky, or not the tidy's)
  const tops = new Map()
  for (const q of ledger.values()) { const kk = q.x + ',' + q.z; if (!tops.has(kk) || tops.get(kk) < q.y) tops.set(kk, q.y) }
  const seen = new Map()
  const cols = new Map(); for (const c of ledger.values()) { const ck = c.x + ',' + c.z; const l = cols.get(ck); if (l) l.push(c); else cols.set(ck, [c]) } const colOf = ck => cols.get(ck) || []
  // (and not deep under the base's level, sky or no sky: a pit or a ravine 8+ below home is seen from nowhere that matters
  //  and is the ground of the day's falls and deaths; audit)
  const look = inSight(bot)
  const visible = q => { const kk = q.x + ',' + q.z; if (!seen.has(kk)) seen.set(kk, !tooDeep(bot, { x: q.x, y: tops.get(kk), z: q.z }) && look({ x: q.x, y: tops.get(kk), z: q.z })); return seen.get(kk) }
  for (const q of ledger.values()) {
    if (from && world.dist3(q, from) > radius) continue
    if (!visible(q)) continue
    // (and the block itself as well as its column: the part of a pillar down a pit - 8+ under home's level - is out of
    //  sight too. Taken bottom-up, the tidy walked down to the pit's floor for it - y69, y65, the cave walks that killed the
    //  bot once, 2026-09-28 - and timed out; the part at the surface comes down from the surface)
    if (tooDeep(bot, q)) continue
    if (require('./pen').inPaddock(q)) continue // (the pen's own task: pen.clear)
    // (under our own mine's entrance - its shaft: the mine's, out of sight and out of reach from the surface; gather.inMineShaft)
    if (mine && mine.entrance && q.y < mine.entrance.y - 1 && world.dist2(q, mine.entrance) < 3) continue
    const b = world.at(bot, q.x, q.y, q.z)
    if (b && kin(b.name) === q.name && triesOf(bot, q) < TRIES && !ours(q.x, q.y, q.z) && !isGround(bot, q) && !carries(bot, q) && !(waits.has(q.x + ',' + q.z) && climbNow(bot) < MAX_CLIMB) && !stillStuck(bot, q, colOf)) out.push(q)
  }
  save()
  return out
}

// A cell to stand in beside a column, at its foot's level (a step up or down at most), off every column of ours, no drop
// beside it that hurts - the nearest to where the body is.
function standBeside (bot, low, any = false) { // (any: a stand in a hollow as well - never walked to: shutIn)
  const me = bot.entity.position; const l = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, -1, 1]) {
    if (!dx && !dz) continue
    const x = low.x + dx; const y = low.y + dy; const z = low.z + dz
    if (!world.standable(bot, x, y, z) || ledger.has(k({ x, y: y - 1, z }))) continue
    // (on ground, never on a crown's leaves: stood there, the leaf row stepped the body off onto the canopy, and the tower
    //  went up from each new spot - a three-block stair in the air by home, 2026-09-29)
    { const fb = world.at(bot, x, y - 1, z); if (!fb || world.LEAF_RE.test(fb.name)) continue }
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, x + ax + 0.5, y, z + az + 0.5) > world.SAFE_DROP)) continue
    const d = world.dist3({ x, y, z }, me)
    l.push({ x, y, z, d })
  }
  return nearestOpen(bot, l, any)
}

// A block of ours in the air (a stair a reflex left, a crown's stand): no stand at its own level, so the ground beside its
// column - the climb (climbTo: a pillar up to 4, then the reach) goes from there. Asked for "near" the block itself, the
// planner with no blocks to place hunted a way into mid-air for 30s a column - four columns timed out and one walk
// wandered down a cave to y87, the reported stairs left standing, 2026-09-30.
// How high a climb may be begun NOW: by the health and the hour (walled in, up and down again is a minute and a half)
function climbNow (bot) { return !tallClimbSafe(bot) ? LOW_CLIMB : world.ticksUntilNight(bot) >= 3600 ? MAX_CLIMB : OPEN_CLIMB }
function standUnder (bot, low, any = false, high = climbNow(bot)) {
  const me = bot.entity.position; const l = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (!dx && !dz) continue
    const x = low.x + dx; const z = low.z + dz
    // (the ground: down past air, leaves, logs AND our own blocks - a diagonal stair's next step stands in the neighbour
    //  column, and stopped on it the search never saw the ground under it; audit)
    let gy = null
    for (let y = low.y - 1; y > low.y - MAX_CLIMB - 6; y--) {
      const b = world.at(bot, x, y, z); if (!b || world.isWaterBlock(b)) break // (no stand in or under water)
      if (!world.isSolid(b) || world.LEAF_RE.test(b.name) || world.LOG_RE.test(b.name) || ledger.has(k({ x, y, z }))) continue
      gy = y; break
    }
    if (gy == null) continue
    const y = gy + 1
    const up = low.y - y - 4 // (the pillar it takes, the reach over it)
    if (up > high || y > low.y + 1) continue
    if (up > 0) { const zn = move.inZone({ x, y, z }); if (zn && !/^(orchard|base|farm)$/.test(zn.label)) continue } // (no tower goes up in the cane or the pen: towerUp says no there, and the walk was for nothing)
    // (a deeper fall than one to walk away from is no no: the last of the climb goes up inside walls - wallIn. The stand with the least of it comes first, below)
    const deep = up > LOW_CLIMB ? Math.max(0, fallRound(bot, x, y + up, z) - fallLeft(bot)) : 0
    // (at the surface: not under home's level less 8, and nothing over it but sky - leaves, logs and our own blocks aside
    //  (the stair itself may stand over it). A pit's stepped wall is ground too, and the walk went down into it; audit)
    const home = mem.get().home
    if (home && tooDeep(bot, { x, y, z })) continue
    { let roofed = false; for (let yy = y + 2; yy < y + 22 && !roofed; yy++) { const b = world.at(bot, x, yy, z); if (b && b.boundingBox === 'block' && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name) && !ledger.has(k({ x, y: yy, z }))) roofed = true } if (roofed) continue }
    if (!world.standable(bot, x, y, z) || ledger.has(k({ x, y: y - 1, z }))) continue
    { const fb = world.at(bot, x, y - 1, z); if (!fb || world.LEAF_RE.test(fb.name) || world.isWaterBlock(fb)) continue }
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, x + ax + 0.5, y, z + az + 0.5) > world.SAFE_DROP)) continue
    let crown = 0; for (let yy = y + 2; yy <= low.y - 3; yy++) { const b = world.at(bot, x, yy, z); if (b && !world.isAirish(b)) crown++ }
    const d = world.dist3({ x, y, z }, me) + (low.y - y) + crown * 4 + deep * 5 // (the least climb, then the nearest; a clear way up before one through a crown)
    l.push({ x, y, z, d })
  }
  return nearestOpen(bot, l, any)
}

// Is there a cell the walk "near it" could end in at all: ground within its 2 (goals.GoalNear), no tree's leaves or trunk, no block of ours. A lip or a roofed cell will
// do here - what the two stands above refuse. A block of ours on a tree's crown has leaves one under it, so it did not count as in the air, and the walk went
// for a place no ground leads to: the search ran out its 30s under the tree, column after column (41 walks to litter ran out of time on 2026-12-24)
function groundNear (bot, low) {
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -2; dy <= 2; dy++) {
    if (dx * dx + dy * dy + dz * dz > 4) continue
    const x = low.x + dx; const y = low.y + dy; const z = low.z + dz
    if (!world.standable(bot, x, y, z) || ledger.has(k({ x, y: y - 1, z }))) continue
    const fb = world.at(bot, x, y - 1, z); if (fb && !world.LEAF_RE.test(fb.name) && !world.LOG_RE.test(fb.name)) return true
  }
  return false
}

// A pillar of our own up to the reach of the block, and back down from on top after (climbDown), the column beside taken on
// the way down. Its blocks are litter like any tower's (towerUp notes them): a pillar the teardown missed is the next run's
// work, never lost.
// (no 4-block cap: a mega fell's 22-high pillar and a climb-out's column stood for days "out of reach from the ground", the
//  tidy's backlog 48 -> 70 and growing, 2026-10-07. Bounded instead by the column itself - each rise only with a solid block
//  beside the new feet or head: the column we climb beside walls the tower, never a 1-wide tower in open air - and MAX_CLIMB)
// (a hard 16: the 22-high mega-fell pillars come down by the felling's own way down now; audit)
const MAX_CLIMB = 22 // (past a fall to walk away from only walled in: wallIn)
const OPEN_CLIMB = 13
const REACH = act.ARM // (asked and dug with the same)
const LOW_CLIMB = 4
// A TALL CLIMB FOR HOUSEKEEPING only with nothing to fear: the tower stands beside the column it takes, and the way down
// takes that wall away - a knockback near the top is a fall. Past LOW_CLIMB only by day with time left, near full health,
// armoured, no hostile within 16 and no shooter in sight within 24 (audit 2026-10-07)
function tallClimbSafe (bot) {
  const reflex = require('./reflex'); const inv = require('./inventory')
  if (world.phase(bot) !== 'day' || world.ticksUntilNight(bot) < 2400) return false
  if (bot.health < Math.max(18, reflex.hurtLine() + 6) || inv.armorPoints(bot) < 8) return false
  if (reflex.hostiles(16).some(h => h.e.name !== 'bat')) return false
  return !reflex.hostiles(24).some(h => reflex.shoots(h.e) && reflex.canSee(h.e))
}
// HOW FAR A FALL MAY GO off a pillar in the open: ten of health stay after it (all but the first three blocks hurt). Measured from where I stand to the ground round it, not by the pillar's own height: on the slope under the
// castle one of 16 had 20 under it. 14 blocks of ours hung 13 to 20 up with nothing beside them to climb along (2026-12-25)
function fallLeft (bot) { return Math.floor(bot.health - 10 + world.SAFE_DROP) }
function fallRound (bot, x, y, z) { let f = 0; for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) if (dx || dz) f = Math.max(f, world.dropAt(bot, x + dx + 0.5, y, z + dz + 0.5)); return f }
// (a climb stops the moment danger comes: a hostile within 16, or a hit in the last 3s - straight down by climbDown)
function climbDanger () { const reflex = require('./reflex'); const lh = reflex.lastHurt(); return reflex.hostiles(16).some(h => h.e.name !== 'bat') || (!!lh && Date.now() - lh.at < 3000) }
// is this a hollow with no step out of it: a pocket of few stands on foot, and no door or gate of wood
function shutIn (bot, from = null, max = 150, put = null) { // (put: a cell about to be filled - no way through it. 150: the pocket east of the castle has 71 stands and no way up, the hollows under it up to 126)
  const s = from || world.feetPos(bot); const seen = new Set([k(s)]); const q = [s]
  while (q.length && seen.size < max) {
    const c = q.pop()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (let dy = 1; dy >= -world.SAFE_DROP; dy--) {
      const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; if (dy === 0) { const g = world.at(bot, n.x, n.y, n.z); if (g && /_(door|fence_gate)$/.test(g.name) && g.name !== 'iron_door') return false }
      if (seen.has(k(n)) || (put && n.x === put.x && n.z === put.z && (n.y === put.y || n.y + 1 === put.y)) || !world.standable(bot, n.x, n.y, n.z)) continue
      if (dy === 1 && world.isSolid(world.at(bot, c.x, c.y + 2, c.z))) continue // (no head room for the jump)
      if (dy < 0 && [0, 1].some(e => world.isSolid(world.at(bot, n.x, c.y + e, n.z)))) continue
      seen.add(k(n)); q.push(n)
    }
  }
  return seen.size < max
}
// (the nearest first, the first one with a way back: one search a column as a rule, not one a stand)
// (and by the cells my feet get to and back from, where those are known: a stand with a way OUT is not one with a way in - the walk to the nearest ended in noPath three days running while another stood open, 2026-12-25)
function nearestOpen (bot, l, any) { const c = l.sort((a, b) => a.d - b.d).find(q => any || (feet ? feet.has(k(q)) : !shutIn(bot, q))); return c ? { x: c.x, y: c.y, z: c.z } : null }
let feet = null // the ground I can walk to and back, craters.footReach: asked at the start of a tidy and after a walk that failed. null: not known, each stand is asked for its way out
// ANY GROUND OF MINE WITHIN THE ARM THAT SEES IT, where none lies right by the column: four away and level with it is a stand as well
function standInView (bot, q) {
  if (!feet) return null
  const l = []; const R = Math.ceil(REACH)
  for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) for (let dy = -R - 1; dy <= R - 1; dy++) {
    if (!dx && !dz) continue // (over it or under it: the block I stand on, or one that comes down on me)
    const s = { x: q.x + dx, y: q.y + dy, z: q.z + dz }
    if (!feet.has(k(s)) || Math.hypot(dx, dz, dy + 1.12) > REACH - 0.1 || tooDeep(bot, s) || !world.standable(bot, s.x, s.y, s.z) || ledger.has(k({ x: s.x, y: s.y - 1, z: s.z }))) continue
    { const fb = world.at(bot, s.x, s.y - 1, s.z); if (!fb || world.LEAF_RE.test(fb.name)) continue }
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, s.x + ax + 0.5, s.y, s.z + az + 0.5) > world.SAFE_DROP)) continue
    let clear = true
    for (let i = 1; i < 40 && clear; i++) { const t = i / 40; const c = { x: Math.floor(s.x + 0.5 - dx * t), y: Math.floor(s.y + 1.62 + (q.y + 0.5 - s.y - 1.62) * t), z: Math.floor(s.z + 0.5 - dz * t) }; if (c.x === q.x && c.y === q.y && c.z === q.z) break; const b = world.at(bot, c.x, c.y, c.z); if (!b || b.boundingBox === 'block') clear = false }
    if (clear) l.push({ ...s, d: world.dist3(s, bot.entity.position) })
  }
  return nearestOpen(bot, l, false)
}
let climbed = []
// WALLED IN, the last of a tall climb: four blocks round the feet on every level where the fall beside the pillar is more than I walk away from. A knock lifts a body less than a block, so one high holds it; the
//  first round hangs on the pillar's own top block, each next stands on the last. Twenty blocks of ours hung 14 to 21 up, out of any pillar's reach (2026-12-25). Taken in again on the way down, level by level (unwall)
let walls = []
let wallRefused = false // (a wall's cell in a zone that lets nothing in: the ground's own word on the climb. A place that failed or a pack run empty is not)
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const isWall = b => !!b && b.boundingBox === 'block' && world.isSolid(b)
function fillerKinds (bot) { const t = new Map(); for (const i of require('./inventory').items(bot)) if (filler().test(i.name)) t.set(i.name, (t.get(i.name) || 0) + i.count); return t }
const fillerCount = bot => [...fillerKinds(bot).values()].reduce((a, n) => a + n, 0)
async function wallIn (bot) {
  const f = bot.entity.position.floored(); wallRefused = false; const p0 = bot.entity.position
  if (Math.max(Math.abs(p0.x - f.x - 0.5), Math.abs(p0.z - f.z - 0.5)) > 0.19) await act.centre(bot).catch(() => {}) // (the hitbox over the edge is in the wall's cell: refused)
  for (const [dx, dz] of SIDES) for (const y of [f.y - 1, f.y]) {
    const q = { x: f.x + dx, y, z: f.z + dz }
    if (isWall(world.at(bot, q.x, f.y, q.z)) || isWall(world.at(bot, q.x, y, q.z))) continue
    if (climbDanger()) return false
    { const zn = move.inZone(q); if (zn && !/^(orchard|base|farm)$/.test(zn.label)) { wallRefused = true; return false } }
    const kinds = [...fillerKinds(bot).entries()].sort((a, b) => b[1] - a[1]); if (!kinds.length) return false
    if (!await act.place(bot, q, kinds[0][0], { noWalk: true, timeoutMs: 4000, allowZones: ['orchard', 'base', 'farm'] }).catch(() => false) && !isWall(world.at(bot, q.x, y, q.z))) return false // (landed late, said no: it stands, and it is mine)
    walls.push(q); note(bot, q, kinds[0][0])
  }
  return SIDES.every(([dx, dz]) => isWall(world.at(bot, f.x + dx, f.y, f.z + dz)))
}
// (standing at a level: the walls over the feet's own go - they hold nobody any more; and at the lowest walled level all that is left, the fall from there is one to walk away from)
async function unwall (bot) {
  if (!walls.length || climbDanger()) return // (danger: straight down; what stays is on the ledger)
  const fy = Math.floor(bot.entity.position.y + 0.01); const base = Math.min(...walls.map(q => q.y)) + 1
  for (const q of walls.slice().sort((a, b) => b.y - a.y)) {
    if (!(q.y > fy || fy <= base) || !act.reach(bot, q, REACH)) continue
    if (await act.dig(bot, new Vec3(q.x, q.y, q.z), { noWalk: true, reachMax: REACH, timeoutMs: 8000, allowZones: ['orchard', 'base', 'farm'] }).catch(() => false)) walls = walls.filter(w => w !== q)
  }
}
async function climbTo (bot, q, shouldStop) {
  const gather = require('./gather')
  // (why it stopped short, or null: { why, ground: true } when the ground itself said no - the column's verdict, markStuck)
  const cap = tallClimbSafe(bot) ? MAX_CLIMB : LOW_CLIMB
  for (let i = 0; !act.reach(bot, q, REACH) && bot.entity.position.y < q.y; i++) {
    if (i >= cap) { if (cap < MAX_CLIMB) log('litter', `${q.name || 'block'} at ${k(q)} left: too tall to climb safely now (hp ${Math.round(bot.health)}, ${world.phase(bot)}, the ${LOW_CLIMB}-block climb)`); return { why: 'too tall to climb', ground: cap === MAX_CLIMB } }
    if (shouldStop && shouldStop()) return { why: 'stopped' }
    if (climbDanger()) { log('litter', `the climb stopped at ${k(bot.entity.position.floored())}: danger (a hostile near, or hurt) - straight down`); return { why: 'danger' } }
    // (one pillar, straight: each step from the top of the last - a body moved off it (a reflex, a push) began a new pillar
    //  beside the old one each time, a stair in the air; stopped there, what it raised comes down with climbDown)
    // (off it = in ANOTHER column only: a tower whose block went in after the jump came down left the body a block under its
    //  "top", and "moved off its pillar" ended every climb at the same slope columns since 01:12, 2026-10-07 - the next
    //  tower from where it stands goes on)
    const top = climbed[climbed.length - 1]; const me = bot.entity.position
    if (top && (Math.floor(me.x) !== top.x || Math.floor(me.z) !== top.z)) { log('litter', `the climb stopped: moved off its pillar at ${k(top)} (standing at ${k(me.floored())})`); return { why: 'moved off its pillar' } }
    // (THE LOW CLIMB NEEDS NO WALL: a one-wide pillar of four is what any player puts up, and its fall is no hurt worth the name. 31 blocks of ours hung over the slope, given up for good
    //  on the open air beside the first step, 2026-12-25)
    // (higher with nothing beside it: only while the fall from the next step is one to walk away from. At full health that is the ground's own word)
    // (one block beside me is no wall on the other three sides: past the fall I walk away from it is walls all round, whatever stands there)
    if (i >= LOW_CLIMB) { const f = fallRound(bot, Math.floor(me.x), Math.floor(me.y + 0.01) + 1, Math.floor(me.z)); if (f > fallLeft(bot) && !await wallIn(bot)) { if (climbDanger()) return { why: 'danger' }; const why = `open air beside the tower at ${k(me.floored())}, ${f} to fall, and no walls round me (${fillerCount(bot)} blocks left)`; log('litter', `the climb stopped: ${why}`); return { why, ground: wallRefused } } }
    // (A BLOCK OF OURS OVER THE HEAD is one more to take, no end of the climb: cobblestone two up ended it on the first step, 2026-12-25)
    { const h = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01) + 2, z: Math.floor(me.z) }; const hb = world.at(bot, h.x, h.y, h.z)
      if (hb && !world.isAirish(hb) && (ledger.has(k(h)) || world.LEAF_RE.test(hb.name)) && !ours(h.x, h.y, h.z) && !carries(bot, h) && !kept(bot, h) && !capsADrop(bot, h)) await act.dig(bot, new Vec3(h.x, h.y, h.z), { noWalk: true, reachMax: REACH, timeoutMs: 8000, allowZones: ['orchard', 'base', 'farm'] }).catch(() => false) }
    if (!await gather.towerUp(bot, { allowZones: ['orchard', 'base', 'farm'], onPlaced: c => climbed.push(c) })) { const tw = gather.towerWhy(); if (tw) log('litter', `the climb stopped at ${k(bot.entity.position.floored())}: ${tw}`); return { why: tw || 'the tower did not rise', ground: /^no head room/.test(tw || '') && !climbed.length } }
    // (and at once on the new level: the top one is where I stand the longest)
    { const c = bot.entity.position.floored(); if (climbed.length > LOW_CLIMB && fallRound(bot, c.x, c.y, c.z) > fallLeft(bot) && !await wallIn(bot)) { if (climbDanger()) return { why: 'danger' }; log('litter', `the climb stopped: no walls round me at ${k(c)}`); return { why: 'no walls round me up there', ground: wallRefused } } }
  }
  return null
}
async function climbDown (bot, onLevel = null) {
  // (ours = the ledger's, not only this climb's list: a body nudged off the list's own top stopped the descent at once and
  //  stood on the pillar's top, "stuck ... no way to jiggle", until the escape's descent took it down, 2026-09-30; audit)
  const ours = c => climbed.some(p => p.x === c.x && p.y === c.y && p.z === c.z) || ledger.has(k(c))
  // (the one descent - gather.climbDownPillar: each drop onto the next solid within 3, never onto lava or into water)
  const level = async () => { if (onLevel) await onLevel(); await unwall(bot) }
  if (climbed.length) await require('./gather').climbDownPillar(bot, ours, { allowZones: ['orchard', 'base', 'farm'], max: MAX_CLIMB + 8, onLevel: level, onDug: c => { climbed = climbed.filter(p => !(p.x === c.x && p.y === c.y && p.z === c.z)) } })
  climbed = []; walls = []
}

// Take them down: the nearest column first, top-down, from the ground beside it (the highest a stand reaches). A block
// out of reach from the ground stays in the ledger and is said.
async function tidy (bot, { from, radius = RADIUS, shouldStop } = {}) {
  prune(bot); feet = await require('./craters').footReach(bot)
  let removed = 0; let left = 0; let homed = false
  const done = new Set()
  // (a run is a batch of COLUMNS, not the whole backlog: a 116-column seed would eat whole days - the rest next gap)
  for (let guard = 0; guard < COLUMNS_A_RUN; guard++) {
    if (shouldStop && shouldStop()) break
    // (in a hollow to begin with - a fall, a finish under the rim: home first, before a walk that must fail and its escape opens a wall)
    if (!homed && shutIn(bot)) { homed = true; const home = mem.get().home; log('litter', `in a hollow at ${k(bot.entity.position.floored())} with no way out on foot - home first`); if (!home || !(await move.travel(bot, home, { range: 3, shouldStop, label: 'out of the hollow' })).ok) break; continue }
    const me = bot.entity.position
    const todo = pending(bot, from || me, radius).filter(q => !done.has(`${q.x},${q.z}`))
    if (!todo.length) break
    todo.sort((a, b) => world.dist3(a, me) - world.dist3(b, me))
    const t = todo[0]
    done.add(`${t.x},${t.z}`)
    const col = todo.filter(q => q.x === t.x && q.z === t.z).sort((a, b) => b.y - a.y)
    const low = col[col.length - 1]
    // (no stepping stones of its own on the way: each one was litter for the next run - 19 pending became 26 taken down)
    // (a stand on the column's own ground, beside it: GoalNear let the planner stop on the ledge above it, a 4-block drop at
    //  the lip, and the bot slipped off twice digging from there - audit 2026-09-28. None such: near it, as before)
    // (AND ONE WITH A WAY BACK ON FOOT: a hollow under the castle's edge is dropped into and not walked out of - five blocks of the hill went for the escape out of one, 2026-12-25 09:51. 25 of 116 columns had no other
    //  stand, all but one of them under the castle: left, said)
    const stand = standBeside(bot, low) || standUnder(bot, low) || standInView(bot, low)
    if (!stand && (standBeside(bot, low, true) || standUnder(bot, low, true))) { left += col.length; for (const q of col) addTry(bot, q); markStuck(bot, col, feet ? 'no ground I can walk to sees it' : 'its only ground is a hollow with no way out on foot', feet ? today(bot) : null); continue }
    // (A STAND THERE IS, for a climb that is not begun at this hour or this hurt: that is no word on the ground. Marked as one it stood until a block changed there - y137, 3400 ticks to night, 2026-12-25)
    if (!stand && climbNow(bot) < MAX_CLIMB && standUnder(bot, low, false, MAX_CLIMB)) { log('litter', `the column at ${k(low)} waits: too high to begin on now (hp ${Math.round(bot.health)}, ${world.ticksUntilNight(bot)} ticks to night)`); left += col.length; waits.add(low.x + ',' + low.z); continue }
    // (no stand, and the column is in the air or on a tree's crown: "near it" is a hunt for a way into mid-air - left this run, said)
    if (!stand && (act.fallBelow(bot, low) > world.SAFE_DROP || !groundNear(bot, low))) { log('litter', `no ground within a climb of the column at ${k(low)} - left this run`); left += col.length; for (const q of col) addTry(bot, q); markStuck(bot, col, 'no ground within a climb of it'); continue }
    // (AND NO DIGGING ON THE WAY: a walk begun under the castle's edge has its zone's leave to dig its way out, and went up through what the footing stands on; another cut a stair of 17 blocks through
    //  the hill down to one cobblestone, 2026-12-25. Tidying leaves no hole behind it)
    // (the blocks for the pillar and its walls in the pack before the walk: run out of them half way up, it was all for nothing)
    if (stand) {
      // (counted by the fall at the top, not the climb: on a slope twelve up can be twenty over what lies beside it)
      const up = col[0].y - stand.y - 3; const high = up > LOW_CLIMB ? Math.max(0, Math.min(40, fallRound(bot, stand.x, stand.y + up, stand.z)) - fallLeft(bot)) : 0
      const need = high ? up + 4 * (high + 2) + 4 : 0
      for (const n of ['cobblestone', 'andesite', 'diorite', 'granite', 'dirt']) { const lack = need - fillerCount(bot); if (lack <= 0) break; if (!filler().test(n)) continue; const have = Math.min(lack, require('./base').bankCount(n) || 0); if (have > 0) await require('./base').withdraw(bot, n, have).catch(() => 0) }
      // (and a pickaxe that lasts up and down again: worn out up there each block of the way down is by hand, longer than the descent waits for one)
      const why = fillerCount(bot) < need ? `${need} blocks for the pillar and its walls, ${fillerCount(bot)} to be had` : need && !await require('./craft').keepTool(bot, 'pickaxe', { minUses: need + col.length + 4, shouldStop }) ? 'no pickaxe to last the climb and the way down' : null
      if (why) { log('litter', `the column at ${k(low)} waits: ${why}`); left += col.length; for (const q of col) addTry(bot, q); dirty = true; continue } // (a try of the day: or the tidy is chosen again and again for it)
    }
    const r = await move.goTo(bot, stand ? new goals.GoalBlock(stand.x, stand.y, stand.z) : new goals.GoalNear(low.x, low.y, low.z, 2), { timeoutMs: 30000, place: false, dig: false, allowZones: ['orchard', 'base', 'farm'], label: 'to litter' })
    const miss = () => { for (const q of col) addTry(bot, q); dirty = true }
    // (shut in a hollow I dropped into: it says nothing of the column. Out the way every walk home goes, and on from there)
    if (!r.ok && !act.reach(bot, low, REACH) && shutIn(bot)) { const home = mem.get().home; log('litter', `in a hollow at ${k(bot.entity.position.floored())} with no way out on foot - home first`); left += col.length; if (!home || !(await move.travel(bot, home, { range: 3, shouldStop, label: 'out of the hollow' })).ok) break; continue }
    // (only a verdict counts against a column: a walk cut by dusk, a creeper or the operator says nothing of it - audit)
    if (!r.ok && !act.reach(bot, low, REACH)) { left += col.length; if (move.isVerdict(r)) { feet = await require('./craters').footReach(bot); miss(); if (walkMissed(bot, col) >= WALKS) markStuck(bot, col, `${WALKS} walks to it failed (${r.why})`) } continue } // (THE WALK'S WORD AS WELL AS THE CLIMB'S: counted for the day alone, the same 15 blocks by the castle's edge took five minutes of 30s walks on every idle day - seven runs of it, 2026-12-24)
    const leftBefore = left
    const pts = infraPoints()
    let climbStop = null // (the column's climb said no once: never asked again for each block over it - one line nine times in a ms)
    for (const q of col) {
      const feet0 = k(world.feetPos(bot))
      // (a pickaxe in hand for every block, the one rule - craft.keepTool: with it worn out mid-tidy, cobble went by hand,
      //  10-50s a block and nothing dropped, 2026-09-28. None to be had: the tidy stops, the tools come first)
      // (UP A TOWER no walk to a chest for one, and what is left of it is the way down's: down first. The return below left me standing up there)
      if (climbed.length) { if (!require('./inventory').bestTool(bot, 'pickaxe', climbed.length + walls.length)) { log('litter', `${q.name} at ${k(q)} left: what the pickaxe has left is for the way down`); left++; continue } } else if (!await require('./craft').keepTool(bot, 'pickaxe', { shouldStop })) { log('litter', 'no pickaxe - the tidy waits for one'); save(); return removed }
      // (the chests are a walk away: back to the stand after it. From where it stood the climb went up ten blocks beside the house, 45 from the block it was for, and that block was given up for it, 2026-12-25 10:16)
      // (or a few steps: the table it was made on picked up again. The climb goes up from where the feet are; audit)
      if (!act.reach(bot, q, REACH) && stand && (k(world.feetPos(bot)) !== feet0 || Math.hypot(bot.entity.position.x - q.x - 0.5, bot.entity.position.z - q.z - 0.5) > 5)) {
        climbed = [] // (a pillar left behind is on the ledger: another run's)
        const b = await move.goTo(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), { timeoutMs: 60000, place: false, dig: false, allowZones: ['orchard', 'base', 'farm'], label: 'back to litter', shouldStop })
        if (!b.ok) { left++; continue }
      }
      // (a stepping stone can become a light's post or a water's edge after it was noted: asked again at the dig, and let go)
      { const why = kept(bot, q, pts) ? 'a light post, a water edge or infrastructure' : capsADrop(bot, q) ? 'a lid - taken out it opens a drop' : null
        if (why) { log('litter', `${q.name} at ${k(q)} let go: ${why}`); ledger.delete(k(q)); dirty = true; continue } }
      // (above the reach from the ground - a stand of ours left on a tree's crown, 8 up: up to it the way a player does, a
      //  pillar of our own beside it, then that pillar down from on top. From the ground only, such blocks stood for good -
      //  the cobble on the spruce tops the operator asked about, 2026-09-28)
      if (!act.reach(bot, q, REACH) && q.y > bot.entity.position.y) { if (climbStop) { left++; continue } climbStop = await climbTo(bot, q, shouldStop) }
      // (danger while up our tower: nothing more up here - straight down, climbDown below)
      if (climbed.length && climbDanger()) { left++; continue }
      if (!act.reach(bot, q, REACH)) { left++; continue }
      if (walls.length && q.y <= Math.floor(bot.entity.position.y + 0.01)) { left++; continue } // (it walls me in: on the way down, takeOnTheWay)
      // (a block in the air - a stair, a crown's stand, a walk's BRIDGE over a gully - only from a floor that is not litter:
      //  real ground, or this run's own tower (climbDown takes it). Stood on the bridge's span, the far blocks dug first
      //  would leave the body on what remains over the drop, its way back gone - audit 2026-09-29)
      if (act.fallBelow(bot, q) > world.SAFE_DROP) {
        const me2 = bot.entity.position; const fl = { x: Math.floor(me2.x), y: Math.floor(me2.y - 0.01), z: Math.floor(me2.z) }
        if (ledger.has(k(fl)) && !climbed.some(c => c.x === fl.x && c.y === fl.y && c.z === fl.z)) { log('litter', `${q.name} at ${k(q)} left this run: in the air, and the stand is on litter of ours (${k(fl)})`); left++; continue }
      }
      if (await act.dig(bot, new Vec3(q.x, q.y, q.z), { noWalk: true, reachMax: REACH, timeoutMs: 8000, allowZones: ['orchard', 'base', 'farm'] }).catch(() => false)) removed++; else { left++; if (climbed.length) log('litter', `${q.name} at ${k(q)} not taken from up here (${k(bot.entity.position.floored())}): ${act.lastDigWhy() || 'the dig failed'}`) }
    }
    // (on the way down our tower: the column's blocks still standing, each as it comes in reach - those under the top that
    //  were out of reach from up there; counted back off `left`)
    const takeOnTheWay = async () => {
      if (climbDanger()) return // (danger: straight down, the column left for the next run)
      for (const q of col) {
        const b = world.at(bot, q.x, q.y, q.z)
        if (!b || world.isAirish(b) || !ledger.has(k(q)) || !act.reach(bot, q, REACH)) continue
        if (walls.length && q.y <= Math.floor(bot.entity.position.y + 0.01)) continue // (it walls me in as well: once I am under it)
        if (kept(bot, q, pts) || capsADrop(bot, q)) continue
        if (await act.dig(bot, new Vec3(q.x, q.y, q.z), { noWalk: true, reachMax: REACH, timeoutMs: 8000, allowZones: ['orchard', 'base', 'farm'] }).catch(() => false)) { removed++; if (left > leftBefore) left-- }
      }
    }
    await climbDown(bot, climbed.length ? takeOnTheWay : null)
    if (left > leftBefore) miss()
    // (its ground reached, and the ground itself refused the climb: the column's verdict until that ground changes)
    if (left > leftBefore && climbStop && climbStop.ground) markStuck(bot, col, climbStop.why)
    await act.collectDrops(bot, { radius: 5, maxMs: 3000, dig: false, place: false }).catch(() => {}) // (no digging for what fell either)
  }
  save()
  if (!mem.get().homeSeeded && !pending(bot, from || bot.entity.position, radius).length) seed(bot) // (all done: the last look by looks alone, and the end of it)
  const gaveUp = [...ledger.values()].filter(q => triesOf(bot, q) >= TRIES).length
  if (gaveUp) log('litter', `${gaveUp} block${gaveUp > 1 ? 's' : ''} of ours given up on for today (out of reach twice)`)
  if (removed || left) log('litter', `took down ${removed} block${removed === 1 ? '' : 's'} of ours${left ? `, ${left} left (out of reach from the ground)` : ''}`)
  return removed
}

module.exports = { adrift, install, prune, lastLook, shutIn, forget: p => { if (ledger.delete(k(p))) { dirty = true; save() } }, note, seed, pending, tidy, capsADrop, markStuck, has: p => ledger.has(k(p)), size: () => ledger.size }
