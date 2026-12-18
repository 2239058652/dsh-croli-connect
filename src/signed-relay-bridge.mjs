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
/**
 * Largest request body this bridge will forward, in bytes.
 *
 * This is a **local** guard against an unbounded upload, not a mirror of any
 * upstream limit: no size limit has ever been observed on `ds.croli.net`, and
 * nothing upstream documents one. It sits far above the previous 1 MiB, which
 * was borrowed from this project's *local artifact* constants and turned out to
 * be far too small for real conversations: 1 MiB of UTF-8 Chinese is only about
 * 350 K characters (~230 K tokens), so a conversation the harness reported as a
 * few tens of percent full could still be refused here.
 *
 * Keep this comfortably above what a full 1 M-token context can weigh:
 * ~1 M Chinese tokens is ~4.7 MB and ~1 M English tokens ~4.2 MB, so an 8 MiB
 * ceiling still admits a fully loaded window plus a few inline images.
 *
 * Exported so a test can assert its value directly instead of parsing this file.
 */
export const MAX_BODY = 8 * 1_048_576
/**
 * Largest single image part this bridge will accept, in characters of its URL.
 *
 * Kept separate from `MAX_BODY` on purpose: the two answer different questions.
 * `MAX_BODY` bounds one whole request; this bounds one image part, and it has to
 * line up with what the adapter actually sends. The profile caps every request
 * image at 768 KiB of raw bytes (`maxImageBytes`, one 1 MiB base64 share of
 * `maxRequestImageBytes`), and the older 1 MiB per-image setting inflated to
 * `ceil(1048576 / 3) * 4 = 1_398_104` characters before the `data:` prefix.
 * A cap of 1 MiB therefore rejected a *legitimate* full-size image; 2 MiB admits
 * the largest one the adapter can produce with room for the `data:image/...;base64,`
 * prefix.
 *
 * This bounds the whole URL string, so a plain http(s) image link is measured by
 * it too — but such a link is a URL, not image bytes, so in practice the limit
 * is sized for the base64 case and a long link is simply a long link.
 *
 * Sharing one constant would silently retune image validation every time the
 * request cap changed, in whichever direction that happened to go.
 */
export const MAX_IMAGE_PART = 2 * 1_048_576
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
/**
 * Default maximum time the upstream may stay silent while a stream is being
 * forwarded. This is an *idle* limit, reset by every upstream chunk, not a cap
 * on total answer duration: reasoning models can legitimately stream for
 * several minutes, and a fixed 120 s total deadline cuts a live answer off.
 */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
/** setTimeout cannot represent a delay above this (2^31 - 1 ms). */
const MAX_TIMER_DELAY_MS = 2_147_483_647
/**
 * The generic refusal for local bridge failures: a bad body, the wrong route,
 * a closed bridge, or a pool lookup that failed before any upstream request.
 *
 * Upstream HTTP errors use describeUpstreamError() instead, so a ban, a device
 * gate, or an expired credential is visible without ever forwarding raw text.
 */
const FAILURE_BODY = JSON.stringify({ error: { message: 'Croli model request failed' } })
/**
 * The one refusal that must **not** look like a provider error.
 *
 * HTTP 413 is what a size limit normally answers with, but pi-ai classifies
 * *any* 413 as a context overflow (`/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i`
 * in its `overflow.js`), before it looks at the body or at the harness's own
 * `classifyPiAiError`. The harness then reports `CONTEXT_WINDOW_EXCEEDED`, which
 * skips the ordinary retry policy (it carries no `retryChoice`) and instead
 * sends the turn down the compaction-and-retry path — a path that cannot help,
 * because the request is rejected for its *byte size*, not its token count. The
 * user sees "context overflow" on a conversation the harness itself reports as
 * a few tens of percent full, and every retry fails the same way.
 *
 * 400 keeps the same "your request was not accepted" meaning without that
 * misreading, and is classified as a plain `INVALID_REQUEST`. The message carries
 * the two numbers so the cause is visible instead of being guessed at.
 *
 * @param {number} size bytes actually received when the cap was crossed
 * @returns {string}
 */
const oversizeBody = size => JSON.stringify({
  error: {
    message: `local Croli bridge body cap exceeded: ${size} bytes received, ${MAX_BODY} allowed. `
      + 'This is a size limit in the local bridge, not a model context limit; '
      + 'reduce the message history or attached images.',
  },
})

/** How much of a non-2xx upstream body may be read to extract its reason. */
const MAX_ERROR_BODY_BYTES = 16_384
/**
 * Reading a failure body must not inherit the (possibly minutes-long) stream
 * idle timeout: an error already exists, and its explanation should be quick.
 */
const ERROR_BODY_READ_TIMEOUT_MS = 2_000
/** Known `x-croli-device-auth` machine codes; anything else is not echoed. */
const DEVICE_AUTH_CODES = new Set([
  'device_not_bound', 'device_not_found', 'missing_signature', 'bad_signature',
  'invalid_signature', 'signature_expired', 'device_not_authorized',
  'device_disabled', 'device_limit', 'access_denied',
])

/** Read a bounded error body; a non-2xx response must never buffer unbounded text. */
async function readUpstreamErrorBody(response) {
  const body = response.body
  if (body === null || body === undefined || typeof body.getReader !== 'function') return ''
  const reader = body.getReader()
  const chunks = []
  let total = 0
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value === null || value.byteLength === 0) continue
      const remaining = MAX_ERROR_BODY_BYTES - total
      const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(Buffer.from(piece))
      total += piece.byteLength
      if (piece.byteLength < value.byteLength) break
    }
  } catch {
    // A body that cannot be read still leaves the status and headers usable.
  } finally {
    try { await reader.cancel() } catch { /* the body may already be closed */ }
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/** Keep only a short, machine-shaped request id; never echo arbitrary header text. */
function cleanRequestId(value) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return /^[A-Za-z0-9_.:-]{1,128}$/u.test(trimmed) ? trimmed : ''
}

/**
 * Extract only structured classification fields from a JSON error body.
 *
 * The raw message is inspected solely to classify known failures and, when
 * present, to pull out a shape-limited request id. No part of it is echoed:
 * fixed messages below make credential/PII redaction unnecessary.
 */
function parseUpstreamError(bodyText) {
  const trimmed = bodyText.trim()
  const empty = { message: '', code: '', structured: false, requestId: '' }
  if (trimmed === '') return empty
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return empty
    }
    let message = ''
    let code = ''
    const error = parsed.error
    if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
      if (typeof error.message === 'string') message = error.message
      if (typeof error.code === 'string') code = error.code
    }
    if (message === '') {
      for (const key of ['message', 'msg', 'detail']) {
        if (typeof parsed[key] === 'string') { message = parsed[key]; break }
      }
    }
    if (code === '' && typeof parsed.code === 'string') code = parsed.code
    let requestId = cleanRequestId(
      error?.request_id ?? error?.requestId ?? parsed.request_id ?? parsed.requestId,
    )
    if (requestId === '') {
      const found = /request id:\s*([A-Za-z0-9_.:-]{1,128})/iu.exec(message)
      if (found !== null) requestId = cleanRequestId(found[1])
    }
    return { message: message.slice(0, 2_000), code: code.trim(), structured: true, requestId }
  } catch {
    // HTML/plain-text responses are never parsed or forwarded.
    return empty
  }
}

/**
 * Turn a non-2xx upstream response into a short, actionable message.
 *
 * The model call still fails with the original HTTP status, so DSH keeps its
 * AUTH / rate-limit / server classification. The difference is that a ban, an
 * unbound device, or an expired gateway key now says so instead of collapsing
 * into the opaque "Croli model request failed". Only allowlisted classifications
 * and a shape-limited request id leave the bridge; raw upstream text never does.
 */
function describeUpstreamError(status, bodyText, deviceAuthHeader, requestIdHeader) {
  const { message, code, structured, requestId: bodyRequestId } = parseUpstreamError(bodyText)
  const requestId = bodyRequestId === '' ? cleanRequestId(requestIdHeader) : bodyRequestId
  const rid = requestId === '' ? '' : `，request id: ${requestId}`
  const rawDeviceAuth = typeof deviceAuthHeader === 'string' ? deviceAuthHeader.trim().toLowerCase() : ''
  const deviceAuth = rawDeviceAuth === ''
    ? ''
    : (DEVICE_AUTH_CODES.has(rawDeviceAuth) ? rawDeviceAuth : 'unrecognized')

  if (deviceAuth !== '' && (status === 401 || status === 403)) {
    const hint = deviceAuth === 'device_not_bound'
      ? '当前设备未绑定该账号，请重启 Croli 官方客户端，或在插件中重置设备身份并重新注册。'
      : '本机设备签名或客户端校验未通过，请重新登录、更新客户端或重新注册本机设备。'
    return `Croli 设备校验失败（x-croli-device-auth: ${deviceAuth}${rid}）。${hint}`
  }
  const banned = structured && (
    code === 'account_banned' || /\bUser has been banned\b/iu.test(message)
  )
  if (status === 403 && banned) {
    return `Croli 账号已被封禁（HTTP 403，User has been banned${rid}）。请停止重试并联系 Croli 官方处理。`
  }
  const clientGate = structured && (
    /请将\s*Croli\s*(?:升级|更新)|update\s+Croli\s+to\s+(?:the\s+)?latest|当前设备无法使用\s*Croli\s*免费模型|This device cannot use Croli free models/iu.test(message)
  )
  if (status === 403 && clientGate) {
    return `Croli 拒绝了本机设备或客户端（HTTP 403${rid}）。请重启或更新 Croli 官方客户端，并检查该设备的绑定状态。`
  }
  if (status === 401) {
    const reason = structured && /\bInvalid token\b/iu.test(message) ? '，Invalid token' : ''
    return `Croli 登录或网关凭据失效（HTTP 401${reason}${rid}）。请重新登录 Croli，或检查插件的认证状态。`
  }
  if (status === 429) {
    return `Croli 上游限流（HTTP 429${rid}）。请稍后重试。`
  }
  if (status >= 500) {
    return `Croli 上游服务错误（HTTP ${status}${rid}）。请稍后重试。`
  }
  return `Croli 上游请求失败（HTTP ${status}${rid}）。`
}

/** Preserve the previous default only when no explicit thinking control arrived. */
const DEEPSEEK_MODEL = 'DeepSeek-V4.1-Flash'

/**
 * The last SSE event each protocol sends before an answer is complete.
 *
 * A finished turn has to be observed on the client side of this bridge, and the
 * client never waits for the upstream socket to close: the OpenAI SDK ends its
 * stream the instant it parses `data: [DONE]` and cancels the response body, and
 * DSH's adapter aborts its fetch in a `finally` right after. Both destroy this
 * loopback socket while the bridge is still waiting for the upstream tail, so
 * "the copy loop ended and `res.destroyed` is false" was already false for
 * almost every real turn — the report simply never ran, which is why the daily
 * conversation task looked like it completed only sometimes.
 *
 * The sentinel is the point where the answer is known to be complete, and it is
 * seen before the client can hang up: report there, not after the copy loop.
 * A gateway that sends no sentinel still reports the old way, when the upstream
 * stream ends with the client still connected.
 */
const COMPLETION_SENTINELS = new Map([
  [CHAT_PATH, /(?:^|\n)data:\s*\[DONE\]\s*(?:\r?\n|$)/u],
  [MESSAGES_PATH, /(?:^|\n)event:\s*message_stop\s*(?:\r?\n|$)/u],
  [RESPONSES_PATH, /(?:^|\n)event:\s*response\.(?:completed|done|incomplete)\s*(?:\r?\n|$)/u],
])
/**
 * A fatal SSE error event, which makes a later completion sentinel meaningless.
 *
 * A 200 response can still carry an error mid-stream and then end; the client
 * throws on it, so that turn is not a completed conversation and must not be
 * reported. Only the event line, or an `error` member that opens the data object
 * with a non-empty value, counts — a chunk that carries `"error": null` (even
 * first) does not.
 */
const ERROR_EVENT = /(?:^|\n)(?:event:\s*error\s*(?:\r?\n|$)|data:\s*\{\s*"error"\s*:\s*(?:"[^"]+"|\{|\[))/u
/**
 * How much of the previous chunk is kept so a sentinel split across two reads
 * still matches. Comfortably longer than the longest pattern above.
 */
const SENTINEL_TAIL = 64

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
  if (typeof url !== 'string' || url === '' || url.length > MAX_IMAGE_PART) return false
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
      && typeof source.data === 'string' && source.data !== '' && source.data.length <= MAX_IMAGE_PART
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
 *   maxTokensBudget?: number, streamIdleTimeoutMs?: number, fetch?: typeof globalThis.fetch,
 *   resolvePool?: (signal: AbortSignal) => Promise<{ endpoint: string, apiKey: string, models: readonly string[] }> }} input
 * @returns {Promise<{ endpoint: string, apiKey: string, close: () => Promise<void> }>}
 */
export async function createSignedRelayBridge(input) {
  if (input === null || typeof input !== 'object') bad('bad_input')
  const transport = input.fetch ?? globalThis.fetch
  if (typeof transport !== 'function') bad('bad_fetch')
  if (input.resolvePool !== undefined && typeof input.resolvePool !== 'function') bad('bad_resolve_pool')
  // Optional observer for "one model request finished successfully". Called at
  // most once per request, and never for a failure, an abort, or a client
  // hang-up before the answer completed.
  if (input.onTurnComplete !== undefined && typeof input.onTurnComplete !== 'function') bad('bad_on_turn_complete')
  const streamIdleTimeoutMs = input.streamIdleTimeoutMs === undefined
    ? DEFAULT_STREAM_IDLE_TIMEOUT_MS
    : input.streamIdleTimeoutMs
  if (!Number.isSafeInteger(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0 || streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    bad('bad_stream_idle_timeout')
  }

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
  // Kept behind a call so a throwing observer can never break this request, and
  // released on `close` like every other per-start secret.
  let onTurnComplete = input.onTurnComplete ?? null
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

  /**
   * Tell the observer that one request finished, exactly once.
   *
   * Deferred to a microtask so nothing about the response waits on it: the answer
   * has already been flushed, and the observer may do network work. Any throw is
   * swallowed — crediting an account is never allowed to fail a conversation.
   *
   * @param {string} model the model the finished request addressed, so the event
   *   metadata can name it instead of recording `unknown`
   */
  const notifyTurnComplete = model => {
    const observer = onTurnComplete
    if (observer === null) return
    queueMicrotask(() => {
      try {
        const result = observer(model)
        // The observer may be async; a rejection is as harmless as a throw.
        if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
          result.catch(() => undefined)
        }
      } catch { /* the observer never affects this request */ }
    })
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
        // 400, never 413: see `oversizeBody` for why the status code decides
        // whether the harness retries or misreports this as a context overflow.
        if (size > MAX_BODY) {
          send(res, 400, oversizeBody(size))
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
    // Idle, not total: re-arm before the upstream attempt, when headers arrive,
    // and for every chunk. A long answer that keeps emitting bytes must be
    // allowed to finish instead of being cut off at a fixed total deadline.
    let idleTimer = null
    const armIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => controller.abort(), streamIdleTimeoutMs)
    }
    armIdle()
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
      armIdle()
      if (status < 200 || status >= 300) {
        // Surface a redacted, bounded reason (banned / device gate / login)
        // while preserving the upstream status for the harness's classifier.
        // An error body gets a short independent deadline; it must not hold the
        // response open for the full stream-idle window.
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => controller.abort(), Math.min(ERROR_BODY_READ_TIMEOUT_MS, streamIdleTimeoutMs))
        const bodyText = await readUpstreamErrorBody(upstream)
        const requestIdHeader = upstream.headers.get('x-request-id') ?? upstream.headers.get('x-new-api-request-id')
        const message = describeUpstreamError(status, bodyText, upstream.headers.get('x-croli-device-auth'), requestIdHeader)
        send(res, status, JSON.stringify({ error: { message } }))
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
      const sentinel = COMPLETION_SENTINELS.get(path) ?? null
      let reported = false
      const reportTurn = () => {
        if (reported) return
        reported = true
        notifyTurnComplete(request.model)
      }
      // Only the last few bytes of what was forwarded are kept, so a sentinel
      // split across two reads still matches. Matching is done on the whole
      // window (tail + this chunk), not on the trimmed tail: a sentinel followed
      // by a long payload in the same read would otherwise fall out of the
      // window before it was ever tested. latin1 keeps one byte per character:
      // the patterns are ASCII, and a multi-byte character cut by a chunk
      // boundary must not disturb the match.
      let tail = ''
      let failed = false
      for await (const chunk of upstream.body) {
        armIdle()
        if (res.destroyed) break
        if (sentinel !== null && !reported && !failed) {
          // `upstream.body` yields Uint8Array, whose `toString` ignores the
          // encoding argument, so it is wrapped before decoding.
          const window = tail + Buffer.from(chunk).toString('latin1')
          if (ERROR_EVENT.test(window)) failed = true
          else if (sentinel.test(window)) reportTurn()
          tail = window.slice(-SENTINEL_TAIL)
        }
        if (!res.write(chunk)) {
          await once(res, 'drain', { signal: controller.signal })
        }
      }
      res.end()
      // Fallback for a gateway that ends the stream without a sentinel: the
      // upstream finished and the client is still there. A truncated stream
      // throws above and never reaches here, a hang-up before any sentinel
      // breaks out with `res.destroyed`, and an error event disqualifies the
      // turn, so none of those is reported as a completed conversation.
      if (!res.destroyed && !failed) reportTurn()
    } catch {
      // No message, cause, or upstream text leaves this module.
      if (!res.headersSent) send(res, 502, FAILURE_BODY)
      else if (!res.writableEnded) res.end()
    } finally {
      clearTimeout(idleTimer)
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
      // Release the observer: a request finishing after `close` must not report a
      // turn against a session that no longer exists.
      onTurnComplete = null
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
