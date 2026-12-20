package nlbsvc

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ocicore/internal/ociclient"
)

// TestRealOCIWave2ReadOnlySmoke 是默认跳过的 Wave 2 真实 OCI 账号纯只读烟测。
//
// 仅当显式设置 CFOCI_REAL_OCI_CONFIG（例如 ~/.oci/config）时执行；
// 严格只调用只读接口（ListInstances、nlbsvc.Inspect/ListNetworkLoadBalancers、ListDomains、ListIDCSUsers），
// 严禁执行任何写操作，且严禁在日志中输出真实 OCID、密钥、邮箱、用户名、租户名或公网 IP。
func TestRealOCIWave2ReadOnlySmoke(t *testing.T) {
	cfgPath := strings.TrimSpace(os.Getenv("CFOCI_REAL_OCI_CONFIG"))
	if cfgPath == "" {
		t.Skip("CFOCI_REAL_OCI_CONFIG not set; skipping real read-only Wave 2 OCI smoke test")
	}

	raw, err := os.ReadFile(expandHomePathW2(cfgPath))
	if err != nil {
		t.Fatalf("read OCI config failed: %v", err)
	}
	profiles := ociclient.ParseConfigFile(string(raw))
	var chosen *ociclient.ConfigProfile
	for i := range profiles {
		if strings.EqualFold(profiles[i].Name, "DEFAULT") && profiles[i].Complete() {
			chosen = &profiles[i]
			break
		}
	}
	if chosen == nil {
		for i := range profiles {
			if profiles[i].Complete() {
				chosen = &profiles[i]
				break
			}
		}
	}
	if chosen == nil || strings.TrimSpace(chosen.KeyFile) == "" {
		t.Fatal("no complete OCI profile with key_file found")
	}

	keyPath := expandHomePathW2(chosen.KeyFile)
	if !filepath.IsAbs(keyPath) {
		keyPath = filepath.Join(filepath.Dir(expandHomePathW2(cfgPath)), keyPath)
	}
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal("read private key failed (path redacted)")
	}
	privKey, err := ociclient.ParsePrivateKey(keyPEM)
	if err != nil {
		t.Fatal("parse private key failed")
	}

	client, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: chosen.Tenancy,
		UserOCID:    chosen.User,
		Fingerprint: chosen.Fingerprint,
		Region:      chosen.Region,
		PrivateKey:  privKey,
	})
	if err != nil {
		t.Fatal("build OCI client failed")
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// 1. 只读查询 NLB 列表 & 若存在实例则执行 nlbsvc.Inspect 只读查询
	nlbs, nlbErr := client.ListNetworkLoadBalancers(ctx, chosen.Region, chosen.Tenancy)
	if nlbErr != nil {
		t.Fatalf("ListNetworkLoadBalancers read-only failed: %s", redactOCIErr(nlbErr))
	}

	insts, instErr := client.ListInstances(ctx, ociclient.ListInstancesOptions{
		CompartmentID: chosen.Tenancy,
		Region:        chosen.Region,
		Limit:         10,
	})
	if instErr != nil {
		t.Fatalf("ListInstances read-only failed: %s", redactOCIErr(instErr))
	}

	inspectSummary := "no_active_instance"
	for _, inst := range insts {
		if inst.LifecycleState == ociclient.LifecycleTerminated || inst.LifecycleState == ociclient.LifecycleTerminating {
			continue
		}
		st, err := Inspect(ctx, client, chosen.Tenancy, chosen.Region, inst.ID)
		if err != nil {
			t.Fatalf("nlbsvc.Inspect read-only failed: %s", redactOCIErr(err))
		}
		inspectSummary = fmt.Sprintf("enabled=%v existingNlb=%d freeQuota=%v", st.Enabled, st.ExistingNLBCount, st.FreeQuotaAvailable)
		break
	}

	// 2. 只读查询 IDCS 身份域及用户列表（仅输出计数，不打印任何用户名/邮箱/OCID）
	domains, domErr := client.ListDomains(ctx, chosen.Region, chosen.Tenancy)
	iamSummary := "no_identity_domain"
	if domErr != nil {
		iamSummary = "domains_probe_err=" + redactOCIErr(domErr)
	} else if len(domains) > 0 {
		chosenDom := domains[0]
		for _, d := range domains {
			if d.IsDefault() {
				chosenDom = d
				break
			}
		}
		if chosenDom.Endpoint() != "" {
			users, uErr := client.ListIDCSUsers(ctx, chosenDom.Endpoint())
			if uErr != nil {
				iamSummary = "idcs_users_err=" + redactOCIErr(uErr)
			} else {
				iamSummary = fmt.Sprintf("domains=%d idcsUsers=%d", len(domains), len(users))
			}
		}
	}

	t.Logf("Wave 2 真实账号只读烟测完成（区域 %s）：nlbCount=%d inspect=[%s] iam=[%s]",
		chosen.Region, len(nlbs), inspectSummary, iamSummary)
}

func expandHomePathW2(p string) string {
	p = strings.TrimSpace(p)
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func redactOCIErr(err error) string {
	if apiErr, ok := ociclient.AsAPIError(err); ok {
		return fmt.Sprintf("HTTP %d code=%s class=%v", apiErr.StatusCode, apiErr.Code, apiErr.Class)
	}
	return "network_or_client_error"
}
