package buildinfo

import (
	"runtime"
	"runtime/debug"
	"testing"
)

func TestResolvePrefersInjectedValues(t *testing.T) {
	bi := &debug.BuildInfo{Main: debug.Module{Version: "v0.0.1"}, Settings: []debug.BuildSetting{
		{Key: "vcs.revision", Value: "vcs-sha"}, {Key: "vcs.time", Value: "2000-01-01T00:00:00Z"},
		{Key: "vcs.modified", Value: "true"},
	}}
	got := resolve(Info{Version: "v1.2.3", Commit: "abc", CommitTime: "2026-11-30T00:00:00Z"}, bi)
	want := Info{Version: "v1.2.3", Commit: "abc", CommitTime: "2026-11-30T00:00:00Z",
		GoVersion: runtime.Version(), Platform: runtime.GOOS + "/" + runtime.GOARCH}
	if got != want {
		t.Fatalf("resolve = %+v, want %+v", got, want)
	}
}

func TestResolveFallsBackToVCS(t *testing.T) {
	bi := &debug.BuildInfo{Main: debug.Module{Version: "(devel)"}, Settings: []debug.BuildSetting{
		{Key: "vcs.revision", Value: "0123abcd"}, {Key: "vcs.time", Value: "2026-11-29T12:00:00Z"},
		{Key: "vcs.modified", Value: "true"},
	}}
	got := resolve(Info{}, bi)
	if got.Version != DefaultVersion || got.Commit != "0123abcd-dirty" || got.CommitTime != "2026-11-29T12:00:00Z" {
		t.Fatalf("resolve = %+v", got)
	}
	bi.Settings[2].Value = "false"
	if got := resolve(Info{}, bi); got.Commit != "0123abcd" {
		t.Fatalf("clean commit = %q", got.Commit)
	}
	bi.Main.Version = "v1.0.1"
	if got := resolve(Info{}, bi); got.Version != "v1.0.1" {
		t.Fatalf("module version = %q", got.Version)
	}
}

func TestResolveDefaultsWithoutMetadata(t *testing.T) {
	for _, bi := range []*debug.BuildInfo{nil, {}} {
		got := resolve(Info{}, bi)
		if got.Version != DefaultVersion || got.Commit != Unknown || got.CommitTime != Unknown ||
			got.GoVersion == "" || got.Platform == "" {
			t.Fatalf("resolve = %+v", got)
		}
	}
}

func TestGetIsStableAndLogAttrsArePaired(t *testing.T) {
	if Get() != Get() {
		t.Fatal("Get must be stable")
	}
	attrs := Get().LogAttrs()
	if len(attrs) != 10 || attrs[0] != "version" || attrs[2] != "commit" {
		t.Fatalf("attrs = %v", attrs)
	}
}
