package test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestAdminUserListHTTP(t *testing.T) {
	router, service, db := adminDatabaseRouter(t)
	if _, err := db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,avatar_url,disabled,withdrawn,created_at_ms) VALUES(1,1001,'550e8400-e29b-41d4-a716-446655440000','no reports',1,'https://avatars.githubusercontent.com/u/1001?v=4',0,1,123),(9007199254740993,9007199254740993,'550e8400-e29b-41d4-a716-446655440001','literal %_ <img>',1,'',1,0,456)`); err != nil {
		t.Fatal(err)
	}
	ownerCookie, owner := adminLoginCookie(t, service, "owner", "isolated-test-password")
	if _, err := service.CreateAccount(context.Background(), owner.Identity, "staff", "ordinary-test-password"); err != nil {
		t.Fatal(err)
	}
	staffCookie, _ := adminLoginCookie(t, service, "staff", "ordinary-test-password")
	for _, cookie := range []string{ownerCookie, staffCookie} {
		response := adminCall(router, "GET", "/v1/admin/users?limit=1", "", cookie, "", "", true)
		if response.Code != 200 {
			t.Fatal(response.Code, response.Body.String())
		}
		var page struct {
			Users []struct {
				ID        string  `json:"id"`
				GitHubID  string  `json:"github_id"`
				ServerID  string  `json:"server_id"`
				AvatarID  string  `json:"avatar_id"`
				AvatarURL *string `json:"avatar_url"`
				Disabled  bool    `json:"disabled"`
				Withdrawn bool    `json:"withdrawn"`
			}
			Next string `json:"next_cursor"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Users) != 1 || page.Users[0].ID != "1" || page.Users[0].GitHubID != "1001" || page.Users[0].ServerID != "550e8400-e29b-41d4-a716-446655440000" || page.Users[0].AvatarID != "1" || page.Users[0].AvatarURL == nil || *page.Users[0].AvatarURL != "https://avatars.githubusercontent.com/u/1001?v=4" || !page.Users[0].Withdrawn || page.Next != "1" {
			t.Fatalf("bad first page: %+v", page)
		}
		next := adminCall(router, "GET", "/v1/admin/users?after=1", "", cookie, "", "", true)
		if err := json.Unmarshal(next.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Users) != 1 || page.Users[0].ID != "9007199254740993" || page.Users[0].GitHubID != "9007199254740993" || page.Users[0].AvatarURL != nil || !page.Users[0].Disabled || page.Users[0].Withdrawn || page.Next != "" {
			t.Fatal("ID precision or banned user missing")
		}
		if !strings.Contains(next.Body.String(), `"avatar_url":null`) {
			t.Fatalf("expected explicit null avatar_url: %s", next.Body.String())
		}
		for _, secret := range []string{"password", "hash", "token", "revision", "staff"} {
			if strings.Contains(next.Body.String(), secret) {
				t.Fatal("private data leaked")
			}
		}
		for _, query := range []string{"disabled=true", "withdrawn=true", "withdrawn=false", "name=%25_", "id=9007199254740993", "q=&disabled=&hidden=&withdrawn=&limit=50", "unknown=x&limit=1", "id=1&name=no"} {
			if got := adminCall(router, "GET", "/v1/admin/users?"+query, "", cookie, "", "", true).Code; got != 200 {
				t.Fatalf("query %q: %d", query, got)
			}
		}
	}
	for _, query := range []string{"limit=101", "limit=0", "limit=-1", "id=0", "id=90071992547409930000", "after=+1", "disabled=1", "withdrawn=1", "limit=1&limit=2"} {
		if got := adminCall(router, "GET", "/v1/admin/users?"+query, "", ownerCookie, "", "", true).Code; got != 400 {
			t.Fatalf("accepted %q: %d", query, got)
		}
	}
	for _, cookie := range []string{"", "__Host-ranking_admin=forged", "ranking_admin=forged"} {
		if got := adminCall(router, "GET", "/v1/admin/users", "", cookie, "", "", true).Code; got != 401 {
			t.Fatal("anonymous list exposed", got)
		}
	}
}
