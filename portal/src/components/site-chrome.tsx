import Link from 'next/link'
import { BrandLockup } from './brand'
import { IconArrowRight } from './icons'

// Public-page chrome (landing, login, legal, auth error). The header is
// sticky glass in the sidebar's material; the footer carries the legal
// links and the ssync.net explainer pointer that used to float loose at
// the bottom of the landing page.
export function SiteHeader({ signedIn }: { signedIn: boolean }) {
  return (
    <header className="sticky top-0 z-40 border-b border-white/[0.06] bg-[#0a0a0a]/80 backdrop-blur-md">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <BrandLockup />
        <nav className="flex items-center gap-1 sm:gap-2">
          <a
            href="https://www.ssync.net/metasync/"
            className="hidden rounded-lg px-3 py-2 text-sm text-white/60 transition hover:bg-white/5 hover:text-white sm:block"
          >
            What is MetaSync?
          </a>
          <Link
            href="/privacy"
            className="hidden rounded-lg px-3 py-2 text-sm text-white/60 transition hover:bg-white/5 hover:text-white md:block"
          >
            Privacy
          </Link>
          {signedIn ? (
            <Link
              href="/dashboard"
              className="btn-primary ml-1 inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold"
            >
              Go to dashboard
              <IconArrowRight className="h-4 w-4" />
            </Link>
          ) : (
            <Link
              href="/login"
              className="btn-primary ml-1 inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold"
            >
              Sign in
              <IconArrowRight className="h-4 w-4" />
            </Link>
          )}
        </nav>
      </div>
    </header>
  )
}

export function SiteFooter() {
  return (
    <footer className="border-t border-white/[0.06]">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-10 sm:px-6 md:flex-row md:items-center md:justify-between">
        <div>
          <BrandLockup sub={null} />
          <p className="mt-3 max-w-md text-xs leading-relaxed text-white/35">
            The portal for MetaSync and SIN, the SoulSync Intelligence
            Network. Free and open source, part of the SoulSync project —
            this site is only for accounts and keys; ssync.net itself has
            no sign-in.
          </p>
        </div>
        <nav className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-white/50">
          <a href="https://www.ssync.net/metasync/" className="transition hover:text-white">
            Explainer
          </a>
          <Link href="/privacy" className="transition hover:text-white">
            Privacy Policy
          </Link>
          <Link href="/terms" className="transition hover:text-white">
            Terms of Service
          </Link>
        </nav>
      </div>
    </footer>
  )
}
