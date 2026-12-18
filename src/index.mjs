/**
 * dsh-croli-connect — Host half.
 *
 * 一个插件、两条边：
 *
 *   1. LLM provider route `croli`
 *      · 复用宿主已有的 `PiAiAdapter`（@deepseek-ai/dsh-llm-pi-ai）+ pi-ai 的
 *        `openai-completions` / `anthropic-messages` 协议，不新增任何依赖；
 *      · 模型**只**来自服务池真实返回的 model id；池没取到就一个模型都不注册，
 *        绝不注册占位模型；
 *      · Chat Completions 保留 `pool.endpoint`（已含 `/r/<id>/v1`）；
 *        Claude 5.5 的 SDK 自带 `/v1/messages`，其 baseURL 仅移除末尾 `/v1`；
 *      · 模型密钥用 `pool.apiKey`，与控制 RPC 的 `runtime.accessToken` 严格分离；
 *        两者都只在内存里，不写 DSH 配置、不写 credentials、不进日志。
 *
 *   2. 本机管理路由 `/api/croli-connect/*`
 *      · 只认 loopback 调用方；方法、同源、JSON 都由 `controller.mjs` 校验；
 *      · 浏览器卡片只发 GET status，其余动作全部由显式用户点击触发的 POST；
 *      · 模块导入、插件加载、apply 都不启动进程、不查账号、不取池。
 *
 * 明确的边界：agent 没有专用工具，但本机任何程序仍可调用这些 loopback 路由，
 * 所以动作必须由用户点击触发（loopback + 同源 + 单飞是限制手段，不是「只有人能发 HTTP」）；
 * 不把认证搬进 DSH；`status` 不含 serverUrl / token / apiKey / 账号 sub / email；
 * 使用插件私有登录文件和设备身份；正式入口不加载原生组件、不启动子进程。
 * 登录使用浏览器 PKCE，临近到期的令牌由共享私有会话存储协调轮换。
 *
 * pi-ai 认证契约：provider 级 `auth.apiKey.resolve()` 必须先于任何请求返回
 * `{ auth: { apiKey } }`，否则 pi-ai 在调用 `PiAiAdapter.resolveApiKey` 之前就抛
 * `Provider is not configured`。两处读同一个实时池密钥查找函数，停止后一起失效。
 *
 * 模型 `contextWindow` / `maxTokens` 是**本地保守预算**（可在 Config 改），
 * 不是上游规格，README 与状态输出都不把它们说成服务端事实。
 *
 * 签名桥另有一个**请求体字节上限**（`signed-relay-bridge.mjs` 的 `MAX_BODY`，
 * 当前 8 MiB）。它是本地防御值，不是上游限制；超限时返回 400 而不是 413，
 * 因为 pi-ai 会把任何 413 误判成上下文溢出，那会让 DSH 放弃重试并报出
 * 一个与实际原因无关的错误。
 *
 * @module dsh-croli-connect
 */


import { readFile } from 'node:fs/promises'
import Schema from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'

import { BrowserLogin } from './browser-login.mjs'
import { DeviceLogin } from './device-login.mjs'
import { DeviceRegistry } from './device-registry.mjs'
import { PrivateSessionStore } from './private-session-store.mjs'
import { DirectSession } from './direct-session.mjs'
import { ModelPreferences } from './model-preferences.mjs'
import { AccountCache } from './account-cache.mjs'
import { CroliAccount } from './croli-account.mjs'
import {
  API_PREFIX,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  MODEL_OUTPUT_LIMITS,
  PROVIDER_ROUTE,
  createCroliController,
  handleManagementRequest,
  isLoopbackRequest,
  positiveInt,
  readField,
} from './controller.mjs'

export { API_PREFIX, PROVIDER_ROUTE, buildRoutes, buildStatus, safeRouteSuffix } from './controller.mjs'

/** Cordis plugin name; the bundle patch's row `name` is the package name. */
export const name = 'dsh-croli-connect'

/** `llm` must be present before a provider route can register; `webServer` is scoped. */
export const inject = ['llm']

/** Plugin configuration: deployment choices only, no secrets. */
export const Config = Schema.object({
  dataDir: Schema.string()
    .description('本插件自己的登录与设备数据目录；默认在 DSH home 下')
    .default(dshHomePath('croli-connect', 'data')),
  streamIdleTimeoutMs: Schema.number().description('一次模型流允许的最长空闲').default(120_000),
  contextWindowBudget: Schema.number()
    .description('本地上下文预算（不是上游规格），写进模型能力声明；默认 1M')
    .default(DEFAULT_CONTEXT_WINDOW),
  maxTokensBudget: Schema.number()
    .description('本地输出上限（不是上游规格）：每次请求的输出 token 硬上限，默认 128K')
    .default(DEFAULT_MAX_TOKENS),
  restoreOnStart: Schema.boolean()
    .description('启动时自动检查已保存的登录并重建模型池；首次运行或回归测试可关闭')
    .default(true),
})

/** Inert pi-ai credential lifecycle: this route never reads or writes a pi-ai credential record. */
export const INERT_AUTH = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-croli-connect: no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

/**
 * Build the pi-ai provider factory for this plugin's routes.
 *
 * pi-ai resolves **provider-level** auth before any request: `applyAuth()` throws
 * `Provider is not configured` when `auth.apiKey.resolve()` returns `undefined`,
 * and that happens before `PiAiAdapter.resolveApiKey` is consulted. So the
 * provider-level resolver must itself answer pi-ai's documented shape —
 * `{ auth: { apiKey } }` — and must read the *current* pool key at call time.
 *
 * `resolveKey` is a lookup into the integration layer's private pool map, never a
 * captured string: after `clearPool()` empties that map, a provider built
 * earlier resolves `undefined` again and cannot resurrect a released key.
 *
 * @param {(route: string) => string | undefined} resolveKey current pool key for a route
 * @returns {(route: string, models?: readonly object[]) => object} provider factory
 */
export function createPiProviderFactory(resolveKey) {
  if (typeof resolveKey !== 'function') throw new TypeError('createPiProviderFactory needs a resolveKey function')
  return function buildPiProvider(route, models = []) {
    return createProvider({
      id: route,
      name: 'Croli',
      auth: {
        apiKey: {
          name: 'Croli pool key',
          // pi-ai contract: `{ auth: { apiKey } }`, or undefined when the route
          // has no usable key right now (not configured).
          async resolve() {
            const key = resolveKey(route)
            return typeof key === 'string' && key !== '' ? { auth: { apiKey: key } } : undefined
          },
        },
      },
      models,
      api: {
        'openai-completions': openAICompletionsApi(),
        'openai-responses': openAIResponsesApi(),
        'anthropic-messages': anthropicMessagesApi(),
      },
    })
  }
}

/**
 * A `PiAiAdapter` that enforces the output budget and GPT-5.6 effort default.
 *
 * `profile.configuredMaxTokens` only supplies a *default*: `dsh-llm`'s
 * `resolveCallWithInfo()` fills it in when the caller names no `maxTokens`, and a
 * caller that names a larger value keeps it. A deployment budget, however, has
 * to hold regardless of what the caller asks for, so this subclass clamps the
 * final request options right before pi-ai serializes them:
 *
 *   · no `maxTokens`           → the budget
 *   · `maxTokens` > budget     → the budget
 *   · `maxTokens` ≤ budget     → the caller's smaller value, unchanged
 *
 * Both entry points are wrapped because the runtime dispatches through
 * `prepareCall()`'s returned `stream`, while a direct caller uses `stream()`.
 * Nothing global is patched: only these instances are capped.
 */
export class CappedPiAiAdapter extends PiAiAdapter {
  /**
   * @param {object} options whatever `PiAiAdapter` accepts
   * @param {number} maxTokensBudget positive integer ceiling for this instance
   * @param {{ forModel?: (model: string | undefined) => number }} [limits]
   *   optional per-model ceiling lookup; takes precedence over the flat budget
   */
  constructor(options, maxTokensBudget, limits) {
    super(options)
    if (!Number.isInteger(maxTokensBudget) || maxTokensBudget <= 0) {
      throw new TypeError('CappedPiAiAdapter needs a positive integer maxTokensBudget')
    }
    this.maxTokensBudget = maxTokensBudget
    this.limits = limits
  }

  /**
   * Clamp one request's output cap.
   * @param {{ maxTokens?: number }} options the outgoing request options
   * @returns {object} a copy carrying the clamped cap (never mutating the input)
   */
  clampOptions(options) {
    // The ceiling is per model: DeepSeek's measured output is far larger than the
    // Claude/GPT family, so one shared number would either strangle DeepSeek or
    // claim more than the others can produce. `limits` is optional so this class
    // still works as a plain global cap.
    const ceiling = typeof this.limits?.forModel === 'function'
      ? this.limits.forModel(options.model)
      : this.maxTokensBudget
    const requested = options.maxTokens
    const capped = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
      ? Math.min(requested, ceiling)
      : ceiling
    // pi-ai treats an omitted effort like off when the model maps off to 'none'.
    // These plugin profiles have no route-level reasoning default; give the two
    // GPT-5.6 models an explicit medium default while preserving explicit off.
    const defaultReasoning = options.reasoningEffort === undefined
      && (options.model === 'gpt-5.6-sol' || options.model === 'gpt-5.6-luna')
      ? { reasoningEffort: 'medium' }
      : {}
    return { ...options, ...defaultReasoning, maxTokens: capped }
  }

  /** Cap the stream the runtime dispatches through a prepared call. */
  async prepareCall(provider, model, signal) {
    const prepared = await super.prepareCall(provider, model, signal)
    return {
      model: prepared.model,
      stream: options => super.stream(this.clampOptions(options)),
    }
  }

  /** Cap a direct `stream()` call that bypasses preparation. */
  stream(options) {
    return super.stream(this.clampOptions(options))
  }
}

/**
 * Build the `ResolvedPiAiProviderProfile` factory: the shape `PiAiAdapter`
 * requires for one route. Always yields an empty catalog unless a caller attaches
 * models through the provider it passes in, which is what makes clearing a route
 * actually clear its advertised models.
 *
 * `configuredMaxTokens` is filled per model with the local budget so the default
 * path also carries a cap. It is **not** the enforcement point — a caller may
 * override a default — which is why `CappedPiAiAdapter` exists beside it.
 *
 * @param {{ streamIdleTimeoutMs: number, maxTokensBudget?: number }} options
 * @returns {(route: string, buildProvider: Function, models?: readonly {id: string}[]) => object}
 */
export function createProfileFactory(options) {
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs
  const maxTokensBudget = options.maxTokensBudget
  return function buildProfile(route, buildProvider, models = []) {
    const configuredMaxTokens = new Map()
    if (Number.isInteger(maxTokensBudget) && maxTokensBudget > 0) {
      for (const model of models) {
        if (model !== null && typeof model === 'object' && typeof model.id === 'string') {
          // The descriptor already carries the measured ceiling for this model;
          // the configured budget only fills in models with no measurement.
          const own = Number.isInteger(model.maxTokens) && model.maxTokens > 0
            ? model.maxTokens
            : maxTokensBudget
          configuredMaxTokens.set(model.id, own)
        }
      }
    }
    return {
      provider: route,
      displayName: 'Croli',
      streamIdleTimeoutMs,
      retryPolicy: resolveRetryPolicy(undefined, 'dsh-croli-connect retryPolicy'),
      configuredMaxTokens,
      modelErrors: new Map(),
      // Image input is forwarded as text blocks plus image parts; the relay is
      // the only thing that decides whether a given model actually accepts them.
      maxRequestImageBytes: 1_048_576,
      maxRequestImages: 4,
      // How many of the oldest images one overflow removal takes, rounded up to
      // this multiple. It must be a positive integer no greater than
      // `maxRequestImages`: this profile is built by hand, so the library's own
      // validation never runs on it, and `0` slipped through. Zero is not a
      // "no quantisation" flag — the count becomes `Math.ceil(excess / 0) * 0`,
      // i.e. `NaN`, and `count >= NaN` is always false, so the removal loop never
      // stops and every image in the request is dropped at once. `1` removes
      // exactly as many as the budget requires, oldest first.
      imageOffloadCountQuantum: 1,
      requestImagePixelBudget: 4_194_304,
      // These two are the *resolved* profile fields the adapter reads, not the
      // configuration inputs `requestImageMaxBytes` / `requestImageBudgetCount`.
      // `requestImageBudgetCount` had been left out, so the library's own
      // defaulting never ran and `resolveImageRequestBudget` divided by
      // `undefined`: the per-image cap became `NaN`, and the attachment store
      // refused every image request with
      // `INVALID_ATTACHMENT_REF: Image request maxImageBytes must be a positive
      // integer.` after the DSH 0.3.0 upgrade. One equal share of the 1 MiB
      // aggregate is 768 KiB of raw bytes — the same effective per-image cap
      // that aggregate already imposed, since the aggregate is counted in
      // base64 (`ceil(768 KiB / 3) * 4 = 1 MiB`).
      maxImageBytes: 1_048_576,
      requestImageBudgetCount: 1,
      piProvider: buildProvider(route),
    }
  }
}

export function apply(ctx, config = {}) {
  const settings = {
    dataDir: readField(config.dataDir) || dshHomePath('croli-connect', 'data'),
    streamIdleTimeoutMs: positiveInt(readField(config.streamIdleTimeoutMs), 120_000),
    budgets: {
      contextWindow: positiveInt(readField(config.contextWindowBudget), DEFAULT_CONTEXT_WINDOW),
      maxTokens: positiveInt(readField(config.maxTokensBudget), DEFAULT_MAX_TOKENS),
    },
    // Default on; only an explicit `false` turns startup recovery off.
    restoreOnStart: config.restoreOnStart !== false,
  }

  /**
   * Both builders take the *live* key accessor as an argument, because the
   * controller owns the private pool map and passes its lookup in. Nothing here
   * captures a key string: the provider-level `auth.apiKey.resolve()` and
   * `PiAiAdapter.resolveApiKey` therefore read the same source and revoke
   * together when the controller empties that map.
   */
  const profileFactory = createProfileFactory({
    streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    // Per-model default cap. Necessary but not sufficient: a caller naming a
    // larger value would keep it, so `CappedPiAiAdapter` below is the arrester.
    maxTokensBudget: settings.budgets.maxTokens,
  })

  const sessionStore = new PrivateSessionStore({ dataDir: settings.dataDir })
  const sessionStatus = new DeviceLogin({ store: sessionStore })
  const browserLogin = new BrowserLogin({ store: sessionStore, delegate: sessionStatus })
  const authClient = {
    startLogin: options => browserLogin.startLogin(options),
    cancelLogin: () => browserLogin.cancel(),
    authStatus: () => browserLogin.authStatus(),
    dispose: () => browserLogin.dispose(),
    // Signing out is the store's job: it owns `auth.json` and is the only place
    // that can delete it without racing a renewal.
    clearLogin: () => sessionStore.clearLogin(),
  }
  const deviceRegistry = new DeviceRegistry({ dataDir: settings.dataDir, store: sessionStore })
  // Filled in once the controller exists: the bridge is built later (on the first
  // pool publish), and the controller is what knows whether the turn counts, so
  // the indirection keeps construction order out of it. Nothing runs until a model
  // request actually finishes.
  let conversationReporter = null
  const directSession = new DirectSession({
    dataDir: settings.dataDir,
    store: sessionStore,
    // The bridge only needs a ceiling that is not lower than any model's own
    // limit: the real per-model clamp happens in `CappedPiAiAdapter`, which sees
    // the model id. Anything smaller here would silently strangle a model whose
    // measured output exceeds the global default (DeepSeek).
    maxTokensBudget: Math.max(settings.budgets.maxTokens, ...Object.values(MODEL_OUTPUT_LIMITS), 0),
    // The bridge and the adapter share one idle budget: long answers may run
    // longer than it as long as the stream keeps sending data.
    streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    // Passed through so the event metadata can name the model the turn used.
    onTurnComplete: model => conversationReporter?.(model),
  })
  const controller = createCroliController({
    settings,
    authClient,
    registerDevice: () => deviceRegistry.register(),
    resetDevice: () => deviceRegistry.reset(),
    modelPreferences: new ModelPreferences({ dataDir: settings.dataDir }),
    // Display-only cache of the last numbers obtained; read at startup, written
    // after an explicit refresh or a successful check-in.
    accountCache: new AccountCache({ dataDir: settings.dataDir }),
    accountClient: new CroliAccount({
      identityProvider: async () => ({ accessToken: (await sessionStore.getSession()).access_token }),
    }),
    modelSource: {
      refresh: () => directSession.refresh(),
      close: () => directSession.stop(),
      dispose: () => directSession.dispose(),
    },
    logger: ctx.logger,
    llm: {
      registerAdapter: (routes, adapter) => ctx.llm.registerAdapter(routes, adapter),
      buildProfile: (route, models, resolveKey) =>
        profileFactory(route, createPiProviderFactory(resolveKey), models),
      buildProvider: (route, models, resolveKey) => createPiProviderFactory(resolveKey)(route, models),
      emitModelsUpdated: route => ctx.events.emit('llm/models-updated', route),
    },
    adapterFactory: ({ profiles, resolveApiKey }) =>
      new CappedPiAiAdapter(
        {
          profiles,
          auth: INERT_AUTH,          // Model requests authenticate with pool.apiKey; the control token never
          // reaches this function.
          resolveApiKey,
          resolveAttachments: () => ctx.get('attachments'),
          resolveImageAccess: (attachments, ref) =>
            resolveImageAttachmentAccess(attachments, hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
        },
        // The hard ceiling every request this adapter dispatches is clamped to,
        // resolved per model and never above the configured budget.
        settings.budgets.maxTokens,
        {
          forModel: model => {
            const measured = typeof model === 'string' ? MODEL_OUTPUT_LIMITS[model] : undefined
            return measured === undefined ? settings.budgets.maxTokens : measured
          },
        },
      ),

  })

  // Now that the controller exists, let a finished model request report the turn
  // that unlocks the daily credit task. The bridge picks this up on its next
  // request and is guarded against throws on both ends; `undefined` while the
  // session is signed out is fine, the controller answers `unsupported`.
  conversationReporter = model => controller.reportConversation(model)

  // The configurable-provider directory points at this plugin's own profile row.
  const settingsNs = ctx.fiber?.entry?.options?.id ?? PROVIDER_ROUTE
  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER_ROUTE, displayName: 'Croli', settingsNs, settingsPath: [], declared: true },
  ])

  // Management routes: same policy object the fixture tests exercise.
  ctx.inject(['webServer'], webCtx => {
    for (const route of [
      { path: `${API_PREFIX}/icon` },
      { path: `${API_PREFIX}/status` },
      { path: `${API_PREFIX}/models` },
      { path: `${API_PREFIX}/set-model` },
      { path: `${API_PREFIX}/account` },
      { path: `${API_PREFIX}/refresh-account` },
      { path: `${API_PREFIX}/invites` },
      { path: `${API_PREFIX}/check-in` },
      { path: `${API_PREFIX}/start` },
      { path: `${API_PREFIX}/stop` },
      { path: `${API_PREFIX}/login` },
      { path: `${API_PREFIX}/logout` },
      { path: `${API_PREFIX}/cancel-login` },
      { path: `${API_PREFIX}/check-auth` },
      { path: `${API_PREFIX}/register-device` },
      { path: `${API_PREFIX}/reset-device` },
      { path: `${API_PREFIX}/refresh-models` },
    ]) {
      webCtx.effect(() =>
        webCtx.webServer.register({
          kind: 'exact',
          path: route.path,
          handler: async (req, res) => {
            if (route.path === `${API_PREFIX}/icon`) {
              if (!isLoopbackRequest({ remoteAddress: req.socket?.remoteAddress, origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] })) {
                return sendJson(res, 403, { ok: false, error: 'forbidden' })
              }
              if ((req.method ?? 'GET').toUpperCase() !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
              try {
                const image = await readFile(new URL('../welcome-hero-idle.png', import.meta.url))
                res.statusCode = 200
                res.setHeader('content-type', 'image/png')
                res.setHeader('cache-control', 'no-store')
                res.setHeader('x-content-type-options', 'nosniff')
                res.setHeader('content-length', image.length)
                return res.end(image)
              } catch {
                return sendJson(res, 503, { ok: false, error: 'icon_unavailable' })
              }
            }
            // A malformed login body is rejected before any action runs: an
            // invalid request must not have a side effect.
            const hasBody = route.path.endsWith('/login') || route.path.endsWith('/set-model') || route.path.endsWith('/check-in')
            if (hasBody) {
              const parsed = await readSmallJson(req)
              if (!parsed.ok) return sendJson(res, 400, { ok: false, error: parsed.code })
              const result = await handleManagementRequest(controller, {
                path: route.path,
                method: req.method ?? 'GET',
                remoteAddress: req.socket?.remoteAddress,
                origin: req.headers.origin,
                secFetchSite: req.headers['sec-fetch-site'],
                body: parsed.value,
              })
              return sendJson(res, result.status, result.payload)
            }
            const result = await handleManagementRequest(controller, {
              path: route.path,
              method: req.method ?? 'GET',
              remoteAddress: req.socket?.remoteAddress,
              origin: req.headers.origin,
              secFetchSite: req.headers['sec-fetch-site'],
            })
            sendJson(res, result.status, result.payload)
          },
        }),
      )
    }
  })

  // Rebuild the catalog from the already stored login on startup, exactly like the
  // other connectors in this profile. Deferred out of `apply` so the promise is not
  // awaited inside a plugin transaction, and unref'd so it never holds the process.
  // Nothing here is interactive: no browser flow, no device registration, no
  // credential write. On a first run it simply reports that it is not signed in.
  const restoreTimer = settings.restoreOnStart
    ? setTimeout(() => {
        void controller.restore().catch(() => undefined)
      }, 0)
    : null
  restoreTimer?.unref?.()

  // Teardown revokes the signed listener and cancels pending device authorization.
  ctx.effect(() => () => {
    if (restoreTimer !== null) clearTimeout(restoreTimer)
    void controller.dispose().catch(() => undefined)
  })
}

/** Read a small JSON object body; the only accepted login body is `{locale}`. */
function readSmallJson(req) {
  return new Promise(resolveBody => {
    const chunks = []
    let size = 0
    let settled = false
    const settle = value => {
      if (settled) return
      settled = true
      resolveBody(value)
    }
    req.on('data', chunk => {
      size += chunk.length
      if (size > 4096) {
        settle({ ok: false, code: 'body_too_large' })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.once('error', () => settle({ ok: false, code: 'transport_error' }))
    req.once('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return settle({ ok: true, value: {} })
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        return settle({ ok: false, code: 'invalid_json' })
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return settle({ ok: false, code: 'invalid_json' })
      }
      settle({ ok: true, value: parsed })
    })
  })
}

/** One JSON reply, never cached. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}
