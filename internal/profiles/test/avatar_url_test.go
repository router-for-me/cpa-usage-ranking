package test

import (
	"strings"
	"testing"

	"cpa-usage-ranking/internal/profiles"
)

func TestNormalizeGitHubAvatarURL(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"https://avatars.githubusercontent.com/u/583231?v=4", "https://avatars.githubusercontent.com/u/583231?v=4"},
		{"  HTTPS://Avatars.GitHubUserContent.com/u/42?s=128&v=4  ", "https://avatars.githubusercontent.com/u/42?s=128&v=4"},
		{"https://avatars.githubusercontent.com/in/15368?v=4", "https://avatars.githubusercontent.com/in/15368?v=4"},
		{"https://avatars.githubusercontent.com/u/1?", "https://avatars.githubusercontent.com/u/1"},
	}
	for _, tc := range valid {
		got := profiles.NormalizeGitHubAvatarURL(tc.in)
		if got != tc.want {
			t.Fatalf("NormalizeGitHubAvatarURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
		ptr := profiles.OptionalGitHubAvatarURL(tc.in)
		if ptr == nil || *ptr != tc.want {
			t.Fatalf("OptionalGitHubAvatarURL(%q) = %v, want %q", tc.in, ptr, tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"http://avatars.githubusercontent.com/u/1?v=4",
		"https://avatars.githubusercontent.com:443/u/1?v=4",
		"https://avatars.githubusercontent.com.evil.example/u/1?v=4",
		"https://github.com/octocat.png",
		"https://user:pass@avatars.githubusercontent.com/u/1?v=4",
		"https://avatars.githubusercontent.com/",
		"https://avatars.githubusercontent.com",
		"https://avatars.githubusercontent.com/u//1",
		"https://avatars.githubusercontent.com/u/../1",
		"https://avatars.githubusercontent.com/u/%2e%2e/1",
		"https://avatars.githubusercontent.com/u/1#fragment",
		"https://avatars.githubusercontent.com/u/1#",
		"https://avatars.githubusercontent.com/u/1\\evil",
		"https://avatars.githubusercontent.com/u/1?v=4\n",
		"https://avatars.githubusercontent.com/u/1\n?v=4",
		"https://avatars.githubusercontent.com/u/1?x=<script>",
		"https://avatars.githubusercontent.com/u/1?x=\"quote\"",
		"https://avatars.githubusercontent.com/u/1 " + "extra",
		"javascript:alert(1)",
		"data:image/png;base64,AAAA",
		"https://avatars.githubusercontent.com/u/" + strings.Repeat("1", profiles.MaxGitHubAvatarURLBytes),
		"https://avatars.githubusercontent.com/u/\xff",
	}
	for _, raw := range invalid {
		if got := profiles.NormalizeGitHubAvatarURL(raw); got != "" {
			t.Fatalf("NormalizeGitHubAvatarURL(%q) = %q, want empty", raw, got)
		}
		if ptr := profiles.OptionalGitHubAvatarURL(raw); ptr != nil {
			t.Fatalf("OptionalGitHubAvatarURL(%q) = %q, want nil", raw, *ptr)
		}
	}
}
