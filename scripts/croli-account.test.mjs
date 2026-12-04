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

// ── behaviour tasks: the programs that replaced `checkin` ────────────────────
// Live shape observed 2026-12-04: no `checkin` event at all, two behaviour
// programs, and progress that does not move on its own.

const program = (tasks, extra = {}) => ({ programs: [{ id: 2, key: 'daily-first-chat', tasks }], claimableCount: 0, ...extra })
const chatTask = (extra = {}) => ({
  id: 2, key: 'daily-first-chat', name: '每日首次对话', eventKey: 'agent_turn_completed',
  periodUnit: 'daily', periodKey: '2026-12-04', progress: 0, reportedProgress: 0, target: 1,
  status: 'in_progress', claimMode: 'auto',
  milestones: [{ index: 0, count: 1, credits: 200, status: 'locked' }],
  ...extra,
})

test('getTasks describes behaviour programs instead of hiding them', async () => {
  // The bug this replaces: `getCheckinTasks` filters on `eventKey === 'checkin'`,
  // so a live account with only behaviour programs reported an empty list and the
  // card looked broken.
  const client = new CroliAccount({ identityProvider, fetch: async () => json(program([
    chatTask(),
    { id: 4, key: 'import-sessions', name: '导入本地会话', eventKey: 'conversations_imported',
      periodUnit: 'once', periodKey: 'all', progress: 0, target: 1, status: 'in_progress',
      milestones: [{ index: 0, count: 1, credits: 100, status: 'locked' }] },
  ])) })
  const { tasks } = await client.getTasks()
  assert.equal(tasks.length, 2)
  assert.deepEqual(tasks.map(t => t.eventKey), ['agent_turn_completed', 'conversations_imported'])
  assert.deepEqual(tasks.map(t => t.rewardCredits), [200, 100])
  assert.equal(tasks[0].settled, false, 'locked is not settled')
  assert.equal(tasks[0].name, '每日首次对话')
})

test('a settled milestone is reported as done even when progress was reset', async () => {
  const client = new CroliAccount({ identityProvider, fetch: async () => json(program([
    chatTask({ progress: 0, status: 'claimed', milestones: [{ index: 0, count: 1, credits: 200, status: 'claimed' }] }),
  ])) })
  const [row] = (await client.getTasks()).tasks
  assert.equal(row.settled, true)
  assert.equal(row.rewardCredits, 200)
})

test('getTasks skips a malformed entry instead of failing the whole list', async () => {
  // Display data must degrade: one odd task cannot turn the account into an error.
  const client = new CroliAccount({ identityProvider, fetch: async () => json(program([
    chatTask(),
    { id: 9, eventKey: '', progress: 0, target: 1 },
    { id: 10, eventKey: 'x', progress: 'nope', target: 1 },
    null,
  ])) })
  const { tasks } = await client.getTasks()
  assert.deepEqual(tasks.map(t => t.id), [2], 'only the well-formed task survives')
})

test('reportConversation posts an idempotent event and banks a claimable reward', async () => {
  const calls = []
  let reads = 0
  const client = new CroliAccount({ identityProvider, fetch: async (url, init) => {
    calls.push({ method: init.method, url, body: init.body })
    if (init.method === 'GET') {
      reads += 1
      // read 1: not done. read 2: claimable. read 3: claimed.
      if (reads === 1) return json(program([chatTask()]))
      if (reads === 2) return json(program([chatTask({ status: 'claimable' })]))
      return json(program([chatTask({ progress: 1, status: 'claimed', milestones: [{ index: 0, count: 1, credits: 200, status: 'claimed' }] })]))
    }
    if (url.includes('/ops/events')) return json({ ok: true })
    if (url.includes('/claim')) return json({ ok: true })
    return json({})
  } })
  const result = await client.reportConversation({ model: 'DeepSeek-V4.1-Flash' })
  assert.equal(result.status, 'claimed')
  assert.equal(result.credit, 200)

  const event = calls.find(c => c.url.includes('/ops/events'))
  assert.ok(event !== undefined, 'the event really was reported')
  const payload = JSON.parse(event.body)
  assert.equal(payload.eventKey, 'agent_turn_completed')
  assert.equal(payload.metadata.model, 'DeepSeek-V4.1-Flash')
  assert.ok(payload.eventId.startsWith('dsh-croli-'))
  assert.ok(!payload.eventId.includes(TOKEN), 'the event id never carries the token')
  assert.ok(calls.some(c => c.url.includes('/ops/tasks/2/claim')), 'a claimable milestone is claimed')
})

test('the event id is stable for one account and period, so a second turn cannot double-count', async () => {
  const ids = []
  const client = new CroliAccount({ identityProvider, fetch: async (url, init) => {
    if (init.method === 'POST' && url.includes('/ops/events')) {
      ids.push(JSON.parse(init.body).eventId)
      return json({ ok: true })
    }
    return json(program([chatTask()]))
  } })
  await client.reportConversation({ model: 'a' })
  await client.reportConversation({ model: 'b' })
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1], 'same account + period must produce the same id')
})

test('a rotated access token does not change the event id', async () => {
  // Clerk access tokens are renewed roughly hourly. If the id were derived from
  // the token, the same day's second report would look like a new event to the
  // service, and the reward could be counted twice.
  const ids = []
  let current = TOKEN
  const client = new CroliAccount({
    // Each call hands out a fresh token, exactly like a renewal would.
    identityProvider: async () => ({ accessToken: current }),
    fetch: async (url, init) => {
      if (init.method === 'POST' && url.includes('/ops/events')) {
        ids.push(JSON.parse(init.body).eventId)
        current = `rotated.${ids.length}.signature`
        return json({ ok: true })
      }
      return json(program([chatTask()]))
    },
  })
  await client.reportConversation({ model: 'x' })
  await client.reportConversation({ model: 'x' })
  assert.equal(ids.length, 2)
  assert.equal(ids[0], ids[1], 'the id must survive a token renewal')
  // A token that cannot be decoded must not put a credential hash on the wire.
  assert.ok(!ids[0].includes(TOKEN))
})

test('an undecodable token yields a constant account key, never the token itself', async () => {
  // `TOKEN` is `fixture.access.signature`, whose middle segment is not base64 JSON,
  // so the subject cannot be read — the fallback must not hash the credential.
  const ids = []
  let n = 0
  const client = new CroliAccount({
    identityProvider: async () => ({ accessToken: `${TOKEN}${++n}` }),
    fetch: async (url, init) => {
      if (init.method === 'POST' && url.includes('/ops/events')) {
        ids.push(JSON.parse(init.body).eventId)
        return json({ ok: true })
      }
      return json(program([chatTask()]))
    },
  })
  await client.reportConversation()
  await client.reportConversation()
  assert.equal(ids[0], ids[1], 'a different token still yields the same id')
})

test('a settled task is not reported again, and nothing is POSTed', async () => {
  let posts = 0
  const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
    if (init.method !== 'GET') posts += 1
    return json(program([chatTask({ progress: 1, status: 'claimed' })]))
  } })
  const result = await client.reportConversation()
  assert.equal(result.status, 'done')
  assert.equal(posts, 0, 'an already-credited day never touches the write routes')
})

test('an account with no behaviour task is ineligible and never POSTs', async () => {
  let posts = 0
  const client = new CroliAccount({ identityProvider, fetch: async (_, init) => {
    if (init.method !== 'GET') posts += 1
    return json(home(task()))
  } })
  const result = await client.reportConversation()
  assert.equal(result.status, 'ineligible')
  assert.equal(posts, 0)
})

test('a reporting failure is returned, never thrown: the answer already arrived', async () => {
  // Crediting must not be able to fail a conversation the user already has.
  const client = new CroliAccount({ identityProvider, fetch: async (url, init) => {
    if (init.method === 'GET') return json(program([chatTask()]))
    throw new Error(PRIVATE)
  } })
  const result = await client.reportConversation()
  assert.equal(result.status, 'failed')
  assert.equal(result.credit, 0)
  assert.ok(!JSON.stringify(result).includes(PRIVATE), 'no upstream detail leaks into the result')
})

test('a claim that is not offerable is left alone', async () => {
  // `reported` but not `claimable`: the service did not move it, so no claim is sent.
  let claims = 0
  const client = new CroliAccount({ identityProvider, fetch: async (url, init) => {
    if (init.method === 'GET') return json(program([chatTask({ status: 'in_progress', progress: 1 })]))
    if (url.includes('/claim')) claims += 1
    return json({ ok: true })
  } })
  const result = await client.reportConversation()
  assert.equal(result.status, 'reported')
  assert.equal(claims, 0)
})

// ── invites ─────────────────────────────────────────────────────────────────
// Read-only in every path: `rotate: false` is the official "read or create once"
// form, and the history is a plain GET. Live shape observed 2026-12-04.

const INVITE_CODE = Object.freeze({ inviteCode: 'IZNKVWLYAT', inviterRewardCredits: 1000, inviteeRewardCredits: 500 })
const INVITE_LIST = Object.freeze({
  items: [
    { id: 2721, rewardCredits: null, status: 'pending', createdAt: '2026-12-02T05:34:57.414227Z',
      completedAt: null, inviteeDisplay: '兴 韩', rewardWithheld: null },
    { id: 1232, rewardCredits: 2500, status: 'completed', createdAt: '2026-11-28T04:43:17.444125Z',
      completedAt: '2026-11-28T04:44:12.772727Z', inviteeDisplay: null, rewardWithheld: null },
  ],
  hasMore: false, completedCount: 1, totalRewardCredits: 2500,
})

function inviteFetch({ code = INVITE_CODE, list = INVITE_LIST, codeStatus = 200, listStatus = 200 } = {}) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body })
    if (url.includes('/invite/code')) {
      if (codeStatus !== 200) return new Response('{"error":"nope"}', { status: codeStatus })
      return json(code)
    }
    if (url.includes('/invite/list')) {
      if (listStatus !== 200) return new Response('{"error":"nope"}', { status: listStatus })
      return json(list)
    }
    return json({})
  }
  return { fetch, calls }
}

test('invites are read with rotate:false and never with rotate:true', async () => {
  const { fetch, calls } = inviteFetch()
  const client = new CroliAccount({ identityProvider, fetch })
  const result = await client.getInvites()

  assert.equal(result.code, 'IZNKVWLYAT')
  assert.equal(result.url, 'https://www.croli.net/invite/?code=IZNKVWLYAT')
  assert.equal(result.inviterRewardCredits, 1000)

  const codeCall = calls.find(c => c.url.includes('/invite/code'))
  assert.equal(codeCall.method, 'POST', 'the code route is a POST')
  assert.deepEqual(JSON.parse(codeCall.body), { rotate: false }, 'never rotate the shared code')
  const listCall = calls.find(c => c.url.includes('/invite/list'))
  assert.equal(listCall.method, 'GET', 'the history is read-only')
})

test('a pending invite keeps its raw status, which is the reason no reward arrived', async () => {
  const client = new CroliAccount({ identityProvider, fetch: inviteFetch().fetch })
  const { items, completedCount, totalRewardCredits } = await client.getInvites()
  assert.equal(items.length, 2)
  assert.equal(completedCount, 1)
  assert.equal(totalRewardCredits, 2500)

  const pending = items.find(x => x.id === 2721)
  assert.equal(pending.status, 'pending', 'the upstream enum is preserved, never prettified')
  assert.equal(pending.rewardCredits, null, 'null means not yet paid, not zero')
  assert.equal(pending.completedAt, null)
  assert.equal(pending.withheld, false, 'a null rewardWithheld is not a withheld reward')

  const paid = items.find(x => x.id === 1232)
  assert.equal(paid.status, 'completed')
  assert.equal(paid.rewardCredits, 2500)
  assert.ok(paid.completedAt !== null)
  assert.equal(paid.invitee, '', 'a missing display name becomes empty, not the string null')
})

test('one failed half does not empty the other, and the failure is a code', async () => {
  // Card shows a code even if the history blipped, and vice versa.
  const listDown = new CroliAccount({ identityProvider, fetch: inviteFetch({ listStatus: 500 }).fetch })
  const a = await listDown.getInvites()
  assert.equal(a.code, 'IZNKVWLYAT', 'the code survives')
  assert.equal(a.listError, 'http_error')
  assert.deepEqual(a.items, [])
  assert.equal(a.codeError, null)

  const codeDown = new CroliAccount({ identityProvider, fetch: inviteFetch({ codeStatus: 500 }).fetch })
  const b = await codeDown.getInvites()
  assert.equal(b.code, '', 'no code this time')
  assert.equal(b.codeError, 'http_error')
  assert.equal(b.items.length, 2, 'the history survives')
})

test('both halves failing propagates instead of showing an empty panel', async () => {
  const client = new CroliAccount({
    identityProvider,
    fetch: inviteFetch({ codeStatus: 500, listStatus: 500 }).fetch,
  })
  await assert.rejects(client.getInvites(), expectCode('http_error', 500))
})

test('a malformed invite row is dropped and a hostile code is refused', async () => {
  const client = new CroliAccount({
    identityProvider,
    fetch: inviteFetch({
      list: { items: [{ id: 1, status: 'pending' }, { id: null }, null, 'x'], hasMore: false },
    }).fetch,
  })
  const result = await client.getInvites()
  assert.deepEqual(result.items.map(x => x.id), [1], 'only the well-formed row survives')

  // A code goes into a shareable URL, so a value that is not code-shaped is a failure.
  const hostile = new CroliAccount({
    identityProvider,
    fetch: inviteFetch({ code: { inviteCode: 'a b/c?d&e=evil' } }).fetch,
  })
  const refused = await hostile.getInvites()
  assert.equal(refused.code, '', 'a code with URL syntax is refused')
  assert.equal(refused.codeError, 'invalid_response')
})
