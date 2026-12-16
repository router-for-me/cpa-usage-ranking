package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"cpa-usage-ranking/internal/admin"
	"cpa-usage-ranking/internal/auth"
	"cpa-usage-ranking/internal/avatars"
	"cpa-usage-ranking/internal/buildinfo"
	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/clients"
	"cpa-usage-ranking/internal/config"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/insights"
	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/readiness"
	"cpa-usage-ranking/internal/registration"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
	"cpa-usage-ranking/internal/storage"
	"github.com/gin-gonic/gin"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	logger.Info("service starting", buildinfo.Get().LogAttrs()...)
	if err := run(logger); err != nil {
		logger.Error("service stopped", "error", err.Error())
		os.Exit(1)
	}
	logger.Info("service stopped")
}

func run(logger *slog.Logger) (err error) {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if cfg.AdminConfigInsecurePerm {
		logger.Warn("administrator configuration file has broad permissions; 0600 or 0640 recommended")
	}
	if cfg.AdminOwner != nil && !cfg.AdminAllowLocalHTTP && len(cfg.TrustedProxies) == 0 {
		logger.Warn("admin console requires HTTPS without RANKING_TRUSTED_PROXIES; configure RANKING_TRUSTED_PROXIES behind a reverse proxy or RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP=true for local HTTP")
	}
	if cfg.GitHub != nil && strings.HasPrefix(strings.ToLower(cfg.GitHub.PublicOrigin), "https://") && len(cfg.TrustedProxies) == 0 {
		logger.Warn("HTTPS GitHub OAuth enabled without RANKING_TRUSTED_PROXIES; forwarded client IP headers will be ignored behind a reverse proxy")
	}
	modelSeed, err := models.LoadSeed(cfg.ModelsPath)
	if err != nil {
		return err
	}
	gin.SetMode(gin.ReleaseMode)
	avatarFiles := avatars.BuiltinFS()
	catalog, err := avatars.Load(avatarFiles)
	if err != nil {
		return err
	}
	var frontend *httpserver.Frontend
	if cfg.WebDir != "" {
		frontend, err = httpserver.OpenFrontend(cfg.WebDir)
		if err != nil {
			return err
		}
		defer frontend.Close()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	db, err := storage.Open(ctx, cfg.SQLitePath)
	if err != nil {
		return err
	}
	// Serve 返回前已停止接入并排空请求，再释放数据库连接。
	defer func() { err = errors.Join(err, db.Close()) }()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		return err
	}
	if err := reports.AdvanceWindow(ctx, db.Writer, time.Now()); err != nil {
		return fmt.Errorf("advance report window: %w", err)
	}
	var reportWriter *reports.Writer
	var cacheService atomic.Pointer[cache.Cache]
	var insightsService atomic.Pointer[insights.Service]
	var roundRegistry atomic.Pointer[models.Registry]
	modelManager, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		Seed:            &modelSeed,
		PersistPath:     models.PersistPath(cfg.SQLitePath),
		RemoteURL:       cfg.ModelsURL,
		RefreshInterval: cfg.ModelsRefreshInterval,
		Logger:          logger,
		Register: func(regCtx context.Context, cat *models.Catalog) (*models.Registry, error) {
			return registerModelsViaWriter(regCtx, db.Writer, reportWriter, cat)
		},
		OnUpdated: func() {
			if cs := cacheService.Load(); cs != nil {
				cs.RequestRefresh()
			}
			if is := insightsService.Load(); is != nil {
				is.RequestRefresh()
			}
		},
	})
	if err != nil {
		return err
	}
	roundRegistry.Store(modelManager.Registry())
	logger.Info("sqlite initialized")
	repository := clients.NewRepository(db)
	reportAdmission, err := reports.NewAdmission(cfg.ReportIngestion, nil)
	if err != nil {
		modelManager.Close()
		return err
	}
	reportStore := reports.NewStoreWithRegistry(db.Writer, modelManager.Registry, nil)
	reportWriter, err = reports.NewWriter(reportStore, cfg.ReportWriter)
	if err != nil {
		modelManager.Close()
		return err
	}
	defer func() {
		shutdown, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()
		err = errors.Join(err, reportWriter.Close(shutdown))
	}()
	// 确保早退路径也能释放模型管理器内部取消上下文，且正常停机时先于 reportWriter.Close 排空。
	defer modelManager.Close()
	windowCtx, stopWindow := context.WithCancel(context.Background())
	windowDone := make(chan struct{})
	go func() { defer close(windowDone); watchReportWindow(windowCtx, db.Writer, logger) }()
	defer func() { stopWindow(); <-windowDone }()
	maintenanceOptions := reports.DefaultMaintenanceOptions()
	maintenanceOptions.DailyRetentionDays = cfg.DailyRetentionDays
	maintenance, err := reports.NewMaintenance(db.Reader, db.Writer, reportWriter, logger, maintenanceOptions)
	if err != nil {
		return err
	}
	maintenanceCtx, stopMaintenance := context.WithCancel(context.Background())
	maintenanceDone := make(chan struct{})
	go func() { defer close(maintenanceDone); maintenance.Run(maintenanceCtx) }()
	// 先停止生产者，之后关闭 writer 并等待事务释放，最后才关闭数据库。
	defer func() { stopMaintenance(); <-maintenanceDone }()
	reader, err := statistics.NewReader(db.Reader, cfg.StatisticsMaxCandidates, cfg.StatisticsReadTimeout)
	if err != nil {
		return err
	}
	cacheOptions := cache.DefaultOptions()
	cacheOptions.Interval = cfg.CacheRefreshInterval
	cacheOptions.ItemTimeout = max(cacheOptions.ItemTimeout, cfg.StatisticsReadTimeout)
	cacheOptions.OnRoundStart = func() {
		roundRegistry.Store(modelManager.Registry())
	}
	cs, err := cache.New(reader, leaderboard.ItemsWithModels(roundRegistry.Load), cacheOptions, logger)
	if err != nil {
		return err
	}
	cacheService.Store(cs)
	cacheCtx, stopCache := context.WithCancel(context.Background())
	cacheDone := make(chan struct{})
	go func() {
		defer close(cacheDone)
		if err := cs.Run(cacheCtx); err != nil && !errors.Is(err, context.Canceled) {
			logger.Error("cache worker stopped", "error", err.Error())
		}
	}()
	defer func() { stopCache(); <-cacheDone }()
	insightsOptions := insights.DefaultOptions()
	insightsOptions.Interval = cfg.CacheRefreshInterval
	insightsOptions.Stagger = cfg.CacheRefreshInterval / 2
	insightsOptions.ReadTimeout = cfg.StatisticsReadTimeout
	is, err := insights.New(db.Reader, modelManager.Registry, insightsOptions, logger)
	if err != nil {
		return err
	}
	insightsService.Store(is)
	insightsCtx, stopInsights := context.WithCancel(context.Background())
	insightsDone := make(chan struct{})
	go func() {
		defer close(insightsDone)
		if err := is.Run(insightsCtx); err != nil && !errors.Is(err, context.Canceled) {
			logger.Error("insights worker stopped", "error", err.Error())
		}
	}()
	defer func() { stopInsights(); <-insightsDone }()
	ready := readiness.NewWithRegistry(db, modelManager.Registry, catalog, cs)
	router := httpserver.NewRouterWithClientLimit(logger, ready.Ready, cfg.ClientAuthRequestsPerSecond)
	publicReadOptions := httpserver.DefaultPublicReadOptions()
	publicReadOptions.SourceRequestsPerMinute = cfg.PublicReadRequestsPerMinute
	publicRead, err := httpserver.NewPublicRead(publicReadOptions)
	if err != nil {
		return err
	}
	if err := httpserver.MountLeaderboards(router, cs, publicRead); err != nil {
		return err
	}
	if err := httpserver.MountModels(router, modelManager, publicRead); err != nil {
		return err
	}
	if err := httpserver.MountInsights(router, is, publicRead); err != nil {
		return err
	}
	if err := router.SetTrustedProxies(cfg.TrustedProxies); err != nil {
		return fmt.Errorf("configure trusted proxies: %w", err)
	}
	if err := httpserver.MountAvatars(router, catalog, avatarFiles); err != nil {
		return err
	}
	if frontend != nil {
		frontend.Mount(router)
	}
	var adminService *admin.Service
	if cfg.AdminOwner != nil {
		adminService, err = admin.New(*cfg.AdminOwner, db)
		if err != nil {
			return err
		}
	}
	if err := httpserver.MountAdmin(router, adminService, frontend, logger, httpserver.AdminHTTPOptions{
		AllowLocalHTTP: cfg.AdminAllowLocalHTTP, TrustedProxies: cfg.TrustedProxies, GroupIPv6By64: cfg.RegistrationIPv6By64,
		RequestRefresh: cs.RequestRefresh,
		Models:         modelManager,
	}); err != nil {
		return err
	}
	if err := httpserver.MountReports(router, auth.NewAuthenticator(repository), reportAdmission, reportWriter, int64(cfg.ReportIngestion.MaxBodyBytes)); err != nil {
		return err
	}
	httpserver.MountWithdraw(router, repository, cs.RequestRefresh)
	var github *registration.GitHub
	if cfg.GitHub != nil {
		github, err = registration.NewGitHub(*cfg.GitHub, nil)
		if err != nil {
			return err
		}
	}
	registrationOptions := registration.DefaultOptions()
	registrationOptions.Enabled = cfg.RegistrationEnabled && github != nil
	registrationOptions.RequestRefresh = cs.RequestRefresh
	registrationOptions.MaxSeatsPerGitHubAccount = cfg.MaxSeatsPerGitHubAccount
	registrationOptions.AllowedReturnOrigins = cfg.RegistrationAllowedReturnOrigins
	if cfg.GitHub != nil {
		registrationOptions.PublicOrigin = cfg.GitHub.PublicOrigin
	}
	registrationService, err := registration.NewService(db, catalog, registrationOptions)
	if err != nil {
		return err
	}
	if err := registrationService.PruneExpired(ctx); err != nil {
		return fmt.Errorf("prune expired registrations: %w", err)
	}
	registrationCtx, stopRegistrations := context.WithCancel(context.Background())
	registrationDone := make(chan struct{})
	go func() {
		defer close(registrationDone)
		watchRegistrationExpiry(registrationCtx, registrationService, logger)
	}()
	defer func() { stopRegistrations(); <-registrationDone }()
	requestLimiter, err := registration.NewRequestLimiter(cfg.RegistrationRequests, nil)
	if err != nil {
		return err
	}
	if err := httpserver.MountRegistration(router, registrationService, github, requestLimiter, httpserver.RegistrationHTTPOptions{
		GroupIPv6By64: cfg.RegistrationIPv6By64, MaxBodyBytes: int64(cfg.RegistrationMaxBodyBytes),
	}); err != nil {
		return err
	}
	listener, err := net.Listen("tcp", cfg.HTTPAddr)
	if err != nil {
		return fmt.Errorf("listen HTTP: %w", err)
	}
	modelsCtx, stopModels := context.WithCancel(context.Background())
	var modelWorkers sync.WaitGroup
	// 初始化和监听均成功后才清理上次记录；清理失败不影响接收上报。
	if err := models.CleanupTempFiles(cfg.SQLitePath, cfg.ModelsPath, cfg.AdminConfigFile); err != nil {
		logger.Warn("clean up model temporary files", "error", err)
	}
	unmatched, initErr := models.NewUnmatched(cfg.SQLitePath, cfg.ModelsPath, cfg.AdminConfigFile)
	if initErr != nil {
		logger.Warn("unmatched model collection disabled", "error", initErr)
	} else {
		reportStore.OnUnmatched = unmatched.Record
		modelWorkers.Go(func() { unmatched.Run(modelsCtx, modelManager.Registry, logger) })
	}
	modelWorkers.Go(func() { modelManager.Run(modelsCtx) })
	// 后台模型刷新与单飞拉取必须在关闭 reportWriter 之前取消并等待退出。
	defer func() {
		stopModels()
		modelWorkers.Wait()
		modelManager.Close()
	}()
	logger.Info("http listener opened", "address", listener.Addr().String())
	return httpserver.Serve(ctx, listener, router, cfg.ShutdownTimeout)
}

func registerModelsViaWriter(ctx context.Context, dbWriter *sql.DB, reportWriter *reports.Writer, catalog *models.Catalog) (*models.Registry, error) {
	for {
		var reg *models.Registry
		result, err := reportWriter.EnqueueMaintenance(ctx, func(txCtx context.Context) error {
			var regErr error
			reg, regErr = reports.RegisterModels(txCtx, dbWriter, catalog)
			return regErr
		})
		if errors.Is(err, reports.ErrQueueFull) {
			timer := time.NewTimer(10 * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
				continue
			}
		}
		if err != nil {
			return nil, err
		}
		select {
		case err := <-result:
			return reg, err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func watchRegistrationExpiry(ctx context.Context, registrationService *registration.Service, logger *slog.Logger) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := registrationService.PruneExpired(ctx); err != nil && ctx.Err() == nil {
				logger.Error("registration expiry cleanup failed")
			}
		}
	}
}

// Observe midnight even without incoming reports. A one-minute maximum wait
// also notices forward clock corrections; every report independently advances
// and rechecks the durable watermark before it can commit.
func watchReportWindow(ctx context.Context, writer *sql.DB, logger *slog.Logger) {
	for {
		now := time.Now().UTC()
		next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
		delay := next.Sub(now)
		if delay > time.Minute {
			delay = time.Minute
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			if err := reports.AdvanceWindow(ctx, writer, time.Now()); err != nil && ctx.Err() == nil {
				logger.Error("report window checkpoint failed")
			}
		}
	}
}
