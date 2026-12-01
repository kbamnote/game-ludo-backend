export type Point = { x: number; z: number }
export type Putt = { x: number; z: number }
export type GolfHole = {
  name: string; par: number; tee: Point; cup: Point; bumper: Point & { radius: number }
  crossing?: { near: number; far: number; width: number; center: number; moves?: boolean }
  sand?: Point & { radius: number }
}
export const HOLES: GolfHole[] = [
  { name: 'Cedar Bend', par: 2, tee: { x: 0, z: 4.5 }, cup: { x: -1.35, z: -4.25 },
    bumper: { x: -.65, z: -.35, radius: 1.16 } },
  { name: 'Timber Swing', par: 3, tee: { x: 0, z: 4.4 }, cup: { x: .1, z: -4.15 },
    bumper: { x: 2.45, z: -2.8, radius: .58 }, crossing: { near: .72, far: -.86, width: 1.38, center: 0, moves: true } },
  { name: 'Falls Crossing', par: 3, tee: { x: -1.15, z: 4.45 }, cup: { x: -1.54, z: -4.55 },
    bumper: { x: .65, z: -3.33, radius: .83 }, crossing: { near: .93, far: -1.03, width: 1.62, center: 1.51 },
    sand: { x: -1.52, z: -2.42, radius: .83 } },
]
export const LIMIT = 9
export const FRAME = 30
export const HOLE_MS = 90_000
export const BOARD_X = 3.09
export const BOARD_Z = 5.46
export const BRIDGE_PERIOD = 6600
const RADIUS = .11
const MAX_STEPS = 480
const STEP = .01
export const bridgeCenter = (hole: GolfHole, at: number) => (hole.crossing?.center ?? 0)
  + (hole.crossing?.moves ? 1.32 * Math.sin(at * Math.PI * 2 / BRIDGE_PERIOD) : 0)

export function validPutt(input: unknown): input is Putt {
  if (!input || typeof input !== 'object') return false
  const { x, z } = input as Putt
  return Number.isFinite(x) && Number.isFinite(z) && Math.hypot(x, z) >= .15 && Math.hypot(x, z) <= 1.00001
}

export type Roll = {
  frames: Point[]; end: Point; result: 'green' | 'cup' | 'water'; duration: number
}

export function rollPutt(hole: GolfHole, from: Point, putt: Putt, at: number, record = true): Roll {
  let { x, z } = from
  let vx = putt.x * 13.5, vz = putt.z * 13.5
  const frames: Point[] = record ? [{ x, z }] : []
  let result: Roll['result'] = 'green'
  let steps = 0
  for (let t = 1; t <= MAX_STEPS; t++) {
    steps = t
    x += vx * STEP
    z += vz * STEP
    const wallX = BOARD_X - RADIUS, wallZ = BOARD_Z - RADIUS
    if (Math.abs(x) > wallX) { x = Math.sign(x) * wallX; vx *= -.76 }
    if (Math.abs(z) > wallZ) { z = Math.sign(z) * wallZ; vz *= -.76 }

    const crossing = hole.crossing
    if (crossing && z < crossing.near && z > crossing.far
      && Math.abs(x - bridgeCenter(hole, at + t * 10)) > crossing.width / 2 - .045) {
      result = 'water'
      break
    }
    const dx = x - hole.bumper.x, dz = z - hole.bumper.z
    const distance = Math.hypot(dx, dz), clearance = hole.bumper.radius + RADIUS
    if (distance < clearance) {
      const nx = distance > 0 ? dx / distance : 0, nz = distance > 0 ? dz / distance : 1
      x = hole.bumper.x + nx * clearance
      z = hole.bumper.z + nz * clearance
      const normal = vx * nx + vz * nz
      if (normal < 0) { vx -= 1.79 * normal * nx; vz -= 1.79 * normal * nz }
    }
    const speed = Math.hypot(vx, vz)
    const cupDistance = Math.hypot(x - hole.cup.x, z - hole.cup.z)
    if (cupDistance <= .222 && speed < 3.55) {
      result = 'cup'
      x = hole.cup.x
      z = hole.cup.z
      break
    }
    const sand = hole.sand
    const friction = sand && Math.hypot(x - sand.x, z - sand.z) < sand.radius ? .960 : .989
    vx *= friction
    vz *= friction
    if (record && t % 3 === 0) frames.push({ x, z })
    if (speed < .07) break
  }
  if (result === 'green' && hole.crossing && z < hole.crossing.near && z > hole.crossing.far) result = 'water'
  if (record) frames.push({ x, z })
  return { frames, result, end: result === 'water' ? hole.tee : { x, z },
    duration: Math.ceil(steps / 3) * FRAME + (result === 'green' ? 0 : 340) }
}
