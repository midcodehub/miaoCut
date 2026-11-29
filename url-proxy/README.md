# url-proxy（免费 API 网关 `api2.miaocut.app`）

Cloudflare Worker：把免费工具的抠图请求转发到 3 个 Hugging Face Space（`main.py`），负责排队、对冲重试、超时，
并在转发时带上 `X-Gateway-Secret`。后端只接受带正确密钥的请求，从而挡住直接访问 `*.hf.space`。

## ⚠️ 部署：合并到 main 就自动上线

Cloudflare **Workers Builds** 连着本仓库：`main` 每次更新都会自动重新部署本 Worker
（GitHub 提交上能看到 check run「Workers Builds: miaocut-url-proxy」）。所以：

- 改 `url-proxy/` 下的任何文件，合并 PR 就等于改线上，合并前想清楚影响。
- `wrangler.toml` 里的 `[vars]` 会在每次自动部署时**覆盖** Cloudflare 后台的普通变量；
  在后台手动加的普通变量会被删掉。需要长期保留、又不能写进公开仓库的值，必须用 **Secret** 类型。
- 测试环境 `dev-api2.miaocut.app`：`wrangler deploy --env dev`（手动）。

## 密钥 `GATEWAY_SECRET`

本仓库是公开的，`GATEWAY_SECRET` 只能存成 Cloudflare **Secret**（自动部署不会覆盖 Secret），不能写进 `wrangler.toml`。
Hugging Face 那边，在每个 Space 的 Settings → Variables and secrets 里设置**同一个值**（变量名 `GATEWAY_SECRET`）。

2026-10-18 教训：从 `wrangler.toml` 删掉明文密钥的 PR 合并后，Worker 被自动重部署、密钥随之消失，
免费抠图全部 403 约 45 分钟。之后已更换为新密钥（Worker Secret + 全部 Space 同值）。

### 更换密钥（不需要重新部署代码）

1. 生成新值：`openssl rand -hex 32`，只保存在密码管理器里，不要存成文件放进任何仓库。
2. 在 3 个生产 Space（以及测试 Space）里把 `GATEWAY_SECRET` 改成新值。Space 会自动重启，约 1–3 分钟。
3. 等 Space 都显示 Running 后，**立刻**到 Cloudflare：Workers & Pages → `miaocut-url-proxy` → Settings →
   Variables and Secrets，把 Secret `GATEWAY_SECRET` 改成新值（保存即生效）。
4. 验证：miaocut.app 抠一张图应正常；不带密钥或带旧密钥直接请求 `*.hf.space/api/remove-background` 应返回 403。

第 2 步到第 3 步之间（Space 重启那几分钟），免费抠图会失败，建议在低流量时段操作。

## Creem 提示词审核（不改收款）

官方要求：每一条会生成或改图像的请求，在模型跑起来之前先调
`POST /v1/moderation/prompt`。这个接口只收文本，不收图片。
免费工具没有用户写的提示词，所以网关审核的是该路径固定的那句操作说明
（见 `url-proxy/src/moderation.js` 的 `GENERATION_PROMPTS`）。

收款不变。生产结账仍是 Dodo。这里不创建 Creem 客户，不建钱包，不扣 Customer Credits，
也不做自动充值。公开页面上的付款文案不要改，也不要把审核写成「已经在跑」——
没配下面的 Secret 之前，免费工具和现在完全一样。

### 什么时候会审核

| `CREEM_API_KEY` | `CREEM_API_BASE` | 行为 |
|---|---|---|
| 未配置 | 任意 | 不审核，请求照旧转发 |
| `creem_` 开头的正式密钥（且不是 `creem_test_`） | `https://api.creem.io` | 先审核再生成 |
| `creem_test_` 开头的测试密钥 | `https://test-api.creem.io` | 先审核再生成 |
| 密钥在，但前缀和主机对不上 | 对不上 | **失败关闭**，返回 503，不生成 |

生产的 `CREEM_API_BASE` 写在 `wrangler.toml` 的 `[vars]` 里（公开 URL，不是密钥）。
测试环境 `dev` 写的是 `https://test-api.creem.io`。代码在变量缺失时默认生产主机。

### 要配的 Secret

只放 Cloudflare **Secret**（`wrangler secret put` 或仪表盘的 Secret 类型）。
不要写进仓库、PR、注释或普通变量。普通变量会在下次自动部署时被 `wrangler.toml` 盖掉。

```bash
# 生产 Worker：miaocut-url-proxy（api2.miaocut.app）
# 值用 Creem 仪表盘里 creem_ 开头的正式密钥。不要把测试密钥配到生产。
wrangler secret put CREEM_API_KEY

# 测试 Worker（dev-api2.miaocut.app），值用 creem_test_ 开头的测试密钥
wrangler secret put CREEM_API_KEY --env dev
```

在 `url-proxy/` 目录执行，或给 wrangler 加上该目录的配置路径。
不需要给 Hugging Face Space 配这把密钥：审核发生在网关，回源之前。
`GATEWAY_SECRET` 继续只放行带网关头的请求，避免有人绕过 api2 直连 `*.hf.space` 跳过审核。

### 放行之后 id 去哪

`allow` 的 `id` 必须是 36 个字符（Creem 借记接口文档里的示例就是这种 id）。
网关把它放在响应头 `X-Moderation-Id`，并打一条 JSON 日志：

```json
{"event":"creem_moderation","path":"/api/remove-background","decision":"allow","moderation_id":"<36 chars>"}
```

api2 没有账本，所以不会把 id 存进数据库，也不会拿它去借记。
官方规则是：这个 id 只能付给一笔花费，并且只在 24 小时内有效。
以后如果真的接上花费，花费请求必须带上同一次 `allow` 的 id。`deny` 和 `flag` 都不生成。
超时、非 2xx、重定向、认不出的 decision、id 长度不对、密钥和主机不配对，都是 503，不回源。

日志里不会写密钥。Worker 日志在 Cloudflare：Workers & Pages → `miaocut-url-proxy` → Logs。

### 覆盖的 api2 路由

这些 `POST` 会先审核再转发：

- `/api/remove-background`（首页、产品图、人像、JPG 转透明 PNG）
- `/api/remove-watermark`
- `/api/old-photo/restore`
- `/api/id-photo/create`
- `/api/id-photo/human-matting`
- `/api/id-photo/add-background`
- `/api/id-photo/layout`

不审核：`/api/feedback`、健康检查、静态资源，以及所有非 POST。

### 官方提示词接口盖不住的部分

- 上传的像素、涂抹遮罩、背景色和证件照尺寸都不是文本。接口看不到图，只能看到上面那句固定说明。
  固定说明几乎总是允许；它不能代替图片审核。Creem 没有官方的图片审核接口，不要另造一个。
- 浏览器里完成的处理不经过 api2：PNG 转白底 JPG、页面上的手动编辑器。它们没有服务端生成。
- 本机 `python main.py`（`localhost:8000`）不经过这个 Worker。生产流量走 api2。
- 同一次请求对冲到第二个 Space 时，只审核一次。两次上游跑的是同一次已经放行的请求。
- 付费 Comfy / 批量在私有仓库 `miaoCut-pro`，不在本网关。

### 合并之后怎么验收

合并会重新部署 Worker，但在 Secret 写上之前用户路径不变。先确认没配密钥时抠图仍正常，再配密钥。

1. 配上生产 Secret 之后，在 miaocut.app 抠一张普通照片。
2. 响应头应有 `X-Moderation-Id`，长度 36。图片仍正常返回。
3. Worker 日志里同一条请求有 `event: creem_moderation`、`decision: allow`，且没有密钥。
4. Creem 仪表盘能看到对 `POST /v1/moderation/prompt` 的生产调用（不是 test-api）。
5. 不要在生产上用违规句子做拒绝试验。`deny` / `flag` / 超时 / 主机不配对的失败关闭由
   `npm run test:proxy` 覆盖。测试环境可以把测试密钥配错主机，确认 dev-api2 返回 503 且不回源。
