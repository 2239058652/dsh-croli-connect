// Tests for the signed relay bridge. Everything is local: the bridge listens on
// 127.0.0.1, the upstream is an injected `fetch`, and no credentials are read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { generateKeyPairSync, createHash, createPublicKey, verify } from 'node:crypto'

import { createSignedRelayBridge, MAX_BODY, MAX_IMAGE_PART } from '../src/signed-relay-bridge.mjs'

const POOL_ENDPOINT = 'https://ds.croli.net/v1'
const PLAIN_MODEL = 'DeepSeek-V4.1-Flash'
const POOL_KEY = 'opaque-pool-key-1'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

/** Recompute the canonical string independently and check the DER signature. */
function signatureValid(headers, bodyBytes, poolKey, path = '/v1/chat/completions') {
  const canonical = [
    'POST', path, headers['x-croli-timestamp'], headers['x-croli-nonce'],
    createHash('sha256').update(bodyBytes).digest('hex'),
    createHash('sha256').update(poolKey, 'utf8').digest('hex'),
  ].join('\n')
  const signature = Buffer.from(headers['x-croli-signature'], 'base64url')
  return verify('sha256', Buffer.from(canonical, 'utf8'), publicKey, signature)
}

/** A transport that records the one upstream call and answers with SSE. */
function sseTransport(status = 200) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: Buffer.from(init.body) })
    if (status !== 200) return new Response('{"error":"secret-body"}', { status })
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return { fetch, calls }
}

async function post(endpoint, key, body, headers = {}) {
  return fetch(`${endpoint}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const BASE_BODY = Object.freeze({
  model: PLAIN_MODEL,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }] }],
  tools: [{ type: 'function', function: { name: 't', parameters: {} } }],
  max_completion_tokens: 4096,
  stream: true,
})

test('a multi-byte character split across request chunks is not corrupted', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    // "日本語" in UTF-8: the first chunk ends in the middle of a character, so a
    // per-chunk decode would produce replacement characters and sign wrong bytes.
    const payload = Buffer.from(JSON.stringify({
      model: PLAIN_MODEL,
      messages: [{ role: 'user', content: '日本語テキスト' }],
      stream: true,
    }), 'utf8')
    const cut = payload.indexOf(Buffer.from('日', 'utf8')) + 1

    const response = await new Promise((done, fail) => {
      const request = http.request(`${bridge.endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bridge.apiKey}`,
          'content-type': 'application/json',
          'content-length': payload.length,
        },
      }, reply => { reply.resume(); reply.once('end', () => done(reply.statusCode)) })
      request.once('error', fail)
      // Two writes: the first ends mid-character, the second finishes it.
      request.write(payload.subarray(0, cut))
      setTimeout(() => request.end(payload.subarray(cut)), 5)
    })

    assert.equal(response, 200)
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].body.toString('utf8'))
    assert.equal(sent.messages[0].content, '日本語テキスト', 'the character survives intact')
    assert.ok(!sent.messages[0].content.includes('\uFFFD'), 'no replacement character')
    // The signature covers the bytes actually sent, which now hold the real text.
    assert.ok(signatureValid(calls[0].headers, calls[0].body, POOL_KEY))
  } finally {
    await bridge.close()
  }
})

test('signs the exact outbound bytes and streams the raw answer back', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: `${POOL_ENDPOINT}/`, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    maxTokensBudget: 64, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const text = await response.text()
    assert.ok(text.includes('"content":"hi"'), 'the upstream bytes are forwarded')

    assert.equal(calls.length, 1, 'exactly one upstream attempt')
    assert.equal(calls[0].url, `${POOL_ENDPOINT}/chat/completions`)
    // The body was signed after normalisation, so the signature covers what was sent.
    assert.ok(signatureValid(calls[0].headers, calls[0].body, POOL_KEY), 'signature verifies')
    assert.equal(
      createHash('sha256').update(calls[0].body).digest('hex'),
      createHash('sha256').update(calls[0].body).digest('hex'),
    )

    const sent = JSON.parse(calls[0].body)
    // Array content became one string; every other field survived.
    assert.equal(sent.messages[0].content, 'hello world')
    assert.deepEqual(sent.tools, BASE_BODY.tools)
    assert.equal(sent.stream, true)
    // Budget is capped and folded into max_tokens, the alias is deleted.
    assert.equal(sent.max_tokens, 64)
    assert.equal(sent.max_completion_tokens, undefined)
    // The plain model gets thinking disabled explicitly.
    assert.deepEqual(sent.thinking, { type: 'disabled' })
    // No upstream secret may appear in what we sent downstream.
    assert.ok(!text.includes(POOL_KEY))
  } finally {
    await bridge.close()
  }
})

test('explicit DeepSeek thinking controls survive normalisation and are signed exactly', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    maxTokensBudget: 64, fetch,
  })
  const controls = [
    { thinking: { type: 'disabled' } },
    ...['low', 'high', 'max'].map(reasoning_effort => ({ thinking: { type: 'enabled' }, reasoning_effort })),
    { reasoning_effort: 'high' },
  ]
  try {
    for (const control of controls) {
      const response = await post(bridge.endpoint, bridge.apiKey, { ...BASE_BODY, ...control })
      assert.equal(response.status, 200)
      await response.text()
      const call = calls.at(-1)
      const sent = JSON.parse(call.body)
      assert.deepEqual(sent.thinking, control.thinking, 'explicit controls are not forced off')
      assert.equal(sent.reasoning_effort, control.reasoning_effort)
      assert.equal(sent.max_tokens, 64)
      assert.ok(signatureValid(call.headers, call.body, POOL_KEY), 'signature covers the final thinking settings')
    }
    assert.equal(calls.length, controls.length, 'one attempt per request')
  } finally {
    await bridge.close()
  }
})

test('GPT reasoning efforts survive the signed bridge without DeepSeek fields', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: ['gpt-6.1-sol', 'gpt-5.6-sol'] }, fetch,
  })
  try {
    for (const [model, reasoning_effort] of [['gpt-6.1-sol', 'max'], ['gpt-5.6-sol', 'none']]) {
      const response = await post(bridge.endpoint, bridge.apiKey, { ...BASE_BODY, model, reasoning_effort })
      assert.equal(response.status, 200)
      await response.text()
      const call = calls.at(-1)
      const sent = JSON.parse(call.body)
      assert.equal(sent.reasoning_effort, reasoning_effort)
      assert.equal(sent.thinking, undefined)
      assert.ok(signatureValid(call.headers, call.body, POOL_KEY))
    }
  } finally {
    await bridge.close()
  }
})

test('native Claude messages preserve thinking signatures and tool results under the signed cap', async () => {
  const { fetch: transport, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: ['claude-opus-5.5'] },
    maxTokensBudget: 64, fetch: transport,
  })
  const body = {
    model: 'claude-opus-5.5', stream: true, max_tokens: 1000,
    system: [{ type: 'text', text: 'fixture system' }],
    thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    tools: [{ name: 'fixture_lookup', input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'lookup' }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'fixture reasoning', signature: 'fixture-signature' },
        { type: 'redacted_thinking', data: 'opaque-fixture' },
        { type: 'tool_use', id: 'toolu_fixture', name: 'fixture_lookup', input: {} },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture', content: [{ type: 'text', text: 'found' }] }] },
    ],
  }
  try {
    for (const suffix of ['/messages', '/messages?beta=true']) {
      const response = await fetch(`${bridge.endpoint}${suffix}`, {
        method: 'POST', headers: { 'x-api-key': bridge.apiKey, 'content-type': 'application/json',
          'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta', 'x-untrusted': 'must-not-travel' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      await response.text()
      const sent = calls.at(-1)
      assert.equal(sent.url, `${POOL_ENDPOINT}/messages`, 'SDK beta marker is normalised before signing')
      assert.deepEqual(JSON.parse(sent.body), { ...body, max_tokens: 64 })
      assert.ok(signatureValid(sent.headers, sent.body, POOL_KEY, '/v1/messages'))
      assert.equal(signatureValid(sent.headers, sent.body, POOL_KEY), false, 'signature binds the native path')
      assert.equal(sent.headers['anthropic-version'], '2023-06-01')
      assert.equal(sent.headers['anthropic-beta'], 'fixture-beta')
      assert.equal(sent.headers.authorization, `Bearer ${POOL_KEY}`)
      assert.equal(sent.headers['x-api-key'], undefined, 'local SDK key never reaches upstream')
      assert.equal(sent.headers['x-untrusted'], undefined)
    }
    assert.equal(calls.length, 2)
  } finally {
    await bridge.close()
  }
})

test('native messages refuse wrong protocols and malformed image blocks without an upstream attempt', async () => {
  const { fetch: transport, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: ['claude-opus-5.5', PLAIN_MODEL] }, fetch: transport,
  })
  const base = { model: 'claude-opus-5.5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }
  const badImage = { type: 'image', source: { type: 'base64', media_type: 'text/html', data: 'fixture' } }
  try {
    const cases = [
      ['/chat/completions', base, 400],
      ['/messages', { ...base, model: PLAIN_MODEL }, 400],
      ['/messages?other=true', base, 404],
      // A malformed image source is still refused; a valid one is forwarded now.
      ['/messages', { ...base, messages: [{ role: 'user', content: [badImage] }] }, 400],
      ['/messages', { ...base, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [badImage] }] }] }, 400],
      ['/messages', { ...base, system: [badImage] }, 400],
    ]
    for (const [suffix, body, status] of cases) {
      const response = await globalThis.fetch(`${bridge.endpoint}${suffix}`, {
        method: 'POST', headers: { authorization: `Bearer ${bridge.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      assert.equal(response.status, status)
      await response.text()
    }
    const denied = await globalThis.fetch(`${bridge.endpoint}/messages`, { method: 'POST', body: JSON.stringify(base) })
    assert.equal(denied.status, 403)
    await denied.text()
    assert.equal(calls.length, 0)
  } finally {
    await bridge.close()
  }
})

test('native messages forward a well-formed base64 image block', async () => {
  const { fetch: transport, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: ['claude-opus-5.5'] }, fetch: transport,
  })
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' } }
  const body = {
    model: 'claude-opus-5.5', max_tokens: 64, stream: true,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, image] }],
  }
  try {
    const response = await globalThis.fetch(`${bridge.endpoint}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].body)
    assert.deepEqual(sent.messages[0].content, body.messages[0].content, 'the image block survives verbatim')
  } finally {
    await bridge.close()
  }
})

test('Grok falls back to Chat Completions until a Responses request is proven to work', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: ['grok-4.6'] }, fetch,
  })
  const body = { model: 'grok-4.6', messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096 }
  try {
    // Routing Grok to /responses was tried against the live relay and still
    // answered 503, so it is back on the path every other pool model uses.
    const ok = await post(bridge.endpoint, bridge.apiKey, body)
    assert.equal(ok.status, 200)
    await ok.text()
    assert.equal(calls.length, 1)
    assert.ok(calls[0].url.endsWith('/v1/chat/completions'))

    const wrong = await globalThis.fetch(`${bridge.endpoint}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(wrong.status, 400, 'the Responses path is not used by any model now')
    await wrong.text()
  } finally {
    await bridge.close()
  }
})

test('an image content part is forwarded instead of rejected', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, {
      model: PLAIN_MODEL,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: dataUrl } }],
      }],
      stream: true,
    })
    assert.equal(response.status, 200, 'the bridge now carries image parts')
    await response.text()
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].body)
    assert.deepEqual(sent.messages[0].content, [
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ], 'the image part survives verbatim')
  } finally {
    await bridge.close()
  }
})

test('a malformed image part is still refused before any upstream call', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    for (const part of [
      { type: 'image_url', image_url: { url: 'javascript:alert(1)' } },
      { type: 'image_url', image_url: { url: 'data:text/html;base64,AAAA' } },
      { type: 'image_url' },
      { type: 'tool_use', id: 'x', name: 't', input: {} },
    ]) {
      const response = await post(bridge.endpoint, bridge.apiKey, {
        model: PLAIN_MODEL,
        messages: [{ role: 'user', content: [part] }],
        stream: true,
      })
      assert.equal(response.status, 400, JSON.stringify(part))
      await response.text()
    }
    assert.equal(calls.length, 0, 'nothing reached upstream')
  } finally {
    await bridge.close()
  }
})

test('refuses an unknown model without any upstream call, and keeps tools intact', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const other = await post(bridge.endpoint, bridge.apiKey, { ...BASE_BODY, model: 'gpt-4o' })
    assert.equal(other.status, 400, 'an unlisted model is refused')
    assert.equal(calls.length, 0, 'nothing reached upstream')

    const wrongModel = await post(bridge.endpoint, bridge.apiKey,
      { ...BASE_BODY, model: PLAIN_MODEL, messages: [{ role: 'user', content: 'plain' }] })
    assert.equal(wrongModel.status, 200)
    const sent = JSON.parse(calls[0].body)
    assert.deepEqual(sent.messages, [{ role: 'user', content: 'plain' }], 'string content is untouched')
    assert.deepEqual(sent.tools, BASE_BODY.tools, 'tools are preserved')
  } finally {
    await bridge.close()
  }
})

test('a 401 is passed through once with a safe sign-in hint and no unknown body', async () => {
  const { fetch, calls } = sseTransport(401)
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 401, 'the upstream status is mirrored')
    const text = await response.text()
    const payload = JSON.parse(text)
    assert.equal(calls.length, 1, 'no retry')
    assert.match(payload.error.message, /Croli 登录或网关凭据失效（HTTP 401/)
    assert.match(payload.error.message, /检查插件的认证状态/)
    // A bare string error is not a structured message: never echo it.
    assert.ok(!text.includes('secret-body'))
    assert.ok(!text.includes(POOL_KEY))
  } finally {
    await bridge.close()
  }

  // After close the old address refuses: the listener is gone.
  await assert.rejects(post(bridge.endpoint, bridge.apiKey, BASE_BODY))
})

test('a banned 403 surfaces the account ban and its upstream request id', async () => {
  const upstream = JSON.stringify({
    error: {
      code: '',
      message: 'User has been banned (request id: 202612180130267647480168268d9d6Jl7l2AFr)',
      type: 'new_api_error',
    },
  })
  let calls = 0
  const fetch = async () => {
    calls += 1
    return new Response(upstream, { status: 403, headers: { 'content-type': 'application/json' } })
  }
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 403)
    const payload = await response.json()
    assert.match(payload.error.message, /Croli 账号已被封禁/)
    assert.match(payload.error.message, /User has been banned/)
    assert.match(payload.error.message, /202612180130267647480168268d9d6Jl7l2AFr/)
    assert.match(payload.error.message, /联系 Croli 官方处理/)
    assert.equal(calls, 1, 'the surfaced reason does not cause a retry')
  } finally {
    await bridge.close()
  }
})

test('a device gate 403 surfaces x-croli-device-auth and does not call it a ban', async () => {
  const upstream = JSON.stringify({
    error: {
      code: 'access_denied',
      message: '当前设备无法使用 Croli 免费模型，请重启 Croli 后重试；如仍失败，请在设置的“我的设备”中检查本机状态。'
        + 'This device cannot use Croli free models. (request id: req-device-1)',
      type: 'new_api_error',
    },
  })
  const fetch = async () => new Response(upstream, {
    status: 403,
    headers: { 'content-type': 'application/json', 'x-croli-device-auth': 'device_not_bound' },
  })
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 403)
    const payload = await response.json()
    assert.match(payload.error.message, /x-croli-device-auth: device_not_bound/)
    assert.match(payload.error.message, /设备未绑定/)
    assert.match(payload.error.message, /重启 Croli 官方客户端/)
    assert.ok(!payload.error.message.includes('账号已被封禁'), 'a device gate is not misreported as a ban')
  } finally {
    await bridge.close()
  }
})

test('a structured 401 shows the upstream sign-in reason', async () => {
  const upstream = JSON.stringify({
    error: {
      code: '',
      message: 'Invalid token (request id: req-auth-1)',
      type: 'new_api_error',
    },
  })
  const fetch = async () => new Response(upstream, {
    status: 401, headers: { 'content-type': 'application/json' },
  })
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 401)
    const payload = await response.json()
    assert.match(payload.error.message, /Croli 登录或网关凭据失效（HTTP 401/)
    assert.match(payload.error.message, /Invalid token/)
    assert.match(payload.error.message, /req-auth-1/)
  } finally {
    await bridge.close()
  }
})

test('an upstream message and embedded credentials are never echoed', async () => {
  const upstream = JSON.stringify({
    error: {
      message: 'Upstream rejected csk_abcdef0123456789 Bearer top-secret-token-123 '
        + 'sk-abcdef1234567890 user@example.com '
        + 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2 '
        + 'phone 13800138000 138-0013-8000 138 0013 8000 +8613800138000 '
        + 'Authorization: Basic dXNlcjpwYXNz api_key=opaque-secret-123 token=abc123secret '
        + 'https://example.test/cb?token=url-secret-456 '
        + 'password="my secret value"; password: hunter two; '
        + 'Authorization: ApiKey secret-abcdef-123 (request id: req-safe-1)',
    },
  })
  const fetch = async () => new Response(upstream, {
    status: 403, headers: { 'content-type': 'application/json' },
  })
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    const text = await response.text()
    for (const secret of [
      'csk_abcdef0123456789', 'top-secret-token-123', 'sk-abcdef1234567890',
      'user@example.com', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2',
      '13800138000', '138-0013-8000', '138 0013 8000', '+8613800138000',
      'dXNlcjpwYXNz', 'opaque-secret-123', 'abc123secret', 'url-secret-456',
      'my secret value', 'hunter two', 'secret-abcdef-123',
    ]) {
      assert.ok(!text.includes(secret), `the upstream error must not echo ${secret}`)
    }
    assert.ok(!text.includes('Upstream rejected'), 'no arbitrary upstream prose is echoed')
    assert.match(text, /Croli 上游请求失败（HTTP 403，request id: req-safe-1）/)
  } finally {
    await bridge.close()
  }
})

test('x-croli-device-auth values are sanitized and only classify 401/403', async () => {
  let current = null
  const fetch = async () => current()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    for (const badHeader of ['csk_abcdef1234567890', 'opaqueSecretAbc123']) {
      current = () => new Response(JSON.stringify({ error: { code: 'access_denied', message: 'access denied' } }), {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-croli-device-auth': badHeader },
      })
      const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
      const payload = await response.json()
      assert.equal(response.status, 403)
      assert.match(payload.error.message, /x-croli-device-auth: unrecognized/)
      assert.ok(!payload.error.message.includes(badHeader), 'an unsafe header value is not echoed')
    }

    current = () => new Response(JSON.stringify({ error: { message: 'too many requests' } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'x-croli-device-auth': 'device_not_bound' },
    })
    let response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    let payload = await response.json()
    assert.equal(response.status, 429)
    assert.match(payload.error.message, /Croli 上游限流（HTTP 429）/)
    assert.ok(!payload.error.message.includes('设备校验失败'), 'a 429 is not mislabeled as a device gate')
  } finally {
    await bridge.close()
  }
})

test('ban classification requires a structured account-ban message', async () => {
  let current = ''
  const fetch = async () => new Response(current, {
    status: 403,
    headers: { 'content-type': current.startsWith('<') ? 'text/html' : 'application/json' },
  })
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    for (const upstream of [
      JSON.stringify({ error: { message: '该 API 密钥已被封禁，请更换密钥' } }),
      JSON.stringify({ error: { message: '该账号未被封禁；请检查网络连接是否正常' } }),
      '<html><body>User has been banned</body></html>',
    ]) {
      current = upstream
      const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
      const payload = await response.json()
      assert.equal(response.status, 403)
      assert.ok(!payload.error.message.includes('账号已被封禁'), `not an account ban: ${payload.error.message}`)
    }

  } finally {
    await bridge.close()
  }
})

test('a label-like prefix does not hide a ban and raw 401 prose is not echoed', async () => {
  let current = null
  const fetch = async () => current()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    current = () => new Response(JSON.stringify({
      error: { message: 'Invalid token: User has been banned (request id: req-ban-nested)' },
    }), { status: 403, headers: { 'content-type': 'application/json' } })
    let response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    let payload = await response.json()
    assert.equal(response.status, 403)
    assert.match(payload.error.message, /Croli 账号已被封禁/)
    assert.match(payload.error.message, /req-ban-nested/)

    current = () => new Response(JSON.stringify({
      error: { message: 'token: expired, please sign in again' },
    }), { status: 401, headers: { 'content-type': 'application/json' } })
    response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    payload = await response.json()
    assert.equal(response.status, 401)
    assert.match(payload.error.message, /Croli 登录或网关凭据失效（HTTP 401/)
    assert.ok(!payload.error.message.includes('token: expired'))
  } finally {
    await bridge.close()
  }
})

test('a stalled error body gets a short read deadline and still reports its status', { timeout: 6000 }, async () => {
  let aborted = false
  const fetch = async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":{"message":"User has been banned'))
        init.signal.addEventListener('abort', () => {
          aborted = true
          try { controller.error(new Error('aborted')) } catch { /* already closed */ }
        }, { once: true })
      },
    })
    return new Response(stream, { status: 403, headers: { 'content-type': 'application/json' } })
  }
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, streamIdleTimeoutMs: 30_000,
  })
  try {
    const started = Date.now()
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    const payload = await response.json()
    const elapsed = Date.now() - started
    assert.equal(response.status, 403)
    assert.ok(elapsed >= 1500 && elapsed < 4000, `the error-body deadline should be about 2s, got ${elapsed}ms`)
    assert.match(payload.error.message, /Croli 上游请求失败（HTTP 403）/)
    assert.ok(!payload.error.message.includes('账号已被封禁'), 'a truncated error body is not classified')
    assert.equal(aborted, true, 'the upstream request is aborted at the error-body deadline')
  } finally {
    await bridge.close()
  }
})

// ── the local request-body cap ──────────────────────────────────────────────
// The cap is a local guard, and the status code it answers with decides how the
// harness reads the failure. pi-ai treats ANY 413 as a context overflow, so a
// local byte limit reported as 413 made the harness report
// `CONTEXT_WINDOW_EXCEEDED` and skip the ordinary retry policy. These tests pin
// the two properties that fixed it: the cap is roomy, and it answers 400.

test('the body cap is far above a real conversation, and well over the old 1 MiB', () => {
  // Asserted through the exported constant, not by parsing this module's source:
  // a regex over the file broke on any equivalent spelling (`8_388_608`,
  // `8 << 20`, a helper), and in the worst case read the value as `8`.
  assert.ok(MAX_BODY >= 8 * 1_048_576, `the cap must admit a full 1M-token window, got ${MAX_BODY}`)
  assert.ok(MAX_BODY > 1_048_576, 'the borrowed 1 MiB artifact constant must be gone')
  assert.ok(Number.isSafeInteger(MAX_BODY), 'the cap must be an exact byte count')
})

test('the image-part cap is its own limit, sized for a full-size base64 image', () => {
  // One 1 MiB request image reaches `ceil(1048576 / 3) * 4` characters in base64.
  const fullImageBase64 = Math.ceil(1_048_576 / 3) * 4
  assert.ok(MAX_IMAGE_PART > fullImageBase64,
    `an image the adapter can legitimately produce must fit, got cap ${MAX_IMAGE_PART} vs ${fullImageBase64}`)
  // And the two constants must not have been collapsed back into one: the image
  // cap has to stay below the request cap, or one image could fill a whole request.
  assert.ok(MAX_IMAGE_PART < MAX_BODY, 'the per-image cap stays below the whole-request cap')
})

test('an oversized body is refused as 400 with the real numbers, never as 413', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    // Just past the cap, expressed in terms of the cap so changing it cannot make
    // this test silently stop testing what it says.
    const overCap = MAX_BODY + 1_048_576
    const huge = 'x'.repeat(overCap)
    const response = await post(bridge.endpoint, bridge.apiKey, {
      model: PLAIN_MODEL,
      messages: [{ role: 'user', content: huge }],
      stream: true,
    })
    assert.equal(response.status, 400, '400, not 413: 413 is read as a context overflow by pi-ai')
    const text = await response.text()
    assert.equal(calls.length, 0, 'nothing reached upstream')
    assert.ok(!text.includes(POOL_KEY))
    // The message names the two numbers so the cause is visible, and it must
    // never claim to be a model-side context limit.
    assert.ok(/body cap exceeded/u.test(text), text)
    assert.ok(text.includes(`${MAX_BODY} allowed`), 'the cap is reported')
    assert.ok(/not a model context limit/u.test(text), 'the distinction is stated')
    // The received size is the point at which the cap was crossed, not the whole
    // body: the bridge stops reading as soon as the limit is passed.
    const received = Number(/body cap exceeded: (\d+) bytes received/u.exec(text)?.[1])
    assert.ok(Number.isFinite(received), `the received size is reported: ${text}`)
    assert.ok(received > MAX_BODY, `the reported size is over the cap, got ${received}`)
    assert.ok(received <= overCap, `and does not exceed what was actually sent, got ${received}`)
  } finally {
    await bridge.close()
  }
})

test('a body just under the cap is still forwarded', async () => {
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    // 2 MiB: over the old 1 MiB cap, comfortably under the current one. This is
    // the size that used to fail for no reason the user could see.
    const twoMiB = 2 * 1_048_576
    assert.ok(twoMiB < MAX_BODY, 'the fixture must still fit under the cap')
    const response = await post(bridge.endpoint, bridge.apiKey, {
      model: PLAIN_MODEL,
      messages: [{ role: 'user', content: 'y'.repeat(twoMiB) }],
      stream: true,
    })
    assert.equal(response.status, 200, 'a 2 MiB conversation is now servable')
    await response.text()
    assert.equal(calls.length, 1)
    assert.ok(calls[0].body.length > twoMiB, 'the large body really was forwarded')
  } finally {
    await bridge.close()
  }
})

test('a full-size image is accepted, not rejected by the request-body cap', async () => {
  // The profile normalises every request image to at most 1 MiB, which is
  // `ceil(1048576 / 3) * 4 = 1_398_104` characters once base64-encoded. The image
  // part used to be bounded by the same 1 MiB constant as the request body, so a
  // legitimate full-size image was refused. The two limits are separate now.
  const { fetch, calls } = sseTransport()
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
  })
  try {
    const bytes = 1_048_576
    const base64 = Buffer.alloc(bytes, 7).toString('base64')
    const dataUrl = `data:image/png;base64,${base64}`
    assert.ok(dataUrl.length > 1_048_576, 'the fixture really is larger than the old 1 MiB cap')
    assert.ok(dataUrl.length <= MAX_IMAGE_PART, 'and it must fit the current per-image cap')
    assert.ok(dataUrl.length < MAX_BODY, 'one image must never be able to fill a whole request by itself')

    const response = await post(bridge.endpoint, bridge.apiKey, {
      model: PLAIN_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: dataUrl } }] }],
      stream: true,
    })
    assert.equal(response.status, 200, 'a full-size image part is forwarded')
    await response.text()
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].body)
    assert.equal(sent.messages[0].content[1].image_url.url.length, dataUrl.length, 'the image survives intact')
  } finally {
    await bridge.close()
  }
})

// ── the finished-turn observer ──────────────────────────────────────────────
// The daily credit task pays for a *completed* conversation, so the bridge is the
// only place that can say one happened: it is where the answer is fully written
// out. These pin when it must and must not fire.

test('a delivered answer reports exactly one finished turn', async () => {
  const { fetch } = sseTransport()
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
    onTurnComplete: () => { turns += 1 },
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 200)
    await response.text()
    // The observer is deferred to a microtask so nothing about the response waits
    // on it; give it its turn before counting.
    await new Promise(done => setTimeout(done, 10))
    assert.equal(turns, 1, 'one request, one reported turn')
  } finally {
    await bridge.close()
  }
})

test('a failed upstream, a rejected body, and a refused model report nothing', async () => {
  let turns = 0
  const observer = () => { turns += 1 }

  // Upstream 5xx: the caller gets a failure, so no turn happened.
  const failing = sseTransport(503)
  const failed = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch: failing.fetch, onTurnComplete: observer,
  })
  try {
    const response = await post(failed.endpoint, failed.apiKey, BASE_BODY)
    assert.equal(response.status, 503)
    await response.text()
  } finally {
    await failed.close()
  }

  // A model this bridge does not serve is refused before any upstream byte.
  const ok = sseTransport()
  const bounded = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch: ok.fetch, onTurnComplete: observer,
  })
  try {
    const unknown = await post(bounded.endpoint, bounded.apiKey, { ...BASE_BODY, model: 'not-in-pool' })
    assert.equal(unknown.status, 400)
    await unknown.text()
  } finally {
    await bounded.close()
  }

  await new Promise(done => setTimeout(done, 10))
  assert.equal(turns, 0, 'no answer means no completed turn')
})

test('a truncated upstream stream reports nothing, and the request still fails', async () => {
  // A stream that dies mid-answer is the case the reward must not cover.
  const fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"par'))
        controller.error(new Error('upstream died'))
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] }, fetch,
    onTurnComplete: () => { turns += 1 },
  })
  try {
    await post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text()).catch(() => undefined)
  } finally {
    await bridge.close()
  }
  await new Promise(done => setTimeout(done, 10))
  assert.equal(turns, 0, 'a broken answer is not a completed conversation')
})

test('a throwing or rejecting observer cannot break the request', async () => {
  for (const observer of [
    () => { throw new Error('observer exploded') },
    async () => { throw new Error('observer rejected') },
  ]) {
    const { fetch } = sseTransport()
    const bridge = await createSignedRelayBridge({
      key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
      fetch, onTurnComplete: observer,
    })
    try {
      const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.ok(text.includes('hi'), 'the answer is delivered regardless')
    } finally {
      await bridge.close()
    }
  }
  // Nothing escaped to an unhandled rejection.
  await new Promise(done => setTimeout(done, 10))
})

test('closing the bridge releases the observer', async () => {
  const { fetch } = sseTransport()
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, onTurnComplete: () => { turns += 1 },
  })
  await bridge.close()
  await new Promise(done => setTimeout(done, 10))
  assert.equal(turns, 0, 'a closed bridge reports nothing')
})

test('concurrent answers each report exactly once', async () => {
  // One request, one report. The observer is per finished response, never shared
  // state that could collapse several answers into one report (or fire twice).
  const { fetch, calls } = sseTransport()
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, onTurnComplete: () => { turns += 1 },
  })
  try {
    await Promise.all([
      post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text()),
      post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text()),
      post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text()),
    ])
    await new Promise(done => setTimeout(done, 50))
    assert.equal(calls.length, 3)
    assert.equal(turns, 3, 'three answers, three reports')
  } finally {
    await bridge.close()
  }
})

test('a request still in flight when the bridge closes reports nothing', async () => {
  // Closing revokes the session; a late answer must not report a turn against a
  // session that no longer exists.
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetch = async () => {
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        await gate
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, onTurnComplete: () => { turns += 1 },
  })
  const pending = post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text()).catch(() => 'aborted')
  await new Promise(done => setTimeout(done, 50))
  await bridge.close()
  release()
  await pending
  await new Promise(done => setTimeout(done, 80))
  assert.equal(turns, 0, 'a revoked bridge never reports')
})

test('the observer is not invoked more than once for a single request', async () => {
  // The reporting call is idempotent by event id, but a double invocation would
  // still be two HTTP round trips; count them at the observer boundary.
  const { fetch } = sseTransport()
  const seen = []
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, onTurnComplete: () => { seen.push('turn') },
  })
  try {
    await post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text())
    await new Promise(done => setTimeout(done, 50))
    assert.equal(seen.length, 1, 'exactly one report for one finished request')
  } finally {
    await bridge.close()
  }
})

/**
 * One turn whose client hangs up the moment it has the completion sentinel,
 * while the upstream tail is still open — the ordering a real turn sees. The
 * OpenAI SDK ends its stream at `[DONE]` and cancels the response body, and
 * DSH's adapter aborts its fetch in a `finally` right after, so the loopback
 * socket is gone before the bridge reads the upstream EOF. Returns how many
 * times the finished-turn observer fired.
 */
async function turnsAfterClientHangUp(chunks, options = {}) {
  const {
    model = PLAIN_MODEL,
    path = '/chat/completions',
    body = BASE_BODY,
    stopOn = '[DONE]',
  } = options
  let releaseUpstream
  const upstreamDone = new Promise(resolve => { releaseUpstream = resolve })
  const fetch = async () => {
    const stream = new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        await upstreamDone
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  let turns = 0
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [model] },
    fetch, onTurnComplete: () => { turns += 1 },
  })
  try {
    const controller = new AbortController()
    const response = await globalThis.fetch(`${bridge.endpoint}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes(stopOn)) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
    assert.ok(text.includes(stopOn), 'the sentinel reached the client')
    // Hang up exactly like the SDK does, before the upstream stream ends, and
    // give the loopback socket time to actually close before the upstream tail
    // arrives.
    await reader.cancel()
    controller.abort()
    await new Promise(done => setTimeout(done, 100))
    releaseUpstream()
    await new Promise(done => setTimeout(done, 50))
    return turns
  } finally {
    await bridge.close()
  }
}

test('a client that hangs up right after the completion sentinel still reports the turn', async () => {
  // Gating the report on `!res.destroyed` after the copy loop lost almost every
  // real turn; the sentinel is the moment the answer is complete, so the report
  // has to be made there instead.
  const turns = await turnsAfterClientHangUp([
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
    'data: [DONE]\n\n',
  ])
  assert.equal(turns, 1, 'the completed answer is reported even though the client hung up')
})

test('a completion sentinel split across two upstream reads is still recognised', async () => {
  // The tail buffer exists for exactly this: a sentinel cut by a read boundary.
  const turns = await turnsAfterClientHangUp([
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DO',
    'NE]\n\n',
  ])
  assert.equal(turns, 1, 'a split sentinel completes the turn')
})

test('a sentinel followed by a long payload in the same read still completes the turn', async () => {
  // Matching happens on the whole window (tail + this read), not on the trimmed
  // tail: otherwise a sentinel with more than 64 characters after it in the same
  // read would fall out of the window before it was ever tested.
  const turns = await turnsAfterClientHangUp([
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
    `data: [DONE]\n\n${'x'.repeat(200)}`,
  ])
  assert.equal(turns, 1, 'a sentinel with trailing bytes is still a completion')
})

test('an error event before the sentinel is not reported as a completed turn', async () => {
  // A 200 stream can carry a fatal error and still end; the client throws on it,
  // so reporting that turn would credit a conversation the user never got.
  const turns = await turnsAfterClientHangUp([
    'data: {"error":{"message":"upstream exploded"}}\n\n',
    'data: [DONE]\n\n',
  ])
  assert.equal(turns, 0, 'an errored answer is not a completed conversation')
})

test('a null error member does not suppress a real completion', async () => {
  // `"error": null` is not an error; a gateway that leads every chunk with it
  // must not silence the report for every turn.
  const turns = await turnsAfterClientHangUp([
    'data: {"error":null,"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n',
    'data: {"error":null,"id":"1","choices":[]}\n\ndata: [DONE]\n\n',
  ])
  assert.equal(turns, 1, 'a null error member is not a failure')
})

test('a Claude stream that ends at message_stop reports the turn after the client hangs up', async () => {
  // Messages is the other reachable protocol (claude-opus-5.5); its completion
  // event is `event: message_stop`, not `[DONE]`.
  const turns = await turnsAfterClientHangUp([
    'event: message_start\ndata: {"type":"message_start"}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ], {
    model: 'claude-opus-5.5',
    path: '/messages',
    body: { model: 'claude-opus-5.5', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
    stopOn: 'message_stop',
  })
  assert.equal(turns, 1, 'message_stop completes a Messages turn')
})

test('the observer is told which model answered', async () => {
  // Without this the event metadata would always record `unknown`, losing the one
  // detail that makes a stray report diagnosable.
  const { fetch } = sseTransport()
  const models = []
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, onTurnComplete: model => { models.push(model) },
  })
  try {
    await post(bridge.endpoint, bridge.apiKey, BASE_BODY).then(r => r.text())
    await new Promise(done => setTimeout(done, 50))
    assert.deepEqual(models, [PLAIN_MODEL], 'the model the request addressed is forwarded')
  } finally {
    await bridge.close()
  }
})

test('a long stream that keeps yielding chunks is not cut off by the idle timeout', { timeout: 2000 }, async () => {
  // The bridge used to arm one 120 s timer for the whole request and abort even
  // while chunks kept arriving. A reasoning answer that streams for longer than
  // the idle budget must still reach its completion sentinel.
  const chunks = 8
  const chunkDelayMs = 50
  const fetch = async () => {
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < chunks; i += 1) {
          controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"${i}"}}]}\n\n`))
          await new Promise(resolve => setTimeout(resolve, chunkDelayMs))
        }
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, streamIdleTimeoutMs: 150,
  })
  try {
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(text.includes('"content":"7"'), 'the last streamed chunk reaches the client')
    assert.ok(text.includes('[DONE]'), 'the completion sentinel reaches the client')
  } finally {
    await bridge.close()
  }
})

test('a silent stream is aborted after the idle timeout', { timeout: 2000 }, async () => {
  let upstreamAborted = false
  const fetch = async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"before"}}]}\n\n'))
        init.signal.addEventListener('abort', () => {
          upstreamAborted = true
          try { controller.error(new Error('bridge aborted')) } catch { /* already closed */ }
        }, { once: true })
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const bridge = await createSignedRelayBridge({
    key: privateKey, pool: { endpoint: POOL_ENDPOINT, apiKey: POOL_KEY, models: [PLAIN_MODEL] },
    fetch, streamIdleTimeoutMs: 80,
  })
  try {
    const started = Date.now()
    const response = await post(bridge.endpoint, bridge.apiKey, BASE_BODY)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(text.includes('"content":"before"'), 'bytes already received were forwarded')
    assert.ok(Date.now() - started < 1500, 'the request is not left hanging')
    assert.equal(upstreamAborted, true, 'the bridge aborts the upstream request')
  } finally {
    await bridge.close()
  }
})
