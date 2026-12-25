'use strict'
// The mine: one staircase down from near home to a working level, then a serpentine 1x2 tunnel.
// Cobblestone, coal and iron all come out of the same tunnel. Every cell is checked for fluids
// before it is opened; ores visible in the walls are taken; torches keep the tunnel lit.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const base = () => require('./base')
const craft = () => require('./craft')

const LEG_LEN = 40
// the tunnel is 3 wide (openTunnelCell): a leg shifts 4 over, a wall of one between it and the last - shifted 3, the new
// leg ran against the old one and "walled up 3 cave openings" every step: our own tunnel, a third of the cobble put back
const SHIFT = 4
const WANT_ORES = /^(coal_ore|deepslate_coal_ore|iron_ore|deepslate_iron_ore|diamond_ore|deepslate_diamond_ore)$/ // what the bot uses: fuel/torches, iron gear, diamonds (copper/gold/redstone/lapis only filled the pack)
const DIRS = [{ x: 1, z: 0 }, { x: 0, z: 1 }, { x: -1, z: 0 }, { x: 0, z: -1 }]

function V (p) { return new Vec3(p.x, p.y, p.z) }

function fluidAround (bot, p, skip) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const q = { x: p.x + dx, y: p.y + dy, z: p.z + dz }
    if (skip && skip(q)) continue
    const b = world.at(bot, q.x, q.y, q.z)
    if (!b) return 'unknown'
    if (world.isLavaBlock(b)) return 'lava'
    if (world.isWaterBlock(b)) return 'water'
  }
  return null
}

// Pick a mine entrance: dry, standable ground HOME_CLEAR-96 blocks from home, outside protected zones.
// Would a staircase from p heading dir run near a place that has killed us underground, or under a
// protected build? (checked 70 blocks along the way)
function pathBad (p, dir) {
  // (underground by home's own level, not a fixed y60: home at y119, the caves' deaths at y62-75 never counted and a site
  //  beside the skeleton's cave could be chosen once diedInMine stopped counting deaths before a mine; audit 2026-10-03)
  // (a day's deaths, not every one there ever was: thirty deaths over the weeks shut every route near home - the cave
  //  that killed is a cave of the last day, and diedInMine's own memory is three hours; 2026-10-03)
  const deaths = (mem.get().deaths || []).filter(d => d.cause !== 'void' && d.y < ((mem.get().home || {}).y ?? 64) - 8 && Date.now() - (d.t || 0) < 24 * 3600000)
  for (let k = 0; k <= 70; k += 4) {
    const q = { x: p.x + dir.x * k, z: p.z + dir.z * k }
    if (deaths.some(d => world.dist2(d, q) < 24)) return true
    if (underOwnZone(q)) return true
    // (nor through someone else's place, under it or into it: a tunnel at y15 ran into a player's lit strip mine 110 blocks
    //  east, the guard refused every block round it and the mine was "boxed in" and given up, 2026-10-03)
    if ((mem.get().foreignBases || []).some(b => q.x >= b.x1 - 8 && q.x <= b.x2 + 8 && q.z >= b.z1 - 8 && q.z <= b.z2 + 8)) return true
  }
  return false
}
// (the given-up sites that still count: danger for ever, the rest three days - an old record without a day is old,
//  unless a death lies within 16 of it: three of the twelve were mines it died in, recorded before danger was; audit)
function badMinesNow (bot) {
  let dn = null; try { dn = require('./day').dayNo(bot) } catch {}
  const deaths = (mem.get().deaths || []).filter(d => d && d.cause !== 'void' && d.x != null)
  return (mem.get().badMines || []).filter(bm => bm.danger || (bm.day != null ? dn != null && dn - bm.day < 3 : deaths.some(d => world.dist2(d, bm) < 16)))
}
const ENTRANCE_R = 96
// HOME'S GROUNDS for a mine: no stair or tunnel cell within this of home - and so no entrance either. ONE number: the
// entrance rings began at 10 while the stairs refused anything under 24, and every mine sited 16 from home was abandoned
// at its first step, two a day, the night's mining lost (2026-10-03)
const HOME_CLEAR = 24
const ORE_TUNE_R = 64 // (the ore band's tuning never walks past this: a 90-block site over a 10-block one for a better level is no bargain; audit)
function chooseEntrance (bot, oreLv = null) {
  const home = mem.get().home || world.feetPos(bot)
  const levelFor = y => oreLv != null ? Math.min(oreLv, y - 8) : levelOf(y)
  // rings out to 64 blocks, every stair direction: the nearest spot whose staircase stays clear of known death
  // sites and protected builds (one direction from a 10-30 ring left "no safe spot" in cave country)
  let bestOre = null
  // (out to 96 when nothing nearer will do: deaths, given-up sites and someone else's places round home left "no safe spot"
  //  within 64, and no iron at all, 2026-10-03)
  for (let r = HOME_CLEAR; r <= ENTRANCE_R; r += 6) {
    const found = []
    for (let a = 0; a < 16; a++) {
      const x = Math.round(home.x + Math.cos(a * Math.PI / 8) * r)
      const z = Math.round(home.z + Math.sin(a * Math.PI / 8) * r)
      const gy = world.groundY(bot, x, z, Math.floor(home.y) + 16)
      if (gy == null) continue
      const y = gy + 1
      if (!world.standable(bot, x, y, z)) continue
      // (nor on the home grounds: a stairwell by the farm was a hole in the yard, on the walk home, dug at night)
      if (move.inZone({ x, y, z }, 6) || underOwnZone({ x, z }) || require('./gather').onGrounds({ x, y, z })) continue
      if (world.waterNear(bot, { x, y, z }, 4, -3, 1) || world.lavaNear(bot, { x, y: y - 2, z }, 3)) continue
      // (never on the LIP of a drop: an entrance on the rim of an 11-deep pit was walked at from its far side every trip - the
      //  planner's best partial path ended on a pillar in the pit, "can't reach the mine face" three times, 2026-10-05; and a
      //  stair begun beside a drop opens into it)
      if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => world.dropAt(bot, x + dx + 0.5, y, z + dz + 0.5) > world.SAFE_DROP)) continue
      // (and never one whose straight way from home crosses a drop - the pit between them was the walk's dead end: a few dips
      //  allowed, more than two samples below a safe drop is a crossing; audit)
      { const n = Math.ceil(world.dist2(home, { x, z })); let bad = 0
        for (let i = 1; i < n && bad <= 2; i++) { const t = i / n; const gy = world.groundY(bot, Math.floor(home.x + (x - home.x) * t), Math.floor(home.z + (z - home.z) * t), y + 8); if (gy != null && y - (gy + 1) > world.SAFE_DROP) bad++ }
        if (bad > 2) continue }
      if (badMinesNow(bot).some(bm => world.dist2(bm, { x, z }) < 12)) continue
      const away = Math.abs(x - home.x) > Math.abs(z - home.z) ? { x: Math.sign(x - home.x) || 1, z: 0 } : { x: 0, z: Math.sign(z - home.z) || 1 }
      // every open direction, the one whose covered stairs reach deepest (on a mountain top none reaches y16: the
      // tunnel runs inside the mountain at the depth the cover allows - stone is stone for cobble)
      let bestDir = null
      for (const dir of [away, { x: away.z, z: away.x }, { x: -away.z, z: -away.x }]) {
        if (pathBad({ x, z }, dir)) continue
        // (the whole flight stays off home's grounds, the entrance too: the perpendicular toward home's axis passed 23.3 from
        //  home off a ring-24 point, and the digger refuses that - the same first-step abandon; audit)
        { let near = false; for (let k = 0; k <= Math.max(0, y - levelFor(y)); k++) if (Math.hypot(x + dir.x * k - home.x, z + dir.z * k - home.z) < HOME_CLEAR) { near = true; break } if (near) continue }
        const lv = coveredLevel(bot, { x, y, z }, dir, levelFor(y))
        if (lv != null && (!bestDir || lv < bestDir.level)) bestDir = { dir, level: lv }
      }
      if (bestDir) found.push({ x, y, z, dir: bestDir.dir, level: bestDir.level })
    }
    // (for an ore: the spot whose tunnel works nearest the ore's band - out to the next ring when this one has none
    //  within 6; the nearest spot otherwise)
    if (oreLv != null && !found.length && bestOre && r + 6 > ORE_TUNE_R) found.push(bestOre)
    if (oreLv != null && found.length) {
      found.sort((a, b) => Math.abs(a.level - oreLv) - Math.abs(b.level - oreLv))
      if (!bestOre || Math.abs(found[0].level - oreLv) < Math.abs(bestOre.level - oreLv)) bestOre = found[0]
      if (Math.abs(bestOre.level - oreLv) > 6 && r + 6 <= ORE_TUNE_R) continue
      found.unshift(bestOre)
    }
    if (found.length) {
      const p = found[0]
      if (p.level > levelFor(p.y)) log('mine', `the stairs stay under cover only to y${p.level} here (a hillside) - tunnelling there`)
      return { entrance: { x: p.x, y: p.y, z: p.z }, dir: p.dir, cursor: { x: p.x, y: p.y, z: p.z }, level: p.level, stairsDone: false, leg: 0, legPos: 0, blocks: 0 }
    }
  }
  return null
}
// THE MINE'S LEVELS. One record was one staircase: an ore trip at another depth threw it away and dug a new one from the
// surface - andesite at y97, iron at y108, deepslate under y8: four new entrances round home in one night (2026-09-30).
// Now the mine is one entrance and a chain of levels, each a flight down from the foot of the one before and its own
// tunnel. mem.mine's top-level fields are the ACTIVE level's view (every reader - gather, move, build, director, litter,
// reflex, commands, api - reads entrance/cursor/level as before); mem.mine.levels holds each level's own copy, and
// setActive/saveMine are the one place they are synced.
const LEVEL_FIELDS = ['stairTop', 'stairsEnd', 'stairsDir', 'dir', 'cursor', 'level', 'stairsDone', 'leg', 'legPos', 'shiftDir', 'blocks', 'oreY', 'faceFails', 'caveRun', 'farShift', 'faceHeadings']
const clone = v => v == null || typeof v !== 'object' ? v : JSON.parse(JSON.stringify(v))
function copyFields (from, to) { for (const f of LEVEL_FIELDS) { if (from[f] === undefined) delete to[f]; else to[f] = clone(from[f]) } return to }
// (a flight is straight: the stairs step one along and one down, and only a tunnel ever turns)
function flightAt (top, d, y) { const k = top.y - y; return { x: top.x + d.x * k, y, z: top.z + d.z * k } }
// an old one-staircase record becomes level 0 of its own chain (its foot, when its stairs are done, is where they end)
function ensureLevels (m) {
  if (!m || m.levels) return m
  if (!m.stairTop) m.stairTop = clone(m.entrance)
  if (m.stairsEnd === undefined) m.stairsEnd = m.stairsDone ? flightAt(m.stairTop, m.stairsDir || m.dir, m.level) : null
  m.levels = [copyFields(m, {})]; m.active = 0
  return m
}
// every level as it stands now - the active one as its view has it (pure: readers never change the record)
function levelsOf (m) {
  if (!m.levels) return ensureLevels(copyFields(m, { entrance: m.entrance })).levels
  return m.levels.map((L, i) => i === m.active ? copyFields(m, {}) : L)
}
// the view back into its level, level i into the view
function setActive (m, i) { ensureLevels(m); copyFields(m, m.levels[m.active]); copyFields(m.levels[i], m); m.active = i; return m }
function saveMine (m) {
  if (m) { ensureLevels(m); copyFields(m, m.levels[m.active]) }
  mem.set('mine', m)
  const s = mem.get().mine; const L = s && s.levels && s.levels[s.active]
  if (s && (!L || JSON.stringify([s.cursor, s.level, s.blocks]) !== JSON.stringify([L.cursor, L.level, L.blocks]))) log('mine', `MINE VIEW MISMATCH: the view says ${JSON.stringify([s.cursor, s.level, s.blocks])}, level ${s.active} says ${JSON.stringify(L && [L.cursor, L.level, L.blocks])}`)
}
// A level's stair cells, top to foot: to its foot when done, else to the level it is dug for (cells still to come count).
function flightCells (L) {
  const top = L.stairTop; const d = L.stairsDir || L.dir
  if (!top || !d) return []
  const endY = L.stairsEnd ? L.stairsEnd.y : Math.min(L.level, L.cursor ? L.cursor.y : L.level)
  const out = []
  for (let y = top.y; y >= endY; y--) out.push(flightAt(top, d, y))
  return out
}
// WHICH LEVEL for an ore at oreY: the level nearest it (its own band, or the band it was dug for - a y86 hillside over y91
// iron made a y78 level); within 6 it is worked. Deeper than the chain's foot: a new flight down from it. Otherwise (above
// every level, or between two by more than 6) the nearest level is worked - never a new entrance while a mine stands: its
// tunnel still gives stone and whatever shows in its walls. No band (cobble, coal): the active level, unless it works in
// the deepslate (under y8) and a level above it exists - cobble trips there came up with cobbled deepslate.
const DEEPSLATE_Y = 8
function chooseLevel (m, oreY) {
  const Ls = levelsOf(m); const act = m.levels ? m.active : 0
  if (oreY == null) {
    if (Ls[act].level >= DEEPSLATE_Y) return { use: act }
    const up = Ls.map((L, i) => i).filter(i => Ls[i].level >= DEEPSLATE_Y).sort((a, b) => Ls[a].level - Ls[b].level)
    return { use: up.length ? up[0] : act }
  }
  const dist = L => Math.min(Math.abs(L.level - oreY), L.oreY != null ? Math.abs(L.oreY - oreY) : Infinity)
  let best = 0
  Ls.forEach((L, i) => { if (dist(L) < dist(Ls[best])) best = i })
  if (dist(Ls[best]) <= 6) return { use: best }
  const last = Ls.length - 1 // (the chain's foot: every new level descends from the last one made)
  if (oreY < Math.min(...Ls.map(L => L.level))) return { descend: last, target: oreY, near: best }
  return { use: best, apart: true }
}
// WHERE A NEW FLIGHT STARTS: one cell out from the foot of level `fromIdx`'s stairs, heading away from its tunnel's legs
// (away from the side the legs shift to first, then back, then the shift side, then on). None of its first three cells may
// lie under any level's stairs with less than two blocks of rock between the new cut's roof and the old stair's floor
// (the flight is cut three high: a stair cell 0-5 above a new cell in its column): a flight dug under a flight takes the
// floor out from under it. Nor the start of a level we gave up on (m.badLevels), nor under a protected build.
function descentStart (m, fromIdx) {
  const Ls = levelsOf(m); const F = Ls[fromIdx]
  const foot = F.stairsEnd || F.cursor
  const head = F.stairsDir || F.dir
  const shift = F.shiftDir || { x: -head.z, z: head.x }
  const stairs = Ls.flatMap(flightCells)
  const bad = m.badLevels || []
  const seen = new Set()
  for (const dir of [{ x: -shift.x, z: -shift.z }, { x: -head.x, z: -head.z }, shift, head]) {
    const dk = dir.x + ',' + dir.z
    if (seen.has(dk)) continue
    seen.add(dk)
    const start = { x: foot.x + dir.x, y: foot.y, z: foot.z + dir.z }
    const cells = [0, 1, 2].map(k => ({ x: start.x + dir.x * k, y: start.y - k, z: start.z + dir.z * k }))
    if (cells.some(c => stairs.some(s => s.x === c.x && s.z === c.z && s.y - c.y >= 0 && s.y - c.y <= 5))) continue
    if (bad.some(b => b.x === start.x && b.z === start.z && Math.abs(b.y - start.y) <= 1)) continue
    if (cells.some(c => underOwnZone(c))) continue
    return { start, dir: { x: dir.x, z: dir.z } }
  }
  return null
}
const MAX_LEVELS = 8 // (a chain of flights a mine holds: a staircase turned past one cave after another stops somewhere)
function descend (m, fromIdx, target, oreY) {
  const s = descentStart(m, fromIdx)
  if (!s || target > s.start.y - 4) return false
  ensureLevels(m)
  const fromY = levelsOf(m)[fromIdx].level
  m.levels.push({ stairTop: clone(s.start), stairsEnd: null, stairsDir: clone(s.dir), dir: clone(s.dir), cursor: clone(s.start), level: target, stairsDone: false, legPos: 0, leg: 0, blocks: 0, oreY })
  setActive(m, m.levels.length - 1)
  log('mine', `a new level: stairs down from y${fromY} at ${move.fmt(s.start)} heading ${s.dir.x},${s.dir.z} to y${target} - no new entrance`)
  return true
}
const saidApart = new Set()
function pickLevel (m, ore, itemName) {
  ensureLevels(m)
  const c = chooseLevel(m, ore ? ore.y : null)
  const from = m.active
  if (c.descend != null && !descend(m, c.descend, c.target, ore.y)) { log('mine', `no way down from the level at y${levelsOf(m)[c.descend].level} clear of the stairs above - working the level at y${levelsOf(m)[c.near].level}`); c.use = c.near }
  if (c.use != null && c.use !== m.active) setActive(m, c.use)
  if (c.apart && !saidApart.has(itemName + ore.y)) { saidApart.add(itemName + ore.y); log('mine', `the ${itemName} band y${ore.y} is above or between the mine's levels - working level y${m.level}, no new entrance`) }
  if (m.active !== from) { if (c.descend == null) log('mine', `${itemName}: working the mine's level at y${m.level}`); saveMine(m) }
  return m
}
// The mine's extent, for what guards it (the build's scaffold rules, the table rule): the box over the entrance and every
// level's stair top, stair foot and face. (Asked per cell by the build's scans: no copies, a plain loop.)
function mineBox (m = mem.get().mine) {
  if (!m || !m.entrance) return null
  const b = { x1: m.entrance.x, y1: m.entrance.y, z1: m.entrance.z, x2: m.entrance.x, y2: m.entrance.y, z2: m.entrance.z }
  const add = p => { if (!p) return; if (p.x < b.x1) b.x1 = p.x; if (p.x > b.x2) b.x2 = p.x; if (p.y < b.y1) b.y1 = p.y; if (p.y > b.y2) b.y2 = p.y; if (p.z < b.z1) b.z1 = p.z; if (p.z > b.z2) b.z2 = p.z }
  add(m.stairTop); add(m.stairsEnd); add(m.cursor) // (the view: the active level as it stands)
  for (const L of m.levels || []) { add(L.stairTop); add(L.stairsEnd); add(L.cursor) }
  return b
}
function levelOf (y) { return Math.max(12, Math.min(y - 20, 16)) }
// WHERE AN ORE IS: the tunnel's level for an ore trip - the 5-high band (the tunnel and the walls in reach of it) with
// the most of that ore in the rock round home. The mine always went to y12-16: on a mountain the iron is in the
// mountain, and a 110-block tunnel at y20 turned up none while veins sat in the rock 10 blocks from the door (2026-09-25).
// Only rock at least 8 under home's level (a tunnel under cover); null when no band holds enough to be worth a trip.
async function oreLevel (bot, itemName) {
  const g = craft().GATHER[itemName]
  const home = mem.get().home
  if (!g || !g.ore || !home) return null
  // (the rock UNDER home at every depth: one sphere round home at y119 saw nothing under y55, so the only band it could find
  //  was the thin one at y79-87 - worked dry three times while iron's own band lay deeper, 2026-10-02; audit. Spheres down
  //  the column, the counts pick the band)
  const ores = []; const seenK = new Set()
  const floorY = (bot.game && bot.game.minY != null) ? bot.game.minY : -64
  for (let y = home.y; y > floorY; y -= 48) {
    for (const b of await world.scanBlocks(bot, g.blocks, { maxDistance: 64, count: 6000, point: new (require('vec3').Vec3)(home.x, y, home.z) })) { const k = b.position.x + ',' + b.position.y + ',' + b.position.z; if (!seenK.has(k)) { seenK.add(k); ores.push(b) } }
  }
  const at = new Map()
  for (const b of ores) if (b.position.y <= home.y - 8) at.set(b.position.y, (at.get(b.position.y) || 0) + 1)
  let best = null
  for (const y of at.keys()) {
    let n = 0
    for (let dy = -1; dy <= 3; dy++) n += at.get(y + dy) || 0
    if (n >= 6 && (!best || n > best.n)) best = { y: y + 1, n }
  }
  // (the bands as counted - the evidence for the level a trip goes to)
  { const top = [...at.keys()].map(y => { let n = 0; for (let dy = -1; dy <= 3; dy++) n += at.get(y + dy) || 0; return { y: y + 1, n } }).sort((p, q) => q.n - p.n).filter((b, i, l) => l.findIndex(o => Math.abs(o.y - b.y) < 5) === i).slice(0, 3); if (top.length) log('mine', `${itemName} in the rock under home by band: ${top.map(b => 'y' + b.y + ' ' + b.n).join(', ')}`) }
  // (none in the scan's 64 - deepslate 112 under a hilltop home: where we saw it ourselves, under home's depth, is its level)
  // (a remembered spot we can see now must still hold the item's own block - noted before a kind was narrowed, or dug
  //  since, it is no find)
  // (deepslate is solid rock only under y0: a remembered block at y5 is one in the stone's mixed band, and a level dug
  //  there for it came up with cobblestone; 2026-09-30)
  const still = p => { const b = world.at(bot, p.x, p.y, p.z); return !b || g.blocks.test(b.name) }
  if (!best) { const kn = require('./gather').knownResource(itemName, home, { maxFromHome: 96, filter: p => p.y <= home.y - 8 && still(p) }); if (kn) best = { y: (itemName === 'cobbled_deepslate' ? Math.min(kn.y, 0) : kn.y) + 1, n: 1 } }
  return best
}
// Does a staircase from p heading dir stay under the ground all the way down to `level`? The stairs drop one a step; on
// a mountain the slope drops faster, and a staircase heading downhill came out of the hillside into open air at y86-103
// - "the stairs are blocked, far above the working depth" - four new mines in twelve minutes (2026-09-24). Each step
// past the first few needs the surface over it above the stair's own head room; unloaded ground is unknown (no).
// Returns the deepest level the stairs reach under cover (at most `level`), or null when they are out in the open
// before they are 8 below the entrance (no mine worth the name: a tunnel needs rock over it).
function coveredLevel (bot, p, dir, level) {
  let deepest = null
  for (let k = 4; k <= p.y - level; k++) {
    const x = p.x + dir.x * k; const z = p.z + dir.z * k
    const gy = world.groundY(bot, x, z, p.y + 8)
    if (gy == null || gy < p.y - k + 3) break
    deepest = p.y - k
  }
  // (the tunnel legs run level from there: its own run needs cover too - a few steps back up keeps it inside)
  if (deepest == null || p.y - deepest < 8) return null
  return Math.min(p.y - 8, deepest + 4)
}

let broken = 0 // blocks the tunnel has broken - the mine loop's one sign of progress (a step through open cells breaks none)
async function openCell (bot, p, { litter = false } = {}) {
  for (let i = 0; i < 8; i++) {
    const b = world.at(bot, p.x, p.y, p.z)
    if (!b) return false
    if (world.isAirish(b)) return true
    if (world.isWaterBlock(b) || world.isLavaBlock(b)) return false
    if (/^(bedrock|chest|spawner|barrel)$/.test(b.name) || b.hardness < 0) return false
    if (!world.NATURAL_RE.test(b.name) && !/_planks$|rail|fence|cobweb/.test(b.name) && !(litter && b.name === 'crafting_table' && !(mem.get().tables || []).some(t => t.x === p.x && t.y === p.y && t.z === p.z))) return false // don't dig through structures
    const ok = await act.dig(bot, p, { force: true, timeoutMs: 12000 })
    if (!ok) return false
    broken++
    await move.sleep(world.FALLING_RE.test(b.name) ? 700 : 60)
  }
  return world.isAirish(world.at(bot, p.x, p.y, p.z))
}

// Block to fill a hole with: stone the castle has no use for first, cobblestone (castle material) last.
// (least-needed first: the walls and floors spent andesite - the castle wants ~1,000 - and the cobble the trip was for;
//  cobblestone is the scaffold's, the foundation's and the stone's, andesite the castle's own; audit 2026-09-29)
const FILLER_ORDER = ['netherrack', 'tuff', 'cobbled_deepslate', 'dirt', 'diorite', 'cobblestone', 'andesite']
function fillerItem (bot) {
  for (const n of FILLER_ORDER) { const it = inv.items(bot).find(i => i.name === n); if (it) return it }
  return null
}

// (a floor of gravel or sand that rests on nothing - followed down through a stack of them: gravel on gravel over air falls
//  as one when a neighbour is dug; audit)
function fallingOverNothing (bot, x, y, z) {
  let b = world.at(bot, x, y, z); if (!b || !world.FALLING_RE.test(b.name)) return false
  for (let k = 1; k < 8; k++) { b = world.at(bot, x, y - k, z); if (!b || !world.isSolid(b)) return true; if (!world.FALLING_RE.test(b.name)) return false }
  return true
}
async function ensureFloor (bot, p) {
  let below = world.at(bot, p.x, p.y - 1, p.z)
  if (!below) return false
  // (gravel or sand with nothing under it is no floor: it falls the moment a neighbour is dug - a stair floor of gravel over
  //  a 12-deep cave dropped the bot 13 and the gravel came down on its head, suffocated at y9, 2026-10-03. Taken out, let
  //  fall, and stone put in its place)
  if (world.isSolid(below) && world.FALLING_RE.test(below.name)) {
    if (fallingOverNothing(bot, p.x, p.y - 1, p.z)) {
      log('mine', `${below.name} over nothing at ${move.fmt({ x: p.x, y: p.y - 1, z: p.z })} - taking it out for a floor of stone`)
      if (!await act.dig(bot, { x: p.x, y: p.y - 1, z: p.z }, { force: true, noWalk: true, timeoutMs: 8000 }).catch(() => false)) return false
      await move.sleep(700)
      below = world.at(bot, p.x, p.y - 1, p.z)
      if (!below) return false
      if (world.FALLING_RE.test(below.name)) return false // (more fell in: the step is blocked, the leg turns)
    }
  }
  if (world.isSolid(below)) return true
  if (world.isLavaBlock(below)) return false
  const filler = fillerItem(bot)
  if (!filler) return false
  return act.place(bot, { x: p.x, y: p.y - 1, z: p.z }, filler.name)
}

async function stepInto (bot, p) {
  // never step onto nothing: a floor that did not get placed turned the next step into a 19-block fall
  const floor = world.at(bot, p.x, p.y - 1, p.z)
  if (!floor || !world.isSolid(floor)) { log('mine', `no floor under ${move.fmt(p)} - not stepping`); return false }
  // one cell along the tunnel (level or a step down): walk it with the keys - a pathfinder plan per block
  // cost a second or two each and capped the mine at ~8 steps a minute
  const me = bot.entity.position
  const adjacent = Math.abs(Math.floor(me.x) - p.x) + Math.abs(Math.floor(me.z) - p.z) === 1 && (Math.floor(me.y) === p.y || Math.floor(me.y) - 1 === p.y)
  if (adjacent && !require('./reflex').active()) {
    const tx = p.x + 0.5; const tz = p.z + 0.5
    const t0 = Date.now()
    try {
      while (Date.now() - t0 < 1500) {
        const q = bot.entity.position
        if (Math.hypot(q.x - tx, q.z - tz) < 0.25 && Math.floor(q.y) === p.y) break
        await bot.look(Math.atan2(-(tx - q.x), -(tz - q.z)), 0, true).catch(() => {})
        bot.setControlState('forward', true)
        await move.sleep(50)
      }
    } finally { bot.setControlState('forward', false) }
    const q = bot.entity.position
    if (Math.floor(q.x) === p.x && Math.floor(q.z) === p.z && Math.floor(q.y) === p.y) return true
  }
  const r = await move.goTo(bot, new goals.GoalBlock(p.x, p.y, p.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'mine step' })
  return r.ok
}

// Take ores visible from the tunnel (within reach, exposed to the tunnel air).
let alsoWant = null // a stone kind the build wants (granite): taken from the walls like an ore while mining for it
async function takeWallOres (bot) {
  const me = world.feetPos(bot)
  let took = 0
  for (let dx = -3; dx <= 3; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
    const p = { x: me.x + dx, y: me.y + dy, z: me.z + dz }
    const b = world.at(bot, p.x, p.y, p.z)
    if (!b || !(WANT_ORES.test(b.name) || (alsoWant && alsoWant.test(b.name)))) continue
    if (!world.hasAirNeighbour(bot, p)) continue
    if (!inv.canHarvest(bot, b)) continue
    if (fluidAround(bot, p)) continue
    // only from where we stand: walking out to an ore in a cave wall walked the bot off a ledge from y16
    // to y2 (death, iron armour in the grave)
    if (!act.reach(bot, p, 4.3)) continue
    if (await act.dig(bot, p, { force: true, timeoutMs: 10000, noWalk: true })) took++
  }
  if (took) await act.collectDrops(bot, { radius: 5, maxMs: 6000 })
  return took
}

async function maybeTorch (bot, m) {
  if (m.blocks % 7 !== 0) return
  const torch = inv.items(bot).find(i => i.name === 'torch')
  if (!torch) {
    if (inv.count(bot, 'coal') + inv.count(bot, 'charcoal') >= 2 && inv.count(bot, 'stick') >= 2) await craft().ensure(bot, 'torch', 8, { noWithdraw: true }).catch(() => {})
    return
  }
  const me = world.feetPos(bot)
  // on the floor just behind us
  const back = { x: me.x - m.dir.x, y: me.y, z: me.z - m.dir.z }
  const cell = world.at(bot, back.x, back.y, back.z)
  if (cell && world.isAirish(cell)) await act.place(bot, back, 'torch', { faceHint: [[0, -1, 0]], sneak: false }).catch(() => {})
}

function mineShouldPause (bot, ctx) {
  if (ctx.shouldStop && ctx.shouldStop()) return 'stopped'
  if (bot.food <= 6 && !inv.foodItems(bot).length) return 'no food'
  // low health alone does not stop mining (without food it never regenerates, so that would be a
  // deadlock: no mining -> no tools -> no food); very low health, or hurt with a mob close, does
  if (bot.health <= 4) return 'hurt'
  if (bot.health <= 8 && require('./reflex').hostiles(10).length) return 'hurt and a mob is close'
  if (inv.toolTier(bot, 'pickaxe') < 1) return 'no pickaxe'
  return null
}

// (craft.keepTool: the one rule. The table it put down for the pick comes back into the pack at once: the mine moves on,
//  and a table left in the tunnel at y37 was "missing" from the tools two minutes later - the rung that makes one pulled
//  the bot out of the mine up 100 blocks of stairs for it, 2026-09-29. The task's end sweep only takes tables within 8)
async function ensurePick (bot) { const ok = await craft().keepTool(bot, 'pickaxe', { noWithdraw: false }); await craft().packUpTables(bot).catch(() => {}); return ok }

// (the stone pickaxe worn out with an iron one left: a new one from the mine's own cobble, the iron one is not for the stone -
//  inv.workPick. No cobble, sticks or table for it: on with what there is - never a trip up for a table's wood; audit)
async function keepWorkPick (bot) {
  if (inv.workPick(bot, null, 4) || inv.count(bot, 'cobblestone') < 3 || inv.count(bot, 'stick') < 2 || !inv.has(bot, 'crafting_table')) return
  await craft().ensure(bot, 'stone_pickaxe', inv.count(bot, 'stone_pickaxe') + 1, { noWithdraw: true }).catch(() => false)
  await craft().packUpTables(bot).catch(() => {})
}

// Keep enough in the pack for the mine: a spare pickaxe's worth of sticks and a table.
let provisioning = false
async function provisionForMine (bot, want = Infinity) {
  // never re-entered: a pickaxe that needs cobble that needs a mine that needs provisioning recursed
  // 7500 times in a second (2026-09-15)
  if (provisioning) return
  provisioning = true; const cancelled = require('./control').token()
  // (the table put down for the spare pickaxe comes along - ensurePick's rule: left in the tunnel at y32, the pickaxes wore out on the way up with 264 cobblestone and four
  //  sticks in the pack, and the climb went by hand at 7.5s a block, 2026-12-23 22:32)
  try { await provisionInner(bot, want); if (!cancelled()) await craft().packUpTables(bot).catch(() => {}) } finally { provisioning = false }
}
async function provisionInner (bot, want = Infinity) {
  // sticks for every pickaxe the trip can wear out: a stone pick is ~131 blocks, and the pack's free room is the most a
  // trip digs. Four sticks were two picks: at the y20 face both wore out and the third could not be made (no wood
  // underground) - the bot climbed out digging stone by hand (2026-09-25).
  // (the trip's own count when it has one: an emptied pack read as a 2000-block trip - 34 sticks for 95 cobblestone, the
  //  chest's 6 short, and the bot walked 200 blocks out for acacia to make them, into a pillager patrol, 2026-10-03)
  const sticks = Math.min(64, 2 * Math.ceil(Math.min(inv.freeSlots(bot) * 64, want) / 131) + 2)
  // (DOWN IN THE MINE ALREADY - the diamonds in, the same night goes on for stone: what the pack itself makes, and no errand out for the rest. Two sticks short at y2 it went for a
  //  log, up all the stairs and out into the night, a creeper at the mouth, 2026-12-24 06:40)
  if (inOwnMine(bot) && move.isUnderground(bot)) {
    const make = async (n, k) => { for (let i = 0; i < k && craft().packMakes(bot, n); i++) if (!await craft().craftItem(bot, n, 1, { held: true, noWithdraw: true }).catch(() => false)) break }
    // (a log in the pack is planks, the build's own wood last: ensure made them so, held makes no step of its own; audit)
    const sawn = async what => {
      if (craft().packMakes(bot, what)) return
      let kept = null; try { kept = require('./materials').reservedSpecies(bot) } catch {}
      const sp = inv.items(bot).map(i => /^stripped_/.test(i.name) ? null : (i.name.match(/^(.+)_log$/) || [])[1]).filter(Boolean)
      const w = sp.find(q => !(kept && kept.has(q))) || sp[0]; if (w) await make(w + '_planks', 1)
    }
    if (!inv.has(bot, 'crafting_table')) { await sawn('crafting_table'); await make('crafting_table', 1) }
    for (let i = 0; i < 16 && inv.count(bot, 'stick') < sticks; i++) { const had = inv.count(bot, 'stick'); await sawn('stick'); await make('stick', 1); if (inv.count(bot, 'stick') <= had) break }
    if (inv.items(bot).filter(i => i.name === 'stone_pickaxe' && inv.durabilityLeft(bot, i) > 20).length < 2) await make('stone_pickaxe', 1)
    // (never of the last two sticks while there is a torch: they are the next pickaxe, 131 blocks of the night; audit)
    for (let i = 0; i < 2 && inv.count(bot, 'torch') < 8 && (inv.count(bot, 'stick') > 2 || !inv.has(bot, 'torch')); i++) await make('torch', 1)
    return
  }
  if (inv.count(bot, 'stick') < sticks) await craft().ensure(bot, 'stick', sticks).catch(() => {})
  if (!inv.has(bot, 'crafting_table')) await craft().ensure(bot, 'crafting_table', 1).catch(() => {})
  // a spare pickaxe: one wearing out mid-tunnel ends the trip (stone picks last ~130 blocks)
  // (stone ones: an iron one is no spare for the stone - inv.workPick)
  const picks = inv.items(bot).filter(i => i.name === 'stone_pickaxe')
  // the spare from the chest first, else one made from banked cobble - withdrawals only, never mining for it
  // (a pickaxe worn out at y30 with no spare meant climbing out through stone by hand at 7.5s a block)
  const b = base()
  if (picks.length < 2 && b.bankCount('stone_pickaxe') > 0) await b.withdraw(bot, 'stone_pickaxe', 1).catch(() => 0)
  const picks2 = inv.items(bot).filter(i => i.name === 'stone_pickaxe' && inv.durabilityLeft(bot, i) > 20)
  if (picks2.length < 2) {
    if (inv.count(bot, 'cobblestone') < 3 && b.bankCount('cobblestone') >= 3) await b.withdraw(bot, 'cobblestone', 3).catch(() => 0)
    if (inv.count(bot, 'cobblestone') >= 3) await craft().ensure(bot, 'stone_pickaxe', inv.count(bot, 'stone_pickaxe') + 1, { noWithdraw: true }).catch(() => {})
  }
  // a lit tunnel doesn't spawn mobs that wander up to the base: bring torches (charcoal from logs
  // when there is no coal)
  if (inv.count(bot, 'torch') < 8 && (inv.count(bot, 'coal') + inv.count(bot, 'charcoal') >= 2 || craft().logCount(bot) >= 4)) await craft().ensure(bot, 'torch', 16).catch(() => {})
}

// The way in, as points every 2 steps, each tagged with its level (lv): level 0's stairs from the entrance, then for each
// level down to the active one the step from its parent's foot to its top and its own stairs (to the face while they are
// still being dug), then the face.
function minePath (m) {
  const Ls = levelsOf(m); const act = m.levels ? m.active : 0
  const pts = []
  for (let i = 0; i <= act && i < Ls.length; i++) {
    const L = Ls[i]; const d = L.stairsDir || L.dir; const top = L.stairTop || m.entrance
    if (i > 0) { const pf = Ls[i - 1].stairsEnd || Ls[i - 1].cursor; if (pf) pts.push({ x: pf.x, y: pf.y, z: pf.z, lv: i }) }
    const endY = L.stairsEnd ? L.stairsEnd.y : L.cursor ? L.cursor.y : L.level
    for (let k = 0; k <= top.y - endY; k += 2) pts.push(Object.assign(flightAt(top, d, top.y - k), { lv: i }))
    if (top.y - endY > 0 && (top.y - endY) % 2) pts.push(Object.assign(flightAt(top, d, endY), { lv: i }))
  }
  if (m.cursor) pts.push({ x: m.cursor.x, y: m.cursor.y, z: m.cursor.z, lv: act })
  return pts
}
// Are we in our own mine - on its staircase or at its face? (or in any other level's: the way in and the face are the active level's alone, and from the y15 tunnel with y-57
// active - or back - it was "not our mine": out over the surface, 100 up and down again, to go on from where it stood; audit)
function inOwnMine (bot) {
  const m = mem.get().mine
  if (!m || !m.entrance || !bot.entity) return false
  const me = bot.entity.position
  return minePath(m).some(p => world.dist2(p, me) < 8 && Math.abs(p.y - me.y) < 6) || levelsOf(m).some(L => armDist(world.feetPos(bot), L) < IN_LEVEL)
}
const IN_LEVEL = 4
function diedInMine (m) {
  // horizontal distance, a wide berth and a long memory: deaths 20 blocks straight below the tunnel (a ravine
  // under it) did not count in 3D and the bot fell into the same ravine again and again
  // (the level it happened on - the shallowest the death lies by: a death on level 0's stairs is the whole mine's, one in a
  //  deeper level's tunnel that level's and the ones under it; -1 none)
  // (and only deaths since the mine was begun: one chosen beside an older death was given up on the next trip as "died in
  //  the mine lately" - four new staircases in a morning, no iron, the castle waiting, 2026-10-03. The death keeps a site
  //  from being chosen by chooseEntrance's own rules; it says nothing of a mine dug after it)
  // (THE GROUND'S DEATHS ONLY - a fall, the water, lava, suffocation, fire, the unknown: the mine's own cells are the danger
  //  and a new one is the answer. A mob's is not: caves break into every mine, and a skeleton death 8 over the y15 level threw
  //  away a 72-step flight and its two levels for a new staircase from the surface, 2026-11-15 23:52 - the mobs are met
  //  by the reflexes and the mine's lights wherever it is; graves.trapped keeps the bot off the grave's spot)
  //  (but the SECOND mob death in one spot of it is the place: a spawner the tunnel broke into, a cave mouth on the level that
  //  keeps feeding skeletons - one is weather, two within 16 the place; audit F96-1)
  const MOBBY = d => /^(mob|explosion)$/.test(d.cause || '')
  const inMine = (mem.get().deaths || []).filter(d => Date.now() - d.t < 3 * 60 * 60000 && d.cause !== 'void' && d.t > (m.born || 0))
  const recent = inMine.filter(d => !MOBBY(d) || inMine.some(o => o !== d && MOBBY(o) && world.dist3(o, d) < 16))
  const hit = minePath(m).filter(p => recent.some(d => world.dist2(p, d) < 16)).map(p => p.lv)
  return hit.length ? Math.min(...hit) : -1
}
// Give up on level i (the active one by default) and every level under it - their way in is its stairs - back to the
// deepest level left (i-1); level 0 is the whole mine: its entrance joins the bad mines, a new one is chosen. Returns what
// is left of the mine.
// A MINE GIVEN UP STAYS OURS: its stairs and tunnels, torches and all, are our own hand - with the record gone the y21 level's
// lamps read as "6 signs of a player's hand", someone else's place, and the bot stood in its own old tunnel refusing to dig
// a block or walk out, 2026-10-04. Its box goes to our own areas (foreign.js) when the mine or a level of it is given up
function keepOurs (box, m) {
  if (!box) return
  const top = m && m.entrance ? m.entrance.y - 2 : box.y2 // (the workings, never the ground over them; audit)
  mem.update(mm => { mm.ownAreas = (mm.ownAreas || []).concat([{ x1: box.x1 - 4, x2: box.x2 + 4, y1: box.y1 - 4, y2: Math.min(box.y2 + 4, top), z1: box.z1 - 4, z2: box.z2 + 4 }]).slice(-60) })
  try { require('./foreign').pruneOurs() } catch {}
}
function abandonMine (m, i = m && m.levels ? m.active : 0, danger = false) {
  try { keepOurs(mineBox(m), m) } catch {}
  if (i > 0 && m.levels && i < m.levels.length) {
    const L = levelsOf(m)[i]
    m.badLevels = (m.badLevels || []).concat([clone(L.stairTop)]).slice(-8)
    // (a deeper level than the active one: the active level stays as it is; else the view was a dropped level's - not
    //  written back)
    m.levels.splice(i)
    if (m.active >= i) { copyFields(m.levels[i - 1], m); m.active = i - 1 }
    log('mine', `giving up the mine's level at y${L.level} (stairs from ${move.fmt(L.stairTop)}) - back to the level at y${m.level}`)
    saveMine(m)
    return m
  }
  // (with its day and whether it was danger - water, lava: a site given up for a walk's timeout is no worse a site in three
  //  days; kept for ever, twelve such round home left "no safe spot for a mine entrance" and no iron at all, 2026-10-03)
  const dn = (mem.get().dayNo || {}).n ?? null // (day.js's own count, kept in memory)
  // (every danger site kept, the rest the last twelve: a cap of twelve in all pushed out the deaths first; audit)
  mem.update(mm => { const all = (mm.badMines || []).concat([{ x: m.entrance.x, y: m.entrance.y, z: m.entrance.z, day: dn, danger: !!danger }]); mm.badMines = [...all.filter(b => b.danger), ...all.filter(b => !b.danger).slice(-12)]; mm.mine = null })
  return null
}

// KNOWN ORE. Iron here is plentiful - 488 blocks within 64 of home, 4000+ within 128 - but a tenth of a percent of
// the rock: a blind 3x3 tunnel met a vein every few hundred blocks, and ore "in sight" (showing to daylit air) was 1
// block in 4000. The client sees every block through the stone: the bot tunnels straight to the nearest ore in solid
// rock, digs it and the rest of its vein as each block bares the next (operator 2026-09-26: efficiency over a
// player's blindness). Never an ore under the home grounds, never a tunnel begun from them (the mine's stairs first), never
// into a zone, never beside water or lava; the tunnel goes through solid rock, and a dark cave is only crossed where it
// happens to open one.
const underBuild = p => move.underBuild(p) // (move.js: the one rule for the ground under the build)
// (the level a mine works at: its face's once the stairs are down, the planned one while they are still being dug - a new
//  mine's face at its entrance (y66) read "no cobwebs at the mine's level" and the string trip never dug the stairs to the
//  webs at y21, 2026-10-04)
// (the webs' reach from the mine's level: 192 - a new mine 150b from the shaft's webs read "no cobwebs within 128" while spiders gave one
//  string a night, 2026-10-05; ~7 minutes of tunnel at 3s a block)
const WEB_R = 192
function workY (mm) { return mm.stairsDone || mm.level == null ? mm.cursor.y : mm.level }
// (A SPAWNER'S REACH IS NO PLACE FOR A WEB TRIP: the thick of a shaft's webs hangs round its cave spiders' spawners, and one wakes with a player
//  within 16. The webs that near stay, and the trip's walks keep out of it: 395 webs and 7 such spawners in the shaft by home, 78 webs clear of
//  them all, 2026-12-23)
// (ore and web alike: none within NEST_R - the body works from up to 4 off; audit)
const NEST_R = 20; const NEST_WALK = 17
// (ONE SHAFT, ONE TRIP: the nearest web within WEB_R of the face, and with it every web of its shaft - within SHAFT_R of that one. The 192 round the face cut
//  the shaft in half: 10 webs of its 32. And WEB_DY up or down of the level: four kept the trip off a spawner 30 below, which NEST_R does now)
const SHAFT_R = 128; const WEB_DY = 8
// (AND THOSE SEEN BEFORE, OUT OF VIEW FROM HERE: the look from home saw seven, the face lies 190 from the last of them - the webs beside one not loaded would read as clear
//  of all; audit 319)
const nestsSeen = new Map()
async function nestsNear (bot, at, r = WEB_R + SHAFT_R) {
  for (const b of await world.scanBlocks(bot, /^(trial_)?spawner$/, { maxDistance: r + NEST_R, count: 64, point: at })) nestsSeen.set(nestKey(b.position), { x: b.position.x, y: b.position.y, z: b.position.z, r: NEST_WALK })
  for (const [k, q] of nestsSeen) { const b = world.at(bot, q.x, q.y, q.z); if (b && !/^(trial_)?spawner$/.test(b.name)) nestsSeen.delete(k) }
  return [...nestsSeen.values()].filter(q => world.dist3(q, at) <= r + NEST_R).map(q => Object.assign({}, q))
}
// (every web of the band round the level, a spawner's too; clearWebs: those a trip may work, `ns` the spawners about)
async function websRound (bot, at, y, dy = WEB_DY) { return world.scanBlocks(bot, craft().GATHER.string.blocks, { maxDistance: WEB_R + SHAFT_R, count: 2000, point: at, filter: b => Math.abs(b.position.y - y) <= dy && !move.inForeign(b.position) }) }
function clearWebs (all, at, ns) {
  const l = all.filter(b => ns.every(q => world.dist3(q, b.position) > NEST_R))
  let w0 = null; for (const b of l) if (!w0 || world.dist3(b.position, at) < world.dist3(w0.position, at)) w0 = b
  return w0 && world.dist3(w0.position, at) <= WEB_R ? l.filter(b => world.dist3(b.position, w0.position) <= SHAFT_R) : []
}
async function websAtLevel (bot, mm, y = workY(mm), nests = null) {
  const at = new (require('vec3').Vec3)(mm.cursor.x, y, mm.cursor.z)
  return clearWebs(await websRound(bot, at, y), at, nests || await nestsNear(bot, at))
}
// A NEST PUT OUT FROM UNDER IT. The webs clear of the spawners were cut, 119 hung round one of them 110b from home, and the 40 string the looms and candles want had no other
// source, 2026-12-24. A spawner is one block: a tunnel of our own through whole rock, three under it, begun out of its reach - and the block taken from below. It shuts the hole
// itself till it breaks, so nothing it woke gets at the body before; what is left then comes down one hole into a tunnel one wide, one at a time, to the blade
const NEST_IN = NEST_WALK + 2
// (UP TO IT from a level the mine has reached, or down no further than a web's band - a walk to a place well under us is the planner's own shaft, 37 down into a cave, 2026-10-05; audit: no web's band - the tunnel to it is its own, and the webs are worked from the nest's height after. Held to the band the one by
// home, y26 with 119 webs, was out of reach of the face at y15 and of every other level dug, 2026-12-24 07:09)
const NEST_DY = 16
const inBand = (l, y) => l.filter(b => Math.abs(b.position.y - y) <= WEB_DY)
// (THE BAND A TRIP WORKS: round the level, else the fullest one above it as far up as a nest may lie. The nest out and the night over, its webs hang at y26 and the mine works
//  at y15: round the level alone the next look read "no cobwebs left", with 80 of them free; audit 319)
function webBand (all, at, y, ns) {
  let best = { y, webs: clearWebs(inBand(all, y), at, ns) }; if (best.webs.length) return best
  for (let d = 1; d <= NEST_DY; d++) { const webs = clearWebs(inBand(all, y + d), at, ns); if (webs.length > best.webs.length) best = { y: y + d, webs } }
  return best
}
// (THE WAY THAT STANDS OPEN FIRST, nothing dug or placed: from the face at y15 the old tunnel and the shaft lead to within 7 of the way in, 253 steps; audit 319)
async function openWay (bot, p, r, o) { const d = world.dist3(bot.entity.position, p); return d <= r + 1 ? { ok: true } : move.goTo(bot, new goals.GoalNear(p.x, p.y, p.z, r), Object.assign({ timeoutMs: Math.max(60000, d * 700), stuckMs: 12000, dig: false, place: false, inRock: true }, o)) }
function spawnerMob (b) { try { const e = b.entity || b.blockEntity; const id = /"id"[^}]*?"(minecraft:[a-z_]+)"/.exec(JSON.stringify((e && (e.SpawnData || (e.value && e.value.SpawnData))) || {})); return id ? id[1].replace('minecraft:', '') : e ? 'unread' : 'no entity' } catch { return 'unread' } }
const nestKey = s => `${s.x},${s.y},${s.z}`
// (the way in: NEST_IN blocks straight, rock all round it and none of it loose - the tunnel's own two cells may stand open, dug the night before; the nearest of the four sides)
function nestWay (bot, s, from, others = []) {
  const foot = { x: s.x, y: s.y - 3, z: s.z }; const home = mem.get().home; let best = null
  for (const d of DIRS) {
    let ok = true
    for (let i = -1; i <= NEST_IN && ok; i++) {
      const c = { x: foot.x + d.x * i, y: foot.y, z: foot.z + d.z * i }
      if (others.some(q => world.dist3(q, c) <= NEST_WALK)) ok = false // (out of every other one's reach all the way: two awake is twice the pack; audit)
      if ((home && Math.hypot(c.x - home.x, c.z - home.z) < HOME_CLEAR) || underOwnZone(c) || underBuild(c) || move.inForeign(c)) ok = false
      for (let dy = -1; dy <= 2 && ok; dy++) for (let k = -1; k <= 1 && ok; k++) {
        const b = world.at(bot, c.x + d.z * k, c.y + dy, c.z + d.x * k)
        ok = !!b && ((world.isSolid(b) && world.NATURAL_RE.test(b.name) && !world.FALLING_RE.test(b.name)) || (i >= 0 && !k && (dy === 0 || dy === 1) && world.isAirish(b)))
      }
    }
    if (!ok) continue
    const start = { x: foot.x + d.x * NEST_IN, y: foot.y, z: foot.z + d.z * NEST_IN }; const far = world.dist3(start, from)
    if (!best || far < best.far) best = { d, foot, start, far }
  }
  return best
}
// (which one: the most of the webs asked for, then the nearest. Not one that has killed us, nor one tried twice for nothing)
function nestFor (bot, at, y, nests, all, want = 64) {
  let best = null; const no = mem.get().nestsNo || {}
  for (const s of nests) {
    if (s.y - y > NEST_DY || y - s.y > WEB_DY || world.dist3(s, at) > WEB_R || (no[nestKey(s)] || 0) >= 2 || move.inForeign(s)) continue
    const b = bot.blockAt(V(s)); if (!b || b.name !== 'spawner' || !/^(cave_)?spider$/.test(spawnerMob(b))) continue
    if ((mem.get().deaths || []).some(d => d.cause === 'mob' && world.dist3(d, s) < NEST_R)) continue
    const n = Math.min(want, clearWebs(inBand(all, s.y), at, nests.filter(q => q !== s)).filter(w => world.dist3(w.position, s) <= NEST_R).length); if (!n || (best && n < best.n)) continue
    const way = nestWay(bot, s, at, nests.filter(q => q !== s)); if (!way) continue
    if (!best || n > best.n || way.far < best.way.far) best = { s, n, way }
  }
  return best
}
// (the pack that is fought at the hole: eight at once took it to hp 3 of 20 in the worst of 12 on hard, armour 15, iron sword, six 7 in the worst of 24 - more than that, or a body not whole, and the rock goes back in; audit 316)
const NEST_PACK = 6
async function putOutNest (bot, nf, nests, ctx) {
  const { s, way } = nf; const mouth = world.feetPos(bot); const stop = () => !!(ctx.shouldStop && ctx.shouldStop()); const back = ctx.backStop || ctx.shouldStop
  const end = () => !!(back && back())
  const about = () => reflex.hostiles(12).filter(h => /^(cave_)?spider$/.test(h.e.name)).length
  const shut = async p => { const f = fillerItem(bot); return !!f && !!await act.place(bot, p, f.name, { sneak: false, timeoutMs: 6000 }).catch(() => false) }
  // (the poison wears off and the food mends it in here, rock all round: a walk of 150 begun at hp 5 meets the next mob with it; audit)
  const mend = async () => { for (const t = Date.now(); Date.now() - t < 90000 && !end() && bot.health < 18 && bot.food >= 18;) { await reflex.waitClear(); await move.sleep(1000) } }
  // (out by the way in, its plug dug; then the open way; then as it can)
  const goBack = async () => {
    const o = { label: 'back from the nest', keepOut: nests.filter(q => q !== s), shouldStop: back }; const go = (p, ms, r = 1) => move.goTo(bot, new goals.GoalNear(p.x, p.y, p.z, r), Object.assign({ timeoutMs: ms, stuckMs: 12000, spare: ['string'], inRock: true }, o)).catch(() => null)
    if (!end() && shutIn) await go(way.start, 60000)
    if (end()) return
    const w = await openWay(bot, mouth, 1, o).catch(() => null); if (!(w && w.ok) && !end()) await go(mouth, Math.max(120000, way.far * 3000))
  }
  let shutIn = false; let nearer = false // (nearer: this night's walk brought us on, its tunnel stands for the next)
  const isUp = () => { const b = world.at(bot, s.x, s.y, s.z); return !b || b.name === 'spawner' }
  const inside = async () => {
    const o = { keepOut: nests, shouldStop: ctx.shouldStop, stopOnWay: true }; const from = world.dist3(bot.entity.position, way.start)
    await openWay(bot, way.start, 8, Object.assign({ label: 'by the open way to the nest' }, o)).catch(() => null)
    if (stop()) return 'stopped'
    const r = await move.goTo(bot, new goals.GoalBlock(way.start.x, way.start.y, way.start.z), { timeoutMs: Math.max(120000, way.far * 3000), stuckMs: 15000, label: 'to the rock beside the nest', inRock: true, keepOut: nests, shouldStop: ctx.shouldStop, stopOnWay: true })
    if (!r.ok) { nearer = world.dist3(bot.entity.position, way.start) < from - 16; return `the walk there failed (${r.why})` }
    if (!await ensurePick(bot)) return 'no pickaxe'
    // (whole before going in: still out of its reach here, the food does it)
    while (bot.health < 18 && bot.food >= 18 && !stop()) await move.sleep(1000)
    for (let i = NEST_IN - 1; i >= 0; i--) {
      await reflex.waitClear(); if (stop()) return 'stopped'
      const c = { x: way.foot.x + way.d.x * i, y: way.foot.y, z: way.foot.z + way.d.z * i }; const cells = [{ x: c.x, y: c.y + 1, z: c.z }, c]
      const f = cells.map(q => fluidAround(bot, q)).find(Boolean); if (f) return `${f} beside the tunnel at ${move.fmt(c)}`
      for (const q of cells) if (!await openCell(bot, q)) return `${move.fmt(q)} would not open`
      if (!await ensureFloor(bot, c) || !await stepInto(bot, c)) return `no step to ${move.fmt(c)}`
      // (SHUT BEHIND US, out of its reach yet: the walk here came through whatever lay open, and what the spawner wakes must have one way to the body, not two; audit)
      if (i === NEST_IN - 1) for (const q of [{ x: way.start.x, y: way.start.y + 1, z: way.start.z }, way.start]) if (!await shut(q)) return `the way in would not shut behind me at ${move.fmt(q)}`
      shutIn = true
    }
    if (stop() || bot.health < 16) return 'stopped'
    if (!await openCell(bot, { x: s.x, y: s.y - 1, z: s.z })) return 'the rock under it would not open'
    if (!await act.dig(bot, s, { force: true, noWalk: true, timeoutMs: 15000 }) || isUp()) return `it would not break (${act.lastDigWhy() || 'no reason given'})`
    return null
  }
  log('mine', `a spider spawner at ${move.fmt(s)} holds ${nf.n} cobwebs: putting it out from under it - the tunnel from ${move.fmt(way.start)}, ${Math.round(way.far)}b off (hp ${Math.round(bot.health)})`)
  const t0 = Date.now(); const why = await inside()
  if (why && isUp()) {
    log('mine', `the spawner at ${move.fmt(s)} still stands after ${Math.round((Date.now() - t0) / 1000)}s: ${why} (hp ${Math.round(bot.health)})`)
    if (why !== 'stopped' && !stop() && !nearer) mem.update(m => { m.nestsNo = Object.assign({}, m.nestsNo, { [nestKey(s)]: ((m.nestsNo || {})[nestKey(s)] || 0) + 1 }) })
    await mend(); await goBack()
    return false
  }
  log('mine', `the spawner at ${move.fmt(s)} is out after ${Math.round((Date.now() - t0) / 1000)}s (hp ${Math.round(bot.health)})`)
  const hole = { x: s.x, y: s.y - 1, z: s.z }; const n = about()
  if ((n > NEST_PACK || (n && bot.health < 14)) && await shut(hole)) {
    log('mine', `${n} spiders over the hole (hp ${Math.round(bot.health)}) - the rock put back, its webs are for another night`)
    await mend(); await goBack(); return false
  }
  // (what it had woken: a step back from the hole, and they come down it to the blade. The trip's own hurt line is no stop here: the body is in the one place they come at it singly)
  await stepInto(bot, { x: way.foot.x + way.d.x, y: way.foot.y, z: way.foot.z + way.d.z }).catch(() => false)
  for (const t = Date.now(); Date.now() - t < 30000 && !end() && about();) { await reflex.waitClear(); await move.sleep(500) }
  const left = about(); if ((left || bot.health < 18) && !end()) await shut(hole)
  await mend(); log('mine', `the nest is quiet: ${n} spiders over it, ${left} left about (hp ${Math.round(bot.health)})`)
  if (stop()) { await goBack(); return false }
  return true
}
// WHERE THE MINE STANDS BY THE WEBS: the level whose stairs REACHED a depth with webs, the most first - by the depth reached, never the one it is dug
// for. The flight for y15 stood at y33 among them while the trip looked at y15 and y1, "no cobwebs", 2026-12-23. null: none of them - as before,
// the planned level's. The mine's own record stays as it is: the flight goes on down for the ore it was dug for
async function webLevel (bot, m) {
  let best = null; let bestNest = null
  const Ls = levelsOf(m)
  for (let i = 0; i < Ls.length; i++) {
    const A = Ls[i]; if (!A.cursor || (!A.stairsDone && A.stairTop && A.cursor.y >= A.stairTop.y && i > 0)) continue // (a flight not begun: its first cell is rock)
    const home = mem.get().home; if (home && A.cursor.y > home.y - 20) continue // (still by the surface: no tunnel from there)
    const at = V({ x: A.cursor.x, y: A.cursor.y, z: A.cursor.z }); const ns = await nestsNear(bot, at); const all = await websRound(bot, at, at.y, NEST_DY + WEB_DY)
    const wb = webBand(all, at, at.y, ns); const n = wb.webs.length
    if (n && (!best || n > best.n)) best = { i, y: A.cursor.y, n, at: wb.y }
    // (none clear of the spawners: those a nest put out would free)
    if (!best) { const nf = nestFor(bot, at, at.y, ns, all); if (nf && (!bestNest || nf.n > bestNest.n)) bestNest = { i, y: A.cursor.y, n: nf.n, nest: nf.s } }
  }
  return best || bestNest
}
let websSeen = 0; let websPlan = null // (websPlan: at the level still to be dug, none being at one reached; null: not looked)
async function lookForWebs (bot) { const m = mem.get().mine; let w = null; try { w = m && m.entrance ? await webLevel(bot, m) : null } catch (e) { log('mine', 'the look for webs threw: ' + e.message) } if (!!w !== websSeen > 0) log('mine', w ? w.nest ? `${w.n} cobwebs round the spider spawner at ${move.fmt(w.nest)}, by the mine's level at y${w.y} - it is to be put out first` : `${w.n} cobwebs clear of any spawner round y${w.at}, by the mine's level at y${w.y}` : 'no cobwebs left at a level the mine has reached'); websSeen = w ? w.n : 0; try { websPlan = w || !(m && m.entrance) ? null : (await websAtLevel(bot, m)).length } catch { websPlan = null } return websSeen }
// (no web at any level: the trip for string is refused at the mine's door, mineFor's own look)
function websNone () { return !websSeen && websPlan === 0 }
function websDue () { return websSeen }
// ORE LIES IN ROCK: three of its six sides solid at least (unknown is rock). A block of a kind with a side or two held is a
// pillar's or a bridge's - our own filler left standing, or an old one's: the andesite trip towered 24 up from the hillside,
// on andesite, to four loose blocks of it at y143, stood on top 2 minutes and came down with nothing, 2026-12-22 21:05-21:08
function inRock (bot, p) {
  let n = 0
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) { const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz); if ((!b || world.isSolid(b)) && ++n >= 3) return true }
  return false
}
// ALL THE WEBS THE HAND REACHES, THEN THE STRING: one cut, its string gone after through the webs round it - and a web is a wall to every walk. Two such walks given up from one cell and
// the body "stuck there walk after walk" climbed 16 straight up, out of a shaft with 126 of them, home with 2 string of 18, 2026-12-24 10:12. Cut from where I stand, the nearest first,
// they open the floor the string lies on; what lies behind one still hanging waits for the next stand
async function cutWebs (bot, webs, n, stop) {
  let cut = 0; const eyeNow = () => bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0); const rest = webs.slice()
  // (THE NEAREST IN VIEW, asked anew after each: a cut one opens the next behind it. The server asks the distance alone, but no player cuts a web through rock; audit)
  while (rest.length && cut < n && !(stop && stop()) && inv.bestTool(bot, 'sword')) {
    await reflex.waitClear()
    const eye = eyeNow(); const far = w => eye.distanceTo(w.position.offset(0.5, 0.5, 0.5))
    const w = rest.filter(q => { const b = bot.blockAt(q.position); return !!b && b.name === 'cobweb' && act.reach(bot, q.position, 4.3) && !move.inZone(q.position) && webInView(bot, q.position, eye) }).sort((a, b) => far(a) - far(b))[0]
    if (!w) break
    rest.splice(rest.indexOf(w), 1)
    if (await act.dig(bot, w.position, { timeoutMs: 6000, noWalk: true, force: true })) cut++
  }
  return cut
}
// some face of the web at `p` a line from the eye meets first: its middle or a face's, no solid shape and no other web before it (a web's outline is the whole cell)
function webInView (bot, p, eye) {
  const { Vec3 } = require('vec3')
  for (const [x, y, z] of [[0.5, 0.5, 0.5], [0.05, 0.5, 0.5], [0.95, 0.5, 0.5], [0.5, 0.05, 0.5], [0.5, 0.95, 0.5], [0.5, 0.5, 0.05], [0.5, 0.5, 0.95]]) {
    const to = new Vec3(p.x + x, p.y + y, p.z + z); const d = to.minus(eye); const n = Math.max(1, Math.ceil(d.norm() / 0.1)); let open = true
    for (let i = 0; i <= n && open; i++) { const q = eye.plus(d.scaled(i / n)).floored(); if (q.x === p.x && q.y === p.y && q.z === p.z) break; const b = bot.blockAt(q); if (!b || b.name === 'cobweb' || (b.boundingBox === 'block' && reflex.blocksLine(b, eye, to))) open = false }
    if (open) return true
  }
  return false
}
function webBetween (bot, to) {
  const me = bot.entity.position; const d = Math.hypot(to.x - me.x, to.z - me.z); const n = Math.max(1, Math.ceil(d / 0.25))
  for (let i = 1; i <= n; i++) for (const dy of [0.1, 1.1]) { const b = bot.blockAt(new (require('vec3').Vec3)(me.x + (to.x - me.x) * i / n, Math.min(me.y, to.y) + dy, me.z + (to.z - me.z) * i / n).floored()); if (b && b.name === 'cobweb') return true }
  return false
}
async function takeKnownOre (bot, itemName, target, ctx = {}) {
  const g = craft().GATHER[itemName]
  const home = mem.get().home || world.feetPos(bot)
  const gather = require('./gather')
  const refused = new Set()
  const k = p => `${p.x},${p.y},${p.z}`
  const t0 = Date.now()
  const start = inv.count(bot, itemName)
  const mouth = world.feetPos(bot) // (the stand the trip began from: where it walks back to)
  const scanAt = inOwnMine(bot) ? new (require('vec3').Vec3)(mouth.x, mouth.y, mouth.z) : home
  // (WEBS lie where a mineshaft runs, rarely within 64 of home: the trip works the cluster nearest the mine's own level -
  //  4 up or down of its face, within 128 of it - never one deep under it, a cave spider's spawner's)
  if (g.web && !ctx.near) {
    const mm = mem.get().mine; if (!mm || !mm.cursor) return false
    // (ONLY FROM THE LEVEL, the stairs down: called at a new mine's entrance with the webs found at its planned level, the walk
    //  to them went 150b over the surface and the planner dug straight down at the web - into a cave, a 37-block fall, dead
    //  with 124 items, 2026-10-05. The tunnel is level work from the stairs' foot, never a shaft from the top)
    // (ctx.webY: the depth reached - webLevel - is the level then, its flight done or not)
    let wy = ctx.webY != null ? ctx.webY : workY(mm)
    if ((ctx.webY == null && !mm.stairsDone) || Math.abs(Math.floor(bot.entity.position.y) - wy) > 4) return false
    const at = new (require('vec3').Vec3)(mm.cursor.x, wy, mm.cursor.z)
    let nests = await nestsNear(bot, at); const all = await websRound(bot, at, wy, NEST_DY + WEB_DY)
    const wb = webBand(all, at, wy, nests); let webs = wb.webs; wy = wb.y
    if (!webs.length) {
      const nf = nestFor(bot, at, at.y, nests, all, Math.max(1, target - start))
      if (nf) { if (!await putOutNest(bot, nf, nests, ctx)) return false; wy = nf.s.y; nests = await nestsNear(bot, at); webs = await websAtLevel(bot, mm, wy, nests) }
    }
    if (!webs.length) { log('mine', `no cobwebs within ${WEB_R} of the mine's level at y${wy} - no string this way`); return false }
    const w0 = webs.sort((a, b) => world.dist3(a.position, at) - world.dist3(b.position, at))[0]
    log('mine', `${webs.length} cobweb${webs.length > 1 ? 's' : ''} at the mine's level - the nearest at ${move.fmt(w0.position)}, ${Math.round(world.dist3(w0.position, at))}b from the face`)
    // (EVERY web at the level, nearest first, in one trip - never the 24 round the first: the trip cut one web, found none
    //  within 24 of it and ended with three more 40b along the same shaft, 2026-10-05 (operator: "why didn't it get all
    //  the cobwebs in one go"). The level's band only: the spawner's cluster 30 below stays out)
    ctx = Object.assign({}, ctx, { near: { point: w0.position, radius: SHAFT_R }, keepOut: nests, levelY: wy, oreFilter: b => Math.abs(b.position.y - wy) <= WEB_DY })
  }
  const keepOut = ctx.keepOut || await nestsNear(bot, ctx.near ? ctx.near.point : scanAt, ctx.near ? ctx.near.radius : 64)
  let veins = 0; let noRun = 0; let noWhy = null; let onLevel = null; let tunnelEnd = null // (tunnelEnd: where a web trip's own tunnel came into the shaft)
  // never a tunnel mouth in the yard or under the build: near home the trip STARTS only from inside our own mine (the
  // stairs take us down first; audit #27). Judged once, at the start - checked every turn, the first ore's tunnel led away
  // from the mine's recorded path and the trip ended after one vein, 13 iron in 40 minutes (2026-09-27)
  if (((mem.get().home && world.dist2(bot.entity.position, mem.get().home) < 48) || underBuild(world.feetPos(bot))) && !inOwnMine(bot)) { log('mine', 'known ore: not tunnelling from round home or the build - the mine first'); return false }
  while (inv.count(bot, itemName) < target) {
    if ((ctx.shouldStop && ctx.shouldStop()) || Date.now() - t0 > 20 * 60000) break
    await reflex.waitClear()
    // mid-trip, out under the sky round home or the build (a vein that broke into the yard): stop - the trip goes on
    // underground only
    if (world.openSky(bot, world.feetPos(bot)) && (gather.onGrounds(bot.entity.position) || underBuild(world.feetPos(bot)))) { log('mine', 'known ore: out under the sky round home - ending the ore trip'); break }
    if (!inv.bestTool(bot, 'pickaxe', 4) && !await ensurePick(bot)) break
    await keepWorkPick(bot)
    // (AND A SWORD, made from the pack like the pickaxe: the iron one broke among the zombies, a web gives its string to a sword alone, and every web
    //  left - 36 of them - fell out of the scan below unsaid: home with 20 of 101, a stone axe in hand all the way, 2026-12-23 11:19)
    if (!inv.bestTool(bot, 'sword', 4) && (g.web || (inv.count(bot, 'cobblestone') >= 3 && craft().packMakes(bot, 'stone_sword')))) { await craft().keepTool(bot, 'sword', { noWithdraw: true, shouldStop: ctx.shouldStop }).catch(() => false); await craft().packUpTables(bot).catch(() => {}) }
    if (g.web && !inv.bestTool(bot, 'sword')) { log('mine', 'no sword left and none to be made - the webs end here'); break }
    if (inv.freeSlots(bot) <= 2) await base().tossJunk(bot)
    // (ctx.near {point, radius}, ctx.oreFilter: a trip started at one outcrop works that outcrop - its vein and the rock-face
    //  coal round it - never the next-nearest ore anywhere in 64, a 40-block dig down from a hillside; audit 2026-09-28)
    // (ROUND THE TRIP'S OWN STAND IN ITS MINE, not round home: the face at y15 lies 115 from the hilltop home, home's 64 reaches
    //  no deeper than y55 under it - the andesite trip arrived at the face, tunnelled 46 up to a vein under home (83s), got +8 and
    //  dusk called it home; 14-18 andesite a trip all day for the castle's 490, 2026-11-15. Outside its mine the trip never
    //  starts near home (the rule above) - home's 64 as before)
    // (THE ORE WELL BELOW - no shaft down to it, the rule below - OUT OF THE SCAN: refused one at a time, each refusal a new
    //  64-block scan, the andesite trip at a new mine's head read 2864 andesite cells 16-59 under it one scan each, 5 minutes
    //  and 2864 log lines for +12, 2026-11-16 00:29-00:35 (andesite lies in blobs of hundreds). Read once a turn: the feet,
    //  and whether they stand at the mine's own level)
    const meY = Math.floor(bot.entity.position.y)
    // (A WEB TRIP'S LEVEL IS THE SHAFT'S, wherever along it: by our own mine's walls the body was at no level at all out there, and the webs more than 5 under its feet
    //  read as none left - 8 of 36, all hanging at y25-26 off a walk at y33)
    const atLevel = (() => { const mm = mem.get().mine; const y = ctx.levelY != null ? ctx.levelY : inOwnMine(bot) && mm && mm.cursor ? workY(mm) : null; return y != null && Math.abs(bot.entity.position.y - y) <= 4 })()
    const ores = await world.scanBlocks(bot, g.blocks, { maxDistance: ctx.near ? ctx.near.radius : 64, count: 60, point: ctx.near ? ctx.near.point : scanAt, filter: b => !refused.has(k(b.position)) && keepOut.every(q => world.dist3(q, b.position) > NEST_R) && (atLevel || b.position.y >= meY - 5) && !move.inForeign(b.position) && inv.canHarvest(bot, b) && !fluidAround(bot, b.position) && !move.inZone(b.position, 2) && !gather.onGrounds(b.position) && !underBuild(b.position) && (!require('./build').FILLER_ITEMS.test(itemName) || inRock(bot, b.position)) && (!ctx.oreFilter || ctx.oreFilter(b)) })
    if (atLevel) onLevel = world.feetPos(bot)
    // (UP AT A HIGH WEB the low ones are more than 5 under the feet: down to the level by the way it came up, nothing dug, and looked at from there)
    if (!ores.length && g.web && !atLevel && onLevel && !(ctx.shouldStop && ctx.shouldStop())) {
      const to = onLevel; onLevel = null
      if ((await move.goTo(bot, new goals.GoalBlock(to.x, to.y, to.z), { timeoutMs: 60000, stuckMs: 12000, dig: false, place: false, label: 'back to the level of the webs', keepOut, shouldStop: ctx.shouldStop, stopOnWay: true })).ok) continue
    }
    if (!ores.length) { if (!atLevel && veins === 0) log('mine', `known ore: no ${itemName} left to tunnel to from here (none round, or all of it more than 5 under me - no shaft down to it)`); break }
    const me = bot.entity.position
    const o = ores.sort((x, y) => world.dist3(x.position, me) - world.dist3(y.position, me))[0]
    // (an ore well BELOW the feet is a planner's shaft straight down - never, but as the mine's own level work: the web trip's dig
    //  down from the surface broke into a cave and the bot fell 37, 2026-10-05; gather's "never a shaft" rule, here too; audit)
    { if (o.position.y < Math.floor(bot.entity.position.y) - 5 && !atLevel) { refused.add(k(o.position)); log('mine', `${o.name} at ${move.fmt(o.position)} lies ${Math.floor(bot.entity.position.y) - o.position.y} below me - no shaft down to it`); continue } }
    // (a pick that HARVESTS it, not any pick: the stone one worn out, the wooden one dug iron_ore 7.5s for nothing - "+0 (0/2)",
    //  the shears never made and the leaves trip with them, 2026-10-03. One made if the pack has none; else the trip says so)
    if (!inv.canHarvest(bot, o)) {
      // (the ore's own tier: "a pickaxe" is satisfied by the wooden one, and nothing was made; audit)
      const g = craft().GATHER[itemName] || {}
      const want = (g.tier || 2) >= 3 ? 'iron_pickaxe' : 'stone_pickaxe'
      await craft().ensure(bot, want, inv.count(bot, want) + 1, { noWithdraw: base().distHome(bot) > 64, shouldStop: ctx.shouldStop }).catch(() => false)
      await craft().packUpTables(bot).catch(() => {})
      if (!inv.canHarvest(bot, o)) { log('mine', `no pickaxe that takes ${o.name} - the ${itemName} trip ends here`); break }
    }
    // through the rock to it (the planner digs its own tunnel), then the block and its vein
    if (!act.reach(bot, o.position, 4.3)) {
      // (NEVER DUG FROM MORE THAN TWO UNDER IT when rock is under the ore: the drop lies in the hole it leaves, out of the
      //  pickup's reach from the floor. With the look-at goal measured from the eye (patch-mc262.js) the walk ends 4 or 5 under
      //  a wall's ore; open under it - a roof's ore - the drop falls to us; audit 132)
      const goal = new goals.GoalLookAtBlock(o.position, bot.world, { reach: 4 })
      // (A WEB HAS NO SHAPE for the look-at ray to hit: that goal was never met, and every web's walk ended "stuck" beside it. Its own: the eye
      //  within 4 of its middle and nothing solid between; audit)
      if (o.boundingBox !== 'block') { const mid = o.position.offset(0.5, 0.5, 0.5); goal.isEnd = n => { const eye = new (require('vec3').Vec3)(n.x + 0.5, n.y + 1.62, n.z + 0.5); const d = eye.distanceTo(mid); return d <= 4 && (d < 0.1 || !bot.world.raycast(eye, mid.minus(eye).normalize(), d)) } }
      { const seen = goal.isEnd.bind(goal); const open = world.isAirish(world.at(bot, o.position.x, o.position.y - 1, o.position.z)); goal.isEnd = n => (open || o.position.y - n.y <= 2) && seen(n) }
      if (g.web && world.dist3(o.position, bot.entity.position) > 48) { await openWay(bot, o.position, 6, { label: 'by the open way to the webs', keepOut, shouldStop: ctx.shouldStop, stopOnWay: true }).catch(() => null); if (ctx.shouldStop && ctx.shouldStop()) break }
      // (stopOnWay: the first web's walk is minutes long - the dawn and the hurt line asked on it, not after it; audit)
      const r = await move.goTo(bot, goal, { timeoutMs: g.web ? Math.max(120000, world.dist3(o.position, bot.entity.position) * 3000) : 120000, stuckMs: 15000, label: 'to the ore', spare: [itemName], keepOut, shouldStop: ctx.shouldStop, stopOnWay: !!g.web }) /* (a web's tunnel is ~3s a block, 84 blocks to the shaft) */
      // (and the rest of that pocket with it - the ores round the one refused, and round where the walk stuck: the next
      //  nearest was the same pocket past the same flowing water under home, four walks of 73-86s each, 2026-10-04)
      if (!r.ok && !act.reach(bot, o.position, act.ARM)) {
        refused.add(k(o.position))
        const here = bot.entity.position; let more = 0
        for (const q of ores) if (!refused.has(k(q.position)) && (world.dist3(q.position, o.position) <= 3 || (world.dist3(q.position, here) <= 4 && !act.reach(bot, q.position, act.ARM)))) { refused.add(k(q.position)); more++ }
        if (more) log('mine', `the walk to ${o.name} at ${move.fmt(o.position)} failed (${r.why}) - ${more} more ore${more > 1 ? 's' : ''} in that pocket left too`)
        continue
      }
    }
    // (A COBWEB IS NO NATURAL BLOCK to act.dig's rule - "won't dig cobweb - crafted cobweb", 30 times in the first night among them, not one string,
    //  2026-12-23 11:00. Whose place it hangs in is foreign.js's word, which dig asks before all else, force or not; nor one in a zone of ours)
    if (!await act.dig(bot, o.position, { timeoutMs: 20000, noWalk: true, reachMax: act.ARM, force: !!g.web && o.name === 'cobweb' && !move.inZone(o.position) })) {
      refused.add(k(o.position))
      // (one reason, five running: the rule is against the trip, not the web - 30 walks from web to web for the same word the first night; audit)
      const why = act.lastDigWhy() || 'no reason given'; noRun = why === noWhy ? noRun + 1 : 1; noWhy = why
      if (g.web && noRun >= 5) { log('mine', `${noRun} cobwebs refused in a row (${why}) - the webs end here`); break }
      continue
    }
    noRun = 0; veins++; if (g.web && !tunnelEnd) tunnelEnd = world.feetPos(bot)
    if (g.web) veins += await cutWebs(bot, ores.filter(w => w !== o && !refused.has(k(w.position))), target - inv.count(bot, itemName) + 4, ctx.shouldStop) // (+4: some fall where no walk gets)
    for (let i = 0; i < 6 && await takeWallOres(bot); i++) {}
    await act.collectDrops(bot, g.web ? { radius: 6, maxMs: 12000, only: e => !webBetween(bot, e.position) } : { radius: 5, maxMs: 6000 })
  }
  const got = inv.count(bot, itemName) - start
  if (got || veins) log('mine', `tunnelled to ${veins} ${itemName} ore vein(s): +${got} (${inv.count(bot, itemName)}/${target})`)
  // BACK THE WAY IT CAME: the tunnel is open behind us to the stand the trip began from (the mine's own path, near home) -
  // walked, nothing dug or placed. Left where the last vein ended, the way out climbed straight up there, or tunnelled to
  // the entrance and pillared it 40 high (2026-09-28). Failing that, the surfacing rules as before; audit
  // (ctx.backStop: a night's trip is stopped by the dawn, and the dawn is no reason not to walk back)
  const noBack = ctx.backStop || ctx.shouldStop
  if ((veins || ctx.backStop) && world.dist3(bot.entity.position, mouth) > 4 && !(noBack && noBack())) {
    const back = (o) => move.goTo(bot, new goals.GoalBlock(mouth.x, mouth.y, mouth.z), Object.assign({ stuckMs: 12000, label: 'back along the ore tunnel', keepOut, shouldStop: noBack }, o))
    // (BY THE TUNNEL IT DUG: aimed at the mine from the shaft's far end the planner cut a new one, 170b of rock and ~450s of it; to its own tunnel's end
    //  first, through the open shaft; audit)
    if (tunnelEnd && world.dist3(bot.entity.position, tunnelEnd) > 12) {
      const by = o => move.goTo(bot, new goals.GoalNear(tunnelEnd.x, tunnelEnd.y, tunnelEnd.z, 1), Object.assign({ stuckMs: 12000, label: 'back along the ore tunnel', keepOut, shouldStop: noBack }, o))
      const d = world.dist3(bot.entity.position, tunnelEnd); const r1 = await by({ timeoutMs: Math.max(60000, d * 700), dig: false, place: false })
      if (!r1.ok && r1.why !== 'died' && !(noBack && noBack())) await by({ timeoutMs: Math.max(120000, d * 3000), dig: true, place: true, spare: [itemName] })
    }
    const far = world.dist3(bot.entity.position, mouth)
    let r = await back({ timeoutMs: Math.max(90000, far * 700), dig: false, place: false })
    // (A WEB TRIP'S WAY OUT IS NO WAY BACK: it drops 3 here and bridges there - over the real rock not one walk back got through without a block
    //  dug, and "surfacing from here" is a shaft up 200 from home. Tunnelled back to the same stand, at the same level; audit)
    // (AN ORE TRIP'S TOO, WHERE ITS OWN TUNNEL IS NEARER THAN THE DAYLIGHT: one step of two in the dug vein and no walk goes back over it, and "surfacing
    //  from here" was a new shaft 57 up through the hill, 97s, with the mine's own stairs 14 blocks off, 2026-12-23 12:53)
    const up = (move.surfaceYHere(bot) || mouth.y) - bot.entity.position.y; const near = far < up
    if (!r.ok && (g.web || near) && r.why !== 'died' && !(noBack && noBack())) { log('mine', `no open way back along the tunnel (${r.why}) - digging back to ${move.fmt(mouth)}`); r = await back({ timeoutMs: Math.max(120000, far * 3000), dig: true, place: true, spare: [itemName] }) }
    if (!r.ok) log('mine', `could not walk back along the ore tunnel to ${move.fmt(mouth)} (${r.why}) - surfacing from here`)
  }
  return inv.count(bot, itemName) >= target
}

// THE WAY DOWN: the entrance (unless we are in the mine already), then down the chain - each level's foot and the next
// level's stair top beside it - to the active one: the mine's own stairs, WALKED (nothing dug, nothing placed). A flight
// blocked by fallen gravel, a stray block or water is a blocked way, never the planner's own way down: with digging
// allowed a walk to a stair top 20-80 below is a shaft dug straight down it, the death this whole mine exists to avoid
// (reviewer 2026-09-30). A level not yet begun has its first cell in solid rock: opened by the mine's own guarded step
// (fluid, lava, floor), never the planner's. Returns { ok, why } - why 'stopped', 'blocked' (a verdict: the caller counts
// it as a trip that could not reach the face) or 'gone' (the level given up).
// A FLIGHT WALKED DOWN ITS OWN STEPS, in legs: one walk to a foot 90 below left the planner to cut it short, and its best
// partial node was the open hillside straight over the foot - nearer by its count than the stairs' top - so the walk went
// down the outside, stuck on the grass 54 over y15 three trips running, and a finished 91-deep flight was thrown away for a
// new mine, 2026-11-15 08:58-09:02. Each leg is FLIGHT_LEG steps down the flight's own line (the step's feet read there),
// a search the planner finishes; off the line, its top first. Short or bent flights: the one walk, as ever.
const FLIGHT_LEG = 12
function stepFeet (bot, x, z, yGuess) {
  const air = (y) => { const b = world.at(bot, x, y, z); return !!b && world.isAirish(b) && !world.isWaterBlock(b) && !world.isLavaBlock(b) }
  for (let y = yGuess + 2; y >= yGuess - 3; y--) { const fl = world.at(bot, x, y - 1, z); if (air(y) && air(y + 1) && fl && world.isSolid(fl)) return y }
  return null
}
async function walkFlight (bot, top, end, goal, walkTo, stop) {
  const one = q => move.goTo(bot, new goals.GoalBlock(q.x, q.y, q.z), walkTo(q))
  const dx = Math.sign(end.x - top.x); const dz = Math.sign(end.z - top.z)
  const n = Math.max(Math.abs(end.x - top.x), Math.abs(end.z - top.z))
  const me = world.feetPos(bot)
  // (legs only for a long way down: a body at or near the foot's level, off the line - on the level's own floor - takes the
  //  one walk as ever, never up the whole flight and back; audit F55-1)
  if ((dx && dz) || n < FLIGHT_LEG * 2 || me.y - end.y < FLIGHT_LEG * 2) return one(goal)
  const yAt = k => top.y + Math.round((end.y - top.y) * k / n)
  const along = dx ? (me.x - top.x) * dx : (me.z - top.z) * dz
  const aside = dx ? Math.abs(me.z - top.z) : Math.abs(me.x - top.x)
  let k0 = along >= 0 && along <= n && aside <= 1 && Math.abs(me.y - yAt(along)) <= 2 ? along : null
  if (k0 == null) { const r = await one(top); if (!r.ok) return r; k0 = 0 }
  for (let k = k0 + FLIGHT_LEG; k < n - 2; k += FLIGHT_LEG) {
    if (stop && stop()) return { ok: false, why: 'stopped' }
    const x = top.x + dx * k; const z = top.z + dz * k
    const y = stepFeet(bot, x, z, yAt(k))
    if (y == null) break // (a step it cannot read - a cave across the flight: the rest in one walk from here)
    log('mine', `flight leg ${k}/${n} at ${move.fmt({ x, y, z })}`)
    const r = await one({ x, y, z })
    if (!r.ok) return r
  }
  return one(goal)
}
// A PIT IN THE STAIRS, mended as a player would: one block into it. Every flight walk is walked, never dug or placed - a
// step that falls away more than a safe drop (a floor dug out from under it) blocked the mine's stairs for good: "the stairs
// to y21 are blocked (timeout)" three trips running, the mine and its y21 level - the cobweb trip's - about to be thrown
// away, 2026-10-04 (a 4-deep pit at the flight's fifth step). The flight walked down from its top, step by step: where the
// next step's floor lies more than one under this one, a filler block goes in a step below this one's feet, clicked on
// this step's own column. A straight flight only; anything it cannot read or reach, it leaves as it was.
async function mendFlight (bot, top, end, ctx = {}) {
  const dx = Math.sign(end.x - top.x); const dz = Math.sign(end.z - top.z)
  if (dx && dz) return 0 // (a straight flight only)
  const n = Math.max(Math.abs(end.x - top.x), Math.abs(end.z - top.z))
  const air = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isAirish(b) && !world.isWaterBlock(b) && !world.isLavaBlock(b) }
  const feetAt = (x, z, from) => { for (let y = from + 1; y >= from - 8; y--) { const fl = world.at(bot, x, y - 1, z); if (air(x, y, z) && air(x, y + 1, z) && fl && world.isSolid(fl)) return y } return null }
  const filler = () => { const it = inv.items(bot).find(i => require('./build').FILLER_ITEMS.test(i.name)); return it && it.name }
  let prev = { x: top.x, y: top.y, z: top.z }; let mended = 0
  for (let k = 1; k <= n; k++) {
    if (ctx.shouldStop && ctx.shouldStop()) break
    const x = top.x + dx * k; const z = top.z + dz * k
    // A STEP FILLED IN: the flight's own cut (its feet, head and the cell over, one down from the last step) holding a block -
    // our own tower (an escape's climb out of the flight's foot), a gravel fall, a cave wall-up set on the step. Dug from
    // the step above (openCell: natural ground and filler only, never fluid or a structure), then read on
    {
      const ey = Math.max(prev.y - 1, end.y)
      // (the flight's own three cells here - `whole` - and those of them that hold a block - `cut`, what is dug. The plugs
      //  after read the WHOLE: given only the dug cell, "the cell over the column's top" was the stairwell's own head room
      //  and the wall-up went into it - the step at y16 mended, cobblestone set at y17 over it, "walled up 2 cave openings",
      //  and the mine's stairs blocked a step from their foot: no iron, no cobblestone, the scaffold's stock run dry,
      //  2026-11-14 21:07. The next walk down finds that block as a filled step and takes it out again)
      const whole = [ey + 2, ey + 1, ey].map(y => ({ x, y, z }))
      const cut = whole.filter(c => !air(c.x, c.y, c.z))
      const fl = world.at(bot, x, ey - 1, z)
      // (its floor gone as well: opened all the same, the pit below is mended after. Left alone, the TOP of the block in it was read as the step, and every step from there
      //  down was "mended" one too high - blocks set into ten sound steps, and ten more on the next pass; audit)
      if (cut.length && fl) {
        const r = world.dist3(world.feetPos(bot), prev) < 0.5 ? { ok: true } : await move.goTo(bot, new goals.GoalBlock(prev.x, prev.y, prev.z), { timeoutMs: 60000, stuckMs: 12000, dig: false, place: false, label: 'to the filled step', shouldStop: ctx.shouldStop })
        if (!r.ok) break
        // (never a fill that holds back a fluid: the filled cell can be all that keeps a cave's water or lava out of the stairs -
        //  digStep's own guard, and its plugs after; audit)
        const wet = cut.map(c => fluidAround(bot, c, q => cut.some(o => o.x === q.x && o.y === q.y && o.z === q.z))).find(Boolean)
        if (wet) { log('mine', `${wet} beside the filled step at ${move.fmt({ x, y: ey, z })} - left as it is`); break }
        let opened = true
        // (a TABLE standing in them is our own, left where a pickaxe was made on the way: refused as someone's structure, one at x,y,z shut the stairs to the
        //  iron, 2026-12-24 00:13. Only here, in the flight's own cut, and never one on record (openCell looks: act.dig, forced, does not ask that list);
        //  someone else's place and a finished cell of a build act.dig refuses itself; audit)
        for (const c of cut) if (!await openCell(bot, c, { litter: true })) { opened = false; break }
        if (opened) { await plugWater(bot, whole).catch(() => {}); await plugOpenings(bot, whole, { x: dx, z: dz }).catch(() => {}) }
        if (!opened) { log('mine', `the filled step at ${move.fmt({ x, y: ey, z })} would not open`); break }
        log('mine', `mended a filled step in the stairs at ${move.fmt({ x, y: ey, z })} (${cut.length} block${cut.length > 1 ? 's' : ''} dug)`)
        mended++
      }
    }
    const fy = feetAt(x, z, prev.y)
    if (fy == null || fy > Math.max(prev.y - 1, end.y)) break // (a step it cannot read, or one that stands over the flight's own line: left as it is)
    // (a pit is ANY step lower than one down: the flight is cut 1:1, and its walk (walkFlight's legs) reads it so. A 3-deep
    //  cave hole under a step was read as a walkable drop and the mend read on from the cave's floor - the next five REAL
    //  steps "filled" 3 over that line, their floors dug out ("mended a filled step (2 blocks dug)"), the
    //  stairs left with a dip and a walk down them stuck off the line, 2026-11-15 10:39-10:40. The step's own floor filled
    //  instead; the dip it dug is mended the same way, a block a step)
    if (prev.y - fy > 1) {
      // (never under the flight's own foot: the stair ends at its level - a cave under the last steps took three blocks at
      //  y18-20 and the walk stuck at the foot, 2026-10-04)
      const nf = Math.max(prev.y - 1, end.y)
      const cell = { x, y: nf - 1, z }
      if (!air(cell.x, cell.y, cell.z) || !filler()) break
      const r = await move.goTo(bot, new goals.GoalBlock(prev.x, prev.y, prev.z), { timeoutMs: 60000, stuckMs: 12000, dig: false, place: false, label: 'to the pit in the stairs', shouldStop: ctx.shouldStop })
      if (!r.ok) break
      // (a cave open on both sides: nothing beside the step's floor to place it against - the hole filled from its own floor up, a
      //  block on a block. One such step ended the mending of 34, the way down shut there, 2026-12-23 02:11)
      const col = []; for (let y = fy; y < cell.y; y++) col.push({ x, y, z })
      const beside = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]].some(([ax, ay, az]) => { const b = world.at(bot, x + ax, cell.y + ay, z + az); return !!b && world.isSolid(b) })
      let laid = true
      if (!beside) for (const c of col) if (!filler() || !await act.place(bot, c, filler(), { allowZones: ['*'], noWalk: true })) { laid = false; break } // (from the step above only: out of reach, a pit over 3 deep, act.place walked for it - down into the pit, digging; audit)
      if (!laid || !filler() || !await act.place(bot, cell, filler(), { allowZones: ['*'] })) { log('mine', `the pit in the stairs at ${move.fmt(cell)} would not take a block`); break }
      log('mine', `mended a pit in the stairs: a ${prev.y - fy}-block drop at ${move.fmt({ x, y: fy, z })} - a block at ${move.fmt(cell)}`)
      mended++
      prev = { x, y: nf, z }
    } else prev = { x, y: fy, z }
  }
  return mended
}

// THE WAY TO THE ACTIVE LEVEL, flight by flight: each one left at the step the next one's stairs start beside - its foot, or a step half way down it (chooseLevel starts a level
// from there). Walked to the foot every time, the bot passed the y33 branch, stood at y15 and had 18 up and 31 down to find on its own: through the caves, 62s, lost, up to the
// surface - the redstone night of 2026-12-24 05:50. [{ P, leave, t, i, j }]: level P (the j-th) walked down to `leave`, then `t`, level i's first step
const footOf = L => L.stairsEnd || L.cursor
function stepBeside (P, t) {
  const top = P.stairTop; const end = footOf(P); if (!end) return null
  if (world.dist3(end, t) <= 1.5) return end
  if (!top) return null
  const dx = Math.sign(end.x - top.x); const dz = Math.sign(end.z - top.z); const n = Math.max(Math.abs(end.x - top.x), Math.abs(end.z - top.z)); const k = top.y - t.y
  if ((dx && dz) || !n || top.y - end.y !== n || k < 0 || k > n) return null
  const q = { x: top.x + dx * k, y: t.y, z: top.z + dz * k }
  return Math.abs(q.x - t.x) + Math.abs(q.z - t.z) === 1 ? q : null
}
function wayDown (m, to = m.active || 0) {
  const Ls = levelsOf(m); const out = []
  for (let i = to; i > 0;) {
    const t = Ls[i].stairTop; let j = 0; let leave = null
    for (; j < i; j++) { leave = stepBeside(Ls[j], t); if (leave) break }
    if (!leave) { j = i - 1; leave = footOf(Ls[j]) }
    out.unshift({ P: Ls[j], leave, t, i, j }); i = j
  }
  return out
}
function lineDist (p, a, b) {
  const d = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }; const l = d.x * d.x + d.y * d.y + d.z * d.z
  const s = l ? Math.max(0, Math.min(1, ((p.x - a.x) * d.x + (p.y - a.y) * d.y + (p.z - a.z) * d.z) / l)) : 0
  return world.dist3(p, { x: a.x + d.x * s, y: a.y + d.y * s, z: a.z + d.z * s })
}
function armDist (me, L) { const f = footOf(L); if (!f) return Infinity; return Math.min(lineDist(me, L.stairTop || f, f), lineDist(me, f, L.cursor || f)) }
// OUT OF A LEVEL THE WAY DOES NOT GO THROUGH, back up to where it left the way: the redstone in at y-57, the same night goes on for iron or stone at y15, and nothing led up
// from there - the face walk was left to dig its own way, 72 up; audit. (up the stairs, as "out of the mine" is walked; one that fails: by the entrance)
async function upToTheWay (bot, m, way, walkTo, stop) {
  const Ls = levelsOf(m); const on = new Set(way.length ? way.flatMap(w => [w.j, w.i]) : [m.active || 0])
  const me = world.feetPos(bot); const d = Ls.map(L => armDist(me, L)); const best = l => l.reduce((a, i) => d[i] < d[a] ? i : a, l[0])
  const mine = best([...on]); let j = best(Ls.map((L, i) => i)); if (d[j] >= IN_LEVEL || d[mine] <= d[j] + 1.5) return null
  while (!on.has(j)) {
    if (stop && stop()) return { ok: false, why: 'stopped' }
    const w = wayDown(m, j).pop()
    if (w.leave.y > world.feetPos(bot).y) { log('mine', `up from the level at y${Ls[j].level} to ${move.fmt(w.leave)}, on the way to y${Ls[m.active || 0].level}`); const r = await move.goTo(bot, new goals.GoalBlock(w.leave.x, w.leave.y, w.leave.z), walkTo(w.leave)); if (!r.ok) return r }
    j = w.j
  }
  return null
}
// (below the branch: on the way already, or down the wrong arm of it - the rest of that flight and its tunnel - with the climb back to make)
function pastBranch (me, way, n) {
  const { P, leave } = way[n]; const foot = footOf(P); if (world.dist3(leave, foot) < 0.5) return false
  const off = Math.min(lineDist(me, leave, foot), lineDist(me, foot, P.cursor || foot))
  return off < Math.min(...way.slice(n).map(w => armDist(me, w.L)))
}
async function downTheMine (bot, m, ctx = {}) {
  // (NOT THERE, AND NOT NEAR: the walks below are for the stairs - from 1300 blocks off, the boat refused at a shore, the one to the first flight was planned straight across the
  //  country, no boat, no night, no way round anybody's place, 2026-12-24 15:13. No verdict on the mine either: three of those give a level up)
  const toEntrance = async () => {
    const r = await move.travel(bot, m.entrance, { range: 3, shouldStop: ctx.shouldStop, label: 'to mine', underground: true })
    if (!r.ok && !inOwnMine(bot) && world.dist2(bot.entity.position, m.entrance) > 48) { log('mine', `the walk to the mine ended ${Math.round(world.dist2(bot.entity.position, m.entrance))}b short (${r.why}) - no trip`); return { ok: false, why: 'stopped short of the mine' } }
    return null
  }
  if (!inOwnMine(bot) && world.dist3(bot.entity.position, m.entrance) > 3) { const no = await toEntrance(); if (no) return no }
  const Ls = levelsOf(m)
  // (the time a walk gets is its length's: a flight from the entrance to y15 is ~95 down - near 200 cells of stairs - and
  //  a flat 60s ran out at y70 every time, "blocked (timeout)" twice in a day on stairs that were open, one try from a new
  //  mine, 2026-10-03. A real block is the stuck check's - 12s - never the length's)
  const walkTo = p => { const q = bot.entity.position; const len = 2 * Math.abs(q.y - p.y) + Math.hypot(q.x - p.x, q.z - p.z); return { timeoutMs: Math.min(240000, Math.max(60000, len * 400)), stuckMs: 12000, dig: false, place: false, label: 'to mine face', shouldStop: ctx.shouldStop } }
  const way = wayDown(m); for (const w of way) w.L = Ls[w.i]
  { const u = await upToTheWay(bot, m, way, walkTo, ctx.shouldStop); if (u && !move.isVerdict(u)) return u
    if (u) { const no = await toEntrance(); if (no) return no } } // (no way up the stairs: by the entrance, as before)
  for (let n = 0; n < way.length; n++) {
    const { P, leave: foot, t, i } = way[n]
    for (const [p, first] of [[foot, false], [t, i === m.active]]) {
      const back = p === foot && Math.floor(bot.entity.position.y) < p.y && pastBranch(world.feetPos(bot), way, n)
      if (Math.floor(bot.entity.position.y) < p.y && !back) continue // (already below this point of the chain)
      if (ctx.shouldStop && ctx.shouldStop()) return { ok: false, why: 'stopped' }
      if (world.dist3(world.feetPos(bot), p) < 0.5) continue
      const open = [0, 1].every(dy => { const b = world.at(bot, p.x, p.y + dy, p.z); return b && world.isAirish(b) })
      if (first && !open) {
        // (the new level's first step, from the foot beside it: the stairs' own dig)
        const f = fluidAround(bot, t) || fluidAround(bot, { x: t.x, y: t.y + 1, z: t.z })
        if (f && f !== 'unknown') { log('mine', `${f} beside the new level's first step at ${move.fmt(t)}`); abandonMine(m, undefined, true); return { ok: false, why: 'gone' } }
        if (world.dist3(world.feetPos(bot), foot) >= 0.5 || !await digStep(bot, m, foot, t)) { log('mine', `the stairs to y${Ls[i].level} are blocked at ${move.fmt(t)} (the first step would not open)`); return { ok: false, why: 'blocked' } }
        continue
      }
      // (ITS FLOOR DUG AWAY: the redstone taken at the foot lay under the next level's first step, and the step hung over the hole - no walk ends on it: 39s stuck a block short, one
      //  of the three fails that give the level up, 2026-12-24 06:22. Laid again from the foot beside it)
      if (first && !world.isSolid(world.at(bot, t.x, t.y - 1, t.z)) && world.dist3(world.feetPos(bot), foot) < 0.5 && await ensureFloor(bot, t)) log('mine', `the first step to y${Ls[i].level} had no floor - a block at ${move.fmt({ x: t.x, y: t.y - 1, z: t.z })}`)
      const flight = p === foot && P.stairTop && !back && world.dist3(P.stairTop, foot) > 1.5
      const viaFlight = () => flight ? walkFlight(bot, P.stairTop, foot, p, walkTo, ctx.shouldStop) : move.goTo(bot, new goals.GoalBlock(p.x, p.y, p.z), walkTo(p))
      let r = await viaFlight()
      // (blocked on the way to an upper level's foot: that flight mended from its top, and the walk once more - the active
      //  flight's own rule, below)
      if (!r.ok && move.isVerdict(r) && flight && await mendFlight(bot, P.stairTop, foot, ctx) > 0) r = await viaFlight()
      if (!r.ok && move.isVerdict(r) && flight) {
        if (world.dist3(world.feetPos(bot), P.stairTop) > 2) await move.goTo(bot, new goals.GoalBlock(P.stairTop.x, P.stairTop.y, P.stairTop.z), walkTo(P.stairTop)).catch(() => null)
        if (world.dist3(world.feetPos(bot), P.stairTop) <= 2 && await mendFlight(bot, P.stairTop, foot, ctx) > 0) r = await viaFlight()
      }
      if (!r.ok) {
        if (!move.isVerdict(r)) return { ok: false, why: r.why }
        log('mine', `the stairs to y${Ls[i].level} are blocked at ${move.fmt(p)} (${r.why})`)
        return { ok: false, why: 'blocked' }
      }
    }
  }
  // (and the active level's OWN flight to its foot, walked the same way: the face walk after this digs, and from a stair
  //  top it would dig its own way down a blocked flight - 20-100 blocks on a deep level; from the foot it is the level's
  //  floor, flat work. A flight not yet done is being cut by the stairs themselves; reviewer 2026-09-30)
  const A = Ls[m.active || 0]
  if (A && A.stairsDone && A.stairsEnd && Math.floor(bot.entity.position.y) > A.stairsEnd.y && world.dist3(world.feetPos(bot), A.stairsEnd) >= 0.5) {
    if (ctx.shouldStop && ctx.shouldStop()) return { ok: false, why: 'stopped' }
    const viaFlight = () => A.stairTop ? walkFlight(bot, A.stairTop, A.stairsEnd, A.stairsEnd, walkTo, ctx.shouldStop) : move.goTo(bot, new goals.GoalBlock(A.stairsEnd.x, A.stairsEnd.y, A.stairsEnd.z), walkTo(A.stairsEnd))
    let r = await viaFlight()
    // (blocked: the flight walked from its top for a pit in it, and the walk once more if one was mended)
    // (FROM WHERE THE WALK ENDED FIRST: the steps are read from afar and only the broken one is walked to. The climb back to the top came first, ran out of its time 17
    //  short of it, and the mending never began, 2026-12-24 00:14)
    if (!r.ok && move.isVerdict(r) && A.stairTop && await mendFlight(bot, A.stairTop, A.stairsEnd, ctx) > 0) r = await viaFlight()
    if (!r.ok && move.isVerdict(r) && A.stairTop) {
      if (world.dist3(world.feetPos(bot), A.stairTop) > 2) await move.goTo(bot, new goals.GoalBlock(A.stairTop.x, A.stairTop.y, A.stairTop.z), walkTo(A.stairTop)).catch(() => null)
      if (world.dist3(world.feetPos(bot), A.stairTop) <= 2 && await mendFlight(bot, A.stairTop, A.stairsEnd, ctx) > 0) r = await viaFlight()
    }
    if (!r.ok) {
      if (!move.isVerdict(r)) return { ok: false, why: r.why }
      log('mine', `the stairs to y${A.level} are blocked on the way to their foot at ${move.fmt(A.stairsEnd)} (${r.why})`)
      return { ok: false, why: 'blocked' }
    }
  }
  return { ok: true }
}

// (rock tunnelled this trip: a trip that never reached its face is no verdict on the ore - audit)
let tunnelled = 0
function lastTripTunnelled () { return tunnelled }
function resetTripTunnelled () { tunnelled = 0 } // (by the trip's owner - one trip may call mineFor more than once; audit)
async function mineFor (bot, itemName, target, ctx = {}) {
  alsoWant = /^(granite|diorite|andesite|tuff)$/.test(itemName) ? new RegExp('^' + itemName + '$') : null
  let m = mem.get().mine
  const home = mem.get().home
  // a mine belongs near home; one dug before home existed (or far from it) is left behind
  if (m && home && world.dist2(m.entrance, home) > 96) { log('mine', `the old mine at ${move.fmt(m.entrance)} is far from home - starting one here`); m = null }
  if (m && !home && world.dist2(m.cursor, bot.entity.position) > 96) m = null
  // a mine we died in lately - its ground (diedInMine: a fall, the water, lava), or two mob deaths in one spot of it - is left for good
  // (a death in a deeper level's tunnel is that level's: it goes, the levels over it stay)
  ensureLevels(m)
  const dl = m ? diedInMine(m) : -1
  if (dl === 0) log('mine', `died in the mine at ${move.fmt(m.entrance)} lately - abandoning it for a new one`)
  if (dl >= 0) m = abandonMine(m, dl, true) // (a death is danger: given up for good; audit)
  // a "mine" working just under the surface is a trench under whatever stands there
  if (m && m.stairsDone && home && m.level > home.y - 20 && !m.ore) { log('mine', `the mine at ${move.fmt(m.entrance)} works at y${m.level}, too near the surface - abandoning it`); m = abandonMine(m) }
  // an ore trip works where that ore is: the mine's level nearest it, or a new level down from the deepest (pickLevel)
  // (coal is everywhere under the ground: the mine at hand is worked for it - its walls give it, with the cobble - never
  //  left for a new one at coal's richest band: the first coal trip threw the y39 cobble mine away for a hillside at y100
  //  and every cobble trip after would dig new stairs back down, 2026-09-28)
  const g0 = craft().GATHER[itemName]; const webAt = m && g0 && g0.web ? await webLevel(bot, m).catch(() => null) : null
  const ore = (itemName === 'coal' && m) || webAt ? null : await oreLevel(bot, itemName).catch(() => null)
  // (never a new mine for "the wrong level": the mine was thrown away for one and a new staircase dug from the surface -
  //  four entrances round home in one night for andesite, iron and deepslate, 2026-09-30)
  if (webAt) { if ((m.active || 0) !== webAt.i) { setActive(m, webAt.i); saveMine(m) } ctx = Object.defineProperties({}, Object.assign(Object.getOwnPropertyDescriptors(ctx), { webY: { value: webAt.y, enumerable: true } })) } else if (m) m = pickLevel(m, ore, itemName)
  // (not under home's grounds: there every tunnel cell is refused - turn, turn, boxed in, abandoned, every trip; audit)
  if (!m && !ore && !world.openSky(bot, world.feetPos(bot)) && bot.entity.position.y < ((home && home.y) || 64) - 8 && !(home && Math.hypot(bot.entity.position.x - home.x, bot.entity.position.z - home.z) < HOME_CLEAR)) {
    // already underground: tunnel from right here
    const me = world.feetPos(bot)
    let dir = DIRS[0]
    for (const d of DIRS) { const b = world.at(bot, me.x + d.x, me.y, me.z + d.z); if (b && world.isSolid(b) && !fluidAround(bot, { x: me.x + d.x, y: me.y, z: me.z + d.z })) { dir = d; break } }
    m = { entrance: me, dir, cursor: me, level: me.y, stairsDone: true, leg: 0, legPos: 0, blocks: 0 }
    saveMine(m)
    log('mine', `tunnelling from where i stand (${move.fmt(me)}) heading ${dir.x},${dir.z}`)
  }
  if (!m) {
    m = chooseEntrance(bot, ore && ore.y)
    if (!m) { log('mine', 'no safe spot for a mine entrance near home'); return false }
    if (ore) { m.ore = itemName; m.oreY = ore.y }
    m.stairsDir = { x: m.dir.x, z: m.dir.z }
    m.born = Date.now() // (deaths before it are no deaths in it - diedInMine)
    saveMine(m)
    { const h = mem.get().home; log('mine', `new mine at ${move.fmt(m.entrance)} heading ${m.dir.x},${m.dir.z} to y${m.level}${h ? ` (${Math.round(Math.hypot(m.entrance.x - h.x, m.entrance.z - h.z))}b from home)` : ''}`) }
  }
  // (room before the walk, at home: a trip set out with a full pack reached the face, said "pack full - taking the haul
  //  home" at 0 of 11 and walked back - two 60-block crossings for nothing, 2026-10-03)
  { const h = mem.get().home; if (inv.freeSlots(bot) <= 4 && h && world.dist3(bot.entity.position, h) < 24) { log('mine', `pack nearly full (${inv.freeSlots(bot)} free) - the haul in the chest before the walk to the mine`); const B = base(); const g = await B.goHome(bot, { shouldStop: ctx.shouldStop }).catch(() => null); if (g && g.ok) await B.depositAll(bot, { keep: (b, i) => i.name === itemName ? Infinity : B.keepCount(b, i) }).catch(() => {}) } } // (what the trip digs stays in the pack: banked, a cobblestone trip dug its own count again; audit)
  // (an ore trip digs many blocks an ore: the room's sizing for it - 4 sticks for 11 raw_iron wore both picks out; audit A2)
  const oreTrip = !!(craft().GATHER[itemName] && craft().GATHER[itemName].ore)
  // (no cobwebs at the mine's level at all: no trip - before the provisioning and the walk)
  if (craft().GATHER[itemName] && craft().GATHER[itemName].web && !webAt && !(await websAtLevel(bot, m)).length) { log('mine', `no cobwebs within ${WEB_R} of the mine's level at y${workY(m)} - no ${itemName} this way`); return false }
  // (an ore's dig is the rock round it too: ~30 blocks an ore wanted, not the pack's whole room - 14 sticks for 2-6 iron,
  //  a birch felled 100b+ out on every iron trip, 7 trees in two hours, 2026-10-04)
  const digs = () => { const left = Math.max(0, target - inv.count(bot, itemName)); return oreTrip ? (craft().GATHER[itemName].web ? 2 * WEB_R + (m.stairsDone || webAt ? 0 : 3 * Math.max(0, m.cursor.y - (m.level != null ? m.level : m.cursor.y))) : Math.min(left, ctx.kit || left) * 30) : left } /* (a new mine's web trip digs its stairs too - ~140 for 46 steps and the tunnel after; audit) */ // (webs: one tunnel to the shaft, ~2 blocks a step)
  await provisionForMine(bot, digs())
  // an ore showing in a cave wall or a cliff first - and the vein behind it, each block dug bares the next
  if (craft().GATHER[itemName] && craft().GATHER[itemName].ore && await takeKnownOre(bot, itemName, target, ctx)) return true
  // get to the working face
  if (world.dist3(bot.entity.position, m.cursor) > 3) {
    // the way down is the mine's own - entrance, stairs, tunnel - unless we are already in it. Judged by distance on
    // the map alone, standing 40 blocks over the face counted as "near" and the planner took a way down through a cave
    // lake at night; Drowned killed the bot in it (2026-09-24).
    // (the stairs blocked on the way down is a trip that could not reach the face - counted below - and no face walk from
    //  wherever the walk stopped: that walk digs)
    const down = await downTheMine(bot, m, ctx)
    if (down.why === 'gone') return false
    const r = down.ok ? await move.goTo(bot, new goals.GoalBlock(m.cursor.x, m.cursor.y, m.cursor.z), { timeoutMs: 120000, stuckMs: 15000, label: 'to mine face' }) : down
    // (busy or stopped on the way is no verdict on the mine - a fight in the stairwell abandoned a whole mine for a new one)
    if (!r.ok && !move.isVerdict(r)) return false
    // (a real verdict once - a flooded step, a gravel fall - is no reason to throw away stairs, cursor and ore history:
    //  three trips that could not reach the face, then a new mine; reaching it clears the count - audit 2026-09-28)
    if (!r.ok) {
      m.faceFails = (m.faceFails || 0) + 1; saveMine(m)
      if (m.faceFails < 3) { log('mine', `can't reach the mine face at ${move.fmt(m.cursor)} (${r.why}) - ${m.faceFails} of 3 before a new mine`); return false }
    } else if (m.faceFails) { m.faceFails = 0; saveMine(m) }
    if (!r.ok) {
      log('mine', `can't reach the mine face at ${move.fmt(m.cursor)} (${r.why}) - three trips now; ${m.active ? 'giving up this level' : 'starting a new mine'}`)
      abandonMine(m)
      return false
    }
  }
  // down in the mine now: the known ore from here (from round home it waited for the stairs - #27)
  if (craft().GATHER[itemName] && craft().GATHER[itemName].ore && inOwnMine(bot) && await takeKnownOre(bot, itemName, target, ctx)) return true
  // (webs are found, never dug for: no tunnel on the chance of one)
  if (craft().GATHER[itemName] && craft().GATHER[itemName].web && (m.stairsDone || webAt)) { log('mine', `no cobwebs taken from the mine for ${itemName} (${inv.count(bot, itemName)}/${target})`); return false }
  // (stopped in the known ore: no plug in the tunnel for a trip that is over; audit)
  if (ctx.shouldStop && ctx.shouldStop()) { saveMine(m); return inv.count(bot, itemName) >= target }
  log('mine', `mining for ${itemName} (${inv.count(bot, itemName)}/${target}) at ${move.fmt(m.cursor)}`)
  if (ctx.seal) await sealBehind(bot, m)
  let lastSave = Date.now()
  let fails = 0
  // THE TURN: blocked ahead, left of the heading, then right - never back, the corridor we came down is spent by
  // definition - and both sides blocked is boxed in. Only a step that BROKE rock forgives: a step back through the
  // corridor already dug "succeeds" too, and with both turns at a leg's end blocked the loop ran the same 13 cells back
  // and forth, forgiving itself each run, 8 minutes and more with no stone (2026-09-28)
  let turnFrom = null; let turnSide = 0
  let spinAt = Date.now(); let spins = 0
  let foot = !!m.stairsDone // (the known ore was asked for from this level's floor)
  while (inv.count(bot, itemName) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    // 30 passes in under a second is a loop with nothing happening in it (two such spins today): stop
    if (++spins >= 30) { if (Date.now() - spinAt < 1000) { log('mine', 'the mine loop is spinning without progress - stopping this trip'); saveMine(m); return false } spins = 0; spinAt = Date.now() }
    const why = mineShouldPause(bot, ctx)
    if (why === 'no pickaxe') { if (!await ensurePick(bot)) return false; continue }
    if (why) { log('mine', `pausing: ${why}`); saveMine(m); return inv.count(bot, itemName) >= target }
    // (AN ORE ONLY AN IRON PICKAXE TAKES, and none left: every block on is for nothing, and the ore in the face goes with it, broken by a stone one; audit)
    if (g0 && g0.tier >= 3 && inv.toolTier(bot, 'pickaxe') < g0.tier) { log('mine', `no pickaxe left that takes ${itemName} - the trip ends here (${inv.count(bot, itemName)}/${target})`); saveMine(m); return false }
    // THE STAIRS JUST CAME DOWN TO THEIR LEVEL: the known ore, from here, before a step of blind tunnel. It was asked for at the
    // trip's start, at a new mine's entrance, where all of it lies "more than 5 under me", and not again: 96 steps of stairs to
    // y19, then 20 cells of tunnel past 494 raw_iron round y11, dusk and home with none, 2026-12-23 01:59 (each new level's too)
    if (!m.stairsDone) foot = false
    else if (!foot) { foot = true; saveMine(m); const g = craft().GATHER[itemName]; if (g && g.ore && !g.web) { log('mine', `the stairs are down at y${m.cursor.y} - the known ${itemName} from here first`); if (await takeKnownOre(bot, itemName, target, ctx)) return true; continue } }
    await reflex.waitClear()
    if (!inv.bestTool(bot, 'pickaxe', 4)) { if (!await ensurePick(bot)) { saveMine(m); return false } }
    await keepWorkPick(bot)
    if (inv.freeSlots(bot) <= 2) {
      await base().tossJunk(bot)
      if (inv.freeSlots(bot) <= 2 && ctx.seal) {
        // never walk the haul up to the surface in the dark: wait in the sealed tunnel for morning
        saveMine(m)
        log('mine', 'pack full at night - waiting in the tunnel until morning')
        await sealBehind(bot, m)
        // (waits only while sealed - a ctx whose seal ends at dawn goes on: the haul home by day and back down, not a full
        //  pack waiting in the tunnel all day; audit 2026-10-03. A plain seal: true waits for its stop as before)
        while (ctx.seal && !(ctx.shouldStop && ctx.shouldStop())) await move.sleep(3000)
        if (ctx.shouldStop && ctx.shouldStop()) return inv.count(bot, itemName) >= target
        continue
      }
      if (inv.freeSlots(bot) <= 2) {
        saveMine(m)
        log('mine', 'pack full - taking the haul home')
        await base().depositHaul(bot, { shouldStop: ctx.shouldStop })
        // (no room made - the chests full, no chest to be had: down again full is a walk for nothing; audit)
        if (inv.freeSlots(bot) <= 2) { log('mine', 'pack still full after the deposit - the trip ends'); saveMine(m); return inv.count(bot, itemName) >= target }
        await provisionForMine(bot, digs())
        const down = await downTheMine(bot, m, ctx)
        if (!down.ok) { log('mine', `couldn't get back down to the face (${down.why})`); return false }
        const r = await move.goTo(bot, new goals.GoalBlock(m.cursor.x, m.cursor.y, m.cursor.z), { timeoutMs: 180000, stuckMs: 20000, label: 'back to mine face' })
        if (!r.ok) { log('mine', `couldn't get back to the face (${r.why})`); return false }
      }
    }
    // every step starts from the cursor: if we are not standing there (knocked back, climbed onto a
    // block), get back first - digging ahead of a cursor we are not at livelocked ("blocked - turning"
    // every 25s, zero cobble, for as long as it was left)
    const here = world.feetPos(bot)
    if (Math.abs(here.x - m.cursor.x) + Math.abs(here.z - m.cursor.z) > 1 || Math.abs(here.y - m.cursor.y) > 1) {
      const back = await move.goTo(bot, new goals.GoalBlock(m.cursor.x, m.cursor.y, m.cursor.z), { timeoutMs: Math.max(30000, Math.min(180000, world.dist3(here, m.cursor) * 3000)), stuckMs: world.dist3(here, m.cursor) > 8 ? 15000 : 8000, label: 'back to mine face' }) /* (30s for a knock-back; from an ore 40 off the way back is dug again, 3s a block, and out of time was a strike on the mine; audit) */
      // (one lost walk back is a strike, the stairs' three - not the mine: a knock-back by a fight and one 30s walk threw away
      //  a mine an hour old, 2026-10-03)
      if (!back.ok && !move.isVerdict(back)) { log('mine', `back to the mine face at ${move.fmt(m.cursor)}: ${back.why} - no strike, the next trip goes on`); return false } // (a reflex's interruption is no fault of the mine: 'interrupted' counted a strike, 2026-10-03)
      if (!back.ok) { m.faceFails = (m.faceFails || 0) + 1; saveMine(m); if (m.faceFails < 3) { log('mine', `lost the mine face at ${move.fmt(m.cursor)} (${back.why}) - ${m.faceFails} of 3 before a new mine`); return false } log('mine', `lost the mine face at ${move.fmt(m.cursor)} (${back.why}) - three times now, abandoning this mine`); abandonMine(m); return false }
    }
    const b0 = broken
    const ok = m.stairsDone ? await tunnelStep(bot, m) : await stairStep(bot, m)
    // (a web trip digs the stairs down only: at the level, the webs - and the trip ends there, never a blind tunnel for them)
    if (craft().GATHER[itemName] && craft().GATHER[itemName].web && m.stairsDone) { saveMine(m); log('mine', `the stairs are down at y${m.cursor.y} - to the cobwebs`); return await takeKnownOre(bot, itemName, target, ctx) }
    if (!ok) {
      if (++fails >= 3) {
        if (turnSide >= 2) {
          // A FACE BOXED IN IS NOT A LOST MINE: the stairs down are the work (a 90-block flight, ~8 minutes) - back to their
          //  foot and the tunnel another way, never under the stairs (back along them takes their floor). Water beside the
          //  face boxed the y15 tunnel in, the whole mine was given up, and the next iron run dug a new one from the surface
          //  for 2 ingots, 2026-10-07 01:35-01:44. Each heading once; with none left, as before
          const foot = m.stairsDone && m.stairsEnd
          const sd = m.stairsDir || m.dir
          const tried = (m.faceHeadings = m.faceHeadings || [{ x: sd.x, z: sd.z }])
          const next = foot ? DIRS.find(d => !(d.x === -sd.x && d.z === -sd.z) && !tried.some(t => t.x === d.x && t.z === d.z)) : null
          if (next) {
            tried.push({ x: next.x, z: next.z })
            log('mine', `boxed in at ${move.fmt(m.cursor)} - back to the stairs' foot at ${move.fmt(foot)}, the tunnel heading ${next.x},${next.z} (${tried.length - 1} of ${DIRS.length - 2} other ways)`)
            m.cursor = clone(foot); m.dir = { x: next.x, z: next.z }; m.legPos = 0; m.leg = 0; m.shiftDir = null; m.caveRun = 0; m.farShift = false
            saveMine(m); fails = 0; turnFrom = null; turnSide = 0
            continue
          }
          log('mine', `boxed in at ${move.fmt(m.cursor)} - ahead, left and right all blocked${foot ? ', every way from the stairs\' foot tried' : ''} - abandoning this mine`); abandonMine(m); return false
        }
        // stairs blocked (water, lava, a cave) well above the working depth: still under the rock, this is a depth like
        // any for cobble - tunnel here and keep the stairs already dug. On a cave-riddled mountain five new staircases
        // in an hour ended "blocked, far above the working depth" (2026-09-24). Only a staircase still near the surface
        // (under the castle, the hut) is no mine.
        if (!m.stairsDone && m.cursor.y > m.level + 12) {
          // (the ACTIVE level's stairs: a deeper level blocked within 8 of its top is dropped, not the mine)
          if (m.stairTop.y - m.cursor.y < 8) { log('mine', `the stairs are blocked at y${m.cursor.y}, ${m.active ? 'just under the level above' : 'just under the surface'} - abandoning ${m.active ? 'this level' : 'this mine'}`); abandonMine(m); return false }
          // AN ORE TRIP GOES ON DOWN: the band it was dug for lies well under the blockage - a new flight from here, another
          //  way (descend: clear of the stairs above), never a tunnel at the wrong depth. The iron trip met a cave at y82, its
          //  band at y11-30, and tunnelled at y82 - caves, walling, boxed in, 0 iron in 8 minutes, 2026-10-06
          // (THE NEW FLIGHT'S FIRST STEP dug from here, the foot beside it - downTheMine's own rule: left as a cursor in solid
          //  rock, the walk "back to the face" could not reach it, the escape towered 16 up the old flight's foot and every
          //  trip after found the stairs "blocked on the way to their foot", 2026-10-07 00:18. A first step that will not open
          //  - a build over it, fluid - gives that level up (descentStart then tries another way) - three ways at most)
          const want = m.level
          if (oreTrip && ore && ore.y < m.cursor.y - 12 && levelsOf(m).length < MAX_LEVELS) {
            const foot = { x: m.cursor.x, y: m.cursor.y, z: m.cursor.z }
            m.stairsDone = true; m.level = foot.y; m.stairsEnd = clone(foot)
            let on = false
            for (let k = 0; k < 3 && !on; k++) {
              if (!descend(m, m.active, want, ore.y)) break
              if (await digStep(bot, m, foot, m.cursor)) { on = true; m.blocks++ } else abandonMine(m)
            }
            if (on) { saveMine(m); log('mine', `the stairs are blocked at y${foot.y} - on down to y${want} another way, for the ${itemName} band at y${ore.y}`); fails = 0; turnFrom = null; turnSide = 0; continue }
            m.stairsDone = false; m.level = want; m.stairsEnd = null // (no way on down clear of the stairs: as before)
          }
          log('mine', `the stairs are blocked at y${m.cursor.y} - tunnelling at this depth`)
          m.oreY = m.cursor.y // (the band this level works is the one it reached - never the one it was dug for: audit)
        }
        // hazard ahead: turn this leg
        log('mine', `blocked at ${move.fmt(m.cursor)} - turning`)
        if (!turnFrom) { turnFrom = { x: m.dir.x, z: m.dir.z }; turnSide = 1; m.dir = { x: -turnFrom.z, z: turnFrom.x } } else { turnSide = 2; m.dir = { x: turnFrom.z, z: -turnFrom.x } }
        m.legPos = 0
        fails = 0
        if (!m.stairsDone) { m.stairsDone = true; m.level = m.cursor.y; m.stairsEnd = { x: m.cursor.x, y: m.cursor.y, z: m.cursor.z } }
      }
    } else { fails = 0; if (broken > b0) { turnFrom = null; turnSide = 0 } }
    if (Date.now() - lastSave > 15000) { saveMine(m); lastSave = Date.now() }
  }
  saveMine(m)
  return true
}

// Night mining: plug the passage behind us so nothing follows us down. The pathfinder digs back
// through the plug (dirt/cobble are natural) in the morning.
async function sealBehind (bot, m) {
  const me = world.feetPos(bot)
  const back = { x: me.x - m.dir.x, z: me.z - m.dir.z }
  const up = m.stairsDone ? 0 : 1 // on the stairs the cell behind is one step up
  // THE WHOLE PASSAGE, NOT ITS MIDDLE: the tunnel is three wide and three high since openTunnelCell takes the side columns
  // (below) - the plug stayed the two blocks of the one-wide days, feet and head of the middle column, and whatever came
  // down the stairs walked past it through either side. In the tunnel every open cell of the 3x3 behind is filled (the
  // middle column first: with filler short, the most shut that can be); on the stairs - one wide - the two as before.
  const side = { x: -m.dir.z, z: m.dir.x }
  const cells = []
  if (m.stairsDone) { for (const k of [0, 1, -1]) for (const dy of [0, 1, 2]) cells.push({ x: back.x + side.x * k, y: me.y + dy, z: back.z + side.z * k }) } else for (const dy of [0, 1]) cells.push({ x: back.x, y: me.y + up + dy, z: back.z })
  let placed = 0; let open = 0; const way = []
  for (const p of cells) {
    const c = world.at(bot, p.x, p.y, p.z)
    if (!c || !world.isAirish(c)) continue
    const f = fillerItem(bot)
    if (f && await act.place(bot, p, f.name)) { placed++; if (p.x === back.x && p.z === back.z && p.y <= me.y + up + 1) way.push({ ...p, name: f.name }) } else open++
  }
  // (what stands in our own way out, for openPlug)
  if (way.length) { m.plugs = (m.plugs || []).concat([{ at: { x: me.x, y: me.y, z: me.z }, cells: way }]).slice(-6); saveMine(m) }
  // (what happened, not what was meant: a plug with cells still open is said so)
  if (placed || open) log('mine', `sealed the passage behind me (${placed} blocks${open ? `, ${open} cell(s) still open - ${fillerItem(bot) ? 'would not place' : 'out of filler'}` : ''})`)
}

// OUR OWN PLUG OUT OF OUR OWN WAY: the way out of the mine is walked, not dug (the stairs are kept), so the plug laid for the night shut it - no path up the
// stairs, 4 minutes round by the caves, a skeleton in them, 2026-12-23 19:52. Its feet and head cells taken out, the last one laid first; what is not the
// block we put there is let be. Only from inside: one that cannot be walked to stays noted, and the climb goes on as it did
// (only one between us and the entrance: a plug of a deeper level, or one we stand outside of, is not in the way; audit)
async function openPlug (bot, { shouldStop } = {}) {
  const m = mem.get().mine; if (!m || !(m.plugs || []).length) return
  // (how far down the way in a place lies, and how far off it: measured on the line between its points - a tunnel has only its two ends)
  const pts = minePath(m)
  const down = q => {
    let best = { at: 0, d: Infinity }; let run = 0
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)]; const b = pts[i]; const len = world.dist3(a, b)
      const t = len ? Math.max(0, Math.min(1, ((q.x - a.x) * (b.x - a.x) + (q.y - a.y) * (b.y - a.y) + (q.z - a.z) * (b.z - a.z)) / (len * len))) : 0
      const d = world.dist3({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t }, q)
      if (d < best.d) best = { at: run + len * t, d }
      run += len
    }
    return best
  }
  for (const g of m.plugs.slice().reverse()) {
    if (shouldStop && shouldStop()) return
    if (g.cells.some(c => !world.at(bot, c.x, c.y, c.z))) continue // (not loaded: not known to stand, no walk to it; audit)
    const left = () => g.cells.filter(c => { const b = world.at(bot, c.x, c.y, c.z); return !b || b.name === c.name })
    if (!left().length) { m.plugs = m.plugs.filter(q => q !== g); saveMine(m); continue }
    { const p = down(g.at); if (p.d > 8 || p.at > down(bot.entity.position).at + 1.5) continue }
    if (left().length && world.dist3(bot.entity.position, g.at) > 1.5) {
      const r = await move.goTo(bot, new goals.GoalBlock(g.at.x, g.at.y, g.at.z), { timeoutMs: 60000, stuckMs: 10000, dig: false, label: 'to our plug', shouldStop })
      if (!r.ok) continue
    }
    // (never opened onto a mob waiting at it: 20s for it to go. Still there, it is met awake, not with a creeper's face in the hole at once; audit)
    const at = Date.now(); const by = () => reflex.hostiles(12).some(h => h.e.name !== 'bat' && g.cells.some(c => world.dist3(h.e.position, c) < 5))
    while (by() && Date.now() - at < 20000 && !(shouldStop && shouldStop())) await move.sleep(500)
    for (const c of left().sort((a, b) => b.y - a.y)) await act.dig(bot, c, { noWalk: true, timeoutMs: 12000 })
    if (left().length) continue
    log('mine', `took our plug out of the way at ${move.fmt(g.at)}`)
    m.plugs = m.plugs.filter(q => q !== g); saveMine(m)
  }
}

// A tunnel that breaks into a cave is a door for every mob in that cave (a zombie and a skeleton came in
// through one and killed the bot on its own stairs). Wall up any opening beside the new cells: the
// side walls (across the direction of travel) and the ceiling over the top cell.
async function plugOpenings (bot, cells, along) {
  const filler = () => fillerItem(bot)
  const side = { x: -along.z, z: along.x }
  // the outside of the face only: a side neighbour that is not itself one of the new cells, and the cell over each
  // column's top (with a three-wide face the cells beside the middle column are tunnel, not cave)
  const isCell = p => cells.some(o => o.x === p.x && o.y === p.y && o.z === p.z)
  const holes = []
  for (const c of cells) {
    for (const k of [1, -1]) { const h = { x: c.x + side.x * k, y: c.y, z: c.z + side.z * k }; if (!isCell(h)) holes.push(h) }
    const up = { x: c.x, y: c.y + 1, z: c.z }
    if (!isCell(up)) holes.push(up)
  }
  let n = 0
  for (const h of holes) {
    const b = world.at(bot, h.x, h.y, h.z)
    if (!b || !(world.isAirish(b) || world.isWaterBlock(b))) continue
    if (/torch/.test(b.name)) continue
    const f = filler()
    if (!f) break
    if (await act.place(bot, h, f.name, { sneak: false }).catch(() => false)) n++
  }
  if (n) log('mine', `walled up ${n} cave opening${n > 1 ? 's' : ''} beside the tunnel`)
  lastPlugs = n
  return n
}

// Water let in by the cells just dug: plug it at once, the way a player slaps a block on a leak. Returns false
// when it can't be plugged (retreat - a flooding staircase drowned the bot twice).
async function plugWater (bot, cells) {
  const seen = new Set()
  for (const c of cells) {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const k = `${p.x},${p.y},${p.z}`
      if (seen.has(k) || cells.some(o => o.x === p.x && o.y === p.y && o.z === p.z)) continue
      seen.add(k)
      const b = world.at(bot, p.x, p.y, p.z)
      if (!b || !world.isWaterBlock(b)) continue
      const f = fillerItem(bot)
      if (!f || !await act.place(bot, p, f.name, { sneak: false }).catch(() => false)) { log('mine', `water breaking in at ${move.fmt(p)} and nothing to stop it - backing out`); return false }
      log('mine', `plugged water at ${move.fmt(p)}`)
    }
  }
  // water already in the cells themselves (it flowed in before the plug): fill them and give this way up
  for (const c of cells) { const b = world.at(bot, c.x, c.y, c.z); if (b && world.isWaterBlock(b)) { log('mine', 'the tunnel is flooding - backing out'); return false } }
  return true
}

// Under the footprint of a protected zone (the castle, the base)? Mines never dig there, at any depth.
// (and the ground under the build, the one rule of move.underBuild - its footprint +8: the mine's own stairs and face kept
//  only +2 off it, a cursor could tunnel inside the margin under the castle; the audit, 2026-09-27. A column with no y is
//  judged below the build's floor, where the mine always is)
// (the castle and the base at any depth, as ever; the zones on the ground - the orchard's saplings, the farm, the pen - only
//  near their floor: 53 sapling boxes over the hill refused the new mine's stairs at y45-49, 65 blocks under the saplings,
//  and two levels were given up for it, 2026-11-15 09:03. A column with no y is the mine's depth, as above)
const DEEP_ZONES = new Set(['build', 'built', 'base'])
const ZONE_UNDER = 6
function underOwnZone (p) {
  const y = p.y != null ? p.y : -64
  return move.zones.some(z => p.x >= z.x1 - 2 && p.x <= z.x2 + 2 && p.z >= z.z1 - 2 && p.z <= z.z2 + 2 && (DEEP_ZONES.has(z.label) || z.y1 == null || y >= z.y1 - ZONE_UNDER)) || move.underBuild({ x: p.x, y, z: p.z })
}

// ONE STAIR STEP from c into q (three high), the stairs' guarded dig: never under a build, never beside fluid, never onto
// lava or water, the leaks plugged, the openings walled, a floor under it, then stepped into. (A new level's first cell
// is one of these from the foot beside it - never the planner's dig; reviewer 2026-09-30)
async function digStep (bot, m, c, q) {
  // (never a dig beside a floor of ours that rests on nothing: the step's own cell is level with the cursor's floor, and
  //  taking it dropped the gravel under the bot into a 12-deep cave - 13 down and buried, 2026-10-03; the leg turns)
  if (fallingOverNothing(bot, c.x, c.y - 1, c.z)) { log('mine', `my floor at ${move.fmt({ x: c.x, y: c.y - 1, z: c.z })} is ${world.at(bot, c.x, c.y - 1, c.z).name} over nothing - not digging beside it`); return false }
  if (underOwnZone(q)) { log('mine', `the stairs would run under a protected build at ${move.fmt(q)}`); return false }
  { const h = mem.get().home; if (h && Math.hypot(q.x - h.x, q.z - h.z) < HOME_CLEAR) { log('mine', `the stairs would run under home's grounds at ${move.fmt(q)}`); return false } } // (the tunnels' own rule)
  const cells = [{ x: q.x, y: q.y + 2, z: q.z }, { x: q.x, y: q.y + 1, z: q.z }, q]
  for (const cell of cells) {
    const f = fluidAround(bot, cell, p => cells.some(o => o.x === p.x && o.y === p.y && o.z === p.z) || (p.x === c.x && p.z === c.z))
    if (f) { log('mine', `${f} next to the stairs at ${move.fmt(cell)}`); return false }
  }
  const below = world.at(bot, q.x, q.y - 1, q.z)
  if (!below || world.isLavaBlock(below) || world.isWaterBlock(below)) return false
  for (const cell of cells) if (!await openCell(bot, cell)) return false
  if (!await plugWater(bot, cells)) return false
  await plugOpenings(bot, cells, { x: q.x - c.x, z: q.z - c.z })
  if (!await ensureFloor(bot, q)) return false
  return stepInto(bot, q)
}
async function stairStep (bot, m) {
  const c = m.cursor
  if (c.y <= m.level) { m.stairsDone = true; m.stairsEnd = { x: c.x, y: c.y, z: c.z }; m.legPos = 0; log('mine', `stairs reached y${c.y} - tunnelling`); return true }
  const q = { x: c.x + m.dir.x, y: c.y - 1, z: c.z + m.dir.z }
  if (!await digStep(bot, m, c, q)) return false
  m.cursor = q; m.blocks++
  await takeWallOres(bot)
  await maybeTorch(bot, m)
  return true
}

// CAVE-RIDDLED ROCK: a leg that walls up openings step after step puts back most of what it digs - 2-3 cobble a step
// against 2-3 mined, a 256-cobble trip netted almost nothing by dusk, 2026-09-29. A running count of the walling; past
// its mark the leg ends and the next one shifts three times as far, out of the cave's reach
let lastPlugs = 0
const CAVE_MARK = 4
async function tunnelStep (bot, m) {
  const c = m.cursor
  if (m.legPos > 0 && (m.caveRun || 0) >= CAVE_MARK && m.legPos < LEG_LEN) { log('mine', `the leg runs through caves (walling ~${Math.round(m.caveRun * 0.3)} a step) - ending it and shifting clear`); m.legPos = LEG_LEN; m.farShift = true }
  if (m.legPos >= LEG_LEN) {
    // shift sideways and come back the other way (serpentine keeps the mine compact). The sideways
    // direction is fixed for the whole mine: derived from the flipping heading it alternated, and every leg
    // after the second ran back through an already-dug corridor - no new stone at all
    if (!m.shiftDir) m.shiftDir = { x: -m.dir.z, z: m.dir.x }
    const side = m.shiftDir
    const shift = m.farShift ? SHIFT * 3 : SHIFT
    for (let i = 0; i < shift; i++) {
      const q = { x: m.cursor.x + side.x, y: m.cursor.y, z: m.cursor.z + side.z }
      if (!await openTunnelCell(bot, m, m.cursor, q)) return false
    }
    m.dir = { x: -m.dir.x, z: -m.dir.z }
    m.legPos = 0; m.farShift = false; m.caveRun = 0
    m.leg++
    return true
  }
  const q = { x: c.x + m.dir.x, y: c.y, z: c.z + m.dir.z }
  lastPlugs = 0
  if (!await openTunnelCell(bot, m, c, q)) return false
  m.caveRun = (m.caveRun || 0) * 0.7 + lastPlugs // (a running sum: steady walling of ~1.2 a step reaches the mark)
  m.legPos++
  return true
}

// (m: the mine record the step works on - its cursor and count are written HERE, never through mem.get().mine: a second
//  writer round saveMine, the record the loop holds and the one in memory could part; 2026-09-30)
async function openTunnelCell (bot, m, from, q) {
  if (fallingOverNothing(bot, from.x, from.y - 1, from.z)) { log('mine', `my floor at ${move.fmt({ x: from.x, y: from.y - 1, z: from.z })} is ${world.at(bot, from.x, from.y - 1, from.z).name} over nothing - not digging beside it`); return false } // (the stairs' rule; audit)
  if (underOwnZone(q)) return false // never under the castle or the base
  // (nor under home's grounds at any depth: the y79 legs turned and turned again until they ran 10 blocks from the bed, into
  //  the rock round an old shaft - the night's climb out came up beside it and a zombie knocked the bot down it, 2026-10-02)
  { const h = mem.get().home; if (h && Math.hypot(q.x - h.x, q.z - h.z) < HOME_CLEAR) return false }
  // rock over the tunnel: the surface at least two above its three-high roof. A level tunnel on a hillside ran out
  // into the open slope and walled up the "cave openings" - the sky - with cobble and torches: a cut across the hill
  // that looked like a building (2026-09-24). Open ground ahead is a blocked step: the leg turns back into the hill.
  const gy = world.groundY(bot, q.x, q.z, q.y + 48)
  if (gy == null || gy < q.y + 4) return false
  // three high AND three wide: 9 cobble a step for the same walk and checks as 3. The step's fixed work (stepping in,
  // checking for water, walling up cave openings, the floor, the wall ores, a torch) was ~5s against ~1.8s of digging,
  // 0.45 cobble a second for a 33,000-cobble build (2026-09-24). The middle column is the tunnel; the side columns are
  // taken when they can be (fluid beside one or a block that won't come out skips that column, never the step).
  const along = { x: q.x - from.x, z: q.z - from.z }
  const side = { x: -along.z, z: along.x }
  const column = k => [2, 1, 0].map(dy => ({ x: q.x + side.x * k, y: q.y + dy, z: q.z + side.z * k }))
  const mid = column(0)
  const sides = [column(1), column(-1)].filter(col => !underOwnZone(col[0]))
  // (open already: the column we stand in and the face we dug last step)
  const behind = p => [-1, 0, 1].some(k => p.x === from.x + side.x * k && p.z === from.z + side.z * k)
  const inFace = p => mid.concat(...sides).some(o => o.x === p.x && o.y === p.y && o.z === p.z)
  for (const cell of mid) {
    const f = fluidAround(bot, cell, p => behind(p) || inFace(p))
    if (f) { log('mine', `${f} beside the tunnel at ${move.fmt(cell)}`); return false }
  }
  for (const cell of mid) if (!await openCell(bot, cell)) return false
  const opened = mid.slice()
  for (const col of sides) {
    if (col.some(cell => fluidAround(bot, cell, p => behind(p) || inFace(p)))) continue
    let ok = true
    for (const cell of col) if (!await openCell(bot, cell)) { ok = false; break }
    if (ok) opened.push(...col)
  }
  const cells = opened
  if (!await plugWater(bot, cells)) return false
  await plugOpenings(bot, cells, { x: q.x - from.x, z: q.z - from.z })
  if (!await ensureFloor(bot, q)) return false
  if (!await stepInto(bot, q)) return false
  m.cursor = { x: q.x, y: q.y, z: q.z }; m.blocks = (m.blocks || 0) + cells.length; tunnelled += cells.length
  await takeWallOres(bot)
  await maybeTorch(bot, m)
  return true
}

module.exports = { spawnerMob, nestWay, nestFor, putOutNest, openPlug, webLevel, lookForWebs, websDue, websNone, lastTripTunnelled, resetTripTunnelled, mineFor, chooseEntrance, takeWallOres, takeKnownOre, inOwnMine, oreLevel, mineBox, minePath, ensureLevels, levelsOf, setActive, saveMine, chooseLevel, pickLevel, descentStart, flightCells, abandonMine, downTheMine }
