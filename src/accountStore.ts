import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MongoClient, MongoServerError } from 'mongodb'
import type { MatchPot } from './matchEntry.js'
import { mongoAdmin, sqliteAdmin, type Activity, type AdminStore } from './adminStore.js'
import { emptyWalletRewards, resolveWalletAction, WalletRuleError, type WalletAction, type WalletReceipt, type WalletRewards } from './wallet.js'

export type Provider = 'google' | 'facebook'
export type Account = { id: string; provider: Provider | 'guest'; name: string; coins: number; diamonds: number; avatar: number | null; avatarId?: string }
export type FriendSource = 'game' | 'facebook'
export type FriendSummary = {
  id: string
  name: string
  provider: Provider | 'guest'
  avatar: number | null
  source: FriendSource
  addedAt: number
}
export type PlayerSearchResult = Pick<Account, 'id' | 'name' | 'provider' | 'avatar'>
type OAuthReturnTarget = 'app' | 'web' | 'expoGo'
const returnTargets = ['app', 'web', 'expoGo'] as const
type OAuthClaim = { verifier: string; returnTarget: OAuthReturnTarget }
type AccountRecord = Account & { subject: string }
type OAuthStart = {
  state: string
  requestHash: string
  provider: Provider
  verifier: string
  expires: number
  returnTarget: OAuthReturnTarget
}

interface AccountStore {
  admin: AdminStore
  accountById(id: string): Account | undefined | Promise<Account | undefined>
  walletSnapshot(id: string): { account: Account; rewards: WalletRewards } | undefined |
    Promise<{ account: Account; rewards: WalletRewards } | undefined>
  applyWalletAction(id: string, requestId: string, action: WalletAction): WalletReceipt | Promise<WalletReceipt>
  fundMatchPot(pot: MatchPot): { id: string; coins: number }[] | Promise<{ id: string; coins: number }[]>
  recordMatchPotForfeits(id: string, accountIds: string[]): void | Promise<void>
  settleMatchPot(id: string, winners: string[], expiredBefore?: number, forfeits?: string[]): boolean | Promise<boolean>
  renewMatchPots(ids: string[], expiresAt: number): void | Promise<void>
  expiredMatchPots(now: number): Pick<MatchPot, 'id' | 'accounts'>[] | Promise<Pick<MatchPot, 'id' | 'accounts'>[]>
  createAccount(input: AccountRecord): Account | Promise<Account>
  replaceAccountName(id: string, previous: string, name: string): Account | undefined | Promise<Account | undefined>
  saveAvatar(id: string, avatar: number, avatarId?: string): Account | undefined | Promise<Account | undefined>
  saveSession(hash: string, accountId: string, expires: number): void | Promise<void>
  sessionAccount(hash: string): Account | undefined | Promise<Account | undefined>
  startOAuth(attempt: OAuthStart): void | Promise<void>
  claimOAuth(state: string, provider: Provider): OAuthClaim | undefined | Promise<OAuthClaim | undefined>
  finishOAuth(state: string, result?: { accountId: string; receiptHash: string }): void | Promise<void>
  oauthAccount(requestHash: string, receiptHash: string): Account | undefined | Promise<Account | undefined>
  listFriends(accountId: string): FriendSummary[] | Promise<FriendSummary[]>
  addFriend(accountId: string, friendId: string, source: FriendSource): FriendSummary | undefined | Promise<FriendSummary | undefined>
  removeFriend(accountId: string, friendId: string): boolean | Promise<boolean>
  searchAccounts(query: string, excludeId: string): PlayerSearchResult[] | Promise<PlayerSearchResult[]>
  saveFacebookFriends(accountId: string, facebookSubjects: string[]): number | Promise<number>
}

export class AccountStorageUnavailable extends Error {}
export class InsufficientMatchCoins extends Error {
  constructor(readonly accountId: string) { super('A player does not have enough online coins.') }
}

function potCredits(pot: Pick<MatchPot, 'accounts' | 'entry'>, winners: string[], forfeits: string[]) {
  if (!winners.length) return pot.accounts.filter(id => !forfeits.includes(id)).map(id => ({ id, amount: pot.entry }))
  const recipients = [...new Set(winners)]
  if (recipients.some(id => !pot.accounts.includes(id))) throw Error('Winner was not in the match pot')
  const total = pot.entry * pot.accounts.length
  return recipients.map((id, index) => ({ id,
    amount: Math.floor(total / recipients.length) + Number(index < total % recipients.length),
  }))
}

function walletEvent(matchId: string, accountId: string, kind: string, coins: number): Activity {
  return { id: matchId + ':' + kind + ':' + accountId, at: Date.now(), accountId, matchId, kind, coins }
}

function walletActionEvent(id: string, requestId: string, action: WalletAction, receipt: WalletReceipt): Activity {
  return { id: id + ':wallet:' + requestId, accountId: id, at: Date.now(), kind: 'wallet.' + action.kind,
    coins: receipt.coinChange, diamonds: receipt.diamondChange }
}

function replayWalletAction(saved: { action: string; receipt: WalletReceipt }, action: string) {
  if (saved.action !== action) throw new WalletRuleError('This wallet request was already used.')
  return saved.receipt
}

function sqliteAccount(row: Record<string, unknown>): Account {
  const { id, provider, name, coins, diamonds, avatar, avatar_id } = row
  return { id, provider, name, coins, diamonds, avatar, ...(typeof avatar_id === 'string' && { avatarId: avatar_id }) } as Account
}

function sqliteStore(file: string): AccountStore {
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        name TEXT NOT NULL,
        coins INTEGER NOT NULL,
        diamonds INTEGER NOT NULL,
        avatar INTEGER CHECK (avatar BETWEEN 0 AND 4),
        avatar_id TEXT,
        UNIQUE (provider, subject)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES accounts(id),
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS match_pots (
        id TEXT PRIMARY KEY,
        entry INTEGER NOT NULL,
        accounts TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS match_pots_expiry ON match_pots(expires_at);
      CREATE TABLE IF NOT EXISTS match_pot_forfeits (
        pot_id TEXT NOT NULL REFERENCES match_pots(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL,
        PRIMARY KEY (pot_id, account_id)
      );
      CREATE TABLE IF NOT EXISTS wallet_rewards (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id),
        rewards TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wallet_actions (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        request_id TEXT NOT NULL,
        action TEXT NOT NULL,
        receipt TEXT NOT NULL,
        PRIMARY KEY (account_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS oauth (
        state TEXT PRIMARY KEY,
        request_hash TEXT UNIQUE NOT NULL,
        provider TEXT NOT NULL,
        verifier TEXT NOT NULL,
        expires INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        return_web INTEGER NOT NULL DEFAULT 0,
        receipt_hash TEXT,
        account_id TEXT REFERENCES accounts(id)
      );
      CREATE TABLE IF NOT EXISTS friends (
        account_id TEXT NOT NULL REFERENCES accounts(id),
        friend_id TEXT NOT NULL REFERENCES accounts(id),
        source TEXT NOT NULL DEFAULT 'game',
        added_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, friend_id)
      );
      CREATE INDEX IF NOT EXISTS friends_account ON friends(account_id, added_at DESC);
    `)
    transaction(() => {
      if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === 'avatar_id')) {
        db.exec('ALTER TABLE accounts ADD COLUMN avatar_id TEXT')
      }
    })
  } catch (error) {
    db.close()
    throw error
  }
  const fields = 'id, provider, name, coins, diamonds, avatar, avatar_id'
  const getAccount = (id: string) => {
    const row = db.prepare('SELECT ' + fields + ' FROM accounts WHERE id = ?').get(id)
    return row && sqliteAccount(row)
  }
  const walletRewards = (id: string) => {
    const row = db.prepare('SELECT rewards FROM wallet_rewards WHERE account_id = ?').get(id)
    return row ? JSON.parse(String(row.rewards)) as WalletRewards : emptyWalletRewards()
  }
  const admin = sqliteAdmin(db)
  function transaction<T>(operation: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    admin,
    accountById: getAccount,
    walletSnapshot(id) {
      const row = db.prepare(`SELECT accounts.*, wallet_rewards.rewards FROM accounts
        LEFT JOIN wallet_rewards ON accounts.id = wallet_rewards.account_id WHERE accounts.id = ?`).get(id)
      if (!row) return
      const { rewards } = row
      return {
        account: sqliteAccount(row),
        rewards: rewards ? JSON.parse(String(rewards)) as WalletRewards : emptyWalletRewards(),
      }
    },
    applyWalletAction(id, requestId, action) {
      return transaction(() => {
        const key = JSON.stringify(action)
        const saved = db.prepare('SELECT action, receipt FROM wallet_actions WHERE account_id = ? AND request_id = ?').get(id, requestId)
        if (saved) return replayWalletAction({ action: String(saved.action), receipt: JSON.parse(String(saved.receipt)) }, key)
        const account = getAccount(id)
        if (!account) throw new WalletRuleError('Wallet account is unavailable.')
        const { coins, diamonds } = account
        const receipt = resolveWalletAction(action, { coins, diamonds, rewards: walletRewards(id) }, Date.now())
        db.prepare('UPDATE accounts SET coins = ?, diamonds = ? WHERE id = ?').run(receipt.coins, receipt.diamonds, id)
        db.prepare('INSERT INTO wallet_rewards VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET rewards = excluded.rewards')
          .run(id, JSON.stringify(receipt.rewards))
        db.prepare('INSERT INTO wallet_actions VALUES (?, ?, ?, ?)').run(id, requestId, key, JSON.stringify(receipt))
        admin.saveActivity([walletActionEvent(id, requestId, action, receipt)])
        return receipt
      })
    },
    fundMatchPot(pot) {
      return transaction(() => {
        db.prepare('INSERT INTO match_pots VALUES (?, ?, ?, ?)').run(pot.id, pot.entry, JSON.stringify(pot.accounts), pot.expiresAt)
        const debit = db.prepare('UPDATE accounts SET coins = coins - ? WHERE id = ? AND coins >= ? RETURNING coins')
        const balances = pot.accounts.map(id => {
          const row = debit.get(pot.entry, id, pot.entry)
          if (!row) throw new InsufficientMatchCoins(id)
          return { id, coins: Number(row.coins) }
        })
        admin.saveActivity(pot.accounts.map(id => walletEvent(pot.id, id, 'coins.entry', -pot.entry)))
        return balances
      })
    },
    recordMatchPotForfeits(id, accountIds) {
      transaction(() => {
        const row = db.prepare('SELECT accounts FROM match_pots WHERE id = ?').get(id)
        if (!row) return
        const accounts = JSON.parse(String(row.accounts)) as string[]
        const record = db.prepare('INSERT OR IGNORE INTO match_pot_forfeits VALUES (?, ?)')
        for (const account of accountIds) if (accounts.includes(account)) record.run(id, account)
      })
    },
    settleMatchPot(id, winners, expiredBefore, forfeits = []) {
      return transaction(() => {
        const row = db.prepare('SELECT entry, accounts, expires_at FROM match_pots WHERE id = ?').get(id) as
          { entry: number; accounts: string; expires_at: number } | undefined
        if (!row || (expiredBefore !== undefined && row.expires_at > expiredBefore)) return false
        const credit = db.prepare('UPDATE accounts SET coins = coins + ? WHERE id = ?')
        const stored = db.prepare('SELECT account_id FROM match_pot_forfeits WHERE pot_id = ?').all(id)
        const credits = potCredits({ entry: row.entry, accounts: JSON.parse(row.accounts) as string[] }, winners,
          [...forfeits, ...stored.map(row => String(row.account_id))])
        for (const { id, amount } of credits) {
          if (credit.run(amount, id).changes !== 1) throw Error('Could not credit match coins')
        }
        admin.saveActivity(credits.map(credit => walletEvent(id, credit.id, winners.length ? 'coins.prize' : 'coins.refund', credit.amount)))
        db.prepare('DELETE FROM match_pots WHERE id = ?').run(id)
        return true
      })
    },
    renewMatchPots(ids, expiresAt) {
      const renew = db.prepare('UPDATE match_pots SET expires_at = ? WHERE id = ?')
      for (const id of ids) renew.run(expiresAt, id)
    },
    expiredMatchPots(now) {
      return db.prepare('SELECT id, accounts FROM match_pots WHERE expires_at <= ?').all(now)
        .map(row => ({ id: String(row.id), accounts: JSON.parse(String(row.accounts)) as string[] }))
    },
    createAccount({ id, provider, subject, name, coins, diamonds }) {
      db.prepare(`INSERT INTO accounts (id, provider, subject, name, coins, diamonds)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, subject) DO NOTHING`).run(id, provider, subject, name, coins, diamonds)
      return sqliteAccount(db.prepare('SELECT ' + fields + ' FROM accounts WHERE provider = ? AND subject = ?').get(provider, subject)!)
    },
    replaceAccountName(id, previous, name) {
      db.prepare('UPDATE accounts SET name = ? WHERE id = ? AND name = ?').run(name, id, previous)
      return getAccount(id)
    },
    saveAvatar(id, avatar, avatarId) {
      db.prepare('UPDATE accounts SET avatar = ?, avatar_id = ? WHERE id = ?').run(avatar, avatarId ?? null, id)
      return getAccount(id)
    },
    saveSession(hash, accountId, expires) {
      db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now())
      db.prepare(`INSERT INTO sessions (token_hash, account_id, expires) VALUES (?, ?, ?)
        ON CONFLICT(token_hash) DO UPDATE SET expires = excluded.expires`).run(hash, accountId, expires)
    },
    sessionAccount(hash) {
      const session = db.prepare('SELECT account_id FROM sessions WHERE token_hash = ? AND expires > ?')
        .get(hash, Date.now()) as { account_id: string } | undefined
      return session && getAccount(session.account_id)
    },
    startOAuth({ state, requestHash, provider, verifier, expires, returnTarget }) {
      db.prepare('DELETE FROM oauth WHERE expires <= ?').run(Date.now())
      db.prepare('INSERT INTO oauth (state, request_hash, provider, verifier, expires, return_web) VALUES (?, ?, ?, ?, ?, ?)')
        .run(state, requestHash, provider, verifier, expires, returnTargets.indexOf(returnTarget))
    },
    claimOAuth(state, provider) {
      const attempt = db.prepare(`UPDATE oauth SET status = 'exchanging'
        WHERE state = ? AND provider = ? AND expires > ? AND status = 'pending' RETURNING verifier, return_web`)
        .get(state, provider, Date.now()) as { verifier: string; return_web: number } | undefined
      // Keep the existing 0/1 encoding for app and web attempts.
      return attempt && { verifier: attempt.verifier, returnTarget: returnTargets[attempt.return_web] ?? 'app' }
    },
    finishOAuth(state, result) {
      db.prepare('UPDATE oauth SET status = ?, account_id = ?, receipt_hash = ? WHERE state = ?')
        .run(result ? 'done' : 'failed', result?.accountId ?? null, result?.receiptHash ?? null, state)
    },
    oauthAccount(requestHash, receiptHash) {
      const attempt = db.prepare("SELECT account_id FROM oauth WHERE request_hash = ? AND receipt_hash = ? AND status = 'done' AND expires > ?")
        .get(requestHash, receiptHash, Date.now()) as { account_id: string } | undefined
      return attempt && getAccount(attempt.account_id)
    },
    listFriends(accountId) {
      return db.prepare(`
        SELECT a.id, a.name, a.provider, a.avatar, f.source, f.added_at AS addedAt
        FROM friends f
        JOIN accounts a ON a.id = f.friend_id
        WHERE f.account_id = ?
        ORDER BY f.added_at DESC
      `).all(accountId) as FriendSummary[]
    },
    addFriend(accountId, friendId, source) {
      if (accountId === friendId) return undefined
      const friend = getAccount(friendId)
      if (!friend) return undefined
      const now = Date.now()
      db.prepare(`
        INSERT INTO friends (account_id, friend_id, source, added_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, friend_id) DO UPDATE SET source = CASE WHEN excluded.source = 'facebook' THEN 'facebook' ELSE friends.source END
      `).run(accountId, friendId, source, now)
      return { id: friend.id, name: friend.name, provider: friend.provider, avatar: friend.avatar, source, addedAt: now }
    },
    removeFriend(accountId, friendId) {
      return db.prepare('DELETE FROM friends WHERE account_id = ? AND friend_id = ?').run(accountId, friendId).changes > 0
    },
    searchAccounts(query, excludeId) {
      const clean = query.trim()
      if (!clean) return []
      const pattern = '%' + clean.replace(/[%_\\]/g, '\\$&') + '%'
      return db.prepare(`
        SELECT id, name, provider, avatar FROM accounts
        WHERE id != ? AND (id = ? OR name LIKE ? ESCAPE '\\')
        ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, name ASC
        LIMIT 12
      `).all(excludeId, clean, pattern, clean) as PlayerSearchResult[]
    },
    saveFacebookFriends(accountId, facebookSubjects) {
      if (!facebookSubjects.length) return 0
      const now = Date.now()
      const find = db.prepare("SELECT id FROM accounts WHERE provider = 'facebook' AND subject = ?")
      const insert = db.prepare(`
        INSERT INTO friends (account_id, friend_id, source, added_at) VALUES (?, ?, 'facebook', ?)
        ON CONFLICT(account_id, friend_id) DO UPDATE SET source = 'facebook'
      `)
      let count = 0
      for (const subject of facebookSubjects) {
        const row = find.get(subject) as { id: string } | undefined
        if (row && row.id !== accountId) {
          insert.run(accountId, row.id, now)
          count++
        }
      }
      return count
    },
  }
}

type MongoAccount = Omit<AccountRecord, 'id'> & { _id: string; walletRewards?: WalletRewards }
type MongoSession = { _id: string; accountId: string; expires: Date }
type MongoFriend = { accountId: string; friendId: string; source: FriendSource; addedAt: number }
type MongoAttempt = Omit<OAuthStart, 'expires' | 'state'> & {
  _id: string
  expires: Date
  status: 'pending' | 'exchanging' | 'done' | 'failed'
  accountId?: string
  receiptHash?: string
  returnWeb?: boolean
}

function publicAccount(row: MongoAccount): Account {
  return { id: row._id, provider: row.provider, name: row.name, coins: row.coins, diamonds: row.diamonds, avatar: row.avatar,
    ...(row.avatarId && { avatarId: row.avatarId }) }
}

async function mongoStore(uri: string): Promise<AccountStore> {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 4500,
    connectTimeoutMS: 4500,
    socketTimeoutMS: 7000,
    waitQueueTimeoutMS: 4500,
  })
  const database = client.db(process.env.MONGODB_DATABASE || 'cgp')
  const accounts = database.collection<MongoAccount>('accounts')
  const sessions = database.collection<MongoSession>('sessions')
  const friends = database.collection<MongoFriend>('friends')
  const oauth = database.collection<MongoAttempt>('oauth')
  const pots = database.collection<Omit<MatchPot, 'id'> & { _id: string; forfeits?: string[] }>('match_pots')
  const walletActions = database.collection<{ _id: string; accountId: string; action: string; receipt: WalletReceipt }>('wallet_actions')
  let admin: AdminStore
  try {
    await client.connect()
    await Promise.all([
      accounts.createIndex({ provider: 1, subject: 1 }, { unique: true }),
      sessions.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }),
      friends.createIndex({ accountId: 1, friendId: 1 }, { unique: true }),
      pots.createIndex({ expiresAt: 1 }),
      walletActions.createIndex({ accountId: 1 }),
      oauth.createIndexes([
        { key: { requestHash: 1 }, unique: true },
        { key: { expires: 1 }, expireAfterSeconds: 0 },
      ]),
    ])
    admin = await mongoAdmin(database)
  } catch (error) {
    await client.close()
    throw error
  }

  const getAccount = async (id: string) => {
    const row = await accounts.findOne({ _id: id })
    return row ? publicAccount(row) : undefined
  }
  return {
    admin,
    accountById: getAccount,
    async walletSnapshot(id) {
      const row = await accounts.findOne({ _id: id })
      if (row) return { account: publicAccount(row), rewards: row.walletRewards ?? emptyWalletRewards() }
    },
    async applyWalletAction(id, requestId, action) {
      const actionId = id + ':' + requestId
      const key = JSON.stringify(action)
      try {
        return await client.withSession(session => session.withTransaction(async () => {
          const saved = await walletActions.findOne({ _id: actionId }, { session })
          if (saved) return replayWalletAction(saved, key)
          const account = await accounts.findOne({ _id: id }, { session })
          if (!account) throw new WalletRuleError('Wallet account is unavailable.')
          const progress = account.walletRewards ?? emptyWalletRewards()
          const { coins, diamonds } = account
          const receipt = resolveWalletAction(action, { coins, diamonds, rewards: progress }, Date.now())
          await accounts.updateOne({ _id: id }, {
            $set: { coins: receipt.coins, diamonds: receipt.diamonds, walletRewards: receipt.rewards },
          }, { session })
          await walletActions.insertOne({ _id: actionId, accountId: id, action: key, receipt }, { session })
          await admin.saveActivity([walletActionEvent(id, requestId, action, receipt)], session)
          return receipt
        }))
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error
        const saved = await walletActions.findOne({ _id: actionId })
        if (!saved) throw error
        return replayWalletAction(saved, key)
      }
    },
    async fundMatchPot({ id, ...pot }) {
      return client.withSession(session => session.withTransaction(async () => {
        await pots.insertOne({ _id: id, ...pot }, { session })
        const balances: { id: string; coins: number }[] = []
        for (const id of pot.accounts) {
          const account = await accounts.findOneAndUpdate({ _id: id, coins: { $gte: pot.entry } }, { $inc: { coins: -pot.entry } },
            { session, returnDocument: 'after', projection: { coins: 1 } })
          if (!account) throw new InsufficientMatchCoins(id)
          balances.push({ id, coins: account.coins })
        }
        await admin.saveActivity(pot.accounts.map(accountId => walletEvent(id, accountId, 'coins.entry', -pot.entry)), session)
        return balances
      }))
    },
    async recordMatchPotForfeits(id, accountIds) {
      if (!accountIds.length) return
      const pot = await pots.findOne({ _id: id }, { projection: { accounts: 1 } })
      if (!pot) return
      const forfeits = accountIds.filter(account => pot.accounts.includes(account))
      if (forfeits.length) await pots.updateOne({ _id: id }, { $addToSet: { forfeits: { $each: forfeits } } })
    },
    settleMatchPot(id, winners, expiredBefore, forfeits = []) {
      return client.withSession(session => session.withTransaction(async () => {
        const pot = await pots.findOneAndDelete({ _id: id,
          ...(expiredBefore === undefined ? {} : { expiresAt: { $lte: expiredBefore } }),
        }, { session })
        if (!pot) return false
        const credits = potCredits(pot, winners, [...forfeits, ...(pot.forfeits ?? [])])
        for (const { id: accountId, amount } of credits) {
          const credit = await accounts.updateOne({ _id: accountId }, { $inc: { coins: amount } }, { session })
          if (!credit.matchedCount) throw Error('Could not credit match coins')
        }
        await admin.saveActivity(credits.map(credit => walletEvent(id, credit.id, winners.length ? 'coins.prize' : 'coins.refund', credit.amount)), session)
        return true
      }))
    },
    async renewMatchPots(ids, expiresAt) {
      if (ids.length) await pots.updateMany({ _id: { $in: ids } }, { $set: { expiresAt } })
    },
    async expiredMatchPots(now) {
      const rows = await pots.find({ expiresAt: { $lte: now } }, { projection: { _id: 1, accounts: 1 } }).toArray()
      return rows.map(row => ({ id: row._id, accounts: row.accounts }))
    },
    async createAccount({ id, provider, subject, ...account }) {
      const identity = { provider, subject }
      try {
        const row = await accounts.findOneAndUpdate(identity, { $setOnInsert: { _id: id, ...account } },
          { upsert: true, returnDocument: 'after' })
        if (row) return publicAccount(row)
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error
        const row = await accounts.findOne(identity)
        if (row) return publicAccount(row)
        throw error
      }
      throw new Error('Account could not be created')
    },
    async replaceAccountName(id, previous, name) {
      const row = await accounts.findOneAndUpdate({ _id: id, name: previous }, { $set: { name } }, { returnDocument: 'after' })
      return row ? publicAccount(row) : getAccount(id)
    },
    async saveAvatar(id, avatar, avatarId) {
      const update = avatarId ? { $set: { avatar, avatarId } } : { $set: { avatar }, $unset: { avatarId: '' as const } }
      const row = await accounts.findOneAndUpdate({ _id: id }, update, { returnDocument: 'after' })
      return row ? publicAccount(row) : undefined
    },
    async saveSession(hash, accountId, expires) {
      await sessions.updateOne({ _id: hash }, { $setOnInsert: { accountId }, $set: { expires: new Date(expires) } }, { upsert: true })
    },
    async sessionAccount(hash) {
      const session = await sessions.findOne({ _id: hash, expires: { $gt: new Date() } })
      return session ? getAccount(session.accountId) : undefined
    },
    async startOAuth({ state, expires, ...attempt }) {
      await oauth.insertOne({ _id: state, ...attempt, expires: new Date(expires), status: 'pending' })
    },
    async claimOAuth(state, provider) {
      const attempt = await oauth.findOneAndUpdate(
        { _id: state, provider, expires: { $gt: new Date() }, status: 'pending' },
        { $set: { status: 'exchanging' } },
      )
      return attempt ? {
        verifier: attempt.verifier,
        returnTarget: attempt.returnTarget ?? (attempt.returnWeb ? 'web' : 'app'),
      } : undefined
    },
    async finishOAuth(state, result) {
      await oauth.updateOne({ _id: state, status: 'exchanging' },
        { $set: result ? { ...result, status: 'done' } : { status: 'failed' } })
    },
    async oauthAccount(requestHash, receiptHash) {
      const attempt = await oauth.findOne({ requestHash, receiptHash, status: 'done', expires: { $gt: new Date() } })
      return attempt?.accountId ? getAccount(attempt.accountId) : undefined
    },
    async listFriends(accountId) {
      const rows = await friends.find({ accountId }).sort({ addedAt: -1 }).toArray()
      if (!rows.length) return []
      const ids = rows.map(r => r.friendId)
      const list = await accounts.find({ _id: { $in: ids } }).toArray()
      const byId = new Map(list.map(a => [a._id, a]))
      const result: FriendSummary[] = []
      for (const row of rows) {
        const acc = byId.get(row.friendId)
        if (acc) result.push({ id: acc._id, name: acc.name, provider: acc.provider, avatar: acc.avatar, source: row.source, addedAt: row.addedAt })
      }
      return result
    },
    async addFriend(accountId, friendId, source) {
      if (accountId === friendId) return undefined
      const friend = await getAccount(friendId)
      if (!friend) return undefined
      const now = Date.now()
      await friends.updateOne(
        { accountId, friendId },
        {
          $setOnInsert: { accountId, friendId, addedAt: now, ...(source === 'facebook' ? {} : { source }) },
          ...(source === 'facebook' ? { $set: { source: 'facebook' as const } } : {}),
        },
        { upsert: true },
      )
      return { id: friend.id, name: friend.name, provider: friend.provider, avatar: friend.avatar, source, addedAt: now }
    },
    async removeFriend(accountId, friendId) {
      const result = await friends.deleteOne({ accountId, friendId })
      return result.deletedCount > 0
    },
    async searchAccounts(query, excludeId) {
      const clean = query.trim()
      if (!clean) return []
      const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rows = await accounts.find({
        _id: { $ne: excludeId },
        $or: [{ _id: clean }, { name: { $regex: escaped, $options: 'i' } }],
      }, { projection: { _id: 1, name: 1, provider: 1, avatar: 1 }, limit: 12 }).toArray()
      return rows.map(r => ({ id: r._id, name: r.name, provider: r.provider, avatar: r.avatar }))
    },
    async saveFacebookFriends(accountId, facebookSubjects) {
      if (!facebookSubjects.length) return 0
      const matched = await accounts.find(
        { provider: 'facebook', subject: { $in: facebookSubjects }, _id: { $ne: accountId } },
        { projection: { _id: 1 } },
      ).toArray()
      if (!matched.length) return 0
      const now = Date.now()
      await friends.bulkWrite(matched.map(m => ({
        updateOne: {
          filter: { accountId, friendId: m._id },
          update: { $setOnInsert: { accountId, friendId: m._id, addedAt: now }, $set: { source: 'facebook' as const } },
          upsert: true,
        },
      })))
      return matched.length
    },
  }
}

let storage: Promise<AccountStore> | undefined

export function accountStore() {
  storage ??= (async () => {
    const uri = process.env.MONGODB_URI
    if (uri) return mongoStore(uri)

    const mount = process.env.RAILWAY_VOLUME_MOUNT_PATH
    const file = process.env.AUTH_DB_PATH || (mount && join(mount, 'accounts.sqlite'))
    if (!file && (process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === 'production')) {
      throw new AccountStorageUnavailable('Account storage is being set up')
    }
    return sqliteStore(file || '.accounts.sqlite')
  })().catch(error => {
    storage = undefined
    throw error
  })
  return storage
}
