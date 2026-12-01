export type BowlShot = { x: number; aim: number; power: number; hook: number }
export type FrameCount = 5 | 10
export const RACK = 1023
export const STEP = 1 / 120
export const SAMPLE = STEP * 2000
export const LANE_LENGTH = 13.9
export const PIN_SLOTS = Array.from({ length: 4 }, (_, row) =>
  Array.from({ length: row + 1 }, (_, column) => ({ x: (column - row / 2) * .235, z: -11.85 - row * .207 }))).flat()
export const countPins = (mask: number) => PIN_SLOTS.reduce((count, _, i) => count + ((mask >> i) & 1), 0)
export const isFrameCount = (v: unknown): v is FrameCount => v === 5 || v === 10
export function validShot(value: unknown): value is BowlShot {
  if (!value || typeof value !== 'object') return false
  const { x, aim, power, hook } = value as BowlShot
  return Number.isFinite(x) && Math.abs(x) <= .65 && Number.isFinite(aim) && Math.abs(aim) <= 1
    && Number.isFinite(hook) && Math.abs(hook) <= 1 && Number.isFinite(power) && power >= .18 && power <= 1
}
type Pin = { x: number; z: number; vx: number; vz: number; tilt: number; angle: number; live: boolean }
export type BallSample = { x: number; z: number; spin: number; gutter: boolean }
export type PinSample = Pick<Pin, 'x' | 'z' | 'tilt' | 'angle'>
export type BowlSample = { ball: BallSample; pins: PinSample[] }
export type Roll = { remaining: number; count: number; duration: number; impact: number; strike: boolean; gutter: boolean; samples: BowlSample[] }

export function rollBall(mask: number, shot: BowlShot, capture = true): Roll {
  const pins: Pin[] = PIN_SLOTS.map(({ x, z }, i) => ({ x, z, vx: 0, vz: 0, tilt: 0, angle: 0, live: !!(mask & (1 << i)) }))
  const ball = { x: shot.x, z: -.18, vx: shot.aim * 1.62, vz: -(4.2 + shot.power * 5.7), gutter: false, spin: 0 }
  let impact = -1, remaining = mask, elapsed = 0
  const samples: BowlSample[] = []
  function knock(pin: Pin, vx: number, vz: number, i: number) {
    if (!(remaining & (1 << i))) return
    remaining &= ~(1 << i)
    pin.angle = Math.atan2(vx, vz)
    if (impact === -1) impact = elapsed
  }
  for (let tick = 0; tick < 660; tick++) {
    elapsed = tick * STEP * 1000
    if (capture && tick % 2 === 0) samples.push({ ball: { x: ball.x, z: ball.z, gutter: ball.gutter, spin: ball.spin },
      pins: pins.map(({ x, z, tilt, angle }) => ({ x, z, tilt, angle })) })
    if (ball.z < -LANE_LENGTH + .1 && (impact < 0 || elapsed >= impact + 1150)) break
    if (ball.z >= -LANE_LENGTH - .3) {
      if (!ball.gutter) ball.vx += shot.hook * (ball.z < -7 ? .92 : .16) * STEP
      ball.x += ball.vx * STEP
      ball.z += ball.vz * STEP
      ball.spin += -ball.vz * STEP / .143
      if (Math.abs(ball.x) > .794) {
        ball.gutter = true
        ball.x = Math.sign(ball.x) * .88
        ball.vx = 0
      }
    }
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i]
      if (!pin.live) continue
      const dx = pin.x - ball.x, dz = pin.z - ball.z, dist = Math.hypot(dx, dz)
      if (!ball.gutter && ball.z > -13.1 && dist < .228 && dist > .0001) {
        const nx = dx / dist, nz = dz / dist
        const push = (ball.vx * nx + ball.vz * nz - pin.vx * nx - pin.vz * nz)
        if (push > .2) {
          pin.vx += nx * push * .78
          pin.vz += nz * push * .82
          knock(pin, pin.vx, pin.vz, i)
          ball.vx -= nx * push * .24
          ball.vz -= nz * push * .19
        }
      }
      pin.x += pin.vx * STEP
      pin.z += pin.vz * STEP
      pin.vx *= .985
      pin.vz *= .985
      if (!(remaining & (1 << i))) pin.tilt = Math.min(1.57, pin.tilt + STEP * 7.3)
      if (Math.abs(pin.x) > 1.12 || pin.z < -14.1) pin.live = false
    }
    for (let a = 0; a < pins.length; a++) {
      for (let b = a + 1; b < pins.length; b++) {
        const p = pins[a], q = pins[b]
        if (!p.live || !q.live) continue
        const dx = q.x - p.x, dz = q.z - p.z, dist = Math.hypot(dx, dz)
        const reach = p.tilt > .65 || q.tilt > .65 ? .21 : .177
        if (dist < .0001 || dist >= reach) continue
        const nx = dx / dist, nz = dz / dist
        const relative = (p.vx - q.vx) * nx + (p.vz - q.vz) * nz
        if (relative < .03) continue
        const push = relative * .80
        p.vx -= nx * push; p.vz -= nz * push
        q.vx += nx * push; q.vz += nz * push
        if (relative > .30) {
          knock(p, -nx, -nz, a)
          knock(q, nx, nz, b)
        }
      }
    }
  }
  return { remaining, count: countPins(mask ^ remaining), impact, duration: elapsed, gutter: ball.gutter,
    strike: mask === RACK && remaining === 0, samples }
}

export type BowlPlayer = { name: string; frames: number[][]; left: boolean }
export type Delivery = { seat: number; frame: number; shot: BowlShot; mask: number; at: number; count: number; result: 'strike'|'spare'|'gutter'|'open';
  impact: number; rollMs: number; replayAt: number; ends: number }
export type BowlRound = { id: string; length: FrameCount; frame: number; turn: number; mask: number; sequence: number;
  players: BowlPlayer[]; last: Delivery | null; finished: boolean }
export function newRound(id: string, names: readonly string[], length: FrameCount): BowlRound {
  return { id, length, frame: 0, turn: 0, sequence: 0, mask: RACK, last: null, finished: false,
    players: names.map(name => ({ name, frames: Array.from({ length }, () => []), left: false })) }
}
export function resolveDelivery(round: BowlRound, shot: BowlShot, at: number): BowlRound {
  const { turn, frame, length, mask } = round
  const players = round.players.map((player, index) => index === turn
    ? { ...player, frames: player.frames.map((rolls, n) => n === frame ? [...rolls] : rolls) } : player)
  const rolls = players[turn].frames[frame]
  const roll = rollBall(mask, shot, false)
  const count = roll.count
  rolls.push(count)
  const first = rolls[0]
  const spare = rolls.length === 2 && first < 10 && first + count === 10
  const final = frame === length - 1
  const bonus = first === 10 || first + (rolls[1] ?? 0) === 10
  const complete = final ? rolls.length >= (bonus ? 3 : 2) : first === 10 || rolls.length === 2
  let nextMask = roll.remaining
  if (roll.remaining === 0 && !complete) nextMask = RACK
  const replayAt = Math.ceil(roll.duration + 380)
  const result = roll.strike ? 'strike' : spare ? 'spare' : roll.gutter ? 'gutter' : 'open'
  const last: Delivery = { seat: turn, frame, shot, mask, at, count, result, impact: roll.impact, rollMs: roll.duration,
    replayAt, ends: at + replayAt + (roll.strike ? 2270 : spare ? 600 : 160) }
  const advanced = { ...round, players, sequence: round.sequence + 1, mask: nextMask, last }
  return complete ? advanceBowler(advanced) : advanced
}
function advanceBowler(round: BowlRound): BowlRound {
  for (let f = round.frame; f < round.length; f++) {
    const start = f === round.frame ? round.turn + 1 : 0
    for (let i = start; i < round.players.length; i++) {
      if (!round.players[i].left) return { ...round, turn: i, frame: f, mask: RACK }
    }
  }
  return { ...round, finished: true }
}
export function withdrawBowler(round: BowlRound, seat: number) {
  const players = round.players.map((p, i) => i === seat ? { ...p, left: true } : p)
  const next = { ...round, players }
  if (round.finished || players.filter(p => !p.left).length <= 1) return { ...next, finished: true }
  return round.turn === seat ? advanceBowler(next) : next
}
export function frameScores(frames: number[][]): (number | null)[] {
  let total = 0
  return frames.map((rolls, i) => {
    const [first, second] = rolls
    if (i === frames.length - 1) {
      if (rolls.length < (first === 10 || first + second === 10 ? 3 : 2)) return null
      return total += rolls.reduce((a, b) => a + b, 0)
    }
    const later = frames.slice(i + 1).flat()
    if (first === 10 && later.length >= 2) return total += 10 + later[0] + later[1]
    if (first === 10 || second === undefined) return null
    if (first + second === 10) return later.length ? total += 10 + later[0] : null
    return total += first + second
  })
}
export function frameMark(rolls: number[]) {
  return rolls.map((n, i) => {
    if (i > 0 && rolls[i - 1] !== 10 && rolls[i - 1] + n === 10 && (i === 1 || rolls[0] === 10)) return '/'
    return n === 10 ? 'X' : n === 0 ? '–' : String(n)
  }).join(' ')
}
