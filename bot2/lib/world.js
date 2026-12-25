'use strict'
// Reading the world. Every predicate here answers from blocks the client actually has; an
// unloaded cell (null) is UNKNOWN and callers treat unknown as unsafe.
const { Vec3 } = require('vec3')

let mcData = null
function data (bot) { if (!mcData) mcData = require('minecraft-data')(bot.version); return mcData }

const WATER_RE = /^(water|flowing_water|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/
const LAVA_RE = /^(lava|flowing_lava)$/
// (a big dripleaf: it holds a body half a second, tips, and drops it into the pool it grows in)
const DANGER_FLOOR_RE = /^(big_dripleaf|magma_block|campfire|soul_campfire|fire|soul_fire|sweet_berry_bush|cactus|powder_snow|pointed_dripstone|wither_rose)$/
// (what burns stood on or in - the hot-floor reflex; and what hurts to brush against as well - the diagonal step's corners.
//  One pair of lists for both: they must agree; 2026-09-30 audit)
const HOT_RE = /^(campfire|soul_campfire|magma_block|fire|soul_fire|wither_rose)$/
const CONTACT_HURT_RE = /^(campfire|soul_campfire|magma_block|fire|soul_fire|wither_rose|sweet_berry_bush|cactus)$/
const FALLING_RE = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel|.*concrete_powder)$/
const LOG_RE = /_(log|stem)$/
const LEAF_RE = /_leaves$/
// Natural terrain the bot may dig anywhere outside protected zones. Crafted blocks are never here.
// Not obsidian (a nether portal's frame reads as it; the bot's own quenched obsidian is dug by its ledger, forage.js) and
// not a stripped log or wood (a player's axe work - wild trees are never stripped): any unforced dig - levelling, a
// clearing, the mine's cell, the pathfinder - could take a portal frame or a player's wall (audit R8, 2026-09-27).
// Kept, judged: cobblestone/mossy (the bot's own scaffold and filler and the mine's teardown rely on it; dungeons are
// natural), snow_block/packed_ice/terracotta (generated on peaks, icebergs, badlands), pumpkin/melon (wild patches).
// ONE rule each (the audit found three hand-kept copies of the lantern test and two furniture lists that had drifted):
// a lantern of any metal - never a jack o'lantern or a sea lantern (full blocks); and the bot's furniture and lights,
// never scaffold, never dug in passing
const LANTERN_RE = /^(?!jack_o_|sea_)(\w+_)?lantern$/
const FURNITURE_RE = new RegExp('(chest|furnace|crafting_table|_door|_bed|barrel|torch|smoker|anvil|blast_furnace|loom|lectern|composter)$|' + LANTERN_RE.source)
const NATURAL_RE = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|stone|cobblestone|mossy_cobblestone|deepslate|cobbled_deepslate|tuff|calcite|granite|diorite|andesite|dripstone_block|snow|snow_block|ice|packed_ice|netherrack|soul_sand|soul_soil|basalt|blackstone|terracotta|[a-z_]*_terracotta|.*_ore|raw_[a-z]*_block|amethyst_block|budding_amethyst|moss_block|short_grass|tall_grass|fern|large_fern|dead_bush|leaf_litter|.*_leaves|(?!stripped_)[a-z_]*_log|(?!stripped_)[a-z_]*_wood|mangrove_roots|muddy_mangrove_roots|smooth_basalt|glow_lichen|vine|hanging_roots|big_dripleaf|small_dripleaf|pointed_dripstone|sculk|sculk_vein|infested_.*|dandelion|poppy|.*_tulip|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|allium|blue_orchid|sunflower|lilac|rose_bush|peony|pink_petals|brown_mushroom|red_mushroom|sweet_berry_bush|pumpkin|melon|bamboo|sugar_cane|cactus|seagrass|kelp|kelp_plant|firefly_bush|bush|cactus_flower|short_dry_grass|tall_dry_grass|wildflowers)$/

// A HUGE MUSHROOM'S BLOCK AS IT GREW: its underside shows pores (down false). One laid by hand shows skin there, unless it lies on another of its own - so of a laid stack
// the lowest gives it away. (A mushroom grown with a player's meal reads as wild: no block tells that; audit 318)
const HUGE_MUSHROOM_RE = /^((red|brown)_mushroom_block|mushroom_stem)$/
function grownMushroom (b) { if (!b || !HUGE_MUSHROOM_RE.test(b.name)) return false; try { return String(b.getProperties().down) === 'false' } catch { return false } }
// ...and a cap block of it a body takes from the ground beside it: the whole stack of cap under it grown, its stem close by, and the ground five below it at most (the
// doubled ones stand 9 to 13 tall: a tower of dirt for a third of a mushroom a block)
const CAP_UP = 5
function capFromGround (bot, b) {
  if (!grownMushroom(b)) return false
  const p = b.position; let y = p.y
  for (let c; (c = at(bot, p.x, y - 1, p.z)) && c.name === b.name; y--) if (!grownMushroom(c)) return false
  for (; ; y--) { const c = at(bot, p.x, y - 1, p.z); if (!c || p.y - y > CAP_UP) return false; if (c.boundingBox === 'block' && !LEAF_RE.test(c.name) && c.name !== 'mushroom_stem') break }
  return findBlocks(bot, /^mushroom_stem$/, { maxDistance: 7, count: 1, point: p, filter: grownMushroom }).length > 0
}

function v (x, y, z) { return new Vec3(x, y, z) }
function at (bot, x, y, z) { return bot.blockAt(v(Math.floor(x), Math.floor(y), Math.floor(z))) }
function name (bot, x, y, z) { const b = at(bot, x, y, z); return b ? b.name : null }

// Three questions about water, kept apart (2026-09-27: one predicate for all three made a wild sea pickle - always
// waterlogged - read as "water": the picker filtered it out and act.dig called it dug, so the route died and every reef
// sighting reopened it - a livelock):
//   isLiquidWater - the cell is water and nothing else: nothing there to dig, pick or build against
//   holdsWater    - a block with water in it (waterlogged stairs, a sea pickle, mangrove leaves): a block, AND water
//   isWaterBlock  - water is in the cell, either way: what the body feels (swimming, a fall broken, a hole that floods)
const LIQUID_WATER_RE = /^(water|flowing_water|bubble_column)$/
function isLiquidWater (b) { return !!b && LIQUID_WATER_RE.test(b.name) }
function holdsWater (b) {
  if (!b) return false
  try { const p = b.getProperties(); return !!(p && (p.waterlogged === true || p.waterlogged === 'true')) } catch { return false }
}
function isWaterBlock (b) { return !!b && (WATER_RE.test(b.name) || holdsWater(b)) }
function isLavaBlock (b) { return !!b && LAVA_RE.test(b.name) }
function isSolid (b) { return !!b && b.boundingBox === 'block' && !isWaterBlock(b) && !isLavaBlock(b) }
// An OPEN trapdoor is a plate stood on its edge: the data gives every trapdoor a full block's box, so an open one in the
// castle's floor read as ground - the edge reflex stepped back onto one and the bot fell 4 into the hollow (2026-09-29)
function isOpenTrapdoor (b) {
  if (!b || !/_trapdoor$/.test(b.name)) return false
  try { const p = b.getProperties(); return !!(p && (p.open === true || p.open === 'true')) } catch { return false }
}
// DOES THIS BLOCK HOLD A BODY: solid, no open trapdoor's plate, and a box at all - an OPEN FENCE GATE has none, and the data gives it a full block's name as it
// does the trapdoor: a way's second step was planned on the castle's own open gate, the body went through it into the gate's cell, "not made", and the way of 8 to
// the roof ended at its first block, 2026-12-23 14:25. One rule for the stands, the falls and the ways' floors (no shapes told: by the name, as before)
function holdsBody (b) { return isSolid(b) && !isOpenTrapdoor(b) && !(b.shapes && !b.shapes.length) }
// AN OPEN TRAPDOOR OVER A LADDER IS A LADDER - vanilla since 1.9: open, a ladder right under it, both facing the same way.
// The shaft's hatch, left open while the build goes on (build's hatches), is climbed through as the ladder itself. ONE
// reading: the physics' (prismarine-physics climbableTrapdoor, enabled for 26.x by patch-mc262.js), the planner's
// climbables (move.js) and the walk model's climb (rooms.js)
// (the woods the physics knows - its trapdoorIds: a bamboo, pale oak or copper hatch it does not climb, so neither does any
//  walker here; audit)
const CLIMB_TRAPDOOR_RE = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|crimson|warped)_trapdoor$/
function climbableTrapdoor (b, below) {
  if (!b || !CLIMB_TRAPDOOR_RE.test(b.name) || !isOpenTrapdoor(b) || !below || below.name !== 'ladder') return false
  try { return String(b.getProperties().facing) === String(below.getProperties().facing) } catch { return false }
}
// THE BODY IS ON A CLIMBABLE - the physics' own reading (prismarine-physics isOnLadder, the feet's cell): a ladder, a vine,
// scaffolding, or a hatch climbableTrapdoor reads as one. Held there, not falling: vanilla resets the fall distance on one
const CLIMB_BLOCK_RE = /^(ladder|vine|scaffolding)$/
function climbableAt (bot, x, y, z) { const b = at(bot, x, y, z); if (!b) return false; return CLIMB_BLOCK_RE.test(b.name) || climbableTrapdoor(b, at(bot, x, y - 1, z)) }
// THE PLATE'S EDGE - ONE model for every walker: the planner's steps (move.js) and the way-out search (build.js wayOut).
// An open trapdoor's plate stands on the edge opposite its facing (vanilla's open boxes); an OPEN door's is swung to its
// hinge's side (right: clockwise of its facing, left: counter-clockwise). [dx, dz] of that edge, or null. A closed door is
// no edge here - whoever crosses it opens it (crossDoor). Two copies of the trapdoor rule drifted apart and an open door
// was an edge to one and air to the other: the escape dug the castle's own blocks four times at one doorway, 2026-09-29
const EDGE_VEC = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }
const OPP_F = { north: 'south', south: 'north', east: 'west', west: 'east' }
const CW_F = { north: 'east', east: 'south', south: 'west', west: 'north' }
const CCW_F = { east: 'north', south: 'east', west: 'south', north: 'west' }
function plateEdge (b) {
  if (!b || !/_(trap)?door$/.test(b.name)) return null
  let p = {}; try { p = b.getProperties() || {} } catch { return null }
  if (!(p.open === true || p.open === 'true')) return null
  if (/_trapdoor$/.test(b.name)) return EDGE_VEC[OPP_F[p.facing]] || null
  return EDGE_VEC[(p.hinge === 'right' ? CW_F : CCW_F)[p.facing]] || null
}
function isAirish (b) { return !!b && b.boundingBox === 'empty' && !isWaterBlock(b) && !isLavaBlock(b) }
// A cell the BODY can stand in: air, or a climbable with a thin box (a ladder, vines) - the ladder's box sits against the
// block it hangs on, so no plate edge is crossed there (plateEdge needs no entry). Stand tests only (standable, the room
// model's passable) - never isAirish itself: holes, drops and the escape's air tests must still read a ladder as it is.
// Read as solid, a castle ladder beside a door made the door's side "nowhere to stand": the pocket's one exit refused,
// escape after escape out through the castle's own wall, 2026-09-30; audit
const CLIMBABLE_RE = /^(ladder|vine|weeping_vines|weeping_vines_plant|twisting_vines|twisting_vines_plant|cave_vines|cave_vines_plant)$/
function bodyPassable (b) { return isAirish(b) || (!!b && CLIMBABLE_RE.test(b.name)) }

// A fall of more than this many blocks hurts (vanilla: damage = distance - 3). The pathfinder's maxDropDown and the
// body's edge guard both read it: one number for "a drop the body may take".
const SAFE_DROP = 3
// How far the body would fall stepping into column (x,z) with its feet at y: the air cells under the feet down to the
// first floor. Water under us breaks a fall (0); a wall at the feet is no drop (0); lava or unloaded ground is a
// drop without end (Infinity - unknown is unsafe). Water under us breaks a fall.
function dropAt (bot, x, y, z, max = 32) {
  const feet = at(bot, x, y, z)
  if (!feet) return Infinity
  if (holdsBody(feet) || isWaterBlock(feet)) return 0
  for (let k = 0; k <= max; k++) {
    const b = at(bot, x, y - 1 - k, z)
    if (!b || isLavaBlock(b)) return Infinity
    if (isWaterBlock(b)) return 0 // (landing in water of any depth takes no fall damage)
    if (holdsBody(b)) return k
  }
  return Infinity
}

// THE FLOOR'S REAL TOP, in its own cell: a full block 1, a bottom slab 0.5, a carpet 0.06, a fence, a wall or a closed
// gate 1.5 (its collision shapes' highest point). The body stands on it - so its eye is at the cell's y - 1 + top + 1.62,
// and on a 1.5 floor its head reaches y + 2.3: a third clear cell. One rule for every stand and the walk model (a pour's
// stand had it alone, d50e251): a closed spruce fence gate's top was taken for a full floor, the cluster stand on it was
// walked at and never reached - stuck, a break-out, a trap of 7 cells, 2026-10-07
function floorTop (b) {
  if (!b) return 1
  const sh = b.shapes
  if (sh && sh.length) return Math.max(...sh.map(q => q[4]))
  return isSolid(b) ? 1 : 0
}
// A FLOOR A FINGER THICK - a carpet: the body on it is one place with two cells, the carpet's own (its feet are there) and the
// one over it (the stand's name, standable's and the planner's start). A step from the upper cell asked for the head room of
// a body a block higher than it is: on the carpet of a tower room, a slab over the next cell, "no way out" beside an open
// door and two finished cells broken, 2026-12-22 22:13. The steps of both cells are the steps from it: rooms.walkModel, move's planner
function thinFloor (b) { return !!b && isSolid(b) && floorTop(b) < 0.1 }
// the eye's height standing at feet cell p (on whatever floor is under it)
function eyeAt (bot, p) { return p.y - 1 + floorTop(at(bot, p.x, p.y - 1, p.z)) + 1.62 }
// EVERY HEIGHT THE EYE CAN BE AT standing in feet cell p: one on a level floor; on a floor of two heights - a stair: its low
// step and its high one - both, low first. A walk that ends "in the cell" ends on either: the stand for a trapdoor five up
// was a bottom stair, in reach from its high step (4.04) and not from its low one (4.41) - the body came to rest on the low
// one after a 237-cell walk, 76s, and the cell and three round it rested, 2026-11-14 21:41. A reach that must hold reads all
function eyesAt (bot, p) {
  const b = at(bot, p.x, p.y - 1, p.z); const hi = floorTop(b); let lo = hi
  const sh = b && b.shapes; if (sh && sh.length > 1) lo = Math.min(...sh.map(q => q[4]))
  const y0 = p.y - 1 + 1.62
  return lo < hi - 0.01 ? [y0 + lo, y0 + hi] : [y0 + hi]
}
// Can a player stand with feet at (x,y,z)? Solid, non-hazard floor; two clear cells.
// (the floor as THE PLANNER that walks the legs has it - mineflayer-pathfinder's physical floor: never a block over a block
//  high (its "fences": a fence, a wall, a fence gate - never a floor to it at all), and never a door (walked through,
//  so no floor: the legs' movements). Stood on here, about 75 of the castle's walk-model steps were steps the planner refuses -
//  wall and fence tops, the top of a doorway's door; castlewalktest.js, 2026-10-07)
function standable (bot, x, y, z) {
  const floor = at(bot, x, y - 1, z)
  const feet = at(bot, x, y, z)
  const head = at(bot, x, y + 1, z)
  if (!floor || !feet || !head) return false
  if (!holdsBody(floor) || DANGER_FLOOR_RE.test(floor.name) || /_door$/.test(floor.name)) return false
  if (!bodyPassable(feet) || !bodyPassable(head)) return false
  if (floorTop(floor) > 1.01) return false
  return true
}

// A LIT FIRE: HOT_RE, and a campfire put out burns nothing (unknown state: lit)
function campfireLit (b) { try { const v = b.getProperties().lit; return v === true || v === 'true' } catch { return true } }
function hotBlock (b) { return !!b && HOT_RE.test(b.name) && !(/campfire$/.test(b.name) && !campfireLit(b)) }
// WHAT BURNS A BODY IN THIS CELL: a hot block in the feet cell itself, or the one under it - only when the feet cell's block
// HOLDS the body: its top at the feet. A lit campfire under a SHUT TRAPDOOR is the castle's chimney: the body stands on the
// trapdoor 0.75 over the fire's top, unburnt - read as "standing on campfire", the hot reflex stepped it off onto the next
// chimney and the lip reflex put it back, two minutes at hp 20, 2026-10-07 15:38. A box that does not hold the body (a ladder,
// an open trapdoor's plate, a pane's or bars' edge, a gate wedged beside us: its top is not at the feet) leaves the block under
// it in play - magma under a ladder burns (audit). `feet`: the body's own y when it is there; a stand weighed (the reflex's
// targets, the planner's nodes) rests on the feet block's top when that is a floor under a full block high, else on the cell's
// bottom. Null: nothing burns there. (Here, not in reflex.js: the planner's cost reads it too - one predicate, no cycle)
function burnsAt (bot, x, y, z, feet = null) {
  const here = at(bot, x, y, z)
  if (hotBlock(here)) return here
  if (here && here.boundingBox === 'block') {
    const top = floorTop(here)
    const rest = feet != null ? feet : (isSolid(here) && !isOpenTrapdoor(here) && top < 1 ? y + top : y)
    if (Math.abs(y + top - rest) <= 0.01) return null
  }
  const under = at(bot, x, y - 1, z)
  return hotBlock(under) ? under : null
}

function feetPos (bot) { return bot.entity.position.floored() }
// THE CELL THE BODY STANDS IN, as the pathfinder reckons it (its start node, mineflayer-pathfinder index.js:84): on a
// bottom slab, a stair, a path block the feet are inside the block's own cell - floored, one below the stand every plan
// and every stand search names. Arrival judged on the floored cell never came: the legs ended "1.0b short" right under
// their stand and the walks timed out with the body already there (24% of the failing stands had a slab or stair floor,
// 2026-10-03 analysis)
// (AND THE BLOCK IS WHAT THE FEET ARE ON: a top of its own at their height, or some of it under the body's middle. An open door is a plate at the cell's
//  edge - a pace over the doorway's sill with the feet still on the carpet beside it, 0.06 up, the cell read one too high and every step into that doorway
//  "not made": the first step of eight ways to the castle's top, 5s each, none begun, 2026-12-23 12:48)
function standCell (bot) {
  const p = bot.entity.position; const f = p.floored(); const b = at(bot, p.x, p.y, p.z)
  const dy = p.y - f.y
  if (b && dy > 0.001 && bot.entity.onGround && b.boundingBox !== 'empty' && (b.shapes || []).some(s => Math.abs(dy - s[4]) < 0.01 || (s[4] <= dy + 0.01 && p.x - f.x >= s[0] && p.x - f.x <= s[3] && p.z - f.z >= s[2] && p.z - f.z <= s[5]))) f.y += 1
  return f
}
// WHAT HAS CLOSED ON THE BODY: a block whose box lies across the standing body. Nothing walks into one - a leaf, a hatch, a sliding block shut on it - and the server lays
// the body flat under it, 0.6 high, its eyes at 0.4, and refuses each move up. A big dripleaf let the body through into a one-block pool and closed over it: stood up by its
// own reading, the head over the water, it lay in it for 25s and drowned with the clock never started, 2026-12-23 22:21. (a hair inside the box: what it leans on is no lid)
const FLAT_EYE = 0.4
function lidOn (bot) {
  const p = bot.entity.position; const y0 = p.y + 0.6; const y1 = p.y + 1.79
  for (let y = Math.floor(p.y); y <= Math.floor(y1); y++) for (const x of new Set([Math.floor(p.x - 0.29), Math.floor(p.x + 0.29)])) for (const z of new Set([Math.floor(p.z - 0.29), Math.floor(p.z + 0.29)])) {
    const b = at(bot, x, y, z); if (!b || b.boundingBox === 'empty') continue
    if ((b.shapes || []).some(s => p.x + 0.29 > x + s[0] && p.x - 0.29 < x + s[3] && p.z + 0.29 > z + s[2] && p.z - 0.29 < z + s[5] && y1 > y + s[1] && y0 < y + s[4])) return b
  }
  return null
}
// (asked every physics tick: the lid only where the flat body's eyes would be in water - on land the standing eye's word is the same or drier; audit)
// (AND WHERE THE SERVER ITSELF HAS THE BODY LYING FLAT - its own word, the pose it sends: under the hull of our own boat, no block a lid, the standing eye was dry and the flat one not. The air
//  clock never ran, no row knew, and the bot drowned in 25 seconds, 2026-12-24 14:54. Seated in a boat the head is out whatever was sent last)
function liesFlat (bot) {
  const e = bot.entity; if (!e || !e.metadata || bot.vehicle) return false
  const i = ((data(bot).entitiesByName.player || {}).metadataKeys || []).indexOf('pose')
  return Number(e.metadata[i < 0 ? 6 : i]) === 3 // (3: swimming, crawling)
}
function eyeBlock (bot) { const p = bot.entity.position; const low = at(bot, p.x, p.y + FLAT_EYE, p.z); return isWaterBlock(low) && (liesFlat(bot) || lidOn(bot)) ? low : at(bot, p.x, p.y + 1.62, p.z) }
function headInWater (bot) { return isWaterBlock(eyeBlock(bot)) }
function feetInWater (bot) { const p = bot.entity.position; return isWaterBlock(at(bot, p.x, p.y, p.z)) }
// (THE WHOLE BODY'S BOX, up to the lava's own top: the server burns whatever part of it is in. Asked of the column under its middle alone, the bot stood on
//  clean grass with a shoulder 0.23 into the lava beside it - and the walk, whose steps are each refused in lava, let every key go: 20 to 0 in six seconds
//  with no row knowing, 2026-12-24 03:44)
const lavaTop = b => { const l = Number(b.metadata) || 0; return b.position.y + (l >= 8 ? 1 : (8 - l) / 9) }
// THE BODY IS ALIGHT: the server's own word for it, the first bit of an entity's shared flags
function onFire (bot) {
  const e = bot.entity; if (!e || !e.metadata) return false
  const i = ((data(bot).entitiesByName.player || {}).metadataKeys || []).indexOf('shared_flags')
  return !!(Number(e.metadata[i < 0 ? 0 : i] || 0) & 1)
}
function inLava (bot) {
  const p = bot.entity.position; const r = 0.299
  for (let x = Math.floor(p.x - r); x <= Math.floor(p.x + r); x++) for (let z = Math.floor(p.z - r); z <= Math.floor(p.z + r); z++) for (let y = Math.floor(p.y + 0.001); y <= Math.floor(p.y + 1.799); y++) { const b = at(bot, x, y, z); if (isLavaBlock(b) && lavaTop(b) > p.y + 0.001) return true }
  return false
}

function tod (bot) { return bot.time && typeof bot.time.timeOfDay === 'number' ? bot.time.timeOfDay : 6000 }
// ONE definition of the day's phases - every "is it night / dusk / time to stop" asks this.
// (Two thresholds for one idea twice produced a window where a task was chosen and then instantly
// cancelled by its own stop condition.)
//   day   23200..12000  outdoor work
//   dusk  12000..12900  head home, bed down
//   night 12900..23200  mobs spawn
function phase (bot) { const t = tod(bot); if (t >= 12900 && t < 23200) return 'night'; if (t >= 12000 && t < 12900) return 'dusk'; return 'day' }
// DIM: night, or dawn before the sun burns the night's mobs - ONE number for "dawn's over". The director's camp rule said
// "dug in till full light" to 1500 and the bunker came out at 1000: between them, with one hostile about, dug in and climbed
// out three times in 30 seconds, two blocks deeper each time, 2026-11-15 16:25 (the first-day-tick dig-out and its death
// are why dawn waits at all - shelter's morning)
const DAWN_LIGHT = 1500
function dim (bot) { if (phase(bot) !== 'day') return true; const t = tod(bot); return t >= 23000 || t < DAWN_LIGHT }
function isNight (bot) { return phase(bot) === 'night' }
function isDay (bot) { return phase(bot) === 'day' }
function ticksUntilNight (bot) { const t = tod(bot); if (isNight(bot)) return 0; return t < 12900 ? 12900 - t : 24000 - t + 12900 }
// Ticks a walk from a to b takes: along the ground plus the climb (a staircase is a step across for every step up), at a
// little over walking pace for the detours (4.3 b/s, x1.4). HOME_MARGIN: daylight kept in hand on the way (a fight, a
// door, a detour) - clay's turn-back and every day trip's (director.homeByDark) are the same rule.
function walkTicks (a, b) { return (dist2(a, b) + Math.abs(a.y - b.y)) / 4.3 * 20 * 1.4 }
const HOME_MARGIN = 1800
// THE MARGIN GROWS WITH THE WALK HOME: walkTicks is the middle pace of the log's walks (3.07 b/s), the slow quarter goes at 2.4 - 28% longer, and a fixed minute and a half was
// all there was for it: from 700b out a slow walk came home at dusk, and one of three deaths far out that day was at dusk (audit, 2026-12-23). `w`: the walk home's own ticks
const SLOW_WALK = 0.28
function homeMargin (w) { return HOME_MARGIN + SLOW_WALK * w }
function canSleepNow (bot) { const t = tod(bot); return (t >= 12542 && t < 23460) || bot.thunderState > 0 }

// Would opening the cell at pos let lava in, or drop us into it? Lava on any side or over it, or under it one or two
// down. THE rule act.dig refuses by; every planner that queues a dig asks it first, so it never queues one act.dig will
// refuse forever (the farm levelling's lava-side cells, the obsidian ledger's cells over a deep pool - audit, 2026-09-27).
const LAVA_HOLD = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, -2, 0]]
function holdsBackLava (bot, pos) {
  for (const [dx, dy, dz] of LAVA_HOLD) if (isLavaBlock(at(bot, pos.x + dx, pos.y + dy, pos.z + dz))) return true
  return false
}
// Is any lava within r blocks (a cube) of pos?
function lavaNear (bot, pos, r = 2) {
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
    if (isLavaBlock(at(bot, pos.x + dx, pos.y + dy, pos.z + dz))) return true
  }
  return false
}
function waterNear (bot, pos, r = 2, dyMin = -1, dyMax = 1) {
  for (let dx = -r; dx <= r; dx++) for (let dy = dyMin; dy <= dyMax; dy++) for (let dz = -r; dz <= r; dz++) {
    if (isWaterBlock(at(bot, pos.x + dx, pos.y + dy, pos.z + dz))) return true
  }
  return false
}

// Highest solid, non-leaf block in a column (the ground a player walks on), scanning down from
// `fromY`. Returns the Y of the ground block, or null if nothing loaded.
function groundY (bot, x, z, fromY) {
  const top = fromY != null ? fromY : Math.floor(bot.entity.position.y) + 24
  for (let y = top; y > top - 64; y--) {
    const b = at(bot, x, y, z)
    if (!b) return null
    if (isSolid(b) && !LEAF_RE.test(b.name) && !LOG_RE.test(b.name)) return y
    if (isWaterBlock(b)) return y // water surface counts as "ground" for the caller to reject
  }
  return null
}

// Sky above the head? (open to the sky - no solid block for 20 up)
// (throughTrees: a tree - leaves or a branch's log, groundY's own reading - is no roof: "underground" for a grave; the default
//  counts them, as every caller always had)
// (UP TO THE TOP OF THE WORLD: 22 blocks was the whole question, and every cave with a higher roof lay "under the open sky" - a lake at y59 with 50 of hill over it was
//  the nearest open water, and the walk to fill a bucket there dug a shaft 35 down beside home, 2026-12-23 13:57. The sections with nothing in them are passed over)
function skyAbove (bot, x, from, z, throughTrees) {
  x = Math.floor(x); z = Math.floor(z); from = Math.floor(from)
  let col = null; try { col = bot.world.getColumn(x >> 4, z >> 4) } catch {}
  if (!col || !col.sections) return true
  const low = (col.minY != null ? col.minY : (bot.game && bot.game.minY) || 0) >> 4
  for (let i = Math.max(0, (from >> 4) - low); i < col.sections.length; i++) {
    const s = col.sections[i]; if (!s || s.solidBlockCount === 0) continue
    for (let y = Math.max(from, (i + low) << 4); y < (i + low + 1) << 4; y++) { const b = at(bot, x, y, z); if (b && b.boundingBox === 'block' && !(throughTrees && (LEAF_RE.test(b.name) || LOG_RE.test(b.name)))) return false }
  }
  return true
}
function openSky (bot, pos, { throughTrees = false } = {}) {
  for (let y = pos.y + 2; y < pos.y + 22; y++) { const b = at(bot, pos.x, y, pos.z); if (b && b.boundingBox === 'block' && !(throughTrees && (LEAF_RE.test(b.name) || LOG_RE.test(b.name)))) return false }
  return skyAbove(bot, pos.x, pos.y + 22, pos.z, throughTrees)
}

function dist2 (a, b) { const dx = a.x - b.x; const dz = a.z - b.z; return Math.sqrt(dx * dx + dz * dz) }
function dist3 (a, b) { const dx = a.x - b.x; const dy = a.y - b.y; const dz = a.z - b.z; return Math.sqrt(dx * dx + dy * dy + dz * dz) }

function blockIds (bot, re) {
  const md = data(bot)
  return Object.values(md.blocksByName).filter(b => re.test(b.name)).map(b => b.id)
}

// ---- block search ----------------------------------------------------------------------------
// The state ids of the block types a regex names (a section's palette holds state ids, not block ids).
const stateCache = new Map()
function stateIds (bot, re) {
  const key = String(re)
  let s = stateCache.get(key)
  if (!s) {
    s = new Set()
    for (const b of Object.values(data(bot).blocksByName)) if (re.test(b.name)) for (let i = b.minStateId; i <= b.maxStateId; i++) s.add(i)
    stateCache.set(key, s)
  }
  return s
}
// Can this chunk section hold one of `states`? Answered from its palette, never block by block. mineflayer's own
// search knows only the indirect palette: a UNIFORM section (all air, all stone - most of the world) is a
// single-value container with no palette, which it took for the global palette and read all 4096 blocks of - every
// air section in reach. A sand search of radius 128 that found nothing took 4.0s and a filtered water search 4.3s,
// all of it on the event loop: 128 stalls of up to 13s on 2026-09-23, one of them while a zombie killed the bot.
function sectionMay (section, states) {
  if (!section) return states.has(0)
  const d = section.data
  if (d && d.palette == null && d.value !== undefined) return states.has(d.value)
  const pal = section.palette || (d && d.palette)
  if (pal) { for (const s of pal) if (states.has(s)) return true; return false }
  return true // a direct (global-palette) section: it may hold anything
}
// THE block search: sections nearest first, each ruled out by its palette or read raw (state ids, no Block objects);
// a Block is made only for a match, and only to hand to `filter`. A generator, so the same search runs straight
// through (findBlocks) or in slices that give the event loop back (scanBlocks).
function * search (bot, states, { maxDistance, count, point, filter }, stats) {
  const px = Math.floor(point.x); const py = Math.floor(point.y); const pz = Math.floor(point.z)
  const r = maxDistance; const r2 = r * r
  const minY = bot.game.minY; const maxY = minY + bot.game.height - 1
  const secs = []
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v
  for (let cx = (px - r) >> 4; cx <= (px + r) >> 4; cx++) {
    for (let cz = (pz - r) >> 4; cz <= (pz + r) >> 4; cz++) {
      const col = bot.world.getColumn(cx, cz)
      if (!col || !col.sections) continue
      for (let sy = Math.max(minY, py - r) >> 4; sy <= Math.min(maxY, py + r) >> 4; sy++) {
        const nx = clamp(px, cx * 16, cx * 16 + 15) - px; const ny = clamp(py, sy * 16, sy * 16 + 15) - py; const nz = clamp(pz, cz * 16, cz * 16 + 15) - pz
        const d2 = nx * nx + ny * ny + nz * nz
        if (d2 <= r2) secs.push({ col, cx, sy, cz, d2 })
      }
    }
  }
  secs.sort((a, b) => a.d2 - b.d2)
  const found = []
  let sinceYield = 0
  for (const s of secs) {
    // nothing in this section (or any after it) can be nearer than the count-th found
    if (found.length >= count && s.d2 > found[count - 1].d2) break
    stats.sections++
    const section = s.col.sections[s.sy - (minY >> 4)]
    if (!sectionMay(section, states)) continue
    const data = section ? section.data : null
    const bx = s.cx * 16; const by = s.sy * 16; const bz = s.cz * 16
    for (let i = 0; i < 4096; i++) {
      if (!states.has(data ? data.get(i) : 0)) continue
      const x = bx + (i & 15); const y = by + (i >> 8); const z = bz + ((i >> 4) & 15)
      const dx = x - px; const dy = y - py; const dz = z - pz
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 > r2) continue
      const b = bot.blockAt(new Vec3(x, y, z))
      if (!b) continue
      if (filter) {
        stats.judged++
        if (++sinceYield >= 256) { sinceYield = 0; yield }
        if (!b.position || !filter(b)) continue
      }
      found.push({ b, d2 })
    }
    found.sort((a, b) => a.d2 - b.d2)
    if (found.length > count * 4) found.length = count * 4 // (a uniform stone section matches 4096 times)
    yield
  }
  return found.slice(0, count).map(f => f.b)
}
function searchArgs (bot, re, { maxDistance = 48, count = 64, point, filter } = {}) {
  return { maxDistance, count, point: point || bot.entity.position, filter }
}
function noteSlow (re, o, stats, n, ms, sliced) {
  // a scan on the event loop stops the reflexes and the keep-alives while it runs: name the slow ones
  if (ms > (sliced ? 2000 : 150)) require('./log').log('lag', `${sliced ? 'scanBlocks' : 'findBlocks'} ${re} r${o.maxDistance}: ${n} found in ${ms}ms (${stats.sections} sections, ${stats.judged} judged)`)
}
// How far the bot can see: out to the furthest chunk column the client holds (the server's view distance, whatever it
// is set to), from where we stand - never less than a search's usual 64.
function sightReach (bot) {
  let far = 0
  try {
    const me = bot.entity.position
    const cols = bot.world.getColumns ? bot.world.getColumns() : []
    for (const c of cols) {
      const cx = (c.chunkX != null ? c.chunkX : c.x) * 16 + 8; const cz = (c.chunkZ != null ? c.chunkZ : c.z) * 16 + 8
      const d = Math.hypot(cx - me.x, cz - me.z)
      if (d > far) far = d
    }
  } catch {}
  return Math.max(64, Math.floor(far))
}
// Nearest blocks by name regex, nearest first, straight through. For searches that are cheap by construction (a
// small radius, no heavy filter); anything big goes through scanBlocks.
function findBlocks (bot, re, opts = {}) {
  const states = stateIds(bot, re)
  if (!states.size) return []
  const o = searchArgs(bot, re, opts)
  const stats = { sections: 0, judged: 0 }
  const t0 = Date.now()
  const it = search(bot, states, o, stats)
  let r; while (!(r = it.next()).done);
  noteSlow(re, o, stats, r.value.length, Date.now() - t0, false)
  return r.value
}
// The same search in slices of a few ms, the event loop given back between them (the reflex runs every 200ms; a
// physics tick every 50). For big radii and filters that read the world around each match.
const SLICE_MS = 8
async function scanBlocks (bot, re, opts = {}) {
  const states = stateIds(bot, re)
  if (!states.size) return []
  const o = searchArgs(bot, re, opts)
  const stats = { sections: 0, judged: 0 }
  const t0 = Date.now()
  const it = search(bot, states, o, stats)
  let slice = Date.now()
  for (;;) {
    const r = it.next()
    if (r.done) { noteSlow(re, o, stats, r.value.length, Date.now() - t0, true); return r.value }
    if (Date.now() - slice >= SLICE_MS) { await new Promise(resolve => setImmediate(resolve)); slice = Date.now() }
  }
}

// Does the block show to open air under the sky (a cliff face, a cave mouth - not the dark of a cave)? Air beside or
// over it with nothing solid above that air for 20 blocks. (Not the light level: this client's sky light reads 0 even
// for ore at the surface beside home.)
function skyLitFace (bot, p) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]) {
    const x = p.x + dx; const y0 = p.y + dy; const z = p.z + dz
    const b = at(bot, x, y0, z)
    if (!b || !isAirish(b)) continue
    let open = true
    for (let y = y0 + 1; y <= y0 + 20 && open; y++) { const c = at(bot, x, y, z); if (c && c.boundingBox === 'block') open = false }
    if (open) return true
  }
  return false
}
function hasAirNeighbour (bot, p) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const b = at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (b && isAirish(b)) return true
  }
  return false
}

module.exports = { standCell, holdsBody, isOpenTrapdoor, climbableTrapdoor, climbableAt, plateEdge, LANTERN_RE, FURNITURE_RE, walkTicks, HOME_MARGIN, homeMargin, SAFE_DROP, dropAt,
  data, v, at, name, isWaterBlock, isLiquidWater, holdsWater, isLavaBlock, isSolid, isAirish, standable, floorTop, thinFloor, eyeAt, eyesAt, feetPos, eyeBlock,
  headInWater, lidOn, feetInWater, inLava, onFire, tod, phase, dim, DAWN_LIGHT, isNight, isDay, ticksUntilNight, canSleepNow, lavaNear, holdsBackLava, waterNear,
  groundY, openSky, dist2, dist3, blockIds, findBlocks, scanBlocks, stateIds, sectionMay, sightReach, hasAirNeighbour, skyLitFace,
  bodyPassable, CLIMBABLE_RE, WATER_RE, LAVA_RE, LOG_RE, LEAF_RE, NATURAL_RE, grownMushroom, capFromGround, FALLING_RE, DANGER_FLOOR_RE, HOT_RE, CONTACT_HURT_RE, hotBlock, burnsAt
}
