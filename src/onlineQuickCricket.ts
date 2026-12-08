import { randomBytes,randomUUID } from 'node:crypto'
import type { Namespace,Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'
import { abandonCricket,advanceCricket,botBowl,bowlBall,newCricketRound,other,resolveBall,validBowl,validSwing,
  type CricketRound,type Pair,type Seat } from './quickCricketRules.js'

type Player={id:string;name:string}
type Lobby={host:Player;code:string|null}
type Match={ids:Pair<string>;round:CricketRound;timer?:ReturnType<typeof setTimeout>;
  grace:Pair<ReturnType<typeof setTimeout>|null>}
type Ack=(reply:{ok:boolean;error?:string;now?:number})=>void
type Request={id?:unknown;sequence?:unknown;shot?:unknown}|null
const MAX_INPUT_TRAVEL_MS = 100

export function attachQuickCricket(namespace:Namespace) {
  const sockets=new Map<string,Socket>()
  const matches=new Map<string,Match>()
  const rooms=new Map<string,Lobby>()
  const waiting=new Map<string,Lobby>()
  const botTimers=new Map<string,ReturnType<typeof setTimeout>>()
  let queue:Lobby|null=null

  function publish(id:string){
    const room=waiting.get(id),match=matches.get(id)
    sockets.get(id)?.emit('cricket:state',{now:Date.now(),lobby:room?{code:room.code}:null,
      match:match?{round:match.round,seat:seatOf(match,id),online:match.ids.map(member=>isBotId(member)||sockets.has(member))}:null})
  }
  function seatOf(match:Match,id:string):Seat { return match.ids[0]===id?0:1 }
  function update(match:Match){match.ids.forEach(id=>{if(!isBotId(id)&&matches.get(id)===match)publish(id)})}
  function drop(id:string){
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
    const lobby=waiting.get(id)
    if(!lobby)return
    waiting.delete(id)
    if(lobby.code)rooms.delete(lobby.code)
    else if(queue===lobby)queue=null
  }
  function schedule(match:Match){
    clearTimeout(match.timer)
    const {round}=match
    if(round.phase==='finished'){
      for(const timer of match.grace)if(timer)clearTimeout(timer)
      match.timer=setTimeout(()=>match.ids.forEach(id=>{
        if(matches.get(id)===match){matches.delete(id);publish(id)}
      }),300_000).unref()
    } else if(round.phase==='bowl' && isBotId(match.ids[other(round.batting)])){
      match.timer=setTimeout(()=>{
        match.round=bowlBall(round,botBowl(round),Date.now())
        schedule(match)
      },850).unref()
    } else if(round.phase==='delivery' && round.delivery && isBotId(match.ids[round.batting])){
      const ball=round.delivery
      const hitAt=Math.max(200,ball.contact-Date.now()+(Math.random()-.5)*140)
      match.timer=setTimeout(()=>{
        const now=Date.now()
        const swing={aim:Math.max(-.9,Math.min(.9,ball.endX+(Math.random()-.5)*.32)),loft:Math.random()*.75}
        match.round=resolveBall(round,validSwing(swing)?swing:null,now,now)
        schedule(match)
      },hitAt).unref()
    } else {
      match.timer=setTimeout(()=>{
        const now=Date.now()
        if(round.phase==='bowl')match.round=bowlBall(round,botBowl(round),now)
        else if(round.phase==='delivery')match.round=resolveBall(round,null,null,now)
        else match.round=advanceCricket(round,now)
        schedule(match)
      },Math.max(0,round.deadline-Date.now()) + (round.phase==='delivery' ? MAX_INPUT_TRAVEL_MS : 0)).unref()
    }
    update(match)
  }
  function start(first:Player,second:Player){
    const match:Match={ids:[first.id,second.id],round:newCricketRound(randomUUID(),[first.name,second.name],Date.now()),grace:[null,null]}
    for(const id of match.ids){drop(id);matches.set(id,match)}
    schedule(match)
  }
  function leave(match:Match,id:string){
    matches.delete(id)
    if(match.round.phase==='finished')return
    if(!match.ids.some(member=>matches.get(member)===match)){
      clearTimeout(match.timer)
      for(const timer of match.grace)if(timer)clearTimeout(timer)
      return
    }
    match.round=abandonCricket(match.round,other(seatOf(match,id)))
    schedule(match)
  }

  namespace.use(async(socket,next)=>{
    try {
      const account=await authenticatedAccount(socket.handshake.auth?.token)
      if(!account)return next(new Error('Sign in to play Cricket online.'))
      socket.data.cricketer={id:account.id,name:account.name}
      next()
    } catch {next(new Error('Cricket is temporarily unavailable.'))}
  })
  namespace.on('connection',socket=>{
    const player:Player=socket.data.cricketer
    const {id}=player
    const old=sockets.get(id)
    sockets.set(id,socket);old?.disconnect()
    const match=matches.get(id)
    if(match){
      const seat=seatOf(match,id),timer=match.grace[seat]
      if(timer)clearTimeout(timer)
      match.grace[seat]=null
      update(match)
    } else publish(id)
    const active=()=>sockets.get(id)===socket
    let travelMs=0
    let measuring=false
    function measureTravel(){
      if(measuring)return
      measuring=true
      const sent=performance.now()
      socket.timeout(1200).emit('cricket:ping',(error:Error|null)=>{
        measuring=false
        if(!error)travelMs=Math.min(MAX_INPUT_TRAVEL_MS,(performance.now()-sent)/2)
      })
    }
    const isAck=(ack:unknown):ack is Ack=>active() && typeof ack==='function'
    function canEnter(ack:unknown):ack is Ack {
      if(!isAck(ack))return false
      const saved=matches.get(id)
      if(saved && saved.round.phase!=='finished'){ack({ok:false,error:'Leave your match first.'});return false}
      if(saved)matches.delete(id)
      return true
    }
    socket.on('cricket:clock',(ack:unknown)=>{
      if(!isAck(ack))return
      ack({ok:true,now:Date.now()})
      measureTravel()
    })
    socket.on('cricket:create',(ack:unknown)=>{
      if(!canEnter(ack))return
      drop(id)
      let code:string
      do{code=randomBytes(3).toString('hex').toUpperCase()}while(rooms.has(code))
      const lobby={host:player,code}
      rooms.set(code,lobby);waiting.set(id,lobby);publish(id);ack({ok:true})
    })
    socket.on('cricket:join',(code:unknown,ack:unknown)=>{
      if(!canEnter(ack))return
      const lobby=typeof code==='string'?rooms.get(code):undefined
      if(!lobby || lobby.host.id===id || !sockets.has(lobby.host.id))return ack({ok:false,error:'Room is unavailable.'})
      start(lobby.host,player);ack({ok:true})
    })
    socket.on('cricket:find',(ack:unknown)=>{
      if(!canEnter(ack))return
      if(queue?.host.id===id)return ack({ok:true})
      if(queue && sockets.has(queue.host.id))start(queue.host,player)
      else {
        drop(id);queue={host:player,code:null};waiting.set(id,queue);publish(id)
        const timer=setTimeout(()=>{
          if(queue?.host.id!==id || !sockets.has(id))return
          start(player,makeBot([player.name]))
        },ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(id,timer)
      }
      ack({ok:true})
    })
    socket.on('cricket:cancel',(ack:unknown)=>{
      if(!isAck(ack))return
      drop(id);publish(id);ack({ok:true})
    })
    socket.on('cricket:leave',(matchId:unknown,ack:unknown)=>{
      if(!isAck(ack))return
      const saved=matches.get(id)
      if(saved && saved.round.id===matchId)leave(saved,id)
      publish(id);ack({ok:true})
    })
    socket.on('cricket:bowl',(input:Request,ack:unknown)=>{
      if(!isAck(ack))return
      const saved=matches.get(id),now=Date.now(),round=saved?.round
      if(!saved || !round || round.id!==input?.id || round.sequence!==input.sequence ||
        round.phase!=='bowl' || round.batting===seatOf(saved,id) || now>=round.deadline)
        return ack({ok:false,error:'Wait for your bowling turn.'})
      if(!validBowl(input.shot))return ack({ok:false,error:'Invalid delivery.'})
      saved.round=bowlBall(round,input.shot,now)
      schedule(saved);ack({ok:true})
    })
    socket.on('cricket:swing',(input:Request,ack:unknown)=>{
      if(!isAck(ack))return
      const saved=matches.get(id),now=Date.now(),round=saved?.round,ball=round?.delivery
      const swingAt=now-travelMs
      if(!saved || !round || !ball || round.id!==input?.id || round.sequence!==input.sequence ||
        round.phase!=='delivery' || round.batting!==seatOf(saved,id) || swingAt<ball.release-80 || swingAt>=ball.close)
        return ack({ok:false,error:'Swing while the ball is in flight.'})
      if(!validSwing(input.shot))return ack({ok:false,error:'Invalid swing.'})
      saved.round=resolveBall(round,input.shot,swingAt,now)
      schedule(saved);ack({ok:true})
    })
    socket.on('disconnect',()=>{
      if(!active())return
      sockets.delete(id);drop(id)
      const saved=matches.get(id)
      if(!saved || saved.round.phase==='finished')return
      const seat=seatOf(saved,id)
      saved.grace[seat]=setTimeout(()=>{if(!sockets.has(id) && matches.get(id)===saved)leave(saved,id)},30_000).unref()
      update(saved)
    })
  })
}
