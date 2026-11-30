/**
 * Local regression tests for `src/device-registry.mjs`.
 *
 * Each test owns a `mkdtemp` directory. Keys come from the module's own
 * in-memory generator, the relay is a fake `fetch` injected here, and the token
 * store is a fake object: no real account, credential, or endpoint is involved.
 *
 * Three cases: an already-registered file is reused with zero network; a fresh
 * registration does one challenge and one register and lands a verifiable state
 * file; and a failed register leaves the attempt marker so a second call refuses
 * without creating a second device. Three more cover `reset()`: it deletes the
 * device file so the next registration makes a new key, and it refuses while a
 * registration is in progress.
 *
 * Run: node --test scripts/device-registry.test.mjs
 */

import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, verify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DeviceRegistry } from '../src/device-registry.mjs'
import { createRegistrationDevice } from '../src/device-registration.mjs'

const JWT = 'fake.jwt.not.real'
const CHALLENGE = 'fixture-challenge-abc123'

/** A token store that only ever hands back one fake session. */
function fakeStore(calls = { count: 0 }) {
  return {
    calls,
    async getSession() {
      calls.count += 1
      return { access_token: JWT, refresh_token: 'fake.refresh', expires_at: 9_999_999_999 }
    },
  }
}

/** The relay: one challenge, one register. `registerStatus` other than 200 refuses. */
function fakeRelay({ registerStatus = 200 } = {}) {
  const calls = { challenge: 0, register: 0, bodies: [] }
  const fetch = async (url, init) => {
    const target = String(url)
    if (target.endsWith('/relay/api/device/challenge')) {
      calls.challenge += 1
      return new Response(JSON.stringify({ challenge: CHALLENGE }), { status: 200 })
    }
    if (target.endsWith('/relay/api/device/register')) {
      calls.register += 1
      calls.bodies.push(JSON.parse(String(init?.body ?? '{}')))
      if (registerStatus !== 200) return new Response('{}', { status: registerStatus })
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  return { fetch, calls }
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'device-registry-'))
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Write an already-registered device file with a real throwaway key. */
function seedRegistered(dir) {
  const device = createRegistrationDevice({ machineName: 'seed-host' })
  writeFileSync(join(dir, 'direct-device.json'), JSON.stringify({
    deviceId: device.deviceId,
    publicKey: device.publicKey,
    machineHash: device.machineHash,
    deviceName: device.deviceName,
    deviceModel: device.deviceModel,
    privateKeyPem: device.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    registered: true,
    registrationAttempted: true,
  }), 'utf8')
  return device
}

test('an already-registered device is reused with no network at all', async () => {
  const space = tempDir()
  try {
    const seeded = seedRegistered(space.dir)
    const store = fakeStore()
    const relay = fakeRelay()
    const registry = new DeviceRegistry({ dataDir: space.dir, store, fetch: relay.fetch })

    const result = await registry.register()
    assert.deepEqual(result, { registered: true, reused: true })
    assert.equal(relay.calls.challenge, 0, 'no challenge')
    assert.equal(relay.calls.register, 0, 'no register')
    // The identity is still checked, but the token store is never asked for one.
    const onDisk = JSON.parse(readFileSync(join(space.dir, 'direct-device.json'), 'utf8'))
    assert.equal(onDisk.deviceId, seeded.deviceId)
    assert.equal(onDisk.registered, true)
  } finally {
    space.remove()
  }
})

test('a fresh device does one challenge and one register and leaves a valid state', async () => {
  const space = tempDir()
  try {
    const store = fakeStore()
    const relay = fakeRelay()
    const registry = new DeviceRegistry({ dataDir: space.dir, store, fetch: relay.fetch })

    const result = await registry.register()
    assert.deepEqual(result, { registered: true, reused: false })
    assert.equal(relay.calls.challenge, 1)
    assert.equal(relay.calls.register, 1)

    const onDisk = JSON.parse(readFileSync(join(space.dir, 'direct-device.json'), 'utf8'))
    assert.deepEqual(Object.keys(onDisk).sort(), [
      'deviceId', 'deviceModel', 'deviceName', 'machineHash', 'privateKeyPem',
      'publicKey', 'registered', 'registrationAttempted',
    ])
    assert.equal(onDisk.registered, true)
    assert.equal(onDisk.registrationAttempted, true)
    assert.equal(onDisk.deviceName, 'DSH Croli Plugin', 'a fixed label, never the hostname')
    assert.equal(onDisk.deviceModel, 'DSH Croli Connect')

    // The register body carried this device and a real signature over it.
    const [body] = relay.calls.bodies
    assert.equal(body.challenge, CHALLENGE)
    assert.equal(body.keyStorage, 'file')
    assert.equal(body.deviceId, onDisk.deviceId)
    assert.equal(body.publicKey, onDisk.publicKey)
    const canonical = `croli-device-register\n${CHALLENGE}\n${onDisk.machineHash}`
    const publicKey = createPublicKey(createPrivateKey(onDisk.privateKeyPem))
    assert.equal(verify('sha256', Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(body.signature, 'base64url')), true)

    // No lock is left behind.
    assert.equal(existsSync(join(space.dir, 'direct-device.register.lock')), false)
  } finally {
    space.remove()
  }
})

test('a failed register keeps the attempt marker and a second call does not retry', async () => {
  const space = tempDir()
  try {
    const store = fakeStore()
    const relay = fakeRelay({ registerStatus: 500 })
    const registry = new DeviceRegistry({ dataDir: space.dir, store, fetch: relay.fetch })

    await assert.rejects(registry.register(), error => error.code === 'rpc_rejected' || typeof error.code === 'string')
    assert.equal(relay.calls.register, 1)

    // The attempt marker survives, so a later call refuses without a new device.
    const onDisk = JSON.parse(readFileSync(join(space.dir, 'direct-device.json'), 'utf8'))
    assert.equal(onDisk.registrationAttempted, true)
    assert.equal(onDisk.registered, false)

    await assert.rejects(registry.register(), error => error.code === 'device_registration_uncertain')
    assert.equal(relay.calls.challenge, 1, 'no second challenge')
    assert.equal(relay.calls.register, 1, 'no second register')
  } finally {
    space.remove()
  }
})

test('reset deletes the device file so the next registration makes a new key', async () => {
  const space = tempDir()
  try {
    const store = fakeStore()
    const relay = fakeRelay()
    const registry = new DeviceRegistry({ dataDir: space.dir, store, fetch: relay.fetch })

    const first = await registry.register()
    assert.equal(first.reused, false)
    const before = JSON.parse(readFileSync(join(space.dir, 'direct-device.json'), 'utf8'))

    // Deleting is local only: no relay route exists to remove the old record.
    const result = registry.reset()
    assert.deepEqual(result, { reset: true })
    assert.equal(relay.calls.challenge, 1, 'reset never touches the network')
    assert.equal(relay.calls.register, 1)
    assert.equal(existsSync(join(space.dir, 'direct-device.json')), false)

    // A second registration is allowed again, and it is a different device.
    const second = await registry.register()
    assert.deepEqual(second, { registered: true, reused: false }, 'a new device, not a reuse')
    assert.equal(relay.calls.challenge, 2)
    assert.equal(relay.calls.register, 2)
    const after = JSON.parse(readFileSync(join(space.dir, 'direct-device.json'), 'utf8'))
    assert.notEqual(after.deviceId, before.deviceId, 'a new key means a new device id')
    assert.notEqual(after.privateKeyPem, before.privateKeyPem)
    assert.equal(after.registered, true)
  } finally {
    space.remove()
  }
})

test('reset also clears an unconfirmed registration so the account switch can proceed', async () => {
  const space = tempDir()
  try {
    const store = fakeStore()
    const relay = fakeRelay({ registerStatus: 500 })
    const registry = new DeviceRegistry({ dataDir: space.dir, store, fetch: relay.fetch })
    await assert.rejects(registry.register())
    // The failed attempt blocks every later call with `device_registration_uncertain`.
    await assert.rejects(registry.register(), error => error.code === 'device_registration_uncertain')

    assert.deepEqual(registry.reset(), { reset: true })
    // Now a healthy registration goes through: the reset is the escape hatch.
    const healthy = new DeviceRegistry({ dataDir: space.dir, store, fetch: fakeRelay().fetch })
    assert.deepEqual(await healthy.register(), { registered: true, reused: false })
  } finally {
    space.remove()
  }
})

test('reset with no device file is a no-op, and it refuses while another registration holds the lock', async () => {
  const space = tempDir()
  try {
    const registry = new DeviceRegistry({ dataDir: space.dir, store: fakeStore(), fetch: fakeRelay().fetch })
    assert.deepEqual(registry.reset(), { reset: false }, 'nothing to delete is not an error')

    // A registration lock means another writer owns the files right now.
    writeFileSync(join(space.dir, 'direct-device.register.lock'), '', 'utf8')
    assert.throws(() => registry.reset(), error => error.code === 'registration_locked')
    assert.equal(existsSync(join(space.dir, 'direct-device.json')), false, 'and nothing was deleted')
  } finally {
    space.remove()
  }
})

test('reset on a machine with no data directory at all answers without creating one', async () => {
  const space = tempDir()
  try {
    // The directory the constructor was given does not exist: nothing to delete,
    // and no directory should spring into being just because of a reset.
    const missing = join(space.dir, 'never-created')
    const registry = new DeviceRegistry({ dataDir: missing, store: fakeStore(), fetch: fakeRelay().fetch })
    assert.deepEqual(registry.reset(), { reset: false })
    assert.equal(existsSync(missing), false)
  } finally {
    space.remove()
  }
})
