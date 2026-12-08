import { randomBytes, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { newRound, isFrameCount, resolveDelivery, validShot, withdrawBowler, type BowlRound, type FrameCount } from './bowlingRules.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Reply = (value: { ok: boolean; error?: string }) => void
type Bowler = { id: string; name: string }
type Lobby = { size: number; length: FrameCount; code: string | null; players: Bowler[] }
type Match = { round: BowlRound; ids: string[]; timer?: ReturnType<typeof setTimeout>; deadline: number }
const TURN_MS = 45_000

export function attachOnlineBowling(namespace: Namespace) {
  const sockets = new Map<string, Socket>()
  const rooms = new Map<string, Lobby>()
  const queues = new Map<string, Lobby>()
  const waiting = new Map<string, Lobby>()
  const botTimers = new Map<Lobby, ReturnType<typeof setTimeout>>()
  const matches = new Map<string, Match>()
  const queueKey = ({ size, length }: Lobby) => size + ':' + length

  function publish(id: string) {
    const lobby = waiting.get(id), match = matches.get(id)
    sockets.get(id)?.emit('bowl:state', {
      lobby: lobby ? { code: lobby.code, size: lobby.size, length: lobby.length, names: lobby.players.map(p => p.name) } : null,
      match: match ? { round: match.round, seat: match.ids.indexOf(id), online: match.ids.map(i => isBotId(i) || sockets.has(i)),
        deadline: match.deadline, now: Date.now() } : null,
    })
  }
  function broadcast(match: Match) {
    match.ids.forEach(id => { if (!isBotId(id) && matches.get(id) === match) publish(id) })
  }
  function removeLobby(lobby: Lobby) {
    clearTimeout(botTimers.get(lobby))
    botTimers.delete(lobby)
    if (lobby.code) rooms.delete(lobby.code)
    else queues.delete(queueKey(lobby))
  }
  function drop(id: string) {
    const lobby = waiting.get(id)
    if (!lobby) return
    waiting.delete(id)
    lobby.players = lobby.players.filter(p => p.id !== id)
    if (lobby.players.length) lobby.players.forEach(p => publish(p.id))
    else removeLobby(lobby)
  }
  function schedule(match: Match) {
    clearTimeout(match.timer)
    const available = Math.max(Date.now(), match.round.last?.ends ?? 0)
    match.deadline = match.round.finished ? 0 : available + TURN_MS
    if (match.round.finished) {
      match.timer = setTimeout(() => match.ids.forEach(id => {
        if (matches.get(id) === match) { matches.delete(id); publish(id) }
      }), 5 * 60_000).unref()
    } else if (isBotId(match.ids[match.round.turn])) {
      match.timer = setTimeout(() => {
        match.round = resolveDelivery(match.round, {
          x: (Math.random() - .5) * .24,
          aim: (Math.random() - .5) * .16,
          power: .78 + Math.random() * .18,
          hook: (Math.random() - .5) * .22,
        }, Date.now())
        schedule(match)
      }, Math.max(0, available - Date.now()) + 900).unref()
    } else {
      match.timer = setTimeout(() => {
        // A missed shot is scored as a gutter ball, so one away player cannot stall the game.
        match.round = resolveDelivery(match.round, { x: .65, aim: 1, power: 1, hook: 0 }, Date.now())
        schedule(match)
      }, match.deadline - Date.now()).unref()
    }
    broadcast(match)
  }
  function startLobbyMatch(lobby: Lobby) {
    removeLobby(lobby)
    const match = { round: newRound(randomUUID(), lobby.players.map(p => p.name), lobby.length),
      ids: lobby.players.map(p => p.id), deadline: 0 }
    match.ids.forEach(id => { waiting.delete(id); matches.set(id, match) })
    schedule(match)
  }
  function enter(lobby: Lobby, bowler: Bowler, reply: Reply) {
    if (waiting.get(bowler.id) !== lobby) {
      drop(bowler.id)
      matches.delete(bowler.id)
      lobby.players.push(bowler)
      waiting.set(bowler.id, lobby)
      if (lobby.players.length === lobby.size) {
        startLobbyMatch(lobby)
      } else {
        lobby.players.forEach(p => publish(p.id))
        if (!lobby.code && !botTimers.has(lobby)) {
          const timer = setTimeout(() => {
            botTimers.delete(lobby)
            if (!lobby.players.length || lobby.players.length >= lobby.size) return
            if (queues.get(queueKey(lobby)) !== lobby) return
            while (lobby.players.length < lobby.size) {
              lobby.players.push(makeBot(lobby.players.map(p => p.name)))
            }
            startLobbyMatch(lobby)
          }, ONLINE_BOT_WAIT_MS)
          timer.unref()
          botTimers.set(lobby, timer)
        }
      }
    }
    reply({ ok: true })
  }

  namespace.use(async (socket, next) => {
    try {
      const account = await authenticatedAccount(socket.handshake.auth?.token)
      if (!account) return next(new Error('Sign in to play Bowling online.'))
      socket.data.bowler = { id: account.id, name: account.name }
      next()
    } catch { next(new Error('Bowling is temporarily unavailable.')) }
  })
  namespace.on('connection', socket => {
    const bowler: Bowler = socket.data.bowler
    const { id } = bowler
    const old = sockets.get(id)
    sockets.set(id, socket)
    old?.disconnect()
    const existing = matches.get(id)
    if (existing) broadcast(existing)
    else publish(id)

    const current = (reply: unknown): reply is Reply => sockets.get(id) === socket && typeof reply === 'function'
    function mayEnter(reply: Reply) {
      const match = matches.get(id)
      if (!match || match.round.finished) return true
      reply({ ok: false, error: 'Leave the current match first.' })
      return false
    }
    function enqueue(privateRoom: boolean, setup: { size?: unknown; length?: unknown } | null, reply?: Reply) {
      if (!current(reply) || !mayEnter(reply)) return
      const { size, length } = setup ?? {}
      if ((size !== 2 && size !== 3 && size !== 4) || !isFrameCount(length)) {
        return reply({ ok: false, error: 'Choose 2–4 players and a match length.' })
      }
      const lobby: Lobby = { size, length, code: null, players: [] }
      if (privateRoom) {
        do { lobby.code = randomBytes(3).toString('hex').toUpperCase() } while (rooms.has(lobby.code))
        rooms.set(lobby.code, lobby)
      } else {
        const key = queueKey(lobby), queued = queues.get(key)
        if (queued) return enter(queued, bowler, reply)
        queues.set(key, lobby)
      }
      enter(lobby, bowler, reply)
    }
    socket.on('bowl:create', (setup, reply) => enqueue(true, setup, reply))
    socket.on('bowl:find', (setup, reply) => enqueue(false, setup, reply))
    socket.on('bowl:join', (code: unknown, reply?: Reply) => {
      if (!current(reply) || !mayEnter(reply)) return
      const lobby = typeof code === 'string' ? rooms.get(code) : undefined
      if (!lobby) return reply({ ok: false, error: 'Room not found.' })
      enter(lobby, bowler, reply)
    })
    socket.on('bowl:cancel', (reply?: Reply) => {
      if (!current(reply)) return
      drop(id); publish(id); reply({ ok: true })
    })
    socket.on('bowl:roll', (input: { id?: unknown; sequence?: unknown; shot?: unknown } | null, reply?: Reply) => {
      if (!current(reply)) return
      const match = matches.get(id), now = Date.now()
      if (!match || match.round.finished || match.round.id !== input?.id ||
        match.round.sequence !== input.sequence || match.ids[match.round.turn] !== id ||
        (match.round.last?.ends ?? 0) > now || now >= match.deadline) {
        return reply({ ok: false, error: 'Wait for your turn.' })
      }
      if (!validShot(input.shot)) return reply({ ok: false, error: 'Invalid delivery.' })
      match.round = resolveDelivery(match.round, input.shot, now)
      schedule(match)
      reply({ ok: true })
    })
    socket.on('bowl:leave', (matchId: unknown, reply?: Reply) => {
      if (!current(reply)) return
      const match = matches.get(id)
      if (match && match.round.id === matchId) {
        const previousTurn = match.round.turn
        if (!match.round.finished) match.round = withdrawBowler(match.round, match.ids.indexOf(id))
        matches.delete(id)
        if (!match.ids.some(member => matches.get(member) === match)) clearTimeout(match.timer)
        else if (match.round.finished || match.round.turn !== previousTurn) schedule(match)
        else broadcast(match)
      }
      publish(id); reply({ ok: true })
    })
    socket.on('disconnect', () => {
      if (sockets.get(id) !== socket) return
      sockets.delete(id); drop(id)
      const match = matches.get(id)
      if (match) broadcast(match)
    })
  })
}
