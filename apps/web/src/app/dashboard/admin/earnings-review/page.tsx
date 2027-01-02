import type { Metadata } from 'next'
import { forbidden, unauthorized } from 'next/navigation'
import { requireDeveloper } from '@/lib/middleware/auth'
import { isAdminEmail } from '@/lib/admin-emails'
import { listEarningsUnderReview } from '@/lib/earnings-review'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'Earnings Review | SettleGrid' }

/** Admin only: earnings paid from granted credit, which wait for a review. */
export default async function EarningsReviewPage() {
  let auth
  try {
    auth = await requireDeveloper()
  } catch {
    unauthorized()
  }
  if (!isAdminEmail(auth.email)) forbidden()

  const rows = await listEarningsUnderReview()
  return (
    <div className="space-y-6 p-6 max-w-5xl mx-auto">
      <div>
        <h1 className="text-2xl font-bold text-indigo dark:text-gray-100">Earnings review</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Paid from granted credit. These amounts are in the developer&apos;s balance, but are paid out only after you approve them.
        </p>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">Nothing is waiting for review.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-[#2A2D3E] bg-white dark:bg-[#15182A]">
          <table className="w-full text-sm text-gray-700 dark:text-gray-300">
            <thead>
              <tr className="border-b border-gray-200 dark:border-[#2A2D3E]">
                {['Developer', 'Amount', 'Action'].map((heading) => (
                  <th key={heading} scope="col" className="py-2 px-3 text-left font-medium">
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.developerId}>
                  <td className="py-2 px-3">{row.developerEmail}</td>
                  <td className="py-2 px-3">${(row.cents / 100).toFixed(2)}</td>
                  <td className="py-2 px-3">
                    <form method="post" action="/api/admin/earnings-review">
                      <input type="hidden" name="developerId" value={row.developerId} />
                      <input type="hidden" name="expectedCents" value={row.cents} />
                      <button className="rounded-md bg-brand px-3 py-1 text-xs font-medium text-white hover:bg-brand/90">
                        Approve ${(row.cents / 100).toFixed(2)}
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
