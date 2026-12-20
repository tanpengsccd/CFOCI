package nlbsvc

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ocicore/internal/ociclient"
)

type nlbRewriteTransport struct {
	target string
	base   http.RoundTripper
}

func (t *nlbRewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.URL.Scheme = "http"
	clone.URL.Host = strings.TrimPrefix(t.target, "http://")
	return t.base.RoundTrip(clone)
}

func newMockNLBClient(t *testing.T, handler http.HandlerFunc) *ociclient.Client {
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
		Transport: &nlbRewriteTransport{target: srv.URL, base: srv.Client().Transport},
	}), ociclient.WithMaxRetries(0))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestInspectAndFreeQuotaExceeded(t *testing.T) {
	client := newMockNLBClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","subnetId":"sub-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnics/vnic-1"):
			_, _ = w.Write([]byte(`{"id":"vnic-1","subnetId":"sub-1","privateIp":"10.0.0.5","isPrimary":true}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers"):
			_, _ = w.Write([]byte(`{"items":[{"id":"nlb-other","displayName":"other","lifecycleState":"ACTIVE","backendSets":{"bs":{"backends":[{"targetId":"inst-other","ipAddress":"10.0.0.99"}]}}}]}`))
		default:
			http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
		}
	})

	st, err := Inspect(context.Background(), client, "ocid1.tenancy.oc1..demo", "ap-tokyo-1", "inst-1")
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if st.Enabled || st.ExistingNLBCount != 1 || st.FreeQuotaAvailable {
		t.Fatalf("unexpected inspect status: %+v", st)
	}
	if err := CheckQuotaForEnable(st, false); !errors.Is(err, ErrFreeQuotaExceeded) {
		t.Fatalf("expected ErrFreeQuotaExceeded, got %v", err)
	}
	if err := CheckQuotaForEnable(st, true); err != nil {
		t.Fatalf("expected allowPaidFallback=true to pass, got %v", err)
	}

	_, err = Enable(context.Background(), client, EnableOptions{
		Region:            "ap-tokyo-1",
		InstanceID:        "inst-1",
		AllowPaidFallback: false,
		PollInterval:      time.Millisecond,
	}, nil)
	if !errors.Is(err, ErrFreeQuotaExceeded) {
		t.Fatalf("Enable should block with ErrFreeQuotaExceeded, got %v", err)
	}
}

func TestEnableAndDisableFlow(t *testing.T) {
	var (
		createdReq     ociclient.CreateNetworkLoadBalancerRequest
		secListUpdated atomic.Bool
		deletedNLB     atomic.Bool
	)
	client := newMockNLBClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			_, _ = w.Write([]byte(`[{"id":"va1","instanceId":"inst-1","vnicId":"vnic-1","subnetId":"sub-1","lifecycleState":"ATTACHED"}]`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/vnics/vnic-1"):
			_, _ = w.Write([]byte(`{"id":"vnic-1","subnetId":"sub-1","privateIp":"10.0.0.5","isPrimary":true}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers"):
			_, _ = w.Write([]byte(`{"items":[]}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers"):
			_ = json.NewDecoder(r.Body).Decode(&createdReq)
			w.Header().Set("opc-work-request-id", "wr-create-1")
			_, _ = w.Write([]byte(`{"id":"nlb-new-1","displayName":"nlb-500m-amd","lifecycleState":"CREATING"}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/workRequests/wr-create-1"):
			_, _ = w.Write([]byte(`{"id":"wr-create-1","status":"SUCCEEDED","resources":[{"identifier":"nlb-new-1"}]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers/nlb-new-1"):
			_, _ = w.Write([]byte(`{"id":"nlb-new-1","displayName":"nlb-500m-amd","lifecycleState":"ACTIVE","ipAddresses":[{"ipAddress":"198.51.100.77","isPublic":true}]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/subnets/sub-1"):
			_, _ = w.Write([]byte(`{"id":"sub-1","securityListIds":["sl-1"]}`))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			w.Header().Set("etag", "etag-1")
			_, _ = w.Write([]byte(`{"id":"sl-1","ingressSecurityRules":[],"egressSecurityRules":[{"protocol":"all","destination":"0.0.0.0/0"}]}`))
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			secListUpdated.Store(true)
			_, _ = w.Write([]byte(`{"id":"sl-1","ingressSecurityRules":[{"protocol":"all","source":"0.0.0.0/0"}],"egressSecurityRules":[{"protocol":"all","destination":"0.0.0.0/0"}]}`))
		case r.Method == http.MethodDelete && strings.HasSuffix(r.URL.Path, "/networkLoadBalancers/nlb-new-1"):
			deletedNLB.Store(true)
			w.Header().Set("opc-work-request-id", "wr-del-1")
			w.WriteHeader(http.StatusAccepted)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/workRequests/wr-del-1"):
			_, _ = w.Write([]byte(`{"id":"wr-del-1","status":"SUCCEEDED"}`))
		default:
			http.Error(w, "unexpected "+r.Method+" "+r.URL.Path, http.StatusNotFound)
		}
	})

	res, err := Enable(context.Background(), client, EnableOptions{
		Region:       "ap-tokyo-1",
		InstanceID:   "inst-1",
		InstanceName: "amd-free",
		SSHPort:      2222,
		PollInterval: time.Millisecond,
	}, nil)
	if err != nil {
		t.Fatalf("Enable: %v", err)
	}
	if createdReq.IsPrivate {
		t.Fatal("NLB must be public (isPrivate=false)")
	}
	l := createdReq.Listeners["listener_all"]
	if l.Protocol != "TCP_AND_UDP" || l.Port != 0 {
		t.Fatalf("unexpected listener: %+v", l)
	}
	bs := createdReq.BackendSets["backend_set_all"]
	if bs.Policy != "TWO_TUPLE" || bs.HealthChecker == nil || bs.HealthChecker.Port != 2222 || len(bs.Backends) != 1 || bs.Backends[0].IPAddress != "10.0.0.5" {
		t.Fatalf("unexpected backend set: %+v", bs)
	}
	if res.PublicIP != "198.51.100.77" || !secListUpdated.Load() {
		t.Fatalf("unexpected enable result: %+v secListUpdated=%v", res, secListUpdated.Load())
	}

	if _, err := Disable(context.Background(), client, "ap-tokyo-1", "nlb-new-1", time.Millisecond, nil); err != nil {
		t.Fatalf("Disable: %v", err)
	}
	if !deletedNLB.Load() {
		t.Fatal("expected DELETE NLB to be invoked")
	}
}
