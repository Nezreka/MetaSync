import Link from 'next/link'
import { redirect } from 'next/navigation'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { bindingState, nodeFingerprint } from '@/lib/binding'
import { Reports } from './reports'
import { AdminRevokeButton } from './revoke-button'
import { AdminUnbindButton } from './unbind-button'
import { BrandLockup } from '@/components/brand'
import { PageHeader } from '@/components/page-header'
import { IconArrowRight, IconChart, IconKey, IconOverview } from '@/components/icons'

export const metadata = { title: 'Admin — MetaSync Portal' }

function formatDate(d: Date): string {
  return new Date(d).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

export default async function AdminPage() {
  const session = await auth()
  if (!session?.user) redirect('/login')
  if (session.user.role !== 'admin') redirect('/dashboard')

  const [accounts, activeKeys, totalKeys] = await Promise.all([
    prisma.portalUser.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
        keys: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            label: true,
            keyPrefix: true,
            createdAt: true,
            lastUsedAt: true,
            revokedAt: true,
            expiresAt: true,
            boundNodeId: true,
            boundNodePublicKey: true,
            boundAt: true,
            pendingNodeId: true,
            pendingNodePublicKey: true,
            pendingRequestedAt: true,
          },
        },
      },
    }),
    prisma.portalKey.count({ where: { revokedAt: null } }),
    prisma.portalKey.count(),
  ])

  const now = new Date()

  return (
    <div className="min-h-screen text-white">
      <header className="border-b border-white/[0.06] bg-[#0a0a0a]/80 backdrop-blur-md">
        <div className="mx-auto flex h-16 w-full max-w-5xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-10">
          <BrandLockup href="/dashboard" />
          <Link
            href="/dashboard"
            className="btn-ghost inline-flex items-center gap-2 px-4 py-2 text-sm font-medium"
          >
            Back to dashboard
            <IconArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </header>

      <div className="rise mx-auto w-full max-w-5xl px-4 py-10 sm:px-6 lg:px-10">
      <PageHeader
        kicker="Operator"
        title="Admin"
        description="What the operator can see (PORTAL-DESIGN.md §4, rule P5): accounts exist, their keys exist and when they last checked in. No signals, no key values, nothing attributable — by design."
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {[
          { label: 'Accounts', value: accounts.length, icon: IconOverview },
          { label: 'Active keys', value: activeKeys, icon: IconKey },
          { label: 'Keys all-time', value: totalKeys, icon: IconChart },
        ].map((s) => (
          <div key={s.label} className="card-glass p-5">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-white/40">
                {s.label}
              </p>
              <s.icon className="h-4 w-4 text-[#1ed760]" />
            </div>
            <p className="mt-2.5 text-[26px] font-semibold leading-none tracking-tight">
              {s.value}
            </p>
          </div>
        ))}
      </div>

      <p className="mt-4 text-xs leading-relaxed text-white/35">
        Pool traffic totals (distinct reporting tokens, aggregate rows,
        publication state) live on the SIN side of the database, which this
        portal deliberately does not read — not shown here. The reports below
        are the one exception: people sent them to you.
      </p>

      <Reports />

      <h2 className="kicker mb-4 mt-10">
        Accounts ({accounts.length})
      </h2>
      <div className="space-y-4">
        {accounts.map((a) => (
          <div key={a.id} className="card-glass p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-base font-semibold">
                {a.email}
                {a.role === 'admin' && (
                  <span className="ml-2 rounded-full bg-amber-400/10 px-2 py-0.5 text-[11px] font-medium text-amber-200">
                    admin
                  </span>
                )}
              </p>
              <p className="text-xs text-white/35">Joined {formatDate(a.createdAt)}</p>
            </div>
            {a.keys.length === 0 ? (
              <p className="mt-3 text-sm text-white/40">No keys.</p>
            ) : (
              <ul className="mt-3 space-y-2">
                {a.keys.map((k) => {
                  const isActive = !k.revokedAt && (!k.expiresAt || k.expiresAt > now)
                  const bState = bindingState(k)
                  const boundFp = nodeFingerprint(k.boundNodeId)
                  const pendingFp = nodeFingerprint(k.pendingNodeId)
                  return (
                    <li
                      key={k.id}
                      className="flex flex-col gap-2 rounded-[10px] bg-black/30 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                    >
                      <span className="min-w-0 text-sm text-white/70">
                        <span className="font-medium text-white">{k.label}</span>{' '}
                        <span className="font-mono text-xs text-white/50">
                          {k.keyPrefix}••••••••
                        </span>{' '}
                        <span className="text-xs text-white/35">
                          {isActive ? 'active' : k.revokedAt ? 'revoked' : 'expired'} · created{' '}
                          {formatDate(k.createdAt)} ·{' '}
                          {k.lastUsedAt ? `last used ${formatDate(k.lastUsedAt)}` : 'never used'}
                          {' · '}
                          {bState === 'bound'
                            ? `bound to node ${boundFp} since ${k.boundAt ? formatDate(k.boundAt) : '—'}`
                            : bState === 'pending'
                              ? `binding pending from node ${pendingFp}`
                              : 'no node bound'}
                        </span>
                      </span>
                      <span className="flex shrink-0 gap-2">
                        {bState === 'bound' && (
                          <AdminUnbindButton keyId={k.id} label={k.label} fingerprint={boundFp} />
                        )}
                        {isActive && <AdminRevokeButton keyId={k.id} label={k.label} />}
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        ))}
        {accounts.length === 0 && (
          <p className="text-sm text-white/40">No accounts yet.</p>
        )}
      </div>
      </div>
    </div>
  )
}
