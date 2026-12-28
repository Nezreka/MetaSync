-- 0015_listen_track_signal.sql
--
-- The ninth signal type, listen_track (DESIGN-LISTEN-TRACK-SIGNALS.md).
--
-- No new tables and no new storage shape: like listen_album before it
-- (migration 0008), a listen_track report is counted on arrival into
-- aggregate_counts and published through aggregates, so this migration
-- only widens the signal-type CHECK constraints to admit the new type.
-- (0014 is the playlist-catalog migration on its own branch; 0015 is
-- free in either merge order.)

ALTER TABLE raw_reports DROP CONSTRAINT IF EXISTS raw_reports_signal_check;
ALTER TABLE raw_reports ADD CONSTRAINT raw_reports_signal_check
  CHECK (signal IN
    ('watchlist_add', 'wishlist_add', 'import_keep', 'hunt_demand', 'recent_add',
     'download_grab', 'download_churn', 'listen_album', 'listen_track'));

ALTER TABLE aggregates DROP CONSTRAINT IF EXISTS aggregates_signal_check;
ALTER TABLE aggregates ADD CONSTRAINT aggregates_signal_check
  CHECK (signal IN
    ('watchlist_add', 'wishlist_add', 'import_keep', 'hunt_demand', 'recent_add',
     'download_grab', 'download_churn', 'listen_album', 'listen_track'));

ALTER TABLE aggregate_counts DROP CONSTRAINT IF EXISTS aggregate_counts_signal_check;
ALTER TABLE aggregate_counts ADD CONSTRAINT aggregate_counts_signal_check
  CHECK (signal IN
    ('watchlist_add', 'wishlist_add', 'import_keep', 'hunt_demand', 'recent_add',
     'download_grab', 'download_churn', 'listen_album', 'listen_track'));
