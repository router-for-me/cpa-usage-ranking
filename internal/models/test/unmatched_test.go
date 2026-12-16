package test

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"cpa-usage-ranking/internal/models"
)

func checkUnmatchedFile(t *testing.T, path, want string) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || string(data) != want {
		t.Fatalf("unmatched list = %q, %v; want %q", data, err, want)
	}
}

func TestUnmatchedRunFlushesOnScheduleButNotOnShutdown(t *testing.T) {
	dir := t.TempDir()
	sqlitePath := filepath.Join(dir, "ranking.db")
	path := filepath.Join(dir, "unmatched-models.txt")
	db := openModelDB(t, sqlitePath)
	var current atomic.Pointer[models.Registry]
	current.Store(register(t, db, item("known", nil, `{}`)))
	updated := register(t, db, item("known", []string{"new-alias"}, `{}`))
	list, err := models.NewUnmatched(sqlitePath)
	if err != nil {
		t.Fatal(err)
	}

	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go list.Run(ctx, current.Load, slog.New(slog.DiscardHandler))
		synctest.Wait()
		list.Record([]string{"Zulu", "new-alias-high", "ZULU"})
		const interval = 10 * time.Minute
		time.Sleep(interval - time.Second)
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("file created before first tick: %v", err)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		checkUnmatchedFile(t, path, "new-alias-high\nzulu\n")

		list.Record([]string{"zulu", "Alpha-1214"})
		time.Sleep(interval)
		synctest.Wait()
		checkUnmatchedFile(t, path, "alpha-1214\nnew-alias-high\nzulu\n")

		// 没有新上报时，目录变更也应清除已能通过别名和网关后缀匹配的名称。
		current.Store(updated)
		time.Sleep(interval)
		synctest.Wait()
		checkUnmatchedFile(t, path, "alpha-1214\nzulu\n")
		list.Record([]string{"pending-at-shutdown"})
	})
	checkUnmatchedFile(t, path, "alpha-1214\nzulu\n")
	if _, err := models.NewUnmatched(sqlitePath); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("previous run survived restart: %v", err)
	}
}

func TestUnmatchedFlushRetriesAndKeepsConcurrentArrivals(t *testing.T) {
	dir := t.TempDir()
	sqlitePath := filepath.Join(dir, "ranking.db")
	path := filepath.Join(dir, "unmatched-models.txt")
	registry := register(t, openModelDB(t, sqlitePath), item("known", nil, `{}`))
	list, err := models.NewUnmatched(sqlitePath)
	if err != nil {
		t.Fatal(err)
	}
	list.Record([]string{"first"})
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := list.Flush(registry); err == nil {
		t.Fatal("expected a file error")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Go(func() { list.Record([]string{"second", "FIRST"}) })
	if err := list.Flush(registry); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if err := list.Flush(registry); err != nil {
		t.Fatal(err)
	}
	checkUnmatchedFile(t, path, "first\nsecond\n")
}

func TestUnmatchedResetPreservesConfiguredFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "unmatched-models.txt")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := models.NewUnmatched(path); err == nil {
		t.Fatal("accepted the SQLite path")
	}
	if _, err := models.NewUnmatched(filepath.Join(dir, "ranking.db"), path); err == nil {
		t.Fatal("accepted a configuration path")
	}
	checkUnmatchedFile(t, path, "keep")
}

func TestUnmatchedResetPreservesSymlinkedCatalog(t *testing.T) {
	dir := t.TempDir()
	sqlitePath := filepath.Join(dir, "ranking.db")
	persistPath := models.PersistPath(sqlitePath)
	content := catalogJSON(item("saved-model", nil, `{}`))
	writeCatalogFile(t, filepath.Join(dir, "unmatched-models.txt"), content)
	if err := os.Symlink("unmatched-models.txt", persistPath); err != nil {
		t.Fatal(err)
	}

	if _, err := models.NewUnmatched(sqlitePath); err == nil {
		t.Error("accepted the persisted catalog as the unmatched list")
	}
	checkUnmatchedFile(t, persistPath, content)
}
