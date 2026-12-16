package models

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// 名称来自上报端。待写集合和文件各限制为约 1 MiB 的名称文本，避免任意名称无限累积。
const maxUnmatchedNames = 8192

// Unmatched 只保存本次进程运行期间未命中的模型名，不参与模型注册或统计。
type Unmatched struct {
	path    string
	mu      sync.Mutex
	pending map[string]struct{}
	last    *Registry // 仅后台写入协程访问，用于识别目录热更新。
}

// NewUnmatched 在开始接收上报前清除上一轮记录；诊断文件不能覆盖数据库或配置文件。
func NewUnmatched(sqlitePath string, configPaths ...string) (*Unmatched, error) {
	path := filepath.Join(filepath.Dir(sqlitePath), "unmatched-models.txt")
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return nil, fmt.Errorf("unmatched model list is not a regular file: %s", path)
	}
	for _, other := range append([]string{sqlitePath, PersistPath(sqlitePath)}, configPaths...) {
		if sameOrIdenticalFile(path, other) {
			return nil, fmt.Errorf("unmatched model list conflicts with a configured file: %s", path)
		}
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return &Unmatched{path: path}, nil
}

// Record 接收 Resolve 已校验的名称末段。每份快照只加一次锁，全程不访问磁盘。
func (u *Unmatched) Record(names []string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.pending == nil {
		u.pending = make(map[string]struct{})
	}
	for _, name := range names {
		if len(u.pending) >= maxUnmatchedNames {
			break
		}
		key := asciiLower(name)
		if _, exists := u.pending[key]; !exists {
			// 末段可能引用很长的原始路由字符串，只保留名称本身。
			u.pending[strings.Clone(key)] = struct{}{}
		}
	}
}

// Run 仅按周期落盘。重启会清空清单，停机时不再补写。
func (u *Unmatched) Run(ctx context.Context, registry func() *Registry, logger *slog.Logger) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := u.Flush(registry()); err != nil {
				logger.Warn("flush unmatched model list", "error", err)
			}
		}
	}
}

// Flush 由单个后台任务串行调用。换出待写集合后即释放锁，读写期间的新上报留到下一批。
func (u *Unmatched) Flush(registry *Registry) error {
	u.mu.Lock()
	batch := u.pending
	u.pending = nil
	u.mu.Unlock()
	if len(batch) == 0 && (u.last == nil || u.last == registry) {
		return nil
	}
	if err := u.save(registry, batch); err != nil {
		u.Record(slices.Collect(maps.Keys(batch)))
		return err
	}
	u.last = registry
	return nil
}

func (u *Unmatched) save(registry *Registry, batch map[string]struct{}) error {
	data, err := readBoundedFile(u.path, maxUnmatchedNames*(128+1))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// 优先保留已写入的名称，按当前目录重新匹配，移除新收录的模型和别名。
	names := make(map[string]struct{})
	add := func(name string) {
		if name == "" || len(names) >= maxUnmatchedNames {
			return
		}
		if resolved, err := registry.Resolve(name); err == nil && !resolved.Matched {
			names[asciiLower(resolved.NormalizedName)] = struct{}{}
		}
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		add(line)
	}
	for name := range batch {
		add(name)
	}
	var out bytes.Buffer
	for _, name := range slices.Sorted(maps.Keys(names)) {
		out.WriteString(name)
		out.WriteByte('\n')
	}
	if bytes.Equal(data, out.Bytes()) {
		return nil
	}
	return writeFileAtomic(u.path, out.Bytes())
}
