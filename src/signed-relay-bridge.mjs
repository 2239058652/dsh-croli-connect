/**
 * Local loopback bridge that signs each model request with the plugin's own
 * device key and forwards it to the fixed relay pool. Used by DirectSession.
 *
 * Shape: JSON POSTs to `{loopback}/r/<16 hex>/v1/chat/completions` or `/messages`,
 * answered with the upstream status, content-type, and raw bytes. Every other
 * request is refused with a fixed body. Nothing is logged, ever: this module
 * holds the device key, the pool key, and a loopback bearer at the same time.
 *
 * Text only. Chat Completions pure-text arrays become strings. Native Messages
 * preserve text, signed thinking, and client-tool blocks. Images are refused;
 * model parameters and replay signatures are signed after normalisation.
 *
 * @module dsh-croli-connect/signed-relay-bridge
 */

import { createServer } from 'node:http'
import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'

import { deriveDeviceId, signDeviceRequest } from './device-signing.mjs'
import { RESPONSES_MODELS } from './controller.mjs'

const POOL_HOST = 'ds.croli.net'
const POOL_PATH = '/v1'
const MARKER = 'croli_free_device_proxy'
const CHAT_PATH = '/chat/completions'
const MESSAGES_PATH = '/messages'
const RESPONSES_PATH = '/responses'
const CLAUDE_MODEL = 'claude-opus-5.5'
const MAX_BODY = 1_048_576
/**
 * Highest output budget this bridge will ever forward.
 *
 * It has to sit at or above the largest real model output, because the bridge
 * clamps independently of the plugin config: a smaller ceiling here silently
 * overrides a larger configured budget. 384K covers the largest current model.
 */
const MAX_BUDGET = 393_216
/** The budget used when the caller passes none at all. */
const DEFAULT_BUDGET = 32_768
const TIMEOUT_MS = 120_000
const FAILURE_BODY = JSON.stringify({ error: { message: 'Croli model request failed' } })
/** Preserve the previous default only when no explicit thinking control arrived. */
const DEEPSEEK_MODEL = 'DeepSeek-V4.1-Flash'

function bad(code) {
  throw Object.assign(new Error(`signed relay bridge: ${code}`), { code })
}

/** Exactly `https://ds.croli.net/v1`, one optional trailing slash, nothing else. */
function poolOrigin(endpoint) {
  if (typeof endpoint !== 'string' || endpoint === '') bad('endpoint_absent')
  let parsed
  try {
    parsed = new URL(endpoint)
  } catch {
    bad('endpoint_invalid')
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== POOL_HOST) bad('endpoint_untrusted')
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') bad('endpoint_untrusted')
  if (parsed.search !== '' || parsed.hash !== '') bad('endpoint_untrusted')
  if (parsed.pathname.replace(/\/+$/u, '') !== POOL_PATH) bad('endpoint_untrusted')
  return `${parsed.protocol}//${parsed.host}${POOL_PATH}`
}

/** A loopback chunk is compared in fixed time, but only at matching length. */
function bearerMatches(header, expected) {
  if (typeof header !== 'string') return false
  const given = header.startsWith('Bearer ') ? header.slice(7) : ''
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

/** Positive integer within a hard ceiling, or the fallback. */
function cap(value, fallback) {
  const number = typeof value === 'number' ? value : Number.NaN
  if (Number.isInteger(number) && number > 0 && number <= MAX_BUDGET) return number
  return fallback
}

/**
 * Chat Completions: a pure-text array becomes one string, and an image part is
 * passed through unchanged.
 *
 * The bridge used to refuse every non-text part. That made the models text-only
 * by construction, which is not what the relay does: the pool accepts the normal
 * `image_url` content parts. Only shapes this bridge cannot vouch for (tool parts
 * mixed into a Chat Completions message, unknown part types) are still refused.
 * Returns `null` when a message must be rejected.
 */
function normaliseMessages(messages) {
  if (!Array.isArray(messages)) return messages
  let rejected = false
  const normalised = messages.map(message => {
    if (message === null || typeof message !== 'object') return message
    const content = message.content
    if (!Array.isArray(content)) return message
    const textOnly = content.every(part => part !== null && typeof part === 'object'
      && part.type === 'text' && typeof part.text === 'string')
    if (textOnly) return { ...message, content: content.map(part => part.text).join('') }
    // An image survives as an image; anything else is still refused.
    const supported = content.every(part => part !== null && typeof part === 'object'
      && ((part.type === 'text' && typeof part.text === 'string') || isImagePart(part)))
    if (!supported) { rejected = true; return message }
    return message
  })
  return rejected ? null : normalised
}

/**
 * One Chat Completions image part: `{type:'image_url', image_url:{url}}` where the
 * URL is an http(s) link or a base64 data URL. Anything else is not an image this
 * bridge will forward.
 */
function isImagePart(part) {
  if (part.type !== 'image_url') return false
  const url = part.image_url?.url
  if (typeof url !== 'string' || url === '' || url.length > MAX_BODY) return false
  if (url.startsWith('data:image/')) return /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+$/iu.test(url)
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/** Native Messages image block: `{type:'image', source:{type:'base64'|'url', ...}}`. */
function isNativeImageBlock(part) {
  if (part.type !== 'image') return false
  const source = part.source
  if (source === null || typeof source !== 'object') return false
  if (source.type === 'base64') {
    return typeof source.media_type === 'string' && /^image\/[a-z0-9.+-]+$/iu.test(source.media_type)
      && typeof source.data === 'string' && source.data !== '' && source.data.length <= MAX_BODY
  }
  if (source.type === 'url') {
    if (typeof source.url !== 'string' || source.url === '') return false
    try {
      return new URL(source.url).protocol === 'https:'
    } catch {
      return false
    }
  }
  return false
}

/**
 * Native Messages: text, signed thinking, client tools, and image blocks keep
 * their protocol structure. An image block is forwarded as-is; this bridge only
 * checks that it is a well-formed base64 or https image source.
 */
function nativeMessagesSupported(request) {
  const textPart = part => part !== null && typeof part === 'object'
    && part.type === 'text' && typeof part.text === 'string'
  const textContent = content => typeof content === 'string'
    || (Array.isArray(content) && content.every(part => textPart(part) || isNativeImageBlock(part)))
  if (request.system !== undefined && !textContent(request.system)) return false
  if (!Array.isArray(request.messages)) return false
  return request.messages.every(message => {
    if (message === null || typeof message !== 'object') return false
    if (typeof message.content === 'string') return true
    if (!Array.isArray(message.content)) return false
    return message.content.every(part => {
      if (part === null || typeof part !== 'object') return false
      if (textPart(part)) return true
      if (isNativeImageBlock(part)) return true
      if (part.type === 'thinking') return typeof part.thinking === 'string' && typeof part.signature === 'string'
      if (part.type === 'redacted_thinking') return typeof part.data === 'string'
      if (part.type === 'tool_use') return typeof part.id === 'string' && typeof part.name === 'string'
        && part.input !== null && typeof part.input === 'object' && !Array.isArray(part.input)
      if (part.type === 'tool_result') return typeof part.tool_use_id === 'string'
        && (part.content === undefined || textContent(part.content))
      return false
    })
  })
}

/**
 * Rebuild a chat request for one upstream attempt: normalised messages, the
 * token cap folded into `max_tokens`, preserving explicit thinking controls.
 * Other user fields (tools, tool_choice, stop, ...) are carried through.
 *
 * The requested cap may only lower the configured budget, never raise it:
 * `min(requested || budget, budget)`. Returns `null` for a body this bridge
 * will not send (an unsupported content shape).
 */
function prepareBody(request, defaultBudget, nativeMessages) {
  const messages = nativeMessages
    ? (nativeMessagesSupported(request) ? request.messages : null)
    : normaliseMessages(request.messages)
  if (messages === null) return null
  const requested = cap(request.max_completion_tokens, cap(request.max_tokens, defaultBudget))
  const budget = Math.min(requested, defaultBudget)
  const outbound = { ...request, messages }
  delete outbound.max_completion_tokens
  outbound.max_tokens = budget
  if (outbound.model === DEEPSEEK_MODEL && outbound.thinking === undefined && outbound.reasoning_effort === undefined) {
    outbound.thinking = { type: 'disabled' }
  }
  return { body: Buffer.from(JSON.stringify(outbound), 'utf8'), budget }
}

/**
 * Start the bridge. Resolves once the loopback listener is bound.
 *
 * `resolvePool` is optional. When supplied, it is awaited at the start of every
 * chat request and must return the pool to use *now*; the bridge validates it
 * against the origin fixed here and re-signs with its key. Without it, the pool
 * given at start is used for the life of the bridge, exactly as before.
 *
 * @param {{ key: import('node:crypto').KeyObject, pool: { endpoint: string, apiKey: string, models: readonly string[] },
 *   maxTokensBudget?: number, fetch?: typeof globalThis.fetch,
 *   resolvePool?: (signal: AbortSignal) => Promise<{ endpoint: string, apiKey: string, models: readonly string[] }> }} input
 * @returns {Promise<{ endpoint: string, apiKey: string, close: () => Promise<void> }>}
 */
export async function createSignedRelayBridge(input) {
  if (input === null || typeof input !== 'object') bad('bad_input')
  const transport = input.fetch ?? globalThis.fetch
  if (typeof transport !== 'function') bad('bad_fetch')
  if (input.resolvePool !== undefined && typeof input.resolvePool !== 'function') bad('bad_resolve_pool')

  // The caller's objects are read once and never bound to a name that the
  // handler closure keeps: only copied values and `privateKey` survive below.
  const poolInput = input.pool
  // Validated before anything is bound, so a bad pool never opens a listener.
  const origin = poolOrigin(poolInput?.endpoint)
  let upstreamKey = poolInput?.apiKey
  if (typeof upstreamKey !== 'string' || upstreamKey === '') bad('pool_key_absent')
  if (upstreamKey === MARKER) bad('pool_key_is_marker')
  const models = Array.isArray(poolInput?.models) ? [...poolInput.models] : []
  if (models.length === 0 || !models.every(m => typeof m === 'string' && m !== '')) {
    bad('pool_models_invalid')
  }
  // Held in a mutable binding so `close` can release it.
  let resolvePool = input.resolvePool ?? null
  // Throws unless the key really is a P-256 private KeyObject. Held in a mutable
  // binding so `close` can drop it; collection is not guaranteed, but a released
  // reference is unreachable from this closure.
  deriveDeviceId(input.key)
  let privateKey = input.key
  // No argument means the documented default; an explicit bad one is an error,
  // never a silent fallback.
  const budgetDefault = input.maxTokensBudget === undefined ? DEFAULT_BUDGET : cap(input.maxTokensBudget, 0)
  if (budgetDefault === 0) bad('bad_budget')

  // Per-start secrets, all revocable from `close`.
  const route = `/r/${randomBytes(8).toString('hex')}/v1`
  let bearer = randomBytes(32).toString('hex')
  let closed = false
  const active = new Set()

  const send = (res, status, body) => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  }

  const server = createServer(async (req, res) => {
    if (closed) {
      send(res, 503, FAILURE_BODY)
      return
    }
    // Three exact protocol paths; the SDK-only beta query is normalised away.
    // Actual beta capabilities still travel in anthropic-beta; no arbitrary query.
    const path = req.url === `${route}${CHAT_PATH}` ? CHAT_PATH
      : (req.url === `${route}${MESSAGES_PATH}` || req.url === `${route}${MESSAGES_PATH}?beta=true`) ? MESSAGES_PATH
        : req.url === `${route}${RESPONSES_PATH}` ? RESPONSES_PATH : null
    if (path === null) {
      send(res, 404, FAILURE_BODY)
      return
    }
    if (req.method !== 'POST') {
      send(res, 405, FAILURE_BODY)
      return
    }
    const localAuth = req.headers.authorization
      ?? (path === MESSAGES_PATH && typeof req.headers['x-api-key'] === 'string' ? `Bearer ${req.headers['x-api-key']}` : undefined)
    if (!bearerMatches(localAuth, bearer)) {
      send(res, 403, FAILURE_BODY)
      return
    }

    // The request body is read inside the try: a client that hangs up mid-body
    // rejects this iterator, and an unhandled rejection must not escape.
    let request
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += piece.length
        // The cap is enforced on bytes as they arrive, not after decoding.
        if (size > MAX_BODY) {
          send(res, 413, FAILURE_BODY)
          return
        }
        chunks.push(piece)
      }
      // One decode over the concatenated bytes: a multi-byte character split
      // across chunks is reassembled instead of being corrupted per chunk.
      request = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    } catch {
      send(res, 400, FAILURE_BODY)
      return
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      send(res, 400, FAILURE_BODY)
      return
    }

    // One controller per request: a client hang-up aborts the upstream read.
    const controller = new AbortController()
    const onClose = () => controller.abort()
    res.once('close', onClose)
    active.add(controller)

    // The pool that will actually sign this request. Without a resolver it is
    // the one given at start; with one it is whatever the caller returns now.
    let effective = { origin, apiKey: upstreamKey, models }
    if (resolvePool !== null) {
      try {
        const fresh = await resolvePool(controller.signal)
        // A stop, a client hang-up, or a shutdown during the await means nothing
        // may be sent: refuse before any upstream byte or signature.
        if (closed || controller.signal.aborted || res.destroyed) {
          send(res, 503, FAILURE_BODY)
          return
        }
        // The origin is fixed for the life of the bridge; a resolver may only
        // refresh the credential and the catalog behind it.
        if (poolOrigin(fresh?.endpoint) !== origin) {
          send(res, 502, FAILURE_BODY)
          return
        }
        const key = fresh?.apiKey
        if (typeof key !== 'string' || key === '' || key === MARKER || /[\r\n]/u.test(key)) {
          send(res, 502, FAILURE_BODY)
          return
        }
        const freshModels = Array.isArray(fresh?.models) ? fresh.models : []
        if (freshModels.length === 0 || !freshModels.every(m => typeof m === 'string' && m !== '')) {
          send(res, 502, FAILURE_BODY)
          return
        }
        effective = { origin, apiKey: key, models: freshModels }
      } catch {
        // Store or session failure: a fixed 502, never the underlying text.
        send(res, 502, FAILURE_BODY)
        return
      }
    }

    // Only a model the effective pool advertised may travel, and no other route.
    if (typeof request.model !== 'string' || !effective.models.includes(request.model)) {
      send(res, 400, FAILURE_BODY)
      return
    }

    // The path must match the protocol the model is adapted for: the Claude alias
    // uses Messages, Grok uses Responses, everything else uses Chat Completions.
    // A mismatch is refused before any upstream byte is signed or sent.
    const wantsMessages = request.model === CLAUDE_MODEL
    const wantsResponses = RESPONSES_MODELS.includes(request.model)
    const expectedPath = wantsMessages ? MESSAGES_PATH : wantsResponses ? RESPONSES_PATH : CHAT_PATH
    if (path !== expectedPath) {
      send(res, 400, FAILURE_BODY)
      return
    }
    const prepared = prepareBody(request, budgetDefault, path === MESSAGES_PATH)
    // A body this text-only bridge will not send (e.g. image content) is refused.
    if (prepared === null) {
      send(res, 400, FAILURE_BODY)
      return
    }
    const { body } = prepared
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      // Signed over the exact bytes that are sent, on the fixed upstream path.
      const { headers } = signDeviceRequest({
        key: privateKey, csk: effective.apiKey, method: 'POST', path: `${POOL_PATH}${path}`, body,
      })
      // Only protocol headers travel from the local SDK; never its local API key.
      const protocolHeaders = path === MESSAGES_PATH ? {
        'anthropic-version': req.headers['anthropic-version'] ?? '2023-06-01',
        ...(typeof req.headers['anthropic-beta'] === 'string' ? { 'anthropic-beta': req.headers['anthropic-beta'] } : {}),
      } : {}
      const upstream = await transport(`${effective.origin}${path}`, {
        method: 'POST',
        headers: { ...headers, ...protocolHeaders, 'content-type': 'application/json', accept: 'text/event-stream' },
        body,
        redirect: 'error', // never follow a redirect off the fixed origin
        signal: controller.signal,
      })
      const status = upstream.status
      if (status < 200 || status >= 300) {
        // The upstream body may carry the secret: it is discarded, not forwarded.
        await upstream.body?.cancel().catch(() => {})
        send(res, status, FAILURE_BODY)
        return
      }
      if (res.destroyed) {
        await upstream.body?.cancel().catch(() => {})
        return
      }
      res.writeHead(status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      })
      // Raw bytes only: no re-encoding, and backpressure is respected so a slow
      // client cannot make this process buffer an unbounded answer.
      for await (const chunk of upstream.body) {
        if (res.destroyed) break
        if (!res.write(chunk)) {
          await once(res, 'drain', { signal: controller.signal })
        }
      }
      res.end()
    } catch {
      // No message, cause, or upstream text leaves this module.
      if (!res.headersSent) send(res, 502, FAILURE_BODY)
      else if (!res.writableEnded) res.end()
    } finally {
      clearTimeout(timer)
      res.removeListener('close', onClose)
      active.delete(controller)
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  const endpoint = `http://127.0.0.1:${server.address().port}${route}`
  return {
    // Loopback base URL and its bearer; both stop working after `close`.
    endpoint,
    apiKey: bearer,
    async close() {
      if (closed) return
      closed = true
      // Revoke first: the old route and bearer can no longer authenticate, and
      // the in-flight upstream work is aborted before the listener goes away.
      bearer = ''
      upstreamKey = ''
      // Release the resolver too: nothing can ask for a fresh pool afterwards.
      resolvePool = null
      // Release the key reference too. Collection is not guaranteed, but nothing
      // in this closure can reach the key object afterwards.
      privateKey = null
      for (const controller of active) controller.abort()
      active.clear()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
