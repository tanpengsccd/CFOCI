package autosvc

import (
	"encoding/json"
	"fmt"
	"strings"

	"ocicore/internal/store"
)

const (
	// MinIntervalSec 是自动化任务允许的最小轮询间隔（15 秒）。
	MinIntervalSec = 15
	// DefaultIntervalSec 是未指定间隔时的默认值（60 秒）。
	DefaultIntervalSec = 60

	IPVersionV4       = "ipv4"
	IPVersionV6       = "ipv6"
	IPVersionReserved = "reserved"

	ReservedPhaseAwaitCreate = "await_create"
)

// IPRotateSpec 描述按 CIDR 自动换 IP 任务的参数与跨轮状态。
type IPRotateSpec struct {
	IPVersion    string   `json:"ipVersion"` // ipv4 | ipv6 | reserved
	CIDRList     []string `json:"cidrList"`
	VnicID       string   `json:"vnicId,omitempty"`
	PrivateIPID  string   `json:"privateIpId,omitempty"`
	ReservedIPID string   `json:"reservedIpId,omitempty"`

	// 可选 Cloudflare DNS 联动参数：命中目标 CIDR 后自动同步。
	DNSRecord  string `json:"dnsRecord,omitempty"`
	DNSZoneID  string `json:"dnsZoneId,omitempty"`
	DNSProxied *bool  `json:"dnsProxied,omitempty"`
	DNSTTL     int    `json:"dnsTtl,omitempty"`

	// 最大尝试次数上限（0 表示不限，1..10000 达到上限未命中时自动停止）。
	MaxAttempts int `json:"maxAttempts,omitempty"`

	// 内部持久状态：预留 IP 两阶段状态机与连续 429 指数退避计数。
	ReservedPhase       string `json:"reservedPhase,omitempty"`
	Consecutive429Count int    `json:"consecutive429Count,omitempty"`
}

// ResizeSpec 描述定时升配/改配队列任务的参数。
type ResizeSpec struct {
	TargetShape         string  `json:"targetShape,omitempty"`
	TargetOcpus         float32 `json:"targetOcpus"`
	TargetMemoryGB      float32 `json:"targetMemoryGb"`
	BaselineOcpu        string  `json:"baselineOcpuUtilization,omitempty"`
	TargetCount         int     `json:"targetCount,omitempty"`
	CompletedCount      int     `json:"completedCount,omitempty"`
	Consecutive429Count int     `json:"consecutive429Count,omitempty"`
}

// ValidateInterval 校验执行间隔：<=0 时若 allowDefault=true 使用 60s，否则必须 >= 15s。
func ValidateInterval(intervalSec int, allowDefault bool) (int, error) {
	if intervalSec == 0 && allowDefault {
		return DefaultIntervalSec, nil
	}
	if intervalSec < MinIntervalSec || intervalSec > 86400 {
		return 0, fmt.Errorf("%w: 执行间隔必须在 %d–86400 秒之间（当前 %d）", ErrValidation, MinIntervalSec, intervalSec)
	}
	return intervalSec, nil
}

// NormalizeAndValidateSpec 按任务类型做单源静态校验并剥离跨模式脏字段，返回规范化后的 JSON。
func NormalizeAndValidateSpec(kind, instanceID string, raw json.RawMessage) (string, error) {
	if !store.ValidAutomationKind(kind) {
		return "", fmt.Errorf("%w: 不支持的任务类型 %q（仅支持 ip_rotate / resize）", ErrValidation, kind)
	}
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}

	switch kind {
	case store.AutoKindIPRotate:
		var sp IPRotateSpec
		if err := json.Unmarshal(raw, &sp); err != nil {
			return "", fmt.Errorf("%w: 无法解析 ip_rotate 参数: %v", ErrValidation, err)
		}
		sp.IPVersion = strings.ToLower(strings.TrimSpace(sp.IPVersion))
		if sp.IPVersion == "" {
			sp.IPVersion = IPVersionV4
		}
		switch sp.IPVersion {
		case IPVersionV4, IPVersionV6, IPVersionReserved:
		default:
			return "", fmt.Errorf("%w: 不支持的 ipVersion %q（仅支持 ipv4 / ipv6 / reserved）", ErrValidation, sp.IPVersion)
		}
		if strings.TrimSpace(instanceID) == "" && !(sp.IPVersion == IPVersionReserved && strings.TrimSpace(sp.ReservedIPID) != "") {
			return "", fmt.Errorf("%w: ip_rotate 任务必须指定 instanceId", ErrValidation)
		}

		wantV6 := sp.IPVersion == IPVersionV6
		_, normCIDRs, err := ValidateCIDRs(sp.CIDRList, wantV6)
		if err != nil {
			return "", err
		}
		sp.CIDRList = normCIDRs
		sp.VnicID = strings.TrimSpace(sp.VnicID)
		sp.PrivateIPID = strings.TrimSpace(sp.PrivateIPID)
		sp.ReservedIPID = strings.TrimSpace(sp.ReservedIPID)
		sp.DNSRecord = strings.TrimRight(strings.TrimSpace(sp.DNSRecord), ".")
		sp.DNSZoneID = strings.TrimSpace(sp.DNSZoneID)

		if sp.MaxAttempts < 0 || sp.MaxAttempts > 10000 {
			return "", fmt.Errorf("%w: maxAttempts 必须在 0–10000 之间（0 表示不限制）", ErrValidation)
		}

		// 剥离跨模式无关字段，避免脏数据残留。
		if sp.IPVersion != IPVersionReserved {
			sp.ReservedIPID = ""
			sp.ReservedPhase = ""
		}
		if sp.DNSRecord == "" {
			sp.DNSZoneID = ""
			sp.DNSProxied = nil
			sp.DNSTTL = 0
		}

		data, err := json.Marshal(sp)
		if err != nil {
			return "", err
		}
		return string(data), nil

	case store.AutoKindResize:
		var sp ResizeSpec
		if err := json.Unmarshal(raw, &sp); err != nil {
			return "", fmt.Errorf("%w: 无法解析 resize 参数: %v", ErrValidation, err)
		}
		if strings.TrimSpace(instanceID) == "" {
			return "", fmt.Errorf("%w: resize 任务必须指定 instanceId", ErrValidation)
		}
		sp.TargetShape = strings.TrimSpace(sp.TargetShape)
		sp.BaselineOcpu = strings.TrimSpace(sp.BaselineOcpu)
		if sp.TargetShape == "" && (sp.TargetOcpus <= 0 || sp.TargetMemoryGB <= 0) {
			return "", fmt.Errorf("%w: resize 任务必须提供合法的 targetOcpus 与 targetMemoryGb（或 targetShape）", ErrValidation)
		}
		if sp.TargetOcpus < 0 || sp.TargetMemoryGB < 0 {
			return "", fmt.Errorf("%w: targetOcpus 与 targetMemoryGb 不能为负数", ErrValidation)
		}
		if sp.TargetCount < 0 || sp.TargetCount > 10 {
			return "", fmt.Errorf("%w: targetCount 必须在 0–10 之间", ErrValidation)
		}
		if sp.CompletedCount < 0 {
			sp.CompletedCount = 0
		}

		data, err := json.Marshal(sp)
		if err != nil {
			return "", err
		}
		return string(data), nil
	}
	return "", fmt.Errorf("%w: 不支持的任务类型 %q", ErrValidation, kind)
}

// Backoff429Sec 按 120s * 2^n 计算 429 指数退避秒数，最高封顶 300s。
func Backoff429Sec(consecutiveCount int) int {
	if consecutiveCount < 0 {
		consecutiveCount = 0
	}
	sec := 120
	for i := 0; i < consecutiveCount && sec < 300; i++ {
		sec *= 2
	}
	if sec > 300 {
		sec = 300
	}
	return sec
}
