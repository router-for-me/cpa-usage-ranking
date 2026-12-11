package test

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"cpa-usage-ranking/internal/models"
)

func TestResolveExactNamesAliasesAndPaths(t *testing.T) {
	db := openModelDB(t, filepath.Join(t.TempDir(), "ranking.db"))
	max := strings.Repeat("x", 128)
	registry := register(t, db,
		item("Model", []string{"model-20261001"}, `{}`),
		item("Model-High", []string{}, `{}`),
		item("é", []string{}, `{}`),
		item(max, []string{}, `{}`),
	)
	id := modelID(t, registry, "Model")
	highID := modelID(t, registry, "Model-High")
	cases := []struct {
		raw, normalized, canonical string
		id                         int64
	}{
		{"model", "model", "Model", id},
		{"\u00a0model  ", "model", "Model", id},
		{"\tmodel\n", "model", "Model", id},
		{"provider/route/model", "model", "Model", id},
		{strings.Repeat("prefix/", 25) + "model", "model", "Model", id},
		{"/provider//MODEL", "MODEL", "Model", id},
		{"vendor/MODEL-20261001", "MODEL-20261001", "Model", id},
		{"Model", "Model", "Model", id},
		{"MoDeL", "MoDeL", "Model", id},
		// 精确命中优先于后缀剥离。
		{"model-high", "model-high", "Model-High", highID},
		{"vendor/model-high[1m]", "model-high[1m]", "Model-High", highID},
		// 不剥离日期后缀、-max、-latest 及非白名单后缀。
		{"vendor/model-20261002", "model-20261002", "", 0},
		{"model-max", "model-max", "", 0},
		{"model-latest", "model-latest", "", 0},
		{"vendor/unknown", "unknown", "", 0},
		{"vendor/ model", " model", "", 0},
		{"e\u0301", "e\u0301", "", 0},
		{`vendor\model`, `vendor\model`, "", 0},
		{max, max, max, modelID(t, registry, max)},
	}
	var before int
	if err := db.Reader.QueryRow("SELECT COUNT(*) FROM models").Scan(&before); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			result, err := registry.Resolve(tc.raw)
			if err != nil || result.NormalizedName != tc.normalized || result.CanonicalName != tc.canonical || result.ID != tc.id || result.Matched != (tc.id != 0) {
				t.Fatalf("Resolve(%q) = %+v, %v", tc.raw, result, err)
			}
		})
	}
	var after int
	if err := db.Reader.QueryRow("SELECT COUNT(*) FROM models").Scan(&after); err != nil || after != before {
		t.Fatalf("lookups changed dictionary: before=%d after=%d err=%v", before, after, err)
	}
}

func TestResolveRejectsMalformedRawNames(t *testing.T) {
	db := openModelDB(t, filepath.Join(t.TempDir(), "ranking.db"))
	registry := register(t, db, item("model", []string{}, `{}`))
	for _, raw := range []string{
		"", "    ", "/", "vendor/", " vendor/  ",
		"mo\ndel", "mod\tel", "vendor/\x00model", "vendor/\u0085model",
		string([]byte{'x', '/', 0xff}), strings.Repeat("a", 129), strings.Repeat("界", 43),
		"x/" + strings.Repeat("a", 129),
	} {
		t.Run(raw, func(t *testing.T) {
			if result, err := registry.Resolve(raw); !errors.Is(err, models.ErrInvalidReportedName) || result.Matched {
				t.Fatalf("Resolve(%q) = %+v, %v; expected format error", raw, result, err)
			}
		})
	}
}

func TestResolveUsesCurrentCatalogNotHistoricalRows(t *testing.T) {
	db := openModelDB(t, filepath.Join(t.TempDir(), "ranking.db"))
	old := item("alpha", []string{"old-alias"}, `{}`)
	beta := item("beta", []string{"beta-alias"}, `{}`)
	first := register(t, db, old, beta)
	alphaID, betaID := modelID(t, first, "alpha"), modelID(t, first, "beta")
	changed := register(t, db, item("alpha", []string{"new-alias"}, `{}`))
	for _, raw := range []string{"old-alias", "beta", "beta-alias"} {
		result, err := changed.Resolve("vendor/" + raw)
		if err != nil || result.Matched || result.ID != 0 {
			t.Fatalf("historical name %q was treated as current: %+v, %v", raw, result, err)
		}
	}
	resolved, err := changed.Resolve("vendor/new-alias")
	if err != nil || !resolved.Matched || resolved.ID != alphaID {
		t.Fatalf("changed alias lost canonical ID: %+v, %v", resolved, err)
	}
	reintroduced := register(t, db, item("alpha", []string{"new-alias"}, `{}`), beta)
	resolved, err = reintroduced.Resolve("x/beta-alias")
	if err != nil || !resolved.Matched || resolved.ID != betaID {
		t.Fatalf("reintroduced alias lost historical canonical ID: %+v, %v", resolved, err)
	}
}

func TestResolveStripsControlledGatewaySuffixes(t *testing.T) {
	db := openModelDB(t, filepath.Join(t.TempDir(), "ranking.db"))
	registry := register(t, db,
		item("model-alpha-4-5", []string{"model-alpha-4-5-20250929"}, `{}`),
		item("model-beta-5", []string{}, `{}`),
	)
	alphaID := modelID(t, registry, "model-alpha-4-5")
	betaID := modelID(t, registry, "model-beta-5")

	matched := []struct {
		raw  string
		want int64
	}{
		// 冒号后缀
		{"model-alpha-4-5:free", alphaID},
		{"model-alpha-4-5:THINKING", alphaID},
		{"model-alpha-4-5:online", alphaID},
		{"model-alpha-4-5:nitro", alphaID},
		{"model-alpha-4-5:floor", alphaID},
		{"model-alpha-4-5:extended", alphaID},
		{"model-alpha-4-5:beta", alphaID},
		{"model-alpha-4-5:exacto", alphaID},
		{"model-alpha-4-5:batch", alphaID},
		// 方括号后缀
		{"model-alpha-4-5[1m]", alphaID},
		{"model-alpha-4-5[2M]", alphaID},
		// 圆括号思考预算后缀
		{"model-beta-5(minimal)", betaID},
		{"model-beta-5(low)", betaID},
		{"model-beta-5(medium)", betaID},
		{"model-beta-5(high)", betaID},
		{"model-beta-5(xhigh)", betaID},
		{"model-beta-5(max)", betaID},
		{"model-beta-5(none)", betaID},
		{"model-beta-5(off)", betaID},
		{"model-beta-5(auto)", betaID},
		{"model-beta-5(0)", betaID},
		{"model-beta-5(16384)", betaID},
		{"model-beta-5(99999999)", betaID},
		// 连字符思考/分层后缀
		{"model-beta-5-minimal", betaID},
		{"model-beta-5-low", betaID},
		{"model-beta-5-medium", betaID},
		{"model-beta-5-high", betaID},
		{"model-beta-5-xhigh", betaID},
		{"model-alpha-4-5-thinking", alphaID},
		{"model-alpha-4-5-nothinking", alphaID},
		{"model-alpha-4-5-non-thinking", alphaID},
		{"model-alpha-4-5-tiered", alphaID},
		// 组合两层后缀及别名回退
		{"gateway/model-alpha-4-5-non-thinking[1m]", alphaID},
		{"model-alpha-4-5-20250929(16384):free", alphaID},
		{"MODEL-BETA-5-HIGH[2m]", betaID},
		{"model-alpha-4-5[1m]:thinking", alphaID},
	}
	for _, tc := range matched {
		res, err := registry.Resolve(tc.raw)
		if err != nil || !res.Matched || res.ID != tc.want {
			t.Fatalf("Resolve(%q) = %+v, %v; want id=%d", tc.raw, res, err, tc.want)
		}
	}

	unmatched := []string{
		// 禁止剥离日期、-max、-latest 及未知后缀
		"model-alpha-4-5-20251001",
		"model-beta-5-max",
		"model-beta-5-latest",
		"model-beta-5:custom",
		"model-beta-5[4m]",
		"model-beta-5()",
		"model-beta-5(123456789)",
		"model-beta-5(-1)",
		"model-beta-5(fast)",
		// 超过两层后缀组合不应继续剥离
		"model-beta-5-high[1m]:free",
		// 仅有后缀本身不能匹配空串
		":free",
		"(high)",
		"-thinking",
	}
	for _, raw := range unmatched {
		res, err := registry.Resolve(raw)
		if err != nil || res.Matched || res.ID != 0 {
			t.Fatalf("Resolve(%q) unexpectedly matched: %+v, %v", raw, res, err)
		}
	}
}
