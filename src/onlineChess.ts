import { randomUUID } from 'node:crypto'
import { Chess, type Color } from 'chess.js'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import type { Account } from './accountStore.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'

type Player = Pick<Account, 'id' | 'name'>
type Result = { winner: Color | null; reason: 'checkmate' | 'draw' | 'resigned' | 'disconnect' | 'abandoned' }
type Reply = (result: { ok: true } | { ok: false; error: string }) => void
type Match = {
  id: string
  players: Record<Color, Player>
  chess: Chess
  moves: string[]
  result: Result | null
  disconnects: Partial<Record<Color, ReturnType<typeof setTimeout>>>
}

const other = (color: Color): Color => color === 'w' ? 'b' : 'w'
const square = /^[a-h][1-8]$/
const promotion = /^[qrbn]$/
const reconnectMs = 45_000

export function attachOnlineChess(namespace: Namespace) {
  const connected = new Map<string, Socket>()
  const waiting = new Map<string, Player>()
  const botTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const matches = new Map<string, Match>()

  const PIECE_VALUE: Record<string, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 2000 }
  const CENTER_SQUARES = new Set(['d4', 'e4', 'd5', 'e5'])

  const sideOf = (match: Match, id: string): Color => match.players.w.id === id ? 'w' : 'b'
  const emitState = (id: string) => {
    const match = matches.get(id)
    const rival = match ? match.players[other(sideOf(match, id))] : null
    connected.get(id)?.emit('chess:state', {
      queued: waiting.has(id),
      match: match && rival ? {
        id: match.id, side: sideOf(match, id), moves: match.moves, result: match.result,
        white: match.players.w.name, black: match.players.b.name,
        opponentConnected: isBotId(rival.id) || connected.has(rival.id),
        opponentIsBot: isBotId(rival.id),
      } : null,
    })
  }
  const publish = (match: Match) => {
    for (const player of Object.values(match.players)) {
      if (!isBotId(player.id)) emitState(player.id)
    }
  }
  const clearWait = (id: string) => {
    waiting.delete(id)
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
  }
  const pickChessMove = (chess: Chess) => {
    const legal = chess.moves({ verbose: true })
    if (!legal.length) return null
    let best = legal[0]
    let bestScore = -Infinity
    for (const m of legal) {
      let score = Math.random() * 18
      if (m.captured) score += PIECE_VALUE[m.captured] ?? 100
      if (m.promotion) score += PIECE_VALUE[m.promotion] ?? 300
      if (CENTER_SQUARES.has(m.to)) score += 28
      if (m.san.includes('#')) score += 10_000
      else if (m.san.includes('+')) score += 45
      if (score > bestScore) { bestScore = score; best = m }
    }
    return best
  }
  const scheduleBotMove = (match: Match) => {
    const turn = match.chess.turn()
    if (match.result || !isBotId(match.players[turn].id)) return
    setTimeout(() => {
      const activeTurn = match.chess.turn()
      if (match.result || !isBotId(match.players[activeTurn].id)) return
      const move = pickChessMove(match.chess)
      if (!move) return
      const played = match.chess.move({ from: move.from, to: move.to, promotion: move.promotion })
      match.moves.push(played.lan)
      if (match.chess.isCheckmate()) finish(match, { winner: activeTurn, reason: 'checkmate' })
      else if (match.chess.isDraw()) finish(match, { winner: null, reason: 'draw' })
      publish(match)
    }, 850).unref()
  }
  const startMatch = (p1: Player, p2: Player) => {
    clearWait(p1.id)
    clearWait(p2.id)
    const [white, black] = Math.random() < .5 ? [p1, p2] : [p2, p1]
    const match: Match = { id: randomUUID(), players: { w: white, b: black }, chess: new Chess(),
      moves: [], result: null, disconnects: {} }
    matches.set(p1.id, match)
    matches.set(p2.id, match)
    publish(match)
    scheduleBotMove(match)
  }
  const finish = (match: Match, result: Result) => {
    if (match.result) return
    match.result = result
    Object.values(match.disconnects).forEach(clearTimeout)
    match.disconnects = {}
    const expiry = setTimeout(() => {
      for (const player of Object.values(match.players)) {
        if (matches.get(player.id) === match) matches.delete(player.id)
      }
    }, 5 * 60_000)
    expiry.unref()
  }

  namespace.use(async (socket, next) => {
    try {
      const account = await authenticatedAccount(socket.handshake.auth?.token)
      if (!account) return next(new Error('Sign in again to play online chess.'))
      socket.data.chessPlayer = { id: account.id, name: account.name }
      next()
    } catch {
      next(new Error('Online chess is temporarily unavailable.'))
    }
  })

  namespace.on('connection', socket => {
    const player: Player = socket.data.chessPlayer
    const previous = connected.get(player.id)
    connected.set(player.id, socket)
    previous?.disconnect()
    const active = matches.get(player.id)
    if (active && !active.result) {
      const side = sideOf(active, player.id)
      clearTimeout(active.disconnects[side])
      delete active.disconnects[side]
      publish(active)
    } else emitState(player.id)

    socket.on('chess:find', (ack?: Reply) => {
      if (connected.get(player.id) !== socket || typeof ack !== 'function') return
      if (matches.get(player.id)?.result === null) {
        emitState(player.id)
        return ack({ ok: true })
      }
      matches.delete(player.id)
      const rival = [...waiting.values()].find(item => item.id !== player.id && connected.has(item.id))
      if (!rival) {
        clearWait(player.id)
        waiting.set(player.id, player)
        emitState(player.id)
        const timer = setTimeout(() => {
          if (!waiting.has(player.id) || !connected.has(player.id)) return
          startMatch(player, makeBot([player.name]))
        }, ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(player.id, timer)
        return ack({ ok: true })
      }
      startMatch(player, rival)
      ack({ ok: true })
    })

    socket.on('chess:cancel', (ack?: Reply) => {
      if (connected.get(player.id) !== socket) return
      clearWait(player.id)
      emitState(player.id)
      if (typeof ack === 'function') ack({ ok: true })
    })

    socket.on('chess:move', (input: { id?: unknown; ply?: unknown; from?: unknown; to?: unknown; promotion?: unknown } | null, ack?: Reply) => {
      if (connected.get(player.id) !== socket || typeof ack !== 'function') return
      const match = matches.get(player.id)
      if (!match || match.id !== input?.id || match.result) return ack({ ok: false, error: 'This match has ended.' })
      if (input.ply !== match.moves.length || match.chess.turn() !== sideOf(match, player.id)) {
        emitState(player.id)
        return ack({ ok: false, error: 'Wait for your turn.' })
      }
      const { from, to, promotion: promote } = input
      if (typeof from !== 'string' || !square.test(from) || typeof to !== 'string' || !square.test(to)
        || (promote !== undefined && (typeof promote !== 'string' || !promotion.test(promote)))) {
        return ack({ ok: false, error: 'Choose a legal move.' })
      }
      try {
        const move = match.chess.move({ from, to, promotion: promote })
        match.moves.push(move.lan)
      } catch {
        return ack({ ok: false, error: 'Choose a legal move.' })
      }
      if (match.chess.isCheckmate()) finish(match, { winner: sideOf(match, player.id), reason: 'checkmate' })
      else if (match.chess.isDraw()) finish(match, { winner: null, reason: 'draw' })
      publish(match)
      scheduleBotMove(match)
      ack({ ok: true })
    })

    socket.on('chess:leave', (input: { id?: unknown } | null, ack?: Reply) => {
      if (connected.get(player.id) !== socket || typeof ack !== 'function') return
      const match = matches.get(player.id)
      if (match?.id === input?.id && match) {
        finish(match, { winner: other(sideOf(match, player.id)), reason: 'resigned' })
        matches.delete(player.id)
        publish(match)
      }
      ack({ ok: true })
    })

    socket.on('disconnect', () => {
      if (connected.get(player.id) !== socket) return
      connected.delete(player.id)
      clearWait(player.id)
      const match = matches.get(player.id)
      if (!match || match.result) return
      const side = sideOf(match, player.id)
      publish(match)
      match.disconnects[side] = setTimeout(() => {
        const opponentPresent = connected.has(match.players[other(side)].id)
        finish(match, { winner: opponentPresent ? other(side) : null, reason: opponentPresent ? 'disconnect' : 'abandoned' })
        publish(match)
      }, reconnectMs)
      match.disconnects[side]?.unref()
    })
  })
}
