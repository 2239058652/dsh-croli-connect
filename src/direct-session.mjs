/**
 * Private signed-relay session, wired into the plugin's explicit refresh action.
 *
 * A private per-plugin session that turns two local artifacts into one signed
 * relay bridge. It never registers a device, never mints a key, and never starts
 * the native sidecar. Token renewal is delegated to `PrivateSessionStore`, which
 * rotates a due pair on its own before a publish or a chat; this class only reads
 * what the store hands back and either publishes one bridge or refuses.
 *
 * Fail-closed rules, all deliberate:
 *   - a missing/unexpired-failing session or an unregistered device is a refusal,
 *     never a silent registration;
 *   - losing the pool drops the previous bridge, so a stale entry can never keep
 *     answering after the credential behind it is gone;
 *   - `stop()` invalidates any refresh still in flight by generation, and a bridge
 *     that arrives after that is closed instead of published;
 *   - a caller's disconnect never cancels a shared renewal or search, and never
 *     lets a chat be sent;
 *   - `dispose()` refuses every later call.
 *
 * The bridge's `endpoint`/`apiKey` pair is a live loopback secret. It stays in
 * memory and is returned only through `pool()`.
 *
 * @module dsh-croli-connect/direct-session
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateKey } from 'node:crypto'

import { NativeRelayClient } from './native-relay-client.mjs'
import { createSignedRelayBridge } from './signed-relay-bridge.mjs'
import { deriveDeviceId } from './device-signing.mjs'
import { PrivateSessionStore } from './private-session-store.mjs'

/** Any artifact larger than this is a fault, not a credential. */
const MAX_ARTIFACT_BYTES = 1_048_576

/** A cached pool is reused for at most this long before it is searched again. */
const POOL_TTL_MS = 5 * 60_000

/** The one pool entry this session advertises. */
const POOL_ENTRY_ID = 'deepseek-free-pool'

function fail(code) {
  throw Object.assign(new Error(`direct session: ${code}`), { code })
}

/** Read one private artifact, bounded before and after the read. */
function readBounded(path) {
  let size
  try {
    size = statSync(path).size
  } catch {
    fail('artifact_absent')
  }
  if (!Number.isInteger(size) || size > MAX_ARTIFACT_BYTES) fail('artifact_too_large')
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    fail('artifact_unreadable')
  }
  if (Buffer.byteLength(raw) > MAX_ARTIFACT_BYTES) fail('artifact_too_large')
  try {
    return JSON.parse(raw)
  } catch {
    fail('artifact_malformed')
  }
}

export class DirectSession {
  #dataDir
  #fetch
  #maxTokensBudget
  #streamIdleTimeoutMs
  #store
  #now
  #onTurnComplete = null
  #bridge = null
  #entry = null
  #generation = 0
  #inFlight = null
  #disposed = false
  /** Cached pool for the bridge resolver. Closure-only; never exported. */
  #cache = { pool: null, accessToken: null, at: 0, loading: null }

  /**
   * @param {{ dataDir: string, fetch?: Function, maxTokensBudget?: number, streamIdleTimeoutMs?: number,
   *   store?: object, now?: () => number }} options
   */
  constructor(options) {
    if (typeof options?.dataDir !== 'string' || options.dataDir === '') fail('bad_options')
    const transport = options.fetch ?? globalThis.fetch
    if (typeof transport !== 'function') fail('bad_options')
    const budget = options.maxTokensBudget ?? 131_072
    if (!Number.isInteger(budget) || budget <= 0) fail('bad_options')
    const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 120_000
    if (!Number.isSafeInteger(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0
      || streamIdleTimeoutMs > 2_147_483_647) fail('bad_options')
    const now = options.now ?? Date.now
    if (typeof now !== 'function') fail('bad_options')
    // Optional: told once per successfully finished model request. Held as a
    // plain field, never invoked during construction.
    if (options.onTurnComplete !== undefined && typeof options.onTurnComplete !== 'function') fail('bad_options')
    // Construction performs no I/O: no stat, no read, no socket.
    this.#dataDir = options.dataDir
    this.#fetch = transport
    this.#maxTokensBudget = budget
    this.#streamIdleTimeoutMs = streamIdleTimeoutMs
    this.#now = now
    this.#onTurnComplete = options.onTurnComplete ?? null
    this.#store = options.store ?? new PrivateSessionStore({ dataDir: options.dataDir, fetch: transport, now })
  }

  /** The currently published pool entries, or an empty array before `refresh`. */
  pool() {
    return this.#entry === null ? [] : [this.#entry]
  }

  /**
   * Resolve the pool to sign one chat request with.
   *
   * Runs on every chat start: a due session is renewed (single-flight inside the
   * store), and the pool is searched again when the access token changed or the
   * cached entry is older than its TTL. Concurrent requests share one search.
   *
   * A caller's disconnect does **not** cancel the shared work. `signal` is
   * checked only *around* it: a renewal that is already rotating a token must
   * still save the new pair, and a search another request is waiting on must not
   * be torn down because one client went away. The search carries its own bounded
   * timeout inside `NativeRelayClient` (20 s).
   *
   * @param {AbortSignal} signal the requesting client's signal; never forwarded
   */
  async #resolvePool(signal) {
    const generation = this.#generation
    const aborted = () => signal?.aborted === true
    const stale = () => this.#disposed || generation !== this.#generation

    // Checked before borrowing shared work, so an already-gone client starts none.
    if (aborted()) fail('aborted')
    const session = await this.#store.getSession()
    // The renewal above may have completed for everyone; this caller only needs
    // to know whether it may still use the result.
    if (aborted()) fail('aborted')
    if (stale()) fail('superseded')
    const accessToken = session.access_token

    const cache = this.#cache
    const fresh = cache.pool !== null && cache.accessToken === accessToken
      && this.#now() - cache.at < POOL_TTL_MS
    if (fresh) return cache.pool
    if (cache.loading !== null) return cache.loading

    const loading = (async () => {
      const client = new NativeRelayClient({ fetch: this.#fetch })
      const pool = await client.search(accessToken)
      // A stop during the search invalidates the answer: never cache, never use.
      if (this.#disposed || generation !== this.#generation) fail('superseded')
      cache.pool = pool
      cache.accessToken = accessToken
      cache.at = this.#now()
      return pool
    })()
    cache.loading = loading
    try {
      return await loading
    } finally {
      if (cache.loading === loading) cache.loading = null
    }
  }

  /** Drop the cached pool so the next chat searches again. */
  #clearCache() {
    this.#cache = { pool: null, accessToken: null, at: 0, loading: null }
  }

  /**
   * Read the local session (renewing it through the store when due), confirm the
   * device is registered, and publish one bridge.
   *
   * Single-flight: a call while another is running is `busy`. Renewal is the
   * store's job — this class never starts the native sidecar and never refreshes
   * a token by hand.
   *
   * @returns {Promise<object[]>} current model pool entries
   */
  async refresh() {
    if (this.#disposed) fail('disposed')
    if (this.#inFlight !== null) fail('busy')
    const generation = this.#generation
    const run = (async () => {
      await this.#dropBridge()
      if (this.#disposed || generation !== this.#generation) fail('superseded')
      return this.#prepare(generation)
    })()
    this.#inFlight = run
    try {
      return await run
    } finally {
      if (this.#inFlight === run) this.#inFlight = null
    }
  }

  async #prepare(generation) {
    // The store owns renewal: a token with less than its margin left is refreshed
    // here, single-flight, before anything is searched or published.
    const session = await this.#store.getSession()
    if (this.#disposed || generation !== this.#generation) fail('superseded')
    const accessToken = session.access_token

    const state = readBounded(join(this.#dataDir, 'direct-device.json'))
    if (state === null || typeof state !== 'object' || Array.isArray(state) || state.registered !== true) fail('device_registration_required')
    if (typeof state.privateKeyPem !== 'string' || state.privateKeyPem === '') fail('device_artifact_incomplete')
    if (typeof state.deviceId !== 'string' || !/^[a-f0-9]{64}$/u.test(state.deviceId)) fail('device_artifact_incomplete')
    let key
    try {
      key = createPrivateKey(state.privateKeyPem)
    } catch {
      fail('device_key_invalid')
    }
    if (deriveDeviceId(key) !== state.deviceId) fail('device_identity_mismatch')

    // A losing pool drops whatever was published before: fail closed.
    let bridge = null
    let pool
    try {
      const client = new NativeRelayClient({ fetch: this.#fetch })
      pool = await client.search(accessToken)
      // `stop()`/`dispose()` may have run while the search was in flight.
      if (this.#disposed || generation !== this.#generation) fail('superseded')
      // The start search seeds the resolver cache: the first chat on this bridge
      // must not search a second time.
      this.#cache = { pool, accessToken, at: this.#now(), loading: null }
      bridge = await createSignedRelayBridge({
        key,
        pool,
        maxTokensBudget: this.#maxTokensBudget,
        streamIdleTimeoutMs: this.#streamIdleTimeoutMs,
        fetch: this.#fetch,
        // Every chat start re-checks the session and the pool behind this bridge.
        resolvePool: signal => this.#resolvePool(signal),
        // Forwarded, not wrapped: the bridge already contains any throw from it.
        ...(this.#onTurnComplete === null ? {} : { onTurnComplete: this.#onTurnComplete }),
      })
    } catch (error) {
      this.#clearCache()
      if (bridge !== null) await bridge.close().catch(() => undefined)
      await this.#dropBridge()
      throw error
    }

    // Checked again after the bridge exists: a late arrival must be closed, never
    // published, so a stopped session cannot come back to life.
    if (this.#disposed || generation !== this.#generation) {
      await bridge.close().catch(() => undefined)
      fail('superseded')
    }

    const previous = this.#bridge
    this.#bridge = bridge
    this.#entry = {
      id: POOL_ENTRY_ID,
      name: 'Croli Free',
      endpoint: bridge.endpoint,
      apiKey: bridge.apiKey,
      models: [...pool.models],
      status: 'available',
    }
    if (previous !== null) await previous.close().catch(() => undefined)
    return this.pool()
  }

  /** Revoke the published bridge, if any, and bump the generation. */
  async #dropBridge() {
    const bridge = this.#bridge
    this.#bridge = null
    this.#entry = null
    this.#clearCache()
    if (bridge !== null) await bridge.close().catch(() => undefined)
  }

  /**
   * Revoke the current bridge and invalidate any refresh already running.
   * The object stays usable: a later `refresh()` can publish again from the same
   * files and the same device.
   */
  async stop() {
    this.#generation += 1
    await this.#dropBridge()
  }

  /** Refuse every later call, and revoke the bridge immediately. */
  async dispose() {
    this.#disposed = true
    this.#generation += 1
    await this.#dropBridge()
  }
}
