'use strict'
// THE DIRECTOR - one loop, one decision at a time, re-read from the world every cycle.
// Survival reflexes preempt everything (reflex.js). Below that, the first task whose condition
// holds wins. No timers stand in for conditions; every decision logs why.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const day = require('./day')
const reflex = require('./reflex')
const { log } = require('./log')
const craft = require('./craft')
const base = require('./base')
const food = require('./food')
const shelter = require('./shelter')
const smelt = require('./smelt')
const build = require('./build')
const mining = require('./mining')
const gather = require('./gather')
const graves = require('./graves')
const control = require('./control')
const farm = require('./farm')
const hut = require('./hut')
const lights = require('./lights')
const mats = require('./materials')
const clay = require('./clay')
const forage = require('./forage')
const boat = require('./boat')
const orchard = require('./orchard')
const pen = require('./pen')
const canefarm = require('./canefarm')
const cactusfarm = require('./cactusfarm')
const litter = require('./litter')
const foreign = require('./foreign')
let litterSeeded = false // (the pillars from before the ledger: looked for once a run, once the orchard's zone is set)
// (before EITHER tidy rung counts: called from the castle's-gap rung only, it never ran - the castle always has work, and
//  the tidies came from the before-the-castle rung; the stairs the operator asked about stood on, forgotten, 2026-09-30)
function seedLitter () { const j = build.getJob(); if (!litterSeeded && orchard.orchard() && j && j.foundation) { litterSeeded = true; litter.seed(bot) } }
const LITTER_BATCH = 8
let steerSaid = null // (the wait-without-raw line, once per item)
let steerProbeSaid = null // (the steer probe's line, once per waited item and pick)
const strayMiss = mem.persistedMap('strayMiss') // (a stray build block that would not come up: key -> { n, day })
let siteTidyAsked = 0 // (when the site's scaffold was last counted for the day's teardown)
// NOTHING LEFT A ROUND COULD DO: the last step set nothing, all it needs is in the pack or the chests, nothing is in a furnace. The round began again every few minutes all the same - 0 placed,
// "did not succeed", eight times in ten minutes over a roof's last five blocks, and nobody was told what was wrong with them, 2026-12-25. Said once, by cell and reason; the build is offered
// again when that can have changed: a cell's rest is over, one was set or lost, another build (build.wokeSince)
let standing = null; let standingSaid = ''
function standsStill (name) {
  const need = (build.cachedStatus(bot) || {}).need || {}
  if (!Object.entries(need).every(([it, n]) => countOf(it) + base.bankCount(it) >= n)) return false
  const l = build.leftNow(bot); if (!l || !l.cells.length || !l.cells.some(c => c.rests) || l.cells.some(c => c.open)) return false // (none resting: nothing would ever wake it. One that does not rest and could go in now: the step ended for another reason, the next one sets it; audit)
  standing = l
  const say = l.cells.map(c => c.k + c.why).join('|')
  if (say !== standingSaid) { standingSaid = say; log('dir', `${name}: ${l.cells.length} block${l.cells.length > 1 ? 's' : ''} left that I cannot set, and nothing to fetch for them - ${l.cells.slice(0, 8).map(c => `${c.name} at ${c.k}: ${c.why}`).join('; ')}${l.cells.length > 8 ? `; and ${l.cells.length - 8} more` : ''}. Tried again as each one's rest ends (the next in ${Math.ceil(build.restsFor(l) / 60000)} min)`) }
  return true
}
function stoodStill () { if (standing && build.wokeSince(bot, standing)) standing = null; return !!standing }
let noPickDay = null // (the day a castle round last found nothing to gather that fits: from then on the day has room for the site's teardown)
let gapTidyDay = null // (the day the teardown was first asked in that room: not held by the morning's count)
let idleTidyAsked = 0 // (and for an idle hour's: the same 5-minute bound on the site diff)
const LITTER_CAP = 48 // (our own blocks standing round home past which the tidy goes before the castle)

// Hunt an animal that is right here when the pack is low on food - a player does not walk past a
// cow with nothing to eat. Bounded to animals within 20 blocks and ~25 seconds.
async function opportunisticHunt () {
  if (inv.foodPoints(bot) + inv.rawFoodCount(bot) * 6 >= 30) return
  if (world.isNight(bot) || reflex.active()) return
  const list = food.animals(bot, food.FOOD_ANIMALS, 20)
  const pick = food.huntable ? food.huntable(bot, list, 'beef')[0] : null
  if (!pick) return
  log('dir', `a ${pick.name} ${Math.round(pick.position.distanceTo(bot.entity.position))}b away and little food - hunting it`)
  await food.killAnimal(bot, pick, { maxMs: 25000 })
}

let bot = null
let paused = false
let bootReady = false // (the boot's build load and base heal done: a movebase before it raced the load, 2026-10-06 audit)
let current = null // {name, why, since}
let override = null // operator-forced task name
let lastDecisionKey = ''
let running = false
let lastInstantKey = ''
let instantRepeats = 0
const failures = {} // task -> {n, at} consecutive failures (a failed task yields to others)

function nightSoon () { return world.phase(bot) !== 'day' }
// Regeneration is on the cards: the food bar is there, or we carry food to put it there (the reflex eats when hurt).
// A mob on the surface - at or over the top ground of its column (leaves and logs are not ground): what can walk to
// the door or shoot at it. One in the caves under the mountain is not: cave skeletons 17-24 blocks off kept the bot
// in the safehouse a whole morning, in daylight, the build standing still (2026-09-26).
const onSurface = e => reflex.onSurface(e) // (one rule: reflex.js - the door seal asks the same question)
// THE FOOD STOCK: every good food in the pack and the bank, in food points, the wheat as the bread it makes - the one measure
// the farm's work is judged by. Counted in bread alone, 130 points of cooked food in the pack read as "bread short": the farm
// re-planted ONE cell a round, four times in three minutes, a 2-minute seed walk for one cell, and harvested 0-3 plants,
// a chore a round in the build's daylight, 2026-10-07. (32 bread's worth, as before)
const FOOD_WANTED = 32 * 5
function foodStock () {
  const md = world.data(bot); const pts = n => { const f = md.foodsByName && md.foodsByName[n]; return f ? f.foodPoints : 3 }
  let p = 0; for (const n of inv.GOOD_FOOD) { const k = inv.count(bot, n) + base.bankCount(n); if (k) p += k * pts(n) }
  return p + Math.floor((inv.count(bot, 'wheat') + base.bankCount('wheat')) / 3) * pts('bread')
}
function canHeal () { return bot.food >= inv.REGEN_FOOD || inv.foodItems(bot, { hurt: true }).length > 0 }
// At the reflex's hurt line with a way to heal: whatever we are out doing ends here (two deaths on 2026-09-23 began
// with a trip started or carried on at hp 9-13, unarmoured, into a skeleton)
function tooHurt () { return bot.health <= reflex.hurtLine() && canHeal() }
// Home by dark: a day trip ends while the daylight left still covers the walk home (and the climb out of the mine) - the
// dusk stop alone ended mining trips 100 blocks out and 100 down at dusk and the walk home was in the dark: two skeleton
// deaths on the way in a night (2026-09-25). The same rule as clay's turn-back (world.walkTicks + HOME_MARGIN).
const DAYLIGHT_TICKS = 12000 // (tod 0..12000: the working day)
function homeByDark () {
  const h = mem.get().home
  if (!h || !bot.entity || world.phase(bot) !== 'day') return false
  const walk = world.walkTicks(bot.entity.position, h)
  // further out than half a day's walk is no day trip: the night is spent out whatever we do, the bunker covers it.
  // Respawned 2200 blocks out, every task stopped the moment it began - no tools, no food - and the bot walked the
  // whole way unarmed at half health into a river of drowned (2026-09-27)
  if (walk > DAYLIGHT_TICKS / 2) return false
  // (already home - a few steps off - there is no walk to be caught out on: the margin for the way home cut the day's last
  //  1800 ticks at the farm's own edge, and every chore chosen then stopped the moment it began - the farm, the yard,
  //  four times over, 2026-09-28. The dusk stop ends them when the evening comes)
  if (world.dist3(bot.entity.position, h) < 24) return false
  // (a short walk - the build site next door - needs no margin cut from the day: the dusk rule walks the bot to its bed from
  //  anywhere within 200. The margin's 1800 ticks are for the long ways home, a mine's climb: at the site 47b off they
  //  ended the castle's day 105s early, of a 600s working day, 2026-09-28)
  if (world.dist3(bot.entity.position, h) < 64) return false
  return world.ticksUntilNight(bot) < walk + world.homeMargin(walk)
}
let taskCancelled = () => false
// (at the hurt line a day trip stops whether or not food is at hand: tooHurt's "and can heal" let an iron trip walk on at hp 5
//  with nothing to eat into the skeletons at the mine's mouth - dead, 2026-10-02. With no food, the director's food rule
//  is the answer, never the trip)
// the day's last stretch: the walk home starts here, and at home the build's prep (one number for both)
const EVENING = 10500
// (a hostile about home on the surface, as the hideout reads it - bats aside: the evening's prep stops for it)
function prepThreat () { return reflex.hostiles(16).some(h => h.e.name !== 'bat' && Math.abs(h.e.position.y - bot.entity.position.y) < 6) }
// the pen's jobs done at home in a minute (pen.work kinds); the rest are trips
const PEN_SHORT = new Set(['gate', 'clear', 'floor', 'shear', 'breed', 'cull'])
// the build's band itself waits on wool (or a carpet or bed made of it): the pen's trips are the build's then
function woolHolds () { const w = mem.get().buildWaiting; return !!w && /_wool$|_carpet$|_bed$/.test(w) }
// THE NIGHT FOR THE WEBS: string is only ever a part of a thing - looms, candles - and its webs hang a long tunnel off the mine: no trip of a day's
// pace, and the night is slept away beside it. Fit for a fight underground, as the spider night asks
// A NIGHT AT HOME WITH WORK IN IT, and the daylight an expedition wants before it gives that night up: half a day's. The one for 3 mushrooms left at tod 10140, walked 90s, camped 240 blocks out
// and let the 21 cobwebs by the mine be, for a build that waits on string, 2026-12-24 08:09
const HALF_DAY = 6450
function nightPays () { return stoneShort() || webNight() || ironNight() || !!deepNight() }
function webNight () { const p = orchardPlan(); return !!p && p.string > 0 && mining.websDue() > 0 && bot.health >= 18 && inv.armorPoints(bot) >= 10 && !!inv.bestWeapon(bot) }
// THE NIGHT FOR THE IRON: 207 raw iron short for 130 cells - bars, chains, lanterns - the most of any raw, and the night went to the webs, to the coal, to
// cobblestone or to bed, never to it: its trips were the day's alone, 2026-12-23. As fit as for the webs. A night's worth at a time (IRON_NIGHT: the kit is
// made for what is asked, 30 blocks an ore)
const IRON_NIGHT = 24
// (A NIGHT MINED IS NINE MINUTES A SLEEPER HAS NOT SPENT - dusk to dusk 20 minutes against 11, 2026-12-23. What the last whole one cost a cell is held against the
//  rounds' own pace, as every trip's is: dearer, and the bed has the night, till the building has slowed to it; audit)
// (the night is the gear's: no armour to speak of. Its lot is what the gear wants and no more, and it ends at hp 14, not at the bare hurt line's 9 - two blows; audit)
function gearNight () { return inv.armorPoints(bot) < 10 }
function ironNight () {
  // (or bare for want of that very iron, the shield in hand: armour asked for first, the nights that dig it never came - killed far out,
  //  no iron in the chests, it stood at the mine's face at dusk and climbed 37 up to bed, 2026-12-23 17:14. The shield first, by day,
  //  as the gear's own trip has it: ironTrip)
  if (!(mem.get().mine && bot.health >= 18 && inv.bestWeapon(bot))) return false
  // (and never for the pickaxe alone - its three ingots are a day's trip: with the chest and the head on, this night was slept before; audit)
  if (gearNight()) return inv.hasShield(bot) && gearIronShort(true) > (pickWaits() ? IRON_COST.iron_pickaxe : 0) // (no pace to weigh it against: nothing goes out without it)
  const p = orchardPlan(); if (!(p && p.iron > 0)) return false
  const w = mem.get().ironNightCost; const pace = w ? nightPace(w.job) : null
  return !(pace && w.per > pace)
}
// THE NIGHT FOR THE ORE ONLY AN IRON PICKAXE TAKES - redstone, diamond, gold: 13 redstone held 42 cells of the castle, its band 72 under the mine's own floor, and
// it was a day's trip or none, 2026-12-24. As fit as for the webs, the one that opens the most cells first; what the last such night cost a cell weighed as the iron's is
const DEEP_ORES = Object.keys(craft.GATHER).filter(r => craft.GATHER[r].ore && craft.GATHER[r].tier === 3)
// (a build out of blocks it can place has no pace to weigh a night against, as by day: a trip that came home empty drops the empty rounds, and the last good ones' 12.4s
//  stood again - 3 diamonds at 48.5s refused with nothing to lay; audit)
function nightPace (name) { return buildDry(name, false) ? null : lastPace(name) }
function deepNight () {
  const p = orchardPlan(); if (!p || !p.deepCells || !mem.get().mine || bot.health < 18 || inv.armorPoints(bot) < 10 || !inv.bestWeapon(bot) || inv.toolTier(bot, 'pickaxe') < 3) return null
  let best = null
  for (const r of DEEP_ORES) {
    const cells = p.deepCells[r] || 0; if (!(p[r] > 0) || !cells) continue
    const w = (mem.get().deepNightCost || {})[r]; const pace = w ? nightPace(w.job) : null; if (pace && w.per > pace) continue
    if (!best || cells > best.cells) best = { raw: r, n: p[r], cells }
  }
  return best
}
// (as noteIronNight: a night that dug stairs, was cut short with nothing or ended hurt says nothing of the ore; one that looked and found none is dear)
function noteDeepNight (d, got, secs, was, low) {
  const cs = build.cachedStatus(bot); if (!cs || low || (secs < 120 && !got) || was !== mineAt() || inv.toolTier(bot, 'pickaxe') < 3) return // (nor one its pickaxe wore out on; audit)
  const per = Math.round(secs / (d.cells * Math.min(1, Math.max(1, got) / d.n)) * 10) / 10
  mem.set('deepNightCost', Object.assign({}, mem.get().deepNightCost, { [d.raw]: { job: cs.name, per } })); log('dir', `the night's ${d.raw} came to ~${per}s a cell (${got} in ${Math.round(secs)}s), the last rounds ${(lastPace(cs.name) || 0).toFixed(1)}s a block`)
}
// ONE LOT, AND ON WHILE IT PAYS: the first iron night had its 24 in 65s off four veins and went to bed 204 short - 5s a cell where a block of the castle takes 20 and
// more, 2026-12-23 12:37. What the LAST lot cost a cell is weighed against the rounds' pace at every turn - the seconds since it began, so a tunnel that finds
// nothing grows dear by itself. No pace known, or not whole any more (the known ore lies in open caves): the one lot, as before
// got: the iron so far; marks: [{ t, got }] as it came in; perCell: raw iron a cell of the build takes (pure)
function ironLotPays (marks, got, now, perCell, pace, hp) {
  if (got < IRON_NIGHT) return true
  if (!pace || !perCell || hp <= 14) return false
  const from = marks.filter(q => q.got <= got - IRON_NIGHT).pop() || marks[0]
  return (now - from.t) / 1000 / Math.max(1, got - from.got) * perCell < pace
}
function ironPerCell () {
  const cs = build.cachedStatus(bot); if (!cs) return null
  const tot = mats.planFor(bot, cs.need).raw || {}; const h = (mats.openedBy(bot, cs.need, tot, r => r === 'raw_iron') || {}).raw_iron
  return h && h.cells ? Math.max(1, tot.raw_iron || 0) / h.cells : null
}
// (none for a night that dug stairs or went to another level, was cut short, or ended hurt: that says nothing of the ore)
const mineAt = () => { const m = mem.get().mine; return m ? `${(m.levels || []).length}/${m.active || 0}/${!!m.stairsDone}` : '' }
function noteIronNight (got, secs, was) {
  const cs = build.cachedStatus(bot); if (!cs || (secs < 120 && !got) || was !== mineAt() || bot.health <= reflex.hurtLine()) return
  const pc = ironPerCell(); if (!pc) return
  const per = secs / Math.max(1, got) * pc
  mem.set('ironNightCost', { job: cs.name, per: Math.round(per * 10) / 10 }); log('dir', `the night's iron came to ~${per.toFixed(1)}s a cell (${got} in ${Math.round(secs)}s), the last rounds ${(lastPace(cs.name) || 0).toFixed(1)}s a block`)
}
// the next layers short of cobblestone (raw, through the planner: stone, smooth stone, bricks all come from it) - a stack
function stoneShort () { try { return (mats.planFor(bot, windowNeeds()).raw.cobblestone || 0) >= 64 } catch { return false } }
// A PEN'S SHORT VISIT ENDS BY THE RULE IT BEGAN BY - the day's own end (pen.visitFits), the hurt line, a call: never homeByDark. The cattle's pen
// stands across that rule's 64 blocks from home: begun at tod 10750 and over, the visit was called off as the bot stepped to the paddock's far side -
// culled, and 0, 0 and 2 cows fed on three visits running, the herd 24 to 11, 2026-12-23. (the dusk's walk to the bed is from anywhere within 200)
function penStop (kind) { return PEN_SHORT.has(kind) ? () => taskCancelled() || nightSoon() || bot.health <= reflex.hurtLine() : dayStop }
function dayStop () { return taskCancelled() || dayOver() }
function dayOver () { return nightSoon() || bot.health <= reflex.hurtLine() || homeByDark() }
// A TRIP FITS THE DAY when the walk to its source, the walk home from there and a minute's work all end before the rule
// that calls the bot in: the evening rule (EVENING, a source past the grounds) or the dusk (a source round home). A
// source not yet known is a 96-block search. Every trip the castle round picked at the day's end was ended at once by
// those rules - the pack emptied and the shears taken for an oak_leaves trip four evenings running, the sleep the next
// thing; a 208-block dark oak walk begun at tod 10500 and called home 8s in (2026-10-03)
const TRIP_WORK = 1200
// WHAT STANDS BEFORE THE OBSIDIAN: trips down the mine still to make for its diamond pickaxe - the diamonds, and the iron for the
// pickaxe that takes those. 0: the pickaxe or its diamonds are held
function pickTrips () {
  const n = k => inv.count(bot, k) + base.bankCount(k)
  if (inv.toolTier(bot, 'pickaxe') >= 4 || n('diamond_pickaxe') > 0 || n('diamond') >= 3) return 0
  return inv.toolTier(bot, 'pickaxe') >= 3 || n('iron_pickaxe') > 0 || ironStock() >= 3 ? 1 : 2
}
// A DEEP ORE'S FACE is the bottom of the mine as far as it is dug, and the stairs from there to its band are still to cut: 31 steps took 148s, 2026-12-24 03:08. By the
// cursor of the level last worked, a day's trip for redstone was priced as a walk to y15 and back, 72 over the ore; audit
const DEEP_Y = { raw_gold: -16, diamond: -57, redstone: -57 }; const STAIR_TICKS = 96
function deepFace (raw) {
  const m = mem.get().mine; if (!m || !(raw in DEEP_Y) || inv.armorPoints(bot) < 10 || !(inv.toolTier(bot, 'pickaxe') >= 3 || base.bankCount('iron_pickaxe') > 0)) return null // (as fit as its night, but for the hp: the day's own lines have that)
  const c = mining.levelsOf(m).map(l => l.cursor).filter(Boolean).sort((a, b) => a.y - b.y)[0] || m.entrance; if (!c) return null
  const left = c.y - DEEP_Y[raw]
  return { at: { x: c.x, y: Math.min(c.y, DEEP_Y[raw]), z: c.z }, dig: left > 6 ? left * STAIR_TICKS : 0 }
}
// Where a trip for `raw` goes and its walk there and back in ticks (tripFitsDay's and tripWorth's one reading of it)
function tripWay (raw) {
  const me = bot.entity.position; const home = mem.get().home || me
  // (the mine next to home is the stone and ore's source - unknown, a cobble trip read as a 96-block search; audit A5)
  const m = mem.get().mine; const df = DEEP_ORES.includes(raw) ? deepFace(raw) : null
  const src = (/^(moss_block|(flowering_)?azalea)$/.test(raw) && forage.mossOpen(bot, raw) ? forage.mossBed(bot) || home : null) || // (the moss bed by home grows it, whatever cave is on record)
    (/azalea_leaves$/.test(raw) && forage.gardenOpen(bot, raw) ? home : null) || // (its tree is grown by home: forage.growLeafTree)
    (/^(cobblestone|cobbled_deepslate|raw_iron|coal|granite|diorite|andesite|tuff)$/.test(raw) && m && (m.cursor || m.entrance)) || (df && df.at) || gather.knownResource(forage.spotKey(raw), me, /_log$/.test(raw) ? { maxFromHome: 5000 } : { maxFromHome: forage.knownReach(raw) }) ||
    (/_leaves$/.test(raw) && !/azalea/.test(raw) ? gather.knownResource(raw.replace(/_leaves$/, '_log'), me, { filter: p => !move.inZone(p, 2) }) : null) || // (leaves grow on the trees remembered - the trip's own lead; audit. Not an azalea's: forage.treeHidden)
    (raw === 'ink_sac' ? clay.squidSpots(bot)[0] : null) || // (the squid remembered)
    (raw === 'obsidian' ? gather.knownResource('lava_pool', me, { maxFromHome: 240 }) : null) || // (and the pool: forage.quench)
    (forage.exhausted(raw) ? forage.landLead(raw) : null) // (a plant searched out round home goes to its own land: the day's fit is that walk; audit)
  const out = world.walkTicks({ x: 0, y: 0, z: 0 }, { x: 96, y: 0, z: 0 })
  const back = src ? world.walkTicks(src, home) : world.walkTicks(me, home) + out // (the walk home's own part)
  const dig = df && src === df.at ? df.dig : 0
  return { src, back, dig, walk: src ? world.walkTicks(me, src) + back + dig : back + out }
}
function rawFitsDay (r) { return r !== 'clay_ball' && r !== 'sand' ? tripFitsDay(r) : (r === 'sand' ? !clay.exhausted('sand') && clay.tripFits(bot, 'sand') : !clay.exhausted() && clay.tripFits(bot)) }
// WHAT A TRIP NOW IS WORTH: the raw whose cells come cheapest - its walk, its work and its units over the cells it alone holds up,
// and the placing of them. Against the step's own pace (build.stepPace): the days went to the scattered last cells in stock, 56
// blocks at 6.8s each, 58 cells' walks, and at dusk "nothing to gather, none fits the hour" with 199 andesite holding ~270 cells,
// 2026-12-23 03:45
const CLOSE_PACE = 2 // (s a block with the cells close together: 1.1 to 2.0 a round, 2026-12-23)
const UNIT_S = 2 // (s a unit of a raw taken, its walks from one to the next in it)
// raw -> the day a trip for it brought none: after every other raw that fits, for the rest of that day
const cameEmpty = new Map()
const emptyToday = r => cameEmpty.get(r) === day.dayNo(bot)
const slowTrip = new Map() // raw -> the day a trip for the pace brought nothing: not again that day
// WHAT TRIPS REALLY TAKE against that estimate, a raw's own trips first: 32 oak logs came home in 264s, estimated 173 - trees far
// apart, a longer way back, 2026-12-23. A raw never timed goes by the middle of the others once three are; before that the estimate as it is
const tripReal = mem.persistedMap('tripReal') // raw -> { f, n }: real over estimated, the newest half the weight
function tripSecs (raw, units, walk) { return (walk + TRIP_WORK) / 20 + Math.max(UNIT_S, mats.takeCost(raw)) * units }
function tripFactor (raw) {
  // (EMPTY-HANDED COUNTS: each such trip since the last that brought some makes the next that much dearer. Not counted, two azalea leaves were the best trip of every day and the
  //  cactus for 100 cells stood behind them, 2026-12-24)
  const e = tripReal.get(raw); if (e && e.n) return e.f * (1 + (e.none || 0))
  const none = 1 + ((e && e.none) || 0)
  const l = [...tripReal.values()].filter(v => v.n).map(v => v.f).sort((a, b) => a - b); return none * (l.length >= 3 ? Math.max(1, l[Math.floor((l.length - 1) / 2)]) : 1) // (never under the estimate: the timed ones are short trips, their fixed minute of work not needed - a third off a long one's walk; audit)
  // (three raws timed: one trip among far trees says nothing of a mine; audit)
}
// (after the haul is in: `t` as tripBegun read it. None brought says nothing of the pace - slowTrip has those; nor does one a night or a grave ran through)
function mineLow () { const m = mem.get().mine; return m ? Math.min(...mining.levelsOf(m).map(l => l.cursor ? l.cursor.y : Infinity)) : Infinity }
function tripBegun (raw) { return { raw, at: Date.now(), aside: asideMs, walk: tripWay(raw).walk, had: stockOf(raw), low: mineLow(), day: day.dayNo(bot), deaths: (mem.get().stats || {}).deaths || 0 } }
// (counted as the plan counts, a class with all its kinds: by the bare name 'log' or a dye's flower was 0 before and after. Never the fuel:
//  the furnaces take it as it comes home. Nor a trip called off for another task, its walk half done; audit)
function tripEnded (t) {
  const got = stockOf(t.raw) - t.had; if (t.raw === 'fuel' || taskCancelled() || day.dayNo(bot) !== t.day || ((mem.get().stats || {}).deaths || 0) !== t.deaths) return
  if (got <= 0) { // (called home by the day: it says nothing. And it counts by how much of its time it was out: refused at the door - no webs by the mine - it was no trip at all. Nor one that cut stairs down: the next starts that much lower, its price - deepFace - less by them already; audit)
    if (dayOver() || expedition() || mineLow() < t.low) return
    const gone = Math.min(1, (Date.now() - t.at - (asideMs - t.aside)) / 1000 / Math.max(1, tripSecs(t.raw, 1, t.walk))); if (gone < 0.05) return
    const e = tripReal.get(t.raw) || { f: 1, n: 0 }; tripReal.set(t.raw, Object.assign({}, e, { none: (e.none || 0) + gone })); log('dir', `the ${t.raw} trip brought none - its trips are reckoned at ${tripFactor(t.raw).toFixed(2)} of the estimate now`)
    return
  }
  const me = bot.entity.position; const secs = (Date.now() - t.at - (asideMs - t.aside)) / 1000 + world.walkTicks(me, mem.get().home || me) / 20
  const est = tripSecs(t.raw, got, t.walk); const f = Math.min(4, Math.max(0.5, secs / est)); const e = tripReal.get(t.raw)
  tripReal.set(t.raw, { f: e && e.n ? (e.f + f) / 2 : f, n: e ? e.n + 1 : 1 })
  log('dir', `the ${t.raw} trip: ${got} in ${Math.round(secs)}s, estimated ${Math.round(est)}s - its trips are reckoned at ${tripReal.get(t.raw).f.toFixed(2)} of the estimate now`)
}
// (dawn: as a day not yet begun would have it, whatever the hour)
function tripWorth (dawn = false, only = () => true) { // (only(raw): of those alone)
  const cs = build.cachedStatus(bot); if (!cs || !cs.need) return null
  const tot = mats.planFor(bot, cs.need).raw || {}; const today = day.dayNo(bot)
  let t = dawn ? 0 : world.tod(bot); if (t >= 23000) t -= 24000
  // (the raws a trip can go for now, then what each alone opens - materials.openedBy: with what its cells take in all, raw already in
  //  the chests opens its own cells without a trip - 10 short of 100 is 10 cells' worth of a trip, not 100; audit)
  const goes = r => {
    const put = notToday.get(r)
    return !(!only(r) || !mats.hasRoute(r) || (r === 'cactus' && cactusfarm.grows(bot)) || slowTrip.get(r) === today || (put && !(today > put.day)) || (/_log$/.test(r) && r !== 'log' && orchard.expectedLogs(bot, r) >= tot[r]) || (r === 'leather' && herdGrows()) || !(dawn ? !((r === 'clay_ball' && clay.exhausted()) || (r === 'sand' && clay.exhausted('sand'))) : rawFitsDay(r)))
  }
  let best = null
  for (const [r, h] of Object.entries(mats.openedBy(bot, cs.need, tot, goes))) {
    const unitS = Math.max(UNIT_S, mats.takeCost(r)) // (the raw's own seconds a unit, the look-ahead's table: leather and diamonds are no 2s; audit)
    // (only what the day still holds: the walk and the work off, the rest at UNIT_S. A spruce wood 480s off is no trip of today's -
    //  an expedition's, started by its own rule)
    // (and to a source it KNOWS: a cactus never seen priced as a 96-block search was the best trip of all. Clay and sand have their own banks)
    const w = tripWay(r); if (!w.src && r !== 'clay_ball' && r !== 'sand') continue
    const f = tripFactor(r); const units = Math.min(tot[r], 512, r in mats.SPOT_HOLDS && w.src ? mats.SPOT_HOLDS[r] : Infinity, Math.floor(((EVENING - t) / 20 / f - tripSecs(r, 0, w.walk)) / unitS)); if (units < 1) continue
    const n = h.cells * units / Math.max(h.takes, tot[r]); const secs = f * tripSecs(r, units, w.walk); const per = secs / n + CLOSE_PACE
    if (!best || per < best.per) best = { raw: r, per, cells: Math.round(n), units, secs: Math.round(secs) }
  }
  return best
}
// (asked at every turn of a step: the pace first, the plan only when it is slow, and not more than every 15s)
let slowAt = 0
function slowerThanATrip () {
  const p = build.stepPace(); if (p == null || p <= CLOSE_PACE * 1.5 || Date.now() - slowAt < 15000) return null
  slowAt = Date.now()
  const b = tripWorth(); return b && p > b.per ? Object.assign(b, { pace: p }) : null
}
// THE PACE THE BUILDING ENDED ON IS THE NEXT ROUND'S FIRST WORD, over the night and a restart: what is in stock and close together goes in after a
// trip as well as before it, but the long trips fit the morning only. Each day found itself slow again when the andesite's eight minutes -
// 205 cells wait on it - no longer fitted: 21 blocks in 413s and 14 in 229s on 2026-12-23, not one trip. Asked once: a haul, or none, and the
// step measures anew
// (A raw whose trips were never timed has to be a quarter better: the morning goes on an estimate, and the one trip timed took half as long
//  again, 2026-12-23. And the pace of this build, not of the one before it; audit)
// THE PACE OF WHOLE ROUNDS, not of the step alone: the step's own pace is what it does between one block and the next, and a step ends when nothing more can go in -
// 5.3s a block at 10:02 on 2026-12-23, and 162 clay for 38 cells at 14.3s each turned down for it, while the rounds with their walks home and their chests put in 58
// blocks in 73 minutes. Every trip the build is short of has to be made some time; before the cells in reach are down to a handful a round it is worth the most. The
// last rounds that brought nothing home, newest first, until they make five minutes; kept over the night and a restart
const ROUNDS_S = 300
function noteRound (name, secs, placed) {
  const l = (mem.get().buildRounds || []).filter(r => r.job === name).slice(-7); l.push({ job: name, s: Math.round(secs), n: placed, dry: buildDry(name, false) }); mem.set('buildRounds', l)
}
// (WITH NOTHING TO PLACE a round measures nothing: once there is something again, those rounds go. Five empty ones before the tulips came home read as
//  "186s a block", and with 27 tulips, 16 more and 45 pots in the chests the next expedition was booked over them, 2026-12-24 01:08)
// (only a round that says it was not: one from before the mark was kept says nothing, and the five on record are those very ones; audit)
const realRounds = () => (mem.get().buildRounds || []).filter(r => r.dry === false)
function dropDryRounds () { mem.set('buildRounds', realRounds()) }
// (WIPED BY EVERY TRIP, for what it brings goes in before the next is judged - but a trip of nights out is asked about once a day, in its first round, and
//  the day before ended with a trip more often than not: no pace, no question. The last one measured stands in for it there)
// (the empty rounds go BEFORE the pace is kept: a day's trip out of a dry build comes here first, and kept their 186s a block as the last one measured - for days; audit)
function roundsAnew () { dropDryRounds(); const l = mem.get().buildRounds || []; const job = l.length ? l[l.length - 1].job : null; const s = job ? roundPace(job) : null; if (s) mem.set('roundPaceWas', { job, s }); mem.set('buildRounds', []) }
function lastPace (name) { const w = mem.get().roundPaceWas; return roundPace(name) || (w && w.job === name ? w.s : null) }
// THE BUILD OUT OF BLOCKS IT CAN PLACE (the last step found nothing doable, or nothing for it was in the chests): no pace to weigh a trip against - its last rounds' says how
// it went while there was something to place. 475 cells waited on supplies, and the moss for 52 of them, 44.9s each, would have stood behind the morning's 37.4s for another day,
// 2026-12-23 23:00. Held in memory over the night; a block placed, a trip that brought something or an expedition come home ends it
// (OF THE DAY IT WAS SEEN ON: the night's mine, the evening's crafts and the cells given up till tomorrow make a morning of their own - its first step, seconds when there is
//  nothing, says it anew before a trip of days is booked. The far trees' question alone keeps it over the night: asked again as the trip leaves at dawn; audit)
function buildDry (name, today = true) { const d = mem.get().buildDry; return !!d && d.job === name && (!today || d.day === day.dayNo(bot)) }
// (the day's one question asked anew as it runs dry: the morning's answer was for a build that went on) -> true: just run dry, the question is open
function setDry (name, dry) {
  if (!dry) {
    if (mem.get().buildDry) { mem.set('buildDry', null); dropDryRounds() }
    // (and the trip booked for it goes with it: it waits on food, on daylight, and the build has blocks again meanwhile; audit)
    const ft = mem.get().farTrip; if (ft && ft.dry && !expedition()) { mem.set('farTrip', null); log('dir', `${ft.raw}: the build has something to place again - its far trip is off, asked anew when it runs out`) }
    return false
  }
  if (buildDry(name)) return false
  mem.set('buildDry', { job: name, day: day.dayNo(bot) }); mem.set('longLeadDay', null); log('dir', `${name}: nothing left that can be placed with what is in stock - a trip for what it waits on is worth its walk now`)
  return !mem.get().farTrip && !expedition()
}
// (what the furnaces are at for the build comes out in minutes: no trip of days for want of it; audit)
function buildCooking () {
  try { const cs = build.cachedStatus(bot); return !!cs && Object.keys(mats.planFor(bot, cs.need || {}).demand || {}).some(n => n !== 'fuel' && smelt.inFlight(n) > 0) } catch { return false }
}
function roundPace (name) {
  let s = 0; let n = 0
  for (const r of (mem.get().buildRounds || []).slice().reverse()) { if (r.job !== name) break; if (r.dry === undefined) continue; s += r.s; n += r.n; if (s >= ROUNDS_S) break }
  return s >= ROUNDS_S / 2 ? s / Math.max(1, n) : null
}
// A TRIP WITH NIGHTS OUT, to its land or into country not seen (which may find nothing), is days without a block: gone on when the rounds have come down to less than it is worth - its walk and a day's
// look round over the cells the plant opens, dearer by each such walk that brought none - and never while the building goes well
function leadPays (raw, L, tot) {
  const cs = build.cachedStatus(bot); if (!cs) return false
  // (out of blocks: a known source is gone for; country not seen, which may hold none, only when it is cheaper than the best trip a day holds)
  const dry = buildDry(cs.name); const day1 = dry && L.lead ? tripWorth(true) : null // (a whole day's: at dusk no trip fits any more, and country not seen was gone for with clay at 37s a cell for the morning; audit)
  const p = dry ? (day1 ? day1.per : Infinity) : lastPace(cs.name); if (!p) return false
  const h = (mats.openedBy(bot, cs.need, tot, r => r === raw) || {})[raw]; if (!h || !h.cells) return false
  const secs = (world.walkTicks(bot.entity.position, L) + world.walkTicks(L, mem.get().home || L) + 12000) / 20; const per = secs * (1 + forage.farTrips(raw)) / h.cells + CLOSE_PACE
  log('dir', `${raw}: ${L.lead ? 'no land of it seen yet - by' : 'it grows in'} the ${L.biome} ${Math.round(L.d)}b off ~${Math.round(secs)}s for ${h.cells} cells, ${per.toFixed(1)}s each, ${dry ? day1 ? `the build out of blocks, the best day's trip ${p.toFixed(1)}s a cell${p > per ? '' : ': that first'}` : 'the build out of blocks: gone for' : `the rounds ${p.toFixed(1)}s a block${p > per ? '' : ': building on'}`}`)
  return p > per ? per : 0 // (its price, for the choice between two)
}
// A WOOD'S FAR TRIP ASKED THE SAME: priced by a tree on record beside home, that tree was gone, and the trip went on by itself to a grove 1411b off - days out for 7 spruce
// logs, 22 cells, with a block going in every 15s, 2026-12-23 15:14. For the walk still ahead (onwardSecs: the trip may be under way), its trees on record: no look round.
// No pace measured, or cells that wait on more than the wood: it goes, as before
function farLogsPay (raw, L) {
  // (THE BUILD WAITS ON IT: what holds the band or the castle's own way is not weighed by the few cells it is itself - and the pace on record is of rounds before the wait: short
  //  rounds between other trips never make a new one, and the wood would be put off every day; audit)
  const w = mem.get().buildWaiting; if (w && (mats.getPlanner(bot).plan({ [w]: 1 }).raw || {})[raw] > 0) return true
  const cs = build.cachedStatus(bot); if (cs && buildDry(cs.name, false)) return true // (nothing else to place: the trees on record are gone for)
  const p = cs && cs.need && lastPace(cs.name); const home = mem.get().home; if (!p || !home || !L) return true
  const tot = mats.planFor(bot, cs.need).raw || {}; const h = (mats.openedBy(bot, cs.need, tot, r => r === raw) || {})[raw]; if (!h || !h.cells) return true
  const secs = tripFactor(raw) * tripSecs(raw, tot[raw] || 1, onwardSecs(bot.entity.position, L, home) * 20); const per = secs / h.cells + CLOSE_PACE
  if (p > per) return true
  log('dir', `${raw}: the far trees are ~${Math.round(secs)}s for ${h.cells} cells, ${per.toFixed(1)}s each, the rounds ${p.toFixed(1)}s a block: building on`)
  return false
}
// THE CHESTS WITHIN THE WITHDRAW'S WALK, or home first: past it a withdraw opens none of them. False: they are still out of reach
async function toTheChests (why, stop = dayStop) {
  if (!(mem.get().chests || []).length || base.chestWithinWalk(bot)) return true
  log('dir', `${why} - the chests are past the withdraw's walk (${Math.round(base.distHome(bot))}b from home): home first`)
  await base.goHome(bot, { shouldStop: stop }).catch(() => null)
  return base.chestWithinWalk(bot)
}
// ON TO THE NEXT LEAD, or home: leadPays' question again at every lead after the first, for what going on adds - the walk there and home from there, less the walk
// home from here, which is made either way - dearer by each look that showed nothing. Asked once at the start, the way to a desert went on from savanna to savanna:
// three looks a few hundred blocks apart, then 1212 on with 1840 home behind it, 2026-12-23 13:35. (No pace or no cells known: the nights bound it, as before)
function onwardSecs (from, L, home) { const w = world.walkTicks; const to = { x: L.x, y: from.y, z: L.z }; return Math.max(0, w(from, to) + w(to, home) - w(from, home)) / 20 }
function leadGoesOn (e, L) {
  const home = mem.get().home; const looks = (e.searched || []).length; const cs = build.cachedStatus(bot); const p = cs && lastPace(cs.name); if (!home || !p) return true
  // (NOTHING ELSE TO PLACE: no rounds to go home to - farLogsPay's own answer. Weighed against the pace of rounds long over, the search for the cactus that a hundred cells of the last 166 wait on was
  //  given up 3000 blocks out, a savanna behind it, after one look; 2026-12-24 08:51. The nights bound it)
  if (buildDry(cs.name, false)) return true
  const h = (mats.openedBy(bot, cs.need, mats.planFor(bot, cs.need).raw || {}, r => r === e.raw) || {})[e.raw]; if (!h || !h.cells) return true
  const secs = onwardSecs(bot.entity.position, L, home); const per = secs * (1 + looks) / h.cells + CLOSE_PACE
  if (p > per) return true
  log('dir', `expedition for ${e.raw}: the ${L.biome} at ${L.x},${L.z} is ~${Math.round(secs)}s more after ${looks} looks for nothing - ${per.toFixed(1)}s a cell for ${h.cells} cells, the rounds ${p.toFixed(1)}s a block`)
  return false
}
function slowSinceLast (name) {
  const p0 = mem.get().buildPace; const rp = roundPace(name); const step = p0 && (!p0.job || p0.job === name) ? p0.s : 0
  const k = { s: Math.max(step, rp || 0) }; if (k.s <= CLOSE_PACE * 1.5) return null
  const b = tripWorth(); const asked = b ? b.per * (tripReal.has(b.raw) ? 1 : 1.25) : Infinity
  log('dir', `${k.s > step ? `the last rounds went at a block every ${k.s.toFixed(1)}s all in (the step ${step ? 'at ' + step.toFixed(1) + 's' : 'none'})` : `the last step ended on a block every ${k.s.toFixed(1)}s`} - ${b ? `the best trip now: ${b.units} ${b.raw} (~${b.secs}s) for ${b.cells} cells, ${b.per.toFixed(1)}s each with the placing${k.s > asked ? ': that first' : asked > b.per && k.s > b.per ? ' - never timed, not enough better' : ''}` : 'no trip fits now'}`)
  if (!b || k.s <= asked) return null
  mem.set('buildPace', null); roundsAnew()
  return Object.assign(b, { pace: k.s })
}
function tripFitsDay (raw) {
  if (world.phase(bot) !== 'day' || dayStop()) return false
  // (THE OBSIDIAN'S DAY IS ITS PICKAXE'S FIRST: judged by the walk to the lava alone, the trip set out at tod 7100 with neither
  //  iron nor diamonds, four times in a night - 242s of the building day, dusk, nothing, 2026-12-23 02:10. Down the mine and back,
  //  a trip's work for each; what day is left after goes to the lava, or the next day does)
  const pt = raw === 'obsidian' ? pickTrips() : 0
  if (pt) {
    const me = bot.entity.position; const home = mem.get().home || me; const m = mem.get().mine; const at = m && (m.cursor || m.entrance)
    let t = world.tod(bot); if (t >= 23000) t -= 24000
    const walk = at ? world.walkTicks(me, at) + world.walkTicks(at, home) : 2 * world.walkTicks({ x: 0, y: 0, z: 0 }, { x: 96, y: 96, z: 0 })
    return EVENING - t > walk + TRIP_WORK * pt
  }
  const me = bot.entity.position; const home = mem.get().home || me
  // (the stairs still to dig to a deep ore are in its price, not in its fit: what a day digs of them is there for the night's trip. With them in, redstone fitted the first
  //  minute of the morning and no other, and an idle day looked for dead bushes instead; audit)
  const tw = tripWay(raw); const { src, back } = tw; const walk = tw.walk - tw.dig
  // (searched out round home and no land to go to: no trip fetches it - read as an unknown source's 96-block search, the round
  //  said "11 allium first, while the day is young" and the gather refused it the same second, 2026-11-15 13:22)
  //  (plants only - gatherRaw's own refusal: a species log searched out round home still reads as a search, the chop's
  //  too-far outcome is what starts its expedition; audit F72-1)
  if (!src && forage.exhausted(raw) && (forage.spec(raw) || {}).kind === 'plant') return false
  const roundHome = !!src && world.dist2(src, home) <= 32 && world.dist2(me, home) <= 32
  // (THE WORK DONE BEFORE THE TURN HOME: from ~330b out homeByDark's margin, which grows with the walk, ends the trip before the evening would - set out by the evening
  //  alone, a trip from 600b got half its work's time. One margin for the start and the turn)
  const end = roundHome ? 12000 : Math.min(EVENING, 12900 - world.homeMargin(back))
  // (a species log known past half a day's walk is an expedition's - the chop's too-far starts it; the day's fit is not the
  //  question, only a real stretch of the day left, as the expedition start asks; audit)
  // (past what ANY day holds, there and back with the work - not "half a day one way": between the two, 720-920b out, a grove was
  //  no day's trip and no expedition's either, and its wood was never fetched)
  // (and by the chop's own sum - gather.chopTrip: what it refuses as too far is not chosen here, and what no day holds by it is the expedition's; audit)
  const chop = /_log$/.test(raw) && src && gather.chopAsks(raw, me, src) ? gather.chopTrip(me, src, home) : 0
  if (/_log$/.test(raw) && src && (walk + TRIP_WORK > end || chop > DAWN_TICKS)) return world.ticksUntilNight(bot) > 2400
  if (chop > world.ticksUntilNight(bot)) return false
  let t = world.tod(bot); if (t >= 23000) t -= 24000
  return end - t > walk + TRIP_WORK
}
// heading home: through the dusk only from where the dusk's own rule would still set out (DUSK_HOME) - further out the night falls on
// the way whatever the walk does, and the dusk is for the bed or the hole, not for the road. Walked on till dark 438b out, no bed, no
// armour, it dug in at hp 9 with a spider and a zombie on it: dead 400b from home, 2026-12-23 16:38
const DUSK_HOME = 220
const STONE_TOOL = { stone_pickaxe: [3, 2], stone_axe: [3, 2], stone_sword: [2, 1], stone_shovel: [1, 2], stone_hoe: [2, 2] } // [cobblestone, sticks] each
// (and at the hurt line, when food would mend it or might be found: at hp 4 the trek walked on into a river and drowned,
//  2026-09-27 - the director heals or finds food first)
function hutNearlyUp () { const s = hut.status(bot); return !!s && s.done >= s.total * 0.9 }
// HUNGRY OR HURT WITH NOTHING TO EAT: why food comes first, or null - one rule for the choice and for the walk under way
function hungerCall () {
  const pack = inv.foodPoints(bot); if (pack >= 6) return null
  if (bot.food <= 10) return `hungry (food ${bot.food}, pack ${pack} pts)`
  return bot.health < 12 && bot.food < inv.REGEN_FOOD ? `hurt (hp ${Math.round(bot.health)}) and hunger ${bot.food} - need food to heal` : null
}
// (a search that found nothing holds the next one back - until there is game in view somewhere else)
const FOOD_MOVED = 48
function foodHeld () { const f = failures.food; return held('food') && !(f && f.x != null && world.dist2(f, bot.entity.position) >= FOOD_MOVED && food.prey(bot)) }
// (THE WALK GIVES WAY TO AN ANIMAL IN VIEW: chosen at hp 19, the walk home of 2400b went on at hp 7, no meal in the pack, and asked nothing till dusk or the hurt line, 2026-12-24 07:48)
function gameCalls () { return !!hungerCall() && world.phase(bot) === 'day' && food.prey(bot) && !foodHeld() }
function homewardStop () { return taskCancelled() || gameCalls() || (world.phase(bot) === 'dusk' && !!mem.get().home && world.dist2(bot.entity.position, mem.get().home) >= DUSK_HOME) || (world.isNight(bot) && (!mem.get().home || world.dist2(bot.entity.position, mem.get().home) > 48)) || tooHurt() } // (tooHurt: the one hurt rule - at hp 4 the trek walked on into a river and drowned, 2026-09-27)
// Deep under the ground HERE - eight blocks of rock over the head, as a mine or a cave is. Measured against home's height
// it called any roofed hole 2000 blocks from home at sea level "underground": the night's bunker (two deep) became a
// night mine, and the bot walked out into a creeper and three zombies in two minutes (2026-09-27).
function underground () {
  const p = world.feetPos(bot)
  if (world.openSky(bot, p)) return false
  let rock = 0
  for (let y = p.y + 2; y <= p.y + 40 && rock < 8; y++) { const b = world.at(bot, p.x, y, p.z); if (!b) return false; if (world.isSolid(b)) rock++ }
  return rock >= 8
}

// UNDER THE ROCK WITH A HOSTILE ABOUT: the walk to the safehouse climbs out first (move.surface), past it. Dug in at hp 3 in
// the mine, a skeleton round the corner, "-> heal" walked for the safehouse 96 over: "underground at y23 - heading up first",
// out of the hole and shot dead 1s later, the iron armour lost, 2026-11-15 23:34. A player in that hole eats and waits. ONE
// test for the rests that would walk there - heal and recover (audit F95-1)
function pinnedBelow () { return underground() && reflex.hostiles(16).some(h => h.e.name !== 'bat') }
function pinnedSay (what) { log('dir', `hp ${Math.round(bot.health)} under the rock with ${reflex.hostiles(16).filter(h => h.e.name !== 'bat').map(h => h.e.name).join(', ')} about - ${what} here, not walking out past it`) }

function note (name, ok) {
  if (ok) delete failures[name]
  else { const f = failures[name] || (failures[name] = { n: 0, at: 0 }); f.n++; f.at = Date.now(); f.day = day.dayNo(bot); if (bot.entity) { f.x = Math.round(bot.entity.position.x); f.z = Math.round(bot.entity.position.z) } }
}
// A task that just failed steps aside until the world changes (time passing is the change here:
// position, daylight, inventory differ after other work). Backoff grows with repeated failure.
// THE DAY'S CHORES run under dayStop: offered while that stop already holds, each began and refused at once - "did not
// succeed" four times over, the watchdog's alarm, a backoff for nothing (late in the day, 25-64 from home; audit
// 2026-09-28). One gate: a day chore whose stop holds waits, said once. (Survival - food, graves, tools, the bed - is
// never held here; the castle's step does its home work first and minds its own stop.)
const DAY_TASKS = new Set(['fillCraters', 'fillFreshCraters', 'farm', 'harvest', 'hydrate', 'levelFarm', 'levelYard', 'fixWater', 'lightBase', 'plant', 'orchardHarvest', 'caneFarm', 'cactusFarm', 'honey', 'mossBed', 'pen', 'cowPen', 'spareKit', 'fillShaft', 'cook', 'ironTrip', 'tidy', 'siteTidy'])
const lateSaid = new Map()
// held(name): may decide() offer it now? Not while backing off from failures (cooling), nor a day chore once its stop holds.
// (cooling keeps its one meaning - "it failed recently": the recover rule reads cooling('food') as that evidence; audit)
function held (name) {
  // (the day's own end, never the last task's cancel: asked in the decision right after the hideout had called one off, every chore of the
  //  morning was "late in the day" and the castle round went out at hp 16 with a skeleton 4b off, 2026-12-23 17:18)
  if (DAY_TASKS.has(name) && dayOver()) {
    if (Date.now() - (lateSaid.get(name) || 0) > 10 * 60000) { lateSaid.set(name, Date.now()); log('dir', `late in the day - ${name} waits for the morning`) }
    return true
  }
  if (AFTER_TRIP.has(name) && youngTrip()) return true
  return cooling(name)
}
// WHAT FITS ONLY THE YOUNG DAY GOES BEFORE WHAT FITS ANY HOUR OF IT: with nothing left to place, a trip past the grounds is owed today and fits now - the chores by home wait for it, and
// are done after. The lava 210 off fits a start before tod ~5900: the dawn's sand and cactus took till 6100, the day before it a tidying - two days, and one obsidian short, 2026-12-24
const LOOT_MS = 15000 // (one round of picking up)
const AFTER_TRIP = new Set(['plant', 'orchardHarvest', 'caneFarm', 'cactusFarm', 'honey', 'mossBed', 'tidy', 'siteTidy', 'levelYard', 'spareKit'])
// (ONLY WHAT WOULD BE MISSED: a trip to the mine fits till the afternoon, and held for that the farms that feed the build waited the whole day. The chores' own time, as that dawn's took it, against
//  what is left to the trip's last start - and any raw's that is so, not the best trip's alone: with a tree by home the best, the lava behind it was lost; audit 363)
const CHORES_T = 6000
const wouldMiss = r => { if (emptyToday(r)) return false; const w = tripWay(r).walk; if (w <= TRIP_WORK) return false; let t = world.tod(bot); if (t >= 23000) t -= 24000; return EVENING - t - w - TRIP_WORK < CHORES_T }
let youngAt = 0; let youngRaw = null; let youngSaid = ''
function youngTrip () {
  if (world.phase(bot) !== 'day' || cooling('castle') || expedition()) return null
  if (Date.now() - youngAt < 10000) return youngRaw
  youngAt = Date.now(); youngRaw = null
  try {
    const cs = build.cachedStatus(bot); if (!cs || !buildDry(cs.name, false) || base.distHome(bot) > 64) return null
    const b = tripWorth(false, wouldMiss); if (b) youngRaw = b.raw
  } catch (e) { log('dir', 'the young day\'s trip threw: ' + e.message) }
  if (youngRaw && youngSaid !== youngRaw + day.dayNo(bot)) { youngSaid = youngRaw + day.dayNo(bot); log('dir', `${youngRaw}: its trip fits only the young day - the chores by home after it`) }
  return youngRaw
}
// (A NEW DAY is the world changed: a failure of the evening before - the castle round at dusk with nothing that fits the
//  hour, "did not succeed" - kept the castle cooling into the dawn after the night was slept through, an iron trip for
//  the bot's own leggings took the whole morning and the dark oak trip never ran, 2026-10-04. Cleared at the day's turn)
function cooling (name) {
  const f = failures[name]
  if (!f) return false
  if (f.day != null && day.dayNo(bot) > f.day) { delete failures[name]; return false }
  return Date.now() - f.at < Math.min(15 * 60000, 30000 * Math.pow(2, Math.min(f.n - 1, 5)))
}

const TOOL_KIT = ['stone_pickaxe', 'stone_axe', 'stone_sword', 'stone_shovel']
const SPARE_KIT = base.SPARE_KIT // (base.js: the one definition - the bank reserves exactly these)

// Furniture we are carrying that belongs in the safehouse (none placed of that kind at home yet).
// Furniture stacked on furniture inside the safehouse (a furnace on the chest seals the chest).
function misplacedFurniture () {
  const p = mem.get().hutPlan
  if (!p) return []
  const out = []
  for (let x = p.interior.x1; x <= p.interior.x2; x++) for (let z = p.interior.z1; z <= p.interior.z2; z++) for (let y = p.home.y + 1; y <= p.home.y + 2; y++) {
    const b = world.at(bot, x, y, z); const under = world.at(bot, x, y - 1, z)
    if (b && under && /(chest|furnace|crafting_table|_bed|barrel)$/.test(b.name) && /(chest|furnace|crafting_table|_bed|barrel)$/.test(under.name)) out.push(b.position)
  }
  // a stray door beside the real one (a re-hang that landed a block off blocked the step outside)
  if (p.door) {
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      if (dx === 0 && dz === 0) continue
      const b = world.at(bot, p.door.x + dx, p.home.y, p.door.z + dz)
      if (b && /_door$/.test(b.name) && !/iron/.test(b.name)) out.push(b.position)
    }
  }
  // utility blocks crowding the outside door step (the way in)
  const out1 = hut.doorApronStep(p) // (the door apron: hut.js's one rule, the placer's too)
  if (out1) {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [-1, 0, 1]) {
      const b = world.at(bot, out1.x + dx, p.home.y + dy, out1.z + dz)
      if (b && /(chest|furnace|crafting_table|barrel)$/.test(b.name) && !(Math.abs(dx) + Math.abs(dz) === 0 && dy === -1)) out.push(b.position)
    }
  }
  // furniture standing in the walkway (a bed at the back of it is where the bed belongs)
  const lay = hut.layout(bot)
  if (lay) {
    for (const w of lay.walkway) {
      // at head height too: a chest hung over the door step leaves no room to stand there, and the door
      // could never be crossed
      for (const dy of [0, 1]) {
        const b = world.at(bot, w.x, w.y + dy, w.z)
        if (!b || !/(chest|furnace|crafting_table|barrel|_bed)$/.test(b.name)) continue
        if (dy === 0 && /_bed$/.test(b.name) && lay.bed && ((w.x === lay.bed.foot.x && w.z === lay.bed.foot.z) || (w.x === lay.bed.head.x && w.z === lay.bed.head.z))) continue
        out.push(b.position)
      }
    }
  }
  return out
}

function furnishingInPack () {
  const home = mem.get().home
  if (!home) return []
  if (misplacedFurniture().length) return ['(re-seat stacked furniture)']
  const out = []
  const near = re => world.findBlocks(bot, re, { maxDistance: 6, count: 1, point: new Vec3(home.x, home.y, home.z) }).length > 0
  if (inv.has(bot, 'chest') && !near(/^chest$/)) out.push('chest')
  if (inv.has(bot, 'furnace') && !near(/^furnace$/)) out.push('furnace')
  if (inv.has(bot, 'crafting_table') && !near(/^crafting_table$/)) out.push('crafting_table')
  if (shelter.hasBedItem(bot) && !near(/_bed$/)) out.push('bed')
  return out
}

// A bed is worth going for only when we can actually get one: carrying one, wool for one, a stray
// bed nearby, or sheep known close to home. Otherwise the safehouse is the night shelter.
// THE DAY'S SHEEP SEARCH: no bed and no flock known - once a game day, with the day well ahead, a capped look round
// (WOOL_SEARCH_MS) on the search's own trail (gather.explore: new ground each time). A bed skips every night after it
const WOOL_SEARCH_MS = 4 * 60000
function woolSearchDue () {
  // (not while a sheep stands in our pen: its wool grows back and the pen's shearing brings the bed's - the day's search
  //  went 208 blocks out with a sheep penned at home, 2026-10-03)
  // (only a pen that can give it: with no shears it gives nothing, and the search off for good was no bed ever; audit)
  if (pen.pen() && (inv.has(bot, 'shears') || base.bankCount('shears') > 0) && (pen.observe(bot) || { n: 0 }).n > 0) return false
  return !shelter.hasBedItem(bot) && mem.get().woolSearchDay !== day.dayNo(bot) && world.phase(bot) === 'day' && world.ticksUntilNight(bot) > 6000
}
function bedObtainable () {
  if (shelter.hasBedItem(bot)) return true
  if (Object.values(bot.entities).some(e => { try { return e && e.name === 'item' && e.position && e.position.distanceTo(bot.entity.position) < 48 && /_bed$/.test(e.getDroppedItem().name) } catch { return false } })) return true
  const c = Object.assign({}, inv.counts(bot)); for (const [n, k] of Object.entries(base.bankCounts())) c[n] = (c[n] || 0) + k // (the chests' too)
  if (Object.keys(c).some(n => /_wool$/.test(n) && c[n] >= 3)) return true
  const home = mem.get().home
  if (world.findBlocks(bot, /_bed$/, { maxDistance: 48, count: 1, point: home ? new Vec3(home.x, home.y, home.z) : undefined }).length) return true
  const sheep = ((mem.get().mobs || {}).sheep || []).filter(p => home && world.dist2(p, home) < food.WOOL_REACH) // the wool search's own reach (food.js)
  return sheep.length > 0 || food.animals(bot, /^sheep$/, 48).length > 0
}

// THE FAR SIDE OF THE ROOM: a night or a wait in the safehouse is spent at the interior cell farthest from the door, never in
// the doorway the walk in left us in. A witch at the door splashed the bot standing one block inside it - a splash reaches
// 4 blocks from where it breaks, through the door, at full strength that close - poison and harming, 20 -> 0, the iron helmet
// and chestplate lost with it, 2026-10-07 05:43; across the room the same splash is a fifth of it
// (once a night - and never asleep: the walk ran under a sleeping body every pass; audit)
let deepTried = null
async function deepInHut () {
  if (bot.isSleeping) return
  const night = day.dayNo(bot); const at = world.feetPos(bot); const k = `${night}:${at.x},${at.z}`
  if (deepTried === k) return
  deepTried = k
  const p = mem.get().hutPlan; if (!p || !p.interior || !p.door || !move.insideHut(world.feetPos(bot))) return
  const y = p.home.y; let best = null
  for (let x = p.interior.x1; x <= p.interior.x2; x++) for (let z = p.interior.z1; z <= p.interior.z2; z++) {
    if (!world.standable(bot, x, y, z)) continue
    const d = Math.hypot(x - p.door.x, z - p.door.z)
    if (!best || d > best.d) best = { x, z, d }
  }
  const f = world.feetPos(bot)
  if (!best || (f.x === best.x && f.z === best.z) || Math.hypot(f.x - p.door.x, f.z - p.door.z) >= best.d - 0.01) return
  const r = await move.goTo(bot, new goals.GoalBlock(best.x, y, best.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'to the far side of the safehouse' }).catch(() => null)
  if (!r || !r.ok) log('dir', `couldn't get to the far side of the safehouse (${best.x},${y},${best.z}) - ${r ? r.why || 'not reached' : 'the walk threw'}`)
}
// A hostile at our level for the hideout's reckoning: a walker within 6 up or down, a SHOOTER within 12 - from the slope over
// the farm a witch 7+ above threw down on a bot it no longer counted "about", the harvest went out to it, 2026-10-07 05:46
function levelWithUs (h) { return Math.abs(h.e.position.y - bot.entity.position.y) < (reflex.shoots(h.e) ? 12 : 6) }
// boxed into a pit it cannot walk out of - walls two high on all four sides - and unable to see us (decide's rule 0 has the
// history). ONE rule for going into the hideout and for coming out of it: the wait inside counted the pitted mobs decide
// leaves out, so a zombie at the door that then left still cost the full four minutes while pillagers sat in their hole
function pitted (e) { const f = e.position.floored(); return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => [0, 1].every(dy => { const b = world.at(bot, f.x + dx, f.y + dy, f.z + dz); return !!b && world.isSolid(b) })) && !reflex.canSee(e) }
// A bow that answers shooters: ready, and arrows for a fight - three arrows are no answer to a witch's 26 hp (~6 a hit)
function bowArmed () { return reflex.bowReady() && inv.count(bot, 'arrow') >= 8 }
// Items in the pack beyond the kit we keep on us.
function haulSize () {
  let n = 0
  // (by NAME, the excess over the keep once: per stack, two stone pickaxes with a keep of one counted no haul at all)
  const seen = new Set()
  for (const it of inv.items(bot)) { if (seen.has(it.name)) continue; seen.add(it.name); const keep = base.keepCount(bot, it); if (keep !== Infinity) n += Math.max(0, inv.count(bot, it.name) - keep) }
  return n
}

function missingKit () {
  const out = []
  if (inv.toolTier(bot, 'pickaxe') < 2) out.push('stone_pickaxe')
  if (inv.toolTier(bot, 'axe') < 2) out.push('stone_axe')
  if (inv.toolTier(bot, 'sword') < 2) out.push('stone_sword')
  // (a shovel: a build's ground cells are dug out of grass and dirt before the paving goes in - by hand that clearing was
  //  593ms of every block's 1.3s on the spawn hub's first layers, 2026-10-03; a stone shovel is a cobblestone and two sticks)
  if (inv.toolTier(bot, 'shovel') < 2) out.push('stone_shovel')
  // a crafting table rides in the pack: a pickaxe worn out at y78 with 251 cobblestone and 21 sticks in the pack could not
  // be replaced - no wood down there for a table - and the bot dug 10 blocks up by hand, 7.5s each (2026-09-27)
  if (!inv.has(bot, 'crafting_table')) out.push('crafting_table')
  // a stack of filler: the tower out of a pit, the planner's step up, the wall against a shooter - all of them survival, and
  // nothing put it back once the foundation and the scaffold had spent it: trapped in a shaft with none, 2026-09-28; audit
  // (at home only - before the bot goes out: at the site the builder keeps its own stock of the same filler, and a kit rule
  //  firing mid-castle walked it home for a top-up; audit)
  if (base.distHome(bot) < 24 && inv.items(bot).filter(i => build.FILLER_ITEMS.test(i.name)).reduce((n, i) => n + i.count, 0) < 16) out.push('filler')
  // a boat, once the land here has been found to need one (stood at the water with none, and swam: drowned killed it
  // swimming to the sand on an islet, 2026-09-23) - made at home with the tools, carried like them
  if (mem.get().wantBoat && !(b => b.boatItem(bot) || b.inBoat(bot) || b.beside(bot, { own: true }))(require('./boat'))) out.push(craft.preferredWood(bot, 5) + '_boat')
  // the bow and its arrows, when the chest holds them: shooters are shot back, not walked into (two bows and fifteen
  // arrows sat in the chest while a pillager patrol camped the safehouse, 2026-09-25)
  // (only within the chest's reach: far out, "missing" a bow at home beat the walk home ten times over, audit #23)
  const bankNear = mem.get().home && bot.entity && world.dist2(bot.entity.position, mem.get().home) <= 64
  if (bankNear && !inv.has(bot, 'bow') && base.bankCount('bow') > 0) out.push('bow')
  // (and MADE when the chest has none: a bow in the pack and no arrow anywhere through a pillager patrol, the arrows of the
  //  morning's skeleton spent and nothing that made more - the flint and feathers that make them were tossed as junk,
  //  2026-10-06. From flint and feathers on hand - kept now, never a trip for them: a chicken or a gravel dig brings them)
  if (inv.count(bot, 'arrow') < 16 && (inv.has(bot, 'bow') || (bankNear && base.bankCount('bow') > 0)) && ((bankNear && base.bankCount('arrow') > 0) || arrowCrafts(bankNear) > 0)) out.push('arrow')
  // ARMOUR WITH NO IRON FOR IT: the head and the chest - the fights' pieces - in leather from the chest's hides while that slot
  // is bare and the iron for it is not on hand (iron goes on over it when it comes: ironWanted still asks, rank 1 < 4). A
  // few hides of the build's - survival before the build's books; chainmail is never made, only worn when found (the dress row)
  for (const [slot, piece, cost] of [['torso', 'leather_chestplate', 8], ['head', 'leather_helmet', 5]]) {
    if (inv.wornArmor(bot)[slot] || inv.items(bot).some(i => i.name.endsWith('_' + inv.ARMOR_SLOTS[slot]))) continue // (a piece for it in the pack: the dress row's)
    const iron = 'iron_' + piece.split('_')[1]
    if (inv.count(bot, 'iron_ingot') + inv.count(bot, 'raw_iron') + (bankNear ? base.bankCount('iron_ingot') + base.bankCount('raw_iron') : 0) >= IRON_COST[iron]) continue
    if (inv.count(bot, 'leather') + (bankNear ? base.bankCount('leather') : 0) >= cost) out.push(piece)
  }
  return out
}
// how many crafts of four arrows the flint, feathers and sticks' wood to hand allow (the bank's too when it is near)
function arrowCrafts (bankNear) {
  const has = n => inv.count(bot, n) + (bankNear ? base.bankCount(n) : 0)
  return Math.min(16, has('flint'), has('feather'))
}

// A GRAVE STILL COVERED by what killed us: a shooter in tracking range of it; a shooter's own grave for its first three minutes
// (the patrol is still there - unseen from 80 blocks; the death record says who: d.by); a creeper at it; and by night any
// grave not a few steps off. The second pillager death of 2026-10-02 was the walk back, at dusk, into the same patrol
// NOTHING WORTH LOSING GOES BACK WITH ME: armour in the grave and none on me - the body walking back carries what a death
// costs nothing to lose, the grave holds what it cost to make. A shooter by the grave is no reason to wait then: the
// skeleton that killed the bot in the mine held the grave "covered" three minutes, the walk back down was stopped by it 32
// blocks over the grave, climbed 50 out, and the iron helmet, chestplate and boots were never reached, 2026-11-15 23:34-
// 23:52. A creeper is (it blows the grave's items up), and the night is (the walk over the top)
// WHAT THE CHESTS AT HOME HOLD FOR THE WALK BACK TO A GRAVE (pure): the blade, the pickaxe and the shield the pack lacks - the
// best banked of each - blocks for a wall and a hole, a meal. The spare set lies there for this very walk, but a bare body let
// through for its armour's sake (armourBack) went past it: shot dead twice in the mine with nothing in hand, a stone sword, a
// stone pickaxe and 7000 cobblestone two blocks from the bed, the iron armour given up for it (2026-12-23 01:32, 01:33).
// have: { sword, pickaxe (tiers, 0 none), shield, blocks, meals }; bank: name -> count -> [[name, n]]
const GRAVE_BLOCKS = 32
function graveKit (have, bank) {
  const out = []; const best = kind => ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'].map(m => m + '_' + kind).find(n => bank[n] > 0)
  for (const kind of ['sword', 'pickaxe']) { const n = !have[kind] && best(kind); if (n) out.push([n, 1]) }
  if (!have.shield && bank.shield > 0) out.push(['shield', 1])
  if (have.blocks < 16) { const n = ['cobblestone', 'cobbled_deepslate', 'dirt'].find(q => bank[q] >= 16); if (n) out.push([n, Math.min(bank[n], GRAVE_BLOCKS - have.blocks)]) }
  if (have.meals < 2) { const n = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread'].find(q => bank[q] > 0); if (n) out.push([n, Math.min(bank[n], 4)]) }
  return out
}
function armourBack (g0) { return !!g0 && !Object.values(inv.wornArmor(bot)).some(Boolean) && (g0.valuable || []).some(n => /_(helmet|chestplate|leggings|boots)$/.test(n)) }
function coveredGrave (g0) {
  if (!g0 || !bot.entity) return false
  const steps = world.dist3(g0, bot.entity.position) < 10
  // (A SHOOTER THAT KILLED THE FIRST TRY IS A KNOWN ONE: the bare body's leave to walk past it - nothing to lose, the armour to
  //  win - is for the first try only. The second went straight back into the same skeleton 73s later, dead in the same cell,
  //  the iron armour given up for it, 2026-12-23 01:33. From then the ordinary rule, by that killer and its hour)
  const shot = !!g0.mobTries && !!g0.mobBy && reflex.RANGED.has(g0.mobBy)
  const bare = armourBack(g0) && !shot; const by = shot ? g0.mobBy : g0.by; const at = shot ? g0.mobAt : g0.t
  if (!bare && !steps && by && reflex.RANGED.has(by) && Date.now() - (at || 0) < 3 * 60000) return true
  if (!steps && world.phase(bot) === 'night') return true
  return Object.values(bot.entities).some(e => e && e.position && ((!bare && reflex.shoots(e) && e.position.distanceTo(g0) < 20) || (e.name === 'creeper' && e.position.distanceTo(g0) < 12)))
}
// THE BUILD WAITS ON ORE ONLY AN IRON PICKAXE TAKES - redstone, diamond: then the pickaxe is gear a trip is made for. It was made of what iron was left over,
// none was after the armour, and 13 redstone under 42 cells of the castle had no pickaxe to go for them, 2026-12-24
// (and only with the shield, the chest and the head on: bare, the first ingots out of the furnace would be a pickaxe again, not the chestplate's)
function pickWaits () { const w = inv.wornArmor(bot); const on = it => !!it && /^(iron|diamond|netherite)_/.test(it.name); return inv.hasShield(bot) && on(w.torso) && on(w.head) && inv.toolTier(bot, 'pickaxe') < 3 && base.bankCount('iron_pickaxe') === 0 && ((mem.get().orchardPlan || {}).deep || 0) > 0 }
function ironWanted () {
  const w = inv.wornArmor(bot)
  const out = []
  const rank = it => it ? ({ leather: 1, golden: 2, chainmail: 3, iron: 4, diamond: 5, netherite: 6 }[it.name.split('_')[0]] || 0) : 0
  // a shield first: one ingot, and it stops the arrows an unarmoured bot loses every skeleton trade to
  if (!inv.hasShield(bot)) out.push('shield')
  // a dry farm grows a fraction of the wheat: the bucket that waters it comes before armour
  const f = farm.farm()
  // (and a farm whose water is lost: without a bucket it can't be put back - the plot dried to grass, 2026-09-26)
  if (f && (!f.water || farm.waterNeedsFixing(bot)) && !inv.has(bot, 'bucket') && !inv.has(bot, 'water_bucket') && base.bankCount('bucket') === 0 && base.bankCount('water_bucket') === 0) out.push('bucket')
  if (rank(w.torso) < 4) out.push('iron_chestplate')
  if (rank(w.head) < 4) out.push('iron_helmet')
  // (the shears' two ingots before the legs and the feet: shield, chest and head carry the fights; 319 leaf cells of the build
  //  waited behind 13 more ingots of leggings and boots, 0 placed a round, 2026-10-02)
  //  (shears: wool shorn, never the flock killed - 2026-09-29; a WORN banked pair is none - forage.ensureShears marks it)
  if (shearsWanted()) out.push('shears')
  if (pickWaits()) out.push('iron_pickaxe') // (before the legs and the feet, as the shears)
  if (rank(w.legs) < 4) out.push('iron_leggings')
  if (rank(w.feet) < 4) out.push('iron_boots')
  if (inv.toolTier(bot, 'pickaxe') < 3 && !out.includes('iron_pickaxe')) out.push('iron_pickaxe')
  if (inv.toolTier(bot, 'sword') < 3) out.push('iron_sword')
  return out
}
// (a good pair in hand ends the worn verdict: latched when a worn pair came out of the chest, it cleared only on a shearing
//  trip - every new pair was banked at the next deposit, and the iron plan made another, three pairs in 20 minutes, 2026-10-03)
function shearsWanted () { if (forage.shearsHeld(bot)) { if (mem.get().shearsWorn) mem.set('shearsWorn', false); return false } return base.bankCount('shears') === 0 || !!mem.get().shearsWorn }
const IRON_COST = { shield: 1, bucket: 3, iron_chestplate: 8, iron_leggings: 7, iron_helmet: 5, iron_boots: 4, iron_pickaxe: 3, iron_sword: 2, shears: 2 }
// the pieces that stand between the body and a mob (a trip is made for these; tools and the bucket wait for iron)
// (the way of mining a dry verdict was reached under - a new way, a new chance: 'levels' since the mine became a chain of
//  levels at every ore's depth, 2026-09-30. Left at 'vein', a dry trip of 09-29 under the old single staircase blocked every
//  iron trip for three days - no shears, 318 leaves waiting, no armour after a death, 2026-10-02)
const ORE_METHOD = 'depths' // ('depths': the ore found by spheres down the column under home, 2026-10-02)
const ARMOUR_GEAR = new Set(['shield', 'bucket', 'iron_chestplate', 'iron_leggings', 'iron_helmet', 'iron_boots'])
// (THE iron we have: pack, bank AND the furnaces' raw in and ingots out - smelt.furnaceCount; one count for the trip, the
//  task and the reserve)
function ironIngots () { return inv.count(bot, 'iron_ingot') + base.bankCount('iron_ingot') + smelt.furnaceCount(bot, 'iron_ingot') + smelt.furnaceCount(bot, 'raw_iron') }
function ironRaw () { return inv.count(bot, 'raw_iron') + base.bankCount('raw_iron') }
function ironStock () { return ironIngots() + ironRaw() }
// (core: the gear that carries the fights - shield, chest, head (and the bucket, the shears) - not the legs and the feet)
const LOW_GEAR = new Set(['iron_leggings', 'iron_boots'])
let ironTripCore = false // (the trip decide() chose: the core's ingots only, or the whole set - audit)
function coreUnmade () { return ironWanted().some(n => ARMOUR_GEAR.has(n) && !LOW_GEAR.has(n)) }
// (what a trip for iron is made for, and its iron kept from the build's crafts)
function tripGear (n) { return ARMOUR_GEAR.has(n) || n === 'shears' || (n === 'iron_pickaxe' && pickWaits()) }
function gearIronShort (core = false) {
  // (and the shears' two when they are wanted: the build's leaves wait on them, and no other trip brings iron - audit)
  const need = ironWanted().filter(n => tripGear(n) && !(core && LOW_GEAR.has(n))).reduce((a, n) => a + IRON_COST[n], 0)
  return Math.max(0, need - ironStock())
}
// THE GEAR'S IRON KEPT FROM THE BUILD'S CRAFTS: the armour's pieces first - the 14 ingots smelted for the shield, chest and
// helmet came out of the furnaces at dusk and the window's crafts made two cauldrons of them, the iron trip to start over,
// 2026-10-06 23:54. Ingots first, then raw; only what the gear still wants, never more than there is.
function gearIronKeep () {
  const need = ironWanted().filter(tripGear).reduce((a, n) => a + IRON_COST[n], 0)
  const ingots = Math.min(need, inv.count(bot, 'iron_ingot') + base.bankCount('iron_ingot'))
  return { iron_ingot: ingots, raw_iron: Math.min(need - ingots, ironRaw()) }
}
function withGearKeep (keep) { const g = gearIronKeep(); const k = Object.assign({}, keep); for (const [n, v] of Object.entries(g)) if (v > 0) k[n] = (k[n] || 0) + v; return k }

// Choose a home next to the build site (or where we stand): dry open ground just outside it.
// Score ground for a base: standable, dry (no water within 4), flat around (a base needs room),
// not inside the build footprint. Needs the chunks loaded - returns null if the site isn't.
function siteScore (x, z, refY) {
  const gy = world.groundY(bot, x, z, refY + 12)
  if (gy == null) return null
  const y = gy + 1
  if (!world.standable(bot, x, y, z)) return null
  if (world.waterNear(bot, { x, y, z }, 4, -2, 1) || world.lavaNear(bot, { x, y, z }, 4)) return null
  let flat = 0
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    const g2 = world.groundY(bot, x + dx, z + dz, refY + 12)
    if (g2 != null && Math.abs(g2 - gy) <= 1 && !world.isWaterBlock(world.at(bot, x + dx, g2, z + dz))) flat++
  }
  return { x, y, z, flat, dy: Math.abs(y - refY) }
}

function chooseHome () {
  const b = mem.get().build
  const j = build.getJob()
  if (b && j) {
    const box = j.box
    const cx = (box.x1 + box.x2) / 2; const cz = (box.z1 + box.z2) / 2
    const half = Math.max(box.x2 - box.x1, box.z2 - box.z1) / 2
    const cands = []
    // (someone else's place round the site: the ring widens past it rather than finding no home at all - audit)
    let skipped = 0
    for (let r = half + 9; r <= half + 22 || (!cands.length && skipped && r <= half + 120); r += 2) {
      for (let a = 0; a < 32; a++) {
        const x = Math.round(cx + Math.cos(a * Math.PI / 16) * r); const z = Math.round(cz + Math.sin(a * Math.PI / 16) * r)
        // the hut (home +-3) must stand at least 4 blocks clear of the footprint: home >= 8 outside it
        if (x >= box.x1 - 8 && x <= box.x2 + 8 && z >= box.z1 - 8 && z <= box.z2 + 8) continue
        if (foreign.near({ x, z }, foreign.HOME_GROUNDS + foreign.PAD)) { skipped++; continue } // (never beside someone else's place: foreign.js)
        const s = siteScore(x, z, box.y1)
        if (s) cands.push(Object.assign(s, { score: s.flat * 2 - s.dy * 3 - (r - half) * 0.5 }))
      }
    }
    cands.sort((p, q) => q.score - p.score)
    if (cands.length) { log('dir', `home site picked at ${move.fmt(cands[0])} (flat ${cands[0].flat}/49, ${cands.length} candidates)`); return cands[0] }
    return null // site not loaded yet - go there first
  }
  const me = world.feetPos(bot)
  // (a home beside someone else's place makes their base "home grounds" - and their chests ours: not here; audit)
  if (foreign.near(me, foreign.HOME_GROUNDS + foreign.PAD)) { log('dir', `no home here - someone else's place is within ${foreign.HOME_GROUNDS} blocks`); return null }
  return siteScore(me.x, me.z, me.y) || me
}

// Chests already standing around home are ours to use (the base's storage from before).
function adoptChests () {
  const h = mem.get().home
  if (!h) return
  const found = world.findBlocks(bot, /^(chest|barrel)$/, { maxDistance: 16, count: 12, point: new Vec3(h.x, h.y, h.z) })
  for (const c of found) mem.addUnique('chests', c.position)
  if (found.length) log('base', `adopted ${found.length} chest(s) around home`)
}

function baseZone () {
  const h = mem.get().home
  if (!h) return
  move.setZone('base', { x1: h.x - 5, y1: h.y - 3, z1: h.z - 5, x2: h.x + 5, y2: h.y + 6, z2: h.z + 5 })
  // the field is ours too: dirt for scaffold was dug out of it - cells gone to air, others buried, "0 just now"
  // planted for an hour (2026-09-23). Gathering keeps out of zones; the farm's own digs pass allowZones farm.
  // (a watered farm owns all the ground its water hydrates - farm.area, the square levelling works on - not the box
  //  round the cells planted today: the soil just outside that box was dug for scaffold dirt and walked through, the
  //  cells over it dropped, the box shrank and the next ring went - 21 cells down to 12 round a pocked pond by
  //  Notre-Dame, 2026-09-24)
  const f = mem.get().farm
  const a = f && farm.area ? farm.area(f) : null
  if (a) move.setZone('farm', a)
  else if (f && f.cells && f.cells.length) {
    const xs = f.cells.map(c => c.x); const ys = f.cells.map(c => c.y); const zs = f.cells.map(c => c.z)
    move.setZone('farm', { x1: Math.min(...xs), y1: Math.min(...ys) - 1, z1: Math.min(...zs), x2: Math.max(...xs), y2: Math.max(...ys) + 2, z2: Math.max(...zs) })
  } else move.setZone('farm', null)
  canefarm.applyZones() // (the cane beds: canefarm.js)
  cactusfarm.applyZones(); require('./grassway').applyZones() // (and the pots: cactusfarm.js; the grass's stair)
}

// ---- the decision -------------------------------------------------------------------------
// a dropped item within 10 (a few steps, the grave rule's reach) on our level that the build still wants: its name, or null.
// The build's plan is asked only when something lies there (wantedSet works the whole plan out)
let wantedTest = null
// (and that the pack has a place for: leather beside a full one was walked over for 9s, 2026-12-23 07:20)
function wantedDropOf (e) { try { const it = e.getDroppedItem(); return !!it && !!wantedTest && wantedTest(it.name) && inv.fits(bot, it.name) } catch { return false } }
function wantedDrop () {
  const near = act.droppedItems(bot, 10).filter(e => Math.abs(e.position.y - bot.entity.position.y) < 4 && !act.skippedDrop(e.id)) // (one the pickup gave up on is not offered again; audit)
  if (!near.length || !build.getJob()) return null
  wantedTest = mats.wantedSet(bot, { failOpen: true }); if (!wantedTest) return null // (no plan: nothing is wanted - never "everything"; audit)
  const e = near.find(wantedDropOf); if (!e) return null
  try { return e.getDroppedItem().name } catch { return null }
}
// A SPIDER NIGHT: string comes from spiders, and they are on the surface only at night - by day the hunt found them all deep
// in the rock, and a slept night spawns none: the hub's 23 carpets waited on string for good, 2026-10-04. While the build is
// short of it, a fit, armed bot stays up by its own door for them instead of the bed - spiders only: anything else about,
// or hurt, and it is the hideout's as ever (and creepers drawn to the door are 20 from the build, not on it)
const SPIDER_RE = /^(spider|cave_spider)$/
// (THE RAW SHORTFALL, as every trip's: asked of the plan's own string alone - laid as string, which this build has none of - the looms, candles and scaffolding short of 35 never
//  made a spider night, and with no web by the mine nothing else brought it, 2026-12-24. By the stock in hand, not by the round's last plan: the night's own picks count)
let stringRead = null
function stringNeeded () {
  try {
    const cs = build.cachedStatus(bot); if (!cs || !cs.need) return 0
    const have = inv.count(bot, 'string') + base.bankCount('string')
    if (!stringRead || stringRead.have !== have || stringRead.job !== cs.name || Date.now() - stringRead.t > 30000) stringRead = { have, job: cs.name, t: Date.now(), n: (mats.planFor(bot, cs.need).raw || {}).string || 0 }
    return stringRead.n
  } catch { return 0 }
}
function stringShort () { return stringNeeded() > 0 }
// (the night for the spiders or for the deep ore: the one that opens more cells - 28 for the string, one for the diamonds. Stone, the webs and the iron keep the mine's; a body down there already is never sent up for it - decide)
function spidersFirst () { const p = orchardPlan(); const d = deepNight(); return !!p && !!d && (p.stringCells || 0) > d.cells && !stoneShort() && !webNight() && !ironNight() }
// (never a third night up - phantoms come for a player 3 days unslept; and never with another player online: their bed skips the
//  night only if every player sleeps, and a bot on guard at its door kept the operator's night from passing; audit)
function spiderNightRested () { const d = mem.get().sleptDay; return d != null && day.dayNo(bot) - d < 2 }
function othersOnline () { try { return Object.values(bot.players).some(p => p && p.username && p.username !== bot.username) } catch { return true } }
// (fed is fed: it stands by its own door, the chests behind it - full at 20 with the pack emptied for the day's blocks, it was no night for spiders, 2026-12-24 06:52)
function spiderNightFit () { return spiderNightRested() && !othersOnline() && bot.health >= 18 && !!inv.bestWeapon(bot) && (inv.armorPoints(bot) >= 8 || !!inv.offhandShield(bot)) && (bot.food >= 18 || inv.foodPoints(bot) >= 10) && !!hut.doorApronStep() && hut.shellComplete(bot) }
// THE HIDEOUT'S CALL (step 0 of decide, and the running task's watch - one rule): its why (null: none) and the reads decide
// goes on with
// (asked mid-task too: decided only between tasks, a farm visit kept walking back out between flees with a pillager patrol
//  round the farm 36b from the door - flee, hold, release, the walk to the next cell, shot again - and died there, the
//  hideout taking the respawned bot in at once, 2026-11-15)
function hideoutRead (home, dHome) {
  const aroundAll = reflex.hostiles(20).filter(h => h.e.name !== 'bat' && levelWithUs(h) && onSurface(h.e))
  const around = aroundAll.filter(h => !pitted(h.e))
  const dim = world.dim(bot)
  // (by day too when shooters stand round home and the body can't take their arrows: a pillager patrol and two skeletons shot
  //  the bot four times in two minutes, each respawn walking back out to the grave, the farm, the tool chest, 2026-09-25)
  // (the exchange's arithmetic - reflex.outgunned - not "no shield and under 8 armour": four pillagers read as no reason to
  //  hide for an iron helmet, chestplate and shield, and the bot fought them by turns at the site, 2026-10-07 13:33. A bow
  //  ready is its own answer: shot from range, never walked into - the reflex's shoot row)
  const outgunned = reflex.outgunned(around) && !bowArmed()
  // (from dusk: the bed takes the dusk, and a night slept from dusk never came - the first evening went to bed at 19:58)
  // (the bed's own reach - 200 at dusk, 32 at night: it stands in for the bed wherever the bed would be chosen; held to 24 of home,
  //  the second evening went to bed from 41b out, 2026-10-04)
  const spiderNightOn = world.phase(bot) !== 'day' && !!home && dHome < (world.phase(bot) === 'dusk' ? 200 : 32) && stringShort() && spiderNightFit() && !held('spiderNight')
  const spidersOnly = around.length > 0 && around.every(h => SPIDER_RE.test(h.e.name)) // (the spider night's own game: no hideout from it)
  if (around.length && home && dHome < reflex.HIDEOUT_REACH && hut.shellComplete(bot) && (((dim || outgunned) && !reflex.beatable(around, dim)) || bot.health <= reflex.hurtLine()) && !(spiderNightOn && spidersOnly) && !held('hideout')) {
    return { aroundAll, around, dim, spiderNightOn, why: `${around.length} hostile${around.length > 1 ? 's' : ''} around home (${around.slice(0, 3).map(h => h.e.name).join(', ')}) - waiting inside` }
  }
  return { aroundAll, around, dim, spiderNightOn, why: null }
}
// IN THE MINE WHEN THE HIDEOUT'S CALL COMES: underground in our own mine the rock is the cover - the mine's own work goes on
// and anything else waits there (mineHold), never the walk out to the safehouse through what called it: the evening's walk
// home from the y66 level went up the stairs into two pillagers on the hillside by the entrance, the hideout's call
// taking over the same walk, and the unarmoured bot died at y81 in the stairway, 2026-11-15 09:17
const MINE_WORK = new Set(['ironTrip', 'nightMine', 'mineHold'])
function inMineUnder () { try { return mining.inOwnMine(bot) && !onSurface(bot.entity) } catch { return false } }
let mineCovered = null // (this round's step 0 in the mine: its why)
function decide () {
  mineCovered = null
  const d = decideInner()
  // (starving with nothing in the pack: the food rule goes through - hunger past its line is the surer death; audit)
  const starving = d.name === 'food' && bot.food <= 4 && !inv.foodItems(bot).length
  if (mineCovered && !MINE_WORK.has(d.name) && !starving) return { name: 'mineHold', why: `${mineCovered.replace(/ - waiting inside$/, '')} - in the mine, waiting under the rock (it was: ${d.name})` }
  // (let through on purpose against the call: never cut by it - the hideout's watch skips it; out of the hole, step 0 is the
  //  hideout's again. Cut, it came back each round and was cut again a second later; audit F57-1)
  if (mineCovered && starving) return Object.assign({}, d, { starving: true })
  return d
}
function decideInner () {
  const night = world.phase(bot) === 'night'
  const dusk = world.phase(bot) === 'dusk'
  const home = mem.get().home
  const dHome = home ? world.dist2(bot.entity.position, home) : Infinity
  const packFood = inv.foodPoints(bot)
  // FED ENOUGH FOR A NIGHT IN THE MINE: ONE bar for both mine rules (18 and 16). A night underground costs a few hunger
  // points; with hunger 13-17 and an empty pack neither the food rule (hunger <= 12) nor the mine fired, and the hub's
  // cobble waited out whole nights in the safehouse (2026-10-03). Above the food rule's own line, so the two never gap
  const nightFed = () => packFood >= 10 || bot.food > 12
  const bed = mem.get().bed

  if (override) return { name: override, why: 'operator' }

  // standing in someone else's place (a respawn at a bed of theirs, a walk that wandered in): out of it before anything
  // else, on our legs alone - and with no such way out, nothing at all: every other task digs, fells or builds (foreign.js)
  if (foreign.covers(world.feetPos(bot))) {
    if (!held('leaveForeign')) return { name: 'leaveForeign', why: "inside someone else's place - walking out, nothing broken or placed" }
    return { name: 'idle', why: "inside someone else's place and no way out that breaks nothing - waiting" }
  }

  // a bed standing in the safehouse is our bed, whoever put it there
  if (!bed && mem.get().hutPlan) {
    const hp = mem.get().hutPlan
    const inHut = world.findBlocks(bot, /_bed$/, { maxDistance: 6, count: 2, point: new Vec3(hp.home.x, hp.home.y, hp.home.z) }).find(b => move.insideHut(b.position))
    if (inHut) { mem.set('bed', { x: inHut.position.x, y: inHut.position.y, z: inHut.position.z }); log('dir', `the bed at ${move.fmt(inHut.position)} is mine`) }
  }

  // 0. mobs around home in the dim hours (or while badly hurt): wait them out walled into the safehouse.
  //    Every task below walks outside; at dawn the skeletons are not burning yet (three deaths at the
  //    doorstep in one morning: grave run, harvest, grave run)
  // (at the surface around us - a zombie in a cave under home is not at the door)
  // (and not one boxed into a pit it cannot walk out of - walls two high on all four sides - that cannot see us: four
  //  pillagers fell into the hole the bot died in, 11 blocks from the door, and the hideout waited on them 40 minutes and on,
  //  2026-10-04. One that sees us is the reflex's at once, as ever)
  // (pitted: with levelWithUs, at the file's top - the hideout's own wait asks it too)
  const { aroundAll, around, dim, spiderNightOn, why: hideoutWhy } = hideoutRead(home, dHome)
  if (hideoutWhy && !inMineUnder()) return { name: 'hideout', why: hideoutWhy }
  if (hideoutWhy) mineCovered = hideoutWhy // (the round goes on: mine work keeps the rock over it, the rest is mineHold - decide)
  // evening: be home before dusk, not at it - a 100-block walk begun at dusk arrives in the dark (a zombie
  // met the bot at its own door at hp 10)
  // (never on an expedition out: the nights are camped - walked home each evening, it never got past a day's walk out;
  //  audit 2026-09-28)
  if (home && world.phase(bot) === 'day' && world.tod(bot) >= EVENING && world.tod(bot) < 12000 && dHome > 32 && hut.shellComplete(bot) && !tooHurt() && !(expedition() && expedition().phase === 'out') && !held('goHome')) {
    return { name: 'goHome', why: `evening - home is ${Math.round(dHome)}b away, back before dark` }
  }
  // a grave right here (died in the safehouse, or beside it): pick it up whatever the hour - it
  // despawns, and it is a few steps - but not into the mob that put it there
  {
    const g0 = graves.bestGrave(bot)
    // (the whole list here, and the grave's cover: a pit's shooters see a body passing its rim - a grave beside the hole is in their line; audit)
    if (g0 && world.dist3(g0, bot.entity.position) < 10 && !aroundAll.some(h => h.d < 16) && !coveredGrave(g0) && !held('grave')) return { name: 'grave', why: `my grave is ${Math.round(world.dist3(g0, bot.entity.position))}b away - ${g0.items} items` }
  }
  // WHAT A FIGHT DROPPED THAT THE BUILD WANTS - a spider's string - picked up as the grave is: whatever the hour, a few steps
  // off, never into a mob. Left lying, the night's spider kills by the door gave nothing, and the day's hunt found spiders only
  // deep in the rock: 21 string the hub's carpets wait on, "2 trips found none", 2026-10-04
  {
    const loot = wantedDrop()
    // (never out of the safehouse after dark for it, and never below the hurt line - this row is before the heal; audit)
    // (AT DUSK ONLY WITH A ROUND AND THE WALK TO THE BED BOTH IN HAND BEFORE NIGHT: round after round for the teardown's dirt took all of a dusk, the bed 33b off was past the dark's walk and the
    //  night went into the mine, 2026-12-24 13:15. What lies there lies five minutes, and a night slept is over in seconds)
    const inTime = !dusk || !bed || world.ticksUntilNight(bot) > world.walkTicks(bot.entity.position, bed) + LOOT_MS / 50
    if (loot && inTime && !aroundAll.some(h => h.d < 16) && !((night || dusk) && move.insideHut(world.feetPos(bot))) && bot.health > reflex.hurtLine() && !held('loot')) return { name: 'loot', why: `${loot} on the ground beside me - the build wants it` }
  }

  // 1. night
  if (night || dusk) {
    // at dusk walk to the bed from anywhere near; once it is dark only if the bed is a few steps away
    // (a night walk home from the mine ended in a skeleton fight and a death 12 blocks from the bed)
    // (ONE night walk limit, for the bed and the mine alike: a 43b walk to the mine in the dark - the bed unreachable, the
    //  builder's walls round it - met two creepers, a witch and a skeleton, and died with an iron pickaxe, 2026-09-28)
    const nightWalk = dusk ? Infinity : 32
    // (the dusk's walk to the mine's head: as far as mineTheNight lets the dusk find the body from home, one number for the three - at 64 here a body tidying
    //  28b out on the far side of the house was 75b from the stairs, and went to bed with 43 webs waiting, 2026-12-23 11:33. 96b is 25s of the dusk's 45)
    const duskWalk = 96
    // (the night is free time for the mine when the build waits on stone: a bed skips it, and the mining then came out of
    //  the building daylight - the hub at 2659 waiting on smooth stone with 9 cobblestone to smelt, 2026-10-03. Short of
    //  stone for the next layers and a mine to work (or none yet: the dusk rule below starts one): mined, not slept)
    // (only when a mine rule below can take the night - the existing mine near enough, or none so the dusk rule starts one;
    //  else the bed as before: skipped with no mine rule able to fire, the bot dug a bunker beside its own bed; audit)
    const mm0 = mem.get().mine
    // (home asked for first, as the rules either side do: a mine dug before a home was set - the tools' cobblestone, the
    //  from-nothing start - read home's x off nothing here, and every decide() of that dusk and night threw: no bed, no
    //  bunker, no hut picked, the loop logging its error every 3s till morning)
    const mineCan = !held('nightMine') && (mm0 ? !!(mm0.entrance && home && world.dist2(mm0.entrance, home) < 48 && (world.dist2(bot.entity.position, mm0.entrance) < (dusk ? duskWalk : 32) || inMineUnder()) && (dusk || !move.insideHut(world.feetPos(bot)))) : dusk) // (the rules below exactly: night needs the night walk and the open air, a new mine dusk; audit)
    // (dusk finds the bot at the site, 40-60 blocks out: "within 32 of home" never held, and the rule never fired; at night,
    //  from home only - the dark walk; audit 2026-10-03)
    // (IN the mine already is nearer than any walk to it: at its face 113b from home the dusk sent it up and to bed)
    const mineTheNight = ((dusk ? dHome < duskWalk : dHome < 16) || inMineUnder()) && home && mineCan && build.getJob() && build.needsWork(bot) && nightFed() && inv.bestTool(bot, 'pickaxe', 8) && (mm0 ? nightPays() : stoneShort()) && !held('nightMine') // (a night mine just failed is no reason to refuse the bed; audit)
    // (the night mine chosen at dusk and failed - its walk refused - keeps the dusk's walk to the bed a minute and a half: the
    //  dusk is ~45s, the failure took 30, and night's 32-block limit left the bed 48b off - a bunker dug at the site and the
    //  night waited out, ~9 minutes a bed would have skipped, 2026-10-04)
    const mineFellThrough = !!failures.nightMine && Date.now() - failures.nightMine.at < 90000
    if (spiderNightOn && !inMineUnder() && (!mineTheNight || spidersFirst())) return { name: 'spiderNight', why: 'night - the build is short of string: up by the door for the spiders, not the bed' }
    if (bed && world.dist2(bed, bot.entity.position) < (dusk || mineFellThrough ? 200 : 32) && !mineTheNight && !held('sleep')) return { name: 'sleep', why: `${night ? 'night' : 'dusk'} - my bed is ${Math.round(world.dist2(bed, bot.entity.position))}b away` }
    // a working mine next to home turns the night into mining time: go down at dusk (a short walk)
    {
      const mm = mem.get().mine
      const mineReady = mm && mm.entrance && home && world.dist2(mm.entrance, home) < 48 && inv.bestTool(bot, 'pickaxe', 8) && nightFed()
      if (mineReady && (dusk || !move.insideHut(world.feetPos(bot))) && (world.dist2(bot.entity.position, mm.entrance) < Math.min(duskWalk, nightWalk) || inMineUnder()) && !held('nightMine')) return { name: 'nightMine', why: `${night ? 'night' : 'dusk'} - mining through the night in the mine next to home` }
      // NO MINE AT ALL (the last one abandoned - boxed in, blocked stairs): at dusk, at home, a new one - mining.mineFor sites it
      // (HOME_CLEAR..96 from home). Only an existing mine was ever worked at night, and after an abandon every night was
      // waited out in the safehouse with the build short of cobblestone (2026-10-03)
      if (!mm && dusk && home && dHome < 96 && inv.bestTool(bot, 'pickaxe', 8) && nightFed() && !held('nightMine')) return { name: 'nightMine', why: 'dusk - no mine left, starting a new one next to home for the night' }
    }
    // inside the safehouse with furniture in the pack: set it up (the bed means sleeping, not waiting)
    if (move.insideHut(world.feetPos(bot)) && furnishingInPack().length && !held('furnish')) return { name: 'furnish', why: `night in the safehouse - putting ${furnishingInPack().join(', ')} down` }
    // no bed placed but the safehouse stands: spend the night inside it
    // (a bed packed for the road is no reason to lie down outside the door, when the bed at home would not do; audit)
    if (home && dHome < 160 && hut.shellComplete(bot) && (!shelter.hasBedItem(bot) || (bed && dHome < 32)) && !held('hutNight')) return { name: 'hutNight', why: `${night ? 'night' : 'dusk'} - sheltering in the safehouse` }
    // carrying a bed (travelling, moving house): put it down and sleep - it skips the night
    // (the road's bed not with other players on: a night they are up for is not skipped, and was lain out in the open; audit)
    if (shelter.hasBedItem(bot) && !boat.swimming(bot) && !boat.inBoat(bot) && !(bed && othersOnline()) && !shelter.bedBeset(bot) && !held('sleepHere')) return { name: 'sleepHere', why: `${night ? 'night' : 'dusk'} - sleeping in the bed i carry` }
    // dusk and home (or the site that will be home) is within a short walk: get there, dig in there
    if (dusk) {
      const j = build.getJob()
      if (!home && j && world.dist2(bot.entity.position, j.origin) < 220 && world.dist2(bot.entity.position, j.origin) > 40 && !held('setHome')) return { name: 'setHome', why: `dusk - the build site is ${Math.round(world.dist2(bot.entity.position, j.origin))}b away, getting there before dark` }
      if (home && dHome > 24 && dHome < DUSK_HOME && !tooHurt() && !held('goHome')) return { name: 'goHome', why: `dusk - home is ${Math.round(dHome)}b away` }
    }
    const m = mem.get().mine
    const mineHere = m && (!home || world.dist2(m.entrance, home) <= 96)
    if (mineHere && inv.bestTool(bot, 'pickaxe', 4) && nightFed() && world.dist2(m.cursor, bot.entity.position) < 150 && (dusk || underground() || world.dist2(m.entrance, bot.entity.position) < nightWalk) && !held('nightMine')) return { name: 'nightMine', why: 'night - working the mine underground' }
    // (a mine to be underground IN: ashore by night under a cliff, 3519b from home, it set out for the mine at home - 2 minutes up a cave through a spider and two creepers, 2026-12-24 11:55.
    //  Too far for this night: dug in, below)
    if (underground() && (!m || world.dist2(m.cursor || m.entrance, bot.entity.position) < 150) && inv.bestTool(bot, 'pickaxe', 4) && !held('nightMine')) return { name: 'nightMine', why: 'night and already underground' }
    // afloat at night (a walk that ended in the sea): no bunker is dug in water and "staying put" there is treading
    // water until something drowns us - make for land (by boat when it is far)
    if ((boat.swimming(bot) || boat.inBoat(bot)) && !held('ashore')) return { name: 'ashore', why: 'night and afloat - making for land' }
    if (!held('bunker')) return { name: 'bunker', why: 'night, no bed in reach - digging in' }
    return { name: 'idle', why: 'night and no shelter worked - staying put, reflexes on guard' }
  }

  // 1b. hurt: heal before going anywhere. At home a player tops up before heading out (regeneration: a point every
  //     4s on a full bar - a minute in the safehouse, not a trip at hp 13 into a skeleton); away, a trip that has
  //     reached the hurt line stops and heals (home, when it is near).
  // (and out on an expedition, whole before going on: healed to just past the hurt line, it walked on at hp 7 with a
  //  pillager shooting, 700b from home - 2026-09-28)
  if (bot.health < 20 && canHeal() && (dHome < 24 || tooHurt() || (expedition() && bot.health < EXPEDITION_HP)) && !held('heal')) return { name: 'heal', why: `hp ${Math.round(bot.health)}${tooHurt() ? ' (at the hurt line ' + Math.round(reflex.hurtLine() * 10) / 10 + ')' : ''} - healing before going on` }

  // 2. graves worth going back for
  const g = graves.bestGrave(bot)
  // going back for a grave empty-handed walks into whatever killed us: re-arm first (tools come next)
  // (not back into what killed us: a shooter covering the grave or a creeper at it is still there - the second walk into the
  //  skeleton valley fell 13 blocks and fought at hp 11, 2026-09-28; the grave waits for the ground to clear; audit)
  const graveCovered = g0 => coveredGrave(g0)
  // (the GRAVE IS THE RE-ARM when the weapon is in it and none is in the chests: re-armed first, the tools task walked 140
  //  blocks out for acacia to make a wooden pickaxe while the 187-item grave's twelve minutes ran out 60 blocks from home,
  //  2026-10-03. By day, uncovered, the trip's caution on - the reflex's cover and flight as on any trip)
  const graveArms = gg => !!gg && !!mem.get().home && world.dist2(gg, mem.get().home) < 96 && (gg.valuable || []).some(n => /_(sword|axe)$/.test(n)) && !Object.keys(base.bankCounts()).some(n => /_(sword|axe)$/.test(n)) && world.phase(bot) === 'day'
  if (g && !held('grave') && (inv.bestWeapon(bot) || world.dist3(g, bot.entity.position) < 10 || graveArms(g) || armourBack(g)) && !graveCovered(g)) return { name: 'grave', why: `grave ${Math.round(world.dist2(g, bot.entity.position))}b away with ${g.items} items` }

  // 2a. our bed is not our spawn (another player slept on the account; the bed was moved): used by day, at once - a death
  //     sent the bot to someone else's base 1500 blocks from its grave while it waited for night (2026-10-02)
  {
    const b = mem.get().bed; const s = mem.get().spawnSetAt
    if (b && !(s && s.x === b.x && s.y === b.y && s.z === b.z) && world.dist2(b, bot.entity.position) < 96 && !tooHurt() && !held('setSpawn')) return { name: 'setSpawn', why: 'my respawn point is not at my bed - setting it there' }
  }

  // 2b. carrying the base's furniture while standing at a finished safehouse: seconds of work that
  //     anchor spawn (a bed) and store the haul - before anything that is not an emergency
  if (home && dHome < 48 && bot.food > 8 && hut.shellComplete(bot) && furnishingInPack().length && !held('furnish')) return { name: 'furnish', why: `putting ${furnishingInPack().join(', ')} in the safehouse` }

  // 2c. seeds and no farm at this home: plant first (a minute of work; the food that never runs out)
  if (home && dHome < 64 && bot.food > 6 && (farm.farm() === null || !farm.farmIsHome(bot)) && (inv.count(bot, 'wheat_seeds') + base.bankCount('wheat_seeds')) >= 4 && !held('farm')) return { name: 'farm', why: 'seeds on hand and no farm at this home - planting before anything else' }

  // 3. hunger with nothing to eat (a full belly and an empty pack is not an emergency - animals met
  //    along the way top the pack up, and the farm feeds us long-term)
  { const why = hungerCall(); if (why && !foodHeld()) return { name: 'food', why } }
  // (health only comes back on a full belly, hunger >= 18: hurt + not full = food is the medicine - hungerCall)
  // badly hurt, nothing to eat and the food search came back empty: don't wander about at 4 hp - wait
  // it out walled into the safehouse, stepping out only for crops as they ripen
  if (bot.health <= 8 && bot.food < inv.REGEN_FOOD && packFood < 6 && cooling('food') && home && dHome < 220 && hut.shellComplete(bot) && !held('recover')) return { name: 'recover', why: `hp ${Math.round(bot.health)}, no food to be had - resting in the safehouse until crops ripen` }

  // 4. basic tools
  const kit = missingKit()
  if (kit.length && !held('tools')) return { name: 'tools', why: 'missing ' + kit.join(', ') }
  // a bed to CARRY first (shelter first still holds: it goes down in the safehouse once the shell stands; till then it is
  // slept in where the night finds us - sleepHere). Without one every death respawned 2200 blocks away at world spawn,
  // three treks back in a day (2026-09-27)
  // (only while a death would respawn far off: at a base by the world spawn it bought nothing ahead of the safehouse - two
  //  five-minute sheep hunts with the shell at 52/149, 2026-10-03; the bed still comes once the shell stands, below.
  //  0,0,0 is the client's default before the server says - unknown, so the bed first as before)
  const sp = bot.spawnPoint; const spawnFar = !(sp && (sp.x || sp.y || sp.z)) || world.dist2(sp, home || bot.entity.position) > 128
  if (!bed && !shelter.hasBedItem(bot) && spawnFar && world.phase(bot) === 'day' && bedObtainable() && !held('bed')) return { name: 'bed', why: 'no bed - getting one to carry (spawn is where i sleep)' }

  // 5. home
  // (no home: setHome, or - while it cools after a failure - nothing; every task below assumes a home; audit)
  if (!home) return held('setHome') ? { name: 'idle', why: 'no home yet - choosing one again shortly' } : { name: 'setHome', why: 'no home yet' }
  if (dHome < 160 && hut.siteGone(bot) && !held('abandonHome')) return { name: 'abandonHome', why: `the ground under the home at ${move.fmt(home)} is gone - choosing a new home` }
  // (in our own mine is at work, not astray: a staircase from y113 to y16 runs ~100 blocks out, and the face 116 blocks
  //  from home sent the bot home every time a mining task returned - a pickaxe worn out, a batch done - 2026-09-24)
  // (dawn out there: the night's mobs are not burning yet - home's hideout rule keeps the bot walled in till full light,
  //  and 700b out it dug out of the bunker at the first day tick into whatever stood round the hole: the same wait -
  //  audit 2026-09-28)
  // (only when really dug in - walled round and roofed; caught in the open, it digs in now: idling at the rim under a
  //  "dug in" label would be a lie - audit 2026-09-28)
  if (expedition() && dim && around.length) {
    const me = world.feetPos(bot); const roof = world.at(bot, me.x, me.y + 2, me.z)
    const dugIn = shelter.enclosedHere(bot) && !!roof && world.isSolid(roof)
    if (dugIn) return { name: 'idle', why: `dawn at camp with ${around.length} hostile${around.length > 1 ? 's' : ''} about (${around.slice(0, 3).map(h => h.e.name).join(', ')}) - staying dug in till full light` }
    if (!held('bunker')) return { name: 'bunker', why: `dawn in the open with ${around.length} hostile${around.length > 1 ? 's' : ''} about - digging in till full light` }
  }
  { const e = expedition(); if (e && world.phase(bot) === 'day' && !tooHurt() && (bot.health >= EXPEDITION_HP || !canHeal()) && !held('expedition')) return { name: 'expedition', why: e.phase === 'back' ? `back from the ${e.raw} expedition (${e.why}) - ${Math.round(dHome)}b to home` : `on an expedition for ${e.raw}${e.to ? ' toward the ' + e.to.biome : ''} - night ${e.nights + 1}${e.nights < MAX_NIGHTS ? ` of ${MAX_NIGHTS} at most` : `, past its ${MAX_NIGHTS}`}` } }
  if (dHome > 96 && !expedition() && !mining.inOwnMine(bot) && !tooHurt() && !held('goHome')) return { name: 'goHome', why: `${Math.round(dHome)}b from home` }

  // 5b. at home with a haul in the pack: put it in the chest (a player empties their pockets at home)
  if (dHome < 24 && (mem.get().chests || []).length && depositHaulSize(stockKeep) >= 64 && !held('deposit')) return { name: 'deposit', why: `home with ${depositHaulSize(stockKeep)} items to store` }

  // 5c. plant first (a minute of work, renewable food), then top up the food buffer while it is easy -
  //     starving first and searching second killed the bot twice
  if (dHome < 64 && (farm.farm() === null || !farm.farmIsHome(bot)) && (inv.count(bot, 'wheat_seeds') + base.bankCount('wheat_seeds')) >= 4 && !held('farm')) return { name: 'farm', why: 'seeds in hand and no farm at this home' }
  if (packFood < 12 && bot.food <= 12 && !held('food')) return { name: 'food', why: `food buffer low (pack ${packFood} pts, hunger ${bot.food})` }
  // THE EVENING AT HOME, THE BUILD'S PREP: the furnaces collected and loaded, the charcoal, the crafts for the next layers -
  // in a castle round they were its first minutes (135s, 0 placed, 2026-10-03); done at home in the day's last minutes they
  // take the place of the next round's own, and the furnaces smelt through the night. Below survival (food, graves, tools). Once a day, stopped by dusk, a hostile near, or a hurt
  // body at the next furnace (operator: never build at night; "it can mine and maybe do other stuff at night thats safe")
  if (home && world.phase(bot) === 'day' && world.tod(bot) >= EVENING && world.tod(bot) < 12000 && dHome <= 32 && build.getJob() && build.needsWork(bot) && mem.get().eveningPrepDay !== day.dayNo(bot) && bot.health > reflex.hurtLine() && !prepThreat() && !held('eveningPrep')) return { name: 'eveningPrep', why: "evening at home - the build's smelting and crafts before dark" }

  // FIRST THING IN THE DAY: a far trip refused for want of daylight goes before the day's rounds - asked at the end of a
  //  castle round, the dark oak trip came each day with 2300 ticks left and was "not today" three days running, the castle
  //  standing on it (2026-09-28). An expedition from here: it camps where the night finds it
  // (its food first: the expedition goes with FOOD_OUT packed, and nothing else ever packs it - the food rules keep a 12-point
  //  buffer, so "waits on food (10 pts packed, 50 wanted)" put the spruce off every morning and the trip was dropped,
  //  2026-10-04. The food task's target is FOOD_OUT then: one number for the gate and its producer - threshold seams)
  // (NO NEST LIVES BY HOME AND THE STANDING BUILD'S COPPER WANTS WAX: the nearest one seen, as a plant seen past a day's walk; a nearer one is a day's trip)
  if (home && dHome < 64 && world.phase(bot) === 'day' && !mem.get().farTrip && !expedition() && !held('farTrip')) {
    const combs = build.combsShort(bot)
    if (combs > 0 && !forage.nestByHome(bot)) { const L = forage.nestLead(); if (L) { if (!L.overnight) forage.spotOut('honeycomb', L) /* (an expedition counts itself at its start) */; mem.set('farTrip', { raw: 'honeycomb', land: L, kind: 'land', n: combs, day: day.dayNo(bot) }); log('dir', `${combs} honeycomb short and no bees by home - the nest seen ${Math.round(L.d)}b off is the next far trip`) } }
  }
  { let ft = mem.get().farTrip
    if (ft && ft.day == null) { ft = Object.assign({}, ft, { day: day.dayNo(bot) }); mem.set('farTrip', ft) } // (one saved before the day was kept; audit)
    if (ft && day.dayNo(bot) > ft.day + 1) { mem.set('farTrip', null); ft = null } // (put off at dusk, run the next day - a day later it is stale)
    // (only when the food is all it waits on: the gear first - the iron and tools rules answer that, no packing, no retries)
    // (a plant's land - kind 'land' - is a day trip, there and back by dusk: no expedition kit, no camp food; its own walk
    //  is judged at the start by forage's landTrip. Never the day it was booked: refused for the daylight, it would be booked
    //  and refused again every round)
    // (a land past a day's walk there and back - forage.landLead's overnight - is an expedition's: the kit and the camp food)
    if (ft && ft.raw === 'cactus' && cactusfarm.grows(bot)) { mem.set('farTrip', null); log('dir', 'cactus: it grows by home - its far trip is off'); ft = null } // (booked before the seed was home)
    const land = !!ft && ft.kind === 'land' && !overnightLand(ft)
    const fit = ft && world.phase(bot) === 'day' && world.ticksUntilNight(bot) > (!land && nightPays() ? HALF_DAY : 2400) && !expedition() && (land ? day.dayNo(bot) > ft.day && bot.health >= 16 && !!inv.bestWeapon(bot) && (bot.food >= 14 || packFood >= 6) : expeditionReadyBarFood())
    if (fit && !land && packFood < foodOut(ft) && !held('food') && !held('farTrip')) return { name: 'food', why: `${ft.raw}: the far trip waits on food - packing ${foodOut(ft)} pts (${packFood} now)` }
    if (fit && !held('farTrip')) return { name: 'farTrip', why: `${ft.raw} - ${overnightLand(ft) ? 'the expedition, setting out by day (nights camped)' : 'the far trip, first thing in the day'}` } }
  // 6. food: cook what we carry; harvest a ripe farm
  if (inv.rawFoodCount(bot) >= 3 && dHome < 64 && !held('cook')) return { name: 'cook', why: `${inv.rawFoodCount(bot)} raw food to cook` }
  // saplings on hand and room for them in the orchard (empty spots, or fewer trees than the build still needs)
  {
    orchardPlan() // (the demand as last worked out - never the zero a restart leaves until the next home jobs)
    const saps = orchard.saplingCount(bot) + inv.count(bot, 'dark_oak_sapling') + Object.entries(base.bankCounts()).filter(([n]) => orchard.ANY_SAP_RE.test(n)).reduce((a, [, c]) => a + c, 0)
    const sc = orchard.sapCounts(bot, base.bankCounts()) // (the saplings to hand, the bank's included: the planter's own rule)
    const o = orchard.orchard()
    if (dHome < 64 && world.phase(bot) === 'day' && saps > 0 && orchard.plantable(bot, sc, demandTrees) && !held('plant')) return { name: 'plant', why: `${saps} saplings for the orchard (${o ? o.spots.length : 0} spots; ${demandTrees.squares} squares and ${demandTrees.singles} singles wanted)` }
  }
  // GROWN TREES THE BUILD IS SHORT OF, cut when there are a few: a grown tree only waits for a log trip, and while it stands
  // its spot grows nothing - the orchard's yield is its cut-and-replant cycle. The whole build's shortfall decides (the window
  // may want no wood at all while the roofs' 700 spruce logs are hours of growth away), three singles or a square at a time
  // (only while a build wants work: a plan from a finished or unset job would fell on for nothing - and is dropped, below)
  {
    const op = orchardPlan()
    if (op && op.short && dHome < 64 && world.phase(bot) === 'day' && !held('orchardHarvest') && build.getJob() && build.needsWork(bot)) {
      const ripe = ripeTrees(op)
      if (ripe.list.length >= 3 || ripe.list.some(t => t.quad)) return { name: 'orchardHarvest', why: `${ripe.list.length} grown tree${ripe.list.length > 1 ? 's' : ''} in the orchard of a wood the build is short of (${ripe.kinds.map(n => op.short[n] + ' ' + n).join(', ')})` }
    }
  }
  // the cane farm: seeded, watered, planted and cut while the build is short of cane (canefarm.work - the one rule for this and the task)
  if (dHome < 64 && world.phase(bot) === 'day' && !held('caneFarm')) { const w = canefarm.work(bot, caneArgs()); if (w) return { name: 'caneFarm', why: w.why } }
  // the cactus grown by home: its plants cut and planted again (cactusfarm.work - the one rule for this and the task)
  if (dHome < 64 && world.phase(bot) === 'day' && !held('cactusFarm')) { const w = cactusfarm.work(bot, cactusfarm.sums(bot)); if (w) return { name: 'cactusFarm', why: w.why } }
  // the moss just fetched: its bed first, before the builder has the last of it (forage.bedDue)
  if (dHome < 64 && world.phase(bot) === 'day' && world.ticksUntilNight(bot) > 1200 && !held('mossBed') && forage.bedDue(bot)) return { name: 'mossBed', why: 'moss at hand - a bed of it by home grows the rest and the azaleas' }
  // the bee nest by home, while the build is short of comb: each time it is full, with the day left for it (forage.ripeNest)
  // (its shears' two ingots are the iron trip's when there are none: a way down of its own for two, bare, and up again, and the shield's one next)
  if (dHome < 64 && world.phase(bot) === 'day' && !held('honey') && !(ironStock() < IRON_COST.shears && ironWanted().includes('shears'))) { const n = honeyReady(); if (n) return { name: 'honey', why: `the bee nest at ${move.fmt(n.position)} is full - ${honeyShort()} honeycomb short` } }
  // the sheep pen: built while the build wants wool, then stocked and bred (pen.work: the one rule for this and the task)
  // (a gap in a stocked pen's fence is the gate's errand - the flock walks out; audit)
  // (ahead of the build only the pen's short jobs at home - a gate, the shearing, the breeding - or anything when the build's
  //  band itself waits on wool; the long ones, a flock led in from 180 blocks out, a new pen's fence wood, go in the build's
  //  gaps (9c): the hub's 23 carpets - decoration, holding nothing up - cost two mornings of sheep trips, 2026-10-03)
  if (dHome < 64 && world.phase(bot) === 'day' && !held('pen')) { const w = pen.work(bot, penArgs()); if (w && (PEN_SHORT.has(w.kind) || (w.kind === 'build' && pen.pen() && (pen.observe(bot) || { n: 0 }).n > 0) || woolHolds())) return { name: 'pen', why: w.why } }
  // the cattle: the same pen, for leather. Its short jobs at home as the sheep's; of the long ones - the fence, the lead - ONE A
  // DAY ahead of the build: a herd takes hours to grow, and begun when the build has nothing else left it is all still to wait for
  if (dHome < 64 && world.phase(bot) === 'day' && !held('cowPen')) { const w = pen.cows.work(bot, cowArgs()); if (w && (PEN_SHORT.has(w.kind) || (w.kind === 'build' && pen.cows.pen() && (pen.cows.observe(bot) || { n: 0 }).n > 0) || (mem.get().cowLongDay !== day.dayNo(bot) && world.ticksUntilNight(bot) > 6000))) return { name: 'cowPen', why: w.why } }
  // (the harvest when the bread runs low, not every morning: the crop keeps on the stalk, and harvesting and
  //  replanting 71 cells took two minutes of every ten-minute day with 31 bread in the pack, 2026-09-26)
  if (farm.farm() && dHome < 64 && farm.ripeCount(bot) >= 8 && (foodStock() < FOOD_WANTED || herdWheat(HERD_LOW) > 0) && !held('harvest')) return { name: 'harvest', why: `${farm.ripeCount(bot)} wheat ripe` }

  // 7. base infrastructure - SHELTER FIRST: nothing of value (bed, bank) sits in the open, so the
  //    safehouse goes up before the bed and the chest go down inside it
  if (dHome < 64) {
    if (hut.collidesWithBuild(bot) && !held('relocate')) return { name: 'relocate', why: 'the safehouse stands on the build footprint - moving house' }
    if (!hut.complete(bot) && !held('hut')) { const s = hut.status(bot); return { name: 'hut', why: `the safehouse is ${s ? s.done + '/' + s.total : 'not started'}` } }
    if (hut.shellComplete(bot) && furnishingInPack().length && !held('furnish')) return { name: 'furnish', why: `putting ${furnishingInPack().join(', ')} in the safehouse` }
    if (!(mem.get().chests || []).length && !held('chest')) return { name: 'chest', why: 'no storage at home' }
    if (farm.farm() && farm.farmHome && !farm.farmIsHome(bot) && inv.count(bot, 'wheat_seeds') + base.bankCount('wheat_seeds') >= 4 && !held('farm')) return { name: 'farm', why: 'the farm belongs to the old home - planting one here' }
    if (!bed && bedObtainable() && !held('bed')) return { name: 'bed', why: 'no bed - spawn is not anchored at home' }
    // no sheep known: one short search a day (woolSearchDue) - with no flock in memory the rule above never fired, and every
    // night at the spawn hub was 7 of 20 minutes waited out in the safehouse, the build standing (2026-10-03)
    if (!bed && !held('bed') && woolSearchDue()) return { name: 'bed', why: "no bed and no sheep known - the day's sheep search (a bed skips the night)" }
    // a spare stone kit in the chest: a death respawns us beside it instead of sending us 100 blocks for logs
    if (dHome < 32 && SPARE_KIT.some(t => base.bankCount(t) < 1) && stock('cobblestone') >= 10 && !held('spareKit')) return { name: 'spareKit', why: 'no spare tools in the chest - making a set' }
    // light the ground around home: no mobs spawning at the door means nights asleep, not on guard
    if (dHome < 32 && world.phase(bot) === 'day' && world.tod(bot) < 10000 && !held('lightBase') && (inv.count(bot, 'torch') + base.bankCount('torch') >= 4 || inv.count(bot, 'coal') + base.bankCount('coal') + inv.count(bot, 'charcoal') >= 1)) {
      const dark = lights.darkSpots(bot).length
      if (dark >= 3) return { name: 'lightBase', why: `${dark} dark spots around home where mobs spawn` }
    }
    // a dry farm starves us: water it as soon as there is iron for a bucket
    if (farm.farmIsHome(bot) && farm.canHydrate(bot) && !held('hydrate')) return { name: 'hydrate', why: 'the farm is dry - bringing water to it' }
    if (farm.farmIsHome(bot) && farm.waterNeedsFixing(bot) && !held('fixWater')) return { name: 'fixWater', why: 'water is running over the crops - putting it back in its hole' }
    if (!farm.farm() && !held('farm')) return { name: 'farm', why: 'no farm - bread does not run out like animals do' }
    // a farm to walk: one soil level, nothing but crops on it (the operator asked for it clean and flat)
    if (farm.farm() && farm.farmIsHome(bot) && farm.farm().water && !farm.waterNeedsFixing(bot) && world.phase(bot) === 'day' && !farm.farmLevel(bot) && !held('levelFarm')) return { name: 'levelFarm', why: `the farm is uneven or cluttered (${farm.levelWork(bot).length} fixes)` }
    // (a stray shaft on the grounds that someone fell into: capped flush, before anything else here - see reflex's fall line)
    if (world.phase(bot) === 'day' && (mem.get().shaftsToFill || []).length && !held('fillShaft')) return { name: 'fillShaft', why: `${mem.get().shaftsToFill.length} hole${mem.get().shaftsToFill.length > 1 ? 's' : ''} on the grounds that I fell into - capping ${mem.get().shaftsToFill.length > 1 ? 'them' : 'it'}` }
    // a watered plot still at its starting size: widen it to everything the water reaches
    if (farm.farm() && farm.farmIsHome(bot) && farm.farm().water && farm.farm().cells.length < 60 && farm.farmLevel(bot) && farm.fullPlot(bot, farm.farm()).length > farm.farm().cells.length && inv.count(bot, 'wheat_seeds') + base.bankCount('wheat_seeds') >= 8 && !held('farm')) return { name: 'farm', why: `the farm is ${farm.farm().cells.length} cells - widening it to all the water reaches` }
    if (farm.farm() && farm.farmIsHome(bot) && !farm.waterNeedsFixing(bot) && inv.count(bot, 'wheat_seeds') + base.bankCount('wheat_seeds') >= 4 && farm.unplantedCount(bot) >= 8 && !held('farm')) return { name: 'farm', why: `${farm.unplantedCount(bot)} farm cells unplanted and ${inv.count(bot, 'wheat_seeds')} seeds in hand` }
  }

  // 8. iron gear when the iron is on hand
  const iron = ironIngots() // (the furnaces' batch counted: the task collects it - iron())
  const raw = ironRaw()
  const wanted = ironWanted()
  if (wanted.length && !held('iron')) {
    const cheapest = wanted.map(n => IRON_COST[n]).sort((a, b) => a - b)[0]
    if (iron + raw >= cheapest) return { name: 'iron', why: `${iron} ingots + ${raw} raw iron - making ${wanted[0]}` }
  }
  // 8b. no iron for the gear the body lacks: go and dig it. Iron gear used to wait for iron "on hand" - and iron only
  // came as the build's own share, turned up whenever its layers got to it. Unarmoured and shieldless, the bot lost
  // four skeleton trades in an hour building (2026-09-25). The shield and armour's iron before the build's blocks.
  const gearShort = gearIronShort()
  // (a trip that came back with no iron is not made again until iron turns up some other way - the build's own cobble
  //  tunnel takes the ore in its walls: then there is iron to be found. A timed backoff let dry trips win every
  //  morning, four hours without a block placed; clearing it on any placement still spent a trip a day, 2026-09-25)
  const dry = mem.get().ironTripDry
  // (a dry trip under another way of mining says nothing about this one: tunnelling to known veins since 2026-09-26)
  // (the mark clears on iron GAINED since: a death or a craft that spent iron lowers the baseline, else the old count was
  //  never reached again and no trip ever went - audit #41)
  if (dry && dry !== true && dry.method === ORE_METHOD && ironStock() < dry.stock) mem.set('ironTripDry', Object.assign({}, dry, { stock: ironStock() }))
  if (dry && (dry === true || dry.method !== ORE_METHOD || ironStock() > mem.get().ironTripDry.stock)) mem.set('ironTripDry', null)
  // (the daylight for a deep trip: stairs down and the walk back up - two minutes' margin sent the bot up 95 blocks of rock in
  //  the dark, 2026-10-02; audit)
  // (ahead of the build only for the gear that carries the fights: the legs and the feet's 13 ingots took 46% of a morning
  //  after a death, the castle 2%, 2026-10-03 - they go in the castle's gaps, below)
  // (not with a fresh grave of ours waiting - covered, it waits for the ground to clear, and a trip away from it outlives the
  //  server's grave: 447 items and the armour the trip went to replace, nearly lost to an iron trip, 2026-10-03)
  // (and from home: out in the country the way home comes first, held for its half minute or not - goHome's own line)
  const ironTripOk = () => gearShort > 0 && (dHome <= 96 || mining.inOwnMine(bot)) && !graves.bestGrave(bot) && !mem.get().ironTripDry && world.phase(bot) === 'day' && world.ticksUntilNight(bot) > 6000 && !held('ironTrip')
  if (gearIronShort(true) > 0 && ironTripOk()) { ironTripCore = true; return { name: 'ironTrip', why: `${gearIronShort(true)} iron short for ${wanted.filter(n => tripGear(n) && !LOW_GEAR.has(n)).join(', ')} - mining for it` } }

  // 9. the build
  // (with its own backoff: a castle step failing in 30ms was retried 26 times in a second)
  // (derived from the world, never a latch: a finished build that loses blocks - a creeper - is work again)
  // (not in the day's last minutes: a round that can only be cut short at once spun - castle, placed 0, deposit, castle
  //  - every three seconds at dusk once a dusk-cut round stopped counting as a failure, 2026-09-27)
  // (a debt cap on our own litter: in the castle's gaps only, it never came - the castle always has work - and 211 pillars
  //  and stepping stones stood round home by the evening, cobble towers on the treetops the operator asked about,
  //  2026-09-28. Past LITTER_CAP it goes before the castle: one walk takes down dozens)
  // (once a day at most ahead of the castle - twice took 623s of a 25-minute day, the castle 248s, 2026-09-28: from 211 pending, a run of 12 columns at a time would take most of a day - the
  //  backlog drains over days, the stepping stones' price stops it growing; audit)
  // (a new day the way watchNights reads one - a night seen, or the clock wrapped past dawn in a bed - never bot.time.day)
  // (kept in memory: a module variable was reset by every restart, and a deploy day ran the tidy ahead three times)
  const tidyFirst = mem.get().tidyFirst || { day: null, n: 0 }
  { const d = day.dayNo(bot); if (tidyFirst.day !== d) { tidyFirst.day = d; tidyFirst.n = 0; mem.set('tidyFirst', tidyFirst) } } // (a new day: day.js)
  if (tidyFirst.n < 1 && dHome < 64 && world.phase(bot) === 'day' && !nightSoon() && !held('tidy')) {
    seedLitter()
    const n = litter.pending(bot, mem.get().home, 96).length
    if (n >= LITTER_CAP) { tidyFirst.n++; mem.set('tidyFirst', tidyFirst) }
    if (n >= LITTER_CAP) return { name: 'tidy', why: `${n} blocks of ours left standing round home (pillars, stepping stones) - past ${LITTER_CAP}, before the castle` }
  }
  // (the site's old scaffold, once a day ahead of the castle - build.siteScaffoldTeardown; the same day as the tidy's)
  if (dHome < 64 && world.phase(bot) === 'day' && !nightSoon() && !held('siteTidy') && build.getJob()) {
    const sd = mem.get().siteTidy || { day: null, done: false }
    { const d = day.dayNo(bot); if (sd.day !== d) { sd.day = d; sd.done = false; mem.set('siteTidy', sd) } } // (a new day: day.js)
    // (the site diff is a pass over the box: asked every 5 minutes at most, never every decision - body first)
    // (nothing to place since yesterday: the morning is for the trip that ends that - the ink's fitted the day at tod 2400 and no more at 4700 - and the idle hours take it, below)
    // (nor with the last cells left: nothing is built over it any more, the round they take is a minute, and a trip far enough fits the early morning alone - eight looms waited
    //  behind 225s of it for 19 blocks and no trip fitted that day, 2026-12-24 10:57. The idle hours, below)
    // (THE ROOM IS WHERE THE CASTLE'S OWN ROUND SAYS NOTHING FITS ANY MORE, not the idle hours: the pens, the castle again and the evening fill those - the rule below was reached twice in
    //  29 hours and never took a block, and the scaffold would stand till the finish; audit 347)
    const today = day.dayNo(bot); const gap = noPickDay === today
    if ((gap || (!sd.done && !buildDry((build.getJob() || {}).name, false))) && (Date.now() - siteTidyAsked > 300000 || (gap && gapTidyDay !== today))) {
      siteTidyAsked = Date.now(); if (gap) gapTidyDay = today
      // (what the teardown would TAKE, not all that stands: the builder's own from the band up are kept, and counted they
      //  fired the teardown every game day - 4 minutes for ~25 blocks, 2026-09-29)
      const n = !gap && build.nearlyDone(bot) ? 0 : build.siteScaffoldTakeable(bot)
      if (n >= 20) { sd.done = true; mem.set('siteTidy', sd); return { name: 'siteTidy', why: `${n} scaffold blocks of ours to take down round the site - ${gap ? 'the castle has nothing that fits today' : `the day's teardown, before the castle`}` } }
    }
  }
  // A FRESH CRATER is put back before the build, while it is a hole in the walks: the operator, 2026-10-04 - holes about the
  // place make the walking harder (a natural pit by the mine cost 40-80s a mine walk all evening). A blast's cells within
  // the half hour; older scars wait for the build's gaps (9c below - a new base once spent its first hour on them)
  if (world.phase(bot) === 'day' && dHome < 96 && !nightSoon() && !held('fillFreshCraters')) { const cr = require('./craters'); const n = cr.open(bot).filter(cr.fresh).length; if (n) return { name: 'fillFreshCraters', why: `${n} cells a blast just took round home and the site - put back before the build` } }
  if (mem.get().build && build.getJob() && build.needsWork(bot) && !nightSoon() && !homeByDark() && !held('castle') && !stoodStill()) {
    return { name: 'castle', why: 'working on ' + mem.get().build.name }
  }
  // 9b. the rest of the iron gear - legs and feet - in the castle's gaps (held, waiting, between rounds)
  if (ironTripOk()) { ironTripCore = false; return { name: 'ironTrip', why: `${gearShort} iron short for ${wanted.filter(n => ARMOUR_GEAR.has(n)).join(', ')} - mining for it (the castle has nothing for me now)` } }
  // 9c. the grounds made good - a blast's craters put back (craters.js), the yard's holes filled and stray blocks down - in
  //  the build's gaps: ahead of it, a new base by the world spawn spent its first hour on lighting, craters and the yard
  //  with the hub not begun (2026-10-03); the operator: cleaning up after the build is fine. (A shaft someone can fall
  //  into is still capped first, above.)
  if (world.phase(bot) === 'day' && dHome < 96 && !nightSoon() && !held('fillCraters')) { const n = require('./craters').open(bot).length; if (n) return { name: 'fillCraters', why: `${n} cells a blast or a walk took round home and the site - putting the ground back` } }
  if (dHome < 64 && world.phase(bot) === 'day' && !nightSoon() && hut.complete(bot) && !held('levelYard')) { const n = hut.yardWork(bot).length; if (n) return { name: 'levelYard', why: `the yard has ${n} holes or stray blocks` } }
  // (the pen's long jobs: see the pen rule above)
  if (dHome < 64 && world.phase(bot) === 'day' && !nightSoon() && !held('pen')) { const w = pen.work(bot, penArgs()); if (w) return { name: 'pen', why: w.why + ' (the build has nothing ready)' } }
  if (dHome < 64 && world.phase(bot) === 'day' && !nightSoon() && !held('cowPen')) { const w = pen.cows.work(bot, cowArgs()); if (w) return { name: 'cowPen', why: w.why + ' (the build has nothing ready)' } }
  // 10. our own pillars and stepping stones left standing round home (a batch: one walk takes down many - LITTER_BATCH) -
  //  in the castle's gaps only (held, waiting, the day's end): tidying ahead of it took 40 minutes of a morning, the
  //  castle idle (single goal: the build; audit 2026-09-28)
  if (dHome < 64 && world.phase(bot) === 'day' && !held('tidy')) {
    seedLitter()
    const n = litter.pending(bot, mem.get().home, 96).length
    if (n >= LITTER_BATCH) return { name: 'tidy', why: `${n} blocks of ours left standing round home (pillars, stepping stones)` }
  }
  // NOTHING ELSE TO DO BY DAY: the site's old scaffold comes down - waited on supply in the endgame, the bot stood idle at
  // home for whole days with ~1300 blocks of it still standing for the finish, 2026-10-04. The day's 4 minutes a time, as often
  // as the hours stay idle (the count throttled as the day's is)
  if (world.phase(bot) === 'day' && build.getJob() && !held('siteTidy') && Date.now() - idleTidyAsked > 300000) {
    idleTidyAsked = Date.now()
    const n = build.siteScaffoldTakeable(bot)
    if (n >= 1) return { name: 'siteTidy', why: `nothing else to do - ${n} scaffold blocks of ours to take down round the site` }
    // (and what stands round home, to the last one: under a batch it was left, and the bot stood idle beside it, 2026-12-25)
    const l = dHome < 64 && !held('tidy') ? litter.pending(bot, mem.get().home, 96).length : 0
    if (l >= 1) return { name: 'tidy', why: `nothing else to do - ${l} blocks of ours left standing round home` }
    if (dHome < 64) litter.lastLook(bot)
  }
  if (standing && stoodStill()) return { name: 'idle', why: `${standing.cells.length} block${standing.cells.length > 1 ? 's' : ''} of the build left that i cannot set now - tried again as each one's rest ends` } // (what the panel shows of it: "nothing to do" over an unfinished build told nobody. No minutes in it: a new reason is a new log line; audit)
  return { name: 'idle', why: 'nothing to do' }
}

// ---- tasks --------------------------------------------------------------------------------
const TASKS = {
  async sleep () {
    // walled in before lying down: mobs at the door both stop the sleep and walk in while we try
    const bb = shelter.bedBlock(bot)
    if (bb && move.insideHut(bb.position)) {
      if (!move.insideHut(world.feetPos(bot))) await hut.enterHut(bot, { shouldStop: () => taskCancelled() })
      if (move.insideHut(world.feetPos(bot))) await hut.sealDoor(bot).catch(() => false)
    }
    const ok = await shelter.sleepInBed(bot, { shouldStop: () => taskCancelled() })
    if (!ok) log('dir', 'could not sleep in my bed')
    return ok
  },
  async hutNight () {
    const p = hut.getPlan(bot)
    if (!p) return false
    if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) { log('dir', "couldn't get inside the safehouse"); return false }
    // close the door behind us
    const d = world.at(bot, p.door.x, p.box.y1, p.door.z)
    try { if (d && /_door$/.test(d.name) && d.getProperties().open) await bot.activateBlock(d) } catch {}
    log('dir', 'inside the safehouse for the night')
    // a night indoors is the time to set the room straight
    if (furnishingInPack().length) { await TASKS.furnish().catch(e => log('dir', 'furnish threw: ' + e.message)) }
    // and the doorway walled up: a zombie on hard breaks the door
    if (move.insideHut(world.feetPos(bot))) await hut.sealDoor(bot).catch(e => log('dir', 'seal threw: ' + e.message))
    while (!shelter.morning(bot) && !taskCancelled()) {
      await deepInHut()
      // the bed is in this room: keep trying to sleep (mobs close by make the server refuse for a while)
      const bedB = shelter.bedBlock(bot)
      if (bedB && world.isNight(bot) && !bot.isSleeping && world.dist3(bedB.position, bot.entity.position) < 5) {
        try { await bot.sleep(bedB); log('dir', 'asleep in the safehouse'); while (bot.isSleeping && !world.isDay(bot)) await move.sleep(2000) } catch {}
      }
      await move.sleep(4000)
    }
    return true
  },
  async sleepHere () {
    const before = mem.get().bed
    // (the bed at home, kept by while this one stands: a reconnect in the night left the camp's as "my bed" for good - start's own)
    if (before) mem.set('bedHome', before)
    // (however it ends - a throw too: the bed at home is mine again; audit)
    try { return await campNight(before) } finally { if (mem.get().bedHome) { mem.set('bed', mem.get().bedHome); mem.set('bedHome', null) } }
  },
  async eveningPrep () {
    mem.set('eveningPrepDay', day.dayNo(bot)) // (once a day, done or cut short)
    const t0 = Date.now()
    const stop = () => taskCancelled() || world.phase(bot) !== 'day' || bot.health <= reflex.hurtLine() || prepThreat()
    await processAtHome(stop)
    const why = taskCancelled() ? 'cancelled' : world.phase(bot) !== 'day' ? 'dusk' : bot.health <= reflex.hurtLine() ? 'hurt' : prepThreat() ? 'a hostile near' : 'done'
    log('dir', `evening prep: ${Math.round((Date.now() - t0) / 1000)}s (${why})`)
    return true
  },
  async nightMine () {
    // (the night's digging goes to the fuel first when the furnaces wait on it - coal from the mine's walls, with its
    //  cobble - then to the cobble: the day's coal trip was cut short at dusk every time, 2026-09-28)
    // (past dawn while the next layers are still stone-short: the night a sleeper skipped ended the trip 90s in - it carries
    //  on as the day's cobble trip, home by dark; audit 2026-10-03)
    // (one day at most: once into the day it ends by the evening, never on into the next night; audit)
    const intoDay = stoneShort(); let sawDay = false
    const stop = () => {
      const d = world.isDay(bot); if (d) sawDay = true
      return taskCancelled() || (bot.food <= 6 && !inv.foodItems(bot).length) || (d ? (!intoDay || homeByDark() || world.tod(bot) >= EVENING) : sawDay)
    }
    // (sealed in only by night: by day a full pack goes home and the trip comes back down - sealed, it waited out the day; audit)
    const mctx = { get seal () { return !world.isDay(bot) }, shouldStop: stop } // (starving with nothing to eat: out of the mine, not mining on into the night unable to heal)
    // (the day's trips' own emptying: down with 28 kinds of the window's blocks the night's cobble found the pack full in the first second, and the bot
    //  stood in the tunnel till morning, 2026-12-23 19:04. Never up out of the mine for it, nor across the dark)
    // (from the castle the way round by home only while the dusk still holds it and the walk on to the mine: 45s of it; audit)
    if (!underground() && (base.distHome(bot) < 24 || nightDetour())) await emptyPackFor('cobblestone', 256, stop)
    // (no room at all and none to be had: the mine would wait the night out in the tunnel - the bed is as near; audit)
    if (!underground() && inv.freeSlots(bot) <= 2) { log('dir', 'the pack is full - no night in the mine with it'); return false }
    if (webNight()) {
      const s0 = inv.count(bot, 'string'); const short = orchardPlan().string
      // (a cave spider's bite is poison, up to 12 hp of it on hard: at 10 one bite leaves nothing for the walk back; audit)
      await mining.mineFor(bot, 'string', s0 + short, { shouldStop: () => stop() || bot.health <= 14, backStop: () => taskCancelled() }).catch(e => { log('dir', 'the night for the webs threw: ' + e.message); return false })
      const got = inv.count(bot, 'string') - s0
      log('dir', `the night's string: +${got} of ${short} short (hp ${Math.round(bot.health)})`)
      if (stop() || !got) return got > 0
      await mining.lookForWebs(bot)
    }
    let deep = 0
    const dn = deepNight()
    if (dn) {
      const s0 = inv.count(bot, dn.raw); const low = () => bot.health <= Math.max(14, reflex.hurtLine()); const t0 = Date.now(); const at0 = mineAt()
      await mining.mineFor(bot, dn.raw, s0 + dn.n, { get seal () { return mctx.seal }, kit: dn.n, shouldStop: () => stop() || low(), backStop: () => taskCancelled() }).catch(e => { log('dir', `the night for the ${dn.raw} threw: ` + e.message); return false })
      deep = inv.count(bot, dn.raw) - s0
      log('dir', `the night's ${dn.raw}: +${deep} of ${dn.n} short, ${dn.cells} cells wait on it (hp ${Math.round(bot.health)})`)
      if (!stop() || deep > 0) noteDeepNight(dn, deep, (Date.now() - t0) / 1000, at0, low())
      if (stop() || low() || !(stoneShort() || ironNight())) return deep > 0
    }
    const st = build.cachedStatus(bot)
    const fuelShort = st && (mats.planFor(bot, st.need).raw.fuel || 0) > 0 && inv.count(bot, 'coal') + inv.count(bot, 'charcoal') + base.bankCount('coal') + base.bankCount('charcoal') < 32
    if (fuelShort) {
      const c0 = inv.count(bot, 'coal')
      await mining.mineFor(bot, 'coal', c0 + 32, mctx).catch(() => false)
      log('dir', `the night's coal: +${inv.count(bot, 'coal') - c0}`)
      if (stop()) return inv.count(bot, 'coal') > c0
    }
    // (the iron before the stone: its tunnel brings the cobblestone up with it)
    let iron = 0
    if (ironNight()) {
      const i0 = inv.count(bot, 'raw_iron'); const gear = gearNight(); const short = gear ? gearIronShort(true) : orchardPlan().iron; const low = () => bot.health <= (gear ? Math.max(14, reflex.hurtLine()) : reflex.hurtLine())
      const t0 = Date.now(); const at0 = mineAt()
      // (hurt ends it, as it ends the day's iron trip - dayStop: the known ore lies in open caves - and it is walked back, not left there; audit)
      const cs0 = build.cachedStatus(bot); const pace = cs0 ? lastPace(cs0.name) : null; const pc = pace ? ironPerCell() : null
      const marks = [{ t: t0, got: 0 }]; let ended = null
      const enough = () => {
        const got = inv.count(bot, 'raw_iron') - i0; const now = Date.now(); const last = marks[marks.length - 1]
        if (got > last.got) marks.push({ t: now, got }); else if (got < last.got) return !!ended
        if (!ended && !ironLotPays(marks, got, now, pc, pace, bot.health)) { ended = got; log('dir', `the night's iron: ${got} is enough for a night (hp ${Math.round(bot.health)}, ${pace ? 'a block of the build takes ' + pace.toFixed(0) + 's' : 'no pace of the build known'})`) }
        return ended != null
      }
      const ictx = { get seal () { return mctx.seal }, kit: gear ? short : IRON_NIGHT, shouldStop: () => stop() || low() || enough(), backStop: () => taskCancelled() }
      await mining.mineFor(bot, 'raw_iron', i0 + (pc || gear ? short : Math.min(IRON_NIGHT, short)), ictx).catch(e => { log('dir', 'the night for the iron threw: ' + e.message); return false })
      iron = inv.count(bot, 'raw_iron') - i0
      log('dir', `the night's iron${gear ? ' for the gear' : ''}: +${iron} of ${short} short (hp ${Math.round(bot.health)})`)
      if (!gear) try { noteIronNight(iron, (Date.now() - t0) / 1000, at0) } catch (e) { log('dir', 'the cost of the iron night was not worked out: ' + e.message) }
      if (stop() || low() || !stoneShort()) return iron > 0 || deep > 0
    }
    const want = 'cobblestone'
    const target = inv.count(bot, want) + 256
    return mining.mineFor(bot, want, target, mctx)
  },
  async bunker () {
    return shelter.bunker(bot, { shouldStop: () => taskCancelled() })
  },
  // (in the mine with the hideout's call on: stay under the rock till the call is gone or the body is out of the mine - the
  //  reflexes keep what walks in; decide's own reading every few seconds, nothing walked)
  async mineHold () {
    log('dir', `holding in the mine at ${move.fmt(world.feetPos(bot))} (hp ${Math.round(bot.health)}, hunger ${bot.food})`)
    // (and while a shooter in the tunnel sees us: the walk out past one is the stairway death itself - the reflexes own it; audit)
    const shooterSees = () => reflex.hostiles(16).some(h => reflex.shoots(h.e) && reflex.canSee(h.e))
    for (;;) {
      if (taskCancelled()) return true
      await reflex.waitClear()
      const home = mem.get().home
      if (!inMineUnder()) break
      if (!hideoutRead(home, home ? world.dist2(bot.entity.position, home) : Infinity).why && !shooterSees()) break
      if (bot.food <= 4 && !inv.foodItems(bot).length) break // (starving: the next round's food rule goes through - decide)
      await move.sleep(3000)
    }
    log('dir', 'the mine hold is over')
    return true
  },
  async spiderNight () {
    const home = mem.get().home; const ap = hut.doorApronStep(); if (!home || !ap) return false
    const t0 = Date.now(); let kills = 0; const s0 = inv.count(bot, 'string')
    const stand = { x: ap.x, y: home.y, z: ap.z }
    // (the ground round home is lit - nothing spawns at the door: the spiders come out past it. The first night stood 3 minutes
    //  by the door with a spider on the surface 34b off and no hostile within 24, 2026-10-04. Out to 40 of home for them; and
    //  the others measured from the BODY - the hideout's own 20, a creeper's 32 - not from home)
    const SPIDER_REACH = 40
    const onHomeGround = h => Math.abs(h.e.position.y - home.y) < 8 && onSurface(h.e)
    // (what sends it in: a hostile close to the body (the hideout's 20), a creeper within 32, a shooter that sees it within 28 -
    //  one 12s follow walks into its range; checked every tick of the chase too, not between passes; audit)
    const threat = h => h.e.name !== 'bat' && !SPIDER_RE.test(h.e.name) && onHomeGround(h) && (h.d < 20 || (h.e.name === 'creeper' && h.d < 32) || (reflex.shoots(h.e) && h.d < 28 && reflex.canSee(h.e)))
    // (NOT FROM WHAT THE BLADE BEATS: one zombie within 20 sent it in, and with the difficulty not told "for good" - no night by the door would have outlasted its first
    //  mob. The hideout's own sum, the spiders close by in it; a creeper always sends it in - it is the build that pays; audit 314)
    const danger = () => { const all = reflex.hostiles(32); const f = all.filter(threat); return f.length > 0 && !reflex.beatable(f.concat(all.filter(h => h.d < 16 && SPIDER_RE.test(h.e.name))), true) }
    // (and never a chase onto the build: a creeper drawn to the body blows where the body is - the box and 8 round it; audit)
    const bx = (build.getJob() || {}).box
    const nearBuild = p => !!bx && p.x >= bx.x1 - 8 && p.x <= bx.x2 + 8 && p.z >= bx.z1 - 8 && p.z <= bx.z2 + 8
    // (from out at dusk - the bed's reach: home to the door first, one walk)
    if (world.dist2(bot.entity.position, stand) > 8) { const r = await move.travel(bot, stand, { range: 1, shouldStop: () => taskCancelled(), label: 'to the door' }).catch(() => null); if (!r || !r.ok) return false }
    log('dir', `a spider night: ${stringNeeded()} string short - by the door for spiders (hp ${Math.round(bot.health)}, armour ${inv.armorPoints(bot)})`)
    while (!taskCancelled() && world.phase(bot) !== 'day' && Date.now() - t0 < 3 * 60000) {
      await reflex.waitClear()
      // (out of it: hurt past a few points, or anything but a spider close - the hideout's then)
      if (bot.health < 16 || !stringShort()) break
      const hs = reflex.hostiles(SPIDER_REACH + 8).filter(h => h.e.name !== 'bat' && onHomeGround(h))
      const other = danger() ? hs.find(threat) : null
      // (a threat about: in and WAIT IT OUT, then out again - ended there, the next decision was the bed 4b off and the night
      //  was slept away after one spider, 2026-10-04. Still there after 90s: the hideout's, as before)
      if (other) {
        // (a door-breaker - a zombie kind on hard, a vindicator always - is no wait behind a door: the hideout seals the doorway; audit)
        const diff = bot.game && bot.game.difficulty
        if (other.e.name === 'vindicator' || (/^(zombie|husk|zombie_villager)$/.test(other.e.name) && (!diff || diff === 'hard'))) { log('dir', `spider night: a ${other.e.name} - in for good (it breaks doors)`); break }
        log('dir', `spider night: a ${other.e.name} about - waiting it out inside`)
        if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) break
        const tw = Date.now()
        const still = danger
        while (!taskCancelled() && world.phase(bot) !== 'day' && Date.now() - tw < 90000 && still()) await move.sleep(2000)
        if (still() || taskCancelled() || world.phase(bot) === 'day') { log('dir', 'spider night: it is still about - in for good'); break }
        log('dir', `spider night: clear after ${Math.round((Date.now() - tw) / 1000)}s - back out`)
        continue
      }
      const sp = hs.filter(h => SPIDER_RE.test(h.e.name) && world.dist2(h.e.position, home) < SPIDER_REACH && !nearBuild(h.e.position)).sort((a, b) => a.d - b.d)[0]
      if (sp) await move.goTo(bot, new goals.GoalFollow(sp.e, 1.5), { timeoutMs: 12000, stuckMs: 4000, dig: false, place: false, label: 'to the spider', shouldStop: () => taskCancelled() || danger() || nearBuild(sp.e.position) }).catch(() => null)
      else if (world.dist2(bot.entity.position, stand) > 2) await move.goTo(bot, new goals.GoalNear(stand.x, stand.y, stand.z, 1), { timeoutMs: 15000, stuckMs: 5000, dig: false, place: false, label: 'to the door' }).catch(() => null)
      else await move.sleep(1000)
      if (sp && !sp.e.isValid) kills++
      await act.collectDrops(bot, { radius: 8, maxMs: 4000, only: e => { try { return e.getDroppedItem().name === 'string' } catch { return false } } })
    }
    log('dir', `spider night over: ${kills} spider${kills === 1 ? '' : 's'} killed, +${inv.count(bot, 'string') - s0} string (hp ${Math.round(bot.health)})`)
    // (three minutes that brought nothing are no night's work: the bed has the rest - taken for a success it was chosen again till morning, eight minutes the bed skips; audit 314)
    return inv.count(bot, 'string') > s0 || kills > 0
  },
  async hideout () {
    const t0 = Date.now()
    const from = bot.entity.position.clone() // (where the call came: the wait watches that place too - stillThere)
    if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) return false
    await hut.sealDoor(bot).catch(() => false)
    await deepInHut()
    // the bow off the chest in here: with it the camp outside is shot at, not waited out (pillagers never burn - a
    // patrol camped the door, 2026-09-25)
    // (the chests may stand OUTSIDE the safehouse: a walk to one is a walk out - never with something hostile within 16, the
    //  hideout's own reason; the respawned bot walked out to the chest for the bow with a witch about, fled it down the hill
    //  and died there, 2026-10-07 05:46. The chests INSIDE are a step indoors behind the shut door: always theirs - a hurt,
    //  unarmed bot left unfed for nothing goes out hunting into the mob instead; audit. And back inside after, before waiting)
    const where = () => reflex.hostiles(16).some(h => h.e.name !== 'bat') ? { only: p => move.insideHut(p) } : {}
    if (!bowArmed() && base.bankCount('bow') > 0 && base.bankCount('arrow') > 0) {
      if (!inv.has(bot, 'bow')) await base.withdraw(bot, 'bow', 1, where()).catch(() => 0)
      if (inv.has(bot, 'bow')) await base.withdraw(bot, 'arrow', 64, where()).catch(() => 0)
      // out only to shoot what can be shot: daylight, a shooter on the surface at our height, and above the hurt line - the
      // door was opened for 'dim' at night with mobs round it, and the log said "going out to shoot" (audit #21)
      if (bowArmed()) { // (out to shoot only with arrows for the fight - bowArmed)
        const dim = world.dim(bot)
        const shooters = reflex.hostiles(20).filter(h => reflex.shoots(h.e) && levelWithUs(h) && onSurface(h.e))
        if (!dim && shooters.length && bot.health > reflex.hurtLine()) { log('dir', `took the bow and ${inv.count(bot, 'arrow')} arrows - going out to shoot ${shooters.length} shooter(s)`); await hut.unsealDoor(bot).catch(() => false); return true }
        log('dir', `took the bow and ${inv.count(bot, 'arrow')} arrows - staying in (${dim ? 'dim' : !shooters.length ? 'no shooter on the surface' : 'hp ' + Math.round(bot.health)})`)
      }
    }
    // hurt with nothing to eat: the chests are in here (cooked first, then the raw meats that do no harm)
    if (bot.health < 20 && bot.food < inv.REGEN_FOOD && !inv.foodItems(bot, { hurt: true }).length) {
      const bank = base.bankCounts()
      for (const n of ['bread', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'baked_potato', 'cooked_chicken', 'cooked_salmon', 'cooked_cod'].concat(inv.SAFE_RAW)) {
        if ((bank[n] || 0) > 0) { await base.withdraw(bot, n, Math.min(8, bank[n]), where()).catch(() => 0); if (inv.foodItems(bot, { hurt: true }).length) break }
      }
    }
    if (!move.insideHut(world.feetPos(bot))) {
      if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) return false
      await hut.sealDoor(bot).catch(() => false)
      await deepInHut()
    }
    log('dir', `waiting inside while mobs are about (hp ${Math.round(bot.health)})`)
    while (!taskCancelled() && Date.now() - t0 < 4 * 60000) {
      // (AND THE PLACE THE CALL CAME FROM: sent in by a zombie at the castle, 40b off, the wait read only what stood within 20 of the
      //  hut, came out after 0.2s and met the same mob - in and out four times in 83s at dawn, 2026-12-23 03:14. By decide's own
      //  measures from there: 20 off, level with it)
      const stillThere = h => { const q = h.e.position; return q.distanceTo(from) <= 20 && Math.abs(q.y - from.y) < (reflex.shoots(h.e) ? 12 : 6) }
      const left = reflex.hostiles(reflex.HIDEOUT_REACH + 20).filter(h => h.e.name !== 'bat' && ((h.d <= 20 && levelWithUs(h)) || stillThere(h)) && onSurface(h.e) && !pitted(h.e)) // (decide's own list: `around`)
      const dim = world.dim(bot)
      // (decide's own rule - and its distances, for the ones at that place: outgunned counts a shooter within 24 of the body, and from the
      //  hut one at the castle is 40 off. By day that let the bot straight back out to them; audit)
      const met = left.map(h => (stillThere(h) ? Object.assign({}, h, { d: Math.min(h.d, h.e.position.distanceTo(from)) }) : h))
      const outgunned = reflex.outgunned(met) && !bowArmed()
      if (!left.length || (((!dim && !outgunned) || reflex.beatable(met, dim, 2)) && bot.health > reflex.hurtLine())) break // (the hurt line, as entry and heal use: R11)
      // a bed right here: sleeping skips the rest of the night (the server refuses while monsters are
      // close - keep trying, walled in they drift off)
      const bedB = shelter.bedBlock(bot)
      if (bedB && world.isNight(bot) && world.dist3(bedB.position, bot.entity.position) < 4 && !bot.isSleeping) {
        try { await bot.sleep(bedB); log('dir', 'asleep in the safehouse'); while (bot.isSleeping && !world.isDay(bot)) await move.sleep(2000) } catch {}
      }
      await hut.sealDoor(bot).catch(() => false) // (sealed once the door is clear - the first try may have met a mob at it)
      await move.sleep(5000)
    }
    return true
  },
  async loot () { return (await act.collectDrops(bot, { radius: 10, maxMs: LOOT_MS, only: wantedDropOf })) > 0 },
  async heal () {
    const home = mem.get().home
    const pinned = pinnedBelow() // (rested where it stands: pinnedBelow)
    if (pinned) pinnedSay('healing')
    // at the hurt line (or out of daylight) with home near and the safehouse up: rest walled in; a scratch by day at
    // home rests where it stands, the reflexes on guard (no door and seal for a point of hp)
    if (!pinned && (tooHurt() || world.phase(bot) !== 'day') && home && hut.shellComplete(bot) && world.dist2(bot.entity.position, home) < 96) {
      if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) return false
      await hut.sealDoor(bot).catch(() => false)
    }
    const hp0 = bot.health; const t0 = Date.now()
    let best = bot.health; let bestAt = Date.now()
    // (pinned below: the rest goes on with it about - the reflexes fight what comes in reach - till nothing is within 16; then
    //  the chooser looks again, the walk home a safe one)
    while (!taskCancelled() && bot.health < 20 && canHeal() && (pinned ? reflex.hostiles(16).some(h => h.e.name !== 'bat') : !reflex.hostiles(8).some(h => h.e.name !== 'bat'))) {
      if (bot.health > best) { best = bot.health; bestAt = Date.now() }
      // regeneration gives a point every 4s on a full bar: five of those without one is not healing (poison, a food
      // bar that will not stay up) - hand back and let the chooser look again
      if (Date.now() - bestAt > 5 * 4000 && bot.food >= inv.REGEN_FOOD) { log('dir', `not healing (hp ${Math.round(bot.health)}, food ${bot.food}) - giving up the rest`); return false }
      await move.sleep(1000)
    }
    log('dir', `healed ${Math.round(hp0)} -> ${Math.round(bot.health)} hp in ${Math.round((Date.now() - t0) / 1000)}s`)
    return bot.health > hp0 || bot.health >= 20
  },
  async recover () {
    const t0 = Date.now()
    // (pinned below - pinnedBelow: no food to heal on, but not the walk out past it either; waited out where it stands, the
    //  reflexes on guard, then the safehouse as ever; audit F95-1)
    if (pinnedBelow()) {
      pinnedSay('waiting')
      while (!taskCancelled() && Date.now() - t0 < 10 * 60000 && pinnedBelow()) await move.sleep(1000)
      if (taskCancelled() || pinnedBelow()) return false
    }
    if (!await hut.enterHut(bot, { shouldStop: () => taskCancelled() })) return false
    await hut.sealDoor(bot).catch(() => false)
    log('dir', `resting in the safehouse (hp ${Math.round(bot.health)}, food ${bot.food})`)
    while (!taskCancelled() && Date.now() - t0 < 10 * 60000) {
      if (inv.foodPoints(bot) >= 6 || bot.food >= 18 || bot.health > 12) return true
      const ripe = farm.farm() ? farm.ripeCount(bot) : 0
      if (ripe >= 2 && world.phase(bot) === 'day' && !reflex.hostiles(16).length) {
        log('dir', `${ripe} wheat ripe - out to harvest it`)
        await farm.harvest(bot, { shouldStop: () => taskCancelled() })
        return true
      }
      await move.sleep(15000)
    }
    return true
  },
  async grave () {
    const g = graves.bestGrave(bot)
    const near = g && world.dist3(g, bot.entity.position) < 10
    if (g && !near && base.distHome(bot) <= base.WITHDRAW_WALK) {
      const kit = graveKit({ sword: inv.toolTier(bot, 'sword'), pickaxe: inv.toolTier(bot, 'pickaxe'), shield: inv.hasShield(bot), blocks: inv.items(bot).filter(i => /^(cobblestone|cobbled_deepslate|dirt)$/.test(i.name)).reduce((a, i) => a + i.count, 0), meals: inv.foodItems(bot).reduce((a, i) => a + i.count, 0) }, base.bankCounts())
      if (kit.length) { const got = await base.withdrawMany(bot, kit).catch(() => null); log('dir', `for the walk to the grave: ${kit.map(([n, k]) => `${(got && got[n]) || 0}/${k} ${n}`).join(', ')} out of the chests`); if (dayStop() || taskCancelled()) return false; await inv.equipShield(bot) }
    }
    // (asked again all the way there: from 80 blocks the shooters round the grave were out of tracking range - the check
    //  passed blind and the walk went back into the patrol, 2026-10-02; audit)
    const ok = await graves.recover(bot, g, { shouldStop: near ? () => taskCancelled() : () => dayStop() || (!!g && coveredGrave(g)) })
    // a grave down in a cave: climb straight up before anything else sends us wandering through it (the next
    // task travelled 56 blocks through the cave from y-7 and died)
    if (move.isUnderground(bot)) await move.surface(bot).catch(() => false)
    return ok
  },
  async food () {
    // (HURT AND EMPTY, the meal is the cure: dayStop's own hurt line - 9 with no armour on - and the walk home's daylight ended the hunt before its first look, sheep and cows 15 to 29 off, 2026-12-24 07:55)
    return food.stockFood(bot, { targetPoints: mem.get().farTrip && (mem.get().farTrip.kind !== 'land' || overnightLand(mem.get().farTrip)) ? foodOut(mem.get().farTrip) : 48, ctx: { shouldStop: hungerCall() ? () => taskCancelled() || nightSoon() : dayStop } }) // (the far trip's own line: decide's farTrip rule - foodOut, one number for both)
  },
  async cook () { await food.cookAll(bot, { shouldStop: dayStop }); return inv.rawFoodCount(bot) < 3 },
  async farm () { const ok = await farm.establish(bot, { shouldStop: dayStop }); baseZone(); return ok },
  // (not through the night from a bare start: the hut's own shelter is the reason to work on at dusk - at 56/149, no walls,
  //  the task walked the night after birch for torch sticks and a creeper killed it, 2026-09-27; nearly done, it finishes)
  async hut () { return hut.buildHut(bot, { shouldStop: () => homewardStop() || (world.phase(bot) === 'night' && !hutNearlyUp()) }) },
  async deposit () { return base.depositAll(bot, { keep: depositKeep }) },
  async furnish () {
    const home = mem.get().home
    const r = await base.goHome(bot, { shouldStop: homewardStop })
    if (!r.ok) return false
    let placed = 0
    for (const pos of misplacedFurniture()) {
      const b = world.at(bot, pos.x, pos.y, pos.z)
      log('dir', `picking up the ${b.name} at ${move.fmt(pos)} - it is in the way (walkway or stacked)`)
      if (/chest$/.test(b.name)) {
        // a chest spills its contents when broken: carry them, then put them back in the new spot
        const w = await base.openChest(bot, pos)
        if (w) { try { for (const it of w.containerItems()) { if (inv.freeSlots(bot) < 2) break; try { await w.withdraw(it.type, null, it.count) } catch {} } } finally { try { w.close() } catch {} } }
      }
      if (/furnace$/.test(b.name)) {
        // a furnace spills its input, fuel and output when broken: take them out first
        try {
          const f = await act.openSettled(bot, bot.blockAt(new Vec3(pos.x, pos.y, pos.z)), 'openFurnace')
          try { if (f.outputItem()) await f.takeOutput() } catch {}
          try { if (f.inputItem()) await f.takeInput() } catch {}
          try { if (f.fuelItem()) await f.takeFuel() } catch {}
          f.close()
        } catch {}
      }
      await act.dig(bot, pos, { force: true, allowZones: ['base'] })
      await act.collectDrops(bot, { radius: 6, maxMs: 6000 })
      if (/_bed$/.test(b.name) && !shelter.hasBedItem(bot)) log('dir', 'the bed did not come back into the pack - looking for it')
      for (const k of ['chests', 'furnaces', 'tables']) mem.removePos(k, pos)
      if (/_bed$/.test(b.name)) mem.set('bed', null)
      placed++
    }
    const lay = hut.layout(bot)
    for (const what of furnishingInPack()) {
      if (what === 'bed') {
        const ok = lay && lay.bed ? await shelter.placeBedAt(bot, lay.bed) : await shelter.placeBed(bot, home)
        if (ok) { placed++; if (lay && lay.bed) hut.rememberBedSide(lay.bed.side) }
        continue
      }
      if (!/^(chest|furnace|crafting_table)$/.test(what)) continue
      // a side-wall slot of the room: never the walkway, never the bed's cells
      let done = false
      if (lay) {
        for (const c of lay.slots) {
          if (done) break
          const cell = world.at(bot, c.x, c.y, c.z); const up = world.at(bot, c.x, c.y + 1, c.z); const floor = world.at(bot, c.x, c.y - 1, c.z)
          if (!cell || !world.isAirish(cell) || /torch/.test(cell.name) || !up || !world.isAirish(up) || !floor || !world.isSolid(floor)) continue
          // the bed's stand cell stays free while a bed is still to come
          if (lay.bed && c.x === lay.bed.stand.x && c.z === lay.bed.stand.z && !shelter.bedBlock(bot) && lay.slots.some(s => s !== c && world.isAirish(world.at(bot, s.x, s.y, s.z) || { name: 'stone' }))) continue
          const me = world.feetPos(bot)
          if (me.x === c.x && me.z === c.z) {
            // step onto the walkway to place it
            await move.goTo(bot, new goals.GoalBlock(lay.walkway[0].x, lay.walkway[0].y, lay.walkway[0].z), { timeoutMs: 8000, dig: false, place: false })
          }
          if (await act.place(bot, c, what, { allowZones: ['base'] })) {
            done = true; placed++
            if (what === 'chest') { mem.addUnique('chests', c); base.notePlacedChest(c) }
            if (what === 'furnace') mem.addUnique('furnaces', c)
            if (what === 'crafting_table') mem.addUnique('tables', c)
            log('dir', `put the ${what} in the safehouse at ${move.fmt(c)}`)
          }
        }
      }
      if (!done) log('dir', `no free floor in the safehouse for the ${what}`)
    }
    return placed > 0
  },
  async relocate () { const ok = await hut.relocate(bot, { shouldStop: () => taskCancelled() }); if (ok) baseZone(); return ok },
  async spareKit () {
    for (const t of SPARE_KIT) {
      if (base.bankCount(t) >= 1) continue
      if (inv.count(bot, 'cobblestone') < 3) await base.withdraw(bot, 'cobblestone', 8)
      // (its sticks and planks OUT OF THE CHESTS like any craft's at home: barred from them - noWithdraw - two sticks were looked
      //  for as a tree, 250 blocks round home bare of armour with a thousand planks and logs banked, into a patrol, 2026-12-23
      //  01:36. The tool itself cannot be taken back out by it: none is banked, the line above)
      if (!await craft.ensure(bot, t, inv.count(bot, t) + 1, { shouldStop: dayStop })) return false
      if (!await base.depositItem(bot, t, 1)) return false
    }
    return true
  },
  async lightBase () { return lights.lightBase(bot, { shouldStop: dayStop }) },
  async hydrate () { return farm.hydrate(bot, { shouldStop: dayStop }) },
  async levelFarm () { return farm.level(bot, { shouldStop: dayStop }) },
  async fillShaft () {
    const l = (mem.get().shaftsToFill || []).slice()
    let done = 0
    for (const c of l) {
      if (dayStop()) break
      // (the cap: the cell at ground level and the one under it, flush with the ground round it - never a clear)
      await require('./ground').prepare(bot, { x1: c.x, x2: c.x, z1: c.z, z2: c.z, groundY: c.y, height: 0, allowZones: ['base', 'orchard', 'farm'] }, { shouldStop: dayStop, label: 'hole cap' }).catch(() => 0)
      const top = world.at(bot, c.x, c.y, c.z)
      // (the cap remembered: a lid is ours on purpose, never litter - its top block stands on the lower one and passes for a
      //  pillar's; litter.kept asks this list, audit 2026-09-28)
      // (a cap that did not take, twice: off the list - a deep hole under the grounds is a cave walk every day, into what hurt
      //  the bot there; audit 2026-10-02)
      if (!(top && world.isSolid(top)) && !dayStop()) mem.update(m => { const q = (m.shaftsToFill || []).find(x => x.x === c.x && x.z === c.z); if (q) { q.tries = (q.tries || 0) + 1; if (q.tries >= 2) { m.shaftsToFill = m.shaftsToFill.filter(x => x !== q); log('dir', `the hole at ${c.x},${c.y},${c.z} would not take a cap twice - left`) } } })
      if (top && world.isSolid(top)) { done++; mem.update(m => { m.shaftsToFill = (m.shaftsToFill || []).filter(q => !(q.x === c.x && q.z === c.z)); m.caps = (m.caps || []).concat([{ x: c.x, y: c.y, z: c.z }]).slice(-200) }); log('dir', `capped the hole at ${c.x},${c.y},${c.z}`) }
    }
    return done > 0
  },
  // (kept until it sets out or the day ends: cleared before the start, one refusal for food dropped it, and the packing
  //  that answers the refusal had nothing left to pack for; a new day drops it - the castle round asks again)
  // (a plant's land: one go at dawn, whatever it brings - forage marks the land tried, the castle round books it again)
  // (BUT A GO THE HIDEOUT CUT is no go: cleared at the start, a skeleton about home 9s into the dawn walk ended the trip and
  //  the booking with it - the castle's allium day lost, 2026-11-15 11:57. Kept when the task itself was cancelled, it is
  //  picked again once the call is over, and landTrip judges the daylight left then)
  async farTrip () { const ft = mem.get().farTrip; if (!ft) return false; if (ft.kind === 'land' && !overnightLand(ft)) { const ok = await gatherFor(ft.raw, Math.max(1, ft.n || 1)); if (ok || !taskCancelled()) mem.set('farTrip', null); if (ok) await tripHome(); if (!ok && taskCancelled()) log('dir', `${ft.raw}: the far trip cut short - kept for when the call is over`); return ok } const ok = await startExpedition(ft.raw, ft.land, ft.n); if (ok) mem.set('farTrip', null); return ok },
  async siteTidy () { return (await build.siteScaffoldTeardown(bot, { shouldStop: dayStop })) > 0 },
  async tidy () { return (await litter.tidy(bot, { from: mem.get().home, radius: 96, shouldStop: dayStop })) > 0 },
  async levelYard () { return (await hut.levelYard(bot, { shouldStop: dayStop })) > 0 },
  async fixWater () { return farm.fixWater(bot, { shouldStop: dayStop }) },
  async harvest () { return farm.harvest(bot, { shouldStop: dayStop, keepWheat: herdWheat(HERD_FULL) }) },
  async pen () { const w = pen.work(bot, penArgs()); return w ? pen.run(bot, w.kind, { shouldStop: penStop(w.kind) }) : true },
  async cowPen () {
    const w = pen.cows.work(bot, cowArgs()); if (!w) return true
    if (!PEN_SHORT.has(w.kind)) mem.set('cowLongDay', day.dayNo(bot))
    return pen.cows.run(bot, w.kind, { shouldStop: penStop(w.kind) })
  },
  async orchardHarvest () {
    const op = orchardPlan() || {}; const short = op.short || {}
    const got = await orchard.harvest(bot, { demand: demandTrees, shouldStop: dayStop, skip: n => !((short[n] || 0) > 0) })
    ripeMemo = null // (the orchard changed: read afresh)
    if (got > 0) await base.depositHaul(bot, { shouldStop: dayStop }).catch(() => false)
    return got > 0
  },
  // (the moss first: 40 cells stand open for it, two or three meals give it all, and what sprouts meanwhile is taken too - the azaleas' sixteen meals are minutes of
  //  building light; audit)
  async mossBed () {
    const raws = mats.planFor(bot, (build.cachedStatus(bot) || {}).need || {}).raw || {}; let got = 0
    for (const r of ['moss_block', 'flowering_azalea', 'azalea']) if (raws[r] > 0 && !dayStop() && forage.gardenOpen(bot, r)) got += await forage.growFlowers(bot, r, Math.min(raws[r], 64), { shouldStop: dayStop })
    if (got > 0) await base.depositHaul(bot, { shouldStop: dayStop }).catch(() => false)
    return got > 0
  },
  async honey () { return honeyReady() ? forage.harvestHoney(bot, { shouldStop: penStop('cull') }) : true },
  async caneFarm () {
    let w = canefarm.work(bot, caneArgs()); if (!w) return false
    const had = inv.count(bot, 'sugar_cane')
    // (ALL THERE IS ROOM FOR IN ONE WALK: taken out of the chests eight at a time and planted once, a bed for 20 was three walks home and
    //  back, over a minute each, with the cane in the chest all along, 2026-12-23 05:46. plant() puts in PER_RUN a call)
    const takeSeed = async () => { const n = Math.min(Math.max(canefarm.PER_RUN, canefarm.seedKeep(bot, caneArgs().short)) - inv.count(bot, 'sugar_cane'), base.bankCount('sugar_cane')); if (n > 0) await base.withdraw(bot, 'sugar_cane', n).catch(() => 0) }
    // (the plant task's first go is never asked of seedKeep: a stalk lost once the build's want is under what stands there is work()'s to put back
    //  and no seed by the count - refused, the task failed on every ask; audit)
    const plantAll = async (first = false) => { let n = 0; for (let k = 0; k < 8 && !dayStop() && inv.has(bot, 'sugar_cane') && ((first && !k) || canefarm.seedKeep(bot, caneArgs().short) > 0); k++) { const p = await canefarm.plant(bot, { shouldStop: dayStop, short: caneArgs().short }); if (!(p > 0)) break; n += p } return n }
    // (and the cane along to a bed that is to be watered: planted while I stand there)
    const bedAndPlant = async () => { await takeSeed(); if (dayStop() || !await canefarm.workBed(bot, { shouldStop: dayStop })) return false; await plantAll(); return true }
    if (w.kind === 'seed') { canefarm.seedTried(bot); await gatherFor('sugar_cane', w.n); const got = inv.count(bot, 'sugar_cane') > had; if (got) await base.goHome(bot, { shouldStop: dayStop }).catch(() => null); return got } // (home with it: the planting is the next job, from there)
    if (w.kind === 'cut') {
      const got = await canefarm.cut(bot, w.n, { shouldStop: dayStop })
      if (got > 0) {
        log('dir', `cut ${got} sugar cane at home`)
        // (into the ground again while we stand there: banked first, each cut was a walk home and one back with the same cane)
        // (by the cane in the pack, not by work(): one grown block left on a stalk and its word is 'cut' again; and all of it, a few at a
        //  time - plant() puts in PER_RUN. Home only with some left over; audit)
        await plantAll()
        if (inv.has(bot, 'sugar_cane')) await base.depositHaul(bot, { shouldStop: dayStop }).catch(() => false)
      }
      return got > 0
    }
    if (w.kind === 'bed') return bedAndPlant()
    await takeSeed()
    if (await plantAll(true) > 0) return true
    // (THE LOOK FOUND NONE: an answer, not a failure - counted as one, the task cooled with the cane in hand and the watered
    //  bed, its next step, waited out the cooling on every start and every morning, 2026-12-23)
    if (dayStop()) return false
    w = canefarm.work(bot, caneArgs())
    return !!w && w.kind === 'bed' && bedAndPlant()
  },
  async cactusFarm () {
    const w = cactusfarm.work(bot, cactusfarm.sums(bot)); if (!w) return false
    const plantAll = async () => {
      const s = cactusfarm.sums(bot); const seed = cactusfarm.seedKeep(bot, s); if (seed <= 0) return 0
      if (inv.count(bot, 'cactus') < seed && base.bankCount('cactus') > 0) await base.withdraw(bot, 'cactus', seed - inv.count(bot, 'cactus')).catch(() => 0)
      const lack = seed - inv.count(bot, 'sand') - inv.count(bot, 'red_sand')
      for (const n of ['sand', 'red_sand']) if (lack > 0 && base.bankCount(n) > 0) await base.withdraw(bot, n, Math.min(lack, base.bankCount(n))).catch(() => 0)
      return dayStop() ? 0 : cactusfarm.plant(bot, { need: s.need, shouldStop: dayStop })
    }
    if (w.kind === 'sand') return gatherFor('sand', w.n)
    if (w.kind === 'clear') return (await cactusfarm.clear(bot, { shouldStop: dayStop })) > 0
    if (w.kind === 'cut') {
      const n = await cactusfarm.cut(bot, { all: !!w.all, shouldStop: dayStop }); if (!n) return false
      if (!w.all && !dayStop() && inv.has(bot, 'cactus')) await plantAll()
      if (inv.has(bot, 'cactus') && !dayStop()) await base.depositHaul(bot, { shouldStop: dayStop }).catch(() => false)
      return true
    }
    if (await plantAll() > 0) return true
    // (the look found no room: an answer, not a failure - as the cane's)
    const after = cactusfarm.work(bot, cactusfarm.sums(bot)); return !dayStop() && !(after && after.kind === 'plant')
  },
  async plant () {
    for (const [n, c] of Object.entries(base.bankCounts())) if (orchard.ANY_SAP_RE.test(n) && c > 0) await base.withdraw(bot, n, c).catch(() => 0)
    return (await orchard.plant(bot, { demand: demandTrees, shouldStop: dayStop })) > 0
  },
  async tools () {
    // (room first: a full pack takes nothing from the chest and keeps no craft's result - "the server did not hand over the
    //  result" for a stone axe twice in a row with the deposit due the decision after, 2026-10-03; makeRoom tosses junk and,
    //  at home, banks the haul)
    if (inv.freeSlots(bot) < 2) await base.makeRoom(bot, 3).catch(() => false)
    // THE WHOLE KIT'S STONE AND STICKS IN ONE GO: tool by tool it was three cobblestone, 35 blocks back to the table, one tool, and out
    // again for the next three - two and a half minutes of a day the walk home needed, 2026-12-23 16:47. Short of it all the same: the
    // loop below makes what it can, as before
    const want = missingKit()
    // (not one the chest here holds: that one is taken, not made. No pickaxe at all: the cobblestone takes a wooden one first, two sticks more.
    //  And a pool that came back short is not walked for again tool by tool: what the pack covers is made, the rest waits for the next try; audit)
    const banked = t => base.distHome(bot) <= 64 && base.bankCount(t) > 0
    const stone = want.filter(t => STONE_TOOL[t] && !banked(t))
    const sum = i => stone.reduce((k, t) => k + STONE_TOOL[t][i], 0)
    let poolShort = false
    if (stone.length > 1) {
      const wooden = inv.toolTier(bot, 'pickaxe') < 1 && inv.count(bot, 'cobblestone') < sum(0) ? 2 : 0
      const blade = !inv.bestWeapon(bot) && !banked('stone_sword') && inv.count(bot, 'cobblestone') < 2
      for (const [m, n] of [['stick', sum(1) + wooden + (blade ? 1 : 0)], ['cobblestone', sum(0)]]) {
        // (a blade of the wood just felled, before the walk for the stone: with it one mob is beaten, without it none is; shelter.bladeOfWood)
        // (its wood is felled for too, by the same trees: the kit's sticks come first and can leave two planks of eight, and the table it needs is the wooden pickaxe's as well; audit)
        if (m === 'cobblestone' && blade) { if (poolShort) await shelter.bladeOfWood(bot, dayStop); else await craft.ensure(bot, 'wooden_sword', 1, { shouldStop: dayStop }).catch(() => false) }
        if (!poolShort && !await craft.ensure(bot, m, n, { shouldStop: dayStop }).catch(() => false)) poolShort = true
      }
    }
    for (const t of want) {
      // (the bow and arrows come out of the chest: nothing here makes them)
      if (t === 'filler') {
        // (the ONE filler getter - the scaffold's: the bank, then cobble from the mine, surface dirt last; a kit's own dirt dig
        //  was the chain that walked the bot 104 blocks out to drown, 03:54 - it must not drift from the scaffold's; audit)
        await build.ensureScaffold(bot, 24, { shouldStop: dayStop }).catch(() => false)
        if (inv.items(bot).filter(i => build.FILLER_ITEMS.test(i.name)).reduce((k, i) => k + i.count, 0) < 16) { log('dir', 'no filler to be had for the kit'); return false }
        continue
      }
      if (t === 'bow' || (t === 'arrow' && base.bankCount('arrow') > 0 && base.distHome(bot) <= 64)) { const got = await base.withdraw(bot, t, t === 'bow' ? 1 : 64).catch(() => 0); if (!got) { log('dir', `couldn't take the ${t} from the chest`); return false } continue }
      if (t === 'arrow') {
        // (made: the flint and feathers out of the chest first, as many crafts as both allow - never a gather for them)
        const near = base.distHome(bot) <= 64
        const n = arrowCrafts(near)
        for (const m of ['flint', 'feather']) if (near && inv.count(bot, m) < n) await base.withdraw(bot, m, n - inv.count(bot, m)).catch(() => 0)
        const k = Math.min(n, inv.count(bot, 'flint'), inv.count(bot, 'feather'))
        const a0 = inv.count(bot, 'arrow')
        if (k < 1 || !await craft.ensure(bot, 'arrow', a0 + 4 * k, { shouldStop: dayStop })) { log('dir', `couldn't make arrows (${inv.count(bot, 'flint')} flint, ${inv.count(bot, 'feather')} feathers in the pack)`); return false }
        log('dir', `made ${inv.count(bot, 'arrow') - a0} arrows - ${inv.count(bot, 'arrow')} for the bow`)
        continue
      }
      if (poolShort && stone.includes(t) && (inv.count(bot, 'cobblestone') < STONE_TOOL[t][0] || inv.count(bot, 'stick') < STONE_TOOL[t][1])) { log('dir', `couldn't make ${t} - short of stone or sticks for it`); return false }
      // a worn-out tool still counts as "held": ask for one more than we have
      const ok = /_boat$/.test(t) ? await craft.ensureWooden(bot, '_boat', { shouldStop: dayStop }) : await craft.ensure(bot, t, inv.count(bot, t) + 1, { shouldStop: dayStop })
      if (!ok) { log('dir', `couldn't make ${t}`); return false }
      if (/^leather_/.test(t)) { await inv.wearBestArmor(bot).catch(() => 0); log('dir', `made and wore a ${t} - no iron for that slot yet (armour ${inv.armorPoints(bot)})`) }
    }
    return true
  },
  // the home's ground is gone (hut.siteGone): everything remembered there went with it - chests, furnaces, bed, farm,
  // the mine's stairs. Forgotten; setHome sites a new one (by the build) and the base is built again from the pack.
  async abandonHome () {
    const h = mem.get().home
    log('dir', `abandoning the home at ${move.fmt(h)}: its ground is gone`)
    mem.update(m => { m.home = null; m.bed = null; m.hutPlan = null; m.hut = null; m.chests = []; m.chestContents = {}; m.furnaces = []; m.tables = []; m.farm = null; m.orchard = null; m.pen = null; m.cowPen = null; m.caneFarm = null; m.cactusFarm = null; m.mine = null; m.bunker = null })
    pen.setZone(); pen.cows.setZone(); canefarm.applyZones(); cactusfarm.applyZones() // (the old pens' and beds' ground is no zone any more)
    try { hut.resetPlan() } catch {}
    return true
  },
  async setHome () {
    const j = build.getJob()
    if (j && world.dist2(bot.entity.position, j.origin) > 64) {
      // the site has to be loaded to judge the ground: walk over first
      // (THE SITE IS A PLACE ON THE MAP HERE, NOT A BLOCK: what is wanted is its ground in sight, from whichever side I come. The walk went to one
      //  corner at the build's own height, and a build set into a hillside has that inside the rock - "a mine's way down, never a shaft", refused at
      //  every try 237 blocks from the site, for good, 2026-12-25 14:39. So: the nearest point OUTSIDE it, 10 clear of its edge - never its middle: a target
      //  inside the box takes the walk's legs into a build half up (legPoint keeps them out of one only while the target is outside). And a walk that ends
      //  short of its goal with the site in sight has done its work)
      const bx = j.box; const me = bot.entity.position
      const by = (p, pad) => ({ x: Math.max(bx.x1 - pad, Math.min(bx.x2 + pad, Math.floor(p.x))), z: Math.max(bx.z1 - pad, Math.min(bx.z2 + pad, Math.floor(p.z))) })
      const r = await move.travel(bot, { ...by(me, 10), y: j.origin.y }, { range: 12, anyY: true, shouldStop: homewardStop, label: 'to build site' })
      if (!r.ok && (!move.isVerdict(r) || !bot.entity || world.dist2(bot.entity.position, by(bot.entity.position, 0)) > 64)) return false
    }
    let h = chooseHome()
    // no build to go to and someone else's place too near to settle: walk away from it, out past its grounds, and look there
    // (refused in place, the bot stood beside a village retrying for ever; audit)
    const fb = !h && !j && foreign.near(world.feetPos(bot), foreign.HOME_GROUNDS + foreign.PAD)
    if (fb) {
      const me = bot.entity.position
      const cx = (fb.x1 + fb.x2) / 2; const cz = (fb.z1 + fb.z2) / 2
      const ang = Math.atan2(me.z - cz, me.x - cx)
      const out = Math.max(fb.x2 - fb.x1, fb.z2 - fb.z1) / 2 + foreign.HOME_GROUNDS + foreign.PAD + 16
      const to = { x: Math.round(cx + Math.cos(ang) * out), y: Math.floor(me.y), z: Math.round(cz + Math.sin(ang) * out) }
      log('dir', `no home beside someone else's place - walking out past its grounds to ${to.x},${to.z}`)
      const r = await move.travel(bot, to, { range: 8, anyY: true, shouldStop: homewardStop, label: 'away from their place' })
      if (!r.ok) return false
      h = chooseHome()
    }
    if (!h) return false
    base.setHome(h)
    baseZone()
    adoptChests()
    return true
  },
  async goHome () {
    const r = await base.goHome(bot, { shouldStop: homewardStop })
    return r.ok || gameCalls() // (stopped for a meal is no failed walk)
  },
  async chest () {
    const r = await base.goHome(bot, { shouldStop: homewardStop })
    if (!r.ok) return false
    return !!(await base.placeChest(bot))
  },
  async bed () {
    if (!shelter.hasBedItem(bot)) {
      // (the day's search, not a known flock: once today and capped - the rest of the day is the build's)
      const search = !bedObtainable()
      if (search) mem.set('woolSearchDay', day.dayNo(bot))
      const t0 = Date.now()
      const ok = await shelter.obtainBed(bot, { shouldStop: () => dayStop() || (search && Date.now() - t0 > WOOL_SEARCH_MS), searchLegs: search ? 24 : undefined })
      if (!ok) return false
    }
    if (!hut.shellComplete(bot)) return true // (carried until the safehouse stands - shelter first)
    await base.goHome(bot, { shouldStop: homewardStop })
    // in the room's bed spot (the old free-spot placement put it in the walkway, where tidying
    // picked it straight back up)
    const lay = hut.layout(bot)
    if (lay && lay.bed && hut.shellComplete(bot)) {
      const ok = await shelter.placeBedAt(bot, lay.bed)
      if (ok) hut.rememberBedSide(lay.bed.side)
      return ok
    }
    return shelter.placeBed(bot, mem.get().home)
  },
  async iron () {
    // smelt raw iron, then craft the most valuable missing piece we can afford
    // (THE GEAR'S SHARE, not the bank's every raw iron: 64 raw withdrawn and smelted for one 3-ingot pickaxe - the build's own raw
    //  iron (raw iron blocks; its iron cells' ingots) and the fuel spent with it. The pieces asked for, their cost, first and no more)
    const coreShort = gearIronShort(true) > 0
    const need = ironWanted().filter(n => !(LOW_GEAR.has(n) && coreShort)).reduce((a, n) => a + IRON_COST[n], 0)
    // (HOME WITH THE ORE FIRST: the coal and the furnaces are there. Asked at the mine's face with the 9 just dug, the bank out of reach, the smelt looked for a
    //  jungle tree at y15, failed, and the gear waited out the back-off - after five trips of 2026-12-23 and 24)
    // (the evening's call does not end this walk: home is where it calls to. Ended by it, the trip was a failure and backed off for nothing)
    if (inv.count(bot, 'iron_ingot') < need && !await toTheChests('iron: its coal and its furnaces are by them', () => taskCancelled() || bot.health <= reflex.hurtLine())) return false
    // (the furnaces' iron first - a batch loaded before a restart or a dusk: taken, waited for while it smelts)
    if (inv.count(bot, 'iron_ingot') < need && smelt.furnaceCount(bot, 'iron_ingot') + smelt.furnaceCount(bot, 'raw_iron') > 0) await smelt.collectOf(bot, 'iron_ingot', { shouldStop: dayStop }).catch(() => 0)
    if (inv.count(bot, 'iron_ingot') < need && base.bankCount('iron_ingot') > 0) await base.withdraw(bot, 'iron_ingot', need - inv.count(bot, 'iron_ingot'))
    const rawWant = Math.max(0, need - inv.count(bot, 'iron_ingot'))
    if (inv.count(bot, 'raw_iron') < rawWant && base.bankCount('raw_iron') > 0) await base.withdraw(bot, 'raw_iron', rawWant - inv.count(bot, 'raw_iron'))
    const raw = Math.min(inv.count(bot, 'raw_iron'), rawWant)
    const raw0 = inv.count(bot, 'raw_iron')
    if (raw > 0) await smelt.smeltItem(bot, 'iron_ingot', raw, { noWithdraw: true })
    let made = 0
    for (const n of ironWanted()) {
      // shield and bucket come first: don't spend their ingots on something cheaper further down the list
      // (the legs and the feet only once the core is in hand: 7 ingots with the chestplate (8) still missing made leggings,
      //  and the core's shortfall sent the next trip out ahead of the castle again; audit)
      // (IN HAND, not on the way: 4 of the chestplate's 8 out of the furnace and 4 still raw read as "nothing short", and boots, a
      //  pickaxe and a sword were made of them, 2026-12-23 19:00. The pick and the blade wait only while the core's iron is all here)
      if (coreUnmade() && (LOW_GEAR.has(n) || (/_(pickaxe|sword)$/.test(n) && gearIronShort(true) === 0))) continue
      if (inv.count(bot, 'iron_ingot') < IRON_COST[n]) { if (n === 'shield' || n === 'bucket') break; continue }
      // (the ingots are in hand, the line above; the shield's planks come out of the chests - never a tree looked for.
      //  Not dayStop: a batch begun by day comes out of the furnaces after dusk, and each piece then failed with its ingots in hand; audit)
      if (await craft.ensure(bot, n, 1, { shouldStop: () => taskCancelled() })) { made++; await inv.wearBestArmor(bot) }
    }
    return made > 0 || inv.count(bot, 'raw_iron') < raw0 // (raw gone into the furnaces is the round's work done: the core's iron part smelted and nothing made of it yet is no failure to back off from; audit)
  },
  async ironTrip () {
    let short = gearIronShort(ironTripCore)
    if (short <= 0) return true
    // THE SHIELD'S INGOT ON A TRIP OF ITS OWN: no shield and not the one ingot for it - the trip goes for that and comes home,
    // the shield is made (the iron decision), and the next trip goes down with it in hand. Three deaths in 1.7 hours went down
    // for all 14 of shield, chest and helmet in golden leggings and iron boots - a skeleton in the mine's caves, an enderman,
    // 2026-10-07; the arrows of a cave are what a shield stops
    if (!inv.hasShield(bot) && ironStock() < IRON_COST.shield) { const sh = ironWanted().includes('shears'); short = Math.min(short, IRON_COST.shield + (sh ? IRON_COST.shears : 0) - ironStock()); log('dir', `ironTrip: the shield's${sh ? ' and the shears\'' : ''} ${short} iron first - home with it before the rest`) }
    const before = inv.count(bot, 'raw_iron')
    mining.resetTripTunnelled()
    await gatherFor('raw_iron', short)
    const got = inv.count(bot, 'raw_iron') - before
    if (got > 0) log('dir', `ironTrip: dug ${got} raw iron for the gear`)
    // (a trip cut short - dusk, danger, a stop - found nothing because it looked at nothing: it marks no dryness. At dusk
    //  the trip was stopped with 0/28 before a block was dug and "no more trips" shut iron off for good, 2026-09-27)
    else if (dayStop() || taskCancelled()) log('dir', 'ironTrip: cut short before any iron - trying again another day')
    // (dry only after real tunnelling: a trip that never reached its face - blocked stairs, no pickaxe, a level given up - says
    //  nothing of the ore; audit)
    else if (mining.lastTripTunnelled() < 20) log('dir', `ironTrip: back with no iron after only ${mining.lastTripTunnelled()} blocks of tunnel - not a verdict on the ore`)
    else { mem.set('ironTripDry', { stock: ironStock(), method: ORE_METHOD }); log('dir', 'ironTrip: no iron this trip - no more trips until iron turns up in the build mining') }
    return got > 0
  },
  async expedition () {
    const e = expedition(); if (!e) return false
    const stop = () => taskCancelled() || nightSoon() || tooHurt()
    if (e.phase === 'back') {
      let spot = null
      const r = await base.goHome(bot, { shouldStop: () => stop() || !!(spot = spot || wayside(e)) })
      if (spot && !stop()) { await waysidePick(e, spot, stop); return true }
      if (r.ok && base.distHome(bot) < 24) { mem.set('expedition', null); mem.set('buildDry', null); roundsAnew(); log('dir', `expedition for ${e.raw}: home with ${tripHas(e.raw)} ${e.raw}${(e.done || []).map(q => `, ${tripHas(q)} ${q}`).join('')}`) }
      return r.ok
    }
    // (PACKED AS IT LEAVES: packed at the asking alone, the round that asked went on, took the window's 30 kinds back out of the
    //  chests and would have left with them - no slot for a log, two days' walk, 2026-12-22 22:11)
    if (base.distHome(bot) < 64 && /_log$/.test(e.raw) && e.to && !farLogsPay(e.raw, e.to)) { mem.set('expedition', null); notToday.set(e.raw, { day: day.dayNo(bot) }); return true }
    if (!e.left && base.distHome(bot) < 64) {
      await packOut(e.raw, e.to)
      if (stop()) return true
      // (the trip starts here: the night slept at home after the asking was counted as one of its MAX_NIGHTS; audit 127)
      Object.assign(e, { left: true, nights: 0, day: day.dayNo(bot), food0: inv.foodPoints(bot) }); mem.set('expedition', e)
    }
    { const h = mem.get().home; const floor = FOOD_BACK + (h ? walkFood(world.walkTicks(bot.entity.position, h), e) : 0)
      if (inv.foodPoints(bot) < floor) { endExpedition(`food down to ${inv.foodPoints(bot)} pts - the walk home wants ${floor}`); return true } }
    // A PLANT'S EXPEDITION: to its land (the walk stops for the night - the night rules camp, the next day walks on), the land
    // looked round as a day trip's is (forage.landSearch), and an empty land is followed by the next one nearest where the
    // bot stands, as long as the nights allow (MAX_NIGHTS, the dawn rule's)
    if (e.plant) {
      const L = e.to; if (!L) { endExpedition('no land to go to'); return true }
      // (ALL ROUND IT SEEN MEANWHILE, from the road or a trip before: nothing comes into view there - the next one, from here)
      if (L.lead && !gather.leadOpens(L)) {
        gather.walkedLead(L); e.searched = (e.searched || []).concat([{ x: L.x, z: L.z }])
        const next = forage.landOrLead(bot, e.raw, bot.entity.position, e.searched)
        if (!next) { endExpedition(`no more country to look for ${e.raw} in`); return true }
        e.to = { x: next.x, z: next.z, biome: next.biome, lead: !!next.lead }; mem.set('expedition', e)
        log('dir', `expedition for ${e.raw}: all the country round the ${L.biome} at ${L.x},${L.z} is seen already - to the ${next.biome} ${Math.round(next.d)}b on instead`)
        return true
      }
      // (PAST ITS NIGHTS IT LOOKS WHERE IT IS, and at the lead it was let go on to: no other lead is set out for. The land in view on the way to one is still gone to; audit 334)
      if (L.lead && e.nights >= MAX_NIGHTS && !(e.last && world.dist2(L, e.last) <= 1) && !forage.landLead(e.raw, bot.entity.position, e.searched || [])) {
        // (asked once a lead, as it is set out for: asked at every step, the food a day's walk eats turned it round halfway there; audit)
        if (!onlyThisLeft(e)) { endExpedition(`${e.nights} nights out, and the last look showed none`); return true }
        e.last = { x: L.x, z: L.z }; mem.set('expedition', e)
      }
      if (L.lead && (e.searched || []).length && !leadGoesOn(e, L)) { endExpedition('the next country to look in is not worth the walk'); return true }
      // (A LEAD IS WALKED TILL ITS LAND IS IN VIEW - on the way or from where it ends - and the next one starts there)
      const found = () => L.lead ? forage.landLead(e.raw, bot.entity.position, e.searched) : null
      const me = bot.entity.position
      // (a lead is a point of a map, in the sea or on a peak as well: near enough to look round from is there)
      const near = L.lead ? 48 : 16; let rim = false // (rim: as near as a monument there lets it)
      if (world.dist2(me, L) > near) {
        let spot = null
        const r = await move.travel(bot, { x: L.x, y: Math.floor(me.y), z: L.z }, { range: near, shouldStop: () => stop() || !!found() || !!(spot = spot || wayside(e, true)), label: 'to the ' + L.biome, anyY: true, look: !!L.lead })
        rim = r.why === 'monument'
        if (spot && !stop()) {
          await waysidePick(e, spot, stop)
          // (its own kind by the way, and all of it: no walk on for more)
          const got = tripHas(e.raw); if (e.n > 0 && got >= e.n && !(e.done || []).includes(e.raw) && !goneOn(e, got, 'by the way')) endExpedition(`+${got} ${e.raw} by the way`)
          return true
        }
        if (!r.ok && !found()) {
          if (stop()) return true
          e.dry++; mem.set('expedition', e)
          if (e.dry >= 3 && L.lead) gather.walkedLead(L) // (no way there: the next expedition takes another, not this one again; audit)
          // (A SPIRE NOBODY GETS UP is not the whole land: the rest of it in view is still looked at, this one not again this trip; audit 334)
          if (e.dry >= 3) {
            const rest = L.lead ? null : forage.landLead(e.raw, bot.entity.position, (e.searched || []).concat([{ x: L.x, z: L.z }])); const why = `the ${L.biome} at ${L.x},${L.z} would not be reached (${r.why || 'no way'})`
            if (rest && rest.d < 300) { e.searched = (e.searched || []).concat([{ x: L.x, z: L.z }]); e.to = { x: rest.x, z: rest.z, biome: rest.biome, lead: false }; e.dry = 0; mem.set('expedition', e); log('dir', `expedition for ${e.raw}: ${why} - on to the ${rest.biome} ${Math.round(rest.d)}b off`) } else endExpedition(why)
          }
          return false
        }
      }
      if (L.lead) {
        gather.lookRound(bot)
        // (LOOKED ROUND FROM NEAR IT IS WALKED: within 16 alone, four of the twelve stops of 2026-12-24 - the boat ashore 18 to 25 off - were forgotten, and the next
        //  expedition set out for the first of them again. Its land in view on the way there is no look from it)
        if (rim || world.dist2(bot.entity.position, L) <= 64) gather.walkedLead(L)
        e.searched = (e.searched || []).concat([{ x: L.x, z: L.z }])
        const next = forage.landOrLead(bot, e.raw, bot.entity.position, e.searched)
        if (!next) { endExpedition(`no more country to look for ${e.raw} in`); return true }
        e.to = { x: next.x, z: next.z, biome: next.biome, lead: !!next.lead }; e.dry = 0; mem.set('expedition', e)
        log('dir', `expedition for ${e.raw}: ${next.lead ? `none of its land in view from the ${L.biome} - on to the ${next.biome} ${Math.round(next.d)}b on, unseen country round it` : `the ${next.biome} in view ${Math.round(next.d)}b off, where it grows`}`)
        return true
      }
      const got0 = tripHas(e.raw); const visits = () => { const t = (((mem.get().plantLandTried || {})[e.raw]) || []).find(q => world.dist2(q, L) < 64); return t ? t.n || 1 : 0 }; const seen0 = visits()
      // (a dug one's patch: THE WHOLE BUILD'S SHORTFALL, a packful at most - booked for what the band waits on, days of walking fetched a handful; audit)
      let whole = 0; if ((forage.spec(e.raw) || {}).kind === 'dig') { try { const cs = build.cachedStatus(bot); whole = cs ? Math.min(tripRoom(), mats.planFor(bot, cs.need).raw[e.raw] || 0) : 0 } catch {} }
      await forage.landSearch(bot, e.raw, Math.max(1, e.n || 1, whole), L, { shouldStop: stop, beside: r => besidePick(r, stop) })
      const got = tripHas(e.raw) - got0
      if (got > 0) {
        // (A FEW OF WHAT IT CAME FOR, AND MORE OF ITS COUNTRY ROUND IT: with nothing else to place it looks on - one lone cactus of the 72 at a desert's edge was "+1", and home 3900 blocks; 2026-12-24.
        //  Bounded as the empty looks are: no land twice in a trip, and the dawn rule's food)
        const cs = build.cachedStatus(bot); const seen = (e.searched || []).concat([{ x: L.x, z: L.z }])
        // (a cactus is grown by home from a seed or three: no more of it is looked for past them - cactusfarm.js)
        const more = e.n > 0 && tripHas(e.raw) < (e.raw === 'cactus' ? Math.min(e.n, 3) : e.n) && inv.freeSlots(bot) > 2 && cs && buildDry(cs.name, false) ? forage.landLead(e.raw, bot.entity.position, seen) : null
        if (more && world.walkTicks(bot.entity.position, { x: more.x, y: bot.entity.position.y, z: more.z }) <= LAST_LEG) { // (half a day's walk: nearer than anything home is)
          if (stop() && visits() <= seen0) return true // (the look cut short by the night: this land again)
          e.searched = seen; e.to = { x: more.x, z: more.z, biome: more.biome, lead: false }; e.dry = 0; mem.set('expedition', e)
          log('dir', `expedition for ${e.raw}: +${got} in the ${L.biome}, ${tripHas(e.raw)} of ${e.n} - on to the ${more.biome} ${Math.round(more.d)}b on`)
          return true
        }
        if (!goneOn(e, got)) endExpedition(`+${got} ${e.raw} in the ${L.biome}`)
        return true
      }
      // (THE NEXT LAND CHOSEN EVEN WHEN THE NIGHT STOPPED THE LOOK: it walks nowhere - the next day's travel does - and a land
      //  whose second empty look ended at dusk was kept as the target, the next dawn's first look its third, 2026-11-15 14:02.
      //  Only for a land the look gave up - its second empty one: a look cut short by a call two seconds in is no look)
      // (A LOOK THAT WAS MADE IS ONE, dusk or no: the land's own record says so. Three stops round the badlands and the night came - the next dawn's look was that same ground again; 2026-12-24)
      if (stop() && visits() <= seen0 && visits() < 2) return true
      // (NEVER BACK TO A LAND THIS TRIP SEARCHED: one empty look leaves a land "once more another day" (n 1), and the next land
      //  from the old meadow was the 776b one just searched, 211b back - the walk there and back for one more look, 2026-11-15
      //  13:41. The trip's own list; another day's trip may look again)
      e.searched = (e.searched || []).concat([{ x: L.x, z: L.z }])
      // (gone on from a first haul: the one spot seen was the reason, not a search from land to land with the haul on our back; audit 317)
      if ((e.done || []).length) { endExpedition(`none of it left at the ${L.biome}, and ${e.done.join(', ')} in the pack`); return true }
      const next = forage.landOrLead(bot, e.raw, bot.entity.position, e.searched)
      if (next && next.lead && tripHas(e.raw) > 0) { endExpedition(`+${tripHas(e.raw)} ${e.raw}, and no more of its land in view`); return true } // (not carried on into unseen country; audit 336)
      if (next) { e.to = { x: next.x, z: next.z, biome: next.biome, lead: !!next.lead }; e.dry = 0; mem.set('expedition', e); log('dir', `expedition for ${e.raw}: none in the ${L.biome} - on to the ${next.biome} ${Math.round(next.d)}b on`); return true }
      endExpedition(`no more land of ${e.raw} known`); return true
    }
    const before = inv.count(bot, e.raw)
    const room = tripRoom()
    if (room < 64) { endExpedition('the pack is full'); return true }
    // (the crowns stripped only while the orchard wants that wood's saplings - its own rule, as every other chop: always here,
    //  6 to 33s a tree of 5 logs went to leaves with 38 spruce saplings banked and an orchard that grows nothing, 2026-12-22)
    await gather.chop(bot, new RegExp(`^${e.raw}$`), room, { shouldStop: stop, leaves: orchard.wantSaplings(bot, demandTrees, e.raw) > 0, expedition: true })
    const o = gather.lastChopOutcome()
    const got = inv.count(bot, e.raw) - before
    if (got > 0) forage.noteTrip(e.raw, got, 'expedition')
    // (a dark oak felled: its crowns decay over the next half minute, a sapling in twenty leaves - a player waits and picks
    //  them up. Home they plant a square in the orchard, and dark oak grows a few steps from the build instead of a 420-block
    //  walk away. The first two trips brought 92 logs and not one sapling, 2026-09-29)
    if (got > 0 && /^dark_oak_log$/.test(e.raw) && inv.count(bot, 'dark_oak_sapling') < 8) {
      // (the crown BROKEN, not waited on: decay runs on random ticks - minutes a crown - and a leaf broken by hand drops a
      //  sapling as often as one that decays. Every natural dark oak leaf in reach, then the drops, then one short pass for
      //  what still falls; audit)
      const s0 = inv.count(bot, 'dark_oak_sapling')
      const lv = world.findBlocks(bot, /^dark_oak_leaves$/, { maxDistance: 4.5, count: 100, point: bot.entity.position.offset(0, 1.6, 0),
        filter: b => { try { const pr = b.getProperties(); return pr.persistent === false || pr.persistent === 'false' } catch { return false } } })
      let broke = 0
      for (const b of lv) { if (stop()) break; if (act.reach(bot, b.position, act.ARM) && await act.dig(bot, b.position, { timeoutMs: 3000, noWalk: true, reachMax: act.ARM }).catch(() => false)) broke++ }
      await act.collectDrops(bot, { radius: 10, maxMs: 8000 }).catch(() => {})
      if (!stop()) { await move.sleep(5000); await act.collectDrops(bot, { radius: 10, maxMs: 5000 }).catch(() => {}) }
      const s1 = inv.count(bot, 'dark_oak_sapling')
      log('dir', `expedition: broke ${broke} dark oak leaves - ${s1 - s0} sapling${s1 - s0 === 1 ? '' : 's'} picked up (${s1} in the pack)`)
    }
    // (ENOUGH FOR THE BUILD ends it as a full pack does: 25 spruce short, the third expedition held 62 and chopped on to fill
    //  the pack - another day and night 2400 blocks out, where a witch had killed the bot the day before, 2026-10-04. Asked
    //  only with a build job, of the whole build's shortfall against the stock the pack holds)
    let shortNow = null
    // (and only a raw the build uses: a key missing from the shortfall is also one never wanted - an orchard's run keeps its own
    //  endings; audit)
    const buildsIt = (() => { try { return mats.reservedSpecies(bot).has(mats.speciesOf(e.raw)) } catch { return false } })()
    if (build.getJob() && buildsIt) { try { const cs = build.cachedStatus(bot); shortNow = cs ? (mats.planFor(bot, cs.need).raw[e.raw] || 0) : null } catch {} }
    if (tripRoom() < 64) endExpedition('the pack is full')
    else if (shortNow === 0 && got > 0) endExpedition(`${inv.count(bot, e.raw)} ${e.raw} - enough for the build`)
    else if (o && o.outcome === 'none-found' && got <= 0) { e.dry++; mem.set('expedition', e); if (e.dry >= 2) { forage.noteTrip(e.raw, 0, 'none found on the expedition', { searched: true }); endExpedition('no more of it to be found') } }
    return got > 0 || (o && (o.outcome === 'lead' || o.outcome === 'stopped'))
  },
  async castle () { return castleWork() },
  async idle () { await move.sleep(5000); return true },
  async fillFreshCraters () { return (await require('./craters').fill(bot, { shouldStop: dayStop, onlyFresh: true })) > 0 },
  async fillCraters () { return (await require('./craters').fill(bot, { shouldStop: dayStop })) > 0 },
  async setSpawn () { return shelter.setSpawnAtBed(bot, { shouldStop: () => taskCancelled() }) },
  async leaveForeign () { return foreign.leave(bot, { shouldStop: () => taskCancelled() }) },
  async ashore () {
    // the nearest ground in sight; none loaded: on toward the site (or home) - the crossing lands on the way there
    const j = build.getJob()
    const land = boat.nearestLand(bot, 48) || (j && j.origin) || mem.get().home
    if (!land) return false
    const r = await move.travel(bot, land, { range: 2, shouldStop: () => taskCancelled() || (!boat.swimming(bot) && !boat.inBoat(bot)), label: 'ashore' })
    return r.ok || (!boat.swimming(bot) && !boat.inBoat(bot))
  }
}

// ---- the castle ---------------------------------------------------------------------------
// Materials go through ONE pipeline (materials.js): the recipe graph says how each item is made, plan() nets
// it against the stock, and the director executes the plan here - the crafts for the builder's window, a
// smelt queue for the whole build, and one raw material gathered at a time (window first, then the long pole).
// (the castle-only table of stone bricks, oak/spruce planks and glass it replaces could not make a brick)
// HOW MANY FURNACES: scaled to the build. As many as there are stacks left to smelt (a house with two stacks of glass
// gets two), never more than one trip home can fill - a full pack is the most a visit brings, a stack a furnace. Six
// fixed furnaces made Notre-Dame's ~30,000 smelts a queue of 80+ furnace-hours while the builder waited on slabs.
function packStacks () { try { return bot.inventory.inventoryEnd - bot.inventory.inventoryStart } catch { return 36 } }
function furnaceTarget (tot) { return Math.max(1, Math.min(Math.ceil(tot.smeltTotal / 64), packStacks())) }
// What one trip can carry home of a material, beyond a couple of slots for what the trip turns up on the way (ores in
// the tunnel walls, a sapling): a player goes back when the pack is full, not after two stacks. Fixed caps (160 cobble,
// 64 logs, 32 fuel logs) made a 33,000-cobble job 200 walks to the mine.
const TRIP_MARGIN = 4 // (slots a trip's emptying leaves over its own haul: what comes with it - saplings, sticks, seeds, a stray drop)
// (and a trip to the MINE brings the rock it cuts to get there: cobblestone, stone, coal, the granites and tuff, gravel, dirt - a
//  kind a slot and the stone by stacks. A raw_iron trip left with its room 5 - one stack of iron and the margin - and was
//  "pack full - taking the haul home" three minutes in, no iron yet, a 54b walk each way, 2026-11-15 09:34)
const MINE_MARGIN = 10
// (obsidian with no diamond pickaxe: the trip is the mine's - its iron, its diamonds - before a block of obsidian is dug. Sized
//  for four of those, five slots, the pack was full on the third iron ore and the whole trip given up, 2026-12-23)
function tripMined (raw) { return raw === 'cobblestone' || raw === 'fuel' || !!(craft.GATHER[raw] && craft.GATHER[raw].ore) || (raw === 'obsidian' && inv.toolTier(bot, 'pickaxe') < 4) }
function tripRoom () { return Math.max(1, inv.freeSlots(bot) - 2) * 64 }
// Trees the build still needs: its logs and its fuel as charcoal (8/7 logs a unit), over the logs a tree gives (what the
// orchard's own harvests have given, 5 - the wild oaks round Notre-Dame - until it has any). Updated whenever the
// materials plan is made at home; the orchard grows to it and no further.
const orchardWaitSaid = new Map() // raw -> day it was said the orchard covers it (said once a day)
let demandTrees = { squares: 0, singles: 0 } // (orchard.demandFor: the squares and the singles the build's wood still wants)
let demandRead = false // (this run's demand: the last one saved, until the home jobs work it out afresh)
function orchardPlan () {
  // (no build wanting work: no shortfall to plant or fell for - the plan dropped, never a finished job's last numbers; audit)
  if (mem.get().orchardPlan && (!build.getJob() || !build.needsWork(bot))) { mem.set('orchardPlan', null); demandTrees = { squares: 0, singles: 0 }; ripeMemo = null }
  const p = mem.get().orchardPlan; if (!demandRead && p && p.demand) { demandTrees = p.demand; demandRead = true } return p || null
}
// THE RIPE LIST, read at most every RIPE_MS: grown() is a trunk scan over every spot (a square's 160 reads), and decide()
// runs it each pass - the body's loop pays (body first); the list is dropped when a harvest or a planting changes the orchard
const RIPE_MS = 30000
let ripeMemo = null // { at, list, kinds }
function ripeTrees (op) {
  if (ripeMemo && Date.now() - ripeMemo.at < RIPE_MS) return ripeMemo
  const list = []; const kinds = new Set()
  for (const t of orchard.grown(bot)) { const b = orchard.trunkLog(bot, t); if (b && (op.short[b.name] || 0) > 0) { list.push(t); kinds.add(b.name) } }
  ripeMemo = { at: Date.now(), list, kinds: [...kinds] }
  return ripeMemo
}
// The cattle pen's: the leather the whole build is short of (the saved plan's), the same spare wheat
// WHAT A TASK BROUGHT COMES OFF THE SHORTFALL AT ONCE: worked out by the castle's home jobs, once a round, it stood at 13 cane short with 39 just
// cut and banked - and the walk to the cane went twice in one day, nothing built all of it, 2026-12-23 11:07-11:14. In hand and in the chests,
// before the task and after; a plan worked out anew meanwhile has counted it
const SHORT_OF = { cane: 'sugar_cane', leather: 'leather', honey: 'honeycomb', string: 'string', iron: 'raw_iron', ...Object.fromEntries(DEEP_ORES.map(r => [r, r])) }
function holdings () { const p = mem.get().orchardPlan; if (!p) return null; const n = {}; for (const k of Object.keys(SHORT_OF)) if (p[k] > 0) n[k] = inv.count(bot, SHORT_OF[k]) + base.bankCount(SHORT_OF[k]); return { p, n } }
function tookOff (was) {
  if (!was || mem.get().orchardPlan !== was.p) return
  const got = {}; for (const k of Object.keys(was.n)) { const d = inv.count(bot, SHORT_OF[k]) + base.bankCount(SHORT_OF[k]) - was.n[k]; if (d > 0) got[k] = d }
  if (Object.keys(got).length) mem.update(m => { for (const k of Object.keys(got)) m.orchardPlan[k] = Math.max(0, m.orchardPlan[k] - got[k]) })
}
function cowArgs () { const p = orchardPlan(); return { wanted: (p && p.leather) || 0, wheat: penArgs().wheat } }
// THE HERD'S WHEAT: what pack and bank lack of `n` while a stocked cattle pen has leather to grow - two a calf, ~400 for the 200
// leather. The crop was cut for bread alone, only when the bread ran low, and all of it baked: the herd had the bank's 58
const HERD_LOW = 40; const HERD_FULL = 60 // (four visits' and six: ten fed a visit)
// (THE HERD GROWS THE LEATHER: its breeders penned, and wheat for them to hand or a farm to cut it from - with neither, ten or fewer
//  stay ten or fewer and never a hide of them; audit)
function herdGrows () { return pen.cows.growing(bot) && (!!farm.farm() || cowArgs().wheat >= 2) }
function herdWheat (n) {
  const p = pen.cows.pen(); if (!p || cowArgs().wanted <= 0 || !((pen.cows.observe(bot) || { n: 0 }).n > 0)) return 0
  return Math.max(0, n - inv.count(bot, 'wheat') - base.bankCount('wheat'))
}
// The full nest a harvest now has the day for: the way there by home (the shears, the campfire), and a minute's work
const HONEY_WORK = 600
// (the plan's, and the wax the standing build's copper is drawn with - build.combsShort)
function honeyShort () { const p = orchardPlan(); return Math.max((p && p.honey) || 0, build.combsShort(bot)) }
function honeyReady () {
  if (!(honeyShort() > 0)) return null
  const n = forage.ripeNest(bot); if (!n) return null
  let t = world.tod(bot); if (t >= 23000) t -= 24000
  const me = bot.entity.position; const h = mem.get().home || me
  return 12000 - t > world.walkTicks(me, h) + world.walkTicks(h, n.position) + HONEY_WORK ? n : null
}
// The cane farm's arguments: the cane to hand and what the whole build is short of (the saved plan's - orchardPlan)
function caneArgs () { const p = orchardPlan(); return { cane: inv.count(bot, 'sugar_cane') + base.bankCount('sugar_cane'), short: (p && p.cane) || 0 } }
// Wool the build still needs (its plan's raw wool), with demandTrees: the sheep pen is built for it.
let demandWool = 0
const cellCost = new Map() // item -> { raws, c }: one cell's raw cost by its recipe (stock-free) - pickRaw's order
let cellCostPlanner = null // (the planner the memo was priced by: a new one - reset, new routes, new home - clears it; audit)
// The pen's arguments: the wool wanted, and the wheat it may have - pack and bank, bread's share (three loaves) kept back
// while the bread is short
function penArgs () {
  const wheat = inv.count(bot, 'wheat') + base.bankCount('wheat')
  // (the bed's 3 when there is none: with the build's wool skipped the pen would never be sheared for it)
  const bedWool = mem.get().bed || shelter.hasBedItem(bot) ? 0 : 3
  return { wanted: demandWool + bedWool, wheat: Math.max(0, wheat - (foodStock() < FOOD_WANTED ? 9 : 0)) }
}
// (every log the orchard can grow, the class and each species - an exact-wood build asks for spruce_log and oak_log, never
//  'log': the castle 1000 spruce logs short sized its orchard to 23 trees, 2026-10-06. In squares and singles apart, each by
//  its own yield: orchard.demandFor)
function treesFor (tot) { return orchard.demandFor(tot.raw) }
const WINDOW_LAYERS = 4 // the layers above the lowest unfinished one the builder works in (build.nextNeeds)

function stock (name) { return inv.count(bot, name) + base.bankCount(name) }
// a build cell takes whatever may stand in for its item (any wood of the form, dirt for grass): by pool
function stockOf (name) { return mats.stock(bot, name) }
function toSmelt (name) { return name === 'cactus' ? cactusfarm.spare(bot) : stockOf(name) } // (the farm's seed is no furnace's)
async function withdrawOf (name, want) { return mats.withdrawPool(bot, name, want) }
// The window's blocks out of the chest while two slots stay free (the pickups on the way): a stack of every kind first -
// the one-offs (a button, a flower) often anchor the band's lowest cells, and four stacks of stone taken first left no
// room for them (audit 2026-09-27) - then the big kinds topped up to four stacks
// THE WINDOW'S ORDER - the band's waited and anchor kinds first, then the most cells ready, then layer, then count: what the
// withdraw takes first, and what a trip's emptying puts in the chest last (gatherForInner, read backwards; audit 38)
// (lead: kinds given a slot of their own this round, right after the band's - a pair's missing half)
function windowOrder (needs, lowY = {}, ready = null, lead = []) {
  const firsts = [...new Set([mem.get().buildWaiting, ...(typeof build.missingAnchors === 'function' ? build.missingAnchors() : []), ...lead].filter(nm => nm && needs[nm] != null))]
  const rank = nm => { const i = firsts.indexOf(nm); return i < 0 ? Infinity : i }
  const y = it => lowY[it] != null ? lowY[it] : Infinity
  const rdy = nm => (ready && ready[nm]) || 0
  const order = Object.entries(needs).sort((a, b) => (rank(a[0]) - rank(b[0])) || (rdy(b[0]) - rdy(a[0])) || (y(a[0]) - y(b[0])) || (b[1] - a[1]))
  return { firsts, y, order }
}
// THE OTHER HALF: the two-step cells' item in the chests whose partner lies in the pack, the most cells first - [item, cells, partner]
function pairMates (pairs) {
  const out = []
  for (const [a, b, n] of pairs || []) for (const [held, miss] of [[a, b], [b, a]]) if (countOf(held) > 0 && countOf(miss) === 0 && base.bankCount(miss) > 0) out.push([miss, Math.min(n, countOf(held)), held])
  return out.sort((p, q) => q[1] - p[1])
}
async function withdrawWindow (needs, lowY = {}, ready = null, pairs = null) {
  // (THE CHESTS FIRST: the window's blocks the bank holds come only from chests within the withdraw's own walk
  //  (base.WITHDRAW_WALK) - from further out it took nothing, silently. A pumpkin trip for nothing ended 97b out, the pack
  //  emptied into the chests for it, and the round went on from there: the step ran without the 113 dark_oak_stairs the
  //  band waited on, 3 placed in 104s ("band anchored by dark_oak_stairs (not in hand)"), 2026-11-15 05:56-05:58. Home
  //  first when the bank holds what the window wants and no chest is in that walk - every caller, one number; audit F36-1)
  if (!dayStop() && Object.entries(needs).some(([nm, n]) => n - countOf(nm) > 0 && base.bankCount(nm) > 0)) {
    await toTheChests("window withdraw: the window's blocks are in them")
  }
  // (the item the band waits on first: taken in the window's own order, the pack filled with trapdoors, signs, stairs and
  //  a grindstone before it came to stone_bricks - the band "waited on stone_bricks" for an hour with 875 in the chest,
  //  2026-09-30)
  // (and the rest in band order - each item by the lowest layer it goes in, the most first on a tie: lanterns and a
  //  grindstone for the upper floors come last, never the next layer's stone; audit)
  // (EVERY item the band's anchors miss goes first, the one named first of them: one named a round, the band anchored by two
  //  - a birch fence gate and dark oak stairs - got one each round and the stairs never fitted, 2026-10-03)
  const mates = pairMates(pairs)
  const { firsts, y, order } = windowOrder(needs, lowY, ready)
  // (WHAT CAN GO IN NOW BEFORE WHAT CANNOT - ready, build.nextNeeds' count of the window's cells that can take their block
  //  as the walls stand (the band's own floor a thousand each): in layer order alone the pack's 14 free kinds went to one-offs
  //  for cells that rest or have no stand - 5 oak leaves, 2 lightning rods, 6 trapdoors, 6 signs, 4 doors, a grindstone - and
  //  never came to spruce planks (125 cells ready at y131, 340 in the chest), stone or stone bricks: a step of 39 tries placed
  //  23 and ended "62 structural in hand (min y140)", "none in the pack at the click" for the planks, 2026-11-14 20:05. The
  //  band's waited kinds still lead; then the most cells ready first (1 and over); then the kinds with cells awake but no
  //  face yet - the next layers' own, the most first (under 1); a kind whose every cell rests comes last, in layer order)
  const rdy = nm => (ready && ready[nm]) || 0
  // ROOM FOR THE BAND'S OWN FIRST: a pack full of the window's upper-layer blocks (chests, grindstones, lightning rods,
  // doors - 31 kinds) took nothing, the "two slots free" rule returned at once, and the y125 band waited on dark oak stairs
  // with 182 in the chest, round after round (2026-10-03). Window blocks whose lowest layer is above the band's missing ones
  // go back to the chest, the highest first, until they all fit - only what is over the kit's keep and the scaffold stock
  // (a castle's torches, dirt and cobblestone are window needs too, and the kit's light went first; audit), and only for
  // the ones in the chest to take (else every round put the upper blocks back and took them out again; audit)
  // (THE HAUL FIRST: a round begun with the pack full of a trip's haul - spruce logs, saplings, wheat - had 2 slots for the
  //  window, took a handful of one-offs and never came to the band's own stone: "band anchored by stone (not in hand)", the
  //  step 1s, the round over to fetch 16 from the chest - 10 of 13 rounds placed nothing, 2026-10-07. What the window places
  //  none of goes to the chests first, by the deposit task's own rule (depositKeep), at home where the withdraw is anyway)
  if (inv.freeSlots(bot) < Math.min(Object.keys(needs).length + 2, 12) && depositHaulSize(stockKeep) > 0) await base.depositAll(bot, { shouldStop: dayStop, keep: stockKeep }).catch(() => false) // (the scaffold's stock stays: ensureScaffold just took it)
  const heads = firsts.filter(nm => countOf(nm) === 0 && stockOf(nm) > 0)
  // (room for the heads AND the withdraw's own free slots - BAND_KEEP_FREE: room for heads + 1 left 3 free, the withdraw keeps
  //  3 free, and 0 of the band's two kinds came out - "no room for dark_oak_stairs, stripped_spruce_log ... 3 slots free",
  //  the step ended on dark_oak_stairs "not in hand" with 13 in the chest, 2026-10-07 11:51. One number for both)
  const putBack = await roomForBand(heads, [...firsts, ...mates.map(m => m[2])], needs, y, Math.min(heads.length, 6) + BAND_KEEP_FREE)
  // (ONE PLAN A ROUND: what roomForBand put back for the band is not this round's to take again - the same signs and doors went
  //  into the chest and out of it in the same second, twice, 2026-10-07 12:29/12:31. The band's kinds lead the list, and the
  //  withdraw keeps their slots across the chests - base.withdrawPlan)
  // ROOM FOR WHAT CAN GO IN: the window's kinds in the pack that no cell can take now (ready under 1 - every cell resting
  // first, then those with no face yet, the highest layer's first) go back to the chest until the kinds that can go in and
  // are not in the pack yet have their slots - held from round to
  // round as "the window's own" they were the reason nothing else was taken: 2 slots free, the withdraw returned at once.
  // Never the band's waited kinds, the kit's keep or the scaffold's stock; what goes back is not taken again this round
  if (ready) {
    const keep = nm => Math.max(base.keepCount(bot, { name: nm }), build.scaffoldKeep(nm))
    const incoming = order.filter(([nm]) => rdy(nm) >= 1 && countOf(nm) === 0 && base.bankCount(nm) > 0).length
    const room = Math.min(incoming, build.PACK_KINDS) + BAND_KEEP_FREE
    if (incoming && inv.freeSlots(bot) < room) {
      const idle = [...new Set(inv.items(bot).map(i => i.name))].filter(nm => needs[nm] != null && rdy(nm) < 1 && !firsts.includes(nm) && keep(nm) !== Infinity && inv.count(bot, nm) > keep(nm)).sort((a, b) => (rdy(a) - rdy(b)) || (y(b) - y(a)))
      const back = new Map(); let free = inv.freeSlots(bot)
      for (const nm of idle) { if (free >= room) break; const k = keep(nm); const slots = inv.items(bot).filter(i => i.name === nm).length - Math.ceil(k / 64); if (slots <= 0) continue; back.set(nm, k); free += slots }
      if (back.size) {
        await base.depositAll(bot, { keep: (b, i) => back.has(i.name) ? back.get(i.name) : Infinity }).catch(() => false)
        for (const nm of back.keys()) putBack.add(nm)
        log('dir', `room for what can go in now: ${[...back.keys()].join(', ')} back to the chest (no cell takes them as the walls stand) - ${inv.freeSlots(bot)} slots free for ${incoming} kinds`)
      }
    }
  }
  // BOTH HALVES OR NEITHER: a trip brought 34 grass home for 33 tall grass and had put their bone meal in the chest for its room; three
  // slots free, the withdraw's own, no meal came out and the step went out with the grass alone, 2026-12-23 09:43. The missing half gets
  // its slot from the kind in the pack that opens the fewest cells now, and only from one that opens fewer than the pair does
  // (BY THE WINDOW'S OWN ORDER, its cells ready like any kind's: only a half whose turn comes after the last free slot is given one, and only that
  //  one goes ahead of the order - put first for the slots already free, five one-cell plants for the pots took them from stone with 125 cells
  //  ready. A pack's kind is worth what it may stand in for too - 60 birch stairs for the jungle stairs' cells read as nothing and went back.
  //  What goes back for a half is together worth less than the half, or nothing goes; one deposit for them all; audit)
  const lead = []
  if (mates.length) {
    const keep = k => Math.max(base.keepCount(bot, { name: k }), build.scaffoldKeep(k))
    const slotsOf = k => inv.items(bot).filter(i => i.name === k).length
    const own = new Set([...firsts, ...pairs.flatMap(p => [p[0], p[1]])])
    const worth = new Map()
    for (const k of new Set(inv.items(bot).map(i => i.name))) { if (own.has(k) || keep(k) !== 0 || /^shears$|bucket$|^flint_and_steel$/.test(k) || ((bot.registry || {}).foodsByName || {})[k] || firsts.some(nm => takenFor(nm, k))) continue; let w = rdy(k); for (const nm of Object.keys(needs)) if (nm !== k && rdy(nm) > w && takenFor(nm, k)) w = rdy(nm); worth.set(k, w) }
    const spare = [...worth.keys()].sort((a, b) => (worth.get(a) - worth.get(b)) || (slotsOf(a) - slotsOf(b)))
    // (a kind only topped up counts too: the withdraw's plan gives it a slot of its own - base.withdrawPlan)
    const line = order.filter(([nm, n]) => !putBack.has(nm) && countOf(nm) < Math.min(n, 64) && base.bankCount(nm) > 0).map(([nm]) => nm)
    const led = firsts.filter(nm => line.includes(nm)).length // (the band's own: ahead of any half)
    const give = new Set(); const said = []
    let free = inv.freeSlots(bot) - BAND_KEEP_FREE
    for (const [nm, cells, held] of mates) {
      const at = line.indexOf(nm); if (at < 0 || at < free) continue // (its turn comes)
      const need = Math.max(free, led + lead.length) + 1 // (one slot more: nothing in the line before it loses its own)
      const go = []; let f = free; let w = 0
      for (const k of spare) { if (f >= need || w + worth.get(k) >= cells) break; go.push(k); f += slotsOf(k); w += worth.get(k) }
      if (f < need) continue
      for (const k of go) { give.add(k); spare.splice(spare.indexOf(k), 1) }
      line.splice(at, 1); line.splice(led + lead.length, 0, nm); lead.push(nm); free = f
      said.push(`${nm} (${cells} cells want it with the ${held} in the pack)`)
    }
    if (give.size) {
      await base.depositAll(bot, { keep: (b, i) => give.has(i.name) ? 0 : Infinity }).catch(() => false)
      for (const k of give) putBack.add(k)
      log('dir', `room for ${said.join(', ')} - ${[...give].join(', ')} back to the chest, ${inv.freeSlots(bot)} slots free`)
    }
  }
  const plan = (lead.length ? windowOrder(needs, lowY, ready, lead).order : order).filter(([name]) => !putBack.has(name))
  // (measurement only: what the window asks for, in its order, against the pack and the bank - the first round after a
  //  restart took a handful of one-offs and none of the band's own blocks, twice, 2026-11-14 21:37 and 21:44)
  log('dir', `window withdraw: ${plan.length} kinds wanted, ${inv.freeSlots(bot)} slots free - ${plan.slice(0, 8).map(([nm, n]) => `${nm} x${n} (pack ${countOf(nm)}, bank ${base.bankCount(nm)}, ready ${Math.round(rdy(nm) * 100) / 100})`).join(', ')}`)
  // (each pass in ONE round of chest openings - base.withdrawMany, the exact items in the band's order; then, kind by kind, only
  //  what a stand-in must cover - a birch stair for a jungle stair: withdrawOf's pool)
  for (const cap of [64, 64 * 4]) {
    const list = plan.map(([name, n]) => [name, Math.min(n, cap) - countOf(name)]).filter(([, w]) => w > 0)
    // (three slots kept, not two: the pickups on the way take two, and the band's next anchor - found only by the step - its own)
    await base.withdrawMany(bot, list.map(([name, w]) => [name, Math.min(w, base.bankCount(name))]), { keepFree: BAND_KEEP_FREE }).catch(() => ({}))
    for (const [name, n] of plan) {
      if (inv.freeSlots(bot) < 2) return
      const want = Math.min(n, cap) - countOf(name)
      if (want > 0 && stockOf(name) - countOf(name) > base.bankCount(name)) await withdrawOf(name, want) // (a stand-in banked beyond the exact item)
    }
  }
}
// ROOM FOR WHAT THE BAND WAITS ON - one rule for the round's withdraw and the step's wait: the window's withdraw fills the
// pack by design (four stacks a kind, two slots left), the step's clearing and pickups take the rest, and the item the band
// then waits on found no slot - "the pack is full - no stripped_oak_wood taken", "0 taken out of the chests, back to the
// build", and the round went off on a trip instead, 2026-10-06. What goes back, in one deposit: first what the window places
// none of (a trip's haul, the clearing's logs and saplings), then the window's blocks for higher layers than the band's,
// highest first - never the kit's keep or the scaffold stock, never the waited items themselves
// (the slots a band's withdraw leaves free - the pickups on the way take two, the band's next anchor its own: the withdraw's
//  keepFree and the room roomForBand makes above it, one number)
const BAND_KEEP_FREE = 3
// (returns the kinds the round's withdraw must not take again - the haul and the higher layers' blocks it put back; never the
//  band's own kinds, which the withdraw's priority hands back their slots: base.roomPlan)
async function roomForBand (heads, waited, needs, y, room) {
  if (!heads.length || inv.freeSlots(bot) >= room) return new Set()
  const free0 = inv.freeSlots(bot)
  const keep = nm => Math.max(base.keepCount(bot, { name: nm }), build.scaffoldKeep(nm))
  const lowHead = Math.min(...heads.map(y))
  const slotsOf = nm => inv.items(bot).filter(i => i.name === nm).length - Math.ceil(keep(nm) / 64)
  const names = [...new Set(inv.items(bot).map(i => i.name))].filter(nm => !waited.includes(nm) && keep(nm) !== Infinity && inv.count(bot, nm) > keep(nm) && !/^shears$|bucket$|^flint_and_steel$/.test(nm) && !((bot.registry || {}).foodsByName || {})[nm]) // (the hands' own never, in any tier - a pour's water bucket at the band went to the chest; audit)
  // (never the hands' own: shears, a bucket, flint and steel, food - the next leaf trip or pour wanted them back; and the haul
  //  by the slots it frees, the most first - a pair of shears went before a stack of logs; audit)
  const md = bot.registry || {}
  const { back, noRetake } = base.roomPlan({ names: names.filter(nm => !(md.foodsByName && md.foodsByName[nm])), needs, y, lowHead, slotsOf, keep, free: inv.freeSlots(bot), room })
  if (back.size) await base.depositAll(bot, { keep: (b, i) => back.has(i.name) ? back.get(i.name) : Infinity }).catch(() => false)
  // (said as it is: the room it found and the room it made - "no room ... 5 slots free" read as a failure with the room made)
  const free1 = inv.freeSlots(bot)
  log('dir', `room for ${heads.join(', ')} (the band's): ${free0} slots free of the ${room} wanted${back.size ? ` - put back ${[...back.keys()].join(', ')} (the haul, then window blocks for higher layers, then the band's own spares)` : ' - nothing to put back'}; ${free1} free now${free1 < room ? ' - still short' : ''}`)
  return noRetake
}
function countOf (name) { return mats.held(bot, name) }
// (work: as high as a step's work goes - what the pack holds and the home crafts make; the trips and the mine read the next layers alone; audit)
function windowNeeds (work = false) { return typeof build.nextNeeds === 'function' ? build.nextNeeds(bot, WINDOW_LAYERS, null, null, null, { work }) : {} }
// THE BUILD'S OWN DRAW is no haul: the castle round withdrew the window's blocks and the deposit rule banked them straight back
// - "16 oak_leaves taken out ... back to the build", then "home with 66 items to store", then 64 taken out again, a minute a
// round, 2026-10-04. The window's needs (cached 30s - nextNeeds is a pass over the box) are kept by the deposit
// (kept 30s, and afresh whenever the band changes - what it waits on, its anchors: a keep from before the
//  band rose to y129 had no dark oak planks in it; audit 2026-10-07)
let winKeepMemo = { at: 0, v: {}, sig: '' }
function bandSig () { try { return `${mem.get().buildWaiting || ''}|${(build.missingAnchors() || []).join(',')}` } catch { return '' } } // (not the placed count: nextNeeds is a pass over the box, and decide() asks this every loop - body first)
function windowKeep () { const sig = bandSig(); if (Date.now() - winKeepMemo.at > 30000 || sig !== winKeepMemo.sig) { let v = {}; try { v = build.getJob() ? windowNeeds(true) : {} } catch {} winKeepMemo = { at: siteKnown() ? Date.now() : 0, v, sig } } return winKeepMemo.v } // (a reading off an unloaded site is no memo: asked again next call)
// (THE SITE READ ONCE SINCE THIS START: a job and its chunks loaded - build.siteLoaded. Before it - the first seconds after a
//  restart - every cell reads not done, the window is the base layer's, and the keep built on it is no keep at all. Only
//  until then: away on a trip the site is unloaded too, and a keep of every build item there would take the planner's
//  cobblestone towers off it (move.scaffoldOk reads the same claim) - out there the window as it was last read stands)
let siteSeenJob = null
function siteKnown () { try { const j = build.getJob(); if (!j) return true; if (siteSeenJob === j) return true; if (build.siteLoaded(bot)) { siteSeenJob = j; return true } return false } catch { return true } }
// (THE ONE KEEP, registered with base: every deposit keeps the window's blocks, and the band's waited and anchor items whole)
// (and BY WHAT THE PLACING TAKES for it - build.acceptsFor, pickItem's stand-ins: the window draws a need out of the chests
//  through that pool, and a keep read by the exact name put it straight back - three aged lightning rods for the castle's
//  lightning_rod cells taken and deposited every round, 2026-11-15 02:25 (the hold's half of it: detachedItems, batch 22))
const altMemo = { job: null, m: new Map() }
const altOf = n => { const j = build.getJob(); if (altMemo.job !== j) { altMemo.job = j; altMemo.m = new Map() } if (!altMemo.m.has(n)) { let re = null; try { re = build.acceptsFor(n) } catch {} altMemo.m.set(n, re) } return altMemo.m.get(n) }
const takenFor = (want, name) => want === name || (!!want && !!altOf(want) && altOf(want).test(name))
function bandKeep (i) {
  // (THE CLAIM UNKNOWN IS NO CLAIM OF NONE: right after a reconnect the site is not loaded, the window reads the base layer,
  //  and the first deposit ("home with 460 items to store", 8s after the deploy's restart) put back the 64 dark_oak_stairs
  //  the band stood on - the step after it ran "band anchored by dark_oak_stairs (not in hand)" until the next round,
  //  2026-11-15 06:30-06:33: a round lost after every restart. Every item the job places is kept whole until the window can be
  //  read - the true haul still goes in; audit 42)
  if (!siteKnown()) { try { return build.jobUses(bot, i.name) ? Infinity : 0 } catch { return 0 } }
  const w = mem.get().buildWaiting; let anchors = []; try { anchors = build.missingAnchors() || [] } catch {}
  if (takenFor(w, i.name) || anchors.some(a => takenFor(a, i.name))) return Infinity
  const wk = windowKeep(); if (wk[i.name]) return wk[i.name]
  for (const [n, k] of Object.entries(wk)) if (k && n !== i.name && takenFor(n, i.name)) return k
  return 0
}
function depositKeep (b, i) { return base.depositKeepOf(b, i) }
// (AND WITH THE SCAFFOLD'S STOCK, while there is a build: over the build's claim on the kind, as ensureScaffold stocks it - the larger of the two put 40 of a claimed
//  cobblestone back each round. And what counts as haul at home: over the kit's 16 the stack was 48 of the 64 that send the body to the chests; audit)
function stockKeep (b, i) { const k = depositKeep(b, i); const s = build.getJob() ? build.scaffoldKeep(i.name) : 0; return s && k !== Infinity ? Math.max(k, base.buildNeedOf(i.name) + s) : k }
function depositHaulSize (keepOf = depositKeep) { let n = 0; const seen = new Set(); for (const it of inv.items(bot)) { if (seen.has(it.name)) continue; seen.add(it.name); const k = keepOf(bot, it); if (k !== Infinity) n += Math.max(0, inv.count(bot, it.name) - k) } return n }
// the nearest natural wood growing around here (what the castle's wood cells will be made of)
function nearestWood () {
  // (not the build's own species - wood for fuel is any other tree; preferredWood keeps the same rule)
  const res = mats.reservedSpecies(bot)
  const t = world.findBlocks(bot, build.LOG_ANY, { maxDistance: 64, count: 8, filter: b => !move.inZone(b.position, 2) && !move.insideHut(b.position) && !res.has(b.name.replace('_log', '')) })[0]
  return t ? t.name.replace('_log', '') : craft.preferredWood(bot, 1)
}

// Smelt `n` of `input` in the background: into the pack from the chest, fuel the coal/charcoal/spare wood
// covers (never a walk to the trees from here - a fuel shortfall is gathered like any raw), loaded across the
// home furnaces and collected on a later pass (waiting at the furnace cost minutes a batch).
async function loadSmelt (input, n, stop = null) {
  if (input === 'cactus') { n = Math.min(n, cactusfarm.spare(bot)); if (n <= 0) return 0 }
  const room = Math.max(0, inv.freeSlots(bot) - 3) * 64
  if (inv.count(bot, input) < n) await base.withdraw(bot, input, Math.min(n - inv.count(bot, input), room)).catch(() => 0)
  const k = Math.min(n, inv.count(bot, input))
  if (k <= 0) return 0
  if (!await smelt.pickFuel(bot, k, { noGather: true })) { log('dir', `no fuel on hand for ${k} ${input} - it waits in the chest`); return 0 }
  return smelt.loadFurnaces(bot, input, k, { shouldStop: stop })
}

// At home between building and gathering: the furnaces emptied, refuelled and fed from the chest, and the
// crafts made. The SMELT QUEUE is the whole build's (clay->brick, cobble->stone->smooth stone, stone bricks->
// cracked, sand->glass: what the chest holds goes in, the window's first); the CRAFTS are the window's only,
// with the whole recipe yield - never all the bricks turned into stairs.
async function processAtHome (stop = dayStop) {
  const home = mem.get().home
  const st = build.cachedStatus(bot)
  if (!st) return
  phase('home: furnaces collect+refuel')
  await smelt.collectFurnaces(bot, { shouldStop: stop })
  if (stop()) return
  await smelt.refuelFurnaces(bot, { shouldStop: stop })
  if (stop()) return
  phase('home: planning')
  const winNeeds = windowNeeds()
  const win = mats.planFor(bot, winNeeds)
  let tot = mats.planFor(bot, st.need)
  demandTrees = treesFor(tot)
  // (kept in memory: the orchard's demand and the whole build's log shortfall by species. Held only in this module, a restart
  //  zeroed it until the next castle round's home jobs - the planting rung ran in between "0 squares and 0 singles wanted"
  //  with the castle ~700 spruce logs short, 2026-10-07 08:07)
  mem.set('orchardPlan', { demand: demandTrees, short: Object.fromEntries(Object.entries(tot.raw).filter(([r, n]) => n > 0 && /^(log|[a-z_]+_log)$/.test(r))), cane: tot.raw.sugar_cane || 0, cactus: tot.raw.cactus > 0 || cactusfarm.sums(bot).have > 0 ? (tot.raw.cactus || 0) + Math.min(cactusfarm.sums(bot).have, tot.smelts.filter(s => s.input === 'cactus').reduce((a, s) => a + s.n, 0)) : 0, leather: tot.raw.leather || 0, honey: tot.raw.honeycomb || 0, string: tot.raw.string || 0, stringCells: ((mats.openedBy(bot, st.need, tot.raw, r => r === 'string') || {}).string || {}).cells || 0, iron: tot.raw.raw_iron || 0, deep: Object.keys(tot.raw).filter(r => tot.raw[r] > 0 && ((craft.GATHER[r] || {}).tier || 0) >= 3).length, ...Object.fromEntries(DEEP_ORES.map(r => [r, tot.raw[r] || 0])), deepCells: Object.fromEntries(Object.entries(mats.openedBy(bot, st.need, tot.raw, r => DEEP_ORES.includes(r))).map(([r, h]) => [r, h.cells])) })
  if (tot.raw.string > 0) await mining.lookForWebs(bot)
  demandWool = tot.raw.white_wool || 0 // (the sheep's white: every coloured wool is dyed from it - materials PREFER)
  if (tot.unknown.length) log('dir', `no route known for ${tot.unknown.join(', ')} - gathering them as they are`)
  // furnaces for the volume, counted around HOME (counted around the bot at the site it found too few and
  // built six more)
  phase('home: furnace building')
  if (stop()) return
  if (tot.smeltTotal > 0) {
    const furns = smelt.homeFurnaces(bot)
    const want = furnaceTarget(tot)
    if (furns.length < want) log('dir', `${furns.length} furnaces for ${tot.smeltTotal} smelts - building up to ${want}`)
    // (the cobble for all of them in one trip to the chest: 8 at a time was a walk in through the door per furnace)
    const need = 8 * Math.max(0, want - furns.length)
    if (need && inv.count(bot, 'cobblestone') < need) await base.withdraw(bot, 'cobblestone', need - inv.count(bot, 'cobblestone')).catch(() => 0)
    for (let i = furns.length; i < want && inv.count(bot, 'cobblestone') >= 8; i++) {
      if (stop() || !await smelt.placeFurnace(bot)) break
    }
  }
  // fuel for the queue: charcoal from logs beyond the ones the next layers build with (one log smelts eight;
  // the brick line stalled on fuel with cobble waiting in the chest)
  phase('home: charcoal')
  if (stop()) return
  if (tot.raw.fuel > 0 && stock('coal') + stock('charcoal') < 32) {
    const spareLogs = Math.floor(smelt.woodSurplus(bot) / 4)
    // (never the build's own species: the most-stocked log was the orchard's spruce, and 31 of it went into the furnaces)
    const logName = Object.keys(Object.assign({}, inv.counts(bot), base.bankCounts())).filter(n => mats.LOG_ANY.test(n) && stock(n) > 0 && !mats.isReservedWood(bot, n)).sort((a, b) => stock(b) - stock(a))[0]
    if (logName && spareLogs >= 4) {
      const n = Math.min(32, spareLogs, stock(logName))
      if (inv.count(bot, logName) < n) await base.withdraw(bot, logName, n - inv.count(bot, logName))
      const loaded = await smelt.loadFurnaces(bot, logName, Math.min(n, inv.count(bot, logName)), { shouldStop: stop })
      if (loaded) log('dir', `burning ${loaded} ${logName} into charcoal for the smelting`)
    }
  }
  // the crafts that feed a furnace (stone -> stone bricks, to crack) are the queue's, the whole build's
  // the queue: what the BAND waits on first (its chain - smooth stone waits on stone waits on cobble), then the window's;
  // an input the window also places itself (cobblestone) goes in only beyond the window's own share - except for the band's
  // own chain. Before the feed crafts: they turned the stone the band's smooth_stone needed into stone bricks, and the
  // smooth stone got 1-2 a visit for an hour, 2026-10-03 (audit)
  phase('home: smelt queue')
  const winOut = new Set(win.smelts.map(s => s.output))
  const waitOn = mem.get().buildWaiting
  const bandChain = new Set(); if (waitOn) { try { for (const sm of mats.planFor(bot, { [waitOn]: 1 }).smelts) { bandChain.add(sm.output); bandChain.add(sm.input) } } catch {} bandChain.add(waitOn) }
  const rank = sm => (bandChain.has(sm.output) ? 2 : 0) + (winOut.has(sm.output) ? 1 : 0)
  for (const s of tot.smelts.slice().sort((a, b) => rank(b) - rank(a))) {
    if (stop()) break
    // (and a scaffold's worth of cobblestone kept back: the furnaces took the last of it for stone, and the build step went
    //  straight to the mine for 31 to stand on - a mine trip a round, 2026-09-28)
    // (one number with the builder's: what the other filler held or banked does not already cover)
    // (and only the OTHER filler the build does not place itself: the castle's andesite, tuff and coarse dirt counted as the
    //  scaffold's, every cobblestone went to stone, and the towers took the castle's own andesite a block at a time - "took 1
    //  andesite" on a 42b walk mid-step, 2026-10-06)
    const keepBack = s.input === 'cobblestone' ? Math.max(0, build.SCAFFOLD_WANT - Object.keys(Object.assign({}, inv.counts(bot), base.bankCounts())).filter(n0 => n0 !== 'cobblestone' && build.FILLER_ITEMS.test(n0)).reduce((t, n0) => t + Math.max(0, stock(n0) - (st.need[n0] || 0)), 0)) : 0
    const n = Math.min(s.n, stock(s.input) - (s.output === waitOn ? 0 : (win.top[s.input] || 0)) - keepBack, 64 * Math.max(1, smelt.homeFurnaces(bot).length))
    if (n < 1) continue
    const k = await loadSmelt(s.input, n, stop)
    // (THE FARM'S SUM GOES WITH THE LOAD: the plan's cactus counts what was to hand, and the furnace has it now. Left as it was, 59 gone to the furnaces were still "short" and the 18 over were planted again, 2026-12-24 13:33)
    if (k && s.input === 'cactus') mem.update(m => { if (m.orchardPlan && m.orchardPlan.cactus > 0) m.orchardPlan.cactus = Math.max(0, m.orchardPlan.cactus - k) })
    if (k) log('dir', `smelting ${k} ${s.input} -> ${s.output} (${s.n} more ${s.output} wanted for the ${st.name})`)
  }
  // the crafts that feed a furnace (stone -> stone bricks, to crack) are the queue's, the whole build's - after it
  phase('home: feed crafts')
  const feed = tot.crafts.filter(c => mats.SMELT_INPUTS.has(c.item))
  if (feed.length) { await mats.makeCrafts(bot, feed, { keep: withGearKeep(win.top), shouldStop: stop }); tot = mats.planFor(bot, st.need) }
  // the window's crafts, ingredients first (planks before stairs, bricks before brick stairs)
  phase('home: window crafts')
  for (const s of mats.spareWood(tot, stock)) {
    if (stop()) break
    if (inv.count(bot, s.name) < s.n) await base.withdraw(bot, s.name, s.n - inv.count(bot, s.name)).catch(() => 0)
    const had = inv.count(bot, s.planks)
    await craft.plankUp(bot, s.name, s.n)
    log('dir', `${s.n} ${s.name} no cell wants -> ${inv.count(bot, s.planks) - had} ${s.planks} (its logs are short)`)
  }
  const win2 = mats.planFor(bot, winNeeds)
  if (win2.crafts.length) {
    const made = await mats.makeCrafts(bot, win2.crafts, { keep: withGearKeep(win2.top), shouldStop: stop })
    if (made) log('dir', `${made} crafts for the next layers (planned ${win2.crafts.map(c => c.crafts + 'x ' + c.item).join(', ')})`)
  }
  // (then what the step goes on to above them, out of what those left; audit)
  if (stop()) return
  const win3 = mats.planFor(bot, windowNeeds(true))
  if (win3.crafts.length) {
    const made = await mats.makeCrafts(bot, win3.crafts, { keep: withGearKeep(win3.top), shouldStop: stop })
    if (made) log('dir', `${made} crafts for the layers above them (planned ${win3.crafts.map(c => c.crafts + 'x ' + c.item).join(', ')})`)
  }
}

// WHERE A CASTLE ROUND'S TIME GOES, by phase (one line a round): 248s of castle in a day placed one block, and nothing said
// whether it went to the home jobs, the withdraws, the site clearing or the step's walks (2026-09-28)
let roundPh = null
function phase (name) { if (!roundPh) return; const now = Date.now(); roundPh.acc[roundPh.cur] = (roundPh.acc[roundPh.cur] || 0) + now - roundPh.at; roundPh.cur = name; roundPh.at = now }
async function castleWork () {
  roundPh = { acc: {}, cur: 'start', at: Date.now(), t0: Date.now() }
  const d0 = (build.cachedStatus(bot) || {}).done
  try { return await castleWorkInner() } finally {
    phase('end')
    const tot = Date.now() - roundPh.t0; const d1 = (build.cachedStatus(bot) || {}).done
    if (tot > 5000) log('dir', `castle round: ${Math.round(tot / 1000)}s, placed ${roundPh.placed != null ? roundPh.placed : d1 != null && d0 != null ? d1 - d0 : '?'} - ${Object.entries(roundPh.acc).filter(([, v]) => v >= 500).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + Math.round(v / 1000) + 's').join(', ')}`)
    if (tot > 5000 && !roundPh.trip && roundPh.placed != null) noteRound((build.cachedStatus(bot) || {}).name, tot / 1000, roundPh.placed) // (a round with a building step in it)
    roundPh = null
  }
}
async function castleWorkInner () {
  // (a round here while a trip is booked - its first leg failed, it cools - takes blocks out: packed again as it leaves; audit 127)
  { const e = expedition(); if (e && e.left) { e.left = false; mem.set('expedition', e) } }
  const j = build.getJob()
  const st = build.cachedStatus(bot)
  // every block stands: the finishing round (scaffold down, holes filled). No latch - build.needsWork asks the
  // world again next time; nothing changed = a failure, so the chooser backs off (leftovers rest till tomorrow)
  if (st.done >= st.total) return build.finish(bot, { shouldStop: dayStop })
  const home = mem.get().home
  if (world.dist2(bot.entity.position, j.origin) > 64) {
    const r = await move.travel(bot, home || j.origin, { range: 4, shouldStop: homewardStop, label: 'to site' })
    if (!r.ok) return false
  }
  // HOME JOBS FIRST, while at home: the furnaces, the crafts, the window's blocks out of the chest, scaffold - then one
  // walk to the site. Clearing the site first sent the bot there for one leaf, home again for the furnaces and chests,
  // and back: two 60-block crossings and three minutes of every ten-minute day before a block went in (2026-09-26).
  phase('home jobs')
  await processAtHome()
  phase('scaffold+withdraw')
  // the scaffold first, then the window's blocks while two slots stay free: the other way round the window filled every
  // slot, the filler's withdraw failed "inventory full", and the cells over a drop at the site went unplaced for want
  // of a block to stand on (2026-09-27) - and each withdraw into a full pack was still a walk to a chest
  await build.ensureScaffold(bot, build.SCAFFOLD_WANT, { shouldStop: dayStop })
  { const lowY = {}; const rdy = {}; const prs = []; await withdrawWindow(build.nextNeeds(bot, WINDOW_LAYERS, lowY, rdy, prs, { work: true }), lowY, rdy, prs) } // (one pass: the needs, each one's lowest layer, and what can go in now)
  // what does the next stretch of building need?
  const lowest = j.cells.filter(c => build.cellDone(bot, c) !== true)
  const minY = Math.min(...lowest.map(c => c.y))
  // site prep for the band being built only (next 3 layers + headroom): the rest of the footprint
  // is cleared as the walls rise, from the walls - never a whole day on a canopy 12 blocks up.
  // Leaves don't block building unless they sit in a cell; walking cuts through them.
  phase('site clearing')
  const bandTop = minY + 4
  const obs = build.unskippedObstructions(bot, { maxY: bandTop, floatingLogs: true }).filter(b => !world.LEAF_RE.test(b.name) || j.index.has(build.key(b.position))).length
  if (obs > 0) {
    await build.ensureScaffold(bot, build.SCAFFOLD_WANT, { shouldStop: dayStop })
    const n = await build.clearSite(bot, { shouldStop: dayStop, maxBlocks: 200, maxY: bandTop })
    // (cleared: on to the building in the same round - ending it here sent the next round home for its home jobs)
    // nothing clearable right now: get on with materials meanwhile
  }
  // the build's own blocks laid where no cell wants them (the planner's stepping stones): taken back up
  phase('strays')
  {
    // (a stray that would not come up twice rests the day: one dark_oak_slab was tried and failed every round for an hour -
    //  eight rounds, ~30s each - and taken at the ninth, 2026-09-30; the day's rest as the tidy's and the misses' go)
    const today = day.dayNo(bot); const sk = p => p.x + ',' + p.y + ',' + p.z
    // (and the rest GROWS: its count kept across days - two misses rest a day, then 2, 4, up to 8: one stone brick no walk got
    //  to "would not come up: no way within reach (timeout)" every round, 20-30s of each, 2026-10-06)
    // (`site`: a miss of the builder's own walk. One without it is the old look-at walk's, 51 of them on a stray with 17 clear stands round it - no verdict to rest on for
    //  eight days; audit)
    const strays = (await build.strayBuildBlocks(bot)).filter(p => { const m = strayMiss.get(sk(p)); return !m || !m.site || m.n < 2 || today - m.day >= Math.min(8, Math.pow(2, m.n - 2)) })
    if (strays.length) {
      let n = 0
      // (THE WALK SEARCH FIRST, as the clearing's: a stray with no stand the search reaches within a player's reach is a miss
      //  with no walk - the dig's own look-at walk ran its 20s out at two spruce planks in the castle every round, 127s of the
      //  evening's rounds, 2026-10-06. And the builder's walk to it, never the dig's own: build.takeStray)
      for (const s of strays.slice(0, 30)) { if (dayStop()) break; const r = await build.takeStray(bot, s, dayStop); if (r.ok) { n++; strayMiss.delete(sk(s)) } else { log('dir', `stray ${s.name || 'block'} at ${sk(s)} would not come up: ${r.why}`); if (r.miss) { const m = strayMiss.get(sk(s)); strayMiss.set(sk(s), { n: (m && m.site ? m.n : 0) + 1, day: today, site: true }) } else break } } // (no miss: a stop, no way onto the site, no answer of the search - the next stray's walk is the same one)
      await act.collectDrops(bot, { radius: 8, maxMs: 5000 })
      log('dir', `took up ${n} of ${strays.length} build blocks standing where no cell wants them (${strays.slice(0, 6).map(s => s.name + '@' + s.x + ',' + s.y + ',' + s.z).join(' ')})`)
      if (n) return true
    }
  }
  // THE BOTTLENECK FIRST: the last step found the lowest layers waiting on a material (glass: its sand) - fetch it now,
  // while the day is young, before another step on the scattered cells the wait leaves. Built first, the sand trip was
  // judged at the day's end, never fit the daylight left, and 2 fuel was fetched instead - every day, 50 glass cells
  // holding the whole cathedral (2026-09-26).
  // (kept in memory: a module variable was wiped by every reload, and the morning's first round started blank)
  phase('bottleneck trip')
  // (not when what the band waits on is in stock: 26 campfires sat in the chest while the round went off for 118 logs "first",
  //  and the step that would have placed them never ran, 2026-10-02 analysis - the step withdraws it)
  if (mem.get().buildWaiting && inv.count(bot, mem.get().buildWaiting) + base.bankCount(mem.get().buildWaiting) > 0) { log('dir', `the build waits on ${mem.get().buildWaiting} - in stock, the step takes it`); mem.set('buildWaiting', null) }
  if (mem.get().buildWaiting) {
    // (cleared only when a trip goes for it: cleared here with nothing short - the planks' logs in stock - the withdraw just
    //  below never saw what the band waited on, filled the pack with trapdoors and signs, and the band waited on
    //  dark_oak_planks with them in the chest, 2026-09-30)
    const want = mem.get().buildWaiting
    const win0 = mats.planFor(bot, windowNeeds())
    const chain0 = Object.keys(mats.getPlanner(bot).plan({ [want]: 1 }).raw)
    // (fuel first when the furnaces have none: the chain's other raw is often in the chest already, waiting on it - 92 clay
    //  balls sat there while every morning went to more clay, and the fuel trip came at dusk, too late for a coal seam,
    //  2026-09-28)
    // (the test is the bottleneck itself - the planner's own: the window's smelts, stone from its cobble and bricks from
    //  its clay among them, less the coal and charcoal held and in the furnaces. One number, not a hand count; audit)
    const noFuel = (win0.raw.fuel || 0) > 0
    const raw0 = (noFuel && chain0.includes('fuel') ? 'fuel' : null) || chain0.find(r => r !== 'fuel' && win0.raw[r] > 0) || chain0.find(r => win0.raw[r] > 0)
    const fits = r => r !== 'clay_ball' && r !== 'sand' ? tripFitsDay(r) && !(forage.pastDaySearch(r) && !forage.gardenOpen(bot, r)) /* (the round's own rule, below: booked as the expedition instead; audit 348) */ : (r === 'sand' ? !clay.exhausted('sand') && clay.tripFits(bot, 'sand') : !clay.exhausted() && clay.tripFits(bot))
    if (raw0 && fits(raw0)) {
      log('dir', `the build waits on ${want} - ${win0.raw[raw0]} ${raw0} first, while the day is young`)
      // (a packful - see the round's gather below: the whole build's shortfall, from the cached castle status)
      let whole = 0; try { const cs = build.cachedStatus(bot); whole = cs ? (mats.planFor(bot, cs.need).raw[raw0] || 0) : 0 } catch {}
      mem.set('buildWaiting', null)
      const out0 = !!expedition()
      const ok0 = await gatherFor(raw0, Math.max(win0.raw[raw0], Math.min(whole, tripRoom())))
      if (expedition() && !out0) return true // (set out: the round is over, nothing more taken out for the build)
      if (ok0) await tripHome()
      if (inv.freeSlots(bot) < 8 || ok0) await base.depositHaul(bot, { shouldStop: dayStop })
      if (ok0) return true
    } else if (raw0 && (!mem.get().farTrip || mem.get().farTrip.longLead) && !expedition() && forage.growsFar(raw0)) { // (the band's wait outranks a plan-ahead booking; audit 69(b))
      // (A PLANT'S LAND FIRST THING TOMORROW: searched out round home, a plant's country (forage.landLead) is a day's walk
      //  there and back - it fits the day only from its first minute or so, and the morning's harvest and farm took that:
      //  the meadow 600b off for the allium that holds the castle's way to 394 cells was never once in reach of a round,
      //  2026-11-15 10:54. Booked as the far trip, it goes before the day's chores, as the far log trips do)
      // (into country not seen for the band's own wait: as many as the searches round home, past them only when it pays - each is days without a block; audit)
      const L0 = forage.landOrLead(bot, raw0); const L = L0 && L0.lead && forage.farTrips(raw0) >= forage.SEARCH_TRIPS && !leadPays(raw0, L0, (mats.planFor(bot, (build.cachedStatus(bot) || {}).need || {}) || {}).raw || {}) ? null : L0
      if (L) { mem.set('farTrip', { raw: raw0, land: L, kind: 'land', n: win0.raw[raw0], day: day.dayNo(bot) }); log('dir', `the build waits on ${want} - ${raw0} ${L.lead ? 'grows in no land seen yet, the way to look is by' : 'grows in'} the ${L.biome} ${Math.round(L.d)}b off: ${L.overnight ? 'past a day\'s walk there and back - an expedition, setting out while the day lasts' : 'too far for what is left of today - first thing tomorrow'}`) }
    }
  }
  // LONG-LEAD SUPPLY, PLANNED AHEAD: a plant of the whole build searched out round home grows only in its own land, a dawn's
  // walk off - fetched before its cells are the band's, as a builder reading the materials list sends for the rare things
  // first. Booked only when the band's own wait booked nothing (the booking above wins), once a day: the dawn slot, the
  // nearest land first (the band's own allium was found missing only when it held the castle's way, 2026-11-15)
  if (!mem.get().farTrip && !expedition() && mem.get().longLeadDay !== day.dayNo(bot)) {
    mem.set('longLeadDay', day.dayNo(bot))
    let short = {}; const t0 = Date.now(); let kinds = 0; try { const cs = build.cachedStatus(bot); kinds = cs ? Object.keys(cs.need || {}).length : 0; short = cs ? (mats.planFor(bot, cs.need).raw || {}) : {} } catch {}
    log('dir', `long-lead plan: ${Date.now() - t0}ms (${kinds} kinds)`) // (timed once a day: over ~150ms it is a lag line - read only the plants then; audit 69(a))
    const far = Object.entries(short).filter(([r, v]) => v > 0 && forage.growsFar(r)).map(([r, v]) => ({ r, v, L: forage.landOrLead(bot, r) })).filter(o => o.L && (!o.L.overnight || (o.per = leadPays(o.r, o.L, short)))).sort((a, b) => !!a.L.lead - !!b.L.lead || (a.per || 0) - (b.per || 0) || a.L.d - b.L.d || b.v - a.v)
    if (far.length) { const o = far[0]; mem.set('farTrip', { raw: o.r, land: o.L, kind: 'land', n: o.v, day: day.dayNo(bot), longLead: true, dry: buildDry(st.name) }); log('dir', `long-lead: ${o.v} ${o.r} for the whole build ${o.L.lead ? 'grow in no land seen yet - the way to look is by' : 'grow in'} the ${o.L.biome} ${Math.round(o.L.d)}b off - ${o.L.overnight ? 'an expedition, setting out as soon as it is packed and the day allows' : 'first thing tomorrow'}, before its cells hold the band${far.length > 1 ? ` (next: ${far.slice(1, 4).map(q => q.r).join(', ')})` : ''}`)
      // (AN EXPEDITION, AND NOTHING LEFT TO PLACE: the round ends here and the next choice packs it. The round went on to a look for tulips instead, two minutes and more of the day it was to
      //  set out in, 2026-12-23 23:19. Once: a trip on the books is not booked again, and one that cannot go leaves the next round to its errands)
      if (o.L.overnight && buildDry(st.name) && world.ticksUntilNight(bot) > 2400) return true
    }
  }
  // the same window the builder works in (it builds past a missing material, so the bricks for those layers
  // must come out of the chest too - with glass short, nothing was withdrawn and nothing built)
  phase('window')
  const nextLow = {}; const nextRdy = {}; const nextPairs = []; const next = build.nextNeeds(bot, WINDOW_LAYERS, nextLow, nextRdy, nextPairs, { work: true })
  const near = windowNeeds() // (the next layers alone: what is short, for the mine and the trips)
  // withdraw what we have for it (anything that stands in: birch stairs for jungle stairs)
  await build.ensureScaffold(bot, build.SCAFFOLD_WANT, { shouldStop: dayStop })
  await withdrawWindow(next, nextLow, nextRdy, nextPairs)
  let carrying = 0
  for (const name of Object.keys(next)) carrying += countOf(name)
  let blockedOn = null
  let stepPlaced = 0
  let bandStock = null // (the band's anchor's item, in stock, when the castle's way holds on another: below)
  let detachedOn = null // (the step's missing item that holds no band - none in stock, its holes kept open: the steer below)
  // (starved of stone: straight to the mine, not a build step over the few cells in hand - eight minutes placed one
  //  block 58 away while the next layers were 1900 cobblestone short, and the mine got the last three, 2026-09-27)
  const winShort = mats.planFor(bot, near).raw.cobblestone || 0
  // (only when there is little to place: with 256 stone bricks, 192 planks and the stairs in hand for the spawn hub, two
  //  whole days went to coal and cobble for the layers after them, 0 placed - 523s and 412s rounds, 2026-10-03. What is in
  //  hand goes in first; the step's own wait then steers the gathering)
  // (none in the chests either that could go in now: a withdraw cut short carries nothing too; audit)
  if (!carrying && !dayStop() && !Object.keys(next).some(n => nextRdy[n] >= 1 && base.bankCount(n) > 0) && !buildCooking() && setDry(st.name, true) && world.ticksUntilNight(bot) > 2400) return true
  if (winShort > 512 && countOf('cobblestone') < 64 && carrying < 64) { log('dir', `${winShort} cobblestone short with ${countOf('cobblestone')} in hand and ${carrying} blocks for the next layers - mining first`); carrying = 0 }
  let slow = carrying > 0 ? slowSinceLast(st.name) : null // (the trip worth more than the step's pace: slowerThanATrip)
  if (carrying > 0 && !slow) {
    // (a pickaxe with a job's work left in it: a table may not stand in the castle, so one worn out in there is not replaced
    //  till the step is over - three minutes of andesite dug bare-handed, 7.5s each and nothing dropped, 2026-12-22 21:23)
    await craft.keepTool(bot, 'pickaxe', { minUses: inv.jobUsesOf('pickaxe'), shouldStop: dayStop }).catch(() => false)
    phase('build step')
    const r = await build.buildStep(bot, { shouldStop: dayStop, leave: () => !!(slow || (slow = slowerThanATrip())), maxMs: 8 * 60000 })
    { const s = build.closingPace(); mem.set('buildPace', s && !slow ? { s: Math.round(s * 10) / 10, job: st.name } : null) }
    if (slow) log('dir', `the step is down to a block every ${slow.pace.toFixed(1)}s - a trip for ${slow.units} ${slow.raw} (~${slow.secs}s) opens ${slow.cells} cells, ${slow.per.toFixed(1)}s each with the placing: that first`)
    phase('after step')
    if (roundPh) roundPh.placed = (roundPh.placed || 0) + (r.placed || 0) // (the step's own count: the cached status lags)
    log('dir', `build step: placed ${r.placed}${r.blockedOn ? (r.blockedHolds ? ', waiting on ' + r.blockedOn : `, ${r.blockedOn} missing (detached - holding nothing)`) : ''}`) // (a wait nobody is in is not named as one: "waiting on oak_trapdoor" for two hours held nothing, 2026-09-29; audit)
    blockedOn = r.blockedHolds ? r.blockedOn : null // (what the round steers by: only what holds the band)
    bandStock = r.inStock || null
    detachedOn = !r.blockedHolds && r.blockedOn && !build.infillItem(r.blockedOn) ? r.blockedOn : null
    // (infill - glass, bars, lanterns - waited on while the structure still rises is no morning's errand: the sand
    //  for 50 windows took every morning's best hours while 30k blocks of wall could go up; it comes last)
    // (and only an item that holds the band: one with none in stock is named when nothing else is missing, and its trip
    //  first thing in the day - 31 fuel for one coal block - was the day's building time, 2026-09-28)
    mem.set('buildWaiting', r.blockedOn && r.blockedHolds && !build.infillItem(r.blockedOn) ? r.blockedOn : null)
    stepPlaced = r.placed || 0
    if (stepPlaced) setDry(st.name, false)
    // (NOT WHILE THE BAND WAITS ON ONE THING: that has its own trip, booked by its own rule, and opens the rest - four of the five such steps on record waited on a water bucket or
    //  an allium, 935 cells still to go; audit. Just run dry with the day still long: home, and the trip of days is asked about before one more small errand)
    else if (r.dry && !r.blockedHolds && !dayStop() && !buildCooking() && setDry(st.name, true) && world.ticksUntilNight(bot) > 2400) return true
    if (r.placed > 0 && !blockedOn && !slow) return true
    // every cell still missing has failed, with the blocks in hand: our own scaffold may be what is in the way. Two
    // wall torches in a room whose floor was full of scaffold (a 1-high gap left under the ceiling, nowhere to stand)
    // waited on a teardown that waited on them - 718/720 for good (2026-09-24). Take the scaffold down now.
    if (r.stalled && build.scaffoldList(bot).length) {
      log('dir', `the last ${st.total - st.done} blocks all failed - taking the scaffold down, it may be in their way`)
      const n = await build.removeScaffold(bot, { shouldStop: dayStop })
      return n > 0
    }
  }
  // gather ONE raw material. The window's own shortfall first (the one the builder is blocked on at its head);
  // a supplied window - or one only waiting on the furnaces - spends the daylight on the long pole of the whole
  // build (clay, for a brick build: its trips start as soon as nothing nearer blocks the builder)
  const win = mats.planFor(bot, near)
  const tot = mats.planFor(bot, build.cachedStatus(bot).need)
  // (infill - glass - named as the wait never steers the gathering while the structure's own blocks are short: with no
  //  cobblestone left at all the builder "waited on glass" and every trip went looking for sand, 2026-09-27)
  const steer = blockedOn && build.infillItem(blockedOn) && Object.keys(mats.planFor(bot, windowNeeds()).raw).some(r => r === 'cobblestone') ? null : blockedOn
  const chain = steer ? Object.keys(mats.getPlanner(bot).plan({ [steer]: 1 }).raw) : []
  let blockedRaw = chain.find(r => r !== 'fuel' && win.raw[r] > 0) || chain.find(r => win.raw[r] > 0) || null
  // (THE BUILDER WAITS ON IT AND ITS RAW IS SHORT - in the whole build, if not on the next layers' paper: that raw is the
  //  window's too. The builder waited on coarse dirt all evening, its dirt 34 short in the whole build and 'covered' in the
  //  window, and the look-ahead never got to dirt - the cheapest raw sorts last, 2026-10-07)
  if (!blockedRaw && steer && !(base.bankCount(steer) > 0)) { const r0 = chain.find(r => r !== 'fuel' && (tot.raw[r] || 0) > 0); if (r0) { blockedRaw = r0; win.raw[r0] = Math.max(win.raw[r0] || 0, Math.min(tot.raw[r0], 64)) } }
  // (and the step's DETACHED item - missing, holding no band, its cells kept open as waiting holes: the same rule. The coarse
  //  dirt's cells waited 'detached - holding nothing' round after round and the round never steered at all: only a band's wait
  //  did, 2026-10-07 20:28-20:38. Its raw short in the whole build is the window's - after the band's own, never instead)
  if (!blockedRaw && detachedOn && detachedOn !== steer) {
    let chainD = []; try { chainD = Object.keys(mats.getPlanner(bot).plan({ [detachedOn]: 1 }).raw) } catch {}
    const r0 = chainD.find(r => r !== 'fuel' && (win.raw[r] || 0) > 0) || chainD.find(r => r !== 'fuel' && (tot.raw[r] || 0) > 0)
    // (RANKED WITH THE REST, not put before them: it holds nothing, and the first one missing named the trip - green carpet, so cactus, no land of it ever seen: a morning
    //  on foot round home for it with 13 redstone under 42 cells and the iron pickaxe just made, 2026-12-24 05:31)
    if (r0) { win.raw[r0] = Math.max(win.raw[r0] || 0, Math.min(tot.raw[r0] || 0, 64)); log('dir', `the step's missing ${detachedOn} (none in stock, its cells kept open) is made of ${chainD.join(', ')} - ${r0} short ${tot.raw[r0] || win.raw[r0]} in the whole build: the window's raw`) }
  }
  // (the builder waits on an item whose raw the next layers' shortfall does not hold: said, with both sides - the band
  //  waited on oak_trapdoor for two hours while the rounds gathered leather and wool, 2026-09-29)
  if (steer && !blockedRaw && steerSaid !== steer) { steerSaid = steer; log('dir', `the builder waits on ${steer} (made from ${chain.join(', ') || 'nothing raw'}; ${base.bankCount(steer)} in the chests) - none of it is short, so no trip for it; the next layers are short of: ${Object.keys(win.raw).map(r => win.raw[r] + ' ' + r).join(', ') || 'nothing'}`) } // (said as it is: "its raw ... but the shortfall has none" read as a contradiction - the recipe's raw, covered by stock)
  // (the item the band waits on lies in the chests: out with it and back to the build - not a trip for the next thing on
  //  the list. 63 dirt banked while the round went for gravel, 208s, into someone else's place, 2026-10-03)
  if (steer && !blockedRaw && !slow && base.bankCount(steer) > 0) {
    { const yl = it => nextLow[it] != null ? nextLow[it] : Infinity; await roomForBand(countOf(steer) === 0 ? [steer] : [], [steer], next, yl, 2) } // (a slot for it first: roomForBand) (its put-back set: nothing withdraws after it here)
    const n = Math.min(base.bankCount(steer), Math.max(16, (next[steer] || 0) - inv.count(bot, steer)))
    const got = await base.withdraw(bot, steer, n).catch(() => 0)
    log('dir', `the builder waits on ${steer} - ${got} taken out of the chests, back to the build`)
    if (got > 0) return true
  }
  // (NOR A TRIP WHILE THE CHESTS CAN MAKE ONE: the next round's home jobs make what the stock affords. The band waited on a bookshelf,
  //  the layers' books two leather short, and the round went for leather - with the four leather, two books and the planks of two
  //  shelves in the chests; the evening's crafts made them four minutes later, 2026-12-23 07:18. Only after a step that placed: a craft
  //  that does not come off is no round after round; audit)
  if (steer && !slow && stepPlaced > 0 && countOf(steer) === 0 && !(base.bankCount(steer) > 0)) {
    const one = mats.planFor(bot, { [steer]: 1 })
    if (!Object.keys(one.raw).length && !one.smelts.length && !one.unknown.length) { log('dir', `the builder waits on ${steer} - the stock makes one: home to craft it, no trip`); return true }
  }
  // a trip needs a working day ahead of it: close to dusk only what is gathered round home (a walk to the mine
  // face that arrived as dusk fell was a minute and a half for nothing; a clay bank is further still)
  const nearDusk = world.ticksUntilNight(bot) < 2400
  const feasible = r => {
    if (r === 'cactus' && cactusfarm.grows(bot)) return false // (it grows by home: cactusfarm.js)
    if (!mats.hasRoute(r)) return false // (no skill for it yet: its cells wait, never a trip)
    // (A WOOD THE ORCHARD IS GROWING ENOUGH OF waits for it - unless the band is held on it now: a wild spruce trip explored
    //  out to 192 blocks for 10 logs while the orchard's growing squares covered the last 74 of the castle's spruce,
    //  2026-10-07 09:55. Its growing trees at their learnt yields against the whole build's shortfall)
    if (/_log$/.test(r) && r !== 'log' && r !== blockedRaw) {
      const need = (tot.raw[r] || 0) || (win.raw[r] || 0)
      const coming = orchard.expectedLogs(bot, r)
      if (need > 0 && coming >= need) { if (orchardWaitSaid.get(r) !== day.dayNo(bot)) { orchardWaitSaid.set(r, day.dayNo(bot)); log('dir', `${r}: the orchard is growing ~${coming} of the ${need} still short - no wild trip for it while the band is not held on it`) } return false }
    }
    // (LEATHER THE PEN'S HERD IS GROWING, as a wood of the orchard - and on the band's own wait too: a wild cow is one hide, and none
    //  is left round home. Two leather short for a bookshelf, the round looked for cows three minutes, half of it inside the castle,
    //  2026-12-23 07:14. The herd's visits are decide's own)
    if (r === 'leather' && herdGrows()) { if (orchardWaitSaid.get(r) !== day.dayNo(bot)) { orchardWaitSaid.set(r, day.dayNo(bot)); log('dir', `leather: the pen's herd is growing the ${tot.raw[r] || win.raw[r] || 0} still short - no hunt for wild cows`) } return false }
    // (put off for today - gatherFor refuses it at once: picked anyway, the spruce put off for food took the pick every
    //  round and the dark oak 245b off never got one, 2026-10-04)
    { const put = notToday.get(r); if (put && !(day.dayNo(bot) > put.day) && !forage.gardenOpen(bot, r)) return false } // (the hold is the wild's: the garden may still grow it)
    // (STRING WAITS FOR THE NIGHT while webs are known at a level of the mine: the same trip in the hours nothing is built. By day it was walked 170b out and
    //  called home by the evening before the first web, +0 - a game day with two blocks placed, 2026-12-23 11:36-11:44)
    // (only a night that can go for them - webNight's armour and sword; without either it was neither by night nor by day; audit)
    if (r === 'string' && mining.websDue() > 0 && !held('nightMine') && inv.armorPoints(bot) >= 10 && !!inv.bestWeapon(bot)) { if (orchardWaitSaid.get(r) !== day.dayNo(bot)) { orchardWaitSaid.set(r, day.dayNo(bot)); log('dir', `string: ${mining.websDue()} cobwebs known by the mine - the night's work, no trip for it by day`) } return false }
    if (r === 'string' && mining.websNone()) return false // (picked every round and refused in the same second, the rest of the list never got a turn: half a day of tidying, 2026-12-24 06:30)
    // (NONE OF ITS LAND EVER SEEN, and all the country round home has been: no search of a day finds it - the expedition's, by the country not seen yet. Two blue orchids of a swamp
    //  took the first hours of two days looking 160b round home, 2026-12-24)
    if (forage.pastDaySearch(r) && !forage.gardenOpen(bot, r)) return false
    if (r === 'ink_sac' && !clay.squidSpots(bot).length) return false // (none ever seen in reach: noted as they come into view, no search for them)
    if (r === 'clay_ball') return !clay.exhausted() && clay.tripFits(bot)
    if (r === 'sand') return !clay.exhausted('sand') && clay.tripFits(bot, 'sand')
    return tripFitsDay(r)
  }
  // (LEFT FOR A TRIP WORTH MORE THAN THE PACE: that raw - after the band's own wait, when that has a trip now. By feasible, the pick's
  //  own word: a wait put off for today passed the day's fit alone, and the round went back to the same slow step; no trip after
  //  all - not again today for the pace; audit)
  if (slow && !(blockedRaw && feasible(blockedRaw))) { if (feasible(slow.raw)) { blockedRaw = slow.raw; win.raw[slow.raw] = Math.max(win.raw[slow.raw] || 0, slow.units) } else slowTrip.set(slow.raw, day.dayNo(bot)) }
  // (THE WAY'S ITEM HAS NO TRIP NOW, AND THE BAND'S OWN WAITS IN THE CHESTS: out with it and back to the build, as above - not a
  //  walk for the next thing on the list; the way's trip stays booked in buildWaiting; audit 126)
  if (bandStock && base.bankCount(bandStock) > 0 && !(blockedRaw && feasible(blockedRaw))) {
    { const yl = it => nextLow[it] != null ? nextLow[it] : Infinity; await roomForBand(countOf(bandStock) === 0 ? [bandStock] : [], [bandStock], next, yl, 2) }
    const got = await base.withdraw(bot, bandStock, Math.min(base.bankCount(bandStock), Math.max(16, (next[bandStock] || 0) - inv.count(bot, bandStock)))).catch(() => 0)
    log('dir', `the builder waits on ${blockedOn}, no trip for it now - ${got} ${bandStock} the band waits on taken out of the chests, back to the build`)
    if (got > 0) return true
  }
  // an input already in the chest that only lacks fuel (66 clay balls "waiting in the chest" while the bot went
  // for more clay, 2026-09-23): the fire is the bottleneck, not the input
  // (only when what the builder waits on is smelted - or it waits on nothing: blocked on plain cobblestone, "fuel
  //  first" sent every day to cut logs for charcoal while the walls stood still for want of stone, 2026-09-26)
  const fuelBound = !(slow && blockedRaw === slow.raw) && (!blockedOn || /* (left for that raw, not for coal; audit) */ chain.includes('fuel')) && (win.raw.fuel || tot.raw.fuel || 0) > 0 && win.smelts.concat(tot.smelts).some(sm => sm.input && sm.input !== '#log' && mats.stock(bot, sm.input) > 0)
  // (the cost of ONE cell for each item of the next layers not covered by stock, per raw the cheapest: pickRaw's order after
  //  the band's own bottleneck - cheapest cells first, the bookshelves' long chain last; a plan an item, yielded between)
  // (priced by the RECIPE, never the pantry: planned against the stock, a raw the chest half covers - 10 of 47 cobblestone -
  //  priced nothing and sorted LAST, behind the chains with nothing banked; audit. A cell's cost is the job's constant:
  //  memoized an item)
  const perCell = {}; const opened = build.cellsOpened(bot)
  { const pl = mats.getPlanner(bot); if (pl !== cellCostPlanner) { cellCost.clear(); cellCostPlanner = pl } }
  for (const item of Object.keys(next)) {
    let m = cellCost.get(item)
    if (!m) {
      let r = null; try { r = mats.getPlanner(bot).plan({ [item]: 1 }) } catch {}
      const raws = Object.entries((r && r.raw) || {}).filter(([, v]) => v > 0)
      m = { raws: raws.map(([k]) => k), c: raws.reduce((a, [k, v]) => a + v * mats.rawCost(k), 0) }
      cellCost.set(item, m)
    }
    // (by what it opens, not by its own cells alone: build.cellsOpened)
    for (const k of m.raws) perCell[k] = Math.min(perCell[k] != null ? perCell[k] : Infinity, m.c / Math.max(1, opened[item] || 1))
  }
  // (WHAT IS FORAGED AND NOBODY HAS SEEN ANYWHERE comes after everything with a place to go to: its trip reads as a short search round home, so it fits every hour, and dead bushes
  //  and cactus went before what the mine or a known spot has; audit)
  const blind = r => /^(plant|shears|dig)$/.test((forage.spec(r) || {}).kind) && r !== 'compostable' && !tripWay(r).src && !forage.gardenOpen(bot, r)
  // (one that came empty today is asked only when nothing else fits - the look-ahead's raws before it too: pickRaw takes any raw of the window before those; and fuel come empty leaves the band's own wait first; audit 361)
  const pickOf = (fits, first) => mats.pickRaw(fuelBound && !win.raw.fuel ? Object.assign({ fuel: tot.raw.fuel }, win.raw) : win.raw, tot.raw, { blockedRaw: first, feasible: fits, perCell, blind })
  const pickFresh = () => pickOf(r => !emptyToday(r) && feasible(r), fuelBound && !emptyToday('fuel') ? 'fuel' : blockedRaw)
  const pickNow = () => pickFresh() || pickOf(feasible, fuelBound ? 'fuel' : blockedRaw)
  const pick = pickNow()
  if (!pick) {
    if (slow) slowTrip.set(slow.raw, day.dayNo(bot))
    buildFocus = { at: Date.now(), gathering: null, builderWaitsOn: blockedOn || null, waitingOnFurnaces: win.smelts.filter(s => smelt.inFlight(s.output) > 0 || toSmelt(s.input) > 0).map(s => s.n + ' ' + s.output), shortInAll: Object.fromEntries(Object.entries(tot.raw).sort((a, b) => b[1] - a[1]).slice(0, 8)) }
    // (what a furnace HOLDS, or can be given now: 72 green_dye planned from cactus nobody had was "waiting on the furnaces", a round well done, and begun again at once - 40 rounds in 40s, 2026-12-24 08:19)
    const burning = win.smelts.filter(s => smelt.inFlight(s.output) > 0 || toSmelt(s.input) > 0)
    const waiting = burning.length ? `the furnaces (${burning.map(s => s.n + ' ' + s.output).join(', ')})` : 'nothing'
    if (Object.keys(tot.raw).length) log('dir', `nothing to gather now (${Object.keys(tot.raw).map(r => tot.raw[r] + ' ' + r).join(', ')} still short, none fits the hour${clay.exhausted() ? '; no clay in range' : ''}) - waiting on ${waiting}`)
    if (!burning.length) noPickDay = day.dayNo(bot) // (a furnace at work brings the next round's blocks: no room for four minutes of teardown)
    if (!stepPlaced && !burning.length && !Object.keys(tot.raw).length && !dayStop() && standsStill(st.name)) return true
    return nearDusk ? false : !!burning.length
  }
  // (PROBE, evidence only: the band waited on flower_pot - clay_ball 395 short in the window - and the round picked acacia
  //  leaves with no word why, 2026-11-15 07:04. Said once per waited item and pick: which link of the steer let it go)
  if (blockedOn && pick.raw !== (fuelBound ? 'fuel' : blockedRaw)) {
    const k = blockedOn + '>' + pick.raw
    if (steerProbeSaid !== k) { steerProbeSaid = k; let fb = '?'; try { fb = blockedRaw ? String(feasible(blockedRaw)) : '-' } catch {} log('dir', `(probe) the band waits on ${blockedOn} but the pick is ${pick.raw}: steer ${steer || 'none'}${steer && build.infillItem(steer) ? ' (infill)' : ''}, its chain ${chain.join('+') || 'none'}, blockedRaw ${blockedRaw || 'none'} (window ${blockedRaw ? win.raw[blockedRaw] || 0 : '-'}, feasible ${fb}), fuelBound ${fuelBound}${fuelBound ? ` (fuel window ${win.raw.fuel || 0}, whole ${tot.raw.fuel || 0}, feasible ${feasible('fuel')})` : ''}`) }
  }
  log('dir', `${st.name} needs ${pick.short} more ${pick.raw} - ${pick.why}${pick.raw === blockedRaw ? ` (the builder waits on ${blockedOn})` : ''}; still short in all: ${Object.keys(tot.raw).map(r => tot.raw[r] + ' ' + r).join(', ')}`)
  buildFocus = { at: Date.now(), gathering: pick.raw, short: pick.short, why: pick.why, builderWaitsOn: blockedOn || null, shortInAll: Object.fromEntries(Object.entries(tot.raw).sort((a, b) => b[1] - a[1]).slice(0, 8)) }
  // (a PACKFUL, not the next few layers: gathering the window's want, building it, and going back out for the next
  //  window's was most of the castle's time - 26 of 119 minutes placing, the rest fetching in small trips, 2026-09-28.
  //  The whole build's shortfall, up to the room in the pack; the day's stop still ends the trip in time)
  const trip = tripBegun(pick.raw); if (roundPh) roundPh.trip = true; mem.set('buildPace', null); roundsAnew() // (what it brings goes in before the next is judged: slowSinceLast)
  const tripT0 = Date.now()
  const ok = await gatherFor(pick.raw, Math.max(pick.short, Math.min(tot.raw[pick.raw] || 0, tripRoom())))
  // (a trip cut short looked at nothing: gatherFor's own word for it)
  if (ok) cameEmpty.delete(pick.raw); else if (!taskCancelled() && !dayStop() && !forage.tripWasCut(pick.raw, tripT0)) cameEmpty.set(pick.raw, day.dayNo(bot))
  if (slow && !ok) { slowTrip.set(pick.raw, day.dayNo(bot)); slowTrip.set(slow.raw, day.dayNo(bot)) }
  if (ok) { setDry(st.name, false); await tripHome() }
  if (inv.freeSlots(bot) < 8 || ok) await base.depositHaul(bot, { shouldStop: dayStop })
  tripEnded(trip)
  // (a round the dusk cut short is no failure: counted as one, the backoff held the next morning's castle round
  //  minutes - "castle did not succeed (4 in a row)" after a step that placed 24, 2026-09-27)
  // (NOR IS ONE TRIP FOR NOTHING, while another fits the day: the azalea found no place for its tree in the first second of a morning, the castle rested on it, two chores took five minutes of the
  //  day - and the lava 210 off, whose walk fits only the young day, had been missed by seconds, 2026-12-24 12:22. The next round goes for that; each raw comes empty once a day here, so this ends)
  if (!ok && !taskCancelled() && !dayStop()) { const nx = pickFresh(); if (nx && nx.raw !== pick.raw) { log('dir', `no ${pick.raw} from that - ${nx.raw} next, while the day holds it`); return true } }
  return ok || (dayStop() && !taskCancelled())
}

// One trip for one RAW material of the plan (materials.js names them): the batch a trip is worth.
// A trip too far for what is left of today waits for the next dawn: without the mark the director asked again at once,
// the chop answered "too far" at once, and the castle loop spun through it twice a second (2026-09-28)
// (cleared on a phase edge - a night seen, then day - never on a size: a mark set just after dawn, the likeliest one,
//  could never see more daylight left than that and stayed put till a restart - audit 2026-09-28)
// (kept in memory.json - mem.persistedMap: a restart wiped it, and the deepslate trips' count never reached two)
const notToday = mem.persistedMap('notToday') // raw -> { day } (the day it was put off - open again on a later one: day.js)
// (a night slept through passes inside the sleep task, often from dusk before the loop ever sees "night": the clock
//  wrapping back past dawn counts as one too - audit 2026-09-28)
function watchNights () { day.dayNo(bot) } // (THE day is read every tick - day.js - so no edge is missed between its readers)
// AN EXPEDITION: a wood whose country lies beyond any day's round trip (even one started at dawn) is fetched the way a
// player would - out for days, the nights camped (the carried bed, else dug in: the night rules do that wherever we
// are), leads followed from wherever the bot stands, a pack of logs and the saplings for the orchard at home carried
// back. Without it the frontier passed 600b and the castle's 535 spruce logs could never be reached (2026-09-28).
// Only fed, whole and armed; home again on a full pack, a searched-out country, a death, or MAX_NIGHTS out.
const DAWN_TICKS = 12900 // (the most daylight a day holds: ticksUntilNight at sunrise)
const MAX_NIGHTS = 3
const LAST_LEG = 6000 // (half a day's walk: the lead that near on the last dawn is still looked at)
// (three nights and the walk back is days of a working body - and a taiga is thin on animals: a full pack of food out,
//  and home when it runs low rather than a forage trip 900b from the farm - audit 2026-09-28)
const FOOD_OUT = 50; const FOOD_BACK = 10
// THE FOOD A TRIP TAKES: its walk there and back and a day's look round, at what a day and its night on the move burn - the
// trip's own measure once it has one (its pack at the start against now, a night at a time), else BURN_DAY (50 -> 35 in two
// nights out, 2026-11-15). And the walk home's food on top of FOOD_BACK before it turns back: FOOD_BACK alone was the walk
// home from 600b, not from a flower forest 2630b out - home starving, or not at all; audit F81-1
const BURN_DAY = 8
function burnPerDay (e) { if (e && e.food0 != null && e.nights >= 1) { const b = (e.food0 - inv.foodPoints(bot)) / e.nights; if (b > 0) return Math.max(b, BURN_DAY / 2) } return BURN_DAY }
function walkFood (ticks, e = null) { return Math.ceil(ticks / 12000 * burnPerDay(e)) } // (walked by day: 12000 ticks of it a day)
function landWalk (land) { const h = mem.get().home; return land && h && land.x != null ? world.walkTicks(h, { x: land.x, y: h.y, z: land.z }) : 0 }
function foodOut (ft) { const t = landWalk(ft && ft.land); return t ? Math.max(FOOD_OUT, FOOD_BACK + walkFood(2 * t) + BURN_DAY) : FOOD_OUT }
const EXPEDITION_HP = 14 // (out there the walk goes on only this whole: no help, no grave run, the next mob unseen)
// (an axe a stack of logs: 535 of spruce wear out four stone axes - cobblestone in the pack, and the kit's table and the
//  tools rule make the next one out there, never a wooden one of the planks - audit 2026-09-28)
const COBBLE_OUT = 6
// (and armour - 8 points: out for nights on a naked body after the day's deaths is a grave far out; audit)
// (NOT a shield alone: it faces one way - a blast or a bite from any other side lands whole. A shield and no armour set out for the
//  flower_forest 2591b off and died on night 2 - a lit creeper's blast 16 -> 3 into a river, a drowned there - 162 items
//  and the trip gone, 2026-11-16 04:15; the iron trips for the armour were already the next task)
function expeditionGuarded () { return inv.armorPoints(bot) >= 8 }
// EVERYTHING AN EXPEDITION WAITS ON BUT THE FOOD - one test for startExpedition and decide's packing rule: packed for a trip
// that waited on armour, the food was hunted for again every time it was eaten below the line, all day (audit)
function expeditionReadyBarFood () { return bot.health >= 16 && !!inv.bestWeapon(bot) && !!inv.bestTool(bot, 'axe', 1) && expeditionGuarded() }
// THE PACK FOR AN EXPEDITION, one place: at the asking (the food it can carry is part of the test) and again as it leaves home
async function packOut (raw, land) {
  // (NOTHING BUT THE KIT GOES: days out, a death is a grave thousands of blocks off. The trip's pre-deposit runs only on a
  //  64-item haul, and the build window's blocks stay by the routine rule - the third spruce expedition set out with 3 iron
  //  blocks (27 iron), dark oak slabs and planks, gravel, seeds; the second died to a witch with 130 items. Tools, armour,
  //  food, the boat, torches and the scaffold's footing stay - base.keepCount and SCAFFOLD_WANT, 2026-10-04)
  if ((mem.get().chests || []).length) {
    const fill = {}; let need = build.SCAFFOLD_WANT
    for (const [n, c] of Object.entries(inv.counts(bot)).filter(([n]) => build.FILLER_ITEMS.test(n)).sort((a, b) => b[1] - a[1])) { const t = Math.min(c, need); if (t > 0) { fill[n] = t; need -= t } }
    await base.depositAll(bot, { keep: (b, i) => Math.max(base.keepCount(b, i), fill[i.name] || 0, i.name === 'shears' ? 1 : 0) }).catch(() => false) // (the shears packed at the asking stay for the leaving; audit)
  }
  for (const name of inv.GOOD_FOOD) {
    if (inv.foodPoints(bot) >= foodOut({ land })) break
    if (base.bankCount(name) > 0) await base.withdraw(bot, name, Math.min(16, base.bankCount(name))).catch(() => 0)
  }
  if (inv.count(bot, 'cobblestone') < COBBLE_OUT) await base.withdraw(bot, 'cobblestone', COBBLE_OUT - inv.count(bot, 'cobblestone')).catch(() => 0)
  if (land) await forage.packMeals(bot, raw).catch(() => {}) // (a flower's land: the meal for its own grass - forage.landTrip's garden)
  // (shears along when the build is short of what only they take - waysideSpec: from the chests, or of two ingots that are there; never a trip for them)
  try {
    const raws = mats.planFor(bot, (build.cachedStatus(bot) || {}).need || {}).raw || {}
    const asks = Object.keys(raws).some(r => { const s = raws[r] > 0 && forage.spec(r); return !!s && s.kind === 'shears' && !s.leaves && s.drops === r })
    if (asks || raw === 'honeycomb') await forage.ensureShears(bot, { held: true })
    if (raw === 'honeycomb') await craft.ensure(bot, 'campfire', 1).catch(() => false) // (the smoke for the nest: out there its wood and coal are a search of their own)
  } catch (e) { log('dir', 'the shears for the way were not packed: ' + e.message) }
  await campBed().catch(e => log('dir', 'the camp bed threw: ' + e.message))
}
// The night in the bed i carry: laid, slept in, taken along (sleepHere)
async function campNight (before) {
  // (SHELTER FIRST: a hole, its lid, and the bed laid from inside it - shelter's pitNight)
  if (!move.insideHut(world.feetPos(bot))) { const ok = await shelter.bunker(bot, { shouldStop: () => taskCancelled(), camp: true }); if (ok !== null) return ok }
  if (!await shelter.placeBed(bot, world.feetPos(bot))) return false
  const placed = mem.get().bed
  let ok = await shelter.sleepInBed(bot, { shouldStop: () => taskCancelled() })
  // (SLEPT = IT IS DAY: a minute of "monsters nearby" came back as slept, and so did a sleeper hit awake - the bed was taken up and
  //  laid again the whole night in the open, the bunker never asked. The clock's packet is a second behind; audit)
  for (let i = 0; i < 8 && ok && !world.isDay(bot); i++) await move.sleep(250)
  if (ok && !world.isDay(bot)) { ok = false; log('dir', 'no sleep to be had in the bed i carry - taking it up') }
  // (NO SLEEP, NO NIGHT IN THE OPEN: a hole here and now, the bed left lying till the morning - it is three wool)
  if (!ok && placed && !taskCancelled() && bot.health > 0 && !world.isDay(bot) && world.dist2(bot.entity.position, placed) < 128) {
    ok = await shelter.bunker(bot, { shouldStop: () => taskCancelled() })
    if (ok && world.isDay(bot) && world.dist3(bot.entity.position, placed) > 3) await move.goTo(bot, new goals.GoalNear(placed.x, placed.y, placed.z, 2), { timeoutMs: 60000, label: 'to my bed', shouldStop: () => taskCancelled() })
  }
  // (dead and somewhere else, or never back at it: nothing to take up here)
  if (placed && world.dist3(bot.entity.position, placed) > 6) { mem.set('bed', before || null); return ok }
  // morning: take the bed along unless this spot is home
  const home = mem.get().home
  if (placed && (!home || world.dist2(placed, home) > 12 || hut.collidesWithBuild(bot))) {
    await act.dig(bot, placed, { force: true, allowZones: ['base', 'build'] })
    await act.collectDrops(bot, { radius: 5, maxMs: 5000 })
    // the bed's drop, walked to until it is in the pack: one dug in the mine at y16 was left lying there and the next
    // day went to a 20-minute sheep hunt for a new one (2026-09-24)
    for (let i = 0; i < 3 && !shelter.hasBedItem(bot); i++) {
      const drop = Object.values(bot.entities).find(e => { if (!e || e.name !== 'item' || !e.position || world.dist3(e.position, placed) > 8) return false; try { const it = e.getDroppedItem(); return it && /_bed$/.test(it.name) } catch { return false } })
      if (!drop) break
      await move.goTo(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 0.5), { timeoutMs: 15000, label: 'to my bed' })
      await act.collectDrops(bot, { radius: 4, maxMs: 4000 })
    }
    if (!shelter.hasBedItem(bot)) log('dir', `took the bed down at ${move.fmt(placed)} but it is not in the pack`)
    // (out of sight is not gone: the bed at home, 1400 blocks off, read as none and was forgotten)
    const b0 = before && world.at(bot, before.x, before.y, before.z)
    mem.set('bed', before && (!b0 || /_bed$/.test(b0.name)) ? before : null)
  }
  mem.set('bedHome', null)
  return ok
}
// A BED FOR THE NIGHTS OUT: dug in, a night is ten minutes waited out, two to four of them an expedition (the spruce one of 2026-12-22
// was out 94 minutes for 54 logs in the first two days); slept through, it is seconds - the night rules lay the carried bed (sleepHere)
// and take it along. FROM STOCK ONLY, never a trip for it: a bed in the chests, or three wool the build has no use for and any three
// planks. (white only while the build's own wool is all in stock)
async function campBed () {
  if (!mem.get().bed || shelter.hasBedItem(bot)) return
  const bc = base.bankCounts(); const has = n => (bc[n] || 0) + inv.count(bot, n)
  const need = (build.cachedStatus(bot) || {}).need || {}
  const made = Object.keys(bc).find(n => /_bed$/.test(n) && bc[n] > (need[n] || 0))
  if (made) { await base.withdraw(bot, made, 1); return }
  const wools = Object.assign({}, bc, inv.counts(bot))
  // (a colour the build places nothing more of; spareWool's own answer is null for a build with any white in it, 36 brown in the chests)
  const asked = c => Object.keys(need).some(k => need[k] > 0 && ['_wool', '_carpet', '_bed', '_banner'].some(s => k === c + s))
  const wool = Object.keys(wools).filter(n => /_wool$/.test(n) && n !== 'white_wool' && !asked(n.slice(0, -5)) && has(n) >= 3).sort((a, b) => has(b) - has(a))[0] || (demandRead && demandWool === 0 && has('white_wool') >= 3 ? 'white_wool' : null)
  const planks = Object.keys(wools).filter(n => /_planks$/.test(n) && has(n) >= 3).sort((a, b) => (has(b) - (need[b] || 0)) - (has(a) - (need[a] || 0)))[0]
  if (!wool || !planks) { log('dir', `no bed for the nights out: ${wool ? 'no three planks' : 'no three wool to spare'} in stock`); return }
  for (const n of [wool, planks]) if (inv.count(bot, n) < 3) await base.withdraw(bot, n, 3 - inv.count(bot, n))
  if (inv.count(bot, wool) < 3 || inv.count(bot, planks) < 3) return
  await craft.craftItem(bot, wool.replace('_wool', '_bed'), 1, { held: true, noWithdraw: true })
  log('dir', shelter.hasBedItem(bot) ? `a ${wool.replace('_wool', '_bed')} packed for the nights out` : 'the bed for the nights out was not made')
}
async function startExpedition (raw, land, n = 0) {
  if (expedition()) return true // (one at a time: the castle loop's second ask found it already set out)
  // packed from the bank while home is a short walk (the castle loop asks from the site): the food first - the pack's
  // own food only ever rises to the food rule's line, so a gate on it alone waited every day for ever - and the
  // cobblestone for the axes (audit 2026-09-28)
  let packed = false
  if (base.distHome(bot) < 64) {
    await packOut(raw, land)
    packed = true
  }
  const food = inv.foodPoints(bot)
  const guarded = expeditionGuarded()
  const want = foodOut({ land })
  if (food < want || !expeditionReadyBarFood()) { log('dir', `${raw}: its country is past a day's walk - an expedition waits on ${food < want ? 'food (' + food + ' pts packed' + (packed ? ', the bank included' : ' (the bank not reached from here)') + ', ' + want + ' wanted - cooking and the farm make the rest)' : bot.health < 16 ? 'health' : !guarded ? 'armour (8 points) - the iron gear first' : 'a weapon and an axe'}`); return false }
  const plant = !!(land && land.overnight) // (a plant's land: walked to and looked round - the expedition task's plant branch)
  mem.set('expedition', { raw, to: land ? { x: land.x, z: land.z, biome: land.biome, lead: !!land.lead } : null, phase: 'out', at: Date.now(), nights: 0, day: day.dayNo(bot), dry: 0, plant, n, food0: food })
  if (land && land.spot) forage.spotOut(raw, land)
  if (/_log$/.test(raw) || (land && (land.lead || land.spot))) forage.farOut(raw) // (forage.treesLead: three set out with no log of it, and its route shuts)
  // (the round trip in days of walking against the nights it may take - forage's EXPEDITION_WALK and MAX_NIGHTS are two
  //  numbers; said when they drift apart; audit 81(b))
  const days = landWalk(land) * 2 / 12000
  log('dir', `${raw}: its country is past a day's walk - setting out on an expedition${land ? ' toward the ' + land.biome : ''} (${food} food pts, ${want} wanted${days ? `, ~${days.toFixed(1)} days of walking there and back` : ''}, nights camped on the way)${days + 1 > MAX_NIGHTS + 1 ? ` - its round trip runs past ${MAX_NIGHTS} nights: the walk home goes on after them` : ''}`)
  return true
}
function expedition () { return mem.get().expedition || null }
// A FAR TRIP THAT IS AN EXPEDITION'S: a plant's land past a day's walk there and back (forage.landLead's overnight) - ONE
// reading for decide's gate, the far trip task and the food task's target (a gate of 50 food against a packing of 48 asked
// the food task again for ever; audit F72-2)
function overnightLand (ft) { return !!ft && ft.kind === 'land' && !!(ft.land && ft.land.overnight) }
// WHAT GROWS BESIDE THE WAY HOME: 606 sugar cane short, and the bot walked through a stand of it on its way out for spruce
// with no trip ever made for cane - no layer had asked for it yet, 2026-12-22 22:22. A player coming home with room in the
// pack cuts what the build is short of as he passes. Asked on the walk back only, by day, whole, with no mob about; a patch
// is a few plants of one kind in the open, close by; each spot once a trip (e.wayside)
const WAYSIDE_R = 32; const WAYSIDE_MIN = 4; const WAYSIDE_GAP_MS = 2000
let waysideAt = 0
let asideMs = 0 // (time spent on what else stood by the way: no part of what the trip's own raw costs - tripEnded; audit)
// (the plant's spec: forage's, or craft's own GATHER row - sugar cane is no forage raw, and the walk home never asked for the
//  one plant it was written for; audit 129)
function waysideSpec (raw) {
  // (AND WHAT ONLY SHEARS TAKE, with a pair in the pack: a dead bush, a fern - 4 dead bushes grow where the cactus does, and passed by they were an expedition of their own.
  //  Leaves are a tree's work, not a pick by the way)
  const s = forage.spec(raw); if (s) return s.kind === 'plant' || (s.kind === 'shears' && !s.leaves && s.drops === raw && forage.shearsHeld(bot)) ? s : null
  const g = craft.GATHER[raw]; return g && g.plant ? { kind: 'plant', blocks: g.blocks, drops: raw, filter: g.filter, force: g.force } : null
}
function shearsCut (sp) {
  return sp.kind !== 'shears' ? null : async b => {
    if (!act.reach(bot, b.position, 3.5)) await move.goTo(bot, new goals.GoalNear(b.position.x, b.position.y, b.position.z, 2), { timeoutMs: 20000, dig: false, place: false, label: 'to the ' + b.name })
    const at = world.at(bot, b.position.x, b.position.y, b.position.z)
    return !!at && at.name === b.name && act.reach(bot, b.position, 4.5) && forage.shearBlock(bot, at)
  }
}
// (WILD ONLY, anti-grief: nothing a hand made within 3 - a garden, a cane farm, a village's pumpkins; a tree's own logs are
//  wild here; canefarm's wildWater asks the same of its spots; audit 129)
function handMadeNear (p) { return forage.handMadeNear(bot, p) }
// (one rule for the look and for the pick: the pick searched 48 round with neither the open sky nor the water rule, and walked
//  to a cave's plant; audit 129)
function waysideOk (sp, b) { return (!sp.filter || sp.filter(bot, b)) && !world.isWaterBlock(b) && gather.outOfZones(b) && world.openSky(bot, b.position, { throughTrees: true }) }
let waysideNeed = null // { trip, short: [[raw, n]] } (the plants short, worked out once a trip and again after a pick: nothing else changes them out there)
function waysideShort (e) {
  if (waysideNeed && waysideNeed.trip === e.at) return waysideNeed.short
  let raw = {}
  try { const cs = build.getJob() && build.cachedStatus(bot); if (!cs) return []; raw = mats.planFor(bot, cs.need).raw } catch { return [] }
  waysideNeed = { trip: e.at, short: Object.entries(raw).filter(([n, k]) => k > 0 && waysideSpec(n)) }
  return waysideNeed.short
}
// (ONE rule for a pick that is not what the bot came for - by the way home and round a land: by day, whole, no mob about, fed for the walk)
function asideFit (e) {
  if (world.phase(bot) !== 'day' || world.ticksUntilNight(bot) < 1800 || bot.health < EXPEDITION_HP || bot.vehicle || inv.freeSlots(bot) < 4 || reflex.hostiles(24).some(h => h.e.name !== 'bat')) return false
  // (never on a pack too thin for the walk home - the expedition's own floor: a trip that ended for food goes straight home)
  const h = mem.get().home; return inv.foodPoints(bot) >= FOOD_BACK + (h ? walkFood(world.walkTicks(bot.entity.position, h), e) : 0)
}
// (out: ON THE WAY OUT AS WELL, what is a slot's worth of the pack - a few flowers, three mushrooms. A huge red mushroom stood 18 off the way out to the orange flowers, three red mushrooms
//  short, and the walk went by it: their own trip was priced at 1006s, 2026-12-24 07:26. The 606 sugar cane wait for the walk home)
const WAYSIDE_OUT = 16
function wayside (e, out = false) {
  if (Date.now() - waysideAt < WAYSIDE_GAP_MS) return null
  waysideAt = Date.now()
  if (world.feetInWater(bot) || base.distHome(bot) < 64 || !asideFit(e)) return null
  const me = bot.entity.position
  const kinds = waysideShort(e).filter(([, n]) => !out || n <= WAYSIDE_OUT); if (!kinds.length) return null
  // (one look for them all, on the event loop: 19 kinds were 19 searches every 2s)
  const any = new RegExp(kinds.map(([raw]) => `(?:${waysideSpec(raw).blocks.source})`).join('|'))
  // (48 of a kind at most: the grass of a plain was the nearest two hundred by itself, and no flower beyond it was seen; audit)
  const ofKind = {}
  const near = world.findBlocks(bot, any, { maxDistance: WAYSIDE_R, count: 200, filter: b => Math.abs(b.position.y - me.y) <= 6 && (ofKind[b.name] = (ofKind[b.name] || 0) + 1) <= 48 })
  for (const [raw, short] of near.length ? kinds : []) {
    const sp = waysideSpec(raw)
    const ok = b => sp.blocks.test(b.name) && waysideOk(sp, b) && !(e.wayside || []).some(q => q.raw === raw && world.dist2(q, b.position) < 48)
    const seen = near.filter(ok).slice(0, 24).filter(b => !handMadeNear(b.position))
    if (seen.length >= Math.min(WAYSIDE_MIN, short)) return { raw, sp, n: Math.min(short, seen.length), at: { x: seen[0].position.x, y: seen[0].position.y, z: seen[0].position.z } }
  }
  return null
}
async function waysidePick (e, s, stop) {
  e.wayside = (e.wayside || []).concat([{ raw: s.raw, x: s.at.x, y: s.at.y, z: s.at.z }]); if (!e.dayTrip) mem.set('expedition', e); waysideNeed = null // (first: a pick that fails is not tried again this trip)
  const n0 = inv.count(bot, s.sp.drops)
  const seenWild = new Map(); const wild = p => { const k = `${p.x},${p.y},${p.z}`; if (!seenWild.has(k)) seenWild.set(k, !handMadeNear(p)); return seenWild.get(k) }
  const t0 = Date.now()
  log('dir', `on the way ${e.phase === 'out' ? 'out' : 'home'}: ${s.n} ${s.raw} by the way at ${move.fmt(s.at)}, the build is short of it - picking`)
  await gather.pickPlants(bot, s.sp.blocks, s.sp.drops, s.n, { filter: b => world.dist2(b.position, s.at) < 48 && Math.abs(b.position.y - s.at.y) <= 12 && waysideOk(s.sp, b) && wild(b.position), force: !!s.sp.force, cut: shearsCut(s.sp), noExplore: true, label: s.raw, shouldStop: () => stop() || inv.freeSlots(bot) < 2 }).catch(err => log('dir', `picking by the way threw: ${err.message}`))
  asideMs += Date.now() - t0
  log('dir', `on the way ${e.phase === 'out' ? 'out' : 'home'}: +${inv.count(bot, s.sp.drops) - n0} ${s.raw}`)
}
// ...AND FROM ANY DAY TRIP: its walk home passes as much as an expedition's does. The same look, the same rules; the day's own stops end it
async function tripHome () {
  const e = { dayTrip: true, at: Date.now() }
  for (let i = 0; i < 6 && base.distHome(bot) >= 64 && !dayStop(); i++) {
    let spot = null
    await base.goHome(bot, { shouldStop: () => dayStop() || !!(spot = spot || wayside(e)) }).catch(() => null)
    if (!spot || dayStop()) return
    await waysidePick(e, spot, dayStop)
  }
}
// WHAT ELSE STANDS IN SIGHT OF A LAND WALKED TO (forage.landTrip's ctx.beside): every other plant the build is short of, wild and
// under the open sky, picked before the walk home. The plan asked again after each kind: a cornflower is the blue flower's too
async function besidePick (raw, stop) { const t0 = Date.now(); try { await besidePickInner(raw, stop) } finally { asideMs += Date.now() - t0 } }
async function besidePickInner (raw, stop) {
  const done = new Set([raw]); const key = { at: 'beside' + Date.now() }
  while (!stop() && asideFit(expedition() || key)) { // (asked again before each kind; audit)
    waysideNeed = null
    const kinds = waysideShort(key).filter(([r]) => !done.has(r)); if (!kinds.length) return
    const any = new RegExp(kinds.map(([r]) => `(?:${waysideSpec(r).blocks.source})`).join('|'))
    const seenWild = new Map(); const wild = p => { const k = `${p.x},${p.y},${p.z}`; if (!seenWild.has(k)) seenWild.set(k, !handMadeNear(p)); return seenWild.get(k) }
    const hits = await world.scanBlocks(bot, any, { maxDistance: Math.max(48, Math.min(world.sightReach(bot) || 48, 128)), count: 48, filter: b => kinds.some(([r]) => { const sp = waysideSpec(r); return sp.blocks.test(b.name) && (!sp.filter || sp.filter(bot, b)) }) && waysideOk({}, b) && wild(b.position) })
    const next = kinds.find(([r]) => { const sp = waysideSpec(r); return hits.some(b => sp.blocks.test(b.name) && (!sp.filter || sp.filter(bot, b))) })
    if (!next) return
    const r = next[0]; const sp = waysideSpec(r)
    // (what stands there, 48 at most: 606 sugar cane short is no afternoon beside a flower trip. Its own count - a meadow's grass is most of the look for all; audit)
    // (a rose bush is two blocks and one plant; cocoa on a trunk, a vine, a cane stand over one another and are each their own: the two-block plants by name; audit)
    const seen = await world.scanBlocks(bot, sp.blocks, { maxDistance: Math.max(48, Math.min(world.sightReach(bot) || 48, 128)), count: 48, filter: b => waysideOk(sp, b) && wild(b.position) })
    const there = seen.filter(b => !seen.some(o => o.name === b.name && o.position.x === b.position.x && o.position.z === b.position.z && o.position.y === b.position.y - 1 && /^(tall_grass|large_fern|rose_bush|lilac|peony|sunflower|pitcher_plant)$/.test(b.name))).length
    const n = Math.min(next[1], there); if (n < 1) { done.add(r); continue }
    const n0 = inv.count(bot, sp.drops)
    await gather.pickPlants(bot, sp.blocks, sp.drops, n, { label: r, noExplore: true, sight: true, force: !!sp.force, cut: shearsCut(sp), filter: b => waysideOk(sp, b) && wild(b.position), shouldStop: () => stop() || inv.freeSlots(bot) < 2 }).catch(err => log('dir', `picking ${r} threw: ${err.message}`))
    const got = inv.count(bot, sp.drops) - n0
    // (done with a kind only when its pick came up short: 10 orange tulips picked for the dye were the plan's 10 of 16 for the pots a
    //  moment later, and the dye's own ten, struck off, stayed in the meadow - 2500b from home, 2026-12-24)
    if (got < n) done.add(r)
    log('dir', `while here: +${got} of ${n} ${r}`)
  }
}
// (what the pack holds of a trip's raw: a class of plants - orange_flower - is no item, and ten orange tulips picked counted as none: the spot read as empty, on to the next land
//  with them; audit 317)
function tripHas (raw) { const s = forage.spec(raw); return inv.count(bot, s && s.kind === 'plant' && s.drops ? s.drops : raw) }
// ONE LOOP FOR TWO: another plant the build is short of, seen past a day's walk from home as this one, and nearer to it than home is - the orange flowers 698b out and the
// mushrooms 599, 458 between them, were two trips of 2600b where one round is 1755, 2026-12-24. On from here when the way round by it saves a third of a trip of its own at least
// (less is no reason to carry the haul further out), while the build has nothing to place, the nights left hold it and the food reaches there and home
const LOOP_SAVES = 1 / 3
function loopOn (e) {
  const h = mem.get().home; const cs = build.cachedStatus(bot)
  if (!h || !cs || !buildDry(cs.name, false) || bot.health < EXPEDITION_HP || inv.freeSlots(bot) < 4) return null
  let short = {}; try { short = mats.planFor(bot, cs.need).raw || {} } catch { return null }
  const me = bot.entity.position; let best = null
  for (const [raw, n] of Object.entries(short)) {
    if (!(n > 0) || raw === e.raw || (e.done || []).includes(raw)) continue
    // (A LAND ON THE MAP AS WELL AS A SPOT SEEN, for a short way round: it may hold none. Not the cactus that grows by home - landLead says so: the desert and the badlands by the warm sea were looked
    //  round 17 times on the morning of 2026-12-24 and had one, and eleven plants by the bed give one every two minutes, only while the bot is there; audit 355)
    const L = forage.spotLead(raw, me, []) || forage.landLead(raw, me, []); if (!L) continue
    const round = world.walkTicks(me, { x: L.x, y: me.y, z: L.z }) + world.walkTicks({ x: L.x, y: h.y, z: L.z }, h) - world.walkTicks(me, h)
    // (the nights are for finding a land: one on record is a day out of the way at most, the dawn rule's own measure)
    if ((e.nights + 1 >= MAX_NIGHTS && round > 2 * LAST_LEG) || (!L.spot && round > LAST_LEG / 2)) continue
    const own = world.dist2(L, h); const saves = own + world.dist2(me, h) - L.d
    if (saves < 2 * own * LOOP_SAVES || (best && saves <= best.saves)) continue
    if (inv.foodPoints(bot) < FOOD_BACK + walkFood(world.walkTicks(me, L) + world.walkTicks(L, h), e)) continue
    best = { raw, n, L, saves }
  }
  return best
}
// (and gone on to it: the trip's haul in the pack, its next plant named; false when none pays)
function goneOn (e, got, where = '') {
  const on = loopOn(e); if (!on) return false
  log('dir', `expedition for ${e.raw}: +${got}${where ? ' ' + where : ''} - and on to the ${on.L.biome} ${Math.round(on.L.d)}b from here for ${on.n} ${on.raw}: ${Math.round(on.saves)}b less than a trip of its own from home`)
  waysideNeed = null; mem.set('expedition', Object.assign(e, { raw: on.raw, n: on.n, to: { x: on.L.x, z: on.L.z, biome: on.L.biome, lead: false }, done: (e.done || []).concat([e.raw]), searched: [], dry: 0 })); if (on.L.spot) { forage.spotOut(on.raw, on.L); forage.farOut(on.raw) } return true // (a spot's counted, a land's not: startExpedition)
}
// NOTHING TO GO HOME TO: what it is out for is all the build is still short of, and none of the rest can be placed. The nights bound a trip because the build waits at home; here it does not, and the walk
// home with nothing is a walk out again to the next country: 1800 blocks each way, 2026-12-24 14:20. The food says when: the walk to the next look, home from there and a day over it (and the hurt line, a
// death: watchExpedition) - and the gear it set out in: worn through out there, a player goes home for more; audit
function onlyThisLeft (e) {
  const cs = build.cachedStatus(bot); if (!e.plant || !cs || !cs.need || !buildDry(cs.name, false)) return false
  let raw = {}; try { raw = mats.planFor(bot, cs.need).raw || {} } catch { return false }
  if (!(raw[e.raw] > 0) || Object.keys(raw).some(r => r !== e.raw && r !== 'fuel' && raw[r] > 0)) return false
  return expeditionGuarded() && !!inv.bestWeapon(bot) && foodForMore(e, e.to)
}
function foodForMore (e, to = null) {
  const h = mem.get().home; const me = bot.entity.position; const at = to ? { x: to.x, y: me.y, z: to.z } : me
  return inv.foodPoints(bot) >= FOOD_BACK + BURN_DAY + walkFood((to ? world.walkTicks(me, at) : 0) + (h ? world.walkTicks(at, h) : 0), e)
}
function endExpedition (why) { const e = expedition(); if (!e) return; if (e.phase !== 'back') { e.phase = 'back'; e.why = why; mem.set('expedition', e); log('dir', `expedition for ${e.raw}: ${why} - heading home`) } }
// (nights out: the same phase edge as notToday - night seen, or the clock wrapping past dawn in a bed)
function watchExpedition () {
  const e = expedition(); if (!e) return
  const dn = day.dayNo(bot)
  if (e.day == null) { e.day = dn; mem.set('expedition', e) }
  if (dn > e.day) {
    e.nights += dn - e.day; mem.set('expedition', Object.assign(e, { day: dn })) // (a new day: day.js)
    log('dir', `expedition for ${e.raw}: dawn after night ${e.nights} - ${tripHas(e.raw)} ${e.raw} in the pack, ${inv.foodPoints(bot)} food pts, ${Math.round(base.distHome(bot))}b from home`)
    // (the nights are for finding it: its country found at the end - a grove sighted on the third evening, 1300b out -
    //  gets one more day to fill the pack, not a turn for home empty-handed with the trees in view; 2026-09-28)
    if (e.phase === 'out' && e.nights >= MAX_NIGHTS) {
      // (a plant's land is forage's to name: asked of the trees' table, a desert in view on the third evening was no country of the cactus, and the dawn turned for home; audit 331)
      const land = e.plant ? forage.landLead(e.raw, bot.entity.position, e.searched || []) : gather.speciesLand(e.raw, bot.entity.position)
      // (IN ITS COUNTRY, AND NOTHING ELSE TO PLACE: the nights are for finding it, and it is found. Turned home from a badlands half looked round, the 3800 blocks back and out again are six days for the
      //  one day more; 2026-12-24. The food for the walk home and a day over it ends this, and the lands themselves: none is looked at twice in a trip)
      const cs = build.cachedStatus(bot)
      const stays = !!(land && land.d < 300 && cs && buildDry(cs.name, false) && foodForMore(e))
      if (!stays && e.to && onlyThisLeft(e)) { if (e.to.lead) { e.last = { x: e.to.x, z: e.to.z }; mem.set('expedition', e) } log('dir', `expedition for ${e.raw}: ${e.nights} nights out, and it is all the build still wants - looking on, ${inv.foodPoints(bot)} food pts`) } else if (stays) log('dir', `expedition for ${e.raw}: ${e.nights} nights out, in its country (more of the ${land.biome} ${Math.round(land.d)}b off) and nothing else to place - looking on`)
      else if (land && land.d < 300 && !e.extended && inv.foodPoints(bot) >= FOOD_OUT / 2) { e.extended = true; mem.set('expedition', e); log('dir', `expedition for ${e.raw}: ${e.nights} nights out, but its country (the ${land.biome}) is ${Math.round(land.d)}b off - one more day to fill the pack`) }
      // (THE COUNTRY IT IS ON ITS WAY TO, near: the walk there is made, the look is not. 2300 blocks towards it and turned round at the last dawn 500 short, it had seen nothing for a day's walk; audit 332)
      // (A LAND ON RECORD THE SAME, and a whole day's walk: it is there for certain. Three days out made 3471 blocks on 2026-12-24 and the warm sea lies 3548 off - no land within 300, no lead: turned for home
      //  at its door, and out again the next day. Two dawns of it at most: a day out there made 1084 to 1729; audit 349)
      else if (e.plant && e.to && (e.to.lead ? !e.extended : e.nights < MAX_NIGHTS + 2) && inv.foodPoints(bot) >= FOOD_OUT / 2 && world.walkTicks(bot.entity.position, { x: e.to.x, y: bot.entity.position.y, z: e.to.z }) <= (e.to.lead ? LAST_LEG : 2 * LAST_LEG)) { e.extended = true; e.last = { x: e.to.x, z: e.to.z }; mem.set('expedition', e); log('dir', `expedition for ${e.raw}: ${e.nights} nights out, but the ${e.to.biome} it is bound for is ${Math.round(world.dist2(e.to, bot.entity.position))}b off - that look first, and home`) } else endExpedition(`${e.nights} nights out`)
    }
  }
  // (nearly died out there - down to the hurt line: a player 600b from home in pillager country goes home, healed first,
  //  not on to the next lead into the same danger - audit 2026-09-28)
  if (e.phase === 'out' && bot.health > 0 && bot.health <= reflex.hurtLine()) endExpedition(`nearly died - hp ${Math.round(bot.health)}`)
  // (died out there: respawned at home - not walked straight back out; the graves and the next dawn decide)
  const d = (mem.get().deaths || []).slice(-1)[0]
  if (d && d.t > e.at) { mem.set('expedition', null); log('dir', `expedition for ${e.raw}: died on it - called off`) }
}
// AN ANIMAL TRIP THAT FOUND NONE is not made again today: animals round home never respawn, and a wool trip that found no
// sheep 144-240 out went again every round - five minutes each, nothing placed, all afternoon (2026-09-29). A trip cut
// short by a stop found nothing because it looked at nothing, and stays open. Open again the next day (notToday, day.js)
const ANIMAL_RAW = /^(wool|white_wool|leather|feather)$/
// (ANY raw whose trips bring back none, twice in a day: the same rest. Six deepslate trips down a mine whose stairs stop at
//  y12, over deepslate's band, came back 0/17 every time - five minutes a round, all night, 2026-09-30. Once for an
//  animal (they never respawn round home), twice for the rest (a vein can be missed once))
const emptyTrips = mem.persistedMap('emptyTrips') // raw -> { day, n }
const noneStreak = mem.persistedMap('noneStreak') // raw -> { until, n }: days running a raw's trips found none
// (the build's backbone takes four: an empty trip can be a failed walk, a full pack, a creeper's hold - two of those and
//  the castle's main raw would be off for the day, a bigger stall than the one this stops; audit)
const CORE_RAW = /(_log|^log|^cobblestone|^sand|^clay_ball|^fuel|^coal|^stone|^dirt|^gravel)$/
let tripGrown = 0; let tripWildRan = false // (the running trip's garden yield, and whether its wild part ran - gatherFor)
async function gatherFor (raw, short) {
  reflex.setCautious(true) // (an optional trip does not fight: cover over a charge - reflex.setCautious)
  let ok = false
  // (pack and bank: the trip's own start empties the pack into the chests)
  const re = new RegExp(`^${raw}$`)
  const got = () => inv.count(bot, re) + Object.entries(base.bankCounts()).filter(([n]) => re.test(n)).reduce((a, [, c]) => a + c, 0)
  const had = got(); const t0 = Date.now()
  tripGrown = 0; tripWildRan = false
  try { ok = await gatherForInner(raw, short); return ok } finally {
    reflex.setCautious(false)
    // (none at all: a trip that got some fell short, and found where they are)
    // (a trip the dusk cut short counts too once it had looked - two minutes and more: the deepslate trips mined 0/17 for
    //  six minutes each and ended "stopped" at dusk, so none ever counted and the next day's round went again)
    // (THE WILD'S OWN YIELD: the garden's flowers are no wild ones found - counted in, every round's 200b walk to the
    //  picked-out spots went uncounted and a garden day cleared the streak; audit F89-2. No garden: as before)
    const wild = got() - had - tripGrown
    if (wild > 0) noneStreak.delete(raw) // (found some: the streak is over)
    const wildEmpty = tripGrown > 0 ? tripWildRan && wild <= 0 : !ok && got() <= had
    if (wildEmpty && !notToday.has(raw) && (!dayStop() || Date.now() - t0 > 120000) && !forage.tripWasCut(raw, t0)) {
      const d = day.dayNo(bot); const e = emptyTrips.get(raw); const n = e && e.day === d ? e.n + 1 : 1
      emptyTrips.set(raw, { day: d, n })
      // (DAY AFTER DAY none: the hold grows a day a time (to four) - flowers round home picked out, the dandelion and bluet
      //  trips took each morning's first hours and came back empty, and pumpkin and wool, never tried, waited for a morning
      //  that never came, 2026-10-04. The streak breaks on any day the raw was found or not put off)
      if (ANIMAL_RAW.test(raw) || n >= (CORE_RAW.test(raw) ? 4 : 2)) {
        const sk = noneStreak.get(raw); const streak = sk && d - sk.until <= 1 ? sk.n + 1 : 1
        const hold = CORE_RAW.test(raw) ? 0 : Math.min(streak - 1, 3) // (never the backbone: its empty trips are often a broken path or a full pack; audit)
        noneStreak.set(raw, { until: d + hold, n: streak })
        notToday.set(raw, { day: d + hold })
        log('dir', `${raw}: ${n > 1 ? n + ' trips' : 'the trip'} found none - not again ${hold ? 'for ' + (hold + 1) + ' days (' + streak + ' days running)' : 'today'}`)
      }
    }
  }
}
const CHEST_TICKS = 200 // (the haul into the chests: 3-8s of it seen)
// dusk enough for home, the chests and the walk on to the mine's head - all but the 32b a night walk is allowed (decideInner's nightWalk)
function nightDetour () {
  const h = mem.get().home; if (!h || world.phase(bot) !== 'dusk') return false
  const m = mem.get().mine; const e = m && m.entrance
  return world.walkTicks(bot.entity.position, h) + CHEST_TICKS + (e ? world.walkTicks(h, e) * Math.max(0, 1 - 32 / Math.max(1, world.dist2(h, e))) : 0) <= world.ticksUntilNight(bot)
}
async function emptyPackFor (raw, short, shouldStop) {
  // AN EMPTY PACK FOR THE TRIP: a trip is sized by the room in the pack, and the pack left home with what the builder
  // had drawn out and the last trips brought - 300-400 items stored only after the walk back ("home with 405 items to
  // store", 2026-09-28). At home, the haul goes in first: the same line as the deposit's own (haulSize >= 64)
  // (a cobble trip from the site: home first - the mine is by home - so the pack holds the haul, not the window's blocks:
  //  "pack full - taking the haul home" two minutes into a trip, the walk home and back, then dusk; audit 2026-10-03)
  // (ANY trip, not only cobble: an oak_leaves trip set out from the site with the window's blocks in the pack - "the pack is
  //  full - no oak_planks taken", the shears' sticks never made, a birch felled 79b out for nothing, 2026-10-03)
  if (base.distHome(bot) >= 24 && (mem.get().chests || []).length && (haulSize() >= 64 || inv.freeSlots(bot) < 4)) await base.goHome(bot, { shouldStop }).catch(() => null)
  // (the trip's own room - its batch in stacks and a margin: the at-home emptying is asked for it too, so a log trip never
  //  leaves with 5 slots for 192 logs; not the far walk home - trips from the castle's far end start there as before; audit 38)
  let st = 64; try { const it = bot.registry.itemsByName[raw]; if (it && it.stackSize) st = it.stackSize } catch {}
  const room = Math.min(34, Math.ceil(Math.max(1, short) / st) + TRIP_MARGIN + (tripMined(raw) ? MINE_MARGIN : 0))
  if (base.distHome(bot) < 24 && (mem.get().chests || []).length && (haulSize() >= 64 || inv.freeSlots(bot) < 4 || inv.freeSlots(bot) < room)) {
    const before = inv.freeSlots(bot)
    // (never the trip's own footing: filler stays for the planner's steps and a tower out of a pit - audit)
    // (SCAFFOLD_WANT of ANY filler, the most plentiful first: with no cobble but a stack of andesite, the andesite stays)
    const fill = {}; let need = build.SCAFFOLD_WANT
    for (const [n, c] of Object.entries(inv.counts(bot)).filter(([n]) => build.FILLER_ITEMS.test(n)).sort((a, b) => b[1] - a[1])) { const t = Math.min(c, need); if (t > 0) { fill[n] = t; need -= t } }
    // (THE TRIP'S OWN ROOM, NOT THE WHOLE PACK: everything over the kit and filler went in, the window's blocks with it - a
    //  pumpkin trip (one slot of haul) freed 19 slots twice, the 113 dark_oak_stairs the band stood on went in the chest both
    //  times and the step after each ran "band anchored by dark_oak_stairs (not in hand)", 2026-11-15 05:55 and 06:06. What no
    //  keep claims goes first (the haul: depositKeep - the window's own claim kept); then, only while the trip still lacks its
    //  room (its batch in stacks and a margin for what comes with it), the window's blocks in its own order read backwards
    //  (windowOrder) - the band's floor kinds last. A packful trip (logs, cobble) still gets its packful; audit 38)
    const floor = (b, i) => Math.max(base.keepCount(b, i), fill[i.name] || 0)
    await base.depositAll(bot, { keep: (b, i) => Math.max(depositKeep(b, i), fill[i.name] || 0) }).catch(() => false)
    const out = []
    if (inv.freeSlots(bot) < room) {
      const lowY = {}; const rdy = {}; let needs = {}; try { needs = build.nextNeeds(bot, WINDOW_LAYERS, lowY, rdy, null, { work: true }) || {} } catch {}
      const { order } = windowOrder(needs, lowY, rdy)
      const ranked = order.map(([nm]) => nm); for (const nm of new Set(inv.items(bot).map(i => i.name))) if (!ranked.includes(nm)) ranked.push(nm) // (claimed, not in the window: before nothing - after the window's own, read backwards)
      const stacksOver = nm => { const its = inv.items(bot).filter(i => i.name === nm); if (!its.length) return 0; const k = floor(bot, its[0]); if (k === Infinity) return 0; return Math.max(0, its.length - Math.ceil(k / (its[0].stackSize || 64))) }
      let free = inv.freeSlots(bot)
      for (const nm of ranked.slice().reverse()) { if (free >= room) break; const sl = stacksOver(nm); if (sl > 0) { out.push(nm); free += sl } }
      if (out.length) await base.depositAll(bot, { keep: (b, i) => out.includes(i.name) ? floor(b, i) : Infinity }).catch(() => false)
    }
    log('dir', `emptied the pack for the ${raw} trip: ${before} -> ${inv.freeSlots(bot)} free slots (its room ${room})${out.length ? ` - the window's ${out.slice(0, 6).join(', ')}${out.length > 6 ? ` and ${out.length - 6} more` : ''} back in the chest for it` : ''}`)
  }
}
async function gatherForInner (raw, short) {
  if (dayStop()) return false
  const put = notToday.get(raw)
  let gardenOnly = false // (the wild held, the garden open: no walk out - the hold still stands for the wild)
  if (put) {
    // (FOUND NONE IS THE WILD'S: a flower the garden by home can grow today goes there all the same - forage.gardenOpen)
    if (!world.isNight(bot) && !(day.dayNo(bot) > put.day) && forage.gardenOpen(bot, raw)) { gardenOnly = true; log('dir', `${raw}: the wild trips found none - the garden by home may grow it (the garden only)`) }
    else { if (!(day.dayNo(bot) > put.day) || world.isNight(bot)) return false; notToday.delete(raw); log('dir', `${raw}: a new day - the trip is open again`) }
  }
  await emptyPackFor(raw, short, dayStop)
  const batch = Math.min(short, tripRoom())
  // (ironKeep: the gear's ingots - gearIronKeep - for a trip's own crafts to leave alone: the spare shears; audit)
  const ctx = { shouldStop: dayStop, ironKeep: () => gearIronKeep().iron_ingot, gardenOnly, onGrown: k => { tripGrown += k }, onWild: () => { tripWildRan = true }, beside: r => besidePick(r, dayStop) }
  switch (raw) {
    // clay: a big batch - the walk to the water costs more than the digging (up to 64 blocks, 256 balls)
    case 'clay_ball': return clay.gather(bot, Math.min(short, 256), ctx)
    // sand: nearly all of it lies on the sea and lake beds here - the clay skill's wading and diving takes it (the
    // dry-land gather brought 5-23 a trip toward 2300 glass, 2026-09-25); a pack-full batch, the walk is long
    case 'sand': return clay.gather(bot, batch, ctx, 'sand')
    // cobble; the furnaces make stone of it in the background
    case 'cobblestone': return mining.mineFor(bot, 'cobblestone', inv.count(bot, 'cobblestone') + batch, ctx)
    case 'log': {
      // the orchard's grown trees first (a short walk, and the spot replanted); then wild wood
      // (never the build's own species here - the class takes any wood, and a mega spruce cut for campfires is the castle's
      //  spruce gone to the class: mats.isReservedWood)
      if (await orchard.harvest(bot, { logs: batch, demand: demandTrees, shouldStop: dayStop, skip: n => mats.isReservedWood(bot, n) }) >= Math.min(batch, 16)) return true
      // whatever wood grows nearest (every wood cell and wooden form takes local wood)
      const w = nearestWood() + '_log'
      return craft.ensure(bot, w, inv.count(bot, w) + batch, Object.assign({ noWithdraw: true, leaves: orchard.wantSaplings(bot, demandTrees, w) > 0 }, ctx))
    }
    case 'fuel': {
      // LAVA BEFORE COAL: a lava bucket is a hundred smelts, a coal eight - and the coal trips brought five a go while the
      // castle's bricks and stone waited (2026-09-28). Only with an empty bucket to hand (pack, bank, or made of three
      // ingots already smelted - no iron trip for it) and a pool known or in sight that is safe to fill from (the rules
      // are forage.lavaStands'); the buckets asked for are what the shortfall needs, a hundred smelts each. Filled, they
      // go home and into the cold furnaces at once (refuelFurnaces - putFuel takes a lava bucket for a big batch); the
      // rest wait as fuel the loader draws on. None filled: the coal below, as before.
      if (forage.bucketsAvailable(bot) > 0 && await forage.lavaKnown(bot)) {
        const want = Math.max(1, Math.min(Math.ceil(short * 8 / 100), forage.bucketsAvailable(bot)))
        log('dir', `short of ${short} fuel for the furnaces - ${want} lava bucket${want > 1 ? 's' : ''} first (a hundred smelts each)`)
        const got = await forage.lavaFuel(bot, want, ctx).catch(e => { log('dir', `the lava trip threw: ${e.message}`); return 0 })
        if (got > 0) {
          const r = await base.goHome(bot, { shouldStop: dayStop })
          if (r.ok) await smelt.refuelFurnaces(bot).catch(() => 0)
          return true
        }
      }
      // COAL FIRST: the orchard is the build's own species (never burnt), the other trees round home are cut out - 65
      // "cutting logs for charcoal" in two days and not one log into the furnaces since the morning, the clay and the
      // cobble waiting in the chest (2026-09-28). A coal seam at the mine's depth is 8 smelts an ore, and the trip brings
      // the build's cobble back with it. Charcoal from logs stays the way when no coal comes.
      // (by DAY from the outcrops - coal peaks near y96, and the hills round home show it in the rock face: 268 in sight at
      //  y~100 while the y39 mine's walls give it thinly; a walk out past the grounds, then the vein. Started only with the
      //  day to finish it: the first trip began at dusk and came home with 0 of 8; audit 2026-09-28)
      if (world.ticksUntilNight(bot) > 2400) {
        const c0 = inv.count(bot, 'coal')
        const want = Math.min(short, Math.max(8, Math.floor(tripRoom() / 2))) // (short is in COALS already - the planner adds 1/8 a smelt; /8 again fetched an eighth: 24 fuel rounds, 2026-10-03; audit)
        const home = mem.get().home
        // (exposed to the SKY: air beside it that sees the sky - a cave wall's coal has air beside it too, and the walk there
        //  is a day walk into the dark; audit)
        const skyFace = b => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => { const q = { x: b.position.x + dx, y: b.position.y + dy, z: b.position.z + dz }; const a = world.at(bot, q.x, q.y, q.z); return a && world.isAirish(a) && world.openSky(bot, q) })
        // (outcrop after outcrop while the day holds and the count is short: one vein gave 5 of 17 and the trip went home,
        //  2026-09-28. Each a fresh sky-face pick past the ones worked, the trip's work kept local to each; four at most)
        const worked = []
        let tried = 0
        // (a site a shooter covers, or a creeper walks, is no coal site: the valley under the outcrop had both, and the bot
        //  died there with 250 items, 2026-09-28; audit)
        const unsafe = pos => Object.values(bot.entities).some(e => e && e.position && ((reflex.shoots(e) && e.position.distanceTo(pos) < 20) || (e.name === 'creeper' && e.position.distanceTo(pos) < 12)))
        const pick = async () => {
          const seen = home ? await world.scanBlocks(bot, /^(coal_ore|deepslate_coal_ore)$/, { maxDistance: 96, count: 200, point: home, filter: b => world.dist2(b.position, home) > 48 && !move.inZone(b.position, 2) && !gather.onGrounds(b.position) && skyFace(b) && !worked.some(w => world.dist3(w, b.position) <= 8) && !unsafe(b.position) }).catch(() => []) : []
          const me = bot.entity.position
          return seen.sort((a, b) => world.dist3(a.position, me) - world.dist3(b.position, me))[0]
        }
        let o = await pick()
        if (o) {
          while (o && tried < 4 && inv.count(bot, 'coal') - c0 < want && world.ticksUntilNight(bot) > 2400 && !dayStop()) {
            tried++
            log('dir', `short of ${short} fuel for the furnaces - ${want - (inv.count(bot, 'coal') - c0)} coal from the outcrop at ${move.fmt(o.position)}`)
            worked.push(o.position)
            // (to the open air in front of the rock face, not the ore block: aimed at the block at y96, the walk dug down under
            //  the castle toward it, 2026-09-28 - the cell that sees the sky is reached over the ground)
            const face = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]].map(([dx, dy, dz]) => ({ x: o.position.x + dx, y: o.position.y + dy, z: o.position.z + dz })).find(q => { const a = world.at(bot, q.x, q.y, q.z); return a && world.isAirish(a) && world.openSky(bot, q) }) || o.position
            const r = await move.travel(bot, face, { range: 2, shouldStop: dayStop, label: 'to the coal' })
            if (r.ok) await mining.takeKnownOre(bot, 'coal', c0 + want, Object.assign({}, ctx, { near: { point: o.position, radius: 8 }, oreFilter: b => world.dist3(b.position, o.position) <= 3 || skyFace(b) })).catch(() => false)
            o = await pick()
          }
          // (the outcrops round home spent and the count still short: the mine's walls for the rest while the day holds - one
          //  hillside gave 5 of 11 and the trip went to logs, 2026-09-28)
          if (inv.count(bot, 'coal') - c0 < want && world.ticksUntilNight(bot) > 2400 && !dayStop()) {
            log('dir', `the outcrops round home are worked - the mine's walls for ${want - (inv.count(bot, 'coal') - c0)} more coal`)
            await mining.mineFor(bot, 'coal', c0 + want, ctx).catch(() => false)
          }
        } else {
          log('dir', `short of ${short} fuel for the furnaces - no coal in sight past the grounds, the mine's walls for ${want}`)
          await mining.mineFor(bot, 'coal', c0 + want, ctx).catch(() => false)
        }
        const got = inv.count(bot, 'coal') - c0
        log('dir', `the coal trip brought ${got} of ${want} coal${got < want ? " - the rest as charcoal from logs" : ""}`)
        if (got > 0) return true
      }
      log('dir', `short of ${short} fuel for the furnaces - cutting logs for charcoal`)
      // the orchard's grown trees first: they burn as well as any
      // (never the build's own species: a mega spruce burnt to charcoal is a hundred of the castle's logs - mats.isReservedWood)
      const fromOrchard = await orchard.harvest(bot, { logs: Math.ceil(short * 8 / 7), demand: demandTrees, shouldStop: dayStop, skip: n => mats.isReservedWood(bot, n) })
      if (fromOrchard >= 8) {
        const r0 = await base.goHome(bot, { shouldStop: dayStop })
        // (only what the orchard just gave - the build's own logs in the pack are not fuel)
        if (r0.ok) { let left = fromOrchard; let burnt = 0; for (const [n, c] of Object.entries(inv.counts(bot))) { if (left <= 0) break; if (mats.LOG_ANY.test(n) && !mats.isReservedWood(bot, n) && c > 0) { const k = Math.min(c, left); left -= k; burnt += await smelt.burnForCharcoal(bot, n, k) } } if (burnt > 0) return true }
      }
      const w = nearestWood() + '_log'
      const before = inv.count(bot, w)
      // (a log's charcoal smelts 8 and burning it costs an eighth: 8/7 logs a unit of fuel)
      const ok = await craft.ensure(bot, w, before + Math.min(tripRoom(), Math.max(8, Math.ceil(short * 8 / 7))), Object.assign({ noWithdraw: true, leaves: orchard.wantSaplings(bot, demandTrees, w) > 0 }, ctx))
      const cut = inv.count(bot, w) - before
      // these logs are the fuel: straight into the furnaces as charcoal (never into the build's wood pool)
      if (cut >= 2) { const r = await base.goHome(bot, { shouldStop: dayStop }); if (r.ok) return (await smelt.burnForCharcoal(bot, w, cut)) > 0 }
      return ok
    }
    // THE PEN BEFORE THE OPEN RANGE: a wool trip is the pen's work first when it has any - a flock remembered within a
    // day's lead walked home (stock), the penned sheep bred with the farm's wheat or shorn. The wild shear-or-kill trip
    // took the wool once and left nothing to grow back: the castle pen stood empty with a flock remembered 269b out, its
    // lead never chosen while the build had work (pen.work's trips run only in the build's gaps), 2026-10-07. The same
    // trip slot between build rounds, by day (pen.work's own daylight rule for a lead), the open range when it has none
    case 'wool': case 'white_wool': {
      const w = pen.pen() ? pen.work(bot, penArgs()) : null
      if (w && w.kind !== 'build') {
        log('dir', `${raw}: the pen first - ${w.why}`)
        if (await pen.run(bot, w.kind, PEN_SHORT.has(w.kind) ? { ...ctx, shouldStop: penStop(w.kind) } : ctx).catch(e => { log('dir', `the pen's ${w.kind} threw: ${e.message}`); return false })) return true
      }
      return food.woolFor(bot, Math.min(short, 16), ctx)
    }
    // (the cattle first, as the sheep: what the herd has over its breeders, or its feeding - then the open range)
    case 'leather': {
      const w = pen.cows.pen() ? pen.cows.work(bot, cowArgs()) : null
      if (w && w.kind !== 'build') {
        log('dir', `${raw}: the pen first - ${w.why}`)
        const l0 = inv.count(bot, 'leather')
        const ok = await pen.cows.run(bot, w.kind, PEN_SHORT.has(w.kind) ? { ...ctx, shouldStop: penStop(w.kind) } : ctx).catch(e => { log('dir', `the cattle's ${w.kind} threw: ${e.message}`); return false })
        // (a herd led in is this trip's work done: the hides come of it - the open range only when the pen had nothing to do)
        if (inv.count(bot, 'leather') > l0 || (ok && w.kind === 'stock')) return true
      }
      return craft.ensure(bot, raw, inv.count(bot, raw) + batch, Object.assign({ fresh: raw }, ctx))
    }
    case 'red_flower': {
      // (the garden by home first - forage.growFlowers; the wild's walk for what it did not grow)
      const want = Math.min(short, 16)
      const grown = forage.gardenOpen(bot, raw) ? await forage.growFlowers(bot, raw, want, ctx).catch(e => { log('dir', `red_flower: the garden threw: ${e.message}`); return 0 }) : 0
      if (grown >= want || dayStop() || ctx.gardenOnly) return grown > 0
      if (ctx.onWild) ctx.onWild()
      return (await gather.pickPlants(bot, /^(poppy|red_tulip|rose_bush)$/, /^(poppy|red_tulip|rose_bush)$/, want - grown, Object.assign({}, ctx, { label: raw }))) || grown > 0
    }
    default:
      // A SPECIES' LOGS (an exact-wood build asks for spruce_log, not 'log'): the orchard's grown trees of THAT species first
      // - a mega spruce is 30-60 logs twenty blocks from home. Routed straight to the wild chop, the spruce trip cut one
      // tree and explored 176-208 blocks out past two grown mega spruces in the orchard, 2026-09-29
      if (/_log$/.test(raw) && raw !== 'log') { const got = await orchard.harvest(bot, { logs: batch, demand: demandTrees, species: raw, shouldStop: dayStop }); if (got >= Math.min(batch, 16)) return true }
      // forage skills: one gatherer each; a source searched out round home is marked (its cells wait, another is used)
      if (forage.handles(raw)) return forage.gather(bot, raw, batch, ctx)
      // sand, dirt, gravel, raw iron: the generic route (surface digging, the mine)
      {
        const before = inv.count(bot, raw)
        const t0 = Date.now()
        const ok = await craft.ensure(bot, raw, before + batch, Object.assign({ fresh: raw, web: raw === 'string' }, ctx)) // (the build's string: the mineshaft's webs are this trip's, never a craft's)
        // a species log (exact wood) that no trip finds is searched out round this home like any forage source: its cells
        // wait instead of a daily trip for dark oak that does not grow here (audit #14) - but only a real search counts: a
        // trip cut short by dusk, danger or a full pack is not "none here" (R7, 2026-09-27)
        if (mats.LOG_ANY.test(raw) && !taskCancelled()) {
          const o = gather.lastChopOutcome()
          const searched = !!o && o.item === raw && o.at >= t0 && o.outcome === 'none-found'
          if (o && o.item === raw && o.at >= t0 && o.outcome === 'too-far') {
            // (past the daylight left - the day's round trip, or a whole day's - it sets out anyway while a real stretch of the day
            //  is left, and camps where the night finds it: waited for a dawn start, the 424b dark oak trip was "not today" every
            //  afternoon and the castle stood on it (the operator, 2026-09-28))
            if (!farLogsPay(raw, o.land)) notToday.set(raw, { day: day.dayNo(bot) })
            else if ((o.trip > DAWN_TICKS || world.ticksUntilNight(bot) > 2400) && await startExpedition(raw, o.land)) { /* (logged there) */ } else { notToday.set(raw, { day: day.dayNo(bot) }); mem.set('farTrip', { raw, land: o.land || null, day: day.dayNo(bot) }); log('dir', `${raw}: not today - too far for the daylight left - first thing tomorrow`) }
          }
          forage.noteTrip(raw, inv.count(bot, raw) - before, searched ? 'no trees of it found' : `cut short (${o && o.at >= t0 ? o.outcome : 'no chop ran'})`, { searched })
        }
        return ok
      }
  }
}

// ---- loop ---------------------------------------------------------------------------------
const HIDEOUT_WATCH_SKIP = new Set(['hideout', 'sleep', 'idle', 'leaveForeign', 'mineHold'])
async function loop () {
  for (;;) {
    try {
      if (!bot.entity || bot.health <= 0 || paused) { current = null; await move.sleep(1000); continue }
      if (!foreign.looked()) { await move.sleep(300); continue } // (a spawn: someone else's place round us known first - foreign.js)
      await reflex.waitClear()
      try { await opportunisticHunt() } catch (e) { log('dir', 'hunt threw: ' + e.message) }
      watchNights(); watchExpedition()
      const d = decide()
      const k = d.name + '|' + d.why
      if (k !== lastDecisionKey) { lastDecisionKey = k; log('dir', `-> ${d.name}: ${d.why}`); recentDecisions.push({ at: Date.now(), name: d.name, why: d.why }); if (recentDecisions.length > 8) recentDecisions.shift() }
      current = { name: d.name, why: d.why, since: Date.now() }
      const fn = TASKS[d.name]
      let ok = false
      const scope = control.begin() // (the task's scope: an abort cancels everything it still begins - control.js)
      taskCancelled = scope.cancelled
      running = true
      // (the hideout's call while the task runs: once no reflex holds the body - an abort mid-flee would end the reflex's own
      //  walk too, control.js - the task is ended and the next round takes the hideout; never the operator's task, nor one
      //  that is already in or going in)
      let watching = !HIDEOUT_WATCH_SKIP.has(d.name) && override !== d.name && !d.starving
      ;(async () => {
        while (watching) {
          await move.sleep(1000)
          if (!watching || taskCancelled()) break
          try {
            if (reflex.active() || reflex.diving() || !bot.entity || bot.health <= 0) continue
            const home = mem.get().home
            const why = hideoutRead(home, home ? world.dist2(bot.entity.position, home) : Infinity).why
            if (why && MINE_WORK.has(d.name) && inMineUnder()) continue
            if (why) { log('dir', `${d.name} cut short - the hideout's call: ${why}`); control.abort(); break }
          } catch {}
        }
      })()
      let had = null; try { had = holdings() } catch {}
      try { ok = await scope.run(fn) } catch (e) { log('dir', `${d.name} threw: ${e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e.message}`) }
      try { tookOff(had) } catch (e) { log('dir', 'the shortfall was not brought up to date: ' + e.message) }
      watching = false // (not awaited: its sleep would add up to a second to every round - it ends on its own next wake)
      if (!taskCancelled()) { try { await craft.packUpTables(bot) } catch {} } // (the task's field tables, once it is over - never after an operator stop, audit #40)
      running = false
      if (taskCancelled()) { current = null; continue }
      // A task that "succeeds" instantly while the same decision keeps coming back did nothing: a
      // decision must produce an action. Count it as a failure so the chooser moves on.
      const took = Date.now() - current.since
      if (ok && took < 800 && k === lastInstantKey) instantRepeats++
      else { instantRepeats = 0; lastInstantKey = ok && took < 800 ? k : '' }
      if (instantRepeats >= 10) { log('dir', `${d.name} keeps returning at once without changing anything - backing off it`); ok = false; instantRepeats = 0 }
      note(d.name, !!ok)
      if (override === d.name) override = null
      if (!ok) { log('dir', `${d.name} did not succeed (${failures[d.name] ? failures[d.name].n : 0} in a row)`); await move.sleep(1500) }
      await move.sleep(150)
    } catch (e) {
      log('dir', 'loop error: ' + e.message)
      await move.sleep(3000)
    }
  }
}

// what the bot has been doing lately, for whoever asks (the brain answers "what are you up to" from it)
const recentDecisions = []
// the build's material picture as last judged - what the brain says when asked how the build is going
let buildFocus = null
// (in players' words: the planner's node names - log, fuel, clay_ball, red_flower - parroted in chat read like a bot; the audit)
const SAY_NAME = { log: 'logs (any wood)', planks: 'planks (any wood)', fuel: 'coal or charcoal', clay_ball: 'clay', red_flower: 'red flowers', wool: 'wool', wood_slab: 'wooden slabs', stripped_log: 'stripped logs' }
const sayName = n => SAY_NAME[n] || String(n).replace(/!$/, '').replace(/^(\w+)_flower$/, '$1 flowers').replace(/_/g, ' ')
const sayCounts = o => o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [sayName(k), v])) : o
function focus () {
  if (!buildFocus) return null
  const f = Object.assign({ judgedMinutesAgo: Math.round((Date.now() - buildFocus.at) / 60000) }, buildFocus)
  if (f.gathering) f.gathering = sayName(f.gathering)
  f.shortInAll = sayCounts(f.shortInAll)
  return f
}
function recent () { const now = Date.now(); return recentDecisions.map(r => `${Math.round((now - r.at) / 60000)}m ago: ${r.name} - ${r.why}`) }
async function start (b) {
  bot = b
  base.setDepositKeep(bandKeep) // (the deposits' one keep: base.depositKeepOf)
  if (mem.get().bedHome) { mem.set('bed', mem.get().bedHome); mem.set('bedHome', null) } // (cut off in a camp's bed: mine is the one at home - sleepHere)
  // the planner exists from the start: until the first plan, unsourced() answered "sourced" for everything (audit #36)
  try { mats.getPlanner(bot) } catch {}
  // respawned inside the safehouse: the door shut before anything else (a door left open under a patrol was a window
  // for their arrows at every respawn, 2026-09-26)
  bot.on('sleep', () => { try { mem.set('sleptDay', day.dayNo(bot)) } catch {} }) // (the spider night's phantom limit: the last night slept)
  try { if (mem.get().sleptDay == null) mem.set('sleptDay', day.dayNo(bot)) } catch {} // (none on record: counted from now, never an unlimited run)
  bot.on('spawn', () => { siteSeenJob = null; setTimeout(() => { try { if (bot.entity && move.insideHut(world.feetPos(bot))) hut.shutDoor(bot).catch(() => {}) } catch {} }, 1500) })
  baseZone()
  orchard.setZone()
  pen.setZone(); pen.cows.setZone()
  const bj = mem.get().build
  build.registerBuilt() // (before the plan is read: one that does not load leaves its build standing here unknown)
  if (bj) { try { await build.setJob(bot, bj.name, bj.origin, { exactWood: bj.exactWood === true }) } catch (e) { log('dir', `couldn't load build ${bj.name}: ${e.message}`) } }
  // a saved base with no box on record gets it from its build (saved while the job was still loading: our own hub read as
  // someone else's place, 2026-10-06) - before the foreign start, whose prune then forgets the wrong record
  for (const [k, r] of Object.entries(mem.get().bases || {})) {
    if (!r || r.box || !r.build || !r.build.name || !r.build.origin) continue
    const same = q => q && !q.box && q.build && q.build.name === r.build.name && q.build.origin && q.build.origin.x === r.build.origin.x && q.build.origin.y === r.build.origin.y && q.build.origin.z === r.build.origin.z
    try { const box = await build.boxFor(bot, r.build.name, r.build.origin, r.build.prefs); mem.update(mm => { const cur = mm.bases && mm.bases[k]; if (same(cur)) cur.box = box }); log('base', `base "${k}" box from its build: ${box.x1}..${box.x2} ${box.z1}..${box.z2}`) } catch (e) { log('base', `base "${k}" box: ${e.message}`) }
  }
  bootReady = true
  // someone else's place round us, known before the first decision - judged once our own build and zones are known (before
  // them, the castle's far side read as someone else's; audit). Then on its own beat
  try { foreign.start(bot); await foreign.scan() } catch (e) { log('foreign', 'start threw: ' + e.message) } // (jobs saved before the wood rule: any wood, as they were built)
  loop()
}

function info () { return current ? { name: current.name, detail: current.why, forSec: Math.round((Date.now() - current.since) / 1000) } : null }
function setPaused (p) { const was = paused; paused = !!p; if (paused) { control.abort(); move.stopMoving(bot) } if (was !== paused) log('dir', paused ? 'paused' : 'resumed') }
async function waitIdle (maxMs = 30000) { const t0 = Date.now(); while (running && Date.now() - t0 < maxMs) await move.sleep(200) }
function forceTask (name) { if (!TASKS[name]) return false; override = name; control.abort(); return true }

module.exports = { focus, recent, start, info, setPaused, forceTask, decide, TASKS, waitIdle, isPaused: () => paused, isReady: () => bootReady }
