import { createServer } from 'node:http'
import { serveAdmin } from './admin.js'
import { trackActivity, trackMatchActivity, trackMatchEnd, trackMatchStart } from './adminTracking.js'
import { randomUUID } from 'node:crypto'
import { serveAccounts, authenticatedAccount } from './accounts.js'
import { accountStore, InsufficientMatchCoins } from './accountStore.js'
import { readMatchEntry, type MatchEntry, type MatchPot } from './matchEntry.js'
import { Server, type Socket } from 'socket.io'
import { privacyHtml } from './privacy.js'
import { serveQualityConfig } from './qualityConfig.js'
import { fitPortrait } from './fitPortrait.js'
import { serveMetaPerson } from './metaperson.js'
import { attachVoice, serveVoice } from './voice.js'
import { attachOnlineChess } from './onlineChess.js'
import { attachOnlineTicTacToe } from './onlineTicTacToe.js'
import { attachOnlineCarrom } from './onlineCarrom.js'
import { attachOnlineMiniGolf } from './onlineMiniGolf.js'
import { attachOnlineBowling } from './onlineBowling.js'
import { attachOnlineAirHockey } from './onlineAirHockey.js'
import { attachQuickCricket } from './onlineQuickCricket.js'
import { attachOnlineTurboRacer } from './onlineTurboRacer.js'
import { attachOnlineArcade } from './onlineArcade.js'
import { HOME_STEP, type Seat } from './rules.js'
import { randomWeapon } from './weapons.js'
import { readGame, rulesFor, walkMs } from './games.js'
import { computerEffect } from './ludoComputer.js'
import {
  allRooms,
  activeRoomFor,
  autoPick,
  bindSocket,
  canStart,
  createRoom,
  doMove,
  doRoll,
  eliminateSeat,
  fillWithBots,
  getRoom,
  humansOf,
  isBotSeat,
  joinRoom,
  leaveRoom,
  markDisconnected,
  missRoll,
  readCharacter,
  readTableKind,
  roomOfSocket,
  setReady,
  setRoomVariant,
  setRoomBotFill,
  snapshot,
  startMatch,
  sweepIdleRooms,
  TURN_MS,
  FRIENDS_INTRO_MS,
  MATCH_INTRO_MS,
  PUBLIC_FILL_MS,
  type Room,
} from './room.js'

const PORT = Number(process.env.PORT ?? 8080)
const reactions = new Set(['knife', 'heart', 'cactus', 'orange', 'snowball', 'duck', 'gift', 'bomb'])
const quickEmojis = new Set(['😂', '🔥', '👏', '😮', '😭', '😡', '🎉', '👍'])
const reactionAvailableAt = new WeakMap<Room, number>()
const soundAvailableAt = new WeakMap<Room, number>()
const computerEffects = new WeakMap<Room, { busyUntil: number; nextAt: number; pending: boolean }>()
const MATCH_SOUND_COUNT = 31
const DANCE_SOUND_IDS = new Set([11, 20, 21, 22])
const INTERNAL_SOUND_IDS = new Set([19])
// Let the Friends dice finish rolling before the only legal move is played.
const FORCED_MOVE_DELAY_MS = 1030
const ROLL_LEAD_MS = 220
const SOUND_LEAD_MS = 500
const REACTION_LEAD_MS = 350

const http = createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0]
  if (path.startsWith('/api/admin/')) {
    void serveAdmin(req, res, () => new Set([...io.sockets.sockets.values()].flatMap(socket =>
      socket.data.accountId ? [String(socket.data.accountId)] : [])))
    return
  }
  if (path.startsWith('/auth/')) { void serveAccounts(req, res, walletChanged); return }
  if (path.startsWith('/avatars/metaperson/')) { void serveMetaPerson(req,res); return }
  if (path === '/avatars/fit') { void fitPortrait(req, res); return }
  if (serveQualityConfig(path, req, res)) return
  if (serveVoice(path, res)) return

  // Railway and uptime pingers need a plain health endpoint.
  if (path === '/health' || path === '/') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'cgp-cockroach-game-party', uptime: process.uptime() }))
    return
  }

  // Play Console requires a publicly reachable privacy policy URL.
  if (path === '/privacy-policy' || path === '/privacy' || path === '/privacy.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' })
    res.end(privacyHtml())
    return
  }

  res.writeHead(404)
  res.end()
})

const io = new Server(http, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 20_000,
  pingInterval: 10_000,
})
attachVoice(io)
attachOnlineChess(io.of('/chess'))
attachOnlineTicTacToe(io.of('/tic-tac-toe'))
attachOnlineCarrom(io.of('/carrom'))
attachOnlineMiniGolf(io.of('/mini-golf'))
attachOnlineBowling(io.of('/bowling'))
attachOnlineAirHockey(io.of('/air-hockey'))
attachQuickCricket(io.of('/cricket'))
attachOnlineTurboRacer(io.of('/turbo-racer'))
attachOnlineArcade(io.of('/arcade'))

/* ───────────────────────────── helpers ───────────────────────────── */

const POT_LEASE_MS = 5 * 60_000
const startingRooms = new WeakSet<Room>()
/** How long a match of bots keeps going after its last player drops off. */
const ABANDONED_MS = 45_000
type FundedRoom = { pot: MatchPot; seats: Map<Seat, string>; forfeits: Set<string>; pendingForfeits: Set<string>; winners?: string[]; settling?: boolean }
const fundedRooms = new Map<Room, FundedRoom>()

function walletChanged(players: string[]) {
  for (const id of players) io.to(`wallet:${id}`).emit('wallet:changed')
}

async function persistForfeits(funded: FundedRoom) {
  const pending = [...funded.pendingForfeits]
  if (!pending.length) return
  const store = await accountStore()
  await store.recordMatchPotForfeits(funded.pot.id, pending)
  for (const account of pending) funded.pendingForfeits.delete(account)
}

async function settlePot(room: Room, winners: string[]) {
  const funded = fundedRooms.get(room)
  if (!funded || funded.settling) return
  const recipients = funded.winners ??= winners
  funded.settling = true
  try {
    const store = await accountStore()
    await store.settleMatchPot(funded.pot.id, recipients, undefined, [...funded.forfeits])
    fundedRooms.delete(room)
    walletChanged(funded.pot.accounts)
  } catch (error) {
    console.warn('[match pot] Settlement will retry:', error instanceof Error ? error.name : 'Unknown error')
  } finally {
    funded.settling = false
  }
}

async function checkEntry(playerId: string, entry: MatchEntry) {
  if (!entry) return null
  if (!playerId.startsWith('acct_')) return 'Sign in or play as a guest to enter a coin table.'
  try {
    const store = await accountStore()
    const account = await store.accountById(playerId)
    return account && account.coins >= entry ? null : 'You do not have enough online coins for this table.'
  } catch {
    return 'Could not check your online coins. Try again.'
  }
}

function publish(room: Room) {
  io.to(room.code).emit('room:state', snapshot(room))
}

interface Identity {
  playerId: string
  name: string
}

function identityOf(socket: Socket): Identity | null {
  const playerId = socket.data.playerId as string | undefined
  const name = socket.data.name as string | undefined
  if (!playerId) return null
  return { playerId, name: name ?? 'Player' }
}

function seatOf(room: Room, playerId: string): Seat | null {
  return room.members.find((m) => m.playerId === playerId)?.seat ?? null
}

function hasOtherLiveMatch(socket: Socket, target?: Room) {
  const accountId = socket.data.accountId
  if (typeof accountId !== 'string') return false
  const active = activeRoomFor(accountId)
  return Boolean(active && active !== target)
}

const liveMatchMessage = 'You already have a live match. Resume it from Home.'

function emitReaction(room: Room, from: Seat, to: Seat, kind: string, tokenId?: unknown) {
  const now = Date.now()
  if (now < (reactionAvailableAt.get(room) ?? 0)) return false
  reactionAvailableAt.set(room, now + REACTION_LEAD_MS + (kind === 'bomb' ? 4900 : 2850))
  trackMatchActivity(room, from, 'match.reaction', kind)
  io.to(room.code).emit('match:reaction', { roomCode: room.code, kind, from, to, tokenId,
    serverNow: now, startsAt: now + REACTION_LEAD_MS })
  return true
}

function emitEmoji(room: Room, from: Seat, to: Seat, emoji: string) {
  trackMatchActivity(room, from, 'match.emoji', emoji)
  io.to(room.code).emit('match:emoji', { roomCode: room.code, emoji, from, to })
}

function emitMatchSound(room: Room, from: Seat, clip: number, allPlayers = false, targetSeat?: Seat) {
  const now = Date.now()
  if (now < (soundAvailableAt.get(room) ?? 0)) return false
  soundAvailableAt.set(room, now + (DANCE_SOUND_IDS.has(clip) ? SOUND_LEAD_MS + 6100 : 900))
  trackMatchActivity(room, from, 'match.sound', 'Clip ' + clip)
  io.to(room.code).emit('match:sound', { roomCode: room.code, clip, from, allPlayers,
    ...(targetSeat !== undefined ? { targetSeat } : {}), serverNow: now, startsAt: now + SOUND_LEAD_MS })
  return true
}

/** Runs a roll and tells the room, then lets bots/timeouts continue. */
function performRoll(room: Room, seat: Seat, manual = true) {
  const result = doRoll(room, seat, manual)
  if ('error' in result) return result
  trackMatchActivity(room, seat, 'match.roll', String(result.die))
  const serverNow = Date.now()
  const roll = { startsAt: serverNow + ROLL_LEAD_MS, seat, die: result.die }
  if (room.match) room.match.lastRoll = roll
  io.to(room.code).emit('match:rolled', {
    roomCode: room.code,
    serverNow,
    ...roll,
    movableTokenIds: result.moves.map((m) => m.tokenId),
    passed: result.passed,
  })
  publish(room)
  if (result.moves.length === 1 && room.match) {
    const match = room.match
    const moves = result.moves
    const variation = room.publicTable && room.game === 'ludo' && isBotSeat(room, seat) ? Math.floor(Math.random() * 280) : 0
    setTimeout(() => {
      if (room.match === match && match.phase === 'await-move' && match.moves === moves) {
        performMove(room, seat, moves[0].tokenId, isBotSeat(room, seat) ? randomWeapon() : undefined)
      }
    }, FORCED_MOVE_DELAY_MS + variation).unref()
  }
  return result
}

function performMove(room: Room, seat: Seat, tokenId: string, weapon?: unknown) {
  const before = room.match?.tokens
  const result = doMove(room, seat, tokenId, weapon)
  if ('error' in result) return result
  trackMatchActivity(room, seat, 'match.move', result.path.length + ' steps' +
    (result.captures.length ? ' · ' + result.captures.length + ' captured' : ''))
  io.to(room.code).emit('match:moved', {
    seat,
    tokenId: result.tokenId,
    path: result.path,
    ride: result.ride ?? null,
    captures: result.captures,
    weapon: result.weapon,
    snapshot: snapshot(room),
  })
  settleResults(room)
  publish(room)
  if (before && room.publicTable && room.game === 'ludo' && room.phase === 'playing') {
    queueComputerEffect(room, seat, before, result)
  }
  return result
}

function queueComputerEffect(room: Room, seat: Seat, tokens: NonNullable<Room['match']>['tokens'],
  move: Exclude<ReturnType<typeof doMove>, { error: string }>) {
  const match = room.match!
  if (!room.members.some(member => member.bot)) return
  const now = Date.now()
  let timing = computerEffects.get(room)
  if (!timing) { timing = { busyUntil: 0, nextAt: 0, pending: false }; computerEffects.set(room, timing) }
  const walk = walkMs(move.path.length)
  const to = move.path.at(-1)
  const from = tokens.find(token => token.id === move.tokenId)?.progress
  if (from === undefined || to === undefined) return
  const cinematic = rulesFor('ludo').presentationMs({ ...move, finishes: to === HOME_STEP }, move.weapon, walk)
  if (cinematic) timing.busyUntil = Math.max(timing.busyUntil, now + walk + cinematic, match.coronationUntil)
  if (timing.pending || now < timing.nextAt || now < match.coronationUntil) return
  const mover = room.members.find(member => member.seat === seat)
  const alive = (candidate: Seat) => !match.eliminated.includes(candidate) && !match.ranking.includes(candidate)
  const listeners = humansOf(room).filter(member => member.connected && member.seat !== null && alive(member.seat))
  if (!listeners.length) return
  const victimSeats = tokens.filter(token => move.captures.includes(token.id)).map(token => token.seat)
  const opponent = (move.captures.length ? listeners.find(member => victimSeats.includes(member.seat!)) :
    listeners.find(member => member.seat !== seat && (room.variant !== 'teams' || member.seat! % 2 !== seat % 2)))?.seat ?? undefined
  const computerVictim = !mover?.bot && listeners.some(member => member.seat === seat)
    ? victimSeats.find(candidate => alive(candidate) && isBotSeat(room, candidate)) : undefined
  const effect = computerEffect({ mover: seat, tokens, captures: move.captures, from, to,
    name: mover?.bot ? mover.name : undefined, opponent, computerVictim, teams: room.variant === 'teams' })
  if (!effect) return
  timing.pending = true
  setTimeout(() => {
    timing.pending = false
    const at = Date.now()
    if (room.phase !== 'playing' || room.match !== match || getRoom(room.code) !== room || !alive(effect.from) ||
      at < timing.busyUntil || at < (soundAvailableAt.get(room) ?? 0) || at < (reactionAvailableAt.get(room) ?? 0)) return
    const connected = humansOf(room).some(member => member.connected && member.seat !== null && alive(member.seat) &&
      (!('to' in effect) || member.seat === effect.to))
    if (!connected) return
    if ('clip' in effect) emitMatchSound(room, effect.from, effect.clip)
    else if ('kind' in effect) emitReaction(room, effect.from, effect.to, effect.kind)
    else emitEmoji(room, effect.from, effect.to, effect.emoji)
    timing.nextAt = at + 28_000
  }, Math.max(walk + 320, timing.busyUntil - now + 320)).unref()
}

function settleResults(room: Room) {
  const ranking = room.match?.ranking ?? []
  const ended = room.phase === 'finished'
  const funded = fundedRooms.get(room)
  if (funded && !funded.winners && (room.variant === 'classic' ? ranking.length > 0 : ended)) {
    const winners = ranking.slice(0, room.variant === 'teams' ? 2 : 1)
      .map(winner => funded.seats.get(winner)).filter((id): id is string => id !== undefined)
    void settlePot(room, winners)
  }
  if (ended) {
    trackMatchEnd(room, 'completed')
    io.to(room.code).emit('match:ended', { ranking })
  }
}

/**
 * Hold the entry coins and start the match. The host's Start button and a
 * public table starting itself both come through here, so the pot is funded
 * exactly once either way. Returns an error to show, or null on success.
 */
async function launchMatch(room: Room, byPlayerId: string | null): Promise<string | null> {
  if (startingRooms.has(room)) return 'This match is starting.'
  const blocked = canStart(room)
  if (blocked) return blocked
  if (fundedRooms.has(room)) return 'The earlier entry refund is processing. Try again.'
  startingRooms.add(room)
  try {
    if (room.entry) {
      // Bots hold no account, so they are not in the pot and never pay in.
      const seats = new Map(room.members.flatMap(member =>
        member.seat === null || member.bot ? [] : [[member.seat, member.playerId] as const]))
      const pot = { id: randomUUID(), entry: room.entry, accounts: [...seats.values()], expiresAt: Date.now() + POT_LEASE_MS }
      try {
        const store = await accountStore()
        const balances = await store.fundMatchPot(pot)
        fundedRooms.set(room, { pot, seats, forfeits: new Set(), pendingForfeits: new Set() })
        const paying = room.members.filter(member => member.seat !== null && !member.bot)
        const sameSeats = paying.every(member => seats.get(member.seat!) === member.playerId) && paying.length === seats.size
        if (!sameSeats || (byPlayerId !== null && room.hostId !== byPlayerId) || canStart(room)) {
          void settlePot(room, [])
          return 'The room changed before the match started. Try again.'
        }
        for (const { id, coins } of balances) io.to(`wallet:${id}`).emit('wallet:changed', { accountId: id, coins })
      } catch (error) {
        if (error instanceof InsufficientMatchCoins) {
          const player = room.members.find(member => member.playerId === error.accountId)
          return `${player?.name ?? 'A player'} needs more online coins for this table.`
        }
        return 'Could not reserve the entry coins. Try again.'
      }
    }
    const introMs = room.publicTable ? MATCH_INTRO_MS : FRIENDS_INTRO_MS
    startMatch(room, Date.now() + 750 + introMs, introMs)
    trackMatchStart(room, fundedRooms.get(room)?.pot.id)
    io.to(room.code).emit('match:started', snapshot(room, true))
    publish(room)
    return null
  } finally {
    startingRooms.delete(room)
  }
}

/* ───────────────────────────── socket wiring ───────────────────────────── */

io.on('connection', (socket) => {
  type IdentifyPayload = { playerId?: string; name?: string; token?: string }
  async function identify(payload: IdentifyPayload | undefined, ack?: (r: unknown) => void) {
    let account: Awaited<ReturnType<typeof authenticatedAccount>>
    try {
      account = payload?.token ? await authenticatedAccount(payload.token) : undefined
    } catch {
      return ack?.({ ok: false, error: 'Account service unavailable. Please try again.' })
    }
    if ((payload?.token || (typeof payload?.playerId === 'string' && payload.playerId.startsWith('acct_'))) && !account) {
      return ack?.({ ok: false, error: 'Sign in again to play online' })
    }
    const playerId = account?.id ?? payload?.playerId
    if (typeof playerId !== 'string' || !playerId) {
      ack?.({ ok: false, error: 'playerId required' })
      return
    }
    if (playerId.startsWith('bot:')) return ack?.({ ok: false, error: 'Bot seats are controlled by the server' })
    if (socket.data.playerId && socket.data.playerId !== playerId) {
      return ack?.({ ok: false, error: 'Reconnect to change accounts' })
    }
    socket.data.playerId = playerId
    if (account) {
      socket.data.accountId = account.id
      void socket.join(`wallet:${account.id}`)
    }
    socket.data.name = (typeof payload?.name === 'string' ? payload.name : account?.name ?? 'Player').slice(0, 16)
    ack?.({ ok: true })
  }

  let identification = Promise.resolve()
  socket.use(([event, payload, reply], next) => {
    if (event === 'identify') {
      identification = identification.then(() => identify(payload, typeof reply === 'function' ? reply : undefined))
    }
    // Clients may send a room command immediately after identifying.
    void identification.then(() => next(), () => next(new Error('Could not identify player')))
  })

  socket.on('match:clock', (_payload: unknown, ack?: (reply: unknown) => void) => {
    if (typeof ack === 'function') ack({ ok: true, serverNow: Date.now() })
  })

  socket.on('room:create', async (payload: { character?: unknown; entry?: unknown; game?: unknown },
    ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    if (!me) return ack?.({ ok: false, error: 'Identify first' })
    if (hasOtherLiveMatch(socket)) return ack?.({ ok: false, error: liveMatchMessage })

    const entry = readMatchEntry(payload?.entry)
    if (entry === undefined) return ack?.({ ok: false, error: 'Choose a listed coin entry.' })
    const game = readGame(payload?.game ?? 'ludo')
    if (!game) return ack?.({ ok: false, error: 'Unknown game.' })
    const blocked = await checkEntry(me.playerId, entry)
    if (blocked) return ack?.({ ok: false, error: blocked })
    if (!socket.connected || roomOfSocket(socket.id)) return ack?.({ ok: false, error: 'Leave your current room first.' })
    const room = createRoom(me.playerId, me.name, false, readCharacter(payload?.character), entry,
      { size: 4, variant: 'classic' }, game)
    bindSocket(room, me.playerId, socket.id)
    socket.join(room.code)
    ack?.({ ok: true, snapshot: snapshot(room) })
    publish(room)
    trackActivity({ kind: 'room.created', accountId: me.playerId, name: me.name, detail: 'Friends · ' + room.code })
  })

  socket.on('room:quick', async (payload: { character?: unknown; entry?: unknown; table?: unknown; game?: unknown },
    ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    if (!me) return ack?.({ ok: false, error: 'Identify first' })
    if (hasOtherLiveMatch(socket)) return ack?.({ ok: false, error: liveMatchMessage })
    const entry = readMatchEntry(payload?.entry)
    if (entry === undefined) return ack?.({ ok: false, error: 'Choose a listed coin entry.' })
    const table = readTableKind(payload?.table)
    if (!table) return ack?.({ ok: false, error: 'Choose a listed table.' })
    const game = readGame(payload?.game ?? 'ludo')
    if (!game) return ack?.({ ok: false, error: 'Unknown game.' })
    const blocked = await checkEntry(me.playerId, entry)
    if (blocked) return ack?.({ ok: false, error: blocked })
    if (!socket.connected) return
    const current = roomOfSocket(socket.id)
    if (current) return ack?.({ ok: true, snapshot: snapshot(current) })
    // Only ever paired with people who asked for the same game, table and stake.
    const open = allRooms().find(room => room.publicTable && room.entry === entry && room.phase === 'lobby' &&
      room.game === game && room.size === table.size && room.variant === table.variant &&
      room.members.length < room.size && !startingRooms.has(room))
    const room = open ?? createRoom(me.playerId, me.name, true, undefined, entry, table, game)
    const joined = joinRoom(room.code, me.playerId, me.name, socket.id, readCharacter(payload?.character))
    if (!joined.ok) return ack?.({ ok: false, error: joined.error })
    socket.join(room.code)
    ack?.({ ok: true, snapshot: snapshot(room) })
    publish(room)
    trackActivity({ kind: 'room.joined', accountId: me.playerId, name: me.name, detail: 'Online · ' + room.code })
  })

  socket.on('room:join', async (payload: { code?: string; character?: unknown }, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    if (!me) return ack?.({ ok: false, error: 'Identify first' })

    const code = typeof payload?.code === 'string' ? payload.code.trim() : ''
    if (!/^\d{6}$/.test(code)) return ack?.({ ok: false, error: 'Enter the 6-digit code' })

    const room = getRoom(code)
    if (!room) return ack?.({ ok: false, error: 'No room with that code' })
    if (hasOtherLiveMatch(socket, room)) return ack?.({ ok: false, error: liveMatchMessage })
    if (!room.members.some(member => member.playerId === me.playerId)) {
      const blocked = await checkEntry(me.playerId, room.entry)
      if (blocked) return ack?.({ ok: false, error: blocked })
    }
    if (!socket.connected) return
    const current = roomOfSocket(socket.id)
    if (current && current !== room) return ack?.({ ok: false, error: 'Leave your current room first.' })
    if (room !== getRoom(code) || startingRooms.has(room)) return ack?.({ ok: false, error: 'The room is starting. Try again shortly.' })
    const oldSocketId = room.members.find(member => member.playerId === me.playerId)?.socketId
    const result = joinRoom(code, me.playerId, me.name, socket.id, readCharacter(payload?.character))
    if (!result.ok) return ack?.({ ok: false, error: result.error })

    if (oldSocketId && oldSocketId !== socket.id) void io.sockets.sockets.get(oldSocketId)?.leave(code)
    socket.join(code)
    ack?.({ ok: true, snapshot: snapshot(result.room) })
    if (result.room.phase === 'playing') socket.emit('match:started', snapshot(result.room, true))
    publish(result.room)
    trackActivity({ kind: 'room.joined', accountId: me.playerId, name: me.name, detail: 'Room ' + code })
  })

  socket.on('room:suspend', () => {
    const room = roomOfSocket(socket.id)
    if (room?.phase !== 'playing') return
    void socket.leave(room.code)
    markDisconnected(socket.id)
    publish(room)
  })

  socket.on('room:ready', (payload: { ready?: boolean }) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room || startingRooms.has(room)) return
    setReady(room, me.playerId, !!payload?.ready)
    publish(room)
  })

  socket.on('room:variant', (payload: { variant?: unknown }, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return ack?.({ ok: false, error: 'Not in a room' })
    if (startingRooms.has(room)) return ack?.({ ok: false, error: 'This match is starting.' })
    const error = setRoomVariant(room, me.playerId, payload?.variant)
    if (error) return ack?.({ ok: false, error })
    ack?.({ ok: true, snapshot: snapshot(room) })
    publish(room)
  })

  socket.on('room:bot-fill', (payload: { enabled?: unknown }, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return ack?.({ ok: false, error: 'Not in a room' })
    if (startingRooms.has(room)) return ack?.({ ok: false, error: 'This match is starting.' })
    const error = setRoomBotFill(room, me.playerId, payload?.enabled)
    if (error) return ack?.({ ok: false, error })
    ack?.({ ok: true, snapshot: snapshot(room) })
    publish(room)
  })

  socket.on('room:start', async (_p: unknown, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return ack?.({ ok: false, error: 'Not in a room' })
    if (room.hostId !== me.playerId) return ack?.({ ok: false, error: 'Only the host can start' })
    const error = await launchMatch(room, me.playerId)
    ack?.(error ? { ok: false, error } : { ok: true })
  })

  socket.on('room:leave', () => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return
    socket.leave(room.code)
    const seat = seatOf(room, me.playerId)
    if (seat !== null) trackMatchActivity(room, seat, 'match.left')
    if (room.phase === 'playing') {
      const member = room.members.find(item => item.playerId === me.playerId)
      if (member) member.forfeited = true
      markDisconnected(socket.id)
      if (seat !== null && eliminateSeat(room, seat)) {
        const funded = fundedRooms.get(room)
        if (funded?.seats.has(seat)) {
          funded.forfeits.add(me.playerId)
          funded.pendingForfeits.add(me.playerId)
          void persistForfeits(funded).catch(error => {
            console.warn('[match pot] Forfeit write will retry:', error instanceof Error ? error.name : 'Unknown error')
          })
        }
        settleResults(room)
      }
      publish(room)
      return
    }
    leaveRoom(room, me.playerId)
    if (room.members.length === 0 && room.phase !== 'finished') {
      trackMatchEnd(room, 'abandoned')
      void settlePot(room, [])
    }
    publish(room)
  })

  socket.on('match:roll', (payload: { deadline?: number }, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return ack?.({ ok: false, error: 'Not in a room' })
    const seat = seatOf(room, me.playerId)
    if (seat === null) return ack?.({ ok: false, error: 'No seat' })
    if (payload?.deadline !== undefined && payload.deadline !== room.match?.deadline) {
      return ack?.({ ok: false, error: 'Your turn changed.' })
    }

    const result = performRoll(room, seat)
    ack?.('error' in result ? { ok: false, error: result.error } : { ok: true })
  })

  socket.on('match:reaction', (payload: { kind?: unknown; to?: unknown; tokenId?: unknown }, reply?: (r: unknown) => void) => {
    if (typeof reply !== 'function') return
    const room = roomOfSocket(socket.id)
    const sender = room?.members.find(member => member.socketId === socket.id && member.connected)
    if (room?.phase !== 'playing' || !room.match || !sender || sender.seat === null ||
      room.match.eliminated.includes(sender.seat)) return reply({ ok: false, error: 'Join an active match first.' })
    if (typeof payload?.kind !== 'string' || !reactions.has(payload.kind) || !room.members.some(
      member => member.seat !== null && member.connected && member.seat === payload.to && member.seat !== sender.seat
        && !room.match?.eliminated.includes(member.seat),
    )) return reply({ ok: false, error: 'Choose a connected player and a reaction.' })
    const tokenId = payload.kind === 'bomb' ? undefined : payload.tokenId
    if (tokenId !== undefined && !room.match.tokens.some(token => token.id === tokenId && token.seat === payload.to)) {
      return reply({ ok: false, error: 'Choose a pawn belonging to that player.' })
    }
    if (!emitReaction(room, sender.seat, payload.to as Seat, payload.kind, tokenId)) {
      return reply({ ok: false, error: 'Wait for the current reaction to finish.' })
    }
    reply({ ok: true })
  })

  socket.on('match:emoji', (payload: { emoji?: unknown; to?: unknown }, reply?: (r: unknown) => void) => {
    if (typeof reply !== 'function') return
    const room = roomOfSocket(socket.id)
    const sender = room?.members.find(member => member.socketId === socket.id && member.connected)
    if (room?.phase !== 'playing' || !room.match || !sender || sender.seat === null ||
      room.match.eliminated.includes(sender.seat)) return reply({ ok: false, error: 'Join an active match first.' })
    if (typeof payload?.emoji !== 'string' || !quickEmojis.has(payload.emoji) || !room.members.some(
      member => member.seat !== null && member.connected && member.seat === payload.to && member.seat !== sender.seat
        && !room.match?.eliminated.includes(member.seat),
    )) return reply({ ok: false, error: 'Choose a connected player and an emoji.' })
    emitEmoji(room, sender.seat, payload.to as Seat, payload.emoji)
    reply({ ok: true })
  })

  socket.on('match:sound', (payload: { clip?: unknown; allPlayers?: unknown; targetSeat?: unknown }, reply?: (r: unknown) => void) => {
    if (typeof reply !== 'function') return
    const room = roomOfSocket(socket.id)
    const sender = room?.members.find(member => member.socketId === socket.id && member.connected && member.seat !== null)
    if (room?.phase !== 'playing' || sender?.seat == null) return reply({ ok: false, error: 'Join a match to play a sound.' })
    const clip = payload?.clip
    if (typeof clip !== 'number' || !Number.isInteger(clip) || clip < 1 || clip > MATCH_SOUND_COUNT || INTERNAL_SOUND_IDS.has(clip)) {
      return reply({ ok: false, error: 'That sound is unavailable.' })
    }
    const allPlayers = Boolean(payload?.allPlayers)
    const rawTarget = payload?.targetSeat
    const targetSeat = !allPlayers && (rawTarget === 0 || rawTarget === 1 || rawTarget === 2 || rawTarget === 3)
      && room.match?.seats.includes(rawTarget)
      ? rawTarget
      : undefined
    if (!emitMatchSound(room, sender.seat, clip, allPlayers, targetSeat)) {
      return reply({ ok: false, error: 'Give the sound a moment before playing another.' })
    }
    reply({ ok: true })
  })

  socket.on('match:move', (payload: { tokenId?: string; weapon?: unknown; deadline?: number }, ack?: (r: unknown) => void) => {
    const me = identityOf(socket)
    const room = roomOfSocket(socket.id)
    if (!me || !room) return ack?.({ ok: false, error: 'Not in a room' })
    const seat = seatOf(room, me.playerId)
    if (seat === null) return ack?.({ ok: false, error: 'No seat' })
    if (payload?.deadline !== undefined && payload.deadline !== room.match?.deadline) {
      return ack?.({ ok: false, error: 'Your turn changed.' })
    }
    if (!payload?.tokenId) return ack?.({ ok: false, error: 'tokenId required' })

    const result = performMove(room, seat, payload.tokenId, payload.weapon)
    ack?.('error' in result ? { ok: false, error: result.error } : { ok: true })
  })

  socket.on('disconnect', () => {
    const room = markDisconnected(socket.id)
    if (room) publish(room)
  })
})

/**
 * Turn clock. A seat that runs out of time — because the player is thinking too
 * long, lost signal, or closed the app — has its turn played for it, so one
 * dropped tester cannot freeze everyone else's room.
 */
setInterval(() => {
  const now = Date.now()
  for (const room of roomsNeedingAttention(now)) {
    const m = room.match!
    const seat = m.current
    // A bot is on the same clock as everyone else, only a much shorter one.
    // It never misses a roll, because it is never away.
    const bot = isBotSeat(room, seat)
    if (m.phase === 'await-roll') {
      if (bot) performRoll(room, seat, false)
      else if (missRoll(room)) {
        trackMatchActivity(room, seat, 'match.eliminated', 'Five missed dice rolls')
        settleResults(room)
        publish(room)
      } else performRoll(room, seat, false)
    } else if (m.phase === 'await-move') {
      const tokenId = autoPick(room)
      if (tokenId) performMove(room, seat, tokenId, bot ? randomWeapon() : undefined)
    }
  }
  for (const room of openPublicTables(now)) {
    // A public table runs itself: it plays the moment it is full, and once the
    // fill window closes it sits bots in whatever seats are left rather than
    // leaving people waiting on strangers who may never come.
    if (room.members.length < room.size) fillWithBots(room)
    if (!humansOf(room).some(member => member.connected)) continue
    void launchMatch(room, null).then(error => {
      if (!error) return
      // A table that silently refuses to start looks exactly like a hung server
      // from the outside, so say why. Once per fill window, not once a second.
      console.warn(`[public table] ${room.code} did not start: ${error}`)
      // Give it another window rather than hammering the pot every second.
      room.fillBy = Date.now() + PUBLIC_FILL_MS
      publish(room)
    })
  }
  for (const room of abandonedTables(now)) {
    trackMatchEnd(room, 'abandoned')
    void settlePot(room, [])
    room.phase = 'finished'
  }
  for (const room of sweepIdleRooms()) if (room.phase !== 'finished') {
    trackMatchEnd(room, 'abandoned')
    void settlePot(room, [])
  }
}, 1000)

let maintainingPots = false
setInterval(async () => {
  if (maintainingPots) return
  maintainingPots = true
  try {
    const store = await accountStore()
    const now = Date.now()
    await store.renewMatchPots([...fundedRooms.values()].map(({ pot }) => pot.id), now + POT_LEASE_MS)
    for (const [room, funded] of fundedRooms) {
      if (funded.winners) await settlePot(room, funded.winners)
      else await persistForfeits(funded)
    }
    for (const pot of await store.expiredMatchPots(now)) {
      if (await store.settleMatchPot(pot.id, [], now)) walletChanged(pot.accounts)
    }
  } catch (error) {
    console.warn('[match pot] Maintenance will retry:', error instanceof Error ? error.name : 'Unknown error')
  } finally {
    maintainingPots = false
  }
}, 30_000).unref()

function roomsNeedingAttention(now: number): Room[] {
  return allRooms().filter((room) => {
    const m = room.match
    return !!m && room.phase === 'playing' && m.phase !== 'ended' && now >= m.deadline
  })
}

/** Public tables that are full, or have waited long enough to stop waiting. */
function openPublicTables(now: number): Room[] {
  return allRooms().filter(room => room.publicTable && room.phase === 'lobby' && !startingRooms.has(room)
    && (room.members.length >= room.size || now >= room.fillBy))
}

/**
 * Matches whose last real player has been gone a while. Without this the bots
 * would happily play on by themselves and the room would never be swept.
 */
function abandonedTables(now: number): Room[] {
  return allRooms().filter(room => room.phase === 'playing' && room.members.some(member => member.bot)
    && !humansOf(room).some(member => member.connected) && now - room.lastActivity > ABANDONED_MS)
}

http.listen({ port:PORT, host:process.env.LUDO_BIND_HOST }, () => {
  console.log(`[ludo] listening on :${PORT} (turn clock ${TURN_MS / 1000}s)`)
})
