/**
 * What people report about each other, and taking it down (SIN
 * migration 0020). The only part of the SIN side the portal reads: no
 * signals, no messages except the ones a reporter ticked. Plain SQL on
 * purpose, the Prisma schema claims no SIN table (see its header).
 */

/** The bit of a Prisma client these queries need; a test brings its own. */
export interface Sql {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<T>
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): PromiseLike<number>
}

export interface ReportRow {
  id: string
  kind: string
  reason: string
  note: string
  target_id: string
  target_publisher_key_id: string
  snapshot: Record<string, unknown>
  messages: { mine: boolean; text: string; sent_at: string }[]
  reporter_handle: string
  created_at: Date
}

/** Everything open about one profile or playlist, on one card. */
export interface ReportedThing {
  targetId: string
  thing: 'profile' | 'playlist'
  publisherKeyId: string
  /** how it looked when it was first reported */
  snapshot: Record<string, unknown>
  reports: ReportRow[]
}

export interface Takedown {
  key: string
  kind: string
  label: string
  created_at: Date
}

export const REASONS: Record<string, string> = {
  spam: 'Spam or scam',
  harassment: 'Harassment or threats',
  hate: 'Hate',
  sexual: 'Sexual content',
  violence: 'Violence',
  child_safety: 'Child safety',
  impersonation: 'Pretends to be someone else',
  copyright: 'Not theirs to share',
  other: 'Something else',
}

/** How long a removed profile's name stays reserved, like a deleted
 *  one's (src/sin/logic.ts HANDLE_HOLD_DAYS). */
const HANDLE_HOLD_DAYS = 90

export async function openReports(db: Sql): Promise<ReportRow[]> {
  return db.$queryRaw<ReportRow[]>`
    SELECT id, kind, reason, note, target_id, target_publisher_key_id,
           snapshot, messages, reporter_handle, created_at
    FROM social_reports WHERE status = 'open' ORDER BY created_at LIMIT 200`
}

export async function takedowns(db: Sql): Promise<Takedown[]> {
  return db.$queryRaw<Takedown[]>`
    SELECT key, kind, label, created_at FROM social_takedowns
    ORDER BY created_at DESC LIMIT 200`
}

/** Child safety first, then what most people reported, then the oldest. */
export function groupReports(rows: ReportRow[]): ReportedThing[] {
  const things = new Map<string, ReportedThing>()
  for (const row of rows) {
    const thing = row.kind === 'playlist' ? 'playlist' : 'profile'
    const key = `${thing}:${row.target_id}`
    const known = things.get(key)
    if (known) known.reports.push(row)
    else
      things.set(key, {
        targetId: row.target_id,
        thing,
        publisherKeyId: row.target_publisher_key_id,
        snapshot: row.snapshot ?? {},
        reports: [row],
      })
  }
  const urgent = (t: ReportedThing) => (t.reports.some((r) => r.reason === 'child_safety') ? 1 : 0)
  return [...things.values()].sort(
    (a, b) => urgent(b) - urgent(a) || b.reports.length - a.reports.length
  )
}

/**
 * Take the reported profile or playlist down and keep it down. Run it
 * inside one transaction: SoulSync publishes by itself, and the lock is
 * the one SIN's publish routes take, so nothing slips in between the
 * delete and the note that it may not come back. Friends, messages and
 * what's playing go with a profile (the tables cascade).
 */
export async function removeReported(db: Sql, reportId: string): Promise<boolean> {
  const [report] = await db.$queryRaw<{ kind: string; target_id: string; target_publisher_key_id: string }[]>`
    SELECT kind, target_id, target_publisher_key_id FROM social_reports
    WHERE id = ${reportId} AND status = 'open'`
  if (!report) return false
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${report.target_publisher_key_id}))`
  if (report.kind === 'playlist') {
    const [gone] = await db.$queryRaw<{ publisher_key_id: string; entry_key: string; name: string }[]>`
      DELETE FROM catalog_playlists WHERE id = ${report.target_id}
      RETURNING publisher_key_id, entry_key, name`
    if (gone) await keepDown(db, 'playlist', `playlist:${gone.publisher_key_id}:${gone.entry_key}`, gone.name)
  } else {
    const [gone] = await db.$queryRaw<{ owner_public_key: string; handle: string }[]>`
      DELETE FROM social_profiles WHERE id = ${report.target_id}
      RETURNING owner_public_key, handle`
    if (gone) {
      await keepDown(db, 'profile', `profile:${gone.owner_public_key}`, `@${gone.handle}`)
      // nobody else picks up the name meanwhile
      const until = new Date(Date.now() + HANDLE_HOLD_DAYS * 86_400_000)
      await db.$executeRaw`
        INSERT INTO social_handle_holds (handle, owner_public_key, released_at, expires_at)
        VALUES (${gone.handle}, ${gone.owner_public_key}, now(), ${until})
        ON CONFLICT (handle) DO UPDATE SET owner_public_key = EXCLUDED.owner_public_key,
          released_at = EXCLUDED.released_at, expires_at = EXCLUDED.expires_at`
    }
  }
  await db.$executeRaw`
    UPDATE social_reports SET status = 'removed', resolved_at = now()
    WHERE target_id = ${report.target_id} AND status = 'open'`
  return true
}

async function keepDown(db: Sql, kind: string, key: string, label: string): Promise<void> {
  await db.$executeRaw`
    INSERT INTO social_takedowns (key, kind, label) VALUES (${key}, ${kind}, ${label})
    ON CONFLICT (key) DO NOTHING`
}

/** Only the reports that were on the page: one that came in meanwhile
 *  has not been read. */
export async function dismissReports(db: Sql, reportIds: string[]): Promise<void> {
  for (const id of reportIds.slice(0, 200))
    await db.$executeRaw`
      UPDATE social_reports SET status = 'dismissed', resolved_at = now()
      WHERE id = ${id} AND status = 'open'`
}

/** It may be published again; SoulSync does that by itself within a day. */
export async function allowAgain(db: Sql, key: string): Promise<void> {
  await db.$executeRaw`DELETE FROM social_takedowns WHERE key = ${key}`
}
