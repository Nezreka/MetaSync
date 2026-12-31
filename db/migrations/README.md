# Migrations

Plain SQL migrations, applied in filename order.

**Always use the direct/unpooled connection string** (`DATABASE_URL_UNPOOLED`,
hostname without `-pooler`) for migrations — never the pooled `DATABASE_URL`
used by the functions at request time. This is the Neon/Drizzle convention:
the pooled connection routes through PgBouncer in transaction mode, which
breaks session-level operations migrations rely on.

```bash
# after `neon deploy` / `neon env pull` has populated .env.local / .env
psql "$DATABASE_URL_UNPOOLED" -f db/migrations/0001_sin_init.sql
```

| File | Contents |
|---|---|
| `0001_sin_init.sql` | SIN: `raw_reports`, `aggregates`, `index_publications` (matches `src/sin/schema.ts`) |
| `0002_canonical_playlists.sql` | `canonical_playlists` |
| `0003_portal_auth.sql` | Portal accounts + `portal_keys` |
| `0004_metasync_node_bindings.sql` | Node binding columns, `sin_request_nonces` |
| `0005_recent_add_signal.sql` | `recent_add` |
| `0006_mb_resolutions.sql` | Composer MusicBrainz cache |
| `0007_download_signals.sql` | `download_grab`, `download_churn` |
| `0009_drop_stored_oauth_tokens.sql` | Clears stored OAuth tokens from `portal_accounts` (the portal no longer stores them) |
| `0010_report_populations.sql` | Per-week counts of reports and of reports from installs sharing drop signals, so Loved & Kept can scale drops to the whole population |
| `0008_count_on_arrival_and_listen.sql` | `report_tokens`, `aggregate_counts` (count on arrival), `listen_album`. **Apply before deploying the matching backend**: the new report path writes these tables. |
| `0012_meta_revocations.sql` | Metadata revocation feed state: `meta_revocation_state` (per-issuer seq), `meta_seen_bindings` (every node id ever bound — an unbound/deleted binding's id survives only here), `meta_revoked_nodes` (materialized form of the computed revoked set). **Apply before deploying the matching backend**: the feed sync writes these tables on every read. |
| `0013_binding_unique_on_live_keys.sql` | Narrows `portal_keys_bound_node_public_key_uq` to unrevoked keys, so Regenerate can carry an approved node to the new key and a node on a revoked key can be approved on another. **Apply before deploying the matching portal.** |
| `0014_catalog_playlists.sql` | `catalog_playlists`: the public playlist catalog (playlist sharing phase 3) — one row per (publisher key, entry key), tracks as JSONB, server-built search text. **Apply before deploying the matching backend**: the catalog routes read and write this table. |
| `0015_listen_track_signal.sql` | `listen_track`, the ninth signal type: widens the signal CHECK constraints on `raw_reports`, `aggregates`, `aggregate_counts`. (0014 is the playlist-catalog migration.) **Apply before deploying the matching backend**: an old backend rejects the new type. |
| `0016_social_profiles.sql` | Social: `social_profiles`, `social_handle_holds`, `social_presence`, `social_friendships`, `social_baselines`, `social_request_nonces`. **Apply before deploying the matching backend.** |
| `0017_social_profile_looks.sql` | `social_profiles.template_id` and `accent` (how a profile page is dressed; names from a fixed list, both nullable). **Apply before deploying the matching backend**: it names both columns in every read of a profile, so without them every social call fails. Harmless for the old backend. |
| `0018_social_messages.sql` | Social IM: `social_profiles.enc_public_key` (companion X25519 key, nullable) and `social_messages` (sealed-box queue: ciphertext + routing fields only, FK cascade both directions, recipient and expiry indexes). **Apply before deploying the matching backend**: profile reads name the new column. Harmless for the old backend otherwise. |
| `0019_avatar_recipe.sql` | SIN City avatars: `social_profiles.avatar_kind`, `avatar_recipe` and `avatar_zone` (which face a profile wears, the created avatar's recipe as JSON, and the town zone it stands in; names and part ranges from fixed lists in the backend, all nullable). **Apply before deploying the matching backend**: profile reads name the new columns. Harmless for the old backend otherwise. |
| `0020_social_reports.sql` | Social safety: `social_reports` (what people report, with a snapshot and only the messages the reporter ticked) and `social_takedowns` (what the operator removed, so it can't be published again). **Apply before deploying the matching backend**: publishing a profile or playlist reads the second table. |

There is no `0011`: it belonged to a metadata claims-ingest design that
never shipped.

**Restore warning (0012):** `meta_revocation_state` holds the revocation
feed's sequence, and holders apply a list only when its seq exceeds the
highest they have seen. If a database restore loses or rolls back that
row, the sequence restarts below what holders already applied and they
ignore the feed — permanently, by design; there is no signal to detect
it from the holder side. After ANY restore, check this row before
trusting the feed: if it was lost or regressed, re-seed `seq` above the
last served value as part of the restore, before the backend serves
again.
