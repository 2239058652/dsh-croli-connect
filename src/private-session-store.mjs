/**
 * Shared private session store, wired into login and model requests. A real
 * forced renewal and subsequent generation were verified on 2026-11-29.
 *
 * Owns one plugin-private session file (`auth.json`) and the coordination around
 * renewing it. Three contracts, nothing else:
 *
 *   read()                      explicit I/O, returns the parsed session
 *   getSession({forceRefresh})  valid token straight back, otherwise ONE renewal
 *   saveLogin(session)          explicit replace for a future OAuth login
 *   clearLogin()                explicit delete, so this machine is signed out
 *
 * Guarantees that matter to a caller:
 *   - construction performs no I/O; importing this module touches nothing;
 *   - a token with more than five minutes left is returned without a request;
 *   - renewal is single-flight per instance, and exclusive across instances via a
 *     `wx` lock on `auth-session.lock` — a held lock is never stolen;
 *   - an uncertain renewal leaves `auth-session.pending` behind and a later
 *     renewal refuses rather than replaying a possibly-rotated refresh token;
 *   - saving is atomic and refuses to overwrite a file another writer changed.
 *
 * Every refusal is a fixed lowercase code. No body, URL, token, or key is ever
 * attached to an error or written to a log.
 *
 * @module dsh-croli-connect/private-session-store
 */

import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const AUTH_FILE = 'auth.json'
const LOCK_FILE = 'auth-session.lock'
const PENDING_FILE = 'auth-session.pending'

/** The Clerk issuer this integration was observed to use. */
const TOKEN_URL = 'https://clerk.croli.net/oauth/token'
const CLIENT_ID = 'znV4SkcUsY1AektQ'

const MAX_ARTIFACT = 1_048_576
const MAX_RESPONSE = 65_536
const TIMEOUT_MS = 30_000
/** A token is only reused when it has more than this much life left. */
const VALID_MARGIN_MS = 5 * 60_000
const MAX_LIFETIME = 31_536_000

function fail(code, status) {
  throw Object.assign(new Error(`private session: ${code}`), { code, ...(status === undefined ? {} : { status }) })
}

/** A token is a non-empty single-line string; anything else is a fault. */
function isToken(value) {
  return typeof value === 'string' && value !== '' && !/[\r\n]/u.test(value)
}

/** `expires_at` is a positive safe integer *in seconds*. */
function isExpiry(value) {
  return Number.isSafeInteger(value) && value > 0
}

export class PrivateSessionStore {
  #dataDir
  #fetch
  #now
  #inFlight = null

  /**
   * @param {{ dataDir: string, fetch?: Function, now?: () => number }} options
   */
  constructor(options) {
    if (typeof options?.dataDir !== 'string' || options.dataDir === '') fail('bad_options')
    const transport = options.fetch ?? globalThis.fetch
    if (typeof transport !== 'function') fail('bad_options')
    const now = options.now ?? Date.now
    if (typeof now !== 'function') fail('bad_options')
    // No stat, no read, no socket: construction is inert.
    this.#dataDir = options.dataDir
    this.#fetch = transport
    this.#now = now
  }

  get #authPath() { return join(this.#dataDir, AUTH_FILE) }

  /** The fixed file names this store owns; useful for a caller's diagnostics. */
  paths() {
    return {
      auth: this.#authPath,
      lock: join(this.#dataDir, LOCK_FILE),
      pending: join(this.#dataDir, PENDING_FILE),
    }
  }

  /**
   * Read the session from disk. The result carries live secrets: keep it in
   * memory, never serialise it into a status payload or a log line.
   *
   * @returns {{ access_token: string, refresh_token: string, expires_at: number, [key: string]: unknown }}
   */
  read() {
    let size
    try {
      size = statSync(this.#authPath).size
    } catch {
      fail('session_absent')
    }
    if (!Number.isSafeInteger(size) || size > MAX_ARTIFACT) fail('session_too_large')
    let raw
    try {
      raw = readFileSync(this.#authPath, 'utf8')
    } catch {
      fail('session_unreadable')
    }
    if (Buffer.byteLength(raw) > MAX_ARTIFACT) fail('session_too_large')
    let value
    try {
      value = JSON.parse(raw)
    } catch {
      fail('session_malformed')
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('session_malformed')
    if (!isToken(value.access_token)) fail('access_token_missing')
    if (!isToken(value.refresh_token)) fail('refresh_token_missing')
    if (!isExpiry(value.expires_at)) fail('expiry_invalid')
    return value
  }

  /**
   * Return a usable session, renewing it once when it is close to expiry.
   *
   * A concurrent call on this instance receives the very same promise. A second
   * instance finds the lock held and refuses rather than stealing it.
   *
   * @param {{ forceRefresh?: boolean }} [options]
   */
  async getSession(options = {}) {
    if (this.#inFlight !== null) return this.#inFlight
    const run = this.#resolve(options.forceRefresh === true)
    this.#inFlight = run
    try {
      return await run
    } finally {
      if (this.#inFlight === run) this.#inFlight = null
    }
  }

  async #resolve(forceRefresh) {
    const current = this.read()
    if (!forceRefresh && current.expires_at * 1000 - this.#now() > VALID_MARGIN_MS) return current
    return this.#renew(current)
  }

  /** One exclusive renewal. Never replays a refresh token after an unclear outcome. */
  async #renew(seen) {
    const paths = this.paths()
    let lock = null
    try {
      lock = openSync(paths.lock, 'wx', 0o600)
    } catch {
      // A held lock is the more specific answer: someone else is renewing now.
      fail('refresh_locked')
    }
    let markerOwned = false
    try {
      // Checked under the lock: an earlier renewal may have rotated the token
      // without confirming it, so the stored refresh token may already be dead.
      if (existsSync(paths.pending)) fail('refresh_unconfirmed')

      // Re-read under the lock: another process may have renewed in between, in
      // which case its result is the one to return.
      const current = this.read()
      if (JSON.stringify(current) !== JSON.stringify(seen)
        && current.expires_at * 1000 - this.#now() > VALID_MARGIN_MS) {
        return current
      }

      writeFileSync(paths.pending, JSON.stringify({ startedAt: this.#now() }), { flag: 'wx', mode: 0o600 })
      markerOwned = true

      const response = await this.#fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CLIENT_ID,
          refresh_token: current.refresh_token,
        }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response?.ok) {
        await response?.body?.cancel?.()
        fail('refresh_rejected', response?.status)
      }

      // Bounded read; a body that crosses the cap is cancelled, never buffered.
      const chunks = []
      let size = 0
      let tooLarge = false
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > MAX_RESPONSE) {
          tooLarge = true
          break
        }
        chunks.push(chunk)
      }
      if (tooLarge) {
        try { await response.body.cancel() } catch { /* the stream is already released */ }
        fail('refresh_response_too_large')
      }
      let out
      try {
        out = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        fail('refresh_response_invalid')
      }
      if (out === null || typeof out !== 'object' || Array.isArray(out)) fail('refresh_response_invalid')
      if (!isToken(out.access_token)) fail('refresh_response_invalid')
      // A response that carries no rotated token keeps the current one. The real
      // issuer does return a rotated refresh token; this is a fallback, not an
      // observation about the issuer.
      const refreshToken = out.refresh_token === undefined ? current.refresh_token : out.refresh_token
      if (!isToken(refreshToken)) fail('refresh_response_invalid')
      const lifetime = Number(out.expires_in)
      // Sixty seconds or less cannot be used before it expires.
      if (!Number.isSafeInteger(lifetime) || lifetime <= 60 || lifetime > MAX_LIFETIME) fail('refresh_expiry_invalid')
      const expiresAt = Math.floor(this.#now() / 1000) + lifetime
      if (!isExpiry(expiresAt)) fail('refresh_expiry_invalid')

      // Unknown fields survive: this store owns four keys, not the schema.
      const next = { ...current, access_token: out.access_token, refresh_token: refreshToken, expires_at: expiresAt }
      this.#save(next, current)
      unlinkSync(paths.pending)
      markerOwned = false
      return next
    } catch (error) {
      // `markerOwned` deliberately stays true: the outcome is unclear, so the
      // marker blocks a later replay of a possibly-rotated refresh token.
      const known = new Set(['refresh_unconfirmed', 'refresh_locked', 'session_absent', 'session_unreadable',
        'session_too_large', 'session_malformed', 'access_token_missing', 'refresh_token_missing',
        'expiry_invalid', 'refresh_rejected', 'refresh_response_too_large', 'refresh_response_invalid',
        'refresh_expiry_invalid', 'session_changed'])
      if (known.has(error?.code)) throw error
      fail('refresh_transport_or_storage_failure')
    } finally {
      if (lock !== null) {
        try { closeSync(lock); unlinkSync(paths.lock) } catch { /* best effort on our own lock */ }
      }
    }
  }

  /**
   * Write a complete session atomically.
   *
   * The on-disk file is compared **semantically**: it is parsed and re-serialised
   * with the same `JSON.stringify` used for `previous`. Comparing a raw-file
   * digest against `JSON.stringify(previous)` would report `session_changed` for
   * any formatting difference, and the native writer produces pretty-printed JSON.
   *
   * @param {object} next the full object to write
   * @param {object | null} previous when supplied, the file on disk must still
   *   describe the same object or the write is refused; `null` means an explicit
   *   replace from `saveLogin`, which is allowed to overwrite any previous session
   */
  #save(next, previous) {
    const paths = this.paths()
    const temp = join(this.#dataDir, `auth-session-${randomBytes(6).toString('hex')}.tmp`)
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
    if (previous !== null) {
      let onDisk
      try {
        onDisk = statSync(paths.auth).size
      } catch {
        fail('session_changed')
      }
      if (!Number.isSafeInteger(onDisk) || onDisk > MAX_ARTIFACT) fail('session_changed')
      let raw
      try {
        raw = readFileSync(paths.auth, 'utf8')
      } catch {
        fail('session_changed')
      }
      if (Buffer.byteLength(raw) > MAX_ARTIFACT) fail('session_changed')
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        fail('session_changed')
      }
      if (JSON.stringify(parsed) !== JSON.stringify(previous)) {
        // Keep the temp artifact for recovery; never overwrite a foreign change.
        fail('session_changed')
      }
    }
    renameSync(temp, paths.auth)
  }

  /**
   * Replace the session with a freshly completed OAuth login.
   *
   * Shares the same exclusive lock, so it cannot interleave with a renewal. A
   * pending marker is cleared here — and only here — because a new authorization
   * code is positive proof of a new session, unlike a renewal whose outcome was
   * unclear. The previous refresh token is not retained as a fallback.
   *
   * @param {object} session a complete session object for `auth.json`
   */
  async saveLogin(session) {
    if (session === null || typeof session !== 'object' || Array.isArray(session)) fail('bad_session')
    if (!isToken(session.access_token)) fail('access_token_missing')
    if (!isToken(session.refresh_token)) fail('refresh_token_missing')
    if (!isExpiry(session.expires_at)) fail('expiry_invalid')

    const paths = this.paths()
    // The first login may arrive before the data directory exists; creating it
    // belongs here, in an explicit action, never in the inert constructor.
    try {
      mkdirSync(this.#dataDir, { recursive: true })
    } catch {
      fail('login_storage_failure')
    }
    let lock = null
    try {
      lock = openSync(paths.lock, 'wx', 0o600)
    } catch {
      fail('refresh_locked')
    }
    try {
      this.#save({ ...session }, null)
      if (existsSync(paths.pending)) unlinkSync(paths.pending)
      return { saved: true }
    } catch (error) {
      const known = new Set(['session_changed', 'access_token_missing', 'refresh_token_missing', 'expiry_invalid'])
      if (known.has(error?.code)) throw error
      fail('login_storage_failure')
    } finally {
      if (lock !== null) {
        try { closeSync(lock); unlinkSync(paths.lock) } catch { /* best effort on our own lock */ }
      }
    }
  }

  /**
   * Delete the stored session, returning this machine to "not signed in".
   *
   * This is the sign-out half of switching accounts: nothing here talks to the
   * issuer, so the previous account's tokens stay valid upstream until they
   * expire. Deleting locally is all this plugin can promise, and it must not
   * claim more.
   *
   * The `pending` marker is removed too. It exists to stop a replay of a refresh
   * token whose rotation outcome was unclear; once the session itself is gone
   * there is nothing left to replay, and leaving it behind would make the very
   * next sign-in refuse with `refresh_unconfirmed`.
   *
   * @returns {{ cleared: boolean }} `cleared: false` when nothing was stored
   */
  clearLogin() {
    const paths = this.paths()
    // The lock is taken for the same reason a renewal takes it: a delete that
    // raced a rotation could leave the rotated pair on disk. A held lock is
    // reported, never stolen — the caller can simply try again.
    let lock = null
    try {
      lock = openSync(paths.lock, 'wx', 0o600)
    } catch {
      // The data directory may not exist at all, which is already "signed out".
      if (!existsSync(this.#dataDir)) return { cleared: false }
      fail('refresh_locked')
    }
    try {
      let existed = false
      try {
        unlinkSync(paths.auth)
        existed = true
      } catch (error) {
        if (error?.code !== 'ENOENT') fail('logout_failed')
      }
      // Only ever these two files: `paths()` is the complete set this store owns.
      try { unlinkSync(paths.pending) } catch { /* already absent */ }
      return { cleared: existed }
    } finally {
      if (lock !== null) {
        try { closeSync(lock); unlinkSync(paths.lock) } catch { /* best effort on our own lock */ }
      }
    }
  }
}
