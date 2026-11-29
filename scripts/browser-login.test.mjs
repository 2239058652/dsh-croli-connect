/**
 * Local regression tests for `src/browser-login.mjs`.
 *
 * A REAL loopback listener is used (that is the thing under test), while the
 * token endpoint is a fake `fetch` injected here. The authorize URL is never
 * opened: the test reads it, extracts `state`, and drives the callback itself.
 * No account, credential, or external host is involved.
 *
 * Five cases: wrong state consumes nothing; a valid callback exchanges once and
 * saves; a repeated callback never exchanges again; a cancel during the exchange
 * saves nothing; and construction is inert.
 *
 * Run: node --test scripts/browser-login.test.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { BrowserLogin } from '../src/browser-login.mjs'

const NOW = 1_800_000_000_000

/** A store that records what it was asked to save. */
function fakeStore() {
  const saves = []
  return { saves, async saveLogin(session) { saves.push(session); return { saved: true } } }
}

/** One successful exchange response; `hang` delays it for the cancel case. */
function tokenFetch({ expiresIn = 3600, hang = null, ok = true } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') })
    if (hang !== null) await hang
    if (!ok) return new Response('{}', { status: 400 })
    return new Response(JSON.stringify({
      access_token: 'FAKE-ACCESS', refresh_token: 'FAKE-REFRESH', expires_in: expiresIn,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch, calls }
}

/** Read the authorize URL for its state and redirect_uri. */
function flowOf(url) {
  const parsed = new URL(url)
  assert.equal(parsed.origin + parsed.pathname, 'https://clerk.croli.net/oauth/authorize')
  const redirect = parsed.searchParams.get('redirect_uri')
  return {
    parsed,
    state: parsed.searchParams.get('state'),
    redirect,
    challenge: parsed.searchParams.get('code_challenge'),
  }
}

/** Hit the real loopback callback. */
async function hit(redirect, query) {
  return fetch(`${redirect}?${query}`, {
    headers: { host: new URL(redirect).host },
  })
}

test('the authorize URL carries PKCE S256 and no openid scope', async () => {
  const login = new BrowserLogin({ store: fakeStore(), fetch: tokenFetch().fetch, now: () => NOW })
  try {
    const { authorizationUrl } = await login.startLogin()
    const { parsed, state, redirect, challenge } = flowOf(authorizationUrl)
    assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/u)
    assert.equal(parsed.searchParams.get('response_type'), 'code')
    assert.equal(parsed.searchParams.get('client_id'), 'znV4SkcUsY1AektQ')
    assert.equal(parsed.searchParams.get('scope'), 'profile email offline_access')
    assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(parsed.searchParams.get('response_mode'), 'query')
    assert.ok(!parsed.searchParams.get('scope').includes('openid'))
    assert.match(state, /^[A-Za-z0-9_-]{43}$/u)
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/u)
    // Nothing about the port or the verifier appears in authStatus.
    const status = await login.authStatus()
    assert.deepEqual(status, { configured: true, pending: true, authenticated: false, error: null })
    assert.ok(!JSON.stringify(status).includes(redirect))
  } finally {
    await login.dispose()
  }
})

test('a wrong state is refused and consumes nothing', async () => {
  const store = fakeStore()
  const stub = tokenFetch()
  const login = new BrowserLogin({ store, fetch: stub.fetch, now: () => NOW })
  try {
    const { authorizationUrl } = await login.startLogin()
    const { redirect, state } = flowOf(authorizationUrl)
    const wrong = await hit(redirect, 'code=abc&state=wrong-state')
    assert.equal(wrong.status, 400)
    assert.equal(stub.calls.length, 0, 'no exchange for a wrong state')
    assert.equal(store.saves.length, 0)

    // The real state still works afterwards.
    const good = await hit(redirect, `code=the-code&state=${state}`)
    assert.equal(good.status, 200)
    assert.equal(stub.calls.length, 1, 'the flow survived a wrong-state callback')
  } finally {
    await login.dispose()
  }
})

test('a valid callback exchanges once with the S256 verifier and saves', async () => {
  const store = fakeStore()
  const stub = tokenFetch()
  const login = new BrowserLogin({ store, fetch: stub.fetch, now: () => NOW })
  try {
    const { authorizationUrl } = await login.startLogin()
    const { redirect, state, challenge } = flowOf(authorizationUrl)
    const response = await hit(redirect, `code=the-code&state=${state}`)
    assert.equal(response.status, 200)
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].url, 'https://clerk.croli.net/oauth/token')

    const form = new URLSearchParams(stub.calls[0].body)
    assert.equal(form.get('grant_type'), 'authorization_code')
    assert.equal(form.get('client_id'), 'znV4SkcUsY1AektQ')
    assert.equal(form.get('code'), 'the-code')
    assert.equal(form.get('redirect_uri'), redirect)
    // The verifier in the form hashes to the challenge the browser saw.
    const verifier = form.get('code_verifier')
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/u)
    assert.equal(createHash('sha256').update(verifier, 'utf8').digest('base64url'), challenge)
    assert.equal(form.has('client_secret'), false)

    assert.equal(store.saves.length, 1)
    assert.deepEqual(store.saves[0], {
      access_token: 'FAKE-ACCESS', refresh_token: 'FAKE-REFRESH',
      expires_at: Math.floor(NOW / 1000) + 3600,
    })
    // A consumed flow reports no pending state.
    const status = await login.authStatus()
    assert.equal(status.pending, false)
  } finally {
    await login.dispose()
  }
})

test('a repeated callback never exchanges a second time', async () => {
  const store = fakeStore()
  const stub = tokenFetch()
  const login = new BrowserLogin({ store, fetch: stub.fetch, now: () => NOW })
  try {
    const { authorizationUrl } = await login.startLogin()
    const { redirect, state } = flowOf(authorizationUrl)
    assert.equal((await hit(redirect, `code=the-code&state=${state}`)).status, 200)
    // The listener is already closed; a second attempt cannot reach it, and if
    // it somehow did the pending state is gone. Either way: one exchange.
    await assert.rejects(hit(redirect, `code=the-code&state=${state}`))
    assert.equal(stub.calls.length, 1)
    assert.equal(store.saves.length, 1)
  } finally {
    await login.dispose()
  }
})

test('an in-flight exchange blocks a new login, keeps status pending, and a cancel saves nothing', async () => {
  const store = fakeStore()
  let release
  const held = new Promise(done => { release = done })
  const stub = tokenFetch({ hang: held })
  const login = new BrowserLogin({ store, fetch: stub.fetch, now: () => NOW })

  // Construction performed no I/O: no listener yet, and status is not pending.
  assert.deepEqual(await login.authStatus(), { configured: false, pending: false, authenticated: false, error: null })

  let pending
  try {
    const { authorizationUrl } = await login.startLogin()
    const { redirect, state } = flowOf(authorizationUrl)
    pending = hit(redirect, `code=the-code&state=${state}`).catch(() => null)
    // Wait until the exchange is genuinely in flight.
    while (stub.calls.length === 0) await new Promise(done => setTimeout(done, 5))

    // The pending state is consumed, but the exchange still owns the listener:
    // a second start must be refused, and status must not report the old account.
    await assert.rejects(login.startLogin(), error => error.code === 'login_in_progress')
    assert.deepEqual(await login.authStatus(), {
      configured: true, pending: true, authenticated: false, error: null,
    })

    await login.cancel()
    release()
    const response = await pending
    assert.ok(response === null || response.status === 409 || response.status === 502)
    assert.equal(store.saves.length, 0, 'a late token response is never saved')
    // A cancel clears the terminal label, so a fresh attempt is not poisoned.
    assert.deepEqual(await login.authStatus(), {
      configured: false, pending: false, authenticated: false, error: null,
    })
  } finally {
    await login.dispose()
    release()
  }
})
