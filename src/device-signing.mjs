/**
 * Device request signing; protocol discovered from third-party implementations.
 *
 * Verified on 2026-11-29 against the live relay: signed model listing and one
 * streamed gpt-6.1-sol response completed successfully. This is observed behavior,
 * not a first-party API compatibility guarantee.
 *
 * It performs no I/O: no network, no file, no process, no credential store. It is
 * a pure function pair over an explicitly supplied private key and secret.
 *
 * Observed scheme (see the package's `signRequest`):
 *
 *   canonical = [METHOD, path, unixSeconds, nonce, sha256hex(body), sha256hex(csk)]
 *     .join('\n')                       // no trailing newline
 *   signature = ECDSA P-256 / SHA-256 over the UTF-8 canonical bytes, DER,
 *     base64url
 *
 * Headers it mirrors: `authorization: Bearer <csk>`, `x-croli-device-id`,
 * `x-croli-timestamp`, `x-croli-nonce`, `x-croli-signature`.
 *
 * The returned header map contains the device secret and a signature. Never log
 * it, never serialise it into a status payload, and never copy it to a place with
 * different retention. The canonical string is deliberately not exported.
 *
 * @module dsh-croli-connect/device-signing
 */

import { KeyObject, createHash, createPublicKey, randomBytes, sign } from 'node:crypto'

/** The only paths this module will sign. A caller cannot sign an arbitrary URL. */
export const SIGNED_PATHS = Object.freeze([
  '/v1/models',
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/responses',
])

/** The device-proxy selector is not a secret and must never be signed as one. */
const DEVICE_PROXY_MARKER = 'croli_free_device_proxy'

/** Unix seconds must stay a safe integer so the canonical string cannot drift. */
const MAX_TIMESTAMP = Number.MAX_SAFE_INTEGER

/** A nonce is exactly 16 random bytes rendered as 32 lowercase hex characters. */
const NONCE_PATTERN = /^[0-9a-f]{32}$/u

/**
 * An HTTP method is a bare alphabetic token. This excludes empty strings, spaces,
 * CR/LF, NUL, and digits, any of which would either corrupt the canonical line
 * structure or name something that is not a method.
 */
const METHOD_PATTERN = /^[A-Za-z]+$/u

/** Everything that can go wrong is a code, not a message carrying a value. */
function fail(code) {
  throw Object.assign(new Error(`device signing rejected: ${code}`), { code })
}

/**
 * Assert that the caller handed in a real P-256 **private KeyObject**.
 *
 * The curve is checked through `asymmetricKeyDetails`, not through key length:
 * a 32-byte scalar from some other curve would pass a length test.
 *
 * The value must be a real `KeyObject`. A duck-typed object carrying the same
 * `type`/`asymmetricKeyType`/`namedCurve` fields would otherwise pass every check
 * here and then fail inside `node:crypto` with that library's own error text,
 * which is neither a fixed code nor something a caller can act on.
 */
function assertP256PrivateKey(key) {
  if (!(key instanceof KeyObject)) fail('key_not_private')
  if (key.type !== 'private') fail('key_not_private')
  if (key.asymmetricKeyType !== 'ec') fail('key_not_ec')
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') fail('key_not_p256')
}

/** The shared secret must be a real secret, and never the public marker. */
function assertCsk(csk) {
  if (typeof csk !== 'string' || csk === '') fail('csk_absent')
  if (csk === DEVICE_PROXY_MARKER) fail('csk_is_marker')
}

/**
 * Derive the device id from the key's own public point.
 *
 * The uncompressed form is rebuilt from the exported JWK coordinates
 * (`04 || x || y`, 65 bytes) and hashed with SHA-256. It is **not** taken from
 * the tail of a PKCS#8 encoding: that trick assumes a fixed DER layout and would
 * silently produce a wrong id for any other encoding of the same key.
 *
 * @param {import('node:crypto').KeyObject} key a P-256 private KeyObject
 * @returns {string} lowercase hex SHA-256 of the 65-byte public point
 */
export function deriveDeviceId(key) {
  assertP256PrivateKey(key)
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') fail('key_not_p256')
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  if (x.length !== 32 || y.length !== 32) fail('public_point_unexpected')
  return createHash('sha256').update(Buffer.concat([Buffer.from([0x04]), x, y])).digest('hex')
}

/**
 * Sign one device request and return only the headers to send.
 *
 * @param {{
 *   key: import('node:crypto').KeyObject,
 *   csk: string,
 *   method: string,
 *   path: string,
 *   body: Uint8Array | Buffer,
 *   timestamp?: number,
 *   nonce?: string,
 * }} input
 * @returns {{ headers: Record<string, string> }}
 */
export function signDeviceRequest(input) {
  if (input === null || typeof input !== 'object') fail('bad_input')
  const { key, csk, method, path, body } = input
  assertP256PrivateKey(key)
  assertCsk(csk)

  // A bare non-empty check would let CR, LF, or any other byte into the first
  // canonical line and silently change how a verifier splits the message. Only a
  // plain alphabetic token is accepted, then upper-cased for the canonical.
  if (typeof method !== 'string' || !METHOD_PATTERN.test(method)) fail('bad_method')
  const upperMethod = method.toUpperCase()

  if (typeof path !== 'string' || !SIGNED_PATHS.includes(path)) fail('bad_path')
  // `includes` already excludes a query or fragment; stated so the rule is clear.

  // The body must arrive as exact bytes. A string here would force this module to
  // guess an encoding, and a wrong guess produces a signature the server rejects
  // for a reason we could not distinguish from a bad key.
  if (!(body instanceof Uint8Array)) fail('body_not_bytes')
  const bodyBytes = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength)

  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > MAX_TIMESTAMP) fail('bad_timestamp')

  const nonce = input.nonce ?? randomBytes(16).toString('hex')
  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) fail('bad_nonce')

  const bodyDigest = createHash('sha256').update(bodyBytes).digest('hex')
  const cskDigest = createHash('sha256').update(csk, 'utf8').digest('hex')
  const canonical = [upperMethod, path, String(timestamp), nonce, bodyDigest, cskDigest].join('\n')
  const signature = sign('sha256', Buffer.from(canonical, 'utf8'), key).toString('base64url')

  // This map is secret-bearing: it is returned, never logged.
  return {
    headers: {
      authorization: `Bearer ${csk}`,
      'x-croli-device-id': deriveDeviceId(key),
      'x-croli-timestamp': String(timestamp),
      'x-croli-nonce': nonce,
      'x-croli-signature': signature,
    },
  }
}
