import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockDb, mockRequireConsumer, mockStripeCheckoutSessions, mockStripeCustomers, mockStripeWebhooks } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([]),
    insert: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    for: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    // Consumer-audit #1 — webhook idempotency uses .onConflictDoNothing()
    onConflictDoNothing: vi.fn().mockReturnThis(),
    // G3-5 — checkout.session.completed now wraps each write-path in a
    // db.transaction and deletes the dedup marker on failure (retry-safety).
    // Pass-through tx mirrors the transfer.* webhook-payout-events harness.
    delete: vi.fn().mockReturnThis(),
    transaction: vi.fn(),
  }
  mockDb.transaction.mockImplementation(
    async (fn: (tx: typeof mockDb) => Promise<unknown>) => fn(mockDb),
  )

  const mockStripeCheckoutSessions = {
    create: vi.fn().mockResolvedValue({
      id: 'cs_test_123',
      url: 'https://checkout.stripe.com/test',
    }),
  }

  const mockStripeCustomers = {
    create: vi.fn().mockResolvedValue({
      id: 'cus_test_123',
    }),
  }

  const mockStripeWebhooks = {
    constructEvent: vi.fn(),
  }

  return {
    mockDb,
    mockRequireConsumer: vi.fn().mockResolvedValue({ id: 'con-123', email: 'consumer@example.com' }),
    mockStripeCheckoutSessions,
    mockStripeCustomers,
    mockStripeWebhooks,
  }
})

vi.mock('@/lib/db', () => ({
  db: mockDb,
  schema: {},
}))

vi.mock('@/lib/db/schema', () => ({
  developers: {
    id: 'id',
    email: 'email',
    tier: 'tier',
    stripeSubscriptionId: 'stripe_subscription_id',
    stripeCustomerId: 'stripe_customer_id',
    revenueSharePct: 'revenue_share_pct',
    updatedAt: 'updated_at',
  },
  purchases: {
    id: 'id',
    consumerId: 'consumer_id',
    toolId: 'tool_id',
    amountCents: 'amount_cents',
    stripeSessionId: 'stripe_session_id',
    stripePaymentIntentId: 'stripe_payment_intent_id',
    status: 'status',
    createdAt: 'created_at',
  },
  tools: {
    id: 'id',
    name: 'name',
    slug: 'slug',
    status: 'status',
  },
  consumers: {
    id: 'id',
    email: 'email',
    stripeCustomerId: 'stripe_customer_id',
  },
  consumerToolBalances: {
    id: 'id',
    consumerId: 'consumer_id',
    toolId: 'tool_id',
    balanceCents: 'balance_cents',
  },
  processedWebhookEvents: {
    eventId: 'event_id',
    source: 'source',
    eventType: 'event_type',
    processedAt: 'processed_at',
  },
}))

vi.mock('@/lib/middleware/auth', () => ({
  requireConsumer: mockRequireConsumer,
}))

vi.mock('stripe', () => {
  return {
    default: vi.fn().mockImplementation(() => ({
      checkout: { sessions: mockStripeCheckoutSessions },
      customers: mockStripeCustomers,
      webhooks: mockStripeWebhooks,
    })),
  }
})

vi.mock('@/lib/env', () => ({
  getStripeSecretKey: vi.fn().mockReturnValue('sk_test_fake'),
  getStripeWebhookSecret: vi.fn().mockReturnValue('whsec_fake'),
  getAppUrl: vi.fn().mockReturnValue('http://localhost:3005'),
}))

vi.mock('@/lib/rate-limit', () => ({
  getClientIp: (h: Headers) =>
    h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim() || 'unknown-ip',
  apiLimiter: {},
  sdkLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
}))

vi.mock('drizzle-orm', () => ({
  eq: vi.fn().mockImplementation((a: unknown, b: unknown) => ({ field: a, value: b })),
  and: vi.fn().mockImplementation((...args: unknown[]) => ({ and: args })),
  desc: vi.fn().mockImplementation((col: unknown) => ({ desc: col })),
  sql: Object.assign(
    vi.fn().mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => ({
      sql: strings,
      values,
    })),
    { raw: vi.fn() }
  ),
}))

import { POST as checkout } from '@/app/api/billing/checkout/route'
import { POST as webhook } from '@/app/api/billing/webhook/route'
import { GET as purchaseHistory } from '@/app/api/billing/purchases/route'

function makeRequest(url: string, method: string = 'GET', body?: unknown, headers?: Record<string, string>): NextRequest {
  const init: { method: string; headers: Record<string, string>; body?: string } = {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
  }
  if (body) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  return new NextRequest(`http://localhost:3005${url}`, init)
}

describe('Checkout (POST /api/billing/checkout)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDb.select.mockReturnThis()
    mockDb.from.mockReturnThis()
    mockDb.where.mockReturnThis()
    mockDb.insert.mockReturnThis()
    mockDb.values.mockReturnThis()
    mockDb.update.mockReturnThis()
    mockDb.set.mockReturnThis()
  })

  it('creates a checkout session for preset amount', async () => {
    mockDb.limit
      .mockResolvedValueOnce([{ id: 'tool-1', name: 'Test Tool', status: 'active' }])
      .mockResolvedValueOnce([{ stripeCustomerId: 'cus_existing' }])

    mockDb.returning.mockResolvedValueOnce([{ id: 'purchase-1' }])

    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 2000,
    })

    const response = await checkout(request)
    const data = await response.json()

    expect(response.status).toBe(201)
    expect(data.checkoutUrl).toBe('https://checkout.stripe.com/test')
  })

  it('creates Stripe customer if not exists', async () => {
    mockDb.limit
      .mockResolvedValueOnce([{ id: 'tool-1', name: 'Test Tool', status: 'active' }])
      .mockResolvedValueOnce([{ stripeCustomerId: null }])

    mockDb.returning.mockResolvedValueOnce([{ id: 'purchase-2' }])

    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 500,
    })

    const response = await checkout(request)
    expect(response.status).toBe(201)
    expect(mockStripeCustomers.create).toHaveBeenCalled()
  })

  it('returns 404 for non-existent tool', async () => {
    mockDb.limit.mockResolvedValueOnce([])

    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 2000,
    })

    const response = await checkout(request)
    expect(response.status).toBe(404)
  })

  it('returns 400 for inactive tool', async () => {
    mockDb.limit.mockResolvedValueOnce([{ id: 'tool-1', name: 'Draft Tool', status: 'draft' }])

    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 2000,
    })

    const response = await checkout(request)
    expect(response.status).toBe(400)
  })

  it.each([50, 100, 499])('returns 422 for %i cents, which is below the $5 minimum', async (amountCents) => {
    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents,
    })

    const response = await checkout(request)
    expect(response.status).toBe(422)
  })

  it('returns 422 for amount above maximum', async () => {
    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 200000,
    })

    const response = await checkout(request)
    expect(response.status).toBe(422)
  })

  it('returns 401 when not authenticated', async () => {
    mockRequireConsumer.mockRejectedValueOnce(new Error('Authentication required.'))

    const request = makeRequest('/api/billing/checkout', 'POST', {
      toolId: '550e8400-e29b-41d4-a716-446655440001',
      amountCents: 2000,
    })

    const response = await checkout(request)
    expect(response.status).toBe(401)
  })
})

describe('Webhook (POST /api/billing/webhook)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDb.select.mockReturnThis()
    mockDb.from.mockReturnThis()
    mockDb.where.mockReturnThis()
    mockDb.insert.mockReturnThis()
    mockDb.values.mockReturnThis()
    mockDb.update.mockReturnThis()
    mockDb.set.mockReturnThis()
    mockDb.onConflictDoNothing.mockReturnThis()
    // Consumer-audit #1 — by default the idempotency insert "succeeds"
    // (returns one row), meaning the event is new and processing should
    // proceed. Duplicate-event tests override this to return [].
    mockDb.returning.mockResolvedValue([{ eventId: 'evt_test_default' }])
  })

  it('handles checkout.session.completed event', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_123',
          payment_status: 'paid',
          payment_intent: 'pi_test_123',
          metadata: {
            purchaseId: 'purchase-1',
            consumerId: 'con-123',
            toolId: 'tool-1',
            amountCents: '2000',
          },
        },
      },
    })

    mockDb.limit.mockResolvedValueOnce([{ id: 'bal-1' }])

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_test_123',
      },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
  })

  it('creates new balance record when none exists', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_456',
          payment_status: 'paid',
          payment_intent: 'pi_test_456',
          metadata: {
            purchaseId: 'purchase-2',
            consumerId: 'con-456',
            toolId: 'tool-2',
            amountCents: '5000',
          },
        },
      },
    })

    mockDb.limit.mockResolvedValueOnce([])

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_test_456',
      },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
  })

  it('returns 400 for missing stripe signature', async () => {
    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'test' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(400)
  })

  it('returns 400 for invalid signature', async () => {
    mockStripeWebhooks.constructEvent.mockImplementationOnce(() => {
      throw new Error('Invalid signature')
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'invalid_sig',
      },
      body: JSON.stringify({ type: 'test' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(400)
  })

  // Consumer-audit #1 — idempotency. A retried event (same eventId)
  // must be a no-op. The route uses ON CONFLICT DO NOTHING + RETURNING;
  // an empty returning array means the event was already processed.
  it('returns 200 and skips processing when the event has already been processed (duplicate eventId)', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      id: 'evt_duplicate',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_dup',
          payment_status: 'paid',
          payment_intent: 'pi_dup',
          metadata: {
            purchaseId: 'purchase-dup',
            consumerId: 'con-dup',
            toolId: 'tool-dup',
            amountCents: '2000',
          },
        },
      },
    })
    // Override default: idempotency insert hits the unique constraint
    // (returning []) — the event was already processed on a prior delivery.
    mockDb.returning.mockResolvedValueOnce([])

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'sig_dup' },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.duplicate).toBe(true)
    // Crucial: the balance upsert branch (SELECT for existing balance) must NOT
    // be executed on a duplicate event. If the test sees mockDb.limit called,
    // the dedup gate leaked.
    expect(mockDb.limit).not.toHaveBeenCalled()
  })

  it('returns 503 when the idempotency ledger is unreachable (Stripe must retry)', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      id: 'evt_ledger_down',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_ld', mode: 'subscription', metadata: {} } },
    })
    mockDb.returning.mockRejectedValueOnce(new Error('ECONNREFUSED: postgres down'))

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'sig_ld' },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(503)
    expect(data.code).toBe('IDEMPOTENCY_UNAVAILABLE')
  })

  // Consumer-audit #3 — missing session metadata must not credit the
  // consumer but should return 200 to prevent Stripe retry storms on a
  // malformed session (would retry for 3 days and keep failing).
  it('returns 200 and logs when session metadata is malformed (no credit issued)', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      id: 'evt_no_meta',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_no_meta',
          payment_status: 'paid',
          payment_intent: 'pi_no_meta',
          metadata: {
            // purchaseId missing
            consumerId: 'con-x',
            toolId: 'tool-x',
            amountCents: '2000',
          },
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'sig_no_meta' },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    // No balance lookup happened (no crediting)
    expect(mockDb.limit).not.toHaveBeenCalled()
  })

  it('handles payment_intent.payment_failed event', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_test_failed',
        },
      },
    })

    mockDb.limit.mockResolvedValueOnce([{ id: 'purchase-failed' }])

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_test_failed',
      },
      body: JSON.stringify({ type: 'payment_intent.payment_failed' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
  })

  it('handles unrecognized event types gracefully', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'some.unknown.event',
      data: { object: {} },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_test_unknown',
      },
      body: JSON.stringify({ type: 'some.unknown.event' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
  })

  it('handles checkout.session.completed for developer subscription (builder)', async () => {
    mockDb.where.mockReturnValueOnce(mockDb).mockReturnValueOnce([{ isLeaving: false }]) // the account
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_sub_123',
          mode: 'subscription',
          subscription: 'sub_test_123',
          customer: 'cus_test_123',
          metadata: {
            developerId: 'dev-123',
            plan: 'builder',
          },
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_sub_test',
      },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.received).toBe(true)
    // Verify developer update was called (no revenueSharePct — progressive take rate)
    expect(mockDb.update).toHaveBeenCalled()
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: 'builder',
        stripeSubscriptionId: 'sub_test_123',
      })
    )
  })

  it('normalizes legacy starter plan to builder on subscription', async () => {
    mockDb.where.mockReturnValueOnce(mockDb).mockReturnValueOnce([{ isLeaving: false }]) // the account
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_sub_legacy',
          mode: 'subscription',
          subscription: 'sub_legacy_123',
          customer: 'cus_legacy_123',
          metadata: {
            developerId: 'dev-456',
            plan: 'starter',
          },
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_legacy_test',
      },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: 'builder',
        stripeSubscriptionId: 'sub_legacy_123',
      })
    )
  })

  it('rejects invalid plan tier in subscription checkout', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_sub_bad',
          mode: 'subscription',
          subscription: 'sub_bad_123',
          metadata: {
            developerId: 'dev-789',
            plan: 'invalid_tier',
          },
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_bad_test',
      },
      body: JSON.stringify({ type: 'checkout.session.completed' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    // update should NOT be called for invalid tier
    expect(mockDb.update).not.toHaveBeenCalled()
  })

  it('handles customer.subscription.updated event', async () => {
    mockDb.where.mockReturnValueOnce(mockDb).mockReturnValueOnce([{ isLeaving: false }]) // the account
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_updated_123',
          status: 'active',
          metadata: {
            developerId: 'dev-123',
            plan: 'scale',
          },
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_updated_test',
      },
      body: JSON.stringify({ type: 'customer.subscription.updated' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: 'scale',
      })
    )
  })

  it('handles customer.subscription.deleted event — reverts to free tier', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_cancelled_123',
          metadata: {
            developerId: 'dev-123',
          },
        },
      },
    })

    // Mock the developer lookup — must return a matching stripeSubscriptionId
    mockDb.limit.mockResolvedValueOnce([{
      stripeSubscriptionId: 'sub_cancelled_123',
    }])

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_cancelled_test',
      },
      body: JSON.stringify({ type: 'customer.subscription.deleted' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    expect(mockDb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: 'standard',
        stripeSubscriptionId: null,
      })
    )
  })

  it('handles subscription.deleted without developerId gracefully', async () => {
    mockStripeWebhooks.constructEvent.mockReturnValueOnce({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_no_dev_123',
          metadata: {},
        },
      },
    })

    const request = new NextRequest('http://localhost:3005/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 'sig_no_dev_test',
      },
      body: JSON.stringify({ type: 'customer.subscription.deleted' }),
    })

    const response = await webhook(request)
    expect(response.status).toBe(200)
    // Should not attempt DB update without developerId
    expect(mockDb.update).not.toHaveBeenCalled()
  })
})

describe('Purchase History (GET /api/billing/purchases)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDb.select.mockReturnThis()
    mockDb.from.mockReturnThis()
    mockDb.innerJoin.mockReturnThis()
    mockDb.where.mockReturnThis()
    mockDb.orderBy.mockReturnThis()
  })

  it('returns purchase history', async () => {
    mockDb.limit.mockResolvedValueOnce([
      {
        id: 'purchase-1',
        toolId: 'tool-1',
        toolName: 'Test Tool',
        toolSlug: 'test-tool',
        amountCents: 2000,
        stripeSessionId: 'cs_test',
        status: 'completed',
        createdAt: new Date(),
      },
    ])

    const request = makeRequest('/api/billing/purchases')
    const response = await purchaseHistory(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.purchases).toHaveLength(1)
    expect(data.purchases[0].amountCents).toBe(2000)
  })

  it('returns empty list when no purchases', async () => {
    mockDb.limit.mockResolvedValueOnce([])

    const request = makeRequest('/api/billing/purchases')
    const response = await purchaseHistory(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.purchases).toHaveLength(0)
  })
})
