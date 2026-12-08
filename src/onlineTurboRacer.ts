import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Seat = 0 | 1
type Player = { id: string; name: string; lane: 0 | 1 | 2; score: number; crashed: boolean }
type Reply = (result: { ok: true } | { ok: false; error: string }) => void
type Result = { winner: Seat | null; reason: 'score' | 'left' | 'disconnect' }
type Match = {
  id: string
  mode: 'friends' | 'online'
  seed: number
  players: [Player, Player]
  result: Result | null
  disconnects: Partial<Record<Seat, ReturnType<typeof setTimeout>>>
}

export function attachOnlineTurboRacer(namespace: Namespace) {
  const connected = new Map<string, Socket>()
  const queue = new Set<string>()
  const botTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const rooms = new Map<string, { id: string; name: string }>()
  const roomByPlayer = new Map<string, string>()
  const matches = new Map<string, Match>()

  function seatOf(match: Match, id: string): Seat {
    return match.players[0].id === id ? 0 : 1
  }

  function publish(id: string, transient = false) {
    const match = matches.get(id)
    const seat = match ? seatOf(match, id) : null
    const rival = match && seat !== null ? match.players[seat === 0 ? 1 : 0] : null
    const socket = connected.get(id)
    const channel = transient ? socket?.volatile : socket
    channel?.emit('racer:state', {
      queued: queue.has(id),
      roomCode: roomByPlayer.get(id) ?? null,
      match: match && seat !== null && rival ? {
        id: match.id,
        mode: match.mode,
        seed: match.seed,
        seat,
        players: match.players.map(p => ({ name: p.name, lane: p.lane, score: p.score, crashed: p.crashed })),
        result: match.result,
        opponentConnected: isBotId(rival.id) || connected.has(rival.id),
      } : null,
    })
  }

  function publishMatch(match: Match) {
    for (const p of match.players) if (!isBotId(p.id) && matches.get(p.id) === match) publish(p.id)
  }

  function clearLobby(id: string) {
    queue.delete(id)
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
    const code = roomByPlayer.get(id)
    if (code) rooms.delete(code)
    roomByPlayer.delete(id)
  }

  function runBotRacer(match: Match) {
    const botSeat = match.players.findIndex(p => isBotId(p.id))
    if (botSeat < 0) return
    const humanSeat: Seat = botSeat === 0 ? 1 : 0
    const bot = match.players[botSeat]
    const interval = setInterval(() => {
      if (match.result || bot.crashed || !matches.has(match.players[humanSeat].id)) {
        clearInterval(interval)
        return
      }
      if (Math.random() < .28) bot.lane = ([0, 1, 2] as const)[Math.floor(Math.random() * 3)]
      bot.score += 12 + Math.floor(Math.random() * 14)
      const human = match.players[humanSeat]
      const shouldCrash = (human.crashed && bot.score > human.score + 40) || (bot.score > 480 && Math.random() < .08)
      if (shouldCrash) {
        bot.crashed = true
        if (human.crashed) {
          const [a, b] = match.players
          finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
        }
        publishMatch(match)
        clearInterval(interval)
        return
      }
      publish(human.id, true)
    }, 500)
    interval.unref()
  }

  function start(mode: Match['mode'], p0: { id: string; name: string }, p1: { id: string; name: string }) {
    clearLobby(p0.id)
    clearLobby(p1.id)
    const match: Match = {
      id: randomUUID(),
      mode,
      seed: randomInt(1, 2_000_000_000),
      players: [
        { id: p0.id, name: p0.name, lane: 1, score: 0, crashed: false },
        { id: p1.id, name: p1.name, lane: 1, score: 0, crashed: false },
      ],
      result: null,
      disconnects: {},
    }
    matches.set(p0.id, match)
    matches.set(p1.id, match)
    publishMatch(match)
    runBotRacer(match)
  }

  function finish(match: Match, result: Result) {
    match.result = result
    Object.values(match.disconnects).forEach(clearTimeout)
    match.disconnects = {}
    setTimeout(() => {
      for (const p of match.players) {
        if (matches.get(p.id) !== match) continue
        matches.delete(p.id)
        publish(p.id)
      }
    }, 5 * 60_000).unref()
  }

  namespace.use(async (socket, next) => {
    const account = await authenticatedAccount(socket.handshake.auth?.token).catch(() => undefined)
    if (!account) return next(new Error('Sign in to play Turbo Racer online.'))
    socket.data.player = { id: account.id, name: account.name }
    next()
  })

  namespace.on('connection', socket => {
    const player = socket.data.player as { id: string; name: string }
    const previous = connected.get(player.id)
    connected.set(player.id, socket)
    if (previous && previous !== socket) previous.disconnect(true)

    const current = matches.get(player.id)
    if (current) {
      const seat = seatOf(current, player.id)
      clearTimeout(current.disconnects[seat])
      delete current.disconnects[seat]
      publishMatch(current)
    } else {
      publish(player.id)
    }

    socket.on('racer:create', (reply: Reply) => {
      if (typeof reply !== 'function') return
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current race first.' })
      clearLobby(player.id)
      let code = ''
      do { code = randomBytes(3).toString('hex').toUpperCase() } while (rooms.has(code))
      rooms.set(code, player)
      roomByPlayer.set(player.id, code)
      publish(player.id)
      reply({ ok: true })
    })

    socket.on('racer:join', (rawCode: unknown, reply: Reply) => {
      if (typeof reply !== 'function') return
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current race first.' })
      const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : ''
      const host = rooms.get(code)
      if (!host || host.id === player.id) return reply({ ok: false, error: 'Room not found. Check the code.' })
      start('friends', host, player)
      reply({ ok: true })
    })

    socket.on('racer:find', (reply: Reply) => {
      if (typeof reply !== 'function') return
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current race first.' })
      clearLobby(player.id)
      const rivalId = [...queue].find(id => id !== player.id && connected.has(id))
      if (rivalId) {
        const rivalSocket = connected.get(rivalId)
        const rival = rivalSocket?.data.player as { id: string; name: string } | undefined
        if (rival) {
          start('online', rival, player)
          return reply({ ok: true })
        }
      }
      queue.add(player.id)
      publish(player.id)
      const timer = setTimeout(() => {
        if (!queue.has(player.id) || !connected.has(player.id)) return
        start('online', player, makeBot([player.name]))
      }, ONLINE_BOT_WAIT_MS)
      timer.unref()
      botTimers.set(player.id, timer)
      reply({ ok: true })
    })

    socket.on('racer:cancel', (reply: Reply) => {
      clearLobby(player.id)
      publish(player.id)
      reply?.({ ok: true })
    })

    socket.on('racer:progress', (payload: { id?: unknown; lane?: unknown; score?: unknown; crashed?: unknown }) => {
      const match = matches.get(player.id)
      if (!match || match.id !== payload?.id || match.result) return
      const seat = seatOf(match, player.id)
      const p = match.players[seat]
      if (p.crashed) return
      const oldLane = p.lane
      const oldScore = p.score
      if (payload.lane === 0 || payload.lane === 1 || payload.lane === 2) p.lane = payload.lane
      if (typeof payload.score === 'number' && Number.isFinite(payload.score) && payload.score >= p.score) {
        p.score = Math.round(payload.score)
      }
      if (payload.crashed === true) p.crashed = true

      if (match.players[0].crashed && match.players[1].crashed) {
        const [a, b] = match.players
        const winner: Seat | null = a.score === b.score ? null : a.score > b.score ? 0 : 1
        finish(match, { winner, reason: 'score' })
      }
      if (p.crashed) publishMatch(match)
      else if (p.lane !== oldLane || p.score !== oldScore) publish(match.players[seat === 0 ? 1 : 0].id, true)
    })

    socket.on('racer:leave', (matchId: unknown, reply: Reply) => {
      const match = matches.get(player.id)
      if (!match || match.id !== matchId) return reply?.({ ok: true })
      const seat = seatOf(match, player.id)
      const other: Seat = seat === 0 ? 1 : 0
      if (!match.result) finish(match, { winner: other, reason: 'left' })
      matches.delete(player.id)
      publish(player.id)
      publishMatch(match)
      reply?.({ ok: true })
    })

    socket.on('disconnect', () => {
      if (connected.get(player.id) !== socket) return
      connected.delete(player.id)
      clearLobby(player.id)
      const match = matches.get(player.id)
      if (!match || match.result) return
      const seat = seatOf(match, player.id)
      const other: Seat = seat === 0 ? 1 : 0
      publish(match.players[other].id)
      match.disconnects[seat] = setTimeout(() => {
        if (!match.result) finish(match, { winner: other, reason: 'disconnect' })
        publishMatch(match)
      }, 20_000)
    })
  })
}

