package httpapi

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"ocicore/internal/i18n"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// 列表与保存接口共用这份标注。保存接口以前回的是原始对象，前端拿它覆盖
// 本地数据后警示全部消失——刚加上的危险规则反而不显示红色。
func TestAnnotateSecurityList(t *testing.T) {
	list := ociclient.SecurityList{
		ID: "ocid1.securitylist.oc1..x",
		IngressSecurityRules: []ociclient.IngressSecurityRule{
			{Protocol: "6", Source: "0.0.0.0/0",
				TCPOptions: &ociclient.TCPOptions{DestinationPortRange: &ociclient.PortRange{Min: 22, Max: 22}}},
			{Protocol: "6", Source: "0.0.0.0/0",
				TCPOptions: &ociclient.TCPOptions{DestinationPortRange: &ociclient.PortRange{Min: 1, Max: 65535}}},
			{Protocol: "all", Source: "10.0.0.0/8"},
			{Protocol: "17", Source: "::/0"},
		},
	}

	a := annotateSecurityList(list)
	if len(a.AllowAllRules) != 2 || a.AllowAllRules[0] != 1 || a.AllowAllRules[1] != 3 {
		t.Errorf("AllowAllRules = %v，期望 [1 3]", a.AllowAllRules)
	}
	if !a.NoEgress {
		t.Error("没有出站规则时 NoEgress 应为 true")
	}

	// 前端按这几个字段名读，嵌入的 SecurityList 字段也必须平铺在同一层。
	raw, err := json.Marshal(a)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "ingressSecurityRules", "allowAllRules", "noEgress"} {
		if _, ok := got[key]; !ok {
			t.Errorf("JSON 缺少字段 %q：%s", key, raw)
		}
	}

	list.EgressSecurityRules = []ociclient.EgressSecurityRule{{Protocol: "all", Destination: "0.0.0.0/0"}}
	if annotateSecurityList(list).NoEgress {
		t.Error("有出站规则时 NoEgress 应为 false")
	}
}

// 网卡 OCID 来自客户端：只认挂在这台实例上、且还是 ATTACHED 的网卡，
// 否则凭一个 OCID 就能去改同账号里别的机器的公网 IP 或 IPv6。
func TestFindInstanceVnicChecksOwnership(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/vnicAttachments"):
			if r.URL.Query().Get("instanceId") != "i-1" {
				t.Errorf("应按实例过滤网卡，查询参数 instanceId = %q", r.URL.Query().Get("instanceId"))
			}
			_, _ = w.Write([]byte(`[
				{"vnicId":"vnic-mine","instanceId":"i-1","lifecycleState":"ATTACHED"},
				{"vnicId":"vnic-gone","instanceId":"i-1","lifecycleState":"DETACHED"}]`))
		case strings.HasSuffix(r.URL.Path, "/vnics/vnic-mine"):
			_, _ = w.Write([]byte(`{"id":"vnic-mine","subnetId":"sn-1","isPrimary":false,"displayName":"eth1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	target, _ := url.Parse(srv.URL)
	client, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: "ocid1.tenancy.oc1..t", UserOCID: "ocid1.user.oc1..u",
		Fingerprint: ociclient.FingerprintOf(&key.PublicKey), Region: "ap-tokyo-1", PrivateKey: key,
	}, ociclient.WithHTTPClient(&http.Client{Transport: rewriteTransport{target}}))
	if err != nil {
		t.Fatal(err)
	}
	inst := &store.Instance{ID: "i-1", Region: "ap-tokyo-1"}

	vnic, err := findInstanceVnic(t.Context(), client, inst, "c", "vnic-mine")
	if err != nil || vnic == nil || vnic.SubnetID != "sn-1" {
		t.Fatalf("自己的网卡应能取到，得到 %+v, %v", vnic, err)
	}
	if got := i18n.Render(i18n.ZH, vnicLabel(vnic)); got != "附属网卡 eth1" {
		t.Errorf("vnicLabel = %q，期望 附属网卡 eth1", got)
	}
	for _, id := range []string{"vnic-gone", "vnic-of-another-instance"} {
		if _, err := findInstanceVnic(t.Context(), client, inst, "c", id); err == nil {
			t.Errorf("%s 不该被当成这台实例的网卡", id)
		}
	}
}

// 开通 IPv6 失败时给用户看的文字：保留是哪一步出的错，OCI 错误压成「代码 · 说明」。
func TestIPv6ErrText(t *testing.T) {
	apiErr := &ociclient.APIError{StatusCode: 400, Code: "InvalidParameter",
		Message: "ipv6CidrBlock overlaps", Class: ociclient.ClassBadRequest}
	err := fmt.Errorf("为子网分配 IPv6 前缀 2603:c020::/64 失败: %w", apiErr)

	got := ipv6ErrText(err)
	want := "为子网分配 IPv6 前缀 2603:c020::/64 失败: InvalidParameter · ipv6CidrBlock overlaps"
	if got != want {
		t.Errorf("得到 %q\n期望 %q", got, want)
	}
	if plain := ipv6ErrText(errors.New("等待子网的 IPv6 前缀生效超时")); plain != "等待子网的 IPv6 前缀生效超时" {
		t.Errorf("非 OCI 错误应原样返回，得到 %q", plain)
	}
}

func TestSecurityListRulesDryRunValidationAndWarnings(t *testing.T) {
	h := newHarness(t)
	h.setupAndLogin()

	var putCalls int
	acc := attachMockOCI(t, h, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			w.Header().Set("ETag", "etag-v1")
			_, _ = w.Write([]byte(`{
				"id":"sl-1",
				"displayName":"Default Security List",
				"lifecycleState":"AVAILABLE",
				"ingressSecurityRules":[
					{"protocol":"6","source":"0.0.0.0/0","tcpOptions":{"destinationPortRange":{"min":22,"max":22}}}
				],
				"egressSecurityRules":[
					{"protocol":"all","destination":"0.0.0.0/0"}
				]
			}`))
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/securityLists/sl-1"):
			putCalls++
			http.Error(w, "unexpected write during dry_run", http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	})

	// 1. 合法新增规则 dry_run=true（查询参数）返回 200 且零上游写调用。
	resp := h.post("/api/accounts/"+acc.ID+"/security-lists/sl-1/rules?dry_run=true", map[string]any{
		"region":    "ap-tokyo-1",
		"direction": "ingress",
		"ingressRule": map[string]any{
			"protocol": "6",
			"source":   "198.51.100.0/24",
			"tcpOptions": map[string]any{
				"destinationPortRange": map[string]any{"min": 443, "max": 443},
			},
		},
	})
	expectStatus(t, resp, http.StatusOK)
	addOK := decode[securityRuleDryRunResult](t, resp)
	if !addOK.DryRun || !addOK.Valid || len(addOK.Warnings) != 0 || addOK.IngressCount != 2 || addOK.Summary == "" {
		t.Fatalf("unexpected valid add dry_run result: %+v", addOK)
	}

	// 2. 请求体 dryRun: true 放行全网端口时给出高风险告警，不拦截且不写上游。
	resp = h.post("/api/accounts/"+acc.ID+"/security-lists/sl-1/rules", map[string]any{
		"region":    "ap-tokyo-1",
		"direction": "ingress",
		"dryRun":    true,
		"ingressRule": map[string]any{
			"protocol": "all",
			"source":   "0.0.0.0/0",
		},
	})
	expectStatus(t, resp, http.StatusOK)
	addWarn := decode[securityRuleDryRunResult](t, resp)
	if !addWarn.DryRun || !addWarn.Valid || len(addWarn.Warnings) == 0 || addWarn.Warnings[0].Code != "public_allow_all" {
		t.Fatalf("expected public_allow_all warning on dryRun, got: %+v", addWarn)
	}

	// 3. 非法 CIDR / 协议 / 端口区间 / 协议选项错配均返回 422。
	invalidCases := []struct {
		name     string
		body     map[string]any
		wantCode string
	}{
		{
			name: "invalid_cidr",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "ingress",
				"ingressRule": map[string]any{
					"protocol": "6",
					"source":   "198.51.100.999/24",
				},
			},
			wantCode: "invalid_cidr",
		},
		{
			name: "invalid_cidr_missing_prefix",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "egress",
				"egressRule": map[string]any{
					"protocol":    "all",
					"destination": "198.51.100.10",
				},
			},
			wantCode: "invalid_cidr",
		},
		{
			name: "invalid_protocol",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "ingress",
				"ingressRule": map[string]any{
					"protocol": "tcp-invalid",
					"source":   "198.51.100.0/24",
				},
			},
			wantCode: "invalid_protocol",
		},
		{
			name: "invalid_port_range_inverted",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "ingress",
				"ingressRule": map[string]any{
					"protocol": "6",
					"source":   "198.51.100.0/24",
					"tcpOptions": map[string]any{
						"destinationPortRange": map[string]any{"min": 443, "max": 80},
					},
				},
			},
			wantCode: "invalid_port_range",
		},
		{
			name: "invalid_port_range_overflow",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "ingress",
				"ingressRule": map[string]any{
					"protocol": "17",
					"source":   "198.51.100.0/24",
					"udpOptions": map[string]any{
						"destinationPortRange": map[string]any{"min": 1, "max": 70000},
					},
				},
			},
			wantCode: "invalid_port_range",
		},
		{
			name: "invalid_protocol_options_mismatch",
			body: map[string]any{
				"region":    "ap-tokyo-1",
				"direction": "ingress",
				"ingressRule": map[string]any{
					"protocol": "17",
					"source":   "198.51.100.0/24",
					"tcpOptions": map[string]any{
						"destinationPortRange": map[string]any{"min": 80, "max": 80},
					},
				},
			},
			wantCode: "invalid_protocol_options",
		},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			r := h.post("/api/accounts/"+acc.ID+"/security-lists/sl-1/rules?dry_run=true", tc.body)
			expectStatus(t, r, http.StatusUnprocessableEntity)
			errBody := decode[struct {
				Code string `json:"code"`
			}](t, r)
			if errBody.Code != tc.wantCode {
				t.Fatalf("%s: code = %q, want %q", tc.name, errBody.Code, tc.wantCode)
			}
		})
	}

	// 4. DELETE dry_run=true：删除最后一条且包含 SSH 22 的入站规则，命中 delete_ssh_rule + last_ingress_rule。
	resp = h.do(http.MethodDelete, "/api/accounts/"+acc.ID+"/security-lists/sl-1/rules?region=ap-tokyo-1&direction=ingress&index=0&dry_run=true", nil, true)
	expectStatus(t, resp, http.StatusOK)
	delIngress := decode[securityRuleDryRunResult](t, resp)
	if !delIngress.DryRun || !delIngress.Valid || delIngress.IngressCount != 0 {
		t.Fatalf("unexpected delete ingress dry_run result: %+v", delIngress)
	}
	warnCodes := map[string]bool{}
	for _, w := range delIngress.Warnings {
		warnCodes[w.Code] = true
	}
	if !warnCodes["delete_ssh_rule"] || !warnCodes["last_ingress_rule"] {
		t.Fatalf("expected delete_ssh_rule and last_ingress_rule warnings, got: %+v", delIngress.Warnings)
	}

	// 5. DELETE dryRun: true（JSON 请求体）：删除最后一条出站规则，命中 last_egress_rule。
	resp = h.do(http.MethodDelete, "/api/accounts/"+acc.ID+"/security-lists/sl-1/rules", map[string]any{
		"region":    "ap-tokyo-1",
		"direction": "egress",
		"index":     0,
		"dryRun":    true,
	}, true)
	expectStatus(t, resp, http.StatusOK)
	delEgress := decode[securityRuleDryRunResult](t, resp)
	if !delEgress.DryRun || !delEgress.Valid || delEgress.EgressCount != 0 || len(delEgress.Warnings) != 1 || delEgress.Warnings[0].Code != "last_egress_rule" {
		t.Fatalf("expected last_egress_rule warning, got: %+v", delEgress)
	}

	// 6. DELETE 越界下标返回 422。
	resp = h.do(http.MethodDelete, "/api/accounts/"+acc.ID+"/security-lists/sl-1/rules?region=ap-tokyo-1&direction=ingress&index=9&dry_run=true", nil, true)
	expectStatus(t, resp, http.StatusUnprocessableEntity)
	resp.Body.Close()

	// 7. 全程零上游写调用。
	if putCalls != 0 {
		t.Fatalf("dry_run must not trigger upstream OCI writes, got %d PUT calls", putCalls)
	}
}
