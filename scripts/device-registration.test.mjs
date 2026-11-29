/**
 * Local regression tests for `src/device-registration.mjs`.
 *
 * Keys are generated in memory by the module under test; nothing is written,
 * dialled, or read from the environment. The challenge binding is verified with
 * an independently built canonical string, never by calling the module again.
 *
 * Run: node --test scripts/device-registration.test.mjs
 */

import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import test from 'node:test'

import { createRegistrationDevice, createRegistrationRequest } from '../src/device-registration.mjs'

const CHALLENGE = 'fixture-challenge-0123456789'

function device(machineName = 'fixture-host') {
  return createRegistrationDevice({ machineName })
}

/** The canonical exactly as the third-party protocol states it. */
function canonicalOf(challenge, machineHash) {
  return `croli-device-register\n${challenge}\n${machineHash}`
}

test('the signature binds the challenge to this machine hash and key', () => {
  const d = device()
  const { body } = createRegistrationRequest(d, CHALLENGE, { keyStorage: 'file' })

  // Shape: exactly the eight documented fields, all strings.
  assert.deepEqual(Object.keys(body).sort(), [
    'challenge', 'deviceId', 'deviceModel', 'deviceName', 'keyStorage',
    'machineHash', 'publicKey', 'signature',
  ])
  for (const value of Object.values(body)) assert.equal(typeof value, 'string')
  assert.equal(body.challenge, CHALLENGE)
  assert.equal(body.keyStorage, 'file')
  assert.equal(body.deviceModel, 'DSH Croli Connect')
  assert.equal(body.deviceName, 'fixture-host')

  // Independent verification against the key the module itself generated.
  const publicKey = createPublicKey(d.privateKey)
  const canonical = canonicalOf(CHALLENGE, body.machineHash)
  assert.equal(verify('sha256', Buffer.from(canonical, 'utf8'), publicKey, Buffer.from(body.signature, 'base64url')), true)
  // base64url: no padding, no '+' or '/'.
  assert.match(body.signature, /^[A-Za-z0-9_-]+$/u)

  // A different challenge, or a different machine hash, must not verify.
  const otherChallenge = canonicalOf('another-challenge', body.machineHash)
  assert.equal(verify('sha256', Buffer.from(otherChallenge, 'utf8'), publicKey, Buffer.from(body.signature, 'base64url')), false)
  const otherHash = canonicalOf(CHALLENGE, 'b'.repeat(64))
  assert.equal(verify('sha256', Buffer.from(otherHash, 'utf8'), publicKey, Buffer.from(body.signature, 'base64url')), false)
})

test('the derived identifiers are internally consistent', () => {
  const d = device()
  const { body } = createRegistrationRequest(d, CHALLENGE, { keyStorage: 'file' })
  const jwk = createPublicKey(d.privateKey).export({ format: 'jwk' })
  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ])
  assert.equal(point.length, 65)
  assert.equal(d.publicKey, point.toString('base64url'))
  assert.equal(d.deviceId, createHash('sha256').update(point).digest('hex'))
  assert.equal(d.machineHash, createHash('sha256').update(`dsh-croli-connect|fixture-host|${d.publicKey}`, 'utf8').digest('hex'))
  assert.equal(body.deviceId, d.deviceId)
  assert.equal(body.publicKey, d.publicKey)

  // A second device is independent.
  const other = device()
  assert.notEqual(other.deviceId, d.deviceId)
  assert.notEqual(other.publicKey, d.publicKey)
})

test('a tampered deviceId or publicKey is refused, not signed', () => {
  const d = device()
  const swappedId = { ...d, deviceId: 'c'.repeat(64) }
  assert.throws(() => createRegistrationRequest(swappedId, CHALLENGE, { keyStorage: 'file' }), (error) => error.code === 'device_id_mismatch')

  // Replace the public key with a well-formed point from another key.
  const stranger = device()
  const swappedKey = { ...d, publicKey: stranger.publicKey }
  assert.throws(() => createRegistrationRequest(swappedKey, CHALLENGE, { keyStorage: 'file' }), (error) => error.code === 'public_key_mismatch')
})

test('bad challenge, storage and machine name are refused by code', () => {
  const d = device()
  const opts = { keyStorage: 'file' }

  for (const challenge of ['', 'a\nb', 'a\rb', 'x'.repeat(1025)]) {
    assert.throws(() => createRegistrationRequest(d, challenge, opts), (error) => error.code === 'bad_challenge')
  }
  // No default storage: an absent or empty declaration is a reject.
  for (const keyStorage of [undefined, '', 'not a token', 'Key Chain']) {
    assert.throws(() => createRegistrationRequest(d, CHALLENGE, { keyStorage }), (error) => error.code === 'bad_key_storage')
  }
  for (const machineName of ['', 'a'.repeat(129), 'line\nbreak', 'tab\there', undefined]) {
    assert.throws(() => createRegistrationDevice({ machineName }), (error) => error.code === 'bad_machine_name')
  }
})
