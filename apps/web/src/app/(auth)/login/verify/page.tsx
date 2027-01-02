'use client'

import { Suspense, useState, useEffect } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { SettleGridLogo } from '@/components/ui/logo'
import { safeRelativePath } from '@/lib/safe-redirect'
import { giveSecondStepCode, needsSecondStep, verifiedTotpIds } from '@/lib/auth/second-step'

/**
 * Asks for the two-factor code after any kind of sign-in. The page talks to
 * Supabase directly, like the login page, so none of our API routes has to
 * accept a session that hasn't given its code. It leaves with a full page load:
 * the client router may still hold the redirect that led here.
 */
function VerifyForm() {
  const searchParams = useSearchParams()
  const redirect = safeRelativePath(searchParams.get('redirect'))
  // null until the account's authenticators are known
  const [factorIds, setFactorIds] = useState<string[] | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)

  useEffect(() => {
    async function load() {
      const supabase = createClient()
      const { data: { user }, error: userError } = await supabase.auth.getUser()
      if (user) {
        if (await needsSecondStep(supabase, user)) setFactorIds(verifiedTotpIds(user))
        else window.location.replace(redirect)
      } else if (userError?.name === 'AuthSessionMissingError') {
        window.location.replace(`/login?redirect=${encodeURIComponent(redirect)}`)
      } else {
        setError('We couldn’t load your two-factor settings. Reload the page to try again.')
      }
    }
    load().catch(() => setError('We couldn’t load your two-factor settings. Reload the page to try again.'))
  }, [redirect])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!factorIds) return
    setError(null)
    setVerifying(true)

    const supabase = createClient()
    const result = await giveSecondStepCode(supabase, factorIds, code)
    if (!result.ok) {
      setError(result.message)
      setCode('')
      setVerifying(false)
      return
    }

    // auth/callback records the other kinds of sign-in. A password sign-in is
    // recorded here, once it is complete. Best effort: never block the sign-in.
    if (result.usedPassword) {
      await fetch('/api/auth/developer/login-event', { method: 'POST' }).catch(() => {})
    }
    window.location.assign(redirect)
  }

  async function handleSignOut() {
    setError(null)
    // Only this browser: other sessions of the account stay signed in.
    const { error: signOutError } = await createClient().auth.signOut({ scope: 'local' })
    if (signOutError) {
      setError('We couldn’t sign you out. Please try again.')
      return
    }
    window.location.assign('/login')
  }

  const noAuthenticator = factorIds?.length === 0

  return (
    <div className="bg-white dark:bg-[#161822] rounded-xl shadow-lg border border-gray-200 dark:border-[#2A2D3E] p-8">
      <div className="flex justify-center mb-6">
        <Link href="/">
          <SettleGridLogo variant="horizontal" size={32} />
        </Link>
      </div>

      <div className="text-center mb-6">
        <h1 className="text-2xl font-bold text-indigo dark:text-gray-100">Two-factor authentication</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-2">
          {noAuthenticator
            ? 'The two-factor set-up of this account has to be renewed. Please write to support, and we will help you back in.'
            : 'Enter the 6-digit code from your authenticator app to finish signing in.'}
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {!noAuthenticator && (
          <div>
            <label htmlFor="code" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              6-digit code
            </label>
            <input
              id="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className="w-full rounded-lg border border-gray-300 dark:border-[#2A2D3E] bg-white dark:bg-[#252836] px-3 py-2.5 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-brand focus:border-transparent"
              placeholder="000000"
            />
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 p-3 text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {!noAuthenticator && (
          <button
            type="submit"
            disabled={!factorIds || verifying || code.length !== 6}
            className="w-full rounded-lg bg-brand hover:bg-brand-dark text-white px-4 py-2.5 text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {verifying ? 'Checking...' : 'Continue'}
          </button>
        )}
      </form>

      <p className="mt-6 text-center text-sm text-gray-500 dark:text-gray-400">
        {noAuthenticator ? 'Write to' : 'Lost your device? Write to'}{' '}
        <a href="mailto:support@settlegrid.ai" className="font-medium text-brand hover:text-brand-dark dark:text-brand-light">
          support@settlegrid.ai
        </a>
      </p>
      <p className="mt-2 text-center text-sm">
        <button type="button" onClick={handleSignOut} className="font-medium text-brand hover:text-brand-dark dark:text-brand-light">
          Sign out
        </button>
      </p>
    </div>
  )
}

export default function VerifyPage() {
  return (
    <div className="dark min-h-screen flex items-center justify-center px-4 bg-[#0C0E14] text-gray-100">
      <div className="w-full max-w-md">
        <Suspense>
          <VerifyForm />
        </Suspense>
      </div>
    </div>
  )
}
