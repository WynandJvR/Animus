'use strict'
// THE CLIMATE OF COUNTRY NEVER SEEN, told from the land seen. The world lays its biomes out by one smooth temperature field, five bands from the frozen (0) to
// the hot (4), and what is seen fixes it for a thousand blocks round: 2000 off, half of it is still told. Lead by lead - the land nearest the wanted climate,
// each spot by itself - the search for a desert went west from the jungles into birch and dark forest for three expeditions, cooler with every hop, 2026-12-23/24
const BANDS = [
  // (the seas are laid out by the same field)
  [/frozen_ocean$/, [0]], [/cold_ocean$/, [1]], [/lukewarm_ocean$/, [3]], [/warm_ocean$/, [4]], [/ocean$/, [2]],
  [/^(snowy_|frozen_|ice_)/, [0]], [/^grove$/, [0, 1, 2]], [/^mangrove_swamp$/, [3, 4]], [/^windswept_savanna$/, [2, 3, 4]], [/^(flower_forest|sunflower_plains|birch_forest|old_growth_birch_forest)$/, [2]], [/taiga/, [0, 1]], [/windswept_(hills|gravelly_hills|forest)/, [0, 1, 2]], [/^(meadow|cherry_grove)$/, [1, 2]],
  [/^(plains|swamp)$/, [1, 2]], [/^dappled_forest$/, [1]], [/^(dark_forest|pale_garden)$/, [2]], [/^forest$/, [1, 2, 3]], [/savanna|jungle/, [3]], [/^desert$|badlands/, [4]]
]
const bandsOf = n => { const b = BANDS.find(([re]) => re.test(n)); return b ? b[1] : [2] } // (one not listed: the middle)
// (no climate of their own to tell: water's edges, bare rock and caves)
const NO_CLIMATE = /river|beach|shore|peaks|slopes|caves|deep_dark/
const EDGE = [-0.9, -0.45, -0.15, 0.2, 0.55, 1] // (the bands' limits in the field; the outer two where it seldom goes further)
const SD = 0.365; const REACH = 2050 // (the field's spread, and how far it hangs together: correlation exp(-(d/REACH)^2), measured on made worlds of its octaves, 4096 and 1024 blocks)
const GRID = 384 // (one reading a square of it: neighbours say the same)
// THE LIE OF THE LAND, a second field of the same make over half the distance: how worn down it is, from the peaks (-1) to the flats (1). A swamp lies on the flattest ground alone,
// 1 block of the world in 100, and by the temperature alone a lead beside a range of peaks ranked with any other: 13 leads, no swamp, 2026-12-24. [land, mean, spread] of the lands
// that tell of it, measured on made worlds of vanilla's own table and octaves (2048 and 1024 blocks); the woods and the plains grow on any
const LIE = [
  [/^(jagged|frozen|stony)_peaks$/, -0.56, 0.15], [/^(snowy_slopes|grove)$/, -0.52, 0.13], [/^stony_shore$/, -0.41, 0.15], [/^savanna_plateau$/, -0.3, 0.2],
  [/^(meadow|cherry_grove|pale_garden)$/, -0.23, 0.15], [/badlands$/, -0.23, 0.19], [/^windswept_/, 0.5, 0.05], [/swamp$/, 0.67, 0.1]
]
const LIE_SD = 0.312; const LIE_REACH = 970
// (what a land asks of it, [from, to]: one not listed asks nothing)
const LIE_WANTS = [[/swamp$/, [0.55, Infinity]], [/^windswept_/, [0.45, 0.55]], [/^(snowy_slopes|grove)$|_peaks$/, [-Infinity, -0.375]], [/^(meadow|cherry_grove|pale_garden|savanna_plateau)$/, [-0.78, 0.05]]]
const lieOf = n => { const w = LIE_WANTS.find(([re]) => re.test(n)); return w ? w[1] : null }
const tellsLie = n => LIE.some(([re]) => re.test(n))
function bandReading (bands) { const lo = EDGE[Math.min(...bands)]; const hi = EDGE[Math.max(...bands) + 1]; return { m: (lo + hi) / 2, s: (hi - lo) / Math.sqrt(12) } }
const phi = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const p = 0.39894228 * Math.exp(-z * z / 2) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return z > 0 ? 1 - p : p }

// The field from readings [{x, z, m, s}]: at(x, z) -> {m, s}, its mean there and how sure
function field (obs, { sd = SD, reach = REACH } = {}) {
  const n = obs.length; const V = sd * sd; const L = Array.from({ length: n }, () => new Float64Array(n))
  const cov = (dx, dz) => V * Math.exp(-(dx * dx + dz * dz) / (reach * reach))
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = cov(obs[i].x - obs[j].x, obs[i].z - obs[j].z) + (i === j ? obs[i].s * obs[i].s : 0)
      for (let q = 0; q < j; q++) s -= L[i][q] * L[j][q]
      L[i][j] = i === j ? Math.sqrt(Math.max(s, 1e-9)) : s / L[j][j]
    }
  }
  const y = new Float64Array(n); for (let i = 0; i < n; i++) { let s = obs[i].m; for (let q = 0; q < i; q++) s -= L[i][q] * y[q]; y[i] = s / L[i][i] }
  const v = new Float64Array(n)
  return (x, z) => {
    let m = 0; let r = V
    for (let i = 0; i < n; i++) { let s = cov(obs[i].x - x, obs[i].z - z); for (let q = 0; q < i; q++) s -= L[i][q] * v[q]; v[i] = s / L[i][i]; m += v[i] * y[i]; r -= v[i] * v[i] }
    return { m, s: Math.sqrt(Math.max(r, 1e-6)) }
  }
}
// The readings out of the lands on record: [name, x, z] each
// (never more than MOST of them: the reckoning grows with their square, 0.1 s at 400 and half a second at 800, in one piece - a map grown past it is read in bigger squares)
const MOST = 160
function readings (lands, grid = GRID, tell = n => NO_CLIMATE.test(n) ? null : bandReading(bandsOf(n))) {
  const sq = {}
  for (const [n, x, z] of lands) {
    const t = tell(n); if (!t) continue
    const { m, s } = t; const k = Math.floor(x / grid) + ',' + Math.floor(z / grid); const w = 1 / (s * s)
    const o = sq[k] || (sq[k] = { x: 0, z: 0, n: 0, w: 0, mw: 0, s: Infinity }); o.x += x; o.z += z; o.n++; o.w += w; o.mw += m * w; o.s = Math.min(o.s, s)
  }
  if (Object.keys(sq).length > MOST) return readings(lands, grid * 1.25, tell)
  return Object.values(sq).map(o => ({ x: o.x / o.n, z: o.z / o.n, m: o.mw / o.w, s: o.s * 1.2 }))
}
let last = null // (the field of the last asking: the same lands give the same one)
function fieldOf (lands) { const key = lands.length + '|' + lands.slice(-3).join(';'); if (!last || last.key !== key) last = { key, at: field(readings(lands)) }; return last.at }
// The same of the lie of the land, from the lands that tell of it
const lieReading = n => { const t = LIE.find(([re]) => re.test(n)); return t ? { m: t[1], s: t[2] } : null }
let lastLie = null
function lieField (lands) { const signs = lands.filter(([n]) => tellsLie(n)); const key = signs.length + '|' + signs.slice(-3).join(';'); if (!lastLie || lastLie.key !== key) lastLie = { key, at: field(readings(signs, 256, lieReading), { sd: LIE_SD, reach: LIE_REACH }) }; return lastLie.at }
// (a hair over nothing: the readings are a guess, and with no better lead a poor one is walked still)
function lieChance (at, x, z, [lo, hi]) { const t = at(x, z); return Math.max(0, (hi === Infinity ? 1 : phi((hi - t.m) / t.s)) - (lo === -Infinity ? 0 : phi((lo - t.m) / t.s))) + 0.002 }
// THE LANDS WANTED, as [bands, lie] to ask after: those that ask nothing of the lie together, the others by what they ask
function wants (names) {
  const by = new Map()
  for (const n of names) { const lie = lieOf(n); const k = String(lie); const o = by.get(k) || { bands: new Set(), lie }; bandsOf(n).forEach(b => o.bands.add(b)); by.set(k, o) }
  return [...by.values()].map(o => ({ bands: [...o.bands], lie: o.lie }))
}
// The chance that the field at (x, z) lies in one of `bands`
function chance (at, x, z, bands) {
  const t = at(x, z); let p = 0
  for (const b of new Set(bands)) p += (b === 4 ? 1 : phi((EDGE[b + 1] - t.m) / t.s)) - (b === 0 ? 0 : phi((EDGE[b] - t.m) / t.s))
  return Math.max(0, p)
}
module.exports = { wants, lieField, lieChance, tellsLie, BANDS, bandsOf, NO_CLIMATE, GRID, readings, field, fieldOf, chance }
