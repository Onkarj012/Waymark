// Ports internal/web/passkeys.go: passkey sign-in, passkey management, and
// one-time owner links. Pages, messages, and limits match the Go server. The
// browser half is internal/web/sign-in.js, which both servers serve as is.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  TOO_MANY,
  anonymousSession,
  controlSecurityHeaders,
  currentAdminSession,
  htmlResponse,
  loginPage,
  newSignIn,
  pageSession,
  postSession,
  sanitizeNext,
  tooManyPage,
  type AdminCtx,
  type SessionLookup,
} from "./admin";
import { requestSource } from "./auth";
import { base64UrlDecode, base64UrlEncode, hashHighEntropy, randomBase64Url } from "./crypto";
import { errJson, json } from "./http";
import { ownerLinkPageHtml, ownerLinkUsedPageHtml, passkeysPageHtml } from "./owner-pages";
import { rateLimitAllow } from "./ratelimit";
import {
  addPasskey,
  listPasskeys,
  nowIso,
  removePasskey,
  savePasskeyChallenge,
  signInWithPasskey,
  takePasskeyChallenge,
  useOwnerLink,
} from "./store";
import { SIGN_IN_JS } from "./theme.generated";
import type { Passkey } from "./types";

const CHALLENGE_LIFETIME_MS = 5 * 60 * 1000;
const RATE_WINDOW_SECONDS = 15 * 60;
const MAX_LABEL_BYTES = 120;
// ES256 and RS256, which every passkey provider supports.
const ALGORITHMS = [-7, -257];
// A fixed handle makes a password manager replace a lost server-side passkey
// instead of keeping two for one address.
const OWNER_HANDLE = new TextEncoder().encode("waymark-owner");

function later(now: string, ms: number): string {
  return new Date(Date.parse(now) + ms).toISOString();
}

function redirect(location: string, setCookie?: string): Response {
  const headers: Record<string, string> = { ...controlSecurityHeaders(), Location: location };
  if (setCookie) headers["Set-Cookie"] = setCookie;
  return new Response(null, { status: 303, headers });
}

async function allow(ctx: AdminCtx, request: Request, bucket: string, limit: number, now: string): Promise<boolean> {
  const { sourceKey } = await requestSource(request, ctx.adminPasscode, ctx.trustForwardedIp);
  return rateLimitAllow(ctx.db, `${bucket}:${sourceKey}`, limit, RATE_WINDOW_SECONDS, now);
}

export function handleSignInScript(): Response {
  return new Response(SIGN_IN_JS, {
    headers: { ...controlSecurityHeaders(), "Content-Type": "text/javascript; charset=utf-8" },
  });
}

/** postSession for the script, which shows JSON errors. */
async function optionsSession(ctx: AdminCtx, request: Request): Promise<Response | (SessionLookup & { now: string })> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) {
    return errJson(
      checked.status,
      checked.status === 400 ? "invalid form" : "This page has expired. Reload it and try again.",
    );
  }
  const { now } = checked;
  if (!(await allow(ctx, request, "passkey-options", 30, now))) return errJson(429, TOO_MANY);
  return checked;
}

// --- sign in ------------------------------------------------------------------

export async function handlePasskeyLoginOptions(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await optionsSession(ctx, request);
  if (checked instanceof Response) return checked;
  // No credential list: the browser offers its own passkeys, and visitors
  // can't read which ones the owner has.
  const options = await generateAuthenticationOptions({
    rpID: ctx.rpId,
    userVerification: "required",
    timeout: CHALLENGE_LIFETIME_MS,
  });
  await savePasskeyChallenge(ctx.db, checked.session.id, "login", options.challenge, later(checked.now, CHALLENGE_LIFETIME_MS));
  return json(200, options);
}

export async function handlePasskeyLogin(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { session, raw, form, now } = checked;
  const next = sanitizeNext(form.get("next") ?? "");
  if (!(await allow(ctx, request, "passkey-login", 10, now))) return loginPage(ctx, 429, raw, next, TOO_MANY);

  const challenge = await takePasskeyChallenge(ctx.db, session.id, "login", nowIso());
  if (!challenge) return loginPage(ctx, 401, raw, next, "That sign-in attempt expired. Try again.");
  const { signIn, setCookie } = await newSignIn(ctx, session);
  try {
    const { passkey, signCount } = await verifyPasskeyLogin(ctx, challenge, form.get("credential") ?? "");
    if (!(await signInWithPasskey(ctx.db, passkey.id, signCount, signIn))) {
      throw new Error("passkey was removed");
    }
  } catch (err) {
    console.log(`passkey sign-in refused: ${(err as Error).message}`);
    return loginPage(
      ctx,
      401,
      raw,
      next,
      "That passkey didn't work. It may have been removed. Try another one, or use an owner link.",
    );
  }
  return redirect(next, setCookie);
}

async function verifyPasskeyLogin(
  ctx: AdminCtx,
  challenge: string,
  answer: string,
): Promise<{ passkey: Passkey; signCount: number }> {
  const response = JSON.parse(answer) as AuthenticationResponseJSON;
  const passkey = (await listPasskeys(ctx.db)).find((p) => p.credentialId === response.id && p.rpId === ctx.rpId);
  if (!passkey) throw new Error("unknown passkey");
  if (response.response?.userHandle !== base64UrlEncode(OWNER_HANDLE)) throw new Error("wrong user handle");
  const publicKey = base64UrlDecode(passkey.publicKey);
  if (!publicKey) throw new Error("stored public key is not base64url");
  const { verified, authenticationInfo } = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge,
    expectedOrigin: ctx.controlUrl,
    expectedRPID: ctx.rpId,
    requireUserVerification: true,
    credential: { id: passkey.credentialId, publicKey, counter: passkey.signCount },
  });
  if (!verified) throw new Error("bad signature");
  // Go's library makes this check itself: the flag never changes for a real passkey.
  if ((authenticationInfo.credentialDeviceType === "multiDevice") !== passkey.backupEligible) {
    throw new Error("backup eligibility changed");
  }
  return { passkey, signCount: authenticationInfo.newCounter };
}

// --- manage passkeys ------------------------------------------------------------

async function passkeysPage(ctx: AdminCtx, status: number, raw: string, error = ""): Promise<Response> {
  const [session, passkeys] = [await pageSession(ctx, raw, true), await listPasskeys(ctx.db)];
  return htmlResponse(status, passkeysPageHtml(session, passkeys, ctx.rpId, nowIso(), error));
}

export async function handlePasskeys(ctx: AdminCtx, request: Request): Promise<Response> {
  const lookup = await currentAdminSession(ctx, request, nowIso());
  return passkeysPage(ctx, 200, lookup?.raw ?? "");
}

export async function handlePasskeyAddOptions(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await optionsSession(ctx, request);
  if (checked instanceof Response) return checked;
  const existing = (await listPasskeys(ctx.db)).filter((p) => p.rpId === ctx.rpId);
  const options = await generateRegistrationOptions({
    rpName: "Waymark",
    rpID: ctx.rpId,
    userName: "Waymark owner",
    userDisplayName: "Waymark owner",
    userID: OWNER_HANDLE,
    timeout: CHALLENGE_LIFETIME_MS,
    excludeCredentials: existing.map((p) => ({ id: p.credentialId })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    supportedAlgorithmIDs: ALGORITHMS,
  });
  await savePasskeyChallenge(ctx.db, checked.session.id, "register", options.challenge, later(checked.now, CHALLENGE_LIFETIME_MS));
  return json(200, options);
}

export async function handlePasskeyAdd(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { session, raw, form, now } = checked;
  if (!(await allow(ctx, request, "passkey-change", 20, now))) return passkeysPage(ctx, 429, raw, TOO_MANY);

  const label = (form.get("label") ?? "").trim();
  if (label === "" || new TextEncoder().encode(label).length > MAX_LABEL_BYTES) {
    return passkeysPage(ctx, 400, raw, "Give the passkey a shorter name, such as My laptop.");
  }
  const challenge = await takePasskeyChallenge(ctx.db, session.id, "register", nowIso());
  if (!challenge) return passkeysPage(ctx, 400, raw, "That attempt expired. Try again.");
  let passkey: Passkey;
  try {
    const { registrationInfo } = await verifyRegistrationResponse({
      response: JSON.parse(form.get("credential") ?? "") as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: ctx.controlUrl,
      expectedRPID: ctx.rpId,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!registrationInfo) throw new Error("attestation was not verified");
    passkey = {
      id: randomBase64Url(12),
      credentialId: registrationInfo.credential.id,
      publicKey: base64UrlEncode(registrationInfo.credential.publicKey),
      rpId: ctx.rpId,
      label,
      signCount: registrationInfo.credential.counter,
      backupEligible: registrationInfo.credentialDeviceType === "multiDevice",
      createdAt: now,
      lastUsedAt: null,
    };
  } catch (err) {
    console.log(`passkey refused: ${(err as Error).message}`);
    return passkeysPage(ctx, 400, raw, "Waymark could not check that passkey, so it wasn't added. Try again.");
  }
  if (!(await addPasskey(ctx.db, passkey))) return passkeysPage(ctx, 409, raw, "That passkey is already in the list.");
  return redirect("/admin/passkeys");
}

export async function handlePasskeyRemove(ctx: AdminCtx, request: Request, id: string): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  if (!(await allow(ctx, request, "passkey-change", 20, checked.now))) return passkeysPage(ctx, 429, checked.raw, TOO_MANY);
  if ((await removePasskey(ctx.db, id, ctx.rpId)) === "last") {
    return passkeysPage(ctx, 409, checked.raw, "Add another passkey before you remove this one.");
  }
  return redirect("/admin/passkeys");
}

// --- owner links ----------------------------------------------------------------

export async function handleOwnerLink(ctx: AdminCtx, request: Request): Promise<Response> {
  const started = await anonymousSession(ctx, request, nowIso());
  if (started instanceof Response) return started;
  const html = ownerLinkPageHtml(await pageSession(ctx, started.raw, false));
  return htmlResponse(200, html, started.setCookie ? { "Set-Cookie": started.setCookie } : {});
}

export async function handleOwnerLinkPost(ctx: AdminCtx, request: Request): Promise<Response> {
  const checked = await postSession(ctx, request);
  if (checked instanceof Response) return checked;
  const { session, raw, form, now } = checked;
  if (!(await allow(ctx, request, "owner-link", 10, now))) return tooManyPage(ctx, request);
  const hash = await hashHighEntropy(form.get("secret") ?? "");
  const { signIn, setCookie } = await newSignIn(ctx, session);
  if (!(await useOwnerLink(ctx.db, hash, signIn))) {
    const hasPasskeys = (await listPasskeys(ctx.db)).length > 0;
    return htmlResponse(401, ownerLinkUsedPageHtml(await pageSession(ctx, raw, false), hasPasskeys));
  }
  return redirect("/admin/passkeys", setCookie);
}
