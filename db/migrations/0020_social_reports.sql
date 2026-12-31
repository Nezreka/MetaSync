-- 0020_social_reports.sql — Social safety: what people report, and what
-- the operator took down.
--
-- APPLY BEFORE DEPLOYING the matching backend. Publishing a profile or a
-- playlist looks into social_takedowns first; without the table both
-- calls fail. The old backend doesn't mind the tables.
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection string
-- (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler` suffix), never the
-- pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0020_social_reports.sql
--
-- social_reports is the one place where somebody's words reach the
-- operator, and only because a person chose to send them: a message is in
-- here when its reader ticked it for the report, never otherwise. SIN
-- still cannot read a message by itself. `snapshot` is how the reported
-- profile or playlist looked at that moment, so an edit afterwards hides
-- nothing. Closed reports are deleted after 90 days (src/sin/logic.ts
-- SOCIAL_REPORT_KEEP_DAYS).
--
-- No foreign keys on purpose: a report outlives the profile it is about,
-- and the one who wrote it.

CREATE TABLE IF NOT EXISTS social_reports (
  id                        text        PRIMARY KEY,
  kind                      text        NOT NULL, -- 'profile' | 'playlist' | 'messages'
  reason                    text        NOT NULL,
  note                      text        NOT NULL DEFAULT '',
  target_id                 text        NOT NULL, -- social_profiles.id or catalog_playlists.id
  target_publisher_key_id   text        NOT NULL,
  snapshot                  jsonb       NOT NULL DEFAULT '{}',
  messages                  jsonb       NOT NULL DEFAULT '[]',
  reporter_publisher_key_id text        NOT NULL,
  reporter_handle           text        NOT NULL DEFAULT '',
  status                    text        NOT NULL DEFAULT 'open', -- 'open' | 'removed' | 'dismissed'
  created_at                timestamptz NOT NULL DEFAULT now(),
  resolved_at               timestamptz
);

-- one open report per reporter and thing: asking twice adds nothing
CREATE UNIQUE INDEX IF NOT EXISTS social_reports_open_uq
  ON social_reports (reporter_publisher_key_id, kind, target_id)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS social_reports_status_idx
  ON social_reports (status, created_at DESC);

-- What was taken down stays down: SoulSync publishes a profile again by
-- itself every day, and a playlist when it changes.
CREATE TABLE IF NOT EXISTS social_takedowns (
  key        text        PRIMARY KEY, -- 'profile:<owner public key>' | 'playlist:<publisher key id>:<entry key>'
  kind       text        NOT NULL,
  label      text        NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
