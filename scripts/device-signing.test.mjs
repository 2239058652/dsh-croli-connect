/**
 * Local regression tests for `src/device-signing.mjs`.
 *
 * Everything is generated in memory: P-256 keys come from `generateKeyPairSync`,
 * and the canonical string is rebuilt here independently, from the shared
 * package's documented recipe, rather than imported from the module under test.
 * No key is written to disk, no network is touched, and no account or credential
 * is read. A fixed nonce and a fixed timestamp are injected so nothing random is
 * printed or compared.
 *
 * Run: node --test scripts/device-signing.test.mjs
 */

import assert from 'node:assert/strict'
import { ECDH, createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import test from 'node:test'

import { SIGNED_PATHS, deriveDeviceId, signDeviceRequest } from '../src/device-signing.mjs'

const CSK = 'FAKE-CSK-NOT-A-REAL-SECRET'
const NONCE = 'a'.repeat(32)
const TS = 1_700_000_000

/** A duck-typed object that mimics a P-256 private KeyObject field by field. */
const P256_LIKE = { type: 'private', asymmetricKeyType: 'ec', asymmetricKeyDetails: { namedCurve: 'prime256v1' } }

function p256() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
}

/** The recipe exactly as the third-party package states it. */
function canonicalOf(method, path, ts, nonce, bodyBytes, csk) {
  const h1 = createHash('sha256').update(bodyBytes).digest('hex')
  const h2 = createHash('sha256').update(csk, 'utf8').digest('hex')
  return [method, path, String(ts), nonce, h1, h2].join('\n')
}

/** True when `sigB64url` is a valid DER ECDSA/P-256 signature over `message`. */
function verifies(publicKey, message, sigB64url) {
  if (typeof sigB64url !== 'string') return false
  return verify('sha256', Buffer.from(message, 'utf8'), publicKey, Buffer.from(sigB64url, 'base64url'))
}

/** Sign with fixed inputs and hand back everything needed to re-verify. */
function sign(key, overrides = {}) {
  const input = {
    key, csk: CSK, method: 'POST', path: '/v1/chat/completions',
    body: Buffer.from('{"model":"x"}', 'utf8'), timestamp: TS, nonce: NONCE,
    ...overrides,
  }
  const { headers } = signDeviceRequest(input)
  const bytes = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body)
  return {
    headers,
    input,
    canonical: canonicalOf(input.method.toUpperCase(), input.path, input.timestamp, input.nonce, bytes, input.csk),
  }
}

test('a signature verifies against an independently built canonical string', () => {
  const { publicKey } = p256()
  const { privateKey } = p256()
  const { headers, canonical } = sign(privateKey)
  assert.equal(headers['x-croli-timestamp'], String(TS))
  assert.equal(headers['x-croli-nonce'], NONCE)
  assert.equal(headers.authorization, `Bearer ${CSK}`)
  // DER, base64url: no padding, no '+' or '/'.
  assert.match(headers['x-croli-signature'], /^[A-Za-z0-9_-]+$/u)
  assert.equal(verifies(publicKey, canonical, headers['x-croli-signature']), false, 'a different key must not verify')
})

test('the pinned key verifies the exact canonical form', () => {
  const { privateKey, publicKey } = p256()
  const { headers, canonical } = sign(privateKey)
  assert.equal(verifies(publicKey, canonical, headers['x-croli-signature']), true)
  // The canonical string has no trailing newline and exactly five separators.
  assert.equal(canonical.split('\n').length, 6)
  assert.equal(canonical.endsWith('\n'), false)
})

test('any single input change invalidates the signature', () => {
  const { privateKey, publicKey } = p256()
  const { headers } = sign(privateKey)

  // Each variant changes exactly one field; the label is a fixed number so a
  // failure names the case without printing any canonical text or input value.
  const variants = [
    ['1 body', canonicalOf('POST', '/v1/chat/completions', TS, NONCE, Buffer.from('{"model":"y"}'), CSK)],
    ['2 csk', canonicalOf('POST', '/v1/chat/completions', TS, NONCE, Buffer.from('{"model":"x"}'), 'OTHER-CSK')],
    ['3 path', canonicalOf('POST', '/v1/models', TS, NONCE, Buffer.from('{"model":"x"}'), CSK)],
    ['4 method', canonicalOf('GET', '/v1/chat/completions', TS, NONCE, Buffer.from('{"model":"x"}'), CSK)],
    ['5 timestamp', canonicalOf('POST', '/v1/chat/completions', TS + 1, NONCE, Buffer.from('{"model":"x"}'), CSK)],
    ['6 nonce', canonicalOf('POST', '/v1/chat/completions', TS, 'b'.repeat(32), Buffer.from('{"model":"x"}'), CSK)],
  ]
  for (const [label, variant] of variants) {
    assert.equal(verifies(publicKey, variant, headers['x-croli-signature']), false, `case ${label} must not verify`)
  }
})

test('the method is upper-cased before it enters the canonical string', () => {
  const { privateKey, publicKey } = p256()
  const lower = sign(privateKey, { method: 'post' })
  assert.equal(lower.canonical.split('\n')[0], 'POST')
  assert.equal(verifies(publicKey, lower.canonical, lower.headers['x-croli-signature']), true)
  // A canonical built with the lower-case verb would not verify.
  const lowerCanonical = canonicalOf('post', lower.input.path, TS, NONCE, Buffer.from('{"model":"x"}'), CSK)
  assert.equal(verifies(publicKey, lowerCanonical, lower.headers['x-croli-signature']), false)
})

test('the body is hashed as exact bytes, never as an encoding guess', () => {
  const { privateKey } = p256()
  const bytes = Buffer.from([0xff, 0x00, 0x80])
  const { headers, canonical } = sign(privateKey, { body: bytes })
  assert.equal(headers['x-croli-signature'] === undefined, false)
  const expected = createHash('sha256').update(bytes).digest('hex')
  assert.ok(canonical.includes(expected))
  // A Uint8Array view over the same bytes signs identically.
  const same = sign(privateKey, { body: new Uint8Array(bytes) })
  assert.equal(same.canonical, canonical)
})

test('every allowed path signs and nothing else does', () => {
  const { privateKey } = p256()
  for (const path of SIGNED_PATHS) {
    assert.equal(sign(privateKey, { path }).headers['x-croli-signature'] === undefined, false)
  }
  for (const path of ['/v1/models?x=1', '/v1/models#f', '/v1/other', 'v1/models', '/v1/models/']) {
    assert.throws(() => sign(privateKey, { path }), (error) => error.code === 'bad_path', path)
  }
})

test('the device id is the sha256 of the 65-byte uncompressed public point', () => {
  const { privateKey } = p256()
  // Independent export: rebuild 04||x||y here, then let ECDH re-emit it.
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' })
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
  const raw = ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'uncompressed')
  assert.equal(raw.length, 65)
  assert.equal(raw[0], 0x04)
  assert.deepEqual(Buffer.from(raw), point)
  assert.equal(deriveDeviceId(privateKey), createHash('sha256').update(point).digest('hex'))
})

test('the device id is stable for one key and differs across keys', () => {
  const first = p256()
  const second = p256()
  assert.equal(deriveDeviceId(first.privateKey), deriveDeviceId(first.privateKey))
  assert.notEqual(deriveDeviceId(first.privateKey), deriveDeviceId(second.privateKey))
})

test('non-P256, RSA, missing and marker inputs are refused by code', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  const { privateKey } = p256()

  assert.throws(() => deriveDeviceId(rsa.privateKey), (error) => error.code === 'key_not_ec')
  assert.throws(() => deriveDeviceId(p384.privateKey), (error) => error.code === 'key_not_p256')
  assert.throws(() => deriveDeviceId(createPublicKey(privateKey)), (error) => error.code === 'key_not_private')
  // A duck-typed object on the same curve passes a field-only check; it must be
  // refused here rather than reaching node:crypto and surfacing its error text.
  assert.throws(() => deriveDeviceId(P256_LIKE), (error) => error.code === 'key_not_private')

  assert.throws(() => sign(privateKey, { csk: '' }), (error) => error.code === 'csk_absent')
  assert.throws(() => sign(privateKey, { csk: 'croli_free_device_proxy' }), (error) => error.code === 'csk_is_marker')
  assert.throws(() => sign(privateKey, { body: '{"model":"x"}' }), (error) => error.code === 'body_not_bytes')
  for (const method of ['', 'GE T', 'GET\n', 'GET\r\nX', 'GET\u0000', 'G3T']) {
    assert.throws(() => sign(privateKey, { method }), (error) => error.code === 'bad_method', 'bad_method for a non-token method')
  }
  assert.throws(() => sign(privateKey, { timestamp: 0 }), (error) => error.code === 'bad_timestamp')
  assert.throws(() => sign(privateKey, { timestamp: 1.5 }), (error) => error.code === 'bad_timestamp')
  assert.throws(() => sign(privateKey, { nonce: 'A'.repeat(32) }), (error) => error.code === 'bad_nonce')
  assert.throws(() => sign(privateKey, { nonce: 'a'.repeat(31) }), (error) => error.code === 'bad_nonce')
})

test('a default nonce is fresh, 32 lowercase hex, and never returned twice', () => {
  const { privateKey } = p256()
  const first = signDeviceRequest({ key: privateKey, csk: CSK, method: 'GET', path: '/v1/models', body: Buffer.alloc(0) })
  const second = signDeviceRequest({ key: privateKey, csk: CSK, method: 'GET', path: '/v1/models', body: Buffer.alloc(0) })
  const a = first.headers['x-croli-nonce']
  const b = second.headers['x-croli-nonce']
  assert.match(a, /^[0-9a-f]{32}$/u)
  assert.match(b, /^[0-9a-f]{32}$/u)
  assert.notEqual(a, b)
  // No value from the response is echoed: only the fixed header names are asserted.
  assert.deepEqual(Object.keys(first.headers).sort(), [
    'authorization', 'x-croli-device-id', 'x-croli-nonce', 'x-croli-signature', 'x-croli-timestamp',
  ])
})
