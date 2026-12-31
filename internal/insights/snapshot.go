package insights

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
)

// ModelDayEntry 保存单日单个模型的汇总指标及预计算好的未舍入定点花费。
type ModelDayEntry struct {
	ModelID  int64
	Metrics  reports.Metrics
	Cost     leaderboard.ExactCost
	HasPrice bool
}

// DayData 保存单日全站合计与按模型明细（按 ModelID 升序排列，供二分查找）。
type DayData struct {
	Total            reports.Metrics
	ModelCount       int
	TotalCost        leaderboard.ExactCost
	HasPricedModel   bool
	HasUnpricedModel bool
	Models           []ModelDayEntry
}

// Snapshot 是 Insights 刷新任务原子发布的不可变内存快照，覆盖最近 371 个 UTC 日。
// 内部不保留任何座位数或用户数字段，确保公开接口结构上无法泄漏人数数据。
type Snapshot struct {
	GeneratedAt     time.Time
	Today           string
	todayDate       time.Time
	DataSince       string
	dataSinceDate   time.Time
	ClosedBeforeDay string
	Tag             string
	HasPricing      bool
	Registry        *models.Registry
	ModelNames      map[int64]string
	ModelsByName    map[string]int64
	ModelsByLower   map[string]int64
	FirstSeen       map[int64]string
	UnsummarizedDay map[string]bool
	Days            map[string]*DayData
}

type rawModelRow struct {
	modelID int64
	metrics reports.Metrics
}

type rawModelName struct {
	id   int64
	name string
}

type rawSnapshot struct {
	sinceDay        string
	closedBeforeDay string
	models          []rawModelName
	days            map[string][]rawModelRow
	unsummarized    map[string]bool
	firstSeen       map[int64]string
}

// ReadSnapshot 在单个只读 SQLite 事务中读取最近 371 天且不早于 since_day 的数据，
// 事务结束后再完成单日模型花费预计算、名称索引与内容指纹构建。
func ReadSnapshot(ctx context.Context, reader *sql.DB, registry *models.Registry, now time.Time) (*Snapshot, error) {
	if reader == nil {
		return nil, errors.New("insights reader is required")
	}
	when := now.UTC()
	todayDate := time.Date(when.Year(), when.Month(), when.Day(), 0, 0, 0, 0, time.UTC)
	today := todayDate.Format(dayLayout)
	windowStart := todayDate.AddDate(0, 0, -(SnapshotWindowDays - 1)).Format(dayLayout)

	raw, err := readRawSnapshot(ctx, reader, windowStart, today)
	if err != nil {
		return nil, err
	}
	// 只读事务已结束，后续花费预计算、索引整理与摘要计算全部在纯内存中完成。
	return buildSnapshot(raw, registry, when, todayDate, today)
}

func readRawSnapshot(ctx context.Context, reader *sql.DB, windowStart, today string) (rawSnapshot, error) {
	tx, err := reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return rawSnapshot{}, fmt.Errorf("begin insights read transaction: %w", err)
	}
	defer tx.Rollback()

	var sinceDay string
	if err := tx.QueryRowContext(ctx, `SELECT since_day FROM insights_state WHERE id = 1`).Scan(&sinceDay); err != nil {
		return rawSnapshot{}, fmt.Errorf("read insights_state: %w", err)
	}
	if _, err := parseDay(sinceDay); err != nil {
		return rawSnapshot{}, fmt.Errorf("invalid insights_state.since_day %q: %w", sinceDay, err)
	}

	var closedBeforeDay string
	err = tx.QueryRowContext(ctx, `SELECT closed_before_day FROM report_window WHERE id = 1`).Scan(&closedBeforeDay)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return rawSnapshot{}, fmt.Errorf("read report_window: %w", err)
	}
	if closedBeforeDay != "" {
		if _, err := parseDay(closedBeforeDay); err != nil {
			return rawSnapshot{}, fmt.Errorf("invalid report_window.closed_before_day %q: %w", closedBeforeDay, err)
		}
	}

	modelRows, err := tx.QueryContext(ctx, `SELECT id, model_name FROM models ORDER BY id`)
	if err != nil {
		return rawSnapshot{}, fmt.Errorf("read models dictionary: %w", err)
	}
	var modelList []rawModelName
	for modelRows.Next() {
		var entry rawModelName
		if err := modelRows.Scan(&entry.id, &entry.name); err != nil {
			modelRows.Close()
			return rawSnapshot{}, fmt.Errorf("scan model dictionary: %w", err)
		}
		modelList = append(modelList, entry)
	}
	if err := modelRows.Err(); err != nil {
		modelRows.Close()
		return rawSnapshot{}, fmt.Errorf("iterate model dictionary: %w", err)
	}
	modelRows.Close()

	raw := rawSnapshot{
		sinceDay:        sinceDay,
		closedBeforeDay: closedBeforeDay,
		models:          modelList,
		days:            make(map[string][]rawModelRow),
		unsummarized:    make(map[string]bool),
		firstSeen:       make(map[int64]string),
	}

	readStart := sinceDay
	if windowStart > readStart {
		readStart = windowStart
	}

	summarized := make(map[string]bool)
	if readStart <= today {
		rows, err := tx.QueryContext(ctx, `SELECT
			day, model_id,
			total_tokens, input_tokens, output_tokens,
			cache_read_tokens, cache_write_tokens, reasoning_tokens,
			request_count, success_count,
			ttft_sum_ms, ttft_samples, latency_sum_ms, latency_samples
		FROM model_daily_stats
		WHERE day >= ? AND day <= ?
		ORDER BY day, model_id`, readStart, today)
		if err != nil {
			return rawSnapshot{}, fmt.Errorf("read model_daily_stats: %w", err)
		}
		for rows.Next() {
			var day string
			var r rawModelRow
			if err := rows.Scan(
				&day, &r.modelID,
				&r.metrics.TotalTokens, &r.metrics.InputTokens, &r.metrics.OutputTokens,
				&r.metrics.CacheReadTokens, &r.metrics.CacheWriteTokens, &r.metrics.ReasoningTokens,
				&r.metrics.RequestCount, &r.metrics.SuccessCount,
				&r.metrics.TTFTSumMS, &r.metrics.TTFTSamples, &r.metrics.LatencySumMS, &r.metrics.LatencySamples,
			); err != nil {
				rows.Close()
				return rawSnapshot{}, fmt.Errorf("scan model_daily_stats: %w", err)
			}
			if !validFloatSum(r.metrics.TTFTSumMS) || !validFloatSum(r.metrics.LatencySumMS) {
				rows.Close()
				return rawSnapshot{}, fmt.Errorf("invalid duration sum in model_daily_stats for %s", day)
			}
			// (day, 0) 行是该日已完成整日汇总的权威标记，用于跳过尚未结算清理完的残留 daily_stats。
			if r.modelID == 0 {
				summarized[day] = true
			}
			raw.days[day] = append(raw.days[day], r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return rawSnapshot{}, fmt.Errorf("iterate model_daily_stats: %w", err)
		}
		rows.Close()

		// 找出窗口内存在于 daily_stats 的日期，跳过已有 (day, 0) 标记的已汇总日，避免与残留明细重复计算。
		dayRows, err := tx.QueryContext(ctx, `SELECT DISTINCT day FROM daily_stats WHERE day >= ? AND day <= ? ORDER BY day`, readStart, today)
		if err != nil {
			return rawSnapshot{}, fmt.Errorf("list daily_stats days: %w", err)
		}
		var pendingDays []string
		for dayRows.Next() {
			var day string
			if err := dayRows.Scan(&day); err != nil {
				dayRows.Close()
				return rawSnapshot{}, fmt.Errorf("scan daily_stats day: %w", err)
			}
			if !summarized[day] {
				pendingDays = append(pendingDays, day)
			}
		}
		if err := dayRows.Err(); err != nil {
			dayRows.Close()
			return rawSnapshot{}, fmt.Errorf("iterate daily_stats days: %w", err)
		}
		dayRows.Close()

		for _, day := range pendingDays {
			// 与封窗整日汇总复用同一条聚合 SQL；读取后立即丢弃 seat_count/user_count。
			summaries, err := reports.AggregateDay(ctx, tx, day)
			if err != nil {
				return rawSnapshot{}, fmt.Errorf("aggregate unsummarized day %s: %w", day, err)
			}
			if len(summaries) == 0 {
				continue
			}
			raw.unsummarized[day] = true
			entries := make([]rawModelRow, 0, len(summaries))
			for _, item := range summaries {
				entries = append(entries, rawModelRow{modelID: item.ModelID, metrics: item.Metrics})
			}
			raw.days[day] = entries
		}
	}

	// first_seen 覆盖 since_day 起全部已汇总历史（不局限于 371 天窗口），
	// 与快照指标保持同一口径：仅计入 total_tokens > 0 的模型日记录，再与未汇总日合并取最早日期。
	if sinceDay <= today {
		fsRows, err := tx.QueryContext(ctx, `SELECT model_id, MIN(day) FROM model_daily_stats WHERE model_id > 0 AND total_tokens > 0 AND day >= ? AND day <= ? GROUP BY model_id`, sinceDay, today)
		if err != nil {
			return rawSnapshot{}, fmt.Errorf("read model first_seen: %w", err)
		}
		for fsRows.Next() {
			var id int64
			var day string
			if err := fsRows.Scan(&id, &day); err != nil {
				fsRows.Close()
				return rawSnapshot{}, fmt.Errorf("scan model first_seen: %w", err)
			}
			raw.firstSeen[id] = day
		}
		if err := fsRows.Err(); err != nil {
			fsRows.Close()
			return rawSnapshot{}, fmt.Errorf("iterate model first_seen: %w", err)
		}
		fsRows.Close()

		for day := range raw.unsummarized {
			for _, item := range raw.days[day] {
				if item.modelID <= 0 || item.metrics.TotalTokens <= 0 {
					continue
				}
				if existing, ok := raw.firstSeen[item.modelID]; !ok || day < existing {
					raw.firstSeen[item.modelID] = day
				}
			}
		}
	}

	return raw, nil
}

func buildSnapshot(raw rawSnapshot, registry *models.Registry, generatedAt, todayDate time.Time, today string) (*Snapshot, error) {
	sinceDate, err := parseDay(raw.sinceDay)
	if err != nil {
		return nil, err
	}

	modelNames := make(map[int64]string, len(raw.models))
	modelsByName := make(map[string]int64, len(raw.models))
	modelsByLower := make(map[string]int64, len(raw.models))
	for _, entry := range raw.models {
		modelNames[entry.id] = entry.name
		modelsByName[entry.name] = entry.id
		lower := asciiLower(entry.name)
		if _, exists := modelsByLower[lower]; !exists {
			modelsByLower[lower] = entry.id
		}
	}

	days := make(map[string]*DayData, len(raw.days))
	rawDayKeys := make([]string, 0, len(raw.days))
	for day := range raw.days {
		rawDayKeys = append(rawDayKeys, day)
	}
	slices.Sort(rawDayKeys)

	activeDayKeys := make([]string, 0, len(rawDayKeys))
	for _, day := range rawDayKeys {
		rows := raw.days[day]
		entries := make([]ModelDayEntry, 0, len(rows))
		for _, r := range rows {
			// Insights 仅统计产生正向 token 消耗的模型日记录：
			// model_id=0 仅作已汇总标记，不再直接拷入 dd.Total，避免零 token 模型的请求/耗时混入全站合计。
			if r.modelID <= 0 || r.metrics.TotalTokens <= 0 {
				continue
			}
			entry := ModelDayEntry{ModelID: r.modelID, Metrics: r.metrics}
			if registry != nil {
				if meta, ok := registry.PricingMeta(r.modelID); ok {
					entry.HasPrice = true
					entry.Cost = leaderboard.MetricsCost(r.metrics, meta)
				}
			}
			entries = append(entries, entry)
		}
		// 过滤后无有效模型的日期不落入 Days，使空日与仅有零 token 行的日期在响应与快照指纹上完全一致。
		if len(entries) == 0 {
			continue
		}
		slices.SortFunc(entries, func(a, b ModelDayEntry) int {
			if a.ModelID < b.ModelID {
				return -1
			}
			if a.ModelID > b.ModelID {
				return 1
			}
			return 0
		})
		dd := &DayData{
			ModelCount: len(entries),
			Models:     entries,
		}
		// 严格按 ModelID 升序由过滤后的模型明细累加 dd.Total，与 BuildModels 保持逐项守恒。
		for _, entry := range entries {
			var ok bool
			dd.Total, ok = reports.AddMetrics(dd.Total, entry.Metrics)
			if !ok {
				return nil, fmt.Errorf("metrics overflow summing models for %s", day)
			}
			if entry.HasPrice {
				dd.TotalCost.Add(entry.Cost)
				dd.HasPricedModel = true
			} else {
				dd.HasUnpricedModel = true
			}
		}
		days[day] = dd
		activeDayKeys = append(activeDayKeys, day)
	}

	snap := &Snapshot{
		GeneratedAt:     generatedAt,
		Today:           today,
		todayDate:       todayDate,
		DataSince:       raw.sinceDay,
		dataSinceDate:   sinceDate,
		ClosedBeforeDay: raw.closedBeforeDay,
		HasPricing:      registry != nil && registry.HasPricing(),
		Registry:        registry,
		ModelNames:      modelNames,
		ModelsByName:    modelsByName,
		ModelsByLower:   modelsByLower,
		FirstSeen:       raw.firstSeen,
		UnsummarizedDay: raw.unsummarized,
		Days:            days,
	}
	snap.Tag = computeSnapshotTag(snap, raw.models, activeDayKeys)
	return snap, nil
}

func computeSnapshotTag(snap *Snapshot, modelList []rawModelName, dayKeys []string) string {
	h := sha256.New()
	var buf [8]byte
	writeU64 := func(v uint64) {
		binary.LittleEndian.PutUint64(buf[:], v)
		_, _ = h.Write(buf[:])
	}
	writeI64 := func(v int64) { writeU64(uint64(v)) }
	writeStr := func(s string) {
		writeU64(uint64(len(s)))
		_, _ = h.Write([]byte(s))
	}
	writeMetrics := func(m reports.Metrics) {
		writeI64(m.TotalTokens)
		writeI64(m.InputTokens)
		writeI64(m.OutputTokens)
		writeI64(m.CacheReadTokens)
		writeI64(m.CacheWriteTokens)
		writeI64(m.ReasoningTokens)
		writeI64(m.RequestCount)
		writeI64(m.SuccessCount)
		writeU64(math.Float64bits(m.TTFTSumMS))
		writeI64(m.TTFTSamples)
		writeU64(math.Float64bits(m.LatencySumMS))
		writeI64(m.LatencySamples)
	}

	writeStr(snap.Today)
	writeStr(snap.DataSince)
	writeStr(snap.ClosedBeforeDay)
	if snap.Registry != nil {
		fp := snap.Registry.Fingerprint()
		_, _ = h.Write(fp[:])
	}
	writeU64(uint64(len(modelList)))
	for _, entry := range modelList {
		writeI64(entry.id)
		writeStr(entry.name)
	}

	// 仅早于封窗水位的未汇总日会影响 IsDayFinal；处于可写窗口内的日期本就非 final，
	// 避免当今日/昨日仅有零 token 明细时无谓抖动快照指纹与 ETag。
	unsummarized := make([]string, 0, len(snap.UnsummarizedDay))
	if snap.ClosedBeforeDay != "" {
		for day := range snap.UnsummarizedDay {
			if day < snap.ClosedBeforeDay {
				unsummarized = append(unsummarized, day)
			}
		}
	}
	slices.Sort(unsummarized)
	writeU64(uint64(len(unsummarized)))
	for _, day := range unsummarized {
		writeStr(day)
	}

	firstSeenIDs := make([]int64, 0, len(snap.FirstSeen))
	for id := range snap.FirstSeen {
		firstSeenIDs = append(firstSeenIDs, id)
	}
	slices.Sort(firstSeenIDs)
	writeU64(uint64(len(firstSeenIDs)))
	for _, id := range firstSeenIDs {
		writeI64(id)
		writeStr(snap.FirstSeen[id])
	}

	writeU64(uint64(len(dayKeys)))
	for _, day := range dayKeys {
		dd := snap.Days[day]
		writeStr(day)
		writeMetrics(dd.Total)
		writeU64(uint64(len(dd.Models)))
		for _, entry := range dd.Models {
			writeI64(entry.ModelID)
			writeMetrics(entry.Metrics)
		}
	}

	sum := h.Sum(nil)
	return hex.EncodeToString(sum[:16])
}

// IsDayFinal 判定单个 UTC 日的原始用量是否已定型：早于封窗水位且不含未汇总原始明细。
func (s *Snapshot) IsDayFinal(day string) bool {
	if s == nil || s.ClosedBeforeDay == "" {
		return false
	}
	return day < s.ClosedBeforeDay && !s.UnsummarizedDay[day]
}

// ResolveModel 先不区分大小写匹配 models 表的规范名，再回退到当前目录的别名与网关后缀解析。
func (s *Snapshot) ResolveModel(raw string) (int64, string, bool) {
	if s == nil {
		return 0, "", false
	}
	if strings.TrimSpace(raw) == "" {
		return 0, "", false
	}
	if id, ok := s.ModelsByName[raw]; ok {
		return id, s.modelName(id), true
	}
	if id, ok := s.ModelsByLower[asciiLower(raw)]; ok {
		return id, s.modelName(id), true
	}
	if s.Registry == nil {
		return 0, "", false
	}
	res, err := s.Registry.Resolve(raw)
	if err != nil || !res.Matched || res.ID <= 0 {
		return 0, "", false
	}
	name := s.modelName(res.ID)
	if name == "" {
		name = res.CanonicalName
	}
	return res.ID, name, true
}

func (s *Snapshot) modelName(id int64) string {
	if name, ok := s.ModelNames[id]; ok && name != "" {
		return name
	}
	return fmt.Sprintf("model-%d", id)
}

// OverviewETag 生成 /v1/insights/overview 的弱 ETag，不依赖提前构建响应体。
func (s *Snapshot) OverviewETag() string {
	return weakETag(s.Tag, "overview")
}

// modelsResponseVersion 在模型列表与详情的响应字段或口径变化时递增，使升级前缓存的 ETag 不再命中 304。
const modelsResponseVersion = "v2"

// ModelsETag 生成 /v1/insights/models 的弱 ETag，不依赖提前构建响应体。
func (s *Snapshot) ModelsETag(q ModelsQuery) string {
	return weakETag(s.Tag, fmt.Sprintf("models:%s:%s:%s:%s", modelsResponseVersion, q.Granularity, q.Top.String(), q.RankBy))
}

// ModelDetailETag 生成 /v1/insights/models/{model} 的弱 ETag，不依赖提前构建响应体。
func (s *Snapshot) ModelDetailETag(modelID int64, q ModelDetailQuery) string {
	return weakETag(s.Tag, fmt.Sprintf("model:%s:%d:%s", modelsResponseVersion, modelID, q.Granularity))
}

func weakETag(snapTag, params string) string {
	sum := sha256.Sum256([]byte(params))
	return fmt.Sprintf(`W/"%s-%s"`, snapTag, hex.EncodeToString(sum[:8]))
}

func parseDay(day string) (time.Time, error) {
	d, err := time.Parse(dayLayout, day)
	if err != nil || len(day) != len(dayLayout) || d.Format(dayLayout) != day {
		return time.Time{}, fmt.Errorf("invalid UTC day %q", day)
	}
	return d.UTC(), nil
}

func validFloatSum(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0
}
