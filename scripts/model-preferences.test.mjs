import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelPreferences } from '../src/model-preferences.mjs'

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'croli-model-preferences-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  return { dataDir, store: new ModelPreferences({ dataDir }) }
}

test('missing choices default to enabled; saved choices survive a new instance', t => {
  const { dataDir, store } = fixture(t)
  assert.deepEqual(store.disabled(), [])
  store.saveDisabled(['model-a', 'model-a', 'DeepSeek-V4.1-Flash'])
  assert.deepEqual(new ModelPreferences({ dataDir }).disabled(), ['model-a', 'DeepSeek-V4.1-Flash'])
  const copy = store.disabled()
  copy.push('other')
  assert.deepEqual(store.disabled(), ['model-a', 'DeepSeek-V4.1-Flash'])
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'models.json'), 'utf8')), {
    version: 1, disabledModels: ['model-a', 'DeepSeek-V4.1-Flash'],
  })
  store.saveDisabled([])
  assert.deepEqual(new ModelPreferences({ dataDir }).disabled(), [])
})

test('malformed saved choices report failure instead of silently enabling models', t => {
  const { dataDir } = fixture(t)
  for (const text of ['broken', '{"version":2,"disabledModels":[]}', '{"version":1,"disabledModels":[4]}']) {
    writeFileSync(join(dataDir, 'models.json'), text)
    assert.throws(() => new ModelPreferences({ dataDir }).disabled(), { code: 'model_preferences_invalid' })
  }
})

test('invalid choices and failed writes preserve the previous in-memory selection', t => {
  const { dataDir, store } = fixture(t)
  store.saveDisabled(['keep'])
  assert.throws(() => store.saveDisabled(['\ninvalid']), { code: 'invalid_model' })
  assert.deepEqual(store.disabled(), ['keep'])
  const blocked = join(dataDir, 'not-a-directory')
  writeFileSync(blocked, 'fixture')
  const failed = new ModelPreferences({ dataDir: blocked })
  assert.throws(() => failed.saveDisabled(['new']), { code: 'model_preferences_write_failed' })
  assert.deepEqual(store.disabled(), ['keep'])
})

test('saving creates only the configured private directory and model preferences', t => {
  const { dataDir } = fixture(t)
  const nested = join(dataDir, 'nested')
  const store = new ModelPreferences({ dataDir: nested })
  store.saveDisabled(['one'])
  assert.deepEqual(new ModelPreferences({ dataDir: nested }).disabled(), ['one'])
})
