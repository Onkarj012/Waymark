import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import controlWorker from "../src/control";
import { hashHighEntropy } from "../src/crypto";
import { formatAdminDate } from "../src/dates";
import { listApiTokens, revokeApiToken, useApiToken } from "../src/store";
import type { APIToken, ControlEnv } from "../src/types";
import { createFakeD1, type FakeD1 } from "./fake-d1";
import { ADMIN_PASSCODE, CONTROL_HOST, extractCsrf, extractSetCookie, formRequest, makeEnv, request } from "./test-env";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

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

async function addToken(id: string, expiresAt: number): Promise<void> {
  await db
    .prepare(`INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, 'pages:read', ?, ?)`)
    .bind(id, await hashHighEntropy(id), id, id, iso(Date.now() - DAY), iso(expiresAt))
    .run();
}
const stored = async (id: string): Promise<APIToken> => (await listApiTokens(db)).find((t) => t.id === id)!;
const auth = (id: string) =>
  controlWorker.fetch(request(CONTROL_HOST, "/api/auth", { headers: { Authorization: `Bearer ${id}` } }), env);

/** Uses the token and returns the expiry the server reports. */
async function use(id: string, days = 90): Promise<string> {
  const res = await auth(id);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  // CLIs from before renewal read everything except renewal_days.
  expect(body).toEqual({
    ok: true, credential_type: "device_token", scopes: ["pages:read"], label: id,
    expires_at: (await stored(id)).expiresAt, renewal_days: days,
  });
  return body.expires_at as string;
}

describe("token renewal", () => {
  it("moves the expiry on use, once a day, and never shortens it", async () => {
    const start = Date.now();
    const at = (ms: number) => vi.useFakeTimers({ now: ms, toFake: ["Date"] });
    at(start);
    await addToken("old", start + HOUR); // from before the upgrade, about to end
    let renewed = start;
    for (const [after, renews] of [[0, true], [HOUR, false], [23 * HOUR, false], [25 * HOUR, true], [91 * DAY, true]] as const) {
      at(start + after);
      if (renews) renewed = start + after;
      expect(await use("old"), `after ${after / HOUR} hours`).toBe(iso(renewed + 90 * DAY));
    }
    at(start);
    await addToken("long", start + 300 * DAY);
    expect(await use("long")).toBe(iso(start + 300 * DAY));

    env = { ...env, WAYMARK_TOKEN_TTL_DAYS: "1" };
    await addToken("daily", start + DAY);
    for (let i = 0; i < 5; i++) {
      at(start + i * 20 * HOUR);
      await use("daily", 1);
    }
  });

  it("never revives a token that ended after a parallel request read it", async () => {
    const now = Date.now();
    for (const [id, expiresAt, usedAt] of [
      ["revoked", now + HOUR, now],
      ["expired", now - 1000, now],
      ["expired while waiting", now - 1000, now - 60_000],
    ] as const) {
      await addToken(id, expiresAt);
      const token = await stored(id);
      if (id === "revoked") await revokeApiToken(db, id, iso(now));
      await useApiToken(db, token, iso(usedAt), 90);
      expect(await stored(id), id).toMatchObject({ expiresAt: iso(expiresAt), lastUsedAt: null });
      expect((await auth(id)).status, id).toBe(401);
    }
  });

  it("shows last use and when access ends in the device list", async () => {
    const now = Date.now();
    for (const id of ["used", "unused", "removed"]) await addToken(id, now + 30 * DAY);
    await auth("used");
    await revokeApiToken(db, "removed", iso(now));
    const login = await controlWorker.fetch(request(CONTROL_HOST, "/admin/login"), env);
    const csrf = extractCsrf(await login.clone().text());
    const signedIn = await controlWorker.fetch(
      formRequest(CONTROL_HOST, "/admin/login", { csrf, passcode: ADMIN_PASSCODE }, { origin: `http://${CONTROL_HOST}`, cookie: extractSetCookie(login) }),
      env,
    );
    const html = await (await controlWorker.fetch(request(CONTROL_HOST, "/admin/tokens", { cookie: extractSetCookie(signedIn) }), env)).text();
    expect(html).toContain(`pages:read<br>Last used ${formatAdminDate(iso(now))}<br>Ends ${formatAdminDate(iso(now + 90 * DAY))} if unused</p>`);
    expect(html).toContain(`pages:read<br>Not used yet<br>Ends ${formatAdminDate(iso(now + 30 * DAY))} if unused</p>`);
    expect(html).toContain(`pages:read<br>Not used yet<br>Revoked</p>`);
  });
});
