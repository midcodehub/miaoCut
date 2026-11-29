// Creem 提示词审核。只在免费网关 api2 上、生成开始之前调用。
// 和收款分开：生产继续用 Dodo 结账。这里不创建客户、不建钱包、不扣 Creem Customer Credits。
// 文档：https://docs.creem.io/features/moderation
//       https://docs.creem.io/api-reference/endpoint/screen-prompt
//       https://docs.creem.io/api-reference/endpoint/debit-account
//
// 免费工具没有用户写的提示词，模型吃的是图片（和涂抹遮罩 / 尺寸参数）。
// 官方接口只接受文本，所以每条生成路径审核「这一次实际会做的那句固定操作说明」。
// 同一句会被 Creem 缓存，重复调用不计费。不要往句子里加审核说明或敏感类别词。
//
// 放行 id 是 36 字符（借记接口示例就是这种 UUID）。以后若有花费，必须带上这个 id：
// 它只对一笔借记有效，并且只在 24 小时内有效。本网关没有账本，不调用借记；
// id 放在响应头 X-Moderation-Id 和 Worker 日志里，供以后的花费路径使用。

export const MODERATION_TIMEOUT_MS = 5000;
export const MODERATION_ID_LENGTH = 36;
export const MODERATION_ID_HEADER = "X-Moderation-Id";
export const LIVE_API_BASE = "https://api.creem.io";
export const TEST_API_BASE = "https://test-api.creem.io";

export const MODERATION_MESSAGES = {
  prompt_rejected: "This image can't be processed because it doesn't meet our content rules. Nothing was charged.",
  moderation_unavailable: "We couldn't review this image request just now. Please try again in a moment.",
};

// 键是 pathname（不带 query）。这些句子就是送去审核的全部文本。
export const GENERATION_PROMPTS = {
  "/api/remove-background":
    "Remove the background from the uploaded photo and keep the subject on a transparent background.",
  "/api/remove-watermark":
    "Fill only the masked region of the uploaded photo so the painted mark is gone and the surrounding photo stays unchanged.",
  "/api/old-photo/restore":
    "Restore the uploaded photo by reducing noise, recovering faded contrast, sharpening detail, and upscaling it.",
  "/api/id-photo/create":
    "Cut out the person in the uploaded portrait, level the eyes, and crop a standard ID photo on a transparent background.",
  "/api/id-photo/human-matting":
    "Cut out the person in the uploaded portrait and keep them on a transparent background.",
  "/api/id-photo/add-background":
    "Place the cut-out portrait on a solid background color and export a JPEG.",
  "/api/id-photo/layout":
    "Tile the cut-out portrait onto a white print sheet.",
};

// 会打到 api2 的 POST，但不产生新图像。新增 POST 必须归进上面的表或这里。
export const NON_GENERATION_POSTS = new Set(["/api/feedback"]);

export function creemApiBase(env) {
  return String(env?.CREEM_API_BASE || LIVE_API_BASE).trim().replace(/\/+$/, "");
}

// 没配密钥：不审核，现有免费工具保持原样。
// 正式密钥只能打 api.creem.io，测试密钥只能打 test-api.creem.io。
// 密钥在、主机对不上（或前缀认不出）也要拦下来，不能放行去生成。
export function moderationConfig(env) {
  const key = String(env?.CREEM_API_KEY || "").trim();
  if (!key) return { required: false, ready: false, reason: "missing_key" };
  const base = creemApiBase(env);
  const testKey = key.startsWith("creem_test_");
  const liveKey = key.startsWith("creem_") && !testKey;
  if (liveKey && base === LIVE_API_BASE) return { required: true, ready: true, mode: "live", base };
  if (testKey && base === TEST_API_BASE) return { required: true, ready: true, mode: "test", base };
  return { required: true, ready: false, reason: "environment_mismatch", base };
}

export function normalizeGenerationPath(pathname) {
  const raw = String(pathname || "");
  if (raw.length > 1 && raw.endsWith("/")) return raw.replace(/\/+$/, "");
  return raw;
}

export function generationPromptForRequest(method, pathname) {
  if (String(method || "").toUpperCase() !== "POST") return null;
  return GENERATION_PROMPTS[normalizeGenerationPath(pathname)] || null;
}

export function moderationIdOk(id) {
  return typeof id === "string" && id.length === MODERATION_ID_LENGTH && !/\s/.test(id);
}

export function moderationFailure(result) {
  const rejected = result?.error === "prompt_rejected";
  const error = rejected ? "prompt_rejected" : "moderation_unavailable";
  const message = MODERATION_MESSAGES[error];
  // detail 给现有前端（首页读 detail，证件照读 detail 或 message）。
  return { status: rejected ? 400 : 503, body: { error, message, detail: message } };
}

export function attachModerationHeader(headers, moderationId) {
  if (!moderationIdOk(moderationId)) return;
  headers.set(MODERATION_ID_HEADER, moderationId);
  const existing = headers.get("Access-Control-Expose-Headers");
  const parts = new Set(
    String(existing || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  parts.add(MODERATION_ID_HEADER);
  headers.set("Access-Control-Expose-Headers", [...parts].join(", "));
}

export async function screenGeneration(env, { prompt, externalId, timeoutMs = MODERATION_TIMEOUT_MS, fetchImpl } = {}) {
  const gate = moderationConfig(env);
  if (!gate.required) return { ok: true, required: false, id: null };
  if (!gate.ready) return { ok: false, required: true, error: "moderation_unavailable", reason: gate.reason };
  if (typeof prompt !== "string" || prompt.length < 1 || prompt.length > 8000) {
    return { ok: false, required: true, error: "moderation_unavailable", reason: "prompt_unusable" };
  }
  const caller = fetchImpl || fetch;
  const auditId = externalId || `free:${crypto.randomUUID()}`;
  let response;
  try {
    response = await caller(`${gate.base}/v1/moderation/prompt`, {
      method: "POST",
      headers: { "x-api-key": String(env.CREEM_API_KEY).trim(), "content-type": "application/json" },
      body: JSON.stringify({ prompt, external_id: auditId }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, required: true, error: "moderation_unavailable", reason: "transport" };
  }
  if (!response.ok) {
    await cancelBody(response);
    return { ok: false, required: true, error: "moderation_unavailable", reason: `http_${response.status}`, externalId: auditId };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return { ok: false, required: true, error: "moderation_unavailable", reason: "bad_json", externalId: auditId };
  }
  const id = moderationIdOk(data?.id) ? data.id : null;
  if (data?.decision === "allow" && id) {
    return { ok: true, required: true, id, decision: "allow", externalId: auditId };
  }
  if (data?.decision === "deny" || data?.decision === "flag") {
    return { ok: false, required: true, error: "prompt_rejected", id, decision: data.decision, externalId: auditId };
  }
  return {
    ok: false,
    required: true,
    error: "moderation_unavailable",
    reason: "unrecognized_decision",
    id,
    externalId: auditId,
  };
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // 丢弃失败不影响失败关闭。
  }
}
