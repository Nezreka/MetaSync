import Link from 'next/link'
import { auth } from '@/auth'
import { SiteHeader, SiteFooter } from '@/components/site-chrome'
import {
  IconArrowRight,
  IconChart,
  IconCheck,
  IconDiscover,
  IconIdentify,
  IconShield,
} from '@/components/icons'

const STEPS = [
  {
    n: '01',
    title: 'Sign in',
    body: 'Sign in with Google (or GitHub) — no new password, nothing else to install here.',
  },
  {
    n: '02',
    title: 'Create a key',
    body: 'You see the key once; the portal stores only its fingerprint. One key per MetaSync install, up to five.',
  },
  {
    n: '03',
    title: 'Plug in MetaSync',
    body: 'Paste the pool URL + key into MetaSync on your machine, approve its fingerprint here, and it is connected.',
  },
]

const TRUST = ['Free and open source', 'Anonymous by design', 'Revoke or regenerate any time']

export default async function LandingPage() {
  const session = await auth()
  const signedIn = !!session?.user

  return (
    <div className="min-h-screen text-white">
      <SiteHeader signedIn={signedIn} />

      {/* Hero */}
      <section className="relative">
        <div className="hero-glow" />
        <div className="rise relative mx-auto w-full max-w-6xl px-4 pb-16 pt-16 sm:px-6 sm:pt-24">
          <p className="kicker">MetaSync · SIN — the SoulSync Intelligence Network</p>
          <h1 className="mt-5 max-w-3xl text-5xl font-semibold leading-[1.05] tracking-tight sm:text-6xl">
            Get your key. Plug your SoulSync into the network.
          </h1>
          <p className="mt-6 max-w-2xl text-lg leading-relaxed text-white/60">
            SIN pools anonymous taste signals from SoulSync installs and
            turns them into global playlists and discovery for everyone
            connected. Your MetaSync program needs a personal API key to
            join the pool. This portal is where you get one.
          </p>
          <div className="mt-9 flex flex-wrap items-center gap-3">
            {signedIn ? (
              <Link
                href="/dashboard"
                className="btn-primary inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold"
              >
                Go to your dashboard
                <IconArrowRight className="h-4 w-4" />
              </Link>
            ) : (
              <Link
                href="/login"
                className="btn-primary inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold"
              >
                Sign in to get a key
                <IconArrowRight className="h-4 w-4" />
              </Link>
            )}
            <a
              href="https://www.ssync.net/metasync/"
              className="btn-ghost inline-flex items-center gap-2 px-6 py-3 text-sm font-medium"
            >
              Read the explainer
            </a>
          </div>
          <ul className="mt-9 flex flex-wrap gap-x-6 gap-y-2 text-sm text-white/50">
            {TRUST.map((t) => (
              <li key={t} className="inline-flex items-center gap-1.5">
                <IconCheck className="h-4 w-4 text-[#1ed760]" />
                {t}
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* How it works */}
      <section className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">
        <p className="kicker">How it works</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight">
          Three steps, about two minutes
        </h2>
        <div className="mt-7 grid gap-4 md:grid-cols-3">
          {STEPS.map((s) => (
            <div key={s.n} className="card-glass p-6">
              <p className="font-mono text-sm font-semibold text-[#1ed760]">{s.n}</p>
              <h3 className="mt-3 text-base font-semibold">{s.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-white/55">{s.body}</p>
            </div>
          ))}
        </div>
        <div className="card-glass mt-4 p-6">
          <div className="flex gap-3">
            <IconShield className="mt-0.5 h-5 w-5 shrink-0 text-[#1ed760]" />
            <p className="text-sm leading-relaxed text-white/60">
              Your key is checked at the pool&apos;s door, then set aside —
              and it only works from the one MetaSync you approve. Reports
              are counted the moment they arrive and never stored per
              install: what stays is a tally per album, never attached to
              you or your account. Revoke or regenerate your key any time;
              only the fingerprint lives in the database, so a lost key is
              replaced, never recovered.
            </p>
          </div>
        </div>
      </section>

      {/* The network: what is live, what is coming */}
      <section className="mx-auto w-full max-w-6xl px-4 py-10 sm:px-6">
        <p className="kicker">The network</p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight">
          What your key connects to
        </h2>
        <div className="mt-7 grid gap-4 md:grid-cols-2">
          <div className="card-glass p-6">
            <IconChart className="h-6 w-6 text-[#1ed760]" />
            <h3 className="mt-4 text-base font-semibold">SIN signals &amp; charts</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-white/55">
              Connected installs send one anonymous weekly report of taste
              signals. The pool folds them into global charts and playlists
              that flow back into every connected SoulSync — and a count is
              only published once at least 15 different nodes report it, so
              nothing published can point back at one install.
            </p>
          </div>
          <div className="card-glass p-6">
            <IconShield className="h-6 w-6 text-[#1ed760]" />
            <h3 className="mt-4 text-base font-semibold">Keys &amp; node binding</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-white/55">
              Every key binds to exactly one MetaSync, approved by you
              against its fingerprint. The pool issues passes to that node
              only — a copied key alone gets nothing, and unbinding cuts a
              node off on its next call.
            </p>
          </div>
          <div className="card-glass p-6">
            <div className="flex items-start justify-between">
              <IconDiscover className="h-6 w-6 text-amber-300" />
              <span className="chip-soon">Coming soon</span>
            </div>
            <h3 className="mt-4 text-base font-semibold">Discover</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-white/55">
              A directory of public playlists published by SoulSync servers
              across the network. Browse what other people are sharing,
              follow the playlists you like, and mirror them into your own
              library. In the works now — it builds on the same pool
              connection your key already gives you.
            </p>
          </div>
          <div className="card-glass p-6">
            <div className="flex items-start justify-between">
              <IconIdentify className="h-6 w-6 text-amber-300" />
              <span className="chip-soon">Coming soon</span>
            </div>
            <h3 className="mt-4 text-base font-semibold">Identify</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-white/55">
              “What song is this?” — asked of the network. A few seconds of
              a song playing nearby gets matched against the libraries of
              connected nodes and named for you. Planned as MetaSync&apos;s
              next sense after Discover.
            </p>
          </div>
        </div>
      </section>

      {/* Closing CTA */}
      <section className="mx-auto w-full max-w-6xl px-4 pb-20 pt-6 sm:px-6">
        <div className="card-glass relative overflow-hidden p-8 sm:p-10">
          <div className="hero-glow" />
          <div className="relative flex flex-wrap items-center justify-between gap-6">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight">
                Your SoulSync is one key away from the network.
              </h2>
              <p className="mt-2 max-w-xl text-sm leading-relaxed text-white/55">
                Sign in, create a key, paste it into MetaSync. That is the
                whole onboarding — and it is the same connection Discover
                and Identify will use when they land.
              </p>
            </div>
            {signedIn ? (
              <Link
                href="/dashboard"
                className="btn-primary inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold"
              >
                Go to your dashboard
                <IconArrowRight className="h-4 w-4" />
              </Link>
            ) : (
              <Link
                href="/login"
                className="btn-primary inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold"
              >
                Sign in to get a key
                <IconArrowRight className="h-4 w-4" />
              </Link>
            )}
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  )
}
