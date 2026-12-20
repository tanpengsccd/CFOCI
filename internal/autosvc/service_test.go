package autosvc

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ocicore/internal/cfclient"
	"ocicore/internal/cryptobox"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

type rewriteTransport struct {
	target string
	base   http.RoundTripper
}

func (t *rewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = "http"
	clone.URL.Host = strings.TrimPrefix(t.target, "http://")
	return t.base.RoundTrip(clone)
}

func newTestOCIForAuto(t *testing.T, handler http.HandlerFunc) *ociclient.Client {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	hc := &http.Client{
		Transport: &rewriteTransport{target: srv.URL, base: srv.Client().Transport},
	}
	c, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: "ocid1.tenancy.oc1..aaaademo1",
		UserOCID:    "ocid1.user.oc1..aaaademo1",
		Fingerprint: ociclient.FingerprintOf(&priv.PublicKey),
		Region:      "ap-tokyo-1",
		PrivateKey:  priv,
	}, ociclient.WithHTTPClient(hc), ociclient.WithMaxRetries(0))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func newAutoTestEnv(t *testing.T) (*store.Store, *store.Account) {
	t.Helper()
	key := make([]byte, cryptobox.KeySize)
	for i := range key {
		key[i] = byte(i + 3)
	}
	box, err := cryptobox.New(key)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "auto.db"), box)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(priv)})
	acc, err := st.CreateAccount(context.Background(), store.NewAccount{
		Alias:           "auto-acct",
		Code:            "AUT",
		ColorIndex:      1,
		TenancyOCID:     "ocid1.tenancy.oc1..aaaademo1",
		UserOCID:        "ocid1.user.oc1..aaaademo1",
		Fingerprint:     ociclient.FingerprintOf(&priv.PublicKey),
		PrivateKeyPEM:   string(keyPEM),
		DefaultRegion:   "ap-tokyo-1",
		CompartmentOCID: "ocid1.tenancy.oc1..aaaademo1",
	})
	if err != nil {
		t.Fatal(err)
	}
	return st, acc
}

func TestCIDRStoreCachingAndStaleFallback(t *testing.T) {
	var calls atomic.Int32
	var fail atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if fail.Load() {
			http.Error(w, "upstream down", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"regions":[{"region":"ap-tokyo-1","cidrs":[{"cidr":"198.51.100.0/24"},{"cidr":"192.0.2.0/24"}]}]}`))
	}))
	defer srv.Close()

	cs := NewCIDRStore(srv.URL, srv.Client())
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	cs.now = func() time.Time { return now }

	r1, err := cs.GetRegionCIDRs(context.Background(), "nrt")
	if err != nil {
		t.Fatalf("first fetch: %v", err)
	}
	if r1.Region != "ap-tokyo-1" || len(r1.CIDRs) != 2 || calls.Load() != 1 {
		t.Fatalf("unexpected r1=%+v calls=%d", r1, calls.Load())
	}

	// 6 小时内命中内存缓存
	now = now.Add(2 * time.Hour)
	r2, err := cs.GetRegionCIDRs(context.Background(), "ap-tokyo-1")
	if err != nil || calls.Load() != 1 || len(r2.CIDRs) != 2 {
		t.Fatalf("expected cache hit: r2=%+v calls=%d err=%v", r2, calls.Load(), err)
	}

	// 超过 6 小时且断网时回退旧缓存并标记 Stale=true
	now = now.Add(5 * time.Hour)
	fail.Store(true)
	r3, err := cs.GetRegionCIDRs(context.Background(), "ap-tokyo-1")
	if err != nil || !r3.Stale || len(r3.CIDRs) != 2 {
		t.Fatalf("expected stale fallback: r3=%+v err=%v", r3, err)
	}
}

func TestSpecValidationRejectsInvalidCIDRAndShortInterval(t *testing.T) {
	if _, err := ValidateInterval(14, false); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error for interval 14, got %v", err)
	}
	if _, err := NormalizeAndValidateSpec(store.AutoKindIPRotate, "inst-1", json.RawMessage(`{"ipVersion":"ipv4","cidrList":["not-a-cidr"]}`)); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error for bad cidr, got %v", err)
	}
	if _, err := NormalizeAndValidateSpec(store.AutoKindIPRotate, "inst-1", json.RawMessage(`{"ipVersion":"ipv6","cidrList":["192.0.2.0/24"]}`)); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error for ipv4 cidr in ipv6 mode, got %v", err)
	}
}

func TestIPRotateV4WithCFDNSSync(t *testing.T) {
	st, acc := newAutoTestEnv(t)
	var createSeq atomic.Int32
	oci := newTestOCIForAuto(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/privateIps"):
			_, _ = w.Write([]byte(`[{"id":"priv-1","vnicId":"vnic-1","ipAddress":"10.0.0.2","isPrimary":true}]`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps/actions/getByPrivateIpId"):
			_, _ = w.Write([]byte(`{"id":"pub-old","ipAddress":"203.0.113.5","lifetime":"EPHEMERAL"}`))
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/publicIps/"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps"):
			if createSeq.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"id":"pub-1","ipAddress":"203.0.113.99","lifetime":"EPHEMERAL"}`))
			} else {
				_, _ = w.Write([]byte(`{"id":"pub-2","ipAddress":"198.51.100.42","lifetime":"EPHEMERAL"}`))
			}
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	var syncedReq *cfclient.SyncDNSRequest
	fixedNow := time.Unix(1700000000, 0)
	svc := New(Deps{
		Store: st,
		Now:   func() time.Time { return fixedNow },
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			return oci, acc, nil
		},
		DNSSync: DNSSyncFunc(func(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error) {
			cp := req
			syncedReq = &cp
			return &cfclient.SyncDNSResult{
				Action: "updated",
				ZoneID: "z1",
				Record: &cfclient.DNSRecord{ID: "r1", Name: req.RecordName, Type: "A", Content: req.IP},
			}, nil
		}),
	})

	task, err := st.CreateAutomationTask(context.Background(), store.AutomationTask{
		Kind:         store.AutoKindIPRotate,
		AccountID:    acc.ID,
		Region:       "ap-tokyo-1",
		InstanceID:   "inst-1",
		InstanceName: "demo-node",
		State:        store.AutoStateRunning,
		SpecJSON:     `{"ipVersion":"ipv4","cidrList":["198.51.100.0/24"],"dnsRecord":"node.example.com"}`,
		IntervalSec:  30,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 第 1 轮：拿到 203.0.113.99 未命中 CIDR，保持 running 且不触发 DNS 同步
	t1, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 1: %v", err)
	}
	if t1.State != store.AutoStateRunning || t1.LastIP != "203.0.113.99" || syncedReq != nil {
		t.Fatalf("unexpected run 1 state: %+v synced=%+v", t1, syncedReq)
	}

	// 第 2 轮：拿到 198.51.100.42 命中目标 CIDR，转 succeeded 并触发 CF DNS 同步
	t2, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if t2.State != store.AutoStateSucceeded || t2.LastIP != "198.51.100.42" {
		t.Fatalf("unexpected run 2 state: %+v", t2)
	}
	if syncedReq == nil || syncedReq.RecordName != "node.example.com" || syncedReq.IP != "198.51.100.42" {
		t.Fatalf("expected CF DNS sync with 198.51.100.42, got %+v", syncedReq)
	}
}

func TestIPRotateReservedTwoPhaseAnd429Backoff(t *testing.T) {
	st, acc := newAutoTestEnv(t)
	var step atomic.Int32
	oci := newTestOCIForAuto(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/publicIps/ocid1.publicip.old"):
			_, _ = w.Write([]byte(`{"id":"ocid1.publicip.old","ipAddress":"203.0.113.10","lifetime":"RESERVED","privateIpId":"priv-1"}`))
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/publicIps/ocid1.publicip.old"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps"):
			n := step.Add(1)
			if n <= 3 {
				// 连续三次 429，验证指数退避 120s -> 240s -> 300s
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"code":"TooManyRequests","message":"throttled"}`))
				return
			}
			_, _ = w.Write([]byte(`{"id":"ocid1.publicip.new","ipAddress":"192.0.2.88","lifetime":"RESERVED","privateIpId":"priv-1"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	now := time.Unix(1700001000, 0)
	svc := New(Deps{
		Store: st,
		Now:   func() time.Time { return now },
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			return oci, acc, nil
		},
	})

	task, err := st.CreateAutomationTask(context.Background(), store.AutomationTask{
		Kind:        store.AutoKindIPRotate,
		AccountID:   acc.ID,
		Region:      "ap-tokyo-1",
		InstanceID:  "inst-1",
		State:       store.AutoStateRunning,
		SpecJSON:    `{"ipVersion":"reserved","reservedIpId":"ocid1.publicip.old","cidrList":["192.0.2.0/24"]}`,
		IntervalSec: 30,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 阶段 1：删除旧预留 IP，等待 60s
	r1, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("phase 1: %v", err)
	}
	if r1.NextRunAt != now.Unix()+60 || !strings.Contains(r1.SpecJSON, ReservedPhaseAwaitCreate) {
		t.Fatalf("expected 60s wait & await_create phase, got next=%d spec=%s", r1.NextRunAt, r1.SpecJSON)
	}

	// 阶段 2 遇连续 3 次 429：退避应为 120s -> 240s -> 300s（封顶）
	wantBackoffs := []int64{120, 240, 300}
	for i, wb := range wantBackoffs {
		now = now.Add(time.Duration(wb+1) * time.Second)
		rt, err := svc.RunNow(context.Background(), task.ID)
		if err != nil {
			t.Fatalf("429 run %d: %v", i, err)
		}
		if rt.NextRunAt != now.Unix()+wb {
			t.Fatalf("429 attempt %d: next_run_at delta = %d, want %d", i+1, rt.NextRunAt-now.Unix(), wb)
		}
	}

	// 第 4 次创建成功并命中 192.0.2.0/24
	now = now.Add(301 * time.Second)
	finalTask, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("final run: %v", err)
	}
	if finalTask.State != store.AutoStateSucceeded || finalTask.LastIP != "192.0.2.88" {
		t.Fatalf("expected succeeded with 192.0.2.88, got %+v", finalTask)
	}
}

func TestResizeTransitionalStateDefers30sAndCapacityRetries(t *testing.T) {
	st, acc := newAutoTestEnv(t)
	var stage atomic.Int32
	oci := newTestOCIForAuto(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/instances/inst-resize"):
			s := stage.Add(1)
			if s == 1 {
				_, _ = w.Write([]byte(`{"id":"inst-resize","displayName":"arm1","lifecycleState":"STOPPING"}`))
				return
			}
			_, _ = w.Write([]byte(`{"id":"inst-resize","displayName":"arm1","lifecycleState":"STOPPED"}`))
		case r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/instances/inst-resize"):
			if stage.Load() == 2 {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"code":"InternalError","message":"Out of host capacity."}`))
				return
			}
			_, _ = w.Write([]byte(`{"id":"inst-resize","displayName":"arm1","lifecycleState":"STOPPED"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	now := time.Unix(1700005000, 0)
	svc := New(Deps{
		Store: st,
		Now:   func() time.Time { return now },
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			return oci, acc, nil
		},
	})

	task, err := st.CreateAutomationTask(context.Background(), store.AutomationTask{
		Kind:         store.AutoKindResize,
		AccountID:    acc.ID,
		Region:       "ap-tokyo-1",
		InstanceID:   "inst-resize",
		InstanceName: "arm1",
		State:        store.AutoStateRunning,
		SpecJSON:     `{"targetOcpus":4,"targetMemoryGb":24}`,
		IntervalSec:  45,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. STOPPING 过渡态自动延后 30s
	r1, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 1: %v", err)
	}
	if r1.State != store.AutoStateRunning || r1.NextRunAt != now.Unix()+30 {
		t.Fatalf("expected 30s defer on STOPPING, got state=%s delta=%d", r1.State, r1.NextRunAt-now.Unix())
	}

	// 2. 容量不足按 intervalSec (45s) 排队重试
	r2, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if r2.State != store.AutoStateRunning || r2.NextRunAt != now.Unix()+45 {
		t.Fatalf("expected 45s retry on out-of-capacity, got state=%s delta=%d", r2.State, r2.NextRunAt-now.Unix())
	}

	// 3. 第 3 次成功
	r3, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 3: %v", err)
	}
	if r3.State != store.AutoStateSucceeded {
		t.Fatalf("expected succeeded, got %+v", r3)
	}
}

func TestSpecValidationPersistsMaxAttemptsAndTargetCount(t *testing.T) {
	normRot, err := NormalizeAndValidateSpec(store.AutoKindIPRotate, "inst-1", json.RawMessage(`{
		"ipVersion":"ipv4",
		"cidrList":["198.51.100.0/24"],
		"maxAttempts":5
	}`))
	if err != nil {
		t.Fatalf("valid ip_rotate spec failed: %v", err)
	}
	var rot IPRotateSpec
	if err := json.Unmarshal([]byte(normRot), &rot); err != nil || rot.MaxAttempts != 5 {
		t.Fatalf("expected maxAttempts=5 persisted, got %s (err=%v)", normRot, err)
	}
	if _, err := NormalizeAndValidateSpec(store.AutoKindIPRotate, "inst-1", json.RawMessage(`{"ipVersion":"ipv4","cidrList":["198.51.100.0/24"],"maxAttempts":10001}`)); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error for maxAttempts > 10000, got %v", err)
	}

	normResize, err := NormalizeAndValidateSpec(store.AutoKindResize, "inst-1", json.RawMessage(`{
		"targetShape":"VM.Standard.A1.Flex",
		"targetOcpus":4,
		"targetMemoryGb":24,
		"targetCount":3
	}`))
	if err != nil {
		t.Fatalf("valid resize spec failed: %v", err)
	}
	var rz ResizeSpec
	if err := json.Unmarshal([]byte(normResize), &rz); err != nil || rz.TargetShape != "VM.Standard.A1.Flex" || rz.TargetOcpus != 4 || rz.TargetMemoryGB != 24 || rz.TargetCount != 3 {
		t.Fatalf("expected resize spec persisted intact, got %s (err=%v)", normResize, err)
	}
	if _, err := NormalizeAndValidateSpec(store.AutoKindResize, "inst-1", json.RawMessage(`{"targetShape":"VM.Standard.A1.Flex","targetOcpus":4,"targetMemoryGb":24,"targetCount":11}`)); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected validation error for targetCount > 10, got %v", err)
	}
}

func TestIPRotateMaxAttemptsStopsWhenExhausted(t *testing.T) {
	st, acc := newAutoTestEnv(t)
	oci := newTestOCIForAuto(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/privateIps"):
			_, _ = w.Write([]byte(`[{"id":"priv-1","vnicId":"vnic-1","ipAddress":"10.0.0.2","isPrimary":true}]`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps/actions/getByPrivateIpId"):
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"NotFound","message":"none"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps"):
			// 始终返回不命中 198.51.100.0/24 的 IP
			_, _ = w.Write([]byte(`{"id":"pub-miss","ipAddress":"203.0.113.77","lifetime":"EPHEMERAL"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	now := time.Unix(1700010000, 0)
	svc := New(Deps{
		Store: st,
		Now:   func() time.Time { return now },
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			return oci, acc, nil
		},
	})

	task, err := st.CreateAutomationTask(context.Background(), store.AutomationTask{
		Kind:         store.AutoKindIPRotate,
		AccountID:    acc.ID,
		Region:       "ap-tokyo-1",
		InstanceID:   "inst-1",
		InstanceName: "demo-limit",
		State:        store.AutoStateRunning,
		SpecJSON:     `{"ipVersion":"ipv4","cidrList":["198.51.100.0/24"],"maxAttempts":2}`,
		IntervalSec:  30,
	})
	if err != nil {
		t.Fatal(err)
	}

	r1, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 1: %v", err)
	}
	if r1.State != store.AutoStateRunning || r1.Attempts != 1 {
		t.Fatalf("expected running after attempt 1/2, got state=%s attempts=%d", r1.State, r1.Attempts)
	}

	r2, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if r2.State != store.AutoStateFailed || r2.Attempts != 2 || r2.NextRunAt != 0 || !strings.Contains(r2.LastMessage, "最大尝试次数上限") {
		t.Fatalf("expected auto-stop at maxAttempts=2, got %+v", r2)
	}
}

func TestResizeTargetCountTracksMultipleRuns(t *testing.T) {
	st, acc := newAutoTestEnv(t)
	oci := newTestOCIForAuto(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/instances/inst-multi"):
			_, _ = w.Write([]byte(`{"id":"inst-multi","displayName":"arm-m","lifecycleState":"RUNNING"}`))
		case r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/instances/inst-multi"):
			_, _ = w.Write([]byte(`{"id":"inst-multi","displayName":"arm-m","lifecycleState":"RUNNING"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	now := time.Unix(1700020000, 0)
	svc := New(Deps{
		Store: st,
		Now:   func() time.Time { return now },
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			return oci, acc, nil
		},
	})

	task, err := st.CreateAutomationTask(context.Background(), store.AutomationTask{
		Kind:         store.AutoKindResize,
		AccountID:    acc.ID,
		Region:       "ap-tokyo-1",
		InstanceID:   "inst-multi",
		InstanceName: "arm-m",
		State:        store.AutoStateRunning,
		SpecJSON:     `{"targetShape":"VM.Standard.A1.Flex","targetOcpus":4,"targetMemoryGb":24,"targetCount":2}`,
		IntervalSec:  60,
	})
	if err != nil {
		t.Fatal(err)
	}

	r1, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 1: %v", err)
	}
	if r1.State != store.AutoStateRunning || !strings.Contains(r1.SpecJSON, `"completedCount":1`) {
		t.Fatalf("expected running with completedCount=1 after first resize, got state=%s spec=%s", r1.State, r1.SpecJSON)
	}

	r2, err := svc.RunNow(context.Background(), task.ID)
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if r2.State != store.AutoStateSucceeded || !strings.Contains(r2.SpecJSON, `"completedCount":2`) {
		t.Fatalf("expected succeeded with completedCount=2 after second resize, got state=%s spec=%s", r2.State, r2.SpecJSON)
	}
}
