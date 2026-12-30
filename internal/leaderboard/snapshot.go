package leaderboard

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"sync"
)

const hotPageGzipMinBytes = 1024

// SeatProfile 保存单周期内各榜单共享的一份席位资料，避免同一席位在 6 个榜中重复存储与序列化。
type SeatProfile struct {
	ID               int64
	ClientID         string
	DisplayName      string
	LowerName        string
	AvatarID         string
	AvatarURL        *string
	ReportingClients []string
}

// RankedItem 是单榜内的紧凑有序条目；详情字段按需格式化。
type RankedItem struct {
	SeatIdx uint32
	Rank    int32
	Metric  string
}

// BoardSummary 保存整张榜单的全量统计基准，供前端在任意分页下精确计算进度条比例与赛场对标。
type BoardSummary struct {
	Total          int    `json:"total"`
	LeaderClientID string `json:"leader_client_id"`
	LeaderMetric   string `json:"leader_metric"`
	MinMetric      string `json:"min_metric"`
	MaxMetric      string `json:"max_metric"`
	MedianMetric   string `json:"median_metric"`
}

// BoardData 保存单个榜单的全量有序排名、席位倒排索引、预计算摘要与默认热页缓存。
type BoardData struct {
	Kind        string
	Items       []RankedItem
	IndexBySeat map[uint32]int
	Summary     *BoardSummary
	TopEntries  []Entry
	approxBytes int

	hotOnce  sync.Once
	hotPlain []byte
	hotGzip  []byte
	hotETag  string
	hotErr   error
}

// PeriodData 是单周期全量不可变榜单快照，发布后仅读（热页缓存经 sync.Once 一次性惰性初始化）。
type PeriodData struct {
	Period      string
	Kind        string
	Start       string
	End         string
	GeneratedAt string
	Seats       []SeatProfile
	SeatByID    map[int64]uint32
	overallRaw  []overallRawDetail
	Boards      map[string]*BoardData
	ApproxBytes int
	tag         string
}

// PageQuery 描述已校验并规范化的分页与全榜搜索请求参数。
type PageQuery struct {
	Offset int
	Limit  int
	Query  string
}

// DefaultPageQuery 返回与历史无参接口完全一致的默认分页查询（第 1 页、100 条、无筛选）。
func DefaultPageQuery() PageQuery {
	return PageQuery{Offset: 0, Limit: DefaultPageLimit}
}

// IsDefault 报告该查询是否命中默认首页热缓存。
func (q PageQuery) IsDefault() bool {
	return q.Offset == 0 && q.Limit == DefaultPageLimit && q.Query == ""
}

// PageResponse 是 GET /v1/leaderboards/{board}/{period} 的分页响应体；
// 完整保留历史 6 个顶层字段并增量补充 total / 分页 / summary / top_entries 元信息。
type PageResponse struct {
	Board             string        `json:"board"`
	Period            string        `json:"period"`
	Start             string        `json:"start"`
	End               *string       `json:"end"`
	GeneratedAt       string        `json:"generated_at"`
	Total             int           `json:"total"`
	TotalParticipants int           `json:"total_participants"`
	Offset            int           `json:"offset"`
	Limit             int           `json:"limit"`
	HasMore           bool          `json:"has_more"`
	Summary           *BoardSummary `json:"summary"`
	TopEntries        []Entry       `json:"top_entries"`
	Entries           []Entry       `json:"entries"`
}

// ParticipantProfile 是单席位跨榜汇总接口返回的公开席位资料白名单。
type ParticipantProfile struct {
	ClientID         string   `json:"client_id"`
	DisplayName      string   `json:"display_name"`
	AvatarID         string   `json:"avatar_id"`
	AvatarURL        *string  `json:"avatar_url"`
	ReportingClients []string `json:"reporting_clients"`
}

// ParticipantStanding 是席位在单个榜单上的精确排位与指标。
type ParticipantStanding struct {
	Rank   int    `json:"rank"`
	Metric string `json:"metric"`
}

// ParticipantSummary 是 GET /v1/leaderboards/participants/{client_id}/{period} 的 O(1) 跨榜汇总响应体，
// 支撑任意名次选手毫秒级渲染五维雷达与全榜对比基准。
type ParticipantSummary struct {
	Period           string                          `json:"period"`
	Start            string                          `json:"start"`
	End              *string                         `json:"end"`
	GeneratedAt      string                          `json:"generated_at"`
	Participant      ParticipantProfile              `json:"participant"`
	Standings        map[string]*ParticipantStanding `json:"standings"`
	BoardSummaries   map[string]*BoardSummary        `json:"board_summaries"`
	ReferenceBoard   string                          `json:"reference_board"`
	ReferenceLeader  *ParticipantProfile             `json:"reference_leader"`
	ReferenceMetrics map[string]*string              `json:"reference_metrics"`
}

func (p *PeriodData) endPtr() *string {
	if p.End == "" {
		return nil
	}
	v := p.End
	return &v
}

func (p *PeriodData) entryFor(board string, item RankedItem) Entry {
	seat := &p.Seats[item.SeatIdx]
	entry := Entry{
		Rank:             int(item.Rank),
		ClientID:         seat.ClientID,
		DisplayName:      seat.DisplayName,
		AvatarID:         seat.AvatarID,
		AvatarURL:        seat.AvatarURL,
		ReportingClients: seat.ReportingClients,
		Metric:           item.Metric,
	}
	if board == Overall {
		entry.Details = p.overallRaw[item.SeatIdx].format()
	}
	return entry
}

func (p *PeriodData) profileFor(seatIdx uint32) ParticipantProfile {
	seat := &p.Seats[seatIdx]
	return ParticipantProfile{
		ClientID:         seat.ClientID,
		DisplayName:      seat.DisplayName,
		AvatarID:         seat.AvatarID,
		AvatarURL:        seat.AvatarURL,
		ReportingClients: seat.ReportingClients,
	}
}

// PageETag 在 O(1) 内计算指定榜单与分页/搜索参数的确定性弱 ETag，可在执行搜索与 JSON 编码前完成 304 判定。
func (p *PeriodData) PageETag(board string, q PageQuery) (string, bool) {
	if p == nil {
		return "", false
	}
	b, ok := p.Boards[board]
	if !ok {
		return "", false
	}
	if q.IsDefault() && b.hotETag != "" {
		return b.hotETag, true
	}
	return p.computePageETag(board, q), true
}

func (p *PeriodData) computePageETag(board string, q PageQuery) string {
	h := sha256.New()
	_, _ = h.Write([]byte("lb-page\x00"))
	_, _ = h.Write([]byte(p.tag))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(board))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(strconv.Itoa(q.Offset)))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(strconv.Itoa(q.Limit)))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(strings.ToLower(q.Query)))
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return `W/"` + hex.EncodeToString(sum[:12]) + `"`
}

// DefaultPageEncoded 懒初始化并缓存默认首页（offset=0, limit=100, q=""）的预编码 JSON 与预压缩 gzip 字节，
// 使高频热点首页请求实现零 JSON 编码、零实时 gzip 压缩与零分配读取。
func (p *PeriodData) DefaultPageEncoded(board string) (plain []byte, gzipped []byte, etag string, ok bool, err error) {
	if p == nil {
		return nil, nil, "", false, nil
	}
	b, exists := p.Boards[board]
	if !exists {
		return nil, nil, "", false, nil
	}
	b.hotOnce.Do(func() {
		resp, _, qErr := p.QueryPage(context.Background(), board, DefaultPageQuery())
		if qErr != nil {
			b.hotErr = qErr
			return
		}
		raw, mErr := json.Marshal(resp)
		if mErr != nil {
			b.hotErr = mErr
			return
		}
		b.hotPlain = raw
		if len(raw) >= hotPageGzipMinBytes {
			var buf bytes.Buffer
			gz := gzip.NewWriter(&buf)
			if _, wErr := gz.Write(raw); wErr == nil {
				if cErr := gz.Close(); cErr == nil {
					b.hotGzip = buf.Bytes()
				}
			}
		}
	})
	if b.hotErr != nil {
		return nil, nil, "", true, b.hotErr
	}
	return b.hotPlain, b.hotGzip, b.hotETag, true, nil
}

// QueryPage 在不可变周期快照上执行 O(1) 分页切片或零全量分配的流式全榜搜索。
func (p *PeriodData) QueryPage(ctx context.Context, board string, q PageQuery) (PageResponse, bool, error) {
	if p == nil {
		return PageResponse{}, false, nil
	}
	b, ok := p.Boards[board]
	if !ok {
		return PageResponse{}, false, nil
	}
	if q.Limit <= 0 {
		q.Limit = DefaultPageLimit
	}
	if q.Offset < 0 {
		q.Offset = 0
	}

	totalParticipants := len(b.Items)
	var entries []Entry
	var total int

	if q.Query == "" {
		total = totalParticipants
		start := min(q.Offset, total)
		end := min(start+q.Limit, total)
		entries = make([]Entry, end-start)
		for i := start; i < end; i++ {
			entries[i-start] = p.entryFor(board, b.Items[i])
		}
	} else {
		needle := strings.ToLower(q.Query)
		entries = make([]Entry, 0, min(q.Limit, totalParticipants))
		pageEnd := q.Offset + q.Limit
		for i, item := range b.Items {
			if i&4095 == 0 {
				if err := ctx.Err(); err != nil {
					return PageResponse{}, true, err
				}
			}
			if !strings.Contains(p.Seats[item.SeatIdx].LowerName, needle) {
				continue
			}
			if total >= q.Offset && total < pageEnd {
				entries = append(entries, p.entryFor(board, item))
			}
			total++
		}
	}

	topEntries := b.TopEntries
	if topEntries == nil {
		topEntries = []Entry{}
	}
	return PageResponse{
		Board:             board,
		Period:            p.Period,
		Start:             p.Start,
		End:               p.endPtr(),
		GeneratedAt:       p.GeneratedAt,
		Total:             total,
		TotalParticipants: totalParticipants,
		Offset:            q.Offset,
		Limit:             q.Limit,
		HasMore:           q.Offset+len(entries) < total,
		Summary:           b.Summary,
		TopEntries:        topEntries,
		Entries:           entries,
	}, true, nil
}

// ParticipantETag 在 O(1) 内计算单席位跨榜汇总接口的确定性弱 ETag。
func (p *PeriodData) ParticipantETag(clientID int64, refBoard string) (string, bool) {
	if p == nil {
		return "", false
	}
	if _, ok := p.SeatByID[clientID]; !ok {
		return "", false
	}
	if !ValidBoard(refBoard) {
		refBoard = Usage
	}
	h := sha256.New()
	_, _ = h.Write([]byte("lb-participant\x00"))
	_, _ = h.Write([]byte(p.tag))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(strconv.FormatInt(clientID, 10)))
	_, _ = h.Write([]byte("\x00"))
	_, _ = h.Write([]byte(refBoard))
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return `W/"` + hex.EncodeToString(sum[:12]) + `"`, true
}

// ParticipantSummary 在 O(1) 内返回指定席位在当前周期全部公开展示榜上的真实排名、指标、全榜统计基准与参考榜首轮廓。
func (p *PeriodData) ParticipantSummary(clientID int64, refBoard string) (*ParticipantSummary, bool) {
	if p == nil {
		return nil, false
	}
	seatIdx, ok := p.SeatByID[clientID]
	if !ok {
		return nil, false
	}
	if !ValidBoard(refBoard) {
		refBoard = Usage
	}

	standings := make(map[string]*ParticipantStanding, len(publicBoardKinds))
	boardSummaries := make(map[string]*BoardSummary, len(publicBoardKinds))
	for _, kind := range publicBoardKinds {
		b := p.Boards[kind]
		if b == nil {
			standings[kind] = nil
			boardSummaries[kind] = nil
			continue
		}
		boardSummaries[kind] = b.Summary
		if pos, ranked := b.IndexBySeat[seatIdx]; ranked {
			item := b.Items[pos]
			standings[kind] = &ParticipantStanding{
				Rank:   int(item.Rank),
				Metric: item.Metric,
			}
		} else {
			standings[kind] = nil
		}
	}

	var refLeader *ParticipantProfile
	var refMetrics map[string]*string
	if rb := p.Boards[refBoard]; rb != nil && len(rb.Items) > 0 {
		leaderIdx := rb.Items[0].SeatIdx
		profile := p.profileFor(leaderIdx)
		refLeader = &profile
		refMetrics = make(map[string]*string, len(publicBoardKinds))
		for _, kind := range publicBoardKinds {
			b := p.Boards[kind]
			if b != nil {
				if pos, ranked := b.IndexBySeat[leaderIdx]; ranked {
					metric := b.Items[pos].Metric
					refMetrics[kind] = &metric
					continue
				}
			}
			refMetrics[kind] = nil
		}
	}

	return &ParticipantSummary{
		Period:           p.Period,
		Start:            p.Start,
		End:              p.endPtr(),
		GeneratedAt:      p.GeneratedAt,
		Participant:      p.profileFor(seatIdx),
		Standings:        standings,
		BoardSummaries:   boardSummaries,
		ReferenceBoard:   refBoard,
		ReferenceLeader:  refLeader,
		ReferenceMetrics: refMetrics,
	}, true
}

func computePeriodTag(pd *PeriodData) string {
	h := sha256.New()
	var scratch [4096]byte
	buf := scratch[:0]
	flush := func() {
		if len(buf) > 0 {
			_, _ = h.Write(buf)
			buf = scratch[:0]
		}
	}
	writeByte := func(v byte) {
		if len(buf)+1 > cap(buf) {
			flush()
		}
		buf = append(buf, v)
	}
	writeU32 := func(v uint32) {
		if len(buf)+4 > cap(buf) {
			flush()
		}
		buf = binary.LittleEndian.AppendUint32(buf, v)
	}
	writeU64 := func(v uint64) {
		if len(buf)+8 > cap(buf) {
			flush()
		}
		buf = binary.LittleEndian.AppendUint64(buf, v)
	}
	writeStr := func(s string) {
		writeU32(uint32(len(s)))
		if len(s) == 0 {
			return
		}
		if len(buf)+len(s) > cap(buf) {
			flush()
			if len(s) >= cap(buf) {
				_, _ = h.Write([]byte(s))
				return
			}
		}
		buf = append(buf, s...)
	}
	writeStr(pd.Period)
	writeStr(pd.Kind)
	writeStr(pd.Start)
	writeStr(pd.End)
	writeStr(pd.GeneratedAt)
	// 将公开席位资料、overall 原始明细及 6 榜完整排位/指标纳入内容哈希，
	// 即使时钟回拨或同时间戳重建仅变更昵称、头像或中段排名，ETag 也能严格变更而不误返 304。
	writeU64(uint64(len(pd.Seats)))
	for i := range pd.Seats {
		seat := &pd.Seats[i]
		writeU64(uint64(seat.ID))
		writeStr(seat.DisplayName)
		writeStr(seat.AvatarID)
		if seat.AvatarURL != nil {
			writeByte(1)
			writeStr(*seat.AvatarURL)
		} else {
			writeByte(0)
		}
		writeU32(uint32(len(seat.ReportingClients)))
		for _, rc := range seat.ReportingClients {
			writeStr(rc)
		}
	}
	writeU64(uint64(len(pd.overallRaw)))
	for i := range pd.overallRaw {
		raw := &pd.overallRaw[i]
		writeU64(uint64(raw.totalTokens))
		writeU64(uint64(raw.requestCount))
		writeU64(uint64(raw.successCount))
		writeU64(uint64(raw.inputTokens))
		writeU64(uint64(raw.cacheReadTokens))
		if raw.ttftMeanMS.Valid {
			writeByte(1)
			writeU64(math.Float64bits(raw.ttftMeanMS.Value))
		} else {
			writeByte(0)
		}
		if raw.latencyMeanMS.Valid {
			writeByte(1)
			writeU64(math.Float64bits(raw.latencyMeanMS.Value))
		} else {
			writeByte(0)
		}
	}
	for _, kind := range allBoardKinds {
		b := pd.Boards[kind]
		if b == nil {
			writeU64(0)
			continue
		}
		writeU64(uint64(len(b.Items)))
		for _, item := range b.Items {
			writeU32(item.SeatIdx)
			writeU32(uint32(item.Rank))
			writeStr(item.Metric)
		}
		if b.Summary != nil {
			writeStr(b.Summary.LeaderClientID)
			writeStr(b.Summary.LeaderMetric)
			writeStr(b.Summary.MinMetric)
			writeStr(b.Summary.MaxMetric)
			writeStr(b.Summary.MedianMetric)
		}
	}
	flush()
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return hex.EncodeToString(sum[:12])
}
