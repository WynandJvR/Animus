'use strict'
// THE ONE FIGHT-OR-RUN RECKONING (pure): attack first. Every foe about is weighed at once - what the fight costs with them cut down one after the
// other in the best order, against what running costs - and the side taken is held till the sum clearly turns. The rules it stands before
// were each right alone and by turns wrong together: fight, cover, fight, cover from one skeleton, 18 hp to 11, a creeper for the rest
// (2026-12-23 18:13); ten deaths that day, most of them with the back turned.
// hp: a foe's health; dps: what it costs an unarmoured body that fights it at sword's length (a miss, a knock-back counted in), hard difficulty.
const FOES = {
  zombie: { hp: 20, dps: 1.6 }, husk: { hp: 20, dps: 1.6 }, zombie_villager: { hp: 20, dps: 1.6 }, drowned: { hp: 20, dps: 1.8 },
  // (a cave spider's bite is the spider's and its POISON on top, a point every 1.25s past the last bite: 7s of it, 15 on hard, none on easy; one dose however many bite)
  spider: { hp: 16, dps: 1.4 }, cave_spider: { hp: 12, dps: 1.4, poison: 0.8 }, silverfish: { hp: 8, dps: 0.6 }, endermite: { hp: 8, dps: 0.8 }, slime: { hp: 16, dps: 1 },
  skeleton: { hp: 20, dps: 1.5, bow: true }, stray: { hp: 20, dps: 1.8, bow: true }, bogged: { hp: 16, dps: 1.8, bow: true }, parched: { hp: 16, dps: 1.8, bow: true }, pillager: { hp: 24, dps: 1.2, bow: true },
  // (26 hp and what it drinks back while it is cut down; its potions ask nothing of armour or shield. Close is where it dies: 20 hp to 11
  //  running from one that stood 2 blocks off, the sword never swung, 2026-12-23 18:45)
  witch: { hp: 34, dps: 2.2, bow: true, magic: true, reach: 10 },
  // (a thrown trident: 8 on normal, 12 on hard, a throw every 2s; it stands where it is and lets us come - swum at, 2 blocks a second)
  trident_drowned: { hp: 22, dps: 0, hit: { peaceful: 0, easy: 5, normal: 8, hard: 12 }, every: 2, bow: true, reach: 24 },
  creeper: { hp: 20, dps: 0, once: 2 }
}
const HARD = { peaceful: 0, easy: 0.5, normal: 0.7, hard: 1 }
const POISON_SECS = { peaceful: 0, easy: 0, normal: 7, hard: 15 }
const RUN_SECS = 7; const HIDE_SECS = 2 // (in a bow's sight: out of its range at a sprint; a step out of its sight to be had)
const SWIM = 1.8 // (blocks a second, afloat)
const SPARE = 4.5 // (a hit to spare)
const known = name => !!FOES[name]
// aside: those that hit us and that no way leads to (the caller's word): they shoot for as long as the fight lasts, and nothing ends that
// foes: [{ id, name, d }]; dmg, coolMs: the blade's; pts: armour; open: is there a way to run; hidden: one out of sight -> { left, run, first } | null (one of them is not in the table)
function weigh ({ hp, foes, dmg, coolMs, pts = 0, shield = false, difficulty = 'hard', open = true, hidden = false, wet = false, bank = null, aside = [] }) {
  if (!foes.length || foes.some(f => !known(f.name))) return null
  aside = aside.filter(f => known(f.name))
  const hard = HARD[difficulty] == null ? 1 : HARD[difficulty]; const cut = (1 - Math.min(20, pts) / 25) * hard
  // (one that bites is kept at the blade's length and hardly lands; from two the step back is a step to the other)
  const biters = foes.filter(f => !FOES[f.name].bow && f.name !== 'creeper').length
  // (one big hit goes through armour that turns small ones: the game's own sum)
  const big = f => { const h = FOES[f.name].hit[difficulty] || FOES[f.name].hit[difficulty == null ? 'hard' : 'peaceful'] || 0; return h * (1 - Math.min(20, Math.max(pts / 5, pts - h / 2)) / 25) / FOES[f.name].every }
  const rate = f => FOES[f.name].hit ? big(f) : FOES[f.name].magic ? FOES[f.name].dps * hard : FOES[f.name].dps * cut * (FOES[f.name].bow ? 1 : biters < 2 ? 0.5 : 1) // (no shield in it: raised, it walks at a fifth of the pace - battleTick keeps it down)
  // (the best order is sought among the nearest five; the rest shoot and bite meanwhile and are cut down after them. Left out, eight pillagers were weighed as five: "run", 1.4s later
  //  "fight", hp 20 to 5, 2026-12-25 00:10)
  const byD = foes.slice().sort((a, b) => a.d - b.d); const pack = byD.slice(0, 5); const rest5 = byD.slice(5)
  const drain = aside.reduce((a, f) => a + rate(f), 0); const drain5 = drain + rest5.reduce((a, f) => a + rate(f), 0)
  const secs = f => Math.max(0, f.d - 3) / (wet || f.wet ? SWIM : 5) + Math.ceil(FOES[f.name].hp / dmg) * coolMs / 1000
  let best = null
  const go = (rest, lost, first) => {
    if (!rest.length) { if (!best || lost < best.lost) best = { lost, first }; return }
    if (best && lost >= best.lost) return
    for (const f of rest) go(rest.filter(q => q !== f), lost + secs(f) * rest.reduce((a, q) => a + rate(q), drain5) + (FOES[f.name].once || 0) * cut, first || f)
  }
  go(pack, 0, null)
  rest5.forEach((f, i) => { best.lost += secs(f) * rest5.slice(i).reduce((a, q) => a + rate(q), drain) + (FOES[f.name].once || 0) * cut })
  // (from a trident it is the time in the water that costs, then two seconds more; a throw in three misses at that range)
  const spear = foes.filter(f => FOES[f.name].hit).reduce((a, f) => a + big(f), 0) * 0.65 * ((bank || 0) / SWIM + 2)
  const bows = foes.concat(aside).filter(f => FOES[f.name].bow && !FOES[f.name].hit).reduce((a, f) => a + FOES[f.name].dps * 1.3 * (FOES[f.name].magic ? hard : cut), 0) // (the back turned, no shield to it)
  const feet = foes.filter(f => !FOES[f.name].bow && f.d < 3).reduce((a, f) => a + FOES[f.name].dps * cut, 0)
  // (poison never takes the last point: it is what else bites that kills)
  const sick = left => { const p = foes.find(f => FOES[f.name].poison); if (!p) return left; const s = POISON_SECS[difficulty] == null ? POISON_SECS.hard : POISON_SECS[difficulty]; return left <= 1 ? left : Math.max(1, left - FOES[p.name].poison * s) }
  return { left: sick(hp - best.lost), run: (foes.some(f => FOES[f.name].poison && f.d < 3) ? sick : x => x)(hp - spear - bows * (hidden ? HIDE_SECS : RUN_SECS) - feet * (open ? 1 : best.lost / 2 + 2)), first: best.first, spear: spear > 0 }
}
// was: the side held (null: none). A fight begun is broken off only when it is lost AND running saves clearly more
function decide (w, was = null) {
  if (!w) return null
  // (a trident's fight that is lost is not begun, whatever the run costs: 15 of 32 got away by the bank where 1 won it. Begun, it is not turned from half way: the swim back costs more)
  if (w.spear && was !== 'fight' && w.left < 1) return 'run'
  if (was === 'fight') return w.left <= 0 && w.run > w.left + 4 ? 'run' : 'fight'
  if (was === 'run') return w.left >= SPARE + 3 || w.left > w.run + 2 ? 'fight' : 'run'
  return w.left >= SPARE || w.left >= w.run ? 'fight' : 'run'
}
// THE FEET (pure): f/b forward or back, s -1/0/1 sideways. A foe that bites is held at the blade's length: its reach is ~2, ours 3
function feet ({ name, d, sinceSwing }) {
  if (name === 'creeper') return { f: d > 2.9 && sinceSwing > 450, b: d < 4.5 && sinceSwing <= 450, s: 0 }
  if ((FOES[name] || {}).bow) return { f: d > 2.2, b: false, s: 0 } // (STRAIGHT IN: a zigzag was hit as often and took twice as long - at hp 12, 14 of 50 won, straight 50 of 50; audit)
  return { f: d > 2.9, b: d < 2.5, s: 0 }
}
// HOW HARD THE SERVER HITS, from its own word: since 26 the packet says it by name ('normal') and the library looks the name up by number - undefined, at each of 71 logins, and every
// sum above, the hurt line with them, was done for hard, 2026-12-24. Set after the library's own listener has run
function learnDifficulty (bot, say) {
  let told = null
  bot._client.on('difficulty', p => {
    const d = p && p.difficulty; if (!(d in HARD)) return
    setImmediate(() => { if (!bot.game) return; if (say && told !== d) say(d); told = d; bot.game.difficulty = d })
  })
}
module.exports = { learnDifficulty, weigh, decide, feet, known, FOES, SPARE }
