# 存储、结算与缓存架构

[English](storage.md) · [返回 README](../README.zh.md)

服务端仅依赖单个本地 SQLite 数据库，启动时自动完成基线表结构初始化与按序事务版本迁移——无需外部数据库服务，也不预置示例参与者。

## 存储引擎、文件位置与连接池

- **内置 SQLite 引擎**：标准构建通过 `database/sql` 与 `github.com/mattn/go-sqlite3` `v1.14.53` 静态链接 SQLite `3.54.1`（已包含 3.51.3 引入的官方 [WAL-reset 修复](https://sqlite.org/wal.html#walreset)）。编译期需要 CGO 与 C 编译器，运行期不依赖宿主机 `sqlite3` 动态库。
- **数据文件路径（`RANKING_SQLITE_PATH`）**：源码默认 `data/ranking.db`，容器镜像默认 `/data/ranking.db`。严格按普通文件路径处理（会转义 URI 字符，不提供内存模式）。缺失的父目录按 `0700` 创建（受 umask 影响）；路径不可访问或文件损坏会在启动时直接失败，不会自动删除、改名或覆盖原库。
- **本地存储与 WAL 文件**：WAL 模式依赖本地文件系统协调，切勿将数据库放在 NFS/网络共享或供多副本共用。运行期间保留 `-wal` 与 `-shm` 伴随文件；离线拷贝前须先优雅停服（详见[部署、配置与运维指南](deployment.zh.md#数据权限停机与离线备份)）。

| 连接池配置 | 当前值 |
| --- | --- |
| 写连接池 | `1` 打开 / `1` 空闲（`BEGIN IMMEDIATE`） |
| 读连接池 | `8` 打开 / `4` 空闲（`mode=ro`） |
| 日志与同步 | `WAL`（打开时校验）+ `synchronous=FULL` |
| 外键约束 | 启用 |
| 锁等待超时 | `5s` |

读事务在独立的 WAL 快照上执行，不阻塞写入。HTTP 优雅停机完成后再依次关闭读写连接池。

## 核心表结构概览

启动时先在 `IMMEDIATE` 事务内幂等创建 `v1.0.0` 基线表结构与 `schema_migrations` 版本账本，随后按序逐版本在独立 `IMMEDIATE` 事务中执行未应用的增量迁移（结构/数据变更与版本号写入原子提交），并校验 `clients`、`registration_requests`、`client_writers`、`settlement_quarantine`、`model_daily_stats`、`insights_state` 和 `client_daily_model_stats` 的必需列。已有的 `v1.0.0` 数据库可就地无损升级（第 `1` 版迁移为 `clients` 与 `registration_requests` 补齐 `avatar_url` 列；第 `2` 版为 `client_writers` 增加 `reporting_client`；第 `3` 版创建 `settlement_quarantine`；第 `4` 版创建 `model_daily_stats` 与 `insights_state`，并以迁移时的 `report_window.closed_before_day` 初始化起始日 `since_day`，无水位记录时取 UTC 昨天，不回填任何历史数据，保留既有席位与历史统计）。第 `5` 版迁移创建空表 `client_daily_model_stats`。升级时仍未结算的快照会在成功结算时归档；已结算的历史明细无法从周期汇总还原。缺失必需列或高于当前二进制版本的数据库会回滚当前未完成事务并拒绝启动。

| 表名 | 主键与职责 |
| --- | --- |
| `schema_migrations` | 正整数主键 `version`；记录已应用的 `v1.0.0` 之后增量事务迁移版本（当前最新版本 `5`） |
| `clients` | 自增正整数 `id`；唯一席位 `(github_id, server_id)`；`display_name`、回退 `avatar_id`、同步的 GitHub `avatar_url`（不可用时为空串 `""`，有效时限 `https://avatars.githubusercontent.com/...` 且 `≤512` 字节）、`created_at_ms`；独立的 `disabled`、`ranking_hidden`、`withdrawn` 标志 |
| `client_writers` | `(id, client_id)` 与全局唯一 32 字节 `SHA-256` `token_hash`（不存凭据原文，不跨席位改绑）；`reporting_client` 随成功替换日快照原子更新，未上报时为空串 |
| `registration_requests` | `WITHOUT ROWID`（主键 `id`）；有界 OAuth 请求（最长 `10m` 有效、全站最多 `2,000` 笔未过期；容量满时 `denied`、`failed` 或最早的 `completed` 终态记录可能被提前回收，提前回收后 `complete` 返回 `410 registration_request_expired`），保存 `server_id`、`return_to`（省略时为空串 `""`）、可空正整数 `avatar_id`（省略时为 `NULL`）、临时 `github_id` / `display_name` / 白名单 `avatar_url`（完成后清空为 `NULL`）、摘要、state/PKCE 与完成结果 |
| `models` | 稳定正整数 ID 与唯一标准模型名映射（ID `0` 保留给内部总计；别名与价格不入库） |
| `daily_reports` | `WITHOUT ROWID`（主键 `(day, client_id)`）；席位单日父表（记录 `received_at_ms`），日结删除时级联清理版本与统计行 |
| `daily_writer_versions` | `WITHOUT ROWID`（主键 `(day, writer_id)`）；各上报端最新 `revision` 与 32 字节内容摘要 |
| `daily_stats` | `WITHOUT ROWID`（主键 `(day, client_id, model_id)`）；生效快照的 12 项原始汇总（`model_id = 0` 为全模型总计行） |
| `client_daily_model_stats` | `WITHOUT ROWID`（主键 `(day, client_id, model_id)`）；按 UTC 日、席位和模型（`model_id > 0`）归档已结算的 12 项原始汇总指标，不参与榜单或 Insights 计算 |
| `period_stats` | 主键 `(kind, start_day, model_id, client_id)`；已日结单日总计及周、月、累计（`0001-01-01`）汇总行 |
| `settlement_quarantine` | 每个 `(day, client_id)` 一行，含隔离原因、按模型归档的明细和总计指标 JSON 数组、毫秒时间戳；不参与榜单或自动重试 |
| `model_daily_stats` | `WITHOUT ROWID`（主键 `(day, model_id)`）；按 UTC 日 × 模型的永久汇总表（`model_id = 0` 为全站合计并作为该日已汇总标记），含内部统计的活跃座位数 `seat_count`、去重 GitHub 用户数 `user_count` 及 12 项原始汇总指标；永久保存，不受 `Prune` 保留清理影响 |
| `insights_state` | 单行表（`id = 1`），保存 Insights 汇总的 UTC 起始日 `since_day`（v4 迁移时取 `report_window.closed_before_day`，库里无记录时取 UTC 昨天，不回填历史） |
| `report_window` | 单行表（`id = 1`），保存单调递增的 `closed_before_day` UTC 封窗水位线 |
| `admin_accounts` | 可选的数据库普通管理员账号（仅存 bcrypt 密码哈希） |

**注册事务一致性**：浏览器回调校验并消费一次性 state、浏览器 Cookie 凭证与 S256 PKCE，向 GitHub 换码期间不持有 SQLite 写锁，也不持久化 GitHub Token。仅 `POST /v1/clients/register/complete` 在单次 `IMMEDIATE` 事务内完成席位创建与上报端绑定，异常则整体回滚。

## 串行写队列、UTC 封窗与后台日结

- **单写串行队列**：内部专用写协程串行执行上报写入与后台维护任务，默认 `128` 容量的上报待写队列与单槽维护队列（双方均有任务时交替调度），单事务默认超时 `5s`（`RANKING_REPORT_TRANSACTION_TIMEOUT`）。SQLite 锁等待响应超时、取消与优雅停机信号。
- **持久 UTC 水位线（`closed_before_day`）**：根据服务端观察到的 UTC 时间仅向前推进（至少推进至 UTC 昨日），在启动时、后台周期检查（最长 `1m`）及每笔上报事务前后推进校验。时钟回拨、重试或重启均无法重新打开已关闭日期。
- **后台日结（Settlement）**：
  - 按 `(day, client_id)` 顺序扫描早于 `closed_before_day` 的日快照。在结算不早于 `insights_state.since_day` 的某天第一个席位前，维护循环先确保该日已完成整日汇总并落库至 `model_daily_stats`：重聚合在只读连接池上执行（`daily_stats` 关联 `clients` 按 `model_id` 分组，计入所有已接受上报席位，不区分 `disabled`/`ranking_hidden`/`withdrawn` 状态），随后经串行写队列短事务再次确认不存在 `(day, 0)` 标记并写入汇总行。早于 `since_day` 的日期跳过汇总、照常结算；仅有空上报而无有效指标行的日期不写入 `model_daily_stats` 并直接放行结算；汇总失败（如聚合溢出或数据库错误）时，本轮跳过该日全部席位待冷却后重试，严格保证「先汇总、后删除」。
  - 逐席逐日单事务结转：将 12 项原始汇总累加至 `period_stats` 的周/月/累计行，并写入该席位的单日总计。同一事务将最终生效的分模型行复制到 `client_daily_model_stats`。空快照和因溢出隔离的快照既不生成单日总计，也不写入席位模型明细。
  - 同事务内删除 `daily_reports` 源行（级联清理 `daily_stats` 与 `daily_writer_versions`）；算术合并溢出时，回滚该笔已写入的周期数据，在同一事务内把原指标存入 `settlement_quarantine` 并删除待结算源行。维护日志记录一条 `settlement quarantined`，不再重试该快照。其他数据库错误仍回滚以便重试。隔离记录保留供运维排查，不自动重放或清理。
- **自然保留策略（`RANKING_SETTLED_DAY_RETENTION_DAYS`）**：由同一写协程分批清理 `period_stats` 和 `client_daily_model_stats`，不触碰未结 `daily_stats`、`model_daily_stats` 或 `insights_state`：
  - **席位单日总计和分模型明细**：默认保留 UTC 今日及此前 `30` 天（共 `31` 天，可配 `1`–`36500`）。
  - **周汇总行**：保留当前与上一完整 UTC 自然周（周一起）。
  - **月、累计汇总行与 `model_daily_stats`**：永久保留。

## 一致性读快照与原子缓存刷新

- **单事务只读合并**：候选读取在单个 `mode=ro` 事务中合并 `period_stats` 已结行与未结 `daily_stats`（年度合并已结月行与本年未结日行，累计含全部未结积压）。统计扫描阶段仅过滤可见性并读取纯数值列，合并后在同一快照内批量加载一次公开席位资料，并借部分覆盖索引 `client_writers_reporting_client` 一次有序扫描收集 `reporting_clients`（彻底消除每行相关子查询）；按模型明细（`model_id > 0`）直接顺序扫描并复用已过滤的候选集，避免百万级 `clients` 随机回表。
- **指标存储与派生**：Token 数、执行次数与耗时样本数按精确 `int64`（`INTEGER`）存储，`ttft_sum_ms` 与 `latency_sum_ms` 按 `float64`（`REAL`）存储。比例与均值直接派生而不改动底层行；分母为零返回 `null` 而非伪造零值。
- **结构化周期快照、原子发布与按周期降级**：单个串行 worker 在启动时及每 `RANKING_CACHE_REFRESH_INTERVAL`（`5m`）尝试构建 6 周期 × 6 榜单，并在每轮构建开始时固定同一份模型目录快照，确保同一 `generated_at` 下全部周期采用一致的模型档位系数与参考单价。榜单构建联合一次提取校验按模型明细同时服务 FCIS 与 `cost`，在大候选集下并行构建 6 榜并发布为**结构化不可变周期快照**：6 榜共享一份席位资料与小写搜索键，保留全部合资格席位排名（不再截断前 100 名）、`O(1)` 席位倒排索引、全榜统计摘要与默认首页懒加载预编码 + 预压缩 gzip 热页缓存（`overall` 明细仅在分页序列化当前页时格式化）。成功的周期一起原子发布；失败的周期记录日志，并保留该周期旧快照（如有）。当按模型明细行超出内存预算（默认 `2,000,000` 行或 `20 × maxCandidates`）或查询超时时，公开构建自动降级为仅读取 `model_id = 0` 总计行，确保四个基于总计的单项分榜（`usage`、`cache`、`success`、`ttft`）与中性总榜不受连带影响（`cost` 保持为空而不为未归属总计伪造费用）。构建期间的新信号合并为一轮补刷，不丢弃已构建结果。普通上报与日结不触发立即重建，管理员治理、模型目录热更新、席位退出、席位恢复（`withdrawn` 从 `1` 变为 `0`）以及重授权导致的昵称、GitHub `avatar_url` 或回退 `avatar_id` 变更均在提交后触发异步合并刷新。
- **内存保护边界**：默认单视图最多 `100,000` 个候选席位、`2,000,000` 条按模型明细行（`max(20 × maxCandidates, 2,000,000)`）、单阶段只读超时 `15s`（候选上限与超时分别由 `RANKING_STATISTICS_MAX_CANDIDATES`、`RANKING_STATISTICS_READ_TIMEOUT` 调整）。公开 `IncludeModels` 读取对连接池获取与聚合总计查询约束 `15s`，为可选按模型明细扫描分配独立 `15s` 阶段（超时则保留已读 `model_id = 0` 聚合总计并降级返回）；缓存 worker 在触发回退时使用独立截止时间执行仅总计读取，且榜单评分与构建同样使用独立有界 `ItemTimeout`，避免明细读取耗时挤占计算预算，因此单个周期的完整刷新耗时在极端降级路径下可能超过 `15s`。已发布快照估算总内存上限 `128 MiB`、最多 `32` 个构建项，属于防 OOM 安全边界而非容量保证。
