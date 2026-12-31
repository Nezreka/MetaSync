/**
 * SIN Drizzle schema — see db/migrations/0001_sin_init.sql for the matching SQL.
 *
 * report_tokens: one row per (week, token) — the ONLY trace of a report
 *   beyond its counts. It refuses a second report for the same week and
 *   holds nothing else; pruned after REPORT_TOKEN_RETENTION_WEEKS.
 * aggregate_counts: private running distinct-node counts per (week,
 *   signal, mbid), incremented as each report arrives (migration 0008).
 *   Includes below-k counts, so NO route ever reads it.
 * raw_reports: the pre-0008 per-node ingest rows. Nothing writes it any
 *   more; aggregation drains leftover rows into aggregate_counts.
 * aggregates: the ONLY table the public index routes read. One row per
 *   (week, signal, mbid) with the distinct-node count, copied from
 *   aggregate_counts by aggregation once the k threshold is met.
 * index_publications: audit/bookkeeping for each aggregation run.
 * canonical_playlists: the week's shared playlist definitions, written
 *   only by the official MetaSync (admin key) — see 0002 migration.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { CatalogTrack, PlaylistTrack } from "./logic.ts";
import type { MbBundle } from "./mb.ts";

export const rawReports = pgTable(
  "raw_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    week: varchar("week", { length: 8 }).notNull(),
    /** Rotating dedupe token hash: hash(node_key + week). Never a raw node key. */
    tokenHash: varchar("token_hash", { length: 128 }).notNull(),
    signal: varchar("signal", { length: 32 }).notNull(),
    /** MusicBrainz ID (artist MBID for watchlist_add, release-group MBID otherwise). */
    mbid: uuid("mbid").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("raw_reports_binary_uq").on(
      t.tokenHash,
      t.week,
      t.signal,
      t.mbid,
    ),
    index("raw_reports_received_at_idx").on(t.receivedAt),
    index("raw_reports_week_signal_mbid_idx").on(t.week, t.signal, t.mbid),
  ],
);

export const reportTokens = pgTable(
  "report_tokens",
  {
    week: varchar("week", { length: 8 }).notNull(),
    /** The weekly report claim: for a portal key, the pool's own
     *  HMAC(pepper, key id + week) (logic.ts reportClaimForKey); for the
     *  operator's env keys, the body's token. Never linked to signals. */
    tokenHash: varchar("token_hash", { length: 128 }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.week, t.tokenHash] })],
);

/** Per week: how many installs reported, and how many of those share
 *  drop signals. Bare counts, +1 per accepted report (migration 0010). */
export const reportPopulations = pgTable("report_populations", {
  week: varchar("week", { length: 8 }).primaryKey(),
  reports: integer("reports").notNull(),
  churnOptin: integer("churn_optin").notNull(),
});

export const aggregateCounts = pgTable(
  "aggregate_counts",
  {
    week: varchar("week", { length: 8 }).notNull(),
    signal: varchar("signal", { length: 32 }).notNull(),
    mbid: uuid("mbid").notNull(),
    nodeCount: integer("node_count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.week, t.signal, t.mbid] })],
);

export const aggregates = pgTable(
  "aggregates",
  {
    week: varchar("week", { length: 8 }).notNull(),
    signal: varchar("signal", { length: 32 }).notNull(),
    mbid: uuid("mbid").notNull(),
    nodeCount: integer("node_count").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.week, t.signal, t.mbid] })],
);

export const indexPublications = pgTable("index_publications", {
  id: uuid("id").defaultRandom().primaryKey(),
  week: varchar("week", { length: 8 }).notNull(),
  /** 'nightly' | 'manual' — how this aggregation run was triggered. */
  trigger: varchar("trigger", { length: 32 }).notNull(),
  aggregateCount: integer("aggregate_count").notNull(),
  rawDeleted: integer("raw_deleted").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * canonical_playlists: the shared SIN playlist definitions for one week,
 * published ONLY by the official MetaSync (admin key — see index.ts).
 * One row per (week, key); key is one of trending | most-wanted |
 * breakouts. `tracks` holds the validated Spotify-shaped track subset
 * (logic.ts PlaylistTrack) as JSONB. User nodes only READ this table
 * (via GET /v1/playlists) and materialize local copies in their own
 * SoulSync; they can never write it. See db/migrations/0002.
 */
/**
 * portal_keys: per-user pool keys issued by the portal app
 * (PORTAL-DESIGN.md §2.2, migration 0003). Only the HASH is ever stored
 * (SHA-256 hex of API_KEY_PEPPER + raw key); the raw key exists only in
 * the user's MetaSync. Validity rule (roll-call's, §2.2):
 * `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())` —
 * there is deliberately no is_active flag.
 *
 * Privacy (§4, P3): this definition omits every identity column and
 * there is NO portal_users table in SIN's schema at all. SIN reads a
 * key row to answer pass/fail (+ key_prefix for /v1/whoami) and to
 * touch last_used_at; it never joins a key to a person in code, and
 * the user_id below is carried only because the table has it — SIN
 * code never selects or returns it.
 */
export const portalKeys = pgTable(
  "portal_keys",
  {
    id: text("id").primaryKey(),
    /** FK to portal_users(id) in SQL (migration 0003). Carried here only
     *  because the column exists; SIN code never selects it (P3). No
     *  Drizzle reference is declared: SIN deliberately does not model
     *  the portal's identity tables at all. */
    userId: text("user_id").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    /** First 12 chars of the raw key (e.g. "sin_live_Ab…") — display only. */
    keyPrefix: text("key_prefix").notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /* Node binding (§3A.3, migration 0004): the ONE MetaSync node this
     * key is approved for. bound_* is set only by the portal approval;
     * pending_* holds a first-exchange candidate until then. These are
     * door-check fields (P7) — verified at exchange and on every
     * token-authenticated call, never written to any SIN data table.
     * The portal app's Prisma schema mirrors the same columns. */
    boundNodeId: text("bound_node_id"),
    /** Ed25519 public key, base64url (raw 32 bytes). */
    boundNodePublicKey: text("bound_node_public_key"),
    boundAt: timestamp("bound_at", { withTimezone: true }),
    pendingNodeId: text("pending_node_id"),
    /** Ed25519 public key, base64url (raw 32 bytes). */
    pendingNodePublicKey: text("pending_node_public_key"),
    pendingRequestedAt: timestamp("pending_requested_at", {
      withTimezone: true,
    }),
  },
  (t) => [
    index("portal_keys_user_id_idx").on(t.userId),
    uniqueIndex("portal_keys_bound_node_public_key_uq")
      .on(t.boundNodePublicKey)
      .where(
        sql`${t.boundNodePublicKey} is not null and ${t.revokedAt} is null`,
      ),
  ],
);

/**
 * sin_request_nonces: replay defence for node-signed requests (§3A.2,
 * migration 0004). One row per (node_id, nonce_hash) seen inside the
 * ±5-minute signature window; rows expire with the window and are
 * deleted opportunistically. This is a security table, NOT a report
 * log (P7): it holds no body, no report content, no report identifier.
 * nonce_hash is SHA-256 hex of the presented nonce.
 */
export const sinRequestNonces = pgTable(
  "sin_request_nonces",
  {
    nodeId: text("node_id").notNull(),
    nonceHash: text("nonce_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.nonceHash] }),
    index("sin_request_nonces_expires_at_idx").on(t.expiresAt),
  ],
);

/**
 * Metadata revocation bookkeeping (migration 0012, DESIGN-METADATA.md
 * §9/§10). The revocation feed's durable state — nothing here is SIN
 * report data; node ids are key-status identifiers, never accounts.
 *
 * meta_revocation_state: one row per issuer — the sequence of the
 *   currently served list, when it was issued (epoch seconds), and a
 *   hash of its sorted keys, so the sequence advances ONLY when the
 *   served list changes and survives restarts.
 * meta_seen_bindings: every node id ever observed bound to a portal
 *   key. Unbinding clears portal_keys.bound_* and account deletion
 *   cascades the key row away entirely, so without this record the
 *   node id of an unbound or deleted binding would be unrecoverable —
 *   a seen id that is no longer bound anywhere IS a revoked id.
 * meta_revoked_nodes: the materialized revoked set the feed serves,
 *   recomputed from portal_keys + meta_seen_bindings on every sync.
 */
export const metaRevocationState = pgTable("meta_revocation_state", {
  issuer: text("issuer").primaryKey(),
  seq: integer("seq").notNull(),
  /** Unix epoch seconds the current list was issued at. */
  issuedAt: bigint("issued_at", { mode: "number" }).notNull(),
  /** SHA-256 hex of the served list's sorted keys, newline-joined. */
  keysHash: text("keys_hash").notNull(),
});

export const metaSeenBindings = pgTable("meta_seen_bindings", {
  /** Lowercase hex SHA-256 of the node's Ed25519 public key. */
  nodeId: text("node_id").primaryKey(),
  /** The portal key the binding was observed on (provenance only). */
  keyId: text("key_id").notNull(),
  seenAt: timestamp("seen_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const metaRevokedNodes = pgTable("meta_revoked_nodes", {
  /** Lowercase hex SHA-256 of the node's Ed25519 public key. */
  nodeId: text("node_id").primaryKey(),
  revokedAt: timestamp("revoked_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const canonicalPlaylists = pgTable(
  "canonical_playlists",
  {
    /** ISO week string, e.g. "2026-W43". */
    week: text("week").notNull(),
    /** Playlist key: trending | most-wanted | breakouts. */
    key: text("key").notNull(),
    /** Display name for the week, e.g. "Trending in SoulSync". */
    name: text("name").notNull(),
    tracks: jsonb("tracks").$type<PlaylistTrack[]>().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.week, t.key] })],
);

/**
 * catalog_playlists: the public playlist catalog (playlist sharing
 * phase 3, migration 0014). One row per (publisher_key_id, entry_key):
 * a publisher — a portal key, or the operator's admin key — owns its
 * entries outright and can never touch another publisher's, because
 * every write carries the publisher predicate and the unique index
 * backs it. Unlike SIN's signal tables this is deliberate PUBLIC data
 * (the publisher chose to share the playlist); the publisher's user
 * identity is still never stored — publisher_key_id is a portal KEY
 * id, and publisher_node_id a stored/display field only (the node
 * id at publish time; NOT part of any write predicate — publisher
 * identity is the key id alone), of which search results expose
 * just a 12-char fingerprint. `search_text` is built
 * server-side (logic.catalogSearchText) from the validated entry.
 * `track_count` is likewise derived server-side from tracks.length.
 */
export const catalogPlaylists = pgTable(
  "catalog_playlists",
  {
    id: text("id").primaryKey(),
    /** Portal key id of the publisher, or "admin" for the env admin key. */
    publisherKeyId: text("publisher_key_id").notNull(),
    /** Display only: the publisher's node id at publish time (portal
     *  token's bound node, admin token's node claim, or "admin" for
     *  the legacy admin key). Never a write predicate. */
    publisherNodeId: text("publisher_node_id").notNull(),
    entryKey: text("entry_key").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    ownerName: text("owner_name").notNull(),
    serverName: text("server_name").notNull().default(""),
    /** 'mirror' | 'stream' — how a follower consumes the share link. */
    mode: text("mode").notNull(),
    /** Auto-computed genre tags for the playlist (at most 3, validated
     *  in logic.validateCatalogPublish). Distinct from userTags. */
    genres: jsonb("genres").$type<string[]>().notNull().default([]),
    /** Owner-written free tags (at most 8, normalized lowercase on
     *  ingest). Distinct from genres. */
    userTags: jsonb("user_tags").$type<string[]>().notNull().default([]),
    trackCount: integer("track_count").notNull(),
    tracks: jsonb("tracks").$type<CatalogTrack[]>().notNull(),
    searchText: text("search_text").notNull(),
    shareUrl: text("share_url").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("catalog_playlists_publisher_entry_uq").on(
      t.publisherKeyId,
      t.entryKey,
    ),
    index("catalog_playlists_updated_at_idx").on(t.updatedAt),
  ],
);

/**
 * Social tables (migration 0016, MetaSync Social v2). Opt-in only:
 * never joined to SIN's signal tables. Profiles are owned by a
 * publisher_key_id for routine writes and by an immutable Ed25519
 * owner_public_key for reclaim across portal-key rotation.
 */
export const socialProfiles = pgTable(
  "social_profiles",
  {
    id: text("id").primaryKey(),
    publisherKeyId: text("publisher_key_id").notNull(),
    publisherNodeId: text("publisher_node_id").notNull(),
    profileKey: text("profile_key").notNull(),
    handle: text("handle").notNull(),
    displayName: text("display_name").notNull(),
    bio: text("bio").notNull().default(""),
    avatarDataUrl: text("avatar_data_url").notNull().default(""),
    avatarColor: text("avatar_color").notNull().default(""),
    // migration 0017. null: the default template, its own accent
    templateId: text("template_id"),
    accent: text("accent"),
    visibility: text("visibility").notNull().default("code_only"),
    friendCode: text("friend_code").notNull(),
    showNowPlaying: boolean("show_now_playing").notNull().default(false),
    showTopPlays: boolean("show_top_plays").notNull().default(true),
    showPlaylists: boolean("show_playlists").notNull().default(true),
    ownerPublicKey: text("owner_public_key").notNull(),
    // migration 0018. The companion X25519 encryption key for Social
    // IM (the Ed25519 owner key signs; it cannot encrypt). null: the
    // profile has not enabled messaging. Public data — it exists to
    // be fetched, the opposite of the owner key.
    encPublicKey: text("enc_public_key"),
    // migration 0019. SIN City created avatars: which face the profile
    // wears ("created"; null = the photo face), the recipe for it (JSON
    // text: a style name plus one part index per category; null = no
    // created avatar), and the town zone the avatar stands in (null =
    // the plaza). Names and ranges are checked in logic.ts.
    avatarKind: text("avatar_kind"),
    avatarRecipe: text("avatar_recipe"),
    avatarZone: text("avatar_zone"),
    statsSnapshot: jsonb("stats_snapshot").notNull().default({}),
    playlistEntryKeys: jsonb("playlist_entry_keys").$type<string[]>().notNull().default([]),
    searchText: text("search_text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("social_profiles_publisher_profile_uq").on(t.publisherKeyId, t.profileKey),
    uniqueIndex("social_profiles_handle_uq").on(t.handle),
    uniqueIndex("social_profiles_friend_code_uq").on(t.friendCode),
    uniqueIndex("social_profiles_owner_pubkey_uq").on(t.ownerPublicKey),
    index("social_profiles_visibility_updated_idx").on(t.visibility, t.updatedAt.desc()),
  ],
);

export const socialHandleHolds = pgTable("social_handle_holds", {
  handle: text("handle").primaryKey(),
  ownerPublicKey: text("owner_public_key").notNull(),
  releasedAt: timestamp("released_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const socialPresence = pgTable("social_presence", {
  profileId: text("profile_id").primaryKey().references(() => socialProfiles.id, { onDelete: "cascade" }),
  trackTitle: text("track_title").notNull(),
  artistName: text("artist_name").notNull(),
  albumName: text("album_name").notNull().default(""),
  recordingMbid: text("recording_mbid").notNull().default(""),
  releaseGroupMbid: text("release_group_mbid").notNull().default(""),
  durationMs: integer("duration_ms").notNull().default(0),
  positionMs: integer("position_ms").notNull().default(0),
  paused: boolean("paused").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const socialFriendships = pgTable(
  "social_friendships",
  {
    id: text("id").primaryKey(),
    lowProfileId: text("low_profile_id").notNull().references(() => socialProfiles.id, { onDelete: "cascade" }),
    highProfileId: text("high_profile_id").notNull().references(() => socialProfiles.id, { onDelete: "cascade" }),
    requesterId: text("requester_id").notNull().references(() => socialProfiles.id, { onDelete: "cascade" }),
    status: text("status").notNull(),
    blockedById: text("blocked_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("social_friendships_pair_uq").on(t.lowProfileId, t.highProfileId)],
);

export const socialBaselines = pgTable("social_baselines", {
  key: text("key").primaryKey(),
  week: text("week").notNull(),
  genreShares: jsonb("genre_shares").notNull(),
  obscurityBands: jsonb("obscurity_bands").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

/**
 * Sealed-box queue for Social IM (migration 0018). SIN carries these
 * boxes but can never read them: ciphertext and routing fields only,
 * never plaintext. A row is in flight only — delivery + grace, the
 * 30-day expiry, or a friendship purge removes it. Both profile
 * references cascade, so a deleted profile's queued boxes go with it.
 */
export const socialMessages = pgTable(
  "social_messages",
  {
    /** Client-generated UUID; also the send idempotency key. */
    id: uuid("id").primaryKey(),
    senderProfileId: text("sender_profile_id").notNull().references(() => socialProfiles.id, { onDelete: "cascade" }),
    recipientProfileId: text("recipient_profile_id").notNull().references(() => socialProfiles.id, { onDelete: "cascade" }),
    ciphertext: text("ciphertext").notNull(),
    nonce: text("nonce").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("social_messages_recipient_idx").on(t.recipientProfileId, t.createdAt),
    index("social_messages_expiry_idx").on(t.expiresAt),
  ],
);

/** Reclaim replay nonces (migration 0016). Named social_request_nonces
 *  because sin_request_nonces already exists (migration 0004) with the
 *  node-signature shape. Columns exactly as specified for reclaim:
 *  nonce PK, publisher_key_id, seen_at. */
export const socialRequestNonces = pgTable(
  "social_request_nonces",
  {
    nonce: text("nonce").primaryKey(),
    publisherKeyId: text("publisher_key_id").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("social_request_nonces_seen_at_idx").on(t.seenAt)],
);

/**
 * Composer resolution cache (migration 0006): MusicBrainz facts about
 * charted MBIDs, fetched once by the composer and kept. Public catalogue
 * data only (titles, track lists, genre, year) — never user data.
 */
export const mbResolutions = pgTable("mb_resolutions", {
  mbid: text("mbid").primaryKey(),
  /** "release-group" | "artist". */
  kind: text("kind").notNull(),
  bundle: jsonb("bundle").$type<MbBundle>().notNull(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Social safety (migration 0020). What people report: the operator reads
 * these on the portal's admin page. `messages` holds only what the
 * reporter ticked; SIN cannot read a message by itself. No references: a
 * report outlives the profile it is about and the one who wrote it.
 */
export const socialReports = pgTable(
  "social_reports",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    reason: text("reason").notNull(),
    note: text("note").notNull().default(""),
    targetId: text("target_id").notNull(),
    targetPublisherKeyId: text("target_publisher_key_id").notNull(),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull().default({}),
    messages: jsonb("messages").$type<{ mine: boolean; text: string; sent_at: string }[]>().notNull().default([]),
    reporterPublisherKeyId: text("reporter_publisher_key_id").notNull(),
    reporterHandle: text("reporter_handle").notNull().default(""),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("social_reports_open_uq")
      .on(t.reporterPublisherKeyId, t.kind, t.targetId)
      .where(sql`${t.status} = 'open'`),
    index("social_reports_status_idx").on(t.status, t.createdAt.desc()),
  ],
);

/** What the operator removed (migration 0020): it can't be published
 *  again, and SoulSync publishes by itself every day. */
export const socialTakedowns = pgTable("social_takedowns", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  label: text("label").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
