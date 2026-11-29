// 免费网关的 Creem 提示词审核。不连真的 Creem，也不连 Hugging Face。
// 运行：node --test url-proxy/test/moderation.test.mjs
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker, { resetGatewayStateForTests } from "../src/index.js";
import {
  GENERATION_PROMPTS,
  LIVE_API_BASE,
  MODERATION_ID_HEADER,
  MODERATION_ID_LENGTH,
  MODERATION_MESSAGES,
  NON_GENERATION_POSTS,
  TEST_API_BASE,
  creemApiBase,
  generationPromptForRequest,
  moderationConfig,
  moderationIdOk,
  screenGeneration,
} from "../src/moderation.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ALLOW_ID = "3f1c2b9e-8d4a-4c7e-9b1a-2e5f6d7c8a90";
const LIVE_KEY = "creem_live_fixture_key_do_not_log";
const TEST_KEY = "creem_test_fixture_key_do_not_log";

function read(rel) {
  return readFileSync(path.join(root, rel), "utf8");
}

function gatewayEnv(extra = {}) {
  return {
    GLOBAL_HOSTS: "upstream.test",
    CN_HOSTS: "",
    CORS_ALLOW_ORIGIN: "https://miaocut.app",
    ENABLE_HEDGING: "false",
    MAX_PARALLEL_REQUESTS: "1",
    PER_HOST_TIMEOUT_MS: "2000",
    TOTAL_TIMEOUT_MS: "4000",
    HEDGE_DELAY_MS: "0",
    QUEUE_POLL_INTERVAL_MS: "1000",
    ...extra,
  };
}

function liveEnv(extra = {}) {
  return gatewayEnv({
    CREEM_API_KEY: LIVE_KEY,
    CREEM_API_BASE: LIVE_API_BASE,
    ...extra,
  });
}

function hrefOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return String(input?.url || input);
}

function post(pathname, body = "secret-image-bytes") {
  return new Request(`https://api2.miaocut.app${pathname}`, {
    method: "POST",
    body,
    headers: { "content-type": "application/octet-stream" },
  });
}

// Node 的 Request 不把 Content-Length 放进 headers；Workers 上的真实请求有这个头。
function postWithLength(pathname, body, length) {
  const request = post(pathname, body);
  const headers = new Headers(request.headers);
  headers.set("content-length", String(length));
  return new Proxy(request, {
    get(target, prop, receiver) {
      if (prop === "headers") return headers;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function withGateway(env, fetchImpl, run) {
  resetGatewayStateForTests();
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  const logs = [];
  const capture = (...args) => logs.push(args.map(String).join(" "));
  console.log = capture;
  console.error = capture;
  console.warn = capture;
  globalThis.fetch = fetchImpl;
  try {
    return await run(logs);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
    resetGatewayStateForTests();
  }
}

function moderationResult({ decision = "allow", id = ALLOW_ID, status = 200, body } = {}) {
  if (body !== undefined) return new Response(body, { status, headers: { "content-type": "application/json" } });
  return Response.json({ id, object: "moderation_result", decision, usage: { units: 0 } }, { status });
}

describe("creem prompt moderation for free api2 tools", { concurrency: false }, () => {
  test("the official allow id used by these tests is 36 characters", () => {
    assert.equal(ALLOW_ID.length, MODERATION_ID_LENGTH);
    assert.equal(moderationIdOk(ALLOW_ID), true);
    assert.equal(moderationIdOk(ALLOW_ID.slice(0, 35)), false);
    assert.equal(moderationIdOk(`${ALLOW_ID}x`), false);
    assert.equal(moderationIdOk(`${ALLOW_ID.slice(0, 35)} `), false);
  });

  test("every FastAPI POST is either screened or explicitly not a generation", () => {
    const routes = [...read("main.py").matchAll(/@app\.post\("([^"]+)"/g)].map((match) => match[1]);
    assert.ok(routes.length >= 8);
    for (const route of routes) {
      const screened = Object.prototype.hasOwnProperty.call(GENERATION_PROMPTS, route);
      const skipped = NON_GENERATION_POSTS.has(route);
      assert.equal(screened !== skipped, true, `${route} must be classified once`);
    }
    assert.deepEqual([...NON_GENERATION_POSTS], ["/api/feedback"]);
    for (const [route, prompt] of Object.entries(GENERATION_PROMPTS)) {
      assert.equal(typeof prompt, "string");
      assert.ok(prompt.length > 0 && prompt.length <= 8000, route);
      assert.equal(prompt.includes("NSFW"), false, route);
      assert.equal(generationPromptForRequest("POST", route), prompt);
      assert.equal(generationPromptForRequest("POST", `${route}/`), prompt);
      assert.equal(generationPromptForRequest("GET", route), null);
    }
  });

  test("wrangler pairs each key prefix with its host and does not contain a key", () => {
    const toml = read("url-proxy/wrangler.toml");
    assert.match(toml, /CREEM_API_BASE = "https:\/\/api\.creem\.io"/);
    assert.match(toml, /CREEM_API_BASE = "https:\/\/test-api\.creem\.io"/);
    assert.equal(/creem_(test_)?[A-Za-z0-9]{8,}/.test(toml), false);
    const gatewaySource = `${read("url-proxy/src/index.js")}\n${read("url-proxy/src/moderation.js")}`;
    for (const forbidden of ["/v1/customer-credits", "/v1/checkouts", "/v1/customers", "auto-refill"]) {
      assert.equal(gatewaySource.includes(forbidden), false, forbidden);
    }
  });

  test("moderation is required only when the key prefix matches the host", () => {
    assert.deepEqual(moderationConfig({}), { required: false, ready: false, reason: "missing_key" });
    assert.equal(moderationConfig({ CREEM_API_KEY: "   " }).required, false);
    assert.equal(creemApiBase({}), LIVE_API_BASE);
    assert.deepEqual(moderationConfig({ CREEM_API_KEY: LIVE_KEY }).mode, "live");
    assert.equal(moderationConfig({ CREEM_API_KEY: `${TEST_KEY}` , CREEM_API_BASE: `${TEST_API_BASE}/` }).mode, "test");
    assert.equal(moderationConfig({ CREEM_API_KEY: TEST_KEY, CREEM_API_BASE: LIVE_API_BASE }).ready, false);
    assert.equal(moderationConfig({ CREEM_API_KEY: LIVE_KEY, CREEM_API_BASE: TEST_API_BASE }).reason, "environment_mismatch");
    assert.equal(moderationConfig({ CREEM_API_KEY: "sk_live_not_creem", CREEM_API_BASE: LIVE_API_BASE }).required, true);
    assert.equal(moderationConfig({ CREEM_API_KEY: "sk_live_not_creem" }).ready, false);
  });

  test("allow returns the 36-character id and posts only the fixed prompt", async () => {
    let seen;
    const result = await screenGeneration(liveEnv(), {
      prompt: GENERATION_PROMPTS["/api/remove-background"],
      externalId: "free:/api/remove-background:gen-1",
      fetchImpl: async (url, init) => {
        seen = { url: String(url), init };
        return moderationResult();
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.id, ALLOW_ID);
    assert.equal(result.id.length, 36);
    assert.equal(seen.url, `${LIVE_API_BASE}/v1/moderation/prompt`);
    assert.equal(seen.init.method, "POST");
    assert.equal(seen.init.redirect, "manual");
    assert.equal(seen.init.headers["x-api-key"], LIVE_KEY);
    const body = JSON.parse(seen.init.body);
    assert.deepEqual(Object.keys(body).sort(), ["external_id", "prompt"]);
    assert.equal(body.prompt, GENERATION_PROMPTS["/api/remove-background"]);
    assert.equal(body.external_id, "free:/api/remove-background:gen-1");
    assert.equal(body.prompt.includes("secret-image-bytes"), false);
  });

  test("a test key calls only the test host", async () => {
    let seenUrl = "";
    const result = await screenGeneration(
      { CREEM_API_KEY: TEST_KEY, CREEM_API_BASE: TEST_API_BASE },
      {
        prompt: GENERATION_PROMPTS["/api/old-photo/restore"],
        externalId: "free:restore",
        fetchImpl: async (url) => {
          seenUrl = String(url);
          return moderationResult();
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(seenUrl, `${TEST_API_BASE}/v1/moderation/prompt`);
  });

  test("deny and flag block, and bad responses fail closed without an allow id", async () => {
    const cases = [
      { name: "deny", response: () => moderationResult({ decision: "deny", id: ALLOW_ID }), error: "prompt_rejected" },
      { name: "flag", response: () => moderationResult({ decision: "flag", id: ALLOW_ID }), error: "prompt_rejected" },
      { name: "http", response: () => moderationResult({ status: 503, body: "nope" }), error: "moderation_unavailable" },
      { name: "redirect", response: () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }), error: "moderation_unavailable" },
      { name: "weird", response: () => moderationResult({ decision: "maybe", id: ALLOW_ID }), error: "moderation_unavailable" },
      { name: "short-id", response: () => moderationResult({ id: "mod_short" }), error: "moderation_unavailable" },
      { name: "long-id", response: () => moderationResult({ id: `${ALLOW_ID}extra` }), error: "moderation_unavailable" },
      { name: "bad-json", response: () => new Response("nope", { status: 200 }), error: "moderation_unavailable" },
    ];
    for (const item of cases) {
      const result = await screenGeneration(liveEnv(), {
        prompt: "Remove the background.",
        externalId: `free:${item.name}`,
        fetchImpl: async () => item.response(),
      });
      assert.equal(result.ok, false, item.name);
      assert.equal(result.error, item.error, item.name);
      assert.notEqual(result.decision, "allow", item.name);
    }
  });

  test("a timeout fails closed", async () => {
    const result = await screenGeneration(liveEnv(), {
      prompt: "Remove the background.",
      externalId: "free:timeout",
      timeoutMs: 20,
      fetchImpl: (_url, init) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(moderationResult()), 500);
        init.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
        }, { once: true });
      }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "moderation_unavailable");
    assert.equal(result.reason, "transport");
  });

  test("a mismatched or missing key does not call Creem", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("creem should not be called");
    };
    const mismatched = await screenGeneration(
      { CREEM_API_KEY: TEST_KEY, CREEM_API_BASE: LIVE_API_BASE },
      { prompt: "Remove the background.", externalId: "free:mismatch", fetchImpl },
    );
    const missing = await screenGeneration({}, { prompt: "Remove the background.", externalId: "free:missing", fetchImpl });
    const blank = await screenGeneration(
      { CREEM_API_KEY: "  ", CREEM_API_BASE: LIVE_API_BASE },
      { prompt: "", externalId: "free:blank", fetchImpl },
    );
    assert.equal(calls, 0);
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.reason, "environment_mismatch");
    assert.equal(missing.ok, true);
    assert.equal(missing.required, false);
    assert.equal(missing.id, null);
    assert.equal(blank.required, false);
  });

  test("an allow screens once, returns the id, and does not send the image or open a wallet", async () => {
    const calls = [];
    let logs = [];
    const response = await withGateway(liveEnv(), async (input, init) => {
      const href = hrefOf(input);
      calls.push({ href, init, input });
      if (href.includes("/v1/moderation/prompt")) return moderationResult();
      assert.equal(href.includes("creem.io"), false);
      return new Response("PNG", { status: 200, headers: { "content-type": "image/png", "x-reason": "keep" } });
    }, async (captured) => {
      logs = captured;
      return worker.fetch(post("/api/remove-background?profile=fur"), liveEnv());
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(MODERATION_ID_HEADER), ALLOW_ID);
    assert.equal(response.headers.get(MODERATION_ID_HEADER).length, 36);
    assert.match(response.headers.get("access-control-expose-headers"), /X-Moderation-Id/);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://miaocut.app");
    assert.equal(response.headers.get("content-type"), "image/png");
    const moderationCalls = calls.filter((call) => call.href.includes("/v1/moderation/prompt"));
    const upstreamCalls = calls.filter((call) => !call.href.includes("creem.io"));
    assert.equal(moderationCalls.length, 1);
    assert.equal(upstreamCalls.length, 1);
    const body = JSON.parse(moderationCalls[0].init.body);
    assert.equal(body.prompt, GENERATION_PROMPTS["/api/remove-background"]);
    assert.match(body.external_id, /^free:\/api\/remove-background:[0-9a-f-]{36}$/);
    assert.equal(JSON.stringify(body).includes("secret-image-bytes"), false);
    assert.equal(calls.some((call) => call.href.includes("/v1/customer-credits")), false);
    const logged = logs.join("\n");
    assert.match(logged, new RegExp(ALLOW_ID));
    assert.equal(logged.includes(LIVE_KEY), false);
    assert.equal(await response.text(), "PNG");
  });

  test("every generation route is screened before upstream, including routes with no user text", async () => {
    for (const route of Object.keys(GENERATION_PROMPTS)) {
      const calls = [];
      const response = await withGateway(liveEnv(), async (input, init) => {
        const href = hrefOf(input);
        calls.push({ href, init });
        if (href.includes("/v1/moderation/prompt")) return moderationResult({ id: ALLOW_ID });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }, async () => worker.fetch(post(route), liveEnv()));
      assert.equal(response.status, 200, route);
      assert.equal(response.headers.get(MODERATION_ID_HEADER), ALLOW_ID, route);
      const moderationCalls = calls.filter((call) => call.href.includes("/v1/moderation/prompt"));
      assert.equal(moderationCalls.length, 1, route);
      assert.equal(calls.findIndex((call) => call.href.includes("creem.io")) < calls.findIndex((call) => !call.href.includes("creem.io")), true, route);
      assert.equal(JSON.parse(moderationCalls[0].init.body).prompt, GENERATION_PROMPTS[route], route);
    }
  });

  test("deny and flag do not generate, and outages, mismatches, and bad ids fail closed", async () => {
    const modes = ["deny", "flag", "down", "timeout", "weird", "bad-id", "mismatch"];
    for (const mode of modes) {
      const calls = [];
      const env = liveEnv(mode === "mismatch" ? { CREEM_API_KEY: TEST_KEY } : {});
      const response = await withGateway(env, async (input) => {
        const href = hrefOf(input);
        calls.push(href);
        if (!href.includes("/v1/moderation/prompt")) {
          return new Response("should-not-generate", { status: 200 });
        }
        if (mode === "deny") return moderationResult({ decision: "deny" });
        if (mode === "flag") return moderationResult({ decision: "flag" });
        if (mode === "down") return new Response("nope", { status: 503 });
        if (mode === "timeout") throw new Error("timed out");
        if (mode === "weird") return moderationResult({ decision: "maybe" });
        if (mode === "bad-id") return moderationResult({ id: "not-36" });
        throw new Error("mismatch should not call creem");
      }, async () => worker.fetch(post("/api/remove-watermark"), env));
      const body = await response.json();
      const rejected = mode === "deny" || mode === "flag";
      assert.equal(response.status, rejected ? 400 : 503, mode);
      assert.equal(body.error, rejected ? "prompt_rejected" : "moderation_unavailable", mode);
      assert.equal(body.message, MODERATION_MESSAGES[body.error], mode);
      assert.equal(body.detail, body.message, mode);
      assert.equal(response.headers.get(MODERATION_ID_HEADER), null, mode);
      assert.equal(response.headers.get("cache-control"), "no-store", mode);
      assert.equal(calls.some((href) => !href.includes("creem.io")), false, mode);
      assert.equal(JSON.stringify(body).includes("should-not-generate"), false, mode);
    }
  });

  test("without a key, feedback, and non-POST traffic stay on the old path", async () => {
    const calls = [];
    const fetchImpl = async (input) => {
      const href = hrefOf(input);
      calls.push(href);
      if (href.includes("creem.io")) throw new Error("creem should not be called");
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    };
    const cutout = await withGateway(gatewayEnv(), fetchImpl, async () => worker.fetch(post("/api/remove-background"), gatewayEnv()));
    const feedback = await withGateway(
      liveEnv(),
      fetchImpl,
      async () => worker.fetch(post("/api/feedback", JSON.stringify({ message: "hello" })), liveEnv()),
    );
    const health = await withGateway(
      liveEnv(),
      fetchImpl,
      async () => worker.fetch(new Request("https://api2.miaocut.app/healthz"), liveEnv()),
    );
    assert.equal(cutout.status, 200);
    assert.equal(cutout.headers.get(MODERATION_ID_HEADER), null);
    assert.equal(feedback.status, 200);
    assert.equal(health.status, 200);
    assert.equal(calls.some((href) => href.includes("creem.io")), false);
  });

  test("failover still screens once, and an oversized body is rejected before moderation", async () => {
    let upstream = 0;
    let moderation = 0;
    const env = liveEnv({
      GLOBAL_HOSTS: "a.upstream.test,b.upstream.test",
    });
    const response = await withGateway(env, async (input) => {
      const href = hrefOf(input);
      if (href.includes("/v1/moderation/prompt")) {
        moderation += 1;
        return moderationResult();
      }
      upstream += 1;
      if (upstream === 1) return new Response("busy", { status: 500 });
      return new Response("PNG", { status: 200, headers: { "content-type": "image/png" } });
    }, async () => worker.fetch(post("/api/id-photo/create"), env));
    assert.equal(response.status, 200);
    assert.equal(moderation, 1);
    assert.equal(upstream, 2);
    assert.equal(response.headers.get(MODERATION_ID_HEADER), ALLOW_ID);

    let calls = 0;
    const tooBig = await withGateway(liveEnv({ MAX_BODY_BUFFER_BYTES: "4" }), async () => {
      calls += 1;
      throw new Error("should not moderate or proxy");
    }, async () => worker.fetch(postWithLength("/api/remove-background", "0123456789", 10), liveEnv({ MAX_BODY_BUFFER_BYTES: "4" })));
    assert.equal(tooBig.status, 413);
    assert.equal(calls, 0);
  });
});
