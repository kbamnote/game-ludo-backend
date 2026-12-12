import { randomInt, randomUUID } from 'node:crypto'
import { COMPUTER_PROFILES } from './ludoComputer.js'

/** How long a public online queue waits for a real opponent before seating an AI player. */
export const ONLINE_BOT_WAIT_MS = 7_000

const PUBLIC_NAMES = COMPUTER_PROFILES.map(profile => profile.name)

export function isBotId(id: string) {
  return id.startsWith('bot:')
}

export function publicOpponentName(usedNames: Iterable<string>, seed = randomInt(PUBLIC_NAMES.length)) {
  const used = new Set(Array.from(usedNames, name => name.toLowerCase()))
  const offset = seed % PUBLIC_NAMES.length
  return [...PUBLIC_NAMES.slice(offset), ...PUBLIC_NAMES.slice(0, offset)]
    .find(name => !used.has(name.toLowerCase())) ?? 'Rohan'
}

export function makeBot(usedNames: Iterable<string> = []): { id: string; name: string; bot: true } {
  return {
    id: `bot:${randomUUID()}`,
    name: publicOpponentName(usedNames),
    bot: true,
  }
}
