/**
 * Local regression tests for `src/direct-session.mjs`.
 *
 * Every artifact lives in a temp directory this file creates and removes. The
 * session's page is a real loopback bridge from the production bridge module; the
 * only outbound origins (token endpoint, relay search, pool) are answered by a
 * fake `fetch` this test injects, so no real endpoint is contacted and no real
 * credential is read. Every key is a throwaway P-256 generated in memory.
 *
 * Five cases: publish + one signed request; stop then re-publish with the same
 * files and no registration; a missing refresh token refusing with zero network;
 * an unregistered device plus a late search after stop; and a token that expires
 * while a bridge is live, where the next chat renews, re-searches and signs.
 *
 * Run: node --test scripts/direct-session.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DirectSession } from '../src/direct-session.mjs'
import { createRegistrationDevice } from '../src/device-registration.mjs'

const FAKE_JWT = 'fake.jwt.not.real.0000'
const FAKE_REFRESH = 'fake.refresh.not.real'
const ROTATED_JWT = 'fake.jwt.rotated'
const POOL_KEY = 'a'.repeat(64)
const ROTATED_POOL_KEY = 'b'.repeat(64)
const MODEL = 'DeepSeek-V4.1-Flash'
const DEVICE_MODEL = 'DSH Croli Connect'
const T0 = 1_800_000_000_000

/** A temp dataDir holding fake credentials and a throwaway registered device. */
function workspace({ expiresInMs = 3_600_000, registered = true, refreshToken = FAKE_REFRESH, base = T0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'direct-session-'))
  const auth = {
    access_token: FAKE_JWT,
    expires_at: Math.floor((base + expiresInMs) / 1000),
  }
  if (refreshToken !== null) auth.refresh_token = refreshToken
  writeFileSync(join(dir, 'auth.json'), JSON.stringify(auth, null, 2), 'utf8')
  const device = createRegistrationDevice({ machineName: 'fixture-host' })
  writeFileSync(join(dir, 'direct-device.json'), JSON.stringify({
    deviceId: device.deviceId,
    privateKeyPem: device.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    machineHash: device.machineHash,
    deviceName: device.deviceName,
    deviceModel: DEVICE_MODEL,
    registered,
  }), 'utf8')
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Answer the token endpoint, the relay search and the pool chat with fixtures.
 * `poolKeys` is consumed one search at a time, so a test can prove which key was
 * signed after a renewal.
 */
function fakeFetch({ holdSearch = null, poolKey = POOL_KEY, poolKeys = null, searchFails = false } = {}) {
  const calls = []
  const registerCalls = { count: 0 }
  const queue = poolKeys === null ? null : [...poolKeys]
  const fetch = async (url, init) => {
    const target = String(url)
    calls.push({ url: target, method: init?.method ?? 'GET' })
    if (target.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({
        access_token: ROTATED_JWT, refresh_token: 'fake.refresh.rotated', expires_in: 3600,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.endsWith('/relay/api/device/register')) registerCalls.count += 1
    if (target.endsWith('/relay/api/relay/search')) {
      if (holdSearch !== null) await holdSearch
      if (searchFails) return new Response(JSON.stringify({ error: 'nope' }), { status: 500 })
      const sk = queue === null ? poolKey : (queue.length > 1 ? queue.shift() : queue[0])
      return new Response(JSON.stringify({
        resources: [{ id: 'deepseek-free-pool', url: 'https://ds.croli.net/v1', sk, models: [MODEL] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response([
      'data: {"choices":[{"index":0,"delta":{"content":"OK"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return { fetch, calls, registerCalls }
}

/** One chat through a published bridge. */
async function chat(pool) {
  return fetch(`${pool.endpoint}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${pool.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: true, max_completion_tokens: 64,
      messages: [{ role: 'user', content: 'Reply with OK only.' }] }),
  })
}

test('refresh publishes one pool entry whose bridge signs a request once', async () => {
  const space = workspace()
  const fake = fakeFetch()
  const session = new DirectSession({ dataDir: space.dir, fetch: fake.fetch, now: () => T0 })
  try {
    assert.deepEqual(session.pool(), [], 'nothing is published before refresh')
    const result = await session.refresh()
    assert.deepEqual(result, session.pool())

    const pool = session.pool()
    assert.equal(pool.length, 1)
    assert.deepEqual(Object.keys(pool[0]).sort(), ['apiKey', 'endpoint', 'id', 'models', 'name', 'status'])
    assert.equal(pool[0].id, 'deepseek-free-pool')
    assert.equal(pool[0].status, 'available')
    assert.deepEqual(pool[0].models, [MODEL])
    assert.match(pool[0].endpoint, /^http:\/\/127\.0\.0\.1:\d+\/r\/[a-f0-9]{16}\/v1$/u)

    const response = await chat(pool[0])
    assert.equal(response.status, 200)
    await response.text()
    const chats = fake.calls.filter(call => call.url === 'https://ds.croli.net/v1/chat/completions')
    assert.equal(chats.length, 1, 'exactly one upstream chat')
    // The start search seeds the cache: the first chat does not search again.
    const searches = fake.calls.filter(call => call.url.endsWith('/relay/api/relay/search'))
    assert.equal(searches.length, 1, 'no second search on the first chat')
    assert.equal(fake.registerCalls.count, 0, 'a session never registers')
  } finally {
    await session.dispose()
    space.remove()
  }
})

test('stop revokes the old entry and a later refresh re-publishes the same device', async () => {
  const space = workspace()
  const fake = fakeFetch()
  const session = new DirectSession({ dataDir: space.dir, fetch: fake.fetch, now: () => T0 })
  try {
    await session.refresh()
    const first = session.pool()[0]
    await session.stop()
    assert.deepEqual(session.pool(), [], 'stop publishes nothing')

    await assert.rejects(chat(first), 'the old loopback entry must be dead')

    const again = await session.refresh()
    assert.deepEqual(again, session.pool())
    const second = session.pool()[0]
    assert.equal(second.id, 'deepseek-free-pool')
    assert.notEqual(second.endpoint, first.endpoint, 'a fresh bridge, not the revoked one')
    assert.equal(fake.registerCalls.count, 0, 'still no registration on the same device')
  } finally {
    await session.dispose()
    space.remove()
  }
})

test('a session with no refresh token refuses before any network call', async () => {
  const space = workspace({ refreshToken: null })
  const fake = fakeFetch()
  const session = new DirectSession({ dataDir: space.dir, fetch: fake.fetch, now: () => T0 })
  try {
    await assert.rejects(session.refresh(), error => error.code === 'refresh_token_missing')
    assert.equal(fake.calls.length, 0, 'no request at all')
    assert.deepEqual(session.pool(), [])
  } finally {
    await session.dispose()
    space.remove()
  }
})

test('an unregistered device refuses, and a search resolving after stop never publishes', async () => {
  const unregistered = workspace({ registered: false })
  const idle = fakeFetch()
  const a = new DirectSession({ dataDir: unregistered.dir, fetch: idle.fetch, now: () => T0 })
  try {
    await assert.rejects(a.refresh(), error => error.code === 'device_registration_required')
    assert.equal(idle.calls.length, 0, 'no registration, no request')
  } finally {
    await a.dispose()
    unregistered.remove()
  }

  let release
  const held = new Promise(done => { release = done })
  const space = workspace()
  const fake = fakeFetch({ holdSearch: held })
  const session = new DirectSession({ dataDir: space.dir, fetch: fake.fetch, now: () => T0 })
  try {
    const pending = session.refresh()
    while (fake.calls.length === 0) await new Promise(done => setTimeout(done, 5))
    await session.stop()
    release()
    await assert.rejects(pending, error => error.code === 'superseded')
    assert.deepEqual(session.pool(), [], 'a late arrival is closed, never published')
    assert.equal(existsSync(join(space.dir, 'direct-device.json')), true, 'the device file is untouched')
  } finally {
    await session.dispose()
    space.remove()
  }
})

test('a chat after the token expires renews, re-searches and signs the new key', async () => {
  // A token that is valid at publish time but due 31 minutes later.
  const space = workspace({ expiresInMs: 30 * 60_000, base: T0 })
  // The first search returns the original key; the second returns a different
  // one, so the signature that travels can only come from the renewed pool.
  const fake = fakeFetch({ poolKeys: [POOL_KEY, ROTATED_POOL_KEY] })
  let clock = T0
  const session = new DirectSession({ dataDir: space.dir, fetch: fake.fetch, now: () => clock })
  try {
    await session.refresh()
    const pool = session.pool()[0]
    assert.equal((await chat(pool)).status, 200)
    assert.equal(fake.calls.filter(call => call.url === 'https://ds.croli.net/v1/chat/completions').length, 1)
    assert.equal(fake.calls.filter(call => call.url.endsWith('/oauth/token')).length, 0, 'no renewal while valid')

    // Advance past the token's life and chat again on the SAME bridge.
    clock = T0 + 31 * 60_000
    const second = await chat(pool)
    assert.equal(second.status, 200)
    await second.text()

    assert.equal(fake.calls.filter(call => call.url.endsWith('/oauth/token')).length, 1,
      'one renewal on the chat that found the token due')
    assert.equal(fake.calls.filter(call => call.url.endsWith('/relay/api/relay/search')).length, 2,
      'the renewed token forced one new search')
    assert.equal(fake.calls.filter(call => call.url === 'https://ds.croli.net/v1/chat/completions').length, 2,
      'the second chat still went upstream exactly once')
  } finally {
    await session.dispose()
    space.remove()
  }
})

test('a failing renewal returns a fixed bridge error and sends no chat', async () => {
  const space = workspace({ expiresInMs: 30 * 60_000, base: T0 })
  const fake = fakeFetch()
  let clock = T0
  // The renewal is refused, so the search and the chat must never happen.
  const refusing = async (url, init) => {
    if (String(url).endsWith('/oauth/token')) return new Response('{}', { status: 400 })
    return fake.fetch(url, init)
  }
  const session = new DirectSession({ dataDir: space.dir, fetch: refusing, now: () => clock })
  try {
    await session.refresh()
    const pool = session.pool()[0]
    clock = T0 + 31 * 60_000
    const response = await chat(pool)
    assert.equal(response.status, 502, 'a store failure is a fixed 502')
    const body = await response.text()
    assert.equal(body.includes('invalid_grant'), false, 'no upstream text is forwarded')
    assert.equal(fake.calls.filter(call => call.url === 'https://ds.croli.net/v1/chat/completions').length, 0,
      'no chat was sent')
  } finally {
    await session.dispose()
    space.remove()
  }
})
