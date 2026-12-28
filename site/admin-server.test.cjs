#!/usr/bin/env node

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable, Writable } = require("node:stream");
const test = require("node:test");

const SERVER_MODULE_PATH = require.resolve("./admin-server.cjs");
const { signJsonToken } = require("./admin-auth.cjs");

const LOCAL_ENV = {
  WIKI_ECON_ENV: "local",
  WIKI_ECON_ADMIN_ENABLED: "1",
  WIKI_ECON_ADMIN_AUTH_MODE: "none",
};

const HOSTED_ENV = {
  WIKI_ECON_ENV: "production",
  WIKI_ECON_ADMIN_ENABLED: "1",
  WIKI_ECON_ADMIN_AUTH_MODE: "mediawiki",
  WIKI_ECON_ADMIN_MEDIAWIKI_HOST: "https://meta.wikimedia.example.test",
  WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_ID: "wiki-econ-test-client",
  WIKI_ECON_ADMIN_MEDIAWIKI_CLIENT_SECRET: "wiki-econ-test-secret",
  WIKI_ECON_ADMIN_ALLOWED_USERNAMES: "Alice",
  WIKI_ECON_ADMIN_SESSION_SECRET: "0123456789abcdef0123456789abcdef",
  WIKI_ECON_ADMIN_SECURE_COOKIES: "0",
};

function loadAdminServer(envOverrides, wikiLifecycle = {
  schema_version: 1,
  publication_contract: { datasets: {} },
  wikis: {},
}, setup = null) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-test-"));
  const dataDir = path.join(tempRoot, "data");
  const outputDir = path.join(tempRoot, "output");
  const qualificationRoot = path.join(tempRoot, "capacity", "qualifications");
  const distDir = path.join(tempRoot, "dist");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
  const lifecyclePath = path.join(tempRoot, "wiki-lifecycle.json");
  fs.writeFileSync(lifecyclePath, JSON.stringify(wikiLifecycle), "utf8");
  fs.writeFileSync(
    path.join(distDir, "admin.html"),
    "<!doctype html><html><body><h1>Admin Test Page</h1></body></html>",
    "utf8",
  );
  if (setup) setup({ tempRoot, dataDir, outputDir, qualificationRoot, distDir });

  const env = {
    WIKI_ECON_DATA_DIR: dataDir,
    WIKI_ECON_OUTPUT_DIR: outputDir,
    WIKI_ECON_QUALIFICATION_ROOT: qualificationRoot,
    WIKI_ECON_SITE_DIST_DIR: distDir,
    WIKI_ECON_WIKI_LIFECYCLE_FILE: lifecyclePath,
    ...envOverrides,
  };

  const previous = new Map();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }

  delete require.cache[SERVER_MODULE_PATH];
  const module = require("./admin-server.cjs");

  for (const key of Object.keys(env)) {
    const oldValue = previous.get(key);
    if (oldValue == null) delete process.env[key];
    else process.env[key] = oldValue;
  }

  return { module, tempRoot, qualificationRoot };
}

async function startServer(t, envOverrides, wikiLifecycle, setup) {
  const { module, tempRoot, qualificationRoot } = loadAdminServer(envOverrides, wikiLifecycle, setup);
  t.after(() => {
    delete require.cache[SERVER_MODULE_PATH];
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
  return {
    module,
    host: "127.0.0.1:3443",
    tempRoot,
    distDir: path.join(tempRoot, "dist"),
    outputDir: path.join(tempRoot, "output"),
    qualificationRoot,
  };
}

function sessionCookie(secret, username = "Alice") {
  const token = signJsonToken(
    {
      username,
      name: "Alice Example",
      sub: "12345",
      provider: "https://meta.wikimedia.example.test",
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
    },
    secret,
  );
  return `wiki_econ_admin_session=${encodeURIComponent(token)}`;
}

class MockRequest extends Readable {
  constructor({ method, url, headers, body }) {
    super();
    this.method = method;
    this.url = url;
    this.headers = headers;
    this._body = body ? Buffer.from(body) : null;
    this._sent = false;
  }

  _read() {
    if (this._sent) {
      this.push(null);
      return;
    }
    this._sent = true;
    if (this._body) this.push(this._body);
    this.push(null);
  }
}

class MockResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = new Map();
    this.headersSent = false;
    this.chunks = [];
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  setHeader(name, value) {
    this.headers.set(String(name).toLowerCase(), value);
  }

  getHeader(name) {
    return this.headers.get(String(name).toLowerCase());
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    this.headersSent = true;
    for (const [name, value] of Object.entries(headers)) {
      this.setHeader(name, value);
    }
    return this;
  }

  end(chunk, encoding, callback) {
    if (chunk != null) {
      this.write(chunk, encoding);
    }
    return super.end(callback);
  }

  text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

async function invoke(module, { method = "GET", url = "/", headers = {}, body = "" }) {
  const request = new MockRequest({ method, url, headers, body });
  const response = new MockResponse();
  await module.handleRequest(request, response);
  if (!response.writableFinished) {
    await new Promise((resolve) => response.once("finish", resolve));
  }
  return response;
}

test("local mode exposes the legacy /api/status endpoint without auth", async (t) => {
  const { module, host } = await startServer(t, LOCAL_ENV);
  const response = await invoke(module, {
    url: "/api/status",
    headers: { host },
  });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.text());
  assert.equal(body.auth.enabled, false);
  assert.equal(body.auth.authenticated, true);
  assert.equal(body.adminEnabled, true);
  assert.equal(body.operationalTruth.schemaVersion, 1);
  assert.ok(["healthy", "attention", "working", "degraded"].includes(body.operationalTruth.pipeline.status));
  assert.equal("suggestedVersion" in body, false, "calendar months must not masquerade as completed snapshots");
});

test("fleet status treats quarantines superseded by a ready candidate as history", async (t) => {
  const task = {task_id: "nlwiki-2026-08", wiki: "nlwiki", snapshot: "2026-08", resource_class: "medium_large"};
  const {module, host} = await startServer(t, LOCAL_ENV, undefined, ({outputDir}) => {
    fs.mkdirSync(path.join(outputDir, "_ready-index"), {recursive: true});
    fs.writeFileSync(path.join(outputDir, "_ready-index", "nlwiki.json"), JSON.stringify({
      schema_version: 2,
      wiki: "nlwiki",
      newest_valid_ready: {snapshot: "2026-08"},
    }));
    fs.mkdirSync(path.join(outputDir, "_fleet", "quarantine"), {recursive: true});
    fs.writeFileSync(path.join(outputDir, "_fleet", "quarantine", `${task.task_id}.json`), JSON.stringify({
      schema_version: 1,
      reason: "retry_limit_exhausted",
      task,
    }));
    fs.mkdirSync(path.join(outputDir, "_fleet", "failures"), {recursive: true});
    fs.writeFileSync(path.join(outputDir, "_fleet", "failures", `${task.task_id}.json`), JSON.stringify({
      schema_version: 1,
      error: "workload profile Large has not completed production qualification",
      claim: {task},
    }));
  });

  const body = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.equal(body.fleet.counts.quarantined, 0);
  assert.equal(body.fleet.counts.resolvedQuarantines, 1, JSON.stringify(body.fleet));
  assert.equal(body.fleet.counts.recentFailures, 0);
  assert.equal(body.fleet.counts.historicalFailures, 1);
  assert.deepEqual(body.fleet.quarantine, []);
});

test("status consolidates retried admin runs and exposes completed hidden qualifications", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {dewiki: {
      publication: "hidden",
      refresh: "qualification",
      provenance: "test",
      retention: {
        source_recoverability: "redownloadable",
        history_input: "purge_after_ready",
        patrol_source: "purge_after_ready",
        computed_rollback_generations: 1,
      },
    }},
  };
  const runId = "admin-dewiki-qualification";
  const {module, host} = await startServer(t, LOCAL_ENV, lifecycle, ({outputDir}) => {
    const operations = path.join(outputDir, "_admin", "operations");
    const history = path.join(operations, "history");
    const logs = path.join(operations, "logs");
    fs.mkdirSync(history, {recursive: true});
    fs.mkdirSync(logs, {recursive: true});
    const logPath = path.join(logs, `${runId}.log`);
    fs.writeFileSync(logPath, [
      "Error: UPSTREAM_WAITING: Wikimedia logging dump 20260901 for dewiki/2026-08 is not complete",
      'run_id=test INFO starting stage stage="qualification_validate" wiki="dewiki"',
      "[finished state=succeeded exit=0]",
    ].join("\n"));
    const base = {
      schemaVersion: 1, requestId: runId, runId, action: "qualify", wiki: "dewiki",
      version: "2026-08", selectedSnapshot: "2026-08", logPath,
      requestedAt: "2026-09-03T20:19:28Z",
    };
    fs.writeFileSync(path.join(history, `1-${runId}.json`), JSON.stringify({
      ...base, state: "waiting_upstream", startedAt: "2026-09-03T20:20:00Z",
      finishedAt: "2026-09-04T00:23:00Z", updatedAt: "2026-09-04T00:23:00Z",
    }));
    fs.writeFileSync(path.join(history, `2-${runId}.json`), JSON.stringify({
      ...base, state: "waiting_upstream", startedAt: "2026-09-04T06:33:00Z",
      finishedAt: "2026-09-04T06:33:03Z", updatedAt: "2026-09-04T06:33:03Z",
    }));
    fs.writeFileSync(path.join(history, `3-${runId}.json`), JSON.stringify({
      ...base, state: "succeeded", exitCode: 0, startedAt: "2026-09-04T12:43:00Z",
      finishedAt: "2026-09-04T12:57:00Z", updatedAt: "2026-09-04T12:57:00Z",
    }));
    const qualificationDir = path.join(outputDir, "_qualifications", "dewiki", "2026-08", runId);
    fs.mkdirSync(qualificationDir, {recursive: true});
    fs.writeFileSync(path.join(qualificationDir, "qualification.json"), JSON.stringify({
      schema_version: 2, publication_eligible: false, wiki: "dewiki", snapshot: "2026-08",
      run_id: runId, qualified_at_unix: 1_788_526_634, cutoff_date: "2026-08",
      artifacts: [{path: "dewiki/gdp.parquet", rows: 12, bytes: 128}],
    }));
  });

  const response = await invoke(module, {url: "/api/status", headers: {host}});
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.text());
  assert.equal(body.adminOperations.recent.length, 1);
  assert.equal(body.adminOperations.recent[0].state, "succeeded");
  assert.equal(body.adminOperations.recent[0].attemptCount, 3);
  assert.equal(body.adminOperations.recent[0].errorSummary, null);
  assert.equal(body.operationalTruth.wikis.dewiki.qualification.runId, runId);
  assert.equal(body.operationalTruth.wikis.dewiki.snapshots.qualification, "2026-08");
});

test("operation history never hides a later failure behind an earlier success", (t) => {
  const {module, tempRoot} = loadAdminServer(LOCAL_ENV);
  t.after(() => fs.rmSync(tempRoot, {recursive: true, force: true}));
  const recent = module.collapseOperationHistory([
    {
      schemaVersion: 1, requestId: "retry-chain", runId: "retry-chain", wiki: "dewiki",
      state: "succeeded", updatedAt: "2026-09-04T12:00:00Z",
    },
    {
      schemaVersion: 1, requestId: "retry-chain", runId: "retry-chain", wiki: "dewiki",
      state: "failed", errorSummary: "Later validation failed", updatedAt: "2026-09-04T13:00:00Z",
    },
  ]);

  assert.equal(recent.length, 1);
  assert.equal(recent[0].state, "failed");
  assert.equal(recent[0].errorSummary, "Later validation failed");
  assert.equal(recent[0].attemptCount, 2);
});

test("operation history marks an older failed request resolved by a later success", (t) => {
  const {module, tempRoot} = loadAdminServer(LOCAL_ENV);
  t.after(() => fs.rmSync(tempRoot, {recursive: true, force: true}));
  const recent = module.collapseOperationHistory([
    {
      schemaVersion: 1, requestId: "promote-old", runId: "promote-old", action: "promote-qualification", wiki: "dewiki",
      state: "failed", errorSummary: "Old promotion failed", updatedAt: "2026-09-04T12:00:00Z",
    },
    {
      schemaVersion: 1, requestId: "promote-new", runId: "promote-new", action: "promote-qualification", wiki: "dewiki",
      state: "succeeded", updatedAt: "2026-09-04T13:00:00Z",
    },
  ]);

  assert.equal(recent.find((entry) => entry.requestId === "promote-old").state, "superseded");
  assert.equal(recent.find((entry) => entry.requestId === "promote-old").resolvedByRequestId, "promote-new");
});

test("hosted mode redirects /admin to the login page when no session is present", async (t) => {
  const { module, host } = await startServer(t, HOSTED_ENV);
  const response = await invoke(module, {
    url: "/admin",
    headers: { host },
  });
  assert.equal(response.statusCode, 302);
  assert.equal(response.getHeader("location"), "/admin/login?next=%2Fadmin");
});

test("hosted mode rejects unauthenticated /admin-api/status requests", async (t) => {
  const { module, host } = await startServer(t, HOSTED_ENV);
  const response = await invoke(module, {
    url: "/admin-api/status",
    headers: { host },
  });
  assert.equal(response.statusCode, 401);
  const body = JSON.parse(response.text());
  assert.equal(body.auth.enabled, true);
  assert.equal(body.auth.authenticated, false);
  assert.equal(body.auth.loginUrl, "/admin/login?next=%2Fadmin");
});

test("hosted mode serves /admin and /admin-api/status when a valid session cookie is present", async (t) => {
  const { module, host } = await startServer(t, HOSTED_ENV);
  const headers = {
    host,
    cookie: sessionCookie(HOSTED_ENV.WIKI_ECON_ADMIN_SESSION_SECRET),
  };

  const statusResponse = await invoke(module, {
    url: "/admin-api/status",
    headers,
  });
  assert.equal(statusResponse.statusCode, 200);
  const statusBody = JSON.parse(statusResponse.text());
  assert.equal(statusBody.auth.authenticated, true);
  assert.equal(statusBody.auth.user.username, "Alice");

  const pageResponse = await invoke(module, {
    url: "/admin",
    headers,
  });
  assert.equal(pageResponse.statusCode, 200);
  const pageHtml = pageResponse.text();
  assert.match(pageHtml, /Admin Test Page/);
});

test("hosted mode serves the isolated admin release without exposing its assets", async (t) => {
  const adminDist = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-release-test-"));
  t.after(() => fs.rmSync(adminDist, {recursive: true, force: true}));
  fs.writeFileSync(path.join(adminDist, "admin.html"), "<!doctype html><h1>Isolated Admin</h1>");
  fs.mkdirSync(path.join(adminDist, "_observablehq"), {recursive: true});
  fs.writeFileSync(path.join(adminDist, "_observablehq", "client.js"), "export const isolated=true;");
  const {module, host} = await startServer(t, {
    ...HOSTED_ENV,
    WIKI_ECON_ADMIN_DIST_DIR: adminDist,
  });
  const authenticated = {
    host,
    cookie: sessionCookie(HOSTED_ENV.WIKI_ECON_ADMIN_SESSION_SECRET),
  };

  const page = await invoke(module, {url: "/admin", headers: authenticated});
  assert.equal(page.statusCode, 200);
  assert.match(page.text(), /Isolated Admin/);
  const asset = await invoke(module, {url: "/admin-assets/_observablehq/client.js", headers: authenticated});
  assert.equal(asset.statusCode, 200);
  assert.match(asset.text(), /isolated=true/);
  assert.equal(asset.getHeader("cache-control"), "private, no-cache");
  fs.mkdirSync(path.join(adminDist, "_import"));
  fs.writeFileSync(path.join(adminDist, "_import", "admin-app.0a1b2c3d.js"), "export {};");
  for (const url of ["/_import/admin-app.0a1b2c3d.js", "/admin-assets/_import/admin-app.0a1b2c3d.js"]) {
    const hashed = await invoke(module, {url, headers: authenticated});
    assert.equal(hashed.getHeader("cache-control"), "private, max-age=31536000, immutable", url);
    assert.equal(hashed.getHeader("vary"), "Cookie, Accept-Encoding", url);
    assert.equal((await invoke(module, {url, headers: {host}})).statusCode, 404, url);
  }
  const generatedRootAsset = await invoke(module, {url: "/_observablehq/client.js", headers: authenticated});
  assert.equal(generatedRootAsset.statusCode, 200);
  assert.match(generatedRootAsset.text(), /isolated=true/);

  const anonymousAsset = await invoke(module, {
    url: "/admin-assets/_observablehq/client.js",
    headers: {host},
  });
  assert.equal(anonymousAsset.statusCode, 404);
  const anonymousRootAsset = await invoke(module, {
    url: "/_observablehq/client.js",
    headers: {host},
  });
  assert.equal(anonymousRootAsset.statusCode, 404);
});

test("hosted mode enforces same-origin checks on mutating admin API requests", async (t) => {
  const { module, host } = await startServer(t, HOSTED_ENV);
  const cookie = sessionCookie(HOSTED_ENV.WIKI_ECON_ADMIN_SESSION_SECRET);

  const rejected = await invoke(module, {
    method: "POST",
    url: "/admin-api/cancel",
    headers: {
      host,
      cookie,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(rejected.statusCode, 403);
  assert.equal(JSON.parse(rejected.text()).error, "Untrusted origin");

  const accepted = await invoke(module, {
    method: "POST",
    url: "/admin-api/cancel",
    headers: {
      host,
      cookie,
      origin: `https://${host}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(accepted.statusCode, 409);
  assert.equal(JSON.parse(accepted.text()).error, "No job is currently running");
});

test("homepage routes serve the published portfolio without redirects", async (t) => {
  const { module, host, distDir } = await startServer(t, LOCAL_ENV);
  fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><h1>Portfolio home</h1>", "utf8");

  for (const url of ["/", "/index", "/index.html"]) {
    const response = await invoke(module, { url, headers: { host } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.getHeader("location"), undefined);
    assert.match(response.text(), /Portfolio home/);
  }

  const head = await invoke(module, { method: "HEAD", url: "/", headers: { host } });
  assert.equal(head.statusCode, 200);
  assert.equal(head.text(), "");
});

test("trailing slashes redirect HTML pages before relative CSS and modules resolve", async (t) => {
  const { module, host, distDir } = await startServer(t, LOCAL_ENV);
  fs.writeFileSync(
    path.join(distDir, "cohorts.html"),
    '<!doctype html><link rel="stylesheet" href="./_file/style.css"><script type="module">import "./_npm/plot.js";</script>',
    "utf8",
  );
  fs.mkdirSync(path.join(distDir, "_file"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "_file", "style.css"), "body { color: red; }", "utf8");
  fs.mkdirSync(path.join(distDir, "_npm"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "_npm", "plot.js"), "export {};", "utf8");
  fs.mkdirSync(path.join(distDir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "docs", "index.html"), "<!doctype html><h1>Docs</h1>", "utf8");

  const trailingSlash = await invoke(module, {
    url: "/cohorts/?edition=2026",
    headers: { host },
  });
  assert.equal(trailingSlash.statusCode, 308);
  assert.equal(trailingSlash.getHeader("location"), "/cohorts?edition=2026");
  assert.equal(trailingSlash.getHeader("cache-control"), "no-store");

  const canonicalPage = await invoke(module, {
    url: trailingSlash.getHeader("location"),
    headers: { host },
  });
  assert.equal(canonicalPage.statusCode, 200);
  assert.match(canonicalPage.text(), /href="\.\/_file\/style\.css"/);
  assert.match(canonicalPage.text(), /import "\.\/_npm\/plot\.js"/);

  const cssPath = new URL("./_file/style.css", `http://${host}${trailingSlash.getHeader("location")}`).pathname;
  const css = await invoke(module, { url: cssPath, headers: { host } });
  assert.equal(css.statusCode, 200);
  assert.match(css.text(), /color: red/);

  const modulePath = new URL("./_npm/plot.js", `http://${host}${trailingSlash.getHeader("location")}`).pathname;
  const plotModule = await invoke(module, { url: modulePath, headers: { host } });
  assert.equal(plotModule.statusCode, 200);
  assert.equal(plotModule.getHeader("content-type"), "text/javascript; charset=utf-8");

  const directoryIndex = await invoke(module, { url: "/docs/", headers: { host } });
  assert.equal(directoryIndex.statusCode, 200);
  assert.match(directoryIndex.text(), /<h1>Docs<\/h1>/);
});

test("static fallback serves site assets from SITE_DIST_DIR with per-path cache-control", async (t) => {
  const { module, host, distDir } = await startServer(t, LOCAL_ENV);
  fs.mkdirSync(path.join(distDir, "gdp"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "gdp.html"), "<!doctype html><h1>GDP</h1>", "utf8");
  fs.mkdirSync(path.join(distDir, "_observablehq"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "_observablehq", "client.js"), "console.log('ok')", "utf8");
  fs.mkdirSync(path.join(distDir, "_file"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "_file", "data.csv"), "a,b\n1,2\n", "utf8");
  fs.writeFileSync(path.join(distDir, "robots.txt"), "User-agent: *\nCrawl-delay: 10\n", "utf8");

  // $uri.html fallback, mirroring nginx's try_files $uri $uri.html $uri/ =404
  const extensionless = await invoke(module, { url: "/gdp", headers: { host } });
  assert.equal(extensionless.statusCode, 200);
  assert.match(extensionless.text(), /GDP/);

  const observablehq = await invoke(module, { url: "/_observablehq/client.js", headers: { host } });
  assert.equal(observablehq.statusCode, 200);
  assert.equal(observablehq.getHeader("content-type"), "text/javascript; charset=utf-8");
  assert.equal(observablehq.getHeader("cache-control"), "public, no-cache");

  const file = await invoke(module, { url: "/_file/data.csv", headers: { host } });
  assert.equal(file.statusCode, 200);
  assert.equal(file.getHeader("cache-control"), "public, no-cache");

  const robots = await invoke(module, { url: "/robots.txt", headers: { host } });
  assert.equal(robots.statusCode, 200);
  assert.equal(robots.getHeader("content-type"), "text/plain; charset=utf-8");
  assert.match(robots.text(), /Crawl-delay: 10/);

  const missing = await invoke(module, { url: "/does-not-exist", headers: { host } });
  assert.equal(missing.statusCode, 404);
});

test("hashed assets are immutable and stable names revalidate with a 304", async (t) => {
  const {module, host, distDir} = await startServer(t, LOCAL_ENV);
  for (const file of ["_npm/d3-ease@3.0.1/8683b012.js", "_import/components/filters.0a1b2c3d.js"]) {
    fs.mkdirSync(path.join(distDir, path.dirname(file)), {recursive: true});
    fs.writeFileSync(path.join(distDir, file), "export {};");
    const response = await invoke(module, {url: `/${file}`, headers: {host}});
    assert.equal(response.getHeader("cache-control"), "public, max-age=31536000, immutable", file);
  }

  const page = path.join(distDir, "gdp.html");
  fs.writeFileSync(page, "<h1>GDP 1</h1>");
  const first = await invoke(module, {url: "/gdp", headers: {host}});
  assert.equal(first.getHeader("cache-control"), "public, no-cache");
  const etag = first.getHeader("etag");
  const repeat = await invoke(module, {url: "/gdp", headers: {host, "if-none-match": `"other", ${etag}`}});
  assert.equal(repeat.statusCode, 304);
  assert.equal(repeat.text(), "");

  // A new release of the same size with a copied timestamp must not look unchanged.
  const {atime, mtime} = fs.statSync(page);
  fs.rmSync(page);
  fs.writeFileSync(page, "<h1>GDP 2</h1>");
  fs.utimesSync(page, atime, mtime);
  const changed = await invoke(module, {url: "/gdp", headers: {host, "if-none-match": etag}});
  assert.equal(changed.statusCode, 200);
  assert.match(changed.text(), /GDP 2/);
});

test("static fallback refuses to escape SITE_DIST_DIR via path traversal", async (t) => {
  const { module, host, distDir } = await startServer(t, LOCAL_ENV);
  fs.writeFileSync(path.join(path.dirname(distDir), "secret.txt"), "top secret", "utf8");

  const response = await invoke(module, {
    url: "/..%2Fsecret.txt",
    headers: { host },
  });
  assert.equal(response.statusCode, 404);
});

test("status distinguishes scheduled refresh wikis from paused published wikis", async (t) => {
  const { module, host, outputDir } = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ENABLED_WIKIS: "nlwiki",
    WIKI_ECON_BIN: "/usr/local/bin/wiki-econ",
  }, {
    schema_version: 1,
    publication_contract: { datasets: {} },
    wikis: {
      frwiki: {
        publication: "published",
        refresh: "paused",
        provenance: "local-import",
        imported_cutoff: "2026-03",
      },
      nlwiki: {
        publication: "published",
        refresh: "scheduled",
        provenance: "toolforge",
        freshness_sla_days: 10,
      },
    },
  });
  fs.mkdirSync(path.join(outputDir, "nlwiki"), { recursive: true });
  fs.writeFileSync(path.join(outputDir, "nlwiki", "gdp.parquet"), "published", "utf8");
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.text());
  assert.equal(body.runner.mode, "bin");
  assert.match(body.runner.label, /wiki-econ/);
  assert.deepEqual(body.enabledWikis, ["nlwiki"]);
  assert.deepEqual(body.refreshWikis, ["nlwiki"]);
  assert.deepEqual(body.publishedWikis, ["frwiki", "nlwiki"]);
  assert.equal(body.wikiLifecycle.wikis.frwiki.refresh, "paused");
  assert.equal(body.wikiStates.frwiki.freshness, "paused");
  assert.equal(body.wikiStates.frwiki.imported_cutoff, "2026-03");
  assert.equal(body.wikiStates.nlwiki.freshness, "current");
  assert.match(body.wikiStates.nlwiki.last_published_at, /^\d{4}-\d{2}-\d{2}T/);
});

test("status falls back to the cargo runner and no enabled wikis when unset", async (t) => {
  const { module, host } = await startServer(t, LOCAL_ENV);
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.equal(body.runner.mode, "cargo");
  assert.match(body.runner.label, /cargo run/);
  assert.deepEqual(body.enabledWikis, []);
});

test("scheduledRefresh tolerates a missing status file", async (t) => {
  const { module, host } = await startServer(t, LOCAL_ENV);
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.equal(body.scheduledRefresh.last, null);
  assert.deepEqual(body.scheduledRefresh.history, []);
  assert.equal(body.scheduledRefresh.schedule, null);
});

test("scheduledRefresh tolerates malformed JSON without throwing", async (t) => {
  const { module, host, outputDir } = await startServer(t, LOCAL_ENV);
  fs.writeFileSync(path.join(outputDir, ".refresh-status.json"), "{not valid json", "utf8");
  fs.writeFileSync(
    path.join(outputDir, ".refresh-history.jsonl"),
    'not json\n{"startedAt":"2026-08-16T03:00:00Z","finishedAt":"2026-08-16T03:12:00Z","exitCode":0,"wikis":["nlwiki"],"durationSecs":720}\n',
    "utf8",
  );
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.text());
  assert.equal(body.scheduledRefresh.last, null);
  assert.equal(body.scheduledRefresh.history.length, 1);
  assert.equal(body.scheduledRefresh.history[0].exitCode, 0);
});

test("scheduledRefresh surfaces the last run and configured schedule", async (t) => {
  const { module, host, outputDir } = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_REFRESH_SCHEDULE: "0 3 * * 0",
  });
  const entry = {
    startedAt: "2026-08-16T03:00:00Z",
    finishedAt: "2026-08-16T03:12:00Z",
    exitCode: 0,
    wikis: ["nlwiki"],
    durationSecs: 720,
    memoryPeakBytes: 3_221_225_472,
    memoryLimitBytes: 6_442_450_944,
  };
  fs.writeFileSync(path.join(outputDir, ".refresh-status.json"), JSON.stringify(entry), "utf8");
  fs.writeFileSync(path.join(outputDir, ".refresh-history.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");

  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.equal(body.scheduledRefresh.schedule, "0 3 * * 0");
  assert.deepEqual(body.scheduledRefresh.last, entry);
  assert.equal(body.scheduledRefresh.history.length, 1);
  assert.deepEqual(body.scheduledRefresh.history[0], entry);
});

test("scheduledRefresh surfaces an in-progress schema-v2 heartbeat", async (t) => {
  const {module, host, outputDir} = await startServer(t, LOCAL_ENV);
  const live = {
    schemaVersion: 2,
    state: "running",
    runId: "live-run",
    startedAt: "2026-08-22T03:00:00Z",
    finishedAt: null,
    heartbeatAt: "2026-08-22T03:05:00Z",
    exitCode: null,
    currentStage: "compute",
    currentWiki: "nlwiki",
    selectedSnapshot: "2026-07",
  };
  fs.writeFileSync(path.join(outputDir, ".refresh-status.json"), JSON.stringify(live), "utf8");

  const response = await invoke(module, {url: "/api/status", headers: {host}});
  const body = JSON.parse(response.text());
  assert.deepEqual(body.scheduledRefresh.last, live);
  assert.deepEqual(body.scheduledRefresh.history, []);
});

test("status keeps an untracked snapshot plan visible after its process has stopped", async (t) => {
  const { module, host } = await startServer(t, LOCAL_ENV, undefined, ({ dataDir }) => {
    const planDir = path.join(dataDir, "snapshots", "dewiki", "2026-08");
    fs.mkdirSync(planDir, { recursive: true });
    fs.writeFileSync(path.join(planDir, "source-plan.json"), JSON.stringify({
      schema_version: 1,
      wiki: "dewiki",
      snapshot: "2026-08",
      layout: "yearly",
      sources: [{ source_id: "dewiki-2001" }],
    }));
  });
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.deepEqual(body.snapshotPlans.map(({ wiki, snapshot, sourceCount }) => ({ wiki, snapshot, sourceCount })), [
    { wiki: "dewiki", snapshot: "2026-08", sourceCount: 1 },
  ]);
});

test("status restores an interrupted admin run from the durable ledger", async (t) => {
  const { module, host } = await startServer(t, LOCAL_ENV, undefined, ({ outputDir }) => {
    const adminDir = path.join(outputDir, "_admin");
    fs.mkdirSync(adminDir, { recursive: true });
    fs.writeFileSync(path.join(adminDir, "current-job.json"), JSON.stringify({
      schemaVersion: 1,
      runId: "admin-dewiki-test",
      command: "wiki-econ run dewiki",
      action: "run",
      wiki: "dewiki",
      stage: "ingest",
      state: "running",
      running: true,
      pid: 99,
      startedAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-01T10:01:00.000Z",
      log: ["started\n"],
    }));
  });
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.equal(body.wikiJobs.dewiki.state, "interrupted");
  assert.equal(body.wikiJobs.dewiki.interrupted, true);
  assert.equal(body.adminRuns.recent[0].runId, "admin-dewiki-test");
  assert.equal(body.adminRuns.active, null);
});

test("status classifies fleet leases from their heartbeat", async (t) => {
  const nowUnix = Math.floor(Date.now() / 1000);
  const { module, host } = await startServer(t, LOCAL_ENV, undefined, ({ outputDir }) => {
    const leaseDir = path.join(outputDir, "_fleet", "leases", "nlwiki");
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(path.join(leaseDir, "owner.json"), JSON.stringify({
      schema_version: 1,
      worker_id: "medium-1",
      lease_id: "a".repeat(64),
      claimed_at_unix: nowUnix - 20,
      heartbeat_at_unix: nowUnix - 5,
      lease_timeout_secs: 60,
      task: {
        schema_version: 1,
        queue_algorithm_version: "fleet-queue-v2",
        task_id: "task-nlwiki",
        wiki: "nlwiki",
        snapshot: "2026-08",
        resource_class: "medium_large",
        attempt: 0,
      },
    }));
  });
  const response = await invoke(module, { url: "/api/status", headers: { host } });
  const body = JSON.parse(response.text());
  assert.equal(body.fleet.counts.running, 1);
  assert.equal(body.fleet.counts.stalled, 0);
  assert.equal(body.fleet.work[0].wiki, "nlwiki");
  assert.equal(body.fleet.work[0].state, "running");
  assert.equal(body.fleet.work[0].workerId, "medium-1");
});

test("admin rejects processing a wiki missing from the lifecycle before spawning", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: { datasets: {} },
    wikis: {
      nlwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        freshness_sla_days: 40,
        retention: {
          source_recoverability: "redownloadable",
          history_input: "purge_after_ready",
          patrol_source: "purge_after_ready",
          computed_rollback_generations: 1,
        },
      },
    },
  };
  const { module, host } = await startServer(t, LOCAL_ENV, lifecycle);
  const response = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: { host, "content-type": "application/json" },
    body: JSON.stringify({ wiki: "dewiki", version: "2026-08" }),
  });
  assert.equal(response.statusCode, 409);
  const body = JSON.parse(response.text());
  assert.equal(body.lifecycleRequired, true);
  assert.match(body.error, /dewiki is not registered/);
});

test("admin can durably register dewiki for private qualification and start it", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {
      datasets: {
        page_weekly_edits: {wikis: ["nlwiki"], minimum_rows_per_wiki: 1},
      },
    },
    wikis: {
      nlwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        freshness_sla_days: 40,
        retention: {
          source_recoverability: "redownloadable",
          history_input: "purge_after_ready",
          patrol_source: "purge_after_ready",
          computed_rollback_generations: 1,
        },
      },
    },
  };
  const {module, host, tempRoot} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_BIN: "/usr/bin/true",
  }, lifecycle);
  const registered = await invoke(module, {
    method: "POST",
    url: "/api/register-wiki",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "dewiki", mode: "qualification", resourceClass: "medium_large"}),
  });
  assert.equal(registered.statusCode, 201);
  const registration = JSON.parse(registered.text());
  assert.equal(registration.lifecycle.publication, "hidden");
  assert.equal(registration.lifecycle.refresh, "qualification");
  const persisted = JSON.parse(fs.readFileSync(path.join(tempRoot, "wiki-lifecycle.json"), "utf8"));
  assert.equal(persisted.wikis.dewiki.refresh, "qualification");
  assert.deepEqual(persisted.publication_contract.datasets.page_weekly_edits.wikis, ["nlwiki"]);

  const started = await invoke(module, {
    method: "POST",
    url: "/api/qualify",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "dewiki", version: "2026-08"}),
  });
  assert.equal(started.statusCode, 200);
  assert.match(JSON.parse(started.text()).command, /qualify-wiki dewiki/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const status = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.equal(status.wikiStates.dewiki.refresh, "qualification");
  assert.equal(status.wikiJobs.dewiki.state, "succeeded");
});

test("one generic onboarding transaction registers and queues any supported project", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {
      datasets: {page_weekly_edits: {wikis: ["nlwiki"], minimum_rows_per_wiki: 1}},
    },
    wikis: {nlwiki: {refresh: "manual", publication: "published", provenance: "toolforge"}},
  };
  const {module, host, tempRoot, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);

  for (const [wiki, mode, expectedAction] of [
    ["frwikiquote", "qualification", "qualify"],
    ["kowiki", "manual", "run"],
    ["hiwiki", "scheduled", "run"],
  ]) {
    const response = await invoke(module, {
      method: "POST",
      url: "/api/onboard-wiki",
      headers: {host, "content-type": "application/json"},
      body: JSON.stringify({wiki, mode, resourceClass: "medium_large", version: "2026-08"}),
    });
    assert.equal(response.statusCode, 202);
    const body = JSON.parse(response.text());
    assert.equal(body.registered, true);
    assert.equal(body.queued, true);
    assert.equal(body.nextAction, expectedAction);
    assert.equal(body.operation.action, expectedAction);
    assert.equal(body.operation.wiki, wiki);
  }

  const persisted = JSON.parse(fs.readFileSync(path.join(tempRoot, "wiki-lifecycle.json"), "utf8"));
  assert.equal(persisted.wikis.frwikiquote.refresh, "qualification");
  assert.equal(persisted.wikis.kowiki.refresh, "manual");
  assert.equal(persisted.wikis.hiwiki.refresh, "scheduled");
  assert.deepEqual(persisted.publication_contract.datasets.page_weekly_edits.wikis, ["hiwiki", "kowiki", "nlwiki"]);
  assert.equal(fs.readdirSync(path.join(outputDir, "_admin", "operations", "queued")).length, 3);

  // A private test only reads the registry; a promotion rewrites it.
  const onboardWhile = async (action, wiki) => {
    const file = path.join(outputDir, "_admin", "operations", "running", "other.json");
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1, requestId: "other", action, wiki: "svwiki", state: "running", heartbeatAt: new Date().toISOString(),
    }));
    return (await invoke(module, {
      method: "POST",
      url: "/api/onboard-wiki",
      headers: {host, "content-type": "application/json"},
      body: JSON.stringify({wiki, mode: "qualification", resourceClass: "small", version: "2026-08"}),
    })).statusCode;
  };
  assert.equal(await onboardWhile("promote-qualification", "bnwikiquote"), 409);
  assert.equal(await onboardWhile("qualify", "bnwikiquote"), 202);
});

test("top-50 onboarding registers hidden candidates and starts one bounded qualification campaign", async (t) => {
  const lifecycle = JSON.parse(fs.readFileSync(path.join(__dirname, "../config/wiki-lifecycle.json"), "utf8"));
  const ranking = JSON.parse(fs.readFileSync(path.join(__dirname, "src/top-wikipedias.json"), "utf8"));
  const {module, host, tempRoot, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  const before = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());

  assert.equal(before.top50Onboarding.total, 50);
  assert.equal(before.top50Onboarding.unregistered, 36);
  assert.equal(before.top50Onboarding.published, 14);

  const started = await invoke(module, {
    method: "POST",
    url: "/api/onboard-top50",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({lifecycleRevision: before.lifecycleRevision}),
  });
  assert.equal(started.statusCode, 202);
  const body = JSON.parse(started.text());
  assert.equal(body.registered.length, 36);
  assert.deepEqual(body.next, {wiki: "cebwiki", rank: 2});
  assert.equal(body.operation.action, "qualify");
  assert.equal(body.operation.top50Campaign, true);
  assert.equal(body.operation.version, null, "the worker resolves its latest completed snapshot");

  const persisted = JSON.parse(fs.readFileSync(path.join(tempRoot, "wiki-lifecycle.json"), "utf8"));
  for (const edition of ranking.editions) {
    const wiki = `${edition.code.replaceAll("-", "_")}wiki`;
    assert.ok(persisted.wikis[wiki], `${wiki} is registered`);
    if (!lifecycle.wikis[wiki]) {
      assert.deepEqual(
        {publication: persisted.wikis[wiki].publication, refresh: persisted.wikis[wiki].refresh},
        {publication: "hidden", refresh: "qualification"},
      );
    }
  }
  assert.equal(fs.readdirSync(path.join(outputDir, "_admin", "operations", "queued")).length, 1);

  const after = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  const blocked = await invoke(module, {
    method: "POST",
    url: "/api/onboard-top50",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({lifecycleRevision: after.lifecycleRevision}),
  });
  assert.equal(blocked.statusCode, 409);
  assert.match(JSON.parse(blocked.text()).error, /one edition at a time/);
  assert.equal(fs.readdirSync(path.join(outputDir, "_admin", "operations", "queued")).length, 1);
});

test("operators can pause, resume, and configure lifecycle with revision protection", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {
      page_weekly_edits: {wikis: ["nlwiki"], minimum_rows_per_wiki: 30000000},
      patrol: {wikis: ["nlwiki"], minimum_rows_per_wiki: 5000},
    }},
    wikis: {
      nlwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        freshness_sla_days: 10,
        fleet_resource_class: "small",
      },
    },
  };
  const {module, host, outputDir, tempRoot} = await startServer(t, LOCAL_ENV, lifecycle);
  const initial = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.match(initial.lifecycleRevision, /^[a-f0-9]{64}$/);

  const paused = await invoke(module, {
    method: "POST",
    url: "/api/update-lifecycle",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({
      wiki: "nlwiki",
      operation: "pause",
      lifecycleRevision: initial.lifecycleRevision,
    }),
  });
  assert.equal(paused.statusCode, 200, paused.text());
  const pausedBody = JSON.parse(paused.text());
  assert.equal(pausedBody.lifecycle.refresh, "paused");

  const stale = await invoke(module, {
    method: "POST",
    url: "/api/update-lifecycle",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "nlwiki", operation: "resume", lifecycleRevision: initial.lifecycleRevision}),
  });
  assert.equal(stale.statusCode, 409);
  assert.match(JSON.parse(stale.text()).error, /changed since/);

  const configured = await invoke(module, {
    method: "POST",
    url: "/api/update-lifecycle",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({
      wiki: "nlwiki",
      operation: "configure",
      resourceClass: "medium_large",
      freshnessSlaDays: 21,
      minimumRowsByDataset: {page_weekly_edits: 18000000},
      lifecycleRevision: pausedBody.lifecycleRevision,
    }),
  });
  assert.equal(configured.statusCode, 200, configured.text());
  const configuredBody = JSON.parse(configured.text());
  assert.equal(configuredBody.lifecycle.fleet_resource_class, "medium_large");
  assert.equal(configuredBody.lifecycle.freshness_sla_days, 21);
  assert.equal(configuredBody.lifecycleRevision.length, 64);
  const configuredRegistry = JSON.parse(fs.readFileSync(path.join(tempRoot, "wiki-lifecycle.json"), "utf8"));
  assert.equal(configuredRegistry.publication_contract.datasets.page_weekly_edits.minimum_rows_by_wiki.nlwiki, 18000000);

  const resumed = await invoke(module, {
    method: "POST",
    url: "/api/update-lifecycle",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({
      wiki: "nlwiki",
      operation: "resume",
      refresh: "scheduled",
      lifecycleRevision: configuredBody.lifecycleRevision,
    }),
  });
  assert.equal(resumed.statusCode, 200, resumed.text());
  assert.equal(JSON.parse(resumed.text()).lifecycle.refresh, "scheduled");
  const auditDir = path.join(outputDir, "_admin", "lifecycle-audit");
  assert.equal(fs.readdirSync(auditDir).length, 6);
});

test("isolated qualification promotion is queued with exact candidate and lifecycle identities", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {
      page_weekly_edits: {coverage: "all_published", minimum_rows_per_wiki: 30000000},
    }},
    wikis: {
      dewiki: {
        refresh: "qualification",
        publication: "hidden",
        provenance: "toolforge-admin:Alice",
        fleet_resource_class: "medium_large",
      },
    },
  };
  const {module, host, outputDir, qualificationRoot} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle, ({qualificationRoot: fixtureRoot}) => {
    const candidate = path.join(
      fixtureRoot,
      "dewiki",
      "qualification-1",
      "output",
      "_qualifications",
      "dewiki",
      "2026-08",
      "qualification-1",
    );
    fs.mkdirSync(candidate, {recursive: true});
    fs.writeFileSync(path.join(candidate, "qualification.json"), JSON.stringify({
      schema_version: 2,
      publication_eligible: false,
      wiki: "dewiki",
      snapshot: "2026-08",
      run_id: "qualification-1",
      qualified_at_unix: 1_788_000_000,
      cutoff_date: "2026-08",
      workload_profile: {resource_class: "medium_large"},
      artifacts: [{path: "dewiki/gdp.parquet"}],
    }));
  });
  const status = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.equal(status.qualifications.dewiki[0].structurallyValid, true);
  assert.equal(status.qualifications.dewiki[0].source, "isolated");
  const invalidFloor = await invoke(module, {
    method: "POST",
    url: "/api/promote-qualification",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({
      wiki: "dewiki",
      version: "2026-08",
      qualificationRunId: "qualification-1",
      refresh: "scheduled",
      minimumRowsByDataset: {missing: 100},
      lifecycleRevision: status.lifecycleRevision,
    }),
  });
  assert.equal(invalidFloor.statusCode, 409);
  assert.match(JSON.parse(invalidFloor.text()).error, /Unknown publication dataset/);
  const response = await invoke(module, {
    method: "POST",
    url: "/api/promote-qualification",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({
      wiki: "dewiki",
      version: "2026-08",
      qualificationRunId: "qualification-1",
      refresh: "scheduled",
      freshnessSlaDays: 14,
      resourceClass: "medium_large",
      minimumRowsByDataset: {page_weekly_edits: 18000000},
      lifecycleRevision: status.lifecycleRevision,
    }),
  });
  assert.equal(response.statusCode, 202, response.text());
  const body = JSON.parse(response.text());
  assert.equal(body.operation.qualificationRunId, "qualification-1");
  assert.equal(body.operation.qualificationSource, "isolated");
  assert.equal(body.operation.qualificationReceiptSha256, status.qualifications.dewiki[0].receiptSha256);
  assert.equal(body.operation.lifecycleMutation.action, "promote");
  assert.deepEqual(body.operation.lifecycleMutation.minimumRowsByDataset, {page_weekly_edits: 18000000});
  assert.equal(body.operation.lifecycleRevision, status.lifecycleRevision);
  const auditDir = path.join(outputDir, "_admin", "lifecycle-audit");
  const audit = JSON.parse(fs.readFileSync(path.join(auditDir, fs.readdirSync(auditDir)[0]), "utf8"));
  assert.equal(audit.qualification.source, "isolated");
  assert.equal(audit.qualification.receiptSha256, body.operation.qualificationReceiptSha256);
  assert.equal(fs.readdirSync(auditDir).length, 1);
});

test("candidate retirement and isolated rebuild require exact identities", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      nlwiki: {
        refresh: "manual",
        publication: "published",
        provenance: "toolforge",
        fleet_resource_class: "small",
      },
    },
  };
  const {module, host} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  const invalid = await invoke(module, {
    method: "POST",
    url: "/api/retire-candidate",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "nlwiki"}),
  });
  assert.equal(invalid.statusCode, 400);

  const rebuild = await invoke(module, {
    method: "POST",
    url: "/api/rebuild-candidate",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "nlwiki", version: "2026-08", candidateRunId: "ready-1"}),
  });
  assert.equal(rebuild.statusCode, 202, rebuild.text());
  const operation = JSON.parse(rebuild.text()).operation;
  assert.equal(operation.action, "rebuild-candidate");
  assert.equal(operation.version, "2026-08");
});

test("isolated run requests require and retain an exact snapshot", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      enwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        fleet_resource_class: "isolated",
        freshness_sla_days: 40,
      },
    },
  };
  const {module, host} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  const unpinned = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "enwiki"}),
  });
  assert.equal(unpinned.statusCode, 400);
  assert.match(JSON.parse(unpinned.text()).error, /requires an exact snapshot/);

  const pinned = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "enwiki", version: "2026-11"}),
  });
  assert.equal(pinned.statusCode, 202, pinned.text());
  assert.equal(JSON.parse(pinned.text()).operation.version, "2026-11");
});

test("publication compatibility repair rebuilds snapshot laggards and every named identity outlier", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      afwiki: {publication: "published", refresh: "scheduled", provenance: "toolforge", freshness_sla_days: 40},
      frwiki: {publication: "published", refresh: "scheduled", provenance: "toolforge", freshness_sla_days: 40},
      nlwiki: {publication: "published", refresh: "scheduled", provenance: "toolforge", freshness_sla_days: 40},
    },
  };
  const {module, host, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  fs.mkdirSync(path.join(outputDir, "_admin"), {recursive: true});
  fs.writeFileSync(path.join(outputDir, "_admin", "publication-preflight.json"), JSON.stringify({
    schema_version: 1,
    blockers: ["gdp candidates have incompatible merge schemas or algorithm versions between afwiki and frwiki"],
    wikis: [
      {wiki: "afwiki", candidate_snapshot: "2026-08"},
      {wiki: "frwiki", candidate_snapshot: "2026-07"},
      {wiki: "nlwiki", candidate_snapshot: "2026-07"},
    ],
  }));

  const response = await invoke(module, {
    method: "POST",
    url: "/api/rebuild-compatibility-cohort",
    headers: {host, "content-type": "application/json"},
    body: "{}",
  });
  assert.equal(response.statusCode, 202, response.text());
  const queued = JSON.parse(response.text()).operation;
  assert.deepEqual(queued.compatibilityCohort, [
    {wiki: "afwiki", version: "2026-08"},
    {wiki: "frwiki", version: "2026-08"},
    {wiki: "nlwiki", version: "2026-08"},
  ]);
});

test("publication compatibility repair uses the newest scheduled preflight", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      afwiki: {publication: "published", refresh: "scheduled", provenance: "toolforge", freshness_sla_days: 40},
      dewiki: {publication: "published", refresh: "scheduled", provenance: "toolforge", freshness_sla_days: 40},
    },
  };
  const {module, host, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  fs.mkdirSync(path.join(outputDir, "_admin"), {recursive: true});
  fs.writeFileSync(path.join(outputDir, "_admin", "publication-preflight.json"), JSON.stringify({
    schema_version: 1,
    generated_at_unix: 1,
    blockers: [],
    wikis: [],
  }));
  fs.mkdirSync(path.join(outputDir, "logs", "publication"), {recursive: true});
  fs.writeFileSync(path.join(outputDir, "logs", "publication", "scheduled.preflight.json"), JSON.stringify({
    schema_version: 1,
    generated_at_unix: 2,
    blockers: ["gdp candidates have incompatible merge schemas or algorithm versions between afwiki and dewiki"],
    wikis: [
      {wiki: "afwiki", candidate_snapshot: "2026-08"},
      {wiki: "dewiki", candidate_snapshot: "2026-08"},
    ],
  }));

  const response = await invoke(module, {
    method: "POST",
    url: "/api/rebuild-compatibility-cohort",
    headers: {host, "content-type": "application/json"},
    body: "{}",
  });
  assert.equal(response.statusCode, 202, response.text());
  assert.deepEqual(JSON.parse(response.text()).operation.compatibilityCohort, [
    {wiki: "afwiki", version: "2026-08"},
    {wiki: "dewiki", version: "2026-08"},
  ]);
});

test("production execution mode queues heavy work and supports cancellation", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      nlwiki: {
        refresh: "manual",
        publication: "published",
        provenance: "toolforge",
      },
    },
  };
  const {module, host, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle);
  const queued = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "nlwiki", version: "2026-08"}),
  });
  assert.equal(queued.statusCode, 202);
  const queuedBody = JSON.parse(queued.text());
  assert.equal(queuedBody.queued, true);
  const queuedPath = path.join(
    outputDir,
    "_admin",
    "operations",
    "queued",
    `${queuedBody.requestId}.json`,
  );
  assert.equal(fs.existsSync(queuedPath), true);

  const status = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.equal(status.executionMode, "queue");
  assert.equal(status.adminOperations.counts.queued, 1);
  assert.equal(status.adminOperations.queued[0].wiki, "nlwiki");
  assert.equal(status.adminOperations.queued[0].queuePosition, 1);
  assert.match(status.adminOperations.queued[0].earliestDispatchAt, /Z$/);
  assert.deepEqual(status.adminOperations.dispatcher.minuteSlotsUtc, [3, 13, 23, 33, 43, 53]);

  const duplicate = await invoke(module, {
    method: "POST",
    url: "/api/compute",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "nlwiki"}),
  });
  assert.equal(duplicate.statusCode, 409);
  assert.match(JSON.parse(duplicate.text()).error, /already has run queued/);

  const cancelled = await invoke(module, {
    method: "POST",
    url: "/api/cancel",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({requestId: queuedBody.requestId}),
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(JSON.parse(cancelled.text()).cancelled, true);
  assert.equal(fs.existsSync(queuedPath), false);
});

test("an old failed publication does not block publishing for good", async (t) => {
  const {module, host} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, undefined, ({outputDir}) => {
    const history = path.join(outputDir, "_admin", "operations", "history");
    const logPath = path.join(outputDir, "_admin", "operations", "logs", "admin-old-publish.log");
    fs.mkdirSync(history, {recursive: true});
    fs.mkdirSync(path.dirname(logPath), {recursive: true});
    fs.writeFileSync(logPath, "Error: publication preflight is blocked");
    fs.writeFileSync(path.join(history, "1-admin-old-publish.json"), JSON.stringify({
      schemaVersion: 1, requestId: "admin-old-publish", runId: "admin-old-publish", action: "publish",
      wiki: null, version: null, state: "failed", exitCode: 1, requestedAt: "2026-09-07T08:33:06Z",
      updatedAt: "2026-09-07T08:34:06Z", finishedAt: "2026-09-07T08:34:06Z", logPath,
    }));
  });
  const accepted = await invoke(module, {
    method: "POST", url: "/api/publish",
    headers: {host, "content-type": "application/json"}, body: "{}",
  });
  assert.equal(accepted.statusCode, 202, accepted.text());
  assert.equal(JSON.parse(accepted.text()).operation.supersedesFailedRequestId, null);
});

test("non-retryable failures require explicit remediation acknowledgement", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      dewiki: {
        refresh: "qualification",
        publication: "hidden",
        provenance: "toolforge",
      },
    },
  };
  const failedRequestId = "admin-failed-dewiki-qualify";
  const {module, host, outputDir, tempRoot} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
  }, lifecycle, ({dataDir, outputDir: fixtureOutput}) => {
    const history = path.join(fixtureOutput, "_admin", "operations", "history");
    const logs = path.join(fixtureOutput, "_admin", "operations", "logs");
    fs.mkdirSync(history, {recursive: true});
    fs.mkdirSync(logs, {recursive: true});
    const logPath = path.join(logs, `${failedRequestId}.log`);
    fs.writeFileSync(logPath, [
      'run_id=test INFO selected completed Wikimedia snapshot version="2026-07" lag_months=2',
      'run_id=test INFO starting stage stage="compute" wiki="dewiki"',
      "Error: editor identity is unavailable: rows without event_user_id require event_user_text",
    ].join("\n"));
    fs.writeFileSync(path.join(history, `1-${failedRequestId}.json`), JSON.stringify({
      schemaVersion: 1,
      requestId: failedRequestId,
      runId: failedRequestId,
      action: "qualify",
      wiki: "dewiki",
      version: null,
      state: "failed",
      exitCode: 1,
      requestedAt: "2026-09-01T00:00:00Z",
      updatedAt: "2026-09-01T00:01:00Z",
      finishedAt: "2026-09-01T00:01:00Z",
      logPath,
    }));
    const planDir = path.join(dataDir, "snapshots", "dewiki", "2026-07");
    fs.mkdirSync(planDir, {recursive: true});
    fs.writeFileSync(
      path.join(planDir, "source-plan.json"),
      JSON.stringify({wiki: "dewiki", snapshot: "2026-07", sources: []}),
    );
  });

  const blocked = await invoke(module, {
    method: "POST",
    url: "/api/qualify",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "dewiki"}),
  });
  assert.equal(blocked.statusCode, 409);
  assert.match(JSON.parse(blocked.text()).error, /will not repeat unchanged work/);

  const acknowledged = await invoke(module, {
    method: "POST",
    url: "/api/qualify",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "dewiki", acknowledgeBlockedRetry: true}),
  });
  assert.equal(acknowledged.statusCode, 202);
  const body = JSON.parse(acknowledged.text());
  assert.equal(body.operation.blockedRetryAcknowledged, true);
  assert.equal(body.operation.supersedesFailedRequestId, failedRequestId);
  assert.equal(
    fs.existsSync(path.join(outputDir, "_admin", "operations", "queued", `${body.requestId}.json`)),
    true,
  );

  const cancelled = await invoke(module, {
    method: "POST",
    url: "/api/cancel",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({requestId: body.requestId}),
  });
  assert.equal(cancelled.statusCode, 200);
  const rolloverPlanDir = path.join(tempRoot, "data", "snapshots", "dewiki", "2026-08");
  fs.mkdirSync(rolloverPlanDir, {recursive: true});
  fs.writeFileSync(
    path.join(rolloverPlanDir, "source-plan.json"),
    JSON.stringify({wiki: "dewiki", snapshot: "2026-08", sources: []}),
  );

  const rollover = await invoke(module, {
    method: "POST",
    url: "/api/qualify",
    headers: {host, "content-type": "application/json"},
    body: JSON.stringify({wiki: "dewiki"}),
  });
  assert.equal(rollover.statusCode, 202, rollover.text());
  assert.equal(JSON.parse(rollover.text()).operation.blockedRetryAcknowledged, false);
});

test("stale operator work is explained as stalled and can be safely requeued", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {nlwiki: {refresh: "manual", publication: "published", provenance: "toolforge"}},
  };
  const requestId = "admin-stale-nlwiki-compute";
  const {module, host, outputDir} = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_ADMIN_EXECUTION_MODE: "queue",
    WIKI_ECON_ADMIN_OPERATION_STALE_SECS: "1",
  }, lifecycle, ({outputDir: fixtureOutput}) => {
    const running = path.join(fixtureOutput, "_admin", "operations", "running");
    const logs = path.join(fixtureOutput, "_admin", "operations", "logs");
    fs.mkdirSync(running, {recursive: true});
    fs.mkdirSync(logs, {recursive: true});
    const logPath = path.join(logs, `${requestId}.log`);
    fs.writeFileSync(logPath, [
      'run_id=test INFO starting stage stage="source_window" wiki="nlwiki"',
      'run_id=test INFO starting bounded source-window execution planned_sources=10 reused_sources=2 pending_sources=8',
      'run_id=test INFO committed ingest source source="source-1" rows=42',
    ].join("\n"));
    fs.writeFileSync(path.join(running, `${requestId}.json`), JSON.stringify({
      schemaVersion: 1,
      requestId,
      runId: requestId,
      action: "compute",
      wiki: "nlwiki",
      state: "running",
      retryCount: 0,
      startedAt: "2026-08-01T00:00:00Z",
      heartbeatAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-08-01T00:00:00Z",
      logPath,
    }));
  });

  const before = JSON.parse((await invoke(module, {url: "/api/status", headers: {host}})).text());
  assert.equal(before.adminOperations.running[0].state, "stalled");
  assert.equal(before.adminOperations.running[0].stage, "source_window");
  assert.equal(before.adminOperations.running[0].progress.completedSources, 3);
  assert.equal(before.adminOperations.running[0].progress.totalSources, 10);

  const recovered = await invoke(module, {
    method: "POST",
    url: "/api/recover-admin",
    headers: {host, "content-type": "application/json"},
    body: "{}",
  });
  assert.equal(recovered.statusCode, 200);
  assert.deepEqual(JSON.parse(recovered.text()).recovered, [requestId]);
  assert.equal(fs.existsSync(path.join(outputDir, "_admin", "operations", "queued", `${requestId}.json`)), true);
});

test("admin dispatcher claims and completes one queued operation", async (t) => {
  const operationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-dispatcher-test-"));
  t.after(() => fs.rmSync(operationRoot, {recursive: true, force: true}));
  const queuedDir = path.join(operationRoot, "queued");
  fs.mkdirSync(queuedDir, {recursive: true});
  const request = {
    schemaVersion: 1,
    requestId: "admin-test-nlwiki-fetch",
    runId: "admin-test-nlwiki-fetch",
    action: "fetch",
    wiki: "nlwiki",
    version: "2026-08",
    requestedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: "queued",
  };
  fs.writeFileSync(path.join(queuedDir, `${request.requestId}.json`), JSON.stringify(request));
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  delete require.cache[dispatcherPath];
  const previousRoot = process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  const previousBin = process.env.WIKI_ECON_BIN;
  process.env.WIKI_ECON_ADMIN_OPERATION_DIR = operationRoot;
  process.env.WIKI_ECON_BIN = "/usr/bin/true";
  const dispatcher = require(dispatcherPath);
  const dispatched = await dispatcher.run();
  assert.equal(dispatched[0].state, "dispatched");
  assert.equal(dispatched[0].workerResourceClass, "medium_large");
  const completed = await dispatcher.runWorker("medium_large");
  if (previousRoot == null) delete process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  else process.env.WIKI_ECON_ADMIN_OPERATION_DIR = previousRoot;
  if (previousBin == null) delete process.env.WIKI_ECON_BIN;
  else process.env.WIKI_ECON_BIN = previousBin;
  delete require.cache[dispatcherPath];
  assert.equal(completed.state, "succeeded");
  assert.equal(fs.readdirSync(path.join(operationRoot, "queued")).length, 0);
  assert.equal(fs.readdirSync(path.join(operationRoot, "running")).length, 0);
  assert.equal(fs.readdirSync(path.join(operationRoot, "history")).length, 1);
});

test("stale worker recovery preserves the routed class and stable run identity", (t) => {
  const operationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-worker-recovery-"));
  t.after(() => fs.rmSync(operationRoot, {recursive: true, force: true}));
  const running = path.join(operationRoot, "running");
  fs.mkdirSync(running, {recursive: true});
  const request = {
    schemaVersion: 1,
    requestId: "admin-recover-frwiki",
    runId: "admin-recover-frwiki",
    action: "run",
    wiki: "frwiki",
    workerResourceClass: "medium_large",
    state: "running",
    startedAt: "2020-01-01T00:00:00Z",
    heartbeatAt: "2020-01-01T00:00:00Z",
    retryCount: 0,
  };
  fs.writeFileSync(path.join(running, `${request.requestId}.json`), JSON.stringify(request));
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  const previousRoot = process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  process.env.WIKI_ECON_ADMIN_OPERATION_DIR = operationRoot;
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);
  assert.deepEqual(dispatcher.recoverStaleOperations(), [request.requestId]);
  const recovered = JSON.parse(fs.readFileSync(
    path.join(operationRoot, "dispatched", "medium_large", `${request.requestId}.json`),
    "utf8",
  ));
  if (previousRoot == null) delete process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  else process.env.WIKI_ECON_ADMIN_OPERATION_DIR = previousRoot;
  delete require.cache[dispatcherPath];
  assert.equal(recovered.state, "dispatched");
  assert.equal(recovered.runId, request.runId);
  assert.equal(recovered.retryCount, 1);
});

test("admin dispatcher patrol actions always fetch before compute", () => {
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);

  const refresh = dispatcher.commandFor({
    action: "patrol-compute",
    wiki: "nlwiki",
    runId: "admin-patrol-refresh",
  });
  const rebuild = dispatcher.commandFor({
    action: "patrol-rebuild",
    wiki: "nlwiki",
    runId: "admin-patrol-rebuild",
  });

  assert.deepEqual(refresh.args.slice(-2), ["patrol-refresh", "nlwiki"]);
  assert.deepEqual(rebuild.args.slice(-3), ["patrol-refresh", "nlwiki", "--rebuild"]);
});

test("admin history fetch uses bounded transactional source preparation", () => {
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);
  const command = dispatcher.commandFor({
    action: "fetch",
    wiki: "frwiki",
    version: "2026-08",
    runId: "admin-frwiki-source-window",
  });

  assert.ok(command.args.includes("prepare-source"));
  assert.deepEqual(command.args.slice(-2), ["--source-window-size", "1"]);
  assert.equal(command.args.includes("fetch"), false);
});

test("admin dispatcher maps fail-closed operational controls to typed commands", () => {
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);
  const taskId = "a".repeat(64);

  const preflight = dispatcher.commandFor({action: "publication-preflight", runId: "preflight-1"});
  assert.ok(preflight.args.includes("publication-preflight"));
  assert.ok(preflight.args.includes("--report"));
  const audit = dispatcher.commandFor({action: "publication-recovery-audit", runId: "audit-1"});
  assert.ok(audit.args.includes("publication-recovery-audit"));
  const retry = dispatcher.commandFor({action: "quarantine-retry", wiki: "nlwiki", taskId, runId: "retry-1"});
  assert.deepEqual(retry.args.slice(-4), ["--wiki", "nlwiki", "--task-id", taskId]);
  const scrub = dispatcher.commandFor({action: "artifact-scrub", runId: "scrub-1"});
  assert.match(scrub.args[0], /run-artifact-scrub\.sh$/);
  const promote = dispatcher.commandFor({
    action: "promote-qualification",
    wiki: "dewiki",
    version: "2026-08",
    qualificationRunId: "qualification-1",
    qualificationReceiptSha256: "a".repeat(64),
    runId: "promote-1",
  });
  assert.deepEqual(
    promote.args.slice(-9),
    ["dewiki", "--version", "2026-08", "--qualification-run-id", "qualification-1", "--qualification-sha256", "a".repeat(64), "--lifecycle", promote.args.at(-1)],
  );
  const isolatedPromote = dispatcher.commandFor({
    action: "promote-qualification",
    wiki: "dewiki",
    version: "2026-08",
    qualificationRunId: "qualification-1",
    qualificationSource: "isolated",
    qualificationReceiptSha256: "b".repeat(64),
    runId: "promote-isolated-1",
  });
  assert.deepEqual(isolatedPromote.args.slice(-2), [
    "--qualification-root",
    process.env.WIKI_ECON_QUALIFICATION_ROOT || path.resolve(__dirname, "../capacity/qualifications"),
  ]);
  assert.throws(() => dispatcher.validateRequest({
    schemaVersion: 1,
    requestId: "promote-invalid-source",
    action: "promote-qualification",
    wiki: "dewiki",
    version: "2026-08",
    qualificationRunId: "qualification-1",
    qualificationSource: "unexpected",
    qualificationReceiptSha256: "c".repeat(64),
    lifecycleMutation: {action: "promote", wiki: "dewiki"},
    lifecycleRevision: "a".repeat(64),
  }), /invalid source root/);
  assert.throws(() => dispatcher.validateRequest({
    schemaVersion: 1,
    requestId: "promote-isolated-without-digest",
    action: "promote-qualification",
    wiki: "dewiki",
    version: "2026-08",
    qualificationRunId: "qualification-1",
    qualificationSource: "isolated",
    lifecycleMutation: {action: "promote", wiki: "dewiki"},
    lifecycleRevision: "a".repeat(64),
  }), /bound to its receipt digest/);
  const retire = dispatcher.commandFor({
    action: "retire-candidate",
    wiki: "dewiki",
    version: "2026-08",
    candidateRunId: "candidate-1",
    requestedBy: "Alice",
    runId: "retire-1",
  });
  assert.ok(retire.args.includes("retire-candidate"));
  assert.ok(retire.args.includes("candidate-1"));
  const rebuild = dispatcher.commandFor({
    action: "rebuild-candidate",
    wiki: "dewiki",
    version: "2026-08",
    runId: "rebuild-1",
  });
  assert.ok(rebuild.args.includes("--rebuild"));
});

test("admin dispatcher commits lifecycle only after qualification promotion succeeds", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-promotion-test-"));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const operationRoot = path.join(root, "operations");
  const outputDir = path.join(root, "output");
  const lifecyclePath = path.join(root, "wiki-lifecycle.json");
  const queuedDir = path.join(operationRoot, "queued");
  fs.mkdirSync(queuedDir, {recursive: true});
  fs.mkdirSync(outputDir, {recursive: true});
  const lifecycle = {
    schema_version: 1,
    publication_contract: {datasets: {
      page_weekly_edits: {wikis: ["nlwiki"], minimum_rows_per_wiki: 30000000},
      patrol: {wikis: ["nlwiki"], minimum_rows_per_wiki: 1},
    }},
    wikis: {
      dewiki: {publication: "hidden", refresh: "qualification", provenance: "qualification", fleet_resource_class: "medium_large"},
      nlwiki: {publication: "published", refresh: "manual", provenance: "toolforge"},
    },
  };
  fs.writeFileSync(lifecyclePath, JSON.stringify(lifecycle));
  const {registryRevision} = require("./admin-lifecycle.cjs");
  const request = {
    schemaVersion: 1,
    requestId: "admin-promote-dewiki",
    runId: "admin-promote-dewiki",
    action: "promote-qualification",
    wiki: "dewiki",
    version: "2026-08",
    qualificationRunId: "qualification-1",
    lifecycleMutation: {
      action: "promote",
      wiki: "dewiki",
      refresh: "scheduled",
      resourceClass: "medium_large",
      freshnessSlaDays: 14,
      minimumRowsByDataset: {page_weekly_edits: 18000000},
    },
    lifecycleRevision: registryRevision(lifecycle),
    requestedBy: "Alice",
    requestedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: "queued",
  };
  fs.writeFileSync(path.join(queuedDir, `${request.requestId}.json`), JSON.stringify(request));

  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  const previous = Object.fromEntries([
    "WIKI_ECON_ADMIN_OPERATION_DIR",
    "WIKI_ECON_OUTPUT_DIR",
    "WIKI_ECON_WIKI_LIFECYCLE_FILE",
    "WIKI_ECON_BIN",
  ].map((key) => [key, process.env[key]]));
  process.env.WIKI_ECON_ADMIN_OPERATION_DIR = operationRoot;
  process.env.WIKI_ECON_OUTPUT_DIR = outputDir;
  process.env.WIKI_ECON_WIKI_LIFECYCLE_FILE = lifecyclePath;
  process.env.WIKI_ECON_BIN = "/usr/bin/true";
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);
  const dispatched = await dispatcher.run();
  assert.equal(dispatched[0].priority, 2);
  const completed = await dispatcher.runWorker("small");
  for (const [key, value] of Object.entries(previous)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  delete require.cache[dispatcherPath];

  assert.equal(completed.state, "succeeded");
  const updated = JSON.parse(fs.readFileSync(lifecyclePath, "utf8"));
  assert.equal(updated.wikis.dewiki.publication, "published");
  assert.equal(updated.wikis.dewiki.refresh, "scheduled");
  assert.equal(updated.wikis.dewiki.freshness_sla_days, 14);
  assert.equal(updated.publication_contract.datasets.page_weekly_edits.minimum_rows_by_wiki.dewiki, 18000000);
  assert.deepEqual(updated.publication_contract.datasets.page_weekly_edits.wikis, ["dewiki", "nlwiki"]);
  assert.deepEqual(updated.publication_contract.datasets.patrol.wikis, ["dewiki", "nlwiki"]);
  assert.equal(fs.readdirSync(path.join(outputDir, "_admin", "lifecycle-audit")).length, 3);
});

test("admin dispatcher records upstream dump waits without reporting a pipeline defect", async (t) => {
  const operationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wiki-econ-admin-waiting-test-"));
  t.after(() => fs.rmSync(operationRoot, {recursive: true, force: true}));
  const queuedDir = path.join(operationRoot, "queued");
  fs.mkdirSync(queuedDir, {recursive: true});
  const binary = path.join(operationRoot, "waiting-bin.sh");
  fs.writeFileSync(binary, "#!/bin/sh\necho 'Error: UPSTREAM_WAITING: Wikimedia logging dump 20260901 for dewiki/2026-08 is not complete (recombined=waiting, split=waiting); validated history transactions remain reusable' >&2\nexit 75\n");
  fs.chmodSync(binary, 0o755);
  const request = {
    schemaVersion: 1,
    requestId: "admin-test-dewiki-qualify",
    runId: "admin-test-dewiki-qualify",
    action: "qualify",
    wiki: "dewiki",
    version: "2026-08",
    requestedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    state: "queued",
  };
  fs.writeFileSync(path.join(queuedDir, `${request.requestId}.json`), JSON.stringify(request));
  const dispatcherPath = require.resolve("../deploy/toolforge/admin-dispatcher.cjs");
  delete require.cache[dispatcherPath];
  const previousRoot = process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  const previousBin = process.env.WIKI_ECON_BIN;
  process.env.WIKI_ECON_ADMIN_OPERATION_DIR = operationRoot;
  process.env.WIKI_ECON_BIN = binary;
  const dispatcher = require(dispatcherPath);
  const dispatched = await dispatcher.run();
  assert.equal(dispatched[0].workerResourceClass, "medium_large");
  const completed = await dispatcher.runWorker("medium_large");
  if (previousRoot == null) delete process.env.WIKI_ECON_ADMIN_OPERATION_DIR;
  else process.env.WIKI_ECON_ADMIN_OPERATION_DIR = previousRoot;
  if (previousBin == null) delete process.env.WIKI_ECON_BIN;
  else process.env.WIKI_ECON_BIN = previousBin;
  delete require.cache[dispatcherPath];
  assert.equal(completed.state, "waiting_upstream");
  assert.equal(completed.exitCode, 75);
  assert.equal(completed.remediationCode, "upstream_logging_waiting");
  const deferredNames = fs.readdirSync(path.join(operationRoot, "queued"));
  assert.deepEqual(deferredNames, [`${request.requestId}.json`]);
  const deferred = JSON.parse(
    fs.readFileSync(path.join(operationRoot, "queued", deferredNames[0]), "utf8"),
  );
  assert.equal(deferred.state, "waiting_upstream");
  assert.equal(deferred.retryCount, 0);
  assert.equal(deferred.upstreamWaitCount, 1);
  assert.ok(Date.parse(deferred.notBefore) > Date.now());
  assert.equal(dispatcher.claimNextOperation(), null, "a deferred retry must not hot-loop");

  const unrelated = {
    ...request,
    requestId: "zz-admin-test-nlwiki-fetch",
    runId: "zz-admin-test-nlwiki-fetch",
    action: "fetch",
    wiki: "nlwiki",
    version: "2026-08",
  };
  fs.writeFileSync(
    path.join(operationRoot, "queued", `${unrelated.requestId}.json`),
    JSON.stringify(unrelated),
  );
  const unrelatedClaim = dispatcher.claimNextOperation();
  assert.equal(unrelatedClaim.request.requestId, unrelated.requestId);
});

test("admin prepare action is durable and never invokes the legacy publishing run command", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: { datasets: {} },
    wikis: {
      nlwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        freshness_sla_days: 40,
        retention: {
          source_recoverability: "redownloadable",
          history_input: "purge_after_ready",
          patrol_source: "purge_after_ready",
          computed_rollback_generations: 1,
        },
      },
    },
  };
  const { module, host, outputDir } = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_BIN: "/usr/bin/true",
  }, lifecycle);
  const started = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: { host, "content-type": "application/json" },
    body: JSON.stringify({ wiki: "nlwiki", version: "2026-08" }),
  });
  assert.equal(started.statusCode, 200);
  assert.match(JSON.parse(started.text()).command, /prepare-wiki nlwiki/);
  assert.doesNotMatch(JSON.parse(started.text()).command, /\srun nlwiki/);

  await new Promise((resolve) => setTimeout(resolve, 50));
  const status = JSON.parse((await invoke(module, { url: "/api/status", headers: { host } })).text());
  assert.equal(status.wikiJobs.nlwiki.state, "succeeded");
  assert.match(status.wikiJobs.nlwiki.runId, /^admin-/);
  const ledger = JSON.parse(fs.readFileSync(path.join(outputDir, "_admin", "job-history.json"), "utf8"));
  assert.equal(ledger.jobs[0].wiki, "nlwiki");
  assert.equal(ledger.jobs[0].state, "succeeded");
});

test("a failed spawn produces one durable terminal record", async (t) => {
  const lifecycle = {
    schema_version: 1,
    publication_contract: { datasets: {} },
    wikis: {
      nlwiki: {
        refresh: "scheduled",
        publication: "published",
        provenance: "toolforge",
        freshness_sla_days: 40,
      },
    },
  };
  const { module, host, outputDir } = await startServer(t, {
    ...LOCAL_ENV,
    WIKI_ECON_BIN: "/definitely/missing/wiki-econ-test-bin",
  }, lifecycle);
  const started = await invoke(module, {
    method: "POST",
    url: "/api/run",
    headers: { host, "content-type": "application/json" },
    body: JSON.stringify({ wiki: "nlwiki", version: "2026-08" }),
  });
  assert.equal(started.statusCode, 200);

  await new Promise((resolve) => setTimeout(resolve, 50));
  const status = JSON.parse((await invoke(module, { url: "/api/status", headers: { host } })).text());
  assert.equal(status.wikiJobs.nlwiki.state, "failed");
  assert.match(status.wikiJobs.nlwiki.log.join(""), /failed to start/);
  const ledger = JSON.parse(fs.readFileSync(path.join(outputDir, "_admin", "job-history.json"), "utf8"));
  assert.equal(ledger.jobs.filter((entry) => entry.runId === status.wikiJobs.nlwiki.runId).length, 1);
});

test("public freshness status is machine-readable without an admin session", async (t) => {
  const {module, host, outputDir} = await startServer(t, HOSTED_ENV, {
    schema_version: 1,
    publication_contract: {datasets: {}},
    wikis: {
      nlwiki: {
        publication: "published",
        refresh: "scheduled",
        freshness_sla_days: 10,
        provenance: "toolforge",
      },
    },
  });
  const now = new Date().toISOString();
  const previousMonth = new Date(now);
  previousMonth.setUTCDate(0);
  const snapshot = previousMonth.toISOString().slice(0, 7);
  const record = {
    schemaVersion: 2,
    state: "succeeded",
    exitCode: 0,
    runId: "healthy-run",
    startedAt: now,
    finishedAt: now,
    selectedSnapshot: snapshot,
    memoryPeakBytes: 2 * 1024 ** 3,
    memoryLimitBytes: 6 * 1024 ** 3,
    diskFreeBytes: 100 * 1024 ** 3,
    publication: {
      selectedSnapshots: {nlwiki: snapshot},
      cutoffDates: {nlwiki: now.slice(0, 7)},
      metrics: {patrol: {rows: 100}},
      patrolSources: {nlwiki: {patrol_events: 1000, rights_events: 10}},
      browserData: {generation: "a".repeat(64), partitions: 9, rows: 1000, bytes: 1000, largestPartitionBytes: 500},
    },
  };
  fs.writeFileSync(path.join(outputDir, ".refresh-status.json"), JSON.stringify(record), "utf8");

  const health = await invoke(module, {url: "/health/freshness.json", headers: {host}});
  assert.equal(health.statusCode, 200);
  assert.equal(JSON.parse(health.text()).status, "healthy");

  fs.mkdirSync(path.join(outputDir, "_scrubs"), {recursive: true});
  fs.writeFileSync(path.join(outputDir, "_scrubs", "status.json"), JSON.stringify({
    schema_version: 1,
    state: "failed",
    run_id: "scrub-failed",
    updated_at_unix: 1,
    report_sha256: null,
    error: "semantic mismatch",
  }));
  const unhealthy = await invoke(module, {url: "/health/freshness.json", headers: {host}});
  assert.equal(unhealthy.statusCode, 200);
  assert.equal(JSON.parse(unhealthy.text()).alerts[0].code, "artifact_scrub_failed");

  const admin = await invoke(module, {url: "/admin-api/status", headers: {host}});
  assert.equal(admin.statusCode, 401);
});
