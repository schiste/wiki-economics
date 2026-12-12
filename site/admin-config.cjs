"use strict";

function parseAdminConfig(env) {
  function decimal(key, raw, min, max) {
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(key + " must be an integer between " + min + " and " + max);
    }
    return value;
  }
  function flag(key, fallback) {
    const value = env[key] ?? (fallback ? "1" : "0");
    if (value !== "0" && value !== "1") throw new Error(key + " must be 0 or 1");
    return value === "1";
  }
  const production = env.WIKI_ECON_ENV === "production";
  const seconds = (key, fallback) => decimal(key, env[key] ?? fallback, 1, Math.floor(Number.MAX_SAFE_INTEGER / 1000));
  const port = (key, fallback) => decimal(key, env[key] ?? fallback, 1, 65535);
  const schedule = "WIKI_ECON_ADMIN_DISPATCH_MINUTES";
  const minutes = (env[schedule] ?? "3,13,23,33,43,53").split(",")
    .map(part => decimal(schedule, part.trim(), 0, 59));
  return {
    ADMIN_ENABLED: flag("WIKI_ECON_ADMIN_ENABLED", !production),
    ADMIN_SECURE_COOKIES: flag("WIKI_ECON_ADMIN_SECURE_COOKIES", production),
    PORT: port("WIKI_ECON_ADMIN_PORT", "3001"),
    SITE_PORT: port("WIKI_ECON_SITE_PORT", "3000"),
    ADMIN_DISPATCH_MINUTES: [...new Set(minutes)].sort((a, b) => a - b),
    ADMIN_SESSION_TTL_SECS: seconds("WIKI_ECON_ADMIN_SESSION_TTL_SECS", "28800"),
    ADMIN_OPERATION_STALE_MS: seconds("WIKI_ECON_ADMIN_OPERATION_STALE_SECS", "600") * 1000,
  };
}

module.exports = {parseAdminConfig};
