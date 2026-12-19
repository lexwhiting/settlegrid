/**
 * #151: admin access checks read the configured allow-list
 * (lib/admin-emails.ts). No admin route or page may carry its own
 * hard-coded list. Read as text: page files cannot be imported here.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(__dirname, '..')
const ADMIN_GATED = [
  'app/admin/templater/page.tsx',
  'app/api/admin/chargeback-watch/unpause/route.ts',
  'app/api/admin/funnel/route.ts',
  'app/api/admin/kernel-health/route.ts',
  'app/api/admin/launch-metrics/route.ts',
  'app/api/admin/metrics/route.ts',
  'app/api/admin/reviews/[id]/route.ts',
  'app/api/admin/reviews/route.ts',
  'app/api/admin/signup-followup/route.ts',
  'app/api/admin/stats/route.ts',
  'app/dashboard/admin/chargeback-watch/page.tsx',
]

describe('admin access checks use the configured allow-list', () => {
  it.each(ADMIN_GATED)('%s gates on isAdminEmail() and has no literal list', (rel) => {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    expect(src).toContain("from '@/lib/admin-emails'")
    expect(src).toMatch(/!isAdminEmail\(auth\.email\)/)
    expect(src).not.toMatch(/ADMIN_EMAILS\s*=\s*\[/)
    expect(src).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/)
  })
})
