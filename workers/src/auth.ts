// Ports the credential/scope/device-authorization helpers from
// internal/web/auth.go that are not pure store access (see store.ts for the
// D1-backed persistence half).

import { hashHighEntropy, hashLowEntropy, normalizeUserCode as normalizeCode } from "./crypto";
import type { Credential, D1Like } from "./types";
import { apiTokenByHash, useApiToken } from "./store";

export const DEVICE_GRANT_LIFETIME_SECONDS = 10 * 60;
export const INITIAL_POLL_INTERVAL = 5;

export function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  if (header.startsWith("Bearer ")) return header.slice("Bearer ".length).trim();
  return "";
}

export function splitScopes(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}

export function hasScope(scopes: string[], want: string): boolean {
  return scopes.includes(want);
}

/** Mirrors validateScopes() in auth.go: an empty/absent request defaults to
 * full access; otherwise every scope must be one of the two known scopes and
 * pages:read must be present. Returns null when invalid. */
export function validateScopes(input: string[] | undefined | null): string[] | null {
  if (!input || input.length === 0) return ["pages:read", "pages:write"];
  const seen = new Set<string>();
  for (const scope of input) {
    if (scope !== "pages:read" && scope !== "pages:write") return null;
    seen.add(scope);
  }
  if (!seen.has("pages:read")) return null;
  const out = ["pages:read"];
  if (seen.has("pages:write")) out.push("pages:write");
  return out;
}

export const normalizeUserCode = normalizeCode;

/** Verifies the bearer token on the request and returns its credential, or
 * null if missing/invalid/expired/revoked. Using a token renews it. */
export async function authenticate(
  db: D1Like,
  request: Request,
  now: string,
  ttlDays: number,
): Promise<Credential | null> {
  const token = bearerToken(request);
  if (!token) return null;
  const hash = await hashHighEntropy(token);
  const stored = await apiTokenByHash(db, hash, now);
  if (!stored) return null;
  let expiresAt = stored.expiresAt;
  try {
    expiresAt = await useApiToken(db, stored, now, ttlDays);
  } catch (err) {
    // The token is good even if renewing it fails, so the request goes on.
    console.log(`renew device token: ${(err as Error).message}`);
  }
  return {
    kind: "device_token",
    tokenId: stored.id,
    label: stored.deviceLabel,
    scopes: splitScopes(stored.scopes),
    expiresAt,
  };
}

export interface RequestSource {
  sourceKey: string;
  sourceHint: string;
}

/** Mirrors requestSource() in auth.go: identifies the caller for abuse-limit
 * bucketing, hashed (keyed by the admin passcode) so raw IPs never land in
 * D1. IPv4 counts by address. IPv6 counts by /64, because one connection
 * usually has a whole /64 to pick addresses from.
 *
 * On Cloudflare, CF-Connecting-IP is the edge-verified client IP (the equivalent
 * of Go's raw TCP RemoteAddr). X-Real-IP is honored only when
 * WAYMARK_TRUST_FORWARDED_IP is set, for deployments that sit behind another
 * proxy in front of Cloudflare. */
export async function requestSource(
  request: Request,
  adminPasscode: string,
  trustForwardedIp: boolean,
): Promise<RequestSource> {
  let host = "";
  if (trustForwardedIp) {
    const forwarded = (request.headers.get("X-Real-IP") ?? "").trim();
    if (parseAddress(forwarded)) host = forwarded;
  }
  if (!host) {
    host = (request.headers.get("CF-Connecting-IP") ?? "").trim();
  }
  if (!host) host = "unknown";

  const address = parseAddress(host) ?? { counted: host, hint: host };
  return { sourceKey: await hashLowEntropy(adminPasscode, address.counted), sourceHint: address.hint };
}

/** Returns what an IP address counts as and a hint to show the owner, or null if
 * it isn't one. IPv4-mapped IPv6 is treated as IPv4. */
function parseAddress(value: string): { counted: string; hint: string } | null {
  const octet = "(0|[1-9]\\d{0,2})";
  const v4 = value.match(new RegExp(`^${octet}\\.${octet}\\.${octet}\\.${octet}$`))?.slice(1).map(Number);
  if (v4) {
    if (v4.some((part) => part > 255)) return null;
    return { counted: value, hint: v4[0] === 127 ? value : `${v4.slice(0, 3).join(".")}.x` };
  }
  if (!/^[0-9a-fA-F:.]+$/.test(value) || !value.includes(":")) return null;
  let canonical: string;
  try {
    // The URL parser checks the address and rewrites it as lowercase hex groups.
    canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = canonical.split("::").map((part) => (part ? part.split(":") : []));
  const groups = tail ? [...head!, ...Array<string>(8 - head!.length - tail.length).fill("0"), ...tail] : head!;
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const [high, low] = [parseInt(groups[6]!, 16), parseInt(groups[7]!, 16)];
    return parseAddress([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  return { counted: `${groups.slice(0, 4).join(":")}::/64`, hint: canonical === "::1" ? canonical : "IPv6 address" };
}
