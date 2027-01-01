/**
 * AP2 (Google Agentic Payments) — app-side thin re-export (P2.K2).
 *
 * @see packages/mcp/src/adapters/ap2.ts
 */

import { createHash } from 'node:crypto'
import {
  AP2Adapter,
  isAp2Request as isAp2RequestCore,
  validateAp2Payment as validateAp2PaymentCore,
  validateAp2CredentialString as validateAp2CredentialStringCore,
  generateAp2_402Response as generateAp2_402ResponseCore,
} from '@settlegrid/mcp'
import type { Ap2PaymentResult, Ap2ToolConfig, Ap2ErrorCode, AdapterLogger } from '@settlegrid/mcp'
import { isAp2Enabled, getAppUrl } from './env'
import { ap2CredentialKey } from './settlement/ap2/credentials'
import { createSanitizingAdapterLogger } from './sanitizing-adapter-logger'

const ap2Adapter = new AP2Adapter()

const appLogger: AdapterLogger = createSanitizingAdapterLogger()

export function isAp2Request(request: Request): boolean {
  return isAp2RequestCore(request)
}

export async function validateAp2Payment(
  request: Request,
  toolConfig: Ap2ToolConfig,
): Promise<Ap2PaymentResult> {
  // Defense-in-depth: getAp2SigningSecret() is now fail-closed (throws when
  // unset), so only fetch it when AP2 is enabled. The dark path
  // (isAp2Enabled() false) passes '' — never used, since the Core checks
  // !enabled before !signingSecret (packages/mcp/src/adapters/ap2.ts:356/377).
  const enabled = isAp2Enabled()
  return validateAp2PaymentCore(request, {
    enabled,
    toolConfig,
    signingSecret: enabled ? ap2CredentialKey() : '',
    logger: appLogger,
  })
}

/**
 * Made from the credential, so one that is sent again is the same transaction. A valid credential has one spelling only: the validator
 * compares the text of its signature with the one it makes, and that signs the text of the other two parts. */
export const ap2TransactionId = (credential: string) => createHash('sha256').update(`ap2:${credential}`).digest('hex')

/**
 * P5 — credential-string variant of {@link validateAp2Payment} for the
 * kernel facilitator verify/settle routes (`/api/ap2/{verify,settle}`),
 * which receive the VDC in `paymentContext.payment.proof` rather than in
 * request headers. Injects the same env-derived secret + enablement +
 * logger as the request-based wrapper, so both paths validate identically.
 * Verify and settle accept a transaction id once.
 */
export async function validateAp2CredentialString(
  credential: string | null,
  toolConfig: Ap2ToolConfig,
): Promise<Ap2PaymentResult> {
  // Same enablement-gated fetch as validateAp2Payment (see note there).
  const enabled = isAp2Enabled()
  const result = await validateAp2CredentialStringCore(credential, {
    enabled,
    toolConfig,
    signingSecret: enabled ? ap2CredentialKey() : '',
    logger: appLogger,
  })
  return result.valid && credential ? { ...result, transactionId: ap2TransactionId(credential) } : result
}

export function generateAp2_402Response(
  toolSlug: string,
  costCents: number,
  toolName?: string,
  merchantId?: string,
): Response {
  return generateAp2_402ResponseCore({
    toolSlug,
    costCents,
    toolName,
    merchantId,
    appUrl: getAppUrl(),
  })
}

export { ap2Adapter }
export type { Ap2PaymentResult, Ap2ToolConfig, Ap2ErrorCode }
