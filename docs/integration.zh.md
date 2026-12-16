# 客户端接入指南

[English](integration.md) · [返回 README](../README.zh.md)

本文定义面向任意用量采集器、网关或面板的公开 HTTP JSON 协议。接入方自行读取并归并本地用量数据，服务端不依赖特定客户端 SDK、数据库结构或上游事件表。

## 接口总览

所有路径均相对于部署者的 HTTPS 入口（例如 `https://ranking.example.com`）。

| 方法 | 路径 | 鉴权 | 用途 |
| --- | --- | --- | --- |
| `POST` | `/v1/clients/register/start` | 本端 `Bearer <secret>` | 提交 CPA `server_id`、可选 `return_to` 与可选回退 `avatar_id`，获取 `request_id` 和 `authorize_url` |
| `POST` | `/v1/clients/register/complete` | 同一 `Bearer <secret>` | GitHub 授权后完成注册（自动同步最新昵称、GitHub 头像 `avatar_url` 与显式回退 `avatar_id`） |
| `POST` | `/v1/clients/withdraw` | 已注册的 `Bearer <secret>` | 退出整个席位 |
| `PUT` | `/v1/clients/report/{utc_day}` | 已注册的 `Bearer <secret>` | 原子替换该席位某个 UTC 日的完整累计快照 |
| `GET` / `HEAD` / `OPTIONS` | `/v1/leaderboards/{board}/{period}` | 无需 | 读取最新发布的公开缓存榜单（最多 100 名；支持公开只读 CORS 与可选 `gzip` 压缩） |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/overview` | 无需 | 读取最近 366 个 UTC 日的列式全站合计（支持弱 `ETag` / `304`、公开只读 CORS 与可选 `gzip` 压缩） |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/models` | 无需 | 读取前 N 名或全部模型的分桶趋势与本期汇总（含今天，支持弱 `ETag` / `304`、公开只读 CORS 与可选 `gzip` 压缩） |
| `GET` / `HEAD` / `OPTIONS` | `/v1/insights/models/{model}` | 无需 | 读取单个模型的分桶趋势与本期汇总（含今天，支持弱 `ETag` / `304`、公开只读 CORS 与可选 `gzip` 压缩） |
| `GET` / `HEAD` / `OPTIONS` | `/v1/models` | 无需 | 读取当前生效的标准模型、别名与参考价格目录（支持 `ETag` / `304` 与公开只读 CORS） |
| `GET` / `HEAD` / `OPTIONS` | `/avatars/catalog.json` | 无需 | 获取内置回退头像清单、默认 ID 及相对图片路径（支持 CORS 与跨站资源加载） |
| `GET` / `HEAD` / `OPTIONS` | `/avatars/{path}` | 无需 | 获取回退 WebP 头像二进制（`HEAD` 仅返回响应头；支持 CORS 与跨站资源加载） |
| `GET` / `HEAD` | `/healthz` | 无需 | 存活探针（`200 {"status":"ok", ...}`，附带构建信息 `version` 与 `commit`） |
| `GET` / `HEAD` | `/readyz` | 无需 | 就绪探针（数据库、目录及至少一个周期的榜单缓存就绪返回 `200`，否则 `503`） |

浏览器在授权期间还会经由 `/auth/github/authorize` 与 `/auth/github/callback` 跳转，它们是浏览器重定向路由而非上报客户端 JSON API。未就绪或运行中 SQLite 不可用时，`/readyz` 返回 `503 {"status":"not_ready","reason":"initializing_or_unavailable"}`（非业务 `error.code` 信封）。

**传输与隐私要求：**
- 生产环境必须使用 **HTTPS**；回环 HTTP 仅用于本地调试或受信任的 TLS 反向代理之后。
- 请求正文使用 UTF-8 JSON，推荐设置 `Content-Type: application/json`（省略 `Content-Type` 或附带 `charset` 均可接受；注册与上报正文均支持 `identity` 与 `gzip` 压缩，且压缩流与解压后体积均受各自上限约束）。
- 切勿在 URL、请求体、日志、公开页面或代码仓库中暴露 Bearer 凭据，也不要上传上游模型 API Key、提示词或响应正文。
- 仅展示排行榜的应用无需注册或持有凭据。

## 凭据、注册与退出

### 客户端自持凭据

首次注册前，每个上报端独立生成 **32 字节密码学安全随机数**，推荐编码为 **43 字符无填充 `base64url`**（RFC 4648 URL 字符集 `A–Z a–z 0–9 - _`，不含 `=` 或空白），并先持久化到受保护的本地存储。

- **与 `server_id` 的区别**：Bearer 凭据是每个上报端用于接口**鉴权的密钥**（注册后日常上报与退出均靠它鉴权，不再请求 GitHub）；`server_id` 则是 CPA 实例的非机密标识，与 GitHub 用户 ID 组合用于确定排行榜席位。
- 仅发送单个 `Authorization: Bearer <secret>` 请求头（scheme 不区分大小写；对同一 32 字节密钥也兼容多余首尾空白、标准 `base64` 字符集及单个尾随 `=` 填充）。
- 服务端将凭据解码回 32 字节后计算 **`SHA-256` 摘要**存储，不保存原文。
- 同一席位的多个上报端各自持有独立凭据，不得共享同一密钥。
- 服务端不签发、不轮换、不提供找回凭据或会话登录接口；仅保存 `client_id` 无法完成上报或重试。

### GitHub OAuth 注册流程

```mermaid
sequenceDiagram
    participant C as 客户端
    participant B as 用户浏览器
    participant R as Ranking 服务端
    participant G as GitHub
    Note over C: 本地生成并持久化 32 字节 Bearer 凭据
    C->>R: POST /v1/clients/register/start（server_id、return_to?、avatar_id?、Bearer）
    R-->>C: 200 {request_id, authorize_url}（此时未建立席位）
    C->>B: 打开完整 authorize_url
    B->>R: GET /auth/github/authorize
    R-->>B: 写入 state、PKCE 与浏览器 Cookie 并跳转 GitHub（回调核销前可重开）
    B->>G: 用户同意或拒绝授权
    G-->>B: 回调至 /auth/github/callback
    B->>R: GET /auth/github/callback
    R->>G: 服务端换码并读取 GitHub 用户 ID、昵称与 avatar_url
    R-->>B: 记录结果后跳回白名单 return_to（否则展示静态完成页）
    C->>R: POST /v1/clients/register/complete（request_id、原 Bearer）
    R-->>C: 201 新席位 / 200 复用或恢复 / 202 待授权 / 业务错误
```

#### 第一步：开始注册（Start）

```http
POST /v1/clients/register/start
Authorization: Bearer <secret>
Content-Type: application/json

{
  "server_id": "550e8400-e29b-41d4-a716-446655440000",
  "return_to": "http://localhost:3001/settings?tab=ranking#status",
  "avatar_id": "12"
}
```

- `server_id`：CPA 实例的持久、非零 UUID（自动清理首尾空白，同时兼容标准 36 位连字符 `8-4-4-4-12` 与 32 位无连字符十六进制 UUID，落盘规范化为 36 位小写连字符格式，仍拒绝全零 UUID；对应 CPA 配置项 `server.server-id`，可通过 CPA 的 `GET /v8/management/server/server-id` 或任意已鉴权管理接口响应头 `X-CPA-SERVER-ID` 获取）。同一 CPA 实例下的多个采集端须提交相同 `server_id`，不要各自随机生成。
- `return_to`（可选，尽力而为的回跳提示）：可省略、传 `null` 或空白字符串，回调后返回静态中英双语完成/取消页（`200 OK`，严格 CSP，`Referrer-Policy: no-referrer`）。非空时须为不含用户信息、空格、反斜杠或控制字符的合法绝对 HTTP(S) URL，格式非法或不安全的值返回 `400 invalid_request`。仅当来源为 `localhost`、`127.0.0.1`、`[::1]`（可带本地端口）、`RANKING_PUBLIC_ORIGIN` 同源或 `RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS` 所列来源时，回调后才会 `302 Found` 原样跳回（保留路径、查询串与锚点；切勿携带密钥）；其他语法合法的 HTTP(S) 来源仍返回 `200 OK` 正常发起注册，并在回调后静默降级为静态完成/取消页，自托管客户端通过 `POST /v1/clients/register/complete` 完成绑定即可。
- `avatar_id`（可选）：无前导零的正 64 位整数十进制字符串（例如 `"12"`，字符串形式自动清理首尾空白）或正 JSON 整数（例如 `12`），须存在于 `GET /avatars/catalog.json` 目录中，用于指定当 GitHub 头像（`avatar_url`）不可用或加载失败时使用的**回退**内置头像。当用户未主动选择回退头像时（如无界面模式、自动重连恢复或同席位新增采集端），请直接**省略 `avatar_id` 或传 `null`**，切勿硬编码默认传 `"1"`——新建席位会自动使用目录默认头像（`"1"`），已有席位则会保留原回退 `avatar_id` 不被覆盖。格式错误（如 `""`、`"0"`、`0`、负数、前导零、非数字）返回 `400 invalid_request`；正整数合法但不在目录中返回 `422 invalid_avatar`。
- `200 OK` 返回 `{"request_id":"...","authorize_url":"https://ranking.example.com/auth/github/authorize?request_id=..."}`。保存 `request_id`（最长 10 分钟有效；当全站 2,000 笔容量满时，`denied`、`failed` 或最早的 `completed` 终态记录可能被提前回收，提前回收后 `complete` 返回 `410 registration_request_expired`，客户端可保留原 Bearer 凭据重新开始注册，无需等满 10 分钟），并在用户浏览器中原样打开 `authorize_url`。此步骤不创建席位也不授予写入权限。

#### 第二步：浏览器授权

- 服务端通过 `HttpOnly; SameSite=Lax` Cookie（生产 HTTPS 为带 `Secure` 的 `__Host-ranking-github-<state>`；本地回环 HTTP 联调自动降级为不带 `Secure` 的 `ranking-github-<state>`）、会话 `state` 与 `S256` PKCE 绑定浏览器会话。
- 带有 `Purpose` 或 `Sec-Purpose` 含 `prefetch` 的链接预览/预取请求会直接返回 `204 No Content`（`Cache-Control: no-store`），不消耗也不轮换授权状态。
- 在进入回调核销之前（`pending` 或 `authorizing` 且未过期），用户可重复打开 `authorize_url` 重新签发最新 `(state, 浏览器 Cookie, PKCE)`，避免远程 CLI 链接被聊天预览或误关标签页作废（单笔 `request_id` 高频刷开受每分钟 `6` 次上限保护，超限返回 `429 registration_rate_limited` 及 `Retry-After`）；进入 `verifying` 及终态后仍严格拒绝重入。
- 服务端用回调授权码向 GitHub 换取访问令牌并读取认证用户资料（`id`、`name`/`login` 与 `avatar_url`），不申请仓库或邮箱权限，也不持久化 GitHub Token。`avatar_url` 仅接受经严格白名单校验的 `https://avatars.githubusercontent.com/<path>[?<query>]`（`≤512` 字节，禁止端口、用户信息、片段、路径遍历与控制字符）；缺失或不合法时静默降级为空/`null`，不会阻断 OAuth 授权。
- 记录同意或拒绝后，服务端设置 `Referrer-Policy: no-referrer`。仅在保存的地址仍获当前白名单允许时才 `302 Found` 原样跳回（不附加参数）；否则展示静态提示页。服务端不主动请求该地址；浏览器回跳**不是**注册成功的凭证。

#### 第三步：完成注册（Complete）

```http
POST /v1/clients/register/complete
Authorization: Bearer <开始注册时的同一 secret>
Content-Type: application/json

{"request_id": "<原 request_id>"}
```

- `202 Accepted` 伴随 `Retry-After`（秒，空响应体）：等待用户授权，按提示延迟后使用原 `request_id` 和原 Bearer 重试。
- `201 Created`：创建了新的参榜席位。
- `200 OK`：复用了已有席位，或取回了此前已完成的结果。

成功响应（`client_id` 与 `avatar_id` 均为正 64 位整数的十进制字符串；`avatar_url` 为可空的白名单 GitHub 头像地址）：

```json
{"client_id": "42", "display_name": "Alice", "avatar_id": "12", "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4"}
```

**席位归属、资料同步与恢复规则：**
- **席位主键**：由 **`(GitHub 数字用户 ID, server_id)`** 唯一确定。同一组合新增上报端时共用席位；同一凭据不可改绑到其他席位。
- **账号席位上限**：默认每个 GitHub 账号最多 5 个席位（含已退出席位）。已有未封禁席位可继续绑定上报端；若账号下任一席位封禁，则拒绝创建新席位。
- **授权完成自动同步资料**：每次走完 GitHub 授权并完成绑定（含 `201 Created` 新建席位、以及 `200 OK` 已有席位重授权或退榜重回）时，服务端取本次拉取的 GitHub `name`（为空或不含可见字符时回退至 `login`），经 Unicode NFKC 规范化、清理控制/行段分隔与双向控制字符、去首尾空白并按完整码点边界安全截断至 `≤32` 码点且 `≤128` UTF-8 字节（须含可见内容），自动更新到 `clients.display_name`；同时校验并同步 GitHub 用户的 `avatar_url`（仅限 `https://avatars.githubusercontent.com/...`、`≤512` 字节；缺失或非法时降级为空串 / JSON `null`，不阻断授权）至 `clients.avatar_url`。排行榜与用户列表默认优先展示 `avatar_url`，仅当其为 `null` 或加载失败时依次回退至内置头像库（席位 `avatar_id` → 目录 `default_avatar_id` → 品牌中性图标）。若本次 `start` 显式提交了 `avatar_id`，则同步更新回退 `clients.avatar_id`；若未提交（省略或 `null`），新席位取目录默认头像（`"1"`），老席位保留原回退 `avatar_id` 不变。**客户端提醒：用户未主动选择回退头像时请省略 `avatar_id`，不要硬编码默认传 `"1"`。** 发生退榜恢复、昵称变更、`avatar_url` 变更或回退 `avatar_id` 变更时，事务提交后会自动触发异步榜单缓存刷新。允许重名，展示时按纯文本转义渲染；不单独提供日常改资料接口。
- **关闭新注册时放行老凭据**：当已配置 GitHub OAuth 且 `RANKING_REGISTRATION_ENABLED=false` 时，已在 `client_writers` 绑定过的老凭据仍可正常执行 `start` → `authorize` → `complete`（支持老设备丢包重试与退榜重回），仅陌生未绑定凭据返回 `503 registration_closed`。
- **丢包恢复**：`start` 响应丢失时用原凭据重新开始注册；`complete` 超时或丢包时，在记录尚未过期且未被容量淘汰前可用原 `request_id` 和原凭据重试；若已过期或在全站 2,000 笔容量满时被提前回收（返回 `410 registration_request_expired`），保留**原凭据**直接重新执行 `start` → 授权 → `complete`（须使用同一 GitHub 账号与 `server_id`，无需等满 10 分钟）。
- **GitHub 换码失败**：若服务端换取令牌或查询 GitHub 用户失败，该事务会被标记为 `failed`；该记录仍保留期间重试同一 `request_id` 返回 `500 internal_error`，到期或在容量满时被提前回收后返回 `410 registration_request_expired`。待上游恢复后，请使用**原 Bearer 凭据 + 新 `request_id`** 重新开始注册并授权，无需等满 10 分钟。
- **封禁、退出与撤销授权**：`disabled`（管理员封禁）无法由客户端通过重试或重新授权解除，但可由管理员解封；若主动退出的席位同时被封禁，完成新注册时返回 `403 client_disabled`。管理员解封不会自动恢复退出的席位。在 GitHub 撤销 OAuth 授权**不会**撤销已绑定的上报端；停用整个席位请调用 `POST /v1/clients/withdraw`。

### 退出席位（Withdraw）

```http
POST /v1/clients/withdraw
Authorization: Bearer <已注册的 Bearer 凭据>
```

- 返回 `204 No Content` 表示整席退出已落库（同一席位任意上报端重复调用均幂等返回 `204`；可选查询参数或如 `{}` 等小体积请求体会被忽略，绝不覆盖 Bearer 鉴权身份）。
- 退出立即阻止该席位**所有上报端**继续上报。席位仍处于退出状态时，重试已完成的注册请求会返回 `403 client_withdrawn`，不会恢复席位。下一次成功发布榜单缓存后，该席位将从全部榜单与评分参考样本中移除；其他席位不受影响。
- **如需恢复**，用同一 GitHub 账号和 `server_id` 重新执行 `start` → GitHub 授权 → `complete`，可使用本席位已有的 Bearer 或新凭据。席位未被封禁时，`complete` 返回 `200` 与原 `client_id`，同步最新 GitHub 昵称与 `avatar_url`（仅当显式传入 `avatar_id` 时更新回退头像编号），同时保留 `ranking_hidden`、历史统计及已有上报端的 `revision`。所有已绑定的上报端均可继续上报。

## UTC 日累计快照上报

```mermaid
sequenceDiagram
    participant A as 上报端 A
    participant R as Ranking 服务端（席位 42）
    participant B as 上报端 B
    Note over A,B: 各端持独立凭据 — PUT /v1/clients/report/{utc_day}
    A->>R: revision "1"，完整用量 100
    B->>R: revision "1"，完整用量 120
    Note over R: 席位当日生效快照 = 120（最后提交覆盖，不累加）
    A->>R: 原样重发 revision "1"（用量 100）
    R-->>A: 200 {"revision":"1"}（幂等确认，不覆盖 120）
    A->>R: revision "2"，完整用量 110
    Note over R: 席位当日生效快照 = 110
    A->>R: POST /v1/clients/withdraw
    R-->>A: 204（整席退出）
    B->>R: 重发旧快照或新上报
    R-->>B: 403 client_withdrawn（所有端停止上报）
```

### 上报窗口与聚合约定

- `{utc_day}` 须为 **UTC 时区**的 `YYYY-MM-DD`（非客户端本地日期），且仅允许 **UTC 今日或昨日**。未来 UTC 日期返回 `422 future_day`（与格式非法的 `422 invalid_day` 区分），已封窗的历史日期返回 `410 expired_day`。
- 每次 `PUT` 必须提交该席位、该 UTC 日的**完整累计统计**，而非单条事件或本次增量。客户端重启后须恢复当日完整汇总后再上报。
- 推荐先在本地按标准模型合并来源，每个标准模型汇总为一条记录（旧版 `service_tier` 字段会被静默忽略）。若同一份快照中出现多条指向同一标准模型的明细（含重复名称、前缀差异、大小写差异、别名或网关后缀），服务端会按加法自动合并。
- `ttft_avg_ms` 与 `latency_avg_ms` 须按耗时总和除以各自真实样本数计算（合并分组时按样本加权，切勿对各组均值再求平均）；无样本时均值传 `null`、样本数传 `"0"`，切勿补零。
- 模型名先清理首尾空白并去除最后一个 `/` 之前的前缀，再按**不区分 ASCII 大小写**匹配[模型目录](catalogs.zh.md#模型目录)（未直接命中时最多剥离两层受控白名单末尾网关模式/渠道后缀回退匹配）。未命中或单条异常模型名不计入统计，也不影响同一快照中的合法模型（非法 UTF-8、负数计数、非有限浮点与聚合溢出仍会拒绝整包）。格式合法但未命中的名称会进入服务端本地的[未匹配模型清单](catalogs.zh.md#未匹配模型清单)。

### 请求结构与校验规则

```http
PUT /v1/clients/report/{utc_day}
Authorization: Bearer <secret>
Content-Type: application/json
```

```json
{
  "schema_version": 1,
  "revision": "1",
  "reporting_client": "oh-my-cpa",
  "items": [
    {
      "model": "claude-opus-4-5",
      "total_tokens": "150000",
      "input_tokens": "100000",
      "output_tokens": "50000",
      "cache_read_tokens": "60000",
      "cache_write_tokens": "0",
      "reasoning_tokens": "10000",
      "request_count": "42",
      "success_count": "41",
      "ttft_avg_ms": 320.5,
      "ttft_samples": "41",
      "latency_avg_ms": 1850.0,
      "latency_samples": "41"
    }
  ]
}
```

下表给出标准的 13 字段明细口径（推荐用十进制字符串传递 64 位计数以避免前端精度丢失）。为兼容不同客户端实现，服务端同时接受 JSON 整数与十进制字符串形式的计数/修订号，明细可选计数字段省略或传 `null` 均按 `0` 处理（顶层 `revision` 仍拒绝 `null`），`ttft_avg_ms` 与 `latency_avg_ms` 兼容 `null`、有限非负数字及有限非负十进制数字字符串（如 `"320.5"`），并忽略未知扩展字段（含旧版 `service_tier`）；非法 UTF-8、类型错误、负数、整数溢出或尾随多余 JSON 仍会被拒绝。

| 字段 | 层级 | JSON 类型 | 约束说明 |
| --- | --- | --- | --- |
| `schema_version` | 顶层 | 整数 | 固定为 `1` |
| `revision` | 顶层 | 十进制字符串 | 本上报端当日单调递增的 int64（`0` 至 `9223372036854775807`），不接受 `null` |
| `reporting_client` | 顶层 | 字符串 / `null` | 可选公开产品标识，如 `oh-my-cpa` 或 `cpa-usage-keeper`；非空时须匹配 `[a-z0-9][a-z0-9-]{0,63}` |
| `items` | 顶层 | 数组 | 完整日快照；空数组 `[]` 清空当日已匹配统计并推进修订号 |
| `model` | 明细项 | 字符串 | 合法 UTF-8；去首尾空白与最后一个 `/` 前缀后的末段（≤128 字节、无控制字符）参与匹配，异常或未知模型静默跳过 |
| `total_tokens` | 明细项 | 十进制字符串 / 整数 / `null` | `>= input_tokens + output_tokens`（可包含未归类余量）；省略或 `null` 按 `0` 处理 |
| `input_tokens`<br>`output_tokens` | 明细项 | 十进制字符串 / 整数 / `null` | 非负 int64（省略或 `null` 按 `0` 处理） |
| `cache_read_tokens`<br>`cache_write_tokens` | 明细项 | 十进制字符串 / 整数 / `null` | `cache_read_tokens + cache_write_tokens <= input_tokens`（省略或 `null` 按 `0` 处理） |
| `reasoning_tokens` | 明细项 | 十进制字符串 / 整数 / `null` | `reasoning_tokens <= output_tokens`（省略或 `null` 按 `0` 处理） |
| `request_count`<br>`success_count` | 明细项 | 十进制字符串 / 整数 / `null` | `success_count <= request_count`；非零用量必须有 `request_count > 0`（省略或 `null` 按 `0` 处理） |
| `ttft_avg_ms`<br>`latency_avg_ms` | 明细项 | 数字、十进制字符串或 `null` | 有限且 `>= 0`（如 `320.5` 或 `"320.5"`）；样本数为 `"0"` 时自动忽略 |
| `ttft_samples`<br>`latency_samples` | 明细项 | 十进制字符串 / 整数 / `null` | 各自 `<= request_count`（省略或 `null` 按 `0` 处理） |

十进制字符串不得带 `+` 号（建议不带前导零）。每条明细及整份日快照（含重复项及未知模型）最多 `10,000,000,000,000` Token 和 `100,000,000` 次请求，均值最多 `3,600,000 ms`，有 TTFT 样本时必须提供至少 `1 ms` 的均值。缓存读写之和不得超过输入，思考 Token 不得超过输出，输入与输出之和不得超过非零总量，成功数及两种样本数分别不得超过请求数；违反任一条件返回 `422 invalid_report`。兼容总量为零时由输入和输出推导、纯 Token 用量按 `1` 次执行计入，以及总耗时缺失均值时不计该样本。

同一 CPA 实例上的不同面板应各用独立 Bearer 凭据绑定同一席位。服务端在接受该上报端的新日快照时记录其最新非空 `reporting_client`；省略、`null` 或空串不会清除已有标识。该字段不参与快照摘要，幂等重试不会更新标识。它由上报端自行声明，并通过榜单 API 公开，请勿填写实例地址或其他私密信息。

### 修订号（`revision`）、幂等与冲突处理

`revision` 是**按上报端 + UTC 日**独立维护的数据修订号（可从 `"0"` 或 `"1"` 起步，允许跳号，次日可重新起始），并非软件版本号。

| 提交情形 | 服务端行为 |
| --- | --- |
| 本端该日首次提交或更高 `revision` | 原子替换整席当日生效快照，返回 `200 {"revision":"<n>"}` |
| 同 `revision` 且与顺序无关的内容摘要一致 | 幂等返回 `200 {"revision":"<n>"}`，不覆盖现有数据，也不重新匹配模型目录 |
| 更低 `revision`，或同 `revision` 但内容不同 | 返回 `409 revision_conflict` 及本端当前十进制字符串 `revision` |

`409 revision_conflict` 会将本端当前 `revision` 放在顶层，与 `error` 并列返回：

```json
{
  "error": {
    "code": "revision_conflict",
    "message": "Report revision conflicts with the writer's current revision"
  },
  "revision": "8"
}
```

**客户端可靠性约定：**
- **推荐 `revision` 策略**：推荐使用单调递增的 UTC 毫秒时间戳作为当日 `revision`，避免客户端重装后低序号冲突；若持有当日完整权威统计并收到 `409 revision_conflict`，可读取响应顶层 `revision` 加 1 重发。
- 发送前先持久化待发的 `{utc_day, revision, payload}`；仅当 HTTP 为 `200` **且**响应中的 `revision` 与本次请求发送的值**数值相等**时才标记成功（例如合法请求 `"001"` 会回执规范形式 `"1"`）。
- 超时、连接中断或响应无法解析不代表写入失败：保留原 `revision` 与完整正文，有界退避重试。
- 更高修订号可以下调统计或删除模型项；`items: []` 会清空当日已匹配统计。**切勿用空数组表示临时采集失败，也不要拆成多次增量 `PUT`。**
- 收到 `409 revision_conflict` 时，先核对返回的 `revision` 与本地状态、排查是否存在并发写入，切勿在无法重建当日完整权威快照时盲目加号覆盖。

## 最小端到端 cURL 示例

针对已[配置 GitHub OAuth 的 HTTPS 服务](deployment.zh.md#github-oauth-app)：

```sh
# 1. 首次生成并持久化 43 字符无填充 base64url 凭据（已存在则直接复用）
SECRET_FILE="$HOME/.config/cpa-ranking/writer.secret"
install -d -m 700 "$(dirname "$SECRET_FILE")"
if [ ! -f "$SECRET_FILE" ]; then
  umask 077 && openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$SECRET_FILE"
fi
SECRET=$(cat "$SECRET_FILE")
BASE=https://ranking.example.com
SERVER_ID='替换为当前 CPA 实例的 server-id'

# 2. 开始注册（avatar_id 为可选回退头像，省略则使用目录默认头像）
#    保存返回的 request_id，并在浏览器打开 authorize_url
curl -sS -X POST "$BASE/v1/clients/register/start" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d "{
    \"server_id\": \"$SERVER_ID\",
    \"return_to\": \"http://localhost:3001/settings?tab=ranking#status\",
    \"avatar_id\": \"12\"
  }"

# 3. 在 GitHub 同意授权后完成注册；加 -i 以便查看空体 202 + Retry-After 或 200/201
REQUEST_ID='替换为返回的 request_id'
curl -isS -X POST "$BASE/v1/clients/register/complete" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d "{\"request_id\":\"$REQUEST_ID\"}"

# 4. 收到 200 或 201 后，上报当前 UTC 日完整累计快照（结构同上节请求示例）
TODAY=$(date -u +%F)
curl -sS -X PUT "$BASE/v1/clients/report/$TODAY" \
  -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' \
  -d '{
    "schema_version": 1,
    "revision": "1",
    "items": [{
      "model": "claude-opus-4-5",
      "total_tokens": "150000", "input_tokens": "100000", "output_tokens": "50000",
      "cache_read_tokens": "60000", "cache_write_tokens": "0", "reasoning_tokens": "10000",
      "request_count": "42", "success_count": "41",
      "ttft_avg_ms": 320.5, "ttft_samples": "41",
      "latency_avg_ms": 1850.0, "latency_samples": "41"
    }]
  }'

# 5. 读取公开综合总榜（无需凭据）
curl -sS "$BASE/v1/leaderboards/overall/today"
```

## 读取公开榜单与头像

### 公开榜单接口

```http
GET /v1/leaderboards/{board}/{period}
```

- `board`：`overall`、`usage`、`cost`、`cache`、`success`、`ttft`
- `period`：`today`、`yesterday`、`week`（上一完整 UTC 自然周，周一起）、`month`（上一完整 UTC 自然月）、`year`（当前 UTC 自然年）、`all`（累计）
- 支持 `GET`、`HEAD` 与 `OPTIONS`（`204 No Content`），并内置匿名公开只读 CORS 响应头（`Access-Control-Allow-Origin: *`、`Access-Control-Allow-Methods: GET, HEAD, OPTIONS`、`Access-Control-Allow-Headers: Accept, If-None-Match, Cache-Control`、`Access-Control-Expose-Headers: ETag, Retry-After`），便于第三方纯前端面板直接在浏览器中跨站拉取榜单；与 `/v1/models`、`/v1/insights/*` 共用公开只读接口限流（超限返回 `429 public_read_rate_limited`，附带 `Retry-After` 与 CORS 响应头）。
- 支持可选 `gzip` 响应压缩：当 `GET` 请求携带 `Accept-Encoding: gzip`（且 `q≠0`）且响应体不小于 `1,024` 字节时自动压缩返回，通过公开只读限流的 `GET`/`HEAD` 响应携带 `Vary: Accept-Encoding`；未声明接受 `gzip` 时返回原样未压缩 JSON。
- 附加 URL 查询参数会被忽略（不提供分页或模型筛选）。
- `client_id`、`avatar_id`、`metric` 均为十进制字符串（用量为整数，其余保留两位小数）；`avatar_url` 为可空的白名单 GitHub 头像地址（`https://avatars.githubusercontent.com/...` 或 `null`）；`rank` 为 JSON 整数，采用竞争排名（`1, 1, 3`）。仅 `overall` 条目附带 `details` 对象（`total_tokens`、`request_count`、`success_rate`、`cache_read_rate`、`ttft_mean_ms`、`latency_mean_ms`）。
- 每个榜单条目均包含 `reporting_clients`：该席位的公开面板标识，按字典序排列并去重，未上报时为 `[]`。它是席位资料，不表示该榜单周期内各面板的用量分布。
- 完整响应格式、六维评分公式与前端格式化规则见[排行榜与评分规则](leaderboards.zh.md)。

### 头像清单与图片

- 排行榜与用户界面默认优先展示每条记录同步的 GitHub `avatar_url`（前端应校验来源为 `https://avatars.githubusercontent.com` 并携带 `referrerpolicy="no-referrer"`）；当 `avatar_url` 为 `null` 或加载失败时，依次回退至内置头像库（`avatar_id` → `default_avatar_id` → 品牌中性图标）。
- `GET` / `HEAD` / `OPTIONS` `/avatars/catalog.json` 返回 `{"default_avatar_id": 1, "avatars": [{"avatar_id": 1, "path": "images/001.webp"}, ...]}`。客户端可据此解析回退头像，并可选渲染回退头像选择器（默认选中 `default_avatar_id`）；清单中 `avatar_id` 为 JSON 整数，`POST /v1/clients/register/start` 同时接受十进制字符串（推荐，与注册、榜单响应一致）与正 JSON 整数。
- 将 `path` 相对 `/avatars/` 解析（例如 `/avatars/images/001.webp`），通过 `GET` 获取 `image/webp` 二进制图片或 `HEAD` 检查响应头，切勿按 ID 自行拼接路径。清单和图片均支持 `ETag` 条件请求（`304 Not Modified`）、公开只读 CORS 响应头以及 `Cross-Origin-Resource-Policy: cross-origin`，供外部网页直接跨站展示。详见[模型、头像与品牌资源目录](catalogs.zh.md#头像目录)。

### 获取模型目录

- `GET` / `HEAD` / `OPTIONS /v1/models` 直接从内存无锁返回当前生效的模型目录原始 JSON（与 `config/models.json` 完全同构，包含 `currency`、`price_unit` 以及含 `model_name`、`alias` 与可选参考 `prices` 的 `models` 列表），不触盘、不查 SQLite。
- 响应附带 `Content-Type: application/json; charset=utf-8`、`Cache-Control: no-cache`、基于内容生成的强 `ETag: "<sha256>"`（支持 `If-None-Match` 返回 `304 Not Modified`）与匿名公开只读 CORS 响应头；不启用 gzip 压缩，保持原始字节、强 `ETag`、`304` 与 `Range` 语义不变；与 `/v1/leaderboards/*`、`/v1/insights/*` 共用公开只读接口限流（`GET`/`HEAD` 含 `304` 计入，`OPTIONS` 不计）。详见[模型、头像与品牌资源目录](catalogs.zh.md#模型目录)。

### 读取公开洞察统计（Insights）

- `GET` / `HEAD` / `OPTIONS` `/v1/insights/overview`、`/v1/insights/models` 与 `/v1/insights/models/{model}` 直接从不可变内存快照返回按 UTC 日与模型汇总的列式聚合数据（不含单席位明细与任何人数/座位数）。
- 在模型列表和模型详情中，用 `current` 展示本期累计值（含今天），用 `current_complete` 和 `previous` 计算环比（仅完整 UTC 日）。详见[模型环比迁移指南](insights.zh.md#模型环比迁移指南)。
- 响应附带 `Cache-Control: no-cache`、弱 `ETag: W/"..."`（支持 `If-None-Match` 返回 `304 Not Modified` 且不占用计算并发名额）、公开只读 CORS 响应头，并在 `GET` 响应体不小于 `1,024` 字节且客户端接受 `gzip` 时启用可选压缩（通过限流的 `GET`/`HEAD` 携带 `Vary: Accept-Encoding`）；与 `/v1/leaderboards/*`、`/v1/models` 共用公开只读接口限流。完整响应结构、查询参数、`final` 含义与花费口径详见[Insights 公开统计接口](insights.zh.md)。

### 完成标志与非保证边界

| 阶段 | 完成标志 | **不代表**什么 |
| --- | --- | --- |
| 开始注册 | 收到 `200`（含 `request_id` 与 `authorize_url`） | 已建立席位或具备上报权限 |
| 完成注册 | 收到 `201` 或 `200` | 已提交用量 |
| 日快照确认 | 收到 `200` 且回执 `revision` 与本次请求数值相等 | 已立即入榜或缓存已刷新 |
| 退出席位 | 收到 `204` | 旧榜单缓存已立即替换 |
| 读取榜单 | `200` 返回 `entries`、`start`/`end`、`generated_at` | 必然非空或缓存绝对最新 |

普通上报不触发立即重建缓存（默认每 `5m` 定时构建一轮；席位退出或成功恢复后会触发异步刷新）。轮询时应展示 `generated_at`，不要用榜单接口代替写入确认。

## 错误码、重试策略与默认限流

业务接口错误统一返回如下 JSON 信封。请按 HTTP 状态码与 `error.code` 分支处理，勿匹配 `message` 文本。反向代理和 `/readyz` 可能返回其他格式。仅以上表中对应端点的回执确认成功：开始注册为 `200`，完成注册为 `201` 或 `200`，日快照上报为 `200` 且 `revision` 匹配，退出席位为 `204`。完成注册时收到 `202` 表示仍在等待授权。

```json
{"error": {"code": "report_rate_limited", "message": "Report admission limit reached"}}
```

| 状态码 | `error.code` | 客户端处理建议 |
| --- | --- | --- |
| `202` | —（含 `Retry-After` 头） | 等待浏览器授权；按间隔用原 `request_id` 与原 Bearer 重试 `complete` |
| `400` / `422` | `invalid_request`、`invalid_source`<br>`invalid_parameter`、`invalid_day`<br>`too_many_items` | 修正参数或正文，不要原样无限重试 |
| `422` | `future_day` | 目标 `{utc_day}` 晚于服务端 UTC 今日（例如跨 UTC 零点轻微时钟偏移），短暂退避后重试即可 |
| `422` | `invalid_avatar` | 所选 `avatar_id` 不在 `/avatars/catalog.json` 目录中，刷新目录后重新选择 |
| `422` | `invalid_report` | 快照字段矛盾、超限或格式无效；修正后再提交 |
| `401` | `invalid_credential`<br>（含 `WWW-Authenticate: Bearer`） | 检查入口、凭据与注册状态，不要自动重生成新凭据 |
| `403` | `github_authorization_denied` | 本次 GitHub 授权未获批准（如用户拒绝或 OAuth 应用受限），停止流程且不自动再次拉起授权 |
| `403` | `client_disabled` | 席位已被管理员封禁，停止上报并联系部署者 |
| `403` | `client_withdrawn` | 停止上报及重试已完成的注册请求；仅在用户希望恢复席位时发起新注册 |
| `404` / `405` | `not_found`、`model_not_found`<br>`method_not_allowed` | 检查路径、模型名/别名与 HTTP 方法 |
| `408` | `request_timeout` | 上报正文未在 `5s` 内读完；退避后可重试原修订号与正文 |
| `409` | `revision_conflict`（附带 `revision`） | 核对本地持久化状态与并发写入后再修正 |
| `409` | `github_account_seat_limit` | 达到该 GitHub 账号席位上限，不能创建新的 `server_id` 席位 |
| `410` | `registration_request_expired` | 请求已过期或终态记录被提前回收；保留原凭据，如需继续参榜可直接重新开始注册并授权（无需等满 10 分钟） |
| `410` | `expired_day` | 停止补报该日期，不得把数据挪到其他日期 |
| `413` | `request_too_large` | 精简正文体积，不得拆成增量 `PUT` |
| `415` | `unsupported_media_type` | 改用 `application/json` 及 `identity` 或 `gzip` 编码 |
| `429` | `registration_rate_limited`<br>`registration_capacity`<br>`client_request_rate_limited`<br>`public_read_rate_limited`<br>`report_rate_limited`、`report_capacity` | 至少等待 `Retry-After` 秒并叠加随机抖动后重试 |
| `503` | `report_overloaded` | 保留原 `revision` 与正文，遵守 `Retry-After` 指数退避重试 |
| `503` | `registration_closed` | 暂停新注册；不影响已有端上报，也不影响未过期注册请求的完成恢复 |
| `503` | `leaderboard_unavailable` | 请求周期尚未发布过可用缓存，延迟重试，不要伪装为空榜 |
| `503` | `insights_unavailable` | 首份 Insights 内存快照尚未构建完成，延迟重试 |
| `503` | `insights_busy`（含 `Retry-After` 头） | Insights 重计算排队超时，按 `Retry-After` 叠加抖动后重试 |
| `500` / 网络 | `internal_error` | 有界退避加抖动（保留凭据 / `revision` 与正文）；若为 GitHub 换码失败，待恢复后用原 Bearer 重新生成 `request_id` |

### 默认限流与接口边界

可配置项可通过[环境变量](deployment.zh.md#环境变量参考)调整，注册事务上限与有效期为服务端固定常量；以下均不构成容量保证：

| 限制项 | 默认值 | 是否可配置 |
| --- | --- | --- |
| 注册请求体上限 | `4,096` 字节 | 可配置 |
| 开始注册请求额度 | 每来源 `20` 次、全局 `200` 次 / `1m` 窗口；最多 `10,000` 个活跃来源 | 可配置 |
| 注册事务状态 | 最长 `10m` 有效；全站最多保留 `2,000` 笔未过期事务（容量满时，`denied`、`failed` 或最早的 `completed` 终态记录可能被提前回收，之后 `complete` 返回 `410 registration_request_expired`） | 固定常量 |
| 公开只读接口（`/v1/leaderboards/*`、`/v1/insights/*`、`/v1/models`） | 每 IP / IPv6 `/64` 共 `1,200` 次、全站 `60,000` 次 / `1m` 窗口；最多 `10,000` 个活跃来源（`GET`/`HEAD` 含 `304` 计入，`OPTIONS` 不计） | 可调整每来源额度 |
| Insights 计算并发上限 | 同时最多 `2` 个计算请求（排队最长 `10s`，超时返回 `503 insights_busy`；计算与 JSON 编码完成后立即释放名额再写出响应；`304` 不占名额） | 固定常量 |
| 上报与退出认证前额度 | 每 IP / IPv6 `/64` 共 `32` 次、全站 `2048` 次 / `1s` 窗口 | 可调整每来源额度 |
| 上报正文与条目上限 | `524,288` 字节（`512 KiB`）；`1,024` 条原始模型项（匹配目录前） | 可配置 |
| 单席位上报额度（同席各端共用） | 每 `10s` 补充 `1` 个令牌，突发 `10`（单席限流拒绝不消耗全局额度） | 可配置 |
| 全局上报额度 | 每 `5ms` 补充 `1` 个令牌，突发 `400` | 可配置 |

**协议边界：**
- 每个上报端应串行调度请求并持久化待确认任务，避免进程重启丢失凭据、修订号或当日汇总。
- 内建 CORS 严格限定在匿名公开只读路由（`/v1/leaderboards/{board}/{period}`、`/v1/insights/*`、`/v1/models` 与 `/avatars/*`）；`/v1/clients/*` 与 `/v1/admin/*` 绝不输出 `Access-Control-Allow-Origin` 响应头，上报请由服务端或本地受信任进程完成。
- 当前不提供凭据找回/轮换、独立资料修改接口、席位合并、单客户端统计查询、已提交快照回查、过期日期修复或榜单分页查询接口。
- `/healthz` 与 `/readyz` 供独立运维监控使用，不属于客户端接入流程。
