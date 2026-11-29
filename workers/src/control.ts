// Control worker entrypoint. Ports the control-origin half of
// internal/web/server.go's NewConfigured()/ServeHTTP(): the authenticated
// JSON API, device authorization, and the admin UI. Deploy with
// wrangler.control.toml on the control domain (see AGENTS.md — this must
// stay a different origin from the content worker; published HTML is active
// content and must never share an origin with admin sessions/credentials).

import { loadControlConfig, type WaymarkConfig } from "./config";
import { errJson, faviconRedirect, logPath, safeDecodeURIComponent } from "./http";
import { authenticate, hasScope } from "./auth";
import {
  handleAuthCheck,
  handleDeviceCode,
  handleDeviceToken,
  handleDiscovery,
  handleSelfRevoke,
} from "./device-api";
import { handleCreate, handleDelete, handleGetMeta, handleGetSource, handleList, handleUpdate } from "./pages-api";
import {
  controlSecurityHeaders,
  handleActivate,
  handleActivateDecision,
  handleAdminCSS,
  handleAdminLogin,
  handleAdminLoginPost,
  handleAdminLogout,
  handleAdminTokenRevoke,
  handleAdminTokens,
  requireAdmin,
  type AdminCtx,
} from "./admin";
import { handleCreateAsset, handleDeleteAsset, handleGetAssetMeta, handleListAssets } from "./assets";
import { runCleanup } from "./cleanup";
import { nowIso } from "./store";
import { FAVICON_SVG } from "./theme.generated";
import type { ControlEnv, Credential } from "./types";

function controlRouteAllowed(pathname: string): boolean {
  return (
    pathname === "/.well-known/waymark" ||
    pathname === "/favicon.svg" ||
    pathname === "/favicon.ico" ||
    pathname.startsWith("/api/") ||
    pathname === "/activate" ||
    pathname.startsWith("/admin/")
  );
}

/** Stamps the control-origin security headers onto a response. Go's
 * ServeHTTP() applies setControlHeaders() to *every* control-host response
 * (server.go), not just the admin HTML — including all /api/* JSON such as
 * the device-token poll response that carries an access_token. Mirror that
 * by wrapping every response this worker returns. */
function applyControlHeaders(response: Response): Response {
  const wrapped = new Response(response.body, response);
  for (const [key, value] of Object.entries(controlSecurityHeaders())) {
    wrapped.headers.set(key, value);
  }
  return wrapped;
}

export default {
  async fetch(request: Request, env: ControlEnv): Promise<Response> {
    const start = Date.now();
    const url = new URL(request.url);
    const pathname = url.pathname;

    const response = applyControlHeaders(await dispatch(request, env, pathname));
    const durationMs = Date.now() - start;
    console.log(`${request.method} ${logPath(pathname)} -> ${response.status} (${durationMs}ms)`);
    return response;
  },

  async scheduled(_event: ScheduledEvent, env: ControlEnv): Promise<void> {
    const result = await runCleanup(env.DB);
    if (result.pagesDeleted > 0) console.log(`expiry sweep: removed ${result.pagesDeleted} page(s)`);
    if (result.assetsDeleted > 0) console.log(`asset expiry sweep: removed ${result.assetsDeleted} asset(s)`);
    if (result.authRowsDeleted > 0) console.log(`auth expiry sweep: removed ${result.authRowsDeleted} record(s)`);
    if (result.rateLimitRowsDeleted > 0) {
      console.log(`rate-limit sweep: removed ${result.rateLimitRowsDeleted} bucket(s)`);
    }
  },
};

async function dispatch(request: Request, env: ControlEnv, pathname: string): Promise<Response> {
  let config: WaymarkConfig;
  try {
    config = loadControlConfig(env);
  } catch (err) {
    return errJson(500, `server misconfigured: ${(err as Error).message}`);
  }

  const host = request.headers.get("Host") ?? "";
  if (config.legacyHosts.includes(host.toLowerCase())) {
    const url = new URL(request.url);
    return Response.redirect(`${config.controlUrl}${url.pathname}${url.search}`, 308);
  }
  const hostMatches = host.toLowerCase() === config.controlHost.toLowerCase();
  if (pathname !== "/healthz" && (!hostMatches || !controlRouteAllowed(pathname))) {
    return new Response("misdirected request", { status: 421 });
  }

  const adminCtx: AdminCtx = {
    db: env.DB,
    adminPasscode: config.adminPasscode,
    controlUrl: config.controlUrl,
    secureCookie: config.secureCookie,
    trustForwardedIp: config.trustForwardedIp,
  };

  return route(request, env, config, adminCtx, pathname);
}

async function requireScope(
  env: ControlEnv,
  request: Request,
  scope: "pages:read" | "pages:write",
): Promise<Response | Credential> {
  const credential = await authenticate(env.DB, request, nowIso());
  if (!credential) return errJson(401, "unauthorized");
  if (!hasScope(credential.scopes, scope)) return errJson(403, "insufficient_scope");
  return credential;
}

async function route(
  request: Request,
  env: ControlEnv,
  config: WaymarkConfig,
  adminCtx: AdminCtx,
  pathname: string,
): Promise<Response> {
  const method = request.method;

  if (method === "GET" && pathname === "/healthz") return new Response("ok");
  if (method === "GET" && pathname === "/.well-known/waymark") {
    return handleDiscovery(config.controlUrl, config.publicUrl);
  }
  if (method === "GET" && pathname === "/favicon.svg") {
    return new Response(FAVICON_SVG, {
      headers: { ...controlSecurityHeaders(), "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" },
    });
  }
  if (method === "GET" && pathname === "/favicon.ico") {
    return faviconRedirect(controlSecurityHeaders());
  }

  // --- authenticated JSON API ---
  if (pathname === "/api/auth" && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleAuthCheck(credential);
  }
  if (pathname === "/api/pages" && method === "POST") {
    const credential = await requireScope(env, request, "pages:write");
    if (credential instanceof Response) return credential;
    return handleCreate(env.DB, config.publicUrl, request);
  }
  if (pathname === "/api/pages" && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleList(env.DB, config.publicUrl, request);
  }
  const pageSourceMatch = pathname.match(/^\/api\/pages\/([^/]+)\/source$/);
  if (pageSourceMatch && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleGetSource(env.DB, config.controlUrl, config.publicUrl, safeDecodeURIComponent(pageSourceMatch[1]!));
  }
  const pageIdMatch = pathname.match(/^\/api\/pages\/([^/]+)$/);
  if (pageIdMatch && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleGetMeta(env.DB, config.publicUrl, safeDecodeURIComponent(pageIdMatch[1]!));
  }
  if (pageIdMatch && method === "PUT") {
    const credential = await requireScope(env, request, "pages:write");
    if (credential instanceof Response) return credential;
    return handleUpdate(env.DB, config.publicUrl, safeDecodeURIComponent(pageIdMatch[1]!), request);
  }
  if (pageIdMatch && method === "DELETE") {
    const credential = await requireScope(env, request, "pages:write");
    if (credential instanceof Response) return credential;
    return handleDelete(env.DB, safeDecodeURIComponent(pageIdMatch[1]!));
  }

  if (pathname === "/api/assets" && method === "POST") {
    const credential = await requireScope(env, request, "pages:write");
    if (credential instanceof Response) return credential;
    return handleCreateAsset(env.DB, config.publicUrl, request);
  }
  if (pathname === "/api/assets" && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleListAssets(env.DB, config.publicUrl, request);
  }
  const assetIdMatch = pathname.match(/^\/api\/assets\/([^/]+)$/);
  if (assetIdMatch && method === "GET") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleGetAssetMeta(env.DB, config.publicUrl, safeDecodeURIComponent(assetIdMatch[1]!));
  }
  if (assetIdMatch && method === "DELETE") {
    const credential = await requireScope(env, request, "pages:write");
    if (credential instanceof Response) return credential;
    return handleDeleteAsset(env.DB, safeDecodeURIComponent(assetIdMatch[1]!));
  }

  if (pathname === "/api/auth/device/code" && method === "POST") {
    return handleDeviceCode(env.DB, request, config.adminPasscode, config.controlUrl, config.trustForwardedIp);
  }
  if (pathname === "/api/auth/device/token" && method === "POST") {
    return handleDeviceToken(env.DB, request, config.adminPasscode, config.tokenTtlDays, config.trustForwardedIp);
  }
  if (pathname === "/api/auth/revoke" && method === "POST") {
    const credential = await requireScope(env, request, "pages:read");
    if (credential instanceof Response) return credential;
    return handleSelfRevoke(env.DB, credential);
  }

  // --- admin UI ---
  if (pathname === "/activate" && method === "GET") {
    return requireAdmin(adminCtx, request, () => handleActivate(adminCtx, request));
  }
  if (pathname === "/activate" && method === "POST") {
    return requireAdmin(adminCtx, request, () => handleActivateDecision(adminCtx, request));
  }
  if (pathname === "/admin/login" && method === "GET") {
    return handleAdminLogin(adminCtx, request);
  }
  if (pathname === "/admin/login" && method === "POST") {
    return handleAdminLoginPost(adminCtx, request);
  }
  if (pathname === "/admin/logout" && method === "POST") {
    return requireAdmin(adminCtx, request, () => handleAdminLogout(adminCtx, request));
  }
  if (pathname === "/admin/tokens" && method === "GET") {
    return requireAdmin(adminCtx, request, () => handleAdminTokens(adminCtx, request));
  }
  const tokenRevokeMatch = pathname.match(/^\/admin\/tokens\/([^/]+)\/revoke$/);
  if (tokenRevokeMatch && method === "POST") {
    const tokenId = safeDecodeURIComponent(tokenRevokeMatch[1]!);
    return requireAdmin(adminCtx, request, () => handleAdminTokenRevoke(adminCtx, request, tokenId));
  }
  if (pathname === "/admin/style.css" && method === "GET") {
    return handleAdminCSS();
  }

  return new Response("not found", { status: 404, headers: controlSecurityHeaders() });
}
