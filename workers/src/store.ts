// D1-backed persistence layer. Ports internal/store/store.go and
// internal/store/auth.go onto Cloudflare D1. Column names/types/indexes match
// the Go SQLite schema (see workers/migrations/0001_init.sql) so the two
// backends store equivalent data.
//
// D1 does not expose interactive multi-statement transactions to Workers code
// the way database/sql's Tx does (batch() runs a fixed list of statements,
// not "read a value, decide in JS, then write" the way Go's CreateDeviceAuthorization
// or PollDeviceAuthorization do). So every limit and every one-time claim below
// puts its check inside the writing statement, or in one db.batch(). A separate
// SELECT first is only for choosing an error message: parallel requests all
// pass it.
//
// pollDeviceAuthorization's approved -> consumed transition would mint duplicate
// valid tokens if two requests raced, so the token INSERT, which adds a row only
// while the grant is still approved, and the UPDATE that marks the grant consumed
// run together in one db.batch(). D1 executes it sequentially inside a single
// implicit transaction, so only the first caller mints a token, and a failure
// leaves the grant approved instead of burning it. That matches the
// atomicity Go's store gets from wrapping the same two statements in an
// explicit sqlite transaction.

import type {
  APIToken,
  AdminSession,
  CreateGrantOutcome,
  DecideOutcome,
  DeviceAuthorization,
  D1Like,
  D1PreparedLike,
  GrantLookupOutcome,
  Invite,
  Page,
  PageMeta,
  Passkey,
  PollOutcome,
  SignIn,
} from "./types";
import { ConflictError, NotFoundError } from "./types";

export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}

// D1's own clock in our time format. A bound time is read before the statement
// waits its turn, so an expiry could pass unnoticed.
const DB_NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

function toBool(v: unknown): boolean {
  return Number(v) !== 0;
}

// --- pages ------------------------------------------------------------------

export async function createPage(db: D1Like, p: Page): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pages (id, title, slug, html, raw, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(p.id, p.title, p.slug, p.html, p.raw ? 1 : 0, p.createdAt, p.updatedAt, p.expiresAt)
    .run();
}

export async function getPage(db: D1Like, id: string): Promise<Page> {
  const row = await db
    .prepare(
      `SELECT id, title, slug, html, raw, created_at, updated_at, expires_at FROM pages WHERE id = ?`,
    )
    .bind(id)
    .first<Record<string, unknown>>();
  if (!row) throw new NotFoundError("page not found");
  return {
    id: String(row.id),
    title: String(row.title),
    slug: String(row.slug),
    html: String(row.html),
    raw: toBool(row.raw),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt: row.expires_at == null ? null : String(row.expires_at),
  };
}

export type SourceSnapshot = Omit<Page, "html" | "title" | "slug"> & {
  htmlBytes: Uint8Array;
  titleBytes: Uint8Array;
  slugBytes: Uint8Array;
};

function sourceBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value) && value.every(
    (byte: unknown) => typeof byte === "number" && Number.isInteger(byte) && byte >= 0 && byte <= 255,
  )) {
    return new Uint8Array(value);
  }
  throw new Error("invalid source bytes");
}

export async function getPageSource(db: D1Like, id: string): Promise<SourceSnapshot> {
  const row = await db
    .prepare(
      `SELECT id, CAST(title AS BLOB) AS title_bytes, CAST(slug AS BLOB) AS slug_bytes,
       CAST(html AS BLOB) AS html_bytes, raw,
       created_at, updated_at, expires_at FROM pages WHERE id = ?`,
    )
    .bind(id)
    .first<{
      id: string;
      title_bytes: unknown;
      slug_bytes: unknown;
      html_bytes: unknown;
      raw: number;
      created_at: string;
      updated_at: string;
      expires_at: string | null;
    }>();
  if (!row) throw new NotFoundError("page not found");
  return {
    id: row.id,
    titleBytes: sourceBytes(row.title_bytes),
    slugBytes: sourceBytes(row.slug_bytes),
    htmlBytes: sourceBytes(row.html_bytes),
    raw: toBool(row.raw),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export async function savePage(db: D1Like, p: Page): Promise<void> {
  const result = await db
    .prepare(
      `UPDATE pages SET title = ?, slug = ?, html = ?, raw = ?, updated_at = ?, expires_at = ? WHERE id = ?`,
    )
    .bind(p.title, p.slug, p.html, p.raw ? 1 : 0, p.updatedAt, p.expiresAt, p.id)
    .run();
  if (!(result.meta.changes ?? 0)) throw new NotFoundError("page not found");
}

/** Updates a page only when its stored updated_at still equals expected. The
 * predicate is part of the D1 UPDATE, so the check and write are atomic. */
export async function savePageIfUpdatedAt(db: D1Like, p: Page, expected: string): Promise<void> {
  const result = await db
    .prepare(
      `UPDATE pages SET title = ?, slug = ?, html = ?, raw = ?, updated_at = ?, expires_at = ?
       WHERE id = ? AND updated_at = ?`,
    )
    .bind(p.title, p.slug, p.html, p.raw ? 1 : 0, p.updatedAt, p.expiresAt, p.id, expected)
    .run();
  if (result.meta.changes ?? 0) return;

  try {
    await getPage(db, p.id);
  } catch (err) {
    if (err instanceof NotFoundError) throw err;
    throw err;
  }
  throw new ConflictError();
}

export async function deletePage(db: D1Like, id: string): Promise<void> {
  const result = await db.prepare(`DELETE FROM pages WHERE id = ?`).bind(id).run();
  if (!(result.meta.changes ?? 0)) throw new NotFoundError("page not found");
}

export async function listPages(db: D1Like, limit: number): Promise<PageMeta[]> {
  let query = `SELECT id, title, slug, raw, created_at, updated_at, expires_at, length(html) AS size
               FROM pages ORDER BY created_at DESC`;
  const stmt = db.prepare(limit > 0 ? `${query} LIMIT ?` : query);
  const bound = limit > 0 ? stmt.bind(limit) : stmt;
  const result = await bound.all<Record<string, unknown>>();
  return (result.results ?? []).map((row) => ({
    id: String(row.id),
    title: String(row.title),
    slug: String(row.slug),
    raw: toBool(row.raw),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    expiresAt: row.expires_at == null ? null : String(row.expires_at),
    size: Number(row.size),
  }));
}

export async function deleteExpiredPages(db: D1Like, nowIsoValue: string): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM pages WHERE expires_at IS NOT NULL AND expires_at <= ?`)
    .bind(nowIsoValue)
    .run();
  return result.meta.changes ?? 0;
}

export async function deleteExpiredAuth(db: D1Like, nowIsoValue: string): Promise<number> {
  let total = 0;
  for (const q of [
    `DELETE FROM device_authorizations WHERE expires_at <= ?`,
    `DELETE FROM api_tokens WHERE expires_at <= ?`,
    `DELETE FROM admin_sessions WHERE expires_at <= ?`,
    `DELETE FROM passkey_challenges WHERE expires_at <= ?`,
    `DELETE FROM owner_links WHERE expires_at <= ?`,
    `DELETE FROM invites WHERE expires_at <= ?`,
  ]) {
    const result = await db.prepare(q).bind(nowIsoValue).run();
    total += result.meta.changes ?? 0;
  }
  return total;
}

// --- device authorizations ---------------------------------------------------

function rowToGrant(row: Record<string, unknown>): DeviceAuthorization {
  return {
    id: String(row.id),
    deviceCodeHash: String(row.device_code_hash),
    deviceSecretHash: String(row.device_secret_hash),
    userCodeHash: String(row.user_code_hash),
    deviceLabel: String(row.device_label),
    scopes: String(row.scopes),
    sourceKey: String(row.source_key),
    sourceHint: String(row.source_hint),
    status: String(row.status) as DeviceAuthorization["status"],
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    approvedAt: row.approved_at == null ? null : String(row.approved_at),
    deniedAt: row.denied_at == null ? null : String(row.denied_at),
    lastPollAt: row.last_poll_at == null ? null : String(row.last_poll_at),
    pollIntervalSeconds: Number(row.poll_interval_seconds),
    consumedAt: row.consumed_at == null ? null : String(row.consumed_at),
  };
}

const GRANT_COLUMNS = `id, device_code_hash, device_secret_hash, user_code_hash, device_label, scopes,
  source_key, source_hint, status, created_at, expires_at, approved_at, denied_at, last_poll_at,
  poll_interval_seconds, consumed_at`;

export async function createDeviceAuthorization(
  db: D1Like,
  g: DeviceAuthorization,
  perSource: number,
  perInstance: number,
): Promise<CreateGrantOutcome> {
  // The counts are part of the INSERT, so parallel requests can't all pass them.
  const result = await db
    .prepare(
      `INSERT INTO device_authorizations
        (id, device_code_hash, device_secret_hash, user_code_hash, device_label, scopes, source_key, source_hint, status, created_at, expires_at, poll_interval_seconds)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?
       WHERE (SELECT count(*) FROM device_authorizations WHERE source_key = ? AND status = 'pending' AND expires_at > ?) < ?
         AND (SELECT count(*) FROM device_authorizations WHERE status = 'pending' AND expires_at > ?) < ?`,
    )
    .bind(
      g.id,
      g.deviceCodeHash,
      g.deviceSecretHash,
      g.userCodeHash,
      g.deviceLabel,
      g.scopes,
      g.sourceKey,
      g.sourceHint,
      g.createdAt,
      g.expiresAt,
      g.pollIntervalSeconds,
      g.sourceKey,
      g.createdAt,
      perSource,
      g.createdAt,
      perInstance,
    )
    .run();
  return { kind: (result.meta.changes ?? 0) > 0 ? "created" : "limit_reached" };
}

export async function deviceAuthorizationByUserCode(
  db: D1Like,
  hash: string,
  now: string,
): Promise<GrantLookupOutcome> {
  const row = await db
    .prepare(`SELECT ${GRANT_COLUMNS} FROM device_authorizations WHERE user_code_hash = ?`)
    .bind(hash)
    .first<Record<string, unknown>>();
  if (!row) return { kind: "not_found" };
  const grant = rowToGrant(row);
  if (!(grant.expiresAt > now)) return { kind: "expired" };
  return { kind: "found", grant };
}

export async function deviceAuthorizationByDeviceCode(
  db: D1Like,
  codeHash: string,
  secretHash: string,
  now: string,
): Promise<GrantLookupOutcome> {
  const row = await db
    .prepare(`SELECT ${GRANT_COLUMNS} FROM device_authorizations WHERE device_code_hash = ? AND device_secret_hash = ?`)
    .bind(codeHash, secretHash)
    .first<Record<string, unknown>>();
  if (!row) return { kind: "not_found" };
  const grant = rowToGrant(row);
  if (!(grant.expiresAt > now)) return { kind: "expired" };
  return { kind: "found", grant };
}

export async function decideDeviceAuthorization(
  db: D1Like,
  hash: string,
  decision: "approved" | "denied",
  now: string,
): Promise<DecideOutcome> {
  const column = decision === "denied" ? "denied_at" : "approved_at";
  const result = await db
    .prepare(
      `UPDATE device_authorizations SET status = ?, ${column} = ?
       WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(decision, now, hash, now)
    .run();
  if (!(result.meta.changes ?? 0)) return { kind: "not_found" };
  return { kind: "decided" };
}

/** Advances the persisted polling state. When the grant is approved, it adds the
 * token and consumes the grant in one batch transaction, so concurrent pollers
 * cannot both win and a failure cannot burn the grant. Ports PollDeviceAuthorization
 * from internal/store/auth.go (see the file-level note on how this path stays
 * race-safe without D1's lacking interactive multi-statement transactions). */
export async function pollDeviceAuthorization(
  db: D1Like,
  codeHash: string,
  secretHash: string,
  now: string,
  token: APIToken,
): Promise<PollOutcome> {
  const row = await db
    .prepare(`SELECT ${GRANT_COLUMNS} FROM device_authorizations WHERE device_code_hash = ? AND device_secret_hash = ?`)
    .bind(codeHash, secretHash)
    .first<Record<string, unknown>>();
  if (!row) return { kind: "not_found" };
  const grant = rowToGrant(row);
  if (!(grant.expiresAt > now)) return { kind: "expired" };
  if (grant.status === "denied") return { kind: "denied" };
  if (grant.status === "consumed") return { kind: "consumed" };

  if (grant.status === "approved") {
    // One transaction: the token is added only while the grant is still approved,
    // then the grant is consumed. A concurrent loser adds nothing and gets the
    // same "consumed" outcome as a replay. If either statement fails, neither
    // applies, so a grant is never burned without a token.
    const [mint] = await db.batch([
      db
        .prepare(
          `INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM device_authorizations WHERE id = ? AND status = 'approved')`,
        )
        .bind(token.id, token.tokenHash, token.displayPrefix, token.deviceLabel, token.scopes, token.createdAt, token.expiresAt, grant.id),
      db
        .prepare(`UPDATE device_authorizations SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved'`)
        .bind(now, grant.id),
    ]);
    if ((mint?.meta.changes ?? 0) !== 1) return { kind: "consumed" };
    return { kind: "issued" };
  }

  if (grant.lastPollAt && now < addSeconds(grant.lastPollAt, grant.pollIntervalSeconds)) {
    const interval = Math.min(grant.pollIntervalSeconds + 5, 30);
    await db
      .prepare(`UPDATE device_authorizations SET last_poll_at = ?, poll_interval_seconds = ? WHERE id = ?`)
      .bind(now, interval, grant.id)
      .run();
    return { kind: "slow_down", interval };
  }

  if (grant.status === "pending") {
    await db
      .prepare(`UPDATE device_authorizations SET last_poll_at = ? WHERE id = ?`)
      .bind(now, grant.id)
      .run();
    return { kind: "pending", interval: grant.pollIntervalSeconds };
  }
  return { kind: "not_found" };
}

function addSeconds(isoTime: string, seconds: number): string {
  return new Date(new Date(isoTime).getTime() + seconds * 1000).toISOString();
}

// --- API tokens ---------------------------------------------------------------

function rowToToken(row: Record<string, unknown>): APIToken {
  return {
    id: String(row.id),
    tokenHash: String(row.token_hash),
    displayPrefix: String(row.display_prefix),
    deviceLabel: String(row.device_label),
    scopes: String(row.scopes),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at),
    revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
  };
}

export async function apiTokenByHash(db: D1Like, hash: string, now: string): Promise<APIToken | null> {
  const row = await db
    .prepare(
      `SELECT id, token_hash, display_prefix, device_label, scopes, created_at, expires_at, last_used_at, revoked_at
       FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
    .bind(hash, now)
    .first<Record<string, unknown>>();
  return row ? rowToToken(row) : null;
}

const DAY_MS = 86_400_000;

/** Records a use of the token and moves its expiry to now plus ttlDays, never
 * earlier. Returns the expiry. The checks are part of the UPDATE, so parallel
 * requests write once, and a token that was revoked or ran out since it was read
 * stays that way. UseAPIToken() in internal/store/auth.go runs the same statement. */
export async function useApiToken(db: D1Like, token: APIToken, now: string, ttlDays: number): Promise<string> {
  // How long the last write covers further use. Lifetimes under two days need
  // more than one write a day, or daily use could miss the end.
  const interval = Math.min(DAY_MS, (ttlDays * DAY_MS) / 2);
  const from = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
  const usedBefore = from(-interval);
  const endsBefore = from(ttlDays * DAY_MS - interval);
  if (token.lastUsedAt && token.lastUsedAt > usedBefore && token.expiresAt > endsBefore) return token.expiresAt;
  const row = await db
    .prepare(
      `UPDATE api_tokens SET last_used_at = ?1, expires_at = max(expires_at, ?2)
       WHERE id = ?3 AND revoked_at IS NULL AND expires_at > ?1 AND expires_at > ${DB_NOW}
       AND (last_used_at IS NULL OR last_used_at <= ?4 OR expires_at <= ?5) RETURNING expires_at`,
    )
    .bind(now, from(ttlDays * DAY_MS), token.id, usedBefore, endsBefore)
    .first<{ expires_at: string }>();
  return row?.expires_at ?? token.expiresAt;
}

export async function revokeApiToken(db: D1Like, id: string, now: string): Promise<void> {
  const result = await db
    .prepare(`UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
    .bind(now, id)
    .run();
  if (!(result.meta.changes ?? 0)) throw new NotFoundError("token not found");
}

/** Returns every token, the most recently used first. */
export async function listApiTokens(db: D1Like): Promise<APIToken[]> {
  const result = await db
    .prepare(
      `SELECT id, token_hash, display_prefix, device_label, scopes, created_at, expires_at, last_used_at, revoked_at
       FROM api_tokens ORDER BY coalesce(last_used_at, created_at) DESC`,
    )
    .all<Record<string, unknown>>();
  return (result.results ?? []).map(rowToToken);
}

// --- admin sessions -------------------------------------------------------------

const MAX_ANONYMOUS_SESSIONS = 256;

/** Keeps at most MAX_ANONYMOUS_SESSIONS that haven't signed in. A new one pushes
 * out the oldest: refusing it instead would let visitors who fill the cap keep
 * the owner from signing in. */
export async function createAdminSession(db: D1Like, session: AdminSession): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM admin_sessions WHERE expires_at <= ?`).bind(session.createdAt),
    db
      .prepare(
        `INSERT INTO admin_sessions (id, session_hash, authenticated, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(session.id, session.sessionHash, session.authenticated ? 1 : 0, session.createdAt, session.expiresAt),
    db
      .prepare(
        `DELETE FROM admin_sessions WHERE authenticated = 0 AND rowid <=
         (SELECT rowid FROM admin_sessions WHERE authenticated = 0 ORDER BY rowid DESC LIMIT 1 OFFSET ?)`,
      )
      .bind(MAX_ANONYMOUS_SESSIONS),
  ]);
}

export async function adminSessionByHash(db: D1Like, hash: string, now: string): Promise<AdminSession | null> {
  const row = await db
    .prepare(`SELECT id, session_hash, authenticated, created_at, expires_at FROM admin_sessions WHERE session_hash = ? AND expires_at > ?`)
    .bind(hash, now)
    .first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: String(row.id),
    sessionHash: String(row.session_hash),
    authenticated: toBool(row.authenticated),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  };
}

/** Authenticates the session if it hasn't expired, still has its old secret, and
 * the SQL condition holds. Everything is one UPDATE, so nothing can change in between. */
function signIn(db: D1Like, s: SignIn, condition: string, ...args: unknown[]): D1PreparedLike {
  return db
    .prepare(
      `UPDATE admin_sessions SET session_hash = ?, authenticated = 1, expires_at = ?
       WHERE id = ? AND session_hash = ? AND expires_at > ? AND expires_at > ${DB_NOW} AND ${condition}`,
    )
    .bind(s.newHash, s.expiresAt, s.sessionId, s.oldHash, nowIso(), ...args);
}

// For the statement after signIn() in a batch. The new secret is random, so its
// hash is stored only if that signIn() succeeded.
const SIGNED_IN = `EXISTS (SELECT 1 FROM admin_sessions WHERE session_hash = ?)`;

/** Returns false once any passkey exists. */
export async function signInWithPasscode(db: D1Like, s: SignIn): Promise<boolean> {
  const result = await signIn(db, s, `NOT EXISTS (SELECT 1 FROM passkeys)`).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function deleteAdminSession(db: D1Like, id: string): Promise<void> {
  await db.prepare(`DELETE FROM admin_sessions WHERE id = ?`).bind(id).run();
}

// --- passkeys and owner links ----------------------------------------------------
// Ports internal/store/passkeys.go. Each db.batch() below is one transaction.

export async function listPasskeys(db: D1Like): Promise<Passkey[]> {
  const result = await db
    .prepare(
      `SELECT id, credential_id, public_key, rp_id, label, sign_count, backup_eligible, created_at, last_used_at
       FROM passkeys ORDER BY created_at`,
    )
    .all<Record<string, unknown>>();
  return (result.results ?? []).map((row) => ({
    id: String(row.id),
    credentialId: String(row.credential_id),
    publicKey: String(row.public_key),
    rpId: String(row.rp_id),
    label: String(row.label),
    signCount: Number(row.sign_count),
    backupEligible: toBool(row.backup_eligible),
    createdAt: String(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at),
  }));
}

/** Returns false when the credential is already stored. */
export async function addPasskey(db: D1Like, p: Passkey): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO passkeys (id, credential_id, public_key, rp_id, label, sign_count, backup_eligible, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(credential_id) DO NOTHING`,
    )
    .bind(p.id, p.credentialId, p.publicKey, p.rpId, p.label, p.signCount, p.backupEligible ? 1 : 0, p.createdAt)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Deletes a passkey only while another one for rpId remains. The check is part
 * of the DELETE, so two removals at once can't leave none. */
export async function removePasskey(db: D1Like, id: string, rpId: string): Promise<"removed" | "last" | "not_found"> {
  const result = await db
    .prepare(`DELETE FROM passkeys WHERE id = ? AND EXISTS (SELECT 1 FROM passkeys WHERE id <> ? AND rp_id = ?)`)
    .bind(id, id, rpId)
    .run();
  if (result.meta.changes ?? 0) return "removed";
  return (await db.prepare(`SELECT 1 AS n FROM passkeys WHERE id = ?`).bind(id).first()) ? "last" : "not_found";
}

/** Records the use of a verified passkey and signs the session in. Returns
 * false if the passkey was removed meanwhile. */
export async function signInWithPasskey(
  db: D1Like,
  id: string,
  signCount: number,
  s: SignIn,
): Promise<boolean> {
  const [session] = await db.batch([
    signIn(db, s, `EXISTS (SELECT 1 FROM passkeys WHERE id = ?)`, id),
    db
      .prepare(`UPDATE passkeys SET sign_count = max(sign_count, ?), last_used_at = ? WHERE id = ? AND ${SIGNED_IN}`)
      .bind(signCount, nowIso(), id, s.newHash),
  ]);
  return (session?.meta.changes ?? 0) > 0;
}

/** Keeps one open challenge per session and purpose. */
export async function savePasskeyChallenge(
  db: D1Like,
  sessionId: string,
  purpose: "login" | "register",
  challenge: string,
  expiresAt: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO passkey_challenges (session_id, purpose, challenge, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, purpose) DO UPDATE SET challenge = excluded.challenge, expires_at = excluded.expires_at`,
    )
    .bind(sessionId, purpose, challenge, expiresAt)
    .run();
}

/** Returns the open challenge and deletes it in the same statement, so any
 * attempt uses it up, including a failed one. */
export async function takePasskeyChallenge(
  db: D1Like,
  sessionId: string,
  purpose: "login" | "register",
  now: string,
): Promise<string | null> {
  const row = await db
    .prepare(`DELETE FROM passkey_challenges WHERE session_id = ? AND purpose = ? RETURNING challenge, expires_at`)
    .bind(sessionId, purpose)
    .first<{ challenge: string; expires_at: string }>();
  return row && row.expires_at > now ? row.challenge : null;
}

/** Signs the session in and deletes the link in one transaction, so a link
 * can sign in only one session. Returns false for a used, expired, or unknown
 * link. scripts/owner-link.mjs creates the rows. */
export async function useOwnerLink(
  db: D1Like,
  secretHash: string,
  s: SignIn,
): Promise<boolean> {
  const [session] = await db.batch([
    signIn(db, s, `EXISTS (SELECT 1 FROM owner_links WHERE secret_hash = ? AND expires_at > ? AND expires_at > ${DB_NOW})`, secretHash, nowIso()),
    db.prepare(`DELETE FROM owner_links WHERE secret_hash = ? AND ${SIGNED_IN}`).bind(secretHash, s.newHash),
  ]);
  return (session?.meta.changes ?? 0) > 0;
}

// --- invites -----------------------------------------------------------------------
// Ports internal/store/invites.go.

/** Returns false when maxOpen invites are already open. The count is part of the
 * INSERT, so parallel requests can't all pass it. */
export async function createInvite(db: D1Like, invite: Invite, secretHash: string, maxOpen: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO invites (id, secret_hash, device_label, scopes, created_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM invites WHERE expires_at > ${DB_NOW}) < ?`,
    )
    .bind(invite.id, secretHash, invite.deviceLabel, invite.scopes, invite.createdAt, invite.expiresAt, maxOpen)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Returns the open invites, newest first. */
export async function listInvites(db: D1Like): Promise<Invite[]> {
  const result = await db
    .prepare(
      `SELECT id, device_label, scopes, created_at, expires_at FROM invites
       WHERE expires_at > ${DB_NOW} ORDER BY created_at DESC`,
    )
    .all<Record<string, unknown>>();
  return (result.results ?? []).map((row) => ({
    id: String(row.id),
    deviceLabel: String(row.device_label),
    scopes: String(row.scopes),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  }));
}

/** Does nothing if the invite is already gone. */
export async function cancelInvite(db: D1Like, id: string): Promise<void> {
  await db.prepare(`DELETE FROM invites WHERE id = ?`).bind(id).run();
}

/** Adds the token with the invite's name and scopes, and deletes the invite in
 * the same transaction. So one invite gives one token, and a failure leaves the
 * invite open. Returns null for a used, cancelled, expired, or unknown invite. */
export async function useInvite(
  db: D1Like,
  secretHash: string,
  token: Pick<APIToken, "id" | "tokenHash" | "displayPrefix" | "createdAt" | "expiresAt">,
): Promise<{ deviceLabel: string; scopes: string } | null> {
  const [minted] = await db.batch<{ device_label: string; scopes: string }>([
    db
      .prepare(
        `INSERT INTO api_tokens (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at)
         SELECT ?, ?, ?, device_label, scopes, ?, ? FROM invites WHERE secret_hash = ? AND expires_at > ${DB_NOW}
         RETURNING device_label, scopes`,
      )
      .bind(token.id, token.tokenHash, token.displayPrefix, token.createdAt, token.expiresAt, secretHash),
    // The token's ID is random, so it is stored only if the INSERT above added it.
    db
      .prepare(`DELETE FROM invites WHERE secret_hash = ? AND EXISTS (SELECT 1 FROM api_tokens WHERE id = ?)`)
      .bind(secretHash, token.id),
  ]);
  const row = minted?.results?.[0];
  return row ? { deviceLabel: row.device_label, scopes: row.scopes } : null;
}
