import Link from 'next/link'
import { redirect } from 'next/navigation'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { poolUrl } from '@/lib/pool'
import { CopyButton } from '@/components/copy-button'
import { PageHeader } from '@/components/page-header'
import {
  IconArrowRight,
  IconClock,
  IconDiscover,
  IconGlobe,
  IconIdentify,
  IconKey,
} from '@/components/icons'

export const metadata = { title: 'Dashboard — MetaSync Portal' }

function formatDate(d: Date): string {
  return new Date(d).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

export default async function DashboardPage() {
  const session = await auth()
  if (!session?.user?.id) redirect('/login')

  const keys = await prisma.portalKey.findMany({
    where: { userId: session.user.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, label: true, lastUsedAt: true, revokedAt: true, expiresAt: true },
  })

  const now = new Date()
  const active = keys.filter(
    (k) => !k.revokedAt && (!k.expiresAt || k.expiresAt > now)
  )
  const lastCheckIn = keys
    .map((k) => k.lastUsedAt)
    .filter((d): d is Date => d !== null)
    .sort((a, b) => b.getTime() - a.getTime())[0]

  const url = poolUrl()

  const stats = [
    {
      icon: IconKey,
      label: 'Active keys',
      value: String(active.length),
      sub: `of ${keys.length} total · up to 5 active per account`,
    },
    {
      icon: IconClock,
      label: 'Last check-in',
      value: lastCheckIn ? formatDate(lastCheckIn) : 'Never',
      sub: lastCheckIn
        ? 'a key from this account reached the pool'
        : 'no key from this account has reached the pool yet',
    },
    {
      icon: IconGlobe,
      label: 'Pool URL',
      value: url ? 'Configured' : 'Not set',
      sub: url ?? 'the address appears here before public launch',
    },
  ]

  return (
    <div className="rise mx-auto w-full max-w-5xl px-4 py-10 sm:px-6 lg:px-10">
      <PageHeader
        kicker="Overview"
        title="Your pool connection"
        description="Two values go into MetaSync on your machine: the pool URL below, and one of your keys. That is the whole connection."
      />

      <div className="grid gap-4 sm:grid-cols-3">
        {stats.map((s) => (
          <div key={s.label} className="card-glass p-5">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-white/40">
                {s.label}
              </p>
              <s.icon className="h-4 w-4 text-[#1ed760]" />
            </div>
            <p className="mt-2.5 truncate text-[26px] font-semibold leading-none tracking-tight">
              {s.value}
            </p>
            <p className="mt-2 line-clamp-2 text-xs leading-relaxed text-white/40" title={s.sub}>
              {s.sub}
            </p>
          </div>
        ))}
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-5">
        <div className="card-glass p-6 lg:col-span-3">
          <h2 className="kicker">Pool URL (SIN)</h2>
          {url ? (
            <div className="mt-3 flex items-center gap-3">
              <code className="flex-1 break-all rounded-lg bg-black/50 px-3 py-2.5 font-mono text-sm text-white">
                {url}
              </code>
              <CopyButton text={url} />
            </div>
          ) : (
            <p className="mt-3 text-sm text-amber-200">
              The pool URL is not configured on this portal yet. Keys can still
              be created; the address will appear here before public
              launch.
            </p>
          )}
          <p className="mt-3 text-xs leading-relaxed text-white/35">
            In MetaSync: Pools page → add pool → paste this URL and your key,
            role “node”. MetaSync shows you the exact weekly report before it
            sends anything.
          </p>
        </div>

        <div className="card-glass p-6 lg:col-span-2">
          <h2 className="kicker">Connection status</h2>
          {keys.length === 0 ? (
            <p className="mt-3 text-sm leading-relaxed text-white/60">
              No keys yet.{' '}
              <Link href="/dashboard/keys" className="text-white underline">
                Create your first key
              </Link>{' '}
              to connect a MetaSync install.
            </p>
          ) : (
            <div className="mt-3 space-y-2.5 text-sm text-white/60">
              <p className="flex items-center gap-2">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    lastCheckIn ? 'bg-[#1ed760]' : 'bg-white/25'
                  }`}
                />
                {lastCheckIn
                  ? `Last check-in ${formatDate(lastCheckIn)} — a key from this account reached the pool.`
                  : 'No check-in yet — paste a key into MetaSync and use its Test button.'}
              </p>
              <p>
                <span className="text-white">{active.length}</span> active key
                {active.length === 1 ? '' : 's'} of {keys.length} total.
              </p>
              <Link
                href="/dashboard/keys"
                className="inline-flex items-center gap-1.5 pt-1 text-sm font-medium text-[#1ed760] transition hover:text-white"
              >
                Manage keys
                <IconArrowRight className="h-4 w-4" />
              </Link>
            </div>
          )}
        </div>
      </div>

      {/* Where the network grows next — planned sections, honestly marked. */}
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <Link href="/dashboard/discover" className="card-glass group block p-6 transition hover:border-white/[0.16]">
          <div className="flex items-start justify-between">
            <IconDiscover className="h-6 w-6 text-amber-300" />
            <span className="chip-soon">Coming soon</span>
          </div>
          <h3 className="mt-4 text-base font-semibold">Discover</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-white/55">
            Public playlists published by SoulSync servers across the
            network — browse, follow, and mirror the ones you like.
          </p>
          <span className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-white/70 transition group-hover:text-white">
            See what&apos;s planned
            <IconArrowRight className="h-4 w-4" />
          </span>
        </Link>
        <Link href="/dashboard/identify" className="card-glass group block p-6 transition hover:border-white/[0.16]">
          <div className="flex items-start justify-between">
            <IconIdentify className="h-6 w-6 text-amber-300" />
            <span className="chip-soon">Coming soon</span>
          </div>
          <h3 className="mt-4 text-base font-semibold">Identify</h3>
          <p className="mt-1.5 text-sm leading-relaxed text-white/55">
            “What song is this?” — a song playing nearby, named by the
            libraries of the network&apos;s connected nodes.
          </p>
          <span className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-white/70 transition group-hover:text-white">
            See what&apos;s planned
            <IconArrowRight className="h-4 w-4" />
          </span>
        </Link>
      </div>
    </div>
  )
}
