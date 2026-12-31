/**
 * SIN central aggregator — Neon Function, slug `sin`.
 *
 * Routes:
 *   GET  /health                public
 *   GET  /v1/auth/public-key    public — the pool's token-signing key
 *   POST /v1/auth/exchange      X-SIN-Key (raw portal/admin/shared key) +
 *                               node signature → short-lived access token
 *                               (§3A.4); 202 binding_pending when a portal
 *                               key's node is not approved yet. A bound
 *                               portal key's 200 also carries its binding
 *                               attestation + the revocation list (§9/§10)
 *   GET  /v1/meta/revocations   public — the issuer-signed revocation
 *                               list (bare object, §10), fetched by relays
 *   POST /v1/report             legacy X-SIN-Key (admin / shared env
 *                               key only) OR Bearer access token + node
 *                               signature; one report per token per
 *                               open week, counted on arrival
 *   GET  /v1/whoami             same doors as report — connection test (+ network size for an approved node)
 *   POST /v1/aggregate          X-SIN-Key: admin key ONLY (SIN_ADMIN_KEY),
 *                               or an admin-scope access token
 *   GET  /v1/index/trending     authenticated (legacy key or token +
 *                               signature) since §3A.7 — reads are gated
 *   GET  /v1/index/most-wanted  same
 *   GET  /v1/index/breakouts    same
 *   GET  /v1/playlists          same — latest published canonical playlists
 *   POST /v1/playlists          X-SIN-Key: admin key ONLY — publish the
 *                               week's canonical playlist definitions
 *                               (or an admin-scope access token)
 *   PUT  /v1/catalog/playlists/:entryKey
 *                               catalog:publish — publish or update the
 *                               caller's OWN public playlist catalog
 *                               entry (portal token, or the admin key);
 *                               the shared env key is refused (403)
 *   DELETE /v1/catalog/playlists/:entryKey
 *                               catalog:publish — remove the caller's
 *                               own entry; 404 when it is not theirs
 *   GET  /v1/catalog/search     catalog:read — search/browse the public
 *                               catalog (any authenticated kind)
 *   POST /v1/social/friends/block
 *                               social:write — block a person by handle,
 *                               friend or not
 *   POST /v1/social/reports     social:write — report a profile, a
 *                               playlist or messages to the operator
 *   GET  /v1/admin/status       X-SIN-Key: admin key ONLY — report counts
 *                               and chart keys for the daily compose job
 *
 * Key model (DESIGN-NODE.md §9 + PORTAL-DESIGN.md §3A): the same
 * X-SIN-Key header carries both env keys — the VALUE determines the
 * role. The target access path is MetaSync-only (§3A): a node exchanges
 * its raw key, signed with the Ed25519 key it is bound to, for a
 * 24-hour pool-signed token, and routine calls carry the token plus a
 * fresh node signature. The legacy direct-key door is kept for the
 * operator's env keys only (official node, development pools): a raw
 * portal key is accepted nowhere but the exchange, so it is useless
 * on any machine other than the one its owner approved. Only the official MetaSync can run
 * aggregation and publish the shared playlist definitions.
 *
 * Production hardening (neon-functions skill): this function has a public
 * HTTPS URL, so every write route authenticates BEFORE parsing the body or
 * touching Postgres, using a timing-safe comparison. If the relevant key
 * is not configured the write routes fail closed (503), never open.
 *
 * Signals are keyed by MusicBrainz IDs only. SoulID is NOT used by SIN.
 */
import { createHash, randomInt, randomUUID, timingSafeEqual, verify as nodeVerify, type KeyObject } from "node:crypto";
import { and, count, desc, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, max, notInArray, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getDb, type SinDb } from "./db.ts";
import {
  ADMIN_TOKEN_SCOPES,
  aggregateRawReports,
  base64UrlEncode,
  buildBindingAttestation,
  catalogSearchText,
  CATALOG_PUBLISH_LIMIT,
  CATALOG_STALE_DAYS,
  computeBreakouts,
  computeMostWanted,
  computeTrending,
  decodeBase64Url,
  isIsoWeekString,
  isPortalKeyValid,
  isTimestampWithinWindow,
  issueAccessToken,
  LAST_USED_TOUCH_INTERVAL_MS,
  loadPoolTokenPrivateKey,
  MAX_CATALOG_BODY_BYTES,
  MAX_PLAYLISTS_BODY_BYTES,
  MAX_REPORT_BODY_BYTES,
  META_ISSUER_ID,
  nodeIdForPublicKey,
  NODE_TIMESTAMP_WINDOW_SECONDS,
  PLAYLIST_KEYS,
  poolTokenPublicKeyRaw,
  portalKeyHash,
  openReportWeeks,
  reportClaimForKey,
  reportToCountIncrements,
  REPORT_TOKEN_RETENTION_WEEKS,
  isoWeekOf,
  K_PUBLISH_THRESHOLD,
  RequestRateLimiter,
  sha256Hex,
  signRevocationList,
  USER_TOKEN_SCOPES,
  validateCatalogPublish,
  validatePlaylistsPublish,
  validateReport,
  validateSocialProfilePublish,
  validateSocialPresence,
  validateSocialBaselines,
  validateSocialMessageSend,
  validateSocialMessageAck,
  validateSocialReport,
  profileTakedownKey,
  playlistTakedownKey,
  MAX_SOCIAL_REPORT_BODY_BYTES,
  SOCIAL_REPORT_KEEP_DAYS,
  projectSocialProfile,
  socialSearchText,
  ed25519PublicKeyObject,
  MAX_SOCIAL_PROFILE_BODY_BYTES,
  MAX_SOCIAL_PRESENCE_BODY_BYTES,
  MAX_SOCIAL_MESSAGE_BODY_BYTES,
  SOCIAL_PROFILE_LIMIT,
  SOCIAL_STALE_DAYS,
  HANDLE_HOLD_DAYS,
  MAX_FRIENDS,
  MAX_PENDING_OUTGOING,
  SOCIAL_MESSAGE_QUEUE_CAP,
  SOCIAL_MESSAGE_RETENTION_DAYS,
  SOCIAL_MESSAGE_DELIVERED_GRACE_HOURS,
  SOCIAL_MESSAGE_PAGE_SIZE,
  type SocialProfileRowLike,
  type SocialPresenceRowLike,
  type SocialViewerContext,
  verifyAccessToken,
  verifyNodeSignature,
  type AccessTokenClaims,
  type AggregateRow,
  type BindingAttestation,
  type CanonicalPlaylist,
  type CatalogPublishInput,
  type PlaylistKey,
  type PlaylistsPublishInput,
  type ReportInput,
  type RevocationListObject,
} from "./logic.ts";
import {
  aggregateCounts,
  aggregates,
  canonicalPlaylists,
  catalogPlaylists,
  indexPublications,
  mbResolutions,
  metaRevocationState,
  metaRevokedNodes,
  metaSeenBindings,
  portalKeys,
  rawReports,
  reportPopulations,
  reportTokens,
  sinRequestNonces,
  socialBaselines,
  socialFriendships,
  socialHandleHolds,
  socialMessages,
  socialPresence,
  socialProfiles,
  socialReports,
  socialRequestNonces,
  socialTakedowns,
} from "./schema.ts";
import {
  buildEditions,
  CHART_MAX_TRACKS,
  editionRepeatsBase,
  COUNT_RETENTION_WEEKS,
  interleaveByRank,
  sourcedName,
  TOP_TRACKS_KEY,
  TOP_TRACKS_BASE_NAME,
  mergeTopTracks,
  networkTopTrackItems,
  fillFromPublic,
  PUBLIC_FILL_CHARTS,
  type PublicFillKey,
  selectChartSpecs,
  type ChartSpec,
  type PlaylistTrack,
  type ResolvedMeta,
} from "./logic.ts";
import {
  chartTracksFor,
  ListenBrainzPopularity,
  MbResolver,
  pickTopTrackIds,
  type MbBundle,
  type RecordingBundle,
} from "./mb.ts";
import { ListenBrainzCharts } from "./public-charts.ts";

/** Timing-safe compare of the provided header value against one expected key. */
function matchesKey(provided: string | null, expected: string | undefined): boolean {
  if (!expected || provided === null) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

/** The subset of a portal_keys row SIN is allowed to see (P3). The
 *  binding fields (§3A.3) are door-check data only (P7): they decide
 *  pass/fail at the exchange and on token calls, and are never written
 *  to any SIN data table. */
export interface PortalKeyRow {
  id: string;
  keyPrefix: string;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  boundNodeId: string | null;
  boundNodePublicKey: string | null;
  boundAt: Date | null;
  pendingNodeId: string | null;
  pendingNodePublicKey: string | null;
  pendingRequestedAt: Date | null;
}

const PORTAL_KEY_SELECTION = {
  id: portalKeys.id,
  keyPrefix: portalKeys.keyPrefix,
  lastUsedAt: portalKeys.lastUsedAt,
  expiresAt: portalKeys.expiresAt,
  revokedAt: portalKeys.revokedAt,
  boundNodeId: portalKeys.boundNodeId,
  boundNodePublicKey: portalKeys.boundNodePublicKey,
  boundAt: portalKeys.boundAt,
  pendingNodeId: portalKeys.pendingNodeId,
  pendingNodePublicKey: portalKeys.pendingNodePublicKey,
  pendingRequestedAt: portalKeys.pendingRequestedAt,
};

/**
 * Look up a presented portal key by its peppered hash — one indexed
 * query on portal_keys.key_hash (PORTAL-DESIGN.md §3.1). Returns the row
 * (valid or not; the caller applies the §2.2 validity rule) or null when
 * no such key exists. Every failure mode collapses to the same 401 at
 * the gate — no oracle.
 */
export async function lookupPortalKey(
  db: SinDb,
  presented: string,
  pepper: string,
): Promise<PortalKeyRow | null> {
  const rows = await db
    .select(PORTAL_KEY_SELECTION)
    .from(portalKeys)
    .where(eq(portalKeys.keyHash, portalKeyHash(presented, pepper)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Look up a portal key by id — the per-request status check behind an
 * access token (§3A.4): revoke / expiry / unbind must kill a live token
 * on its next call, so token authentication re-reads the CURRENT row
 * instead of trusting what was true at exchange time.
 */
export async function lookupPortalKeyById(
  db: SinDb,
  keyId: string,
): Promise<PortalKeyRow | null> {
  const rows = await db
    .select(PORTAL_KEY_SELECTION)
    .from(portalKeys)
    .where(eq(portalKeys.id, keyId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Record (or refresh) a pending node binding from a first exchange
 * (§3A.3). Only ever called with a candidate the caller has already
 * signature-verified and confirmed is not displacing a different
 * pending node. Approval (pending → bound) is a portal action and
 * never happens here.
 */
export async function storePendingNodeBinding(
  db: SinDb,
  keyId: string,
  nodeId: string,
  nodePublicKey: string,
  now: Date = new Date(),
): Promise<boolean> {
  const updated = await db
    .update(portalKeys)
    .set({
      pendingNodeId: nodeId,
      pendingNodePublicKey: nodePublicKey,
      pendingRequestedAt: now,
    })
    .where(eq(portalKeys.id, keyId))
    .returning({ id: portalKeys.id });
  return updated.length > 0;
}

/**
 * Refresh a portal key's last_used_at (§3.3) — the ONLY usage trace SIN
 * keeps (P4). The 1-hour throttle lives in the WHERE clause, so no
 * Redis marker is needed. Returns true when the row was actually
 * updated. Callers treat this as fire-and-forget: its failure must
 * never fail the request it rode in on.
 */
export async function touchPortalKeyLastUsed(
  db: SinDb,
  keyId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const threshold = new Date(now.getTime() - LAST_USED_TOUCH_INTERVAL_MS);
  const updated = await db
    .update(portalKeys)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(portalKeys.id, keyId),
        or(
          isNull(portalKeys.lastUsedAt),
          lt(portalKeys.lastUsedAt, threshold),
        ),
      ),
    )
    .returning({ id: portalKeys.id });
  return updated.length > 0;
}

/**
 * Sync the revocation bookkeeping with the current portal_keys state
 * and return the current signed list (DESIGN-METADATA.md §9/§10,
 * migration 0012). Exported for tests.
 *
 * The revoked set is a CURRENT-state computation, recomputed on every
 * call:
 *  - a node bound only on revoked keys (a revoked key is this
 *    codebase's key deletion: keys are never hard-deleted) and not
 *    bound on any live key;
 *  - a node id in meta_seen_bindings that is no longer bound anywhere
 *    — unbinding clears portal_keys.bound_*, and account deletion
 *    cascades the key row away, so the seen record is the only place
 *    that node id survives; its disappearance from the bound set IS
 *    the revocation.
 * A node that binds again (re-approved after an unbind, or carried
 * onto a rolled key) is in the bound set and leaves the list — the
 * sequence advancing on that change is what lets holders notice.
 * Expiry alone never revokes (§9).
 *
 * The sequence lives in meta_revocation_state and advances ONLY when
 * the served key set changes; issued_at moves with it. Holders apply
 * a list only when its seq exceeds the highest they have seen, so a
 * regressed sequence would be silently ignored — persistence here is
 * what guarantees that never happens across restarts.
 *
 * CONCURRENCY: serverless isolates run this sync concurrently, and
 * two invariants must hold: one seq names exactly one key set, and a
 * served list never reflects an OLDER portal snapshot than a list
 * already served at a lower seq. Neither is left to timing:
 *
 *  - Each attempt runs inside a transaction that first takes
 *    pg_advisory_xact_lock(REVOCATION_SYNC_LOCK_KEY), so attempts
 *    serialize across isolates. The portal_keys read, the seen
 *    recording, the materialization, the sequence advance and the
 *    serve re-read all happen inside that critical section — an
 *    attempt's snapshot is never older than the snapshot behind any
 *    list a previous attempt served, and a stale attempt can never
 *    rewrite the materialized set out from under a fresher one (the
 *    un-revoke race: a pre-unbind reader deleting a node a completed
 *    sync had just revoked, then winning the advance).
 *  - Inside the lock the advance is still a single conditional
 *    update — a compare-and-swap on the full snapshot the attempt
 *    read (seq AND keys hash) — as a second line of defence: it
 *    applies only on top of that exact state row, so even a writer
 *    that somehow bypassed the lock cannot make one seq name two
 *    sets or regress the sequence. A refused advance retries the
 *    whole attempt in a fresh transaction (bounded attempts, then
 *    it throws rather than sign an inconsistent list).
 *  - The list returned is RE-READ from stored state — seq/issued_at
 *    from the state row, keys from the materialized set — and signed
 *    only when the two agree by hash, so what is served is what is
 *    stored.
 */
/** Advisory-lock key serializing revocation sync attempts
 *  (pg_advisory_xact_lock, held for one attempt's transaction).
 *  The value is arbitrary — "META" as ASCII hex — and only has to
 *  be the same for every sync and distinct from any other advisory
 *  lock taken on this database (nothing else here takes one). */
const REVOCATION_SYNC_LOCK_KEY = 1296389185;

export async function buildRevocationList(
  db: SinDb,
  privateKey: KeyObject,
  now: Date = new Date(),
): Promise<RevocationListObject> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const MAX_ATTEMPTS = 5;
  for (let attempt = 1; ; attempt++) {
    // One attempt is one transaction holding the sync advisory
    // lock. The callback returns the signed list, or null when the
    // stored state moved under the attempt (only possible for a
    // writer that bypassed the lock — the lock serializes syncs) —
    // the loop then retries in a fresh transaction, bounded, and
    // throws rather than sign an inconsistent list. A database
    // error inside the attempt aborts the transaction and
    // propagates as-is: fail-closed at the feed, fail-soft at the
    // exchange carriage, exactly as before.
    const list = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${REVOCATION_SYNC_LOCK_KEY})`,
      );
      const rows = await tx.select(PORTAL_KEY_SELECTION).from(portalKeys);
      const currentBound = new Map<string, string>();
      const liveBound = new Set<string>();
      const revokedBound = new Set<string>();
      for (const row of rows) {
        if (!row.boundNodeId || !NODE_ID_SHAPE.test(row.boundNodeId)) continue;
        currentBound.set(row.boundNodeId, row.id);
        if (row.revokedAt) revokedBound.add(row.boundNodeId);
        else liveBound.add(row.boundNodeId);
      }

      // Record every binding ever observed BEFORE judging disappearances:
      // a binding first seen on this call is bound, not revoked.
      const seenRows = await tx.select().from(metaSeenBindings);
      const seen = new Set(seenRows.map((r) => r.nodeId));
      for (const [nodeId, keyId] of currentBound) {
        if (seen.has(nodeId)) continue;
        await tx
          .insert(metaSeenBindings)
          .values({ nodeId, keyId })
          .onConflictDoNothing();
        seen.add(nodeId);
      }

      const desired = new Set<string>();
      for (const nodeId of revokedBound) {
        if (!liveBound.has(nodeId)) desired.add(nodeId);
      }
      for (const nodeId of seen) {
        if (!currentBound.has(nodeId)) desired.add(nodeId);
      }

      // Materialize the computed set (the stored form the serve below
      // re-reads; the set itself is computed above, not derived from
      // this table).
      const heldRows = await tx.select().from(metaRevokedNodes);
      const held = new Set(heldRows.map((r) => r.nodeId));
      for (const nodeId of desired) {
        if (held.has(nodeId)) continue;
        await tx
          .insert(metaRevokedNodes)
          .values({ nodeId })
          .onConflictDoNothing();
      }
      const stale = [...held].filter((nodeId) => !desired.has(nodeId));
      if (stale.length > 0) {
        await tx
          .delete(metaRevokedNodes)
          .where(inArray(metaRevokedNodes.nodeId, stale));
      }

      const keys = [...desired].sort();
      const keysHash = sha256Hex(keys.join("\n"));
      const stateRows = await tx.select().from(metaRevocationState);
      const state = stateRows[0];
      if (!state) {
        // First sync ever: create the singleton state row. The
        // onConflictDoNothing covers a row created outside the lock
        // (a migration or a manual repair); the serve below re-reads
        // the row either way, and a hash mismatch retries into the
        // CAS path.
        await tx
          .insert(metaRevocationState)
          .values({ issuer: META_ISSUER_ID, seq: 1, issuedAt: nowSeconds, keysHash })
          .onConflictDoNothing();
      } else if (state.keysHash !== keysHash) {
        // Compare-and-swap advance: one statement, applying only if
        // the stored seq AND hash still equal the snapshot this
        // attempt read. (Hash alone is not enough: a key set can
        // leave and return, so the same hash legitimately recurs at a
        // higher seq — an older snapshot with that hash must not be
        // allowed to write a regressed seq.) Zero rows back means a
        // writer outside the lock advanced first — retry the attempt
        // against its state instead of reusing its seq.
        const updated = await tx
          .update(metaRevocationState)
          .set({ seq: state.seq + 1, issuedAt: nowSeconds, keysHash })
          .where(
            and(
              eq(metaRevocationState.issuer, META_ISSUER_ID),
              eq(metaRevocationState.seq, state.seq),
              eq(metaRevocationState.keysHash, state.keysHash),
            ),
          )
          .returning({ issuer: metaRevocationState.issuer });
        if (updated.length === 0) {
          return null;
        }
      }

      // Serve exactly what is stored: seq/issued_at from the state
      // row, keys from the materialized set, cross-checked by hash.
      // A mismatch means a writer outside the lock is mid-advance —
      // retry and let the newest stored state win rather than sign
      // a list the store does not describe.
      const storedRows = await tx.select().from(metaRevocationState);
      const stored = storedRows[0];
      const servedRows = await tx.select().from(metaRevokedNodes);
      const servedKeys = servedRows.map((r) => r.nodeId).sort();
      if (
        stored &&
        stored.keysHash === keysHash &&
        sha256Hex(servedKeys.join("\n")) === stored.keysHash
      ) {
        return signRevocationList(privateKey, {
          seq: stored.seq,
          issuedAt: stored.issuedAt,
          keys: servedKeys,
        });
      }
      return null;
    });
    if (list) return list;
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error("revocation_sync_conflict");
    }
  }
}

/** Which door a request came through, and its rate-limit bucket.
 *  `viaToken` marks the §3A token door: the credential arrived as a
 *  pool-signed access token + node signature rather than a raw key, and
 *  `scopes` (token door only) is what the route checks. */
export type KeyAuth =
  | { kind: "admin"; bucket: string; viaToken?: boolean; scopes?: string[]; nodeId?: string }
  | { kind: "shared"; bucket: string; viaToken?: boolean; scopes?: string[]; nodeId?: string }
  | {
      kind: "portal";
      bucket: string;
      portal: PortalKeyRow;
      viaToken?: boolean;
      scopes?: string[];
      /** The token's node_id claim (token door only). */
      nodeId?: string;
    };

/**
 * The legacy key door (§3.1): the operator's env keys only — admin,
 * then shared. A raw PORTAL key is deliberately not accepted here: it
 * would skip the node binding entirely, so a copied key could report
 * from any machine. Portal keys go through POST /v1/auth/exchange,
 * where only the approved node gets a token. Every other key — a
 * portal key included — gets the same 401. Fails closed (503) when
 * no verification path is configured at all.
 */
export async function authenticateKey(
  request: Request,
): Promise<{ auth: KeyAuth } | { response: Response }> {
  const ingest = process.env.SIN_INGEST_KEY;
  const admin = process.env.SIN_ADMIN_KEY;
  const pepper = process.env.API_KEY_PEPPER;
  const provided = request.headers.get("x-sin-key");

  if (matchesKey(provided, admin)) {
    return { auth: { kind: "admin", bucket: "env:admin" } };
  }
  if (matchesKey(provided, ingest)) {
    return { auth: { kind: "shared", bucket: "env:shared" } };
  }

  if (!ingest && !admin && !pepper) {
    return {
      response: Response.json(
        { error: "ingest_not_configured" },
        { status: 503 },
      ),
    };
  }
  return {
    response: Response.json({ error: "unauthorized" }, { status: 401 }),
  };
}

/* ------------------------------------------------------------------ */
/* §3A — node signatures, nonces, and access tokens                    */
/*                                                                     */
/* Everything in this section is a door check (P7): signatures, token  */
/* claims and bindings decide pass/fail, feed a rate-limit bucket, and */
/* (portal keys) the last_used_at touch. None of it is passed to a     */
/* route handler's data path or written to a SIN data table.           */
/* ------------------------------------------------------------------ */

const unauthorized = (): Response =>
  Response.json({ error: "unauthorized" }, { status: 401 });

/** The node's signature headers, parsed and shape-checked. */
export interface NodeSignatureHeaders {
  nodeId: string;
  signature: Buffer;
  timestamp: string;
  timestampSeconds: number;
  nonce: string;
  /** Raw public key bytes, when the caller presented X-Node-Public-Key. */
  publicKeyRaw: Buffer | null;
  /** The presented public key exactly as sent (base64url), or null. */
  publicKeyPresented: string | null;
}

const NODE_ID_SHAPE = /^[0-9a-f]{64}$/;
const NONCE_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Parse X-Node-Id / X-Node-Signature / X-Node-Timestamp / X-Node-Nonce
 * (+ optional X-Node-Public-Key). Returns null for anything missing or
 * malformed — callers collapse it to the same 401 as every other auth
 * failure. Does NOT check the timestamp window or the signature itself;
 * `verifyNodeRequest` does both.
 */
export function parseNodeHeaders(request: Request): NodeSignatureHeaders | null {
  const nodeId = request.headers.get("x-node-id");
  const signatureHeader = request.headers.get("x-node-signature");
  const timestamp = request.headers.get("x-node-timestamp");
  const nonce = request.headers.get("x-node-nonce");
  if (!nodeId || !NODE_ID_SHAPE.test(nodeId)) return null;
  if (!timestamp || !/^\d+$/.test(timestamp)) return null;
  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds)) return null;
  if (!nonce || !NONCE_SHAPE.test(nonce)) return null;
  const signature = signatureHeader
    ? decodeBase64Url(signatureHeader, 64)
    : null;
  if (!signature) return null;
  const publicKeyPresented = request.headers.get("x-node-public-key");
  let publicKeyRaw: Buffer | null = null;
  if (publicKeyPresented !== null) {
    publicKeyRaw = decodeBase64Url(publicKeyPresented, 32);
    if (!publicKeyRaw) return null;
  }
  return {
    nodeId,
    signature,
    timestamp,
    timestampSeconds,
    nonce,
    publicKeyRaw,
    publicKeyPresented,
  };
}

/** Path + query exactly as received (the signed canonical form). */
function rawPathAndQuery(requestUrl: string): string {
  try {
    const schemeEnd = requestUrl.indexOf("://");
    if (schemeEnd === -1) return requestUrl;
    const pathStart = requestUrl.indexOf("/", schemeEnd + 3);
    return pathStart === -1 ? "/" : requestUrl.slice(pathStart);
  } catch {
    return requestUrl;
  }
}

/**
 * Verify a node signature over this request: timestamp inside the
 * ±5-minute window, then Ed25519 over the canonical string
 * (method, path+query, timestamp, nonce, SHA-256 of the raw body).
 */
export function verifyNodeRequest(
  request: Request,
  headers: NodeSignatureHeaders,
  publicKeyRaw: Uint8Array,
  bodyText: string,
  now: Date = new Date(),
): boolean {
  if (!isTimestampWithinWindow(headers.timestampSeconds, now)) return false;
  return verifyNodeSignature({
    publicKeyRaw,
    method: request.method,
    pathAndQuery: rawPathAndQuery(request.url),
    timestamp: headers.timestamp,
    nonce: headers.nonce,
    body: bodyText,
    signature: headers.signature,
  });
}

/**
 * Claim a nonce for (node_id, nonce) — single-use inside the signature
 * window (§3A.2). The insert is the claim: onConflictDoNothing means a
 * replay inserts nothing and fails. Expired rows are deleted
 * opportunistically first. Call only AFTER the signature verifies, so
 * an attacker cannot burn a victim's nonces with forged requests.
 */
export async function claimRequestNonce(
  db: SinDb,
  nodeId: string,
  nonce: string,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    await db
      .delete(sinRequestNonces)
      .where(lt(sinRequestNonces.expiresAt, now));
  } catch {
    // Cleanup is opportunistic; a failure here must not fail the claim.
  }
  const inserted = await db
    .insert(sinRequestNonces)
    .values({
      nodeId,
      nonceHash: sha256Hex(nonce),
      // Twice the window: a timestamp up to one window ahead of this
      // clock stays valid for two windows from now, and the nonce must
      // outlive the signature it guards.
      expiresAt: new Date(
        now.getTime() + 2 * NODE_TIMESTAMP_WINDOW_SECONDS * 1000,
      ),
    })
    .onConflictDoNothing()
    .returning({ nodeId: sinRequestNonces.nodeId });
  return inserted.length > 0;
}

/** The pool's token-signing key, or null when unset/malformed. */
function poolTokenKey() {
  return loadPoolTokenPrivateKey(process.env.SIN_TOKEN_PRIVATE_KEY);
}

const tokenNotConfigured = (): Response =>
  Response.json({ error: "token_not_configured" }, { status: 503 });

/**
 * Authenticate the token door for one data route: Bearer access token
 * + fresh node signature. Steps (§3A.2/§3A.4): token signature + expiry
 * (logic.verifyAccessToken); scope for this route; then, for portal
 * tokens, the CURRENT key row — still valid, still bound to the
 * token's node — and the signature verified against the BOUND public
 * key (never a presented one). For env-key tokens (admin/shared) there
 * is no binding row, so the presented public key is required and the
 * token's node_id pins its hash. Finally the nonce is claimed, making
 * the signed request single-use.
 */
export async function authenticateToken(
  request: Request,
  bodyText: string,
  requiredScope: string,
  resolveDb: () => SinDb | null,
): Promise<{ auth: KeyAuth } | { response: Response }> {
  const privateKey = poolTokenKey();
  if (!privateKey) return { response: tokenNotConfigured() };

  const authorization = request.headers.get("authorization");
  const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization) : null;
  if (!match) return { response: unauthorized() };
  const claims = verifyAccessToken(match[1], privateKey);
  if (!claims) return { response: unauthorized() };
  if (!claims.scopes.includes(requiredScope)) {
    return { response: unauthorized() };
  }

  const headers = parseNodeHeaders(request);
  if (!headers || headers.nodeId !== claims.node_id) {
    return { response: unauthorized() };
  }

  const db = resolveDb();
  if (!db) {
    return {
      response: Response.json(
        { error: "database_not_configured" },
        { status: 503 },
      ),
    };
  }

  try {
    if (claims.key_id === "admin" || claims.key_id === "shared") {
      // Env-key token: no binding row exists, so the presented public
      // key is the signature source and the token's node_id pins it.
      if (!headers.publicKeyRaw) return { response: unauthorized() };
      if (nodeIdForPublicKey(headers.publicKeyRaw) !== claims.node_id) {
        return { response: unauthorized() };
      }
      if (
        !verifyNodeRequest(request, headers, headers.publicKeyRaw, bodyText)
      ) {
        return { response: unauthorized() };
      }
      if (!(await claimRequestNonce(db, headers.nodeId, headers.nonce))) {
        return { response: unauthorized() };
      }
      return {
        auth:
          claims.key_id === "admin"
            ? {
                kind: "admin",
                bucket: "env:admin",
                viaToken: true,
                scopes: claims.scopes,
                nodeId: claims.node_id,
              }
            : {
                kind: "shared",
                bucket: "env:shared",
                viaToken: true,
                scopes: claims.scopes,
                nodeId: claims.node_id,
              },
      };
    }

    // Portal token: re-check the CURRENT key row on every request —
    // this is what makes revoke / expiry / unbind kill a live token
    // immediately (§3A.4), not at token expiry.
    const row = await lookupPortalKeyById(db, claims.key_id);
    if (!row || !isPortalKeyValid(row)) return { response: unauthorized() };
    if (
      !row.boundNodePublicKey ||
      row.boundNodeId !== claims.node_id ||
      row.boundNodeId !== headers.nodeId
    ) {
      return { response: unauthorized() };
    }
    const boundPublicKeyRaw = decodeBase64Url(row.boundNodePublicKey, 32);
    if (!boundPublicKeyRaw) return { response: unauthorized() };
    if (
      headers.publicKeyRaw &&
      !headers.publicKeyRaw.equals(boundPublicKeyRaw)
    ) {
      return { response: unauthorized() };
    }
    if (!verifyNodeRequest(request, headers, boundPublicKeyRaw, bodyText)) {
      return { response: unauthorized() };
    }
    if (!(await claimRequestNonce(db, headers.nodeId, headers.nonce))) {
      return { response: unauthorized() };
    }
    // Portal token calls are check-ins too (§3.3): throttled touch,
    // fire-and-forget.
    try {
      await touchPortalKeyLastUsed(db, row.id);
    } catch {
      // Never fails the request (§3.3).
    }
    return {
      auth: {
        kind: "portal",
        bucket: `portal:${row.id}`,
        portal: row,
        viaToken: true,
        scopes: claims.scopes,
        nodeId: claims.node_id,
      },
    };
  } catch {
    return {
      response: Response.json(
        { error: "database_unavailable" },
        { status: 503 },
      ),
    };
  }
}

/**
 * The data-route door: a Bearer token goes through the token door
 * (§3A); anything else falls back to the legacy env-key door
 * (authenticateKey), kept for the official node and development pools.
 * A malformed Bearer header never falls back — presenting a token is
 * a commitment to the token door.
 */
export async function authenticateDataRequest(
  request: Request,
  bodyText: string,
  requiredScope: string,
  resolveDb: () => SinDb | null,
): Promise<{ auth: KeyAuth } | { response: Response }> {
  const authorization = request.headers.get("authorization");
  if (authorization && /^Bearer\b/i.test(authorization)) {
    return authenticateToken(request, bodyText, requiredScope, resolveDb);
  }
  return authenticateKey(request);
}

/**
 * Admin door for POST /v1/aggregate and POST /v1/playlists: the legacy
 * admin key, or a Bearer access token carrying the route's admin scope
 * (the official MetaSync exchanges its admin credential, §3A.4). A node
 * key — raw or token — gets 401.
 */
export async function authorizeAdminRequest(
  request: Request,
  bodyText: string,
  requiredScope: "aggregate:write" | "playlists:publish",
  resolveDb: () => SinDb | null,
): Promise<{ auth: KeyAuth } | { response: Response }> {
  const authorization = request.headers.get("authorization");
  if (authorization && /^Bearer\b/i.test(authorization)) {
    return authenticateToken(request, bodyText, requiredScope, resolveDb);
  }
  const denied = requireAdminKey(request);
  if (denied) return { response: denied };
  return { auth: { kind: "admin", bucket: "env:admin" } };
}

/**
 * Admin gate for POST /v1/aggregate and POST /v1/playlists: ONLY the
 * admin key (SIN_ADMIN_KEY) passes — a node key gets 401. Fails closed
 * (503) when SIN_ADMIN_KEY is not configured.
 */
function requireAdminKey(request: Request): Response | null {
  const admin = process.env.SIN_ADMIN_KEY;
  if (!admin) {
    return Response.json(
      { error: "admin_not_configured" },
      { status: 503 },
    );
  }
  if (matchesKey(request.headers.get("x-sin-key"), admin)) return null;
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

/**
 * The app's DB resolver. Production uses the real handle from db.ts;
 * tests swap in a fake via setDbResolverForTests to drive routes
 * end-to-end without a live Postgres (the same testability pattern as
 * aggregateOnce / publishPlaylists being exported helpers).
 */
let dbResolver: () => SinDb | null = getDb;

/** Test hook: replace the DB resolver (pass null to restore the real one). */
export function setDbResolverForTests(
  resolver: (() => SinDb | null) | null,
): void {
  dbResolver = resolver ?? getDb;
}

function requireDb(): { db: SinDb } | { response: Response } {
  const db = dbResolver();
  if (!db) {
    return {
      response: Response.json(
        { error: "database_not_configured" },
        { status: 503 },
      ),
    };
  }
  return { db };
}

/** Per-isolate request rate limiter (§3.2). */
let rateLimiter = new RequestRateLimiter();

/** Test hook: reset all rate-limit windows. */
export function resetRateLimiterForTests(): void {
  rateLimiter = new RequestRateLimiter();
}

const app = new Hono();

/**
 * The deployed build, set at deploy time by neon.ts from git: the exact
 * commit of the public repository this server runs, and whether the
 * working tree had uncommitted changes. Anyone can compare it with
 * github.com/Nezreka/MetaSync — "trust us" becomes "check us".
 */
export function buildInfo(env: Record<string, string | undefined> = process.env) {
  const commit = /^[0-9a-f]{40}$/.test(env.SIN_BUILD_COMMIT ?? "") ? env.SIN_BUILD_COMMIT! : null;
  return {
    commit,
    dirty: commit ? env.SIN_BUILD_DIRTY === "true" : null,
    source: commit ? `https://github.com/Nezreka/MetaSync/tree/${commit}` : null,
    deployedAt: env.SIN_BUILD_TIME || null,
  };
}

app.get("/health", (c) =>
  c.json({ ok: true, service: "sin", version: "0.1.0", build: buildInfo() }),
);

app.get("/v1/auth/public-key", (c) => {
  // Public (§3A.7): the pool's token-signing public key, so a node can
  // verify the token it was issued. Returns no pool data. Fails closed
  // (503) when the signing key is not configured.
  const privateKey = poolTokenKey();
  const publicRaw = privateKey ? poolTokenPublicKeyRaw(privateKey) : null;
  if (!privateKey || !publicRaw) return tokenNotConfigured();
  return c.json({ public_key: base64UrlEncode(publicRaw) });
});

app.post("/v1/auth/exchange", async (c) => {
  // The key exchange (§3A.4): raw key in (X-SIN-Key, once, over TLS),
  // short-lived pool-signed access token out. The request is signed by
  // the node the key is bound to; an unbound portal key records its
  // candidate node as pending and gets NO token until a person
  // approves the binding in the portal (§3A.3).
  const privateKey = poolTokenKey();
  if (!privateKey) return tokenNotConfigured();

  const request = c.req.raw;
  const provided = request.headers.get("x-sin-key");
  const headers = parseNodeHeaders(request);
  const now = new Date();

  // Exchange tripwires (§3A.8): per key fingerprint AND per node id.
  // The key bucket counts every attempt, good or bad. The node bucket
  // counts only requests whose signature verified (below): the node id
  // is a public value in a header, and counting unsigned attempts let
  // anyone who knew it spend a node's ten exchanges and lock it out.
  const pepper = process.env.API_KEY_PEPPER;
  const keyBucket = provided
    ? pepper &&
      !matchesKey(provided, process.env.SIN_ADMIN_KEY) &&
      !matchesKey(provided, process.env.SIN_INGEST_KEY)
      ? `key:${portalKeyHash(provided, pepper)}`
      : `key:${sha256Hex(provided)}`
    : "key:missing";
  if (!rateLimiter.allowExchange(keyBucket, now)) {
    return c.json({ error: "rate_limited" }, 429);
  }

  if (!headers) return unauthorized();

  const bodyText = await c.req.text();

  // Identify the credential. Env keys are operator/bootstrap doors;
  // anything else must resolve to a valid portal key.
  const isAdmin = matchesKey(provided, process.env.SIN_ADMIN_KEY);
  const isShared = !isAdmin && matchesKey(provided, process.env.SIN_INGEST_KEY);
  let portalRow: PortalKeyRow | null = null;
  let db: SinDb | null = null;
  if (!isAdmin && !isShared) {
    if (!provided) return unauthorized();
    if (!pepper) {
      if (!process.env.SIN_INGEST_KEY && !process.env.SIN_ADMIN_KEY) {
        return c.json({ error: "ingest_not_configured" }, 503);
      }
      return unauthorized();
    }
    const found = requireDb();
    if ("response" in found) return found.response;
    db = found.db;
    try {
      portalRow = await lookupPortalKey(db, provided, pepper);
    } catch {
      return c.json({ error: "database_unavailable" }, 503);
    }
    if (!portalRow || !isPortalKeyValid(portalRow)) return unauthorized();
  }

  // The exchange needs the nonce store even for env credentials.
  if (!db) {
    const found = requireDb();
    if ("response" in found) return found.response;
    db = found.db;
  }

  try {
    if (portalRow && !portalRow.boundNodePublicKey) {
      // Unbound portal key: the presented public key is the candidate.
      // A different already-pending node is never displaced — the same
      // generic 401 as any other failure (no oracle, §3A.3).
      if (!headers.publicKeyRaw || !headers.publicKeyPresented) {
        return unauthorized();
      }
      const candidateNodeId = nodeIdForPublicKey(headers.publicKeyRaw);
      if (candidateNodeId !== headers.nodeId) return unauthorized();
      if (
        portalRow.pendingNodePublicKey &&
        (portalRow.pendingNodePublicKey !== headers.publicKeyPresented ||
          portalRow.pendingNodeId !== headers.nodeId)
      ) {
        return unauthorized();
      }
      if (
        !verifyNodeRequest(request, headers, headers.publicKeyRaw, bodyText, now)
      ) {
        return unauthorized();
      }
      if (!rateLimiter.allowExchange(`node:${headers.nodeId}`, now)) {
        return c.json({ error: "rate_limited" }, 429);
      }
      if (!(await claimRequestNonce(db, headers.nodeId, headers.nonce, now))) {
        return unauthorized();
      }
      await storePendingNodeBinding(
        db,
        portalRow.id,
        headers.nodeId,
        headers.publicKeyPresented,
        now,
      );
      // No token until a person approves this node in the portal.
      return c.json({ status: "binding_pending" }, 202);
    }

    // Bound (portal) or operator (env) exchange: verify the signature
    // against the key the credential is tied to.
    let expectedPublicRaw: Buffer;
    if (portalRow) {
      if (
        portalRow.boundNodeId !== headers.nodeId ||
        !portalRow.boundNodePublicKey
      ) {
        return unauthorized();
      }
      const boundRaw = decodeBase64Url(portalRow.boundNodePublicKey, 32);
      if (!boundRaw) return unauthorized();
      if (headers.publicKeyRaw && !headers.publicKeyRaw.equals(boundRaw)) {
        return unauthorized();
      }
      expectedPublicRaw = boundRaw;
    } else {
      if (!headers.publicKeyRaw) return unauthorized();
      if (nodeIdForPublicKey(headers.publicKeyRaw) !== headers.nodeId) {
        return unauthorized();
      }
      expectedPublicRaw = headers.publicKeyRaw;
    }
    if (!verifyNodeRequest(request, headers, expectedPublicRaw, bodyText, now)) {
      return unauthorized();
    }
    if (!rateLimiter.allowExchange(`node:${headers.nodeId}`, now)) {
      return c.json({ error: "rate_limited" }, 429);
    }
    if (!(await claimRequestNonce(db, headers.nodeId, headers.nonce, now))) {
      return unauthorized();
    }

    const scopes = isAdmin
      ? ADMIN_TOKEN_SCOPES
      : USER_TOKEN_SCOPES;
    const issued = issueAccessToken(
      privateKey,
      {
        keyId: portalRow ? portalRow.id : isAdmin ? "admin" : "shared",
        nodeId: headers.nodeId,
        scopes,
      },
      now,
    );
    if (portalRow) {
      // A successful exchange is the node's check-in (§1 step 6).
      try {
        await touchPortalKeyLastUsed(db, portalRow.id, now);
      } catch {
        // Fire-and-forget (§3.3).
      }
    }
    // Metadata issuance (§9/§10) rides the 200 only — never the 202
    // binding-pending or any error response. The attestation is for a
    // BOUND portal key only: env-credential exchanges (admin/shared)
    // have no portal row and no bound_at, and receive none — standing
    // is a property of a portal-bound key, and that path never earns
    // it. node_key is re-encoded from expectedPublicRaw, the decoded
    // raw bytes (the presented key's, verified identical to the bound
    // key's) — never the stored bound_node_public_key string, which
    // is the binding-time header exactly as sent, un-normalised.
    const extra: {
      attestation?: BindingAttestation;
      revocations?: RevocationListObject;
    } = {};
    if (portalRow && portalRow.boundAt) {
      // BEFORE signing: the node this attestation names must be on
      // record as seen, or it could never be revoked during the
      // attestation's 7-day life. The revocation sync also records
      // seen bindings, but it reads portal_keys AFTER this handler
      // read its row (an unbind in between erases the binding before
      // the sync ever sees it) and it is fail-soft (its failure is
      // logged, the exchange still succeeds) — so the sync alone
      // leaves a gap exactly where it matters. This insert is the
      // guarantee: per-exchange, never memoized, and if it fails the
      // attestation is omitted (the exchange still succeeds).
      // Defence in depth first: the id the revocation bookkeeping
      // tracks (portalRow.boundNodeId) must be the id OF THE KEY
      // being attested — today they agree only by how the portal
      // stored the binding, so verify it here rather than trust it.
      let preIssuanceFailure: string | null = null;
      if (
        !portalRow.boundNodeId ||
        nodeIdForPublicKey(expectedPublicRaw) !== portalRow.boundNodeId
      ) {
        preIssuanceFailure = "bound_node_id_mismatch";
      } else {
        try {
          await db
            .insert(metaSeenBindings)
            .values({ nodeId: portalRow.boundNodeId, keyId: portalRow.id })
            .onConflictDoNothing();
        } catch {
          preIssuanceFailure = "seen_record_failed";
        }
      }
      if (preIssuanceFailure) {
        console.error(`sin: attestation omitted (${preIssuanceFailure})`);
      } else {
        const attestation = buildBindingAttestation(privateKey, {
          nodeKeyRaw: expectedPublicRaw,
          boundAt: portalRow.boundAt,
          now,
        });
        if (attestation) {
          extra.attestation = attestation;
        } else {
          // Omission is correct behavior (the node would drop an
          // unusable attestation anyway) — but a silent omission hides
          // a clock-skewed or malformed binding forever, so log the
          // reason category. No key material, no identifiers.
          const reason =
            expectedPublicRaw.length !== 32
              ? "malformed_key"
              : Math.floor(portalRow.boundAt.getTime() / 1000) >
                  Math.floor(now.getTime() / 1000)
                ? "bound_at_ahead_of_clock"
                : "bound_at_invalid";
          console.error(`sin: attestation omitted (${reason})`);
        }
      }
    }
    // The current revocation list (§10): the exchange is the issuer's
    // own endpoint — the delivery channel a withholding relay cannot
    // sit on. Fail-soft like the attestation consumer: a list that
    // cannot be built is omitted, never a failed exchange.
    try {
      extra.revocations = await buildRevocationListMemoized(
        db,
        privateKey,
        now,
      );
    } catch (err) {
      // Omitted; the node keeps whatever list it already holds.
      // Logged, not silent: the sync also records newly seen
      // bindings, so an unlogged failure would let the revocation
      // bookkeeping fall behind invisibly.
      console.error(
        `sin: revocation sync failed on exchange: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
    }
    return c.json({
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_at: issued.expiresAt.toISOString(),
      scopes: [...scopes],
      key_prefix: portalRow ? portalRow.keyPrefix : null,
      node_id: headers.nodeId,
      ...extra,
    });
  } catch {
    return c.json({ error: "database_unavailable" }, 503);
  }
});

/** The revocation sync memo, shared by the feed route and the
 *  exchange carriage. Each buildRevocationList call is a full sync
 *  (portal read + seen recording + materialization + a possible
 *  sequence advance) — O(total keys) with several writes — so
 *  running one per request makes both endpoints write amplifiers:
 *  the feed is public and unauthenticated, and the exchange is the
 *  node's routine check-in. The relay — the feed's only real
 *  consumer — polls on a 300s interval, so a 30s per-isolate memo
 *  caps the write volume while adding at most 30s to a revocation's
 *  visibility, well inside one poll cycle. The memo holds a list
 *  that was signed from stored state, so it cannot resurrect a
 *  superseded sequence/set pairing; it can only serve a lower seq,
 *  which holders ignore. The ONE revocation write never memoized is
 *  the exchange's pre-signing seen insert (see the issuance block):
 *  that one is the guarantee a fresh attestation is revocable, and
 *  it runs on every exchange regardless of this memo. */
const REVOCATION_SYNC_TTL_MS = 30_000;
let revocationSyncMemo: { at: number; list: RevocationListObject } | null =
  null;

export function resetRevocationFeedMemoForTests(): void {
  revocationSyncMemo = null;
}

async function buildRevocationListMemoized(
  db: SinDb,
  privateKey: KeyObject,
  now: Date = new Date(),
): Promise<RevocationListObject> {
  if (
    revocationSyncMemo &&
    Date.now() - revocationSyncMemo.at < REVOCATION_SYNC_TTL_MS
  ) {
    return revocationSyncMemo.list;
  }
  const list = await buildRevocationList(db, privateKey, now);
  revocationSyncMemo = { at: Date.now(), list };
  return list;
}

app.get("/v1/meta/revocations", async (c) => {
  // The issuer-signed revocation list (§10) — the relay's copy,
  // fetched by RevocationFeed (relay/metasync_relay/revocations.py)
  // on an interval. Public by design: the list is a signed public
  // statement (key status only, never account information), and the
  // relay's fetcher sends no credentials. The BARE list object — no
  // envelope. Serving syncs the bookkeeping with portal_keys first,
  // so an unbind or a key revocation is reflected on the next poll;
  // the sequence advances only when the served set changes.
  const privateKey = poolTokenKey();
  if (!privateKey) return tokenNotConfigured();
  const found = requireDb();
  if ("response" in found) return found.response;
  try {
    const list = await buildRevocationListMemoized(found.db, privateKey);
    return c.json(list);
  } catch {
    return c.json({ error: "database_unavailable" }, 503);
  }
});

app.get("/v1/whoami", async (c) => {
  // Connection test for the node (§3.4): any valid key type passes,
  // via the legacy key door or the token door. Reveals nothing the
  // caller doesn't already know.
  const gate = await authenticateDataRequest(c.req.raw, "", "whoami:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowWhoami(auth.bucket, new Date())) {
    return c.json({ error: "rate_limited" }, 429);
  }
  if (auth.kind === "portal") {
    // An approved node also learns how big the network is: how many
    // installs reported the week that closed (and the one before), and
    // the threshold a chart needs. A count of installs, never items or
    // who; the same kind of number report_populations already keeps. It
    // lets a node show "12 installs reported, charts start at 15"
    // instead of empty charts with no explanation. A database hiccup
    // never fails the connection test: the field is just left out.
    const db = dbResolver();
    let network: Awaited<ReturnType<typeof networkProgress>> | undefined;
    if (db) {
      try {
        network = await networkProgress(db);
      } catch {
        network = undefined;
      }
    }
    return c.json({ ok: true, keyPrefix: auth.portal.keyPrefix, ...(network ? { network } : {}) });
  }
  return c.json({ ok: true });
});

app.post("/v1/report", async (c) => {
  // Auth first — before body parsing or any DB data work. The token
  // door needs the raw body to verify the node signature over it; the
  // text is read (not parsed) for that, and the same text is what gets
  // validated below. The gate's result feeds pass/fail, the rate-limit
  // bucket, and (portal keys only) the last_used_at touch. Nothing
  // about the credential enters the insert (P2/P7).
  const authorization = c.req.header("authorization");
  const tokenBodyText =
    authorization && /^Bearer\b/i.test(authorization)
      ? await c.req.text()
      : null;
  const gate = await authenticateDataRequest(
    c.req.raw,
    tokenBodyText ?? "",
    "report:write",
    dbResolver,
  );
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowReport(auth.bucket, new Date())) {
    return c.json({ error: "rate_limited" }, 429);
  }

  const bodyText = tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_REPORT_BODY_BYTES) {
    return c.json({ error: "payload_too_large", maxBytes: MAX_REPORT_BODY_BYTES }, 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const validation = validateReport(parsed);
  if (!validation.ok) {
    return c.json({ error: "invalid_report", details: validation.errors }, 400);
  }
  const report = validation.value;
  // Only the week that just closed (what a node sends) or the current
  // one: nobody can backfill an old week or pre-stuff a future one.
  if (!openReportWeeks().includes(report.week)) {
    return c.json({ error: "week_not_open", openWeeks: openReportWeeks() }, 400);
  }

  // One report per approved node per week. For a portal key the claim
  // is made here, from the authenticated key: the body's token is the
  // client's own word, and a node that varied it would count as many
  // installs. Only the operator's env keys (the official node, local
  // development pools) are deduped by the body token.
  let claim = report.token;
  if (auth.kind === "portal") {
    const pepper = process.env.API_KEY_PEPPER;
    if (!pepper) return c.json({ error: "ingest_not_configured" }, 503);
    claim = reportClaimForKey(auth.portal.id, report.week, pepper);
  }

  const found = requireDb();
  if ("response" in found) return found.response;

  // Count on arrival (migration 0008): claim the week's token, then add
  // +1 per distinct signal to the private running counts — one
  // transaction, so a report is either fully counted or not at all.
  // Nothing per-node is stored: the token row and the counts are never
  // linked. The rows are built ONLY from the validated body, so no
  // key/account reference exists anywhere in them (P1/P2/P7).
  const accepted = await countReport(found.db, report, claim);
  if (accepted === null) {
    return c.json({ accepted: 0, duplicate: true, week: report.week }, 200);
  }
  return c.json({ accepted, duplicate: false, week: report.week }, 201);
});

/**
 * Count one validated report: claim (week, claim) in report_tokens and,
 * if the claim is new, increment aggregate_counts once per distinct
 * signal. Returns the number of signals counted, or null when this
 * claim already reported this week (binary per node per week: the
 * second report counts nothing). `claim` is the server-made per-key
 * value for a portal key (reportClaimForKey); only the operator's env
 * keys fall back to the body's own token. Exported for tests.
 */
export async function countReport(
  db: SinDb,
  report: ReportInput,
  claim: string = report.token,
): Promise<number | null> {
  const increments = reportToCountIncrements(report);
  return db.transaction(async (tx) => {
    const claimed = await tx
      .insert(reportTokens)
      .values({ week: report.week, tokenHash: claim })
      .onConflictDoNothing()
      .returning({ week: reportTokens.week });
    if (claimed.length === 0) return null;
    const optin = report.churnOptin ? 1 : 0;
    await tx
      .insert(reportPopulations)
      .values({ week: report.week, reports: 1, churnOptin: optin })
      .onConflictDoUpdate({
        target: reportPopulations.week,
        set: {
          reports: sql`${reportPopulations.reports} + 1`,
          churnOptin: sql`${reportPopulations.churnOptin} + ${optin}`,
        },
      });
    await addToCounts(tx, increments.map((i) => ({ ...i, nodeCount: 1 })));
    return increments.length;
  });
}

/** Add node counts into aggregate_counts (chunked multi-row upserts). */
async function addToCounts(
  db: Pick<SinDb, "insert">,
  rows: { week: string; signal: string; mbid: string; nodeCount: number }[],
): Promise<void> {
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db
      .insert(aggregateCounts)
      .values(rows.slice(i, i + CHUNK))
      .onConflictDoUpdate({
        target: [aggregateCounts.week, aggregateCounts.signal, aggregateCounts.mbid],
        set: { nodeCount: sql`${aggregateCounts.nodeCount} + excluded.node_count` },
      });
  }
}

/**
 * Run one aggregation (publication) pass:
 *  1. drain raw_reports rows left by the pre-0008 ingest path into the
 *     running counts (distinct tokens per item), deleting them;
 *  2. publish every running count at or above k into `aggregates`, the
 *     only table the public routes read;
 *  3. prune report tokens for weeks that can no longer be reported;
 *  4. log the run.
 * Counts are exact however reports are spread over the week: they were
 * added as reports arrived and are never recounted from a subset.
 * Exported for tests / a future Function Trigger (schedule) to call.
 */
export async function aggregateOnce(
  db: SinDb,
  opts: { week?: string; now?: Date; trigger?: string } = {},
): Promise<{ aggregatesWritten: number; rawDeleted: number; week: string | null }> {
  const now = opts.now ?? new Date();

  const drained = await db
    .delete(rawReports)
    .where(opts.week ? eq(rawReports.week, opts.week) : isNotNull(rawReports.id))
    .returning();
  if (drained.length > 0) {
    const legacy = aggregateRawReports(
      drained.map((r) => ({
        week: r.week,
        token: r.tokenHash,
        signal: r.signal as AggregateRow["signal"],
        mbid: r.mbid,
        receivedAt: r.receivedAt,
      })),
      1,
    );
    await addToCounts(db, legacy);
  }

  const publishable = await db
    .select()
    .from(aggregateCounts)
    .where(
      opts.week
        ? and(eq(aggregateCounts.week, opts.week), gte(aggregateCounts.nodeCount, K_PUBLISH_THRESHOLD))
        : gte(aggregateCounts.nodeCount, K_PUBLISH_THRESHOLD),
    );

  const AGG_CHUNK = 500;
  for (let i = 0; i < publishable.length; i += AGG_CHUNK) {
    await db
      .insert(aggregates)
      .values(
        publishable.slice(i, i + AGG_CHUNK).map((a) => ({
          week: a.week,
          signal: a.signal,
          mbid: a.mbid,
          nodeCount: a.nodeCount,
          computedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [aggregates.week, aggregates.signal, aggregates.mbid],
        set: {
          nodeCount: sql`excluded.node_count`,
          computedAt: sql`excluded.computed_at`,
        },
      });
  }

  const oldestKeptWeek = isoWeekOf(
    new Date(now.getTime() - REPORT_TOKEN_RETENTION_WEEKS * 7 * 86_400_000),
  );
  await db.delete(reportTokens).where(lt(reportTokens.week, oldestKeptWeek));
  // Below-k counts for weeks that can no longer change are useless and
  // are the only per-item data that is not public: drop them. Everything
  // at or above k was copied to `aggregates` above, in this same pass.
  const oldestCountWeek = isoWeekOf(
    new Date(now.getTime() - COUNT_RETENTION_WEEKS * 7 * 86_400_000),
  );
  await db.delete(aggregateCounts).where(lt(aggregateCounts.week, oldestCountWeek));

  const week =
    opts.week ??
    publishable.reduce<string | null>((w, a) => (w === null || a.week > w ? a.week : w), null);
  await db.insert(indexPublications).values({
    week: week ?? "none",
    trigger: opts.trigger ?? "manual",
    aggregateCount: publishable.length,
    rawDeleted: drained.length,
    publishedAt: now,
  });

  return { aggregatesWritten: publishable.length, rawDeleted: drained.length, week };
}

app.post("/v1/aggregate", async (c) => {
  // Admin only since the §9 key split: user nodes must not be able to
  // trigger aggregation with the shared node key. The token door
  // requires the aggregate:write scope (§3A.4).
  const bodyText = await c.req.text();
  const gate = await authorizeAdminRequest(
    c.req.raw,
    bodyText,
    "aggregate:write",
    dbResolver,
  );
  if ("response" in gate) return gate.response;

  const found = requireDb();
  if ("response" in found) return found.response;

  let week: string | undefined;
  const text = bodyText;
  if (text.trim().length > 0) {
    try {
      const body = JSON.parse(text) as { week?: unknown };
      if (body.week !== undefined) {
        if (!isIsoWeekString(body.week)) {
          return c.json({ error: "week must be an ISO week string" }, 400);
        }
        week = body.week;
      }
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
  }

  const result = await aggregateOnce(found.db, { week, trigger: "manual" });
  return c.json({ ok: true, ...result });
});

/**
 * What the daily scheduled job (.github/workflows/compose.yml) checks
 * after it composes: how many installs reported the week that closed and
 * the current one, and which charts are published for the closed week.
 * Counts and chart keys only, nothing per install. Exported for tests.
 */
export async function adminStatus(db: SinDb, now: Date = new Date()) {
  const [closed, current] = openReportWeeks(now) as [string, string];
  const previous = isoWeekOf(new Date(now.getTime() - 14 * 86_400_000));
  // Reports: one report_tokens row per accepted report (kept 3 weeks, so
  // the week before the closed one is there too: "reports stopped" means
  // it had some and the closed week has none). report_populations only began
  // counting with migration 0010; it supplies the opted-in share.
  const tokens = (
    await db.select({ week: reportTokens.week }).from(reportTokens).where(inArray(reportTokens.week, [previous, closed, current]))
  ).filter((r) => r.week === previous || r.week === closed || r.week === current);
  const reportsFor = (week: string) => tokens.filter((r) => r.week === week).length;
  const populations = (
    await db.select().from(reportPopulations).where(inArray(reportPopulations.week, [closed, current]))
  ).filter((r) => r.week === closed || r.week === current);
  const pop = (week: string) => populations.find((r) => r.week === week);
  const charts = (
    await db
      .select({ week: canonicalPlaylists.week, key: canonicalPlaylists.key, publishedAt: canonicalPlaylists.publishedAt })
      .from(canonicalPlaylists)
      .where(eq(canonicalPlaylists.week, closed))
  ).filter((r) => r.week === closed);
  const lastPublished = charts.reduce<Date | null>(
    (latest, r) => (r.publishedAt && (!latest || r.publishedAt > latest) ? r.publishedAt : latest),
    null,
  );
  return {
    now: now.toISOString(),
    weeks: { previous, closed, current },
    reports: {
      previous: reportsFor(previous),
      closed: reportsFor(closed),
      current: reportsFor(current),
      closedChurnOptin: pop(closed)?.churnOptin ?? 0,
    },
    charts: {
      week: closed,
      count: charts.length,
      keys: charts.map((r) => r.key).sort(),
      lastPublishedAt: lastPublished ? lastPublished.toISOString() : null,
    },
  };
}

/**
 * The network's size, for an approved node (GET /v1/whoami): how many
 * installs reported the week that closed and the week before, and the
 * publish threshold. Counts of accepted reports only (one report_tokens
 * row per accepted report), never which installs. Exported for tests.
 */
export async function networkProgress(db: SinDb, now: Date = new Date()) {
  const [closed] = openReportWeeks(now) as [string, string];
  const previous = isoWeekOf(new Date(now.getTime() - 14 * 86_400_000));
  const tokens = (
    await db.select({ week: reportTokens.week }).from(reportTokens).where(inArray(reportTokens.week, [previous, closed]))
  ).filter((r) => r.week === previous || r.week === closed);
  const installsIn = (week: string) => tokens.filter((r) => r.week === week).length;
  return {
    week: closed,
    installs: installsIn(closed),
    previousWeek: previous,
    previousInstalls: installsIn(previous),
    publishThreshold: K_PUBLISH_THRESHOLD,
  };
}

app.get("/v1/admin/status", async (c) => {
  // The operator's env admin key only: this is for the scheduled job.
  const denied = requireAdminKey(c.req.raw);
  if (denied) return denied;
  const found = requireDb();
  if ("response" in found) return found.response;
  return c.json({ ok: true, ...(await adminStatus(found.db)) });
});

/* ------------------------------------------------------------------ */
/* Composer: weekly auto-publish (see logic.ts selectChartSpecs).      */
/* One pass: aggregate fresh, select chart specs, resolve up to        */
/* `budget` missing MBIDs through MusicBrainz (cached in               */
/* mb_resolutions), publish every spec whose items all resolved.       */
/* Resumable by construction: call again to continue where it left.    */
/* ------------------------------------------------------------------ */

let mbResolver = new MbResolver();
let lbPopularity = new ListenBrainzPopularity();
let lbCharts = new ListenBrainzCharts();

/** Test hook: swap the composer's outside sources (pass nothing to
 *  restore the real ones), so compose runs end-to-end with no network. */
export function setComposeSourcesForTests(sources: {
  mb?: MbResolver;
  popularity?: ListenBrainzPopularity;
  charts?: ListenBrainzCharts;
} = {}): void {
  mbResolver = sources.mb ?? new MbResolver();
  lbPopularity = sources.popularity ?? new ListenBrainzPopularity();
  lbCharts = sources.charts ?? new ListenBrainzCharts();
}
const COMPOSE_DEFAULT_BUDGET = 40;
const COMPOSE_MAX_BUDGET = 200;

/** The release groups a breakout artist contributes: ones the network
 *  itself charted this week first, then the artist's best-known. */
function artistGroupPicks(
  bundle: Extract<MbBundle, { kind: "artist" }>,
  chartedMbids: Set<string>,
): string[] {
  const charted = bundle.releaseGroupMbids.filter((g) => chartedMbids.has(g));
  const rest = bundle.releaseGroupMbids.filter((g) => !chartedMbids.has(g));
  return [...charted, ...rest].slice(0, 2);
}

app.post("/v1/compose", async (c) => {
  // Admin only, same trust as aggregation (aggregate:write scope).
  const bodyText = await c.req.text();
  const gate = await authorizeAdminRequest(c.req.raw, bodyText, "aggregate:write", dbResolver);
  if ("response" in gate) return gate.response;
  const found = requireDb();
  if ("response" in found) return found.response;
  const { db } = found;

  let budget = COMPOSE_DEFAULT_BUDGET;
  let weekArg: string | undefined;
  if (bodyText.trim().length > 0) {
    try {
      const body = JSON.parse(bodyText) as { week?: unknown; budget?: unknown };
      if (body.week !== undefined) {
        if (!isIsoWeekString(body.week)) {
          return c.json({ error: "week must be an ISO week string" }, 400);
        }
        weekArg = body.week;
      }
      if (typeof body.budget === "number" && Number.isFinite(body.budget)) {
        budget = Math.max(0, Math.min(COMPOSE_MAX_BUDGET, Math.floor(body.budget)));
      }
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
  }

  await aggregateOnce(db, { trigger: "compose" });
  // The week that just closed: nodes report it from Monday on, and a
  // daily compose picks up late reports. (Defaulting to the latest week
  // with published counts would pin the charts to that old week for as
  // long as no newer week reaches k.)
  const week = weekArg ?? openReportWeeks()[0]!;

  const priors = await priorWeeksOf(db, week);
  const previousWeek = priors[priors.length - 1] ?? null;
  const rows = await loadAggregates(db, [week, ...priors]);
  const [population] = await db
    .select()
    .from(reportPopulations)
    .where(eq(reportPopulations.week, week));
  const networkSpecs = selectChartSpecs(rows, week, priors, previousWeek, population);
  const chartedMbids = new Set(rows.filter((r) => r.week === week).map((r) => r.mbid));

  // Cold start (logic.ts fillFromPublic): Trending and Just Landed take
  // public ListenBrainz items in the slots the network cannot fill yet.
  // Network items always rank first; a failed public read fills nothing.
  const seeds = await lbCharts.seeds();
  const specs: ChartSpec[] = networkSpecs.filter((s) => !(s.key in PUBLIC_FILL_CHARTS));
  for (const key of Object.keys(PUBLIC_FILL_CHARTS) as PublicFillKey[]) {
    const filled = fillFromPublic(key, networkSpecs.find((s) => s.key === key), seeds[key]);
    if (filled) specs.push(filled);
  }

  // Everything this week's specs reference, first-order.
  const needed = new Map<string, "release-group" | "artist">();
  for (const spec of specs) {
    for (const item of spec.items) needed.set(item.mbid, item.kind);
  }

  const bundles = new Map<string, MbBundle>();
  if (needed.size > 0) {
    const cached = await db
      .select()
      .from(mbResolutions)
      .where(inArray(mbResolutions.mbid, [...needed.keys()]));
    for (const row of cached) bundles.set(row.mbid, row.bundle);
  }

  let fetched = 0;
  const fetchOne = async (mbid: string, kind: "release-group" | "artist") => {
    if (bundles.has(mbid) || fetched >= budget) return;
    fetched += 1;
    try {
      const bundle =
        kind === "artist" ? await mbResolver.artist(mbid) : await mbResolver.releaseGroup(mbid);
      if (bundle) {
        bundles.set(mbid, bundle);
        await db
          .insert(mbResolutions)
          .values({ mbid, kind, bundle })
          .onConflictDoNothing();
      }
    } catch {
      // A failed lookup is retried on the next pass; never cached, never fatal.
    }
  };
  for (const [mbid, kind] of needed) await fetchOne(mbid, kind);
  // Second order: breakout artists' chosen release groups.
  for (const spec of specs) {
    for (const item of spec.items) {
      if (item.kind !== "artist") continue;
      const artist = bundles.get(item.mbid);
      if (!artist || artist.kind !== "artist") continue;
      for (const g of artistGroupPicks(artist, chartedMbids)) {
        await fetchOne(g, "release-group");
      }
    }
  }

  // Each charted album contributes its most popular tracks (up to
  // CHART_TRACKS_PER_ALBUM), ranked by ListenBrainz's public listen data.
  // Looked up once per album and kept in its cached bundle; same pass
  // budget as MusicBrainz. A failed lookup leaves the album on its first
  // tracks for now and is retried on the next pass.
  let popularityFetched = 0;
  for (const [mbid, bundle] of bundles) {
    if (bundle.kind !== "release-group" || bundle.topTrackIds !== undefined) continue;
    if (popularityFetched >= budget) break;
    popularityFetched += 1;
    try {
      const popularity = await lbPopularity.recordings(bundle.tracks.map((t) => t.id));
      const updated = { ...bundle, topTrackIds: pickTopTrackIds(bundle.tracks, popularity) };
      bundles.set(mbid, updated);
      await db
        .insert(mbResolutions)
        .values({ mbid, kind: "release-group", bundle: updated })
        .onConflictDoUpdate({ target: mbResolutions.mbid, set: { bundle: updated } });
    } catch {
      // Not cached: the next pass asks again.
    }
  }

  const meta = new Map<string, ResolvedMeta>();
  for (const [mbid, bundle] of bundles) {
    if (bundle.kind === "release-group") {
      meta.set(mbid, { genre: bundle.genre, year: bundle.year });
    }
  }
  // Genre/decade editions of Trending, Most Wanted and Just Landed. An
  // edition built from public fill items carries the same honest name as
  // its base ("Trending: Rock · from ListenBrainz").
  const allSpecs: ChartSpec[] = [...specs, ...buildEditions(specs, meta)];

  const published: string[] = [];
  const pending: Record<string, number> = {};
  const now = new Date();
  // Each published chart's track ids, so an edition that would replay its
  // base (bases come first in allSpecs) is skipped, and so withdrawn.
  const publishedIds = new Map<string, string[]>();
  for (const spec of allSpecs) {
    // Each item's tracks, best first; laid out round by round below.
    const perItem: PlaylistTrack[][] = [];
    let missing = 0;
    let networkIncluded = 0;
    let publicIncluded = 0;
    for (const item of spec.items) {
      const bundle = bundles.get(item.mbid);
      if (!bundle) {
        // A public fill item MusicBrainz has not resolved (yet, or ever:
        // no official release) is skipped, not waited for — the network's
        // own items are the ones a chart must never publish without.
        if (item.source !== "public") missing += 1;
        continue;
      }
      // Spec items are release groups and artists only; recording
      // bundles live in their own map (the Top Tracks merge below).
      const groups =
        bundle.kind === "release-group"
          ? [bundle]
          : bundle.kind === "artist"
            ? artistGroupPicks(bundle, chartedMbids)
                .map((g) => bundles.get(g))
                .filter((b): b is Extract<MbBundle, { kind: "release-group" }> => b?.kind === "release-group")
            : [];
      if (bundle.kind === "artist" && groups.length === 0) {
        missing += 1;
        continue;
      }
      // An artist item (Breakouts) interleaves its albums' picks too.
      perItem.push(interleaveByRank(groups.map((g) => chartTracksFor(g))));
      if (item.source === "public") publicIncluded += 1;
      else networkIncluded += 1;
    }
    const capped = interleaveByRank(perItem, CHART_MAX_TRACKS);
    if (missing > 0 || capped.length === 0) {
      pending[spec.key] = missing;
      continue;
    }
    const ids = capped.map((t) => t.id);
    if (spec.base && editionRepeatsBase(ids, publishedIds.get(spec.base) ?? [])) continue;
    publishedIds.set(spec.key, ids);
    const name = sourcedName(
      spec.key in PUBLIC_FILL_CHARTS ? PUBLIC_FILL_CHARTS[spec.key as PublicFillKey] : spec.name,
      networkIncluded,
      publicIncluded,
    );
    await db
      .insert(canonicalPlaylists)
      .values({ week, key: spec.key, name, tracks: capped, publishedAt: now })
      .onConflictDoUpdate({
        target: [canonicalPlaylists.week, canonicalPlaylists.key],
        set: { name, tracks: capped, publishedAt: now },
      });
    published.push(spec.key);
  }

  // Top Tracks: the network's own song chart first (listen_track —
  // DESIGN-LISTEN-TRACK-SIGNALS.md §7), then ListenBrainz's public rows
  // in the slots the network leaves empty. Network items resolve
  // through MusicBrainz recording lookups, cached permanently in
  // mb_resolutions and sharing this pass's fetch budget, paced like
  // every other resolution. The public rows need no lookups (they
  // carry titles, artists and covers).
  const networkRecordings = networkTopTrackItems(rows, week);
  const recordingBundles = new Map<string, RecordingBundle>();
  if (networkRecordings.length > 0) {
    const cachedRecs = await db
      .select()
      .from(mbResolutions)
      .where(inArray(mbResolutions.mbid, networkRecordings.map((i) => i.mbid)));
    for (const row of cachedRecs) {
      if (row.bundle.kind === "recording") recordingBundles.set(row.mbid, row.bundle);
    }
  }
  let missingRecordings = 0;
  for (const item of networkRecordings) {
    if (recordingBundles.has(item.mbid)) continue;
    if (fetched >= budget) {
      missingRecordings += 1;
      continue;
    }
    fetched += 1;
    try {
      const bundle = await mbResolver.recording(item.mbid);
      if (bundle) {
        recordingBundles.set(item.mbid, bundle);
        await db
          .insert(mbResolutions)
          .values({ mbid: item.mbid, kind: "recording", bundle })
          .onConflictDoNothing();
      } else {
        missingRecordings += 1;
      }
    } catch {
      // A failed lookup is retried on the next pass; never cached, never fatal.
      missingRecordings += 1;
    }
  }
  if (missingRecordings > 0) {
    // Publish discipline mirrors the album charts: an unresolved
    // network item holds the whole chart pending (the last good
    // version keeps serving; the key stays out of the withdrawal
    // set below). Public rows never block.
    pending[TOP_TRACKS_KEY] = missingRecordings;
  } else {
    const merged = mergeTopTracks(
      networkRecordings
        .map((i) => recordingBundles.get(i.mbid))
        .filter((b): b is RecordingBundle => b !== undefined)
        .map((b) => ({
          track: b.track,
          artistKeys: [
            ...new Set(
              [b.artistMbid?.toLowerCase(), b.artistName.toLowerCase()].filter(
                (k): k is string => !!k,
              ),
            ),
          ],
        })),
      seeds.recordings,
    );
    if (merged.tracks.length > 0) {
      const name = sourcedName(TOP_TRACKS_BASE_NAME, merged.networkCount, merged.publicCount);
      await db
        .insert(canonicalPlaylists)
        .values({ week, key: TOP_TRACKS_KEY, name, tracks: merged.tracks, publishedAt: now })
        .onConflictDoUpdate({
          target: [canonicalPlaylists.week, canonicalPlaylists.key],
          set: { name, tracks: merged.tracks, publishedAt: now },
        });
      published.push(TOP_TRACKS_KEY);
    } else {
      // Neither source yielded a track: publish nothing, and keep the
      // key out of the withdrawal set — this pass says nothing about
      // what is stale.
      pending[TOP_TRACKS_KEY] = 0;
    }
  }

  // A chart this week's pass no longer produces (an edition whose genre
  // fell under 8 albums, say) is withdrawn rather than served stale.
  // Pending charts keep their last good version until they resolve, and a
  // pass that produced nothing at all (ListenBrainz down on an empty
  // network) withdraws nothing: it says nothing about what is stale.
  const keep = [...published, ...Object.keys(pending)];
  if (keep.length > 0) {
    await db
      .delete(canonicalPlaylists)
      .where(and(eq(canonicalPlaylists.week, week), notInArray(canonicalPlaylists.key, keep)));
  }

  return c.json({ week, published, pending, resolved: bundles.size, fetched });
});

async function loadAggregates(
  db: SinDb,
  weeks: string[],
): Promise<AggregateRow[]> {
  if (weeks.length === 0) return [];
  const rows = await db
    .select()
    .from(aggregates)
    .where(inArray(aggregates.week, weeks));
  return rows.map((r) => ({
    week: r.week,
    signal: r.signal as AggregateRow["signal"],
    mbid: r.mbid,
    nodeCount: r.nodeCount,
  }));
}

/** Resolve ?week= or fall back to the latest week present in aggregates. */
async function resolveWeek(
  db: SinDb,
  requested: string | undefined,
): Promise<string | null> {
  if (requested) {
    if (!isIsoWeekString(requested)) return null;
    return requested;
  }
  const [row] = await db
    .select({ latest: max(aggregates.week) })
    .from(aggregates);
  return row?.latest ?? null;
}

/** The up-to-3 distinct weeks immediately before `week` that have data. */
async function priorWeeksOf(db: SinDb, week: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ week: aggregates.week })
    .from(aggregates)
    .where(lt(aggregates.week, week))
    .orderBy(desc(aggregates.week))
    .limit(3);
  return rows.map((r) => r.week).reverse();
}

app.get("/v1/index/trending", async (c) => {
  // Reads are gated (§3A.7): legacy key or token + node signature.
  const gate = await authenticateDataRequest(c.req.raw, "", "index:read", dbResolver);
  if ("response" in gate) return gate.response;
  const found = requireDb();
  if ("response" in found) return found.response;
  const { db } = found;
  const week = await resolveWeek(db, c.req.query("week"));
  if (!week) return c.json({ week: null, items: [] });
  const priors = await priorWeeksOf(db, week);
  const rows = await loadAggregates(db, [week, ...priors]);
  return c.json({ week, items: computeTrending(rows, week, priors) });
});

app.get("/v1/index/most-wanted", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "index:read", dbResolver);
  if ("response" in gate) return gate.response;
  const found = requireDb();
  if ("response" in found) return found.response;
  const { db } = found;
  const week = await resolveWeek(db, c.req.query("week"));
  if (!week) return c.json({ week: null, items: [] });
  const rows = await loadAggregates(db, [week]);
  return c.json({ week, items: computeMostWanted(rows, week) });
});

app.get("/v1/index/breakouts", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "index:read", dbResolver);
  if ("response" in gate) return gate.response;
  const found = requireDb();
  if ("response" in found) return found.response;
  const { db } = found;
  const week = await resolveWeek(db, c.req.query("week"));
  if (!week) return c.json({ week: null, items: [] });
  const priors = await priorWeeksOf(db, week);
  const previousWeek = priors[priors.length - 1];
  if (!previousWeek) return c.json({ week, items: [] });
  const rows = await loadAggregates(db, [week, previousWeek]);
  return c.json({ week, items: computeBreakouts(rows, week, previousWeek) });
});

/** Shape of a published week as served by GET /v1/playlists. */
export interface PublishedPlaylists {
  week: string | null;
  playlists: CanonicalPlaylist[];
}

/** Canonical key order for serving a week's playlists: flagship keys in
 *  PLAYLIST_KEYS order first, then composer edition keys alphabetically. */
function sortPlaylists(playlists: CanonicalPlaylist[]): CanonicalPlaylist[] {
  const order = (key: string) => {
    const i = (PLAYLIST_KEYS as readonly string[]).indexOf(key);
    return i === -1 ? PLAYLIST_KEYS.length : i;
  };
  return [...playlists].sort(
    (a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key),
  );
}

/**
 * Upsert one week's canonical playlist definitions (one row per key).
 * Exported for tests, like aggregateOnce. Returns what was stored.
 */
export async function publishPlaylists(
  db: SinDb,
  input: PlaylistsPublishInput,
  now: Date = new Date(),
): Promise<PublishedPlaylists> {
  for (const playlist of input.playlists) {
    await db
      .insert(canonicalPlaylists)
      .values({
        week: input.week,
        key: playlist.key,
        name: playlist.name,
        tracks: playlist.tracks,
        publishedAt: now,
      })
      .onConflictDoUpdate({
        target: [canonicalPlaylists.week, canonicalPlaylists.key],
        set: {
          name: playlist.name,
          tracks: playlist.tracks,
          publishedAt: now,
        },
      });
  }
  return loadPlaylistsForWeek(db, input.week);
}

/** All playlists stored for one week, in canonical key order. */
export async function loadPlaylistsForWeek(
  db: SinDb,
  week: string,
): Promise<PublishedPlaylists> {
  // The table is tiny by design (at most 3 rows per week), so read +
  // filter in JS rather than pushing a WHERE through the query builder.
  const rows = await db.select().from(canonicalPlaylists);
  const playlists = rows
    .filter((r) => r.week === week)
    .map((r) => ({
      key: r.key as PlaylistKey,
      name: r.name,
      tracks: r.tracks,
    }));
  return { week, playlists: sortPlaylists(playlists) };
}

/**
 * The latest published week and its playlists. Before any publish:
 * `{ week: null, playlists: [] }` — an honest empty, never a fake week.
 */
export async function loadLatestPlaylists(
  db: SinDb,
): Promise<PublishedPlaylists> {
  const rows = await db.select().from(canonicalPlaylists);
  if (rows.length === 0) return { week: null, playlists: [] };
  let latest = rows[0]!.week;
  for (const r of rows) if (r.week > latest) latest = r.week;
  const playlists = rows
    .filter((r) => r.week === latest)
    .map((r) => ({
      key: r.key as PlaylistKey,
      name: r.name,
      tracks: r.tracks,
    }));
  return { week: latest, playlists: sortPlaylists(playlists) };
}

app.get("/v1/playlists", async (c) => {
  // Reads are gated (§3A.7): legacy key or token + node signature.
  const gate = await authenticateDataRequest(c.req.raw, "", "playlists:read", dbResolver);
  if ("response" in gate) return gate.response;
  const found = requireDb();
  if ("response" in found) return found.response;
  return c.json(await loadLatestPlaylists(found.db));
});

app.post("/v1/playlists", async (c) => {
  // Admin only: publishing the shared playlist definitions is reserved
  // for the official MetaSync. A node key — raw or token — gets 401
  // here, by design. The token door requires playlists:publish.
  const bodyText = await c.req.text();
  const gate = await authorizeAdminRequest(
    c.req.raw,
    bodyText,
    "playlists:publish",
    dbResolver,
  );
  if ("response" in gate) return gate.response;
  if (
    new TextEncoder().encode(bodyText).byteLength > MAX_PLAYLISTS_BODY_BYTES
  ) {
    return c.json(
      { error: "payload_too_large", maxBytes: MAX_PLAYLISTS_BODY_BYTES },
      413,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const validation = validatePlaylistsPublish(parsed);
  if (!validation.ok) {
    return c.json(
      { error: "invalid_playlists", details: validation.errors },
      400,
    );
  }

  const found = requireDb();
  if ("response" in found) return found.response;

  const stored = await publishPlaylists(found.db, validation.value);
  return c.json(stored, 201);
});

/* ------------------------------------------------------------------ */
/* Public playlist catalog (playlist sharing phase 3)                  */
/*                                                                     */
/* Publishers own their entries outright: the publisher identity is    */
/* the authenticated KEY alone (a portal key id, or the constant       */
/* "admin"), taken from the credential, never from the body, and       */
/* every write below is scoped to that key id only. The publisher      */
/* node id is a stored/display fingerprint, NOT part of the write      */
/* predicates: a portal key rebound to a new node can still update     */
/* or delete the entries it published under the old node id, and two   */
/* admin-token nodes share the one "admin" publisher. The shared env   */
/* key is refused on the write routes — every holder of it shares ONE  */
/* identity, so its entries could not be owner-bound (any holder       */
/* could overwrite or delete any other's). It may still search.        */
/* ------------------------------------------------------------------ */

type CatalogRow = typeof catalogPlaylists.$inferSelect;

/** The public shape of one catalog entry, as served by publish and
 *  search. The publisher's node id appears only as a 12-char
 *  fingerprint, the same display convention as node fingerprints
 *  elsewhere; the publisher key id never appears at all. */
export interface CatalogPublicEntry {
  id: string;
  entry_key: string;
  publisher_fingerprint: string;
  name: string;
  description: string;
  owner_name: string;
  server_name: string;
  mode: string;
  genres: string[];
  user_tags: string[];
  track_count: number;
  tracks: CatalogRow["tracks"];
  share_url: string;
  published_at: string;
  updated_at: string;
}

function catalogPublicEntry(row: CatalogRow): CatalogPublicEntry {
  return {
    id: row.id,
    entry_key: row.entryKey,
    publisher_fingerprint: row.publisherNodeId.slice(0, 12),
    name: row.name,
    description: row.description,
    owner_name: row.ownerName,
    server_name: row.serverName,
    mode: row.mode,
    genres: row.genres ?? [],
    user_tags: row.userTags ?? [],
    track_count: row.trackCount,
    tracks: row.tracks,
    share_url: row.shareUrl,
    published_at: row.publishedAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

interface CatalogPublisher {
  publisherKeyId: string;
  publisherNodeId: string;
}

/**
 * The publisher identity for a catalog write, or null when the
 * credential kind may not publish (the shared env key — see the
 * section comment). Identity is the KEY alone: publisherKeyId is
 * the only write predicate. publisherNodeId is stored for display
 * (its 12-char fingerprint) only — Portal: the key's currently
 * bound node id; Admin: the token's node claim, or "admin" itself
 * for the legacy direct key, which carries no node identity.
 */
function catalogPublisher(auth: KeyAuth): CatalogPublisher | null {
  if (auth.kind === "shared") return null;
  if (auth.kind === "portal") {
    return {
      publisherKeyId: auth.portal.id,
      publisherNodeId: auth.portal.boundNodeId ?? auth.nodeId ?? "",
    };
  }
  return { publisherKeyId: "admin", publisherNodeId: auth.nodeId ?? "admin" };
}

/**
 * Publish-cap state for one publisher: whether `entryKey` is already
 * one of the publisher's own entries (an update — always allowed),
 * and how many entries the publisher currently holds. The cap is per
 * publisher_key_id — the same identity that owns entries (a portal
 * key id, or "admin") — counted with a plain COUNT over that
 * publisher's rows, so a DELETE frees a slot naturally.
 */
export async function catalogPublishCapState(
  db: SinDb,
  publisherKeyId: string,
  entryKey: string,
): Promise<{ exists: boolean; published: number }> {
  const existing = await db
    .select({ id: catalogPlaylists.id })
    .from(catalogPlaylists)
    .where(
      and(
        eq(catalogPlaylists.publisherKeyId, publisherKeyId),
        eq(catalogPlaylists.entryKey, entryKey),
      ),
    )
    .limit(1);
  if (existing.length > 0) return { exists: true, published: 0 };
  const countRows = await db
    .select({ total: count() })
    .from(catalogPlaylists)
    .where(eq(catalogPlaylists.publisherKeyId, publisherKeyId));
  return {
    exists: false,
    published: Number(
      (countRows[0] as { total: number } | undefined)?.total ?? 0,
    ),
  };
}

/**
 * Insert or update one catalog entry for `publisher`, as a single
 * atomic upsert on (publisher_key_id, entry_key) — no
 * select-then-insert window in which a concurrent first publish
 * could hit the unique index and 500. A publisher can only ever
 * touch its own row: publisher identity is the key id alone (see
 * catalogPublisher). search_text and track_count are recomputed
 * here from the validated entry; the conflict update deliberately
 * omits id and published_at, so both survive an update. `created`
 * is read back from the returned row: on insert published_at and
 * updated_at are both `now`; on update published_at is the
 * original, older stamp. Exported for tests, like publishPlaylists.
 */
export async function publishCatalogEntry(
  db: SinDb,
  publisher: CatalogPublisher,
  input: CatalogPublishInput,
  now: Date = new Date(),
): Promise<{ entry: CatalogPublicEntry; created: boolean }> {
  const fields = {
    publisherNodeId: publisher.publisherNodeId,
    name: input.name,
    description: input.description,
    ownerName: input.owner_name,
    serverName: input.server_name,
    mode: input.mode,
    genres: input.genres,
    userTags: input.user_tags,
    trackCount: input.tracks.length,
    tracks: input.tracks,
    searchText: catalogSearchText({
      name: input.name,
      owner_name: input.owner_name,
      server_name: input.server_name,
      genres: input.genres,
      user_tags: input.user_tags,
      tracks: input.tracks,
    }),
    shareUrl: input.share_url,
    updatedAt: now,
  };
  const id = randomUUID();
  const returned = await db
    .insert(catalogPlaylists)
    .values({
      id,
      publisherKeyId: publisher.publisherKeyId,
      entryKey: input.entry_key,
      publishedAt: now,
      ...fields,
    })
    .onConflictDoUpdate({
      target: [catalogPlaylists.publisherKeyId, catalogPlaylists.entryKey],
      set: fields,
    })
    .returning();
  const row = returned[0] as CatalogRow;
  return {
    entry: catalogPublicEntry(row),
    // an update keeps the row's own id. two times can be the same millisecond
    created: row.id === id,
  };
}

export type CatalogPublishOutcome =
  | { removed: true; capped?: undefined }
  | { capped: true; published: number }
  | { capped: false; entry: CatalogPublicEntry; created: boolean };

/**
 * Publish one entry under the per-publisher cap, atomically: the
 * cap check (catalogPublishCapState) and the upsert
 * (publishCatalogEntry) run inside ONE transaction serialized per
 * publisher by pg_advisory_xact_lock(hashtext(publisherKeyId)) —
 * the same advisory-lock pattern the revocation sync uses, with a
 * per-publisher key so unrelated publishers never block each
 * other. Without it, the check and the write were two separate
 * unlocked operations: N concurrent first-publishes by a publisher
 * sitting at limit−1 could ALL pass the check and overshoot the
 * cap by N. The lock is transaction-scoped, so it releases on
 * commit/rollback with no separate unlock step.
 */
export async function publishCatalogEntryWithinCap(
  db: SinDb,
  publisher: CatalogPublisher,
  input: CatalogPublishInput,
  now: Date = new Date(),
): Promise<CatalogPublishOutcome> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${publisher.publisherKeyId}))`,
    );
    const txDb = tx as unknown as SinDb;
    // the operator took it down: it can't come back under the same key.
    // Asked under the lock, which the portal takes too when it removes one
    if (await takenDown(txDb, playlistTakedownKey(publisher.publisherKeyId, input.entry_key))) return { removed: true };
    const cap = await catalogPublishCapState(
      txDb,
      publisher.publisherKeyId,
      input.entry_key,
    );
    if (!cap.exists && cap.published >= CATALOG_PUBLISH_LIMIT) {
      return { capped: true, published: cap.published };
    }
    const { entry, created } = await publishCatalogEntry(
      txDb,
      publisher,
      input,
      now,
    );
    return { capped: false, entry, created };
  });
}

/** Delete the publisher's own entry; false when no such row exists
 *  (never published, or owned by someone else — the same answer). */
export async function unpublishCatalogEntry(
  db: SinDb,
  publisher: CatalogPublisher,
  entryKey: string,
): Promise<boolean> {
  const deleted = await db
    .delete(catalogPlaylists)
    .where(
      and(
        eq(catalogPlaylists.publisherKeyId, publisher.publisherKeyId),
        eq(catalogPlaylists.entryKey, entryKey),
      ),
    )
    .returning({ id: catalogPlaylists.id });
  return deleted.length > 0;
}

/**
 * Search the catalog: rows whose name, owner_name, or server-built
 * search_text (which covers every track's title/artist/album) contain
 * `q`, case-insensitively, freshest first. Stale rows (not refreshed
 * within CATALOG_STALE_DAYS) are excluded. The ILIKE pattern escapes
 * %, _ and backslash in `q`, so a query is always a literal substring,
 * never a pattern. Pagination happens in SQL (LIMIT/OFFSET on the
 * page query, a separate COUNT for `total`) — matching rows' full
 * track lists are never loaded just to slice a page in memory.
 * Ordering is updated_at DESC with id DESC as the tiebreak, so rows
 * sharing a timestamp still page deterministically. The optional
 * `genre` / `tag` filters are case-insensitive exact matches against
 * the entry's genres / user_tags respectively, and compose with `q`
 * (all filters apply). Exported for tests.
 */
export async function searchCatalog(
  db: SinDb,
  q: string,
  limit: number,
  offset: number,
  now: Date = new Date(),
  genre: string = "",
  tag: string = "",
): Promise<{ results: CatalogPublicEntry[]; total: number }> {
  const cutoff = new Date(now.getTime() - CATALOG_STALE_DAYS * 86_400_000);
  const pattern = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
  const conditions = [
    or(
      ilike(catalogPlaylists.name, pattern),
      ilike(catalogPlaylists.ownerName, pattern),
      ilike(catalogPlaylists.searchText, pattern),
    ),
    gt(catalogPlaylists.updatedAt, cutoff),
  ];
  // Genre filter: case-insensitive EXACT match against any of the
  // entry's genre tags (never a substring, and genres only — user
  // tags are matched by the separate `tag` filter below). Expressed
  // as an EXISTS over the jsonb array so it composes with the q
  // match, the stale cutoff, and the SQL count/pagination: `total`
  // reflects the filter too.
  const genreNeedle = genre.trim().slice(0, 40).toLowerCase();
  if (genreNeedle) {
    conditions.push(
      sql`exists (select 1 from jsonb_array_elements_text(${catalogPlaylists.genres}) as genre_elem(tag_text) where lower(tag_text) = ${genreNeedle})`,
    );
  }
  // Tag filter: the same exact-match shape over user_tags.
  const tagNeedle = tag.trim().slice(0, 40).toLowerCase();
  if (tagNeedle) {
    conditions.push(
      sql`exists (select 1 from jsonb_array_elements_text(${catalogPlaylists.userTags}) as usertag_elem(tag_text) where lower(tag_text) = ${tagNeedle})`,
    );
  }
  const where = and(...conditions);
  const countRows = await db
    .select({ total: count() })
    .from(catalogPlaylists)
    .where(where);
  const total = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
  const rows = await db
    .select()
    .from(catalogPlaylists)
    .where(where)
    .orderBy(desc(catalogPlaylists.updatedAt), desc(catalogPlaylists.id))
    .limit(limit)
    .offset(offset);
  return {
    results: (rows as CatalogRow[]).map(catalogPublicEntry),
    total,
  };
}

/** Parse a pagination query param: absent or non-numeric → fallback,
 *  otherwise clamped into [min, max]. */
function clampQueryInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

app.put("/v1/catalog/playlists/:entryKey", async (c) => {
  // Auth first — before body parsing or any DB data work. The token
  // door needs the raw body to verify the node signature over it, so
  // for Bearer callers the text is read (not parsed) first, exactly
  // as on POST /v1/report.
  const authorization = c.req.header("authorization");
  const tokenBodyText =
    authorization && /^Bearer\b/i.test(authorization)
      ? await c.req.text()
      : null;
  const gate = await authenticateDataRequest(
    c.req.raw,
    tokenBodyText ?? "",
    "catalog:publish",
    dbResolver,
  );
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = catalogPublisher(auth);
  if (!publisher) {
    return c.json({ error: "shared_key_cannot_publish" }, 403);
  }
  if (!rateLimiter.allowCatalogPublish(auth.bucket, new Date())) {
    return c.json({ error: "rate_limited" }, 429);
  }
  const bodyText = tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_CATALOG_BODY_BYTES) {
    return c.json(
      { error: "payload_too_large", maxBytes: MAX_CATALOG_BODY_BYTES },
      413,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const validation = validateCatalogPublish(parsed);
  if (!validation.ok) {
    return c.json(
      { error: "invalid_catalog_entry", details: validation.errors },
      400,
    );
  }
  // The entry key lives in BOTH the path and the body, and they must
  // agree — a mismatch is a client bug, never a second entry.
  if (validation.value.entry_key !== c.req.param("entryKey")) {
    return c.json({ error: "entry_key_mismatch" }, 400);
  }
  const found = requireDb();
  if ("response" in found) return found.response;
  // Per-publisher publish cap: a NEW entry is refused once the
  // publisher already holds CATALOG_PUBLISH_LIMIT entries; updating
  // an entry they already own is always allowed. The check and the
  // write happen inside one per-publisher-locked transaction
  // (publishCatalogEntryWithinCap), so concurrent first-publishes
  // cannot race past the cap. The error code is part of the
  // cross-repo contract — SoulSync turns it into user words on
  // its side.
  const outcome = await publishCatalogEntryWithinCap(
    found.db,
    publisher,
    validation.value,
  );
  if ("removed" in outcome) return c.json({ error: "playlist_removed" }, 403);
  if (outcome.capped) {
    return c.json(
      {
        error: "publish_cap_reached",
        limit: CATALOG_PUBLISH_LIMIT,
        published: outcome.published,
      },
      403,
    );
  }
  return c.json(outcome.entry, outcome.created ? 201 : 200);
});

app.delete("/v1/catalog/playlists/:entryKey", async (c) => {
  const authorization = c.req.header("authorization");
  const tokenBodyText =
    authorization && /^Bearer\b/i.test(authorization)
      ? await c.req.text()
      : null;
  const gate = await authenticateDataRequest(
    c.req.raw,
    tokenBodyText ?? "",
    "catalog:publish",
    dbResolver,
  );
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = catalogPublisher(auth);
  if (!publisher) {
    return c.json({ error: "shared_key_cannot_publish" }, 403);
  }
  if (!rateLimiter.allowCatalogPublish(auth.bucket, new Date())) {
    return c.json({ error: "rate_limited" }, 429);
  }
  const found = requireDb();
  if ("response" in found) return found.response;
  const removed = await unpublishCatalogEntry(
    found.db,
    publisher,
    c.req.param("entryKey")!,
  );
  if (!removed) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});

app.get("/v1/catalog/search", async (c) => {
  // Any authenticated kind may search, the shared env key included:
  // reading the public catalog needs no owner identity.
  const gate = await authenticateDataRequest(
    c.req.raw,
    "",
    "catalog:read",
    dbResolver,
  );
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowCatalogSearch(auth.bucket, new Date())) {
    return c.json({ error: "rate_limited" }, 429);
  }
  const found = requireDb();
  if ("response" in found) return found.response;
  const limit = clampQueryInt(c.req.query("limit"), 20, 1, 50);
  const offset = clampQueryInt(c.req.query("offset"), 0, 0, 1000);
  const { results, total } = await searchCatalog(
    found.db,
    c.req.query("q") ?? "",
    limit,
    offset,
    new Date(),
    c.req.query("genre") ?? "",
    c.req.query("tag") ?? "",
  );
  return c.json({ results, total, limit, offset });
});


/* ------------------------------------------------------------------ */
/* Social profiles (MetaSync Social v2)                                */
/* ------------------------------------------------------------------ */

type SocialProfileDbRow = typeof socialProfiles.$inferSelect;
type SocialFriendshipDbRow = typeof socialFriendships.$inferSelect;

async function takenDown(db: SinDb, key: string): Promise<boolean> {
  const rows = await db.select().from(socialTakedowns).where(eq(socialTakedowns.key, key)).limit(1);
  return rows.length > 0;
}

function socialPublisher(auth: KeyAuth): CatalogPublisher | null {
  return catalogPublisher(auth);
}

async function findProfileByPublisherKey(db: SinDb, publisherKeyId: string, profileKey: string): Promise<SocialProfileDbRow | null> {
  const rows = await db.select().from(socialProfiles).where(and(eq(socialProfiles.publisherKeyId, publisherKeyId), eq(socialProfiles.profileKey, profileKey))).limit(1);
  return (rows[0] as SocialProfileDbRow) ?? null;
}
async function findProfileById(db: SinDb, id: string): Promise<SocialProfileDbRow | null> {
  const rows = await db.select().from(socialProfiles).where(eq(socialProfiles.id, id)).limit(1);
  return (rows[0] as SocialProfileDbRow) ?? null;
}
async function findProfileByHandle(db: SinDb, handle: string): Promise<SocialProfileDbRow | null> {
  const rows = await db.select().from(socialProfiles).where(eq(socialProfiles.handle, handle)).limit(1);
  return (rows[0] as SocialProfileDbRow) ?? null;
}
async function findProfileByCode(db: SinDb, code: string): Promise<SocialProfileDbRow | null> {
  const rows = await db.select().from(socialProfiles).where(eq(socialProfiles.friendCode, code)).limit(1);
  return (rows[0] as SocialProfileDbRow) ?? null;
}
async function loadPresenceRow(db: SinDb, profileId: string) {
  const rows = await db.select().from(socialPresence).where(eq(socialPresence.profileId, profileId)).limit(1);
  return rows[0] ?? null;
}
async function resolvePlaylistsFor(db: SinDb, row: SocialProfileDbRow): Promise<CatalogPublicEntry[]> {
  if (!row.showPlaylists || !row.playlistEntryKeys || row.playlistEntryKeys.length === 0) return [];
  const catRows = await db.select().from(catalogPlaylists).where(eq(catalogPlaylists.publisherKeyId, row.publisherKeyId));
  const wanted = new Set(row.playlistEntryKeys as string[]);
  return (catRows as CatalogRow[]).filter((r) => wanted.has(r.entryKey)).map(catalogPublicEntry);
}
async function projected(db: SinDb, row: SocialProfileDbRow, viewer: SocialViewerContext) {
  const presence = await loadPresenceRow(db, row.id);
  const playlists = await resolvePlaylistsFor(db, row);
  return projectSocialProfile(row as unknown as SocialProfileRowLike, { ...viewer, presence: (presence as unknown as SocialPresenceRowLike) ?? null, playlists, now: new Date() });
}
async function ownerView(db: SinDb, row: SocialProfileDbRow) {
  return projected(db, row, { isOwner: true });
}
async function areFriends(db: SinDb, aId: string, bId: string): Promise<boolean> {
  if (aId === bId) return false;
  const [low, high] = aId < bId ? [aId, bId] : [bId, aId];
  const rows = await db.select().from(socialFriendships).where(and(eq(socialFriendships.lowProfileId, low!), eq(socialFriendships.highProfileId, high!))).limit(1);
  return rows[0]?.status === "accepted";
}
async function findFriendshipByPair(db: SinDb, aId: string, bId: string): Promise<SocialFriendshipDbRow | null> {
  const [low, high] = aId < bId ? [aId, bId] : [bId, aId];
  const rows = await db.select().from(socialFriendships).where(and(eq(socialFriendships.lowProfileId, low!), eq(socialFriendships.highProfileId, high!))).limit(1);
  return (rows[0] as SocialFriendshipDbRow) ?? null;
}
function generateFriendCode(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789";
  const pick = () => chars[randomInt(chars.length)]!;
  const part = () => Array.from({ length: 4 }, pick).join("");
  return `SS-${part()}-${part()}`;
}
async function uniqueFriendCode(db: SinDb): Promise<string> {
  // Codes carry ~2^40 of entropy, so collisions should never happen; if
  // they somehow keep happening, fail loudly rather than mint a malformed
  // off-format code.
  for (let i = 0; i < 100; i++) {
    const code = generateFriendCode();
    if (!(await findProfileByCode(db, code))) return code;
  }
  throw new Error("friend_code_unavailable");
}
async function writeHandleHold(db: SinDb, handle: string, ownerPublicKey: string, now: Date): Promise<void> {
  const expires = new Date(now.getTime() + HANDLE_HOLD_DAYS * 86_400_000);
  await db.insert(socialHandleHolds).values({ handle, ownerPublicKey, releasedAt: now, expiresAt: expires })
    .onConflictDoUpdate({ target: socialHandleHolds.handle, set: { ownerPublicKey, releasedAt: now, expiresAt: expires } });
}
/** Returns an error response object when the handle cannot be claimed, else null. Consumes an expired or same-owner hold. */
async function checkHandleAvailable(db: SinDb, handle: string, ownerPublicKey: string, selfId: string | null, now: Date): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const existing = await findProfileByHandle(db, handle);
  if (existing && existing.id !== selfId) return { status: 409, body: { error: "handle_taken" } };
  const holds = await db.select().from(socialHandleHolds).where(eq(socialHandleHolds.handle, handle)).limit(1);
  const hold = holds[0];
  if (hold) {
    if (hold.expiresAt.getTime() > now.getTime() && hold.ownerPublicKey !== ownerPublicKey) {
      return { status: 409, body: { error: "handle_held" } };
    }
    await db.delete(socialHandleHolds).where(eq(socialHandleHolds.handle, handle));
  }
  return null;
}
/** Map a Postgres unique violation (real PG, or the fake DB modelling it)
 *  to the clean 409 the social routes promise — never a bare 500. */
function uniqueViolationBody(e: unknown): Record<string, unknown> | null {
  const err = e as { code?: string; constraint?: string } | null;
  if (!err || err.code !== "23505") return null;
  if (err.constraint?.includes("owner_pubkey")) return { error: "owner_key_in_use" };
  if (err.constraint?.includes("handle")) return { error: "handle_taken" };
  return { error: "conflict" };
}

function verifyOwnerSignature(ownerPublicKey: string, message: string, signatureB64: string): boolean {
  const raw = decodeBase64Url(ownerPublicKey, 32);
  const sig = decodeBase64Url(signatureB64, 64);
  if (!raw || !sig) return false;
  const key = ed25519PublicKeyObject(raw);
  if (!key) return false;
  try { return nodeVerify(null, Buffer.from(message, "utf8"), key, sig); } catch { return false; }
}

async function socialAuth(c: any, scope: string): Promise<{ auth: KeyAuth; tokenBodyText: string | null } | { response: Response }> {
  const authorization = c.req.header("authorization");
  const tokenBodyText = authorization && /^Bearer\b/i.test(authorization) ? await c.req.text() : null;
  const gate = await authenticateDataRequest(c.req.raw, tokenBodyText ?? "", scope, dbResolver);
  if ("response" in gate) return { response: gate.response };
  return { auth: gate.auth, tokenBodyText };
}

app.put("/v1/social/profiles/:profileKey", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_SOCIAL_PROFILE_BODY_BYTES) return c.json({ error: "payload_too_large", maxBytes: MAX_SOCIAL_PROFILE_BODY_BYTES }, 413);
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialProfilePublish(parsed);
  if (!validation.ok) return c.json({ error: "invalid_social_profile", details: validation.errors }, 400);
  const profileKey = c.req.param("profileKey")!;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(profileKey)) return c.json({ error: "invalid_profile_key" }, 400);
  const found = requireDb();
  if ("response" in found) return found.response;
  const input = validation.value;
  const now = new Date();
  type Outcome = { kind: "created"; row: SocialProfileDbRow } | { kind: "updated"; row: SocialProfileDbRow } | { kind: "error"; status: number; body: Record<string, unknown> };
  let outcome: Outcome;
  try {
    outcome = await found.db.transaction(async (tx) => {
    const txDb = tx as unknown as SinDb;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${publisher.publisherKeyId}))`);
    // the operator took this profile down. SoulSync publishes by itself
    // every day, so it is told here each time
    if (await takenDown(txDb, profileTakedownKey(input.owner_public_key))) return { kind: "error", status: 403, body: { error: "profile_removed" } };
    const existing = await findProfileByPublisherKey(txDb, publisher.publisherKeyId, profileKey);
    if (existing) {
      if (existing.ownerPublicKey !== input.owner_public_key) return { kind: "error", status: 409, body: { error: "owner_key_mismatch" } };
      if (existing.handle !== input.handle) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"handle:" + input.handle}))`);
        const holdErr = await checkHandleAvailable(txDb, input.handle, input.owner_public_key, existing.id, now);
        if (holdErr) return { kind: "error", status: holdErr.status, body: holdErr.body };
        await writeHandleHold(txDb, existing.handle, existing.ownerPublicKey, now);
      }
      const wasShowing = existing.showNowPlaying;
      await txDb.update(socialProfiles).set({
        publisherNodeId: publisher.publisherNodeId, handle: input.handle, displayName: input.display_name, bio: input.bio,
        avatarDataUrl: input.avatar_data_url, avatarColor: input.avatar_color, visibility: input.visibility,
        // A look key absent from the publish (an older SoulSync) keeps the
        // stored look; a present key — a name, or null to clear — replaces it.
        ...(input.template_id !== undefined ? { templateId: input.template_id } : {}),
        ...(input.accent !== undefined ? { accent: input.accent } : {}),
        // The encryption key follows the same absent/null rule: absent
        // keeps the stored key, null turns messaging off, a key
        // publishes (or rotates) it.
        ...(input.enc_public_key !== undefined ? { encPublicKey: input.enc_public_key } : {}),
        // The SIN City avatar fields follow the same absent/null rule:
        // absent keeps the stored face, recipe and zone; null clears
        // them back to the defaults (photo, no recipe, the plaza).
        ...(input.avatar_kind !== undefined ? { avatarKind: input.avatar_kind } : {}),
        ...(input.avatar_recipe !== undefined ? { avatarRecipe: input.avatar_recipe } : {}),
        ...(input.avatar_zone !== undefined ? { avatarZone: input.avatar_zone } : {}),
        showNowPlaying: input.show_now_playing, showTopPlays: input.show_top_plays, showPlaylists: input.show_playlists,
        statsSnapshot: input.stats_snapshot, playlistEntryKeys: input.playlist_entry_keys,
        searchText: socialSearchText(input.handle, input.display_name), updatedAt: now,
      }).where(eq(socialProfiles.id, existing.id)).returning();
      if (wasShowing && !input.show_now_playing) {
        await txDb.delete(socialPresence).where(eq(socialPresence.profileId, existing.id));
      }
      const row = await findProfileByPublisherKey(txDb, publisher.publisherKeyId, profileKey);
      return { kind: "updated", row: row! };
    }
    // First create: owner proof required.
    if (!input.owner_proof) return { kind: "error", status: 400, body: { error: "owner_proof_required" } };
    if (!isTimestampWithinWindow(input.owner_proof.timestamp, now, 300)) return { kind: "error", status: 403, body: { error: "invalid_owner_proof" } };
    const msg = `create:${profileKey}:${input.handle}:${input.owner_proof.timestamp}`;
    if (!verifyOwnerSignature(input.owner_public_key, msg, input.owner_proof.signature)) return { kind: "error", status: 403, body: { error: "invalid_owner_proof" } };
    // One owner key owns exactly one profile, ever, through this door —
    // re-entry after rotation goes through /reclaim.
    const sameKey = await txDb.select().from(socialProfiles).where(eq(socialProfiles.ownerPublicKey, input.owner_public_key)).limit(1);
    if (sameKey.length > 0) return { kind: "error", status: 409, body: { error: "owner_key_in_use" } };
    // Create proofs are single-use: a captured create body must not be
    // replayable under another publisher inside the timestamp window.
    const proofNonce = `create:${createHash("sha256").update(input.owner_proof.signature).digest("hex")}`;
    const usedProof = await txDb.select().from(socialRequestNonces).where(eq(socialRequestNonces.nonce, proofNonce)).limit(1);
    if (usedProof.length > 0) return { kind: "error", status: 409, body: { error: "create_proof_used" } };
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"handle:" + input.handle}))`);
    const countRows = await txDb.select({ total: count() }).from(socialProfiles).where(eq(socialProfiles.publisherKeyId, publisher.publisherKeyId));
    const published = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
    if (published >= SOCIAL_PROFILE_LIMIT) return { kind: "error", status: 403, body: { error: "profile_cap_reached", limit: SOCIAL_PROFILE_LIMIT, published } };
    const holdErr = await checkHandleAvailable(txDb, input.handle, input.owner_public_key, null, now);
    if (holdErr) return { kind: "error", status: holdErr.status, body: holdErr.body };
    const friendCode = await uniqueFriendCode(txDb);
    const row: SocialProfileDbRow = {
      id: randomUUID(), publisherKeyId: publisher.publisherKeyId, publisherNodeId: publisher.publisherNodeId,
      profileKey, handle: input.handle, displayName: input.display_name, bio: input.bio,
      avatarDataUrl: input.avatar_data_url, avatarColor: input.avatar_color, templateId: input.template_id ?? null, accent: input.accent ?? null, visibility: input.visibility,
      friendCode, showNowPlaying: input.show_now_playing, showTopPlays: input.show_top_plays, showPlaylists: input.show_playlists,
      ownerPublicKey: input.owner_public_key, encPublicKey: input.enc_public_key ?? null,
      avatarKind: input.avatar_kind ?? null, avatarRecipe: input.avatar_recipe ?? null, avatarZone: input.avatar_zone ?? null,
      statsSnapshot: input.stats_snapshot, playlistEntryKeys: input.playlist_entry_keys,
      searchText: socialSearchText(input.handle, input.display_name), createdAt: now, updatedAt: now,
    } as SocialProfileDbRow;
    await txDb.insert(socialProfiles).values(row);
    await txDb.insert(socialRequestNonces).values({ nonce: proofNonce, publisherKeyId: publisher.publisherKeyId, seenAt: now });
    return { kind: "created", row };
    });
  } catch (e) {
    const uv = uniqueViolationBody(e);
    if (uv) return c.json(uv, 409);
    throw e;
  }
  if (outcome.kind === "error") return c.json(outcome.body, outcome.status as 400);
  const view = await ownerView(found.db, outcome.row);
  return c.json(view, outcome.kind === "created" ? 201 : 200);
});

app.post("/v1/social/profiles/reclaim", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialReclaim(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!isPlainObjectForSocial(parsed)) return c.json({ error: "invalid_reclaim" }, 400);
  const body = parsed as Record<string, unknown>;
  const profileId = body.profile_id as string;
  const ownerPublicKey = body.owner_public_key as string;
  const newProfileKey = body.new_profile_key as string;
  const timestamp = body.timestamp as number;
  const nonce = body.nonce as string;
  const signature = body.signature as string;
  if (typeof profileId !== "string" || typeof ownerPublicKey !== "string" || !decodeBase64Url(ownerPublicKey, 32)
    || typeof newProfileKey !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(newProfileKey)
    || typeof timestamp !== "number" || !Number.isSafeInteger(timestamp)
    || typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128
    || typeof signature !== "string" || !decodeBase64Url(signature, 64)) {
    return c.json({ error: "invalid_reclaim" }, 400);
  }
  const found = requireDb();
  if ("response" in found) return found.response;
  const db = found.db;
  const now = new Date();
  const profile = await findProfileById(db, profileId);
  if (!profile || profile.ownerPublicKey !== ownerPublicKey) return c.json({ error: "not_found" }, 404);
  if (!isTimestampWithinWindow(timestamp, now, 300)) return c.json({ error: "timestamp_out_of_window" }, 400);
  // Verify the signature BEFORE consuming the nonce: the profile id and
  // owner key are public values, so a nonce burned on an unsigned request
  // would let anyone grief the real owner's reclaim.
  const msg = `reclaim:${profileId}:${newProfileKey}:${timestamp}:${nonce}`;
  if (!verifyOwnerSignature(ownerPublicKey, msg, signature)) return c.json({ error: "invalid_signature" }, 403);
  // Prune + consume nonce (single-use for genuinely signed requests).
  await db.delete(socialRequestNonces).where(lt(socialRequestNonces.seenAt, new Date(now.getTime() - 10 * 60 * 1000)));
  const inserted = await db.insert(socialRequestNonces).values({ nonce, publisherKeyId: publisher.publisherKeyId, seenAt: now }).onConflictDoNothing().returning();
  if (inserted.length === 0) return c.json({ error: "replay_detected" }, 409);
  type Outcome = { kind: "ok"; row: SocialProfileDbRow } | { kind: "error"; status: number; body: Record<string, unknown> };
  const outcome: Outcome = await db.transaction(async (tx) => {
    const txDb = tx as unknown as SinDb;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${publisher.publisherKeyId}))`);
    const clash = await findProfileByPublisherKey(txDb, publisher.publisherKeyId, newProfileKey);
    if (clash && clash.id !== profile.id) return { kind: "error", status: 409, body: { error: "profile_key_conflict" } };
    if (profile.publisherKeyId !== publisher.publisherKeyId) {
      const countRows = await txDb.select({ total: count() }).from(socialProfiles).where(eq(socialProfiles.publisherKeyId, publisher.publisherKeyId));
      const published = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
      if (published >= SOCIAL_PROFILE_LIMIT) return { kind: "error", status: 409, body: { error: "profile_cap_reached", limit: SOCIAL_PROFILE_LIMIT, published } };
    }
    const fresh = await findProfileById(txDb, profile.id);
    if (!fresh || fresh.ownerPublicKey !== ownerPublicKey) return { kind: "error", status: 404, body: { error: "not_found" } };
    await txDb.update(socialProfiles).set({ publisherKeyId: publisher.publisherKeyId, publisherNodeId: publisher.publisherNodeId, profileKey: newProfileKey, updatedAt: now }).where(eq(socialProfiles.id, profile.id)).returning();
    const row = await findProfileById(txDb, profile.id);
    if (!row) return { kind: "error", status: 404, body: { error: "not_found" } };
    return { kind: "ok", row };
  });
  if (outcome.kind === "error") return c.json(outcome.body, outcome.status as 400);
  return c.json(await ownerView(db, outcome.row), 200);
});

app.post("/v1/social/profiles/:profileKey/rotate-code", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const profile = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, c.req.param("profileKey")!);
  if (!profile) return c.json({ error: "not_found" }, 404);
  for (let attempt = 0; ; attempt++) {
    const code = await uniqueFriendCode(found.db);
    try {
      await found.db.update(socialProfiles).set({ friendCode: code, updatedAt: new Date() }).where(eq(socialProfiles.id, profile.id)).returning();
      break;
    } catch (e) {
      if (!uniqueViolationBody(e) || attempt >= 4) throw e;
    }
  }
  const row = await findProfileById(found.db, profile.id);
  return c.json(await ownerView(found.db, row!), 200);
});

app.delete("/v1/social/profiles/:profileKey", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const profile = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, c.req.param("profileKey")!);
  if (!profile) return c.json({ error: "not_found" }, 404);
  const now = new Date();
  // Delete + handle hold land in ONE transaction under the publisher lock:
  // a concurrent claim must never slip into the gap between them.
  await found.db.transaction(async (tx) => {
    const txDb = tx as unknown as SinDb;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${publisher.publisherKeyId}))`);
    await txDb.delete(socialProfiles).where(and(eq(socialProfiles.publisherKeyId, publisher.publisherKeyId), eq(socialProfiles.profileKey, profile.profileKey)));
    await writeHandleHold(txDb, profile.handle, profile.ownerPublicKey, now);
  });
  return c.json({ ok: true });
});

app.put("/v1/social/profiles/:profileKey/presence", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialPresence(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_SOCIAL_PRESENCE_BODY_BYTES) return c.json({ error: "payload_too_large", maxBytes: MAX_SOCIAL_PRESENCE_BODY_BYTES }, 413);
  const found = requireDb();
  if ("response" in found) return found.response;
  const profile = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, c.req.param("profileKey")!);
  if (!profile) return c.json({ error: "not_found" }, 404);
  if (!profile.showNowPlaying) {
    await found.db.delete(socialPresence).where(eq(socialPresence.profileId, profile.id));
    return c.json({ error: "presence_disabled" }, 409);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialPresence(parsed);
  if (!validation.ok) return c.json({ error: "invalid_presence", details: validation.errors }, 400);
  const v = validation.value;
  const now = new Date();
  await found.db.insert(socialPresence).values({
    profileId: profile.id, trackTitle: v.track_title, artistName: v.artist_name, albumName: v.album_name,
    recordingMbid: v.recording_mbid, releaseGroupMbid: v.release_group_mbid, durationMs: v.duration_ms, positionMs: v.position_ms, paused: v.paused, updatedAt: now,
  }).onConflictDoUpdate({ target: socialPresence.profileId, set: {
    trackTitle: v.track_title, artistName: v.artist_name, albumName: v.album_name, recordingMbid: v.recording_mbid, releaseGroupMbid: v.release_group_mbid, durationMs: v.duration_ms, positionMs: v.position_ms, paused: v.paused, updatedAt: now,
  } });
  return c.json({ ok: true });
});

app.delete("/v1/social/profiles/:profileKey/presence", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialPresence(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const profile = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, c.req.param("profileKey")!);
  if (!profile) return c.json({ error: "not_found" }, 404);
  await found.db.delete(socialPresence).where(eq(socialPresence.profileId, profile.id));
  return c.json({ ok: true });
});

app.get("/v1/social/search", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialRead(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const limit = clampQueryInt(c.req.query("limit"), 20, 1, 50);
  const offset = clampQueryInt(c.req.query("offset"), 0, 0, 1000);
  const q = c.req.query("q") ?? "";
  const cutoff = new Date(Date.now() - SOCIAL_STALE_DAYS * 86_400_000);
  const pattern = `%${q.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
  const where = and(eq(socialProfiles.visibility, "public"), gt(socialProfiles.updatedAt, cutoff), or(ilike(socialProfiles.searchText, pattern), ilike(socialProfiles.handle, pattern), ilike(socialProfiles.displayName, pattern)));
  const countRows = await found.db.select({ total: count() }).from(socialProfiles).where(where);
  const total = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
  const rows = await found.db.select().from(socialProfiles).where(where).orderBy(desc(socialProfiles.updatedAt)).limit(limit).offset(offset);
  const results: unknown[] = [];
  for (const row of rows as SocialProfileDbRow[]) {
    const view = await projected(found.db, row, { isOwner: false, isFriend: false });
    if (view) results.push(view);
  }
  return c.json({ results, total });
});

app.get("/v1/social/profiles/by-handle/:handle", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialRead(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const handle = (c.req.param("handle") ?? "").toLowerCase();
  const target = await findProfileByHandle(found.db, handle);
  if (!target) return c.json({ error: "not_found" }, 404);
  let viewerProfile: SocialProfileDbRow | null = null;
  const asKey = c.req.query("as_profile_key");
  const publisher = socialPublisher(auth);
  if (asKey && publisher) viewerProfile = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, asKey);
  const isOwner = !!viewerProfile && viewerProfile.id === target.id;
  // somebody this profile blocked finds nobody here
  if (viewerProfile && !isOwner) {
    const tie = await findFriendshipByPair(found.db, viewerProfile.id, target.id);
    if (tie?.status === "blocked" && tie.blockedById === target.id) return c.json({ error: "not_found" }, 404);
  }
  const isFriend = viewerProfile && !isOwner ? await areFriends(found.db, viewerProfile.id, target.id) : false;
  const view = await projected(found.db, target, { isOwner, isFriend: !!isFriend });
  if (!view) return c.json({ error: "not_found" }, 404);
  return c.json(view);
});

app.get("/v1/social/profiles/by-code/:code", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialCodeLookup(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  if (!rateLimiter.allowSocialCodeLookupGlobal("global", new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const code = (c.req.param("code") ?? "").trim().toUpperCase();
  const target = await findProfileByCode(found.db, code);
  if (!target) return c.json({ error: "not_found" }, 404);
  const publisher = socialPublisher(auth);
  const isOwner = !!publisher && target.publisherKeyId === publisher.publisherKeyId;
  const view = await projected(found.db, target, { isOwner, previewOnly: !isOwner });
  if (!view) return c.json({ error: "not_found" }, 404);
  return c.json(view);
});

app.get("/v1/social/friends", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialRead(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const publisher = socialPublisher(auth);
  const profileKey = c.req.query("profile_key") ?? "";
  const mine = publisher ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, profileKey) : null;
  if (!mine) return c.json({ error: "not_found" }, 404);
  const rows = await found.db.select().from(socialFriendships).where(or(eq(socialFriendships.lowProfileId, mine.id), eq(socialFriendships.highProfileId, mine.id)));
  const friends: unknown[] = []; const incoming: unknown[] = []; const outgoing: unknown[] = []; const blocked: unknown[] = [];
  for (const f of rows as SocialFriendshipDbRow[]) {
    const otherId = f.lowProfileId === mine.id ? f.highProfileId : f.lowProfileId;
    const other = await findProfileById(found.db, otherId);
    if (!other) continue;
    if (f.status === "accepted") {
      const view = await projected(found.db, other, { isFriend: true });
      if (view) friends.push(view);
    } else if (f.status === "pending") {
      let view = await projected(found.db, other, { isFriend: false });
      if (!view) view = await projected(found.db, other, { previewOnly: true });
      const entry = { friendship_id: f.id, profile: view, created_at: f.createdAt.toISOString() };
      if (f.requesterId === mine.id) outgoing.push(entry); else incoming.push(entry);
    } else if (f.status === "blocked" && f.blockedById === mine.id) {
      // The blocker must be able to find the row again to unblock it.
      const view = await projected(found.db, other, { previewOnly: true });
      blocked.push({ friendship_id: f.id, profile: view, created_at: f.createdAt.toISOString() });
    }
  }
  return c.json({ friends, incoming, outgoing, blocked });
});

app.post("/v1/social/friends/request", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowFriendRequest(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!isPlainObjectForSocial(parsed)) return c.json({ error: "invalid_friend_request" }, 400);
  const body = parsed as Record<string, unknown>;
  const found = requireDb();
  if ("response" in found) return found.response;
  const mine = typeof body.profile_key === "string" ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, body.profile_key) : null;
  if (!mine) return c.json({ error: "not_found" }, 404);
  let target: SocialProfileDbRow | null = null;
  let viaHandle = false;
  if (typeof body.target_handle === "string" && body.target_handle) { target = await findProfileByHandle(found.db, body.target_handle.trim().toLowerCase()); viaHandle = true; }
  else if (typeof body.target_code === "string" && body.target_code) target = await findProfileByCode(found.db, body.target_code.trim().toUpperCase());
  if (!target) return c.json({ error: "not_found" }, 404);
  if (target.id === mine.id) return c.json({ error: "cannot_friend_self" }, 400);
  const existing = await findFriendshipByPair(found.db, mine.id, target.id);
  // A handle is a discovery surface for public profiles only: for
  // code_only / friends_only targets a by-handle request must look exactly
  // like a request to a handle that does not exist (no existence oracle).
  // By-code is the intended door for those profiles and works for all.
  if (!existing && viaHandle && target.visibility !== "public") return c.json({ error: "not_found" }, 404);
  if (existing) {
    if (existing.status === "blocked") return c.json({ error: "blocked" }, 403);
    if (existing.status === "accepted") return c.json({ ok: true, status: "accepted", friendship_id: existing.id });
    if (existing.status === "pending") {
      if (existing.requesterId === mine.id) return c.json({ ok: true, status: "pending", friendship_id: existing.id });
      // Reciprocal: auto-accept, unless EITHER side is at the friend cap —
      // then the request simply stays pending.
      const myFriends = await countAccepted(found.db, mine.id);
      const theirFriends = await countAccepted(found.db, target.id);
      if (myFriends >= MAX_FRIENDS || theirFriends >= MAX_FRIENDS) return c.json({ ok: true, status: "pending", friendship_id: existing.id });
      await found.db.update(socialFriendships).set({ status: "accepted", updatedAt: new Date() }).where(eq(socialFriendships.id, existing.id)).returning();
      return c.json({ ok: true, status: "accepted", friendship_id: existing.id, auto_accepted: true });
    }
  }
  const myFriends = await countAccepted(found.db, mine.id);
  if (myFriends >= MAX_FRIENDS) return c.json({ error: "friend_cap_reached", limit: MAX_FRIENDS }, 409);
  const theirFriends = await countAccepted(found.db, target.id);
  if (theirFriends >= MAX_FRIENDS) return c.json({ error: "friend_cap_reached", limit: MAX_FRIENDS }, 409);
  const pendingOut = await countPendingOutgoing(found.db, mine.id);
  if (pendingOut >= MAX_PENDING_OUTGOING) return c.json({ error: "pending_cap_reached", limit: MAX_PENDING_OUTGOING }, 409);
  const [low, high] = mine.id < target.id ? [mine.id, target.id] : [target.id, mine.id];
  const now = new Date();
  const row = { id: randomUUID(), lowProfileId: low!, highProfileId: high!, requesterId: mine.id, status: "pending", blockedById: null, createdAt: now, updatedAt: now };
  try {
    await found.db.insert(socialFriendships).values(row);
  } catch (e) {
    // Lost a race with a concurrent request for the same pair: the row
    // exists now — answer from its state instead of 500ing.
    if (!uniqueViolationBody(e)) throw e;
    const raced = await findFriendshipByPair(found.db, mine.id, target.id);
    if (!raced) throw e;
    if (raced.status === "blocked") return c.json({ error: "blocked" }, 403);
    return c.json({ ok: true, status: raced.status, friendship_id: raced.id });
  }
  return c.json({ ok: true, status: "pending", friendship_id: row.id }, 201);
});

async function countAccepted(db: SinDb, profileId: string): Promise<number> {
  const rows = await db.select().from(socialFriendships).where(or(eq(socialFriendships.lowProfileId, profileId), eq(socialFriendships.highProfileId, profileId)));
  return rows.filter((r) => r.status === "accepted").length;
}
async function countPendingOutgoing(db: SinDb, profileId: string): Promise<number> {
  const rows = await db.select().from(socialFriendships).where(or(eq(socialFriendships.lowProfileId, profileId), eq(socialFriendships.highProfileId, profileId)));
  return rows.filter((r) => r.status === "pending" && r.requesterId === profileId).length;
}

app.post("/v1/social/friends/respond", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!isPlainObjectForSocial(parsed)) return c.json({ error: "invalid_friend_response" }, 400);
  const body = parsed as Record<string, unknown>;
  const found = requireDb();
  if ("response" in found) return found.response;
  const mine = typeof body.profile_key === "string" ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, body.profile_key) : null;
  if (!mine) return c.json({ error: "not_found" }, 404);
  const rows = await found.db.select().from(socialFriendships).where(eq(socialFriendships.id, String(body.friendship_id ?? ""))).limit(1);
  const f = rows[0] as SocialFriendshipDbRow | undefined;
  if (!f || (f.lowProfileId !== mine.id && f.highProfileId !== mine.id)) return c.json({ error: "not_found" }, 404);
  const action = body.action as string;
  if (action === "block") {
    if (f.status === "blocked") {
      // blockedById is whoever set the block; the blocked party must never
      // be able to overwrite it (that would let them unblock themselves).
      if (f.blockedById === mine.id) return c.json({ ok: true, status: "blocked" });
      return c.json({ error: "blocked" }, 403);
    }
    await found.db.update(socialFriendships).set({ status: "blocked", blockedById: mine.id, updatedAt: new Date() }).where(eq(socialFriendships.id, f.id)).returning();
    // Blocking cuts messaging at the same moment: queued boxes
    // between the pair are purged, both directions (spec §7).
    await purgeQueuedMessagesBetween(found.db, f.lowProfileId, f.highProfileId);
    return c.json({ ok: true, status: "blocked" });
  }
  if (action !== "accept" && action !== "decline") return c.json({ error: "invalid_action" }, 400);
  if (f.status !== "pending") return c.json({ error: "not_pending" }, 400);
  if (f.requesterId === mine.id) return c.json({ error: "not_recipient" }, 403);
  if (action === "decline") {
    await found.db.delete(socialFriendships).where(eq(socialFriendships.id, f.id));
    await purgeQueuedMessagesBetween(found.db, f.lowProfileId, f.highProfileId);
    return c.json({ ok: true, status: "declined" });
  }
  const myFriends = await countAccepted(found.db, mine.id);
  const theirFriends = await countAccepted(found.db, f.requesterId);
  if (myFriends >= MAX_FRIENDS || theirFriends >= MAX_FRIENDS) return c.json({ error: "friend_cap_reached", limit: MAX_FRIENDS }, 409);
  await found.db.update(socialFriendships).set({ status: "accepted", updatedAt: new Date() }).where(eq(socialFriendships.id, f.id)).returning();
  return c.json({ ok: true, status: "accepted" });
});

/**
 * Block a person by handle, whether or not there was ever a request
 * between the two (`respond` can only block along an existing one). The
 * blocked one can't ask, write, or open the blocker's page anymore.
 * DELETE /v1/social/friends/:friendshipId by the blocker lifts it.
 */
app.post("/v1/social/friends/block", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!isPlainObjectForSocial(parsed)) return c.json({ error: "invalid_block" }, 400);
  const body = parsed as Record<string, unknown>;
  const found = requireDb();
  if ("response" in found) return found.response;
  const mine = typeof body.profile_key === "string" ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, body.profile_key) : null;
  if (!mine) return c.json({ error: "not_found" }, 404);
  const target = typeof body.target_handle === "string" ? await findProfileByHandle(found.db, body.target_handle.trim().toLowerCase()) : null;
  if (!target) return c.json({ error: "not_found" }, 404);
  if (target.id === mine.id) return c.json({ error: "cannot_block_self" }, 400);
  const [low, high] = mine.id < target.id ? [mine.id, target.id] : [target.id, mine.id];
  const now = new Date();
  // twice at most: a request that arrives between the look and the insert
  // makes the pair's one row, and that row is then blocked instead
  for (let attempt = 0; ; attempt++) {
    const f = await findFriendshipByPair(found.db, mine.id, target.id);
    if (f) {
      if (f.status === "blocked") {
        if (f.blockedById === mine.id) return c.json({ ok: true, status: "blocked", friendship_id: f.id });
        return c.json({ error: "blocked" }, 403);
      }
      await found.db.update(socialFriendships).set({ status: "blocked", blockedById: mine.id, updatedAt: now }).where(eq(socialFriendships.id, f.id)).returning();
      await purgeQueuedMessagesBetween(found.db, f.lowProfileId, f.highProfileId);
      return c.json({ ok: true, status: "blocked", friendship_id: f.id });
    }
    // a hidden profile answers like one that doesn't exist, as everywhere
    if (target.visibility !== "public") return c.json({ error: "not_found" }, 404);
    const row = { id: randomUUID(), lowProfileId: low!, highProfileId: high!, requesterId: mine.id, status: "blocked", blockedById: mine.id, createdAt: now, updatedAt: now };
    try {
      await found.db.insert(socialFriendships).values(row);
    } catch (e) {
      if (!uniqueViolationBody(e) || attempt > 0) throw e;
      continue;
    }
    return c.json({ ok: true, status: "blocked", friendship_id: row.id }, 201);
  }
});

/**
 * Report a profile, a catalog playlist or messages. It lands with the
 * operator (the portal's admin page); nothing happens to the reported one
 * by itself, and they are never told. What was reported is copied in, so
 * an edit afterwards hides nothing. SIN cannot open a message box: the
 * words in a report are the ones its reader chose to send along.
 */
app.post("/v1/social/reports", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialReport(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_SOCIAL_REPORT_BODY_BYTES) return c.json({ error: "payload_too_large", maxBytes: MAX_SOCIAL_REPORT_BODY_BYTES }, 413);
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialReport(parsed);
  if (!validation.ok) return c.json({ error: "invalid_report", details: validation.errors }, 400);
  const input = validation.value;
  const found = requireDb();
  if ("response" in found) return found.response;
  const now = new Date();
  const mine = input.profile_key ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, input.profile_key) : null;
  let targetId: string;
  let targetPublisherKeyId: string;
  let snapshot: Record<string, unknown>;
  if (input.kind === "playlist") {
    const rows = await found.db.select().from(catalogPlaylists).where(eq(catalogPlaylists.id, input.playlist_id!)).limit(1);
    const row = rows[0] as CatalogRow | undefined;
    if (!row) return c.json({ error: "not_found" }, 404);
    targetId = row.id;
    targetPublisherKeyId = row.publisherKeyId;
    snapshot = { name: row.name, description: row.description, owner_name: row.ownerName, server_name: row.serverName, user_tags: row.userTags ?? [], entry_key: row.entryKey };
  } else {
    const target = await findProfileByHandle(found.db, input.handle!);
    const tie = target && mine ? await findFriendshipByPair(found.db, mine.id, target.id) : null;
    // a hidden profile the reporter has no tie to answers like none at all
    if (!target || (target.visibility !== "public" && !tie && target.id !== mine?.id)) return c.json({ error: "not_found" }, 404);
    targetId = target.id;
    targetPublisherKeyId = target.publisherKeyId;
    snapshot = { handle: target.handle, display_name: target.displayName, bio: target.bio, avatar_data_url: target.avatarDataUrl };
  }
  if (targetId === mine?.id) return c.json({ error: "cannot_report_self" }, 400);
  const made = await found.db.insert(socialReports).values({
    id: randomUUID(), kind: input.kind, reason: input.reason, note: input.note,
    targetId, targetPublisherKeyId, snapshot, messages: input.messages,
    reporterPublisherKeyId: publisher.publisherKeyId, reporterHandle: mine?.handle ?? "",
    status: "open", createdAt: now, resolvedAt: null,
  }).onConflictDoNothing().returning();
  // the same thing twice from the same server while it is still open
  if (made.length === 0) return c.json({ ok: true, already: true });
  return c.json({ ok: true }, 201);
});

app.delete("/v1/social/friends/:friendshipId", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialWrite(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const profileKey = c.req.query("profile_key") ?? "";
  const mine = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, profileKey);
  if (!mine) return c.json({ error: "not_found" }, 404);
  const rows = await found.db.select().from(socialFriendships).where(eq(socialFriendships.id, c.req.param("friendshipId")!)).limit(1);
  const f = rows[0] as SocialFriendshipDbRow | undefined;
  if (!f || (f.lowProfileId !== mine.id && f.highProfileId !== mine.id)) return c.json({ error: "not_found" }, 404);
  if (f.status === "blocked" && f.blockedById !== mine.id) return c.json({ error: "blocked" }, 403);
  await found.db.delete(socialFriendships).where(eq(socialFriendships.id, f.id));
  // Unfriending ends messaging with the friendship: any boxes still
  // queued between the pair are purged (spec §7).
  await purgeQueuedMessagesBetween(found.db, f.lowProfileId, f.highProfileId);
  return c.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Social IM (migration 0018): sealed boxes between accepted friends.  */
/* SIN is a mail drop: it validates envelopes, checks friendship, and  */
/* holds boxes in flight. It never sees plaintext and keeps nothing   */
/* delivered.                                                          */
/* ------------------------------------------------------------------ */

type SocialMessageDbRow = typeof socialMessages.$inferSelect;

async function findMessageById(db: SinDb, id: string): Promise<SocialMessageDbRow | null> {
  const rows = await db.select().from(socialMessages).where(eq(socialMessages.id, id)).limit(1);
  return (rows[0] as SocialMessageDbRow) ?? null;
}

/** Delete every UNDELIVERED box queued between a pair, both
 *  directions. Runs when a friendship ends (block, decline,
 *  unfriend): the send door closes at the same moment, and what was
 *  never picked up goes away with it. Delivered boxes are the
 *  recipient's own history by then and are not SIN's to purge. */
async function purgeQueuedMessagesBetween(db: SinDb, aId: string, bId: string): Promise<void> {
  await db.delete(socialMessages).where(and(
    isNull(socialMessages.deliveredAt),
    or(
      and(eq(socialMessages.senderProfileId, aId), eq(socialMessages.recipientProfileId, bId)),
      and(eq(socialMessages.senderProfileId, bId), eq(socialMessages.recipientProfileId, aId)),
    ),
  ));
}

/** One retention sweep: boxes past their 30-day expiry, plus
 *  delivered boxes past the post-delivery grace window. Exported for
 *  tests / a future Function Trigger; the poll route also runs it
 *  inline, in the same opportunistic style as the reclaim nonce
 *  prune, so no new service exists for it. */
export async function sweepSocialMessages(db: SinDb, now: Date = new Date()): Promise<number> {
  // answered reports go here too: their messages are nobody's to keep
  await db.delete(socialReports).where(lt(socialReports.resolvedAt, new Date(now.getTime() - SOCIAL_REPORT_KEEP_DAYS * 86_400_000)));
  const graceCutoff = new Date(now.getTime() - SOCIAL_MESSAGE_DELIVERED_GRACE_HOURS * 3_600_000);
  const gone = await db.delete(socialMessages).where(or(
    lt(socialMessages.expiresAt, now),
    and(isNotNull(socialMessages.deliveredAt), lt(socialMessages.deliveredAt, graceCutoff)),
  )).returning();
  return gone.length;
}

app.post("/v1/social/messages", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialMessageSend(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  if (new TextEncoder().encode(bodyText).byteLength > MAX_SOCIAL_MESSAGE_BODY_BYTES) return c.json({ error: "payload_too_large", maxBytes: MAX_SOCIAL_MESSAGE_BODY_BYTES }, 413);
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialMessageSend(parsed);
  if (!validation.ok) return c.json({ error: "invalid_social_message", details: validation.errors }, 400);
  const input = validation.value;
  const found = requireDb();
  if ("response" in found) return found.response;
  const db = found.db;
  const now = new Date();
  const mine = await findProfileByPublisherKey(db, publisher.publisherKeyId, input.profile_key);
  if (!mine) return c.json({ error: "not_found" }, 404);
  if (!isTimestampWithinWindow(input.timestamp, now, 300)) return c.json({ error: "timestamp_out_of_window" }, 400);
  // Replay: prune + consume the nonce before any state change, the
  // reclaim pattern. A captured send cannot be re-submitted inside
  // the window; a legitimate retry carries a fresh nonce and is
  // answered by the idempotency check below instead.
  await db.delete(socialRequestNonces).where(lt(socialRequestNonces.seenAt, new Date(now.getTime() - 10 * 60 * 1000)));
  const consumed = await db.insert(socialRequestNonces).values({ nonce: input.nonce_token, publisherKeyId: publisher.publisherKeyId, seenAt: now }).onConflictDoNothing().returning();
  if (consumed.length === 0) return c.json({ error: "replay_detected" }, 409);
  // Idempotency: the client-generated id names the box. A retry that
  // names an existing box from the same sender to the same recipient
  // with the same sealed content gets the original result; the same
  // id naming anything else is a conflict, never the other box.
  const existing = await findMessageById(db, input.id);
  if (existing) {
    if (existing.senderProfileId === mine.id && existing.recipientProfileId === input.recipient_profile_id
      && existing.ciphertext === input.ciphertext && existing.nonce === input.nonce) {
      return c.json({ ok: true, id: existing.id, created_at: existing.createdAt.toISOString(), duplicate: true }, 200);
    }
    return c.json({ error: "message_id_conflict" }, 409);
  }
  // Friends only, enforced here and not just in any UI: no accepted
  // row — or a block in either direction, which is a non-accepted row
  // — refuses with the one identical error, so a blocked sender
  // learns nothing a stranger would not.
  const recipient = await findProfileById(db, input.recipient_profile_id);
  if (!recipient || !(await areFriends(db, mine.id, recipient.id))) return c.json({ error: "not_friends" }, 403);
  const countRows = await db.select({ total: count() }).from(socialMessages)
    .where(and(eq(socialMessages.senderProfileId, mine.id), eq(socialMessages.recipientProfileId, recipient.id), isNull(socialMessages.deliveredAt)));
  const queued = Number((countRows[0] as { total: number } | undefined)?.total ?? 0);
  if (queued >= SOCIAL_MESSAGE_QUEUE_CAP) return c.json({ error: "queue_full", limit: SOCIAL_MESSAGE_QUEUE_CAP }, 429);
  const row: SocialMessageDbRow = {
    id: input.id, senderProfileId: mine.id, recipientProfileId: recipient.id,
    ciphertext: input.ciphertext, nonce: input.nonce, sizeBytes: input.size_bytes,
    createdAt: now, deliveredAt: null,
    expiresAt: new Date(now.getTime() + SOCIAL_MESSAGE_RETENTION_DAYS * 86_400_000),
  } as SocialMessageDbRow;
  const inserted = await db.insert(socialMessages).values(row).onConflictDoNothing().returning();
  if (inserted.length === 0) {
    // Lost a race with a concurrent send of the same id: answer from
    // the stored box exactly like the idempotent path above.
    const raced = await findMessageById(db, input.id);
    if (raced && raced.senderProfileId === mine.id && raced.recipientProfileId === recipient.id
      && raced.ciphertext === input.ciphertext && raced.nonce === input.nonce) {
      return c.json({ ok: true, id: raced.id, created_at: raced.createdAt.toISOString(), duplicate: true }, 200);
    }
    return c.json({ error: "message_id_conflict" }, 409);
  }
  return c.json({ ok: true, id: row.id, created_at: now.toISOString() }, 201);
});

app.get("/v1/social/messages", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialMessagePoll(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const publisher = socialPublisher(auth);
  const profileKey = c.req.query("profile_key") ?? "";
  const mine = publisher ? await findProfileByPublisherKey(found.db, publisher.publisherKeyId, profileKey) : null;
  if (!mine) return c.json({ error: "not_found" }, 404);
  // Opportunistic retention sweep (see sweepSocialMessages).
  await sweepSocialMessages(found.db, new Date());
  let offset = 0;
  const cursorRaw = c.req.query("cursor");
  if (cursorRaw !== undefined && cursorRaw !== "") {
    if (!/^\d{1,9}$/.test(cursorRaw)) return c.json({ error: "invalid_cursor" }, 400);
    offset = Number(cursorRaw);
  }
  // Only ever the caller's own undelivered boxes, oldest first.
  const rows = await found.db.select().from(socialMessages)
    .where(and(eq(socialMessages.recipientProfileId, mine.id), isNull(socialMessages.deliveredAt)))
    .orderBy(socialMessages.createdAt, socialMessages.id)
    .limit(SOCIAL_MESSAGE_PAGE_SIZE).offset(offset);
  const messages = (rows as SocialMessageDbRow[]).map((r) => ({
    id: r.id, sender_profile_id: r.senderProfileId, ciphertext: r.ciphertext, nonce: r.nonce,
    size_bytes: r.sizeBytes, created_at: r.createdAt.toISOString(),
  }));
  const nextCursor = rows.length === SOCIAL_MESSAGE_PAGE_SIZE ? String(offset + rows.length) : null;
  return c.json({ messages, next_cursor: nextCursor });
});

app.post("/v1/social/messages/ack", async (c) => {
  const gate = await socialAuth(c, "social:write");
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  const publisher = socialPublisher(auth);
  if (!publisher) return c.json({ error: "shared_key_cannot_publish" }, 403);
  if (!rateLimiter.allowSocialMessagePoll(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const bodyText = gate.tokenBodyText ?? (await c.req.text());
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialMessageAck(parsed);
  if (!validation.ok) return c.json({ error: "invalid_social_message_ack", details: validation.errors }, 400);
  const found = requireDb();
  if ("response" in found) return found.response;
  const mine = await findProfileByPublisherKey(found.db, publisher.publisherKeyId, validation.value.profile_key);
  if (!mine) return c.json({ error: "not_found" }, 404);
  if (validation.value.ids.length === 0) return c.json({ ok: true, acked: 0 });
  // Only boxes addressed to the caller, and only the first ack
  // stamps: acking another profile's box id matches nothing and is
  // ignored, not errored.
  const updated = await found.db.update(socialMessages).set({ deliveredAt: new Date() })
    .where(and(inArray(socialMessages.id, validation.value.ids), eq(socialMessages.recipientProfileId, mine.id), isNull(socialMessages.deliveredAt)))
    .returning();
  return c.json({ ok: true, acked: updated.length });
});

app.get("/v1/social/baselines", async (c) => {
  const gate = await authenticateDataRequest(c.req.raw, "", "social:read", dbResolver);
  if ("response" in gate) return gate.response;
  const { auth } = gate;
  if (!rateLimiter.allowSocialRead(auth.bucket, new Date())) return c.json({ error: "rate_limited" }, 429);
  const found = requireDb();
  if ("response" in found) return found.response;
  const rows = await found.db.select().from(socialBaselines).where(eq(socialBaselines.key, "latest")).limit(1);
  c.header("Cache-Control", "public, max-age=3600");
  const row = rows[0];
  if (!row) return c.json({ week: null, genre_shares: {}, obscurity_bands: {} });
  return c.json({ week: row.week, genre_shares: row.genreShares, obscurity_bands: row.obscurityBands });
});

app.post("/v1/social/baselines", async (c) => {
  const bodyText = await c.req.text();
  const gate = await authorizeAdminRequest(c.req.raw, bodyText, "playlists:publish", dbResolver);
  if ("response" in gate) return gate.response;
  let parsed: unknown;
  try { parsed = JSON.parse(bodyText); } catch { return c.json({ error: "invalid_json" }, 400); }
  const validation = validateSocialBaselines(parsed);
  if (!validation.ok) return c.json({ error: "invalid_baselines", details: validation.errors }, 400);
  const found = requireDb();
  if ("response" in found) return found.response;
  const now = new Date();
  await found.db.insert(socialBaselines).values({ key: "latest", week: validation.value.week, genreShares: validation.value.genre_shares, obscurityBands: validation.value.obscurity_bands, updatedAt: now })
    .onConflictDoUpdate({ target: socialBaselines.key, set: { week: validation.value.week, genreShares: validation.value.genre_shares, obscurityBands: validation.value.obscurity_bands, updatedAt: now } });
  return c.json({ ok: true });
});

function isPlainObjectForSocial(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// 404 for anything else so unknown routes never fall through silently.
app.notFound((c) => c.json({ error: "not_found" }, 404));

export default app;
