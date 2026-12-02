// Package leaderboard 从有界、已结束读事务的公开候选构建固定榜单。
package leaderboard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"sort"
	"strconv"

	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/profiles"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

const (
	Overall = "overall"
	Usage   = "usage"
	Cost    = "cost"
	Cache   = "cache"
	Success = "success"
	TTFT    = "ttft"
	Limit   = 100
)

// Entry 是唯一公开条目白名单。指标和 ID 使用十进制字符串，避免 JavaScript 丢失 int64 精度。
type Entry struct {
	Rank             int             `json:"rank"`
	ClientID         string          `json:"client_id"`
	DisplayName      string          `json:"display_name"`
	AvatarID         string          `json:"avatar_id"`
	AvatarURL        *string         `json:"avatar_url"`
	ReportingClients []string        `json:"reporting_clients"`
	Metric           string          `json:"metric"`
	Details          *OverallDetails `json:"details,omitempty"`
}

type candidate struct {
	id      int64
	profile statistics.Profile
	metrics reports.Metrics
	derived statistics.Derived
	wilson  float64
	score   int64 // 官方百分之一分
	cost    costAmount
	value   float64
}

// Items 是全部六个固定周期；每次读一次原始候选（含按模型明细），构建该周期的六榜。
func Items() []cache.Item {
	return ItemsWithModels(nil)
}

// ItemsWithModels 返回绑定实时模型目录评分元数据的六个固定周期构建项。
func ItemsWithModels(registry func() *models.Registry) []cache.Item {
	encodeItem := func(ctx context.Context, s statistics.Snapshot, w io.Writer) error {
		var reg *models.Registry
		if registry != nil {
			reg = registry()
		}
		boards, err := BuildWithModels(ctx, s, reg)
		if err != nil {
			return err
		}
		return json.NewEncoder(w).Encode(boards)
	}
	return []cache.Item{
		{ID: "today", Kind: periods.Day, Public: true, IncludeModels: true, Encode: encodeItem},
		{ID: "yesterday", Kind: periods.Day, DayOffset: -1, Public: true, IncludeModels: true, Encode: encodeItem},
		{ID: "week", Kind: periods.Week, CompletePeriod: true, Public: true, IncludeModels: true, Encode: encodeItem},
		{ID: "month", Kind: periods.Month, CompletePeriod: true, Public: true, IncludeModels: true, Encode: encodeItem},
		{ID: "year", Kind: periods.Year, Public: true, IncludeModels: true, Encode: encodeItem},
		{ID: "all", Kind: periods.All, Public: true, IncludeModels: true, Encode: encodeItem},
	}
}

// Build 使用中性默认模型元数据构建六榜；供未挂载模型目录的调用方与测试使用。
func Build(ctx context.Context, s statistics.Snapshot) (map[string][]Entry, error) {
	return BuildWithModels(ctx, s, nil)
}

// BuildWithModels 使用全部基础候选计算分层标准化参考基准与综合分，最后才截断各榜。
func BuildWithModels(ctx context.Context, s statistics.Snapshot, registry *models.Registry) (map[string][]Entry, error) {
	all := make([]*candidate, 0, len(s.Rows))
	for id, m := range s.Rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		p, ok := s.Profiles[id]
		if !ok {
			return nil, errors.New("missing public profile")
		}
		d, err := statistics.Derive(m)
		if err != nil && !errors.Is(err, statistics.ErrOverflow) {
			return nil, err
		}
		if m.RequestCount == 0 || (m.SuccessCount == 0 && m.TotalTokens == 0) {
			continue
		}
		all = append(all, &candidate{id: id, profile: p, metrics: m, derived: d, wilson: wilson(m.SuccessCount, m.RequestCount)})
	}
	if err := scoreOverall(ctx, all, s, registry); err != nil {
		return nil, err
	}
	if err := scoreCost(ctx, all, s, registry); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	boards := make(map[string][]Entry, 6)
	for _, kind := range []string{Overall, Usage, Cost, Cache, Success, TTFT} {
		rows := make([]*candidate, 0, len(all))
		for _, c := range all {
			switch kind {
			case Usage:
				if c.metrics.TotalTokens == 0 {
					continue
				}
			case Cost:
				if !c.cost.valid {
					continue
				}
			case Cache:
				if !c.derived.CacheReadRate.Valid {
					continue
				}
				c.value = float64(roundRatio(c.metrics.CacheReadTokens, c.metrics.InputTokens, 10000)) / 100
			case Success:
				if c.metrics.SuccessCount == 0 {
					continue
				}
				c.value = round2(c.wilson * 100)
			case TTFT:
				if !c.derived.TTFTMeanMS.Valid || c.derived.TTFTMeanMS.Value <= 0 {
					continue
				}
				c.value = round2(c.derived.TTFTMeanMS.Value)
			}
			rows = append(rows, c)
		}
		compare := func(a, b *candidate) int {
			switch kind {
			case Overall:
				return cmpInt(b.score, a.score)
			case Usage:
				return cmpInt(b.metrics.TotalTokens, a.metrics.TotalTokens)
			case Cost:
				return cmpCost(b.cost, a.cost)
			case TTFT:
				return cmpFloat(a.value, b.value)
			default:
				return cmpFloat(b.value, a.value)
			}
		}
		sort.Slice(rows, func(i, j int) bool {
			if order := compare(rows[i], rows[j]); order != 0 {
				return order < 0
			}
			return rows[i].id < rows[j].id
		})
		entries := make([]Entry, 0, min(len(rows), Limit))
		rank := 0
		for i, c := range rows {
			if i == Limit {
				break
			}
			if i == 0 || compare(rows[i-1], c) != 0 {
				rank = i + 1
			}
			var metric string
			switch kind {
			case Overall:
				metric = fmt.Sprintf("%d.%02d", c.score/100, c.score%100)
			case Usage:
				metric = strconv.FormatInt(c.metrics.TotalTokens, 10)
			case Cost:
				metric = c.cost.format()
			default:
				metric = strconv.FormatFloat(c.value, 'f', 2, 64)
			}
			reportingClients := c.profile.ReportingClients
			if reportingClients == nil {
				reportingClients = []string{}
			}
			entry := Entry{
				Rank: rank, ClientID: strconv.FormatInt(c.id, 10), DisplayName: c.profile.DisplayName,
				AvatarID: strconv.FormatInt(c.profile.AvatarID, 10), AvatarURL: profiles.OptionalGitHubAvatarURL(c.profile.AvatarURL),
				ReportingClients: reportingClients, Metric: metric,
			}
			if kind == Overall {
				entry.Details = overallDetails(c)
			}
			entries = append(entries, entry)
		}
		boards[kind] = entries
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	return boards, nil
}

func wilson(success, requests int64) float64 {
	if requests <= 0 {
		return 0
	}
	success = min(max(int64(0), success), requests)
	const z = 1.959963984540054
	n := float64(requests)
	p := float64(success) / n
	z2 := z * z
	lower := (p + z2/(2*n) - z*math.Sqrt(p*(1-p)/n+z2/(4*n*n))) / (1 + z2/n)
	return math.Max(0, math.Min(1, lower))
}

// 原始计数是 int64；内部先对越界比例做安全钳制，再用 128 位中间值保留精确半分并杜绝 bits.Div64 商超界 panic。
func roundRatio(numerator, denominator int64, multiplier uint64) uint64 {
	if denominator <= 0 || numerator <= 0 {
		return 0
	}
	if numerator >= denominator {
		return multiplier
	}
	d := uint64(denominator)
	hi, lo := bits.Mul64(uint64(numerator), multiplier)
	lo, carry := bits.Add64(lo, d/2, 0)
	hi += carry
	result, _ := bits.Div64(hi, lo, d)
	return result
}

// 排序与展示均使用同一个两位小数值；极大的有限 TTFT 避免乘法溢出。
func round2(v float64) float64 {
	if v > math.MaxFloat64/100 {
		return v
	}
	return math.Round(v*100) / 100
}
func cmpInt(a, b int64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
func cmpFloat(a, b float64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
