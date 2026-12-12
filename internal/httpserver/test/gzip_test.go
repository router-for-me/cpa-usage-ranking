package test

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/models"
	"github.com/gin-gonic/gin"
)

func gunzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip.NewReader failed: %v", err)
	}
	defer gr.Close()
	out, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("gunzip read failed: %v", err)
	}
	return out
}

func TestLeaderboardGzipCompressionAndClientCompatibility(t *testing.T) {
	service := newReadyLeaderboardCache(t, 15)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(quietLogger())
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}

	server := httptest.NewServer(router)
	defer server.Close()

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer rawClient.CloseIdleConnections()

	// 计算与旧行为完全一致的预期 JSON 字节串，验证不带 Accept-Encoding 时逐字节一致。
	snap, err := service.Current()
	if err != nil {
		t.Fatal(err)
	}
	entry, ok := snap.Get("today")
	if !ok {
		t.Fatal("missing today snapshot")
	}
	var boards map[string]json.RawMessage
	if err := json.Unmarshal([]byte(entry.Content), &boards); err != nil {
		t.Fatal(err)
	}
	var end *string
	if entry.End != "" {
		end = &entry.End
	}
	expectedPlain, err := json.Marshal(struct {
		Board       string          `json:"board"`
		Period      string          `json:"period"`
		Start       string          `json:"start"`
		End         *string         `json:"end"`
		GeneratedAt string          `json:"generated_at"`
		Entries     json.RawMessage `json:"entries"`
	}{"overall", "today", entry.Start, end, entry.GeneratedAt, boards["overall"]})
	if err != nil {
		t.Fatal(err)
	}
	if len(expectedPlain) < 1024 {
		t.Fatalf("fixture leaderboard too small for gzip test: %d bytes", len(expectedPlain))
	}

	// 1. 不带 Accept-Encoding：响应体与历史未压缩 JSON 逐字节一致，且附带 Vary。
	plainReq, err := http.NewRequest(http.MethodGet, server.URL+"/v1/leaderboards/overall/today", nil)
	if err != nil {
		t.Fatal(err)
	}
	plainResp, err := rawClient.Do(plainReq)
	if err != nil {
		t.Fatal(err)
	}
	plainBody, err := io.ReadAll(plainResp.Body)
	plainResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if plainResp.StatusCode != http.StatusOK || plainResp.Header.Get("Content-Encoding") != "" || plainResp.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("plain response headers: status=%d ce=%q vary=%q", plainResp.StatusCode, plainResp.Header.Get("Content-Encoding"), plainResp.Header.Get("Vary"))
	}
	if !bytes.Equal(plainBody, expectedPlain) {
		t.Fatalf("plain body mismatch: got %d bytes, want %d bytes", len(plainBody), len(expectedPlain))
	}

	// 2. 显式带 Accept-Encoding: gzip：返回合法 gzip 流、Vary 与正确 Content-Length，解压后逐字节一致。
	gzReq, err := http.NewRequest(http.MethodGet, server.URL+"/v1/leaderboards/overall/today", nil)
	if err != nil {
		t.Fatal(err)
	}
	gzReq.Header.Set("Accept-Encoding", "gzip")
	gzResp, err := rawClient.Do(gzReq)
	if err != nil {
		t.Fatal(err)
	}
	gzBody, err := io.ReadAll(gzResp.Body)
	gzResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if gzResp.StatusCode != http.StatusOK || gzResp.Header.Get("Content-Encoding") != "gzip" || gzResp.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("gzip response headers: status=%d ce=%q vary=%q", gzResp.StatusCode, gzResp.Header.Get("Content-Encoding"), gzResp.Header.Get("Vary"))
	}
	if cl := gzResp.Header.Get("Content-Length"); cl != "" {
		parsed, err := strconv.Atoi(cl)
		if err != nil || parsed != len(gzBody) {
			t.Fatalf("wrong Content-Length=%q for %d compressed bytes", cl, len(gzBody))
		}
	}
	if len(gzBody) >= len(plainBody) {
		t.Fatalf("expected compressed body (%d) < plain body (%d)", len(gzBody), len(plainBody))
	}
	if decoded := gunzipBytes(t, gzBody); !bytes.Equal(decoded, plainBody) {
		t.Fatalf("gunzipped body differs from plain body")
	}

	// 3. Go 默认 http.Client 自动声明 gzip 并透明解压，调用方得到与未压缩逐字节一致的正文。
	defaultClient := &http.Client{}
	defer defaultClient.CloseIdleConnections()
	autoResp, err := defaultClient.Get(server.URL + "/v1/leaderboards/overall/today")
	if err != nil {
		t.Fatal(err)
	}
	autoBody, err := io.ReadAll(autoResp.Body)
	autoResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if autoResp.StatusCode != http.StatusOK || !autoResp.Uncompressed || autoResp.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("default client response: status=%d uncompressed=%v vary=%q", autoResp.StatusCode, autoResp.Uncompressed, autoResp.Header.Get("Vary"))
	}
	if !bytes.Equal(autoBody, plainBody) {
		t.Fatalf("default http.Client body differs from plain body")
	}

	// 4. 小于 1 KB 的响应（空榜单）不压缩，但仍带 Vary。
	smallReq, err := http.NewRequest(http.MethodGet, server.URL+"/v1/leaderboards/overall/yesterday", nil)
	if err != nil {
		t.Fatal(err)
	}
	smallReq.Header.Set("Accept-Encoding", "gzip")
	smallResp, err := rawClient.Do(smallReq)
	if err != nil {
		t.Fatal(err)
	}
	smallBody, err := io.ReadAll(smallResp.Body)
	smallResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if smallResp.StatusCode != http.StatusOK || smallResp.Header.Get("Content-Encoding") != "" || smallResp.Header.Get("Vary") != "Accept-Encoding" || len(smallBody) >= 1024 {
		t.Fatalf("small leaderboard response: status=%d ce=%q vary=%q len=%d", smallResp.StatusCode, smallResp.Header.Get("Content-Encoding"), smallResp.Header.Get("Vary"), len(smallBody))
	}

	// 5. HEAD 带 Accept-Encoding: gzip 不输出正文，也不产生错误 Content-Length/Content-Encoding。
	headReq, err := http.NewRequest(http.MethodHead, server.URL+"/v1/leaderboards/overall/today", nil)
	if err != nil {
		t.Fatal(err)
	}
	headReq.Header.Set("Accept-Encoding", "gzip")
	headResp, err := rawClient.Do(headReq)
	if err != nil {
		t.Fatal(err)
	}
	headBody, err := io.ReadAll(headResp.Body)
	headResp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if headResp.StatusCode != http.StatusOK || len(headBody) != 0 || headResp.Header.Get("Content-Encoding") != "" || headResp.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("HEAD leaderboard response: status=%d len=%d ce=%q vary=%q", headResp.StatusCode, len(headBody), headResp.Header.Get("Content-Encoding"), headResp.Header.Get("Vary"))
	}

	// 6. Accept-Encoding 协商边界（q=0、大小写、多值、非法 q 值）。
	for _, tc := range []struct {
		name    string
		headers []string
		wantGz  bool
	}{
		{"q=0 rejected", []string{"gzip;q=0"}, false},
		{"q=0.000 rejected", []string{"gzip; q=0.000"}, false},
		{"q=0 overrides wildcard", []string{"gzip;q=0, *;q=1"}, false},
		{"wildcard only stays plain", []string{"*"}, false},
		{"other encodings only", []string{"br, deflate"}, false},
		{"invalid q rejected", []string{"gzip;q=abc"}, false},
		{"out-of-range q rejected", []string{"gzip;q=1.5"}, false},
		{"negative q rejected", []string{"gzip;q=-0.1"}, false},
		{"case-insensitive with q", []string{"deflate, GZIP; q=0.5"}, true},
		{"multiple header lines", []string{"br", "gzip"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, server.URL+"/v1/leaderboards/overall/today", nil)
			if err != nil {
				t.Fatal(err)
			}
			for _, h := range tc.headers {
				req.Header.Add("Accept-Encoding", h)
			}
			resp, err := rawClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil {
				t.Fatal(err)
			}
			gotGz := resp.Header.Get("Content-Encoding") == "gzip"
			if gotGz != tc.wantGz {
				t.Fatalf("headers=%v gotGz=%v wantGz=%v (ce=%q)", tc.headers, gotGz, tc.wantGz, resp.Header.Get("Content-Encoding"))
			}
			if tc.wantGz {
				if !bytes.Equal(gunzipBytes(t, body), plainBody) {
					t.Fatal("decompressed body mismatch")
				}
			} else if !bytes.Equal(body, plainBody) {
				t.Fatal("plain body mismatch")
			}
		})
	}
}

func TestModelsEndpointRemainsUncompressedWithETag304AndRange(t *testing.T) {
	// 构造大于 4 KB 的模型目录，确认即使超过阈值且带 Accept-Encoding: gzip 也不会压缩。
	var items []string
	for i := 0; i < 60; i++ {
		items = append(items, fmt.Sprintf(`{"model_name":"model-%02d","alias":["alias-%02d"],"prices":{"default":{"input":"1","output":"2"}}}`, i, i))
	}
	rawJSON := `{"currency":"USD","price_unit":"per_million_tokens","models":[` + strings.Join(items, ",") + `]}`
	if len(rawJSON) < 4096 {
		t.Fatalf("models fixture too small: %d", len(rawJSON))
	}
	etag := fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(rawJSON)))

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(quietLogger())
	if err := httpserver.MountModels(router, staticModelCatalog{snap: models.Snapshot{JSON: []byte(rawJSON), ETag: etag}}, publicRead); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(router)
	defer server.Close()

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer rawClient.CloseIdleConnections()

	// GET 带 Accept-Encoding: gzip 仍返回原样 JSON、强 ETag、无 Content-Encoding/Vary。
	req, _ := http.NewRequest(http.MethodGet, server.URL+"/v1/models", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := rawClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" || resp.Header.Get("Vary") != "" ||
		resp.Header.Get("ETag") != etag || string(body) != rawJSON || resp.Header.Get("Content-Length") != strconv.Itoa(len(rawJSON)) {
		t.Fatalf("GET /v1/models with gzip: status=%d ce=%q vary=%q etag=%q cl=%q len=%d",
			resp.StatusCode, resp.Header.Get("Content-Encoding"), resp.Header.Get("Vary"), resp.Header.Get("ETag"), resp.Header.Get("Content-Length"), len(body))
	}

	// If-None-Match 仍命中 304 Not Modified。
	req304, _ := http.NewRequest(http.MethodGet, server.URL+"/v1/models", nil)
	req304.Header.Set("Accept-Encoding", "gzip")
	req304.Header.Set("If-None-Match", etag)
	resp304, err := rawClient.Do(req304)
	if err != nil {
		t.Fatal(err)
	}
	body304, _ := io.ReadAll(resp304.Body)
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified || len(body304) != 0 || resp304.Header.Get("ETag") != etag || resp304.Header.Get("Content-Encoding") != "" {
		t.Fatalf("304 /v1/models: status=%d len=%d etag=%q ce=%q", resp304.StatusCode, len(body304), resp304.Header.Get("ETag"), resp304.Header.Get("Content-Encoding"))
	}

	// Range 请求仍返回 206 Partial Content。
	reqRange, _ := http.NewRequest(http.MethodGet, server.URL+"/v1/models", nil)
	reqRange.Header.Set("Accept-Encoding", "gzip")
	reqRange.Header.Set("Range", "bytes=0-31")
	respRange, err := rawClient.Do(reqRange)
	if err != nil {
		t.Fatal(err)
	}
	bodyRange, _ := io.ReadAll(respRange.Body)
	respRange.Body.Close()
	if respRange.StatusCode != http.StatusPartialContent || respRange.Header.Get("Content-Encoding") != "" || string(bodyRange) != rawJSON[:32] {
		t.Fatalf("Range /v1/models: status=%d ce=%q body=%q", respRange.StatusCode, respRange.Header.Get("Content-Encoding"), string(bodyRange))
	}
}

func TestGzipThresholdHeaders304MultiChunkAndPanic(t *testing.T) {
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(quietLogger())
	publicRead.MountCompressed(router, "/v1/test/size/:n", func(c *gin.Context) {
		n, _ := strconv.Atoi(c.Param("n"))
		payload := bytes.Repeat([]byte("a"), n)
		// 故意先设置未压缩 Content-Length，验证压缩路径会清除它而不发送错误长度。
		c.Header("Content-Length", strconv.Itoa(len(payload)))
		c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
	})
	publicRead.MountCompressed(router, "/v1/test/chunks", func(c *gin.Context) {
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.Status(http.StatusOK)
		_, _ = c.Writer.Write(bytes.Repeat([]byte("x"), 500))
		_, _ = c.Writer.Write(bytes.Repeat([]byte("y"), 600))
	})
	publicRead.MountCompressed(router, "/v1/test/not-modified", func(c *gin.Context) {
		c.Header("ETag", `W/"v1"`)
		c.Status(http.StatusNotModified)
	})
	publicRead.MountCompressed(router, "/v1/test/panic-buffered", func(c *gin.Context) {
		_, _ = c.Writer.Write([]byte("partial"))
		panic("boom before flush")
	})
	publicRead.MountCompressed(router, "/v1/test/panic-streaming", func(c *gin.Context) {
		_, _ = c.Writer.Write(bytes.Repeat([]byte("z"), 2048))
		panic("boom after flush")
	})

	server := httptest.NewServer(router)
	defer server.Close()
	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer rawClient.CloseIdleConnections()

	get := func(path string) (*http.Response, []byte) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, server.URL+path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := rawClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		return resp, body
	}

	// 1023 字节不压缩，1024 字节压缩且不带错误 Content-Length。
	r1023, b1023 := get("/v1/test/size/1023")
	if r1023.Header.Get("Content-Encoding") != "" || len(b1023) != 1023 || r1023.Header.Get("Content-Length") != "1023" {
		t.Fatalf("1023 bytes: ce=%q cl=%q len=%d", r1023.Header.Get("Content-Encoding"), r1023.Header.Get("Content-Length"), len(b1023))
	}
	r1024, b1024 := get("/v1/test/size/1024")
	if r1024.Header.Get("Content-Encoding") != "gzip" || r1024.Header.Get("Content-Length") == "1024" {
		t.Fatalf("1024 bytes: ce=%q cl=%q len=%d", r1024.Header.Get("Content-Encoding"), r1024.Header.Get("Content-Length"), len(b1024))
	}
	if cl := r1024.Header.Get("Content-Length"); cl != "" && cl != strconv.Itoa(len(b1024)) {
		t.Fatalf("1024 bytes wrong Content-Length=%q, actual=%d", cl, len(b1024))
	}
	if decoded := gunzipBytes(t, b1024); !bytes.Equal(decoded, bytes.Repeat([]byte("a"), 1024)) {
		t.Fatal("1024 bytes decoded mismatch")
	}

	// 分块写入跨过阈值时合并压缩。
	rChunks, bChunks := get("/v1/test/chunks")
	if rChunks.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("chunks ce=%q", rChunks.Header.Get("Content-Encoding"))
	}
	wantChunks := append(bytes.Repeat([]byte("x"), 500), bytes.Repeat([]byte("y"), 600)...)
	if !bytes.Equal(gunzipBytes(t, bChunks), wantChunks) {
		t.Fatal("chunks decoded mismatch")
	}

	// 304 Not Modified 不压缩、无正文、保留 Vary。
	r304, b304 := get("/v1/test/not-modified")
	if r304.StatusCode != http.StatusNotModified || len(b304) != 0 || r304.Header.Get("Content-Encoding") != "" || r304.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("304: status=%d len=%d ce=%q vary=%q", r304.StatusCode, len(b304), r304.Header.Get("Content-Encoding"), r304.Header.Get("Vary"))
	}

	// 未刷出前 panic 应由外层恢复为 500 internal_error。
	rPanic, bPanic := get("/v1/test/panic-buffered")
	if rPanic.StatusCode != http.StatusInternalServerError || rPanic.Header.Get("Content-Encoding") != "" || !strings.Contains(string(bPanic), "internal_error") {
		t.Fatalf("panic-buffered: status=%d ce=%q body=%q", rPanic.StatusCode, rPanic.Header.Get("Content-Encoding"), string(bPanic))
	}

	// 已开始流式压缩后 panic 应中断连接，避免客户端误以为截断响应完整。
	func() {
		defer func() {
			if recovered := recover(); recovered != http.ErrAbortHandler {
				t.Fatalf("panic-streaming recovered = %v, want http.ErrAbortHandler", recovered)
			}
		}()
		req := httptest.NewRequest(http.MethodGet, "/v1/test/panic-streaming", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		router.ServeHTTP(httptest.NewRecorder(), req)
	}()
}
