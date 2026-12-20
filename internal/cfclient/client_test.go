package cfclient

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func TestTokenHint(t *testing.T) {
	if got := TokenHint("cf_demo_token_abcd"); got != "cf_****abcd" {
		t.Fatalf("TokenHint = %q, want cf_****abcd", got)
	}
	if got := TokenHint("short"); got != "****" {
		t.Fatalf("TokenHint(short) = %q, want ****", got)
	}
	if got := TokenHint(""); got != "" {
		t.Fatalf("TokenHint(empty) = %q, want empty", got)
	}
}

func TestCheckPermissionsSideEffectFree(t *testing.T) {
	var mutations atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			mutations.Add(1)
			http.Error(w, "mutation forbidden during health check", http.StatusMethodNotAllowed)
			return
		}
		if r.Header.Get("Authorization") != "Bearer cf_demo_token_abcd" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}`))
			return
		}
		switch r.URL.Path {
		case "/user/tokens/verify":
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"tok-1","status":"active"}}`))
		case "/zones":
			_, _ = w.Write([]byte(`{"success":true,"result":[{"id":"zone-1","name":"example.com","status":"active"}]}`))
		case "/zones/zone-1/dns_records":
			_, _ = w.Write([]byte(`{"success":true,"result":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := New("cf_demo_token_abcd", WithBaseURL(srv.URL))
	if err != nil {
		t.Fatal(err)
	}

	st := client.CheckPermissions(context.Background(), "")
	if mutations.Load() != 0 {
		t.Fatalf("CheckPermissions must be strictly read-only, saw %d mutations", mutations.Load())
	}
	if !st.Configured || st.TokenHint != "cf_****abcd" {
		t.Fatalf("unexpected status header: %+v", st)
	}
	if st.Permissions.TokenVerify.Status != PermOK ||
		st.Permissions.ZonesRead.Status != PermOK ||
		st.Permissions.DNSRead.Status != PermOK ||
		st.Permissions.DNSWrite.Status != PermUnknown {
		t.Fatalf("unexpected permissions: %+v", st.Permissions)
	}
	if len(st.Missing) != 0 {
		t.Fatalf("expected 0 missing permissions, got %v", st.Missing)
	}
}

func TestCheckPermissionsMissingDNSReadAndWrite(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/user/tokens/verify":
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"tok-1","status":"active"}}`))
		case "/zones":
			_, _ = w.Write([]byte(`{"success":true,"result":[{"id":"zone-1","name":"example.com","status":"active"}]}`))
		case "/zones/zone-1/dns_records":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"success":false,"errors":[{"code":9109,"message":"Unauthorized to access requested resource"}]}`))
		}
	}))
	defer srv.Close()

	client, err := New("cf_demo_token_1234", WithBaseURL(srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	st := client.CheckPermissions(context.Background(), "")
	if st.Permissions.DNSRead.Status != PermMissing || st.Permissions.DNSWrite.Status != PermMissing {
		t.Fatalf("expected dnsRead and dnsWrite missing, got %+v", st.Permissions)
	}
	if !slices.Contains(st.Missing, "dnsRead") || !slices.Contains(st.Missing, "dnsWrite") {
		t.Fatalf("expected missing to contain dnsRead & dnsWrite, got %v", st.Missing)
	}
}

func TestCheckPermissionsInvalidTokenHTTP400Code6003(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"success":false,"errors":[{"code":6003,"message":"Invalid request headers"}]}`))
	}))
	defer srv.Close()

	client, err := New("cf_fake_draft_token_0000", WithBaseURL(srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	st := client.CheckPermissions(context.Background(), "")
	if st.Permissions.TokenVerify.Status != PermMissing ||
		st.Permissions.ZonesRead.Status != PermMissing ||
		st.Permissions.DNSRead.Status != PermMissing ||
		st.Permissions.DNSWrite.Status != PermMissing {
		t.Fatalf("expected all 4 permissions missing on HTTP 400 code 6003, got %+v", st.Permissions)
	}
	for _, key := range []string{"tokenVerify", "zonesRead", "dnsRead", "dnsWrite"} {
		if !slices.Contains(st.Missing, key) {
			t.Fatalf("expected missing to contain %q, got %v", key, st.Missing)
		}
	}
}

func TestSyncDNSRecordLongestSuffixCreateAndUpdate(t *testing.T) {
	var (
		records = map[string]cfRawRecord{}
		lastReq string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/zones":
			_, _ = w.Write([]byte(`{"success":true,"result":[
				{"id":"zone-root","name":"example.com","status":"active"},
				{"id":"zone-sub","name":"sub.example.com","status":"active"}
			]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/dns_records"):
			list := make([]cfRawRecord, 0)
			for _, rec := range records {
				if rec.ZoneID == "zone-sub" && rec.Name == r.URL.Query().Get("name") && rec.Type == r.URL.Query().Get("type") {
					list = append(list, rec)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": list})
		case r.Method == http.MethodPost && r.URL.Path == "/zones/zone-sub/dns_records":
			lastReq = "POST"
			var in struct {
				Type    string `json:"type"`
				Name    string `json:"name"`
				Content string `json:"content"`
				TTL     int    `json:"ttl"`
				Proxied bool   `json:"proxied"`
			}
			_ = json.NewDecoder(r.Body).Decode(&in)
			rec := cfRawRecord{ID: "rec-1", ZoneID: "zone-sub", Type: in.Type, Name: in.Name, Content: in.Content, TTL: in.TTL, Proxied: in.Proxied}
			records[rec.ID] = rec
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": rec})
		case r.Method == http.MethodPut && r.URL.Path == "/zones/zone-sub/dns_records/rec-1":
			lastReq = "PUT"
			var in struct {
				Type    string `json:"type"`
				Name    string `json:"name"`
				Content string `json:"content"`
				TTL     int    `json:"ttl"`
				Proxied bool   `json:"proxied"`
			}
			_ = json.NewDecoder(r.Body).Decode(&in)
			rec := cfRawRecord{ID: "rec-1", ZoneID: "zone-sub", Type: in.Type, Name: in.Name, Content: in.Content, TTL: in.TTL, Proxied: in.Proxied}
			records[rec.ID] = rec
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": rec})
		default:
			http.Error(w, "unexpected route "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := New("cf_demo_token_abcd", WithBaseURL(srv.URL))
	if err != nil {
		t.Fatal(err)
	}

	proxied := true
	res1, err := client.SyncDNSRecord(context.Background(), SyncDNSRequest{
		RecordName: "node1.sub.example.com",
		IP:         "198.51.100.20",
		IPVersion:  "ipv4",
		Proxied:    &proxied,
	})
	if err != nil {
		t.Fatalf("first sync failed: %v", err)
	}
	if res1.Action != "created" || res1.ZoneID != "zone-sub" || lastReq != "POST" || res1.Record.Type != "A" {
		t.Fatalf("unexpected create result: %+v lastReq=%s", res1, lastReq)
	}

	// 第二次同步应命中已有记录并走 PUT 更新
	res2, err := client.SyncDNSRecord(context.Background(), SyncDNSRequest{
		RecordName: "node1.sub.example.com",
		IP:         "198.51.100.21",
		IPVersion:  "ipv4",
	})
	if err != nil {
		t.Fatalf("second sync failed: %v", err)
	}
	if res2.Action != "updated" || lastReq != "PUT" || res2.Record.Content != "198.51.100.21" {
		t.Fatalf("unexpected update result: %+v lastReq=%s", res2, lastReq)
	}
}
