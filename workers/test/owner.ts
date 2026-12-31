import controlWorker from "../src/control";
import { hashLowEntropy } from "../src/crypto";
import type { ControlEnv } from "../src/types";
import { ADMIN_PASSCODE, CONTROL_HOST, extractSetCookie, formRequest, jsonRequest, request } from "./test-env";

export const ORIGIN = `http://${CONTROL_HOST}`;

/** A browser that is signed in as the owner, or only visiting. */
export class TestBrowser {
  cookie = "";
  csrf = "";

  constructor(private env: () => ControlEnv) {}

  static async visitor(env: () => ControlEnv): Promise<TestBrowser> {
    await env().DB.prepare("DELETE FROM rate_limits").run(); // each browser stands for a new source
    const browser = new TestBrowser(env);
    await browser.get("/admin/login");
    return browser;
  }

  static async owner(env: () => ControlEnv): Promise<TestBrowser> {
    const browser = await TestBrowser.visitor(env);
    const res = await browser.post("/admin/login", { passcode: ADMIN_PASSCODE });
    if (res.status !== 303) throw new Error(`sign-in = ${res.status}`);
    return browser;
  }

  get(path: string): Promise<Response> {
    return this.keep(request(CONTROL_HOST, path, { cookie: this.cookie }));
  }

  async text(path: string): Promise<string> {
    return (await this.get(path)).text();
  }

  post(path: string, fields: Record<string, string> = {}, origin = ORIGIN): Promise<Response> {
    return this.keep(formRequest(CONTROL_HOST, path, { csrf: this.csrf, ...fields }, { origin, cookie: this.cookie }));
  }

  private async keep(req: Request): Promise<Response> {
    const res = await controlWorker.fetch(req, this.env());
    if (res.headers.has("Set-Cookie")) {
      this.cookie = extractSetCookie(res);
      this.csrf = await hashLowEntropy(ADMIN_PASSCODE, `csrf:${this.cookie.split("=")[1]}`);
    }
    return res;
  }

  /** Makes an invite and returns the secret from the command on the page. */
  async invite(name: string, access?: string): Promise<string> {
    const res = await this.post("/admin/invites", { name, ...(access === undefined ? {} : { access }) });
    const secret = inviteSecret(await res.text());
    if (res.status !== 200 || !secret) throw new Error(`make invite = ${res.status}`);
    return secret;
  }
}

export function inviteSecret(html: string): string | undefined {
  return html.match(/waymark join &#39;http:\/\/control\.localhost\/join#([A-Za-z0-9_-]{43})&#39;/)?.[1];
}

export async function join(env: ControlEnv, secret: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await controlWorker.fetch(jsonRequest(CONTROL_HOST, "POST", "/api/auth/join", { secret }), env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
