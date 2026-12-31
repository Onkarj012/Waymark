// Ports internal/asset/asset.go (the name/type contract), the asset half of
// internal/store (assets.go), and internal/web/assets.go (API + public
// serving). Assets are immutable files a page references: images, fonts,
// data, 3D models, media, and scripts. The extension decides the served
// Content-Type; clients cannot choose arbitrary types.

import { BodyTooLargeError, readBodyBytes } from "./body";
import { errJson, json } from "./http";
import { newId } from "./id";
import { nowIso } from "./store";
import type { D1Like } from "./types";
import { MAX_TTL_DAYS, TTL_TOO_LONG, ttlToExpiry } from "./pages-api";

/** Per-asset cap; leaves room for metadata inside D1's 2,000,000-byte row. */
export const MAX_ASSET_BYTES = 1_500_000;
export const MAX_ASSET_NAME_BYTES = 128;

/** Byte-for-byte the same table as internal/asset/asset.go. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  ktx2: "image/ktx2",
  hdr: "image/vnd.radiance",
  exr: "image/x-exr",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  json: "application/json; charset=utf-8",
  geojson: "application/geo+json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  parquet: "application/vnd.apache.parquet",
  arrow: "application/vnd.apache.arrow.file",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json; charset=utf-8",
  bin: "application/octet-stream",
  obj: "model/obj",
  mtl: "model/mtl",
  stl: "model/stl",
  ply: "application/octet-stream",
  usdz: "model/vnd.usdz+zip",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  webm: "video/webm",
  vtt: "text/vtt; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
};

/** Returns { contentType } or { error } with the same messages as Go. */
export function assetContentType(name: string): { contentType: string } | { error: string } {
  if (name === "") return { error: "asset name is required" };
  if (new TextEncoder().encode(name).byteLength > MAX_ASSET_NAME_BYTES) {
    return { error: `asset name exceeds maximum of ${MAX_ASSET_NAME_BYTES} bytes` };
  }
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    const alnum = /^[A-Za-z0-9]$/.test(c);
    if (i === 0 && !alnum) return { error: "asset name must start with a letter or digit" };
    if (!alnum && c !== "." && c !== "_" && c !== "-") {
      return { error: "asset name may contain only letters, digits, '.', '_', and '-'" };
    }
  }
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return { error: "asset name needs a file extension" };
  const ext = name.slice(dot + 1).toLowerCase();
  const contentType = Object.prototype.hasOwnProperty.call(ASSET_TYPES, ext) ? ASSET_TYPES[ext] : undefined;
  if (!contentType) return { error: `unsupported asset type: .${ext}` };
  return { contentType };
}

// --- storage ----------------------------------------------------------------

export interface AssetMeta {
  id: string;
  name: string;
  contentType: string;
  size: number;
  sha256: string;
  createdAt: string;
  expiresAt: string | null;
}

interface AssetRow {
  id: string;
  name: string;
  content_type: string;
  size: number;
  sha256: string;
  created_at: string;
  expires_at: string | null;
  data?: unknown;
}

function rowToMeta(row: AssetRow): AssetMeta {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: Number(row.size),
    sha256: row.sha256,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
  };
}

/** D1 may return BLOB columns as an ArrayBuffer, a typed array, or a plain
 * array of byte values depending on runtime version; normalize all three. */
export function blobToBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  return new Uint8Array(0);
}

const META_COLUMNS = "id, name, content_type, length(data) AS size, sha256, created_at, expires_at";

export async function createAsset(db: D1Like, meta: AssetMeta, data: Uint8Array): Promise<void> {
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  await db
    .prepare(
      `INSERT INTO assets (id, name, content_type, data, sha256, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(meta.id, meta.name, meta.contentType, buffer, meta.sha256, meta.createdAt, meta.expiresAt)
    .run();
}

export async function getAsset(db: D1Like, id: string): Promise<{ meta: AssetMeta; data: Uint8Array } | null> {
  const row = await db.prepare(`SELECT ${META_COLUMNS}, data FROM assets WHERE id = ?`).bind(id).first<AssetRow>();
  if (!row) return null;
  return { meta: rowToMeta(row), data: blobToBytes(row.data) };
}

export async function getAssetMeta(db: D1Like, id: string): Promise<AssetMeta | null> {
  const row = await db.prepare(`SELECT ${META_COLUMNS} FROM assets WHERE id = ?`).bind(id).first<AssetRow>();
  return row ? rowToMeta(row) : null;
}

export async function listAssets(db: D1Like, limit: number): Promise<AssetMeta[]> {
  let stmt = db.prepare(`SELECT ${META_COLUMNS} FROM assets ORDER BY created_at DESC${limit > 0 ? " LIMIT ?" : ""}`);
  if (limit > 0) stmt = stmt.bind(limit);
  const result = await stmt.all<AssetRow>();
  return (result.results ?? []).map(rowToMeta);
}

export async function deleteAsset(db: D1Like, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM assets WHERE id = ?`).bind(id).run();
  return (result.meta.changes ?? 0) > 0;
}

export async function deleteExpiredAssets(db: D1Like, nowIsoValue: string): Promise<number> {
  const result = await db
    .prepare(`DELETE FROM assets WHERE expires_at IS NOT NULL AND expires_at <= ?`)
    .bind(nowIsoValue)
    .run();
  return result.meta.changes ?? 0;
}

// --- API (control origin) ----------------------------------------------------

export interface AssetResp {
  id: string;
  name: string;
  url: string;
  content_type: string;
  size: number;
  sha256: string;
  created_at: string;
  expires_at?: string;
}

function toResp(publicUrl: string, meta: AssetMeta): AssetResp {
  return {
    id: meta.id,
    name: meta.name,
    url: `${publicUrl}/a/${meta.id}/${meta.name}`,
    content_type: meta.contentType,
    size: meta.size,
    sha256: meta.sha256,
    created_at: meta.createdAt,
    expires_at: meta.expiresAt ?? undefined,
  };
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleCreateAsset(db: D1Like, publicUrl: string, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const name = query.get("name") ?? "";
  const typed = assetContentType(name);
  if ("error" in typed) return errJson(400, typed.error);
  let ttlDays = 0;
  const ttlRaw = query.get("ttl_days");
  if (ttlRaw !== null && ttlRaw !== "") {
    ttlDays = /^\d+$/.test(ttlRaw) ? Number(ttlRaw) : -1;
    if (!Number.isSafeInteger(ttlDays) || ttlDays < 0) return errJson(400, "ttl_days must be a non-negative integer");
    if (ttlDays > MAX_TTL_DAYS) return errJson(400, TTL_TOO_LONG);
  }
  let data: Uint8Array;
  try {
    data = await readBodyBytes(request, MAX_ASSET_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) return errJson(413, `asset exceeds maximum of ${MAX_ASSET_BYTES} bytes`);
    return errJson(400, "could not read request body");
  }
  if (data.byteLength === 0) return errJson(400, "asset is empty");

  const now = nowIso();
  const meta: AssetMeta = {
    id: "",
    name,
    contentType: typed.contentType,
    size: data.byteLength,
    sha256: await sha256Hex(data),
    createdAt: now,
    expiresAt: ttlToExpiry(now, ttlDays),
  };
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    meta.id = newId();
    try {
      await createAsset(db, meta, data);
      return json(201, toResp(publicUrl, meta));
    } catch (err) {
      lastError = err;
    }
  }
  console.error("create asset failed", lastError);
  return errJson(500, "could not save asset");
}

export async function handleListAssets(db: D1Like, publicUrl: string, request: Request): Promise<Response> {
  let limit = 50;
  const raw = new URL(request.url).searchParams.get("limit");
  if (raw !== null && /^\d+$/.test(raw)) limit = Number(raw);
  const assets = await listAssets(db, limit);
  return json(200, { assets: assets.map((meta) => toResp(publicUrl, meta)) });
}

export async function handleGetAssetMeta(db: D1Like, publicUrl: string, id: string): Promise<Response> {
  const meta = await getAssetMeta(db, id);
  if (!meta) return errJson(404, "asset not found");
  return json(200, toResp(publicUrl, meta));
}

export async function handleDeleteAsset(db: D1Like, id: string): Promise<Response> {
  if (!(await deleteAsset(db, id))) return errJson(404, "asset not found");
  return json(200, { id, deleted: true });
}

// --- public serving (content origin) -----------------------------------------

export function assetHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  };
}

/** Serves GET/HEAD /a/{id}/{name}, including single byte ranges. The name
 * must match exactly so each asset has a single URL. Mirrors handleServeAsset() in internal/web/assets.go. */
export async function serveAsset(db: D1Like, request: Request, id: string, name: string): Promise<Response> {
  let found;
  try {
    found = await getAsset(db, id);
  } catch {
    return new Response("internal error", { status: 500 });
  }
  if (!found || found.meta.name !== name || (found.meta.expiresAt && !(found.meta.expiresAt > nowIso()))) {
    return new Response("404 page not found\n", { status: 404 });
  }
  const etag = `"${found.meta.sha256}"`;
  const total = found.data.byteLength;
  const headers: Record<string, string> = { ...assetHeaders(found.meta.contentType), ETag: etag, "Accept-Ranges": "bytes" };
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });

  // Single byte ranges, as Go's http.ServeContent serves them: Safari needs
  // Range support to play video, and media seeking relies on it. A Range
  // with If-Range for a different ETag falls back to the full body.
  let body = found.data;
  let status = 200;
  const rangeHeader = request.headers.get("Range");
  const ifRange = request.headers.get("If-Range");
  if (rangeHeader && (!ifRange || ifRange === etag)) {
    const range = parseRange(rangeHeader, total);
    if (range === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${total}` } });
    }
    if (range) {
      body = found.data.subarray(range.start, range.end + 1);
      status = 206;
      headers["Content-Range"] = `bytes ${range.start}-${range.end}/${total}`;
    }
  }
  headers["Content-Length"] = String(body.byteLength);
  if (request.method === "HEAD") return new Response(null, { status, headers });
  return new Response(body, { status, headers });
}

/** Parses one "bytes=" range. Returns null to ignore the header (malformed or
 * multi-range, served as a full 200) and "unsatisfiable" for a 416. */
export function parseRange(header: string, total: number): { start: number; end: number } | null | "unsatisfiable" {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(match[1]);
  if (start >= total) return "unsatisfiable";
  const end = match[2] === "" ? total - 1 : Math.min(Number(match[2]), total - 1);
  if (end < start) return null;
  return { start, end };
}
