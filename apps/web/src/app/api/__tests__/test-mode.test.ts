import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockDb, mockCheckRateLimit, mockCheckTieredRateLimit, mockHashApiKey, mockCheckBudget, mockDeductCreditsRedis, mockRecordInvocationAsync, mockIncrementPeriodSpend, mockDetectFraud } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn(),
    from: vi.fn(),
    where: vi.fn(),
    limit: vi.fn(),
    insert: vi.fn(),
    values: vi.fn(),
    returning: vi.fn(),
    update: vi.fn(),
    set: vi.fn(),
    innerJoin: vi.fn(),
    transaction: vi.fn(),
    onConflictDoNothing: vi.fn(),
    execute: vi.fn(),
    for: vi.fn(),
    then: vi.fn(),
    catch: vi.fn(),
  }

  for (const key of Object.keys(mockDb)) {
    if (key === 'then') {
      (mockDb as Record<string, ReturnType<typeof vi.fn>>)[key].mockImplementation((resolve?: (v: unknown) => unknown) => {
        return Promise.resolve(undefined).then(resolve)
      })
    } else if (key === 'catch') {
      (mockDb as Record<string, ReturnType<typeof vi.fn>>)[key].mockReturnValue(mockDb)
    } else {
      (mockDb as Record<string, ReturnType<typeof vi.fn>>)[key].mockReturnValue(mockDb)
    }
  }

  return {
    mockDb,
    mockCheckRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 1000, remaining: 999, reset: 0 }),
    mockCheckTieredRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 2000, remaining: 1999, reset: 0 }),
    mockHashApiKey: vi.fn().mockReturnValue('hashed-key'),
    mockCheckBudget: vi.fn().mockResolvedValue({ allowed: true }),
    mockDeductCreditsRedis: vi.fn().mockResolvedValue(null),
    mockRecordInvocationAsync: vi.fn(),
    mockIncrementPeriodSpend: vi.fn(),
    mockDetectFraud: vi.fn().mockResolvedValue({ flagged: false, reasons: [], signals: [], riskScore: 0 }),
  }
})

vi.mock('@/lib/db', () => ({
  db: mockDb,
}))

vi.mock('@/lib/db/schema', () => ({
  processedWebhookEvents: { eventId: 'event_id', processedAt: 'processed_at' },
  consumers: { id: 'id', globalBalanceCents: 'global_balance_cents' },
  apiKeys: {
    id: 'id',
    consumerId: 'consumer_id',
    toolId: 'tool_id',
    keyHash: 'key_hash',
    keyPrefix: 'key_prefix',
    status: 'status',
    isTestKey: 'is_test_key',
    ipAllowlist: 'ip_allowlist',
    lastUsedAt: 'last_used_at',
    createdAt: 'created_at',
  },
  tools: {
    id: 'id',
    slug: 'slug',
    status: 'status',
    developerId: 'developer_id',
    totalInvocations: 'total_invocations',
    totalRevenueCents: 'total_revenue_cents',
    updatedAt: 'updated_at',
  },
  consumerToolBalances: {
    id: 'id',
    consumerId: 'consumer_id',
    toolId: 'tool_id',
    balanceCents: 'balance_cents',
    currentPeriodSpendCents: 'current_period_spend_cents',
  },
  developers: {
    id: 'id',
    revenueSharePct: 'revenue_share_pct',
    balanceCents: 'balance_cents',
    tier: 'tier',
    updatedAt: 'updated_at',
  },
  invocations: {
    id: 'id',
    toolId: 'tool_id',
    consumerId: 'consumer_id',
    apiKeyId: 'api_key_id',
    method: 'method',
    costCents: 'cost_cents',
    latencyMs: 'latency_ms',
    status: 'status',
    isTest: 'is_test',
    referralCode: 'referral_code',
    isFlagged: 'is_flagged',
  },
}))

vi.mock('@/lib/crypto', () => ({
  hashApiKey: mockHashApiKey,
  apiKeyHashCandidates: vi.fn().mockReturnValue(['sha-stub', 'hmac-stub']),
}))

vi.mock('@/lib/rate-limit', () => ({
  getClientIp: (h: Headers) =>
    h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim() || 'unknown-ip',
  sdkLimiter: {},
  checkRateLimit: mockCheckRateLimit,
  checkTieredRateLimit: mockCheckTieredRateLimit,
}))

vi.mock('@/lib/ip-validation', () => ({
  isIpInAllowlist: vi.fn().mockReturnValue(true),
}))

vi.mock('@/lib/metering', () => ({
  checkBudget: mockCheckBudget,
  deductCreditsRedis: mockDeductCreditsRedis,
  recordInvocationAsync: mockRecordInvocationAsync,
  incrementPeriodSpend: mockIncrementPeriodSpend,
  creditReferralCommission: vi.fn(),
  invalidateBalanceCache: vi.fn(),
  syncBudgetToRedis: vi.fn(),
}))

vi.mock('@/lib/fraud', () => ({
  detectFraud: mockDetectFraud,
  isIpBlocked: vi.fn().mockResolvedValue(false),
  trackFailedAuth: vi.fn().mockResolvedValue(undefined),
  areKeyChecksRefused: vi.fn().mockResolvedValue(false), areKeyChecksRefusedInRedis: vi.fn().mockResolvedValue(false), refuseKeyChecks: vi.fn().mockResolvedValue(undefined), claimDailyWarning: vi.fn().mockResolvedValue(false), REFUSED_SECONDS: 60,
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

// The rows here are made up. That a check is stored, or refused, is tested on a database in sdk-fraud.integration.test.ts.
vi.mock('@/lib/key-checks', async (original) => ({ ...(await original<typeof import('@/lib/key-checks')>()), storeKeyCheck: vi.fn(async () => true) }))
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<typeof import('drizzle-orm')>()),
  eq: vi.fn().mockImplementation((a: unknown, b: unknown) => ({ field: a, value: b })),
  inArray: vi.fn().mockImplementation((col: unknown, vals: unknown[]) => ({ inArray: [col, vals] })),
  and: vi.fn().mockImplementation((...args: unknown[]) => ({ and: args })),
  sql: vi.fn().mockImplementation((strings: unknown, ...values: unknown[]) => ({ sql: strings, values })),
}))

function makeRequest(url: string, body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost:3005${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function resetMockDb() {
  for (const key of Object.keys(mockDb)) {
    vi.mocked((mockDb as Record<string, ReturnType<typeof vi.fn>>)[key]).mockClear()
    if (key === 'then') {
      vi.mocked(mockDb.then).mockImplementation((resolve?: (v: unknown) => unknown) => {
        return Promise.resolve(undefined).then(resolve)
      })
    } else if (key === 'transaction') {
      vi.mocked(mockDb.transaction).mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mockDb))
    } else if (key === 'catch') {
      vi.mocked(mockDb.catch).mockReturnValue(mockDb)
    } else {
      vi.mocked((mockDb as Record<string, ReturnType<typeof vi.fn>>)[key]).mockReturnValue(mockDb)
    }
  }
}

describe('Validate Key — Test Mode (POST /api/sdk/validate-key)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockDb()
    mockCheckRateLimit.mockResolvedValue({ success: true, limit: 1000, remaining: 999, reset: 0 })
    mockCheckTieredRateLimit.mockResolvedValue({ success: true, limit: 2000, remaining: 1999, reset: 0 })
  })

  it('returns isTestKey=true and virtual balance for test keys', async () => {
    const { POST } = await import('@/app/api/sdk/validate-key/route')

    // 1st limit: apiKeys+tools join
    mockDb.limit.mockResolvedValueOnce([{
      keyId: 'key-test-1',
      keyStatus: 'active',
      consumerId: 'con-123',
      toolId: 'tool-1',
      toolSlug: 'my-tool',
      toolStatus: 'active',
      ipAllowlist: null,
      isTestKey: true,
      developerId: 'dev-1',
    }])
    // 2nd limit: developer tier lookup
    .mockResolvedValueOnce([{ tier: 'starter' }])

    const response = await POST(makeRequest('/api/sdk/validate-key', {
      apiKey: 'sg_test_abc123',
      toolSlug: 'my-tool',
    }))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.valid).toBe(true)
    expect(data.isTestKey).toBe(true)
    expect(data.balanceCents).toBe(999999)
  })

  it('returns isTestKey=false and real balance for live keys', async () => {
    const { POST } = await import('@/app/api/sdk/validate-key/route')

    // 1st limit: apiKeys+tools join
    mockDb.limit
      .mockResolvedValueOnce([{
        keyId: 'key-live-1',
        keyStatus: 'active',
        consumerId: 'con-123',
        toolId: 'tool-1',
        toolSlug: 'my-tool',
        toolStatus: 'active',
        ipAllowlist: null,
        isTestKey: false,
        developerId: 'dev-1',
        generalBalanceCents: 0,
      }])
      // 2nd limit: developer tier lookup
      .mockResolvedValueOnce([{ tier: 'free' }])
      // 3rd limit: balance lookup
      .mockResolvedValueOnce([{ balanceCents: 5000 }])

    const response = await POST(makeRequest('/api/sdk/validate-key', {
      apiKey: 'sg_live_abc123',
      toolSlug: 'my-tool',
    }))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.valid).toBe(true)
    expect(data.isTestKey).toBe(false)
    expect(data.balanceCents).toBe(5000)
  })
})

describe('Meter — Test Mode (POST /api/sdk/meter)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockDb()
    mockCheckRateLimit.mockResolvedValue({ success: true, limit: 1000, remaining: 999, reset: 0 })
    mockCheckTieredRateLimit.mockResolvedValue({ success: true, limit: 2000, remaining: 1999, reset: 0 })
    mockDetectFraud.mockResolvedValue({ flagged: false, reasons: [], signals: [], riskScore: 0 })
  })

  it('skips billing for test keys and returns billed=false', async () => {
    const { POST } = await import('@/app/api/sdk/meter/route')

    // 1st limit: F2 auth row; 2nd limit: tool+dev lookup; 3rd limit: verify key is test key
    mockDb.limit
      .mockResolvedValueOnce([{ id: '550e8400-e29b-41d4-a716-446655440003', consumerId: '550e8400-e29b-41d4-a716-446655440001', toolId: '550e8400-e29b-41d4-a716-446655440002', status: 'active' }]) // F2 auth row
      .mockResolvedValueOnce([{ developerId: 'dev-1', revenueSharePct: 95, developerTier: 'starter' }])
      // verify key is test key
      .mockResolvedValueOnce([{ isTestKey: true }])
    // Insert invocation
    mockDb.returning.mockResolvedValueOnce([{ id: 'inv-test-1' }])

    const response = await POST(makeRequest('/api/sdk/meter', {
      toolSlug: 'my-tool',
      consumerId: '550e8400-e29b-41d4-a716-446655440001',
      toolId: '550e8400-e29b-41d4-a716-446655440002',
      keyId: '550e8400-e29b-41d4-a716-446655440003',
      method: 'test.method',
      costCents: 10,
      isTestKey: true,
    }, { 'x-api-key': 'sg_live_meter_test_key_000000000' }))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    expect(data.billed).toBe(false)
    expect(data.reason).toBe('TEST_MODE')
    expect(data.costCents).toBe(0)
    expect(data.remainingBalanceCents).toBe(999999)
  })

  it('falls through to normal billing if isTestKey flag is false in DB', async () => {
    const { POST } = await import('@/app/api/sdk/meter/route')

    // 1st limit: F2 auth row; 2nd limit: tool+dev lookup
    mockDb.limit
      .mockResolvedValueOnce([{ id: '550e8400-e29b-41d4-a716-446655440003', consumerId: '550e8400-e29b-41d4-a716-446655440001', toolId: '550e8400-e29b-41d4-a716-446655440002', status: 'active' }]) // F2 auth row
      .mockResolvedValueOnce([{ developerId: 'dev-1', revenueSharePct: 95, developerTier: 'starter' }])
      // key is NOT actually a test key in DB
      .mockResolvedValueOnce([{ isTestKey: false }])
      // apiKeys createdAt for fraud check
      .mockResolvedValueOnce([{ createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000), lastUsedAt: new Date() }])
      .mockResolvedValueOnce([{ checkedAt: Date.now(), isRefused: false }]) // its state: checked just now, no refusal since
    mockDb.for.mockResolvedValueOnce([{ balanceCents: 1000, limitCents: null, spentCents: 0, resetAt: null }])
    // Insert invocation
    mockDb.returning.mockResolvedValueOnce([{ id: 'inv-1' }])

    const response = await POST(makeRequest('/api/sdk/meter', {
      toolSlug: 'my-tool',
      consumerId: '550e8400-e29b-41d4-a716-446655440001',
      toolId: '550e8400-e29b-41d4-a716-446655440002',
      keyId: '550e8400-e29b-41d4-a716-446655440003',
      method: 'test.method',
      costCents: 10,
      isTestKey: true,
    }, { 'x-api-key': 'sg_live_meter_test_key_000000000' }))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.success).toBe(true)
    // Should not have test mode flags — normal billing
    expect(data.billed).toBeUndefined()
  })
})
