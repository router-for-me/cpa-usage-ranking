package test

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

func TestReportAndSettlementDoNotTriggerCacheBuild(t *testing.T) {
	db, r := cacheFixture(t)
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "models.json")
	if err := os.WriteFile(path, []byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	catalog, err := models.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := models.Register(ctx, db.Writer, catalog)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int64
	item := cache.Item{ID: "fixture", Kind: periods.All, Encode: func(_ context.Context, _ statistics.Snapshot, w io.Writer) error {
		calls.Add(1)
		_, err := io.WriteString(w, "snapshot")
		return err
	}}
	c := newCache(t, r, []cache.Item{item}, time.Hour)
	_, _ = run(t, c)
	waitFor(t, func() bool { _, err := c.Current(); return err == nil })
	old, _ := c.Current()
	p, err := reports.Prepare(reports.Report{Revision: 2, Items: []reports.Item{{Model: "alpha", TotalTokens: 9, InputTokens: 9, RequestCount: 1, SuccessCount: 1}}})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	store := reports.NewStore(db.Writer, registry, func() time.Time { return now })
	if _, err = store.Apply(ctx, 1, "2026-12-31", p); err != nil {
		t.Fatal(err)
	}
	if err = reports.AdvanceWindow(ctx, db.Writer, time.Date(2027, 1, 3, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if ok, err := reports.Finalize(ctx, db.Writer, "2026-12-31", 1); err != nil || !ok {
		t.Fatal(ok, err)
	}
	if _, err = db.Writer.Exec(`UPDATE clients SET display_name='renamed',disabled=1 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	snapshot, err := c.Current()
	before, _ := old.Get("fixture")
	after, _ := snapshot.Get("fixture")
	if err != nil || before != after || calls.Load() != 1 {
		t.Fatal("mutation triggered cache refresh", calls.Load(), err)
	}
}

func TestCacheOnRoundStartPinsSingleRegistryPerRound(t *testing.T) {
	_, r := cacheFixture(t)
	var liveVersion atomic.Int64
	liveVersion.Store(1)
	var pinnedVersion atomic.Int64
	var observed [2]atomic.Int64

	items := []cache.Item{
		{
			ID: "first", Kind: periods.Day, Encode: func(_ context.Context, _ statistics.Snapshot, w io.Writer) error {
				observed[0].Store(pinnedVersion.Load())
				// 模拟一轮构建中途目录发生热更新。
				liveVersion.Store(2)
				_, err := io.WriteString(w, "a")
				return err
			},
		},
		{
			ID: "second", Kind: periods.All, Encode: func(_ context.Context, _ statistics.Snapshot, w io.Writer) error {
				observed[1].Store(pinnedVersion.Load())
				_, err := io.WriteString(w, "b")
				return err
			},
		},
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.OnRoundStart = func() { pinnedVersion.Store(liveVersion.Load()) }
	c, err := cache.New(r, items, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = run(t, c)
	waitFor(t, func() bool { _, err := c.Current(); return err == nil })
	if observed[0].Load() != 1 || observed[1].Load() != 1 {
		t.Fatalf("same cache round observed inconsistent registry versions: first=%d second=%d", observed[0].Load(), observed[1].Load())
	}
	// 收到目录热更新刷新通知后，下一轮整轮看到新版本 2。
	c.RequestRefresh()
	waitFor(t, func() bool { return observed[1].Load() == 2 })
	if observed[0].Load() != 2 || observed[1].Load() != 2 {
		t.Fatalf("second round did not observe updated registry version 2: first=%d second=%d", observed[0].Load(), observed[1].Load())
	}
}

func TestCacheIncludeModelsTimeoutFallsBackWithFreshDeadline(t *testing.T) {
	// 当 IncludeModels 读取耗尽单次 ItemTimeout 发生 DeadlineExceeded 时，
	// build 必须基于 worker 根 ctx 分配新的独立超时再回退到仅 model_id=0 总计，不得复用已过期 deadline。
	reader := &timeoutFallbackReader{}
	var encoded atomic.Bool
	errCh := make(chan error, 1)
	item := cache.Item{
		ID:            "overall-timeout-fallback",
		Kind:          periods.All,
		Public:        true,
		IncludeModels: true,
		Encode: func(ctx context.Context, s statistics.Snapshot, w io.Writer) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if len(s.ModelRows) != 0 {
				err := io.ErrUnexpectedEOF
				select {
				case errCh <- err:
				default:
				}
				return err
			}
			encoded.Store(true)
			_, err := io.WriteString(w, "ok")
			return err
		},
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.ItemTimeout = 25 * time.Millisecond
	// 顺带验证类型化 nil 自定义 reader 必须被 cache.New 拒绝，而非等到首次 Read 才 panic。
	var nilReader *timeoutFallbackReader
	if _, err := cache.New(nilReader, []cache.Item{item}, opts, slog.New(slog.NewTextHandler(io.Discard, nil))); err == nil {
		t.Fatal("cache.New accepted typed-nil custom SnapshotReader")
	}
	c, err := cache.New(reader, []cache.Item{item}, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = run(t, c)
	waitFor(t, func() bool { _, err := c.Current(); return err == nil })
	select {
	case encErr := <-errCh:
		t.Fatalf("fallback snapshot unexpectedly contained ModelRows: %v", encErr)
	default:
	}
	if !encoded.Load() || reader.includeCalls.Load() < 1 || reader.fallbackCalls.Load() < 1 {
		t.Fatalf("expected timeout fallback to succeed with fresh deadline: encoded=%v include=%d fallback=%d", encoded.Load(), reader.includeCalls.Load(), reader.fallbackCalls.Load())
	}
}

func TestCacheEncodeGetsIndependentTimeoutAfterSlowDetailRead(t *testing.T) {
	// 通过比较 Read 与 Encode 实际收到的 context.Deadline，脱离调度器时钟抖动验证编码阶段拿到的是基于 worker 的新超时。
	const itemTimeout = 40 * time.Millisecond
	reader := &slowSuccessReader{delay: 15 * time.Millisecond}
	var encodeDeadline atomic.Int64
	item := cache.Item{
		ID:            "slow-read-independent-encode",
		Kind:          periods.All,
		Public:        true,
		IncludeModels: true,
		Encode: func(ctx context.Context, _ statistics.Snapshot, w io.Writer) error {
			dl, ok := ctx.Deadline()
			if !ok {
				return context.DeadlineExceeded
			}
			encodeDeadline.Store(dl.UnixNano())
			_, err := io.WriteString(w, "encoded")
			return err
		},
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.ItemTimeout = itemTimeout
	c, err := cache.New(reader, []cache.Item{item}, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = run(t, c)
	waitFor(t, func() bool { _, err := c.Current(); return err == nil })
	readDL := reader.readDeadline.Load()
	encDL := encodeDeadline.Load()
	if readDL == 0 || encDL <= readDL {
		t.Fatalf("encode deadline (%d) was not strictly later than read deadline (%d)", encDL, readDL)
	}
}

type slowSuccessReader struct {
	delay        time.Duration
	readDeadline atomic.Int64
}

func (r *slowSuccessReader) Read(ctx context.Context, s statistics.Selection) (statistics.Snapshot, error) {
	if dl, ok := ctx.Deadline(); ok {
		r.readDeadline.Store(dl.UnixNano())
	}
	select {
	case <-time.After(r.delay):
	case <-ctx.Done():
		return statistics.Snapshot{}, ctx.Err()
	}
	return statistics.Snapshot{
		Kind:  s.Kind,
		Start: "0001-01-01",
		Rows:  map[int64]reports.Metrics{1: {TotalTokens: 10, RequestCount: 1, SuccessCount: 1}},
	}, nil
}

type timeoutFallbackReader struct {
	includeCalls  atomic.Int64
	fallbackCalls atomic.Int64
}

func (r *timeoutFallbackReader) Read(ctx context.Context, s statistics.Selection) (statistics.Snapshot, error) {
	if s.IncludeModels {
		r.includeCalls.Add(1)
		<-ctx.Done()
		return statistics.Snapshot{}, ctx.Err()
	}
	r.fallbackCalls.Add(1)
	if ctx.Err() != nil {
		return statistics.Snapshot{}, ctx.Err()
	}
	return statistics.Snapshot{
		Kind:  s.Kind,
		Start: "0001-01-01",
		Rows:  map[int64]reports.Metrics{1: {TotalTokens: 10, RequestCount: 1, SuccessCount: 1}},
	}, nil
}
