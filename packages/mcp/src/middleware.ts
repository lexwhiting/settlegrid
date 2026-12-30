/**
 * @settlegrid/mcp - Core middleware
 *
 * Key extraction, validation, credit check, and metering for MCP tool calls.
 * This module implements the full billing pipeline: validate key -> check credits -> execute -> meter.
 *
 * @packageDocumentation
 */

import { randomUUID } from 'crypto'
import { LRUCache } from './cache'
import { resolveOperationCost } from './config'
import {
  BudgetExceededError,
  InsufficientCreditsError,
  InvalidKeyError,
  NetworkError,
  RateLimitedError,
  SettleGridError,
  SettleGridUnavailableError,
  TimeoutError,
  ToolDisabledError,
  ToolNotFoundError,
} from './errors'
import type {
  GeneralizedPricingConfig,
  InvocationContext,
  MeterResponse,
  PricingConfig,
  ValidateKeyResponse,
} from './types'
import type { NormalizedConfig } from './config'
import { TokenBucketRateLimiter } from './rate-limiter'
import { CircuitBreaker } from './circuit-breaker'
import { emitFirstBilledCall } from './telemetry'

/**
 * Extract an API key from various sources in priority order:
 * 1. MCP metadata (`settlegrid-api-key` or `x-api-key`)
 * 2. `Authorization: Bearer <key>` header
 * 3. `x-api-key` / `X-Api-Key` header
 *
 * @param headers - HTTP request headers (optional)
 * @param metadata - MCP call metadata (optional, takes priority over headers)
 * @returns The extracted API key string, or `null` if no key was found
 *
 * @example
 * ```typescript
 * // From MCP metadata (preferred for MCP servers)
 * const key1 = extractApiKey(undefined, { 'settlegrid-api-key': 'sg_live_abc' })
 *
 * // From HTTP headers (for REST APIs)
 * const key2 = extractApiKey({ 'x-api-key': 'sg_live_abc' })
 *
 * // From Bearer token
 * const key3 = extractApiKey({ authorization: 'Bearer sg_live_abc' })
 * ```
 */
export function extractApiKey(
  headers?: Record<string, string | string[] | undefined>,
  metadata?: Record<string, unknown>
): string | null {
  // 1. Check MCP metadata (preferred for MCP servers)
  if (metadata?.['settlegrid-api-key']) {
    return String(metadata['settlegrid-api-key'])
  }
  if (metadata?.['x-api-key']) {
    return String(metadata['x-api-key'])
  }

  if (!headers) return null

  // 2. Check Authorization header (Bearer token)
  const authHeader = headers['authorization'] ?? headers['Authorization']
  if (authHeader) {
    const value = Array.isArray(authHeader) ? authHeader[0] : authHeader
    if (value?.startsWith('Bearer ')) {
      return value.slice(7)
    }
  }

  // 3. Check x-api-key header
  const apiKeyHeader = headers['x-api-key'] ?? headers['X-Api-Key']
  if (apiKeyHeader) {
    return Array.isArray(apiKeyHeader) ? apiKeyHeader[0] ?? null : apiKeyHeader
  }

  return null
}

/**
 * HTTP client for SettleGrid API calls.
 *
 * Maps every HTTP status the SettleGrid API returns to a typed
 * SettleGridError subclass so callers can catch precisely:
 *
 *   200          → returns parsed JSON body (or `null` for empty body)
 *   401          → InvalidKeyError
 *   402          → InsufficientCreditsError (requiredCents/availableCents
 *                  pulled from response body when present)
 *   403          → ToolDisabledError (slug from config.toolSlug)
 *   404          → ToolNotFoundError (slug from config.toolSlug)
 *   429          → RateLimitedError (retryAfterMs parsed from
 *                  Retry-After header, defaulting to 60_000)
 *   other 4xx/5xx → SettleGridUnavailableError with the original
 *                  status code in the message
 *   AbortError   → TimeoutError (config.timeoutMs)
 *   network err  → NetworkError
 *   200 + bad JSON → SettleGridUnavailableError (success path parse fail)
 *
 * Not exported directly. Reachable from outside the module ONLY via the
 * `__internal__` namespace below — that mark makes the
 * "exposed for tests, not public API" intent explicit at every call site.
 */

/** Resilience context constructed by createMiddleware, passed to apiCall */
interface ResilienceContext {
  rateLimiter: TokenBucketRateLimiter
  circuitBreaker: CircuitBreaker
  maxRetries: number
  /**
   * The request charges money for a call that the tool has answered already. Holding it back
   * would only leave the call unpaid, so neither the limiter nor the breaker applies,
   * and whatever can pass is retried: the idempotency key makes that safe.
   */
  isCharge?: boolean
}

/** The longest that one charge waits between its tries, in total. Its caller waits for the tool's result meanwhile. */
const MAX_CHARGE_WAIT_MS = 10_000

async function apiCall<T>(
  config: NormalizedConfig,
  path: string,
  body: Record<string, unknown>,
  resilience?: ResilienceContext,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  // Pre-flight: rate limiter
  if (resilience && !resilience.isCharge && !resilience.rateLimiter.tryConsume()) {
    throw new RateLimitedError(resilience.rateLimiter.msPerToken)
  }

  // Pre-flight: circuit breaker
  if (resilience && !resilience.isCharge && !resilience.circuitBreaker.canExecute()) {
    throw new SettleGridUnavailableError(
      'Circuit breaker is open — too many consecutive API failures. Retry after cooldown period.',
    )
  }

  // maxRetries is validated by Zod (min 0) on the normalizeConfig path,
  // but manually constructed configs could pass a negative value.
  // Math.max ensures at least one attempt so the "unreachable" throw
  // at the end of the loop stays unreachable.
  const maxAttempts = resilience ? Math.max(1, resilience.maxRetries + 1) : 1

  const isCharge = resilience?.isCharge ?? false
  let hasTimedOut = false
  let waitLeftMs = isCharge ? MAX_CHARGE_WAIT_MS : Infinity

  // A charge counts once for the breaker, by its last try. Its tries would open the breaker for all buyers
  // if each counted, and one that is answered between two failures would hide that the charge failed.
  let chargeOutcome: 'recordSuccess' | 'recordFailure' | undefined
  const record = (outcome: 'recordSuccess' | 'recordFailure') => {
    if (isCharge) chargeOutcome = outcome
    else resilience?.circuitBreaker[outcome]()
  }
  /** Waits for the next try. Gives false if there is none, or if it would come too late. */
  const waitForRetry = async (attempt: number, ms: number) => {
    if (attempt >= maxAttempts - 1 || ms > waitLeftMs) return false
    waitLeftMs -= ms
    chargeOutcome = undefined
    await sleep(ms)
    return true
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const backoffMs = 1000 * Math.pow(2, attempt) // 1s, 2s, 4s
    const url = `${config.apiUrl}/api/sdk${path}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs)

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      if (!response.ok) {
        // 5xx: record failure and backoff. After the last try, fall through to error mapping.
        // Any other answer shows that the API is up. Without that, a probe that is
        // answered with a 4xx would leave the breaker half-open for good.
        if (response.status >= 500) {
          record('recordFailure')
          if (await waitForRetry(attempt, backoffMs)) continue
        } else {
          record('recordSuccess')
        }

        // Parse error body if possible — swallow parse failures so a
        // non-JSON 4xx body still produces a useful typed error.
        //
        // The raw parsed value from `response.json()` could be ANY JSON type
        // (object, array, null, number, string). The cast `as { error? }`
        // is a TypeScript fiction — at runtime we MUST normalize to a plain
        // object before destructuring, otherwise `null.error` would throw
        // a TypeError which would then be wrapped in NetworkError, masking
        // the real status code from the consumer.
        const rawData = await response.json().catch(() => ({}))
        const data: {
          error?: string
          code?: string
          requiredCents?: number
          availableCents?: number
          topUpUrl?: string
          retryAfterSeconds?: number
        } =
          rawData !== null &&
          typeof rawData === 'object' &&
          !Array.isArray(rawData)
            ? (rawData as Record<string, unknown>)
            : {}

        // Status-code primary routing, with body.code as secondary
        // discriminator for 403/404 (a 403 without `code: 'TOOL_DISABLED'`
        // could be a CSRF rejection, IP block, or unrelated forbidden —
        // we only claim it's a tool-disabled error when the server
        // explicitly tells us so).
        switch (response.status) {
          case 401:
            throw new InvalidKeyError(data.error)
          case 402: {
            // Server-provided topUpUrl might be any JSON type — typecheck
            // before passing so non-string values don't reach the error's
            // template literal (which would coerce to 'null', '[object Object]',
            // etc. and end up in the consumer-facing error message).
            const topUpUrl =
              typeof data.topUpUrl === 'string' ? data.topUpUrl : undefined
            throw new InsufficientCreditsError(
              data.requiredCents ?? 0,
              data.availableCents ?? 0,
              topUpUrl,
            )
          }
          case 403:
            if (data.code === 'TOOL_DISABLED') {
              throw new ToolDisabledError(config.toolSlug)
            }
            // Unknown 403 reason — surface as generic unavailable rather
            // than mis-label as ToolDisabledError.
            throw new SettleGridUnavailableError(
              data.error ?? `API returned 403`,
            )
          case 404:
            if (data.code === 'TOOL_NOT_FOUND') {
              throw new ToolNotFoundError(config.toolSlug)
            }
            throw new SettleGridUnavailableError(
              data.error ?? `API returned 404`,
            )
          case 429: {
            // Retry delay resolution precedence:
            //   1. Retry-After header (RFC 7231 delta-seconds)
            //   2. body.retryAfterSeconds (SDK convention)
            //   3. 60-second default
            const header = response.headers.get('retry-after')
            let retryAfterSeconds = 60
            if (header !== null) {
              const parsed = Number.parseInt(header, 10)
              if (Number.isFinite(parsed) && parsed >= 0) {
                retryAfterSeconds = parsed
              }
            } else if (
              typeof data.retryAfterSeconds === 'number' &&
              Number.isFinite(data.retryAfterSeconds) &&
              data.retryAfterSeconds >= 0
            ) {
              retryAfterSeconds = data.retryAfterSeconds
            }
            // Matches the P1.SDK3 spec wording:
            //   "pass to RateLimitedError(retryAfterSeconds)"
            const isStated = header !== null || data.retryAfterSeconds !== undefined
            const waitMs = Math.max(backoffMs, isStated ? retryAfterSeconds * 1000 : 0)
            if (isCharge && data.code !== 'FRAUD_DETECTED' && (await waitForRetry(attempt, waitMs))) continue
            throw RateLimitedError.fromSeconds(retryAfterSeconds)
          }
          default:
            throw new SettleGridUnavailableError(
              data.error ?? `API returned ${response.status}`,
            )
        }
      }

      // Success: record in circuit breaker
      record('recordSuccess')

      // Successful response: handle empty body and JSON parse failures
      // explicitly. `response.json()` throws SyntaxError on an empty body,
      // which would otherwise fall through to the NetworkError catch-all.
      const text = await response.text()
      if (text.length === 0) {
        return null as T
      }
      try {
        return JSON.parse(text) as T
      } catch (parseErr) {
        // Bind the parse error so its message survives — debugging is much
        // harder when "Unexpected token x in JSON at position 5" is thrown
        // away in favor of a generic "body was not valid JSON".
        const detail = parseErr instanceof Error ? `: ${parseErr.message}` : ''
        throw new SettleGridUnavailableError(
          `API returned ${response.status} but response body was not valid JSON${detail}`,
        )
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        record('recordFailure')
        // Once only: each further try could keep the caller waiting for the full timeout again.
        if (isCharge && !hasTimedOut) {
          hasTimedOut = true
          if (await waitForRetry(attempt, backoffMs)) continue
        }
        throw new TimeoutError(config.timeoutMs)
      }
      // Re-throw any of our typed errors as-is (don't wrap them in
      // NetworkError just because they bubble through this catch).
      if (error instanceof SettleGridError) {
        throw error
      }
      record('recordFailure')
      if (isCharge && (await waitForRetry(attempt, backoffMs))) continue
      throw new NetworkError(
        error instanceof Error ? error.message : 'Unknown network error',
      )
    } finally {
      clearTimeout(timeout)
      if (chargeOutcome) resilience?.circuitBreaker[chargeOutcome]()
    }
  }

  // Unreachable when maxAttempts >= 1, but TypeScript needs a return path
  throw new SettleGridUnavailableError('All retry attempts exhausted')
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Internal exports — exposed for unit testing only, NOT part of the
 * public SDK surface.
 *
 * Test files import these via:
 *
 *   import { __internal__ } from '../middleware'
 *   const { apiCall } = __internal__
 *
 * The `@internal` JSDoc tag is preserved on the namespace so tsup's DTS
 * pipeline strips it from the published .d.ts, keeping the consumer-
 * facing API surface unchanged.
 *
 * @internal
 */
export const __internal__ = { apiCall }

/** Create the middleware pipeline */
export function createMiddleware(
  config: NormalizedConfig,
  pricing: PricingConfig | GeneralizedPricingConfig,
) {
  const cache = new LRUCache(1000, config.cacheTtlMs)

  // Resilience features (activated when normalizeConfig has set the fields)
  const resilience: ResilienceContext | undefined = config.maxRetries !== undefined ? {
    rateLimiter: new TokenBucketRateLimiter(config.rateLimit ?? 100),
    circuitBreaker: new CircuitBreaker(
      config.circuitBreakerThreshold ?? 10,
      config.circuitBreakerResetMs ?? 60_000,
    ),
    maxRetries: config.maxRetries,
  } : undefined

  /** Validate an API key against the SettleGrid API (with caching) */
  async function validateKey(apiKey: string): Promise<ValidateKeyResponse> {
    // Check cache first
    const cached = cache.get(apiKey)
    if (cached) {
      return {
        valid: cached.valid,
        consumerId: cached.consumerId,
        toolId: cached.toolId,
        keyId: cached.keyId,
        balanceCents: cached.balanceCents,
      }
    }

    // Call SettleGrid API
    const result = await apiCall<ValidateKeyResponse>(config, '/validate-key', {
      apiKey,
      toolSlug: config.toolSlug,
    }, resilience)

    // Cache successful validations
    if (result.valid) {
      cache.set(apiKey, {
        valid: true,
        consumerId: result.consumerId,
        toolId: result.toolId,
        keyId: result.keyId,
        balanceCents: result.balanceCents,
      })
    } else {
      // Negative cache: store invalid results with shorter TTL so repeated
      // invalid keys don't thrash the API on every call.
      // Defensive fallbacks: the API might return { valid: false } without
      // the other fields — runtime types don't match TS declarations.
      cache.set(apiKey, {
        valid: false,
        consumerId: result.consumerId ?? '',
        toolId: result.toolId ?? '',
        keyId: result.keyId ?? '',
        balanceCents: result.balanceCents ?? 0,
      }, config.negativeCacheTtlMs ?? 30_000)
    }

    return result
  }

  /**
   * Check if consumer has sufficient credits for the method.
   *
   * Delegates cost resolution to `resolveOperationCost`, which supports
   * all six pricing models (per-invocation, per-token, per-byte,
   * per-second, tiered, outcome). The `units` argument is forwarded
   * to the resolver and is required for anything other than
   * per-invocation; omitting it in a unit-based model defaults the
   * multiplier to 1 (equivalent to a one-unit call).
   *
   * `priceCents` (WrapOptions.costCents) takes the place of the method's
   * price in the pricing config. The resolver reads that price before the
   * default, the tiers and the outcome prices, so it replaces them all, and
   * in unit-based models it is multiplied by `units`.
   */
  function checkCredits(
    balanceCents: number,
    method: string,
    units?: number,
    priceCents?: number,
  ): { sufficient: boolean; costCents: number } {
    const priced =
      priceCents === undefined
        ? pricing
        : { ...pricing, methods: { ...pricing.methods, [method]: { costCents: priceCents } } }
    const costCents = resolveOperationCost(priced, method, units)
    return {
      sufficient: balanceCents >= costCents,
      costCents,
    }
  }

  /** Meter an invocation (deduct credits, record usage) */
  async function meter(context: InvocationContext, apiKey: string): Promise<MeterResponse> {
    const latencyMs = Date.now() - context.startTime

    // F2: send the API key as X-Api-Key so the server authenticates the metering
    // call and binds it to consumerId/toolId/keyId before any credit/record effect.
    const result = await apiCall<MeterResponse>(config, '/meter', {
      toolSlug: config.toolSlug,
      consumerId: context.consumerId,
      toolId: context.toolId,
      keyId: context.keyId,
      method: context.method,
      costCents: context.costCents,
      latencyMs,
      // One value for this call, repeated on every retry, so it is charged once.
      idempotencyKey: randomUUID(),
    }, resilience && { ...resilience, isCharge: context.costCents > 0 }, { 'X-Api-Key': apiKey }).catch((error: unknown) => {
      if (context.costCents > 0) cache.invalidate(apiKey)
      throw error
    })
    // Calls that can't be charged have to be refused before the tool runs. So after a
    // failed charge, and at the plan's limit, the next call checks the key again.
    if (result?.rateLimited) cache.invalidate(apiKey)

    // P4.1 — fire `first_billed_call` once per (toolSlug, consumerId)
    // per process. Fire-and-forget; the helper handles dedupe and
    // opt-out, and never throws. Optional-chain on `result?.success`
    // (hostile-review H5) so an empty-body 200 from /meter
    // (apiCall returns null on empty body) doesn't TypeError on
    // dereference and break the meter() return path.
    if (result?.success) {
      void emitFirstBilledCall({
        toolSlug: config.toolSlug,
        consumerId: context.consumerId,
        apiUrl: config.apiUrl,
        method: context.method,
        amountCents: context.costCents,
      })
    }

    // Invalidate cache to reflect new balance
    // We don't have the raw key here, but the balance will be stale
    // The cache TTL handles eventual consistency
    return result
  }

  /** Full middleware pipeline: validate → check credits → execute → meter */
  async function execute<T>(
    apiKey: string,
    method: string,
    handler: () => Promise<T> | T,
    units?: number,
    metadata?: Record<string, unknown>,
    priceCents?: number,
  ): Promise<T> {
    const startTime = Date.now()

    // 0a. Validate units (public API input — reject nonsense before it
    // propagates into cost calculation). A NaN, Infinity, or negative
    // units value would produce garbage costs downstream: negative
    // costs would silently credit consumers, NaN costs would throw
    // InsufficientCreditsError with NaN in the payload, and Infinity
    // would always reject regardless of balance.
    if (units !== undefined) {
      if (typeof units !== 'number' || !Number.isFinite(units) || units < 0) {
        throw new Error(
          `Invalid units: ${String(units)}. ` +
            'WrapOptions.units must be a finite non-negative number ' +
            '(e.g. tokens, bytes, or seconds). ' +
            'Omit the field to use the pricing model default.',
        )
      }
    }

    // 0b. Read the budget cap from MCP metadata (spec literal P1.SDK4:
    // "check whether `context.metadata['settlegrid-max-cost-cents']` is
    // set"). Validate: must be a finite non-negative integer — fractional
    // cents don't make sense, negative cap would never trigger,
    // NaN/Infinity would produce confusing behavior. The thrown Error
    // carries a `code: 'INVALID_BUDGET_HEADER'` marker so REST
    // middleware can detect it robustly (instead of matching on the
    // error message prefix, which would break on localization /
    // refactors and false-positive on consumer handler errors that
    // happen to start with the same string).
    const rawMaxCost = metadata?.['settlegrid-max-cost-cents']
    let maxCostCents: number | undefined = undefined
    if (rawMaxCost !== undefined) {
      if (
        typeof rawMaxCost !== 'number' ||
        !Number.isInteger(rawMaxCost) ||
        rawMaxCost < 0
      ) {
        const err = new Error(
          `Invalid settlegrid-max-cost-cents: ${String(rawMaxCost)}. ` +
            'Must be a finite non-negative integer representing cents. ' +
            'Omit the header to disable the budget cap.',
        )
        ;(err as Error & { code?: string }).code = 'INVALID_BUDGET_HEADER'
        throw err
      }
      maxCostCents = rawMaxCost
    }

    // 1. Validate key
    const validation = await validateKey(apiKey)
    if (!validation.valid) {
      throw new InvalidKeyError()
    }

    // 2. Check credits (threads units through to resolveOperationCost)
    const { sufficient, costCents } = checkCredits(
      validation.balanceCents,
      method,
      units,
      priceCents,
    )
    if (!sufficient) {
      throw new InsufficientCreditsError(costCents, validation.balanceCents)
    }

    // 2b. Enforce consumer budget cap BEFORE running the handler so the
    // consumer is never charged for an invocation they refused to pay
    // for. The resolved costCents from checkCredits is the full amount
    // the server would charge (per-invocation default + per-token/byte
    // multiplier, etc.).
    if (maxCostCents !== undefined && costCents > maxCostCents) {
      throw new BudgetExceededError(maxCostCents, costCents)
    }

    // 3. Execute the handler
    const result = await handler()

    // 4. Charge for the call before returning. A serverless host can stop the
    // process once the reply is sent, which would drop a charge still in flight.
    const context: InvocationContext = {
      consumerId: validation.consumerId,
      toolId: validation.toolId,
      keyId: validation.keyId,
      method,
      costCents,
      startTime,
    }

    try {
      await meter(context, apiKey)
    } catch (error) {
      if (config.debug) throw error
      // The handler has already run, so the caller still gets its result. Tell
      // the developer on stderr (stdout carries the protocol in MCP stdio servers).
      // Only the SDK's own error code is logged: error text can hold server or header content.
      const code = error instanceof SettleGridError ? error.code : 'UNKNOWN'
      console.error(
        `[settlegrid] ${JSON.stringify(config.toolSlug)} ran ${JSON.stringify(method)}, but the charge was not confirmed (${code}).`,
      )
    }

    return result
  }

  return {
    validateKey,
    checkCredits,
    meter,
    execute,
    clearCache: () => cache.clear(),
    getCacheSize: () => cache.size,
  }
}
