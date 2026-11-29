/**
 * Minimal native control-RPC client for the Croli sidecar.
 *
 * Scope — this is a transport plus a strict sanitiser, nothing more:
 *
 *   - it talks only to the loopback control origin of a runtime the caller
 *     already owns (`CroliNativeRuntime.runtime()` handed in through a
 *     closure); it never discovers, probes, or adopts an existing Croli
 *     listener;
 *   - it sends only the commands listed in {@link CONTROL_COMMANDS};
 *   - it never opens a browser, fetches models, registers a device, starts ACP,
 *     reads credits, persists an account, or writes DSH configuration.
 *
 * Two credentials exist in this system and they are not interchangeable:
 *
 *   - `runtime().accessToken` authenticates control RPC to this sidecar and is
 *     the only bearer this module sends;
 *   - `pool.apiKey` from the free-services pool authorises *model* requests.
 *     It is never placed in a control header and never appears in a public
 *     status object. Anything this module returns under `freeServices()` is
 *     private to the integration layer and must not be logged.
 *
 * Verified command contract (from the desktop shell's own control calls):
 * `POST /api/health`, `POST /api/desktop_auth_status`,
 * `POST /api/desktop_auth_start` (`{locale}`),
 * `POST /api/desktop_auth_cancel`, `POST /api/desktop_auth_logout`,
 * `POST /api/onboarding_get_free_services`. The desktop readiness check sends
 * `/api/health` with the bearer only, so this client mirrors that exactly and
 * adds the browser bridge header to the remaining commands only.
 *
 * Verified payload contract, and the limits of what is verified here:
 *
 *   - `desktop_auth_status` is read through `configured` and `pending`
 *     booleans, the `account` object, and `error`. The public state is a label
 *     derived locally from those; no server-side `state`/`status` string is
 *     read, so alias-shaped payloads stay `unknown`;
 *   - `onboarding_get_free_services` answers a direct array. The `{resources}`
 *     wrapper belongs to the web branch and is rejected rather than accepted;
 *   - `desktop_auth_start` answers `{authorizationUrl}`, which is validated and
 *     handed to the caller's own click flow.
 *
 * Importing or constructing this client performs no I/O: no request is issued
 * until one of the explicit methods is called.
 *
 * @module dsh-croli-connect/croli-client
 */

/**
 * The complete command set. A caller cannot address an arbitrary path.
 * @satisfies {Record<string, string>}
 */
export const CONTROL_COMMANDS = Object.freeze({
  health: '/api/health',
  authStatus: '/api/desktop_auth_status',
  authStart: '/api/desktop_auth_start',
  authCancel: '/api/desktop_auth_cancel',
  logout: '/api/desktop_auth_logout',
  freeServices: '/api/onboarding_get_free_services',
})

/**
 * Locally derived sign-in labels. These are **not** server field names: the
 * native payload has no `state`/`status` string this client reads. Each label
 * is computed from the confirmed fields `configured`, `pending`, `account`,
 * and `error`; `unknown` means none of them indicated anything.
 */
export const AUTH_STATES = Object.freeze(['configured', 'pending', 'authenticated', 'unknown'])

const KNOWN_COMMAND_PATHS = Object.freeze(Object.values(CONTROL_COMMANDS))

/** Upper bound on a control response body; anything larger is a protocol fault. */
const MAX_BODY_BYTES = 1_048_576

const DEFAULT_TIMEOUT_MS = 15_000

/** Locale tags are the only user-supplied value that reaches a request body. */
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/u

/** An error token must be boring before it may leave this module. */
const SAFE_TOKEN_PATTERN = /^[a-z0-9_-]{1,32}$/u

export class CroliControlError extends Error {
  /**
   * @param {string} code stable machine code
   * @param {{ status?: number | null }} [detail] HTTP status when one exists
   */
  constructor(code, detail = {}) {
    // The message is derived from the code and status alone: no URL, no body,
    // no token, no upstream `cause`. Callers may log it verbatim.
    const status = detail.status ?? null
    super(status === null ? `croli control failed: ${code}` : `croli control failed: ${code} (http ${status})`)
    this.name = 'CroliControlError'
    this.code = code
    this.status = status
  }
}

/**
 * Accept **only** `http://127.0.0.1:<port>` with no credentials, query, hash,
 * or trailing path. Anything else is refused before a socket is opened, which
 * is what keeps this client from being pointed at a remote host.
 *
 * @param {unknown} serverUrl
 * @returns {string} `http://127.0.0.1:<port>`
 */
export function validateControlOrigin(serverUrl) {
  if (typeof serverUrl !== 'string' || serverUrl === '') {
    throw new CroliControlError('invalid_origin')
  }
  let parsed
  try {
    parsed = new URL(serverUrl)
  } catch {
    throw new CroliControlError('invalid_origin')
  }
  if (parsed.protocol !== 'http:') throw new CroliControlError('invalid_origin')
  if (parsed.hostname !== '127.0.0.1') throw new CroliControlError('invalid_origin')
  if (parsed.username !== '' || parsed.password !== '') throw new CroliControlError('invalid_origin')
  if (parsed.search !== '' || parsed.hash !== '') throw new CroliControlError('invalid_origin')
  if (parsed.pathname !== '' && parsed.pathname !== '/') throw new CroliControlError('invalid_origin')
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new CroliControlError('invalid_origin')
  return `http://127.0.0.1:${port}`
}

/** Keep only a boring status token, else `unknown`. Never echoes raw text. */
function safeToken(value) {
  if (typeof value !== 'string') return null
  const normalised = value.trim().toLowerCase()
  return SAFE_TOKEN_PATTERN.test(normalised) ? normalised : null
}

/**
 * Reduce a native auth payload to the labels the UI is allowed to see.
 *
 * Only the confirmed fields are read:
 *
 *   - `configured` (boolean) — a desktop credential is present;
 *   - `pending` (boolean) — an authorization is in flight;
 *   - `account` — its mere presence as a non-empty object is the evidence the
 *     frontend itself uses for a signed-in session. `account.sub` and every
 *     other member are read for *existence only* and never copied anywhere;
 *   - `error` — reduced to a boring token, or `null`.
 *
 * Everything is derived locally: the returned object is built field by field,
 * so `account`, `sub`, `email`, and any nested token cannot escape. An absent,
 * unknown, or malformed payload derives `unknown` — never `authenticated`.
 *
 * @param {unknown} payload
 * @returns {{ state: string, configured: boolean, pending: boolean, authenticated: boolean, error: string | null }}
 */
function normaliseAuthStatus(payload) {
  const record = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}

  // Evidence of a usable signed-in session: a non-empty account object.
  const account = record.account
  const hasAccount = account !== null
    && typeof account === 'object'
    && !Array.isArray(account)
    && Object.keys(account).length > 0

  const authenticated = hasAccount
  const pending = record.pending === true
  const configured = record.configured === true || authenticated || pending

  // `error` is a confirmed field; it is reduced to a boring token and nothing
  // else from it is retained.
  const errorToken = safeToken(record.error)
  const hasError = typeof record.error === 'string'
    ? record.error.trim() !== ''
    : record.error !== null && record.error !== undefined && record.error !== false
  const error = errorToken === 'ok' || errorToken === 'none'
    ? null
    : errorToken ?? (hasError ? 'auth_status_error' : null)

  let state = 'unknown'
  if (authenticated) state = 'authenticated'
  else if (pending) state = 'pending'
  else if (record.configured === true) state = 'configured'

  return { state, configured, pending, authenticated, error }
}

/**
 * A login URL is handed to the user's click flow, so it may only be a plain
 * http(s) URL with no inline credentials and no fragment.
 */
function validateAuthorizationUrl(value) {
  if (typeof value !== 'string' || value === '') throw new CroliControlError('untrusted_authorization_url')
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new CroliControlError('untrusted_authorization_url')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CroliControlError('untrusted_authorization_url')
  }
  if (parsed.username !== '' || parsed.password !== '') throw new CroliControlError('untrusted_authorization_url')
  if (parsed.hash !== '') throw new CroliControlError('untrusted_authorization_url')
  if (parsed.hostname === '') throw new CroliControlError('untrusted_authorization_url')
  return value
}

/**
 * Validate one free-service pool entry.
 *
 * `endpoint` is a *complete* model base URL and may already contain a path such
 * as `/r/<id>/v1`; this module never appends a version segment to it. A query,
 * fragment, or inline credentials make the entry unusable because the URL is
 * later composed with a model path.
 */
function validatePoolEntry(entry, index) {
  const fail = () => new CroliControlError('pool_invalid')
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw fail()

  if (typeof entry.endpoint !== 'string' || entry.endpoint === '') throw fail()
  let endpoint
  try {
    endpoint = new URL(entry.endpoint)
  } catch {
    throw fail()
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') throw fail()
  if (endpoint.username !== '' || endpoint.password !== '') throw fail()
  if (endpoint.search !== '' || endpoint.hash !== '') throw fail()
  if (endpoint.hostname === '') throw fail()

  if (typeof entry.apiKey !== 'string') throw fail()
  const status = typeof entry.status === 'string' ? safeToken(entry.status) : null
  if (status === null) throw fail()

  // An absent key is only meaningful for an entry the server already calls
  // unavailable; anything else would silently produce a broken model request.
  if (entry.apiKey === '' && status !== 'unavailable') throw fail()

  if (!Array.isArray(entry.models) || !entry.models.every((model) => typeof model === 'string' && model !== '')) {
    throw fail()
  }
  if (entry.id !== undefined && typeof entry.id !== 'string') throw fail()
  if (entry.name !== undefined && typeof entry.name !== 'string') throw fail()

  return {
    id: entry.id ?? `pool-${index}`,
    name: entry.name ?? '',
    endpoint: entry.endpoint,
    apiKey: entry.apiKey,
    models: [...entry.models],
    status,
  }
}

/**
 * Loopback control-RPC client bound to one runtime.
 *
 * Every call re-reads the runtime from the caller's closure and compares
 * `runtimeId` before and after the request, so a response that arrives after a
 * stop/restart is rejected instead of being attributed to the new process.
 */
export class CroliControlClient {
  #getRuntime
  #transport
  #timeoutMs

  /**
   * @param {{
   *   getRuntime: () => ({ runtimeId?: unknown, serverUrl?: unknown, accessToken?: unknown, browserBridgeToken?: unknown } | null),
   *   fetch?: (url: string, init: object) => Promise<{ status: number, text: () => Promise<string> }>,
   *   timeoutMs?: number,
   * }} options
   */
  constructor(options) {
    if (!options || typeof options !== 'object') {
      throw new CroliControlError('bad_options')
    }
    if (typeof options.getRuntime !== 'function') {
      throw new CroliControlError('bad_options')
    }
    if (options.fetch !== undefined && typeof options.fetch !== 'function') {
      throw new CroliControlError('bad_options')
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new CroliControlError('bad_options')

    this.#getRuntime = options.getRuntime
    this.#transport = options.fetch ?? globalThis.fetch
    if (typeof this.#transport !== 'function') throw new CroliControlError('bad_options')
    this.#timeoutMs = timeoutMs
  }

  /**
   * Read and validate the bound runtime. Never discovers a listener: a runtime
   * object is only ever the one the caller's closure returns.
   * @returns {{ runtimeId: string, origin: string, accessToken: string, browserBridgeToken: string | null }}
   */
  #snapshot() {
    let runtime
    try {
      runtime = this.#getRuntime()
    } catch {
      throw new CroliControlError('runtime_unavailable')
    }
    if (runtime === null || runtime === undefined) throw new CroliControlError('runtime_unavailable')
    if (typeof runtime !== 'object') throw new CroliControlError('invalid_runtime')

    const { runtimeId, serverUrl, accessToken, browserBridgeToken } = runtime
    if (typeof runtimeId !== 'string' && typeof runtimeId !== 'number') throw new CroliControlError('invalid_runtime')
    if (typeof accessToken !== 'string' || accessToken === '') throw new CroliControlError('invalid_runtime')

    const origin = validateControlOrigin(serverUrl)
    return {
      runtimeId: String(runtimeId),
      origin,
      accessToken,
      browserBridgeToken: typeof browserBridgeToken === 'string' && browserBridgeToken !== ''
        ? browserBridgeToken
        : null,
    }
  }

  /**
   * Issue one command. The path must be one of {@link CONTROL_COMMANDS}; the
   * payload is always a JSON object so a fixture can assert the exact body.
   */
  async #call(path, payload, { signal, withBrowserToken }) {
    if (!KNOWN_COMMAND_PATHS.includes(path)) throw new CroliControlError('invalid_command')

    const before = this.#snapshot()

    const headers = {
      authorization: `Bearer ${before.accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json',
    }
    if (withBrowserToken) {
      // Verified first-party contract: the desktop shell also presents the
      // browser bridge token on its control calls.
      if (before.browserBridgeToken === null) throw new CroliControlError('invalid_runtime')
      headers['x-croli-electron-browser-token'] = before.browserBridgeToken
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.#timeoutMs)
    timer.unref?.()

    const onCallerAbort = () => controller.abort()
    if (signal !== undefined) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw new CroliControlError('aborted')
      }
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    const classify = () => {
      if (timedOut) return new CroliControlError('timeout')
      if (signal?.aborted === true) return new CroliControlError('aborted')
      // Deliberately no `cause`: a transport error may embed the full URL.
      return new CroliControlError('transport_error')
    }

    try {
      let response
      try {
        response = await this.#transport(`${before.origin}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: 'error',
        })
      } catch {
        throw classify()
      }

      const status = typeof response?.status === 'number' ? response.status : 0

      let text = ''
      try {
        text = await response.text()
      } catch {
        throw classify()
      }
      if (typeof text !== 'string') throw new CroliControlError('bad_response')
      if (text.length > MAX_BODY_BYTES) throw new CroliControlError('bad_response', { status })

      if (status === 401 || status === 403) throw new CroliControlError('unauthorized', { status })
      if (status < 200 || status >= 300) throw new CroliControlError('http_error', { status })

      let parsed = {}
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text)
        } catch {
          throw new CroliControlError('bad_response', { status })
        }
      }

      // A response from a superseded generation must not be attributed to the
      // process that replaced it.
      const after = this.#snapshot()
      if (after.runtimeId !== before.runtimeId) throw new CroliControlError('runtime_changed')

      return { payload: parsed, status }
    } finally {
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onCallerAbort)
    }
  }

  /**
   * Loopback reachability only. This is process readiness, **not** gateway or
   * model readiness; no provider is contacted by this call.
   */
  async health({ signal } = {}) {
    // Mirrors the desktop readiness probe: bearer only, no browser header.
    const { status } = await this.#call(CONTROL_COMMANDS.health, {}, { signal, withBrowserToken: false })
    return { reachable: true, status }
  }

  /**
   * Normalised sign-in state. Never returns the account object, `sub`, `email`,
   * or any other payload field.
   */
  async authStatus({ signal } = {}) {
    const { payload } = await this.#call(CONTROL_COMMANDS.authStatus, {}, { signal, withBrowserToken: true })
    return normaliseAuthStatus(payload)
  }

  /**
   * Begin the desktop authorization flow and return the URL for the user's own
   * click flow. This client never opens a browser and never caches the URL.
   */
  async startLogin(options = {}) {
    const { locale, signal } = options
    const payload = {}
    if (locale !== undefined) {
      if (typeof locale !== 'string' || !LOCALE_PATTERN.test(locale)) {
        throw new CroliControlError('invalid_argument')
      }
      payload.locale = locale
    }
    const { payload: body } = await this.#call(CONTROL_COMMANDS.authStart, payload, {
      signal,
      withBrowserToken: true,
    })
    const authorizationUrl = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body.authorizationUrl
      : undefined
    return { authorizationUrl: validateAuthorizationUrl(authorizationUrl) }
  }

  /** Cancel an in-flight authorization. */
  async cancelLogin({ signal } = {}) {
    const { status } = await this.#call(CONTROL_COMMANDS.authCancel, {}, { signal, withBrowserToken: true })
    return { cancelled: true, status }
  }

  /** Sign the desktop session out. No account data is returned or stored. */
  async logout({ signal } = {}) {
    const { status } = await this.#call(CONTROL_COMMANDS.logout, {}, { signal, withBrowserToken: true })
    return { signedOut: true, status }
  }

  /**
   * The free-service pool, sanitised.
   *
   * The native response is the array itself. A `{resources: [...]}` wrapper is
   * the web branch's shape and is **rejected** here: accepting it would let a
   * web payload masquerade as a native pool.
   *
   * Returns private entries whose `apiKey` authorises model requests. Keep the
   * result in the integration layer: it must not appear in a public status
   * endpoint, a log line, or a client-visible payload.
   */
  async freeServices({ signal } = {}) {
    const { payload } = await this.#call(CONTROL_COMMANDS.freeServices, {}, {
      signal,
      withBrowserToken: true,
    })
    if (!Array.isArray(payload)) throw new CroliControlError('pool_invalid')
    return payload.map((entry, index) => validatePoolEntry(entry, index))
  }
}
