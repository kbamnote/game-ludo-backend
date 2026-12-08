import { randomBytes, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { HOLES, HOLE_MS, LIMIT, rollPutt, validPutt, type Point, type Putt } from './miniGolfRules.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Reply = (reply: { ok: true } | { ok: false; error: string }) => void
type Player = { id: string; name: string }
type Lobby = { size: number; code: string | null; players: Player[] }
type RoundPlayer = Player & {
  point: Point; strokes: number[]; sunk: boolean; withdrawn: boolean; readyAt: number
  last: { from: Point; putt: Putt; at: number; duration: number; result: 'cup' | 'water' | 'green' } | null
}
type Match = {
  id: string; players: RoundPlayer[]; hole: number; deadline: number
  phase: 'playing' | 'scores' | 'finished'; timer?: ReturnType<typeof setTimeout>
}

export function attachOnlineMiniGolf(namespace: Namespace) {
  const sockets = new Map<string, Socket>()
  const rooms = new Map<string, Lobby>()
  const queues = new Map<number, Lobby>()
  const waiting = new Map<string, Lobby>()
  const botTimers = new Map<Lobby, ReturnType<typeof setTimeout>>()
  const matches = new Map<string, Match>()

  function publish(id: string) {
    const lobby = waiting.get(id), match = matches.get(id)
    const now = Date.now()
    sockets.get(id)?.emit('golf:state', {
      lobby: lobby ? { code: lobby.code, size: lobby.size, names: lobby.players.map(p => p.name) } : null,
      match: match ? {
        id: match.id, seat: match.players.findIndex(p => p.id === id), hole: match.hole,
        phase: match.phase, deadline: match.deadline, now,
        players: match.players.map((p, seat) => ({
          seat, name: p.name, point: p.point, strokes: p.strokes, sunk: p.sunk, withdrawn: p.withdrawn,
          online: isBotId(p.id) || sockets.has(p.id), readyAt: p.readyAt, last: p.last,
        })),
      } : null,
    })
  }

  function broadcast(match: Match) {
    for (const p of match.players) if (!isBotId(p.id) && matches.get(p.id) === match) publish(p.id)
  }

  function drop(id: string) {
    const lobby = waiting.get(id)
    if (!lobby) return
    waiting.delete(id)
    lobby.players = lobby.players.filter(p => p.id !== id)
    if (!lobby.players.length) {
      clearTimeout(botTimers.get(lobby))
      botTimers.delete(lobby)
      if (lobby.code) rooms.delete(lobby.code)
      else queues.delete(lobby.size)
    } else lobby.players.forEach(p => publish(p.id))
  }

  function done(match: Match, p: RoundPlayer) {
    return p.withdrawn || p.sunk || p.strokes[match.hole] >= LIMIT
  }

  function scheduleBotPutt(match: Match, p: RoundPlayer, holeIndex: number) {
    if (!isBotId(p.id) || match.phase !== 'playing' || match.hole !== holeIndex || done(match, p)) return
    const wait = Math.max(0, p.readyAt - Date.now()) + 1200 + Math.floor(Math.random() * 900)
    setTimeout(() => {
      if (match.phase !== 'playing' || match.hole !== holeIndex || done(match, p)) return
      const hole = HOLES[holeIndex]
      const dx = hole.cup.x - p.point.x
      const dz = hole.cup.z - p.point.z
      const dist = Math.hypot(dx, dz) || 1
      const scale = Math.min(.92, Math.max(.22, dist / 9.5))
      const jitter = (Math.random() - .5) * .16
      const candidate: Putt = {
        x: Math.max(-1, Math.min(1, (dx / dist) * scale + jitter)),
        z: Math.max(-1, Math.min(1, (dz / dist) * scale - jitter)),
      }
      const putt: Putt = validPutt(candidate) ? candidate : { x: 0, z: -.45 }
      const now = Date.now()
      const roll = rollPutt(hole, p.point, putt, now, false)
      p.last = { from: p.point, putt, at: now, duration: roll.duration, result: roll.result }
      p.point = roll.end
      p.strokes[holeIndex] += 1
      p.sunk = roll.result === 'cup'
      p.readyAt = now + roll.duration
      if (match.players.every(member => done(match, member))) showScores(match)
      else {
        broadcast(match)
        scheduleBotPutt(match, p, holeIndex)
      }
    }, wait).unref()
  }

  function showScores(match: Match) {
    if (match.phase !== 'playing') return
    clearTimeout(match.timer)
    for (const p of match.players) if (!done(match, p)) p.strokes[match.hole] = LIMIT
    const final = match.hole === HOLES.length - 1 || match.players.every(p => p.withdrawn)
    match.phase = final ? 'finished' : 'scores'
    match.deadline = final ? 0 : Date.now() + 4600
    broadcast(match)
    if (final) {
      setTimeout(() => {
        for (const p of match.players) if (matches.get(p.id) === match) { matches.delete(p.id); publish(p.id) }
      }, 5 * 60_000).unref()
    } else match.timer = setTimeout(() => startHole(match, match.hole + 1), 4600).unref()
  }

  function startHole(match: Match, hole: number) {
    match.hole = hole
    match.phase = 'playing'
    match.deadline = Date.now() + HOLE_MS
    for (const p of match.players) {
      p.point = HOLES[hole].tee
      p.strokes[hole] = p.withdrawn ? LIMIT : 0
      p.sunk = false
      p.readyAt = 0
      p.last = null
    }
    match.timer = setTimeout(() => showScores(match), HOLE_MS).unref()
    broadcast(match)
    for (const p of match.players) if (isBotId(p.id)) scheduleBotPutt(match, p, hole)
  }

  function startLobbyMatch(lobby: Lobby) {
    clearTimeout(botTimers.get(lobby))
    botTimers.delete(lobby)
    if (lobby.code) rooms.delete(lobby.code)
    else queues.delete(lobby.size)
    const match: Match = {
      id: randomUUID(), hole: 0, deadline: 0, phase: 'playing',
      players: lobby.players.map(p => ({ ...p, point: HOLES[0].tee, strokes: [], sunk: false, withdrawn: false, readyAt: 0, last: null })),
    }
    for (const p of match.players) { waiting.delete(p.id); matches.set(p.id, match) }
    startHole(match, 0)
  }

  function seat(lobby: Lobby, player: Player) {
    lobby.players.push(player)
    waiting.set(player.id, lobby)
    if (lobby.players.length < lobby.size) {
      lobby.players.forEach(p => publish(p.id))
      if (!lobby.code && !botTimers.has(lobby)) {
        const timer = setTimeout(() => {
          botTimers.delete(lobby)
          if (!lobby.players.length || lobby.players.length >= lobby.size) return
          if (queues.get(lobby.size) !== lobby) return
          while (lobby.players.length < lobby.size) {
            lobby.players.push(makeBot(lobby.players.map(p => p.name)))
          }
          startLobbyMatch(lobby)
        }, ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(lobby, timer)
      }
      return
    }
    startLobbyMatch(lobby)
  }

  namespace.use(async (socket, next) => {
    try {
      const account = await authenticatedAccount(socket.handshake.auth?.token)
      if (!account) return next(new Error('Sign in to play Mini Golf online.'))
      socket.data.golfPlayer = { id: account.id, name: account.name }
      next()
    } catch { next(new Error('Mini Golf is temporarily unavailable.')) }
  })
  namespace.on('connection', socket => {
    const player: Player = socket.data.golfPlayer
    const id = player.id
    const old = sockets.get(id)
    sockets.set(id, socket)
    old?.disconnect()
    const match = matches.get(id)
    if (match) broadcast(match)
    else publish(id)
    const current = () => sockets.get(id) === socket
    const inMatch = () => {
      const active = matches.get(id)
      return !!active && active.phase !== 'finished'
    }
    function enter(lobby: Lobby, ack: Reply) {
      if (inMatch()) return ack({ ok: false, error: 'Leave your current round first.' })
      if (waiting.get(id) !== lobby) { drop(id); matches.delete(id); seat(lobby, player) }
      ack({ ok: true })
    }
    socket.on('golf:create', (size: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (size !== 2 && size !== 3 && size !== 4) return ack({ ok: false, error: 'Choose 2–4 players.' })
      if (inMatch()) return ack({ ok: false, error: 'Leave your current round first.' })
      let code: string
      do { code = randomBytes(3).toString('hex').toUpperCase() } while (rooms.has(code))
      const lobby = { size, code, players: [] }
      rooms.set(code, lobby)
      enter(lobby, ack)
    })
    socket.on('golf:join', (code: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const lobby = typeof code === 'string' ? rooms.get(code) : undefined
      if (!lobby) return ack({ ok: false, error: 'Room not found.' })
      enter(lobby, ack)
    })
    socket.on('golf:find', (size: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (size !== 2 && size !== 3 && size !== 4) return ack({ ok: false, error: 'Choose 2–4 players.' })
      if (inMatch()) return ack({ ok: false, error: 'Leave your current round first.' })
      const lobby = queues.get(size) ?? { size, code: null, players: [] }
      queues.set(size, lobby)
      enter(lobby, ack)
    })
    socket.on('golf:cancel', (ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      drop(id)
      publish(id)
      ack({ ok: true })
    })
    socket.on('golf:putt', (data: { id?: unknown; hole?: unknown; strokes?: unknown; putt?: unknown } | null, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id), now = Date.now()
      if (!match || match.id !== data?.id || match.phase !== 'playing' || match.hole !== data.hole || now >= match.deadline) {
        return ack({ ok: false, error: 'This hole has closed.' })
      }
      const p = match.players.find(p => p.id === id)!
      if (done(match, p) || p.readyAt > now || p.strokes[match.hole] !== data.strokes) {
        return ack({ ok: false, error: 'Wait for your ball to settle.' })
      }
      if (!validPutt(data.putt)) return ack({ ok: false, error: 'Invalid putt.' })
      const from = p.point
      const roll = rollPutt(HOLES[match.hole], from, data.putt, now, false)
      p.point = roll.end
      p.strokes[match.hole] = Math.min(LIMIT, p.strokes[match.hole] + (roll.result === 'water' ? 2 : 1))
      p.sunk = roll.result === 'cup'
      p.readyAt = now + roll.duration
      p.last = { from, putt: data.putt, at: now, duration: roll.duration, result: roll.result }
      broadcast(match)
      setTimeout(() => {
        if (match.phase !== 'playing' || match.hole !== data.hole) return
        if (match.players.every(p => done(match, p) && p.readyAt <= Date.now())) showScores(match)
        else broadcast(match)
      }, roll.duration).unref()
      ack({ ok: true })
    })
    socket.on('golf:leave', (matchId: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id)
      if (match?.id === matchId && match) {
        const p = match.players.find(p => p.id === id)!
        if (match.phase !== 'finished') { p.withdrawn = true; p.readyAt = 0; p.last = null }
        matches.delete(id)
        if (match.phase === 'playing' && match.players.every(p => done(match, p) && p.readyAt <= Date.now())) showScores(match)
        else broadcast(match)
      }
      publish(id)
      ack({ ok: true })
    })
    socket.on('disconnect', () => {
      if (!current()) return
      sockets.delete(id)
      drop(id)
      const match = matches.get(id)
      if (match) broadcast(match)
    })
  })
}
