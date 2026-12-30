# Changelog

All notable changes to `@settlegrid/mcp`.

## 0.5.1 — unreleased

### Fixed
- **A charge for an answered call is no longer held back or given up early.** The SDK's own request limit
  and circuit breaker don't stop charges any more. They still apply to key checks and to the records of
  free calls. A charge that gets a 429 (other than `FRAUD_DETECTED`), a network error or a timeout is sent
  again with the same `idempotencyKey`, so it can't be charged twice. `maxRetries` sets how often, and a
  timeout is tried again once. The waits between the tries of a charge add up to 10 seconds at most, also
  for 5xx answers, so a charge is sent 4 times at most, whatever `maxRetries` says. The call returns its
  result after them.
- **The key is checked again after a charge that failed**, and after one whose answer says that the buyer
  has reached the plan's limit (`rateLimited: true`), instead of using the cached key check. So while
  SettleGrid can't be reached, a paid tool refuses a buyer after the first charge that fails.
- **A charge counts once for the circuit breaker**, by how its last try ended, instead of once for each try.
- **The circuit breaker closes again after an outage.** If the first request after its pause was
  answered with a 4xx, for example because of a rate limit, it stayed open until the tool was restarted, and
  every key check was refused.

## 0.5.0 — 2026-12-28

### Fixed
- **`sg.wrap(fn, { costCents })` now charges that price.** The option was documented but not used, so
  the call was charged the price in `pricing`. **If your code passes `costCents`, its calls are charged
  that amount from this version on**, and `costCents: 0` makes them free. It replaces every price in
  `pricing`, tiers included; in per-unit and tiered pricing it is the price of one unit. A value that isn't a whole
  number of cents, 0 or more, throws when `sg.wrap()` is called.
- **`settlegridMiddleware()` finds a method's price more reliably.** When a route doesn't name its
  method, the last part of the path is matched to `pricing.methods` without regard to letter case,
  percent-encoding or a trailing slash. A request to `/` uses the method `default`.

### Documentation
- The README shows how to name the method on each REST route, and how a price set in code relates to
  the tool's published price.

## 0.4.0 — 2026-12-23

### Added
- **Each metering call carries an `idempotencyKey`.** Retries of one call send the same key, so the
  server charges the call once even if it had already stored the first attempt. No code change is
  needed.

### Changed
- **`sg.wrap()` and `settlegridMiddleware()` wait for the charge before they return.** A serverless
  host that stops a process after its reply can no longer interrupt it. Each call now takes one
  more request to SettleGrid before it returns.
- **A failed charge is reported.** The tool has already run, so its result is still returned, and one
  line with an error code is written to stderr. With `debug: true` the call throws the full error
  instead, as before.
- **zod 4 is now required (`^4.6.6`).** This clears the npm audit warning for GHSA-mrhx-c7xc-m3w5,
  which has no zod 3 fix. It matters to your code only if you use the zod schemas this package exports
  (`pricingConfigSchema`, `generalizedPricingConfigSchema`, `templateManifestSchema`) or read the
  `ZodError` that `settlegrid.init()` throws: use `error.issues`, not `error.errors`.

## 0.3.0 — 2026-06-06

Security release. The metering call now authenticates.

### Changed
- **`/meter` is now authenticated.** `sg.wrap()`, `sg.meter()`, and the dispatch kernel now send the
  consumer API key as an `X-Api-Key` header on the metering request. The SettleGrid server (F2) hashes
  it, looks up the active key, and rejects any request whose `consumerId`/`toolId`/`keyId` does not
  belong to the presented key — closing an unauthenticated metering / credit-attribution gap.
- **Requires a SettleGrid server with F2 deployed.** Against such a server an older SDK (`< 0.3.0`) that
  does not send the header receives `401` on `/meter`; metering is fire-and-forget, so the tool call
  still returns, but the invocation is not billed/recorded. Upgrade to keep metering working.

## 0.2.0 — 2026-05-27

Additive release; no breaking changes from `0.1.1`. Same `settlegrid.init()` + `sg.wrap()` core API.

### Added
- **Template-manifest schema.** Zod schema + generated JSON Schema for the
  gallery `template.json` shape. Exported from the main barrel as
  `templateManifestSchema`, `validateTemplateManifest`, and
  `safeValidateTemplateManifest`; the JSON Schema ships at
  `schemas/template.schema.json` for non-Node consumers.
- **Per-method pricing** in template manifests. Optional
  `pricing.methods` map (`{ costCents, displayName?, unitType? }`) that
  mirrors the per-method pricing the SDK already meters on, so the
  gallery surface no longer flattens to a single number.
- **`createDispatchKernel`** — cross-protocol settlement dispatch,
  exported from the main barrel and (as an alias) from `./kernel`. Lets
  consumers compose adapters for multiple agent payment protocols
  through one settlement entry point.
- **Kernel telemetry.** Structured event emission for kernel dispatch
  with a configurable server-side capture endpoint.
- **Subpath exports `./rest` and `./kernel`** (both aliased to the main
  barrel). `import { settlegridMiddleware } from '@settlegrid/mcp/rest'`
  and `import { createDispatchKernel } from '@settlegrid/mcp/kernel'`
  both resolve cleanly. The type surface today is the full barrel; a
  future minor version may split it for finer tree-shaking.
- **Protocol-adapter surface** — detection + dispatch for MCP, x402,
  AP2, L402, ACP, UCP, MPP, Circle Nano, EMVCo, Alipay, KyaPay, Drain.

### Experimental — detection-only stubs
Two adapters are wired for protocol detection but throw on actual
invocation. They are present so MCP / x402 / SettleGrid clients can
**detect** these rails end-to-end, but production traffic should treat
them as not-yet-available:

- **Visa TAP** (`@settlegrid/mcp` → `protocolRegistry.tap`) — requires
  Visa sandbox access. `run()` throws
  `"Visa TAP integration is not yet available."`
- **Mastercard Verifiable Intent**
  (`protocolRegistry['mastercard-vi']`) — detection stub. `run()` throws
  until the full integration lands.

### Notes
- The unscoped `settlegrid` CLI package (formerly `@settlegrid/cli`)
  publishes separately at 0.2.0. `npx settlegrid add` is now the
  canonical command.
- Template-pin bump from `^0.1.1` → `^0.2.0` for `scripts/gen/core.mjs`
  and the four `create-settlegrid-tool` templates lands in a follow-up
  commit after this release.

## 0.1.1

Initial public release.
