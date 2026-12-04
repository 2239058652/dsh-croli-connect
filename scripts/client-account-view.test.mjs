import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/**
 * The client is a browser bundle, so its `normalizeAccount` cannot be imported
 * directly. It is evaluated here from source instead, which keeps this test honest
 * about the exact code the browser runs.
 */
const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client', 'index.js'), 'utf8')
const start = source.indexOf('function normalizeAccount(record) {')
assert.ok(start > 0, 'normalizeAccount must exist in the client bundle')
// Take the function body up to the line that closes it at the same indent.
const end = source.indexOf('\n    }', start)
assert.ok(end > start, 'normalizeAccount must be closed')
const body = source.slice(start, end + '\n    }'.length)
// eslint-disable-next-line no-new-func
const normalizeAccount = new Function(`${body}; return normalizeAccount`)()

/** Pull a plain function out of the client bundle by name. */
function clientFunction(name, parameter = 'value') {
  const from = source.indexOf(`function ${name}(${parameter}) {`)
  assert.ok(from > 0, `${name} must exist in the client bundle`)
  const to = source.indexOf('\n    }', from)
  assert.ok(to > from, `${name} must be closed`)
  // eslint-disable-next-line no-new-func
  return new Function(`${source.slice(from, to + '\n    }'.length)}; return ${name}`)()
}

const formatCredits = clientFunction('formatCredits')
const compactNumber = clientFunction('compactNumber')
const describe = clientFunction('describe', 'status')

test('a credit balance is shown exactly, never rounded into K', () => {
  // `10000` used to render as `10K`, which loses the number the user reconciles.
  assert.equal(formatCredits(10000), '10,000')
  assert.equal(formatCredits(12345), '12,345')
  assert.equal(formatCredits(120), '120')
  assert.equal(formatCredits(0), '0')
})

test('a fractional balance keeps at most two decimals', () => {
  assert.equal(formatCredits(1234.5), '1,234.5')
  assert.equal(formatCredits(1234.567), '1,234.57')
  assert.equal(formatCredits(1234.0), '1,234', 'a whole number never shows .00')
})

test('capacity figures are still abbreviated', () => {
  // Context/output windows are large and approximate; K/M stays appropriate there.
  assert.equal(compactNumber(1048576), '1M')
  assert.equal(compactNumber(131072), '131K')
  assert.equal(compactNumber(384000), '384K')
})

test('a non-numeric value renders as a dash, not NaN', () => {
  assert.equal(formatCredits(NaN), '—')
  assert.equal(formatCredits(undefined), '—')
  assert.equal(compactNumber(null), '—')
})

test('a numeric task id survives normalisation so the check-in button can appear', () => {
  // The live service returns numbers; filtering on `string` emptied the list.
  const view = normalizeAccount({
    balance: 10000,
    trial: null,
    checkinTasks: [{ id: 1, progress: 0, target: 1, checkedIn: false, available: true }],
    updatedAt: '2026-11-30T01:37:37.891Z',
  })
  assert.equal(view.checkinTasks.length, 1)
  assert.equal(view.checkinTasks[0].id, 1, 'the id keeps its original type')
  assert.equal(view.checkinTasks[0].available, true)
})

test('a string task id is still accepted', () => {
  const view = normalizeAccount({
    balance: 1, trial: null,
    checkinTasks: [{ id: 'daily', progress: 0, target: 1, checkedIn: false, available: true }],
    updatedAt: '2026-11-30T01:37:37.891Z',
  })
  assert.equal(view.checkinTasks.length, 1)
  assert.equal(view.checkinTasks[0].id, 'daily')
})

test('rows without a usable id are dropped, the rest kept', () => {
  const view = normalizeAccount({
    balance: 1, trial: null,
    checkinTasks: [
      { id: 7, progress: 0, target: 1, checkedIn: false, available: true },
      { id: null, progress: 0, target: 1 },
      { id: -1, progress: 0, target: 1 },
      { id: 2.5, progress: 0, target: 1 },
      { id: '', progress: 0, target: 1 },
      null,
    ],
    updatedAt: '2026-11-30T01:37:37.891Z',
  })
  assert.deepEqual(view.checkinTasks.map(task => task.id), [7])
})

test('a checked-in task stays listed but is not offerable', () => {
  const view = normalizeAccount({
    balance: 1, trial: null,
    checkinTasks: [{ id: 1, progress: 1, target: 1, checkedIn: true, available: false }],
    updatedAt: '2026-11-30T01:37:37.891Z',
  })
  assert.equal(view.checkinTasks.length, 1, 'it still renders, as 已签到')
  assert.equal(view.checkinTasks[0].checkedIn, true)
  assert.equal(view.checkinTasks[0].available, false)
})

test('signing out is described as 未登录, not as an unreadable status', () => {
  // After 退出登录 the Host answers exactly this; calling it 未知 would make a
  // deliberate action look like a broken read.
  assert.equal(describe({ authenticated: false, pending: false, configured: false }).auth, '未登录')
  // The earlier states must not be swallowed by that branch.
  assert.equal(describe({ authenticated: true, pending: false, configured: true }).auth, '已登录')
  assert.equal(describe({ authenticated: false, pending: true, configured: true }).auth, '授权进行中')
  assert.equal(describe({ authenticated: false, pending: false, configured: true }).auth, '已配置，账号状态待确认')
  // A status that says nothing is still 未知: the absence of fields is not a sign-out.
  assert.equal(describe({}).auth, '未知')
  assert.equal(describe(null).auth, '未知')
})

test('the model count survives an unknown or absent value as a dash', () => {
  assert.equal(describe({ authenticated: true, modelCount: 3 }).models, '3')
  assert.equal(describe({ authenticated: true, modelCount: 0 }).models, '0')
  assert.equal(describe({ authenticated: true }).models, '—')
})

// ── behaviour tasks in the account view ─────────────────────────────────────
// Live `ops/home` on 2026-12-04 carries no `checkin` event at all, only
// behaviour programs. `normalizeAccount` must keep them so the card can describe
// them; before this it returned an empty list and the card said "暂无签到任务"
// on an account that simply had nothing to check in.

test('behaviour programs survive normalisation with their reward and period', () => {
  const view = normalizeAccount({
    balance: 10420,
    trial: null,
    checkinTasks: [],
    tasks: [
      { id: 2, name: '每日首次对话', eventKey: 'agent_turn_completed', progress: 0, target: 1,
        settled: false, rewardCredits: 200, periodUnit: 'daily' },
      { id: 4, name: '导入本地会话', eventKey: 'conversations_imported', progress: 0, target: 1,
        settled: false, rewardCredits: 100, periodUnit: 'once' },
    ],
    claimableCount: 0,
    updatedAt: '2026-12-04T01:30:00.000Z',
  })
  assert.equal(view.tasks.length, 2)
  assert.deepEqual(view.tasks.map(t => t.eventKey), ['agent_turn_completed', 'conversations_imported'])
  assert.deepEqual(view.tasks.map(t => t.rewardCredits), [200, 100])
  assert.deepEqual(view.tasks.map(t => t.periodUnit), ['daily', 'once'])
  assert.equal(view.tasks[0].settled, false)
  assert.equal(view.checkinTasks.length, 0, 'the retired list stays empty')
})

test('a malformed behaviour program is dropped, not fatal', () => {
  const view = normalizeAccount({
    balance: 1, trial: null, checkinTasks: [], taskError: null,
    tasks: [
      { id: 2, name: 'ok', eventKey: 'agent_turn_completed', progress: 0, target: 1, rewardCredits: 200 },
      { id: null, name: 'bad id', eventKey: 'x', progress: 0, target: 1 },
      { id: 5, name: 'bad progress', eventKey: 'y', progress: 'nope', target: 1 },
      null,
    ],
    updatedAt: '2026-12-04T01:30:00.000Z',
  })
  assert.deepEqual(view.tasks.map(t => t.id), [2])
})

test('an absent task list and a task read failure both stay null-safe', () => {
  const empty = normalizeAccount({ balance: 1, trial: null, checkinTasks: [], updatedAt: null })
  assert.deepEqual(empty.tasks, [], 'a Host without the field yields an empty list')
  assert.equal(empty.claimableCount, null)
  assert.equal(empty.taskError, null)

  const failed = normalizeAccount({
    balance: 1, trial: null, checkinTasks: [], tasks: [],
    taskError: 'timeout', updatedAt: null,
  })
  assert.equal(failed.taskError, 'timeout', 'the failure is carried so it can be shown')
  assert.deepEqual(failed.tasks, [])
})

// ── the invite popup's view model ───────────────────────────────────────────

const normalizeInvites = clientFunction('normalizeInvites', 'record')

const LIVE_INVITES = {
  code: 'IZNKVWLYAT',
  url: 'https://www.croli.net/invite/?code=IZNKVWLYAT',
  inviterRewardCredits: 1000,
  inviteeRewardCredits: 500,
  completedCount: 1,
  totalRewardCredits: 2500,
  hasMore: false,
  codeError: null,
  listError: null,
  items: [
    { id: 2721, status: 'pending', rewardCredits: null, withheld: false,
      createdAt: '2026-12-02T05:34:57.414Z', completedAt: null, invitee: '兴 韩' },
    { id: 1232, status: 'completed', rewardCredits: 2500, withheld: false,
      createdAt: '2026-11-28T04:43:17.444Z', completedAt: '2026-11-28T04:44:12.772Z', invitee: '' },
  ],
}

test('the popup keeps the upstream status, which explains a missing reward', () => {
  const view = normalizeInvites(LIVE_INVITES)
  assert.equal(view.code, 'IZNKVWLYAT')
  assert.equal(view.completedCount, 1)
  assert.equal(view.totalRewardCredits, 2500)

  const pending = view.items.find(x => x.id === 2721)
  // Prettifying `pending` into something friendlier would hide the actual reason.
  assert.equal(pending.status, 'pending')
  assert.equal(pending.rewardCredits, null, 'null is "not paid yet", never 0')
  assert.equal(pending.withheld, false)
  assert.equal(pending.invitee, '兴 韩')

  const paid = view.items.find(x => x.id === 1232)
  assert.equal(paid.status, 'completed')
  assert.equal(paid.rewardCredits, 2500)
})

test('a malformed invite row is dropped and a missing payload is safe', () => {
  const view = normalizeInvites({ items: [{ id: null }, { id: 5, status: 'pending' }, null, 'x'] })
  assert.deepEqual(view.items.map(x => x.id), [5], 'only the well-formed row survives')

  const none = normalizeInvites(null)
  assert.deepEqual(none.items, [])
  assert.equal(none.code, '')
  assert.equal(none.codeError, null)
})

test('a half-read invite panel still reports which half failed', () => {
  const view = normalizeInvites({ ...LIVE_INVITES, code: '', codeError: 'http_error' })
  assert.equal(view.codeError, 'http_error')
  assert.equal(view.items.length, 2, 'the history is still shown')
})
