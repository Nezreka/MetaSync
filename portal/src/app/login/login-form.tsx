'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { SignInButtons } from '@/components/sign-in-buttons'
import { BrandMark } from '@/components/brand'

/** Full-page sign-in form, for direct /login visits and OAuth error recovery (?error=). */
export function LoginForm() {
  const searchParams = useSearchParams()
  const error = searchParams.get('error')
  const callbackUrl = searchParams.get('callbackUrl') ?? '/dashboard'

  return (
    <main className="relative flex min-h-screen items-center justify-center px-4 py-12">
      <div className="hero-glow" />
      <div className="rise relative w-full max-w-[400px]">
        <div className="mb-6 flex flex-col items-center text-center">
          <BrandMark size={44} />
          <p className="mt-3 text-lg font-semibold tracking-tight text-white">MetaSync</p>
          <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-white/40">
            SIN network portal
          </p>
        </div>

        <div className="card-glass p-8">
          <h1 className="text-xl font-semibold tracking-tight text-white">Sign in</h1>
          <p className="mt-1.5 text-sm leading-relaxed text-white/50">
            Sign in to create and manage your SIN pool keys.
          </p>

          <div className="mt-6">
            <SignInButtons callbackUrl={callbackUrl} error={error} />
          </div>
        </div>

        <p className="mt-6 text-center text-xs text-white/30">
          <Link href="/" className="transition hover:text-white/60">
            ← Back to the MetaSync portal
          </Link>
          {' · '}
          <Link href="/privacy" className="transition hover:text-white/60">
            Privacy
          </Link>
          {' · '}
          <Link href="/terms" className="transition hover:text-white/60">
            Terms
          </Link>
        </p>
      </div>
    </main>
  )
}
