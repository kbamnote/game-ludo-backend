import { randomUUID } from 'node:crypto'

/** How long a public online queue waits for a real opponent before seating an AI player. */
export const ONLINE_BOT_WAIT_MS = 7_000

const BOT_NAMES = ['Rover', 'Pixel', 'Scout', 'Nimbus', 'Comet', 'Juno', 'Bolt', 'Echo'] as const

export function isBotId(id: string) {
  return id.startsWith('bot:')
}

export function makeBot(usedNames: Iterable<string> = []): { id: string; name: string; bot: true } {
  const taken = new Set(usedNames)
  const base = BOT_NAMES.find(name => !taken.has(`${name} (AI)`) && !taken.has(name))
    ?? `Bot ${taken.size + 1}`
  return {
    id: `bot:${randomUUID()}`,
    name: `${base} (AI)`,
    bot: true,
  }
}
