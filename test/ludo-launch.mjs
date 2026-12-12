import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { io } from 'socket.io-client'

const base = process.env.URL ?? 'http://127.0.0.1:8297'
const paidEntry = process.env.CGP_TEST_PAID_MATCHES === '1' ? 100 : 0
const proxy = createServer((req, res) => {
  const upstream = request(new URL(req.url, base), { method: req.method, headers: req.headers }, response => {
    setTimeout(() => {
      if (res.destroyed) return response.destroy()
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    }, 65)
  })
  upstream.on('error', () => res.destroy())
  res.on('close', () => upstream.destroy())
  req.pipe(upstream)
})

const call = (socket, event, payload) => socket.timeout(5000).emitWithAck(event, payload)
async function accepted(socket, event, payload) {
  const ack = await call(socket, event, payload)
  assert.equal(ack.ok, true, `${event}: ${ack.error}`)
  return ack
}

async function waitFor(test, label, ms = 6000) {
  const end = Date.now() + ms
  while (!test()) {
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}

function data(socket, event) {
  return once(socket, event, { signal: AbortSignal.timeout(6000) }).then(([value]) => value)
}

async function playMatch({ label, seats, classic, publicTable, voice, reconnect, pollingUrl }) {
  const clients = new Set()
  async function balance(player) {
    const response = await fetch(base + '/auth/me', { headers: { Authorization: 'Bearer ' + player.token } })
    assert.equal(response.status, 200)
    return (await response.json()).coins
  }
  async function connect(url, channel = '/', playerId = randomUUID(), name = 'Tester', token) {
    if (paidEntry && channel === '/' && !token) {
      const response = await fetch(base + '/auth/guest', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '') }),
      })
      assert.equal(response.status, 200)
      const session = await response.json()
      playerId = session.account.id
      token = session.token
    }
    const socket = io(url + channel, { forceNew: true, reconnection: false, transports: url === base ? ['websocket'] : ['polling'] })
    clients.add(socket)
    const player = { socket, url, playerId, name, token, state: null, rolls: [], moves: [], walletEvents: 0 }
    socket.on('room:state', state => { player.state = state })
    socket.on('match:rolled', roll => player.rolls.push(roll))
    socket.on('match:moved', move => player.moves.push(move))
    socket.on('wallet:changed', () => { player.walletEvents++ })
    await data(socket, 'connect')
    if (channel === '/') await accepted(socket, 'identify', { playerId, name, token })
    return player
  }

  try {
    const players = await Promise.all(Array.from({ length: seats }, (_, i) =>
      connect(i === 1 && pollingUrl ? pollingUrl : base, '/', randomUUID(), `Tester ${i + 1}`)))
    const host = players[0]
    const startingBalances = paidEntry ? await Promise.all(players.map(balance)) : []
    const started = data(host.socket, 'match:started')
    let code
    if (publicTable) {
      for (const player of players) {
        const joined = await accepted(player.socket, 'room:quick', { game: 'ludo', table: 'duel', entry: paidEntry })
        code ??= joined.snapshot.code
        assert.equal(joined.snapshot.code, code)
      }
    } else {
      code = (await accepted(host.socket, 'room:create', { game: 'ludo', entry: paidEntry })).snapshot.code
      if (!classic) await accepted(host.socket, 'room:variant', { variant: 'quick' })
      for (const player of players.slice(1)) await accepted(player.socket, 'room:join', { code })
      for (const player of players.slice(1)) player.socket.emit('room:ready', { ready: true })
      await waitFor(() => host.state?.members.length === seats && host.state.members.every(member => member.ready), 'all players ready')
      await accepted(host.socket, 'room:start', {})
    }
    const { match: opening, members } = await started
    assert.equal(members.length, seats)
    assert.equal(host.state?.variant ?? (classic ? 'classic' : 'quick'), classic ? 'classic' : 'quick')
    for (const player of players) player.seat = members.find(member => member.playerId === player.playerId).seat
    if (paidEntry) assert.deepEqual(await Promise.all(players.map(balance)), startingBalances.map(value => value - paidEntry))
    await waitFor(() => players.every(p => p.state?.match?.opensAt === opening.opensAt), 'shared start')
    const stats = { rolls: 0, moves: 0, passedRolls: 0, rejoined: false }

    async function joinVoice(player) {
      const { ticket } = await accepted(player.socket, 'match:voice', { code })
      const mic = await connect(player.url, '/voice')
      const admitted = await call(mic.socket, 'enterMatch', ticket)
      assert.ok(admitted.code, admitted.error)
      return { ...mic, roomCode: admitted.code }
    }

    let mics
    if (voice) {
      mics = await Promise.all(players.slice(0, 2).map(joinVoice))
      assert.equal(mics[0].roomCode, mics[1].roomCode)
      const peer = players[1].seat
      assert.equal((await call(mics[0].socket, 'reportPlayer', players[0].seat)).ok, false)
      assert.equal((await call(mics[0].socket, 'reportPlayer', peer)).ok, true)
      assert.match((await call(mics[0].socket, 'reportPlayer', peer)).error, /already reported/)
    }

    await delay(Math.max(0, opening.opensAt - Date.now()) + 25)
    const end = Date.now() + 180_000
    while (host.state.match.phase !== 'ended') {
      if (Date.now() >= end) throw new Error(`${label} did not finish: ${JSON.stringify(stats)}`)
      const match = host.state.match
      const current = players.find(player => player.seat === match.current)
      assert.ok(current)
      if (match.phase === 'await-roll') {
        const index = host.rolls.length
        const ack = await call(current.socket, 'match:roll', { deadline: match.deadline })
        if (!ack.ok && /coronation|turn changed|Not accepting/i.test(ack.error)) { await delay(70); continue }
        assert.equal(ack.ok, true, ack.error)
        await waitFor(() => players.every(player => player.rolls.length > index), 'the roll on all clients')
        const event = host.rolls[index]
        for (const player of players) assert.deepEqual(player.rolls[index], event)
        assert.ok(event.startsAt > event.serverNow)
        stats.rolls++
        if (event.passed) stats.passedRolls++
        if (mics && stats.rolls === 2) {
          const [talker, listener] = mics
          const frame = Buffer.alloc(960, 24)
          const audio = once(listener.socket, 'audio', { signal: AbortSignal.timeout(5000) })
          talker.socket.emit('mute', false)
          const send = setInterval(() => talker.socket.emit('audio', frame), 45)
          try { assert.deepEqual(await audio, [talker.socket.id, frame]) }
          finally { clearInterval(send); talker.socket.emit('mute', true) }
        }
        if (reconnect && stats.rolls === 3) {
          const player = players[1]
          player.socket.disconnect()
          await waitFor(() => host.state?.members.find(member => member.playerId === player.playerId)?.connected === false,
            'peer shown offline before rejoining')
          const restored = await connect(player.url, '/', player.playerId, player.name, player.token)
          const comeback = (await accepted(restored.socket, 'room:join', { code })).snapshot
          assert.deepEqual(comeback.match.lastRoll, { seat: event.seat, die: event.die, startsAt: event.startsAt })
          assert.equal(comeback.match.current, host.state.match.current)
          assert.equal(comeback.members.find(member => member.playerId === player.playerId).seat, player.seat)
          Object.assign(restored, { seat: player.seat })
          await waitFor(() => restored.state?.match, 'restored live game state')
          // Align event history so all subsequent events can be compared at the same index.
          restored.rolls.unshift(...player.rolls)
          restored.moves.unshift(...player.moves)
          restored.walletEvents += player.walletEvents
          players[1] = restored
          if (voice) await joinVoice(restored)
          stats.rejoined = true
        }
      } else if (match.phase === 'await-move') {
        const index = host.moves.length
        const pawn = match.tokens.filter(token => match.movableTokenIds.includes(token.id))
          .sort((a, b) => b.progress - a.progress)[0]
        assert.ok(pawn)
        const ack = await call(current.socket, 'match:move', { tokenId: pawn.id, deadline: match.deadline })
        if (!ack.ok && !/turn changed|Not accepting/i.test(ack.error)) assert.fail(ack.error)
        await waitFor(() => players.every(player => player.moves.length > index), 'the move on all clients')
        for (const player of players) assert.deepEqual(player.moves[index], host.moves[index])
        stats.moves++
      } else assert.fail(`Unexpected phase ${match.phase}`)
      await delay(15)
    }
    await waitFor(() => players.every(player => player.state?.match?.phase === 'ended'), 'the result on all clients')
    for (const player of players) assert.deepEqual(player.state.match, host.state.match)
    assert.ok(stats.passedRolls > 0 && stats.moves > 0)
    assert.equal(stats.rejoined, Boolean(reconnect))
    if (paidEntry) {
      const winner = host.state.match.ranking[0]
      assert.ok(players.some(player => player.seat === winner))
      await waitFor(() => players.every(player => player.walletEvents >= 2), 'wallet payout notifications')
      const expected = startingBalances.map((value, index) => value - paidEntry + (players[index].seat === winner ? paidEntry * seats : 0))
      assert.deepEqual(await Promise.all(players.map(balance)), expected)
      console.log(`${label}: prize ${paidEntry * seats} credited to seat ${winner}. Final wallets ${expected.join(', ')}.`)
    }
    console.log(`${label}: completed, ${JSON.stringify(stats)}, final seats ${host.state.match.ranking.join(', ')}`)
  } finally {
    for (const client of clients) client.disconnect()
  }
}

await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
const pollingUrl = `http://127.0.0.1:${proxy.address().port}`
try {
  const runs = await Promise.allSettled([
    playMatch({ label: 'Friends Classic, voice off', seats: 2, classic: true }),
    playMatch({ label: 'Friends Quick, voice and rejoin', seats: 2, voice: true, reconnect: true }),
    playMatch({ label: 'Public Duel, delayed polling', seats: 2, classic: true, publicTable: true, pollingUrl }),
    playMatch({ label: 'Friends Quick, four players', seats: 4 }),
  ])
  for (const run of runs) if (run.status === 'rejected') console.error(run.reason)
  if (runs.some(run => run.status === 'rejected')) process.exitCode = 1
} finally { proxy.close() }
