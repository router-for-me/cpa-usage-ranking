package test

import (
	"errors"
	"math"
	"testing"

	"cpa-usage-ranking/internal/reports"
)

func number(v float64) *float64 { return &v }

func TestValidateMetrics(t *testing.T) {
	base := reports.Item{Model: "unknown", TotalTokens: 20, InputTokens: 12, OutputTokens: 6,
		CacheReadTokens: 4, CacheWriteTokens: 3, ReasoningTokens: 2, RequestCount: 3, SuccessCount: 2,
		TTFTAvgMS: number(1), TTFTSamples: 1, LatencyAvgMS: number(1.5), LatencySamples: 3}
	if err := reports.Validate(reports.Report{Items: []reports.Item{base, {}}}); err != nil {
		t.Fatalf("valid metrics: %v", err)
	}
	const tokens = 10_000_000_000_000
	const requests = 100_000_000
	boundary := reports.Item{TotalTokens: tokens, InputTokens: tokens, CacheReadTokens: tokens, RequestCount: requests,
		TTFTAvgMS: number(3_600_000), TTFTSamples: requests}
	if err := reports.Validate(reports.Report{Revision: math.MaxInt64, Items: []reports.Item{boundary}}); err != nil {
		t.Fatalf("exact bounds rejected: %v", err)
	}
	cases := map[string]func(*reports.Item){
		"negative token":                                  func(i *reports.Item) { i.TotalTokens = -1 },
		"negative count":                                  func(i *reports.Item) { i.SuccessCount = -1 },
		"token limit":                                     func(i *reports.Item) { i.TotalTokens = tokens + 1 },
		"request limit":                                   func(i *reports.Item) { i.RequestCount = requests + 1 },
		"cache exceeds input":                             func(i *reports.Item) { i.CacheReadTokens = i.InputTokens; i.CacheWriteTokens = 1 },
		"reasoning exceeds output":                        func(i *reports.Item) { i.ReasoningTokens = i.OutputTokens + 1 },
		"classified exceeds total":                        func(i *reports.Item) { i.TotalTokens = i.InputTokens + i.OutputTokens - 1 },
		"success exceeds requests":                        func(i *reports.Item) { i.SuccessCount = i.RequestCount + 1 },
		"success with no requests":                        func(i *reports.Item) { i.RequestCount = 0; i.TTFTSamples = 0; i.LatencySamples = 0 },
		"TTFT samples exceed requests":                    func(i *reports.Item) { i.TTFTSamples = i.RequestCount + 1 },
		"latency samples exceed requests without average": func(i *reports.Item) { i.LatencySamples = i.RequestCount + 1; i.LatencyAvgMS = nil },
		"negative average":                                func(i *reports.Item) { i.LatencyAvgMS = number(-1) },
		"zero TTFT with samples":                          func(i *reports.Item) { i.TTFTAvgMS = number(0) },
		"sub-millisecond TTFT with samples":               func(i *reports.Item) { i.TTFTAvgMS = number(0.5) },
		"TTFT upper bound":                                func(i *reports.Item) { i.TTFTAvgMS = number(3_600_001) },
		"latency upper bound":                             func(i *reports.Item) { i.LatencyAvgMS = number(3_600_001) },
		"zero sample negative":                            func(i *reports.Item) { i.TTFTSamples = 0; i.TTFTAvgMS = number(-0.5) },
		"zero sample nan":                                 func(i *reports.Item) { i.TTFTSamples = 0; i.TTFTAvgMS = number(math.NaN()) },
		"nan average":                                     func(i *reports.Item) { i.TTFTAvgMS = number(math.NaN()) },
		"positive infinity":                               func(i *reports.Item) { i.LatencyAvgMS = number(math.Inf(1)) },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			bad := base
			mutate(&bad)
			if err := reports.Validate(reports.Report{Items: []reports.Item{base, bad}}); !errors.Is(err, reports.ErrInvalid) {
				t.Fatalf("invalid item accepted: %v", err)
			}
		})
	}
	if err := reports.Validate(reports.Report{Revision: -1}); !errors.Is(err, reports.ErrInvalid) {
		t.Fatalf("negative revision accepted: %v", err)
	}
}

func TestOmittedTotalAndTokenOnlyCompatibility(t *testing.T) {
	db := reportDB(t)
	registry := reportRegistry(t, db, `{"model_name":"alpha","alias":[],"prices":{}}`)
	for _, item := range []reports.Item{
		{Model: "alpha", InputTokens: 30, OutputTokens: 12, CacheReadTokens: 6, ReasoningTokens: 5},
		{Model: "alpha", TotalTokens: 42, TTFTAvgMS: number(0)},
	} {
		p, err := reports.Prepare(reports.Report{Revision: 1, Items: []reports.Item{item}})
		if err != nil {
			t.Fatal(err)
		}
		rows, err := p.Aggregate(registry)
		if err != nil {
			t.Fatal(err)
		}
		got := rows[reports.Key{}]
		if got.TotalTokens != 42 || got.RequestCount != 1 || got.TTFTSamples != 0 {
			t.Fatalf("unexpected normalized metrics: %+v", got)
		}
	}
}
