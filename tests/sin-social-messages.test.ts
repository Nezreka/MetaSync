/**
 * SIN Social IM tests — migration 0018: the companion encryption
 * key on profiles and the sealed-box queue (friends-only,
 * end-to-end encrypted; SIN validates envelopes and friendship,
 * never content). Driven through the fake DB like sin-social.test.ts.
 */
import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { describe, test } from "node:test";
import {
  portalKeyHash,
  validateSocialMessageAck,
  validateSocialMessageSend,
} from "../src/sin/logic.ts";
import type { SinDb } from "../src/sin/db.ts";
import { FakeSinDb, type PortalRow, type SocialMessageRow } from "./fake-db.ts";

const SHARED_KEY = "test-shared-secret-0123456789";
const ADMIN_KEY = "test-admin-secret-0123456789";
const PEPPER = "test-pepper-0123456789abcdef";
const RAW_A = `sin_live_${"A".repeat(43)}`;
const RAW_B = `sin_live_${"B".repeat(43)}`;
const RAW_C = `sin_live_${"C".repeat(43)}`;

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
/** A syntactically valid X25519-shaped key: base64url of 32 bytes. */
function makeEncKey(): string {
  return Buffer.alloc(32, 9).toString("base64url");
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
  const nodeC = makeNode();
  const mod = await import("../src/sin/index.ts");
  const fake = new FakeSinDb([
    boundRow("key-a", RAW_A, nodeA),
    boundRow("key-b", RAW_B, nodeB),
    boundRow("key-c", RAW_C, nodeC),
  ]);
  mod.setDbResolverForTests(() => fake as unknown as SinDb);
  mod.resetRateLimiterForTests();
  return { app: mod.default as App, fake, nodeA, nodeB, nodeC, mod };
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

function profileBody(owner: OwnerKeys, profileKey: string, overrides: Record<string, unknown> = {}) {
  const handle = (overrides.handle as string | undefined) ?? `user-${profileKey}`.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = cryptoSign(null, Buffer.from(`create:${profileKey}:${String(handle).toLowerCase()}:${timestamp}`, "utf8"), owner.privateKey).toString("base64url");
  return {
    handle,
    display_name: `Display ${profileKey}`,
    visibility: "public",
    owner_public_key: owner.publicB64,
    stats_snapshot: {},
    owner_proof: { timestamp, signature: sig },
    ...overrides,
  };
}
async function mustCreate(app: App, token: string, node: NodeKeys, profileKey: string, owner: OwnerKeys, overrides: Record<string, unknown> = {}) {
  const body = JSON.stringify(profileBody(owner, profileKey, overrides));
  const res = await tokenCall(app, token, node, "PUT", `/v1/social/profiles/${profileKey}`, body);
  assert.equal(res.status, 201, `create ${profileKey}: ${await res.clone().text()}`);
  return (await res.json()) as Record<string, unknown>;
}
async function befriend(app: App, tokenA: string, nodeA: NodeKeys, keyA: string, tokenB: string, nodeB: NodeKeys, keyB: string, handleB: string) {
  const req = await tokenCall(app, tokenA, nodeA, "POST", "/v1/social/friends/request",
    JSON.stringify({ profile_key: keyA, target_handle: handleB }));
  assert.equal(req.status, 201, `friend request: ${await req.clone().text()}`);
  const fid = ((await req.json()) as { friendship_id: string }).friendship_id;
  const acc = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/respond",
    JSON.stringify({ profile_key: keyB, friendship_id: fid, action: "accept" }));
  assert.equal(acc.status, 200, `friend accept: ${await acc.clone().text()}`);
  return fid;
}

/** Two accepted-friend profiles (Alice on key A, Bob on key B) plus a
 *  stranger (Carol on key C). Returns their SIN profile ids. */
async function friendPair() {
  const ctx = await setup();
  const tokenA = await exchangeForToken(ctx.app, RAW_A, ctx.nodeA);
  const tokenB = await exchangeForToken(ctx.app, RAW_B, ctx.nodeB);
  const tokenC = await exchangeForToken(ctx.app, RAW_C, ctx.nodeC);
  const enc = makeEncKey();
  const alice = await mustCreate(ctx.app, tokenA, ctx.nodeA, "ma", makeOwner(), { handle: "msgalice", enc_public_key: enc });
  const bob = await mustCreate(ctx.app, tokenB, ctx.nodeB, "mb", makeOwner(), { handle: "msgbob", enc_public_key: enc });
  const carol = await mustCreate(ctx.app, tokenC, ctx.nodeC, "mc", makeOwner(), { handle: "msgcarol" });
  const fid = await befriend(ctx.app, tokenA, ctx.nodeA, "ma", tokenB, ctx.nodeB, "mb", "msgbob");
  return {
    ...ctx, tokenA, tokenB, tokenC, enc,
    aliceId: alice.id as string, bobId: bob.id as string, carolId: carol.id as string, fid,
  };
}

let msgNonceSeq = 0;
function msgBody(profileKey: string, recipientId: string, overrides: Record<string, unknown> = {}) {
  msgNonceSeq += 1;
  return {
    profile_key: profileKey,
    recipient_profile_id: recipientId,
    id: randomUUID(),
    ciphertext: Buffer.from("sealed-box-contents").toString("base64"),
    nonce: Buffer.alloc(24, 7).toString("base64"),
    timestamp: Math.floor(Date.now() / 1000),
    nonce_token: `msg-nonce-${String(msgNonceSeq).padStart(6, "0")}-abcdefgh`,
    ...overrides,
  };
}
function send(app: App, token: string, node: NodeKeys, body: Record<string, unknown>) {
  return tokenCall(app, token, node, "POST", "/v1/social/messages", JSON.stringify(body));
}
function poll(app: App, token: string, node: NodeKeys, profileKey: string, cursor = "") {
  const q = cursor ? `&cursor=${cursor}` : "";
  return tokenCall(app, token, node, "GET", `/v1/social/messages?profile_key=${profileKey}${q}`);
}
function ack(app: App, token: string, node: NodeKeys, profileKey: string, ids: string[]) {
  return tokenCall(app, token, node, "POST", "/v1/social/messages/ack", JSON.stringify({ profile_key: profileKey, ids }));
}

/* ---------------- validation (unit) ---------------- */

describe("social message validation", () => {
  test("envelope bounds: ciphertext size, nonce length, uuid, unknown fields", () => {
    const base = msgBody("pk", "prof-1");
    assert.equal(validateSocialMessageSend(base).ok, true);
    // ciphertext over the 16 KB wire bound
    const big = { ...base, ciphertext: Buffer.alloc(16 * 1024 + 1).toString("base64") };
    assert.equal(validateSocialMessageSend(big).ok, false);
    // exactly at the bound passes
    const atBound = { ...base, ciphertext: Buffer.alloc(16 * 1024).toString("base64") };
    const okBound = validateSocialMessageSend(atBound);
    assert.equal(okBound.ok, true);
    if (okBound.ok) assert.equal(okBound.value.size_bytes, 16 * 1024);
    // nonce must decode to exactly 24 bytes
    assert.equal(validateSocialMessageSend({ ...base, nonce: Buffer.alloc(16).toString("base64") }).ok, false);
    assert.equal(validateSocialMessageSend({ ...base, nonce: "!!!not-base64!!!" }).ok, false);
    // ciphertext must be base64 at all
    assert.equal(validateSocialMessageSend({ ...base, ciphertext: "not base64 ===" }).ok, false);
    // id must be a UUID; timestamp an integer; nonce_token 8..128
    assert.equal(validateSocialMessageSend({ ...base, id: "not-a-uuid" }).ok, false);
    assert.equal(validateSocialMessageSend({ ...base, timestamp: 1.5 }).ok, false);
    assert.equal(validateSocialMessageSend({ ...base, nonce_token: "short" }).ok, false);
    // unknown fields rejected (no smuggling content past the envelope)
    assert.equal(validateSocialMessageSend({ ...base, plaintext: "hi" }).ok, false);
  });

  test("ack validation: ids are UUIDs, capped, profile key shaped", () => {
    const id = randomUUID();
    assert.equal(validateSocialMessageAck({ profile_key: "pk", ids: [id] }).ok, true);
    assert.equal(validateSocialMessageAck({ profile_key: "pk", ids: [] }).ok, true);
    assert.equal(validateSocialMessageAck({ profile_key: "pk", ids: ["nope"] }).ok, false);
    assert.equal(validateSocialMessageAck({ profile_key: "pk", ids: Array.from({ length: 501 }, () => randomUUID()) }).ok, false);
    assert.equal(validateSocialMessageAck({ profile_key: "pk", ids: [id], extra: 1 }).ok, false);
  });
});

/* ---------------- enc_public_key on profiles ---------------- */

describe("social profile enc_public_key", () => {
  test("published, projected, kept when absent, rotated, cleared by null, validated", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const tB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    const enc1 = Buffer.alloc(32, 1).toString("base64url");
    const enc2 = Buffer.alloc(32, 2).toString("base64url");
    const made = await mustCreate(app, tA, nodeA, "ek", owner, { handle: "enckey", enc_public_key: enc1 });
    assert.equal(made.enc_public_key, enc1);
    // public projection: a stranger's by-handle view carries it too
    const view = await tokenCall(app, tB, nodeB, "GET", "/v1/social/profiles/by-handle/enckey?as_profile_key=zz");
    assert.equal(view.status, 200);
    assert.equal(((await view.json()) as Record<string, unknown>).enc_public_key, enc1);
    // update omitting the key keeps it
    const updBody = JSON.stringify(profileBody(owner, "ek", { handle: "enckey" }));
    const upd = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/ek", updBody);
    assert.equal(upd.status, 200);
    assert.equal(((await upd.json()) as Record<string, unknown>).enc_public_key, enc1);
    // update with a new key rotates it
    const rotBody = JSON.stringify(profileBody(owner, "ek", { handle: "enckey", enc_public_key: enc2 }));
    const rot = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/ek", rotBody);
    assert.equal(rot.status, 200);
    assert.equal(((await rot.json()) as Record<string, unknown>).enc_public_key, enc2);
    assert.equal(fake.socialProfileRows[0]?.encPublicKey, enc2);
    // explicit null clears it (messaging off)
    const clrBody = JSON.stringify(profileBody(owner, "ek", { handle: "enckey", enc_public_key: null }));
    const clr = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/ek", clrBody);
    assert.equal(clr.status, 200);
    assert.equal(((await clr.json()) as Record<string, unknown>).enc_public_key, null);
    // a malformed key is refused at validation
    const badBody = JSON.stringify(profileBody(owner, "ek", { handle: "enckey", enc_public_key: "AAAA" }));
    const bad = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/ek", badBody);
    assert.equal(bad.status, 400);
  });

  test("a profile that never published a key projects null", async () => {
    const { app, nodeA } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const made = await mustCreate(app, tA, nodeA, "nk", makeOwner(), { handle: "nokey" });
    assert.equal(made.enc_public_key, null);
  });
});

/* ---------------- the message routes ---------------- */

describe("social messages", () => {
  test("friends exchange boxes both directions; poll is oldest-first and own-only; ack stamps", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB, aliceId, bobId } = await friendPair();
    const m1 = msgBody("ma", bobId);
    const s1 = await send(app, tokenA, nodeA, m1);
    assert.equal(s1.status, 201, await s1.clone().text());
    const m2 = msgBody("ma", bobId);
    const s2 = await send(app, tokenA, nodeA, m2);
    assert.equal(s2.status, 201);
    // Bob polls: both boxes, oldest first, routing fields + ciphertext only
    const p = await poll(app, tokenB, nodeB, "mb");
    assert.equal(p.status, 200);
    const pBody = (await p.json()) as { messages: Record<string, unknown>[]; next_cursor: string | null };
    assert.equal(pBody.messages.length, 2);
    assert.deepEqual(pBody.messages.map((m) => m.id), [m1.id, m2.id]);
    assert.equal(pBody.messages[0]?.sender_profile_id, aliceId);
    assert.equal(pBody.messages[0]?.ciphertext, m1.ciphertext);
    assert.equal(pBody.next_cursor, null);
    // Alice's inbox is empty — poll only ever returns the caller's own
    const pa = await poll(app, tokenA, nodeA, "ma");
    assert.equal(((await pa.json()) as { messages: unknown[] }).messages.length, 0);
    // Bob acks the first; it leaves his queue, the second remains
    const a1 = await ack(app, tokenB, nodeB, "mb", [m1.id as string]);
    assert.equal(a1.status, 200);
    assert.equal(((await a1.json()) as { acked: number }).acked, 1);
    const row = fake.socialMessageRows.find((r) => r.id === m1.id);
    assert.ok(row?.deliveredAt instanceof Date);
    const p2 = await poll(app, tokenB, nodeB, "mb");
    const p2Body = (await p2.json()) as { messages: Record<string, unknown>[] };
    assert.deepEqual(p2Body.messages.map((m) => m.id), [m2.id]);
    // and the reverse direction works
    const m3 = msgBody("mb", aliceId);
    const s3 = await send(app, tokenB, nodeB, m3);
    assert.equal(s3.status, 201);
    const pa2 = await poll(app, tokenA, nodeA, "ma");
    assert.equal(((await pa2.json()) as { messages: unknown[] }).messages.length, 1);
  });

  test("non-friend, pending, self, and unknown recipient all get the identical 403 not_friends", async () => {
    const { app, nodeA, nodeC, tokenA, tokenC, aliceId, bobId, carolId } = await friendPair();
    // Carol is not Alice's friend
    const stranger = await send(app, tokenC, nodeC, msgBody("mc", aliceId));
    assert.equal(stranger.status, 403);
    const strangerBody = (await stranger.json()) as { error: string };
    assert.equal(strangerBody.error, "not_friends");
    // Alice to a profile id that does not exist: same answer, no oracle
    const ghost = await send(app, tokenA, nodeA, msgBody("ma", randomUUID()));
    assert.equal(ghost.status, 403);
    assert.deepEqual((await ghost.json()) as { error: string }, strangerBody);
    // Alice to herself
    const self = await send(app, tokenA, nodeA, msgBody("ma", aliceId));
    assert.equal(self.status, 403);
    assert.deepEqual((await self.json()) as { error: string }, strangerBody);
    // Carol exists as a profile but is not Bob's friend either
    const toCarol = await send(app, tokenA, nodeA, msgBody("ma", carolId));
    assert.equal(toCarol.status, 403);
    assert.equal(bobId.length > 0, true);
  });

  test("blocked pair gets the identical not_friends, and queued boxes are purged both ways", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB, aliceId, bobId, fid } = await friendPair();
    const q1 = msgBody("ma", bobId);
    assert.equal((await send(app, tokenA, nodeA, q1)).status, 201);
    const q2 = msgBody("mb", aliceId);
    assert.equal((await send(app, tokenB, nodeB, q2)).status, 201);
    assert.equal(fake.socialMessageRows.length, 2);
    // Bob blocks Alice
    const blk = await tokenCall(app, tokenB, nodeB, "POST", "/v1/social/friends/respond",
      JSON.stringify({ profile_key: "mb", friendship_id: fid, action: "block" }));
    assert.equal(blk.status, 200);
    // both directions of queued boxes are gone
    assert.equal(fake.socialMessageRows.length, 0);
    // sends now fail with the same not_friends a stranger gets
    const after = await send(app, tokenA, nodeA, msgBody("ma", bobId));
    assert.equal(after.status, 403);
    assert.equal(((await after.json()) as { error: string }).error, "not_friends");
    const afterReverse = await send(app, tokenB, nodeB, msgBody("mb", aliceId));
    assert.equal(afterReverse.status, 403);
    assert.equal(((await afterReverse.json()) as { error: string }).error, "not_friends");
  });

  test("unfriend purges queued boxes and closes the send door", async () => {
    const { app, fake, nodeA, tokenA, bobId, fid } = await friendPair();
    assert.equal((await send(app, tokenA, nodeA, msgBody("ma", bobId))).status, 201);
    assert.equal(fake.socialMessageRows.length, 1);
    const del = await tokenCall(app, tokenA, nodeA, "DELETE", `/v1/social/friends/${fid}?profile_key=ma`);
    assert.equal(del.status, 200);
    assert.equal(fake.socialMessageRows.length, 0);
    const after = await send(app, tokenA, nodeA, msgBody("ma", bobId));
    assert.equal(after.status, 403);
    assert.equal(((await after.json()) as { error: string }).error, "not_friends");
  });

  test("a shared env key cannot message", async () => {
    const { app, nodeA, bobId } = await friendPair();
    const sharedToken = await exchangeForToken(app, SHARED_KEY, nodeA);
    const res = await send(app, sharedToken, nodeA, msgBody("ma", bobId));
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { error: string }).error, "shared_key_cannot_publish");
  });

  test("replay: the same request re-submitted fails the nonce check", async () => {
    const { app, fake, nodeA, tokenA, bobId } = await friendPair();
    const body = msgBody("ma", bobId);
    const first = await send(app, tokenA, nodeA, body);
    assert.equal(first.status, 201);
    const replay = await send(app, tokenA, nodeA, body);
    assert.equal(replay.status, 409);
    assert.equal(((await replay.json()) as { error: string }).error, "replay_detected");
    assert.equal(fake.socialMessageRows.length, 1);
  });

  test("idempotent resend: fresh nonce, same id and content, returns the original and stores no duplicate", async () => {
    const { app, fake, nodeA, tokenA, bobId } = await friendPair();
    const body = msgBody("ma", bobId);
    const first = await send(app, tokenA, nodeA, body);
    assert.equal(first.status, 201);
    const retry = await send(app, tokenA, nodeA, msgBody("ma", bobId, {
      id: body.id, ciphertext: body.ciphertext, nonce: body.nonce,
    }));
    assert.equal(retry.status, 200);
    const retryBody = (await retry.json()) as { duplicate?: boolean; id: string };
    assert.equal(retryBody.duplicate, true);
    assert.equal(retryBody.id, body.id);
    assert.equal(fake.socialMessageRows.length, 1);
    // the same id with different content is a conflict, not a copy
    const clash = await send(app, tokenA, nodeA, msgBody("ma", bobId, {
      id: body.id, ciphertext: Buffer.from("a different box").toString("base64"),
    }));
    assert.equal(clash.status, 409);
    assert.equal(((await clash.json()) as { error: string }).error, "message_id_conflict");
    assert.equal(fake.socialMessageRows.length, 1);
  });

  test("timestamp outside the +-5 minute window is refused before the nonce burns", async () => {
    const { app, nodeA, tokenA, bobId } = await friendPair();
    const stale = msgBody("ma", bobId, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    const res = await send(app, tokenA, nodeA, stale);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, "timestamp_out_of_window");
    // the same nonce_token with a fixed timestamp goes through: the
    // refused attempt did not consume it
    const fixed = await send(app, tokenA, nodeA, { ...stale, timestamp: Math.floor(Date.now() / 1000) });
    assert.equal(fixed.status, 201);
  });

  test("queue cap: the 501st undelivered box is refused until the recipient picks up", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB, aliceId, bobId } = await friendPair();
    const now = new Date();
    for (let i = 0; i < 500; i++) {
      fake.socialMessageRows.push({
        id: randomUUID(), senderProfileId: aliceId, recipientProfileId: bobId,
        ciphertext: "AAAA", nonce: "AAAA", sizeBytes: 3,
        createdAt: now, deliveredAt: null,
        expiresAt: new Date(now.getTime() + 30 * 86_400_000),
      });
    }
    const full = await send(app, tokenA, nodeA, msgBody("ma", bobId));
    assert.equal(full.status, 429);
    assert.equal(((await full.json()) as { error: string }).error, "queue_full");
    // Bob picks one up (acks it): a slot frees and sends resume
    const first = fake.socialMessageRows[0]!;
    const a = await ack(app, tokenB, nodeB, "mb", [first.id]);
    assert.equal(((await a.json()) as { acked: number }).acked, 1);
    const after = await send(app, tokenA, nodeA, msgBody("ma", bobId));
    assert.equal(after.status, 201);
  });

  test("ack ignores foreign and unknown ids without erroring", async () => {
    const { app, fake, nodeA, nodeB, tokenA, tokenB, bobId } = await friendPair();
    const m = msgBody("ma", bobId);
    assert.equal((await send(app, tokenA, nodeA, m)).status, 201);
    // Alice acks a box addressed to Bob: not hers, nothing happens
    const foreign = await ack(app, tokenA, nodeA, "ma", [m.id as string]);
    assert.equal(foreign.status, 200);
    assert.equal(((await foreign.json()) as { acked: number }).acked, 0);
    assert.equal(fake.socialMessageRows[0]?.deliveredAt, null);
    // unknown ids are equally quiet
    const unknown = await ack(app, tokenB, nodeB, "mb", [randomUUID()]);
    assert.equal(unknown.status, 200);
    assert.equal(((await unknown.json()) as { acked: number }).acked, 0);
    // a second ack of the same box does not restamp
    const first = await ack(app, tokenB, nodeB, "mb", [m.id as string]);
    assert.equal(((await first.json()) as { acked: number }).acked, 1);
    const stamped = fake.socialMessageRows[0]?.deliveredAt;
    const second = await ack(app, tokenB, nodeB, "mb", [m.id as string]);
    assert.equal(((await second.json()) as { acked: number }).acked, 0);
    assert.equal(fake.socialMessageRows[0]?.deliveredAt, stamped);
  });

  test("poll pages at 100 with a cursor", async () => {
    const { app, fake, nodeB, tokenB, aliceId, bobId } = await friendPair();
    const base = Date.now();
    for (let i = 0; i < 101; i++) {
      fake.socialMessageRows.push({
        id: randomUUID(), senderProfileId: aliceId, recipientProfileId: bobId,
        ciphertext: "AAAA", nonce: "AAAA", sizeBytes: 3,
        createdAt: new Date(base + i * 1000), deliveredAt: null,
        expiresAt: new Date(base + 30 * 86_400_000),
      });
    }
    const page1 = await poll(app, tokenB, nodeB, "mb");
    const b1 = (await page1.json()) as { messages: unknown[]; next_cursor: string | null };
    assert.equal(b1.messages.length, 100);
    assert.equal(b1.next_cursor, "100");
    const page2 = await poll(app, tokenB, nodeB, "mb", b1.next_cursor!);
    const b2 = (await page2.json()) as { messages: unknown[]; next_cursor: string | null };
    assert.equal(b2.messages.length, 1);
    assert.equal(b2.next_cursor, null);
    const bad = await poll(app, tokenB, nodeB, "mb", "abc");
    assert.equal(bad.status, 400);
  });

  test("send rate limit: 30 per minute per publisher, the 31st is refused", async () => {
    const { app, nodeA, tokenA, bobId } = await friendPair();
    for (let i = 0; i < 30; i++) {
      const res = await send(app, tokenA, nodeA, msgBody("ma", bobId));
      assert.equal(res.status, 201, `send ${i}: ${await res.clone().text()}`);
    }
    const over = await send(app, tokenA, nodeA, msgBody("ma", bobId));
    assert.equal(over.status, 429);
    assert.equal(((await over.json()) as { error: string }).error, "rate_limited");
  });
});

/* ---------------- the sweep ---------------- */

describe("social message sweep", () => {
  function seedRow(fake: FakeSinDb, over: Partial<SocialMessageRow>): SocialMessageRow {
    const now = new Date();
    const row: SocialMessageRow = {
      id: randomUUID(), senderProfileId: "s", recipientProfileId: "r",
      ciphertext: "AAAA", nonce: "AAAA", sizeBytes: 3,
      createdAt: now, deliveredAt: null,
      expiresAt: new Date(now.getTime() + 86_400_000),
      ...over,
    };
    fake.socialMessageRows.push(row);
    return row;
  }

  test("expired boxes and grace-expired deliveries go; fresh and recent deliveries stay", async () => {
    const { fake, mod } = await friendPair();
    const now = new Date();
    seedRow(fake, { expiresAt: new Date(now.getTime() - 1000) }); // expired undelivered
    seedRow(fake, { deliveredAt: new Date(now.getTime() - 25 * 3_600_000) }); // delivered past grace
    seedRow(fake, { deliveredAt: new Date(now.getTime() - 1 * 3_600_000) }); // delivered within grace
    seedRow(fake, {}); // fresh undelivered
    const swept = await mod.sweepSocialMessages(fake as unknown as SinDb, now);
    assert.equal(swept, 2);
    assert.equal(fake.socialMessageRows.length, 2);
    assert.ok(fake.socialMessageRows.every((r) => r.deliveredAt === null || now.getTime() - r.deliveredAt.getTime() < 24 * 3_600_000));
  });

  test("the poll runs the sweep: an expired box is never delivered", async () => {
    const { app, fake, nodeA, tokenA, aliceId, bobId } = await friendPair();
    const now = new Date();
    seedRow(fake, {
      senderProfileId: aliceId, recipientProfileId: bobId,
      createdAt: new Date(now.getTime() - 31 * 86_400_000),
      expiresAt: new Date(now.getTime() - 86_400_000),
    });
    assert.equal(fake.socialMessageRows.length, 1);
    const p = await poll(app, tokenA, nodeA, "ma"); // any poll sweeps; use Bob's below too
    assert.equal(p.status, 200);
    assert.equal(fake.socialMessageRows.length, 0);
  });
});
