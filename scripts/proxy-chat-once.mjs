/**
 * EXPERIMENTAL acceptance helper — one streamed chat through the *production*
 * assembly, against a device proxy the caller already owns.
 *
 * `verifyChatOnce` is a pure async function: it validates a supplied loopback
 * pair, builds the same provider/profile/adapter objects `src/index.mjs` wires,
 * issues exactly one `stream()` call with a fixed prompt and a 64-token cap, and
 * returns a fixed-size summary. It performs no discovery, no retry, no model
 * selection beyond the one required id, and no argument-driven URL.
 *
 * The summary never carries the response text, the endpoint, the key, or a raw
 * error: only booleans, a count pair, and one of five finish tokens. Importing
 * this module runs nothing.
 *
 * @module dsh-croli-connect/proxy-chat-once
 */

import { resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import {
  CappedPiAiAdapter,
  INERT_AUTH,
  buildRoutes,
  createPiProviderFactory,
  createProfileFactory,
} from '../src/index.mjs'

/** The one model this helper will exercise. Nothing else is accepted. */
export const ACCEPTED_MODEL = 'DeepSeek-V4.1-Flash'
const ACCEPTED_MODELS = new Set([ACCEPTED_MODEL, 'gpt-6.1-sol'])

/** Local conservative caps for a single acceptance call. */
const MAX_TOKENS = 64
const TIMEOUT_MS = 20_000

/** The pair must be a loopback device proxy: no remote host, no marker key. */
function assertPair(pair) {
  if (pair === null || typeof pair !== 'object') throw Error('bad_pair')
  if (typeof pair.apiKey !== 'string' || !/^[a-fA-F0-9]{64}$/u.test(pair.apiKey)) throw Error('bad_pair_key')
  if (typeof pair.baseUrl !== 'string') throw Error('bad_pair')
  let url
  try {
    url = new URL(pair.baseUrl)
  } catch {
    throw Error('bad_pair')
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '') throw Error('bad_pair')
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw Error('bad_pair')
  if (!/^\/r\/[a-f0-9]{16}\/v1$/u.test(url.pathname)) throw Error('bad_pair')
}

/** Map the adapter's own reason kind onto the five tokens a summary may carry. */
function finishToken(reason) {
  switch (reason?.kind) {
    case 'stop': return 'stop'
    case 'max-tokens': return 'length'
    case 'error': return 'error'
    case 'aborted': return 'aborted'
    default: return 'other'
  }
}

/** The only summary shape this module ever returns. */
function summary({ text = '', finished = false, finishReason = 'other', usage = null } = {}) {
  const hasText = text !== ''
  return {
    ok: hasText && finished && (finishReason === 'stop' || finishReason === 'length'),
    hasText,
    finished,
    finishReason,
    inputTokens: Number.isInteger(usage?.inputTokens) ? usage.inputTokens : null,
    outputTokens: Number.isInteger(usage?.outputTokens) ? usage.outputTokens : null,
  }
}

/**
 * One streamed chat through the production assembly.
 *
 * @param {{ baseUrl: string, apiKey: string }} pair
 * @param {readonly string[]} modelIds models the caller already observed
 * @returns {Promise<{ ok: boolean, hasText: boolean, finished: boolean,
 *   finishReason: string, inputTokens: number | null, outputTokens: number | null }>}
 */
export function classifyChatFailure(failure) {
  const text = [failure?.code, failure?.message, failure?.error?.message].filter(v => typeof v === 'string').join(' ').toLowerCase()
  if (/quota|insufficient|402|余额|额度/u.test(text)) return 'quota'
  if (/channel|渠道|no available/u.test(text)) return 'channel-unavailable'
  if (/401|403|unauthoriz|invalid.*(?:key|token)|signature/u.test(text)) return 'authentication'
  if (/timeout|abort/u.test(text)) return 'timeout-or-abort'
  if (/invalid|parameter|parse|json|schema|400/u.test(text)) return 'request-or-format'
  if (/network|transport|socket|connection|fetch/u.test(text)) return 'transport'
  return 'unclassified'
}

export async function verifyChatOnce(pair, modelIds, { timeoutMs = TIMEOUT_MS, reportFailure = () => {}, model = ACCEPTED_MODEL } = {}) {
  try {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw Error('bad_timeout')
    assertPair(pair)
    if (!ACCEPTED_MODELS.has(model) || !Array.isArray(modelIds) || !modelIds.includes(model)) throw Error('model_unavailable')
  } catch {
    return summary({ finishReason: 'error' })
  }

  const keys = new Map([['croli', pair.apiKey]])
  try {
    const buildProvider = createPiProviderFactory(route => keys.get(route))
    const buildProfile = createProfileFactory({ streamIdleTimeoutMs: timeoutMs, maxTokensBudget: MAX_TOKENS })
    const { routes } = buildRoutes(
      [{ id: 'proxy-chat-once', name: 'device proxy', endpoint: pair.baseUrl, apiKey: pair.apiKey,
        models: [model], status: 'available' }],
      { contextWindow: 131_072, maxTokens: MAX_TOKENS },
    )
    const { route, models } = routes[0]
    const provider = buildProvider(route, models)
    // The shipped profile carries the normal default retry policy; a single
    // acceptance call must not retry, so it is replaced before the adapter reads it.
    const profile = {
      ...buildProfile(route, buildProvider, models),
      retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'proxy-chat-once retryPolicy'),
      timeoutMs,
      piProvider: provider,
    }
    const adapter = new CappedPiAiAdapter({
      profiles: () => new Map([[route, profile]]),
      auth: INERT_AUTH,
      resolveApiKey: async r => keys.get(r),
      resolveAttachments: () => undefined,
      resolveImageAccess: () => undefined,
    }, MAX_TOKENS)

    let text = ''
    let finished = false
    let finishReason = 'other'
    let usage = null
    // Exactly one call, one prompt, no tools, fixed cap, one deadline.
    for await (const chunk of adapter.stream({
      provider: route,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK only.' }] }],
      maxTokens: MAX_TOKENS,
      signal: AbortSignal.timeout(timeoutMs),
    })) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'usage') usage = chunk.usage ?? null
      else if (chunk.type === 'finish') {
        finished = true
        finishReason = finishToken(chunk.reason)
        if (finishReason === 'error' || finishReason === 'aborted') reportFailure(classifyChatFailure(chunk.reason?.failure))
      }
    }
    return summary({ text, finished, finishReason, usage })
  } catch (error) {
    // No message, cause, or URL is returned: only one fixed diagnostic category.
    reportFailure(classifyChatFailure(error))
    return summary({ finishReason: 'error' })
  } finally {
    keys.clear()
  }
}
