package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"ocicore/internal/config"
	"ocicore/internal/cryptobox"
	"ocicore/internal/httpapi"
	"ocicore/internal/i18n"
	"ocicore/internal/instancesvc"
	"ocicore/internal/ociconn"
	"ocicore/internal/store"
)

func TestSpaHandlerRouting(t *testing.T) {
	assets := fstest.MapFS{
		"index.html":    &fstest.MapFile{Data: []byte("<!doctype html><title>OCI Core</title>")},
		"assets/app.js": &fstest.MapFile{Data: []byte("console.log('ok')")},
	}
	h := spaHandler(assets, http.FileServer(http.FS(assets)))

	cases := []struct {
		name       string
		path       string
		wantStatus int
		wantSubstr string
	}{
		{"root_index", "/", http.StatusOK, "OCI Core"},
		{"static_asset", "/assets/app.js", http.StatusOK, "console.log('ok')"},
		{"missing_extension_404", "/assets/missing.js", http.StatusNotFound, ""},
		{"missing_root_extension_404", "/favicon.ico", http.StatusNotFound, ""},
		{"spa_route_top_level", "/instances", http.StatusOK, "OCI Core"},
		{"spa_route_nested", "/accounts/acc-1/resources", http.StatusOK, "OCI Core"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("GET %s status = %d, want %d", tc.path, rec.Code, tc.wantStatus)
			}
			if tc.wantSubstr != "" && !strings.Contains(rec.Body.String(), tc.wantSubstr) {
				t.Errorf("GET %s body = %q, expected substring %q", tc.path, rec.Body.String(), tc.wantSubstr)
			}
		})
	}
}

func TestBuildHandlerSecurityHeadersAndHealthz(t *testing.T) {
	staticDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(staticDir, "index.html"), []byte("<html>SPA</html>"), 0o600); err != nil {
		t.Fatal(err)
	}

	key := make([]byte, cryptobox.KeySize)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "srv.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	cfg := config.Config{
		Addr:       "127.0.0.1:8080",
		DataDir:    t.TempDir(),
		StaticDir:  staticDir,
		SessionTTL: time.Hour,
	}
	conns := ociconn.New(st)
	instances := instancesvc.New(st, conns, instancesvc.NewBus())
	api := httpapi.New(httpapi.Deps{
		Store:     st,
		Config:    cfg,
		Conns:     conns,
		Instances: instances,
	})
	t.Cleanup(func() {
		api.CloseEvents()
		_ = api.Wait(context.Background())
	})

	handler, err := buildHandler(api, cfg)
	if err != nil {
		t.Fatalf("buildHandler() failed: %v", err)
	}

	// 1. SPA 路由应附带完整安全响应头。
	spaRec := httptest.NewRecorder()
	handler.ServeHTTP(spaRec, httptest.NewRequest(http.MethodGet, "/settings", nil))
	if spaRec.Code != http.StatusOK {
		t.Fatalf("GET /settings status = %d, want 200", spaRec.Code)
	}
	for _, hdr := range []string{"Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy"} {
		if spaRec.Header().Get(hdr) == "" {
			t.Errorf("SPA response missing header %s", hdr)
		}
	}

	// 2. /api/health 与 /api/healthz 均走 API 处理器且附带 X-Request-ID。
	for _, p := range []string{"/api/health", "/api/healthz"} {
		hzRec := httptest.NewRecorder()
		handler.ServeHTTP(hzRec, httptest.NewRequest(http.MethodGet, p, nil))
		if hzRec.Code != http.StatusOK {
			t.Fatalf("GET %s status = %d, want 200", p, hzRec.Code)
		}
		if hzRec.Header().Get("X-Request-ID") == "" {
			t.Errorf("%s missing X-Request-ID header", p)
		}
	}

	// 3. Wave 4 顶层路由（/.well-known/*、/oauth/*、/mcp）直达 API 处理器而非回落到 SPA HTML。
	wkRec := httptest.NewRecorder()
	handler.ServeHTTP(wkRec, httptest.NewRequest(http.MethodGet, "/.well-known/oauth-authorization-server", nil))
	if wkRec.Code != http.StatusOK || !strings.Contains(wkRec.Body.String(), `"authorization_endpoint"`) {
		t.Fatalf("GET /.well-known/oauth-authorization-server = %d body=%s", wkRec.Code, wkRec.Body.String())
	}
	mcpRec := httptest.NewRecorder()
	handler.ServeHTTP(mcpRec, httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`)))
	if mcpRec.Code != http.StatusUnauthorized || !strings.Contains(mcpRec.Header().Get("WWW-Authenticate"), "resource_metadata=") {
		t.Fatalf("POST /mcp unauthenticated = %d www-auth=%q", mcpRec.Code, mcpRec.Header().Get("WWW-Authenticate"))
	}
}

func TestNewLoggerFormatsLevelsAndI18nExpansion(t *testing.T) {
	var jsonBuf bytes.Buffer
	jsonLog := newLogger(&jsonBuf, "debug", "json")
	jsonLog.Debug("check_i18n", "detail", i18n.M("api.internal"), "err", i18n.Err("api.login_required"))

	var parsed map[string]any
	if err := json.Unmarshal(jsonBuf.Bytes(), &parsed); err != nil {
		t.Fatalf("expected valid JSON log line, got %q: %v", jsonBuf.String(), err)
	}
	if msg, _ := parsed["msg"].(string); msg != "check_i18n" {
		t.Errorf("parsed msg = %q, want check_i18n", msg)
	}
	for _, field := range []string{"detail", "err"} {
		val, _ := parsed[field].(string)
		if val == "" || i18n.Contains(val) {
			t.Errorf("field %s was not rendered out of i18n envelope: %q", field, val)
		}
	}

	var warnBuf bytes.Buffer
	warnLog := newLogger(&warnBuf, "warn", "text")
	warnLog.Info("filtered_info")
	if warnBuf.Len() != 0 {
		t.Errorf("info log should be filtered at warn level, got %q", warnBuf.String())
	}
	warnLog.Warn("kept_warn")
	if !strings.Contains(warnBuf.String(), "kept_warn") {
		t.Errorf("warn log missing kept_warn: %q", warnBuf.String())
	}
}

func TestWaitInstancesContext(t *testing.T) {
	if err := waitInstancesContext(context.Background(), nil); err != nil {
		t.Fatalf("nil instances service should return nil, got %v", err)
	}
	key := make([]byte, cryptobox.KeySize)
	_, _ = rand.Read(key)
	box, _ := cryptobox.New(key)
	st, err := store.Open(":memory:", box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	svc := instancesvc.New(st, ociconn.New(st), instancesvc.NewBus())
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := waitInstancesContext(ctx, svc); err != nil {
		t.Fatalf("idle instancesvc Wait failed: %v", err)
	}
}

func TestResolveHealthcheckURL(t *testing.T) {
	cases := []struct {
		name     string
		explicit string
		env      map[string]string
		want     string
	}{
		{
			name:     "explicit_flag_wins",
			explicit: "http://127.0.0.1:9999/api/healthz",
			env:      map[string]string{"LISTEN_ADDR": ":7070"},
			want:     "http://127.0.0.1:9999/api/healthz",
		},
		{
			name: "listen_addr_wildcard",
			env:  map[string]string{"LISTEN_ADDR": "0.0.0.0:9090", "ADDR": ":7070"},
			want: "http://127.0.0.1:9090/api/health",
		},
		{
			name: "ocicore_addr_ipv6_wildcard",
			env:  map[string]string{"OCICORE_ADDR": "[::]:8443"},
			want: "http://127.0.0.1:8443/api/health",
		},
		{
			name: "addr_loopback_ipv6",
			env:  map[string]string{"ADDR": "[::1]:8181"},
			want: "http://[::1]:8181/api/health",
		},
		{
			name: "port_only",
			env:  map[string]string{"PORT": "18080"},
			want: "http://127.0.0.1:18080/api/health",
		},
		{
			name: "default_8080",
			env:  map[string]string{},
			want: "http://127.0.0.1:8080/api/health",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := resolveHealthcheckURL(tc.explicit, func(k string) string { return tc.env[k] })
			if got != tc.want {
				t.Fatalf("resolveHealthcheckURL() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRunHealthcheckStatusAndFailure(t *testing.T) {
	healthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer healthySrv.Close()

	if err := runHealthcheck(context.Background(), healthySrv.URL+"/api/health", time.Second); err != nil {
		t.Fatalf("expected healthy 200 check to succeed, got: %v", err)
	}

	unhealthySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer unhealthySrv.Close()

	if err := runHealthcheck(context.Background(), unhealthySrv.URL+"/api/health", time.Second); err == nil {
		t.Fatal("expected 500 healthcheck to fail")
	}

	// 关闭服务后连接应被拒绝并返回非空错误。
	unhealthySrv.Close()
	if err := runHealthcheck(context.Background(), unhealthySrv.URL+"/api/health", time.Second); err == nil {
		t.Fatal("expected connection-refused healthcheck to fail")
	}
}
