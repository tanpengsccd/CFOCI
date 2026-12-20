package permsvc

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

// TestRealOCIReadOnlySmoke 是默认跳过的真实 OCI 账号纯只读连通与权限体检烟测。
//
// 仅当显式设置环境变量 CFOCI_REAL_OCI_CONFIG（例如 ~/.oci/config）时执行，
// 严格只调用只读接口（GetTenancy / ListRegionSubscriptions / ListInstances / permsvc.Check），
// 且严禁在日志中输出任何真实 OCID、指纹、私钥、密钥路径、邮箱、租户名或公网 IP。
func TestRealOCIReadOnlySmoke(t *testing.T) {
	cfgPath := strings.TrimSpace(os.Getenv("CFOCI_REAL_OCI_CONFIG"))
	if cfgPath == "" {
		t.Skip("CFOCI_REAL_OCI_CONFIG not set; skipping real read-only OCI smoke test")
	}

	raw, err := os.ReadFile(expandHomePath(cfgPath))
	if err != nil {
		t.Fatalf("read OCI config failed: %v", err)
	}
	profiles := ociclient.ParseConfigFile(string(raw))
	if len(profiles) == 0 {
		t.Fatal("OCI config contains no profiles")
	}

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
	if chosen == nil {
		t.Fatal("no complete OCI profile found in config")
	}
	if strings.TrimSpace(chosen.KeyFile) == "" {
		t.Fatal("selected OCI profile is missing key_file")
	}

	keyPath := expandHomePath(chosen.KeyFile)
	if !filepath.IsAbs(keyPath) {
		keyPath = filepath.Join(filepath.Dir(expandHomePath(cfgPath)), keyPath)
	}
	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read private key file failed (path redacted)")
	}
	privKey, err := ociclient.ParsePrivateKey(keyPEM)
	if err != nil {
		t.Fatalf("parse private key failed")
	}

	client, err := ociclient.New(&ociclient.Credentials{
		TenancyOCID: chosen.Tenancy,
		UserOCID:    chosen.User,
		Fingerprint: chosen.Fingerprint,
		Region:      chosen.Region,
		PrivateKey:  privKey,
	})
	if err != nil {
		t.Fatalf("build OCI client failed (credentials redacted)")
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// 1. 只读校验租户连通性（不打印租户名/OCID）。
	tenancy, err := client.GetTenancy(ctx)
	if err != nil {
		t.Fatalf("GetTenancy read-only probe failed (status/code redacted if sensitive): %v", sanitizeOCIError(err))
	}
	if tenancy == nil || tenancy.ID == "" {
		t.Fatal("GetTenancy returned empty result")
	}

	// 2. 只读拉取已订阅区域数。
	regions, err := client.ListRegionSubscriptions(ctx)
	if err != nil {
		t.Fatalf("ListRegionSubscriptions failed: %v", sanitizeOCIError(err))
	}

	// 3. 只读拉取实例数量（仅取摘要，绝不打印实例名或 IP）。
	instances, err := client.ListInstances(ctx, ociclient.ListInstancesOptions{
		CompartmentID: chosen.Tenancy,
		Region:        chosen.Region,
		Limit:         50,
	})
	if err != nil {
		t.Fatalf("ListInstances read-only probe failed: %v", sanitizeOCIError(err))
	}

	// 4. 执行 permsvc 完整只读权限体检（包含 nlb / monitoring / identity_domains）。
	report := Check(ctx, client, "")
	if report == nil || len(report.Items) == 0 {
		t.Fatal("permsvc.Check returned empty report")
	}

	nlbStatus := findItem(t, report, "nlb").Status
	monStatus := findItem(t, report, "monitoring").Status
	idcsStatus := findItem(t, report, "identity_domains").Status

	// 仅输出严格脱敏后的统计摘要。
	t.Logf("区域 %s 只读连通成功：检测到 %d 个订阅区域、%d 个实例；权限体检 %d/%d 项可用（missing=%d, unknown=%d, policy=%s；nlb=%s, monitoring=%s, identity_domains=%s）",
		chosen.Region,
		len(regions),
		len(instances),
		report.Summary.OK,
		len(report.Items),
		report.Summary.Missing,
		report.Summary.Unknown,
		report.Policy,
		nlbStatus,
		monStatus,
		idcsStatus,
	)
}

func expandHomePath(p string) string {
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

// sanitizeOCIError 剥离可能夹带 OCID/URL 的错误详情，仅保留 HTTP 状态码与错误码。
func sanitizeOCIError(err error) string {
	if apiErr, ok := ociclient.AsAPIError(err); ok {
		return fmt.Sprintf("HTTP %d code=%s class=%v", apiErr.StatusCode, apiErr.Code, apiErr.Class)
	}
	return "network_or_client_error"
}
