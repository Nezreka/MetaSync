/**
 * SIN (SoulSync Intelligence Network) — pure logic.
 *
 * Everything in this file is side-effect free and database-free so it can be
 * unit-tested without a live Neon/Postgres instance.
 *
 * Privacy invariants baked in here (see README / SIDECAR-ARCHITECTURE-SKETCH.md §2):
 * - Signals are keyed ONLY by MusicBrainz IDs. SoulID is NOT used by SIN —
 *   SoulID belongs exclusively to the metadata MetaSync service.
 * - Exactly nine signal types exist. Anything else is rejected.
 * - Contributions are binary: one node can contribute at most 1 per
 *   (week, signal, MBID), and one report per approved node is accepted
 *   per week (the claim is the server's: reportClaimForKey).
 * - Reports are counted on arrival and never stored per node.
 * - Nothing is published below the k-anonymity threshold.
 */

/** k-anonymity publish threshold: an item needs at least this many distinct
 *  nodes in a week before it may appear in any public index. */
export const K_PUBLISH_THRESHOLD = 15;

/** A breakout needs at least this many watchlist_add nodes in the current week. */
export const BREAKOUT_MIN_NODES = 20;

/** A breakout needs week-over-week watchlist_add growth of at least this factor. */
export const BREAKOUT_GROWTH_FACTOR = 2;

/** Hard cap on a single POST /v1/report body, in bytes. A report carries
 *  one week of events (DESIGN-NODE.md §12), not a library listing, so it
 *  is a few hundred signals; this leaves headroom while rejecting abuse. */
export const MAX_REPORT_BODY_BYTES = 1024 * 1024;

/** Hard cap on the number of signals in a single report. */
export const MAX_SIGNALS_PER_REPORT = 5_000;

/** Per-type cap in one report. The node suppresses a bulk import rather
 *  than reporting it (it is a migration, not taste), so a real report
 *  sits far below this; a report above it is a library dump and is
 *  refused rather than stored. */
export const MAX_SIGNALS_PER_TYPE = 1_000;

/** listen_album is the most personal signal, so its cap is tighter: the
 *  node sends at most its top 50 albums of the week (DESIGN-LISTEN-SIGNALS.md). */
export const MAX_LISTEN_SIGNALS = 100;

/** listen_track is sharper still — fifty specific songs say more than
 *  fifty albums — so it gets the same tight cap: the node sends at most
 *  its top 50 tracks of the week (DESIGN-LISTEN-TRACK-SIGNALS.md). */
export const MAX_LISTEN_TRACK_SIGNALS = 100;

/** The only nine signal types SIN accepts (DESIGN-DOWNLOAD-SIGNALS.md,
 *  DESIGN-LISTEN-SIGNALS.md, DESIGN-LISTEN-TRACK-SIGNALS.md). */
export const SIGNAL_TYPES = [
  "watchlist_add",
  "wishlist_add",
  "import_keep",
  "hunt_demand",
  "recent_add",
  "download_grab",
  "download_churn",
  "listen_album",
  "listen_track",
] as const;

export type SignalType = (typeof SIGNAL_TYPES)[number];

/** Which MBID kind each signal is keyed by (documentation + validation aid). */
export const SIGNAL_MBID_KIND: Record<SignalType, "artist" | "release-group" | "recording"> = {
  watchlist_add: "artist",
  wishlist_add: "release-group",
  import_keep: "release-group",
  hunt_demand: "release-group",
  recent_add: "release-group",
  download_grab: "release-group",
  download_churn: "release-group",
  listen_album: "release-group",
  listen_track: "recording",
};

function signalTypeCap(type: SignalType): number {
  if (type === "listen_album") return MAX_LISTEN_SIGNALS;
  if (type === "listen_track") return MAX_LISTEN_TRACK_SIGNALS;
  return MAX_SIGNALS_PER_TYPE;
}

/** ISO-8601 week of a UTC instant, e.g. "2026-W43" (weeks start Monday;
 *  week 1 holds the year's first Thursday). Same rule as the node's
 *  weekutil.iso_week_string. */
export function isoWeekOf(when: Date): string {
  const d = new Date(Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate()));
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday); // the Thursday of this week
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The weeks a report may be filed for: the one that just closed (what a
 *  current node sends) and the current one. Anything older or in the
 *  future is refused, so nobody can backfill or pre-stuff a week. */
export function openReportWeeks(now: Date = new Date()): string[] {
  const previous = new Date(now.getTime() - 7 * 86_400_000);
  return [isoWeekOf(previous), isoWeekOf(now)];
}

/** Report tokens older than this many weeks can no longer collide with
 *  an accepted report (the window is two weeks), so they are pruned. */
export const REPORT_TOKEN_RETENTION_WEEKS = 3;

export interface SignalInput {
  type: SignalType;
  mbid: string;
}

export interface ReportInput {
  /** ISO week string, e.g. "2026-W43". */
  week: string;
  /** Rotating dedupe token: hash(node_key + week). Unlinkable across weeks. */
  token: string;
  signals: SignalInput[];
  /** Sent (as true) only by a node that shares drop signals. Counted per
   *  week in report_populations, never stored per node; it lets Loved &
   *  Kept scale churn from the opted-in share up to every reporter. */
  churnOptin?: boolean;
}

export interface RawReportRow {
  week: string;
  token: string;
  signal: SignalType;
  mbid: string;
  /** Epoch ms, ISO string, or Date — when the aggregator received it. */
  receivedAt: string | number | Date;
}

export interface AggregateRow {
  week: string;
  signal: SignalType;
  mbid: string;
  nodeCount: number;
}

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidShape(value: unknown): value is string {
  return typeof value === "string" && UUID_SHAPE.test(value);
}

const ISO_WEEK_SHAPE = /^\d{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$/;

export function isIsoWeekString(value: unknown): value is string {
  return typeof value === "string" && ISO_WEEK_SHAPE.test(value);
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

export function isTokenHash(value: unknown): value is string {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

export function isSignalType(value: unknown): value is SignalType {
  return (
    typeof value === "string" &&
    (SIGNAL_TYPES as readonly string[]).includes(value)
  );
}

export type ValidationResult =
  | { ok: true; value: ReportInput }
  | { ok: false; errors: string[] };

/**
 * Validate an untrusted POST /v1/report payload.
 *
 * Strict on purpose: unknown top-level or per-signal fields are rejected so a
 * client can never smuggle titles, names, paths, listening history, or any
 * other never-collected data through this endpoint.
 */
export function validateReport(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: ["payload must be a JSON object"] };
  }
  const obj = input as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (key !== "week" && key !== "token" && key !== "signals" && key !== "churn_optin") {
      errors.push(`unknown field: ${key}`);
    }
  }
  if (obj.churn_optin !== undefined && obj.churn_optin !== true) {
    errors.push("churn_optin, when present, must be true");
  }
  if (!isIsoWeekString(obj.week)) {
    errors.push("week must be an ISO week string like 2026-W43");
  }
  if (!isTokenHash(obj.token)) {
    errors.push("token must be a 16-128 char token hash (letters, digits, - or _)");
  }
  if (!Array.isArray(obj.signals)) {
    errors.push("signals must be an array");
  } else {
    if (obj.signals.length === 0) {
      errors.push("signals must not be empty");
    }
    if (obj.signals.length > MAX_SIGNALS_PER_REPORT) {
      errors.push(`signals exceeds max of ${MAX_SIGNALS_PER_REPORT} per report`);
    }
    obj.signals.forEach((raw, i) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        errors.push(`signals[${i}] must be an object`);
        return;
      }
      const sig = raw as Record<string, unknown>;
      for (const key of Object.keys(sig)) {
        if (key !== "type" && key !== "mbid") {
          errors.push(`signals[${i}] has unknown field: ${key}`);
        }
      }
      if (!isSignalType(sig.type)) {
        errors.push(
          `signals[${i}].type must be one of: ${SIGNAL_TYPES.join(", ")}`,
        );
      }
      if (!isUuidShape(sig.mbid)) {
        errors.push(`signals[${i}].mbid must be a UUID-shaped MusicBrainz ID`);
      }
    });
    if (errors.length === 0) {
      const perType = new Map<SignalType, number>();
      for (const s of dedupeSignals(obj.signals as SignalInput[])) {
        perType.set(s.type, (perType.get(s.type) ?? 0) + 1);
      }
      for (const [type, count] of perType) {
        if (count > signalTypeCap(type)) {
          errors.push(`${type} exceeds max of ${signalTypeCap(type)} per report`);
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  const valid = obj as unknown as ReportInput;
  return {
    ok: true,
    value: {
      week: valid.week,
      token: valid.token,
      // Normalise (dedupe within the payload) so callers insert binary rows.
      signals: dedupeSignals(valid.signals),
      ...(obj.churn_optin === true ? { churnOptin: true } : {}),
    },
  };
}

/** Binary contributions: collapse duplicate (type, mbid) pairs, keeping order. */
export function dedupeSignals(signals: SignalInput[]): SignalInput[] {
  const seen = new Set<string>();
  const out: SignalInput[] = [];
  for (const s of signals) {
    const key = `${s.type}:${s.mbid.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: s.type, mbid: s.mbid.toLowerCase() });
  }
  return out;
}

/** One +1 for the running count of (week, signal, mbid). */
export interface CountIncrement {
  week: string;
  signal: SignalType;
  mbid: string;
}

/**
 * Expand a validated report into one count increment per distinct
 * signal. This is ALL the server keeps of a report: the token is used
 * once, to refuse a second report for the same week, and never stored
 * beside the signals — no per-node row ever exists at rest.
 */
export function reportToCountIncrements(report: ReportInput): CountIncrement[] {
  return dedupeSignals(report.signals).map((s) => ({
    week: report.week,
    signal: s.type,
    mbid: s.mbid,
  }));
}

/** Dedupe raw rows on (token, week, signal, mbid) — the binary-contribution key. */
export function dedupeRawReports(rows: RawReportRow[]): RawReportRow[] {
  const seen = new Set<string>();
  const out: RawReportRow[] = [];
  for (const r of rows) {
    const key = `${r.token}|${r.week}|${r.signal}|${r.mbid.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * Count DISTINCT tokens per (week, signal, mbid) and keep groups at or
 * above k. Used only to drain raw_reports rows left by the pre-0008
 * ingest path into the running counts (with k = 1); new reports never
 * create raw rows.
 */
export function aggregateRawReports(
  rows: RawReportRow[],
  k: number = K_PUBLISH_THRESHOLD,
): AggregateRow[] {
  const groups = new Map<string, { row: AggregateRow; tokens: Set<string> }>();
  for (const r of dedupeRawReports(rows)) {
    const key = `${r.week}|${r.signal}|${r.mbid.toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        row: {
          week: r.week,
          signal: r.signal,
          mbid: r.mbid.toLowerCase(),
          nodeCount: 0,
        },
        tokens: new Set<string>(),
      };
      groups.set(key, g);
    }
    g.tokens.add(r.token);
  }
  const out: AggregateRow[] = [];
  for (const g of groups.values()) {
    g.row.nodeCount = g.tokens.size;
    if (g.row.nodeCount >= k) out.push(g.row);
  }
  return out.sort(
    (a, b) =>
      a.week.localeCompare(b.week) ||
      a.signal.localeCompare(b.signal) ||
      a.mbid.localeCompare(b.mbid),
  );
}

/** Trending score: adds_this_week / (1 + average weekly adds over prior weeks). */
export function trendingScore(
  addsThisWeek: number,
  priorWeekAdds: number[],
): number {
  const avg =
    priorWeekAdds.length === 0
      ? 0
      : priorWeekAdds.reduce((a, b) => a + b, 0) / priorWeekAdds.length;
  return addsThisWeek / (1 + avg);
}

export interface TrendingItem {
  mbid: string;
  addsThisWeek: number;
  score: number;
  reason: string;
}

const HEAT_SIGNALS: readonly SignalType[] = [
  "watchlist_add",
  "wishlist_add",
  "download_grab",
];

/**
 * One week's heat for one MBID: watchlist adds plus the LARGER of wishlist
 * adds and download grabs (DESIGN-DOWNLOAD-SIGNALS.md §6). A node that
 * wanted an album and then grabbed it is one node's heat, not two; grabs
 * from non-wishlisters still count in full.
 */
function heatComponents(
  aggregates: AggregateRow[],
): Map<string, Map<string, { watch: number; wish: number; grab: number }>> {
  const out = new Map<
    string,
    Map<string, { watch: number; wish: number; grab: number }>
  >();
  for (const a of aggregates) {
    if (!HEAT_SIGNALS.includes(a.signal)) continue;
    let byWeek = out.get(a.mbid);
    if (!byWeek) {
      byWeek = new Map();
      out.set(a.mbid, byWeek);
    }
    const c = byWeek.get(a.week) ?? { watch: 0, wish: 0, grab: 0 };
    if (a.signal === "watchlist_add") c.watch += a.nodeCount;
    else if (a.signal === "wishlist_add") c.wish += a.nodeCount;
    else c.grab += a.nodeCount;
    byWeek.set(a.week, c);
  }
  return out;
}

function heatOf(
  components: Map<string, Map<string, { watch: number; wish: number; grab: number }>>,
  mbid: string,
  week: string,
): number {
  const c = components.get(mbid)?.get(week);
  return c ? c.watch + Math.max(c.wish, c.grab) : 0;
}

/**
 * Trending rail: per-MBID heat (see heatOf) for `week`, scored against the
 * same MBID's heat in the prior weeks present in `aggregates` (callers
 * should pass the prior 3 weeks; if `priorWeeks` is given, only those
 * weeks count as baseline). Aggregates are already k-filtered, so
 * everything here is publishable.
 */
export function computeTrending(
  aggregates: AggregateRow[],
  week: string,
  priorWeeks?: string[],
): TrendingItem[] {
  const components = heatComponents(aggregates);
  const items: TrendingItem[] = [];
  for (const [mbid, byWeek] of components) {
    const adds = heatOf(components, mbid, week);
    if (adds <= 0) continue;
    const priorCounts = priorWeeks
      ? priorWeeks.map((w) => heatOf(components, mbid, w))
      : [...byWeek.keys()]
          .filter((w) => w !== week)
          .map((w) => heatOf(components, mbid, w));
    items.push({
      mbid,
      addsThisWeek: adds,
      score: trendingScore(adds, priorCounts),
      reason: `Added by ${adds} collectors this week`,
    });
  }
  return items.sort(
    (a, b) =>
      b.score - a.score || b.addsThisWeek - a.addsThisWeek || a.mbid.localeCompare(b.mbid),
  );
}

export interface MostWantedItem {
  mbid: string;
  nodeCount: number;
  huntDemand: number;
  reason: string;
}

/** Most Wanted rail: wishlist_add + hunt_demand per MBID for `week`. */
export function computeMostWanted(
  aggregates: AggregateRow[],
  week: string,
): MostWantedItem[] {
  const byMbid = new Map<string, { total: number; hunt: number }>();
  for (const a of aggregates) {
    if (a.week !== week) continue;
    if (a.signal !== "wishlist_add" && a.signal !== "hunt_demand") continue;
    const entry = byMbid.get(a.mbid) ?? { total: 0, hunt: 0 };
    entry.total += a.nodeCount;
    if (a.signal === "hunt_demand") entry.hunt += a.nodeCount;
    byMbid.set(a.mbid, entry);
  }
  const items: MostWantedItem[] = [];
  for (const [mbid, { total, hunt }] of byMbid) {
    items.push({
      mbid,
      nodeCount: total,
      huntDemand: hunt,
      reason:
        hunt > 0
          ? `Wishlisted by ${total} collectors, still hard to find`
          : `Wishlisted by ${total} collectors this week`,
    });
  }
  return items.sort(
    (a, b) => b.nodeCount - a.nodeCount || a.mbid.localeCompare(b.mbid),
  );
}

export interface BreakoutItem {
  mbid: string;
  nodeCount: number;
  previousNodeCount: number;
  /** Week-over-week growth factor, or null when the previous week was 0. */
  growth: number | null;
  reason: string;
}

function formatGrowth(growth: number): string {
  return Number.isInteger(growth) ? String(growth) : growth.toFixed(1);
}

/**
 * Breakouts rail: watchlist_add for `week` vs `previousWeek`.
 * Breakout = current >= BREAKOUT_MIN_NODES and (previous == 0 or
 * current / previous >= BREAKOUT_GROWTH_FACTOR).
 */
export function computeBreakouts(
  aggregates: AggregateRow[],
  week: string,
  previousWeek: string,
): BreakoutItem[] {
  const current = new Map<string, number>();
  const previous = new Map<string, number>();
  for (const a of aggregates) {
    if (a.signal !== "watchlist_add") continue;
    if (a.week === week) current.set(a.mbid, a.nodeCount);
    if (a.week === previousWeek) previous.set(a.mbid, a.nodeCount);
  }
  const items: BreakoutItem[] = [];
  for (const [mbid, count] of current) {
    if (count < BREAKOUT_MIN_NODES) continue;
    const prev = previous.get(mbid) ?? 0;
    const growth = prev === 0 ? null : count / prev;
    if (growth !== null && growth < BREAKOUT_GROWTH_FACTOR) continue;
    items.push({
      mbid,
      nodeCount: count,
      previousNodeCount: prev,
      growth,
      reason:
        growth === null
          ? `Breakout artist: added by ${count} collectors this week`
          : `Watchlist adds grew ${formatGrowth(growth)}x this week — added by ${count} collectors`,
    });
  }
  return items.sort(
    (a, b) => b.nodeCount - a.nodeCount || a.mbid.localeCompare(b.mbid),
  );
}

/** Keep-rate reason helper from the sketch (used by Discover cards later). */
export function keepRateReason(keepNodes: number, importNodes: number): string | null {
  if (importNodes < K_PUBLISH_THRESHOLD || importNodes === 0) return null;
  const pct = Math.round((keepNodes / importNodes) * 100);
  return `Kept by ${pct}% of collectors who downloaded it`;
}

/* ------------------------------------------------------------------ */
/* Portal keys (PORTAL-DESIGN.md §2.2, §3)                             */
/*                                                                     */
/* Per-user keys issued by the portal app, stored ONLY as hashes in    */
/* portal_keys. SIN verifies a presented key at the door: SHA-256 hex  */
/* of pepper + raw key, one indexed lookup by hash, and every failure  */
/* mode (unknown / revoked / expired) collapses to the same 401 —     */
/* no oracle (roll-call's validateApiKey rule). Identity stops at the  */
/* gate: the lookup result feeds pass/fail and the last_used_at touch  */
/* ONLY; it never enters the report insert path (design §4, P1–P3).   */
/* ------------------------------------------------------------------ */

import { createHash, createHmac } from "node:crypto";

/** SHA-256 hex of `pepper + rawKey` — the only form of a portal key SIN
 *  (or the database) ever holds. Copied from roll-call's pepperedHash. */
export function portalKeyHash(rawKey: string, pepper: string): string {
  return createHash("sha256").update(pepper + rawKey).digest("hex");
}

/**
 * The weekly report claim for a portal key: what report_tokens stores to
 * accept ONE report per approved node per week. It is made by the server
 * from the authenticated key, never taken from the report body: the
 * body's own token is whatever the client says it is, so a single node
 * sending fifteen different tokens would otherwise count as fifteen
 * installs and walk through the k threshold alone.
 *
 * HMAC-SHA256(pepper, key id + week), hex. A different value every week,
 * and not reversible to the key without the server's pepper. It still
 * sits apart from the counts: the row holds no signals (DATA.md §8, §15).
 */
export function reportClaimForKey(keyId: string, week: string, pepper: string): string {
  return createHmac("sha256", pepper)
    .update(`sin-report-claim-v1\n${keyId}\n${week}`)
    .digest("hex");
}

/** The validity rule, exactly roll-call's (§2.2): a key is valid iff it
 *  has not been revoked and has not expired. There is deliberately no
 *  isActive/status flag — a single nullable timestamp cannot contradict
 *  itself. */
export function isPortalKeyValid(
  row: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date = new Date(),
): boolean {
  if (row.revokedAt !== null) return false;
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) {
    return false;
  }
  return true;
}

/** How stale `last_used_at` may be before a successful verification
 *  refreshes it (§3.3): the throttle lives in the UPDATE's WHERE clause. */
export const LAST_USED_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/* Per-key request-count rate limits (§3.2). Tripwires, not quotas: a
 * healthy node sends ONE report per week, so these caps only bite on
 * abuse or a runaway client. Counters are keyed by key id (or a fixed
 * bucket for env keys) and count REQUESTS only — never signals, never
 * report content (§4, P4/P5). Fixed windows, in-memory per isolate
 * (roll-call uses Upstash Redis for the same job; SIN has no Redis, and
 * a stolen key is stopped cold by admin revoke regardless). */
export const REPORTS_PER_HOUR_PER_KEY = 10;
export const REPORTS_PER_DAY_PER_KEY = 50;
export const WHOAMI_PER_HOUR_PER_KEY = 60;
/** Exchange tripwire (§3A.8): a healthy node exchanges about once a day
 *  (its token lasts 24h), so 10/hour only bites on abuse or a runaway
 *  client. Applied per key fingerprint AND per node id. */
export const EXCHANGES_PER_HOUR = 10;
/** Catalog publish tripwire: a healthy node republishes a shared
 *  playlist when it changes, so 30/hour only bites on abuse or a
 *  runaway client. */
export const CATALOG_PUBLISH_PER_HOUR_PER_KEY = 30;
/** Catalog search tripwire: browsing is interactive, so the cap is
 *  looser than publish, but still only a tripwire. */
export const CATALOG_SEARCH_PER_HOUR_PER_KEY = 120;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Above this many buckets, a new bucket first drops the expired ones. */
export const RATE_LIMIT_MAX_BUCKETS = 10_000;

/** Fixed-window per-bucket request counter. Pure apart from its own map,
 *  so it is unit-testable with injected timestamps. */
export class RequestRateLimiter {
  private windows = new Map<string, { windowStart: number; count: number }>();

  /** Count one request for `bucket` in the window containing `now`.
   *  Returns true while the count is within `limit`, false once the
   *  limit is exceeded (the request that trips it is also counted).
   *  `scope` namespaces the counters per route, so report and whoami
   *  windows never share a count for the same bucket. */
  allow(
    scope: string,
    bucket: string,
    windowMs: number,
    limit: number,
    now: Date,
  ): boolean {
    const windowStart = Math.floor(now.getTime() / windowMs) * windowMs;
    const key = `${scope}|${bucket}|${windowMs}`;
    const current = this.windows.get(key);
    if (!current || current.windowStart !== windowStart) {
      if (!current && this.windows.size >= RATE_LIMIT_MAX_BUCKETS) {
        this.prune(now.getTime());
      }
      this.windows.set(key, { windowStart, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= limit;
  }

  /** Drop every bucket whose window has ended. Buckets are keyed by
   *  caller-supplied values (a key, a node id), so without this the map
   *  grew by one entry per distinct value for the life of the process. */
  private prune(nowMs: number): void {
    for (const [key, entry] of this.windows) {
      const windowMs = Number(key.slice(key.lastIndexOf("|") + 1));
      if (entry.windowStart + windowMs <= nowMs) this.windows.delete(key);
    }
  }

  /** Buckets currently held (for tests). */
  get size(): number {
    return this.windows.size;
  }

  /** One POST /v1/report attempt: must fit BOTH the hourly and the
   *  daily cap (§3.2). */
  allowReport(bucket: string, now: Date): boolean {
    const hourly = this.allow("report", bucket, HOUR_MS, REPORTS_PER_HOUR_PER_KEY, now);
    const daily = this.allow("report", bucket, DAY_MS, REPORTS_PER_DAY_PER_KEY, now);
    return hourly && daily;
  }

  /** One GET /v1/whoami attempt (§3.2). */
  allowWhoami(bucket: string, now: Date): boolean {
    return this.allow("whoami", bucket, HOUR_MS, WHOAMI_PER_HOUR_PER_KEY, now);
  }

  /** One POST /v1/auth/exchange attempt (§3A.8). Callers invoke this
   *  separately for the key bucket and the node bucket; both must fit. */
  allowExchange(bucket: string, now: Date): boolean {
    return this.allow("exchange", bucket, HOUR_MS, EXCHANGES_PER_HOUR, now);
  }

  /** One catalog publish/unpublish attempt (PUT or DELETE
   *  /v1/catalog/playlists/:entryKey). */
  allowCatalogPublish(bucket: string, now: Date): boolean {
    return this.allow(
      "catalog-publish",
      bucket,
      HOUR_MS,
      CATALOG_PUBLISH_PER_HOUR_PER_KEY,
      now,
    );
  }

  /** One GET /v1/catalog/search attempt. */
  allowCatalogSearch(bucket: string, now: Date): boolean {
    return this.allow(
      "catalog-search",
      bucket,
      HOUR_MS,
      CATALOG_SEARCH_PER_HOUR_PER_KEY,
      now,
    );
  }

  allowSocialWrite(bucket: string, now: Date): boolean {
    return this.allow("social-write", bucket, 60_000, 30, now);
  }
  allowSocialPresence(bucket: string, now: Date): boolean {
    return this.allow("social-presence", bucket, 60_000, 60, now);
  }
  allowSocialRead(bucket: string, now: Date): boolean {
    return this.allow("social-read", bucket, 60_000, 120, now);
  }
  allowSocialCodeLookup(bucket: string, now: Date): boolean {
    return this.allow("social-code-lookup", bucket, 60_000, 15, now);
  }
  /** Shared ceiling across ALL callers for by-code lookups: the per-key
   *  bucket alone is defeatable by rotating portal keys, so a global
   *  bucket (call with bucket "global") caps aggregate guessing. */
  allowSocialCodeLookupGlobal(bucket: string, now: Date): boolean {
    return this.allow("social-code-lookup-global", bucket, 60_000, 600, now);
  }
  allowFriendRequest(bucket: string, now: Date): boolean {
    return this.allow("friend-request", bucket, HOUR_MS, 20, now);
  }
  /** One POST /v1/social/reports attempt. */
  allowSocialReport(bucket: string, now: Date): boolean {
    return this.allow("social-report", bucket, HOUR_MS, 10, now);
  }
  allowSocialReclaim(bucket: string, now: Date): boolean {
    return this.allow("social-reclaim", bucket, HOUR_MS, 10, now);
  }
  /** One POST /v1/social/messages attempt (Social IM send). */
  allowSocialMessageSend(bucket: string, now: Date): boolean {
    return this.allow("social-message-send", bucket, 60_000, 30, now);
  }
  /** One GET /v1/social/messages poll (Social IM receive). Acks ride
   *  the same bucket: they are the second half of the receive flow. */
  allowSocialMessagePoll(bucket: string, now: Date): boolean {
    return this.allow("social-message-poll", bucket, 60_000, 60, now);
  }
}

/* ------------------------------------------------------------------ */
/* Canonical playlists (DESIGN-NODE.md §9)                             */
/*                                                                     */
/* The official MetaSync (admin key) publishes the shared playlist     */
/* definitions once per week; every user node PULLS them and           */
/* materializes local copies in its own SoulSync. User nodes can never */
/* publish — POST /v1/playlists accepts the admin key only.            */
/* ------------------------------------------------------------------ */

/** The only canonical playlist keys that exist. */
export const PLAYLIST_KEYS = ["trending", "most-wanted", "breakouts"] as const;

export type PlaylistKey = (typeof PLAYLIST_KEYS)[number];

/** A publish carries at most one playlist per key. */
export const MAX_PLAYLISTS_PER_PUBLISH = 3;

/** Hard cap on tracks in one canonical playlist. */
export const MAX_TRACKS_PER_PLAYLIST = 500;

/** Sensible cap on a playlist display name. */
export const MAX_PLAYLIST_NAME_CHARS = 200;

/** Sensible caps on track text fields (Spotify-shaped payloads are short). */
export const MAX_TRACK_FIELD_CHARS = 512;

/** Hard cap on a single POST /v1/playlists body. 3 playlists x 500 tracks
 *  of Spotify-shaped JSON is a few MB at most; this rejects abuse/bloat. */
export const MAX_PLAYLISTS_BODY_BYTES = 8 * 1024 * 1024;

export interface PlaylistTrackArtist {
  name: string;
}

export interface PlaylistTrackAlbumImage {
  url: string;
}

export interface PlaylistTrackAlbum {
  name: string;
  images?: PlaylistTrackAlbumImage[];
}

/**
 * One track in a canonical playlist — the Spotify-shaped subset SoulSync's
 * playlist sync endpoint consumes (see DESIGN-NODE.md §5). `album` is
 * optional on the wire, but when present it must be well-formed.
 */
export interface PlaylistTrack {
  id: string;
  name: string;
  artists: PlaylistTrackArtist[];
  album?: PlaylistTrackAlbum;
  duration_ms?: number;
  image_url?: string;
}

export interface CanonicalPlaylist {
  /** A flagship key (PLAYLIST_KEYS) or a composer edition key
   *  (e.g. "trending-rock", "most-wanted-1990s"). The manual publish
   *  endpoint still accepts only PLAYLIST_KEYS; the composer writes the
   *  wider catalog directly. */
  key: string;
  name: string;
  tracks: PlaylistTrack[];
}

export interface PlaylistsPublishInput {
  week: string;
  playlists: CanonicalPlaylist[];
}

export type PlaylistsValidationResult =
  | { ok: true; value: PlaylistsPublishInput }
  | { ok: false; errors: string[] };

export function isPlaylistKey(value: unknown): value is PlaylistKey {
  return (
    typeof value === "string" &&
    (PLAYLIST_KEYS as readonly string[]).includes(value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when a string carries characters a Postgres text/jsonb
 *  column cannot store: control characters (U+0000–U+001F and
 *  U+007F — NUL above all, which Postgres rejects outright, making
 *  an otherwise-validated publish die as an unhandled 500 at insert
 *  time) or lone/unpaired surrogates (not encodable as UTF-8, so
 *  they can never cross into the database either). Valid paired
 *  surrogates (real astral characters) are fine. */
export function hasUnsafeStringChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++; // consume the low half of a valid pair
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true; // unpaired low surrogate
    }
  }
  return false;
}

function isNonEmptyString(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxChars &&
    !hasUnsafeStringChars(value)
  );
}

const TRACK_FIELDS = ["id", "name", "artists", "album", "duration_ms", "image_url"];

/** Validate one track; returns the normalized track, or null (errors pushed). */
function validateTrack(
  raw: unknown,
  path: string,
  errors: string[],
): PlaylistTrack | null {
  if (!isPlainObject(raw)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!TRACK_FIELDS.includes(key)) {
      errors.push(`${path} has unknown field: ${key}`);
    }
  }
  let ok = true;
  if (!isNonEmptyString(raw.id, MAX_TRACK_FIELD_CHARS)) {
    errors.push(`${path}.id must be a non-empty string`);
    ok = false;
  }
  if (!isNonEmptyString(raw.name, MAX_TRACK_FIELD_CHARS)) {
    errors.push(`${path}.name must be a non-empty string`);
    ok = false;
  }

  let artists: PlaylistTrackArtist[] | null = null;
  if (!Array.isArray(raw.artists) || raw.artists.length === 0) {
    errors.push(`${path}.artists must be a non-empty array`);
    ok = false;
  } else {
    artists = [];
    raw.artists.forEach((rawArtist, j) => {
      const apath = `${path}.artists[${j}]`;
      if (!isPlainObject(rawArtist)) {
        errors.push(`${apath} must be an object`);
        ok = false;
        return;
      }
      for (const key of Object.keys(rawArtist)) {
        if (key !== "name") errors.push(`${apath} has unknown field: ${key}`);
      }
      if (!isNonEmptyString(rawArtist.name, MAX_TRACK_FIELD_CHARS)) {
        errors.push(`${apath}.name must be a non-empty string`);
        ok = false;
        return;
      }
      artists!.push({ name: rawArtist.name });
    });
  }

  let album: PlaylistTrackAlbum | undefined;
  if (raw.album !== undefined) {
    if (!isPlainObject(raw.album)) {
      errors.push(`${path}.album must be an object`);
      ok = false;
    } else {
      for (const key of Object.keys(raw.album)) {
        if (key !== "name" && key !== "images") {
          errors.push(`${path}.album has unknown field: ${key}`);
        }
      }
      if (!isNonEmptyString(raw.album.name, MAX_TRACK_FIELD_CHARS)) {
        errors.push(`${path}.album.name must be a non-empty string`);
        ok = false;
      } else {
        album = { name: raw.album.name };
        if (raw.album.images !== undefined) {
          if (!Array.isArray(raw.album.images)) {
            errors.push(`${path}.album.images must be an array`);
            ok = false;
          } else {
            const images: PlaylistTrackAlbumImage[] = [];
            let imagesOk = true;
            raw.album.images.forEach((rawImage, j) => {
              const ipath = `${path}.album.images[${j}]`;
              if (!isPlainObject(rawImage)) {
                errors.push(`${ipath} must be an object`);
                imagesOk = false;
                return;
              }
              for (const key of Object.keys(rawImage)) {
                if (key !== "url") {
                  errors.push(`${ipath} has unknown field: ${key}`);
                }
              }
              if (!isNonEmptyString(rawImage.url, MAX_TRACK_FIELD_CHARS)) {
                errors.push(`${ipath}.url must be a non-empty string`);
                imagesOk = false;
                return;
              }
              images.push({ url: rawImage.url });
            });
            if (imagesOk) album.images = images;
            else ok = false;
          }
        }
      }
    }
  }

  if (raw.duration_ms !== undefined) {
    if (
      typeof raw.duration_ms !== "number" ||
      !Number.isInteger(raw.duration_ms) ||
      raw.duration_ms < 0
    ) {
      errors.push(`${path}.duration_ms must be a non-negative integer`);
      ok = false;
    }
  }
  if (raw.image_url !== undefined) {
    if (!isNonEmptyString(raw.image_url, MAX_TRACK_FIELD_CHARS)) {
      errors.push(`${path}.image_url must be a non-empty string`);
      ok = false;
    }
  }

  if (!ok || artists === null) return null;
  const track: PlaylistTrack = {
    id: raw.id as string,
    name: raw.name as string,
    artists,
  };
  if (album !== undefined) track.album = album;
  if (raw.duration_ms !== undefined) track.duration_ms = raw.duration_ms as number;
  if (raw.image_url !== undefined) track.image_url = raw.image_url as string;
  return track;
}

/**
 * Validate an untrusted POST /v1/playlists payload (admin publish).
 *
 * Same strict style as validateReport: unknown fields are rejected at
 * every level, so nothing beyond the canonical Spotify-shaped track
 * subset can be smuggled into the shared playlist definitions.
 */
export function validatePlaylistsPublish(
  input: unknown,
): PlaylistsValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["payload must be a JSON object"] };
  }
  for (const key of Object.keys(input)) {
    if (key !== "week" && key !== "playlists") {
      errors.push(`unknown field: ${key}`);
    }
  }
  if (!isIsoWeekString(input.week)) {
    errors.push("week must be an ISO week string like 2026-W43");
  }
  if (!Array.isArray(input.playlists)) {
    errors.push("playlists must be an array");
    return { ok: false, errors };
  }
  if (input.playlists.length === 0) {
    errors.push("playlists must not be empty");
  }
  if (input.playlists.length > MAX_PLAYLISTS_PER_PUBLISH) {
    errors.push(
      `playlists exceeds max of ${MAX_PLAYLISTS_PER_PUBLISH} per publish`,
    );
  }

  const playlists: CanonicalPlaylist[] = [];
  const seenKeys = new Set<string>();
  input.playlists.forEach((raw, i) => {
    const path = `playlists[${i}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${path} must be an object`);
      return;
    }
    for (const key of Object.keys(raw)) {
      if (key !== "key" && key !== "name" && key !== "tracks") {
        errors.push(`${path} has unknown field: ${key}`);
      }
    }
    if (!isPlaylistKey(raw.key)) {
      errors.push(
        `${path}.key must be one of: ${PLAYLIST_KEYS.join(", ")}`,
      );
      return;
    }
    if (seenKeys.has(raw.key)) {
      errors.push(`duplicate playlist key: ${raw.key}`);
    }
    seenKeys.add(raw.key);
    if (!isNonEmptyString(raw.name, MAX_PLAYLIST_NAME_CHARS)) {
      errors.push(
        `${path}.name must be a non-empty string of at most ${MAX_PLAYLIST_NAME_CHARS} chars`,
      );
      return;
    }
    if (!Array.isArray(raw.tracks)) {
      errors.push(`${path}.tracks must be an array`);
      return;
    }
    if (raw.tracks.length > MAX_TRACKS_PER_PLAYLIST) {
      errors.push(
        `${path}.tracks exceeds max of ${MAX_TRACKS_PER_PLAYLIST} tracks per playlist`,
      );
      return;
    }
    const before = errors.length;
    const tracks: PlaylistTrack[] = [];
    raw.tracks.forEach((rawTrack, j) => {
      const track = validateTrack(rawTrack, `${path}.tracks[${j}]`, errors);
      if (track) tracks.push(track);
    });
    if (errors.length !== before) return;
    playlists.push({ key: raw.key, name: raw.name, tracks });
  });

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { week: input.week as string, playlists },
  };
}

/* ------------------------------------------------------------------ */
/* Public playlist catalog (playlist sharing phase 3)                  */
/*                                                                     */
/* Any publisher (a portal-key node, or the operator's admin key) may  */
/* publish ITS OWN public playlists into the catalog under its own     */
/* publisher identity; entries are keyed by (publisher_key_id,         */
/* entry_key), so one publisher can never touch another's entry. The   */
/* shared env key is refused at the route: every holder shares one     */
/* identity, so its entries could not be owner-bound. Unlike SIN's     */
/* signal tables, a catalog entry is deliberate public data — the      */
/* publisher chose to share the playlist, its name, and its server's   */
/* display name — and the strict validator below is the whole defense: */
/* nothing beyond the catalog track subset can be smuggled in.         */
/* ------------------------------------------------------------------ */

/** Catalog entries not refreshed within this many days are stale and
 *  drop out of search results (they stay stored; a republish revives
 *  them). */
export const CATALOG_STALE_DAYS = 90;

export const MAX_CATALOG_ENTRY_KEY_CHARS = 128;
export const MAX_CATALOG_NAME_CHARS = 200;
export const MAX_CATALOG_DESCRIPTION_CHARS = 2000;
export const MAX_CATALOG_OWNER_NAME_CHARS = 120;
export const MAX_CATALOG_SERVER_NAME_CHARS = 120;
export const MAX_CATALOG_SHARE_URL_CHARS = 2048;
/** Hard cap on tracks in one catalog entry. A shared playlist can be a
 *  real library playlist, so this is far above the canonical cap. */
export const MAX_CATALOG_TRACKS = 5000;
/** Per-track text caps (title/artist/album), same shape as canonical. */
export const MAX_CATALOG_TRACK_FIELD_CHARS = 512;
export const MAX_CATALOG_TRACK_MBID_CHARS = 64;
/** Per-publisher publish cap: a publisher (one publisher_key_id — a
 *  portal key id, or "admin") may hold at most this many catalog
 *  entries at once. Updates to an existing entry never count against
 *  it; deleting an entry frees a slot. */
export const CATALOG_PUBLISH_LIMIT = 10;
/** Genre tags on a catalog entry: at most 3 short strings. */
export const MAX_CATALOG_GENRES = 3;
export const MAX_CATALOG_GENRE_CHARS = 40;
/** Owner-written user tags on a catalog entry: at most 8, each at
 *  most 24 chars AFTER ingest normalization (trim, lowercase, dedupe). */
export const MAX_CATALOG_USER_TAGS = 8;
export const MAX_CATALOG_USER_TAG_CHARS = 24;
/** Raw user_tags array ceiling, enforced BEFORE the normalization
 *  loop: the normalized caps alone would let a body carry an
 *  unbounded array of duplicates (bounded only by the 12 MB body
 *  cap) and pay the dedupe walk over all of it. No real entry
 *  needs more raw tags than this to land its ≤8 normalized ones. */
export const MAX_CATALOG_USER_TAGS_RAW = 64;
/** One day in ms: no real track is longer, and the cap keeps a bogus
 *  duration from poisoning displays. */
export const MAX_CATALOG_TRACK_DURATION_MS = 86_400_000;

/** Hard cap on a single PUT /v1/catalog/playlists/:entryKey body, in
 *  bytes. Sized to the real worst-case valid entry: 5000 tracks, each
 *  with title/artist/album at the 512-char cap plus a 64-char mbid and
 *  JSON punctuation/escaping, lands around 10-11 MB; 12 MB leaves
 *  headroom while rejecting abuse/bloat, like the report (1 MB) and
 *  playlists (8 MB) caps. */
export const MAX_CATALOG_BODY_BYTES = 12 * 1024 * 1024;

/** The entry_key charset: a publisher-chosen slug (SoulSync sends a
 *  sha256 hex key). No slashes, whitespace, or anything else that
 *  could blur the path segment the key also travels in. */
export const CATALOG_ENTRY_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type CatalogMode = "mirror" | "stream";

export interface CatalogTrack {
  title: string;
  artist: string;
  album?: string;
  duration_ms?: number;
  mbid?: string;
}

export interface CatalogPublishInput {
  entry_key: string;
  name: string;
  description: string;
  owner_name: string;
  server_name: string;
  mode: CatalogMode;
  /** Auto-computed genre tags (validated, trimmed, deduped). */
  genres: string[];
  /** Owner-written tags (normalized: trimmed, lowercased, deduped). */
  user_tags: string[];
  share_url: string;
  tracks: CatalogTrack[];
}

export type CatalogValidationResult =
  | { ok: true; value: CatalogPublishInput }
  | { ok: false; errors: string[] };

const CATALOG_FIELDS = [
  "entry_key",
  "name",
  "description",
  "owner_name",
  "server_name",
  "mode",
  "genres",
  "user_tags",
  "share_url",
  "tracks",
];

const CATALOG_TRACK_FIELDS = ["title", "artist", "album", "duration_ms", "mbid"];

function isStringWithin(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxChars &&
    !hasUnsafeStringChars(value)
  );
}

/** A share URL must be an absolute http(s) URL with no userinfo: a
 *  `user:pass@host` URL would smuggle credentials into a public
 *  catalog and into every client that renders the link. */
function isShareUrl(value: unknown): value is string {
  if (!isNonEmptyString(value, MAX_CATALOG_SHARE_URL_CHARS)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  return true;
}

/** A non-empty string that is not whitespace-only: a name or title
 *  made of spaces is empty for every display purpose. */
function isNonBlankString(value: unknown, maxChars: number): value is string {
  return isNonEmptyString(value, maxChars) && value.trim().length > 0;
}

function validateCatalogTrack(
  raw: unknown,
  path: string,
  errors: string[],
): CatalogTrack | null {
  if (!isPlainObject(raw)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!CATALOG_TRACK_FIELDS.includes(key)) {
      errors.push(`${path} has unknown field: ${key}`);
    }
  }
  let ok = true;
  if (!isNonBlankString(raw.title, MAX_CATALOG_TRACK_FIELD_CHARS)) {
    errors.push(
      `${path}.title must be a non-empty string of at most ${MAX_CATALOG_TRACK_FIELD_CHARS} chars`,
    );
    ok = false;
  }
  if (!isNonBlankString(raw.artist, MAX_CATALOG_TRACK_FIELD_CHARS)) {
    errors.push(
      `${path}.artist must be a non-empty string of at most ${MAX_CATALOG_TRACK_FIELD_CHARS} chars`,
    );
    ok = false;
  }
  if (raw.album !== undefined && !isStringWithin(raw.album, MAX_CATALOG_TRACK_FIELD_CHARS)) {
    errors.push(
      `${path}.album must be a string of at most ${MAX_CATALOG_TRACK_FIELD_CHARS} chars`,
    );
    ok = false;
  }
  if (raw.duration_ms !== undefined) {
    if (
      typeof raw.duration_ms !== "number" ||
      !Number.isInteger(raw.duration_ms) ||
      raw.duration_ms < 0 ||
      raw.duration_ms > MAX_CATALOG_TRACK_DURATION_MS
    ) {
      errors.push(
        `${path}.duration_ms must be an integer between 0 and ${MAX_CATALOG_TRACK_DURATION_MS}`,
      );
      ok = false;
    }
  }
  // mbid is an opaque publisher-supplied string (at most
  // MAX_CATALOG_TRACK_MBID_CHARS chars), NOT a validated MusicBrainz
  // ID: consumers must validate it themselves before treating it as
  // an MBID (e.g. looking it up against MusicBrainz).
  if (raw.mbid !== undefined && !isNonEmptyString(raw.mbid, MAX_CATALOG_TRACK_MBID_CHARS)) {
    errors.push(
      `${path}.mbid must be a non-empty string of at most ${MAX_CATALOG_TRACK_MBID_CHARS} chars`,
    );
    ok = false;
  }
  if (!ok) return null;
  const track: CatalogTrack = {
    title: raw.title as string,
    artist: raw.artist as string,
  };
  if (raw.album !== undefined) track.album = raw.album as string;
  if (raw.duration_ms !== undefined) track.duration_ms = raw.duration_ms as number;
  if (raw.mbid !== undefined) track.mbid = raw.mbid as string;
  return track;
}

/**
 * Validate an untrusted PUT /v1/catalog/playlists/:entryKey payload.
 *
 * Same strict style as validatePlaylistsPublish: unknown fields are
 * rejected at every level. `track_count` is NOT accepted here at all —
 * the server derives it from tracks.length, so a client can never
 * publish a count that disagrees with the tracks it sent.
 */
export function validateCatalogPublish(input: unknown): CatalogValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["payload must be a JSON object"] };
  }
  for (const key of Object.keys(input)) {
    if (!CATALOG_FIELDS.includes(key)) {
      errors.push(`unknown field: ${key}`);
    }
  }
  if (
    !isNonBlankString(input.entry_key, MAX_CATALOG_ENTRY_KEY_CHARS) ||
    !CATALOG_ENTRY_KEY_PATTERN.test(input.entry_key as string)
  ) {
    errors.push(
      `entry_key must match ${CATALOG_ENTRY_KEY_PATTERN} (letters, digits, dot, underscore, hyphen; at most ${MAX_CATALOG_ENTRY_KEY_CHARS} chars)`,
    );
  }
  if (!isNonBlankString(input.name, MAX_CATALOG_NAME_CHARS)) {
    errors.push(
      `name must be a non-empty string of at most ${MAX_CATALOG_NAME_CHARS} chars`,
    );
  }
  if (input.description !== undefined && !isStringWithin(input.description, MAX_CATALOG_DESCRIPTION_CHARS)) {
    errors.push(
      `description must be a string of at most ${MAX_CATALOG_DESCRIPTION_CHARS} chars`,
    );
  }
  if (!isNonBlankString(input.owner_name, MAX_CATALOG_OWNER_NAME_CHARS)) {
    errors.push(
      `owner_name must be a non-empty string of at most ${MAX_CATALOG_OWNER_NAME_CHARS} chars`,
    );
  }
  if (input.server_name !== undefined && !isStringWithin(input.server_name, MAX_CATALOG_SERVER_NAME_CHARS)) {
    errors.push(
      `server_name must be a string of at most ${MAX_CATALOG_SERVER_NAME_CHARS} chars`,
    );
  }
  if (input.mode !== "mirror" && input.mode !== "stream") {
    errors.push("mode must be one of: mirror, stream");
  }
  // Genres: optional; at most MAX_CATALOG_GENRES strings AFTER
  // dedupe, each non-blank after trimming and at most
  // MAX_CATALOG_GENRE_CHARS chars. Stored trimmed, deduped
  // preserving order (first occurrence's case kept; the dedupe key
  // is the lowercased value, so "Rock"/"rock"/"ROCK" are one
  // genre). The count cap applies to the deduped list, matching
  // user_tags below. Items carrying characters Postgres cannot
  // store (hasUnsafeStringChars) are rejected here, never at
  // insert time.
  let genres: string[] = [];
  if (input.genres !== undefined) {
    if (!Array.isArray(input.genres)) {
      errors.push("genres must be an array");
    } else {
      const seen = new Set<string>();
      for (const [j, rawGenre] of input.genres.entries()) {
        if (typeof rawGenre !== "string" || rawGenre.trim().length === 0 || rawGenre.trim().length > MAX_CATALOG_GENRE_CHARS || hasUnsafeStringChars(rawGenre.trim())) {
          errors.push(
            `genres[${j}] must be a non-blank string of at most ${MAX_CATALOG_GENRE_CHARS} chars`,
          );
          continue;
        }
        const genre = rawGenre.trim();
        const key = genre.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          genres.push(genre);
        }
      }
      if (genres.length > MAX_CATALOG_GENRES) {
        errors.push(`genres exceeds max of ${MAX_CATALOG_GENRES} per catalog entry`);
      }
    }
  }
  // User tags: optional; normalized on ingest FIRST (trim, lowercase,
  // drop blanks, dedupe preserving order), and the caps are enforced
  // on the normalized list: at most MAX_CATALOG_USER_TAGS tags, each
  // at most MAX_CATALOG_USER_TAG_CHARS chars.
  let userTags: string[] = [];
  if (input.user_tags !== undefined) {
    if (!Array.isArray(input.user_tags)) {
      errors.push("user_tags must be an array");
    } else if (input.user_tags.length > MAX_CATALOG_USER_TAGS_RAW) {
      errors.push(
        `user_tags exceeds max raw length of ${MAX_CATALOG_USER_TAGS_RAW} per catalog entry`,
      );
    } else {
      const seen = new Set<string>();
      let badItem = false;
      for (const [j, rawTag] of input.user_tags.entries()) {
        if (typeof rawTag !== "string") {
          errors.push(`user_tags[${j}] must be a string`);
          badItem = true;
          continue;
        }
        const tag = rawTag.trim().toLowerCase();
        if (hasUnsafeStringChars(tag)) {
          // Characters Postgres cannot store (control characters,
          // lone surrogates) are a hard error, not a silent drop:
          // silently dropping would publish a different tag set
          // than the owner sent, and passing them through would
          // 500 at insert time.
          errors.push(
            `user_tags[${j}] must not contain control characters or lone surrogates`,
          );
          badItem = true;
          continue;
        }
        if (tag.length === 0 || seen.has(tag)) continue;
        seen.add(tag);
        userTags.push(tag);
      }
      if (!badItem) {
        if (userTags.length > MAX_CATALOG_USER_TAGS) {
          errors.push(`user_tags exceeds max of ${MAX_CATALOG_USER_TAGS} per catalog entry`);
        }
        userTags.forEach((tag, j) => {
          if (tag.length > MAX_CATALOG_USER_TAG_CHARS) {
            errors.push(
              `user_tags[${j}] must be at most ${MAX_CATALOG_USER_TAG_CHARS} chars`,
            );
          }
        });
      }
    }
  }
  if (!isShareUrl(input.share_url)) {
    errors.push(
      `share_url must be an http(s) URL of at most ${MAX_CATALOG_SHARE_URL_CHARS} chars, without userinfo`,
    );
  }
  let tracks: CatalogTrack[] | null = null;
  if (!Array.isArray(input.tracks)) {
    errors.push("tracks must be an array");
  } else if (input.tracks.length > MAX_CATALOG_TRACKS) {
    errors.push(`tracks exceeds max of ${MAX_CATALOG_TRACKS} per catalog entry`);
  } else {
    tracks = [];
    input.tracks.forEach((rawTrack, j) => {
      const track = validateCatalogTrack(rawTrack, `tracks[${j}]`, errors);
      if (track) tracks!.push(track);
    });
  }

  if (errors.length > 0 || tracks === null) return { ok: false, errors };
  return {
    ok: true,
    value: {
      entry_key: input.entry_key as string,
      name: input.name as string,
      description: (input.description as string | undefined) ?? "",
      owner_name: input.owner_name as string,
      server_name: (input.server_name as string | undefined) ?? "",
      mode: input.mode as CatalogMode,
      genres,
      user_tags: userTags,
      share_url: input.share_url as string,
      tracks,
    },
  };
}

/** The lowercase text a catalog search matches against beyond the
 *  entry's own name/owner columns: playlist name, owner, server, the
 *  genre tags, the user tags, and every track's title, artist, and
 *  album. Built server-side from the validated entry only. */
export function catalogSearchText(value: {
  name: string;
  owner_name: string;
  server_name: string;
  genres?: string[];
  user_tags?: string[];
  tracks: CatalogTrack[];
}): string {
  const parts: string[] = [
    value.name,
    value.owner_name,
    value.server_name,
    ...(value.genres ?? []),
    ...(value.user_tags ?? []),
  ];
  for (const track of value.tracks) {
    parts.push(track.title, track.artist);
    if (track.album !== undefined) parts.push(track.album);
  }
  return parts.join("\n").toLowerCase();
}

/* ------------------------------------------------------------------ */
/* MetaSync-only access: node signatures + pool access tokens (§3A)    */
/*                                                                     */
/* The exchange (§3A.4) trades a raw portal key — presented once,      */
/* together with a fresh Ed25519 signature from the node bound to      */
/* that key — for a short-lived pool-signed access token. Routine      */
/* calls carry the token plus a fresh node signature, never the raw    */
/* key. Signatures, tokens and bindings are door checks only (P7):     */
/* nothing in this section is ever written to a SIN data table.        */
/* ------------------------------------------------------------------ */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type JsonWebKeyInput,
  type KeyObject,
} from "node:crypto";

/** Access-token lifetime at launch (§3A.4): 24 hours. */
export const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

/** Node-signature clock window (§3A.2): ±5 minutes. */
export const NODE_TIMESTAMP_WINDOW_SECONDS = 5 * 60;

/** Scopes a user portal key can receive at exchange (§3A.4). */
export const USER_TOKEN_SCOPES = [
  "report:write",
  "index:read",
  "playlists:read",
  "whoami:read",
  "meta:read",
  "catalog:read",
  "catalog:publish",
  "social:read",
  "social:write",
] as const;

/** Scopes the official MetaSync receives when it exchanges its admin
 *  credential (§3A.4): the user scopes plus aggregation + publishing. */
export const ADMIN_TOKEN_SCOPES = [
  ...USER_TOKEN_SCOPES,
  "aggregate:write",
  "playlists:publish",
] as const;

export type TokenScope =
  | (typeof USER_TOKEN_SCOPES)[number]
  | "aggregate:write"
  | "playlists:publish";

/** The exact claim set of a SIN access token (§3A.4) — nothing else. */
export interface AccessTokenClaims {
  key_id: string;
  node_id: string;
  scopes: string[];
  exp: number;
  iat: number;
}

const BASE64URL_SHAPE = /^[A-Za-z0-9_-]+={0,2}$/;

/** Encode bytes as base64url (unpadded, the JWS convention). */
export function base64UrlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return bytes.toString("base64url");
}

/**
 * Strict base64url decode. Accepts optional padding (some clients emit
 * padded urlsafe base64) but rejects anything that does not re-encode
 * to the same value, so malformed or non-canonical input cannot slip
 * through Node's lenient decoder.
 */
export function decodeBase64Url(
  value: unknown,
  expectedLength?: number,
): Buffer | null {
  if (typeof value !== "string" || !BASE64URL_SHAPE.test(value)) return null;
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(unpadded, "base64url");
  } catch {
    return null;
  }
  if (bytes.toString("base64url") !== unpadded) return null;
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    return null;
  }
  return bytes;
}

const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Strict standard-base64 decode, the decodeBase64Url discipline for
 * the classic alphabet: optional padding, but the value must
 * re-encode to itself, so Node's lenient decoder cannot smuggle
 * malformed input through. Returns null on anything malformed.
 */
export function decodeBase64Strict(
  value: unknown,
  expectedLength?: number,
): Buffer | null {
  if (typeof value !== "string" || !BASE64_SHAPE.test(value)) return null;
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(unpadded, "base64");
  } catch {
    return null;
  }
  if (bytes.toString("base64").replace(/=+$/, "") !== unpadded) return null;
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    return null;
  }
  return bytes;
}

/**
 * Decode an opaque envelope field that a client may have encoded in
 * either base64 alphabet (the sealed box is opaque to SIN; both
 * alphabets are "base64" for validation purposes). Strict in
 * whichever alphabet the value arrived in.
 */
export function decodeBase64Either(
  value: unknown,
  expectedLength?: number,
): Buffer | null {
  return decodeBase64Strict(value, expectedLength) ?? decodeBase64Url(value, expectedLength);
}

/** SHA-256 hex of a string or byte buffer. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** node_id (§3A.2): SHA-256 hex of the node's raw Ed25519 public key. */
export function nodeIdForPublicKey(publicKeyRaw: Uint8Array): string {
  return sha256Hex(publicKeyRaw);
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Build a verify-ready KeyObject from a raw 32-byte Ed25519 public key. */
export function ed25519PublicKeyObject(publicKeyRaw: Uint8Array): KeyObject | null {
  if (publicKeyRaw.length !== 32) return null;
  try {
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyRaw)]),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
}

/**
 * The canonical string a node signs (shared contract):
 *   METHOD "\n" PATH+QUERY "\n" TIMESTAMP "\n" NONCE "\n" SHA256_HEX(body)
 * The body hash covers the raw request body; an empty body (GETs) is
 * the SHA-256 of "".
 */
export function canonicalNodeRequest(
  method: string,
  pathAndQuery: string,
  timestamp: string,
  nonce: string,
  body: string | Uint8Array,
): string {
  return [
    method.toUpperCase(),
    pathAndQuery,
    timestamp,
    nonce,
    sha256Hex(body),
  ].join("\n");
}

/** Verify an Ed25519 node signature over the canonical request string. */
export function verifyNodeSignature(input: {
  publicKeyRaw: Uint8Array;
  method: string;
  pathAndQuery: string;
  timestamp: string;
  nonce: string;
  body: string | Uint8Array;
  signature: Uint8Array;
}): boolean {
  const key = ed25519PublicKeyObject(input.publicKeyRaw);
  if (!key || input.signature.length !== 64) return false;
  const canonical = canonicalNodeRequest(
    input.method,
    input.pathAndQuery,
    input.timestamp,
    input.nonce,
    input.body,
  );
  try {
    return cryptoVerify(null, Buffer.from(canonical, "utf8"), key, Buffer.from(input.signature));
  } catch {
    return false;
  }
}

/** True when a unix-seconds timestamp is inside the ±5-minute window. */
export function isTimestampWithinWindow(
  timestampSeconds: number,
  now: Date,
  windowSeconds: number = NODE_TIMESTAMP_WINDOW_SECONDS,
): boolean {
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds < 0) {
    return false;
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  return Math.abs(nowSeconds - timestampSeconds) <= windowSeconds;
}

/**
 * Load the pool's token-signing private key from SIN_TOKEN_PRIVATE_KEY.
 * Accepted formats (all are things node:crypto produces or consumes):
 *   - base64url of the raw 32-byte private seed (the JWK `d` value);
 *   - base64url of a PKCS#8 DER export;
 *   - a JWK JSON string ({"kty":"OKP","crv":"Ed25519","d":…,"x":…});
 *   - a PEM string (actual newlines, or literal \n escapes from env
 *     files). A base64url wrapper around either text form also works.
 * Returns null for anything unset, malformed, or not Ed25519 — callers
 * fail closed (503 token_not_configured).
 */
export function loadPoolTokenPrivateKey(
  rawEnv: string | undefined,
): KeyObject | null {
  if (!rawEnv) return null;
  const value = rawEnv.trim();
  if (!value) return null;
  try {
    let key: KeyObject;
    if (value.startsWith("{")) {
      key = createPrivateKey({
        key: JSON.parse(value) as JsonWebKeyInput["key"],
        format: "jwk",
      });
    } else if (value.startsWith("-----")) {
      key = createPrivateKey(value.replace(/\\n/g, "\n"));
    } else {
      const decoded = decodeBase64Url(value);
      if (!decoded) return null;
      const asText = decoded.toString("utf8").trim();
      if (asText.startsWith("{") || asText.startsWith("-----")) {
        return loadPoolTokenPrivateKey(asText);
      }
      key =
        decoded.length === 32
          ? createPrivateKey({
              key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded]),
              format: "der",
              type: "pkcs8",
            })
          : createPrivateKey({ key: decoded, format: "der", type: "pkcs8" });
    }
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

/** The pool's raw 32-byte Ed25519 public key, derived from its private key. */
export function poolTokenPublicKeyRaw(privateKey: KeyObject): Buffer | null {
  try {
    const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as {
      x?: string;
    };
    if (!jwk.x) return null;
    return decodeBase64Url(jwk.x, 32);
  } catch {
    return null;
  }
}

/** Issue a signed access token. Returns the compact token + its expiry. */
export function issueAccessToken(
  privateKey: KeyObject,
  input: { keyId: string; nodeId: string; scopes: readonly string[] },
  now: Date = new Date(),
): { accessToken: string; expiresAt: Date; claims: AccessTokenClaims } {
  const iat = Math.floor(now.getTime() / 1000);
  const claims: AccessTokenClaims = {
    key_id: input.keyId,
    node_id: input.nodeId,
    scopes: [...input.scopes],
    exp: iat + ACCESS_TOKEN_TTL_SECONDS,
    iat,
  };
  const header = { alg: "EdDSA", typ: "SIN" };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claims))}`;
  const signature = cryptoSign(null, Buffer.from(signingInput, "utf8"), privateKey);
  return {
    accessToken: `${signingInput}.${base64UrlEncode(signature)}`,
    expiresAt: new Date(claims.exp * 1000),
    claims,
  };
}

/**
 * Verify a compact access token against the pool's key. Returns the
 * claims, or null for malformed / wrongly signed / expired tokens —
 * callers collapse every failure to the same 401 (no oracle). NOTE:
 * this checks the token itself only; the per-request key-status and
 * binding check (§3A.4 immediate death) is the caller's job.
 */
export function verifyAccessToken(
  token: unknown,
  privateKey: KeyObject,
  now: Date = new Date(),
): AccessTokenClaims | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const signature = decodeBase64Url(signaturePart, 64);
  if (!signature) return null;
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    typeof header !== "object" || header === null ||
    (header as { alg?: unknown }).alg !== "EdDSA" ||
    (header as { typ?: unknown }).typ !== "SIN"
  ) {
    return null;
  }
  try {
    const ok = cryptoVerify(
      null,
      Buffer.from(`${headerPart}.${payloadPart}`, "utf8"),
      createPublicKey(privateKey),
      signature,
    );
    if (!ok) return null;
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const claims = payload as Partial<AccessTokenClaims>;
  if (
    typeof claims.key_id !== "string" || claims.key_id.length === 0 ||
    typeof claims.node_id !== "string" || claims.node_id.length === 0 ||
    !Array.isArray(claims.scopes) ||
    !claims.scopes.every((s) => typeof s === "string") ||
    typeof claims.exp !== "number" || !Number.isSafeInteger(claims.exp) ||
    typeof claims.iat !== "number" || !Number.isSafeInteger(claims.iat) ||
    claims.iat > claims.exp
  ) {
    return null;
  }
  if (claims.exp <= Math.floor(now.getTime() / 1000)) return null;
  return claims as AccessTokenClaims;
}

/* ------------------------------------------------------------------ */
/* Metadata network issuance (§9/§10): binding attestations and the    */
/* issuer-signed revocation list. The pool is the only issuer in v1    */
/* and signs both objects with the SAME Ed25519 key as access tokens   */
/* (SIN_TOKEN_PRIVATE_KEY). The canonical signed bytes are pinned by   */
/* the node and relay packages (node/metasync_node/attestation.py,     */
/* relay/metasync_relay/revocations.py) and by the conformance         */
/* vectors in node/tests/test_meta_conformance.py — the TypeScript     */
/* issuer must reproduce them byte for byte, and the tests in          */
/* tests/sin-meta-issuance.test.ts pin the same literals here.         */
/* ------------------------------------------------------------------ */

/** The issuer id in every signed metadata object. fly.toml adopts it
 *  as RELAY_ISSUER_ID; verifiers holding this id drop anything naming
 *  another, so it must never change once shipped. */
export const META_ISSUER_ID = "metasync";

/** Attestation lifetime (§9): 7 days from issuance. Nodes accept a
 *  window up to twice this; the pool always issues exactly this. */
export const ATTESTATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export const ATTESTATION_SIGNING_CONTEXT = "metasync-attestation";
export const REVOCATION_SIGNING_CONTEXT = "metasync-revocations";

export interface BindingAttestation {
  issuer: string;
  node_key: string;
  bound_at: number;
  issued_at: number;
  expires: number;
  sig: string;
}

/** The canonical bytes the pool signs for one attestation: six lines,
 *  each newline-terminated including the last. Mirrors
 *  attestation_signing_text in node/metasync_node/attestation.py. */
export function attestationSigningText(
  issuer: string,
  nodeKey: string,
  boundAt: number,
  issuedAt: number,
  expires: number,
): string {
  return (
    [
      ATTESTATION_SIGNING_CONTEXT,
      issuer,
      nodeKey,
      String(boundAt),
      String(issuedAt),
      String(expires),
    ].join("\n") + "\n"
  );
}

/**
 * Issue one binding attestation for a bound portal key.
 *
 * `nodeKeyRaw` is the DECODED RAW BYTES of the bound node's Ed25519
 * public key (the exchange's verified expected key); `node_key` on
 * the wire is re-encoded from those bytes — never copied from the
 * stored bound_node_public_key column, which holds the header string
 * exactly as the node sent it at binding time, un-normalised, and
 * which the node compares byte for byte. `boundAt` is the portal
 * row's bound_at (a timestamptz in the DB): the wire value is integer
 * Unix epoch seconds derived from it — never a timestamp string,
 * never the current time; standing is computed from it, so it must
 * not move across renewals. Returns null (the exchange then omits the
 * field and the node simply keeps no attestation) for a malformed key
 * or a bound_at after the issuance instant, both of which the node
 * would silently drop anyway.
 */
export function buildBindingAttestation(
  privateKey: KeyObject,
  input: { nodeKeyRaw: Uint8Array; boundAt: Date; now?: Date },
): BindingAttestation | null {
  if (input.nodeKeyRaw.length !== 32) return null;
  const boundAt = Math.floor(input.boundAt.getTime() / 1000);
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (!Number.isSafeInteger(boundAt) || boundAt < 0 || boundAt > issuedAt) {
    return null;
  }
  const expires = issuedAt + ATTESTATION_TTL_SECONDS;
  const nodeKey = base64UrlEncode(input.nodeKeyRaw);
  const signature = cryptoSign(
    null,
    Buffer.from(
      attestationSigningText(META_ISSUER_ID, nodeKey, boundAt, issuedAt, expires),
      "utf8",
    ),
    privateKey,
  );
  return {
    issuer: META_ISSUER_ID,
    node_key: nodeKey,
    bound_at: boundAt,
    issued_at: issuedAt,
    expires,
    sig: base64UrlEncode(signature),
  };
}

export interface RevocationListObject {
  issuer: string;
  seq: number;
  issued_at: number;
  keys: string[];
  sig: string;
}

/** The canonical bytes the issuer signs for one revocation list:
 *  context line, issuer, seq, issued_at, then the sorted
 *  de-duplicated node ids, one per line, newline-terminated. Mirrors
 *  list_signing_text in relay/metasync_relay/revocations.py. */
export function revocationListSigningText(
  issuer: string,
  seq: number,
  issuedAt: number,
  keys: readonly string[],
): string {
  const lines = [
    REVOCATION_SIGNING_CONTEXT,
    issuer,
    String(seq),
    String(issuedAt),
    ...[...new Set(keys)].sort(),
  ];
  return lines.join("\n") + "\n";
}

/** Sign one revocation list with the pool key. `keys` are lowercase
 *  hex SHA-256 node ids; the wire form carries them sorted. */
export function signRevocationList(
  privateKey: KeyObject,
  input: { seq: number; issuedAt: number; keys: readonly string[] },
): RevocationListObject {
  const keys = [...new Set(input.keys)].sort();
  const signature = cryptoSign(
    null,
    Buffer.from(
      revocationListSigningText(META_ISSUER_ID, input.seq, input.issuedAt, keys),
      "utf8",
    ),
    privateKey,
  );
  return {
    issuer: META_ISSUER_ID,
    seq: input.seq,
    issued_at: input.issuedAt,
    keys,
    sig: base64UrlEncode(signature),
  };
}

/* ------------------------------------------------------------------ */
/* Composer: weekly chart selection (auto-publish)                     */
/*                                                                     */
/* The composer turns one week's k-filtered aggregates into chart      */
/* specs: ranked MBID lists, nothing more. Turning MBIDs into track    */
/* lists is the resolver's job (mb.ts); a spec only publishes once     */
/* every item on it has resolved. Work that is identical for every     */
/* user happens once, here in the middle.                              */
/* ------------------------------------------------------------------ */

export const CHART_ALBUM_LIMIT = 25;
export const CHART_ARTIST_LIMIT = 10;
export const CHART_MIN_EDITION_ITEMS = 8;
/** A published playlist holds at most this many tracks: a chart's 25
 *  albums at 2 tracks each (mb.ts CHART_TRACKS_PER_ALBUM). */
export const CHART_MAX_TRACKS = 50;
export const RISING_GROWTH_FACTOR = 2;

export interface ChartItem {
  mbid: string;
  kind: "release-group" | "artist";
  score: number;
  /** "public" = a cold-start fill from ListenBrainz's public weekly
   *  statistics (fillFromPublic); absent = counted by the SIN network. */
  source?: "public";
}

export interface ChartSpec {
  key: string;
  name: string;
  items: ChartItem[];
  /** An edition's base chart key ("trending" for "trending-rock"). */
  base?: string;
}

function sumsFor(
  aggregates: AggregateRow[],
  week: string,
  signals: readonly SignalType[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of aggregates) {
    if (a.week !== week || !signals.includes(a.signal)) continue;
    out.set(a.mbid, (out.get(a.mbid) ?? 0) + a.nodeCount);
  }
  return out;
}

/**
 * Per-MBID heat for one week without the watchlist component (release-group
 * charts): max(wishlist_add, download_grab). See heatOf for the rationale.
 */
function grabHeatSums(aggregates: AggregateRow[], week: string): Map<string, number> {
  const wish = sumsFor(aggregates, week, ["wishlist_add"]);
  const grab = sumsFor(aggregates, week, ["download_grab"]);
  const out = new Map<string, number>();
  for (const mbid of new Set([...wish.keys(), ...grab.keys()])) {
    out.set(mbid, Math.max(wish.get(mbid) ?? 0, grab.get(mbid) ?? 0));
  }
  return out;
}

function topItems(
  sums: Map<string, number>,
  kind: ChartItem["kind"],
  limit: number,
): ChartItem[] {
  return [...sums.entries()]
    .map(([mbid, score]) => ({ mbid, kind, score }))
    .sort((a, b) => b.score - a.score || a.mbid.localeCompare(b.mbid))
    .slice(0, limit);
}

/** How many installs reported a week, and how many of them share drop
 *  signals (report_populations). Counts only: never which installs. */
export interface WeekPopulation {
  reports: number;
  churnOptin: number;
}

/** Churn is reported by the opted-in share only; one drop stands for
 *  reports/churnOptin drops across everyone. Capped, so a handful of
 *  opted-in installs can never multiply a drop past CHURN_SCALE_MAX.
 *  No population data (weeks before it was counted) means 1, the old
 *  unscaled rule. */
export const CHURN_SCALE_MAX = 5;
export function churnScale(population?: WeekPopulation): number {
  if (!population || population.churnOptin <= 0 || population.reports <= 0) return 1;
  return Math.min(CHURN_SCALE_MAX, Math.max(1, population.reports / population.churnOptin));
}

/**
 * Build the week's flagship chart specs from k-filtered aggregates.
 * Trending here ranks release groups by heat (max of wishlist adds and
 * download grabs) scored against
 * prior weeks (artists chart separately as Breakouts); the public index
 * blends kinds for display, a playlist cannot.
 */
export function selectChartSpecs(
  aggregates: AggregateRow[],
  week: string,
  priorWeeks: string[],
  previousWeek: string | null,
  population?: WeekPopulation,
): ChartSpec[] {
  const specs: ChartSpec[] = [];
  const push = (key: string, name: string, items: ChartItem[]) => {
    if (items.length > 0) specs.push({ key, name, items });
  };

  push(
    "most-wanted",
    "Most Wanted",
    computeMostWanted(aggregates, week)
      .slice(0, CHART_ALBUM_LIMIT)
      .map((i) => ({ mbid: i.mbid, kind: "release-group" as const, score: i.nodeCount })),
  );

  // Loved & Kept: albums that passed 14 days in installs' libraries this
  // week (import_keep fires once per album, at that mark), net of churn
  // (also once per album, at the drop). download_churn aggregates only
  // exist for albums at/above k within the toggle-on population, so
  // subtracting them never mixes populations; where no churn aggregate
  // exists there is no dampening. Albums whose churn meets or beats
  // their keeps drop out. Churn is a ranking input only — never shown.
  //
  // Keeps come from every reporter, drops only from the opted-in share,
  // so raw churn undercounts drops by that share. churnScale scales it
  // back up from the week's population counts.
  const keeps = sumsFor(aggregates, week, ["import_keep"]);
  const churn = sumsFor(aggregates, week, ["download_churn"]);
  const scale = churnScale(population);
  const netKeeps = new Map<string, number>();
  for (const [mbid, keep] of keeps) {
    const net = keep - (churn.get(mbid) ?? 0) * scale;
    if (net > 0) netKeeps.set(mbid, net);
  }
  push(
    "loved-and-kept",
    "Loved & Kept",
    topItems(netKeeps, "release-group", CHART_ALBUM_LIMIT),
  );

  push(
    "just-landed",
    "Just Landed",
    topItems(sumsFor(aggregates, week, ["recent_add"]), "release-group", CHART_ALBUM_LIMIT),
  );

  // On Repeat: albums the most installs actually played this week
  // (listen_album — opt-in on the node, DESIGN-LISTEN-SIGNALS.md). Like
  // churn, it only exists where >= k opted-in installs played the album.
  push(
    "on-repeat",
    "On Repeat",
    topItems(sumsFor(aggregates, week, ["listen_album"]), "release-group", CHART_ALBUM_LIMIT),
  );

  // Trending: this week's heat per release group (max of wishlist adds
  // and download grabs — see grabHeatSums), scored against the same
  // group's heat in each prior week (trendingScore).
  const adds = grabHeatSums(aggregates, week);
  const priorByMbid = new Map<string, Map<string, number>>();
  for (const w of priorWeeks) {
    for (const [mbid, count] of grabHeatSums(aggregates, w)) {
      let byWeek = priorByMbid.get(mbid);
      if (!byWeek) {
        byWeek = new Map<string, number>();
        priorByMbid.set(mbid, byWeek);
      }
      byWeek.set(w, count);
    }
  }
  const trending = [...adds.entries()]
    .map(([mbid, count]) => ({
      mbid,
      kind: "release-group" as const,
      score: trendingScore(count, priorWeeks.map((w) => priorByMbid.get(mbid)?.get(w) ?? 0)),
      adds: count,
    }))
    .sort((a, b) => b.score - a.score || b.adds - a.adds || a.mbid.localeCompare(b.mbid))
    .slice(0, CHART_ALBUM_LIMIT)
    .map(({ mbid, kind, score }) => ({ mbid, kind, score }));
  push("trending", "Trending in SoulSync", trending);

  if (previousWeek) {
    const demandSignals: readonly SignalType[] = ["wishlist_add", "hunt_demand", "recent_add"];
    const cur = sumsFor(aggregates, week, demandSignals);
    const prev = sumsFor(aggregates, previousWeek, demandSignals);
    const rising = [...cur.entries()]
      .map(([mbid, count]) => {
        const before = prev.get(mbid) ?? 0;
        return { mbid, count, growth: before === 0 ? Infinity : count / before };
      })
      .filter((r) => r.growth === Infinity || r.growth >= RISING_GROWTH_FACTOR)
      .sort((a, b) => b.growth - a.growth || b.count - a.count || a.mbid.localeCompare(b.mbid))
      .slice(0, CHART_ALBUM_LIMIT)
      .map((r) => ({ mbid: r.mbid, kind: "release-group" as const, score: r.count }));
    push("rising", "Rising Fast", rising);

    push(
      "breakouts",
      "Breakout Artists",
      computeBreakouts(aggregates, week, previousWeek)
        .slice(0, CHART_ARTIST_LIMIT)
        .map((i) => ({ mbid: i.mbid, kind: "artist" as const, score: i.nodeCount })),
    );
  }

  return specs;
}

/** Resolved public facts about one charted MBID (from MusicBrainz). */
export interface ResolvedMeta {
  genre?: string;
  year?: number;
}

export function slugifyGenre(genre: string): string {
  return genre
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const GENRE_DISPLAY: Record<string, string> = { "r&b": "R&B" };

export function genreDisplay(genre: string): string {
  const lower = genre.toLowerCase();
  if (GENRE_DISPLAY[lower]) return GENRE_DISPLAY[lower];
  return lower.replace(/(^|[\s-])([a-z])/g, (_m, p1: string, p2: string) => p1 + p2.toUpperCase());
}

export function decadeLabel(year: number): string {
  return `${Math.floor(year / 10) * 10}s`;
}

/**
 * Genre and decade editions of the two flagship demand charts, built once
 * items have resolved metadata. An edition exists only when enough charted
 * items share the tag (CHART_MIN_EDITION_ITEMS): thin editions are noise,
 * and every item on them already cleared the k threshold individually.
 */
export function buildEditions(
  specs: ChartSpec[],
  meta: Map<string, ResolvedMeta>,
): ChartSpec[] {
  const editions: ChartSpec[] = [];
  for (const base of specs) {
    if (base.key !== "trending" && base.key !== "most-wanted" && base.key !== "just-landed") continue;
    const byGenre = new Map<string, ChartItem[]>();
    const byDecade = new Map<string, ChartItem[]>();
    for (const item of base.items) {
      if (item.kind !== "release-group") continue;
      const m = meta.get(item.mbid);
      if (!m) continue;
      if (m.genre) {
        const list = byGenre.get(m.genre) ?? [];
        list.push(item);
        byGenre.set(m.genre, list);
      }
      if (m.year !== undefined) {
        const label = decadeLabel(m.year);
        const list = byDecade.get(label) ?? [];
        list.push(item);
        byDecade.set(label, list);
      }
    }
    // An edition holding every item of its base is the base again under a
    // second name (every Just Landed album is from the 2020s): skip it.
    const distinct = (items: ChartItem[]) => items.length < base.items.length;
    for (const [genre, items] of byGenre) {
      if (items.length < CHART_MIN_EDITION_ITEMS || !distinct(items)) continue;
      editions.push({
        key: `${base.key}-${slugifyGenre(genre)}`,
        name: `${base.name.split(" in SoulSync")[0]}: ${genreDisplay(genre)}`,
        items,
        base: base.key,
      });
    }
    // Everything that just landed is from this decade: no decade editions.
    if (base.key === "just-landed") continue;
    for (const [label, items] of byDecade) {
      if (items.length < CHART_MIN_EDITION_ITEMS || !distinct(items)) continue;
      editions.push({
        key: `${base.key}-${label}`,
        name: `${base.name.split(" in SoulSync")[0]}: ${label}`,
        items,
        base: base.key,
      });
    }
  }
  return editions;
}

/** Share of a base chart's published tracks an edition may repeat. */
export const EDITION_MAX_OVERLAP = 0.8;

/** True when an edition's published tracks are mostly its base chart's
 *  again. buildEditions only sees candidates; the base publishes its top
 *  50 tracks, so an edition can differ on paper and still play the same
 *  songs (Just Landed: 2020s was Just Landed, 42 of 42). */
export function editionRepeatsBase(editionIds: string[], baseIds: string[]): boolean {
  if (baseIds.length === 0) return false;
  const base = new Set(baseIds);
  const shared = editionIds.filter((id) => base.has(id)).length;
  return shared >= EDITION_MAX_OVERLAP * baseIds.length;
}

/* ------------------------------------------------------------------ */
/* Cold start: public fill for the flagship charts                    */
/*                                                                     */
/* Nothing charts until k installs agree, so a young network publishes  */
/* empty playlists. Trending and Just Landed have an honest public      */
/* equivalent — what ListenBrainz's whole user base played last week,   */
/* and the recent releases among it — so while the network cannot fill  */
/* them, public items take the EMPTY slots only: network items always   */
/* rank first, and the public share falls to zero on its own as the     */
/* network grows. The playlist name says when public data is in it.     */
/* Editions are built from network items only.                          */
/* ------------------------------------------------------------------ */

/** The charts that get a public fill, their base names, and what the
 *  public source is for each. */
export const PUBLIC_FILL_CHARTS = {
  trending: "Trending in SoulSync",
  "just-landed": "Just Landed",
} as const;

export type PublicFillKey = keyof typeof PUBLIC_FILL_CHARTS;

/**
 * Top up a network chart with public candidates (ranked, release-group
 * MBIDs) to `limit` items, skipping anything the network already has.
 * `spec` may be undefined (nothing charted on the network yet).
 */
export function fillFromPublic(
  key: PublicFillKey,
  spec: ChartSpec | undefined,
  candidates: string[],
  limit: number = CHART_ALBUM_LIMIT,
): ChartSpec | undefined {
  const items: ChartItem[] = [...(spec?.items ?? [])];
  const have = new Set(items.map((i) => i.mbid));
  // Public items score below every network item, in their public order.
  for (const mbid of candidates) {
    if (items.length >= limit) break;
    const id = mbid.toLowerCase();
    if (have.has(id)) continue;
    have.add(id);
    items.push({ mbid: id, kind: "release-group", score: 0, source: "public" });
  }
  if (items.length === 0) return undefined;
  return { key, name: spec?.name ?? PUBLIC_FILL_CHARTS[key], items };
}

/**
 * The name a published chart carries, from what actually made it in:
 * pure network → the base name; part public → "· SoulSync + ListenBrainz";
 * all public → "· from ListenBrainz". Applies to the flagship charts and
 * to every edition built from them. Nobody should mistake ListenBrainz's
 * listening for SoulSync's.
 */
export function sourcedName(base: string, networkItems: number, publicItems: number): string {
  if (publicItems === 0) return base;
  const short = base.replace(/ in SoulSync$/, "");
  return networkItems === 0 ? `${short} · from ListenBrainz` : `${short} · SoulSync + ListenBrainz`;
}

/** sourcedName for a flagship fill chart, by key. */
export function chartDisplayName(key: PublicFillKey, networkItems: number, publicItems: number): string {
  return sourcedName(PUBLIC_FILL_CHARTS[key], networkItems, publicItems);
}

/**
 * Lay a chart's tracks out round by round: every item's best track first,
 * in chart order, then every item's second, and so on. The strongest songs
 * lead, one album never plays twice in a row, and the order moves only
 * when the chart does — unlike a shuffle, which would rewrite a synced
 * playlist every day. Duplicate track ids keep their first place.
 */
export function interleaveByRank<T extends { id: string }>(perItem: T[][], limit: number = CHART_MAX_TRACKS): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  const rounds = Math.max(0, ...perItem.map((tracks) => tracks.length));
  for (let round = 0; round < rounds && out.length < limit; round += 1) {
    for (const tracks of perItem) {
      const track = tracks[round];
      if (!track || seen.has(track.id)) continue;
      seen.add(track.id);
      out.push(track);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Top Tracks                                                          */
/*                                                                     */
/* The network's own song chart (listen_track,                       */
/* DESIGN-LISTEN-TRACK-SIGNALS.md §7) with ListenBrainz's public       */
/* weekly chart filling the slots the network leaves empty — the       */
/* same arrangement as the flagship album charts, and the same         */
/* sourced-name convention says which is which.                        */
/* ------------------------------------------------------------------ */

export const TOP_TRACKS_KEY = "top-tracks";
/** The chart's base name, when every track in it is the network's. */
export const TOP_TRACKS_BASE_NAME = "Top Tracks in SoulSync";
/** The all-public name — what the chart was called before listen_track
 *  existed, and still is whenever the network placed nothing. */
export const TOP_TRACKS_NAME = "Top Tracks · from ListenBrainz";
/** One artist's fan base can fill a raw weekly song chart (half of
 *  ListenBrainz's top 100 was one band the week this was built), so the
 *  chart takes at most this many songs per artist. */
export const TOP_TRACKS_PER_ARTIST = 2;
/** How many of the week's k-filtered listen_track counts the chart
 *  considers, best first, before the per-artist cap and the public
 *  fill shape the final CHART_MAX_TRACKS. */
export const TOP_TRACKS_NETWORK_LIMIT = 50;

export interface PublicRecordingRow {
  recording_mbid?: string | null;
  track_name?: string | null;
  artist_name?: string | null;
  artist_mbids?: string[] | null;
  release_name?: string | null;
  caa_release_mbid?: string | null;
}

/** One public row as a playlist track plus the keys the per-artist cap
 *  counts it under: the first artist MBID when the row carries one AND
 *  the artist name, always. An item spends against every key it has,
 *  so the same artist cannot take two slots under their MBID and two
 *  more under their name when different rows key them differently.
 *  Null for a row that cannot be a track at all. */
function publicRecordingTrack(
  row: PublicRecordingRow,
): { track: PlaylistTrack; artistKeys: string[] } | null {
  const id = row.recording_mbid?.toLowerCase();
  const name = row.track_name?.trim();
  const artist = row.artist_name?.trim();
  if (!id || !isUuidShape(id) || !name || !artist) return null;
  const cover = row.caa_release_mbid && isUuidShape(row.caa_release_mbid)
    ? `https://coverartarchive.org/release/${row.caa_release_mbid}/front-250`
    : undefined;
  const track: PlaylistTrack = { id, name: name.slice(0, MAX_TRACK_FIELD_CHARS), artists: [{ name: artist.slice(0, MAX_TRACK_FIELD_CHARS) }] };
  if (row.release_name?.trim()) {
    track.album = { name: row.release_name.trim().slice(0, MAX_TRACK_FIELD_CHARS), ...(cover ? { images: [{ url: cover }] } : {}) };
  }
  if (cover) track.image_url = cover;
  const artistKeys = new Set<string>();
  const mbidKey = row.artist_mbids?.[0]?.toLowerCase();
  if (mbidKey) artistKeys.add(mbidKey);
  artistKeys.add(artist.toLowerCase());
  return { track, artistKeys: [...artistKeys] };
}

/**
 * ListenBrainz's public weekly song chart as a playlist: ranked rows in,
 * the top CHART_MAX_TRACKS songs out, at most TOP_TRACKS_PER_ARTIST per
 * artist, rows without a recording MBID or a name skipped. Public
 * catalogue data only.
 */
export function topTracksFromRecordings(
  rows: PublicRecordingRow[],
  limit: number = CHART_MAX_TRACKS,
  perArtist: number = TOP_TRACKS_PER_ARTIST,
): PlaylistTrack[] {
  const out: PlaylistTrack[] = [];
  const seen = new Set<string>();
  const perArtistCount = new Map<string, number>();
  for (const row of rows) {
    if (out.length >= limit) break;
    const item = publicRecordingTrack(row);
    if (!item || seen.has(item.track.id)) continue;
    if (item.artistKeys.some((k) => (perArtistCount.get(k) ?? 0) >= perArtist)) continue;
    for (const k of item.artistKeys) perArtistCount.set(k, (perArtistCount.get(k) ?? 0) + 1);
    seen.add(item.track.id);
    out.push(item.track);
  }
  return out;
}

/** One network item for the Top Tracks merge: a recording that cleared
 *  k this week, already resolved to a playlist track by the composer,
 *  with the keys the per-artist cap counts it under (the recording's
 *  first artist MBID when it has one, and its artist name, always —
 *  the same dual keying as publicRecordingTrack). */
export interface NetworkRecordingTrack {
  track: PlaylistTrack;
  artistKeys: string[];
}

export interface MergedTopTracks {
  tracks: PlaylistTrack[];
  /** How many of the published tracks are the network's own. */
  networkCount: number;
  /** How many came from ListenBrainz's public chart. */
  publicCount: number;
}

/**
 * The week's Top Tracks: the network's resolved listen_track items
 * first, in network rank order, then ListenBrainz's public rows in
 * the slots left, skipping recordings the network already placed.
 * The per-artist cap applies across the whole merged chart, so a
 * network placement spends part of its artist's allowance. Pure:
 * resolution (and the pending discipline for unresolved network
 * items) is the composer's job, in index.ts.
 */
export function mergeTopTracks(
  network: NetworkRecordingTrack[],
  publicRows: PublicRecordingRow[],
  limit: number = CHART_MAX_TRACKS,
  perArtist: number = TOP_TRACKS_PER_ARTIST,
): MergedTopTracks {
  const tracks: PlaylistTrack[] = [];
  const seen = new Set<string>();
  const perArtistCount = new Map<string, number>();
  // Admit an item only if every artist key it carries is under the
  // cap, then spend against all of them (see publicRecordingTrack).
  const admit = (keys: string[]): boolean => {
    if (keys.some((k) => (perArtistCount.get(k) ?? 0) >= perArtist)) return false;
    for (const k of keys) perArtistCount.set(k, (perArtistCount.get(k) ?? 0) + 1);
    return true;
  };
  let networkCount = 0;
  for (const item of network) {
    if (tracks.length >= limit) break;
    const id = item.track.id.toLowerCase();
    if (seen.has(id)) continue;
    if (!admit(item.artistKeys)) continue;
    seen.add(id);
    tracks.push(item.track);
    networkCount += 1;
  }
  let publicCount = 0;
  for (const row of publicRows) {
    if (tracks.length >= limit) break;
    const item = publicRecordingTrack(row);
    if (!item || seen.has(item.track.id)) continue;
    if (!admit(item.artistKeys)) continue;
    seen.add(item.track.id);
    tracks.push(item.track);
    publicCount += 1;
  }
  return { tracks, networkCount, publicCount };
}

/**
 * The week's network Top Tracks candidates: listen_track counts for
 * `week` (aggregates are already k-filtered, so everything here is
 * publishable), best first, ties broken by MBID so the order is
 * stable. At most TOP_TRACKS_NETWORK_LIMIT of them.
 */
export function networkTopTrackItems(
  aggregates: AggregateRow[],
  week: string,
  limit: number = TOP_TRACKS_NETWORK_LIMIT,
): { mbid: string; nodeCount: number }[] {
  // Not topItems: these are recordings, and stamping them with an
  // album/artist ChartItem kind just to borrow the sort would hand
  // the next reader a kind field that lies.
  return [...sumsFor(aggregates, week, ["listen_track"]).entries()]
    .map(([mbid, score]) => ({ mbid, nodeCount: score }))
    .sort((a, b) => b.nodeCount - a.nodeCount || a.mbid.localeCompare(b.mbid))
    .slice(0, limit);
}

/** Private running counts are kept this long: once a week can no longer
 *  receive reports (REPORT_TOKEN_RETENTION_WEEKS), everything at or above
 *  k is already in `aggregates`, and the below-k remainder has no use. */
export const COUNT_RETENTION_WEEKS = REPORT_TOKEN_RETENTION_WEEKS;

/* ------------------------------------------------------------------ */
/* Social profiles (MetaSync Social v2, migration 0016)                */
/* ------------------------------------------------------------------ */

export const MAX_SOCIAL_PROFILE_BODY_BYTES = 128 * 1024;
export const SOCIAL_PROFILE_LIMIT = 10;
export const SOCIAL_STALE_DAYS = 90;
export const PRESENCE_TTL_SECONDS = 300;
export const HANDLE_HOLD_DAYS = 90;
export const MAX_FRIENDS = 250;
export const MAX_PENDING_OUTGOING = 50;
export const MAX_SOCIAL_PRESENCE_BODY_BYTES = 4 * 1024;

/* Social IM (migration 0018): sealed boxes SIN carries but can never
 * read. The retention numbers live here, named, in one place. */
export const MAX_SOCIAL_MESSAGE_CIPHERTEXT_BYTES = 16 * 1024;
export const SOCIAL_MESSAGE_NONCE_BYTES = 24;
export const SOCIAL_MESSAGE_QUEUE_CAP = 500;
export const SOCIAL_MESSAGE_RETENTION_DAYS = 30;
export const SOCIAL_MESSAGE_DELIVERED_GRACE_HOURS = 24;
export const SOCIAL_MESSAGE_PAGE_SIZE = 100;
export const MAX_SOCIAL_MESSAGE_ACK_IDS = 500;
export const MAX_SOCIAL_MESSAGE_BODY_BYTES = 64 * 1024;

export const RESERVED_HANDLES = new Set([
  "admin","administrator","soulsync","metasync","sin","ssync","support","help","official","staff","mod","moderator","system","root","api","connect","discover","social","friends","explore","about","privacy","terms",
]);

export const SOCIAL_HANDLE_PATTERN = /^[a-z0-9][a-z0-9._-]{2,23}$/;
export const SOCIAL_VISIBILITIES = ["public", "code_only", "friends_only"] as const;
export type SocialVisibility = (typeof SOCIAL_VISIBILITIES)[number];

/**
 * How a profile page is dressed: names only, never colours or addresses a
 * client could be made to load. SoulSync keeps the same two lists
 * (core/social/looks.py) and draws them. No value is the default template
 * with its own accent.
 */
export const SOCIAL_TEMPLATES = ["midnight", "sunset_vinyl", "clean_light", "neon_nights", "paper", "mono"] as const;
export const SOCIAL_ACCENTS = ["green", "purple", "blue", "cyan", "orange", "pink", "red", "yellow", "white"] as const;
const lookIn = (list: readonly string[], raw: unknown): string | null => (typeof raw === "string" && list.includes(raw) ? raw : null);

/**
 * SIN City created avatars (migration 0019): which face a profile wears,
 * the recipe for a created one, and the town zone its avatar stands in.
 * SIN stores the recipe (a style name plus one part index per category),
 * never a rendered image; every viewer's SoulSync stacks the parts
 * locally. A style reaches profiles only once its manifest entry lands
 * here: until then SIN refuses recipes written in it, and viewers render
 * those profiles in the house style (design-sin-city.md §5).
 */
export const SOCIAL_AVATAR_KINDS = ["photo", "created"] as const;
export const SOCIAL_AVATAR_ZONES = ["plaza", "arcade", "night_club", "lounge", "record_store", "theater"] as const;
export const SOCIAL_AVATAR_CATEGORIES = ["head", "body", "hair", "shirt", "pants", "shoes", "glasses", "earrings", "makeup"] as const;
export type SocialAvatarCategory = (typeof SOCIAL_AVATAR_CATEGORIES)[number];

/**
 * Shipped part counts per style, per category. Valid indexes run
 * 0 .. count-1 in every category; index 0 in glasses, earrings and
 * makeup is the "none" part. Launch counts are ~15 per category
 * (design-sin-city.md §2.1) for the house style and the two launch
 * packs; a future pack is a new entry here, nothing else.
 */
const AVATAR_PART_COUNTS = (n: number): Record<SocialAvatarCategory, number> => ({
  head: n, body: n, hair: n, shirt: n, pants: n, shoes: n, glasses: n, earrings: n, makeup: n,
});
export const SOCIAL_AVATAR_PARTS: Record<string, Record<SocialAvatarCategory, number>> = {
  soulsync: AVATAR_PART_COUNTS(15),
  anime_cel: AVATAR_PART_COUNTS(15),
  chibi: AVATAR_PART_COUNTS(15),
};
export const SOCIAL_AVATAR_STYLES = Object.keys(SOCIAL_AVATAR_PARTS);
export const AVATAR_RECIPE_MAX_BYTES = 1024;

export interface SocialAvatarRecipe { style: string; parts: Record<SocialAvatarCategory, number>; }

/**
 * Parse and fully check a recipe (its stored JSON text, or an object a
 * client sent inline). Returns the recipe, or null when anything about
 * it is off: bad JSON, unknown style, a missing or extra category, an
 * index outside the manifest. Used on write (validateAvatarRecipe adds
 * the reasons) and on read, where null simply means "no usable recipe"
 * and the viewer renders the default avatar.
 */
export function parseSocialAvatarRecipe(raw: unknown): SocialAvatarRecipe | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!isPlainObject(obj)) return null;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !keys.includes("style") || !keys.includes("parts")) return null;
  if (typeof obj.style !== "string") return null;
  const manifest = SOCIAL_AVATAR_PARTS[obj.style];
  if (!manifest) return null;
  if (!isPlainObject(obj.parts)) return null;
  if (Object.keys(obj.parts).length !== SOCIAL_AVATAR_CATEGORIES.length) return null;
  const parts = {} as Record<SocialAvatarCategory, number>;
  for (const cat of SOCIAL_AVATAR_CATEGORIES) {
    const v = (obj.parts as Record<string, unknown>)[cat];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= manifest[cat]) return null;
    parts[cat] = v;
  }
  return { style: obj.style, parts };
}

/**
 * The write-side recipe check: returns the canonical stored text for a
 * valid recipe, else null with the first fixable reason pushed. The
 * stored form is always canonical JSON (fixed key order, no spare
 * whitespace), so the 1 KB cap is measured on what is actually stored;
 * an oversized incoming string is refused before it is even parsed.
 */
function validateAvatarRecipe(raw: unknown, errors: string[]): string | null {
  if (typeof raw === "string" && new TextEncoder().encode(raw).byteLength > AVATAR_RECIPE_MAX_BYTES) {
    errors.push(`avatar_recipe must be at most ${AVATAR_RECIPE_MAX_BYTES} bytes`);
    return null;
  }
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { errors.push("avatar_recipe must be valid JSON"); return null; }
  }
  if (!isPlainObject(obj)) { errors.push("avatar_recipe must be a JSON object with style and parts"); return null; }
  const parsed = parseSocialAvatarRecipe(obj);
  if (!parsed) {
    const topKeys = Object.keys(obj);
    if (topKeys.length !== 2 || !topKeys.includes("style") || !topKeys.includes("parts")) {
      errors.push("avatar_recipe must have exactly the fields: style, parts");
    } else if (typeof obj.style !== "string" || !SOCIAL_AVATAR_PARTS[obj.style]) {
      errors.push(`avatar_recipe.style must be one of: ${SOCIAL_AVATAR_STYLES.join(", ")}`);
    } else if (!isPlainObject(obj.parts) || Object.keys(obj.parts).length !== SOCIAL_AVATAR_CATEGORIES.length
      || !SOCIAL_AVATAR_CATEGORIES.every((c) => c in (obj.parts as Record<string, unknown>))) {
      errors.push(`avatar_recipe.parts must name exactly the categories: ${SOCIAL_AVATAR_CATEGORIES.join(", ")}`);
    } else {
      const manifest = SOCIAL_AVATAR_PARTS[obj.style]!;
      const bad = SOCIAL_AVATAR_CATEGORIES.find((c) => {
        const v = (obj.parts as Record<string, unknown>)[c];
        return typeof v !== "number" || !Number.isInteger(v) || (v as number) < 0 || (v as number) >= manifest[c];
      })!;
      errors.push(`avatar_recipe.parts.${bad} must be an integer between 0 and ${manifest[bad] - 1}`);
    }
    return null;
  }
  const stored = JSON.stringify(parsed);
  if (new TextEncoder().encode(stored).byteLength > AVATAR_RECIPE_MAX_BYTES) {
    errors.push(`avatar_recipe must be at most ${AVATAR_RECIPE_MAX_BYTES} bytes`);
    return null;
  }
  return stored;
}

export interface SocialOwnerProof { timestamp: number; signature: string; }

export interface SocialProfilePublishInput {
  handle: string;
  display_name: string;
  bio: string;
  avatar_data_url: string;
  avatar_color: string;
  // undefined = the key was absent from the publish (an older SoulSync
  // that does not know looks): an update keeps the stored look, a create
  // takes the default. null = explicitly no look, and clears a stored one.
  template_id: string | null | undefined;
  accent: string | null | undefined;
  visibility: SocialVisibility;
  show_now_playing: boolean;
  show_top_plays: boolean;
  show_playlists: boolean;
  owner_public_key: string;
  // The companion X25519 encryption key (Social IM). Same tri-state
  // as the look fields: undefined = absent (update keeps the stored
  // key, create stores null), null = explicitly cleared (messaging
  // off), a string = the published key.
  enc_public_key: string | null | undefined;
  // SIN City avatar fields (migration 0019). Same tri-state as the
  // look fields: undefined = absent (an update keeps the stored
  // values, a create takes the defaults), null = explicitly cleared
  // (photo face, no recipe, the plaza). The two face fields are
  // independent: setting avatar_kind back to photo keeps the stored
  // recipe, so switching back restores the created avatar exactly.
  // avatar_recipe here is the canonical JSON text once validated.
  avatar_kind: string | null | undefined;
  avatar_recipe: string | null | undefined;
  avatar_zone: string | null | undefined;
  owner_proof?: SocialOwnerProof;
  stats_snapshot: Record<string, unknown>;
  playlist_entry_keys: string[];
}

export type SocialValidationResult =
  | { ok: true; value: SocialProfilePublishInput }
  | { ok: false; errors: string[] };

function isBool(v: unknown): v is boolean { return typeof v === "boolean"; }

function validateStatsPeriod(raw: unknown, path: string, maxTracks: number, errors: string[]): void {
  if (!isPlainObject(raw)) { errors.push(`${path} must be an object`); return; }
  const allowed = ["minutes","play_count","unique_artists","top_artists","top_tracks","top_genres"];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) errors.push(`${path} has unknown field: ${k}`);
  for (const f of ["minutes","play_count","unique_artists"] as const) {
    if (raw[f] !== undefined && (typeof raw[f] !== "number" || !Number.isInteger(raw[f]) || (raw[f] as number) < 0 || (raw[f] as number) > 100_000_000)) errors.push(`${path}.${f} must be a non-negative integer`);
  }
  if (raw.top_artists !== undefined) {
    if (!Array.isArray(raw.top_artists) || raw.top_artists.length > 25) errors.push(`${path}.top_artists must be an array of at most 25`);
    else raw.top_artists.forEach((a, i) => {
      const p = `${path}.top_artists[${i}]`;
      if (!isPlainObject(a)) { errors.push(`${p} must be an object`); return; }
      for (const k of Object.keys(a)) if (!["mbid","name","play_count","genres"].includes(k)) errors.push(`${p} has unknown field: ${k}`);
      if (!isNonBlankString(a.name, 512)) errors.push(`${p}.name must be a non-empty string`);
      if (a.mbid !== undefined && !isStringWithin(a.mbid, 64)) errors.push(`${p}.mbid must be a string of at most 64 chars`);
      if (typeof a.play_count !== "number" || !Number.isInteger(a.play_count) || a.play_count < 0 || a.play_count > 100_000_000) errors.push(`${p}.play_count must be a non-negative integer`);
      if (a.genres !== undefined && (!Array.isArray(a.genres) || a.genres.length > 5 || !a.genres.every((g) => isStringWithin(g, 100)))) errors.push(`${p}.genres must be an array of at most 5 short strings`);
    });
  }
  if (raw.top_tracks !== undefined) {
    if (!Array.isArray(raw.top_tracks) || raw.top_tracks.length > maxTracks) errors.push(`${path}.top_tracks must be an array of at most ${maxTracks}`);
    else raw.top_tracks.forEach((t, i) => {
      const p = `${path}.top_tracks[${i}]`;
      if (!isPlainObject(t)) { errors.push(`${p} must be an object`); return; }
      for (const k of Object.keys(t)) if (!["recording_mbid","release_group_mbid","title","artist","album","duration_ms","play_count"].includes(k)) errors.push(`${p} has unknown field: ${k}`);
      if (!isNonBlankString(t.title, 512)) errors.push(`${p}.title must be a non-empty string`);
      if (!isNonBlankString(t.artist, 512)) errors.push(`${p}.artist must be a non-empty string`);
      if (t.album !== undefined && !isStringWithin(t.album, 512)) errors.push(`${p}.album must be a string of at most 512 chars`);
      if (t.recording_mbid !== undefined && !isStringWithin(t.recording_mbid, 64)) errors.push(`${p}.recording_mbid must be a string of at most 64 chars`);
      if (t.release_group_mbid !== undefined && !isStringWithin(t.release_group_mbid, 64)) errors.push(`${p}.release_group_mbid must be a string of at most 64 chars`);
      if (t.duration_ms !== undefined && (typeof t.duration_ms !== "number" || !Number.isInteger(t.duration_ms) || t.duration_ms < 0)) errors.push(`${p}.duration_ms must be a non-negative integer`);
      if (typeof t.play_count !== "number" || !Number.isInteger(t.play_count) || t.play_count < 0 || t.play_count > 100_000_000) errors.push(`${p}.play_count must be a non-negative integer`);
    });
  }
  if (raw.top_genres !== undefined) {
    if (!Array.isArray(raw.top_genres) || raw.top_genres.length > 20) errors.push(`${path}.top_genres must be an array of at most 20`);
    else raw.top_genres.forEach((g, i) => {
      const p = `${path}.top_genres[${i}]`;
      if (!isPlainObject(g)) { errors.push(`${p} must be an object`); return; }
      for (const k of Object.keys(g)) if (!["name","share"].includes(k)) errors.push(`${p} has unknown field: ${k}`);
      if (!isNonBlankString(g.name, 100)) errors.push(`${p}.name must be a non-empty string`);
      if (typeof g.share !== "number" || !Number.isFinite(g.share) || g.share < 0 || g.share > 1) errors.push(`${p}.share must be a number between 0 and 1`);
    });
  }
}

export function validateStatsSnapshot(raw: unknown, errors: string[]): Record<string, unknown> | null {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) { errors.push("stats_snapshot must be an object"); return null; }
  const allowed = ["period_30d","period_6m","top_albums","obscurity_score","computed_at"];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) errors.push(`stats_snapshot has unknown field: ${k}`);
  if (raw.period_30d !== undefined) validateStatsPeriod(raw.period_30d, "stats_snapshot.period_30d", 100, errors);
  if (raw.period_6m !== undefined) validateStatsPeriod(raw.period_6m, "stats_snapshot.period_6m", 50, errors);
  if (raw.top_albums !== undefined) {
    if (!Array.isArray(raw.top_albums) || raw.top_albums.length > 12) errors.push("stats_snapshot.top_albums must be an array of at most 12");
    else raw.top_albums.forEach((a, i) => {
      const p = `stats_snapshot.top_albums[${i}]`;
      if (!isPlainObject(a)) { errors.push(`${p} must be an object`); return; }
      for (const k of Object.keys(a)) if (!["release_group_mbid","title","artist","play_count"].includes(k)) errors.push(`${p} has unknown field: ${k}`);
      if (!isNonBlankString(a.title, 512)) errors.push(`${p}.title must be a non-empty string`);
      if (!isNonBlankString(a.artist, 512)) errors.push(`${p}.artist must be a non-empty string`);
      if (a.release_group_mbid !== undefined && !isStringWithin(a.release_group_mbid, 64)) errors.push(`${p}.release_group_mbid must be a string of at most 64 chars`);
      if (typeof a.play_count !== "number" || !Number.isInteger(a.play_count) || a.play_count < 0 || a.play_count > 100_000_000) errors.push(`${p}.play_count must be a non-negative integer`);
    });
  }
  if (raw.obscurity_score !== undefined && (typeof raw.obscurity_score !== "number" || !Number.isFinite(raw.obscurity_score) || raw.obscurity_score < 0 || raw.obscurity_score > 100)) errors.push("stats_snapshot.obscurity_score must be a number between 0 and 100");
  if (raw.computed_at !== undefined && (typeof raw.computed_at !== "string" || Number.isNaN(Date.parse(raw.computed_at)))) errors.push("stats_snapshot.computed_at must be an ISO-8601 string");
  return raw as Record<string, unknown>;
}

const SOCIAL_PROFILE_FIELDS = ["handle","display_name","bio","avatar_data_url","avatar_color","template_id","accent","visibility","show_now_playing","show_top_plays","show_playlists","owner_public_key","enc_public_key","avatar_kind","avatar_recipe","avatar_zone","owner_proof","stats_snapshot","playlist_entry_keys"];

export function validateSocialProfilePublish(input: unknown): SocialValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  for (const k of Object.keys(input)) if (!SOCIAL_PROFILE_FIELDS.includes(k)) errors.push(`unknown field: ${k}`);

  let handle = "";
  if (typeof input.handle !== "string") errors.push("handle must be a string");
  else {
    handle = input.handle.trim().toLowerCase();
    if (!SOCIAL_HANDLE_PATTERN.test(handle)) errors.push("handle must match ^[a-z0-9][a-z0-9._-]{2,23}$");
    else if (handle.includes("..") || handle.includes("--")) errors.push("handle must not contain consecutive .. or --");
    else if (/[._-]$/.test(handle)) errors.push("handle must not end in . _ or -");
    else if (RESERVED_HANDLES.has(handle)) errors.push("handle is reserved");
  }
  if (!isNonBlankString(input.display_name, 64)) errors.push("display_name must be a non-empty string of at most 64 chars");
  if (input.bio !== undefined && !isStringWithin(input.bio, 280)) errors.push("bio must be a string of at most 280 chars");
  let avatar = "";
  if (input.avatar_data_url !== undefined && input.avatar_data_url !== "") {
    if (typeof input.avatar_data_url !== "string" || !input.avatar_data_url.startsWith("data:image/webp;base64,")) errors.push("avatar_data_url must be a data:image/webp;base64 URL");
    else {
      const b64 = input.avatar_data_url.slice("data:image/webp;base64,".length);
      // Strict base64 check via round-trip
      let decoded: Buffer | null = null;
      try { decoded = Buffer.from(b64, "base64"); } catch { decoded = null; }
      if (!decoded || decoded.toString("base64") !== b64.replace(/\s/g, "")) errors.push("avatar_data_url must carry valid base64");
      else if (decoded.length > 24 * 1024) errors.push("avatar_data_url must decode to at most 24 KB");
      else avatar = input.avatar_data_url;
    }
  }
  if (input.avatar_color !== undefined && !isStringWithin(input.avatar_color, 32)) errors.push("avatar_color must be a string of at most 32 chars");
  // The "must be one of: ..." wording is a cross-repo contract: SoulSync's
  // publish fallback matches on it to retry without its look. Do not reword.
  for (const [field, list] of [["template_id", SOCIAL_TEMPLATES], ["accent", SOCIAL_ACCENTS]] as const) {
    if (input[field] !== undefined && input[field] !== null && lookIn(list, input[field]) === null) errors.push(`${field} must be one of: ${list.join(", ")}`);
  }
  for (const [field, list] of [["avatar_kind", SOCIAL_AVATAR_KINDS], ["avatar_zone", SOCIAL_AVATAR_ZONES]] as const) {
    if (input[field] !== undefined && input[field] !== null && lookIn(list, input[field]) === null) errors.push(`${field} must be one of: ${list.join(", ")}`);
  }
  let avatarRecipe: string | null | undefined;
  if (input.avatar_recipe !== undefined) {
    avatarRecipe = input.avatar_recipe === null ? null : validateAvatarRecipe(input.avatar_recipe, errors);
  }
  let visibility: SocialVisibility = "code_only";
  if (input.visibility !== undefined) {
    if (!(SOCIAL_VISIBILITIES as readonly string[]).includes(input.visibility as string)) errors.push("visibility must be one of: public, code_only, friends_only");
    else visibility = input.visibility as SocialVisibility;
  }
  for (const f of ["show_now_playing","show_top_plays","show_playlists"] as const) {
    if (input[f] !== undefined && !isBool(input[f])) errors.push(`${f} must be a boolean`);
  }
  if (typeof input.owner_public_key !== "string" || !decodeBase64Url(input.owner_public_key, 32)) errors.push("owner_public_key must be a base64url 32-byte Ed25519 public key");
  if (input.enc_public_key !== undefined && input.enc_public_key !== null
    && (typeof input.enc_public_key !== "string" || !decodeBase64Url(input.enc_public_key, 32))) {
    errors.push("enc_public_key must be a base64url 32-byte X25519 public key");
  }
  let ownerProof: SocialOwnerProof | undefined;
  if (input.owner_proof !== undefined) {
    if (!isPlainObject(input.owner_proof)) errors.push("owner_proof must be an object");
    else {
      for (const k of Object.keys(input.owner_proof)) if (!["timestamp","signature"].includes(k)) errors.push(`owner_proof has unknown field: ${k}`);
      if (typeof input.owner_proof.timestamp !== "number" || !Number.isSafeInteger(input.owner_proof.timestamp)) errors.push("owner_proof.timestamp must be an integer (unix seconds)");
      if (typeof input.owner_proof.signature !== "string" || !decodeBase64Url(input.owner_proof.signature, 64)) errors.push("owner_proof.signature must be a base64url 64-byte signature");
      if (errors.length === 0) ownerProof = { timestamp: input.owner_proof.timestamp as number, signature: input.owner_proof.signature as string };
    }
  }
  const stats = validateStatsSnapshot(input.stats_snapshot, errors) ?? {};
  let playlistKeys: string[] = [];
  if (input.playlist_entry_keys !== undefined) {
    if (!Array.isArray(input.playlist_entry_keys)) errors.push("playlist_entry_keys must be an array");
    else if (input.playlist_entry_keys.length > 25) errors.push("playlist_entry_keys exceeds max of 25");
    else {
      for (const [i, k] of input.playlist_entry_keys.entries()) {
        if (typeof k !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(k)) errors.push(`playlist_entry_keys[${i}] must be a string matching the catalog entry key pattern`);
        else playlistKeys.push(k);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: {
    handle,
    display_name: input.display_name as string,
    bio: (input.bio as string | undefined) ?? "",
    avatar_data_url: avatar,
    avatar_color: (input.avatar_color as string | undefined) ?? "",
    template_id: input.template_id === undefined ? undefined : lookIn(SOCIAL_TEMPLATES, input.template_id),
    accent: input.accent === undefined ? undefined : lookIn(SOCIAL_ACCENTS, input.accent),
    visibility,
    show_now_playing: (input.show_now_playing as boolean | undefined) ?? false,
    show_top_plays: (input.show_top_plays as boolean | undefined) ?? true,
    show_playlists: (input.show_playlists as boolean | undefined) ?? true,
    owner_public_key: input.owner_public_key as string,
    enc_public_key: input.enc_public_key === undefined ? undefined : (input.enc_public_key as string | null),
    avatar_kind: input.avatar_kind === undefined ? undefined : lookIn(SOCIAL_AVATAR_KINDS, input.avatar_kind),
    avatar_recipe: avatarRecipe,
    avatar_zone: input.avatar_zone === undefined ? undefined : lookIn(SOCIAL_AVATAR_ZONES, input.avatar_zone),
    ...(ownerProof ? { owner_proof: ownerProof } : {}),
    stats_snapshot: stats,
    playlist_entry_keys: playlistKeys,
  }};
}

export interface SocialPresenceInput {
  track_title: string; artist_name: string; album_name: string;
  recording_mbid: string; release_group_mbid: string;
  duration_ms: number; position_ms: number; paused: boolean;
}
export type SocialPresenceValidationResult = { ok: true; value: SocialPresenceInput } | { ok: false; errors: string[] };

export function validateSocialPresence(input: unknown): SocialPresenceValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  const allowed = ["track_title","artist_name","album_name","recording_mbid","release_group_mbid","duration_ms","position_ms","paused"];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unknown field: ${k}`);
  if (!isNonBlankString(input.track_title, 200)) errors.push("track_title must be a non-empty string of at most 200 chars");
  if (!isNonBlankString(input.artist_name, 200)) errors.push("artist_name must be a non-empty string of at most 200 chars");
  if (input.album_name !== undefined && !isStringWithin(input.album_name, 200)) errors.push("album_name must be a string of at most 200 chars");
  if (input.recording_mbid !== undefined && !isStringWithin(input.recording_mbid, 64)) errors.push("recording_mbid must be a string of at most 64 chars");
  if (input.release_group_mbid !== undefined && !isStringWithin(input.release_group_mbid, 64)) errors.push("release_group_mbid must be a string of at most 64 chars");
  for (const f of ["duration_ms","position_ms"] as const) {
    if (input[f] !== undefined && (typeof input[f] !== "number" || !Number.isInteger(input[f]) || (input[f] as number) < 0)) errors.push(`${f} must be a non-negative integer`);
  }
  if (input.paused !== undefined && !isBool(input.paused)) errors.push("paused must be a boolean");
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: {
    track_title: input.track_title as string,
    artist_name: input.artist_name as string,
    album_name: (input.album_name as string | undefined) ?? "",
    recording_mbid: (input.recording_mbid as string | undefined) ?? "",
    release_group_mbid: (input.release_group_mbid as string | undefined) ?? "",
    duration_ms: (input.duration_ms as number | undefined) ?? 0,
    position_ms: (input.position_ms as number | undefined) ?? 0,
    paused: (input.paused as boolean | undefined) ?? false,
  }};
}

/* ------------------------------------------------------------------ */
/* Reports (migration 0020)                                            */
/* ------------------------------------------------------------------ */

export const SOCIAL_REPORT_KINDS = ["profile", "playlist", "messages"] as const;
export const SOCIAL_REPORT_REASONS = ["spam", "harassment", "hate", "sexual", "violence", "child_safety", "impersonation", "copyright", "other"] as const;
export type SocialReportKind = (typeof SOCIAL_REPORT_KINDS)[number];
/** Ten messages of 4,000 characters, four bytes each at worst. */
export const MAX_SOCIAL_REPORT_BODY_BYTES = 192 * 1024;
export const MAX_SOCIAL_REPORT_NOTE_CHARS = 500;
export const MAX_SOCIAL_REPORT_MESSAGES = 10;
export const MAX_SOCIAL_REPORT_MESSAGE_CHARS = 4000;
/** A closed report, and the messages in it, are deleted after this. */
export const SOCIAL_REPORT_KEEP_DAYS = 90;

export interface SocialReportInput {
  kind: SocialReportKind;
  reason: string;
  note: string;
  /** the reporter's own profile here. A playlist can be reported without one */
  profile_key: string | null;
  handle: string | null;
  playlist_id: string | null;
  messages: { mine: boolean; text: string; sent_at: string }[];
}

/** People write in lines; everything else a string may not hold stays out. */
function isWrittenText(value: unknown, maxChars: number): value is string {
  return typeof value === "string" && value.length <= maxChars && !hasUnsafeStringChars(value.replace(/[\r\n\t]/g, " "));
}

export function validateSocialReport(input: unknown): { ok: true; value: SocialReportInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  const allowed = ["kind", "reason", "note", "profile_key", "handle", "playlist_id", "messages"];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unknown field: ${k}`);
  const kind = input.kind as SocialReportKind;
  if (!SOCIAL_REPORT_KINDS.includes(kind)) errors.push(`kind must be one of: ${SOCIAL_REPORT_KINDS.join(", ")}`);
  if (!(SOCIAL_REPORT_REASONS as readonly unknown[]).includes(input.reason)) errors.push(`reason must be one of: ${SOCIAL_REPORT_REASONS.join(", ")}`);
  if (input.note !== undefined && !isWrittenText(input.note, MAX_SOCIAL_REPORT_NOTE_CHARS)) errors.push(`note must be text of at most ${MAX_SOCIAL_REPORT_NOTE_CHARS} chars`);
  if (input.profile_key !== undefined && !isNonBlankString(input.profile_key, 128)) errors.push("profile_key must be a non-empty string of at most 128 chars");
  if (kind === "playlist") {
    if (!isNonBlankString(input.playlist_id, 128)) errors.push("playlist_id is required");
  } else if (!isNonBlankString(input.handle, 64)) errors.push("handle is required");
  const messages: SocialReportInput["messages"] = [];
  if (input.messages !== undefined) {
    if (kind !== "messages") errors.push("messages belong to a report about messages");
    else if (!Array.isArray(input.messages) || input.messages.length > MAX_SOCIAL_REPORT_MESSAGES) errors.push(`messages must be a list of at most ${MAX_SOCIAL_REPORT_MESSAGES}`);
    else for (const m of input.messages) {
      if (!isPlainObject(m) || !isBool(m.mine) || !isWrittenText(m.text, MAX_SOCIAL_REPORT_MESSAGE_CHARS) || typeof m.sent_at !== "string" || Number.isNaN(Date.parse(m.sent_at))) {
        errors.push("a message needs mine, text and sent_at");
        break;
      }
      messages.push({ mine: m.mine, text: m.text, sent_at: new Date(m.sent_at).toISOString() });
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: {
    kind,
    reason: input.reason as string,
    note: ((input.note as string | undefined) ?? "").trim(),
    profile_key: (input.profile_key as string | undefined) ?? null,
    handle: kind === "playlist" ? null : (input.handle as string).trim().toLowerCase(),
    playlist_id: kind === "playlist" ? (input.playlist_id as string).trim() : null,
    messages,
  }};
}

/** What a removed profile or playlist is known by, whatever it is called
 *  now. The portal's admin page writes the same keys. */
export function profileTakedownKey(ownerPublicKey: string): string {
  return `profile:${ownerPublicKey}`;
}
export function playlistTakedownKey(publisherKeyId: string, entryKey: string): string {
  return `playlist:${publisherKeyId}:${entryKey}`;
}

export function validateSocialBaselines(input: unknown): { ok: true; value: { week: string; genre_shares: Record<string, number>; obscurity_bands: Record<string, number> } } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  for (const k of Object.keys(input)) if (!["week","genre_shares","obscurity_bands"].includes(k)) errors.push(`unknown field: ${k}`);
  if (!isIsoWeekString(input.week)) errors.push("week must be an ISO week string like 2026-W43");
  const checkMap = (v: unknown, name: string, maxVal: number | null) => {
    if (!isPlainObject(v)) { errors.push(`${name} must be an object`); return; }
    const entries = Object.entries(v);
    if (entries.length > 200) errors.push(`${name} exceeds max of 200 entries`);
    for (const [k, val] of entries) {
      if (k.length === 0 || k.length > 100 || hasUnsafeStringChars(k)) errors.push(`${name} has an invalid key`);
      if (typeof val !== "number" || !Number.isFinite(val) || val < 0 || (maxVal !== null && val > maxVal)) errors.push(`${name}.${k} must be a finite number${maxVal !== null ? ` between 0 and ${maxVal}` : " >= 0"}`);
    }
  };
  checkMap(input.genre_shares, "genre_shares", 1);
  checkMap(input.obscurity_bands, "obscurity_bands", null);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { week: input.week as string, genre_shares: input.genre_shares as Record<string, number>, obscurity_bands: input.obscurity_bands as Record<string, number> } };
}

/* Social IM envelopes (migration 0018). SIN validates shape only —
 * the box is sealed, so content rules (the 4,000-char plaintext cap)
 * are the client's; the wire bounds live here because SIN can enforce
 * them without seeing plaintext. */

export interface SocialMessageSendInput {
  profile_key: string;
  recipient_profile_id: string;
  id: string;
  ciphertext: string;
  nonce: string;
  /** Decoded ciphertext length, stored so limits never decode. */
  size_bytes: number;
  timestamp: number;
  nonce_token: string;
}
export type SocialMessageSendValidationResult =
  | { ok: true; value: SocialMessageSendInput }
  | { ok: false; errors: string[] };

const SOCIAL_MESSAGE_UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SOCIAL_PROFILE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function validateSocialMessageSend(input: unknown): SocialMessageSendValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  const allowed = ["profile_key","recipient_profile_id","id","ciphertext","nonce","timestamp","nonce_token"];
  for (const k of Object.keys(input)) if (!allowed.includes(k)) errors.push(`unknown field: ${k}`);
  if (typeof input.profile_key !== "string" || !SOCIAL_PROFILE_KEY_PATTERN.test(input.profile_key)) errors.push("profile_key must be a string matching the profile key pattern");
  if (typeof input.recipient_profile_id !== "string" || input.recipient_profile_id.length === 0 || input.recipient_profile_id.length > 128) errors.push("recipient_profile_id must be a non-empty string of at most 128 chars");
  if (typeof input.id !== "string" || !SOCIAL_MESSAGE_UUID_PATTERN.test(input.id)) errors.push("id must be a UUID");
  const cipher = decodeBase64Either(input.ciphertext);
  if (!cipher) errors.push("ciphertext must be valid base64");
  else if (cipher.length === 0 || cipher.length > MAX_SOCIAL_MESSAGE_CIPHERTEXT_BYTES) errors.push(`ciphertext must decode to between 1 and ${MAX_SOCIAL_MESSAGE_CIPHERTEXT_BYTES} bytes`);
  const nonce = decodeBase64Either(input.nonce, SOCIAL_MESSAGE_NONCE_BYTES);
  if (!nonce) errors.push(`nonce must be base64 decoding to exactly ${SOCIAL_MESSAGE_NONCE_BYTES} bytes`);
  if (typeof input.timestamp !== "number" || !Number.isSafeInteger(input.timestamp)) errors.push("timestamp must be an integer (unix seconds)");
  if (typeof input.nonce_token !== "string" || input.nonce_token.length < 8 || input.nonce_token.length > 128) errors.push("nonce_token must be a string of 8 to 128 chars");
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: {
    profile_key: input.profile_key as string,
    recipient_profile_id: input.recipient_profile_id as string,
    id: (input.id as string).toLowerCase(),
    ciphertext: input.ciphertext as string,
    nonce: input.nonce as string,
    size_bytes: cipher!.length,
    timestamp: input.timestamp as number,
    nonce_token: input.nonce_token as string,
  }};
}

export interface SocialMessageAckInput {
  profile_key: string;
  ids: string[];
}
export type SocialMessageAckValidationResult =
  | { ok: true; value: SocialMessageAckInput }
  | { ok: false; errors: string[] };

export function validateSocialMessageAck(input: unknown): SocialMessageAckValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["payload must be a JSON object"] };
  for (const k of Object.keys(input)) if (!["profile_key","ids"].includes(k)) errors.push(`unknown field: ${k}`);
  if (typeof input.profile_key !== "string" || !SOCIAL_PROFILE_KEY_PATTERN.test(input.profile_key)) errors.push("profile_key must be a string matching the profile key pattern");
  let ids: string[] = [];
  if (!Array.isArray(input.ids)) errors.push("ids must be an array");
  else if (input.ids.length > MAX_SOCIAL_MESSAGE_ACK_IDS) errors.push(`ids exceeds max of ${MAX_SOCIAL_MESSAGE_ACK_IDS}`);
  else {
    for (const [i, id] of input.ids.entries()) {
      if (typeof id !== "string" || !SOCIAL_MESSAGE_UUID_PATTERN.test(id)) errors.push(`ids[${i}] must be a UUID`);
      else ids.push(id.toLowerCase());
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { profile_key: input.profile_key as string, ids } };
}

export function socialSearchText(handle: string, displayName: string): string {
  return `${handle} ${displayName}`.toLowerCase();
}

/* Projection */

export interface SocialProfileRowLike {
  id: string; publisherKeyId: string; publisherNodeId: string; profileKey: string;
  handle: string; displayName: string; bio: string; avatarDataUrl: string; avatarColor: string;
  templateId: string | null; accent: string | null;
  visibility: string; friendCode: string;
  showNowPlaying: boolean; showTopPlays: boolean; showPlaylists: boolean;
  ownerPublicKey: string; encPublicKey: string | null; avatarKind: string | null; avatarRecipe: string | null; avatarZone: string | null; statsSnapshot: unknown; playlistEntryKeys: string[];
  createdAt: Date; updatedAt: Date;
}
export interface SocialPresenceRowLike {
  profileId: string; trackTitle: string; artistName: string; albumName: string;
  recordingMbid: string; releaseGroupMbid: string; durationMs: number; positionMs: number; paused: boolean; updatedAt: Date;
}
export interface SocialViewerContext {
  isOwner?: boolean; isFriend?: boolean; previewOnly?: boolean;
  presence?: SocialPresenceRowLike | null;
  playlists?: unknown[];
  now?: Date;
}

export function projectSocialProfile(row: SocialProfileRowLike, viewer: SocialViewerContext): Record<string, unknown> | null {
  const nodeFingerprint = (row.publisherNodeId ?? "").slice(0, 12);
  const base: Record<string, unknown> = {
    id: row.id, handle: row.handle, display_name: row.displayName, bio: row.bio,
    avatar_data_url: row.avatarDataUrl, avatar_color: row.avatarColor,
    // checked again on the way out: a name this version doesn't know is the default
    template_id: lookIn(SOCIAL_TEMPLATES, row.templateId) ?? SOCIAL_TEMPLATES[0], accent: lookIn(SOCIAL_ACCENTS, row.accent),
    // public data by design (it exists to be fetched so friends can
    // seal messages to it); null means messaging is not enabled
    enc_public_key: row.encPublicKey ?? null,
    // migration 0019, checked again on the way out like the look: an
    // unknown kind is the photo face, a stored recipe that no longer
    // validates (foreign client, changed manifest) is no recipe and
    // the viewer renders the default avatar, an unknown zone is the
    // plaza. A bad stored value can never break a profile view.
    avatar_kind: lookIn(SOCIAL_AVATAR_KINDS, row.avatarKind) ?? "photo",
    avatar_recipe: parseSocialAvatarRecipe(row.avatarRecipe),
    avatar_zone: lookIn(SOCIAL_AVATAR_ZONES, row.avatarZone) ?? "plaza",
    visibility: row.visibility, node_fingerprint: nodeFingerprint,
  };
  if (viewer.isOwner) {
    return {
      ...base,
      profile_key: row.profileKey,
      friend_code: row.friendCode,
      owner_public_key: row.ownerPublicKey,
      show_now_playing: row.showNowPlaying, show_top_plays: row.showTopPlays, show_playlists: row.showPlaylists,
      stats_snapshot: row.statsSnapshot ?? {},
      playlist_entry_keys: row.playlistEntryKeys ?? [],
      playlists: viewer.playlists ?? [],
      ...(freshPresence(row, viewer) ? { presence: freshPresence(row, viewer) } : {}),
      created_at: row.createdAt.toISOString(), updated_at: row.updatedAt.toISOString(),
    };
  }
  if (viewer.previewOnly) return base;
  const isFriend = !!viewer.isFriend;
  if (!isFriend) {
    if (row.visibility === "friends_only") return null;
    if (row.visibility === "code_only") return base;
  }
  // public (any viewer) or any visibility for an accepted friend
  const out: Record<string, unknown> = { ...base };
  if (row.showTopPlays) out.stats_snapshot = row.statsSnapshot ?? {};
  const p = freshPresence(row, viewer);
  if (p) out.presence = p;
  if (row.showPlaylists) out.playlists = viewer.playlists ?? [];
  // the month is enough for "here since"
  out.joined = row.createdAt.toISOString().slice(0, 7);
  out.updated_at = row.updatedAt.toISOString();
  return out;
}

function freshPresence(row: SocialProfileRowLike, viewer: SocialViewerContext): Record<string, unknown> | null {
  if (!row.showNowPlaying || !viewer.presence) return null;
  const now = viewer.now ?? new Date();
  if (now.getTime() - viewer.presence.updatedAt.getTime() >= PRESENCE_TTL_SECONDS * 1000) return null;
  const pr = viewer.presence;
  return {
    track_title: pr.trackTitle, artist_name: pr.artistName, album_name: pr.albumName,
    recording_mbid: pr.recordingMbid, release_group_mbid: pr.releaseGroupMbid,
    duration_ms: pr.durationMs, position_ms: pr.positionMs, paused: pr.paused,
    updated_at: pr.updatedAt.toISOString(),
  };
}
