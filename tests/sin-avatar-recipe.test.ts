/**
 * SIN SIN City avatar tests — migration 0019: avatar_kind,
 * avatar_recipe and avatar_zone on social profiles. The recipe is
 * validated against the part manifest in logic.ts (rejected on write,
 * falls back on read), and all three fields follow the look fields'
 * absent-keeps / null-clears rule. Driven through the fake DB like
 * sin-social.test.ts.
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
  parseSocialAvatarRecipe,
  portalKeyHash,
  SOCIAL_AVATAR_KINDS,
  SOCIAL_AVATAR_STYLES,
  SOCIAL_AVATAR_ZONES,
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
  return `nonce-${String(nonceCounter).padStart(8, "0")}-avatar`;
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
    stats_snapshot: {},
    ...(withProof ? { owner_proof: { timestamp, signature: sig } } : {}),
    ...overrides,
  };
}
async function mustCreate(app: App, token: string, node: NodeKeys, profileKey: string, owner: OwnerKeys, overrides: Record<string, unknown> = {}) {
  const body = JSON.stringify(profileBody(owner, profileKey, overrides));
  const res = await tokenCall(app, token, node, "PUT", `/v1/social/profiles/${profileKey}`, body);
  assert.equal(res.status, 201, `create ${profileKey}: ${await res.clone().text()}`);
  return (await res.json()) as Record<string, unknown>;
}
async function mustUpdate(app: App, token: string, node: NodeKeys, profileKey: string, owner: OwnerKeys, overrides: Record<string, unknown> = {}) {
  const body = JSON.stringify(profileBody(owner, profileKey, overrides, false));
  const res = await tokenCall(app, token, node, "PUT", `/v1/social/profiles/${profileKey}`, body);
  assert.equal(res.status, 200, `update ${profileKey}: ${await res.clone().text()}`);
  return (await res.json()) as Record<string, unknown>;
}

const GOOD_PARTS = { head: 4, body: 2, hair: 11, shirt: 7, pants: 3, shoes: 5, glasses: 0, earrings: 0, makeup: 1 };
const GOOD_RECIPE = { style: "soulsync", parts: GOOD_PARTS };
const GOOD_RECIPE_TEXT = JSON.stringify(GOOD_RECIPE);

/* ---------------- validation (unit) ---------------- */

describe("avatar recipe validation", () => {
  const publish = (more: Record<string, unknown>) =>
    validateSocialProfilePublish({ handle: "dresser", display_name: "X", owner_public_key: makeOwner().publicB64, ...more });

  test("happy path: text and inline object both store as canonical JSON text", () => {
    const fromText = publish({ avatar_kind: "created", avatar_recipe: GOOD_RECIPE_TEXT, avatar_zone: "lounge" });
    assert.ok(fromText.ok);
    assert.equal(fromText.value.avatar_kind, "created");
    assert.equal(fromText.value.avatar_zone, "lounge");
    // stored canonically: fixed key order, so the same recipe always
    // stores as the same string
    assert.equal(fromText.value.avatar_recipe, JSON.stringify({ style: "soulsync", parts: GOOD_PARTS }));
    assert.deepEqual(parseSocialAvatarRecipe(fromText.value.avatar_recipe), GOOD_RECIPE);

    const messy = `{ "parts": ${JSON.stringify(GOOD_PARTS)}, "style": "soulsync" }`;
    const fromObject = publish({ avatar_recipe: GOOD_RECIPE });
    const fromMessyText = publish({ avatar_recipe: messy });
    assert.ok(fromObject.ok && fromMessyText.ok);
    assert.equal(fromObject.value.avatar_recipe, fromText.value.avatar_recipe);
    assert.equal(fromMessyText.value.avatar_recipe, fromText.value.avatar_recipe);

    for (const style of SOCIAL_AVATAR_STYLES) {
      const r = publish({ avatar_recipe: JSON.stringify({ style, parts: GOOD_PARTS }) });
      assert.ok(r.ok, style);
    }
    // the top index in every category is valid; "none" (0) is valid
    // in the three categories that carry it
    const edges = publish({ avatar_recipe: JSON.stringify({ style: "chibi", parts: { head: 14, body: 14, hair: 14, shirt: 14, pants: 14, shoes: 14, glasses: 0, earrings: 0, makeup: 0 } }) });
    assert.ok(edges.ok);
  });

  test("absent is not the same as null, for all three fields", () => {
    const plain = publish({});
    assert.ok(plain.ok);
    assert.deepEqual([plain.value.avatar_kind, plain.value.avatar_recipe, plain.value.avatar_zone], [undefined, undefined, undefined]);
    const cleared = publish({ avatar_kind: null, avatar_recipe: null, avatar_zone: null });
    assert.ok(cleared.ok);
    assert.deepEqual([cleared.value.avatar_kind, cleared.value.avatar_recipe, cleared.value.avatar_zone], [null, null, null]);
  });

  test("kind and zone: only names from the lists", () => {
    for (const avatar_kind of SOCIAL_AVATAR_KINDS) assert.ok(publish({ avatar_kind }).ok, avatar_kind);
    for (const avatar_zone of SOCIAL_AVATAR_ZONES) assert.ok(publish({ avatar_zone }).ok, avatar_zone);
    for (const bad of [{ avatar_kind: "hologram" }, { avatar_kind: "" }, { avatar_kind: 3 },
      { avatar_zone: "marquee" }, { avatar_zone: "moon" }, { avatar_zone: ["plaza"] }]) {
      const r = publish(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.match((r as { errors: string[] }).errors.join(), /^(avatar_kind|avatar_zone) must be one of: /);
    }
  });

  test("recipe rejections: oversize, bad JSON, unknown style, key shape, index range", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      // a valid recipe padded past the 1 KB cap is refused as stored text
      [{ avatar_recipe: GOOD_RECIPE_TEXT + " ".repeat(1024) }, /avatar_recipe must be at most 1024 bytes/],
      [{ avatar_recipe: "{not json" }, /avatar_recipe must be valid JSON/],
      [{ avatar_recipe: "[1,2]" }, /avatar_recipe must be a JSON object/],
      [{ avatar_recipe: JSON.stringify({ style: "dbz", parts: GOOD_PARTS }) }, /avatar_recipe\.style must be one of: /],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync" }) }, /avatar_recipe must have exactly the fields: style, parts/],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: GOOD_PARTS, extra: 1 }) }, /avatar_recipe must have exactly the fields: style, parts/],
      // missing category
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { head: 1, body: 1, hair: 1, shirt: 1, pants: 1, shoes: 1, glasses: 0, earrings: 0 } }) }, /avatar_recipe\.parts must name exactly the categories: /],
      // extra category alongside all nine
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, hat: 2 } }) }, /avatar_recipe\.parts must name exactly the categories: /],
      // wrong category name in place of a real one
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, hat: 2, makeup: undefined } }) }, /avatar_recipe\.parts must name exactly the categories: /],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, head: 15 } }) }, /avatar_recipe\.parts\.head must be an integer between 0 and 14/],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, hair: -1 } }) }, /avatar_recipe\.parts\.hair must be an integer between 0 and 14/],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, shirt: 2.5 } }) }, /avatar_recipe\.parts\.shirt must be an integer between 0 and 14/],
      [{ avatar_recipe: JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, shoes: "5" } }) }, /avatar_recipe\.parts\.shoes must be an integer between 0 and 14/],
    ];
    for (const [bad, pattern] of cases) {
      const r = publish(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.match((r as { errors: string[] }).errors.join(), pattern, JSON.stringify(bad));
    }
  });
});

/* ---------------- profile routes ---------------- */

describe("avatar fields on profiles", () => {
  test("create defaults, then kept, changed and cleared across publishes", async () => {
    const { app, nodeA, nodeB } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const tB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();

    // a create that never mentions avatars: the defaults show
    const plain = await mustCreate(app, tA, nodeA, "plain", makeOwner(), { handle: "plainface" });
    assert.deepEqual([plain.avatar_kind, plain.avatar_recipe, plain.avatar_zone], ["photo", null, "plaza"]);

    const made = await mustCreate(app, tA, nodeA, "dressed", owner, {
      handle: "townie", avatar_kind: "created", avatar_recipe: GOOD_RECIPE_TEXT, avatar_zone: "lounge",
    });
    assert.equal(made.avatar_kind, "created");
    assert.deepEqual(made.avatar_recipe, GOOD_RECIPE);
    assert.equal(made.avatar_zone, "lounge");

    const see = async () => (await (await tokenCall(app, tB, nodeB, "GET", "/v1/social/profiles/by-handle/townie")).json()) as Record<string, unknown>;
    let seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["created", GOOD_RECIPE, "lounge"]);

    // a publish without the fields (an older SoulSync) keeps them all
    await mustUpdate(app, tA, nodeA, "dressed", owner, { handle: "townie" });
    seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["created", GOOD_RECIPE, "lounge"]);

    // switching the face to photo keeps the recipe: switching back
    // restores the created avatar exactly
    await mustUpdate(app, tA, nodeA, "dressed", owner, { handle: "townie", avatar_kind: "photo" });
    seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe], ["photo", GOOD_RECIPE]);
    await mustUpdate(app, tA, nodeA, "dressed", owner, { handle: "townie", avatar_kind: "created", avatar_zone: "arcade" });
    seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["created", GOOD_RECIPE, "arcade"]);

    // explicit nulls clear all three back to the defaults
    await mustUpdate(app, tA, nodeA, "dressed", owner, { handle: "townie", avatar_kind: null, avatar_recipe: null, avatar_zone: null });
    seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["photo", null, "plaza"]);
  });

  test("a bad recipe or zone is a coded 400 at the route, not a 500", async () => {
    const { app, nodeA } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const owner = makeOwner();
    const badRecipe = JSON.stringify(profileBody(owner, "bad", { handle: "badrecipe", avatar_recipe: JSON.stringify({ style: "dbz", parts: GOOD_PARTS }) }));
    const res = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/bad", badRecipe);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; details: string[] };
    assert.equal(body.error, "invalid_social_profile");
    assert.match(body.details.join(), /avatar_recipe\.style must be one of: /);

    const badZone = JSON.stringify(profileBody(owner, "bad2", { handle: "badzone", avatar_zone: "marquee" }));
    const res2 = await tokenCall(app, tA, nodeA, "PUT", "/v1/social/profiles/bad2", badZone);
    assert.equal(res2.status, 400);
    assert.match(((await res2.json()) as { details: string[] }).details.join(), /avatar_zone must be one of: /);
  });

  test("garbage stored values project as the defaults, never break the view", async () => {
    const { app, fake, nodeA, nodeB } = await setup();
    const tA = await exchangeForToken(app, RAW_A, nodeA);
    const tB = await exchangeForToken(app, RAW_B, nodeB);
    const owner = makeOwner();
    await mustCreate(app, tA, nodeA, "g", owner, {
      handle: "garbage", avatar_kind: "created", avatar_recipe: GOOD_RECIPE_TEXT, avatar_zone: "record_store",
    });
    const row = fake.socialProfileRows.find((r) => r.handle === "garbage")!;
    const see = async () => (await (await tokenCall(app, tB, nodeB, "GET", "/v1/social/profiles/by-handle/garbage")).json()) as Record<string, unknown>;

    // values no current client would write, however they got there
    row.avatarKind = "hologram";
    row.avatarRecipe = "{not json";
    row.avatarZone = "moon";
    let seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["photo", null, "plaza"]);

    // a well-formed recipe in a style this SIN no longer knows
    row.avatarKind = "created";
    row.avatarRecipe = JSON.stringify({ style: "from_the_future", parts: GOOD_PARTS });
    row.avatarZone = "theater";
    seen = await see();
    assert.deepEqual([seen.avatar_kind, seen.avatar_recipe, seen.avatar_zone], ["created", null, "theater"]);

    // and one whose index has slid out of the manifest's range
    row.avatarRecipe = JSON.stringify({ style: "soulsync", parts: { ...GOOD_PARTS, head: 99 } });
    seen = await see();
    assert.equal(seen.avatar_recipe, null);
  });
});
