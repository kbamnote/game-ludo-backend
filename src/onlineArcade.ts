import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

export type ArcadeGameId =
  | 'coin-flip'
  | 'stack-tower'
  | 'ziga-tower'
  | 'basketball'
  | 'penalty-kick'
  | 'knife-hit'
  | 'gravity-flip'
  | 'cannon-siege'
  | 'bomb-tag'
  | 'tank-battle'
  | 'card-duel'
const VALID_GAMES = new Set<ArcadeGameId>([
  'coin-flip',
  'stack-tower',
  'ziga-tower',
  'basketball',
  'penalty-kick',
  'knife-hit',
  'gravity-flip',
  'cannon-siege',
  'bomb-tag',
  'tank-battle',
  'card-duel',
])

type Seat = 0 | 1
type Player = { id: string; name: string; score: number; over: boolean }
type Reply = (result: { ok: true } | { ok: false; error: string }) => void
type Result = { winner: Seat | null; reason: 'score' | 'collapse' | 'left' | 'disconnect' }
type MatchLifecycle = 'WAITING' | 'MATCH_FOUND' | 'IN_GAME' | 'COMPLETED' | 'DISCONNECTED' | 'RECONNECTING'

type Match = {
  id: string
  game: ArcadeGameId
  mode: 'friends' | 'online'
  seed: number
  lifecycle: MatchLifecycle
  seq: number
  recentEvents: Array<Record<string, unknown> & { matchId: string; seq: number; eventId: string }>
  lastHitAt: Partial<Record<Seat, number>>
  lastCardWinAt: number
  players: [Player, Player]
  turn: Seat
  round: number
  pendingLocks: Partial<Record<Seat, { zone: string; style?: string }>>
  result: Result | null
  disconnects: Partial<Record<Seat, ReturnType<typeof setTimeout>>>
}

export function attachOnlineArcade(namespace: Namespace) {
  const connected = new Map<string, Socket>()
  const queueByGame = new Map<ArcadeGameId, Set<string>>()
  const queuedGameByPlayer = new Map<string, ArcadeGameId>()
  const botTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const rooms = new Map<string, { game: ArcadeGameId; host: { id: string; name: string } }>()
  const roomByPlayer = new Map<string, string>()
  const matches = new Map<string, Match>()

  const PENALTY_ZONES = ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'] as const

  function seatOf(match: Match, id: string): Seat {
    return match.players[0].id === id ? 0 : 1
  }

  function publish(id: string) {
    const match = matches.get(id)
    const seat = match ? seatOf(match, id) : null
    const code = roomByPlayer.get(id) ?? null
    connected.get(id)?.emit('arcade:state', {
      queued: queuedGameByPlayer.has(id),
      roomCode: code,
      match: match && seat !== null ? {
        id: match.id,
        game: match.game,
        mode: match.mode,
        seed: match.seed,
        lifecycle: match.lifecycle,
        seq: match.seq,
        seat,
        turn: match.turn,
        round: match.round,
        locked: Boolean(match.pendingLocks[seat]),
        players: match.players.map(p => ({ name: p.name, score: p.score, over: p.over })),
        result: match.result,
        opponentConnected: isBotId(match.players[seat === 0 ? 1 : 0].id) || connected.has(match.players[seat === 0 ? 1 : 0].id),
      } : null,
    })
  }

  function publishMatch(match: Match) {
    for (const p of match.players) if (!isBotId(p.id) && matches.get(p.id) === match) publish(p.id)
  }

  function emitMatchEvent(match: Match, event: Record<string, unknown>) {
    match.seq += 1
    const envelope = { matchId: match.id, seq: match.seq, eventId: randomUUID(), ...event }
    // Buffer non-high-frequency events for reconnect state recovery
    if (event.type !== 'move') {
      match.recentEvents.push(envelope)
      if (match.recentEvents.length > 24) match.recentEvents.shift()
    }
    for (const p of match.players) {
      if (!isBotId(p.id) && matches.get(p.id) === match) connected.get(p.id)?.emit('arcade:event', envelope)
    }
  }

  function clearLobby(id: string) {
    const g = queuedGameByPlayer.get(id)
    if (g) queueByGame.get(g)?.delete(id)
    queuedGameByPlayer.delete(id)
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
    const code = roomByPlayer.get(id)
    if (code) rooms.delete(code)
    roomByPlayer.delete(id)
  }

  function scheduleArcadeBot(match: Match) {
    const botSeat = match.players.findIndex(p => isBotId(p.id)) as Seat | -1
    if (botSeat === -1 || match.result) return
    const other: Seat = botSeat === 0 ? 1 : 0

    if (match.game === 'penalty-kick') {
      if (match.pendingLocks[botSeat]) return
      setTimeout(() => {
        if (match.result || match.pendingLocks[botSeat]) return
        match.pendingLocks[botSeat] = {
          zone: PENALTY_ZONES[randomInt(PENALTY_ZONES.length)],
          style: 'normal',
        }
        const kickerSeat = (match.round % 2) as Seat
        const keeperSeat = (kickerSeat === 0 ? 1 : 0) as Seat
        const kick = match.pendingLocks[kickerSeat]
        const dive = match.pendingLocks[keeperSeat]
        if (kick && dive) {
          const saved = kick.zone === dive.zone
          if (!saved) match.players[kickerSeat].score += 1
          match.round += 1
          match.pendingLocks = {}
          emitMatchEvent(match, { type: 'resolve', kick: kick.zone, dive: dive.zone, style: kick.style ?? 'normal', saved, kickerSeat })
          if (match.round >= 6 && match.players[0].score !== match.players[1].score) {
            finish(match, { winner: match.players[0].score > match.players[1].score ? 0 : 1, reason: 'score' })
          }
        }
        publishMatch(match)
        if (!match.result) scheduleArcadeBot(match)
      }, 750).unref()
      return
    }

    if (match.turn !== botSeat) return
    if (match.game === 'coin-flip' || match.game === 'ziga-tower' || match.game === 'basketball' || match.game === 'cannon-siege' || match.game === 'bomb-tag') {
      setTimeout(() => {
        if (match.result || match.turn !== botSeat) return
        if (match.game === 'coin-flip') {
          const pick = randomInt(2) === 0 ? 'heads' : 'tails'
          const outcome = randomInt(2) === 0 ? 'heads' : 'tails'
          const winnerSeat: Seat = outcome === pick ? botSeat : other
          match.players[winnerSeat].score += 1
          match.round += 1
          match.turn = other
          emitMatchEvent(match, { type: 'flip', pick, outcome, caller: botSeat, winnerSeat })
          if (match.round >= 5) {
            const [a, b] = match.players
            finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
          }
        } else if (match.game === 'ziga-tower') {
          const collapse = Math.random() < Math.min(.28, .04 + match.players[botSeat].score * .025)
          if (collapse) {
            match.players[botSeat].over = true
            finish(match, { winner: other, reason: 'collapse' })
          } else {
            match.players[botSeat].score += 1
            match.turn = other
          }
          emitMatchEvent(match, { type: 'pull', collapse, by: botSeat })
        } else if (match.game === 'basketball') {
          const pts = [0, 2, 2, 3][randomInt(4)]
          match.players[botSeat].score += pts
          match.round += 1
          match.turn = other
          emitMatchEvent(match, { type: 'shot', points: pts, by: botSeat })
          if (match.round >= 10) {
            const [a, b] = match.players
            finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
          }
        } else if (match.game === 'cannon-siege') {
          const dmg = 15 + randomInt(16)
          match.players[botSeat].score = Math.min(100, match.players[botSeat].score + dmg)
          match.round += 1
          match.turn = other
          emitMatchEvent(match, { type: 'fire', damage: dmg, by: botSeat })
          if (match.players[botSeat].score >= 100) finish(match, { winner: botSeat, reason: 'score' })
        } else if (match.game === 'bomb-tag') {
          if (Math.random() < .18) {
            match.players[other].score += 1
            match.round += 1
            match.turn = other
            emitMatchEvent(match, { type: 'boom', victim: botSeat })
            if (match.players[other].score >= 2 || match.round >= 3) {
              const [a, b] = match.players
              finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
            }
          } else {
            match.turn = other
            emitMatchEvent(match, { type: 'pass', by: botSeat, fuseLeft: 2 + randomInt(4) })
          }
        }
        publishMatch(match)
        scheduleArcadeBot(match)
      }, 950).unref()
    }
  }

  function startBotInterval(match: Match) {
    const botSeat = match.players.findIndex(p => isBotId(p.id)) as Seat | -1
    if (botSeat === -1) return
    const other: Seat = botSeat === 0 ? 1 : 0
    if (match.game !== 'stack-tower' && match.game !== 'knife-hit' && match.game !== 'gravity-flip'
      && match.game !== 'tank-battle' && match.game !== 'card-duel') return

    const timer = setInterval(() => {
      if (match.result || !matches.has(match.players[other].id)) {
        clearInterval(timer)
        return
      }
      const bot = match.players[botSeat]
      const human = match.players[other]
      if (match.game === 'stack-tower' || match.game === 'knife-hit' || match.game === 'gravity-flip') {
        if (bot.over) return
        bot.score += match.game === 'gravity-flip' ? 4 + randomInt(5) : 1 + randomInt(2)
        if ((human.over && bot.score > human.score + 2) || (bot.score > 14 && Math.random() < .14)) {
          bot.over = true
        }
        if (human.over && bot.over) {
          const [a, b] = match.players
          finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
        }
        publishMatch(match)
      } else if (match.game === 'tank-battle') {
        emitMatchEvent(match, { type: 'fire', by: botSeat, angle: (Math.random() - .5) * .6 })
        if (Math.random() < .45) {
          const dmg = 20
          bot.score = Math.min(100, bot.score + dmg)
          emitMatchEvent(match, { type: 'hit', by: botSeat, damage: dmg })
          if (bot.score >= 100) finish(match, { winner: botSeat, reason: 'score' })
          publishMatch(match)
        }
      } else if (match.game === 'card-duel') {
        emitMatchEvent(match, { type: 'play', by: botSeat })
      }
    }, 1250)
    timer.unref()
  }

  function start(game: ArcadeGameId, mode: Match['mode'], p0: { id: string; name: string }, p1: { id: string; name: string }) {
    clearLobby(p0.id)
    clearLobby(p1.id)
    const match: Match = {
      id: randomUUID(),
      game,
      mode,
      seed: randomInt(1, 2_000_000_000),
      lifecycle: 'IN_GAME',
      seq: 0,
      recentEvents: [],
      lastHitAt: {},
      lastCardWinAt: 0,
      players: [
        { id: p0.id, name: p0.name, score: 0, over: false },
        { id: p1.id, name: p1.name, score: 0, over: false },
      ],
      turn: 0,
      round: 0,
      pendingLocks: {},
      result: null,
      disconnects: {},
    }
    matches.set(p0.id, match)
    matches.set(p1.id, match)
    publishMatch(match)
    scheduleArcadeBot(match)
    startBotInterval(match)
  }

  function finish(match: Match, result: Result) {
    match.result = result
    match.lifecycle = 'COMPLETED'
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
    if (!account) return next(new Error('Sign in to play online.'))
    socket.data.player = { id: account.id, name: account.name }
    next()
  })

  namespace.on('connection', socket => {
    const player = socket.data.player as { id: string; name: string }
    const previous = connected.get(player.id)
    if (previous && previous !== socket) previous.disconnect(true)
    connected.set(player.id, socket)

    const current = matches.get(player.id)
    if (current) {
      const seat = seatOf(current, player.id)
      clearTimeout(current.disconnects[seat])
      delete current.disconnects[seat]
      if (!current.result) current.lifecycle = 'IN_GAME'
      publishMatch(current)
      // Replay recent non-move events for seamless state recovery after reconnect
      for (const ev of current.recentEvents) {
        socket.emit('arcade:event', ev)
      }
    } else {
      publish(player.id)
    }

    socket.on('arcade:create', (payload: { game?: unknown }, reply: Reply) => {
      if (typeof reply !== 'function') return
      const game = payload?.game as ArcadeGameId
      if (!VALID_GAMES.has(game)) return reply({ ok: false, error: 'Unsupported game.' })
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current match first.' })
      clearLobby(player.id)
      let code = ''
      do { code = randomBytes(3).toString('hex').toUpperCase() } while (rooms.has(code))
      rooms.set(code, { game, host: player })
      roomByPlayer.set(player.id, code)
      publish(player.id)
      reply({ ok: true })
    })

    socket.on('arcade:join', (payload: { game?: unknown; code?: unknown }, reply: Reply) => {
      if (typeof reply !== 'function') return
      const game = payload?.game as ArcadeGameId
      if (!VALID_GAMES.has(game)) return reply({ ok: false, error: 'Unsupported game.' })
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current match first.' })
      const code = typeof payload?.code === 'string' ? payload.code.trim().toUpperCase() : ''
      const room = rooms.get(code)
      if (!room || room.game !== game || room.host.id === player.id) {
        return reply({ ok: false, error: 'Room not found for this game.' })
      }
      start(game, 'friends', room.host, player)
      reply({ ok: true })
    })

    socket.on('arcade:find', (payload: { game?: unknown }, reply: Reply) => {
      if (typeof reply !== 'function') return
      const game = payload?.game as ArcadeGameId
      if (!VALID_GAMES.has(game)) return reply({ ok: false, error: 'Unsupported game.' })
      if (matches.has(player.id)) return reply({ ok: false, error: 'Finish your current match first.' })
      clearLobby(player.id)
      let queue = queueByGame.get(game)
      if (!queue) { queue = new Set(); queueByGame.set(game, queue) }
      const rivalId = [...queue].find(id => id !== player.id && connected.has(id))
      if (rivalId) {
        const rival = connected.get(rivalId)?.data.player as { id: string; name: string } | undefined
        if (rival) {
          start(game, 'online', rival, player)
          return reply({ ok: true })
        }
      }
      queue.add(player.id)
      queuedGameByPlayer.set(player.id, game)
      publish(player.id)
      const timer = setTimeout(() => {
        if (queuedGameByPlayer.get(player.id) !== game || !connected.has(player.id)) return
        start(game, 'online', player, makeBot([player.name]))
      }, ONLINE_BOT_WAIT_MS)
      timer.unref()
      botTimers.set(player.id, timer)
      reply({ ok: true })
    })

    socket.on('arcade:cancel', (reply: Reply) => {
      clearLobby(player.id)
      publish(player.id)
      reply?.({ ok: true })
    })

    socket.on('arcade:action', (payload: { id?: unknown; action?: Record<string, unknown> }, reply?: Reply) => {
      const match = matches.get(player.id)
      if (!match || match.id !== payload?.id || match.result) return reply?.({ ok: false, error: 'No active match.' })
      const seat = seatOf(match, player.id)
      const action = payload.action
      if (!action || typeof action !== 'object') return reply?.({ ok: false, error: 'Invalid action.' })

      if (match.game === 'coin-flip' && action.type === 'flip') {
        if (seat !== match.turn) return reply?.({ ok: false, error: 'Wait for your turn.' })
        const pick = action.side === 'tails' ? 'tails' : 'heads'
        const outcome = randomInt(2) === 0 ? 'heads' : 'tails'
        const winnerSeat: Seat = outcome === pick ? seat : (seat === 0 ? 1 : 0)
        match.players[winnerSeat].score += 1
        match.round += 1
        match.turn = seat === 0 ? 1 : 0
        emitMatchEvent(match, { type: 'flip', pick, outcome, caller: seat, winnerSeat })
        if (match.round >= 5) {
          const [a, b] = match.players
          finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
        }
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if ((match.game === 'stack-tower' || match.game === 'knife-hit' || match.game === 'gravity-flip') && action.type === 'progress') {
        const score = typeof action.score === 'number' ? Math.max(0, Math.round(action.score)) : 0
        const over = action.over === true
        match.players[seat].score = Math.max(match.players[seat].score, score)
        if (over) match.players[seat].over = true
        if (match.players[0].over && match.players[1].over) {
          const [a, b] = match.players
          finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
        }
        publishMatch(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'ziga-tower' && action.type === 'pull') {
        if (seat !== match.turn) return reply?.({ ok: false, error: 'Wait for your turn.' })
        const other: Seat = seat === 0 ? 1 : 0
        const collapse = action.collapse === true
        if (collapse) {
          match.players[seat].over = true
          finish(match, { winner: other, reason: 'collapse' })
        } else {
          match.players[seat].score += 1
          match.turn = other
        }
        emitMatchEvent(match, { ...action, by: seat })
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'basketball' && action.type === 'shot') {
        if (seat !== match.turn) return reply?.({ ok: false, error: 'Wait for your turn.' })
        const points = typeof action.points === 'number' ? Math.max(0, Math.min(6, Math.round(action.points))) : 0
        match.players[seat].score += points
        match.round += 1
        match.turn = seat === 0 ? 1 : 0
        emitMatchEvent(match, { ...action, by: seat })
        if (match.round >= 10) {
          const [a, b] = match.players
          finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
        }
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'penalty-kick' && action.type === 'lock') {
        if (match.pendingLocks[seat]) return reply?.({ ok: false, error: 'Already locked for this kick.' })
        const zone = typeof action.zone === 'string' ? action.zone : 'top-right'
        const style = typeof action.style === 'string' ? action.style : 'normal'
        match.pendingLocks[seat] = { zone, style }
        const kickerSeat = (match.round % 2) as Seat
        const keeperSeat = (kickerSeat === 0 ? 1 : 0) as Seat
        const kick = match.pendingLocks[kickerSeat]
        const dive = match.pendingLocks[keeperSeat]
        if (kick && dive) {
          const saved = kick.zone === dive.zone
          if (!saved) match.players[kickerSeat].score += 1
          match.round += 1
          match.pendingLocks = {}
          emitMatchEvent(match, { type: 'resolve', kick: kick.zone, dive: dive.zone, style: kick.style ?? 'normal', saved, kickerSeat })
          if (match.round >= 6) {
            const [a, b] = match.players
            if (a.score !== b.score) {
              finish(match, { winner: a.score > b.score ? 0 : 1, reason: 'score' })
            }
          }
        }
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'cannon-siege' && action.type === 'fire') {
        if (seat !== match.turn) return reply?.({ ok: false, error: 'Wait for your turn.' })
        const damage = typeof action.damage === 'number' ? Math.max(0, Math.min(50, Math.round(action.damage))) : 0
        match.players[seat].score = Math.min(100, match.players[seat].score + damage)
        match.round += 1
        match.turn = seat === 0 ? 1 : 0
        emitMatchEvent(match, { ...action, by: seat })
        if (match.players[seat].score >= 100) {
          finish(match, { winner: seat, reason: 'score' })
        }
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'bomb-tag' && (action.type === 'pass' || action.type === 'boom')) {
        if (seat !== match.turn) return reply?.({ ok: false, error: 'Not holding the bomb.' })
        const other: Seat = seat === 0 ? 1 : 0
        if (action.type === 'boom') {
          match.players[other].score += 1
          match.round += 1
          match.turn = other
          emitMatchEvent(match, { type: 'boom', victim: seat })
          if (match.players[other].score >= 2 || match.round >= 3) {
            const [a, b] = match.players
            finish(match, { winner: a.score === b.score ? null : a.score > b.score ? 0 : 1, reason: 'score' })
          }
        } else {
          match.turn = other
          emitMatchEvent(match, { type: 'pass', by: seat, fuseLeft: action.fuseLeft })
        }
        publishMatch(match)
        scheduleArcadeBot(match)
        return reply?.({ ok: true })
      }

      if (match.game === 'tank-battle') {
        const other: Seat = seat === 0 ? 1 : 0
        if (action.type === 'move' || action.type === 'fire') {
          emitMatchEvent(match, { ...action, by: seat })
          return reply?.({ ok: true })
        }
        if (action.type === 'hit') {
          const now = Date.now()
          if (now - (match.lastHitAt[seat] ?? 0) < 280) {
            return reply?.({ ok: false, error: 'Hit rate limit exceeded.' })
          }
          match.lastHitAt[seat] = now
          const damage = typeof action.damage === 'number' ? Math.max(0, Math.min(25, Math.round(action.damage))) : 25
          match.players[seat].score = Math.min(100, match.players[seat].score + damage)
          emitMatchEvent(match, { type: 'hit', by: seat, damage })
          if (match.players[seat].score >= 100) {
            finish(match, { winner: seat, reason: 'score' })
          }
          publishMatch(match)
          return reply?.({ ok: true })
        }
        void other
      }

      if (match.game === 'card-duel') {
        if (
          action.type === 'draw' ||
          action.type === 'hit' ||
          action.type === 'stand' ||
          action.type === 'play' ||
          action.type === 'fold' ||
          action.type === 'pass' ||
          action.type === 'pickVariant' ||
          action.type === 'nextRound' ||
          action.type === 'chaal' ||
          action.type === 'blind' ||
          action.type === 'raise' ||
          action.type === 'show' ||
          action.type === 'pack' ||
          action.type === 'seen'
        ) {
          emitMatchEvent(match, { ...action, by: seat })
          return reply?.({ ok: true })
        }
        if (action.type === 'winRound') {
          const now = Date.now()
          if (now - match.lastCardWinAt < 750) {
            return reply?.({ ok: false, error: 'Duplicate round win rejected.' })
          }
          match.lastCardWinAt = now
          match.players[seat].score += 1
          match.round += 1
          emitMatchEvent(match, { type: 'winRound', by: seat })
          if (match.players[seat].score >= 5) {
            finish(match, { winner: seat, reason: 'score' })
          }
          publishMatch(match)
          return reply?.({ ok: true })
        }
      }

      return reply?.({ ok: false, error: 'Unsupported action.' })
    })

    socket.on('arcade:leave', (matchId: unknown, reply?: Reply) => {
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
