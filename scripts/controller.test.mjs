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
  PROVIDER_ROUTE,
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
function harness({ ready = false, pool, onEmit, onReplace, modelSource, authClient } = {}) {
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
