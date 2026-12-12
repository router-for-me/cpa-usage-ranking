package test

import (
	"os"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/config"
)

func clearEnvironment(t *testing.T) {
	t.Helper()
	for _, key := range []string{"RANKING_HTTP_ADDR", "RANKING_SHUTDOWN_TIMEOUT", "RANKING_WEB_DIR", "RANKING_SQLITE_PATH", "RANKING_MODELS_PATH", "RANKING_MODELS_URL", "RANKING_MODELS_REFRESH_INTERVAL", "RANKING_TRUSTED_PROXIES", "RANKING_REGISTRATION_IPV6_64", "RANKING_REGISTRATION_SOURCE_REQUESTS", "RANKING_REGISTRATION_GLOBAL_REQUESTS", "RANKING_REGISTRATION_REQUEST_MAX_SOURCES", "RANKING_REGISTRATION_REQUEST_WINDOW", "RANKING_PUBLIC_ORIGIN", "RANKING_GITHUB_CLIENT_ID", "RANKING_GITHUB_CLIENT_SECRET", "RANKING_REGISTRATION_ENABLED", "RANKING_REGISTRATION_MAX_BODY_BYTES", "RANKING_ADMIN_CONFIG_FILE", "RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	for _, key := range []string{"RANKING_STATISTICS_MAX_CANDIDATES", "RANKING_STATISTICS_READ_TIMEOUT", "RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND", "RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE", "RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT", "RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS", "RANKING_REPORT_MAX_BODY_BYTES", "RANKING_REPORT_MAX_ITEMS", "RANKING_REPORT_DECODE_CONCURRENCY", "RANKING_REPORT_CLIENT_BURST", "RANKING_REPORT_GLOBAL_BURST", "RANKING_REPORT_MAX_CLIENTS", "RANKING_REPORT_QUEUE_CAPACITY", "RANKING_REPORT_CLIENT_INTERVAL", "RANKING_REPORT_GLOBAL_INTERVAL", "RANKING_REPORT_STATE_TTL", "RANKING_REPORT_TRANSACTION_TIMEOUT", "RANKING_SETTLED_DAY_RETENTION_DAYS", "RANKING_CACHE_REFRESH_INTERVAL"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDefaults(t *testing.T) {
	clearEnvironment(t)
	cfg, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HTTPAddr != "127.0.0.1:8080" || cfg.ShutdownTimeout != 10*time.Second || cfg.WebDir != "" || cfg.SQLitePath != "data/ranking.db" || cfg.ModelsPath != "config/models.json" || cfg.ModelsURL != "" || cfg.ModelsRefreshInterval != 30*time.Minute || len(cfg.TrustedProxies) != 0 || !cfg.RegistrationIPv6By64 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	if cfg.ReportIngestion.MaxBodyBytes != 512<<10 || cfg.ReportIngestion.MaxItems != 1024 || cfg.ReportIngestion.ConcurrentDecodes != 16 || cfg.ReportIngestion.ClientInterval != 10*time.Second || cfg.ReportIngestion.ClientBurst != 10 || cfg.ReportWriter.QueueCapacity != 128 || cfg.DailyRetentionDays != 31 || cfg.PublicReadRequestsPerMinute != 1200 {
		t.Fatalf("unexpected report/limit defaults: %+v %+v %d", cfg.ReportIngestion, cfg.ReportWriter, cfg.PublicReadRequestsPerMinute)
	}
}

func TestOverrides(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:0", ":8080", "[::1]:65535", "localhost:9090"} {
		t.Run(addr, func(t *testing.T) {
			clearEnvironment(t)
			t.Setenv("RANKING_HTTP_ADDR", " "+addr+" ")
			t.Setenv("RANKING_SHUTDOWN_TIMEOUT", " 250ms ")
			t.Setenv("RANKING_WEB_DIR", " web/dist ")
			t.Setenv("RANKING_SQLITE_PATH", " custom/ranking.db ")
			t.Setenv("RANKING_MODELS_PATH", " custom/models.json ")
			t.Setenv("RANKING_TRUSTED_PROXIES", " 127.0.0.1, , 10.0.0.0/8,::1, ")
			t.Setenv("RANKING_REGISTRATION_IPV6_64", "false")
			cfg, err := config.Load()
			if err != nil || cfg.HTTPAddr != addr || cfg.ShutdownTimeout != 250*time.Millisecond || cfg.WebDir != "web/dist" || cfg.SQLitePath != "custom/ranking.db" || cfg.ModelsPath != "custom/models.json" || strings.Join(cfg.TrustedProxies, ",") != "127.0.0.1,10.0.0.0/8,::1" || cfg.RegistrationIPv6By64 {
				t.Fatalf("configuration = %+v, error = %v", cfg, err)
			}
		})
	}
}

func TestBlankValuesFallBackToDefaults(t *testing.T) {
	allKeys := []string{
		"RANKING_HTTP_ADDR", "RANKING_SHUTDOWN_TIMEOUT", "RANKING_WEB_DIR", "RANKING_SQLITE_PATH",
		"RANKING_MODELS_PATH", "RANKING_MODELS_URL", "RANKING_MODELS_REFRESH_INTERVAL",
		"RANKING_TRUSTED_PROXIES", "RANKING_REGISTRATION_IPV6_64",
		"RANKING_REGISTRATION_SOURCE_REQUESTS", "RANKING_REGISTRATION_GLOBAL_REQUESTS",
		"RANKING_REGISTRATION_REQUEST_MAX_SOURCES", "RANKING_REGISTRATION_REQUEST_WINDOW",
		"RANKING_PUBLIC_ORIGIN", "RANKING_GITHUB_CLIENT_ID", "RANKING_GITHUB_CLIENT_SECRET",
		"RANKING_REGISTRATION_ENABLED", "RANKING_REGISTRATION_MAX_BODY_BYTES",
		"RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT", "RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS",
		"RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND", "RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE", "RANKING_STATISTICS_MAX_CANDIDATES", "RANKING_STATISTICS_READ_TIMEOUT",
		"RANKING_REPORT_MAX_BODY_BYTES", "RANKING_REPORT_MAX_ITEMS", "RANKING_REPORT_DECODE_CONCURRENCY",
		"RANKING_REPORT_CLIENT_BURST", "RANKING_REPORT_GLOBAL_BURST", "RANKING_REPORT_MAX_CLIENTS",
		"RANKING_REPORT_QUEUE_CAPACITY", "RANKING_REPORT_CLIENT_INTERVAL", "RANKING_REPORT_GLOBAL_INTERVAL",
		"RANKING_REPORT_STATE_TTL", "RANKING_REPORT_TRANSACTION_TIMEOUT",
		"RANKING_SETTLED_DAY_RETENTION_DAYS", "RANKING_CACHE_REFRESH_INTERVAL",
		"RANKING_ADMIN_CONFIG_FILE", "RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP",
	}
	for _, blank := range []string{"", "   \t "} {
		clearEnvironment(t)
		for _, key := range allKeys {
			t.Setenv(key, blank)
		}
		cfg, err := config.Load()
		if err != nil {
			t.Fatalf("blank value %q failed: %v", blank, err)
		}
		if cfg.HTTPAddr != "127.0.0.1:8080" || cfg.SQLitePath != "data/ranking.db" || cfg.ModelsPath != "config/models.json" || cfg.ModelsURL != "" || cfg.ModelsRefreshInterval != 30*time.Minute || cfg.WebDir != "" || len(cfg.TrustedProxies) != 0 || cfg.GitHub != nil || cfg.AdminOwner != nil || cfg.AdminAllowLocalHTTP || cfg.PublicReadRequestsPerMinute != 1200 {
			t.Fatalf("unexpected config for blank value %q: %+v", blank, cfg)
		}
	}
}

func TestInvalidValues(t *testing.T) {
	for key, values := range map[string][]string{
		"RANKING_HTTP_ADDR":                        {"localhost", "http://localhost:8080", "a/b:8080", "a b:8080", "::1:8080", ":", ":http", ":-1", ":+80", ":65536"},
		"RANKING_SHUTDOWN_TIMEOUT":                 {"0s", "-1s", "10", "forever", "999999999999999999999h"},
		"RANKING_TRUSTED_PROXIES":                  {"localhost", "10.0.0.0/33", "https://proxy"},
		"RANKING_REGISTRATION_IPV6_64":             {"yes", "2"},
		"RANKING_REGISTRATION_SOURCE_REQUESTS":     {"0", "-1", "1.5", "999999999999999999999"},
		"RANKING_REGISTRATION_GLOBAL_REQUESTS":     {"0", "invalid"},
		"RANKING_REGISTRATION_REQUEST_MAX_SOURCES": {"0", "-1"},
		"RANKING_REGISTRATION_REQUEST_WINDOW":      {"0s", "-1s", "forever"},
		"RANKING_REGISTRATION_ENABLED":             {"yes", "2"},
		"RANKING_REGISTRATION_MAX_BODY_BYTES":      {"0", "-1", "4096.5"},
		"RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE":  {"0", "-1", "1.5", "999999999999999999999"},
		"RANKING_REPORT_MAX_BODY_BYTES":            {"0", "-1"},
		"RANKING_REPORT_MAX_ITEMS":                 {"0", "-1"},
		"RANKING_REPORT_DECODE_CONCURRENCY":        {"0", "-1"},
		"RANKING_REPORT_CLIENT_BURST":              {"0", "-1"},
		"RANKING_REPORT_GLOBAL_BURST":              {"0", "-1"},
		"RANKING_REPORT_MAX_CLIENTS":               {"0", "-1"},
		"RANKING_REPORT_QUEUE_CAPACITY":            {"0", "-1"},
		"RANKING_REPORT_CLIENT_INTERVAL":           {"0s", "-1s"},
		"RANKING_REPORT_GLOBAL_INTERVAL":           {"0s", "-1s"},
		"RANKING_REPORT_STATE_TTL":                 {"0s", "-1s"},
		"RANKING_REPORT_TRANSACTION_TIMEOUT":       {"0s", "-1s"},
		"RANKING_SETTLED_DAY_RETENTION_DAYS":       {"0", "-1", "36501", "1.5"},
		"RANKING_SQLITE_PATH":                      {"models.json", "./models.json", "data/models.json", "/data/models.json"},
		"RANKING_MODELS_URL":                       {"http://example.com/models.json", "ftp://example.com/models.json", "https://user:pass@example.com/models.json", "https://example.com/models.json#frag", "https://example.com/models.json#", "http://127.0.0.2/models.json", "not-a-url"},
		"RANKING_MODELS_REFRESH_INTERVAL":          {"-1s", "-0s", "10", "forever"},
	} {
		for _, value := range values {
			t.Run(key+"/"+value, func(t *testing.T) {
				clearEnvironment(t)
				t.Setenv(key, value)
				_, err := config.Load()
				if err == nil || !strings.Contains(err.Error(), key) {
					t.Fatalf("expected an error naming %s, got %v", key, err)
				}
			})
		}
	}
}

func TestModelsRefreshConfig(t *testing.T) {
	for _, tc := range []struct {
		url      string
		interval string
		wantDur  time.Duration
	}{
		{"https://raw.githubusercontent.com/router-for-me/cpa-usage-ranking/main/config/models.json", "0", 0},
		{"http://127.0.0.1:8080/models.json", "0s", 0},
		{"http://localhost:8080/models.json", "15m", 15 * time.Minute},
		{"http://[::1]:8080/models.json", "1h", time.Hour},
	} {
		t.Run(tc.url+"/"+tc.interval, func(t *testing.T) {
			clearEnvironment(t)
			t.Setenv("RANKING_MODELS_URL", " "+tc.url+" ")
			t.Setenv("RANKING_MODELS_REFRESH_INTERVAL", " "+tc.interval+" ")
			cfg, err := config.Load()
			if err != nil || cfg.ModelsURL != tc.url || cfg.ModelsRefreshInterval != tc.wantDur {
				t.Fatalf("got url=%q dur=%v err=%v", cfg.ModelsURL, cfg.ModelsRefreshInterval, err)
			}
		})
	}
}

func TestRegistrationAccountSecurityOptions(t *testing.T) {
	clearEnvironment(t)
	t.Setenv("RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT", "2")
	t.Setenv("RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS", "https://app.example, http://internal.test:8000")
	cfg, err := config.Load()
	if err != nil || cfg.MaxSeatsPerGitHubAccount != 2 || len(cfg.RegistrationAllowedReturnOrigins) != 2 {
		t.Fatalf("account options: %+v %v", cfg, err)
	}
	for _, invalid := range []string{"https://app.example/return", "https://app.example?", "https://login@app.example"} {
		t.Setenv("RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS", invalid)
		if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "RANKING_REGISTRATION_ALLOWED_RETURN_ORIGINS") {
			t.Fatalf("invalid origin accepted: %v", err)
		}
	}
}

func TestStatisticsAndClientAuthLimits(t *testing.T) {
	clearEnvironment(t)
	t.Setenv("RANKING_STATISTICS_MAX_CANDIDATES", "150000")
	t.Setenv("RANKING_STATISTICS_READ_TIMEOUT", "21s")
	t.Setenv("RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND", "600")
	t.Setenv("RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE", "2400")
	cfg, err := config.Load()
	if err != nil || cfg.StatisticsMaxCandidates != 150000 || cfg.StatisticsReadTimeout != 21*time.Second || cfg.ClientAuthRequestsPerSecond != 600 || cfg.PublicReadRequestsPerMinute != 2400 {
		t.Fatalf("limit configuration: %+v %v", cfg, err)
	}
	for _, name := range []string{"RANKING_STATISTICS_MAX_CANDIDATES", "RANKING_STATISTICS_READ_TIMEOUT", "RANKING_CLIENT_AUTH_REQUESTS_PER_SECOND", "RANKING_PUBLIC_READ_REQUESTS_PER_MINUTE", "RANKING_MAX_SEATS_PER_GITHUB_ACCOUNT"} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, "0")
			if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("accepted nonpositive value for %s: %v", name, err)
			}
		})
	}
}
