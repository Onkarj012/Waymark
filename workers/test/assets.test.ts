import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import controlWorker from "../src/control";
import contentWorker from "../src/content";
import { MAX_ASSET_BYTES, assetContentType, blobToBytes, parseRange } from "../src/assets";
import { runCleanup } from "../src/cleanup";
import { hashHighEntropy } from "../src/crypto";
import { logPath } from "../src/http";
import { validateRawDocument } from "../src/render";
import { createFakeD1, type FakeD1 } from "./fake-d1";
import { CONTROL_HOST, PUBLIC_HOST, makeContentEnv, makeEnv, request } from "./test-env";

let db: FakeD1;
const token = "waymark_assets.secret";

beforeEach(async () => {
  db = createFakeD1();
  await db.prepare(`INSERT INTO api_tokens
    (id, token_hash, display_prefix, device_label, scopes, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(
    "asset-token", await hashHighEntropy(token), "waymark_assets", "Asset test", "pages:read pages:write",
    "2026-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z",
  ).run();
});

function upload(query: string, body: Uint8Array | string, credential = token, host = CONTROL_HOST): Promise<Response> {
  return controlWorker.fetch(
    request(host, `/api/assets?${query}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/octet-stream" },
      body,
    }),
    makeEnv(db),
  );
}

function api(method: string, path: string): Promise<Response> {
  return controlWorker.fetch(request(CONTROL_HOST, path, { method, headers: { Authorization: `Bearer ${token}` } }), makeEnv(db));
}

function publicGet(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return contentWorker.fetch(request(PUBLIC_HOST, path, { headers }), makeContentEnv(db));
}

describe("asset contract", () => {
  it("matches the Go name/type table", () => {
    expect(assetContentType("chart.png")).toEqual({ contentType: "image/png" });
    expect(assetContentType("Hero_Shot-2.JPG")).toEqual({ contentType: "image/jpeg" });
    expect(assetContentType("scene.glb")).toEqual({ contentType: "model/gltf-binary" });
    expect(assetContentType("data.v2.json")).toEqual({ contentType: "application/json; charset=utf-8" });
    expect(assetContentType("three.module.mjs")).toEqual({ contentType: "text/javascript; charset=utf-8" });
    for (const bad of ["", ".hidden.png", "-dash.png", "dir/file.png", "space name.png", "noext", "trailing.", "page.html", "doc.pdf", "toString", "a.constructor", "ünicode.png", `${"a".repeat(128)}.png`]) {
      expect("error" in assetContentType(bad), bad).toBe(true);
    }
  });

  it("parses single byte ranges like Go's ServeContent", () => {
    expect(parseRange("bytes=0-0", 10)).toEqual({ start: 0, end: 0 });
    expect(parseRange("bytes=5-", 10)).toEqual({ start: 5, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=2-99", 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,4-5", 10)).toBeNull();
    expect(parseRange("items=0-1", 10)).toBeNull();
  });

  it("normalizes every BLOB shape D1 may return", () => {
    const want = [1, 2, 3];
    expect([...blobToBytes([1, 2, 3])]).toEqual(want);
    expect([...blobToBytes(new Uint8Array(want))]).toEqual(want);
    expect([...blobToBytes(new Uint8Array(want).buffer)]).toEqual(want);
  });
});

describe("asset lifecycle", () => {
  it("uploads, serves byte-exact with safe headers, lists, and deletes", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10]);
    const created = await upload("name=chart.png&ttl_days=7", png);
    expect(created.status).toBe(201);
    const asset = (await created.json()) as Record<string, unknown>;
    const sha = createHash("sha256").update(png).digest("hex");
    expect(asset).toMatchObject({ name: "chart.png", content_type: "image/png", size: png.byteLength, sha256: sha });
    expect(asset.id).toMatch(/^[0-9A-Za-z]{12}$/);
    expect(asset.url).toBe(`http://${PUBLIC_HOST}/a/${asset.id}/chart.png`);
    expect(asset.expires_at).toBeTypeOf("string");

    const served = await publicGet(`/a/${asset.id}/chart.png`);
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);
    expect(Object.fromEntries(served.headers)).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
      "x-robots-tag": "noindex, nofollow",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      etag: `"${sha}"`,
    });
    expect((await publicGet(`/a/${asset.id}/chart.png`, { "If-None-Match": `"${sha}"` })).status).toBe(304);
    const ranged = await publicGet(`/a/${asset.id}/chart.png`, { Range: "bytes=1-3" });
    expect(ranged.status).toBe(206);
    expect(new TextDecoder().decode(await ranged.arrayBuffer())).toBe("PNG");
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 1-3/${png.byteLength}`);
    expect((await publicGet(`/a/${asset.id}/chart.png`, { Range: "bytes=999-" })).status).toBe(416);
    expect((await publicGet(`/a/${asset.id}/other.png`)).status).toBe(404);

    const listed = (await (await api("GET", "/api/assets")).json()) as { assets: Array<Record<string, unknown>> };
    expect(listed.assets).toHaveLength(1);
    expect(listed.assets[0]).toMatchObject({ id: asset.id, size: png.byteLength });
    expect((await api("GET", `/api/assets/${asset.id}`)).status).toBe(200);

    expect((await api("DELETE", `/api/assets/${asset.id}`)).status).toBe(200);
    expect((await publicGet(`/a/${asset.id}/chart.png`)).status).toBe(404);
    expect((await api("DELETE", `/api/assets/${asset.id}`)).status).toBe(404);
  });

  it("validates names, TTL, emptiness, and size with Go's messages", async () => {
    const cases: Array<[string, Uint8Array | string, number, string]> = [
      ["", "x", 400, "name is required"],
      ["name=page.html", "x", 400, "unsupported asset type"],
      ["name=..%2Fx.png", "x", 400, "start with a letter or digit"],
      ["name=a.png&ttl_days=-1", "x", 400, "ttl_days"],
      ["name=a.png&ttl_days=36501", "x", 400, "ttl_days"],
      ["name=a.png", "", 400, "asset is empty"],
      ["name=a.png", new Uint8Array(MAX_ASSET_BYTES + 1), 413, "exceeds maximum"],
    ];
    for (const [query, body, status, message] of cases) {
      const res = await upload(query, body);
      expect(res.status, query).toBe(status);
      expect(((await res.json()) as { error: string }).error, query).toContain(message);
    }
    expect((await upload("name=a.png", new Uint8Array(MAX_ASSET_BYTES))).status).toBe(201);
  });

  it("keeps the API on the control origin and bytes on the content origin", async () => {
    expect((await upload("name=a.png", "x", token, PUBLIC_HOST)).status).toBe(421);
    const asset = (await (await upload("name=a.png", "x")).json()) as { id: string };
    const onControl = await controlWorker.fetch(request(CONTROL_HOST, `/a/${asset.id}/a.png`), makeEnv(db));
    expect(onControl.status).toBe(421);
    expect((await upload("name=a.png", "x", "")).status).toBe(401);
    await db.prepare("UPDATE api_tokens SET scopes = ?").bind("pages:read").run();
    expect((await upload("name=a.png", "x")).status).toBe(403);
  });

  it("hides expired assets and sweeps them", async () => {
    const asset = (await (await upload("name=data.json&ttl_days=1", "{}")).json()) as { id: string };
    await db.prepare("UPDATE assets SET expires_at = ?").bind("2000-01-01T00:00:00.000Z").run();
    expect((await publicGet(`/a/${asset.id}/data.json`)).status).toBe(404);
    const result = await runCleanup(db);
    expect(result.assetsDeleted).toBe(1);
  });
});

describe("publishing contract", () => {
  it("accepts any styling approach, matching the Go validator", () => {
    const head = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>T</title>`;
    for (const doc of [
      `${head}<script src="https://cdn.tailwindcss.com"></script></head><body class="p-8"><h1>Hi</h1></body></html>`,
      `${head}<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/water.css@2/out/water.css"></head><body><p>Hi</p></body></html>`,
      `${head}<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three/build/three.module.js"}}</script></head><body><script type="module">import * as THREE from "three";</script></body></html>`,
      `${head}</head><body><p>Plain</p></body></html>`,
    ]) {
      expect(validateRawDocument(doc)).toBeNull();
    }
  });

  it("marks public pages noindex and redacts asset IDs in logs", async () => {
    await db.prepare(`INSERT INTO pages (id, title, slug, html, raw, created_at, updated_at, expires_at) VALUES (?, ?, '', ?, 1, ?, ?, NULL)`)
      .bind("pageid000001", "T", "<!DOCTYPE html><html><head></head><body></body></html>", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")
      .run();
    expect((await publicGet("/p/pageid000001")).headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(logPath("/a/secret/chart.png")).toBe("/a/[redacted]");
    expect(logPath("/api/assets/secret")).toBe("/api/assets/[redacted]");
  });
});
