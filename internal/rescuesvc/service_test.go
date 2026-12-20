package rescuesvc

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"

	"golang.org/x/crypto/ssh"

	"ocicore/internal/ociclient"
)

type rescueRewriteTransport struct {
	target string
	base   http.RoundTripper
}

func (t *rescueRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = "http"
	clone.URL.Host = strings.TrimPrefix(t.target, "http://")
	return t.base.RoundTrip(clone)
}

func newMockRescueClient(t *testing.T, handler http.HandlerFunc) *ociclient.Client {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	c, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: "ocid1.tenancy.oc1..aaaademo1",
		UserOCID:    "ocid1.user.oc1..aaaademo1",
		Fingerprint: ociclient.FingerprintOf(&priv.PublicKey),
		Region:      "ap-tokyo-1",
		PrivateKey:  priv,
	}, ociclient.WithHTTPClient(&http.Client{
		Transport: &rescueRewriteTransport{target: srv.URL, base: srv.Client().Transport},
	}), ociclient.WithMaxRetries(0))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestValidateRequestAndRandomPassword(t *testing.T) {
	// 确认名不匹配必须拦截
	err := ValidateRequest(Request{
		AuthMode:            AuthModeRandomPassword,
		ConfirmInstanceName: "wrong-name",
	}, "prod-vm")
	if !errors.Is(err, ErrConfirmPhraseMismatch) {
		t.Fatalf("expected ErrConfirmPhraseMismatch, got %v", err)
	}

	// ssh_key 模式缺失或非法公钥必须拦截
	err = ValidateRequest(Request{
		AuthMode:            AuthModeSSHKey,
		SSHPublicKey:        "not-a-key",
		ConfirmInstanceName: "prod-vm",
	}, "prod-vm")
	if !errors.Is(err, ErrValidation) {
		t.Fatalf("expected ErrValidation for invalid ssh key, got %v", err)
	}

	// 合法 SSH 公钥放行，且 KeepBackup 缺省为 true
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	validReq := Request{
		AuthMode:            AuthModeSSHKey,
		SSHPublicKey:        strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPub))),
		ConfirmInstanceName: "prod-vm",
	}
	if err := ValidateRequest(validReq, "prod-vm"); err != nil {
		t.Fatalf("valid ssh_key request failed: %v", err)
	}
	if !validReq.KeepBackup() {
		t.Fatal("KeepBackup must default to true when KeepBackupVolume is nil")
	}

	// 高熵随机密码：长度 >= 20、四类字符齐全、每次随机不同且绝非硬编码口令
	p1, err := GenerateRandomPassword(RandomPasswordLength)
	if err != nil {
		t.Fatal(err)
	}
	p2, err := GenerateRandomPassword(RandomPasswordLength)
	if err != nil {
		t.Fatal(err)
	}
	if len(p1) != 20 || p1 == p2 || strings.Contains(strings.ToLower(p1), "ocihelper") {
		t.Fatalf("unexpected generated password properties: len=%d equal=%v", len(p1), p1 == p2)
	}
	var hasU, hasL, hasD, hasS bool
	for _, r := range p1 {
		switch {
		case unicode.IsUpper(r):
			hasU = true
		case unicode.IsLower(r):
			hasL = true
		case unicode.IsDigit(r):
			hasD = true
		default:
			hasS = true
		}
	}
	if !hasU || !hasL || !hasD || !hasS {
		t.Fatalf("password missing character class: upper=%v lower=%v digit=%v sym=%v", hasU, hasL, hasD, hasS)
	}
}

func TestRunNineStepStateMachineRandomPasswordAndKeepBackup(t *testing.T) {
	var (
		mu              sync.Mutex
		trace           []string
		instState       = "RUNNING"
		oldVolDeleted   = false
		backupDeleted   = false
		launchCloudInit string
	)

	client := newMockRescueClient(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instances/inst-1"):
			_, _ = w.Write([]byte(`{"id":"inst-1","displayName":"demo-amd","availabilityDomain":"AD-1","lifecycleState":"` + instState + `"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instances/inst-temp"):
			_, _ = w.Write([]byte(`{"id":"inst-temp","displayName":"rescue-tmp","availabilityDomain":"AD-1","lifecycleState":"RUNNING"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/instances/inst-1"):
			action := r.URL.Query().Get("action")
			trace = append(trace, "action:"+action)
			if action == "STOP" {
				instState = "STOPPED"
			} else if action == "START" {
				instState = "RUNNING"
			}
			_, _ = w.Write([]byte(`{"id":"inst-1","displayName":"demo-amd","lifecycleState":"` + instState + `"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments"):
			if r.URL.Query().Get("instanceId") == "inst-temp" {
				_, _ = w.Write([]byte(`[{"id":"bva-temp","instanceId":"inst-temp","bootVolumeId":"bv-temp","lifecycleState":"ATTACHED"}]`))
				return
			}
			_, _ = w.Write([]byte(`[{"id":"bva-old","instanceId":"inst-1","bootVolumeId":"bv-old","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va-1","instanceId":"inst-1","vnicId":"vnic-1","subnetId":"sub-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-old"):
			if oldVolDeleted {
				_, _ = w.Write([]byte(`{"id":"bv-old","lifecycleState":"TERMINATED"}`))
			} else {
				_, _ = w.Write([]byte(`{"id":"bv-old","lifecycleState":"AVAILABLE"}`))
			}
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups"):
			trace = append(trace, "backup:create")
			_, _ = w.Write([]byte(`{"id":"bvb-1","bootVolumeId":"bv-old","lifecycleState":"CREATING","type":"FULL"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups/bvb-1"):
			_, _ = w.Write([]byte(`{"id":"bvb-1","bootVolumeId":"bv-old","lifecycleState":"AVAILABLE","type":"FULL"}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups/bvb-1"):
			backupDeleted = true
			trace = append(trace, "backup:delete")
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments/bva-old"):
			trace = append(trace, "boot:detach")
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-old"):
			oldVolDeleted = true
			trace = append(trace, "boot:delete")
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/images"):
			_, _ = w.Write([]byte(`[{"id":"img-ubuntu","operatingSystem":"Canonical Ubuntu","lifecycleState":"AVAILABLE"}]`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/instances"):
			trace = append(trace, "temp:launch")
			var req ociclient.LaunchInstanceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			if raw, err := base64.StdEncoding.DecodeString(req.Metadata["user_data"]); err == nil {
				launchCloudInit = string(raw)
			}
			_, _ = w.Write([]byte(`{"id":"inst-temp","displayName":"rescue-tmp","availabilityDomain":"AD-1","lifecycleState":"PROVISIONING"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumes"):
			trace = append(trace, "boot:clone")
			_, _ = w.Write([]byte(`{"id":"bv-cloned-47g","lifecycleState":"AVAILABLE","sizeInGBs":47}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-cloned-47g"):
			_, _ = w.Write([]byte(`{"id":"bv-cloned-47g","lifecycleState":"AVAILABLE","sizeInGBs":47}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments"):
			trace = append(trace, "boot:attach")
			_, _ = w.Write([]byte(`{"id":"bva-new","instanceId":"inst-1","bootVolumeId":"bv-cloned-47g","lifecycleState":"ATTACHED"}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/instances/inst-temp"):
			trace = append(trace, "temp:terminate")
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	res, err := Run(context.Background(), client, Options{
		Region:     "ap-tokyo-1",
		InstanceID: "inst-1",
		Request: Request{
			Region:              "ap-tokyo-1",
			AuthMode:            AuthModeRandomPassword,
			ConfirmInstanceName: "demo-amd",
			// KeepBackupVolume 留空，默认必须保留备份
		},
		PollInterval: time.Millisecond,
		InitWait:     time.Millisecond,
	}, nil)
	if err != nil {
		t.Fatalf("9-step auto rescue failed: %v", err)
	}

	wantOrder := []string{
		"action:STOP",
		"backup:create",
		"boot:detach",
		"boot:delete",
		"temp:launch",
		"boot:clone",
		"boot:attach",
		"temp:terminate",
		"action:START",
	}
	if strings.Join(trace, ",") != strings.Join(wantOrder, ",") {
		t.Fatalf("step trace mismatch:\ngot:  %v\nwant: %v", trace, wantOrder)
	}
	if !res.BackupKept || backupDeleted {
		t.Fatalf("expected backup to be preserved by default (backupKept=%v deleted=%v)", res.BackupKept, backupDeleted)
	}
	if len(res.GeneratedPassword) != 20 {
		t.Fatalf("expected 20-char generated password, got len=%d", len(res.GeneratedPassword))
	}
	if !strings.Contains(launchCloudInit, res.GeneratedPassword) {
		t.Fatal("cloud-init user_data did not receive generated random password")
	}
	// 严格断言：明文密码绝不出现在步骤文本中！
	for _, s := range res.Steps {
		if strings.Contains(s, res.GeneratedPassword) {
			t.Fatalf("plaintext password leaked into job step: %q", s)
		}
	}
}

func TestRunFailureAfterBackupIncludesRollbackGuidance(t *testing.T) {
	client := newMockRescueClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/instances/inst-1"):
			_, _ = w.Write([]byte(`{"id":"inst-1","displayName":"demo-amd","availabilityDomain":"AD-1","lifecycleState":"STOPPED"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments"):
			_, _ = w.Write([]byte(`[{"id":"bva-old","instanceId":"inst-1","bootVolumeId":"bv-old","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va-1","instanceId":"inst-1","vnicId":"vnic-1","subnetId":"sub-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/bootVolumes/bv-old"):
			_, _ = w.Write([]byte(`{"id":"bv-old","lifecycleState":"AVAILABLE"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/bootVolumeBackups"):
			_, _ = w.Write([]byte(`{"id":"bvb-safe-99","bootVolumeId":"bv-old","lifecycleState":"AVAILABLE","type":"FULL"}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/bootVolumeAttachments/bva-old"):
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":"InternalError","message":"detach failed"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	_, err := Run(context.Background(), client, Options{
		Region:     "ap-tokyo-1",
		InstanceID: "inst-1",
		Request: Request{
			Region:              "ap-tokyo-1",
			AuthMode:            AuthModeRandomPassword,
			ConfirmInstanceName: "demo-amd",
		},
		PollInterval: time.Millisecond,
		InitWait:     time.Millisecond,
	}, nil)
	if err == nil {
		t.Fatal("expected failure when detach fails")
	}
	if !strings.Contains(err.Error(), "bvb-safe-99") || !strings.Contains(err.Error(), "失败回滚指引") {
		t.Fatalf("expected rollback guidance with backup ID in error, got: %v", err)
	}
}
