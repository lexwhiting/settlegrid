import { timingSafeEqual, createHash } from 'node:crypto'

// Cap the untrusted header before hashing. The cap is a constant, so it says
// nothing about the secret. Platform header limits already bound this.
const MAX_AUTH_HEADER_LEN = 4096

export type WebhookSecretResult = 'ok' | 'no-secret' | 'unauthorized'

// SHA-256 both sides to fixed 32-byte digests so timingSafeEqual never throws on a
// length mismatch and the length of the secret does not leak. Used only for a
// constant-time equality check, never as a MAC.
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

/**
 * Constant-time check of an `Authorization: Bearer <secret>` header against a
 * shared webhook secret. Returns an enum; the caller owns the response and the
 * logging. Never throws. An unset, empty or whitespace-only secret returns
 * 'no-secret' so the caller fails closed.
 */
export function verifyBearerSecret(
  headers: Headers,
  secret: string | undefined
): WebhookSecretResult {
  const expected = secret?.trim()
  if (!expected) return 'no-secret'
  const raw = headers.get('authorization') ?? ''
  if (raw.length > MAX_AUTH_HEADER_LEN) return 'unauthorized'
  return safeEqual(raw.trim(), `Bearer ${expected}`) ? 'ok' : 'unauthorized'
}
