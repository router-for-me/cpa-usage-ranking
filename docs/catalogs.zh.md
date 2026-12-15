# 模型、头像与品牌资源目录

[English](catalogs.md) · [返回 README](../README.zh.md)

本文说明服务端启动加载的模型目录、内置静态头像目录以及项目品牌图标资源。

## 模型目录

服务端在打开 SQLite 或监听 HTTP 前，先同步校验本地种子目录 `config/models.json`（或 `RANKING_MODELS_PATH` 指定的文件，镜像内为 `/app/config/models.json`）。种子文件缺失、格式非法或名称冲突都会立即阻止启动。即使以纯 API 模式运行，也须随二进制一起部署 `models.json`。

打开 SQLite 后，服务端会检查与数据库同目录的持久化文件 `<filepath.Dir(RANKING_SQLITE_PATH)>/models.json`（Docker 镜像内为 `/data/models.json`；若与 `RANKING_MODELS_PATH` 清洁路径相同则跳过重复读取）：

- 若持久化文件存在、通过完整校验且至少包含一个模型，优先采用持久化目录作为初始生效快照；
- 若持久化文件不存在，则使用已校验的种子目录；
- 若持久化文件存在但为空、损坏或读取失败，仅记录 `WARN` 日志并自动回退至种子目录，不阻塞启动。

### 后台定时热更新与原子持久化

- 当配置了 `RANKING_MODELS_URL`（Go 源码默认空串关闭远程拉取；Docker 镜像默认指向 `https://raw.githubusercontent.com/router-for-me/cpa-usage-ranking/main/config/models.json`，传入 `RANKING_MODELS_URL=` 即可关闭）且 `RANKING_MODELS_REFRESH_INTERVAL > 0`（默认 `30m`）时，后台协程在启动就绪后立即异步首拉一次；首拉未成功前按 `1m` → `5m` 有界退避重试（不超过设定周期），成功后按固定周期携带 `If-None-Match` 轮询远端目录。
- 将 `RANKING_MODELS_REFRESH_INTERVAL` 设为 `0`（或 `0s`）可关闭后台定时轮询；只要仍配置了 `RANKING_MODELS_URL`，[管理员控制台](admin.zh.md)中的手动同步按钮与接口依然可用。
- 远程地址仅允许 `https://`（本地测试允许回环 `http://127.0.0.1`、`http://localhost`、`http://[::1]`），须含合法主机且禁止携带用户信息或 `#fragment`；拉取客户端限制单次超时 `10s`、响应体上限 `2 MiB`，并禁止跨协议降级或重定向至非白名单地址。
- 拉取到新内容并通过完整校验后，服务端先通过上报写队列维护槽在 SQLite 单事务内注册新增 `model_name`，再在同目录通过临时文件 + `Sync()` + `os.Rename` 原子覆盖持久化 `models.json`，最后通过 `atomic.Pointer` 无锁切换内存快照（若远端返回 `200` 且内容摘要与当前一致、但持久化文件尚不存在，也会顺手原子落盘一份）。网络错误、超时、超长响应或校验失败仅记 `WARN`，绝不污染当前生效目录。

### 公开 HTTP 接口

- `GET` / `HEAD` / `OPTIONS /v1/models`：精确路由（带尾斜杠返回 `404`，非只读方法返回 `405`），直接无锁输出当前内存中的 `models.json` 原始 JSON（与目录文件同构），不读磁盘、不查 SQLite。
- 附带 `Content-Type: application/json; charset=utf-8`、`Cache-Control: no-cache`、基于内容生成的强 `ETag: "<sha256>"`（支持 `If-None-Match` 返回 `304 Not Modified`）以及匿名公开只读 CORS 响应头；不启用 gzip 压缩，保持原始字节、强 `ETag`、`304` 与 `Range` 语义不变；与 `/v1/leaderboards/*` 共用公开只读接口限流（超限返回 `429 public_read_rate_limited`，附带 `Retry-After` 与 CORS 响应头；`GET`/`HEAD` 含 `304` 计入，`OPTIONS` 不计）。

### 解析与存储规则

- 启动与每次校验通过的热更新均会在单事务内将全部标准 `model_name` 注册到 SQLite `models` 字典表，分配稳定正整数 ID（ID `0` 保留给内部全模型总计），并保留标准名原始大小写用于落盘与展示。移除模型后历史字典行保留但不参与活跃匹配，重新加入时恢复原 ID。别名与价格不写入数据库。
- 目录查找索引统一按 **ASCII 小写**构建；加载与热更新时均严格拒绝跨模型的大小写名称/别名冲突。
- 处理[日累计快照上报](integration.zh.md#utc-日累计快照上报)时，解析器先清理首尾空白并剥离最后一个 `/` 之前的路径前缀，再仅对最终模型段校验非空、合法 UTF-8、`≤128` 字节且无控制字符。匹配时先按不区分 ASCII 大小写查找标准名与别名；若未命中，则按受控白名单最多剥离两层末尾网关模式/渠道后缀后回退匹配：
  - 冒号渠道后缀：`:free`、`:thinking`、`:online`、`:nitro`、`:floor`、`:extended`、`:beta`、`:exacto`、`:batch`
  - 方括号上下文后缀：`[1m]`、`[2m]`
  - 圆括号思考预算后缀：`(minimal)`、`(low)`、`(medium)`、`(high)`、`(xhigh)`、`(max)`、`(none)`、`(off)`、`(auto)` 或 `(<1..8 位纯数字>)`
  - 连字符思考/分层后缀：`-minimal`、`-low`、`-medium`、`-high`、`-xhigh`、`-thinking`、`-nothinking`、`-non-thinking`、`-tiered`
  - **严禁自动剥离**日期后缀、`-max` 与 `-latest`；官方日期快照、跨渠道点号/连字符变体以及 Gemini 思考强度别名（如 `gemini-4-carbon-high`）均由 `models.json` 的 `alias` 清单显式维护。
- 命中的名称与别名归并到对应标准模型 ID；未命中或单条格式异常的模型名会在聚合阶段静默跳过，不会连坐拒收同一快照中的合法模型，也不会写入 SQLite。服务端不提供逐条增删改模型的 HTTP CRUD API；管理员仅可通过 [`POST /v1/admin/models/refresh`](admin.zh.md#用户检索与榜单治理) 触发从预设 `RANKING_MODELS_URL` 同步。

### 未匹配模型清单

请在**重启或升级前**查看 SQLite 同目录下的 `unmatched-models.txt`（Docker 内为 `/data/unmatched-models.txt`）。服务启动成功后、接收上报前会清除上次的清单，并清理同目录下原子写入遗留的 `.models-<数字>.tmp` 临时文件。首次写入前没有清单是正常现象。

- 仅收集已提交快照中格式合法但未匹配的模型名称，去掉路由前缀、将 ASCII 字母转为小写，去重排序后每行一个。文件不含席位 ID、用量或上报正文。名称来自上报端，收录前仍需人工核实。
- 上报时只在内存中记录名称。后台每 10 分钟合并一次已有文件，移除当前目录已能匹配的名称，内容变化时才原子替换文件。目录热更新后，即使没有新上报，也会在下一轮检查清单。
- 待写集合和文件各最多保留 8,192 个不同名称。该清单仅供排查，超限名称可能丢失。停机时不补写，尚未落盘的名称会被丢弃。文件异常不影响上报，写入失败会在下一轮重试。

### 文件格式与参考价格

- 顶层字段：可选参考元数据 `currency`（默认 `"USD"`）、`price_unit`（默认 `"per_million_tokens"`）以及必填 `models`（每项包含必填 `model_name` 与可选 `alias`、`prices`）。使用其他 `currency` 或 `price_unit` 的自定义目录仍可加载用于模型匹配，但总价榜仅对 `USD` + `per_million_tokens` 启用计价。
- 模型名与别名全局无大小写冲突，别名不能占用其他模型的标准名或别名。
- `prices` 可选地将 `default`、`priority`、`flex` 映射为 `{input, output, cache_read, cache_write}` 非负十进制字符串（缺失或 `null` 表示未知，`"0"` 表示显式免费；缺失的档位不继承 `default`；未知档位或 `null` 档位会被忽略）。
- 价格档位仅作目录元数据参考，**不是**上报或统计维度（日快照中若携带 `service_tier` 会被静默忽略），服务端不执行真实计费或结算；仅 `default` 档位会在构建榜单时用于综合总榜的模型档位系数/缓存支持标记，以及总价榜（`cost`）的参考美元总价估算（详见[排行榜与评分规则](leaderboards.zh.md#总价榜计算规则cost)）。
- `config/model-sources.json` 记录随库发布参考价格的来源链接、定价口径（凡厂商发布过官方标准美元单价——含官方已下架但历史公布过的官方标准价——一律采用厂商官方价而不使用第三方转售平台价；排除各厂商限时促销优惠价；分时长 `cache_write` 取短周期 TTL；仅在厂商从未公布美元按量标准价时参考 `models.dev` / `litellm`）与采集日期；运行时仅加载 `config/models.json`。

## 头像目录

排行榜与用户列表默认优先展示每个席位经 GitHub OAuth 同步并校验的 `avatar_url`（仅限 `https://avatars.githubusercontent.com/...`）。服务端二进制内置 `internal/avatars/assets/catalog.json` 与 66 张 `128×128` WebP 静态头像（`images/001.webp`–`images/066.webp`，默认 ID 为 `1`，来源说明见 [PROVENANCE.md](../internal/avatars/assets/PROVENANCE.md)）作为内置**回退头像库**——当 `avatar_url` 为 `null` 或在浏览器中加载失败时，依次回退至席位 `avatar_id`、目录默认头像与品牌中性图标。运行时无需外部目录；客户端可读取 `/avatars/catalog.json` 解析回退头像或渲染可选回退头像选择器，并在 [`POST /v1/clients/register/start`](integration.zh.md#第一步开始注册start) 提交可选的十进制字符串 `avatar_id`（重新授权时若用户未主动修改回退头像请省略 `avatar_id`，以免覆盖老席位已有 `avatar_id`）；不支持自定义上传或独立修改头像接口。

### 公开 HTTP 接口

- `GET` / `HEAD` / `OPTIONS /avatars/catalog.json`：返回 `{"default_avatar_id": 1, "avatars": [{"avatar_id": 1, "path": "images/001.webp"}, ...]}`，带 `Cache-Control: no-cache`、内容 `ETag`、公开只读 CORS 响应头与 `Cross-Origin-Resource-Policy: cross-origin`。
- `GET` / `HEAD` / `OPTIONS /avatars/{path}`：返回 WebP 图片二进制，带 `Cache-Control: public, max-age=3600, must-revalidate`、`ETag`、条件请求 `304 Not Modified`、公开只读 CORS 响应头与 `Cross-Origin-Resource-Policy: cross-origin`。
- 仅暴露清单白名单内的文件；目录、来源文件、未知路径及路径穿越均返回 JSON `404`。`/assets/` 为前端独立静态命名空间。

### 清单格式与扩展约定

- `avatars` 不能为空；每个 `avatar_id` 须为唯一正 `int64`（为兼容前端须不超过 JS 安全整数 `9007199254740991`）；`default_avatar_id` 必须存在于列表中。
- `path` 须为匹配 `^images/[a-zA-Z0-9_./-]+$` 的相对普通文件路径，不含 `.` 或 `..`。
- **维护约定**：扩展头像时直接追加文件与条目并重新构建。切勿对已发布 ID 重新编号、将旧 ID 改指其他图片，或删除仍被数据库席位引用的文件。

## 品牌图标资源

品牌标志由暖色至紫色的圆角底块、三阶珊瑚色阶梯与角落紫点组成（纯视觉标志，非实时状态灯）。

- **README 横幅**：`assets/ranking-logo-light.svg`、`assets/ranking-logo-dark.svg`
- **Web 与图标源文件**：`assets/ranking-logo.svg`、`web/public/assets/brand/logo.svg`、`web/public/assets/brand/project-icon.svg`、`web/public/favicon.svg`
- **导出的位图资源**：`web/public/assets/brand/project-icon-{180,192,512}.png`、`web/public/assets/brand/favicon-{16,32,48}.png`、`web/public/assets/brand/favicon.ico`

位图产物已随 SVG 源文件一同提交，常规构建直接使用这些文件。修改 SVG 源文件后，确保 `PATH` 中有 Chromium，再执行下面的生成命令。可以用 `CHROMIUM_BIN` 指定可执行文件。

```sh
npm --prefix web run icons:generate
```
