package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"ocicore/internal/autosvc"
	"ocicore/internal/cfclient"
	"ocicore/internal/huntsvc"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

type w2RewriteTransport struct {
	target string
	base   http.RoundTripper
}

func (t *w2RewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = "http"
	clone.URL.Host = strings.TrimPrefix(t.target, "http://")
	return t.base.RoundTrip(clone)
}

func attachMockOCI(t *testing.T, h *harness, handler http.HandlerFunc) *store.Account {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	client, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: "ocid1.tenancy.oc1..aaaademo1",
		UserOCID:    "ocid1.user.oc1..aaaademo1",
		Fingerprint: ociclient.FingerprintOf(&priv.PublicKey),
		Region:      "ap-tokyo-1",
		PrivateKey:  priv,
	}, ociclient.WithHTTPClient(&http.Client{
		Transport: &w2RewriteTransport{target: srv.URL, base: srv.Client().Transport},
	}), ociclient.WithMaxRetries(0))
	if err != nil {
		t.Fatal(err)
	}

	h.api.testClientFor = func(_ context.Context, _ *store.Account) (*ociclient.Client, error) {
		return client, nil
	}
	h.api.nlbPollInterval = time.Millisecond
	h.api.rescuePollInterval = time.Millisecond
	h.api.rescueInitWait = time.Millisecond

	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(priv)})
	acc, err := h.store.CreateAccount(context.Background(), store.NewAccount{
		Alias:           "demo-acct",
		Code:            "DEM",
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
	return acc
}

func TestCloudflareConfigDryRunCheckAndDNSSync(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var (
		mu      sync.Mutex
		records = map[string]map[string]any{}
	)
	cfSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/user/tokens/verify":
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"tok-1","status":"active"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/zones":
			_, _ = w.Write([]byte(`{"success":true,"result":[{"id":"z-1","name":"example.com","status":"active"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/zones/z-1/dns_records":
			items := make([]map[string]any, 0, len(records))
			for _, rec := range records {
				items = append(items, rec)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": items})
		case r.Method == http.MethodPost && r.URL.Path == "/zones/z-1/dns_records":
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			rec := map[string]any{
				"id":      "rec-1",
				"zone_id": "z-1",
				"type":    in["type"],
				"name":    in["name"],
				"content": in["content"],
				"ttl":     in["ttl"],
				"proxied": in["proxied"],
			}
			records["rec-1"] = rec
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": rec})
		case r.Method == http.MethodPut && r.URL.Path == "/zones/z-1/dns_records/rec-1":
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			rec := map[string]any{
				"id":      "rec-1",
				"zone_id": "z-1",
				"type":    in["type"],
				"name":    in["name"],
				"content": in["content"],
				"ttl":     in["ttl"],
				"proxied": in["proxied"],
			}
			records["rec-1"] = rec
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": rec})
		case r.Method == http.MethodDelete && r.URL.Path == "/zones/z-1/dns_records/rec-1":
			delete(records, "rec-1")
			_, _ = w.Write([]byte(`{"success":true,"result":{"id":"rec-1"}}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	}))
	defer cfSrv.Close()
	h.api.cfBaseURL = cfSrv.URL
	h.api.cfHTTPClient = cfSrv.Client()

	// 1. 未配置状态
	resp := h.get("/api/cloudflare/status")
	expectStatus(t, resp, http.StatusOK)
	st0 := decode[cfclient.Status](t, resp)
	if st0.Configured || st0.CreateTokenURL != cfclient.CreateTokenURL {
		t.Fatalf("unexpected initial cf status: %+v", st0)
	}

	// 2. PUT /api/cloudflare/config 无 Tier 2 密码应返回 403
	resp = h.do("PUT", "/api/cloudflare/config", map[string]any{
		"apiToken": "cf_demo_token_abcd",
	}, true)
	expectStatus(t, resp, http.StatusForbidden)
	resp.Body.Close()

	// 3. dryRun=true 带管理员密码：仅体检不落盘
	resp = h.do("PUT", "/api/cloudflare/config", map[string]any{
		"apiToken":       "cf_demo_token_abcd",
		"dryRun":         true,
		"admin_password": "a-very-long-password",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	dryOut := decode[struct {
		DryRun bool            `json:"dryRun"`
		Status cfclient.Status `json:"status"`
	}](t, resp)
	if !dryOut.DryRun || !dryOut.Status.Configured || dryOut.Status.Permissions.TokenVerify.Status != cfclient.PermOK {
		t.Fatalf("unexpected dryRun output: %+v", dryOut)
	}
	if saved, _ := h.store.GetCFToken(context.Background()); saved != "" {
		t.Fatal("dryRun=true must not persist token to store")
	}

	// 4. 正式保存（复用了刚验证通过的 5 分钟 Tier 2 提权）
	resp = h.do("PUT", "/api/cloudflare/config", map[string]any{
		"apiToken": "cf_demo_token_abcd",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	savedSt := decode[cfclient.Status](t, resp)
	if !savedSt.Configured || savedSt.TokenHint != "cf_****abcd" {
		t.Fatalf("unexpected saved cf status: %+v", savedSt)
	}

	// 5. POST /api/cloudflare/check 与 zones/records CRUD + sync
	resp = h.post("/api/cloudflare/check", map[string]any{})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.get("/api/cloudflare/zones")
	expectStatus(t, resp, http.StatusOK)
	zonesOut := decode[struct {
		Items []cfclient.Zone `json:"items"`
	}](t, resp)
	if len(zonesOut.Items) != 1 || zonesOut.Items[0].ID != "z-1" {
		t.Fatalf("unexpected zones: %+v", zonesOut)
	}

	resp = h.post("/api/cloudflare/dns/sync", map[string]any{
		"recordName": "app.example.com",
		"ip":         "198.51.100.12",
		"ipVersion":  "ipv4",
	})
	expectStatus(t, resp, http.StatusOK)
	syncOut := decode[struct {
		OK     bool                `json:"ok"`
		Action string              `json:"action"`
		Record *cfclient.DNSRecord `json:"record"`
	}](t, resp)
	if !syncOut.OK || syncOut.Action != "created" || syncOut.Record.Content != "198.51.100.12" {
		t.Fatalf("unexpected syncOut: %+v", syncOut)
	}

	resp = h.do("PUT", "/api/cloudflare/zones/z-1/records/rec-1", map[string]any{
		"type":    "A",
		"name":    "app.example.com",
		"content": "198.51.100.13",
	}, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do("DELETE", "/api/cloudflare/zones/z-1/records/rec-1", nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 验证审计日志记录完整且绝不泄露明文 Token
	logs, _, err := h.store.ListAudit(context.Background(), store.AuditFilter{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	seenActions := map[string]bool{}
	for _, l := range logs {
		seenActions[l.Action] = true
		if strings.Contains(l.Detail, "cf_demo_token_abcd") {
			t.Fatalf("plaintext CF token leaked into audit log: %+v", l)
		}
	}
	for _, want := range []string{"cf_config_update", "cf_dns_sync", "cf_dns_update", "cf_dns_delete"} {
		if !seenActions[want] {
			t.Errorf("missing expected audit action %q", want)
		}
	}
}

func TestAutomationEndpointsValidationAndRun(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	cidrSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"regions":[{"region":"ap-tokyo-1","cidrs":[{"cidr":"198.51.100.0/24"}]}]}`))
	}))
	defer cidrSrv.Close()

	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/privateIps"):
			_, _ = w.Write([]byte(`[{"id":"priv-1","vnicId":"vnic-1","ipAddress":"10.0.0.2","isPrimary":true}]`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps/actions/getByPrivateIpId"):
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"NotFound","message":"none"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/publicIps"):
			_, _ = w.Write([]byte(`{"id":"pub-1","ipAddress":"198.51.100.55","lifetime":"EPHEMERAL"}`))
		default:
			http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
		}
	})

	// 替换 CIDRStore 为离线测试桩
	h.api.auto = autosvc.New(autosvc.Deps{
		Store:     h.store,
		CIDRStore: autosvc.NewCIDRStore(cidrSrv.URL, cidrSrv.Client()),
		ClientFor: func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
			a, err := h.store.GetAccount(ctx, accountID)
			if err != nil {
				return nil, nil, err
			}
			c, err := h.api.testClientFor(ctx, a)
			return c, a, err
		},
	})

	// 1. GET /api/oci-cidrs
	resp := h.get("/api/oci-cidrs?region=ap-tokyo-1")
	expectStatus(t, resp, http.StatusOK)
	cidrOut := decode[autosvc.CIDRResult](t, resp)
	if len(cidrOut.CIDRs) != 1 || cidrOut.CIDRs[0] != "198.51.100.0/24" {
		t.Fatalf("unexpected cidrs: %+v", cidrOut)
	}

	// 2. 非法 CIDR / 间隔 < 15s 必须返回 422
	resp = h.post("/api/automation/tasks", map[string]any{
		"kind":        "ip_rotate",
		"accountId":   acc.ID,
		"region":      "ap-tokyo-1",
		"instanceId":  "inst-1",
		"intervalSec": 10,
		"spec":        map[string]any{"ipVersion": "ipv4", "cidrList": []string{"198.51.100.0/24"}},
	})
	expectStatus(t, resp, http.StatusUnprocessableEntity)
	resp.Body.Close()

	resp = h.post("/api/automation/tasks", map[string]any{
		"kind":        "ip_rotate",
		"accountId":   acc.ID,
		"region":      "ap-tokyo-1",
		"instanceId":  "inst-1",
		"intervalSec": 30,
		"spec":        map[string]any{"ipVersion": "ipv4", "cidrList": []string{"bad-cidr"}},
	})
	expectStatus(t, resp, http.StatusUnprocessableEntity)
	resp.Body.Close()

	// 3. 合法创建 + 立即执行 + 列表 + 删除
	resp = h.post("/api/automation/tasks", map[string]any{
		"kind":        "ip_rotate",
		"accountId":   acc.ID,
		"region":      "ap-tokyo-1",
		"instanceId":  "inst-1",
		"intervalSec": 30,
		"spec":        map[string]any{"ipVersion": "ipv4", "cidrList": []string{"198.51.100.0/24"}},
	})
	expectStatus(t, resp, http.StatusCreated)
	created := decode[struct {
		Item store.AutomationTask `json:"item"`
	}](t, resp)

	resp = h.post("/api/automation/tasks/"+created.Item.ID+"/run", nil)
	expectStatus(t, resp, http.StatusOK)
	ran := decode[struct {
		Item store.AutomationTask `json:"item"`
	}](t, resp)
	if ran.Item.State != store.AutoStateSucceeded || ran.Item.LastIP != "198.51.100.55" {
		t.Fatalf("expected succeeded after run, got %+v", ran.Item)
	}

	resp = h.do("DELETE", "/api/automation/tasks/"+created.Item.ID, nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 4. 创建定时升配任务（单源字段 targetShape/targetOcpus/targetMemoryGb/targetCount）
	resp = h.post("/api/automation/tasks", map[string]any{
		"kind":        "resize",
		"accountId":   acc.ID,
		"region":      "ap-tokyo-1",
		"instanceId":  "inst-resize-1",
		"intervalSec": 120,
		"spec": map[string]any{
			"targetShape":    "VM.Standard.A1.Flex",
			"targetOcpus":    4,
			"targetMemoryGb": 24,
			"targetCount":    2,
		},
	})
	expectStatus(t, resp, http.StatusCreated)
	rzCreated := decode[struct {
		Item store.AutomationTask `json:"item"`
	}](t, resp)
	var rzSpec autosvc.ResizeSpec
	if err := json.Unmarshal(rzCreated.Item.Spec, &rzSpec); err != nil {
		t.Fatalf("unmarshal created resize spec: %v", err)
	}
	if rzSpec.TargetShape != "VM.Standard.A1.Flex" || rzSpec.TargetOcpus != 4 || rzSpec.TargetMemoryGB != 24 || rzSpec.TargetCount != 2 {
		t.Fatalf("unexpected persisted resize spec: %+v", rzSpec)
	}
}

func TestNLB500MAndAutoRescueHTTP(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var (
		mu             sync.Mutex
		existingNLBs   = true
		instState      = "RUNNING"
		oldVolDeleted  = false
		createdTempRes = false
	)
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","subnetId":"sub-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnics/vnic-1"):
			_, _ = w.Write([]byte(`{"id":"vnic-1","subnetId":"sub-1","privateIp":"10.0.0.5","isPrimary":true}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers"):
			if existingNLBs {
				_, _ = w.Write([]byte(`{"items":[{"id":"nlb-other","displayName":"occupied","lifecycleState":"ACTIVE","backendSets":{"bs":{"backends":[{"targetId":"inst-other"}]}}}]}`))
			} else {
				_, _ = w.Write([]byte(`{"items":[]}`))
			}
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers"):
			w.Header().Set("opc-work-request-id", "wr-1")
			_, _ = w.Write([]byte(`{"id":"nlb-1","displayName":"nlb-500m","lifecycleState":"CREATING"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/workRequests/wr-1"):
			_, _ = w.Write([]byte(`{"id":"wr-1","status":"SUCCEEDED","resources":[{"identifier":"nlb-1"}]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers/nlb-1"):
			_, _ = w.Write([]byte(`{"id":"nlb-1","displayName":"nlb-500m","lifecycleState":"ACTIVE","ipAddresses":[{"ipAddress":"198.51.100.80","isPublic":true}]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/subnets/sub-1"):
			_, _ = w.Write([]byte(`{"id":"sub-1","securityListIds":["sl-1"]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			_, _ = w.Write([]byte(`{"id":"sl-1","ingressSecurityRules":[{"protocol":"all","source":"0.0.0.0/0"}],"egressSecurityRules":[{"protocol":"all","destination":"0.0.0.0/0"}]}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers/nlb-1"):
			w.Header().Set("opc-work-request-id", "wr-1")
			w.WriteHeader(http.StatusAccepted)
		// Auto-rescue endpoints
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instances/inst-1"):
			_, _ = w.Write([]byte(`{"id":"inst-1","displayName":"amd-box","availabilityDomain":"AD-1","lifecycleState":"` + instState + `"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instances/inst-temp"):
			_, _ = w.Write([]byte(`{"id":"inst-temp","displayName":"tmp","availabilityDomain":"AD-1","lifecycleState":"RUNNING"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/instances/inst-1"):
			if r.URL.Query().Get("action") == "STOP" {
				instState = "STOPPED"
			} else {
				instState = "RUNNING"
			}
			_, _ = w.Write([]byte(`{"id":"inst-1","displayName":"amd-box","lifecycleState":"` + instState + `"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments"):
			if r.URL.Query().Get("instanceId") == "inst-temp" {
				_, _ = w.Write([]byte(`[{"id":"bva-temp","instanceId":"inst-temp","bootVolumeId":"bv-temp","lifecycleState":"ATTACHED"}]`))
				return
			}
			_, _ = w.Write([]byte(`[{"id":"bva-old","instanceId":"inst-1","bootVolumeId":"bv-old","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-old"):
			if oldVolDeleted {
				_, _ = w.Write([]byte(`{"id":"bv-old","lifecycleState":"TERMINATED"}`))
			} else {
				_, _ = w.Write([]byte(`{"id":"bv-old","lifecycleState":"AVAILABLE"}`))
			}
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups"):
			_, _ = w.Write([]byte(`{"id":"bvb-1","bootVolumeId":"bv-old","lifecycleState":"AVAILABLE","type":"FULL"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups/bvb-1"):
			_, _ = w.Write([]byte(`{"id":"bvb-1","bootVolumeId":"bv-old","lifecycleState":"AVAILABLE","type":"FULL"}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments/bva-old"):
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-old"):
			oldVolDeleted = true
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/images"):
			_, _ = w.Write([]byte(`[{"id":"img-1","operatingSystem":"Canonical Ubuntu","lifecycleState":"AVAILABLE"}]`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/instances"):
			createdTempRes = true
			_, _ = w.Write([]byte(`{"id":"inst-temp","lifecycleState":"RUNNING"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumes"):
			_, _ = w.Write([]byte(`{"id":"bv-new","lifecycleState":"AVAILABLE","sizeInGBs":47}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-new"):
			_, _ = w.Write([]byte(`{"id":"bv-new","lifecycleState":"AVAILABLE","sizeInGBs":47}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments"):
			_, _ = w.Write([]byte(`{"id":"bva-new","instanceId":"inst-1","bootVolumeId":"bv-new","lifecycleState":"ATTACHED"}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/instances/inst-temp"):
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	// 1. NLB 500M 免费配额已被占用，默认返回 422 nlb_free_quota_exceeded
	resp := h.post("/api/accounts/"+acc.ID+"/instances/inst-1/nlb-500m/enable", map[string]any{
		"region": "ap-tokyo-1",
	})
	expectStatus(t, resp, http.StatusUnprocessableEntity)
	errBody := decode[errorBody](t, resp)
	if errBody.Code != "nlb_free_quota_exceeded" {
		t.Fatalf("expected code nlb_free_quota_exceeded, got %+v", errBody)
	}

	// 2. 允许付费回落或空配额时返回 202 {jobId}
	mu.Lock()
	existingNLBs = false
	mu.Unlock()
	resp = h.post("/api/accounts/"+acc.ID+"/instances/inst-1/nlb-500m/enable", map[string]any{
		"region": "ap-tokyo-1", "sshPort": 22,
	})
	expectStatus(t, resp, http.StatusAccepted)
	enOut := decode[struct {
		JobID string `json:"jobId"`
	}](t, resp)
	if enOut.JobID == "" {
		t.Fatal("expected non-empty jobId for nlb enable")
	}

	// 3. Auto-Rescue 确认名不匹配返回 422 confirm_phrase_mismatch
	resp = h.post("/api/accounts/"+acc.ID+"/instances/inst-1/auto-rescue", map[string]any{
		"region":              "ap-tokyo-1",
		"authMode":            "random_password",
		"confirmInstanceName": "wrong-box",
	})
	expectStatus(t, resp, http.StatusUnprocessableEntity)
	errBody = decode[errorBody](t, resp)
	if errBody.Code != "confirm_phrase_mismatch" {
		t.Fatalf("expected confirm_phrase_mismatch, got %+v", errBody)
	}

	// 4. 正确确认名提交 9 步自动救砖，等待 Job 完结并校验结果含高熵密码但审计与步骤零明文密码
	resp = h.post("/api/accounts/"+acc.ID+"/instances/inst-1/auto-rescue", map[string]any{
		"region":              "ap-tokyo-1",
		"authMode":            "random_password",
		"confirmInstanceName": "amd-box",
	})
	expectStatus(t, resp, http.StatusAccepted)
	rescueOut := decode[struct {
		JobID string `json:"jobId"`
	}](t, resp)
	h.api.jobs.Wait()

	job, err := h.store.GetJob(context.Background(), rescueOut.JobID)
	if err != nil || job.Status != store.JobSucceeded {
		t.Fatalf("expected rescue job succeeded, got status=%s err=%v jobErr=%s", job.Status, err, job.Error)
	}
	var resPayload struct {
		GeneratedPassword string `json:"generatedPassword"`
		BackupKept        bool   `json:"backupKept"`
	}
	if err := json.Unmarshal(job.Result, &resPayload); err != nil {
		t.Fatalf("unmarshal rescue result: %v", err)
	}
	if len(resPayload.GeneratedPassword) != 20 || !resPayload.BackupKept || !createdTempRes {
		t.Fatalf("unexpected rescue result: len=%d kept=%v temp=%v", len(resPayload.GeneratedPassword), resPayload.BackupKept, createdTempRes)
	}

	// 审计日志绝对不能包含生成的明文密码
	logs, _, _ := h.store.ListAudit(context.Background(), store.AuditFilter{Limit: 50})
	for _, l := range logs {
		if strings.Contains(l.Detail, resPayload.GeneratedPassword) || strings.Contains(l.Target, resPayload.GeneratedPassword) {
			t.Fatal("plaintext rescue password leaked into audit log")
		}
	}
}

func TestIAMBatchHuntAndNetworkCRUD(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var (
		mu          sync.Mutex
		secIngress  = []ociclient.IngressSecurityRule{{Protocol: "6", Source: "192.0.2.0/24"}}
		secEgress   = []ociclient.EgressSecurityRule{{Protocol: "all", Destination: "0.0.0.0/0"}}
		deletedVcn  = false
		deletedSub  = false
		userActive  = true
		recipients  = []string{"ops@example.com"}
		passExpires *int
	)
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/domains"):
			_, _ = w.Write([]byte(`[{"id":"dom-1","displayName":"Default","type":"DEFAULT","url":"https://idcs-demo.identity.oraclecloud.com"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/admin/v1/Users"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"totalResults": 1,
				"Resources": []map[string]any{
					{"id": "u-1", "userName": "admin@example.com", "displayName": "Admin", "active": userActive, "emails": []map[string]any{{"value": "admin@example.com", "primary": true}}},
				},
			})
		case r.Method == http.MethodPatch && strings.HasSuffix(r.URL.Path, "/admin/v1/Users/u-1"):
			userActive = false
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "u-1", "userName": "admin@example.com", "active": userActive})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/admin/v1/UserPasswordChanger/u-1"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"u-1"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/admin/v1/PasswordPolicies"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"totalResults": 1,
				"Resources":    []map[string]any{{"id": "pp-1", "name": "Default", "passwordExpiresAfter": passExpires}},
			})
		case r.Method == http.MethodPatch && strings.HasSuffix(r.URL.Path, "/admin/v1/PasswordPolicies/pp-1"):
			passExpires = nil
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/admin/v1/PasswordPolicies/pp-1"):
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "pp-1", "name": "Default", "passwordExpiresAfter": passExpires})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/admin/v1/NotificationSettings"):
			_ = json.NewEncoder(w).Encode(map[string]any{
				"totalResults": 1,
				"Resources":    []map[string]any{{"id": "NotificationSettings", "testModeEnabled": true, "testRecipients": recipients}},
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/admin/v1/NotificationSettings/NotificationSettings"):
			var body struct {
				TestRecipients []string `json:"testRecipients"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			recipients = body.TestRecipients
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "NotificationSettings", "testModeEnabled": true, "testRecipients": recipients})
		// Hunt batch mocks
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/availabilityDomains"):
			_, _ = w.Write([]byte(`[{"id":"ad-1","name":"AD-1"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/shapes"):
			_, _ = w.Write([]byte(`[{"shape":"VM.Standard.A1.Flex","isFlexible":true,"ocpuOptions":{"min":1,"max":4},"memoryOptions":{"minInGBs":1,"maxInGBs":24,"minPerOcpuInGBs":1,"maxPerOcpuInGBs":64}}]`))
		// Network delete & single rule mocks
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/vcns/vcn-1"):
			deletedVcn = true
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/subnets/sub-1"):
			deletedSub = true
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			w.Header().Set("etag", "e-1")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id": "sl-1", "displayName": "default-sl",
				"ingressSecurityRules": secIngress,
				"egressSecurityRules":  secEgress,
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			var body struct {
				Ingress []ociclient.IngressSecurityRule `json:"ingressSecurityRules"`
				Egress  []ociclient.EgressSecurityRule  `json:"egressSecurityRules"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			secIngress = body.Ingress
			secEgress = body.Egress
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id": "sl-1", "displayName": "default-sl",
				"ingressSecurityRules": secIngress,
				"egressSecurityRules":  secEgress,
			})
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	// 1. IAM users list & actions
	resp := h.get("/api/accounts/" + acc.ID + "/iam/users?region=ap-tokyo-1")
	expectStatus(t, resp, http.StatusOK)
	usersOut := decode[struct {
		Supported bool          `json:"supported"`
		Items     []iamUserView `json:"items"`
	}](t, resp)
	if !usersOut.Supported || len(usersOut.Items) != 1 {
		t.Fatalf("unexpected iam users: %+v", usersOut)
	}

	resp = h.post("/api/accounts/"+acc.ID+"/iam/users/u-1/action", map[string]any{
		"region": "ap-tokyo-1", "action": "disable",
	})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.post("/api/accounts/"+acc.ID+"/iam/users/u-1/action", map[string]any{
		"region": "ap-tokyo-1", "action": "reset_password",
	})
	expectStatus(t, resp, http.StatusOK)
	resetOut := decode[struct {
		OK                bool   `json:"ok"`
		TemporaryPassword string `json:"temporaryPassword"`
	}](t, resp)
	if !resetOut.OK || len(resetOut.TemporaryPassword) != 20 {
		t.Fatalf("unexpected password reset out: len=%d", len(resetOut.TemporaryPassword))
	}

	// 2. IAM settings GET / PUT
	resp = h.get("/api/accounts/" + acc.ID + "/iam/settings?region=ap-tokyo-1")
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do("PUT", "/api/accounts/"+acc.ID+"/iam/settings", map[string]any{
		"region":                 "ap-tokyo-1",
		"passwordNeverExpires":   true,
		"notificationRecipients": []string{"alert@example.com"},
	}, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	// 3. Batch hunt: 第 1 条合法创建，第 2 条同账号重复冲突、第 3 条缺字段 -> 隔离错误不拖垮整批
	resp = h.post("/api/hunt/batch", map[string]any{
		"items": []map[string]any{
			{
				"accountId":         acc.ID,
				"region":            "ap-tokyo-1",
				"displayName":       "arm-batch-1",
				"shape":             "VM.Standard.A1.Flex",
				"ocpus":             2,
				"memoryInGbs":       12,
				"imageId":           "ocid1.image.oc1..demo",
				"autoCreateNetwork": true,
			},
			{
				"accountId":         acc.ID,
				"region":            "ap-tokyo-1",
				"displayName":       "arm-batch-dup",
				"shape":             "VM.Standard.A1.Flex",
				"ocpus":             2,
				"memoryInGbs":       12,
				"imageId":           "ocid1.image.oc1..demo",
				"autoCreateNetwork": true,
			},
			{
				"accountId": acc.ID,
			},
		},
	})
	expectStatus(t, resp, http.StatusOK)
	batchOut := decode[struct {
		Created []huntTaskDTO    `json:"created"`
		Errors  []batchHuntError `json:"errors"`
	}](t, resp)
	if len(batchOut.Created) != 1 || len(batchOut.Errors) != 2 {
		t.Fatalf("unexpected batch hunt result: created=%d errors=%+v", len(batchOut.Created), batchOut.Errors)
	}

	// 4. Network VCN/Subnet delete & single security list rule add/delete
	resp = h.post("/api/accounts/"+acc.ID+"/security-lists/sl-1/rules", map[string]any{
		"region":    "ap-tokyo-1",
		"direction": "ingress",
		"ingressRule": map[string]any{
			"protocol": "6",
			"source":   "198.51.100.0/24",
		},
	})
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do("DELETE", "/api/accounts/"+acc.ID+"/security-lists/sl-1/rules?region=ap-tokyo-1&direction=ingress&index=1", nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do("DELETE", "/api/accounts/"+acc.ID+"/subnets/sub-1?region=ap-tokyo-1", nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	resp = h.do("DELETE", "/api/accounts/"+acc.ID+"/vcns/vcn-1?region=ap-tokyo-1", nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	if !deletedVcn || !deletedSub {
		t.Fatalf("expected VCN and Subnet deletes to be invoked (vcn=%v sub=%v)", deletedVcn, deletedSub)
	}
}

func TestBatchHuntAutoResolveImageAndExplicitPassthrough(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var (
		mu          sync.Mutex
		imageCalls  int
		returnEmpty bool
	)
	acc1 := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/availabilityDomains"):
			_, _ = w.Write([]byte(`[{"id":"ad-1","name":"AD-1"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/shapes"):
			_, _ = w.Write([]byte(`[{"shape":"VM.Standard.A1.Flex","isFlexible":true,"ocpuOptions":{"min":1,"max":4},"memoryOptions":{"minInGBs":1,"maxInGBs":24,"minPerOcpuInGBs":1,"maxPerOcpuInGBs":64}}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/images"):
			imageCalls++
			if returnEmpty {
				_, _ = w.Write([]byte(`[]`))
				return
			}
			// 首个为 Minimal，第二个为标准 Canonical Ubuntu，验证优先选标准版
			_, _ = w.Write([]byte(`[
				{"id":"ocid1.image.oc1..minimal","displayName":"Canonical-Ubuntu-24.04-Minimal-aarch64","operatingSystem":"Canonical Ubuntu","lifecycleState":"AVAILABLE"},
				{"id":"ocid1.image.oc1..standard","displayName":"Canonical-Ubuntu-24.04-aarch64","operatingSystem":"Canonical Ubuntu","lifecycleState":"AVAILABLE"}
			]`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	// 建第二个账号用于同一批测试显式 imageId 透传
	priv2, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM2 := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(priv2)})
	acc2, err := h.store.CreateAccount(context.Background(), store.NewAccount{
		Alias:           "demo-acct-2",
		Code:            "DM2",
		ColorIndex:      2,
		TenancyOCID:     "ocid1.tenancy.oc1..aaaademo2",
		UserOCID:        "ocid1.user.oc1..aaaademo2",
		Fingerprint:     ociclient.FingerprintOf(&priv2.PublicKey),
		PrivateKeyPEM:   string(keyPEM2),
		DefaultRegion:   "ap-tokyo-1",
		CompartmentOCID: "ocid1.tenancy.oc1..aaaademo2",
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. 第一条留空 imageId（应自动解析为 ocid1.image.oc1..standard），第二条显式传 imageId（应透传且不查 ListImages）
	resp := h.post("/api/hunt/batch", map[string]any{
		"items": []map[string]any{
			{
				"accountId":         acc1.ID,
				"region":            "ap-tokyo-1",
				"displayName":       "arm-auto-img",
				"shape":             "VM.Standard.A1.Flex",
				"ocpus":             2,
				"memoryInGbs":       12,
				"imageId":           "",
				"autoCreateNetwork": true,
			},
			{
				"accountId":         acc2.ID,
				"region":            "ap-tokyo-1",
				"displayName":       "arm-explicit-img",
				"shape":             "VM.Standard.A1.Flex",
				"ocpus":             2,
				"memoryInGbs":       12,
				"imageId":           "ocid1.image.oc1..custom-explicit",
				"autoCreateNetwork": true,
			},
		},
	})
	expectStatus(t, resp, http.StatusOK)
	out := decode[struct {
		Created []huntTaskDTO    `json:"created"`
		Errors  []batchHuntError `json:"errors"`
	}](t, resp)
	if len(out.Created) != 2 || len(out.Errors) != 0 {
		t.Fatalf("expected 2 created and 0 errors, got created=%d errors=%+v", len(out.Created), out.Errors)
	}
	if imageCalls != 1 {
		t.Fatalf("expected ListImages called exactly once (only for empty imageId), got %d", imageCalls)
	}
	stored0, err := h.store.GetHuntTask(context.Background(), out.Created[0].ID)
	if err != nil {
		t.Fatalf("get stored task 0: %v", err)
	}
	spec0, err := huntsvc.DecodeSpec(stored0.Spec)
	if err != nil || spec0.ImageID != "ocid1.image.oc1..standard" {
		t.Fatalf("expected auto-resolved standard Ubuntu image, got spec=%+v err=%v", spec0, err)
	}
	stored1, err := h.store.GetHuntTask(context.Background(), out.Created[1].ID)
	if err != nil {
		t.Fatalf("get stored task 1: %v", err)
	}
	spec1, err := huntsvc.DecodeSpec(stored1.Spec)
	if err != nil || spec1.ImageID != "ocid1.image.oc1..custom-explicit" {
		t.Fatalf("expected explicit image passthrough, got spec=%+v err=%v", spec1, err)
	}

	// 2. 删除 acc1 的任务后模拟区域无兼容镜像：应返回清晰中文 resolve_image_failed 错误
	resp = h.do("DELETE", "/api/hunt/"+out.Created[0].ID, nil, true)
	expectStatus(t, resp, http.StatusOK)
	resp.Body.Close()

	mu.Lock()
	returnEmpty = true
	mu.Unlock()

	resp = h.post("/api/hunt/batch", map[string]any{
		"items": []map[string]any{
			{
				"accountId":         acc1.ID,
				"region":            "ap-tokyo-1",
				"displayName":       "arm-no-img",
				"shape":             "VM.Standard.A1.Flex",
				"ocpus":             2,
				"memoryInGbs":       12,
				"imageId":           "",
				"autoCreateNetwork": true,
			},
		},
	})
	expectStatus(t, resp, http.StatusOK)
	out2 := decode[struct {
		Created []huntTaskDTO    `json:"created"`
		Errors  []batchHuntError `json:"errors"`
	}](t, resp)
	if len(out2.Created) != 0 || len(out2.Errors) != 1 || out2.Errors[0].Code != "resolve_image_failed" {
		t.Fatalf("expected resolve_image_failed error, got created=%d errors=%+v", len(out2.Created), out2.Errors)
	}
}
