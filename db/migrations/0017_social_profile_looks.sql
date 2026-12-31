-- 0017_social_profile_looks.sql — how a social profile page is dressed: one of
-- six templates and an accent, by name. The names are checked by the backend
-- on write and again on read (src/sin/logic.ts, SOCIAL_TEMPLATES and
-- SOCIAL_ACCENTS), so there is no CHECK here: a new template needs no
-- migration. NULL is the default template with its own accent, which is what
-- every profile from before this has.
--
-- APPLY BEFORE DEPLOYING the matching backend. It names both columns in every
-- read of a profile; without them all social calls fail. The old backend
-- doesn't mind them.
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection string
-- (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler` suffix), never the
-- pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0017_social_profile_looks.sql

ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS template_id text;
ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS accent text;
