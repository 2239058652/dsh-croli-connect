import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export function isModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value)
}

function failure(code) {
  return Object.assign(new Error(code), { code })
}

/** Non-secret model choices, separate from the login and device identity files. */
export class ModelPreferences {
  constructor({ dataDir }) {
    this.path = join(dataDir, 'models.json')
    this.cached = null
  }

  disabled() {
    if (this.cached !== null) return [...this.cached]
    let raw
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') { this.cached = []; return [] }
      throw failure('model_preferences_invalid')
    }
    if (raw?.version !== 1 || !Array.isArray(raw.disabledModels) || !raw.disabledModels.every(isModelId)) {
      throw failure('model_preferences_invalid')
    }
    this.cached = [...new Set(raw.disabledModels)]
    return [...this.cached]
  }

  saveDisabled(ids) {
    if (!Array.isArray(ids) || !ids.every(isModelId)) throw failure('invalid_model')
    const next = [...new Set(ids)]
    const temp = `${this.path}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(temp, `${JSON.stringify({ version: 1, disabledModels: next }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.path)
    } catch {
      try { unlinkSync(temp) } catch { /* Only this write's unique temporary file. */ }
      throw failure('model_preferences_write_failed')
    }
    this.cached = next
  }
}
