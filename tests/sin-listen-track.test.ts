/**
 * listen_track (DESIGN-LISTEN-TRACK-SIGNALS.md): report validation and
 * its pool cap, tally-on-arrival counting with no per-install rows,
 * the k gate, and the network Top Tracks chart the composer builds
 * from it — network items first, ListenBrainz's public chart filling
 * the empty slots, the sourced name saying which is which, and an
 * unresolved network recording holding the chart pending.
 * Run with: npm test
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isoWeekOf,
  K_PUBLISH_THRESHOLD,
  MAX_LISTEN_TRACK_SIGNALS,
  networkTopTrackItems,
  validateReport,
  type AggregateRow,
} from "../src/sin/logic.ts";
import { recordingBundle } from "../src/sin/mb.ts";
import { ListenBrainzCharts } from "../src/sin/public-charts.ts";
import { MbResolver } from "../src/sin/mb.ts";
import type { SinDb } from "../src/sin/db.ts";
import { FakeSinDb } from "./fake-db.ts";

const REC = (n: number) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
const ART = (n: number) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, "0")}`;
const TOKEN = "t".repeat(64);
const WEEK = "2026-W43";

describe("listen_track report validation", () => {
  const tracks = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      type: "listen_track",
      mbid: REC(i),
    }));

  test("validates, with its own tighter cap like listen_album", () => {
    assert.equal(validateReport({ week: WEEK, token: TOKEN, signals: tracks(1) }).ok, true);
    assert.equal(
      validateReport({ week: WEEK, token: TOKEN, signals: tracks(MAX_LISTEN_TRACK_SIGNALS) }).ok,
      true,
    );
    const over = validateReport({
      week: WEEK,
      token: TOKEN,
      signals: tracks(MAX_LISTEN_TRACK_SIGNALS + 1),
    });
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.errors.join(" "), /listen_track exceeds max of 100/);
  });

  test("is keyed by recording MBID", async () => {
    const { SIGNAL_MBID_KIND } = await import("../src/sin/logic.ts");
    assert.equal(SIGNAL_MBID_KIND.listen_track, "recording");
  });
});

describe("MbResolver.recording response guard", () => {
  const resolverReturning = (body: unknown) =>
    new MbResolver(
      async () => ({ ok: true, status: 200, json: async () => body }),
      async () => {},
    );

  test("a response naming a different recording is not a resolution", async () => {
    const resolver = resolverReturning({ id: REC(99), title: "Someone Else" });
    assert.equal(await resolver.recording(REC(1)), null);
  });

  test("a response with no id is not a resolution", async () => {
    const resolver = resolverReturning({ title: "Untitled" });
    assert.equal(await resolver.recording(REC(1)), null);
  });

  test("a response naming the asked recording resolves", async () => {
    const resolver = resolverReturning({
      id: REC(1),
      title: "The Song",
      "artist-credit": [{ name: "A", artist: { id: ART(1), name: "A" } }],
      releases: [],
    });
    const bundle = await resolver.recording(REC(1));
    assert.equal(bundle?.track.id, REC(1));
    assert.equal(bundle?.track.name, "The Song");
  });
});

describe("listen_track counting", () => {
  const closedWeek = () => isoWeekOf(new Date(Date.now() - 7 * 86_400_000));

  test("tally-on-arrival: aggregate_counts grows, no per-install rows anywhere", async () => {
    const mod = await import("../src/sin/index.ts");
    const fake = new FakeSinDb();
    const db = fake as unknown as SinDb;
    const week = closedWeek();
    for (let i = 0; i < 3; i += 1) {
      await mod.countReport(db, {
        week,
        token: `node-${i}`.padEnd(64, "x"),
        signals: [{ type: "listen_track", mbid: REC(1) }],
      });
    }
    assert.deepEqual(fake.countRows, [
      { week, signal: "listen_track", mbid: REC(1), nodeCount: 3 },
    ]);
    assert.equal(fake.rawRows.length, 0); // nothing per install is stored
  });

  test("below k, listen_track never reaches aggregates; at k it publishes", async () => {
    const mod = await import("../src/sin/index.ts");
    const fake = new FakeSinDb();
    const db = fake as unknown as SinDb;
    const week = closedWeek();
    const report = (i: number) => ({
      week,
      token: `node-${i}`.padEnd(64, "x"),
      signals: [{ type: "listen_track" as const, mbid: REC(1) }],
    });
    for (let i = 0; i < K_PUBLISH_THRESHOLD - 1; i += 1) await mod.countReport(db, report(i));
    await mod.aggregateOnce(db);
    assert.equal(fake.aggregateRows.length, 0);
    await mod.countReport(db, report(K_PUBLISH_THRESHOLD - 1));
    await mod.aggregateOnce(db);
    assert.deepEqual(
      fake.aggregateRows.map((r) => [r.signal, r.mbid, r.nodeCount]),
      [["listen_track", REC(1), K_PUBLISH_THRESHOLD]],
    );
  });
});

describe("networkTopTrackItems", () => {
  test("takes the week's listen_track counts, best first, capped at 50", () => {
    const rows: AggregateRow[] = Array.from({ length: 60 }, (_, i) => ({
      week: WEEK,
      signal: "listen_track" as const,
      mbid: REC(i),
      nodeCount: 100 - i,
    }));
    rows.push({ week: "2026-W42", signal: "listen_track", mbid: REC(900), nodeCount: 999 });
    rows.push({ week: WEEK, signal: "listen_album", mbid: REC(901), nodeCount: 999 });
    const items = networkTopTrackItems(rows, WEEK);
    assert.equal(items.length, 50);
    assert.equal(items[0]!.mbid, REC(0));
    assert.equal(items[0]!.nodeCount, 100);
  });
});

describe("recordingBundle", () => {
  test("maps title, artist credit, and the earliest official release", () => {
    const bundle = recordingBundle({
      id: REC(1),
      title: "Fixture Song",
      length: 201_000,
      "artist-credit": [{ name: "The Fixtures", artist: { id: ART(1), name: "The Fixtures" } }],
      releases: [
        { id: "rel-new", title: "Reissue", date: "2020-01-01", status: "Official", "release-group": { id: "rg-new" } },
        { id: "rel-old", title: "Original Album", date: "1994-03-01", status: "Official", "release-group": { id: "rg-old" } },
        { id: "rel-boot", title: "Bootleg", date: "1990-01-01", status: "Bootleg", "release-group": { id: "rg-boot" } },
      ],
    });
    assert.equal(bundle.kind, "recording");
    assert.equal(bundle.title, "Fixture Song");
    assert.equal(bundle.artistName, "The Fixtures");
    assert.equal(bundle.artistMbid, ART(1));
    assert.equal(bundle.releaseName, "Original Album");
    assert.equal(bundle.releaseMbid, "rel-old");
    assert.equal(bundle.track.id, REC(1));
    assert.equal(bundle.track.duration_ms, 201_000);
    assert.equal(bundle.track.album?.name, "Original Album");
    assert.equal(bundle.track.image_url, "https://coverartarchive.org/release-group/rg-old/front-500");
  });

  test("a recording with no releases still resolves, without an album", () => {
    const bundle = recordingBundle({ id: REC(2), title: "Loose", releases: [] });
    assert.equal(bundle.track.name, "Loose");
    assert.equal(bundle.track.album, undefined);
    assert.equal(bundle.releaseName, undefined);
  });
});

/* ------------------------------------------------------------------ */
/* Compose end to end (fake db, fake MusicBrainz, fake ListenBrainz)  */
/* ------------------------------------------------------------------ */

const closedWeek = () => isoWeekOf(new Date(Date.now() - 7 * 86_400_000));

function chartsWith(publicRecordings: unknown[]) {
  return new ListenBrainzCharts(async (url) => {
    if (url.includes("/stats/sitewide/recordings")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ payload: { recordings: publicRecordings } }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ payload: { release_groups: [], releases: [] } }) };
  });
}

function publicRow(n: number, artist: string, artistMbid?: string) {
  return {
    recording_mbid: REC(900 + n),
    track_name: `Public Hit ${n}`,
    artist_name: artist,
    ...(artistMbid ? { artist_mbids: [artistMbid] } : {}),
    release_name: "Single",
  };
}

/** A fake MbResolver whose recording() serves the given bundles by
 *  MBID (absent = unresolved: null, like a recording MusicBrainz
 *  cannot place yet). */
function fakeMb(recordings: Record<string, ReturnType<typeof recordingBundle> | null>) {
  return {
    releaseGroup: async () => null,
    artist: async () => null,
    recording: async (mbid: string) => recordings[mbid.toLowerCase()] ?? null,
  } as unknown as MbResolver;
}

function recBundle(n: number, artistN: number, artistName = `Artist ${artistN}`) {
  return recordingBundle({
    id: REC(n),
    title: `Network Song ${n}`,
    "artist-credit": [{ name: artistName, artist: { id: ART(artistN), name: artistName } }],
    releases: [
      { id: `rel-${n}`, title: `Album ${n}`, date: "2020-01-01", status: "Official", "release-group": { id: `rg-${n}` } },
    ],
  });
}

type ComposeSources = Parameters<
  (typeof import("../src/sin/index.ts"))["setComposeSourcesForTests"]
>[0];

async function composeWith(fake: FakeSinDb, sources: ComposeSources) {
  process.env.SIN_ADMIN_KEY = "test-admin-secret-0123456789";
  const mod = await import("../src/sin/index.ts");
  mod.setDbResolverForTests(() => fake as unknown as SinDb);
  mod.resetRateLimiterForTests();
  mod.setComposeSourcesForTests(sources);
  try {
    const res = await mod.default.request("/v1/compose", {
      method: "POST",
      headers: { "x-sin-key": "test-admin-secret-0123456789" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { published: string[]; pending: Record<string, number> };
  } finally {
    mod.setComposeSourcesForTests();
    mod.setDbResolverForTests(null);
  }
}

function seedListens(fake: FakeSinDb, entries: [number, number][]) {
  const week = closedWeek();
  for (const [n, count] of entries) {
    fake.countRows.push({ week, signal: "listen_track", mbid: REC(n), nodeCount: count });
  }
}

describe("compose: network Top Tracks", () => {
  test("publishes a pure-network chart with the pure-network name, network order first", async () => {
    const fake = new FakeSinDb();
    seedListens(fake, [[1, 30], [2, 25], [3, 20]]);
    const body = await composeWith(fake, {
      charts: chartsWith([]),
      mb: fakeMb({ [REC(1)]: recBundle(1, 1), [REC(2)]: recBundle(2, 2), [REC(3)]: recBundle(3, 3) }),
    });
    assert.ok(body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    assert.equal(top.name, "Top Tracks in SoulSync");
    assert.deepEqual(
      top.tracks.map((t) => (t as { id: string }).id),
      [REC(1), REC(2), REC(3)],
    );
  });

  test("mixed chart: network items rank first, public fill takes the rest, name says mixed", async () => {
    const fake = new FakeSinDb();
    seedListens(fake, [[1, 30]]);
    const body = await composeWith(fake, {
      // The public chart even contains the network's own recording:
      // it must not appear twice.
      charts: chartsWith([
        { recording_mbid: REC(1), track_name: "Network Song 1 (public row)", artist_name: "Artist 1", artist_mbids: [ART(1)], release_name: "Single" },
        publicRow(1, "Other"),
        publicRow(2, "Third"),
      ]),
      mb: fakeMb({ [REC(1)]: recBundle(1, 1) }),
    });
    assert.ok(body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    assert.equal(top.name, "Top Tracks · SoulSync + ListenBrainz");
    assert.deepEqual(
      top.tracks.map((t) => (t as { id: string }).id),
      [REC(1), REC(901), REC(902)],
    );
    assert.equal((top.tracks[0] as { name: string }).name, "Network Song 1"); // the network's resolution, not the public row
  });

  test("an unresolved network recording holds the chart pending; the last good version keeps serving", async () => {
    const fake = new FakeSinDb();
    const week = closedWeek();
    fake.playlistRows.push({
      week, key: "top-tracks", name: "Top Tracks · from ListenBrainz",
      tracks: [{ id: REC(901) }], publishedAt: new Date(),
    });
    seedListens(fake, [[1, 30], [2, 25]]);
    const body = await composeWith(fake, {
      charts: chartsWith([publicRow(1, "Other")]),
      mb: fakeMb({ [REC(1)]: recBundle(1, 1) }), // REC(2) never resolves
    });
    assert.equal(body.pending["top-tracks"], 1);
    assert.ok(!body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    assert.equal(top.name, "Top Tracks · from ListenBrainz"); // untouched, not withdrawn, not half-built
  });

  test("the per-artist cap counts every key an item carries, so one artist cannot split it", async () => {
    const fake = new FakeSinDb();
    seedListens(fake, [[1, 40], [2, 35], [3, 30], [4, 25], [5, 22], [6, 20]]);
    const nameOnly = (n: number) =>
      recordingBundle({
        id: REC(n),
        title: `Network Song ${n}`,
        "artist-credit": [{ name: "Same Name" }], // no artist MBID: keyed by name alone
        releases: [],
      });
    const body = await composeWith(fake, {
      charts: chartsWith([]),
      mb: fakeMb({
        [REC(1)]: recBundle(1, 7, "Same Name"),
        [REC(2)]: recBundle(2, 7, "Same Name"),
        [REC(3)]: recBundle(3, 7, "Same Name"),
        [REC(4)]: nameOnly(4),
        [REC(5)]: nameOnly(5),
        [REC(6)]: nameOnly(6),
      }),
    });
    assert.ok(body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    // REC(1) and REC(2) spend against BOTH the artist-MBID key and the
    // name key, so the cap of 2 is already spent for "Same Name" in
    // either namespace: REC(3) is blocked by the MBID key and REC(4-6)
    // by the name key, even though all six name one artist.
    assert.deepEqual(
      top.tracks.map((t) => (t as { id: string }).id),
      [REC(1), REC(2)],
    );
  });

  test("a network artist's spend also caps the public fill for that artist", async () => {
    const fake = new FakeSinDb();
    seedListens(fake, [[1, 40], [2, 35]]);
    const body = await composeWith(fake, {
      charts: chartsWith([
        publicRow(1, "Same Name"), // no artist MBID on the public side
        publicRow(2, "Same Name"),
        publicRow(3, "Other Artist"),
      ]),
      mb: fakeMb({
        [REC(1)]: recBundle(1, 7, "Same Name"),
        [REC(2)]: recBundle(2, 7, "Same Name"),
      }),
    });
    assert.ok(body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    // The two network tracks spend the name key for "Same Name", so
    // neither public row for that artist gets in; the other artist's
    // public row fills as usual.
    assert.deepEqual(
      top.tracks.map((t) => (t as { id: string }).id),
      [REC(1), REC(2), REC(903)],
    );
  });

  test("a week with no listen_track aggregates keeps the exact old public chart", async () => {
    const fake = new FakeSinDb();
    const body = await composeWith(fake, {
      charts: chartsWith([publicRow(1, "A"), publicRow(2, "B")]),
      mb: fakeMb({}),
    });
    assert.ok(body.published.includes("top-tracks"));
    const top = fake.playlistRows.find((p) => p.key === "top-tracks")!;
    assert.equal(top.name, "Top Tracks · from ListenBrainz");
    assert.deepEqual(
      top.tracks.map((t) => (t as { id: string }).id),
      [REC(901), REC(902)],
    );
  });
});
