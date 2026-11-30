// Package buildinfo 暴露进程的构建元数据（版本、提交、提交时间与运行时）。
//
// 发布构建通过链接器注入：
//
//	go build -ldflags "-X cpa-usage-ranking/internal/buildinfo.version=v1.2.3 \
//	  -X cpa-usage-ranking/internal/buildinfo.commit=<sha> \
//	  -X cpa-usage-ranking/internal/buildinfo.commitTime=<RFC3339>"
//
// 未注入的字段回退到 Go 工具链嵌入的 VCS 信息（源码目录内直接 go build 时可用），
// 仍无法确定时分别为 "dev" 与 "unknown"。
package buildinfo

import (
	"runtime"
	"runtime/debug"
	"sync"
)

// 由 -ldflags -X 覆盖；保持为未初始化的字符串变量以便链接器写入。
var (
	version    string
	commit     string
	commitTime string
)

const (
	// DefaultVersion 表示未注入版本的本地/开发构建。
	DefaultVersion = "dev"
	// Unknown 表示无法确定的提交或提交时间。
	Unknown = "unknown"
)

// Info 是对外公开的构建元数据，字段名即 JSON 与日志键名。
type Info struct {
	Version    string `json:"version"`
	Commit     string `json:"commit"`
	CommitTime string `json:"commit_time"`
	GoVersion  string `json:"go_version"`
	Platform   string `json:"platform"`
}

var current = sync.OnceValue(func() Info {
	bi, _ := debug.ReadBuildInfo()
	return resolve(Info{Version: version, Commit: commit, CommitTime: commitTime}, bi)
})

// Get 返回当前进程的构建元数据；结果在首次调用后缓存。
func Get() Info { return current() }

// LogAttrs 以 slog 键值对形式返回构建元数据，便于启动日志输出。
func (i Info) LogAttrs() []any {
	return []any{
		"version", i.Version, "commit", i.Commit, "commit_time", i.CommitTime,
		"go_version", i.GoVersion, "platform", i.Platform,
	}
}

func resolve(injected Info, bi *debug.BuildInfo) Info {
	info := Info{
		Version:    injected.Version,
		Commit:     injected.Commit,
		CommitTime: injected.CommitTime,
		GoVersion:  runtime.Version(),
		Platform:   runtime.GOOS + "/" + runtime.GOARCH,
	}
	if bi != nil {
		if info.Version == "" && bi.Main.Version != "" && bi.Main.Version != "(devel)" {
			info.Version = bi.Main.Version
		}
		var vcsCommit, vcsTime string
		modified := false
		for _, s := range bi.Settings {
			switch s.Key {
			case "vcs.revision":
				vcsCommit = s.Value
			case "vcs.time":
				vcsTime = s.Value
			case "vcs.modified":
				modified = s.Value == "true"
			}
		}
		if info.Commit == "" && vcsCommit != "" {
			info.Commit = vcsCommit
			if modified {
				info.Commit += "-dirty"
			}
		}
		if info.CommitTime == "" {
			info.CommitTime = vcsTime
		}
	}
	if info.Version == "" {
		info.Version = DefaultVersion
	}
	if info.Commit == "" {
		info.Commit = Unknown
	}
	if info.CommitTime == "" {
		info.CommitTime = Unknown
	}
	return info
}
