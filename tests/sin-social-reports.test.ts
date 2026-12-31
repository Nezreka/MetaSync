/**
 * Social safety: blocking anybody by handle, reporting a profile, a
 * playlist or messages, and what the operator took down staying down.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from "node:crypto";
import { describe, test } from "node:test";
import { playlistTakedownKey, portalKeyHash, profileTakedownKey, SOCIAL_REPORT_KEEP_DAYS, validateSocialReport } from "../src/sin/logic.ts";
import type { SinDb } from "../src/sin/db.ts";
import { FakeSinDb, type PortalRow } from "./fake-db.ts";

const PEPPER = "test-pepper-0123456789abcdef";
const RAW = { a: `sin_live_${"A".repeat(43)}`, b: `sin_live_${"B".repeat(43)}` };

function pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from((publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url");
  return { privateKey, publicB64: raw.toString("base64url"), nodeId: createHash("sha256").update(raw).digest("hex") };
}
type Keys = { privateKey: KeyObject; publicB64: string; nodeId: string };
let counter = 0;
function headers(node: Keys, method: string, path: string, body: string): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = `nonce-${String(++counter).padStart(8, "0")}-reports`;
  const canonical = [method, path, timestamp, nonce, createHash("sha256").update(body).digest("hex")].join("\n");
  return {
    "x-node-id": node.nodeId, "x-node-timestamp": timestamp, "x-node-nonce": nonce, "x-node-public-key": node.publicB64,
    "x-node-signature": cryptoSign(null, Buffer.from(canonical, "utf8"), node.privateKey).toString("base64url"),
  };
}
function bound(id: string, raw: string, node: Keys): PortalRow {
  const at = new Date("2026-10-22T00:00:00Z");
  return {
    id, userId: `user-${id}`, keyHash: portalKeyHash(raw, PEPPER), keyPrefix: raw.slice(0, 12), label: "test", lastUsedAt: null, expiresAt: null,
    createdAt: at, revokedAt: null, boundNodeId: node.nodeId, boundNodePublicKey: node.publicB64, boundAt: at,
    pendingNodeId: null, pendingNodePublicKey: null, pendingRequestedAt: null,
  };
}
type App = { request: (p: string, i?: RequestInit) => Promise<Response> | Response };
type Json = Record<string, unknown>;

/** two servers: `a` with alice, `b` with bob, both public unless said otherwise */
async function town(looks: { bob?: Json; alice?: Json } = {}) {
  process.env.SIN_INGEST_KEY = "test-shared-secret-0123456789";
  process.env.SIN_ADMIN_KEY = "test-admin-secret-0123456789";
  process.env.API_KEY_PEPPER = PEPPER;
  process.env.SIN_TOKEN_PRIVATE_KEY = (pair().privateKey.export({ format: "jwk" }) as { d: string }).d;
  const nodes = { a: pair(), b: pair() };
  const owners = { alice: pair(), bob: pair() };
  const mod = await import("../src/sin/index.ts");
  const fake = new FakeSinDb([bound("key-a", RAW.a, nodes.a), bound("key-b", RAW.b, nodes.b)]);
  mod.setDbResolverForTests(() => fake as unknown as SinDb);
  mod.resetRateLimiterForTests();
  const app = mod.default as App;
  const tokens = {} as Record<"a" | "b", string>;
  for (const who of ["a", "b"] as const) {
    const res = await app.request("/v1/auth/exchange", { method: "POST", headers: { "x-sin-key": RAW[who], ...headers(nodes[who], "POST", "/v1/auth/exchange", "") }, body: "" });
    tokens[who] = ((await res.json()) as { access_token: string }).access_token;
  }
  const call = async (who: "a" | "b", method: string, path: string, body?: Json) => {
    const text = body ? JSON.stringify(body) : "";
    const res = await app.request(path, { method, headers: { authorization: `Bearer ${tokens[who]}`, ...headers(nodes[who], method, path, text) }, body: text || undefined });
    return { status: res.status, json: (await res.json()) as Json };
  };
  let signUps = 0;
  const publish = (who: "a" | "b", handle: "alice" | "bob", more: Json = {}) => {
    // every sign-up is signed with its own second: a proof counts once
    const timestamp = Math.floor(Date.now() / 1000) - ++signUps;
    const signature = cryptoSign(null, Buffer.from(`create:${handle}:${handle}:${timestamp}`, "utf8"), owners[handle].privateKey).toString("base64url");
    return call(who, "PUT", `/v1/social/profiles/${handle}`, {
      handle, display_name: `I am ${handle}`, bio: "hello", visibility: "public", owner_public_key: owners[handle].publicB64,
      stats_snapshot: {}, owner_proof: { timestamp, signature }, ...more,
    });
  };
  assert.equal((await publish("a", "alice", looks.alice)).status, 201);
  assert.equal((await publish("b", "bob", looks.bob)).status, 201);
  const playlist = (name = "Night Bus") => call("b", "PUT", "/v1/catalog/playlists/pl-1", {
    entry_key: "pl-1", name, description: "", owner_name: "bob", server_name: "", mode: "mirror",
    tracks: [{ title: "One", artist: "Somebody" }], share_url: "https://example.org/s/abc",
  });
  return { call, fake, publish, playlist, owners };
}

describe("blocking by handle", () => {
  test("a stranger can be blocked, and finds nobody anymore", async () => {
    const { call, fake } = await town();
    const done = await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "Bob" });
    assert.equal(done.status, 201);
    assert.equal(done.json.status, "blocked");
    const asked = await call("b", "POST", "/v1/social/friends/request", { profile_key: "bob", target_handle: "alice" });
    assert.deepEqual([asked.status, asked.json.error], [403, "blocked"]);
    assert.equal((await call("b", "GET", "/v1/social/profiles/by-handle/alice?as_profile_key=bob")).status, 404);
    // the one who blocked still sees the page, or could not lift it again
    assert.equal((await call("a", "GET", "/v1/social/profiles/by-handle/bob?as_profile_key=alice")).status, 200);
    const list = await call("a", "GET", "/v1/social/friends?profile_key=alice");
    assert.equal((list.json.blocked as unknown[]).length, 1);
    const id = fake.socialFriendshipRows[0]!.id;
    assert.equal((await call("b", "DELETE", `/v1/social/friends/${id}?profile_key=bob`)).status, 403);
    assert.equal((await call("a", "DELETE", `/v1/social/friends/${id}?profile_key=alice`)).status, 200);
    assert.equal((await call("b", "GET", "/v1/social/profiles/by-handle/alice?as_profile_key=bob")).status, 200);
  });

  test("a friend is blocked along the friendship, and twice is fine", async () => {
    const { call, fake } = await town();
    await call("a", "POST", "/v1/social/friends/request", { profile_key: "alice", target_handle: "bob" });
    await call("b", "POST", "/v1/social/friends/request", { profile_key: "bob", target_handle: "alice" });
    assert.equal(fake.socialFriendshipRows[0]!.status, "accepted");
    for (let i = 0; i < 2; i++) {
      const done = await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "bob" });
      assert.deepEqual([done.status, done.json.status], [200, "blocked"]);
    }
    assert.equal(fake.socialFriendshipRows.length, 1);
    // the blocked one can't turn it around
    assert.equal((await call("b", "POST", "/v1/social/friends/block", { profile_key: "bob", target_handle: "alice" })).status, 403);
    assert.equal(fake.socialFriendshipRows[0]!.blockedById, fake.socialProfileRows.find((r) => r.handle === "alice")!.id);
  });

  test("a hidden profile says nothing about itself, and nobody blocks themselves", async () => {
    const { call } = await town({ bob: { visibility: "code_only" } });
    assert.equal((await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "bob" })).status, 404);
    assert.equal((await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "nobody" })).status, 404);
    assert.equal((await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "alice" })).status, 400);
  });
});

describe("reports", () => {
  test("a profile: how it looked is kept, once per open report", async () => {
    const { call, fake, publish } = await town({ bob: { bio: "rude words" } });
    const body = { kind: "profile", reason: "hate", note: "the bio\nis bad", profile_key: "alice", handle: "bob" };
    assert.equal((await call("a", "POST", "/v1/social/reports", body)).status, 201);
    await publish("b", "bob", { bio: "nice again" });
    const twice = await call("a", "POST", "/v1/social/reports", body);
    assert.deepEqual([twice.status, twice.json.already], [200, true]);
    assert.equal(fake.socialReportRows.length, 1);
    const row = fake.socialReportRows[0]!;
    assert.equal(row.snapshot.bio, "rude words");
    assert.equal(row.note, "the bio\nis bad");
    assert.deepEqual([row.reporterHandle, row.targetPublisherKeyId, row.status], ["alice", "key-b", "open"]);
    // answered: the same person may report again
    row.status = "dismissed";
    assert.equal((await call("a", "POST", "/v1/social/reports", body)).status, 201);
  });

  test("a playlist, also by somebody without a profile", async () => {
    const { call, fake, playlist } = await town();
    const made = await playlist("Rude Name");
    const sent = await call("a", "POST", "/v1/social/reports", { kind: "playlist", reason: "sexual", playlist_id: made.json.id });
    assert.equal(sent.status, 201);
    assert.equal(fake.socialReportRows[0]!.snapshot.name, "Rude Name");
    assert.equal(fake.socialReportRows[0]!.reporterHandle, "");
    // the share link opens music: it is not copied into a report
    assert.ok(!JSON.stringify(fake.socialReportRows[0]!.snapshot).includes("example.org"));
    assert.equal((await call("a", "POST", "/v1/social/reports", { kind: "playlist", reason: "spam", playlist_id: "gone" })).status, 404);
  });

  test("messages: the ticked ones, also after the friendship ended in a block", async () => {
    const { call, fake } = await town({ bob: { visibility: "code_only" } });
    const code = fake.socialProfileRows.find((r) => r.handle === "bob")!.friendCode;
    await call("a", "POST", "/v1/social/friends/request", { profile_key: "alice", target_code: code });
    await call("a", "POST", "/v1/social/friends/block", { profile_key: "alice", target_handle: "bob" });
    const sent = await call("a", "POST", "/v1/social/reports", {
      kind: "messages", reason: "harassment", profile_key: "alice", handle: "bob",
      messages: [{ mine: false, text: "go away\nyou", sent_at: "2026-12-30T10:00:00Z" }, { mine: true, text: "no", sent_at: "2026-12-30T10:01:00Z" }],
    });
    assert.equal(sent.status, 201);
    assert.deepEqual(fake.socialReportRows[0]!.messages.map((m) => [m.mine, m.text]), [[false, "go away\nyou"], [true, "no"]]);
  });

  test("a hidden stranger, yourself, and what is not a report", async () => {
    const { call, fake } = await town({ bob: { visibility: "code_only" } });
    assert.equal((await call("a", "POST", "/v1/social/reports", { kind: "profile", reason: "spam", profile_key: "alice", handle: "bob" })).status, 404);
    assert.equal((await call("a", "POST", "/v1/social/reports", { kind: "profile", reason: "spam", profile_key: "alice", handle: "alice" })).status, 400);
    assert.equal((await call("a", "POST", "/v1/social/reports", { kind: "profile", reason: "boring", handle: "alice" })).status, 400);
    assert.equal(fake.socialReportRows.length, 0);
  });

  test("ten an hour", async () => {
    const { call, playlist } = await town();
    const id = (await playlist()).json.id;
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await call("a", "POST", "/v1/social/reports", { kind: "playlist", reason: "spam", playlist_id: id })).status);
    assert.deepEqual(statuses, [201, ...Array(9).fill(200), 429]);
  });

  test("answered ones go after their time, whoever reads their messages next", async () => {
    const { call, fake } = await town();
    const old = new Date(Date.now() - (SOCIAL_REPORT_KEEP_DAYS + 1) * 86_400_000);
    const base = { kind: "profile", reason: "spam", note: "", targetPublisherKeyId: "x", snapshot: {}, messages: [], reporterPublisherKeyId: "x", reporterHandle: "", createdAt: old };
    fake.socialReportRows.push(
      { ...base, id: "closed", targetId: "1", status: "removed", resolvedAt: old },
      { ...base, id: "waiting", targetId: "2", status: "open", resolvedAt: null },
      { ...base, id: "fresh", targetId: "3", status: "dismissed", resolvedAt: new Date() },
    );
    assert.equal((await call("a", "GET", "/v1/social/messages?profile_key=alice")).status, 200);
    assert.deepEqual(fake.socialReportRows.map((r) => r.id), ["waiting", "fresh"]);
  });

  test("the shape: ten messages at most, only with messages, nothing unknown", () => {
    const message = { mine: false, text: "x", sent_at: "2026-12-30T10:00:00Z" };
    const good = { kind: "messages", reason: "spam", handle: "bob", messages: [message] };
    assert.equal(validateSocialReport(good).ok, true);
    for (const bad of [
      { ...good, messages: Array(11).fill(message) },
      { ...good, messages: [{ ...message, text: "x".repeat(4001) }] },
      { ...good, messages: [{ ...message, sent_at: "yesterday" }] },
      { ...good, kind: "profile" },
      { ...good, handle: undefined },
      { ...good, extra: 1 },
      { ...good, note: "x".repeat(501) },
      { ...good, note: "bell\u0007" },
      { kind: "playlist", reason: "spam" },
    ]) assert.equal(validateSocialReport(bad).ok, false, JSON.stringify(bad).slice(0, 80));
  });
});

describe("what the operator took down", () => {
  test("a profile can't be published again, under any name", async () => {
    const { call, fake, publish, owners } = await town();
    fake.socialTakedownRows.push({ key: profileTakedownKey(owners.bob.publicB64), kind: "profile", label: "bob", createdAt: new Date() });
    fake.socialProfileRows = fake.socialProfileRows.filter((r) => r.handle !== "bob");
    const again = await publish("b", "bob");
    assert.deepEqual([again.status, again.json.error], [403, "profile_removed"]);
    assert.equal((await publish("a", "alice")).status, 200);
    fake.socialTakedownRows = [];
    assert.equal((await publish("b", "bob")).status, 201);
    assert.equal((await call("a", "GET", "/v1/social/profiles/by-handle/bob")).status, 200);
  });

  test("a playlist neither, the others stay", async () => {
    const { call, fake, playlist } = await town();
    fake.socialTakedownRows.push({ key: playlistTakedownKey("key-b", "pl-1"), kind: "playlist", label: "Night Bus", createdAt: new Date() });
    const again = await playlist();
    assert.deepEqual([again.status, again.json.error], [403, "playlist_removed"]);
    const other = await call("b", "PUT", "/v1/catalog/playlists/pl-2", {
      entry_key: "pl-2", name: "Fine", description: "", owner_name: "bob", server_name: "", mode: "mirror",
      tracks: [{ title: "One", artist: "Somebody" }], share_url: "https://example.org/s/def",
    });
    assert.equal(other.status, 201);
  });
});
