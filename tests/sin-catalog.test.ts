/**
 * SIN catalog tests — public playlist catalog (playlist sharing
 * phase 3): strict validation, owner-bound publish/unpublish, the
 * shared-key refusal, and search. Route behaviour is driven through
 * the shared in-memory fake DB (tests/fake-db.ts) wired in via
 * setDbResolverForTests, with real portal-token exchanges and node
 * signatures, in the style of sin-exchange.test.ts.
 * Run with: npm test
 */
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { describe, test } from "node:test";
import {
  catalogSearchText,
  MAX_CATALOG_BODY_BYTES,
  MAX_CATALOG_TRACKS,
  portalKeyHash,
  validateCatalogPublish,
} from "../src/sin/logic.ts";
import type { SinDb } from "../src/sin/db.ts";
import { FakeSinDb, type PortalRow } from "./fake-db.ts";

const SHARED_KEY = "test-shared-secret-0123456789";
const ADMIN_KEY = "test-admin-secret-0123456789";
const PEPPER = "test-pepper-0123456789abcdef";
const RAW_A = `sin_live_${"A".repeat(43)}`;
const RAW_B = `sin_live_${"B".repeat(43)}`;

/* ---------------- node + pool key material (as sin-exchange) ---------------- */

interface NodeKeys {
  privateKey: KeyObject;
  publicRaw: Buffer;
  publicB64: string;
  nodeId: string;
}

function makeNode(): NodeKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  const publicRaw = Buffer.from(jwk.x, "base64url");
  return {
    privateKey,
    publicRaw,
    publicB64: publicRaw.toString("base64url"),
    nodeId: createHash("sha256").update(publicRaw).digest("hex"),
  };
}

const poolPair = generateKeyPairSync("ed25519");
const poolPrivJwk = poolPair.privateKey.export({ format: "jwk" }) as {
  d: string;
  x: string;
};
const POOL_PRIVATE_B64 = poolPrivJwk.d;

let nonceCounter = 0;
function nextNonce(): string {
  nonceCounter += 1;
  return `nonce-${String(nonceCounter).padStart(8, "0")}-catalog`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function nodeHeaders(
  node: NodeKeys,
  method: string,
  path: string,
  body: string,
  opts: { withPublicKey?: boolean } = {},
): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = nextNonce();
  const canonical = [method, path, timestamp, nonce, sha256Hex(body)].join("\n");
  const signature = cryptoSign(
    null,
    Buffer.from(canonical, "utf8"),
    node.privateKey,
  ).toString("base64url");
  const headers: Record<string, string> = {
    "x-node-id": node.nodeId,
    "x-node-signature": signature,
    "x-node-timestamp": timestamp,
    "x-node-nonce": nonce,
  };
  if (opts.withPublicKey) headers["x-node-public-key"] = node.publicB64;
  return headers;
}

/* ---------------- fake DB rows + setup ---------------- */

function boundRow(id: string, raw: string, node: NodeKeys): PortalRow {
  return {
    id,
    userId: `user-${id}`,
    keyHash: portalKeyHash(raw, PEPPER),
    keyPrefix: raw.slice(0, 12),
    label: "test install",
    lastUsedAt: null,
    expiresAt: null,
    createdAt: new Date("2026-10-22T00:00:00Z"),
    revokedAt: null,
    boundNodeId: node.nodeId,
    boundNodePublicKey: node.publicB64,
    boundAt: new Date("2026-10-22T00:00:00Z"),
    pendingNodeId: null,
    pendingNodePublicKey: null,
    pendingRequestedAt: null,
  };
}

type App = {
  request: (p: string, i?: RequestInit) => Promise<Response> | Response;
};

async function setup() {
  process.env.SIN_INGEST_KEY = SHARED_KEY;
  process.env.SIN_ADMIN_KEY = ADMIN_KEY;
  process.env.API_KEY_PEPPER = PEPPER;
  process.env.SIN_TOKEN_PRIVATE_KEY = POOL_PRIVATE_B64;
  const nodeA = makeNode();
  const nodeB = makeNode();
  const mod = await import("../src/sin/index.ts");
  const fake = new FakeSinDb([
    boundRow("key-a", RAW_A, nodeA),
    boundRow("key-b", RAW_B, nodeB),
  ]);
  mod.setDbResolverForTests(() => fake as unknown as SinDb);
  mod.resetRateLimiterForTests();
  return { app: mod.default as App, fake, nodeA, nodeB };
}

async function exchangeForToken(app: App, key: string, node: NodeKeys) {
  const body = "";
  const res = await app.request("/v1/auth/exchange", {
    method: "POST",
    headers: {
      "x-sin-key": key,
      ...nodeHeaders(node, "POST", "/v1/auth/exchange", body, {
        withPublicKey: true,
      }),
    },
    body,
  });
  assert.equal(res.status, 200);
  const parsed = (await res.json()) as { access_token: string };
  assert.ok(parsed.access_token);
  return parsed.access_token;
}

function tokenCall(
  app: App,
  token: string,
  node: NodeKeys,
  method: string,
  path: string,
  body = "",
) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      // The public key header is required for env-key tokens (no
      // binding row exists for them) and checked against the bound
      // key for portal tokens, so send it on every token call.
      ...nodeHeaders(node, method, path, body, { withPublicKey: true }),
    },
    body: body === "" ? undefined : body,
  });
}

/* ---------------- entry fixtures ---------------- */

function entry(overrides: Record<string, unknown> = {}) {
  return {
    entry_key: "road-trip",
    name: "Road Trip Anthems",
    description: "Songs for the highway",
    owner_name: "Alice",
    server_name: "Alice's Server",
    mode: "mirror",
    share_url: "https://music.example.com/share/abc123",
    tracks: [
      { title: "Highway Song", artist: "The Wanderers", album: "Open Road", duration_ms: 213_000 },
      { title: "Quiet Town", artist: "June Caravel", album: "Small Hours" },
    ],
    ...overrides,
  };
}

interface PublicEntry {
  id: string;
  entry_key: string;
  publisher_fingerprint: string;
  name: string;
  track_count: number;
  tracks: unknown[];
  published_at: string;
  updated_at: string;
}

/* ---------------- validation ---------------- */

describe("catalog publish validation", () => {
  test("accepts a valid entry and defaults the optional text fields", () => {
    const result = validateCatalogPublish(entry());
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.tracks.length, 2);
      assert.equal(result.value.mode, "mirror");
    }
    const minimal = validateCatalogPublish({
      entry_key: "k",
      name: "N",
      owner_name: "O",
      mode: "stream",
      share_url: "https://example.com/s",
      tracks: [],
    });
    assert.equal(minimal.ok, true);
    if (minimal.ok) {
      assert.equal(minimal.value.description, "");
      assert.equal(minimal.value.server_name, "");
    }
  });

  test("rejects unknown fields at every level, including a client track_count", () => {
    assert.equal(validateCatalogPublish({ ...entry(), track_count: 2 }).ok, false);
    assert.equal(validateCatalogPublish({ ...entry(), publisher: "me" }).ok, false);
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        tracks: [{ title: "T", artist: "A", path: "/music/x.mp3" }],
      }).ok,
      false,
    );
  });

  test("rejects oversized track lists and bad track fields", () => {
    const many = Array.from({ length: MAX_CATALOG_TRACKS + 1 }, (_, i) => ({
      title: `T${i}`,
      artist: "A",
    }));
    assert.equal(validateCatalogPublish({ ...entry(), tracks: many }).ok, false);
    assert.equal(
      validateCatalogPublish({ ...entry(), tracks: [{ artist: "A" }] }).ok,
      false,
    );
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        tracks: [{ title: "T", artist: "A", duration_ms: 86_400_001 }],
      }).ok,
      false,
    );
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        tracks: [{ title: "T", artist: "A", mbid: "x".repeat(65) }],
      }).ok,
      false,
    );
  });

  test("rejects share_url with userinfo, non-http schemes, and a bad mode", () => {
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        share_url: "https://user:pass@music.example.com/share/x",
      }).ok,
      false,
    );
    assert.equal(
      validateCatalogPublish({ ...entry(), share_url: "ftp://example.com/x" }).ok,
      false,
    );
    assert.equal(
      validateCatalogPublish({ ...entry(), share_url: "not a url" }).ok,
      false,
    );
    assert.equal(validateCatalogPublish({ ...entry(), mode: "copy" }).ok, false);
  });

  test("rejects whitespace-only entry_key, name, owner_name, and track title/artist", () => {
    assert.equal(validateCatalogPublish({ ...entry(), entry_key: "   " }).ok, false);
    assert.equal(validateCatalogPublish({ ...entry(), name: "  " }).ok, false);
    assert.equal(validateCatalogPublish({ ...entry(), owner_name: "\t " }).ok, false);
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        tracks: [{ title: "   ", artist: "A" }],
      }).ok,
      false,
    );
    assert.equal(
      validateCatalogPublish({
        ...entry(),
        tracks: [{ title: "T", artist: " " }],
      }).ok,
      false,
    );
  });

  test("rejects entry_key with a slash, whitespace, or other bad charset", () => {
    for (const bad of ["a/b", "a b", "a\tb", "a?b", "a#b", "", "éclair", "x".repeat(129)]) {
      assert.equal(
        validateCatalogPublish({ ...entry(), entry_key: bad }).ok,
        false,
        `entry_key ${JSON.stringify(bad)} should be rejected`,
      );
    }
    // SoulSync's sha256 hex keys and plain slugs are compatible.
    assert.equal(
      validateCatalogPublish({ ...entry(), entry_key: "a".repeat(64) }).ok,
      true,
    );
    assert.equal(
      validateCatalogPublish({ ...entry(), entry_key: "my.list_1-x" }).ok,
      true,
    );
  });

  test("catalogSearchText covers name, owner, server, and track fields, lowercased", () => {
    const text = catalogSearchText({
      name: "Road Trip Anthems",
      owner_name: "Alice",
      server_name: "Alice's Server",
      tracks: [
        { title: "Highway Song", artist: "The Wanderers", album: "Open Road" },
      ],
    });
    for (const needle of ["road trip anthems", "alice", "alice's server", "highway song", "the wanderers", "open road"]) {
      assert.ok(text.includes(needle), `search text should include ${needle}`);
    }
  });
});

/* ---------------- routes ---------------- */

describe("catalog routes (fake db, portal tokens)", () => {
  test("publish creates (201) then updates (200) the publisher's own entry", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);

    const created = await tokenCall(
      app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify(entry()),
    );
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as PublicEntry;
    assert.equal(createdBody.entry_key, "road-trip");
    assert.equal(createdBody.publisher_fingerprint, nodeA.nodeId.slice(0, 12));
    assert.equal(createdBody.track_count, 2);
    assert.equal(fake.catalogRows.length, 1);

    const updated = await tokenCall(
      app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify(entry({ name: "Road Trip Anthems Vol. 2" })),
    );
    assert.equal(updated.status, 200);
    const updatedBody = (await updated.json()) as PublicEntry;
    assert.equal(updatedBody.id, createdBody.id);
    assert.equal(updatedBody.name, "Road Trip Anthems Vol. 2");
    assert.equal(updatedBody.published_at, createdBody.published_at);
    assert.equal(fake.catalogRows.length, 1);
  });

  test("a second publisher gets its own row and cannot modify or delete the first's", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);

    const aRes = await tokenCall(app, tokenA, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", JSON.stringify(entry()));
    assert.equal(aRes.status, 201);

    // Same entry_key, different publisher: a separate row, not an overwrite.
    const bRes = await tokenCall(app, tokenB, nodeB, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify(entry({ name: "Bob's Road Trip", owner_name: "Bob" })));
    assert.equal(bRes.status, 201);
    assert.equal(fake.catalogRows.length, 2);
    const aRow = fake.catalogRows.find((r) => r.publisherKeyId === "key-a");
    assert.equal(aRow?.name, "Road Trip Anthems");

    // B publishes an entry A never had; A's delete of it 404s and B's row stays.
    const bOnly = await tokenCall(app, tokenB, nodeB, "PUT",
      "/v1/catalog/playlists/b-only",
      JSON.stringify(entry({ entry_key: "b-only", name: "Bob Only" })));
    assert.equal(bOnly.status, 201);
    const aDelete = await tokenCall(app, tokenA, nodeA, "DELETE",
      "/v1/catalog/playlists/b-only");
    assert.equal(aDelete.status, 404);
    assert.equal(fake.catalogRows.length, 3);

    // B deletes its own road-trip row; A's survives untouched.
    const bDelete = await tokenCall(app, tokenB, nodeB, "DELETE",
      "/v1/catalog/playlists/road-trip");
    assert.equal(bDelete.status, 200);
    assert.deepEqual(await bDelete.json(), { ok: true });
    assert.equal(fake.catalogRows.length, 2);
    assert.ok(fake.catalogRows.some((r) => r.publisherKeyId === "key-a" && r.entryKey === "road-trip"));
  });

  test("unpublish of a nonexistent entry 404s; entry_key path/body mismatch 400s; no auth 401s", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);

    const missing = await tokenCall(app, token, nodeA, "DELETE",
      "/v1/catalog/playlists/never-published");
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "not_found" });

    const mismatch = await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/other-key", JSON.stringify(entry()));
    assert.equal(mismatch.status, 400);
    assert.deepEqual(await mismatch.json(), { error: "entry_key_mismatch" });

    const anon = await app.request("/v1/catalog/search?q=x");
    assert.equal(anon.status, 401);
  });

  test("the shared env key is refused publish (legacy and token) but can search", async () => {
    const { app, nodeA } = await setup();
    const body = JSON.stringify(entry());

    const legacy = await app.request("/v1/catalog/playlists/road-trip", {
      method: "PUT",
      headers: { "x-sin-key": SHARED_KEY },
      body,
    });
    assert.equal(legacy.status, 403);
    assert.deepEqual(await legacy.json(), { error: "shared_key_cannot_publish" });

    const sharedNode = makeNode();
    const sharedToken = await exchangeForToken(app, SHARED_KEY, sharedNode);
    const viaToken = await tokenCall(app, sharedToken, sharedNode, "PUT",
      "/v1/catalog/playlists/road-trip", body);
    assert.equal(viaToken.status, 403);

    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const published = await tokenCall(app, tokenA, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", body);
    assert.equal(published.status, 201);

    const search = await app.request("/v1/catalog/search?q=road", {
      headers: { "x-sin-key": SHARED_KEY },
    });
    assert.equal(search.status, 200);
    const searchBody = (await search.json()) as { total: number };
    assert.equal(searchBody.total, 1);
  });

  test("the admin key publishes under the admin identity", async () => {
    const { app, fake } = await setup();
    const res = await app.request("/v1/catalog/playlists/road-trip", {
      method: "PUT",
      headers: { "x-sin-key": ADMIN_KEY },
      body: JSON.stringify(entry()),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as PublicEntry;
    assert.equal(body.publisher_fingerprint, "admin");
    assert.equal(fake.catalogRows[0]?.publisherKeyId, "admin");
  });

  test("search matches name, owner, track title, artist, and album; freshest first", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", JSON.stringify(entry()));
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/chill",
      JSON.stringify(entry({
        entry_key: "chill",
        name: "Chill Evenings",
        owner_name: "Alice",
        tracks: [{ title: "Slow River", artist: "Fern" }],
      })));
    // Pin distinct update times so the ordering assertion is exact.
    fake.catalogRows[0]!.updatedAt = new Date("2026-12-01T00:00:00Z");
    fake.catalogRows[1]!.updatedAt = new Date("2026-12-20T00:00:00Z");

    const searchAs = async (q: string) => {
      const path = `/v1/catalog/search?q=${encodeURIComponent(q)}`;
      const res = await tokenCall(app, token, nodeA, "GET", path);
      assert.equal(res.status, 200);
      return (await res.json()) as { results: PublicEntry[]; total: number };
    };

    assert.equal((await searchAs("road trip")).total, 1); // playlist name
    assert.equal((await searchAs("alice")).total, 2); // owner name
    assert.equal((await searchAs("highway song")).total, 1); // track title
    assert.equal((await searchAs("wanderers")).total, 1); // track artist
    assert.equal((await searchAs("open road")).total, 1); // track album
    assert.equal((await searchAs("no such thing")).total, 0);

    const browse = await searchAs("");
    assert.equal(browse.total, 2);
    assert.deepEqual(
      browse.results.map((r) => r.entry_key),
      ["chill", "road-trip"],
    );
  });

  test("pagination clamps limit and offset; total counts all matches", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    for (const key of ["one", "two", "three"]) {
      const res = await tokenCall(app, token, nodeA, "PUT",
        `/v1/catalog/playlists/${key}`,
        JSON.stringify(entry({ entry_key: key, name: `List ${key}` })));
      assert.equal(res.status, 201);
    }
    const searchRaw = async (qs: string) => {
      const path = `/v1/catalog/search?${qs}`;
      const res = await tokenCall(app, token, nodeA, "GET", path);
      assert.equal(res.status, 200);
      return (await res.json()) as {
        results: PublicEntry[];
        total: number;
        limit: number;
        offset: number;
      };
    };

    const clamped = await searchRaw("limit=999&offset=-5");
    assert.equal(clamped.limit, 50);
    assert.equal(clamped.offset, 0);
    assert.equal(clamped.total, 3);
    assert.equal(clamped.results.length, 3);

    const page1 = await searchRaw("limit=2&offset=0");
    assert.equal(page1.results.length, 2);
    const page2 = await searchRaw("limit=2&offset=2");
    assert.equal(page2.results.length, 1);
    assert.notEqual(page1.results[0]?.id, page2.results[0]?.id);

    const beyond = await searchRaw("offset=99999");
    assert.equal(beyond.offset, 1000);
    assert.equal(beyond.results.length, 0);
    assert.equal(beyond.total, 3);
  });

  test("stale entries are excluded from search until republished", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const body = JSON.stringify(entry());
    const published = await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", body);
    assert.equal(published.status, 201);

    // Age the row past CATALOG_STALE_DAYS (90).
    fake.catalogRows[0]!.updatedAt = new Date(Date.now() - 100 * 86_400_000);
    const path = "/v1/catalog/search?q=road";
    const stale = await tokenCall(app, token, nodeA, "GET", path);
    assert.equal(((await stale.json()) as { total: number }).total, 0);

    const republished = await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", body);
    assert.equal(republished.status, 200);
    const fresh = await tokenCall(app, token, nodeA, "GET", path);
    assert.equal(((await fresh.json()) as { total: number }).total, 1);
  });

  test("an oversized catalog body is refused 413 before parsing", async () => {
    const { app } = await setup();
    const big = "x".repeat(MAX_CATALOG_BODY_BYTES + 1);
    const res = await app.request("/v1/catalog/playlists/road-trip", {
      method: "PUT",
      headers: { "x-sin-key": ADMIN_KEY },
      body: big,
    });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), {
      error: "payload_too_large",
      maxBytes: MAX_CATALOG_BODY_BYTES,
    });
  });

  test("a portal key rebound to a new node still updates and deletes its entries (key-only identity)", async () => {
    const { app, fake, nodeA } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const created = await tokenCall(app, tokenA, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", JSON.stringify(entry()));
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as PublicEntry;

    // Rebind key-a to a brand-new node (portal approval of a new
    // install): the publisher node id on file changes, the KEY does
    // not — and the key alone is the publisher identity.
    const nodeC = makeNode();
    const row = fake.portalRows.find((r) => r.id === "key-a")!;
    row.boundNodeId = nodeC.nodeId;
    row.boundNodePublicKey = nodeC.publicB64;
    const tokenC = await exchangeForToken(app, RAW_A, nodeC);

    const updated = await tokenCall(app, tokenC, nodeC, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify(entry({ name: "Rebound Update" })));
    assert.equal(updated.status, 200);
    const updatedBody = (await updated.json()) as PublicEntry;
    assert.equal(updatedBody.id, createdBody.id);
    assert.equal(fake.catalogRows.length, 1);

    const removed = await tokenCall(app, tokenC, nodeC, "DELETE",
      "/v1/catalog/playlists/road-trip");
    assert.equal(removed.status, 200);
    assert.equal(fake.catalogRows.length, 0);
  });

  test("two admin-token nodes share the single admin publisher (documented behavior)", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, ADMIN_KEY, nodeA);
    const tokenB = await exchangeForToken(app, ADMIN_KEY, nodeB);

    const created = await tokenCall(app, tokenA, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip", JSON.stringify(entry()));
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as PublicEntry;
    assert.equal(fake.catalogRows[0]?.publisherKeyId, "admin");

    // Node B, holding a different admin token, updates the SAME row:
    // both tokens are the one "admin" publisher identity.
    const updated = await tokenCall(app, tokenB, nodeB, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify(entry({ name: "Other Admin Node Update" })));
    assert.equal(updated.status, 200);
    assert.equal(((await updated.json()) as PublicEntry).id, createdBody.id);
    assert.equal(fake.catalogRows.length, 1);

    const removed = await tokenCall(app, tokenB, nodeB, "DELETE",
      "/v1/catalog/playlists/road-trip");
    assert.equal(removed.status, 200);
    assert.equal(fake.catalogRows.length, 0);
  });

  test("search treats % and _ in the query literally, not as wildcards", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/pct",
      JSON.stringify(entry({
        entry_key: "pct", name: "100% Real", tracks: [{ title: "a_b song", artist: "A" }],
      })));
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/plain",
      JSON.stringify(entry({
        entry_key: "plain", name: "100X Real", tracks: [{ title: "axb song", artist: "A" }],
      })));
    const searchAs = async (q: string) => {
      const path = `/v1/catalog/search?q=${encodeURIComponent(q)}`;
      const res = await tokenCall(app, token, nodeA, "GET", path);
      assert.equal(res.status, 200);
      return (await res.json()) as { results: PublicEntry[]; total: number };
    };
    // As a wildcard, % would also match "100X Real"; _ would match "axb".
    const pct = await searchAs("100%");
    assert.equal(pct.total, 1);
    assert.equal(pct.results[0]?.entry_key, "pct");
    const underscore = await searchAs("a_b");
    assert.equal(underscore.total, 1);
    assert.equal(underscore.results[0]?.entry_key, "pct");
  });

  test("search breaks updated_at ties by id desc, deterministically", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/one",
      JSON.stringify(entry({ entry_key: "one", name: "Tie One" })));
    await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/two",
      JSON.stringify(entry({ entry_key: "two", name: "Tie Two" })));
    const stamp = new Date("2026-12-15T00:00:00Z");
    for (const row of fake.catalogRows) row.updatedAt = stamp;
    const expected = [...fake.catalogRows]
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .map((r) => r.id);
    const res = await tokenCall(app, token, nodeA, "GET", "/v1/catalog/search?q=tie");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { results: PublicEntry[]; total: number };
    assert.equal(body.total, 2);
    assert.deepEqual(body.results.map((r) => r.id), expected);
  });

  test("route-level validation rejects a smuggled field with details", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const res = await tokenCall(app, token, nodeA, "PUT",
      "/v1/catalog/playlists/road-trip",
      JSON.stringify({ ...entry(), share_url: "https://u:p@example.com/x" }));
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; details: string[] };
    assert.equal(body.error, "invalid_catalog_entry");
    assert.ok(body.details.length > 0);
  });
});
