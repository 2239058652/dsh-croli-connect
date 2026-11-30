/**
 * Local regression tests for `src/private-session-store.mjs`.
 *
 * Each test owns a `mkdtemp` directory, writes a fake `auth.json` there, and
 * injects a `fetch` stub: no real issuer is contacted and no real token exists.
 * Every value is a literal fake and nothing is printed from a token.
 *
 * Five cases: a valid session with no request, a due renewal saved before it is
 * returned, two concurrent callers sharing one request, a failing renewal leaving
 * the marker behind, and an exclusive lock across store instances.
 * Three more cover signing out: the session and its markers are deleted, a store
 * with nothing stored answers without touching the disk, and the next login after
 * a deletion is not blocked by the old uncertain marker.
 *
 * Run: node --test scripts/private-session-store.test.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PrivateSessionStore } from '../src/private-session-store.mjs'

const ACCESS = 'FAKE-ACCESS-NOT-REAL'
const REFRESH = 'FAKE-REFRESH-NOT-REAL'
const NEXT_ACCESS = 'FAKE-ACCESS-ROTATED'
const NOW = 1_800_000_000_000

/** A temp dir holding one fake session; `remove()` only ever deletes it. */
function workspace({ expiresInSeconds = 3600 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'private-session-'))
  // Pretty-printed, exactly the shape the native writer produces: a raw-byte
  // digest comparison against `JSON.stringify` would see this as "changed".
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({
    access_token: ACCESS,
    refresh_token: REFRESH,
    expires_at: Math.floor(NOW / 1000) + expiresInSeconds,
    // An unknown field must survive a rewrite untouched.
    extra_client_field: 'preserve-me',
  }, null, 2), 'utf8')
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A fetch stub that answers the token endpoint with one rotated pair. */
function tokenFetch({ expiresIn = 3600, ok = true, hang = null } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') })
    if (hang !== null) await hang
    if (!ok) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
    return new Response(JSON.stringify({
      access_token: NEXT_ACCESS, refresh_token: 'FAKE-REFRESH-ROTATED', expires_in: expiresIn,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch, calls }
}

test('a session with more than five minutes left returns without any request', async () => {
  const space = workspace({ expiresInSeconds: 3600 })
  const stub = tokenFetch()
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: stub.fetch, now: () => NOW })
  try {
    const session = await store.getSession()
    assert.equal(session.access_token, ACCESS)
    assert.equal(session.refresh_token, REFRESH)
    assert.equal(stub.calls.length, 0, 'no network for a valid session')
  } finally {
    space.remove()
  }
})

test('a due session in a pretty-printed file is renewed and saved', async () => {
  const space = workspace({ expiresInSeconds: 120 })
  // The file on disk is indented; a byte comparison would refuse it.
  const original = readFileSync(join(space.dir, 'auth.json'), 'utf8')
  assert.match(original, /\n {2}"refresh_token"/u, 'the fixture really is pretty-printed')
  const stub = tokenFetch({ expiresIn: 3600 })
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: stub.fetch, now: () => NOW })
  try {
    const session = await store.getSession()
    assert.equal(session.access_token, NEXT_ACCESS)
    assert.equal(stub.calls.length, 1)
    // The grant carries the refresh token, never the access token.
    assert.match(stub.calls[0].body, /grant_type=refresh_token/u)
    assert.ok(!stub.calls[0].body.includes(ACCESS))

    // Already on disk: reading the file must show the rotated pair.
    const onDisk = JSON.parse(readFileSync(join(space.dir, 'auth.json'), 'utf8'))
    assert.equal(onDisk.access_token, NEXT_ACCESS)
    assert.equal(onDisk.refresh_token, 'FAKE-REFRESH-ROTATED')
    assert.equal(onDisk.extra_client_field, 'preserve-me', 'unknown fields survive')
    assert.equal(onDisk.expires_at, Math.floor(NOW / 1000) + 3600)
    assert.equal(existsSync(join(space.dir, 'auth-session.pending')), false, 'the marker is cleared on success')
    assert.equal(existsSync(join(space.dir, 'auth-session.lock')), false, 'the lock is released')
  } finally {
    space.remove()
  }
})

test('two concurrent callers on one store share a single request', async () => {
  const space = workspace({ expiresInSeconds: 120 })
  const stub = tokenFetch({ expiresIn: 3600 })
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: stub.fetch, now: () => NOW })
  try {
    const [first, second] = await Promise.all([store.getSession(), store.getSession()])
    assert.equal(first.access_token, NEXT_ACCESS)
    assert.equal(second.access_token, NEXT_ACCESS)
    assert.equal(stub.calls.length, 1, 'single-flight renewal')
  } finally {
    space.remove()
  }
})

test('a failed renewal leaves the marker and refuses to replay the token', async () => {
  const space = workspace({ expiresInSeconds: 120 })
  const failing = tokenFetch({ ok: false })
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: failing.fetch, now: () => NOW })
  try {
    await assert.rejects(store.getSession(), error => error.code === 'refresh_rejected')
    assert.equal(failing.calls.length, 1)
    assert.equal(existsSync(join(space.dir, 'auth-session.pending')), true, 'the uncertain marker stays')

    // A second attempt must refuse locally, without another request.
    const a = new PrivateSessionStore({ dataDir: space.dir, fetch: failing.fetch, now: () => NOW })
    await assert.rejects(a.getSession(), error => error.code === 'refresh_unconfirmed')
    assert.equal(failing.calls.length, 1, 'no replay of a possibly-rotated token')
  } finally {
    space.remove()
  }
})

test('a second store instance finds the lock held and never steals it', async () => {
  const space = workspace({ expiresInSeconds: 120 })
  let release
  const held = new Promise(done => { release = done })
  const slow = tokenFetch({ expiresIn: 3600, hang: held })
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: slow.fetch, now: () => NOW })
  const other = new PrivateSessionStore({ dataDir: space.dir, fetch: slow.fetch, now: () => NOW })
  try {
    const pending = store.getSession()
    // Wait until the first renewal is genuinely in flight and holding the lock.
    while (slow.calls.length === 0) await new Promise(done => setTimeout(done, 5))
    await assert.rejects(other.getSession(), error => error.code === 'refresh_locked')
    release()
    const session = await pending
    assert.equal(session.access_token, NEXT_ACCESS)
    assert.equal(slow.calls.length, 1, 'the loser never issued a request')

    // A first login can arrive before the data directory exists: saveLogin
    // creates it itself, while the constructor stays inert.
    const freshDir = join(space.dir, 'nested', 'first-login')
    const login = new PrivateSessionStore({ dataDir: freshDir, fetch: slow.fetch, now: () => NOW })
    const saved = await login.saveLogin({
      access_token: 'FAKE-LOGIN-ACCESS', refresh_token: 'FAKE-LOGIN-REFRESH',
      expires_at: Math.floor(NOW / 1000) + 3600,
    })
    assert.deepEqual(saved, { saved: true })
    assert.equal(JSON.parse(readFileSync(join(freshDir, 'auth.json'), 'utf8')).access_token, 'FAKE-LOGIN-ACCESS')
    assert.equal(slow.calls.length, 1, 'a login never contacts the token endpoint')
  } finally {
    space.remove()
  }
})

test('clearLogin deletes the session and every marker it owns', () => {
  const space = workspace({ expiresInSeconds: 3600 })
  // Leave an uncertain-rotation marker behind, as a failed renewal would.
  writeFileSync(join(space.dir, 'auth-session.pending'), JSON.stringify({ startedAt: NOW }), 'utf8')
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: tokenFetch().fetch, now: () => NOW })
  try {
    assert.deepEqual(store.clearLogin(), { cleared: true })
    assert.equal(existsSync(join(space.dir, 'auth.json')), false, 'the session is gone')
    assert.equal(
      existsSync(join(space.dir, 'auth-session.pending')),
      false,
      'the marker must go too: left behind it would block the next sign-in with refresh_unconfirmed',
    )
    assert.equal(existsSync(join(space.dir, 'auth-session.lock')), false, 'the lock is released')
    // The store now reports an absent session, exactly like a fresh machine.
    assert.throws(() => store.read(), error => error.code === 'session_absent')
  } finally {
    space.remove()
  }
})

test('clearLogin on a machine that never signed in is a no-op, not an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'private-session-empty-'))
  const store = new PrivateSessionStore({ dataDir: dir, fetch: tokenFetch().fetch, now: () => NOW })
  try {
    assert.deepEqual(store.clearLogin(), { cleared: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a login right after a logout is not blocked by an old marker', async () => {
  const space = workspace({ expiresInSeconds: 3600 })
  writeFileSync(join(space.dir, 'auth-session.pending'), JSON.stringify({ startedAt: NOW }), 'utf8')
  const stub = tokenFetch({ expiresIn: 3600 })
  const store = new PrivateSessionStore({ dataDir: space.dir, fetch: stub.fetch, now: () => NOW })
  try {
    store.clearLogin()
    // The next sign-in must succeed; `saveLogin` also clears a marker defensively,
    // but only `clearLogin` is what removes the one the user never resolved.
    const saved = await store.saveLogin({
      access_token: 'FAKE-SECOND-ACCOUNT-ACCESS',
      refresh_token: 'FAKE-SECOND-ACCOUNT-REFRESH',
      expires_at: Math.floor(NOW / 1000) + 3600,
    })
    assert.deepEqual(saved, { saved: true })
    assert.equal(store.read().access_token, 'FAKE-SECOND-ACCOUNT-ACCESS')
    assert.equal(existsSync(join(space.dir, 'auth-session.pending')), false)
  } finally {
    space.remove()
  }
})
