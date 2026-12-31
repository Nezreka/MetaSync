import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ReportRow, Sql } from '../src/lib/reports.ts'

// reports.ts is pure — it is handed its database.
const { allowAgain, dismissReports, groupReports, removeReported } = await import('../src/lib/reports.ts')

/** Notes every statement, and answers a SELECT or DELETE by its table. */
function fakeDb(answers: Record<string, unknown[]>) {
  const said: { sql: string; values: unknown[] }[] = []
  const note = (query: TemplateStringsArray, values: unknown[]) => {
    const sql = query.join('?').replace(/\s+/g, ' ').trim()
    said.push({ sql, values })
    return sql
  }
  const db: Sql = {
    async $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T> {
      const sql = note(query, values)
      const table = Object.keys(answers).find((t) => sql.includes(`FROM ${t}`))
      return (table ? answers[table] : []) as T
    },
    async $executeRaw(query: TemplateStringsArray, ...values: unknown[]) {
      note(query, values)
      return 1
    },
  }
  return { db, said }
}

const row = (id: string, target: string, more: Partial<ReportRow> = {}): ReportRow => ({
  id,
  kind: 'profile',
  reason: 'spam',
  note: '',
  target_id: target,
  target_publisher_key_id: 'key-1',
  snapshot: { handle: target },
  messages: [],
  reporter_handle: 'me',
  created_at: new Date(),
  ...more,
})

test('one card per profile or playlist, child safety first, then the most reported', () => {
  const cards = groupReports([
    row('1', 'bob'),
    row('2', 'list', { kind: 'playlist' }),
    row('3', 'list', { kind: 'playlist' }),
    row('4', 'eve', { reason: 'child_safety' }),
    row('5', 'bob', { kind: 'messages' }),
    row('6', 'list', { kind: 'playlist' }),
  ])
  assert.deepEqual(
    cards.map((c) => [c.thing, c.targetId, c.reports.map((r) => r.id).join('')]),
    [
      ['profile', 'eve', '4'],
      ['playlist', 'list', '236'],
      ['profile', 'bob', '15'],
    ]
  )
})

test('a removed profile is locked, deleted, kept down, and its name reserved', async () => {
  const { db, said } = fakeDb({
    social_reports: [{ kind: 'messages', target_id: 'p1', target_publisher_key_id: 'key-1' }],
    social_profiles: [{ owner_public_key: 'OWNER', handle: 'bob' }],
  })
  assert.equal(await removeReported(db, 'r1'), true)
  const order = ['pg_advisory_xact_lock', 'DELETE FROM social_profiles', 'INTO social_takedowns', 'INTO social_handle_holds', 'UPDATE social_reports']
  const at = order.map((part) => said.findIndex((s) => s.sql.includes(part)))
  assert.ok(at.every((n, i) => n > (at[i - 1] ?? 0)), JSON.stringify(at))
  assert.deepEqual(said[at[0]!]!.values, ['key-1'])
  assert.deepEqual(said[at[2]!]!.values, ['profile:OWNER', 'profile', '@bob'])
  assert.deepEqual(said[at[4]!]!.values, ['p1'])
})

test('a removed playlist is kept down under its publisher and key', async () => {
  const { db, said } = fakeDb({
    social_reports: [{ kind: 'playlist', target_id: 'c1', target_publisher_key_id: 'key-1' }],
    catalog_playlists: [{ publisher_key_id: 'key-1', entry_key: 'pl-1', name: 'Rude' }],
  })
  await removeReported(db, 'r1')
  assert.ok(said.some((s) => s.sql.includes('social_takedowns') && s.values[0] === 'playlist:key-1:pl-1'))
  assert.ok(!said.some((s) => s.sql.includes('social_profiles')))
})

test('already gone, or already answered', async () => {
  const gone = fakeDb({ social_reports: [{ kind: 'profile', target_id: 'p1', target_publisher_key_id: 'k' }] })
  assert.equal(await removeReported(gone.db, 'r1'), true)
  assert.ok(!gone.said.some((s) => s.sql.includes('social_takedowns')))
  assert.ok(gone.said.some((s) => s.sql.startsWith('UPDATE social_reports')))
  const answered = fakeDb({})
  assert.equal(await removeReported(answered.db, 'r1'), false)
  assert.equal(answered.said.length, 1)
})

test('dismissing closes only what was on the page, allowing again deletes the note', async () => {
  const { db, said } = fakeDb({})
  await dismissReports(db, ['r1', 'r2'])
  assert.deepEqual(said.map((s) => s.values), [['r1'], ['r2']])
  await allowAgain(db, 'profile:OWNER')
  assert.deepEqual(said[2]!.values, ['profile:OWNER'])
})
