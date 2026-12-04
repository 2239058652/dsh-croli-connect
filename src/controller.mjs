/**
 * dsh-croli-connect — integration controller.
 *
 * Everything that decides *what happens* on a user action lives here, with the
 * native runtime and the control client injected as factories. `src/index.mjs`
 * supplies the real ones; fixture tests supply fakes. Neither side needs a
 * running `croli-server`, and this module performs no I/O on import.
 *
 * Two credentials are kept strictly apart:
 *
 *   - `runtime.accessToken` — control-RPC bearer for this plugin's own sidecar.
 *     Only legacy lifecycle fixtures supply it; it never reaches a model
 *     request, a model descriptor, or a status payload.
 *   - `pool.apiKey` — authorises *model* requests. It lives only in the
 *     in-memory `poolKeys` map and is read per request through the adapter's
 *     `resolveApiKey`.
 *
 * Chat Completions base URLs preserve `pool.endpoint` including `/v1`.
 * Claude 5.5 alone removes the trailing `/v1`: its native SDK adds that segment.
 * Neither protocol uses the native control `serverUrl`.
 *
 * Model `contextWindow` / `maxTokens` are **local conservative budgets** that
 * the deployment can configure. They are not upstream specifications.
 *
 * @module dsh-croli-connect/controller
 */

import { isModelId } from './model-preferences.mjs'

/** The provider route that owns the first serviceable pool entry. */
export const PROVIDER_ROUTE = 'croli'

/** Prefix of every management route; the browser card uses the same constant. */
export const API_PREFIX = '/api/croli-connect'

/** Machine tokens accepted from upstream diagnostics. */
const SAFE_TOKEN_PATTERN = /^[a-z0-9_-]{1,32}$/u

/** A pool id may appear inside a provider route name. */
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,40}$/u

/** Signal names a diagnostic may report; anything else is dropped. */
const SAFE_SIGNAL_PATTERN = /^SIG[A-Z0-9]{1,12}$/u

/** A capture file name only: no directory component, no traversal. */
const SAFE_LOG_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}\.log$/u

/** Local conservative model budgets; configurable, never called upstream specs. */
export const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_MAX_TOKENS = 131_072

/**
 * Pool model ids that must not be advertised, because the upstream has no channel
 * for them.
 *
 * `grok-4.6` is listed by the pool but every request answers
 * `503 No available channel for model grok-4.6 under group default` — confirmed
 * both by this plugin's own live requests and by the independent
 * `MYCF711/magpie-croli` implementation, which deliberately excludes it from its
 * core set for the same reason. Advertising it only produces a failed turn.
 *
 * Keep this list tiny and evidence-backed: it hides a model from the selector, so
 * an entry that turns out to work would silently remove a usable model.
 */
export const UNAVAILABLE_MODELS = Object.freeze(['grok-4.6'])

/**
 * Per-model output ceilings, measured against this relay by an independent
 * implementation (`MYCF711/magpie-croli`, `docs/internals.md`): it reports the
 * upstream catalog's real output limits rather than one shared guess.
 *
 * A model absent from this map falls back to the configured budget.
 */
export const MODEL_OUTPUT_LIMITS = Object.freeze({
  'DeepSeek-V4.1-Flash': 384_000,
  'gpt-5.6-sol': 128_000,
  'gpt-5.6-luna': 128_000,
  'gpt-6.1-sol': 128_000,
  'claude-opus-5.5': 128_000,
  'claude-sonnet-5': 128_000,
  'gemini-4-argon': 128_000,
})

/**
 * Models the Croli relay serves over the OpenAI Responses protocol.
 *
 * Empty on purpose. `grok-4.6` was briefly routed here on the strength of the
 * first-party client's Grok backend selector, but a real request over
 * `/responses` still returned 503, so that inference did not hold for the free
 * pool. Routing it as Chat Completions is the state that matches every other
 * model in this pool until a Responses request is actually observed to succeed.
 */
export const RESPONSES_MODELS = Object.freeze([])

/** Reduce a diagnostic to a boring machine token, or null. */
export function safeToken(value) {
  return typeof value === 'string' && SAFE_TOKEN_PATTERN.test(value) ? value : null
}

/**
 * A route suffix derived from a pool entry id.
 * @param {string} value
 * @returns {string | null}
 */
export function safeRouteSuffix(value) {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value)) return null
  return value.toLowerCase()
}

/** Read one loader Config field across both shapes (bare value / `{get()}`). */
export function readField(value) {
  if (value === undefined) return undefined
  return typeof value?.get === 'function' ? value.get() : value
}

/** A positive integer, or the fallback. */
export function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** Exact known ids only: a relay catalog entry does not establish capabilities. */
export function modelCapabilities(modelId) {
  const thinkingLevelMap = {
    off: null, minimal: null, low: 'low', medium: 'medium',
    high: 'high', xhigh: 'xhigh', max: 'max',
  }
  if (modelId === 'claude-opus-5.5') {
    return {
      api: 'anthropic-messages',
      reasoning: true,
      thinkingLevelMap,
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    }
  }
  // No model is claimed to use the Responses protocol right now: routing Grok
  // there was tried against the live relay and still answered 503.
  if (RESPONSES_MODELS.includes(modelId)) {
    return { api: 'openai-responses', reasoning: false }
  }
  if (modelId === 'gpt-5.6-sol' || modelId === 'gpt-5.6-luna') {
    thinkingLevelMap.off = 'none'
  } else if (modelId === 'DeepSeek-V4.1-Flash') {
    thinkingLevelMap.off = 'none'
    thinkingLevelMap.medium = null
    thinkingLevelMap.xhigh = null
    return {
      reasoning: true,
      thinkingLevelMap,
      compat: { supportsReasoningEffort: true, thinkingFormat: 'deepseek' },
    }
  } else if (modelId !== 'gpt-6.1-sol') {
    return { reasoning: false }
  }
  return { reasoning: true, thinkingLevelMap, compat: { supportsReasoningEffort: true } }
}

/**
 * Turn validated pool entries into provider routes and model descriptors.
 *
 * Only serviceable entries contribute: a non-empty `apiKey`, at least one model,
 * and a status other than `unavailable`. The first such entry owns the plain
 * `croli` route, later ones get `croli-<id>`, because one pi-ai route resolves
 * exactly one credential.
 *
 * @param {readonly object[]} entries validated pool entries from the session
 * @param {{ contextWindow: number, maxTokens: number }} budgets local budgets
 * @returns {{ routes: { route: string, entry: object, models: object[] }[] }}
 */
export function buildRoutes(entries, budgets) {
  const routes = []
  const used = new Set()
  for (const entry of entries ?? []) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.status === 'unavailable') continue
    if (typeof entry.endpoint !== 'string' || entry.endpoint === '') continue
    if (typeof entry.apiKey !== 'string' || entry.apiKey === '') continue
    // This is a native device-proxy selector, not an upstream bearer credential.
    // Register it only after the integration resolves an actual proxy endpoint/key.
    if (entry.apiKey === 'croli_free_device_proxy') continue
    if (!Array.isArray(entry.models) || entry.models.length === 0) continue

    let route = PROVIDER_ROUTE
    if (routes.length > 0) {
      const suffix = safeRouteSuffix(entry.id)
      if (suffix === null) continue
      route = `${PROVIDER_ROUTE}-${suffix}`
    }
    if (used.has(route)) continue
    used.add(route)

    const models = entry.models
      // A model the upstream cannot serve is not advertised: selecting it only
      // produces a failed turn with no useful explanation.
      .filter(modelId => !UNAVAILABLE_MODELS.includes(modelId))
      .map(modelId => {
        const capabilities = modelCapabilities(modelId)
        const usesResponses = RESPONSES_MODELS.includes(modelId)
        const usesMessages = capabilities.api === 'anthropic-messages'
        // Each model gets the output ceiling measured for it. The configured budget
        // is a *floor for models with no measurement*, not a cap on a measured
        // model: capping there would make the map pointless for DeepSeek, whose
        // measured output is larger than the shared default.
        const measured = MODEL_OUTPUT_LIMITS[modelId]
        const maxTokens = measured === undefined ? budgets.maxTokens : measured
        return {
          id: modelId,
          name: modelId,
          api: capabilities.api ?? (usesResponses ? 'openai-responses' : 'openai-completions'),
          provider: route,
          // Only the Anthropic SDK appends its own `/v1/messages`; the Responses SDK
          // appends `/responses` and Chat Completions keeps the `/v1` endpoint as is.
          baseUrl: usesMessages ? entry.endpoint.replace(/\/v1\/?$/u, '') : entry.endpoint,
          input: ['text', 'image'],
          ...capabilities,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: budgets.contextWindow,
          maxTokens,
        }
      })
    // A route whose every model was filtered out contributes nothing.
    if (models.length === 0) continue
    routes.push({ route, entry, models })
  }
  return { routes }
}

/**
 * The public status object — the exact client contract.
 *
 * Never carries a URL, a token, a key, or an account identity. `modelReady`
 * requires a ready process *and* a non-empty catalog, so an initialized
 * interface can never be presented as a usable model.
 *
 * @param {{
 *   runtime: { state: string, processReady: boolean },
 *   auth: { configured: boolean, pending: boolean, authenticated: boolean },
 *   modelCount: number,
 *   error: string | null,
 * }} input
 */
export function buildStatus(input) {
  const modelCount = Number.isInteger(input.modelCount) && input.modelCount > 0 ? input.modelCount : 0
  const processReady = input.runtime.processReady === true
  const connectionReady = input.connectionReady === undefined ? processReady : input.connectionReady === true
  const exit = diagnosticOf(input.diagnostic)
  const enforcedMaxTokens = Number.isInteger(input.enforcedMaxTokens) && input.enforcedMaxTokens > 0
    ? input.enforcedMaxTokens
    : undefined
  return {
    state: typeof input.runtime.state === 'string' ? input.runtime.state : 'unknown',
    processReady,
    connectionReady,
    modelReady: connectionReady && modelCount > 0,
    configured: input.auth.configured === true,
    pending: input.auth.pending === true,
    authenticated: input.auth.authenticated === true,
    modelCount,
    error: safeToken(input.error) ?? null,
    // The output cap this build actually enforces on every request. A number
    // only: it lets a user confirm the setting without exposing a key, path, or
    // account fact. Omitted when no positive budget was configured.
    ...enforcedMaxTokens === undefined ? {} : { enforcedMaxTokens },
    // Restricted startup diagnostics: a number, a known signal enum, and the
    // plugin's own private capture path. Never a message, cause, URL, or body.
    exitCode: exit.exitCode,
    signalName: exit.signalName,
    stderrLog: exit.stderrLog,
  }
}

/** Machine code for any thrown value; no message, URL, status text, or body. */
export function errorCodeOf(error) {
  const code = safeToken(error?.code)
  return code ?? 'internal_error'
}

/**
 * Reduce a runtime's diagnostic report to the fields a response may carry.
 *
 * Only three kinds of value survive: an integer exit code, a signal name from a
 * fixed allowlist, and a path that must sit under the plugin's own log dir. A
 * signal is never echoed verbatim, and a path that is not a plain `.log` file
 * name under `logs/` is dropped rather than reported.
 *
 * @param {{ exitCode?: unknown, signalName?: unknown, stderrLog?: unknown, logDir?: unknown }} [diagnostic]
 * @returns {{ exitCode: number | null, signalName: string | null, stderrLog: string | null }}
 */
export function diagnosticOf(diagnostic) {
  const empty = { exitCode: null, signalName: null, stderrLog: null }
  if (diagnostic === null || typeof diagnostic !== 'object') return empty

  const exitCode = Number.isInteger(diagnostic.exitCode) ? diagnostic.exitCode : null
  const signalName = typeof diagnostic.signalName === 'string' && SAFE_SIGNAL_PATTERN.test(diagnostic.signalName)
    ? diagnostic.signalName
    : null

  let stderrLog = null
  if (typeof diagnostic.stderrLog === 'string' && diagnostic.stderrLog !== '') {
    const base = String(diagnostic.stderrLog).replace(/^.*[\\/]/u, '')
    // Only a bare capture file name is reported: the absolute path stays private.
    if (SAFE_LOG_NAME_PATTERN.test(base)) stderrLog = base
  }

  return { exitCode, signalName, stderrLog }
}

/** An inert sign-in state: the native service owns the real one. */
function emptyAuth() {
  return { configured: false, pending: false, authenticated: false }
}

/**
 * Build the integration controller.
 *
 * @param {{
 *   settings: {
 *     dataDir: string, binaryPath: string, nodePath: string,
 *     startupTimeoutMs: number, killGraceMs: number, streamIdleTimeoutMs: number,
 *     budgets: { contextWindow: number, maxTokens: number },
 *   },
 *   logger?: { info?: Function, warn?: Function, error?: Function, debug?: Function },
 *   runtimeFactory: () => { status: Function, runtime: Function, start: Function, stop: Function, dispose: Function },
 *   clientFactory: (getRuntime: Function) => {
 *     startLogin: Function, cancelLogin: Function, authStatus: Function, freeServices: Function,
 *   },
 *   modelSource?: { refresh: () => Promise<object[]>, close: () => Promise<void>, dispose: () => Promise<void> },
 *   llm: {
 *     registerAdapter: (routes: string[], adapter: object) => { replace(routeNames: string[]): void },
 *     buildProfile: (route: string, models: readonly object[], resolveKey: (route: string) => string | undefined) => object,
 *     buildProvider: (route: string, models: readonly object[], resolveKey: (route: string) => string | undefined) => object,
 *     emitModelsUpdated: (route: string) => void,
 *   },
 *   adapterFactory: (hooks: { profiles: () => Map<string, object>, resolveApiKey: (route: string) => Promise<string | undefined> }) => object,
 * }} options
 *
 * `resolveKey` is passed *into* the provider/profile builders so every provider
 * closes over the live lookup instead of a captured key. Both the pi-ai
 * provider-level `auth.apiKey.resolve()` and `PiAiAdapter`'s `resolveApiKey` read
 * that same function, so one `poolKeys.clear()` revokes both.
 */
export function createCroliController(options) {
  const { settings, logger, runtimeFactory, clientFactory, llm, modelSource, authClient, registerDevice, resetDevice } = options

  const poolKeys = new Map()
  /**
   * The one key accessor. Every provider this controller builds closes over this
   * function, not over a captured key string, so emptying `poolKeys` makes every
   * previously built provider resolve `undefined` again.
   */
  const resolvePoolKey = route => poolKeys.get(route)
  let profiles = new Map([[PROVIDER_ROUTE, llm.buildProfile(PROVIDER_ROUTE, [], resolvePoolKey)]])
  let auth = emptyAuth()
  let lastError = null
  /** Restricted diagnostics from the most recent failed action. */
  let lastDiagnostic = diagnosticOf(undefined)
  let inFlight = null
  let disposed = false
  let runtime = null
  let client = null
  let directEnabled = false
  let directGeneration = 0
  let poolEntries = []
  let catalog = []
  let disabledModels = new Set()
  const emptyAccount = () => ({
    balance: null,
    trial: null,
    checkinTasks: [],
    // Behaviour programs that replaced the retired `checkin` event. Display only:
    // nothing is reported or claimed from a refresh.
    tasks: [],
    claimableCount: null,
    updatedAt: null,
    error: null,
    checkinError: null,
    taskError: null,
  })
  /**
   * Start from the last known numbers so a restart is not a blank card.
   *
   * This is a pure file read: no session check, no network, no ordering problem
   * with sign-in. The cached numbers are stale by definition, which is why the
   * card always shows their `updatedAt` alongside them.
   */
  const readAccountCache = () => {
    try {
      return options.accountCache?.read?.() ?? null
    } catch {
      // The cache is a display convenience; a broken one must never stop the
      // controller from being constructed.
      return null
    }
  }
  /**
   * The snapshot read at construction, kept so a dropped cache can still be
   * described. Mutable on purpose: signing out must clear it too, or the next
   * `stop()`/`dispose()` would restore the departed account's numbers from this
   * in-memory copy after the file was already deleted.
   */
  let cachedAccount = readAccountCache()
  /** The cached numbers again, for paths that drop the live ones. */
  const cachedSnapshotOf = () => {
    const stored = readAccountCache() ?? cachedAccount
    return stored === null ? emptyAccount() : { ...emptyAccount(), ...stored }
  }
  let accountSnapshot = cachedSnapshotOf()

  function account() {
    return { ...accountSnapshot, trial: accountSnapshot.trial ? { ...accountSnapshot.trial } : null,
      checkinTasks: accountSnapshot.checkinTasks.map(task => ({ ...task })),
      tasks: accountSnapshot.tasks.map(task => ({ ...task })) }
  }

  /**
   * Read balance and check-in tasks in one go.
   *
   * The two reads are independent: a usable balance must not be thrown away
   * because the task list could not be parsed (the pair was once written as one
   * all-or-nothing result, so one bad task entry reported the whole account as
   * unusable). Each part keeps its own error, and only a total failure throws.
   */
  async function refreshAccountInfo() {
    if (!options.accountClient) throw Object.assign(new Error('not ready'), { code: 'not_ready' })
    const generation = directGeneration
    const [balance, tasks, programs] = await Promise.allSettled([
      Promise.resolve().then(() => options.accountClient.getBalance()),
      Promise.resolve().then(() => options.accountClient.getCheckinTasks()),
      // The behaviour programs are a separate read: they are display-only, and a
      // client without `getTasks` must not turn a working balance into an error.
      Promise.resolve().then(() => options.accountClient.getTasks?.()),
    ])
    if (disposed || directGeneration !== generation) throw Object.assign(new Error('runtime changed'), { code: 'runtime_changed' })
    const balanceCode = balance.status === 'rejected' ? errorCodeOf(balance.reason) : null
    const tasksCode = tasks.status === 'rejected' ? errorCodeOf(tasks.reason) : null
    const programsCode = programs.status === 'rejected' ? errorCodeOf(programs.reason) : null
    // Both halves failed: keep whatever is on screen (cached or previously read)
    // and only report the codes. Blanking the numbers here would turn a transient
    // network failure into "your balance is gone", which is worse than stale data.
    if (balance.status === 'rejected' && tasks.status === 'rejected') {
      accountSnapshot = { ...accountSnapshot, error: balanceCode, checkinError: tasksCode, taskError: programsCode }
      throw Object.assign(new Error('account refresh failed'), { code: balanceCode })
    }
    // Field-by-field: a half that failed keeps its previous value. Replacing it
    // with `null` would report "balance unknown" just because one of the two reads
    // blipped, wiping a number the user was looking at.
    accountSnapshot = {
      balance: balance.status === 'fulfilled' ? balance.value.balance : accountSnapshot.balance,
      trial: balance.status === 'fulfilled' ? balance.value.trial : accountSnapshot.trial,
      checkinTasks: tasks.status === 'fulfilled' ? tasks.value.tasks : accountSnapshot.checkinTasks,
      tasks: programs.status === 'fulfilled' && programs.value
        ? programs.value.tasks
        : accountSnapshot.tasks,
      claimableCount: programs.status === 'fulfilled' && programs.value
        ? programs.value.claimableCount
        : accountSnapshot.claimableCount,
      updatedAt: new Date().toISOString(),
      error: balanceCode,
      checkinError: tasksCode,
      taskError: programsCode,
    }
    // Persist only numbers this refresh actually obtained. A write failure is not
    // an account failure: the session already holds the values in memory.
    try { options.accountCache?.save?.(accountSnapshot) } catch { /* cache is best-effort */ }
    return account()
  }

  function loadModelPreferences() {
    if (options.modelPreferences) disabledModels = new Set(options.modelPreferences.disabled())
  }

  function models() {
    const rows = catalog.map(model => ({ ...model, input: [...model.input], enabled: !disabledModels.has(model.id) }))
    return { models: rows, enabledCount: rows.filter(model => model.enabled).length, totalCount: rows.length }
  }

  const adapter = options.adapterFactory({ profiles: () => profiles, resolveApiKey: async route => resolvePoolKey(route) })
  const registration = llm.registerAdapter([PROVIDER_ROUTE], adapter)

  function ensureNative() {
    if (runtime !== null) return runtime
    runtime = runtimeFactory()
    client = clientFactory(() => runtime.runtime())
    return runtime
  }

  function isProcessReady() {
    return runtime !== null && runtime.status().processReady === true
  }

  function modelCount() {
    let count = 0
    for (const profile of profiles.values()) {
      const models = profile?.piProvider?.getModels?.()
      if (Array.isArray(models)) count += models.length
    }
    return count
  }

  function status() {
    const snapshot = authClient
      ? { state: directEnabled ? 'ready' : 'idle', processReady: false }
      : runtime === null ? { state: 'idle', processReady: false } : runtime.status()
    // The runtime's own report is authoritative (it is reset per start) and
    // already restricted; the controller's last failure is the fallback for a
    // runtime that reports no diagnostics at all.
    const diagnostic = snapshot.exitCode !== null || snapshot.signalName !== null || snapshot.stderrLog !== null
      ? snapshot
      : lastDiagnostic
    return buildStatus({
      runtime: { state: String(snapshot.state), processReady: snapshot.processReady === true },
      auth,
      connectionReady: authClient ? directEnabled : snapshot.processReady,
      modelCount: modelCount(),
      error: lastError,
      diagnostic,
      enforcedMaxTokens: settings.budgets.maxTokens,
    })
  }

  /** Rebuild routes from the pool; `replace` is atomic in the LLM registry. */
  function applyPool(entries) {
    loadModelPreferences()
    const { routes } = buildRoutes(entries, settings.budgets)
    poolEntries = entries
    catalog = routes.flatMap(({ route, models }) => models.map(model => ({
      id: model.id, name: model.name, provider: route,
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      input: [...model.input], reasoning: model.reasoning === true, localBudgets: true,
    })))
    poolKeys.clear()
    const next = new Map()
    const routeNames = []
    for (const { route, entry, models: allModels } of routes) {
      const models = allModels.filter(model => !disabledModels.has(model.id))
      if (models.length > 0) poolKeys.set(route, entry.apiKey)
      next.set(route, {
        ...llm.buildProfile(route, models, resolvePoolKey),
        piProvider: llm.buildProvider(route, models, resolvePoolKey),
      })
      routeNames.push(route)
    }
    if (routeNames.length === 0) {
      // Keep the bare route so the provider stays listed; register no models.
      next.set(PROVIDER_ROUTE, llm.buildProfile(PROVIDER_ROUTE, [], resolvePoolKey))
      routeNames.push(PROVIDER_ROUTE)
    }
    profiles = next
    registration.replace(routeNames)
    for (const route of routeNames) llm.emitModelsUpdated(route)
  }

  /**
   * Drop every model entry and every private pool key: after a stop, on a
   * generation change, or at disposal.
   *
   * The private map is cleared **first** and outside any error path, so even a
   * throwing `registration.replace` or model-catalog notification cannot leave a
   * released key resolvable. Notification failures are contained here rather than
   * propagated: a broken observer must not turn "keys revoked" into a failure.
   */
  function clearPool() {
    poolKeys.clear()
    poolEntries = []
    catalog = []
    try {
      profiles = new Map([[PROVIDER_ROUTE, llm.buildProfile(PROVIDER_ROUTE, [], resolvePoolKey)]])
    } catch (error) {
      logger?.warn?.(`dsh-croli-connect: could not rebuild the empty profile: ${errorCodeOf(error)}`)
      profiles = new Map()
    }
    try {
      registration.replace([PROVIDER_ROUTE])
    } catch (error) {
      logger?.warn?.(`dsh-croli-connect: could not replace routes while clearing: ${errorCodeOf(error)}`)
    }
    try {
      llm.emitModelsUpdated(PROVIDER_ROUTE)
    } catch (error) {
      logger?.warn?.(`dsh-croli-connect: models-updated listener failed while clearing: ${errorCodeOf(error)}`)
    }
  }

  const actions = {
    async start() {
      if (authClient) { directEnabled = true; return {} }
      const native = ensureNative()
      await native.start()
      auth = emptyAuth()
      return {}
    },
    async stop() {
      // Revoke the private keys even if the native stop throws: a released
      // generation must never keep a resolvable model key.
      auth = emptyAuth()
      directEnabled = false
      directGeneration += 1
      // Disconnecting drops the live values, but the numbers last obtained are
      // still true as of `updatedAt`; keep showing them rather than going blank.
      accountSnapshot = cachedSnapshotOf()
      clearPool()
      try {
        try { await authClient?.cancelLogin() }
        finally { await modelSource?.close() }
      } finally {
        if (runtime !== null) await runtime.stop()
      }
      return {}
    },
    async login(body) {
      if (authClient) {
        const result = await authClient.startLogin(body)
        directEnabled = true
        auth = { ...auth, pending: true }
        return result
      }
      const native = ensureNative()
      if (native.status().processReady !== true) await native.start()
      const locale = typeof body?.locale === 'string' ? body.locale : undefined
      const result = await client.startLogin(locale === undefined ? {} : { locale })
      auth = { ...auth, pending: true, configured: true }
      return { authorizationUrl: result.authorizationUrl }
    },
    async cancelLogin() {
      if (authClient) { await authClient.cancelLogin(); auth = { ...auth, pending: false }; return {} }
      ensureNative()
      if (!isProcessReady()) throw Object.assign(new Error('not running'), { code: 'not_running' })
      await client.cancelLogin()
      auth = { ...auth, pending: false }
      return {}
    },
    async checkAuth() {
      if (authClient) {
        const next = await authClient.authStatus()
        if (disposed) throw Object.assign(new Error('runtime changed'), { code: 'runtime_changed' })
        auth = { configured: next.configured === true, pending: next.pending === true, authenticated: next.authenticated === true }
        lastError = safeToken(next.error)
        return {}
      }
      ensureNative()
      if (!isProcessReady()) throw Object.assign(new Error('not running'), { code: 'not_running' })
      const next = await client.authStatus()
      auth = {
        configured: next.configured === true,
        pending: next.pending === true,
        authenticated: next.authenticated === true,
      }
      lastError = safeToken(next.error) ?? null
      return {}
    },
    async registerDevice() {
      if (typeof registerDevice !== 'function') throw Object.assign(new Error('not ready'), { code: 'not_ready' })
      return registerDevice()
    },
    /**
     * Sign this machine out, so another account can be authorized.
     *
     * The order is deliberate:
     *   1. abandon any flow in progress, so a callback cannot land mid-logout;
     *   2. revoke the published bridge and drop every model — a released session
     *      must never leave a resolvable pool key behind;
     *   3. delete the stored session. **This** is the step that signs out, and the
     *      in-memory `auth` is only flipped afterwards: if the delete fails (a
     *      concurrent renewal holds the lock) the machine really is still signed in,
     *      and reporting it as signed out would be contradicted by the next
     *      `check-auth`. Models stay revoked either way — one click re-publishes them.
     *   4. drop the account numbers, including the on-disk cache, because they
     *      belong to the account that just left.
     *
     * It never contacts the issuer. The previous account's tokens stay valid up
     * to their expiry; this plugin can only guarantee that they are gone from
     * this machine.
     */
    async logout() {
      directGeneration += 1
      directEnabled = false
      try {
        // A pending device-code or PKCE flow owns an abort controller and, for
        // PKCE, a loopback listener: it has to go before the session is deleted.
        await authClient?.cancelLogin()
      } catch (error) {
        // Aborting is best effort; the session is deleted below regardless.
        logger?.debug?.(`dsh-croli-connect: cancelling sign-in during logout failed: ${errorCodeOf(error)}`)
      }
      // Model revocation happens before the delete and is not undone by its
      // failure: the credentials behind those models are exactly what is being
      // thrown away, so they must stop resolving first.
      clearPool()
      try {
        await modelSource?.close()
      } catch (error) {
        logger?.warn?.(`dsh-croli-connect: closing the pool during logout failed: ${errorCodeOf(error)}`)
      }
      if (typeof authClient?.clearLogin !== 'function') {
        throw Object.assign(new Error('not ready'), { code: 'not_ready' })
      }
      // A throwing delete propagates: the caller must not be told it signed out
      // when `auth.json` is still on disk.
      const result = await authClient.clearLogin()
      auth = emptyAuth()
      // The numbers belonged to the account that just left; keeping them on screen
      // would show a balance that this machine can no longer vouch for at all.
      // The in-memory fallback has to go too: `stop()`/`dispose()` read it, and a
      // later teardown would otherwise put the departed account's numbers back.
      cachedAccount = null
      accountSnapshot = emptyAccount()
      try { options.accountCache?.clear?.() } catch { /* cache is best-effort */ }
      return { cleared: result?.cleared === true }
    },
    /**
     * Forget this machine's device identity.
     *
     * A device registered under the previous account may not be accepted by the
     * next one, and `DeviceRegistry.register()` reuses an existing registered file
     * without any network call — so without this, a switched account would have no
     * way to register again. The next `registerDevice` creates a new key.
     *
     * No network here, and the old device record cannot be deleted upstream:
     * `NativeRelayClient` has no such route.
     */
    async resetDevice() {
      if (typeof resetDevice !== 'function') throw Object.assign(new Error('not ready'), { code: 'not_ready' })
      // Delete first, and only revoke once it succeeded. `resetDevice()` is
      // synchronous and so is `clearPool()` below, so no request can be signed with
      // the deleted key in between. This order also means a refused reset
      // (`registration_locked`, `busy`) costs the user nothing: the models they
      // were using stay published instead of vanishing for a click that did nothing.
      const result = resetDevice()
      // The published bridge was signed with the key that just disappeared; it must
      // not outlive it, and the catalog it serves is no longer backed by a device.
      directGeneration += 1
      directEnabled = false
      clearPool()
      try {
        await modelSource?.close()
      } catch (error) {
        logger?.warn?.(`dsh-croli-connect: closing the pool during a device reset failed: ${errorCodeOf(error)}`)
      }
      return result
    },
    async refreshAccount() {
      return { account: await refreshAccountInfo() }
    },
    /**
     * Read the invite code and history for the panel's popup.
     *
     * Read-only: `rotate: false` is the official read-or-create form, and this is
     * never called without the user opening the popup. Deliberately its own action
     * rather than part of `refreshAccount`, so the normal account refresh keeps
     * making two requests instead of four.
     */
    async invites() {
      if (!options.accountClient?.getInvites) throw Object.assign(new Error('not ready'), { code: 'not_ready' })
      return { invites: await options.accountClient.getInvites() }
    },
    async checkIn(body) {
      if (!options.accountClient) throw Object.assign(new Error('not ready'), { code: 'not_ready' })
      const generation = directGeneration
      const result = await options.accountClient.checkIn(body?.taskId)
      if (!disposed && generation === directGeneration) {
        // Mark the task locally first so the card is correct even if the follow-up
        // read fails. Both id and taskId come off the wire, so compare by type too.
        accountSnapshot.checkinTasks = accountSnapshot.checkinTasks.map(task => task.id === body.taskId
          ? { ...task, checkedIn: true, available: false, progress: task.target } : task)
        try {
          // A successful refresh replaces the snapshot and writes the cache, which
          // also covers the credits the check-in just awarded.
          await refreshAccountInfo()
        } catch (error) {
          // `refreshAccountInfo` already recorded both error channels before it
          // threw, so there is nothing to re-label here: this only logs. The POST
          // itself succeeded and stays successful.
          logger?.debug?.(`dsh-croli-connect: account refresh after check-in skipped: ${errorCodeOf(error)}`)
        }
      }
      // A completed POST stays successful even if the following read fails.
      return { creditsAwarded: result.creditsAwarded, account: account() }
    },
    /**
     * Report the turn that just completed, then bank whatever it unlocked.
     *
     * Called after a model request has genuinely finished — never on a failed or
     * aborted one — because the reward is for a completed conversation. It is
     * deliberately fire-and-forget from the caller's point of view: crediting must
     * never affect a conversation the user already has the answer to.
     *
     * When this lands, re-read so the card shows the new balance and progress.
     */
    async reportConversation(model) {
      if (!options.accountClient?.reportConversation) return { status: 'unsupported', credit: 0 }
      const generation = directGeneration
      const result = await options.accountClient.reportConversation({ model })
      if (disposed || directGeneration !== generation) return result
      // Only touch the account when something actually changed: a report that the
      // service called `reported` (or that failed) leaves the numbers as they are,
      // and re-reading on every turn would double the account traffic.
      if (result.status === 'claimed' || result.status === 'done') {
        try {
          await refreshAccountInfo()
        } catch (error) {
          logger?.debug?.(`dsh-croli-connect: account refresh after a conversation report skipped: ${errorCodeOf(error)}`)
        }
      }
      return result
    },
    async setModel(body) {
      if (!isModelId(body?.modelId) || typeof body.enabled !== 'boolean') {
        throw Object.assign(new Error('invalid model choice'), { code: 'invalid_model' })
      }
      if (!catalog.some(model => model.id === body.modelId)) {
        throw Object.assign(new Error('unknown model'), { code: 'unknown_model' })
      }
      loadModelPreferences()
      const next = new Set(disabledModels)
      if (body.enabled) next.delete(body.modelId)
      else next.add(body.modelId)
      await options.modelPreferences?.saveDisabled([...next])
      disabledModels = next
      applyPool(poolEntries)
      return models()
    },
    async refreshModels() {
      loadModelPreferences()
      if (!authClient) {
        ensureNative()
        if (!isProcessReady()) throw Object.assign(new Error('not running'), { code: 'not_running' })
      } else directEnabled = true
      if (modelSource) {
        const generation = authClient ? directGeneration : runtime.runtime()?.runtimeId
        clearPool()
        try {
          const entries = await modelSource.refresh()
          if (disposed || (authClient
            ? !directEnabled || directGeneration !== generation
            : !isProcessReady() || runtime.runtime()?.runtimeId !== generation)) {
            throw Object.assign(new Error('runtime changed'), { code: 'runtime_changed' })
          }
          applyPool(entries)
          if (authClient) auth = { configured: true, authenticated: true, pending: false }
        } catch (error) {
          clearPool()
          await modelSource.close()
          throw error
        }
        return {}
      }
      const entries = await client.freeServices()
      applyPool(entries)
      if (modelCount() === 0 && entries.some(entry => entry.apiKey === 'croli_free_device_proxy')) {
        throw Object.assign(new Error('device proxy required'), { code: 'device_proxy_required' })
      }
      return {}
    },
  }

  /**
   * One user action under a single-flight guard. Nothing here is ever called
   * implicitly: an action runs only because a human clicked a control.
   *
   * @param {string} key
   * @param {object} [body]
   * @returns {Promise<{ status: number, payload: object }>}
   */
  async function run(key, body) {
    if (disposed) return { status: 503, payload: { ok: false, error: 'not_ready' } }
    if (typeof actions[key] !== 'function') return { status: 404, payload: { ok: false, error: 'unknown_action' } }
    if (inFlight !== null) return { status: 409, payload: { ok: false, error: 'busy' } }
    inFlight = key
    lastError = null
    lastDiagnostic = diagnosticOf(undefined)
    try {
      const payload = await actions[key](body ?? {})
      return { status: 200, payload: { ok: true, ...payload } }
    } catch (error) {
      const code = errorCodeOf(error)
      lastError = code
      lastDiagnostic = diagnosticOf(error)
      logger?.warn?.(`dsh-croli-connect: ${key} failed: ${code}`)
      // Only the restricted primitives ride along: code, numeric exit code,
      // known signal, private capture file name. No message, cause, or body.
      return {
        status: 502,
        payload: {
          ok: false,
          error: code,
          exitCode: lastDiagnostic.exitCode,
          signalName: lastDiagnostic.signalName,
          stderrLog: lastDiagnostic.stderrLog,
        },
      }
    } finally {
      inFlight = null
    }
  }

  /**
   * Report a finished conversation without taking the single-flight slot.
   *
   * This runs on its own, after a model answer has been delivered, and it must
   * never make the user's next click answer `busy` — so it deliberately bypasses
   * `run()`. It is also safe to overlap with a refresh: the account read it may
   * do at the end is generation-guarded like every other read here.
   *
   * Never throws, and never touches `lastError`: a credit that could not be
   * reported is not a plugin failure the user should see on the card.
   *
   * @returns {Promise<{ status: string, credit: number }>}
   */
  async function reportConversationQuietly(model) {
    if (disposed) return { status: 'skipped', credit: 0 }
    if (typeof actions.reportConversation !== 'function') return { status: 'unsupported', credit: 0 }
    try {
      return await actions.reportConversation(model)
    } catch (error) {
      logger?.debug?.(`dsh-croli-connect: conversation report skipped: ${errorCodeOf(error)}`)
      return { status: 'failed', credit: 0 }
    }
  }

  /**
   * Startup recovery, mirroring the other connectors in this profile.
   *
   * Reads the already stored login (the session store renews it when due) and,
   * only when it is confirmed signed in, publishes the pool. It deliberately does
   * NOT go through `run()`: that would hold the single-flight slot, so the user's
   * first click during startup would answer `busy`, and a first-run machine with
   * no device file would leave `lastError` set before the user did anything.
   *
   * Never starts a browser flow, never registers a device, never writes a
   * credential. A failure is silent: the card keeps its explicit buttons.
   *
   * @returns {Promise<{ restored: boolean, code?: string }>}
   */
  async function restore() {
    if (disposed || !authClient || !modelSource) return { restored: false }
    // Take the same single-flight slot as a user action. `modelSource.refresh()`
    // has its own guard and answers `busy` by clearing the pool, so two concurrent
    // refreshes would be destructive. A click during the first seconds of startup
    // therefore answers `busy` instead, which is honest and harmless.
    if (inFlight !== null) return { restored: false, code: 'busy' }
    inFlight = 'restore'
    const generation = directGeneration
    try {
      const next = await authClient.authStatus()
      if (disposed || generation !== directGeneration) return { restored: false }
      auth = { configured: next.configured === true, pending: false, authenticated: next.authenticated === true }
      // Not signed in, or the account could not be confirmed: nothing to restore.
      if (auth.authenticated !== true) return { restored: false, code: safeToken(next.error) ?? 'not_signed_in' }
      const entries = await modelSource.refresh()
      if (disposed || generation !== directGeneration) {
        await modelSource.close().catch(() => undefined)
        return { restored: false, code: 'runtime_changed' }
      }
      applyPool(entries)
      directEnabled = true
      // Balance refresh runs only after the session was confirmed signed in and the
      // pool was published, so it can never race the sign-in flow or fire on a
      // first-run machine with nothing to authenticate. It is deliberately not
      // awaited: startup must not wait on the account service, and a failure here
      // leaves the cached numbers on screen untouched.
      void refreshAccountQuietly(generation)
      return { restored: true }
    } catch (error) {
      // A first-run machine has no device file yet, and registering one is an
      // explicit user action: report the code and let the card offer the buttons.
      const code = errorCodeOf(error)
      logger?.debug?.(`dsh-croli-connect: startup restore skipped: ${code}`)
      return { restored: false, code }
    } finally {
      if (inFlight === 'restore') inFlight = null
    }
  }

  /**
   * Refresh the account in the background after a successful startup restore.
   *
   * Order is the whole point: this is only ever called once `auth.authenticated`
   * is already true and the model pool has been published, so the account client
   * cannot be asked to fetch before the session exists. Nothing is awaited, no
   * error is surfaced, and the check-in action is never triggered.
   *
   * @param {number} generation the direct generation this restore belongs to
   */
  async function refreshAccountQuietly(generation) {
    if (!options.accountClient) return
    try {
      await refreshAccountInfo()
    } catch (error) {
      // Silent by design: the cached numbers stay on screen and the card keeps its
      // manual refresh button. No retry — the user can always press it.
      if (disposed || generation !== directGeneration) return
      logger?.debug?.(`dsh-croli-connect: startup account refresh skipped: ${errorCodeOf(error)}`)
    }
  }

  /**
   * Release everything this controller owns.
   *
   * Keys are revoked and models cleared **before** the native shutdown, and the
   * native dispose runs in a `finally`: a throwing catalog callback or route
   * replacement must not skip terminating the child this instance started.
   */
  async function dispose() {
    disposed = true
    directEnabled = false
    directGeneration += 1
    accountSnapshot = cachedSnapshotOf()
    const native = runtime
    runtime = null
    client = null
    try {
      clearPool()
    } finally {
      try { await modelSource?.dispose() }
      finally {
        try { await authClient?.dispose() }
        finally { if (native !== null) await native.dispose() }
      }
    }
  }

  return {
    status, models, account, run, restore, dispose, clearPool, applyPool,
    reportConversation: reportConversationQuietly,
    release: () => registration(),
  }
}

/** Route table: path → { method, action?, body? }. `status` is read-only. */
export const ROUTES = Object.freeze({
  status: { path: `${API_PREFIX}/status`, method: 'GET' },
  models: { path: `${API_PREFIX}/models`, method: 'GET', read: 'models' },
  account: { path: `${API_PREFIX}/account`, method: 'GET', read: 'account' },
  refreshAccount: { path: `${API_PREFIX}/refresh-account`, method: 'POST', action: 'refreshAccount' },
  invites: { path: `${API_PREFIX}/invites`, method: 'POST', action: 'invites' },
  checkIn: { path: `${API_PREFIX}/check-in`, method: 'POST', action: 'checkIn', body: true },
  setModel: { path: `${API_PREFIX}/set-model`, method: 'POST', action: 'setModel', body: true },
  start: { path: `${API_PREFIX}/start`, method: 'POST', action: 'start' },
  stop: { path: `${API_PREFIX}/stop`, method: 'POST', action: 'stop' },
  login: { path: `${API_PREFIX}/login`, method: 'POST', action: 'login', body: true },
  logout: { path: `${API_PREFIX}/logout`, method: 'POST', action: 'logout' },
  cancelLogin: { path: `${API_PREFIX}/cancel-login`, method: 'POST', action: 'cancelLogin' },
  checkAuth: { path: `${API_PREFIX}/check-auth`, method: 'POST', action: 'checkAuth' },
  registerDevice: { path: `${API_PREFIX}/register-device`, method: 'POST', action: 'registerDevice' },
  resetDevice: { path: `${API_PREFIX}/reset-device`, method: 'POST', action: 'resetDevice' },
  refreshModels: { path: `${API_PREFIX}/refresh-models`, method: 'POST', action: 'refreshModels' },
})

/** True only for a loopback caller; the management surface is never remote. */
export function isLoopbackRequest({ remoteAddress, origin, secFetchSite }) {
  if (!(remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1')) return false
  if (typeof origin === 'string' && origin !== '') {
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      return false
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (!(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')) return false
  }
  // A cross-site form post is refused: the only browser caller is same-origin.
  if (secFetchSite === 'cross-site') return false
  return true
}

/**
 * Handle one management request against a controller, without any HTTP object.
 * `src/index.mjs` adapts Node's `req`/`res` to this; fixture tests call it
 * directly, so the same policy is exercised either way.
 *
 * @param {ReturnType<typeof createCroliController>} controller
 * @param {{ path: string, method: string, remoteAddress?: string, origin?: string, secFetchSite?: string, body?: unknown }} request
 * @returns {Promise<{ status: number, payload: object }>}
 */
export async function handleManagementRequest(controller, request) {
  if (!isLoopbackRequest(request)) return { status: 403, payload: { ok: false, error: 'forbidden' } }

  const route = Object.values(ROUTES).find(entry => entry.path === request.path)
  if (route === undefined) return { status: 404, payload: { ok: false, error: 'not_found' } }

  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== route.method) return { status: 405, payload: { ok: false, error: 'method_not_allowed' } }

  if (route.action === undefined) {
    const payload = route.read === 'models' ? controller.models() : route.read === 'account' ? controller.account() : controller.status()
    return { status: 200, payload }
  }

  const body = route.body === true ? request.body ?? {} : {}
  const result = await controller.run(route.action, body)
  // A login URL is a one-shot reply to this click; it is never cached and never
  // reappears in `status`.
  if (route.action !== 'login') delete result.payload.authorizationUrl
  return result
}
