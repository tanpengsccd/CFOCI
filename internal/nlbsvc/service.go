// Package nlbsvc 封装免费 AMD 500Mbps 解锁（Network Load Balancer）的状态探测、
// 免费配额预检以及一键开启/关闭编排逻辑。
package nlbsvc

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/jobsvc"
	"ocicore/internal/ociclient"
)

const (
	DefaultSSHPort      = 22
	defaultPollInterval = 3 * time.Second
	defaultWaitTimeout  = 5 * time.Minute
)

// ErrFreeQuotaExceeded 表示当前区域免费 NLB 配额（1 个）已被占用，继续创建可能产生费用。
var ErrFreeQuotaExceeded = errors.New("当前区域免费 NLB 配额（1 个）已占用，继续创建可能产生费用")

// ActiveNLB 是与当前实例关联的活跃 NLB 摘要。
type ActiveNLB struct {
	ID             string                   `json:"id"`
	DisplayName    string                   `json:"displayName"`
	IPAddresses    []ociclient.NLBIPAddress `json:"ipAddresses"`
	LifecycleState string                   `json:"lifecycleState"`
}

// Status 是实例 500Mbps 解锁状态与区域免费 NLB 配额检查结果。
type Status struct {
	Enabled            bool       `json:"enabled"`
	ExistingNLBCount   int        `json:"existingNlbCount"`
	FreeQuotaAvailable bool       `json:"freeQuotaAvailable"`
	ActiveNLB          *ActiveNLB `json:"activeNlb,omitempty"`
	InstancePrivateIP  string     `json:"instancePrivateIp"`
	SubnetID           string     `json:"subnetId"`
}

// EnableOptions 描述一键开启免费 AMD 500Mbps NLB 的参数。
type EnableOptions struct {
	Region            string
	CompartmentID     string
	InstanceID        string
	InstanceName      string
	SSHPort           int
	AllowPaidFallback bool
	PollInterval      time.Duration
}

// EnableResult 是开启成功后的返回结果。
type EnableResult struct {
	NLB      *ociclient.NetworkLoadBalancer `json:"nlb"`
	PublicIP string                         `json:"publicIp,omitempty"`
	Steps    []string                       `json:"steps"`
}

// DisableResult 是关闭成功后的返回结果。
type DisableResult struct {
	NLBID string   `json:"nlbId"`
	Steps []string `json:"steps"`
}

// Inspect 只读检测目标实例的私网/子网信息及区域内现有 NLB 数量与免费配额状态。
func Inspect(ctx context.Context, client *ociclient.Client, compartmentID, region, instanceID string) (*Status, error) {
	if compartmentID == "" {
		compartmentID = client.TenancyOCID()
	}

	privateIP, subnetID, err := resolveInstancePrimaryVnic(ctx, client, compartmentID, region, instanceID)
	if err != nil {
		return nil, err
	}

	nlbs, err := client.ListNetworkLoadBalancers(ctx, region, compartmentID)
	if err != nil {
		return nil, err
	}

	st := &Status{
		InstancePrivateIP: privateIP,
		SubnetID:          subnetID,
	}

	for _, item := range nlbs {
		state := strings.ToUpper(strings.TrimSpace(item.LifecycleState))
		if state == "DELETED" || state == "DELETING" || state == "FAILED" {
			continue
		}
		st.ExistingNLBCount++

		matched := nlbTargetsInstance(item.BackendSets, instanceID, privateIP)
		if !matched && len(item.BackendSets) == 0 && item.ID != "" {
			if full, err := client.GetNetworkLoadBalancer(ctx, region, item.ID); err == nil && full != nil {
				if nlbTargetsInstance(full.BackendSets, instanceID, privateIP) {
					matched = true
					item.IPAddresses = full.IPAddresses
					item.LifecycleState = full.LifecycleState
				}
			}
		}
		if matched && st.ActiveNLB == nil {
			ips := item.IPAddresses
			if ips == nil {
				ips = []ociclient.NLBIPAddress{}
			}
			st.Enabled = true
			st.ActiveNLB = &ActiveNLB{
				ID:             item.ID,
				DisplayName:    item.DisplayName,
				IPAddresses:    ips,
				LifecycleState: item.LifecycleState,
			}
		}
	}

	// Always Free 每区域包含 1 个免费 NLB。
	st.FreeQuotaAvailable = st.ExistingNLBCount == 0
	return st, nil
}

// CheckQuotaForEnable 执行免费配额拦截检查。
// 当区域内已有其他 NLB（非本实例已关联）且未显式允许付费回落时，返回 ErrFreeQuotaExceeded。
func CheckQuotaForEnable(st *Status, allowPaidFallback bool) error {
	if st == nil {
		return nil
	}
	if !st.Enabled && st.ExistingNLBCount >= 1 && !allowPaidFallback {
		return ErrFreeQuotaExceeded
	}
	return nil
}

// Enable 编排创建公网 NLB（TCP_AND_UDP port 0 + TWO_TUPLE 指向目标实例私网 IP + TCP 健康检查）
// 并自动确保子网安全列表放行公网入站流量。
func Enable(ctx context.Context, client *ociclient.Client, opts EnableOptions, p *jobsvc.Progress) (*EnableResult, error) {
	if opts.CompartmentID == "" {
		opts.CompartmentID = client.TenancyOCID()
	}
	sshPort := opts.SSHPort
	if sshPort <= 0 || sshPort > 65535 {
		sshPort = DefaultSSHPort
	}
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultPollInterval
	}

	step := func(msg string, pct int) {
		if p != nil {
			p.Step(msg)
			if pct > 0 {
				p.Set(pct)
			}
		}
	}

	res := &EnableResult{}
	addStep := func(msg string, pct int) {
		res.Steps = append(res.Steps, msg)
		step(msg, pct)
	}

	addStep("1/4 检查实例私网信息与当前区域免费 NLB 配额", 15)
	st, err := Inspect(ctx, client, opts.CompartmentID, opts.Region, opts.InstanceID)
	if err != nil {
		return nil, fmt.Errorf("nlbsvc: 检测 NLB 状态失败: %w", err)
	}
	if err := CheckQuotaForEnable(st, opts.AllowPaidFallback); err != nil {
		return nil, err
	}
	if st.Enabled && st.ActiveNLB != nil {
		full, err := client.GetNetworkLoadBalancer(ctx, opts.Region, st.ActiveNLB.ID)
		if err == nil && full != nil {
			res.NLB = full
			res.PublicIP = firstPublicNLBIP(full.IPAddresses)
			addStep("目标实例已挂载活跃 NLB，直接复用现有配置", 95)
			return res, nil
		}
	}
	if st.SubnetID == "" || st.InstancePrivateIP == "" {
		return nil, errors.New("nlbsvc: 无法解析实例主网卡子网或私网 IP")
	}

	displayName := "cfoci-nlb-500m"
	if name := strings.TrimSpace(opts.InstanceName); name != "" {
		displayName = fmt.Sprintf("nlb-500m-%s", sanitizeNLBName(name))
	}

	addStep(fmt.Sprintf("2/4 创建公网 NLB（%s，指向 %s，健康检查 TCP:%d）", displayName, st.InstancePrivateIP, sshPort), 35)
	created, workReqID, err := client.CreateNetworkLoadBalancer(ctx, opts.Region, ociclient.CreateNetworkLoadBalancerRequest{
		CompartmentID: opts.CompartmentID,
		DisplayName:   displayName,
		SubnetID:      st.SubnetID,
		IsPrivate:     false,
		Listeners: map[string]ociclient.NLBListener{
			"listener_all": {
				Name:                  "listener_all",
				DefaultBackendSetName: "backend_set_all",
				Protocol:              "TCP_AND_UDP",
				Port:                  0,
			},
		},
		BackendSets: map[string]ociclient.NLBBackendSet{
			"backend_set_all": {
				Name:             "backend_set_all",
				Policy:           "TWO_TUPLE",
				IsPreserveSource: true,
				IsFailOpen:       true,
				HealthChecker: &ociclient.NLBHealthChecker{
					Protocol: "TCP",
					Port:     sshPort,
				},
				Backends: []ociclient.NLBBackend{
					{
						TargetID:  opts.InstanceID,
						IPAddress: st.InstancePrivateIP,
						Port:      0,
						Weight:    1,
					},
				},
			},
		},
	})
	if err != nil {
		return nil, fmt.Errorf("nlbsvc: 创建 NLB 失败: %w", err)
	}

	nlbID := ""
	if created != nil {
		nlbID = created.ID
	}

	addStep("3/4 等待 NLB 进入 ACTIVE 状态并分配公网 IP", 60)
	if workReqID != "" {
		wrNLBID, err := waitWorkRequest(ctx, client, opts.Region, workReqID, pollInterval)
		if err != nil {
			return nil, fmt.Errorf("nlbsvc: 等待 NLB 创建作业失败: %w", err)
		}
		if nlbID == "" {
			nlbID = wrNLBID
		}
	}
	if nlbID == "" {
		return nil, errors.New("nlbsvc: 创建 NLB 未返回资源 ID")
	}

	activeNLB, err := waitNLBActive(ctx, client, opts.Region, nlbID, pollInterval)
	if err != nil {
		return nil, fmt.Errorf("nlbsvc: 等待 NLB 就绪超时或失败: %w", err)
	}
	res.NLB = activeNLB
	res.PublicIP = firstPublicNLBIP(activeNLB.IPAddresses)

	addStep("4/4 核查并放行子网安全列表入站流量", 85)
	if err := ensureSubnetSecurityAllowsNLB(ctx, client, opts.Region, st.SubnetID); err != nil {
		// 安全列表自动补齐失败不回滚已建好的 NLB，记录告警提示人工核对。
		addStep(fmt.Sprintf("⚠ 子网安全列表自动放行失败（请手动检查入站规则）：%v", err), 95)
	} else {
		addStep("子网安全列表已确认放行，500Mbps NLB 解锁完成", 95)
	}

	return res, nil
}

// Disable 异步删除指定 NLB 并轮询确认删除完成。
func Disable(ctx context.Context, client *ociclient.Client, region, nlbID string, pollInterval time.Duration, p *jobsvc.Progress) (*DisableResult, error) {
	if strings.TrimSpace(nlbID) == "" {
		return nil, errors.New("nlbsvc: 缺少 nlbId")
	}
	if pollInterval <= 0 {
		pollInterval = defaultPollInterval
	}

	res := &DisableResult{NLBID: nlbID}
	addStep := func(msg string, pct int) {
		res.Steps = append(res.Steps, msg)
		if p != nil {
			p.Step(msg)
			if pct > 0 {
				p.Set(pct)
			}
		}
	}

	addStep(fmt.Sprintf("1/2 提交删除 NLB（%s）", nlbID), 30)
	workReqID, err := client.DeleteNetworkLoadBalancer(ctx, region, nlbID)
	if err != nil {
		return nil, fmt.Errorf("nlbsvc: 删除 NLB 失败: %w", err)
	}

	addStep("2/2 等待 NLB 删除完成并释放免费配额", 70)
	if workReqID != "" {
		if _, err := waitWorkRequest(ctx, client, region, workReqID, pollInterval); err != nil {
			return nil, fmt.Errorf("nlbsvc: 等待 NLB 删除作业失败: %w", err)
		}
	} else {
		if err := waitNLBDeleted(ctx, client, region, nlbID, pollInterval); err != nil {
			return nil, err
		}
	}

	addStep("NLB 已删除，500Mbps 解锁已关闭", 95)
	return res, nil
}

func resolveInstancePrimaryVnic(ctx context.Context, client *ociclient.Client, compartmentID, region, instanceID string) (privateIP, subnetID string, err error) {
	atts, err := client.ListVnicAttachments(ctx, region, compartmentID, instanceID)
	if err != nil {
		return "", "", err
	}
	var fallback *ociclient.Vnic
	for _, att := range atts {
		if att.LifecycleState != "ATTACHED" || att.VnicID == "" {
			continue
		}
		vnic, err := client.GetVnic(ctx, region, att.VnicID)
		if err != nil || vnic == nil {
			continue
		}
		if vnic.IsPrimary {
			return vnic.PrivateIP, vnic.SubnetID, nil
		}
		if fallback == nil {
			fallback = vnic
		}
	}
	if fallback != nil {
		return fallback.PrivateIP, fallback.SubnetID, nil
	}
	return "", "", errors.New("nlbsvc: 未找到目标实例的已挂载 VNIC")
}

func nlbTargetsInstance(sets map[string]ociclient.NLBBackendSet, instanceID, privateIP string) bool {
	for _, bs := range sets {
		for _, b := range bs.Backends {
			if instanceID != "" && b.TargetID == instanceID {
				return true
			}
			if privateIP != "" && b.IPAddress == privateIP {
				return true
			}
		}
	}
	return false
}

func firstPublicNLBIP(addrs []ociclient.NLBIPAddress) string {
	for _, a := range addrs {
		if a.IsPublic && a.IPAddress != "" {
			return a.IPAddress
		}
	}
	return ""
}

func waitWorkRequest(ctx context.Context, client *ociclient.Client, region, workReqID string, interval time.Duration) (string, error) {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()

	for {
		wr, err := client.GetWorkRequest(waitCtx, region, workReqID)
		if err != nil {
			return "", err
		}
		switch strings.ToUpper(strings.TrimSpace(wr.Status)) {
		case "SUCCEEDED":
			for _, r := range wr.Resources {
				if r.Identifier != "" {
					return r.Identifier, nil
				}
			}
			return "", nil
		case "FAILED", "CANCELED":
			return "", fmt.Errorf("work request %s ended with status %s", workReqID, wr.Status)
		}
		select {
		case <-waitCtx.Done():
			return "", waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func waitNLBActive(ctx context.Context, client *ociclient.Client, region, nlbID string, interval time.Duration) (*ociclient.NetworkLoadBalancer, error) {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()

	for {
		nlb, err := client.GetNetworkLoadBalancer(waitCtx, region, nlbID)
		if err != nil {
			return nil, err
		}
		state := strings.ToUpper(strings.TrimSpace(nlb.LifecycleState))
		if state == "ACTIVE" {
			return nlb, nil
		}
		if state == "FAILED" || state == "DELETED" {
			return nil, fmt.Errorf("NLB %s 进入异常状态 %s", nlbID, state)
		}
		select {
		case <-waitCtx.Done():
			return nil, waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func waitNLBDeleted(ctx context.Context, client *ociclient.Client, region, nlbID string, interval time.Duration) error {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()

	for {
		nlb, err := client.GetNetworkLoadBalancer(waitCtx, region, nlbID)
		if err != nil {
			if apiErr, ok := ociclient.AsAPIError(err); ok && apiErr.StatusCode == http.StatusNotFound {
				return nil
			}
			return err
		}
		if strings.EqualFold(nlb.LifecycleState, "DELETED") {
			return nil
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func ensureSubnetSecurityAllowsNLB(ctx context.Context, client *ociclient.Client, region, subnetID string) error {
	subnet, err := client.GetSubnet(ctx, region, subnetID)
	if err != nil || subnet == nil || len(subnet.SecurityListIDs) == 0 {
		return err
	}
	slID := subnet.SecurityListIDs[0]
	sl, err := client.GetSecurityList(ctx, region, slID)
	if err != nil || sl == nil {
		return err
	}

	hasAll := false
	for _, r := range sl.IngressSecurityRules {
		if r.Source == "0.0.0.0/0" && strings.EqualFold(r.Protocol, "all") {
			hasAll = true
			break
		}
	}
	if hasAll {
		return nil
	}

	ingress := append([]ociclient.IngressSecurityRule(nil), sl.IngressSecurityRules...)
	ingress = append(ingress, ociclient.IngressSecurityRule{
		Protocol:    "all",
		Source:      "0.0.0.0/0",
		SourceType:  "CIDR_BLOCK",
		Description: "CF-OCI AMD 500Mbps NLB allow inbound",
	})
	_, err = client.UpdateSecurityListWithMatch(ctx, region, slID, ociclient.UpdateSecurityListRequest{
		IngressSecurityRules: ingress,
		EgressSecurityRules:  sl.EgressSecurityRules,
		IfMatch:              sl.ETag,
	})
	return err
}

func sanitizeNLBName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
		if b.Len() >= 32 {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "instance"
	}
	return out
}
