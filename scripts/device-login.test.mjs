// Tests for the device-code login. Every request is answered by an injected
// `fetch`; no real OAuth endpoint, token file, or service is involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DeviceLogin } from '../src/device-login.mjs'

const DEVICE_URL = 'https://clerk.croli.net/oauth/device_authorization'
const TOKEN_URL = 'https://clerk.croli.net/oauth/token'
const USERINFO_URL = 'https://clerk.croli.net/oauth/userinfo'
const VERIFY = 'https://clerk.croli.net/device'

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** A fake store that records writes and can look like an empty file. */
function fakeStore(session) {
  const state = { saved: null, reads: 0 }
  return {
    state,
    read() {
      state.reads += 1
      if (session === undefined) throw Object.assign(new Error('absent'), { code: 'session_absent' })
      return session
    },
    async getSession() {
      if (session === undefined) throw Object.assign(new Error('absent'), { code: 'session_absent' })
      return session
    },
    async saveLogin(next) {
      state.saved = next
      return { saved: true }
    },
  }
}

/** A transport driven by a per-URL queue of answers. */
function transport(answers) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, body: init.body, method: init.method })
    const queue = answers[url]
    if (queue === undefined || queue.length === 0) throw new Error(`unexpected ${url}`)
    const next = queue.shift()
    if (next instanceof Error) throw next
    return next
  }
  return { fetch, calls }
}

/** A fresh start answer per use: a Response body can only be read once. */
const startOk = () => json(200, {
  device_code: 'dev-code-secret-1',
  user_code: 'ABCD-1234',
  verification_uri: VERIFY,
  verification_uri_complete: `${VERIFY}?user_code=ABCD-1234`,
  expires_in: 900,
  interval: 5,
})

test('startLogin returns the URL and code once, and never leaks the device code', async () => {
  const { fetch, calls } = transport({ [DEVICE_URL]: [startOk()] })
  const store = fakeStore()
  const login = new DeviceLogin({ store, fetch, now: () => 1_000_000 })

  const started = await login.startLogin({ locale: 'en-US' })
  assert.deepEqual(started, {
    authorizationUrl: `${VERIFY}?user_code=ABCD-1234`,
    userCode: 'ABCD-1234',
    expiresInSeconds: 900,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, DEVICE_URL)
  assert.equal(calls[0].method, 'POST')
  const sent = new URLSearchParams(calls[0].body)
  assert.equal(sent.get('client_id'), 'znV4SkcUsY1AektQ')
  assert.equal(sent.get('scope'), 'openid profile email offline_access')
  // The secret half never appears in the returned object.
  assert.ok(!JSON.stringify(started).includes('dev-code-secret-1'))

  // A second start while one is pending is refused, not queued.
  await assert.rejects(login.startLogin(), error => error.code === 'login_pending')
})

test('authStatus waits for the interval, then handles pending and slow_down', async () => {
  let clock = 1_000_000
  const { fetch, calls } = transport({
    [DEVICE_URL]: [startOk()],
    [TOKEN_URL]: [
      json(400, { error: 'authorization_pending' }),
      json(400, { error: 'slow_down' }),
      json(400, { error: 'authorization_pending' }),
    ],
  })
  const store = fakeStore()
  const login = new DeviceLogin({ store, fetch, now: () => clock })
  await login.startLogin()

  // Before the advertised interval: no request at all.
  const waiting = await login.authStatus()
  assert.deepEqual(waiting, { configured: false, pending: true, authenticated: false, error: null })
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 0)

  clock += 5_000
  assert.equal((await login.authStatus()).pending, true)
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 1)

  // slow_down pushes the next poll a further five seconds out.
  clock += 5_000
  assert.equal((await login.authStatus()).pending, true)
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 2)
  clock += 5_000
  assert.equal((await login.authStatus()).pending, true)
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 2, 'still inside the widened interval')

  clock += 5_000
  assert.equal((await login.authStatus()).pending, true)
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 3)
})

test('a completed grant saves a session and reports authenticated', async () => {
  let clock = 1_000_000
  const { fetch, calls } = transport({
    [DEVICE_URL]: [startOk()],
    [TOKEN_URL]: [json(200, {
      access_token: 'access-1', refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 3600,
    })],
    [USERINFO_URL]: [json(200, { sub: 'user-1', email: 'a@example.com' })],
  })
  const store = fakeStore()
  const login = new DeviceLogin({ store, fetch, now: () => clock })
  await login.startLogin()
  clock += 5_000

  const status = await login.authStatus()
  assert.deepEqual(status, { configured: true, pending: false, authenticated: true, error: null })
  // The saved session keeps the schema the store already had.
  assert.equal(store.state.saved.access_token, 'access-1')
  assert.equal(store.state.saved.refresh_token, 'refresh-1')
  assert.equal(store.state.saved.expires_at, Math.floor(clock / 1000) + 3600)
  // No token or account field reached the status object.
  assert.ok(!JSON.stringify(status).includes('access-1'))
  assert.ok(!JSON.stringify(status).includes('a@example.com'))
  // The poll happened once.
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, 1)
})

test('a malformed 2xx token answer spends the code and is not polled again', async () => {
  let clock = 1_000_000
  const { fetch, calls } = transport({
    [DEVICE_URL]: [startOk()],
    // A 200 whose body carries no usable token pair.
    [TOKEN_URL]: [json(200, { access_token: '', token_type: 'Bearer', expires_in: 3600 })],
  })
  const store = fakeStore()
  const login = new DeviceLogin({ store, fetch, now: () => clock })
  await login.startLogin()
  clock += 5_000

  await assert.rejects(login.authStatus(), error => error.code === 'token_response_invalid')
  assert.equal(store.state.saved, null, 'nothing was written')
  const after = calls.filter(call => call.url === TOKEN_URL).length
  assert.equal(after, 1)

  // The spent code leaves no pending state, so a later check cannot re-poll it
  // and falls back to the stored session instead.
  clock += 60_000
  const later = await login.authStatus()
  assert.deepEqual(later, { configured: false, pending: false, authenticated: false, error: null })
  assert.equal(calls.filter(call => call.url === TOKEN_URL).length, after, 'no second token request')
})

test('cancel while a poll is in flight must not save the late answer', async () => {
  let clock = 1_000_000
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slow = async () => {
    await gate
    return json(200, { access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 })
  }
  const calls = []
  const fetch = async (url, init) => {
    calls.push(url)
    if (url === DEVICE_URL) return startOk()
    return slow()
  }
  const store = fakeStore()
  const login = new DeviceLogin({ store, fetch, now: () => clock })
  await login.startLogin()
  clock += 5_000

  const polling = login.authStatus()
  await new Promise(resolve => setTimeout(resolve, 5))
  login.cancelLogin()
  release()
  await assert.rejects(polling, error => ['superseded', 'transport_error'].includes(error.code))
  assert.equal(store.state.saved, null, 'a cancelled login writes nothing')
})

test('a stored session is reported as a boolean only, and bad URLs are refused', async () => {
  // A populated userinfo answer proves authentication; its fields are not copied.
  const { fetch } = transport({
    [USERINFO_URL]: [json(200, { sub: 'user-1', email: 'secret@example.com', picture: 'https://x/y.png' })],
  })
  const store = fakeStore({ access_token: 'access-live', refresh_token: 'refresh-live', expires_at: 9_999_999 })
  const login = new DeviceLogin({ store, fetch, now: () => 1_000_000 })
  const status = await login.authStatus()
  assert.deepEqual(status, { configured: true, pending: false, authenticated: true, error: null })
  assert.ok(!JSON.stringify(status).includes('secret@example.com'))

  // An empty object at 200 is not proof of an account.
  const empty = new DeviceLogin({ store, now: () => 1_000_000, fetch: async () => json(200, {}) })
  assert.equal((await empty.authStatus()).error, 'userinfo_invalid')

  // A verification URL off the issuer is refused at start.
  const offIssuer = new DeviceLogin({
    store: fakeStore(),
    now: () => 1_000_000,
    fetch: async () => json(200, {
      device_code: 'd', user_code: 'AB', verification_uri: 'https://evil.example/verify',
      expires_in: 900, interval: 5,
    }),
  })
  await assert.rejects(offIssuer.startLogin(), error => error.code === 'device_response_invalid')
})
