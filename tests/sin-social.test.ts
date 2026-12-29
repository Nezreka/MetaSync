/**
 * SIN social tests — MetaSync Social v2: profiles, owner proof,
 * reclaim, presence gating, visibility, friendships, baselines.
 * Driven through the fake DB like sin-catalog.test.ts.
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
  portalKeyHash,
  SOCIAL_ACCENTS,
  SOCIAL_TEMPLATES,
  validateSocialProfilePublish,
} from "../src/sin/logic.ts";
import type { SinDb } from "../src/sin/db.ts";
import { FakeSinDb, type PortalRow } from "./fake-db.ts";

const SHARED_KEY = "test-shared-secret-0123456789";
const ADMIN_KEY = "test-admin-secret-0123456789";
const PEPPER = "test-pepper-0123456789abcdef";
const RAW_A = `sin_live_${"A".repeat(43)}`;
const RAW_B = `sin_live_${"B".repeat(43)}`;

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
interface OwnerKeys { privateKey: KeyObject; publicB64: string }
function makeOwner(): OwnerKeys {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { privateKey, publicB64: Buffer.from(jwk.x, "base64url").toString("base64url") };
}

const poolPair = generateKeyPairSync("ed25519");
const poolPrivJwk = poolPair.privateKey.export({ format: "jwk" }) as { d: string; x: string };
const POOL_PRIVATE_B64 = poolPrivJwk.d;

let nonceCounter = 0;
function nextNonce(): string {
  nonceCounter += 1;
  return `nonce-${String(nonceCounter).padStart(8, "0")}-social`;
}
function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
function nodeHeaders(node: NodeKeys, method: string, path: string, body: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = nextNonce();
  const canonical = [method, path, timestamp, nonce, sha256Hex(body)].join("\n");
  const signature = cryptoSign(null, Buffer.from(canonical, "utf8"), node.privateKey).toString("base64url");
  return {
    "x-node-id": node.nodeId,
    "x-node-signature": signature,
    "x-node-timestamp": timestamp,
    "x-node-nonce": nonce,
    "x-node-public-key": node.publicB64,
  };
}
function boundRow(id: string, raw: string, node: NodeKeys): PortalRow {
  return {
    id, userId: `user-${id}`, keyHash: portalKeyHash(raw, PEPPER), keyPrefix: raw.slice(0, 12),
    label: "test install", lastUsedAt: null, expiresAt: null,
    createdAt: new Date("2026-10-22T00:00:00Z"), revokedAt: null,
    boundNodeId: node.nodeId, boundNodePublicKey: node.publicB64, boundAt: new Date("2026-10-22T00:00:00Z"),
    pendingNodeId: null, pendingNodePublicKey: null, pendingRequestedAt: null,
  };
}
type App = { request: (p: string, i?: RequestInit) => Promise<Response> | Response };

async function setup() {
  process.env.SIN_INGEST_KEY = SHARED_KEY;
  process.env.SIN_ADMIN_KEY = ADMIN_KEY;
  process.env.API_KEY_PEPPER = PEPPER;
  process.env.SIN_TOKEN_PRIVATE_KEY = POOL_PRIVATE_B64;
  const nodeA = makeNode();
  const nodeB = makeNode();
  const mod = await import("../src/sin/index.ts");
  const fake = new FakeSinDb([boundRow("key-a", RAW_A, nodeA), boundRow("key-b", RAW_B, nodeB)]);
  mod.setDbResolverForTests(() => fake as unknown as SinDb);
  mod.resetRateLimiterForTests();
  return { app: mod.default as App, fake, nodeA, nodeB, mod };
}
async function exchangeForToken(app: App, key: string, node: NodeKeys) {
  const body = "";
  const res = await app.request("/v1/auth/exchange", {
    method: "POST",
    headers: { "x-sin-key": key, ...nodeHeaders(node, "POST", "/v1/auth/exchange", body) },
    body,
  });
  assert.equal(res.status, 200);
  const parsed = (await res.json()) as { access_token: string };
  return parsed.access_token;
}
function tokenCall(app: App, token: string, node: NodeKeys, method: string, path: string, body = "") {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...nodeHeaders(node, method, path, body) },
    body: body === "" ? undefined : body,
  });
}

function profileBody(owner: OwnerKeys, profileKey: string, overrides: Record<string, unknown> = {}, withProof = true) {
  const handle = (overrides.handle as string | undefined) ?? `user-${profileKey}`.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = cryptoSign(null, Buffer.from(`create:${profileKey}:${String(handle).toLowerCase()}:${timestamp}`, "utf8"), owner.privateKey).toString("base64url");
  return {
    handle,
    display_name: `Display ${profileKey}`,
    visibility: "public",
    owner_public_key: owner.publicB64,
    stats_snapshot: { period_30d: { minutes: 120, play_count: 10, top_artists: [{ name: "Artist One", play_count: 5 }] } },
    ...(withProof ? { owner_proof: { timestamp, signature: sig } } : {}),
    ...overrides,
  };
}

async function createProfile(app: App, token: string, node: NodeKeys, profileKey: string, owner: OwnerKeys, overrides: Record<string, unknown> = {}) {
  const body = JSON.stringify(profileBody(owner, profileKey, overrides));
  const res = await tokenCall(app, token, node, "PUT", `/v1/social/profiles/${profileKey}`, body);
  return res;
}
async function mustCreate(app: App, token: string, node: NodeKeys, profileKey: string, owner: OwnerKeys, overrides: Record<string, unknown> = {}) {
  const res = await createProfile(app, token, node, profileKey, owner, overrides);
  assert.equal(res.status, 201, `create ${profileKey}: ${await res.clone().text()}`);
  return (await res.json()) as Record<string, unknown>;
}

/* ---------------- validation (unit) ---------------- */

describe("social profile validation", () => {
  test("handle rules: pattern, consecutive separators, reserved, case-normalized", () => {
    const owner = makeOwner();
    const base = (h: string) => validateSocialProfilePublish({ handle: h, display_name: "X", owner_public_key: owner.publicB64 });
    assert.equal(base("good_handle-1").ok, true);
    assert.equal(base("ab").ok, false);
    assert.equal(base("a..b").ok, false);
    assert.equal(base("a--b").ok, false);
    assert.equal(base("admin").ok, false);
    assert.equal(base("SoulSync").ok, false); // reserved after lowercase
    const upper = base("MixedCase");
    assert.equal(upper.ok, true);
    if (upper.ok) assert.equal(upper.value.handle, "mixedcase");
    // show_now_playing defaults FALSE (v2)
    if (upper.ok) assert.equal(upper.value.show_now_playing, false);
  });

  test("owner_public_key must decode to exactly 32 bytes; unknown fields rejected", () => {
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: "AAAA" }).ok, false);
    const owner = makeOwner();
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, bogus: 1 }).ok, false);
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, stats_snapshot: { nope: 1 } }).ok, false);
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, stats_snapshot: { period_30d: { top_tracks: Array.from({ length: 101 }, () => ({ title: "t", artist: "a", play_count: 1 })) } } }).ok, false);
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, playlist_entry_keys: Array.from({ length: 26 }, (_, i) => `k${i}`) }).ok, false);
  });

  test("avatar must be webp data URL decoding to <=24KB", () => {
    const owner = makeOwner();
    const small = `data:image/webp;base64,${Buffer.from("tinywebp").toString("base64")}`;
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, avatar_data_url: small }).ok, true);
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, avatar_data_url: "data:image/png;base64,AAAA" }).ok, false);
    const big = `data:image/webp;base64,${Buffer.alloc(25 * 1024).toString("base64")}`;
    assert.equal(validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64, avatar_data_url: big }).ok, false);
  });
});

/* ---------------- profile routes ---------------- */

describe("social profile looks", () => {
  const publish = (more: Record<string, unknown>) =>
    validateSocialProfilePublish({ handle: "looker", display_name: "X", owner_public_key: makeOwner().publicB64, ...more });

  test("only names from the lists; absent is not the same as null", () => {
    for (const template_id of SOCIAL_TEMPLATES) for (const accent of [...SOCIAL_ACCENTS, null]) {
      const r = publish({ template_id, accent });
      assert.ok(r.ok);
      assert.deepEqual([r.value.template_id, r.value.accent], [template_id, accent]);
    }
    // absent keys stay undefined, so an update can tell "an older
    // SoulSync that sent neither" apart from "clear the look"
    const plain = publish({});
    assert.ok(plain.ok);
    assert.deepEqual([plain.value.template_id, plain.value.accent], [undefined, undefined]);
    const cleared = publish({ template_id: null, accent: null });
    assert.ok(cleared.ok);
    assert.deepEqual([cleared.value.template_id, cleared.value.accent], [null, null]);
    for (const bad of [{ template_id: "rainbow" }, { template_id: "" }, { template_id: ["paper"] }, { template_id: "Midnight" },
      { accent: "#ff0000" }, { accent: "url(//e.x)" }, { accent: 7 }]) {
      const r = publish(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      // SoulSync looks for these words to send the profile without its look
      assert.match((r as { errors: string[] }).errors.join(), /^(template_id|accent) must be one of: /);
    }
  });

  test("kept, changed, taken back, and shown to everybody who sees the profile", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const tB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    const made = await mustCreate(app, tA, nodeA, "look", owner, { handle: "dressed", template_id: "paper", accent: "red" });
    assert.deepEqual([made.template_id, made.accent], ["paper", "red"]);
    const see = async () => (await (await tokenCall(app, tB, nodeB, "GET", "/v1/social/profiles/by-handle/dressed")).json()) as Record<string, unknown>;
    let seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["paper", "red"]);
    assert.match(String(seen.joined), /^\d{4}-\d{2}$/);
    assert.equal("created_at" in seen, false);

    // a publish without them (an older SoulSync) keeps the look it cannot see
    const again = JSON.stringify(profileBody(owner, "look", { handle: "dressed" }, false));
    assert.equal((await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/look", again)).status, 200);
    seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["paper", "red"]);
    // ... and a second publish without them keeps it too
    assert.equal((await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/look", again)).status, 200);
    seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["paper", "red"]);

    // a publish that names a different look replaces it
    const changed = JSON.stringify(profileBody(owner, "look", { handle: "dressed", template_id: "mono", accent: "blue" }, false));
    assert.equal((await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/look", changed)).status, 200);
    seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["mono", "blue"]);

    // explicit nulls take the look back to the default
    const cleared = JSON.stringify(profileBody(owner, "look", { handle: "dressed", template_id: null, accent: null }, false));
    assert.equal((await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/look", cleared)).status, 200);
    seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["midnight", null]);

    // a name this version doesn't know, whatever put it there
    const row = fake.socialProfileRows.find((r) => r.handle === "dressed")!;
    row.templateId = "from_the_future"; row.accent = "<b>";
    seen = await see();
    assert.deepEqual([seen.template_id, seen.accent], ["midnight", null]);
  });
});

describe("social profile routes", () => {
  test("create requires owner proof; bad signature rejected; update works; mismatch 409", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const owner = makeOwner();

    const noProof = await tokenCall(app, token, nodeA, "PUT", "/v1/social/profiles/p1",
      JSON.stringify(profileBody(owner, "p1", {}, false)));
    assert.equal(noProof.status, 400);

    const badOwner = makeOwner();
    const badBody = profileBody(owner, "p1");
    (badBody as Record<string, unknown>).owner_proof = {
      timestamp: Math.floor(Date.now() / 1000),
      signature: cryptoSign(null, Buffer.from("create:p1:wrong:1", "utf8"), badOwner.privateKey).toString("base64url"),
    };
    const bad = await tokenCall(app, token, nodeA, "PUT", "/v1/social/profiles/p1", JSON.stringify(badBody));
    assert.equal(bad.status, 403);

    const created = await mustCreate(app, token, nodeA, "p1", owner, { handle: "FirstUser" });
    assert.equal(created.handle, "firstuser");
    assert.ok(typeof created.friend_code === "string" && (created.friend_code as string).startsWith("SS-"));
    assert.equal(created.owner_public_key, owner.publicB64);

    // Case-insensitive handle lookup
    const lookup = await tokenCall(app, token, nodeA, "GET", "/v1/social/profiles/by-handle/FIRSTUSER");
    assert.equal(lookup.status, 200);

    // Update with a different owner key -> 409
    const other = makeOwner();
    const upd = await tokenCall(app, token, nodeA, "PUT", "/v1/social/profiles/p1",
      JSON.stringify(profileBody(other, "p1", { handle: "firstuser" }, false)));
    assert.equal(upd.status, 409);
    assert.equal(((await upd.json()) as { error: string }).error, "owner_key_mismatch");

    // Legit update (no proof needed) -> 200
    const okUpd = await tokenCall(app, token, nodeA, "PUT", "/v1/social/profiles/p1",
      JSON.stringify(profileBody(owner, "p1", { handle: "firstuser", display_name: "Renamed" }, false)));
    assert.equal(okUpd.status, 200);
    assert.equal(((await okUpd.json()) as { display_name: string }).display_name, "Renamed");
  });

  test("shared key cannot publish a profile", async () => {
    const { app } = await setup();
    const owner = makeOwner();
    const res = await app.request("/v1/social/profiles/p1", {
      method: "PUT", headers: { "x-sin-key": SHARED_KEY }, body: JSON.stringify(profileBody(owner, "p1")),
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { error: string }).error, "shared_key_cannot_publish");
  });

  test("handle hold: delete reserves handle for the same owner only (90d)", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const ownerA = makeOwner();
    const ownerB = makeOwner();
    await mustCreate(app, tokenA, nodeA, "h1", ownerA, { handle: "heldhandle" });
    const del = await tokenCall(app, tokenA, nodeA, "DELETE", "/v1/social/profiles/h1");
    assert.equal(del.status, 200);

    const otherTry = await createProfile(app, tokenB, nodeB, "h2", ownerB, { handle: "heldhandle" });
    assert.equal(otherTry.status, 409);
    assert.equal(((await otherTry.json()) as { error: string }).error, "handle_held");

    const ownTry = await createProfile(app, tokenA, nodeA, "h3", ownerA, { handle: "heldhandle" });
    assert.equal(ownTry.status, 201);
  });

  test("profile cap: concurrent creates beyond 10 -> exactly 10 succeed", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) => createProfile(app, token, nodeA, `cap-${i}`, makeOwner(), { handle: `capuser${i}` })),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 10);
    assert.equal(statuses.filter((s) => s === 403).length, 5);
    assert.equal(fake.socialProfileRows.length, 10);
  });

  test("cross-publisher isolation on mutations", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const ownerA = makeOwner();
    await mustCreate(app, tokenA, nodeA, "iso1", ownerA, { handle: "isoone", show_now_playing: true });

    const del = await tokenCall(app, tokenB, nodeB, "DELETE", "/v1/social/profiles/iso1");
    assert.equal(del.status, 404);
    const rot = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/profiles/iso1/rotate-code");
    assert.equal(rot.status, 404);
    const pres = await tokenCall(app, tokenB, nodeB, "PUT", "/v1/social/profiles/iso1/presence",
      JSON.stringify({ track_title: "T", artist_name: "A" }));
    assert.equal(pres.status, 404);
    assert.equal(fake.socialProfileRows.length, 1);
    assert.equal(fake.socialProfileRows[0]?.handle, "isoone");
  });

  test("rotate-code changes the friend code", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const owner = makeOwner();
    const created = await mustCreate(app, token, nodeA, "r1", owner, { handle: "rotator" });
    const rotated = await tokenCall(app, token, nodeA, "POST", "/v1/social/profiles/r1/rotate-code");
    assert.equal(rotated.status, 200);
    const body = (await rotated.json()) as { friend_code: string };
    assert.notEqual(body.friend_code, created.friend_code);
    const byOld = await tokenCall(app, token, nodeA, "GET", `/v1/social/profiles/by-code/${created.friend_code as string}`);
    assert.equal(byOld.status, 404);
    const byNew = await tokenCall(app, token, nodeA, "GET", `/v1/social/profiles/by-code/${body.friend_code.toLowerCase()}`);
    assert.equal(byNew.status, 200);
  });
});

/* ---------------- reclaim ---------------- */

describe("social reclaim", () => {
  test("full flow: move under a new portal key, friendship intact; replay/bad sig/stale rejected", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    const owner2 = makeOwner();
    const p1 = await mustCreate(app, tokenA, nodeA, "oldkey", owner, { handle: "reclaimer" });
    await mustCreate(app, tokenB, nodeB, "friend1", owner2, { handle: "reclaimfriend" });
    // friendship p1 -> friend1, accepted by friend1
    const req = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "oldkey", target_handle: "reclaimfriend" }));
    assert.equal(req.status, 201);
    const reqBody = (await req.json()) as { friendship_id: string };
    const acc = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "friend1", friendship_id: reqBody.friendship_id, action: "accept" }));
    assert.equal(acc.status, 200);

    const profileId = p1.id as string;
    const doReclaim = async (nonce: string, signKey: KeyObject, tsOffset = 0, newKey = "newkey") => {
      const timestamp = Math.floor(Date.now() / 1000) + tsOffset;
      const signature = cryptoSign(null, Buffer.from(`reclaim:${profileId}:${newKey}:${timestamp}:${nonce}`, "utf8"), signKey).toString("base64url");
      return tokenCall(app, tokenB, nodeB, "POST", "/v1/social/profiles/reclaim",
        JSON.stringify({ profile_id: profileId, owner_public_key: owner.publicB64, new_profile_key: newKey, timestamp, nonce, signature }));
    };

    // stale timestamp
    const stale = await doReclaim("nonce-stale-001", owner.privateKey, -1000);
    assert.equal(stale.status, 400);
    // bad signature (different key signs)
    const badSig = await doReclaim("nonce-badsig-01", owner2.privateKey);
    assert.equal(badSig.status, 403);
    assert.equal(((await badSig.json()) as { error: string }).error, "invalid_signature");
    // good reclaim under key B
    const good = await doReclaim("nonce-good-0001", owner.privateKey);
    assert.equal(good.status, 200, await good.clone().text());
    const moved = (await good.json()) as { profile_key: string; handle: string };
    assert.equal(moved.profile_key, "newkey");
    assert.equal(moved.handle, "reclaimer");
    const row = fake.socialProfileRows.find((r) => r.id === profileId);
    assert.equal(row?.publisherKeyId, "key-b");
    // friendship intact
    assert.equal(fake.socialFriendshipRows.length, 1);
    assert.equal(fake.socialFriendshipRows[0]?.status, "accepted");
    // replay of the same nonce -> 409
    const replay = await doReclaim("nonce-good-0001", owner.privateKey, 0, "anotherkey");
    assert.equal(replay.status, 409);
    assert.equal(((await replay.json()) as { error: string }).error, "replay_detected");
    // editable under B with the new key; no longer under A
    const updB = await tokenCall(app, tokenB, nodeB, "PUT", "/v1/social/profiles/newkey",
      JSON.stringify(profileBody(owner, "newkey", { handle: "reclaimer", display_name: "Moved" }, false)));
    assert.equal(updB.status, 200);
    const delA = await tokenCall(app, tokenA, nodeA, "DELETE", "/v1/social/profiles/newkey");
    assert.equal(delA.status, 404);
    // unknown profile id -> 404
    const ghost = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/profiles/reclaim",
      JSON.stringify({ profile_id: "nope", owner_public_key: owner.publicB64, new_profile_key: "x1", timestamp: Math.floor(Date.now() / 1000), nonce: "nonce-ghost-001", signature: Buffer.alloc(64).toString("base64url") }));
    assert.equal(ghost.status, 404);
  });
});

/* ---------------- presence + visibility ---------------- */

describe("social presence and visibility", () => {
  test("presence 409 when disabled; toggle-off deletes the row; stale presence omitted", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    // show_now_playing defaults false
    await mustCreate(app, tokenA, nodeA, "np1", owner, { handle: "npuser" });
    const disabled = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/np1/presence",
      JSON.stringify({ track_title: "Song", artist_name: "Band" }));
    assert.equal(disabled.status, 409);
    assert.equal(((await disabled.json()) as { error: string }).error, "presence_disabled");

    // enable, push presence, see it fresh via by-handle
    const enable = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/np1",
      JSON.stringify(profileBody(owner, "np1", { handle: "npuser", show_now_playing: true }, false)));
    assert.equal(enable.status, 200);
    const push = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/np1/presence",
      JSON.stringify({ track_title: "Song", artist_name: "Band" }));
    assert.equal(push.status, 200);
    assert.equal(fake.socialPresenceRows.length, 1);
    const seen = await tokenCall(app, tokenB, nodeB, "GET", "/v1/social/profiles/by-handle/npuser");
    assert.equal(seen.status, 200);
    assert.equal(((await seen.json()) as { presence?: { track_title: string } }).presence?.track_title, "Song");

    // stale presence is omitted
    fake.socialPresenceRows[0]!.updatedAt = new Date(Date.now() - 600_000);
    const staleSeen = await tokenCall(app, tokenB, nodeB, "GET", "/v1/social/profiles/by-handle/npuser");
    assert.equal(((await staleSeen.json()) as { presence?: unknown }).presence, undefined);

    // toggle off deletes the row in the same update
    const push2 = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/np1/presence",
      JSON.stringify({ track_title: "Song2", artist_name: "Band" }));
    assert.equal(push2.status, 200);
    assert.equal(fake.socialPresenceRows.length, 1);
    const off = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/np1",
      JSON.stringify(profileBody(owner, "np1", { handle: "npuser", show_now_playing: false }, false)));
    assert.equal(off.status, 200);
    assert.equal(fake.socialPresenceRows.length, 0);
  });

  test("visibility matrix: public vs code_only vs friends_only, stranger vs friend", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    await mustCreate(app, tokenA, nodeA, "vpub", makeOwner(), { handle: "vispub", visibility: "public" });
    await mustCreate(app, tokenA, nodeA, "vcode", makeOwner(), { handle: "viscode", visibility: "code_only" });
    const vfriend = await mustCreate(app, tokenA, nodeA, "vfriend", makeOwner(), { handle: "visfriend", visibility: "friends_only" });
    const viewer = makeOwner();
    await mustCreate(app, tokenB, nodeB, "viewer1", viewer, { handle: "theviewer" });

    const get = async (h: string, asKey = "") => {
      const path = `/v1/social/profiles/by-handle/${h}${asKey ? `?as_profile_key=${asKey}` : ""}`;
      return tokenCall(app, tokenB, nodeB, "GET", path);
    };
    const pub = await get("vispub", "viewer1");
    assert.equal(pub.status, 200);
    assert.ok(((await pub.json()) as { stats_snapshot?: unknown }).stats_snapshot);
    const code = await get("viscode", "viewer1");
    assert.equal(code.status, 200);
    const codeBody = (await code.json()) as Record<string, unknown>;
    assert.equal(codeBody.stats_snapshot, undefined);
    assert.equal(codeBody.friend_code, undefined);
    assert.equal(codeBody.owner_public_key, undefined);
    const fo = await get("visfriend", "viewer1");
    assert.equal(fo.status, 404);

    // befriend visfriend: by-handle requests to a friends_only profile
    // 404 by design (no existence oracle) — the friend CODE is the door.
    const byHandle = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "viewer1", target_handle: "visfriend" }));
    assert.equal(byHandle.status, 404);
    const req = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "viewer1", target_code: vfriend.friend_code }));
    assert.equal(req.status, 201);
    const fid = ((await req.json()) as { friendship_id: string }).friendship_id;
    const acc = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "vfriend", friendship_id: fid, action: "accept" }));
    assert.equal(acc.status, 200);
    const foFriend = await get("visfriend", "viewer1");
    assert.equal(foFriend.status, 200);
    assert.ok(((await foFriend.json()) as { stats_snapshot?: unknown }).stats_snapshot);
  });
});

/* ---------------- friendships ---------------- */

describe("social friendships", () => {
  async function twoProfiles() {
    const ctx = await setup();
    const tokenA = await exchangeForToken(ctx.app, RAW_A, ctx.nodeA);
    const tokenB = await exchangeForToken(ctx.app, RAW_B, ctx.nodeB);
    await mustCreate(ctx.app, tokenA, ctx.nodeA, "fa", makeOwner(), { handle: "frienda" });
    await mustCreate(ctx.app, tokenB, ctx.nodeB, "fb", makeOwner(), { handle: "friendb" });
    return { ...ctx, tokenA, tokenB };
  }
  const request = (app: App, token: string, node: NodeKeys, from: string, handle: string) =>
    tokenCall(app, token, node, "POST", "/v1/social/friends/request", JSON.stringify({ profile_key: from, target_handle: handle }));
  const respond = (app: App, token: string, node: NodeKeys, key: string, fid: string, action: string) =>
    tokenCall(app, token, node, "POST", "/v1/social/friends/respond", JSON.stringify({ profile_key: key, friendship_id: fid, action }));

  test("reciprocal request auto-accepts; self-request 400; lists reflect state", async () => {
    const { app, nodeA, nodeB, tokenA, tokenB } = await twoProfiles();
    const self = await request(app, tokenA, nodeA, "fa", "frienda");
    assert.equal(self.status, 400);
    const r1 = await request(app, tokenA, nodeA, "fa", "friendb");
    assert.equal(r1.status, 201);
    // idempotent same-direction repeat
    const r1b = await request(app, tokenA, nodeA, "fa", "friendb");
    assert.equal(r1b.status, 200);
    // reciprocal -> auto-accept
    const r2 = await request(app, tokenB, nodeB, "fb", "frienda");
    assert.equal(r2.status, 200);
    assert.equal(((await r2.json()) as { status: string }).status, "accepted");
    const list = await tokenCall(app, tokenA, nodeA, "GET", "/v1/social/friends?profile_key=fa");
    const listBody = (await list.json()) as { friends: unknown[]; incoming: unknown[]; outgoing: unknown[] };
    assert.equal(listBody.friends.length, 1);
    assert.equal(listBody.incoming.length, 0);
    // unfriend
    const fidRows = await tokenCall(app, tokenA, nodeA, "GET", "/v1/social/friends?profile_key=fa");
    assert.equal(fidRows.status, 200);
  });

  test("decline deletes; cancel deletes; block prevents re-request; unblock by blocker only", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB } = await twoProfiles();
    // decline
    const r1 = await request(app, tokenA, nodeA, "fa", "friendb");
    const fid1 = ((await r1.json()) as { friendship_id: string }).friendship_id;
    const dec = await respond(app, tokenB, nodeB, "fb", fid1, "decline");
    assert.equal(dec.status, 200);
    assert.equal(fake.socialFriendshipRows.length, 0);
    // cancel outgoing
    const r2 = await request(app, tokenA, nodeA, "fa", "friendb");
    const fid2 = ((await r2.json()) as { friendship_id: string }).friendship_id;
    const cancel = await tokenCall(app, tokenA, nodeA, "DELETE", `/v1/social/friends/${fid2}?profile_key=fa`);
    assert.equal(cancel.status, 200);
    assert.equal(fake.socialFriendshipRows.length, 0);
    // block by recipient
    const r3 = await request(app, tokenA, nodeA, "fa", "friendb");
    const fid3 = ((await r3.json()) as { friendship_id: string }).friendship_id;
    const blk = await respond(app, tokenB, nodeB, "fb", fid3, "block");
    assert.equal(blk.status, 200);
    assert.equal(((await blk.json()) as { status: string }).status, "blocked");
    const reReq = await request(app, tokenA, nodeA, "fa", "friendb");
    assert.equal(reReq.status, 403);
    assert.equal(((await reReq.json()) as { error: string }).error, "blocked");
    // non-blocker cannot remove the block
    const tryDel = await tokenCall(app, tokenA, nodeA, "DELETE", `/v1/social/friends/${fid3}?profile_key=fa`);
    assert.equal(tryDel.status, 403);
    // blocker unblocks
    const unblk = await tokenCall(app, tokenB, nodeB, "DELETE", `/v1/social/friends/${fid3}?profile_key=fb`);
    assert.equal(unblk.status, 200);
    assert.equal(fake.socialFriendshipRows.length, 0);
    const r4 = await request(app, tokenA, nodeA, "fa", "friendb");
    assert.equal(r4.status, 201);
  });

  test("cascade delete removes friendships and presence", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB } = await twoProfiles();
    const r = await request(app, tokenA, nodeA, "fa", "friendb");
    const fid = ((await r.json()) as { friendship_id: string }).friendship_id;
    await respond(app, tokenB, nodeB, "fb", fid, "accept");
    assert.equal(fake.socialFriendshipRows.length, 1);
    const del = await tokenCall(app, tokenA, nodeA, "DELETE", "/v1/social/profiles/fa");
    assert.equal(del.status, 200);
    assert.equal(fake.socialProfileRows.length, 1);
    assert.equal(fake.socialFriendshipRows.length, 0);
  });
});

/* ---------------- search + baselines ---------------- */

describe("social search and baselines", () => {
  test("search: public only, stale excluded, pagination works", async () => {
    const { app, fake, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    await mustCreate(app, token, nodeA, "s1", makeOwner(), { handle: "searchone", visibility: "public" });
    await mustCreate(app, token, nodeA, "s2", makeOwner(), { handle: "searchtwo", visibility: "public" });
    await mustCreate(app, token, nodeA, "s3", makeOwner(), { handle: "searchthree", visibility: "code_only" });
    const staleRow = fake.socialProfileRows.find((r) => r.handle === "searchtwo")!;
    staleRow.updatedAt = new Date(Date.now() - 100 * 86_400_000);

    const search = async (qs: string) => {
      const res = await tokenCall(app, token, nodeA, "GET", `/v1/social/search?${qs}`);
      assert.equal(res.status, 200);
      return (await res.json()) as { results: Record<string, unknown>[]; total: number };
    };
    const all = await search("q=search");
    assert.equal(all.total, 1);
    assert.equal(all.results[0]?.handle, "searchone");
    const page = await search("q=search&limit=1&offset=0");
    assert.equal(page.results.length, 1);
    assert.equal(page.total, 1);
  });

  test("baselines: empty GET, POST is admin-only, roundtrip with cache header", async () => {
    const { app, nodeA } = await setup();
    const token = await exchangeForToken(app, RAW_A, nodeA);
    const empty = await tokenCall(app, token, nodeA, "GET", "/v1/social/baselines");
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { week: null, genre_shares: {}, obscurity_bands: {} });

    const userPost = await tokenCall(app, token, nodeA, "POST", "/v1/social/baselines",
      JSON.stringify({ week: "2026-W52", genre_shares: { rock: 0.5 }, obscurity_bands: { p50: 100 } }));
    assert.equal(userPost.status, 401);

    const adminPost = await app.request("/v1/social/baselines", {
      method: "POST", headers: { "x-sin-key": ADMIN_KEY },
      body: JSON.stringify({ week: "2026-W52", genre_shares: { rock: 0.5 }, obscurity_bands: { p50: 100 } }),
    });
    assert.equal(adminPost.status, 200);
    const got = await tokenCall(app, token, nodeA, "GET", "/v1/social/baselines");
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(await got.json(), { week: "2026-W52", genre_shares: { rock: 0.5 }, obscurity_bands: { p50: 100 } });
  });
});

/* ---------------- hostile-review regressions ---------------- */

describe("social hostile-review regressions", () => {
  test("block cannot be stolen by the blocked party; blocker sees and can lift it", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const a = await mustCreate(app, tokenA, nodeA, "ha", makeOwner(), { handle: "blocka" });
    const b = await mustCreate(app, tokenB, nodeB, "hb", makeOwner(), { handle: "blockb" });
    const req = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "ha", target_handle: "blockb" }));
    assert.equal(req.status, 201);
    const fid = ((await req.json()) as { friendship_id: string }).friendship_id;
    const blk = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "hb", friendship_id: fid, action: "block" }));
    assert.equal(blk.status, 200);
    assert.equal(fake.socialFriendshipRows[0]?.blockedById, b.id);
    // the blocked party tries to steal blockedById via respond-block
    const steal = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "ha", friendship_id: fid, action: "block" }));
    assert.equal(steal.status, 403);
    assert.equal(fake.socialFriendshipRows[0]?.blockedById, b.id);
    // ... and still cannot delete the row or re-request
    const del = await tokenCall(app, tokenA, nodeA, "DELETE", `/v1/social/friends/${fid}?profile_key=ha`);
    assert.equal(del.status, 403);
    const reReq = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "ha", target_handle: "blockb" }));
    assert.equal(reReq.status, 403);
    // blocker finds the row in their blocked list and lifts it
    const list = await tokenCall(app, tokenB, nodeB, "GET", "/v1/social/friends?profile_key=hb");
    const listBody = (await list.json()) as { blocked: { friendship_id: string }[] };
    assert.equal(listBody.blocked.length, 1);
    assert.equal(listBody.blocked[0]?.friendship_id, fid);
    const unblk = await tokenCall(app, tokenB, nodeB, "DELETE", `/v1/social/friends/${fid}?profile_key=hb`);
    assert.equal(unblk.status, 200);
    assert.equal(fake.socialFriendshipRows.length, 0);
    const r4 = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "ha", target_handle: "blockb" }));
    assert.equal(r4.status, 201);
    void a;
  });

  test("reclaim: a bad-signature attempt does not burn the nonce", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    const wrong = makeOwner();
    const p = await mustCreate(app, tokenA, nodeA, "burnkey", owner, { handle: "burnsafe" });
    const profileId = p.id as string;
    const attempt = (nonce: string, key: KeyObject) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = cryptoSign(null, Buffer.from(`reclaim:${profileId}:freshkey:${timestamp}:${nonce}`, "utf8"), key).toString("base64url");
      return tokenCall(app, tokenB, nodeB, "POST", "/v1/social/profiles/reclaim",
        JSON.stringify({ profile_id: profileId, owner_public_key: owner.publicB64, new_profile_key: "freshkey", timestamp, nonce, signature }));
    };
    const bad = await attempt("nonce-shared-01", wrong.privateKey);
    assert.equal(bad.status, 403);
    const good = await attempt("nonce-shared-01", owner.privateKey);
    assert.equal(good.status, 200, await good.clone().text());
  });

  test("create: second profile with the same owner key -> 409 owner_key_in_use", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    await mustCreate(app, tokenA, nodeA, "own1", owner, { handle: "firstowner" });
    const second = await createProfile(app, tokenB, nodeB, "own2", owner, { handle: "secondowner" });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error: string }).error, "owner_key_in_use");
  });

  test("create: a captured create body cannot be replayed under another publisher", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    const body = JSON.stringify(profileBody(owner, "cap1", { handle: "captured" }));
    const first = await tokenCall(app, tokenA, nodeA, "PUT", "/v1/social/profiles/cap1", body);
    assert.equal(first.status, 201);
    const del = await tokenCall(app, tokenA, nodeA, "DELETE", "/v1/social/profiles/cap1");
    assert.equal(del.status, 200);
    const replay = await tokenCall(app, tokenB, nodeB, "PUT", "/v1/social/profiles/cap1", body);
    assert.equal(replay.status, 409);
    assert.equal(((await replay.json()) as { error: string }).error, "create_proof_used");
  });

  test("friend request: by-handle is not an existence oracle for non-public profiles", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    await mustCreate(app, tokenA, nodeA, "seeker", makeOwner(), { handle: "seeker" });
    const hidden = await mustCreate(app, tokenB, nodeB, "hid1", makeOwner(), { handle: "hiddenone", visibility: "friends_only" });
    const codeOnly = await mustCreate(app, tokenB, nodeB, "hid2", makeOwner(), { handle: "codeonlyone", visibility: "code_only" });
    const byHandle = (handle: string) => tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "seeker", target_handle: handle }));
    const ghost = await byHandle("nosuchhandle");
    assert.equal(ghost.status, 404);
    const h1 = await byHandle("hiddenone");
    assert.equal(h1.status, 404);
    const h2 = await byHandle("codeonlyone");
    assert.equal(h2.status, 404);
    assert.equal(fake.socialFriendshipRows.length, 0);
    // by-code is the intended door and works for both
    const byCode = (code: string) => tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "seeker", target_code: code }));
    const c1 = await byCode(hidden.friend_code as string);
    assert.equal(c1.status, 201);
    const c2 = await byCode(codeOnly.friend_code as string);
    assert.equal(c2.status, 201);
    assert.equal(fake.socialFriendshipRows.length, 2);
  });

  test("friend caps bind on accept paths for BOTH parties", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tokenA = await exchangeForToken(app, RAW_A, nodeA);
    const tokenB = await exchangeForToken(app, RAW_B, nodeB);
    const a = await mustCreate(app, tokenA, nodeA, "capa", makeOwner(), { handle: "capa" });
    await mustCreate(app, tokenB, nodeB, "capb", makeOwner(), { handle: "capb" });
    await mustCreate(app, tokenB, nodeB, "capc", makeOwner(), { handle: "capc" });
    const aId = a.id as string;
    // Both requests land BEFORE capa hits the cap (a fresh request to a
    // capped target is refused 409 at request time by design).
    const r1 = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "capb", target_handle: "capa" }));
    assert.equal(r1.status, 201);
    const fid = ((await r1.json()) as { friendship_id: string }).friendship_id;
    const r2 = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "capc", target_handle: "capa" }));
    assert.equal(r2.status, 201);
    const now = new Date();
    for (let i = 0; i < 250; i++) {
      fake.socialFriendshipRows.push({
        id: `ghost-${i}`, lowProfileId: aId < `ghost-p-${i}` ? aId : `ghost-p-${i}`,
        highProfileId: aId < `ghost-p-${i}` ? `ghost-p-${i}` : aId,
        requesterId: aId, status: "accepted", blockedById: null, createdAt: now, updatedAt: now,
      });
    }
    // capa responds accept -> 409 (capa at cap; the accept path checks
    // BOTH parties, not just the requester)
    const acc = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "capa", friendship_id: fid, action: "accept" }));
    assert.equal(acc.status, 409);
    // reciprocal auto-accept also stays pending while capa is at cap
    const r3 = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
      JSON.stringify({ profile_key: "capa", target_handle: "capc" }));
    assert.equal(r3.status, 200);
    assert.equal(((await r3.json()) as { status: string }).status, "pending");
  });

  test("validation: trailing-separator handles and unbounded nested play_count rejected", () => {
    const owner = makeOwner();
    const base = (h: string) => validateSocialProfilePublish({ handle: h, display_name: "X", owner_public_key: owner.publicB64 });
    assert.equal(base("trailing.").ok, false);
    assert.equal(base("trailing-").ok, false);
    assert.equal(base("trailing_").ok, false);
    assert.equal(base("fine.name-1").ok, true);
    const bigCount = validateSocialProfilePublish({ handle: "abc", display_name: "X", owner_public_key: owner.publicB64,
      stats_snapshot: { period_30d: { top_artists: [{ name: "A", play_count: 100_000_001 }] } } });
    assert.equal(bigCount.ok, false);
  });
});
