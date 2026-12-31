// Ports the owner-facing admin UI from internal/web/admin.go and invites.go:
// sign-in, device approval, the device list, and invites. owner-pages.ts holds
// the HTML.

import {
  base64UrlDecode,
  constantTimeHexEqual,
  constantTimeSecretEqual,
  hashHighEntropy,
  hashLowEntropy,
  normalizeUserCode,
  randomBase64Url,
} from "./crypto";
import { BodyTooLargeError, readBodyText } from "./body";
import { getCookie, serializeCookie } from "./cookies";
import {
  approvePageHtml,
  cleanName,
  countWord,
  decisionPageHtml,
  devicesPageHtml,
  enterCodePageHtml,
  joinPageHtml,
  loginPageHtml,
  problemPageHtml,
  type DevicesView,
  type PageSession,
} from "./owner-pages";
import { requestSource } from "./auth";
import { rateLimitAllow } from "./ratelimit";
import {
  adminSessionByHash,
  cancelInvite,
  createAdminSession,
  createInvite,
  deleteAdminSession,
  deviceAuthorizationByUserCode,
  decideDeviceAuthorization,
  listApiTokens,
  listInvites,
  listPasskeys,
  nowIso,
  revokeApiToken,
  signInWithPasscode,
} from "./store";
import { OWNER_CSS, OWNER_FONT_BASE64, OWNER_FONT_LICENCE } from "./theme.generated";
import { NotFoundError, type AdminSession, type D1Like, type SignIn } from "./types";

export const PRE_AUTH_SESSION_LIFETIME_SECONDS = 15 * 60;
export const ADMIN_SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const INVITE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_OPEN_INVITES = 20;
const MAX_INVITE_NAME_LENGTH = 60; // characters, as in the form

export const TOO_MANY = "Too many attempts. Wait 15 minutes, then try again.";
const INVALID_CODE = "That code is invalid or expired.";

export interface AdminCtx {
  db: D1Like;
  adminPasscode: string;
  controlUrl: string;
  /** The exact control hostname that passkeys are bound to. */
  rpId: string;
  secureCookie: boolean;
  trustForwardedIp: boolean;
}

// --- headers / cookies -------------------------------------------------------

export const SIGN_IN_SCRIPT_PATH = "/admin/sign-in.js";
const DEVICES_PATH = "/admin/tokens";

/** Only the outermost response knows the control origin, so it alone allows the
 * one script and the one image. Without an origin, neither may load. */
export function controlSecurityHeaders(controlUrl?: string): Record<string, string> {
  const script = controlUrl ? `script-src ${controlUrl}${SIGN_IN_SCRIPT_PATH}; connect-src 'self'; ` : "";
  const icon = controlUrl ? `img-src ${controlUrl}/favicon.svg; ` : "";
  return {
    "Cache-Control": "no-store",
    // Chrome serializes same-origin form submissions with Origin: null under
    // no-referrer, which makes exact-origin CSRF enforcement reject valid forms.
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      `default-src 'none'; ${script}style-src 'self'; font-src 'self'; ${icon}form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  };
}

function adminCookieName(secureCookie: boolean): string {
  return secureCookie ? "__Host-waymark_admin" : "waymark_admin";
}

function setAdminCookieHeader(ctx: AdminCtx, raw: string, lifetimeSeconds: number): string {
  return serializeCookie(adminCookieName(ctx.secureCookie), raw, {
    path: "/",
    httpOnly: true,
    secure: ctx.secureCookie,
    sameSite: "Strict",
    maxAgeSeconds: lifetimeSeconds,
  });
}

function clearAdminCookieHeader(ctx: AdminCtx): string {
  return serializeCookie(adminCookieName(ctx.secureCookie), "", {
    path: "/",
    httpOnly: true,
    secure: ctx.secureCookie,
    sameSite: "Strict",
    maxAgeSeconds: 0,
  });
}

export async function csrfToken(ctx: AdminCtx, raw: string): Promise<string> {
  return hashLowEntropy(ctx.adminPasscode, `csrf:${raw}`);
}

async function validCsrf(ctx: AdminCtx, raw: string, supplied: string): Promise<boolean> {
  return constantTimeHexEqual(await csrfToken(ctx, raw), supplied);
}

function validOrigin(ctx: AdminCtx, request: Request): boolean {
  return request.headers.get("Origin") === ctx.controlUrl;
}

// --- session lookup -----------------------------------------------------------

export interface SessionLookup {
  session: AdminSession;
  raw: string;
}

export async function currentAdminSession(ctx: AdminCtx, request: Request, now: string): Promise<SessionLookup | null> {
  const raw = getCookie(request, adminCookieName(ctx.secureCookie));
  if (!raw) return null;
  const session = await adminSessionByHash(ctx.db, await hashLowEntropy(ctx.adminPasscode, raw), now);
  return session ? { session, raw } : null;
}

/** Returns the existing valid session, or creates a fresh pre-auth one and
 * reports the Set-Cookie header that must be attached to the response.
 * Mirrors ensureAdminSession() in admin.go. */
async function ensureAdminSession(
  ctx: AdminCtx,
  request: Request,
  now: string,
): Promise<{ raw: string; setCookie?: string }> {
  const existing = await currentAdminSession(ctx, request, now);
  if (existing) return { raw: existing.raw };

  const raw = randomBase64Url(32);
  const id = randomBase64Url(12);
  const session: AdminSession = {
    id,
    sessionHash: await hashLowEntropy(ctx.adminPasscode, raw),
    authenticated: false,
    createdAt: now,
    expiresAt: new Date(new Date(now).getTime() + PRE_AUTH_SESSION_LIFETIME_SECONDS * 1000).toISOString(),
  };
  await createAdminSession(ctx.db, session);
  return { raw, setCookie: setAdminCookieHeader(ctx, raw, PRE_AUTH_SESSION_LIFETIME_SECONDS) };
}

/** The owner pages need the session's CSRF token and whether it is signed in. */
export async function pageSession(ctx: AdminCtx, raw: string, signedIn: boolean): Promise<PageSession> {
  return { csrf: await csrfToken(ctx, raw), signedIn };
}

/** Answers a person's request that can't go on. */
export async function problemPage(
  ctx: AdminCtx,
  request: Request,
  status: number,
  title: string,
  message: string,
): Promise<Response> {
  // The database may be what failed, so this page has to work without it.
  const lookup = await currentAdminSession(ctx, request, nowIso()).catch(() => null);
  const session = await pageSession(ctx, lookup?.raw ?? "", lookup?.session.authenticated ?? false);
  return htmlResponse(status, problemPageHtml(session, title, message));
}

export function expiredPage(ctx: AdminCtx, request: Request): Promise<Response> {
  return problemPage(ctx, request, 403, "This page has expired", "Go back, reload the page, and try again.");
}

export function tooManyPage(ctx: AdminCtx, request: Request): Promise<Response> {
  return problemPage(ctx, request, 429, "Too many attempts", "Wait 15 minutes, then try again.");
}

/** Checks the form, origin, session, and CSRF token of a POST. A slow body can
 * outlast a session, link, or code, so the clock is read only after it arrives.
 * Mirrors postSession() in passkeys.go. */
export async function postSession(
  ctx: AdminCtx,
  request: Request,
): Promise<Response | (SessionLookup & { form: URLSearchParams; now: string })> {
  const form = await parseAdminForm(request);
  if (!form) {
    return problemPage(ctx, request, 400, "That didn't work", "Waymark could not read the form. Go back and try again.");
  }
  if (!validOrigin(ctx, request)) {
    const message = "The request didn't come from this page. Go back, reload the page, and try again.";
    return problemPage(ctx, request, 403, "That didn't work", message);
  }
  const now = nowIso();
  const lookup = await currentAdminSession(ctx, request, now);
  if (!lookup || !(await validCsrf(ctx, lookup.raw, form.get("csrf") ?? ""))) return expiredPage(ctx, request);
  return { ...lookup, form, now };
}

/** Prepares a new secret for a session that is about to sign in, and the cookie
 * to send once it has. */
export async function newSignIn(ctx: AdminCtx, session: AdminSession): Promise<{ signIn: SignIn; setCookie: string }> {
  const raw = randomBase64Url(32);
  return {
    signIn: {
      sessionId: session.id,
      oldHash: session.sessionHash,
      newHash: await hashLowEntropy(ctx.adminPasscode, raw),
      expiresAt: new Date(Date.now() + ADMIN_SESSION_LIFETIME_SECONDS * 1000).toISOString(),
    },
    setCookie: setAdminCookieHeader(ctx, raw, ADMIN_SESSION_LIFETIME_SECONDS),
  };
}

// --- form parsing ---------------------------------------------------------------

const MAX_FORM_BYTES = 64 << 10;

/** Reads and parses an admin form body, enforcing the 64 KiB cap *while*
 * streaming (never buffering an unbounded body first). Oversize or unparsable
 * bodies return null, which every caller turns into the same 400 "invalid
 * form" that Go's parseAdminForm (MaxBytesReader + ParseForm) produces. */
export async function parseAdminForm(request: Request): Promise<URLSearchParams | null> {
  let text: string;
  try {
    text = await readBodyText(request, MAX_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return null;
    throw err;
  }
  try {
    return new URLSearchParams(text);
  } catch {
    return null;
  }
}

export function sanitizeNext(value: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return DEVICES_PATH;
  try {
    const u = new URL(value, "http://placeholder.invalid");
    if (u.origin !== "http://placeholder.invalid") return DEVICES_PATH;
    // Go's url.RequestURI() (used by sanitizeNext in admin.go) omits the
    // fragment, so match that here.
    return u.pathname + u.search;
  } catch {
    return DEVICES_PATH;
  }
}

// --- responses ------------------------------------------------------------------

export async function loginPage(
  ctx: AdminCtx,
  status: number,
  raw: string,
  next: string,
  error = "",
  setCookie?: string,
): Promise<Response> {
  const hasPasskeys = (await listPasskeys(ctx.db)).length > 0;
  const html = loginPageHtml(await pageSession(ctx, raw, false), next, hasPasskeys, error);
  return htmlResponse(status, html, setCookie ? { "Set-Cookie": setCookie } : {});
}

export function htmlResponse(status: number, body: string, headers?: HeadersInit): Response {
  return new Response(body, {
    status,
    headers: { ...controlSecurityHeaders(), "Content-Type": "text/html; charset=utf-8", ...headers },
  });
}

// --- handlers ---------------------------------------------------------------

function staticFile(body: BodyInit, contentType: string, cacheControl: string): Response {
  return new Response(body, {
    headers: { ...controlSecurityHeaders(), "Content-Type": contentType, "Cache-Control": cacheControl },
  });
}

// Browsers keep the font for a year. A changed font needs a new file name.
const FONT_CACHING = "public, max-age=31536000, immutable";

export const handleAdminCSS = () => staticFile(OWNER_CSS, "text/css; charset=utf-8", "no-store");
export const handleOwnerFont = () => staticFile(base64UrlDecode(OWNER_FONT_BASE64)!, "font/woff2", FONT_CACHING);
export const handleOwnerFontLicence = () => staticFile(OWNER_FONT_LICENCE, "text/plain; charset=utf-8", FONT_CACHING);

/** Returns the browser's session, or starts a short one that only carries CSRF
 * protection until the owner signs in. */
export async function anonymousSession(
  ctx: AdminCtx,
  request: Request,
  now: string,
): Promise<Response | { raw: string; setCookie?: string }> {
  const existing = await currentAdminSession(ctx, request, now);
  if (!existing) {
    const { sourceKey } = await requestSource(request, ctx.adminPasscode, ctx.trustForwardedIp);
    if (!(await rateLimitAllow(ctx.db, `session:${sourceKey}`, 10, 15 * 60, now))) {
      return tooManyPage(ctx, request);
    }
  }
  return ensureAdminSession(ctx, request, now);
}

export async function handleAdminLogin(ctx: AdminCtx, request: Request): Promise<Response> {
  const next = sanitizeNext(new URL(request.url).searchParams.get("next") ?? "");
  const started = await anonymousSession(ctx, request, nowIso());
  if (started instanceof Response) return started;
  return loginPage(ctx, 200, started.raw, next, "", started.setCookie);
}

export async function handleAdminLoginPost(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { session, raw, form, now } = checked;
  const next = sanitizeNext(form.get("next") ?? "");
  const { sourceKey } = await requestSource(request, ctx.adminPasscode, ctx.trustForwardedIp);
  if (!(await rateLimitAllow(ctx.db, `login:${sourceKey}`, 5, 15 * 60, now))) {
    return loginPage(ctx, 429, raw, next, TOO_MANY);
  }
  const retired = async () =>
    (await listPasskeys(ctx.db)).length > 0
      ? loginPage(ctx, 403, raw, next, "The passcode no longer signs you in. Use a passkey or an owner link.")
      : null;
  // Refuse before comparing, so the answer never confirms the signing key.
  const refused = await retired();
  if (refused) return refused;
  if (!(await constantTimeSecretEqual(form.get("passcode") ?? "", ctx.adminPasscode))) {
    return loginPage(ctx, 401, raw, next, "Incorrect admin passcode. Try again.");
  }
  const { signIn, setCookie } = await newSignIn(ctx, session);
  if (!(await signInWithPasscode(ctx.db, signIn))) {
    // A passkey was added since the check, or another tab signed in first.
    return (await retired()) ?? expiredPage(ctx, request);
  }
  return new Response(null, {
    status: 303,
    headers: { ...controlSecurityHeaders(), Location: next, "Set-Cookie": setCookie },
  });
}

/** The page that holds the form posted to path. A browser can't open the form's
 * own address after signing in again. */
function formPage(path: string): string {
  if (path === "/activate") return path;
  return path.startsWith("/admin/passkeys") ? "/admin/passkeys" : DEVICES_PATH;
}

/** Wraps a handler so it is only reachable with an authenticated admin
 * session, redirecting to /admin/login otherwise — mirrors requireAdmin() in
 * admin.go. */
export function requireAdmin(
  ctx: AdminCtx,
  request: Request,
  handler: () => Promise<Response>,
): Promise<Response> | Response {
  return (async () => {
    const now = nowIso();
    const lookup = await currentAdminSession(ctx, request, now);
    if (!lookup || !lookup.session.authenticated) {
      const url = new URL(request.url);
      const nextPath = request.method === "GET" ? sanitizeNext(url.pathname + url.search) : formPage(url.pathname);
      const headers: Record<string, string> = {
        ...controlSecurityHeaders(),
        Location: `/admin/login?next=${encodeURIComponent(nextPath)}`,
      };
      return new Response(null, { status: 303, headers });
    }
    return handler();
  })();
}

async function enterCodePage(ctx: AdminCtx, status: number, raw: string, code = "", error = ""): Promise<Response> {
  return htmlResponse(status, enterCodePageHtml(await pageSession(ctx, raw, true), ctx.controlUrl, code, error));
}

export async function handleActivate(ctx: AdminCtx, request: Request): Promise<Response> {
  const now = nowIso();
  const raw = (await currentAdminSession(ctx, request, now))?.raw ?? "";
  const code = (new URL(request.url).searchParams.get("code") ?? "").trim().toUpperCase();
  if (code === "") return enterCodePage(ctx, 200, raw);
  const { sourceKey } = await requestSource(request, ctx.adminPasscode, ctx.trustForwardedIp);
  if (!(await rateLimitAllow(ctx.db, `lookup:${sourceKey}`, 20, 10 * 60, now))) {
    return enterCodePage(ctx, 429, raw, code, "Too many codes. Wait 10 minutes, then try again.");
  }
  const normalized = normalizeUserCode(code);
  const outcome = await deviceAuthorizationByUserCode(ctx.db, await hashLowEntropy(ctx.adminPasscode, normalized), now);
  if (outcome.kind !== "found" || outcome.grant.status !== "pending") return enterCodePage(ctx, 200, raw, code, INVALID_CODE);
  return htmlResponse(200, approvePageHtml(await pageSession(ctx, raw, true), outcome.grant, normalized, now));
}

export async function handleActivateDecision(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { form, raw } = checked;
  const decision = form.get("decision") ?? "";
  if (decision !== "approved" && decision !== "denied") {
    return problemPage(ctx, request, 400, "That didn't work", "Go back, then choose Approve or Deny.");
  }
  const code = (form.get("code") ?? "").trim().toUpperCase();
  const hash = await hashLowEntropy(ctx.adminPasscode, normalizeUserCode(code));
  const found = await deviceAuthorizationByUserCode(ctx.db, hash, nowIso());
  if (found.kind !== "found" || (await decideDeviceAuthorization(ctx.db, hash, decision, nowIso())).kind !== "decided") {
    return enterCodePage(ctx, 400, raw, code, INVALID_CODE);
  }
  return htmlResponse(200, decisionPageHtml(await pageSession(ctx, raw, true), found.grant, decision));
}

async function devicesPage(ctx: AdminCtx, status: number, raw: string, view?: DevicesView): Promise<Response> {
  const [tokens, invites] = await Promise.all([listApiTokens(ctx.db), listInvites(ctx.db)]);
  return htmlResponse(status, devicesPageHtml(await pageSession(ctx, raw, true), tokens, invites, nowIso(), view));
}

export async function handleAdminTokens(ctx: AdminCtx, request: Request): Promise<Response> {
  return devicesPage(ctx, 200, (await currentAdminSession(ctx, request, nowIso()))?.raw ?? "");
}

// --- invites --------------------------------------------------------------------

/** What an invite link shows in a browser. The secret is after "#", so it never
 * gets here, and the page starts no session. */
export async function handleJoinPage(ctx: AdminCtx): Promise<Response> {
  return htmlResponse(200, joinPageHtml(await pageSession(ctx, "", false)));
}

export async function handleInviteCreate(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { form, raw } = checked;
  const full = form.get("access") === "full";
  const name = cleanName(form.get("name") ?? "");
  if (name === "" || [...name].length > MAX_INVITE_NAME_LENGTH) {
    return devicesPage(ctx, 400, raw, {
      error: "Give the computer a short name, such as Kitchen laptop.", name, nameProblem: true, full,
    });
  }
  const secret = randomBase64Url(32);
  const now = nowIso();
  const invite = {
    id: randomBase64Url(12),
    deviceLabel: name,
    scopes: full ? "pages:read pages:write" : "pages:read",
    createdAt: now,
    expiresAt: new Date(Date.parse(now) + INVITE_LIFETIME_MS).toISOString(),
  };
  if (!(await createInvite(ctx.db, invite, await hashHighEntropy(secret), MAX_OPEN_INVITES))) {
    return devicesPage(ctx, 409, raw, {
      error: `You have ${countWord(MAX_OPEN_INVITES)} open invites. Cancel one first.`, name, full,
    });
  }
  // The only time the secret is shown, so this can't redirect.
  return devicesPage(ctx, 200, raw, { ready: { name, full, command: `waymark join '${ctx.controlUrl}/join#${secret}'` } });
}

export async function handleInviteCancel(ctx: AdminCtx, request: Request, id: string): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  await cancelInvite(ctx.db, id);
  return toDevices();
}

/** Also answers a browser that opens the invite form's address again. */
export function toDevices(): Response {
  return new Response(null, { status: 303, headers: { ...controlSecurityHeaders(), Location: DEVICES_PATH } });
}

// --- removing a computer and signing out -------------------------------------------

export async function handleAdminTokenRevoke(ctx: AdminCtx, request: Request, tokenId: string): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  try {
    await revokeApiToken(ctx.db, tokenId, checked.now);
  } catch (err) {
    // NotFound is treated as a no-op success, matching Go's errors.Is(err, store.ErrNotFound) guard.
    if (!(err instanceof NotFoundError)) throw err;
  }
  return toDevices();
}

export async function handleAdminLogout(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  await deleteAdminSession(ctx.db, checked.session.id);
  return new Response(null, {
    status: 303,
    headers: {
      ...controlSecurityHeaders(),
      Location: "/admin/login",
      "Set-Cookie": clearAdminCookieHeader(ctx),
    },
  });
}
