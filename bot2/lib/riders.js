'use strict'
// RIDERS - a mob on a mount is where its mount is.
// The server sends the way of the mount alone; the rider's own place is the client's to work out. mineflayer notes who rides whom and leaves the rider standing where it
// was last told of: a zombie struck the bot dead at arm's length, hit after hit, while its record had no hostile nearer than 14.5b - the fight row saw nobody to answer,
// hp 13 -> 0 in 9s beside the bed it had just laid, 2026-12-24 00:10. (That one was mounted: INFERRED, nothing logged it - the second rule below holds whatever the cause.)
const { log } = require('./log')
// (WHERE A RIDER'S FEET ARE: the seat is near the mount's top, and a mob sits 0.7 down into it - 0.7 up on a horse, 1.4 on a camel, on the ground on a spider or a chicken. By
//  0.75 of the height the horseman's feet read 1.2 up; from memory of vanilla's own numbers; audit)
const seatOf = v => Math.max(0, (v.height || 1) * 0.9 - 0.7)
// (whose harm comes from afar with no arrow between, cause and source both itself: the guardian's beam to 15b, a warden's boom, a creeper's blast - moved to our side a guardian
//  over the water would have been fought on the bank; audit)
const FAR_RE = /^(guardian|elder_guardian|warden|creeper|ender_dragon|wither)$/
const REACH = 6 // no mob's own blow comes from further (a spear's is the longest)
const AT_ARM = 1.5
const DOUBT = 2.5 // a record once found wrong is a guess till the server says a place outright: each further blow puts it back at arm's length from here on (knocked 3b away the bot
//  struck at the empty cell the first blow had named and stood there bitten: two such zombies, 10 deaths of 12 in the arena; audit)

function install (bot) {
  const riders = new Map() // mount's id -> [ids on it], the server's own last list (mineflayer never clears one that got off)
  const seat = (v, depth = 0) => {
    const ids = v && riders.get(v.id)
    if (!ids || !v.position || !bot.entities || depth > 3) return
    for (const id of ids) {
      const e = bot.entities[id]
      if (!e || e === bot.entity || e === v || !e.position) continue // (our own body on a mount is the boat's business)
      e.position.set(v.position.x, v.position.y + seatOf(v), v.position.z)
      seat(e, depth + 1)
    }
  }
  bot._client.on('set_passengers', p => {
    if (p.passengers && p.passengers.length) riders.set(p.entityId, p.passengers.slice()); else riders.delete(p.entityId)
    seat((bot.entities || {})[p.entityId])
  })
  bot.on('entityMoved', e => { if (e && riders.has(e.id)) seat(e) })
  const doubted = new Set() // ids whose record we moved ourselves (relative moves go on from our guess: only a whole position clears it)
  for (const n of ['sync_entity_position', 'entity_teleport', 'spawn_entity']) bot._client.on(n, p => { if (p) doubted.delete(p.entityId) })
  bot.on('entityGone', e => { if (e) { riders.delete(e.id); doubted.delete(e.id) } })
  bot._client.on('login', () => { riders.clear(); doubted.clear() })

  // A BLOW COMES FROM ARM'S LENGTH: the server names who struck us and that it was its own hand (cause and direct source the same - an arrow is not). On our record
  // further off than any arm, the record is wrong, not the server: the mob is put beside us, on the side it was known on, and the rows that answer mobs see it
  bot._client.on('damage_event', p => {
    if (!bot.entity || p.entityId !== bot.entity.id || !(p.sourceCauseId > 0) || p.sourceCauseId !== p.sourceDirectId) return
    const e = bot.entities[p.sourceCauseId - 1]
    if (!e || e === bot.entity || !e.position || e.type === 'player' || !e.name || FAR_RE.test(e.name)) return
    const me = bot.entity.position; const d = e.position.distanceTo(me)
    const again = doubted.has(e.id)
    if (!(d > (again ? DOUBT : REACH))) return
    const dx = e.position.x - me.x; const dz = e.position.z - me.z; const l = Math.hypot(dx, dz) || 1
    const v = [...riders].find(([, ids]) => ids.includes(e.id))
    doubted.add(e.id)
    if (!again) log('body', `struck by a ${e.name} that stands ${d.toFixed(1)}b off on my record${v ? ' (riding a ' + ((bot.entities[v[0]] || {}).name || '?') + ')' : ''} - it is beside me`)
    e.position.set(me.x + dx / l * AT_ARM, me.y, me.z + dz / l * AT_ARM)
  })
}
module.exports = { install }
