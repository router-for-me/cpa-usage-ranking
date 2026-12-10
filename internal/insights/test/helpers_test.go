package test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/storage"
)

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func openInsightsDB(t *testing.T, sinceDay, closedBefore string) *storage.DB {
	t.Helper()
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "insights.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day = ? WHERE id = 1`, sinceDay); err != nil {
		t.Fatal(err)
	}
	if closedBefore != "" {
		if _, err := db.Writer.Exec(`INSERT OR REPLACE INTO report_window (id, closed_before_day) VALUES (1, ?)`, closedBefore); err != nil {
			t.Fatal(err)
		}
	}
	return db
}

func registerCatalog(t *testing.T, db *storage.DB, rawJSON string) *models.Registry {
	t.Helper()
	cat, err := models.LoadBytes([]byte(rawJSON))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(context.Background(), db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	return reg
}

func insertSeat(t *testing.T, db *storage.DB, id, githubID int64) {
	t.Helper()
	suffix := strconv.FormatInt(id, 10)
	if len(suffix) < 12 {
		suffix = strings.Repeat("0", 12-len(suffix)) + suffix
	}
	serverID := "550e8400-e29b-41d4-a716-" + suffix
	if _, err := db.Writer.Exec(
		`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(?,?,?,?,1,0)`,
		id, githubID, serverID, "seat-"+strconv.FormatInt(id, 10),
	); err != nil {
		t.Fatal(err)
	}
}

// insertSummarizedDay 向 model_daily_stats 写入某日各模型行与 (day, 0) 全站合计标记行。
func insertSummarizedDay(t *testing.T, db *storage.DB, day string, perModel map[int64]reports.Metrics) {
	t.Helper()
	var total reports.Metrics
	for modelID, m := range perModel {
		var ok bool
		total, ok = reports.AddMetrics(total, m)
		if !ok {
			t.Fatalf("metrics overflow for %s", day)
		}
		insertModelDailyRow(t, db, day, modelID, 3, 2, m)
	}
	if total.RequestCount > 0 {
		insertModelDailyRow(t, db, day, 0, 5, 4, total)
	}
}

func insertModelDailyRow(t *testing.T, db *storage.DB, day string, modelID, seats, users int64, m reports.Metrics) {
	t.Helper()
	if _, err := db.Writer.Exec(`INSERT INTO model_daily_stats(
		day,model_id,seat_count,user_count,
		total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
		request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		day, modelID, seats, users,
		m.TotalTokens, m.InputTokens, m.OutputTokens, m.CacheReadTokens, m.CacheWriteTokens, m.ReasoningTokens,
		m.RequestCount, m.SuccessCount, m.TTFTSumMS, m.TTFTSamples, m.LatencySumMS, m.LatencySamples,
	); err != nil {
		t.Fatal(err)
	}
}

// insertUnsummarizedSeatDay 向 daily_reports 与 daily_stats 写入某座位单日原始明细（含 model_id=0）。
func insertUnsummarizedSeatDay(t *testing.T, db *storage.DB, day string, clientID int64, perModel map[int64]reports.Metrics) {
	t.Helper()
	if _, err := db.Writer.Exec(`INSERT OR IGNORE INTO daily_reports(day,client_id,received_at_ms) VALUES(?,?,0)`, day, clientID); err != nil {
		t.Fatal(err)
	}
	var total reports.Metrics
	for modelID, m := range perModel {
		var ok bool
		total, ok = reports.AddMetrics(total, m)
		if !ok {
			t.Fatalf("metrics overflow for %s client %d", day, clientID)
		}
		insertDailyStatsRow(t, db, day, clientID, modelID, m)
	}
	if total.RequestCount > 0 {
		insertDailyStatsRow(t, db, day, clientID, 0, total)
	}
}

func insertDailyStatsRow(t *testing.T, db *storage.DB, day string, clientID, modelID int64, m reports.Metrics) {
	t.Helper()
	if _, err := db.Writer.Exec(`INSERT INTO daily_stats(
		day,client_id,model_id,
		total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
		request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		day, clientID, modelID,
		m.TotalTokens, m.InputTokens, m.OutputTokens, m.CacheReadTokens, m.CacheWriteTokens, m.ReasoningTokens,
		m.RequestCount, m.SuccessCount, m.TTFTSumMS, m.TTFTSamples, m.LatencySumMS, m.LatencySamples,
	); err != nil {
		t.Fatal(err)
	}
}

func utcTime(iso string) time.Time {
	ts, err := time.Parse(time.RFC3339, iso)
	if err != nil {
		panic(err)
	}
	return ts.UTC()
}

func strVal(p *string) string {
	if p == nil {
		return "<nil>"
	}
	return *p
}

// assertNoHeadcountFields 递归检查任意 JSON 负载中不出现座位数、用户数或注册数等公开禁止字段。
func assertNoHeadcountFields(t *testing.T, payload any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	forbidden := map[string]bool{
		"seat_count":         true,
		"user_count":         true,
		"seats":              true,
		"users":              true,
		"client_count":       true,
		"clients":            true,
		"registration_count": true,
		"registrations":      true,
		"active_seats":       true,
		"active_users":       true,
	}
	var walk func(v any, path string)
	walk = func(v any, path string) {
		switch node := v.(type) {
		case map[string]any:
			for k, child := range node {
				if forbidden[strings.ToLower(k)] {
					t.Fatalf("forbidden headcount field %q found at %s", k, path+"."+k)
				}
				walk(child, path+"."+k)
			}
		case []any:
			for i, child := range node {
				walk(child, path+"["+strconv.Itoa(i)+"]")
			}
		}
	}
	walk(decoded, "$")
}
