export type Team = 0 | 1
export type Disc = { id: number; x: number; z: number; kind: 'ivory' | 'ebony' | 'queen' }
export type Shot = { position: number; angle: number; power: number }
export type Frame = { discs: Disc[]; striker: { x: number; z: number } | null }
export type Contact = { kind: 'coin' | 'rail' | 'pocket'; time: number; strength: number }
type PocketDrop = Pick<Disc, 'id' | 'x' | 'z'> & { time: number }
export type PocketMoment = PocketDrop & { at: number }
export type CarromTimeline = {
  duration: number
  pockets: PocketMoment[]
  slowdowns: { start: number; end: number; at: number }[]
}
export type CarromGame = {
  discs: Disc[]; turn: number; count: 2 | 4; scores: [number, number]; queen: Team | null
  cover: Team | null; winner: Team | null; shotNumber: number; note: string
}

export const BOARD_EDGE = 3.55
export const BASELINE = 2.68
export const POCKET = 3.19
export const FRAME_MS = 32
const coinRadius = .207
const strikerRadius = .255
const maxSteps = 360
const slowRate = 3.2
const holdTime = 780

export function atPresentationTime(physics: number, slowdowns: CarromTimeline['slowdowns']) {
  let delay = 0
  for (const { start, end } of slowdowns) {
    if (physics <= start) break
    delay += (Math.min(physics, end) - start) * (slowRate - 1)
    if (physics > end) delay += holdTime
  }
  return physics + delay
}

export function atPhysicsTime(visual: number, slowdowns: CarromTimeline['slowdowns']) {
  let delay = 0
  for (const { start, end, at } of slowdowns) {
    if (visual < at) break
    const slowed = (end - start) * slowRate
    if (visual < at + slowed) return start + (visual - at) / slowRate
    if (visual < at + slowed + holdTime) return end
    delay += (end - start) * (slowRate - 1) + holdTime
  }
  return visual - delay
}

function shotTimeline(duration: number, drops: PocketDrop[]): CarromTimeline {
  const slowdowns: CarromTimeline['slowdowns'] = []
  for (const drop of drops) {
    const start = Math.max(0, drop.time - 104), end = Math.min(duration, drop.time + 48)
    const previous = slowdowns[slowdowns.length - 1]
    if (previous && start <= previous.end) previous.end = end
    else slowdowns.push({ start, end, at: atPresentationTime(start, slowdowns) })
  }
  const pockets = drops.map(drop => ({ ...drop, at: atPresentationTime(drop.time, slowdowns) }))
  const total = slowdowns.length
    ? Math.max(atPresentationTime(duration, slowdowns), atPresentationTime(slowdowns[slowdowns.length - 1].end, slowdowns) + holdTime)
    : duration
  return { duration: Math.ceil(total), slowdowns, pockets }
}

export function startCarrom(count: 2 | 4): CarromGame {
  const discs: Disc[] = [{ id: 0, kind: 'queen', x: 0, z: 0 }]
  for (let id = 1; id <= 18; id++) {
    const inner = id <= 6
    const angle = (inner ? (id - 1) / 6 : (id - 7) / 12) * Math.PI * 2
    const radius = inner ? .44 : .885
    discs.push({ id, kind: id % 2 ? 'ivory' : 'ebony', x: Math.sin(angle) * radius, z: Math.cos(angle) * radius })
  }
  return { discs, turn: 0, count, scores: [0, 0], queen: null, cover: null, winner: null, shotNumber: 0, note: '' }
}

export const teamOf = (seat: number): Team => seat % 2 === 0 ? 0 : 1
export const seatAngle = (seat: number) => [0, Math.PI, Math.PI / 2, -Math.PI / 2][seat] ?? 0

export function localToBoard(x: number, z: number, seat: number) {
  const angle = seatAngle(seat)
  return { x: x * Math.cos(angle) + z * Math.sin(angle), z: z * Math.cos(angle) - x * Math.sin(angle) }
}

export function validShot(shot: unknown): shot is Shot {
  if (!shot || typeof shot !== 'object') return false
  const { position, angle, power } = shot as Shot
  return Number.isFinite(position) && Math.abs(position) <= 2
    && Number.isFinite(angle) && Math.abs(angle) <= 1.22
    && Number.isFinite(power) && power >= .18 && power <= 1
}

export function canPlaceStriker(discs: Disc[], seat: number, position: number) {
  const point = localToBoard(position, BASELINE, seat)
  return discs.every(disc => Math.hypot(disc.x - point.x, disc.z - point.z) >= coinRadius + strikerRadius + .007)
}

type Body = Disc & { vx: number; vz: number; r: number; mass: number; sunk: boolean }
const discData = ({ id, kind, x, z }: Body): Disc => ({ id, kind, x, z })

function returnCoin(discs: Disc[], kind: Disc['kind'], id: number) {
  const points = [{ x: 0, z: 0 }]
  for (let ring = 1; ring <= 5; ring++) {
    for (let i = 0; i < ring * 8; i++) {
      const a = i * Math.PI * 2 / (ring * 8)
      points.push({ x: Math.cos(a) * ring * .46, z: Math.sin(a) * ring * .46 })
    }
  }
  const free = points.find(p => discs.every(d => Math.hypot(p.x - d.x, p.z - d.z) >= .425))
  if (free) discs.push({ id, kind, ...free })
}

export function playCarromShot(game: CarromGame, shot: Shot, record = true) {
  if (game.winner !== null || !validShot(shot) || !canPlaceStriker(game.discs, game.turn, shot.position)) return null
  const seat = game.turn, team = teamOf(seat), rival = (1 - team) as Team
  const own = team === 0 ? 'ivory' : 'ebony'
  const start = localToBoard(shot.position, BASELINE, seat)
  const speed = 5.7 + 17.3 * shot.power
  const velocity = localToBoard(Math.sin(shot.angle) * speed, -Math.cos(shot.angle) * speed, seat)
  const striker: Body = { id: -1, kind: 'ivory', ...start, vx: velocity.x, vz: velocity.z, r: strikerRadius, mass: 1.55, sunk: false }
  const coins: Body[] = game.discs.map(d => ({ ...d, vx: 0, vz: 0, r: coinRadius, mass: 1, sunk: false }))
  const bodies = [...coins, striker]
  const sunk: Body[] = []
  const frames: Frame[] = []
  const contacts: Contact[] = []
  const drops: PocketDrop[] = []
  const lastContact: Partial<Record<Contact['kind'], Contact>> = {}
  function hear(kind: Contact['kind'], tick: number, speed: number) {
    if (!record || speed < .6) return
    const time = tick * FRAME_MS / 4
    const strength = Math.min(1, .24 + speed / 16)
    const previous = lastContact[kind]
    if (previous && time - previous.time < 58) {
      previous.strength = Math.max(previous.strength, strength)
      return
    }
    const event = { kind, time, strength }
    contacts.push(event)
    lastContact[kind] = event
  }
  const capture = () => frames.push({ discs: coins.filter(c => !c.sunk).map(discData), striker: striker.sunk ? null : { x: striker.x, z: striker.z } })
  if (record) capture()
  let steps = 0
  for (let tick = 1; tick <= maxSteps; tick++) {
    steps = tick
    for (const p of bodies) {
      if (p.sunk) continue
      p.x += p.vx * .008
      p.z += p.vz * .008
      if (Math.hypot(Math.abs(p.x) - POCKET, Math.abs(p.z) - POCKET) < .365) {
        hear('pocket', tick, 9)
        drops.push({ id: p.id, x: Math.sign(p.x) * POCKET, z: Math.sign(p.z) * POCKET, time: tick * FRAME_MS / 4 })
        p.sunk = true
        sunk.push(p)
        continue
      }
      const wall = BOARD_EDGE - p.r
      if (Math.abs(p.x) > wall) { hear('rail', tick, Math.abs(p.vx)); p.x = Math.sign(p.x) * wall; p.vx *= -.79 }
      if (Math.abs(p.z) > wall) { hear('rail', tick, Math.abs(p.vz)); p.z = Math.sign(p.z) * wall; p.vz *= -.79 }
      p.vx *= .980
      p.vz *= .980
      if (Math.hypot(p.vx, p.vz) < .045) { p.vx = 0; p.vz = 0 }
    }
    for (let i = 0; i < bodies.length; i++) {
      const a = bodies[i]
      if (a.sunk) continue
      for (let j = i + 1; j < bodies.length; j++) {
        const b = bodies[j]
        if (b.sunk) continue
        const dx = b.x - a.x, dz = b.z - a.z
        const d = Math.hypot(dx, dz), spacing = a.r + b.r
        if (d >= spacing) continue
        const nx = d < 1e-8 ? 1 : dx / d, nz = d < 1e-8 ? 0 : dz / d
        const correction = (spacing - d) / 2
        a.x -= nx * correction; a.z -= nz * correction
        b.x += nx * correction; b.z += nz * correction
        const relative = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz
        if (relative >= 0) continue
        hear('coin', tick, -relative)
        const impulse = -1.92 * relative / (1 / a.mass + 1 / b.mass)
        a.vx -= impulse * nx / a.mass; a.vz -= impulse * nz / a.mass
        b.vx += impulse * nx / b.mass; b.vz += impulse * nz / b.mass
      }
    }
    if (record && tick % 4 === 0) capture()
    if (bodies.every(p => p.sunk || (!p.vx && !p.vz))) break
  }
  if (record && steps % 4 !== 0) capture()

  const discs = coins.filter(c => !c.sunk).map(discData)
  const scores: [number, number] = [...game.scores]
  let queen = game.queen, cover: Team | null = null
  const ownCount = sunk.filter(p => p.id > 0 && p.kind === own).length
  const otherCount = sunk.filter(p => p.id > 0 && p.kind !== own).length
  scores[team] += ownCount
  scores[rival] += otherCount
  let note = ''
  if (striker.sunk) {
    if (scores[team] > 0) {
      const returned = startCarrom(game.count).discs.find(p => p.kind === own && !discs.some(d => d.id === p.id))
      if (returned) { returnCoin(discs, own, returned.id); scores[team]-- }
    }
    note = 'Striker pocketed. Turn passes.'
  }
  if (game.cover !== null || sunk.some(p => p.id === 0)) {
    if (!striker.sunk && ownCount) { queen = team; note = 'Queen covered!' }
    else if (!striker.sunk && game.cover === null && scores[team] < 9) { cover = team; note = 'Pocket your color on the next shot to cover the queen.' }
    else { returnCoin(discs, 'queen', 0); if (!note) note = 'Queen returned to the board.' }
  }
  let winner: Team | null = scores[team] === 9 ? team : scores[rival] === 9 ? rival : null
  // The last carromman stays in play until the queen is covered.
  if (winner !== null && queen === null) {
    const kind = winner === 0 ? 'ivory' : 'ebony'
    const last = sunk.find(d => d.id > 0 && d.kind === kind)
    if (last) { returnCoin(discs, kind, last.id); scores[winner]-- }
    // Both colors can be cleared in one collision chain.
    const second = (1 - winner) as Team
    if (scores[second] === 9) {
      const otherKind = second === 0 ? 'ivory' : 'ebony'
      const captured = sunk.find(d => d.id > 0 && d.kind === otherKind)
      if (captured) { returnCoin(discs, otherKind, captured.id); scores[second]-- }
    }
    winner = null
    if (!note) note = 'Cover the queen before clearing the last coin.'
  }
  const timeline = shotTimeline(Math.ceil(steps / 4) * FRAME_MS, drops)
  return {
    frames, contacts,
    timeline, duration: timeline.duration,
    next: { ...game, discs, scores, queen, cover, winner, note, shotNumber: game.shotNumber + 1,
      turn: (!striker.sunk && (ownCount > 0 || cover !== null)) || winner !== null ? seat : (seat + 1) % game.count },
  }
}
