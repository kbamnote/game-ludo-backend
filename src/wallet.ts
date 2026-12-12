import { randomInt } from 'node:crypto'
import { readMatchEntry, type MatchEntry } from './matchEntry.js'

const CHEST_MS = 3 * 60 * 60_000
const SPIN_MS = 24 * 60 * 60_000
const FLIP_MS = 1_450
const PRIZES = [100, 250, 75, 500, 150, 300] as const
const MILESTONES = new Map([[3, 10], [8, 25], [15, 50]])

type Side = 'heads' | 'tails'
export type WalletAction = { kind: 'chest' | 'spin' } | { kind: 'milestone'; goal: number }
  | { kind: 'coin-flip'; pick: Side; stake: Exclude<MatchEntry, 0> }
export type WalletRewards = {
  nextChestAt: number; lastSpinAt: number; lastSpinPrize: number
  seasonPoints: number; claimedMilestones: number[]
  lastFlipAt?: number
}
export type WalletReceipt = {
  coins: number; diamonds: number; rewards: WalletRewards
  coinChange: number; diamondChange: number; spinIndex?: number; result?: Side
}

export function emptyWalletRewards(): WalletRewards {
  return { nextChestAt: 0, lastSpinAt: 0, lastSpinPrize: 0, seasonPoints: 0, claimedMilestones: [] }
}

export class WalletRuleError extends Error {}

export function readWalletAction(input: Record<string, unknown>): WalletAction | undefined {
  if (input.kind === 'chest' || input.kind === 'spin') return { kind: input.kind }
  if (input.kind === 'milestone' && typeof input.goal === 'number' && MILESTONES.has(input.goal)) {
    return { kind: 'milestone', goal: input.goal }
  }
  if (input.kind === 'coin-flip' && (input.pick === 'heads' || input.pick === 'tails')) {
    const stake = readMatchEntry(input.stake)
    if (stake) return { kind: 'coin-flip', pick: input.pick, stake }
  }
}

export function resolveWalletAction(action: WalletAction, wallet: Pick<WalletReceipt, 'coins' | 'diamonds' | 'rewards'>, now: number): WalletReceipt {
  const rewards = { ...wallet.rewards }
  const receipt: WalletReceipt = { ...wallet, rewards, coinChange: 0, diamondChange: 0 }
  switch (action.kind) {
    case 'chest':
      if (now < rewards.nextChestAt) throw new WalletRuleError('The treasure chest is cooling down.')
      receipt.coinChange = randomInt(250, 1000)
      rewards.nextChestAt = now + CHEST_MS
      break
    case 'spin':
      if (now < rewards.lastSpinAt + SPIN_MS) throw new WalletRuleError('Your next free spin is still cooling down.')
      receipt.spinIndex = randomInt(PRIZES.length)
      receipt.coinChange = rewards.lastSpinPrize = PRIZES[receipt.spinIndex]
      rewards.lastSpinAt = now
      rewards.seasonPoints++
      break
    case 'milestone':
      if (rewards.seasonPoints < action.goal) throw new WalletRuleError('Earn more season points to claim this reward.')
      if (rewards.claimedMilestones.includes(action.goal)) throw new WalletRuleError('This milestone was already claimed.')
      rewards.claimedMilestones = [...rewards.claimedMilestones, action.goal]
      receipt.diamondChange = MILESTONES.get(action.goal)!
      break
    case 'coin-flip':
      if (wallet.coins < action.stake) throw new WalletRuleError('You don’t have enough coins for that stake.')
      if (rewards.lastFlipAt !== undefined && now < rewards.lastFlipAt + FLIP_MS) {
        throw new WalletRuleError('Give the previous toss time to land.')
      }
      rewards.lastFlipAt = now
      receipt.result = randomInt(2) === 0 ? 'heads' : 'tails'
      receipt.coinChange = receipt.result === action.pick ? action.stake : -action.stake
      break
  }
  receipt.coins += receipt.coinChange
  receipt.diamonds += receipt.diamondChange
  return receipt
}
