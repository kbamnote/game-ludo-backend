import { randomBytes, randomUUID } from 'node:crypto'
import type { Namespace, Socket } from 'socket.io'
import { authenticatedAccount } from './accounts.js'
import { isBotId, makeBot, ONLINE_BOT_WAIT_MS } from './onlineBot.js'
import { boardResult, emptyBoard, otherMark, type Board, type Mark } from './ticTacToeRules.js'

type Player = { id: string; name: string }
type Reply = (result: { ok: true } | { ok: false; error: string }) => void
type Result = { winner: Mark | null; line: number[]; reason: 'line' | 'draw' | 'left' | 'disconnect' }
type Match = {
  id: string
  mode: 'friends' | 'online'
  players: Record<Mark, Player>
  board: Board
  turn: Mark
  ply: number
  result: Result | null
  disconnects: Partial<Record<Mark, ReturnType<typeof setTimeout>>>
}

export function attachOnlineTicTacToe(namespace: Namespace) {
  const connected = new Map<string, Socket>()
  const queue = new Set<string>()
  const botTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const rooms = new Map<string, Player>()
  const roomByPlayer = new Map<string, string>()
  const matches = new Map<string, Match>()

  function sideOf(match: Match, id: string): Mark {
    return match.players.X.id === id ? 'X' : 'O'
  }

  function publish(id: string) {
    const match = matches.get(id)
    const mark = match && sideOf(match, id)
    const rival = match && mark ? match.players[otherMark(mark)] : null
    connected.get(id)?.emit('ttt:state', {
      queued: queue.has(id), roomCode: roomByPlayer.get(id) ?? null,
      match: match && mark && rival ? {
        id: match.id, mode: match.mode, mark, board: match.board, turn: match.turn, ply: match.ply, result: match.result,
        names: { X: match.players.X.name, O: match.players.O.name },
        opponentConnected: isBotId(rival.id) || connected.has(rival.id),
        opponentIsBot: isBotId(rival.id),
      } : null,
    })
  }

  function publishMatch(match: Match) {
    for (const player of Object.values(match.players)) {
      if (!isBotId(player.id) && matches.get(player.id) === match) publish(player.id)
    }
  }

  function clearLobby(id: string) {
    queue.delete(id)
    clearTimeout(botTimers.get(id))
    botTimers.delete(id)
    const code = roomByPlayer.get(id)
    if (code) rooms.delete(code)
    roomByPlayer.delete(id)
  }

  function pickBotSquare(board: Board, botMark: Mark): number | null {
    const empty = board.map((v, i) => (v === null ? i : -1)).filter(i => i >= 0)
    if (!empty.length) return null
    for (const sq of empty) {
      const test = [...board]; test[sq] = botMark
      if (boardResult(test)?.winner === botMark) return sq
    }
    const opp = otherMark(botMark)
    for (const sq of empty) {
      const test = [...board]; test[sq] = opp
      if (boardResult(test)?.winner === opp) return sq
    }
    if (board[4] === null && Math.random() < .85) return 4
    const corners = [0, 2, 6, 8].filter(i => board[i] === null)
    if (corners.length && Math.random() < .75) return corners[Math.floor(Math.random() * corners.length)]
    return empty[Math.floor(Math.random() * empty.length)]
  }

  function scheduleBotMove(match: Match) {
    if (match.result || !isBotId(match.players[match.turn].id)) return
    setTimeout(() => {
      if (match.result || !isBotId(match.players[match.turn].id)) return
      const sq = pickBotSquare(match.board, match.turn)
      if (sq === null) return
      match.board[sq] = match.turn
      match.ply++
      const result = boardResult(match.board)
      if (result) finish(match, { ...result, reason: result.winner ? 'line' : 'draw' })
      else match.turn = otherMark(match.turn)
      publishMatch(match)
    }, 650).unref()
  }

  function start(mode: Match['mode'], x: Player, o: Player) {
    clearLobby(x.id)
    clearLobby(o.id)
    const match: Match = {
      id: randomUUID(), mode, players: { X: x, O: o }, board: emptyBoard(), turn: 'X',
      ply: 0, result: null, disconnects: {},
    }
    matches.set(x.id, match)
    matches.set(o.id, match)
    publishMatch(match)
    scheduleBotMove(match)
  }

  function finish(match: Match, result: Result) {
    match.result = result
    Object.values(match.disconnects).forEach(clearTimeout)
    match.disconnects = {}
    setTimeout(() => {
      for (const player of Object.values(match.players)) {
        if (matches.get(player.id) !== match) continue
        matches.delete(player.id)
        publish(player.id)
      }
    }, 5 * 60_000).unref()
  }

  namespace.use(async (socket, next) => {
    try {
      const account = await authenticatedAccount(socket.handshake.auth?.token)
      if (!account) return next(new Error('Sign in to play Tic Tac Toe online.'))
      socket.data.ticTacToePlayer = { id: account.id, name: account.name }
      next()
    } catch {
      next(new Error('Tic Tac Toe is temporarily unavailable.'))
    }
  })

  namespace.on('connection', socket => {
    const player: Player = socket.data.ticTacToePlayer
    const id = player.id
    const previous = connected.get(id)
    connected.set(id, socket)
    previous?.disconnect()
    const active = matches.get(id)
    if (active && !active.result) {
      const mark = sideOf(active, id)
      clearTimeout(active.disconnects[mark])
      delete active.disconnects[mark]
      publishMatch(active)
    } else publish(id)

    const current = () => connected.get(id) === socket
    const canStart = () => matches.get(id)?.result !== null

    socket.on('ttt:create', (ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (!canStart()) return ack({ ok: false, error: 'Finish your current match first.' })
      matches.delete(id)
      clearLobby(id)
      let code: string
      do { code = randomBytes(3).toString('hex').toUpperCase() } while (rooms.has(code))
      rooms.set(code, player)
      roomByPlayer.set(id, code)
      publish(id)
      ack({ ok: true })
    })

    socket.on('ttt:join', (code: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (!canStart()) return ack({ ok: false, error: 'Finish your current match first.' })
      const host = typeof code === 'string' && /^[0-9A-F]{6}$/.test(code) ? rooms.get(code) : undefined
      if (!host || !connected.has(host.id)) return ack({ ok: false, error: 'Room not found. Check the code.' })
      if (host.id === id) return ack({ ok: false, error: 'Share your room code with another player.' })
      start('friends', host, player)
      ack({ ok: true })
    })

    socket.on('ttt:find', (ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      if (!canStart()) return ack({ ok: false, error: 'Finish your current match first.' })
      matches.delete(id)
      clearLobby(id)
      const rivalId = [...queue].find(candidate => connected.has(candidate))
      const rival: Player | undefined = rivalId ? connected.get(rivalId)?.data.ticTacToePlayer : undefined
      if (rival) start('online', rival, player)
      else {
        queue.add(id)
        publish(id)
        const timer = setTimeout(() => {
          if (!queue.has(id) || !connected.has(id)) return
          const bot = makeBot([player.name])
          if (Math.random() < .5) start('online', player, bot)
          else start('online', bot, player)
        }, ONLINE_BOT_WAIT_MS)
        timer.unref()
        botTimers.set(id, timer)
      }
      ack({ ok: true })
    })

    socket.on('ttt:cancel', (ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      clearLobby(id)
      publish(id)
      ack({ ok: true })
    })

    socket.on('ttt:move', (input: { id?: unknown; ply?: unknown; cell?: unknown } | null, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id)
      if (!match || match.result || input?.id !== match.id) return ack({ ok: false, error: 'This match has ended.' })
      if (match.ply !== input.ply || match.turn !== sideOf(match, id)) {
        return ack({ ok: false, error: 'Wait for your turn.' })
      }
      const rival = match.players[otherMark(match.turn)]
      if (!isBotId(rival.id) && !connected.has(rival.id)) {
        return ack({ ok: false, error: 'Waiting for the other player to reconnect.' })
      }
      const cell = input.cell
      if (typeof cell !== 'number' || !Number.isInteger(cell) || cell < 0 || cell > 8 || match.board[cell] !== null) {
        return ack({ ok: false, error: 'Choose an empty square.' })
      }
      match.board[cell] = match.turn
      match.ply++
      const result = boardResult(match.board)
      if (result) finish(match, { ...result, reason: result.winner ? 'line' : 'draw' })
      else match.turn = otherMark(match.turn)
      publishMatch(match)
      scheduleBotMove(match)
      ack({ ok: true })
    })

    socket.on('ttt:leave', (matchId: unknown, ack?: Reply) => {
      if (!current() || typeof ack !== 'function') return
      const match = matches.get(id)
      if (match?.id === matchId && match) {
        if (!match.result) finish(match, { winner: otherMark(sideOf(match, id)), line: [], reason: 'left' })
        matches.delete(id)
        publishMatch(match)
      }
      publish(id)
      ack({ ok: true })
    })

    socket.on('disconnect', () => {
      if (!current()) return
      connected.delete(id)
      clearLobby(id)
      const match = matches.get(id)
      if (!match || match.result) return
      const mark = sideOf(match, id)
      publishMatch(match)
      match.disconnects[mark] = setTimeout(() => {
        const opponent = otherMark(mark)
        finish(match, { winner: connected.has(match.players[opponent].id) ? opponent : null, line: [], reason: 'disconnect' })
        publishMatch(match)
      }, 45_000)
      match.disconnects[mark]?.unref()
    })
  })
}
