import { HOME_STEP, SAFE_CELLS, TRACK_CELLS, trackIndexFor, type Move, type Seat, type Token } from './rules.js'

type PlayStyle = 'bold' | 'careful' | 'balanced'

export const COMPUTER_PROFILES = [
  { name: 'Aarav', style: 'bold', dance: 11 },
  { name: 'Kavya', style: 'careful', dance: 20 },
  { name: 'Pranay', style: 'balanced', dance: 21 },
  { name: 'Ananya', style: 'bold', dance: 22 },
  { name: 'Ishaan', style: 'careful', dance: 21 },
  { name: 'Diya', style: 'balanced', dance: 11 },
  { name: 'Meera', style: 'careful', dance: 22 },
  { name: 'Arjun', style: 'bold', dance: 20 },
] as const

export function computerProfile(name: string) {
  return COMPUTER_PROFILES.find(profile => profile.name === name) ?? COMPUTER_PROFILES[2]
}

function danger(tokens: Token[], seat: Seat, progress: number, teams: boolean, captured: string[]) {
  const square = trackIndexFor(seat, progress)
  return square !== null && !SAFE_CELLS.has(square) && tokens.some(token => {
    if (token.seat === seat || (teams && token.seat % 2 === seat % 2) || captured.includes(token.id)) return false
    const enemy = trackIndexFor(token.seat, token.progress)
    if (enemy === null) return false
    const gap = (square - enemy + TRACK_CELLS.length) % TRACK_CELLS.length
    return gap > 0 && gap <= 6 && trackIndexFor(token.seat, token.progress + gap) === square
  })
}

export function chooseComputerMove(tokens: Token[], seat: Seat, moves: Move[], style: PlayStyle,
  teams: boolean, random = Math.random): string | null {
  let best: Move | undefined
  let bestScore = -Infinity
  for (const move of moves) {
    const exposed = danger(tokens, seat, move.to, teams, move.captures)
    const escaped = !exposed && danger(tokens, seat, move.from, teams, move.captures)
    const square = trackIndexFor(seat, move.to)
    const safe = square === null || SAFE_CELLS.has(square)
    const score = move.to + (move.finishes ? 155 : 0) + (move.entersBoard ? 32 : 0)
      + (move.captures.length ? (style === 'bold' ? 126 : 70) : 0)
      + (safe ? (style === 'careful' ? 34 : 14) : 0)
      + (escaped ? 27 : 0) - (exposed ? (style === 'careful' ? 95 : style === 'bold' ? 14 : 42) : 0)
      + random() * 18
    if (score > bestScore) { best = move; bestScore = score }
  }
  return best?.tokenId ?? null
}

export type ComputerEffect = { from: Seat } & (
  { clip: number } | { to: Seat; emoji: '👏' | '😮' | '😂' } | { to: Seat; kind: 'duck' | 'gift' }
)

export function computerEffect({ mover, tokens, captures, from, to, name, opponent, computerVictim, teams }: {
  mover: Seat; tokens: Token[]; captures: string[]; from: number; to: number; name?: string;
  opponent?: Seat; computerVictim?: Seat; teams: boolean
}, random = Math.random): ComputerEffect | null {
  if (name !== undefined && to === HOME_STEP && random() < .6) {
    const favourite = computerProfile(name).dance
    const alternatives = [11, 20, 21, 22].filter(clip => clip !== favourite)
    const choice = random()
    return { from: mover, clip: choice < .65 ? favourite : alternatives[Math.min(2, Math.floor((choice - .65) / .35 * 3))] }
  }
  if (name !== undefined && opponent !== undefined && captures.length && random() < .55) {
    return random() < .35 ? { from: mover, to: opponent, kind: 'duck' } : { from: mover, to: opponent, emoji: '😂' }
  }
  if (computerVictim !== undefined && random() < .45) {
    return random() < .25 ? { from: computerVictim, to: mover, kind: 'gift' } : { from: computerVictim, to: mover, emoji: '😮' }
  }
  if (name !== undefined && opponent !== undefined && !captures.length && to < HOME_STEP &&
    danger(tokens, mover, from, teams, []) && !danger(tokens, mover, to, teams, []) && random() < .28) {
    return { from: mover, to: opponent, emoji: '👏' }
  }
  return null
}
