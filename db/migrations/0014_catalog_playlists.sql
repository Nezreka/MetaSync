-- 0014_catalog_playlists.sql — SIN public playlist catalog (playlist
-- sharing phase 3).
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection
-- string (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler`
-- suffix), never the pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0014_catalog_playlists.sql
--
-- Matches the Drizzle schema in src/sin/schema.ts (catalogPlaylists)
-- exactly. One row per (publisher_key_id, entry_key): a publisher owns
-- its entries outright, and every catalog write carries the publisher
-- predicate, so one publisher can never modify or delete another's
-- entry. publisher_key_id is a portal KEY id (or "admin" for the
-- operator's env admin key) — never a user id; SIN stores no identity
-- beyond the key and its bound node, and search results expose only a
-- 12-char fingerprint of the node id. track_count and search_text are
-- derived server-side from the validated entry, never trusted from
-- the client. Entries whose updated_at is older than
-- CATALOG_STALE_DAYS (90, logic.ts) drop out of search results.

CREATE TABLE IF NOT EXISTS catalog_playlists (
  id                text        NOT NULL,
  publisher_key_id  text        NOT NULL,
  publisher_node_id text        NOT NULL,
  entry_key         text        NOT NULL,
  name              text        NOT NULL,
  description       text        NOT NULL DEFAULT '',
  owner_name        text        NOT NULL,
  server_name       text        NOT NULL DEFAULT '',
  mode              text        NOT NULL,
  genres            jsonb       NOT NULL DEFAULT '[]',
  user_tags         jsonb       NOT NULL DEFAULT '[]',
  track_count       integer     NOT NULL,
  tracks            jsonb       NOT NULL,
  search_text       text        NOT NULL,
  share_url         text        NOT NULL,
  published_at      timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL,
  PRIMARY KEY (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS catalog_playlists_publisher_entry_uq
  ON catalog_playlists (publisher_key_id, entry_key);

CREATE INDEX IF NOT EXISTS catalog_playlists_updated_at_idx
  ON catalog_playlists (updated_at);
