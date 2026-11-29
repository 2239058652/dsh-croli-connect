/**
 * Experimental third-party relay contract, kept deliberately narrow.
 *
 * Three fixed routes on one fixed origin. Nothing is configurable: a caller
 * cannot point this client at another host, and the only constructor option is
 * a `fetch` override so a test can answer without any network.
 *
 *   POST {origin}/relay/api/device/challenge   {}            -> { challenge }
 *   POST {origin}/relay/api/device/register    supplied body -> { success, deviceId? }
 *   GET  {origin}/relay/api/relay/search       (no body)     -> { resources: [...] }
 *
 * The bearer is always an explicit per-call argument. It is never read from the
 * environment or a file, never cached, and never stored. A secret that a route
 * returns stays in the returned object: it does not reach an error, a message,
 * or a log line.
 *
 * This module does not mint keys, does not register on its own, does not retry,
 * does not refresh, and never calls a model or chat route. Importing it performs
 * no I/O.
 *
 * @module dsh-croli-connect/native-relay-client
 */

/** The one origin this client may talk to. A constant, not an option. */
const API_ORIGIN = 'https://api.croli.net'

/** The one endpoint a usable pool entry must name. */
const POOL_ENDPOINT = 'https://ds.croli.net/v1'

/** The pool id this integration looks for. */
const POOL_ID = 'deepseek-free-pool'

/** The pool key value that marks a device-proxy credential. Compared, never printed. */
const DEVICE_PROXY_MARKER = 'croli_free_device_proxy'

const ROUTES = Object.freeze({
  challenge: '/relay/api/device/challenge',
  register: '/relay/api/device/register',
  search: '/relay/api/relay/search',
})

/** Hard ceiling on a response body, enforced while the stream is read. */
const MAX_BODY_BYTES = 1_048_576

/** One request budget, covering the fetch and the body read together. */
const TIMEOUT_MS = 20_000

/** The exact registration fields this client forwards, in order. */
const REGISTER_FIELDS = Object.freeze([
  'deviceId', 'publicKey', 'challenge', 'signature',
  'keyStorage', 'machineHash', 'deviceName', 'deviceModel',
])

/** A caller-supplied bearer must be one non-empty line. */
const BEARER_PATTERN = /^[A-Za-z0-9._~+/-]{1,4096}={0,2}$/u

export class RelayError extends Error {
  /**
   * @param {string} code stable machine code, safe to log verbatim
   * @param {number | null} [status] HTTP status when one exists
   */
  constructor(code, status = null) {
    // Built from the code and status alone: no URL, body, token, or cause.
    super(status === null ? `relay request failed: ${code}` : `relay request failed: ${code} (http ${status})`)
    this.name = 'RelayError'
    this.code = code
    this.status = status
  }
}

/** A bearer is accepted only as one non-empty, CR/LF-free line. */
function checkBearer(jwt) {
  if (typeof jwt !== 'string' || jwt === '') throw new RelayError('bearer_required')
  if (jwt.includes('\n') || jwt.includes('\r')) throw new RelayError('bearer_invalid')
  if (!BEARER_PATTERN.test(jwt)) throw new RelayError('bearer_invalid')
  return jwt
}

/** The only URL this client builds: fixed origin, fixed path, no query. */
function routeUrl(path) {
  return `${API_ORIGIN}${path}`
}

/** Read a response body with a byte cap enforced during the read, not after. */
async function readCapped(response) {
  const stream = response.body
  if (stream === null || stream === undefined || typeof stream.getReader !== 'function') {
    throw new RelayError('bad_response')
  }
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value === null) continue
      total += value.byteLength
      // The cap is checked as bytes arrive, so an endless body cannot be buffered.
      if (total > MAX_BODY_BYTES) throw new RelayError('response_too_large')
      chunks.push(value)
    }
  } catch (error) {
    try { await reader.cancel() } catch {}
    throw error
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* the stream is already unusable; nothing to release */
    }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

/** Issue one request and return the parsed JSON object, or throw a RelayError. */
async function call(transport, method, path, jwt, body) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, TIMEOUT_MS)
  const check = () => (timedOut ? new RelayError('timeout') : new RelayError('transport_error'))
  try {
    let response
    try {
      response = await transport(routeUrl(path), {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/json',
          ...(body === null ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === null ? {} : { body: JSON.stringify(body) }),
        // A redirect could leave the fixed origin, so it is never followed.
        redirect: 'error',
        signal: controller.signal,
      })
    } catch {
      throw check()
    }
    const status = typeof response?.status === 'number' ? response.status : 0
    if (status < 200 || status >= 300) {
      try { await response.body?.cancel() } catch {}
      throw new RelayError(status === 401 || status === 403 ? 'unauthorized' : 'http_error', status)
    }
    // The body is drained under the same budget, so the deadline covers it.
    let text
    try {
      text = await readCapped(response)
    } catch (error) {
      if (error instanceof RelayError && error.code === 'response_too_large') throw error
      throw check()
    }
    if (text === '') return {}
    try {
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      throw new RelayError('bad_response', status)
    }
  } finally {
    clearTimeout(timer)
  }
}

/** A single-line, non-empty string within a length budget. */
function oneLine(value, max) {
  return typeof value === 'string' && value !== '' && value.length <= max
    && !value.includes('\n') && !value.includes('\r')
}

/** The endpoint must be exactly the pool endpoint, with at most a trailing slash. */
function isPoolEndpoint(value) {
  if (typeof value !== 'string') return false
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.hostname !== 'ds.croli.net') return false
  if (parsed.port !== '') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.search !== '' || parsed.hash !== '') return false
  const path = parsed.pathname.replace(/\/+$/u, '')
  return path === '/v1'
}

export class NativeRelayClient {
  #fetch

  /**
   * The only option is a test-only transport. There is no `apiOrigin`, so the
   * origin cannot be redirected from outside this module.
   * @param {{ fetch?: typeof globalThis.fetch }} [options]
   */
  constructor({ fetch } = {}) {
    if (fetch !== undefined && typeof fetch !== 'function') {
      throw new RelayError('bad_options')
    }
    this.#fetch = fetch ?? globalThis.fetch
    if (typeof this.#fetch !== 'function') throw new RelayError('bad_options')
  }

  /**
   * Ask for a registration challenge. The bearer is per call.
   * @param {string} jwt
   * @returns {Promise<{ challenge: string }>}
   */
  async challenge(jwt) {
    const bearer = checkBearer(jwt)
    const payload = await call(this.#fetch, 'POST', ROUTES.challenge, bearer, {})
    if (!oneLine(payload.challenge, 1024)) throw new RelayError('bad_challenge')
    return { challenge: payload.challenge }
  }

  /**
   * Register a device with an already-built body. Only the eight known fields
   * are copied out, so an extra member cannot travel as an unvalidated value.
   * @param {string} jwt
   * @param {object} body
   * @returns {Promise<{ registered: true }>}
   */
  async register(jwt, body) {
    const bearer = checkBearer(jwt)
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new RelayError('bad_register_body')
    }
    const forwarded = {}
    for (const field of REGISTER_FIELDS) {
      const value = body[field]
      // Every forwarded field is a single-line string, so the body cannot smuggle
      // a nested value or a header break.
      if (!oneLine(value, 4096)) throw new RelayError('bad_register_body')
      forwarded[field] = value
    }
    const payload = await call(this.#fetch, 'POST', ROUTES.register, bearer, forwarded)
    if (payload.success !== true) throw new RelayError('register_rejected')
    // When the server echoes a device id it has to be the one we sent.
    if (payload.deviceId !== undefined && payload.deviceId !== forwarded.deviceId) {
      throw new RelayError('register_mismatch')
    }
    return { registered: true }
  }

  /**
   * Find the one usable free-pool resource for DeepSeek.
   *
   * Only `resources` is read. The matching entry must carry the exact pool id,
   * the fixed pool endpoint, a non-empty single-line key that is not the
   * device-proxy marker, and a string array of models. No alias field is
   * accepted, and no key format is assumed.
   *
   * @param {string} jwt
   * @returns {Promise<{ endpoint: string, apiKey: string, models: string[] }>}
   */
  async search(jwt) {
    const bearer = checkBearer(jwt)
    const payload = await call(this.#fetch, 'GET', ROUTES.search, bearer, null)
    if (!Array.isArray(payload.resources)) throw new RelayError('bad_pool_shape')
    const entry = payload.resources.find(
      resource => resource !== null && typeof resource === 'object' && resource.id === POOL_ID,
    )
    if (entry === undefined) throw new RelayError('pool_absent')
    if (!isPoolEndpoint(entry.url)) throw new RelayError('untrusted_endpoint')
    if (!oneLine(entry.sk, 4096)) throw new RelayError('bad_pool_key')
    if (entry.sk === DEVICE_PROXY_MARKER) throw new RelayError('device_proxy_marker')
    if (!Array.isArray(entry.models) || !entry.models.every(model => oneLine(model, 256))) {
      throw new RelayError('bad_pool_shape')
    }
    // The secret leaves this module only in this object, never in an error.
    return { endpoint: POOL_ENDPOINT, apiKey: entry.sk, models: [...entry.models] }
  }
}
