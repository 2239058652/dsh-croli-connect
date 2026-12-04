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
 * Observed live on 2026-12-04: `ops/home` no longer carries a `checkin` task at
 * all. It now returns behaviour-gated programs — `daily-first-chat`
 * (`agent_turn_completed`, 200 credits, `periodUnit: 'daily'`) and a one-off
 * `import-sessions` (`conversations_imported`, 100 credits). A behaviour task is
 * **not** credited by the check-in route and not by merely calling a model:
 * progress stays 0/1 while `trial.usedCredits` rises, so the completion has to be
 * reported to `POST /credits/v1/ops/events`, and a milestone that lands
 * `claimable` is then claimed at `POST /credits/v1/ops/tasks/{id}/claim`.
 * Both shapes and both routes are corroborated by an independent implementation
 * (MYCF711/magpie-croli, `recordDailyConversation`); they are **not** verified
 * against this plugin's own account, so every step here is written to fail soft
 * and to keep its event id idempotent.
 *
 * Import/construction performs no I/O. Only explicit methods use the injected
 * identity provider. No files, model calls, redirects, retries, or bootstrap.
 */

import { createHash } from 'node:crypto'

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

/** Milestone statuses that mean "already paid out". */
const SETTLED_STATUSES = Object.freeze(['claimed', 'completed', 'complete', 'done'])

/**
 * Every program on `ops/home`, described for display.
 *
 * `checkinTasks` above only knows the retired `checkin` event. Since
 * 2026-12-04 the account is offered behaviour-gated programs instead, which
 * carry no `checkin` event at all — so a signed-in account with nothing to
 * check in showed an empty list and looked broken. This keeps them visible.
 *
 * Read-only: nothing here reports an event or claims a reward. A malformed entry
 * is skipped, never fatal, because a display helper must not turn one odd task
 * into "the account is unusable".
 */
function taskRows(payload) {
  // The envelope is still strict: a payload with no `programs` array is not a task
  // list at all, and answering "no tasks" for it would hide a real contract break.
  if (!record(payload) || !Array.isArray(payload.programs) || payload.programs.length > 256) invalid()
  const rows = []
  const seen = new Set()
  for (const program of payload.programs) {
    if (!record(program) || !Array.isArray(program.tasks) || program.tasks.length > 256) continue
    for (const task of program.tasks) {
      if (!record(task)) continue
      const { id, eventKey } = task
      if (!isTaskId(id) || typeof eventKey !== 'string' || eventKey === '' || eventKey.length > 64) continue
      if (seen.has(idKey(id))) continue
      if (!finite(task.progress) || task.progress < 0 || !finite(task.target) || task.target <= 0) continue
      seen.add(idKey(id))
      const status = typeof task.status === 'string' ? task.status : ''
      const milestones = Array.isArray(task.milestones) ? task.milestones : []
      // A milestone that is `claimed`/`completed` is money already banked, even
      // when `progress` was reset by a new period.
      const settled = SETTLED_STATUSES.includes(status)
        || milestones.some(m => record(m) && SETTLED_STATUSES.includes(String(m.status ?? '')))
      const reward = milestones.reduce((sum, m) => {
        if (!record(m) || !finite(m.credits)) return sum
        return sum + m.credits
      }, 0)
      rows.push({
        id,
        key: typeof task.key === 'string' ? task.key.slice(0, 64) : '',
        name: typeof task.name === 'string' ? task.name.slice(0, 120) : '',
        eventKey: eventKey.slice(0, 64),
        periodKey: typeof task.periodKey === 'string' ? task.periodKey.slice(0, 64) : '',
        periodUnit: typeof task.periodUnit === 'string' ? task.periodUnit.slice(0, 32) : '',
        progress: task.progress,
        target: task.target,
        status,
        claimMode: typeof task.claimMode === 'string' ? task.claimMode.slice(0, 32) : '',
        rewardCredits: finite(reward) ? reward : 0,
        settled,
        past: task.isPastPeriod === true,
      })
    }
  }
  return { tasks: rows, claimableCount: finite(payload.claimableCount) ? payload.claimableCount : null }
}

/** The first row whose event key matches, so a renamed task id cannot mislead. */
function findTask(rows, eventKey) {
  return rows.find(row => row.eventKey === eventKey) ?? null
}

/**
 * An event id that cannot repeat for the same account and period.
 *
 * The service de-duplicates by this value, so it is what keeps a report from
 * being counted twice — two turns in the same day must produce the same id. It
 * is derived only from public data (the task's own period key plus a hash of the
 * account's opaque id), never from the token, and it is stable across restarts.
 */
function eventIdFor(accountKey, periodKey) {
  const digest = createHash('sha256').update(String(accountKey)).digest('hex').slice(0, 32)
  const period = String(periodKey || 'all').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 32) || 'all'
  return `dsh-croli-${digest}-${period}`
}

/**
 * A local error code for a failed half of a composite read.
 *
 * The invite panel reports `codeError` / `listError` as codes rather than text,
 * because the messages here never carry upstream detail anyway — this module
 * deliberately keeps every message opaque.
 */
function errorCodeOf(error) {
  if (error instanceof CroliAccountError) return error.code
  return 'transport_error'
}

/**
 * The invite code, as the official share URL plus the reward figures.
 *
 * A code that is not shaped like one is treated as a failure rather than shown:
 * it goes into a shareable URL, so a bad value is worse than none.
 */
function inviteCode(payload) {
  if (!record(payload)) invalid()
  const raw = payload.inviteCode
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{4,128}$/u.test(raw)) invalid()
  const url = new URL('https://www.croli.net/invite/')
  url.searchParams.set('code', raw)
  return {
    code: raw,
    url: url.toString(),
    inviterRewardCredits: nullableNumber(payload.inviterRewardCredits),
    inviteeRewardCredits: nullableNumber(payload.inviteeRewardCredits),
  }
}

/**
 * The invite history, one row per invited person.
 *
 * `status` is kept verbatim: the service's own enum (`pending` / `completed`) is
 * what explains why a reward did or did not arrive, and guessing a friendlier
 * word for it would hide exactly that. A malformed row is skipped, not fatal.
 */
function inviteList(payload) {
  if (!record(payload) || !Array.isArray(payload.items) || payload.items.length > 512) invalid()
  const items = []
  for (const item of payload.items) {
    if (!record(item)) continue
    if (!Number.isSafeInteger(item.id) || item.id < 0) continue
    const status = typeof item.status === 'string' ? item.status.slice(0, 32) : ''
    const when = value => {
      if (typeof value !== 'string' || value.length > 64) return null
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
    }
    items.push({
      id: item.id,
      status,
      rewardCredits: nullableNumber(item.rewardCredits),
      // `null` means "not withheld"; only an explicit value is a judgement.
      withheld: item.rewardWithheld === true,
      createdAt: when(item.createdAt),
      completedAt: when(item.completedAt),
      invitee: typeof item.inviteeDisplay === 'string' ? item.inviteeDisplay.slice(0, 64) : '',
    })
  }
  return {
    items,
    hasMore: payload.hasMore === true,
    completedCount: finite(payload.completedCount) ? payload.completedCount : null,
    totalRewardCredits: finite(payload.totalRewardCredits) ? payload.totalRewardCredits : null,
  }
}

/**
 * The `sub` claim of a JWT, or `''` when it cannot be read.
 *
 * Only used to build a stable per-account event id. This is decoding, not
 * verifying: the claim is never trusted for a security decision. When it cannot be
 * read the caller uses a constant key rather than hashing the token, so a rotated
 * credential cannot change the event id.
 */
function jwtSubject(token) {
  try {
    const part = String(token).split('.')[1]
    if (typeof part !== 'string' || part === '') return ''
    const json = Buffer.from(part.replace(/-/gu, '+').replace(/_/gu, '/'), 'base64').toString('utf8')
    const payload = JSON.parse(json)
    return typeof payload?.sub === 'string' && payload.sub.length <= 256 ? payload.sub : ''
  } catch {
    return ''
  }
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

  /**
   * Every task the account is currently offered, read-only.
   *
   * Separate from `getCheckinTasks` because that one answers only the retired
   * `checkin` event; this one describes the behaviour programs that replaced it.
   * It also carries `claimableCount`, which is the service's own answer to
   * "is there money waiting", so nothing here has to infer that.
   */
  async getTasks() {
    const payload = await this.#request('ops/home', await this.#identity())
    // Parsed by the lenient reader: a display list must not fail on one odd task
    // the way the strict check-in shape would.
    return taskRows(payload)
  }

  /**
   * The account's invite code and the list of people it has invited.
   *
   * Read-only in every path here: `rotate: false` is the official "read or create
   * once" form, and the plugin never asks for `rotate: true`. The list endpoint is
   * fetched only through `GET`.
   *
   * Both halves are independent on purpose. An invite code that could not be read
   * still leaves the history useful, and a missing history still leaves the code
   * shareable — so a failure in one is reported per field rather than replacing
   * the whole panel with an error.
   *
   * @returns {Promise<{ code: string, url: string, inviterRewardCredits: number|null,
   *   inviteeRewardCredits: number|null, completedCount: number|null,
   *   totalRewardCredits: number|null, items: Array<object>, hasMore: boolean,
   *   codeError: string|null, listError: string|null }>}
   */
  async getInvites() {
    const token = await this.#identity()
    // The parse is inside each `allSettled` slot, not after it: a response that
    // arrives but is malformed is just as much "this half failed" as a transport
    // error, and leaving the parse outside would throw past the per-field
    // reporting and blank the whole panel.
    const [codeResult, listResult] = await Promise.allSettled([
      this.#request('invite/code', token, { rotate: false }).then(inviteCode),
      this.#request('invite/list?limit=50', token).then(inviteList),
    ])
    const code = codeResult.status === 'fulfilled' ? codeResult.value : null
    const list = listResult.status === 'fulfilled' ? listResult.value : null
    // Both failed: there is nothing to show, so this one does propagate.
    if (code === null && list === null) {
      const failed = codeResult.status === 'rejected' ? codeResult.reason : listResult.reason
      throw failed instanceof CroliAccountError ? failed : new CroliAccountError('invalid_response')
    }
    return {
      code: code?.code ?? '',
      url: code?.url ?? '',
      inviterRewardCredits: code?.inviterRewardCredits ?? null,
      inviteeRewardCredits: code?.inviteeRewardCredits ?? null,
      completedCount: list?.completedCount ?? null,
      totalRewardCredits: list?.totalRewardCredits ?? null,
      items: list?.items ?? [],
      hasMore: list?.hasMore === true,
      codeError: codeResult.status === 'rejected' ? errorCodeOf(codeResult.reason) : null,
      listError: listResult.status === 'rejected' ? errorCodeOf(listResult.reason) : null,
    }
  }

  /**
   * Report one completed conversation, then bank any milestone it unlocked.
   *
   * This is the missing half of `daily-first-chat`: the service counts a turn as
   * done only when the client says so, and a milestone that lands `claimable` is
   * then claimed explicitly. Both steps are best-effort and idempotent:
   *
   *  - the event id is derived from the account and the task's own period key, so
   *    a second turn on the same day repeats the same id instead of double-counting;
   *  - a task already `settled` is skipped without any network call;
   *  - a failure in either step is returned, never thrown, because crediting is
   *    never a reason to fail a conversation the user already got an answer to.
   *
   * @param {{ model?: string }} [options] model label for the event metadata
   * @returns {Promise<{ status: string, credit: number, reason?: string }>}
   */
  async reportConversation({ model = '' } = {}) {
    try {
      const token = await this.#identity()
      const before = taskRows(await this.#request('ops/home', token))
      const task = findTask(before.tasks, 'agent_turn_completed')
      if (task === null) return { status: 'ineligible', credit: 0 }
      if (task.settled) return { status: 'done', credit: 0 }

      // The identity the event id is built from; `subject` is unavailable without
      // decoding the token, so the task's own period key plus the identity is
      // enough to stay stable per account.
      const eventId = eventIdFor(this.#accountKey(token), task.periodKey)
      await this.#request('ops/events', token, {
        eventKey: task.eventKey,
        eventId,
        metadata: { source: 'dsh-croli-connect', model: String(model || 'unknown').slice(0, 128) },
      })

      // Re-read rather than assume: the service decides whether the report was
      // enough, or whether the reward moved to an explicit claim.
      let after = taskRows(await this.#request('ops/home', token))
      let current = findTask(after.tasks, 'agent_turn_completed')
      if (current === null) return { status: 'reported', credit: 0 }

      if (!current.settled && current.status === 'claimable') {
        await this.#request(`ops/tasks/${encodeURIComponent(String(current.id))}/claim`, token, {
          milestoneIndex: 0,
          periodKey: current.periodKey,
        })
        after = taskRows(await this.#request('ops/home', token))
        current = findTask(after.tasks, 'agent_turn_completed')
        if (current === null) return { status: 'reported', credit: 0 }
      }

      return current.settled
        ? { status: 'claimed', credit: current.rewardCredits }
        : { status: 'reported', credit: 0 }
    } catch (error) {
      // Never fatal: the user already has their answer. The caller decides
      // whether to surface this; nothing here retries.
      return { status: 'failed', credit: 0, reason: error?.code ?? 'error' }
    }
  }

  /**
   * A stable, non-secret key for one account.
   *
   * Only the token's `sub` is used. When it cannot be read this returns a constant
   * instead of falling back to the token itself, for two reasons that both matter:
   *
   *  - a Clerk access token is renewed roughly hourly, so hashing the token would
   *    change the event id every time it rotated. The service de-duplicates on that
   *    id, so the same day's second report would look like a new event and the
   *    reward could be counted twice;
   *  - it would send a hash of a credential to a third party, which is a link this
   *    module has no reason to create.
   *
   * A constant means at most one report per account per period instead of possibly
   * several, which is the safe direction: a missed duplicate costs nothing, a
   * double count is an error.
   */
  #accountKey(token) {
    const subject = jwtSubject(token)
    return subject === '' ? 'account:unknown-subject' : `sub:${subject}`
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
