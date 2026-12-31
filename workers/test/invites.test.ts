import { afterEach, beforeEach, expect, it, vi } from "vitest";
import controlWorker from "../src/control";
import { hashHighEntropy } from "../src/crypto";
import { createInvite, deleteExpiredAuth, listApiTokens, listInvites, useInvite } from "../src/store";
import type { ControlEnv, D1PreparedLike } from "../src/types";
import { createFakeD1, type FakeD1 } from "./fake-d1";
import { TestBrowser, inviteSecret, join } from "./owner";
import { CONTROL_HOST, PUBLIC_HOST, jsonRequest, makeEnv, request } from "./test-env";

// internal/web/invites_test.go and internal/store/invites_test.go check the same rules.

let db: FakeD1;
let env: ControlEnv;
const current = () => env;
const SPENT = { status: 400, body: { error: "invalid_invite" } };

beforeEach(() => {
  db = createFakeD1();
  env = makeEnv(db);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const bearer = (method: string, path: string, token: unknown, body?: string) =>
  controlWorker.fetch(request(CONTROL_HOST, path, { method, body, headers: { Authorization: `Bearer ${token}` } }), env);
const token = (id: string) => ({
  id, tokenHash: id, displayPrefix: id, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});
const invite = (id: string, ms = 3_600_000) => ({
  id, deviceLabel: "Laptop", scopes: "pages:read", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + ms).toISOString(),
});

it.each([
  ["read", "pages:read", 403],
  ["full", "pages:read pages:write", 400],
  [undefined, "pages:read", 403], // read-only is the default
  ["admin", "pages:read", 403], // and the answer to nonsense
])("access %s gives one computer the invite's name and %s", async (access, scope, create) => {
  const owner = await TestBrowser.owner(current);
  const secret = await owner.invite(" Kitchen laptop ", access);
  const { status, body } = await join(env, secret);
  expect([status, body.scope, body.device_label, body.expires_in]).toEqual([200, scope, "Kitchen laptop", 90 * 86400]);
  const info = await bearer("GET", "/api/auth", body.access_token);
  expect(await info.json()).toMatchObject({ ok: true, label: "Kitchen laptop", scopes: scope.split(" ") });
  expect((await bearer("POST", "/api/pages", body.access_token, "{}")).status).toBe(create);
  const devices = await owner.text("/admin/tokens");
  expect(devices).toContain("<h2><bdi>Kitchen laptop</bdi></h2>");
  expect(devices).not.toContain("Open invites");
  expect(await join(env, secret)).toEqual(SPENT);
});

it("shows the secret once and stores only its hash", async () => {
  const owner = await TestBrowser.owner(current);
  const secret = await owner.invite("Kitchen laptop", "full");
  const devices = await owner.text("/admin/tokens");
  expect(devices).not.toContain(secret);
  expect(devices).toContain("Open invites");
  expect(devices).toContain("Expires in 24 hours");
  const rows = JSON.stringify((await db.prepare("SELECT * FROM invites").all()).results);
  expect(rows).not.toContain(secret);
  expect(rows).toContain(await hashHighEntropy(secret));
});

it("spends nothing when the link is opened in a browser", async () => {
  const secret = await (await TestBrowser.owner(current)).invite("Kitchen laptop");
  for (let i = 0; i < 3; i++) {
    const res = await controlWorker.fetch(request(CONTROL_HOST, "/join"), env);
    const html = await res.text();
    expect([res.status, res.headers.get("Set-Cookie")]).toEqual([200, null]);
    expect(html).toContain("waymark join");
    expect(html).not.toContain("<form");
  }
  expect((await controlWorker.fetch(request(PUBLIC_HOST, "/join"), env)).status).toBe(421);
  expect((await join(env, secret)).status).toBe(200);
});

it("lets only the owner make, list, or cancel invites", async () => {
  const owner = await TestBrowser.owner(current);
  const full = (await join(env, await owner.invite("Full computer", "full"))).body.access_token;
  await owner.invite("Waiting");
  const cancel = `/admin/invites/${(await listInvites(db))[0]!.id}/cancel`;
  const visitor = await TestBrowser.visitor(current);
  for (const path of ["/admin/invites", cancel]) {
    expect((await visitor.post(path, { name: "x" })).status, `${path} without an owner session`).toBe(303);
    // A device token is no owner session, even with full access.
    expect((await bearer("POST", path, full, "name=x")).status, `${path} with a device token`).toBe(303);
    for (const [csrf, origin] of [["", undefined], [visitor.csrf, undefined], [owner.csrf, `http://${PUBLIC_HOST}`], [owner.csrf, "null"]] as const) {
      expect((await owner.post(path, { name: "x", csrf }, origin)).status, `${path} ${origin}`).toBe(403);
    }
  }
  const list = await bearer("GET", "/admin/tokens", full);
  expect(list.status).toBe(303);
  expect(await list.text()).not.toContain("Waiting");
  expect((await listInvites(db)).map((i) => i.deviceLabel)).toEqual(["Waiting"]);
});

it("refuses cancelled, wrong, and expired invites", async () => {
  const owner = await TestBrowser.owner(current);
  const secret = await owner.invite("Cancelled");
  const cancel = `/admin/invites/${(await listInvites(db))[0]!.id}/cancel`;
  for (let i = 0; i < 2; i++) expect((await owner.post(cancel)).status).toBe(303); // twice is harmless
  for (const wrong of ["", "wrong", secret, await hashHighEntropy(secret)]) expect(await join(env, wrong)).toEqual(SPENT);

  const made = async (ago: number) => {
    vi.useFakeTimers({ now: Date.now() - ago, toFake: ["Date"] });
    const old = await owner.invite(`made ${ago} ago`);
    vi.useRealTimers();
    return old;
  };
  const DAY = 86_400_000;
  // The owner's session has to be older than both.
  await db.prepare("UPDATE admin_sessions SET created_at = ?").bind(new Date(Date.now() - 2 * DAY).toISOString()).run();
  const [expired, last] = [await made(DAY + 1000), await made(DAY - 60_000)];
  const devices = await owner.text("/admin/tokens");
  expect(devices).not.toContain(`made ${DAY + 1000} ago`);
  expect(devices).toContain("Expires in less than an hour");
  expect(await join(env, expired)).toEqual(SPENT);
  expect((await join(env, last)).status).toBe(200);
});

it("gives one token when many computers join at once", async () => {
  const secret = await (await TestBrowser.owner(current)).invite("Kitchen laptop");
  const results = await Promise.all(Array.from({ length: 8 }, () => join(env, secret)));
  expect(results.filter((r) => r.body.access_token)).toHaveLength(1);
  expect(await listApiTokens(db)).toHaveLength(1);
});

it("doesn't rely on changes() carrying over between batch statements", async () => {
  const forgetful: ControlEnv["DB"] = {
    prepare: (query) => db.prepare(query),
    batch: async <T>(statements: D1PreparedLike[]) =>
      (await db.batch<T>(statements.flatMap((s) => [s, db.prepare("DELETE FROM passkeys WHERE 0")]))).filter((_, i) => i % 2 === 0),
  };
  await createInvite(db, invite("a", -1000), "a", 20);
  expect(await useInvite(forgetful, "a", token("one"))).toBeNull();
  await createInvite(db, invite("b"), "b", 20);
  expect(await useInvite(forgetful, "b", token("two"))).toEqual({ deviceLabel: "Laptop", scopes: "pages:read" });
  expect(await useInvite(forgetful, "b", token("three"))).toBeNull();
  expect((await listApiTokens(db)).map((t) => t.id)).toEqual(["two"]);
});

it.each([
  ["adding the token", "BEFORE INSERT ON api_tokens"],
  ["spending the invite", "BEFORE DELETE ON invites"],
])("leaves the invite open when %s fails", async (_, when) => {
  await createInvite(db, invite("a"), "a", 20);
  await db.prepare(`CREATE TRIGGER fail ${when} BEGIN SELECT raise(ABORT, 'full'); END`).run();
  await expect(useInvite(db, "a", token("one"))).rejects.toThrow("full");
  await db.prepare("DROP TRIGGER fail").run();
  expect([await listApiTokens(db), (await listInvites(db)).length]).toEqual([[], 1]);
  expect(await useInvite(db, "a", token("one"))).not.toBeNull();
});

it("refuses an invite that expires while waiting for the database, and sweeps it", async () => {
  await createInvite(db, invite("a", 80), "a", 20);
  const slow: ControlEnv["DB"] = {
    prepare: (query) => db.prepare(query),
    batch: async (statements) => (await new Promise((done) => setTimeout(done, 200)), db.batch(statements)),
  };
  expect(await useInvite(slow, "a", token("one"))).toBeNull();
  expect(await listApiTokens(db)).toEqual([]);
  expect(await deleteExpiredAuth(db, new Date().toISOString())).toBe(1);
});

it("limits tries and caps open invites", async () => {
  const owner = await TestBrowser.owner(current);
  for (let i = 0; i < 20; i++) await owner.invite(`Computer ${i}`);
  const refused = await owner.post("/admin/invites", { name: "One more" });
  const html = await refused.text();
  expect([refused.status, inviteSecret(html)]).toEqual([409, undefined]);
  expect(html).toContain("Cancel one first");
  await owner.post(`/admin/invites/${(await listInvites(db))[0]!.id}/cancel`);
  // Parallel requests can't pass the cap together either.
  const made = await Promise.all([1, 2, 3].map((i) => createInvite(db, invite(`p${i}`), `p${i}`, 20)));
  expect(made.filter(Boolean)).toHaveLength(1);
  await db.prepare("DELETE FROM invites WHERE id LIKE 'p%'").run();
  const secret = await owner.invite("One more");

  await db.prepare("DELETE FROM rate_limits").run();
  for (let i = 0; i < 20; i++) expect((await join(env, "wrong")).status).toBe(400);
  expect(await join(env, secret)).toEqual({ status: 429, body: { error: "rate_limited" } });
  await db.prepare("DELETE FROM rate_limits").run();
  expect((await join(env, secret)).status).toBe(200);
});

it("needs a name, and goes back to the list on a reload", async () => {
  const owner = await TestBrowser.owner(current);
  for (const name of ["", "  ", "\u200b\u202e", "é".repeat(61)]) {
    const res = await owner.post("/admin/invites", { name });
    expect(res.status, JSON.stringify(name)).toBe(400);
    expect(await res.text()).toContain('aria-invalid="true"');
  }
  expect(await listInvites(db)).toEqual([]);
  const reload = await owner.get("/admin/invites");
  expect([reload.status, reload.headers.get("Location")]).toEqual([303, "/admin/tokens"]);
});

it("refuses other fields in the join request", async () => {
  const res = await controlWorker.fetch(jsonRequest(CONTROL_HOST, "POST", "/api/auth/join", { secret: "x", scopes: ["pages:write"] }), env);
  expect(res.status).toBe(400);
});
