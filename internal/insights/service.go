package insights

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"cpa-usage-ranking/internal/models"
)

const (
	DefaultRefreshInterval = 5 * time.Minute
	DefaultReadTimeout     = 10 * time.Second
)

// Options 配置 Insights 内存快照后台刷新任务。
type Options struct {
	Interval    time.Duration
	Stagger     time.Duration // 首次定时刷新的错峰偏移（0 < Stagger < Interval），用于与排行榜刷新错开
	ReadTimeout time.Duration
	Now         func() time.Time
}

// DefaultOptions 返回默认刷新参数（与排行榜刷新错开半个周期）。
func DefaultOptions() Options {
	return Options{
		Interval:    DefaultRefreshInterval,
		Stagger:     DefaultRefreshInterval / 2,
		ReadTimeout: DefaultReadTimeout,
		Now:         time.Now,
	}
}

// Service 串行构建并原子发布不可变 Insights 快照；刷新失败时保留上一份快照。
type Service struct {
	reader           *sql.DB
	registry         func() *models.Registry
	opts             Options
	logger           *slog.Logger
	current          atomic.Pointer[Snapshot]
	running          atomic.Bool
	refreshMu        sync.Mutex
	refreshRequested chan struct{}
}

// New 创建 Insights 快照服务。registry 可为 nil（测试场景），非 nil 时每轮刷新固定同一份目录注册表。
func New(reader *sql.DB, registry func() *models.Registry, opts Options, logger *slog.Logger) (*Service, error) {
	if reader == nil || opts.Interval <= 0 || opts.ReadTimeout <= 0 || opts.Stagger < 0 || logger == nil {
		return nil, errors.New("invalid insights service options")
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Service{
		reader:           reader,
		registry:         registry,
		opts:             opts,
		logger:           logger,
		refreshRequested: make(chan struct{}, 1),
	}, nil
}

// Current 无锁返回当前已发布的不可变快照；首份快照就绪前返回 ErrUnavailable。
func (s *Service) Current() (*Snapshot, error) {
	snap := s.current.Load()
	if snap == nil {
		return nil, ErrUnavailable
	}
	return snap, nil
}

// RequestRefresh 合并触发一次异步刷新（如模型目录更新后），不在请求协程上访问 SQLite。
func (s *Service) RequestRefresh() {
	select {
	case s.refreshRequested <- struct{}{}:
	default:
	}
}

// Refresh 同步执行单轮快照读取与发布；失败时保留上一份快照不变。
func (s *Service) Refresh(ctx context.Context) error {
	s.refreshMu.Lock()
	defer s.refreshMu.Unlock()

	readCtx, cancel := context.WithTimeout(ctx, s.opts.ReadTimeout)
	defer cancel()

	var reg *models.Registry
	if s.registry != nil {
		reg = s.registry()
	}
	snap, err := ReadSnapshot(readCtx, s.reader, reg, s.opts.Now().UTC())
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	s.current.Store(snap)
	return nil
}

// Run 启动时立即尝试构建首份快照，随后按错峰相位和固定周期循环刷新。
func (s *Service) Run(ctx context.Context) error {
	if !s.running.CompareAndSwap(false, true) {
		return ErrRunning
	}
	defer s.running.Store(false)

	var staggerTimer *time.Timer
	var staggerCh <-chan time.Time
	var ticker *time.Ticker
	var tickCh <-chan time.Time
	defer func() {
		if staggerTimer != nil {
			staggerTimer.Stop()
		}
		if ticker != nil {
			ticker.Stop()
		}
	}()

	if s.opts.Stagger > 0 && s.opts.Stagger < s.opts.Interval {
		staggerTimer = time.NewTimer(s.opts.Stagger)
		staggerCh = staggerTimer.C
	} else {
		ticker = time.NewTicker(s.opts.Interval)
		tickCh = ticker.C
	}

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		select {
		case <-s.refreshRequested:
		default:
		}
		if err := s.Refresh(ctx); err != nil && ctx.Err() == nil {
			s.logger.Error("insights snapshot refresh failed", "error", err.Error())
		}
		if tickCh != nil {
			select {
			case <-tickCh:
			default:
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-staggerCh:
			staggerCh = nil
			ticker = time.NewTicker(s.opts.Interval)
			tickCh = ticker.C
		case <-tickCh:
		case <-s.refreshRequested:
		}
	}
}
