import { prisma } from '@/lib/prisma'
import { groupReports, openReports, REASONS, takedowns, type ReportedThing } from '@/lib/reports'
import { AllowAgainButton, ReportButtons } from './report-buttons'

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

function when(d: Date | string): string {
  return new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** What people reported, and what was taken down. */
export async function Reports() {
  let things: ReportedThing[]
  let down: Awaited<ReturnType<typeof takedowns>>
  try {
    const [rows, removed] = await Promise.all([openReports(prisma), takedowns(prisma)])
    things = groupReports(rows)
    down = removed
  } catch (err) {
    // the rest of the page works without the tables of migration 0020
    console.error('reports could not be read', err)
    return (
      <section>
        <h2 className="kicker mb-4 mt-10">Reports</h2>
        <p className="card-glass p-6 text-sm text-amber-200">
          The reports can&apos;t be read. Is db/migrations/0020_social_reports.sql applied?
        </p>
      </section>
    )
  }
  const owners = await prisma.portalKey.findMany({
    where: { id: { in: things.map((t) => t.publisherKeyId) } },
    select: { id: true, label: true, user: { select: { email: true } } },
  })
  const ownerOf = (keyId: string) => {
    const key = owners.find((o) => o.id === keyId)
    return key ? `${key.user.email} · key "${key.label}"` : 'the operator key'
  }

  return (
    <section>
      <h2 className="kicker mb-4 mt-10">Reports ({things.length})</h2>
      {things.length === 0 && <p className="text-sm text-white/40">Nothing waits for you.</p>}
      <div className="space-y-4">
        {things.map((t) => (
          <ReportCard key={`${t.thing}:${t.targetId}`} thing={t} owner={ownerOf(t.publisherKeyId)} />
        ))}
      </div>
      {down.length > 0 && (
        <>
          <h2 className="kicker mb-4 mt-10">Taken down ({down.length})</h2>
          <ul className="card-glass space-y-2 p-6">
            {down.map((d) => (
              <li key={d.key} className="flex items-center justify-between gap-3 text-sm text-white/70">
                <span className="min-w-0 break-words">
                  <span className="font-medium text-white">{d.label || 'No name'}</span>{' '}
                  <span className="text-xs text-white/35">
                    {d.kind} · {when(d.created_at)}
                  </span>
                </span>
                <AllowAgainButton takedownKey={d.key} label={d.label || 'it'} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

function ReportCard({ thing: t, owner }: { thing: ReportedThing; owner: string }) {
  const look = t.snapshot
  const isProfile = t.thing === 'profile'
  const name = isProfile ? `@${text(look.handle)}` : `"${text(look.name)}"`
  const picture = text(look.avatar_data_url)
  const about = isProfile
    ? text(look.bio)
    : [text(look.description), Array.isArray(look.user_tags) ? look.user_tags.join(', ') : ''].filter(Boolean).join(' · ')
  return (
    <article className="card-glass p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {picture.startsWith('data:image/') && (
            // eslint-disable-next-line @next/next/no-img-element -- a data: address, nothing to optimise
            <img src={picture} alt="" className="h-12 w-12 shrink-0 rounded-full object-cover" />
          )}
          <div className="min-w-0">
            <p className="break-words text-base font-semibold">
              {isProfile ? text(look.display_name) || name : text(look.name)}{' '}
              <span className="text-xs font-normal text-white/40">
                {isProfile ? name : `playlist by ${text(look.owner_name) || 'nobody named'}`}
              </span>
            </p>
            {about && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-white/60">{about}</p>}
            <p className="mt-1 break-words text-xs text-white/35">
              {!isProfile && text(look.server_name) ? `${text(look.server_name)} · ` : ''}
              {owner}
            </p>
          </div>
        </div>
        <ReportButtons thing={t.thing} name={name} reportIds={t.reports.map((r) => r.id)} />
      </div>
      <ul className="mt-4 space-y-3">
        {t.reports.map((r) => (
          <li key={r.id} className="rounded-[10px] bg-black/30 px-3 py-2.5 text-sm text-white/70">
            <p>
              <span className="font-medium text-white">{REASONS[r.reason] ?? r.reason}</span>{' '}
              <span className="text-xs text-white/35">
                {r.reporter_handle ? `from @${r.reporter_handle}` : 'from somebody without a profile'} · {when(r.created_at)}
              </span>
            </p>
            {r.note && <p className="mt-1 whitespace-pre-wrap break-words">{r.note}</p>}
            {r.messages.length > 0 && (
              <ul className="mt-2 space-y-1 border-l border-white/10 pl-3 text-xs">
                {r.messages.map((m, i) => (
                  <li key={i} className="whitespace-pre-wrap break-words">
                    <span className="text-white/35">
                      {m.mine ? `@${r.reporter_handle || 'reporter'}` : name} · {when(m.sent_at)}
                    </span>
                    <br />
                    {m.text}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </article>
  )
}
