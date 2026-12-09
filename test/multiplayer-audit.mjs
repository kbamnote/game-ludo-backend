import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { io } from 'socket.io-client'

const base = process.env.URL ?? 'http://127.0.0.1:8080'
const clients = new Set()
const proxy = createServer((req, res) => {
  const upstream = request(new URL(req.url, base), { method: req.method, headers: req.headers }, response => {
    setTimeout(() => {
      if (res.destroyed) return response.destroy()
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    }, 55)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})
proxy.on('upgrade', (_, socket) => socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'))

async function waitFor(condition, label) {
  const deadline = Date.now() + 7500
  while (!condition()) {
    if (Date.now() > deadline) throw Error('Timed out: ' + label)
    await delay(12)
  }
}

async function token() {
  const response = await fetch(base + '/auth/guest', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: randomBytes(32).toString('hex') }),
  })
  assert.equal(response.status, 200)
  return (await response.json()).token
}

async function connect(path, prefix, authToken, url = base) {
  const socket = io(url + path, {
    forceNew: true, auth: { token: authToken }, transports: ['websocket', 'polling'], tryAllTransports: true,
  })
  const member = { socket, state: null, events: [] }
  clients.add(socket)
  socket.on(prefix + ':state', state => { member.state = state })
  socket.on(prefix + ':event', event => { member.events.push(event) })
  if (prefix === 'cricket') socket.on('cricket:ping', ack => ack())
  await waitFor(() => socket.connected && (path === '/voice' || path === '/' || member.state), path + ' connection')
  return member
}

async function send(client, event, ...payload) {
  const result = await client.socket.timeout(4500).emitWithAck(event, ...payload)
  assert.equal(result.ok, true, event + ': ' + result.error)
  return result
}

async function state(client, predicate, label) {
  await waitFor(() => client.state?.match && predicate(client.state.match), label)
  return client.state.match
}

const id = match => match.id ?? match.round?.id
async function pair(path, prefix, action, payload = [], alt) {
  const [keyA, keyB] = await Promise.all([token(), token()])
  const [a, b] = await Promise.all([connect(path, prefix, keyA), connect(path, prefix, keyB, alt)])
  await send(a, prefix + ':' + action, ...payload)
  await send(b, prefix + ':' + action, ...payload)
  const matches = await Promise.all([state(a, () => true, path), state(b, () => true, path)])
  assert.equal(id(matches[0]),id(matches[1]))
  return { a, b, keyB, match: matches[0] }
}

try {
 await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
 const alternate = 'http://127.0.0.1:' + proxy.address().port
 const cases = [
  ['Ludo targeted reaction, quick emoji, and synchronized dance cue', async () => {
    const [a,b]=await Promise.all([connect('/','room'),connect('/','room')])
    for(const player of [a,b])await send(player,'identify',{playerId:randomBytes(12).toString('hex'),name:'Audit'})
    const {snapshot}=await send(a,'room:create',{})
    await send(b,'room:join',{code:snapshot.code})
    b.socket.emit('room:ready',{ready:true})
    await waitFor(()=>a.state?.members[1]?.ready,'Ludo ready')
    await send(a,'room:start',{})
    const rival=a.state.members[1].seat
    for(const [event,body] of [['match:reaction',{kind:'heart',to:rival}],
      ['match:emoji',{emoji:'😂',to:rival}],['match:sound',{clip:11}]]){
      const envelopes=Promise.all([a,b].map(p=>once(p.socket,event,{signal:AbortSignal.timeout(5000)})))
      await send(a,event,body)
      const [[host],[guest]]=await envelopes
      assert.deepEqual(host,guest)
      assert.equal(host.roomCode,snapshot.code)
      if(body.to!==undefined)assert.equal(host.to,rival)
      if(event==='match:reaction')assert.equal(host.startsAt-host.serverNow,350)
      if(host.startsAt!==undefined)assert.ok(host.startsAt>=host.serverNow)
    }
  }],
  ['Chess', async () => {
    const {a,b,match}=await pair('/chess','chess','find')
    const [white,black]=match.side==='w'?[a,b]:[b,a]
    await send(white,'chess:move',{id:match.id,ply:0,from:'e2',to:'e4'})
    await state(black,m=>m.moves.includes('e2e4'),'chess move')
  }],
  ['Tic Tac Toe with WebSocket blocked, HTTP fallback and a 55 ms response delay', async () => {
    const {a,b,match}=await pair('/tic-tac-toe','ttt','find',[],alternate)
    assert.equal(b.socket.io.engine.transport.name,'polling')
    await send(a,'ttt:move',{id:match.id,ply:0,cell:4})
    await state(b,m=>m.board[4]==='X','Tic Tac Toe centre')
    await send(b,'ttt:move',{id:match.id,ply:1,cell:0})
    await state(a,m=>m.board[0]==='O','Tic Tac Toe return move')
  }],
  ['Carrom', async () => {
    const {a,b,match}=await pair('/carrom','carrom','find',[2])
    await send(a,'carrom:shot',{id:match.id,number:match.game.shotNumber,shot:{position:0,angle:0,power:.65}})
    await state(b,m=>!!m.replay,'Carrom playback')
  }],
  ['Mini Golf simultaneous putts', async () => {
    const {a,b,match}=await pair('/mini-golf','golf','find',[2])
    await Promise.all([a,b].map(p=>send(p,'golf:putt',{id:match.id,hole:0,strokes:0,putt:{x:Math.SQRT1_2,z:-Math.SQRT1_2}})))
    await Promise.all([a,b].map(p=>state(p,m=>m.players.every(q=>q.strokes[0]===1&&q.sunk),'both golf balls')))
  }],
  ['Bowling strike', async () => {
    const {a,b,match}=await pair('/bowling','bowl','find',[{size:2,length:5}])
    await send(a,'bowl:roll',{id:match.round.id,sequence:0,shot:{x:0,aim:0,power:1,hook:0}})
    await state(b,m=>m.round.last?.result==='strike','Bowling strike')
  }],
  ['Air Hockey live movement', async () => {
    const {a,b,match}=await pair('/air-hockey','air','find')
    a.socket.emit('air:input',{id:match.id,seq:1,point:{x:.75,z:1.4}})
    await state(b,m=>m.frame.mallets[0].x>.7,'Air Hockey mallet')
  }],
  ['Cricket six', async () => {
    const {a,b,match}=await pair('/cricket','cricket','find',[],alternate)
    await send(a,'cricket:clock')
    await send(b,'cricket:clock')
    await send(b,'cricket:bowl',{id:match.round.id,sequence:0,shot:{line:0,pace:1,spin:0}})
    const m=await state(a,m=>m.round.phase==='delivery','Cricket delivery')
    await delay(Math.max(0,m.round.delivery.contact-Date.now()))
    await send(a,'cricket:swing',{id:m.round.id,sequence:m.round.sequence,shot:{aim:0,loft:true}})
    const result=await state(b,m=>m.round.phase==='result','Cricket result')
    assert.equal(result.round.outcome.mark,6)
  }],
  ['Turbo Racer progress, reconnect, and crash result', async () => {
    const {a,b,keyB,match}=await pair('/turbo-racer','racer','find')
    a.socket.emit('racer:progress',{id:match.id,lane:2,score:48,crashed:false})
    await state(b,m=>m.players[0].score===48 && m.players[0].lane===2,'Race progress')
    b.socket.disconnect()
    await state(a,m=>!m.opponentConnected,'Race offline')
    const rejoined=await connect('/turbo-racer','racer',keyB)
    await state(rejoined,m=>m.id===match.id && m.players[0].score===48,'Race resumed')
    rejoined.socket.emit('racer:progress',{id:match.id,lane:0,score:55,crashed:true})
    await state(a,m=>m.players[1].crashed,'Race rival crash')
    a.socket.emit('racer:progress',{id:match.id,lane:2,score:50,crashed:true})
    await state(rejoined,m=>m.result?.winner===1,'Race winner')
  }],
  ['Arcade voice binary audio over polling fallback', async () => {
    const [a,b]=await Promise.all([connect('/voice','voice'),connect('/voice','voice',undefined,alternate)])
    const room='cricket:'+randomBytes(8).toString('hex')
    for(const client of [a,b]){
      const joined=await client.socket.timeout(4500).emitWithAck('enterGameRoom',{room,name:'Audit'})
      assert.ok(joined.code)
    }
    assert.equal(b.socket.io.engine.transport.name,'polling')
    const binary=new Promise(resolve=>b.socket.once('audio',(id,frame)=>resolve({id,frame})))
    a.socket.emit('mute',false)
    const frames=setInterval(()=>a.socket.emit('audio',Buffer.alloc(960,15)),25)
    try{
      const audible=await Promise.race([binary,delay(3000).then(()=>null)])
      assert.deepEqual(audible,{id:a.socket.id,frame:Buffer.alloc(960,15)})
    }finally{clearInterval(frames)}
  }],
 ]
 for(const game of ['coin-flip','stack-tower','ziga-tower','basketball','penalty-kick','knife-hit',
   'gravity-flip','cannon-siege','bomb-tag','tank-battle','card-duel']){
   cases.push(['Arcade ' + game,async()=>{
     const {a,b,match}=await pair('/arcade','arcade','find',[{game}])
     assert.equal(match.game,game)
     const action={
       'coin-flip':{type:'flip',side:'heads'},
       'stack-tower':{type:'progress',score:3}, 'ziga-tower':{type:'pull',collapse:false},
       basketball:{type:'shot',points:2}, 'penalty-kick':{type:'lock',zone:'top-right'},
       'knife-hit':{type:'progress',score:3}, 'gravity-flip':{type:'progress',score:3},
       'cannon-siege':{type:'fire',damage:8}, 'bomb-tag':{type:'pass',fuseLeft:3},
       'tank-battle':{type:'move',x:1,z:2}, 'card-duel':{type:'draw'},
     }[game]
     await send(a,'arcade:action',{id:match.id,action})
     if(game==='penalty-kick')await send(b,'arcade:action',{id:match.id,action:{type:'lock',zone:'bottom-left'}})
     if(action.type==='progress')await state(b,m=>m.players[0].score===3,game+' score')
     else await waitFor(()=>b.events.length>0,game+' action')
     await send(a,'arcade:leave',match.id)
     await state(b,m=>m.result?.reason==='left',game+' departure')
   }])
 }
 const timed=cases.find(([name])=>name==='Cricket six')
 const finished=await Promise.allSettled(cases.map(([,run],i)=>cases[i]===timed?Promise.resolve():run()))
 if(timed) [finished[cases.indexOf(timed)]]=await Promise.allSettled([timed[1]()])
 for(const [i,result] of finished.entries()){
   if(result.status==='rejected'){console.error('FAIL',cases[i][0],result.reason);process.exitCode=1}
   else console.log('PASS',cases[i][0])
 }
}finally{
 for(const socket of clients)socket.disconnect()
 proxy.closeAllConnections()
 proxy.close()
}
