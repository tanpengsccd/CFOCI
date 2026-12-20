package apiv1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/autosvc"
	"ocicore/internal/billingsvc"
	"ocicore/internal/cfclient"
	"ocicore/internal/huntsvc"
	"ocicore/internal/instancesvc"
	"ocicore/internal/netsvc"
	"ocicore/internal/nlbsvc"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// ---- 元信息与总览 ----

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	caps := []string{"overview", "accounts:read", "instances:read", "network:read", "automation:read", "billing:read", "audit:read"}
	if p.HasFullScope() {
		caps = append(caps, "accounts:check", "instances:write", "network:write", "automation:write", "cloudflare:write", "notifications:test")
	}
	accountIDs := p.AccountIDs
	if accountIDs == nil {
		accountIDs = []string{}
	}
	writeV1OK(w, http.StatusOK, map[string]any{
		"tokenId":      p.TokenID,
		"name":         p.Name,
		"tokenPrefix":  p.TokenPrefix,
		"kind":         p.Kind,
		"scope":        p.Scope,
		"accountIds":   accountIDs,
		"clientId":     p.ClientID,
		"expiresAt":    p.ExpiresAt,
		"version":      s.version(),
		"capabilities": caps,
	})
}

func (s *Server) handleOverview(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	accounts, err := s.st.ListAccounts(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	allowedAccounts := make([]store.Account, 0, len(accounts))
	allowedSet := make(map[string]struct{}, len(accounts))
	regionSet := map[string]struct{}{}
	var okCnt, errCnt, disabledCnt int
	for _, acc := range accounts {
		if !p.AllowsAccount(acc.ID) {
			continue
		}
		allowedAccounts = append(allowedAccounts, acc)
		allowedSet[acc.ID] = struct{}{}
		switch {
		case !acc.Enabled:
			disabledCnt++
		case acc.Status == store.StatusError:
			errCnt++
		case acc.Status == store.StatusOK:
			okCnt++
		}
		for _, rg := range acc.SubscribedRegions {
			regionSet[rg] = struct{}{}
		}
	}

	instFilter := store.InstanceFilter{}
	if len(p.AccountIDs) > 0 {
		instFilter.AccountIDs = p.AccountIDs
	}
	instances, err := s.st.ListInstances(r.Context(), instFilter)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	byState := map[string]int{}
	for _, inst := range instances {
		if _, ok := allowedSet[inst.AccountID]; !ok {
			continue
		}
		byState[inst.LifecycleState]++
	}
	regions := make([]string, 0, len(regionSet))
	for rg := range regionSet {
		regions = append(regions, rg)
	}
	sort.Strings(regions)

	writeV1OKWithETag(w, r, map[string]any{
		"accounts": map[string]int{
			"total":    len(allowedAccounts),
			"ok":       okCnt,
			"error":    errCnt,
			"disabled": disabledCnt,
		},
		"instances": map[string]any{
			"total":   len(instances),
			"byState": byState,
		},
		"regions": regions,
	})
}

// ---- 账号与权限 ----

func (s *Server) handleListAccounts(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	accounts, err := s.st.ListAccounts(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]store.Account, 0, len(accounts))
	for _, acc := range accounts {
		if p.AllowsAccount(acc.ID) {
			out = append(out, acc)
		}
	}
	writeV1OKWithETag(w, r, map[string]any{"accounts": out})
}

func (s *Server) handleGetAccount(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if !s.ensureAccountAllowed(w, p, id) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeV1OK(w, http.StatusOK, acc)
}

func (s *Server) handleCheckAccount(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if !s.ensureAccountAllowed(w, p, id) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if s.hooks.CheckAccount == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "账号体检钩子未挂载")
		return
	}
	res, err := s.hooks.CheckAccount(r.Context(), acc)
	if err != nil {
		s.auditV1(r, p, "account_check", acc.ID, acc.Alias, err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "check_failed", err.Error())
		return
	}
	s.auditV1(r, p, "account_check", acc.ID, acc.Alias, "", store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"accountId": acc.ID, "check": res})
}

func (s *Server) handleGetAccountPermissions(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if !s.ensureAccountAllowed(w, p, id) {
		return
	}
	if r.URL.Query().Get("refresh") == "true" && s.hooks.CheckPermissions != nil {
		acc, err := s.st.GetAccount(r.Context(), id)
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		report, err := s.hooks.CheckPermissions(r.Context(), acc)
		if err != nil {
			writeV1Error(w, http.StatusBadGateway, "credentials", err.Error())
			return
		}
		writeV1OK(w, http.StatusOK, map[string]any{"accountId": id, "report": report})
		return
	}
	report, err := s.st.AccountPermissions(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeV1OK(w, http.StatusOK, map[string]any{"accountId": id, "report": report})
}

func (s *Server) handleGetAccountQuota(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	if !s.ensureAccountAllowed(w, p, id) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if s.hooks.QuotaForAccount == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "配额查询钩子未挂载")
		return
	}
	refresh := r.URL.Query().Get("refresh") == "true"
	q := s.hooks.QuotaForAccount(r.Context(), acc, refresh)
	writeV1OK(w, http.StatusOK, q)
}

// ---- 实例生命周期 ----

func (s *Server) handleListInstances(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	q := r.URL.Query()
	reqAccIDs := collectCSVParams(q, "accountIds", "accountId")
	if len(reqAccIDs) > 0 {
		for _, id := range reqAccIDs {
			if !s.ensureAccountAllowed(w, p, id) {
				return
			}
		}
	} else if len(p.AccountIDs) > 0 {
		reqAccIDs = p.AccountIDs
	}

	filter := store.InstanceFilter{
		AccountIDs:        reqAccIDs,
		Regions:           collectCSVParams(q, "regions", "region"),
		States:            collectCSVParams(q, "states", "state"),
		Search:            q.Get("search"),
		IncludeTerminated: q.Get("includeTerminated") == "true",
	}
	items, err := s.st.ListInstances(r.Context(), filter)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	writeV1OKWithETag(w, r, map[string]any{"instances": items})
}

func (s *Server) handleGetInstance(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	if r.URL.Query().Get("live") == "true" && s.instances != nil {
		if detail, err := s.instances.Detail(r.Context(), id); err == nil {
			writeV1OK(w, http.StatusOK, detail)
			return
		}
	}
	writeV1OK(w, http.StatusOK, inst)
}

type syncInstancesRequest struct {
	AccountID string `json:"accountId"`
}

func (s *Server) handleSyncInstances(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var req syncInstancesRequest
	if !decodeV1JSON(w, r, &req, true) {
		return
	}
	accountID := strings.TrimSpace(req.AccountID)
	if accountID == "" {
		accountID = strings.TrimSpace(r.URL.Query().Get("accountId"))
	}
	if accountID != "" && !s.ensureAccountAllowed(w, p, accountID) {
		return
	}
	if accountID == "" && len(p.AccountIDs) > 0 {
		// 细粒度白名单令牌逐个同步授权账号，避免触碰白名单外账号。
		reports := make([]*instancesvc.SyncReport, 0, len(p.AccountIDs))
		for _, id := range p.AccountIDs {
			rep, err := s.instances.SyncAccount(r.Context(), id)
			if err != nil {
				s.auditV1(r, p, "instances_sync", id, id, err.Error(), store.ResultFail)
				writeV1Error(w, http.StatusBadGateway, "sync_failed", err.Error())
				return
			}
			reports = append(reports, rep)
		}
		s.auditV1(r, p, "instances_sync", "", "scoped_accounts", fmt.Sprintf("count=%d", len(reports)), store.ResultOK)
		writeV1OK(w, http.StatusOK, map[string]any{"reports": reports})
		return
	}

	var (
		rep *instancesvc.SyncReport
		err error
	)
	if accountID != "" {
		rep, err = s.instances.SyncAccount(r.Context(), accountID)
	} else {
		rep, err = s.instances.SyncAll(r.Context())
	}
	if err != nil {
		s.auditV1(r, p, "instances_sync", accountID, accountID, err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "sync_failed", err.Error())
		return
	}
	s.auditV1(r, p, "instances_sync", accountID, accountID, fmt.Sprintf("instances=%d", rep.Instances), store.ResultOK)
	writeV1OK(w, http.StatusOK, rep)
}

type instanceActionRequest struct {
	Action string `json:"action"`
}

func (s *Server) handleInstanceAction(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	var req instanceActionRequest
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	action := strings.ToUpper(strings.TrimSpace(req.Action))
	switch action {
	case ociclient.ActionStart, ociclient.ActionStop, ociclient.ActionSoftStop, ociclient.ActionReset, ociclient.ActionSoftReset:
	default:
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_action", "action 仅支持 START / STOP / SOFTSTOP / RESET / SOFTRESET")
		return
	}
	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	updated, err := s.instances.Action(r.Context(), id, action)
	if err != nil {
		s.auditV1(r, p, "instance_action", inst.AccountID, inst.DisplayName, action+": "+err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "instance_action_failed", err.Error())
		return
	}
	s.auditV1(r, p, "instance_action", inst.AccountID, inst.DisplayName, action, store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"instance": updated})
}

func (s *Server) handleChangeInstanceIP(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), inst.AccountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	client, err := s.ociClientFor(r.Context(), acc)
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "credentials", err.Error())
		return
	}
	compartment := orString(inst.CompartmentID, orString(acc.CompartmentOCID, acc.TenancyOCID))
	res, err := netsvc.ChangePublicIP(r.Context(), client, inst.Region, inst.VnicID, compartment, netsvc.ChangePublicIPOptions{})
	if err != nil {
		s.auditV1(r, p, "instance_change_ip", inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "change_ip_failed", err.Error())
		return
	}
	if s.hooks.RefreshInstanceNet != nil {
		s.hooks.RefreshInstanceNet(r.Context(), inst.ID, inst.AccountID)
	}
	s.auditV1(r, p, "instance_change_ip", inst.AccountID, inst.DisplayName, fmt.Sprintf("%s -> %s", res.OldIP, res.NewIP), store.ResultOK)
	writeV1OK(w, http.StatusOK, res)
}

type nlb500mRequest struct {
	Action            string `json:"action"` // enable | disable
	Enable            *bool  `json:"enable"`
	SSHPort           int    `json:"sshPort"`
	AllowPaidFallback bool   `json:"allowPaidFallback"`
}

func (s *Server) handleNLB500M(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	var req nlb500mRequest
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	enable := false
	switch strings.ToLower(strings.TrimSpace(req.Action)) {
	case "enable":
		enable = true
	case "disable":
		enable = false
	case "":
		if req.Enable == nil {
			writeV1Error(w, http.StatusUnprocessableEntity, "invalid_input", "请指定 action (enable/disable) 或 enable 布尔字段")
			return
		}
		enable = *req.Enable
	default:
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_input", "action 仅支持 enable 或 disable")
		return
	}

	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), inst.AccountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if s.hooks.ToggleNLB500M == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "NLB 500Mbps 钩子未挂载")
		return
	}
	res, err := s.hooks.ToggleNLB500M(r.Context(), acc, inst, enable, req.SSHPort, req.AllowPaidFallback)
	if err != nil {
		act := "nlb_500m_disable"
		if enable {
			act = "nlb_500m_enable"
		}
		s.auditV1(r, p, act, inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
		if errors.Is(err, nlbsvc.ErrFreeQuotaExceeded) {
			writeV1Error(w, http.StatusUnprocessableEntity, "nlb_free_quota_exceeded", err.Error())
			return
		}
		writeV1Error(w, http.StatusBadGateway, "nlb_failed", err.Error())
		return
	}
	act := "nlb_500m_disable"
	if enable {
		act = "nlb_500m_enable"
	}
	s.auditV1(r, p, act, inst.AccountID, inst.DisplayName, "", store.ResultOK)
	writeV1OK(w, http.StatusOK, res)
}

type terminateInstanceRequest struct {
	Confirm            bool `json:"confirm"`
	PreserveBootVolume bool `json:"preserveBootVolume"`
}

func (s *Server) handleTerminateInstance(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	var req terminateInstanceRequest
	if !decodeV1JSON(w, r, &req, true) {
		return
	}
	confirmed := req.Confirm || strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("confirm")), "true")
	if !confirmed {
		writeV1Error(w, http.StatusUnprocessableEntity, "confirm_required", "终止实例为不可逆高危操作，必须显式传入 confirm=true")
		return
	}
	preserveBoot := req.PreserveBootVolume || strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("preserveBootVolume")), "true")

	settings, err := s.st.Settings(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !settings.AllowTerminate {
		writeV1Error(w, http.StatusForbidden, "terminate_disabled", "系统策略已禁用终止实例操作")
		return
	}

	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	if err := s.instances.Terminate(r.Context(), id, preserveBoot); err != nil {
		s.auditV1(r, p, "instance_terminate", inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "terminate_failed", err.Error())
		return
	}
	s.auditV1(r, p, "instance_terminate", inst.AccountID, inst.DisplayName, fmt.Sprintf("preserveBootVolume=%v", preserveBoot), store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"terminated": true, "instanceId": id})
}

// ---- 网络与 Cloudflare ----

func (s *Server) resolveNetworkAccount(w http.ResponseWriter, r *http.Request, p *auth.TokenPrincipal) (*ociclient.Client, *store.Account, string, bool) {
	accountID := strings.TrimSpace(r.URL.Query().Get("accountId"))
	if accountID == "" {
		writeV1Error(w, http.StatusBadRequest, "missing_account", "缺少 accountId 查询参数")
		return nil, nil, "", false
	}
	if !s.ensureAccountAllowed(w, p, accountID) {
		return nil, nil, "", false
	}
	acc, err := s.st.GetAccount(r.Context(), accountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return nil, nil, "", false
	}
	client, err := s.ociClientFor(r.Context(), acc)
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "credentials", err.Error())
		return nil, nil, "", false
	}
	region := ociclient.NormalizeRegion(r.URL.Query().Get("region"))
	if region == "" {
		region = acc.DefaultRegion
	}
	return client, acc, region, true
}

func (s *Server) handleListVcns(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	client, acc, region, ok := s.resolveNetworkAccount(w, r, p)
	if !ok {
		return
	}
	vcns, err := client.ListVcns(r.Context(), region, acc.CompartmentOCID)
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "oci_error", err.Error())
		return
	}
	writeV1OKWithETag(w, r, map[string]any{"accountId": acc.ID, "region": region, "vcns": vcns})
}

func (s *Server) handleListPublicIPs(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	client, acc, region, ok := s.resolveNetworkAccount(w, r, p)
	if !ok {
		return
	}
	scope := strings.ToUpper(strings.TrimSpace(r.URL.Query().Get("scope")))
	if scope == "" {
		scope = "REGION"
	}
	ips, err := client.ListPublicIPs(r.Context(), region, acc.CompartmentOCID, scope, strings.TrimSpace(r.URL.Query().Get("availabilityDomain")))
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "oci_error", err.Error())
		return
	}
	writeV1OKWithETag(w, r, map[string]any{"accountId": acc.ID, "region": region, "publicIps": ips})
}

func (s *Server) handleListSecurityLists(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	client, acc, region, ok := s.resolveNetworkAccount(w, r, p)
	if !ok {
		return
	}
	lists, err := client.ListSecurityLists(r.Context(), region, acc.CompartmentOCID, strings.TrimSpace(r.URL.Query().Get("vcnId")))
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "oci_error", err.Error())
		return
	}
	writeV1OKWithETag(w, r, map[string]any{"accountId": acc.ID, "region": region, "securityLists": lists})
}

type updateSecurityListRequest struct {
	AccountID string                        `json:"accountId"`
	Region    string                        `json:"region"`
	Ingress   []ociclient.IngressSecurityRule `json:"ingress"`
	Egress    []ociclient.EgressSecurityRule  `json:"egress"`
}

func (s *Server) handleUpdateSecurityList(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	listID := strings.TrimSpace(r.PathValue("id"))
	var req updateSecurityListRequest
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	accountID := strings.TrimSpace(req.AccountID)
	if accountID == "" {
		accountID = strings.TrimSpace(r.URL.Query().Get("accountId"))
	}
	if accountID == "" {
		writeV1Error(w, http.StatusBadRequest, "missing_account", "缺少 accountId")
		return
	}
	if !s.ensureAccountAllowed(w, p, accountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), accountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	client, err := s.ociClientFor(r.Context(), acc)
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "credentials", err.Error())
		return
	}
	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = ociclient.NormalizeRegion(r.URL.Query().Get("region"))
	}
	if region == "" {
		region = acc.DefaultRegion
	}
	updated, err := client.UpdateSecurityList(r.Context(), region, listID, req.Ingress, req.Egress)
	if err != nil {
		s.auditV1(r, p, "security_list_update", acc.ID, listID, err.Error(), store.ResultFail)
		writeV1Error(w, http.StatusBadGateway, "oci_error", err.Error())
		return
	}
	s.auditV1(r, p, "security_list_update", acc.ID, listID, fmt.Sprintf("ingress=%d egress=%d", len(req.Ingress), len(req.Egress)), store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"securityList": updated})
}

func (s *Server) handleCFTokenCheck(w http.ResponseWriter, r *http.Request) {
	if s.hooks.CheckCFToken == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "Cloudflare 检查钩子未挂载")
		return
	}
	st, err := s.hooks.CheckCFToken(r.Context())
	if err != nil {
		if err.Error() == "cf_not_configured" {
			writeV1Error(w, http.StatusPreconditionFailed, "cf_not_configured", "尚未配置 Cloudflare API Token")
			return
		}
		writeV1Error(w, http.StatusBadGateway, "cf_error", err.Error())
		return
	}
	writeV1OK(w, http.StatusOK, st)
}

type cfDNSSyncV1Request struct {
	RecordName string `json:"recordName"`
	Name       string `json:"name"`
	IP         string `json:"ip"`
	Content    string `json:"content"`
	IPVersion  string `json:"ipVersion"`
	Type       string `json:"type"`
	ZoneID     string `json:"zoneId"`
	Proxied    *bool  `json:"proxied"`
	TTL        int    `json:"ttl"`
}

func (s *Server) handleCFDNSSync(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var rawReq cfDNSSyncV1Request
	if !decodeV1JSON(w, r, &rawReq, false) {
		return
	}
	req := cfclient.SyncDNSRequest{
		RecordName: orString(rawReq.RecordName, rawReq.Name),
		IP:         orString(rawReq.IP, rawReq.Content),
		IPVersion:  rawReq.IPVersion,
		ZoneID:     rawReq.ZoneID,
		Proxied:    rawReq.Proxied,
		TTL:        rawReq.TTL,
	}
	if req.IPVersion == "" {
		switch strings.ToUpper(strings.TrimSpace(rawReq.Type)) {
		case "AAAA":
			req.IPVersion = "ipv6"
		case "A":
			req.IPVersion = "ipv4"
		}
	}
	if s.hooks.SyncCFDNS == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "Cloudflare DNS 同步钩子未挂载")
		return
	}
	res, err := s.hooks.SyncCFDNS(r.Context(), req)
	if err != nil {
		s.auditV1(r, p, "cf_dns_sync", "", req.RecordName, err.Error(), store.ResultFail)
		if err.Error() == "cf_not_configured" {
			writeV1Error(w, http.StatusPreconditionFailed, "cf_not_configured", "尚未配置 Cloudflare API Token")
			return
		}
		writeV1Error(w, http.StatusBadGateway, "cf_sync_failed", err.Error())
		return
	}
	content := ""
	if res.Record != nil {
		content = res.Record.Content
	}
	s.auditV1(r, p, "cf_dns_sync", "", req.RecordName, fmt.Sprintf("%s -> %s", res.Action, content), store.ResultOK)
	writeV1OK(w, http.StatusOK, res)
}

// ---- 自动化任务与作业 ----

func (s *Server) handleListHunt(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	tasks, err := s.st.ListHuntTasks(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]store.HuntTask, 0, len(tasks))
	for _, t := range tasks {
		if p.AllowsAccount(t.AccountID) {
			out = append(out, t)
		}
	}
	writeV1OKWithETag(w, r, map[string]any{"tasks": out})
}

type createHuntV1Request struct {
	AccountID               string   `json:"accountId"`
	Region                  string   `json:"region"`
	Name                    string   `json:"name"`
	AvailabilityDomains     []string `json:"availabilityDomains"`
	IntervalSeconds         int      `json:"intervalSeconds"`
	MaxAttempts             int      `json:"maxAttempts"`
	ExpiresInHours          int      `json:"expiresInHours"`
	PrecheckCapacity        *bool    `json:"precheckCapacity"`
	DisplayName             string   `json:"displayName"`
	Shape                   string   `json:"shape"`
	Ocpus                   float32  `json:"ocpus"`
	MemoryInGBs             float32  `json:"memoryInGbs"`
	ImageID                 string   `json:"imageId"`
	BootVolumeGB            int64    `json:"bootVolumeGb"`
	BaselineOcpuUtilization string   `json:"baselineOcpuUtilization"`
	SubnetID                string   `json:"subnetId"`
	AutoCreateNetwork       bool     `json:"autoCreateNetwork"`
	AssignPublicIP          *bool    `json:"assignPublicIp"`
	EnableIPv6              bool     `json:"enableIpv6"`
	SSHPublicKey            string   `json:"sshPublicKey"`
	CloudInit               string   `json:"cloudInit"`
}

func (s *Server) handleCreateHunt(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var req createHuntV1Request
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	if strings.TrimSpace(req.AccountID) == "" || strings.TrimSpace(req.Shape) == "" || strings.TrimSpace(req.ImageID) == "" {
		writeV1Error(w, http.StatusUnprocessableEntity, "missing_fields", "缺少 accountId、shape 或 imageId")
		return
	}
	if !s.ensureAccountAllowed(w, p, req.AccountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), req.AccountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = acc.DefaultRegion
	}
	assignPub := true
	if req.AssignPublicIP != nil {
		assignPub = *req.AssignPublicIP
	}
	precheck := true
	if req.PrecheckCapacity != nil {
		precheck = *req.PrecheckCapacity
	}
	interval := req.IntervalSeconds
	if interval <= 0 {
		interval = huntsvc.DefaultIntervalSeconds
	}
	if interval < huntsvc.MinIntervalSeconds {
		interval = huntsvc.MinIntervalSeconds
	}
	expHours := req.ExpiresInHours
	if expHours <= 0 {
		expHours = 7 * 24
	}
	spec := huntsvc.Spec{
		DisplayName:             orString(req.DisplayName, orString(req.Name, "cf-oci-hunt")),
		Shape:                   req.Shape,
		Ocpus:                   req.Ocpus,
		MemoryInGBs:             req.MemoryInGBs,
		ImageID:                 req.ImageID,
		BootVolumeGB:      req.BootVolumeGB,
		BaselineOcpu:      req.BaselineOcpuUtilization,
		SubnetID:          req.SubnetID,
		AutoCreateNetwork:       req.AutoCreateNetwork,
		AssignPublicIP:          assignPub,
		EnableIPv6:              req.EnableIPv6,
		SSHPublicKey:            req.SSHPublicKey,
		CloudInit:               req.CloudInit,
	}
	encodedSpec, err := huntsvc.EncodeSpec(spec)
	if err != nil {
		writeV1Error(w, http.StatusBadRequest, "invalid_spec", err.Error())
		return
	}
	task, err := s.st.CreateHuntTask(r.Context(), store.HuntTask{
		AccountID:        acc.ID,
		Region:           region,
		Name:             orString(req.Name, spec.DisplayName),
		Spec:             encodedSpec,
		ADs:              strings.Join(req.AvailabilityDomains, ","),
		State:            store.HuntRunning,
		IntervalSeconds:  interval,
		PrecheckCapacity: precheck,
		MaxAttempts:      req.MaxAttempts,
		ExpiresAt:        time.Now().Add(time.Duration(expHours) * time.Hour),
		NextAt:           time.Now(),
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.auditV1(r, p, "hunt_create", acc.ID, task.Name, task.Region, store.ResultOK)
	writeV1OK(w, http.StatusCreated, map[string]any{"task": task})
}

func (s *Server) handleToggleHunt(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	action := strings.ToLower(strings.TrimSpace(r.PathValue("action")))
	var nextState string
	switch action {
	case "pause":
		nextState = store.HuntPaused
	case "resume", "start":
		nextState = store.HuntRunning
	default:
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_action", "action 仅支持 pause 或 resume")
		return
	}
	existing, err := s.st.GetHuntTask(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, existing.AccountID) {
		return
	}
	updated, err := s.st.SetHuntState(r.Context(), id, nextState)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.auditV1(r, p, "hunt_"+action, updated.AccountID, updated.Name, nextState, store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"task": updated})
}

func (s *Server) handleListIPTasks(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	if kind == "" {
		kind = store.AutoKindIPRotate
	}
	tasks, err := s.st.ListAutomationTasks(r.Context(), store.AutomationFilter{
		Kind:      kind,
		AccountID: strings.TrimSpace(r.URL.Query().Get("accountId")),
		State:     strings.TrimSpace(r.URL.Query().Get("state")),
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]store.AutomationTask, 0, len(tasks))
	for _, t := range tasks {
		if p.AllowsAccount(t.AccountID) {
			out = append(out, t)
		}
	}
	writeV1OKWithETag(w, r, map[string]any{"tasks": out})
}

type createIPTaskRequest struct {
	AccountID    string          `json:"accountId"`
	Region       string          `json:"region"`
	InstanceID   string          `json:"instanceId"`
	InstanceName string          `json:"instanceName"`
	State        string          `json:"state"`
	Spec         json.RawMessage `json:"spec"`
	IntervalSec  int             `json:"intervalSec"`
}

func (s *Server) handleCreateIPTask(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var req createIPTaskRequest
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	if strings.TrimSpace(req.AccountID) == "" || strings.TrimSpace(req.InstanceID) == "" {
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_input", "缺少 accountId 或 instanceId")
		return
	}
	if !s.ensureAccountAllowed(w, p, req.AccountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), req.AccountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = acc.DefaultRegion
	}
	interval, err := autosvc.ValidateInterval(req.IntervalSec, true)
	if err != nil {
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_interval", err.Error())
		return
	}
	specRaw := req.Spec
	if len(specRaw) == 0 {
		specRaw = json.RawMessage(`{}`)
	}
	specJSON, err := autosvc.NormalizeAndValidateSpec(store.AutoKindIPRotate, req.InstanceID, specRaw)
	if err != nil {
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_spec", err.Error())
		return
	}
	state := strings.TrimSpace(req.State)
	if state == "" {
		state = store.AutoStateRunning
	}
	created, err := s.st.CreateAutomationTask(r.Context(), store.AutomationTask{
		Kind:         store.AutoKindIPRotate,
		AccountID:    acc.ID,
		Region:       region,
		InstanceID:   req.InstanceID,
		InstanceName: orString(req.InstanceName, req.InstanceID),
		State:        state,
		SpecJSON:     specJSON,
		IntervalSec:  interval,
		NextRunAt:    time.Now().Unix(),
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.auditV1(r, p, "ip_task_create", acc.ID, created.InstanceName, created.ID, store.ResultOK)
	writeV1OK(w, http.StatusCreated, map[string]any{"task": created})
}

func (s *Server) handleToggleIPTask(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	action := strings.ToLower(strings.TrimSpace(r.PathValue("action")))
	switch action {
	case "pause", "resume", "start", "run":
	default:
		writeV1Error(w, http.StatusUnprocessableEntity, "invalid_action", "action 仅支持 pause、resume、start 或 run")
		return
	}
	existing, err := s.st.GetAutomationTask(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, existing.AccountID) {
		return
	}
	if action == "run" {
		if s.auto == nil {
			writeV1Error(w, http.StatusNotImplemented, "not_implemented", "自动化调度服务未挂载")
			return
		}
		runCtx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()
		updated, err := s.auto.RunNow(runCtx, id)
		if err != nil {
			s.auditV1(r, p, "ip_task_run", existing.AccountID, existing.InstanceName, err.Error(), store.ResultFail)
			switch {
			case errors.Is(err, store.ErrAutomationNotFound):
				writeV1Error(w, http.StatusNotFound, "not_found", "自动化任务不存在")
			case errors.Is(err, autosvc.ErrTaskLocked):
				writeV1Error(w, http.StatusConflict, "task_locked", err.Error())
			default:
				s.writeStoreErr(w, err)
			}
			return
		}
		s.auditV1(r, p, "ip_task_run", updated.AccountID, updated.InstanceName, fmt.Sprintf("state=%s attempts=%d", updated.State, updated.Attempts), store.ResultOK)
		writeV1OK(w, http.StatusOK, map[string]any{"task": updated})
		return
	}
	var nextState string
	switch action {
	case "pause":
		nextState = store.AutoStatePaused
	case "resume", "start":
		nextState = store.AutoStateRunning
	}
	now := time.Now().Unix()
	patch := store.AutomationPatch{State: &nextState}
	if nextState == store.AutoStateRunning {
		patch.NextRunAt = &now
	}
	updated, err := s.st.UpdateAutomationTask(r.Context(), id, patch)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.auditV1(r, p, "ip_task_"+action, updated.AccountID, updated.InstanceName, nextState, store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"task": updated})
}

func (s *Server) handleListCapacity(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	watches, err := s.st.ListCapacityWatches(r.Context())
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]store.CapacityWatch, 0, len(watches))
	for _, wItem := range watches {
		if p.AllowsAccount(wItem.AccountID) {
			out = append(out, wItem)
		}
	}
	writeV1OKWithETag(w, r, map[string]any{"watches": out})
}

type createCapacityRequest struct {
	AccountID          string  `json:"accountId"`
	Region             string  `json:"region"`
	AvailabilityDomain string  `json:"availabilityDomain"`
	Shape              string  `json:"shape"`
	Ocpus              float64 `json:"ocpus"`
	MemoryGB           float64 `json:"memoryGb"`
}

func (s *Server) handleCreateCapacity(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var req createCapacityRequest
	if !decodeV1JSON(w, r, &req, false) {
		return
	}
	if strings.TrimSpace(req.AccountID) == "" || strings.TrimSpace(req.Shape) == "" || strings.TrimSpace(req.AvailabilityDomain) == "" {
		writeV1Error(w, http.StatusUnprocessableEntity, "missing_fields", "缺少 accountId、availabilityDomain 或 shape")
		return
	}
	if !s.ensureAccountAllowed(w, p, req.AccountID) {
		return
	}
	acc, err := s.st.GetAccount(r.Context(), req.AccountID)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = acc.DefaultRegion
	}
	watch, err := s.st.CreateCapacityWatch(r.Context(), store.CapacityWatch{
		AccountID:          acc.ID,
		Region:             region,
		AvailabilityDomain: strings.TrimSpace(req.AvailabilityDomain),
		Shape:              strings.TrimSpace(req.Shape),
		Ocpus:              req.Ocpus,
		MemoryGB:           req.MemoryGB,
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	s.auditV1(r, p, "capacity_watch_create", acc.ID, watch.Shape, watch.Region, store.ResultOK)
	writeV1OK(w, http.StatusCreated, map[string]any{"watch": watch})
}

func (s *Server) handleListJobs(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	activeOnly := r.URL.Query().Get("status") == "active"
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 || limit > 300 {
		limit = 100
	}
	jobs, err := s.st.ListJobs(r.Context(), activeOnly, limit)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	out := make([]store.Job, 0, len(jobs))
	for _, j := range jobs {
		if j.AccountID == "" || p.AllowsAccount(j.AccountID) {
			out = append(out, j)
		}
	}
	writeV1OKWithETag(w, r, map[string]any{"jobs": out})
}

// ---- 流量、账单、审计与通知 ----

func (s *Server) handleInstanceTraffic(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	id := strings.TrimSpace(r.PathValue("id"))
	inst, err := s.st.GetInstance(r.Context(), id)
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if !s.ensureAccountAllowed(w, p, inst.AccountID) {
		return
	}
	if s.hooks.TrafficForInstance == nil {
		writeV1Error(w, http.StatusNotImplemented, "not_implemented", "流量查询钩子未挂载")
		return
	}
	res, err := s.hooks.TrafficForInstance(r.Context(), inst)
	if err != nil {
		writeV1Error(w, http.StatusBadGateway, "traffic_failed", err.Error())
		return
	}
	writeV1OK(w, http.StatusOK, res)
}

func (s *Server) handleBilling(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	refresh := r.URL.Query().Get("refresh") == "true"
	var accounts []store.Account
	if id := strings.TrimSpace(r.URL.Query().Get("accountId")); id != "" {
		if !s.ensureAccountAllowed(w, p, id) {
			return
		}
		acc, err := s.st.GetAccount(r.Context(), id)
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		accounts = []store.Account{*acc}
	} else {
		all, err := s.st.ListAccounts(r.Context())
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		for _, a := range all {
			if p.AllowsAccount(a.ID) {
				accounts = append(accounts, a)
			}
		}
	}
	var summaries []billingsvc.AccountSummary
	if s.billing != nil {
		summaries = s.billing.Summaries(r.Context(), accounts, refresh)
	}
	writeV1OK(w, http.StatusOK, map[string]any{"summaries": summaries})
}

func (s *Server) handleAuditLogs(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	beforeID, _ := strconv.ParseInt(q.Get("beforeId"), 10, 64)
	accID := strings.TrimSpace(q.Get("accountId"))
	if accID != "" && !s.ensureAccountAllowed(w, p, accID) {
		return
	}
	entries, hasMore, err := s.st.ListAudit(r.Context(), store.AuditFilter{
		ActorKind: strings.TrimSpace(q.Get("actorKind")),
		AccountID: accID,
		Action:    strings.TrimSpace(q.Get("action")),
		Limit:     limit,
		BeforeID:  beforeID,
	})
	if err != nil {
		s.writeStoreErr(w, err)
		return
	}
	if len(p.AccountIDs) > 0 {
		filtered := make([]store.AuditEntry, 0, len(entries))
		for _, e := range entries {
			if e.AccountID == "" || p.AllowsAccount(e.AccountID) {
				filtered = append(filtered, e)
			}
		}
		entries = filtered
	}
	writeV1OKWithETag(w, r, map[string]any{"entries": entries, "hasMore": hasMore})
}

type testNotificationRequest struct {
	ChannelID string `json:"channelId"`
	Title     string `json:"title"`
	Body      string `json:"body"`
}

func (s *Server) handleTestNotification(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r.Context())
	var req testNotificationRequest
	if !decodeV1JSON(w, r, &req, true) {
		return
	}
	title := orString(req.Title, "CF-OCI API 测试通知")
	body := orString(req.Body, "这是一条由 REST API v1 / MCP 触发的连通性测试消息。")

	var channels []store.Channel
	if id := strings.TrimSpace(req.ChannelID); id != "" {
		ch, err := s.st.GetChannel(r.Context(), id)
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		channels = []store.Channel{*ch}
	} else {
		all, err := s.st.ListChannels(r.Context())
		if err != nil {
			s.writeStoreErr(w, err)
			return
		}
		for _, ch := range all {
			if ch.Enabled {
				channels = append(channels, ch)
			}
		}
	}
	if len(channels) == 0 {
		writeV1Error(w, http.StatusPreconditionFailed, "no_notification_channel", "尚未配置可用的通知渠道")
		return
	}

	results := make([]map[string]any, 0, len(channels))
	for i := range channels {
		ch := &channels[i]
		err := s.notifier.Send(r.Context(), ch, notify.Message{
			Event: "test",
			Title: title,
			Body:  body,
		})
		errMsg := ""
		if err != nil {
			errMsg = notify.ScrubError(err.Error(), ch.Config)
		}
		_ = s.st.RecordChannelSend(r.Context(), ch.ID, errMsg)
		results = append(results, map[string]any{
			"channelId": ch.ID,
			"name":      ch.Name,
			"kind":      ch.Kind,
			"ok":        err == nil,
			"error":     errMsg,
		})
	}
	s.auditV1(r, p, "notification_test", "", fmt.Sprintf("%d channels", len(results)), "", store.ResultOK)
	writeV1OK(w, http.StatusOK, map[string]any{"results": results})
}

func collectCSVParams(q url.Values, keys ...string) []string {
	var (
		out  []string
		seen map[string]struct{}
	)
	for _, k := range keys {
		for _, raw := range q[k] {
			for _, part := range splitCSV(raw) {
				if seen == nil {
					seen = make(map[string]struct{}, 4)
				}
				if _, dup := seen[part]; dup {
					continue
				}
				seen[part] = struct{}{}
				out = append(out, part)
			}
		}
	}
	return out
}

func splitCSV(v string) []string {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	parts := strings.Split(v, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func orString(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return strings.TrimSpace(b)
}
