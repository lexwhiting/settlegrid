# @settlegrid/mcp

**The Settlement Layer for the AI Economy** — monetize any AI service with two lines of code: `settlegrid.init()` and `sg.wrap()`.

[![npm version](https://img.shields.io/npm/v/@settlegrid/mcp.svg)](https://www.npmjs.com/package/@settlegrid/mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)

SettleGrid enables developers to add per-call billing to MCP tools, REST APIs, AI agents, and model endpoints. Per-call metering, automated Stripe payouts, and multi-protocol settlement (MCP, x402, AP2, Visa TAP).

## Quick Start

```bash
npm install @settlegrid/mcp
```

```typescript
import { settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'my-tool',
  pricing: {
    defaultCostCents: 1,
    methods: {
      'search': { costCents: 5 },
      'analyze': { costCents: 10 },
    },
  },
})

// Wrap any MCP tool handler with billing
const billedHandler = sg.wrap(myHandler, { method: 'search' })
```

That's it. Every call to `billedHandler` validates the consumer's API key, checks their credit balance, executes your function, and meters the usage.

Before the first billed call: create an account at [settlegrid.ai](https://settlegrid.ai), register the tool with the same `toolSlug`, and connect Stripe to receive payouts. Callers send their SettleGrid API key in an `x-api-key` header, an `Authorization: Bearer` header, or `settlegrid-api-key` in the MCP request metadata.

To price one function where you wrap it, pass `costCents`. It is used instead of the prices in `pricing`, tiers included. In per-unit and tiered pricing it is the price of one unit. `0` makes the call free:

```typescript
const billedReport = sg.wrap(buildReport, { method: 'report', costCents: 25 })
```

Publish the same prices for the tool on SettleGrid. A buyer who pays from general credit (credit packs and grants) is refused when a call costs more than the tool's highest published price.

## How It Works

1. **Developer** registers a tool on [settlegrid.ai](https://settlegrid.ai) and sets per-method pricing
2. **Consumer** purchases credits via Stripe and receives an API key (`sg_live_...`)
3. **SDK** wraps your tool handler — validates key, checks balance, executes, meters
4. **SettleGrid** splits revenue automatically. Developers keep 95–100% of tool revenue (before Stripe processing fees)

## Features

- **Per-call metering** — each call is checked against the consumer's credit, and a request that the SDK retries is not charged twice
- **Per-method pricing** — different costs for different operations
- **Budget enforcement** — consumers set spending limits, get HTTP 402 when exceeded
- **Auto-refill** — automatic Stripe charges when balance drops below threshold
- **LRU cache** — key validation cached for 5 minutes (configurable)
- **Charged before the reply** — a wrapped call returns after its charge is confirmed, so a serverless host can't drop the charge. If the charge fails, the result is still returned and an error code is logged to stderr
- **6 pricing models** — per-invocation, per-token, per-byte, per-second, tiered, outcome-based

## REST API Middleware

For non-MCP services (Express, Next.js API routes):

```typescript
import { settlegridMiddleware } from '@settlegrid/mcp'

const withBilling = settlegridMiddleware({
  toolSlug: 'my-api',
  costCents: 5,
})

// Next.js App Router
export async function GET(request: Request) {
  return withBilling(request, async () => {
    return Response.json({ data: 'hello' })
  })
}
```

If your routes have different prices, set them in `pricing.methods` and name the method on each route, as the third argument:

```typescript
return withBilling(request, handler, 'analyze')
```

Without it, the method is the last part of the request path.

## MCP Payment Capability

Declare billing support in your MCP server's capabilities:

```typescript
import { createPaymentCapability } from '@settlegrid/mcp'

const server = new Server({
  capabilities: {
    experimental: {
      payment: createPaymentCapability({
        toolSlug: 'my-tool',
        pricing: {
          model: 'per-invocation',
          defaultCostCents: 5,
          currencyCode: 'USD',
        },
      }),
    },
  },
})
```

## MCP Server Card

Generate `.well-known/mcp-server` billing metadata:

```typescript
import { generateServerCard } from '@settlegrid/mcp'

const card = generateServerCard({
  name: 'My Tool',
  version: '1.0.0',
  description: 'A useful AI tool',
  tools: [{ name: 'search', description: 'Search the web', inputSchema: {} }],
  billing: {
    toolSlug: 'my-tool',
    pricing: { model: 'per-invocation', defaultCostCents: 5, currencyCode: 'USD' },
  },
})
```

## API Key Extraction

The SDK extracts API keys from multiple sources (priority order):

1. MCP `_meta['settlegrid-api-key']`
2. `Authorization: Bearer sg_live_...` header
3. `x-api-key` header

```typescript
import { extractApiKey } from '@settlegrid/mcp'

const key = extractApiKey(headers, metadata) // returns string | null
```

## Error Handling

The SDK throws typed errors you can catch:

```typescript
import {
  InvalidKeyError,        // 401 — key doesn't exist or is revoked
  InsufficientCreditsError, // 402 — balance too low
  ToolNotFoundError,       // 404 — tool slug not registered
  ToolDisabledError,       // 403 — tool is deactivated
  RateLimitedError,        // 429 — too many requests
  TimeoutError,            // 503 — request timed out
  NetworkError,            // 503 — connection failed
} from '@settlegrid/mcp'
```

## Configuration

```typescript
settlegrid.init({
  toolSlug: 'my-tool',      // Required — registered on settlegrid.ai
  pricing: { ... },          // Required — pricing configuration
  apiUrl: 'https://settlegrid.ai', // Optional — API base URL
  debug: false,              // Optional — throw when a call can't be charged
  cacheTtlMs: 300000,       // Optional — key validation cache TTL (5 min default)
  timeoutMs: 5000,           // Optional — API request timeout (5s default)
})
```

## Pricing Models

```typescript
// Per-invocation (default)
{ model: 'per-invocation', defaultCostCents: 5 }

// Per-token (LLM proxies)
{ model: 'per-token', defaultCostCents: 1 }

// Tiered (volume discounts)
{ model: 'tiered', defaultCostCents: 1, tiers: [
  { upTo: 1000, costCents: 2 },
  { upTo: 10000, costCents: 1 },
]}

// Outcome-based (pay for results)
{ model: 'outcome', defaultCostCents: 0, outcomeConfig: {
  successCostCents: 50,
  failureCostCents: 0,
  successCondition: 'result.success === true',
}}
```

## Protocol Support

SettleGrid is protocol-agnostic. This SDK supports:

- **MCP** (Model Context Protocol) — native `wrap()` integration
- **REST APIs** — `settlegridMiddleware()` for any HTTP endpoint
- **x402** (Coinbase) — facilitator endpoints at `/api/x402/verify` and `/api/x402/settle`
- **AP2** (Google Agent Payments) — credentials provider at `/api/a2a/skills`
- **Visa TAP** — adapter ready (pending sandbox access)

## Links

- **Website**: [settlegrid.ai](https://settlegrid.ai)
- **Documentation**: [settlegrid.ai/docs](https://settlegrid.ai/docs)
- **API Reference**: [settlegrid.ai/api/openapi.json](https://settlegrid.ai/api/openapi.json)
- **GitHub**: [github.com/lexwhiting/settlegrid](https://github.com/lexwhiting/settlegrid)
- **Support**: support@settlegrid.ai

## License

MIT
