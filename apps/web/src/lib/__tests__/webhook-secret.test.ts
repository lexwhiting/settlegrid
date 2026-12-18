/**
 * verifyBearerSecret: constant-time shared-secret check for inbound webhooks.
 * Runs against real node:crypto. Pins: never throws on odd lengths, fails
 * closed on a missing secret, trims symmetrically, caps the header.
 */
import { describe, it, expect } from 'vitest'
import { verifyBearerSecret } from '@/lib/webhook-secret'

function headers(auth?: string): Headers {
  const h = new Headers()
  if (auth !== undefined) h.set('authorization', auth)
  return h
}

describe('verifyBearerSecret', () => {
  it("returns 'ok' for the exact Bearer secret", () => {
    expect(verifyBearerSecret(headers('Bearer s3cret'), 's3cret')).toBe('ok')
  })

  it("returns 'unauthorized' for a wrong secret, a missing header or a bare secret", () => {
    expect(verifyBearerSecret(headers('Bearer wrong'), 's3cret')).toBe('unauthorized')
    expect(verifyBearerSecret(headers(), 's3cret')).toBe('unauthorized')
    expect(verifyBearerSecret(headers('s3cret'), 's3cret')).toBe('unauthorized')
  })

  it('does not throw on a header of a different length', () => {
    expect(() => verifyBearerSecret(headers('Bearer ' + 'x'.repeat(500)), 's3cret')).not.toThrow()
    expect(verifyBearerSecret(headers('B'), 's3cret')).toBe('unauthorized')
  })

  it("returns 'unauthorized' for a header over the length cap", () => {
    expect(verifyBearerSecret(headers('Bearer ' + 'x'.repeat(5000)), 's3cret')).toBe('unauthorized')
  })

  it("returns 'no-secret' for an unset, empty or whitespace-only secret", () => {
    expect(verifyBearerSecret(headers('Bearer '), undefined)).toBe('no-secret')
    expect(verifyBearerSecret(headers('Bearer '), '')).toBe('no-secret')
    expect(verifyBearerSecret(headers('Bearer '), '   ')).toBe('no-secret')
  })

  it('trims surrounding whitespace on both sides', () => {
    expect(verifyBearerSecret(headers('  Bearer s3cret  '), ' s3cret\n')).toBe('ok')
  })
})
