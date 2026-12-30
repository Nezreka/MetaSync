-- 0018_social_messages.sql — Social instant messaging (friends-only,
-- end-to-end encrypted): a companion encryption key on the profile and
-- the sealed-box queue SIN carries but can never read.
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection
-- string (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler`
-- suffix), never the pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0018_social_messages.sql
--
-- Matches the Drizzle schema in src/sin/schema.ts exactly.
--
-- enc_public_key is the profile's X25519 encryption key (the Ed25519
-- owner key signs; it cannot encrypt). NULL means the profile has not
-- enabled messaging. It is public data, returned in profile
-- projections; the matching private key never leaves the owner's
-- SoulSync.
--
-- social_messages holds ONLY sealed boxes in flight: ciphertext and
-- routing fields, never plaintext. A box leaves by delivery + grace,
-- by the 30-day expiry, or by a friendship purge; SIN is a mail drop,
-- not an archive. Both profile references cascade on profile delete,
-- so a deleted profile's queued boxes go with it, both directions.

ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS enc_public_key text;

CREATE TABLE IF NOT EXISTS social_messages (
  id                  uuid        PRIMARY KEY, -- client-generated; the send idempotency key
  sender_profile_id   text        NOT NULL REFERENCES social_profiles(id) ON DELETE CASCADE,
  recipient_profile_id text       NOT NULL REFERENCES social_profiles(id) ON DELETE CASCADE,
  ciphertext          text        NOT NULL, -- base64 of the sealed box
  nonce               text        NOT NULL, -- base64, 24 bytes
  size_bytes          integer     NOT NULL, -- decoded ciphertext length
  created_at          timestamptz NOT NULL DEFAULT now(),
  delivered_at        timestamptz,          -- null until the recipient acks
  expires_at          timestamptz NOT NULL  -- created_at + 30 days, set at insert
);

CREATE INDEX IF NOT EXISTS social_messages_recipient_idx
  ON social_messages (recipient_profile_id, created_at);
CREATE INDEX IF NOT EXISTS social_messages_expiry_idx
  ON social_messages (expires_at);
