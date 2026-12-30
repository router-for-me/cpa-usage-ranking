// Package statistics 提供内部候选统计，不定义公开榜单或查询接口。
package statistics

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
)

// Server startup can override both defaults; a candidate limit applies to one period read.
const (
	DefaultMaxCandidates = 100000
	DefaultMaxModelRows  = 2000000
	DefaultReadTimeout   = 15 * time.Second
)

var (
	ErrInvalidSelection = errors.New("invalid statistics selection")
	ErrCapacity         = errors.New("statistics candidate capacity exceeded")
	ErrOverflow         = errors.New("statistics metrics overflow")
)

// Selection 指定一种视角；日期仅用于选择包含它的 UTC 周期。
// 全模型合计是 ModelID=0 的独立视角，不能与明细相加。
type Selection struct {
	Kind          string
	Day           string
	ModelID       int64
	Public        bool // 同一快照内读取资料，在评分前排除禁用、隐藏和退出的席位。
	IncludeModels bool // 仅在 ModelID=0 时有效；同一只读事务内附带读取 model_id>0 明细行。
	MaxModelRows  int  // IncludeModels 时的独立明细行预算；<=0 使用 DefaultMaxModelRows（或按 maxCandidates 缩放下限）。
}

type Profile struct {
	DisplayName      string
	AvatarID         int64
	AvatarURL        string
	ReportingClients []string
}

type Snapshot struct {
	Kind, Start, End string                              // End 为空表示累计周期无上界。
	Rows             map[int64]reports.Metrics           // client ID -> 原始统计
	ModelRows        map[int64]map[int64]reports.Metrics // client ID -> model ID (>0) -> 按模型明细（与 Rows 独立，永不相加）
	ModelRowsLimited bool                                // 当明细行数或单席位明细预算超限而安全截断降级为仅 model_id=0 时置 true
	Profiles         map[int64]Profile
}

type Reader struct {
	db            *sql.DB
	maxCandidates int
	timeout       time.Duration
}

func NewReader(db *sql.DB, maxCandidates int, timeout time.Duration) (*Reader, error) {
	if db == nil || maxCandidates <= 0 || timeout <= 0 {
		return nil, errors.New("invalid statistics reader options")
	}
	return &Reader{db: db, maxCandidates: maxCandidates, timeout: timeout}, nil
}

// Read 的两部分查询和数值合并处于同一真实 SQLite 快照中；返回前结束事务。
// 已结日摘要只有全模型合计，因此日视角不支持模型明细，即使该日尚未日结。
func (r *Reader) Read(ctx context.Context, s Selection) (Snapshot, error) {
	bounds, err := periods.ForDay(s.Day)
	if err != nil || s.ModelID < 0 || (s.IncludeModels && s.ModelID != 0) {
		return Snapshot{}, ErrInvalidSelection
	}
	result := Snapshot{Kind: s.Kind}
	switch s.Kind {
	case periods.Day:
		if s.ModelID != 0 {
			return Snapshot{}, ErrInvalidSelection
		}
		d, _ := time.Parse("2006-01-02", s.Day)
		result.Start, result.End = s.Day, d.AddDate(0, 0, 1).Format("2006-01-02")
		if len(result.End) != 10 {
			return Snapshot{}, ErrInvalidSelection
		}
	case periods.Week:
		result.Start, result.End = bounds.WeekStart, bounds.WeekEnd
	case periods.Month:
		result.Start, result.End = bounds.MonthStart, bounds.MonthEnd
	case periods.Year:
		d, _ := time.Parse("2006-01-02", s.Day)
		result.Start = time.Date(d.Year(), 1, 1, 0, 0, 0, 0, time.UTC).Format("2006-01-02")
		result.End = time.Date(d.Year()+1, 1, 1, 0, 0, 0, 0, time.UTC).Format("2006-01-02")
		if len(result.End) != 10 {
			return Snapshot{}, ErrInvalidSelection
		}
	case periods.All:
		result.Start = periods.AllStart
	default:
		return Snapshot{}, ErrInvalidSelection
	}
	parentCtx := ctx
	ctx, cancel := context.WithTimeout(parentCtx, r.timeout)
	defer cancel()
	var tx *sql.Tx
	if s.Public && s.IncludeModels {
		// 先用受 r.timeout 约束的 ctx 从连接池获取独占连接（确保池满等待不会绕过 r.timeout），
		// 再用 parentCtx 在该连接上开启只读事务，使后续可选明细阶段超时不会连带回滚已读聚合总计。
		conn, err := r.db.Conn(ctx)
		if err != nil {
			return Snapshot{}, fmt.Errorf("acquire statistics connection: %w", err)
		}
		defer conn.Close()
		tx, err = conn.BeginTx(parentCtx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return Snapshot{}, fmt.Errorf("begin statistics read: %w", err)
		}
	} else {
		var err error
		tx, err = r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return Snapshot{}, fmt.Errorf("begin statistics read: %w", err)
		}
	}
	defer tx.Rollback()
	result.Rows = make(map[int64]reports.Metrics)
	if s.Public {
		result.Profiles = make(map[int64]Profile)
	}
	var overflowed map[int64]struct{}
	columns := `s.client_id,s.total_tokens,s.input_tokens,s.output_tokens,s.cache_read_tokens,s.cache_write_tokens,s.reasoning_tokens,s.request_count,s.success_count,s.ttft_sum_ms,s.ttft_samples,s.latency_sum_ms,s.latency_samples`
	join := ""
	if s.Public {
		// 仅借用 clients 索引过滤不可见席位，避免对跨多日/多月统计行的每条记录重复读取字符串列与执行 client_writers 相关子查询。
		join = ` JOIN clients c ON c.id=s.client_id AND c.disabled=0 AND c.ranking_hidden=0 AND c.withdrawn=0`
	}
	query := `SELECT ` + columns + ` FROM period_stats s` + join + ` WHERE s.kind=? AND s.model_id=?`
	kind := s.Kind
	if kind == periods.Year {
		kind = periods.Month
	}
	args := []any{kind, s.ModelID}
	if s.Kind == periods.Year {
		query += ` AND s.start_day>=? AND s.start_day<?`
		args = append(args, result.Start, result.End)
	} else {
		query += ` AND s.start_day=?`
		args = append(args, result.Start)
	}
	if err := r.merge(ctx, tx, &result, &overflowed, query, args...); err != nil {
		return Snapshot{}, classifyTimeoutErr(ctx, err)
	}
	query = `SELECT ` + columns + ` FROM daily_stats s` + join + ` WHERE s.model_id=?`
	args = []any{s.ModelID}
	if s.Kind != periods.All {
		query += ` AND s.day>=? AND s.day<?`
		args = append(args, result.Start, result.End)
	}
	if err := r.merge(ctx, tx, &result, &overflowed, query, args...); err != nil {
		return Snapshot{}, classifyTimeoutErr(ctx, err)
	}
	// 在同一 SQLite WAL 只读快照内批量加载一次公开席位资料与上报客户端标识，彻底消除按行重复扫描与相关子查询。
	if s.Public && len(result.Rows) > 0 {
		if err := r.loadPublicProfiles(ctx, tx, &result); err != nil {
			return Snapshot{}, classifyTimeoutErr(ctx, err)
		}
	}
	// 当公开读请求附带 IncludeModels 时，先提交已读取完整的 model_id=0 总计只读快照逻辑之外不再丢弃已读结果：
	// 若 model_id>0 明细扫描因超预算或自身截止时间失败，安全降级为仅返回 model_id=0（并置 ModelRowsLimited=true），
	// 防止仅明细扫描超时就把已成功加载的聚合总计行一并丢弃。
	if s.IncludeModels && len(result.Rows) > 0 {
		maxModelRows := s.MaxModelRows
		if maxModelRows <= 0 {
			maxModelRows = max(r.maxCandidates*20, DefaultMaxModelRows)
		}
		modelRows := make(map[int64]map[int64]reports.Metrics, min(len(result.Rows), maxModelRows))
		var modelOverflowed map[int64]struct{}
		var totalModelEntries int
		modelColumns := `s.client_id,s.model_id,s.total_tokens,s.input_tokens,s.output_tokens,s.cache_read_tokens,s.cache_write_tokens,s.reasoning_tokens,s.request_count,s.success_count,s.ttft_sum_ms,s.ttft_samples,s.latency_sum_ms,s.latency_samples`
		// 公开读的明细扫描使用受父级上下文取消约束的独立阶段超时，确保明细扫描超时时仍可提交并保留已读聚合总计。
		modelCtx := ctx
		var cancelModel context.CancelFunc
		if s.Public {
			modelCtx, cancelModel = context.WithTimeout(parentCtx, r.timeout)
			defer cancelModel()
		}
		// 已日结单日（kind='day'）仅保存 model_id=0 总计行；其余周期合并已结与未结的 model_id>0 明细。
		// result.Rows 已完成公开可见性过滤，此处不 JOIN clients，保持纯主键顺序扫描并避免百万级随机回表。
		limited := false
		if s.Kind != periods.Day {
			modelQuery := `SELECT ` + modelColumns + ` FROM period_stats s WHERE s.kind=? AND s.model_id>0`
			modelArgs := []any{kind}
			if s.Kind == periods.Year {
				modelQuery += ` AND s.start_day>=? AND s.start_day<?`
				modelArgs = append(modelArgs, result.Start, result.End)
			} else {
				modelQuery += ` AND s.start_day=?`
				modelArgs = append(modelArgs, result.Start)
			}
			var err error
			limited, err = r.mergeModels(modelCtx, tx, &result, modelRows, &modelOverflowed, &totalModelEntries, maxModelRows, modelQuery, modelArgs...)
			if err != nil {
				err = classifyTimeoutErr(modelCtx, err)
				if s.Public && parentCtx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
					limited = true
				} else {
					return Snapshot{}, err
				}
			}
		}
		if !limited {
			modelQuery := `SELECT ` + modelColumns + ` FROM daily_stats s WHERE s.model_id>0`
			var modelArgs []any
			if s.Kind != periods.All {
				modelQuery += ` AND s.day>=? AND s.day<?`
				modelArgs = append(modelArgs, result.Start, result.End)
			}
			var err error
			limited, err = r.mergeModels(modelCtx, tx, &result, modelRows, &modelOverflowed, &totalModelEntries, maxModelRows, modelQuery, modelArgs...)
			if err != nil {
				err = classifyTimeoutErr(modelCtx, err)
				if s.Public && parentCtx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
					limited = true
				} else {
					return Snapshot{}, err
				}
			}
		}
		if limited {
			// 超出明细行预算或明细扫描阶段超时时安全丢弃半截明细并标记降级，保留已读聚合总计，确保四个单项分榜与中性总榜可用。
			result.ModelRows = nil
			result.ModelRowsLimited = true
		} else {
			result.ModelRows = modelRows
		}
	}
	if err := parentCtx.Err(); err != nil {
		return Snapshot{}, err
	}
	if err := tx.Commit(); err != nil {
		return Snapshot{}, fmt.Errorf("finish statistics read: %w", err)
	}
	return result, nil
}

// classifyTimeoutErr 仅将由数据库驱动/事务中断导致的上下文超时显式标注为 context.DeadlineExceeded，
// 避免把无关的扫描/数据格式错误误判为超时触发降级。
func classifyTimeoutErr(ctx context.Context, err error) error {
	if err == nil || errors.Is(err, context.DeadlineExceeded) || !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return err
	}
	if errors.Is(err, sql.ErrTxDone) || errors.Is(err, sql.ErrConnDone) || strings.Contains(err.Error(), "interrupted") {
		return fmt.Errorf("%w: %w", context.DeadlineExceeded, err)
	}
	return err
}

func (r *Reader) merge(ctx context.Context, tx *sql.Tx, result *Snapshot, overflowed *map[int64]struct{}, query string, args ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("query statistics: %w", err)
	}
	defer rows.Close()
	public := result.Profiles != nil
	for rows.Next() {
		var id int64
		var m reports.Metrics
		if err := rows.Scan(
			&id, &m.TotalTokens, &m.InputTokens, &m.OutputTokens,
			&m.CacheReadTokens, &m.CacheWriteTokens, &m.ReasoningTokens,
			&m.RequestCount, &m.SuccessCount, &m.TTFTSumMS, &m.TTFTSamples,
			&m.LatencySumMS, &m.LatencySamples,
		); err != nil {
			return fmt.Errorf("scan statistics: %w", err)
		}
		if public {
			if _, skip := (*overflowed)[id]; skip {
				continue
			}
		}
		old, exists := result.Rows[id]
		if !exists && len(result.Rows)+len(*overflowed) >= r.maxCandidates {
			return ErrCapacity
		}
		merged, ok := reports.AddMetrics(old, m)
		if !ok {
			if !public {
				return fmt.Errorf("client %d: %w", id, ErrOverflow)
			}
			// 公开快照读对单席位跨期累加溢出做席位级隔离，避免单租户异常阻塞全局榜单发布。
			if *overflowed == nil {
				*overflowed = make(map[int64]struct{})
			}
			(*overflowed)[id] = struct{}{}
			delete(result.Rows, id)
			continue
		}
		result.Rows[id] = merged
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate statistics: %w", err)
	}
	return nil
}

const (
	profilePointLookupMax = 1000
	writerPointLookupMax  = 500
)

func (r *Reader) loadPublicProfiles(ctx context.Context, tx *sql.Tx, result *Snapshot) error {
	n := len(result.Rows)
	result.Profiles = make(map[int64]Profile, n)

	var ids []any
	if n <= profilePointLookupMax {
		ids = make([]any, 0, n)
		for id := range result.Rows {
			ids = append(ids, id)
		}
		query := `SELECT id,display_name,avatar_id,avatar_url FROM clients WHERE id IN (` + placeholders(n) + `)`
		rows, err := tx.QueryContext(ctx, query, ids...)
		if err != nil {
			return fmt.Errorf("query public profiles: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var id int64
			var profile Profile
			if err := rows.Scan(&id, &profile.DisplayName, &profile.AvatarID, &profile.AvatarURL); err != nil {
				return fmt.Errorf("scan public profiles: %w", err)
			}
			result.Profiles[id] = profile
		}
		if err := rows.Err(); err != nil {
			return fmt.Errorf("iterate public profiles: %w", err)
		}
	} else {
		rows, err := tx.QueryContext(ctx, `SELECT id,display_name,avatar_id,avatar_url FROM clients WHERE disabled=0 AND ranking_hidden=0 AND withdrawn=0`)
		if err != nil {
			return fmt.Errorf("query public profiles: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var id int64
			var profile Profile
			if err := rows.Scan(&id, &profile.DisplayName, &profile.AvatarID, &profile.AvatarURL); err != nil {
				return fmt.Errorf("scan public profiles: %w", err)
			}
			if _, needed := result.Rows[id]; !needed {
				continue
			}
			result.Profiles[id] = profile
		}
		if err := rows.Err(); err != nil {
			return fmt.Errorf("iterate public profiles: %w", err)
		}
	}

	// 利用部分覆盖索引 client_writers_reporting_client(client_id, reporting_client) WHERE reporting_client<>''
	// 一次有序扫描收集全部活跃席位的去重排序客户端标识，消除每行相关子查询与 group_concat/Split 开销。
	var writerRows *sql.Rows
	var err error
	if n <= writerPointLookupMax {
		query := `SELECT client_id,reporting_client FROM client_writers WHERE reporting_client<>'' AND client_id IN (` + placeholders(n) + `) ORDER BY client_id,reporting_client`
		writerRows, err = tx.QueryContext(ctx, query, ids...)
	} else {
		writerRows, err = tx.QueryContext(ctx, `SELECT client_id,reporting_client FROM client_writers WHERE reporting_client<>'' ORDER BY client_id,reporting_client`)
	}
	if err != nil {
		return fmt.Errorf("query reporting clients: %w", err)
	}
	defer writerRows.Close()
	for writerRows.Next() {
		var id int64
		var client string
		if err := writerRows.Scan(&id, &client); err != nil {
			return fmt.Errorf("scan reporting clients: %w", err)
		}
		profile, ok := result.Profiles[id]
		if !ok {
			continue
		}
		// 索引已按 (client_id, reporting_client) 升序排列，只需比对末尾元素即可 O(1) 去重。
		if k := len(profile.ReportingClients); k > 0 && profile.ReportingClients[k-1] == client {
			continue
		}
		profile.ReportingClients = append(profile.ReportingClients, client)
		result.Profiles[id] = profile
	}
	if err := writerRows.Err(); err != nil {
		return fmt.Errorf("iterate reporting clients: %w", err)
	}
	return nil
}

func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	var b strings.Builder
	b.Grow(2*n - 1)
	b.WriteByte('?')
	for i := 1; i < n; i++ {
		b.WriteString(",?")
	}
	return b.String()
}

func (r *Reader) mergeModels(ctx context.Context, tx *sql.Tx, result *Snapshot, modelRows map[int64]map[int64]reports.Metrics, overflowed *map[int64]struct{}, totalEntries *int, maxModelRows int, query string, args ...any) (bool, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return false, fmt.Errorf("query model statistics: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, modelID int64
		var m reports.Metrics
		if err := rows.Scan(&id, &modelID, &m.TotalTokens, &m.InputTokens, &m.OutputTokens, &m.CacheReadTokens, &m.CacheWriteTokens, &m.ReasoningTokens, &m.RequestCount, &m.SuccessCount, &m.TTFTSumMS, &m.TTFTSamples, &m.LatencySumMS, &m.LatencySamples); err != nil {
			return false, fmt.Errorf("scan model statistics: %w", err)
		}
		if modelID <= 0 {
			continue
		}
		if _, exists := result.Rows[id]; !exists {
			continue
		}
		if result.Profiles != nil {
			if _, skip := (*overflowed)[id]; skip {
				continue
			}
		}
		byModel := modelRows[id]
		if byModel == nil {
			byModel = make(map[int64]reports.Metrics)
			modelRows[id] = byModel
		}
		old, hasModel := byModel[modelID]
		if !hasModel {
			if *totalEntries >= maxModelRows {
				if result.Profiles == nil {
					return false, ErrCapacity
				}
				return true, nil
			}
		}
		merged, ok := reports.AddMetrics(old, m)
		if !ok {
			if result.Profiles == nil {
				return false, fmt.Errorf("client %d model %d: %w", id, modelID, ErrOverflow)
			}
			if *overflowed == nil {
				*overflowed = make(map[int64]struct{})
			}
			(*overflowed)[id] = struct{}{}
			*totalEntries -= len(byModel)
			delete(modelRows, id)
			continue
		}
		if !hasModel {
			*totalEntries++
		}
		byModel[modelID] = merged
	}
	if err := rows.Err(); err != nil {
		return false, fmt.Errorf("iterate model statistics: %w", err)
	}
	return false, nil
}
