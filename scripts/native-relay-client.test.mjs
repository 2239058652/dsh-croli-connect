// Tests for the experimental relay client. Every case injects its own `fetch`,
// so nothing here opens a socket or touches a real service.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { NativeRelayClient, RelayError } from '../src/native-relay-client.mjs'

const ORIGIN = 'https://api.croli.net'
const POOL = 'https://ds.croli.net/v1'
const JWT = 'header.payload.signature'

const BODY = Object.freeze({
  deviceId: 'device-1', publicKey: 'pk', challenge: 'ch', signature: 'sig',
  keyStorage: 'dpapi', machineHash: 'mh', deviceName: 'n', deviceModel: 'm',
})

/** A recorder that answers each route with a canned JSON payload. */
function recorder(answers) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.authorization, body: init.body, redirect: init.redirect })
    const key = Object.keys(answers).find(route => url.endsWith(route))
    if (key === undefined) throw new Error(`unexpected route ${url}`)
    const answer = answers[key]
    return new Response(JSON.stringify(answer === undefined ? {} : answer), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  return { fetch, calls }
}

const RESOURCE = Object.freeze({
  id: 'deepseek-free-pool', url: POOL, sk: 'any-opaque-key',
  models: ['DeepSeek-V4.1-Flash', 'deepseek-chat'],
})

test('each route is called once with the right method, bearer, and body', async () => {
  const { fetch, calls } = recorder({
    '/relay/api/device/challenge': { challenge: 'chal-123' },
    '/relay/api/device/register': { success: true, deviceId: 'device-1' },
    '/relay/api/relay/search': { resources: [RESOURCE] },
  })
  const client = new NativeRelayClient({ fetch })

  assert.deepEqual(await client.challenge(JWT), { challenge: 'chal-123' })
  assert.deepEqual(await client.register(JWT, BODY), { registered: true })
  const pool = await client.search(JWT)

  assert.equal(calls.length, 3, 'one call per route, no retries')
  assert.deepEqual(calls.map(call => call.url), [
    `${ORIGIN}/relay/api/device/challenge`,
    `${ORIGIN}/relay/api/device/register`,
    `${ORIGIN}/relay/api/relay/search`,
  ])
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST', 'GET'])
  for (const call of calls) {
    assert.equal(call.auth, `Bearer ${JWT}`)
    assert.equal(call.redirect, 'error', 'a redirect is never followed')
  }
  // The register body carries exactly the eight known fields, nothing extra.
  assert.deepEqual(JSON.parse(calls[1].body), BODY)
  assert.equal(JSON.parse(calls[0].body).constructor, Object, 'challenge sends an object')

  assert.deepEqual(pool, { endpoint: POOL, apiKey: 'any-opaque-key', models: [...RESOURCE.models] })
})

test('a bad pool shape, an untrusted host, and the marker are all refused', async () => {
  const cases = [
    [{ resources: 'nope' }, 'bad_pool_shape'],
    [{ resources: [{ ...RESOURCE, url: 'https://evil.example/v1' }] }, 'untrusted_endpoint'],
    [{ resources: [{ ...RESOURCE, url: 'https://ds.croli.net/v2' }] }, 'untrusted_endpoint'],
    [{ resources: [{ ...RESOURCE, url: `${POOL}?token=1` }] }, 'untrusted_endpoint'],
    [{ resources: [{ ...RESOURCE, sk: 'croli_free_device_proxy' }] }, 'device_proxy_marker'],
    [{ resources: [{ ...RESOURCE, sk: '' }] }, 'bad_pool_key'],
    [{ resources: [{ ...RESOURCE, models: 'not-an-array' }] }, 'bad_pool_shape'],
    [{ resources: [{ ...RESOURCE, id: 'something-else' }] }, 'pool_absent'],
  ]
  for (const [answer, code] of cases) {
    const { fetch } = recorder({ '/relay/api/relay/search': answer })
    const client = new NativeRelayClient({ fetch })
    await assert.rejects(client.search(JWT), error => {
      assert.ok(error instanceof RelayError, 'a RelayError is raised')
      assert.equal(error.code, code)
      // The failure never echoes the key or the URL it rejected.
      assert.ok(!error.message.includes('any-opaque-key'))
      assert.ok(!error.message.includes('evil.example'))
      return true
    })
  }
})

test('a 401 is reported once and never retried', async () => {
  let seen = 0
  const fetch = async () => {
    seen += 1
    return new Response('{"error":"nope"}', { status: 401 })
  }
  const client = new NativeRelayClient({ fetch })
  await assert.rejects(client.search(JWT), error => {
    assert.equal(error.code, 'unauthorized')
    assert.equal(error.status, 401)
    assert.ok(!error.message.includes('nope'), 'the body is not carried')
    return true
  })
  assert.equal(seen, 1, 'exactly one attempt')
})

test('an oversized body is refused while it is read, not after', async () => {
  // 2 MiB in 64 KiB chunks: twice the cap, and never fully buffered.
  const chunk = new Uint8Array(64 * 1024).fill(97)
  let pushed = 0
  const fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      if (pushed >= 32) { controller.close(); return }
      pushed += 1
      controller.enqueue(chunk)
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })

  const client = new NativeRelayClient({ fetch })
  await assert.rejects(client.search(JWT), error => {
    assert.equal(error.code, 'response_too_large')
    return true
  })
  assert.ok(pushed < 32, `stopped early after ${pushed} chunks instead of all 32`)
})
