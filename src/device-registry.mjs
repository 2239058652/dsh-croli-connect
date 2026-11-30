/**
 * EXPERIMENTAL — UNVERIFIED UPSTREAM. Not wired into production.
 *
 * Explicit device registration and the private state file it owns
 * (`direct-device.json`). This class never registers on its own: `register()` runs
 * only because a caller asked for it, at most once per attempt, and never retries.
 *
 * The state file is the same shape the probe already writes, so both tools read
 * each other's output:
 *
 *   { deviceId, publicKey, machineHash, deviceName, deviceModel,
 *     privateKeyPem, registered, registrationAttempted }
 *
 * Fail-closed rules:
 *   - an already-registered device is reused with no network at all;
 *   - an attempt whose outcome is unknown refuses (`device_registration_uncertain`)
 *     instead of registering a second device over it;
 *   - a failed register leaves the attempt marker in place, so the next call
 *     refuses rather than creating extra devices;
 *   - the legacy probe lock, if present, blocks this module.
 *
 * Returns booleans only. No identity, key, or URL is ever returned or logged.
 *
 * @module dsh-croli-connect/device-registry
 */

import { createPrivateKey, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { NativeRelayClient } from './native-relay-client.mjs'
import { createRegistrationDevice, createRegistrationRequest } from './device-registration.mjs'
import { deriveDeviceId } from './device-signing.mjs'

const DEVICE_FILE = 'direct-device.json'
const LOCK_FILE = 'direct-device.register.lock'
/** The older probe's lock; while it exists, that script may be mid-registration. */
const LEGACY_LOCK_FILE = 'direct-device.probe.lock'

const MAX_ARTIFACT = 1_048_576

/**
 * A fixed, non-personal device name. A hostname would leak the machine identity
 * for no benefit, so the label is a constant.
 */
const DEVICE_NAME = 'DSH Croli Plugin'

function fail(code) {
  throw Object.assign(new Error(`device registry: ${code}`), { code })
}

/** Read the device file, bounded before and after the read. */
function readState(path) {
  let size
  try {
    size = statSync(path).size
  } catch {
    return null
  }
  if (!Number.isSafeInteger(size) || size > MAX_ARTIFACT) fail('device_file_too_large')
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    fail('device_file_unreadable')
  }
  if (Buffer.byteLength(raw) > MAX_ARTIFACT) fail('device_file_too_large')
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    fail('device_file_malformed')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('device_file_malformed')
  return value
}

/** Write the state atomically and privately. */
function writeState(path, state) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

/**
 * Create the device file only if it does not exist yet.
 *
 * `writeState` renames over the target, which would clobber a state another
 * writer created in the same window. First creation uses `wx` on the real path so
 * a race loses instead of overwriting an existing identity.
 */
function createStateOnce(path, state) {
  let handle
  try {
    handle = openSync(path, 'wx', 0o600)
  } catch {
    fail('device_file_exists')
  }
  try {
    writeFileSync(handle, JSON.stringify(state))
  } finally {
    closeSync(handle)
  }
}

/** Re-derive the identity from the private key and confirm the file agrees. */
function assertIdentity(state) {
  if (typeof state.privateKeyPem !== 'string' || state.privateKeyPem === '') fail('device_artifact_incomplete')
  if (typeof state.deviceId !== 'string' || !/^[a-f0-9]{64}$/u.test(state.deviceId)) fail('device_artifact_incomplete')
  let key
  try {
    key = createPrivateKey(state.privateKeyPem)
  } catch {
    fail('device_key_invalid')
  }
  if (deriveDeviceId(key) !== state.deviceId) fail('device_identity_mismatch')
  return key
}

export class DeviceRegistry {
  #dataDir
  #store
  #fetch
  #inFlight = null

  /**
   * @param {{ dataDir: string, store: object, fetch?: Function }} options
   */
  constructor(options) {
    if (typeof options?.dataDir !== 'string' || options.dataDir === '') fail('bad_options')
    if (options.store === null || typeof options.store !== 'object'
      || typeof options.store.getSession !== 'function') fail('bad_options')
    const transport = options.fetch ?? globalThis.fetch
    if (typeof transport !== 'function') fail('bad_options')
    // No stat, no read, no socket: construction is inert.
    this.#dataDir = options.dataDir
    this.#store = options.store
    this.#fetch = transport
  }

  /**
   * Register this device once, or reuse the registration already on disk.
   *
   * @returns {Promise<{ registered: boolean, reused: boolean }>}
   */
  async register() {
    if (this.#inFlight !== null) fail('busy')
    const run = this.#run()
    this.#inFlight = run
    try {
      return await run
    } finally {
      if (this.#inFlight === run) this.#inFlight = null
    }
  }

  /**
   * Forget this machine's device identity, so the next `register()` creates a
   * new key and registers it.
   *
   * Why this exists: `register()` reuses an already-registered file without any
   * network call, and `#run()` refuses once `registrationAttempted` is set. After
   * switching accounts there is no path back — a device registered under the old
   * account may not be accepted by the new one, and both of those rules would
   * otherwise block a fresh registration forever.
   *
   * What it does NOT do: it never contacts the relay, so the old device record
   * stays on the previous account. `NativeRelayClient` exposes only challenge,
   * register, and search — there is no delete route to call.
   *
   * It holds the same `direct-device.register.lock` that `register()` takes, so a
   * delete cannot interleave with a registration that is already signing.
   *
   * @returns {{ reset: boolean }} `reset: false` when there was no device file
   */
  reset() {
    // Same lock `register()` takes, for the same reason: deleting the key while a
    // registration is signing with it would race a key that is already in flight.
    // Checking for the lock and then deleting without holding it would leave a
    // window where both can happen, so the delete happens under it.
    if (this.#inFlight !== null) fail('busy')
    const devicePath = join(this.#dataDir, DEVICE_FILE)
    let lock = null
    try {
      lock = openSync(join(this.#dataDir, LOCK_FILE), 'wx', 0o600)
    } catch {
      // No directory at all means no device file either: already reset.
      if (!existsSync(this.#dataDir)) return { reset: false }
      fail('registration_locked')
    }
    try {
      try {
        unlinkSync(devicePath)
        return { reset: true }
      } catch (error) {
        if (error?.code !== 'ENOENT') fail('reset_failed')
        return { reset: false }
      }
    } finally {
      if (lock !== null) {
        try { closeSync(lock); unlinkSync(join(this.#dataDir, LOCK_FILE)) } catch { /* our own lock */ }
      }
    }
  }

  async #run() {
    const devicePath = join(this.#dataDir, DEVICE_FILE)
    try {
      mkdirSync(this.#dataDir, { recursive: true })
    } catch {
      fail('storage_unavailable')
    }
    if (existsSync(join(this.#dataDir, LEGACY_LOCK_FILE))) fail('legacy_probe_lock_present')

    let lock = null
    try {
      lock = openSync(join(this.#dataDir, LOCK_FILE), 'wx', 0o600)
    } catch {
      fail('registration_locked')
    }
    try {
      // Identity first: a registered device needs no session at all, so there is
      // no reason to touch the token store before this check.
      let state = readState(devicePath)
      if (state !== null && state.registered === true) {
        assertIdentity(state)
        return { registered: true, reused: true }
      }
      if (state !== null && state.registrationAttempted === true) {
        // A previous attempt may have created a device upstream. Registering
        // again would consume another slot, so refuse instead.
        fail('device_registration_uncertain')
      }

      // Only now is a session needed: the challenge and register calls are
      // authenticated, and a due token is renewed by the store.
      const session = await this.#store.getSession()
      const client = new NativeRelayClient({ fetch: this.#fetch })

      if (state === null) {
        const device = createRegistrationDevice({ machineName: DEVICE_NAME })
        state = {
          deviceId: device.deviceId,
          publicKey: device.publicKey,
          machineHash: device.machineHash,
          deviceName: device.deviceName,
          deviceModel: device.deviceModel,
          privateKeyPem: device.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          registered: false,
          registrationAttempted: false,
        }
        // `wx` on the real path: an existing file is never replaced.
        createStateOnce(devicePath, state)
      }
      const key = assertIdentity(state)

      const { challenge } = await client.challenge(session.access_token)
      const { body } = createRegistrationRequest(
        {
          privateKey: key,
          deviceId: state.deviceId,
          publicKey: state.publicKey,
          machineHash: state.machineHash,
          deviceName: state.deviceName,
          deviceModel: state.deviceModel,
        },
        challenge,
        { keyStorage: 'file' },
      )

      // The marker goes down before the POST: an unclear outcome must block a
      // second registration rather than silently consume another device slot.
      state = { ...state, registrationAttempted: true }
      writeState(devicePath, state)

      await client.register(session.access_token, body)

      writeState(devicePath, { ...state, registered: true })
      return { registered: true, reused: false }
    } catch (error) {
      const known = new Set(['busy', 'storage_unavailable', 'legacy_probe_lock_present',
        'registration_locked', 'device_file_too_large', 'device_file_unreadable', 'device_file_malformed',
        'device_artifact_incomplete', 'device_key_invalid', 'device_identity_mismatch',
        'device_file_exists', 'device_registration_uncertain'])
      if (known.has(error?.code)) throw error
      // Relay and store errors keep their own stable lowercase codes.
      fail(typeof error?.code === 'string' && /^[a-z0-9_]{1,64}$/u.test(error.code)
        ? error.code
        : 'registration_failed')
    } finally {
      if (lock !== null) {
        try { closeSync(lock); unlinkSync(join(this.#dataDir, LOCK_FILE)) } catch { /* our own lock */ }
      }
    }
  }
}
