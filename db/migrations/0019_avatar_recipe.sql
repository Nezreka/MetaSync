-- 0019_avatar_recipe.sql — SIN City created avatars: which face a profile
-- wears (photo or created), the created avatar's recipe (a style name plus
-- one part index per category, as JSON), and the town zone the avatar
-- stands in. The values are checked by the backend on write and again on
-- read (src/sin/logic.ts: SOCIAL_AVATAR_KINDS, SOCIAL_AVATAR_ZONES and the
-- SOCIAL_AVATAR_PARTS manifest), so there is no CHECK here: a new style
-- pack needs no migration, only a manifest entry. NULLs are the legacy
-- defaults: the photo face, no recipe, the plaza — which is what every
-- profile from before this has. SIN stores the recipe (a few hundred
-- bytes), never a rendered avatar image.
--
-- APPLY BEFORE DEPLOYING the matching backend. It names all three columns
-- in every read of a profile; without them all social calls fail. The old
-- backend doesn't mind them.
--
-- HOW TO RUN: migrations must use the DIRECT / unpooled connection string
-- (DATABASE_URL_UNPOOLED, hostname WITHOUT the `-pooler` suffix), never the
-- pooled DATABASE_URL.
--
--   psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0019_avatar_recipe.sql

ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS avatar_kind text;
ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS avatar_recipe text;
ALTER TABLE social_profiles ADD COLUMN IF NOT EXISTS avatar_zone text;
