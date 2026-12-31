import { afterEach, beforeEach, expect, it, vi } from "vitest";
import controlWorker from "../src/control";
import { hashHighEntropy, hashLowEntropy } from "../src/crypto";
import { cleanName, expiresText, lastUsedText, requestedText } from "../src/owner-pages";
import { addPasskey, createDeviceAuthorization, listApiTokens } from "../src/store";
import type { ControlEnv } from "../src/types";
import { createFakeD1, type FakeD1 } from "./fake-d1";
import { TestBrowser, join } from "./owner";
import { ADMIN_PASSCODE, CONTROL_HOST, CONTROL_POLICY, PUBLIC_HOST, makeEnv, request } from "./test-env";

// internal/web/owner_pages_test.go checks the same things.

const MINUTE = 60_000;
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let db: FakeD1;
let env: ControlEnv;
const current = () => env;
beforeEach(() => {
  db = createFakeD1();
  env = makeEnv(db);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function requestDevice(id: string, label: string, scopes: string, created = ago(0)): Promise<string> {
  const code = `${id}23456789`.slice(0, 8);
  await createDeviceAuthorization(
    db,
    {
      id, deviceCodeHash: id, deviceSecretHash: id, userCodeHash: await hashLowEntropy(ADMIN_PASSCODE, code), deviceLabel: label, scopes,
      sourceKey: id, sourceHint: "203.0.113.x", status: "pending", createdAt: created, expiresAt: new Date(Date.parse(created) + 10 * MINUTE).toISOString(),
      approvedAt: null, deniedAt: null, lastPollAt: null, pollIntervalSeconds: 5, consumedAt: null,
    },
    5,
    50,
  );
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

async function addToken(id: string, fields: { created?: string; expires?: string; revoked?: string } = {}): Promise<void> {
  await db
    .prepare(`INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, 'pages:read', ?, ?, ?)`)
    .bind(id, await hashHighEntropy(id), id, id, fields.created ?? ago(MINUTE), fields.expires ?? ago(-DAY), fields.revoked ?? null)
    .run();
}

it.each([
  ["FULL", "pages:read pages:write", "approved", "Full access", "It will be able to change or delete every page.", "It can publish now."],
  ["READ", "pages:read", "approved", "Read-only", "It will be able to open and list every page, but not change them.", "It can open pages now."],
  ["DENY", "pages:read", "denied", "Read-only", "", "It has no access to your pages."],
])("approval says what the computer can do: %s", async (id, scopes, decision, access, can, after) => {
  const owner = await TestBrowser.owner(current);
  const code = await requestDevice(id, "Asha's laptop", scopes, ago(2 * MINUTE + 1000));
  const page = await owner.text(`/activate?code=${code.replace("-", "").toLowerCase()}`);
  for (const want of [
    "Approve <bdi>Asha&#39;s laptop</bdi>?", access, can, "2 minutes ago", "203.0.113.x", `<p class="code">${code}</p>`,
    `name="decision" value="approved"`, `name="decision" value="denied"`,
  ]) expect(page).toContain(want);
  const decided = await owner.post("/activate", { code, decision });
  expect(decided.status).toBe(200);
  const html = await decided.text();
  for (const want of ["<bdi>Asha&#39;s laptop</bdi>", after, `href="/admin/tokens"`]) expect(html).toContain(want);
  const again = await owner.post("/activate", { code, decision });
  expect(again.status).toBe(400);
  expect(await again.text()).toContain("That code is invalid or expired.");
});

it("lists only the devices that have access", async () => {
  const owner = await TestBrowser.owner(current);
  expect(await owner.text("/admin/tokens")).toContain("No computer can use your Waymark yet.");
  await addToken("active");
  await addToken("old", { created: ago(80 * DAY) });
  await addToken("revoked", { revoked: ago(0) });
  await addToken("expired", { expires: ago(1000) });
  const html = await owner.text("/admin/tokens");
  for (const want of [
    "These two computers can use your Waymark.", "<bdi>active</bdi>", "<bdi>old</bdi>", "Not used yet",
    "<strong>Not used for 80 days.</strong>", "Pages it published stay up.", "<details",
  ]) expect(html).toContain(want);
  expect(html).not.toMatch(/revoked|expired/);
});

it("removing a computer ends its access and keeps its pages", async () => {
  const owner = await TestBrowser.owner(current);
  const token = (await join(env, await owner.invite("Laptop", "full"))).body.access_token;
  const html = `<!doctype html><html><head><title>T</title><meta name="viewport" content="width=device-width"></head><body>Hi</body></html>`;
  const headers = { Authorization: `Bearer ${token}` };
  const created = await controlWorker.fetch(
    request(CONTROL_HOST, "/api/pages", { method: "POST", headers, body: JSON.stringify({ title: "T", raw: true, html }) }), env);
  const { id } = (await created.json()) as { id: string };
  expect((await owner.post(`/admin/tokens/${(await listApiTokens(db))[0]!.id}/revoke`)).status).toBe(303);
  expect((await controlWorker.fetch(request(CONTROL_HOST, "/api/auth", { headers }), env)).status).toBe(401);
  expect((await db.prepare("SELECT html FROM pages WHERE id = ?").bind(id).first<{ html: string }>())?.html).toBe(html);
});

it("names from other people can't break or fake a page", async () => {
  // internal/web/owner_pages_test.go has the same list.
  const names: [string, string][] = [
    ["</h1><script>alert(1)</script>", "&lt;/h1&gt;&lt;script&gt;alert(1)&lt;/script&gt;"],
    ["abc\u202e\u2066def\u200b", "abcdef"],
    ["מחשב של אשה", "מחשב של אשה"],
    ["क्\u200dष", "क्\u200dष"], // a joiner that Marathi and Hindi need
    ["line\none", "line one"],
    ["\u202e\u200b", "Unnamed"],
    ["W".repeat(120), "W".repeat(120)],
  ];
  const owner = await TestBrowser.owner(current);
  for (const [i, [name, shown]] of names.entries()) {
    const code = await requestDevice(`${String.fromCharCode(65 + i)}AAA`, name, "pages:read");
    const html = await owner.text(`/activate?code=${code}`);
    expect(html).toContain(`>Approve <bdi>${shown}</bdi>?</h1>`);
    expect(html.match(/<script/g)).toHaveLength(1);
  }
  expect(cleanName("a\ufeff\u0085\u2028b")).toBe("a b");
});

it("gives every signed-in page the same way around", async () => {
  const owner = await TestBrowser.owner(current);
  const visitor = await TestBrowser.visitor(current);
  const code = await requestDevice("BARS", "Laptop", "pages:read");
  const pages: Record<string, string> = {};
  for (const path of ["/admin/tokens", "/admin/passkeys", "/activate", "/activate?code=WRONG", `/activate?code=${code}`, "/admin/nothing"]) {
    pages[path] = await owner.text(path);
  }
  pages.approved = await (await owner.post("/activate", { code, decision: "approved" })).text();
  await addPasskey(db, {
    id: "p", credentialId: "p", publicKey: "p", rpId: CONTROL_HOST, label: "Laptop", signCount: 0, backupEligible: false, createdAt: ago(0), lastUsedAt: null,
  });
  pages["passkey list"] = await owner.text("/admin/passkeys");
  for (const [name, html] of Object.entries(pages)) {
    for (const part of [`<a class="home" href="/admin/tokens"`, ">Devices", ">Passkeys", `action="/admin/logout"`]) expect(html, name).toContain(part);
  }
  for (const path of ["/admin/login", "/admin/owner-link", "/join", "/admin/nothing"]) {
    expect(await visitor.text(path), path).not.toContain("Sign out");
  }
});

it("never shows a person an unstyled page", async () => {
  const owner = await TestBrowser.owner(current);
  const check = async (name: string, res: Response, status: number) => {
    const html = await res.text();
    expect([name, res.status, res.headers.get("Content-Type")]).toEqual([name, status, "text/html; charset=utf-8"]);
    expect(html, name).toContain(`href="/admin/style.css"`);
    expect(html, name).toContain("<h1>");
  };
  await check("unknown page", await owner.get("/admin/nothing"), 404);
  await check("a form's address", await owner.get("/admin/logout"), 404);
  await check("the bare control address", await owner.get("/"), 421);
  await check("a published page's path", await owner.get("/p/abcdefghijkl"), 421);
  await check("wrong code", await owner.get("/activate?code=WRONG"), 200);
  await check("expired form", await owner.post("/activate", { csrf: "old" }), 403);
  await check("another origin", await owner.post("/activate", {}, `http://${PUBLIC_HOST}`), 403);
  await check("broken form", await owner.post("/activate", { x: "x".repeat(70_000) }), 400);
  await check("no decision", await owner.post("/activate"), 400);
  for (let i = 0; i < 20; i++) await owner.get("/activate?code=WRONG");
  await check("too many codes", await owner.get("/activate?code=WRONG"), 429);
  const visitor = await TestBrowser.visitor(current);
  for (let i = 0; i < 5; i++) await visitor.post("/admin/login", { passcode: "guess" });
  await check("too many guesses", await visitor.post("/admin/login", { passcode: "guess" }), 429);
  for (let i = 0; i < 10; i++) await new TestBrowser(current).get("/admin/login");
  await check("too many sessions", await new TestBrowser(current).get("/admin/login"), 429);

  vi.spyOn(console, "error").mockImplementation(() => {});
  env = { ...env, DB: { prepare: () => { throw new Error("D1 is down"); }, batch: () => Promise.reject(new Error("D1 is down")) } };
  await check("broken database", await owner.get("/admin/login"), 500);
  env = makeEnv(db);
  // Programs keep getting what they can read.
  expect((await owner.get("/api/nothing")).headers.get("Content-Type")).not.toContain("html");
});

it("serves the policy, the font, its licence, and the stylesheet", async () => {
  const owner = await TestBrowser.owner(current);
  for (const path of ["/admin/login", "/admin/tokens", "/admin/passkeys", "/activate", "/join", "/admin/nothing", "/"]) {
    const res = await owner.get(path);
    expect([path, res.headers.get("Content-Security-Policy"), res.headers.get("Cache-Control")]).toEqual([path, CONTROL_POLICY, "no-store"]);
    expect(await res.text(), path).not.toMatch(/<style|\sstyle=|\son\w+=|javascript:/i);
  }
  const forever = "public, max-age=31536000, immutable";
  for (const [path, type, caching] of [
    ["/admin/overpass.woff2", "font/woff2", forever],
    ["/admin/overpass-OFL.txt", "text/plain; charset=utf-8", forever],
    ["/admin/style.css", "text/css; charset=utf-8", "no-store"],
    ["/favicon.svg", "image/svg+xml", "public, max-age=86400"],
  ] as const) {
    const res = await owner.get(path);
    expect([path, res.status, res.headers.get("Content-Type"), res.headers.get("Cache-Control")]).toEqual([path, 200, type, caching]);
    if (path.startsWith("/admin/")) expect((await controlWorker.fetch(request(PUBLIC_HOST, path), env)).status).toBe(421);
  }
  const font = new Uint8Array(await (await owner.get("/admin/overpass.woff2")).arrayBuffer());
  expect([new TextDecoder().decode(font.slice(0, 4)), font.length]).toEqual(["wOF2", 23768]);
  expect((await owner.text("/admin/style.css")).match(/url\([^)]*\)|@import/g)).toEqual([`url("overpass.woff2")`]);
});

it("names this server's owner link command", async () => {
  const browser = await TestBrowser.visitor(current);
  const login = await browser.text("/admin/login");
  const used = await (await browser.post("/admin/owner-link", { secret: "used" })).text();
  for (const html of [login, used]) {
    expect(html).toContain("npm run owner-link");
    expect(html).not.toContain("docker");
  }
  expect(used).toContain("This link no longer works");
  expect(used).toContain("Sign in with the passcode instead");
});

it("never leads back to a form's address after signing in again", async () => {
  const visitor = await TestBrowser.visitor(current);
  // internal/web/owner_pages_test.go has the same list.
  for (const [path, want] of [
    ["/admin/invites", "/admin/tokens"], ["/admin/invites/x/cancel", "/admin/tokens"], ["/admin/tokens/x/revoke", "/admin/tokens"],
    ["/admin/passkeys/x/remove", "/admin/passkeys"], ["/activate", "/activate"],
  ] as const) {
    expect((await visitor.post(path)).headers.get("Location"), path).toBe(`/admin/login?next=${encodeURIComponent(want)}`);
  }
});

it("lists working passkeys first", async () => {
  const owner = await TestBrowser.owner(current);
  for (const [i, host] of ["old.example.com", CONTROL_HOST].entries()) {
    await addPasskey(db, {
      id: host, credentialId: host, publicKey: "a", rpId: host, label: host, signCount: 0, backupEligible: false, createdAt: ago(-i * MINUTE), lastUsedAt: null,
    });
  }
  const html = await owner.text("/admin/passkeys");
  expect(html.indexOf(`<bdi>${CONTROL_HOST}`)).toBeGreaterThan(0);
  expect(html.indexOf(`<bdi>${CONTROL_HOST}`)).toBeLessThan(html.indexOf("<bdi>old.example.com"));
});

it("writes times like sentences", () => {
  const now = "2026-12-31T12:00:00.000Z";
  // internal/web/owner_pages_test.go has the same list.
  for (const [then, want] of [
    ["2026-12-31T00:00:00Z", "Last used today"],
    ["2026-12-30T23:59:59Z", "Last used yesterday"],
    ["2026-12-28T12:00:00Z", "Last used 3 days ago"],
    ["2026-12-25T00:00:00Z", "Last used 6 days ago"],
    ["2026-12-24T23:00:00Z", "Last used Dec 24, 2026"],
    ["2027-01-01T00:00:00Z", "Last used today"], // a clock that was ahead
  ] as const) expect(lastUsedText(then, now)).toBe(want);
  const at = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
  for (const [ms, want] of [[0, "Just now"], [59_000, "Just now"], [MINUTE, "1 minute ago"], [10 * MINUTE - 1000, "9 minutes ago"]] as const) {
    expect(requestedText(at(-ms), now)).toBe(want);
  }
  for (const [ms, want] of [[DAY, "Expires in 24 hours"], [23 * 60 * MINUTE + MINUTE, "Expires in 23 hours"], [90 * MINUTE, "Expires in 1 hour"], [MINUTE, "Expires in less than an hour"]] as const) {
    expect(expiresText(at(ms), now)).toBe(want);
  }
});
