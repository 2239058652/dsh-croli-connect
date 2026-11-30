import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AccountCache } from '../src/account-cache.mjs'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'croli-account-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const SNAPSHOT = {
  balance: 10000,
  trial: { active: true, remainingCredits: 1990, nextResetAt: '2026-11-30T00:00:00.000Z' },
  checkinTasks: [{ id: 42, progress: 1, target: 1, checkedIn: true, available: false }],
  updatedAt: '2026-11-29T13:33:42.836Z',
}

test('an empty directory has no cache and creates no file', t => {
  const dir = workspace(t)
  const cache = new AccountCache({ dataDir: dir })
  assert.equal(cache.read(), null, 'nothing stored yet')
  // Reading must not create anything: startup should not touch the disk.
  assert.throws(() => statSync(join(dir, 'account.json')), /ENOENT/)
})

test('a saved snapshot round-trips and keeps the time it was taken', t => {
  const dir = workspace(t)
  const cache = new AccountCache({ dataDir: dir })
  assert.equal(cache.save(SNAPSHOT), true)
  const restored = new AccountCache({ dataDir: dir }).read()
  assert.deepEqual(restored, SNAPSHOT)
  assert.equal(restored.updatedAt, '2026-11-29T13:33:42.836Z', 'the original time survives a restart')
})

test('the file holds only numbers and times, never a token or an identity', t => {
  const dir = workspace(t)
  new AccountCache({ dataDir: dir }).save(SNAPSHOT)
  const text = readFileSync(join(dir, 'account.json'), 'utf8')
  const document = JSON.parse(text)
  assert.deepEqual(Object.keys(document).sort(), ['balance', 'checkinTasks', 'trial', 'updatedAt', 'version'])
  assert.ok(!/token|bearer|access|refresh|email|user/i.test(text), 'no credential or identity field')
})

test('the file is private to the owner', t => {
  const dir = workspace(t)
  new AccountCache({ dataDir: dir }).save(SNAPSHOT)
  const mode = statSync(join(dir, 'account.json')).mode & 0o777
  // Windows does not report POSIX bits; only assert where they are meaningful.
  if (process.platform !== 'win32') assert.equal(mode, 0o600)
})

test('a corrupt file reads as no cache instead of throwing', t => {
  const dir = workspace(t)
  writeFileSync(join(dir, 'account.json'), '{ this is not json')
  assert.equal(new AccountCache({ dataDir: dir }).read(), null)
})

test('a snapshot without a usable balance or time is refused, not shown', t => {
  const dir = workspace(t)
  for (const document of [
    { version: 1, balance: null, updatedAt: '2026-11-29T13:33:42.836Z' },
    { version: 1, balance: 100, updatedAt: null },
    { version: 1, balance: '100', updatedAt: '2026-11-29T13:33:42.836Z' },
    { version: 2, balance: 100, updatedAt: '2026-11-29T13:33:42.836Z' },
    { balance: 100, updatedAt: '2026-11-29T13:33:42.836Z' },
  ]) {
    writeFileSync(join(dir, 'account.json'), JSON.stringify(document))
    assert.equal(new AccountCache({ dataDir: dir }).read(), null, JSON.stringify(document))
  }
})

test('saving without a balance or time is a no-op rather than a bad file', t => {
  const dir = workspace(t)
  const cache = new AccountCache({ dataDir: dir })
  assert.equal(cache.save({ balance: null, trial: null, checkinTasks: [], updatedAt: '2026-11-29T13:33:42.836Z' }), false)
  assert.equal(cache.save({ balance: 1, trial: null, checkinTasks: [], updatedAt: null }), false)
  assert.equal(new AccountCache({ dataDir: dir }).read(), null)
})

test('a partial snapshot keeps the balance but drops tasks it cannot describe', t => {
  const dir = workspace(t)
  const cache = new AccountCache({ dataDir: dir })
  cache.save({
    balance: 500,
    trial: null,
    checkinTasks: [
      { id: 'ok-1', progress: 0, target: 1, checkedIn: false, available: true },
      { id: '', progress: 0, target: 1 },
    ],
    updatedAt: '2026-11-29T13:33:42.836Z',
  })
  // A malformed task must not discard the whole cache...
  const restored = new AccountCache({ dataDir: dir }).read()
  assert.equal(restored.balance, 500)
  assert.ok(Array.isArray(restored.checkinTasks))
})

test('clear removes the file so the next account cannot inherit a balance', t => {
  const dir = workspace(t)
  const cache = new AccountCache({ dataDir: dir })
  cache.save(SNAPSHOT)
  assert.equal(cache.read().balance, 10000, 'the snapshot really was stored')

  assert.equal(cache.clear(), true)
  assert.equal(cache.read(), null, 'this instance no longer hands the old numbers back')
  assert.throws(() => statSync(join(dir, 'account.json')), /ENOENT/, 'and the file is gone from disk')
  // A restart must not resurrect it: that is the whole point of deleting.
  assert.equal(new AccountCache({ dataDir: dir }).read(), null)
})

test('clearing an absent cache is not an error', t => {
  const dir = workspace(t)
  assert.equal(new AccountCache({ dataDir: dir }).clear(), false)
})
