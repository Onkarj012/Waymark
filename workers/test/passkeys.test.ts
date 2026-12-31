import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import controlWorker from "../src/control";
import { hashHighEntropy, hashLowEntropy } from "../src/crypto";
import { requestSource } from "../src/auth";
import { rateLimitAllow } from "../src/ratelimit";
import {
  addPasskey,
  createAdminSession,
  createDeviceAuthorization,
  deleteExpiredAuth,
  listPasskeys,
  removePasskey,
  signInWithPasskey,
  useOwnerLink,
} from "../src/store";
import type { ControlEnv, D1PreparedLike } from "../src/types";
import { TestAuthenticator, USER_PRESENT } from "./authenticator";
import { createFakeD1, type FakeD1 } from "./fake-d1";
import { ADMIN_PASSCODE, CONTROL_HOST, PUBLIC_HOST, extractCsrf, extractSetCookie, formRequest, jsonRequest, makeEnv, request } from "./test-env";

const ORIGIN = `http://${CONTROL_HOST}`;
const LOGIN_OPTIONS = "/admin/login/passkey/options";
const LOGIN = "/admin/login/passkey";
const ADD_OPTIONS = "/admin/passkeys/options";
const ADD = "/admin/passkeys";

let db: FakeD1;
let env: ControlEnv;

beforeEach(() => {
  db = createFakeD1();
  env = makeEnv(db);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One browser with its own session on the control origin. */
class Browser {
  cookie = "";
  csrf = "";

  static async open(): Promise<Browser> {
    await db.prepare("DELETE FROM rate_limits").run(); // each browser stands for a new source
    const browser = new Browser();
    const page = await controlWorker.fetch(request(CONTROL_HOST, "/admin/login"), env);
    browser.cookie = extractSetCookie(page);
    browser.csrf = extractCsrf(await page.text());
    return browser;
  }

  async post(path: string, fields: Record<string, string> = {}, origin = ORIGIN): Promise<Response> {
    return this.keep(
      await controlWorker.fetch(formRequest(CONTROL_HOST, path, { csrf: this.csrf, ...fields }, { origin, cookie: this.cookie }), env),
    );
  }

  /** Stores a new session cookie, as a browser does. */
  async keep(res: Response): Promise<Response> {
    if (res.headers.has("Set-Cookie")) {
      this.cookie = extractSetCookie(res);
      this.csrf = await hashLowEntropy(ADMIN_PASSCODE, `csrf:${this.cookie.split("=")[1]}`);
    }
    return res;
  }

  /** Posts a form whose body only finishes arriving after ms have passed. */
  async postSlowly(path: string, fields: Record<string, string>, ms: number): Promise<Response> {
    const body = new TextEncoder().encode(new URLSearchParams({ csrf: this.csrf, ...fields }).toString());
    return controlWorker.fetch(slowRequest(path, body, ms, { Cookie: this.cookie, Origin: ORIGIN }), env);
  }

  get(path: string): Promise<Response> {
    return controlWorker.fetch(request(CONTROL_HOST, path, { cookie: this.cookie }), env);
  }

  async signedIn(): Promise<boolean> {
    return (await this.get("/admin/tokens")).status === 200;
  }

  async challenge(path: string): Promise<string> {
    const res = await this.post(path);
    expect(res.status).toBe(200);
    return ((await res.json()) as { challenge: string }).challenge;
  }

  async useOwnerLink(): Promise<this> {
    expect((await this.post("/admin/owner-link", { secret: await newOwnerSecret() })).status).toBe(303);
    return this;
  }

  async addPasskey(device: TestAuthenticator, label: string): Promise<void> {
    const res = await this.post(ADD, { label, credential: device.create(await this.challenge(ADD_OPTIONS)) });
    expect(res.status).toBe(303);
  }
}

async function newOwnerSecret(): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  await db
    .prepare("INSERT INTO owner_links (secret_hash, created_at, expires_at) VALUES (?, ?, ?)")
    .bind(await hashHighEntropy(secret), new Date().toISOString(), new Date(Date.now() + 600_000).toISOString())
    .run();
  return secret;
}

function slowRequest(path: string, body: Uint8Array, ms: number, headers: Record<string, string> = {}): Request {
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        skipAhead(ms);
        controller.enqueue(body);
        controller.close();
      },
    },
    { highWaterMark: 0 }, // nothing is read until the handler asks
  );
  return request(CONTROL_HOST, path, { method: "POST", body: stream, headers, duplex: "half" } as RequestInit);
}

function skipAhead(ms: number): void {
  vi.useFakeTimers({ now: Date.now() + ms, toFake: ["Date"] });
}

describe("owner links", () => {
  it("signs in once, and opening the page spends nothing", async () => {
    const secret = await newOwnerSecret();
    const [first, second] = [await Browser.open(), await Browser.open()];
    for (let i = 0; i < 3; i++) expect((await first.get("/admin/owner-link")).status).toBe(200);
    expect(await first.signedIn()).toBe(false);

    const used = await first.post("/admin/owner-link", { secret });
    expect(used.status).toBe(303);
    expect(used.headers.get("Set-Cookie")).toContain("Max-Age=2592000");
    expect(await first.signedIn()).toBe(true);

    const again = await second.post("/admin/owner-link", { secret });
    expect(again.status).toBe(401);
    expect(await again.text()).toContain("already used or has expired");
    expect(await second.signedIn()).toBe(false);
  });

  it("refuses wrong and expired secrets", async () => {
    const secret = await newOwnerSecret();
    const browser = await Browser.open();
    for (const wrong of ["", "wrong", secret.slice(0, 42), await hashHighEntropy(secret)]) {
      expect((await browser.post("/admin/owner-link", { secret: wrong })).status).toBe(401);
    }
    skipAhead(601_000);
    expect((await browser.post("/admin/owner-link", { secret })).status).toBe(401);
    expect(await browser.signedIn()).toBe(false);
  });

  it("needs the exact origin and a CSRF token, and a refused post spends nothing", async () => {
    const secret = await newOwnerSecret();
    const browser = await Browser.open();
    expect((await browser.post("/admin/owner-link", { secret }, `http://${PUBLIC_HOST}`)).status).toBe(403);
    expect((await browser.post("/admin/owner-link", { secret, csrf: "bad" })).status).toBe(403);
    expect((await browser.post("/admin/owner-link", { secret })).status).toBe(303);
  });

  it("gives one session when used at the same time", async () => {
    const secret = await newOwnerSecret();
    const browsers: Browser[] = [];
    for (let i = 0; i < 8; i++) browsers.push(await Browser.open());
    await Promise.all(browsers.map((b) => b.post("/admin/owner-link", { secret })));
    const signedIn = await Promise.all(browsers.map((b) => b.signedIn()));
    expect(signedIn.filter(Boolean)).toHaveLength(1);
  });
});

describe("passkey sign-in", () => {
  it("replaces the passcode after the first passkey and keeps existing sessions", async () => {
    const early = await Browser.open();
    expect((await early.post("/admin/login", { passcode: ADMIN_PASSCODE })).status).toBe(303);
    const device = new TestAuthenticator();
    await early.addPasskey(device, "Laptop <b>");
    expect(await early.signedIn()).toBe(true);
    expect(await (await early.get("/admin/passkeys")).text()).toContain("Laptop &lt;b&gt;");

    const browser = await Browser.open();
    const page = await (await browser.get("/admin/login")).text();
    expect(page).toContain("Sign in with a passkey");
    expect(page).not.toContain('name="passcode"');
    const right = await browser.post("/admin/login", { passcode: ADMIN_PASSCODE });
    const wrong = await browser.post("/admin/login", { passcode: "guess" });
    expect([right.status, wrong.status]).toEqual([403, 403]);
    const body = await right.text();
    expect(body).toContain("no longer signs you in");
    // The refusal must not reveal whether the passcode was right.
    expect(await wrong.text()).toBe(body);
    expect(await browser.signedIn()).toBe(false);

    const next = "/activate?code=ABCD-EFGH";
    const res = await browser.post(LOGIN, { next, credential: device.get(await browser.challenge(LOGIN_OPTIONS)) });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe(next);
    expect(await browser.signedIn()).toBe(true);
  });

  describe("refusals", () => {
    let device: TestAuthenticator;
    beforeEach(async () => {
      device = new TestAuthenticator();
      await (await (await Browser.open()).useOwnerLink()).addPasskey(device, "Laptop");
    });

    async function expectRefused(browser: Browser, credential: string): Promise<void> {
      expect((await browser.post(LOGIN, { credential })).status).toBe(401);
      expect(await browser.signedIn()).toBe(false);
    }

    it.each<[string, () => Partial<TestAuthenticator>]>([
      ["wrong origin", () => ({ origin: `http://${PUBLIC_HOST}` })],
      ["wrong port", () => ({ origin: `${ORIGIN}:8080` })],
      ["wrong RP ID", () => ({ rpId: "localhost" })],
      ["no user verification", () => ({ flags: USER_PRESENT })],
      ["wrong key", () => ({ privateKey: new TestAuthenticator().privateKey })],
      ["unknown passkey", () => ({ id: randomBytes(32) })],
      ["copied passkey", () => ({ count: 0 })],
    ])("%s", async (_, overrides) => {
      const browser = await Browser.open();
      await expectRefused(browser, device.with(overrides()).get(await browser.challenge(LOGIN_OPTIONS)));
    });

    it("wrong, missing, and another session's challenge", async () => {
      const [browser, other] = [await Browser.open(), await Browser.open()];
      await expectRefused(browser, device.get(randomBytes(32).toString("base64url")));
      await browser.challenge(LOGIN_OPTIONS);
      await expectRefused(browser, device.get(randomBytes(32).toString("base64url")));
      await expectRefused(browser, device.get(await other.challenge(LOGIN_OPTIONS)));
    });

    it("expired challenge", async () => {
      const browser = await Browser.open();
      const answer = device.get(await browser.challenge(LOGIN_OPTIONS));
      skipAhead(301_000);
      await expectRefused(browser, answer);
    });

    it("reused challenge, even after a failed attempt", async () => {
      const browser = await Browser.open();
      const challenge = await browser.challenge(LOGIN_OPTIONS);
      await expectRefused(browser, "{}");
      await expectRefused(browser, device.get(challenge));
    });

    it("missing CSRF token", async () => {
      const browser = await Browser.open();
      browser.csrf = "";
      expect((await browser.post(LOGIN_OPTIONS)).status).toBe(403);
      expect((await browser.post(LOGIN)).status).toBe(403);
    });
  });
});

describe("managing passkeys", () => {
  it.each<[string, Partial<TestAuthenticator>]>([
    ["wrong origin", { origin: `http://${PUBLIC_HOST}` }],
    ["wrong RP ID", { rpId: "localhost" }],
    ["no user verification", { flags: USER_PRESENT }],
  ])("refuses to add one with %s", async (_, overrides) => {
    const browser = await (await Browser.open()).useOwnerLink();
    const credential = new TestAuthenticator().with(overrides).create(await browser.challenge(ADD_OPTIONS));
    expect((await browser.post(ADD, { label: "x", credential })).status).toBe(400);
    expect(await listPasskeys(db)).toHaveLength(0);
  });

  it("refuses wrong, reused, sign-in, and expired challenges", async () => {
    const browser = await (await Browser.open()).useOwnerLink();
    const device = new TestAuthenticator();
    const challenge = await browser.challenge(ADD_OPTIONS);
    for (const value of [randomBytes(32).toString("base64url"), challenge, await browser.challenge(LOGIN_OPTIONS)]) {
      expect((await browser.post(ADD, { label: "x", credential: device.create(value) })).status).toBe(400);
    }
    const credential = device.create(await browser.challenge(ADD_OPTIONS));
    skipAhead(301_000);
    expect((await browser.post(ADD, { label: "x", credential })).status).toBe(400);
    expect(await listPasskeys(db)).toHaveLength(0);
  });

  it("needs an owner session, the exact origin, and a CSRF token", async () => {
    const admin = await (await Browser.open()).useOwnerLink();
    await admin.addPasskey(new TestAuthenticator(), "One");
    await admin.addPasskey(new TestAuthenticator(), "Two");
    const visitor = await Browser.open();
    for (const path of [ADD_OPTIONS, ADD, `${ADD}/${(await listPasskeys(db))[0]!.id}/remove`]) {
      const signedOut = await visitor.post(path, { label: "x" });
      expect(signedOut.status).toBe(303);
      expect(signedOut.headers.get("Location")).toContain("/admin/login");
      expect((await admin.post(path, { label: "x", csrf: "" })).status).toBe(403);
      expect((await admin.post(path, { label: "x", csrf: visitor.csrf })).status).toBe(403);
      expect((await admin.post(path, { label: "x" }, `http://${PUBLIC_HOST}`)).status).toBe(403);
    }
    expect(await listPasskeys(db)).toHaveLength(2);
  });

  it("keeps the last passkey", async () => {
    const browser = await (await Browser.open()).useOwnerLink();
    await browser.addPasskey(new TestAuthenticator(), "One");
    const first = (await listPasskeys(db))[0]!.id;
    const refused = await browser.post(`${ADD}/${first}/remove`);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Add another passkey");
    await browser.addPasskey(new TestAuthenticator(), "Two");
    expect((await browser.post(`${ADD}/${first}/remove`)).status).toBe(303);
    const [left, ...rest] = await listPasskeys(db);
    expect([left!.label, rest.length]).toEqual(["Two", 0]);
    expect(await removePasskey(db, left!.id, CONTROL_HOST)).toBe("last");
  });

  it("lists a passkey from an old address without bringing the passcode back", async () => {
    await addPasskey(db, {
      id: "old", credentialId: "b2xk", publicKey: "a2V5", rpId: "old.example.com", label: "Old",
      signCount: 0, backupEligible: false, createdAt: new Date().toISOString(), lastUsedAt: null,
    });
    const browser = await Browser.open();
    expect((await browser.post("/admin/login", { passcode: ADMIN_PASSCODE })).status).toBe(403);
    await browser.useOwnerLink();
    expect((await browser.post(`${ADD}/old/remove`)).status).toBe(409);
    await browser.addPasskey(new TestAuthenticator(), "New");
    expect(await (await browser.get(ADD)).text()).toContain("Made for old.example.com");
    const current = (await listPasskeys(db)).find((p) => p.id !== "old")!.id;
    expect((await browser.post(`${ADD}/${current}/remove`)).status).toBe(409);
    expect((await browser.post(`${ADD}/old/remove`)).status).toBe(303);
  });
});

describe("limits, scripts, and upgrades", () => {
  it.each([
    ["/admin/owner-link", 10],
    [LOGIN, 10],
    [LOGIN_OPTIONS, 30],
    [ADD, 20],
    [`${ADD}/none/remove`, 20],
  ])("rate limits %s after %i posts", async (path, limit) => {
    const browser = await (await Browser.open()).useOwnerLink();
    await db.prepare("DELETE FROM rate_limits").run();
    for (let i = 0; i < limit; i++) expect((await browser.post(path)).status).not.toBe(429);
    expect((await browser.post(path)).status).toBe(429);
  });

  it("serves one script, on the control origin only", async () => {
    const script = await controlWorker.fetch(request(CONTROL_HOST, "/admin/sign-in.js"), env);
    expect([script.status, script.headers.get("Content-Type")]).toEqual([200, "text/javascript; charset=utf-8"]);
    expect((await controlWorker.fetch(request(PUBLIC_HOST, "/admin/sign-in.js"), env)).status).toBe(421);
    const browser = await (await Browser.open()).useOwnerLink();
    for (const path of ["/admin/login", "/admin/owner-link", ADD, "/admin/tokens", "/activate"]) {
      const scripts = (await (await browser.get(path)).text()).match(/<script[^>]*>/g);
      expect(scripts, path).toEqual(['<script src="/admin/sign-in.js" defer>']);
    }
  });

  it("sweeps expired links and challenges", async () => {
    await newOwnerSecret();
    await (await Browser.open()).challenge(LOGIN_OPTIONS);
    const count = async () =>
      (await db.prepare("SELECT (SELECT count(*) FROM owner_links) + (SELECT count(*) FROM passkey_challenges) AS n").first<{ n: number }>())!.n;
    await deleteExpiredAuth(db, new Date().toISOString());
    expect(await count()).toBe(2);
    await deleteExpiredAuth(db, new Date(Date.now() + 601_000).toISOString());
    expect(await count()).toBe(0);
  });

  it("upgrades an older database with its devices and sessions intact", async () => {
    db = createFakeD1((name) => name < "0003");
    env = makeEnv(db);
    const [created, expires] = ["2026-12-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"];
    await db
      .prepare(`INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at) VALUES ('t', ?, 'waymark_t', 'Old laptop', 'pages:read', ?, ?)`)
      .bind(await hashHighEntropy("waymark_t.secret"), created, expires)
      .run();
    await db
      .prepare(`INSERT INTO admin_sessions (id, session_hash, authenticated, created_at, expires_at) VALUES ('s', ?, 1, ?, ?)`)
      .bind(await hashLowEntropy(ADMIN_PASSCODE, "old-session"), created, expires)
      .run();
    db.migrate((name) => name >= "0003");

    const old = new Browser();
    old.cookie = "waymark_admin=old-session";
    const check = async () => {
      const token = request(CONTROL_HOST, "/api/auth", { headers: { Authorization: "Bearer waymark_t.secret" } });
      expect((await controlWorker.fetch(token, env)).status).toBe(200);
      expect(await old.signedIn()).toBe(true);
    };
    await check();
    const browser = await Browser.open();
    expect((await browser.post("/admin/login", { passcode: ADMIN_PASSCODE })).status).toBe(303);
    await browser.addPasskey(new TestAuthenticator(), "Laptop");
    await check();
  });
});

describe("parallel requests", () => {
  const all = <T>(count: number, run: (i: number) => Promise<T>) => Promise.all(Array.from({ length: count }, (_, i) => run(i)));

  /** Makes every statement wait a turn, so parallel callers run in lockstep:
   * all of them read before any of them writes. */
  const lockstep = (): ControlEnv["DB"] => {
    const turn = () => new Promise((done) => setImmediate(done));
    const statement = (inner: D1PreparedLike): D1PreparedLike => ({
      bind: (...values) => statement(inner.bind(...values)),
      first: async <T>() => (await turn(), inner.first<T>()),
      run: async <T>() => (await turn(), inner.run<T>()),
      all: async <T>() => (await turn(), inner.all<T>()),
      inner,
    } as D1PreparedLike);
    return {
      prepare: (query) => statement(db.prepare(query)),
      batch: async (statements) => (await turn(), db.batch(statements.map((s) => (s as unknown as { inner: D1PreparedLike }).inner))),
    };
  };

  it("counts a new, a running, and an expired rate window once per request", async () => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const allowed = async (seconds: number) =>
      (await all(100, () => rateLimitAllow(lockstep(), "k", 10, 60, new Date(start + seconds * 1000).toISOString()))).filter(Boolean).length;
    expect(await allowed(0)).toBe(10);
    expect(await allowed(59)).toBe(0);
    expect(await allowed(60)).toBe(10);
  });

  it("keeps the caps on pending devices", async () => {
    const grant = (i: number, sourceKey: string) =>
      createDeviceAuthorization(
        lockstep(),
        {
          id: `${sourceKey}-${i}`, deviceCodeHash: `c-${sourceKey}-${i}`, deviceSecretHash: "s", userCodeHash: `u-${sourceKey}-${i}`,
          deviceLabel: "d", scopes: "pages:read", sourceKey, sourceHint: "", status: "pending", createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(), approvedAt: null, deniedAt: null, lastPollAt: null,
          pollIntervalSeconds: 5, consumedAt: null,
        },
        5,
        50,
      );
    const created = (outcomes: { kind: string }[]) => outcomes.filter((o) => o.kind === "created").length;
    expect(created(await all(20, (i) => grant(i, "one")))).toBe(5);
    expect(created(await all(100, (i) => grant(i, `source-${i}`)))).toBe(45);
  });

  it("caps anonymous sessions without locking out the owner", async () => {
    const owner = await (await Browser.open()).useOwnerLink();
    await all(300, (i) =>
      createAdminSession(lockstep(), {
        id: `visitor-${i}`, sessionHash: `visitor-${i}`, authenticated: false,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 900_000).toISOString(),
      }),
    );
    const anonymous = await db.prepare("SELECT count(*) AS n FROM admin_sessions WHERE authenticated = 0").first<{ n: number }>();
    expect(anonymous!.n).toBeLessThanOrEqual(256);
    expect(await owner.signedIn()).toBe(true);
    const recovering = new Browser();
    const page = await recovering.keep(await controlWorker.fetch(request(CONTROL_HOST, "/admin/owner-link"), env));
    expect(page.status).toBe(200);
    expect(await (await recovering.useOwnerLink()).signedIn()).toBe(true);
  });
});

describe("a body that arrives after expiry", () => {
  it("is refused by every sign-in and by adding a passkey", async () => {
    const device = new TestAuthenticator();
    const cases: [string, string, () => Promise<[Browser, Record<string, string>]>, number, number][] = [
      ["passcode", "/admin/login", async () => [await Browser.open(), { passcode: ADMIN_PASSCODE }], 901_000, 403],
      ["owner link", "/admin/owner-link", async () => [await Browser.open(), { secret: await newOwnerSecret() }], 601_000, 401],
      ["adding a passkey", ADD, async () => {
        const browser = await (await Browser.open()).useOwnerLink();
        return [browser, { label: "x", credential: new TestAuthenticator().create(await browser.challenge(ADD_OPTIONS)) }];
      }, 301_000, 400],
      ["passkey", LOGIN, async () => {
        await (await (await Browser.open()).useOwnerLink()).addPasskey(device, "Laptop");
        const browser = await Browser.open();
        return [browser, { credential: device.get(await browser.challenge(LOGIN_OPTIONS)) }];
      }, 301_000, 401],
    ];
    const results: Record<string, number> = {};
    for (const [name, path, prepare, delay] of cases) {
      const [browser, fields] = await prepare();
      results[name] = (await browser.postSlowly(path, fields, delay)).status;
      vi.useRealTimers();
    }
    expect(results).toEqual(Object.fromEntries(cases.map(([name, , , , status]) => [name, status])));
  });

  it("is refused by device approval and the device token request", async () => {
    const secret = "A".repeat(43);
    const start = async () => {
      const res = await controlWorker.fetch(
        jsonRequest(CONTROL_HOST, "POST", "/api/auth/device/code", { device_secret: secret, device_label: "d", scopes: ["pages:read"] }),
        env,
      );
      return (await res.json()) as { device_code: string; user_code: string };
    };
    const owner = await (await Browser.open()).useOwnerLink();
    const late = await start();
    const approval = await owner.postSlowly("/activate", { code: late.user_code, decision: "approved" }, 601_000);
    vi.useRealTimers();

    const approved = await start();
    expect((await owner.post("/activate", { code: approved.user_code, decision: "approved" })).status).toBe(200);
    const body = new TextEncoder().encode(JSON.stringify({ device_code: approved.device_code, device_secret: secret }));
    const token = await controlWorker.fetch(slowRequest("/api/auth/device/token", body, 601_000), env);
    expect([approval.status, token.status]).toEqual([400, 400]);
  });
});

describe("sessions and sign-in", () => {
  it("refuses a passcode sign-in when a passkey is added after the early check", async () => {
    const browser = await Browser.open();
    let added = false;
    const racing: ControlEnv["DB"] = {
      prepare(query) {
        if (query.includes("UPDATE admin_sessions") && !added) {
          added = true;
          void addPasskey(db, {
            id: "first", credentialId: "Zmlyc3Q", publicKey: "a2V5", rpId: CONTROL_HOST, label: "First",
            signCount: 0, backupEligible: false, createdAt: new Date().toISOString(), lastUsedAt: null,
          });
        }
        return db.prepare(query);
      },
      batch: (statements) => db.batch(statements),
    };
    env = { ...env, DB: racing };
    const res = await browser.post("/admin/login", { passcode: ADMIN_PASSCODE });
    expect(added).toBe(true);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("no longer signs you in");
    expect(await browser.signedIn()).toBe(false);
  });

  it("replaces the cookie on every sign-in", async () => {
    const device = new TestAuthenticator();
    const signIns: [string, string, (b: Browser) => Promise<Record<string, string>>][] = [
      ["passcode", "/admin/login", async () => ({ passcode: ADMIN_PASSCODE })],
      ["owner link", "/admin/owner-link", async () => ({ secret: await newOwnerSecret() })],
      ["passkey", LOGIN, async (b) => ({ credential: device.get(await b.challenge(LOGIN_OPTIONS)) })],
    ];
    for (const [name, path, fields] of signIns) {
      const browser = await Browser.open();
      const old = Object.assign(new Browser(), browser);
      expect((await browser.post(path, await fields(browser))).status, name).toBe(303);
      expect(await browser.signedIn(), name).toBe(true);
      expect(await old.signedIn(), `${name}: old cookie`).toBe(false);
      expect((await old.post("/admin/login", { passcode: ADMIN_PASSCODE })).status, `${name}: old session`).toBe(403);
      // A second tab has the new cookie but its page still has the old token.
      const tab = Object.assign(new Browser(), { cookie: browser.cookie, csrf: old.csrf });
      for (const stale of ["/admin/login", LOGIN_OPTIONS, "/admin/owner-link", "/activate", ADD, "/admin/logout"]) {
        const res = await tab.post(stale);
        expect([stale, res.status, await res.text()]).toEqual([stale, 403, expect.stringContaining("This page has expired.")]);
      }
      if (name === "owner link") await browser.addPasskey(device, "Laptop");
    }
  });
});

describe("sign-in batches", () => {
  const session = async (id: string) => {
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    await createAdminSession(db, { id, sessionHash: `${id}-old`, authenticated: false, createdAt: new Date().toISOString(), expiresAt });
    return { sessionId: id, oldHash: `${id}-old`, newHash: `${id}-new`, expiresAt };
  };
  /** A D1 where changes() doesn't carry over from one statement to the next. */
  const forgetful = (): ControlEnv["DB"] => ({
    prepare: (query) => db.prepare(query),
    batch: async <T>(statements: D1PreparedLike[]) => {
      const results = await db.batch<T>(statements.flatMap((s) => [s, db.prepare("DELETE FROM passkeys WHERE 0")]));
      return results.filter((_, i) => i % 2 === 0);
    },
  });

  it("leaves the counter alone when the session was already replaced", async () => {
    await (await (await Browser.open()).useOwnerLink()).addPasskey(new TestAuthenticator(), "Laptop");
    const [before] = await listPasskeys(db);
    const stale = { ...(await session("s")), oldHash: "replaced" };
    expect(await signInWithPasskey(forgetful(), before!.id, 99, stale)).toBe(false);
    expect(await listPasskeys(db)).toEqual([before]);
    expect(await signInWithPasskey(forgetful(), before!.id, 99, { ...stale, oldHash: "s-old" })).toBe(true);
    expect((await listPasskeys(db))[0]!.signCount).toBe(99);
  });

  it("deletes an owner link only when it signed in", async () => {
    const hash = await hashHighEntropy(await newOwnerSecret());
    const links = async () => (await db.prepare("SELECT count(*) AS n FROM owner_links").first<{ n: number }>())!.n;
    const signIn = await session("s");
    expect(await useOwnerLink(forgetful(), hash, { ...signIn, oldHash: "replaced" })).toBe(false);
    expect(await links()).toBe(1);
    expect(await useOwnerLink(forgetful(), hash, signIn)).toBe(true);
    expect(await links()).toBe(0);
  });

  it("refuses a session or link that expires while waiting for the database", async () => {
    const slow: ControlEnv["DB"] = {
      prepare: (query) => db.prepare(query),
      batch: async (statements) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return db.batch(statements);
      },
    };
    const soon = () => new Date(Date.now() + 80).toISOString();
    const link = async () => hashHighEntropy(await newOwnerSecret());

    const shortSession = await session("short");
    const longLink = await link();
    await db.prepare("UPDATE admin_sessions SET expires_at = ? WHERE id = 'short'").bind(soon()).run();
    expect(await useOwnerLink(slow, longLink, shortSession)).toBe(false);

    const longSession = await session("long");
    const shortLink = await link();
    await db.prepare("UPDATE owner_links SET expires_at = ? WHERE secret_hash = ?").bind(soon(), shortLink).run();
    expect(await useOwnerLink(slow, shortLink, longSession)).toBe(false);
    expect(await useOwnerLink(slow, longLink, longSession)).toBe(true);
  });

  it("refuses a session that expires after the check", async () => {
    const device = new TestAuthenticator();
    const signIns: [string, string, (b: Browser) => Promise<Record<string, string>>][] = [
      ["passcode", "/admin/login", async () => ({ passcode: ADMIN_PASSCODE })],
      ["owner link", "/admin/owner-link", async () => ({ secret: await newOwnerSecret() })],
      ["passkey", LOGIN, async (b) => ({ credential: device.get(await b.challenge(LOGIN_OPTIONS)) })],
    ];
    const signedIn: string[] = [];
    for (const [name, path, fields] of signIns) {
      if (name === "passkey") await (await (await Browser.open()).useOwnerLink()).addPasskey(device, "Laptop");
      // The session has one minute left. It runs out at the handler's first
      // statement, then its second, up to the last one before the sign-in.
      for (let step = 1, reached = true; reached; step++) {
        skipAhead(-14 * 60_000);
        const browser = await Browser.open();
        vi.useRealTimers();
        const answer = await fields(browser);
        let statements = 0;
        reached = false;
        env = {
          ...env,
          DB: {
            prepare(query) {
              if (++statements === step && !query.includes("UPDATE admin_sessions")) {
                reached = true;
                skipAhead(120_000);
              }
              return db.prepare(query);
            },
            batch: (batch) => db.batch(batch),
          },
        };
        const res = await browser.post(path, answer);
        vi.useRealTimers();
        env = { ...env, DB: db };
        if (reached && res.status === 303) signedIn.push(`${name} at statement ${step}`);
      }
    }
    expect(signedIn).toEqual([]);
  });
});

it("counts IPv4 by address and IPv6 by /64", async () => {
  // internal/web/passkeys_test.go has the same list.
  const counted: Record<string, string> = {
    "198.51.100.7": "198.51.100.7",
    "::ffff:198.51.100.7": "198.51.100.7",
    "::ffff:c633:6407": "198.51.100.7",
    "2001:db8:1:2::1": "2001:db8:1:2::/64",
    "2001:DB8:1:2:ffff:ffff::9": "2001:db8:1:2::/64",
    "2001:db8:1:3::1": "2001:db8:1:3::/64",
    "2001:db8::1": "2001:db8:0:0::/64",
    "2001:db8:0:0:1:2:3:4": "2001:db8:0:0::/64",
    "64:ff9b:0:0:0:0:198.51.100.7": "64:ff9b:0:0::/64",
    "::1": "0:0:0:0::/64",
  };
  const from = (address: string) => request(CONTROL_HOST, "/admin/login", { headers: { "CF-Connecting-IP": address } });
  const wrong: string[] = [];
  for (const [address, group] of Object.entries(counted)) {
    const { sourceKey } = await requestSource(from(address), ADMIN_PASSCODE, false);
    if (sourceKey !== (await hashLowEntropy(ADMIN_PASSCODE, group))) wrong.push(address);
  }
  expect(wrong).toEqual([]);
  const open = async (address: string) => (await controlWorker.fetch(from(address), env)).status;
  for (let i = 0; i < 10; i++) expect(await open(`2001:db8:1:2::${i}`)).toBe(200);
  expect(await open("2001:db8:1:2:a:b:c:d")).toBe(429);
  expect(await open("2001:db8:1:3::1")).toBe(200);
});
