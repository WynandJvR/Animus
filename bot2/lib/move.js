'use strict'
// THE movement layer. Every walk in the bot goes through goTo/travel. One Movements profile,
// built per call from two switches (dig, place) plus the protected zones. Arrival is VERIFIED
// with goal.isEnd (pathfinder's own goto resolves "success" on an empty path).
const { Movements, goals } = require('mineflayer-pathfinder')
const landLay = require('./lay')
const world = require('./world')
const { log } = require('./log')
const control = require('./control')

let reflexRef = null // set by main: { active(): string|null }
function bindReflex (r) { reflexRef = r }
let botRef = null
// (a replan - the planner's own digs and places changed the ground - drops every movements' drop memo: audit #24)
let pathGen = 0
// (where a search's time goes - the planner ran ~1000 nodes a second after the exclusion memo; measured, not guessed: ms in
//  the exclusion rules (memo misses) and in the getBlock override, and the calls - read by the stall snapshot)
const searchProf = { exMs: 0, exCalls: 0, exMiss: 0, gbMs: 0, gbCalls: 0, reset () { this.exMs = 0; this.exCalls = 0; this.exMiss = 0; this.gbMs = 0; this.gbCalls = 0 } }
// (a throw inside the pathfinder's tick - caught by the patched wrapper, one path reset: counted, and said at most every
//  10s with its first stack line - the watchdog alarms on "path_error"; patch-mc262.js)
let pathErrors = 0; let pathErrSaid = 0
// (when each cell last changed: the planner's block cache asks it on every hit, so a block dug or placed mid-search is read
//  afresh - never a stale floor. Past 20000 cells the whole cache is dropped: changedEpoch)
const changedAt = new Map(); let changedEpoch = 0
function bindBot (b) {
  botRef = b
  try { if (b.pathfinder) b.pathfinder.hurried = () => !!reflexActive() } catch {} // (a body under a reflex takes the planner's half answer - patch-mc262.js)
  try { b.on('path_reset', () => { pathGen++ }) } catch {}
  try { b.on('chunkColumnUnload', () => { changedEpoch++ }) } catch {} // (cells the world dropped: the cache with them; audit)
  try { b.on('blockUpdate', (o, n) => { const q = (n && n.position) || (o && o.position); if (!q) return; if (changedAt.size > 20000) { changedAt.clear(); changedEpoch++ } changedAt.set(q.x + ',' + q.y + ',' + q.z, performance.now()) }) } catch {}
  try { b.on('path_error', e => { pathErrors++; if (Date.now() - pathErrSaid > 10000) { pathErrSaid = Date.now(); require('./log').log('move', `path_error #${pathErrors}: ${e && e.message} ${((e && e.stack) || '').split(/\r?\n/)[1] || ''} - the path was reset`) } }) } catch {}
  // (a gate or door on the path refused its click - innocent once; a streak at one spot is the stuck retry the watchdog
  //  alarms on: "path_use_error at x,y,z")
  let useSaid = 0
  try { b.on('path_use_error', ({ pos, err } = {}) => { if (Date.now() - useSaid > 5000) { useSaid = Date.now(); const bk = pos && b.blockAt && b.blockAt(new (require('vec3').Vec3)(pos.x, pos.y, pos.z)); require('./log').log('move', `path_use_error at ${pos ? pos.x + ',' + pos.y + ',' + pos.z : '?'} (${bk ? bk.name : '?'}): ${err && err.message}`) } }) } catch {}
}
function reflexActive () { return reflexRef ? reflexRef.active() : null }

// Zones the bot must never dig/place in unless the caller says so (its own base, a build site).
// Each: {x1,y1,z1,x2,y2,z2,label}
const zones = []
function setZone (label, box) { setZones(label, box ? [box] : []) }
// Several boxes under one label (the orchard: a small box round each tree - one box round trees scattered on every
// side of home covered the base, the farm and the furnaces: nothing near home could be dug, levelled or placed)
function setZones (label, boxes) {
  for (let i = zones.length - 1; i >= 0; i--) if (zones[i].label === label) zones.splice(i, 1)
  for (const box of boxes) zones.push(Object.assign({ label }, box))
}
// The ground a build stands on: its footprint +8 in x/z, at any depth up to its top. No dig path goes through it but the
// builder's own (allowZones 'build') - an ore trip tunnelled under the castle's edge, stuck 98s and came up through the
// plaza, and a zone that starts at the build's floor never saw it (2026-09-27; the audit: one rule, not per caller)
function underBuild (p) {
  let j = null; try { j = require('./build').getJob() } catch {}
  if (!p) return false
  // (and what a finished one stands on: memory's places, build.registerBuilt)
  const boxes = (require('./memory').get().buildPlaces || []).concat(j && j.box ? [j.box] : [])
  // (BELOW its floor - above it the build zone itself rules - and never another zone's ground: the safehouse and the farm
  //  stand within 8 of this castle's edge, and their own work must go on)
  if (!boxes.some(b => p.x >= b.x1 - 8 && p.x <= b.x2 + 8 && p.z >= b.z1 - 8 && p.z <= b.z2 + 8 && p.y < b.y1)) return false
  const z = inZone(p, 1); return !z || z.label === 'build' || z.label === 'built'
}
// UNDER THE BUILD'S FLOOR - THE HOLLOW: below the base, inside the footprint, in a column the build's floor goes over - a
// cell of the blueprint at the base layer or the one over it. ONE reading for every walk rule that means "the hollow": the
// planner's two prices and its "a walk that starts down there" (movementsFor), the escape after a failed walk
// (underBuildFloor), the build's walk search (build.walkReach). Read as the whole footprint below the base, the open ground
// inside the box that only lies lower than it was the hollow too - the slope down to the castle's west gate, a block and
// more under the base: the two prices (one since 2026-11-15) were 100 together on ground 3 under the base, a ban - the planner drops
// the move, the walk search avoids the cell. The way to the gate was shut, and with it the courtyard, the stair, the
// ladder and all three floors: 2992 cells from home where 4668 are walked (the site as it stood 2026-11-14 22:15), every
// upper cell "no stand in my walk" - pillars, rings, the walker's 30s, perches, six tries at the two strays on the
// ladder's top (500s, none taken) and a round with nothing placed (56 cells, 22:18). (NOT the finished design's stands:
// its walk goes into the hollow too - 220 of its stands lie under a floor cell.) The dig rule - underBuild, the box +8 at
// any depth - is another question and stays
function underFloorAt (p) {
  let j = null; try { j = require('./build').getJob() } catch {}
  const b = j && j.box
  if (!b || !p || !j.index || p.y >= b.y1 || p.x < b.x1 || p.x > b.x2 || p.z < b.z1 || p.z > b.z2) return false
  for (const y of [b.y1, b.y1 + 1]) { const q = j.index.get(p.x + ',' + y + ',' + p.z); if (q && !q.clear) return true }
  return false
}
// A zone right overhead (its footprint, up to 48 below its floor): a hole there is a way up through it
function underZone (p, pad = 0) {
  return zones.find(z => z.y1 != null && p.y < z.y1 - pad && p.y >= z.y1 - 48 && p.x >= z.x1 - pad && p.x <= z.x2 + pad && p.z >= z.z1 - pad && p.z <= z.z2 + pad) || null
}
// (except: zone labels to look through - a zone's owner asking about its own ground)
function inZone (p, pad = 0, except = null) {
  for (const z of zones) {
    if (except && except.includes(z.label)) continue
    if (p.x >= z.x1 - pad && p.x <= z.x2 + pad && p.y >= (z.y1 == null ? -999 : z.y1 - pad) && p.y <= (z.y2 == null ? 999 : z.y2 + pad) && p.z >= z.z1 - pad && p.z <= z.z2 + pad) return z
  }
  return null
}

// May a utility block (table/furnace/chest/bed) go here? Not in a protected zone and not in the
// mine's walkway (a furnace on the staircase once sealed the mine face).
function utilitySpotOK (p, { temporary = false, except = null } = {}) {
  // furniture stands on the floor, never on other furniture (a furnace on a chest seals the chest shut)
  const below = botRef ? world.at(botRef, p.x, p.y - 1, p.z) : null
  if (below && /(chest|furnace|crafting_table|_bed|barrel|smoker|blast_furnace|anvil|enchanting_table)$/.test(below.name)) return false
  const z = inZone(p, 0, except)
  if (z && z.label !== 'base') return false // the base is exactly where tables/furnaces/chests belong
  // never block the safehouse doorway (furniture on the step inside the door locks us out)
  const plan = require('./memory').get().hutPlan
  if (plan && plan.door && Math.abs(p.x - plan.door.x) + Math.abs(p.z - plan.door.z) <= 1 && Math.abs(p.y - plan.home.y) <= 1) return false
  // (nor the 3x3 round the OUTSIDE door step - furnish's own "crowding the way in" rule: a chest placed there by the deposit
  //  was picked up by furnish at once, placed again, picked up - every few seconds, 2026-09-29. One rule for both)
  if (require('./hut').inDoorApron(p, plan)) return false
  // nor the room's walkway or the bed's cells (a furnace landed mid-walkway, the table before it)
  if (plan && botRef && Math.abs(p.y - plan.home.y) <= 1) {
    const lay = require('./hut').layout(botRef)
    if (lay) {
      const same = c => c && c.x === p.x && c.z === p.z
      if (lay.walkway.some(same) || (lay.bed && (same(lay.bed.head) || same(lay.bed.foot)))) return false
    }
  }
  const m = require('./memory').get().mine
  // (a table put down for one craft and picked up again may stand in the tunnel - in a 1-wide tunnel
  //  every cell is "the mine path", and a worn-out pickaxe could not be replaced)
  if (m && !temporary) {
    for (const q of [m.cursor, m.entrance]) if (q && Math.abs(q.x - p.x) <= 2 && Math.abs(q.z - p.z) <= 2 && Math.abs(q.y - p.y) <= 3) return false
    // anywhere along the staircase line between entrance and cursor (every level's: mining.mineBox, the mine's one extent)
    const bx = m.entrance && m.cursor && require('./mining').mineBox(m)
    if (bx) {
      if (p.x >= bx.x1 - 1 && p.x <= bx.x2 + 1 && p.z >= bx.z1 - 1 && p.z <= bx.z2 + 1 && p.y >= bx.y1 - 1 && p.y <= bx.y2 + 2) return false
    }
  }
  return true
}

// Finished blocks of our own builds (hut, castle) are never broken by ANY walk. build.js registers.
let protector = null
function setProtector (fn) { protector = fn }
// Is this block a finished cell of one of our builds? `purpose` 'walk' (the planner) or 'dig' (act.dig - the
// one dig primitive asks this for every dig, so no caller can forget it). A throw is "not protected": a
// broken protector must not freeze every walk.
// And every block of someone else's place (foreign.js): not one broken by a walk or a dig, whatever the caller's force.
function isProtected (block, purpose = 'walk') {
  if (!block || !block.position) return false
  // (a place of the planner's own blocks while climbing out over their wall - foreign.overTheWall - is the one exception)
  if (inForeign(block.position)) return !(purpose === 'fill' && climbingOutOfForeign())
  if (!protector) return false
  try { return !!protector(block, purpose) } catch { return false }
}

function inForeign (p) { try { return !!require('./foreign').covers(p) } catch { return false } }
function climbingOutOfForeign () { try { return require('./foreign').climbingOut() } catch { return false } }

// Inside the safehouse walls (interior cells only)?
function insideHut (p) {
  const h = require('./memory').get().hut
  if (!h || !h.box) return false
  const b = h.box
  return p.x > b.x1 && p.x < b.x2 && p.z > b.z1 && p.z < b.z2 && p.y >= b.y1 && p.y < b.y2
}

let cantBreakIds = null
let scaffoldIds = null
let doorIds = null
//   dryHead: a node with the head under water is forbidden, not merely costly (the step weight passes the planner's
//            100 cut-off). On by default: at weight 40 the walk home from a clay bank still took the line under the
//            river, the air reflex took the body, and at night the bot drowned there (2026-09-22). A walk that must
//            dive says so (false) - none does today.
function movementsFor (bot, { dig = true, place = true, allowZones = [], sprint = true, dryHead = true, placeCost = 10, edgeCost = 0, spare = null, keepOut = null } = {}) {
  try { require('./inventory').planTools(bot) } catch (e) { log('move', 'planTools threw: ' + e.message) } // (the planner digs with the stone pickaxe what stone takes: inv.workPick)
  // (the drop under a cell, once per plan: the step callbacks asked ~100 uncached blockAt per expanded node - audit #24)
  const drops = new Map(); let dropGen = pathGen
  const dropAt = (x, y, z, lim) => { if (dropGen !== pathGen || drops.size > 20000) { drops.clear(); dropGen = pathGen } const key = x + ',' + y + ',' + z + ',' + (lim || ''); let v = drops.get(key); if (v === undefined) { v = world.dropAt(bot, x, y, z, lim); drops.set(key, v) } return v }
  const md = world.data(bot)
  const m = new Movements(bot)
  if (!cantBreakIds) {
    cantBreakIds = new Set(Object.values(md.blocksByName).filter(b => !world.NATURAL_RE.test(b.name)).map(b => b.id))
    scaffoldIds = ['dirt', 'andesite', 'diorite', 'tuff', 'cobbled_deepslate', 'netherrack', 'coarse_dirt', 'rooted_dirt']
      .map(n => md.itemsByName[n]).filter(Boolean).map(i => i.id)
  }
  m.canDig = dig
  m.blocksCantBreak = new Set([...m.blocksCantBreak, ...cantBreakIds])
  m.digCost = 2
  // (a stepping stone's price is its whole life: the place, and the walk back one day to dig it out - never collected by the
  //  walk that laid it. At 2 - two steps - the planner laid one to save a couple of steps, and 106 single stones stood
  //  round home by evening, litter on every slope the operator walked, 2026-09-28. A player walks round. The builder's site
  //  walks pass their own, lower: their scaffold is tracked and taken down - audit)
  m.placeCost = placeCost
  m.allow1by1towers = place
  // THE WALK'S STEPPING STONES NEVER SPEND A BLOCK THE BUILD STILL NEEDS: a kind is scaffold only while the pack holds more
  // of it than the build's claim (base.buildNeedOf - the window's needs, the band's waited and anchor items), and never the
  // item the walk is on its way to place (spare). The walk into reach to place coarse dirt laid the pack's one coarse dirt as
  // a step - "none in the pack at the click", the cell missed; the night seal's andesite went the same way, 2026-10-07 16:26
  const spared = new Set(spare || [])
  const scaffoldOk = id => { const it = md.items[id]; if (!it) return false; if (spared.has(it.name)) return false; let need = 0; try { need = require('./base').buildNeedOf(it.name) } catch {} return bot.inventory.items().filter(i => i.type === id).reduce((n, i) => n + i.count, 0) > need }
  m.scafoldingBlocks = place ? scaffoldIds.filter(scaffoldOk) : []
  // scaffold short (under half the builder's 32 in reserve): cobblestone will do to tower or bridge out (the build's stone, but a player
  // walled into a one-wide shaft of its own cathedral wall with 137 cobble and one dirt climbs out on the cobble - the bot
  // stood there twenty minutes, 2026-09-25; stray cobble is scaffold to the teardown)
  if (place && bot.inventory.items().filter(i => m.scafoldingBlocks.includes(i.type)).reduce((a, i) => a + i.count, 0) < 16) { const cb = md.itemsByName.cobblestone; if (cb && scaffoldOk(cb.id)) m.scafoldingBlocks.push(cb.id) }
  m.allowParkour = false
  // walking costs no hunger, sprinting ~1 food point per 40 m: only sprint on a full belly
  m.allowSprinting = sprint === 'always' || (sprint && bot.food >= 18)
  m.maxDropDown = world.SAFE_DROP
  m.infiniteLiquidDropdownDistance = false
  m.liquidCost = 3
  m.canOpenDoors = true
  m.dontCreateFlow = true
  m.dontMineUnderFallingBlock = true
  for (const n of ['magma_block', 'powder_snow', 'sweet_berry_bush', 'cactus', 'campfire', 'soul_campfire', 'wither_rose', 'pointed_dripstone', 'fire', 'soul_fire']) {
    const b = md.blocksByName[n]; if (b) m.blocksToAvoid.add(b.id)
  }
  // DOORS are a way through. mineflayer-pathfinder opens fence gates only; a door is solid to it, open or shut, so
  // no plan ever went through one: the church's inside could not be reached at all and its nave scaffold stood for
  // days (2026-09-23). Planned as passable (a small toll so a door is used when it is the way); at the door the walk
  // stalls on the closed leaf and the stall recovery crosses it by hand (crossDoor), as a player opens a door.
  if (!doorIds) doorIds = new Set(Object.values(md.blocksByName).filter(b => /_door$/.test(b.name) && !/iron_door/.test(b.name)).map(b => b.id))
  const getBlock0 = m.getBlock.bind(m)
  // ONE BLOCK OBJECT A CELL, a search: the planner asked for the same cells over and over - 1.85 million block reads, 2.1s of a
  // 2.3s search, each a fresh Block built from the world - and the way round the pit by the mine was never found in its 8s,
  // 2026-10-03. Cached by the cell; a cell changed since (changedAt) is read afresh; an unloaded cell (no position) never
  // kept; dropped with a path reset, as the rule memos are
  const bcache = new Map(); let bgen = pathGen; let bep = changedEpoch
  m.getBlock = (pos, dx, dy, dz) => {
    const tg = performance.now(); searchProf.gbCalls++
    if (bgen !== pathGen || bep !== changedEpoch || bcache.size > 50000) { bcache.clear(); bgen = pathGen; bep = changedEpoch }
    const k = pos ? (pos.x + dx) + ',' + (pos.y + dy) + ',' + (pos.z + dz) : null
    const hit = k ? bcache.get(k) : null
    if (hit) { const c = changedAt.get(k); if (c === undefined || c < hit.t) { hit.b.height = hit.h; searchProf.gbMs += performance.now() - tg; return hit.b } } // (its height as read: the jump-up move adds 1 to a block it was handed - movements.js; audit)
    const b = getBlockAdj(pos, dx, dy, dz)
    if (k && b && b.position) bcache.set(k, { b, t: performance.now(), h: b.height })
    searchProf.gbMs += performance.now() - tg
    return b
  }
  function getBlockAdj (pos, dx, dy, dz) {
    const b = getBlock0(pos, dx, dy, dz)
    if (b && doorIds.has(b.type)) { b.safe = true; b.physical = false; b.replaceable = false; b.height = pos.y + dy }
    // (an IRON door standing OPEN - a plate holds it - is a way through while it stands open: the gate of a walled base;
    //  shut, it stays a wall - no hand opens it; foreign.byTheirGate, audit)
    else if (b && b.name === 'iron_door' && (() => { try { return b.getProperties().open === true } catch { return false } })()) { b.safe = true; b.physical = false; b.replaceable = false; b.height = pos.y + dy }
    // (an OPEN trapdoor is no floor: a plate on its edge - planned on as ground, the walk stepped into the hole it hangs
    //  in, 2026-09-29. It is an EDGE, not a wall: the cell itself is room for the body - the plate stops only a step
    //  ACROSS it (panelEdges below, on the neighbours). Refused whole, the castle's double door whose two oak trapdoors
    //  stand open just inside was a dead end: 17 walks "to the door" stuck in an hour, 2026-09-29. Walked through whole,
    //  the walk stood against the trapdoor rail - the edge rule is what both lacked)
    // (and one over a ladder, facing as it does, is climbed: world.climbableTrapdoor - the shaft's hatch left open)
    else if (b && b.physical && world.isOpenTrapdoor(b)) { b.safe = true; b.physical = false; b.replaceable = false; b.height = pos.y + dy; if (world.climbableTrapdoor(b, getBlock0(pos, dx, dy - 1, dz))) b.climbable = true }
    // (an OPEN FENCE GATE is neither: no box at all. The plugin knows its fences by each kind's first state - a gate's is the open one, with no box - so no gate
    //  is a fence to it: an open one was a floor to walk over, and in the way a block to dig, or a wall where it is ours to keep; audit)
    // (a BIG DRIPLEAF is no floor and no way through: it tips under the body - world.DANGER_FLOOR_RE, the walk model's word on it)
    else if (b && b.name === 'big_dripleaf') { b.safe = false; b.physical = false; b.replaceable = false; b.height = pos.y + dy }
    else if (b && b.openable && b.shapes && !b.shapes.length) { b.safe = true; b.physical = false; b.replaceable = false; b.height = pos.y + dy }
    return b
  }
  m.exclusionAreasStep.push(block => (block && doorIds.has(block.type)) ? 4 : 0)
  // (NEVER A BREAK THAT OPENS A FALL: a block with open air - or lava - for 4 under it, dug, is a hole the body drops into. The
  //  planner's dig down at a web broke a cave's roof and the bot fell 37 to its death, 2026-10-05: maxDropDown prices planned
  //  drops, not the void found under a dug floor. Tunnels and ceilings keep their floor within 3; the odd cave roof is left as a
  //  player leaves it; audit)
  if (dig) m.exclusionAreasBreak.push(block => { if (!block || !block.position) return 0; const p = block.position; for (let k = 1; k <= world.SAFE_DROP + 1; k++) { const u = world.at(bot, p.x, p.y - k, p.z); if (!u) return 0; if (world.isLavaBlock(u)) return 100; if (u.boundingBox === 'block' || world.isWaterBlock(u)) return 0 } return 100 })
  // (a step BESIDE a lit campfire, magma or fire at the feet: never on it (blocksToAvoid), but the body brushed onto the
  //  castle's campfires from the cells beside them and burned twice, 2026-09-30. Walked round when there is a way round)
  // (one reading a cell, hotCost: 101 a stand that BURNS the body (world.burnsAt), 100 a hot block in the feet that does not
  //  (a campfire put out), 30 beside one, 0. Beside: a hot block next to the feet - or one level down with the cell over it
  //  open: the castle's grill is campfire rows between one-wide slab rows, the fires' tops 0.06 under the slabs' - a row
  //  read as beside nothing, 2026-11-14)
  const hotNear = new Map(); let hotGen = pathGen
  // (LAVA beside a stand burns as they do, and runs: a way along its edge put the body's shoulder in it, 2026-12-24 03:44)
  const hotIs = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && (world.HOT_RE.test(b.name) || world.isLavaBlock(b)) }
  const hotCost = (x, y, z) => {
    if (hotGen !== pathGen || hotNear.size > 20000) { hotNear.clear(); hotGen = pathGen }
    const key = x + ',' + y + ',' + z
    let v = hotNear.get(key)
    // (and never a step whose FLOOR is one: the feet cell's rule (blocksToAvoid) kept the campfire out of the feet, but its
    //  0.44 top passed the floor test - a walk planned to stand ON it, stepped up without a jump, and the bot burned twice;
    //  the same rule standable() holds; audit)
    // (what burns the body there is world.burnsAt's reading, the hot reflex's own: the chimney campfire under a shut trapdoor is
    //  no fire under the trapdoor's stand - priced as one, the castle's chimney ledges were walked round; audit 2026-10-07)
    if (v === undefined) {
      v = world.burnsAt(bot, x, y, z) ? 101 : hotIs(x, y, z) ? 100 : [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => hotIs(x + dx, y, z + dz) || (hotIs(x + dx, y - 1, z + dz) && world.bodyPassable(world.at(bot, x + dx, y, z + dz)))) ? 30 : 0
      hotNear.set(key, v)
    }
    return v
  }
  m.exclusionAreasStep.push(block => (!block || !block.position) ? 0 : Math.min(100, hotCost(block.position.x, block.position.y, block.position.z)))
  // (never a DIAGONAL step past a drop that hurts: the body's 0.6 hitbox sweeps the corner cell of a diagonal, and a
  //  shaft there takes it - 11 blocks, 8 hp by the orchard, a diagonal 0.7s after the lip reflex let go, 2026-09-29.
  //  Either cell it passes between with a hurting drop under it: no diagonal; the two straight steps remain; audit)
  const diagDrop = new Map(); let diagGen = pathGen
  const hurtsAt = (x, y, z) => {
    if (diagGen !== pathGen || diagDrop.size > 20000) { diagDrop.clear(); diagGen = pathGen }
    const k = x + ',' + y + ',' + z; let v = diagDrop.get(k)
    if (v === undefined) { v = world.dropAt(bot, x + 0.5, y, z + 0.5) > world.SAFE_DROP; diagDrop.set(k, v) }
    return v
  }
  // PANEL EDGES: an open trapdoor's plate, an open door's, stands on ONE edge of its cell (world.plateEdge - the one model
  //  the way-out search reads too); a step across that edge is refused, every other step through the cell stands. At the
  //  body's heights of both ends; a jump or a drop checks the whole span; a diagonal, all four edges it sweeps (memoised a
  //  plan). (An open door was air here and an edge to the search: the planner walked into a pocket past a door's plate
  //  and the escape dug out of it, 2026-09-29)
  const panelMemo = new Map(); let panelGen = pathGen
  const panelAt = (x, y, z) => {
    if (panelGen !== pathGen || panelMemo.size > 20000) { panelMemo.clear(); panelGen = pathGen }
    const k = x + ',' + y + ',' + z; let v = panelMemo.get(k)
    if (v === undefined) { v = world.plateEdge(world.at(bot, x, y, z)); panelMemo.set(k, v) }
    return v
  }
  const edgeShut = (x, z, dx, dz, y0, y1) => {
    for (let y = y0; y <= y1; y++) {
      const a = panelAt(x, y, z); if (a && a[0] === dx && a[1] === dz) return true
      const c = panelAt(x + dx, y, z + dz); if (c && c[0] === -dx && c[1] === -dz) return true
    }
    return false
  }
  // THE CELL THE BODY IS IN MAY BE A WALL'S: on the lip outside a parapet, or pressed to a window's fence, the body's middle is over the cell the wall stands in, and the plan
  //  began there as if it were open on every side - its first step straight through a block a jump does not clear. Asked anew it was the same step: "stuck x3 ... 298 replans"
  //  24 blocks from the bed, 2026-12-24 21:46. The sides of its own cell the body cannot leave it by are no first step; asked of that one cell, of the body as it stands
  const HALF = 0.28 // (a hair under the body's 0.3: what it leans on is not in its way)
  const shutIn = (node, mv) => {
    const p = bot.entity.position
    if (node.x !== Math.floor(p.x) || node.z !== Math.floor(p.z) || Math.abs(node.y - p.y) > 1) return false
    const up = p.y + (mv.y > node.y ? 1.25 : 0.6); const head = Math.max(p.y, mv.y) + 1.8
    for (const y of [Math.floor(p.y), Math.floor(p.y) + 1]) {
      const b = world.at(bot, node.x, y, node.z)
      if (!b || b.boundingBox !== 'block' || b.openable || b.climbable || b.name === 'ladder') continue // (a door, a gate, a hatch: opened, or an edge of its own - above)
      for (const s of b.shapes || []) {
        if (y + s[4] <= up || y + s[1] >= head) continue
        const hits = (x, z) => x + HALF > node.x + s[0] && x - HALF < node.x + s[3] && z + HALF > node.z + s[2] && z - HALF < node.z + s[5]
        if (hits(p.x, p.z)) continue // (in it already: no verdict)
        for (let i = 1; i <= 8; i++) if (hits(p.x + (mv.x + 0.5 - p.x) * i / 8, p.z + (mv.z + 0.5 - p.z) * i / 8)) return true
      }
    }
    return false
  }
  const nb0 = m.getNeighbors.bind(m)
  m.getNeighbors = node => nb0(node).filter(mv => {
    if (shutIn(node, mv)) return false
    // NEVER A MOVE THAT ENDS ON A STAND THAT BURNS (hotCost 101 - world.burnsAt, the hot reflex's own reading): the price of
    // 100 was a price - a step forward onto a campfire cost 101 and was taken whenever the way round was longer, a drop
    // onto one was not priced at all, and a walk that found no way ended its partial path on the fire nearest the goal. The
    // planner walked the body onto the fire and the hot reflex walked it back, each time a hit: 77 of the 151 "standing on
    // campfire" in the logs with a walk in hand, and the death of 2026-11-14 20:51 - a 76-node route across two rows of
    // the castle's grill, the body left on the one-wide slab row between them, every plan out over a fire. Leaving a fire
    // is any move at all: the rule reads where a move ENDS
    if (hotCost(mv.x, mv.y, mv.z) > 100) return false
    const sx = Math.sign(mv.x - node.x); const sz = Math.sign(mv.z - node.z)
    if (!sx && !sz) return true
    const y0 = Math.min(node.y, mv.y); const y1 = Math.max(node.y, mv.y) + 1
    if (sx && sz) return !(edgeShut(node.x, node.z, sx, 0, y0, y1) || edgeShut(node.x, node.z, 0, sz, y0, y1) || edgeShut(node.x + sx, node.z, 0, sz, y0, y1) || edgeShut(node.x, node.z + sz, sx, 0, y0, y1))
    const n = Math.abs(mv.x - node.x) + Math.abs(mv.z - node.z)
    for (let i = 0; i < n; i++) if (edgeShut(node.x + sx * i, node.z + sz * i, sx, sz, y0, y1)) return false
    return true
  })
  // A LADDER IS CLIMBED PAST AN ANIMAL: the plugin's step up is no step at all with an entity in the cell - its rule for a block to be PLACED
  // there, asked of a climb too. A chicken in the tower's ladder shaft made the only way up "noPath": eleven crossings of the shaft's door
  // and 45s, 2026-12-23 06:07. A body pushes through it; the cell costs what an entity costs on any other step
  const up0 = m.getMoveUp.bind(m)
  m.getMoveUp = (node, neighbors) => {
    const n = m.getNumEntitiesAt(node, 0, 0, 0) // (first: a look-up, where the block is a read of the world, and this is asked at every node)
    if (!n || !m.getBlock(node, 0, 0, 0).climbable) return up0(node, neighbors)
    const from = neighbors.length; const count = m.getNumEntitiesAt
    m.getNumEntitiesAt = (p, dx, dy, dz) => p === node && !dx && !dy && !dz ? 0 : count.call(m, p, dx, dy, dz) // (this cell alone: what stands on a block to be dug over it still counts)
    try { up0(node, neighbors) } finally { m.getNumEntitiesAt = count }
    for (let i = from; i < neighbors.length; i++) neighbors[i].cost += n * m.entityCost
  }
  const diag0 = m.getMoveDiagonal.bind(m)
  // (nor past a block that hurts to touch in either cell it sweeps, at the feet or the head: a lit campfire is slab-high -
  //  the body clipped its corner on a diagonal between two of the castle's, stepped up onto it and burned to death,
  //  2026-09-30; audit)
  const touchHurts = (x, y, z) => [0, 1].some(dy => { const b = world.at(bot, x, y + dy, z); return !!b && (world.CONTACT_HURT_RE.test(b.name) || world.isLavaBlock(b)) }) // (lava too: the plugin prices a diagonal by the cheaper of its two sides, so one past a lava corner was free, and the body goes through it; audit)
  // (NOR INTO A VINE WITH THE OTHER CORNER SHUT: the body slides along the shut one, and rubbing against a block with the feet in a vine or on a ladder it climbs - four blocks up instead of one
  //  step on, back down, and the same step again: 115s at one hanging vine beside a tree, 2026-12-25. The two straight steps remain)
  const grips = (x, y, z) => world.climbableAt(bot, x, y, z)
  const rubs = (node, dir) => {
    const y = node.y + (m.getBlock(node, dir.x, 0, dir.z).physical ? 1 : 0)
    const shut = (x, z) => [0, 1].some(dy => m.getBlock({ x, y: y + dy, z }, 0, 0, 0).physical)
    if (!shut(node.x, node.z + dir.z) && !shut(node.x + dir.x, node.z)) return false
    return [node.y, y].some(h => grips(node.x, h, node.z) || grips(node.x, h, node.z + dir.z) || grips(node.x + dir.x, h, node.z) || grips(node.x + dir.x, h, node.z + dir.z)) || grips(node.x + dir.x, node.y - 1, node.z + dir.z)
  }
  m.getMoveDiagonal = (node, dir, neighbors) => {
    if (rubs(node, dir)) return
    if (hurtsAt(node.x, node.y, node.z + dir.z) || hurtsAt(node.x + dir.x, node.y, node.z)) return
    if (touchHurts(node.x, node.y, node.z + dir.z) || touchHurts(node.x + dir.x, node.y, node.z)) return
    return diag0(node, dir, neighbors)
  }
  // (a step whose FLOOR is a natural leaf: a tree's crown is no ground - felled, it rots from under the feet; the orchard's
  //  canopy walks ended in falls and a 40s tug between the leaf reflex and the planner, 2026-09-28. Over the crowns only
  //  when there is no way along the ground)
  // (memoised with the drops - one floor read per cell a plan; the properties only for a leaf)
  const leafFloor = new Map(); let leafGen = pathGen
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    if (leafGen !== pathGen || leafFloor.size > 20000) { leafFloor.clear(); leafGen = pathGen }
    const key = block.position.x + ',' + block.position.y + ',' + block.position.z
    let v = leafFloor.get(key)
    if (v === undefined) {
      const f = world.at(bot, block.position.x, block.position.y - 1, block.position.z)
      v = 0
      // (and one at distance 7 - no log within 6, rotting now - the last resort (70: 100 is a ban - the planner drops a step
      //  past it - and a bot already on a rotting crown would get no path at all; audit): the walk home from a felled mega spruce's top crossed
      //  its crown at y140, the leaves rotted under it and it fell 18 blocks, hp 20 -> 5, 2026-10-07 04:22)
      if (f && /_leaves$/.test(f.name)) { let pr = {}; try { pr = f.getProperties() || {} } catch {} if (pr.persistent === false || pr.persistent === 'false') v = Number(pr.distance) >= 7 ? 70 : 25 }
      leafFloor.set(key, v)
    }
    return v
  })
  // (a cell a 1.8 body does not fit: a closed BOTTOM trapdoor as the head cell over open feet, or a closed TOP trapdoor as
  //  the feet cell over a floor - 1.19 and 0.81 high. The planner walks trapdoors as passable and wedged the bot under a
  //  castle one, pinned by the server, back in the same cell after every relog, 2026-09-28. Refused, never opened: a
  //  castle cell's open state is the builder's)
  const tdMemo = new Map(); let tdGen = pathGen
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position || !/_trapdoor$/.test(block.name || '')) return 0
    if (tdGen !== pathGen || tdMemo.size > 20000) { tdMemo.clear(); tdGen = pathGen }
    const p = block.position; const k = p.x + ',' + p.y + ',' + p.z
    let v = tdMemo.get(k)
    if (v === undefined) {
      let pr = {}; try { const tb = world.at(bot, p.x, p.y, p.z); pr = (tb && tb.getProperties()) || {} } catch {}
      v = 0
      if (String(pr.open) === 'false') {
        const below = world.at(bot, p.x, p.y - 1, p.z); const solidBelow = !!below && world.isSolid(below)
        if (pr.half === 'bottom' && !solidBelow) v = 100 // (a head cell: the feet under it are open)
        if (pr.half === 'top' && solidBelow) v = 100 // (a feet cell: its floor under it)
      }
      tdMemo.set(k, v)
    }
    return v
  })
  // (a step UNDER THE CASTLE'S FLOOR - the hollow a column with a base cell over it: the rim and the floor wall it in as
  //  they rise, and the planner walked in through a gap still open, then spent fifteen minutes "stuck" getting out,
  //  2026-09-28. A cost, not a refusal: the way out is still a way; audit)
  const hollow = new Map(); let hollowGen = pathGen
  // (a walk that STARTS under the floor pays neither hollow cost: every way out is made of such steps, and at 40+60 a step
  //  the search spent its budget and handed back a partial path whose next node was the bot's own cell - "moving false,
  //  keys none", walk after walk in the south-west hollow, 2026-09-29. The costs keep walks from going IN)
  // (under the FLOOR - underFloorAt: on the open ground inside the box that lies lower than the base the walk has not
  //  started in the hollow, and the hollow beside it keeps its prices)
  const startUnder = (() => { try { return underFloorAt(bot.entity.position.floored()) } catch { return false } })()
  // (ONE PRICE FOR THE HOLLOW, PAID ONCE A STEP - 60 a stand under the floor (underFloorAt), 40 one in a pit of the footprint,
  //  3 from inside (a small toll, not none - "out soon" stays the preference and the search budget is not blown; audit). There
  //  were two rules for it: this one, 40 on the stand, and an "under the build's floor" rule of 60 on EVERY cell the planner
  //  asks - the head cell and the feet cell of each move, 40 more on the feet: 161 a step, past the planner's 100. Both were
  //  written as a cost, never a refusal, and together they were a wall: the castle's south shaft comes down to a door at the
  //  base whose only way on is the slope under the floor, and from the upper floor every walk out was refused - "to the crops:
  //  gave up (noPath x3)" 86 times, the escape's way-out search finding the exit the walks never took, "breaking out" through
  //  our own wall, 2026-11-15 02:42-02:50. Dear, as written - never a wall)
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    let j = null; try { j = require('./build').getJob() } catch {}
    const b0 = j && j.box; const p = block.position
    if (!b0 || p.y >= b0.y1 || p.x < b0.x1 || p.x > b0.x2 || p.z < b0.z1 || p.z > b0.z2) return 0
    // (A STEP'S PRICE, PAID ONCE - on the cell the body stands in, the one with something under it. The price is the
    //  column's, and the planner asks every cell of a move: feet and head, the head room over the start for a jump, the
    //  cell dropped through - 40 each, and its forward step asks the feet cell twice. A flat step cost 121, a step up or
    //  down as much: every move past the planner's 100, the slope under the castle's south overhang a place no leg could
    //  cross - "noPath on the leg to x,y,z from x,y,z, 0.7b short", five minutes and no block placed,
    //  2026-11-15 00:41-00:46. Dear, as written - never a wall)
    { const u = world.at(bot, p.x, p.y - 1, p.z); if (!u || world.isAirish(u)) return 0 }
    if (hollowGen !== pathGen || hollow.size > 20000) { hollow.clear(); hollowGen = pathGen }
    const k = p.x + ',' + p.z
    let v = hollow.get(k)
    // (and a PIT inside the footprint with no floor cell over it - ground 3 or more under the floor's level: a hollow whose
    //  lid is not built, or never will be. The unbuilt corner's walks went down into one and every walk out failed,
    //  2026-09-29; audit)
    // (the floor over it: underFloorAt's column - the one reading of "the hollow")
    if (v === undefined) { const gy = world.groundY(bot, p.x, p.z, b0.y1); v = underFloorAt({ x: p.x, y: b0.y1 - 1, z: p.z }) ? 60 : (gy != null && gy <= b0.y1 - 3) ? 40 : 0; hollow.set(k, v) }
    return startUnder ? (v === 60 ? 3 : 0) : v
  })
  // (A ONE-WAY POCKET'S CELLS - the build's last walk search: cells the walk drops into and never gets back out of (build.sinkAt,
  //  rooms.oneWay) are refused; a walk that starts in one is free to leave. And from a pocket inside the footprint, no tower
  //  of ours inside it: the chimney nest's walks towered diorite up into a column of the castle's trapdoors and the bot was
  //  held there all night, 2026-10-07 18:48-19:00 (the escape's way out, not a tower into the build's cells)
  const bld = (() => { try { return require('./build') } catch { return null } })()
  const startSink = !!bld && (() => { try { return bld.sinkAt(world.standCell(bot)) } catch { return true } })()
  if (bld && !startSink) m.exclusionAreasStep.push(block => (block && block.position && bld.sinkAt(block.position)) ? 100 : 0)
  const inPocket = !!bld && (() => { try { return bld.pocketHere(bot) } catch { return false } })()
  if (inPocket) {
    const pj = bld.getJob(); const pb = pj && pj.box
    if (pb) m.exclusionAreasPlace.push(block => (block && block.position && block.position.x >= pb.x1 && block.position.x <= pb.x2 && block.position.z >= pb.z1 && block.position.z <= pb.z2) ? 100 : 0)
  }
  // (a remembered trap's cells: dear, not refused - a walk that starts inside one can still leave; noteTrap)
  let trapSet = null; let trapGen = -1
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    if (trapGen !== pathGen) { trapGen = pathGen; trapSet = new Set(); for (const t of (require('./memory').get().trapCells || [])) if (t.day != null && trapLive(bot, t)) trapSet.add(`${t.x},${t.y},${t.z}`) }
    const k = `${block.position.x},${block.position.y},${block.position.z}`
    // (and a door the crossing just refused - nowhere to stand on a side: dear for ten minutes, the walk plans round it; the
    //  stall retried one every 11s, five times, 2026-09-30)
    const rd = refusedDoors.get(k)
    if (rd) { if (rd.gen !== pathGen) { rd.gen = pathGen; rd.on = doorStillRefused(bot, rd) } if (rd.on) return 50; refusedDoors.delete(k) }
    return trapSet.size && trapSet.has(k) ? 50 : 0
  })
  // (a cell a fall began from - and its sides, at its height: dear, not refused; the list is reflex.js's fall record)
  let fallCells = null; let fallGen = -1
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    if (fallGen !== pathGen) {
      fallGen = pathGen; fallCells = new Set()
      // (a takeoff on a climbable is no fall's start - reflex.js's rule since 2026-11-15, read on the records from before it)
      for (const q of (require('./memory').get().fallHazards || [])) { if (Date.now() - q.at > 24 * 3600000 || world.climbableAt(bot, q.x, q.y, q.z)) continue; for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) fallCells.add(`${q.x + dx},${q.y},${q.z + dz}`) }
    }
    return fallCells.size && fallCells.has(`${block.position.x},${block.position.y},${block.position.z}`) ? 60 : 0
  })
  // (a step into water with no air over it within two - a roofed pocket, a flooded cave: the planner stepped the bot
  //  down into one 170 blocks out and it drowned under a stone roof, 2026-09-28. Swimming at the surface costs nothing
  //  more; a way through a sealed pocket only when there is no other)
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position || !world.isWaterBlock(block)) return 0
    const p = block.position
    for (let dy = 1; dy <= 2; dy++) { const b = world.at(bot, p.x, p.y + dy, p.z); if (!b || world.isAirish(b)) return 0 }
    return 40
  })
  const allowed = new Set(allowZones)
  // (blocks in unloaded chunks reach these callbacks without a position: a throw here aborts A*)
  // (the farm never needs the planner's stepping stones or tunnels: the farm tasks' own walks paved the crops with
  //  dirt and cobble to cross them - a stepping stone cost 2 against 25 a step on farmland - and the levelling took
  //  them away again, 3-7 fixes a minute, 2026-09-26. Placing and digging there is refused for every walk.)
  // (THE CANE BED THE SAME: its own tasks dig and plant by hand. A walk from inside it had the zone's leave - 'here' is always allowed - and
  //  the pickup of a cut stalk took the feet of two others and left dirt in their places, 2 of 3 stalks gone, 2026-12-23 04:28)
  const grownZone = z => !!z && /^(farm|cane)$/.test(z.label)
  m.exclusionAreasBreak.push(block => { if (!block || !block.position) return 0; const z = inZone(block.position); return grownZone(z) ? 101 : (z && !allowed.has(z.label)) ? 100 : 0 })
  m.exclusionAreasBreak.push(block => isProtected(block, 'walk') ? 100 : 0)
  m.exclusionAreasBreak.push(block => (block && block.position && !allowed.has('build') && underBuild(block.position)) ? 100 : 0) // (under the build: the builder's own digs only)
  // (THE GROUND ROUND A BUILD THAT STANDS IS WALKED, NOT DUG, whoever's walk has leave there: the rule was the builder's own walks' alone (goSite), and the step up to a block just out of reach - act.place's,
  //  act.dig's - went through the hillside: of 842 such steps round a tower 105 dug there (the finish filled 20 holes and had 2 new ones at once, by whose hand no line said, 2026-12-25). Dear, not shut: where there is no other way the bot is not to stand there for good. On the STEP: earth in the way of one is dug, and a price
  //  on the break the plugin only reads as yes or no, 100 or under. FIFTEEN: the plugin adds it up over a step's
  //  blocks and drops a step past 100: at 40 no step through three of them is left, at 15 one through earth, or stone with a pickaxe, is. It turns the same 105 walks away.
  //  Rock with no pickaxe costs 47 by hand as it is, two of them nearly the hundred: nothing on top there, or a body in a pit of it has no way out; audit)
  { const bld = require('./build'); if (dig && allowed.has('build') && bld.handedOver && bld.handedOver()) { const pick = !!require('./inventory').bestTool(bot, 'pickaxe', 1); m.exclusionAreasStep.push(block => { if (!bld.siteGround(block) || !block.position || (!pick && !/dirt|grass|podzol|mycelium|mud|clay|sand$|gravel|moss/.test(block.name))) return 0; const z = inZone(block.position); return z && z.label === 'build' ? 15 : 0 }) } }
  // never a stepping stone on a chest's lid: it shuts the chest (audit R6, 2026-09-27)
  const lids = new Set((require('./memory').get().chests || []).map(c => `${c.x},${c.y + 1},${c.z}`))
  m.exclusionAreasPlace.push(block => (block && block.position && lids.has(`${block.position.x},${block.position.y},${block.position.z}`)) ? 100 : 0)
  // (never a stepping stone in a cell of the build, placed or not - the protector's 'fill' rule, the one the towers ask: the
  //  planner laid cobble into the castle's unbuilt cells, and a site clearing spent 176s taking 14 of them back out,
  //  2026-09-29)
  m.exclusionAreasPlace.push(block => isProtected(block, 'fill') ? 100 : 0)
  // (never a stepping stone in the finished build's walking space - its stairs, ladders, corridors: our cobble capped the
  //  castle's ladder to its upper story and the floor read "no stand", 2026-10-07; build.walkProtected / designwalk.js)
  m.exclusionAreasPlace.push(block => { if (!block || !block.position) return 0; try { return require('./build').walkProtected(block.position) ? 100 : 0 } catch { return 0 } })
  m.exclusionAreasPlace.push(block => {
    if (!block || !block.position) return 0
    const z = inZone(block.position); if (grownZone(z)) return 101; if (z && !allowed.has(z.label)) return 100
    if (world.isWaterBlock(block)) return 100 // never build causeways into water
    // never a block with a fall under it that hurts: a player does not lay a one-wide bridge out into the air to reach
    // ground below a cliff. The planner, held to SAFE_DROP steps down, bridged 31 blocks north off the plaza at y124,
    // 60 over the valley, toward sand at y62 - and the bot fell off its end placing the next block (2026-09-25).
    // (A tower's block goes under our own feet, on ground; a gap a step wide has its floor within reach.)
    const p = block.position
    // (measured where the body stands to place it - the feet, one over the block - as the lip and edge guards measure: from
    //  the block's own height a 4-block pit read 3, the planner bridged it, the lip reflex pulled the body back off the
    //  edge, and the walk to the mine gave up "stuck x3" at the same pit a dozen times, 2026-10-03)
    return dropAt(p.x, p.y + 1, p.z) > world.SAFE_DROP ? 101 : 0
  })
  // A NODE WHOSE JUMP THE EDGE GUARD REFUSED is no way for a while: the planner planned the same jump past a 21-block drop
  //  again and again, the guard let go of it each time - four minutes at 66,66,9, "no jump toward a 21-block drop" every few
  //  seconds, 2026-10-04 (reflex.noteJump -> refuseNode)
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position || !refusedNodes.size) return 0
    const p = block.position; const t = refusedNodes.get(p.x + ',' + p.y + ',' + p.z)
    return t && Date.now() < t ? 100 : 0
  })
  // (keepOut: [{x, y, z, r}] - ground this walk stays off altogether: a mob spawner's own reach. One the body stands in already is no wall to it -
  //  but never nearer to it than now: a block inside its rim, the walk was free to go through the spawner itself; audit)
  //  only a body INSIDE it already has it drawn in: drawn in from just outside too, every new plan let the walk a block nearer, 17 to 13.5 in four; audit)
  { const at = world.feetPos(bot); const outs = (keepOut || []).map(q => { const d = world.dist3(q, at); return { x: q.x, y: q.y, z: q.z, r: d > q.r ? q.r : d - 1 } }).filter(q => q.r > 0); if (outs.length) m.exclusionAreasStep.push(block => (block && block.position && outs.some(q => world.dist3(q, block.position) <= q.r)) ? 101 : 0) }
  // Swimming along a surface is fine (the feet in the top water cell, the head in air); a path node with the HEAD
  // under water is how bots drown.
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    const p = block.position
    const head = bot.blockAt(p.offset(0, 1, 0))
    return (head && world.isWaterBlock(head)) ? (dryHead ? 101 : 40) : 0
  })
  // A player keeps off a one-wide way over a drop: a step with a fall that hurts on two sides or more (a wall top, a
  // bridge, a ridge) costs heavily - a way round is taken when there is one. The bot walked home along its own sky
  // bridge 60 over the valley and stepped off its end, 58 blocks (2026-09-25). (Costly, not refused: the builder
  // still works from its own wall tops when nothing else reaches.)
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    const p = block.position
    let sides = 0
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (dropAt(p.x + dx, p.y, p.z + dz, world.SAFE_DROP + 1) > world.SAFE_DROP) sides++
    // (edgeCost: a drop that hurts on ONE side - a wall top's outer face - a little dearer on the site's walks, so a top with
    //  a safe side is stood on from it; a preference, never a refusal; audit 2026-09-29)
    return sides >= 2 ? 30 : sides === 1 ? edgeCost : 0
  })
  // (Never under the build - inside its footprint below its base the plaza overhangs the mountainside, a dark hollow full of
  //  mobs: walks to the site routed through it, and a creeper there took the iron set with it (the blast destroys what it
  //  drops), after a zombie and a skeleton there the night before, 2026-09-27. Priced with the hollow above - one rule)
  // A player walks round a paddock: a walk through the sheep pen opens its gate on the way (the planner opens fence gates)
  // and never shuts it - the flock walks out. Dear, not refused: from inside, the way out is still a way (the pen's own
  // walks pass allowZones 'pen'; a walk that starts inside has the zone allowed by goTo)
  m.exclusionAreasStep.push(block => { if (!block || !block.position) return 0; const z = inZone(block.position); return z && /pen$/.test(z.label) && !allowed.has(z.label) ? 50 : 0 })
  // A player walks round a field: stepping down onto farmland tramples it back to dirt. The plot sat a block below
  // the path from the safehouse to the furnaces and every trip undid the planting - "4/20 cells planted (1 just
  // now)" every two minutes for an hour (2026-09-23).
  m.exclusionAreasStep.push(block => {
    if (!block || !block.position) return 0
    const below = bot.blockAt(block.position.offset(0, -1, 0))
    return (below && below.name === 'farmland') || /^(wheat|carrots|potatoes|beetroots)$/.test(block.name) ? 25 : 0
  })
  // ONE ANSWER A CELL, a search: the rules above are asked for every neighbour of every node, the same cell over and over -
  // drops scanned down, zones, the build's cells - and the planner ran 620 nodes a second: the way round the pit by the mine
  // (4958 nodes in its 8s) was never found, and every mine walk stood 40-80s at the spur pointing across it, 2026-10-03.
  // Kept for one search, as the rules' own memos are (pathGen: a path reset starts it afresh); the cell's block type is in
  // the key, so a cell that changes is asked anew
  for (const k of ['exclusionStep', 'exclusionBreak', 'exclusionPlace']) {
    const orig = m[k].bind(m); const memo = new Map(); let gen = pathGen
    m[k] = block => {
      if (!block || !block.position) return orig(block)
      if (gen !== pathGen || memo.size > 50000) { memo.clear(); gen = pathGen }
      const p = block.position; const key = p.x + ',' + p.y + ',' + p.z + ',' + (block.stateId != null ? block.stateId : block.type) // (the state: a trapdoor opened is the same type; audit)
      searchProf.exCalls++
      let v = memo.get(key); if (v === undefined) { const te = performance.now(); v = orig(block); searchProf.exMs += performance.now() - te; searchProf.exMiss++; memo.set(key, v) }
      return v
    }
  }
  return m
}

function stopMoving (bot) {
  try { bot.pathfinder.setGoal(null) } catch {}
  try { bot.clearControlStates() } catch {}
}

function goalDistance (bot, goal) {
  const p = bot.entity.position.floored()
  try { return goal.heuristic(p) } catch { return 0 }
}

// Drive one goal until reached / stuck / interrupted / timeout. Never trusts an empty path.
// A closed wooden door the body is up against (within ~1 block of its centre, feet or head level).
function closedDoorAt (bot) {
  const p = bot.entity.position
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [0, 1]) {
    if (!dx && !dz) continue
    const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (!b || !/_door$/.test(b.name) || /iron_door/.test(b.name)) continue
    let open = false; try { const o = b.getProperties().open; open = o === true || o === 'true' } catch {}
    if (open) continue
    if (Math.hypot(b.position.x + 0.5 - p.x, b.position.z + 0.5 - p.z) <= 1.15) return b
  }
  return null
}
function runGoal (bot, goal, { timeoutMs, stuckMs, movements, stop = null }) { // (stop: asked on the way - a long leg's caller; goToInner2)
  try { require('./reflex').resetPlannedPath() } catch {} // (this walk's own path only: a stale one read as "a door on the way"; audit)
  const cancelled = control.token()
  return new Promise(resolve => {
    let done = false
    let best = goalDistance(bot, goal)
    let bestAt = Date.now(); let restBest = Infinity; let thought = 0
    let noPaths = 0
    const started = Date.now()
    let visited = null // (the planner's search size on a noPath: small = we are shut in, large = the goal is out of reach)
    // (the planner's own account of the stall, taken BEFORE the stop clears it: the give-up line read the body after
    //  stopMoving - "goal none, keys none" on every one of seven 40s stalls in an evening, nothing to go on, 2026-10-03)
    let replans = 0; let lastStatus = ''; let lastLen = 0; let snap = null
    // (and WHY the planner threw its paths away: 107 good paths in 10s, keys none, at the pit by the mine - something resets
    //  each one before a step, 2026-10-03. The pathfinder names its reason)
    let resets = {}
    let lastVisited = null; let lastMs = null; let statusSeen = {} // (the search itself: nodes and ms - a long way round the pit never found in 8s, 2026-10-03)
    const onReset = why => { resets[why] = (resets[why] || 0) + 1 }
    const snapshot = () => { try { const cs = bot.controlState || {}; const g = bot.pathfinder.goal; const me = bot.entity.position; const n = (() => { try { return require('./reflex').plannedNode() } catch { return null } })(); return `planner: goal ${g ? 'set' : 'none'}, moving ${bot.pathfinder.isMoving()}, keys ${Object.keys(cs).filter(k => cs[k]).join('+') || 'none'} (sneak ${!!cs.sneak}), at ${me.x.toFixed(2)},${me.y.toFixed(2)},${me.z.toFixed(2)} next ${n ? n.x + ',' + n.y + ',' + n.z : '-'}, onGround ${bot.entity.onGround}, ${replans} replans since the last progress, last ${lastStatus || '-'} ${lastLen} nodes, ${(goalDistance(bot, goal)).toFixed(1)} from the goal (best ${best.toFixed(1)}), resets ${JSON.stringify(resets)}, search ${lastVisited} nodes ${lastMs}ms, statuses ${JSON.stringify(statusSeen)}, prof exclusion ${Math.round(searchProf.exMs)}ms ${searchProf.exMiss}/${searchProf.exCalls} misses, getBlock ${Math.round(searchProf.gbMs)}ms x${searchProf.gbCalls}` } catch { return '' } }
    const finish = (ok, why) => {
      if (done) return
      done = true
      clearInterval(timer)
      bot.removeListener('goal_reached', onReached)
      bot.removeListener('path_update', onPath)
      bot.removeListener('death', onDeath)
      bot.removeListener('path_reset', onReset)
      // (ONLY A WALK THAT IS STILL OURS: a reflex took the body and set its own goal, and this end, a quarter second later, cleared that one - "running for the
      //  safehouse 8b off" under four crossbows stood where it began, gave up after 2s, and the bot died there, 2026-12-23 15:04)
      if ((!ok || why !== 'reached') && !(reflexActive() && bot.pathfinder.goal && bot.pathfinder.goal !== goal)) stopMoving(bot)
      resolve(visited != null && why === 'noPath' ? { ok, why, visited } : snap ? { ok, why, snap } : { ok, why })
    }
    const onReached = () => { if (arrived(bot, goal)) finish(true, 'reached') }
    // NO PATH IS A VERDICT: the search ran out of options. The planner hands back a path to its closest node all the same,
    // and walked, it ended "stuck" 8-30s later - 302 stuck, 0 noPath in four days of castle walks, every caller unable to
    // tell "no way there" from "the body could not" (2026-10-02). Only a search cut short (partial) walks on; noPaths kept
    // for the empty-path case it always handled
    const onPath = r => {
      if (bot.pathfinder.goal !== goal) return // (another's search: a chase with no way to its pillager was this walk's "no path", a verdict on a goal never asked for; audit)
      if (r.status === 'noPath') {
        visited = r.visitedNodes != null ? r.visitedNodes : null
        if (!arrived(bot, goal) && (r.path.length > 0 || ++noPaths >= 3)) finish(false, 'noPath')
        // (an EMPTY noPath is not asked again by the planner: it sat with the goal set, not moving, no further update, and the
        //  walk waited out the stall clock - 10s a try, three tries a give-up, 40s a walk at the pit by the mine, 2026-10-03.
        //  The three-empty-answers verdict above asks for itself: the same goal again, a moment on)
        else if (!r.path.length && !done) setTimeout(() => { if (!done && !arrived(bot, goal) && !cancelled() && !reflexActive() && bot.pathfinder.goal === goal) { try { bot.pathfinder.setGoal(goal) } catch {} } }, 400) // (only while the goal is still ours: a reflex's flight cleared it; audit)
      } else if (r.path.length) noPaths = 0
      // (CUT SHORT BY ITS CLOCK AND LEADING NO NEARER is an answer too: the same search from the same cell gives it again. Asked anew every 8s, a scaffold piece on the roof with no way
      //  to it - none in 70s of search - cost 29-36s of standing a walk, 2026-12-24 20:29; before, a quick noPath or 13s. An answer that does lead nearer is walked, and asked anew from there)
      if (r.status === 'timeout' && !done && !arrived(bot, goal) && !leadsNearer(r.path)) { visited = r.visitedNodes != null ? r.visitedNodes : null; finish(false, 'noPath') }
      replans++; lastStatus = r.status; lastLen = r.path.length
      if (r.visitedNodes != null) { lastVisited = r.visitedNodes; lastMs = r.time != null ? Math.round(r.time) : null; statusSeen[r.status] = (statusSeen[r.status] || 0) + 1 }
    }
    const leadsNearer = path => { const e = path[path.length - 1]; try { return !!e && goal.heuristic({ x: Math.floor(e.x), y: Math.floor(e.y + 0.01), z: Math.floor(e.z) }) <= goalDistance(bot, goal) - 1 } catch { return true } }
    const onDeath = () => finish(false, 'died')
    let doorAt = 0
    const timer = setInterval(() => {
      if (!bot.entity) return finish(false, 'died')
      // walking into a closed door (the plan goes through doors now): open it, as a player does
      if (Date.now() - doorAt > 1200) { const dd = closedDoorAt(bot) || shutDoorAhead(bot); if (dd) { doorAt = Date.now(); bot.activateBlock(dd).catch(() => {}) } }
      if (arrived(bot, goal)) return finish(true, 'reached')
      if (cancelled() || (stop && stop())) return finish(false, 'stopped')
      if (reflexActive()) return finish(false, 'interrupted')
      const d = goalDistance(bot, goal)
      const busy = bot.pathfinder.isMining() || bot.pathfinder.isBuilding()
      // (standing while the planner thinks is not the body stuck: its clock waits, two whole searches' worth a walk at most)
      if (thought < 16000 && bot.pathfinder.thinking && bot.pathfinder.thinking()) { bestAt += 250; thought += 250 }
      if (d < best - 0.9 || busy) { if (d < best) best = d; bestAt = Date.now(); replans = 0; resets = {}; statusSeen = {} }
      // (A WAY ROUND LEADS AWAY FROM THE GOAL FIRST: a found way that grows shorter under the feet is headway as well as a goal come nearer, and the search's own seconds are not the
      //  body's - a 76-step way home round the castle was "stuck" every 10s and searched anew, 2026-12-24. The shortest rest of the whole walk: a loop never gets below it)
      if (lastStatus === 'success') { const rest = (() => { try { return (require('./reflex').plannedPath() || []).length } catch { return 0 } })(); if (rest > 0 && rest < restBest) { restBest = rest; bestAt = Date.now() } }
      if (Date.now() - bestAt > stuckMs) { snap = snapshot(); return finish(false, 'stuck') }
      if (Date.now() - started > timeoutMs + thought) return finish(false, 'timeout')
    }, 250)
    bot.on('goal_reached', onReached)
    bot.on('path_update', onPath)
    bot.on('death', onDeath)
    bot.on('path_reset', onReset)
    searchProf.reset()
    bot.pathfinder.setMovements(movements)
    bot.pathfinder.setGoal(goal)
  })
}

async function waitReflex (bot, maxMs = 60000) {
  const t0 = Date.now()
  while (reflexActive() && Date.now() - t0 < maxMs) await sleep(250)
}
function sleep (ms) { return new Promise(r => setTimeout(r, ms)) }
// (arrived: the floored cell or the cell stood in over a slab or stair - the pathfinder's own two (index.js:593): judged
//  on the floored cell alone, a stand over a half block was never reached, 2026-10-03)
// (never for a goal of being OUT of somewhere - GoalInvert: "out of the stand OR out of the floored cell" read a body on a
//  carpet in the cell it must leave as out already, and the step aside before a place never walked; audit 2026-10-03)
function arrived (bot, goal) { const f = bot.entity.position.floored(); return goal instanceof goals.GoalInvert ? goal.isEnd(f) : (goal.isEnd(world.standCell(bot)) || goal.isEnd(f)) }

// Get out of a spot the planner keeps failing from: step back, jump, or tower one block.
// (only a way that is not over a drop: a random key and a jump at the castle's south rim - a strafe, which neither the jump
//  guard's heading nor the edge brake reads, and a brake that lets go in the air - fell 5 blocks twice, 2026-09-28. The
//  keys are the body's own frame: forward along the look, left and right across it. No safe way, no jiggle)
// (the keys a jiggle may press: each heading's next 1.6 blocks no drop past SAFE_DROP - THE rule the jiggle and the escape's
//  "stranded on our own blocks" both read)
// (`step`: only a heading the body can go: a wall two thick beside a pillar reads "no drop" - its cells are solid - and is no step off it.
//  On an old pillar of ours six high beside a wall the descent never ran for that one side; audit 2026-12-23)
function safeJiggles (bot, { step = false } = {}) {
  const e = bot.entity; const p = e.position
  const fx = -Math.sin(e.yaw); const fz = -Math.cos(e.yaw)
  const vec = { forward: [fx, fz], back: [-fx, -fz], left: [fz, -fx], right: [-fz, fx] }
  const y = Math.floor(p.y + 0.01)
  // (nor onto a fire: a heading whose next 1.6 blocks come down on a stand that burns - world.burnsAt - is no way either.
  //  On the slab row between the grill's campfire rows two of the four keys were a fire with no drop at all, 2026-11-14)
  const full = (x, h, z) => world.isSolid(world.at(bot, Math.floor(x), h, Math.floor(z)))
  const walled = k => { const x = p.x + vec[k][0] * 0.8; const z = p.z + vec[k][1] * 0.8; return full(x, y + 1, z) || (full(x, y, z) && (full(x, y + 2, z) || full(p.x, y + 2, p.z))) }
  return Object.keys(vec).filter(k => !(step && walled(k)) && [0.8, 1.6].every(r => {
    const x = p.x + vec[k][0] * r; const z = p.z + vec[k][1] * r; const d = world.dropAt(bot, x, y, z)
    return d <= world.SAFE_DROP && !world.burnsAt(bot, Math.floor(x), y - d, Math.floor(z))
  }))
}
async function jiggle (bot) {
  const p = bot.entity.position
  const safe = safeJiggles(bot)
  if (!safe.length) { log('move', `stuck at ${fmt(p)} - no way to jiggle that is not over a drop`); await sleep(500); return }
  const d = safe[Math.floor(Math.random() * safe.length)]
  bot.setControlState(d, true); bot.setControlState('jump', true)
  await sleep(700)
  bot.clearControlStates()
  await sleep(200)
}

// Doors the planner will not open reliably on this server: open it, walk through toward the goal
// side, close it behind. Returns true if we ended up on the other side.
// (`first`: the door to cross - the one the caller's way goes through; without it the nearest. `spent`: crossings - door > exit - not to be made again)
const isWoodDoor = b => !!b && /_door$/.test(b.name) && !/iron_door/.test(b.name)
const lowerHalf = (bot, b) => { try { if (b.getProperties().half === 'upper') return world.at(bot, b.position.x, b.position.y - 1, b.position.z) } catch {} return b }
// THE FIRST DOOR ON THE PLANNER'S OWN WAY, within the three blocks crossDoor looks at. The nearest door is the one just come through as often as the next: in the nook before a shut castle door
// the one behind was 20cm nearer and was crossed nine times, 95s, 2026-12-25 02:08
function doorOnWay (bot) {
  const me = bot.entity.position
  try {
    for (const n of (require('./reflex').plannedPath() || []).slice(0, 6)) for (const dy of [0, 1]) {
      const b = world.at(bot, Math.floor(n.x), Math.floor(n.y) + dy, Math.floor(n.z)); if (!isWoodDoor(b)) continue
      const l = lowerHalf(bot, b); const q = l && l.position
      return isWoodDoor(l) && Math.abs(q.x - Math.floor(me.x)) <= 3 && Math.abs(q.z - Math.floor(me.z)) <= 3 && Math.abs(q.y - Math.floor(me.y)) <= 1 ? l : null
    }
  } catch {}
  return null
}
// THE SHUT DOOR THE NEXT STEP GOES INTO, a step off. The planner cuts the corner into a doorway: from the middle of the cell before it the door's own middle is 1.4 off, closedDoorAt looks 1.15 round the body,
// and the planner presses no key toward a step its own trial of it cannot make - 8s still before a shut door come at by the corner, and then a crossing by hand, 2026-12-25
function shutDoorAhead (bot) {
  const me = bot.entity.position
  try {
    const n = (require('./reflex').plannedPath() || [])[0]; if (!n || Math.hypot(Math.floor(n.x) + 0.5 - me.x, Math.floor(n.z) + 0.5 - me.z) > 1.8 || Math.abs(n.y - me.y) > 1.2) return null
    const b = world.at(bot, Math.floor(n.x), Math.floor(n.y), Math.floor(n.z)); if (!isWoodDoor(b)) return null
    const l = lowerHalf(bot, b); return isWoodDoor(l) && String(l.getProperties().open) !== 'true' ? l : null
  } catch { return null }
}
async function crossDoor (bot, goal, { first = null, spent = null } = {}) {
  // inside the safehouse the door is known: walk to the step in front of it first
  const hp = require('./memory').get().hutPlan
  // a door hung facing along the wall blocks the way when open: hang it right first
  if (hp && hp.door && hp.home && world.dist3(bot.entity.position, { x: hp.door.x, y: hp.home.y, z: hp.door.z }) < 5) {
    try { if (require('./hut').doorFacingWrong(bot)) await require('./hut').rehangDoor(bot) } catch (e) { log('move', 'rehang threw: ' + e.message) }
  }
  // the night's block on the door step (or an old walled-up doorway) comes out first
  if (hp && hp.door && hp.home && world.dist3(bot.entity.position, { x: hp.door.x, y: hp.home.y, z: hp.door.z }) < 5) {
    await require('./hut').unsealDoor(bot).catch(e => log('move', 'unseal threw: ' + e.message))
  }
  if (hp && hp.door && insideHut(bot.entity.position.floored())) {
    const d0 = hp.door
    const inner = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: d0.x + dx, y: hp.home.y, z: d0.z + dz })).find(c => insideHut(c))
    // (height counts: standing on the furnace beside the step is not standing on the step - that
    //  skipped the step and "door crossing did not get through" for minutes)
    if (inner && (Math.hypot(bot.entity.position.x - (inner.x + 0.5), bot.entity.position.z - (inner.z + 0.5)) > 0.6 || Math.abs(bot.entity.position.y - inner.y) > 0.4)) {
      await runGoal(bot, new goals.GoalBlock(inner.x, inner.y, inner.z), { timeoutMs: 6000, stuckMs: 3000, movements: movementsFor(bot, { dig: false, place: false }) })
    }
  }
  const me = bot.entity.position
  let door = first
  if (!door) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (const dy of [-1, 0, 1]) {
    const b = world.at(bot, me.x + dx, me.y + dy, me.z + dz)
    if (isWoodDoor(b)) {
      const lower = lowerHalf(bot, b)
      if (lower && (!door || lower.position.distanceTo(me) < door.position.distanceTo(me))) door = lower
    }
  }
  if (!door) return false
  const d = door.position
  let facing = 'north'
  try { facing = door.getProperties().facing || 'north' } catch {}
  // the two cells either side of the door, along its facing axis - for the safehouse door the wall it sits
  // in decides (a door hung again after the night faced along the wall, and the "exit" was the wall itself)
  let axisX = facing === 'east' || facing === 'west'
  if (hp && hp.door && hp.interior && d.x === hp.door.x && d.z === hp.door.z) axisX = hp.door.x < hp.interior.x1 || hp.door.x > hp.interior.x2
  // (a side's step where a body stands - the door's level, else one up or one down: a room whose floor is not laid yet has
  //  its ground a block higher than the doorway, and the "step in front" at the door's level was solid grass - the walk
  //  to it failed every time, the night spent at that door, 2026-09-29)
  // (and FIRST: natural ground standing in a cell of the build at the doorway's level - the room's carpet cell full of
  //  grass - is an obstruction the builder clears anyway: dug, the doorway is level. A jump up a block under the door's
  //  lintel does not clear it; the step up stays for a floor the design raises; audit)
  const obstruction = (x, y, z) => {
    const b = world.at(bot, x, y, z); if (!b || !world.isSolid(b) || !world.NATURAL_RE.test(b.name)) return false
    const bj = require('./build'); const j = bj.getJob(); const c = j && j.index.get(`${x},${y},${z}`)
    // (and at a door OF OUR BUILD, natural ground on its doorstep in a cell with no entry: the design put a door here, so
    //  its steps must be clear - a door whose foot is level with the ground cannot be used otherwise. Never "no entry =
    //  design air" in general: the site clearing leaves the box's bottom layer as terrain on purpose. Grass at the castle
    //  door's level, a stair over it, "nowhere to stand" every 11s, 2026-09-30; audit)
    if (!c) { const dc = j && j.index.get(`${d.x},${d.y},${d.z}`); const bx = j && j.box; return !!dc && !dc.clear && !!bx && x >= bx.x1 && x <= bx.x2 && z >= bx.z1 && z <= bx.z2 }
    return !c.clear && !bj.partOk(c, b.name)
  }
  const act = require('./act')
  for (const [x, z] of axisX ? [[d.x - 1, d.z], [d.x + 1, d.z]] : [[d.x, d.z - 1], [d.x, d.z + 1]]) {
    for (const dy of [1, 0]) if (obstruction(x, d.y + dy, z)) { log('move', `the doorway at ${fmt(d)}: ${world.at(bot, x, d.y + dy, z).name} stands in a cell of the build at ${x},${d.y + dy},${z} - clearing it`); await act.dig(bot, { x, y: d.y + dy, z }, { allowZones: ['build', 'base'], timeoutMs: 8000 }).catch(() => false) }
  }
  // (a side stands by the walk's own model too - rooms.walkModel: a cell with an open trapdoor at the feet, its panel on
  //  a far edge, is a stand the planner and the way-out search both use; read by standable alone, a castle door beside one
  //  had "nowhere to stand" and was refused every walk, 2026-09-30. The step from the door cell into it must not cross a
  //  panel - next() holds the edge rules; audit)
  const wm = require('./build').walkModel(bot)
  const dCell = { x: d.x, y: d.y, z: d.z }
  const reachStand = p => wm.st(p.x, p.y, p.z) && wm.next(dCell).some(q => q.x === p.x && q.y === p.y && q.z === p.z) // (see stepAt)
  const standsAt = p => world.standable(bot, p.x, p.y, p.z) || reachStand(p)
  // (the side's step by the walk model's next() first - any drop it allows (to SAFE_DROP, column open): a room whose floor is
  //  not laid yet is a drop into its hollow, and the fixed dy 0/+1/-1 refused a door the planner rightly routed through,
  //  every 11s, 2026-09-30; audit)
  const doorNext = wm.next(dCell)
  const stepAt = (x, z) => { const q = doorNext.find(n => n.x === x && n.z === z); if (q) return q; for (const dy of [0, 1, -1]) if (standsAt({ x, y: d.y + dy, z })) return { x, y: d.y + dy, z }; return { x, y: d.y, z } }
  const sideA = axisX ? stepAt(d.x - 1, d.z) : stepAt(d.x, d.z - 1)
  const sideB = axisX ? stepAt(d.x + 1, d.z) : stepAt(d.x, d.z + 1)
  // (a door with no place to stand on one side - a castle door opening onto a rail of open trapdoors on edge - leads
  //  nowhere: 40s a try walking to a step that is not there, 2026-09-29. Not this door; the stall looks elsewhere)
  // (never the safehouse's own night seal - its step blocked on purpose, opened by unsealDoor above: exempt; audit)
  const sealed = p => ((require('./memory').get().doorSeal || {}).cells || []).some(c => c.x === p.x && c.z === p.z && (c.y === p.y || c.y === p.y + 1))
  { const noStep = [sideA, sideB].find(p => !standsAt(p) && !sealed(p)); if (noStep) { for (const dy of [0, 1]) refusedDoors.set(`${d.x},${d.y + dy},${d.z}`, { door: { x: d.x, y: d.y, z: d.z }, side: { x: noStep.x, z: noStep.z } }); log('move', `the door at ${fmt(d)} has nowhere to stand on its side at ${fmt(noStep)} - not through this one`); return false } }
  const gp = goal && goal.x != null ? { x: goal.x, z: goal.z } : null
  const distTo = (s, p) => Math.hypot(s.x + 0.5 - p.x, s.z + 0.5 - p.z)
  // the exit is the side toward the goal; without a goal, the side away from us
  const onA = distTo(sideA, me) < distTo(sideB, me)
  // (THE SIDE THE PLANNER'S OWN PATH LEAVES BY, when it goes through this door: by the straight line the goal's side of a
  //  room's door onto a ladder shaft was the room - the chest lay north, the way out ran south down the shaft - so the
  //  "step in front of the door" was the ladder cell, a step no walk stands on, and "couldn't reach the step in front of the
  //  door" 12 times in five minutes, 22s each, shut in over the hatch, 2026-11-15 06:44-06:49. The line only with no path)
  const pathExit = (() => {
    try {
      const ps = (require('./reflex').plannedPath() || []).map(n => ({ x: Math.floor(n.x), z: Math.floor(n.z) }))
      const side = n => n.x === sideA.x && n.z === sideA.z ? sideA : n.x === sideB.x && n.z === sideB.z ? sideB : null
      const inD = n => n.x === d.x && n.z === d.z
      let i = ps.findIndex(inD)
      if (i < 0) { if (!(Math.floor(me.x) === d.x && Math.floor(me.z) === d.z)) return null; i = -1 } // (standing in the doorway: its node passed)
      for (let j = i + 1; j < ps.length; j++) { if (inD(ps[j])) continue; return side(ps[j]) }
    } catch {}
    return null
  })()
  let exit = pathExit || (gp ? (distTo(sideA, gp) < distTo(sideB, gp) ? sideA : sideB) : (onA ? sideB : sideA))
  // the safehouse door: inside -> the exit is the outside step, whatever direction the goal lies in
  // (a goal east of a west-facing door picked the INSIDE step as the "exit" and never left);
  // outside with a goal inside -> the inside step
  const inA = insideHut(sideA); const inB = insideHut(sideB)
  if (inA !== inB) {
    const meIn = insideHut(me.floored())
    const goalIn = gp ? insideHut({ x: goal.x, y: goal.y != null ? goal.y : Math.floor(me.y), z: goal.z }) : false // (an x/z goal at our own height: audit)
    if (meIn) exit = inA ? sideB : sideA
    else if (goalIn) exit = inA ? sideA : sideB
    // (standing IN the doorway - the door cell is in the wall, neither inside nor out - with the door shut in front: the
    //  goal's side is the exit; read as "outside, goal outside" the crossing was refused and the walk stalled 33s at
    //  its own door twice a day, 2026-10-06)
    else if (Math.floor(me.x) === d.x && Math.floor(me.z) === d.z) exit = inA ? sideB : sideA
    // outside with the goal outside too: the hut is not on the way. (The "side toward the goal" of a west door
    // with the goal to the east is the INSIDE step: every stall beside the hut crossed in, the next walk crossed
    // out again - in/out for 90s on each trip east, 2026-09-22)
    else return false
  }
  if (distTo(exit, me) < 0.8) return false // already through: this stall is not about the door
  if (spent && spent(`${d.x},${d.y},${d.z}>${exit.x},${exit.z}`)) return false // (crossed twice this way in this walk and no nearer the goal: the stall is not this door)
  // not standing on the near-side step yet (coming at the hut from its side): walk to that step first
  const entry = exit === sideA ? sideB : sideA
  if (Math.hypot(me.x - (entry.x + 0.5), me.z - (entry.z + 0.5)) > 1.2 || Math.abs(me.y - entry.y) > 0.4) {
    let r0 = await runGoal(bot, new goals.GoalBlock(entry.x, entry.y, entry.z), { timeoutMs: 15000, stuckMs: 5000, movements: movementsFor(bot, { dig: false, place: false }) })
    // broken ground round the hut (holes, a stray block): allowed to step up or fill a hole the second time
    if (!r0.ok) r0 = await runGoal(bot, new goals.GoalBlock(entry.x, entry.y, entry.z), { timeoutMs: 20000, stuckMs: 6000, movements: movementsFor(bot, { dig: true, place: true, allowZones: ['base'] }) })
    if (!r0.ok) { log('move', `couldn't reach the step in front of the door at ${fmt(d)} (${r0.why})`); return false }
  }
  log('move', `crossing the door at ${fmt(d)} toward ${fmt(exit)}`)
  const isOpen = () => { try { return !!world.at(bot, d.x, d.y, d.z).getProperties().open } catch { return false } }
  const foundShut = !isOpen()
  if (!isOpen()) { try { await bot.activateBlock(world.at(bot, d.x, d.y, d.z)); await sleep(300) } catch {} }
  if (!isOpen()) { try { await bot.lookAt(d.offset(0.5, 0.5, 0.5), true); await bot.activateBlock(world.at(bot, d.x, d.y, d.z)); await sleep(400) } catch {} }
  // walk: door cell centre, then the exit cell centre
  for (const t of [{ x: d.x, z: d.z }, exit]) {
    const t0 = Date.now()
    while (Date.now() - t0 < 2500) {
      const p = bot.entity.position
      const tx = t.x + 0.5; const tz = t.z + 0.5
      if (Math.hypot(p.x - tx, p.z - tz) < 0.3) break
      await bot.look(Math.atan2(-(tx - p.x), -(tz - p.z)), 0, true).catch(() => {})
      bot.setControlState('forward', true)
      bot.setControlState('jump', t.y != null && t.y > Math.floor(p.y + 0.01)) // (a step up on the far side: the unfinished room's ground)
      await sleep(50)
    }
    bot.setControlState('forward', false); bot.setControlState('jump', false)
  }
  const passed = Math.hypot(bot.entity.position.x - (exit.x + 0.5), bot.entity.position.z - (exit.z + 0.5)) < 0.9
  // (CLOSED BEHIND US only as we found it, and never a door of the build: the planner walks a wooden door as open air and
  //  nothing in it opens one - a door shut on the way is a wall to the next leg. At the castle's west tower the route ran in
  //  through the door and up the ladder behind it; each crossing shut it, the leg walked back into it, stalled, crossed
  //  again: "the same way again" 8 times an hour, two build steps ended "stuck walk after walk", 2026-11-15 01:03-01:33.
  //  A door of the build is the walks' while the work goes on; once every cell stands it goes back AS DRAWN - the finish's
  //  setGates walks through the doors it has just set, and any later walk crosses them too: left as found, the castle would
  //  end with its doors open; audit F21-1)
  const cellD = (() => { try { const j = require('./build').getJob(); return (j && j.index && j.index.get(`${d.x},${d.y},${d.z}`)) || null } catch { return null } })()
  const allStand = (() => { if (!cellD) return false; try { const st = require('./build').cachedStatus(bot); return !!st && st.done >= st.total } catch { return false } })()
  const drawnShut = !!(cellD && cellD.props && String(cellD.props.open) === 'false')
  if (passed && isOpen() && (cellD ? (allStand && drawnShut) : foundShut)) { try { await bot.activateBlock(world.at(bot, d.x, d.y, d.z)) } catch {} } // close it behind us
  log('move', `door crossing ${passed ? 'done' : 'did not get through'}`)
  lastCross = passed ? `${d.x},${d.y},${d.z}>${exit.x},${exit.z}` : null
  return passed
}
let lastCross = null // the last crossing that got through: door > exit (goTo counts repeats - a crossing is progress once)

// goTo(goal): the one way to walk somewhere nearby (<~100 blocks). Retries through reflex
// interruptions and short stalls. Returns {ok, why}.
// the same walk asked for again and again is a loop somewhere above us: say so (a bot pacing a
// tunnel for minutes logged nothing at all)
const recentWalks = new Map()
const labelWalks = new Map() // label -> walks this minute and their distinct targets (the coarse net)
function noteWalk (label, goal) {
  if (label === 'mine step' || label === 'to tree') return // one per block of tunnel / per tree felled: many a minute is the job
  const now = Date.now()
  // (a loop is the same walk to the SAME place again and again: keyed by label alone, thirteen walks to thirteen farm
  //  cells - the job - read as "looping", and the regression counts could not tell work from a stuck task; 2026-09-27)
  let at = ''
  try { at = goal.x != null ? `${Math.floor(goal.x)},${goal.y != null ? Math.floor(goal.y) : '-'},${Math.floor(goal.z)}` : (goal.pos ? fmt(goal.pos) : '') } catch {}
  // (and a coarse net per label: a livelock that picks a NEW place each time - the next refused ore, the next chest that
  //  will not open, a leg bent each try - never repeats a target; 30+ walks a minute says so, with how many distinct)
  const c = labelWalks.get(label) || { n: 0, since: now, warned: 0, at: new Set() }
  if (now - c.since > 60000) { c.n = 0; c.since = now; c.at = new Set() }
  c.n++; c.at.add(at); labelWalks.set(label, c)
  if (labelWalks.size > 100) for (const [kk, cc] of labelWalks) if (now - cc.since > 600000) labelWalks.delete(kk) // (template labels - one per area or job: idle ones go)
  // (never for a site walk's LEGS: a route is walked in legs of five cells, ~1.5s each - 31 legs a minute to 31 places is one
  //  80-cell walk, not a loop (11:08 and 11:09, 2026-10-07); the walk's own line says it. The same-place net above still holds)
  if (c.n > 30 && label !== 'site leg' && now - c.warned > 60000) { c.warned = now; log('move', `busy or looping: "${label}" walked ${c.n} times in a minute to ${c.at.size} distinct places`) }
  const k = label + '@' + at
  const r = recentWalks.get(k) || { n: 0, since: now, warned: 0 }
  if (now - r.since > 60000) { r.n = 0; r.since = now }
  r.n++
  recentWalks.set(k, r)
  if (recentWalks.size > 300) for (const [kk, rr] of recentWalks) if (now - rr.since > 60000) recentWalks.delete(kk) // (a key per place: old ones go)
  if (r.n > 6 && now - r.warned > 60000) {
    r.warned = now
    let where = ''
    try { where = goal.x != null ? `${goal.x},${goal.y},${goal.z}` : (goal.pos ? fmt(goal.pos) : goal.constructor.name) } catch {}
    log('move', `walk "${label}" asked ${r.n} times in a minute (target ${where}) - something is looping`, new Error().stack.split(String.fromCharCode(10)).slice(2, 6).map(l => l.trim().replace(/^at /, '')).join(' <- '))
  }
}
async function goTo (bot, goal, opts = {}) {
  const { timeoutMs = 60000, stuckMs = 10000, dig = true, place = true, allowZones = [], label = 'go', shouldStop, dryHead = true } = opts
  noteWalk(label, goal)
  // the safehouse has one way in: a walk between inside and outside goes through the door first (the planner
  // never routes through it, and a walk to the chest from outside the back wall timed out for 46s a go)
  try {
    const gp = goal && goal.x != null && goal.z != null ? { x: Math.floor(goal.x), y: Math.floor(goal.y != null ? goal.y : bot.entity.position.y), z: Math.floor(goal.z) } : null
    const meIn = insideHut(bot.entity.position.floored())
    // deep under a goal that is up on the surface: climb out first - walks at the hut door from a cave 21
    // blocks below it timed out one after another for six minutes
    // (opts.inRock: the caller's goal lies in the rock as well - the shaft's webs 11 over the mine's face were first a climb of a hundred up to the grass; audit 319)
    if (gp && !outing && !opts.inRock && gp.y - bot.entity.position.y > 8 && label !== 'surface' && label !== 'out of the mine' && label !== 'back to mine face' && label !== 'to mine face' && label !== 'back along the ore tunnel' /* (the mine's own open way back, walked - mining.js: its start lies 8+ over the last vein and this climbed straight up through the rock first) */ && label !== 'site leg' /* (nor a leg of the site's: its route is walked cell by cell already. From a door in the castle with three of our own cobblestones left on the roof over it - "underground" - the leg up to the attic went out to the rim to climb first, 40s, 2026-12-23) */ && isUnderground(bot) && !(byStairs(bot) && await outByStairs(bot, { shouldStop: opts.shouldStop }))) await surface(bot, { shouldStop: opts.shouldStop })
    if (gp && label !== 'to the safehouse door' && label !== 'beside the hole') {
      if (!meIn && insideHut(gp)) await require('./hut').enterHut(bot, { shouldStop: opts.shouldStop })
      else if (meIn && !insideHut(gp)) await crossDoor(bot, goal).catch(() => false)
    }
  } catch (e) { log('move', 'door routing threw: ' + e.message) }
  const t0 = Date.now()
  const r = await goToInner(bot, goal, opts, { timeoutMs, stuckMs, dig, place, allowZones, label, shouldStop, dryHead })
  const took = Date.now() - t0
  if (took > 30000) log('move', `${label}: ${r.ok ? 'arrived' : r.why} after ${Math.round(took / 1000)}s at ${fmt(bot.entity && bot.entity.position)}`)
  return r
}
const ENCLOSED_NODES = 400 // a search that visited more than this many cells was not shut in
async function goToInner (bot, goal, opts, a) {
  const start = bot.entity ? bot.entity.position.clone() : null
  const r = await goToInner2(bot, goal, opts, a)
  // a walk that ended where it began, stuck or out of time: a give-up from this cell (the pit under the farm held the
  // bot through walks that all ran out their time - "timeout" never counted, and it stood there another hour)
  // (below a build's floor inside its footprint ONE such walk is enough: the hollow's give-ups drift a cell each -
  //  the same-cell count never reached two, and the bot missed its bed and dug in under the castle, 2026-09-29)
  // (every give-up is recorded where it happened - the count by place is the evidence: "ended where it began" (< 2) missed
  //  the pocket's shuffle, a leg giving up 2 blocks on, by exactly 2, and the third give-up never reached the escape,
  //  2026-09-29. Below the floor, one is enough only where the walk began)
  // (a noPath whose search went wide is a verdict on the GOAL, not on this place: unreachable cells tried from one spot in
  //  the castle counted as give-ups here, and two of them would climb out or open our own wall; audit. A narrow search -
  //  the planner shut in - still counts)
  // (but never inside the build's footprint with no way out by the walk model: a big closed hall holds more than 400 cells, and
  //  the enclosed break-out was built for exactly that; audit)
  let goalOnly = r.why === 'noPath' && r.visited != null && r.visited > ENCLOSED_NODES
  if (goalOnly && bot.entity) {
    try {
      const bj = require('./build'); const j = bj.getJob(); const f0 = bot.entity.position.floored()
      const inFoot = j && f0.x >= j.box.x1 && f0.x <= j.box.x2 && f0.z >= j.box.z1 && f0.z <= j.box.z2
      if (inFoot && !bj.wayOut(bot, { x: NaN, y: NaN, z: NaN }, null, false)) goalOnly = false
    } catch {}
  }
  // THE PLACE, NOT THE GOALS: a walk that fails at once (instant noPath, three times over) is noted by where it stood and
  // where it went. Walks to TWO different goals failing at once from one place is the body stuck there - every chest, home,
  // the trees and explore "stuck ... (noPath)" every 2s from a scaffold top with gaps under it and from a ledge outside the
  // castle wall, the escape never asked, 2026-10-06 22:08 - and the escape runs whatever the search's width said
  // (A DROP OUT OF REACH SAYS SOMETHING OF THE DROP, never of this place: two pickups given up among cobwebs "climbed straight out", 16 up and away from all the string, 2026-12-24 10:12.
  //  A body truly shut in fails its next real walk too, and that one counts)
  const forDrop = !!opts && opts.label === 'pickup'
  const placeStuck = !forDrop && !r.ok && r.instant && bot.entity ? noteInstant(bot, goal) : 0
  if (placeStuck && !escaping) log('move', `every walk fails at once from ${fmt(bot.entity.position)} (${placeStuck} goals) - the place is stuck, not the goals: the escape`)
  if (!forDrop && !r.ok && start && bot.entity && /stuck|timeout|noPath/.test(r.why) && (!goalOnly || placeStuck)) {
    const again = stuckHereAgain(bot)
    if (again || placeStuck || (underBuildFloor(bot) && bot.entity.position.distanceTo(start) < 2)) await escapeUp(bot)
  }
  // (a walk that ARRIVED from here proves the spot no trap: its give-ups go - left on the books, the next ordinary give-up
  //  near a door the bot walked out of fine counted a trap and broke our wall; audit)
  // (only a walk that LEFT: the escape's own step aside arrives too - a clear there was the same loop again; and a walk
  //  that ends beside its start proves nothing; audit)
  if (r.ok && start && giveUps.length && !escaping && bot.entity && bot.entity.position.distanceTo(start) > GIVEUP_NEAR + 1) clearGiveUps(start.floored())
  // (and a remembered trap a walk just LEFT is no trap: forgotten - a false one, recorded before the search read trapdoors
  //  as edges, lay on the inner doorway's path, 50 a step and legs pushed round it for a day; audit)
  if (r.ok && start && !escaping && bot.entity && bot.entity.position.distanceTo(start) > GIVEUP_NEAR + 1) {
    // (only a walk that began IN it - the start on one of its cells, a step aside allowed: one that began BESIDE it and went
    //  on is the walk the trap's cost steers, and forgot a real one never entered; that trap's own cells only; audit)
    const s0 = start.floored(); const mm = require('./memory'); const l = mm.get().trapCells || []
    // (and not while a hole our escape opened out of it still stands open: the walk went out through it, not a real exit)
    const openStill = t => (t.opened || []).some(o => world.isAirish(world.at(bot, o.x, o.y, o.z)))
    const batches = new Set(l.filter(t => Math.abs(t.x - s0.x) <= 1 && Math.abs(t.y - s0.y) <= 1 && Math.abs(t.z - s0.z) <= 1 && !openStill(t)).map(t => t.batch != null ? t.batch : 'x' + t.x + ',' + t.y + ',' + t.z))
    if (batches.size) { mm.update(m => { m.trapCells = (m.trapCells || []).filter(t => !batches.has(t.batch != null ? t.batch : 'x' + t.x + ',' + t.y + ',' + t.z)) }); log('move', `walked out of the trap remembered at ${fmt(s0)} - forgotten`) }
  }
  return r
}
// A BODY WEDGED BESIDE A BLOCK OF ITS OWN COLUMN - a closed gate, a fence, a wall, a shut trapdoor at the feet or the head
// of the cell the planner starts it in (world.standCell): the planner's every step from that node is checked on the cells
// it goes TO, never on the one it leaves, and the first step east ran through the gate's plane at head height - the body
// stood 0.3 beside it, "stuck x3" walk after walk on the castle's west rim for 3 minutes, 2026-10-07 13:19. The walk model
// never calls such a cell a stand (world.standable); the body is seated first in a cell it overlaps that is one - the walk
// then starts where the planner and the model agree. True when it moved
const WEDGE_EXEMPT_RE = /_door$/
// (never against a reflex - one runner: a fight, a flight, the edge's hold own the body; this asks before it moves and at
//  every tick, and lets go the moment one takes it. No waitReflex - a reflex walking through goTo would wait on itself; audit)
async function seatBody (bot) {
  if (!bot.entity || !bot.entity.onGround || world.feetInWater(bot) || reflexActive()) return false
  const sc = world.standCell(bot)
  if (world.standable(bot, sc.x, sc.y, sc.z)) return false
  const wedging = b => !!b && b.boundingBox === 'block' && !world.isOpenTrapdoor(b) && !world.CLIMBABLE_RE.test(b.name) && !WEDGE_EXEMPT_RE.test(b.name)
  if (![0, 1].some(dy => wedging(world.at(bot, sc.x, sc.y + dy, sc.z)))) return false
  const p = bot.entity.position; const cells = []
  for (const x of [Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]) for (const z of [Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)]) if ((x !== sc.x || z !== sc.z) && !cells.some(c => c.x === x && c.z === z)) cells.push({ x, y: sc.y, z })
  const to = cells.filter(c => world.standable(bot, c.x, c.y, c.z)).sort((a, b) => Math.hypot(a.x + 0.5 - p.x, a.z + 0.5 - p.z) - Math.hypot(b.x + 0.5 - p.x, b.z + 0.5 - p.z))[0]
  if (!to) return false
  const what = [0, 1].map(dy => world.at(bot, sc.x, sc.y + dy, sc.z)).find(wedging)
  log('move', `wedged beside the ${what.name} in my own cell ${fmt(sc)} - seating into ${fmt(to)} before the walk`)
  const t0 = Date.now()
  try {
    while (Date.now() - t0 < 1500) {
      if (reflexActive() || !bot.entity) break
      const q = bot.entity.position; const dx = to.x + 0.5 - q.x; const dz = to.z + 0.5 - q.z
      if (Math.hypot(dx, dz) < 0.2) break
      await bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {})
      if (reflexActive()) break
      bot.setControlState('sprint', false); bot.setControlState('forward', true)
      await sleep(50)
    }
  } finally {
    // (only our own keys: a reflex that took over set its own - the forward and sprint we held are ours to drop, never its)
    if (!reflexActive()) { bot.setControlState('forward', false); bot.setControlState('sprint', false) }
  }
  return true
}
async function goToInner2 (bot, goal, opts, { timeoutMs, stuckMs, dig, place, allowZones, label, shouldStop, dryHead }) {
  await seatBody(bot).catch(() => false)
  // (time the reflexes hold the body is not the walk's time: a fight past the deadline turned into a "timeout" verdict on
  //  the goal - the deadline moves on by every wait; audit)
  // (bounded: at most twice the walk's own time added - a reflex that held on through every wait made one 30s walk forty
  //  minutes; audit)
  let deadline = Date.now() + timeoutMs
  let extraLeft = 2 * timeoutMs
  const waitR = async () => { const t = Date.now(); await waitReflex(bot); const w = Math.min(Date.now() - t, extraLeft); extraLeft -= w; deadline += w }
  const cancelled = control.token()
  let fails = 0
  const crossed = new Map() // door crossings this walk (see the stall branch)
  let nearest = goalDistance(bot, goal)
  let interrupts = 0
  let instant = 0
  while (Date.now() < deadline) {
    // (a turn for the event loop every round: a plan that fails at once - 'interrupted' back to back, a goal with no way -
    //  went round on resolved promises and held the loop 10.9s picking up a boat; the stall watch named this loop, 2026-09-28)
    await new Promise(resolve => setImmediate(resolve))
    if (!bot.entity) return { ok: false, why: 'no body' }
    if (cancelled()) return { ok: false, why: 'stopped' }
    if (arrived(bot, goal)) return { ok: true, why: 'reached' }
    if (shouldStop && shouldStop()) return { ok: false, why: 'stopped' }
    await waitR()
    // you may always work your way out of where you stand: inside the castle walls a walk to the furnace
    // could not scaffold over them (the build zone was off limits) and timed out for minutes
    // (finished build blocks stay unbreakable - the protector guards them in every zone)
    // (and a zone right overhead: in a shaft under the castle's footprint, the way out runs up through the zone's first
    //  layers - forbidden, the bot went up and down its night hole for 10 minutes, 2026-09-27)
    const fp = bot.entity.position.floored()
    // (only when roofed in: under the footprint in the open - a mine far below, the yard - unlocks nothing; audit #42)
    const here = inZone(fp) || (!world.openSky(bot, fp) && underZone(fp)) || null
    const zonesOk = here && !allowZones.includes(here.label) ? allowZones.concat([here.label]) : allowZones
    const tRun = Date.now(); const pRun = bot.entity.position.clone()
    // (opts.movements: a walk with its own rules - the build site's - still gets every recovery here; build.goSite)
    const r = await runGoal(bot, goal, { timeoutMs: Math.max(2000, deadline - Date.now()), stuckMs, movements: opts.movements ? opts.movements() : movementsFor(bot, { dig, place, allowZones: zonesOk, dryHead, spare: opts.spare || null, keepOut: opts.keepOut || null }), stop: opts.stopOnWay ? shouldStop : null })
    if (r.ok) return r
    if (r.why === 'stopped' && opts.stopOnWay) return r
    // (a plan that failed at once, going nowhere, three times over from here: a verdict, not bad luck - said, not cycled
    //  to the deadline; audit 2026-09-28)
    // (an interruption is the reflex taking the body - a fight, the edge brake - never a verdict on the way: counted here
    //  one fight by a known tree read "noPath" and the tree was forgotten; audit 2026-09-28)
    if (r.why !== 'interrupted' && Date.now() - tRun < 120 && bot.entity.position.distanceTo(pRun) < 0.1) { if (++instant >= 3) return Object.assign({}, r, { ok: false, why: r.why || 'noPath', instant: true }) } else if (r.why !== 'interrupted') instant = 0
    if (r.why === 'died') return r
    if (r.why === 'interrupted') { if (++interrupts > 20) return { ok: false, why: 'interrupted' }; await waitR(); continue } // (the body is busy: wait for the reflex, then go on - "interrupted", never "blocked")
    if (r.why === 'timeout') return r
    fails++
    // a stall next to a door is a door the planner would not open: cross it by hand
    // (a crossing is progress ONCE: the same door crossed the same way again in one walk is the stall beyond it, not the door
    //  - "crossing done" every 12s for a minute at a castle door over a pit, the walk's fails reset each time, 2026-10-02)
    // (only a door ON the way: the planner's next steps go through it. Any door within three of a stall was crossed or walked
    //  to - "couldn't reach the step in front of the door" 11 times an evening, 10-25s each inside a 30s site walk, at doors
    //  the path never used; 2026-10-02 analysis)
    // (and a stall IN the doorway - the door's node already passed - or at the safehouse's own door, inside to out: audit)
    const onRoute = (() => { try { const isDoor = b => !!b && /_door$/.test(b.name) && !/iron_door/.test(b.name); const ps = (require('./reflex').plannedPath() || []).slice(0, 6); if (ps.some(n => isDoor(world.at(bot, Math.floor(n.x), Math.floor(n.y), Math.floor(n.z))))) return true; const f = bot.entity.position.floored(); for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [0, 1]) if (isDoor(world.at(bot, f.x + dx, f.y + dy, f.z + dz))) return true; return !!(goal && goal.x != null && insideHut(f) !== insideHut({ x: goal.x, y: goal.y, z: goal.z })) } catch { return true } })()
    // (what the body and the planner had at the stall: why it stands a cell short of a shut door with the way free, no key pressed, is not known, 2026-12-25 - finish()'s own account, unsaid when the crossing helped)
    if (onRoute && r.snap) log('move', `${label}: stalled by a door at ${fmt(bot.entity.position)} {${r.snap}}`)
    if (goalDistance(bot, goal) < nearest - 1) { nearest = goalDistance(bot, goal); crossed.clear() } // (headway: a door honestly crossed again is a door again)
    if (onRoute && await crossDoor(bot, goal, { first: doorOnWay(bot), spent: k => (crossed.get(k) || 0) >= 2 }).catch(e => { log('move', `door crossing threw: ${e.message}`); return false })) {
      const n = (crossed.get(lastCross) || 0) + 1; crossed.set(lastCross, n)
      if (n === 1) { fails = 0; continue }
      if (n === 2) log('move', `${label}: through the door ${lastCross.split('>')[0]} the same way again - the stall is past it, not at it`)
    }
    // (a wide noPath - the goal is out of reach, not we shut in - is the same search from the same place again: the walk
    //  ends here once the door crossing had its chance; audit)
    if (r.why === 'noPath' && r.visited != null && r.visited > ENCLOSED_NODES) return r
    if (fails >= 3) {
      // (what the body was holding when it gave up - the goal, the planner, the keys, the reflex: sealed in the hollow, every
      //  walk "stuck x3" for five minutes and one pause/resume later the same walk went straight out; something was stale,
      //  and the lines said nothing of it, 2026-09-28)
      let why2 = ''
      try {
        const g = bot.pathfinder.goal; const cs = bot.controlState || {}
        const keys = Object.keys(cs).filter(k => cs[k]).join('+') || 'none'
        const rf = require('./reflex').info()
        // (and the step the planner meant next, with what stands at it - feet, head, floor: stuck walks at the castle's walls
        //  said nothing of what the body could not do, 2026-09-29)
        const rx = require('./reflex'); const n = rx.plannedNode && rx.plannedNode()
        const at = n ? ['feet', 'head', 'floor'].map((w, i) => { const b = world.at(bot, Math.floor(n.x), Math.floor(n.y) + [0, 1, -1][i], Math.floor(n.z)); return w + ' ' + (b ? b.name : '?') }).join(', ') : ''
        why2 = ` [goal ${g ? g.constructor.name + (g.x != null ? ' ' + g.x + ',' + g.y + ',' + g.z : '') : 'none'}, moving ${bot.pathfinder.isMoving()}, keys ${keys}, reflex ${rf ? rf.kind + ' ' + rf.forSec + 's' : 'none'}, onGround ${bot.entity.onGround}, sneak ${!!(bot.controlState && bot.controlState.sneak)};${rx.plannedStep ? rx.plannedStep() : ''}${at ? ' (' + at + ')' : ''}]`
      } catch {}
      log('move', `${label}: gave up (${r.why} x${fails}) at ${fmt(bot.entity.position)}${why2}${r.snap ? ' {' + r.snap + '}' : ''}`)
      return r
    }
    await jiggle(bot)
  }
  return { ok: false, why: 'timeout' }
}

// THE rule for a failed walk: a verdict on the way (forget the place, mark it unreachable) - or only busy? An interruption
// is the reflex taking the body, a stop is the caller's, a death is a death: none of them says anything about the place.
// One fight near a known tree erased it from memory (audit 2026-09-28); every store that forgets on a failed walk asks here.
function isVerdict (r) { return !!r && !r.ok && !/interrupt|stopped|died|shut in/.test(r.why || '') } // (shut in: the place's verdict, handed to the escape - never the goal's)
function fmt (p) { return p ? `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}` : '?' }

// STUCK IN ONE PLACE: every walk giving up from the same cell, task after task. A hole under the farm, flowing water at
// the feet and the soil for a ceiling, held the bot for forty minutes - no walk could plan the way out and each gave
// up and the next task tried again (2026-09-25). The second give-up in five minutes from the same cell: climb straight
// out, the way a player does - dig what is over the head (never a finished build block: act.dig guards those) and
// tower up on whatever filler the pack holds, until there is open sky over us.
// (give-ups by PLACE, not by cell: a trapped bot steps aside a block after each, and keyed by its exact cell the count
//  spread over three cells and never reached two - nor did a step aside ever mean out: it wiped the count, give up,
//  step aside, give up, eleven times in a one-high crawlspace, 2026-09-29. Counted within 2 blocks over 5 minutes;
//  cleared only by a real way out - through our wall, or climbed out)
const giveUps = [] // [{ x, y, z, t }]
const GIVEUP_NEAR = 2
function giveUpsNear (p, now = Date.now()) { return giveUps.filter(g => now - g.t < 5 * 60000 && Math.abs(g.x - p.x) <= GIVEUP_NEAR && Math.abs(g.y - p.y) <= GIVEUP_NEAR && Math.abs(g.z - p.z) <= GIVEUP_NEAR).length }
// A TRAP REMEMBERED: where an escape had to break out or climb out, the give-ups round it are a pocket - a day's hazard,
// dear to walk through and never a leg's point (a player stuck in a crawlspace walks round it next time; audit)
// (its life is the game's day - day.js, as every day rule: the rest of today and tomorrow; audit)
const refusedDoors = new Map() // door cell key -> { door, side }: crossDoor's refusals - a cost to the walk while the side still fails
// (still failing = the walk model has no step from the door cell onto that side's column - re-read each plan, not a timer:
//  the room's floor laid, the cost goes with the next plan; audit)
function doorStillRefused (bot, e) {
  const wm = require('./build').walkModel(bot)
  if (wm.next(e.door).some(q => q.x === e.side.x && q.z === e.side.z)) return false
  for (const dy of [0, 1, -1]) if (world.standable(bot, e.side.x, e.door.y + dy, e.side.z)) return false
  return true
}
const trapLive = (bot, t) => { try { return require('./day').dayNo(bot) - t.day <= 1 } catch { return false } }
let legSaid = null
// (the cells an escape opened in our own wall, this escape: a walk out through them proves nothing of the trap - the
//  builder closes them on its next pass and the pocket catches the bot again; 2026-09-30 audit)
// a dig on the way out of the ground: what it takes of the hill goes to the craters' word (craters.readCuts), not a pillar of mine nor a cell the builder puts back
async function cutThrough (bot, b, opts) {
  const mine = opts.own || require('./litter').has(b.position); const ok = await require('./act').dig(bot, { x: b.position.x, y: b.position.y, z: b.position.z }, opts)
  if (ok && !mine) require('./craters').cut(b)
  return ok
}
let escOpened = []
// (finished cells taken getting out of one spot - f0 within 3: at most two pairs till a walk leaves it (clearGiveUps), unless
//  survival needs it - a count, not a timer: a loop that gets past the "still inside" rule below breaks two, never seven;
//  the trap's day for its life; audit 2026-11-15)
let finBroken = []
const finBrokenNear = (bot, p) => finBroken.filter(q => trapLive(bot, q) && Math.abs(q.x - p.x) <= 3 && Math.abs(q.y - p.y) <= 3 && Math.abs(q.z - p.z) <= 3).length
const noteFinBroken = (bot, p) => { try { finBroken = finBroken.filter(q => trapLive(bot, q)).slice(-50); finBroken.push({ x: p.x, y: p.y, z: p.z, day: require('./day').dayNo(bot) }) } catch {} }
// the cells an escape opened that the builder has not put back yet: this escape's, and those kept with a live trap (noteTrap)
function escOpenedCells (bot) {
  const out = escOpened.slice()
  for (const t of (require('./memory').get().trapCells || [])) if (t.opened && t.day != null && trapLive(bot, t)) out.push(...t.opened)
  return out
}
// THE CELL THE BODY STANDS IN, read only on the ground: in the air, the cell it comes down to (the first floor under it within
//  four) - a floored read mid-jump is a block over the stand (the escape's walls opened a block too high, 2026-10-07)
function restCell (bot) {
  if (bot.entity.onGround) return world.standCell(bot)
  const f = bot.entity.position.floored()
  for (let y = f.y; y > f.y - 4; y--) { const u = world.at(bot, f.x, y - 1, f.z); if (u && !world.isAirish(u) && !world.isWaterBlock(u)) return { x: f.x, y, z: f.z } }
  return { x: f.x, y: f.y, z: f.z }
}
// (where and when the escape noted a trap - its own "got out" claims, 5 minutes: pocketDrop's proof)
let trapNotes = []
const noteEscape = p => { trapNotes = trapNotes.filter(q => Date.now() - q.t < 300000).slice(-20); trapNotes.push({ x: p.x, y: p.y, z: p.z, t: Date.now() }) }
function noteTrap (bot, p) {
  noteEscape(p)
  const opened = escOpened.slice(); escOpened = []
  const cells = giveUps.filter(g => Math.abs(g.x - p.x) <= GIVEUP_NEAR && Math.abs(g.y - p.y) <= GIVEUP_NEAR && Math.abs(g.z - p.z) <= GIVEUP_NEAR).map(g => ({ x: g.x, y: g.y, z: g.z }))
  cells.push({ x: p.x, y: p.y, z: p.z })
  const day = require('./day').dayNo(bot); const batch = Date.now() // (the trap's cells together: forgotten together)
  require('./memory').update(m => { const l = (m.trapCells || []).filter(t => t.day != null && trapLive(bot, t)); for (const c of cells) if (!l.some(t => t.x === c.x && t.y === c.y && t.z === c.z)) l.push(Object.assign(c, { day, batch }, opened.length ? { opened } : {})); m.trapCells = l.slice(-200) })
  log('move', `a trap remembered at ${fmt(p)} (${cells.length} cells) - walked round for a day`)
}
function clearGiveUps (p) {
  finBroken = finBroken.filter(q => !(Math.abs(q.x - p.x) <= 3 && Math.abs(q.y - p.y) <= 3 && Math.abs(q.z - p.z) <= 3)) // (out of it: the count starts again)
  for (let i = giveUps.length - 1; i >= 0; i--) { const g = giveUps[i]; if (Math.abs(g.x - p.x) <= GIVEUP_NEAR && Math.abs(g.y - p.y) <= GIVEUP_NEAR && Math.abs(g.z - p.z) <= GIVEUP_NEAR) giveUps.splice(i, 1) }
  // (the place's instant fails with them: out of it, it is no stuck place)
  for (let i = instantFails.length - 1; i >= 0; i--) { const g = instantFails[i]; if (Math.abs(g.x - p.x) <= GIVEUP_NEAR && Math.abs(g.y - p.y) <= GIVEUP_NEAR && Math.abs(g.z - p.z) <= GIVEUP_NEAR) instantFails.splice(i, 1) }
}
async function stepUpSide (bot) {
  const act = require('./act')
  const f = bot.entity.position.floored()
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = f.x + dx; const z = f.z + dz
    const step = world.at(bot, x, f.y, z)
    if (!step || !world.isSolid(step)) continue
    const c1 = world.at(bot, x, f.y + 1, z); const c2 = world.at(bot, x, f.y + 2, z)
    if (!c1 || !c2) continue
    let ok = true
    for (const c of [c2, c1]) {
      if (world.isAirish(c)) continue
      if (world.isWaterBlock(c) || world.isLavaBlock(c) || !world.NATURAL_RE.test(c.name)) { ok = false; break }
      if (!await cutThrough(bot, c, { allowZones: ['farm', 'base', 'orchard'], timeoutMs: 8000, noWalk: true })) { ok = false; break }
    }
    if (!ok) continue
    const t0 = Date.now()
    while (Date.now() - t0 < 2500 && Math.floor(bot.entity.position.y) <= f.y) {
      await bot.look(Math.atan2(-(x + 0.5 - bot.entity.position.x), -(z + 0.5 - bot.entity.position.z)), 0, true).catch(() => {})
      bot.setControlState('forward', true); bot.setControlState('jump', true)
      await sleep(100)
    }
    bot.setControlState('forward', false); bot.setControlState('jump', false)
    if (Math.floor(bot.entity.position.y) > f.y) return true
  }
  return false
}
function underBuildFloor (bot) { return underFloorAt(bot.entity.position.floored()) } // (the hollow: underFloorAt)
function stuckHereAgain (bot) {
  const p = bot.entity.position.floored(); const now = Date.now()
  for (let i = giveUps.length - 1; i >= 0; i--) if (now - giveUps[i].t >= 5 * 60000) giveUps.splice(i, 1)
  giveUps.push({ x: p.x, y: p.y, z: p.z, t: now })
  return giveUpsNear(p, now) >= 2
}
let escaping = false // (its own walks give up too: never re-entered)
// INSTANT FAILS BY PLACE: { x, y, z, t, goal } - a walk that failed at once from here, and where it was going
const instantFails = []
const INSTANT_MS = 3 * 60000
function goalKey (g) { const p = g && (g.x != null ? g : g.pos || null); return g ? `${g.constructor && g.constructor.name}:${p ? Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z) : '?'}` : '?' }
function instantGoalsNear (p, now = Date.now()) { return new Set(instantFails.filter(f => now - f.t < INSTANT_MS && Math.abs(f.x - p.x) <= GIVEUP_NEAR && Math.abs(f.y - p.y) <= GIVEUP_NEAR && Math.abs(f.z - p.z) <= GIVEUP_NEAR).map(f => f.goal)).size }
// (noted; returns the distinct goals failing at once from here when that is two or more - a stuck place - else 0)
function noteInstant (bot, goal) {
  const p = bot.entity.position.floored(); const now = Date.now()
  instantFails.push({ x: p.x, y: p.y, z: p.z, t: now, goal: goalKey(goal) })
  while (instantFails.length > 64 || (instantFails.length && now - instantFails[0].t > INSTANT_MS)) instantFails.shift()
  const n = instantGoalsNear(p, now)
  return n >= 2 ? n : 0
}
// Is `p` (default: where the body stands) a place every walk fails from at once? THE rule base's chest marks ask: a
// chest is no verdict from a stuck place (all twelve chests "skipping it for a while" from a scaffold top, 2026-10-06)
function stuckPlace (bot, p = null) { const q = p || (bot && bot.entity ? bot.entity.position.floored() : null); return !!q && instantGoalsNear(q) >= 2 }
let openSaid = null // (the "not enclosed" line, once a spot)
// opts.proven: why the place is proven without the three give-ups - the walk search's own verdict (shut in, or perched on our
// pillar) and a walk from here that failed (build.goSite); said in the log as it is
async function escapeUp (bot, opts = {}) {
  if (escaping) return false
  escaping = true
  try { return await escapeUpInner(bot, opts) } finally { escaping = false }
}
// SURVIVAL NEEDS IT: hurt, the night, a threat about. The climb-out's tower into the castle's own walking space waits on it,
// and the shut-in hand-off asks the escape again when it turns (build.goSite). NOT the finished-cell rule any more: a body
// PROVEN shut in by finished cells breaks out through the cheapest one at once, as a player does, and the builder puts it
// back. It waited two minutes by day first (a timer from an audit, 2026-10-07 - never the operator's): 46 waits on
// 2026-11-14 alone, each two minutes of failed walks for a block put back in seconds; DESIGN-PRINCIPLES 6, conditions never
// blanket timers
function escapeUrgent (bot) { const rf = require('./reflex'); return bot.health <= rf.hurtLine() || world.phase(bot) !== 'day' || rf.hostiles(16).some(h => h.e.name !== 'bat') }
async function escapeUpInner (bot, { proven: provenBy = false } = {}) {
  const act = require('./act'); const gather = require('./gather')
  const f0 = bot.entity.position.floored()
  // CAN THE BODY MOVE AT ALL - no escape acts on a frozen body: not simulated (no physics ticks) or pinned by the server (it
  // answers every move with a teleport back) is the body layer's (body.js re-arms, main.js relogs), never a wall to break or
  // a climb - 11 minutes of breaking out and climbing on a body the server held still, 2026-10-07 14:45
  { const bd = require('../body'); if (!bd.simulating() || bd.pinned()) { log('move', `stuck at ${fmt(f0)}: the body cannot move (${!bd.simulating() ? 'not simulated' : 'pinned by the server'}) - no escape on a frozen body; the body layer resyncs`); return false } }
  // ON A PILLAR OF OUR OWN IN THE OPEN - every side a drop: down through it, the way it went up. The climb only rises: a
  // walk's escape towered 10 in the open by the castle's west wall, the bot stood on the top with a drop all round, every
  // walk gave up and each "climb out" climbed nothing ("from y129 to y129"), 2026-09-30. Our blocks by the ledger only
  // (or, round the build, the site's own snapshot diff: a walk's tower on the castle's rim is neither litter's (the rim is
  //  the build's) nor a step's pillar - stood on it, y124 over a 6-drop all round, hutNight/bunker gave up for 10 minutes
  //  at night, 2026-10-03)
  {
    const litter = require('./litter')
    // (or a LONE block of plain ground or filler with a drop on every side and nothing protected: the lower half of our own
    //  pillar dug away by the tidy left its top block off the ledger - the descent stopped one above it, 'no way to jiggle that is
    //  not over a drop' 52 times at dusk, 2026-10-04. The fall check below still holds the dig to a safe drop)
    // (never a cell of the build job, finished or not - an unfinished castle cell holding dirt read as a lone block; audit)
    const jobCell = u => { try { const j = require('./build').getJob(); return !!(j && j.index.has(`${u.x},${u.y},${u.z}`)) } catch { return true } }
    const lone = u => { const b = world.at(bot, u.x, u.y, u.z); return !!b && /^(dirt|grass_block|coarse_dirt|cobblestone|stone|cobbled_deepslate|andesite|diorite|granite|netherrack)$/.test(b.name) && !isProtected(b, 'dig') && !jobCell(u) }
    // (a lone block is ours only standing alone - a drop past SAFE_DROP on every side of it: never the ground under a
    //  stranded body, which would dig a shaft)
    const alone = u => [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => world.dropAt(bot, u.x + dx + 0.5, u.y + 1, u.z + dz + 0.5) > world.SAFE_DROP)
    // (build.ourScaffold too: this step's own pillar standing in a cell of the build is no stray and no litter, and the builder now sends the body here from it; audit)
    const mine = u => litter.has(u) || require('./build').strayAt(bot, u) || require('./build').ourScaffold(bot, u) || (lone(u) && alone(u))
    // STRANDED ON BLOCKS OF OURS: every block the body stands on (gather.standingOn - the hitbox's, not only the cell under its
    // centre) is ours, and no way to step that is not over a drop (safeJiggles - the jiggle's own rule). Read off the centre
    // cell with a drop on all four sides, an L of three of our dirt blocks at y115 in a crown was no pillar: every side of
    // the centre was not a drop, the hitbox rested on the neighbour, and the bot stood there 7 minutes - "no way to jiggle",
    // "open above; no climb" - till the operator dug it down, 2026-10-06
    const onTop = () => { if (!bot.entity.onGround) return null; const s = gather.standingOn(bot); return s.length && s.every(mine) && !safeJiggles(bot, { step: true }).length ? s : null }
    // (no sky test: a canopy's leaves read as a roof, and the descent stopped after one block each escape; audit)
    // (the ground flag settles first: mineflayer reads onGround false a tick at a time while standing - "came down our pillar:
    //  from X to X" three times, 2026-10-03)
    await gather.landed(bot, 600)
    // OUR OWN GATE, TRAPDOOR OR DOOR SHUT IN THE BODY'S CELLS - opened, never dug, before any climb or wall: a closed gate of the
    // build at head height beside the body held it on the castle's rim 3 minutes, the climb refused the campfire over it, and
    // the operator dug the gate, 2026-10-07 13:22. Opened, the gate is no wall (a gate's open state is no part of done; the
    // finish sets it as drawn - build.setGates). The cells the hitbox overlaps, at the feet and the head
    {
      const j0 = (() => { try { return require('./build').getJob() } catch { return null } })()
      const p = bot.entity.position; const sc = world.standCell(bot); const seen = new Set(); let opened = 0
      // (never what the body STANDS on: a shut bottom trapdoor of a neighbour cell holding the feet on the rim reads in the feet
      //  layer when the centre cell has no floor - opened, a fall of 12; audit. gather.standingOn, and any closed trapdoor at
      //  the feet whose top is at or under them)
      const under = new Set(gather.standingOn(bot).map(c => c.x + ',' + c.y + ',' + c.z))
      const holdsFeet = (b, q) => under.has(q.x + ',' + q.y + ',' + q.z) || (/_trapdoor$/.test(b.name) && q.y + world.floorTop(b) <= p.y + 0.01)
      for (const x of [Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]) for (const z of [Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)]) for (const dy of [0, 1]) {
        const q = { x, y: sc.y + dy, z }; const k = q.x + ',' + q.y + ',' + q.z; if (seen.has(k)) continue; seen.add(k)
        const b = world.at(bot, q.x, q.y, q.z)
        if (!b || !/_fence_gate$|_trapdoor$|_door$/.test(b.name) || /^iron_/.test(b.name) || inForeign(q)) continue
        if (!(j0 && j0.index && j0.index.has(k))) continue // (ours: a cell of the build)
        let open = null; try { open = String(b.getProperties().open) } catch {}
        if (open !== 'false' || holdsFeet(b, q)) continue
        const ok = await act.useOn(bot, q, null, { accept: b2 => { try { return String(b2.getProperties().open) === 'true' } catch { return false } }, noWalk: true, allowZones: ['build', 'base'] }).catch(() => false)
        log('move', `stuck at ${fmt(f0)}: our shut ${b.name} at ${fmt(q)} is in my own cells - ${ok ? 'opened it' : 'it would not open'}`)
        if (ok) opened++
      }
      // (THE SHAFT'S HATCH UNDER THE FEET - a trapdoor of the build over its ladder (build's c.hatch), shut, a ladder under it
      //  now: opened, the body goes down the ladder - the ladder holds it, no fall. Shut in over it at y125, the door onto the
      //  shaft and the hatch the only way down, "the only way out is through a FINISHED cell", 2026-11-14 23:32)
      if (!opened) {
        const u = { x: sc.x, y: sc.y - 1, z: sc.z }; const cu = j0 && j0.index && j0.index.get(u.x + ',' + u.y + ',' + u.z)
        const ub = world.at(bot, u.x, u.y, u.z); const lb = world.at(bot, u.x, u.y - 1, u.z)
        if (cu && cu.hatch && ub && ub.name === cu.name && !world.isOpenTrapdoor(ub) && lb && lb.name === 'ladder' && !inForeign(u)) {
          const ok = await act.useOn(bot, u, null, { accept: b2 => world.isOpenTrapdoor(b2), noWalk: true, allowZones: ['build', 'base'] }).catch(() => false)
          log('move', `stuck at ${fmt(f0)}: the shaft's hatch under me at ${fmt(u)} is shut - ${ok ? 'opened it, down the ladder' : 'it would not open'}`)
          if (ok) opened++
        }
      }
      if (opened) { clearGiveUps(f0); return true }
    }
    if (onTop()) {
      log('move', `stuck on blocks of ours at ${fmt(f0)} with no step that is not over a drop - digging down through them`)
      // (THE descent - gather.climbDownPillar: the block the body stands on while it is ours, each drop to the next solid
      //  within SAFE_DROP, never onto lava or into water; force: a seeded block here too - the body stands on it because a
      //  climb put it there, survival outranks inferred ownership, the grief plan's escape net; audit)
      const n = await gather.climbDownPillar(bot, mine, { allowZones: ['*'], force: true, max: 24, onDug: require('./build').wayLaidGone })
      // (nothing came down: said, and on to the ladder's other ways - never a 'came down' in place, 2026-10-03)
      if (!n) log('move', `our blocks at ${fmt(f0)} would not come down: ${gather.downWhy() || 'no reason given'}`)
      else {
        clearGiveUps(f0)
        await gather.landed(bot) // (said after landing)
        log('move', `came down our blocks: from ${fmt(f0)} to ${fmt(bot.entity.position)} (${n} dug)`)
        return true
      }
    }
  }
  // ENCLOSED BY THE BUILD - PROVEN, not guessed: no walk out of here even with every door taken as a
  // way through (build.wayOut). The climb-out takes our own blocks only in the hollow under the floor, a tower may not rise
  // in a build cell, and a room the builder closed round the bot left it walking for ever - at dusk, and the night walk
  // that followed killed it (2026-09-28 19:20). A player breaks out through the wall and puts the block back: a door's
  // lower half first (it comes back whole), else two wall cells that hold nothing up, toward open ground (audit)
  // (SEALED - the walk model agrees there is no way out of here (searchOut none, inside the footprint) and the walks proved
  //  it: survival's case for the climb's tower, as a hurt, a night or a threat is (escapeUrgent). The finished-pair cap is
  //  not lifted by it - the walls are tried before the climb, and a third pair digs out finished work where the tower puts
  //  one filler block into a cell still unbuilt; audit. "Stuck past the wait" was this, a timer, gone with the wait in
  //  batch 15: sealed by day in a pocket of the castle's roof, nothing unlocked the climb till night, 2026-11-15 03:31)
  let sealed = false
  {
    const build = require('./build'); const j = build.getJob()
    const inFoot = j && f0.x >= j.box.x1 && f0.x <= j.box.x2 && f0.z >= j.box.z1 && f0.z <= j.box.z2
    // (below the floor too: a hollow the foundation rim closed all round has no way out for the walk to the exit or the
    //  climb to find - the rim is opened like any wall, toward safe ground past it; audit 2026-09-29)
    // (or PROVEN by the walks themselves: three give-ups on this one spot in five minutes. The search reads a way out the
    //  walk cannot take - a one-high gap between two built layers, cells of the layer between out of stock: the bot walked
    //  into it at the one open column and 'gave up (stuck x3)' eleven times, the search still finding "a way", 2026-09-29.
    //  The physics decides; audit)
    const proven = provenBy || giveUpsNear(bot.entity.position.floored()) >= 3
    const searchOut = inFoot && build.wayOut(bot, { x: NaN, y: NaN, z: NaN }, null, false)
    const searchExit = searchOut ? build.wayOutPoint(bot) : null // (read now: later walks and searches move it)
    sealed = !!(inFoot && !searchOut) // (the model's word alone, as the walls and the climb take it: the escape runs only after a walk failed; audit F28-4 - after a restart the give-ups were gone and the tower's filler, the mildest act, was the one held back, 2026-11-15 03:49)
    // (the proof over-ruled the search: what it thought the way was - the search is fixed there, the proof stays; audit)
    if (inFoot && proven && searchOut) { const ex = build.wayOutPoint(bot); log('move', `${provenBy ? provenBy + ',' : 'stuck three times here'} though the way-out search finds an exit at ${ex ? fmt(ex) : '?'} - ${provenBy ? 'a tower\'s sky column, no walk' : 'the walks prove it wrong'}: breaking out`) }
    if (inFoot && (proven || !searchOut)) {
      // (the cells round THE PLANNER'S START - world.standCell - never the floored feet: on a lantern the feet are inside the
      //  lantern's cell and the body's head reaches the cell two over it; read from the floored feet, the room was the 69
      //  cells of the floor below, its wall "beside me" a cell the body could not step to - every walk noPath, "couldn't reach
      //  the wall", "no wall beside me", 20 minutes on a lantern, 2026-10-07)
      // (and the body LANDED first: read mid-jump - the planner's jump into a side it cannot take, again and again - the floored
      //  feet are a block over the stand; the same spot read y126 and y127 by turns, and the pair opened at 127/128 was a step
      //  from nowhere the body stood, 2026-10-07 18:50. Still in the air after the wait: the cell it comes down to)
      await gather.landed(bot, 1000)
      const me = restCell(bot)
      // A LEDGE THE ESCAPE HAS ALREADY "LEFT" TWICE: its steps end "a way out" - the search's word, which the walks have
      // proven wrong - on a handful of cells with drops round them, where no wall opened leads anywhere: the slab row between
      // the grill's campfire rows, 2026-11-14 20:50 - four escapes in a minute, each a step along the row and "a way out",
      // each followed by the same walks failing (and, then, by the fire). Twice noted here in five minutes and here again:
      // the few cells the body can walk (the walk model's) are a perch - the way a player gets down from one, the controlled
      // drop, from whichever of them has a safe one. None: the walls, as before
      // (a perch SEARCHED AND FOUND WITHOUT A DROP is not searched again for ten minutes - the notes stay two or more for
      //  five, the ladder's own add to them, and every pass would walk its cells again, six legs of 6s, before the walls: a
      //  small closed room is a "perch" too and has no fall at all. And a stand that burns is no cell of it; audit)
      const k0 = q => q.x + ',' + q.y + ',' + q.z
      if (!(perchNone.get(k0(me)) > Date.now() - DROP_EVERY_MS) && trapNotes.filter(q => Date.now() - q.t < 300000 && Math.abs(q.x - me.x) <= 3 && Math.abs(q.y - me.y) <= 2 && Math.abs(q.z - me.z) <= 3).length >= 2) {
        const W0 = build.walkModel(bot)
        const perch = [{ x: me.x, y: me.y, z: me.z }]; const seen0 = new Set([k0(me)])
        for (let i = 0; i < perch.length && perch.length <= PERCH_MAX; i++) for (const n of W0.next(perch[i])) { if (seen0.has(k0(n)) || !world.standable(bot, n.x, n.y, n.z) || world.burnsAt(bot, n.x, n.y, n.z)) continue; seen0.add(k0(n)); perch.push({ x: n.x, y: n.y, z: n.z }) }
        if (perch.length <= PERCH_MAX) {
          log('move', `stuck at ${fmt(f0)} again after two escapes that led nowhere - a perch of ${perch.length} cell${perch.length > 1 ? 's' : ''}: looking for a way down from it`)
          if (await controlledDrop(bot, perch)) { clearGiveUps(f0); return true }
          // (no drop - and the search walked the body along the perch: everything below reads `me` and f0, the cell from
          //  before it. Back to that cell first; not back: this pass ends, and the next one reads where the body is; audit)
          await gather.landed(bot, 600)
          if (k0(restCell(bot)) !== k0(me)) {
            await goTo(bot, new goals.GoalBlock(me.x, me.y, me.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'back along the perch' }).catch(() => null)
            await gather.landed(bot, 600)
            const now = restCell(bot)
            if (k0(now) !== k0(me)) { log('move', `no way down from the perch, and not back at ${fmt(me)} (at ${fmt(now)}) - the walls from there, next pass`); return false }
          }
        }
      }
      // (a door beside the bot is "a way" to wayOut, but crossDoor goes through a door only along its facing, from a step in
      //  front or behind: from its side - a one-cell pocket next to a double door - it never got through, and the log said
      //  "no way out" beside a door, 2026-09-29; audit)
      const doorBeside = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const b = world.at(bot, me.x + dx, me.y, me.z + dz); return !!b && /_door$/.test(b.name) })
      log('move', `enclosed by the build at ${fmt(f0)} - ${doorBeside ? 'the door beside me did not let me through' : 'no way out'}; opening our own wall beside me, the builder puts it back`)
      const cellAt = (x, y, z) => j.index.get(`${x},${y},${z}`)
      const holdsUp = (x, y, z) => j.cells.some(q => q.sup && q.sup.x === x && q.sup.y === y && q.sup.z === z && build.cellDone(bot, q) === true)
      const air = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isAirish(b) }
      // (a cell of the pair: air already, or a cell of our build that holds nothing up)
      // (or, under the floor, the earth round the pocket: the slope's dirt and stone the ordinary dig takes anyway - a
      //  player digs out of a hole through the ground, not only through the build; never with sand or gravel over it,
      //  which falls into the tunnel; audit 2026-09-29)
      const earth = (x, y, z, b) => !cellAt(x, y, z) && !act.digRefusal(bot, b, { allowZones: ['build', 'built', 'base'] }) && !/sand$|gravel|concrete_powder/.test((world.at(bot, x, y + 1, z) || {}).name || '')
      const ours = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && (world.isAirish(b) || (!!cellAt(x, y, z) && !holdsUp(x, y, z) && !world.isLavaBlock(b) && !world.isWaterBlock(b)) || earth(x, y, z, b)) }
      // (safe ground past the wall: room for the body and a drop a fall does not hurt - the castle's outer walls stand over
      //  a 6-9 block drop, and air past them is a lip, not a way out; audit)
      // (nor a stand that burns - world.burnsAt: the "side" opened from the grill's slab row was the air over a lit campfire,
      //  nothing to dig, and the step "out through our wall" a walk onto the fire - five times in two minutes, 2026-11-14)
      // (read where the body comes down: the drop's landing, not the cell stepped into - audit H1)
      const safe = (x, y, z) => { if (!air(x, y, z) || !air(x, y + 1, z)) return false; const d = world.dropAt(bot, x, y, z); return d <= world.SAFE_DROP && !world.burnsAt(bot, x, y - d, z) }
      // A PAIR IS OPENED ONLY FOR A STEP THE WALK CAN TAKE: the walk model with the pair (and what this escape opened already)
      //  read as air has the step from c into it - and on from it to past the wall, when asked. Two finished cells broken east
      //  of the body at 18:50 on 2026-10-07: the column it stood in held two open trapdoors whose panels were on that very side,
      //  and the step up onto the planks there had no head room - the walks stayed noPath. Never a cell the step cannot use
      const stepThrough = (c, dx, dz, onward = false) => {
        const k3 = q => q.x + ',' + q.y + ',' + q.z // (kk is declared further down)
        const w = { x: c.x + dx, y: c.y, z: c.z + dz }; const open = new Set(escOpened.map(k3))
        for (const dy of [0, 1]) if (!air(w.x, w.y + dy, w.z)) open.add(k3({ x: w.x, y: w.y + dy, z: w.z }))
        const W2 = build.walkModelOver(bot, open)
        if (!W2.next(c).some(n => n.x === w.x && n.y === w.y && n.z === w.z)) return false
        return !onward || W2.next(w).some(n => n.x === w.x + dx && n.z === w.z + dz)
      }
      const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => {
        const door = [0, 1].some(dy => { const b = world.at(bot, me.x + dx, me.y + dy, me.z + dz); return b && /_door$/.test(b.name) })
        return { dx, dz, door, ok: ours(me.x + dx, me.y, me.z + dz) && ours(me.x + dx, me.y + 1, me.z + dz) && stepThrough(me, dx, dz), beyond: safe(me.x + 2 * dx, me.y, me.z + 2 * dz) }
      }).filter(sd => sd.ok).sort((a, b) => (b.door - a.door) || (b.beyond - a.beyond))
      // A ROOM, NOT A POCKET: shut in a 140-cell room under the plaza, every side of the body was air - "ours or air" - and
      // the tunnel ran three steps across the open floor, dug nothing, and the walks gave up again, a loop of 6 minutes,
      // 2026-10-04. The room the body can walk, and its nearest WALL - a pair of cells ours to open, safe ground past it that is
      // not the room itself: walked to, then opened as before
      // (walked BY THE WALK MODEL - rooms.walkModel, the planner's steps: its head room, its drop column, its plates. A room of
      //  its own rule - any standable cell a step up or down - took steps the planner refuses, and the escape walked to a wall
      //  it could not reach, 2026-10-07. Door cells stay out of it - the doors are step 1's)
      const kk = q => q.x + ',' + q.y + ',' + q.z
      const W = build.walkModel(bot)
      const room = new Map() // key -> dist
      {
        const q = [{ x: me.x, y: me.y, z: me.z, d: 0 }]; room.set(kk(me), 0)
        while (q.length && room.size < 600) {
          const c = q.shift()
          for (const n of W.next(c)) {
            if (room.has(kk(n)) || Math.abs(n.x - me.x) > 20 || Math.abs(n.z - me.z) > 20 || !world.standable(bot, n.x, n.y, n.z)) continue
            room.set(kk(n), c.d + 1); q.push(Object.assign(n, { d: c.d + 1 }))
          }
        }
      }
      // THE WAY OUT, IN ORDER (operator 2026-10-07): the region's own DOOR, crossed - opened, never dug; then a wall of cells
      // the builder has not finished (unplaced, filler, the wrong block) or plain ground; a FINISHED cell of the build only
      // last, and only when survival needs it - a closet of open trapdoors beside the castle's spruce door was broken out
      // through two finished oak trapdoors the builder had to put back, 2026-10-07 03:30
      const finished = (x, y, z) => { const c = cellAt(x, y, z); const b = world.at(bot, x, y, z); return !!c && !!b && !world.isAirish(b) && build.cellDone(bot, c) === true }
      const pairCost = (x, y, z) => [0, 1].reduce((t, dy) => t + (air(x, y + dy, z) ? 0 : finished(x, y + dy, z) ? 10 : 1), 0)
      // (a finished cell is the LAST way, never a later one: no door nor unfinished wall, one block of our own build is taken
      //  and put back by the builder)
      // (and only when the walk model AGREES there is no way out - searchOut none - or survival needs it. Three give-ups with
      //  the search still finding an exit is the model and the physics disagreeing - a ladder slide, a hatch left shut - a bug
      //  to find, never a reason to tear the castle's shaft walls by day: doors, unfinished walls and the climb still run.
      //  Every finished-cell wait of 2026-11-14/15 was a search-agrees case; audit)
      const finishOk = () => !searchOut || escapeUrgent(bot)
      const holdNote = what => log('move', `enclosed at ${fmt(f0)}: ${what} is a FINISHED cell, and the way-out search still finds an exit at ${searchExit ? fmt(searchExit) : '?'} - the walks and the model disagree (a bug to find): not breaking it by day with no danger`)
      // 1. the doors the room touches, nearest first: walked to, crossed (crossDoor opens a closed one)
      {
        const doors = []
        for (const [key, d] of room) {
          const [cx, cy, cz] = key.split(',').map(Number)
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (![0, 1].some(dy => { const b = world.at(bot, cx + dx, cy + dy, cz + dz); return !!b && /_door$/.test(b.name) && !/iron_door/.test(b.name) })) continue
            const past = { x: cx + 2 * dx, y: cy, z: cz + 2 * dz }
            if (room.has(kk(past)) || !world.standable(bot, past.x, past.y, past.z)) continue // (a door inside the room, or onto nothing)
            doors.push({ c: { x: cx, y: cy, z: cz }, past, d })
          }
        }
        for (const dr of doors.sort((a, b) => a.d - b.d).slice(0, 2)) {
          if (dr.d > 0) await goTo(bot, new goals.GoalBlock(dr.c.x, dr.c.y, dr.c.z), { timeoutMs: 15000, stuckMs: 5000, dig: false, place: false, label: 'to the door out' }).catch(() => null)
          const crossed = await crossDoor(bot, new goals.GoalBlock(dr.past.x, dr.past.y, dr.past.z)).catch(() => false)
          const now = world.standCell(bot)
          if (crossed && !room.has(kk(now))) { log('move', `enclosed at ${fmt(f0)} - out through the door beside ${fmt(dr.c)} to ${fmt(now)}`); clearGiveUps(f0); return true }
        }
        if (doors.length) log('move', `enclosed at ${fmt(f0)}: the room's door${doors.length > 1 ? 's' : ''} did not let me through - a wall next`)
      }
      // 2. the cheapest wall to open: no finished cell first, then nearest, then the fewest blocks
      let exit = null // { c, dx, dz, d, cost }
      for (const [key, d] of room) {
        const [cx, cy, cz] = key.split(',').map(Number)
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const wx = cx + dx; const wz = cz + dz; const bx = cx + 2 * dx; const bz = cz + 2 * dz
          if (room.has(kk({ x: wx, y: cy, z: wz })) || (air(wx, cy, wz) && air(wx, cy + 1, wz))) continue // (not a wall)
          if (!ours(wx, cy, wz) || !ours(wx, cy + 1, wz) || !safe(bx, cy, bz) || room.has(kk({ x: bx, y: cy, z: bz }))) continue
          if (!stepThrough({ x: cx, y: cy, z: cz }, dx, dz, true)) continue // (a wall the walk could not step through once open)
          const cost = pairCost(wx, cy, wz)
          const cand = { c: { x: cx, y: cy, z: cz }, dx, dz, d, cost }
          const better = (a, b) => ((a.cost >= 10) - (b.cost >= 10)) || (a.d - b.d) || (a.cost - b.cost)
          if (!exit || better(cand, exit) < 0) exit = cand
        }
      }
      // (the sides beside the body, the same order)
      for (const sd0 of sides) sd0.cost = pairCost(me.x + sd0.dx, me.y, me.z + sd0.dz)
      sides.sort((a, b) => ((a.cost >= 10) - (b.cost >= 10)) || (a.cost - b.cost))
      const best = exit || sides[0] || null
      // 2b. BEFORE A FINISHED WALL: THE LOW BLOCK UNDER MY FEET. Standing on a block of ours lower than a full one - a lantern,
      //     a bottom slab, a carpet - the feet are inside its cell and the head two over it: the planner starts a cell up, where
      //     every side may be walled at head height while the cells at the block's own level are open. Taken out, the body
      //     settles less than a block onto the floor under it, the way on is the walk's again, and the builder puts the one
      //     block back - a lantern stood on in a 1x1 shaft held the bot 20 minutes till the operator broke it, 2026-10-07.
      //     Only when the drop is under a block (the floor under it is a whole block's top or higher than the block's own), the
      //     block holds nothing up, and the walk model has a step on from there that leaves this room. One block, no wall
      //     opened: before any finished wall - but a FINISHED one by step 3's rule, only when survival needs it or after the wait
      // (asked where the body IS: a door walk in step 1 may have moved it - the block under the old spot is nobody's floor)
      const meNow = world.standCell(bot)
      if ((!best || best.cost >= 10) && kk(meNow) !== kk(me)) log('move', `enclosed at ${fmt(f0)}: moved to ${fmt(meNow)} since - not taking out the block under ${fmt(me)}`)
      if ((!best || best.cost >= 10) && kk(meNow) === kk(me)) {
        const u = { x: me.x, y: me.y - 1, z: me.z } // (the cell the feet are in: the planner's start is the one over it)
        const ub = world.at(bot, u.x, u.y, u.z); const fl = world.at(bot, u.x, u.y - 1, u.z)
        const top = world.floorTop(ub); const top2 = world.floorTop(fl)
        const lowFloor = bot.entity.position.floored().y === u.y && !!ub && !world.isAirish(ub) && top > 0 && top < 1 && world.isSolid(fl) && !world.isOpenTrapdoor(fl) && !world.DANGER_FLOOR_RE.test(fl.name) && top2 <= 1.01 && top < top2
        const onward = lowFloor && ours(u.x, u.y, u.z) && W.next(u).some(n => !(n.x === u.x && n.z === u.z) && !room.has(kk(n)))
        if (lowFloor && !onward) log('move', `enclosed at ${fmt(f0)}: standing on ${ub.name} at ${fmt(u)} - ${ours(u.x, u.y, u.z) ? 'no way on from under it either' : 'not ours to take out'}`)
        const finU = onward && finished(u.x, u.y, u.z)
        const capU = finU && finishOk() && !escapeUrgent(bot) && finBrokenNear(bot, f0) >= 2
        if (finU && !finishOk()) holdNote(`the ${ub.name} under my feet at ${fmt(u)}`)
        else if (capU) log('move', `enclosed at ${fmt(f0)}: two finished pairs of the build taken getting out of here already, no walk out since - not the ${ub.name} under my feet with no danger`)
        else if (finU) log('move', `enclosed at ${fmt(f0)}: the way out is under my feet - our finished ${ub.name} at ${fmt(u)}, the last way: taking it out (the builder puts it back)`)
        if (onward && (!finU || (finishOk() && !capU))) {
          if (finU) noteFinBroken(bot, f0)
          const mine = !!cellAt(u.x, u.y, u.z)
          log('move', `enclosed at ${fmt(f0)}: standing on our own ${ub.name} at ${fmt(u)} (top ${top.toFixed(2)}) walled in at head height - taking it out to settle onto the ${fl.name} under it (the builder puts it back)`)
          escOpened.push(u)
          const dug = await act.dig(bot, u, { own: mine, force: mine, noWalk: true, allowZones: ['build', 'built', 'base'], timeoutMs: 8000 }).catch(() => false)
          await gather.landed(bot, 1000)
          const now = world.standCell(bot)
          if (dug && W.next(now).some(n => !room.has(kk(n)))) {
            await act.collectDrops(bot, { radius: 3, maxMs: 2000 }).catch(() => {})
            log('move', `enclosed: out from under my feet - at ${fmt(now)}, a way on`)
            noteTrap(bot, f0); clearGiveUps(f0)
            return true
          }
          // (dug, or the body moved: every wall, side and start above was read from the old stand - none of it is the body's now.
          //  Out, unfreed: the next escape reads it all afresh from where the body is; audit)
          if (dug || kk(now) !== kk(me)) { log('move', `enclosed: taking out the ${ub.name} at ${fmt(u)} did not free me (at ${fmt(now)}, no step on${dug ? '' : ', not dug: ' + (act.lastDigWhy() || '?')}) - the next escape reads the walls from here`); if (dug) noteTrap(bot, f0); else escOpened = escOpened.filter(q => kk(q) !== kk(u)); return false }
          escOpened = escOpened.filter(q => kk(q) !== kk(u)) // (nothing opened)
          log('move', `enclosed: the ${ub.name} at ${fmt(u)} would not come out (${act.lastDigWhy() || 'not dug'}) - a wall next`)
        }
      }
      // 2c. BEFORE A FINISHED WALL: DOWN THROUGH OUR OWN SCAFFOLD. Every block the body stands on is a stray of ours that holds
      //     nothing of the build up - a temporary way's top in a tower room, a safe floor three under it: two finished cells were
      //     broken beside it, 2026-12-22 22:13. Not onTop's case (above: every way to step is over a drop) - here there are
      //     sides, and they lead nowhere. Down by THE descent (each drop within SAFE_DROP); the next escape reads from there
      //     (only where a finished wall would really be broken - finishOk - and only when it ENDS the shut-in: the way-out search,
      //      with those blocks gone, gets out from the floor under them. Down into a room as shut, the climb puts the tower back
      //      and the next pass takes it down, for ever, each time wiping the count that stops a third finished pair; audit 130)
      if ((!best || best.cost >= 10) && finishOk() && bot.entity.onGround && kk(world.standCell(bot)) === kk(me)) {
        const strayOurs = u => build.ourScaffold(bot, u)
        const on = gather.standingOn(bot)
        const gone = new Set(); let foot = null // (what comes down, and the stand under it)
        if (on.length && on.every(strayOurs)) {
          // (each column under the body, its own the last: through what is ours and the open air under it, no gap past a safe drop)
          for (const c of on.filter(q => q.x !== me.x || q.z !== me.z).concat([{ x: me.x, y: me.y - 1, z: me.z }])) {
            let gap = 0; foot = null
            for (let y = c.y; gap <= world.SAFE_DROP; y--) {
              if (strayOurs({ x: c.x, y, z: c.z })) { gone.add(`${c.x},${y},${c.z}`); gap = 0 } else if (world.isSolid(world.at(bot, c.x, y, c.z)) || !world.at(bot, c.x, y, c.z)) break
              else gap++
              foot = { x: c.x, y, z: c.z }
            }
          }
        }
        if (foot && build.wayOut(bot, { x: NaN, y: NaN, z: NaN }, foot, false, gone)) {
          log('move', `enclosed at ${fmt(f0)}: standing on scaffold of ours at ${on.map(fmt).join(' ')} - down through it before any finished wall`)
          const n = await gather.climbDownPillar(bot, strayOurs, { allowZones: ['build', 'built', 'base'], force: true, max: 24, onDug: build.wayLaidGone }).catch(() => 0)
          await gather.landed(bot)
          if (n) {
            const out = !searchOut && build.wayOut(bot, { x: NaN, y: NaN, z: NaN }, null, false)
            log('move', `enclosed: down ${n} block${n > 1 ? 's' : ''} of our scaffold, from ${fmt(me)} to ${fmt(world.standCell(bot))}${out ? ' - a way out from there' : ' - the next escape reads it from there'}`)
            if (out) clearGiveUps(f0) // (out means out: still inside, the counts stay)
            return out
          }
          log('move', `enclosed: our scaffold at ${fmt(f0)} would not come down (${gather.downWhy() || 'no reason given'}) - a wall next`)
        }
      }
      // 3. a finished cell last: no door, no unfinished wall - out through the cheapest finished one now
      const holdFinished = !!best && best.cost >= 10 && !finishOk()
      if (holdFinished) holdNote(`the only wall to open, at ${fmt({ x: (exit ? exit.c.x : me.x) + best.dx, y: exit ? exit.c.y : me.y, z: (exit ? exit.c.z : me.z) + best.dz })},`)
      else if (best && best.cost >= 10) log('move', `enclosed at ${fmt(f0)}: no door nor unfinished wall - BREAKING A FINISHED CELL of the build to get out (hp ${Math.round(bot.health)}, ${world.phase(bot)}; the builder puts it back)`)
      let sd = holdFinished ? null : sides[0]
      let start = { x: me.x, y: me.y, z: me.z }
      if (exit && !holdFinished) {
        if (exit.d > 0) {
          log('move', `enclosed in a room of ${room.size} cells - its wall at ${fmt({ x: exit.c.x + exit.dx, y: exit.c.y, z: exit.c.z + exit.dz })} opens onto open ground: walking to it`)
          await goTo(bot, new goals.GoalBlock(exit.c.x, exit.c.y, exit.c.z), { timeoutMs: 15000, stuckMs: 5000, dig: false, place: false, label: 'to the wall to open' }).catch(() => null)
        }
        const here = world.standCell(bot)
        if (here.x === exit.c.x && here.y === exit.c.y && here.z === exit.c.z) { sd = { dx: exit.dx, dz: exit.dz }; start = here }
        // (not there: never the air side - the same no-op tunnel and the same loop; the trap and give-up rules decide; audit)
        else { log('move', `enclosed: couldn't reach the wall at ${fmt(exit.c)}`); sd = null }
      }
      if (sd) {
        // (a bounded tunnel along that side: a pair at a time - feet and head - stepping in and asking again after each;
        //  three at most, so a thick wall is got through and nothing longer is ever bored through the build; audit)
        let at = { x: start.x, y: start.y, z: start.z }
        let did = false // (a step taken)
        let dugAny = false // (a cell dug)
        let outFound = false // (the way-out search has a way from where the body got to - NEW evidence only: none at entry (searchOut), one now; in the disagreement case every cell of the room reads one; audit B17-1)
        let finTaken = 0 // (finished pairs opened this pass)
        for (let n = 0; n < 3; n++) {
          const p0 = { x: at.x + sd.dx, y: at.y, z: at.z + sd.dz }
          if (!ours(p0.x, p0.y, p0.z) || !ours(p0.x, p0.y + 1, p0.z)) break
          // (NOTHING LEFT TO OPEN - the pair is air: the way on is a WALK, to whatever height the walk model steps to in that
          //  column - a drop past the wall, as the exit's own test reads it (stepThrough's `onward` takes any height). Asked at
          //  the wall's own height only, the step down past each opened wall was "no step even opened" and the pass ended "out"
          //  with the body still inside: four passes in 30s, seven finished cells of the build opened and not one step out,
          //  2026-11-15 00:30. Never deeper than a safe drop, never onto a fire: safe())
          if (air(p0.x, p0.y, p0.z) && air(p0.x, p0.y + 1, p0.z)) {
            const Wa = build.walkModelOver(bot, new Set(escOpened.map(kk)))
            const on = Wa.next(at).find(q => q.x === p0.x && q.z === p0.z)
            if (!on || !safe(on.x, on.y, on.z)) { log('move', `enclosed: from ${fmt(at)} no step on into the column at ${fmt(p0)}`); break }
            await goTo(bot, new goals.GoalBlock(on.x, on.y, on.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'on past our wall' }).catch(() => null)
            { const at1 = world.standCell(bot); if (kk(at1) !== kk(at)) did = true; at = at1 }
            if (build.wayOut(bot, { x: NaN, y: NaN, z: NaN }, null, false)) { log('move', `enclosed: a way out from ${fmt(at)}`); outFound = !searchOut; break }
            continue
          }
          // (a finished pair further in: the same rule - and with no danger, ONE finished pair a pass: the tunnel's side is
          //  chosen once, and a wrong one would bore three; the next pass proves and searches afresh from the new cell; audit)
          const finP = pairCost(p0.x, p0.y, p0.z) >= 10
          if (finP && !finishOk()) { holdNote(`the next pair at ${fmt(p0)}`); break }
          if (finP && !escapeUrgent(bot) && finBrokenNear(bot, f0) >= 2) { log('move', `enclosed at ${fmt(f0)}: two finished pairs of the build taken getting out of here already, no walk out since - not a third at ${fmt(p0)} with no danger`); break }
          if (finP && finTaken >= 1 && !escapeUrgent(bot)) { log('move', `enclosed: one finished pair opened this pass - asking again from ${fmt(at)} before the next at ${fmt(p0)}`); break }
          if (finP) { finTaken++; noteFinBroken(bot, f0) }
          // (from where the body stands now: the step into the pair once open - else nothing dug)
          if (!stepThrough(at, sd.dx, sd.dz)) { log('move', `enclosed: no step from ${fmt(at)} into ${fmt(p0)} even opened (a panel on that side, no head room) - not opening it`); break }
          for (const dy of [1, 0]) {
            const b = world.at(bot, p0.x, p0.y + dy, p0.z)
            if (b && !world.isAirish(b)) { escOpened.push({ x: p0.x, y: p0.y + dy, z: p0.z }); const mine = !!cellAt(p0.x, p0.y + dy, p0.z); const litter = require('./litter').has({ x: p0.x, y: p0.y + dy, z: p0.z }); log('move', `enclosed: taking ${mine || litter ? 'our own' : 'the'} ${b.name} at ${fmt({ x: p0.x, y: p0.y + dy, z: p0.z })}`); if (await act.dig(bot, { x: p0.x, y: p0.y + dy, z: p0.z }, { own: mine, force: mine, noWalk: true, allowZones: ['build', 'built', 'base'], timeoutMs: 8000 }).catch(() => false)) { dugAny = true; if (!mine && !litter) { try { require('./craters').noteWalk(bot, b) } catch {} } } } // (the hill's ground is no cell the builder puts back: on the craters' list, as a walk's cut is; five blocks east of the castle, 2026-12-25)
          }
          await act.collectDrops(bot, { radius: 4, maxMs: 3000 }).catch(() => {}) // (a door dug comes back whole: the builder re-places it)
          if (!safe(p0.x, p0.y, p0.z)) { log('move', `enclosed: the cell opened at ${fmt(p0)} stands over a drop - not stepping in`); break } // (room, and a drop a fall does not hurt)
          await goTo(bot, new goals.GoalBlock(p0.x, p0.y, p0.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'out through our wall' }).catch(() => null)
          { const at1 = world.standCell(bot); if (kk(at1) !== kk(at)) did = true; at = at1 }
          if (build.wayOut(bot, { x: NaN, y: NaN, z: NaN }, null, false)) { log('move', `enclosed: a way out from ${fmt(at)}`); outFound = !searchOut; break }
        }
        // (A TUNNEL THAT OPENED NOTHING AND WENT NOWHERE IS NO WAY OUT: said "out" all the same, the escape ended there and the
        //  next walk failed into it again - a chimney flue at y122, its one wall a 7-drop past stairs at head height, "no step
        //  even opened" and "a trap remembered" a dozen times in four minutes, the climb up the open flue above never asked,
        //  2026-11-14 23:37-23:41. Nothing done: on to the climb below)
        // (OUT MEANS OUT - the body past the wall: the way-out search has a way from where it got to, or it stands outside the
        //  room it started in and in no cell it opened. A pass that dug and left the body inside said "out" all the same:
        //  noteTrap wiped its opening (escOpened), the next pass read the room without it and broke a NEW wall - four walls
        //  in four passes, 2026-11-15 00:30. Dug and still inside: not out, no trap noted, the opening kept for the next pass)
        const left = outFound || (!room.has(kk(at)) && !escOpened.some(o => kk(o) === kk(at)))
        if (left) { noteTrap(bot, f0); clearGiveUps(f0); return true }
        if (dugAny) { log('move', `enclosed at ${fmt(f0)}: opened ${escOpened.map(fmt).join(' ')} and still inside at ${fmt(at)} - the same opening next pass`); return false }
        // (A STEP ALONG, NOT OUT - the search's "a way out" a cell on and the body still in the room: an escape that led
        //  nowhere all the same, the PERCH's proof (two in five minutes - the controlled drop off it). Out-means-out stopped
        //  these counting as noteTrap's, and the slab row between the chimney campfires - the perch rule's own case - looped
        //  "a way out" / "climbing instead" / "stepped aside" 23 times in four minutes, 2026-11-15 02:00-02:04. A note only:
        //  no trap remembered, the opening kept)
        if (did) noteEscape(f0)
        log('move', `enclosed at ${fmt(f0)}: the wall beside me opens onto nothing I can step to - climbing instead`)
      } else if (!holdFinished)
      log('move', `enclosed by the build at ${fmt(f0)} - no wall beside me to open (supports or no open ground past it)`)
    }
  }
  // on open ground under the sky there is nothing to climb out of: step to a free cell beside us and let the next walk
  // plan from there. Every walk from one spot on the cliff under the cathedral's north edge gave up for 20 minutes;
  // one step down the slope and the same walk went straight through (2026-09-26).
  if (bot.entity.onGround && !world.feetInWater(bot) && world.openSky(bot, { x: f0.x, y: f0.y, z: f0.z })) {
    const cells = []
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, -1, 1, -2]) {
      if (!dx && !dz) continue
      const x = f0.x + dx; const y = f0.y + dy; const z = f0.z + dz
      if (world.standable(bot, x, y, z) && world.dropAt(bot, x, y, z) === 0) cells.push({ x, y, z, d: Math.abs(dx) + Math.abs(dz) + Math.abs(dy) })
    }
    for (const c of cells.sort((a, b) => a.d - b.d).slice(0, 4)) {
      const r = await goTo(bot, new goals.GoalBlock(c.x, c.y, c.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'step aside' })
      if (r.ok) { log('move', `stuck at ${fmt(f0)} - stepped aside to ${fmt(c)}`); return true } // (a step aside is not out: the count stands)
    }
  }
  // (below the build's floor inside its footprint: to the way out first - a column outside, or the open-sky cell a tower
  //  rises from - then the climb. Climbing where it stood, under a floor or in a foundation cell it may not tower in, ended
  //  "no way up" in the closed south-west pocket, 2026-09-29; audit)
  {
    const build = require('./build')
    if (underFloorAt(f0)) { // (the hollow - underFloorAt: the open ground inside the box below the base is no floor's underside)
      const ex = build.wayOutPoint(bot)
      if (ex && (ex.x !== f0.x || ex.z !== f0.z)) {
        log('move', `below the build's floor at ${fmt(f0)} - to the way out at ${fmt(ex)} first`)
        await goTo(bot, new goals.GoalBlock(ex.x, ex.y, ex.z), { timeoutMs: 20000, stuckMs: 6000, dig: false, place: false, label: 'to the way out' }).catch(() => null)
      }
    }
  }
  // (THE CLIMB FROM THE CELL A CLIMB GOES UP FROM: shut over the head - a block over the head room the climb may not clear
  //  (a finished cell of the build) - and a cell of this same walk with the two cells over its feet open, a step or two
  //  away: there first, then the climb. Two unbuilt cells of the castle's roof (a jukebox out of stock, a slab) under its
  //  finished planks were a pocket, one column of it open to the sky; the climb rose from the other, "can't clear
  //  spruce_planks over my head" each pass, the night spent there, 2026-11-15 03:31-03:40. The walk model's own steps
  //  (build.walkModel), a dozen cells at most: a pocket's, never a walk across the site)
  // (THE POCKET: every cell of that walk, when it ends inside the dozen - a step into one of them is no step OUT of it. The
  //  climb's "a cell beside stood in at our level" read the pocket's other cell as out: "stuck but not enclosed - open
  //  above; no climb", 03:31; audit F28-1. Past the dozen no pocket is proven and the step test reads as before)
  // (open = no roof but a tree's: leaves and logs overhead are shade, nothing to climb out of - read as a roof, the climb
  //  towered 16 up through a canopy by the castle's west wall and stranded the bot on its top, 2026-09-30; audit. One
  //  reading for the climb and the column it climbs from; audit F28-2)
  const openAbove = q => { for (let y = q.y + 2; y < q.y + 22; y++) { const b = world.at(bot, q.x, y, q.z); if (b && b.boundingBox === 'block' && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name)) return false } return true }
  let pocket = null
  {
    const fs0 = world.standCell(bot)
    const shut = q => { const b = world.at(bot, q.x, q.y + 2, q.z); return !!b && !world.isAirish(b) && !world.isWaterBlock(b) }
    const open2 = q => world.isAirish(world.at(bot, q.x, q.y + 1, q.z)) && openAbove(q)
    let W = null; try { W = require('./build').walkModel(bot) } catch {}
    const seen = new Set([`${fs0.x},${fs0.y},${fs0.z}`]); const q = [fs0]
    for (let i = 0; W && i < q.length && seen.size < 12; i++) {
      for (const n of W.next(q[i])) { const k = `${n.x},${n.y},${n.z}`; if (seen.has(k)) continue; seen.add(k); q.push(n) }
    }
    if (W && seen.size < 12) pocket = seen
    const to = shut(fs0) ? q.find(n => n !== fs0 && open2(n)) : null
    if (to) {
      log('move', `stuck at ${fmt(f0)}: shut over my head here - the climb from ${fmt(to)}, open over it`)
      await goTo(bot, new goals.GoalBlock(to.x, to.y, to.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'to the open column' }).catch(() => null)
    }
  }
  const inPocket = (x, y, z) => !!pocket && pocket.has(`${x},${y},${z}`)
  log('move', `stuck at ${fmt(f0)} walk after walk - climbing straight out`)
  let climbedAny = false
  for (let i = 0; i < 16; i++) {
    const f = bot.entity.position.floored()
    // (open sky is out - but not in a pit INSIDE the build's footprint below its floor: the unbuilt corner of the castle, a
    //  6-deep hole walled round by the walls above it, read "climbed out" without a block climbed, and every walk from its
    //  bottom failed, 2026-09-29. There, up to the floor's level first, then the walk)
    // (the hollow - underFloorAt: on the open slope inside the box the "pit" was the castle's own way to its gate, and the
    //  tower up to the floor's level rose on it)
    const jb = require('./build').getJob() // (the job's cells: the tower's own cell below)
    const pit = underFloorAt(f)
    // (open above: openAbove, read before the loop - the column's one reading)
    // (and a STEP OUT of it: open sky over a one-wide hole whose sides are a block too low to walk - a gap under the plaza's
    //  floor, the way out a two-block climb - read "not enclosed, no climb" and every walk from it gave up for half an hour,
    //  2026-10-04. Out = a cell beside stood in at our level, one up with head room over us, or a step down)
    // (IN A POCKET - proven, before the loop: out is a step OF THE WALK MODEL to a cell not of it. The side test below read the
    //  pocket's other cell as out, and a step down past a finished plank at the head's height - a step no body takes - as
    //  out too; audit F28-1. No pocket proven: the side test as before)
    const stepOut = q => pocket ? (() => { try { return require('./build').walkModel(bot).next(q).some(n => !inPocket(n.x, n.y, n.z)) } catch { return true } })() : [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => world.standable(bot, q.x + dx, q.y, q.z + dz) || (world.standable(bot, q.x + dx, q.y + 1, q.z + dz) && world.isAirish(world.at(bot, q.x, q.y + 2, q.z))) || world.standable(bot, q.x + dx, q.y - 1, q.z + dz))
    // (and a hole is a couple of blocks deep: past three up under open sky this is no hole - a low canopy all round read no
    //  step out and would have climbed into the trees; audit)
    // (STANDING, act.grounded, never the raw flag: false for a tick while standing, it let the climb go by its own end)
    // (A HOLE HAS WALLS, at the feet or the head: with none on any side - the top of our own pillar - there is nothing to climb out of, and up is only further from the ground. The three-up cap is
    //  for what is walled on some sides; walled on all four it is a hole still, however deep. Trees are no walls, as they are no roof)
    const walls = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => [0, 1].some(dy => { const b = world.at(bot, f.x + dx, f.y + dy, f.z + dz); return !!b && b.boundingBox === 'block' && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name) })).length
    if (act.grounded(bot) && !world.feetInWater(bot) && openAbove(f) && !pit && (stepOut(f) || !walls || (walls < 4 && f.y >= f0.y + 3))) break
    climbedAny = true
    for (const dy of [2, 1]) {
      const b = world.at(bot, f.x, f.y + dy, f.z)
      // (a finished cell of OUR build over the head is ours to take and put back: sealed in the hollow under the castle's
      //  floor, every walk out failed and the climb refused the slab over the head - 5 minutes stuck, freed only by the
      //  operator's hand, 2026-09-28. The builder sees the cell undone and places it again)
      // (only in the hollow UNDER the build - feet inside its footprint, below its base - and never a block that holds up
      //  an attached cell of it: a lantern hung from a slab would drop; audit 2026-09-28)
      const j = require('./build').getJob()
      const under = underFloorAt(f) // (the hollow - underFloorAt: never the castle's way to its gate)
      const bk = b ? `${b.position.x},${b.position.y},${b.position.z}` : ''
      const holdsUp = !!(b && j && j.cells.some(c => c.sup && `${c.sup.x},${c.sup.y},${c.sup.z}` === bk))
      const ours = !!(b && under && !holdsUp && j.index && j.index.has(bk))
      if (ours && !world.isAirish(b)) log('move', `climbing out: taking our own ${b.name} over my head at ${bk} - the builder puts it back`)
      if (b && !world.isAirish(b) && !world.isWaterBlock(b) && !await cutThrough(bot, b, { own: ours, force: ours, allowZones: ['farm', 'base', 'orchard', 'build', 'built'], timeoutMs: 8000, noWalk: true })) { log('move', `climbing out: can't clear ${b.name} over my head at ${fmt(b.position)}`); return false }
    }
    // (the tower's cell an UNPLACED CELL OF THE BUILD - a hole left in the plaza's floor, the bot in it, sides a block too low:
    //  filler is refused there, and the climb ended "no way up" for half an hour, 2026-10-04. Its own block from the pack goes
    //  in - the builder's placing, from below - a full block only (a stair or slab from under is placed the wrong way))
    const tc = jb && jb.index && jb.index.get(f.x + ',' + f.y + ',' + f.z)
    // (the builder's own item for the cell and its stand-ins - the blueprint's name is not what is placed; and never an
    //  oriented block - a log on its side, a faced furnace - from below it goes in wrong and the builder digs it out; audit)
    const want = tc && !tc.clear ? require('./build').itemOf(tc, world.data(bot)) : null
    const pr = (tc && tc.props) || {}
    const oriented = Object.keys(pr).some(kk => kk === 'facing' || kk === 'rotation' || (kk === 'axis' && String(pr[kk]) !== 'y'))
    const have = want && !oriented && !/_(stairs|slab|wall|fence|fence_gate|door|trapdoor|pane|button|plate|carpet|torch|lantern)$|^(glass_pane|iron_bars|ladder|vine)$/.test(want) ? bot.inventory.items().find(i => i.name === want || (tc.itemAlt && tc.itemAlt.test(i.name))) : null
    const ownItem = have ? have.name : null
    if (ownItem) log('move', `climbing out: the cell I stand in at ${fmt(f)} is the build's ${ownItem} - putting it in from below`)
    // (into the castle's own walking space, or a filler block into a cell of the build still unbuilt, only when survival needs
    //  it - escapeUrgent: hurt, night, a threat; or sealed; calm, the step cut in the side or the wait - never a block of ours
    //  on its ladder or its stairs)
    if (await gather.towerUp(bot, ownItem ? { allowZones: ['*'], builder: true, item: ownItem } : { allowZones: ['*'], protectedOk: escapeUrgent(bot) || sealed })) continue // (an escape: any zone; a build cell with its own block, or - survival's - filler the builder swaps)
    // no towering here (in water a jump never clears a block; or nothing to place): a step cut into the side - the two
    // cells over a solid side block cleared, and up onto it
    if (!await stepUpSide(bot)) { log('move', `climbing out: no way up from ${fmt(bot.entity.position)} (no tower: ${gather.towerWhy() || 'refused'}; no side to cut a step in)`); return false }
  }
  // (nothing to climb out of - open above on the first pass: no "climbed out", no trap, the stuck evidence kept, so the
  //  caller goes on to the surface's own remedies and the count still builds; "from y129 to y129" looped a trap and wiped
  //  the give-ups every minute, 2026-09-30; audit)
  if (!climbedAny) {
    if (openSaid !== fmt(f0)) { openSaid = fmt(f0); log('move', `stuck at ${fmt(f0)} but not enclosed - open above; no climb`) }
    // THE LAST RUNG: no walk, no safe jiggle, nothing to climb - a controlled drop a little past the safe one (controlledDrop)
    if (await controlledDrop(bot)) { clearGiveUps(f0); return true }
    return false
  }
  noteTrap(bot, f0); clearGiveUps(f0)
  log('move', `climbed out: from ${fmt(f0)} to ${fmt(bot.entity.position)}`)
  return true
}

// A CONTROLLED DROP: stranded with every walk failing and no jiggle that is not over a drop - a ledge outside the castle's
// south wall with a 4-block drop, every walk an instant noPath for minutes, 2026-10-06 22:10 - the way a player gets down:
// step off where the fall is SAFE_DROP+1 or +2 onto solid ground that hurts nothing more than the fall (no lava, water,
// powder snow, magma, cactus, a campfire, a berry bush, dripstone; no hostile there), only with the health to spare
// (DROP_HP; the fall costs drop-3). The lowest such drop; faced, walked off with the edge brake and the ledge crouch
// standing aside for that one column (reflex.chooseDrop). One rule, logged either way.
const DROP_HAZARD = /^(big_dripleaf|magma_block|cactus|campfire|soul_campfire|powder_snow|pointed_dripstone|sweet_berry_bush|wither_rose|fire|soul_fire|cobweb|lava|water)$/
const DROP_HP = 16
// (one a while: a drop that lands somewhere stuck again is no reason for the next - a chain of drops is a descent nobody
//  chose; audit 2026-10-06)
const DROP_EVERY_MS = 10 * 60000
const PERCH_MAX = 12 // (a perch: this many cells of walk at most - more is a floor, and a floor's way out is a walk's or a wall's)
const perchNone = new Map() // (cell key -> when a perch with this cell was searched and had no drop: DROP_EVERY_MS)
let lastDropAt = 0 // (a drop that happened)
let dropTries = [] // (the attempts: three in DROP_EVERY_MS - one that "did not go" leaves the slot open, the tries bound it)
// WHERE A BODY STEPPING INTO COLUMN c AT FEET LEVEL fy LANDS: the first solid under it, the fall's cells free of hazards,
// the landing standable, nothing hazardous beside it (a berry bush, a cactus) and no hostile within 4. null: no safe landing
// (or none within SAFE_DROP+2). A wall in the column at the start - feet or head level - is no landing but a bump: `wall`.
function dropLanding (bot, c, fy) {
  if ([0, 1].some(dy => { const b = world.at(bot, c.x, fy + dy, c.z); return !!b && world.isSolid(b) })) return { wall: true }
  if (![0, 1].every(dy => { const b = world.at(bot, c.x, fy + dy, c.z); return !!b && world.isAirish(b) && !DROP_HAZARD.test(b.name) })) return null
  let k = 1; let land = null
  for (; k <= world.SAFE_DROP + 3; k++) {
    const b = world.at(bot, c.x, fy - k, c.z)
    if (!b || DROP_HAZARD.test(b.name) || world.isWaterBlock(b) || world.isLavaBlock(b)) return null
    if (b.boundingBox === 'block') { land = b; break }
  }
  const drop = k - 1
  if (!land || drop > world.SAFE_DROP + 2) return null
  const feet = { x: c.x, y: fy - k + 1, z: c.z }
  if (!world.standable(bot, feet.x, feet.y, feet.z)) return null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) { const b = world.at(bot, feet.x + dx, feet.y + dy, feet.z + dz); if (b && DROP_HAZARD.test(b.name)) return null }
  const reflex = require('./reflex')
  if (reflex.hostiles(24).some(h => h.e.position && world.dist3(h.e.position, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }) < 4)) return null
  return { drop, feet, land: land.name }
}
// WHERE A DRIFT INTO THE COLUMN PAST IT ENDS (c2): the fall carries the body on ~1.5 blocks below the ledge, so c2 is a
// wall only solid at EVERY level from the landing's feet (feetY) up to the ledge (fy) - an overhang at ledge height with air under
// it lets the body drift in lower down, onto a floor nobody checked (audit R4). Else its first open level at or below fy
// down to its floor: the cells free of hazards, the drop counted from fy within SAFE_DROP+2, standable, nothing hazardous
// beside, no hostile. null: no safe drift.
function driftLanding (bot, c2, fy, feetY) {
  // (scanned from fy down: the falling body enters c2 only below the ledge - its first open level there is where the drift
  //  goes; c2 open only at fy+1, the head's level at the start, is still a wall to a body whose feet are under fy)
  let open = null
  for (let y = fy; y >= feetY; y--) { const b = world.at(bot, c2.x, y, c2.z); if (!b) return null; if (!world.isSolid(b)) { open = y; break } }
  if (open == null) return { wall: true }
  let y = open
  for (; y > fy - (world.SAFE_DROP + 4); y--) {
    const b = world.at(bot, c2.x, y, c2.z)
    if (!b || DROP_HAZARD.test(b.name) || world.isWaterBlock(b) || world.isLavaBlock(b)) return null
    if (world.isSolid(b)) break
  }
  const feet = { x: c2.x, y: y + 1, z: c2.z }
  if (fy - feet.y > world.SAFE_DROP + 2 || !world.standable(bot, feet.x, feet.y, feet.z)) return null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) { const b = world.at(bot, feet.x + dx, feet.y + dy, feet.z + dz); if (b && DROP_HAZARD.test(b.name)) return null }
  if (require('./reflex').hostiles(24).some(h => h.e.position && world.dist3(h.e.position, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }) < 4)) return null
  return { drop: fy - feet.y, feet }
}
// A STEP ON from a landing: a neighbour (not back toward the wall) the body can stand in at its level, one up with head room,
// or down within SAFE_DROP - a landing with none is a new trap
function stepOnFrom (bot, feet, back) {
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (dx === back[0] && dz === back[1]) continue
    const x = feet.x + dx; const z = feet.z + dz
    if (world.standable(bot, x, feet.y + 1, z) && world.isAirish(world.at(bot, feet.x, feet.y + 2, feet.z))) return true
    for (let dy = 0; dy >= -world.SAFE_DROP; dy--) if (world.standable(bot, x, feet.y + dy, z)) return true
  }
  return false
}
// (`perch`: the few cells the body can walk, when the escape has proven them a perch - a step to another of them is no way
//  off it: the step test stands aside, and the drop is looked for from each cell in turn, nearest first, walked to)
async function controlledDrop (bot, perch = null) {
  const reflex = require('./reflex'); const gather = require('./gather')
  await gather.landed(bot, 600)
  if (!bot.entity.onGround || bot.vehicle || world.feetInWater(bot)) return false
  // (a STEP the body can take - a cell beside standable at its level, one up with head room, or down within SAFE_DROP - means
  //  no drop; never the jiggle's test here: a heading into a wall reads "no drop" to it, and on a one-block perch beside the
  //  castle wall (drops north and east, the wall west) the drop never ran - silently - while every walk failed, 2026-10-07 05:15)
  if (!perch) {
    const p0 = bot.entity.position; const fx = Math.floor(p0.x); const fy0 = Math.floor(p0.y + 0.01); const fz = Math.floor(p0.z)
    const headRoom = world.isAirish(world.at(bot, fx, fy0 + 2, fz))
    const air = (x, y, z) => world.isAirish(world.at(bot, x, y, z))
    // (down: the body passes into the column at its own height - feet and head - then falls to the first floor within SAFE_DROP;
    //  a head-high block there is no way: the perch's north had leaves at the head and a floor a block down)
    const down = (x, z) => { if (!air(x, fy0, z) || !air(x, fy0 + 1, z)) return false; for (let d = 1; d <= world.SAFE_DROP; d++) { if (!air(x, fy0 - d, z)) return world.standable(bot, x, fy0 - d + 1, z) } return false }
    const step = [[1, 0], [-1, 0], [0, 1], [0, -1]].find(([dx, dz]) => world.standable(bot, fx + dx, fy0, fz + dz) || (headRoom && world.standable(bot, fx + dx, fy0 + 1, fz + dz)) || down(fx + dx, fz + dz))
    if (step) { log('move', `no controlled drop from ${fmt(p0)}: a step to ${fx + step[0]},${fz + step[1]} (not a drop)`); return false }
  }
  if (bot.health < DROP_HP) { log('move', `no controlled drop from ${fmt(bot.entity.position)}: hp ${Math.round(bot.health)} under ${DROP_HP}`); return false }
  if (Date.now() - lastDropAt < DROP_EVERY_MS) { log('move', `no controlled drop from ${fmt(bot.entity.position)}: one ${Math.round((Date.now() - lastDropAt) / 1000)}s ago (one in ${DROP_EVERY_MS / 60000} min)`); return false }
  dropTries = dropTries.filter(t => Date.now() - t < DROP_EVERY_MS)
  if (dropTries.length >= 3) { log('move', `no controlled drop from ${fmt(bot.entity.position)}: ${dropTries.length} tries in ${DROP_EVERY_MS / 60000} min`); return false }
  let f = null; let best = null; const why = []
  // (where the drop is read from: here - or, on a perch, each of its cells in turn: here first, then the nearest, six at most)
  const me0 = bot.entity.position.clone()
  const spots = perch ? perch.slice().sort((a, b) => world.dist3(a, me0) - world.dist3(b, me0)).slice(0, 6) : [null]
  for (const sp of spots) {
    if (sp) {
      const here = world.standCell(bot)
      if (here.x !== sp.x || here.y !== sp.y || here.z !== sp.z) {
        const r = await goTo(bot, new goals.GoalBlock(sp.x, sp.y, sp.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'along the perch' }).catch(() => null)
        if (!r || !r.ok) continue
        await gather.landed(bot, 600)
        if (!bot.entity.onGround) continue
      }
    }
    const p = bot.entity.position; f = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const c = { x: f.x + dx, z: f.z + dz }
      const L = dropLanding(bot, c, f.y)
      if (!L || L.wall || L.drop <= world.SAFE_DROP) continue
      if (bot.health - (L.drop - world.SAFE_DROP) < DROP_HP - 2) { why.push(`${c.x},${c.z}: the fall costs too much`); continue }
      // (the drift: a 4-5 fall carries the body on ~1.5 blocks - the column past it is a wall it bumps, or a landing as safe)
      const c2 = { x: c.x + dx, z: c.z + dz }
      const L2 = driftLanding(bot, c2, f.y, L.feet.y)
      if (!L2) { why.push(`${c.x},${c.z}: the column past it is no safe landing`); continue }
      // (an onward step from where it lands - no new trap)
      if (!stepOnFrom(bot, L.feet, [-dx, -dz])) { why.push(`${c.x},${c.z}: no step on from the landing`); continue }
      if (!best || L.drop < best.drop) best = Object.assign({ drop: L.drop, land: L.land, c, c2, dir: [dx, dz] }, L.feet)
    }
    if (best) break
  }
  if (!f) { const p = bot.entity.position; f = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) } }
  if (!best) {
    if (perch) { for (const [k, t] of perchNone) if (Date.now() - t > DROP_EVERY_MS) perchNone.delete(k); for (const c of perch) perchNone.set(c.x + ',' + c.y + ',' + c.z, Date.now()) }
    log('move', `no controlled drop from ${fmt(f)}: no side with a ${world.SAFE_DROP + 1}-${world.SAFE_DROP + 2}-block fall onto safe ground${why.length ? ' (' + why.join('; ') + ')' : ''}`); return false
  }
  dropTries.push(Date.now())
  log('move', `stuck at ${fmt(f)} with no walk and no safe step - a controlled ${best.drop}-block drop onto the ${best.land} at ${fmt(best)} (hp ${Math.round(bot.health)})`)
  const down = await takeDrop(bot, f, best)
  if (down) lastDropAt = Date.now()
  log('move', down ? `dropped: from ${fmt(f)} to ${fmt(bot.entity.position)} (hp ${Math.round(bot.health)})` : `the controlled drop from ${fmt(f)} did not go: still at ${fmt(bot.entity.position)}`)
  return down
}
// THE DROP AWAY FROM A MOB, the way a player leaves a ledge with a creeper behind them: a flight with no walkable way left backed into the edge
// guard over a 4-block drop, 1 hp of a fall, for 7s - a skeleton's arrows and a creeper's 11 hp at the end of it, dead, 2026-12-23 18:13. The
// controlled drop's own landings, never toward the mob, the fall's cost to spare. Read at once, from where the body stands. null: none
function dropFrom (bot, threat) {
  const p = bot.entity.position; if (!bot.entity.onGround || bot.vehicle || world.feetInWater(bot)) return null
  const f = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) }; let best = null
  const tx = threat.x - p.x; const tz = threat.z - p.z; const tl = Math.hypot(tx, tz) || 1
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if ((dx * tx + dz * tz) / tl > 0.5) continue
    const c = { x: f.x + dx, z: f.z + dz }; const L = dropLanding(bot, c, f.y)
    if (!L || L.wall || L.drop <= world.SAFE_DROP || bot.health - (L.drop - world.SAFE_DROP) < 3) continue
    const c2 = { x: c.x + dx, z: c.z + dz }
    if (!driftLanding(bot, c2, f.y, L.feet.y) || !stepOnFrom(bot, L.feet, [-dx, -dz])) continue
    if (!best || L.drop < best.drop) best = Object.assign({ drop: L.drop, land: L.land, c, c2, dir: [dx, dz], from: f }, L.feet)
  }
  return best
}
async function takeDrop (bot, f, best) {
  const reflex = require('./reflex'); const gather = require('./gather')
  const release = reflex.chooseDrop(best.c, { from: f, beyond: best.c2 })
  try {
    try { bot.pathfinder.setGoal(null) } catch {}
    // (every key a flight left down: back held with forward and the body stood 2s on the edge, the creeper walked up and blew; audit 2026-12-23)
    for (const k of ['back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.setControlState(k, false)
    // (along the pure heading: no sideways part carries the body into a diagonal column - the perpendicular stays f's, c's)
    const [hx, hz] = best.dir
    await bot.look(Math.atan2(-hx, -hz), 0, true).catch(() => {})
    // forward only until the centre is over the chosen column - then let go for good, and a tick back against the drift
    // (how far the centre is into c along the heading: forward held till 0.35 in - at the boundary the hitbox still rested on
    //  the ledge and the step "did not go"; audit R5)
    const into = () => { const q = bot.entity.position; return hx ? (hx > 0 ? q.x - best.c.x : best.c.x + 1 - q.x) : (hz > 0 ? q.z - best.c.z : best.c.z + 1 - q.z) }
    const inC = () => into() >= 0.35
    const t0 = Date.now()
    bot.setControlState('forward', true)
    while (Date.now() - t0 < 2000 && !inC() && Math.floor(bot.entity.position.y + 0.01) >= f.y) await sleep(25)
    bot.setControlState('forward', false)
    // (a tick back against the drift, only once in the air - on the lip it walked the body back onto the ledge)
    { const t1 = Date.now(); while (bot.entity.onGround && Date.now() - t1 < 400) await sleep(25) }
    if (!bot.entity.onGround) { bot.setControlState('back', true); await sleep(50); bot.setControlState('back', false) }
    await gather.landed(bot, 2500)
  } finally { release(); bot.setControlState('forward', false); bot.setControlState('back', false) }
  return Math.floor(bot.entity.position.y + 0.01) < f.y
}

async function goNear (bot, pos, range = 2, opts = {}) {
  return goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, range), opts)
}

// Underground = a solid roof overhead and the surface of this column well above us.
function surfaceYHere (bot) {
  const me = bot.entity.position.floored()
  for (let y = Math.min(me.y + 80, 318); y > me.y + 1; y--) {
    const b = world.at(bot, me.x, y, me.z)
    if (b && b.boundingBox === 'block' && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name)) return y + 1
  }
  return null
}
// How much natural rock stands over a place (a count past 4 = buried, the mine's), 0 when open, null when its column is
// not all loaded (unknown yet). Pure over world.at (movedeeptest).
function buried (bot, p) {
  const x = Math.floor(p.x); const z = Math.floor(p.z); let n = 0
  for (let y = Math.floor(p.y) + 2; y < Math.floor(p.y) + 90 && y < 320; y++) {
    const b = world.at(bot, x, y, z)
    if (!b) return null
    if (b.boundingBox === 'block' && world.NATURAL_RE.test(b.name) && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name)) n++
  }
  return n > 4 ? n : 0
}
// A roof of planks (a hut) or leaves is not being underground: it takes 3+ natural rock/earth
// blocks overhead.
function buildCell (p) { try { const j = require('./build').getJob(); return !!(j && j.index.has(`${p.x},${p.y},${p.z}`)) } catch { return false } }
function isUnderground (bot) {
  const me = bot.entity.position.floored()
  const s = surfaceYHere(bot)
  if (s == null || s - me.y < 4) return false
  let rock = 0
  for (let y = me.y + 2; y < s; y++) {
    const b = world.at(bot, me.x, y, me.z)
    // (never a cell of our build: the castle's stone floors over a ground-floor room are not rock - a walk up to the next floor
    //  read "underground" and went to surface by digging out from under it; audit)
    if (b && b.boundingBox === 'block' && world.NATURAL_RE.test(b.name) && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name) && !buildCell(b.position)) rock++
  }
  return rock >= 3
}

// How many loose blocks (sand, gravel) come down when the block at x,y,z is dug: itself no count, those stacked on it. Pure over world.at
function fallsWith (bot, x, y, z) { let n = 0; for (let k = 1; k <= 24; k++) { const b = world.at(bot, x, y + k, z); if (!b || !world.FALLING_RE.test(b.name)) break; n++ } return n }
// OUT OF OUR OWN MINE BY ITS STAIRS, for every walk that has to come up: walk out the way we came (tunnel and stairs) rather than pillar up through rock -
// without a pickaxe that is 7.5s a block
// (IN it - on the mine's own path: 90 of the cursor counted an ore dug 50 across and 40 below as "in the mine", and the walk
//  to the entrance tunnelled across and pillared the entrance column 40 high where the climb straight up was shorter,
//  2026-09-28)
// (the walk to the bed at night went by goTo's own climb, which did not know the stairs: from y2 straight up through the rock and gravel to come out in the open, the stairs'
//  top 30b from the bed, 2026-12-24 06:22)
// -> true: out at the entrance
function byStairs (bot) { const mine = require('./memory').get().mine; return !!(isUnderground(bot) && mine && mine.entrance && mine.cursor && require('./mining').inOwnMine(bot) && world.dist3(bot.entity.position, mine.entrance) > 4) }
let outing = false // (a walk of the way out itself - to our own plug, 8 and more up the stairs - is not one more to be climbed out for: round and round)
async function outByStairs (bot, { shouldStop } = {}) {
  const mine = require('./memory').get().mine
  // (the time the way out takes: a flight from y16 is 110+ stair cells - 120s fell short and the bot dug up through the
  //  rock instead; audit 2026-10-02)
  // (THE STAIRS WALKED, NOT DUG, first - a missing floor laid, none taken: where the flight crosses a cave on a bare walkway the
  //  planner that may dig keeps off the open edge and goes a step lower through the rock, floor after floor, all the way up. The
  //  new flight's top 34 steps lay one and two low after one climb, its stone pickaxe worn out on them, and the next trip down
  //  found the stairs shut, 2026-12-23 02:01-02:12. No way so - a real hole, rubble: with the pickaxe, as before; audit)
  outing = true
  try {
    await require('./mining').openPlug(bot, { shouldStop })
    const climb = o => goTo(bot, new goals.GoalBlock(mine.entrance.x, mine.entrance.y, mine.entrance.z), Object.assign({ timeoutMs: Math.max(120000, Math.min(480000, world.dist3(bot.entity.position, mine.entrance) * 2500)), stuckMs: 15000, label: 'out of the mine', shouldStop }, o))
    let out = await climb({ dig: false })
    if (!out.ok && isVerdict(out)) out = await climb({})
    return !!out.ok
  } finally { outing = false }
}
// Get to open air: let the planner find a way up, else dig straight up and pillar.
async function surface (bot, { shouldStop } = {}) {
  const s = surfaceYHere(bot)
  if (s == null) return true
  const me = bot.entity.position.floored()
  log('move', `underground at y${me.y} (surface ~y${s}) - heading up first`)
  // never climb up through a protected zone (the safehouse floor, the castle): under one, tunnel sideways
  // to a clear column first (a bot in a cave under the hut pillared toward its own floor)
  const columnBlocked = (x, z) => { for (let y = me.y + 1; y <= s + 1; y++) { const q = { x, y, z }; if (inZone(q, 1) || insideHut(q)) return true } return false }
  if (columnBlocked(me.x, me.z)) {
    let best = null
    for (let r = 2; r <= 16 && !best; r++) {
      for (let dx = -r; dx <= r && !best; dx++) for (const dz of [-r, r]) { if (!columnBlocked(me.x + dx, me.z + dz)) { best = { x: me.x + dx, z: me.z + dz }; break } }
      for (let dz = -r + 1; dz <= r - 1 && !best; dz++) for (const dx of [-r, r]) { if (!columnBlocked(me.x + dx, me.z + dz)) { best = { x: me.x + dx, z: me.z + dz }; break } }
    }
    if (best) {
      log('move', `a protected build is overhead - moving to ${best.x},${best.z} to climb out`)
      await goTo(bot, new goals.GoalNearXZ(best.x, best.z, 0), { timeoutMs: 60000, stuckMs: 12000, label: 'out from under', shouldStop })
    }
  }
  // (at the foot of a shaft - our own, dug down - but beside it: into it first. A tower beside a shaft rises with the
  //  shaft's drop open next to it; at y45 the planner stepped off the tower's top into it and the bot fell 20, dead,
  //  2026-09-29 (audit). In the shaft, rock stands on every side of the tower)
  {
    const f = bot.entity.position.floored()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = f.x + dx; const z = f.z + dz
      let open = 0; for (let y = f.y; y < f.y + 6; y++) { if (world.isAirish(world.at(bot, x, y, z))) open++; else break }
      if (open >= 6 && world.standable(bot, x, f.y, z)) { log('move', `a shaft beside me at ${x},${z} - climbing out inside it`); await goTo(bot, new goals.GoalBlock(x, f.y, z), { timeoutMs: 8000, stuckMs: 4000, label: 'into the shaft', shouldStop, place: false, dig: false }).catch(() => null); break }
    }
  }
  // straight up is the fastest way out of rock: dig the two cells above, jump, place under us
  const act = require('./act')
  const inv = require('./inventory')
  const y0 = me.y; let noPick = false
  // (THE CEILING THAT HOLDS UP GRAVEL IS NOT DUG FROM UNDER IT: the stone at head+1 dug, four gravel over it came down past the
  //  cell onto the body - buried, 20 to 0, 2026-12-23 01:26. The planner has the rule - dontMineUnderFallingBlock - and goes
  //  round by a stair, below; only with no stair to be had is it dug all the same, and the buried reflex digs the body out.
  //  -> 'stop' | 'falling' | 'end')
  const climb = async throughFalling => {
    for (let i = 0; i < 90 && isUnderground(bot); i++) {
      if (shouldStop && shouldStop()) return 'stop'
      // (THE PICKAXE WORN OUT ON THE CLIMB: a new one from the pack before the next block - by hand it is 7.5s a block all the way up,
      //  the cobble, the sticks and the table in the pack, 2026-12-23. Tried once a climb when it fails; never on the way to a table)
      if (!noPick && !inv.bestTool(bot, 'pickaxe', 1)) {
        const craft = require('./craft'); noPick = !craft.packMakes(bot, 'stone_pickaxe') || !await craft.keepTool(bot, 'pickaxe', { minUses: 1, noWithdraw: true, shouldStop }).catch(() => false)
        await craft.packUpTables(bot, { carved: true }).catch(() => {}) // (its gap in the shaft's wall too: nobody sleeps here; audit)
        if (shouldStop && shouldStop()) return 'stop'
      }
      const p = bot.entity.position.floored()
      let blocked = false
      for (const dy of [2, 3]) {
        for (let k = 0; k < 6; k++) { // falling sand/gravel refills the cell
          const b = world.at(bot, p.x, p.y + dy, p.z)
          if (!b) { blocked = true; break }
          if (world.isLavaBlock(b) || world.isWaterBlock(b) || world.lavaNear(bot, { x: p.x, y: p.y + dy, z: p.z }, 1)) { blocked = true; break }
          if (world.isAirish(b)) break
          const over = fallsWith(bot, p.x, p.y + dy, p.z)
          if (over && !throughFalling) { log('move', `${over} loose ${over === 1 ? 'block' : 'blocks'} would come down on me with the ${b.name} at ${p.x},${p.y + dy},${p.z} - not digging it from under them: a stair round it first`); return 'falling' }
          if (!await cutThrough(bot, b, { force: true, timeoutMs: 12000 })) { blocked = true; break }
          await sleep(world.FALLING_RE.test(b.name) ? 600 : 50)
        }
        if (blocked) break
      }
      if (blocked) break
      const filler = inv.items(bot).find(it => /^(dirt|cobblestone|andesite|diorite|granite|tuff|cobbled_deepslate|netherrack|stone)$/.test(it.name))
      if (!filler) break
      // (never a tower beside an open drop: the next step off its top is the fall - see the shaft below)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const q = { x: p.x + dx, y: p.y, z: p.z + dz }
        const qb = world.at(bot, q.x, q.y, q.z)
        // (never in a zone - the build's cells, a hole's last face, the base - nor a protected block: placeSupport's rule; audit)
        if (!qb || !world.isAirish(qb) || inZone(q, 1) || isProtected(qb, 'fill') || world.dropAt(bot, q.x + 0.5, q.y, q.z + 0.5) <= world.SAFE_DROP) continue
        if (await act.place(bot, q, filler.name, { noWalk: true, allowZones: ['*'] }).catch(() => false)) require('./litter').note(bot, q, filler.name)
      }
      if (!await require('./gather').towerUp(bot, { allowZones: ['*'], protectedOk: true })) break // (surfacing from under the rock: survival's)
    }
    return 'end'
  }
  const c0 = await climb(false)
  if (c0 === 'stop') return false
  if (!isUnderground(bot)) { log('move', `surfaced at y${Math.floor(bot.entity.position.y)} (climbed ${Math.floor(bot.entity.position.y) - y0})`); return true }
  // (a stair dug up through the rock first - rock both sides, no open column top to step off; a tower only if that fails. The
  //  planner's own tower beside a shaft was the fatal step, 2026-09-29; audit)
  const r0 = await goTo(bot, new goals.GoalY(surfaceYHere(bot) || s), { timeoutMs: 60000, stuckMs: 12000, label: 'surface by a stair', shouldStop, dig: true, place: false })
  if (r0.ok || !isUnderground(bot)) return true
  const r = await goTo(bot, new goals.GoalY(surfaceYHere(bot) || s), { timeoutMs: 60000, stuckMs: 12000, label: 'surface', shouldStop })
  if (r.ok || !isUnderground(bot)) return true
  if (c0 !== 'falling' || (shouldStop && shouldStop()) || bot.health < 14) return false
  log('move', 'no stair round the loose blocks overhead - up through them (hp ' + Math.round(bot.health) + ')')
  await climb(true)
  return !isUnderground(bot)
}

// A crossing that got us somewhere clears the boat's record; a failed one - or a "crossing" of a few blocks, which is
// land and water taking turns at one spot (launch, bump, land, launch...) - counts against it. Three and travel swims.
const SWIM_MAX = 40 // (blocks of open water swum without a boat: a river, not a sea)
const SWIM_LAST_RESORT = 120 // (stranded with no way to a boat: the most open water swum rather than stay for ever)
// refusals at the same spot (within 8 blocks), counted: three in a row with no tree near is "stranded"
let stranded = { at: null, n: 0 }
function noteStranded (bot) { const p = bot.entity.position; if (stranded.at && world.dist2(stranded.at, p) < 8) stranded.n++; else stranded = { at: p.clone(), n: 1 } }
function strandedAt (bot) { return stranded.at && world.dist2(stranded.at, bot.entity.position) < 8 ? stranded.n : 0 }
// (A SHORE'S FAILURES, kept past the travel() that met them: the wool trip called travel again for the next flock from the
//  same bank and burned three more launches there 8s later, 2026-11-15 18:43; audit F85-A side. Taken up by the next travel
//  that starts within 16 of it, dropped by one that starts anywhere else)
let shoreFail = null // { at, n }
function boatScore (r, fails) {
  if (r.why === 'no headway' && (r.travelled || 0) < 4) return 3 // (wedged where it was set down: the next push gains as little. Three waits of 20 s in a swamp's edge, 2026-12-24 16:29)
  if (r.why === 'no boat' || r.why === 'no landing') return 3 // (no landing: the shore was looked along already)
  if (!r.ok || (r.travelled || 0) < 8) return fails + 1
  return 0
}

// Long distance: legs of ~40 blocks toward the target so A* never searches unloaded space.
// A failed leg bends left/right before giving up. Open water on the line is crossed by boat (boat.js).
// A LEG'S POINT, never inside the build nor a remembered trap - a player walks round his own building site: a castle
// going up is rooms, crawlspaces and floors half laid, and a leg point on a straight line through it was a coin toss;
// one landed in a one-high crawlspace, the bot broke out and the next leg walked it straight back in, 2026-09-29 (audit).
// Unless the target itself is inside: from outside, the corner of the box (2 out) that makes the way round shortest;
// from inside, the first point outside along the heading - the planner walks the last stretch. Pure (offline tests).
function legPoint (me, lx, lz, target, box, traps = []) {
  const inBox = (x, z, pad) => !!box && x >= box.x1 - pad && x <= box.x2 + pad && z >= box.z1 - pad && z <= box.z2 + pad
  const trapAt = (x, z) => traps.some(t => Math.abs(t.x - x) <= 2 && Math.abs(t.z - z) <= 2)
  const targetIn = inBox(target.x, target.z, 1)
  if ((targetIn || !inBox(lx, lz, 1)) && !trapAt(lx, lz)) return { x: lx, z: lz, moved: null }
  if (!targetIn && box && inBox(me.x, me.z, 1)) {
    // (inside: out first, along the heading to the target)
    const ang = Math.atan2(target.z - me.z, target.x - me.x)
    for (let k = 1; k < 200; k++) { const x = Math.round(me.x + Math.cos(ang) * k); const z = Math.round(me.z + Math.sin(ang) * k); if (!inBox(x, z, 2) && !trapAt(x, z)) return { x, z, moved: 'out of the build' } }
  }
  if (!targetIn && box) {
    const d = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
    const cs = [[box.x1 - 3, box.z1 - 3], [box.x1 - 3, box.z2 + 3], [box.x2 + 3, box.z1 - 3], [box.x2 + 3, box.z2 + 3]].map(([x, z]) => ({ x, z })).filter(c => !trapAt(c.x, c.z))
    // (a corner we stand at already is no leg: the next one toward the target)
    const far = cs.filter(c => d(me, c) > 4)
    const best = (far.length ? far : cs).sort((a, b) => (d(me, a) + d(a, target)) - (d(me, b) + d(b, target)))[0]
    if (best) return { x: best.x, z: best.z, moved: 'round the build' }
  }
  // (a trap outside any build: the leg drawn back along the line to the last point clear of it)
  const ang = Math.atan2(lz - me.z, lx - me.x); const n = Math.hypot(lx - me.x, lz - me.z)
  for (let k = Math.floor(n); k >= 2; k--) { const x = Math.round(me.x + Math.cos(ang) * k); const z = Math.round(me.z + Math.sin(ang) * k); if (!trapAt(x, z)) return { x, z, moved: 'short of a trap' } }
  return { x: lx, z: lz, moved: null }
}
// THE WHOLE WAY ROUND THE BUILD, for a walk in short straight legs (a lead with animals at its heels): the points from `me` to
// `target`, no line between two of them through the box (one out); the corners stand 3 out, as legPoint's. legPoint names ONE
// corner and leaves the rest to the planner - from the west side the corner it names may lie across the box. Clear line, or
// the target itself inside: the target alone. From inside: out by the nearest side first. Pure (offline tests).
function wayRound (me, target, box) {
  if (!box) return [target]
  const a = { x1: box.x1 - 1, x2: box.x2 + 2, z1: box.z1 - 1, z2: box.z2 + 2 } // (a block clear on every side: the last cells end at x2 + 1)
  const inside = p => p.x >= a.x1 && p.x <= a.x2 && p.z >= a.z1 && p.z <= a.z2
  if (inside(target)) return [target]
  const crosses = (p, q) => {
    let t0 = 0; let t1 = 1
    for (const [o, d, lo, hi] of [[p.x, q.x - p.x, a.x1, a.x2], [p.z, q.z - p.z, a.z1, a.z2]]) {
      if (Math.abs(d) < 1e-9) { if (o < lo || o > hi) return false; continue }
      const u = (lo - o) / d; const v = (hi - o) / d
      t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v))
      if (t0 > t1) return false
    }
    return true
  }
  if (inside(me)) {
    const out = [{ x: box.x1 - 3, z: me.z }, { x: box.x2 + 3, z: me.z }, { x: me.x, z: box.z1 - 3 }, { x: me.x, z: box.z2 + 3 }]
      .map(p => ({ x: Math.floor(p.x), y: target.y, z: Math.floor(p.z) })).sort((p, q) => Math.hypot(p.x - me.x, p.z - me.z) - Math.hypot(q.x - me.x, q.z - me.z))[0]
    return [out, ...wayRound(out, target, box)]
  }
  const cs = [[box.x1 - 3, box.z1 - 3], [box.x1 - 3, box.z2 + 3], [box.x2 + 3, box.z1 - 3], [box.x2 + 3, box.z2 + 3]].map(([x, z]) => ({ x, y: target.y, z }))
  let best = null
  const go = (p, way, len) => {
    if (best && len >= best.len) return
    if (!crosses(p, target)) { const l = len + Math.hypot(target.x - p.x, target.z - p.z); if (!best || l < best.len) best = { len: l, way: [...way, target] }; return }
    for (const c of cs) if (!way.includes(c) && !crosses(p, c)) go(c, [...way, c], len + Math.hypot(c.x - p.x, c.z - p.z))
  }
  go(me, [], 0)
  return best ? best.way : [target]
}
// ROUND SOMEBODY ELSE'S PLACE, as round our own build: inside it nothing is dug and nothing placed, so a hillside there is a wall. The straight line to the savanna
// ran over a player's base 110 by 100: seven legs of half a minute into the same two dead ends at its edge, 2026-12-23 13:13. The way's first point clear of the
// nearest such place on the line (from inside: out by the nearest side) - null with none in the way, or the target in it. At the walk's own height only: a place
// deep under the way is no wall. Pure (offline tests)
function roundTheirs (me, target, places) {
  const inside = (b, p) => p.x >= b.x1 && p.x <= b.x2 && p.z >= b.z1 && p.z <= b.z2
  const flat = p => ({ x: p.x, y: target.y, z: p.z }); const d = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
  let best = null
  for (const b of places) {
    if (b.y1 > me.y + 8 || b.y2 < me.y - 8 || inside(b, target)) continue
    const way = wayRound(flat(me), target, b); if (way.length < 2) continue
    const off = inside(b, me) ? 0 : d(me, { x: Math.max(b.x1, Math.min(b.x2, me.x)), z: Math.max(b.z1, Math.min(b.z2, me.z)) })
    if (!best || off < best.off) best = { off, way }
  }
  // (at a corner already: on to the next - a leg ends within 4 of its point, the boat within 3)
  return best ? best.way.find((p, i) => i === best.way.length - 1 || d(me, p) > 7) : null
}
// THE GROUND'S HEIGHT IN A COLUMN IN VIEW, for the lay of the land: from well over the head down by fours, then up to the top of what is there (a thin ledge missed is a ledge)
function landTop (bot, x, z, y0) {
  const hard = y => { const b = world.at(bot, x, y, z); return !b ? null : world.isWaterBlock(b) || world.isLavaBlock(b) ? 2 /* (lava: as little a way as the sea) */ : world.isSolid(b) && !world.LEAF_RE.test(b.name) && !world.LOG_RE.test(b.name) ? 1 : 0 }
  for (let y = Math.min(y0 + 120, 316); y > y0 - 120 && y > -60; y -= 4) {
    const h = hard(y); if (h == null) return null
    if (!h) continue
    let t = y; let k = h; for (let u = y + 1; u < y + 4; u++) { const q = hard(u); if (!q) break; t = u; k = q }
    return { y: t, water: k === 2 }
  }
  return null
}
// UNDER AN OVERHANG, not underground: open sky a few level steps off. Ashore at a cliff's foot, rock over the head, the walk dug 33 up through it into the mountain, 2026-12-24 09:02
function underLedge (bot, far = 8) {
  const me = bot.entity.position.floored(); const open = (x, y, z) => world.isAirish(world.at(bot, x, y, z))
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    let y = me.y
    for (let k = 1; k <= far; k++) {
      const x = me.x + dx * k; const z = me.z + dz * k
      if (!open(x, y, z) || !open(x, y + 1, z)) { if (open(x, y + 1, z) && open(x, y + 2, z)) y++; else break }
      const t = landTop(bot, x, z, me.y); if (t && t.y < y + 2) return true
    }
  }
  return false
}
async function travel (bot, target, opts = {}) {
  // (anyY: a place on the map, not a block - the ground there at whatever height it is. An explore leg aimed at its own
  //  start height over a valley 50 lower; the planner towered up out of the valley toward it and the bot fell 28
  //  blocks off the pillar, 2026-09-26)
  const { range = 3, shouldStop: stop0, label = 'travel', maxMs = 15 * 60000, anyY = false, underground = false, look = false } = opts // (look: a place gone to for the view from it - a lead's end)
  const boat = require('./boat')
  // A stop asked for over open water waits for land: the night rule stopped a walk mid-ocean and the bot trod
  // water "staying put" until it drowned (2026-09-23). Only the operator's stop (control) ends a trip afloat.
  const shouldStop = stop0 ? () => stop0() && !bot.vehicle && !boat.swimming(bot) : null
  const t0 = Date.now()
  const cancelled = control.token()
  let legFails = 0
  const ends = [] // (where the failed legs ended)
  let roundSaid = null
  // (what this leg, or this stretch by boat, heads for: the target, or the next point round somebody else's place on the line)
  const headFor = me => {
    let q = null; try { q = roundTheirs(me, target, require('./foreign').boxes()) } catch {}
    if (!q || (q.x === target.x && q.z === target.z)) {
      // (by water, round an ocean monument the same way: boat.js)
      const m = boat.swimming(bot) || boat.inBoat(bot) || boat.boatItem(bot) ? (() => { try { return boat.roundMonument(bot, me, target) } catch { return null } })() : null
      if (!m) return target
      const k = 'm' + Math.round(m.x) + ',' + Math.round(m.z); if (roundSaid !== k) { roundSaid = k; log('move', `${label}: an ocean monument on the way - round it by ${Math.round(m.x)},${Math.round(m.z)}`) }
      return m
    }
    const k = Math.round(q.x) + ',' + Math.round(q.z); if (roundSaid !== k) { roundSaid = k; log('move', `${label}: somebody else's place on the way - round it by ${k}`) }
    return q
  }
  // (such a point may lie on the water: come to it and stay afloat, the next one is taken from there. Steered at the target instead, the boat ran back onto
  //  their shore and the walk went round and round; audit)
  const crossTo = async aim => { const r = await boat.cross(bot, aim, { range: aim === target ? range : 3, through: aim !== target, look: look && aim === target, shouldStop }); if (r.why !== 'afloat' && r.why !== 'stopped') noteBoat(r); return r }
  let surfaceTries = 0
  let round = null; const tops = new Map() // (the way round a mountain in hand, and the heights seen for it: lay.js)
  let lastLog = 0
  let boatFails = 0
  let boatFailAt = null // (where the boat last failed: the count is that shore's - see the leg below)
  const shores = [] // (the other shores walked to for a launch: two at most a walk)
  // (the memory is the SPOT's, a few blocks: slept five from it, the next walk took its three failures over and set no boat at all, where nine along one launched at the first try, 2026-12-24 16:34)
  if (shoreFail && world.dist2(bot.entity.position, shoreFail.at) <= 4) { boatFails = shoreFail.n; boatFailAt = shoreFail.at } else shoreFail = null
  const noteBoat = r => { const f = boatScore(r, boatFails); if (f > boatFails) boatFailAt = bot.entity.position.clone(); boatFails = f; shoreFail = boatFails > 0 && boatFailAt ? { at: boatFailAt, n: boatFails } : null }
  let buriedSaid = false
  while (Date.now() - t0 < maxMs) {
    if (!bot.entity) return { ok: false, why: 'no body' }
    // A PLACE INSIDE THE ROCK is no walk: the planner's way there is a shaft dug straight down - a remembered deepslate
    // 112 under home ("9b" away, counted flat) was walked to, the pick wore out at y28 and the bot fell 20 down its own
    // shaft climbing out, dead (2026-09-29). Judged by the target's column, not its height - a river bank 56 under a
    // hilltop home is open sky, a walk (audit). Asked every leg: known once its column is loaded. The mine's stairs go
    // down; the walks that must go there say so (underground: a grave, the operator's goto, the mine's own)
    if (!underground && !anyY && target && target.y != null && !buriedSaid) {
      const bd = buried(bot, target)
      if (bd) { buriedSaid = true; log('move', `${label}: ${fmt(target)} is inside the rock (${bd} blocks of it overhead) - a mine's way down, never a shaft`); return { ok: false, why: 'underground - a mine way down, never a shaft' } }
    }
    if (cancelled()) return { ok: false, why: 'stopped' }
    if (shouldStop && shouldStop()) return { ok: false, why: 'stopped' }
    // afloat in a boat (a crossing broken off, or a restart put us back in it): carry on by boat - or, when the
    // boat keeps failing out here, get out and swim
    if (look && !boat.inBoat(bot) && boat.rimReached(bot, bot.entity.position, target, 24)) { log('move', `${label}: ${fmt(target)} lies by an ocean monument - seen from here, ${Math.round(world.dist2(bot.entity.position, target))}b off`); return { ok: true, why: 'monument' } }
    if (boat.inBoat(bot)) {
      if (boatFails >= 3) { log('move', `${label}: the boat keeps failing here - getting out to swim`); await boat.leave(bot); continue }
      const r = await crossTo(headFor(bot.entity.position))
      if (r.why === 'stopped') return { ok: false, why: 'stopped' }
      continue
    }
    const me = bot.entity.position
    // (THE BOAT'S FAILURES ARE A SHORE'S: three uses that made no boat at one bank - in the water after a fall off it - and
    //  100 blocks on, at another shore, the boat was "failing here" and the 2630-block expedition for the allium ended,
    //  2026-11-15 15:47. Standing on ground out of the water past 16 blocks from where it last failed, a boat in the pack gets
    //  its tries again - never while swimming: in the water is where the launches failed; audit R1, F83-1)
    if (boatFails > 0 && boatFailAt && bot.entity.onGround && !bot.entity.isInWater && world.dist2(me, boatFailAt) > 16 && boat.boatItem(bot)) { log('move', `${label}: a new shore ${Math.round(world.dist2(me, boatFailAt))}b from where the boat failed - its tries again`); boatFails = 0; boatFailAt = null; shoreFail = null }
    const dxz = world.dist2(me, target)
    // (in our own mine: by its stairs - outByStairs)
    if (surfaceTries === 0 && !(target.y < me.y - 4) && byStairs(bot)) {
      surfaceTries++
      if (await outByStairs(bot, { shouldStop })) continue
    }
    if (dxz <= Math.max(range, 24)) {
      if (target.y - me.y > 4 && isUnderground(bot) && surfaceTries < 3) { surfaceTries++; await surface(bot, { shouldStop }); continue }
      const r = await goTo(bot, anyY ? new goals.GoalNearXZ(target.x, target.z, range) : new goals.GoalNear(target.x, target.y, target.z, range), { timeoutMs: 60000, label, shouldStop })
      return r
    }
    if (Date.now() - lastLog > 30000) { lastLog = Date.now(); log('move', `${label}: ${Math.round(dxz)}b to ${fmt(target)} from ${fmt(me)}`) }
    // long walks happen on the surface, never as a tunnel through rock
    if (dxz > 48 && surfaceTries < 3 && isUnderground(bot) && !(target.y < me.y - 4) && (legFails > 2 || !underLedge(bot))) { surfaceTries++; await surface(bot, { shouldStop }); continue }
    // (round somebody else's place on the line: that point is what this leg heads for)
    let aim = headFor(me); let daim = world.dist2(me, aim)
    // (THE LAY OF THE LAND: round a mountain on the line, not over it - lay.js. The way is kept till it is walked: chosen anew every leg, a leg west and a leg east; and
    //  let go where a leg of it fails - the bent headings below are for that. Afloat the boat has its own way)
    if (daim > 64 && !boat.swimming(bot) && legFails === 0) {
      // (where the body stands, its own height: under an overhang the column's top is the cliff's, and the way began up there; audit)
      const top = (x, z) => { if (Math.abs(x - me.x) < 1 && Math.abs(z - me.z) < 1) return { y: Math.floor(me.y) - 1, water: false }; const k = x + ',' + z; let t = tops.get(k); if (t === undefined) { t = landTop(bot, x, z, Math.floor(me.y)); if (t) tops.set(k, t) } return t }
      if (!round || !round.way.length || world.dist2(round.aim, aim) > 8) {
        if (tops.size > 6000) tops.clear()
        round = null; const theirs = (() => { try { return require('./foreign').boxes().filter(b => !(b.y1 > me.y + 24 || b.y2 < me.y - 24)) } catch { return [] } })()
        const way = await landLay.wayOver(me, aim, { top, bad: (x, z) => theirs.some(b => x >= b.x1 - 1 && x <= b.x2 + 1 && z >= b.z1 - 1 && z <= b.z2 + 1), tick: () => new Promise(resolve => setImmediate(resolve)), sail: boatFails < 3 })
        if (way) { round = { way, aim: { x: aim.x, z: aim.z } }; const e = way[way.length - 1]; log('move', `${label}: the straight line climbs (~${way.straight} against ~${way.cost}) - the way round by ${way.filter((_, i) => i % 5 === 4).slice(0, 4).map(q => q.x + ',' + q.z).join(' ')} to ${e.x},${e.z} (${way.looked} looks)`) }
      }
      const q = round && landLay.legOn(me, round.way, top)
      if (q) { aim = { x: q.x, y: aim.y, z: q.z }; daim = world.dist2(me, aim) } else round = null
    } else if (legFails) round = null
    let step = Math.min(40, daim)
    // open water on the line ahead: at its edge, cross by boat; before it, walk only as far as the shore (a leg aimed into
    // the sea swam out to its end). No boat that works: a short stretch is swum, a long one is not started.
    // the leg's own heading (a failed leg bends it): the water on THAT line is what this leg would swim - judged every
    // leg, not only on a straight one (a bent 40-block leg aimed out over the sea, swam, and the "no boat" guard never ran
    // because by then the bot was swimming; audit R2, 2026-09-27)
    const ang = Math.atan2(aim.z - me.z, aim.x - me.x) + (legFails === 0 ? 0 : (legFails % 2 ? 1 : -1) * 0.6 * Math.ceil(legFails / 2))
    let strandedSwim = false
    {
      const along = { x: me.x + Math.cos(ang) * daim, y: me.y, z: me.z + Math.sin(ang) * daim }
      const kinds = boat.scanLine(bot, me, along)
      const plan = boat.decideLeg(kinds, { swimming: boat.swimming(bot), step })
      // (while a boat is being made - a walk to the trees inside ensureBoat - only the launch waits: the swim refusal and
      //  the walk to the shore still hold; audit #4)
      if (plan.mode === 'boat' && boatFails < 3 && !boat.busy()) {
        log('move', `${label}: open water ahead (${plan.run}b+ from ${plan.waterAt}b out) - crossing by boat`)
        const r = await crossTo(aim)
        if (r.why === 'stopped') return { ok: false, why: 'stopped' }
        continue
      }
      // no boat (or none that launches) and more water on this heading than a swim: never start swimming it from land -
      // the walk ends here and says why; with no boat the kit wants one (wantBoat) and the tools task makes it (audit #31, R3)
      // (the refusal is not for ever: on a treeless islet no boat can ever be made, and "not swimming it" came back each
      //  leg - the third refusal here in a row, with no tree in sight, swims after all, up to SWIM_LAST_RESORT; audit R3)
      // ...only to a far shore SEEN on the line (the water run ends in land inside the scan, no unloaded column in it), in
      // daylight with the crossing's time left, above the hurt line and fed - never into sea of unknown width at night
      // (the scan stops at 64, so a length cap alone capped nothing; audit A)
      const w0 = plan.waterAt ? plan.waterAt - 1 : -1; const run = w0 < 0 ? '' : kinds.slice(w0).split('l')[0] // (the run decideLeg judged: one rule)
      const shoreSeen = w0 >= 0 && kinds.indexOf('l', w0) > w0 && !run.includes('?')
      const fit = world.phase(bot) === 'day' && world.ticksUntilNight(bot) > run.length * 20 + 1200 && bot.health > (reflexRef && reflexRef.hurtLine ? reflexRef.hurtLine() : 9) && bot.food > 6
      const stranded = plan.mode === 'boat' && boatFails >= 3 && shoreSeen && fit && strandedAt(bot) >= 2 && !world.findBlocks(bot, /_log$/, { maxDistance: 32, count: 1 }).length
      strandedSwim = stranded
      if (stranded) log('move', `${label}: no boat and no tree to make one here - swimming the ${plan.run}b+ to the far shore as the last resort`)
      if (!stranded && plan.mode === 'boat' && boatFails >= 3 && plan.run > SWIM_MAX && !boat.swimming(bot)) {
        noteStranded(bot)
        const noBoat = !boat.boatItem(bot) // (boat.js's one rule: a bamboo raft is a boat too - audit #7)
        // (A BOAT THAT WILL NOT LAUNCH HERE goes to another shore, as a player carries it along the bank: the failures are this shore's, kept from one walk to the next, and each new
        //  walk home was refused in the same step - nothing but some other errand would have moved the body, 2026-12-24 15:13; audit)
        if (!noBoat && shores.length < 2) {
          const s = await boat.otherShore(bot, boatFailAt || me, target, shores)
          if (s) {
            shores.push(s); log('move', `${label}: the boat keeps failing to launch here - to another shore at ${fmt(s)}, ${Math.round(world.dist2(me, s))}b along`)
            const r = await goTo(bot, new goals.GoalBlock(s.x, s.y, s.z), { timeoutMs: 60000, stuckMs: 8000, dig: true, place: false, label: 'to another shore', shouldStop }) // (dig: out of the night's hole)
            if (!r.ok && !isVerdict(r)) return r
            continue
          }
        }
        log('move', `${label}: ${plan.run}b+ of open water on this heading and ${noBoat ? 'no boat' : 'the boat keeps failing to launch here'} - not swimming it`)
        if (noBoat) require('./memory').set('wantBoat', true)
        shoreFail = null // (the other shores are asked too: kept, the next walk would be refused in the same step, and the one after it)
        return { ok: false, why: noBoat ? 'no boat for open water' : 'boat launches failing' }
      }
      if (plan.toShore) step = plan.legLen // (walk only as far as the shore either way)
    }
    let lx = Math.round(me.x + Math.cos(ang) * step)
    let lz = Math.round(me.z + Math.sin(ang) * step)
    // from land a leg never ENDS in water: the end is drawn back along the heading to the last land (the backstop under
    // decideLeg - a leg end over the sea is a swim goal; audit B1)
    if (!boat.swimming(bot) && !bot.vehicle && !strandedSwim) { // (the last-resort swim is the one leg that ends in water: B)
      for (let k = Math.round(step); k >= 2; k--) {
        const x = Math.round(me.x + Math.cos(ang) * k); const z = Math.round(me.z + Math.sin(ang) * k)
        const g0 = world.groundY(bot, x, z, Math.floor(me.y) + 30)
        if (g0 == null || !world.isWaterBlock(world.at(bot, x, g0, z))) { lx = x; lz = z; break }
      }
    }
    // (never inside the build or a remembered trap: legPoint)
    { let box = null; try { const j = require('./build').getJob(); box = j && j.box } catch {}
      const traps = (require('./memory').get().trapCells || []).filter(t => t.day != null && trapLive(bot, t))
      const lp = legPoint(me, lx, lz, aim, box, traps)
      if (lp.moved) { if (legSaid !== lp.moved + lp.x + lp.z) { legSaid = lp.moved + lp.x + lp.z; log('move', `${label}: the leg goes ${lp.moved} - to ${lp.x},${lp.z}`) } lx = lp.x; lz = lp.z } }
    // aim at the SURFACE of the leg point when we can see it: an x/z-only goal lets the planner route
    // through caves and come up under the destination
    const gy = world.groundY(bot, lx, lz, Math.floor(me.y) + 30)
    // (a leg ending at the target's own column aims at the target: its "surface" there can be a roof over it - home's leg
    //  aimed at the safehouse roof, the planner climbed at the shut door and the walk stalled 45s on the step, 2026-10-06)
    const atTarget = !anyY && target.y != null && Math.hypot(lx - target.x, lz - target.z) <= 4
    const legGoal = atTarget ? new goals.GoalNear(target.x, target.y, target.z, range) : (gy != null && !world.isWaterBlock(world.at(bot, lx, gy, lz))) ? new goals.GoalNear(lx, gy + 1, lz, 4) : new goals.GoalNearXZ(lx, lz, 4)
    const edges0 = reflexRef && reflexRef.edgeStops ? reflexRef.edgeStops() : 0
    const r = await goTo(bot, legGoal, { timeoutMs: 45000, stuckMs: 10000, label: label + ' leg', shouldStop })
    const edged = !!(reflexRef && reflexRef.edgeStops) && reflexRef.edgeStops() > edges0
    // (new ground in view: note the sand, gravel and clay along the way - in the background)
    try { require('./gather').survey(bot) } catch {}
    const moved = world.dist2(bot.entity.position, me)
    // (a leg that "arrived" without moving is no progress: at a shore the leg shrank to the water's edge 3 blocks off,
    //  already inside its goal - "arrived" twelve times a minute, legFails never rose, no swim or other heading was
    //  tried, and the loop starved the process into a restart, 2026-09-26)
    if (r.ok && moved >= 2) { legFails = 0; stranded = { at: null, n: 0 }; continue } // (a leg that got somewhere: not stranded)
    if (r.ok) { if (++legFails >= 6) { log('move', `${label}: no headway ${Math.round(dxz)}b short at ${fmt(bot.entity.position)}`); return { ok: false, why: 'stuck: no headway' } } continue }
    if (r.why === 'died' || r.why === 'stopped') return r
    // (a leg that failed against a drop the edge guard refused: the ground says not this way - bend the heading, even
    //  after progress. "Partial progress" reset the count and the next leg went at the same cliff; the bot fell 17
    //  blocks 1.2s into it, 2026-09-28)
    if (edged) {
      if (++legFails >= 6) { log('move', `${label}: stuck ${Math.round(dxz)}b short at ${fmt(bot.entity.position)} (drops every way)`); return { ok: false, why: 'stuck: drops' } }
      log('move', `${label}: the way on ends at a drop - bending the heading`)
      continue
    }
    // (partial progress is progress - TO NEW GROUND: to and fro between two dead ends 15 apart each failed leg had "moved", the count never rose and the heading
    //  never bent, 2026-12-23 13:14)
    { const h = bot.entity.position; const been = ends.some(e => world.dist2(e, h) < 8); ends.push({ x: h.x, z: h.z }); if (moved > 8 && !been) { legFails = 0; continue } }
    // (a leg failed from inside a build's footprint below its floor - the hollow, a pit: the planner never plans the tower
    //  out, and leg after leg from cells a step apart never trips the same-cell climb; circled three minutes under the
    //  castle, 2026-09-29. The climb straight out, then the legs go on; audit)
    if (isVerdict(r)) {
      const fp = bot.entity.position.floored()
      if (underFloorAt(fp)) { log('move', `${label}: no walk out from below the build's floor - climbing out`); await escapeUp(bot).catch(() => false) } // (and the failed leg still counts: six and the walk ends)
    }
    if (++legFails >= 6) { log('move', `${label}: stuck ${Math.round(dxz)}b short at ${fmt(bot.entity.position)} (${r.why})`); return { ok: false, why: 'stuck: ' + r.why } }
  }
  return { ok: false, why: 'timeout' }
}

const refusedNodes = new Map() // "x,y,z" -> until: path nodes whose jump the edge guard refused (reflex.noteJump)
function refuseNode (n, ms = 120000) {
  if (!n || n.x == null) return
  const k = Math.floor(n.x) + ',' + Math.floor(n.y) + ',' + Math.floor(n.z)
  if (refusedNodes.size > 200) { const now = Date.now(); for (const [kk, t] of refusedNodes) if (t < now) refusedNodes.delete(kk) }
  refusedNodes.set(k, Date.now() + ms)
}
module.exports = { dropFrom, takeDrop, roundTheirs, underFloorAt, escOpenedCells, refuseNode, closedDoorAt, buried, legPoint, wayRound, escapeUp, escapeUrgent, isVerdict, stuckPlace, underBuild, underZone, inForeign, crossDoor, goals, bindReflex, bindBot, setZone, setZones, inZone, zones, utilitySpotOK, insideHut, setProtector, isProtected, surface, isUnderground, surfaceYHere, movementsFor, goTo, goNear, travel, stopMoving, runGoal, sleep, fmt, waitReflex }
