package models

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

const (
	DefaultRefreshInterval = 30 * time.Minute
	DefaultFetchTimeout    = 10 * time.Second
	DefaultRegisterTimeout = 15 * time.Second
	DefaultMaxRemoteBytes  = 2 << 20
	maxRemoteRedirects     = 5
)

var (
	ErrRefreshDisabled     = errors.New("model catalog remote refresh disabled")
	ErrUpstreamUnavailable = errors.New("model catalog upstream unavailable")
	ErrUpstreamInvalid     = errors.New("model catalog upstream invalid")
)

var (
	loopbackIPv4 = netip.MustParseAddr("127.0.0.1")
	loopbackIPv6 = netip.MustParseAddr("::1")
)

// Seed 保存启动阶段已完成校验的种子目录及其原始 JSON 字节。
type Seed struct {
	Path    string
	Catalog *Catalog
	JSON    []byte
}

// LoadSeed 读取并校验本地种子 models.json，供启动期在打开 SQLite 前快速失败。
func LoadSeed(path string) (Seed, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Seed{}, fmt.Errorf("read model catalog %q: %w", path, err)
	}
	catalog, err := LoadBytes(data)
	if err != nil {
		return Seed{}, fmt.Errorf("model catalog %q: %w", path, err)
	}
	return Seed{Path: path, Catalog: catalog, JSON: data}, nil
}

// PersistPath 返回与 SQLite 同目录的模型目录持久化路径（如 /data/models.json）。
func PersistPath(sqlitePath string) string {
	trimmed := strings.TrimSpace(sqlitePath)
	if trimmed == "" || trimmed == ":memory:" {
		return ""
	}
	return filepath.Join(filepath.Dir(trimmed), "models.json")
}

// ConflictsWithPersistPath 报告 SQLite 数据库路径是否与模型目录持久化路径重合。
func ConflictsWithPersistPath(sqlitePath string) bool {
	persist := PersistPath(sqlitePath)
	return persist != "" && sameOrIdenticalFile(strings.TrimSpace(sqlitePath), persist)
}

// ValidateRemoteURL 校验远程 models.json 地址，仅放行 https 及本地回环 http。
func ValidateRemoteURL(raw string) error {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return errors.New("must be a non-empty URL without surrounding whitespace")
	}
	if strings.ContainsRune(raw, '#') {
		return errors.New("must not contain a fragment")
	}
	for _, r := range raw {
		if unicode.IsControl(r) || r == ' ' {
			return errors.New("must not contain whitespace or control characters")
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Opaque != "" || u.Host == "" || u.Hostname() == "" {
		return errors.New("must be a valid absolute URL with a host")
	}
	if u.User != nil {
		return errors.New("must not contain userinfo")
	}
	if strings.HasSuffix(u.Host, ":") {
		return errors.New("must not have an empty port")
	}
	if port := u.Port(); port != "" {
		parsed, err := strconv.ParseUint(port, 10, 16)
		if err != nil || parsed == 0 {
			return errors.New("must have a valid port between 1 and 65535")
		}
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if isAllowedLoopbackHost(u.Hostname()) {
			return nil
		}
		return errors.New("must use https (or http only for loopback 127.0.0.1, localhost, or [::1])")
	default:
		return errors.New("must use https (or http only for loopback 127.0.0.1, localhost, or [::1])")
	}
}

func isAllowedLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return addr == loopbackIPv4 || addr == loopbackIPv6
}

// Snapshot 是无锁发布给日报解析与公开查询接口的不可变模型目录快照。
type Snapshot struct {
	Registry   *Registry
	JSON       []byte
	ETag       string
	Digest     [32]byte
	ModelCount int
	UpdatedAt  time.Time
}

// RefreshResult 描述一次远程拉取或手动同步的观测结果。
type RefreshResult struct {
	Updated    bool
	ModelCount int
	UpdatedAt  time.Time
}

// RegisterFunc 负责在运行期单事务内注册新模型目录（生产环境经由 reports.Writer 维护槽）。
type RegisterFunc func(ctx context.Context, catalog *Catalog) (*Registry, error)

// ManagerOptions 配置模型目录管理器的种子、持久化、远程轮询与测试注入项。
type ManagerOptions struct {
	Seed            *Seed
	SeedPath        string
	PersistPath     string
	RemoteURL       string
	RefreshInterval time.Duration
	FetchTimeout    time.Duration
	RegisterTimeout time.Duration
	MaxBytes        int64
	InitialBackoffs []time.Duration
	Transport       http.RoundTripper
	Register        RegisterFunc
	OnUpdated       func()
	Logger          *slog.Logger
	Now             func() time.Time
}

type refreshFlight struct {
	done   chan struct{}
	result RefreshResult
	err    error
}

// Manager 原子持有当前生效的模型目录快照，并协调后台定时拉取与手动同步。
type Manager struct {
	current         atomic.Pointer[Snapshot]
	persistPath     string
	persistDirty    atomic.Bool
	remoteURL       string
	refreshInterval time.Duration
	fetchTimeout    time.Duration
	registerTimeout time.Duration
	maxBytes        int64
	initialBackoffs []time.Duration
	client          *http.Client
	register        RegisterFunc
	onUpdated       func()
	logger          *slog.Logger
	now             func() time.Time

	running       atomic.Bool
	initialSynced atomic.Bool

	// flightMu 保护单飞合并状态、关闭标记与飞行计数，确保 Close 等待全部拉取结束。
	flightMu   sync.Mutex
	inFlight   *refreshFlight
	closed     bool
	remoteETag string
	stopCtx    context.Context
	stopCancel context.CancelFunc
	flightWG   sync.WaitGroup
}

// NewManager 完成启动期种子校验、持久化目录回退加载与首轮单事务注册。
// 运行期刷新通过 opts.Register 串行提交；启动阶段直接写入 writer，不调用 opts.Register。
func NewManager(ctx context.Context, writer *sql.DB, opts ManagerOptions) (*Manager, error) {
	if writer == nil {
		return nil, errors.New("model catalog manager requires sqlite writer")
	}
	if opts.RefreshInterval < 0 {
		return nil, errors.New("model catalog refresh interval must be non-negative")
	}
	if opts.RemoteURL != "" {
		if err := ValidateRemoteURL(opts.RemoteURL); err != nil {
			return nil, fmt.Errorf("invalid remote model catalog URL: %w", err)
		}
	}
	var seed Seed
	if opts.Seed != nil {
		if opts.Seed.Catalog == nil || len(opts.Seed.JSON) == 0 {
			return nil, errors.New("invalid preloaded model catalog seed")
		}
		seed = *opts.Seed
	} else if opts.SeedPath != "" {
		loaded, err := LoadSeed(opts.SeedPath)
		if err != nil {
			return nil, err
		}
		seed = loaded
	} else {
		return nil, errors.New("model catalog seed is required")
	}

	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	fetchTimeout := opts.FetchTimeout
	if fetchTimeout <= 0 {
		fetchTimeout = DefaultFetchTimeout
	}
	registerTimeout := opts.RegisterTimeout
	if registerTimeout <= 0 {
		registerTimeout = DefaultRegisterTimeout
	}
	maxBytes := opts.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxRemoteBytes
	}
	backoffs := append([]time.Duration(nil), opts.InitialBackoffs...)
	if len(backoffs) == 0 {
		backoffs = []time.Duration{time.Minute, 5 * time.Minute}
	}
	registerFn := opts.Register
	if registerFn == nil {
		registerFn = func(regCtx context.Context, cat *Catalog) (*Registry, error) {
			return Register(regCtx, writer, cat)
		}
	}

	activeCatalog := seed.Catalog
	activeJSON := seed.JSON
	persistPath := strings.TrimSpace(opts.PersistPath)
	if persistPath != "" {
		var mainDBFile string
		if err := writer.QueryRowContext(ctx, "SELECT file FROM pragma_database_list WHERE name='main'").Scan(&mainDBFile); err == nil && mainDBFile != "" {
			if sameOrIdenticalFile(mainDBFile, persistPath) {
				return nil, fmt.Errorf("persisted model catalog path %q conflicts with sqlite database %q", persistPath, mainDBFile)
			}
		}
	}
	persistDirty := false
	if persistPath != "" && !sameCleanPath(seed.Path, persistPath) {
		persistedBytes, err := readBoundedFile(persistPath, maxBytes)
		switch {
		case errors.Is(err, os.ErrNotExist):
			persistDirty = true
		case err != nil:
			logger.Warn("failed to read persisted model catalog; falling back to seed", "error", err.Error())
			persistDirty = true
		default:
			persistedCatalog, parseErr := LoadBytes(persistedBytes)
			switch {
			case parseErr != nil:
				logger.Warn("persisted model catalog is invalid; falling back to seed", "error", parseErr.Error())
				persistDirty = true
			case len(persistedCatalog.models) == 0:
				logger.Warn("persisted model catalog is empty; falling back to seed")
				persistDirty = true
			default:
				activeCatalog = persistedCatalog
				activeJSON = persistedBytes
			}
		}
	}

	registry, err := Register(ctx, writer, activeCatalog)
	if err != nil {
		return nil, err
	}
	if !supportsCostPricing(activeCatalog) {
		logger.Warn("model catalog currency or price_unit unsupported for cost leaderboard; cost board disabled",
			"currency", activeCatalog.Currency(), "price_unit", activeCatalog.PriceUnit())
	}
	snap := buildSnapshot(registry, activeJSON, len(activeCatalog.models), now().UTC())
	stopCtx, stopCancel := context.WithCancel(context.Background())
	m := &Manager{
		persistPath:     persistPath,
		remoteURL:       opts.RemoteURL,
		refreshInterval: opts.RefreshInterval,
		fetchTimeout:    fetchTimeout,
		registerTimeout: registerTimeout,
		maxBytes:        maxBytes,
		initialBackoffs: backoffs,
		client:          newRemoteHTTPClient(opts.Transport),
		register:        registerFn,
		onUpdated:       opts.OnUpdated,
		logger:          logger,
		now:             now,
		stopCtx:         stopCtx,
		stopCancel:      stopCancel,
	}
	m.persistDirty.Store(persistDirty)
	m.current.Store(snap)
	return m, nil
}

// Snapshot 无锁返回当前生效快照的浅拷贝（JSON 切片只读，调用方不得修改）。
func (m *Manager) Snapshot() Snapshot {
	snap := m.current.Load()
	if snap == nil {
		return Snapshot{}
	}
	return *snap
}

// Registry 无锁返回当前生效的模型目录注册表。
func (m *Manager) Registry() *Registry {
	snap := m.current.Load()
	if snap == nil {
		return nil
	}
	return snap.Registry
}

// RefreshEnabled 报告是否已配置远程模型目录地址。
func (m *Manager) RefreshEnabled() bool {
	return m.remoteURL != ""
}

// Refresh 触发一次远程拉取并与其他并发调用合并；单个调用方取消不中断共享拉取协程。
func (m *Manager) Refresh(ctx context.Context) (RefreshResult, error) {
	if m.remoteURL == "" {
		return RefreshResult{}, ErrRefreshDisabled
	}
	if err := ctx.Err(); err != nil {
		return RefreshResult{}, err
	}
	m.flightMu.Lock()
	if m.closed {
		m.flightMu.Unlock()
		return RefreshResult{}, context.Canceled
	}
	flight := m.inFlight
	if flight == nil {
		flight = &refreshFlight{done: make(chan struct{})}
		m.inFlight = flight
		m.flightWG.Add(1)
		go m.runFlight(flight)
	}
	m.flightMu.Unlock()

	select {
	case <-flight.done:
		if err := ctx.Err(); err != nil {
			return RefreshResult{}, err
		}
		return flight.result, flight.err
	case <-ctx.Done():
		return RefreshResult{}, ctx.Err()
	}
}

// Run 在启动就绪后立即异步首拉一次；首拉未成功前按有界退避重试（不超过设定周期），成功后按固定周期轮询。
func (m *Manager) Run(ctx context.Context) {
	if m.remoteURL == "" || m.refreshInterval <= 0 {
		return
	}
	if !m.running.CompareAndSwap(false, true) {
		return
	}
	defer m.running.Store(false)

	failures := 0
	for {
		if ctx.Err() != nil {
			return
		}
		res, err := m.Refresh(ctx)
		var delay time.Duration
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			m.logger.Warn("model catalog refresh failed", "error", err.Error())
			if m.initialSynced.Load() {
				delay = m.refreshInterval
			} else {
				idx := failures
				if idx >= len(m.initialBackoffs) {
					idx = len(m.initialBackoffs) - 1
				}
				delay = m.initialBackoffs[idx]
				if delay > m.refreshInterval {
					delay = m.refreshInterval
				}
				failures++
			}
		} else {
			failures = 0
			if res.Updated {
				m.logger.Info("model catalog updated", "model_count", res.ModelCount)
			}
			delay = m.refreshInterval
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// Close 取消并等待正在进行的后台/单飞拉取退出，须在关闭 reportWriter 和数据库前调用。
func (m *Manager) Close() {
	m.flightMu.Lock()
	if !m.closed {
		m.closed = true
		m.stopCancel()
	}
	m.flightMu.Unlock()
	m.flightWG.Wait()
}

func (m *Manager) runFlight(flight *refreshFlight) {
	defer m.flightWG.Done()
	res, err := m.doRefresh()
	m.flightMu.Lock()
	flight.result = res
	flight.err = err
	m.inFlight = nil
	close(flight.done)
	m.flightMu.Unlock()
}

func (m *Manager) doRefresh() (RefreshResult, error) {
	fetchCtx, fetchCancel := context.WithTimeout(m.stopCtx, m.fetchTimeout)
	defer fetchCancel()

	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, m.remoteURL, nil)
	if err != nil {
		return RefreshResult{}, fmt.Errorf("%w: build request: %s", ErrUpstreamUnavailable, sanitizeRemoteError(err))
	}
	req.Header.Set("Accept", "application/json")
	if m.remoteETag != "" {
		req.Header.Set("If-None-Match", m.remoteETag)
	}

	resp, err := m.client.Do(req)
	if err != nil {
		if m.stopCtx.Err() != nil {
			return RefreshResult{}, m.stopCtx.Err()
		}
		return RefreshResult{}, fmt.Errorf("%w: %s", ErrUpstreamUnavailable, sanitizeRemoteError(err))
	}
	defer resp.Body.Close()

	current := m.current.Load()
	if resp.StatusCode == http.StatusNotModified {
		if etag := strings.TrimSpace(resp.Header.Get("ETag")); etag != "" {
			m.remoteETag = etag
		}
		if err := m.ensurePersistedIfMissing(current.JSON); err != nil {
			return RefreshResult{}, err
		}
		m.initialSynced.Store(true)
		return RefreshResult{Updated: false, ModelCount: current.ModelCount, UpdatedAt: current.UpdatedAt}, nil
	}
	if resp.StatusCode != http.StatusOK {
		return RefreshResult{}, fmt.Errorf("%w: unexpected status %d", ErrUpstreamUnavailable, resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, m.maxBytes+1))
	if err != nil {
		if m.stopCtx.Err() != nil {
			return RefreshResult{}, m.stopCtx.Err()
		}
		return RefreshResult{}, fmt.Errorf("%w: read body: %s", ErrUpstreamUnavailable, sanitizeRemoteError(err))
	}
	if int64(len(body)) > m.maxBytes {
		return RefreshResult{}, fmt.Errorf("%w: response exceeds %d bytes", ErrUpstreamInvalid, m.maxBytes)
	}

	responseETag := strings.TrimSpace(resp.Header.Get("ETag"))
	digest := sha256.Sum256(body)
	if current != nil && current.Digest == digest && current.ModelCount > 0 {
		if err := m.ensurePersistedIfMissing(body); err != nil {
			return RefreshResult{}, err
		}
		m.remoteETag = responseETag
		m.initialSynced.Store(true)
		return RefreshResult{Updated: false, ModelCount: current.ModelCount, UpdatedAt: current.UpdatedAt}, nil
	}

	catalog, err := LoadBytes(body)
	if err != nil {
		return RefreshResult{}, fmt.Errorf("%w: %v", ErrUpstreamInvalid, err)
	}
	if len(catalog.models) == 0 {
		return RefreshResult{}, fmt.Errorf("%w: model catalog must contain at least one model", ErrUpstreamInvalid)
	}

	// 校验通过后按严格顺序提交：先单事务注册 SQLite，再原子覆写磁盘，最后无锁切换内存快照。
	regCtx, regCancel := context.WithTimeout(m.stopCtx, m.registerTimeout)
	reg, err := m.register(regCtx, catalog)
	regCancel()
	if err != nil {
		return RefreshResult{}, fmt.Errorf("register model catalog: %w", err)
	}
	if m.persistPath != "" {
		if err := writeFileAtomic(m.persistPath, body); err != nil {
			return RefreshResult{}, fmt.Errorf("persist model catalog: %w", err)
		}
		m.persistDirty.Store(false)
	}

	next := buildSnapshot(reg, body, len(catalog.models), m.now().UTC())
	m.current.Store(next)
	if !supportsCostPricing(catalog) {
		m.logger.Warn("model catalog currency or price_unit unsupported for cost leaderboard; cost board disabled",
			"currency", catalog.Currency(), "price_unit", catalog.PriceUnit())
	}
	m.remoteETag = responseETag
	m.initialSynced.Store(true)
	if m.onUpdated != nil {
		m.onUpdated()
	}
	return RefreshResult{Updated: true, ModelCount: next.ModelCount, UpdatedAt: next.UpdatedAt}, nil
}

func (m *Manager) ensurePersistedIfMissing(data []byte) error {
	if m.persistPath == "" || len(data) == 0 {
		return nil
	}
	needWrite := m.persistDirty.Load()
	if !needWrite {
		if _, err := os.Stat(m.persistPath); errors.Is(err, os.ErrNotExist) {
			needWrite = true
		}
	}
	if !needWrite {
		return nil
	}
	if err := writeFileAtomic(m.persistPath, data); err != nil {
		return fmt.Errorf("persist model catalog: %w", err)
	}
	m.persistDirty.Store(false)
	return nil
}

func buildSnapshot(reg *Registry, raw []byte, count int, updatedAt time.Time) *Snapshot {
	cloned := bytes.Clone(raw)
	digest := sha256.Sum256(cloned)
	return &Snapshot{
		Registry:   reg,
		JSON:       cloned,
		ETag:       fmt.Sprintf(`"%x"`, digest),
		Digest:     digest,
		ModelCount: count,
		UpdatedAt:  updatedAt,
	}
}

func newRemoteHTTPClient(transport http.RoundTripper) *http.Client {
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRemoteRedirects {
				return errors.New("stopped after too many redirects")
			}
			if err := ValidateRemoteURL(req.URL.String()); err != nil {
				return err
			}
			if len(via) > 0 {
				prev := via[len(via)-1].URL
				// 禁止任一跳从 HTTPS 降级重定向到非 HTTPS（含本地回环 HTTP），防止链式重定向探测内网。
				if strings.EqualFold(prev.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
					return errors.New("cross-scheme redirect from https is forbidden")
				}
				// 重定向时不向下一跳附带上一跳 Referer，避免泄露自定义带查询签名的上游地址。
				req.Header.Del("Referer")
			}
			return nil
		},
	}
}

func sanitizeRemoteError(err error) string {
	if err == nil {
		return ""
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		redacted := redactURLString(urlErr.URL)
		inner := sanitizeRemoteError(urlErr.Err)
		if urlErr.Op != "" && redacted != "" {
			return fmt.Sprintf("%s %q: %s", urlErr.Op, redacted, inner)
		}
		return inner
	}
	return err.Error()
}

func redactURLString(raw string) string {
	if raw == "" {
		return ""
	}
	if idx := strings.IndexAny(raw, "?#"); idx >= 0 {
		raw = raw[:idx]
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return raw
	}
	u.User = nil
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	return u.String()
}

func sameCleanPath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if ca == cb {
		return true
	}
	aa, errA := filepath.Abs(ca)
	ab, errB := filepath.Abs(cb)
	return errA == nil && errB == nil && aa == ab
}

func sameOrIdenticalFile(a, b string) bool {
	if sameCleanPath(a, b) {
		return true
	}
	if a == "" || b == "" {
		return false
	}
	infoA, errA := os.Stat(a)
	infoB, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(infoA, infoB)
}

func readBoundedFile(path string, maxBytes int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file exceeds %d bytes", maxBytes)
	}
	return data, nil
}

// 只匹配下方 os.CreateTemp 生成的数字后缀，不清理用户的 .models-backup.tmp 等文件。
var modelTempName = regexp.MustCompile(`^\.models-[0-9]+\.tmp$`)

// CleanupTempFiles 在模型目录刷新和清单写入任务启动前，清理上一次运行意外中断的临时文件。
func CleanupTempFiles(sqlitePath string, configPaths ...string) error {
	dir := filepath.Dir(sqlitePath)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	protected := append([]string{sqlitePath, PersistPath(sqlitePath)}, configPaths...)
	var failures error
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !modelTempName.MatchString(entry.Name()) {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if slices.ContainsFunc(protected, func(other string) bool { return sameOrIdenticalFile(path, other) }) {
			continue
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			failures = errors.Join(failures, err)
		}
	}
	return failures
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".models-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	keep = true
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
