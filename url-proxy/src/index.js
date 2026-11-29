import {
  attachModerationHeader,
  generationPromptForRequest,
  moderationFailure,
  screenGeneration,
} from "./moderation.js";

const circuitByHost = new Map();
const concurrencyByHost = new Map();
const slotWaiters = [];

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // === 边缘限流：每分钟频率墙（防洪 + 精确的每分钟额度）===
    // 用 Cloudflare Rate Limiting binding（env.RATE_LIMITER）：全局计数、在所有 Space 之前，
    // 不受后端 3 个 Space 各自计数（×3）影响，也省后端资源。key 用 CF 注入的真实客户端 IP（不可伪造）。
    // 返回的 429 带 scope:"minute" + retry_after + X-RateLimit-Scope + 完整 CORS，
    // 这样前端能从响应体读出 scope，弹「手速太快」提示（区别于后端的每日额度 429 → 升级 Pro）。
    // 注意：CF Rate Limiting 的 period 只支持 10s / 60s，做不了「每天」，所以每分钟频率放这里、每日额度放后端。
    // 「10/分」这个数字在 wrangler 的 ratelimit binding（limit/period）里配，不在本文件；调整额度改那里即可。
    if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === "function") {
      const clientIp = request.headers.get("cf-connecting-ip") || "unknown-ip";
      try {
        const { success } = await env.RATE_LIMITER.limit({ key: clientIp });
        if (!success) {
          const retryAfter = readInt(env.EDGE_RATE_RETRY_AFTER, 30, 1, 120);
          return jsonResponse(
            {
              // detail 是 API 兜底文案（英文，面向所有语言/客户端）；真正展示给用户的限流提示
              // 由前端按语言 i18n 出（rateBurst* / rateDay*），正常 429 流程不会展示这个 detail。
              error: "Too Many Requests",
              detail: "Too many requests, please slow down.",
              scope: "minute",
              retry_after: retryAfter,
            },
            429,
            corsHeaders,
            { "Retry-After": String(retryAfter), "X-RateLimit-Scope": "minute" },
          );
        }
      } catch (err) {
        // 限流 binding 异常不应阻断业务：放行并交给后端的限流兜底
        console.warn("RATE_LIMITER.limit failed, allowing request:", err?.message || err);
      }
    }

    const config = getConfig(env);
    const cnHosts = parseHosts(env.CN_HOSTS);
    const globalHosts = parseHosts(env.GLOBAL_HOSTS);
    const country = request.cf?.country || "XX";
    const { primaryHosts, backupHosts } = chooseHostGroups(country, cnHosts, globalHosts);

    if (primaryHosts.length === 0 && backupHosts.length === 0) {
      return jsonResponse(
        { error: "CONFIGURATION_ERROR", message: "No target hosts configured." },
        500,
        corsHeaders,
      );
    }

    let bodyBuffer = null;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const contentLength = Number(request.headers.get("content-length") || "0");
      if (contentLength > config.maxBodyBufferBytes) {
        return jsonResponse(
          {
            error: "REQUEST_TOO_LARGE",
            message: `Request body exceeds ${config.maxBodyBufferBytes} bytes.`,
          },
          413,
          corsHeaders,
        );
      }
      bodyBuffer = await request.arrayBuffer();
    }

    // 生成类 POST：先审核，再转发。审核失败不回源，模型不会跑。
    // 没配 CREEM_API_KEY 时 screenGeneration 直接放行，免费工具保持原样。
    // 对冲重试发生在这次审核之后，同一次请求只打一次 Moderation API。
    const requestUrl = new URL(request.url);
    const generationPrompt = generationPromptForRequest(request.method, requestUrl.pathname);
    let moderationId = null;
    if (generationPrompt) {
      const screened = await screenFreeGeneration(env, requestUrl.pathname, generationPrompt);
      if (!screened.ok) {
        const failure = moderationFailure(screened);
        return jsonResponse(failure.body, failure.status, corsHeaders, { "Cache-Control": "no-store" });
      }
      moderationId = screened.id;
    }

    const upstreamHeaders = buildUpstreamHeaders(request, env);
    const result = await proxyWithFailover({
      request,
      env,
      country,
      primaryHosts,
      backupHosts,
      bodyBuffer,
      upstreamHeaders,
      config,
    });

    if (result.response) {
      const headers = new Headers(result.response.headers);
      applyCors(headers, corsHeaders);
      headers.set("X-Upstream-Node", result.host);
      headers.set("X-Upstream-Latency-Ms", String(result.latencyMs));
      headers.set("X-Upstream-Attempts", String(result.attempts));
      attachModerationHeader(headers, moderationId);

      return new Response(result.response.body, {
        status: result.response.status,
        statusText: result.response.statusText,
        headers,
      });
    }

    const finalStatus = finalUnavailableStatus(result.lastFailure);
    const extraHeaders = finalStatus === 429 ? { "Retry-After": "3" } : {};
    if (moderationId) {
      extraHeaders["X-Moderation-Id"] = moderationId;
      extraHeaders["Access-Control-Expose-Headers"] = "X-Moderation-Id";
    }
    return jsonResponse(
      {
        error: finalStatus === 429 ? "UPSTREAM_BUSY" : "UPSTREAM_UNAVAILABLE",
        message: "All upstream nodes are unavailable, overloaded, or timed out.",
        attempts: result.attempts,
        lastFailure: result.lastFailure,
      },
      finalStatus,
      corsHeaders,
      extraHeaders,
    );
  },
};

async function screenFreeGeneration(env, pathname, prompt) {
  let screened;
  try {
    screened = await screenGeneration(env, {
      prompt,
      externalId: `free:${pathname}:${crypto.randomUUID()}`,
    });
  } catch (err) {
    screened = { ok: false, required: true, error: "moderation_unavailable", reason: "unexpected" };
    console.error(JSON.stringify({
      event: "creem_moderation",
      path: pathname,
      error: "moderation_unavailable",
      reason: String(err?.message || err).slice(0, 200),
    }));
    return screened;
  }
  if (screened.required) {
    const entry = {
      event: "creem_moderation",
      path: pathname,
      decision: screened.decision || null,
      moderation_id: screened.id || null,
      external_id: screened.externalId || null,
      error: screened.ok ? null : screened.error,
      reason: screened.reason || null,
    };
    if (screened.ok) console.log(JSON.stringify(entry));
    else console.error(JSON.stringify(entry));
  }
  return screened;
}

export function resetGatewayStateForTests() {
  circuitByHost.clear();
  concurrencyByHost.clear();
  slotWaiters.length = 0;
}

function getHostState(host, defaultMax) {
  if (!concurrencyByHost.has(host)) {
    concurrencyByHost.set(host, { maxConcurrency: defaultMax, inflight: 0, saturatedUntil: 0 });
  }
  return concurrencyByHost.get(host);
}

function selectByWeightedRandom(primaryHosts, backupHosts, config, excludeHosts = new Set()) {
  const tryHosts = (hosts) => {
    const now = Date.now();
    const candidates = [];

    for (const host of hosts) {
      if (excludeHosts.has(host)) continue;
      const circuit = circuitByHost.get(host);
      if (circuit && circuit.cooldownUntil > now) continue;

      const state = getHostState(host, config.defaultMaxConcurrency);
      if (state.saturatedUntil > now) continue;

      const free = Math.max(0, state.maxConcurrency - state.inflight);
      if (free > 0) candidates.push({ host, weight: free });
    }

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0].host;

    const totalWeight = candidates.reduce((sum, c) => sum + c.weight, 0);
    let r = Math.random() * totalWeight;
    for (const c of candidates) {
      r -= c.weight;
      if (r <= 0) return c.host;
    }
    return candidates[0].host;
  };

  return tryHosts(primaryHosts) || tryHosts(backupHosts);
}

function notifySlotReleased() {
  while (slotWaiters.length > 0) {
    const resolve = slotWaiters.shift();
    resolve();
  }
}

function waitForSlotRelease() {
  return new Promise((resolve) => slotWaiters.push(resolve));
}

async function proxyWithFailover(args) {
  const { request, country, primaryHosts, backupHosts, config } = args;
  const deadline = Date.now() + config.totalTimeoutMs;
  const active = new Map();
  const activeHosts = new Set();
  let attempts = 0;
  let lastFailure = null;
  let lastLaunchAt = 0;

  const totalHosts = primaryHosts.length + backupHosts.length;
  const canHedge =
    config.enableHedging &&
    config.hedgeDelayMs > 0 &&
    config.maxParallelRequests > 1 &&
    (config.hedgeUnsafeMethods || isSafeMethod(request.method));
  const maxParallel = canHedge ? Math.min(config.maxParallelRequests, totalHosts) : 1;

  const launchNext = () => {
    if (active.size >= maxParallel) return false;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;

    const host = selectByWeightedRandom(primaryHosts, backupHosts, config, activeHosts);
    if (!host) return false;

    activeHosts.add(host);

    const controller = new AbortController();
    const timeoutMs = Math.min(config.perHostTimeoutMs, remainingMs);
    attempts += 1;
    lastLaunchAt = Date.now();

    let promise;
    promise = fetchOneHost({ ...args, host, timeoutMs, controller }).then((result) => ({
      promise,
      result,
    }));
    active.set(promise, controller);
    return true;
  };

  launchNext();

  while (active.size > 0 || deadline > Date.now()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      abortActive(active, "total_timeout");
      lastFailure = { reason: "total_timeout" };
      break;
    }

    if (active.size === 0) {
      if (!launchNext()) {
        const waitMs = Math.min(config.queuePollIntervalMs, remainingMs);
        await Promise.race([waitForSlotRelease(), sleep(waitMs)]);
        continue;
      }
    }

    const canLaunchMore = active.size < maxParallel;
    const waitForNextLaunch = canLaunchMore
      ? Math.max(0, config.hedgeDelayMs - (Date.now() - lastLaunchAt))
      : Infinity;

    const races = [Promise.race(active.keys())];
    if (canLaunchMore && waitForNextLaunch < remainingMs) {
      races.push(sleep(waitForNextLaunch).then(() => ({ timer: true })));
    }

    const event = await Promise.race(races);

    if (event.timer) {
      launchNext();
      continue;
    }

    active.delete(event.promise);
    const result = event.result;
    activeHosts.delete(result.host);

    if (result.ok) {
      recordHostSuccess(result.host);
      abortActive(active, "winner_selected");
      console.log(
        `[${country}] ${result.host} ok ${result.status} in ${result.latencyMs}ms, attempts=${attempts}`,
      );
      return { ...result, attempts };
    }

    lastFailure = sanitizeFailure(result);
    if (result.reason === "saturated") {
      const state = getHostState(result.host, config.defaultMaxConcurrency);
      state.saturatedUntil = Date.now() + config.queuePollIntervalMs;
      console.warn(
        `[${country}] ${result.host} saturated (429), cooling down for ${config.queuePollIntervalMs}ms`,
      );
    } else {
      recordHostFailure(result.host, result.reason, config);
      console.warn(
        `[${country}] ${result.host} failed: ${result.reason}, status=${result.status || 0}, latency=${result.latencyMs}ms`,
      );
    }

    launchNext();
  }

  return { response: null, attempts, lastFailure };
}

async function fetchOneHost({
  request,
  host,
  bodyBuffer,
  upstreamHeaders,
  config,
  timeoutMs,
  controller,
}) {
  const state = getHostState(host, config.defaultMaxConcurrency);
  state.inflight++;
  const startedAt = Date.now();
  const timeoutId = setTimeout(() => controller.abort("timeout"), timeoutMs);

  try {
    const url = new URL(request.url);
    url.protocol = "https:";
    url.host = host;

    const init = {
      method: request.method,
      headers: upstreamHeaders,
      redirect: "manual",
    };
    if (bodyBuffer !== null) init.body = bodyBuffer;

    const proxyRequest = new Request(url.toString(), init);
    const response = await fetch(proxyRequest, { signal: controller.signal });
    const latencyMs = Date.now() - startedAt;

    if (config.failoverStatuses.has(response.status)) {
      if (response.status === 429 && response.headers.get("X-RateLimit-Scope")) {
        return { ok: true, host, status: response.status, response, latencyMs };
      }

      if (response.status === 429 && response.headers.get("X-Reason") === "saturated") {
        await cancelBody(response);
        return {
          ok: false,
          host,
          status: response.status,
          reason: "saturated",
          latencyMs,
        };
      }

      await cancelBody(response);
      return {
        ok: false,
        host,
        status: response.status,
        reason: `status_${response.status}`,
        latencyMs,
      };
    }

    return {
      ok: true,
      host,
      status: response.status,
      response,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const reason =
      controller.signal.aborted && controller.signal.reason === "timeout"
        ? "timeout"
        : err?.message || err?.name || "fetch_error";
    return { ok: false, host, status: 0, reason, latencyMs };
  } finally {
    clearTimeout(timeoutId);
    state.inflight--;
    notifySlotReleased();
  }
}

function getConfig(env) {
  return {
    perHostTimeoutMs: readInt(env.PER_HOST_TIMEOUT_MS, 35_000, 1_000, 110_000),
    totalTimeoutMs: readInt(env.TOTAL_TIMEOUT_MS, 58_000, 1_000, 115_000),
    hedgeDelayMs: readInt(env.HEDGE_DELAY_MS, 12_000, 0, 60_000),
    maxParallelRequests: readInt(env.MAX_PARALLEL_REQUESTS, 2, 1, 5),
    enableHedging: env.ENABLE_HEDGING !== "false",
    hedgeUnsafeMethods: env.HEDGE_UNSAFE_METHODS !== "false",
    circuitBaseCooldownMs: readInt(env.CIRCUIT_BASE_COOLDOWN_MS, 20_000, 1_000, 600_000),
    circuitMaxCooldownMs: readInt(env.CIRCUIT_MAX_COOLDOWN_MS, 120_000, 1_000, 900_000),
    maxBodyBufferBytes: readInt(env.MAX_BODY_BUFFER_BYTES, 64 * 1024 * 1024, 1, 100 * 1024 * 1024),
    failoverStatuses: parseStatusSet(
      env.FAILOVER_STATUS_CODES || "429,500,502,503,504,520,521,522,523,524",
    ),
    defaultMaxConcurrency: readInt(env.DEFAULT_MAX_CONCURRENCY, 2, 1, 100),
    queuePollIntervalMs: readInt(env.QUEUE_POLL_INTERVAL_MS, 5000, 1000, 30000),
  };
}

function parseHosts(raw) {
  const seen = new Set();
  const hosts = [];
  for (const item of String(raw || "").split(",")) {
    const host = normalizeHost(item);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

function normalizeHost(value) {
  let text = String(value || "").trim();
  if (!text) return "";
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      return url.host;
    } catch {
      return "";
    }
  }
  return text.replace(/^\/+/, "").split("/")[0].trim();
}

function chooseHostGroups(country, cnHosts, globalHosts) {
  if (country === "CN") {
    if (cnHosts.length > 0) return { primaryHosts: cnHosts, backupHosts: globalHosts };
    return { primaryHosts: globalHosts, backupHosts: [] };
  }

  if (globalHosts.length > 0) return { primaryHosts: globalHosts, backupHosts: cnHosts };
  return { primaryHosts: cnHosts, backupHosts: [] };
}



function recordHostSuccess(host) {
  circuitByHost.delete(host);
}

function recordHostFailure(host, reason, config) {
  const previous = circuitByHost.get(host);
  const failures = (previous?.failures || 0) + 1;
  const backoffFactor = Math.min(failures - 1, 6);
  const cooldownMs = Math.min(
    config.circuitMaxCooldownMs,
    config.circuitBaseCooldownMs * 2 ** backoffFactor,
  );

  circuitByHost.set(host, {
    failures,
    reason,
    cooldownUntil: Date.now() + cooldownMs,
  });
}

function buildUpstreamHeaders(request, env) {
  const headers = new Headers(request.headers);
  const incomingXff = headers.get("X-Forwarded-For");
  const cfConnectingIp = headers.get("CF-Connecting-IP");

  for (const name of [
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "cf-connecting-ip",
    "cf-ipcountry",
    "cf-ray",
    "cf-visitor",
    "x-real-ip",
    // 客户端可能伪造这两个同名头冒充网关 / 伪造真实 IP。先无条件删掉，下面再由本 Worker 注入可信值。
    "x-gateway-secret",
    "x-real-client-ip",
  ]) {
    headers.delete(name);
  }

  const forwardedFor = [incomingXff, cfConnectingIp].filter(Boolean).join(", ");
  if (forwardedFor) headers.set("X-Forwarded-For", forwardedFor);

  // 注入可信客户端真实 IP（Cloudflare 观测到的对端，客户端无法伪造）。
  // 后端 get_real_ip 优先用它做限流 key，避免被伪造的 X-Forwarded-For 绕过。
  if (cfConnectingIp) headers.set("X-Real-Client-IP", cfConnectingIp);

  const url = new URL(request.url);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", "https");

  // 注入回源密钥：后端 verify_gateway 据此确认请求来自本网关，而非直连 *.hf.space。
  // 在 Cloudflare 的 Worker 环境变量 / Secret 里配置 GATEWAY_SECRET，与后端同一个值。
  // 未配置时不注入（本地 / 灰度阶段不至于把所有请求打 403）。
  const gatewaySecret = env && env.GATEWAY_SECRET ? String(env.GATEWAY_SECRET) : "";
  if (gatewaySecret) headers.set("X-Gateway-Secret", gatewaySecret);

  return headers;
}

function buildCorsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.CORS_ALLOW_ORIGIN || "*",
    "Access-Control-Allow-Methods": env.CORS_ALLOW_METHODS || "GET,POST,OPTIONS,PUT,DELETE",
    "Access-Control-Allow-Headers": env.CORS_ALLOW_HEADERS || "*",
    "Access-Control-Max-Age": env.CORS_MAX_AGE || "86400",
  };
}

function applyCors(headers, corsHeaders) {
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
}

function jsonResponse(body, status, corsHeaders, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      ...extraHeaders,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function finalUnavailableStatus(lastFailure) {
  if (!lastFailure) return 502;
  if (lastFailure.status === 429 || lastFailure.reason === "status_429") return 429;
  if (lastFailure.status === 503 || lastFailure.reason === "status_503") return 503;
  if (lastFailure.reason === "timeout" || lastFailure.reason === "total_timeout") return 504;
  return 502;
}

function parseStatusSet(value) {
  return new Set(
    String(value)
      .split(",")
      .map((item) => Number(item.trim()))
      .filter((code) => Number.isInteger(code) && code >= 400 && code <= 599),
  );
}

function readInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function isSafeMethod(method) {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortActive(active, reason) {
  for (const controller of active.values()) {
    controller.abort(reason);
  }
  active.clear();
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures.
  }
}

function sanitizeFailure(result) {
  if (!result) return null;
  return {
    host: result.host,
    status: result.status || 0,
    reason: result.reason,
    latencyMs: result.latencyMs,
  };
}
