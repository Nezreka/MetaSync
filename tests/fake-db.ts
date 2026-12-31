/**
 * In-memory fake SIN database shared by the route suites. It implements
 * the exact drizzle chains the routes use — portal select by hash AND
 * by id, the pending-binding UPDATE, the throttled last_used_at touch,
 * nonce insert/delete, the count-on-arrival report path (report_tokens
 * claim + additive aggregate_counts upserts inside a transaction), the
 * aggregation pass (raw drain, publish >= k, token prune), and the
 * playlist/aggregate reads — inferring each query's meaning from the
 * table and the bound parameter values, never from SQL text.
 *
 * The revocation sync's concurrency primitives are emulated too:
 * db.execute() recognizes the pg_advisory_xact_lock statement (the
 * one place SQL text IS the meaning) and models it as an async mutex
 * released when the holding transaction() call ends — the same
 * serialization the production statement provides across isolates.
 * The catalog publish cap takes the same statement (keyed by
 * hashtext(publisherKeyId) in production); the fake keys its
 * mutexes by the same hashtext argument, so distinct keys never
 * block each other (a transaction may hold a publisher lock and a
 * handle lock at once, as the social flows do) while same-key
 * acquisitions serialize exactly like production.
 * The mutex is faithful for interleavings driven through the fake's
 * await points; rollback is NOT modeled (a throwing transaction
 * leaves its writes in place — pre-existing limitation, and the
 * routes under test never rely on rollback). Portal-read hooks let
 * a test pause or mutate state around the sync's own portal_keys
 * select (the exchange's key lookup goes through limit() and never
 * consumes them).
 * Not a test file itself (no *.test.ts suffix).
 */
import {
  aggregateCounts as aggregateCountsTable,
  aggregates as aggregatesTable,
  canonicalPlaylists as playlistsTable,
  catalogPlaylists as catalogTable,
  metaRevocationState as revocationStateTable,
  metaRevokedNodes as revokedNodesTable,
  metaSeenBindings as seenBindingsTable,
  portalKeys as portalKeysTable,
  rawReports as rawReportsTable,
  reportPopulations as populationsTable,
  reportTokens as reportTokensTable,
  sinRequestNonces as noncesTable,
  socialBaselines as socialBaselinesTable,
  socialFriendships as socialFriendshipsTable,
  socialHandleHolds as socialHoldsTable,
  socialMessages as socialMessagesTable,
  socialPresence as socialPresenceTable,
  socialProfiles as socialProfilesTable,
  socialReports as socialReportsTable,
  socialTakedowns as socialTakedownsTable,
  socialRequestNonces as socialNoncesTable,
} from "../src/sin/schema.ts";

/** Collect the Param values of a drizzle SQL condition, in order. */
export function sqlParams(cond: unknown, out: unknown[] = []): unknown[] {
  if (!cond || typeof cond !== "object") return out;
  const obj = cond as Record<string, unknown>;
  if (obj.constructor?.name === "Param") {
    out.push(obj.value);
    return out;
  }
  if (Array.isArray(cond)) {
    for (const c of cond) sqlParams(c, out);
    return out;
  }
  if (obj.constructor?.name === "SQL" && Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) sqlParams(c, out);
  }
  return out;
}

/** Collect the BARE string values inside a drizzle SQL object's
 *  queryChunks (recursively). Some operators in this drizzle version
 *  (ilike) carry their value as a bare string chunk rather than a
 *  Param, so sqlParams misses them; StringChunk text (the SQL
 *  keywords between values) is an object, not a bare string, and is
 *  not collected. */
export function sqlRawStrings(cond: unknown, out: string[] = []): string[] {
  if (!cond || typeof cond !== "object") return out;
  const obj = cond as Record<string, unknown>;
  if (obj.constructor?.name === "SQL" && Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) {
      if (typeof c === "string") out.push(c);
      else sqlRawStrings(c, out);
    }
  }
  return out;
}

/** Join the string chunks of a drizzle SQL object (StringChunk
 *  values, in order) — used by execute() to recognize the advisory
 *  lock statement. Parameters contribute no text. */
export function sqlText(query: unknown, out: string[] = []): string {
  if (!query || typeof query !== "object") return out.join("");
  const obj = query as Record<string, unknown>;
  if (obj.constructor?.name === "StringChunk" && Array.isArray(obj.value)) {
    out.push((obj.value as string[]).join(""));
    return out.join("");
  }
  if (obj.constructor?.name === "SQL" && Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) sqlText(c, out);
  }
  return out.join("");
}

export interface PortalRow {
  id: string;
  userId: string;
  keyHash: string;
  keyPrefix: string;
  label: string;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
  boundNodeId: string | null;
  boundNodePublicKey: string | null;
  boundAt: Date | null;
  pendingNodeId: string | null;
  pendingNodePublicKey: string | null;
  pendingRequestedAt: Date | null;
}

export interface RawRow {
  week: string;
  tokenHash: string;
  signal: string;
  mbid: string;
  receivedAt: Date;
}

export interface CountRow {
  week: string;
  signal: string;
  mbid: string;
  nodeCount: number;
}

export interface PlaylistRow {
  week: string;
  key: string;
  name: string;
  tracks: unknown[];
  publishedAt: Date;
}

export interface CatalogRow {
  id: string;
  publisherKeyId: string;
  publisherNodeId: string;
  entryKey: string;
  name: string;
  description: string;
  ownerName: string;
  serverName: string;
  mode: string;
  genres: string[];
  userTags: string[];
  trackCount: number;
  tracks: unknown[];
  searchText: string;
  shareUrl: string;
  publishedAt: Date;
  updatedAt: Date;
}

export interface SocialProfileRow {
  id: string; publisherKeyId: string; publisherNodeId: string; profileKey: string;
  handle: string; displayName: string; bio: string; avatarDataUrl: string; avatarColor: string; templateId: string | null; accent: string | null;
  visibility: string; friendCode: string; showNowPlaying: boolean; showTopPlays: boolean; showPlaylists: boolean;
  ownerPublicKey: string; encPublicKey: string | null; avatarKind: string | null; avatarRecipe: string | null; avatarZone: string | null; statsSnapshot: unknown; playlistEntryKeys: string[]; searchText: string;
  createdAt: Date; updatedAt: Date;
}
export interface SocialMessageRow {
  id: string; senderProfileId: string; recipientProfileId: string;
  ciphertext: string; nonce: string; sizeBytes: number;
  createdAt: Date; deliveredAt: Date | null; expiresAt: Date;
}
export interface SocialHoldRow { handle: string; ownerPublicKey: string; releasedAt: Date; expiresAt: Date; }
export interface SocialPresenceRow {
  profileId: string; trackTitle: string; artistName: string; albumName: string; recordingMbid: string; releaseGroupMbid: string;
  durationMs: number; positionMs: number; paused: boolean; updatedAt: Date;
}
export interface SocialFriendshipRow {
  id: string; lowProfileId: string; highProfileId: string; requesterId: string; status: string; blockedById: string | null;
  createdAt: Date; updatedAt: Date;
}
export interface SocialBaselineRow { key: string; week: string; genreShares: unknown; obscurityBands: unknown; updatedAt: Date; }
export interface SocialReportRow {
  id: string; kind: string; reason: string; note: string;
  targetId: string; targetPublisherKeyId: string; snapshot: Record<string, unknown>;
  messages: { mine: boolean; text: string; sent_at: string }[];
  reporterPublisherKeyId: string; reporterHandle: string;
  status: string; createdAt: Date; resolvedAt: Date | null;
}
export interface SocialNonceRow { nonce: string; publisherKeyId: string; seenAt: Date; }

function socialMatch(row: Record<string, unknown>, params: unknown[]): boolean {
  const strs = params.filter((x): x is string => typeof x === "string" && !(x.startsWith("%") && x.endsWith("%")));
  const vals = new Set(Object.values(row).filter((v) => typeof v === "string"));
  return strs.every((x) => vals.has(x));
}

class FakeQuery {
  private cond: unknown = undefined;
  private fake: FakeSinDb;
  private table: unknown;
  private selection: Record<string, unknown> | undefined;
  constructor(
    fake: FakeSinDb,
    table: unknown,
    selection: Record<string, unknown> | undefined,
  ) {
    this.fake = fake;
    this.table = table;
    this.selection = selection;
  }
  where(cond: unknown) {
    this.cond = cond;
    return this;
  }
  orderBy() {
    return this;
  }
  limit(n: number) {
    // A paged thenable: awaiting it resolves the first n rows
    // (bypassing run(), exactly as before — the exchange's portal
    // lookup relies on never consuming the sync's read hooks), and
    // .offset(m) resolves rows[m, m+n) for SQL LIMIT/OFFSET chains
    // like the catalog search page query.
    const self = this;
    return {
      offset(m: number) {
        return Promise.resolve(self.rows().slice(m, m + n));
      },
      then(
        onFulfilled?: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        return Promise.resolve(self.rows().slice(0, n)).then(
          onFulfilled,
          onRejected,
        );
      },
    };
  }
  offset(n: number) {
    return Promise.resolve(this.rows().slice(n));
  }
  then(
    onFulfilled?: (value: unknown[]) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) {
    return this.run().then(onFulfilled, onRejected);
  }
  private async run(): Promise<Record<string, unknown>[]> {
    if (this.table !== portalKeysTable) return this.rows();
    // The sync's own portal_keys select is the one directly-awaited
    // portal read; tests arm one-shot hooks around it to drive
    // interleavings (mutate bindings between the exchange's key
    // lookup and the sync's read, or pause a sync mid-attempt with
    // its snapshot already captured). The exchange's lookup goes
    // through limit() → rows() and never consumes a hook.
    const before = this.fake.beforePortalReadHooks.shift();
    if (before) await before();
    const rows = this.rows();
    const after = this.fake.afterPortalReadHooks.shift();
    if (after) await after();
    return rows;
  }
  private rows(): Record<string, unknown>[] {
    const params = sqlParams(this.cond);
    if (this.table === portalKeysTable) {
      return this.fake.portalRows
        .filter(
          (r) =>
            params.length === 0 ||
            params.some((p) => p === r.keyHash || p === r.id),
        )
        .map((r) => ({ ...r }));
    }
    if (this.table === reportTokensTable) {
      // where(inArray(week, [...])): one row per claimed token.
      return [...this.fake.reportTokens]
        .map((k) => ({ week: k.split("|")[0] }))
        .filter((r) => params.length === 0 || params.includes(r.week));
    }
    if (this.table === populationsTable) {
      // where(eq(week, w)) or where(inArray(week, [...])).
      return this.fake.populationRows
        .filter((r) => params.length === 0 || params.includes(r.week))
        .map((r) => ({ ...r }));
    }
    if (this.table === aggregateCountsTable) {
      // where(gte(nodeCount, k)) optionally and(eq(week, w), ...).
      const k = params.find((p) => typeof p === "number") as number | undefined;
      const week = params.find((p) => typeof p === "string") as string | undefined;
      return this.fake.countRows
        .filter((r) => (k === undefined || r.nodeCount >= k) && (week === undefined || r.week === week))
        .map((r) => ({ ...r }));
    }
    if (this.table === aggregatesTable) {
      if (this.selection && "latest" in this.selection) {
        const weeks = this.fake.aggregateRows.map((r) => r.week as string);
        return [{ latest: weeks.length ? weeks.sort().at(-1)! : null }];
      }
      if (this.selection && "week" in this.selection) {
        const weeks = [
          ...new Set(this.fake.aggregateRows.map((r) => r.week as string)),
        ];
        return weeks
          .filter((w) => params.length === 0 || (params[0] as string) > w)
          .sort()
          .reverse()
          .map((week) => ({ week }));
      }
      return this.fake.aggregateRows
        .filter((r) => params.length === 0 || params.includes(r.week))
        .map((r) => ({ ...r }));
    }
    if (this.table === playlistsTable) {
      return this.fake.playlistRows.map((r) => ({ ...r }));
    }
    if (this.table === catalogTable) {
      // Two where shapes: the publisher lookup
      // and(eq(publisherKeyId), eq(entryKey)) — exact string params,
      // each must equal the row's publisher or entry key — and search:
      // and(or(ilike(name), ilike(ownerName), ilike(searchText)),
      // gt(updatedAt, cutoff)) plus a Date cutoff. NOTE: this drizzle
      // version carries an ilike() value as a bare string chunk in the
      // SQL object, not a Param, so sqlParams never sees it; the
      // patterns are collected from the raw string chunks instead.
      // ILIKE here is a literal substring match: the route escapes
      // %, _ and backslash in q, and the fake un-escapes the pattern
      // core the same way Postgres would.
      let rows = this.fake.catalogRows.map((r) => ({ ...r }));
      const params = sqlParams(this.cond);
      const patterns = sqlRawStrings(this.cond).filter(
        (p) => p.startsWith("%") && p.endsWith("%"),
      );
      const cutoff = params.find((p) => p instanceof Date) as Date | undefined;
      if (patterns.length > 0) {
        const needle = patterns[0]!
          .slice(1, -1)
          .replace(/\\(.)/g, "$1")
          .toLowerCase();
        rows = rows.filter(
          (r) =>
            r.name.toLowerCase().includes(needle) ||
            r.ownerName.toLowerCase().includes(needle) ||
            r.searchText.includes(needle),
        );
      }
      if (cutoff) rows = rows.filter((r) => r.updatedAt > cutoff);
      // The genre/tag filters are sql`exists (select 1 from
      // jsonb_array_elements_text(genres|user_tags) as
      // genre_elem|usertag_elem ... lower(...) = $needle)` conditions:
      // the alias names survive in the SQL text chunks, and the
      // needles ride as bare string chunks (like the ilike values —
      // see sqlRawStrings) AFTER the three identical ilike patterns
      // (name, owner_name, search_text), in condition order (genre
      // first, then tag — the order searchCatalog pushes them).
      // Emulated as a case-insensitive EXACT tag match.
      const condText = sqlText(this.cond);
      const hasJsonbFilter = condText.includes("jsonb_array_elements_text");
      if (hasJsonbFilter) {
        const kinds: ("genres" | "userTags")[] = [];
        if (condText.includes("genre_elem")) kinds.push("genres");
        if (condText.includes("usertag_elem")) kinds.push("userTags");
        const needles = sqlRawStrings(this.cond).slice(3);
        kinds.forEach((kind, i) => {
          const needle = (needles[i] ?? "").toLowerCase();
          rows = rows.filter((r) =>
            (r[kind] ?? []).some((t) => t.toLowerCase() === needle),
          );
        });
      }
      const exact = hasJsonbFilter
        ? []
        : params.filter(
            (p): p is string =>
              typeof p === "string" &&
              !(p.startsWith("%") && p.endsWith("%")),
          );
      if (exact.length > 0) {
        rows = rows.filter((r) =>
          exact.every((p) => p === r.publisherKeyId || p === r.entryKey || p === r.id),
        );
      }
      // The catalog count query (select({total: count()})): answer
      // with the number of matching rows, before any pagination.
      if (this.selection && "total" in this.selection) {
        return [{ total: rows.length } as unknown as Record<string, unknown>];
      }
      // Search orders by updated_at DESC, id DESC (the M5 tiebreak);
      // the fake applies that ordering for every catalog read, which
      // is harmless for the exact publisher lookup (at most one row).
      rows.sort(
        (a, b) =>
          b.updatedAt.getTime() - a.updatedAt.getTime() ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
      return rows;
    }
    if (this.table === revocationStateTable) {
      // One-shot stale snapshot, when armed by a test: simulates a
      // concurrent sync that read the state row before another sync
      // advanced it (the seq race the CAS advance defends against).
      const stale = this.fake.staleRevocationStateReads.shift();
      if (stale !== undefined) return stale ? [{ ...stale }] : [];
      return this.fake.revocationState
        ? [{ ...this.fake.revocationState }]
        : [];
    }
    if (this.table === seenBindingsTable) {
      return this.fake.seenBindingRows.map((r) => ({ ...r }));
    }
    if (this.table === revokedNodesTable) {
      return this.fake.revokedNodeRows.map((r) => ({ ...r }));
    }
    if (this.table === socialProfilesTable) {
      let rows: Record<string, unknown>[] = this.fake.socialProfileRows.map((r) => ({ ...r }));
      const params = sqlParams(this.cond);
      const patterns = sqlRawStrings(this.cond).filter((x) => x.startsWith("%") && x.endsWith("%"));
      const cutoff = params.find((x) => x instanceof Date) as Date | undefined;
      if (patterns.length > 0) {
        const needle = patterns[0]!.slice(1, -1).replace(/\\(.)/g, "$1").toLowerCase();
        rows = rows.filter((r) => String(r.searchText).includes(needle) || String(r.handle).toLowerCase().includes(needle) || String(r.displayName).toLowerCase().includes(needle));
      }
      if (cutoff) rows = rows.filter((r) => (r.updatedAt as Date) > cutoff);
      const vis = params.find((x) => x === "public" || x === "code_only" || x === "friends_only") as string | undefined;
      if (vis && patterns.length > 0) rows = rows.filter((r) => r.visibility === vis);
      else if (params.some((x) => typeof x === "string")) {
        // exact lookups (publisher+key, handle, code, id, owner key, publisher-only)
        const rest = params.filter((x) => x !== vis);
        rows = rows.filter((r) => socialMatch(r, rest));
      }
      if (this.selection && "total" in this.selection) return [{ total: rows.length } as unknown as Record<string, unknown>];
      rows.sort((a, b) => (b.updatedAt as Date).getTime() - (a.updatedAt as Date).getTime() || (String(a.id) < String(b.id) ? 1 : -1));
      return rows;
    }
    if (this.table === socialHoldsTable) {
      const params = sqlParams(this.cond);
      return this.fake.socialHoldRows.filter((r) => params.length === 0 || socialMatch(r as unknown as Record<string, unknown>, params)).map((r) => ({ ...r }));
    }
    if (this.table === socialPresenceTable) {
      const params = sqlParams(this.cond);
      return this.fake.socialPresenceRows.filter((r) => params.length === 0 || socialMatch(r as unknown as Record<string, unknown>, params)).map((r) => ({ ...r }));
    }
    if (this.table === socialFriendshipsTable) {
      const params = sqlParams(this.cond);
      const strs = [...new Set(params.filter((x): x is string => typeof x === "string"))];
      return this.fake.socialFriendshipRows.filter((r) => {
        if (strs.length === 0) return true;
        const vals = new Set([r.id, r.lowProfileId, r.highProfileId, r.requesterId, r.status, r.blockedById]);
        return strs.every((x) => vals.has(x));
      }).map((r) => ({ ...r }));
    }
    if (this.table === socialBaselinesTable) {
      const params = sqlParams(this.cond);
      return this.fake.socialBaselineRows.filter((r) => params.length === 0 || socialMatch(r as unknown as Record<string, unknown>, params)).map((r) => ({ ...r }));
    }
    if (this.table === socialNoncesTable) {
      const params = sqlParams(this.cond);
      return this.fake.socialNonceRows.filter((r) => params.length === 0 || socialMatch(r as unknown as Record<string, unknown>, params)).map((r) => ({ ...r }));
    }
    if (this.table === socialReportsTable) return this.fake.socialReportRows.map((r) => ({ ...r }));
    if (this.table === socialTakedownsTable) {
      const params = sqlParams(this.cond);
      return this.fake.socialTakedownRows.filter((r) => params.includes(r.key)).map((r) => ({ ...r }));
    }
    if (this.table === socialMessagesTable) {
      // Three read shapes, told apart by their params:
      //  - count (queue cap): selection {total}, string params are
      //    the sender and recipient ids; counts UNDELIVERED boxes
      //    queued between them.
      //  - by id (idempotency): one param that is a stored box id.
      //  - poll: one param, the recipient id; undelivered boxes for
      //    that recipient, oldest first (created_at, then id — the
      //    production ORDER BY; insertion order alone would tie-
      //    break wrong when a test backdates a box).
      const params = sqlParams(this.cond);
      const strs = params.filter((x): x is string => typeof x === "string");
      if (this.selection && "total" in this.selection) {
        const n = this.fake.socialMessageRows.filter(
          (r) => r.deliveredAt === null && strs.includes(r.senderProfileId) && strs.includes(r.recipientProfileId),
        ).length;
        return [{ total: n } as unknown as Record<string, unknown>];
      }
      if (strs.length === 1 && this.fake.socialMessageRows.some((r) => r.id === strs[0])) {
        return this.fake.socialMessageRows.filter((r) => r.id === strs[0]).map((r) => ({ ...r }));
      }
      return this.fake.socialMessageRows
        .filter((r) => r.deliveredAt === null && strs.length > 0 && r.recipientProfileId === strs[0])
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
        .map((r) => ({ ...r }));
    }
    if (this.table === catalogTable) {
      // fallback (social playlist resolution queries by publisher only may reach here if earlier branch missed)
      return [];
    }
    return [];
  }
}

class InsertQuery {
  private mode: "plain" | "nothing" | "update" = "plain";
  private updateSet: Record<string, unknown> | undefined;
  private fake: FakeSinDb;
  private table: unknown;
  private vals: unknown;
  constructor(fake: FakeSinDb, table: unknown, vals: unknown) {
    this.fake = fake;
    this.table = table;
    this.vals = vals;
  }
  onConflictDoNothing() {
    this.mode = "nothing";
    return this;
  }
  onConflictDoUpdate(cfg: { set: Record<string, unknown> }) {
    this.mode = "update";
    this.updateSet = cfg.set;
    return this;
  }
  returning() {
    return Promise.resolve(this.execute());
  }
  then(
    onFulfilled?: (value: unknown[]) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) {
    return Promise.resolve(this.execute()).then(onFulfilled, onRejected);
  }
  private execute(): Record<string, unknown>[] {
    const fake = this.fake;
    const rows = (Array.isArray(this.vals) ? this.vals : [this.vals]) as Record<string, unknown>[];
    if (this.table === reportTokensTable) {
      const inserted: Record<string, unknown>[] = [];
      for (const v of rows) {
        const k = `${v.week}|${v.tokenHash}`;
        if (fake.reportTokens.has(k)) continue;
        fake.reportTokens.add(k);
        inserted.push({ week: v.week });
      }
      return inserted;
    }
    if (this.table === populationsTable) {
      // Production upserts reports + 1, churn_optin + (0 or 1).
      for (const v of rows as unknown as PopulationRow[]) {
        const existing = fake.populationRows.find((r) => r.week === v.week);
        if (existing) {
          existing.reports += v.reports;
          existing.churnOptin += v.churnOptin;
        } else fake.populationRows.push({ ...v });
      }
      return [];
    }
    if (this.table === aggregateCountsTable) {
      // Production upserts with node_count = node_count + excluded.node_count.
      for (const v of rows as unknown as CountRow[]) {
        const existing = fake.countRows.find(
          (r) => r.week === v.week && r.signal === v.signal && r.mbid === v.mbid,
        );
        if (existing) existing.nodeCount += v.nodeCount;
        else fake.countRows.push({ ...v });
      }
      return [];
    }
    if (this.table === rawReportsTable) {
      const inserted: Record<string, unknown>[] = [];
      for (const row of rows as unknown as RawRow[]) {
        const dupe = fake.rawRows.some(
          (r) =>
            r.tokenHash === row.tokenHash &&
            r.week === row.week &&
            r.signal === row.signal &&
            r.mbid === row.mbid,
        );
        if (!dupe) {
          fake.rawRows.push({ ...row, receivedAt: row.receivedAt ?? new Date() });
          inserted.push({ id: `raw-${fake.rawRows.length}` });
        }
      }
      return inserted;
    }
    if (this.table === noncesTable) {
      const v = rows[0] as { nodeId: string; nonceHash: string; expiresAt: Date };
      const k = `${v.nodeId}|${v.nonceHash}`;
      if (fake.nonceRows.has(k)) return [];
      fake.nonceRows.set(k, { ...v });
      return [{ nodeId: v.nodeId }];
    }
    if (this.table === aggregatesTable) {
      // Production inserts chunked arrays with excluded.* conflict updates.
      for (const v of rows) {
        const k = `${v.week}|${v.signal}|${v.mbid}`;
        const existing = fake.aggregateRows.find(
          (r) => `${r.week}|${r.signal}|${r.mbid}` === k,
        );
        if (existing) {
          existing.nodeCount = v.nodeCount;
          existing.computedAt = v.computedAt;
        } else fake.aggregateRows.push({ ...v });
      }
      return [];
    }
    if (this.table === playlistsTable) {
      const v = rows[0] as unknown as PlaylistRow;
      const existing = fake.playlistRows.find(
        (r) => r.week === v.week && r.key === v.key,
      );
      if (existing && this.updateSet) Object.assign(existing, this.updateSet);
      else if (!existing) fake.playlistRows.push({ ...v });
      return [];
    }
    if (this.table === catalogTable) {
      // Upsert on (publisherKeyId, entryKey), like the playlists chain.
      const v = rows[0] as unknown as CatalogRow;
      const existing = fake.catalogRows.find(
        (r) => r.publisherKeyId === v.publisherKeyId && r.entryKey === v.entryKey,
      );
      if (existing && this.updateSet) Object.assign(existing, this.updateSet);
      else if (!existing) fake.catalogRows.push({ ...v });
      return [{ ...(existing ?? v) }];
    }
    if (this.table === revocationStateTable) {
      // Singleton row: insert only when absent (onConflictDoNothing).
      if (!fake.revocationState) {
        fake.revocationState = { ...(rows[0] as unknown as RevocationStateRow) };
      }
      return [];
    }
    if (this.table === seenBindingsTable) {
      if (fake.failSeenBindingInserts) {
        // Armed by a test: every meta_seen_bindings insert fails,
        // as a database error would surface to the awaiting caller.
        throw new Error("fake: meta_seen_bindings insert failed (armed)");
      }
      for (const v of rows as unknown as SeenBindingRow[]) {
        if (!fake.seenBindingRows.some((r) => r.nodeId === v.nodeId)) {
          fake.seenBindingRows.push({ ...v });
        }
      }
      return [];
    }
    if (this.table === revokedNodesTable) {
      for (const v of rows as unknown as { nodeId: string }[]) {
        if (!fake.revokedNodeRows.some((r) => r.nodeId === v.nodeId)) {
          fake.revokedNodeRows.push({ nodeId: v.nodeId });
        }
      }
      return [];
    }
    if (this.table === socialProfilesTable) {
      const v = rows[0] as unknown as SocialProfileRow;
      const existing = fake.socialProfileRows.find((r) => r.publisherKeyId === v.publisherKeyId && r.profileKey === v.profileKey);
      if (existing && this.updateSet) { Object.assign(existing, this.updateSet); return [{ ...existing }]; }
      if (!existing) {
        // Model the real schema's unique indexes: Postgres would raise
        // 23505 here, and routes map it to a clean 409.
        for (const [field, constraint] of [["handle", "social_profiles_handle_uq"], ["friendCode", "social_profiles_friend_code_uq"], ["ownerPublicKey", "social_profiles_owner_pubkey_uq"]] as const) {
          if (fake.socialProfileRows.some((r) => r[field] === v[field])) {
            throw Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), { code: "23505", constraint });
          }
        }
        fake.socialProfileRows.push({ ...v });
      }
      return [{ ...(existing ?? v) }];
    }
    if (this.table === socialHoldsTable) {
      const v = rows[0] as unknown as SocialHoldRow;
      const existing = fake.socialHoldRows.find((r) => r.handle === v.handle);
      if (existing && this.updateSet) Object.assign(existing, this.updateSet);
      else if (!existing) fake.socialHoldRows.push({ ...v });
      return [];
    }
    if (this.table === socialPresenceTable) {
      const v = rows[0] as unknown as SocialPresenceRow;
      const existing = fake.socialPresenceRows.find((r) => r.profileId === v.profileId);
      if (existing && this.updateSet) Object.assign(existing, this.updateSet);
      else if (!existing) fake.socialPresenceRows.push({ ...v });
      return [{ ...(existing ?? v) }];
    }
    if (this.table === socialFriendshipsTable) {
      for (const v of rows as unknown as SocialFriendshipRow[]) {
        if (fake.socialFriendshipRows.some((r) => r.lowProfileId === v.lowProfileId && r.highProfileId === v.highProfileId)) {
          throw Object.assign(new Error('duplicate key value violates unique constraint "social_friendships_pair_uq"'), { code: "23505", constraint: "social_friendships_pair_uq" });
        }
        fake.socialFriendshipRows.push({ ...v });
      }
      return rows;
    }
    if (this.table === socialBaselinesTable) {
      const v = rows[0] as unknown as SocialBaselineRow;
      const existing = fake.socialBaselineRows.find((r) => r.key === v.key);
      if (existing && this.updateSet) Object.assign(existing, this.updateSet);
      else if (!existing) fake.socialBaselineRows.push({ ...v });
      return [];
    }
    if (this.table === socialNoncesTable) {
      const v = rows[0] as unknown as SocialNonceRow;
      if (fake.socialNonceRows.some((r) => r.nonce === v.nonce)) return [];
      fake.socialNonceRows.push({ ...v });
      return [{ ...v }];
    }
    if (this.table === socialReportsTable) {
      // the partial unique index: one OPEN report per reporter and thing
      const v = rows[0] as unknown as SocialReportRow;
      if (fake.socialReportRows.some((r) => r.status === "open" && r.reporterPublisherKeyId === v.reporterPublisherKeyId && r.kind === v.kind && r.targetId === v.targetId)) return [];
      fake.socialReportRows.push({ ...v });
      return [{ ...v }];
    }
    if (this.table === socialMessagesTable) {
      // Insert-or-nothing on the client id (the route's idempotency
      // door): a duplicate id inserts nothing and returns no rows,
      // exactly like onConflictDoNothing against the real PK.
      const v = rows[0] as unknown as SocialMessageRow;
      if (fake.socialMessageRows.some((r) => r.id === v.id)) return [];
      fake.socialMessageRows.push({ ...v });
      return [{ ...v }];
    }
    // indexPublications and anything else: accept and forget.
    return [];
  }
}

export interface PopulationRow {
  week: string;
  reports: number;
  churnOptin: number;
}

export interface RevocationStateRow {
  issuer: string;
  seq: number;
  issuedAt: number;
  keysHash: string;
}

export interface SeenBindingRow {
  nodeId: string;
  keyId: string;
}

export class FakeSinDb {
  portalRows: PortalRow[];
  rawRows: RawRow[] = [];
  reportTokens = new Set<string>();
  countRows: CountRow[] = [];
  populationRows: PopulationRow[] = [];
  aggregateRows: Record<string, unknown>[] = [];
  playlistRows: PlaylistRow[] = [];
  catalogRows: CatalogRow[] = [];
  revocationState: RevocationStateRow | null = null;
  /** One-shot stale snapshots for meta_revocation_state reads:
   *  each queued entry is returned (instead of the live row) by the
   *  next state select, then consumed. Simulates a racing sync's
   *  pre-advance read. */
  staleRevocationStateReads: (RevocationStateRow | null)[] = [];
  seenBindingRows: SeenBindingRow[] = [];
  revokedNodeRows: { nodeId: string }[] = [];
  nonceRows = new Map<string, { nodeId: string; nonceHash: string; expiresAt: Date }>();
  socialProfileRows: SocialProfileRow[] = [];
  socialHoldRows: SocialHoldRow[] = [];
  socialPresenceRows: SocialPresenceRow[] = [];
  socialFriendshipRows: SocialFriendshipRow[] = [];
  socialBaselineRows: SocialBaselineRow[] = [];
  socialNonceRows: SocialNonceRow[] = [];
  socialReportRows: SocialReportRow[] = [];
  socialTakedownRows: { key: string; kind: string; label: string; createdAt: Date }[] = [];
  socialMessageRows: SocialMessageRow[] = [];
  touchAttempts = 0;
  touchApplied = 0;
  transactions = 0;
  /** One-shot hooks around the sync's portal_keys select (see
   *  FakeQuery.run): `before` hooks are awaited BEFORE the rows are
   *  computed (arm one to change what the sync's read will see);
   *  `after` hooks are awaited AFTER the rows are captured but
   *  before they are returned (arm one to pause a sync holding a
   *  snapshot while the world moves on). */
  beforePortalReadHooks: (() => Promise<void>)[] = [];
  afterPortalReadHooks: (() => Promise<void>)[] = [];
  /** When true, meta_seen_bindings inserts throw (armed by a test). */
  failSeenBindingInserts = false;
  /** Advisory-lock acquisitions so far (see execute()). */
  advisoryLockAcquisitions = 0;
  private advisoryLockTails = new Map<string, Promise<void>>();
  private advisoryLockReleases: (() => void)[] = [];

  constructor(rows: PortalRow[] = []) {
    this.portalRows = rows;
  }

  /** Runs the callback against this same fake (no rollback: a
   *  throwing transaction leaves its writes in place — the routes
   *  under test never rely on rollback). If the callback acquired
   *  the advisory lock (execute()), it is released when this call
   *  ends, mirroring pg_advisory_xact_lock semantics; a lock already
   *  held at entry belongs to an earlier emulated transaction and is
   *  NOT released here. */
  async transaction<T>(fn: (tx: FakeSinDb) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const heldAtEntry = new Set(this.advisoryLockReleases);
    try {
      return await fn(this);
    } finally {
      // Release every lock acquired during this call (Postgres
      // xact locks end with the transaction). Identity-based, not
      // index-based: a concurrent transaction may release its own
      // locks first, which would shift array positions.
      this.advisoryLockReleases = this.advisoryLockReleases.filter(
        (release) => {
          if (heldAtEntry.has(release)) return true;
          release();
          return false;
        },
      );
    }
  }

  /** Emulates db.execute for the one raw statement the routes
   *  issue: the revocation sync's pg_advisory_xact_lock. Modeled as
   *  an async mutex — a second acquirer waits until the holding
   *  transaction() call ends — which is the cross-isolate
   *  serialization the production statement provides. (Production
   *  only ever executes it inside a transaction; executed outside
   *  one here, the lock would stay held until some later
   *  transaction ends.) Any other statement is a no-op. */
  async execute(query: unknown): Promise<unknown[]> {
    if (sqlText(query).includes("pg_advisory_xact_lock")) {
      // Keyed by the lock's argument, like Postgres: two DIFFERENT
      // keys never block each other, so a transaction may take a
      // publisher lock and then a handle lock (the social
      // create/update flows do exactly that). The argument arrives
      // as a Param (numbers) or a bare string chunk (strings) in
      // this drizzle version, so both extractors feed the key. One
      // infidelity remains: taking the SAME key twice inside one
      // transaction deadlocks here, where Postgres treats it as
      // re-entrant; no route does that.
      const key = [
        ...sqlParams(query).map((v) => String(v)),
        ...sqlRawStrings(query),
      ].join("|");
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const previous = this.advisoryLockTails.get(key) ?? Promise.resolve();
      this.advisoryLockTails.set(
        key,
        previous.then(() => held),
      );
      await previous;
      this.advisoryLockAcquisitions += 1;
      this.advisoryLockReleases.push(release);
    }
    return [];
  }

  select(selection?: Record<string, unknown>) {
    return {
      from: (table: unknown) => new FakeQuery(this, table, selection),
    };
  }

  selectDistinct(selection?: Record<string, unknown>) {
    return this.select(selection);
  }

  insert(table: unknown) {
    return {
      values: (vals: unknown) => new InsertQuery(this, table, vals),
    };
  }

  update(table: unknown) {
    const fake = this;
    return {
      set: (v: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          // The revocation-state caller awaits the update WITH
          // .returning(), so its mutation happens eagerly here.
          // Params [issuer] mean an unconditional update (legacy);
          // params [issuer, expectedSeq, expectedKeysHash] are the
          // CAS advance: it applies only when the stored seq AND
          // hash both still equal the expected snapshot, and
          // reports zero rows otherwise — exactly the production
          // statement's semantics.
          let revocationApplied = false;
          if (table === revocationStateTable && fake.revocationState) {
            const params = sqlParams(cond);
            const expectedSeq =
              params.length >= 3 ? (params[1] as number) : undefined;
            const expectedHash =
              params.length >= 3 ? (params[2] as string) : undefined;
            if (
              expectedSeq === undefined ||
              (expectedSeq === fake.revocationState.seq &&
                expectedHash === fake.revocationState.keysHash)
            ) {
              Object.assign(fake.revocationState, v);
              revocationApplied = true;
            }
          }
          // Social tables: apply eagerly (routes may await with or without .returning())
          let socialUpdated: Record<string, unknown>[] = [];
          if (table === socialProfilesTable) {
            const params = sqlParams(cond);
            const row = fake.socialProfileRows.find((r) => params.some((x) => x === r.id) || (params.length >= 2 && params.includes(r.publisherKeyId) && params.includes(r.profileKey)) || params.includes(r.friendCode));
            if (row) { Object.assign(row, v); socialUpdated = [{ ...row }]; }
          } else if (table === socialFriendshipsTable) {
            const params = sqlParams(cond);
            const row = fake.socialFriendshipRows.find((r) => params.includes(r.id));
            if (row) { Object.assign(row, v); socialUpdated = [{ ...row }]; }
          } else if (table === socialPresenceTable) {
            const params = sqlParams(cond);
            const row = fake.socialPresenceRows.find((r) => params.includes(r.profileId));
            if (row) { Object.assign(row, v); socialUpdated = [{ ...row }]; }
          } else if (table === socialMessagesTable) {
            // The ack: params are the acked ids plus the caller's
            // profile id. Only boxes addressed to the caller and not
            // yet delivered are stamped — the production WHERE
            // (id IN ids AND recipient = caller AND delivered_at IS
            // NULL) in param-membership form.
            const params = sqlParams(cond);
            for (const row of fake.socialMessageRows) {
              if (row.deliveredAt === null && params.includes(row.id) && params.includes(row.recipientProfileId)) {
                Object.assign(row, v);
                socialUpdated.push({ ...row });
              }
            }
          }
          return {
            returning: async () => {
              if (table === socialProfilesTable || table === socialFriendshipsTable || table === socialPresenceTable || table === socialMessagesTable) return socialUpdated;
              if (table === revocationStateTable) {
                return revocationApplied && fake.revocationState
                  ? [{ issuer: fake.revocationState.issuer }]
                  : [];
              }
              if (table !== portalKeysTable) return [];
              const [firstParam, secondParam] = sqlParams(cond);
              if ("pendingNodeId" in v) {
                const row = fake.portalRows.find((r) => r.id === firstParam);
                if (!row) return [];
                row.pendingNodeId = v.pendingNodeId as string;
                row.pendingNodePublicKey = v.pendingNodePublicKey as string;
                row.pendingRequestedAt = v.pendingRequestedAt as Date;
                return [{ id: row.id }];
              }
              if ("lastUsedAt" in v) {
                fake.touchAttempts += 1;
                const threshold = secondParam as Date;
                const row = fake.portalRows.find((r) => r.id === firstParam);
                if (row && (row.lastUsedAt === null || row.lastUsedAt < threshold)) {
                  row.lastUsedAt = v.lastUsedAt as Date;
                  fake.touchApplied += 1;
                  return [{ id: row.id }];
                }
                return [];
              }
              return [];
            },
          };
        },
      }),
    };
  }

  delete(table: unknown) {
    return {
      where: (cond: unknown) => {
        const run = (): Record<string, unknown>[] => {
          const [param] = sqlParams(cond);
          if (table === noncesTable) {
            const cutoff = param as Date;
            for (const [k, v] of this.nonceRows) {
              if (v.expiresAt < cutoff) this.nonceRows.delete(k);
            }
            return [];
          }
          if (table === rawReportsTable) {
            // Drain: every row (isNotNull), or one week (eq week).
            const week = typeof param === "string" ? param : undefined;
            const gone = this.rawRows.filter((r) => week === undefined || r.week === week);
            this.rawRows = this.rawRows.filter((r) => !gone.includes(r));
            return gone.map((r) => ({ ...r }));
          }
          if (table === revokedNodesTable) {
            // where(inArray(nodeId, stale)): drop the named rows.
            const ids = sqlParams(cond) as string[];
            this.revokedNodeRows = this.revokedNodeRows.filter(
              (r) => !ids.includes(r.nodeId),
            );
            return [];
          }
          if (table === playlistsTable) {
            // and(eq(week, w), notInArray(key, keep)): week first, then keys.
            const [week, ...keep] = sqlParams(cond) as string[];
            this.playlistRows = this.playlistRows.filter((r) => r.week !== week || keep.includes(r.key));
            return [];
          }
          if (table === catalogTable) {
            // and(eq(publisherKeyId), eq(entryKey)): drop only the
            // publisher's own row and report it as deleted.
            const [publisherKeyId, entryKey] = sqlParams(cond) as string[];
            const gone = this.catalogRows.filter(
              (r) => r.publisherKeyId === publisherKeyId && r.entryKey === entryKey,
            );
            this.catalogRows = this.catalogRows.filter((r) => !gone.includes(r));
            return gone.map((r) => ({ id: r.id }));
          }
          if (table === socialProfilesTable) {
            const params = sqlParams(cond) as string[];
            const gone = this.socialProfileRows.filter((r) => params.length > 0 && params.every((x) => [r.publisherKeyId, r.profileKey, r.id, r.handle, r.friendCode].includes(x)));
            const goneIds = new Set(gone.map((r) => r.id));
            this.socialProfileRows = this.socialProfileRows.filter((r) => !goneIds.has(r.id));
            this.socialPresenceRows = this.socialPresenceRows.filter((r) => !goneIds.has(r.profileId));
            this.socialFriendshipRows = this.socialFriendshipRows.filter((r) => !goneIds.has(r.lowProfileId) && !goneIds.has(r.highProfileId));
            this.socialMessageRows = this.socialMessageRows.filter((r) => !goneIds.has(r.senderProfileId) && !goneIds.has(r.recipientProfileId));
            return gone.map((r) => ({ ...r }));
          }
          if (table === socialPresenceTable) {
            const params = sqlParams(cond) as string[];
            const gone = this.socialPresenceRows.filter((r) => params.includes(r.profileId));
            this.socialPresenceRows = this.socialPresenceRows.filter((r) => !gone.includes(r));
            return gone.map((r) => ({ ...r }));
          }
          if (table === socialFriendshipsTable) {
            const params = sqlParams(cond) as string[];
            const gone = this.socialFriendshipRows.filter((r) => params.includes(r.id));
            this.socialFriendshipRows = this.socialFriendshipRows.filter((r) => !gone.includes(r));
            return gone.map((r) => ({ ...r }));
          }
          if (table === socialHoldsTable) {
            const params = sqlParams(cond) as string[];
            this.socialHoldRows = this.socialHoldRows.filter((r) => !params.includes(r.handle));
            return [];
          }
          if (table === socialNoncesTable) {
            const [param] = sqlParams(cond);
            const cutoff = param as Date;
            if (cutoff instanceof Date) this.socialNonceRows = this.socialNonceRows.filter((r) => !(r.seenAt < cutoff));
            return [];
          }
          if (table === socialReportsTable) {
            const [cutoff] = sqlParams(cond) as [Date];
            this.socialReportRows = this.socialReportRows.filter((r) => !(r.resolvedAt && r.resolvedAt < cutoff));
            return [];
          }
          if (table === socialMessagesTable) {
            // Two delete shapes, told apart by param types:
            //  - the sweep: two Date params [now, graceCutoff] —
            //    drop boxes past expires_at, plus delivered boxes
            //    whose delivered_at is older than the grace cutoff.
            //  - the friendship purge: string params naming the
            //    pair (both directions) — drop UNDELIVERED boxes
            //    between them.
            const params = sqlParams(cond);
            const dates = params.filter((x): x is Date => x instanceof Date);
            if (dates.length >= 2) {
              const [now, graceCutoff] = dates as [Date, Date];
              const gone = this.socialMessageRows.filter(
                (r) => r.expiresAt < now || (r.deliveredAt !== null && r.deliveredAt < graceCutoff),
              );
              this.socialMessageRows = this.socialMessageRows.filter((r) => !gone.includes(r));
              return gone.map((r) => ({ ...r }));
            }
            const strs = [...new Set(params.filter((x): x is string => typeof x === "string"))];
            const gone = this.socialMessageRows.filter(
              (r) => r.deliveredAt === null && strs.includes(r.senderProfileId) && strs.includes(r.recipientProfileId)
                && r.senderProfileId !== r.recipientProfileId,
            );
            this.socialMessageRows = this.socialMessageRows.filter((r) => !gone.includes(r));
            return gone.map((r) => ({ ...r }));
          }
          if (table === aggregateCountsTable) {
            const cutoff = param as string;
            this.countRows = this.countRows.filter((r) => !(r.week < cutoff));
            return [];
          }
          if (table === reportTokensTable) {
            const cutoff = param as string;
            for (const k of [...this.reportTokens]) {
              if (k.split("|")[0]! < cutoff) this.reportTokens.delete(k);
            }
            return [];
          }
          return [];
        };
        return {
          returning: async () => run(),
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise.resolve(run()).then(onFulfilled, onRejected),
        };
      },
    };
  }
}
