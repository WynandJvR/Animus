'use strict'
// THE CACTUS FARM: the green dye's cactus grown by home from the few a desert gave. Five days out to the one badlands in reach brought home a single cactus of the 72
// that a hundred cells of the castle wait on (2026-12-24); planted it is two in about 18 minutes with the bot about, and those two are four.
//   a pot:  one sand laid ON open natural ground and a cactus on it. Nothing solid stands beside a cactus or it breaks: the pots are GAP apart, on ground no higher
//           than the sand beside them. Outside every zone, the build and its margin, the home grounds, somebody's place. Our own zone ('cactus')
//   cut:    AT THE FOOT, never from the top: a cactus destroys whatever item touches it, its own drops too - a piece cut off the top falls on the plant it was cut from.
//           The foot broken, the rest pops off with nothing standing under it. Then one put back on the same sand
//   when:   two high while pots stand empty (each growth is a plant more), three once they are full. A flower on top stops the growth: cut and planted again
//   seed:   all there is, while there is room for it - none to the furnace before what is in hand and what stands cover the need (seedKeep: the one number for it)
//   end:    the need covered by hand and plants together: every plant cut, the sand taken up again
//   work() is the one rule: the director's trigger and the task both read it.
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const OWN = ['cactus']
const POTS = 36 // (72 cactus from 11 plants, by the game's own growth: 24 pots 68 minutes, 36 pots 60, more no sooner - the seed is what is short)
const GAP = 3
const R = 48 // (blocks round home)
const NEAR = 16 // (a dig's and a placement's own walk is for what stands beside us)
const SAND = /^(red_)?sand$/
const GROUND = /^(grass_block|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|sand|red_sand|stone|andesite|diorite|granite)$/
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const today = bot => require('./day').dayNo(bot)

function farm () { return mem.get().cactusFarm || { pots: [] } }
function save (change) { mem.update(m => { m.cactusFarm = m.cactusFarm || { pots: [] }; change(m.cactusFarm) }) }
const key = p => `${p.x},${p.y},${p.z}`
// (a pot is its SAND's cell; the cactus stands on it)
const nameAt = (bot, p, dy) => { const b = world.at(bot, p.x, p.y + dy, p.z); return b ? b.name : null }
const open = b => !!b && world.isAirish(b) && !/lava|water/.test(b.name)
// how high the plant on a pot stands, whether a flower ends it; null: not loaded
function plantOn (bot, p) {
  let h = 0; for (let d = 1; d <= 3; d++) { const n = nameAt(bot, p, d); if (n == null) return null; if (n !== 'cactus') return { h, flower: n === 'cactus_flower' }; h = d }
  const n = nameAt(bot, p, 4); return { h, flower: n === 'cactus_flower' }
}
// room for a cactus over the sand of p: three cells up and their four sides open
function clearOver (bot, p) {
  for (let d = 1; d <= 3; d++) {
    const c = world.at(bot, p.x, p.y + d, p.z); if (!c || !(open(c) || c.name === 'cactus' || c.name === 'cactus_flower')) return false
    for (const [dx, dz] of SIDES) if (!open(world.at(bot, p.x + dx, p.y + d, p.z + dz))) return false
  }
  return true
}
// (a spot refused - no walk to it, the block not taken - sits out the day)
let sitting = { day: -1, keys: new Set() }
function satOut (bot, p) { return sitting.day === today(bot) && sitting.keys.has(key(p)) }
function sitOut (bot, p) { if (sitting.day !== today(bot)) sitting = { day: today(bot), keys: new Set() }; sitting.keys.add(key(p)) }
function siteOK (bot, p) {
  const c = world.at(bot, p.x, p.y, p.z); const g = world.at(bot, p.x, p.y - 1, p.z)
  if (!c || !g || !GROUND.test(g.name) || !open(c)) return false
  if (move.inZone(p, 1, OWN) || move.inForeign(p) || move.underBuild(p) || require('./canefarm').byBuild(p.x, p.z)) return false
  try { if (require('./gather').onGrounds(p)) return false } catch {}
  return move.utilitySpotOK(p, { except: OWN }) && clearOver(bot, p) && world.openSky(bot, p)
}
// NEW POTS' PLACES: beside the ones there are, else nearest home; looked for once a day, by the task
let scanned = null // { day, list }
async function lookForSites (bot) {
  if (scanned && scanned.day === today(bot)) return
  const home = mem.get().home; const list = []; let n = 0
  if (home) {
    for (let x = home.x - R; x <= home.x + R; x++) for (let z = home.z - R; z <= home.z + R; z++) {
      if (++n % 60 === 0) await move.sleep(5)
      const y = world.groundY(bot, x, z, home.y + 12); if (y == null || Math.abs(y - home.y) > 10) continue
      const p = { x, y: y + 1, z }; if (siteOK(bot, p)) list.push(p)
    }
  }
  // (where most of them lie together: one walk round them all)
  const mates = p => list.reduce((s, q) => s + (Math.abs(q.x - p.x) <= 9 && Math.abs(q.z - p.z) <= 9 && Math.abs(q.y - p.y) <= 2 ? 1 : 0), 0)
  let mid = farm().pots[0] || null; let bs = -Infinity
  if (!mid) for (let i = 0; i < list.length; i += 5) { if (i % 100 === 0) await move.sleep(5); const s = Math.min(mates(list[i]), 200) - world.dist2(list[i], home) * 2; if (s > bs) { bs = s; mid = list[i] } }
  const picked = []; const clash = p => picked.concat(farm().pots).some(q => Math.abs(q.x - p.x) < GAP && Math.abs(q.z - p.z) < GAP)
  if (mid) list.sort((a, b) => world.dist3(a, mid) - world.dist3(b, mid))
  for (const p of list) if (picked.length < POTS && !clash(p) && !handNear(bot, p)) picked.push(p)
  scanned = { day: today(bot), list: picked }
  log('cactus', `the open ground by home looked at: room for ${picked.length} pots of cactus${picked.length ? ' round ' + move.fmt(picked[0]) : ''}`)
}
function handNear (bot, p) { return require('./canefarm').handNear(bot, p) }
function newSites (bot) { return scanned && scanned.day === today(bot) ? scanned.list.filter(p => !satOut(bot, p) && !farm().pots.some(q => Math.abs(q.x - p.x) < GAP && Math.abs(q.z - p.z) < GAP) && siteOK(bot, p)) : [] }
function emptyPots (bot) { return farm().pots.filter(p => { if (satOut(bot, p)) return false; const s = plantOn(bot, p); return !!s && !s.h }) }
// (a plant stands on it, or it is out of sight: as it was left)
function standing (bot) { return farm().pots.filter(p => { const s = plantOn(bot, p); return s ? s.h > 0 : !!p.planted }) }
function blocksStanding (bot) { return standing(bot).reduce((n, p) => { const s = plantOn(bot, p); return n + (s ? s.h : 1) }, 0) }
// A PLANT GROWS: no trip for cactus while one does (forage.landLead). The last one gone, the trips are asked again
// (nor while there is seed to hand and room for it: home after dark with one cactus, the evening booked the next trip for the other 71, and the dawn's trips go before the planting; audit)
function grows (bot = null) { if (farm().pots.some(p => p.planted)) return true; try { return !!bot && seedKeep(bot, sums(bot)) > 0 } catch { return false } }

// EVERY BLOCK OF THE BUILD STANDS: none is wanted, whatever plan is left or gone. The plan goes with the build's work, and "no plan yet" below is one more than there is, for ever: 29 planted and cut,
// sand fetched 156b off, 36 planted and cut, in the ten minutes after the castle stood, 2026-12-25
// (`stood`: that build stood whole once. A block of it lost since - a creeper's - is no new build: the guess below is not made for it again, a plan that names the cactus is)
const jobKey = () => { try { const j = require('./build').getJob(); return j ? `${j.name}@${key(j.origin)}` : null } catch { return null } }
function buildStands (bot) {
  try { const st = require('./build').cachedStatus(bot); if (!st || !(st.total > 0) || st.done < st.total) return false } catch { return false }
  const k = jobKey(); if (k && farm().stood !== k) save(f => { f.stood = k })
  return true
}
// THE NEED AND WHAT THERE IS, one sum for all who ask: the whole build's cactus by the last plan, hand included (director: orchardPlan), and pack and chests
function sums (bot) {
  const bank = require('./base').bankCounts(); const n = k => inv.count(bot, k) + (bank[k] || 0)
  // (no plan yet that names it - the first round after this rule came, a new build: all there is is seed till one does. Read as "none wanted" the furnace had the only one; audit)
  const have = n('cactus'); const plan = (mem.get().orchardPlan || {}).cactus
  // (no build at all, or one that stood: nothing to guess for)
  const stands = buildStands(bot); const k = jobKey(); const guess = have && k && farm().stood !== k ? have + 1 : 0
  return { have, need: stands ? 0 : plan != null ? plan : guess, sand: n('sand') + n('red_sand') }
}
// (what a furnace may have of it)
function spare (bot) { const s = sums(bot); return s.have - seedKeep(bot, s) }
function potsWanted (need) { return Math.min(POTS, Math.max(0, need)) }
// what of the `have` cactus is seed: all there is room for, till hand and plants cover the need of the build
function seedKeep (bot, { have = 0, need = 0 } = {}) {
  if (have <= 0 || need <= 0 || have + blocksStanding(bot) >= need) return 0
  const placed = standing(bot).length
  const room = scanned && scanned.day === today(bot) ? emptyPots(bot).length + newSites(bot).length : POTS
  return Math.min(have, Math.max(0, Math.min(potsWanted(need) - placed, room)))
}
// WHAT THE FARM WANTS NOW, or null. have: cactus in pack and chests; need: what the whole build takes, hand included; sand: in pack and chests
function work (bot, { have = 0, need = 0, sand = 0 } = {}) {
  const f = farm()
  if (f.pots.length && f.pots.some(p => plantOn(bot, p) == null)) return null // (not in view)
  // (the record by what stands: a plant lost - a block beside it, a mob's blast - is none that grows)
  if (f.pots.some(p => !!p.planted !== (plantOn(bot, p).h > 0))) save(q => { for (const p of q.pots) p.planted = plantOn(bot, p).h > 0 })
  const up = standing(bot)
  if (need <= have) return (buildStands(bot) || (mem.get().orchardPlan || {}).cactus != null) && f.pots.some(p => !satOut(bot, p)) ? { kind: 'clear', why: 'the cactus the build wants is in hand - the farm taken up' } : null
  if (up.length && have + blocksStanding(bot) >= need) return { kind: 'cut', all: true, why: `${blocksStanding(bot)} cactus stand by home and ${have} are in hand, ${need} wanted - the last harvest` }
  const seed = seedKeep(bot, { have, need })
  const filling = emptyPots(bot).length > 0 || (f.pots.length < potsWanted(need) && (!(scanned && scanned.day === today(bot)) || newSites(bot).length > 0))
  const tall = up.filter(p => { const s = plantOn(bot, p); return s && !satOut(bot, p) && (s.flower || s.h >= (filling ? 2 : 3)) })
  // (one plant of one is worth the few steps, one of twenty waits for its neighbours)
  if (tall.length >= Math.max(1, Math.min(6, Math.ceil(up.length / 2)))) return { kind: 'cut', why: `${tall.length} of ${up.length} cactus grown by home, ${need - have} still short` }
  const empty = emptyPots(bot).length
  if (seed > empty && filling && sand <= 0) return { kind: 'sand', n: Math.min(potsWanted(need) - f.pots.length, 16), why: `${have} cactus to hand and no sand for their pots` }
  if (seed > 0 && filling && (empty || sand > 0)) return { kind: 'plant', why: `${have} cactus to hand, ${up.length} of ${potsWanted(need)} planted` }
  return null
}
async function walkTo (bot, p, shouldStop) {
  if (world.dist3(bot.entity.position, p) <= NEAR) return true
  const r = await move.travel(bot, p, { range: 3, shouldStop, label: 'to the cactus farm' })
  return !!(r && r.ok) || world.dist3(bot.entity.position, p) <= NEAR
}
// The plants grown (or all of them) cut at the foot, their pieces picked up, one put back while `again`. What was cut and what was picked up are both said
// THE ONE NEXT TO WHERE THE BODY IS, asked anew after each: ordered once by the way from the start, in the middle of the farm, taking it up went from one end to the other and back, 40b a pot,
// 2026-12-24 13:43
function * nearestNext (bot, list) { const l = list.slice(); while (l.length) { l.sort((a, b) => world.dist3(a, bot.entity.position) - world.dist3(b, bot.entity.position)); yield l.shift() } }
async function cut (bot, { all = false, shouldStop } = {}) {
  const had = inv.count(bot, 'cactus'); let broke = 0; const stop = () => !!(shouldStop && shouldStop())
  const filling = emptyPots(bot).length > 0 || farm().pots.length < POTS
  const list = farm().pots.filter(p => { const s = plantOn(bot, p); return s && s.h > 0 && !satOut(bot, p) && (all || s.flower || s.h >= (filling ? 2 : 3)) })
  for (const p of nearestNext(bot, list)) {
    if (stop()) break
    await reflex.waitClear()
    const s = plantOn(bot, p); if (!s || !s.h) continue
    if (!await walkTo(bot, p, shouldStop) || !await act.dig(bot, { x: p.x, y: p.y + 1, z: p.z }, { allowZones: OWN, timeoutMs: 12000 })) { if (stop()) break; sitOut(bot, p); log('cactus', `the cactus at ${move.fmt(p)} would not be cut - left till tomorrow`); continue }
    broke += s.h
    await move.sleep(400) // (the rest of it pops off a tick after the foot)
    await act.collectDrops(bot, { radius: 5, maxMs: 6000, only: e => { try { return e.getDroppedItem().name === 'cactus' } catch { return false } } }).catch(() => 0)
    if (!all && !stop() && inv.has(bot, 'cactus')) await put(bot, p)
    else save(f => { const q = f.pots.find(o => key(o) === key(p)); if (q) q.planted = false })
  }
  const got = inv.count(bot, 'cactus') - had
  if (broke) log('cactus', `cut ${broke} cactus at the foot; ${got >= 0 ? '+' : ''}${got} in the pack after planting again, ${standing(bot).length} plants stand`)
  return broke
}
// a cactus on a pot's sand
async function put (bot, p) {
  if (!SAND.test(nameAt(bot, p, 0) || '') || !clearOver(bot, p)) return false
  const c = { x: p.x, y: p.y + 1, z: p.z }
  if (!await act.place(bot, c, 'cactus', { faceHint: [[0, -1, 0]], allowZones: OWN })) return false
  await move.sleep(300)
  const ok = nameAt(bot, p, 1) === 'cactus'
  save(f => { const q = f.pots.find(o => key(o) === key(p)); if (q) q.planted = ok })
  return ok
}
// The seed in the pack put in the ground: the pots that stand empty first, then new ones, a sand each. How many
async function plant (bot, { need = 0, shouldStop } = {}) {
  const stop = () => !!(shouldStop && shouldStop()); let planted = 0
  await lookForSites(bot)
  { // (forgotten: a pot whose sand is gone)
    const gone = farm().pots.filter(p => { const n = nameAt(bot, p, 0); return n != null && !SAND.test(n) })
    if (gone.length) { log('cactus', `forgot ${gone.length} pot(s) - no sand there now`); save(f => { f.pots = f.pots.filter(p => !gone.some(q => key(q) === key(p))) }); applyZones() }
  }
  // (THE POTS THAT STAND, then the new ones, each by the nearest: a new one takes a sand, and with the sand out the round ends - mixed, pots with theirs in were left empty; audit 368)
  const empty = emptyPots(bot); const fresh = newSites(bot).slice(0, Math.max(0, potsWanted(need) - farm().pots.length))
  const todo = function * () { yield * nearestNext(bot, empty); yield * nearestNext(bot, fresh) }
  for (const p of todo()) {
    if (stop() || !inv.has(bot, 'cactus')) break
    await reflex.waitClear()
    if (!await walkTo(bot, p, shouldStop)) { if (stop()) break; sitOut(bot, p); continue }
    if (!SAND.test(nameAt(bot, p, 0) || '')) {
      const sand = ['sand', 'red_sand'].find(n => inv.has(bot, n)); if (!sand) break
      if (!siteOK(bot, p)) continue
      // (on the record before it is laid: a pass cut short leaves no sand nobody knows)
      save(f => { if (!f.pots.some(q => key(q) === key(p))) f.pots.push({ x: p.x, y: p.y, z: p.z, planted: false }) }); applyZones()
      if (!await act.place(bot, p, sand, { faceHint: [[0, -1, 0]], allowZones: OWN })) {
        if (nameAt(bot, p, 0) != null && !SAND.test(nameAt(bot, p, 0))) { save(f => { f.pots = f.pots.filter(q => key(q) !== key(p)) }); applyZones() }
        if (stop()) break
        sitOut(bot, p); log('cactus', `no sand could be laid at ${move.fmt(p)} - left till tomorrow`); continue
      }
    }
    if (await put(bot, p)) planted++
    else { if (stop()) break; sitOut(bot, p); log('cactus', `the pot at ${move.fmt(p)} took no cactus - left till tomorrow`) }
  }
  if (planted) log('cactus', `planted ${planted} cactus by home (${standing(bot).length} of ${potsWanted(need)} stand)`)
  return planted
}
// The farm taken up: the plants, then the sand, the record with them
async function clear (bot, { shouldStop } = {}) {
  const stop = () => !!(shouldStop && shouldStop()); let n = 0
  if (standing(bot).length) await cut(bot, { all: true, shouldStop })
  for (const p of nearestNext(bot, farm().pots)) {
    if (stop()) break
    await reflex.waitClear()
    const name = nameAt(bot, p, 0)
    if (name != null && !SAND.test(name)) { save(f => { f.pots = f.pots.filter(q => key(q) !== key(p)) }); continue }
    if (nameAt(bot, p, 1) === 'cactus') continue
    if (!await walkTo(bot, p, shouldStop) || !await act.dig(bot, p, { allowZones: OWN, timeoutMs: 12000 })) { if (stop()) break; sitOut(bot, p); continue }
    n++; save(f => { f.pots = f.pots.filter(q => key(q) !== key(p)) })
  }
  await act.collectDrops(bot, { radius: 16, maxMs: 12000, only: e => { try { return /^(red_)?sand$|^cactus$/.test(e.getDroppedItem().name) } catch { return false } } }).catch(() => 0)
  applyZones()
  log('cactus', `took up ${n} pot(s) of the cactus farm, ${farm().pots.length} left`)
  return n
}
function applyZones () { move.setZones('cactus', farm().pots.map(p => ({ x1: p.x - 1, x2: p.x + 1, y1: p.y - 1, y2: p.y + 4, z1: p.z - 1, z2: p.z + 1 }))) }
module.exports = { sums, spare, work, cut, plant, clear, seedKeep, grows, applyZones, potsWanted, POTS }
