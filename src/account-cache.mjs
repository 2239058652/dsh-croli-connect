import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/** A failed account cache read; never carries a path or a value. */
function failure(code) {
  return Object.assign(new Error(code), { code })
}

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
const isTaskId = value => isFiniteNumber(value) || (typeof value === 'string' && value.length > 0 && value.length <= 128)

/**
 * The trial allowance, or `null`.
 *
 * Malformed trial data keeps the balance and drops only the allowance: a display
 * cache must degrade field by field, never all at once.
 */
function validTrial(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) return null
  return {
    active: value.active === true,
    remainingCredits: isFiniteNumber(value.remainingCredits) ? value.remainingCredits : null,
    nextResetAt: isTime(value.nextResetAt) ? value.nextResetAt : null,
  }
}

function validTask(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw failure('account_cache_invalid')
  if (!isTaskId(value.id) || !isFiniteNumber(value.progress) || !isFiniteNumber(value.target)) throw failure('account_cache_invalid')
  return {
    id: value.id,
    progress: value.progress,
    target: value.target,
    checkedIn: value.checkedIn === true,
    available: value.available === true,
  }
}

/**
 * Keep every task this cache can describe, drop the rest.
 *
 * One malformed task must never cost the balance: this is a display cache, and a
 * missing row is far less wrong than a blank card.
 */
function validTasks(value) {
  if (!Array.isArray(value)) return []
  const tasks = []
  for (const item of value) {
    try {
      tasks.push(validTask(item))
    } catch {
      // Skip only this entry.
    }
  }
  return tasks
}

/**
 * Last known account numbers, stored so a restart can show them without asking
 * the service anything.
 *
 * This is a **display cache**, not a source of truth: it is only ever read on
 * startup and only ever written after an explicit refresh or a successful
 * check-in. Nothing here decides whether the account is usable — the live
 * `/account` refresh does. An unreadable or malformed file is therefore treated
 * as "no cache", never as an error the user has to deal with.
 */
export class AccountCache {
  constructor({ dataDir }) {
    this.path = join(dataDir, 'account.json')
    this.cached = null
  }

  /**
   * The stored snapshot, or `null` when there is nothing usable.
   *
   * Never throws: a corrupt cache must not stop the plugin from starting.
   */
  read() {
    if (this.cached !== null) return this.cached
    let raw
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      this.cached = null
      return null
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) {
      this.cached = null
      return null
    }
    // A balance without a time cannot be described honestly, so it is dropped.
    if (!isFiniteNumber(raw.balance) || !isTime(raw.updatedAt)) {
      this.cached = null
      return null
    }
    try {
      this.cached = {
        balance: raw.balance,
        trial: validTrial(raw.trial),
        checkinTasks: validTasks(raw.checkinTasks),
        updatedAt: raw.updatedAt,
      }
    } catch {
      this.cached = null
    }
    return this.cached
  }

  /**
   * Replace the cache with a fresh snapshot.
   *
   * Written atomically so a crash mid-write cannot leave a half file behind. A
   * write failure is reported to the caller but must not fail the account
   * refresh that produced the numbers: the session already has them in memory.
   *
   * @param {{ balance: number|null, trial: object|null, checkinTasks: object[], updatedAt: string|null }} snapshot
   * @returns {boolean} whether the file was written
   */
  save(snapshot) {
    if (!isFiniteNumber(snapshot?.balance) || !isTime(snapshot?.updatedAt)) return false
    const document = {
      version: 1,
      balance: snapshot.balance,
      trial: validTrial(snapshot.trial),
      checkinTasks: validTasks(snapshot.checkinTasks),
      updatedAt: snapshot.updatedAt,
    }
    const temp = `${this.path}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.path)
    } catch {
      try { unlinkSync(temp) } catch { /* Only this write's unique temporary file. */ }
      return false
    }
    this.cached = document
    return true
  }

  /**
   * Delete the cache, because it describes an account that is no longer signed in.
   *
   * A balance left on disk would be shown at the next startup as if it belonged to
   * whoever signs in next. Never throws: a cache that cannot be removed is still
   * ignored afterwards, since `read()` only ever runs at construction.
   *
   * @returns {boolean} whether a file was actually removed
   */
  clear() {
    this.cached = null
    try {
      unlinkSync(this.path)
      return true
    } catch {
      return false
    }
  }
}
