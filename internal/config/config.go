// Package config loads the service's startup configuration.
package config

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"cpa-usage-ranking/internal/admin"
	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/network"
	"cpa-usage-ranking/internal/registration"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

// Config contains only settings used by the current service.
type Config struct {
	HTTPAddr                         string
	ShutdownTimeout                  time.Duration
	WebDir                           string
	SQLitePath                       string
	ModelsPath                       string
	ModelsURL                        string
	ModelsRefreshInterval            time.Duration
	TrustedProxies                   []string
	RegistrationIPv6By64             bool
	RegistrationRequests             registration.RequestLimits
	MaxSeatsPerGitHubAccount         int
	RegistrationAllowedReturnOrigins []string
	GitHub                           *registration.GitHubOptions
	RegistrationEnabled              bool
	RegistrationMaxBodyBytes         int
	ClientAuthRequestsPerSecond      int
	PublicReadRequestsPerMinute      int
	ReportIngestion                  reports.IngestionLimits
	ReportWriter                     reports.WriterOptions
	StatisticsMaxCandidates          int
	StatisticsReadTimeout            time.Duration
	DailyRetentionDays               int
	CacheRefreshInterval             time.Duration
	AdminOwner                       *admin.Owner
	AdminConfigFile                  string
	AdminConfigInsecurePerm          bool
	AdminAllowLocalHTTP              bool
}

// Load reads environment variables. Unset or whitespace-only values keep defaults.
func Load() (Config, error) {
	cfg := Config{
		HTTPAddr: "127.0.0.1:8080", ShutdownTimeout: 10 * time.Second, SQLitePath: "data/ranking.db", ModelsPath: "config/models.json",
		ModelsRefreshInterval: models.DefaultRefreshInterval,
		RegistrationIPv6By64:  true, RegistrationEnabled: true, RegistrationMaxBodyBytes: 4096,
		RegistrationRequests:        registration.DefaultRequestLimits(),
		ClientAuthRequestsPerSecond: network.DefaultClientAuthRequestsPerSecond,
		PublicReadRequestsPerMinute: network.DefaultPublicReadRequestsPerMinute,
		MaxSeatsPerGitHubAccount:    registration.DefaultMaxSeatsPerGitHubAccount,
		ReportIngestion:             reports.DefaultIngestionLimits(), ReportWriter: reports.DefaultWriterOptions(),
		DailyRetentionDays:      reports.DefaultMaintenanceOptions().DailyRetentionDays,
		CacheRefreshInterval:    cache.DefaultRefreshInterval,
		StatisticsMaxCandidates: statistics.DefaultMaxCandidates,
		StatisticsReadTimeout:   statistics.DefaultReadTimeout,
	}
	if value, ok := lookupTrimmed("RANKING_HTTP_ADDR"); ok {
		cfg.HTTPAddr = value
	}
	host, port, err := net.SplitHostPort(cfg.HTTPAddr)
	if err != nil || strings.ContainsAny(host, "/\\ \t\r\n") || port == "" {
		return Config{}, fmt.Errorf("RANKING_HTTP_ADDR must be a host:numeric-port address")
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return Config{}, fmt.Errorf("RANKING_HTTP_ADDR port must be between 0 and 65535")
	}
	if value, ok := lookupTrimmed("RANKING_SHUTDOWN_TIMEOUT"); ok {
		duration, err := time.ParseDuration(value)
		if err != nil || duration <= 0 {
			return Config{}, fmt.Errorf("RANKING_SHUTDOWN_TIMEOUT must be a positive duration")
		}
		cfg.ShutdownTimeout = duration
	}
	if value, ok := lookupTrimmed("RANKING_WEB_DIR"); ok {
		cfg.WebDir = value
	}
	if value, ok := lookupTrimmed("RANKING_SQLITE_PATH"); ok {
		cfg.SQLitePath = value
	}
	if models.ConflictsWithPersistPath(cfg.SQLitePath) {
		return Config{}, fmt.Errorf("RANKING_SQLITE_PATH must not conflict with persisted model catalog path %q", models.PersistPath(cfg.SQLitePath))
	}
	if value, ok := lookupTrimmed("RANKING_MODELS_PATH"); ok {
		cfg.ModelsPath = value
	}
	if value, ok := lookupTrimmed("RANKING_MODELS_URL"); ok {
		if err := models.ValidateRemoteURL(value); err != nil {
			return Config{}, fmt.Errorf("RANKING_MODELS_URL %w", err)
		}
		cfg.ModelsURL = value
	}
	if value, ok := lookupTrimmed("RANKING_MODELS_REFRESH_INTERVAL"); ok {
		parsed, err := time.ParseDuration(value)
		if err != nil || parsed < 0 || strings.HasPrefix(value, "-") {
			return Config{}, fmt.Errorf("RANKING_MODELS_REFRESH_INTERVAL must be a non-negative duration")
		}
		cfg.ModelsRefreshInterval = parsed
	}
	if value, ok := lookupTrimmed("RANKING_TRUSTED_PROXIES"); ok {
		for _, entry := range strings.Split(value, ",") {
			entry = strings.TrimSpace(entry)
			if entry == "" {
				continue
			}
			if net.ParseIP(entry) == nil {
				if _, _, err := net.ParseCIDR(entry); err != nil {
					return Config{}, fmt.Errorf("RANKING_TRUSTED_PROXIES must contain comma-separated IP addresses or CIDRs")
				}
			}
			cfg.TrustedProxies = append(cfg.TrustedProxies, entry)
		}
	}
	if value, ok := lookupTrimmed("RANKING_REGISTRATION_IPV6_64"); ok {
		parsed, err := strconv.ParseBool(value)
		if err != nil {
			return Config{}, fmt.Errorf("RANKING_REGISTRATION_IPV6_64 must be a boolean")
		}
		cfg.RegistrationIPv6By64 = parsed
	}
	if value, ok := lookupTrimmed("RANKING_REGISTRATION_ENABLED"); ok {
		parsed, err := strconv.ParseBool(value)
		if err != nil {
			return Config{}, fmt.Errorf("RANKING_REGISTRATION_ENABLED must be a boolean")
		}
		cfg.RegistrationEnabled = parsed
	}
	for _, setting := range []struct {
		key    string
		target *int
	}{
		{"RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT", &cfg.MaxSeatsPerGitHubAccount},
		{"RANKING_REGISTRATION_SOURCE_REQUESTS", &cfg.RegistrationRequests.SourceRequests},
		{"RANKING_REGISTRATION_GLOBAL_REQUESTS", &cfg.RegistrationRequests.GlobalRequests},
		{"RANKING_REGISTRATION_REQUEST_MAX_SOURCES", &cfg.RegistrationRequests.MaxSources},
		{"RANKING_REGISTRATION_MAX_BODY_BYTES", &cfg.RegistrationMaxBodyBytes},
		{"RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND", &cfg.ClientAuthRequestsPerSecond},
		{"RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE", &cfg.PublicReadRequestsPerMinute},
		{"RANKING_REPORT_MAX_BODY_BYTES", &cfg.ReportIngestion.MaxBodyBytes},
		{"RANKING_REPORT_MAX_ITEMS", &cfg.ReportIngestion.MaxItems},
		{"RANKING_REPORT_DECODE_CONCURRENCY", &cfg.ReportIngestion.ConcurrentDecodes},
		{"RANKING_REPORT_CLIENT_BURST", &cfg.ReportIngestion.ClientBurst},
		{"RANKING_REPORT_GLOBAL_BURST", &cfg.ReportIngestion.GlobalBurst},
		{"RANKING_REPORT_MAX_CLIENTS", &cfg.ReportIngestion.MaxClients},
		{"RANKING_REPORT_QUEUE_CAPACITY", &cfg.ReportWriter.QueueCapacity},
		{"RANKING_STATISTICS_MAX_CANDIDATES", &cfg.StatisticsMaxCandidates},
		{"RANKING_SETTLED_DAY_RETENTION_DAYS", &cfg.DailyRetentionDays},
	} {
		if err := positiveInt(setting.key, setting.target); err != nil {
			return Config{}, err
		}
	}
	for _, setting := range []struct {
		key    string
		target *time.Duration
	}{
		{"RANKING_REGISTRATION_REQUEST_WINDOW", &cfg.RegistrationRequests.Window},
		{"RANKING_REPORT_CLIENT_INTERVAL", &cfg.ReportIngestion.ClientInterval},
		{"RANKING_REPORT_GLOBAL_INTERVAL", &cfg.ReportIngestion.GlobalInterval},
		{"RANKING_REPORT_STATE_TTL", &cfg.ReportIngestion.StateTTL},
		{"RANKING_REPORT_TRANSACTION_TIMEOUT", &cfg.ReportWriter.TransactionTimeout},
		{"RANKING_STATISTICS_READ_TIMEOUT", &cfg.StatisticsReadTimeout},
		{"RANKING_CACHE_REFRESH_INTERVAL", &cfg.CacheRefreshInterval},
	} {
		if err := positiveDuration(setting.key, setting.target); err != nil {
			return Config{}, err
		}
	}
	if cfg.DailyRetentionDays > reports.MaxDailyRetentionDays {
		return Config{}, fmt.Errorf("RANKING_SETTLED_DAY_RETENTION_DAYS must not exceed %d", reports.MaxDailyRetentionDays)
	}
	if err := cfg.ReportIngestion.Validate(); err != nil {
		return Config{}, fmt.Errorf("invalid report limits: %w", err)
	}
	if value, ok := lookupTrimmed("RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS"); ok {
		for _, entry := range strings.Split(value, ",") {
			cfg.RegistrationAllowedReturnOrigins = append(cfg.RegistrationAllowedReturnOrigins, strings.TrimSpace(entry))
		}
		if err := registration.ValidateReturnOrigins(cfg.RegistrationAllowedReturnOrigins); err != nil {
			return Config{}, fmt.Errorf("RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS: %w", err)
		}
	}
	if err := loadGitHub(&cfg); err != nil {
		return Config{}, err
	}
	if err := loadAdmin(&cfg); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func lookupTrimmed(key string) (string, bool) {
	value, ok := os.LookupEnv(key)
	if !ok {
		return "", false
	}
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

func loadGitHub(cfg *Config) error {
	origin, hasOrigin := lookupTrimmed("RANKING_PUBLIC_ORIGIN")
	id, hasID := lookupTrimmed("RANKING_GITHUB_CLIENT_ID")
	secret, hasSecret := lookupTrimmed("RANKING_GITHUB_CLIENT_SECRET")
	if !hasOrigin && !hasID && !hasSecret {
		return nil
	}
	options := registration.GitHubOptions{PublicOrigin: origin, ClientID: id, ClientSecret: secret}
	if err := options.Validate(); err != nil {
		return err
	}
	cfg.GitHub = &options
	return nil
}

func positiveInt(key string, target *int) error {
	if value, ok := lookupTrimmed(key); ok {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed <= 0 {
			return fmt.Errorf("%s must be a positive integer", key)
		}
		*target = parsed
	}
	return nil
}

func positiveDuration(key string, target *time.Duration) error {
	if value, ok := lookupTrimmed(key); ok {
		parsed, err := time.ParseDuration(value)
		if err != nil || parsed <= 0 {
			return fmt.Errorf("%s must be a positive duration", key)
		}
		*target = parsed
	}
	return nil
}
