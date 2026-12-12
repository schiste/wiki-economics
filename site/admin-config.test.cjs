const test = require("node:test");
const assert = require("node:assert/strict");
const {parseAdminConfig} = require("./admin-config.cjs");

test("admin startup rejects malformed flags, ports, timeouts and schedules", () => {
  for (const [key, value] of Object.entries({
    WIKI_ECON_ADMIN_ENABLED: "false",
    WIKI_ECON_ADMIN_SECURE_COOKIES: "",
    WIKI_ECON_ADMIN_PORT: "3001suffix",
    WIKI_ECON_SITE_PORT: "65536",
    WIKI_ECON_ADMIN_SESSION_TTL_SECS: "0",
    WIKI_ECON_ADMIN_OPERATION_STALE_SECS: "Infinity",
    WIKI_ECON_ADMIN_DISPATCH_MINUTES: "2,60",
  })) assert.throws(() => parseAdminConfig({[key]: value}), new RegExp(key));
  const config = parseAdminConfig({WIKI_ECON_ENV: "production", WIKI_ECON_ADMIN_DISPATCH_MINUTES: "59, 0,59"});
  assert.equal(config.ADMIN_ENABLED, false);
  assert.equal(config.ADMIN_SECURE_COOKIES, true);
  assert.deepEqual(config.ADMIN_DISPATCH_MINUTES, [0, 59]);
  assert.equal(config.ADMIN_OPERATION_STALE_MS, 600000);
});
