package permsvc

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"ocicore/internal/i18n"
	"ocicore/internal/ociclient"
)

// ociFixtureConfig 控制离线 httptest OCI 契约夹具在各接口上的返回行为。
type ociFixtureConfig struct {
	policyStatus  int
	policies      []string
	groupsStatus  int
	nlbStatus     int
	metricsStatus int
	domainsStatus int
}

// newOfflineOCIFixture 创建一个真实 httptest.Server 契约桩，并返回一个将所有 OCI 签名请求
// 路由至本地 httptest.Server 的 *ociclient.Client（100% 离线、确定性、并校验 OCI 签名头）。
func newOfflineOCIFixture(t *testing.T, cfg ociFixtureConfig) *ociclient.Client {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Signature ") {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"NotAuthenticated","message":"missing OCI signature"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")

		writeErr := func(status int, code, msg string) {
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": msg})
		}

		switch r.URL.Path {
		case "/20160918/userGroupMemberships":
			if cfg.groupsStatus >= 400 {
				writeErr(cfg.groupsStatus, "NotAuthorizedOrNotFound", "denied")
				return
			}
			_, _ = w.Write([]byte(`[{"groupId":"ocid1.group.oc1..g1","userId":"ocid1.user.oc1..u1","lifecycleState":"ACTIVE"}]`))
		case "/20160918/groups":
			if cfg.groupsStatus >= 400 {
				writeErr(cfg.groupsStatus, "NotAuthorizedOrNotFound", "denied")
				return
			}
			_, _ = w.Write([]byte(`[{"id":"ocid1.group.oc1..g1","name":"CFOCI-Ops"}]`))
		case "/20160918/policies":
			if cfg.policyStatus >= 400 {
				writeErr(cfg.policyStatus, "NotAuthorizedOrNotFound", "denied")
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{{
				"id":             "ocid1.policy.oc1..p1",
				"compartmentId":  "ocid1.tenancy.oc1..t1",
				"name":           "ops-policy",
				"lifecycleState": "ACTIVE",
				"statements":     cfg.policies,
			}})
		case "/20200501/networkLoadBalancers":
			if cfg.nlbStatus == http.StatusNotFound {
				writeErr(http.StatusNotFound, "NotAuthorizedOrNotFound", "nlb denied")
				return
			}
			if cfg.nlbStatus >= 500 {
				writeErr(cfg.nlbStatus, "InternalError", "nlb transient error")
				return
			}
			_, _ = w.Write([]byte(`{"items":[]}`))
		case "/20180401/metrics/actions/summarizeMetricsData":
			if cfg.metricsStatus == http.StatusNotFound {
				writeErr(http.StatusNotFound, "NotAuthorizedOrNotFound", "metrics denied")
				return
			}
			if cfg.metricsStatus >= 500 {
				writeErr(cfg.metricsStatus, "InternalError", "metrics transient error")
				return
			}
			_, _ = w.Write([]byte(`[]`))
		case "/20160918/domains":
			if cfg.domainsStatus == http.StatusNotFound {
				writeErr(http.StatusNotFound, "NotAuthorizedOrNotFound", "domains denied")
				return
			}
			if cfg.domainsStatus >= 500 {
				writeErr(cfg.domainsStatus, "InternalError", "domains transient error")
				return
			}
			_, _ = w.Write([]byte(`[{"id":"ocid1.domain.oc1..d1","displayName":"Default","type":"DEFAULT","lifecycleState":"ACTIVE"}]`))
		case "/20200107/usage":
			_, _ = w.Write([]byte(`{"items":[]}`))
		case "/20160918/computeCapacityReports":
			_, _ = w.Write([]byte(`{"shapeAvailabilities":[]}`))
		default:
			_, _ = w.Write([]byte(`[]`))
		}
	}))
	t.Cleanup(srv.Close)

	targetURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	creds := &ociclient.Credentials{
		TenancyOCID: "ocid1.tenancy.oc1..t1",
		UserOCID:    "ocid1.user.oc1..u1",
		Fingerprint: ociclient.FingerprintOf(&rsaKey.PublicKey),
		Region:      "ap-singapore-1",
		PrivateKey:  rsaKey,
	}

	baseTransport := srv.Client().Transport
	client, err := ociclient.New(creds,
		ociclient.WithMaxRetries(0),
		ociclient.WithHTTPClient(&http.Client{
			Transport: permRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				cloned := r.Clone(r.Context())
				cloned.URL.Scheme = targetURL.Scheme
				cloned.URL.Host = targetURL.Host
				cloned.Host = r.URL.Host
				return baseTransport.RoundTrip(cloned)
			}),
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func findItem(t *testing.T, report *Report, key string) Item {
	t.Helper()
	for _, it := range report.Items {
		if it.Key == key {
			return it
		}
	}
	t.Fatalf("report missing capability key %q", key)
	return Item{}
}

func TestExtendedPermissionsThreeStatesOverOfflineFixture(t *testing.T) {
	ctx := context.Background()

	t.Run("all_ok_via_policy_and_probes", func(t *testing.T) {
		client := newOfflineOCIFixture(t, ociFixtureConfig{
			policies: []string{
				"Allow group CFOCI-Ops to manage network-load-balancers in tenancy",
				"Allow group CFOCI-Ops to read metrics in tenancy",
				"Allow group CFOCI-Ops to use domains in tenancy",
			},
			nlbStatus:     http.StatusOK,
			metricsStatus: http.StatusOK,
			domainsStatus: http.StatusOK,
		})
		report := Check(ctx, client, "")

		for _, key := range []string{"nlb", "monitoring", "identity_domains"} {
			it := findItem(t, report, key)
			if it.Status != StatusOK {
				t.Errorf("%s status = %s, want ok (item=%+v)", key, it.Status, it)
			}
			labelZH := i18n.Render(i18n.ZH, it.Label)
			descZH := i18n.Render(i18n.ZH, it.Description)
			if labelZH == "" || descZH == "" {
				t.Errorf("%s missing Chinese label/description: label=%q desc=%q", key, labelZH, descZH)
			}
		}
	})

	t.Run("missing_with_copyable_fix_statements", func(t *testing.T) {
		client := newOfflineOCIFixture(t, ociFixtureConfig{
			policies:      []string{}, // 没有任何授权语句
			nlbStatus:     http.StatusNotFound,
			metricsStatus: http.StatusNotFound,
			domainsStatus: http.StatusNotFound,
		})
		report := Check(ctx, client, "")

		wantFix := map[string]string{
			"nlb":              "Allow group CFOCI-Ops to manage network-load-balancers in tenancy",
			"monitoring":       "Allow group CFOCI-Ops to read metrics in tenancy",
			"identity_domains": "Allow group CFOCI-Ops to use domains in tenancy",
		}
		for key, want := range wantFix {
			it := findItem(t, report, key)
			if it.Status != StatusMissing {
				t.Errorf("%s status = %s, want missing (item=%+v)", key, it.Status, it)
			}
			if len(it.Fix) != 1 || it.Fix[0] != want {
				t.Errorf("%s fix = %q, want [%q]", key, it.Fix, want)
			}
		}
	})

	t.Run("inspect_only_policy_flags_missing_write_verbs", func(t *testing.T) {
		client := newOfflineOCIFixture(t, ociFixtureConfig{
			policies: []string{
				"Allow group CFOCI-Ops to inspect network-load-balancers in tenancy",
				"Allow group CFOCI-Ops to inspect domains in tenancy",
			},
			nlbStatus:     http.StatusOK,
			metricsStatus: http.StatusOK,
			domainsStatus: http.StatusOK,
		})
		report := Check(ctx, client, "")

		nlb := findItem(t, report, "nlb")
		if nlb.Status != StatusMissing || len(nlb.Fix) != 1 ||
			nlb.Fix[0] != "Allow group CFOCI-Ops to manage network-load-balancers in tenancy" {
			t.Errorf("nlb with inspect-only should require manage: %+v", nlb)
		}
		idcs := findItem(t, report, "identity_domains")
		if idcs.Status != StatusMissing || len(idcs.Fix) != 1 ||
			idcs.Fix[0] != "Allow group CFOCI-Ops to use domains in tenancy" {
			t.Errorf("identity_domains with inspect-only should require use: %+v", idcs)
		}
		mon := findItem(t, report, "monitoring")
		if mon.Status != StatusOK {
			t.Errorf("monitoring probe 200 should be ok even without explicit metrics policy: %+v", mon)
		}
	})

	t.Run("unknown_when_policy_unreadable_and_probes_transient_or_partial", func(t *testing.T) {
		// 1. 策略不可读 + 探测 503 -> 三项全部 unknown。
		client503 := newOfflineOCIFixture(t, ociFixtureConfig{
			policyStatus:  http.StatusNotFound,
			groupsStatus:  http.StatusNotFound,
			nlbStatus:     http.StatusServiceUnavailable,
			metricsStatus: http.StatusServiceUnavailable,
			domainsStatus: http.StatusServiceUnavailable,
		})
		rep503 := Check(ctx, client503, "")
		for _, key := range []string{"nlb", "monitoring", "identity_domains"} {
			it := findItem(t, rep503, key)
			if it.Status != StatusUnknown {
				t.Errorf("%s status = %s, want unknown on 503 + unreadable policy", key, it.Status)
			}
			if i18n.Render(i18n.ZH, it.Reason) == "" {
				t.Errorf("%s unknown item should include Chinese reason", key)
			}
		}

		// 2. 策略不可读 + 只读探测 200 -> monitoring 只需 read 直接 ok；nlb/identity_domains 需更高写动词则为 unknown (probe_partial)。
		clientPartial := newOfflineOCIFixture(t, ociFixtureConfig{
			policyStatus:  http.StatusNotFound,
			groupsStatus:  http.StatusNotFound,
			nlbStatus:     http.StatusOK,
			metricsStatus: http.StatusOK,
			domainsStatus: http.StatusOK,
		})
		repPartial := Check(ctx, clientPartial, "")
		if got := findItem(t, repPartial, "monitoring").Status; got != StatusOK {
			t.Errorf("monitoring probe 200 = %s, want ok", got)
		}
		for _, key := range []string{"nlb", "identity_domains"} {
			it := findItem(t, repPartial, key)
			if it.Status != StatusUnknown {
				t.Errorf("%s partial probe = %s, want unknown", key, it.Status)
			}
		}

		// 3. 策略不可读 + 探测 404 NotAuthorizedOrNotFound -> 判定 missing 且补全最高所需动词修复语句。
		clientDenied := newOfflineOCIFixture(t, ociFixtureConfig{
			policyStatus:  http.StatusNotFound,
			groupsStatus:  http.StatusNotFound,
			nlbStatus:     http.StatusNotFound,
			metricsStatus: http.StatusNotFound,
			domainsStatus: http.StatusNotFound,
		})
		repDenied := Check(ctx, clientDenied, "")
		if it := findItem(t, repDenied, "nlb"); it.Status != StatusMissing ||
			len(it.Fix) != 1 || it.Fix[0] != "Allow group <group-name> to manage network-load-balancers in tenancy" {
			t.Errorf("nlb denied without policy = %+v", it)
		}
		if it := findItem(t, repDenied, "identity_domains"); it.Status != StatusMissing ||
			len(it.Fix) != 1 || it.Fix[0] != "Allow group <group-name> to use domains in tenancy" {
			t.Errorf("identity_domains denied without policy = %+v", it)
		}
	})
}

func TestCatalogSingleSourceMetadata(t *testing.T) {
	if got := ociclient.Endpoint(ociclient.ServiceNLB, "ap-singapore-1"); got != "https://network-load-balancer-api.ap-singapore-1.oci.oraclecloud.com" {
		t.Fatalf("ServiceNLB endpoint = %q, want https://network-load-balancer-api.ap-singapore-1.oci.oraclecloud.com", got)
	}
	specs := Catalog()
	found := map[string]CapabilitySpec{}
	for _, sp := range specs {
		found[sp.Key] = sp
	}
	for _, key := range []string{"nlb", "monitoring", "identity_domains"} {
		sp, ok := found[key]
		if !ok {
			t.Fatalf("Catalog() missing %q", key)
		}
		if i18n.Render(i18n.ZH, sp.Label) == "" || i18n.Render(i18n.ZH, sp.Description) == "" {
			t.Errorf("Catalog()[%s] missing Chinese label/description: %+v", key, sp)
		}
		if len(sp.RecommendedFix) == 0 {
			t.Errorf("Catalog()[%s] missing RecommendedFix", key)
		}
	}
}
