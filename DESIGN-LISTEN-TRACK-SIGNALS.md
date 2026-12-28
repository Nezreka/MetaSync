# Per-track listening signals for SIN — design

Status: **commissioned by Boulder, Dec 28, 2026** ("couldn't we get
per track data rather than per album data for use in playlist
creation"). The widening DESIGN-LISTEN-SIGNALS.md §6 named as the
next step if listening ever grew past one capped, binary, album-level
signal. Built across the SIN backend (migration 0015, `listen_track`,
the network Top Tracks chart), SoulSync (recording-MBID supply and
`GET /api/v1/library/listening-track-activity`), and the node (the
`share_listen_tracks` switch). Ship order in §8.

## 1. Why

Every SIN signal is keyed by album. That is the right base
(DESIGN-TRACK-SIGNALS.md), but it has a visible consequence: an album
charts on the network's data, while **which songs represent it** are
picked by ListenBrainz's public popularity. The network says what it
wants and keeps; nobody says what it actually *plays*, song by song.
`listen_album` (DESIGN-LISTEN-SIGNALS.md) proved installs will opt
in to a listening signal with the right privacy shape, but an album
bit cannot compose a track playlist.

This design adds the track-level companion, for one purpose: **the
weekly Top Tracks chart composed from the network's own listening**,
with ListenBrainz's public chart filling only the slots the network
leaves empty — the same honest arrangement Trending already uses for
albums. In v1 `listen_track` feeds Top Tracks and nothing else (the
same discipline as `listen_album` feeding only On Repeat).

## 2. Never sent, never read off the box

The album design's §2 list, unchanged, plus one addition:

Play counts · play times or time of day · individual track names or
their order · how many tracks you played in total · scrobble source
or media server · which SoulSync profile played it · anything from
a profile that keeps its own listening history · **a track you
played on only one day, however many times** (§3).

What crosses the wire is the same shape as every signal: a
MusicBrainz recording MBID and the fact that this install played it
on two or more days this week. Nothing else.

## 3. The signal

| Signal | Key | Fires when |
|---|---|---|
| `listen_track` | recording MBID | the track was played on at least **2 distinct days** during the closed report week, in SoulSync's **shared** listening pile — for at most the **50** most-played such tracks |

Binary per install per week, like every SIN signal: a track played
twice on two days and a track played two hundred times across the
week each contribute one install.

**Why 2 distinct days.** One day of plays — even five plays in that
day — is a single sitting: a party, a road trip, a kid with the
tablet, a song stuck on repeat while you cook. Two separate days
means the install came back to it, which is what a chart should
measure. It is also the privacy threshold, and the more important
reason: the one-off plays are the most identifying part of any
listening history (the odd thing played once, at an odd hour), and
under this rule they never leave the machine at all. The album
signal buys the same protection with "3 distinct tracks"; days are
the natural unit at track level, where one track on repeat is a
normal way to love a song and must not disqualify it.

**Why a recording MBID.** Playlists are made of recordings. Keying
by release group would re-aggregate plays to albums and defeat the
purpose; keying by recording is what lets the composer put the
network's own songs in the chart, in the network's order.

**Why at most 50.** Same reasoning as the album cap
(DESIGN-LISTEN-SIGNALS.md §3): a report arrives as one linkable set,
and a full list of everything someone played is a fingerprint even
without names. Fifty tracks a week is a full chart and far short of
a listening profile. When more than 50 qualify, the most played
(by plays, then distinct days) are sent.

## 4. Where the data comes from — the supply problem

Track keying has a prerequisite the album signal did not: **plays
need recording MBIDs, and today most of them do not have one.**
`listening_history` stores no MBID at all (verified in SoulSync's
schema, Dec 28, 2026). A play can only borrow an ID by joining to a
library track, and a play that matched nothing in the library is
invisible. Three supply fixes, all inside SoulSync:

1. **Retention at import.** The Last.fm and ListenBrainz importers
   store the recording MBID the source provides, in a new
   `musicbrainz_recording_id` column on `listening_history`.
   ListenBrainz listens carry recording MBIDs; Last.fm carries one
   on some tracks and none on others — stored where present. This
   is the coverage win: an imported play of a song the install does
   not own becomes countable for the first time.
2. **The library join (existing).** A play with a library track
   (`db_track_id`) borrows that track's recording MBID, the same
   join the album endpoint already walks to reach the album.
3. **Auto-match, cached per unique track.** Plays still keyless
   after (1) and (2) are resolved by the same matcher SoulSync
   already uses to auto-match playlist tracks, keyed by the unique
   track (normalised artist / title / album), never per play: each
   unique track is looked up at most once, and the answer — match
   or no-match — is cached. Matching is **conservative**: only a
   confident match is stored; a doubtful one stays unmatched rather
   than pollute a privacy-sensitive signal with a wrong ID. The
   matching runs as background enrichment, never in the endpoint's
   request path — the endpoint reads stored IDs only and never
   calls MusicBrainz.

The node then reads a new endpoint, and only when its switch is on:

```
GET /api/v1/library/listening-track-activity?since=<week start>&until=<week end>
→ { "tracks": [ { "musicbrainz_recording_id": "<uuid>",
                  "plays": 14, "distinct_days": 3 } ] }
```

- **Aggregated inside SoulSync**, over the shared listening pile
  only (`profile_id = SHARED_OWNER`), exactly like the album
  endpoint. No titles, no play rows, and no timestamps cross the
  API. The counts stay on the node: the node applies the §3
  threshold and cap and turns them into the binary signal.
- **Bounded window.** Both bounds required, at most 31 days — the
  endpoint answers "this week", never "everything ever played".
- Plays with no recording MBID from any of the three sources are
  skipped (and counted in SoulSync-side diagnostics; nothing about
  them is sent anywhere).
- A SoulSync build without the endpoint answers 404; the node then
  sends no track signals that run and flags it in diagnostics. The
  report itself never fails over this endpoint (the download and
  album-listening reads set this precedent).

## 5. Privacy layers

The album design's layers, mapped. Each is independent; each would
still help if another failed.

1. **Consent — its own switch.** *Share track listening signals
   (optional)*, **off by default**, settable on the dashboard or
   with `METASYNC_SHARE_LISTEN_TRACKS`. It is separate from
   `share_listening` on purpose: the standing rule is that new
   signal types never activate silently on existing nodes
   (DESIGN-DOWNLOAD-SIGNALS.md §7), and an install that opted in
   to album listening has not opted in to this. Off means the node
   does not even call the endpoint.
2. **Minimization at the source.** SoulSync hands the node per-track
   counts for one week, never play rows.
3. **Thresholding on the node.** At least 2 distinct days (§3). The
   one-day plays — the identifying long tail — never leave.
4. **Cap on the node.** At most 50 per report (§3), visible in the
   Payload preview before anything is sent.
5. **Cap at the pool.** The SIN backend refuses a report with more
   than 100 `listen_track` signals (`MAX_LISTEN_TRACK_SIGNALS`,
   mirroring `MAX_LISTEN_SIGNALS`). A modified node cannot upload
   a listening history in track form either.
6. **No per-install storage.** Counting is tally-on-arrival, the
   migration-0008 treatment: a report's signals become +1s on the
   running counts in `aggregate_counts` (keyed week / signal /
   MBID, so `listen_track` lands exactly where `listen_album`
   does), and the weekly claim is kept apart, holding no signals.
   No row anywhere links one install's tracks together, even
   briefly. Migration 0015 only extends the signal-type CHECK
   constraints to admit `listen_track`.
7. **k = 15.** A track appears in a published chart only when at
   least 15 opted-in installs played it that week. Below that, the
   data point does not exist publicly.

## 6. Honest limits

- **A sharper fingerprint than albums — stated plainly.** Fifty
  specific songs are more identifying than fifty albums: albums
  are broad taste shared by many installs, while a set of tracks
  reaches into the long tail where taste is nearly unique. The
  bounds are the §5 layers working together — the 2-day threshold
  removes the one-offs, the 50-cap bounds the set, k = 15 means a
  track is only ever *public* as one of at least fifteen — but the
  set still **arrives** together in one request, and the
  operator-logging caveat of DATA.md §15 applies to it unchanged.
  Anyone uncomfortable with that should leave the switch off; that
  is what it is for.
- **Self-selected population.** Track charts reflect opted-in
  installs only, like On Repeat and churn. The chart names say what
  the data is (§7); the population is stated, not hidden.
- **Matching can be wrong.** An imported MBID is the source's
  assertion, not a verification; an auto-match can pick the wrong
  recording of a song (a remaster, a re-record). The conservative
  matcher bounds this, and a wrong ID still needs 15 installs to
  agree on the *same* wrong ID before it publishes anything. Wrong
  in the tail, harmless below k, visible if it ever charts.
- **The network is small.** DESIGN-TRACK-SIGNALS.md warned that
  song-level counts publish nothing at a dozen installs, and that
  is still true: at today's size, few tracks will clear k = 15 in
  a week, and Top Tracks will stay mostly ListenBrainz for a
  while. The fill is honest about it (§7), the network share grows
  on its own as installs and opt-ins grow, and the signal ships
  now so the counts exist when the network can use them. Shipping
  the pipe before the flood is the point.
- **A permanently dead recording ID holds the chart pending.** A
  network item that never resolves (a recording MusicBrainz has
  deleted, say) keeps Top Tracks on its last good version rather
  than publishing around the gap — the same posture the album
  charts take toward an unresolvable release group. In practice a
  bogus ID must first be reported by the same 15 installs before
  it can hold anything, which makes the realistic case a shared
  wrong match (which resolves — it is a real recording, just the
  wrong one) rather than a phantom. Accepted for v1; if it ever
  bites, the fix is a dead-item rule in the composer, not a weaker
  publish discipline.
- **Randomized response remains the stronger option, not built.**
  The album design (§6) named it for exactly this widening: if
  track listening ever grows past one capped, binary, thresholded
  signal, per-report plausible deniability is the next step, at
  the cost of noisier counts and a higher effective k.

## 7. Charts

**Top Tracks** stops being a borrowed chart. Today it is
ListenBrainz's public weekly song chart republished, because SIN
collects no track-level signal (DATA.md §9). With `listen_track`
it composes like the flagship album charts:

- Network items first: the week's k-filtered `listen_track`
  counts, top 50, resolved to playlist tracks through MusicBrainz
  recording lookups (`GET /ws/2/recording/<mbid>?inc=artists+
  releases` — title, artist credit, and a release for the album
  name and cover), cached permanently in `mb_resolutions` as
  `kind: "recording"` bundles and sharing the compose pass's
  fetch budget, like every other resolution.
- At most **2 tracks per artist** across the whole chart
  (`TOP_TRACKS_PER_ARTIST`, the existing guard against one fan
  base filling a song chart), applied to network and fill items
  alike, keyed by the recording's first artist MBID, falling back
  to the artist name.
- Empty slots fill from ListenBrainz's public weekly recordings
  through the existing `topTracksFromRecordings` path, skipping
  recordings the network already placed.
- The name follows the existing sourced-name convention, with the
  base name **"Top Tracks in SoulSync"**: pure network → "Top
  Tracks in SoulSync"; mixed → "Top Tracks · SoulSync +
  ListenBrainz"; all public → "Top Tracks · from ListenBrainz"
  (today's name, unchanged). Nobody should mistake ListenBrainz's
  listening for SoulSync's — that is the convention's whole job.
- Publish discipline mirrors the album charts: a network item
  that has not resolved yet holds the chart as **pending** (the
  last good version keeps serving; the key stays in the keep
  set), while public rows never block. A pass where neither
  source yields a track publishes nothing and withdraws nothing.

`listen_track` feeds no other chart in v1. On Repeat stays
album-level on `listen_album`. Mixing track listening into
Trending or the album charts would blend a self-selected
population into whole-network rankings, which needs its own
population rule first (the reasoning of DESIGN-LISTEN-SIGNALS.md
§7, unchanged).

## 8. Vocabulary and rollout

This is SIN's **ninth** signal type. DESIGN-DOWNLOAD-SIGNALS.md
§2 capped the vocabulary at seven; DESIGN-LISTEN-SIGNALS.md §8
amended it to eight. This design amends the cap to nine, for the
same reason the cap exists: every type is a public commitment
about what leaves people's machines, and this one had its own
explicit call.

Ship order (an old backend rejects the new type; a new backend
accepts old reports):

1. **SIN backend**: deploy with migration 0015. (0014 is the
   playlist-catalog migration on its own branch; 0015 is free in
   either merge order.)
2. **SoulSync**: merge the §4 supply changes and the endpoint. A
   node on an older SoulSync gets a 404, shows "track listening
   data was not available", and sends no track signals that run.
3. **Node**: release. The switch starts off, including for nodes
   already sharing album listening.
