// Run with Node after "bun run build": exercises the actual Vercel bundle, not source mocks.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

// Fixtures override ambient deployment values before dotenv's normal automatic loading.
// A local quota fixture keeps this check independent of Postgres and external services.
Object.assign(process.env, {
  NODE_ENV: "production",
  VERCEL: "",
  NITRO_PUBLIC_SERVICE_URL: "https://service.fixture.test",
  NITRO_PUBLIC_AUTH_URL: "https://sso.fixture.test",
  DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
  CRON_SECRET: "artifact-smoke-fixture",
});
let upstreamRequests = 0;
globalThis.fetch = async () => {
  upstreamRequests++;
  throw new Error("Unexpected upstream request during unauthenticated artifact check");
};
let quotaQueries = 0;
globalThis.searchEnginePool = {
  async query({ text, rowMode }, [, count, now, windowMs]) {
    quotaQueries++;
    assert.match(text, /insert into "rate_limit"/i);
    assert.equal(rowMode, "array");
    assert.equal(count, 1);
    assert.equal(windowMs, 60_000);
    return { rows: [[1, now]] };
  },
};
const nativeResponse = globalThis.Response;
const { default: handler } = await import("../.vercel/output/functions/__server.func/index.mjs");
assert.equal(globalThis.Response, nativeResponse, "retain standard Response semantics");
const root = new URL("../.vercel/output/", import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const config = read("functions/__server.func/.vc-config.json");
assert.equal(config.runtime, "nodejs24.x");
const expectedTopic = "discovery-jobs";
const queuePath = "functions/_vercel/queues/consumer.func/.vc-config.json";
assert.equal(existsSync(new URL(queuePath, root)), Boolean(expectedTopic));
if (expectedTopic) {
  const triggers = read(queuePath).experimentalTriggers;
  assert.ok(triggers.some((trigger) =>
    trigger.type === "queue/v2beta" && trigger.topic === expectedTopic &&
    trigger.retryAfterSeconds === 60));
  assert.equal(config.maxDuration, 300);
}
assert.deepEqual(
  (read("config.json").crons ?? []).map((cron) => cron.schedule).sort(),
  ["0 0 * * *"],
);
const metadataPath = "/.well-known/oauth-protected-resource";
const checks = [
  ["/", "GET", 200],
  ["/", "HEAD", 200],
  ["/health", "GET", 200],
  ["/health", "HEAD", 200],
  ["/health/", "GET", 404],
  ["/health/", "HEAD", 404],
  [metadataPath, "GET", 200],
  ["/discovery/recommendation/me", "GET", 401],
  ["/artifact-missing-route", "GET", 404],
];
if (expectedTopic) checks.push(["/_vercel/cron", "GET", 401]);
for (const [path, method, expected] of checks) {
  const upstreamBefore = upstreamRequests;
  const quotaBefore = quotaQueries;
  const response = await handler.fetch(new Request("https://service.fixture.test" + path, { method }));
  assert.equal(response.status, expected, method + " " + path);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  if (path === "/" || path === "/health") {
    assert.equal(upstreamRequests, upstreamBefore, "health must not call SSO or another upstream");
    assert.equal(quotaQueries, quotaBefore, "health must not read the quota store");
    if (method === "HEAD") assert.equal(await response.text(), "");
    else {
      const payload = await response.json();
      const status = { status: "ok", service: "discovery-engine" };
      if (path === "/health") {
        assert.equal(typeof payload.timestamp, "string");
        assert.equal(new Date(payload.timestamp).toISOString(), payload.timestamp);
        assert.ok(Number.isFinite(payload.uptime) && payload.uptime >= 0);
        assert.deepEqual(payload, { ...status, timestamp: payload.timestamp, uptime: payload.uptime });
      } else {
        assert.deepEqual(payload, status);
      }
    }
  } else if (path === metadataPath) {
    assert.equal(upstreamRequests, upstreamBefore);
    const metadata = await response.json();
    assert.equal(metadata.resource, "https://service.fixture.test");
    assert.deepEqual(metadata.authorization_servers, ["https://sso.fixture.test/auth"]);
    assert.deepEqual(metadata.bearer_methods_supported, ["header"]);
  } else {
    if (expected === 401 && path !== "/_vercel/cron") {
      assert.match(response.headers.get("www-authenticate"), /resource_metadata="https:\/\/service\.fixture\.test\/\.well-known\/oauth-protected-resource"/);
    }
    await response.arrayBuffer();
  }
}
console.log(JSON.stringify({ runtime: config.runtime, topic: expectedTopic, checks: checks.length }));
process.exit(0);
