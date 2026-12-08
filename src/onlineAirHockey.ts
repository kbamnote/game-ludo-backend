import { randomBytes, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { controlPoint, keepReplay, newAirFrame, other, stepAir, validPoint,
  type AirFrame, type Pair, type Point, type Replay, type Seat } from './airHockeyRules.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Reply = (value:{ok:boolean;error?:string})=>void
type Player = {id:string;name:string}
type Lobby = {host:Player;code:string|null}
type Match = {id:string;players:Pair<Player>;targets:Pair<Point>;sequence:Pair<number>;frame:AirFrame;
  history:AirFrame[];replay:Replay|null;winner:Seat|null;left:boolean;missingAt:Pair<number>;expired:number}
const grace = 30_000

export function attachOnlineAirHockey(namespace: Namespace) {
  const sockets = new Map<string,Socket>()
  const matches = new Map<string,Match>()
  const active = new Set<Match>()
  const lobbies = new Map<string,Lobby>()
  const rooms = new Map<string,Lobby>()
  const botTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let queued:Lobby|null = null

  const getOnline = (match:Match):Pair<boolean> => [
    isBotId(match.players[0].id) || sockets.has(match.players[0].id),
    isBotId(match.players[1].id) || sockets.has(match.players[1].id),
  ]
  function publish(id:string, transient=false) {
    const socket=sockets.get(id)
    if(!socket)return
    const lobby=lobbies.get(id), match=matches.get(id)
    const channel=transient ? socket.volatile : socket
    channel.emit('air:state',{
      lobby:lobby ? {code:lobby.code} : null,
      match:match ? {id:match.id,seat:match.players[0].id===id?0:1,names:match.players.map(p=>p.name),
        online:getOnline(match),winner:match.winner,left:match.left,frame:match.frame,replay:match.replay,
        sequence:match.sequence[match.players[0].id===id?0:1]} : null,
    })
  }
  function dropLobby(id:string) {
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
    const lobby=lobbies.get(id)
    if(!lobby)return
    lobbies.delete(id)
    if(lobby.code)rooms.delete(lobby.code)
    else if(queued===lobby)queued=null
  }
  function inform(match:Match, transient=false) { match.players.forEach(p=>{if(!isBotId(p.id) && matches.get(p.id)===match)publish(p.id,transient)}) }
  function finish(match:Match, winner:Seat, left:boolean) {
    if(match.winner!==null)return
    match.winner=winner;match.left=left;match.expired=Date.now()+300_000
    inform(match)
  }
  function start(first:Player,second:Player) {
    const frame=newAirFrame()
    const match:Match={id:randomUUID(),players:[first,second],targets:[frame.mallets[0],frame.mallets[1]],sequence:[0,0],
      frame,history:[],replay:null,winner:null,left:false,missingAt:[0,0],expired:0}
    for(const p of match.players){dropLobby(p.id);matches.set(p.id,match)}
    active.add(match)
    inform(match)
  }
  const loop=setInterval(()=>{
    const now=Date.now()
    for(const match of active){
      if(match.winner!==null){
        if(now>=match.expired || !match.players.some(p=>matches.get(p.id)===match)){
          active.delete(match)
          for(const p of match.players)if(matches.get(p.id)===match){matches.delete(p.id);publish(p.id)}
        }
        continue
      }
      const offline=getOnline(match)
      if(!offline[0] || !offline[1]) {
        if(!offline[0] && match.missingAt[0] && now-match.missingAt[0]>=grace)finish(match,1,true)
        else if(!offline[1] && match.missingAt[1] && now-match.missingAt[1]>=grace)finish(match,0,true)
        continue
      }
      for (const s of [0, 1] as const) {
        if (!isBotId(match.players[s].id)) continue
        const puck = match.frame.puck
        const botHalf = s === 0 ? puck.z > 0 : puck.z < 0
        const targetZ = botHalf ? puck.z : (s === 0 ? 1.55 : -1.55)
        match.targets[s] = controlPoint({ x: puck.x * .9, z: targetZ }, s)
      }
      const previousHit=match.frame.hit
      for(let i=0;i<2;i++){
        match.frame=stepAir(match.frame,match.targets)
        const replay=keepReplay(match.history,match.frame)
        if(replay){match.replay=replay;finish(match,replay.winner,false);break}
      }
      const contact=match.frame.hit!==previousHit
      if(match.winner===null && (match.frame.tick%4===0 || contact))inform(match,!contact)
    }
  },20)
  loop.unref()

  namespace.use(async(socket,next)=>{
    try {
      const account=await authenticatedAccount(socket.handshake.auth?.token)
      if(!account)return next(new Error('Sign in to play Air Hockey online.'))
      socket.data.airPlayer={id:account.id,name:account.name}
      next()
    } catch {next(new Error('Air Hockey is temporarily unavailable.'))}
  })
  namespace.on('connection',socket=>{
    const player:Player=socket.data.airPlayer
    const {id}=player
    const old=sockets.get(id)
    sockets.set(id,socket);old?.disconnect()
    const saved=matches.get(id)
    if(saved){saved.missingAt[saved.players[0].id===id?0:1]=0;inform(saved)}
    else publish(id)
    const current=()=>sockets.get(id)===socket
    function enter(reply:unknown):reply is Reply {
      if(!current() || typeof reply!=='function')return false
      if(matches.get(id)?.winner===null){reply({ok:false,error:'Leave your current match first.'});return false}
      matches.delete(id)
      return true
    }
    socket.on('air:create',(reply:unknown)=>{
      if(!enter(reply))return
      dropLobby(id)
      let code:string
      do{code=randomBytes(3).toString('hex').toUpperCase()}while(rooms.has(code))
      const lobby={host:player,code}
      rooms.set(code,lobby);lobbies.set(id,lobby);publish(id);reply({ok:true})
    })
    socket.on('air:join',(code:unknown,reply:unknown)=>{
      if(!enter(reply))return
      const lobby=typeof code==='string' ? rooms.get(code) : undefined
      if(!lobby || lobby.host.id===id || !sockets.has(lobby.host.id))return reply({ok:false,error:'Room is unavailable.'})
      start(lobby.host,player);reply({ok:true})
    })
    socket.on('air:find',(reply:unknown)=>{
      if(!enter(reply))return
      if(queued?.host.id===id)return reply({ok:true})
      if(queued && sockets.has(queued.host.id))start(queued.host,player)
      else {
        dropLobby(id);queued={host:player,code:null};lobbies.set(id,queued);publish(id)
        const timer=setTimeout(()=>{
          if(queued?.host.id!==id || !sockets.has(id))return
          start(player,makeBot([player.name]))
        },ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(id,timer)
      }
      reply({ok:true})
    })
    socket.on('air:cancel',(reply:unknown)=>{
      if(!current() || typeof reply!=='function')return
      dropLobby(id);publish(id);reply({ok:true})
    })
    socket.on('air:input',(input:{id?:unknown;seq?:unknown;point?:unknown}|null)=>{
      if(!current())return
      const match=matches.get(id)
      if(!match || match.id!==input?.id || match.winner!==null || !validPoint(input.point))return
      const seat:Seat=match.players[0].id===id?0:1
      if(typeof input.seq!=='number' || !Number.isSafeInteger(input.seq) || input.seq<=match.sequence[seat])return
      match.sequence[seat]=input.seq
      match.targets[seat]=controlPoint(input.point,seat)
    })
    socket.on('air:leave',(matchId:unknown,reply:unknown)=>{
      if(!current() || typeof reply!=='function')return
      const match=matches.get(id)
      if(match && match.id===matchId){
        matches.delete(id)
        finish(match,other(match.players[0].id===id?0:1),true)
      }
      publish(id);reply({ok:true})
    })
    socket.on('disconnect',()=>{
      if(!current())return
      sockets.delete(id);dropLobby(id)
      const match=matches.get(id)
      if(match){
        const seat=match.players[0].id===id?0:1
        match.missingAt[seat]=Date.now()
        match.targets[seat]=match.frame.mallets[seat]
        inform(match)
      }
    })
  })
}
