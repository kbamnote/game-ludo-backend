export type Point = { x: number; z: number }
export type Body = Point & { vx: number; vz: number }
export type Seat = 0 | 1
export type Pair<T> = [T, T]
export type Hit = { kind: 'mallet' | 'rail' | 'goal'; id: number; seat?: Seat }
export type AirFrame = { tick: number; puck: Body; mallets: Pair<Body>; scores: Pair<number>
  hold: number; corner: number; winner: Seat | null; hit: Hit | null }
export type Replay = { frames: AirFrame[]; winner: Seat }
export const STEP_MS = 10
export const HALF_X = 1.48
export const HALF_Z = 2.48
export const GOAL = .57
export const MALLET = .205
export const PUCK = .11
export const TARGET = 7
export const REPLAY_MS = 3200
export const ZERO: Point = { x: 0, z: 0 }
export const other = (seat: Seat): Seat => seat === 0 ? 1 : 0
const limit = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo,x))
const body = (x: number,z: number): Body => ({x,z,vx:0,vz:0})
export const startMallet = (seat: Seat): Body => body(0,seat===0 ? 1.56 : -1.56)

export function controlPoint(target: Point, seat: Seat): Point {
  return { x:limit(target.x,-HALF_X+MALLET,HALF_X-MALLET),
    z:seat===0 ? limit(target.z,.235,HALF_Z-MALLET) : limit(target.z,-HALF_Z+MALLET,-.235) }
}

export function moveMallet(mallet: Body, target: Point, seat: Seat): Body {
  const at=controlPoint(target,seat)
  const dx=at.x-mallet.x,dz=at.z-mallet.z
  const distance=Math.hypot(dx,dz)
  const scale=distance>0 ? Math.min(1,.095/distance) : 0
  return {x:mallet.x+dx*scale,z:mallet.z+dz*scale,vx:dx*scale*100,vz:dz*scale*100}
}
export function validPoint(value: unknown): value is Point {
  if (!value || typeof value!=='object') return false
  const p=value as Point
  return Number.isFinite(p.x) && Math.abs(p.x)<=3 && Number.isFinite(p.z) && Math.abs(p.z)<=3.5
}
export function newAirFrame(): AirFrame {
  return {tick:0,puck:body(0,0),mallets:[startMallet(0),startMallet(1)],scores:[0,0],hold:100,corner:0,winner:null,hit:null}
}

export function stepAir(prev: AirFrame, targets: Pair<Point>): AirFrame {
  if(prev.winner!==null)return prev
  const tick=prev.tick+1
  const mallets:Pair<Body>=[moveMallet(prev.mallets[0],targets[0],0),moveMallet(prev.mallets[1],targets[1],1)]
  if(prev.hold>0) {
    const hold=prev.hold-1
    return {...prev,tick,mallets,hold}
  }
  const puck={...prev.puck}
  let hit=prev.hit
  puck.x+=puck.vx*.01
  puck.z+=puck.vz*.01
  puck.vx*=.9976
  puck.vz*=.9976

  for (const mallet of mallets) {
    const dx=puck.x-mallet.x,dz=puck.z-mallet.z
    const distance=Math.hypot(dx,dz), radius=PUCK+MALLET
    if(distance>=radius)continue
    const nx=distance>.00001 ? dx/distance : 0
    const nz=distance>.00001 ? dz/distance : mallet.z>0 ? -1 : 1
    puck.x=mallet.x+nx*(radius+.0005)
    puck.z=mallet.z+nz*(radius+.0005)
    const approach=(mallet.vx-puck.vx)*nx+(mallet.vz-puck.vz)*nz
    if (approach>.06) {
      puck.vx+=nx*approach*1.64
      puck.vz+=nz*approach*1.64
      if(approach>.46)hit={kind:'mallet',id:tick}
    }
  }

  if(Math.abs(puck.x)>HALF_X-PUCK){
    const sign=Math.sign(puck.x)
    puck.x=sign*(HALF_X-PUCK)
    if(puck.vx*sign>0){if(Math.abs(puck.vx)>.45)hit={kind:'rail',id:tick};puck.vx=-puck.vx*.90}
  }
  if(Math.abs(puck.z)>HALF_Z-PUCK){
    const sign=Math.sign(puck.z)
    if(Math.abs(puck.x)>GOAL-PUCK*.80){
      puck.z=sign*(HALF_Z-PUCK)
      if(puck.vz*sign>0){if(Math.abs(puck.vz)>.45)hit={kind:'rail',id:tick};puck.vz=-puck.vz*.89}
    } else if(Math.abs(puck.z)>HALF_Z+.09){
      const seat:Seat=sign<0 ? 0 : 1
      const scores:Pair<number>=[...prev.scores]
      scores[seat]++
      const winner=scores[seat]>=TARGET ? seat : null
      hit={kind:'goal',id:tick,seat}
      if(winner!==null)return {tick,mallets,puck,scores,hit,hold:0,corner:0,winner}
      const serve=body(0,seat===0 ? -.57 : .57)
      return {tick,mallets,puck:serve,scores,hit,hold:96,corner:0,winner:null}
    }
  }
  const speed=Math.hypot(puck.vx,puck.vz)
  if(speed>11.6){const scale=11.6/speed;puck.vx*=scale;puck.vz*=scale}
  let corner=speed<.28 && Math.abs(puck.x)>HALF_X-.23 && Math.abs(puck.z)>HALF_Z-.24 ? prev.corner+1 : 0
  if(corner>=70){
    // Both rails can trap the puck outside the mallet's reachable arc.
    puck.vx=-Math.sign(puck.x)*1.18
    puck.vz=-Math.sign(puck.z)*.83
    corner=0
  }
  return {tick,mallets,puck,scores:prev.scores,hit,hold:0,corner,winner:null}
}

export function computerTarget(frame: AirFrame): Point {
  const {puck,mallets}=frame
  if(frame.hold)return {x:0,z:-1.30}
  if(puck.z>.32)return {x:limit(puck.x*.49,-.61,.61),z:-1.74}
  if(puck.z<-HALF_Z+.29)return {x:puck.x,z:puck.z+.02}
  const drift=Math.sin(frame.tick*.029)*.105
  if(puck.vz < -1.15) {
    const seconds=Math.max(0,Math.min(.15,(-1.30-puck.z)/puck.vz))
    return {x:puck.x+puck.vx*seconds+drift,z:Math.min(-.36,Math.max(-1.90,puck.z-.10))}
  }
  const behind=puck.z-.39
  const aligned=Math.abs(mallets[1].x-puck.x)<.16 && mallets[1].z<puck.z-.19
  if(aligned || (mallets[1].z>=puck.z-.23 && Math.abs(mallets[1].x-puck.x)<.16 && mallets[1].vz>1)) {
    return {x:puck.x+drift,z:puck.z+.55}
  }
  return {x:puck.x+drift,z:Math.min(-.24,behind)}
}

export function keepReplay(history: AirFrame[], frame: AirFrame): Replay | null {
  if(frame.tick%3===0 || frame.winner!==null)history.push(frame)
  if(history.length>43)history.shift()
  return frame.winner===null ? null : {frames:history.slice(),winner:frame.winner}
}
