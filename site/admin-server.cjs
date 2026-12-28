#!/usr/bin/env node
// Admin server for the wiki-economics operator surface.
// - Local/dev mode: loopback-only API for scripts/dev.sh and Observable preview.
// - VPS mode: authenticated /admin page plus authenticated /admin-api/* routes.

const {sendFile, streamFile} = require("./file-response.cjs");
const {sendStatus} = require("./admin-status-response.cjs");
const {matchesEntityTag, staticCacheControl, staticEntityTag} = require("./static-cache.cjs");
const {createSharePreview} = require("./share-preview.cjs");
const http = require("http");
const {spawn} = require("child_process");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const {
  buildAuthorizeUrl,
  escapeHtml,
  normalizeUsername,
  parseAllowedUsernames,
  parseCookies,
  randomToken,
  sanitizeNextPath,
  serializeCookie,
  signJsonToken,
  verifyJsonToken,
} = require("./admin-auth.cjs");
const {
  lifecyclePath,
  resolveRefreshWikis,
  validateWikiLifecycle,
  wikisWithState,
} = require("../scripts/wiki-lifecycle.cjs");
const {evaluateFreshness} = require("./freshness.cjs");
const {auditSteps} = require("./audit-trail.cjs");
const {finishedOperations, operationLogTail, withoutPublications} = require("./finished-operations.cjs");
const {atOnce, inTurns} = require("./steps.cjs");
const {createMachineApi} = require("./machine-api.cjs");
const {stripAnsi, summarizeOperationLog} = require("./admin-operation-status.cjs");
const {buildOperationalTruth, latestPublicationPreflight} = require("./admin-operational-truth.cjs");
const {top50OnboardingStatus, wikiForEdition} = require("./admin-top50.cjs");
const {
  applyLifecycleMutation,
  immutableAuditEvent,
  mutateRegistry,
  qualificationCandidates,
  registryRevision,
} = require("./admin-lifecycle.cjs");
const {WIKI_PATTERN, otherProjectWikis} = require("../scripts/lib/wikimedia-projects.cjs");

const ROOT = path.resolve(__dirname, "..");
const INCOMPATIBLE_WIKIS = new RegExp(`incompatible merge schemas or algorithm versions between (${WIKI_PATTERN}) and (${WIKI_PATTERN})`, "i");
const WIKI_FILE = new RegExp(`^(${WIKI_PATTERN})(?:-|\\.|$)`, "i");
const TOP50_RANKING = require("./src/top-wikipedias.json");
const CAPACITY_POLICY = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "capacity-qualification.json"), "utf8"));
const RUNTIME_ENV = process.env.WIKI_ECON_ENV || "local";
const {
  ADMIN_ENABLED, ADMIN_SECURE_COOKIES, PORT, SITE_PORT,
  ADMIN_OPERATION_STALE_MS, ADMIN_DISPATCH_MINUTES, ADMIN_SESSION_TTL_SECS,
} = require("./admin-config.cjs").parseAdminConfig(process.env);
const BIND_HOST = process.env.WIKI_ECON_ADMIN_BIND_HOST || "127.0.0.1";
const DATA_DIR = resolveConfiguredPath("WIKI_ECON_DATA_DIR", "data");
const OUTPUT_DIR = resolveConfiguredPath("WIKI_ECON_OUTPUT_DIR", "output");
const QUALIFICATION_ROOT = resolveConfiguredPath(
  "WIKI_ECON_QUALIFICATION_ROOT",
  path.join("capacity", "qualifications"),
);
const GENERATOR_DIR = resolveConfiguredPath("WIKI_ECON_GENERATOR_DIR", path.join("site", "data-build"));
const SITE_DIST_DIR = resolveConfiguredPath("WIKI_ECON_SITE_DIST_DIR", path.join("site", "dist"));
const ADMIN_DIST_DIR = resolveConfiguredPath("WIKI_ECON_ADMIN_DIST_DIR", SITE_DIST_DIR);
const CONFIGURED_BIN = process.env.WIKI_ECON_BIN || "";
const FLEET_QUEUE_DIR = process.env.WIKI_ECON_FLEET_QUEUE_DIR
  ? resolveConfiguredPath("WIKI_ECON_FLEET_QUEUE_DIR", path.join("output", "_fleet"))
  : path.join(OUTPUT_DIR, "_fleet");
const ADMIN_STATE_DIR = path.join(OUTPUT_DIR, "_admin");
const ADMIN_CURRENT_JOB_PATH = path.join(ADMIN_STATE_DIR, "current-job.json");
const ADMIN_JOB_HISTORY_PATH = path.join(ADMIN_STATE_DIR, "job-history.json");
const ADMIN_LIFECYCLE_AUDIT_DIR = path.join(ADMIN_STATE_DIR, "lifecycle-audit");
const ADMIN_OPERATION_DIR = process.env.WIKI_ECON_ADMIN_OPERATION_DIR
  ? resolveConfiguredPath("WIKI_ECON_ADMIN_OPERATION_DIR", path.join("output", "_admin", "operations"))
  : path.join(ADMIN_STATE_DIR, "operations");
const ADMIN_EXECUTION_MODE = process.env.WIKI_ECON_ADMIN_EXECUTION_MODE
  || (RUNTIME_ENV === "production" ? "queue" : "direct");
// These ledgers live on Toolforge NFS, so webservice pod replacement cannot
// turn an interrupted operator action into an apparently idle pipeline.
const DEFAULT_RUNNER = {
  program: "cargo",
  args: ["run", "--release", "--"],
  label: "cargo run --release --",
};
const LEGACY_API_PREFIX = "/api";
const PROXY_API_PREFIX = "/admin-api";
const ADMIN_PAGE_PATH = "/admin";
const ADMIN_ASSET_PREFIX = "/admin-assets";
const ADMIN_ROOT_ASSET_PREFIXES = ["/_file/", "/_import/", "/_npm/", "/_observablehq/"];
const ADMIN_LOGIN_PATH = "/admin/login";
const ADMIN_LOGOUT_PATH = "/admin/logout";
const ADMIN_OAUTH_START_PATH = "/admin/oauth/start";
const ADMIN_OAUTH_CALLBACK_PATH = "/admin/oauth/callback";
const FRESHNESS_STATUS_PATH = "/health/freshness.json";
const ADMIN_AUTH_MODE = process.env.WIKI_ECON_ADMIN_AUTH_MODE || "none";
const AUTH_ENABLED = ADMIN_AUTH_MODE !== "none";
const ADMIN_ALLOWED_USERNAMES = parseAllowedUsernames(process.env.WIKI_ECON_ADMIN_ALLOWED_USERNAMES || "");
const ADMIN_SESSION_SECRET = process.env.WIKI_ECON_ADMIN_SESSION_SECRET || "";
const ADMIN_SESSION_COOKIE_NAME = process.env.WIKI_ECON_ADMIN_SESSION_COOKIE_NAME || "wiki_econ_admin_session";
const ADMIN_OAUTH_STATE_COOKIE_NAME = process.env.WIKI_ECON_ADMIN_OAUTH_STATE_COOKIE_NAME || "wiki_econ_admin_oauth_state";
const ADMIN_PUBLIC_ORIGIN = normalizeConfiguredOrigin(process.env.WIKI_ECON_ADMIN_PUBLIC_ORIGIN || "");
const ADMIN_MEDIAWIKI_HOST = (process.env.WIKI_ECON_ADMIN_MEDIAWIKI_HOST || "https://meta.wikimedia.org").replace(/\/+$/, "");
const ADMIN_MEDIAWIKI_CLIENT_ID = process.env.WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_ID || "";
const ADMIN_MEDIAWIKI_CLIENT_SECRET = process.env.WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_SECRET || "";
const ALLOWED_ORIGINS = resolveAllowedOrigins();
// Display-only: the admin server can't query Toolforge Jobs state directly
// (no Kubernetes/Toolforge API credentials in the pod), so the configured
// schedule is sourced from tool-wide config, not confirmed against Toolforge.
const REFRESH_SCHEDULE = process.env.WIKI_ECON_REFRESH_SCHEDULE || null;
const WIKI_LIFECYCLE_PATH = lifecyclePath(ROOT);
const BASE_WIKI_LIFECYCLE_PATH = path.join(ROOT, "config", "wiki-lifecycle.json");
let WIKI_LIFECYCLE = loadOrInitializeWikiLifecycle();
let REFRESH_WIKIS = resolveRefreshWikis(WIKI_LIFECYCLE);
let PUBLISHED_WIKIS = wikisWithState(WIKI_LIFECYCLE, "publication", "published");

let currentJob = null;
let jobLog = [];
let jobExitCode = null;
let lastJob = null;
let lastWikiJobs = new Map();
let lastGlobalJob = null;
// Capped history alongside the single "last job" trackers above, so the UI
// can show more than just the most recent run per wiki without needing any
// persistence beyond process lifetime.
const JOB_HISTORY_LIMIT = 5;
const ADMIN_JOB_HISTORY_LIMIT = 104;
const PERSISTED_LOG_LIMIT_BYTES = 128 * 1024;
let lastWikiJobHistory = new Map();
let lastGlobalJobHistory = [];
let jobPersistenceTimer = null;
let manifestCache = null;
let manifestCacheAt = 0;
const MANIFEST_CACHE_TTL_MS = 1500;
const REQUIRED_MERGED_METRICS = 9;
let supportedWikisCache = null;

if (!ADMIN_ENABLED) {
  console.error("Admin API is disabled for this runtime. Set WIKI_ECON_ADMIN_ENABLED=1 to opt in.");
  process.exit(1);
}

if (RUNTIME_ENV === "production" && !AUTH_ENABLED) {
  console.error("Refusing to run the admin server in production without authentication. Set WIKI_ECON_ADMIN_AUTH_MODE=mediawiki.");
  process.exit(1);
}

if (!new Set(["direct", "queue"]).has(ADMIN_EXECUTION_MODE)) {
  console.error(`Unsupported WIKI_ECON_ADMIN_EXECUTION_MODE: ${ADMIN_EXECUTION_MODE}. Expected "direct" or "queue".`);
  process.exit(1);
}

if (AUTH_ENABLED && ADMIN_AUTH_MODE !== "mediawiki") {
  console.error(`Unsupported WIKI_ECON_ADMIN_AUTH_MODE: ${ADMIN_AUTH_MODE}. Expected "none" or "mediawiki".`);
  process.exit(1);
}

if (AUTH_ENABLED) {
  const missing = [];
  if (!ADMIN_MEDIAWIKI_CLIENT_ID) missing.push("WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_ID");
  if (!ADMIN_MEDIAWIKI_CLIENT_SECRET) missing.push("WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_SECRET");
  if (!ADMIN_SESSION_SECRET || ADMIN_SESSION_SECRET.length < 32) missing.push("WIKI_ECON_ADMIN_SESSION_SECRET (32+ chars)");
  if (ADMIN_ALLOWED_USERNAMES.size === 0) missing.push("WIKI_ECON_ADMIN_ALLOWED_USERNAMES");
  if (missing.length > 0) {
    console.error(`Missing required admin auth configuration: ${missing.join(", ")}`);
    process.exit(1);
  }
}

function nextDispatchAt(after = new Date(), slotsAhead = 0) {
  if (ADMIN_DISPATCH_MINUTES.length === 0) return null;
  const cursor = new Date(after);
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  let remaining = slotsAhead;
  for (let checked = 0; checked < 24 * 60 * 8; checked += 1) {
    if (ADMIN_DISPATCH_MINUTES.includes(cursor.getUTCMinutes())) {
      if (remaining === 0) return cursor.toISOString();
      remaining -= 1;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return null;
}

function requestHeaderValue(req, name) {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0] || "";
  return raw || "";
}

function resolveConfiguredPath(envVar, fallback) {
  const value = process.env[envVar];
  if (!value) return path.resolve(ROOT, fallback);
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

function loadOrInitializeWikiLifecycle() {
  if (!fs.existsSync(WIKI_LIFECYCLE_PATH)) {
    const base = JSON.parse(fs.readFileSync(BASE_WIKI_LIFECYCLE_PATH, "utf8"));
    validateWikiLifecycle(base, BASE_WIKI_LIFECYCLE_PATH);
    atomicWriteJson(WIKI_LIFECYCLE_PATH, base);
  }
  return readWikiLifecycleFile();
}

function readWikiLifecycleFile() {
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(WIKI_LIFECYCLE_PATH, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read wiki lifecycle registry ${WIKI_LIFECYCLE_PATH}: ${error.message}`);
  }
  validateWikiLifecycle(registry, WIKI_LIFECYCLE_PATH);
  return registry;
}

function normalizeConfiguredOrigin(value) {
  const trimmed = String(value || "").trim();
  return trimmed ? trimmed.replace(/\/+$/, "") : "";
}

function resolveAllowedOrigins() {
  const configured = process.env.WIKI_ECON_ALLOWED_ORIGINS;
  const origins = new Set();
  if (configured) {
    for (const entry of configured.split(",")) {
      const origin = normalizeConfiguredOrigin(entry);
      if (origin) origins.add(origin);
    }
  }
  if (ADMIN_PUBLIC_ORIGIN) origins.add(ADMIN_PUBLIC_ORIGIN);
  if (origins.size === 0) {
    origins.add(`http://127.0.0.1:${SITE_PORT}`);
    origins.add(`http://localhost:${SITE_PORT}`);
  }
  return origins;
}

function currentRequestOrigin(req) {
  if (ADMIN_PUBLIC_ORIGIN) return ADMIN_PUBLIC_ORIGIN;
  const proto = requestHeaderValue(req, "x-forwarded-proto") || (RUNTIME_ENV === "production" ? "https" : "http");
  const host = requestHeaderValue(req, "x-forwarded-host") || requestHeaderValue(req, "host") || `127.0.0.1:${PORT}`;
  return normalizeConfiguredOrigin(`${proto}://${host}`);
}

function externalUrl(req, pathname) {
  return new URL(pathname, `${currentRequestOrigin(req)}/`).toString();
}

function isOriginAllowed(origin, req) {
  const normalized = normalizeConfiguredOrigin(origin);
  if (!normalized) return false;
  if (ALLOWED_ORIGINS.has("*")) return true;
  if (ALLOWED_ORIGINS.has(normalized)) return true;
  return normalized === currentRequestOrigin(req);
}

function applyCors(req, res) {
  const origin = requestHeaderValue(req, "origin");
  if (!origin) return;
  if (ALLOWED_ORIGINS.has("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return;
  }
  if (isOriginAllowed(origin, req)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
}

function appendSetCookie(res, cookieValue) {
  const current = res.getHeader("Set-Cookie");
  if (!current) {
    res.setHeader("Set-Cookie", [cookieValue]);
    return;
  }
  if (Array.isArray(current)) {
    res.setHeader("Set-Cookie", [...current, cookieValue]);
    return;
  }
  res.setHeader("Set-Cookie", [current, cookieValue]);
}

function clearAuthCookies(res) {
  const expired = new Date(0);
  appendSetCookie(res, serializeCookie(ADMIN_SESSION_COOKIE_NAME, "", {
    maxAge: 0,
    expires: expired,
    httpOnly: true,
    secure: ADMIN_SECURE_COOKIES,
    sameSite: "Lax",
    path: "/",
  }));
  appendSetCookie(res, serializeCookie(ADMIN_OAUTH_STATE_COOKIE_NAME, "", {
    maxAge: 0,
    expires: expired,
    httpOnly: true,
    secure: ADMIN_SECURE_COOKIES,
    sameSite: "Lax",
    path: "/",
  }));
}

function writeJson(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function writeHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end();
}

// Static fallback for the built Observable site. Only reached when nothing
// else in handleRequest matched, i.e. Cloud VPS never hits this path because
// nginx serves site assets directly and only proxies /admin* here.
const STATIC_MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".parquet": "application/octet-stream",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

function staticContentType(filePath) {
  return STATIC_MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}

// Mirrors nginx's `try_files $uri $uri.html $uri/ =404` against SITE_DIST_DIR.
function resolveStaticFileFrom(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/+/, "");
  const candidateRoot = path.resolve(root, relative);
  if (candidateRoot !== root && !candidateRoot.startsWith(root + path.sep)) {
    return null;
  }
  const candidates = [candidateRoot, `${candidateRoot}.html`, path.join(candidateRoot, "index.html")];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

const sharePreview = createSharePreview(SITE_DIST_DIR);

function resolveStaticFile(pathname) {
  return resolveStaticFileFrom(SITE_DIST_DIR, pathname);
}

function serveStaticAssetFrom(req, res, pathname, root, {isPrivate = false} = {}) {
  const filePath = resolveStaticFileFrom(root, pathname);
  if (!filePath) return false;
  const headers = {
    "Content-Type": staticContentType(filePath),
    "Cache-Control": staticCacheControl(pathname, isPrivate),
    Vary: isPrivate ? "Cookie, Accept-Encoding" : "Accept-Encoding",
    ETag: staticEntityTag(filePath),
  };
  if (matchesEntityTag(req.headers["if-none-match"], headers.ETag)) {
    delete headers["Content-Type"];
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  sendFile(req, res, filePath, headers);
  return true;
}

function serveStaticAsset(req, res, pathname) {
  return serveStaticAssetFrom(req, res, pathname, SITE_DIST_DIR);
}

function loginUrlFor(nextPath = ADMIN_PAGE_PATH) {
  return `${ADMIN_LOGIN_PATH}?next=${encodeURIComponent(sanitizeNextPath(nextPath, ADMIN_PAGE_PATH))}`;
}

function authStatus(session, req) {
  return {
    enabled: AUTH_ENABLED,
    mode: AUTH_ENABLED ? ADMIN_AUTH_MODE : "none",
    authenticated: AUTH_ENABLED ? Boolean(session) : true,
    loginUrl: AUTH_ENABLED && !session ? loginUrlFor(ADMIN_PAGE_PATH) : null,
    logoutUrl: AUTH_ENABLED && session ? ADMIN_LOGOUT_PATH : null,
    user: session ? {
      username: session.username,
      name: session.name || session.username,
    } : null,
    publicOrigin: currentRequestOrigin(req),
  };
}

function unauthorizedApiResponse(res, req) {
  writeJson(res, 401, {
    error: "Authentication required",
    auth: authStatus(null, req),
  });
}

function requireTrustedOrigin(req, res) {
  const origin = requestHeaderValue(req, "origin");
  if (origin && isOriginAllowed(origin, req)) return true;

  const referer = requestHeaderValue(req, "referer");
  if (referer) {
    try {
      const refererOrigin = new URL(referer).origin;
      if (isOriginAllowed(refererOrigin, req)) return true;
    } catch {
      // ignore parse failures
    }
  }

  writeJson(res, 403, { error: "Untrusted origin" });
  return false;
}

function readSession(req) {
  if (!AUTH_ENABLED) return null;
  const cookies = parseCookies(requestHeaderValue(req, "cookie"));
  const payload = verifyJsonToken(cookies[ADMIN_SESSION_COOKIE_NAME], ADMIN_SESSION_SECRET);
  if (!payload || typeof payload !== "object") return null;
  if (!payload.username || !payload.exp) return null;
  if ((Number(payload.exp) || 0) <= Math.floor(Date.now() / 1000)) return null;
  const normalized = normalizeUsername(payload.username);
  if (!ADMIN_ALLOWED_USERNAMES.has(normalized)) return null;
  return {
    username: normalized,
    name: typeof payload.name === "string" ? payload.name : normalized,
    sub: typeof payload.sub === "string" ? payload.sub : "",
    provider: typeof payload.provider === "string" ? payload.provider : "",
  };
}

function issueSession(res, profile) {
  const expiresAt = Math.floor(Date.now() / 1000) + ADMIN_SESSION_TTL_SECS;
  const token = signJsonToken({
    username: profile.username,
    name: profile.name || profile.username,
    sub: profile.sub,
    provider: ADMIN_MEDIAWIKI_HOST,
    exp: expiresAt,
  }, ADMIN_SESSION_SECRET);
  appendSetCookie(res, serializeCookie(ADMIN_SESSION_COOKIE_NAME, token, {
    maxAge: ADMIN_SESSION_TTL_SECS,
    httpOnly: true,
    secure: ADMIN_SECURE_COOKIES,
    sameSite: "Lax",
    path: "/",
  }));
}

function renderAuthPage({ title, heading, message, actionUrl, actionLabel, secondaryActionUrl, secondaryActionLabel }) {
  const secondary = secondaryActionUrl && secondaryActionLabel
    ? `<p><a href="${escapeHtml(secondaryActionUrl)}">${escapeHtml(secondaryActionLabel)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background:
        radial-gradient(circle at top, rgba(17, 94, 89, 0.16), transparent 45%),
        linear-gradient(180deg, #f5f7fb 0%, #edf1f7 100%);
      color: #17202a;
    }
    .card {
      width: min(32rem, calc(100vw - 2rem));
      box-sizing: border-box;
      background: rgba(255,255,255,0.92);
      border: 1px solid rgba(23,32,42,0.08);
      border-radius: 1.25rem;
      box-shadow: 0 18px 50px rgba(23,32,42,0.12);
      padding: 2rem;
    }
    h1 { margin: 0 0 0.75rem; font-size: 1.6rem; }
    p { line-height: 1.55; }
    a.button {
      display: inline-block;
      margin-top: 1rem;
      padding: 0.8rem 1rem;
      border-radius: 999px;
      background: #0b5d57;
      color: #fff;
      font-weight: 600;
      text-decoration: none;
    }
    code {
      padding: 0.15rem 0.35rem;
      border-radius: 0.4rem;
      background: rgba(23,32,42,0.08);
      font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${message}</p>
    ${actionUrl && actionLabel ? `<a class="button" href="${escapeHtml(actionUrl)}">${escapeHtml(actionLabel)}</a>` : ""}
    ${secondary}
  </main>
</body>
</html>`;
}

function renderMissingAdminPage() {
  return renderAuthPage({
    title: "Admin page unavailable",
    heading: "Admin page unavailable",
    message: "The built admin page was not found in the current site release. Run the site build before exposing the authenticated admin surface.",
  });
}

function serveAdminPage(res) {
  const adminHtmlPath = path.join(ADMIN_DIST_DIR, "admin.html");
  if (!fs.existsSync(adminHtmlPath)) {
    writeHtml(res, 503, renderMissingAdminPage());
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  streamFile(adminHtmlPath, res);
}

function renderLoginPage(req, message, nextPath) {
  const next = sanitizeNextPath(nextPath, ADMIN_PAGE_PATH);
  return renderAuthPage({
    title: "Sign in to wiki-economics admin",
    heading: "Sign in to wiki-economics admin",
    message,
    actionUrl: `${ADMIN_OAUTH_START_PATH}?next=${encodeURIComponent(next)}`,
    actionLabel: "Continue to sign in",
    secondaryActionUrl: "/",
    secondaryActionLabel: "Back to dashboard",
  });
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

function mediawikiEndpoint(pathSuffix) {
  return `${ADMIN_MEDIAWIKI_HOST}${pathSuffix}`;
}

function normalizeMediawikiProfile(profile) {
  const username = normalizeUsername(profile.username);
  if (!username) {
    throw new Error("The identity provider did not return a username.");
  }
  if (!ADMIN_ALLOWED_USERNAMES.has(username)) {
    throw new Error(`The signed-in user ${username} is not in the configured allowlist.`);
  }
  return {
    username,
    name: typeof profile.realname === "string" && profile.realname.trim() ? profile.realname.trim() : username,
    sub: profile.sub != null ? String(profile.sub) : username,
  };
}

async function startMediawikiLogin(req, res, nextPath) {
  const state = randomToken(24);
  const next = sanitizeNextPath(nextPath, ADMIN_PAGE_PATH);
  const stateToken = signJsonToken({
    state,
    next,
    exp: Math.floor(Date.now() / 1000) + 10 * 60,
  }, ADMIN_SESSION_SECRET);
  appendSetCookie(res, serializeCookie(ADMIN_OAUTH_STATE_COOKIE_NAME, stateToken, {
    maxAge: 10 * 60,
    httpOnly: true,
    secure: ADMIN_SECURE_COOKIES,
    sameSite: "Lax",
    path: "/",
  }));
  const authorizeUrl = buildAuthorizeUrl({
    authorizationEndpoint: mediawikiEndpoint("/w/rest.php/oauth2/authorize"),
    clientId: ADMIN_MEDIAWIKI_CLIENT_ID,
    redirectUri: externalUrl(req, ADMIN_OAUTH_CALLBACK_PATH),
    state,
  });
  redirect(res, authorizeUrl);
}

async function finishMediawikiLogin(req, res, url) {
  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  if (error) {
    const message = errorDescription ? `${error}: ${errorDescription}` : error;
    clearAuthCookies(res);
    redirect(res, `${ADMIN_LOGIN_PATH}?error=${encodeURIComponent(message)}`);
    return;
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookies = parseCookies(requestHeaderValue(req, "cookie"));
  const savedState = verifyJsonToken(cookies[ADMIN_OAUTH_STATE_COOKIE_NAME], ADMIN_SESSION_SECRET);
  clearAuthCookies(res);

  if (!code || !state || !savedState || typeof savedState !== "object") {
    redirect(res, `${ADMIN_LOGIN_PATH}?error=${encodeURIComponent("Missing or expired OAuth state.")}`);
    return;
  }
  if ((Number(savedState.exp) || 0) <= Math.floor(Date.now() / 1000)) {
    redirect(res, `${ADMIN_LOGIN_PATH}?error=${encodeURIComponent("OAuth state expired. Please try again.")}`);
    return;
  }
  if (savedState.state !== state) {
    redirect(res, `${ADMIN_LOGIN_PATH}?error=${encodeURIComponent("OAuth state mismatch. Please try again.")}`);
    return;
  }

  try {
    const tokenResponse = await fetchJson(mediawikiEndpoint("/w/rest.php/oauth2/access_token"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: ADMIN_MEDIAWIKI_CLIENT_ID,
        client_secret: ADMIN_MEDIAWIKI_CLIENT_SECRET,
        redirect_uri: externalUrl(req, ADMIN_OAUTH_CALLBACK_PATH),
      }),
    });
    if (!tokenResponse.access_token) {
      throw new Error("MediaWiki OAuth token response did not contain an access token.");
    }
    const profile = await fetchJson(mediawikiEndpoint("/w/rest.php/oauth2/resource/profile"), {
      headers: {
        Authorization: `Bearer ${tokenResponse.access_token}`,
      },
    });
    const normalized = normalizeMediawikiProfile(profile);
    issueSession(res, normalized);
    redirect(res, sanitizeNextPath(savedState.next, ADMIN_PAGE_PATH));
  } catch (authError) {
    redirect(res, `${ADMIN_LOGIN_PATH}?error=${encodeURIComponent(authError.message)}`);
  }
}

function resolveRunner() {
  const customBin = CONFIGURED_BIN;
  if (customBin) {
    return {
      program: customBin,
      args: [],
      label: customBin,
    };
  }
  return DEFAULT_RUNNER;
}

function runnerInfo() {
  const runner = resolveRunner();
  return {
    mode: CONFIGURED_BIN ? "bin" : "cargo",
    label: runner.label,
  };
}

function recordJobHistory(completedJob) {
  if (completedJob.wiki) {
    const history = [completedJob, ...(lastWikiJobHistory.get(completedJob.wiki) || [])].slice(0, JOB_HISTORY_LIMIT);
    lastWikiJobHistory.set(completedJob.wiki, history);
  } else {
    lastGlobalJobHistory = [completedJob, ...lastGlobalJobHistory].slice(0, JOB_HISTORY_LIMIT);
  }
  persistJobHistory();
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        console.error(`[admin] failed to clean temporary ledger ${temporary}: ${cleanupError.message}`);
      }
    }
    throw error;
  }
}

function reloadWikiLifecycle() {
  WIKI_LIFECYCLE = readWikiLifecycleFile();
  REFRESH_WIKIS = resolveRefreshWikis(WIKI_LIFECYCLE);
  PUBLISHED_WIKIS = wikisWithState(WIKI_LIFECYCLE, "publication", "published");
  return WIKI_LIFECYCLE;
}

function registerWikiLifecycle({ wiki, mode, resourceClass, operator, expectedRevision = null, requestId = null }) {
  const supported = new Set(loadSupportedWikis());
  if (!supported.has(wiki)) throw new Error(`${wiki} is not a supported Wikimedia history project`);
  const updatedAt = new Date().toISOString();
  const result = applyLifecycleMutation({
    lifecyclePath: WIKI_LIFECYCLE_PATH,
    auditDir: ADMIN_LIFECYCLE_AUDIT_DIR,
    mutation: {action: "register", wiki, mode, resourceClass},
    operator,
    requestId: requestId || adminRunId("register", wiki),
    expectedRevision,
    recordedAt: updatedAt,
  });
  reloadWikiLifecycle();
  return {
    wiki,
    lifecycle: result.current,
    previous: result.previous,
    lifecycleRevision: result.afterRevision,
    auditEvent: result.audit,
    updatedAt,
  };
}

function operationDirectories() {
  const directories = {
    queued: path.join(ADMIN_OPERATION_DIR, "queued"),
    running: path.join(ADMIN_OPERATION_DIR, "running"),
    history: path.join(ADMIN_OPERATION_DIR, "history"),
    logs: path.join(ADMIN_OPERATION_DIR, "logs"),
    dispatched: path.join(ADMIN_OPERATION_DIR, "dispatched"),
  };
  for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.join(directories.dispatched, "small"), {recursive: true});
  fs.mkdirSync(path.join(directories.dispatched, "medium_large"), {recursive: true});
  return directories;
}

function dispatchedOperationEntries(directories, limit = ADMIN_JOB_HISTORY_LIMIT) {
  return ["small", "medium_large"]
    .flatMap((resourceClass) => operationEntries(path.join(directories.dispatched, resourceClass), limit)
      .map((entry) => ({...entry, state: "dispatched", workerResourceClass: resourceClass})))
    .sort((left, right) => Date.parse(left.requestedAt || 0) - Date.parse(right.requestedAt || 0))
    .slice(0, limit);
}

function operationEntries(directory, limit = ADMIN_JOB_HISTORY_LIMIT) {
  return safeReadDir(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJsonFile(path.join(directory, name)))
    .filter((entry) => entry?.schemaVersion === 1)
    .map((entry) => {
      const heartbeatAge = Date.now() - Date.parse(entry.heartbeatAt || entry.updatedAt || entry.startedAt || 0);
      const stateEntry = ["running", "cancelling"].includes(entry.state)
        && Number.isFinite(heartbeatAge) && heartbeatAge > ADMIN_OPERATION_STALE_MS
        ? {...entry, originalState: entry.state, state: "stalled", heartbeatAgeMs: heartbeatAge}
        : entry;
      const rawLog = operationLogTail(entry.logPath).join("");
      return {
        ...stateEntry,
        ...summarizeOperationLog(stateEntry, rawLog),
        log: rawLog ? [stripAnsi(rawLog)] : [],
      };
    })
    .sort((left, right) => Date.parse(right.updatedAt || right.requestedAt || 0)
      - Date.parse(left.updatedAt || left.requestedAt || 0))
    .slice(0, limit);
}

function collapseOperationHistory(entries, limit = ADMIN_JOB_HISTORY_LIMIT) {
  const grouped = new Map();
  for (const entry of entries) {
    const identity = entry.requestId || entry.runId;
    if (!identity) continue;
    if (!grouped.has(identity)) grouped.set(identity, []);
    grouped.get(identity).push(entry);
  }
  const collapsed = Array.from(grouped.values()).map((attempts) => {
    const ordered = attempts.slice().sort((left, right) => Date.parse(left.updatedAt || left.finishedAt || left.requestedAt || 0)
      - Date.parse(right.updatedAt || right.finishedAt || right.requestedAt || 0));
    const latest = ordered.at(-1);
    const selected = latest;
    const terminalSucceeded = selected.state === "succeeded";
    return {
      ...selected,
      ...(terminalSucceeded ? {
        rawError: null,
        error: null,
        errorSummary: null,
        retryable: null,
        remediationCode: null,
        remediation: null,
      } : {}),
      attemptCount: ordered.length,
      upstreamWaitCount: Math.max(...ordered.map((entry) => Number(entry.upstreamWaitCount || 0))),
      attempts: ordered.map((entry) => ({
        state: entry.state,
        startedAt: entry.startedAt || null,
        finishedAt: entry.finishedAt || null,
        updatedAt: entry.updatedAt || null,
        selectedSnapshot: entry.selectedSnapshot || null,
        errorSummary: entry.state === "succeeded" ? null : entry.errorSummary || null,
      })),
    };
  });
  return collapsed.map((entry) => {
    if (entry.state !== "failed") return entry;
    const entryTime = Date.parse(entry.updatedAt || entry.finishedAt || entry.requestedAt || 0);
    const resolution = collapsed.find((candidate) => candidate.state === "succeeded"
      && candidate.action === entry.action
      && candidate.wiki === entry.wiki
      && Date.parse(candidate.updatedAt || candidate.finishedAt || candidate.requestedAt || 0) > entryTime);
    return resolution ? {
      ...entry,
      state: "superseded",
      originalState: "failed",
      resolvedByRequestId: resolution.requestId || resolution.runId || null,
      resolvedAt: resolution.finishedAt || resolution.updatedAt || null,
    } : entry;
  }).sort((left, right) => Date.parse(right.updatedAt || right.finishedAt || right.requestedAt || 0)
    - Date.parse(left.updatedAt || left.finishedAt || left.requestedAt || 0)).slice(0, limit);
}

function recoverStaleAdminOperations() {
  const directories = operationDirectories();
  const recovered = [];
  const cancelled = [];
  const exhausted = [];
  for (const name of safeReadDir(directories.running).filter((entry) => entry.endsWith(".json")).sort()) {
    const runningPath = path.join(directories.running, name);
    const request = readJsonFile(runningPath);
    const heartbeatAge = Date.now() - Date.parse(request?.heartbeatAt || request?.updatedAt || request?.startedAt || 0);
    if (request?.schemaVersion !== 1 || !Number.isFinite(heartbeatAge) || heartbeatAge <= ADMIN_OPERATION_STALE_MS) continue;
    const now = new Date().toISOString();
    if (request.cancelRequested) {
      atomicWriteJson(path.join(directories.history, `${Date.now()}-${request.requestId}.json`), {
        ...request, state: "cancelled", exitCode: 130, finishedAt: now, updatedAt: now,
        recoveryReason: `heartbeat stale for ${Math.round(heartbeatAge / 1_000)} seconds`,
      });
      fs.unlinkSync(runningPath);
      cancelled.push(request.requestId);
      continue;
    }
    if (Number(request.retryCount || 0) >= 2) {
      atomicWriteJson(path.join(directories.history, `${Date.now()}-${request.requestId}.json`), {
        ...request, state: "failed", exitCode: 1, finishedAt: now, updatedAt: now,
        error: "Admin operation exceeded its stale-heartbeat recovery limit",
        recoveryReason: `heartbeat stale for ${Math.round(heartbeatAge / 1_000)} seconds`,
      });
      fs.unlinkSync(runningPath);
      exhausted.push(request.requestId);
      continue;
    }
    const queuedPath = path.join(directories.queued, name);
    if (fs.existsSync(queuedPath)) throw new Error(`Cannot recover ${request.requestId}: queued request already exists`);
    fs.renameSync(runningPath, queuedPath);
    atomicWriteJson(queuedPath, {
      ...request,
      state: "queued",
      retryCount: Number(request.retryCount || 0) + 1,
      recoveredAt: now,
      updatedAt: now,
      recoveryReason: `heartbeat stale for ${Math.round(heartbeatAge / 1_000)} seconds`,
    });
    recovered.push(request.requestId);
  }
  return {recovered, cancelled, exhausted};
}

function readAdminOperations() {
  const directories = operationDirectories();
  const queued = [
    ...operationEntries(directories.queued),
    ...dispatchedOperationEntries(directories),
  ]
    .sort((left, right) => Date.parse(left.requestedAt || 0) - Date.parse(right.requestedAt || 0));
  const running = operationEntries(directories.running);
  const recent = collapseOperationHistory(atOnce(finishedOperations(directories.history, summarizeOperationLog)))
    .map((entry) => ({...entry, log: operationLogTail(entry.logPath).map(stripAnsi).filter(Boolean)}));
  const scheduled = queued.map((entry, index) => ({
    ...entry,
    queuePosition: index + 1,
    earliestDispatchAt: entry.notBefore
      || (running.length === 0 && index === 0 ? nextDispatchAt() : null),
    waitingForActiveOperation: running.length > 0,
    waitingForEarlierRequest: index > 0,
  }));
  return {
    executionMode: ADMIN_EXECUTION_MODE,
    counts: {
      queued: queued.filter((entry) => entry.state !== "dispatched").length,
      dispatched: queued.filter((entry) => entry.state === "dispatched").length,
      running: running.length,
    },
    dispatcher: {
      kind: ADMIN_EXECUTION_MODE === "queue" ? "scheduled-single-flight" : "direct",
      minuteSlotsUtc: ADMIN_DISPATCH_MINUTES,
      nextDispatchAt: nextDispatchAt(),
      running: running.length > 0,
    },
    queued: scheduled,
    running,
    recent,
  };
}

function queueAdminOperation({
  action,
  wiki,
  version,
  taskId = null,
  qualificationRunId = null,
  qualificationSource = null,
  qualificationReceiptSha256 = null,
  candidateRunId = null,
  lifecycleMutation = null,
  lifecycleRevision = null,
  requestedBy,
  acknowledgeBlockedRetry = false,
  compatibilityCohort = null,
  top50Campaign = false,
}) {
  const directories = operationDirectories();
  const active = [
    ...operationEntries(directories.running, Number.MAX_SAFE_INTEGER),
    ...operationEntries(directories.queued, Number.MAX_SAFE_INTEGER),
    ...dispatchedOperationEntries(directories, Number.MAX_SAFE_INTEGER),
  ];
  const sameScope = (entry) => wiki ? entry.wiki === wiki : entry.wiki == null;
  const conflict = active.find(sameScope);
  if (conflict) {
    throw new Error(
      `${wiki || "A global operation"} already has ${conflict.action || "work"} ${conflict.state}; `
      + `follow request ${conflict.requestId} instead of creating duplicate work`,
    );
  }
  const latestPlan = wiki
    ? readSnapshotPlans(wiki)
      .sort((left, right) => right.snapshot.localeCompare(left.snapshot))[0]
    : null;
  const requestedSnapshot = version || latestPlan?.snapshot || null;
  // Site-wide work has no snapshot to show that nothing changed, and it runs its own checks.
  const blockedFailure = wiki && atOnce(finishedOperations(directories.history, summarizeOperationLog, wiki)).find((entry) => {
    const failedSnapshot = entry.selectedSnapshot || entry.version || null;
    const sameSnapshot = requestedSnapshot && failedSnapshot
      ? requestedSnapshot === failedSnapshot
      : (entry.version || null) === (version || null);
    return entry.state === "failed"
      && entry.retryable === false
      && entry.action === action
      && sameScope(entry)
      && sameSnapshot;
  });
  if (blockedFailure && !acknowledgeBlockedRetry) {
    throw new Error(
      `${blockedFailure.errorSummary} ${blockedFailure.remediation} `
      + "The admin will not repeat unchanged work automatically.",
    );
  }
  const requestId = adminRunId(action, wiki);
  const requestedAt = new Date().toISOString();
  const request = {
    schemaVersion: 1,
    requestId,
    runId: requestId,
    action,
    wiki: wiki || null,
    version: version || null,
    taskId: taskId || null,
    qualificationRunId: qualificationRunId || null,
    qualificationSource: qualificationSource || null,
    qualificationReceiptSha256: qualificationReceiptSha256 || null,
    candidateRunId: candidateRunId || null,
    lifecycleMutation,
    lifecycleRevision,
    lifecyclePath: WIKI_LIFECYCLE_PATH,
    requestedBy: requestedBy || "local-operator",
    requestedAt,
    updatedAt: requestedAt,
    state: "queued",
    cancelRequested: false,
    blockedRetryAcknowledged: Boolean(blockedFailure && acknowledgeBlockedRetry),
    supersedesFailedRequestId: blockedFailure?.requestId || null,
    compatibilityCohort,
    top50Campaign,
    logPath: path.join(directories.logs, `${requestId}.log`),
  };
  atomicWriteJson(path.join(directories.queued, `${requestId}.json`), request);
  return request;
}

function compatibilityCohortFromPreflight() {
  const report = latestPublicationPreflight(OUTPUT_DIR)?.report || null;
  if (report?.schema_version !== 1 || !Array.isArray(report.blockers) || !Array.isArray(report.wikis)) {
    throw new Error("Run publication preflight before preparing a compatibility cohort");
  }
  if (!report.blockers.some((blocker) => /incompatible merge schemas or algorithm versions/i.test(blocker))) {
    throw new Error("The current publication preflight has no metric compatibility blocker");
  }
  const candidateWikis = report.wikis.filter((entry) => /^\d{4}-\d{2}$/.test(entry?.candidate_snapshot || ""));
  const targetSnapshot = candidateWikis.map((entry) => entry.candidate_snapshot).sort().at(-1);
  const incompatibleWikis = new Set(report.blockers.flatMap((blocker) => {
    const match = blocker.match(INCOMPATIBLE_WIKIS);
    return match ? [match[1], match[2]] : [];
  }));
  const cohort = candidateWikis
    .filter((entry) => entry.candidate_snapshot !== targetSnapshot || incompatibleWikis.has(entry.wiki))
    .filter((entry) => {
      const lifecycle = WIKI_LIFECYCLE.wikis[entry.wiki];
      return lifecycle?.publication === "published" && new Set(["manual", "scheduled"]).has(lifecycle?.refresh);
    })
    .map((entry) => ({wiki: entry.wiki, version: targetSnapshot}))
    .sort((left, right) => left.wiki.localeCompare(right.wiki));
  if (!targetSnapshot || cohort.length === 0) {
    throw new Error("The compatibility report does not identify a safe rebuild cohort");
  }
  return cohort;
}

function cancelAdminOperation({requestId, wiki}) {
  const directories = operationDirectories();
  const queuedLocations = [
    {directory: directories.queued, entries: operationEntries(directories.queued, Number.MAX_SAFE_INTEGER)},
    ...["small", "medium_large"].map((resourceClass) => {
      const directory = path.join(directories.dispatched, resourceClass);
      return {directory, entries: operationEntries(directory, Number.MAX_SAFE_INTEGER)};
    }),
  ];
  const queued = queuedLocations.flatMap(({directory, entries}) => entries.map((entry) => ({...entry, directory})));
  const running = operationEntries(directories.running, Number.MAX_SAFE_INTEGER);
  const matches = (entry) => requestId ? entry.requestId === requestId : wiki && entry.wiki === wiki;
  const queuedRequest = queued.find(matches);
  if (queuedRequest) {
    const source = path.join(queuedRequest.directory, `${queuedRequest.requestId}.json`);
    const cancelled = {
      ...queuedRequest,
      state: "cancelled",
      cancelRequested: true,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    atomicWriteJson(path.join(directories.history, `${Date.now()}-${queuedRequest.requestId}.json`), cancelled);
    fs.unlinkSync(source);
    return cancelled;
  }
  const runningRequest = running.find(matches);
  if (runningRequest) {
    const file = path.join(directories.running, `${runningRequest.requestId}.json`);
    const cancelling = {...runningRequest, cancelRequested: true, state: "cancelling", updatedAt: new Date().toISOString()};
    atomicWriteJson(file, cancelling);
    return cancelling;
  }
  return null;
}

function persistedLog(log) {
  const text = (log || []).join("");
  return text.length <= PERSISTED_LOG_LIMIT_BYTES
    ? text
    : `[earlier output omitted from the persisted admin ledger]\n${text.slice(-PERSISTED_LOG_LIMIT_BYTES)}`;
}

function serializableRunningJob() {
  if (!currentJob) return null;
  return {
    schemaVersion: 1,
    runId: currentJob.runId,
    command: currentJob.command,
    action: currentJob.action,
    wiki: currentJob.wiki,
    stage: currentJob.stage,
    state: currentJob.cancelRequested ? "cancelling" : "running",
    running: true,
    pid: currentJob.pid,
    startedAt: currentJob.startedAt,
    updatedAt: new Date().toISOString(),
    log: [persistedLog(jobLog)],
    diskHeadroom: currentJob.diskHeadroom ?? null,
    rawCleanup: currentJob.rawCleanup ?? null,
  };
}

function persistRunningJobNow() {
  if (jobPersistenceTimer) {
    clearTimeout(jobPersistenceTimer);
    jobPersistenceTimer = null;
  }
  const running = serializableRunningJob();
  if (running) atomicWriteJson(ADMIN_CURRENT_JOB_PATH, running);
}

function scheduleRunningJobPersistence() {
  if (!currentJob || jobPersistenceTimer) return;
  jobPersistenceTimer = setTimeout(() => {
    jobPersistenceTimer = null;
    try {
      persistRunningJobNow();
    } catch (error) {
      console.error(`[admin] failed to persist running job: ${error.message}`);
    }
  }, 500);
}

function clearPersistedRunningJob() {
  if (jobPersistenceTimer) {
    clearTimeout(jobPersistenceTimer);
    jobPersistenceTimer = null;
  }
  try {
    fs.unlinkSync(ADMIN_CURRENT_JOB_PATH);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function persistedHistoryJobs() {
  return [
    ...Array.from(lastWikiJobHistory.values()).flat(),
    ...lastGlobalJobHistory,
  ]
    .sort((left, right) => Date.parse(right.finishedAt || 0) - Date.parse(left.finishedAt || 0))
    .slice(0, ADMIN_JOB_HISTORY_LIMIT);
}

function persistJobHistory() {
  try {
    atomicWriteJson(ADMIN_JOB_HISTORY_PATH, {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      jobs: persistedHistoryJobs(),
    });
  } catch (error) {
    console.error(`[admin] failed to persist job history: ${error.message}`);
  }
}

function restorePersistedJobHistory() {
  const history = readJsonFile(ADMIN_JOB_HISTORY_PATH);
  const jobs = history?.schemaVersion === 1 && Array.isArray(history.jobs) ? history.jobs : [];
  for (const completedJob of [...jobs].reverse()) {
    if (!completedJob || completedJob.running || !completedJob.finishedAt) continue;
    lastJob = completedJob;
    if (completedJob.wiki) {
      lastWikiJobs.set(completedJob.wiki, completedJob);
      const wikiHistory = [completedJob, ...(lastWikiJobHistory.get(completedJob.wiki) || [])]
        .slice(0, JOB_HISTORY_LIMIT);
      lastWikiJobHistory.set(completedJob.wiki, wikiHistory);
    } else {
      lastGlobalJob = completedJob;
      lastGlobalJobHistory = [completedJob, ...lastGlobalJobHistory].slice(0, JOB_HISTORY_LIMIT);
    }
  }

  const abandoned = readJsonFile(ADMIN_CURRENT_JOB_PATH);
  if (abandoned?.schemaVersion === 1 && abandoned.running) {
    const finishedAt = new Date().toISOString();
    const interrupted = {
      ...abandoned,
      state: "interrupted",
      running: false,
      exitCode: null,
      interrupted: true,
      finishedAt,
      updatedAt: finishedAt,
      log: [...(abandoned.log || []), "\n[admin server restarted before this run reported completion]\n"],
    };
    lastJob = interrupted;
    if (interrupted.wiki) lastWikiJobs.set(interrupted.wiki, interrupted);
    else lastGlobalJob = interrupted;
    recordJobHistory(interrupted);
    clearPersistedRunningJob();
  }
}

// Best-effort read of the status marker `deploy/toolforge/run-refresh.sh`
// writes to the shared NFS output dir. The admin webservice and the
// `wiki-econ-refresh` scheduled Job run in separate Toolforge pods with no
// shared process memory and no Toolforge/Kubernetes API access from the
// admin pod, so this file is the only channel between them.
function readRefreshStatus() {
  let last = null;
  try {
    last = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, ".refresh-status.json"), "utf8"));
  } catch {
    last = null;
  }
  let history = [];
  try {
    history = fs
      .readFileSync(path.join(OUTPUT_DIR, ".refresh-history.jsonl"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    history = [];
  }
  let lastSuccessful = null;
  try {
    lastSuccessful = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, ".last-successful-refresh.json"), "utf8"));
  } catch {
    lastSuccessful = null;
  }
  let lastSuccessfulPublication = null;
  try {
    lastSuccessfulPublication = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, ".last-successful-publication.json"), "utf8"));
  } catch {
    lastSuccessfulPublication = null;
  }
  const schedulerCheck = readJsonFile(path.join(FLEET_QUEUE_DIR, "last-check.json"));
  return { schedulerCheck, schedule: REFRESH_SCHEDULE, last, history, lastSuccessful, lastSuccessfulPublication };
}

function readArtifactScrubStatus() {
  const file = path.join(OUTPUT_DIR, "_scrubs", "status.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {invalid: true};
  }
}

function readFingerprintDriftStatus() {
  const file = path.join(OUTPUT_DIR, "fingerprint-drift-alert.json");
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {invalid: true};
  }
}

function directoryJsonEntries(directory, { directories = false, limit = 100 } = {}) {
  const entries = [];
  for (const entry of safeReadDir(directory)) {
    const entryPath = directories
      ? path.join(directory, entry, "owner.json")
      : path.join(directory, entry);
    const value = readJsonFile(entryPath);
    if (!value) continue;
    let modifiedAt = null;
    try {
      modifiedAt = fs.statSync(entryPath).mtime.toISOString();
    } catch {
      modifiedAt = null;
    }
    entries.push({ file: entry, modifiedAt, value });
  }
  return entries
    .sort((left, right) => Date.parse(right.modifiedAt || 0) - Date.parse(left.modifiedAt || 0))
    .slice(0, limit);
}

function fleetTaskFrom(value) {
  return value?.claim?.task || value?.task || value || {};
}

function fleetWikiFrom(value, filename = "") {
  return fleetTaskFrom(value).wiki || value?.wiki || filename.match(WIKI_FILE)?.[1] || null;
}

function readyCandidateSupersedesTask(wiki, task) {
  if (!wiki || !/^\d{4}-\d{2}$/.test(task?.snapshot || "")) return false;
  const index = readJsonFile(path.join(OUTPUT_DIR, "_ready-index", `${wiki}.json`));
  const ready = index?.schema_version === 2 ? index.newest_valid_ready : null;
  return /^\d{4}-\d{2}$/.test(ready?.snapshot || "") && ready.snapshot >= task.snapshot;
}

function readFleetStatus(now = Date.now()) {
  const pendingEntries = directoryJsonEntries(path.join(FLEET_QUEUE_DIR, "pending"), { limit: 1000 });
  const leaseEntries = directoryJsonEntries(path.join(FLEET_QUEUE_DIR, "leases"), { directories: true });
  const quarantineEntries = directoryJsonEntries(path.join(FLEET_QUEUE_DIR, "quarantine"), { limit: 25 });
  const failureEntries = directoryJsonEntries(path.join(FLEET_QUEUE_DIR, "failures"), { limit: 25 });
  const deferredEntries = directoryJsonEntries(path.join(FLEET_QUEUE_DIR, "deferred"), { limit: 100 });
  const failureByTask = new Map();
  for (const entry of failureEntries) {
    const taskId = fleetTaskFrom(entry.value).task_id;
    if (taskId && !failureByTask.has(taskId)) failureByTask.set(taskId, entry.value);
  }
  const unresolvedQuarantineEntries = quarantineEntries.filter((entry) => {
    const wiki = fleetWikiFrom(entry.value, entry.file);
    return !readyCandidateSupersedesTask(wiki, fleetTaskFrom(entry.value));
  });
  const unresolvedTaskIds = new Set(unresolvedQuarantineEntries.map((entry) => fleetTaskFrom(entry.value).task_id));
  const unresolvedFailureEntries = failureEntries.filter((entry) => {
    const task = fleetTaskFrom(entry.value);
    const wiki = fleetWikiFrom(entry.value, entry.file);
    return unresolvedTaskIds.has(task.task_id) || !readyCandidateSupersedesTask(wiki, task);
  });
  const deferredByWiki = new Map();
  for (const entry of deferredEntries) {
    const wiki = fleetWikiFrom(entry.value, entry.file);
    if (wiki && !deferredByWiki.has(wiki)) deferredByWiki.set(wiki, entry);
  }
  // Completed tasks are append-only evidence. The dashboard needs their count,
  // not every receipt body, so avoid decoding the full archive on each poll.
  const completedCount = safeReadDir(path.join(FLEET_QUEUE_DIR, "completed")).length;

  const byWiki = new Map();
  for (const entry of pendingEntries) {
    const task = fleetTaskFrom(entry.value);
    const wiki = fleetWikiFrom(entry.value, entry.file);
    if (!wiki) continue;
    const deferred = deferredByWiki.get(wiki);
    const notBeforeUnix = task.not_before_unix ?? null;
    const waitingUpstream = deferred
      && deferred.value?.claim?.task?.task_id === task.task_id
      && Number(notBeforeUnix || 0) * 1000 > now;
    byWiki.set(wiki, {
      wiki,
      state: waitingUpstream ? "waiting_upstream" : "queued",
      snapshot: task.snapshot ?? null,
      resourceClass: task.resource_class ?? null,
      attempt: task.attempt ?? 0,
      notBeforeUnix,
      error: waitingUpstream ? deferred.value.reason : null,
      updatedAt: entry.modifiedAt,
      taskId: task.task_id ?? null,
    });
  }
  for (const entry of leaseEntries) {
    const claim = entry.value;
    const task = fleetTaskFrom(claim);
    const wiki = fleetWikiFrom(claim, entry.file);
    if (!wiki) continue;
    const heartbeatAt = Number(claim.heartbeat_at_unix || 0) * 1000;
    const timeoutMs = Number(claim.lease_timeout_secs || 0) * 1000;
    const heartbeatAgeMs = heartbeatAt > 0 ? Math.max(0, now - heartbeatAt) : null;
    byWiki.set(wiki, {
      wiki,
      state: heartbeatAgeMs != null && timeoutMs > 0 && heartbeatAgeMs > timeoutMs ? "stalled" : "running",
      snapshot: task.snapshot ?? null,
      resourceClass: task.resource_class ?? null,
      attempt: task.attempt ?? 0,
      workerId: claim.worker_id ?? null,
      heartbeatAt: heartbeatAt > 0 ? new Date(heartbeatAt).toISOString() : null,
      heartbeatAgeMs,
      leaseTimeoutSecs: claim.lease_timeout_secs ?? null,
      updatedAt: entry.modifiedAt,
      taskId: task.task_id ?? null,
    });
  }
  for (const entry of unresolvedQuarantineEntries) {
    const wiki = fleetWikiFrom(entry.value, entry.file);
    if (!wiki || byWiki.has(wiki)) continue;
    const task = fleetTaskFrom(entry.value);
    const failure = failureByTask.get(task.task_id) || null;
    byWiki.set(wiki, {
      wiki,
      state: "quarantined",
      snapshot: task.snapshot ?? null,
      resourceClass: task.resource_class ?? null,
      attempt: task.attempt ?? null,
      error: failure?.error ?? entry.value.error ?? entry.value.reason ?? "Fleet task requires operator review",
      quarantineReason: entry.value.reason ?? "retry_limit_exhausted",
      failureRunId: failure?.claim?.run_id ?? failure?.run_id ?? null,
      updatedAt: entry.modifiedAt,
      taskId: task.task_id ?? null,
    });
  }

  const work = Array.from(byWiki.values()).sort((left, right) => {
    const priority = { stalled: 0, quarantined: 1, running: 2, waiting_upstream: 3, queued: 4 };
    return (priority[left.state] ?? 9) - (priority[right.state] ?? 9)
      || String(left.wiki).localeCompare(String(right.wiki));
  });
  return {
    queueDir: FLEET_QUEUE_DIR,
    counts: {
      queued: work.filter((entry) => entry.state === "queued").length,
      waitingUpstream: work.filter((entry) => entry.state === "waiting_upstream").length,
      running: work.filter((entry) => entry.state === "running").length,
      stalled: work.filter((entry) => entry.state === "stalled").length,
      quarantined: unresolvedQuarantineEntries.length,
      resolvedQuarantines: quarantineEntries.length - unresolvedQuarantineEntries.length,
      recentFailures: unresolvedFailureEntries.length,
      historicalFailures: failureEntries.length - unresolvedFailureEntries.length,
      completed: completedCount,
    },
    work,
    quarantine: unresolvedQuarantineEntries.map((entry) => ({
      wiki: fleetWikiFrom(entry.value, entry.file),
      updatedAt: entry.modifiedAt,
      error: failureByTask.get(fleetTaskFrom(entry.value).task_id)?.error
        ?? entry.value.error ?? entry.value.reason ?? null,
      quarantineReason: entry.value.reason ?? null,
      taskId: fleetTaskFrom(entry.value).task_id ?? null,
      task: fleetTaskFrom(entry.value),
    })),
    recentFailures: unresolvedFailureEntries.map((entry) => ({
      wiki: fleetWikiFrom(entry.value, entry.file),
      updatedAt: entry.modifiedAt,
      error: entry.value.error ?? entry.value.reason ?? null,
      task: fleetTaskFrom(entry.value),
    })),
  };
}

/** Source plans, newest first; with `onlyWiki` only those of one edition. */
function readSnapshotPlans(onlyWiki = null) {
  const root = path.join(DATA_DIR, "snapshots");
  const plans = [];
  for (const wiki of onlyWiki ? [onlyWiki] : safeReadDir(root)) {
    for (const snapshot of safeReadDir(path.join(root, wiki))) {
      const planPath = path.join(root, wiki, snapshot, "source-plan.json");
      const plan = readJsonFile(planPath);
      if (!plan || plan.wiki !== wiki || plan.snapshot !== snapshot) continue;
      let updatedAt = null;
      try {
        updatedAt = fs.statSync(planPath).mtime.toISOString();
      } catch {
        updatedAt = null;
      }
      plans.push({
        wiki,
        snapshot,
        layout: plan.layout ?? null,
        sourceCount: Array.isArray(plan.sources) ? plan.sources.length : null,
        updatedAt,
      });
    }
  }
  return plans.sort((left, right) => Date.parse(right.updatedAt || 0) - Date.parse(left.updatedAt || 0));
}

function loadSupportedWikis() {
  if (supportedWikisCache) return supportedWikisCache;
  // Scrape the WIKIPEDIA_DATABASES constant from src/fetch.rs so the picker's
  // universe stays in lockstep with the Rust source. The CLI's actual
  // partitioning dispatch (yearly / all-time / monthly) lives elsewhere in
  // the same file; the picker shows the full set and lets the CLI surface
  // partitioning errors at fetch time for the rare cases where the dump
  // shape doesn't match the picker's offer.
  const fetchSourcePath = path.join(ROOT, "src", "fetch.rs");
  const source = fs.readFileSync(fetchSourcePath, "utf8");
  const match = source.match(/const WIKIPEDIA_DATABASES:\s*&\[&str\]\s*=\s*&\[(?<body>[\s\S]*?)\];/);
  if (!match?.groups?.body) return [];
  const wikipedias = Array.from(match.groups.body.matchAll(/"([^"]+)"/g), (entry) => entry[1]);
  supportedWikisCache = [...wikipedias, ...otherProjectWikis()].sort();
  return supportedWikisCache;
}

function adminRunId(action, wiki, now = new Date()) {
  const timestamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const subject = wiki || "global";
  return `admin-${timestamp}-${subject}-${action.replace(/[^a-z0-9_-]/gi, "-")}-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeVersion(value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
}

function isValidVersion(version) {
  return /^\d{4}-\d{2}$/.test(version);
}

function safeReadDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function countExisting(paths) {
  return paths.filter((entry) => fs.existsSync(entry)).length;
}

function setSyntheticJobLog(meta, lines, exitCode = 0) {
  const command = typeof meta === "string" ? meta : meta.command;
  const startedAt = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
  jobLog = [`$ ${command}\nStarted: ${startedAt}\n`, ...lines.map((line) => line.endsWith("\n") ? line : `${line}\n`), `\n[exited with code ${exitCode}]`];
  jobExitCode = exitCode;
  const completedJob = {
    command,
    action: typeof meta === "string" ? null : (meta.action ?? null),
    wiki: typeof meta === "string" ? null : (meta.wiki ?? null),
    stage: typeof meta === "string" ? null : (meta.stage ?? meta.action?.replace("-", "_") ?? null),
    exitCode,
    running: false,
    log: [...jobLog],
    finishedAt: new Date().toISOString(),
    diskHeadroom: null,
    rawCleanup: null,
  };
  lastJob = completedJob;
  if (completedJob.wiki) {
    lastWikiJobs.set(completedJob.wiki, completedJob);
  } else {
    lastGlobalJob = completedJob;
  }
  recordJobHistory(completedJob);
  currentJob = null;
}

function refreshManifest(force = false) {
  const now = Date.now();
  if (!force && manifestCache && now - manifestCacheAt < MANIFEST_CACHE_TTL_MS) {
    return manifestCache;
  }

  manifestCache = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, "manifest.json"), "utf8"));
  manifestCacheAt = now;
  return manifestCache;
}

function refreshManifestSafely(force = false) {
  try {
    return refreshManifest(force);
  } catch {
    return null;
  }
}

function markerManifestIsValid(markerPath) {
  try {
    const manifest = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    const sourceId = path.basename(markerPath, ".done");
    if (manifest.schema_version !== 1 || manifest.source_id !== sourceId) return false;
    if (!Number.isSafeInteger(manifest.rows) || manifest.rows < 0) return false;
    if (!manifest.source || !Number.isSafeInteger(manifest.source.size_bytes) || manifest.source.size_bytes <= 0) return false;
    if (!/^[0-9a-f]{64}$/i.test(manifest.source.sha256 ?? "")) return false;
    if (manifest.rows === 0 && !manifest.allow_empty) return false;
    const outputs = [...(manifest.analytical_outputs ?? []), ...(manifest.warehouse_outputs ?? [])];
    if (manifest.rows > 0 && outputs.length < 2) return false;
    return outputs.every((output) => {
      if (!Number.isSafeInteger(output.rows) || output.rows < 0 || path.isAbsolute(output.path)) return false;
      const resolved = path.resolve(DATA_DIR, output.path);
      return resolved.startsWith(`${path.resolve(DATA_DIR)}${path.sep}`) && fs.existsSync(resolved);
    });
  } catch {
    return false;
  }
}

function walkFiles(root, predicate, acc = []) {
  if (!fs.existsSync(root)) return acc;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkFiles(entryPath, predicate, acc);
    } else if (predicate(entryPath)) {
      acc.push(entryPath);
    }
  }
  return acc;
}

function cleanupWikiArtifacts(wiki) {
  const removed = [];
  const analyticalDir = path.join(DATA_DIR, "parquet", wiki);
  const warehouseDir = path.join(DATA_DIR, "warehouse", wiki);
  const staleBefore = Date.now() - 6 * 60 * 60 * 1000;
  const isOwnedStaleTemporary = (entry) =>
    /^\..+\.done\.\d+\.tmp$/.test(path.basename(entry)) && fs.statSync(entry).mtimeMs <= staleBefore;
  const tmpFiles = [
    ...walkFiles(analyticalDir, isOwnedStaleTemporary),
    ...walkFiles(warehouseDir, isOwnedStaleTemporary),
  ];
  for (const tmpPath of tmpFiles) {
    fs.rmSync(tmpPath, { force: true });
    removed.push(path.relative(ROOT, tmpPath));
  }

  const markerDir = path.join(analyticalDir, "_markers");
  for (const markerName of safeReadDir(markerDir)) {
    if (!markerName.endsWith(".done")) continue;
    const markerPath = path.join(markerDir, markerName);
    if (!markerManifestIsValid(markerPath)) {
      fs.rmSync(markerPath, { force: true });
      removed.push(path.relative(ROOT, markerPath));
    }
  }

  return {
    removed,
    tmpFiles: tmpFiles.length,
    invalidMarkers: removed.filter((entry) => entry.includes("_markers/")).length,
  };
}

// Returns the first line of `chunk` matching `pattern`, trimmed; falls back
// to the whole trimmed chunk if no single line matches (chunks aren't
// guaranteed to be line-aligned).
function firstMatchingLine(chunk, pattern) {
  for (const line of chunk.split(/\r?\n/)) {
    if (pattern.test(line)) return line.trim();
  }
  return chunk.trim();
}

function trackStageFromChunk(chunk) {
  if (!currentJob) return;

  // These two are incidental facts logged mid-stage by src/fetch.rs, not
  // stages themselves, so they're checked independently of the stage
  // if/else-if chain below rather than folded into it.
  if (/disk headroom check passed/i.test(chunk)) {
    currentJob.diskHeadroom = { ok: true, message: firstMatchingLine(chunk, /disk headroom check passed/i) };
  } else if (/insufficient disk space to fetch/i.test(chunk)) {
    currentJob.diskHeadroom = { ok: false, message: firstMatchingLine(chunk, /insufficient disk space to fetch/i) };
  }
  if (/cleaned up raw dump files/i.test(chunk)) {
    currentJob.rawCleanup = { done: true, message: firstMatchingLine(chunk, /cleaned up raw dump files/i) };
  }

  const explicitMatches = [...chunk.matchAll(/\bstage=([a-z_]+)/g)];
  if (explicitMatches.length > 0) {
    currentJob.stage = explicitMatches.at(-1)[1];
  }
  const fetchMatch = chunk.match(/Fetching (\d+) files/i);
  if (fetchMatch) {
    currentJob.stage = "fetch";
    currentJob.expectedTotal = Number.parseInt(fetchMatch[1], 10) || currentJob.expectedTotal;
  } else if (/Compute patrol metrics|Loading patrol data|Autopatrol groups:/i.test(chunk)) {
    currentJob.stage = "patrol_compute";
  } else if (/patrol log dump|Querying siteinfo API|Patrol:\s+\d+|Parsing logging XML/i.test(chunk)) {
    currentJob.stage = "patrol_fetch";
  } else if (/Ingesting|converting:|skipping source/i.test(chunk)) {
    currentJob.stage = "ingest";
  } else if (/Merged \d+ wiki patrol outputs|Wrote baked patrol defaults|merge outputs|merging wiki/i.test(chunk)) {
    currentJob.stage = "merge";
  } else if (/Computing .*metric|Computing revision indexes|Computing patrol latency|Counting revisions/i.test(chunk)) {
    currentJob.stage = currentJob.stage === "patrol_compute" ? "patrol_compute" : "compute";
  }
}

function appendJobLog(chunk) {
  jobLog.push(chunk);
  trackStageFromChunk(chunk);
  scheduleRunningJobPersistence();
}

function getProgress() {
  if (!currentJob) return null;

  const wiki = currentJob.wiki ?? null;
  const action = currentJob.action ?? null;
  if (!wiki && action !== "merge" && action !== "cancel") return null;

  const manifest = refreshManifestSafely() || { wikis: {}, merged: [] };
  const wikiStatus = wiki ? manifest.wikis?.[wiki] ?? null : null;
  const reportedStage = currentJob.stage || (action === "run" ? "fetch" : action);
  const stage = reportedStage === "source_window"
    ? "ingest"
    : reportedStage === "candidate_validate"
      ? "merge"
      : reportedStage;
  let done = 0;
  let total = 1;
  let detail = "starting...";

  switch (stage) {
    case "fetch": {
      done = wikiStatus?.raw?.files ?? 0;
      total = currentJob.expectedTotal || done || 1;
      detail = `${done}/${total} dump files downloaded`;
      break;
    }
    case "patrol_fetch": {
      total = 4;
      done = wikiStatus?.patrol
        ? Number(wikiStatus.patrol.xml) + Number(wikiStatus.patrol.events) + Number(wikiStatus.patrol.rights) + Number(wikiStatus.patrol.groups)
        : 0;
      detail = `${done}/${total} patrol logging artifacts ready`;
      break;
    }
    case "ingest": {
      done = wikiStatus?.parquet?.done ?? 0;
      total = wikiStatus?.parquet?.total ?? 1;
      const inProgress = wikiStatus?.parquet?.in_progress ?? 0;
      detail = `${done}/${total} source files ingested${inProgress > 0 ? ` · ${inProgress} temp files` : ""}`;
      break;
    }
    case "compute": {
      done = (wikiStatus?.metrics ?? []).filter((metric) => metric.name !== "patrol").length;
      total = 8;
      detail = `${done}/${total} core metric files computed`;
      break;
    }
    case "patrol_compute": {
      total = 1;
      done = Number(Boolean(wikiStatus?.patrol?.metric_ready));
      detail = done ? "patrol metrics written" : "computing patrol metrics";
      break;
    }
    case "merge": {
      done = manifest.merged?.length ?? 0;
      total = REQUIRED_MERGED_METRICS;
      detail = `${done}/${total} merged site data files ready`;
      break;
    }
    case "cleanup": {
      done = 1;
      total = 1;
      detail = wiki ? `cleanup completed for ${wiki}` : "cleanup completed";
      break;
    }
    case "cancel": {
      done = 1;
      total = 1;
      detail = "job cancellation requested";
      break;
    }
    default: {
      done = 0;
      total = 1;
    }
  }

  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return {
    wiki,
    stage,
    done,
    total,
    pct,
    detail,
    diskHeadroom: currentJob.diskHeadroom ?? null,
    rawCleanup: currentJob.rawCleanup ?? null,
  };
}

function matchApiPath(pathname) {
  if (pathname.startsWith(`${LEGACY_API_PREFIX}/`)) return pathname.slice(LEGACY_API_PREFIX.length + 1);
  if (pathname.startsWith(`${PROXY_API_PREFIX}/`)) return pathname.slice(PROXY_API_PREFIX.length + 1);
  return null;
}

function wikiLifecycleStatus(now = Date.now()) {
  return Object.fromEntries(Object.entries(WIKI_LIFECYCLE.wikis).map(([wiki, entry]) => {
    const metricPath = path.join(OUTPUT_DIR, wiki, "gdp.parquet");
    let lastPublishedAt = null;
    try {
      lastPublishedAt = fs.statSync(metricPath).mtime.toISOString();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    let freshness = entry.refresh === "paused" ? "paused" : "manual";
    if (entry.refresh === "scheduled") {
      if (!lastPublishedAt) freshness = "missing";
      else {
        const ageDays = (now - Date.parse(lastPublishedAt)) / (24 * 60 * 60 * 1000);
        freshness = ageDays > entry.freshness_sla_days ? "overdue" : "current";
      }
    }
    return [wiki, {
      ...entry,
      imported_cutoff: entry.imported_cutoff ?? null,
      last_published_at: lastPublishedAt,
      freshness,
    }];
  }));
}

async function buildStatusPayload(req, session) {
  // The first reading takes a while; answer other requests in the meantime.
  await inTurns(finishedOperations(operationDirectories().history, summarizeOperationLog));
  const lifecycleAudit = await inTurns(auditSteps(ADMIN_LIFECYCLE_AUDIT_DIR, ADMIN_JOB_HISTORY_LIMIT));
  reloadWikiLifecycle();
  const lifecycleRevision = registryRevision(WIKI_LIFECYCLE);
  const progress = getProgress();
  const scheduledRefresh = readRefreshStatus();
  const adminOperations = readAdminOperations();
  const fleet = readFleetStatus();
  const freshness = evaluateFreshness({
    ...scheduledRefresh,
    lifecycle: WIKI_LIFECYCLE,
    scrubStatus: readArtifactScrubStatus(),
    fingerprintDriftStatus: readFingerprintDriftStatus(),
  });
  const effectiveJob = currentJob
    ? {
        runId: currentJob.runId,
        command: currentJob.command,
        action: currentJob.action,
        wiki: currentJob.wiki,
        stage: currentJob.stage,
        running: true,
        state: currentJob.cancelRequested ? "cancelling" : "running",
        startedAt: currentJob.startedAt,
        updatedAt: new Date().toISOString(),
        exitCode: null,
        log: jobLog,
        progress,
      }
    : lastJob;
  // The page needs neither the file lists nor their provenance: 2.7 MB for 364 languages.
  const {browser_data: _files, downloadable_artifacts: _downloads, provenance: _provenance, ...pageManifest} = refreshManifestSafely()
    || { error: "Manifest unavailable" };
  const qualifications = qualificationCandidates(OUTPUT_DIR, 10, QUALIFICATION_ROOT);
  const top50Onboarding = top50OnboardingStatus({
    editions: TOP50_RANKING.editions,
    lifecycle: WIKI_LIFECYCLE,
    qualifications,
    operations: adminOperations,
    capacityPolicy: CAPACITY_POLICY,
    executionMode: ADMIN_EXECUTION_MODE,
  });
  const operationalTruth = await inTurns(buildOperationalTruth({
    root: ROOT,
    dataDir: DATA_DIR,
    outputDir: OUTPUT_DIR,
    lifecycle: WIKI_LIFECYCLE,
    freshness,
    fleet,
    adminOperations,
    qualifications,
    scheduledRefresh,
    sourceIdentity: {
      sourceCommit: process.env.WIKI_ECON_SOURCE_COMMIT || null,
      siteSourceCommit: process.env.WIKI_ECON_SITE_SOURCE_COMMIT || null,
    },
  }));

  return {
    running: currentJob !== null,
    command: effectiveJob?.command ?? null,
    action: effectiveJob?.action ?? null,
    wiki: effectiveJob?.wiki ?? null,
    log: effectiveJob?.log ?? [],
    exitCode: effectiveJob?.exitCode ?? jobExitCode,
    progress,
    manifest: pageManifest,
    job: effectiveJob,
    wikiJobs: Object.fromEntries(lastWikiJobs.entries()),
    globalJob: lastGlobalJob,
    wikiJobHistory: Object.fromEntries(lastWikiJobHistory.entries()),
    globalJobHistory: lastGlobalJobHistory,
    supportedWikis: loadSupportedWikis(),
    adminEnabled: ADMIN_ENABLED,
    adminPort: PORT,
    environment: RUNTIME_ENV,
    executionMode: ADMIN_EXECUTION_MODE,
    enabledWikis: REFRESH_WIKIS,
    refreshWikis: REFRESH_WIKIS,
    publishedWikis: PUBLISHED_WIKIS,
    wikiLifecycle: WIKI_LIFECYCLE,
    lifecycleRevision,
    lifecycleAudit,
    qualifications,
    top50Onboarding,
    wikiStates: wikiLifecycleStatus(),
    runner: runnerInfo(),
    scheduledRefresh: withoutPublications(scheduledRefresh),
    freshness,
    operationalTruth,
    fleet,
    snapshotPlans: readSnapshotPlans(),
    adminOperations,
    adminRuns: {
      active: currentJob ? serializableRunningJob() : (adminOperations.running[0] || null),
      recent: [...adminOperations.recent, ...persistedHistoryJobs()]
        .sort((left, right) => Date.parse(right.finishedAt || right.updatedAt || 0)
          - Date.parse(left.finishedAt || left.updatedAt || 0))
        .slice(0, ADMIN_JOB_HISTORY_LIMIT),
    },
    auth: authStatus(session, req),
  };
}

restorePersistedJobHistory();

function publicFreshnessPayload() {
  reloadWikiLifecycle();
  return evaluateFreshness({
    ...readRefreshStatus(),
    lifecycle: WIKI_LIFECYCLE,
    scrubStatus: readArtifactScrubStatus(),
  });
}

// Public machine consumers share the same published manifest as the admin
// surface, but have no access to mutation routes or operator state.
const MACHINE_API = createMachineApi({
  outputDir: OUTPUT_DIR,
  artifactDirs: [ADMIN_DIST_DIR, SITE_DIST_DIR],
  metricCatalogPath: path.join(ROOT, "config", "generated", "metric-catalog.json"),
  publicOrigin: ADMIN_PUBLIC_ORIGIN,
  freshnessLoader: publicFreshnessPayload,
});

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (await MACHINE_API.handleRequest(req, res, url)) return;

  applyCors(req, res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const session = AUTH_ENABLED ? readSession(req) : null;

  if (req.method === "GET" && url.pathname === FRESHNESS_STATUS_PATH) {
    reloadWikiLifecycle();
    writeJson(res, 200, evaluateFreshness({
      ...readRefreshStatus(),
      lifecycle: WIKI_LIFECYCLE,
      scrubStatus: readArtifactScrubStatus(),
    }));
    return;
  }

  if (req.method === "GET" && (url.pathname === ADMIN_PAGE_PATH || url.pathname === `${ADMIN_PAGE_PATH}.html`)) {
    if (AUTH_ENABLED && !session) {
      redirect(res, loginUrlFor(ADMIN_PAGE_PATH));
      return;
    }
    serveAdminPage(res);
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD")
      && (url.pathname === ADMIN_ASSET_PREFIX || url.pathname.startsWith(`${ADMIN_ASSET_PREFIX}/`))) {
    if (AUTH_ENABLED && !session) {
      res.writeHead(404, {"Cache-Control": "no-store"});
      res.end("Not found");
      return;
    }
    const assetPath = url.pathname.slice(ADMIN_ASSET_PREFIX.length) || "/";
    if (serveStaticAssetFrom(req, res, assetPath, ADMIN_DIST_DIR, {isPrivate: true})) return;
    res.writeHead(404, {"Cache-Control": "no-store"});
    res.end("Not found");
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && session
      && ADMIN_ROOT_ASSET_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))
      && serveStaticAssetFrom(req, res, url.pathname, ADMIN_DIST_DIR, {isPrivate: true})) {
    return;
  }

  if (AUTH_ENABLED && req.method === "GET" && url.pathname === ADMIN_LOGIN_PATH) {
    if (session) {
      redirect(res, sanitizeNextPath(url.searchParams.get("next"), ADMIN_PAGE_PATH));
      return;
    }
    const errorMessage = url.searchParams.get("error");
    const message = errorMessage
      ? `Sign-in failed: <code>${escapeHtml(errorMessage)}</code>`
      : "This admin surface is protected. Sign in with your Wikimedia account; your username must be in the authorized allowlist.";
    writeHtml(res, 200, renderLoginPage(req, message, url.searchParams.get("next")));
    return;
  }

  if (AUTH_ENABLED && req.method === "GET" && url.pathname === ADMIN_OAUTH_START_PATH) {
    await startMediawikiLogin(req, res, url.searchParams.get("next"));
    return;
  }

  if (AUTH_ENABLED && req.method === "GET" && url.pathname === ADMIN_OAUTH_CALLBACK_PATH) {
    await finishMediawikiLogin(req, res, url);
    return;
  }

  if (AUTH_ENABLED && (req.method === "GET" || req.method === "POST") && url.pathname === ADMIN_LOGOUT_PATH) {
    if (req.method === "POST" && !requireTrustedOrigin(req, res)) return;
    clearAuthCookies(res);
    writeHtml(res, 200, renderAuthPage({
      title: "Signed out",
      heading: "Signed out",
      message: "Your admin session has been cleared.",
      actionUrl: loginUrlFor(ADMIN_PAGE_PATH),
      actionLabel: "Sign in again",
      secondaryActionUrl: "/",
      secondaryActionLabel: "Back to dashboard",
    }));
    return;
  }

  const apiPath = matchApiPath(url.pathname);
  if (req.method === "GET" && apiPath === "status") {
    if (AUTH_ENABLED && !session) {
      unauthorizedApiResponse(res, req);
      return;
    }
    await sendStatus(req, res, await buildStatusPayload(req, session));
    return;
  }

  if (req.method === "POST" && apiPath) {
    if (AUTH_ENABLED && !session) {
      unauthorizedApiResponse(res, req);
      return;
    }
    if (AUTH_ENABLED && !requireTrustedOrigin(req, res)) {
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let params = {};
      try {
        params = body ? JSON.parse(body) : {};
      } catch {
        writeJson(res, 400, { error: "Invalid JSON request body" });
        return;
      }
      const action = apiPath;

      const wiki = (params.wiki || "").replace(/[^a-z0-9_]/gi, "");
      const version = normalizeVersion(params.version);
      if (version && !isValidVersion(version)) {
        writeJson(res, 400, { error: "Invalid version. Use YYYY-MM." });
        return;
      }
      const operator = session?.username || process.env.WIKI_ECON_ADMIN_LOCAL_OPERATOR || "local-operator";

      if (action === "onboard-top50") {
        if (ADMIN_EXECUTION_MODE !== "queue") {
          writeJson(res, 409, {error: "Top-50 onboarding requires the durable single-flight admin queue"});
          return;
        }
        reloadWikiLifecycle();
        const expectedRevision = String(params.lifecycleRevision || "");
        if (!expectedRevision || expectedRevision !== registryRevision(WIKI_LIFECYCLE)) {
          writeJson(res, 409, {error: "Lifecycle registry changed since this page was loaded; refresh before starting top-50 onboarding"});
          return;
        }
        const operations = readAdminOperations();
        if (currentJob || operations.running.length > 0 || operations.queued.length > 0) {
          writeJson(res, 409, {error: "Top-50 onboarding processes one edition at a time; wait for current admin work to finish"});
          return;
        }

        const supported = new Set(loadSupportedWikis());
        const top50 = TOP50_RANKING.editions.map((edition) => ({edition, wiki: wikiForEdition(edition?.code)}));
        const unsupported = top50.filter(({wiki}) => !wiki || !supported.has(wiki));
        if (unsupported.length > 0) {
          writeJson(res, 409, {
            error: `Top-50 editions are missing from the importer: ${unsupported.map(({edition}) => edition?.code || "unknown").join(", ")}`,
          });
          return;
        }

        const registered = [];
        try {
          for (const {wiki: candidateWiki} of top50) {
            if (WIKI_LIFECYCLE.wikis[candidateWiki]) continue;
            registerWikiLifecycle({
              wiki: candidateWiki,
              mode: "qualification",
              resourceClass: "medium_large",
              operator,
              expectedRevision: registryRevision(WIKI_LIFECYCLE),
              requestId: adminRunId("onboard-top50", candidateWiki),
            });
            registered.push(candidateWiki);
          }

          const currentQualifications = qualificationCandidates(OUTPUT_DIR, 10, QUALIFICATION_ROOT);
          const campaign = top50OnboardingStatus({
            editions: TOP50_RANKING.editions,
            lifecycle: WIKI_LIFECYCLE,
            qualifications: currentQualifications,
            operations: readAdminOperations(),
            capacityPolicy: CAPACITY_POLICY,
            executionMode: ADMIN_EXECUTION_MODE,
          });
          if (!campaign.next || campaign.next.kind !== "qualify") {
            const blocked = campaign.entries.filter((entry) =>
              ["failed", "invalid-qualification", "unsupported", "inactive"].includes(entry.state));
            if (blocked.length > 0) {
              writeJson(res, 409, {
                error: `Top-50 onboarding is blocked at ${blocked[0].wiki}; review its failed operation before continuing`,
                registered,
                blocked,
              });
              return;
            }
            writeJson(res, 200, {
              registered,
              queued: false,
              complete: true,
              message: "No unqualified top-50 candidate remains. Review qualification and capacity evidence before promotion.",
              top50Onboarding: campaign,
            });
            return;
          }

          const nextWiki = campaign.next.wiki;
          const operation = queueAdminOperation({
            action: "qualify",
            wiki: nextWiki,
            requestedBy: operator,
            lifecycleRevision: registryRevision(WIKI_LIFECYCLE),
            top50Campaign: true,
          });
          writeJson(res, 202, {
            registered,
            queued: true,
            next: {wiki: nextWiki, rank: campaign.next.rank},
            requestId: operation.requestId,
            operation,
          });
        } catch (error) {
          writeJson(res, 409, {error: error.message, registered});
        }
        return;
      }

      if (action === "update-lifecycle") {
        const operations = readAdminOperations();
        if (currentJob || operations.running.length > 0 || operations.queued.length > 0) {
          writeJson(res, 409, {error: "Lifecycle changes are blocked while operator work is active or queued"});
          return;
        }
        if (!wiki || !WIKI_LIFECYCLE.wikis[wiki]) {
          writeJson(res, 400, {error: "update-lifecycle requires a registered wiki"});
          return;
        }
        const lifecycleAction = String(params.operation || "");
        if (!new Set(["pause", "resume", "configure"]).has(lifecycleAction)) {
          writeJson(res, 400, {error: "Lifecycle operation must be pause, resume, or configure"});
          return;
        }
        try {
          const result = applyLifecycleMutation({
            lifecyclePath: WIKI_LIFECYCLE_PATH,
            auditDir: ADMIN_LIFECYCLE_AUDIT_DIR,
            mutation: {
              action: lifecycleAction,
              wiki,
              ...(params.refresh ? {refresh: String(params.refresh)} : {}),
              ...(params.resourceClass ? {resourceClass: String(params.resourceClass)} : {}),
              ...(params.freshnessSlaDays != null ? {freshnessSlaDays: params.freshnessSlaDays} : {}),
              ...(Object.hasOwn(params, "minimumRowsByDataset")
                ? {minimumRowsByDataset: params.minimumRowsByDataset}
                : {}),
            },
            operator,
            requestId: adminRunId(`lifecycle-${lifecycleAction}`, wiki),
            expectedRevision: String(params.lifecycleRevision || "") || null,
          });
          reloadWikiLifecycle();
          writeJson(res, 200, {
            updated: true,
            wiki,
            lifecycle: result.current,
            lifecycleRevision: result.afterRevision,
            auditEvent: result.audit,
          });
        } catch (error) {
          writeJson(res, 409, {error: error.message});
        }
        return;
      }

      if (action === "register-wiki") {
        const operations = readAdminOperations();
        if (currentJob || operations.running.length > 0) {
          writeJson(res, 409, {error: "Lifecycle changes are blocked while an operator job is running"});
          return;
        }
        if (!wiki) {
          writeJson(res, 400, {error: "register-wiki requires a wiki parameter"});
          return;
        }
        try {
          const registration = registerWikiLifecycle({
            wiki,
            mode: String(params.mode || "qualification"),
            resourceClass: String(params.resourceClass || "medium_large"),
            operator,
            expectedRevision: String(params.lifecycleRevision || "") || null,
          });
          writeJson(res, 201, {registered: true, ...registration});
        } catch (error) {
          writeJson(res, 400, {error: error.message});
        }
        return;
      }

      if (action === "onboard-wiki") {
        const operations = readAdminOperations();
        // Private tests only read the registry. Requests that rewrite it must finish first.
        if (currentJob || operations.running.some((entry) => entry.lifecycleMutation || entry.action !== "qualify")) {
          writeJson(res, 409, {error: "Project onboarding is blocked while an operator job is running"});
          return;
        }
        if (!wiki) {
          writeJson(res, 400, {error: "onboard-wiki requires a wiki parameter"});
          return;
        }
        try {
          const mode = String(params.mode || "qualification");
          const registration = registerWikiLifecycle({
            wiki,
            mode,
            resourceClass: String(params.resourceClass || "medium_large"),
            operator,
            expectedRevision: String(params.lifecycleRevision || "") || null,
          });
          const nextAction = mode === "qualification" ? "qualify" : "run";
          if (ADMIN_EXECUTION_MODE === "queue") {
            const request = queueAdminOperation({
              action: nextAction,
              wiki,
              version,
              requestedBy: operator,
              acknowledgeBlockedRetry: params.acknowledgeBlockedRetry === true,
            });
            writeJson(res, 202, {
              registered: true,
              queued: true,
              nextAction,
              requestId: request.requestId,
              operation: request,
              ...registration,
            });
          } else {
            // Local development deliberately keeps the historical direct
            // runner; the browser performs the returned follow-up only after
            // this durable registry update has completed.
            writeJson(res, 201, {registered: true, queued: false, nextAction, ...registration});
          }
        } catch (error) {
          writeJson(res, 400, {error: error.message});
        }
        return;
      }

      if (action === "cancel" && ADMIN_EXECUTION_MODE === "queue") {
        const cancelled = cancelAdminOperation({requestId: params.requestId || null, wiki: wiki || null});
        if (!cancelled) {
          writeJson(res, 409, {error: "No job is currently running"});
          return;
        }
        writeJson(res, 200, {started: false, cancelled: cancelled.state === "cancelled", operation: cancelled});
        return;
      }

      if (action === "recover-admin" && ADMIN_EXECUTION_MODE === "queue") {
        try {
          writeJson(res, 200, {started: false, recovered: true, ...recoverStaleAdminOperations()});
        } catch (error) {
          writeJson(res, 409, {error: error.message});
        }
        return;
      }

      if (currentJob) {
        if (action === "cancel") {
          currentJob.cancelRequested = true;
          currentJob.proc.kill("SIGTERM");
          appendJobLog(`\n[cancel requested for pid ${currentJob.pid}]`);
          persistRunningJobNow();
          writeJson(res, 200, { started: false, cancelled: true, pid: currentJob.pid });
          return;
        }
        writeJson(res, 409, { error: "A job is already running", command: currentJob.command });
        return;
      }

      const runId = adminRunId(action, wiki);

      reloadWikiLifecycle();
      const wikiActions = new Set([
        "fetch", "ingest", "compute", "run", "qualify",
        "patrol-fetch", "patrol-compute", "patrol-rebuild", "quarantine-retry",
        "promote-qualification", "retire-candidate", "rebuild-candidate",
      ]);
      if (wikiActions.has(action) && wiki && !WIKI_LIFECYCLE.wikis[wiki]) {
        writeJson(res, 409, {
          error: `${wiki} is not registered in the wiki lifecycle; add it as a qualification or managed project before processing`,
          wiki,
          lifecycleRequired: true,
        });
        return;
      }

      const globalActions = new Set([
        "merge", "publish", "site", "fleet-recover", "publication-recovery-audit",
        "publication-preflight", "artifact-scrub", "rebuild-compatibility-cohort",
      ]);
      if (wikiActions.has(action) && !wiki) {
        writeJson(res, 400, {error: `${action} requires a wiki parameter`});
        return;
      }
      if (action === "qualify") {
        const lifecycle = WIKI_LIFECYCLE.wikis[wiki];
        if (lifecycle?.publication !== "hidden" || lifecycle?.refresh !== "qualification") {
          writeJson(res, 409, {error: `${wiki} must be registered as hidden/qualification before qualification`});
          return;
        }
      }
      if (action === "run") {
        const lifecycle = WIKI_LIFECYCLE.wikis[wiki];
        if (lifecycle?.publication !== "published" || !new Set(["manual", "scheduled"]).has(lifecycle?.refresh)) {
          writeJson(res, 409, {error: `${wiki} must be registered as a manual or scheduled published project before preparation`});
          return;
        }
        if (lifecycle.fleet_resource_class === "isolated" && !version) {
          writeJson(res, 400, {error: `${wiki} requires an exact snapshot for isolated preparation`});
          return;
        }
      }
      if (action === "quarantine-retry" && !/^[a-f0-9]{64}$/.test(String(params.taskId || ""))) {
        writeJson(res, 400, {error: "quarantine-retry requires the exact 64-character task identity"});
        return;
      }

      let requestedLifecycleMutation = null;
      let requestedQualificationSource = null;
      let requestedQualificationReceiptSha256 = null;
      let requestedCompatibilityCohort = null;
      if (action === "rebuild-compatibility-cohort") {
        try {
          requestedCompatibilityCohort = compatibilityCohortFromPreflight();
        } catch (error) {
          writeJson(res, 409, {error: error.message});
          return;
        }
      }
      if (action === "promote-qualification") {
        const qualificationRunId = String(params.qualificationRunId || "");
        const qualification = (qualificationCandidates(OUTPUT_DIR, 10, QUALIFICATION_ROOT, wiki)[wiki] || []).find((entry) => (
          entry.snapshot === version && entry.runId === qualificationRunId
        ));
        if (!qualification || !qualification.structurallyValid) {
          writeJson(res, 409, {error: "Promotion requires one exact structurally valid qualification receipt"});
          return;
        }
        const lifecycle = WIKI_LIFECYCLE.wikis[wiki];
        if (lifecycle?.publication !== "hidden" || lifecycle?.refresh !== "qualification") {
          writeJson(res, 409, {error: `${wiki} must still be hidden/qualification before promotion`});
          return;
        }
        const expectedRevision = String(params.lifecycleRevision || "");
        if (!/^[a-f0-9]{64}$/.test(expectedRevision)
          || expectedRevision !== registryRevision(WIKI_LIFECYCLE)) {
          writeJson(res, 409, {error: "Lifecycle registry changed since this page was loaded; refresh before promoting"});
          return;
        }
        requestedLifecycleMutation = {
          action: "promote",
          wiki,
          refresh: String(params.refresh || "manual"),
          resourceClass: String(params.resourceClass || lifecycle.fleet_resource_class || "medium_large"),
          ...(params.freshnessSlaDays != null ? {freshnessSlaDays: params.freshnessSlaDays} : {}),
          ...(Object.hasOwn(params, "minimumRowsByDataset")
            ? {minimumRowsByDataset: params.minimumRowsByDataset}
            : {}),
        };
        try {
          mutateRegistry(WIKI_LIFECYCLE, requestedLifecycleMutation, operator);
        } catch (error) {
          writeJson(res, 409, {error: error.message});
          return;
        }
        requestedQualificationSource = qualification.source || "production";
        requestedQualificationReceiptSha256 = qualification.receiptSha256;
        immutableAuditEvent(ADMIN_LIFECYCLE_AUDIT_DIR, {
          requestId: runId,
          phase: "requested",
          action,
          wiki,
          operator,
          recordedAt: new Date().toISOString(),
          lifecycleRevision: expectedRevision,
          qualification: {
            snapshot: qualification.snapshot,
            runId: qualification.runId,
            source: qualification.source,
            receiptSha256: qualification.receiptSha256,
          },
          requestedLifecycle: requestedLifecycleMutation,
        });
      }

      if (action === "retire-candidate") {
        const candidateRunId = String(params.candidateRunId || "");
        if (!version || !/^[a-zA-Z0-9_.-]+$/.test(candidateRunId)) {
          writeJson(res, 400, {error: "Candidate retirement requires an exact snapshot and candidate run ID"});
          return;
        }
        immutableAuditEvent(ADMIN_LIFECYCLE_AUDIT_DIR, {
          requestId: runId,
          phase: "requested",
          action,
          wiki,
          operator,
          recordedAt: new Date().toISOString(),
          candidate: {snapshot: version, runId: candidateRunId},
        });
      }

      if (action === "rebuild-candidate") {
        const lifecycle = WIKI_LIFECYCLE.wikis[wiki];
        if (!version || lifecycle?.publication !== "published"
          || !new Set(["manual", "scheduled"]).has(lifecycle?.refresh)) {
          writeJson(res, 409, {error: "Candidate rebuild requires an exact snapshot for a managed published wiki"});
          return;
        }
        immutableAuditEvent(ADMIN_LIFECYCLE_AUDIT_DIR, {
          requestId: runId,
          phase: "requested",
          action,
          wiki,
          operator,
          recordedAt: new Date().toISOString(),
          candidate: {snapshot: version, previousRunId: params.candidateRunId || null},
          policy: "new immutable generation; existing candidate remains unchanged",
        });
      }

      if (ADMIN_EXECUTION_MODE === "queue" && (wikiActions.has(action) || globalActions.has(action))) {
        try {
          const request = queueAdminOperation({
            action,
            wiki,
            version,
            taskId: params.taskId || null,
            qualificationRunId: params.qualificationRunId || null,
            qualificationSource: requestedQualificationSource,
            qualificationReceiptSha256: requestedQualificationReceiptSha256,
            candidateRunId: params.candidateRunId || null,
            lifecycleMutation: requestedLifecycleMutation,
            lifecycleRevision: params.lifecycleRevision || null,
            requestedBy: operator,
            acknowledgeBlockedRetry: params.acknowledgeBlockedRetry === true,
            compatibilityCohort: requestedCompatibilityCohort,
          });
          writeJson(res, 202, {
            started: false,
            queued: true,
            requestId: request.requestId,
            operation: request,
          });
        } catch (error) {
          writeJson(res, 409, {error: error.message});
        }
        return;
      }

      if (action === "cleanup") {
        if (!wiki) {
          writeJson(res, 400, { error: "cleanup requires a wiki parameter" });
          return;
        }
        const summary = cleanupWikiArtifacts(wiki);
        refreshManifestSafely(true);
        setSyntheticJobLog(
          {
            command: `cleanup ${wiki}`,
            action: "cleanup",
            wiki,
            stage: "cleanup",
          },
          [
            `Cleanup finished for ${wiki}`,
            `Removed ${summary.tmpFiles} temporary files`,
            `Removed ${summary.invalidMarkers} invalid markers`,
            ...(summary.removed.length > 0 ? ["", ...summary.removed.map((entry) => `- ${entry}`)] : ["No files removed"]),
          ],
          0,
        );
        writeJson(res, 200, { started: false, cleaned: true, summary });
        return;
      }

      let commandSpec = null;
      switch (action) {
        case "fetch":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "prepare-source",
                  wiki,
                  ...(version ? ["--version", version] : []),
                  "--source-window-size", "1",
                ],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} prepare-source ${wiki}${version ? ` --version ${version}` : ""} --source-window-size 1`,
              }
            : null;
          break;
        case "ingest":
        case "compute":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  action,
                  wiki,
                ],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} ${action} ${wiki}`,
              }
            : null;
          break;
        case "run":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "prepare-wiki", wiki,
                  ...(version ? ["--version", version] : []),
                  "--lifecycle", WIKI_LIFECYCLE_PATH,
                ],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} prepare-wiki ${wiki}${version ? ` --version ${version}` : ""} --lifecycle ${WIKI_LIFECYCLE_PATH}`,
              }
            : null;
          break;
        case "qualify":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "qualify-wiki", wiki,
                  ...(version ? ["--version", version] : []),
                  "--source-window-size", "1",
                  "--lifecycle", WIKI_LIFECYCLE_PATH,
                ],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} qualify-wiki ${wiki}${version ? ` --version ${version}` : ""} --source-window-size 1 --lifecycle ${WIKI_LIFECYCLE_PATH}`,
              }
            : null;
          break;
        case "promote-qualification":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "promote-qualification", wiki,
                  "--version", version,
                  "--qualification-run-id", params.qualificationRunId,
                  "--lifecycle", WIKI_LIFECYCLE_PATH,
                ],
                label: `${resolveRunner().label} promote-qualification ${wiki} --version ${version} --qualification-run-id ${params.qualificationRunId}`,
              }
            : null;
          break;
        case "retire-candidate":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "retire-candidate", wiki,
                  "--version", version,
                  "--candidate-run-id", params.candidateRunId,
                  "--operator", operator,
                ],
                label: `${resolveRunner().label} retire-candidate ${wiki} --version ${version} --candidate-run-id ${params.candidateRunId}`,
              }
            : null;
          break;
        case "rebuild-candidate":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "prepare-wiki", wiki,
                  "--version", version,
                  "--rebuild",
                  "--lifecycle", WIKI_LIFECYCLE_PATH,
                ],
                label: `${resolveRunner().label} prepare-wiki ${wiki} --version ${version} --rebuild`,
              }
            : null;
          break;
        case "rebuild-compatibility-cohort":
          commandSpec = {
            program: "bash",
            args: [
              path.join(ROOT, "deploy", "toolforge", "run-compatibility-cohort.sh"),
              "--run-id", runId,
              "--lifecycle", WIKI_LIFECYCLE_PATH,
              ...requestedCompatibilityCohort.map((entry) => `${entry.wiki}=${entry.version}`),
            ],
            label: `run-compatibility-cohort ${requestedCompatibilityCohort.map((entry) => `${entry.wiki}=${entry.version}`).join(" ")}`,
          };
          break;
        case "merge":
          commandSpec = {
            program: resolveRunner().program,
            args: [...resolveRunner().args, "--data-dir", DATA_DIR, "--output-dir", OUTPUT_DIR, "--run-id", runId, "merge"],
            label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} merge`,
          };
          break;
        case "publish":
          commandSpec = {
            program: "bash",
            args: [path.join(ROOT, "deploy", "toolforge", "run-publish-ready.sh")],
            label: "deploy/toolforge/run-publish-ready.sh",
          };
          break;
        case "site":
          commandSpec = {
            program: "bash",
            args: [path.join(ROOT, "deploy", "toolforge", "run-refresh-site.sh")],
            label: "deploy/toolforge/run-refresh-site.sh",
          };
          break;
        case "fleet-recover":
          commandSpec = {
            program: resolveRunner().program,
            args: [...resolveRunner().args, "fleet-recover", "--queue-dir", FLEET_QUEUE_DIR],
            label: `${resolveRunner().label} fleet-recover --queue-dir ${FLEET_QUEUE_DIR}`,
          };
          break;
        case "quarantine-retry":
          commandSpec = {
            program: resolveRunner().program,
            args: [
              ...resolveRunner().args,
              "fleet-retry-quarantine", "--queue-dir", FLEET_QUEUE_DIR,
              "--wiki", wiki, "--task-id", params.taskId,
            ],
            label: `${resolveRunner().label} fleet-retry-quarantine --queue-dir ${FLEET_QUEUE_DIR} --wiki ${wiki} --task-id ${params.taskId}`,
          };
          break;
        case "publication-recovery-audit":
          commandSpec = {
            program: resolveRunner().program,
            args: [
              ...resolveRunner().args,
              "--data-dir", DATA_DIR, "--output-dir", OUTPUT_DIR, "--run-id", runId,
              "publication-recovery-audit", "--site-dist-dir", path.join(ROOT, "site", "dist"),
              "--report", path.join(OUTPUT_DIR, "_admin", "publication-recovery-audit.json"),
            ],
            label: `${resolveRunner().label} publication-recovery-audit`,
          };
          break;
        case "publication-preflight":
          commandSpec = {
            program: resolveRunner().program,
            args: [
              ...resolveRunner().args,
              "--data-dir", DATA_DIR, "--output-dir", OUTPUT_DIR, "--run-id", runId,
              "publication-preflight", "--lifecycle", WIKI_LIFECYCLE_PATH,
              "--site-dist-dir", path.join(ROOT, "site", "dist"),
              "--report", path.join(OUTPUT_DIR, "_admin", "publication-preflight.json"),
            ],
            label: `${resolveRunner().label} publication-preflight`,
          };
          break;
        case "artifact-scrub":
          commandSpec = {
            program: "bash",
            args: [path.join(ROOT, "deploy", "toolforge", "run-artifact-scrub.sh")],
            label: "deploy/toolforge/run-artifact-scrub.sh",
          };
          break;
        case "patrol-fetch":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [...resolveRunner().args, "--data-dir", DATA_DIR, "--output-dir", OUTPUT_DIR, "--run-id", runId, "patrol-fetch", wiki],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} patrol-fetch ${wiki}`,
              }
            : null;
          break;
        case "patrol-compute":
        case "patrol-rebuild":
          commandSpec = wiki
            ? {
                program: resolveRunner().program,
                args: [
                  ...resolveRunner().args,
                  "--data-dir", DATA_DIR,
                  "--output-dir", OUTPUT_DIR,
                  "--run-id", runId,
                  "patrol-refresh", wiki,
                  ...(action === "patrol-rebuild" ? ["--rebuild"] : []),
                ],
                label: `${resolveRunner().label} --data-dir ${DATA_DIR} --output-dir ${OUTPUT_DIR} --run-id ${runId} patrol-refresh ${wiki}${action === "patrol-rebuild" ? " --rebuild" : ""}`,
              }
            : null;
          break;
        case "cancel":
          writeJson(res, 409, { error: "No job is currently running" });
          return;
        default:
          commandSpec = null;
      }

      if (!commandSpec) {
        writeJson(res, 400, { error: "Invalid action or missing wiki parameter" });
        return;
      }

      const startTime = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
      const startedAt = new Date().toISOString();
      jobLog = [`$ ${commandSpec.label}\nStarted: ${startTime}\n`];
      jobExitCode = null;

      const proc = spawn(commandSpec.program, commandSpec.args, {
        cwd: ROOT,
        env: {
          ...process.env,
          RUST_LOG: process.env.WIKI_ECON_RUST_LOG || process.env.RUST_LOG || "debug",
          PYTHONUNBUFFERED: "1",
          WIKI_ECON_DATA_DIR: DATA_DIR,
          WIKI_ECON_OUTPUT_DIR: OUTPUT_DIR,
          WIKI_ECON_GENERATOR_DIR: GENERATOR_DIR,
          WIKI_ECON_WIKI_LIFECYCLE_FILE: WIKI_LIFECYCLE_PATH,
          WIKI_ECON_SITE_DIST_DIR: SITE_DIST_DIR,
        },
      });
      currentJob = {
        runId,
        command: commandSpec.label,
        pid: proc.pid,
        proc,
        action,
        wiki: wiki || null,
          stage: ["run", "qualify"].includes(action)
            ? "fetch"
            : ["patrol-compute", "patrol-rebuild"].includes(action)
            ? "patrol_fetch"
            : action.replace("-", "_"),
        expectedTotal: null,
        cancelRequested: false,
        startedAt,
      };
      persistRunningJobNow();

      proc.stdout.on("data", (data) => appendJobLog(data.toString()));
      proc.stderr.on("data", (data) => appendJobLog(data.toString()));
      let processFinalized = false;
      const finalizeProcess = ({ code, signal = null, error = null }) => {
        // A failed spawn emits both `error` and `close`. Persist one terminal
        // record so the activity ledger cannot show duplicate failures.
        if (processFinalized) return;
        processFinalized = true;
        const cancelled = !error && currentJob?.cancelRequested && signal === "SIGTERM";
        let exitCode = cancelled ? 130 : error ? 1 : code;
        if (error) jobLog.push(`\n[failed to start: ${error.message}]`);
        else jobLog.push(`\n[exited with code ${cancelled ? "cancelled" : code}]`);
        let lifecycleResult = null;
        if (exitCode === 0 && requestedLifecycleMutation) {
          try {
            lifecycleResult = applyLifecycleMutation({
              lifecyclePath: WIKI_LIFECYCLE_PATH,
              auditDir: ADMIN_LIFECYCLE_AUDIT_DIR,
              mutation: requestedLifecycleMutation,
              operator,
              requestId: runId,
              expectedRevision: String(params.lifecycleRevision || "") || null,
            });
            reloadWikiLifecycle();
            jobLog.push("\n[lifecycle transition committed]");
          } catch (lifecycleError) {
            exitCode = 1;
            try { reloadWikiLifecycle(); } catch {}
            jobLog.push(`\n[lifecycle transition failed: ${lifecycleError.message}]`);
          }
        }
        if (new Set(["promote-qualification", "retire-candidate", "rebuild-candidate"]).has(action)) {
          try {
            immutableAuditEvent(ADMIN_LIFECYCLE_AUDIT_DIR, {
              requestId: runId,
              phase: exitCode === 0 ? "completed" : "failed",
              action,
              wiki,
              operator,
              recordedAt: new Date().toISOString(),
              outcome: exitCode === 0 ? "succeeded" : "failed",
              exitCode,
              lifecycleRevision: lifecycleResult?.afterRevision || registryRevision(WIKI_LIFECYCLE),
            });
          } catch (auditError) {
            exitCode = 1;
            jobLog.push(`\n[immutable operator audit failed: ${auditError.message}]`);
          }
        }
        jobExitCode = exitCode;
        const completedJob = {
          runId,
          command: commandSpec.label,
          action,
          wiki: wiki || null,
          stage: currentJob?.stage ?? action.replace("-", "_"),
          exitCode,
          cancelled,
          running: false,
          state: cancelled ? "cancelled" : exitCode === 0 ? "succeeded" : "failed",
          log: [...jobLog],
          startedAt,
          finishedAt: new Date().toISOString(),
          diskHeadroom: currentJob?.diskHeadroom ?? null,
          rawCleanup: currentJob?.rawCleanup ?? null,
        };
        lastJob = completedJob;
        if (completedJob.wiki) {
          lastWikiJobs.set(completedJob.wiki, completedJob);
        } else {
          lastGlobalJob = completedJob;
        }
        recordJobHistory(completedJob);
        currentJob = null;
        clearPersistedRunningJob();
        refreshManifestSafely(true);
      };
      proc.on("close", (code, signal) => finalizeProcess({ code, signal }));
      proc.on("error", (error) => finalizeProcess({ code: 1, error }));

      writeJson(res, 200, { started: true, command: commandSpec.label, pid: proc.pid });
      console.log(`[admin] started: ${commandSpec.label} (pid ${proc.pid})`);
    });
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname.length > 1 && url.pathname.endsWith("/")) {
    const canonicalPath = url.pathname.replace(/\/+$/, "");
    if (canonicalPath) {
      const pageFile = resolveStaticFile(canonicalPath);
      if (pageFile) {
        const decodedPath = decodeURIComponent(canonicalPath).replace(/^\/+/, "");
        const htmlPageFile = path.resolve(SITE_DIST_DIR, `${decodedPath}.html`);
        if (pageFile === htmlPageFile) {
          res.writeHead(308, {
            Location: `${canonicalPath}${url.search}`,
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
      }
    }
  }

  if ((req.method === "GET" || req.method === "HEAD") && sharePreview(req, res, url, () => currentRequestOrigin(req))) {
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && serveStaticAsset(req, res, url.pathname)) {
    return;
  }

  res.writeHead(404, { "Cache-Control": "no-store" });
  res.end("Not found");
}

function createServer() {
  return http.createServer((req, res) => {
    Promise.resolve(handleRequest(req, res)).catch((error) => {
      console.error(`[admin] unhandled error: ${error.stack || error.message}`);
      if (!res.headersSent) {
        writeJson(res, 500, { error: "Internal server error" });
      } else {
        res.end();
      }
    });
  });
}

function startServer() {
  const server = createServer();
  server.listen(PORT, BIND_HOST, () => {
    const runner = resolveRunner();
    console.log(`Admin server listening on http://${BIND_HOST}:${PORT}`);
    console.log(`Runner: ${runner.label}`);
    console.log(`Working dir: ${ROOT}`);
    console.log(`Data dir: ${DATA_DIR}`);
    console.log(`Output dir: ${OUTPUT_DIR}`);
    console.log(`Generator dir: ${GENERATOR_DIR}`);
    console.log(`Site dist dir: ${SITE_DIST_DIR}`);
    console.log(`Admin dist dir: ${ADMIN_DIST_DIR}`);
    console.log(`Allowed origins: ${Array.from(ALLOWED_ORIGINS).join(", ")}`);
    console.log(`Auth mode: ${ADMIN_AUTH_MODE}`);
    if (AUTH_ENABLED) {
      console.log(`Authorized admin usernames: ${ADMIN_ALLOWED_USERNAMES.size}`);
      console.log(`MediaWiki OAuth host: ${ADMIN_MEDIAWIKI_HOST}`);
    }
  });
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  ADMIN_ASSET_PREFIX,
  ADMIN_PAGE_PATH,
  FRESHNESS_STATUS_PATH,
  PROXY_API_PREFIX,
  collapseOperationHistory,
  createServer,
  handleRequest,
  resolveStaticFileFrom,
  startServer,
};
