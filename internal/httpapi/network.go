package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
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
}

// POST /api/accounts/{id}/security-lists/{listId}/rules
func (s *Server) handleAddSecurityListRule(w http.ResponseWriter, r *http.Request) {
	var req addSecurityRuleRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	listID := strings.TrimSpace(r.PathValue("listId"))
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
	if dir == "ingress" && req.IngressRule == nil {
		writeError(w, http.StatusUnprocessableEntity, "missing_rule", "ingress 方向必须提供 ingressRule")
		return
	}
	if dir == "egress" && req.EgressRule == nil {
		writeError(w, http.StatusUnprocessableEntity, "missing_rule", "egress 方向必须提供 egressRule")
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
	Region    string `json:"region"`
	Direction string `json:"direction"` // ingress | egress
	Index     *int   `json:"index"`
	Confirm   bool   `json:"confirm,omitempty"`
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

	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	listID := strings.TrimSpace(r.PathValue("listId"))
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
	if dir == "ingress" {
		if idx >= len(ingress) {
			writeError(w, http.StatusUnprocessableEntity, "index_out_of_range", "入站规则下标越界")
			return
		}
		ingress = append(ingress[:idx], ingress[idx+1:]...)
	} else {
		if idx >= len(egress) {
			writeError(w, http.StatusUnprocessableEntity, "index_out_of_range", "出站规则下标越界")
			return
		}
		egress = append(egress[:idx], egress[idx+1:]...)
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
