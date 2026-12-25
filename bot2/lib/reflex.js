'use strict'
// SURVIVAL REFLEXES - a 200ms loop that owns the body whenever the body is in danger. While a
// reflex is active every skill pauses (move.goTo aborts and waits; skills call waitClear()).
// Order: air > lava/fire > creeper > melee/ranged threat > low-hp retreat > eat. A skill may hold a bounded DIVE
// (startDive/endDive): the one declared exception to the air reflex.
const { goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')
const combat = require('./combat')
const world = require('./world')
const inv = require('./inventory')
const { log } = require('./log')

const HOSTILE = new Set(['zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'parched', 'spider', 'cave_spider', 'creeper', 'witch', 'slime', 'magma_cube', 'silverfish', 'endermite', 'pillager', 'vindicator', 'evoker', 'ravager', 'vex', 'phantom', 'zombie_villager', 'piglin_brute', 'hoglin', 'zoglin', 'blaze', 'ghast', 'wither_skeleton', 'guardian', 'elder_guardian', 'breeze', 'creaking'])
const RANGED = new Set(['skeleton', 'stray', 'bogged', 'parched', 'pillager', 'witch', 'blaze', 'ghast', 'breeze', 'trident_drowned'])
// WHAT IT IS TO A FIGHT, asked of the mob and not of its name: a drowned with a TRIDENT in its hand (one in sixteen of them) is an archer - 8 a throw on normal, 12 on hard,
// every two seconds, through water at full speed and from as far as it sees. By name it was a biter: six throws took 20 hp in 16s through iron armour, no row ever began and
// the bot ate and stood on the shore in its sight, 2026-12-24 07:34; twice more on 2026-11-15. (thrown: one that struck us from past arm's length, should its hand not be told)
const thrown = new Set()
function kind (e) { if (!e || e.name !== 'drowned') return e ? e.name : ''; const h = e.heldItem || (e.equipment && e.equipment[0]); return (h && h.name === 'trident') || thrown.has(e.id) ? 'trident_drowned' : 'drowned' }
// (by day it lets be who is on dry land - its hand is no reason to hide from a river, to stop the work beside it or not to eat there - till it has thrown: then it goes on after us)
function letsBe (e) { return !!bot.time && !!bot.time.isDay && !(bot.thunderState > 0.5) && !world.feetInWater(bot) && !(lastHurtBy && lastHurtBy.id === e.id && Date.now() - lastHurtAt < 10000) }
const shoots = e => !!e && RANGED.has(kind(e)) && !(e.name === 'drowned' && letsBe(e))
let creeperTrail = [] // (the creeper row's body samples, the last ~1s: see its stalled/hurtByOther tests)
let creeperSaid = { stall: false, hurt: false }
const CREEPER_FIGHT = true // (the stand-and-strike branch below - audited 2026-10-02)
let creeperMode = null // 'fight' | 'run': said once per change in an encounter
let creeperBackUntil = 0 // the step back after a strike
let creeperFight = null // {id, closest, since}: the stand's progress (a stand-off is let go)
let fightTarget = null // the creeper the physics-tick strike watches
let fightAt = 0 // when the row last stood to it: the strike acts only on a stand the row holds NOW
const behind = new Map() // creeper id -> creeperBehind's answer
const creeperIgnore = new Map() // creeper id -> until: a stand-off let be
const NEVER_MELEE = new Set(['creeper', 'ghast', 'warden', 'wither', 'elder_guardian', 'ravager'])

let bot = null
let active = null // {kind, since, detail}
let busy = false // an async reflex action is running
let busySince = 0; let busySaid = false // (how long it has been running - said once past 3s)
// EVERY REFLEX ACTION HAS A DEADLINE: an action that never ends holds `busy` and every row waits on it - cornered by a
// pillager, the wall-off's two placings had no time limit and the bot stood 12s under fire, "flee" and no key, and died
// (2026-09-28). The action may run on; the rows go on at its deadline. (`kind`: its row, let go at the deadline too.)
// ...and at its deadline the action is STOPPED, not left running under the rows it held off (two intents on one body - the
// one-runner rule): `act` is started here as act(gen), long ones ask busyAborted(gen) between their steps, and `stop`
// ends what is under way (the dig, the bite, the planner's goal); audit 2026-09-28.
let busyGen = 0
const abortedGens = new Set()
function busyAborted (g) { return abortedGens.has(g) }
// (THE BODY'S OWN EMERGENCY ENDS IT EARLY - bodyEmergency, asked each tick: a hole dug beside a river filled, the dig in it went
//  on afloat, and the air row waited for "dig in" while the bot drowned in thirteen seconds, 2026-12-23 01:39)
let busyNow = null // { label, cut(why) }: the action running
function runBusy (label, act, ms, kind = null, stop = null) {
  const my = ++busyGen
  busy = true
  let timer = null
  const p = typeof act === 'function' ? Promise.resolve().then(() => act(my)) : act
  const dl = new Promise(resolve => { timer = setTimeout(() => resolve('deadline'), ms) })
  let cutWhy = null; const mine = { label }
  const cut = new Promise(resolve => { mine.cut = why => { cutWhy = why; resolve('cut') } })
  busyNow = mine
  return Promise.race([Promise.resolve(p).then(() => 'done', () => 'done'), dl, cut]).then(res => {
    clearTimeout(timer)
    if (busyNow === mine) busyNow = null
    if (res !== 'done') {
      abortedGens.add(my); if (abortedGens.size > 64) abortedGens.delete(abortedGens.values().next().value)
      try { if (stop) stop() } catch {}
      log('reflex', cutWhy ? `busy ${label} cut short: ${cutWhy} - the rows go on` : `busy ${label} ran out after ${ms}ms - stopped, the rows go on`)
      if (kind && active && active.kind === kind) clearActive()
    }
    if (busyGen === my) busy = false
  })
}
// what no action is worth finishing for (pure): the air row's own lines - 2s under, or 70% of a breath - or the head in a block for longer
// than a landing takes. The rows' own answers to the two are never cut by them
const EMERGENCY_OWN = new Set(['into the boat', 'break the hull', 'dig to air', 'climb out', 'dig out', 'powder snow'])
function bodyEmergency ({ label, underMs, air, diving, buriedMs, lava = false, bitten = false }) {
  if (EMERGENCY_OWN.has(label)) return null
  if (lava) return 'I am in lava' // (4 hp each half second: a bite of 1.6s is most of a life; audit)
  if (bitten && label === 'dig in') return 'bitten in the open hole' // (what bites is in it or at its side: no block more is dug under it)
  if (underMs > 0 && !diving && (underMs > 2000 || air < AIR_MS * 0.7)) return `under water, ${(air / 1000).toFixed(1)}s of air left`
  return buriedMs > 600 ? 'my head is in a block' : null
}
const stopDig = () => { try { bot.stopDigging() } catch {} }
const stopWalk = () => { try { bot.pathfinder.setGoal(null) } catch {} bot.clearControlStates() }
let dressFailed = null // the better-armour key a wear attempt left unchanged (cleared when the inventory changes)
let submergedSince = 0
let hullTried = 0; let hullTries = 0 // (the last try at the boat beside me, and how many since the head was last out)
let lastAttackAt = 0
let tally = null // (the fight's own count, said at its end: swings, hits landed, mobs fought, the most within 6 at once - two zombie fights of 10s and 7-9 hp said nothing of why, 2026-12-23)
let lastHurtAt = 0
let lastHurtBy = null
let wasSealed = false // (sealedIn, the last tick: said as it begins, once a minute at most)
let sealedSaidAt = 0
let lastEatFail = 0
let enabled = true
let fleeTarget = null
let diedAt = 0
let lastLogKey = ''

// OUR air clock. bot.oxygenLevel is not trusted: on this server it was seen stuck at 5 on dry land. A player has
// 300 ticks (15s) of air; under water it runs down a tick a tick, in air it comes back four a tick.
const AIR_MS = 15000
let airMs = AIR_MS
let airAt = 0
function trackAir (now) {
  const under = world.headInWater(bot)
  if (under) { if (!submergedSince) submergedSince = now } else { submergedSince = 0; hullTries = 0; if (lidTried.n) lidTried = { k: null, n: 0 } }
  const dt = airAt ? now - airAt : 0; airAt = now
  airMs = under ? Math.max(0, airMs - dt) : Math.min(AIR_MS, airMs + 4 * dt)
}

// A DIVE: a skill's declared, bounded exception to the air reflex (clay.js goes down to dig a river bed). While
// it holds, a head under water is not an emergency - until the underwater time passes its budget (never past
// DIVE_HARD_MS), the air left runs under a reserve, the body is hurt, a hostile (a drowned) comes within 8, or
// another reflex takes the body. Then the dive is BROKEN for good and the air reflex surfaces us as it always
// does. Every other reflex keeps its priority; the skill ends the dive itself (endDive) once its head is out.
const DIVE_HARD_MS = 11000
const AIR_RESERVE_MS = 4000
let dive = null // { maxMs, hp, broken }
function startDive (maxMs = DIVE_HARD_MS) { dive = { maxMs: Math.min(maxMs, DIVE_HARD_MS), hp: bot.health, broken: null } }
function endDive () { const d = dive; dive = null; return d ? d.broken : null }
function diveBroken () { return dive ? dive.broken : null }
function diving () { return !!dive && !dive.broken } // (a declared dive holds the body like a reflex row - the director's hideout watch waits on it)
function diveHolds (now) {
  if (!dive || dive.broken) return false
  const under = submergedSince ? now - submergedSince : 0
  if (bot.health > dive.hp) dive.hp = bot.health // (regeneration raises the mark; only a loss counts)
  const h = hostiles(8)[0]
  const why = under >= dive.maxMs ? `under ${Math.round(under / 100) / 10}s` : submergedSince && airMs < AIR_RESERVE_MS ? `air low (${Math.round(airMs / 100) / 10}s left)`
    : bot.health <= dive.hp - 1 ? `hurt (hp ${Math.round(bot.health)})` : h ? `${h.e.name} ${h.d.toFixed(1)}b` : active && active.kind !== 'air' ? `${active.kind} reflex` : null
  if (!why) return true
  dive.broken = why
  log('reflex', `dive broken: ${why} - surfacing`)
  try { if (bot.targetDigBlock) bot.stopDigging() } catch {} // (the body is ours now: no dig left running under water)
  return false
}

// NO FIGHT PICKED AGAIN THAT WAS JUST LOST: a flee straight out of a fight with that mob marks the hp the fight began at;
// no charge at it until the hp is back over that. Fight at 20, flee at 10, eat, fight again at 10, flee, fight at 5 -
// the pillager's death spiral (2026-09-28; audit)
const fledFrom = new Map() // entity id -> hp the lost fight began at
let fightStartHp = null; let fightTargetId = null
const noChase = new Map() // entity id -> until: a target the engagement got nowhere with (engagementStalled) - not picked again till then
let chase = null // { id, best, at, last, hp }: the engagement's clock - the target, its closest distance, the last progress, the last tick, the hp then
let landedAt = 0 // (the last hit of ours the server confirmed on anything - its damage_event names us as the source)
// AN ENGAGEMENT THAT GETS NOWHERE - fought or covered from, whichever the tick chose - ends: nothing changed for 15s (no block
// closed, no hit of ours landed, no hp of ours lost) and the target and every shooter in sight are let go a minute (noChase),
// the body handed back. Progress was "a block nearer" alone and only while out of reach: in a dug hole under the hillside, a
// pillager camped 2.5-4b off above it, the chase clock reset at every tick it read 3.5b or less, fight (no path up, no swing
// in reach) and cover (no step to take, a wall tried) took turns every few seconds, and nothing was exchanged for 11 minutes
// while the build's walk timed out under the reflex (hp 14 throughout, 2026-10-06). Lost hp IS progress: cover that is being
// shot through is the dig-in's to answer, never let go. ONE clock for the fight and the cover - the turns between them were
// the stand-off; a lapse of 30s starts a new one (the eat-and-cover spells between ran 5s+; audit)
// (fight: a fight's own progress is what it does to them. A body shot by one it did not get at "made progress" with every bolt, and stood at a fence till dead, 2026-12-25 00:13, twice)
function engagementStalled (target, d, hs, now, fight = false) {
  if (!chase || now - chase.last > 30000) chase = { id: target.id, best: d, at: now, last: now, hp: bot.health }
  // (ONLY TIME SPENT AT IT COUNTS: the quiet between two fights was counted too - a zombie dead, 18s of peace, a skeleton in sight: "nothing exchanged in 15s"
  //  0.2s into it, and every shooter let go a minute, 2026-12-23 12:26:34, the fight that cost 16 hp after it. Four more like it that day; audit)
  else if (now - chase.last > 1000) chase.at += now - chase.last
  chase.last = now
  // (the nearest mark is the target's own: another target - the patrol's next, or a zombie after the last one died in reach -
  //  starts its own "nearer", never measured against the last one's 1b; the clock itself runs on)
  if (chase.id !== target.id) { chase.id = target.id; chase.best = d }
  if (bot.health > chase.hp) chase.hp = bot.health // (healed: a later loss counts from here)
  if (d < chase.best - 1 || landedAt > chase.at || (!fight && bot.health < chase.hp - 0.5)) { chase.best = Math.min(d, chase.best); chase.at = now; chase.hp = bot.health; return false }
  if (now - chase.at <= 15000) return false
  noChase.set(target.id, now + 60000); if (fight) notGot(target)
  for (const h of hs) if (shoots(h.e) && h.d < 24) noChase.set(h.e.id, now + 60000)
  log('reflex', `${active ? active.kind : 'engagement'}: nothing exchanged in 15s (${target.name} ${d.toFixed(1)}b, no hit landed, no hp lost, no block closed) - it and every shooter in sight let go a minute`)
  chase = null; try { bot.pathfinder.setGoal(null) } catch {}
  clearActive()
  return true
}
// (a fight is LOST when it ends - however it ends - more than 4 hp down: "fight done" when the pillager stepped out of
//  sight left no mark, and the bot charged it again at hp 11, 2026-09-28)
const LOST_FIGHT_HP = 4
function noteFightEnd () {
  if (fightTargetId != null && fightStartHp != null && bot.health < fightStartHp - LOST_FIGHT_HP) fledFrom.set(fightTargetId, Math.max(fledFrom.get(fightTargetId) || 0, fightStartHp))
}
function setActive (kind, detail) {
  // (the safehouse run ends whenever the body goes to anything else - its walk left driving against a creeper's flight; audit)
  if (safeRun && !(kind === 'flee' && /- to the safehouse$/.test(detail || ''))) { safeRun = null; try { bot.pathfinder.setGoal(null) } catch {} }
  if (kind !== 'shoot') endDraw(kind) // (the body is another reflex's now: the string goes)
  if (kind !== 'flee') coverTrail.length = 0 // (only cover ticks unbroken by another row read as pinned - a pause elsewhere is no pin; audit)
  if (kind !== 'fight') fightCornered = false
  if (active && active.kind === 'fight' && kind !== 'fight') noteFightEnd()
  if (kind === 'fight' && (!active || active.kind !== 'fight')) { fightStartHp = bot.health; tally = { swings: 0, landed: 0, ids: new Set(), most: 0 } }
  if (kind === 'flee' && active && active.kind === 'fight' && fleeTarget && fightStartHp != null) fledFrom.set(fleeTarget.id, Math.max(fledFrom.get(fleeTarget.id) || 0, fightStartHp))
  if (!active || active.kind !== kind) {
    active = { kind, since: Date.now(), detail }
    const key = kind + ':' + (detail || '')
    if (key !== lastLogKey) { lastLogKey = key; log('reflex', `${kind}${detail ? ' - ' + detail : ''} (hp ${Math.round(bot.health)} food ${bot.food})`) }
  } else active.detail = detail
}
let blocking = false
let pourDepth = 0 // (a pour's own click is under way: act.pour / farm watering - the full-bucket guard lets it through)
async function pouring (fn) { pourDepth++; try { return await fn() } finally { pourDepth-- } }
function shieldUp () { if (!blocking) { try { bot.activateItem(true); blocking = true } catch {} } }
function shieldDown () { if (blocking) { try { bot.deactivateItem() } catch {} blocking = false } }
function clearActive () {
  endDraw('released')
  shieldDown()
  riseY = null
  fightCornered = false
  if (active && active.kind === 'fight') noteFightEnd()
  if (active) {
    log('reflex', `${active.kind} done after ${Math.round((Date.now() - active.since) / 100) / 10}s (hp ${Math.round(bot.health)})${active.kind === 'fight' && tally ? ` - ${tally.swings} swings with ${bot.heldItem ? bot.heldItem.name : 'the hand'}, ${tally.landed} landed, ${tally.ids.size} fought, ${tally.most} within 6 at most, hp ${Math.round(fightStartHp)} before` : ''}`)
    active = null; lastLogKey = ''
    try { bot.pathfinder.setGoal(null) } catch {}
    try { bot.clearControlStates() } catch {}
  }
}

const provoked = new Map() // enderman id -> when it last hit us
let waterRun = null // { id, at, from }: the run to water from an enderman (one that does not move gives the water up)
const waterGaveUp = new Set() // enderman ids whose water did not work out
function hostiles (maxDist = 24) {
  const me = bot.entity.position
  const out = []
  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position || !e.name) continue
    // (and an enderman that has hit us lately: neutral until provoked, then the most dangerous thing about - left out, the
    //  eat row ate beside it and no row but a hit's 3s answer saw it; 2026-10-03, audit)
    if (!HOSTILE.has(e.name) && !(e.name === 'enderman' && Date.now() - (provoked.get(e.id) || 0) < 30000)) continue
    const d = e.position.distanceTo(me)
    if (d <= maxDist) out.push({ e, d })
  }
  out.sort((a, b) => a.d - b.d)
  return out
}

// A mob on the surface - at or over the top ground of its column (leaves and logs are not ground): what can walk to the
// door or shoot at it. One in the caves under the mountain is not: cave skeletons 17-24 blocks off kept the bot in the
// safehouse a whole morning, in daylight, the build standing still (2026-09-26). (Here, beside hostiles(), so the
// director's hideout and the safehouse door's seal ask the same question.)
function onSurface (e) {
  try {
    const p = e.position.floored()
    const g = world.groundY(bot, p.x, p.z, p.y + 24)
    return g == null || p.y >= g
  } catch { return true }
}
// Line of sight to e from `eye` (default our own eyes): no full block on the way.
// ANY PART OF IT IN VIEW, for the blade: a player strikes what shows. The one point of canSee lies behind the edge of the block it stands on, or of the hole it stands in, and the body stood
// beside a creeper in reach with 0 swings (2026-12-24 09:22: 3.8s of it)
function partSeen (e, eye) {
  const h = e.height || 1.6; const w = (e.width || 0.6) / 2 - 0.05; const p = e.position
  const near = (v, m) => Math.max(m - w, Math.min(v, m + w)) // (its near side: what the blade meets)
  const x = near(eye.x, p.x); const z = near(eye.z, p.z)
  return [0.8, 0.98, 0.5, 0.15].some(k => {
    const t = new Vec3(x, p.y + h * k, z); const dir = t.minus(eye); const len = dir.norm(); if (len < 0.3) return true
    for (let s = 0.2; s < len; s += 0.2) { const b = bot.blockAt(eye.plus(dir.scaled(s / len)).floored()); if (b && b.boundingBox === 'block' && blocksLine(b, eye, t)) return false }
    return true
  })
}
function canSee (e, eye = null) {
  try {
    eye = eye || bot.entity.position.offset(0, 1.62, 0)
    const tgt = e.position.offset(0, (e.height || 1.6) * 0.8, 0)
    const dir = tgt.minus(eye)
    const len = dir.norm()
    if (len < 1) return true
    const step = dir.scaled(1 / len)
    for (let t = 0.5; t < len; t += 0.5) {
      const p = eye.plus(step.scaled(t))
      const b = bot.blockAt(p.floored())
      if (b && b.boundingBox === 'block' && blocksLine(b, eye, tgt)) return false
    }
    return true
  } catch { return true }
}
// (A THIN BLOCK STOPS A LINE ONLY WHERE IT STANDS: a door, an open trapdoor, a fence or a slab counted as a full cube - and the
//  first sample lies in our own cell, so in any doorway the bot saw nothing at all: no fight, no strike, a creeper in the open
//  read as hidden, 2026-12-22 21:32. The game's own line is against the shapes; audit 123)
// (`grow`: the shapes that much bigger on every side, for a line that must clear them)
function blocksLine (b, from, to, grow = 0) {
  const shapes = b.shapes
  if (!shapes || !shapes.length) return true
  const o = [from.x - b.position.x, from.y - b.position.y, from.z - b.position.z]
  const d = [to.x - from.x, to.y - from.y, to.z - from.z]
  return shapes.some(s => {
    let t0 = 0; let t1 = 1
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-9) { if (o[i] < s[i] - grow || o[i] > s[i + 3] + grow) return false; continue }
      const a = (s[i] - grow - o[i]) / d[i]; const c = (s[i + 3] + grow - o[i]) / d[i]
      t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c))
      if (t0 > t1) return false
    }
    return true
  })
}

// THE HURT LINE: the hp at which one more exchange can kill - two hits of this difficulty's zombie (vanilla 2 / 3 / 4.5
// on easy / normal / hard, the common melee; unknown difficulty counts as hard), after the worn armour's cut (vanilla:
// max(points/5, points - damage/2) out of 25). Unarmoured on hard that is 9, in full iron 4.4. The reflex breaks
// off a fight at it; the director ends a trip outside at it and heals (director.tooHurt). One number for both.
function hurtLine () {
  const hit = { peaceful: 0, easy: 2, normal: 3, hard: 4.5 }[bot && bot.game && bot.game.difficulty]
  const dmg = hit == null ? 4.5 : hit
  const pts = inv.armorPoints(bot)
  const cut = Math.min(20, Math.max(pts / 5, pts - dmg / 2)) / 25
  return 2 * dmg * (1 - cut)
}

// CAN WE AFFORD THE CHARGE: the arrows taken on the way in and while the fight lasts, from every shooter in sight -
// the charged one's mostly on the shield when there is one - must leave us above the hurt line. "A shield or two armour
// pieces" charged a pillager patrol 9-14b off: one on the shield, the others shooting from the side, 20 -> 8 hp in six
// seconds and dead at the safehouse door (2026-09-25).
const SHOOTER_DPS = { trident_drowned: 3.5, skeleton: 2.2, stray: 2.2, bogged: 2.2, parched: 2.2, pillager: 2.5, witch: 3.5, blaze: 3, breeze: 2, ghast: 2 } // (pillager: a crossbow bolt is 4-5 hp every 1.5-2.5s - it took 20 hp in 55s; audit 2026-09-28)
const MOB_HP = { skeleton: 20, stray: 20, bogged: 16, parched: 16, pillager: 24, witch: 40, blaze: 20, breeze: 30, ghast: 10 }
// (a witch's harm and poison are MAGIC: armour takes nothing off them. At dps 2, armour-discounted, iron armour made a
//  witch at 5.4b worth charging: hp 15 -> 1 in 11s, and the night's second death followed, 2026-09-28. 3.5 a second -
//  harming 6 a splash, poison on top - and 40 hp for the heals it drinks. A shield blocks none of it: the splash
//  shatters on it and the effect lands all the same; audit)
const MAGIC = new Set(['witch'])
// A WITCH'S REACH: it throws from 10 and walks after us, and the splash lands 4 round where it breaks - harming took 5 hp at
// 12.2b, and poison and slowness the rest, 2026-10-06. Past 16 (its follow range too) it is outrun; inside, it is no place
// to stop - for a bite either. ONE number for the flee's end and the meal's veto
const WITCH_CLEAR = 16
// `hs`: every hostile in range, the never-melee ones too - a ghast's fireballs land on the way in as well as a
// skeleton's arrows; handed the melee list, the ghast was never counted and a charge under it read as free (2026-09-27)
// A TRIP THAT IS NOT WORTH A DEATH: the director marks an optional gathering trip cautious - a charge then wants hp 18
// and nothing else hostile in sight; the answer otherwise is cover. Coal was never worth the 250 items scattered in a
// valley under a skeleton, 2026-09-28; audit
let cautious = false
function setCautious (on) { cautious = !!on }
// A SHOOTER IN REACH NOW: the run in at most half a second - (5 - 3) / 4.5 - one arrow at most, and every second of cover
// after it is its arrows for nothing. At 3.5 a skeleton 3.6b off in the mine (a zombie beside it, hp 17) was "the run in":
// the trip's caution took cover in an open cave - two of eleven blocks went in, nothing solid to set the rest on - then dug
// in, 9s at it, hp 17 -> 3, and the director's heal walked out of the hole into it, dead with the iron armour on,
// 2026-11-15 23:34. Held to 6.5 once fighting it: a skeleton steps back as it is closed on (the old 3.5/5 pair's reason)
const SWING_NEAR = 5; const SWING_HOLD = 6.5
// (ON OUR LEVEL - a step up or down: the run in is over level ground. A skeleton on a cave ledge 4 up and 2.5 across is 4.7b
//  and no swing reaches it - charged, the bot stood under it shot to the hurt line; that one has the run-in reckoning; audit F94-1)
function inSwingReach (e, d) {
  if (!e || !e.position || Math.abs(e.position.y - bot.entity.position.y) > 2) return false
  return d < SWING_NEAR || (!!active && active.kind === 'fight' && fightTargetId === e.id && d < SWING_HOLD)
}
// COVER THAT COSTS MORE THAN THE BLADE: one skeleton in an open cave, cover, a wall, a bite and a second's fight by turns for 27s, 14 hp to 4 - and every turn the
// charge was refused for having fled it before and for the trip's caution, while 2.6s of swings would have ended it, 2026-12-23 12:27. Three hp lost since
// this cover began, and the shooter the only one that sees us: neither of the two is asked any more, nor the spare hit for the run in - what the exchange
// leaves over the hurt line decides. Kept for the time a fight takes, or it is flight again at the first step in
let coverRun = null // { from, last }: cover taken without a gap of 3s
let coverCharge = null // { id, until, at, d }
const coverNo = new Map() // entity id -> until: a charge out of lost cover that came no nearer
function noteCover () { const now = Date.now(); if (!coverRun || now - coverRun.last > 3000) coverRun = { from: now, last: now }; else coverRun.last = now }
function coverLost (e, hs, d) {
  const now = Date.now(); if (MAGIC.has(e.name)) return false
  for (const [id, t] of coverNo) if (t < now) coverNo.delete(id)
  if (coverNo.has(e.id)) return false
  if (hs.some(h => h.e !== e && shoots(h.e) && h.d < 24 && canSee(h.e))) return false
  if (coverCharge && coverCharge.id === e.id && now < coverCharge.until) {
    // (no block nearer in 2.5s: on a ledge, over a gap - under it is the worst place to stand. Cover again, and not asked for a minute; audit)
    if (now - coverCharge.at > 2500 && d > coverCharge.d - 1 && !inSwingReach(e, d)) { coverCharge = null; coverNo.set(e.id, now + 60000); log('reflex', `no nearer to the ${e.name} (${d.toFixed(1)}b) in 2.5s - cover again`); return false }
    return true
  }
  if (!coverRun || now - coverRun.last > 3000) return false
  const lost = hurtLog.filter(q => q.at >= coverRun.from && now - q.at < 8000).reduce((a, q) => a + q.d, 0)
  if (lost < 3) return false
  coverCharge = { id: e.id, until: now + 8000, at: now, d }
  log('reflex', `cover from the ${e.name} has cost ${lost.toFixed(0)} hp in ${((now - coverRun.from) / 1000).toFixed(0)}s (hp ${Math.round(bot.health)}) - the blade, if what is left of me allows it`)
  return true
}
function chargeAffordable (shooter, hs, hp) {
  // (never with a creeper about: a charge walks into the fuse - a blast was 6.4 of the last death's 20; audit)
  if (hs.some(h => h.e.name === 'creeper' && h.d < 12 && canSee(h.e))) return false
  // (CORNERED: a cover flight that cannot move with the shooter a few steps off and seeing us - every second stood there is
  //  its arrows for nothing, and only the blade ends them. Not weighed against the hurt line: the other choice was never
  //  "unhurt", it was standing still shot till dead - in a dug hole, a skeleton at the rim, 9 -> 0 held still, 2026-10-07)
  if (pinnedClose(shooter.e, shooter.d) && inv.bestWeapon(bot)) return true
  // (a shooter already in sword reach is no charge: the trip's caution and an earlier flight from it are for the run IN -
  //  at 2.4b, hp 17, iron sword and chestplate, a gather trip's caution took cover from a skeleton, the edge of a drop held
  //  the flight, and it shot the bot dead in 18s, 2026-10-03)
  const reachNow = inSwingReach(shooter.e, shooter.d)
  const lostNow = coverLost(shooter.e, hs, shooter.d); const pinnedNow = coverPinned() || lostNow // (takeCover: a flight that cannot move, or one that hides from nothing)
  if (!reachNow && !pinnedNow && cautious && (hp < 18 || hs.some(h => h.e !== shooter.e && h.d < 24 && canSee(h.e)))) return false
  for (const id of fledFrom.keys()) if (!bot.entities[id]) fledFrom.delete(id) // (gone from the world: gone from the list)
  { const f = fledFrom.get(shooter.e.id); if (!reachNow && !pinnedNow && f != null && hp < f) return false }
  // (and held out to 5 once fighting it: a skeleton steps back as it is closed on - a fixed 3.5 flipped fight and cover each
  //  tick; audit)
  return exchangeLeft(shooter, hs, hp) > hurtLine() + (reachNow || lostNow ? 0 : 4)
}
// THE EXCHANGE: the hp left once `shooter` is closed on and cut down, every shooter about firing the while. One reckoning for
// the charge (chargeAffordable), the patrol that outguns us (outgunned) and the director's hideout
function exchangeLeft (shooter, hs, hp) {
  // (EVERY shooter about, in sight or not - a patrol's others shoot round the corner: the charge counted one and three
  //  bolts landed 0.65-0.85s apart, 20 -> 8, 2026-10-02; audit)
  // (the CHARGED one always: fled down a slope, a witch 6+ above was out of its own reckoning - dps 0 - and "fight - witch
  //  13.2b (shooter)" ran uphill at it unarmoured, flee and charge by turns, 2026-10-07 05:46)
  const shooters = hs.filter(h => shoots(h.e) && h.d < 24 && (h.e === shooter.e || Math.abs(h.e.position.y - bot.entity.position.y) < 6)) // (not a skeleton in the cave under us)
  const w = inv.bestWeapon(bot)
  const dmg = w ? (/_axe$/.test(w.name) ? 7 : 5) : 1
  const cd = w ? (/_axe$/.test(w.name) ? 1050 : 650) : 400
  const secs = Math.max(0, shooter.d - 3) / 4.5 + (MOB_HP[shooter.e.name] || 20) / (dmg * 1000 / cd)
  const shield = inv.offhandShield(bot)
  // (the charged one by ENTITY: compared as list elements, the fight's own re-check - a fresh {e, d} - never matched,
  //  so the pick said charge and the fight said flee, every tick, shield up at hp 12-16 under a skeleton, 2026-09-27)
  const pts = inv.armorPoints(bot)
  const dps = shooters.reduce((a, h) => a + (SHOOTER_DPS[kind(h.e)] || 2) * (MAGIC.has(h.e.name) ? 1 : (shield && h.e === shooter.e ? 0.2 : 1) * (1 - Math.min(20, pts) / 25)), 0)
  // (and never thinner than the damage being taken NOW, and a whole hit to spare: a 0.03 margin charged a patrol, 2026-10-02)
  const now = Date.now(); const taken = hurtLog.filter(q => now - q.at < 5000).reduce((a, q) => a + q.d, 0) / 5
  // (the hit to spare is for the run IN: a shooter already in sword reach is no run - turning from a skeleton at 2.5b to take
  //  cover put its arrows in our back, 17 -> 11, while 2.6s of swings ended it, 2026-10-02)
  return hp - secs * Math.max(dps, taken)
}
// OUTMATCHED IN REACH: two or more melee mobs closing, cut down one at a time, every one of them hitting the while - the hp
// left at the end of it. The hurt line alone weighed one mob: two zombies in the new mine took an unarmoured body from 20 to 8
// in 3.5s of "fight - zombie (close)", the flee at 8 stuck in the cave and the next fight at 10 was the last, 2026-11-16 02:57
// (MELEE_HIT: vanilla's normal-difficulty hit, scaled by the difficulty as the game does; a mob being struck is knocked back
//  and lands about half its hits - the target's rate halved; armour as the shooters' reckoning cuts it)
const MELEE_HIT = { zombie: 3, husk: 3, drowned: 3, zombie_villager: 3, spider: 2, cave_spider: 2, silverfish: 1, endermite: 2, vindicator: 13, piglin: 5, piglin_brute: 7, zombified_piglin: 5, hoglin: 6, zoglin: 6, slime: 4, magma_cube: 6, wither_skeleton: 8 }
const MELEE_HP = { zombie: 20, husk: 20, drowned: 20, zombie_villager: 20, spider: 16, cave_spider: 12, silverfish: 8, endermite: 8, vindicator: 24, piglin: 16, piglin_brute: 50, zombified_piglin: 20, hoglin: 40, zoglin: 40, slime: 16, magma_cube: 16, wither_skeleton: 20 }
function isMeleeMob (e) { return !RANGED.has(kind(e)) && !NEVER_MELEE.has(e.name) && e.name !== 'enderman' }
let spiderFought = null // (the lone spider being fought out: tick's `loneSpider`)
function meleeExchange (target, hs, hp, radius = 6, least = 2) {
  const me = bot.entity.position
  const near = hs.filter(h => isMeleeMob(h.e) && h.d < radius && Math.abs(h.e.position.y - me.y) < 3)
  if (near.length < least || !near.some(h => h.e === target)) return null
  const diff = bot.game && bot.game.difficulty
  const scale = d => diff === 'peaceful' ? 0 : diff === 'easy' ? Math.min(d / 2 + 1, d) : diff === 'normal' ? d : d * 1.5 // (unknown: as hard - the hurt line's own default)
  const cut = 1 - Math.min(20, inv.armorPoints(bot)) / 25
  const w = inv.bestWeapon(bot)
  const rate = (w ? (/_axe$/.test(w.name) ? 7 : 5) : 1) * 1000 / (w ? (/_axe$/.test(w.name) ? 1050 : 650) : 400)
  const order = [target].concat(near.filter(h => h.e !== target).sort((a, b) => a.d - b.d).map(h => h.e))
  let alive = order.slice(); let taken = 0
  for (const e of order) {
    const t = (MELEE_HP[e.name] || 20) / rate
    taken += t * alive.reduce((a, o) => a + scale(MELEE_HIT[o.name] || 3) * cut * (o === e ? 0.5 : 1), 0)
    alive = alive.filter(o => o !== e)
  }
  return { left: hp - taken, near }
}
// OUTGUNNED: the shooters about would take us to the hurt line before the nearest of them is cut down - the exchange's own
// arithmetic, never a kit rule. "No shield and under 8 armour" read a patrol of four crossbows as a fair fight for an iron
// helmet, chestplate and shield (8 points), and the bot covered and fought by turns 40b from its safehouse, 20 -> 0 in 62s,
// 2026-10-07 13:33 (four pillagers: 5.4 hp a second through that kit, a pillager's 24 hp three seconds of an iron blade)
// `hs`: [{ e, d }] - the caller's list (the director's hostiles round home, the reflex's own)
function outgunned (hs, hp = bot.health) {
  const sh = hs.filter(h => shoots(h.e) && h.d < 24)
  if (!sh.length) return false
  const n = sh.reduce((a, b) => (a.d <= b.d ? a : b))
  return exchangeLeft(n, hs, hp) <= hurtLine() + (inSwingReach(n.e, n.d) ? 0 : 4)
}
// ONE SHOT FROM EACH: what being seen again costs before cover is had back - a crossbow reloads in ~2s, a bow draws in 1-2
// (SHOOTER_DPS over that, armour off all but magic). Released into sight at hp 5 with two pillagers 8-10b off, "hidden ... back
// to work", the next bolt came 2s later and the bot was dead in 11, 2026-10-07 13:34
const VOLLEY_S = 2
// the shooters' fire on us a second (entities), armour off all but magic - no shield counted: a run or a step shows it no face
function fireDps (sh) {
  const cut = 1 - Math.min(20, inv.armorPoints(bot)) / 25
  return sh.reduce((a, s) => a + (SHOOTER_DPS[kind(s)] || 2) * (MAGIC.has(s.name) ? 1 : cut), 0)
}
function volley (sh) { return fireDps(sh) * VOLLEY_S }
// TOO HURT TO BE SEEN: one volley from the shooters about would put us at the hurt line, and the hp is coming back (food for
// regeneration) - out of their sight the body heals before it goes back to the task's walk. Null: fit to be seen (or no
// healing to wait for: the eat row's and the director's then)
// (and never at full health: healed is as healed as it gets - against three pillagers unarmoured one volley is past the hurt
//  line at hp 20, and the hold froze the body while they lingered; audit)
function tooHurtToShow (sh) {
  if (!sh.length || bot.food < inv.REGEN_FOOD || bot.health >= 20) return null
  const v = volley(sh)
  return bot.health - v <= hurtLine() ? `hp ${Math.round(bot.health)} - one volley (${v.toFixed(1)}) from ${sh.length} shooter${sh.length === 1 ? '' : 's'} is the hurt line: healing out of sight first` : null
}
// NO STILL HOLD HERE: the holds out of a shooter's sight let go of every key, jump too - afloat, the body sinks, and a
// hold hides nothing from a mob that walks or swims up. At hp 3 in a river, "healing out of sight" of a skeleton held
// the body in the water ten seconds while a drowned 6b off came and killed it, 2026-11-16 04:15. In the water, or a
// melee mob within 8 that sees us (or within 4 whatever it sees): no hold - the flee from it, the tread and the bank
function holdUnsafe (me) {
  if (world.feetInWater(bot)) return 'in the water'
  const m = hostiles(10).find(h => isMeleeMob(h.e) && Math.abs(h.e.position.y - me.y) < 4 && (h.d < 4 || (h.d < 8 && canSee(h.e))))
  return m ? `a ${m.e.name} ${m.d.toFixed(1)}b off` : null
}
let holdUnsafeSaidAt = 0
// the director's hideout reach (home within it) - and the safehouse run's when outgunned: one number
const HIDEOUT_REACH = 48
// THE LONG RUN'S OWN EXCHANGE: a run past the short one (28) is seconds in the open under every shooter about - sprinting
// (5.6 b/s) the whole way, their fire on our back. Taken only when that leaves us above the hurt line; cover one move away is
// the better trade otherwise (audit: 40b under four crossbows is ~7s at ~6.8 hp/s)
const SPRINT_BPS = 5.6
function runAffordable (dd, sh, hp = bot.health) { return hp - (dd / SPRINT_BPS) * fireDps(sh) > hurtLine() }
const hurtLog = [] // { at, d }: hp lost, the last seconds (health events)

// THE BOW. A shooter at range was fought only by walking into its arrows with a stone sword (or not at all: hide, flee)
// while two bows and fifteen arrows sat in the chest - and a pillager patrol that never burns camped the safehouse
// (2026-09-25). A player shoots back: full draw (1s), the aim solved for the arrow's own flight - 3 blocks a tick,
// 1% drag a tick, 0.05 gravity - on where the target will be when it lands.
const ARROW_RE = /^(arrow|spectral_arrow|tipped_arrow)$/
function bowReady () { const its = bot.inventory.items(); return its.some(i => i.name === 'bow') && its.some(i => ARROW_RE.test(i.name)) }
// pitch (radians, up +) that puts a full-draw arrow at horizontal distance h and height dy; and its flight time in ticks
function bowPitch (h, dy) {
  const fly = th => {
    let x = 0; let y = 0; let vx = 3 * Math.cos(th); let vy = 3 * Math.sin(th)
    for (let t = 1; t <= 100; t++) { x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05; if (x >= h) return { y, t } }
    return { y: -Infinity, t: 100 }
  }
  let lo = -0.9; let hi = 0.8
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (fly(mid).y < dy) lo = mid; else hi = mid }
  return { pitch: (lo + hi) / 2, t: fly((lo + hi) / 2).t }
}
function aimBow (e) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  let tgt = e.position.offset(0, (e.height || 1.8) * 0.6, 0)
  const v = e.velocity || { x: 0, z: 0 }
  for (let k = 0; k < 2; k++) {
    const h = Math.hypot(tgt.x - eye.x, tgt.z - eye.z)
    const { t } = bowPitch(h, tgt.y - eye.y)
    tgt = e.position.offset((v.x || 0) * t, (e.height || 1.8) * 0.6, (v.z || 0) * t)
  }
  const dx = tgt.x - eye.x; const dz = tgt.z - eye.z
  const { pitch } = bowPitch(Math.hypot(dx, dz), tgt.y - eye.y)
  return bot.look(Math.atan2(-dx, -dz), pitch, true).catch(() => {})
}
let shots = 0
// THE DRAW is not `busy`: a busy tick returns before the air clock's reflex, the tread and every threat - a draw from
// the water sank the bot (clearControlStates let go of the swim stroke) and a zombie walking up from behind was
// ignored for the whole second (2026-09-27). While it holds, the tick runs on: any other reflex that takes the body
// (setActive) lets the string go at once, and so does a melee mob within 3 or the ground going from under us.
let draw = null // { e, abort } while the bow is drawn
function canDraw () { return !!bot.entity && bot.entity.onGround && !bot.vehicle && !world.feetInWater(bot) }
function endDraw (why) { if (draw && !draw.abort) { draw.abort = why; try { bot.deactivateItem() } catch {} } }
async function shootAt (e) {
  const bow = bot.inventory.items().find(i => i.name === 'bow')
  if (!bow) return false
  const d = draw = { e, abort: null }
  try {
    try { if (!bot.heldItem || bot.heldItem.name !== 'bow') await bot.equip(bow, 'hand') } catch { return false }
    if (d.abort) return false
    shieldDown()
    try { bot.pathfinder.setGoal(null) } catch {}
    for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false) // (sneak stays the edge guard's)
    bot.activateItem()
    const t0 = Date.now()
    // hold the draw, the aim kept on it; let go of it early if it came close (the sword then), went, or anything that
    // hits in melee is within 3 of us, whichever side
    while (Date.now() - t0 < 1100) {
      if (d.abort) return false
      if (!e.isValid || bot.health <= 0 || !canDraw() || e.position.distanceTo(bot.entity.position) < 3.5 ||
        hostiles(3).some(h => !NEVER_MELEE.has(h.e.name))) { endDraw('broke off'); return false }
      await aimBow(e)
      await new Promise(r => setTimeout(r, 50))
    }
    if (d.abort) return false
    await aimBow(e)
    if (d.abort) return false
    bot.deactivateItem()
    shots++
    return true
  } finally { if (draw === d) draw = null }
}

function attackCooldownMs () {
  const h = bot.heldItem ? bot.heldItem.name : ''
  if (h.endsWith('_sword')) return 650
  if (h.endsWith('_axe')) return 1050
  return 400
}

// (THE SERVER LETS ONE ITEM BE IN USE AT A TIME, and takes no new one until that is let go: after a fight with the shield and a bite begun
//  in bed, five bites in a row were ignored - bread 8 and food 16 throughout, hp 12, standing in the hut to heal for 100s - and the first
//  bite after a relog went down, 2026-12-23 02:52. So: let go of whatever is in use before a bite, and of a bite that was refused;
//  never one in bed. The hand flags the server keeps for us - entity metadata 8, bit 1 in use, bit 2 the off hand - said with the miss)
const letGo = () => { blocking = false; try { bot.deactivateItem() } catch {} }
// (THE HAND AS THE SERVER HAS IT: CraftBukkit drops a change of hotbar slot from a sleeper. The bread taken in hand in bed was in ours only,
//  and mineflayer sends no slot it believes it holds: every bite after was a use of the block the server still had there, till the relog.
//  Said again on waking - whatever was equipped in bed - and after a refused bite; audit 160)
const handAgain = () => { try { if (bot.quickBarSlot != null) bot._client.write('held_item_slot', { slotId: bot.quickBarSlot }) } catch {} }
async function doEat () {
  if (bot.isSleeping) return false
  const food = inv.foodItems(bot, { desperate: bot.food <= 6, hurt: bot.health < 20 })[0]
  if (!food) return false
  setActive('eat', food.name)
  let ok = false
  // (bot.consume has no limit of its own: 3s is a bite and a half)
  await runBusy('eat', my => (async () => {
    const before = bot.food
    await bot.equip(food, 'hand')
    letGo()
    await bot.consume()
    log('reflex', `ate ${food.name} -> food ${bot.food}`)
    // a consume that resolves without the hunger bar moving is a refused bite: back off, don't spin
    if (bot.food <= before) lastEatFail = Date.now()
    ok = true
  })().catch(e => { lastEatFail = Date.now(); if (abortedGens.has(my)) return /* (cut or run out: let go then - what is in use now may be a shield or a bow; audit) */; const f = bot.entity && bot.entity.metadata && bot.entity.metadata[8]; letGo(); handAgain(); log('reflex', `the ${food.name} did not go down (${e && e.message}) - in use as the server has it: ${f == null ? 'nothing said' : f}, my hand hotbar ${bot.quickBarSlot} - let go, and the hand said again`) }), 3000, 'eat', letGo)
  if (!ok) lastEatFail = Date.now()
  if (active && active.kind === 'eat') clearActive()
  return ok
}

// Nearest cell reachable by swimming whose head space is air (a place to breathe), or dry land. With `landOnly`,
// dry land only: once the head is out, the cell we float in is always the nearest air - steering to it held the
// bot in place in a river for 12 minutes (2026-09-22) - so the way out is toward land, a step up at most preferred.
function findAir (landOnly = false, { aside = false } = {}) {
  const me = bot.entity.position.floored()
  let best = null; let bestD = Infinity
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) for (let dy = -2; dy <= 6; dy++) {
    if (aside && Math.abs(dx) + Math.abs(dz) < 2) continue // (a way round what is over us: not our own column or the next)
    const x = me.x + dx; const y = me.y + dy; const z = me.z + dz
    const feet = world.at(bot, x, y, z); const head = world.at(bot, x, y + 1, z)
    if (!feet || !head) continue
    if (!(world.isAirish(head))) continue
    if (!(world.isAirish(feet) || world.isWaterBlock(feet))) continue
    const below = world.at(bot, x, y - 1, z)
    const land = below && world.isSolid(below) && world.isAirish(feet)
    if (landOnly && !land) continue
    const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy) * 0.5 - (land ? 2 : 0) + (landOnly && dy > 1 ? 3 * (dy - 1) : 0)
    if (d < bestD) { bestD = d; best = { x, y, z, land } }
  }
  return best
}

// Air the body can SWIM to: a flood through water and air cells only, from where we are - findAir scored air behind
// solid rock as "nearest", and steering at it pressed the bot into a wall under water for twenty seconds, drowned
// (audit 2026-09-28). The nearest cell by strokes with air for the head (land preferred); null when none is reachable.
// (its whole box, 17 x 17 x 19 - six down for a lip that hangs deep, twelve up for the same way seen from under it: stopped at 400 cells it saw five strokes of open water, and a slot in the roof two blocks
//  aside was "none" - the body drifted off and dug at stone until its air was out; ~12ms, only while roofed over)
// `via`: THE WAY'S NEXT COLUMN, what the body steers at - never the air itself: from under a roof the way out was one gap aside, up, and onto the roof's own
// top, "land" right over the head. Steered at that, the body left the gap's edge again and hung under the roof till it drowned, seven starts of seven
// (the auditor's roofs, 2026-12-23). `hold`: the depth the feet keep to pass under a lip
let airHold = null // { y, at }: the depth the way out asks for (airDepthTick)
// every physics tick, as a player holds sneak or jump: a reflex tick of 200ms is a block of sinking
function airDepthTick () {
  if (!airHold || !active || active.kind !== 'air' || busy || pinned || !enabled || Date.now() - airHold.at > 400 || !bot.entity.isInWater) return
  const over = bot.entity.position.y - airHold.y; const v = bot.entity.velocity
  bot.setControlState('jump', over < -0.03)
  if (over > 0.1 && !bot.entity.onGround && v.y > -over * 0.5) v.y -= 0.04 // (sneak's own pull in water: clay.pressDown)
}
function findAirReachable (maxNodes = 5500) {
  const me = bot.entity.position.floored()
  const k = (x, y, z) => `${x},${y},${z}`
  const pass = b => !!b && (world.isAirish(b) || (world.isWaterBlock(b) && b.boundingBox === 'empty'))
  const seen = new Set([k(me.x, me.y, me.z)]); const q = [{ x: me.x, y: me.y, z: me.z, d: 0 }]
  let best = null
  while (q.length && seen.size < maxNodes) {
    const c = q.shift()
    if (best && c.d > best.d + 2) break
    const feet = world.at(bot, c.x, c.y, c.z); const head = world.at(bot, c.x, c.y + 1, c.z)
    if (c.p && !pass(head)) continue // (two cells high, this body: no way for it under a roof its feet alone go through)
    if (feet && head && world.isAirish(head) && (world.isAirish(feet) || world.isWaterBlock(feet))) {
      const below = world.at(bot, c.x, c.y - 1, c.z); const land = !!below && world.isSolid(below) && world.isAirish(feet)
      if (!best || (land && !best.land) || (land === best.land && c.d < best.d)) best = { x: c.x, y: c.y, z: c.z, land, d: c.d, c }
    }
    for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
      const x = c.x + dx; const y = c.y + dy; const z = c.z + dz; const key = k(x, y, z)
      if (seen.has(key) || Math.abs(x - me.x) > 8 || Math.abs(z - me.z) > 8 || y < me.y - 6 || y > me.y + 12) continue
      seen.add(key)
      if (pass(world.at(bot, x, y, z))) q.push({ x, y, z, d: c.d + 1, p: c })
    }
  }
  if (!best) return null
  let n = best.c; let side = null; for (let c = n; c.p; c = c.p) { n = c; if (c.x !== me.x || c.z !== me.z) side = c } // (the first step of the way, and its first one out of this column)
  delete best.c; best.via = { x: n.x, y: n.y, z: n.z }
  // UNDER A LIP THE BODY GOES AT A DEPTH, not at a cell: 1.8 high, it passes a way two high with its feet in the lowest fifth of it. Sunk only till its cell
  // read lower it turned at the lip, jump held, rose, and sank again till it drowned (audit). The depth to keep, and the column it is kept for
  if (side && side.y <= me.y && (side.y < me.y || !pass(world.at(bot, side.x, side.y + 2, side.z)))) { best.via = { x: side.x, y: side.y, z: side.z }; best.hold = side.y + 0.05 }
  return best
}

// A cell under a roof two high that no enderman can reach into: its own head cell's top is solid, and no cell round it
// (the eight beside, a step up or down) holds a three-tall stand. The nearest reachable by walking, within 8 - { here }
// when it is where we stand. Null: none near (read on the enderman's tick only)
function lowRoofRefuge (maxNodes = 300) {
  const me = bot.entity.position.floored()
  const air = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isAirish(b) }
  const tall = (x, y, z) => world.standable(bot, x, y, z) && air(x, y + 2, z)
  const safe = (x, y, z) => { if (air(x, y + 2, z)) return false; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [-2, -1, 0, 1]) /* (a tall cell 2 down beside the nook still reaches in: its top overlaps our body; audit) */ { if ((dx || dz) && tall(x + dx, y + dy, z + dz)) return false } return true }
  const k = (x, y, z) => `${x},${y},${z}`
  const seen = new Set([k(me.x, me.y, me.z)]); const q = [{ x: me.x, y: me.y, z: me.z, d: 0 }]
  while (q.length && seen.size < maxNodes) {
    const c = q.shift()
    if (world.standable(bot, c.x, c.y, c.z) && safe(c.x, c.y, c.z)) return { x: c.x, y: c.y, z: c.z, here: c.d === 0 }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1, -1]) {
      const x = c.x + dx; const y = c.y + dy; const z = c.z + dz; const key = k(x, y, z)
      if (seen.has(key) || Math.abs(x - me.x) > 8 || Math.abs(z - me.z) > 8 || Math.abs(y - me.y) > 3) continue
      if (!world.standable(bot, x, y, z) || (dy === 1 && !air(c.x, c.y + 2, c.z)) || (dy === -1 && !air(x, y + 2, z))) continue // (a step up needs the head room over the cell left, down the room over the cell met)
      if (world.dropAt(bot, x + 0.5, y, z + 0.5) > 0) continue
      seen.add(key); q.push({ x, y, z, d: c.d + 1 })
    }
  }
  return null
}
// WHERE A WALL TOWARD e GOES from the cell the body is in, and whether one was found impossible there: in a castle doorway over
// an open pit the cell before the body had no face to click, and the creeper's row asked for the same wall every tick - 143
// refusals in 29s, the back never turned to the next answer, 2026-12-22 21:32. Another cell, another side
// or another encounter asks afresh
let wallNone = null
// A BLOCK THE REFLEXES PUT DOWN is in the litter's ledger like the walks' own: cover near home was in nobody's count and stayed standing (audit 356)
async function putDown (p, name, opts) { const ok = await require('./act').place(bot, p, name, opts); if (ok) { try { require('./litter').note(bot, p, name) } catch {} } return ok }
function wallSide (e) {
  const me = bot.entity.position.floored()
  const dx = e.position.x - (me.x + 0.5); const dz = e.position.z - (me.z + 0.5)
  const step = Math.abs(dx) >= Math.abs(dz) ? { x: Math.sign(dx), z: 0 } : { x: 0, z: Math.sign(dz) }
  return { me, step, key: `${me.x},${me.y},${me.z}>${step.x},${step.z}` }
}
function canWall (e) { return wallSide(e).key !== wallNone }
// Block the line of fire: the cells beside us toward the shooter, feet and head height.
async function wallOff (e, g = 0) {
  const { me, step, key } = wallSide(e)
  const filler = () => inv.shelterBlock(bot)
  const act = require('./act')
  let n = 0
  for (const dy of [0, 1]) {
    if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
    const p = { x: me.x + step.x, y: me.y + dy, z: me.z + step.z }
    const b = world.at(bot, p.x, p.y, p.z)
    const f = filler()
    if (!f || !b || !world.isAirish(b)) continue
    try { if (await putDown(p, f.name, { sneak: false, fromReflex: true, timeoutMs: 1500, faceHint: [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] })) n++ } catch {} // (1.5s a block: cover placed under fire, not a wait; audit)
  }
  if (n) log('reflex', `walled off the ${e.name} (${n} block${n > 1 ? 's' : ''})`)
  else if (!busyAborted(g)) wallNone = key
}

let floatSince = 0
let climbMiss = null // ({ x, y, z, n, at }: the climbs out of the water that got nowhere, and where)
let riseY = null; let riseAt = 0 // the air reflex: where the body was when it last made headway upward
// Out of water over a bank too high to jump: dig the bank's lower blocks so there is a one-block step,
// or fill the water cell beside us to stand on.
async function climbOut (g = 0) {
  const p = bot.entity.position.floored()
  const act = require('./act')
  // (WHAT HANGS OVER MY OWN HEAD is in the way of the step as much as what lies on the bank: the body rises in its own column first. In a one-cell notch under an overhanging grass block every try
  //  ended in the water again, 128 s, 2026-12-24 16:32. The columns the box touches, up to the head of a body standing at toY. The jump held: a dig from the water takes a second, and let go it sinks)
  const headRoom = async toY => {
    for (let k = 0; k < 6; k++) {
      if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
      const q = bot.entity.position; let b = null
      for (const y of [toY + 1, toY]) for (const x of [q.x - 0.29, q.x + 0.29]) for (const z of [q.z - 0.29, q.z + 0.29]) {
        const c = world.at(bot, x, y, z); if (!b && y > Math.floor(q.y + 0.01) && c && c.boundingBox === 'block') b = c
      }
      if (!b) return true
      if (!world.NATURAL_RE.test(b.name)) return false
      bot.clearControlStates(); bot.setControlState('jump', true)
      if (!await act.digBlock(bot, b)) return false
      log('reflex', `climbing out: took the ${b.name} over my head at ${b.position.x},${b.position.y},${b.position.z}`)
    }
    return false
  }
  const tryCol = async (x, z) => {
    for (const base of [p.y, p.y - 1]) {
      if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
      const floor = world.at(bot, x, base, z); const c1 = world.at(bot, x, base + 1, z); const c2 = world.at(bot, x, base + 2, z)
      if (!floor || !c1 || !c2 || !world.isSolid(floor)) continue
      if (base + 1 > p.y + 1) continue
      if ([c1, c2].some(c => !world.isAirish(c) && (!world.NATURAL_RE.test(c.name) || world.isWaterBlock(c) || world.isLavaBlock(c)))) return false
      if (!await headRoom(base + 1)) return false
      // clear the two cells a body needs on top of that floor
      for (const c of [c1, c2]) {
        if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
        if (world.isAirish(c)) continue
        if (!world.NATURAL_RE.test(c.name) || world.isWaterBlock(c) || world.isLavaBlock(c)) return false
        // (through act.digBlock: a finished build block is never cut into, reflex or not)
        if (!await act.digBlock(bot, c)) return false
      }
      const t0 = Date.now()
      while (Date.now() - t0 < 2500) {
        if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
        steerTo({ x, y: base + 1, z }, { jump: true })
        await new Promise(r => setTimeout(r, 100))
        if (!world.feetInWater(bot) && bot.entity.onGround) break
      }
      bot.clearControlStates()
      return !world.feetInWater(bot)
    }
    return false
  }
  // the bank nearest to where land is
  const t = findAir(true)
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  if (t) dirs.sort((a, b) => Math.hypot(p.x + a[0] - t.x, p.z + a[1] - t.z) - Math.hypot(p.x + b[0] - t.x, p.z + b[1] - t.z))
  for (const [dx, dz] of dirs) {
    if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
    if (await tryCol(p.x + dx, p.z + dz)) { log('reflex', `cut a step into the bank at ${p.x + dx},${p.z + dz} and climbed out`); return true }
  }
  // no diggable bank: stand on a block placed in the water beside us - only where the cell has a face to click
  // (open water all round has none: every direction answered "nothing solid to place against"), and then step onto
  // it (the block alone left the bot floating beside it for four more minutes)
  const filler = inv.shelterBlock(bot) // (sand placed in water sinks to the bed: nothing to stand on)
  if (!filler) return false
  const faced = c => [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([ox, oy, oz]) => world.isSolid(world.at(bot, c.x + ox, c.y + oy, c.z + oz)))
  for (const [dx, dz] of dirs) {
    if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
    const c = { x: p.x + dx, y: p.y, z: p.z + dz }
    const b = world.at(bot, c.x, c.y, c.z)
    if (!b || !world.isWaterBlock(b) || !faced(c) || !world.isAirish(world.at(bot, c.x, c.y + 1, c.z)) || !world.isAirish(world.at(bot, c.x, c.y + 2, c.z))) continue
    bot.clearControlStates() // (the tick's steering still held: the click must not drift)
    // (a body left still in deep water sinks - and while this runs the tick is not watching the air: give up at once
    //  if the head goes under, the tick takes it from there)
    if (world.headInWater(bot)) return false
    if (!await headRoom(c.y + 1)) return false
    bot.clearControlStates()
    try { await putDown(c, filler.name, { sneak: false, fromReflex: true, timeoutMs: 3000 }) } catch {}
    if (!world.isSolid(world.at(bot, c.x, c.y, c.z))) continue
    log('reflex', `placed a block in the water at ${c.x},${c.y},${c.z} to climb out`)
    const t0 = Date.now()
    while (Date.now() - t0 < 2500) {
      if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
      steerTo({ x: c.x, y: c.y + 1, z: c.z }, { jump: true })
      await new Promise(r => setTimeout(r, 100))
      if (!world.feetInWater(bot) && bot.entity.onGround) break
    }
    bot.clearControlStates()
    return !world.feetInWater(bot)
  }
  return false
}

function enclosed () {
  const p = bot.entity.position.floored()
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) {
    const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (!b || !world.isSolid(b)) return false
  }
  return true
}
// SEALED IN: a small room - the cells the body can get to from where it stands, eight at most - with whole blocks all round it, nothing hostile in there
// with us, and nothing that lives has hurt us just now. Nothing outside reaches in, no creeper lights without a line to us and no arrow finds a way:
// what stands on the roof is no threat, and the tick reads the country as empty. Read as near, five zombies and a creeper on the lid of the night's
// hole kept the bot from every bite: hp 2, food 15, 14 steaks in the pack, "flee" and "creeper" by turns with nowhere to go, 2026-12-24 02:39. (An
// opening - a block dug, a lid gone - and the next tick sees them all again. A slab, a door, a fence is a way through here: only the whole block shuts)
const ROOM_MAX = 8
const wholeBlock = b => world.isSolid(b) && !!b.shapes && b.shapes.length === 1 && b.shapes[0].every((v, i) => v === (i < 3 ? 0 : 1))
function sealedIn (hs) {
  if (!bot.entity || bot.vehicle || (lastHurtBy && Date.now() - lastHurtAt < 5000)) return false
  const p = bot.entity.position.offset(0, 0.01, 0).floored(); const room = new Set(); const todo = [[p.x, p.y, p.z]]
  while (todo.length) {
    const [x, y, z] = todo.pop(); const k = x + ',' + y + ',' + z
    if (room.has(k)) continue
    const b = world.at(bot, x, y, z); if (!b) return false // (not loaded: not known to be shut)
    if (wholeBlock(b)) continue
    room.add(k); if (room.size > ROOM_MAX) return false
    todo.push([x + 1, y, z], [x - 1, y, z], [x, y, z + 1], [x, y, z - 1], [x, y - 1, z], [x, y + 1, z])
  }
  if (!room.size) return false
  if (hs.some(h => h.e.name === 'vex')) return false // (it flies through walls)
  return !hs.some(h => { const q = h.e.position; const x = Math.floor(q.x); const z = Math.floor(q.z); return [0, 1].some(dy => room.has(x + ',' + (Math.floor(q.y + 0.01) + dy) + ',' + z)) })
}
const inShutRoom = () => sealedIn(hostiles(6))
function canDigInHere () {
  const p = bot.entity.position.floored()
  // (NOTHING HOSTILE WITHIN 6 - one rule for every dig-in: a hole takes seconds of digging and a mob that close is at its rim,
  //  or beside us, before the cap. A skeleton at 5.4b shot down into the cover's hole, 2026-10-07 00:00; an angry enderman at
  //  2.6b hit the bot dead 0.5s into the enderman's hole, 01:09 - that branch had no such gate)
  if (hostiles(6).length) return false
  // not in our own ground: at home the safehouse IS the shelter. A dig-in on the door step at night (unarmed after a
  // respawn, a skeleton about) fought the director's walk to the door seven times in a minute, and the pit it left
  // was a 5-block drop in front of the door the edge guard rightly refused - two deaths outside it (2026-09-24)
  if (require('./move').inZone(p, 1)) return false
  // (never in POWDER SNOW: the body sinks and bobs in it, the hole holds nothing - dug in on a snowy mountain, the head rose
  //  over the rim every second and a pillager shot it 12 -> 0 in 10s, 2026-10-04)
  for (let dy = -3; dy <= 2; dy++) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) { const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz); if (b && b.name === 'powder_snow') return false }
  for (const dy of [1, 2, 3, 4]) {
    const b = world.at(bot, p.x, p.y - dy, p.z)
    if (!b || world.isWaterBlock(b) || world.isLavaBlock(b)) return false
    if (dy <= 3 && (!world.isSolid(b) || !world.NATURAL_RE.test(b.name) || b.hardness < 0 || b.hardness > 3)) return false
    // never into a finished build: a castle floor of cobblestone is "natural" to the regex above, and the
    // dig-in went through the finished castle wall (2026-09). Ask here, before choosing to dig
    // in at all - act.digBlock refuses the block anyway, which would leave us in a half-dug hole.
    if (dy <= 3 && require('./move').isProtected(b, 'dig')) return false
  }
  // (from the hole's floor UP TO THE HEAD, and the cell we stand in: water level with the feet - a river's bank - ran down into
  //  the hole and drowned the bot in it, 2026-12-23 01:39; only the levels under the feet were asked)
  return !world.feetInWater(bot) && !world.waterNear(bot, { x: p.x, y: p.y - 2, z: p.z }, 1, -1, 3) && !world.lavaNear(bot, { x: p.x, y: p.y - 2, z: p.z }, 1)
}
// THE HOLE DUG AND SHUT BEFORE IT IS HERE, or no hole: three blocks with what is in the pack, the drops between them and the lid, against the way of what comes. Bare hands take 7.5s
// a stone: at a zombie 15b off the first one was begun, no row had a word while it lasted, and hp 20 went to 0 in the open hole, 2026-12-24 03:56. (A shooter does not come: under its arrows eight seconds of digging at most)
const COME_SPEED = { spider: 3.9, cave_spider: 3.9 }; const comes = e => COME_SPEED[e.name] || 2.3
const HOLE_NEARLY = 3000 // (ms left to dig and shut: bitten with less, it is finished - cut a second short of the lid, 33 dead of 40 on soil where the old one, that dug on, lost none; audit)
let holeAt = null // (the cell the hole under way was begun from)
function digInMs (from = null) { // (from: what is left of the hole begun there)
  const p = from || bot.entity.position.floored(); let ms = 300
  for (const dy of [1, 2, 3]) {
    const b = world.at(bot, p.x, p.y - dy, p.z); if (!b || world.isAirish(b)) continue
    const t = [null, inv.bestTool(bot, 'pickaxe', 1), inv.bestTool(bot, 'shovel', 1)]; let best = Infinity
    for (const i of t) { try { best = Math.min(best, b.digTime(i ? i.type : null, false, false, false, [], (bot.entity && bot.entity.effects) || {})) } catch {} } // (with what is on the body: under fatigue a hole is 25 s of digging, not one)
    ms += (Number.isFinite(best) ? best : 1500) + 400
  }
  return ms
}
function digInWins (e) {
  if (!e || !e.position) return true
  // (one that walks up AND a shooter in sight: no hole - dug under the arrows it is not shut before the walker is at its rim, and out of the range of both is a sprint; audit)
  if (!shoots(e) && bot.food > 6 && hostiles(17).some(h => shoots(h.e) && canSee(h.e))) return false
  return digInMs() < (shoots(e) ? 8000 : Math.max(0, e.position.distanceTo(bot.entity.position) - 1.5) / comes(e) * 1000)
}
let digInSaidAt = 0
function digInOk (e) {
  if (digInWins(e)) return true
  if (Date.now() - digInSaidAt > 30000) { digInSaidAt = Date.now(); log('reflex', `no dig-in here: ${(digInMs() / 1000).toFixed(0)}s of digging, ${e.name} ${e.position.distanceTo(bot.entity.position).toFixed(1)}b off`) }
  return false
}
async function digIn (g = 0) {
  try { bot.pathfinder.setGoal(null) } catch {}
  bot.clearControlStates()
  const p0 = bot.entity.position.floored(); holeAt = p0
  // centre on the cell so we drop in
  await bot.look(bot.entity.yaw, -Math.PI / 2, true).catch(() => {})
  // three deep, so the plug goes in the ground layer with ground around it to place against
  const down = async dy => {
    if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
    // (water in the hole: out of it, never deeper and never capped in with it)
    if (world.feetInWater(bot)) { log('reflex', `dig-in: water runs into the hole at ${p0.x},${Math.floor(bot.entity.position.y)},${p0.z} - leaving it`); return false }
    const b = world.at(bot, p0.x, p0.y - dy, p0.z)
    if (!b || world.isAirish(b)) return true
    // (through act.digBlock: it refuses a finished build block - canDigInHere already chose ground without one)
    await require('./act').digBlock(bot, b)
    const t0 = Date.now()
    // (DOWN ON ITS FLOOR, not merely past the edge: the feet counted in the last cell while the body still fell, the head was in the plug's own
    //  cell and act.place refused it without a word - no hole of this was ever plugged that way, one deeper no more than three; audit 2026-12-23)
    while (Date.now() - t0 < 1500 && bot.entity.position.y > p0.y - dy + 0.05) {
      if (busyAborted(g)) return false // (its deadline passed: stopped - runBusy)
      const pp = bot.entity.position
      bot.setControlState('forward', Math.hypot(pp.x - (p0.x + 0.5), pp.z - (p0.z + 0.5)) > 0.2)
      await bot.look(Math.atan2(-((p0.x + 0.5) - pp.x), -((p0.z + 0.5) - pp.z)), -Math.PI / 2, true).catch(() => {})
      await new Promise(r => setTimeout(r, 50))
    }
    bot.setControlState('forward', false)
    return true
  }
  for (const dy of [1, 2, 3]) if (!await down(dy)) return false
  if (busyAborted(g) || world.feetInWater(bot)) return false
  // plug the hole above our head with whatever block we carry (the dirt we just dug)
  const plug = async ms => {
    const top = { x: p0.x, y: Math.floor(bot.entity.position.y) + 2, z: p0.z }; const f = inv.shelterBlock(bot, { wood: true })
    // (not in the litter's ledger: it lies flush in the ground, over a hole two deep - no drop that hurts, so the tidy took it for a pillar's block and would have opened the pit; audit 357)
    return !!f && !!await require('./act').place(bot, top, f.name, { fromReflex: true, timeoutMs: ms, faceHint: [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] }).catch(() => false)
  }
  const filler = inv.shelterBlock(bot, { wood: true })
  let shut = await plug(300) // (one try: refused, one deeper is the answer, not three more under a mob at the rim)
  // (THE PLUG IS ASKED, NOT TAKEN FOR GRANTED: a mob at the rim and the block is refused - "dug in", the hole open over the head, the creeper
  //  seen from its floor 3.1b off, its blast and a zombie down after it, 2026-12-23 18:00. One deeper, and the plug where the head was: walls
  //  all round it, out of the rim's reach)
  if (!shut && filler && !busyAborted(g)) {
    const b4 = world.at(bot, p0.x, p0.y - 4, p0.z); const b5 = world.at(bot, p0.x, p0.y - 5, p0.z)
    if (b4 && b5 && world.isSolid(b4) && world.isSolid(b5) && world.NATURAL_RE.test(b4.name) && !require('./move').isProtected(b4, 'dig') && !world.waterNear(bot, { x: p0.x, y: p0.y - 4, z: p0.z }, 1, -1, 1) && !world.lavaNear(bot, { x: p0.x, y: p0.y - 4, z: p0.z }, 1) && await down(4)) shut = await plug(5000)
  }
  log('reflex', `dug in at ${p0.x},${Math.floor(bot.entity.position.y)},${p0.z}${shut ? '' : filler ? ' - the hole would not be plugged' : ' (nothing to plug the hole with)'}`)
}

// The way off a doomed leaf with nothing firm within 3 - it rots, and the fall comes anyway: held 58s over a 5-block drop
// at "nowhere firm within 3" until it did (2026-09-28). A drop the hp takes onto ground that holds - the leaf dug out
// from under us, straight down (the edge guards brake a walk or a jump off a ledge, not this); else a block of our own
// beside the leaf, clicked on its side (dirt does not rot), for the tick to step onto; else null - stranded.
let leafDigFailed = null
let leafWhy = null // the way off last said (said again only when it changes)
let leafFooting = null // the block put beside a rotting leaf to stand on - dug out from under us once the drop is taken
// (the drop chosen: the column dug out from under us to take it - the lip row stands aside there while it is taken. Its
//  "centre over a drop" steered the body back onto the rotting leaf as the footing broke, 41 times in two minutes, then
//  stranded on the crown, 2026-10-03)
let takingDrop = null // { x, y (the floor dug), z, until }
let centring = null // { x, z }: the drop run centres the body inside this column (supported - the footing under it)
const centreMiss = new Map() // key -> failed centrings: two, and the drop is not tried there again (leafDigFailed)
function leafWayOff (leaf, fx, fy, fz, ours = false) {
  const act = require('./act')
  const k = act.fallBelow(bot, { x: fx, y: fy, z: fz })
  const land = Number.isFinite(k) && k > 0 ? world.at(bot, fx, fy - k, fz) : null
  const key = `${fx},${fy},${fz}`
  const takes = bot.health - Math.max(0, k - 3) > hurtLine()
  if (land && leafDigFailed !== key && !/_leaves$/.test(land.name) && takes) {
    // (a dig that fails is not tried again on this leaf: the block beside it next, never the same dig every tick)
    return { why: `a ${k}-block drop onto ${land.name} I can take - digging ${ours ? 'my footing' : 'the leaf'} out`, run: async () => {
      // (centred on the column first: a steer stops near a cell, not in it, and the hitbox's 0.3 still rested on the leaf
      //  beside - the dug cell left the body hanging crouched on its corner; audit)
      const off = () => Math.hypot(bot.entity.position.x - (fx + 0.5), bot.entity.position.z - (fz + 0.5))
      const t1 = Date.now()
      centring = { x: fx, z: fz }
      try {
        while (off() > 0.15 && Date.now() - t1 < 1500) { const p = bot.entity.position; await bot.look(Math.atan2(-((fx + 0.5) - p.x), -((fz + 0.5) - p.z)), 0, true).catch(() => {}); origSet('forward', off() >= 0.2); await new Promise(r => setTimeout(r, 50)) }
      } finally { centring = null; origSet('forward', false) }
      // (not centred: no dig - the next tick asks again; twice, and this drop is given up for the leaf row's other ways)
      if (off() > 0.25) { if (centreMiss.size > 64) centreMiss.clear(); const n = (centreMiss.get(key) || 0) + 1; centreMiss.set(key, n); if (n >= 2) leafDigFailed = key; return false }
      takingDrop = { x: fx, y: fy, z: fz, until: Date.now() + 3000 }
      return act.digBlock(bot, leaf, { own: ours }).then(ok => { if (!ok) { leafDigFailed = key; takingDrop = null } else if (ours) leafFooting = null; return ok })
    } }
  }
  // (on our footing the drop only waits on the hp - eating and regen bring it; the rot no longer does)
  // (a drop more than full health takes never passes: said as stranded - a staircase down is for when one is seen)
  if (ours) return land && !/_leaves$/.test(land.name) && leafDigFailed !== key ? { why: 20 - Math.max(0, k - 3) > hurtLine() ? `waiting on my footing in the crown for the hp to take the ${k}-block drop` : `stranded on my footing in the crown - a ${k}-block drop is more than full health takes`, run: null } : null
  const filler = inv.shelterBlock(bot)
  if (!filler) return null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const c = { x: fx + dx, y: fy, z: fz + dz }
    if (![0, 1, 2].every(dy => world.isAirish(world.at(bot, c.x, c.y + dy, c.z))) || require('./move').inZone(c)) continue
    return { why: `a ${filler.name || filler} put beside it at ${c.x},${c.y},${c.z} to stand on`, run: () => putDown(c, filler.name || filler, { sneak: false, fromReflex: true, timeoutMs: 3000, faceHint: [[-dx, 0, -dz]] }).then(ok => { if (ok) leafFooting = c; return ok }) }
  }
  return null
}
let pinned = false // this tick holds the body where it is (row 2c's hold): no row steers it
let packFlee = null // the outmatching melee pack latched (meleeExchange): { ids, mode: 'flee'|'blade', at, track, closeTicks, label }
function steerTo (p, { jump = true, sprint = false } = {}) {
  if (pinned) { for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(k, false); return }
  const me = bot.entity.position
  const yaw = Math.atan2(-(p.x + 0.5 - me.x), -(p.z + 0.5 - me.z))
  bot.look(yaw, 0, true).catch(() => {})
  bot.setControlState('forward', Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) > 0.4)
  bot.setControlState('jump', jump)
  bot.setControlState('sprint', sprint)
}

// The best open heading away from a threat: of 16 directions within 100 degrees of straight away,
// the most direct one whose next 3 cells are walkable ground (a step up or a drop of <=2, no water or
// lava). Returns a target cell 3 blocks out.
// (memoised: the flee's continuation asks every tick - the pick holds until the body has moved a block or the threat's
//  bearing has turned 30 degrees, as shoreHeading's does; audit 2026-09-28)
let fleeMemo = null
// A creeper's fuse: lit (true), not (false), or unknown (null) - its swell_dir (1 while swelling) or ignited flag (flint),
// read by name from the registry's metadata keys (the index moves between versions)
// The full blocks the head is inside of: the server's own test (Entity.isInWall - a box 0.8 of the body wide at the eye), so a
// wall the body stands against is none, nor a slab, a stair, glass or leaves (they do not suffocate)
let busyBuriedAt = 0 // the head in a block while an action ran
let buriedSince = 0; let buriedNoDig = new Map() // cell -> digs of it that did not clear it, this burial
function buriedIn (bot) {
  if (bot.isSleeping) return [] // (lying down the eye is just over the bed: read as standing it was in the ceiling of a low room, and the roof was dug at night)
  const p = bot.entity.position; const y = p.y + (bot.entity.eyeHeight || 1.62); const out = []; const seen = new Set()
  for (const [ox, oz] of [[0, 0], [-0.24, -0.24], [0.24, -0.24], [-0.24, 0.24], [0.24, 0.24]]) {
    const b = world.at(bot, p.x + ox, y, p.z + oz); if (!b || !b.position) continue
    const k = `${b.position.x},${b.position.z}`; if (seen.has(k)) continue; seen.add(k)
    if (b.boundingBox !== 'block' || /glass$|leaves$/.test(b.name)) continue
    const sh = b.shapes; if (sh && sh.length === 1 && sh[0][0] === 0 && sh[0][1] === 0 && sh[0][2] === 0 && sh[0][3] === 1 && sh[0][4] === 1 && sh[0][5] === 1) out.push(b)
  }
  return out
}
// ONE BEHIND ROCK THAT COMES NO CLOSER IS LET BE (pure): the stand-off's own rule (3s, 0.3 blocks) for a creeper not seen - that
// one ended only for a creeper in sight, and a body in a tunnel stood 22s beside one under its floor (2026-12-23 01:25). Unseen
// it cannot light; SEEN, LIT (or its fuse unknown) it is a threat again that same tick - no clock keeps it let be.
// st: the last answer for this creeper or null -> { closest, since, at, be } or null (a threat as before)
function creeperBehind (st, { seen, fusing, d, now }) {
  if (seen || fusing !== false) return null
  if (!st || now - st.at > 1000) return { closest: d, since: now, at: now, be: false }
  if (st.be) return { ...st, at: now }
  if (d < st.closest - 0.3) return { closest: d, since: now, at: now, be: false }
  return { ...st, at: now, be: now - st.since > 3000 }
}
function creeperFusing (e) {
  try {
    const keys = (world.data(bot).entitiesByName.creeper || {}).metadataKeys || []
    const sw = e.metadata && e.metadata[keys.indexOf('swell_dir')]
    const ig = e.metadata && e.metadata[keys.indexOf('is_ignited')]
    if (ig === true) return true
    // (the server sends a value only once it differs from the default: unsent is the default - not swelling; audit)
    if (keys.indexOf('swell_dir') < 0) return null
    return typeof sw === 'number' ? sw > 0 : false
  } catch { return null }
}
// THE FUSES' CLOCKS: 30 ticks of swelling to the blast, wound down at the same rate while it does not swell. One a creeper,
// kept every tick from what the server says (creeperFusing) - whatever row or busy action has the body: read only by the
// running row, a fuse lit while a wall went up began at zero, and one relit after a stand had the whole gap counted (audit).
// First seen lit, a tick of ours and the wire have gone by already.
const FUSE_MS = 1500
const creeperFuses = new Map() // creeper id -> { ms: swelled so far, lit, at }
function noteFuse (id, lit, now) {
  const f = creeperFuses.get(id)
  if (!f || now - f.at > 2000) { creeperFuses.set(id, { ms: lit ? 250 : 0, lit, at: now }); return }
  f.ms = Math.max(0, Math.min(FUSE_MS, f.ms + (f.lit ? 1 : -1) * (now - f.at)))
  if (lit && !f.lit) f.ms = Math.min(FUSE_MS, f.ms + 250)
  f.lit = lit; f.at = now
}
function noteFuses (now) {
  const me = bot.entity.position
  for (const e of Object.values(bot.entities)) {
    if (!e || e.name !== 'creeper' || !e.position || e.position.distanceTo(me) > 16) continue
    const lit = creeperFusing(e); if (lit !== null) noteFuse(e.id, lit, now)
  }
  if (creeperFuses.size) for (const [id, f] of creeperFuses) if (now - f.at > 5000) creeperFuses.delete(id)
}
function fuseLeft (id) { const f = creeperFuses.get(id); return f ? FUSE_MS - f.ms : FUSE_MS }
// (THE BRACE HAS AN END: a creeper that stays lit and never blows - a server that cancels the blast - held the shield up and
//  every row under this one locked out with a zombie beside the bot, for good; audit. Past this, not again for that one a while)
const BRACE_MS = 4000
let braceAt = 0
const braceSpent = new Map() // creeper id -> until
// CAN IT BE OUTRUN - out of the blast (6 blocks for a plain creeper: twice its power; a charged one's reaches 12, but any
// creeper left past 7 lets its fuse go: 7) before the fuse is down, at the speed the body has HERE: a swim makes 2 blocks a second, a walk 4.2, a sprint 5.4, and a turn first.
function outrunsBlast ({ d, leftMs, afloat, stalled, heading, sprint, powered }) {
  if (!heading || stalled) return false
  const reach = powered ? 7 : 6
  if (d >= reach) return true
  return 300 + (reach - d) / (afloat ? 2 : sprint ? 5.4 : 4.2) * 1000 < leftMs
}
function creeperPowered (e) {
  try { const keys = (world.data(bot).entitiesByName.creeper || {}).metadataKeys || []; const i = keys.indexOf('is_powered'); return i < 0 ? true : e.metadata && e.metadata[i] === true } catch { return true } // (unknown: treated as charged - never fought)
}
// THE STRIKE, every physics tick while standing to a creeper: the window between its reach and ours is a few hundredths
// of a block of its walk - at the 200ms tick it was a coin flip (audit). Eye to the nearest point of its hitbox within
// 2.9 (ours is 3), a full swing, standing still - then straight back, facing it.
// THE BATTLE: combat.js says fight or run, this row says who is in it and the physics tick fights it (battleTick: feet and blade every 50ms - at the
// tick's 200 a swing came late by half its cooldown and the body stood still between). What it does not know - a witch, an angry enderman, a
// lit creeper - or gives up as lost goes to the rows below, as ever.
let battle = null // { mode, id, at, d } - at: the last tick that held it
// (the one sum, for the battle and for the director's hideout)
function odds (foes, w, way, aside = []) {
  const axe = /_axe$/.test(w.name)
  return combat.weigh({ hp: bot.health, aside: aside.map(h => ({ name: kind(h.e), d: h.d })), foes: foes.map(h => ({ id: h.e.id, name: kind(h.e), d: strike && strike.id === h.e.id ? Math.max(h.d, strike.len) : h.d, /* (the way there, where one is known) */ wet: world.isWaterBlock(world.at(bot, h.e.position.x, h.e.position.y, h.e.position.z)) })), wet: world.feetInWater(bot), bank: way && way.bank, dmg: BLADE[w.name] || (axe ? 7 : 5), coolMs: axe ? 1050 : 650, pts: inv.armorPoints(bot), shield: !!inv.offhandShield(bot), difficulty: bot.game && bot.game.difficulty, open: !!way, hidden: !!(way && way.hidden) })
}
// NOT HIDDEN FROM: mobs the blade beats - by day with the hit to spare the battle itself asks (combat.SPARE; what is about is seen, and a
// witch or a pillager never burns: one kept the bot in at noon, hp 20, 2026-12-23), in the dim, where more may come unseen, over the hurt line. Never a creeper (it is the build that pays for that
// one), never what combat.js does not know. 32 times in a day the bot shut itself in from one zombie, skeleton, spider or creeper,
// 14 minutes in all (2026-12-23)
// (more: asked by the wait's way out - the same mob a few blocks nearer moves the sum by one or two, and it would be in and out of the door; audit)
function beatable (hs, dim, more = 0) {
  const w = bot && bot.entity ? inv.bestWeapon(bot) : null
  if (!w || !hs.length || hs.some(h => h.e.name === 'creeper')) return false
  const sum = odds(hs, w, null)
  return !!sum && sum.left > (dim ? hurtLine() : combat.SPARE) + more
}
// AWAY FROM THE CREEPER AND AT THE ARCHER IN ONE RUN: the nearest archer in sight whose way leads off from this creeper. The creeper first, and
// from its lit fuse in any direction, was arrows in the back: hp 15, stone sword, no armour, 23 dead of 160, so 8 (live 2026-12-24 04:23, 15 to 6)
// (NEVER BY A ZONE - the build, the home, the farm: run past, one creeper in twelve blows, where the old order let none; audit)
// (not a pillager: its crossbow is slow, the creeper first costs less - 0 dead of 80, past it 5. Nor past a charged one; audit)
// (nor by somebody else's place, for the same reason)
const nearTheirs = me => { try { return !!require('./foreign').near(me, 12) } catch { return false } }
const archerFirst = me => !require('./move').inZone(me, 12) && !nearTheirs(me)
function archerPast (c, hs, me) {
  if (!archerFirst(me)) return null
  const bow = hs.filter(o => shoots(o.e) && o.e.name !== 'pillager' && o.d < 14 && canSee(o.e) && !noChase.has(o.e.id)).reduce((a, o) => (!a || o.d < a.d ? o : a), null)
  if (!bow) return null
  const a = bow.e.position; const p = c.e.position
  const cos = ((a.x - me.x) * (p.x - me.x) + (a.z - me.z) * (p.z - me.z)) / ((Math.hypot(a.x - me.x, a.z - me.z) * Math.hypot(p.x - me.x, p.z - me.z)) || 1)
  return cos < 0.35 && a.distanceTo(p) > 4 ? bow : null
}
const UNSEEN_MS = 2000
// THE ARCHERS ABOUT, seen or not: one gone behind a corner is still in the fight that is weighed (never the one gone for). Five pillagers, run from; two seconds later one of them in sight, "a fight
// leaves 15" - and out into all five, in full iron, dead: 2026-12-24 11:32 (the arena: four are won 30 of 30, five never)
const ABOUT_MS = 10000
const archersSeen = new Map() // id -> when last in sight
// A CREEPER NEITHER OF US GETS AT, let be a while (creeperIgnore) - not once it is close, but for one a storey under or over us: 3.5 off through the floor's edge it is as far as ever
function creeperLetBe (h, me, now) { return (creeperIgnore.get(h.e.id) || 0) > now && (h.d >= 3.5 || Math.abs(h.e.position.y - me.y) >= 2) }
// WHAT A FIGHT IS DOING, a line every 3s of it: "fight - pillager 2.3b" and then nothing for 13s, 16 hp to 7, left no word of what held the body, 2026-12-24 11:32
// (asked before the weapon is in hand, and over a pause: a hand that never gets the sword, or a busy that holds the row, is what it has to show; audit 356)
let fightLog = null // { at, last, x, z, hp, d, hit, swung }
function sayFight (t, d, me, now, straight) {
  if (!fightLog || now - fightLog.last > 4000) fightLog = { at: now, last: now, x: me.x, z: me.z, hp: bot.health, d, hit: landedAt, swung: lastAttackAt }
  fightLog.last = now; if (now - fightLog.at < 3000) return
  const f = fightLog; const pf = bot.pathfinder
  log('reflex', `fight 3s: ${t.name} ${f.d.toFixed(1)}b -> ${d.toFixed(1)}b, hp ${Math.round(f.hp)} -> ${Math.round(bot.health)}, ${landedAt > f.hit ? 'hits landed' : lastAttackAt > f.swung ? 'swung, no hit landed' : 'no swing'} (${bot.heldItem ? bot.heldItem.name : 'nothing'} in hand), moved ${Math.hypot(me.x - f.x, me.z - f.z).toFixed(1)}b to ${me.x.toFixed(1)},${me.y.toFixed(1)},${me.z.toFixed(1)}, ${straight ? 'straight at it' : pf.isMoving && pf.isMoving() ? 'by a path' : 'NO PATH'}${canSee(t) ? '' : ', out of sight'}${bot.entity.isCollidedHorizontally ? ', against a block' : ''}`)
  fightLog = null
}
// THE FEET GO BY THE BLADE: from the eye to the nearest of its box, as the server measures the swing. By the flat distance the feet stood over a pillager three down a shaft, "near enough", and the
// blade was 0.2 short: hp 20 to dead without a swing, 2026-12-25 00:17. The planner's goal is the same reach, from a stand that sees it
const BLADE_REACH = 2.9
function bladeReach (p, e) {
  const q = e.position; const hw = (e.width || 0.6) / 2; const y = p.y + 1.62; const c = (v, lo, hi) => Math.max(lo, Math.min(v, hi))
  return Math.hypot(p.x - c(p.x, q.x - hw, q.x + hw), y - c(y, q.y, q.y + (e.height || 1.8)), p.z - c(p.z, q.z - hw, q.z + hw))
}
class GoalStrike extends goals.Goal {
  constructor (e) { super(); this.e = { position: e.position.clone(), width: e.width, height: e.height } }
  heuristic (n) { const q = this.e.position; const dx = Math.abs(q.x - n.x - 0.5); const dz = Math.abs(q.z - n.z - 0.5); return Math.max(0, Math.max(dx, dz) + Math.min(dx, dz) * 0.414 - 3) }
  isEnd (n) { const p = new Vec3(n.x + 0.5, n.y, n.z + 0.5); return bladeReach(p, this.e) <= BLADE_REACH - 0.05 && canSee(this.e, p.offset(0, 1.62, 0)) }
  hasChanged () { return false }
}
// (asked for once and left to search: a new goal every 200ms threw the search away before it had an answer. Again when the foe has moved, by a block near it, by more far off)
let strike = null // { id, goal, len, off }: len the steps of the way found, off: no way
function toStrike (e) {
  if (strike && strike.id === e.id && !strike.off && bot.pathfinder.goal === strike.goal && strike.goal.e.position.distanceTo(e.position) < Math.max(1, strike.goal.e.position.distanceTo(bot.entity.position) / 4)) return
  strike = { id: e.id, goal: new GoalStrike(e), len: 0, off: false }
  bot.pathfinder.setMovements(require('./move').movementsFor(bot, { dig: false, place: false })); bot.pathfinder.setGoal(strike.goal, true)
}
// NO WAY TO IT is the planner's own word - none, or none in a second's search -, for ten seconds or till it has moved. Such a one is not fought: it shoots, and we get out of its sight
const SEARCH_MS = 1000
const outOfReach = new Map() // id -> { until, at }
function notGot (e) { if (outOfReach.size > 32) outOfReach.clear(); outOfReach.set(e.id, { until: Date.now() + 10000, at: e.position.clone() }) }
function cantGet (e) {
  const o = outOfReach.get(e.id); if (!o) return false
  if (Date.now() < o.until && o.at.distanceTo(e.position) < 1.5 && bladeReach(bot.entity.position, e) > BLADE_REACH) return true
  outOfReach.delete(e.id); return false
}
function strikeVerdict (r) {
  if (!r || !strike || strike.off || bot.pathfinder.goal !== strike.goal) return
  if (r.status === 'success') { strike.len = r.path.length; return }
  if (r.status !== 'noPath' && r.status !== 'timeout' && !(r.status === 'partial' && r.time > SEARCH_MS)) return
  strike.off = true; const e = bot.entities[strike.id]; if (!e || !e.position) return
  notGot(e); log('reflex', `no way to the ${e.name} at ${require('./move').fmt(e.position)} (${r.status}, ${r.visitedNodes} nodes) - not one to fight from here`)
}
// (at it: the blade reaches, and nothing is between)
const atIt = (me, e) => bladeReach(me, e) <= BLADE_REACH && canSee(e)
// (at the end of the way, the cell the goal named: the last half block by my own feet)
const strikeStand = (me, e) => !!strike && strike.id === e.id && !strike.off && strike.goal.isEnd(me.floored())
function battleRow (hs, me, now) {
  const w = inv.bestWeapon(bot); const was = battle && now - battle.at < 1500 ? battle : null; battle = null
  if (!w || pinned || bot.vehicle || (world.feetInWater(bot) && !hs.some(h => kind(h.e) === 'trident_drowned')) || safeRun || require('./move').insideHut(me.floored()) || enclosed()) return false
  const hit = now - lastHurtAt < 3000 && lastHurtBy ? lastHurtBy.id : null
  const foes = []; const near = []; const aside = []; const seen = was ? was.seen : new Map()
  if (strike && strike.off) { if (bot.pathfinder.goal === strike.goal) { try { bot.pathfinder.setGoal(null) } catch {} } strike = null }
  for (const h of hs) {
    const n = kind(h.e); const mine = !!was && was.ids.has(h.e.id); const more = mine ? 4 : 0
    // (one of the fight under way, behind a rock for a moment, is still in it: dropped, the old rows took cover from it with the back turned, 8 hp of 12, 2026-12-24 07:47)
    const sees = canSee(h.e); if (sees) { seen.set(h.e.id, now); if (RANGED.has(n)) archersSeen.set(h.e.id, now) }
    const still = sees || (mine && was.mode === 'fight' && now - (seen.get(h.e.id) || 0) < UNSEEN_MS)
    // (and held to the rules of one in sight, below: a drowned let be by day, an archer let go, is no more in the sum behind a corner than before it; audit 354)
    const about = !still && RANGED.has(n) && now - (archersSeen.get(h.e.id) || 0) < ABOUT_MS
    if ((!still && !about) || Math.abs(h.e.position.y - me.y) > 5) continue
    if (!combat.known(n)) { if (h.d < 10) return false; continue }
    if (n === 'creeper') { if (creeperFusing(h.e) !== false || creeperPowered(h.e)) { if (h.d < 8 && (creeperPowered(h.e) || !archerPast(h, hs, me))) return false } else if (h.d < 6 + more && !creeperLetBe(h, me, now)) foes.push(h); continue }
    if (cantGet(h.e)) { if (RANGED.has(n) && sees) aside.push(h); continue }
    if (noChase.has(h.e.id) && h.e.id !== hit) continue
    // (by day it lets be who is not in the water: no going in after it from the bank, unless it has begun)
    if (n === 'trident_drowned' && !mine && h.e.id !== hit && h.d >= 6 && (letsBe(h.e) || (h.d >= 14 && !world.feetInWater(bot)))) continue
    if (n === 'spider' && bot.time.isDay && !mine && h.e.id !== hit && h.d >= 3) continue
    if (!about && h.d < (combat.FOES[n].reach || (RANGED.has(n) ? 14 : 6)) + more) foes.push(h); else if (h.d < (RANGED.has(n) ? 20 : 10)) near.push(h)
  }
  if (archersSeen.size > 32) for (const [id, t] of archersSeen) if (now - t > ABOUT_MS) archersSeen.delete(id)
  if (!foes.length) { if (was && was.mode === 'fight' && was.id != null) { const o = bot.entities[was.id]; if (o && o.isValid && o.position.distanceTo(me) < 14) log('reflex', `battle let go: the ${o.name} ${o.position.distanceTo(me).toFixed(1)}b off is ${canSee(o) ? 'let be' : 'out of sight'} (hp ${Math.round(bot.health)})`) } return false }
  foes.push(...near) // (what stands behind them is in the fight before it is over: three zombies weighed as the nearest one)
  const afloat = world.feetInWater(bot); const bank = afloat ? bankNear(me) : null
  const way = afloat ? { bank: bank ? Math.hypot(bank.x + 0.5 - me.x, bank.z + 0.5 - me.z) : BANK_R } : fleeHeading(foes[0].e)
  const sum = odds(foes, w, way, aside)
  // (open water, no bank to make for and no walk under way that leaves it: hanging there in its sight is the worst of the three - at it)
  const adrift = afloat && !bank && !(bot.pathfinder.isMoving && bot.pathfinder.isMoving()) && foes.some(h => kind(h.e) === 'trident_drowned')
  const mode = blindLane(foes) || adrift ? 'fight' : combat.decide(sum, was && was.mode)
  battle = { mode, ids: new Set(foes.map(h => h.e.id)), id: null, at: now, seen, stand: was && was.stand, straight: was && was.straight }
  if (!was || was.mode !== mode) log('reflex', `battle: ${foes.map(h => `${h.e.name} ${h.d.toFixed(1)}b`).join(', ')} - ${mode} (hp ${Math.round(bot.health)}: a fight leaves ${sum.left.toFixed(0)}, running ${sum.run.toFixed(0)})`)
  if (mode !== 'fight') return false
  // (kept on the one begun while it is in reach; else a creeper about to be in range, else the order that costs least)
  // (and let go for one that has come to the blade while it was knocked out of it: swung at the far zombie with the near one biting; audit)
  let held = was && was.id != null && foes.find(h => h.e.id === was.id && h.d < 5)
  // (nor changed while I am on a way to it: three archers, the nearest by turns another, and each change threw the way away - 5s of it before three crossbows)
  if (!held && strike && !strike.off && bot.pathfinder.goal === strike.goal && !foes.some(h => h.d < 5)) held = foes.find(h => h.e.id === strike.id)
  if (held && held.d > 3 && foes.some(h => h.d < 2.5 && h.e.name !== 'creeper')) held = foes.filter(h => h.e.name !== 'creeper').reduce((a, h) => (h.d < a.d ? h : a))
  const af = archerFirst(me)
  const cr = foes.find(h => h.e.name === 'creeper' && h.d < 4); const past = cr && archerPast(cr, hs, me)
  const crept = cr && !past && cr.d < (af && foes.some(h => shoots(h.e) && h.e.name !== 'pillager') ? 3 : 4) ? cr : null
  const bow = af && foes.some(h => h.e.name === 'creeper') ? foes.filter(h => shoots(h.e) && h.e.name !== 'pillager').reduce((a, h) => (!a || h.d < a.d ? h : a), null) : null
  const pick = crept || (bow && foes.find(h => h.e.id === bow.e.id)) || held || foes.find(h => h.e.id === sum.first.id) || foes[0]; const t = pick.e
  const fresh = !active || active.kind !== 'fight'
  if (fresh) fightTargetId = t.id
  setActive('fight', `${t.name} ${pick.d.toFixed(1)}b`)
  if (tally) { tally.ids.add(t.id); tally.most = Math.max(tally.most, foes.filter(h => h.d < 6).length) }
  sayFight(t, pick.d, me, now, !!(was && was.straight))
  if (!bot.heldItem || bot.heldItem.name !== w.name) { runBusy('equip a weapon', () => inv.equipWeapon(bot), 1500); return true }
  if (t.name !== 'creeper' && engagementStalled(t, pick.d, hs, now, true)) { battle = null; return true }
  // (THE CREEPER'S OWN END OF IT, the stand's rule: no closer and nothing swung in 3s. On the mine's stairs with one in the pit 3 under it, too near across to step on and too far down to
  //  reach, the body stood over a minute of the morning, 2026-12-24 08:33)
  if (t.name === 'creeper') {
    let s = battle.stand; if (!s || s.id !== t.id || now - s.last > 1000) s = battle.stand = { id: t.id, best: pick.d, at: now }
    s.last = now; if (lastAttackAt > s.at) { s.at = lastAttackAt; s.best = pick.d } if (pick.d < s.best - 0.3) { s.best = pick.d; s.at = now }
    if (now - s.at > 3000) { creeperIgnore.set(t.id, now + 20000); log('reflex', `creeper ${pick.d.toFixed(1)}b, neither of us gets at the other - letting it be`); battle = null; try { bot.pathfinder.setGoal(null) } catch {} clearActive(); return true }
  }
  // (AND ONE AMONG COBWEBS: seen through them and not got at: the planner walks through no web, and a post or a wall keeps the body from wading. A cave spider hung 4b off in its nest: five fights, 52s, not one swing, 2026-12-24 10:11.
  //  The time spent at it alone counts, over the lets-go between; one that bites is taken on whatever this says)
  else if (!shoots(t) && t.id !== hit && pick.d > 3 && websBetween(me, t.position)) {
    if (!webbed || webbed.id !== t.id || now - webbed.last > 30000) webbed = { id: t.id, best: pick.d, spent: 0, last: now, swing: lastAttackAt }
    webbed.spent += Math.min(now - webbed.last, 250); webbed.last = now
    if (pick.d < webbed.best - 0.5 || lastAttackAt > webbed.swing) { webbed.best = Math.min(pick.d, webbed.best); webbed.swing = lastAttackAt; webbed.spent = 0 }
    if (webbed.spent > 3000) { webbed = null; noChase.set(t.id, now + 60000); log('reflex', `${t.name} ${pick.d.toFixed(1)}b behind cobwebs, neither of us gets at the other - letting it be a minute`); battle = null; try { bot.pathfinder.setGoal(null) } catch {} clearActive(); return true }
  }
  battle.id = t.id; fightTargetId = t.id; battle.round = af && shoots(t) && t.name !== 'pillager'
  // (straight at it over ground that can be walked; round a wall, over a gap, the planner)
  battle.straight = straightTo(t.position) || (world.feetInWater(bot) && canSee(t)) // (afloat: swum straight at)
  // (and at the end of the straight line, nothing between but height: no key is left that brings it nearer - a stand that does)
  const short = !atIt(me, t)
  if (battle.straight && short && !world.feetInWater(bot) && Math.hypot(t.position.x - me.x, t.position.z - me.z) <= 2.3) battle.straight = false
  if (!battle.straight && short) toStrike(t); else if (bot.pathfinder.goal) { try { bot.pathfinder.setGoal(null) } catch {} }
  return true
}
// A TRIDENT THAT IS NOT FOUGHT: OUT OF THE WATER BY THE NEAREST BANK, whichever side it is on - it throws as far as it sees, so no way is away; the seconds afloat are what it
// costs. On dry land the cover of every archer (takeCover) while it still throws. No bank within reach: the walk goes on as it was, that is the way out of it
const BANK_R = 12
function outOfThrow (hs, me, now) {
  const t = hs.find(h => kind(h.e) === 'trident_drowned' && canSee(h.e)); if (!t || bot.vehicle || pinned) return false
  if (!world.feetInWater(bot)) { if (now - lastHurtAt >= 3000 || !lastHurtBy || kind(lastHurtBy) !== 'trident_drowned') return false; takeCover(t.e, `cover from ${t.e.name} ${t.d.toFixed(1)}b (its trident)`); return true }
  if (!active || active.kind !== 'flee' || !bankWay) { const v = bot.entity.velocity; const h = Math.hypot(v.x, v.z); bankWay = h > 0.03 ? { x: v.x / h, z: v.z / h } : { x: 0, z: 0 } }
  const b = bankNear(me)
  if (!b) { if (active) clearActive(); return true }
  fleeTarget = t.e; setActive('flee', 'out of the water - a drowned with a trident'); shieldDown(); try { bot.pathfinder.setGoal(null) } catch {}
  bot.setControlState('back', false); steerTo(b, { jump: true, sprint: bot.food > 6 }); return true
}
// the nearest cell of dry ground a swimmer gets out on: its floor no higher than the water's top block (one higher the body hangs at the bank)
// (of two as near the one the walk was going to: out on the other side it goes in again)
let bankMemo = null // { x, z, res }
let bankWay = null // { x, z }: the way the body was going when it began
function bankNear (me) {
  if (bankMemo && Math.hypot(me.x - bankMemo.x, me.z - bankMemo.z) < 1) return bankMemo.res
  const fx = Math.floor(me.x); const fz = Math.floor(me.z); let top = Math.floor(me.y); while (world.isWaterBlock(world.at(bot, fx, top + 1, fz)) && top < me.y + 8) top++
  if (!world.isWaterBlock(world.at(bot, fx, top, fz))) top--
  let res = null; let bd = Infinity
  const w = bankWay || { x: 0, z: 0 }
  for (let r = 1; r <= BANK_R && r <= bd; r++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
    if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
    const l = Math.hypot(dx, dz); const d = l + 2 * (1 - (dx * w.x + dz * w.z) / l); if (d >= bd || l > BANK_R) continue
    for (const dy of [1, 0]) { const c = { x: fx + dx, y: top + dy, z: fz + dz }; if (world.standable(bot, c.x, c.y, c.z) && !world.isWaterBlock(world.at(bot, c.x, c.y, c.z)) && !world.isWaterBlock(world.at(bot, c.x, c.y - 1, c.z)) && !world.lavaNear(bot, c, 1)) { bd = d; res = c; break } }
  }
  bankMemo = { x: me.x, z: me.z, res }
  return res
}
// A LANE ONE WIDE, SHUT BEHIND US, THE BITERS ALL AT THE ONE END: they come singly, and a run ends at the wall with them at the back. Eight cave spiders (hard, armour 15, iron
// sword): stood, 24 won of 24 with hp 8 left; run and turned by turns as the sum said, 21 dead (audit 316). A bow or a creeper in it is another matter: the sum's
const LANE = 24
function blindLane (foes) {
  if (foes.some(h => h.e.name === 'creeper' || combat.FOES[kind(h.e)].bow)) return false
  const me = bot.entity.position; const p = me.floored(); const solid = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isSolid(b) }
  for (const [dx, dz] of [[1, 0], [0, 1]]) {
    const walled = i => [0, 1].every(dy => solid(p.x + dx * i + dz, p.y + dy, p.z + dz * i + dx) && solid(p.x + dx * i - dz, p.y + dy, p.z + dz * i - dx))
    if (!walled(0)) continue
    const at = foes.map(h => (h.e.position.x - me.x) * dx + (h.e.position.z - me.z) * dz); const s = Math.sign(at[0])
    if (!s || at.some(a => Math.sign(a) !== s)) return false
    for (let i = 1; i <= LANE; i++) {
      const x = p.x - dx * s * i; const z = p.z - dz * s * i
      if (solid(x, p.y, z) || solid(x, p.y + 1, z)) return true
      if (!walled(-s * i) || !solid(x, p.y - 1, z)) return false
    }
  }
  return false
}
const BLADE = { wooden_sword: 4, golden_sword: 4, stone_sword: 5, iron_sword: 6, diamond_sword: 7, netherite_sword: 8, wooden_axe: 7, golden_axe: 7, stone_axe: 9, iron_axe: 9, diamond_axe: 9, netherite_axe: 10 }
// ground a body can run over in a line toward q, up to its reach of it: steps of one up, drops of SAFE_DROP, no water, nothing that burns
let webbed = null // { id, best, spent, last, swing }: the mob behind webs, and the time spent facing it
// (a cobweb in the way of the body on the straight line to it, the mob's own cell too)
function websBetween (me, q) {
  const n = Math.max(1, Math.ceil(Math.hypot(q.x - me.x, q.z - me.z) / 0.3))
  for (let i = 0; i <= n; i++) for (const y of [0.1, 1.1]) { const b = bot.blockAt(new Vec3(me.x + (q.x - me.x) * i / n, me.y + (q.y - me.y) * i / n + y, me.z + (q.z - me.z) * i / n).floored()); if (b && b.name === 'cobweb') return true }
  return false
}
function straightTo (q) {
  const p = bot.entity.position; const d = Math.hypot(q.x - p.x, q.z - p.z); let y = Math.floor(p.y + 0.01); const ys = [y]
  for (let s = 0.5; s < Math.min(d - 1.5, 6); s += 0.5) {
    const x = Math.floor(p.x + (q.x - p.x) / d * s); const z = Math.floor(p.z + (q.z - p.z) / d * s)
    const dy = [0, 1, -1, -2, -3].find(k => world.standable(bot, x, y + k, z)); if (dy == null) return false
    // (the edge guard's own question, a stride and a half ahead: a step of 1 and one of 3 is its drop of 4, and it cut the keys at the lip of a ditch - 5s there, seen by three crossbows, 2026-12-24 11:32)
    y += dy; if (ys.slice(-3).some(k => k - y > world.SAFE_DROP)) return false; ys.push(y)
    const f = world.at(bot, x, y - 1, z); if (!f || world.isWaterBlock(f) || world.burnsAt(bot, x, y, z)) return false
  }
  return true
}
// (the creeper in the way is run round: a step to the side it is not on, still forward. -1 left, 1 right, 0 straight on)
function roundCreeper (me, t, r, c) {
  for (const id in bot.entities) {
    const e = bot.entities[id]; if (!e || e.name !== 'creeper' || !e.position || !e.isValid) continue
    const ax = t.position.x - me.x; const az = t.position.z - me.z; const px = e.position.x - me.x; const pz = e.position.z - me.z
    const p = Math.hypot(px, pz); const a = Math.hypot(ax, az); if (p > r || p > a + 1 || (ax * px + az * pz) / ((a * p) || 1) < c) continue
    const s = ax * pz - az * px > 0 ? -1 : 1 // (it is on the right hand: left)
    // (only over ground that can be run: forward and that side pressed is halfway between the two)
    const dx = (ax - s * az) / a; const dz = (az + s * ax) / a
    return straightTo({ x: me.x + dx * 3, y: me.y, z: me.z + dz * 3 }) ? s : 0
  }
  return 0
}
function battleTick () {
  const b = battle; const now = Date.now()
  if (!b || b.id == null || now - b.at > 400 || !active || active.kind !== 'fight' || busy || pinned || !enabled) return
  const t = bot.entities[b.id]; if (!t || !t.isValid) return
  const held = bot.heldItem; if (!held || !/_(sword|axe)$/.test(held.name)) return
  const me = bot.entity.position; const d = Math.hypot(t.position.x - me.x, t.position.z - me.z); const eye = me.offset(0, 1.62, 0); const reach = bladeReach(me, t)
  // (THE PLANNER WALKS: its look too. The head turned to the foe 20 times a second, "forward" pushed the body into the fence between them and not along the way it had: 20s on the spot, dead,
  //  2026-12-25 00:13, and every fight round a corner before it)
  const stand = !b.straight && strikeStand(me, t); if (!b.straight && !stand && !atIt(me, t)) { if (blocking) shieldDown(); return }
  bot.lookAt(t.position.offset(0, (t.height || 1.6) * 0.8, 0), true).catch(() => {})
  if (reach <= BLADE_REACH && now - lastAttackAt >= (/_axe$/.test(held.name) ? 1050 : 650) && (canSee(t) || (t.name === 'creeper' && partSeen(t, eye)))) { if (blocking) shieldDown(); bot.attack(t); lastAttackAt = now; if (tally) tally.swings++ } else if (blocking) shieldDown() // (down till it is won: raised between the swings the body crept after an archer that steps back, 60 fights and none ended; audit)
  const m = combat.feet({ name: kind(t), d, sinceSwing: now - lastAttackAt }); if (!b.straight) m.f = stand && (reach > BLADE_REACH - 0.1 || !canSee(t)) // (in reach over a fence or a lip: no step further)
  bot.setControlState('back', m.b); bot.setControlState('forward', m.f); bot.setControlState('sprint', m.f && bot.food > 6 && !blocking)
  const side = m.s || offTheLip(me) || (b.round && d > 2.5 ? roundCreeper(me, t, 6, 0.3) : 0); bot.setControlState('left', side < 0); bot.setControlState('right', side > 0)
  bot.setControlState('jump', world.feetInWater(bot) ? t.position.y > me.y - 1.5 || airMs < 6000 /* (our own clock: the library's was seen stuck) */ : m.f && !!bot.entity.isCollidedHorizontally)
}
function creeperStrike () {
  const t = fightTarget
  if (!CREEPER_FIGHT || !t || !t.isValid || creeperMode !== 'fight' || !bot.entity) return
  const now = Date.now()
  // (only while the creeper row holds the body this very moment - never under an air, lava or hot-floor row, a busy
  //  action or a hold: a stale stand pressed `back` into them; audit)
  if (now - fightAt > 400 || !active || active.kind !== 'creeper' || busy || pinned || !enabled) return
  const held = bot.heldItem
  if (!held || !/_(sword|axe)$/.test(held.name)) return
  if (now - lastAttackAt < (/_axe$/.test(held.name) ? 1000 : 600)) return
  if (creeperFusing(t) !== false) return
  const eye = bot.entity.position.offset(0, 1.62, 0); const p = t.position
  const cx = Math.max(p.x - 0.3, Math.min(eye.x, p.x + 0.3)); const cy = Math.max(p.y, Math.min(eye.y, p.y + 1.7)); const cz = Math.max(p.z - 0.3, Math.min(eye.z, p.z + 0.3))
  if (Math.hypot(eye.x - cx, eye.y - cy, eye.z - cz) > 2.9) return
  bot.lookAt(p.offset(0, 1.2, 0), true).catch(() => {})
  bot.setControlState('forward', false); bot.setControlState('sprint', false)
  bot.attack(t); lastAttackAt = now; creeperBackUntil = now + 500
  bot.setControlState('back', !pinned)
  // (a strike is progress: the stand-off clock starts again - knocked back, its next approach never beat its closest)
  if (creeperFight) { creeperFight.closest = Infinity; creeperFight.since = now }
}
// TAKE COVER FROM A SHOOTER - the one answer for every flee from one (being shot, too weak, a charge not worth it): out of
// its sight already, stay; else a step to a cell it cannot see; else a wall put up - once a cell, and only with a block to
// put and room to put it; else away. Running straight off across the open slope took four bolts and the bot, twice, under
// a pillager patrol (2026-10-02; audit)
const wallTried = new Set()
function poisoned () { try { const ef = bot.registry.effectsByName; const id = ef && ef.Poison && ef.Poison.id; return id != null && !!(bot.entity.effects && bot.entity.effects[id]) } catch { return false } }
function hungryNow () { return bot.food <= 14 || (bot.health < 20 && bot.food < inv.REGEN_FOOD) }
const douseTried = new Map() // (a lit fire's cell -> until when the shovel's douse is not tried again)
const coverTrail = [] // { t, x, z }: where a flight to cover has been, the last 2s
// THE FLIGHT IS PINNED, not "pinned by this shooter": cover that cannot be had is the BODY's state (no step, no wall). Kept per
// shooter, a patrol's nearest changed every second or two - the new one was "close", not cornered, its cover flight began, the
// old one was nearest again and cornered: fight 0.2-1s, cover, fight, 25 turns in 62s, never a kill, 2026-10-07 13:34
let pinnedCover = null // { until }
let coverBranch = 'none'; let coverStuckSaid = 0 // (what the last cover tick did; a cover flight that stands still, said once in 10s - evidence only)
let fightCornered = false // the fight under way began cornered: it stays the answer while it lasts (cover did not move since)
function coverPinned () { return (!!pinnedCover && Date.now() < pinnedCover.until) || (fightCornered && !!active && active.kind === 'fight') }
// OFF THE LAVA'S EDGE ON FOOT (offLava's step), its keys set every physics tick: the rows run each 200ms, 0.6 of a block at a walk, and the clean strip in
// the middle of a cell between two of lava is 0.4 wide. Open ground past the step (`run`): a sprinting jump, the lava may be running after it. None: a walk
// that lets go its glide short of the middle - the sprinting jump off the one clean cell landed in the next lava (an island, a broken shore: dead in 2s;
// audit). lavaStep: the last place the body moved from; out of the lava and 2s without a step made, the row lets go
let lastLavaAt = 0
let lavaStep = null // { x, z, at, to }
function lavaTick () {
  if (!lavaStep || !lavaStep.to || !active || active.kind !== 'lava' || busy || !enabled || !bot.entity || bot.health <= 0) return
  const to = lavaStep.to; const me = bot.entity.position; const v = bot.entity.velocity; const d = Math.hypot(to.x + 0.5 - me.x, to.z + 0.5 - me.z)
  steerTo(to, { jump: !!to.run || to.y > Math.floor(me.y + 0.01) || (d > 0.4 && Date.now() - lavaStep.at > 500), sprint: !!to.run })
  if (!pinned && !to.run) bot.setControlState('forward', d > 0.08 + 1.2 * Math.hypot(v.x, v.z))
}
// ALIGHT: out of the lava or off the fire a body burns on, 1 hp a second for up to 15 s past the last touch of lava, whatever it wears - 14 hp, and nothing here knew it
// was burning. Water puts it out: the nearest a body can walk to, near enough that the walk is shorter than the burning by more than it is worth. fire.since: the last touch
const BURN_S = 15; const RUN_SPEED = 5; const WATER_PAYS = 5 /* (seconds of burning saved, for the bite and the healing it puts off: 50 off, 4 saved, the body was worse for it; audit) */; const WATER_LOOK = 5000 // (all of open ground within 50 steps)
let fire = null // { since, water: {x,y,z}|null, asked: {x,z}|null (where the look was taken from), looking, at, x, z }
// (over safe stands, a step up or down at a time - never water seen through rock; the cell the body goes into, and how many steps off it is. A hundred cells
//  at a time, the event loop's turn between: in one piece 1200 were 30-70 ms on real chunks, and reached 24 blocks over open ground; audit)
async function waterWay (me, most, on) {
  const wet = new Map(); const lavaAt = (x, y, z) => { const i = x + ',' + y + ',' + z; let v = wet.get(i); if (v === undefined) { v = world.isLavaBlock(world.at(bot, x, y, z)); wet.set(i, v) } return v }
  const lavaBy = q => { for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) if (lavaAt(q.x + dx, q.y + dy, q.z + dz)) return true; return false }
  const s = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z), n: 0 }; const k = q => q.x + ',' + q.y + ',' + q.z
  const seen = new Set([k(s)]); const line = [s]
  for (let i = 0; i < line.length && i < WATER_LOOK; i++) {
    if (i % 100 === 99) { await new Promise(resolve => setImmediate(resolve)); if (!on()) return null }
    const c = line[i]; if (c.n >= most) break
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [0, -1, 1]) {
        const q = { x: c.x + dx, y: c.y + dy, z: c.z + dz, n: c.n + 1 }; if (seen.has(k(q))) continue
        const b = world.at(bot, q.x, q.y, q.z); const over = world.at(bot, q.x, q.y + 1, q.z)
        if (dy <= 0 && b && b.name === 'water' && over && (world.isAirish(over) || over.name === 'water') && (!dy || world.isAirish(world.at(bot, q.x, c.y + 1, q.z))) && !lavaBy(q)) return q
        if (!safeStand(q.x, q.y, q.z) || lavaBy(q)) continue
        seen.add(k(q)); line.push(q); break
      }
    }
  }
  return null
}
let hotStuck = null // { k, since, last }: the fire the body has been on, across its bounces (the hot row)
// (what burns a body in a cell - world.burnsAt, the planner's reading too: one predicate; `feet` the body's own y when live)
const hotBlock = b => world.hotBlock(b)
const burnsAt = (x, y, z, feet) => world.burnsAt(bot, x, y, z, feet)
// (A SHOULDER IN THE LAVA, the feet's own cell clean: the first step of the way over dry stands to one with no lava beside it - the lava may be running this way -
//  or, with none in reach, the middle of its own cell, out of the lava's reach for now. Null: the feet are in it, any stand near will do)
function offLava (me) {
  const s = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) }
  const dry = q => world.standable(bot, q.x, q.y, q.z) && !world.isLavaBlock(world.at(bot, q.x, q.y, q.z)) && !world.isLavaBlock(world.at(bot, q.x, q.y + 1, q.z))
  if (!dry(s)) return null
  const k = q => q.x + ',' + q.y + ',' + q.z; const seen = new Set([k(s)]); const line = [s]
  for (let i = 0; i < line.length && i < 120; i++) {
    const c = line[i]
    if (!world.lavaNear(bot, c, 1)) { let q = c; while (q.from && q.from !== s) q = q.from; const dx = q.x - s.x; const dz = q.z - s.z; const run = (dx || dz) && [1, 2].every(n => [0, -1, 1].some(dy => { const t = { x: q.x + dx * n, y: q.y + dy, z: q.z + dz * n }; return safeStand(t.x, t.y, t.z) && dry(t) })); return { x: q.x, y: q.y, z: q.z, run } }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, -1, 1]) { const q = { x: c.x + dx, y: c.y + dy, z: c.z + dz, from: c }; if (seen.has(k(q)) || !safeStand(q.x, q.y, q.z) || !dry(q)) continue; seen.add(k(q)); line.push(q); break }
  }
  return { x: s.x, y: s.y, z: s.z, stay: true }
}
// A SAFE STANDING CELL - the one predicate every row that steers the body onto a cell of its own choosing asks (the lip, the hot
// floor, the doomed leaf): a stand (world.standable), nothing burning there (burnsAt), and its middle over its floor - no lip
// (the lip row's own trigger). Two rows each with their own idea of "firm" handed the body back and forth; audit 2026-10-07
function safeStand (x, y, z) { return world.standable(bot, x, y, z) && !burnsAt(x, y, z) && world.dropAt(bot, x + 0.5, y, z + 0.5) === 0 }
let holdSaidAt = 0 // (the out-of-sight hold's line, every 30s while it lasts: a hold must be visible in the log)
// A RELEASE THAT WALKED BACK INTO THE ARROWS: the hidden-step release, then the task's walk into sight, a hit, cover, the hold,
// released again - hp each lap with no end (the 2026-10-02 case; audit). A ranged hit from one of the shooters about at a
// release within 60s of it takes the release away for them 3 minutes: the hold is "till they are gone" again
let lastRelease = null // { at, ids }
const noRelease = new Map() // shooter id -> until
// The first cell next to us - feet level, a step up or down, the body's own cell - that one of `sh` can see (null: none): a
// step that would show us. Only cells a body could stand in count - a step into the rock is no step. No step at all (a capped
// hole): the way out is dug, its sight unread - held, as the dug-in hold always was (the director dug out through the cap into
// the arrows; audit)
// (read once a second at most, and again at once when the body or a shooter changes cell: up to 13 cells x 2 heights x every
//  shooter of rays on each 200ms tick for nothing - body first; audit)
let exposedMemo = null // { at, key, res }
function exposedStep (sh) {
  const f = bot.entity.position.floored()
  const key = f.x + ',' + f.y + ',' + f.z + '|' + sh.map(s => { const q = s.position.floored(); return s.id + '@' + q.x + ',' + q.y + ',' + q.z }).join(';')
  if (exposedMemo && exposedMemo.key === key && Date.now() - exposedMemo.at < 1000) return exposedMemo.res
  const res = exposedStepRead(sh, f)
  exposedMemo = { at: Date.now(), key, res }
  return res
}
function exposedStepRead (sh, f) {
  let steps = 0
  for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const dy of dx === 0 && dz === 0 ? [0] : [0, 1, -1]) {
      const x = f.x + dx; const y = f.y + dy; const z = f.z + dz
      if ((dx || dz) && !world.standable(bot, x, y, z)) continue
      if (dx || dz) steps++
      const at = new Vec3(x + 0.5, y, z + 0.5)
      for (const s of sh) { const sEye = s.position.offset(0, (s.height || 1.9) * 0.85, 0); if (canSee({ position: at, height: 1.8 }, sEye) || canSee({ position: at, height: 1.1 }, sEye)) return `${s.name} would see ${x},${y},${z}` }
    }
  }
  return steps ? null : 'no step out but by digging'
}
// pinned by this shooter and it is a few steps off (a short run, then the blade): cornered - see chargeAffordable
function pinnedClose (e, d) { return coverPinned() && d < 6 }
// THE SAFEHOUSE FIRST: a shooter on us within a short run of the safehouse, outside it - the run goes for the door, opened
// on the way, shut behind us inside: a player runs indoors. Cover cells three steps out, a wall of two blocks and a dug hole
// were all the reflex knew, and the third pillager death of the night came 8 blocks from its door, shot 12 -> 0 in a hole,
// 2026-10-04 (the director's hideout rule could not run while the reflex held the body)
let safeRun = null // { inside, at, lastP, lastAt } while the run lasts
let safeDoorAt = 0
// (a run that stood still: the cover rows for a while instead of the same blocked run again; audit - AT THAT PLACE: shut for 20s wherever the body
//  was, a run that failed 8b from the door was not asked again on the 10b the fight then led away from it, 2026-12-23 15:04)
let safeRunRefused = null // { at, p }
const runRefusedHere = () => !!safeRunRefused && Date.now() - safeRunRefused.at < 20000 && bot.entity.position.distanceTo(safeRunRefused.p) < 2
// THE WAY HOME FROM A SHOOTER: the safehouse's inside cell and how far it is - within the hideout's reach, level enough, not
// inside already, and no shooter about nearer the door than us near the straight line to it (the run would pass by it; audit).
// Null: no way home. One reading for the planner's run and the step-by-step retreat (homeRetreat)
function homeWay (e) {
  const hm = require('./memory').get().hut; const mv = require('./move')
  if (!hm || !hm.box || !hm.door) return null
  const me = bot.entity.position
  if (mv.insideHut(me.floored())) return null
  // (the recorded home cell when it lies in the hut - its centre may hold furniture; audit)
  const h0 = require('./memory').get().home
  const inside = h0 && mv.insideHut({ x: h0.x, y: h0.y, z: h0.z }) ? { x: h0.x, y: h0.y, z: h0.z } : { x: Math.floor((hm.box.x1 + hm.box.x2) / 2), y: hm.box.y1, z: Math.floor((hm.box.z1 + hm.box.z2) / 2) }
  const dd = Math.hypot(me.x - inside.x - 0.5, me.z - inside.z - 0.5)
  if (Math.abs(me.y - inside.y) > 5 || dd > HIDEOUT_REACH) return null
  if (!wayClear(me, inside, shootersAbout(e).map(s => s.position))) return null
  return { inside, dd }
}
// (pure: no shooter nearer the door than `me` and within 6 of the straight line to it)
function wayClear (me, inside, shooterPs) {
  const dd = Math.hypot(me.x - inside.x - 0.5, me.z - inside.z - 0.5)
  const segDist = q => { const ax = inside.x + 0.5 - me.x; const az = inside.z + 0.5 - me.z; const L = ax * ax + az * az || 1; const t = Math.max(0, Math.min(1, ((q.x - me.x) * ax + (q.z - me.z) * az) / L)); return Math.hypot(me.x + t * ax - q.x, me.z + t * az - q.z) }
  return !shooterPs.some(q => Math.hypot(q.x - inside.x - 0.5, q.z - inside.z - 0.5) < dd && segDist(q) < 6)
}
// COVER CANNOT BE HAD HERE: takeCover's last branch this moment (no step out of sight, no wall) - or the flight pinned. While
// it holds the long run is weighed (runAffordable), and the retreat toward the door it steers is not mistaken for a free flight
let noCoverAt = 0
function coverless () { return coverPinned() || Date.now() - noCoverAt < 1000 }
// THE LONG RUN'S GATE (pure): a short run - 28 - while cover here can still win; past it only outgunned, cover not to be had,
// and the run's own exchange affordable. (Cover and the blade by turns 38-45b from the door under four crossbows was the death
// the run was made for, 2026-10-07 13:34; audit)
function longRunOk (dd, { coverGone, isOutgunned, affordable }) { return dd <= 28 || (coverGone && isOutgunned && affordable) }
function safehouseRun (e, label) {
  if (safeRun) { const s = safeRunStep(); if (s === 'go') { fleeTarget = fleeTarget || e; setActive('flee', label + ' - to the safehouse'); return true } return false }
  if (busy || runRefusedHere() || hiddenStepHurt(e)) return false
  const way = homeWay(e); if (!way) return false
  const { inside, dd } = way
  const me = bot.entity.position
  if (dd > 28 && !longRunOk(dd, { coverGone: coverless(), isOutgunned: outgunned(hostiles(24)), affordable: runAffordable(dd, shootersAbout(e)) })) return false
  fleeTarget = e
  if (!safeRun) { log('reflex', `${label} - running for the safehouse ${Math.round(dd)}b off`); safeRun = { inside, at: Date.now(), lastP: me.clone(), lastAt: Date.now() } }
  setActive('flee', `${label} - to the safehouse`)
  shieldDown()
  safeRunGoal()
  safeRunDoor()
  return true
}
// (ITS GOAL, SET WHENEVER IT IS NOT THERE: asked once at the start, whoever cleared it after - the walk it broke into, the edge brake - left the run standing)
function safeRunGoal () {
  const { inside } = safeRun; const g = bot.pathfinder.goal
  if (g instanceof goals.GoalBlock && g.x === inside.x && g.y === inside.y && g.z === inside.z) return
  bot.pathfinder.setMovements(require('./move').movementsFor(bot, { dig: false, place: false }))
  bot.pathfinder.setGoal(new goals.GoalBlock(inside.x, inside.y, inside.z), true)
}
// (at the hurt line with a step out of every shooter's sight beside us: that step - asked before a run begins too. Its refusal held by the clock; by the place alone the run
//  began again two blocks on and was given up the next tick, step after step; audit)
function hiddenStepHurt (e) { return bot.health <= hurtLine() && !!e && e.isValid && shoots(e) && !!(fleeHeading(e) || {}).hidden }
// THE RUN'S ONE STEP, from both call sites - the shooter rows re-enter takeCover every tick under fire, and the stall and door
// checks living only in the tick's continuation never ran there (audit): 'go' = keep running, 'off' = no run (cover rows)
function safeRunStep () {
  if (!safeRun) return 'off'
  const me = bot.entity.position
  if (require('./move').insideHut(me.floored())) {
    const od = openDoorNear()
    if (od && Date.now() - safeDoorAt > 250) { safeDoorAt = Date.now(); bot.activateBlock(od).catch(() => {}) }
    if (od && Date.now() - safeRun.at < 35000) return 'go' // (held until the door is shut - takeCover must not take over first)
    try { bot.pathfinder.setGoal(null) } catch {}
    safeRun = null
    return 'off'
  }
  if (me.distanceTo(safeRun.lastP) > 0.5) { safeRun.lastP = me.clone(); safeRun.lastAt = Date.now() }
  // (down to the hurt line on the way with a step out of every shooter's sight beside us: that step, not the rest of the run; audit)
  const hurtOut = hiddenStepHurt(fleeTarget)
  if (hurtOut) log('reflex', `the safehouse run at hp ${Math.round(bot.health)} - a step out of sight is beside me: taking cover instead`)
  if (hurtOut || Date.now() - safeRun.lastAt > 2000 || Date.now() - safeRun.at > 30000 || !fleeTarget || !fleeTarget.isValid) {
    safeRun = null; safeRunRefused = { at: Date.now(), p: me.clone() }
    try { bot.pathfinder.setGoal(null) } catch {}
    return 'off'
  }
  safeRunGoal()
  safeRunDoor()
  return 'go'
}
function openDoorNear () {
  const p = bot.entity.position
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, 1]) {
    const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (!b || !/_door$/.test(b.name) || /iron_door/.test(b.name)) continue
    let open = false; try { const o = b.getProperties().open; open = o === true || o === 'true' } catch {}
    if (open) return b
  }
  return null
}
// the run's own door: opened in the way, shut behind once inside (pillagers and skeletons do not open doors)
function safeRunDoor () {
  const mv = require('./move')
  if (Date.now() - safeDoorAt < 1000) return
  if (!mv.insideHut(bot.entity.position.floored())) { const d = mv.closedDoorAt(bot); if (d) { safeDoorAt = Date.now(); bot.activateBlock(d).catch(() => {}) } return }
  const p = bot.entity.position
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    const b = world.at(bot, p.x + dx, p.y, p.z + dz)
    if (!b || !/_door$/.test(b.name) || /iron_door/.test(b.name)) continue
    let open = false; try { const o = b.getProperties().open; open = o === true || o === 'true' } catch {}
    if (open) { safeDoorAt = Date.now(); bot.activateBlock(b).catch(() => {}); return }
  }
}
// A CAPPED HOLE FROM A SHOOTER - every rule a dig-in has: not busy, a pocket that is one (its walls two and three down all solid, a
// side to cap against one down: a cave's hole open sideways lets the arrows in and each try digs three deeper), a pickaxe and a
// block to cap it, never in the safehouse or a hole already, and canDigInHere (nothing within 6, no fluid, no void, no build or
// foreign cell, not in our own ground; audit)
function shooterHoleOk () {
  if (busy || !inv.bestTool(bot, 'pickaxe', 4) || !inv.shelterBlock(bot) || require('./move').insideHut(bot.entity.position.floored()) || enclosed()) return false
  const p0 = bot.entity.position.floored(); const solidAt = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isSolid(b) }
  const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  const pocket = [2, 3].every(dy => sides.every(([dx, dz]) => solidAt(p0.x + dx, p0.y - dy, p0.z + dz))) && sides.some(([dx, dz]) => solidAt(p0.x + dx, p0.y - 1, p0.z + dz))
  return pocket && canDigInHere()
}
function shooterHole (e, why) {
  fleeTarget = e
  setActive('dig-in', why)
  // (and held there while the shooter is about: let go at once, the director walked out through the cap into the
  //  arrows and the next lap dug another hole - the flee's out-of-sight hold keeps it still till the shooter is gone; audit)
  runBusy('dig in', g => digIn(g), 30000, null, () => { stopDig(); stopWalk() }).then(() => {
    if (!active || active.kind !== 'dig-in') return
    if (enclosed() && fleeTarget && fleeTarget.isValid && shoots(fleeTarget)) setActive('flee', `dug in - holding till the ${fleeTarget.name} is gone`)
    else clearActive()
  })
}
// WHEN COVER IS NOT TO BE HAD (pure): outgunned with no step out of sight and no wall - a capped hole first, by day too (the
// night's dig-in row knew it only in the dark); then the retreat toward the door; then the shield and a step back
function noCoverAnswer ({ isOutgunned, holeOk, retreat }) { return isOutgunned && holeOk ? 'hole' : retreat ? 'retreat' : 'shield' }
// NO WALK AWAY LEFT, AND A DROP THAT CAN BE TAKEN: off it (move.dropFrom). true: under way
let dropAwayAt = 0
function dropAway (e, kind) {
  if (busy || pinned || Date.now() - dropAwayAt < 1500) return false
  const mv = require('./move'); const best = mv.dropFrom(bot, e.position); if (!best) return false
  dropAwayAt = Date.now(); shieldDown()
  log('reflex', `no way to run from the ${e.name} (${e.position.distanceTo(bot.entity.position).toFixed(1)}b) - off the edge: a ${best.drop}-block drop onto the ${best.land} at ${best.x},${best.y},${best.z} (hp ${Math.round(bot.health)})`)
  runBusy('drop away', () => mv.takeDrop(bot, best.from, best), 3500, kind, stopWalk)
  return true
}
function takeCover (e, label) {
  if (safehouseRun(e, label)) return
  // A WITCH IS OUTRUN, NOT HIDDEN FROM: a splash potion arcs over a wall and a witch walks up to a hole - walled off at 10b,
  // then dug in, it stood at the hole's rim and threw harming down into it, 19 -> 0 in 15s on the spruce expedition
  // (2026-10-04). It walks at a zombie's pace and throws from ~8 blocks: a sprint away takes the bot out of its reach, and
  // the flee holds while it is about (the rows' own range). Only when every shooter about is a witch - a skeleton's arrows
  // still want cover
  if (MAGIC.has(e.name) && shootersAbout(e).every(s => MAGIC.has(s.name))) {
    fleeTarget = e
    setActive('flee', `${label} - out of its throw`)
    shieldDown()
    try { bot.pathfinder.setGoal(null) } catch {}
    const h = fleeHeading(e)
    if (h) { bot.setControlState('back', false); return steerTo(h, { jump: h.jump, sprint: bot.food > 6 }) }
    for (const k of ['forward', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
    bot.setControlState('back', !pinned)
    return
  }
  // COVER THAT IS NOT: still hit under it - a cave's skeleton shot round each 1-2 block wall, 20 -> 0 in 27s, eight walls
  // and two meals, never more than cover (2026-10-03). Six hp lost in the last 8s under cover is the proof: sealed in
  // instead, the capped hole the night and the enderman already use (pickaxe and a block in hand; never at home)
  {
    const now = Date.now(); const lost = hurtLog.filter(q => now - q.at < 8000).reduce((a, q) => a + q.d, 0)
    // (a pocket that is one - its walls two and three down all solid, a side to cap against one down: a cave's hole open
    //  sideways lets the arrows in and each try digs three deeper; and nothing that bites within 6 - the hole's 30s hold
    //  blocks every row, the creeper's too; audit)
    // (and nothing within 6, a shooter too - canDigInHere's own rule. That close, cover that cannot be had is a fight: pinnedClose)
    if (lost >= 6 && shooterHoleOk()) return shooterHole(e, `${e.name} - cover is not stopping it (${Math.round(lost)} hp in 8s): a capped hole`)
  }
  fleeTarget = e; noteCover()
  // (A FLIGHT TO COVER THAT DOES NOT MOVE - the edge guard holding every step at a drop - while the shooter still sees us: 78
  //  stopped steps and a skeleton's 18s of arrows, 2026-10-03. Pinned, the charge is weighed without the trip's caution or the
  //  earlier flight - chargeAffordable - as a shooter in reach is; the arithmetic still decides)
  { const now = Date.now(); const me = bot.entity.position
    coverTrail.push({ t: now, x: me.x, z: me.z }); while (coverTrail.length && now - coverTrail[0].t > 2000) coverTrail.shift()
    const old = coverTrail[0]
    if (old && now - old.t >= 1500 && Math.hypot(me.x - old.x, me.z - old.z) < 0.4 && shootersAbout(e).some(s => canSee(s))) pinnedCover = { until: now + 3000 }
    if (old && now - old.t >= 1500 /* (as the pin above: the trail keeps 2s, and at ticks of 201-203ms its oldest is never past 1830) */ && Math.hypot(me.x - old.x, me.z - old.z) < 0.4 && now - coverStuckSaid > 10000) {
      coverStuckSaid = now; const hd = fleeMemo && fleeMemo.best; const sh = shootersAbout(e)
      log('reflex', `cover flight standing still at ${me.x.toFixed(1)},${me.y.toFixed(1)},${me.z.toFixed(1)} (hp ${Math.round(bot.health)}): did "${coverBranch}", heading ${hd ? `${hd.x},${hd.y},${hd.z}${hd.hidden ? ' hidden' : ''}${hd.jump ? ' jump' : ''}` : 'none'}, pinned ${pinned}, edge ${edgeHeld ? `${edgeHeld.x},${edgeHeld.z}` : 'none'}, blade ${!!inv.bestWeapon(bot)}, ${sh.slice(0, 4).map(s => `${s.name} ${s.position.distanceTo(me).toFixed(1)}b ${canSee(s) ? 'seen' : 'unseen'}`).join(', ')}`)
    } }
  setActive('flee', label)
  try { bot.pathfinder.setGoal(null) } catch {}
  const still = () => { shieldDown(); for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false) }
  // (out of sight of EVERY shooter about, and nothing landing: a patrol is three to five crossbows - "out of its sight, stay"
  //  read the one picked, and the others shot the bot standing still, keys none, 16 -> 0 in 10s, twice in two minutes,
  //  2026-10-03)
  // (a SHOOTER's hit, not any hp lost: fire or a witch's poison tick every second and would never let the bot stay hidden;
  //  a shooter fires only with a line to us - its hit is the proof of being seen; audit A3)
  const hitNow = Date.now() - lastHurtAt < 2500 && !!lastHurtBy && shoots(lastHurtBy)
  // (STANDING ON PURPOSE IS NO PIN: the trail starts anew where the body stays by choice - out of sight, or laying its wall. Two walls laid in 3s under four crossbows read as
  //  a flight that cannot move: "cornered - no cover to be had" with a way to go and the door 8b off, a fight not weighed at all, dead 15s later, 2026-12-23 15:04; audit)
  if (!hitNow && !shootersAbout(e).some(s => canSee(s))) { coverBranch = 'hidden, still'; coverTrail.length = 0; return still() }
  const h = fleeHeading(e)
  if (h && h.hidden) { coverBranch = 'step out of sight'; shieldDown(); bot.setControlState('back', false); return steerTo(h, { jump: h.jump, sprint: bot.food > 6 }) }
  const f = bot.entity.position.floored(); const ck = f.x + ',' + f.y + ',' + f.z
  if (!busy && !wallTried.has(ck) && inv.shelterBlock(bot) && e.position.distanceTo(bot.entity.position) >= 3) {
    wallTried.add(ck); if (wallTried.size > 64) wallTried.clear()
    shieldDown(); coverBranch = 'wall'; coverTrail.length = 0
    return runBusy('wall off', g => wallOff(e, g), 3500, 'flee')
  }
  if (h) { coverBranch = 'away, in sight'; shieldDown(); bot.setControlState('back', false); return steerTo(h, { jump: h.jump, sprint: bot.food > 6 }) }
  // NO STEP OUT OF SIGHT AND NO WALL: the shield, raised to the nearest shooter that sees us, while the body backs off - it was
  // lowered on every cover tick, and 25 turns of cover under four crossbows never blocked a bolt with it in the off hand,
  // 2026-10-07 13:34. Held, not re-raised each tick (a shield blocks only 5 ticks after it goes up)
  noCoverAt = Date.now()
  // THE RETREAT HOME, STEP BY STEP: no cover here and the door within the hideout's reach with no shooter on the way - walked
  // toward it on the flee's own walkable, swept-for-drops heading (never over a drop), sprinting; each tick safehouseRun above
  // weighs the run again as the distance shrinks, and takes it once its own exchange is affordable. Backing off on the spot
  // with no goal was all there was, 28-48b from the door under a spread patrol (audit, 2026-10-07)
  // (the hole first, when outgunned: noCoverAnswer)
  const og = outgunned(hostiles(24)); const holeOk = og && shooterHoleOk()
  const rh = holeOk ? null : homeRetreat(e)
  const ans = noCoverAnswer({ isOutgunned: og, holeOk, retreat: !!rh }); coverBranch = 'no cover: ' + ans
  if (ans === 'hole') return shooterHole(e, `outgunned by ${shootersAbout(e).length} shooters, no cover here: a capped hole`)
  if (ans === 'shield' && dropAway(e, 'flee')) return
  if (ans === 'retreat') { shieldDown(); bot.setControlState('back', false); return steerTo(rh, { jump: rh.jump, sprint: bot.food > 6 }) }
  for (const k of ['forward', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
  bot.setControlState('back', !pinned)
  const seer = inv.offhandShield(bot) ? shootersAbout(e).filter(s => canSee(s)).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] : null
  // (backing off FACING it, shield or none: turned any other way the back key walked it into the rock beside, or at the shooter; audit)
  if (!seer) { shieldDown(); bot.lookAt(e.position.offset(0, (e.height || 1.9) * 0.8, 0), true).catch(() => {}); return }
  bot.lookAt(seer.position.offset(0, (seer.height || 1.9) * 0.8, 0), true).catch(() => {})
  shieldUp()
}
// the next cell of the retreat: the flee's heading pick, turned toward the door (within 100 degrees of it), walkable and swept
// for drops; null: no way home, or no safe step toward it
let retreatSaid = 0
function homeRetreat (e) {
  if (busy || runRefusedHere()) return null
  const way = homeWay(e); if (!way) return null
  const me = bot.entity.position
  const toward = Math.atan2(way.inside.z + 0.5 - me.z, way.inside.x + 0.5 - me.x)
  const h = fleeHeadingPick(e, me, toward, shootersAbout(e))
  if (!h) return null
  if (Date.now() - retreatSaid > 10000) { retreatSaid = Date.now(); log('reflex', `no cover here - retreating toward the safehouse ${Math.round(way.dd)}b off, step by step (the run when its exchange allows)`) }
  return h
}
// every shooter about that can reach us - the one picked first: a patrol, never only the one the rows chose (2026-10-03)
function shootersAbout (t) {
  const me = bot.entity.position
  const out = t && shoots(t) ? [t] : []
  for (const h of hostiles(24)) if (h.e !== t && shoots(h.e) && Math.abs(h.e.position.y - me.y) < 12) out.push(h.e)
  return out
}
function fleeHeading (t, group = null) {
  const me = bot.entity.position
  // (from a shooter: away from the patrol's middle, not the one picked - fled from one, the bot ran along the others' line)
  // (`group`: the melee pack outmatching us - away from its middle the same way, meleeExchange)
  const sh = group || (shoots(t) ? shootersAbout(t) : [t])
  const cx = sh.reduce((a, e) => a + e.position.x, 0) / sh.length; const cz = sh.reduce((a, e) => a + e.position.z, 0) / sh.length
  const away = Math.atan2(me.z - cz, me.x - cx)
  const ids = sh.map(e => e.id).sort((a, b) => a - b).join(',') // (stable: the distance order swaps each tick in a moving patrol)
  if (fleeMemo && fleeMemo.id === t.id && fleeMemo.ids === ids && fleeMemo.at.distanceTo(me) < 1 && Math.abs(((away - fleeMemo.away) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) < Math.PI / 6) return fleeMemo.best
  const pick = fleeHeadingPick(t, me, away, sh)
  fleeMemo = { id: t.id, ids, at: me.clone(), away, best: pick } // (a different mob is a different pick)
  return pick
}
function fleeHeadingPick (t, me, away, sh = [t]) {
  // afloat: no dry step within three blocks mid-river, and "back" drifted the bot in place while drowned hit it to death
  // (2026-09-27) - swim for the nearest bank that is not toward the threat
  if (world.feetInWater(bot) && !bot.vehicle) return shoreHeading(me, away)
  let best = null
  // (ACROSS a trident's line, not down it: it is thrown at where the body is, and at a sprint that is two blocks away when it lands; straight off every throw flew true)
  const spear = kind(t) === 'trident_drowned'; const v0 = bot.entity.velocity; const rank = q => spear ? Math.abs(q.diff - Math.PI / 3) - (q.keeps ? 0.3 : 0) : q.diff
  for (let i = 0; i < 16; i++) {
    const a = i * Math.PI / 8
    let diff = Math.abs(((a - away) + 3 * Math.PI) % (2 * Math.PI) - Math.PI)
    if (diff > Math.PI * 0.56) continue
    let y = Math.floor(me.y); let ok = true; let jump = false; let cell = null
    for (let s = 1; s <= 3 && ok; s++) {
      const x = Math.floor(me.x + Math.cos(a) * s); const z = Math.floor(me.z + Math.sin(a) * s)
      const dy = [0, 1, -1, -2].find(k => world.standable(bot, x, y + k, z))
      if (dy == null) { ok = false; break }
      if (dy === 1) jump = true
      y += dy
      const floor = world.at(bot, x, y - 1, z)
      if (!floor || world.isWaterBlock(floor) || world.lavaNear(bot, { x, y, z }, 1)) { ok = false; break }
      cell = { x, y, z }
    }
    if (!ok || !cell) continue
    // SWEPT, not stepped: whole-block samples on a diagonal, or from a body near a cell's edge, skip the void corner the
    // line crosses between them - every flee round of a creeper chase steered onto a 23-block cliff's lip and the brake
    // caught it there, until it did not (2026-09-28). Every half block along the way, the hitbox's width either side
    // (each drop from the floor just walked - carried along the line: from the start's height a walkable slope read as
    //  one big drop and every downhill heading was refused; a real cliff still is - audit 2026-09-28)
    let swept = true; let yRun = Math.floor(me.y)
    const px = -Math.sin(a) * 0.3; const pz = Math.cos(a) * 0.3
    for (let d = 0.5; d <= 3 && swept; d += 0.5) {
      const cx = me.x + Math.cos(a) * d; const cz = me.z + Math.sin(a) * d
      for (const k of [0, 1, -1]) if (world.dropAt(bot, cx + px * k, yRun, cz + pz * k) > world.SAFE_DROP) { swept = false; break }
      if (!swept) break
      // (the floor under the line here: down the slope, or a step up onto it)
      const feet = world.at(bot, cx, yRun, cz)
      if (feet && world.isSolid(feet)) yRun++; else yRun -= world.dropAt(bot, cx, yRun, cz)
    }
    if (!swept) continue
    // (from a SHOOTER: a cell out of its sight first - cover beats distance; audit 2026-10-02)
    // (the body AND the head out of its sight: an overhang hides a head, not a chest; audit)
    // (from EVERY shooter about: a cell out of one crossbow's sight was in the next one's, 2026-10-03)
    const at = new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5); const keeps = Math.cos(a) * v0.x + Math.sin(a) * v0.z > 0.05
    const hidden = shoots(t) && !MAGIC.has(t.name) ? sh.every(s => { const sEye = s.position.offset(0, (s.height || 1.9) * 0.85, 0); return !canSee({ position: at, height: 1.8 }, sEye) && !canSee({ position: at, height: 1.1 }, sEye) }) : false
    if (!best || (hidden && !best.hidden) || (hidden === best.hidden && rank({ diff, keeps }) < rank(best))) best = { x: cell.x, y: cell.y, z: cell.z, jump, diff, hidden, keeps }
  }
  return best
}
// The bank: rings outward from the body, the first ring with dry ground on it wins (the nearest bank is the way out), the
// most direct cell of that ring first; lava is asked of the winner only. The answer holds until the body has swum ~2
// blocks or the threat has swung round - the whole 25x25x4 box, with a 27-block lava probe per standable cell, ran every
// 200ms of a swim-flee (2026-09-27).
let shoreMemo = null // { x, z, away, res }
// A SWIMMER'S OWN WAY OUT, declared: the bank it went in from (clay's squid hunt, up to 40 out). The rings look 12 round, and past that the
// flee had nowhere and let go - the body drifted mid-river while the drowned hit it. Used only when the rings find none; audit
let shoreHeld = null
function holdShore (c) { const h = shoreHeld = { x: c.x, y: c.y, z: c.z }; shoreMemo = null; return () => { if (shoreHeld === h) { shoreHeld = null; shoreMemo = null } } }
function shoreHeading (me, away) {
  if (shoreMemo && Math.hypot(me.x - shoreMemo.x, me.z - shoreMemo.z) < 2 &&
    Math.abs(((away - shoreMemo.away) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) < Math.PI / 4) return shoreMemo.res
  const fx = Math.floor(me.x); const fz = Math.floor(me.z); const fy = Math.floor(me.y)
  let res = null
  for (let r = 2; r <= 12 && !res; r++) {
    const ring = []
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
      const d = Math.hypot(dx, dz); if (d > 12) continue
      const diff = Math.abs(((Math.atan2(dz, dx) - away) + 3 * Math.PI) % (2 * Math.PI) - Math.PI)
      if (diff > Math.PI * 0.7) continue // (sideways is fine; back past the drowned is not)
      for (const dy of [0, 1, 2, -1]) {
        const x = fx + dx; const y = fy + dy; const z = fz + dz
        if (!world.standable(bot, x, y, z)) continue
        const floor = world.at(bot, x, y - 1, z)
        if (floor && !world.isWaterBlock(floor)) ring.push({ x, y, z, jump: true, diff, cost: d + diff * 3 })
        break
      }
    }
    ring.sort((a, b) => a.cost - b.cost)
    res = ring.find(c => !world.lavaNear(bot, { x: c.x, y: c.y, z: c.z }, 1)) || null
  }
  if (!res && shoreHeld) {
    const diff = Math.abs(((Math.atan2(shoreHeld.z + 0.5 - me.z, shoreHeld.x + 0.5 - me.x) - away) + 3 * Math.PI) % (2 * Math.PI) - Math.PI)
    if (diff <= Math.PI * 0.7) res = { ...shoreHeld, jump: true, diff } // (never back past the drowned: the rings' own rule)
  }
  shoreMemo = { x: me.x, z: me.z, away, res }
  return res
}

// TREADING WATER. A player in deep water holds jump whenever nothing else is steering - let go and the body sinks.
// The pathfinder holds it only while it has a path: every replan, every gap between legs and walks (clearControlStates)
// left the body still in the water, and the head went under for 2s+ at a time mid-ocean - the air reflex took the body
// again and again (2026-09-23). Not a reflex (nothing is preempted): while the body is afloat, unsteered, not diving,
// jump is held; it is let go as the body leaves the water.
let treading = false
function tread () {
  const p = bot.entity.position
  const afloat = !bot.vehicle && !bot.entity.onGround && (world.feetInWater(bot) || world.isWaterBlock(world.at(bot, p.x, p.y - 0.3, p.z))) &&
    !world.isSolid(world.at(bot, p.x, p.y - 1, p.z))
  const steered = bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()
  if (afloat && !active && !dive && !steered) {
    if (!treading || !bot.getControlState || !bot.getControlState('jump')) bot.setControlState('jump', true)
    treading = true
  } else if (treading) {
    treading = false
    if (!active && !steered) bot.setControlState('jump', false)
  }
}

// THE EDGE. The body never walks toward a drop that hurts - whoever drives (the pathfinder's own maxDropDown is the same
// SAFE_DROP, so it never plans one; this catches its overshoots too). Two deaths on 2026-09-23 (y16 -> y-14 in a cave, y78 -> y55 into a ravine) began
// mid creeper-flee: the flee steers by hand, and with no open heading it held 'back' without looking. A veto on the
// keys, not a steering rule: whatever pressed forward/back (a reflex, a door crossing, a skill's nudge), the step is
// judged against the ground it leads onto, every physics tick, and cut - with sneak held to brake the momentum (the
// physics stops a sneaking body at an edge) - before the body goes over.
let edgeHeld = null // { x, z, drop } while the guard is braking
let jumpHeld = null // the last jump let go of near a drop (its log line once)
// A JUMP carries the body a block or more through the air, and nothing steers it there: a jump on the plaza's lip
// (the next node level with us, nothing to climb) sailed off the south cliff, 51 blocks; a climb-out's jump beside a
// drop another 20 (2026-09-25). A jump that isn't a climb onto a block ahead is refused when there is a drop that hurts
// within its reach - checked as jump is PRESSED, whoever presses it (the planner's keys are set inside the physics
// tick, but a tower, a swim float or a flee steer press it between ticks, and the jump went off before any check).
function jumpHurts (c) {
  if (!bot.entity || !bot.entity.onGround || bot.vehicle || world.feetInWater(bot)) return null
  const p = bot.entity.position; const v = bot.entity.velocity
  // the planner stepping up onto the block beside us is a climb, whatever the slope round it: judged by the velocity's
  // heading, every step up a hillside with a drop somewhere near was refused - the builder could not climb the slope
  // under the nave to its y127 cells, 2 hours of "no jump toward a 4-block drop", 2026-09-26. (Its node straight
  // overhead is a tower: that one still answers to the drop under our corners.)
  if (plannedClimb(Math.floor(p.y + 0.01))) return null
  // THE HEADINGS A JUMP GOES: the held keys summed in the body's own frame - forward and back along the look, left and
  // right across it (a strafe was never read: a random strafe and a jump at the castle rim fell 5 blocks twice, 2026-09-28)
  // - and the way the body is already sliding. A jump that hurts along either is refused.
  const speed = Math.hypot(v.x, v.z)
  const fx = -Math.sin(bot.entity.yaw); const fz = -Math.cos(bot.entity.yaw)
  let kx = 0; let kz = 0
  if (c.forward) { kx += fx; kz += fz }
  if (c.back) { kx -= fx; kz -= fz }
  if (c.left) { kx += fz; kz -= fx }
  if (c.right) { kx -= fz; kz += fx }
  const heads = []
  const kl = Math.hypot(kx, kz)
  if (kl > 0.01) heads.push([kx / kl, kz / kl])
  if (speed > 0.03) heads.push([v.x / speed, v.z / speed])
  let jx, jz
  if (heads.length) { [jx, jz] = heads[0] }
  if (jx == null) {
    // a standing jump comes down where it went up - unless we stand half over a drop already: the planner towered at
    // a wall top's lip, drifted a few hundredths a tick and fell 43 blocks (2026-09-26). Any corner of the hitbox over
    // a fall that hurts: no jump.
    const fy0 = Math.floor(p.y + 0.01)
    // (a tower on our own block, centred on it, is how a scaffold pillar climbs - 1 wide, every corner over air: refusing
    //  those left the builder short of every cell over y125 for an evening, 2026-09-26. The fall came off-centre, half
    //  over a ledge.)
    const cx = p.x - Math.floor(p.x) - 0.5; const cz = p.z - Math.floor(p.z) - 0.5
    // (0.4: the walk to a pillar's foot stops up to 0.35 off the centre - 0.25 refused every tower from there)
    if (Math.abs(cx) < 0.4 && Math.abs(cz) < 0.4 && world.isSolid(world.at(bot, Math.floor(p.x), fy0 - 1, Math.floor(p.z)))) return null
    const over = [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]].map(([dx, dz]) => world.dropAt(bot, p.x + dx, fy0, p.z + dz)).find(d => d > world.SAFE_DROP)
    return over == null ? null : { x: Math.floor(p.x), y: fy0, z: Math.floor(p.z), drop: over }
  }
  const fy = Math.floor(p.y + 0.01)
  for (const [hx, hz] of heads) {
    const ax = Math.floor(p.x + hx * 0.8); const az = Math.floor(p.z + hz * 0.8)
    const climb = world.isSolid(world.at(bot, ax, fy, az)) && !world.isSolid(world.at(bot, ax, fy + 1, az)) && !world.isSolid(world.at(bot, ax, fy + 2, az))
    if (climb) continue
    const drop = [0.8, 1.6, 2.4].map(r => world.dropAt(bot, p.x + hx * r, fy, p.z + hz * r)).find(d => d > world.SAFE_DROP)
    if (drop != null) return { x: Math.floor(p.x + hx * 1.6), y: fy, z: Math.floor(p.z + hz * 1.6), drop }
  }
  return null
}
let lastJumpCut = null // (who pressed a jump the guard let go of - the physics may already have jumped: the fall line's witness)
function noteJump (cell, who) {
  lastJumpCut = { at: Date.now(), who: who || '?' }
  if (!cell.x && cell.x !== 0) return
  if (!jumpHeld || jumpHeld.x !== cell.x || jumpHeld.z !== cell.z || Date.now() - jumpHeld.at > 5000) log('reflex', `edge: no jump toward a ${cell.drop === Infinity ? 'bottomless' : cell.drop + '-block'} drop at ${cell.x},${cell.y},${cell.z}${who ? ' (' + who + ')' : ''}`)
  jumpHeld = Object.assign({}, cell, { at: Date.now() })
  // (the planner's: the node the jump was for is refused to the planner two minutes - planned again, the same jump was let go
  //  of every few seconds for four minutes at a 21-block drop, 2026-10-04; move.refuseNode)
  if ((who === 'pathfinder' || /monitorMovement/.test(String(who || ''))) && lastPath && lastPath[0]) { try { require('./move').refuseNode(lastPath[0]) } catch {} }
}
let origSet = (k, v) => bot.setControlState(k, v)
// THE PLANNER'S STEPPING STONES ARE SCAFFOLD. mineflayer-pathfinder equips a scaffold block, then places what is in
// the hand - and the builder, equipping glass for its next window meanwhile, had the planner lay glass: 15 glass, 4
// slabs and 2 stairs stood round the cathedral walls as stepping stones, the build's own blocks (2026-09-26). Every
// place the planner asks for goes with a scaffold block in hand (re-equipped if something swapped it), or not at all.
// (THE WALK'S OWN SCAFFOLD: the kinds its movements hold - move.movementsFor's rule, what the pack has above the build's claim and
//  never the item the walk is on its way to place. A list of its own here re-equipped any of ten kinds, the claimed and the
//  spared too; audit 2026-10-07)
function walkScaffold () { const m = bot.pathfinder && bot.pathfinder.movements; return m && Array.isArray(m.scafoldingBlocks) ? m : null }
function installPlaceGuard () {
  if (typeof bot.placeBlock !== 'function') return
  const orig = bot.placeBlock.bind(bot)
  bot.placeBlock = async (ref, face, ...rest) => {
    // (no block into someone else's place, whoever asks - the planner's stepping stones, a tower, a fill: foreign.js)
    const caller = new Error().stack
    try {
      const p = ref.position.plus(face)
      if (require('./move').inForeign(p)) {
        const fg = require('./foreign')
        // (the planner's own scaffold, climbing out over their wall, is let through - and remembered; nothing else)
        if (!(fg.climbingOut() && /mineflayer-pathfinder/.test(caller))) throw Object.assign(new Error("place guard: someone else's place"), { foreign: true })
        fg.notePlaced({ x: p.x, y: p.y, z: p.z })
      }
    } catch (e) { if (e.foreign) throw e }
    if (/mineflayer-pathfinder/.test(caller)) {
      const held = bot.heldItem; const m = walkScaffold()
      if (!held || !m || !m.scafoldingBlocks.includes(held.type)) {
        const s = m ? m.getScaffoldingItem() : null
        if (!s) throw new Error("place guard: no scaffold block for the planner (none of the walk's own kinds in the pack)")
        await bot.equip(s, 'hand')
        log('act', `place guard: the planner held ${held ? held.name : 'nothing'} - placing ${s.name} instead`)
      }
      // (every block the planner puts down, remembered: its own stepping stones up a tree were never taken away - two
      //  cobblestone posts where the orchard's saplings stood, 2026-09-28. A caller takes back what its walk raised)
      const r = await orig(ref, face, ...rest)
      try { const p = ref.position.plus(face); const b = bot.blockAt(p); if (b) { require('./foreign').noteOwn(p, b.name); require('./hand').note(bot, p, b.name) } } catch {}
      // (and into the one litter ledger, outside the build: taken down by the tidy task whoever forgets it - litter.js)
      try { const p = ref.position.plus(face); plannerPlaced.push({ x: p.x, y: p.y, z: p.z, at: Date.now() }); if (plannerPlaced.length > 200) plannerPlaced.shift(); require('./litter').note(bot, p) } catch {}
      return r
    }
    return orig(ref, face, ...rest)
  }
}
const plannerPlaced = []
function plannerPlacedSince (t) { return plannerPlaced.filter(q => q.at >= t) }
function jumpGuard () {
  const set = bot.setControlState.bind(bot)
  origSet = set
  bot.setControlState = (k, v) => {
    if (k === 'jump' && v) {
      const h = jumpHurts(Object.assign({}, bot.controlState || {}, { jump: true }))
      // (who pressed it: the caller's frame, for the log)
      if (h) { noteJump(h, (new Error().stack.split(/\r?\n/)[2] || '').trim().replace(/^at /, '').split(' ')[0]); return set('jump', false) }
    }
    // anyone else's sneak - pressed or let go - is theirs from now on: a skill that pressed it over the ledge crouch (a
    // place from the edge) had it let go under it the tick the ledge was no longer wanted (2026-09-27). The guard
    // releases only a press still its own; it presses again next tick if it still wants one.
    if (k === 'sneak') guardSneak = false
    return set(k, v)
  }
}
const FALL_HAZARD_MS = 24 * 3600000 // (a fall's takeoff cell, avoided a day: the next trip comes back the same way - only a cost; audit)
let takeoff = null
// (the last block dug, for a fall's line: two falls of 6-8 blocks left their floor gone with no dig logged, 2026-09-29)
let lastDig = null; let wasGround = true; let fell = null; let lastPath = null; let lastPathStatus = null
let lidTried = { k: null, n: 0 } // (the block last broken off the body - the air row's - and how often it was tried)
let roofDug = null // (the roof block the air reflex last dug - its log line once a block)
let lastServerVel = 0 // (when the server last set our velocity - knockback, a push: the fall line's witness)
// the pathfinder's next step as planned (where to, what it meant to break and place to get there)
function plannedStep () {
  if (!lastPath || !lastPath.length || !bot.entity) return ''
  const n = lastPath[0]
  const b = x => x.map(q => `${q.x},${q.y},${q.z}`).join(' ')
  // (the path's size and status too: a node 12 below was planned twice on the grave run - a stale crater, or a partial
  //  path's last node at the goal; this line tells them apart; audit 2026-09-28)
  return ` next node ${n.x},${n.y},${n.z}${n.toBreak && n.toBreak.length ? ' break ' + b(n.toBreak) : ''}${n.toPlace && n.toPlace.length ? ' place ' + b(n.toPlace) : ''}${n.parkour ? ' parkour' : ''} (path ${lastPath.length} node${lastPath.length > 1 ? 's' : ''}, ${lastPathStatus || '?'})`
}
// WHAT THE BODY STOOD ON OR HUNG FROM, named as it came there: a fall of 11 out of the jungle's edge read the same for a vine's lower end and for a
// block gone from under a body at rest, 2026-12-24 01:16
let stood = null
function noteStood (p) {
  const x = Math.floor(p.x); const y = Math.floor(p.y); const z = Math.floor(p.z); const uy = Math.floor(p.y - 0.05)
  if (stood && stood.x === x && stood.y === y && stood.z === z && stood.uy === uy && !stood.lip) return
  const n = (a, b, c) => { const q = world.at(bot, a, b, c); return q ? q.name : '?' }
  const feet = world.climbableAt(bot, x, y, z) ? n(x, y, z) : null
  // (OVER A LIP the middle is over air and a corner of the body holds it: the block under that corner, looked at again each tick for it changes as the body moves; none
  //  there any more - it went this very tick - the last one stays named; audit)
  if (!feet && !world.isSolid(world.at(bot, x, uy, z))) {
    for (const [dx, dz] of [[0.299, 0], [-0.299, 0], [0, 0.299], [0, -0.299], [0.299, 0.299], [0.299, -0.299], [-0.299, 0.299], [-0.299, -0.299]]) {
      const a = Math.floor(p.x + dx); const c = Math.floor(p.z + dz)
      if ((a !== x || c !== z) && world.isSolid(world.at(bot, a, uy, c))) { stood = { x, y, z, uy, feet: null, under: n(a, uy, c), lip: { x: a, z: c } }; return }
    }
    if (stood && stood.x === x && stood.y === y && stood.z === z && stood.lip) return
  }
  stood = { x, y, z, uy, feet, under: n(x, uy, z) }
}
function stoodSay () {
  if (!stood) return ''
  const y = stood.feet ? stood.y : stood.uy; const was = stood.feet || stood.under; const at = stood.lip || stood; const q = world.at(bot, at.x, y, at.z); const now = q ? q.name : '?'
  return `, ${stood.feet ? 'hung on' : stood.lip ? 'on the lip of' : 'stood on'} ${was}@${at.x},${y},${at.z}${now !== was ? ` - ${now} there now` : ''}`
}
const recentKeys = [] // (the keys held over the last 3 ticks: a press let go on the takeoff tick itself read "-")
function noteTakeoff () {
  if (!bot.entity) return
  { const c0 = bot.controlState || {}; recentKeys.push(Object.keys(c0).filter(k => c0[k])); if (recentKeys.length > 3) recentKeys.shift() }
  // (ON A LADDER IS HELD, NOT FALLING - vanilla resets the fall distance on a climbable, and a fall begins where the climb
  //  ends. Read as "not on the ground", a ladder shaft's way down was a fall of 4-11 blocks: most "falls" of 2026-11-14/15 came
  //  at the slide's 0.16 b/t on ladder cells (the shaft at x,y,z four times), each a fall hazard (+60 a step for a day) on the shaft's own ladder cells. The planner sums
  //  its step costs and refuses a step past 100: the legs down one such shaft went noPath ("noPath on the leg to
  //  x,y,z") while the walk model took it, and the escape held there, 2026-11-15 00:24)
  const g = bot.entity.onGround || world.climbableAt(bot, bot.entity.position.x, bot.entity.position.y, bot.entity.position.z)
  // landed: a fall that hurts keeps its takeoff (the death's own bounce is a takeoff too, and overwrote it)
  if (!wasGround && g && takeoff && takeoff.y - bot.entity.position.y > world.SAFE_DROP) {
    fell = Object.assign({}, takeoff, { fall: Math.round(takeoff.y - bot.entity.position.y) })
    // (a fall that hurts and did not kill left no trace of what walked us off - a 17-block drop the edge guard had just
    //  refused, hp 20 -> 6, 2026-09-28: the takeoff, said on landing)
    const t = fell
    // (a fall that hurt, on the home grounds: the column is a hole there to fill - two falls into one stray shaft by the
    //  orchard in an hour; a player fills it after the first. The director's fillShaft caps it flush; audit 2026-09-28)
    try {
      const lp = bot.entity.position
      const lx = Math.floor(lp.x); const lz = Math.floor(lp.z); const ly = Math.floor(lp.y)
      // (the grounds, or anywhere the daily walks go - within 48 of home at home's level: an 11-deep hole by the orchard,
      //  outside the "grounds" (hut, bank, farm), dropped the bot 8 hp and was never capped, 2026-09-29)
      const hm = require('./memory').get().home
      // (at ANY depth under home's grounds: our own pathfinder's shaft from a deepslate trip opened into a cave pocket at y96
      //  and was never capped - a fall from y45 inside it was "not the grounds"; two days later a zombie knocked the bot down
      //  it, 71 blocks, 2026-10-02; audit)
      const walked = !!hm && Math.hypot(lx - hm.x, lz - hm.z) <= 48
      if (t.fall > world.SAFE_DROP && (walked || require('./gather').onGrounds({ x: lx, y: t.fy, z: lz }))) {
        // (a SHAFT only - walled round: at least two levels between the landing and the floor it left with 3+ of the 4
        //  sides solid (a pit up to 2 wide). Off a ledge into open ground is an edge: a cap there is a dirt stub in the
        //  air over our own base; audit 2026-09-28)
        let walled = 0
        for (let y = ly + 1; y < t.fy; y++) { const n = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => world.isSolid(world.at(bot, lx + dx, y, lz + dz))).length; if (n >= 3) walled++ }
        const mine = (require('./memory').get().mine || {}).entrance
        const nearMine = mine && Math.abs(mine.x - lx) <= 2 && Math.abs(mine.z - lz) <= 2 // (never our own stairwell: the mine's mouth)
        const cellB = world.at(bot, lx, t.fy - 1, lz)
        const guarded = cellB && require('./move').isProtected(cellB, 'fill')
        if (walled >= 2 && !nearMine && !guarded) {
          const cell = { x: lx, y: t.fy - 1, z: lz }
          require('./memory').update(m => { const l = m.shaftsToFill = m.shaftsToFill || []; if (!l.some(q => q.x === cell.x && q.z === cell.z)) { l.push(cell); if (l.length > 8) l.shift() } })
          log('vital', `the hole at ${lx},${t.fy - 1},${lz} is a shaft on the grounds - it will be capped`)
        } else log('vital', `fell ${nearMine ? 'into the mouth of the mine' : guarded ? 'onto protected ground' : 'off an edge, not into a shaft'} at ${lx},${ly},${lz} - nothing to fill`)
      }
    } catch {}
    // (a fall is remembered where it began: the grave run took the same 13-block drop twice in a minute - a stale crater,
    //  a partial path's goal, or real ground, the planner walks round it now; move.js's fall-hazard step cost; audit)
    if (t.fall > world.SAFE_DROP && t.cx != null) require('./memory').update(m => { const l = (m.fallHazards || []).filter(q => Date.now() - q.at < FALL_HAZARD_MS); l.push({ x: t.cx, y: t.fy, z: t.cz, at: Date.now() }); m.fallHazards = l.slice(-200) })
    // (the hp at takeoff: a 4-8 fall costs up to 5 - harmless at 20, the death at 8 or less; that case is flagged, the
    //  landing brake's evidence; audit 2026-09-30)
    if (t.fall > world.SAFE_DROP) log('vital', `${t.hp != null && t.hp <= 8 && t.fall >= 4 ? 'LOW-HP FALL: ' : ''}fell ${t.fall} blocks at hp ${t.hp} from ${t.pos} (floor y${t.fy}, drop there ${t.drop}${t.stood || ''}${t.dug ? ', last dig: ' + t.dug : ''}) v=${t.v} (${t.hs} b/t across${t.near ? ', beside ' + t.near : ''}${t.vel != null && t.vel < 2000 ? ', pushed by the server ' + t.vel + 'ms before' : ''}${t.cut ? ', a jump by ' + t.cut + ' cut just before' : ''}) keys=${t.keys || '-'} ${t.steered ? 'pathfinder steering' : 'no pathfinder'}${t.step}${t.active ? ', reflex ' + t.active : ''}${t.hurt ? ', hurt ' + t.hurt + 'ms before' : ''}`)
  }
  if (g) noteStood(bot.entity.position)
  if (wasGround && !g) {
    const p = bot.entity.position; const v = bot.entity.velocity; const c = bot.controlState || {}
    const fy = Math.floor(p.y + 0.01)
    const near = Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && e.position.distanceTo(p) < 1.5).map(e => e.name || e.type)
    takeoff = { at: Date.now(), hp: Math.round(bot.health), y: p.y, cx: Math.floor(p.x), cz: Math.floor(p.z), hs: Math.hypot(v.x, v.z).toFixed(2), near: near.join('+'), stood: stoodSay(), vel: lastServerVel ? Date.now() - lastServerVel : null, cut: lastJumpCut && Date.now() - lastJumpCut.at < 500 ? lastJumpCut.who : null, step: plannedStep(), pos: `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)}`, fy, drop: world.dropAt(bot, p.x, fy, p.z), v: `${v.x.toFixed(2)},${v.y.toFixed(2)},${v.z.toFixed(2)}`, keys: [...new Set(recentKeys.flat().concat(Object.keys(c).filter(k => c[k])))].join('+'), steered: !!(bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()), active: active && active.kind, hurt: lastHurtAt && Date.now() - lastHurtAt < 2000 ? Date.now() - lastHurtAt : 0, dug: lastDig && Date.now() - lastDig.at < 3000 ? `${lastDig.name} at ${lastDig.pos} ${Date.now() - lastDig.at}ms before` : null }
  }
  wasGround = g
}
// LEDGE CROUCH: on a block with a fall that hurts beside it, crouch - as a player walks a wall top. The planner walked the
// cathedral's 1-wide wall tops at y126 and slid off the lip, 31 blocks (the fourth such fall, gear lost with the
// grave, 2026-09-27); crouched, the body stops at the edge. Slower along the ledges; nothing else is touched.
// ...except on the planner's own way down: the physics refuses a sneaking body every move into a column with nothing
// within a step under it - a planned step down too - so a builder stepping off a wall top onto its scaffold, or a walk
// down a hillside past a cliff, was clipped every tick until the move timed out (2026-09-27). The planner's next node
// below our floor, no further down than SAFE_DROP, is a descent it chose: no crouch while it takes it (the brake in
// edgeGuard still catches an overshoot past it).
// ...and on its way UP: the planner's next node one up, a side step over (one or two cells), solid under it. Crouched, the
// pathfinder's own simulation of the step up fails and it stands still - frozen beside a pit at 40,67,4 and 43,67,4, the
// walk to the mine "stuck x3" again and again, 2026-10-03. ONE test with jumpHurts' climb exemption, so the two cannot drift
function plannedClimb (fy) {
  const n = lastPath && lastPath[0]
  if (!n || !bot.pathfinder || !bot.pathfinder.isMoving || !bot.pathfinder.isMoving()) return false
  const p = bot.entity.position; const nx = Math.floor(n.x); const nz = Math.floor(n.z)
  // (the next cell or the diagonal one - never two over in a line, where the cell between could be the drop; audit)
  const ax = Math.abs(nx - Math.floor(p.x)); const az = Math.abs(nz - Math.floor(p.z))
  return n.y > fy && (ax + az === 1 || (ax === 1 && az === 1)) && world.isSolid(world.at(bot, nx, Math.floor(n.y) - 1, nz))
}
// ...and LEVEL: the planner's next node on our floor's level, a cell over or the diagonal, solid under it, the straight line
// to its centre over no drop that hurts. Crouched, the pathfinder's own simulation of that step stops at the pit's edge and
// it lets go of every key with a good path in hand - "sneak true, keys none, success 19 nodes" beside the pit by the mine,
// a 40s stall a mine walk, 2026-10-03. (The brake's overshoot cut still holds the lip: steered, it judges the hitbox)
function plannedLevel (fy) {
  const n = lastPath && lastPath[0]
  if (!n || !bot.pathfinder || !bot.pathfinder.isMoving || !bot.pathfinder.isMoving()) return false
  const p = bot.entity.position; const nx = Math.floor(n.x); const nz = Math.floor(n.z)
  const ax = Math.abs(nx - Math.floor(p.x)); const az = Math.abs(nz - Math.floor(p.z))
  if (Math.floor(n.y) !== fy || ax > 1 || az > 1 || !world.isSolid(world.at(bot, nx, fy - 1, nz))) return false
  const tx = nx + 0.5; const tz = nz + 0.5; const len = Math.hypot(tx - p.x, tz - p.z); const steps = Math.max(1, Math.ceil(len / 0.1))
  for (let i = 1; i <= steps; i++) { const t = i / steps; if (world.dropAt(bot, p.x + (tx - p.x) * t, fy, p.z + (tz - p.z) * t, world.SAFE_DROP + 1) > world.SAFE_DROP) return false }
  return true
}
function plannedDescent (fy) {
  const n = lastPath && lastPath[0]
  if (!n || !bot.pathfinder || !bot.pathfinder.isMoving || !bot.pathfinder.isMoving()) return false
  const down = fy - Math.floor(n.y)
  return down >= 1 && down <= world.SAFE_DROP
}
let lipActive = false // (the lip row's word to the one sneak owner: crouch while the centre is over the drop)
// A DROP CHOSEN: the escape's controlled step off a ledge (move.controlledDrop) - declared for ONE way: from the column the
// body stands in (`from`, its feet level fy) into the chosen column (`cell`), and on into the one past it (`beyond`, checked
// as a wall or a safe landing by the escape). The edge brake, the ledge crouch and the lip row stand aside only while the body
// is in from or cell AND (the brake) the probe's column is cell or beyond - any other heading or column brakes as ever: a
// knockback toward a deeper drop beside it is the brake's (audit 2026-10-06). Over once the body is below fy (the step is
// taken); the time is a backstop. Returns the release.
let chosenDrop = null
function chooseDrop (cell, { from, beyond = null, ms = 2500 } = {}) {
  const mine = { x: cell.x, z: cell.z, fx: from.x, fz: from.z, fy: from.y, bx: beyond ? beyond.x : null, bz: beyond ? beyond.z : null, until: Date.now() + ms }
  chosenDrop = mine
  return () => { if (chosenDrop === mine) chosenDrop = null }
}
// (is the step off suspended for a body at px,pz - and, for the brake, a probe at tx,tz?)
function dropSuspended (px, pz, tx = null, tz = null) {
  const d = chosenDrop
  if (!d || !bot.entity) return false
  if (Date.now() >= d.until || Math.floor(bot.entity.position.y + 0.01) < d.fy) { chosenDrop = null; return false }
  const bx = Math.floor(px); const bz = Math.floor(pz)
  if (!((bx === d.fx && bz === d.fz) || (bx === d.x && bz === d.z))) return false
  if (tx == null) return true
  const cx = Math.floor(tx); const cz = Math.floor(tz)
  return (cx === d.x && cz === d.z) || (d.bx != null && cx === d.bx && cz === d.bz)
}
function ledgeWanted () {
  if (bot.entity && dropSuspended(bot.entity.position.x, bot.entity.position.z)) return false
  if (lipActive) return true
  const e = bot.entity
  if (!e || bot.vehicle || !e.onGround || world.feetInWater(bot)) return false
  const p = e.position; const fy = Math.floor(p.y + 0.01)
  // (the drop first, the planner's exemptions only beside one: asked every physics tick of every walk; audit)
  let near = false
  for (const [dx, dz] of [[0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8]]) if (world.dropAt(bot, p.x + dx, fy, p.z + dz, world.SAFE_DROP + 1) > world.SAFE_DROP) { near = true; break }
  if (!near || battleUpright(p, e.velocity, fy)) return false
  return !(plannedDescent(fy) || plannedClimb(fy) || plannedLevel(fy))
}
// NO CREEPING THROUGH A FIGHT: on any open walk the crouch held the whole battle at a third of the pace - the archer shot at leisure, and
// the step back from a zombie never got clear of it (a one-wide walk: 4 of 40 won against one skeleton, 40 of 40 in a tunnel as narrow;
// audit). Upright while the ground under where the body slides to in the next ticks is there; the brake cuts the keys at a lip as ever
function battleUpright (p, v, fy) {
  if (!active || !(active.kind === 'flee' || (active.kind === 'fight' && battle && battle.id != null && Date.now() - battle.at <= 400))) return false // (a run crept is no run)
  for (const k of [0, 2, 4]) if (world.dropAt(bot, p.x + v.x * k, fy, p.z + v.z * k, world.SAFE_DROP + 1) > world.SAFE_DROP) return false
  return true
}
// the strafe that keeps a fighter off a lip beside it: away from the one side that falls, to the middle of the column between two (-1 left, 1 right)
function offTheLip (me) {
  const fy = Math.floor(me.y + 0.01); const y = bot.entity.yaw; const rx = Math.cos(y); const rz = -Math.sin(y)
  const falls = k => world.dropAt(bot, me.x + rx * k, fy, me.z + rz * k, world.SAFE_DROP + 1) > world.SAFE_DROP
  const r = falls(0.8); const l = falls(-0.8)
  if (r !== l) return r ? -1 : 1
  if (!r) return 0
  const off = (Math.floor(me.x) + 0.5 - me.x) * rx + (Math.floor(me.z) + 0.5 - me.z) * rz
  return Math.abs(off) > 0.12 ? Math.sign(off) : 0
}
// ONE OWNER OF SNEAK among the guards: the edge brake and the ledge crouch each pressed and let go of it on their own,
// the brake's release undoing the crouch every tick it ran. Both are asked each physics tick and sneak is set once from
// the answer; only a press of ours is ever let go (a skill's own sneak - a place from the edge - stays its own).
let guardSneak = false
// NO CROUCH WHILE WE CLICK - a declared hold. A right-click sent sneaking is a different click (a placing beside, no
// use): act.useOn/pour/fill/place(sneak:false) each let go of sneak themselves, and the ledge crouch pressed it again
// during their look + two ticks - shears on a pumpkin/nest and a composter's layer came to "+0" at any ledge, and a
// chest on a wall top never paired (2026-09-27). The boat's mount the same: seated, sneak is the dismount key, and
// until bot.vehicle is set the guard's on-ground branch pressed it again. The clicker DECLARES the hold (a token,
// counted: nested holds compose); while any is held the guard's want is false. (The brake still cuts the keys; only
// its crouch waits - a click is made standing still.)
let noSneakHolds = 0
function holdNoSneak () {
  noSneakHolds++
  if (bot) setGuardSneak(false)
  let done = false
  return () => { if (!done) { done = true; noSneakHolds-- } }
}
function setGuardSneak (want) {
  if (noSneakHolds > 0) want = false
  const held = !!(bot.controlState && bot.controlState.sneak)
  if (want) { if (!held) { origSet('sneak', true); guardSneak = true } } else if (guardSneak) { guardSneak = false; if (held) origSet('sneak', false) }
}
function edgeGuard () {
  if (!bot.entity || bot.vehicle || bot.health <= 0) { edgeHeld = null; setGuardSneak(false); return }
  const braking = edgeBrake()
  setGuardSneak(braking || ledgeWanted())
}
// the brake: true when it cut the keys this tick (sneak held to stop the momentum at the lip)
function edgeBrake () {
  // (the pathfinder too: every step it plans drops SAFE_DROP at most, so a bigger drop ahead of it is an overshoot - it
  //  walked the bot off the unrailed edge of the Notre-Dame plaza, 21 blocks, 2026-09-24. Cut, and it replans.)
  const steered = bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving()
  const c = bot.controlState || {}
  const p = bot.entity.position
  const v = bot.entity.velocity
  const dir = c.forward ? 1 : c.back ? -1 : 0
  const speed = Math.hypot(v.x, v.z)
  // a jump held when this tick's keys were set by the planner (anything else is caught as it is pressed: jumpGuard)
  if (c.jump && jumpHurts(c)) { origSet('jump', false); noteJump(jumpHurts(c) || {}, steered ? 'pathfinder' : active && active.kind) }
  if (world.feetInWater(bot) || !bot.entity.onGround || (!dir && speed < 0.05)) { release(); return false }
  // where the body is headed: the keys it holds, else the way it is sliding
  let hx, hz
  if (dir) { hx = -Math.sin(bot.entity.yaw) * dir; hz = -Math.cos(bot.entity.yaw) * dir } else { hx = v.x / speed; hz = v.z / speed }
  // far enough ahead to cover this tick's motion and the slide after the keys let go (~3 ticks of it)
  const reach = 0.45 + Math.max(speed, 0.15) * 3
  const y = Math.floor(p.y + 0.01)
  const here = world.dropAt(bot, p.x, y, p.z)
  if (steered) {
    // The pathfinder only overshoots: cut when, a few ticks on at this speed, NO part of the hitbox would still rest on
    // ground and the fall there hurts. A probe along the heading clipped the corner of a stairwell beside a diagonal
    // path and stopped the walk home ten times in a night (the bed 21 blocks off, the bot left in the open); looking a
    // stride ahead past a ledge it stepped down onto cut a sound way down 111 times (2026-09-25).
    // (one tick on: three ticks ahead ran past a one-block ledge the planner was stepping onto to turn - the bot stood
    //  trapped in a pocket of the cathedral wall for ten minutes, 2026-09-25. The sneak brake holds a real overshoot at
    //  the lip; a tick at sprint is ~0.28 of a block)
    const t = 1; const nx = p.x + v.x * t; const nz = p.z + v.z * t
    const hull = (cx, cz) => Math.min(...[[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]].map(([dx, dz]) => world.dropAt(bot, Math.floor(cx + dx), y, Math.floor(cz + dz))))
    // supported now (some corner over ground), and a tick on nothing under the hitbox but a fall that hurts
    const least = hull(nx, nz)
    if (least > world.SAFE_DROP && hull(p.x, p.z) <= world.SAFE_DROP) {
      for (const k of ['forward', 'back', 'sprint', 'jump']) if (c[k]) bot.setControlState(k, false)
      const cell = { x: Math.floor(nx), z: Math.floor(nz), drop: least }
      if (!edgeHeld || edgeHeld.x !== cell.x || edgeHeld.z !== cell.z) { edgeStopCount++; log('reflex', `edge: stopped short of a ${least === Infinity ? 'bottomless' : least + '-block'} drop at ${cell.x},${y},${cell.z} (the pathfinder ran on)`) }
      edgeHeld = cell
      return true
    }
    release()
    return false
  }
  // (the drop run centring the body inside its own supported column - the footing under it: the probe a stride ahead found
  //  the drop past the footing and cut every nudge; audit)
  if (centring && Math.floor(p.x) === centring.x && Math.floor(p.z) === centring.z && here <= world.SAFE_DROP) { release(); return false }
  for (const r of [0.45, reach]) {
    const x = p.x + hx * r; const z = p.z + hz * r
    if (Math.floor(x) === Math.floor(p.x) && Math.floor(z) === Math.floor(p.z)) continue
    const drop = world.dropAt(bot, x, y, z)
    // (a column no deeper than the one we stand over is no new edge - a ledge walked along is not a cliff stepped off)
    if (drop <= world.SAFE_DROP || drop <= here) continue
    // (the escape's chosen step off: that one way only, from its own two columns - dropSuspended)
    if (dropSuspended(p.x, p.z, x, z)) continue
    for (const k of ['forward', 'back', 'sprint', 'jump']) if (c[k]) bot.setControlState(k, false)
    const cell = { x: Math.floor(x), z: Math.floor(z), drop }
    if (!edgeHeld || edgeHeld.x !== cell.x || edgeHeld.z !== cell.z) { edgeStopCount++; log('reflex', `edge: stopped short of a ${drop === Infinity ? 'bottomless' : drop + '-block'} drop at ${cell.x},${y},${cell.z}${active ? ' (' + active.kind + ')' : ''}`) }
    edgeHeld = cell
    return true
  }
  release()
  return false
}
function release () { edgeHeld = null } // (the sneak itself: setGuardSneak)
// (a count of edge stops, for the walker: a leg that ends against a drop is the ground saying "not this way")
let edgeStopCount = 0
function edgeStops () { return edgeStopCount }
function edgeAhead () { return edgeHeld }

function tick () {
  if (!bot || !bot.entity || bot.health <= 0) return
  const now = Date.now()
  trackAir(now) // (always: an async reflex or a disabled loop still spends air)
  // (a reflex action that never ends freezes every row - no flee, no eat, no fight: said once past 3s, with what it was.
  //  At 13:20 the bot stood 12s in one cell under a pillager, "flee" active and no key pressed, and died, 2026-09-28)
  if (busy) { if (!busySince) busySince = now; if (now - busySince > 3000 && !busySaid) { busySaid = true; log('reflex', `busy for ${((now - busySince) / 1000).toFixed(1)}s in ${active ? active.kind : 'no row'} (hp ${Math.round(bot.health)}) - every row waits on it`) } } else { busySince = 0; busySaid = false }
  noteFuses(now) // (always, a busy action's ticks too)
  if (enabled && busy && busyNow) {
    if (buriedIn(bot).length) { if (!busyBuriedAt) busyBuriedAt = now } else busyBuriedAt = 0
    const why = bodyEmergency({ label: busyNow.label, underMs: submergedSince ? now - submergedSince : 0, air: airMs, diving: dive ? diveHolds(now) : false /* (asked, not read: its budget and its reserve are only looked at there - a dive under a busy action never ended) */, buriedMs: busyBuriedAt ? now - busyBuriedAt : 0, lava: world.inLava(bot), bitten: now - lastHurtAt < 400 && busyNow.label === 'dig in' && !!holeAt && digInMs(holeAt) > HOLE_NEARLY && !!lastHurtBy && !shoots(lastHurtBy) && !!lastHurtBy.position && lastHurtBy.position.distanceTo(bot.entity.position) < 4 })
    if (why) { const b = busyNow; busyNow = null; b.cut(why) }
  } else busyBuriedAt = 0
  if (!enabled || busy) return
  pinned = false
  const me = bot.entity.position
  tread()

  // 1. AIR
  const underFor = submergedSince ? now - submergedSince : 0
  const diving = dive ? diveHolds(now) : false
  const broken = !!(dive && dive.broken && submergedSince)
  // (short of air = our own clock under 70% of a breath; bot.oxygenLevel stuck at 5 fired this the instant the
  //  head dipped - a bob while swimming at the surface was an emergency)
  if (!diving && (underFor > 2000 || broken || (submergedSince && airMs < AIR_MS * 0.7) || (active && active.kind === 'air'))) {
    if (!submergedSince && active && active.kind === 'air') {
      if (bot.vehicle) { floatSince = 0; return clearActive() } // (seated: nothing to climb out onto)
      // head is out: finish standing on something - dry land, or a solid floor under shallow water (a clay pier one
      // below the surface, a river's shelf): the head is out and the body can't sink. Only floating is unfinished.
      const under = world.at(bot, me.x, me.y - 0.2, me.z)
      if (bot.entity.onGround && under && world.isSolid(under)) { floatSince = 0; return clearActive() }
      // (OUT, AND IN THE AIR OVER A DRY STAND: let it come down. With the jump held it bounced on the bank, off the ground at tick after tick, up to 33s; audit)
      { const c = { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) }; const w = d => world.isWaterBlock(world.at(bot, c.x, c.y - d, c.z)); if (!w(0) && [0, 1].some(d => !w(d) && world.standable(bot, c.x, c.y - d, c.z))) { for (const k of ['jump', 'forward', 'back']) bot.setControlState(k, false); return } }
      if (!floatSince) floatSince = now
      // open water - no bank within a few strokes to climb onto: the emergency ended when the head came out. Holding
      // the body afloat here for the full 60s froze an ocean crossing (55 blocks in ten minutes, night fell mid-sea,
      // 2026-09-23); the walk that was interrupted swims on (or boats), and tread() keeps the head up meanwhile.
      const shore = findAir(true)
      if (!shore || Math.abs(shore.x - Math.floor(me.x)) + Math.abs(shore.z - Math.floor(me.z)) > 4) {
        bot.setControlState('jump', true); bot.setControlState('forward', false)
        if (now - floatSince > 1000) { floatSince = 0; return clearActive() }
        return
      }
      // floating for 3s without making land: the bank is too high to climb from the water (a pond
      // with 2-high sides drowned the bot at 4 hp) - cut a step into it
      // (NOR FOR EVER: the head is out, and two climbs from this spot changed nothing - the row lets go and the walk has the body, tread() the head. Its own end, after a minute, stood below
      //  the climb and was never come to: the float's clock was set back to before the climb, so the next began at once)
      if (now - active.since > 60000) { floatSince = 0; return clearActive() }
      if (now - floatSince > 3000 && !busy) {
        if (climbMiss && (now - climbMiss.at > 60000 || world.dist3(climbMiss, me) > 1.5)) climbMiss = null
        if (climbMiss && climbMiss.n >= 2) { log('reflex', `no way up out of the water at ${Math.floor(me.x)},${Math.floor(me.y)},${Math.floor(me.z)} in ${climbMiss.n} tries, my head is out - the walk goes on`); floatSince = 0; return clearActive() }
        let out = false
        runBusy('climb out', async g => { out = await climbOut(g) }, 15000, null, stopWalk).then(() => { floatSince = Date.now(); const q = bot.entity.position; climbMiss = out ? null : { x: q.x, y: q.y, z: q.z, n: (climbMiss ? climbMiss.n : 0) + 1, at: Date.now() } })
        return
      }
      steerTo(shore, { jump: true })
      return
    }
    setActive('air', `under ${Math.round(underFor / 100) / 10}s air ${Math.round(airMs / 100) / 10}s`)
    try { bot.pathfinder.setGoal(null) } catch {}
    // A BOAT WITHIN REACH is the nearest air there is: seated, the head is out. Under its hull no stroke gets up either - the server holds the body down, block or no block over it
    // (THE FIRST TRY IS THE SEAT, THE SECOND BREAKS IT where it is my own and over me: a click can be refused, a hull that is gone holds nobody. The jump held for both: let go, the body
    //  sinks two blocks a second out of the click's reach. Then, neither done, the ways below: from under it sideways, pressed down off the hull - a stroke up and aside is refused whole; audit)
    const boats = require('./boat'); const hull = boats.beside(bot)
    if (hull && hullTries < 4 && now - hullTried > 3000) {
      const hit = hullTries % 2 === 1 && boats.isMine(hull) && boats.hullOver(bot, hull) && !require('./move').inForeign(hull.position)
      hullTried = now; hullTries++; log('reflex', `air: a boat ${boats.hullOver(bot, hull) ? 'over' : 'beside'} me - ${hit ? 'breaking it' : 'getting into it'} (air ${Math.round(airMs / 100) / 10}s, hp ${Math.round(bot.health)})`)
      for (const k of ['forward', 'back', 'left', 'right']) bot.setControlState(k, false)
      bot.setControlState('jump', true)
      runBusy(hit ? 'break the hull' : 'into the boat', () => (hit ? boats.breakHull(bot, hull) : boats.mount(bot, hull)).catch(() => false), 2500, null, stopWalk).then(() => { if (bot.vehicle) bot.clearControlStates() })
      return
    }
    if (hull && boats.hullOver(bot, hull)) {
      const dx = me.x - hull.position.x; const dz = me.z - hull.position.z
      const free = [[1, 0], [-1, 0], [0, 1], [0, -1]].sort((a, b) => (b[0] - a[0]) * dx + (b[1] - a[1]) * dz) // (the side the body is nearest to first)
        .map(([x, z]) => ({ x: Math.floor(hull.position.x + x * 2), y: Math.floor(me.y), z: Math.floor(hull.position.z + z * 2) })).find(c => [0, 1].every(d => { const b = world.at(bot, c.x, c.y + d, c.z); return !!b && b.boundingBox === 'empty' && !world.isLavaBlock(b) }))
      if (free) { airHold = { y: hull.position.y - 0.9, at: now }; steerTo(free, { jump: false }); return }
    }
    // SHUT DOWN ON BY A BLOCK (world.lidOn): no stroke gets out from under it - the server refuses each - and the roof looked for below begins two up. It is broken first
    // (twice at most, then the ways below again: one that would not break - refused, a finished cell of ours - was dug at every tick to the last breath; audit)
    const lid = world.lidOn(bot); const lidK = lid ? `${lid.position.x},${lid.position.y},${lid.position.z}` : null
    if (lidK && lidK !== lidTried.k) lidTried = { k: lidK, n: 0 }
    if (lid && lidTried.n < 2 && lid.diggable !== false && !require('./move').inForeign(lid.position)) {
      lidTried.n++
      log('reflex', `air: ${lid.name} at ${lid.position.x},${lid.position.y},${lid.position.z} has closed on me - breaking it (air ${Math.round(airMs / 100) / 10}s)`)
      for (const k of ['jump', 'forward', 'back', 'left', 'right']) bot.setControlState(k, false)
      runBusy('dig to air', () => require('./act').digBlock(bot, lid).catch(() => false), 12000, null, stopDig).then(() => { riseAt = Date.now() })
      return
    }
    // straight up to open air (water then air within 6)? Then only UP: steering toward the nearest air cell - the air
    // over the bank - pressed the bot into the bank under water; it drifted sideways and down and drowned in 30s with
    // open water overhead (2026-09-23). Sideways only when something blocks the way up.
    // (water a swimmer rises through: liquid, kelp, seagrass - not a waterlogged stair or slab, which holds water and
    //  a head all the same: read as "water", a waterlogged roof counted as open sky, 2026-09-27)
    const swimThrough = b => world.isWaterBlock(b) && b.boundingBox === 'empty'
    // (over the WHOLE body, 0.6 wide, not the one column its middle is in: under the edge of an overhanging bank the middle was
    //  out and the shoulder was not - "open", so only up, against the grass; stalled, back toward the bank; "roofed", out again:
    //  thirty seconds of it in a boat's landing, hp 20 to 0, 140 items, 2026-12-23 15:52)
    const openOver = (x, z) => { for (let dy = 2; dy <= 7; dy++) { const b = world.at(bot, x, me.y + dy, z); if (!b || (!swimThrough(b) && !world.isAirish(b))) return false; if (world.isAirish(b)) return true } return false }
    const open = [-0.299, 0.299].every(ox => [-0.299, 0.299].every(oz => openOver(me.x + ox, me.z + oz))) // (a hair inside the box: against a wall its side lies exactly on the next cell)
    // ...unless UP makes no headway: falling water in a one-wide pit (dug for sand under the water line) pushes a
    // swimmer down, and jumping in place drowned the bot a step from dry sand (2026-09-23). After 1.5s without
    // rising, climb out sideways to land.
    if (riseY == null || me.y > riseY + 0.25) { riseY = me.y; riseAt = now }
    const stalled = now - riseAt > 1500
    const land = open && stalled ? findAir(true) : null
    // ...and with no land in reach, an entity over the column (our own boat: a paused bot floating under it drowned
    // jumping into its hull, 2026-09-23) is swum round: open air a couple of strokes to the side
    const aside = open && stalled && !land ? findAir(false, { aside: true }) : null
    // ROOFED OVER: no way up and no rising - dig the roof. Steering at the nearest air cell (past solid rock) and jumping
    // held the body in one cell for twenty seconds: the pathfinder stepped it down into a water pocket under a stone
    // roof 170 blocks from home, and it drowned with 390 items (2026-09-28). A player breaks the block over their head.
    const reach = !open ? findAirReachable() : null
    if (!open && stalled && !busy && !reach) {
      // WHICH WAY: up, or sideways toward the nearest air (behind the rock) - the fewer solid cells between. A 3-thick
      // ceiling under a lake against one block of stone into an air-filled cave is a breath lived or not (audit)
      const solidsUp = () => { let n = 0; for (let dy = 2; dy <= 6; dy++) { const b = world.at(bot, me.x, me.y + dy, me.z); if (!b) return 99; if (world.isAirish(b)) return n; if (!swimThrough(b)) n++ } return 99 }
      const side = (() => {
        const t = findAir(false); if (!t) return null
        const dx = t.x - Math.floor(me.x); const dz = t.z - Math.floor(me.z)
        if (Math.abs(t.y - Math.floor(me.y)) > 1) return null
        const sx = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0; const sz = sx ? 0 : Math.sign(dz)
        // (a way through is two cells high - head and feet; a step counts as solid while either is, and the head's goes first)
        let n = 0; let first = null
        for (let i = 1; i <= 5; i++) {
          const x = Math.floor(me.x) + sx * i; const z = Math.floor(me.z) + sz * i
          const hb = world.at(bot, x, Math.floor(me.y) + 1, z); const fb = world.at(bot, x, Math.floor(me.y), z)
          if (!hb || !fb) return null
          const open2 = [hb, fb].every(c => world.isAirish(c) || swimThrough(c))
          if (open2 && world.isAirish(hb)) return first ? { n, first } : null
          if (!open2) { n++; if (!first) first = !(world.isAirish(hb) || swimThrough(hb)) ? hb : fb }
        }
        return null
      })()
      const up = solidsUp()
      let roof = null
      const sideways = !!(side && side.n < up)
      if (sideways) roof = side.first
      else for (let dy = 2; dy <= 4; dy++) { const b = world.at(bot, me.x, me.y + dy, me.z); if (!b) break; if (swimThrough(b) || world.isAirish(b)) continue; roof = b; break }
      // (no roof of someone else's place: the dig is refused, and chosen again every tick it kept the swim branches below
      //  from ever running - the way up is swum, not dug; foreign.js, audit)
      if (roof && require('./move').inForeign(roof.position)) roof = null
      // (never a roof whose dig kills: a falling block drops the column above into the head cell through the water, and a
      //  roof holding back lava pours it in - act.dig's own lava rule; audit 2026-09-28)
      const FALLS = /(^|_)(gravel|sand|concrete_powder)$|^suspicious_/
      // (a side dig: the block resting on the dug cell falls into the opening too - our head cell, head dug first)
      const falls = roof && (FALLS.test(roof.name) || (sideways && FALLS.test((world.at(bot, roof.position.x, roof.position.y + 1, roof.position.z) || {}).name || '')))
      const lava = roof && world.holdsBackLava(bot, roof.position)
      if (roof && (falls || lava) && (!roofDug || roofDug.x !== roof.position.x || roofDug.y !== roof.position.y || roofDug.z !== roof.position.z)) { roofDug = roof.position; log('reflex', `air: roofed over by ${roof.name} but ${falls ? 'it would fall in on me' : 'lava beyond'} - not digging`) }
      if (roof && !falls && !lava && roof.diggable !== false && !/^(bedrock|obsidian|crying_obsidian|reinforced_deepslate)$/.test(roof.name)) {
        if (!roofDug || roofDug.x !== roof.position.x || roofDug.y !== roof.position.y || roofDug.z !== roof.position.z) log('reflex', sideways ? `air: walled in - digging SIDEWAYS through ${roof.name} at ${roof.position.x},${roof.position.y},${roof.position.z} toward air (${side.n} solid vs ${up === 99 ? 'no way' : up} up; air ${Math.round(airMs / 100) / 10}s)` : `air: roofed over - digging UP through ${roof.name} at ${roof.position.x},${roof.position.y},${roof.position.z} (${up === 99 ? '?' : up} solid to air; air ${Math.round(airMs / 100) / 10}s)`)
        roofDug = roof.position
        // (standing, not floating: a dig off the ground under water is 25x slow - a stone roof from a float outlasts a
        //  breath; let go of jump and the body settles on the pocket's floor, 5x)
        for (const k of ['jump', 'forward', 'back', 'left', 'right']) bot.setControlState(k, false)
        runBusy('dig to air', () => require('./act').digBlock(bot, roof).catch(() => false), 12000, null, stopDig).then(() => { riseAt = Date.now() })
        return
      }
    }
    if (aside) {
      steerTo(aside, { jump: true })
    } else if (open && !land) {
      bot.setControlState('jump', true)
      for (const k of ['forward', 'back', 'left', 'right', 'sneak']) bot.setControlState(k, false)
    } else if (land) {
      steerTo(land, { jump: true })
    } else {
      // (roofed over: swim to air that can be reached, never at air behind rock)
      const t = reach || (open ? findAir() : null)
      // (to the middle of that cell: 0.4 off it, where a steer lets go of forward, a shoulder is still under the next one's roof)
      const v = (t && t.via) || t
      airHold = t && t.hold != null ? { y: t.hold, at: now } : null
      if (v) { steerTo(v, { jump: !airHold }); if (!pinned && Math.hypot(v.x + 0.5 - me.x, v.z + 0.5 - me.z) > 0.15) bot.setControlState('forward', true) } else { bot.setControlState('jump', true); bot.setControlState('back', true) }
    }
    return
  }

  // 2. LAVA / FIRE
  // (on till no lava is beside it, while there is somewhere to go: let go the moment the shoulder was out, it stood and ate, and the lava ran over it)
  const inIt = world.inLava(bot); if (inIt) lastLavaAt = now
  if (!inIt && !(active && active.kind === 'lava')) lavaStep = null
  else if (!lavaStep || Math.hypot(me.x - lavaStep.x, me.z - lavaStep.z) > 0.3) lavaStep = { x: me.x, z: me.z, at: now, to: null }
  const out = !inIt && active && active.kind === 'lava' && now - lavaStep.at < 2000 && world.lavaNear(bot, { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) }, 1) ? offLava(me) : null
  if (inIt || (out && !out.stay)) {
    setActive('lava')
    try { bot.pathfinder.setGoal(null) } catch {}
    const step = out || offLava(me)
    lavaStep.to = step; if (step) { lavaTick(); return }
    let best = null; let bd = Infinity
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -1; dy <= 2; dy++) {
      const x = Math.floor(me.x) + dx; const y = Math.floor(me.y) + dy; const z = Math.floor(me.z) + dz
      if (!world.standable(bot, x, y, z) || world.lavaNear(bot, { x, y, z }, 0)) continue
      const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy)
      if (d < bd) { bd = d; best = { x, y, z } }
    }
    if (best) steerTo(best, { jump: true, sprint: true }); else { bot.setControlState('jump', true); bot.setControlState('back', true) }
    return
  } else if (active && active.kind === 'lava') return clearActive()

  // 2a. BURIED: a full block in the head's cell - 1 hp every half second, no armour helps. Gravel came down on the bot digging its
  //  way up from the mine, the walk found "no path" from inside it, and no row knew: 20 to 0 in ten seconds, 2026-12-23 01:26.
  //  The block in the head is dug (what falls after it is the next tick's); one that may not be dug: a step out of it
  {
    const inHead = buriedIn(bot)
    if (!inHead.length) { buriedSince = 0; if (active && active.kind === 'buried') return clearActive() } else {
      if (!buriedSince) buriedSince = now
      if (now - buriedSince >= 200) { // (seen on two ticks: a block the server takes back at once is no burial)
        if (!active || active.kind !== 'buried') { setActive('buried', `head in ${inHead[0].name}`); buriedNoDig = new Map(); log('reflex', `buried: my head is in ${inHead[0].name} at ${inHead[0].position.x},${inHead[0].position.y},${inHead[0].position.z} (hp ${Math.round(bot.health)}) - digging it out`) }
        try { bot.pathfinder.setGoal(null) } catch {}
        const pk = b => `${b.position.x},${b.position.y},${b.position.z}`
        // (gravel dug and gravel fallen in after it read the same - digBlock's "still there": a column's worth of tries for what
        //  falls, one for a block that stays)
        const spent = q => (buriedNoDig.get(pk(q)) || 0) >= (world.FALLING_RE.test(q.name) ? 24 : 1); const missed = q => buriedNoDig.set(pk(q), (buriedNoDig.get(pk(q)) || 0) + 1)
        const b = inHead.find(q => q.diggable !== false && !spent(q) && !require('./move').inForeign(q.position) && !world.holdsBackLava(bot, q.position))
        if (b) {
          for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(k, false)
          stopDig() // (the walk's own dig, still running, would make this one fail)
          runBusy('dig out', () => require('./act').digBlock(bot, b).then(ok => { if (!ok) missed(b) }), 8000, null, stopDig)
          return
        }
        const fx = Math.floor(me.x); const fy = Math.floor(me.y + 0.01); const fz = Math.floor(me.z)
        const out = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: fx + dx, y: fy, z: fz + dz })).find(q => safeStand(q.x, q.y, q.z))
        if (out) steerTo(out, { jump: false }); else buriedNoDig = new Map() // (nothing to step to: the digs are tried again)
        return
      }
    }
  }

  // 2b. POWDER SNOW: no collision box - a grove's snow patch the bot sinks into, freezing (a slowdown, then 1 hp every 2s)
  //  and hard to jump out of. The planner avoids it, the walk can still slip in (a drop, a shove). Out: the powder at
  //  feet and head is broken - it breaks at once by hand and drops nothing - and the body settles on the ground under it
  //  and walks on (2026-09-28, before the first expedition into a grove)
  {
    // (every column the 0.6-wide hitbox overlaps - a body straddling into the next cell freezes too; audit 2026-09-28)
    const cells = []; const seen = new Set()
    for (const [ox, oz] of [[-0.3, -0.3], [0.3, -0.3], [-0.3, 0.3], [0.3, 0.3]]) {
      for (const dy of [0, 1]) {
        const x = Math.floor(me.x + ox); const y = Math.floor(me.y + dy); const z = Math.floor(me.z + oz); const k = `${x},${y},${z}`
        if (seen.has(k)) continue; seen.add(k)
        const b = world.at(bot, x, y, z); if (b && b.name === 'powder_snow') cells.push(b)
      }
    }
    if (cells.length) {
      if (!active || active.kind !== 'powder') { setActive('powder', 'breaking out of powder snow'); log('reflex', `in powder snow at ${Math.floor(me.x)},${Math.floor(me.y)},${Math.floor(me.z)} (hp ${Math.round(bot.health)}) - breaking out`) }
      try { bot.pathfinder.setGoal(null) } catch {}
      runBusy('powder snow', async g => { for (const b of cells.sort((p, q) => q.position.y - p.position.y)) { if (busyAborted(g)) break; await require('./act').digBlock(bot, b).catch(() => false) } }, 8000, null, stopDig)
      return
    } else if (active && active.kind === 'powder') return clearActive()
  }

  // 2b'. ON THE LIP: on the ground with the centre over a drop that kills - held up by a corner of the hitbox only. The
  //  edge brake stops the walk AT the lip, not back from it: a creeper chase braked eight times on a 23-block cliff's edge,
  //  the flee ended, a drift of 0.03 a tick took the corner away and the bot fell to its death with 60 items (2026-09-28).
  //  Back onto ground under the middle - before any fight or flee (a creeper may miss; that fall does not)
  {
    const fx = Math.floor(me.x); const fy = Math.floor(me.y - 0.01) + 1; const fz = Math.floor(me.z)
    const dropChosen = (!!takingDrop && Date.now() < takingDrop.until && takingDrop.x === fx && takingDrop.z === fz && fy === takingDrop.y + 1) || dropSuspended(me.x, me.z) // (the feet over the dug floor - never after the landing; or the escape's chosen step off; audit)
    if (bot.entity.onGround && !world.feetInWater(bot) && !bot.vehicle && !dropChosen && world.dropAt(bot, me.x, fy, me.z) > world.SAFE_DROP) {
      let best = null; let bd = Infinity
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const x = fx + dx; const z = fz + dz
        if (!safeStand(x, fy, z)) continue
        const d = Math.hypot(x + 0.5 - me.x, z + 0.5 - me.z)
        if (d < bd) { bd = d; best = { x, y: fy, z } }
      }
      if (!active || active.kind !== 'lip') { setActive('lip', 'centre over a drop'); log('reflex', `on the lip at ${fx},${fy},${fz} over a ${world.dropAt(bot, me.x, fy, me.z)}-block drop - ${best ? 'back onto ' + best.x + ',' + best.y + ',' + best.z : 'nothing firm within 2, crouched still'}`) }
      try { bot.pathfinder.setGoal(null) } catch {}
      // (the crouch is the edge guard's - one owner of sneak: lipActive feeds its ledgeWanted; this row only steers)
      lipActive = true
      if (best) steerTo(best, { jump: false }); else for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(k, false)
      return
    } else { lipActive = false; if (active && active.kind === 'lip') return clearActive() }
  }

  // 2c. A DOOMED FLOOR: natural leaves at distance 7 - no log left within reach, they decay. Stood on the crown of a tree
  //  it had just felled, the leaf under the bot rotted away and it fell 7 blocks (2026-09-28). Off onto ground that holds.
  {
    const fx = Math.floor(me.x); const fy = Math.floor(me.y - 0.01); const fz = Math.floor(me.z)
    const floor = bot.entity.onGround ? world.at(bot, fx, fy, fz) : null
    const doomed = b => { if (!b || !/_leaves$/.test(b.name)) return false; let pr = {}; try { pr = b.getProperties() || {} } catch {} return (pr.persistent === false || pr.persistent === 'false') && Number(pr.distance) >= 7 }
    // (our own footing put in the crown - leafWayOff - is no way down either: a block over the same drop, and the
    //  pathfinder has no move down it; stood on it, the row goes on until the drop is taken - audit 2026-09-28)
    const isFooting = (x, y, z) => !!leafFooting && leafFooting.x === x && leafFooting.y === y && leafFooting.z === z
    if (leafFooting && !isFooting(fx, fy, fz) && !world.isSolid(world.at(bot, leafFooting.x, leafFooting.y, leafFooting.z))) leafFooting = null
    const ours = !!floor && isFooting(fx, fy, fz)
    if ((ours || doomed(floor)) && require('./act').fallBelow(bot, { x: fx, y: fy, z: fz }) > world.SAFE_DROP) {
      let best = null; let bd = Infinity
      const dropCol = new Map(); const colDrop = (cx, cz) => { const k = cx + ',' + cz; if (!dropCol.has(k)) dropCol.set(k, world.dropAt(bot, cx + 0.5, fy + 1, cz + 0.5)); return dropCol.get(k) }
      const crossesDrop = (x, z) => { const n = Math.ceil(Math.hypot(x + 0.5 - me.x, z + 0.5 - me.z) / 0.1); for (let i = 1; i < n; i++) { const t = i / n; const cx = Math.floor(me.x + (x + 0.5 - me.x) * t); const cz = Math.floor(me.z + (z + 0.5 - me.z) * t); if (cx === fx && cz === fz) continue; if (colDrop(cx, cz) > world.SAFE_DROP) return true } return false }
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
        const x = fx + dx; const y = fy + 1 + dy; const z = fz + dz
        if (!safeStand(x, y, z) || doomed(world.at(bot, x, y - 1, z)) || (ours && isFooting(x, y - 1, z))) continue
        // (a floor of LEAVES only when no other is within reach: a felled crown's leaves not yet at distance 7 rot a few
        //  seconds later - stepped from leaf to leaf, the bot fell 18 blocks off a mega spruce's crown, 2026-10-07 04:22)
        const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy) + (/_leaves$/.test((world.at(bot, x, y - 1, z) || {}).name || '') ? 10 : 0)
        if (d >= bd) continue
        // (and only one the straight steer reaches without crossing a drop: the edge brake stops that steer at the lip, the
        //  row steers again - 27 times in 26s on a felled crown beside a 5-block drop, 2026-10-03. Sampled every 0.1 - a
        //  diagonal clips a drop's corner in less than 0.4 - and each column's drop read once a tick; audit)
        if (crossesDrop(x, z)) continue
        bd = d; best = { x, y, z }
      }
      const way = best ? null : leafWayOff(floor, fx, fy, fz, ours)
      const why = best ? `stepping off to ${best.x},${best.y},${best.z}` : way ? way.why : 'stranded: nowhere firm within 3, no drop I would take, no block to stand on'
      // (said when it changes - onto the footing, the hp come back for the drop - not each time a fight row takes over)
      if (why !== leafWhy) log('reflex', `standing on ${ours ? 'my footing in the crown' : 'decaying leaves'} at ${fx},${fy},${fz} over a ${require('./act').fallBelow(bot, { x: fx, y: fy, z: fz })}-block drop - ${why}`)
      leafWhy = why
      try { bot.pathfinder.setGoal(null) } catch {}
      for (const k of ['forward', 'back', 'left', 'right', 'jump']) bot.setControlState(k, false)
      if (best || (way && way.run)) {
        if (!active || active.kind !== 'floor') setActive('floor', 'off a decaying leaf')
        if (best) steerTo(best, { jump: best.y > fy + 1 }); else runBusy('off the leaves', () => way.run().catch(() => false), 6000, null, stopDig)
        return
      }
      // A HOLD - waiting on the hp, or stranded - is no reason to starve or be shot: the tick goes on PINNED. Eating
      // (the regen the drop waits on) and fighting run, but nothing moves the body - steerTo and the fight's follow
      // stand still, and no flee: a flee off a crown footing is the fall (audit 2026-09-28)
      pinned = true
      if (!active) setActive('floor', 'held on a crown')
    } else { leafWhy = null; if (active && active.kind === 'floor') return clearActive() }
  }

  // 2d. A FLOOR THAT BURNS: a lit campfire (the castle's own, lit as placed), magma, fire - in the feet's cell (a campfire is
  //  a slab-high block: stood on, the feet are in its cell) or the one under it. The walk never plans a step onto one and a
  //  stand never counts it as a floor, but the body got onto a castle campfire all the same and stood there burning for 15s,
  //  hp 19 to 0, while the planner worked a partial path - dead with 302 items, 2026-09-30. Off it to the nearest firm
  //  cell at once, whatever put it there
  {
    const fx = Math.floor(me.x); const fy = Math.floor(me.y + 0.01); const fz = Math.floor(me.z)
    const hot = hotBlock
    const here = world.at(bot, fx, fy, fz); const under = world.at(bot, fx, fy - 1, fz)
    // (what the body RESTS on: burnsAt - the fire under a shut trapdoor burns nothing)
    const burning = burnsAt(fx, fy, fz, me.y)
    if (!bot.vehicle && burning && (burning === here || bot.entity.onGround)) {
      // (THE SAME FIRE, STILL: each bounce off it cleared the row and the next landing began it again - the clock runs across
      //  the bounces; past 1.5s on it the step has failed, whatever the cell said)
      const fk = fx + ',' + fz; const hb0 = burning
      if (!hotStuck || hotStuck.k !== fk || now - hotStuck.last > 1500) hotStuck = { k: fk, since: now, last: now }
      hotStuck.last = now
      const stuckOn = now - hotStuck.since > 1500
      // (a cell the body can ENTER from the fire's top: its column clear of full blocks from the body's own height (the fire's
      //  top) to the head's - and a cell two off only through an open one between. The cell picked was two west past a plank
      //  at head height: steered into it 26s, a step never taken, hp 19 -> 0 on the castle's campfire row, 2026-10-07 08:00)
      const openCol = (x, z, y0) => { for (let yy = y0; yy <= fy + 2; yy++) { const c = world.at(bot, x, yy, z); if (c && c.boundingBox === 'block') return false } return true }
      let best = null; let bd = Infinity
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, 1, -1]) {
        if ((!dx && !dz) || stuckOn) continue
        const x = fx + dx; const y = fy + dy; const z = fz + dz
        if ((Math.abs(dx) === 2 || Math.abs(dz) === 2) && !openCol(fx + Math.sign(dx), fz + Math.sign(dz), fy)) continue // (two off: through the one between)
        if (!safeStand(x, y, z)) continue
        // (the way there at the body's OWN height too: stood on a campfire's top (y+0.44) the body passes at that level - a
        //  cell a step down with a wall at the body's height was picked, steered into for 14s, and the bot burned on the
        //  castle's second campfire, 2026-09-30)
        { let blocked = false; for (let yy = Math.min(y, fy); yy <= fy + 2 && !blocked; yy++) { const c = world.at(bot, x, yy, z); if (c && c.boundingBox === 'block' && !(yy < y)) blocked = true } if (blocked) continue }
        if (Math.abs(dx) + Math.abs(dz) > 1) { const a = world.at(bot, fx + dx, fy + 1, fz); const b2 = world.at(bot, fx, fy + 1, fz + dz); if ((a && a.boundingBox === 'block') || (b2 && b2.boundingBox === 'block')) continue } // (a diagonal needs its corners open at the head)
        const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy)
        if (d < bd) { bd = d; best = { x, y, z } }
      }
      // (nothing firm within 2 at a safe drop - the way off in order of the damage it costs: a fall out to 3 with a drop of 3
      //  at most (none); the fire itself broken - the body settles onto its floor, the builder puts it back (none); a longer
      //  drop, 4-6, only when the fall damage (drop - 3) leaves 3 hp. Stood on the castle's campfire high on its walls with
      //  drops all round, a blind jump landed back on it for 26s and the bot burned to death, 2026-09-30; audit)
      const fallTo = maxDrop => {
        let f = null; let fd = Infinity
        for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
          if (!dx && !dz) continue
          const x = fx + dx; const z = fz + dz
          const c = world.at(bot, x, fy, z); const c2 = world.at(bot, x, fy + 1, z)
          if (!c || !c2 || !world.isAirish(c) || !world.isAirish(c2)) continue
          const drop = world.dropAt(bot, x + 0.5, fy, z + 0.5)
          const land = world.at(bot, x, fy - drop, z)
          if (drop > maxDrop || !land || hot(land) || world.isLavaBlock(land)) continue
          const d = Math.abs(dx) + Math.abs(dz) + drop
          if (d < fd) { fd = d; f = { x, y: fy, z, drop } }
        }
        return f
      }
      const hb = hb0
      // (A CAMPFIRE PUT OUT: a shovel's click on it - a player's way, the fire stays a block of the build and the body stands on
      //  it unburnt. Ahead of any drop or break when no step off is enterable)
      const shovel = !best && /campfire$/.test(hb.name) ? inv.items(bot).find(i => /_shovel$/.test(i.name)) : null
      const dk = `${hb.position.x},${hb.position.y},${hb.position.z}`
      if (shovel && !require('./move').inForeign(hb.position) && !(douseTried.get(dk) > Date.now())) {
        if (!douseTried.has(dk + ':at') || Date.now() - douseTried.get(dk + ':at') > 60000) douseTried.set(dk + ':at', Date.now()) // (a douse a minute ago is a new one)
        // (a douse that has not put it out in 4s gives the break and the drop their turn for 10s; audit)
        if (Date.now() - douseTried.get(dk + ':at') > 4000) { douseTried.set(dk, Date.now() + 10000); douseTried.delete(dk + ':at') }
        if (!active || active.kind !== 'hot') { setActive('hot', 'off a burning floor'); log('reflex', `standing on a lit ${hb.name} at ${hb.position.x},${hb.position.y},${hb.position.z}${stuckOn ? ' 1.5s, no step off taken' : ', no cell to step off to'} - putting it out with the ${shovel.name}`) }
        try { bot.pathfinder.setGoal(null) } catch {}
        for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
        if (!busy) runBusy('put the fire out', async () => { if (!bot.heldItem || bot.heldItem.name !== shovel.name) await bot.equip(shovel, 'hand'); await bot.activateBlock(world.at(bot, hb.position.x, hb.position.y, hb.position.z)) }, 2500)
        return
      }
      const shortFall = best ? null : fallTo(world.SAFE_DROP)
      // (never their campfire: refused, it was chosen again every tick and the jump-off below never ran - foreign.js, audit)
      const breakIt = !best && !shortFall && !!hb && hb.hardness != null && hb.hardness >= 0 && !require('./move').inForeign(hb.position)
      const longFall = !best && !shortFall && !breakIt ? fallTo(Math.min(6, Math.floor(bot.health) - 3 + world.SAFE_DROP)) : null
      const how = best ? 'off to ' + best.x + ',' + best.y + ',' + best.z : shortFall ? 'nothing firm within 2: a short drop off to ' + shortFall.x + ',' + shortFall.z : breakIt ? 'nothing firm within 2: breaking the ' + hb.name : longFall ? 'nothing firm within 2: a ' + longFall.drop + '-block drop off to ' + longFall.x + ',' + longFall.z : 'nowhere to go: jumping'
      // (and what put us there - the mover: the row before, the planner's goal and step, the body's speed, a hit just taken;
      //  a campfire touch with no placement and no planned step onto it went unexplained, 2026-09-30; audit)
      if (!active || active.kind !== 'hot') {
        let mover = ''
        try { const v = bot.entity.velocity; const st = plannedStep(); mover = ` [was: ${active ? active.kind : 'no reflex'}, planner ${bot.pathfinder && bot.pathfinder.goal ? 'goal set' : 'no goal'}${bot.pathfinder && bot.pathfinder.isMoving && bot.pathfinder.isMoving() ? ' moving' : ''}, step ${st ? JSON.stringify(st).slice(0, 80) : 'none'}, v ${v.x.toFixed(2)},${v.y.toFixed(2)},${v.z.toFixed(2)}${lastHurtAt && Date.now() - lastHurtAt < 1000 ? ', hit ' + (Date.now() - lastHurtAt) + 'ms before' : ''}]` } catch {}
        setActive('hot', 'off a burning floor'); log('reflex', `standing on ${hb.name} at ${fx},${fy},${fz} - ${how}${mover}`)
      }
      try { bot.pathfinder.setGoal(null) } catch {}
      // (always a jump: off the campfire's lip, out of its box - steered flat, the body stood pinned on it)
      const to = best || shortFall || longFall
      if (to) steerTo(to, { jump: true })
      else if (breakIt) { if (!busy) runBusy('break the fire', () => require('./act').digBlock(bot, hb, { own: true }).catch(() => false), 4000, null, stopDig) }
      else { bot.setControlState('jump', true); bot.setControlState('forward', true) }
      return
    } else if (active && active.kind === 'hot') {
      // (in the air over the fire - a bounce - the row holds: cleared, the eat row bit a loaf mid-bounce and the clock restarted)
      if (!bot.entity.onGround && (burnsAt(fx, fy, fz) || burnsAt(fx, fy - 1, fz))) return
      return clearActive()
    }
  }

  // 2d. ALIGHT, and off what lit it: to water (waterWay), unless something is at us - that is the fight's
  {
    const lit = world.onFire(bot) && !bot.vehicle && !world.feetInWater(bot)
    if (!lit) fire = null
    else if (!fire) fire = { since: inIt ? now : now - lastLavaAt < BURN_S * 1000 ? lastLavaAt : now - 7000 /* (lit by a fire, not lava: 8 s of it) */, water: null, asked: null, looking: false, at: now, x: me.x, z: me.z }
    if (fire && inIt) fire.since = now
    if (fire && (!active || active.kind === 'fire') && !busy && !hostiles(16).some(h => canSee(h.e))) {
      const left = BURN_S - (now - fire.since) / 1000
      if (!fire.water && !fire.looking && left > WATER_PAYS && (!fire.asked || Math.hypot(me.x - fire.asked.x, me.z - fire.asked.z) > 8)) { // (again only from somewhere else: no water comes to a body that stands)
        const f = fire; f.looking = true; f.asked = { x: me.x, z: me.z }
        waterWay(me, Math.floor((left - WATER_PAYS) * RUN_SPEED), () => fire === f && !!bot.entity).then(w => { f.water = w; f.at = Date.now() }, e => log('reflex', 'water look error: ' + e.message)).finally(() => { f.looking = false })
      }
      if (Math.hypot(me.x - fire.x, me.z - fire.z) > 0.5) { fire.x = me.x; fire.z = me.z; fire.at = now }
      if (fire.water && now - fire.at > 2000) { fire.water = null; fire.since = 0 } // (no way made: burnt out where it stands, the body handed back)
      if (fire.looking) { setActive('fire', 'alight - looking for water'); return } // (a tenth of a second: no bite begun, no step of the task's)
      if (fire.water) {
        const w = fire.water
        setActive('fire', `alight - into the water at ${w.x},${w.y},${w.z}`)
        const g = bot.pathfinder.goal
        if (Math.hypot(w.x + 0.5 - me.x, w.z + 0.5 - me.z) < 1.6) { if (g) { try { bot.pathfinder.setGoal(null) } catch {} } steerTo(w, { jump: false, sprint: true }); if (!pinned) bot.setControlState('forward', true) /* (to the end: steerTo lets go 0.4 short of the middle, and the body stood on the rim, burning; audit) */ } else if (!(g instanceof goals.GoalBlock && g.x === w.x && g.y === w.y && g.z === w.z)) {
          bot.pathfinder.setMovements(require('./move').movementsFor(bot, { dig: false, place: false })); bot.pathfinder.setGoal(new goals.GoalBlock(w.x, w.y, w.z), true)
        }
        return
      }
    }
    if (active && active.kind === 'fire') return clearActive()
  }

  let hs = hostiles(24)
  const sealed = hs.length > 0 && sealedIn(hs)
  if (sealed && !wasSealed && now - sealedSaidAt > 60000) { sealedSaidAt = now; log('reflex', `sealed in - the ${hs.length} about outside are let be (hp ${Math.round(bot.health)} food ${bot.food})`) }
  wasSealed = sealed; if (sealed) hs = []
  const hp = bot.health
  const armed = !!inv.bestWeapon(bot)
  const armor = inv.armorPieces(bot)

  if (battleRow(hs, me, now)) return
  if (outOfThrow(hs, me, now)) return
  if (active && active.kind === 'fight') for (const k of ['left', 'right']) bot.setControlState(k, false)

  // 3. CREEPER - run straight away, steering by hand. A creeper tracks a player out to 16 blocks,
  // so the run lasts until it is past that; the pathfinder's invert-goal replans too slowly (two
  // deaths: flee "done" at 11b, the creeper closed again, boom). Behind walls it is not a threat.
  // (only one we can see, or one right beside us: a creeper beyond rock can't reach us, and fleeing it every 2s
  //  froze a whole night of mining)
  // a creeper lights its fuse within 3 blocks and gives up beyond 7: keep out of that ring, no further - running
  // until 16 let one creeper drag the bot 60 blocks across the map, a flee every few seconds
  // (THE LIT ONE WITH THE LEAST FUSE LEFT FIRST, then the nearest: the nearest alone turned the shield from the one about to
  //  blow to an unlit one walking up behind it; audit)
  const lit = hs.filter(h => h.e.name === 'creeper' && h.d < 6 && (canSee(h.e) || h.d < 3) && creeperFusing(h.e) === true).sort((a, b) => fuseLeft(a.e.id) - fuseLeft(b.e.id))[0]
  for (const id of behind.keys()) if (!hs.some(h => h.e.id === id && h.d < 5)) behind.delete(id)
  for (const h of hs) {
    if (h.e.name !== 'creeper' || h.d >= 5) continue
    const b0 = behind.get(h.e.id); const b = creeperBehind(b0, { seen: canSee(h.e), fusing: creeperFusing(h.e), d: h.d, now })
    if (b) behind.set(h.e.id, b); else behind.delete(h.e.id)
    if (b && b.be && !b0.be && active && active.kind === 'creeper') log('reflex', `creeper ${h.d.toFixed(1)}b behind a wall and no closer in 3s - letting it be until it is seen or lit`)
  }
  const letBe = e => { const b = behind.get(e.id); return !!b && b.be }
  const creeper = lit || hs.find(h => h.e.name === 'creeper' && h.d < 5 && (canSee(h.e) || h.d < 3) && !letBe(h.e) && !creeperLetBe(h, me, now))
  // (still running only from a creeper that threatens NOW - seen, or within its blast reach: one behind rock round a bend
  //  held the body 16s, every other row locked out, while a zombie beside the bot took it down, 2026-09-29; audit)
  // (THE SAME TEST AS THE ROW'S START, or its fuse burning: a creeper lights only with a line to us. Rows ran to
  //  the 30s end on 2026-11-15 and 12-22, no strike and no hurt: read as one unseen at 3 to 4.5b, under a floor or behind a
  //  wall - the sight was not logged then, it is now)
  const stillRunning = !sealed && active && active.kind === 'creeper' && fleeTarget && fleeTarget.isValid && fleeTarget.position.distanceTo(me) < 9 && now - active.since < 30000 && !letBe(fleeTarget) && (canSee(fleeTarget) || fleeTarget.position.distanceTo(me) < 3 || creeperFusing(fleeTarget) !== false)
  if (creeper || stillRunning) {
    const t = creeper ? creeper.e : fleeTarget
    fleeTarget = t
    const d = t.position.distanceTo(me)
    if (!active || active.kind !== 'creeper') { creeperTrail = []; creeperSaid = { stall: false, hurt: false }; creeperMode = null; wallNone = null }
    setActive('creeper', `${d.toFixed(1)}b${canSee(t) ? '' : ' out of sight'}`)
    // (the body over the last second while this row steers: a flee that goes nowhere, and hurt that is not the creeper's)
    creeperTrail.push({ t: now, x: me.x, z: me.z, hp: bot.health }); creeperTrail = creeperTrail.filter(q => now - q.t <= 1200)
    if (creeperMode !== 'brace') shieldDown() // (braced: held, not re-raised each tick - it blocks only 5 ticks after it goes up)
    try { bot.pathfinder.setGoal(null) } catch {}
    // FIGHT IT, DON'T DANCE WITH IT. A creeper chases out to 16 and lights only within 3: fled to 5-9 and let go, it came
    // straight back - run, stop, run, a whole night of it at hp 8 until a zombie finished the bot (2026-10-02). A player
    // with a blade stands, lets it walk in and strikes it at reach, before it is close enough to light; the sprint-hit
    // knocks it back out, a step back, again - four stone-sword hits. Only a LIT fuse is run from (past 7 the fuse winds
    // down: its own swell_dir says which); no blade, hurt, in water or with something else at us: the run below.
    const fusing = creeperFusing(t)
    const blade = inv.bestWeapon(bot)
    // (nothing else at us: a mob at our side, a shooter in sight - a stand is a target for both; a hit taken lately is
    //  someone else's work, the run below answers it; audit)
    const company = hs.some(o => o.e !== t && canSee(o.e) && ((o.d < 8 && !NEVER_MELEE.has(o.e.name)) || (shoots(o.e) && o.d < 16)))
    // (life enough for a missed window: a blast at 3 is ~10-17 unarmoured; audit)
    const hpNeed = inv.armorPoints(bot) >= 10 ? 12 : 16
    if (CREEPER_FIGHT && blade && fusing === false && !creeperPowered(t) && canSee(t) && bot.health >= hpNeed && !company && now - lastHurtAt > 3000 && !world.feetInWater(bot) && !bot.vehicle) {
      if (creeperMode !== 'fight' || !creeperFight || creeperFight.id !== t.id) { creeperMode = 'fight'; creeperFight = { id: t.id, closest: d, since: now }; log('reflex', `creeper ${d.toFixed(1)}b, fuse not lit - standing with the ${blade.name}, striking it as it comes into reach`) }
      fightTarget = t; fightAt = now
      if (!bot.heldItem || bot.heldItem.name !== blade.name) inv.equipWeapon(bot).catch(() => {}) // (in hand before it is in reach)
      bot.lookAt(t.position.offset(0, 1.2, 0), true).catch(() => {})
      // (a stand-off - no closer in 3s: across a gap, behind a fence, on a ledge - is let be for 20s, not stood over for ever)
      if (d < creeperFight.closest - 0.3) { creeperFight.closest = d; creeperFight.since = now }
      if (now - creeperFight.since > 3000 && now >= creeperBackUntil) { creeperIgnore.set(t.id, now + 20000); log('reflex', `creeper ${d.toFixed(1)}b not coming closer - letting it be`); fightTarget = null; creeperFight = null; return clearActive() }
      // the step back after a strike: straight back, still facing it (forward on a flee heading turned the body to it)
      if (now < creeperBackUntil) { bot.setControlState('forward', false); bot.setControlState('sprint', false); bot.setControlState('back', !pinned); return }
      // standing: it walks into the blade - the strike itself is timed every physics tick (creeperStrike)
      for (const k of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(k, false)
      return
    }
    fightTarget = null
    // (the stand's own samples are no failed flee: standing to it on purpose read as "not moving" the tick it lit - 5 of 29 lit
    //  creepers in the log, before a step was tried; audit)
    if (creeperMode === 'fight') creeperTrail = creeperTrail.slice(-1)
    // (A FLEE THAT DOES NOT MOVE IS NO FLEE: a heading on paper, the body pinned in one cell 9.6s while a zombie took it
    //  from 20 to 5 - dead, 2026-09-30. Under 0.4 in the last second, no heading this tick: the branches below answer)
    const old = creeperTrail[0]
    const stalled = !!old && now - old.t >= 800 && Math.hypot(me.x - old.x, me.z - old.z) < 0.4
    let h = fleeHeading(t)
    // THE BLAST THAT CANNOT BE OUTRUN IS TAKEN ON THE SHIELD: raised and faced to the creeper it stops all of it (the wiki:
    // "completely blocked using a shield"). In a river 2.8b from a lit one no swim could win: 16 -> 3, and a drowned
    // finished it (2026-11-16 04:14; a shield had been crafted 27 minutes before - not known to be in the off hand - and this
    // row lowered it every tick).
    // Run first while the run can be won - a creeper left past 7 does not blow at all, and leaves no crater.
    // (latched while the fuse burns: lowered and raised again it blocks nothing for 5 ticks)
    const leftMs = fuseLeft(t.id)
    if (creeperMode !== 'brace') braceAt = now
    if (fusing && inv.offhandShield(bot) && now - braceAt < BRACE_MS && !((braceSpent.get(t.id) || 0) > now) && (creeperMode === 'brace' || !outrunsBlast({ d, leftMs, afloat: world.feetInWater(bot), stalled, heading: !!h, sprint: bot.food > 6, powered: creeperPowered(t) }))) {
      if (creeperMode !== 'brace') { creeperMode = 'brace'; log('reflex', `creeper ${d.toFixed(1)}b, fuse LIT, ${(leftMs / 1000).toFixed(1)}s left - no outrunning it from here: the shield to it`) }
      for (const k of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState(k, false)
      bot.setControlState('jump', world.feetInWater(bot)) // (afloat: the head kept out of the water)
      bot.lookAt(t.position.offset(0, 1.2, 0), true).catch(() => {})
      shieldUp()
      return
    }
    if (creeperMode === 'brace') {
      if (now - braceAt >= BRACE_MS) { if (braceSpent.size > 32) braceSpent.clear(); braceSpent.set(t.id, now + 20000); log('reflex', `creeper ${d.toFixed(1)}b still lit after ${BRACE_MS / 1000}s of the shield - no blast comes: letting go of it`) }
      creeperMode = null; shieldDown()
    }
    if (fusing && creeperMode !== 'run') { creeperMode = 'run'; log('reflex', `creeper ${d.toFixed(1)}b, fuse LIT - backing out past its reach`) }
    if ((!h || stalled) && dropAway(t, 'creeper')) return
    // too close to outrun the fuse: knock it back first (knockback pushes it out of blast range)
    if (d < 3.2 && inv.bestWeapon(bot) && now - lastAttackAt > 500 && canSee(t)) {
      for (const k of ['forward', 'sprint']) bot.setControlState(k, false) // (turned to it with the flee's keys down, the body ran at it)
      bot.lookAt(t.position.offset(0, 1.2, 0), true).catch(() => {})
      bot.attack(t); lastAttackAt = now
      return
    }
    // (and HURT while the creeper is out of its reach is someone else's work - a creeper does not bite: answered first)
    const hurtByOther = !!old && now - old.t >= 300 && bot.health < old.hp - 0.5 && d >= 3.2
    // (a mob that can be fought, at our side while we run - it is the one hurting us NOW: with no way to run or the
    //  creeper not yet close, a swing at it (the knockback clears the way too). The flee held the body in a dead-end
    //  tunnel while a zombie took 20 hp, iron armour and all, 2026-09-29)
    const biter = hs.find(o => o.e !== t && !NEVER_MELEE.has(o.e.name) && o.d < 3.2 && canSee(o.e))
    if (stalled && h) { h = null; if (!creeperSaid.stall) { creeperSaid.stall = true; log('reflex', `flee not moving - answering ${biter ? 'the ' + biter.e.name : 'from here'}`) } }
    if (biter && hurtByOther && !creeperSaid.hurt) { creeperSaid.hurt = true; log('reflex', `hurt by the ${biter.e.name} while fleeing the creeper - answering it`) }
    if (biter && inv.bestWeapon(bot) && now - lastAttackAt > 500 && (!h || d > 4 || hurtByOther)) {
      bot.lookAt(biter.e.position.offset(0, biter.e.height ? biter.e.height * 0.8 : 1.2, 0), true).catch(() => {})
      bot.attack(biter.e); lastAttackAt = now
      return
    }
    if (h) { bot.setControlState('back', false); steerTo(h, { jump: h.jump, sprint: bot.food > 6 }) }
    // (nowhere to run - a dead-end tunnel - and it is past knockback reach: a wall between us, as the shooter's cover
    //  does; standing there backing into rock was the wait before the death of 2026-09-29; audit)
    else if (d >= 3.2 && !busy && canWall(t)) runBusy('wall off', g => wallOff(t, g), 3500, 'creeper')
    // (backing off FACING it: the flee's last heading had turned the body away, and 'back' walked it into the creeper)
    else { bot.lookAt(t.position.offset(0, 1.2, 0), true).catch(() => {}); bot.setControlState('forward', false); bot.setControlState('back', !pinned); bot.setControlState('sprint', false) }
    return
  } else if (active && active.kind === 'creeper') { fightTarget = null; creeperFight = null; return clearActive() }

  // 4. THREAT - fight what can be fought, flee what cannot
  const melee = hs.filter(h => !NEVER_MELEE.has(h.e.name))
  // (never a shooter the last charge could not close on: pillagers at the foot of a 21-block cliff were "fought" 482s, the
  //  chase's jump off the lip let go of by the edge guard every few seconds, hp 20 throughout - nothing hit either way,
  //  2026-10-04. Cover still answers one that hits us; unreachable: engagementStalled)
  for (const [id, t] of noChase) if (t < now) noChase.delete(id)
  // only what we can actually see (a mob behind the bunker wall is not a fight)
  // (and not one let go: "let go a minute" that the next tick picked again as "close" was no letting go - fight 0.4s, cover,
  //  fight, the same pillager at 4.1b, 2026-10-06. A let-go mob that hits us is taken up again at once: hurtByMelee, the cover)
  const close = melee.find(h => h.d < 4.5 && (h.e.name !== 'spider' || !bot.time.isDay || h.d < 3) && (!noChase.has(h.e.id) || (!shoots(h.e) && h.d < 2.5)) && canSee(h.e)) // (a let-go melee mob walking up to us is taken up again before its first hit; audit)
  const shooterSeen = melee.find(h => shoots(h.e) && h.d < 14 && canSee(h.e))
  const shooter = shooterSeen && !noChase.has(shooterSeen.e.id) ? shooterSeen : null // (the charge's choice; cover answers any - audit)
  const recentlyHurt = now - lastHurtAt < 3000
  const hurtByMelee = recentlyHurt && lastHurtBy && lastHurtBy.isValid && !NEVER_MELEE.has(lastHurtBy.name) && lastHurtBy.position.distanceTo(me) < 6 ? lastHurtBy : null
  let target = close ? close.e : (hurtByMelee || null)
  // A FIGHT KEEPS ITS TARGET while it is in reach and seen: "the nearest" swapped between a patrol's pillagers every second or
  // two, each swap a new reckoning (and a new "nearer" for the stand-off clock) - fights of 0.2-1s, no kill, 2026-10-07 13:34
  if (active && active.kind === 'fight' && fightTargetId != null) {
    const ft = bot.entities[fightTargetId]
    if (ft && ft.isValid && ft.position.distanceTo(me) < 5 && !noChase.has(ft.id) && canSee(ft)) target = ft
  }
  // charge a shooter only with a shield or armour to take the arrows, or when it is already close - an
  // unarmoured run at a skeleton 11b away lost 9 hp before the first swing, and the next one killed the bot
  // (with a bow ready, anything past 5 blocks is shot, not charged)
  // (above the hurt line - the same line `weak` below flees at: a fixed hp 12 beside it picked fights the flee rule
  //  then broke off, and never moved with the armour worn)
  if (!target && shooter && armed && hp > hurtLine() && ((!bowReady() || shooter.d < 4) && chargeAffordable(shooter, hs, hp))) target = shooter.e
  // nothing to hit in reach and a bow in the pack: shoot what shoots us (out to 24, in sight), and a creeper before it
  // walks up - standing on the ground only (a draw afloat lets the body sink; the flee swims for the bank instead)
  if (!target && draw) return // (the draw in hand holds the body; anything above took it with setActive)
  if (!target && bowReady() && hp > hurtLine() && canDraw()) {
    const mark = hs.find(h => (shoots(h.e) || h.e.name === 'creeper') && h.d >= 4 && h.d < 24 && canSee(h.e))
    if (mark) {
      setActive('shoot', `${mark.e.name} ${mark.d.toFixed(1)}b`)
      shootAt(mark.e).catch(() => false).finally(() => { if (active && active.kind === 'shoot') clearActive() })
      return
    }
  }
  if (!target && shooterSeen && recentlyHurt) {
    // being shot and not going to fight it: out of its line of sight
    takeCover(shooterSeen.e, `cover from ${shooterSeen.e.name} ${shooterSeen.d.toFixed(1)}b`)
    return
  }
  // bare fists do 1 damage against 20 hp: without a weapon, back off (and let the shelter logic dig
  // in) unless it is a weak mob we can finish or we have nowhere to go
  // (the hurt line: two hits from death - without armour a zombie on hard takes 4.5 a hit)
  // (A LONE SPIDER IS NOT RUN FROM with a blade: slower than a sprint on the flat (~4 b/s) but it leaps, climbs and does not lose us - five flights from one, hp 9 to 3, the
  //  stone sword never swung, and the hole they were for never dug, 2026-12-23 16:37. Begun while the exchange
  //  leaves a whole bite to spare, and then fought out: broken off after the first bite, the back turned to it at arm's length was
  //  the death of it. A cave spider's poison is not in that sum; a zombie is slower than a sprint: the flight stands)
  const loneSpider = armed && !!target && target.name === 'spider' && !hs.some(h => h.e !== target && h.d < 10) && (spiderFought === target.id || (meleeExchange(target, hs, hp, 6, 1) || { left: 0 }).left >= hurtLine() / 3)
  spiderFought = loneSpider ? target.id : null
  const weak = (hp <= hurtLine() && !loneSpider) || (!armed && !(target && /^(silverfish|endermite)$/.test(target.name)))
  // at night, unable to fight: running across open ground in the dark gets you surrounded - dig
  // straight down on the spot and plug the hole (a player's respawn-at-night move)
  const nightThreat = !armed && world.phase(bot) !== 'day' ? hs.find(h => h.d < 16 && h.e.name !== 'creeper' && !MAGIC.has(h.e.name)) : null // (a witch is outrun, never dug in from: it throws down into the hole; audit)
  // digging in takes seconds: never with a mob about to hit us (canDigInHere), never through the safehouse floor
  const inHut = require('./move').insideHut(bot.entity.position.floored())
  // AN ANGRY ENDERMAN is not out-run (it teleports beside us) nor out-fought with a stone blade (40 hp, 5-6 a hit on us) - it
  // took the bot 14 -> 0 in 16s, 2026-10-03. A player steps into WATER (it burns there and teleports off), else digs a capped
  // hole (three tall, it cannot reach in) with a pickaxe and a block to cap it, else fights. An iron blade at hp 18+ fights
  const enderOn = target && target.name === 'enderman' && !(hp >= 18 && /^(iron|diamond|netherite)_(sword|axe)$/.test((inv.bestWeapon(bot) || {}).name || ''))
  // (water it can REACH and that keeps it off: level with us (+-1), not our farm's or base's, two from any dry stand - from a
  //  puddle's edge it hits us from the bank; and a run there that does not move gives the water up for this one; audit)
  const enderNear = hs.find(h => h.e.name === 'enderman' && h.d < 8)
  if (enderNear && world.feetInWater(bot)) { fleeTarget = enderNear.e; for (const k of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState(k, false); setActive('flee', 'enderman - holding in the water'); return }
  if (enderOn && !world.feetInWater(bot)) {
    const mvd = waterRun && waterRun.id === target.id && now - waterRun.at > 1000 && bot.entity.position.distanceTo(waterRun.from) < 0.4
    if (mvd) { waterGaveUp.add(target.id); waterRun = null }
    const dryNear = q => [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2], [1, 1], [-1, -1], [1, -1], [-1, 1]].some(([dx, dz]) => world.standable(bot, q.x + dx, q.y, q.z + dz) || world.standable(bot, q.x + dx, q.y + 1, q.z + dz))
    const wet = waterGaveUp.has(target.id) ? null : world.findBlocks(bot, /^water$/, { maxDistance: 6, count: 16 }).find(b => Math.abs(b.position.y - Math.floor(me.y)) <= 1 && world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && !require('./move').inZone(b.position) && !dryNear(b.position))
    if (wet) {
      if (!waterRun || waterRun.id !== target.id || now - waterRun.at > 1000) waterRun = { id: target.id, at: now, from: bot.entity.position.clone() }
      fleeTarget = target; setActive('flee', `enderman - into the water at ${wet.position.x},${wet.position.y},${wet.position.z}`); try { bot.pathfinder.setGoal(null) } catch {}; steerTo(wet.position, { jump: true, sprint: bot.food > 6 }); return
    }
    // UNDER A TWO-HIGH ROOF: an enderman is three tall - it cannot stand where we can, and from no cell beside a two-high
    // nook can it reach in. A mine's own tunnels are that; a walk of a few steps, never a dig. In one, the fight row answers
    // what still reaches (it stands only at a tall cell's edge)
    const roof = lowRoofRefuge()
    if (roof && roof.here) {
      fleeTarget = target
      setActive('flee', 'enderman - under a two-high roof, striking what reaches in')
      try { bot.pathfinder.setGoal(null) } catch {}
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
      const d = target.position.distanceTo(me)
      if (armed && (!bot.heldItem || !/_(sword|axe)$/.test(bot.heldItem.name))) { if (!busy) runBusy('equip a weapon', () => inv.equipWeapon(bot), 1500); return }
      if (armed && d < 3.4 && now - lastAttackAt > attackCooldownMs() && canSee(target)) { bot.lookAt(target.position.offset(0, 1.5, 0), true).catch(() => {}); bot.attack(target); lastAttackAt = now }
      return
    }
    if (roof && !roof.here) {
      fleeTarget = target
      setActive('flee', `enderman ${target.position.distanceTo(me).toFixed(1)}b - under the two-high roof at ${roof.x},${roof.y},${roof.z}`)
      shieldDown()
      const g = bot.pathfinder.goal
      if (!(g instanceof goals.GoalBlock) || g.x !== roof.x || g.y !== roof.y || g.z !== roof.z) {
        bot.pathfinder.setMovements(require('./move').movementsFor(bot, { dig: false, place: false }))
        bot.pathfinder.setGoal(new goals.GoalBlock(roof.x, roof.y, roof.z), true)
      }
      return
    }
    const pick = inv.bestTool(bot, 'pickaxe', 4); const cap = inv.shelterBlock(bot)
    if (!roof && pick && cap && !busy && !inHut && !enclosed() && canDigInHere()) {
      setActive('dig-in', `enderman ${target.position.distanceTo(me).toFixed(1)}b - no blade for it, a capped hole`)
      runBusy('dig in', g => digIn(g), 30000, null, () => { stopDig(); stopWalk() }).then(() => { if (active && active.kind === 'dig-in') clearActive() })
      return
    }
  }
  if (((target && weak && !MAGIC.has(target.name)) || nightThreat) && world.phase(bot) !== 'day' && !inHut && !enclosed() && canDigInHere() && digInOk(target || nightThreat.e)) { // (nothing within 6: canDigInHere)
    const t = target || nightThreat.e
    setActive('dig-in', `${t.name} ${t.position.distanceTo(me).toFixed(1)}b, can't fight`)
    runBusy('dig in', g => digIn(g), 30000, null, () => { stopDig(); stopWalk() }).then(() => { if (active && active.kind === 'dig-in') clearActive() })
    return
  }
  // BARE HANDS AND A SHOOTER IN SIGHT: out of its range and kept out of it. It shoots from 15; the cover row looks 14 off and 3s after a hit: the body outran a skeleton to 24b,
  // stood there till it had walked up again, and took the arrows one by one, 24 dead of 24 on rock (audit). A sprint is twice its pace. From 17, held to 21
  if (!armed && bot.food > 6 && !bot.vehicle && (!target || shoots(target))) {
    const s = hs.find(h => shoots(h.e) && h.d < (active && active.kind === 'flee' ? 21 : 17) && canSee(h.e))
    if (s) { takeCover(s.e, `no weapon - out of the ${s.e.name}'s range, ${s.d.toFixed(1)}b`); return }
  }
  // OUTGUNNED WITHIN REACH OF THE SAFEHOUSE: the run for its door before the blade or the cover here - neither wins against the
  // patrol's arithmetic (outgunned), the shut door does. Not possible (too far, a shooter on the way, a run that stood still):
  // the rows below as ever
  if (target && shoots(target) && (safeRun || outgunned(hs, hp)) && safehouseRun(target, `outgunned by ${hs.filter(h => shoots(h.e)).length} shooters`)) return
  // (a shooter we are cornered by - pinnedClose - is fought at any hp: the fight row below; cover is what failed there)
  const cornered = !!target && armed && shoots(target) && !cantGet(target) && pinnedClose(target, target.position.distanceTo(me))
  // (never a flight from an angry enderman: it teleports beside us - the flight at hp 6 was its last two hits, 2026-10-07; the
  //  water, the roof and the hole above, else the blade)
  if (target && weak && !cornered && target.name !== 'enderman' && hs.filter(h => h.d < 10).length) {
    if (shoots(target)) { if (!engagementStalled(target, target.position.distanceTo(me), hs, now)) takeCover(target, `hp ${Math.round(hp)} - cover from ${target.name}`); return }
    fleeTarget = target
    setActive('flee', `hp ${Math.round(hp)} - ${target.name}`)
    shieldDown()
    try { bot.pathfinder.setGoal(null) } catch {}
    // (from the pack's middle when there is one: the 02:57 flee at 8 ran from one zombie along the other's line; audit)
    const pk = meleeExchange(target, hs, hp)
    const h = fleeHeading(target, pk ? pk.near.map(x => x.e) : null)
    if (h) { bot.setControlState('back', false); steerTo(h, { jump: h.jump, sprint: bot.food > 6 }) }
    else { bot.setControlState('forward', false); bot.setControlState('back', !pinned) }
    return
  }
  // OUTMATCHED BY THE MOBS IN REACH (meleeExchange): away from the pack's middle while a way out is to be had - a zombie is
  // slower than a sprint. LATCHED on the pack (packFlee): past the 4.5 of a target no row held the body, the task walked back
  // into them and the flee began again (audit F108-1) - held while any of it is within 12 and in sight and the exchange over it
  // still loses. CAUGHT - one of it in reach two ticks running, or no ground gained in 1.5s with one within 4 - a flight that
  // takes the same hits with no swing back is worse than the blade: the blade, till the pack is gone (a baby zombie outruns a
  // sprint; the 02:57 cave flee stood in one cell three seconds; audit F108-2). Not begun with no sprint (food 6) or a spider
  // in it (as fast, and it climbs). No way out (a dead end, the hold): the blade, as ever
  if (packFlee) {
    for (const h of hs) if (h.d < 6 && isMeleeMob(h.e)) packFlee.ids.add(h.e.id) // (one joining is one of it)
    const mates = hs.filter(h => packFlee.ids.has(h.e.id) && h.d < 12 && canSee(h.e))
    const t0 = mates.length ? mates.reduce((a, b) => (a.d <= b.d ? a : b)) : null
    const mx = t0 ? meleeExchange(t0.e, mates, hp, 12) : null
    if (!mx || mx.left > hurtLine()) {
      log('reflex', `the outmatching pack ${!t0 ? 'is out of sight or past 12' : !mx ? 'is down to one' : 'no longer wins the exchange (hp ' + Math.round(mx.left) + ' left)'} - ${packFlee.mode === 'flee' ? 'the flight' : 'the blade'} ends`)
      packFlee = null
    } else if (packFlee.mode === 'flee') {
      const tNow = Date.now(); packFlee.track.push({ t: tNow, d: t0.d }); while (packFlee.track.length && tNow - packFlee.track[0].t > 1500) packFlee.track.shift()
      packFlee.closeTicks = t0.d < 2.5 ? packFlee.closeTicks + 1 : 0
      const ran = tNow - packFlee.at; const gained = t0.d - packFlee.track[0].d
      if (ran > 1000 && (packFlee.closeTicks >= 2 || (ran > 1500 && gained < 1 && t0.d < 4))) {
        packFlee.mode = 'blade'
        log('reflex', `caught by the pack (${t0.e.name} ${t0.d.toFixed(1)}b, ${gained.toFixed(1)}b gained in 1.5s) - the blade`)
      }
    }
  }
  if (!packFlee && target && target.isValid && !shoots(target) && !cornered && !pinned && bot.food > 6) {
    const mx = meleeExchange(target, hs, hp)
    if (mx && mx.left <= hurtLine() && !mx.near.some(h => /spider$/.test(h.e.name))) {
      const names = {}; for (const h of mx.near) names[h.e.name] = (names[h.e.name] || 0) + 1
      packFlee = { ids: new Set(mx.near.map(h => h.e.id)), mode: 'flee', at: Date.now(), track: [], closeTicks: 0, label: `outmatched - ${Object.entries(names).map(([k, v]) => v > 1 ? k + ' x' + v : k).join(', ')} within 6, the exchange leaves hp ${Math.round(mx.left)}` }
    }
  }
  if (packFlee && packFlee.mode === 'flee') {
    const sh = hs.filter(h => packFlee.ids.has(h.e.id) && h.d < 12).map(h => h.e)
    const t0 = sh.length ? sh.reduce((a, b) => (a.position.distanceTo(me) <= b.position.distanceTo(me) ? a : b)) : null
    const h = t0 && !pinned ? fleeHeading(t0, sh) : null
    if (h) {
      fleeTarget = t0
      setActive('flee', packFlee.label)
      shieldDown()
      try { bot.pathfinder.setGoal(null) } catch {}
      bot.setControlState('back', false); steerTo(h, { jump: h.jump, sprint: bot.food > 6 })
      return
    }
    packFlee.mode = 'blade'
    log('reflex', 'no way out from the outmatching pack here - the blade')
  }
  if (target && target.isValid) {
    const d = target.position.distanceTo(me)
    const why = cornered ? 'cornered - no cover to be had' : target === (close && close.e) ? 'close' : target === hurtByMelee ? 'hit me' : 'shooter'
    // whatever picked it: never chase a shooter across open ground the arrows on the way in would make a losing trade
    // (the charge rule's own reckoning - "no shield and under two pieces" contradicted it: the bot picked the fight and
    // fled it on the same tick, flee/fight every half second under a pillager patrol, 2026-09-25)
    // (at ANY distance, every tick, whatever picked it - under 5 blocks no row weighed the trade again and the fight ran to
    //  the hurt line under a patrol, 2026-10-02; audit)
    if (shoots(target) && (cantGet(target) || !chargeAffordable({ e: target, d }, hs, hp))) {
      if (!engagementStalled(target, d, hs, now)) takeCover(target, `cover from ${target.name} ${d.toFixed(1)}b (${why})`)
      return
    }
    const fresh = !active || active.kind !== 'fight'
    if (fresh) fightTargetId = target.id
    setActive('fight', `${target.name} ${d.toFixed(1)}b (${why})`)
    if (fresh && cornered) fightCornered = true // (after setActive: it clears the mark for any other row)
    if (armed && (!bot.heldItem || !/_(sword|axe)$/.test(bot.heldItem.name))) { runBusy('equip a weapon', () => inv.equipWeapon(bot), 1500); return }
    // THE CHASE THAT CLOSES NOTHING, AND THE FIGHT IN REACH THAT LANDS NOTHING: engagementStalled - no block nearer in 15s (a detour
    //  round a wall takes ~10; audit), no hit of ours landed, no hp lost: the target is let go a minute (noChase), the fight ends
    // (ONE CLOCK for the whole engagement, whichever target it is on: three pillagers below the cliff, the target switched every
    //  1-6s and a per-target clock never ran out - the body still held on the lip, 2026-10-04. Let go, every shooter in sight
    //  goes with it. In reach it ran too: reset there, a pillager over the rim of a dug hole at 2.5-3.7b was "fought" 301s with
    //  no swing ever ready, 2026-10-06)
    if (engagementStalled(target, d, hs, now, true)) return
    if (!atIt(me, target) && !pinned) {
      toStrike(target)
    } else {
      try { bot.pathfinder.setGoal(null) } catch {}
    }
    const inReach = bladeReach(me, target) <= BLADE_REACH; if (inReach || pinned) bot.lookAt(target.position.offset(0, (target.height || 1.6) * 0.85, 0), true).catch(() => {})
    const swingReady = inReach && now - lastAttackAt > attackCooldownMs() && canSee(target)
    if (tally) { tally.ids.add(target.id); tally.most = Math.max(tally.most, hs.filter(h => h.d < 6).length); if (swingReady) tally.swings++ }
    if (inv.offhandShield(bot)) {
      // shield up between swings (arrows and zombie hits land on it); down for the swing itself
      if (swingReady) { shieldDown(); bot.attack(target); lastAttackAt = now } else if (now - lastAttackAt > 150) shieldUp()
    } else if (swingReady) { bot.attack(target); lastAttackAt = now }
    return
  }
  // the safehouse run carries on by itself: the planner walks it, the door opens and shuts - no steer away, no freeze; inside,
  // the door shut, the ordinary out-of-sight hold takes over
  if (safeRun && active && active.kind === 'flee') {
    if (safeRunStep() === 'go') return
    return clearActive()
  }
  if (safeRun && (!active || active.kind !== 'flee')) safeRun = null
  // SEALED IN, a fight or a flight begun before the lid went on is over - run on, a witch's held off the meal for as long as she stood outside. (A shooter's
  //  hold stays: still, and it lets the meal in)
  if (sealed && active && (active.kind === 'fight' || (active.kind === 'flee' && !(fleeTarget && shoots(fleeTarget) && !MAGIC.has(fleeTarget.name))))) return clearActive()
  if (active && (active.kind === 'fight' || active.kind === 'flee')) {
    // hold the fight a moment after the last target vanishes, then release - except a flee from a shooter that still sees
    // us within its range: nothing within 8 is the point of that flee, not its end (the cover flee was cleared the tick
    // after it began and re-armed the tick after that, every 200ms; audit B3)
    // A SHOOTER THAT CAN'T SEE US is not escaped while it is still about - out of its sight is the place to be: held there,
    // still. Released, the director walked the bot back into its sight and the next bolt began it all again (audit
    // 2026-10-02). Gone (dead, past 24, down a cave) is escaped; hungry, the eat row below has its turn (out of sight)
    // (a witch: run on, seen or not - held still out of its sight, it walks round the corner and throws; let go past its reach
    //  (WITCH_CLEAR); takeCover's witch rule. Not let go at 10 when hungry: the eat row's "out of sight to eat" flee began again
    //  the next tick and this let it go the tick after - 0.2s flights, ate nothing and ran nowhere at 13-14b, harming and poison
    //  19 -> 0 in 27s, 2026-10-06. Only past the sprint line (food 6: no sprint, no outrunning it) does the meal come first)
    if (active.kind === 'flee' && fleeTarget && MAGIC.has(fleeTarget.name)) {
      const d = fleeTarget.isValid ? fleeTarget.position.distanceTo(me) : Infinity
      if (d > WITCH_CLEAR || (d > 10 && bot.food <= 6 && inv.foodPoints(bot) > 0)) return clearActive()
      const h = fleeHeading(fleeTarget)
      if (h) steerTo(h, { jump: h.jump, sprint: bot.food > 6 }); else return clearActive()
      return
    }
    if (active.kind === 'flee' && fleeTarget && shoots(fleeTarget) && !canSee(fleeTarget)) {
      const about = fleeTarget.isValid && fleeTarget.position.distanceTo(me) < 24 && Math.abs(fleeTarget.position.y - me.y) < 6
      // (hungry WITH something to eat: the eat row has its turn - hungry with nothing in the pack let go and took cover again
      //  every 0.2s, hp 4 under a skeleton, 2026-10-02)
      if (!about || (hungryNow() && inv.foodPoints(bot) > 0)) return clearActive() // (the eat row's own hunger: one rule - audit)
      { const un = holdUnsafe(me); if (un) { if (now - holdUnsafeSaidAt > 10000) { holdUnsafeSaidAt = now; log('reflex', `no hold out of the ${fleeTarget.name}'s sight - ${un}`) } return clearActive() } }
      // HIDDEN FOR GOOD IS HIDDEN: out of every shooter's sight, none of them hitting us, and a step any way still out of it -
      // the body goes back to its task. Held "till it is gone" whatever the ground, a 1-wide tunnel in stone stood 11 minutes
      // over a cave pocket 3 below, two skeletons and a witch 4-5b off that could not see it, the night's mine never begun and
      // not a log line, 2026-10-07. On the EDGE of their sight (a step that would show us) the gap toward the nearest is walled
      // once a cell, and it holds - the walk back into the arrows the hold was made for (audit 2026-10-02) - said every 30s
      const sh = shootersAbout(fleeTarget).filter(s => s.isValid && s.position.distanceTo(me) < 24 && Math.abs(s.position.y - me.y) < 6)
      const hitLately = now - lastHurtAt < 2500 && !!lastHurtBy && shoots(lastHurtBy)
      for (const [id, t] of noRelease) if (t < now) noRelease.delete(id)
      const barred = sh.find(s => noRelease.has(s.id))
      // (and not at an hp one volley takes to the hurt line: hidden is not healed - tooHurtToShow)
      const seenStep = hitLately ? 'hit lately' : barred ? `released into sight of the ${barred.name} lately - holding till they go` : tooHurtToShow(sh) || exposedStep(sh)
      if (!seenStep) { log('reflex', `hidden from ${sh.length} shooter${sh.length === 1 ? '' : 's'} (${sh.slice(0, 3).map(s => s.name + ' ' + s.position.distanceTo(me).toFixed(1) + 'b').join(', ')}) and a step any way stays hidden - back to work`); lastRelease = { at: now, ids: sh.map(s => s.id) }; return clearActive() }
      const f0 = bot.entity.position.floored(); const ck = f0.x + ',' + f0.y + ',' + f0.z
      const near = sh.slice().sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
      if (near && !busy && !wallTried.has(ck) && inv.shelterBlock(bot)) { wallTried.add(ck); if (wallTried.size > 64) wallTried.clear(); runBusy('wall off', g => wallOff(near, g), 3500, 'flee'); return }
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
      if (now - holdSaidAt > 30000) { holdSaidAt = now; log('reflex', `holding out of sight ${Math.round((now - active.since) / 1000)}s - ${sh.length} shooter${sh.length === 1 ? '' : 's'} about (${sh.slice(0, 3).map(s => s.name + ' ' + s.position.distanceTo(me).toFixed(1) + 'b').join(', ')}), ${seenStep}`) }
      return
    }
    // (in or bound for the enderman's two-high nook: held there, still, while that enderman is angry and near - steered on by
    //  the flee below, the body walked out from under the roof; off the way there, the walk ends and the threat row asks again)
    if (active.kind === 'flee' && fleeTarget && fleeTarget.name === 'enderman' && /two-high roof/.test(active.detail || '')) {
      const d = fleeTarget.isValid ? fleeTarget.position.distanceTo(me) : Infinity
      if (d > 16 || now - (provoked.get(fleeTarget.id) || 0) > 30000 || !(lowRoofRefuge() || {}).here) return clearActive()
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
      return
    }
    const coverFlee = active.kind === 'flee' && fleeTarget && fleeTarget.isValid && shoots(fleeTarget) && fleeTarget.position.distanceTo(me) < 24 && canSee(fleeTarget)
    if (!coverFlee && !hs.some(h => h.d < 8)) return clearActive()
    // (a shooter still in sight is not escaped by distance - the cover flee runs until the sight is lost: B3)
    if (active.kind === 'flee' && (!fleeTarget || !fleeTarget.isValid || (fleeTarget.position.distanceTo(me) > 14 && !(shoots(fleeTarget) && fleeTarget.position.distanceTo(me) < 24 && canSee(fleeTarget))))) return clearActive()
    if (active.kind === 'fight') return clearActive()
    // still running: keep steering (held controls alone would carry us off a cliff)
    const h = fleeHeading(fleeTarget)
    if (h) steerTo(h, { jump: h.jump, sprint: bot.food > 6 }); else return clearActive()
    return
  }

  // 5. EAT - when hungry and nothing is attacking
  // (hurt: eat up to the food bar regeneration needs - below it the hp never comes back)
  const hungry = hungryNow()
  // (not while swimming - a bite lets go of the stroke - but a boat is a seat: eat in it)
  // (and not in a shooter's sight: standing 1.6s to eat in the open, the bot took a skeleton's arrows bite after bite,
  //  17 -> 3 hp in 25s at the site, 2026-09-27 - out of its sight first, then eat)
  // ...unless it cannot be got away from - hunger at the sprint line (starving comes next) or no way out of the shooter's
  //  sight (fleeHeading has nowhere): eating is then the better of two bad trades (the audit: never a veto to starve by)
  // (worked out only when a meal is due - the sight ray and the flee scan every 200ms whenever a shooter was in view cost
  //  the body for nothing; audit B3)
  // (a mob LET GO - engagementStalled: 15s of nothing exchanged - is no attacker: a pillager camped 2.5b off a dug hole and never
  //  shot again, and the bot sat 11 minutes at hp 14, food 16, 17 bread in the pack, the hp it never regained the fight it never
  //  had, 2026-10-06. Its hit takes it up again - the threat row, ahead of this one)
  if (hungry && !bot.isSleeping && !hs.some(h => h.d < 8 && (!noChase.has(h.e.id) || h.d < 3)) && now - lastEatFail > 10000 && (!world.feetInWater(bot) || bot.vehicle) && inv.foodItems(bot, { desperate: bot.food <= 6, hurt: bot.health < 20 }).length) {
    // (a witch past its reach is no reason to move: cover from it is distance, and the distance is had - an "out of sight to eat"
    //  flee from one is the witch flee again, let go at once; and within it, eating is the sprint line's alone: the witch flee above)
    const eatShooter = hs.find(h => shoots(h.e) && h.d < 24 && !(MAGIC.has(h.e.name) && h.d > WITCH_CLEAR) && canSee(h.e))
    const cover = eatShooter && bot.food > 6 && !pinned ? fleeHeading(eatShooter.e) : null
    // in its sight with a way out: get out of sight FIRST (the cover flee - it ends when the sight is lost, and then this
    // eats); the veto alone left the bot standing in the open at hp 3, neither eating nor moving (audit B3)
    if (cover && !bot.vehicle) {
      fleeTarget = eatShooter.e; noteCover()
      setActive('flee', `cover from ${eatShooter.e.name} ${eatShooter.d.toFixed(1)}b to eat`)
      shieldDown()
      try { bot.pathfinder.setGoal(null) } catch {}
      bot.setControlState('back', false); steerTo(cover, { jump: cover.jump, sprint: bot.food > 6 })
      return
    }
    doEat(); return
  }

  // 5b. HEAL OUT OF SIGHT - hurt, hidden from shooters still about, and one volley of theirs is the hurt line: held still while
  // the hp comes back (tooHurtToShow), the same hold the cover flee ends in. Let go from the flee to eat, nothing held the body
  // next: the task walked on at hp 4-5 among a patrol, 2026-10-07 13:34. (Not a witch's: it is outrun, not hidden from; and
  // never while the eat row's meal is due - its own turn above)
  if (!active && hp < 20 && !(hungryNow() && inv.foodPoints(bot) > 0) && !holdUnsafe(me)) {
    const sh = shootersAbout(null).filter(s => !MAGIC.has(s.name) && Math.abs(s.position.y - me.y) < 6)
    const why = sh.length && !sh.some(s => canSee(s)) ? tooHurtToShow(sh) : null
    if (why) {
      fleeTarget = sh.slice().sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
      setActive('flee', why)
      for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(k, false)
      return
    }
  }

  // 6. DRESS - armour in the pack better than what is worn goes on, whoever put it there (a grave, a chest, a pickup).
  // Wearing used to follow only a craft or a grave recovery: an iron helmet rode in the pack while skeletons shot the
  // bare-headed bot dead four times in an hour (2026-09-25). (Not with a window open; a piece the server refused
  // waits for the inventory to change.)
  if (!bot.currentWindow && !hs.some(h => h.d < 8)) {
    const k = inv.betterArmorInPack(bot)
    if (k && k !== dressFailed) {
      runBusy('dress', () => inv.wearBestArmor(bot).then(() => { if (inv.betterArmorInPack(bot) === k) dressFailed = k }).catch(() => { dressFailed = k }), 5000)
    }
  }
}

// A TURN BY NO NUMBER is said with its caller and not made: with a yaw of NaN, a movement key and the edge guard's crouch the physics' own
// edge loop never ends (tested offline, 2026-12-23; audit) - one cause a whole freeze would have, named at its source
let badLookAt = 0
function guardLook (b) {
  const look = b.look
  b.look = async function (yaw, pitch, force) {
    const e = b.entity
    if (Number.isFinite(yaw) && Number.isFinite(pitch)) {
      // (the BODY's own heading no number - set past this door, by a packet or the boat's: a turn adds to it and NaN stays NaN for good.
      //  Set right a quarter turn off, so the turn is a real one and made at once: the plugin's last-sent heading follows; audit)
      if (e && !(Number.isFinite(e.yaw) && Number.isFinite(e.pitch))) {
        log('body', `my own heading was yaw ${e.yaw} pitch ${e.pitch} - set right by this turn`)
        e.yaw = yaw - Math.PI / 2; e.pitch = pitch > 0 ? pitch - 0.5 : pitch + 0.5; force = true
      }
      return look.call(b, yaw, pitch, force)
    }
    if (Date.now() - badLookAt < 10000) return
    badLookAt = Date.now()
    log('body', `a turn by yaw ${yaw} pitch ${pitch} refused: ${String(new Error().stack).split('\n').slice(2, 8).map(l => l.trim().replace(/^at /, '').replace(/\(.*[\\/]/, '(')).join(' <- ')}`)
  }
}
function install (b) {
  guardLook(b)
  bot = b
  // (the server setting our velocity - knockback, an explosion, a push: noted for the fall line)
  try { bot._client.on('entity_velocity', p => { if (bot.entity && p && p.entityId === bot.entity.id) lastServerVel = Date.now() }) } catch {}
  if (bot.inventory && bot.inventory.on) bot.inventory.on('updateSlot', () => { dressFailed = null })
  { let hp0 = bot.health; bot.on('health', () => { const d = (hp0 || 0) - (bot.health || 0); if (d > 0) { hurtLog.push({ at: Date.now(), d }); while (hurtLog.length > 20) hurtLog.shift() } hp0 = bot.health }) }
  bot.on('entityHurt', (e, source) => {
    if (e !== bot.entity) { if (e && source && bot.entity && source.id === bot.entity.id) { landedAt = Date.now(); if (tally) tally.landed++ } return } // (a hit of ours landed: engagementStalled's progress)
    lastHurtAt = Date.now()
    // the server names who hurt us (damage_event's source entity - the skeleton, not its arrow); none for a fall,
    // drowning, a cactus. (It used to be the nearest hostile: a fall beside a zombie was "hit by the zombie".)
    // (a POISON tick names no one - it is the witch's splash of a moment ago: "no one" let the witch go from every row while the
    //  ticks took 20 -> 6 behind the safehouse door, not a reflex line till hp 1, 2026-10-07 05:43. While poisoned, the last
    //  one who hurt us stays named)
    const prevBy = lastHurtBy
    if (source && source.name === 'drowned' && source.position && source.position.distanceTo(bot.entity.position) > 4) thrown.add(source.id)
    lastHurtBy = source && source !== bot.entity ? source : (poisoned() && prevBy && prevBy.isValid ? prevBy : null)
    if (lastHurtBy && shoots(lastHurtBy) && lastRelease && Date.now() - lastRelease.at < 60000 && lastRelease.ids.includes(lastHurtBy.id)) {
      for (const id of lastRelease.ids) noRelease.set(id, Date.now() + 180000)
      log('reflex', `released into sight again - the ${lastHurtBy.name} hit me ${Math.round((Date.now() - lastRelease.at) / 1000)}s after the release: holding till they go (3 min)`)
      lastRelease = null
    }
    if (lastHurtBy && lastHurtBy.name === 'enderman') { provoked.set(lastHurtBy.id, Date.now()); if (provoked.size > 20) provoked.clear() }
  })
  bot.on('diggingCompleted', b => { try { lastDig = { at: Date.now(), name: b.name, pos: `${b.position.x},${b.position.y},${b.position.z}` } } catch {} })
  bot.on('wake', handAgain)
  bot.on('death', () => { if (busy) abortedGens.add(busyGen) /* (and it ends there: a dig-in went on into the next life) */; active = null; busy = false; busyNow = null; blocking = false; floatSince = 0; submergedSince = 0; airMs = AIR_MS; if (dive) dive.broken = 'died'; fleeTarget = null; diedAt = Date.now() })
  // respawned into the dark: dig in on the spot before anything finds us
  bot.on('spawn', () => {
    if (!diedAt || Date.now() - diedAt > 15000) return
    diedAt = 0
    setTimeout(() => {
      try {
        // respawning at our bed means respawning in the safehouse: that IS the shelter - no hole in its floor
        if (!bot.entity || busy || world.phase(bot) === 'day' || enclosed() || require('./move').insideHut(bot.entity.position.floored()) || !canDigInHere() || !digInOk((hostiles(24)[0] || {}).e)) return
        setActive('dig-in', 'respawned at night')
        runBusy('dig in', g => digIn(g), 30000, null, () => { stopDig(); stopWalk() }).then(() => { if (active && active.kind === 'dig-in') clearActive() })
      } catch {}
    }, 1500)
  })
  setInterval(() => { try { tick() } catch (e) { log('reflex', 'tick error: ' + e.message) } }, 200)
  jumpGuard()
  installPlaceGuard()
  bot.on('path_update', r => { lastPath = r && r.path; lastPathStatus = r && r.status; strikeVerdict(r) })
  // (a TRIPWIRE: lava appearing beside us within moments of a lava bucket in the hand is a placing some path let through -
  //  named at once, loudly; the lava fuel only ever scoops; audit 2026-09-28)
  let lavaHeldAt = 0
  bot.on('heldItemChanged', it => { if (it && it.name === 'lava_bucket') lavaHeldAt = Date.now() })
  // (WHERE A WATER BUCKET GOES: filled, banked, taken out, and gone by the pour at the hub's well - "no water_bucket in the
  //  pack" four times, the chest holding only empty buckets after, 2026-10-04. Said when one leaves a slot: what took its
  //  place, the task and the reflex, and who was running)
  // (and WHO USED IT: the last few item uses this body sent - activateItem, activateBlock, a place - with the caller and what was in
  //  the hand. Two buckets went at the well in one second during a walk, the pour after found none, and the trace above could
  //  only say "the server changed the slot", 2026-10-04)
  const uses = []
  // A FULL BUCKET IS USED ONLY BY A POUR: any other click or place with one in the hand - the pathfinder opening a gate that no
  // longer opens, its stepping stone placed with whatever the hand held when the packet went - pours it. Two buckets went at the
  // well in one second during a walk, 2026-10-04. Off the hand first (something harmless), unless the pour itself is clicking
  // (pouring(): act.pour, the farm's watering); the shield's off-hand use is not the hand's
  const FULL_BUCKET = /^(water|lava|powder_snow)_bucket$/
  // (an EMPTY hand for a click - a gate or a door takes it whatever is held, and an empty hand uses nothing; a full pack: an
  //  item that does nothing when used. Never an item with its own use - seeds, bone meal, a block - in the bucket's place; audit)
  // (and an empty hand only with room for what it held: mineflayer's unequip with no empty slot TOSSES the held stack - the very
  //  bucket this guards, on the ground; a full pack takes the inert item; audit F107-2)
  const emptyHand = async () => { const inert = () => inv.items(bot).find(i => /^(stick|string|bone|flint|feather|leather|iron_ingot|gold_ingot|copper_ingot|coal|charcoal|raw_iron|raw_gold|raw_copper|clay_ball|brick|paper|book|wheat|rotten_flesh)$/.test(i.name)); if (inv.freeSlots(bot) > 0) { try { await bot.unequip('hand'); return } catch {} } const it = inert(); if (it) await bot.equip(it, 'hand').catch(() => {}) }

  // A WAND OFF THE HAND for a click on a block or a dig (inventory.js isWand): the server's plugin takes the click and the
  // block never gets it - every chest shut, every log uncut, 2026-11-16. Whoever called, the one place every click and dig
  // goes through (the pathfinder's own digs too)
  // (another item first: mineflayer's unequip with no empty slot anywhere TOSSES the held stack - the wand on the ground;
  //  the hand emptied only when the pack holds nothing else; audit F107-2)
  const offWand = async () => {
    const h = bot.heldItem; if (!h || !inv.isWand(h.name)) return
    const other = inv.items(bot).find(i => !inv.isWand(i.name) && !FULL_BUCKET.test(i.name) && !/_(sword|pickaxe|axe|shovel|hoe)$/.test(i.name))
    if (other) await bot.equip(other, 'hand').catch(() => {})
    else if (inv.freeSlots(bot) > 0) await bot.unequip('hand').catch(() => {})
  }
  for (const fn of ['dig']) {
    const orig = bot[fn]; if (typeof orig !== 'function') continue
    bot[fn] = function (...args) {
      try { uses.push({ t: Date.now(), fn, held: bot.heldItem ? bot.heldItem.name : 'hand', at: String(new Error().stack).split(String.fromCharCode(10)).slice(2, 5).map(l => l.trim().replace(/^at /, '')).join(' <- ') }); if (uses.length > 6) uses.shift() } catch {}
      if (bot.heldItem && inv.isWand(bot.heldItem.name)) return (async () => { await offWand(); return orig.apply(this, args) })()
      return orig.apply(this, args)
    }
  }
  // (learned from the server's reply to the click: WorldEdit's selection. "First" answers a left click - a dig - and "Second"
  //  a right click - a block click: the item in the hand for the last one OF THAT KIND, never what is held now (a laggy
  //  reply would name whatever came after); none of that kind lately = no note; audit F107-1)
  const WAND_SAID = /^(First|Second) position set to \(-?\d+, -?\d+, -?\d+\)/
  let wandUnmatchedSaid = 0
  bot.on('messagestr', msg => {
    const m = WAND_SAID.exec(String(msg)); if (!m) return
    const fn = m[1] === 'First' ? 'dig' : 'activateBlock'
    const u = uses.filter(x => Date.now() - x.t < 3000 && x.fn === fn).pop()
    if (u && u.held && u.held !== 'hand') { inv.noteWand(u.held, msg); return }
    if (Date.now() - wandUnmatchedSaid > 600000) { wandUnmatchedSaid = Date.now(); log('inv', `"${String(msg).slice(0, 60)}" with no ${fn} of mine in the 3s before - no item named for it`) }
  })
  for (const fn of ['activateItem', 'activateBlock', '_genericPlace']) {
    const orig = bot[fn]; if (typeof orig !== 'function') continue
    bot[fn] = function (...args) {
      if (fn === 'activateBlock') try { require('./build').noteGateClick(bot, args[0]) } catch {} // (a door of the finished build I open on my way: put back after)
      const offhand = fn === 'activateItem' && args[0] === true
      if (fn === 'activateBlock' && bot.heldItem && inv.isWand(bot.heldItem.name)) {
        try { uses.push({ t: Date.now(), fn, held: bot.heldItem.name, at: 'off the wand first' }); if (uses.length > 6) uses.shift() } catch {}
        return (async () => { await offWand(); return orig.apply(this, args) })()
      }
      if (!pourDepth && !offhand && bot.heldItem && FULL_BUCKET.test(bot.heldItem.name)) {
        log('inv', `a ${fn} with a ${bot.heldItem.name} in the hand outside a pour - the bucket off the hand first`)
        // (a PLACE with a full bucket in the hand is no place: the block meant is not in it - refused, the caller's own retry
        //  equips again; a click goes on with an empty hand; audit)
        if (fn === '_genericPlace') return Promise.reject(new Error('a full ' + bot.heldItem.name + ' in the hand - no place'))
        const run = (async () => { await emptyHand(); return orig.apply(this, args) })()
        return fn === 'activateItem' ? undefined : run
      }
      try { uses.push({ t: Date.now(), fn, held: bot.heldItem ? bot.heldItem.name : 'hand', at: String(new Error().stack).split(String.fromCharCode(10)).slice(2, 5).map(l => l.trim().replace(/^at /, '')).join(' <- ') }); if (uses.length > 6) uses.shift() } catch {} return orig.apply(this, args) }
  }
  try {
    bot.inventory.on('updateSlot', (slot, oldItem, newItem) => {
      if (!oldItem || oldItem.name !== 'water_bucket' || (newItem && newItem.name === 'water_bucket')) return
      let task = ''; try { const d = require('./director').info(); task = d ? d.name : '' } catch {}
      { const u = uses.filter(x => Date.now() - x.t < 3000).pop(); if (u) log('inv', `  the last use ${Date.now() - u.t}ms before: ${u.fn} holding ${u.held} at ${u.at}`); else log('inv', '  no use of ours in the 3s before - the server took it') }
      log('inv', `a water_bucket left slot ${slot} -> ${newItem ? newItem.name : 'empty'} (window ${bot.currentWindow ? bot.currentWindow.type : 'none'}, task ${task || '?'}, reflex ${active ? active.kind : 'none'}) at ${String(new Error().stack).split('\n').slice(2, 6).map(l => l.trim().replace(/^at /, '')).join(' <- ')}`)
    })
  } catch {}
  bot.on('blockUpdate', (o, n) => {
    if (!n || n.name !== 'lava' || !bot.entity || (o && o.name === 'lava')) return
    const held = bot.heldItem && bot.heldItem.name === 'lava_bucket'
    if (!held && Date.now() - lavaHeldAt > 1500) return
    if (n.position.distanceTo(bot.entity.position) > 3.5) return
    log('vital', `LAVA appeared at ${n.position.x},${n.position.y},${n.position.z} beside me with a lava bucket in hand${active ? ' (reflex ' + active.kind + ')' : ''} - a placing that must never happen`)
  })
  bot.on('goal_reached', () => { lastPath = null })
  bot.on('physicsTick', () => { try { noteTakeoff(); creeperStrike(); battleTick(); lavaTick(); airDepthTick(); edgeGuard() } catch (e) { log('reflex', 'edge guard error: ' + e.message) } })
  // a fall's death names what took the body off the ground (the trail is 1/s: it can't - a fall off the cathedral's
  // north edge left no edge-guard line and no way to tell who was steering, 2026-09-25)
  bot.on('death', () => {
    const t = fell && Date.now() - fell.at < 10000 ? fell : takeoff
    if (!t || Date.now() - t.at > 10000) return
    log('death', `left the ground ${((Date.now() - t.at) / 1000).toFixed(1)}s before at ${t.pos}${t.fall ? ' (fell ' + t.fall + ')' : ''} (floor y${t.fy}, drop there ${t.drop}${t.stood || ''}) v=${t.v} keys=${t.keys || '-'} ${t.steered ? 'pathfinder steering' : 'no pathfinder'}${t.step}${t.active ? ', reflex ' + t.active : ''}${t.hurt ? ', hurt ' + t.hurt + 'ms before' : ''}`)
  })
}

function isActive () { return active ? active.kind : null }
function info () { return active ? { kind: active.kind, detail: active.detail, forSec: Math.round((Date.now() - active.since) / 1000) } : null }
function lastHurt () { return lastHurtAt ? { at: lastHurtAt, by: lastHurtBy ? lastHurtBy.name || lastHurtBy.type : null } : null }
function nearestThreat () {
  if (!bot || !bot.entity) return null
  const h = hostiles(16)[0]
  return h ? { type: h.e.name, dist: Math.round(h.d * 10) / 10 } : null
}
async function waitClear (maxMs = 120000) {
  const t0 = Date.now()
  while (active && Date.now() - t0 < maxMs) await new Promise(r => setTimeout(r, 250))
}
function setEnabled (on) { enabled = !!on; if (!on) clearActive() }

// The skill's view of the air clock: time with the head under (since the last breath) and the air left.
function underMs () { return submergedSince ? Date.now() - submergedSince : 0 }
function airLeftMs () { return airMs }

module.exports = { blocksLine, shoots, kind, inShutRoom, beatable, holdShore, creeperBehind, buriedIn, chooseDrop, pouring, plannedStep: () => plannedStep(), plannedNode: () => (lastPath && lastPath[0]) || null, plannedPath: () => lastPath || [], resetPlannedPath: () => { lastPath = null }, setCautious, plannerPlacedSince, findAirReachable, _bindForTest: b => { bot = b }, _fuseLeft: (id, lit, now) => { noteFuse(id, lit, now); return fuseLeft(id) }, _outrunsBlast: o => outrunsBlast(o), _leafWayOff: (...a) => leafWayOff(...a), _jumpHurts: c => jumpHurts(c), _safeStand: (x, y, z) => safeStand(x, y, z), _burnsAt: (x, y, z, feet) => burnsAt(x, y, z, feet), _leafFooting: () => leafFooting, edgeStops, install, holdNoSneak, active: isActive, info, nearestThreat, lastHurt, hurtLine, outgunned, runAffordable, longRunOk, wayClear, noCoverAnswer, HIDEOUT_REACH, edgeAhead, hostiles, onSurface, canSee, NEVER_MELEE, waitClear, setEnabled, findAir, HOSTILE, RANGED, bowReady, startDive, endDive, diveBroken, diving, underMs, airLeftMs, AIR_MS, DIVE_HARD_MS }
