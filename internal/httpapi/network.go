package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"ocicore/internal/i18n"
	"ocicore/internal/jobsvc"
	"ocicore/internal/netsvc"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// resolveTarget 从查询参数解析出账号、区域与客户端。
//
// 网络与存储的接口都要"在某个账号的某个区域里操作"，
// 这段解析在每个 handler 里重复一遍太啰嗦，抽出来统一处理。
func (s *Server) resolveTarget(w http.ResponseWriter, r *http.Request) (*ociclient.Client, *store.Account, string, bool) {
	accountID := r.URL.Query().Get("accountId")
	if accountID == "" {
		writeError(w, http.StatusBadRequest, "missing_account", i18n.M("api.missing_account"))
		return nil, nil, "", false
	}

	client, acc, err := s.conns.ForID(r.Context(), accountID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", i18n.M("api.account_not_found"))
		} else {
			writeError(w, http.StatusBadGateway, "credentials", err.Error())
		}
		return nil, nil, "", false
	}

	region := ociclient.NormalizeRegion(r.URL.Query().Get("region"))
	if region == "" {
		region = acc.DefaultRegion
	}
	return client, acc, region, true
}

func (s *Server) handleListVcns(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveTarget(w, r)
	if !ok {
		return
	}
	vcns, err := client.ListVcns(r.Context(), region, acc.CompartmentOCID)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"vcns": vcns})
}

func (s *Server) handleListSubnets(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveTarget(w, r)
	if !ok {
		return
	}
	subnets, err := client.ListSubnets(r.Context(), region, acc.CompartmentOCID, r.URL.Query().Get("vcnId"))
	if err != nil {
		writeOCIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"subnets": subnets})
}

func (s *Server) handleListSecurityLists(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveTarget(w, r)
	if !ok {
		return
	}
	lists, err := client.ListSecurityLists(r.Context(), region, acc.CompartmentOCID, r.URL.Query().Get("vcnId"))
	if err != nil {
		writeOCIError(w, err)
		return
	}

	out := make([]annotatedSecurityList, 0, len(lists))
	for _, list := range lists {
		out = append(out, annotateSecurityList(list))
	}
	writeJSON(w, http.StatusOK, map[string]any{"securityLists": out})
}

// annotatedSecurityList 是带风险标注的安全列表。
type annotatedSecurityList struct {
	ociclient.SecurityList
	// AllowAllRules 是把全部端口开给整个公网的入站规则下标，前端据此打警示标记。
	AllowAllRules []int `json:"allowAllRules"`
	// NoEgress 表示这个安全列表一条出站规则都没有。
	//
	// 安全列表是白名单，没有出站规则 = 该子网的所有对外流量被丢弃：
	// 装不了包、解析不了 DNS，而实例状态一切正常。这种故障很难自己想到，
	// 界面必须主动说出来。
	NoEgress bool `json:"noEgress"`
}

// annotateSecurityList 计算风险标注。
//
// 列表接口与保存接口必须用同一份：保存接口以前直接回原始对象，前端拿它
// 覆盖本地数据后警示标记全部消失，刚加上的危险规则反而不显示红色，
// 要刷新页面才出来。
func annotateSecurityList(list ociclient.SecurityList) annotatedSecurityList {
	a := annotatedSecurityList{SecurityList: list, NoEgress: !netsvc.HasEgress(list)}
	for i, rule := range list.IngressSecurityRules {
		if netsvc.IsAllowAllRule(rule) {
			a.AllowAllRules = append(a.AllowAllRules, i)
		}
	}
	return a
}

type updateSecurityListRequest struct {
	Ingress []ociclient.IngressSecurityRule `json:"ingress"`
	Egress  []ociclient.EgressSecurityRule  `json:"egress"`
	Confirm bool                            `json:"confirm,omitempty"`
}

// handleUpdateSecurityList 覆盖写安全规则。
//
// OCI 的语义是整体替换而非增量追加，因此前端必须提交完整规则集。
// 当规则集包含对公网全端口放行的入站规则或清空了全部出站规则时，强制要求 ?confirm=true 确认。
func (s *Server) handleUpdateSecurityList(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveTarget(w, r)
	if !ok {
		return
	}
	var req updateSecurityListRequest
	if !decodeJSON(w, r, &req) {
		return
	}

	dangerous := 0
	for _, rule := range req.Ingress {
		if netsvc.IsAllowAllRule(rule) {
			dangerous++
		}
	}
	confirmed := r.URL.Query().Get("confirm") == "true" || req.Confirm
	if (dangerous > 0 || len(req.Egress) == 0) && !confirmed {
		msg := i18n.M("api.rules_no_egress")
		if dangerous > 0 {
			msg = i18n.M("api.rules_danger", dangerous)
		}
		writeError(w, http.StatusBadRequest, "confirm_required", msg)
		return
	}

	listID := r.PathValue("id")
	updated, err := client.UpdateSecurityList(r.Context(), region, listID, req.Ingress, req.Egress)
	if err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}

	detail := i18n.M("api.rules_detail", len(req.Ingress), len(req.Egress))
	if dangerous > 0 {
		detail += i18n.M("api.rules_danger", dangerous)
	}
	// 出站清空会让整个子网断网，事后排查时这一行就是线索。
	if len(req.Egress) == 0 {
		detail += i18n.M("api.rules_no_egress")
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, Action: "security_list_update",
		AccountID: acc.ID, Target: updated.DisplayName,
		Detail: detail, IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, annotateSecurityList(*updated))
}

func (s *Server) handleRuleTemplates(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"templates": netsvc.RuleTemplates()})
}

// handleEnsureNetwork 在目标区域准备好一个可用的公网子网。建网要连着建
// VCN、子网、网关和路由，可能要一两分钟，放到后台任务里跑。
func (s *Server) handleEnsureNetwork(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveTarget(w, r)
	if !ok {
		return
	}

	enableIPv6 := r.URL.Query().Get("ipv6") == "true"
	who := s.actorOf(r)
	title := i18n.M("api.ensure_net_title", region)
	if enableIPv6 {
		title += i18n.M("api.with_ipv6")
	}

	s.submitJob(w, jobsvc.Spec{
		Kind: jobEnsureNet, Title: title, AccountID: acc.ID, Timeout: 5 * time.Minute,
	}, func(ctx context.Context, p *jobsvc.Progress) (jobsvc.Outcome, error) {
		p.Step(i18n.M("api.step.check_net"))
		result, err := netsvc.EnsureNetwork(ctx, client, netsvc.EnsureNetworkOptions{
			Region:        region,
			CompartmentID: acc.CompartmentOCID,
			EnableIPv6:    enableIPv6,
		})
		if err != nil {
			return jobsvc.Outcome{}, err
		}
		for _, step := range result.Steps {
			p.Step(step)
		}
		p.Set(70)

		if enableIPv6 {
			prep, err := netsvc.PrepareIPv6(ctx, client, region, result.SubnetID)
			if err != nil {
				return jobsvc.Outcome{Result: result}, i18n.Err("api.subnet_ready_no_v6", ipv6ErrText(err))
			}
			result.Steps = append(result.Steps, prep.Steps...)
			for _, step := range prep.Steps {
				p.Step(step)
			}
			for _, warn := range prep.Warnings {
				result.Steps = append(result.Steps, "⚠ "+warn)
				p.Step("⚠ " + warn)
			}
		}
		if s.resources != nil {
			s.resources.invalidate(acc.ID)
		}

		s.audit(who, store.AuditEntry{
			Action: "network_ensure", AccountID: acc.ID,
			Target: region, Detail: strings.Join(result.Steps, "；"),
		})
		return jobsvc.Outcome{Summary: i18n.M("api.subnet_ready", result.SubnetName), Result: result}, nil
	})
}

// DELETE /api/accounts/{id}/vcns/{vcnId}?region=...
func (s *Server) handleDeleteVcn(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), "")
	if !ok {
		return
	}
	vcnID := strings.TrimSpace(r.PathValue("vcnId"))
	if vcnID == "" {
		writeError(w, http.StatusBadRequest, "missing_vcn", "缺少 vcnId")
		return
	}
	if err := client.DeleteVcn(r.Context(), region, vcnID); err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}
	if s.resources != nil {
		s.resources.invalidate(acc.ID)
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "vcn_delete", AccountID: acc.ID,
		Target: vcnID, Detail: "region=" + region, IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "vcnId": vcnID})
}

// DELETE /api/accounts/{id}/subnets/{subnetId}?region=...
func (s *Server) handleDeleteSubnet(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), "")
	if !ok {
		return
	}
	subnetID := strings.TrimSpace(r.PathValue("subnetId"))
	if subnetID == "" {
		writeError(w, http.StatusBadRequest, "missing_subnet", "缺少 subnetId")
		return
	}
	if err := client.DeleteSubnet(r.Context(), region, subnetID); err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}
	if s.resources != nil {
		s.resources.invalidate(acc.ID)
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "subnet_delete", AccountID: acc.ID,
		Target: subnetID, Detail: "region=" + region, IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "subnetId": subnetID})
}

type addSecurityRuleRequest struct {
	Region      string                         `json:"region"`
	Direction   string                         `json:"direction"` // ingress | egress
	IngressRule *ociclient.IngressSecurityRule `json:"ingressRule"`
	EgressRule  *ociclient.EgressSecurityRule  `json:"egressRule"`
	Confirm     bool                           `json:"confirm,omitempty"`
	DryRun      bool                           `json:"dryRun,omitempty"`
	DryRunSnake bool                           `json:"dry_run,omitempty"`
}

type securityRuleWarning struct {
	Code     string `json:"code"`
	Severity string `json:"severity"` // high | medium
	Message  string `json:"message"`
}

type securityRuleDryRunResult struct {
	DryRun       bool                  `json:"dryRun"`
	Valid        bool                  `json:"valid"`
	Action       string                `json:"action"` // add | delete
	Direction    string                `json:"direction"`
	Warnings     []securityRuleWarning `json:"warnings"`
	Summary      string                `json:"summary"`
	IngressCount int                   `json:"ingressCount"`
	EgressCount  int                   `json:"egressCount"`
}

func isDryRunRequest(r *http.Request, bodyFlag bool) bool {
	if bodyFlag {
		return true
	}
	q := r.URL.Query()
	for _, key := range []string{"dry_run", "dryRun"} {
		v := strings.TrimSpace(q.Get(key))
		if v == "" {
			continue
		}
		if b, err := strconv.ParseBool(v); err == nil && b {
			return true
		}
	}
	return false
}

func normalizeSecurityProtocol(raw string) (string, bool) {
	p := strings.ToLower(strings.TrimSpace(raw))
	if p == "" {
		return "", false
	}
	if p == "all" {
		return "all", true
	}
	n, err := strconv.Atoi(p)
	if err != nil || n < 0 || n > 255 {
		return "", false
	}
	return strconv.Itoa(n), true
}

func validateSecurityCIDR(cidr, rawType string) (string, string) {
	cidr = strings.TrimSpace(cidr)
	t := strings.ToUpper(strings.TrimSpace(rawType))
	if t == "" {
		t = "CIDR_BLOCK"
	}
	switch t {
	case "CIDR_BLOCK":
		if cidr == "" {
			return "invalid_cidr", "CIDR 不能为空，请填写合法的 IPv4/IPv6 网段（如 198.51.100.0/24 或 0.0.0.0/0）"
		}
		if _, err := netip.ParsePrefix(cidr); err != nil {
			return "invalid_cidr", fmt.Sprintf("CIDR 格式无效（%q），请使用合法的 IPv4/IPv6 网段（如 198.51.100.0/24 或 ::/0）", cidr)
		}
		return "", ""
	case "SERVICE_CIDR_BLOCK":
		if cidr == "" {
			return "invalid_cidr", "SERVICE_CIDR_BLOCK 不能为空"
		}
		return "", ""
	default:
		return "invalid_cidr_type", fmt.Sprintf("不支持的网段类型（%q），仅支持 CIDR_BLOCK 或 SERVICE_CIDR_BLOCK", rawType)
	}
}

func validatePortRange(pr *ociclient.PortRange, label string) (string, string) {
	if pr == nil {
		return "", ""
	}
	if pr.Min < 1 || pr.Min > 65535 || pr.Max < 1 || pr.Max > 65535 || pr.Min > pr.Max {
		return "invalid_port_range", fmt.Sprintf("%s端口区间无效（%d-%d），必须在 1–65535 之间且 min <= max", label, pr.Min, pr.Max)
	}
	return "", ""
}

func validateProtocolOptions(proto string, tcp *ociclient.TCPOptions, udp *ociclient.UDPOptions, icmp *ociclient.ICMPOptions) (string, string) {
	if tcp != nil {
		if proto != "6" {
			return "invalid_protocol_options", "仅 TCP（protocol=6）规则允许配置 tcpOptions"
		}
		if code, msg := validatePortRange(tcp.DestinationPortRange, "TCP 目标"); code != "" {
			return code, msg
		}
		if code, msg := validatePortRange(tcp.SourcePortRange, "TCP 源"); code != "" {
			return code, msg
		}
	}
	if udp != nil {
		if proto != "17" {
			return "invalid_protocol_options", "仅 UDP（protocol=17）规则允许配置 udpOptions"
		}
		if code, msg := validatePortRange(udp.DestinationPortRange, "UDP 目标"); code != "" {
			return code, msg
		}
		if code, msg := validatePortRange(udp.SourcePortRange, "UDP 源"); code != "" {
			return code, msg
		}
	}
	if icmp != nil {
		if proto != "1" && proto != "58" {
			return "invalid_protocol_options", "仅 ICMP（protocol=1/58）规则允许配置 icmpOptions"
		}
		if icmp.Type < 0 || icmp.Type > 255 {
			return "invalid_icmp_options", fmt.Sprintf("ICMP type 无效（%d），必须在 0–255 之间", icmp.Type)
		}
		if icmp.Code != nil && (*icmp.Code < 0 || *icmp.Code > 255) {
			return "invalid_icmp_options", fmt.Sprintf("ICMP code 无效（%d），必须在 0–255 之间", *icmp.Code)
		}
	}
	return "", ""
}

func validateIngressSecurityRule(rule *ociclient.IngressSecurityRule) (string, string) {
	if rule == nil {
		return "missing_rule", "ingress 方向必须提供 ingressRule"
	}
	proto, ok := normalizeSecurityProtocol(rule.Protocol)
	if !ok {
		return "invalid_protocol", fmt.Sprintf("协议无效（%q），需为 all 或 0–255 协议号（如 6=TCP、17=UDP、1=ICMP）", rule.Protocol)
	}
	rule.Protocol = proto
	rule.Source = strings.TrimSpace(rule.Source)
	if code, msg := validateSecurityCIDR(rule.Source, rule.SourceType); code != "" {
		return code, msg
	}
	return validateProtocolOptions(proto, rule.TCPOptions, rule.UDPOptions, rule.ICMPOptions)
}

func validateEgressSecurityRule(rule *ociclient.EgressSecurityRule) (string, string) {
	if rule == nil {
		return "missing_rule", "egress 方向必须提供 egressRule"
	}
	proto, ok := normalizeSecurityProtocol(rule.Protocol)
	if !ok {
		return "invalid_protocol", fmt.Sprintf("协议无效（%q），需为 all 或 0–255 协议号（如 6=TCP、17=UDP、1=ICMP）", rule.Protocol)
	}
	rule.Protocol = proto
	rule.Destination = strings.TrimSpace(rule.Destination)
	if code, msg := validateSecurityCIDR(rule.Destination, rule.DestinationType); code != "" {
		return code, msg
	}
	return validateProtocolOptions(proto, rule.TCPOptions, rule.UDPOptions, rule.ICMPOptions)
}

func ingressRuleCoversPort(rule ociclient.IngressSecurityRule, port int) bool {
	proto := strings.ToLower(strings.TrimSpace(rule.Protocol))
	if proto == "all" {
		return true
	}
	if proto != "6" {
		return false
	}
	if rule.TCPOptions == nil || rule.TCPOptions.DestinationPortRange == nil {
		return true
	}
	pr := rule.TCPOptions.DestinationPortRange
	return pr.Min <= port && port <= pr.Max
}

func samePortRange(a, b *ociclient.PortRange) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return a.Min == b.Min && a.Max == b.Max
}

func sameIngressRule(a, b ociclient.IngressSecurityRule) bool {
	if !strings.EqualFold(strings.TrimSpace(a.Protocol), strings.TrimSpace(b.Protocol)) ||
		strings.TrimSpace(a.Source) != strings.TrimSpace(b.Source) {
		return false
	}
	var aTCP, bTCP, aUDP, bUDP *ociclient.PortRange
	if a.TCPOptions != nil {
		aTCP = a.TCPOptions.DestinationPortRange
	}
	if b.TCPOptions != nil {
		bTCP = b.TCPOptions.DestinationPortRange
	}
	if a.UDPOptions != nil {
		aUDP = a.UDPOptions.DestinationPortRange
	}
	if b.UDPOptions != nil {
		bUDP = b.UDPOptions.DestinationPortRange
	}
	return samePortRange(aTCP, bTCP) && samePortRange(aUDP, bUDP)
}

func sameEgressRule(a, b ociclient.EgressSecurityRule) bool {
	if !strings.EqualFold(strings.TrimSpace(a.Protocol), strings.TrimSpace(b.Protocol)) ||
		strings.TrimSpace(a.Destination) != strings.TrimSpace(b.Destination) {
		return false
	}
	var aTCP, bTCP, aUDP, bUDP *ociclient.PortRange
	if a.TCPOptions != nil {
		aTCP = a.TCPOptions.DestinationPortRange
	}
	if b.TCPOptions != nil {
		bTCP = b.TCPOptions.DestinationPortRange
	}
	if a.UDPOptions != nil {
		aUDP = a.UDPOptions.DestinationPortRange
	}
	if b.UDPOptions != nil {
		bUDP = b.UDPOptions.DestinationPortRange
	}
	return samePortRange(aTCP, bTCP) && samePortRange(aUDP, bUDP)
}

func dryRunRuleSummary(action, dir string, ingressCount, egressCount, warnCount int) string {
	dirLabel := "入站"
	if dir == "egress" {
		dirLabel = "出站"
	}
	actLabel := "新增"
	if action == "delete" {
		actLabel = "删除"
	}
	if warnCount > 0 {
		return fmt.Sprintf("预检通过：拟%s 1 条%s规则（执行后共 %d 条入站、%d 条出站），检测到 %d 项风险提示",
			actLabel, dirLabel, ingressCount, egressCount, warnCount)
	}
	return fmt.Sprintf("预检通过：拟%s 1 条%s规则（执行后共 %d 条入站、%d 条出站），未发现风险",
		actLabel, dirLabel, ingressCount, egressCount)
}

// POST /api/accounts/{id}/security-lists/{listId}/rules
func (s *Server) handleAddSecurityListRule(w http.ResponseWriter, r *http.Request) {
	var req addSecurityRuleRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	dryRun := isDryRunRequest(r, req.DryRun || req.DryRunSnake)

	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	listID := strings.TrimSpace(r.PathValue("listId"))
	if listID == "" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_list_id", "缺少安全列表 ID")
		return
	}
	dir := strings.ToLower(strings.TrimSpace(req.Direction))
	if dir == "" {
		if req.IngressRule != nil {
			dir = "ingress"
		} else if req.EgressRule != nil {
			dir = "egress"
		}
	}
	if dir != "ingress" && dir != "egress" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_direction", "direction 必须为 ingress 或 egress")
		return
	}
	if dir == "ingress" {
		if code, msg := validateIngressSecurityRule(req.IngressRule); code != "" {
			writeError(w, http.StatusUnprocessableEntity, code, msg)
			return
		}
	} else {
		if code, msg := validateEgressSecurityRule(req.EgressRule); code != "" {
			writeError(w, http.StatusUnprocessableEntity, code, msg)
			return
		}
	}

	if dryRun {
		cur, err := client.GetSecurityList(r.Context(), region, listID)
		if err != nil {
			writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
			return
		}
		warnings := make([]securityRuleWarning, 0)
		ingressCount := len(cur.IngressSecurityRules)
		egressCount := len(cur.EgressSecurityRules)
		if dir == "ingress" {
			ingressCount++
			rule := *req.IngressRule
			if netsvc.IsAllowAllRule(rule) {
				warnings = append(warnings, securityRuleWarning{
					Code:     "public_allow_all",
					Severity: "high",
					Message:  "该入站规则向公网（0.0.0.0/0 或 ::/0）开放全部端口，存在高暴露面风险，真实提交需确认",
				})
			} else if (rule.Source == "0.0.0.0/0" || rule.Source == "::/0") && ingressRuleCoversPort(rule, 22) {
				warnings = append(warnings, securityRuleWarning{
					Code:     "public_ssh_exposed",
					Severity: "medium",
					Message:  "该入站规则向全网开放 SSH（22 端口），建议收窄来源 CIDR",
				})
			}
			for _, existing := range cur.IngressSecurityRules {
				if sameIngressRule(existing, rule) {
					warnings = append(warnings, securityRuleWarning{
						Code:     "duplicate_rule",
						Severity: "medium",
						Message:  "安全列表中已存在相同协议、来源 CIDR 与目标端口范围的入站规则",
					})
					break
				}
			}
		} else {
			egressCount++
			rule := *req.EgressRule
			for _, existing := range cur.EgressSecurityRules {
				if sameEgressRule(existing, rule) {
					warnings = append(warnings, securityRuleWarning{
						Code:     "duplicate_rule",
						Severity: "medium",
						Message:  "安全列表中已存在相同协议、目标 CIDR 与目标端口范围的出站规则",
					})
					break
				}
			}
		}
		writeJSON(w, http.StatusOK, securityRuleDryRunResult{
			DryRun:       true,
			Valid:        true,
			Action:       "add",
			Direction:    dir,
			Warnings:     warnings,
			Summary:      dryRunRuleSummary("add", dir, ingressCount, egressCount, len(warnings)),
			IngressCount: ingressCount,
			EgressCount:  egressCount,
		})
		return
	}

	if !s.requireDangerTOTP(w, r) {
		return
	}

	confirmed := r.URL.Query().Get("confirm") == "true" || req.Confirm
	if dir == "ingress" && netsvc.IsAllowAllRule(*req.IngressRule) && !confirmed {
		writeError(w, http.StatusBadRequest, "confirm_required", i18n.M("api.rules_danger", 1))
		return
	}

	cur, err := client.GetSecurityList(r.Context(), region, listID)
	if err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}
	ingress := append([]ociclient.IngressSecurityRule(nil), cur.IngressSecurityRules...)
	egress := append([]ociclient.EgressSecurityRule(nil), cur.EgressSecurityRules...)
	if dir == "ingress" {
		ingress = append(ingress, *req.IngressRule)
	} else {
		egress = append(egress, *req.EgressRule)
	}

	updated, err := client.UpdateSecurityListWithMatch(r.Context(), region, listID, ociclient.UpdateSecurityListRequest{
		IngressSecurityRules: ingress,
		EgressSecurityRules:  egress,
		IfMatch:              cur.ETag,
	})
	if err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "security_list_rule_add", AccountID: acc.ID,
		Target: updated.DisplayName,
		Detail: fmt.Sprintf("listId=%s direction=%s ingress=%d egress=%d", listID, dir, len(ingress), len(egress)),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, annotateSecurityList(*updated))
}

type deleteSecurityRuleRequest struct {
	Region      string `json:"region"`
	Direction   string `json:"direction"` // ingress | egress
	Index       *int   `json:"index"`
	Confirm     bool   `json:"confirm,omitempty"`
	DryRun      bool   `json:"dryRun,omitempty"`
	DryRunSnake bool   `json:"dry_run,omitempty"`
}

// DELETE /api/accounts/{id}/security-lists/{listId}/rules
func (s *Server) handleDeleteSecurityListRule(w http.ResponseWriter, r *http.Request) {
	var req deleteSecurityRuleRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	q := r.URL.Query()
	if req.Region == "" {
		req.Region = q.Get("region")
	}
	if req.Direction == "" {
		req.Direction = q.Get("direction")
	}
	if req.Index == nil && q.Get("index") != "" {
		if n, err := strconv.Atoi(q.Get("index")); err == nil {
			req.Index = &n
		}
	}
	dryRun := isDryRunRequest(r, req.DryRun || req.DryRunSnake)

	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	listID := strings.TrimSpace(r.PathValue("listId"))
	if listID == "" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_list_id", "缺少安全列表 ID")
		return
	}
	dir := strings.ToLower(strings.TrimSpace(req.Direction))
	if dir != "ingress" && dir != "egress" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_direction", "direction 必须为 ingress 或 egress")
		return
	}
	if req.Index == nil || *req.Index < 0 {
		writeError(w, http.StatusUnprocessableEntity, "invalid_index", "必须提供合法的规则 index")
		return
	}
	idx := *req.Index

	cur, err := client.GetSecurityList(r.Context(), region, listID)
	if err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}

	ingress := append([]ociclient.IngressSecurityRule(nil), cur.IngressSecurityRules...)
	egress := append([]ociclient.EgressSecurityRule(nil), cur.EgressSecurityRules...)
	var deletedIngress ociclient.IngressSecurityRule
	if dir == "ingress" {
		if idx >= len(ingress) {
			writeError(w, http.StatusUnprocessableEntity, "index_out_of_range", "入站规则下标越界")
			return
		}
		deletedIngress = ingress[idx]
		ingress = append(ingress[:idx], ingress[idx+1:]...)
	} else {
		if idx >= len(egress) {
			writeError(w, http.StatusUnprocessableEntity, "index_out_of_range", "出站规则下标越界")
			return
		}
		egress = append(egress[:idx], egress[idx+1:]...)
	}

	if dryRun {
		warnings := make([]securityRuleWarning, 0)
		if dir == "ingress" {
			if ingressRuleCoversPort(deletedIngress, 22) {
				stillAllowsSSH := false
				for _, rem := range ingress {
					if ingressRuleCoversPort(rem, 22) {
						stillAllowsSSH = true
						break
					}
				}
				msg := "将删除包含 SSH（22 端口）的入站规则，请确认其余规则仍覆盖当前运维来源网段"
				if !stillAllowsSSH {
					msg = "将删除最后一条允许 SSH（22 端口）的入站规则，执行后可能导致无法通过 SSH 连接实例"
				}
				warnings = append(warnings, securityRuleWarning{
					Code:     "delete_ssh_rule",
					Severity: "high",
					Message:  msg,
				})
			}
			if len(ingress) == 0 {
				warnings = append(warnings, securityRuleWarning{
					Code:     "last_ingress_rule",
					Severity: "high",
					Message:  "将删除最后一条入站规则，执行后外部将无法发起任何入站连接",
				})
			}
		} else if len(egress) == 0 {
			warnings = append(warnings, securityRuleWarning{
				Code:     "last_egress_rule",
				Severity: "high",
				Message:  "将删除最后一条出站规则，执行后子网内实例将完全断网（无法解析 DNS 或访问外网）",
			})
		}
		writeJSON(w, http.StatusOK, securityRuleDryRunResult{
			DryRun:       true,
			Valid:        true,
			Action:       "delete",
			Direction:    dir,
			Warnings:     warnings,
			Summary:      dryRunRuleSummary("delete", dir, len(ingress), len(egress), len(warnings)),
			IngressCount: len(ingress),
			EgressCount:  len(egress),
		})
		return
	}

	if !s.requireDangerTOTP(w, r) {
		return
	}

	confirmed := q.Get("confirm") == "true" || req.Confirm
	if len(egress) == 0 && !confirmed {
		writeError(w, http.StatusBadRequest, "confirm_required", i18n.M("api.rules_no_egress"))
		return
	}

	updated, err := client.UpdateSecurityListWithMatch(r.Context(), region, listID, ociclient.UpdateSecurityListRequest{
		IngressSecurityRules: ingress,
		EgressSecurityRules:  egress,
		IfMatch:              cur.ETag,
	})
	if err != nil {
		writeOCIErrorWithPermHint(w, err, i18n.M("oci.net_perm_hint"))
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "security_list_rule_delete", AccountID: acc.ID,
		Target: updated.DisplayName,
		Detail: fmt.Sprintf("listId=%s direction=%s index=%d ingress=%d egress=%d", listID, dir, idx, len(ingress), len(egress)),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, annotateSecurityList(*updated))
}
