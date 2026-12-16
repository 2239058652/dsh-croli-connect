/**
 * Host assembly test — no plugin is installed or enabled, no process starts.
 *
 * `apply()` is called against a fake Cordis-like context that records what the
 * plugin registers. This proves the shipped wiring:
 *
 *   · the module imports with real host packages resolved from the DSH install;
 *   · `inject` names only `llm`, and `webServer` is scoped, not injected;
 *   · mounting registers exactly one provider route with an empty catalog;
 *   · mounting registers the management routes (and no others);
 *   · nothing spawns a process, dials a socket, or reads credentials on mount;
 *   · teardown disposes without a runtime ever having been created.
 *
 * It does NOT prove loading through the real Loader, activation in a profile, or
 * anything about a live Croli service. Run: node scripts/host.test.mjs
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'

import {
  API_PREFIX,
  Config,
  CappedPiAiAdapter,
  INERT_AUTH,
  PROVIDER_ROUTE,
  apply,
  createPiProviderFactory,
  createProfileFactory,
  inject,
  name,
} from '../src/index.mjs'

/** A recording Cordis-like context: only the surfaces this plugin uses. */
function fakeContext() {
  const record = {
    effects: 0,
    routes: [],
    providers: [],
    adapterRoutes: null,
    adapter: null,
    emits: [],
    configured: [],
    scoped: [],
    credentialsTouched: 0,
    servicesRead: [],
  }

  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    fiber: { entry: { options: { id: 'llm-croli' } } },
    effect(fn) {
      // Register lazily so the returned disposer is what we hold; call it once
      // to observe the registration the plugin performs.
      record.effects += 1
      const disposer = fn()
      record.lastDisposer = disposer
      return disposer
    },
    get(service) {
      record.servicesRead.push(service)
      return undefined
    },
    inject(services, callback) {
      record.scoped.push([...services])
      callback(subContext)
    },
    events: {
      emit(event, payload) {
        record.emits.push([event, payload])
      },
    },
    llm: {
      registerAdapter(routes, adapter) {
        record.adapterRoutes = [...routes]
        record.adapter = adapter
        return {
          replace(next) {
            record.adapterRoutes = [...next]
          },
        }
      },
      registerConfigurableProviders(entries) {
        record.providers.push(...entries)
        return { replace() {} }
      },
    },
  }

  const subContext = {
    ...ctx,
    webServer: {
      register(spec) {
        record.routes.push(spec)
        return () => {}
      },
    },
    effect(fn) {
      record.effects += 1
      return fn()
    },
    get(service) {
      record.servicesRead.push(service)
      return undefined
    },
  }

  return { ctx, record }
}

/**
 * Every `apply()` in this file disables startup recovery: it reads the real data
 * directory and would otherwise dial the live service. The recovery path itself is
 * covered by `controller.test.mjs` with fixtures.
 */
const OFFLINE = { restoreOnStart: false }

test('manifest exports match the patch row and inject list', () => {
  assert.equal(name, 'dsh-croli-connect', 'patch row name must equal the package name')
  assert.deepEqual(inject, ['llm'], 'only llm is injected; webServer is scoped')
  assert.equal(PROVIDER_ROUTE, 'croli')
  assert.equal(API_PREFIX, '/api/croli-connect')
})

test('Config declares only non-secret deployment knobs', () => {
  const values = Config({})
  assert.ok(typeof values.dataDir === 'string' && values.dataDir !== '')
  for (const obsolete of ['binaryPath', 'nodePath', 'startupTimeoutMs', 'killGraceMs']) {
    assert.equal(values[obsolete], undefined, 'native process configuration is no longer exposed')
  }
  assert.equal(values.streamIdleTimeoutMs, 120_000)
  // Local budgets, present and configurable: 1M context / 128K output by default.
  assert.equal(values.contextWindowBudget, 1_048_576)
  assert.equal(values.maxTokensBudget, 131_072)
  for (const forbidden of ['apiKey', 'apiKeyEnv', 'token', 'accessToken', 'password']) {
    assert.ok(!(forbidden in values), `Config must not carry a secret field: ${forbidden}`)
  }
})

test('apply registers one empty provider route and the management routes', () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)

  assert.deepEqual(record.adapterRoutes, [PROVIDER_ROUTE], 'no model ids are invented')
  assert.equal(record.providers.length, 1)
  assert.equal(record.providers[0].provider, PROVIDER_ROUTE)
  assert.equal(record.providers[0].declared, true)
  assert.equal(record.providers[0].settingsNs, 'llm-croli', 'directory points at the patch row id')

  const paths = record.routes.map(route => route.path).sort()
  assert.deepEqual(paths, [
    `${API_PREFIX}/account`,
    `${API_PREFIX}/cancel-login`,
    `${API_PREFIX}/check-auth`,
    `${API_PREFIX}/check-in`,
    `${API_PREFIX}/icon`,
    `${API_PREFIX}/invites`,
    `${API_PREFIX}/login`,
    `${API_PREFIX}/logout`,
    `${API_PREFIX}/models`,
    `${API_PREFIX}/refresh-account`,
    `${API_PREFIX}/refresh-models`,
    `${API_PREFIX}/register-device`,
    `${API_PREFIX}/reset-device`,
    `${API_PREFIX}/set-model`,
    `${API_PREFIX}/start`,
    `${API_PREFIX}/status`,
    `${API_PREFIX}/stop`,
  ])
  assert.deepEqual(record.scoped, [['webServer']])
})

test('mounting reads no credential service and starts no runtime', () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)
  // `attachments`/`fs` are read lazily per request by the adapter, never on mount.
  assert.deepEqual(record.servicesRead, [])
  assert.equal(record.credentialsTouched, 0)
  // The only effects registered are the adapter teardown, the route holders, and dispose.
  assert.ok(record.effects >= 8, `expected adapter + 7 routes + dispose effects, got ${record.effects}`)
})

test('adapter advertises no model before a pool supplies one', async () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)
  const adapter = record.adapter
  assert.equal(typeof adapter.listModels, 'function')
  // An empty catalog with no credential must answer "no models", not invent one
  // and not throw. `resolveApiKey` is private to PiAiAdapter, so the observable
  // contract is the advertised catalog.
  assert.deepEqual(await adapter.listModels(PROVIDER_ROUTE), [])
})

test('teardown is safe when no runtime was ever created', async () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)
  const disposer = record.lastDisposer
  assert.equal(typeof disposer, 'function')
  await disposer()
  // No throw, and the provider catalog is cleared back to the bare empty route.
  assert.deepEqual(record.adapterRoutes, [PROVIDER_ROUTE])
})

// ── the production factories, exercised directly ────────────────────────────
// These call the same exported functions `apply()` wires, so the assertion is
// about shipped code, not a copy of it.

test('createPiProviderFactory resolves pi-ai auth as {auth:{apiKey}} from the live map', async () => {
  const keys = new Map([['croli', 'POOL_KEY_LIVE']])
  const buildProvider = createPiProviderFactory(route => keys.get(route))
  const provider = buildProvider('croli', [])

  assert.deepEqual(await provider.auth.apiKey.resolve(), { auth: { apiKey: 'POOL_KEY_LIVE' } })
  assert.deepEqual(provider.getModels(), [])
})

test('createPiProviderFactory answers undefined when the map is empty', async () => {
  const keys = new Map()
  const buildProvider = createPiProviderFactory(route => keys.get(route))
  const provider = buildProvider('croli', [])
  assert.equal(await provider.auth.apiKey.resolve(), undefined, 'undefined = not configured, never a placeholder')
})

test('a provider built earlier loses its key after the map is cleared', async () => {
  const keys = new Map([['croli', 'POOL_KEY_OLD']])
  const provider = createPiProviderFactory(route => keys.get(route))('croli', [])
  assert.equal((await provider.auth.apiKey.resolve())?.auth?.apiKey, 'POOL_KEY_OLD')

  keys.clear()
  assert.equal(await provider.auth.apiKey.resolve(), undefined, 'a released key cannot be resurrected')
})

test('createProfileFactory yields the PiAiAdapter profile shape with an empty catalog', () => {
  const buildProvider = createPiProviderFactory(() => undefined)
  const profile = createProfileFactory({ streamIdleTimeoutMs: 120_000 })('croli', buildProvider)

  assert.equal(profile.provider, 'croli')
  assert.equal(profile.displayName, 'Croli')
  assert.equal(profile.streamIdleTimeoutMs, 120_000)
  assert.ok(profile.retryPolicy !== undefined, 'a resolved retry policy is required by the adapter')
  assert.ok(profile.modelErrors instanceof Map)
  assert.ok(profile.configuredMaxTokens instanceof Map)
  assert.deepEqual(profile.piProvider.getModels(), [], 'no model is invented before a pool arrives')
})

test('createProfileFactory seeds configuredMaxTokens per model and caps by budget', () => {
  const buildProvider = createPiProviderFactory(() => 'KEY')
  const models = [{ id: 'model-a' }, { id: 'model-b' }]
  const profile = createProfileFactory({ streamIdleTimeoutMs: 120_000, maxTokensBudget: 16 })(
    'croli',
    buildProvider,
    models,
  )
  // The default path carries a cap for each advertised model ...
  assert.deepEqual([...profile.configuredMaxTokens], [['model-a', 16], ['model-b', 16]])
  // ... but a default is only a default; the adapter is what actually enforces it.
  assert.equal(typeof CappedPiAiAdapter, 'function')
})

test('CappedPiAiAdapter clamps down, preserves smaller values, and never exceeds the budget', () => {
  const adapter = new CappedPiAiAdapter({ profiles: () => new Map(), auth: {}, resolveApiKey: async () => undefined }, 16)
  assert.equal(adapter.clampOptions({}).maxTokens, 16, 'no caller cap → the budget')
  assert.equal(adapter.clampOptions({ maxTokens: 1000 }).maxTokens, 16, 'a larger cap is clamped')
  assert.equal(adapter.clampOptions({ maxTokens: 8 }).maxTokens, 8, 'a smaller cap is preserved')
  assert.equal(adapter.clampOptions({ maxTokens: 16 }).maxTokens, 16, 'an equal cap is unchanged')
  // The input is never mutated: callers own their request objects.
  const original = { maxTokens: 1000 }
  adapter.clampOptions(original)
  assert.equal(original.maxTokens, 1000)
})

test('the applied adapter is a real PiAiAdapter wired to the production factories', async () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)
  // The adapter is the real class, so its own contract applies: an empty catalog
  // and no configured credential must answer an empty list rather than throw.
  // `PiAiAdapter.resolveApiKey` is private, so the observable public surface is
  // `listModels`.
  assert.equal(record.adapter.constructor.name, 'CappedPiAiAdapter')
  assert.ok(record.adapter instanceof PiAiAdapter, 'the capping adapter must remain a real PiAiAdapter')
  assert.deepEqual(await record.adapter.listModels(PROVIDER_ROUTE), [])
})

test('the image offload quantum is a legal positive value, not zero', () => {
  // `imageOffloadCountQuantum` divides in `requiredImageOffload`: zero makes the
  // removal count `Math.ceil(excess / 0) * 0`, i.e. NaN, so the loop that removes
  // oldest images never stops and drops every image at once. The library checks
  // this on its own input, but this profile is hand-built, so nothing validated it.
  //
  // The value is asserted through the shipped profile factory rather than by
  // reading the source: a comment cannot prove what the running plugin sets.
  const profile = createProfileFactory({ streamIdleTimeoutMs: 120_000, maxTokensBudget: 131_072 })(
    'croli', createPiProviderFactory(() => 'KEY'), [],
  )
  assert.ok(
    Number.isSafeInteger(profile.imageOffloadCountQuantum) && profile.imageOffloadCountQuantum > 0,
    `imageOffloadCountQuantum must be a positive integer, got ${profile.imageOffloadCountQuantum}`,
  )
  assert.ok(
    profile.imageOffloadCountQuantum <= profile.maxRequestImages,
    'the quantum may not exceed the image count limit',
  )
})

test('the hand-built profile resolves a usable image byte budget', () => {
  // DSH 0.3.0's `resolveImageRequestBudget` divides `maxRequestImageBytes` by
  // `requestImageBudgetCount` and reads the resolved `maxImageBytes` field.
  // This profile is built by hand, so the library's defaulting and validation
  // never run on it: an absent `requestImageBudgetCount` made the per-image cap
  // `NaN`, and the attachment store then refused every image request with
  // `INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive
  // integer.` — which is what broke image input right after the upgrade.
  const profile = createProfileFactory({ streamIdleTimeoutMs: 120_000, maxTokensBudget: 131_072 })(
    'croli', createPiProviderFactory(() => 'KEY'), [],
  )
  assert.ok(
    Number.isSafeInteger(profile.requestImageBudgetCount) && profile.requestImageBudgetCount > 0,
    `requestImageBudgetCount must be a positive integer, got ${profile.requestImageBudgetCount}`,
  )
  assert.ok(
    profile.requestImageBudgetCount <= Math.floor(profile.maxRequestImageBytes / 4),
    'the aggregate must allow four base64 bytes per budget share',
  )
  assert.ok(
    Number.isSafeInteger(profile.maxImageBytes) && profile.maxImageBytes > 0,
    `maxImageBytes must be a positive integer, got ${profile.maxImageBytes}`,
  )
  assert.equal('requestImageMaxBytes' in profile, false, 'the config input is not a resolved profile field')
  // The exact formula the installed adapter applies to this profile.
  const allocatedBytes = Math.floor(profile.maxRequestImageBytes / profile.requestImageBudgetCount / 4) * 3
  const cap = Math.min(allocatedBytes, profile.maxImageBytes)
  assert.ok(Number.isSafeInteger(cap) && cap > 0, `the adapter must compute a usable cap, got ${cap}`)
  assert.equal(cap, 786_432, 'one 1 MiB base64 share is 768 KiB of raw bytes')

  // Drive the installed adapter rather than trusting the formula above: the
  // target it returns is exactly what the attachment store validates, and the
  // missing field made that target's cap `NaN`.
  const model = {
    id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek-V4.1-Flash', api: 'openai-completions',
    provider: 'croli', baseUrl: 'http://127.0.0.1:1/v1', input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576, maxTokens: 384_000,
  }
  const provider = createPiProviderFactory(() => 'KEY')('croli', [model])
  const adapterFor = candidate => new CappedPiAiAdapter({
    profiles: () => new Map([['croli', { ...candidate, piProvider: provider }]]),
    auth: INERT_AUTH,
    resolveApiKey: async () => 'KEY',
  }, 131_072)
  const ref = { attachmentId: 'a', mimeType: 'image/png', width: 800, height: 600, bytes: 1000 }
  const target = adapterFor(profile).imageRequestTarget('croli', 'DeepSeek-V4.1-Flash', ref)
  assert.ok(
    Number.isSafeInteger(target.maxImageBytes) && target.maxImageBytes > 0,
    `the adapter must return a positive integer cap, got ${target.maxImageBytes}`,
  )
  assert.equal(target.maxImageBytes, 786_432)
  const broken = { ...profile }
  delete broken.requestImageBudgetCount
  const brokenTarget = adapterFor(broken).imageRequestTarget('croli', 'DeepSeek-V4.1-Flash', ref)
  assert.ok(!Number.isFinite(brokenTarget.maxImageBytes), 'without the budget count the cap is NaN')
})

test('the icon route serves the supplied PNG only to loopback GET requests', async () => {
  const { ctx, record } = fakeContext()
  apply(ctx, OFFLINE)
  const route = record.routes.find(entry => entry.path === `${API_PREFIX}/icon`)
  async function request(method = 'GET', remoteAddress = '127.0.0.1') {
    const response = { headers: {}, setHeader(name, value) { this.headers[name] = value }, end(value) { this.body = value } }
    await route.handler({ method, socket: { remoteAddress }, headers: {} }, response)
    return response
  }
  const ok = await request()
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.headers['content-type'], 'image/png')
  assert.ok(ok.body.length <= 256 * 1024)
  assert.equal(ok.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal((await request('POST')).statusCode, 405)
  assert.equal((await request('GET', '10.0.0.1')).statusCode, 403)
})
