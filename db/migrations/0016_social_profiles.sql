-- 0016_social_profiles.sql — SIN Social profiles, presence, friendships
-- and baselines (MetaSync Social v2).
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection
-- string (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler`
-- suffix), never the pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0016_social_profiles.sql
--
-- Matches the Drizzle schema in src/sin/schema.ts exactly.
--
-- NOTE on reclaim nonces: migration 0004 already created
-- sin_request_nonces with a DIFFERENT shape (node_id, nonce_hash,
-- expires_at) for node-signature replay defence, and that table is
-- live in the door-check path. The v2 spec's reclaim nonce table
-- (nonce PK, publisher_key_id, seen_at) therefore cannot reuse that
-- name without breaking it, so it is created here as
-- social_request_nonces with exactly the specified columns.

CREATE TABLE IF NOT EXISTS social_profiles (
  id                     text        PRIMARY KEY,
  publisher_key_id       text        NOT NULL, -- current portal key id (rebindable via /reclaim)
  publisher_node_id      text        NOT NULL,
  profile_key            text        NOT NULL,
  handle                 text        NOT NULL,
  display_name           text        NOT NULL,
  bio                    text        NOT NULL DEFAULT '',
  avatar_data_url        text        NOT NULL DEFAULT '',
  avatar_color           text        NOT NULL DEFAULT '',
  visibility             text        NOT NULL DEFAULT 'code_only',
  friend_code            text        NOT NULL,
  show_now_playing       boolean     NOT NULL DEFAULT false,
  show_top_plays         boolean     NOT NULL DEFAULT true,
  show_playlists         boolean     NOT NULL DEFAULT true,
  owner_public_key       text        NOT NULL,
  stats_snapshot         jsonb       NOT NULL DEFAULT '{}',
  playlist_entry_keys    jsonb       NOT NULL DEFAULT '[]',
  search_text            text        NOT NULL,
  created_at             timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS social_profiles_publisher_profile_uq
  ON social_profiles (publisher_key_id, profile_key);
CREATE UNIQUE INDEX IF NOT EXISTS social_profiles_handle_uq
  ON social_profiles (handle);
CREATE UNIQUE INDEX IF NOT EXISTS social_profiles_friend_code_uq
  ON social_profiles (friend_code);
CREATE UNIQUE INDEX IF NOT EXISTS social_profiles_owner_pubkey_uq
  ON social_profiles (owner_public_key);
CREATE INDEX IF NOT EXISTS social_profiles_visibility_updated_idx
  ON social_profiles (visibility, updated_at DESC);

CREATE TABLE IF NOT EXISTS social_handle_holds (
  handle            text        PRIMARY KEY,
  owner_public_key  text        NOT NULL,
  released_at       timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS social_presence (
  profile_id        text        PRIMARY KEY REFERENCES social_profiles(id) ON DELETE CASCADE,
  track_title       text        NOT NULL,
  artist_name       text        NOT NULL,
  album_name        text        NOT NULL DEFAULT '',
  recording_mbid    text        NOT NULL DEFAULT '',
  release_group_mbid text       NOT NULL DEFAULT '',
  duration_ms       integer     NOT NULL DEFAULT 0,
  position_ms       integer     NOT NULL DEFAULT 0,
  paused            boolean     NOT NULL DEFAULT false,
  updated_at        timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS social_friendships (
  id                text        PRIMARY KEY,
  low_profile_id    text        NOT NULL REFERENCES social_profiles(id) ON DELETE CASCADE,
  high_profile_id   text        NOT NULL REFERENCES social_profiles(id) ON DELETE CASCADE,
  requester_id      text        NOT NULL REFERENCES social_profiles(id) ON DELETE CASCADE,
  status            text        NOT NULL,
  blocked_by_id     text,
  created_at        timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL,
  CONSTRAINT social_friendships_pair_uq UNIQUE (low_profile_id, high_profile_id)
);

CREATE TABLE IF NOT EXISTS social_baselines (
  key               text        PRIMARY KEY,
  week              text        NOT NULL,
  genre_shares      jsonb       NOT NULL,
  obscurity_bands   jsonb       NOT NULL,
  updated_at        timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS social_request_nonces (
  nonce             text        PRIMARY KEY,
  publisher_key_id  text        NOT NULL,
  seen_at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS social_request_nonces_seen_at_idx
  ON social_request_nonces (seen_at);
