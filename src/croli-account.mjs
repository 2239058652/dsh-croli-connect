/**
 * Croli account credits, independent of the desktop client.
 *
 * First-party contract: installed Croli 0.0.19 resources/app.asar,
 * web/_next/static/chunks/1uduze0jf4iq-.js, offsets 8298-9740:
 * GET /credits/v1/account/balance; GET /credits/v1/ops/home;
 * POST /credits/v1/ops/checkin {taskId}, all using a Clerk bearer, no signing.
 * 0ivyngrhyi3d5.js, offsets 26744/31850: home.programs[].tasks[],
 * eventKey === 'checkin', progress/target, response.creditsAwarded.
 * These are static source contracts, not a claim of live API acceptance.
 *
 * Import/construction performs no I/O. Only explicit methods use the injected
 * identity provider. No files, model calls, redirects, retries, or bootstrap.
 */

const ORIGIN = 'https://ds.croli.net'
const MAX_BODY_BYTES = 262_144
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const finite = value => typeof value === 'number' && Number.isFinite(value)

/**
 * A task id, kept in the exact type the service used.
 *
 * Observed live: `ops/home` returns numeric ids, while the shape this module was
 * first written against used strings. Both are accepted, and the id is echoed back
 * to `ops/checkin` unchanged — coercing it would silently address another task.
 */
function isTaskId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0
  return typeof value === 'string' && TASK_ID.test(value)
}

/** A stable, type-aware key for de-duplication. */
function idKey(value) {
  return `${typeof value}:${String(value)}`
}

export class CroliAccountError extends Error {
  constructor(code, status = null) {
    super(`croli account failed: ${code}`)
    this.name = 'CroliAccountError'
    this.code = code
    this.status = status
  }
}

function invalid() { throw new CroliAccountError('invalid_response') }

function nullableNumber(value) {
  if (value === undefined || value === null) return null
  if (!finite(value)) invalid()
  return value
}

function nullableTime(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > 64
    || !/^\d{4}-\d{2}-\d{2}T/u.test(value) || !Number.isFinite(Date.parse(value))) invalid()
  return new Date(value).toISOString()
}

function balanceResult(payload) {
  if (!record(payload) || !finite(payload.balance)) invalid()
  const trial = payload.trial
  if (trial !== undefined && trial !== null
    && (!record(trial) || typeof trial.active !== 'boolean')) invalid()
  return {
    balance: payload.balance,
    trial: {
      active: trial?.active === true,
      remainingCredits: nullableNumber(trial?.remainingCredits),
      nextResetAt: nullableTime(trial?.nextResetAt),
    },
  }
}

function checkinTasks(payload) {
  if (!record(payload) || !Array.isArray(payload.programs) || payload.programs.length > 256) invalid()
  const tasks = []
  const ids = new Set()
  for (const program of payload.programs) {
    if (!record(program) || !Array.isArray(program.tasks) || program.tasks.length > 256) invalid()
    for (const task of program.tasks) {
      if (!record(task)) invalid()
      if (task.eventKey !== 'checkin') continue
      if (!isTaskId(task.id) || ids.has(idKey(task.id))
        || !finite(task.progress) || task.progress < 0 || !finite(task.target) || task.target <= 0) invalid()
      ids.add(idKey(task.id))
      const checkedIn = task.progress >= task.target || task.status === 'claimed'
      tasks.push({
        id: task.id, progress: task.progress, target: task.target, checkedIn,
        available: !checkedIn && task.isPastPeriod !== true && task.status !== 'pending_verification',
      })
    }
  }
  return { tasks }
}

export class CroliAccount {
  #fetch
  #identityProvider
  #timeoutMs
  #checking = false

  constructor({ fetch = globalThis.fetch, identityProvider, timeoutMs = 15_000 } = {}) {
    if (typeof fetch !== 'function' || typeof identityProvider !== 'function'
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new CroliAccountError('invalid_options')
    }
    this.#fetch = fetch
    this.#identityProvider = identityProvider
    this.#timeoutMs = timeoutMs
  }

  async #identity() {
    let identity
    try { identity = await this.#identityProvider() } catch {
      throw new CroliAccountError('identity_unavailable')
    }
    const token = identity?.accessToken
    if (typeof token !== 'string' || token.length > 16_384 || !JWT.test(token)) {
      throw new CroliAccountError('identity_required')
    }
    return token
  }

  async #request(path, token, body) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, this.#timeoutMs)
    let reader
    try {
      const response = await this.#fetch(`${ORIGIN}/credits/v1/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${token}`, accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: controller.signal,
      })
      if (response?.redirected === true) throw new CroliAccountError('redirect_rejected')
      const status = Number.isInteger(response?.status) ? response.status : 0
      if (status < 200 || status >= 300) {
        try { await response?.body?.cancel() } catch {}
        throw new CroliAccountError(status === 401 || status === 403 ? 'unauthorized' : 'http_error', status)
      }
      if (typeof response.body?.getReader !== 'function') invalid()
      reader = response.body.getReader()
      const chunks = []
      let length = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!(value instanceof Uint8Array)) invalid()
        length += value.byteLength
        if (length > MAX_BODY_BYTES) throw new CroliAccountError('response_too_large')
        chunks.push(value)
      }
      const bytes = Buffer.concat(chunks, length)
      let payload
      try { payload = JSON.parse(bytes.toString('utf8')) } catch { invalid() }
      if (!record(payload)) invalid()
      return payload
    } catch (error) {
      if (error instanceof CroliAccountError) throw error
      throw new CroliAccountError(timedOut ? 'timeout' : 'transport_error')
    } finally {
      clearTimeout(timer)
      controller.abort()
      if (reader) {
        try { await reader.cancel() } catch {}
        try { reader.releaseLock() } catch {}
      }
    }
  }

  async getBalance() {
    return balanceResult(await this.#request('account/balance', await this.#identity()))
  }

  async getCheckinTasks() {
    return checkinTasks(await this.#request('ops/home', await this.#identity()))
  }

  /** Explicit user action only; validates a current check-in task before POST. */
  async checkIn(taskId) {
    if (!isTaskId(taskId)) throw new CroliAccountError('invalid_task')
    if (this.#checking) throw new CroliAccountError('checkin_busy')
    this.#checking = true
    try {
      const token = await this.#identity()
      const { tasks } = checkinTasks(await this.#request('ops/home', token))
      const task = tasks.find(item => item.id === taskId)
      if (!task) throw new CroliAccountError('unknown_checkin_task')
      if (task.checkedIn) throw new CroliAccountError('already_checked_in')
      if (!task.available) throw new CroliAccountError('checkin_unavailable')
      const result = await this.#request('ops/checkin', token, { taskId })
      if (!finite(result.creditsAwarded) || result.creditsAwarded < 0) invalid()
      return { creditsAwarded: result.creditsAwarded }
    } finally {
      this.#checking = false
    }
  }
}
