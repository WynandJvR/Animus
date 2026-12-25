'use strict'
// WHAT MY OWN HAND SET DOWN, block by block: torches, tables, chests, doors - every sign of a player's hand (foreign.MARK_RE), whatever ground it
// stands on. foreign.ownMarks answers another question (is this SOMEONE ELSE'S place?) and skips all ground that is ours by area - so round home and
// the castle nothing could say who set one torch or one table, 2026-12-25; and the field tables were known to the running program only: after a
// restart, or once their ground was out of sight, each stood there for good.
// A RECORD, NOT AN ORDER: nothing is taken because it stands in here. Its one reader that takes is craft.packUpTables, by its own rule.
// Left out: the build's own cells (the design names them) and the lights in the mine (its box tells: inMine).
// An entry goes when its block does, the moment I see it. What happens out of my sight is read when the ground comes back into it - and there the same
// block back in the same cell, mine broken and another's set, cannot be told apart.
const mem = require('./memory')
const world = require('./world')
const { log } = require('./log')

const MAX = 1500
const LIGHT_RE = /torch$|lantern$/
const KINDS = { c: 'carved', s: 'stopgap' } // (a table in a gap dug for it, in its shelter's wall; one put down because the table there had no way to it)
const k = p => `${p.x},${p.y},${p.z}`
const cell = p => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
// kept in the file as short lines, 'x,y,z name[ kind]', oldest first
const list = new Map((mem.get().handSet || []).map(l => { const [c, name, kind] = String(l).split(' '); const [x, y, z] = c.split(',').map(Number); return [c, { x, y, z, name, kind: kind || '' }] }))
let dirty = false
function save () { if (!dirty) return; dirty = false; mem.set('handSet', [...list].map(([c, e]) => `${c} ${e.name}${e.kind ? ' ' + e.kind : ''}`)) }

const overworld = bot => !(bot.game && bot.game.dimension && !/overworld$/.test(bot.game.dimension)) // (the same numbers in another world are other cells)
function inMine (p) { try { const b = require('./mining').mineBox(mem.get().mine); return !!b && p.x >= b.x1 - 4 && p.x <= b.x2 + 4 && p.y >= b.y1 - 4 && p.y <= b.y2 + 4 && p.z >= b.z1 - 4 && p.z <= b.z2 + 4 } catch { return false } }
function inDesign (p) { try { const j = require('./build').getJob(); return !!(j && j.index && j.index.has(k(p))) } catch { return false } }

// one set down just now, by its name in the world. (kind: craft's own word for a table)
function note (bot, p, name, kind = '') {
  if (!p || !name || !require('./foreign').MARK_RE.test(name) || !overworld(bot)) return
  const q = cell(p); const c = k(q); const was = list.get(c)
  if (was && was.name === name && (was.kind === kind || !kind)) return
  if (!was && (inDesign(q) || (LIGHT_RE.test(name) && inMine(q)))) return
  list.delete(c); list.set(c, { ...q, name, kind })
  // (full: the oldest light goes first, a table is what somebody comes back for)
  while (list.size > MAX) { let out = null; for (const [c0, e] of list) if (LIGHT_RE.test(e.name)) { out = c0; break } list.delete(out || list.keys().next().value) }
  dirty = true; save()
}
const has = p => list.has(k(cell(p)))
// the tables I set, with their kind
function tables () { const l = []; for (const e of list.values()) if (e.name === 'crafting_table') l.push({ x: e.x, y: e.y, z: e.z, kind: KINDS[e.kind] || '' }); return l }

// the ground in sight read again: an entry whose block is another now goes, one out of sight stays (no block there is no word on it)
function prune (bot, of = () => true) {
  if (!list.size || !overworld(bot)) return 0
  let n = 0
  for (const [c, e] of list) { if (!of(e.x, e.z)) continue; const b = world.at(bot, e.x, e.y, e.z); if (b && b.name !== e.name) { list.delete(c); n++ } }
  if (n) { dirty = true; save(); log('hand', `${n} block${n > 1 ? 's' : ''} I had set down ${n > 1 ? 'are' : 'is'} gone since I last looked - off the record`) }
  return n
}
let listening = null
function install (bot) {
  if (listening === bot) return
  listening = bot
  prune(bot)
  bot.on('chunkColumnLoad', c => { if (c && list.size) prune(bot, (x, z) => x >= c.x && x < c.x + 16 && z >= c.z && z < c.z + 16) })
  bot.on('blockUpdate', (o, n) => {
    if (!list.size) return
    const p = (n && n.position) || (o && o.position); if (!p || !n) return // (no block: its ground went out of sight)
    const c = k(p); const e = list.get(c); if (e && n.name !== e.name && overworld(bot)) { list.delete(c); dirty = true; save() }
  })
}

// SOMEBODY ELSE'S HAND BY IT: a sign of one within r that no record of mine names. An old table of mine may stand in what a player has built round it
// since. The name of it, '?' where the ground is not all in sight, null when there is none
function strangerBy (bot, p, r = 3) {
  const m = mem.get(); const mark = require('./foreign').MARK_RE; const own = new Set(m.ownMarks || [])
  const same = (q, x, y, z) => !!q && q.x === x && q.y === y && q.z === z
  const lists = [m.chestsPlaced, m.bedsPlaced]; for (const r of [m, ...Object.values(m.bases || {})]) if (r) lists.push(r.tables, r.furnaces, r.chests, r.bed ? [r.bed] : [])
  // (my own field - tilled with the hoe, no block of it set by hand - and what stands in my own house: on no list, and a sign all the same)
  const tilled = new Set(((m.farm && m.farm.cells) || []).map(q => `${q.x},${q.z}`)); const hb = m.hut && m.hut.box
  const mine = (n, q) => (n === 'farmland' && tilled.has(`${q.x},${q.z}`)) || (!!hb && q.x >= hb.x1 && q.x <= hb.x2 && q.z >= hb.z1 && q.z <= hb.z2 && q.y >= hb.y1 && q.y <= hb.y2)
  for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
    const x = p.x + dx; const y = p.y + dy; const z = p.z + dz; if (!dx && !dy && !dz) continue
    const b = world.at(bot, x, y, z); if (!b) return '?'
    if (!mark.test(b.name)) continue
    const q = { x, y, z }; const c = k(q)
    if (list.has(c) || own.has(c) || lists.some(l => (l || []).some(o => same(o, x, y, z))) || inDesign(q) || mine(b.name, q) || (LIGHT_RE.test(b.name) && inMine(q))) continue
    return `${b.name} at ${c}`
  }
  return null
}

module.exports = { note, has, tables, prune, install, strangerBy, inMine, MAX }
