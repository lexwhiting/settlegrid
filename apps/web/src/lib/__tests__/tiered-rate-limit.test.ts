import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/redis', () => ({
  getRedis: vi.fn().mockReturnValue({
    limit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
  }),
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { getTierLimits, checkTieredRateLimit } from '@/lib/rate-limit'
import { getRedis } from '@/lib/redis'
import { logger } from '@/lib/logger'

describe('Tiered Rate Limiting', () => {
  it('returns free tier limits', () => {
    const limits = getTierLimits('free')
    expect(limits.api).toBe(30)
    expect(limits.sdk).toBe(200)
  })

  it('returns builder tier limits', () => {
    const limits = getTierLimits('builder')
    expect(limits.api).toBe(200)
    expect(limits.sdk).toBe(4000)
  })

  it('maps legacy starter to builder tier limits', () => {
    const limits = getTierLimits('starter')
    expect(limits.api).toBe(200)
    expect(limits.sdk).toBe(4000)
  })

  it('maps legacy growth to builder tier limits', () => {
    const limits = getTierLimits('growth')
    expect(limits.api).toBe(200)
    expect(limits.sdk).toBe(4000)
  })

  it('returns scale tier limits', () => {
    const limits = getTierLimits('scale')
    expect(limits.api).toBe(500)
    expect(limits.sdk).toBe(16000)
  })

  it('returns enterprise tier limits', () => {
    const limits = getTierLimits('enterprise')
    expect(limits.api).toBe(1000)
    expect(limits.sdk).toBe(50000)
  })

  it('falls back to free tier for unknown tier', () => {
    const limits = getTierLimits('unknown-tier')
    expect(limits.api).toBe(30)
    expect(limits.sdk).toBe(200)
  })

  it('gives founding members scale tier limits', () => {
    const limits = getTierLimits('free', true)
    expect(limits.api).toBe(500)
    expect(limits.sdk).toBe(16000)
  })

  it('is case-insensitive for tier names', () => {
    const limits = getTierLimits('Enterprise')
    expect(limits.api).toBe(1000)
    expect(limits.sdk).toBe(50000)
  })
})

describe('checkTieredRateLimit — store-failure fail-open (H1)', () => {
  it('fails open with an operator alert when limiter creation throws', async () => {
    // createRateLimiter evaluates getRedis() eagerly — a missing-env throw
    // (requireEnv) surfaces at creation, OUTSIDE checkRateLimit's guard.
    vi.mocked(getRedis).mockImplementationOnce(() => {
      throw new Error('REDIS_URL is not set')
    })

    // Unique raw tier string → unique tier:type cache key → the creation
    // branch is guaranteed to run (nothing cached from other tests).
    const result = await checkTieredRateLimit('ip-1', 'h1-creation-throw-tier', 'api')

    expect(result).toEqual({ success: true, limit: 0, remaining: 0, reset: 0 })
    expect(logger.error).toHaveBeenCalledWith(
      'rate_limit.fail_open',
      expect.objectContaining({ identifier: 'ip-1', error: 'REDIS_URL is not set' })
    )
  })
})

describe('checkTieredRateLimit without counting', () => {
  /** Stands in for Redis: does what Upstash's sliding-window scripts do. The window before counts by the part that still overlaps. */
  const store = () => {
    const counts = new Map<string, number>()
    const evalsha = vi.fn(async (_hash: string, [key, previous]: string[], [tokens, now, window, incrementBy]: number[]) => {
      const inPrevious = Math.floor((1 - (now % window) / window) * (counts.get(previous) ?? 0))
      const inCurrent = counts.get(key) ?? 0
      const used = inPrevious + inCurrent
      if (incrementBy === undefined) return [tokens - used, tokens] // getRemaining()
      if (used >= tokens) return [-1, tokens]
      counts.set(key, inCurrent + incrementBy)
      return [tokens - used - incrementBy, tokens]
    })
    vi.mocked(getRedis).mockReturnValueOnce({ evalsha, zincrby: async () => 1 } as never)
    return evalsha
  }

  it('sees the calls that were counted, and adds none', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 }) // one window
    try {
      store()
      const tier = 'peek-tier' // unknown, so the free limit: 200
      const look = () => checkTieredRateLimit('buyer', tier, 'sdk', false, { count: false })
      for (let i = 0; i < 199; i++) await checkTieredRateLimit('buyer', tier, 'sdk')
      for (let i = 0; i < 3; i++) expect(await look()).toMatchObject({ success: true, remaining: 1 })
      expect(await checkTieredRateLimit('buyer', tier, 'sdk')).toMatchObject({ success: true, remaining: 0 })
      expect(await look()).toMatchObject({ success: false, remaining: 0 })
      expect(await checkTieredRateLimit('other', tier, 'sdk', false, { count: false })).toMatchObject({ success: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps seeing the limit while a buyer goes on calling above it', async () => {
    const start = 1_800_000_000_000
    vi.useFakeTimers({ now: start })
    try {
      store()
      let passed = 0
      for (let second = 0; second < 240; second++) {
        for (let i = 0; i < 20; i++) {
          vi.setSystemTime(start + second * 1000 + i * 50)
          await checkTieredRateLimit('buyer', 'steady-tier', 'sdk') // 1,200 a minute; the limit is 200
        }
        const look = await checkTieredRateLimit('buyer', 'steady-tier', 'sdk', false, { count: false })
        if (second >= 10 && look.success) passed++
      }
      expect(passed).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets the request through when the store fails or hangs', async () => {
    store().mockRejectedValueOnce(new Error('store down'))
    const look = () => checkTieredRateLimit('buyer', 'peek-failure-tier', 'sdk', false, { count: false })
    expect(await look()).toMatchObject({ success: true })
    expect(logger.error).toHaveBeenCalledWith('rate_limit.fail_open', { identifier: 'buyer', error: 'store down' })

    vi.useFakeTimers()
    try {
      store().mockReturnValue(new Promise(() => {}))
      const hanging = checkTieredRateLimit('buyer', 'peek-hanging-tier', 'sdk', false, { count: false })
      await vi.advanceTimersByTimeAsync(5000)
      expect(await hanging).toMatchObject({ success: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
