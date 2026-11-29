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
 *     It is owned by `native-runtime.mjs` / `croli-client.mjs` and never reaches
 *     a model request, a model descriptor, or a status payload.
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
export const DEFAULT_CONTEXT_WINDOW = 131_072
export const DEFAULT_MAX_TOKENS = 8_192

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
 * @param {readonly object[]} entries sanitised pool entries from `croli-client`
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

    const models = entry.models.map(modelId => ({
      id: modelId,
      name: modelId,
      api: 'openai-completions',
      provider: route,
      // Anthropic's SDK adds /v1/messages itself; Chat Completions keeps /v1.
      baseUrl: modelId === 'claude-opus-5.5' ? entry.endpoint.replace(/\/v1\/?$/u, '') : entry.endpoint,
      input: ['text'],
      ...modelCapabilities(modelId),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: budgets.contextWindow,
      maxTokens: budgets.maxTokens,
    }))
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
  const { settings, logger, runtimeFactory, clientFactory, llm, modelSource, authClient, registerDevice } = options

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
    const { routes } = buildRoutes(entries, settings.budgets)
    poolKeys.clear()
    const next = new Map()
    const routeNames = []
    for (const { route, entry, models } of routes) {
      poolKeys.set(route, entry.apiKey)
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
    async refreshModels() {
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

  return { status, run, dispose, clearPool, applyPool, release: () => registration() }
}

/** Route table: path → { method, action?, body? }. `status` is read-only. */
export const ROUTES = Object.freeze({
  status: { path: `${API_PREFIX}/status`, method: 'GET' },
  start: { path: `${API_PREFIX}/start`, method: 'POST', action: 'start' },
  stop: { path: `${API_PREFIX}/stop`, method: 'POST', action: 'stop' },
  login: { path: `${API_PREFIX}/login`, method: 'POST', action: 'login', body: true },
  cancelLogin: { path: `${API_PREFIX}/cancel-login`, method: 'POST', action: 'cancelLogin' },
  checkAuth: { path: `${API_PREFIX}/check-auth`, method: 'POST', action: 'checkAuth' },
  registerDevice: { path: `${API_PREFIX}/register-device`, method: 'POST', action: 'registerDevice' },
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

  if (route.action === undefined) return { status: 200, payload: controller.status() }

  const body = route.body === true ? request.body ?? {} : {}
  const result = await controller.run(route.action, body)
  // A login URL is a one-shot reply to this click; it is never cached and never
  // reappears in `status`.
  if (route.action !== 'login') delete result.payload.authorizationUrl
  return result
}
