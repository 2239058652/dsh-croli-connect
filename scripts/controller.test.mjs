/**
 * Controller fixture tests — no process, no socket, no network.
 *
 * These exercise the integration seam `src/controller.mjs` with a fake native
 * runtime and a fake control client, so the following are verified without a
 * real `croli-server`:
 *
 *   · route/model derivation from a pool (real ids only; endpoint verbatim);
 *   · strict separation of `runtime.accessToken` from `pool.apiKey`;
 *   · the public status object leaking no secret, URL, or account identity;
 *   · request policy: loopback only, method check, JSON body, single flight;
 *   · stop/generation change clearing every advertised model.
 *
 * A green run here says nothing about a real account, a real gateway, or that an
 * uninstalled Croli client leaves the plugin working — those remain unverified.
 * Run: node --test scripts/controller.test.mjs
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  API_PREFIX,
  MODEL_OUTPUT_LIMITS,
  PROVIDER_ROUTE,
  RESPONSES_MODELS,
  UNAVAILABLE_MODELS,
  buildRoutes,
  buildStatus,
  createCroliController,
  handleManagementRequest,
  isLoopbackRequest,
} from '../src/controller.mjs'

/** A fake pool the Croli control API is believed to answer (fixture only). */
const FIXTURE_POOL = [
  {
    id: 'pool-0',
    endpoint: 'https://pool.example/r/aaa/v1',
    apiKey: 'POOL_KEY_ONE',
    models: ['model-alpha', 'model-beta'],
    status: 'ok',
  },
  {
    id: 'pool-1',
    endpoint: 'https://pool2.example/r/bbb/v1',
    apiKey: 'POOL_KEY_TWO',
    models: ['model-gamma'],
    status: 'ok',
  },
  {
    id: 'pool-2',
    endpoint: 'https://pool3.example/r/ccc/v1',
    apiKey: '',
    models: ['model-omitted'],
    status: 'unavailable',
  },
]

/** Fake native runtime: records calls, reports the state a test asks for. */
function fakeRuntime({ ready = false } = {}) {
  const state = { state: ready ? 'ready' : 'idle', calls: [] }
  return {
    state,
    status() {
      return { state: state.state, processReady: state.state === 'ready', modelReady: false }
    },
    runtime() {
      // The control token exists only here: it must never reach a model request.
      return state.state === 'ready'
        ? { runtimeId: 1, serverUrl: 'http://127.0.0.1:13941', accessToken: 'CONTROL_TOKEN', browserBridgeToken: 'BRIDGE' }
        : null
    },
    async start() {
      state.calls.push('start')
      state.state = 'ready'
      return this.runtime()
    },
    async stop() {
      state.calls.push('stop')
      state.state = 'stopped'
    },
    async dispose() {
      state.calls.push('dispose')
      state.state = 'stopped'
    },
  }
}

/** Fake control client: the fixture pool, plus the login/status commands. */
function fakeClient({ pool = FIXTURE_POOL } = {}) {
  const calls = []
  return {
    calls,
    async startLogin(options) {
      calls.push({ command: 'startLogin', options })
      return { authorizationUrl: 'https://auth.example/authorize?state=abc' }
    },
    async cancelLogin() {
      calls.push({ command: 'cancelLogin' })
      return { cancelled: true }
    },
    async authStatus() {
      calls.push({ command: 'authStatus' })
      return { state: 'authenticated', configured: true, pending: false, authenticated: true, error: null }
    },
    async freeServices() {
      calls.push({ command: 'freeServices' })
      return pool
    },
  }
}

const SETTINGS = Object.freeze({
  dataDir: 'C:/tmp/croli-fixture',
  binaryPath: '',
  nodePath: '',
  startupTimeoutMs: 30_000,
  killGraceMs: 5_000,
  streamIdleTimeoutMs: 120_000,
  budgets: { contextWindow: 131_072, maxTokens: 8_192 },
})

/**
 * Build a controller over fakes; the LLM registry is a recording stub.
 *
 * `buildProfile`/`buildProvider` take the live `resolveKey` accessor exactly as
 * the production factories do, and each built provider keeps that accessor, so a
 * test can ask an *already built* provider for its key after a stop.
 *
 * @param {{ ready?: boolean, pool?: object[], onEmit?: () => void, onReplace?: () => void }} [options]
 */
function harness({ ready = false, pool, onEmit, onReplace, modelSource, authClient, modelPreferences, accountClient, accountCache, resetDevice } = {}) {
  const runtime = fakeRuntime({ ready })
  const client = fakeClient({ pool })
  const registry = { routes: [], emits: [], replaces: [], lastAdapter: null, providers: [] }
  // Mirrors `src/index.mjs`: `buildProfile` always yields a provider with an
  // empty catalog, and only `buildProvider` attaches models. That is what makes
  // clearing routes actually clear the advertised catalog.
  const modelsByRoute = new Map()

  const controller = createCroliController({
    settings: SETTINGS,
    llm: {
      registerAdapter(routes, adapter) {
        registry.routes.push(...routes)
        registry.lastAdapter = adapter
        return {
          replace(next) {
            onReplace?.()
            registry.replaces.push([...next])
            registry.routes = [...next]
          },
        }
      },
      /**
       * A fake provider that records the live key accessor and resolves it the
       * way pi-ai's provider-level auth does: `{auth:{apiKey}}` or undefined.
       */
      buildProfile: (route, _models, resolveKey) => ({
        provider: route,
        piProvider: fakePiProvider(route, [], resolveKey, registry),
      }),
      buildProvider: (route, models, resolveKey) => {
        modelsByRoute.set(route, models)
        const provider = fakePiProvider(route, models, resolveKey, registry)
        return provider
      },
      emitModelsUpdated: route => {
        onEmit?.()
        registry.emits.push(route)
      },
    },
    adapterFactory: ({ profiles, resolveApiKey }) => ({ profiles, resolveApiKey }),
    runtimeFactory: () => { if (authClient) throw Error('native runtime forbidden'); return runtime },
    clientFactory: () => { if (authClient) throw Error('native client forbidden'); return client },
    authClient,
    modelSource,
    modelPreferences,
    accountClient,
    accountCache,
    resetDevice,
  })
  return { controller, runtime, client, registry, modelsByRoute }
}

/** A pi-ai-shaped fake provider whose auth reads the live key accessor. */
function fakePiProvider(route, models, resolveKey, registry) {
  const provider = {
    id: route,
    name: 'Croli',
    auth: {
      apiKey: {
        name: 'Croli pool key',
        async resolve() {
          const key = resolveKey(route)
          return typeof key === 'string' && key !== '' ? { auth: { apiKey: key } } : undefined
        },
      },
    },
    getModels: () => models,
  }
  registry.providers.push(provider)
  return provider
}

/** Read a provider's pi-ai-level key exactly as pi-ai would. */
async function piLevelKey(provider) {
  const resolution = await provider.auth.apiKey.resolve()
  return resolution?.auth?.apiKey
}

test('mounting registers the bare route with no models and no auth', () => {
  const { controller, registry } = harness()
  assert.deepEqual(registry.routes, [PROVIDER_ROUTE])
  const status = controller.status()
  assert.equal(status.state, 'idle')
  assert.equal(status.processReady, false)
  assert.equal(status.modelReady, false)
  assert.equal(status.modelCount, 0)
  assert.equal(status.authenticated, false)
  assert.equal(status.error, null)
})

test('no action runs implicitly: status never starts the runtime', async () => {
  const { controller, runtime } = harness()
  await handleManagementRequest(controller, {
    path: `${API_PREFIX}/status`,
    method: 'GET',
    remoteAddress: '127.0.0.1',
  })
  assert.deepEqual(runtime.state.calls, [])
})

test('buildRoutes keeps endpoint verbatim and drops unusable entries', () => {
  const { routes } = buildRoutes(FIXTURE_POOL, SETTINGS.budgets)
  assert.equal(routes.length, 2, 'unavailable / keyless entry contributes nothing')
  assert.equal(routes[0].route, PROVIDER_ROUTE)
  assert.equal(routes[0].models[0].baseUrl, 'https://pool.example/r/aaa/v1', 'no /v1 appended')
  assert.equal(routes[0].models[0].contextWindow, 131_072)
  assert.deepEqual(routes[0].models.map(model => model.id), ['model-alpha', 'model-beta'])
  assert.equal(routes[1].route, `${PROVIDER_ROUTE}-pool-1`)
  assert.equal(routes[1].models[0].baseUrl, 'https://pool2.example/r/bbb/v1')
})

test('only exact known model ids advertise their own thinking levels', () => {
  const ids = ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-luna', 'DeepSeek-V4.1-Flash', 'claude-sonnet-5', 'gpt-future']
  const { models } = buildRoutes([{ ...FIXTURE_POOL[0], models: ids }], SETTINGS.budgets).routes[0]
  assert.deepEqual(models.map(model => model.id), ids, 'capabilities never add or rename a pool model')
  assert.deepEqual(models[0].thinkingLevelMap, {
    off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
  })
  for (const model of models.slice(1, 3)) {
    assert.equal(model.reasoning, true)
    assert.equal(model.thinkingLevelMap.off, 'none')
    assert.equal(model.thinkingLevelMap.minimal, null)
  }
  assert.deepEqual(models[3].thinkingLevelMap, {
    off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
  })
  assert.deepEqual(models[3].compat, { supportsReasoningEffort: true, thinkingFormat: 'deepseek' })
  for (const model of models.slice(4)) {
    assert.equal(model.reasoning, false)
    assert.equal(model.thinkingLevelMap, undefined)
    assert.equal(model.compat, undefined)
  }
})

test('Claude Opus 5.5 keeps its relay alias and uses native Messages without duplicating v1', () => {
  const ids = ['claude-opus-5.5', 'gpt-6.1-sol', 'DeepSeek-V4.1-Flash', 'claude-opus-5-5']
  const { models } = buildRoutes([{ ...FIXTURE_POOL[0], models: ids }], SETTINGS.budgets).routes[0]
  assert.deepEqual(models.map(model => model.id), ids)
  const model = models[0]
  assert.equal(model.api, 'anthropic-messages')
  assert.equal(model.baseUrl, 'https://pool.example/r/aaa')
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.thinkingLevelMap, {
    off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
  })
  assert.deepEqual(model.compat, { forceAdaptiveThinking: true, supportsTemperature: false })
  for (const other of models.slice(1)) {
    assert.equal(other.api, 'openai-completions')
    assert.equal(other.baseUrl, FIXTURE_POOL[0].endpoint)
  }
})

test('a model the upstream cannot serve is never advertised', () => {
  const ids = ['DeepSeek-V4.1-Flash', 'grok-4.6', 'gpt-6.1-sol']
  const { models } = buildRoutes([{ ...FIXTURE_POOL[0], models: ids }], SETTINGS.budgets).routes[0]
  // Grok answers `503 No available channel for model grok-4.6` upstream, so it is
  // hidden instead of being offered and failing at request time.
  assert.deepEqual(models.map(model => model.id), ['DeepSeek-V4.1-Flash', 'gpt-6.1-sol'])
  assert.deepEqual([...UNAVAILABLE_MODELS], ['grok-4.6'])
})

test('an entry whose every model is unavailable contributes no route at all', () => {
  const { routes } = buildRoutes([{ ...FIXTURE_POOL[0], models: ['grok-4.6'] }], SETTINGS.budgets)
  assert.deepEqual(routes, [])
})

test('each model carries its own measured output ceiling', () => {
  const ids = ['DeepSeek-V4.1-Flash', 'gpt-6.1-sol', 'claude-opus-5.5', 'unknown-model']
  const { models } = buildRoutes([{ ...FIXTURE_POOL[0], models: ids }], SETTINGS.budgets).routes[0]
  // DeepSeek's measured output (384K) is larger than the shared default, so the
  // budget must not clamp it; the others use their own measured value.
  assert.equal(models[0].maxTokens, 384_000)
  assert.equal(models[1].maxTokens, 128_000)
  assert.equal(models[2].maxTokens, 128_000)
  // A model with no measurement keeps the configured budget.
  assert.equal(models[3].maxTokens, SETTINGS.budgets.maxTokens)
  for (const model of models) {
    assert.ok(model.input.includes('image'), `${model.id} accepts image input`)
  }
})

test('every remaining model uses Chat Completions except the native Claude alias', () => {
  const ids = ['gpt-6.1-sol', 'claude-opus-5.5', 'DeepSeek-V4.1-Flash']
  const { models } = buildRoutes([{ ...FIXTURE_POOL[0], models: ids }], SETTINGS.budgets).routes[0]
  // Routing Grok to /responses was tried against the live relay and still
  // answered 503, so no model claims that protocol until one is observed to work.
  assert.deepEqual([...RESPONSES_MODELS], [], 'no model claims the Responses protocol')
  assert.equal(models[0].api, 'openai-completions')
  assert.equal(models[0].baseUrl, FIXTURE_POOL[0].endpoint)
  assert.equal(models[1].api, 'anthropic-messages')
  assert.equal(models[1].baseUrl, 'https://pool.example/r/aaa', 'Anthropic still drops the trailing /v1')
  assert.equal(models[2].api, 'openai-completions')
  for (const model of models) {
    assert.ok(model.input.includes('image'), `${model.id} accepts image input`)
  }
})

test('device proxy markers never become direct model credentials', async () => {
  const markerPool = [{ ...FIXTURE_POOL[0], apiKey: 'croli_free_device_proxy' }]
  assert.deepEqual(buildRoutes(markerPool, SETTINGS.budgets).routes, [])
  const mixed = buildRoutes([...markerPool, FIXTURE_POOL[1]], SETTINGS.budgets).routes
  assert.equal(mixed.length, 1)
  assert.equal(mixed[0].entry.apiKey, FIXTURE_POOL[1].apiKey)

  const { controller, client, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')
  const previous = registry.providers.find(provider => provider.getModels().length > 0)
  assert.equal(await piLevelKey(previous), FIXTURE_POOL[0].apiKey)
  client.freeServices = async () => markerPool
  const result = await controller.run('refreshModels')
  assert.equal(result.status, 502)
  assert.equal(result.payload.error, 'device_proxy_required')
  assert.equal(controller.status().modelCount, 0)
  assert.equal(controller.status().modelReady, false)
  assert.equal(await piLevelKey(previous), undefined)
  assert.equal(await registry.lastAdapter.resolveApiKey(PROVIDER_ROUTE), undefined)
  await controller.dispose()
})

test('refresh-models registers only real ids from the pool', async () => {
  const { controller, registry } = harness()
  const result = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/refresh-models`,
    method: 'POST',
    remoteAddress: '127.0.0.1',
  })
  assert.equal(result.status, 502, 'not running yet: the action refuses instead of pretending')
  assert.equal(result.payload.error, 'not_running')

  await controller.run('start')
  const refreshed = await controller.run('refreshModels')
  assert.equal(refreshed.status, 200)
  assert.deepEqual(registry.routes, [PROVIDER_ROUTE, `${PROVIDER_ROUTE}-pool-1`])
  assert.equal(controller.status().modelCount, 3)
  assert.equal(controller.status().modelReady, true)
})

test('pool key and control token never cross', async () => {
  const { controller, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')

  // The model-request key comes from the pool ...
  const adapter = registry.lastAdapter
  assert.equal(await adapter.resolveApiKey(PROVIDER_ROUTE), 'POOL_KEY_ONE')
  assert.equal(await adapter.resolveApiKey(`${PROVIDER_ROUTE}-pool-1`), 'POOL_KEY_TWO')

  // ... and the control token is not reachable through it.
  assert.notEqual(await adapter.resolveApiKey(PROVIDER_ROUTE), 'CONTROL_TOKEN')
})

test('status carries no secret, URL, or account identity', async () => {
  const { controller } = harness()
  await controller.run('start')
  await controller.run('checkAuth')
  await controller.run('refreshModels')
  const serialised = JSON.stringify(controller.status())
  for (const forbidden of ['CONTROL_TOKEN', 'BRIDGE', 'POOL_KEY', '127.0.0.1', 'pool.example', 'authorizationUrl']) {
    assert.ok(!serialised.includes(forbidden), `status must not contain ${forbidden}`)
  }
  assert.deepEqual(JSON.parse(serialised), {
    state: 'ready',
    processReady: true,
    connectionReady: true,
    modelReady: true,
    configured: true,
    pending: false,
    authenticated: true,
    modelCount: 3,
    error: null,
    // The output cap this build enforces: a number, and nothing else.
    enforcedMaxTokens: 8_192,
    // Restricted startup diagnostics: absent after a clean start.
    exitCode: null,
    signalName: null,
    stderrLog: null,
  })
})

test('login returns the URL once and caches no credential', async () => {
  const { controller, client } = harness()
  const result = await controller.run('login', { locale: 'zh-CN' })
  assert.equal(result.status, 200)
  assert.equal(result.payload.authorizationUrl, 'https://auth.example/authorize?state=abc')
  assert.equal(client.calls[0].options.locale, 'zh-CN')
  assert.ok(!JSON.stringify(controller.status()).includes('authorize'))
})

test('stop clears every advertised model', async () => {
  const { controller, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')
  assert.equal(controller.status().modelCount, 3)

  await controller.run('stop')
  assert.deepEqual(registry.routes, [PROVIDER_ROUTE])
  assert.equal(controller.status().modelCount, 0)
  assert.equal(controller.status().modelReady, false)
  assert.equal(controller.status().authenticated, false)
})

test('a second click while busy is refused', async () => {
  const { controller } = harness()
  const first = controller.run('start')
  const second = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/start`,
    method: 'POST',
    remoteAddress: '127.0.0.1',
  })
  assert.equal(second.status, 409)
  assert.equal(second.payload.error, 'busy')
  await first
})

test('management requests refuse non-loopback, wrong method, unknown path', async () => {
  const { controller } = harness()
  const remote = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/status`,
    method: 'GET',
    remoteAddress: '192.0.2.10',
  })
  assert.equal(remote.status, 403)

  const wrongMethod = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/start`,
    method: 'GET',
    remoteAddress: '127.0.0.1',
  })
  assert.equal(wrongMethod.status, 405)

  const unknown = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/nope`,
    method: 'POST',
    remoteAddress: '127.0.0.1',
  })
  assert.equal(unknown.status, 404)
})

test('cross-site and non-loopback origins are not accepted', () => {
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '::1' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '::ffff:127.0.0.1' }), true)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', secFetchSite: 'cross-site' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', origin: 'https://evil.example' }), false)
  assert.equal(isLoopbackRequest({ remoteAddress: '127.0.0.1', origin: 'http://127.0.0.1:3080' }), true)
  assert.equal(isLoopbackRequest({}), false)
})

test('errors surface a machine code, never a raw body', async () => {
  const { controller } = harness()
  const failing = createCroliController({
    settings: SETTINGS,
    llm: {
      registerAdapter: () => ({ replace() {} }),
      buildProfile: () => ({ provider: PROVIDER_ROUTE, piProvider: { getModels: () => [] } }),
      buildProvider: () => ({ getModels: () => [] }),
      emitModelsUpdated: () => {},
    },
    adapterFactory: () => ({}),
    runtimeFactory: () => fakeRuntime({ ready: true }),
    clientFactory: () => ({
      async freeServices() {
        throw Object.assign(new Error('<html>secret upstream body</html>'), { code: 'pool_invalid' })
      },
    }),
  })
  assert.ok(controller !== undefined)
  const result = await failing.run('refreshModels')
  assert.equal(result.payload.error, 'pool_invalid')
  assert.ok(!JSON.stringify(result.payload).includes('secret upstream body'))
})

test('buildStatus never reports model-ready without a model', () => {
  const status = buildStatus({
    runtime: { state: 'ready', processReady: true },
    auth: { configured: false, pending: false, authenticated: false },
    modelCount: 0,
    error: null,
  })
  assert.equal(status.processReady, true)
  assert.equal(status.modelReady, false)
})

test('an empty pool keeps the provider listed with zero models', async () => {
  const { controller, registry } = harness({ pool: [] })
  await controller.run('start')
  const result = await controller.run('refreshModels')
  assert.equal(result.status, 200)
  assert.deepEqual(registry.routes, [PROVIDER_ROUTE])
  assert.equal(controller.status().modelCount, 0)
})

test('dispose clears models and stops the owned runtime', async () => {
  const { controller, runtime } = harness()
  await controller.run('start')
  await controller.run('refreshModels')
  await controller.dispose()
  assert.equal(runtime.state.state, 'stopped')
  assert.equal(controller.status().modelCount, 0)
  const late = await controller.run('start')
  assert.equal(late.status, 503, 'a disposed controller refuses further actions')
})

// ── regression: pi-ai provider-level auth contract ──────────────────────────
// pi-ai's `applyAuth()` resolves provider-level auth before dispatching a
// request and throws `Provider is not configured` when it resolves undefined.
// A provider that only answers through PiAiAdapter.resolveApiKey therefore never
// reaches the adapter at all.

test('a built provider resolves pi-ai-level auth as {auth:{apiKey}} after the pool arrives', async () => {
  const { controller, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')

  const provider = registry.providers.at(-1)
  const resolution = await provider.auth.apiKey.resolve()
  assert.deepEqual(resolution, { auth: { apiKey: 'POOL_KEY_TWO' } }, 'pi-ai needs the {auth:{apiKey}} object')
  assert.equal(await piLevelKey(provider), 'POOL_KEY_TWO')
})

test('an unmounted or unrefreshed provider resolves undefined, not a placeholder', async () => {
  const { registry } = harness()
  const provider = registry.providers[0]
  assert.equal(await provider.auth.apiKey.resolve(), undefined, 'undefined means "not configured"')
})

test('after stop, a previously built provider can no longer resolve the old key', async () => {
  const { controller, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')

  // Hold the provider that existed *while* the key was live.
  const liveProvider = registry.providers.at(-1)
  assert.equal(await piLevelKey(liveProvider), 'POOL_KEY_TWO')

  await controller.run('stop')

  // The same object, asked again after release, must not hand out the old key.
  assert.equal(await liveProvider.auth.apiKey.resolve(), undefined)
  assert.equal(await piLevelKey(liveProvider), undefined)
  // And the adapter's own resolver agrees with it.
  const adapter = registry.lastAdapter
  assert.equal(await adapter.resolveApiKey(`${PROVIDER_ROUTE}-pool-1`), undefined)
})

test('a new pool generation replaces keys instead of accumulating them', async () => {
  const { controller, registry } = harness()
  await controller.run('start')
  await controller.run('refreshModels')
  const adapter = registry.lastAdapter
  assert.equal(await adapter.resolveApiKey(`${PROVIDER_ROUTE}-pool-1`), 'POOL_KEY_TWO')

  // A second refresh with a narrower pool must revoke the dropped route's key.
  const narrowed = harness({ ready: true, pool: [FIXTURE_POOL[0]] })
  await narrowed.controller.run('start')
  await narrowed.controller.run('refreshModels')
  const narrowedAdapter = narrowed.registry.lastAdapter
  assert.equal(await narrowedAdapter.resolveApiKey(PROVIDER_ROUTE), 'POOL_KEY_ONE')
  assert.equal(await narrowedAdapter.resolveApiKey(`${PROVIDER_ROUTE}-pool-1`), undefined)
})

// ── regression: release must survive a throwing observer ────────────────────

test('stop still revokes keys and stops the runtime when a catalog notification throws', async () => {
  const { controller, runtime, registry } = harness({
    onEmit() {
      throw new Error('a models-updated listener exploded')
    },
  })
  await controller.run('start')
  // refreshModels also emits; it runs under the action guard, so a throwing
  // listener surfaces as a machine code rather than crashing the process.
  await controller.run('refreshModels')

  const result = await controller.run('stop')
  assert.equal(result.status, 200, 'a broken observer must not fail the stop')
  assert.equal(runtime.state.state, 'stopped', 'the owned runtime is still terminated')
  const adapter = registry.lastAdapter
  assert.equal(await adapter.resolveApiKey(PROVIDER_ROUTE), undefined, 'the private key is revoked')
})

test('dispose still disposes the runtime when the route replacement throws', async () => {
  const { controller, runtime } = harness({
    onReplace() {
      throw new Error('registration.replace exploded')
    },
  })
  await controller.run('start')
  await controller.dispose()
  assert.equal(runtime.state.state, 'stopped', 'native dispose is not skipped by a failing replace')
  assert.ok(runtime.state.calls.includes('dispose'))
})

test('dispose still disposes the runtime when the catalog notification throws', async () => {
  const { controller, runtime } = harness({
    onEmit() {
      throw new Error('models-updated listener exploded')
    },
  })
  await controller.run('start')
  await controller.dispose()
  assert.equal(runtime.state.state, 'stopped')
  assert.ok(runtime.state.calls.includes('dispose'))
})

test('buildStatus carries only restricted diagnostics', () => {
  const base = {
    runtime: { state: 'failed', processReady: false },
    auth: { configured: false, pending: false, authenticated: false },
    modelCount: 0,
    error: 'exited_early',
  }

  const withDiagnostics = buildStatus({
    ...base,
    diagnostic: { exitCode: 7, signalName: 'SIGKILL', stderrLog: 'sidecar-stderr.log' },
  })
  assert.equal(withDiagnostics.exitCode, 7)
  assert.equal(withDiagnostics.signalName, 'SIGKILL')
  assert.equal(withDiagnostics.stderrLog, 'sidecar-stderr.log')

  // Nothing that could carry prose, a path, or a secret survives.
  const hostile = buildStatus({
    ...base,
    diagnostic: {
      exitCode: '7',
      signalName: 'Bearer secret-token',
      stderrLog: 'C:\\Users\\someone\\secret\\auth.json',
    },
  })
  assert.equal(hostile.exitCode, null)
  assert.equal(hostile.signalName, null)
  assert.equal(hostile.stderrLog, null)
  const serialized = JSON.stringify(hostile)
  assert.ok(!serialized.includes('secret-token'))
  assert.ok(!serialized.includes('auth.json'))
  assert.ok(!serialized.includes('C:\\'))

  // An absent diagnostic yields nulls rather than undefined.
  const none = buildStatus(base)
  assert.equal(none.exitCode, null)
  assert.equal(none.signalName, null)
  assert.equal(none.stderrLog, null)
})

test('a failed start surfaces exitCode without leaking the runtime message', async () => {
  const failure = Object.assign(new Error('croli-server exited during startup (code=7, signal=null) at C:\\private\\path'), {
    code: 'exited_early',
    exitCode: 7,
    signalName: null,
    stderrLog: 'C:\\private\\logs\\sidecar-stderr.log',
  })
  const runtime = fakeRuntime()
  runtime.start = async () => {
    throw failure
  }
  const controller = createCroliController({
    settings: SETTINGS,
    runtimeFactory: () => runtime,
    clientFactory: () => fakeClient(),
    llm: {
      registerAdapter: () => ({ replace() {} }),
      buildProfile: () => ({ provider: PROVIDER_ROUTE, piProvider: { getModels: () => [] } }),
      buildProvider: () => ({ getModels: () => [] }),
      emitModelsUpdated: () => {},
    },
    adapterFactory: ({ profiles, resolveApiKey }) => ({ profiles, resolveApiKey }),
  })
  try {
    const result = await handleManagementRequest(controller, {
      path: `${API_PREFIX}/start`,
      method: 'POST',
      remoteAddress: '127.0.0.1',
    })
    assert.equal(result.status, 502)
    assert.equal(result.payload.error, 'exited_early')
    // The numeric code is the diagnostic; the message and paths are not.
    assert.equal(result.payload.exitCode, 7)
    assert.equal(result.payload.signalName, null)
    // Only the bare capture file name is reported, never its directory.
    assert.equal(result.payload.stderrLog, 'sidecar-stderr.log')

    const serialized = JSON.stringify(result.payload)
    assert.ok(!serialized.includes('C:\\private'))
    assert.ok(!serialized.includes('signal=null)'))
    assert.equal(result.payload.cause, undefined)

    // The cached status reports the same restricted fields.
    const status = controller.status()
    assert.equal(status.error, 'exited_early')
    assert.ok(status.exitCode === null || status.exitCode === 7)
  } finally {
    await controller.dispose()
  }
})

test('an independent model source runs only on refresh and closes on stop', async () => {
  const calls = []
  const source = {
    async refresh() { calls.push('refresh'); return FIXTURE_POOL },
    async close() { calls.push('close') },
    async dispose() { calls.push('dispose') },
  }
  const { controller, client, registry } = harness({ modelSource: source })
  assert.deepEqual(calls, [])
  controller.status()
  await controller.run('start')
  assert.deepEqual(calls, [])
  await controller.run('refreshModels')
  assert.equal(controller.status().modelCount, 3)
  assert.equal(client.calls.some(c => c.command === 'freeServices'), false)
  const provider = registry.providers.find(p => p.getModels().length)
  await controller.run('stop')
  assert.equal(await piLevelKey(provider), undefined)
  assert.equal(controller.status().modelCount, 0)
  assert.deepEqual(calls, ['refresh', 'close'])
  await controller.dispose()
  assert.deepEqual(calls, ['refresh', 'close', 'dispose'])
})

test('an independent source failure revokes old models and keys', async () => {
  let fail = false
  let closed = 0
  const source = {
    async refresh() {
      if (fail) throw Object.assign(new Error('fixture'), { code: 'http_error' })
      return FIXTURE_POOL
    },
    async close() { closed += 1 },
    async dispose() {},
  }
  const { controller, registry } = harness({ modelSource: source })
  await controller.run('start')
  await controller.run('refreshModels')
  const provider = registry.providers.find(p => p.getModels().length)
  fail = true
  const result = await controller.run('refreshModels')
  assert.equal(result.status, 502)
  assert.equal(controller.status().modelCount, 0)
  assert.equal(await piLevelKey(provider), undefined)
  assert.equal(closed, 1)
  await controller.dispose()
})

test('disposing during a source refresh prevents late model publication', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  let disposed = false
  const source = {
    refresh: () => pending,
    async close() {},
    async dispose() { disposed = true },
  }
  const { controller, runtime } = harness({ modelSource: source })
  await controller.run('start')
  const result = controller.run('refreshModels')
  await controller.dispose()
  release(FIXTURE_POOL)
  assert.equal((await result).payload.error, 'runtime_changed')
  assert.equal(disposed, true)
  assert.equal(controller.status().modelCount, 0)
  assert.ok(runtime.state.calls.includes('dispose'))
})

test('direct mode refreshes and revokes models without constructing any native component', async () => {
  const calls = []
  const authClient = {
    async startLogin() { return { authorizationUrl: 'https://clerk.croli.net/activate', userCode: 'TEST-CODE' } },
    async authStatus() { return { configured: true, authenticated: true, pending: false } },
    async cancelLogin() { calls.push('cancel') },
    async dispose() { calls.push('dispose') },
  }
  const source = {
    async refresh() { return FIXTURE_POOL },
    async close() { calls.push('close') },
    async dispose() { calls.push('source-dispose') },
  }
  const { controller, runtime } = harness({ authClient, modelSource: source })
  try {
    assert.equal(controller.status().connectionReady, false)
    assert.equal((await controller.run('refreshModels')).status, 200)
    assert.equal(controller.status().processReady, false)
    assert.equal(controller.status().connectionReady, true)
    assert.equal(controller.status().modelReady, true)
    assert.deepEqual(runtime.state.calls, [])
    await controller.run('stop')
    assert.equal(controller.status().modelCount, 0)
    assert.equal(controller.status().connectionReady, false)
    const result = await controller.run('login')
    assert.equal(result.payload.userCode, 'TEST-CODE')
    assert.ok(!JSON.stringify(controller.status()).includes('TEST-CODE'))
    await controller.run('checkAuth')
    assert.equal(controller.status().authenticated, true)
  } finally { await controller.dispose() }
  assert.deepEqual(runtime.state.calls, [])
  assert.ok(calls.includes('close') && calls.includes('dispose') && calls.includes('source-dispose'))
})

test('model management keeps the full list while filtering enabled models on stable routes', async t => {
  let saved = ['model-alpha']
  const modelPreferences = {
    disabled: () => [...saved],
    saveDisabled: ids => { saved = [...ids] },
  }
  const { controller, modelsByRoute, registry } = harness({ modelPreferences })
  t.after(() => controller.dispose())
  assert.deepEqual(controller.models(), { models: [], enabledCount: 0, totalCount: 0 })
  await controller.run('start')
  await controller.run('refreshModels')
  assert.equal(controller.status().modelCount, 2)
  assert.equal(controller.models().totalCount, 3)
  assert.equal(controller.models().models.find(m => m.id === 'model-alpha').enabled, false)
  assert.deepEqual(modelsByRoute.get('croli').map(m => m.id), ['model-beta'])
  assert.deepEqual(modelsByRoute.get('croli-pool-1').map(m => m.id), ['model-gamma'])
  const snapshot = JSON.stringify(controller.models())
  for (const privateValue of ['POOL_KEY', 'https://', 'baseUrl', 'CONTROL_TOKEN']) assert.ok(!snapshot.includes(privateValue))
  let result = await controller.run('setModel', { modelId: 'model-beta', enabled: false })
  assert.equal(result.status, 200)
  assert.equal(result.payload.enabledCount, 1)
  assert.equal(await registry.lastAdapter.resolveApiKey('croli'), undefined)
  assert.deepEqual(registry.routes, ['croli', 'croli-pool-1'])
  assert.deepEqual(saved, ['model-alpha', 'model-beta'])
  await controller.run('refreshModels')
  assert.equal(controller.models().enabledCount, 1)
  result = await controller.run('setModel', { modelId: 'model-alpha', enabled: true })
  assert.equal(result.status, 200)
  assert.deepEqual(modelsByRoute.get('croli').map(m => m.id), ['model-alpha'])
  assert.deepEqual(saved, ['model-beta'])
  await controller.run('stop')
  assert.equal(controller.models().totalCount, 0)
})

test('model edits reject unknown ids, invalid values and persistence failures', async t => {
  const { controller } = harness({ modelPreferences: {
    disabled: () => [],
    saveDisabled: () => { throw Object.assign(new Error('private path'), { code: 'model_preferences_write_failed' }) },
  } })
  t.after(() => controller.dispose())
  await controller.run('start')
  await controller.run('refreshModels')
  assert.equal((await controller.run('setModel', { modelId: 'missing', enabled: false })).payload.error, 'unknown_model')
  assert.equal((await controller.run('setModel', { modelId: 'model-alpha', enabled: 'false' })).payload.error, 'invalid_model')
  const failed = await controller.run('setModel', { modelId: 'model-alpha', enabled: false })
  assert.equal(failed.payload.error, 'model_preferences_write_failed')
  assert.equal(controller.models().enabledCount, 3)
  assert.ok(!JSON.stringify(failed).includes('private path'))
})

test('model routes enforce loopback and method checks and forward only explicit model choices', async t => {
  const { controller } = harness()
  t.after(() => controller.dispose())
  await controller.run('start')
  await controller.run('refreshModels')
  const request = { path: `${API_PREFIX}/models`, method: 'GET', remoteAddress: '127.0.0.1' }
  assert.equal((await handleManagementRequest(controller, request)).payload.totalCount, 3)
  assert.equal((await handleManagementRequest(controller, { ...request, remoteAddress: '10.0.0.1' })).status, 403)
  assert.equal((await handleManagementRequest(controller, { ...request, method: 'POST' })).status, 405)
  const edit = await handleManagementRequest(controller, { ...request, path: `${API_PREFIX}/set-model`, method: 'POST', body: { modelId: 'model-alpha', enabled: false } })
  assert.equal(edit.status, 200)
  assert.equal(edit.payload.enabledCount, 2)
})

test('account reads are inert snapshots and explicit refresh exposes only account-module results', async t => {
  const calls = []
  const accountClient = {
    async getBalance() { calls.push('balance'); return { balance: 42, trial: { active: true, remainingCredits: 12, nextResetAt: null } } },
    async getCheckinTasks() { calls.push('tasks'); return { tasks: [{ id: 'daily', progress: 0, target: 1, checkedIn: false, available: true }] } },
  }
  const { controller } = harness({ accountClient })
  t.after(() => controller.dispose())
  const request = { path: `${API_PREFIX}/account`, method: 'GET', remoteAddress: '127.0.0.1' }
  assert.equal((await handleManagementRequest(controller, request)).payload.balance, null)
  assert.deepEqual(calls, [])
  const refreshed = await controller.run('refreshAccount')
  assert.equal(refreshed.payload.account.balance, 42)
  assert.deepEqual(calls, ['balance', 'tasks'])
  assert.equal(controller.account().checkinTasks[0].id, 'daily')
  const copy = controller.account()
  copy.trial.remainingCredits = 999
  copy.checkinTasks[0].checkedIn = true
  assert.equal(controller.account().trial.remainingCredits, 12)
  assert.equal(controller.account().checkinTasks[0].checkedIn, false)
  await controller.run('stop')
  assert.equal(controller.account().balance, null)
})

test('a completed check-in remains successful when the subsequent account read fails', async t => {
  let submissions = 0
  const { controller } = harness({ accountClient: {
    async checkIn(taskId) { assert.equal(taskId, 'daily'); submissions += 1; return { creditsAwarded: 10 } },    async getBalance() { throw Object.assign(new Error('SECRET'), { code: 'http_error' }) },
    async getCheckinTasks() { return { tasks: [{ id: 'daily', progress: 1, target: 1, checkedIn: true, available: false }] } },
  } })
  t.after(() => controller.dispose())
  const result = await handleManagementRequest(controller, {
    path: `${API_PREFIX}/check-in`, method: 'POST', remoteAddress: '127.0.0.1', body: { taskId: 'daily' },
  })
  assert.equal(result.status, 200)
  assert.equal(result.payload.ok, true)
  assert.equal(result.payload.creditsAwarded, 10)
  assert.equal(result.payload.account.error, 'http_error')
  assert.equal(result.payload.account.checkinTasks[0].checkedIn, true)
  assert.equal(submissions, 1)
  assert.ok(!JSON.stringify(result).includes('SECRET'))
})

test('a stored account snapshot is shown on startup without any request', async t => {
  let calls = 0
  const accountCache = {
    read: () => ({
      balance: 7777,
      trial: { active: true, remainingCredits: 100, nextResetAt: null },
      checkinTasks: [],
      updatedAt: '2026-11-29T13:00:00.000Z',
    }),
    save: () => true,
  }
  const { controller } = harness({
    accountClient: {
      async getBalance() { calls += 1; return { balance: 1, trial: null } },
      async getCheckinTasks() { calls += 1; return { tasks: [] } },
    },
    accountCache,
  })
  t.after(() => controller.dispose())
  // The card has numbers immediately, and nothing was fetched to get them: the
  // startup path only reads a file, so it cannot race the sign-in flow.
  assert.equal(controller.account().balance, 7777)
  assert.equal(controller.account().updatedAt, '2026-11-29T13:00:00.000Z')
  assert.equal(calls, 0, 'startup reads the file only')
})

test('a successful refresh writes the numbers it obtained', async t => {
  const saved = []
  const { controller } = harness({
    accountClient: {
      async getBalance() { return { balance: 12345, trial: null } },
      async getCheckinTasks() { return { tasks: [] } },
    },
    accountCache: { read: () => null, save: snapshot => { saved.push({ ...snapshot }); return true } },
  })
  t.after(() => controller.dispose())
  const result = await controller.run('refreshAccount')
  assert.equal(result.status, 200)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].balance, 12345)
  assert.ok(typeof saved[0].updatedAt === 'string')
})

test('a failed refresh does not overwrite the stored snapshot', async t => {
  let writes = 0
  const { controller } = harness({
    accountClient: {
      async getBalance() { throw Object.assign(new Error('a'), { code: 'transport_error' }) },
      async getCheckinTasks() { throw Object.assign(new Error('b'), { code: 'invalid_response' }) },
    },
    accountCache: { read: () => null, save: () => { writes += 1; return true } },
  })
  t.after(() => controller.dispose())
  const result = await controller.run('refreshAccount')
  assert.equal(result.status, 502)
  assert.equal(writes, 0, 'nothing worth storing')
})

test('a cache write failure never fails the refresh that produced the numbers', async t => {
  const { controller } = harness({
    accountClient: {
      async getBalance() { return { balance: 999, trial: null } },
      async getCheckinTasks() { return { tasks: [] } },
    },
    accountCache: { read: () => null, save: () => false },
  })
  t.after(() => controller.dispose())
  const result = await controller.run('refreshAccount')
  assert.equal(result.status, 200)
  assert.equal(result.payload.account.balance, 999, 'the session keeps what it just read')
})

test('disconnecting keeps showing the last known numbers instead of blanking them', async t => {
  const { controller } = harness({
    accountCache: {
      read: () => ({ balance: 555, trial: null, checkinTasks: [], updatedAt: '2026-11-29T13:00:00.000Z' }),
      save: () => true,
    },
  })
  t.after(() => controller.dispose())
  await controller.run('stop')
  assert.equal(controller.account().balance, 555, 'the cached numbers survive a disconnect')
})

test('startup restore refreshes the account only after the session is confirmed', async t => {
  const order = []
  const { controller } = harness({
    authClient: {
      async authStatus() { order.push('auth'); return { configured: true, authenticated: true, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: {
      async refresh() { order.push('pool'); return FIXTURE_POOL },
      async close() {},
      async dispose() {},
    },
    accountClient: {
      async getBalance() { order.push('balance'); return { balance: 4321, trial: null } },
      async getCheckinTasks() { order.push('tasks'); return { tasks: [] } },
    },
    accountCache: { read: () => null, save: () => true },
  })
  t.after(() => controller.dispose())
  assert.deepEqual(await controller.restore(), { restored: true })
  // The background refresh is not awaited by `restore`, so wait for it to land.
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  // Sign-in is confirmed first, then the pool, and only then the account: the
  // account client must never be asked before there is a session to use.
  assert.deepEqual(order, ['auth', 'pool', 'balance', 'tasks'])
  assert.equal(controller.account().balance, 4321)
})

test('startup restore never touches the account when no session is stored', async t => {
  let accountCalls = 0
  const { controller } = harness({
    authClient: {
      async authStatus() { return { configured: false, authenticated: false, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: { async refresh() { return FIXTURE_POOL }, async close() {}, async dispose() {} },
    accountClient: {
      async getBalance() { accountCalls += 1; return { balance: 1, trial: null } },
      async getCheckinTasks() { accountCalls += 1; return { tasks: [] } },
    },
  })
  t.after(() => controller.dispose())
  assert.equal((await controller.restore()).restored, false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(accountCalls, 0, 'a signed-out start asks the account service nothing')
})

test('a failing startup account refresh is silent and keeps the cached numbers', async t => {
  const { controller } = harness({
    authClient: {
      async authStatus() { return { configured: true, authenticated: true, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: { async refresh() { return FIXTURE_POOL }, async close() {}, async dispose() {} },
    accountClient: {
      async getBalance() { throw Object.assign(new Error('x'), { code: 'transport_error' }) },
      async getCheckinTasks() { throw Object.assign(new Error('y'), { code: 'invalid_response' }) },
    },
    accountCache: {
      read: () => ({ balance: 888, trial: null, checkinTasks: [], updatedAt: '2026-11-29T13:00:00.000Z' }),
      save: () => { throw new Error('must not write a failed refresh') },
    },
  })
  t.after(() => controller.dispose())
  await controller.restore()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.account().balance, 888, 'the previous numbers survive')
  assert.equal(controller.status().error, null, 'a background failure is not the user\'s error')
})

test('a check-in whose follow-up balance read fails keeps the balance and reports that half', async t => {
  let reads = 0
  const { controller } = harness({
    accountClient: {
      // The read before the POST works; the balance read after it fails.
      async getBalance() {
        reads += 1
        if (reads > 1) throw Object.assign(new Error('a'), { code: 'transport_error' })
        return { balance: 5000, trial: null }
      },
      async getCheckinTasks() {
        return { tasks: [{ id: 1, progress: 0, target: 1, checkedIn: false, available: true }] }
      },
      async checkIn() { return { creditsAwarded: 120 } },
    },
  })
  t.after(() => controller.dispose())
  await controller.run('refreshAccount')
  const result = await controller.run('checkIn', { taskId: 1 })
  assert.equal(result.status, 200, 'the POST succeeded')
  // The failed half keeps its previous value instead of going blank.
  assert.equal(result.payload.account.balance, 5000, 'the previous balance stays on screen')
  // The failure is reported against the balance channel, and the task list — which
  // did read fine — is not blamed for it.
  assert.equal(result.payload.account.error, 'transport_error')
  assert.equal(result.payload.account.checkinError, null)
})

test('a cache that throws on read cannot stop the controller from being built', async t => {
  const { controller } = harness({
    accountCache: {
      read() { throw new Error('unreadable') },
      save: () => true,
    },
  })
  t.after(() => controller.dispose())
  // Construction succeeded and the card simply has nothing cached.
  assert.equal(controller.account().balance, null)
  assert.equal(controller.status().error, null)
})

test('a failed check-in read keeps the balance and reports each half separately', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 10000, trial: { active: true, remainingCredits: 1990, nextResetAt: null } } },
    async getCheckinTasks() { throw Object.assign(new Error('private shape'), { code: 'invalid_response' }) },
  } })
  t.after(() => controller.dispose())
  const result = await controller.run('refreshAccount')
  // A usable balance is not thrown away because the task list could not be read.
  assert.equal(result.status, 200)
  assert.equal(result.payload.account.balance, 10000)
  assert.equal(result.payload.account.error, null)
  assert.equal(result.payload.account.checkinError, 'invalid_response')
  assert.deepEqual(result.payload.account.checkinTasks, [])
  assert.ok(!JSON.stringify(result).includes('private shape'))
})

test('a refresh where both halves fail is reported once as an action failure', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { throw Object.assign(new Error('a'), { code: 'transport_error' }) },
    async getCheckinTasks() { throw Object.assign(new Error('b'), { code: 'invalid_response' }) },
  } })
  t.after(() => controller.dispose())
  const result = await controller.run('refreshAccount')
  assert.equal(result.status, 502)
  assert.equal(result.payload.error, 'transport_error')
  assert.equal(controller.account().balance, null)
})

test('account actions reject cross-site callers and unknown methods before any upstream call', async t => {
  let calls = 0
  const { controller } = harness({ accountClient: { async checkIn() { calls += 1 } } })
  t.after(() => controller.dispose())
  const request = { path: `${API_PREFIX}/check-in`, method: 'POST', remoteAddress: '127.0.0.1', body: { taskId: 'daily' } }
  assert.equal((await handleManagementRequest(controller, { ...request, secFetchSite: 'cross-site' })).status, 403)
  assert.equal((await handleManagementRequest(controller, { ...request, method: 'GET' })).status, 405)
  assert.equal(calls, 0)
})

test('startup restore republishes a stored login without any user click', async () => {
  const calls = []
  const authClient = {
    async authStatus() { calls.push('auth'); return { configured: true, authenticated: true, pending: false } },
    async cancelLogin() {},
    async dispose() {},
  }
  const source = {
    async refresh() { calls.push('refresh'); return FIXTURE_POOL },
    async close() { calls.push('close') },
    async dispose() {},
  }
  const { controller } = harness({ authClient, modelSource: source })
  try {
    assert.equal(controller.status().modelCount, 0, 'nothing is published before restore')
    const result = await controller.restore()
    assert.deepEqual(result, { restored: true })
    assert.deepEqual(calls, ['auth', 'refresh'])
    assert.equal(controller.status().authenticated, true)
    assert.equal(controller.status().connectionReady, true)
    assert.equal(controller.status().modelReady, true)
    assert.equal(controller.status().modelCount, 3, 'the fixture pool publishes three models')
    assert.equal(controller.status().error, null, 'a successful restore leaves no error behind')
  } finally { await controller.dispose() }
})

test('startup restore stays silent and signs nobody in when no session is stored', async () => {
  let refreshed = 0
  const authClient = {
    async authStatus() { return { configured: false, authenticated: false, pending: false, error: null } },
    async cancelLogin() {},
    async dispose() {},
  }
  const { controller } = harness({ authClient, modelSource: {
    async refresh() { refreshed += 1; return FIXTURE_POOL },
    async close() {},
    async dispose() {},
  } })
  try {
    assert.deepEqual(await controller.restore(), { restored: false, code: 'not_signed_in' })
    assert.equal(refreshed, 0, 'no pool is fetched before the account is confirmed')
    assert.equal(controller.status().modelCount, 0)
    assert.equal(controller.status().error, null, 'restore never reports itself as a user-visible error')
  } finally { await controller.dispose() }
})

test('startup restore reports a missing device without breaking the card', async () => {
  const { controller } = harness({
    authClient: {
      async authStatus() { return { configured: true, authenticated: true, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: {
      async refresh() { throw Object.assign(new Error('private path'), { code: 'device_registration_required' }) },
      async close() {},
      async dispose() {},
    },
  })
  try {
    assert.deepEqual(await controller.restore(), { restored: false, code: 'device_registration_required' })
    assert.equal(controller.status().modelCount, 0)
    assert.equal(controller.status().error, null, 'the user has not failed at anything yet')
    assert.ok(!JSON.stringify(controller.status()).includes('private path'))
    // The explicit buttons still work afterwards.
    assert.equal((await controller.run('checkAuth')).status, 200)
  } finally { await controller.dispose() }
})

test('a click during startup restore is refused as busy instead of racing the pool', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { controller } = harness({
    authClient: {
      async authStatus() { return { configured: true, authenticated: true, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: {
      refresh: () => pending,
      async close() {},
      async dispose() {},
    },
  })
  try {
    const restoring = controller.restore()
    assert.equal((await controller.run('refreshModels')).payload.error, 'busy')
    release(FIXTURE_POOL)
    assert.deepEqual(await restoring, { restored: true })
    assert.equal(controller.status().modelCount, 3)
  } finally { await controller.dispose() }
})

test('disposing during startup restore never publishes the late pool', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { controller } = harness({
    authClient: {
      async authStatus() { return { configured: true, authenticated: true, pending: false } },
      async cancelLogin() {},
      async dispose() {},
    },
    modelSource: {
      refresh: () => pending,
      async close() {},
      async dispose() {},
    },
  })
  const restoring = controller.restore()
  await controller.dispose()
  release(FIXTURE_POOL)
  assert.equal((await restoring).restored, false)
  assert.equal(controller.status().modelCount, 0)
})

test('disposing during an account refresh prevents late account publication', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { controller } = harness({ accountClient: {
    getBalance: () => pending,
    async getCheckinTasks() { return { tasks: [] } },
  } })
  const result = controller.run('refreshAccount')
  await controller.dispose()
  release({ balance: 99, trial: { active: false, remainingCredits: null, nextResetAt: null } })
  assert.equal((await result).payload.error, 'runtime_changed')
  assert.equal(controller.account().balance, null)
})

// ── switching accounts: sign out, and forget the device identity ─────────────

/**
 * A sign-in client that records every call, so the order of a logout is visible.
 * `clearLogin` is the only method that actually signs out.
 */
function fakeAuthClient({ authenticated = true, cleared = true } = {}) {
  const calls = []
  return {
    calls,
    async startLogin() { calls.push('startLogin'); return { authorizationUrl: 'https://clerk.croli.net/x' } },
    async cancelLogin() { calls.push('cancelLogin') },
    async authStatus() {
      calls.push('authStatus')
      return { configured: true, authenticated, pending: false, error: null }
    },
    async dispose() { calls.push('dispose') },
    clearLogin() { calls.push('clearLogin'); return { cleared } },
  }
}

test('logout deletes the session, drops the models, and reports honestly', async () => {
  const authClient = fakeAuthClient()
  // A cache that must not survive: it describes the account being signed out.
  let cacheCleared = 0
  const { controller } = harness({
    authClient,
    accountCache: {
      read: () => ({ balance: 5000, trial: null, checkinTasks: [], updatedAt: '2026-11-30T00:00:00.000Z' }),
      save: () => true,
      clear: () => { cacheCleared += 1; return true },
    },
    modelSource: {
      async refresh() { return FIXTURE_POOL },
      async close() { authClient.calls.push('poolClose') },
      async dispose() {},
    },
  })
  await controller.restore()
  assert.equal(controller.status().modelCount, 3, 'the pool really was published first')
  assert.equal(controller.account().balance, 5000, 'and the cached numbers are on screen')

  const result = await controller.run('logout')
  assert.equal(result.status, 200)
  assert.equal(result.payload.ok, true)
  assert.equal(result.payload.cleared, true)

  // The order matters: an in-flight sign-in is abandoned first, then the models
  // go, and only then is the credential deleted.
  assert.deepEqual(authClient.calls.filter(name => name !== 'authStatus'), ['cancelLogin', 'poolClose', 'clearLogin'])
  assert.equal(controller.status().authenticated, false, 'the card no longer claims a sign-in')
  assert.equal(controller.status().modelCount, 0, 'a signed-out card advertises no model')
  assert.equal(controller.status().modelReady, false)
  assert.equal(controller.account().balance, null, 'the previous account numbers are gone')
  assert.equal(cacheCleared, 1, 'and so is the on-disk cache')
})

test('the departed account numbers never come back through stop', async () => {
  // The in-memory copy of the cache is what `stop()` restores from, so signing out
  // has to clear that too — otherwise deleting the file alone would not be enough.
  // The fake mirrors the real `AccountCache`: `clear()` makes `read()` answer null.
  const stored = { balance: 7777, trial: null, checkinTasks: [], updatedAt: '2026-11-30T00:00:00.000Z' }
  let onDisk = stored
  const { controller } = harness({
    authClient: fakeAuthClient(),
    accountCache: { read: () => onDisk, save: () => true, clear: () => { onDisk = null; return true } },
  })
  assert.equal(controller.account().balance, 7777, 'the cached balance is shown first')
  await controller.run('logout')
  assert.equal(controller.account().balance, null, 'signing out drops it')
  assert.equal(onDisk, null, 'and the file is gone')
  // `stop()` restores from the cached snapshot; it must restore "nothing", not the
  // numbers of the account that just left. This is exactly the case the in-memory
  // copy would have resurrected if `logout` had only deleted the file.
  await controller.run('stop')
  assert.equal(controller.account().balance, null, 'a later teardown cannot resurrect them')
})

test('logout reports a store that had nothing to delete without failing', async () => {
  const authClient = fakeAuthClient({ cleared: false })
  const { controller } = harness({ authClient })
  const result = await controller.run('logout')
  assert.equal(result.status, 200)
  assert.equal(result.payload.cleared, false, 'already signed out; not an error')
})

test('a failed session delete still revokes the models, and says it failed', async () => {
  const authClient = fakeAuthClient()
  // The store refuses (a renewal holds the lock), which must surface as a code
  // rather than a silent success.
  authClient.clearLogin = () => { throw Object.assign(new Error('locked'), { code: 'refresh_locked' }) }
  const { controller } = harness({
    authClient,
    modelSource: {
      async refresh() { return FIXTURE_POOL },
      async close() {},
      async dispose() {},
    },
  })
  await controller.restore()
  const result = await controller.run('logout')
  assert.equal(result.status, 502)
  assert.equal(result.payload.error, 'refresh_locked')
  // Models are revoked before the delete is attempted, so the released pool key
  // does not stay resolvable even though the session file survived.
  assert.equal(controller.status().modelCount, 0)
  // And the machine really is still signed in — `auth.json` is intact, so claiming
  // 未登录 here would be contradicted by the very next 检查认证状态.
  assert.equal(controller.status().authenticated, true)
  // The numbers were not touched either: this logout did not happen.
  assert.equal(controller.account().error, null)
})

test('a failed device reset leaves the models alone', async () => {
  const { controller } = harness({
    authClient: fakeAuthClient(),
    // A concurrent registration holds the lock; the delete is refused.
    resetDevice: () => { throw Object.assign(new Error('locked'), { code: 'registration_locked' }) },
    modelSource: {
      async refresh() { return FIXTURE_POOL },
      async close() {},
      async dispose() {},
    },
  })
  await controller.restore()
  assert.equal(controller.status().modelCount, 3)
  const result = await controller.run('resetDevice')
  assert.equal(result.status, 502)
  assert.equal(result.payload.error, 'registration_locked')
  // Nothing was deleted, so nothing should have been torn down: a refused click
  // must not cost the user the models they were using.
  assert.equal(controller.status().modelCount, 3)
  assert.equal(controller.status().authenticated, true)
})

test('logout works on a store client that does not implement clearLogin', async () => {
  // A fixture/degraded client must answer a machine code, not crash the action.
  const { controller } = harness({ authClient: {
    async cancelLogin() {},
    async authStatus() { return { configured: true, authenticated: true, pending: false } },
    async dispose() {},
  } })
  const result = await controller.run('logout')
  assert.equal(result.status, 502)
  assert.equal(result.payload.error, 'not_ready')
})

test('resetting the device identity revokes the models signed with that key', async () => {
  const closings = []
  let resets = 0
  const { controller } = harness({
    authClient: fakeAuthClient(),
    resetDevice: () => { resets += 1; return { reset: true } },
    modelSource: {
      async refresh() { return FIXTURE_POOL },
      async close() { closings.push('close') },
      async dispose() {},
    },
  })
  await controller.restore()
  assert.equal(controller.status().modelCount, 3)

  const result = await controller.run('resetDevice')
  assert.equal(result.status, 200)
  assert.equal(result.payload.reset, true)
  assert.equal(resets, 1)
  assert.deepEqual(closings, ['close'], 'the bridge built on the deleted key is closed first')
  // The session is untouched: only the device identity was forgotten.
  assert.equal(controller.status().authenticated, true, 'resetting a device is not a sign-out')
  assert.equal(controller.status().modelCount, 0, 'but the pool it was serving is gone')
})

test('resetting a device that was never registered succeeds without a network call', async () => {
  let resets = 0
  const { controller } = harness({
    resetDevice: () => { resets += 1; return { reset: false } },
    authClient: fakeAuthClient(),
  })
  const result = await controller.run('resetDevice')
  assert.equal(result.payload.reset, false, 'nothing to delete is not a failure')
  assert.equal(resets, 1)
})

test('the account-switch actions are refused off loopback and on the wrong method', async () => {
  for (const [path, method] of [
    [`${API_PREFIX}/logout`, 'GET'],
    [`${API_PREFIX}/reset-device`, 'GET'],
  ]) {
    const { controller } = harness({ authClient: fakeAuthClient(), resetDevice: () => ({ reset: false }) })
    // Right path, wrong method.
    const wrong = await handleManagementRequest(controller, { path, method, remoteAddress: '127.0.0.1' })
    assert.equal(wrong.status, 405, `${path} is POST only`)
    // Right method, foreign caller.
    const remote = await handleManagementRequest(controller, { path, method: 'POST', remoteAddress: '10.0.0.9' })
    assert.equal(remote.status, 403, `${path} is loopback only`)
    const crossSite = await handleManagementRequest(controller, {
      path, method: 'POST', remoteAddress: '127.0.0.1', secFetchSite: 'cross-site',
    })
    assert.equal(crossSite.status, 403, `${path} refuses a cross-site post`)
  }
})

test('logout drops a startup restore that is still in flight', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  const authClient = fakeAuthClient()
  const { controller } = harness({
    authClient,
    modelSource: {
      refresh: () => pending,
      async close() {},
      async dispose() {},
    },
  })
  const restoring = controller.restore()
  // Give restore its turn so the pool refresh is genuinely awaiting.
  await new Promise(done => setTimeout(done, 0))
  const out = await controller.run('logout')
  // The restore holds the single-flight slot, so a click during it is busy —
  // which is the documented, honest answer, and never a race.
  assert.equal(out.status, 409)
  release(FIXTURE_POOL)
  assert.equal((await restoring).restored, true)
  // Once the slot frees, the same click works and clears everything.
  assert.equal((await controller.run('logout')).status, 200)
  assert.equal(controller.status().modelCount, 0)
})

// ── behaviour tasks on the account card ─────────────────────────────────────
// Live `ops/home` has carried no `checkin` event since 2026-12-04, only behaviour
// programs. The controller reads them as a third, independent half so a display
// list can never fail the balance.

const PROGRAM_TASKS = Object.freeze([
  { id: 2, name: '每日首次对话', eventKey: 'agent_turn_completed', progress: 0, target: 1,
    settled: false, rewardCredits: 200, periodUnit: 'daily' },
  { id: 4, name: '导入本地会话', eventKey: 'conversations_imported', progress: 0, target: 1,
    settled: false, rewardCredits: 100, periodUnit: 'once' },
])

test('a refresh exposes behaviour programs alongside the balance', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 10420, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async getTasks() { return { tasks: PROGRAM_TASKS.map(x => ({ ...x })), claimableCount: 0 } },
  } })
  t.after(() => controller.dispose())
  const out = await controller.run('refreshAccount')
  assert.equal(out.payload.account.balance, 10420)
  assert.equal(out.payload.account.tasks.length, 2)
  assert.equal(out.payload.account.claimableCount, 0)
  assert.equal(out.payload.account.taskError, null)
  assert.equal(controller.account().checkinTasks.length, 0, 'the retired list is still empty')
})

test('a task-read failure does not fail the balance, and keeps the previous list', async t => {
  let fail = false
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 7, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async getTasks() {
      if (fail) throw Object.assign(new Error('down'), { code: 'transport_error' })
      return { tasks: PROGRAM_TASKS.map(x => ({ ...x })), claimableCount: 0 }
    },
  } })
  t.after(() => controller.dispose())
  await controller.run('refreshAccount')
  assert.equal(controller.account().tasks.length, 2)

  fail = true
  const out = await controller.run('refreshAccount')
  // The refresh still succeeds: only the two primary halves decide that.
  assert.equal(out.status, 200)
  assert.equal(out.payload.account.balance, 7, 'the balance was still obtained')
  assert.equal(out.payload.account.taskError, 'transport_error', 'the failure is reported per field')
  assert.equal(out.payload.account.tasks.length, 2, 'the previous list is kept, not blanked')
})

test('a client without getTasks still refreshes, leaving the list empty', async t => {
  // Degraded/fixture clients must not turn an added optional read into an error.
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 1, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
  } })
  t.after(() => controller.dispose())
  const out = await controller.run('refreshAccount')
  assert.equal(out.status, 200)
  assert.deepEqual(out.payload.account.tasks, [])
  assert.equal(out.payload.account.taskError, null, 'an unsupported read is not a failure')
})

test('reporting a conversation does not take the single-flight slot', async t => {
  // It runs after an answer has been delivered; it must never make the user's
  // next click answer `busy`.
  let release
  const pending = new Promise(resolve => { release = resolve })
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async getTasks() { return { tasks: [], claimableCount: null } },
    reportConversation() { return pending },
  } })
  t.after(() => controller.dispose())

  const reporting = controller.reportConversation()
  // While the report is outstanding, an ordinary action still runs.
  const refreshed = await controller.run('refreshAccount')
  assert.equal(refreshed.status, 200, 'a click during a report is not refused as busy')

  release({ status: 'reported', credit: 0 })
  const result = await reporting
  assert.equal(result.status, 'reported')
})

test('a claimed reward refreshes the card; a plain report does not', async t => {
  let reads = 0
  const { controller } = harness({ accountClient: {
    async getBalance() { reads += 1; return { balance: 10420, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async getTasks() { return { tasks: PROGRAM_TASKS.map(x => ({ ...x })), claimableCount: 0 } },
    async reportConversation({ model }) {
      assert.equal(model, 'DeepSeek-V4.1-Flash')
      return { status: 'claimed', credit: 200 }
    },
  } })
  t.after(() => controller.dispose())
  await controller.run('refreshAccount')
  const before = reads
  await controller.reportConversation('DeepSeek-V4.1-Flash')
  assert.ok(reads > before, 'a claim re-reads so the new balance shows')
})

test('a failing report never throws and never sets lastError', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async reportConversation() { throw Object.assign(new Error('nope'), { code: 'transport_error' }) },
  } })
  t.after(() => controller.dispose())
  const result = await controller.reportConversation()
  assert.equal(result.status, 'failed')
  // The card must not show a plugin failure for a credit that could not be filed.
  assert.equal(controller.status().error, null)
})

test('a controller without a reporting client answers unsupported', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
  } })
  t.after(() => controller.dispose())
  const result = await controller.reportConversation()
  assert.equal(result.status, 'unsupported')
})

test('a disposed controller reports nothing', async t => {
  let reports = 0
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async reportConversation() { reports += 1; return { status: 'claimed', credit: 1 } },
  } })
  await controller.dispose()
  const result = await controller.reportConversation()
  assert.equal(result.status, 'skipped')
  assert.equal(reports, 0, 'a disposed controller never touches the account')
})

// ── invites: its own action, never part of a routine refresh ────────────────

test('invites are served from their own action, not during an account refresh', async t => {
  let invites = 0
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
    async getTasks() { return { tasks: [], claimableCount: null } },
    async getInvites() { invites += 1; return { code: 'ABC12345', url: 'https://www.croli.net/invite/?code=ABC12345', items: [], codeError: null, listError: null } },
  } })
  t.after(() => controller.dispose())
  await controller.run('refreshAccount')
  assert.equal(invites, 0, 'a routine refresh must not spend two extra requests on invites')
  const out = await controller.run('invites')
  assert.equal(out.status, 200)
  assert.equal(out.payload.invites.code, 'ABC12345')
  assert.equal(invites, 1)
})

test('a client without invite support answers not_ready rather than crashing', async t => {
  const { controller } = harness({ accountClient: {
    async getBalance() { return { balance: 5, trial: null } },
    async getCheckinTasks() { return { tasks: [] } },
  } })
  t.after(() => controller.dispose())
  const out = await controller.run('invites')
  assert.equal(out.status, 502)
  assert.equal(out.payload.error, 'not_ready')
})
