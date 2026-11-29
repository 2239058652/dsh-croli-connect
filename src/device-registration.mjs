/**
 * Device registration using a protocol discovered in third-party source.
 *
 * The body and signature were accepted by the live relay on 2026-11-29 with
 * keyStorage='file'. No first-party compatibility guarantee is assumed:
 *
 *   canonical = 'croli-device-register\n' + challenge + '\n' + machineHash
 *   signature = ECDSA P-256 / SHA-256 over its UTF-8 bytes, DER, base64url
 *
 * `keyStorage` is a caller declaration and nothing more. The third-party package
 * claims "keychain" while actually writing a PEM file, so this module never
 * defaults that value and never describes storage it did not perform. What the
 * server accepts here is unknown.
 *
 * Purity: in-memory key generation only. No file, no network, no environment
 * read, no logging. The private key never leaves the returned object.
 *
 * @module dsh-croli-connect/device-registration
 */

import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'

import { deriveDeviceId } from './device-signing.mjs'

/** The one fixed label this integration declares. */
const DEVICE_MODEL = 'DSH Croli Connect'

/** A machine name is a bounded single-line string of printable ASCII. */
const MACHINE_NAME_PATTERN = /^[\x20-\x7e]{1,128}$/u

/** A challenge is a bounded single-line token; its grammar upstream is unverified. */
const CHALLENGE_MAX = 1024

/** A storage declaration is a short lowercase token, never free text. */
const KEY_STORAGE_PATTERN = /^[a-z0-9_-]{1,32}$/u

/** Every rejection is a code; no message ever carries a supplied value. */
function fail(code) {
  throw Object.assign(new Error(`device registration rejected: ${code}`), { code })
}

/** Reject CR/LF anywhere, so a value cannot splice the canonical lines. */
function hasLineBreak(value) {
  return value.includes('\n') || value.includes('\r')
}

/**
 * Create one in-memory registration identity.
 *
 * @param {{ machineName: string }} input
 * @returns {{
 *   privateKey: import('node:crypto').KeyObject,
 *   deviceId: string,
 *   publicKey: string,
 *   machineHash: string,
 *   deviceName: string,
 *   deviceModel: string,
 * }}
 */
export function createRegistrationDevice(input) {
  const machineName = input?.machineName
  if (typeof machineName !== 'string' || !MACHINE_NAME_PATTERN.test(machineName)) fail('bad_machine_name')

  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })

  // Rebuild the uncompressed point from the key's own JWK, exactly as the signing
  // module derives the id: 04 || x || y, 65 bytes, base64url.
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  if (x.length !== 32 || y.length !== 32) fail('public_point_unexpected')
  const publicKeyBytes = Buffer.concat([Buffer.from([0x04]), x, y])
  const publicKey = publicKeyBytes.toString('base64url')

  return {
    privateKey,
    deviceId: deriveDeviceId(privateKey),
    publicKey,
    machineHash: createHash('sha256')
      .update(`dsh-croli-connect|${machineName}|${publicKey}`, 'utf8')
      .digest('hex'),
    deviceName: machineName,
    deviceModel: DEVICE_MODEL,
  }
}

/**
 * Re-derive the device identity from the real public key and check it still
 * matches what the device object claims. A tampered id or public key is a reject.
 */
function assertConsistent(device) {
  const { privateKey, deviceId, publicKey, machineHash } = device ?? {}
  if (privateKey === null || typeof privateKey !== 'object') fail('bad_device')
  if (typeof deviceId !== 'string' || !/^[a-f0-9]{64}$/u.test(deviceId)) fail('bad_device')
  if (typeof publicKey !== 'string' || publicKey === '') fail('bad_device')
  if (typeof machineHash !== 'string' || !/^[a-f0-9]{64}$/u.test(machineHash)) fail('bad_device')

  let derived
  try {
    derived = deriveDeviceId(privateKey)
  } catch {
    fail('bad_device')
  }
  if (derived !== deviceId) fail('device_id_mismatch')

  const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
  const rebuilt = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url')
  if (rebuilt !== publicKey) fail('public_key_mismatch')
}

/**
 * Build the exact registration body for one challenge.
 *
 * @param {object} device a value from {@link createRegistrationDevice}
 * @param {string} challenge the server challenge, echoed verbatim into the canonical
 * @param {{ keyStorage: string }} options an explicit storage declaration
 * @returns {{ body: { deviceId: string, publicKey: string, challenge: string,
 *   signature: string, keyStorage: string, machineHash: string,
 *   deviceName: string, deviceModel: string } }}
 */
export function createRegistrationRequest(device, challenge, options) {
  assertConsistent(device)

  if (typeof challenge !== 'string' || challenge === '' || challenge.length > CHALLENGE_MAX) fail('bad_challenge')
  if (hasLineBreak(challenge)) fail('bad_challenge')

  // No default: the caller must state where it will keep the key, because this
  // module keeps nothing and cannot know.
  const keyStorage = options?.keyStorage
  if (typeof keyStorage !== 'string' || !KEY_STORAGE_PATTERN.test(keyStorage)) fail('bad_key_storage')

  const canonical = `croli-device-register\n${challenge}\n${device.machineHash}`
  const signature = sign('sha256', Buffer.from(canonical, 'utf8'), device.privateKey).toString('base64url')

  return {
    body: {
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      challenge,
      signature,
      keyStorage,
      machineHash: device.machineHash,
      deviceName: device.deviceName,
      deviceModel: device.deviceModel,
    },
  }
}
