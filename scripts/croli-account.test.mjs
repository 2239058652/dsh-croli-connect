// Every request and identity is a local fixture; no files, sockets, or live account.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CroliAccount, CroliAccountError } from '../src/croli-account.mjs'

const TOKEN = 'fixture.access.signature'
const PRIVATE = 'fixture-private-value'
const ROOT = 'https://ds.croli.net/credits/v1/'
const identityProvider = async () => ({ accessToken: TOKEN })
const json = value => new Response(JSON.stringify(value), { status: 200 })
const task = (extra = {}) => ({ id: 'daily-checkin', eventKey: 'checkin', progress: 0, target: 1, ...extra })
const home = (...tasks) => ({ programs: [{ tasks }] })

function expectCode(code, status = null) {
  return error => {
    assert.ok(error instanceof CroliAccountError)
    assert.equal(error.code, code)
    assert.equal(error.status, status)
    const rendered = `${String(error)} ${JSON.stringify(error)}`
    assert.ok(!rendered.includes(TOKEN), 'bearer is not in errors')
    assert.ok(!rendered.includes(PRIVATE), 'upstream details are not in errors')
    assert.ok(!rendered.includes('https://'), 'errors contain no endpoint')
    assert.equal(error.cause, undefined)
    return true
  }
}

test('numeric and string task ids are both accepted and echoed back unchanged', async () => {
  const numeric = new CroliAccount({ identityProvider, fetch: async (_, init) => {
    if (init.method === 'GET') return json({ programs: [{ tasks: [{ id: 42, eventKey: 'checkin', progress: 0, target: 1 }] }] })
    return json({ creditsAwarded: 5 })
  } })
  assert.deepEqual(await numeric.getCheckinTasks(), {
    tasks: [{ id: 42, progress: 0, target: 1, checkedIn: false, available: true }],
  })
  assert.deepEqual(await numeric.checkIn(42), { creditsAwarded: 5 })

  // A number and its string form are different tasks: the id is never coerced.
  const mixed = new CroliAccount({ identityProvider, fetch: async () => json({ programs: [{ tasks: [
    { id: 1, eventKey: 'checkin', progress: 0, target: 1 },
    { id: '1', eventKey: 'checkin', progress: 0, target: 1 },
  ] }] }) })
  assert.deepEqual((await mixed.getCheckinTasks()).tasks.map(task => task.id), [1, '1'])
})

test('a string task id is still refused against a numeric one and never POSTs', async () => {
  const calls = []
  const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
    calls.push(init.method)
    return json({ programs: [{ tasks: [{ id: 42, eventKey: 'checkin', progress: 0, target: 1 }] }] })
  } })
  await assert.rejects(client.checkIn('42'), expectCode('unknown_checkin_task'))
  assert.deepEqual(calls, ['GET'])
})

test('construction performs no I/O; balance returns only validated numeric and time fields', async () => {
  let identities = 0
  const calls = []
  const client = new CroliAccount({
    identityProvider: async () => { identities += 1; return { accessToken: TOKEN } },
    fetch: async (url, init) => {
      calls.push({ url, init })
      return json({ balance: 0, email: PRIVATE, token: PRIVATE, trial: {
        active: true, remainingCredits: 1200, nextResetAt: '2026-11-30T00:00:00+08:00', secret: PRIVATE,
      } })
    },
  })
  assert.equal(identities, 0)
  assert.equal(calls.length, 0)
  assert.deepEqual(await client.getBalance(), {
    balance: 0, trial: { active: true, remainingCredits: 1200, nextResetAt: '2026-11-29T16:00:00.000Z' },
  })
  assert.equal(identities, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${ROOT}account/balance`)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.body, undefined)
})

test('missing or malformed balance is never made into a zero', async () => {
  for (const value of [{}, { balance: null }, { balance: '12' }, { balance: 1, trial: { active: PRIVATE } },
    { balance: 1, trial: { active: true, nextResetAt: PRIVATE } }]) {
    const client = new CroliAccount({ identityProvider, fetch: async () => json(value) })
    await assert.rejects(client.getBalance(), expectCode('invalid_response'))
  }
  const client = new CroliAccount({ identityProvider, fetch: async () => json({ balance: 5 }) })
  assert.deepEqual(await client.getBalance(), {
    balance: 5, trial: { active: false, remainingCredits: null, nextResetAt: null },
  })
})

test('task discovery includes only check-in tasks and safe fields', async () => {
  const client = new CroliAccount({ identityProvider, fetch: async (url, init) => {
    assert.equal(url, `${ROOT}ops/home`)
    assert.equal(init.method, 'GET')
    return json(home(task({ label: PRIVATE, ui: { url: PRIVATE } }),
      task({ id: 'done', progress: 1 }), task({ id: 'old', isPastPeriod: true }),
      { id: PRIVATE, eventKey: 'model_use', metadata: PRIVATE }))
  } })
  assert.deepEqual(await client.getCheckinTasks(), { tasks: [
    { id: 'daily-checkin', progress: 0, target: 1, checkedIn: false, available: true },
    { id: 'done', progress: 1, target: 1, checkedIn: true, available: false },
    { id: 'old', progress: 0, target: 1, checkedIn: false, available: false },
  ] })
})

test('check-in checks the current task before exactly one POST and returns only awarded credits', async () => {
  const calls = []
  let identities = 0
  const client = new CroliAccount({
    identityProvider: async () => { identities += 1; return { accessToken: TOKEN } },
    fetch: async (url, init) => {
      calls.push({ url, init })
      return init.method === 'GET' ? json(home(task())) : json({ creditsAwarded: 40, user: PRIVATE })
    },
  })
  assert.deepEqual(await client.checkIn('daily-checkin'), { creditsAwarded: 40 })
  assert.equal(identities, 1, 'the same identity is used for validation and action')
  assert.deepEqual(calls.map(call => [call.url, call.init.method]), [
    [`${ROOT}ops/home`, 'GET'], [`${ROOT}ops/checkin`, 'POST'],
  ])
  assert.deepEqual(JSON.parse(calls[1].init.body), { taskId: 'daily-checkin' })
  assert.equal(calls[1].init.headers['content-type'], 'application/json')
  for (const { init } of calls) {
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(init.redirect, 'error')
    assert.ok(!Object.keys(init.headers).some(key => key.startsWith('x-croli-')))
  }
})

test('no check-in task, completed tasks, and unavailable tasks never POST', async () => {
  const cases = [
    [home(), 'unknown_checkin_task'],
    [home({ id: 'daily-checkin', eventKey: 'model_use' }), 'unknown_checkin_task'],
    [home(task({ progress: 1 })), 'already_checked_in'],
    [home(task({ status: 'claimed' })), 'already_checked_in'],
    [home(task({ isPastPeriod: true })), 'checkin_unavailable'],
    [home(task({ status: 'pending_verification' })), 'checkin_unavailable'],
  ]
  for (const [answer, code] of cases) {
    const calls = []
    const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
      calls.push(init.method)
      return json(answer)
    } })
    await assert.rejects(client.checkIn('daily-checkin'), expectCode(code))
    assert.deepEqual(calls, ['GET'])
  }
  const client = new CroliAccount({ identityProvider, fetch: async () => json({ programs: [] }) })
  assert.deepEqual(await client.getCheckinTasks(), { tasks: [] })
})

test('invalid task IDs and identities fail before HTTP; provider exceptions are redacted', async () => {
  let requests = 0
  const fetch = async () => { requests += 1; throw new Error(PRIVATE) }
  const client = new CroliAccount({ identityProvider, fetch })
  for (const id of ['', '../balance', PRIVATE.repeat(15), '\n', -1, 1.5, Number.NaN, null, undefined]) {
    await assert.rejects(client.checkIn(id), expectCode('invalid_task'))
  }
  const missing = new CroliAccount({ fetch, identityProvider: async () => ({ accessToken: 'csk_fixture' }) })
  await assert.rejects(missing.getBalance(), expectCode('identity_required'))
  const failure = new CroliAccount({ fetch, identityProvider: async () => { throw new Error(PRIVATE) } })
  await assert.rejects(failure.getBalance(), expectCode('identity_unavailable'))
  assert.equal(requests, 0)
})

test('HTTP and network failures are fixed, redacted, and never retried; redirects are forbidden', async () => {
  for (const [status, code] of [[401, 'unauthorized'], [403, 'unauthorized'], [500, 'http_error'], [302, 'http_error']]) {
    let calls = 0
    const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
      calls += 1
      assert.equal(init.redirect, 'error')
      return new Response(PRIVATE, { status })
    } })
    await assert.rejects(client.getBalance(), expectCode(code, status))
    assert.equal(calls, 1)
  }
  const network = new CroliAccount({ identityProvider, fetch: async () => { throw new Error(PRIVATE) } })
  await assert.rejects(network.getBalance(), expectCode('transport_error'))
  const redirect = new CroliAccount({ identityProvider, fetch: async () => ({ redirected: true, status: 200 }) })
  await assert.rejects(redirect.getBalance(), expectCode('redirect_rejected'))
})

test('request deadline aborts transport and body reads without exposing their errors', async () => {
  for (const bodyStage of [false, true]) {
    let calls = 0
    const client = new CroliAccount({ identityProvider, timeoutMs: 5, fetch: async (_, init) => {
      calls += 1
      if (!bodyStage) return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error(PRIVATE)), { once: true })
      })
      return new Response(new ReadableStream({ start(controller) {
        init.signal.addEventListener('abort', () => controller.error(new Error(PRIVATE)), { once: true })
      } }))
    } })
    await assert.rejects(client.getBalance(), expectCode('timeout'))
    assert.equal(calls, 1)
  }
})

test('large, malformed, and duplicate-task responses are rejected with no arbitrary fields', async () => {
  let pushed = 0
  const client = new CroliAccount({ identityProvider, fetch: async () => new Response(new ReadableStream({
    pull(controller) { pushed += 1; controller.enqueue(new Uint8Array(65_536)) },
  })) })
  await assert.rejects(client.getBalance(), expectCode('response_too_large'))
  assert.ok(pushed < 8)
  for (const payload of [{}, home(task(), task()), home(task({ id: PRIVATE.repeat(15) })), home(task({ target: 0 }))]) {
    const invalid = new CroliAccount({ identityProvider, fetch: async () => json(payload) })
    await assert.rejects(invalid.getCheckinTasks(), expectCode('invalid_response'))
  }
  const malformed = new CroliAccount({ identityProvider, fetch: async () => new Response(PRIVATE) })
  await assert.rejects(malformed.getBalance(), expectCode('invalid_response'))
})

test('concurrent check-in cannot send a duplicate action; a failed action is not retried', async () => {
  let release
  let posts = 0
  const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
    if (init.method === 'GET') return new Promise(resolve => { release = () => resolve(json(home(task()))) })
    posts += 1
    throw new Error(PRIVATE)
  } })
  const pending = client.checkIn('daily-checkin')
  await assert.rejects(client.checkIn('daily-checkin'), expectCode('checkin_busy'))
  release()
  await assert.rejects(pending, expectCode('transport_error'))
  assert.equal(posts, 1)
})
