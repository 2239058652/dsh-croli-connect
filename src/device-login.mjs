/**
 * EXPERIMENTAL — first-party sign-in through the issuer's device-code grant.
 *
 * The OAuth endpoints and the client id below were confirmed in this session:
 * the OIDC discovery document (fetched, not assumed) advertises
 * `urn:ietf:params:oauth:grant-type:device_code`, and the same client id was used
 * successfully for a real token refresh. There is no localhost callback here, so
 * nothing has to listen on a socket and no browser redirect is required.
 *
 * Shape: `startLogin()` asks for one device code and returns the user-facing
 * verification URL plus the code, ONCE. `authStatus()` is the only thing that
 * polls, and only when the caller asks after the advertised interval — there is
 * no timer and no internal loop.
 *
 * Secrets (`device_code`, tokens) live in closure state only. `authStatus` never
 * returns a code, a URL, a user code, or a token: only four fixed fields.
 *
 * @module dsh-croli-connect/device-login
 */

import { Buffer } from 'node:buffer'

const ISSUER = 'https://clerk.croli.net'
const DEVICE_URL = `${ISSUER}/oauth/device_authorization`
const TOKEN_URL = `${ISSUER}/oauth/token`
const USERINFO_URL = `${ISSUER}/oauth/userinfo`

/** The client id verified by a real refresh in this session. */
const CLIENT_ID = 'znV4SkcUsY1AektQ'
const SCOPE = 'openid profile email offline_access'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

const MAX_BODY = 65_536
const TIMEOUT_MS = 20_000
const DEFAULT_INTERVAL_S = 5
const SLOW_DOWN_STEP_S = 5
const MIN_LIFETIME_S = 60
const MAX_LIFETIME_S = 31_536_000
const MAX_EXPIRES_IN = 1800

/** A simple ASCII locale tag, validated before any I/O. */
const LOCALE_PATTERN = /^[A-Za-z0-9_-]{1,16}$/u
/** A user code is short and printable; it is shown, never treated as secret. */
const USER_CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/u

function fail(code) {
  throw Object.assign(new Error(`device login: ${code}`), { code })
}

/** A token is a non-empty single-line string. */
function isToken(value) {
  return typeof value === 'string' && value !== '' && !/[\r\n]/u.test(value)
}

/**
 * A user-facing URL must be the issuer's, over https, with no credentials, no
 * explicit port, and no fragment. A query is allowed: the "complete" form carries
 * the user code in it.
 *
 * Strict to `clerk.croli.net` for now. The issuer may host the completion page on
 * the bare apex domain instead; that is unverified, so a mismatch is a refusal
 * rather than a guess.
 */
function trustedUiUrl(value) {
  if (typeof value !== 'string' || value === '') return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== 'clerk.croli.net') return null
  if (url.port !== '' || url.username !== '' || url.password !== '') return null
  if (url.hash !== '') return null
  return value
}

/** The OAuth `error` member of a failure answer, as a bare token. */
function errorCodeOf(text) {
  try {
    const parsed = JSON.parse(text)
    return typeof parsed?.error === 'string' ? parsed.error : null
  } catch {
    return null
  }
}

export class DeviceLogin {
  #store
  #fetch
  #now
  #pending = null
  #generation = 0
  #disposed = false
  #inFlight = null
  #aborters = new Set()

  /**
   * @param {{ store: { getSession: Function, saveLogin: Function, read: Function },
   *   fetch?: Function, now?: () => number }} options
   */
  constructor(options = {}) {
    const store = options.store
    if (store === null || typeof store !== 'object'
      || typeof store.getSession !== 'function' || typeof store.saveLogin !== 'function') {
      fail('bad_options')
    }
    const transport = options.fetch ?? globalThis.fetch
    if (typeof transport !== 'function') fail('bad_options')
    const clock = options.now ?? Date.now
    if (typeof clock !== 'function') fail('bad_options')
    // No I/O: no stat, no read, no socket, no timer.
    this.#store = store
    this.#fetch = transport
    this.#now = clock
  }

  /** One request, bounded in time and body size, abortable by `cancelLogin`. */
  async #call(url, init) {
    const controller = new AbortController()
    this.#aborters.add(controller)
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const response = await this.#fetch(url, { ...init, redirect: 'error', signal: controller.signal })
      const status = typeof response?.status === 'number' ? response.status : 0
      let text = ''
      const stream = response?.body
      if (stream !== null && stream !== undefined) {
        const chunks = []
        let size = 0
        for await (const chunk of stream) {
          size += chunk.byteLength
          // Enforced while reading, so an endless body is never buffered.
          if (size > MAX_BODY) {
            try { await stream.cancel() } catch { /* already released */ }
            fail('response_too_large')
          }
          chunks.push(chunk)
        }
        text = Buffer.concat(chunks).toString('utf8')
      }
      return { status, text }
    } catch (error) {
      // Only this module's own oversized-body refusal passes through. An error
      // raised by the transport (or by a native fetch) may carry a message, a
      // URL, or its own code, so nothing from it is rethrown.
      if (error?.code === 'response_too_large') throw error
      fail('transport_error')
    } finally {
      clearTimeout(timer)
      this.#aborters.delete(controller)
    }
  }

  /** The four-field status object; nothing else ever reaches a caller. */
  #status({ configured = false, pending = false, authenticated = false, error = null }) {
    return { configured, pending, authenticated, error }
  }

  /**
   * Ask for one device code and hand back the verification URL exactly once.
   * The URL and the device code are not cached for a second read.
   *
   * @param {{ locale?: string }} [options] a UI hint, validated and not forwarded
   * @returns {Promise<{ authorizationUrl: string, userCode: string, expiresInSeconds: number }>}
   */
  async startLogin(options = {}) {
    if (this.#disposed) fail('disposed')
    const locale = options.locale
    if (locale !== undefined && (typeof locale !== 'string' || !LOCALE_PATTERN.test(locale))) {
      fail('bad_locale')
    }
    if (this.#pending !== null) fail('login_pending')

    const generation = this.#generation
    const { status, text } = await this.#call(DEVICE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope: SCOPE }).toString(),
    })
    if (status < 200 || status >= 300) {
      const reason = errorCodeOf(text)
      const code = reason === 'invalid_scope' ? 'device_scope_rejected'
        : ['unauthorized_client', 'unsupported_grant_type', 'invalid_client'].includes(reason)
          ? 'device_client_rejected' : 'device_start_rejected'
      throw Object.assign(new Error(code), { code, status })
    }
    if (this.#disposed || generation !== this.#generation) fail('superseded')

    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      fail('device_response_invalid')
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('device_response_invalid')

    // The device code is the secret half of this exchange; it stays here.
    if (typeof raw.device_code !== 'string' || raw.device_code === ''
      || raw.device_code.length > 4096 || /[\r\n]/u.test(raw.device_code)) {
      fail('device_response_invalid')
    }
    if (typeof raw.user_code !== 'string' || !USER_CODE_PATTERN.test(raw.user_code)) {
      fail('device_response_invalid')
    }
    const expiresIn = Number(raw.expires_in)
    if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > MAX_EXPIRES_IN) {
      fail('device_response_invalid')
    }
    let interval = DEFAULT_INTERVAL_S
    if (raw.interval !== undefined) {
      const parsed = Number(raw.interval)
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 60) fail('device_response_invalid')
      interval = parsed
    }
    // `complete` already carries the user code; it is the more useful link.
    const complete = trustedUiUrl(raw.verification_uri_complete)
    const plain = trustedUiUrl(raw.verification_uri)
    const authorizationUrl = complete ?? plain
    if (authorizationUrl === null) fail('device_response_invalid')

    const now = this.#now()
    this.#pending = {
      generation,
      deviceCode: raw.device_code,
      intervalMs: interval * 1000,
      nextPollMs: now + interval * 1000,
      expiresAtMs: now + expiresIn * 1000,
    }
    // Built fresh: never stored, so it cannot be read twice from this object.
    return { authorizationUrl, userCode: raw.user_code, expiresInSeconds: expiresIn }
  }

  /**
   * Report sign-in state, polling the token endpoint at most when the caller asks
   * and the interval has elapsed. Never returns a code, URL, user code, or token.
   *
   * @returns {Promise<{ configured: boolean, pending: boolean, authenticated: boolean, error: string | null }>}
   */
  async authStatus() {
    if (this.#disposed) fail('disposed')
    if (this.#inFlight !== null) return this.#inFlight
    const run = this.#check()
    this.#inFlight = run
    try {
      return await run
    } finally {
      if (this.#inFlight === run) this.#inFlight = null
    }
  }

  async #check() {
    const pending = this.#pending
    if (pending === null) return this.#fromSession()
    if (this.#now() >= pending.expiresAtMs) {
      this.#pending = null
      return this.#status({ pending: false, error: 'expired_token' })
    }
    if (this.#now() < pending.nextPollMs) {
      return this.#status({ pending: true, error: null })
    }
    return this.#poll(pending)
  }

  /** One token poll for a device code. */
  async #poll(pending) {
    // Advanced before the request: a second caller arriving during this poll must
    // not spend another poll on the same code.
    pending.nextPollMs = this.#now() + pending.intervalMs
    const body = new URLSearchParams({
      grant_type: DEVICE_GRANT,
      client_id: CLIENT_ID,
      device_code: pending.deviceCode,
    }).toString()

    let outcome
    try {
      outcome = await this.#call(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
      })
    } catch {
      // A transport failure says nothing about the grant, so the code is kept.
      // But a call cancelled while it was in flight belongs to a dead generation:
      // reporting it as pending would describe a login the caller abandoned.
      if (this.#disposed || pending.generation !== this.#generation) {
        return this.#status({ pending: false, error: null })
      }
      return this.#status({ pending: true, error: 'transport_error' })
    }

    if (outcome.status >= 200 && outcome.status < 300) return this.#complete(pending, outcome.text)

    const code = errorCodeOf(outcome.text)
    if (code === 'authorization_pending') return this.#status({ pending: true, error: null })
    if (code === 'slow_down') {
      pending.intervalMs += SLOW_DOWN_STEP_S * 1000
      pending.nextPollMs = this.#now() + pending.intervalMs
      return this.#status({ pending: true, error: null })
    }
    this.#pending = null
    if (code === 'access_denied') return this.#status({ pending: false, error: 'access_denied' })
    if (code === 'expired_token') return this.#status({ pending: false, error: 'expired_token' })
    return this.#status({ pending: false, error: 'device_flow_failed' })
  }

  /** Persist a completed grant, unless the caller cancelled while it was in flight. */
  async #complete(pending, text) {
    // The device code is spent the moment the issuer answered it with a 2xx, so
    // it is dropped before the payload is judged: a malformed success must not
    // leave a code that would be polled again.
    const spend = () => {
      if (this.#pending !== null && this.#pending.generation === pending.generation) this.#pending = null
    }
    let out
    try {
      out = JSON.parse(text)
    } catch {
      spend()
      fail('token_response_invalid')
    }
    if (out === null || typeof out !== 'object' || Array.isArray(out)
      || !isToken(out.access_token) || !isToken(out.refresh_token)) {
      spend()
      fail('token_response_invalid')
    }
    const lifetime = Number(out.expires_in)
    if (!Number.isSafeInteger(lifetime) || lifetime <= MIN_LIFETIME_S || lifetime > MAX_LIFETIME_S) {
      spend()
      fail('token_expiry_invalid')
    }

    // A late answer after cancel/dispose must never write a session.
    if (this.#disposed || pending.generation !== this.#generation) {
      this.#pending = null
      fail('superseded')
    }

    let base = {}
    try {
      base = this.#store.read()
    } catch {
      // No earlier session: this login is the whole file.
    }
    const session = {
      ...base,
      access_token: out.access_token,
      refresh_token: out.refresh_token,
      expires_at: Math.floor(this.#now() / 1000) + lifetime,
    }
    try {
      await this.#store.saveLogin(session)
    } finally {
      // The code is spent either way, so it must not be polled again.
      this.#pending = null
    }
    return this.#status({ configured: true, pending: false, authenticated: true, error: null })
  }

  /** No device code pending: report the stored session's state. */
  async #fromSession() {
    let session
    try {
      session = await this.#store.getSession()
    } catch (error) {
      const code = error?.code
      if (code === 'session_absent') return this.#status({ pending: false, error: null })
      if (code === 'refresh_rejected' || code === 'access_token_missing' || code === 'expiry_invalid') {
        return this.#status({ configured: true, pending: false, error: 'auth_rejected' })
      }
      // A transport or storage problem is not evidence that the credential expired.
      return this.#status({ configured: true, pending: false, error: 'session_check_failed' })
    }

    let outcome
    try {
      outcome = await this.#call(USERINFO_URL, {
        method: 'GET',
        headers: { authorization: `Bearer ${session.access_token}`, accept: 'application/json' },
      })
    } catch {
      return this.#status({ configured: true, pending: false, error: 'session_check_failed' })
    }
    if (outcome.status === 401 || outcome.status === 403) {
      return this.#status({ configured: true, pending: false, error: 'auth_rejected' })
    }
    if (outcome.status < 200 || outcome.status >= 300) {
      return this.#status({ configured: true, pending: false, error: 'userinfo_failed' })
    }

    let user
    try {
      user = JSON.parse(outcome.text)
    } catch {
      user = null
    }
    // A 200 that is not a populated object does not prove an account.
    if (user === null || typeof user !== 'object' || Array.isArray(user) || Object.keys(user).length === 0) {
      return this.#status({ configured: true, pending: false, error: 'userinfo_invalid' })
    }
    // The account's own fields are deliberately not copied out.
    return this.#status({ configured: true, pending: false, authenticated: true, error: null })
  }

  /**
   * Abandon a pending code and abort every request in progress. The object stays
   * usable: a later `startLogin()` begins a new generation.
   */
  cancelLogin() {
    if (this.#disposed) fail('disposed')
    this.#generation += 1
    this.#pending = null
    for (const controller of this.#aborters) controller.abort()
    this.#aborters.clear()
    return { cancelled: true }
  }

  /** Refuse every later call, and abort what is running. */
  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.#generation += 1
    this.#pending = null
    for (const controller of this.#aborters) controller.abort()
    this.#aborters.clear()
  }
}
