/**
 * Browser PKCE login, wired into the Host. Real browser authorization and
 * private-session persistence were verified on 2026-11-29.
 *
 * Browser authorization-code + PKCE login for the Clerk issuer the Croli client
 * uses. The parameters mirror the observed native flow:
 *
 *   redirect_uri   http://127.0.0.1:<port>/callback
 *   scope          profile email offline_access     (no `openid`)
 *   response_mode  query                            (explicit)
 *   code_challenge S256 over a 32-byte random verifier
 *
 * The listener binds 127.0.0.1 on an ephemeral port. Whether the provider accepts
 * a port it did not see registered is **unknown**; that can only be settled by a
 * real sign-in, which this module never performs on its own.
 *
 * Fail-closed rules:
 *   - a callback with the wrong `state` is answered 400 and consumes nothing;
 *   - a valid callback consumes the pending state immediately, so a second one
 *     can never exchange the same code twice;
 *   - `cancel()` and `dispose()` bump a generation, so a token response that
 *     arrives afterwards is dropped instead of saved.
 *
 * Nothing here logs, and no status field carries the verifier, the state, the
 * code, or the port.
 *
 * @module dsh-croli-connect/browser-login
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const AUTHORIZE_URL = 'https://clerk.croli.net/oauth/authorize'
const TOKEN_URL = 'https://clerk.croli.net/oauth/token'
const CLIENT_ID = 'znV4SkcUsY1AektQ'
const SCOPE = 'profile email offline_access'

const CALLBACK_PATH = '/callback'
const PENDING_TTL_MS = 10 * 60_000
const EXCHANGE_TIMEOUT_MS = 20_000
const MAX_CODE = 4096
const MAX_RESPONSE = 65_536
const MAX_LIFETIME = 31_536_000

const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/u

function fail(code, status) {
  throw Object.assign(new Error(`browser login: ${code}`), { code, ...(status === undefined ? {} : { status }) })
}

const b64url = buffer => buffer.toString('base64url')

/** A fixed-time comparison that never throws on a length mismatch. */
function stateMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

export class BrowserLogin {
  #store
  #fetch
  #now
  #delegate
  #server = null
  #port = null
  #pending = null
  #timer = null
  #active = new Set()
  #generation = 0
  #disposed = false
  #cached = null

  /**
   * @param {{ store: object, fetch?: Function, now?: () => number, delegate?: object }} options
   */
  constructor(options) {
    if (options?.store === null || typeof options?.store !== 'object'
      || typeof options.store.saveLogin !== 'function') fail('bad_options')
    const transport = options.fetch ?? globalThis.fetch
    if (typeof transport !== 'function') fail('bad_options')
    const now = options.now ?? Date.now
    if (typeof now !== 'function') fail('bad_options')
    // No listener, no timer, no read: construction is inert.
    this.#store = options.store
    this.#fetch = transport
    this.#now = now
    this.#delegate = options.delegate ?? null
  }

  /** Bind one loopback listener and return the URL for the user's own browser. */
  async startLogin(options = {}) {
    if (this.#disposed) fail('disposed')
    // A pending flow, or an exchange still in flight, owns `#server`; starting a
    // new one here would overwrite the listener the callback is using.
    if (this.#pending !== null || this.#active.size > 0) fail('login_in_progress')
    const locale = options.locale
    if (locale !== undefined && (typeof locale !== 'string' || !LOCALE_PATTERN.test(locale))) {
      fail('bad_locale')
    }

    // Captured before the bind: a dispose/cancel that lands while `listen` is
    // still pending must close the local server, not `this.#server`.
    const generation = this.#generation
    const state = b64url(randomBytes(32))
    const verifier = b64url(randomBytes(32))
    const challenge = b64url(createHash('sha256').update(verifier, 'utf8').digest())

    const server = createServer((req, res) => {
      // Every callback path is wrapped: nothing may escape as an unhandled
      // rejection, and the reply is always written before the socket closes.
      void this.#onRequest(req, res).catch(() => {
        if (!res.headersSent) this.#reply(res, 500)
        else if (!res.writableEnded) res.end()
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })

    // The field is still null here, so an abandoned bind closes its own server.
    if (this.#disposed || generation !== this.#generation) {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      fail('superseded')
    }
    this.#server = server
    this.#port = server.address().port

    const redirectUri = `http://127.0.0.1:${this.#port}${CALLBACK_PATH}`
    this.#pending = {
      state, verifier, redirectUri, expiresAt: this.#now() + PENDING_TTL_MS,
      generation: this.#generation,
    }
    this.#cached = null
    // The timer only guards against a forgotten flow; it never runs beyond that.
    this.#timer = setTimeout(() => { void this.#abandon({ label: 'login_expired' }) }, PENDING_TTL_MS)
    this.#timer.unref?.()

    const url = new URL(AUTHORIZE_URL)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', CLIENT_ID)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('scope', SCOPE)
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('response_mode', 'query')
    if (locale !== undefined) url.searchParams.set('locale', locale)
    return { authorizationUrl: url.toString() }
  }

  /** Fixed security headers: no referrer, no caching, no framing. */
  #reply(res, status, body = '') {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'",
      connection: 'close',
    })
    res.end(body)
  }

  /** Whether the request is really a loopback GET for this listener's callback. */
  #isCallback(req) {
    if (req.method !== 'GET') return false
    if (req.url === undefined || !req.url.startsWith(`${CALLBACK_PATH}?`)) return false
    const remote = req.socket?.remoteAddress
    if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) return false
    const host = req.headers.host
    return host === `127.0.0.1:${this.#port}`
  }

  async #onRequest(req, res) {
    if (!this.#isCallback(req)) {
      this.#reply(res, 404)
      return
    }
    const pending = this.#pending
    // No pending flow: never dereference a stale state, never exchange anything.
    if (pending === null) {
      this.#reply(res, 400)
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    // Exactly one `state`: a duplicated parameter is refused, never resolved by
    // whichever value the parser happened to keep.
    const states = url.searchParams.getAll('state')
    if (states.length !== 1) {
      this.#reply(res, 400)
      return
    }
    if (!stateMatches(states[0], pending.state)) {
      // A wrong state consumes nothing: the real browser may still arrive.
      this.#reply(res, 400)
      return
    }
    const codes = url.searchParams.getAll('code')
    const errors = url.searchParams.getAll('error')
    if (codes.length + errors.length !== 1) {
      this.#reply(res, 400)
      return
    }
    // An expired flow is refused before the code is exchanged, on the same clock
    // the flow was opened with.
    if (this.#now() >= pending.expiresAt) {
      this.#pending = null
      if (this.#timer !== null) clearTimeout(this.#timer)
      this.#timer = null
      this.#cached = 'login_expired'
      this.#reply(res, 400)
      await this.#closeServer()
      return
    }

    // Valid state: consume immediately, so no second callback can exchange it.
    this.#pending = null
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null

    if (errors.length === 1) {
      this.#cached = 'login_denied'
      this.#reply(res, 200, 'Sign-in was not completed. You can close this window.')
      await this.#closeServer()
      return
    }
    const code = codes[0]
    if (typeof code !== 'string' || code === '' || code.length > MAX_CODE || /[\r\n]/u.test(code)) {
      this.#reply(res, 400)
      await this.#closeServer()
      return
    }

    const generation = this.#generation
    const controller = new AbortController()
    this.#active.add(controller)
    const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS)
    let exchanged
    try {
      exchanged = await this.#exchange(code, pending.redirectUri, pending.verifier, controller.signal)
    } catch (error) {
      if (generation === this.#generation) this.#cached = 'oauth_exchange_failed'
      this.#reply(res, 502)
      await this.#closeServer()
      return
    } finally {
      clearTimeout(timer)
      this.#active.delete(controller)
    }

    // A cancel/dispose during the exchange must not persist the result.
    if (this.#disposed || generation !== this.#generation) {
      this.#reply(res, 409)
      await this.#closeServer()
      return
    }
    try {
      await this.#store.saveLogin(exchanged)
    } catch {
      this.#cached = 'oauth_exchange_failed'
      this.#reply(res, 502)
      await this.#closeServer()
      return
    }
    this.#cached = null
    this.#reply(res, 200, 'Signed in. You can close this window.')
    await this.#closeServer()
  }

  /** One authorization_code exchange. Returns only a complete session object. */
  async #exchange(code, redirectUri, verifier, signal) {
    const response = await this.#fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
      redirect: 'error',
      signal,
    })
    if (!response?.ok) {
      await response?.body?.cancel?.()
      fail('oauth_exchange_failed', response?.status)
    }
    const chunks = []
    let size = 0
    let tooLarge = false
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > MAX_RESPONSE) { tooLarge = true; break }
      chunks.push(chunk)
    }
    if (tooLarge) {
      try { await response.body.cancel() } catch { /* already released */ }
      fail('oauth_exchange_failed')
    }
    let out
    try {
      out = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      fail('oauth_exchange_failed')
    }
    if (out === null || typeof out !== 'object' || Array.isArray(out)) fail('oauth_exchange_failed')
    for (const field of ['access_token', 'refresh_token']) {
      const value = out[field]
      if (typeof value !== 'string' || value === '' || /[\r\n]/u.test(value)) fail('oauth_exchange_failed')
    }
    const lifetime = Number(out.expires_in)
    if (!Number.isSafeInteger(lifetime) || lifetime <= 60 || lifetime > MAX_LIFETIME) {
      fail('oauth_exchange_failed')
    }
    return {
      access_token: out.access_token,
      refresh_token: out.refresh_token,
      expires_at: Math.floor(this.#now() / 1000) + lifetime,
    }
  }

  /** Stop accepting immediately; the reply already went out on its own socket. */
  async #closeServer() {
    const server = this.#server
    this.#server = null
    this.#port = null
    if (server === null) return
    await new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  /**
   * Drop an unfinished flow without touching the store.
   *
   * `clearCached` is set by `cancel()`: a cancelled flow must not keep reporting
   * the previous terminal error, or the next attempt would immediately look
   * failed. The expiry path keeps its label because that outcome is the point.
   */
  async #abandon({ label, clearCached = false } = {}) {
    this.#pending = null
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    if (clearCached) this.#cached = null
    else if (label !== undefined) this.#cached = label
    for (const controller of this.#active) controller.abort()
    this.#active.clear()
    await this.#closeServer()
  }

  /** Invalidate the flow in progress. The object stays usable. */
  async cancel() {
    this.#generation += 1
    // The delegate may be holding a userinfo request for this session.
    if (this.#delegate !== null && typeof this.#delegate.cancelLogin === 'function') {
      try { await this.#delegate.cancelLogin() } catch { /* the delegate owns its own state */ }
    }
    await this.#abandon({ clearCached: true })
  }

  /**
   * Sign-in state. While a flow is pending — including an exchange still in
   * flight — this reports only that, so a half-finished sign-in is never
   * presented as the previous account.
   */
  async authStatus() {
    if (this.#disposed) fail('disposed')
    // The cached label covers terminal outcomes this class observed itself.
    if (this.#cached !== null) {
      return { configured: true, pending: false, authenticated: false, error: this.#cached }
    }
    if (this.#pending !== null || this.#active.size > 0) {
      return { configured: true, pending: true, authenticated: false, error: null }
    }
    if (this.#delegate !== null && typeof this.#delegate.authStatus === 'function') {
      return this.#delegate.authStatus()
    }
    return { configured: false, pending: false, authenticated: false, error: null }
  }

  /** Refuse every later call and tear the listener down. */
  async dispose() {
    this.#disposed = true
    this.#generation += 1
    await this.#abandon()
    if (this.#delegate !== null && typeof this.#delegate.dispose === 'function') {
      try { await this.#delegate.dispose() } catch { /* the delegate owns its own teardown */ }
    }
  }
}
