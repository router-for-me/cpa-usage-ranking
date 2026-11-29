package profiles

import (
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	MaxGitHubAvatarURLBytes = 512
	githubAvatarHost        = "avatars.githubusercontent.com"
)

// NormalizeGitHubAvatarURL 校验并归一化 GitHub 头像 URL。
// 仅允许 https://avatars.githubusercontent.com/<path>[?<query>]，
// 拒绝非 HTTPS、其他主机、显式端口、用户信息、片段、路径遍历及控制/歧义字符。
// 空值或无效地址一律返回空字符串，供调用方平滑回退到内置头像库。
func NormalizeGitHubAvatarURL(raw string) string {
	if !utf8.ValidString(raw) || strings.IndexFunc(raw, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0 {
		return ""
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > MaxGitHubAvatarURLBytes {
		return ""
	}
	if strings.ContainsAny(trimmed, " \\#") {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	if !strings.EqualFold(u.Scheme, "https") || u.User != nil || u.Opaque != "" || u.Fragment != "" {
		return ""
	}
	if !strings.EqualFold(u.Host, githubAvatarHost) {
		return ""
	}
	rawPath := u.EscapedPath()
	if !strings.HasPrefix(rawPath, "/") || len(rawPath) <= 1 || rawPath != u.Path {
		return ""
	}
	for _, seg := range strings.Split(u.Path[1:], "/") {
		if seg == "" || seg == "." || seg == ".." {
			return ""
		}
		for i := 0; i < len(seg); i++ {
			c := seg[i]
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-') {
				return ""
			}
		}
	}
	for i := 0; i < len(u.RawQuery); i++ {
		c := u.RawQuery[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '-' || c == '~' || c == '=' || c == '&' || c == '%' || c == '+') {
			return ""
		}
	}
	normalized := &url.URL{
		Scheme:   "https",
		Host:     githubAvatarHost,
		Path:     u.Path,
		RawQuery: u.RawQuery,
	}
	out := normalized.String()
	if len(out) > MaxGitHubAvatarURLBytes {
		return ""
	}
	return out
}

// OptionalGitHubAvatarURL 返回归一化后的可选指针，空值返回 nil 以便 JSON 输出 null。
func OptionalGitHubAvatarURL(raw string) *string {
	normalized := NormalizeGitHubAvatarURL(raw)
	if normalized == "" {
		return nil
	}
	return &normalized
}
