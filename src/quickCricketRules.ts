export type Seat = 0 | 1
export type Pair<T> = [T,T]
export type Bowl = {line:number; pace:number; spin:number}
export type Swing = {aim:number; loft:boolean}
export type Mark = 0 | 1 | 2 | 3 | 4 | 6 | 'W'
export type Delivery = Bowl & { at:number; release:number; bounce:number; contact:number; close:number; endX:number }
export type Outcome = { mark:Mark; at:number; until:number; replayAt:number|null; swing:Swing|null; swingAt:number|null }
export type CricketRound = { id:string; players:Pair<string>; batting:Seat; innings:0|1; balls:Pair<Mark[]>; totals:Pair<number>
  phase:'bowl'|'delivery'|'result'|'interval'|'finished'; deadline:number; sequence:number; delivery:Delivery|null
  outcome:Outcome|null; winner:Seat|null; abandoned:boolean }
export const BALLS=6
export const BOWL_CLOCK=22_000
export const REPLAY_MS=2300
export const BAT_Z=4.12
export const BOWL_Z=-4.46
export const BOUNCE_Z=1.57
export const other=(seat:Seat):Seat=>seat===0?1:0
const clamp=(value:number,min:number,max:number)=>Math.min(max,Math.max(min,value))
const unit=(value:unknown)=>typeof value==='number' && Number.isFinite(value) && value>=-1 && value<=1

export function validBowl(value:unknown):value is Bowl {
  if(!value || typeof value!=='object')return false
  const {line,pace,spin}=value as Bowl
  return unit(line) && unit(spin) && unit(pace) && pace>=.15
}
export function validSwing(value:unknown):value is Swing {
  if(!value || typeof value!=='object')return false
  const {aim,loft}=value as Swing
  return unit(aim) && typeof loft==='boolean'
}
export function newCricketRound(id:string,players:Pair<string>,now:number):CricketRound {
  return {id,players,batting:0,innings:0,balls:[[],[]],totals:[0,0],phase:'bowl',sequence:0,deadline:now+BOWL_CLOCK,
    delivery:null,outcome:null,winner:null,abandoned:false}
}
export function bowlBall(round:CricketRound,bowl:Bowl,now:number):CricketRound {
  const at=now+180, release=at+570
  const flight=1100-bowl.pace*405
  const bounce=release+flight*.65
  const contact=release+flight
  const close=contact+255
  const endX=clamp(bowl.line*.54+bowl.spin*.25,-.69,.69)
  return {...round,phase:'delivery',sequence:round.sequence+1,deadline:close,
    outcome:null,delivery:{...bowl,at,release,bounce,contact,close,endX}}
}
export function resolveBall(round:CricketRound,swing:Swing|null,swingAt:number|null,now:number):CricketRound {
  const ball=round.delivery
  if(!ball || round.phase!=='delivery')return round
  const error=swingAt===null?Infinity:Math.abs(swingAt-ball.contact)
  const reach=swing && (Math.abs(ball.endX)<.47 || Math.abs(swing.aim-ball.endX)<.71)
  const timing=error+Math.abs(ball.endX)*66+Math.abs(ball.spin)*30
  const hits=!!swing && !!reach && timing<235
  const wicket=!hits && Math.abs(ball.endX)<.208
  let mark:Mark=wicket?'W':0
  if(hits && swing) {
    if(swing.loft && timing<111)mark=6
    else if(timing<136)mark=4
    else if(timing<171)mark=3
    else if(timing<205)mark=2
    else mark=1
  }
  const balls:Pair<Mark[]>=[round.balls[0].slice(),round.balls[1].slice()]
  const totals:Pair<number>=[...round.totals]
  balls[round.batting].push(mark)
  if(mark!=='W')totals[round.batting]+=mark
  const at=Math.max(ball.contact,now)+65
  const replayAt=mark===6||mark==='W'?at+1220:null
  const until=replayAt===null?at+1320:replayAt+REPLAY_MS+160
  return {...round,balls,totals,phase:'result',sequence:round.sequence+1,deadline:until,
    outcome:{mark,at,until,replayAt,swing,swingAt}}
}
export function advanceCricket(round:CricketRound,now:number):CricketRound {
  if(round.phase==='interval')return {...round,phase:'bowl',deadline:now+BOWL_CLOCK,sequence:round.sequence+1}
  if(round.phase!=='result')return round
  const next={...round,sequence:round.sequence+1,delivery:null,outcome:null}
  const over=round.balls[round.batting].length>=BALLS
  if(round.innings===0 && over)return {...next,innings:1,batting:1,phase:'interval',deadline:now+3200}
  if(round.innings===1 && (over || round.totals[1]>round.totals[0])){
    const winner=round.totals[0]>round.totals[1]?0:round.totals[1]>round.totals[0]?1:null
    return {...next,phase:'finished',deadline:0,winner}
  }
  return {...next,phase:'bowl',deadline:now+BOWL_CLOCK}
}
export function abandonCricket(round:CricketRound,winner:Seat):CricketRound {
  return {...round,winner,abandoned:true,phase:'finished',deadline:0,delivery:null,outcome:null}
}
export function ballOnPitch(ball:Delivery,time:number) {
  const before=time<ball.bounce
  const start=before?ball.release:ball.bounce
  const end=before?ball.bounce:ball.contact
  const f=clamp((time-start)/(end-start),0,1)
  const mid=ball.line*.39
  return {x:before?mid*f:mid+(ball.endX-mid)*f*f,
    y:before?1.28*(1-f)+.085:.085+.53*Math.sin(f*1.45),
    z:before?BOWL_Z+(BOUNCE_Z-BOWL_Z)*f:BOUNCE_Z+(BAT_Z-BOUNCE_Z)*f}
}
export function botBowl(round:CricketRound):Bowl {
  const i=round.balls[round.batting].length
  return {line:[.10,-.35,.46,-.54,.29,.07][i%BALLS],pace:[.67,.85,.42,.65,.38,.88][i%BALLS],spin:[.08,0,-.4,.62,-.49,0][i%BALLS]}
}
export function botSwing(round:CricketRound):{swing:Swing;time:number} {
  const i=round.balls[round.batting].length%BALLS
  const ball=round.delivery!
  const timing=[-124,-58,85,-163,132,239][i]
  return {swing:{aim:clamp(ball.endX+.16,-1,1),loft:i%3===1},time:ball.contact+timing}
}
