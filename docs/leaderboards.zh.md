# 排行榜与评分规则

[English](leaderboards.md) · [返回 README](../README.zh.md)

`GET /v1/leaderboards/{board}/{period}` 仅从内存原子发布的不可变周期快照读取最新一轮完整构建结果。支持的榜单为 `overall`、`usage`、`cost`、`cache`、`success`、`ttft`，支持的周期为 `today`、`yesterday`、`week`、`month`、`year`、`all`。后端快照保留全部合资格席位的完整排名（不再截断前 100 名），支持分页（`limit`、`offset` 或 `page`）、全榜昵称筛选（`q`）与 `ETag` / `304 Not Modified` 条件请求；未识别的附加 URL 查询参数仍会被静默忽略。

## 响应格式

```json
{
  "board": "usage",
  "period": "today",
  "start": "2026-12-31",
  "end": "2027-01-01",
  "generated_at": "2026-12-31T12:00:00Z",
  "total": 1280,
  "total_participants": 1280,
  "offset": 0,
  "limit": 100,
  "has_more": true,
  "summary": {
    "total": 1280,
    "leader_client_id": "42",
    "leader_metric": "9007199254740993",
    "min_metric": "100",
    "max_metric": "9007199254740993",
    "median_metric": "420000"
  },
  "top_entries": [
    {
      "rank": 1,
      "client_id": "42",
      "display_name": "Example",
      "avatar_id": "1",
      "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4",
      "reporting_clients": ["cpa-usage-keeper", "oh-my-cpa"],
      "metric": "9007199254740993"
    }
  ],
  "entries": [
    {
      "rank": 1,
      "client_id": "42",
      "display_name": "Example",
      "avatar_id": "1",
      "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4",
      "reporting_clients": ["cpa-usage-keeper", "oh-my-cpa"],
      "metric": "9007199254740993"
    }
  ]
}
```

### 查询参数（分页与全榜搜索）

| 参数 | 说明 | 默认值 / 约束 |
| --- | --- | --- |
| `limit` | 每页返回条数 | 默认 `100`，允许范围 `1`–`500` |
| `offset` | 0-based 偏移量 | 默认 `0`，允许范围 `0`–`10,000,000`；与 `page` 互斥 |
| `page` | 1-based 页码（换算为 `(page - 1) * limit`） | 允许范围 `1`–`1,000,000`；与 `offset` 互斥 |
| `q` | 按 `display_name` 大小写不敏感子串筛选全榜 | 忽略首尾空白，最长 `100` 个 Unicode 字符；搜索并发受限，过载返回 `503 leaderboard_busy` 与 `Retry-After` |

- 无参请求（或 `offset=0&limit=100` 且无 `q`）默认返回第 1 页前 100 名（兼容旧面板并防止大响应带宽放大），且命中周期快照内的预编码 JSON 与预压缩 gzip 热页缓存，实现零重复序列化与零重复压缩。
- `total` 为当前筛选条件下命中的总条数；`total_participants` 为该榜未筛选时的全榜参榜总人数；`has_more` 指示是否仍有后续分页；`summary` 携带全榜统计极值与精确中位数（空榜时为 `null`）；`top_entries` 携带该榜前 3 名（空榜时为 `[]`），供分页浏览时保持领奖台与进度条比例一致。
- 响应附带 `Cache-Control: no-cache` 与弱 `ETag`，支持 `If-None-Match` 命中 `304 Not Modified`（在执行搜索扫描与 JSON 编码前即完成判定）。
- `start` 包含、`end` 不包含，均为 UTC 日期（`all` 使用 `start: "0001-01-01"`、`end: null`）。
- `generated_at` 为本轮缓存构建的 UTC 开始时间，而非客户端最后上报时间。
- `client_id`、`avatar_id` 与 `metric` 均为十进制字符串以保留完整精度；除 `usage` 为整数外，其余指标保留两位小数。`rank` 为 JSON 整数。昵称按纯文本渲染。`avatar_url` 为可空的白名单 GitHub 头像地址（经 GitHub OAuth 同步时为 `https://avatars.githubusercontent.com/...`，不可用时为 `null`）；客户端默认优先展示 `avatar_url`，仅当其为 `null` 或加载失败时回退至内置[头像目录](catalogs.zh.md#头像目录)中的 `avatar_id`。
- `reporting_clients` 是该席位各上报端最新非空面板标识的去重排序列表，未上报时为 `[]`。该列表不随榜单周期变化，也不参与排名计算；随常规缓存刷新更新。
- 空榜返回 `200` 与 `entries: []`、`summary: null`、`top_entries: []`；所请求周期尚无可用快照时返回 `503`（`leaderboard_unavailable`）；非法 `board`、`period` 或受控查询参数返回 `400`（`invalid_parameter`），未识别附加查询参数会被静默忽略；超过公开只读限流返回 `429`（`public_read_rate_limited`，附带 `Retry-After` 与 CORS 响应头）。`GET` 请求携带 `Accept-Encoding: gzip`（且 `q≠0`）且响应不小于 `1,024` 字节时自动以 gzip 压缩返回，通过限流的 `GET`/`HEAD` 响应携带 `Vary: Accept-Encoding`。刷新失败的周期保留其旧快照、原始周期边界和 `generated_at`，不阻断其他周期更新。
- 响应不暴露凭据、摘要、独立的 `github_id` 字段、CPA `server_id`、IP 地址或各分项得分拆解（注：来自 `avatars.githubusercontent.com` 的标准 GitHub `avatar_url` 路径本身可能包含公开的 GitHub 数字用户编号）。

### 单席位跨榜汇总

`GET /v1/leaderboards/{board}/{period}/participants/{client_id}` 直接从同一周期内存快照按 `O(1)` 倒排索引返回指定席位在五个公开展示榜（`usage`、`cost`、`cache`、`success`、`ttft`）中的真实排名、指标、各榜全量统计摘要（`board_summaries`）以及当前 `{board}` 榜首在五个维度上的参考指标（`reference_leader` 与 `reference_metrics`）：

- 支持 `GET`、`HEAD`、`OPTIONS`、公开只读限流、gzip 压缩与 `ETag` / `304 Not Modified`。
- `client_id` 须为规范正整数（无前导零），非法返回 `400 invalid_parameter`；该席位在所选周期内无任何上榜记录时返回 `404 participant_not_found`。
- 未进入某个分榜的维度在 `standings` 中显式返回 `null`。前端详情弹窗在任意分页下仅凭此单次轻量请求即可绘制精确五维雷达，无需拉取其余四个完整榜单。

### 综合总榜明细（`details`）

仅 `overall` 条目额外包含 `details` 对象，与综合分源自同一周期和同一轮缓存：

```json
{
  "total_tokens": "100",
  "request_count": "4",
  "success_rate": "75.00",
  "cache_read_rate": "35.71",
  "ttft_mean_ms": "75.00",
  "latency_mean_ms": null
}
```

| 字段 | 含义 |
| --- | --- |
| `total_tokens` | 精确总 Token 数（int64 十进制字符串） |
| `request_count` | 精确已接纳执行次数（int64 十进制字符串） |
| `success_rate` | 实际 `success_count / request_count × 100`（**不是** Wilson 成功率得分） |
| `cache_read_rate` | `cache_read_tokens / input_tokens × 100`；无输入 Token 时为 `null` |
| `ttft_mean_ms` | `ttft_sum / ttft_samples`（毫秒）；无样本或均值非正时为 `null` |
| `latency_mean_ms` | `latency_sum / latency_samples`（毫秒）；无样本或均值非正时为 `null` |

比例（`"0.00"`–`"100.00"`，自动钳制在 `[0, 100%]` 内）与均值均为保留两位小数的字符串。跨日均值按耗时总和除以总样本数加权计算，而非对每日均值再平均。实测零比例保持 `"0.00"`，缺失值与非正耗时均值为 JSON `null`（页面显示 `—`）。其他分榜不包含 `details`。

## 统计周期与参榜资格

| 周期 | 页面名称 | UTC 范围（左闭右开 `[start, end)`） |
| --- | --- | --- |
| `today` | 今日 | 当前 UTC 自然日 `[今日, 明日)` |
| `yesterday` | 昨日 | 前一 UTC 自然日 `[昨日, 今日)` |
| `week` | 周榜 | 上一完整 UTC 自然周（周一起）`[上周一, 本周一)` |
| `month` | 月榜 | 上一完整 UTC 自然月 `[上月 1 日, 本月 1 日)` |
| `year` | 仅 API | 当前 UTC 自然年（合并已结月汇总与本年未结日快照） |
| `all` | 仅 API | 历史累计全量统计 |

- 由于上报窗口开放 UTC 昨日，周一的 `week` 与月初 1 日的 `month` 在昨日封窗前仍可能随修订更新。
- 参榜资格要求席位处于**未封禁、未下榜、未退出**状态，且在所选 UTC 周期内至少有 1 次已接纳执行，并满足 `success_count > 0` 或 `total_tokens > 0`（排除零成功且零 Token 的纯失败席位；不设最低样本数或成功率下限）。四个基于全模型总计的单项分榜（`usage`、`cache`、`success`、`ttft`）与 `overall` `details` 仍使用全模型总计行（`model_id = 0`）；`overall` 综合分与 `cost` 总价榜在同一只读快照中附带读取按模型明细行（`model_id > 0`），其中 `overall` 对未被明细覆盖的余量归入中性兜底行，而 `cost` 仅对通过守恒校验的 `model_id > 0` 明细行计价，绝不为未归属总计伪造费用。
- 资料、状态标志与统计数据在同一只读 SQLite 快照中读取；封禁、下榜与退出席位在候选上限和评分参考计算**之前**即被过滤。
  - 下榜（`ranking_hidden`）仍允许上报；封禁（`disabled`）与[主动退出](integration.zh.md#退出席位withdraw)会拒绝上报。详见[管理员控制台](admin.zh.md)与[存储与缓存架构](storage.zh.md)。

## 六维评分与排序规则

| 榜单 | 指标 | 资格与排序方向 |
| --- | --- | --- |
| `overall` | 0–100 综合分 | 所有有资格席位；按百分之一分整数降序 |
| `usage` | 已匹配模型的 `total_tokens` | 需 `total_tokens > 0`；按精确 int64 降序 |
| `cost` | 预估参考总价（`USD`） | 需通过守恒校验的 `model_id > 0` 明细按 `models.json` `default` 单价计算的费用严格大于零；按发布美分值（`0.01 USD`）降序 |
| `cache` | `cache_read_tokens / input_tokens × 100` | 需 `input_tokens > 0`；降序 |
| `success` | 双侧 95% Wilson 置信下界（`0`–`100` 分） | 需 `success_count > 0`；降序 |
| `ttft` | 实测平均首字延迟（`ms`） | 需 `ttft_samples > 0` 且均值严格大于零；**升序**（越低越靠前） |

### 总价榜计算规则（`cost`）

每轮榜单缓存构建时，`cost` 使用本轮固定的只读 `models.json` 目录（`prices.default`，单位为每百万 Token 美元单价）与精确十进制整数算术汇总每位席位的预估美元总价：

- 仅当生效目录声明（或缺省默认）`currency: "USD"` 且 `price_unit: "per_million_tokens"`（忽略首尾空白与 ASCII 大小写）时启用总价榜计价；声明其他币种或计价单位的自定义目录仍可正常加载用于模型匹配与相对档位评分，但 `cost` 榜保持为空，避免将非美元或非百万 Token 单价错误换算为美元展示。
- 对每条通过守恒校验的 `model_id > 0` 明细行，Token 不重复计费：`cache_read_tokens` 与 `cache_write_tokens` 钳制在 `input_tokens` 范围内，普通未命中输入为 `uncached_input = input_tokens - cache_read_tokens - cache_write_tokens`；`output_tokens` 已包含 `reasoning_tokens`，统一按 `default.output` 计价一次；未分类余量（`total_tokens - input_tokens - output_tokens`）不猜测计价。
- 当 `default.cache_read` 或 `default.cache_write` 为 `null`（例如按普通输入价计费缓存写入或不支持提示词缓存的模型）时，对应 Token 类别自动回退至同模型 `default.input` 单价；未定价模型、显式免费（`"0"`）模型、非 `default` 档位（`priority`/`flex`）以及未归属的 `model_id = 0` 兜底行（含明细读取超预算降级）计为 `$0` 且不导致构建失败。
- 各模型精确费用累加后按**四舍五入保留两位小数（`0.01 USD`）**输出不含货币符号的十进制字符串（如 `"123.45"`）。仅舍入前存在严格大于零已定价消耗的席位进入 `cost` 榜（排除纯免费与纯未定价席位）。结果基于官方标准价目录估算，不构成真实账单。

### 综合总榜公式（FCIS — 满分 100 分）

`overall` 总榜采用**公平场景与算力校准综合分（FCIS）**，兼顾多轮长上下文 Agent、无状态批处理翻译、深度推理、非流式调用以及开源/免费/旗舰模型等真实异构场景，并在机制上防省略未分类 Token 套利、防独占模型自定标、防选择性删除耗时指标及防零成功毒化：

1. **等效算力工作量（$W_i$）**：
   - 每个标准模型根据 `models.json` 的 `default` 参考单价（$u_m = P^{\text{in}}_m + 0.25\, P^{\text{out}}_m$，在对数域按 $\ln(0.8\,P^{\text{in}}_m + 0.2\,P^{\text{out}}_m) + \ln(1.25)$ 计算以避免 `float64` 溢出）派生温和压缩的**模型档位系数** $\tau_m$：显式免费模型（`"0"`/`"0"`）取 `0.35`，缺少完整 `default.input` 与 `default.output` 的模型（或未归属 `model_id = 0` 兜底行）取中性 `1.00`，极端溢出单价封顶 `1.80`（且不拉偏目录中位数），其余有限正价模型相对目录中位数 $u_{\text{med}}$ 取 $\operatorname{clamp}((u_m / u_{\text{med}})^{0.25},\; 0.50,\; 1.80)$。
   - 缓存支持标记（`CacheCapable`）完全由模型目录稳定决定：仅当 `default.input` 与 `default.output` 均已标定且 `default.cache_read == null` 时视为不支持缓存；其余模型（含缺价/半缺价与 `model_id = 0` 兜底行）默认支持缓存。实测 `cache_read_tokens` 绝不会反转模型分支。
   - 对支持缓存且 `input_tokens > 0` 的模型，根据单次请求均输入深度 $\bar{I}_{i,m} = I_{i,m} / \max(1, N_{i,m})$ 与输出输入比 $O_{i,m} / I_{i,m}$ 估算场景期望缓存率：
     $$\pi_{i,m}^{\text{exp}} = 0.94 \cdot \frac{\bar{I}_{i,m}}{\bar{I}_{i,m} + 8000} \cdot \frac{1}{1 + 4\,(O_{i,m} / I_{i,m})}$$
   - 按目录物理中位权重汇总等效算力（缓存折算使用场景期望 $\pi_{i,m}^{\text{exp}}$ 而非实测命中，确保优化缓存命中率严格单调增分；未分类余量 $U_{i,m} = \max(0, T_{i,m} - I_{i,m} - O_{i,m})$ 保守按 `0.10×` 折算以防止省略 `input_tokens` 套利；输出含思考 `5.0×`）：
     $$W_i = \sum_m \tau_m \Big( I_{i,m}(1 - 0.90\,\pi_{i,m}^{\text{exp}}) + 0.10\, U_{i,m} + 5.0\, O_{i,m} \Big)$$
     （目录标记不支持缓存的模型取 $\pi_{i,m}^{\text{exp}} = 0$）。若席位按模型明细相对 `model_id = 0` 总计不满足整数守恒或累加溢出，自动安全回退至权威 `model_id = 0` 总计行。

2. **定标参考集与等效算力规模分（`40` 分，$U_i \in [0, 1]$）**：
   - 仅**合规定标席位**（双侧 95% Wilson 下界 $w_i^- \ge 0.65$ 且有效 `success_count >= 30`）参与规模前沿 $W_{\text{ref}}$ 与各模型/全局响应基线定标，防止零成功或严重失稳席位毒化健康用户的评分。
   - 规模分采用无量纲前沿对数归一化，配合单巨鲸截尾（$4\,W_{(2)}$）与周期保底锚点（`day`: `80M`、`week`: `250M`、`month`: `600M`、`year`/`all`: `800M` 等效单位），免疫长尾轻度用户稀释：
     $$W_{\text{ref}} = \max\!\big(W_{\text{floor}},\; \min(W_{(1)},\; 4\, W_{(2)})\big), \qquad U_i = \min\!\left(1,\; \frac{\ln(1 + 500 \cdot W_i / W_{\text{ref}})}{\ln(501)}\right)$$

3. **可靠性分（`28` 分，$Q_i^{\text{rel}} \in [0, 1]$）**：基于双侧 95% Wilson 置信下界 $w_i^-$ 的高可用敏感曲线（聚焦 `95%–100%` 成功率差异）：
   $$Q_i^{\text{rel}} = 0.40\, w_i^- + 0.60 \cdot \frac{1}{1 + (1 - w_i^-) / 0.05}$$

4. **留一分层标准化响应分（`18` 分，$Q_i^{\text{spd}} \in [0, 1]$）**：采用间接标准化（$O/E$）+ **留一（Leave-One-Out, LOO）**基准与层次经验贝叶斯收缩：
   - 每个合规定标席位按每模型最高 `500` 样本的投票上限汇入模型基线池（防止单大户垄断基准）。评估席位 $i$ 时，通过数值稳定的前缀/后缀均值从模型基线池与按目录中性档位锚点 `1.0` 归一化的全局中位数先验（按 $\max(0.25, \tau_m)$ 缩放并按 `3` 席位先验向默认常数 TTFT `3000 ms` / E2E `10000 ms` 收缩，完全不受被评估席位自身模型集合影响）中精确排除席位 $i$ 自身贡献；模型池再以 $\kappa_{\text{model}} = 50$ 向 $\text{prior} \cdot \max(0.25, \tau_m)$ 收缩。
   - 每行负载因子钳制在 `[0.50, 2.50]`，平滑常数分别为 `10000`（TTFT 负载 $q_{\text{TTFT}} = (I_{\text{effTTFT}} + 2\,R) / \max(1, N)$，支持缓存模型 $I_{\text{effTTFT}} = I(1 - 0.85\,\pi^{\text{exp}})$）与 `20000`（E2E 负载 $q_{\text{lat}} = q_{\text{TTFT}} + 4\,O / \max(1, N)$），无同行默认负载 `20000` / `40000`。
   - **逐模型独立计分、双通道隔离与保守部分覆盖单调门控**：每个模型行先独立计分，再按固定请求份额（$N_{i,m} / N_i$）加权汇总，TTFT（`70%`）与 E2E 延迟（`30%`）严格隔离在各自通道且绝不用聚合 E2E 均值代填 TTFT 槽位。单通道有效覆盖率为 $\text{cov} = \min(1, \text{samples}_m / N_{i,m}) \cdot (S_i / N_i)$：
     - 当该通道覆盖了该模型行的全部上报请求（$\text{samples}_m \ge N_{i,m} > 0$，因上报允许失败请求同时附带耗时至多 $N_{i,m}$）时，综合样本置信度 $\frac{n}{n + 30}$ 与同模型同行置信度 $0.25 + 0.75 \cdot \frac{w_{\text{peer}}}{w_{\text{peer}} + 100}$ 将 $O/E$ 向 `1.0` 收缩并映射为 $q_{\text{OE}} = 1 / (1 + \widehat{\text{OE}})$，得 $\text{cov} \cdot (0.20 + 0.80\, q_{\text{OE}}) \in [\text{cov}\cdot 0.20,\; \text{cov}\cdot 1.00]$。
     - 当仅部分覆盖上报请求（$\text{samples}_m < N_{i,m}$）时，按与剩余均值无关的保守基线 $\text{cov} \cdot 0.20$ 计分。由此无论是否包含失败请求耗时，也无论从全覆盖还是部分覆盖删除任意慢耗时样本（哪怕是任意大的极端离群值），均绝不会提高响应分；真实非流式（`stream: false`）与混合流式客户端仍完整获得严格高于剥离耗时指标（`0` 分）的正响应分。

5. **场景校准缓存效率分（`14` 分，$Q_i^{\text{cch}} \in [0, 1]$）**：
   - 全席位所有行均未上报任何分类 `input_tokens` 时直接得 `0` 分。
   - 否则按支持缓存输入、目录不支持缓存输入与未分类余量共同加权，确保省略低缓存率模型行的 `input_tokens` 绝不增分：
     - 支持缓存模型输入（`cacheableInput > 0`）：将支持缓存行上的未分类余量保守视作零命中的潜在输入一并计入汇总（`cacheableInput + cacheableUnclassified`），再以 `500,000` 输入 Token 先验向综合期望缓存率收缩得到 $\hat{r}_i$，按实测未命中率相对期望未命中率 $1 / (1 + (1 - \hat{r}_i) / \max(0.02, 1 - \pi_i^{\text{exp}}))$ 计分。
     - 目录不支持缓存模型输入（`nonCacheableInput > 0`）：保底中性 `0.50`，若实测出现缓存命中则按 `0.50 + 0.50 * min(1, observedCacheRead / nonCacheableInput)` 单调正向加成至 `1.00`，杜绝 `0 -> 1` 断崖掉分。
     - 未分类余量在最终分母保留且分子计 `0`。

6. **统计样本成熟度门控与非补偿失稳护栏**：
   - 三个质量项受与周期跨度无关的统计成熟度门控 $M_i = \frac{S_i^{\text{succ}}}{S_i^{\text{succ}} + 60} \cdot \frac{W_i}{W_i + 3{,}000{,}000}$ 约束，防止极小样本刷满质量分。
   - 当 $w_i^- < 0.65$ 时，对整张总分施加非补偿失稳护栏 $R_{\text{guard}} = (w_i^- / 0.65)^{0.85}$（零成功得 `0.00`）。

四个加权项（经门控与护栏后对应 `40`、`28`、`18`、`14` 满分）各自按**四舍五入保留两位小数（`0.01` 分）**后再求和；缺失分项不向其他项重分配权重。

### 舍入、并列与分页

- `cost`、`cache`、`success` 与 `ttft` 指标在排序与发布前先四舍五入至两位小数，发布值相等即判定并列。
- 并列采用标准竞争排名（`1, 1, 3`），同分项按稳定的 `client_id` 确定顺序且不改变名次。
- 每个榜单在完成全部候选与参考样本计算后**保留全部合资格席位**（仅受系统级候选与内存保护上限约束，不再硬截断前 100 名），HTTP API 通过 `limit` / `offset`（或 `page`）按页输出。
- 榜单数据来自客户端自主上报，不构成真实性认证或 SLA 性能承诺。

## Web 前端展示规则

- 前端页面提供五个公开榜单（`usage`、`cost`、`cache`、`success`、`ttft`）的 `today`、`yesterday`、`week`、`month` 视图（默认 `usage/today`；后端暂留 `overall` API 供下游迁移），支持服务端分页（可切换每页 `50` / `100` 条、页码导航与跳页、悬停预取目标页与 `/` URL 查询参数同步）以及全榜防抖服务端搜索；清晰区分加载、空榜与错误状态，切换或重试失败时保留结果保持自身榜单、周期与 `generated_at` 标签。
- 列表进度条比例始终依据全榜 `summary` 真实极值计算，翻页后仍准确反映相对全榜榜首的比例；首屏以外的行与 Bento 卡片启用 `content-visibility: auto` 延迟离屏绘制；点击任意名次选手打开详情弹窗时通过 `O(1)` 单席位跨榜汇总接口渲染精确五维雷达与全榜百分位。
- 参与者头像默认优先加载经白名单校验的 GitHub `avatar_url`（附带 `referrerpolicy="no-referrer"`）；当 GitHub 头像缺失或加载失败时，依次平滑回退至席位内置头像库 `avatar_id`、目录默认头像与品牌中性图标。
- 数值列使用等宽数字对齐。Token 与请求数采用紧凑 `K`（`1,000`）、`M`（`1,000,000`）、`B`（`1,000,000,000`）单位，通过精确 `BigInt` 整数缩放后保留两位小数，不经过 JavaScript `Number` 转换 int64 计数。总价始终显示完整美元金额，使用千分位分隔并保留两位小数（`$1,234,567.89`）。悬停提示保留原始精度并标明 `USD`。
- 耗时在 `ms`、`s`、`m`、`h`、`d` 间自适应切换；正的亚毫秒值显示 `<1 ms`（四舍五入为 `0.00` 时显示 `0 ms`），缺失或非正值显示 `—`。数字与单位以空格分隔（如 `1.20 B`、`99.00 %`、`1.75 s`）。
- 紧凑格式仅用于页面展示，不影响 API 原始精度、评分或并列判定。
