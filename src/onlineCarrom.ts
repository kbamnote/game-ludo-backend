import { randomBytes, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { playCarromShot, startCarrom, teamOf, validShot, type CarromGame, type Shot, type Team } from './carromRules.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Player = { id: string; name: string }
type Reply = (reply: { ok: true } | { ok: false; error: string }) => void
type Lobby = { code?: string; size: 2 | 4; players: Player[] }
type Match = {
  id: string; players: Player[]; game: CarromGame; readyAt: number
  replay: { before: CarromGame; shot: Shot } | null
  departed: { winner: Team | null } | null
  timers: Map<string, ReturnType<typeof setTimeout>>
}

export function attachOnlineCarrom(namespace: Namespace) {
  const connections = new Map<string, Socket>()
  const privateRooms = new Map<string, Lobby>()
  const publicRooms = new Map<number, Lobby>()
  const waiting = new Map<string, Lobby>()
  const botTimers = new Map<Lobby, ReturnType<typeof setTimeout>>()
  const matches = new Map<string, Match>()

  function publish(id: string) {
    const room = waiting.get(id), match = matches.get(id)
    connections.get(id)?.emit('carrom:state', {
      lobby: room ? { code: room.code ?? null, size: room.size, names: room.players.map(p => p.name) } : null,
      match: match ? {
        id: match.id, game: match.game, replay: match.replay, seat: match.players.findIndex(p => p.id === id),
        names: match.players.map(p => p.name), online: match.players.map(p => isBotId(p.id) || connections.has(p.id)),
        settling: Math.max(0, match.readyAt - Date.now()), departed: match.departed,
      } : null,
    })
  }

  function broadcast(match: Match) {
    match.players.forEach(p => { if (!isBotId(p.id) && matches.get(p.id) === match) publish(p.id) })
  }

  function scheduleBotShot(match: Match) {
    if (match.departed || match.game.winner !== null) return
    const turnPlayer = match.players[match.game.turn]
    if (!turnPlayer || !isBotId(turnPlayer.id)) return
    const shotNo = match.game.shotNumber
    const delay = Math.max(0, match.readyAt - Date.now()) + 850
    setTimeout(() => {
      if (match.departed || match.game.winner !== null || match.game.shotNumber !== shotNo) return
      const before = match.game
      const positions = [0, .4, -.4, .85, -.85, 1.3, -1.3, 1.7, -1.7]
      for (const position of positions) {
        const angle = (Math.random() - .5) * .9
        const power = .62 + Math.random() * .26
        const candidate: Shot = { position, angle, power }
        const result = validShot(candidate) ? playCarromShot(before, candidate, false) : null
        if (!result) continue
        match.game = result.next
        match.replay = { before, shot: candidate }
        match.readyAt = Date.now() + result.duration
        broadcast(match)
        setTimeout(() => {
          if (match.game !== result.next) return
          match.replay = null
          broadcast(match)
        }, result.duration).unref()
        if (match.game.winner !== null) scheduleExpiry(match)
        else scheduleBotShot(match)
        return
      }
    }, delay).unref()
  }

  function drop(id: string) {
    const room = waiting.get(id)
    if (!room) return
    waiting.delete(id)
    room.players = room.players.filter(p => p.id !== id)
    if (room.players.length) room.players.forEach(p => publish(p.id))
    else {
      clearTimeout(botTimers.get(room))
      botTimers.delete(room)
      if (room.code) privateRooms.delete(room.code)
      else publicRooms.delete(room.size)
    }
  }

  function sit(room: Lobby, player: Player) {
    room.players.push(player)
    waiting.set(player.id, room)
    if (room.players.length < room.size) {
      room.players.forEach(p => publish(p.id))
      if (!room.code && !botTimers.has(room)) {
        const timer = setTimeout(() => {
          botTimers.delete(room)
          if (!room.players.length || room.players.length >= room.size) return
          if (publicRooms.get(room.size) !== room) return
          while (room.players.length < room.size) {
            room.players.push(makeBot(room.players.map(p => p.name)))
          }
          publicRooms.delete(room.size)
          const match: Match = { id: randomUUID(), players: room.players, game: startCarrom(room.size),
            replay: null, readyAt: 0, departed: null, timers: new Map() }
          for (const p of room.players) { waiting.delete(p.id); matches.set(p.id, match) }
          broadcast(match)
          scheduleBotShot(match)
        }, ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(room, timer)
      }
      return
    }
    clearTimeout(botTimers.get(room))
    botTimers.delete(room)
    if (room.code) privateRooms.delete(room.code)
    else publicRooms.delete(room.size)
    const match: Match = { id: randomUUID(), players: room.players, game: startCarrom(room.size),
      replay: null, readyAt: 0, departed: null, timers: new Map() }
    for (const p of room.players) { waiting.delete(p.id); matches.set(p.id, match) }
    broadcast(match)
    scheduleBotShot(match)
  }

  function scheduleExpiry(match: Match) {
    setTimeout(() => {
      for (const p of match.players) if (matches.get(p.id) === match) { matches.delete(p.id); publish(p.id) }
    }, 5 * 60_000).unref()
  }

  function endForDeparture(match: Match, id: string) {
    if (match.departed || match.game.winner !== null) return
    const rival = (1 - teamOf(match.players.findIndex(p => p.id === id))) as Team
    match.departed = { winner: match.players.some((p, seat) => teamOf(seat) === rival && connections.has(p.id)) ? rival : null }
    for (const timer of match.timers.values()) clearTimeout(timer)
    match.timers.clear()
    scheduleExpiry(match)
  }

  namespace.use(async (socket, next) => {
    try {
      const account = await authenticatedAccount(socket.handshake.auth?.token)
      if (!account) return next(new Error('Sign in to play Carrom online.'))
      socket.data.carromPlayer = { id: account.id, name: account.name }
      next()
    } catch { next(new Error('Carrom is temporarily unavailable.')) }
  })

  namespace.on('connection', socket => {
    const player: Player = socket.data.carromPlayer
    const id = player.id
    const previous = connections.get(id)
    connections.set(id, socket)
    previous?.disconnect()
    const match = matches.get(id)
    if (match) {
      clearTimeout(match.timers.get(id))
      match.timers.delete(id)
      broadcast(match)
    } else publish(id)

    const current = () => connections.get(id) === socket
    const activeMatch = () => {
      const match = matches.get(id)
      return match && !match.departed && match.game.winner === null
    }
    function enter(room: Lobby, ack: Reply) {
      if (activeMatch()) return ack({ ok: false, error: 'Finish your current match first.' })
      if (waiting.get(id) === room) return ack({ ok: true })
      drop(id)
      matches.delete(id)
      sit(room, player)
      ack({ ok: true })
    }

    socket.on('carrom:create', (size: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (size !== 2 && size !== 4) return ack({ ok: false, error: 'Choose 1v1 or 2v2.' })
      if (activeMatch()) return ack({ ok: false, error: 'Finish your current match first.' })
      let code: string
      do { code = randomBytes(3).toString('hex').toUpperCase() } while (privateRooms.has(code))
      const room: Lobby = { code, size, players: [] }
      privateRooms.set(code, room)
      enter(room, ack)
    })
    socket.on('carrom:join', (code: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const room = typeof code === 'string' ? privateRooms.get(code) : undefined
      if (!room) return ack({ ok: false, error: 'Room not found. Check the code.' })
      enter(room, ack)
    })
    socket.on('carrom:find', (size: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (size !== 2 && size !== 4) return ack({ ok: false, error: 'Choose 1v1 or 2v2.' })
      if (activeMatch()) return ack({ ok: false, error: 'Finish your current match first.' })
      const room = publicRooms.get(size) ?? { size, players: [] }
      publicRooms.set(size, room)
      enter(room, ack)
    })
    socket.on('carrom:cancel', (ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      drop(id)
      publish(id)
      ack({ ok: true })
    })
    socket.on('carrom:shot', (input: { id?: unknown; number?: unknown; shot?: unknown } | null, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id)
      if (!match || match.departed || input?.id !== match.id || match.game.winner !== null) {
        return ack({ ok: false, error: 'That match has ended.' })
      }
      const before = match.game
      if (input.number !== before.shotNumber || match.players[before.turn].id !== id || Date.now() < match.readyAt) {
        return ack({ ok: false, error: 'Wait for your turn.' })
      }
      if (match.players.some(p => !isBotId(p.id) && !connections.has(p.id))) return ack({ ok: false, error: 'Waiting for players to reconnect.' })
      const shot = input.shot
      if (!validShot(shot)) return ack({ ok: false, error: 'Invalid shot.' })
      const result = playCarromShot(before, shot, false)
      if (!result) return ack({ ok: false, error: 'Move your striker to a clear spot.' })
      match.game = result.next
      match.replay = { before, shot }
      match.readyAt = Date.now() + result.duration
      broadcast(match)
      setTimeout(() => {
        if (match.game !== result.next) return
        match.replay = null
        broadcast(match)
      }, result.duration).unref()
      if (match.game.winner !== null) scheduleExpiry(match)
      else scheduleBotShot(match)
      ack({ ok: true })
    })
    socket.on('carrom:leave', (matchId: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id)
      if (match && matchId === match.id) {
        endForDeparture(match, id)
        matches.delete(id)
        broadcast(match)
      }
      publish(id)
      ack({ ok: true })
    })
    socket.on('disconnect', () => {
      if (!current()) return
      connections.delete(id)
      drop(id)
      const match = matches.get(id)
      if (!match || match.departed || match.game.winner !== null) return
      broadcast(match)
      const timer = setTimeout(() => { endForDeparture(match, id); broadcast(match) }, 45_000)
      timer.unref()
      match.timers.set(id, timer)
    })
  })
}
