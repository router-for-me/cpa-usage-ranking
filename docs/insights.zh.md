# Insights 公开统计接口

[English](insights.md) · [返回 README](../README.zh.md)

Insights 接口提供匿名、公开只读的全站 AI 用量与性能聚合数据（按 UTC 日与规范模型拆分）。所有响应均从后台定时构建的不可变内存快照现算返回（单次只读事务读取，刷新节奏与排行榜缓存错峰），请求路径不直接访问 SQLite。

## 范围与兼容规则

- **仅返回全站原始汇总**：Insights 汇总全部席位被接受的上报数据（不区分席位封禁、隐藏或退出状态，适用下述正 Token 快照过滤规则），仅返回 12 个原始指标与按当前目录估算的花费（及各模型的缓存节省）。比例、份额、均值与环比等派生指标由调用方自行计算。
- **正 Token 快照过滤口径**：构建 Insights 内存快照时，仅纳入 `total_tokens > 0` 的 `(day, model)` 日汇总条目；零 Token 的模型日（例如纯失败请求或零 Token 响应）不会进入 Insights（存在正 Token 用量的模型日仍保留该日完整汇总指标，包含其中的失败请求）。三个接口（`/v1/insights/overview`、`/v1/insights/models`、`/v1/insights/models/{model}`）——包括按日 `days` / `total`、`model_count`、`series`、`other`、`models[]`、`buckets` 与 `first_seen`——均基于该过滤后快照派生，确保 `overview`、`total`、`series + other` 与 `models[].current` 严格守恒。底层 SQLite 存储（`daily_stats`、`model_daily_stats`）与排行榜不受影响：所有被接受的上报数据仍完整入库，排行榜继续沿用各自的参榜与统计规则。
- **不公开任何人数或单席数据**：座位数、去重用户数、注册总数以及任何单个席位的数据均不会出现在 Insights 公开响应中。
- **HTTP 方法与响应头**：三个接口均支持 `GET`、`HEAD` 与 `OPTIONS`（`204 No Content`），附带公开只读 CORS 响应头（`Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: ETag, Retry-After`），与排行榜及 `/v1/models` 共用公开只读限流（`429 public_read_rate_limited`），仅在 `200` 和 `304` 响应上返回 `Cache-Control: no-cache`（`400`、`404`、`429`、`503` 等错误响应沿用全局默认的 `Cache-Control: no-store`），并在 `GET` 响应体不小于 `1,024` 字节且客户端接受 `gzip` 时启用可选压缩（通过限流的 `GET`/`HEAD` 均携带 `Vary: Accept-Encoding`）。
- 调用方应忽略 `/v1` 响应中不认识的 JSON 字段。

### 模型环比迁移指南

在 `v1.1.2` 中，`current` 只统计完整 UTC 日。现在，模型列表和模型详情接口的 `current`、`cost` 和 `cache_savings` 都计入 UTC 当天的用量。前 N 名也按含当天的总量选取，因此当天首次使用的模型就能参与排名。

展示本期累计值时使用 `current`。计算环比时，改用 `current_complete` 与 `previous` 比较，确保两期各包含 30 个完整 UTC 日。任一字段为 `null` 时，跳过环比。若需兼容旧版服务端，只有在响应中**缺少** `current_complete` 字段且 `previous` 有值时，才用 `current` 与 `previous` 比较。

## 公共格式与统计口径

### 列式结构与数值编码

三个接口统一采用列式 JSON 结构：

- 顶层 `starts`、`partial`、`final` 为等长数组，共同定义 UTC 时间轴。
- 每组列式数据（`days`、`total`、`series[i]`、`other`、`buckets`）中，每个指标字段均为与 `starts` 等长的数组。
- **整数指标**（`total_tokens`、`input_tokens`、`output_tokens`、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`、`request_count`、`success_count`、`ttft_samples`、`latency_samples` 以及 `model_count`）全部编码为十进制字符串以保留 64 位整数精度，真实为零时用 `"0"`。
- **耗时总和**（`ttft_sum_ms`、`latency_sum_ms`）编码为保留 3 位小数的字符串，真实为零时用 `"0.000"`。
- **花费字段**（`cost`、`cache_savings`）与 `cost` 排行榜保持一致（两位小数美元字符串，如 `"12.34"`，四舍五入半入至 `0.01 USD`；零花费为 `"0.00"`；缺少价格时为 `null`）。
- **`data_since` 之前**：Insights 数据从 `data_since`（UTC `YYYY-MM-DD`，启用 Insights 存储时确定，不回填历史老数据）开始积累。完全早于 `data_since` 的日期或时间桶，其所有指标与花费均为 `null`（不是 `"0"`）；跨过 `data_since` 的周桶只包含 `>= data_since` 的部分天数。

### `partial` 与 `final` 含义

- `partial[i]`：当时间桶 `i` 包含 UTC 今天（进行中）时为 `true`。
- `final[i]`：仅当时间桶 `i` 内**每一天**的原始用量均已定型时为 `true`——即日期严格早于 `report_window.closed_before_day`，且不存在尚未汇总进 `model_daily_stats` 的原始 `daily_stats` 明细。无上报、仅有空上报，或已汇总行全为零 Token（`total_tokens = 0`）的已封窗日，仍按显式零值定型（如 `"0"`、`model_count: "0"`、`final: true`）。
- UTC 昨天对应 `partial: false, final: false`：自然日虽已结束，但在 `D+2 00:00 UTC` 封窗前仍允许客户端补报修订。
- **即使 `final: true` 仍可能变化的项**：
  - `cost` 与 `cache_savings`（跟随当前模型目录调价追溯变化）。
  - `series[]` 与 `other` 的前 N 归属（前 N 按整个查询区间（含今天）排名，区间滚动或未封窗日补报可能使某个模型在 `series` 与 `other` 之间切换）。
  - 第三方轮询应通过 `ETag` / `If-None-Match` 重新验证整份响应；适合长期本地归档的是 `final: true` 桶内按模型的原始用量（通过 `top=all` 或 `/v1/insights/models/{model}` 获取；若从曾包含零 Token 模型日的旧版服务端升级，含零 Token 记录的历史已定型桶会追溯剔除这些条目，升级后需重新拉取对应桶更新本地归档）。跨过 `data_since` 的周桶只含部分天数，因此按自然周长期保存时，只应保存 `starts[i] >= data_since` 且 `final[i] == true` 的桶。

### 花费与缓存节省口径（`cost_basis: "current_catalog"`）

- 每个响应均注明 `"cost_basis": "current_catalog"`。花费按当前生效模型目录的 `prices.default` 单价（单位 `USD` / 百万 Tokens）估算，Token 拆分与缺价回退规则与 `cost` 排行榜完全一致（`uncached_input = input - cache_read - cache_write`，`output` 已包含 `reasoning` 不重复计费，`cache_read` 或 `cache_write` 缺失时回退至 `input`；非 `USD` 或非 `per_million_tokens` 目录时全部花费为 `null`）。
- 快照刷新时预先计算每个 `(day, model)` 的未舍入定点花费，跨日、跨模型汇总时先无损累加，仅在最终格式化时四舍五入至 `0.01 USD`。全站 `total.cost` 与 `overview.days.cost` 均为各已定价模型花费之和，不从全站合计反推；无价格或已从目录下架的模型自身花费为 `null`（若某日仅有缺价模型产生用量，该日汇总 `cost` 也为 `null`）。
- **`cache_savings`（缓存节省）** 按查询区间（含今天）计算：
  $$\text{cache\_read\_tokens} \times \frac{\text{default.input} - \text{default.cache\_read}}{1{,}000{,}000}$$
  与总花费不同，缓存节省严格按**原始目录字段**判断是否缺价：只要目录中 `default.input` 或 `default.cache_read` 任一为 `null`，该模型的 `cache_savings` 即为 `null`。

### 缓存验证、限流与保护边界

- **弱 `ETag` + `304`**：所有 `200` 响应均返回基于快照内容指纹与规范化参数生成的弱 ETag（`W/"..."`）。客户端携带 `If-None-Match` 命中时直接返回 `304 Not Modified`，无需重新计算，也不占用计算并发名额。
- **重计算并发上限**：同一时间最多执行 `2` 个 Insights 计算请求，其余请求排队等待，超过 `10s` 返回 `503 insights_busy` 并附带 `Retry-After`；计算并完成 JSON 编码后立即释放名额再写出响应（慢客户端下载不占名额）；`304` 不进入队列。
- **快照窗口、就绪与容错**：内存快照固定保留最近 `371` 个 UTC 日（完整覆盖 `week` 的 53 个周桶与 `overview` 的 366 天；`first_seen` 仍覆盖 `data_since` 起全部历史）。首份快照构建完成前，三个接口均返回 `503 insights_unavailable`；后续刷新失败时保留上一份快照并记录日志。
- **响应缓存**：第一版不做 HTTP 响应缓存，每次非 `304` 请求直接基于内存快照现算。

## `GET /v1/insights/overview`

返回最近 `366` 个 UTC 日（`today - 365` 至 `today`，含两端）的全站每日合计。附加查询参数会被忽略。

### 完整响应示例

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "days": {
    "total_tokens": [null, "2600000", "1800000", "300000"],
    "input_tokens": [null, "2000000", "1300000", "200000"],
    "output_tokens": [null, "600000", "500000", "100000"],
    "cache_read_tokens": [null, "1000000", "700000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "120000", "90000", "10000"],
    "request_count": [null, "70", "52", "10"],
    "success_count": [null, "69", "51", "10"],
    "ttft_sum_ms": [null, "2401.000", "1950.500", "1000.000"],
    "ttft_samples": [null, "69", "51", "10"],
    "latency_sum_ms": [null, "10000.500", "8200.250", "4000.000"],
    "latency_samples": [null, "69", "51", "10"],
    "model_count": [null, "2", "2", "1"],
    "cost": [null, "62.80", "44.80", "3.28"]
  }
}
```

*（实际响应恒包含全部 `366` 个连续 UTC 日期 `[today - 365, today]`；上例省略了 `2026-11-29` 之前早于 `data_since` 的 `null` 日期以便阅读。）*

## `GET /v1/insights/models`

返回按时间桶汇总的全站合计、前 N 模型序列、前 N 以外模型的 `other` 合计（`top=all` 时为 `null`），以及本期（含今天）所有活跃模型的明细汇总 `models[]`。

### 查询参数

| 参数 | 允许取值 | 默认值 |
| --- | --- | --- |
| `granularity` | `day`（最近 `30` 个完整 UTC 日 + 今天，共 `31` 个桶，有环比 `previous`）、`week`（最近 `52` 个完整 UTC 自然周 + 本周，共 `53` 个桶，每个桶均从 UTC 周一开始，`previous` 恒为 `null`） | `day` |
| `top` | `1`–`50` 的十进制整数或 `all` | `10` |
| `rank_by` | `tokens`、`requests`、`cost` | `tokens` |

- **参数规则**：不认识的参数忽略；认识的参数取值非法、重复出现，或查询字符串整体格式错误（例如非法 `%` 转义或分号分隔符），一律返回 `400 invalid_parameter`，不回退默认值。响应回显实际生效的 `granularity`、`top` 与 `rank_by`。
- **固定跨度**：`day` 固定返回最近 `30` 个完整 UTC 日加今天（共 `31` 个桶）；`week` 固定返回最近 `52` 个完整周加本周（共 `53` 个桶），每个桶都从 UTC 周一开始（首桶不截断），且不做环比（`previous` 恒为 `null`）。
- **本期汇总**：`models[]` 包含查询区间内自 `data_since` 起存在正 Token 用量（至少有一个 UTC 日满足 `total_tokens > 0`）的全部模型，包括仅今天活跃的模型，不含仅上期活跃或仅有零 Token 日的模型。`current`、`cost` 和 `cache_savings` 均包含今天。将各模型的 `current` 按指标相加，结果等于 `total` 所有时间桶对应指标之和。
- **前 N 选择**：`models[]` 按本期（含今天）的 `rank_by` 指标排序。用数字指定 `top`（`1`–`50`）时，所有时间桶的 `series[]` 都取该列表的前 N 个模型，其余归入 `other`。`top=all` 时，`series[]` 按相同顺序包含全部模型，`other` 为 `null`。
- **环比**：比较 `current_complete` 与 `previous`，不使用 `current`。`day` 粒度下，`current_complete` 汇总最近 `30` 个完整 UTC 日（不含今天），`previous` 汇总紧邻其前的 `30` 个完整 UTC 日。两者均为 `MetricsSummary` 对象；若上一期有任何一天早于 `data_since`，或粒度为 `week`，则两者均为 `null`。

### 完整响应示例

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "granularity": "day",
  "top": "1",
  "rank_by": "tokens",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "total": {
    "total_tokens": [null, "2600000", "1800000", "300000"],
    "input_tokens": [null, "2000000", "1300000", "200000"],
    "output_tokens": [null, "600000", "500000", "100000"],
    "cache_read_tokens": [null, "1000000", "700000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "120000", "90000", "10000"],
    "request_count": [null, "70", "52", "10"],
    "success_count": [null, "69", "51", "10"],
    "ttft_sum_ms": [null, "2401.000", "1950.500", "1000.000"],
    "ttft_samples": [null, "69", "51", "10"],
    "latency_sum_ms": [null, "10000.500", "8200.250", "4000.000"],
    "latency_samples": [null, "69", "51", "10"],
    "cost": [null, "62.80", "44.80", "3.28"]
  },
  "series": [
    {
      "model": "model-alpha",
      "total_tokens": [null, "1500000", "1200000", "300000"],
      "input_tokens": [null, "1000000", "800000", "200000"],
      "output_tokens": [null, "500000", "400000", "100000"],
      "cache_read_tokens": [null, "600000", "500000", "50000"],
      "cache_write_tokens": [null, "0", "40000", "0"],
      "reasoning_tokens": [null, "100000", "60000", "10000"],
      "request_count": [null, "50", "40", "10"],
      "success_count": [null, "49", "39", "10"],
      "ttft_sum_ms": [null, "1200.500", "1350.500", "1000.000"],
      "ttft_samples": [null, "49", "39", "10"],
      "latency_sum_ms": [null, "5000.250", "5800.250", "4000.000"],
      "latency_samples": [null, "49", "39", "10"],
      "cost": [null, "14.80", "11.80", "3.28"]
    }
  ],
  "other": {
    "total_tokens": [null, "1100000", "600000", "0"],
    "input_tokens": [null, "1000000", "500000", "0"],
    "output_tokens": [null, "100000", "100000", "0"],
    "cache_read_tokens": [null, "400000", "200000", "0"],
    "cache_write_tokens": [null, "0", "0", "0"],
    "reasoning_tokens": [null, "20000", "30000", "0"],
    "request_count": [null, "20", "12", "0"],
    "success_count": [null, "20", "12", "0"],
    "ttft_sum_ms": [null, "1200.500", "600.000", "0.000"],
    "ttft_samples": [null, "20", "12", "0"],
    "latency_sum_ms": [null, "5000.250", "2400.000", "0.000"],
    "latency_samples": [null, "20", "12", "0"],
    "cost": [null, "48.00", "33.00", "0.00"]
  },
  "models": [
    {
      "model": "model-alpha",
      "current": {
        "total_tokens": "3000000",
        "input_tokens": "2000000",
        "output_tokens": "1000000",
        "cache_read_tokens": "1150000",
        "cache_write_tokens": "40000",
        "reasoning_tokens": "170000",
        "request_count": "100",
        "success_count": "98",
        "ttft_sum_ms": "3551.000",
        "ttft_samples": "98",
        "latency_sum_ms": "14800.500",
        "latency_samples": "98"
      },
      "current_complete": null,
      "previous": null,
      "first_seen": "2026-11-30",
      "cost": "29.88",
      "cache_savings": "5.18"
    },
    {
      "model": "model-nocache",
      "current": {
        "total_tokens": "1700000",
        "input_tokens": "1500000",
        "output_tokens": "200000",
        "cache_read_tokens": "600000",
        "cache_write_tokens": "0",
        "reasoning_tokens": "50000",
        "request_count": "32",
        "success_count": "32",
        "ttft_sum_ms": "1800.500",
        "ttft_samples": "32",
        "latency_sum_ms": "7400.250",
        "latency_samples": "32"
      },
      "current_complete": null,
      "previous": null,
      "first_seen": "2026-11-30",
      "cost": "81.00",
      "cache_savings": null
    }
  ]
}
```

*（`granularity=day` 实际返回全部 `31` 个连续 UTC 日期 `[today - 30, today]`；上例省略了 `2026-11-29` 之前早于 `data_since` 的 `null` 日期以便阅读。）*

## `GET /v1/insights/models/{model}`

返回单个模型的分桶时间序列与本期汇总。`current`、`cost` 和 `cache_savings` 均包含今天；`current_complete` 与 `previous` 的完整日环比规则同 `GET /v1/insights/models`。

### 路径与查询参数

- `{model}`：不区分大小写，优先匹配数据库 `models` 表中的规范名（确保已下架或曾作为历史规范名的模型仍可查询历史曲线），未命中时再通过当前目录解析别名与受控网关后缀；均未匹配时返回 `404 model_not_found`。
- `granularity`：`day`（默认，最近 `30` 个完整 UTC 日 + 今天共 `31` 桶，有环比）或 `week`（最近 `52` 个完整周 + 本周共 `53` 个周一桶，`previous` 恒为 `null`）；参数规则同 `GET /v1/insights/models`（不认识的参数忽略；非法、重复或查询串格式错误返回 `400 invalid_parameter`）。
- **`first_seen`**：类型为 `YYYY-MM-DD | null`，表示该模型自 `data_since` 起首次出现 `total_tokens > 0` 的 UTC 日期；模型已知但尚无正 Token 日（例如尚无上报或仅有零 Token 日）时为 `null`（对应已覆盖的 `buckets` 与 `current` 返回显式零值）。

### 完整响应示例

```json
{
  "generated_at": "2026-12-02T12:00:00Z",
  "today": "2026-12-02",
  "data_since": "2026-11-30",
  "cost_basis": "current_catalog",
  "model": "model-alpha",
  "granularity": "day",
  "starts": ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"],
  "partial": [false, false, false, true],
  "final": [true, true, false, false],
  "buckets": {
    "total_tokens": [null, "1500000", "1200000", "300000"],
    "input_tokens": [null, "1000000", "800000", "200000"],
    "output_tokens": [null, "500000", "400000", "100000"],
    "cache_read_tokens": [null, "600000", "500000", "50000"],
    "cache_write_tokens": [null, "0", "40000", "0"],
    "reasoning_tokens": [null, "100000", "60000", "10000"],
    "request_count": [null, "50", "40", "10"],
    "success_count": [null, "49", "39", "10"],
    "ttft_sum_ms": [null, "1200.500", "1350.500", "1000.000"],
    "ttft_samples": [null, "49", "39", "10"],
    "latency_sum_ms": [null, "5000.250", "5800.250", "4000.000"],
    "latency_samples": [null, "49", "39", "10"],
    "cost": [null, "14.80", "11.80", "3.28"]
  },
  "current": {
    "total_tokens": "3000000",
    "input_tokens": "2000000",
    "output_tokens": "1000000",
    "cache_read_tokens": "1150000",
    "cache_write_tokens": "40000",
    "reasoning_tokens": "170000",
    "request_count": "100",
    "success_count": "98",
    "ttft_sum_ms": "3551.000",
    "ttft_samples": "98",
    "latency_sum_ms": "14800.500",
    "latency_samples": "98"
  },
  "current_complete": null,
  "previous": null,
  "first_seen": "2026-11-30",
  "cost": "29.88",
  "cache_savings": "5.18"
}
```

*（`granularity=day` 实际返回全部 `31` 个连续 UTC 日期 `[today - 30, today]`；上例省略了 `2026-11-29` 之前早于 `data_since` 的 `null` 日期以便阅读。）*
