/**
 * Local regression tests for `scripts/proxy-chat-once.mjs`.
 *
 * The production assembly is exercised for real (provider factory, profile
 * factory, `buildRoutes`, `CappedPiAiAdapter`, the real pi-ai
 * `openai-completions` API); only the endpoint is a fixture on loopback. The key
 * is a literal fake in the 64-hex shape the helper requires, and nothing is
 * logged from it.
 *
 * Three cases: a streamed answer, a downstream 401 that must not be retried, and
 * a pair the helper must refuse before any socket opens.
 *
 * Run: node --test scripts/proxy-chat-once.test.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { verifyChatOnce } from './proxy-chat-once.mjs'

const KEY = 'F'.repeat(64)
const MODEL = 'DeepSeek-V4.1-Flash'
const ROUTE_PATH = '/r/0123456789abcdef/v1'

function sseJson(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

/** A loopback fixture; `status` other than 200 refuses every request. */
async function startFixture({ status = 200 } = {}) {
  const requests = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => { raw += chunk })
    request.on('end', () => {
      let body = null
      try { body = JSON.parse(raw) } catch { body = null }
      requests.push({ method: request.method, url: request.url, headers: request.headers, body })
      if (status !== 200) {
        response.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
        response.end(JSON.stringify({ error: { message: 'nope', type: 'invalid_request_error' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'close' })
      for (const frame of [
        sseJson({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
        sseJson({ choices: [{ index: 0, delta: { content: 'OK' } }] }),
        sseJson({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        sseJson({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } }),
        'data: [DONE]\n\n',
      ]) response.write(frame)
      response.end()
    })
  })
  await new Promise(ready => server.listen(0, '127.0.0.1', ready))
  return {
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise(done => server.close(done)),
  }
}

test('one streamed chat uses the proxy path and returns a fixed summary', async () => {
  const fixture = await startFixture()
  try {
    const result = await verifyChatOnce({ baseUrl: `${fixture.origin}${ROUTE_PATH}`, apiKey: KEY }, [MODEL])
    assert.deepEqual(Object.keys(result).sort(), [
      'finishReason', 'finished', 'hasText', 'inputTokens', 'ok', 'outputTokens',
    ])
    assert.equal(result.ok, true)
    assert.equal(result.hasText, true)
    assert.equal(result.finished, true)
    assert.equal(result.finishReason, 'stop')
    assert.equal(result.inputTokens, 7)
    assert.equal(result.outputTokens, 2)

    assert.equal(fixture.requests.length, 1, 'exactly one request')
    const [request] = fixture.requests
    assert.equal(request.method, 'POST')
    assert.equal(request.url, `${ROUTE_PATH}/chat/completions`, 'the pool path is not re-suffixed')
    // pi-ai's openai-completions API sends the cap as `max_completion_tokens`.
    assert.equal(request.body.max_completion_tokens, 64, 'the 64-token cap reaches the wire')
    assert.equal(request.body.stream, true)
    assert.equal(request.body.model, MODEL)
    assert.equal(request.headers.authorization, `Bearer ${KEY}`)

    // The summary must not echo the endpoint, the key, or the answer text.
    const serialised = JSON.stringify(result)
    for (const forbidden of [KEY, fixture.origin, ROUTE_PATH, 'OK']) {
      assert.ok(!serialised.includes(forbidden), `summary must not contain ${forbidden}`)
    }
  } finally {
    await fixture.close()
  }
})

test('a downstream 401 is reported once and never retried', async () => {
  const fixture = await startFixture({ status: 401 })
  try {
    const result = await verifyChatOnce({ baseUrl: `${fixture.origin}${ROUTE_PATH}`, apiKey: KEY }, [MODEL])
    assert.equal(result.ok, false)
    assert.equal(result.hasText, false)
    assert.equal(result.finishReason, 'error')
    // The count is the assertion: a retry policy that re-sent would show two.
    assert.equal(fixture.requests.length, 1, 'no implicit retry')
    assert.ok(!JSON.stringify(result).includes(KEY))
  } finally {
    await fixture.close()
  }
})

test('GPT-6.1 is an explicit single-request choice and must be listed', async () => {
  const fixture = await startFixture()
  const pair = { baseUrl: `${fixture.origin}${ROUTE_PATH}`, apiKey: KEY }
  try {
    const result = await verifyChatOnce(pair, ['gpt-6.1-sol'], { model: 'gpt-6.1-sol' })
    assert.equal(result.ok, true)
    assert.equal(fixture.requests.length, 1)
    assert.equal(fixture.requests[0].body.model, 'gpt-6.1-sol')
    assert.equal(fixture.requests[0].body.max_completion_tokens, 64)
    const absent = await verifyChatOnce(pair, [MODEL], { model: 'gpt-6.1-sol' })
    assert.equal(absent.ok, false)
    assert.equal(fixture.requests.length, 1, 'absent model never sends another request')
  } finally { await fixture.close() }
})

test('a pair the helper will not sign is refused before any connection', async () => {
  const fixture = await startFixture()
  try {
    const cases = [
      [{ baseUrl: `${fixture.origin}/v1`, apiKey: KEY }, [MODEL]],
      [{ baseUrl: `http://localhost:${fixture.port}${ROUTE_PATH}`, apiKey: KEY }, [MODEL]],
      [{ baseUrl: `${fixture.origin}${ROUTE_PATH}`, apiKey: 'croli_free_device_proxy' }, [MODEL]],
      [{ baseUrl: `${fixture.origin}${ROUTE_PATH}`, apiKey: KEY }, ['some-other-model']],
    ]
    for (const [pair, modelIds] of cases) {
      const result = await verifyChatOnce(pair, modelIds)
      assert.equal(result.ok, false)
      assert.equal(result.finishReason, 'error')
    }
    assert.equal(fixture.requests.length, 0, 'nothing was contacted')
  } finally {
    await fixture.close()
  }
})
