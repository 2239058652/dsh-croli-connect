/**
 * Provider stream test — the production assembly, against a local SSE fixture.
 *
 * The assembly is the plugin's own, imported rather than copied:
 * `createPiProviderFactory` + `createProfileFactory` + `INERT_AUTH` +
 * `buildRoutes` from `src/index.mjs`, driving the real `PiAiAdapter` from
 * `@deepseek-ai/dsh-llm-pi-ai` and the real `openai-completions` API from
 * `@earendil-works/pi-ai` — real HTTP, real SSE parsing, real `StreamChunk`
 * emission.
 *
 * What is faked: only the native runtime and the control client. Nothing spawns
 * `croli-server`; no real account, model, or credential is involved, and the
 * only network destination is the fixture below.
 *
 * The pool key is read through a closure over a private `Map`, exactly as the
 * controller owns `poolKeys`. Clearing that map must revoke the key even for an
 * already-built provider — a stream test that still passed after the key was
 * released would mean a provider can outlive its credential.
 *
 * Transport guard: `net.Socket.prototype.connect` is replaced before any SDK
 * module is dynamically loaded, so the only reachable endpoint is the fixture's
 * own 127.0.0.1:<random port>. Any other connect attempt throws, and an argument
 * shape that cannot be classified unambiguously is rejected rather than allowed.
 *
 * Run: node --test-isolation=none --test scripts/provider-stream.test.mjs
 */

import net from 'node:net'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import test from 'node:test'

// ---------------------------------------------------------------------------
// Transport guard — installed before the SDK is loaded.
// ---------------------------------------------------------------------------

/**
 * Describe one `net.Socket.prototype.connect` argument list.
 * @returns {{ port: number | null, host: string | null, path: string | null, understood: boolean }}
 */
function describeConnect(args) {
  const unknown = { port: null, host: null, path: null, understood: false }

  let target = args[0]

  // Node forwards `connect([options, cb])` in some agent paths.
  if (Array.isArray(target)) target = target[0]

  if (typeof target === 'number' || typeof target === 'string') {
    const port = Number(target)
    if (!Number.isInteger(port)) return unknown
    const host = args[1]
    // A bare port with no host resolves to localhost; classify it explicitly.
    if (typeof host === 'string') return { port, host, path: null, understood: true }
    if (typeof host === 'function' || host === undefined) return { port, host: null, path: null, understood: true }
    return unknown
  }

  if (target === null || typeof target !== 'object') return unknown

  // A pipe / unix socket is a path, which we refuse.
  if (typeof target.path === 'string') {
    return { port: null, host: null, path: target.path, understood: true }
  }
  const port = Number(target.port)
  if (!Number.isInteger(port)) return unknown
  const host = target.host
  if (host !== undefined && host !== null && typeof host !== 'string') return unknown
  return { port, host: host ?? null, path: null, understood: true }
}

/** Every connection the process attempts, for the final evidence assertion. */
const connectAttempts = []
/**
 * Ports this file's fixture servers ever listened on.
 *
 * It is an allowlist rather than a single current port because undici pools a
 * client per origin and may reconnect to a fixture that a later test already
 * closed; that reconnect still goes to a loopback socket this test created, not
 * to the network. A port no fixture ever used is always refused.
 */
const fixturePorts = new Set()
let allowedPort = null
let guardInstalled = false

function installTransportGuard() {
  if (guardInstalled) return
  guardInstalled = true
  const original = net.Socket.prototype.connect
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const info = describeConnect(args)
    const host = info.host === null ? '127.0.0.1' : info.host
    const allow = info.understood
      && info.path === null
      && info.port !== null
      && fixturePorts.has(info.port)
      && (host === '127.0.0.1' || host === '::1' || host === 'localhost')
    connectAttempts.push({ ...info, host, allowed: allow })
    if (!allow) {
      // Refuse before any bytes leave: this is the guard, not an error path.
      throw new Error(
        `dsh-croli-connect test: refusing outbound connection to port=${info.port ?? '?'} `
        + `host=${info.host ?? '?'} path=${info.path ?? '-'} (only loopback fixture ports are permitted)`,
      )
    }
    return original.apply(this, args)
  }
}

installTransportGuard()

// ---------------------------------------------------------------------------
// Fixture: an OpenAI-compatible chat-completions SSE server on loopback.
// ---------------------------------------------------------------------------

const FIXTURE_TEXT = 'fixture streamed text'
const FIXTURE_POOL_MODEL = 'fixture-model-text'
const FIXTURE_TOOL_MODEL = 'fixture-model-tools'

function sse(event) {
  return `data: ${JSON.stringify(event)}\n\n`
}

/** Decide the scripted response from the model id in the request body. */
function scriptFor(model, thinking) {
  if (model === FIXTURE_TOOL_MODEL) {
    return [
      sse({ choices: [{ index: 0, delta: { role: 'assistant', content: null } }] }),
      sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_fixture_1', type: 'function', function: { name: 'fixture_lookup', arguments: '{"q":' } }] } }] }),
      sse({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"needle"}' } }] } }] }),
      sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
      sse({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }),
      'data: [DONE]\n\n',
    ]
  }
  return [
    sse({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    ...(model === 'DeepSeek-V4.1-Flash' && thinking?.type === 'enabled' ? [
      sse({ choices: [{ index: 0, delta: { reasoning_content: 'fixture ' } }] }),
      sse({ choices: [{ index: 0, delta: { reasoning_content: 'reasoning' } }] }),
    ] : []),
    sse({ choices: [{ index: 0, delta: { content: 'fixture ' } }] }),
    sse({ choices: [{ index: 0, delta: { content: 'streamed ' } }] }),
    sse({ choices: [{ index: 0, delta: { content: 'text' } }] }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    sse({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } }),
    'data: [DONE]\n\n',
  ]
}

function nativeScriptFor(body) {
  const event = (type, value = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
  const hasResult = body.messages?.some(message => Array.isArray(message.content)
    && message.content.some(part => part.type === 'tool_result'))
  const useTool = body.tools?.length > 0 && !hasResult
  return [
    event('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'claude-opus-5.5',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } }),
    event('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'fixture reasoning' } }),
    event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'fixture-thinking-signature' } }),
    event('content_block_stop', { index: 0 }),
    ...(useTool ? [
      event('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'fixture_lookup', input: {} } }),
      event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":' } }),
      event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '"needle"}' } }),
    ] : [
      event('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: FIXTURE_TEXT } }),
    ]),
    event('content_block_stop', { index: 1 }),
    event('message_delta', { delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }),
    event('message_stop'),
  ]
}

/**
 * Start the fixture. `holdAfterAfterMs` makes the server keep the response open,
 * so an abort test can prove the client stops reading.
 */
async function startFixture({ chunkDelayMs = 0, hangAfterChunks = false } = {}) {
  const requests = []
  const closedSockets = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', async () => {
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
      requests.push({ method: request.method, url: request.url, headers: request.headers, body })

      const chunks = body?.model === 'claude-opus-5.5'
        ? nativeScriptFor(body) : scriptFor(body?.model, body?.thinking)
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        // Close after each response: undici would otherwise keep a pooled socket
        // to *this* fixture's port, and a later keep-alive revalidation against a
        // closed fixture would look like a foreign connection to the transport
        // guard. Closing keeps every recorded attempt attributable to the fixture
        // that is currently allowed.
        connection: 'close',
      })
      let aborted = false
      request.on('close', () => {
        if (!response.writableEnded) {
          aborted = true
          closedSockets.push({ url: request.url, aborted: true })
        }
      })
      for (let index = 0; index < chunks.length; index += 1) {
        if (aborted) return
        // Abort the client's read partway through the text stream.
        if (hangAfterChunks && index === 2) {
          // Stop writing and leave the socket open: only the client's own
          // teardown can end this.
          return
        }
        response.write(chunks[index])
        if (chunkDelayMs > 0) await new Promise((done) => setTimeout(done, chunkDelayMs))
      }
      if (!aborted) response.end()
    })
  })
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready))
  const port = server.address().port
  // Register before any client can connect: the guard admits exactly the ports
  // this file's fixtures listened on.
  fixturePorts.add(port)
  allowedPort = port
  return {
    port,
    requests,
    closedSockets,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => {
      server.closeAllConnections?.()
      server.close(done)
    }),
  }
}

// ---------------------------------------------------------------------------
// Production assembly — imported, never copied.
// ---------------------------------------------------------------------------

const CONTROL_TOKEN = 'test-control-key'
const POOL_KEY = 'test-pool-key'

/**
 * Build the production assembly over the fixture: the plugin's own provider
 * factory, profile factory, and inert auth, plus a real `PiAiAdapter`.
 *
 * `keys` mirrors the controller's private `poolKeys` map. The same closure is
 * handed to the provider factory and to the adapter's `resolveApiKey`, so a
 * stream can only authenticate while the map still holds the route's key.
 */
async function buildProductionAdapter(fixture, { budgets, modelIds } = {}) {
  const index = await import('../src/index.mjs')

  const limits = budgets ?? { contextWindow: 131_072, maxTokens: 8_192 }
  const keys = new Map([['croli', fixture.apiKey ?? POOL_KEY]])

  // Production factories, exactly as apply() wires them.
  const buildProvider = index.createPiProviderFactory(route => keys.get(route))
  const buildProfile = index.createProfileFactory({
    streamIdleTimeoutMs: 30_000,
    maxTokensBudget: limits.maxTokens,
  })

  const pool = poolFor(fixture)
  if (modelIds !== undefined) pool[0].models = modelIds
  const { routes } = index.buildRoutes(pool, limits)
  assert.equal(routes.length, 1, 'the fixture pool yields exactly one serviceable route')
  const { route, models } = routes[0]

  // buildProfile's own catalog is deliberately empty; the models ride on the
  // provider the caller attaches, and the same model list seeds the per-model
  // default cap.
  const provider = buildProvider(route, models)
  const profiles = new Map([[route, { ...buildProfile(route, buildProvider, models), piProvider: provider }]])

  // The production adapter class, not a copy: it is the thing that enforces the
  // request-level output cap.
  const adapter = new index.CappedPiAiAdapter(
    {
      profiles: () => profiles,
      auth: index.INERT_AUTH,
      // Same accessor the controller hands the adapter.
      resolveApiKey: async r => keys.get(r),
      resolveAttachments: () => undefined,
      resolveImageAccess: () => undefined,
    },
    limits.maxTokens,
  )

  return { adapter, keys, index, route, models, profiles, provider }
}

/** A pool shaped like the native contract, pointed at the fixture origin. */
function poolFor(fixture) {
  return [
    {
      id: 'fixture-pool',
      name: 'Fixture pool',
      // Verbatim: already carries the full `/r/.../v1` path.
      endpoint: fixture.endpoint ?? `${fixture.origin}/r/fixture/v1`,
      apiKey: fixture.apiKey ?? POOL_KEY,
      models: [FIXTURE_POOL_MODEL, FIXTURE_TOOL_MODEL],
      status: 'available',
    },
  ]
}

/** Turn an async iterable of StreamChunks into an array. */
async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('the guard is installed and nothing has connected yet', () => {
  assert.equal(guardInstalled, true)
  assert.deepEqual(connectAttempts, [])
})
test('the production factory resolves the pool key through a live lookup', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const { provider, keys } = await buildProductionAdapter(fixture)
  try {
    // pi-ai's documented shape, called with no arguments.
    assert.deepEqual(await provider.auth.apiKey.resolve(), { auth: { apiKey: POOL_KEY } })

    // The lookup is live: releasing the key revokes it for this same provider,
    // which is what stops a pre-built provider from outliving its credential.
    keys.clear()
    assert.equal(await provider.auth.apiKey.resolve(), undefined)

    // Catalog inspection stays local.
    assert.equal(fixture.requests.length, 0)
  } finally {
    await fixture.close()
  }
})

test('the production assembly advertises the pool models and resolves the route', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const { adapter, models } = await buildProductionAdapter(fixture)
  try {
    assert.equal(models[0].baseUrl, `${fixture.origin}/r/fixture/v1`)

    // listModels goes through the real PiAiAdapter with the real pi-ai provider.
    const listed = await adapter.listModels('croli')
    assert.deepEqual(listed.map((model) => model.id).sort(), [FIXTURE_POOL_MODEL, FIXTURE_TOOL_MODEL].sort())
    for (const model of listed) {
      assert.equal(model.provider, 'croli')
      // Image input is declared again: the relay accepts it (verified with a real
      // request), and the bridge now forwards image parts instead of refusing.
      assert.deepEqual(model.inputModalities, ['text', 'image'])
    }

    // resolveModel answers the descriptor the route built.
    const resolved = await adapter.resolveModel('croli', FIXTURE_POOL_MODEL)
    assert.equal(resolved.id, FIXTURE_POOL_MODEL)
    assert.equal(resolved.context.contextWindow, 131_072)

    assert.equal(fixture.requests.length, 0, 'catalog inspection never contacts the endpoint')
  } finally {
    await fixture.close()
  }
})

test('a text stream uses the exact /r/fixture/v1/chat/completions path', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const { adapter } = await buildProductionAdapter(fixture)
  try {
    const chunks = await collect(adapter.stream({
      provider: 'croli',
      model: FIXTURE_POOL_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))

    assert.equal(fixture.requests.length, 1)
    const request = fixture.requests[0]
    assert.equal(request.method, 'POST')
    // Exact path: the pool endpoint's own /r/fixture/v1, nothing re-appended.
    assert.equal(request.url, '/r/fixture/v1/chat/completions')
    assert.ok(!request.url.includes('/v1/v1'), 'the pool endpoint must not be re-suffixed')
    // Model auth is the pool key, never the control token.
    assert.equal(request.headers.authorization, `Bearer ${POOL_KEY}`)
    assert.ok(!JSON.stringify(request.headers).includes(CONTROL_TOKEN), 'the control token never reaches a model request')
    // Harness attribution is present on the real request.
    assert.match(request.headers['user-agent'], /deepseek-harness\//u)
    assert.equal(request.body.stream, true)
    assert.equal(request.body.model, FIXTURE_POOL_MODEL)

    const texts = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text)
    assert.equal(texts.join(''), FIXTURE_TEXT)

    const usageIndex = chunks.findIndex((chunk) => chunk.type === 'usage')
    const finishIndex = chunks.findIndex((chunk) => chunk.type === 'finish')
    assert.ok(usageIndex >= 0, 'usage is emitted')
    assert.ok(finishIndex >= 0, 'a terminal finish is emitted')
    assert.ok(usageIndex < finishIndex, 'usage precedes the terminal finish')
    assert.deepEqual(chunks[finishIndex].reason, { kind: 'stop' })
    assert.equal(chunks[usageIndex].usage.inputTokens, 9)
    assert.equal(chunks[usageIndex].usage.outputTokens, 4)
    assert.equal(chunks[finishIndex + 1], undefined, 'nothing follows the finish')
  } finally {
    await fixture.close()
  }
})

test('tool-call arguments stream as fragments and terminate with tool-calls', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const { adapter } = await buildProductionAdapter(fixture)
  try {
    const chunks = await collect(adapter.stream({
      provider: 'croli',
      model: FIXTURE_TOOL_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look it up' }] }],
      tools: [{
        name: 'fixture_lookup',
        description: 'look up a fixture value',
        parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      }],
    }))

    assert.equal(fixture.requests.length, 1)
    assert.equal(fixture.requests[0].url, '/r/fixture/v1/chat/completions')
    assert.equal(fixture.requests[0].headers.authorization, `Bearer ${POOL_KEY}`)
    assert.ok(Array.isArray(fixture.requests[0].body.tools), 'the tool schema reaches the wire')

    const argumentDeltas = chunks
      .filter((chunk) => chunk.type === 'tool-call-delta')
      .map((chunk) => chunk.argumentsDelta)
    assert.ok(argumentDeltas.length >= 2, `expected fragmented arguments, saw ${argumentDeltas.length}`)
    assert.equal(argumentDeltas.join(''), '{"q":"needle"}')

    const blockEnd = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    assert.ok(blockEnd, 'a tool-call block is assembled')
    assert.equal(blockEnd.block.name, 'fixture_lookup')
    assert.equal(blockEnd.block.id, 'call_fixture_1')
    assert.equal(blockEnd.block.arguments, '{"q":"needle"}')

    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.deepEqual(finish.reason, { kind: 'tool-calls' })

    const usage = chunks.find((chunk) => chunk.type === 'usage')
    assert.ok(usage, 'usage is emitted for a tool-call turn too')
    assert.ok(chunks.indexOf(usage) < chunks.indexOf(finish), 'usage precedes finish')
  } finally {
    await fixture.close()
  }
})

test('an aborted stream stops and releases the connection', async () => {
  const fixture = await startFixture({ hangAfterChunks: true })
  allowedPort = fixture.port
  const { adapter } = await buildProductionAdapter(fixture)
  const controller = new AbortController()
  try {
    const pending = collect(adapter.stream({
      provider: 'croli',
      model: FIXTURE_POOL_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    }))
    await new Promise((done) => setTimeout(done, 250))
    controller.abort()

    const chunks = await pending
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.ok(finish, 'an aborted stream still terminates with a finish chunk')
    assert.ok(
      finish.reason.kind === 'aborted' || finish.reason.kind === 'error',
      `expected an aborted/error finish, got ${JSON.stringify(finish.reason)}`,
    )
    // The fixture observed the client closing the connection.
    const deadline = Date.now() + 5_000
    while (fixture.closedSockets.length === 0 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 25))
    }
    assert.ok(fixture.closedSockets.length >= 1, 'the fixture saw the client connection close')
  } finally {
    controller.abort()
    await fixture.close()
  }
})

test('a released pool key stops the stream before any request', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const { adapter, keys } = await buildProductionAdapter(fixture)
  try {
    // The same provider the earlier tests streamed with, now unkeyed.
    keys.clear()
    const chunks = await collect(adapter.stream({
      provider: 'croli',
      model: FIXTURE_POOL_MODEL,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    assert.ok(finish, 'a terminal finish is emitted rather than a hang')
    assert.equal(finish.reason.kind, 'error')
    assert.match(finish.reason.failure.message, /Provider is not configured/u)
    assert.equal(fixture.requests.length, 0, 'a released key must never reach the endpoint')
  } finally {
    await fixture.close()
  }
})

test('the enforced output cap reaches the wire regardless of the caller', async () => {
  const fixture = await startFixture()
  allowedPort = fixture.port
  const BUDGET = 16
  const { adapter, route } = await buildProductionAdapter(fixture, {
    budgets: { contextWindow: 131_072, maxTokens: BUDGET },
  })
  try {
    const request = (extra, model = FIXTURE_POOL_MODEL) => ({
      provider: route,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      ...extra,
    })

    // Route every case through the production dispatch path the runtime uses.
    const send = async (options) => {
      const prepared = await adapter.prepareCall(options.provider, options.model)
      const chunks = []
      for await (const chunk of prepared.stream(options)) chunks.push(chunk)
      return chunks
    }

    // 1. No caller cap → the local budget is applied, not the model default.
    const noCap = await send(request({}))
    assert.ok(noCap.some((chunk) => chunk.type === 'finish'), 'the stream still terminates')

    // 2. A larger explicit cap → clamped down to the budget.
    await send(request({ maxTokens: 1000 }))

    // 3. A smaller explicit cap → preserved, because it is already stricter.
    await send(request({ maxTokens: 8 }))

    const wire = fixture.requests.map((entry) => entry.body?.max_completion_tokens ?? entry.body?.max_tokens)
    assert.deepEqual(wire, [BUDGET, BUDGET, 8], 'expected 16 / 16 / 8 on the wire')

    // A cap that no request can exceed is the whole point of the budget.
    for (const value of wire) {
      assert.ok(Number.isInteger(value) && value <= BUDGET, `wire cap ${value} exceeds the budget ${BUDGET}`)
    }
  } finally {
    await fixture.close()
  }
})

test('production metadata exposes exact thinking levels and rejects unsupported ones before dispatch', async () => {
  const fixture = await startFixture()
  const { adapter } = await buildProductionAdapter(fixture, {
    modelIds: ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-luna', 'DeepSeek-V4.1-Flash', FIXTURE_POOL_MODEL],
  })
  try {
    const listed = await adapter.listModels('croli')
    const models = await Promise.all(listed.map(model => adapter.resolveModel('croli', model.id)))
    const efforts = id => models.find(model => model.id === id)?.reasoning?.efforts.map(effort => effort.id)
    assert.deepEqual(efforts('gpt-6.1-sol'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(efforts('gpt-5.6-sol'), ['off', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(efforts('gpt-5.6-luna'), ['off', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(efforts('DeepSeek-V4.1-Flash'), ['off', 'low', 'high', 'max'])
    assert.equal(efforts(FIXTURE_POOL_MODEL), undefined)
    for (const [model, reasoningEffort] of [['gpt-6.1-sol', 'off'], ['DeepSeek-V4.1-Flash', 'medium']]) {
      await assert.rejects(collect(adapter.stream({
        provider: 'croli', model, reasoningEffort,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })), { code: 'UNSUPPORTED_REASONING_EFFORT' })
    }
    assert.equal(fixture.requests.length, 0, 'unsupported levels must never reach the transport')
  } finally {
    await fixture.close()
  }
})

test('production adapter sends every advertised GPT and DeepSeek effort to the wire', async () => {
  const fixture = await startFixture()
  const { adapter } = await buildProductionAdapter(fixture, {
    modelIds: ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-luna', 'DeepSeek-V4.1-Flash'],
  })
  try {
    const listed = await adapter.listModels('croli')
    const models = await Promise.all(listed.map(model => adapter.resolveModel('croli', model.id)))
    for (const model of models) {
      for (const { id: reasoningEffort } of model.reasoning.efforts) {
        const prepared = await adapter.prepareCall('croli', model.id)
        const chunks = await collect(prepared.stream({
          provider: 'croli', model: model.id, reasoningEffort, maxTokens: 64,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        }))
        assert.equal(chunks.find(chunk => chunk.type === 'finish')?.reason.kind, 'stop')
        const body = fixture.requests.at(-1).body
        assert.equal(body.model, model.id)
        assert.equal(body.max_completion_tokens ?? body.max_tokens, 64)
        if (model.id === 'DeepSeek-V4.1-Flash') {
          assert.deepEqual(body.thinking, { type: reasoningEffort === 'off' ? 'disabled' : 'enabled' })
          assert.equal(body.reasoning_effort, reasoningEffort === 'off' ? undefined : reasoningEffort)
          const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
          assert.equal(reasoning, reasoningEffort === 'off' ? '' : 'fixture reasoning')
        } else {
          assert.equal(body.reasoning_effort, reasoningEffort === 'off' ? 'none' : reasoningEffort)
          assert.equal(body.thinking, undefined)
        }
      }
    }
    assert.equal(fixture.requests.length, 21)
    for (const model of ['gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-6.1-sol', 'DeepSeek-V4.1-Flash']) {
      await collect(adapter.stream({
        provider: 'croli', model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }))
      const body = fixture.requests.at(-1).body
      if (model.startsWith('gpt-5.6-')) assert.equal(body.reasoning_effort, 'medium')
      else if (model === 'gpt-6.1-sol') assert.equal(body.reasoning_effort, undefined)
      else assert.deepEqual(body.thinking, { type: 'disabled' })
    }
    assert.equal(fixture.requests.length, 25)
  } finally {
    await fixture.close()
  }
})

test('Claude native API exposes five efforts and streams thinking and text with the output cap', async () => {
  const fixture = await startFixture()
  const model = 'claude-opus-5.5'
  const { adapter } = await buildProductionAdapter(fixture, {
    modelIds: [model, 'gpt-6.1-sol', 'DeepSeek-V4.1-Flash'], budgets: { contextWindow: 131072, maxTokens: 64 },
  })
  try {
    const info = await adapter.resolveModel('croli', model)
    assert.deepEqual(info.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh', 'max'])
    for (const reasoningEffort of ['low', 'medium', 'high', 'xhigh', 'max', undefined]) {
      const prepared = await adapter.prepareCall('croli', model)
      const chunks = await collect(prepared.stream({
        provider: 'croli', model, reasoningEffort, maxTokens: 1000, temperature: 0.3,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }))
      const sent = fixture.requests.at(-1)
      assert.equal(sent.url, '/r/fixture/v1/messages?beta=true')
      assert.equal(sent.body.model, model, 'Croli alias must not change to the vendor spelling')
      assert.equal(sent.body.max_tokens, 64)
      assert.equal(sent.body.temperature, undefined)
      assert.notEqual(sent.body.thinking?.type, 'disabled')
      if (reasoningEffort !== undefined) {
        assert.equal(sent.body.thinking.type, 'adaptive')
        assert.equal(sent.body.output_config.effort, reasoningEffort)
      }
      assert.equal(chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join(''), 'fixture reasoning')
      assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), FIXTURE_TEXT)
      assert.equal(chunks.find(c => c.type === 'finish')?.reason.kind, 'stop')
    }
    await assert.rejects(collect(adapter.stream({
      provider: 'croli', model, reasoningEffort: 'off', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })), { code: 'UNSUPPORTED_REASONING_EFFORT' })
    assert.equal(fixture.requests.length, 6)
  } finally {
    await fixture.close()
  }
})

test('Claude completes a signed native tool loop and replays its thinking signature', async () => {
  const fixture = await startFixture()
  const { generateKeyPairSync } = await import('node:crypto')
  const { createSignedRelayBridge } = await import('../src/signed-relay-bridge.mjs')
  const model = 'claude-opus-5.5'
  const upstreamBodies = []
  const bridge = await createSignedRelayBridge({
    key: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey,
    pool: { endpoint: 'https://ds.croli.net/v1', apiKey: POOL_KEY, models: [model] }, maxTokensBudget: 64,
    fetch: async (url, init) => {
      assert.equal(url, 'https://ds.croli.net/v1/messages')
      upstreamBodies.push(Buffer.from(init.body))
      return fetch(`${fixture.origin}/v1/messages`, init)
    },
  })
  fixturePorts.add(Number(new URL(bridge.endpoint).port))
  fixture.endpoint = bridge.endpoint
  fixture.apiKey = bridge.apiKey
  const { adapter, keys } = await buildProductionAdapter(fixture, { modelIds: [model], budgets: { contextWindow: 131072, maxTokens: 64 } })
  const user = { role: 'user', content: [{ type: 'text', text: 'look it up' }] }
  const tools = [{ name: 'fixture_lookup', description: 'fixture lookup', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }]
  try {
    const first = await collect(adapter.stream({ provider: 'croli', model, reasoningEffort: 'low', messages: [user], tools }))
    const finish = first.find(c => c.type === 'finish')
    assert.equal(finish?.reason.kind, 'tool-calls')
    const blocks = first.filter(c => c.type === 'block-end').map(c => c.block)
    const call = blocks.find(b => b.type === 'tool-call')
    assert.equal(call.name, 'fixture_lookup')
    assert.equal(call.arguments, '{"q":"needle"}')
    const assistant = { role: 'assistant', content: blocks,
      source: { kind: 'model', provider: 'croli', model, replayState: finish.replayState } }
    const result = { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'found' }], source: { kind: 'tool', callId: call.id } }
    const second = await collect(adapter.stream({ provider: 'croli', model, reasoningEffort: 'low', messages: [user, assistant, result], tools }))
    assert.equal(second.find(c => c.type === 'finish')?.reason.kind, 'stop')
    assert.equal(second.filter(c => c.type === 'text-delta').map(c => c.text).join(''), FIXTURE_TEXT)
    assert.equal(fixture.requests.length, 2)
    const followup = fixture.requests[1]
    const replayed = followup.body.messages.find(message => message.role === 'assistant')
    assert.ok(replayed.content.some(part => part.type === 'thinking' && part.signature === 'fixture-thinking-signature'))
    assert.ok(replayed.content.some(part => part.type === 'tool_use' && part.id === call.id))
    assert.ok(followup.body.messages.some(message => Array.isArray(message.content)
      && message.content.some(part => part.type === 'tool_result' && part.tool_use_id === call.id)))
    for (const [index, sent] of fixture.requests.entries()) {
      assert.equal(sent.url, '/v1/messages')
      assert.equal(sent.body.max_tokens, 64)
      assert.equal(sent.body.output_config.effort, 'low')
      assert.ok(sent.headers['x-croli-signature'])
      assert.equal(sent.headers.authorization, `Bearer ${POOL_KEY}`)
      assert.equal(sent.headers['x-api-key'], undefined)
      assert.deepEqual(Buffer.from(JSON.stringify(sent.body)), upstreamBodies[index])
    }
  } finally {
    keys.clear()
    await bridge.close()
    await fixture.close()
  }
})

test('every connection attempt stayed on the fixture port', async () => {
  // Evidence for the whole file: each recorded connect was the fixture itself.
  assert.ok(connectAttempts.length >= 2, `expected fixture connections, saw ${connectAttempts.length}`)
  const foreign = connectAttempts.filter((attempt) => !attempt.allowed)
  assert.deepEqual(foreign, [], 'no connection outside the fixture was attempted')
  for (const attempt of connectAttempts) {
    assert.equal(attempt.host, '127.0.0.1', `unexpected host ${attempt.host}`)
  }
  // The guard is not a permissive passthrough: a port no fixture ever listened
  // on is refused outright, even though the fixture ports stay allowed.
  assert.ok(fixturePorts.size >= 2, `expected several fixture ports, saw ${fixturePorts.size}`)
  assert.throws(
    () => net.connect({ host: '127.0.0.1', port: 50783 }),
    /refusing outbound connection/u,
    'the guard must deny any connection to a port no fixture ever used',
  )
})
