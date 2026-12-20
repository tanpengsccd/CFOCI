package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"ocicore/internal/auth"
	"ocicore/internal/autosvc"
	"ocicore/internal/cfclient"
	"ocicore/internal/huntsvc"
	"ocicore/internal/i18n"
	"ocicore/internal/instancesvc"
	"ocicore/internal/netsvc"
	"ocicore/internal/nlbsvc"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

func (s *Server) handleToolsCall(r *http.Request, p *auth.TokenPrincipal, rawParams json.RawMessage) (any, *rpcError) {
	var params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil || strings.TrimSpace(params.Name) == "" {
		return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "tools/call 缺少有效的 name 参数"}
	}
	toolName := strings.TrimSpace(params.Name)
	def, ok := s.toolIndex[toolName]
	if !ok {
		return nil, &rpcError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("未知的 MCP 工具: %s", toolName)}
	}
	if def.Scope == "mcp:full" && !p.HasFullScope() {
		return nil, &rpcError{
			Code:    rpcCodeForbidden,
			Message: fmt.Sprintf("权限不足：工具 %s 需要 mcp:full 作用域，当前令牌仅为 read", toolName),
		}
	}
	args := params.Arguments
	if args == nil {
		args = map[string]any{}
	}

	data, rpcErr := s.executeTool(r, p, toolName, args)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return toolContent(data), nil
}

func toolContent(data any) map[string]any {
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		raw = []byte("{}")
	}
	raw = i18n.RenderJSON(i18n.Default, raw)
	return map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": string(raw)},
		},
		"structuredContent": data,
	}
}

func (s *Server) executeTool(r *http.Request, p *auth.TokenPrincipal, name string, args map[string]any) (any, *rpcError) {
	ctx := r.Context()

	switch name {
	// ---- 12 只读工具 ----
	case "cfoci_get_overview":
		return s.buildOverview(ctx, p)

	case "cfoci_list_accounts":
		accounts, err := s.st.ListAccounts(ctx)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		out := make([]store.Account, 0, len(accounts))
		for _, a := range accounts {
			if p.AllowsAccount(a.ID) {
				out = append(out, a)
			}
		}
		return map[string]any{"accounts": out}, nil

	case "cfoci_check_account_permissions":
		accID := strArg(args, "account_id")
		if accID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 account_id"}
		}
		if !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		if boolArg(args, "refresh") && s.hooks.CheckPermissions != nil {
			acc, err := s.st.GetAccount(ctx, accID)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
			}
			rep, err := s.hooks.CheckPermissions(ctx, acc)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			return map[string]any{"accountId": accID, "report": rep}, nil
		}
		rep, err := s.st.AccountPermissions(ctx, accID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		return map[string]any{"accountId": accID, "report": rep}, nil

	case "cfoci_list_instances":
		var accIDs []string
		if id := strArg(args, "account_id"); id != "" {
			if !p.AllowsAccount(id) {
				return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
			}
			accIDs = []string{id}
		} else if len(p.AccountIDs) > 0 {
			accIDs = p.AccountIDs
		}
		var regions, states []string
		if rg := strArg(args, "region"); rg != "" {
			regions = []string{rg}
		}
		if st := strArg(args, "state"); st != "" {
			states = []string{st}
		}
		items, err := s.st.ListInstances(ctx, store.InstanceFilter{
			AccountIDs:        accIDs,
			Regions:           regions,
			States:            states,
			Search:            strArg(args, "search"),
			IncludeTerminated: boolArg(args, "include_terminated"),
		})
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		return map[string]any{"instances": items}, nil

	case "cfoci_get_instance":
		instID := strArg(args, "instance_id")
		if instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 instance_id"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		if boolArg(args, "live") && s.instances != nil {
			if detail, err := s.instances.Detail(ctx, instID); err == nil {
				return detail, nil
			}
		}
		return inst, nil

	case "cfoci_get_instance_traffic":
		instID := strArg(args, "instance_id")
		if instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 instance_id"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		if s.hooks.TrafficForInstance == nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: "流量查询服务未挂载"}
		}
		res, err := s.hooks.TrafficForInstance(ctx, inst)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		return res, nil

	case "cfoci_get_billing_summary":
		refresh := boolArg(args, "refresh")
		var accounts []store.Account
		if id := strArg(args, "account_id"); id != "" {
			if !p.AllowsAccount(id) {
				return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
			}
			acc, err := s.st.GetAccount(ctx, id)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
			}
			accounts = []store.Account{*acc}
		} else {
			all, err := s.st.ListAccounts(ctx)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			for _, a := range all {
				if p.AllowsAccount(a.ID) {
					accounts = append(accounts, a)
				}
			}
		}
		if s.billing == nil {
			return map[string]any{"summaries": []any{}}, nil
		}
		return map[string]any{"summaries": s.billing.Summaries(ctx, accounts, refresh)}, nil

	case "cfoci_get_quota":
		accID := strArg(args, "account_id")
		if accID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 account_id"}
		}
		if !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, accID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if s.hooks.QuotaForAccount == nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: "配额查询服务未挂载"}
		}
		return s.hooks.QuotaForAccount(ctx, acc, boolArg(args, "refresh")), nil

	case "cfoci_list_network_resources":
		accID := strArg(args, "account_id")
		if accID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 account_id"}
		}
		if !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, accID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		client, err := s.ociClientFor(ctx, acc)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		region := ociclient.NormalizeRegion(strArg(args, "region"))
		if region == "" {
			region = acc.DefaultRegion
		}
		kind := strArg(args, "kind")
		if kind == "" {
			kind = "all"
		}
		out := map[string]any{"accountId": acc.ID, "region": region}
		if kind == "all" || kind == "vcns" {
			vcns, err := client.ListVcns(ctx, region, acc.CompartmentOCID)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			out["vcns"] = vcns
		}
		if kind == "all" || kind == "public_ips" {
			ips, err := client.ListPublicIPs(ctx, region, acc.CompartmentOCID, "REGION", "")
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			out["publicIps"] = ips
		}
		if kind == "all" || kind == "security_lists" {
			sls, err := client.ListSecurityLists(ctx, region, acc.CompartmentOCID, "")
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			out["securityLists"] = sls
		}
		return out, nil

	case "cfoci_list_automation_tasks":
		accID := strArg(args, "account_id")
		if accID != "" && !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		kind := strArg(args, "kind")
		if kind == "" {
			kind = "all"
		}
		out := map[string]any{}
		if kind == "all" || kind == "hunt" {
			hunts, err := s.st.ListHuntTasks(ctx)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			filtered := make([]store.HuntTask, 0, len(hunts))
			for _, h := range hunts {
				if p.AllowsAccount(h.AccountID) && (accID == "" || h.AccountID == accID) {
					filtered = append(filtered, h)
				}
			}
			out["huntTasks"] = filtered
		}
		if kind == "all" || kind == "ip_rotate" || kind == "resize" {
			filterKind := ""
			if kind == "ip_rotate" || kind == "resize" {
				filterKind = kind
			}
			autoTasks, err := s.st.ListAutomationTasks(ctx, store.AutomationFilter{Kind: filterKind, AccountID: accID})
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			filtered := make([]store.AutomationTask, 0, len(autoTasks))
			for _, t := range autoTasks {
				if p.AllowsAccount(t.AccountID) {
					filtered = append(filtered, t)
				}
			}
			out["automationTasks"] = filtered
		}
		if kind == "all" || kind == "capacity" {
			watches, err := s.st.ListCapacityWatches(ctx)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			filtered := make([]store.CapacityWatch, 0, len(watches))
			for _, w := range watches {
				if p.AllowsAccount(w.AccountID) && (accID == "" || w.AccountID == accID) {
					filtered = append(filtered, w)
				}
			}
			out["capacityWatches"] = filtered
		}
		return out, nil

	case "cfoci_list_jobs":
		limit := intArg(args, "limit", 50)
		jobs, err := s.st.ListJobs(ctx, boolArg(args, "active_only"), limit)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		out := make([]store.Job, 0, len(jobs))
		for _, j := range jobs {
			if j.AccountID == "" || p.AllowsAccount(j.AccountID) {
				out = append(out, j)
			}
		}
		return map[string]any{"jobs": out}, nil

	case "cfoci_list_audit_logs":
		accID := strArg(args, "account_id")
		if accID != "" && !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		entries, hasMore, err := s.st.ListAudit(ctx, store.AuditFilter{
			AccountID: accID,
			ActorKind: strArg(args, "actor_kind"),
			Action:    strArg(args, "action"),
			Limit:     intArg(args, "limit", 50),
		})
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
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
		return map[string]any{"entries": entries, "hasMore": hasMore}, nil

	// ---- 12 运维写工具（mcp:full）----
	case "cfoci_sync_instances":
		accID := strArg(args, "account_id")
		if accID != "" && !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		if accID == "" && len(p.AccountIDs) > 0 {
			reports := make([]*instancesvc.SyncReport, 0, len(p.AccountIDs))
			for _, id := range p.AccountIDs {
				rep, err := s.instances.SyncAccount(ctx, id)
				if err != nil {
					s.auditMCP(r, p, "mcp_sync_instances", id, id, err.Error(), store.ResultFail)
					return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
				}
				reports = append(reports, rep)
			}
			s.auditMCP(r, p, "mcp_sync_instances", "", "scoped", fmt.Sprintf("count=%d", len(reports)), store.ResultOK)
			return map[string]any{"reports": reports}, nil
		}
		var (
			rep *instancesvc.SyncReport
			err error
		)
		if accID != "" {
			rep, err = s.instances.SyncAccount(ctx, accID)
		} else {
			rep, err = s.instances.SyncAll(ctx)
		}
		if err != nil {
			s.auditMCP(r, p, "mcp_sync_instances", accID, accID, err.Error(), store.ResultFail)
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_sync_instances", accID, accID, fmt.Sprintf("instances=%d", rep.Instances), store.ResultOK)
		return rep, nil

	case "cfoci_instance_power_action":
		instID := strArg(args, "instance_id")
		action := strings.ToUpper(strArg(args, "action"))
		if instID == "" || action == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少 instance_id 或 action"}
		}
		switch action {
		case ociclient.ActionStart, ociclient.ActionStop, ociclient.ActionSoftStop, ociclient.ActionReset, ociclient.ActionSoftReset:
		default:
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "不支持的电源操作 action"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		updated, err := s.instances.Action(ctx, instID, action)
		if err != nil {
			s.auditMCP(r, p, "mcp_instance_power", inst.AccountID, inst.DisplayName, action+": "+err.Error(), store.ResultFail)
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_instance_power", inst.AccountID, inst.DisplayName, action, store.ResultOK)
		return map[string]any{"instance": updated}, nil

	case "cfoci_change_instance_ip":
		instID := strArg(args, "instance_id")
		if instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 instance_id"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, inst.AccountID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		client, err := s.ociClientFor(ctx, acc)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		compartment := firstNonEmpty(inst.CompartmentID, acc.CompartmentOCID, acc.TenancyOCID)
		res, err := netsvc.ChangePublicIP(ctx, client, inst.Region, inst.VnicID, compartment, netsvc.ChangePublicIPOptions{})
		if err != nil {
			s.auditMCP(r, p, "mcp_change_ip", inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		if s.hooks.RefreshInstanceNet != nil {
			s.hooks.RefreshInstanceNet(ctx, inst.ID, inst.AccountID)
		}
		s.auditMCP(r, p, "mcp_change_ip", inst.AccountID, inst.DisplayName, fmt.Sprintf("%s -> %s", res.OldIP, res.NewIP), store.ResultOK)
		return res, nil

	case "cfoci_toggle_amd_500m":
		instID := strArg(args, "instance_id")
		if instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 instance_id"}
		}
		if _, hasEnable := args["enable"]; !hasEnable {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 enable"}
		}
		enable := boolArg(args, "enable")
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, inst.AccountID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if s.hooks.ToggleNLB500M == nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: "NLB 500Mbps 服务未挂载"}
		}
		res, err := s.hooks.ToggleNLB500M(ctx, acc, inst, enable, intArg(args, "ssh_port", 22), boolArg(args, "allow_paid_fallback"))
		if err != nil {
			s.auditMCP(r, p, "mcp_toggle_amd_500m", inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
			if errors.Is(err, nlbsvc.ErrFreeQuotaExceeded) {
				return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
			}
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_toggle_amd_500m", inst.AccountID, inst.DisplayName, fmt.Sprintf("enable=%v", enable), store.ResultOK)
		return res, nil

	case "cfoci_create_hunt_task":
		accID := strArg(args, "account_id")
		shape := strArg(args, "shape")
		imageID := strArg(args, "image_id")
		if accID == "" || shape == "" || imageID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少 account_id、shape 或 image_id"}
		}
		if !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, accID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		region := ociclient.NormalizeRegion(strArg(args, "region"))
		if region == "" {
			region = acc.DefaultRegion
		}
		interval := intArg(args, "interval_seconds", huntsvc.DefaultIntervalSeconds)
		if interval < huntsvc.MinIntervalSeconds {
			interval = huntsvc.MinIntervalSeconds
		}
		autoNet := true
		if _, ok := args["auto_create_network"]; ok {
			autoNet = boolArg(args, "auto_create_network")
		}
		spec := huntsvc.Spec{
			DisplayName:       firstNonEmpty(strArg(args, "display_name"), strArg(args, "name"), "cf-oci-hunt"),
			Shape:             shape,
			Ocpus:             float32(floatArg(args, "ocpus", 4)),
			MemoryInGBs:       float32(floatArg(args, "memory_in_gbs", 24)),
			ImageID:           imageID,
			SubnetID:          strArg(args, "subnet_id"),
			AutoCreateNetwork: autoNet,
			AssignPublicIP:    true,
		}
		encoded, err := huntsvc.EncodeSpec(spec)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		task, err := s.st.CreateHuntTask(ctx, store.HuntTask{
			AccountID:        acc.ID,
			Region:           region,
			Name:             firstNonEmpty(strArg(args, "name"), spec.DisplayName),
			Spec:             encoded,
			State:            store.HuntRunning,
			IntervalSeconds:  interval,
			PrecheckCapacity: true,
			ExpiresAt:        time.Now().Add(7 * 24 * time.Hour),
			NextAt:           time.Now(),
		})
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_create_hunt", acc.ID, task.Name, task.Region, store.ResultOK)
		return map[string]any{"task": task}, nil

	case "cfoci_toggle_hunt_task":
		taskID := strArg(args, "task_id")
		action := strings.ToLower(strArg(args, "action"))
		var nextState string
		switch action {
		case "pause":
			nextState = store.HuntPaused
		case "resume":
			nextState = store.HuntRunning
		default:
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "action 仅支持 pause 或 resume"}
		}
		existing, err := s.st.GetHuntTask(ctx, taskID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(existing.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		updated, err := s.st.SetHuntState(ctx, taskID, nextState)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_toggle_hunt", updated.AccountID, updated.Name, nextState, store.ResultOK)
		return map[string]any{"task": updated}, nil

	case "cfoci_create_ip_rotate_task":
		accID := strArg(args, "account_id")
		instID := strArg(args, "instance_id")
		if accID == "" || instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少 account_id 或 instance_id"}
		}
		if !p.AllowsAccount(accID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		acc, err := s.st.GetAccount(ctx, accID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		region := ociclient.NormalizeRegion(strArg(args, "region"))
		if region == "" {
			region = acc.DefaultRegion
		}
		interval, err := autosvc.ValidateInterval(intArg(args, "interval_sec", 60), true)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		specRaw := json.RawMessage(`{}`)
		if rawObj, ok := args["spec"]; ok && rawObj != nil {
			if b, err := json.Marshal(rawObj); err == nil {
				specRaw = b
			}
		}
		specJSON, err := autosvc.NormalizeAndValidateSpec(store.AutoKindIPRotate, instID, specRaw)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		task, err := s.st.CreateAutomationTask(ctx, store.AutomationTask{
			Kind:         store.AutoKindIPRotate,
			AccountID:    acc.ID,
			Region:       region,
			InstanceID:   instID,
			InstanceName: firstNonEmpty(strArg(args, "instance_name"), instID),
			State:        store.AutoStateRunning,
			SpecJSON:     specJSON,
			IntervalSec:  interval,
			NextRunAt:    time.Now().Unix(),
		})
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_create_ip_rotate", acc.ID, task.InstanceName, task.ID, store.ResultOK)
		return map[string]any{"task": task}, nil

	case "cfoci_toggle_ip_rotate_task":
		taskID := strArg(args, "task_id")
		action := strings.ToLower(strArg(args, "action"))
		switch action {
		case "pause", "resume", "start", "run":
		default:
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "action 仅支持 pause、resume 或 run"}
		}
		existing, err := s.st.GetAutomationTask(ctx, taskID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(existing.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		if action == "run" {
			if s.auto == nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: "自动化调度服务未挂载"}
			}
			runCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
			defer cancel()
			updated, err := s.auto.RunNow(runCtx, taskID)
			if err != nil {
				s.auditMCP(r, p, "mcp_toggle_ip_rotate", existing.AccountID, existing.InstanceName, "run: "+err.Error(), store.ResultFail)
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			s.auditMCP(r, p, "mcp_toggle_ip_rotate", updated.AccountID, updated.InstanceName, fmt.Sprintf("action=run state=%s attempts=%d", updated.State, updated.Attempts), store.ResultOK)
			return map[string]any{"task": updated}, nil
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
		updated, err := s.st.UpdateAutomationTask(ctx, taskID, patch)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_toggle_ip_rotate", updated.AccountID, updated.InstanceName, nextState, store.ResultOK)
		return map[string]any{"task": updated}, nil

	case "cfoci_sync_cloudflare_dns":
		nameVal := firstNonEmpty(strArg(args, "name"), strArg(args, "record_name"))
		contentVal := firstNonEmpty(strArg(args, "content"), strArg(args, "ip"))
		if nameVal == "" || contentVal == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 name 或 content"}
		}
		if s.hooks.SyncCFDNS == nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: "Cloudflare DNS 同步服务未挂载"}
		}
		ipVer := ""
		switch strings.ToUpper(strArg(args, "type")) {
		case "AAAA":
			ipVer = "ipv6"
		case "A":
			ipVer = "ipv4"
		}
		var proxied *bool
		if _, hasProxied := args["proxied"]; hasProxied {
			v := boolArg(args, "proxied")
			proxied = &v
		}
		res, err := s.hooks.SyncCFDNS(ctx, cfclient.SyncDNSRequest{
			ZoneID:     strArg(args, "zone_id"),
			RecordName: nameVal,
			IP:         contentVal,
			IPVersion:  ipVer,
			Proxied:    proxied,
			TTL:        intArg(args, "ttl", 1),
		})
		if err != nil {
			s.auditMCP(r, p, "mcp_cf_dns_sync", "", nameVal, err.Error(), store.ResultFail)
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		recContent := contentVal
		if res.Record != nil {
			recContent = res.Record.Content
		}
		s.auditMCP(r, p, "mcp_cf_dns_sync", "", nameVal, res.Action+" -> "+recContent, store.ResultOK)
		return res, nil

	case "cfoci_check_cloudflare_token":
		if s.hooks.CheckCFToken == nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: "Cloudflare 体检服务未挂载"}
		}
		st, err := s.hooks.CheckCFToken(ctx)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_cf_token_check", "", "cloudflare", "", store.ResultOK)
		return st, nil

	case "cfoci_terminate_instance":
		instID := strArg(args, "instance_id")
		if instID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "缺少必填参数 instance_id"}
		}
		if !boolArg(args, "confirm") {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "终止实例为不可逆高危操作，必须显式传入 confirm: true"}
		}
		settings, err := s.st.Settings(ctx)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		if !settings.AllowTerminate {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "系统策略已禁用终止实例操作"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		preserve := boolArg(args, "preserve_boot_volume")
		if err := s.instances.Terminate(ctx, instID, preserve); err != nil {
			s.auditMCP(r, p, "mcp_terminate_instance", inst.AccountID, inst.DisplayName, err.Error(), store.ResultFail)
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		s.auditMCP(r, p, "mcp_terminate_instance", inst.AccountID, inst.DisplayName, fmt.Sprintf("preserveBoot=%v", preserve), store.ResultOK)
		return map[string]any{"terminated": true, "instanceId": instID}, nil

	case "cfoci_send_test_notification":
		title := firstNonEmpty(strArg(args, "title"), "CF-OCI MCP 测试通知")
		body := firstNonEmpty(strArg(args, "body"), "这是一条由 Streamable HTTP /mcp 触发的连通性测试消息。")
		var channels []store.Channel
		if id := strArg(args, "channel_id"); id != "" {
			ch, err := s.st.GetChannel(ctx, id)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
			}
			channels = []store.Channel{*ch}
		} else {
			all, err := s.st.ListChannels(ctx)
			if err != nil {
				return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
			}
			for _, ch := range all {
				if ch.Enabled {
					channels = append(channels, ch)
				}
			}
		}
		if len(channels) == 0 {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "尚未配置可用的通知渠道"}
		}
		results := make([]map[string]any, 0, len(channels))
		for i := range channels {
			ch := &channels[i]
			sendErr := s.notifier.Send(ctx, ch, notify.Message{Event: "test", Title: title, Body: body})
			errMsg := ""
			if sendErr != nil {
				errMsg = notify.ScrubError(sendErr.Error(), ch.Config)
			}
			_ = s.st.RecordChannelSend(ctx, ch.ID, errMsg)
			results = append(results, map[string]any{
				"channelId": ch.ID,
				"name":      ch.Name,
				"kind":      ch.Kind,
				"ok":        sendErr == nil,
				"error":     errMsg,
			})
		}
		s.auditMCP(r, p, "mcp_notification_test", "", fmt.Sprintf("%d channels", len(results)), "", store.ResultOK)
		return map[string]any{"results": results}, nil
	}

	return nil, &rpcError{Code: rpcCodeMethodNotFound, Message: fmt.Sprintf("未实现的工具: %s", name)}
}

// ---- Resources ----

func (s *Server) handleResourcesRead(ctx context.Context, p *auth.TokenPrincipal, rawParams json.RawMessage) (any, *rpcError) {
	var params struct {
		URI string `json:"uri"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil || strings.TrimSpace(params.URI) == "" {
		return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "resources/read 缺少 uri 参数"}
	}
	uri := strings.TrimSpace(params.URI)

	var (
		data   any
		rpcErr *rpcError
	)

	switch {
	case uri == "cfoci://overview":
		data, rpcErr = s.buildOverview(ctx, p)
	case uri == "cfoci://accounts":
		accounts, err := s.st.ListAccounts(ctx)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		out := make([]store.Account, 0, len(accounts))
		for _, a := range accounts {
			if p.AllowsAccount(a.ID) {
				out = append(out, a)
			}
		}
		data = map[string]any{"accounts": out}
	case uri == "cfoci://instances":
		filter := store.InstanceFilter{}
		if len(p.AccountIDs) > 0 {
			filter.AccountIDs = p.AccountIDs
		}
		items, err := s.st.ListInstances(ctx, filter)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
		}
		data = map[string]any{"instances": items}
	case uri == "cfoci://audit-logs":
		entries, hasMore, err := s.st.ListAudit(ctx, store.AuditFilter{Limit: 100})
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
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
		data = map[string]any{"entries": entries, "hasMore": hasMore}
	case strings.HasPrefix(uri, "cfoci://instances/"):
		instID := strings.TrimPrefix(uri, "cfoci://instances/")
		if instID == "" || instID == "{id}" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "请在 URI 中提供具体的实例 OCID"}
		}
		inst, err := s.st.GetInstance(ctx, instID)
		if err != nil {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: err.Error()}
		}
		if !p.AllowsAccount(inst.AccountID) {
			return nil, &rpcError{Code: rpcCodeForbidden, Message: "当前令牌无权访问指定账号"}
		}
		data = inst
	default:
		return nil, &rpcError{Code: rpcCodeInvalidParams, Message: fmt.Sprintf("未知的资源 URI: %s", uri)}
	}

	if rpcErr != nil {
		return nil, rpcErr
	}
	raw, _ := json.MarshalIndent(data, "", "  ")
	raw = i18n.RenderJSON(i18n.Default, raw)
	return map[string]any{
		"contents": []map[string]any{
			{
				"uri":      uri,
				"mimeType": "application/json",
				"text":     string(raw),
			},
		},
	}, nil
}

// ---- Prompts ----

func (s *Server) handlePromptsGet(rawParams json.RawMessage) (any, *rpcError) {
	var params struct {
		Name      string            `json:"name"`
		Arguments map[string]string `json:"arguments"`
	}
	if err := json.Unmarshal(rawParams, &params); err != nil || strings.TrimSpace(params.Name) == "" {
		return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "prompts/get 缺少 name 参数"}
	}
	args := params.Arguments
	if args == nil {
		args = map[string]string{}
	}

	switch strings.TrimSpace(params.Name) {
	case "oci-fleet-health-audit":
		scope := "全部授权 OCI 账号"
		if id := strings.TrimSpace(args["account_id"]); id != "" {
			scope = "账号 " + id
		}
		return map[string]any{
			"description": "跨账号 OCI 资产健康巡检",
			"messages": []map[string]any{
				{
					"role": "user",
					"content": map[string]any{
						"type": "text",
						"text": fmt.Sprintf("请针对 %s 执行一次完整的健康巡检：1) 调用 cfoci_get_overview 与 cfoci_list_accounts 核对凭据状态；2) 调用 cfoci_list_instances 检查异常 STOPPED 实例；3) 调用 cfoci_list_jobs 与 cfoci_list_automation_tasks 检查失败或阻塞的后台任务；4) 输出按风险分级（P0/P1/P2）的中文整改清单。", scope),
					},
				},
			},
		}, nil

	case "oci-free-tier-quota-review":
		scope := "全部授权 OCI 账号"
		if id := strings.TrimSpace(args["account_id"]); id != "" {
			scope = "账号 " + id
		}
		return map[string]any{
			"description": "永久免费额度与账单风控审查",
			"messages": []map[string]any{
				{
					"role": "user",
					"content": map[string]any{
						"type": "text",
						"text": fmt.Sprintf("请针对 %s 审查免费额度与潜在计费风险：1) 调用 cfoci_list_accounts 区分 FREE_TRIAL 与 PAY_AS_YOU_GO；2) 逐个调用 cfoci_get_quota 与 cfoci_get_billing_summary 检查 ARM OCPU/内存、E2.1.Micro、块存储与本月费用；3) 对高流量实例调用 cfoci_get_instance_traffic 核对 10TB 免费出站余量；4) 给出防反薅与降本建议。", scope),
					},
				},
			},
		}, nil

	case "oci-network-exposure-audit":
		accID := strings.TrimSpace(args["account_id"])
		if accID == "" {
			return nil, &rpcError{Code: rpcCodeInvalidParams, Message: "oci-network-exposure-audit 需要提供 account_id 参数"}
		}
		regionHint := "默认区域"
		if rg := strings.TrimSpace(args["region"]); rg != "" {
			regionHint = "区域 " + rg
		}
		return map[string]any{
			"description": "OCI 网络与安全列表暴露面审计",
			"messages": []map[string]any{
				{
					"role": "user",
					"content": map[string]any{
						"type": "text",
						"text": fmt.Sprintf("请审计账号 %s（%s）的网络暴露面：1) 调用 cfoci_list_network_resources 拉取全部 VCN、公网 IP 与安全列表；2) 标出所有 0.0.0.0/0 全端口放通规则及高危管理端口（22/3389/5432/6379 等）暴露；3) 检查是否存在缺少出站规则导致实例失联的安全列表；4) 给出最小权限收紧方案。", accID, regionHint),
					},
				},
			},
		}, nil

	default:
		return nil, &rpcError{Code: rpcCodeInvalidParams, Message: fmt.Sprintf("未知的 Prompt: %s", params.Name)}
	}
}

func (s *Server) buildOverview(ctx context.Context, p *auth.TokenPrincipal) (map[string]any, *rpcError) {
	accounts, err := s.st.ListAccounts(ctx)
	if err != nil {
		return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
	}
	allowedSet := make(map[string]struct{}, len(accounts))
	regionSet := map[string]struct{}{}
	var totalAcc, okCnt, errCnt, disabledCnt int
	for _, acc := range accounts {
		if !p.AllowsAccount(acc.ID) {
			continue
		}
		totalAcc++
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

	filter := store.InstanceFilter{}
	if len(p.AccountIDs) > 0 {
		filter.AccountIDs = p.AccountIDs
	}
	instances, err := s.st.ListInstances(ctx, filter)
	if err != nil {
		return nil, &rpcError{Code: rpcCodeInternalError, Message: err.Error()}
	}
	byState := map[string]int{}
	for _, inst := range instances {
		if _, ok := allowedSet[inst.AccountID]; ok {
			byState[inst.LifecycleState]++
		}
	}
	regions := make([]string, 0, len(regionSet))
	for rg := range regionSet {
		regions = append(regions, rg)
	}
	sort.Strings(regions)

	return map[string]any{
		"accounts": map[string]int{
			"total":    totalAcc,
			"ok":       okCnt,
			"error":    errCnt,
			"disabled": disabledCnt,
		},
		"instances": map[string]any{
			"total":   len(instances),
			"byState": byState,
		},
		"regions": regions,
	}, nil
}

func strArg(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if ok {
		return strings.TrimSpace(s)
	}
	return strings.TrimSpace(fmt.Sprint(v))
}

func boolArg(m map[string]any, key string) bool {
	v, ok := m[key]
	if !ok || v == nil {
		return false
	}
	switch t := v.(type) {
	case bool:
		return t
	case string:
		return strings.EqualFold(strings.TrimSpace(t), "true")
	default:
		return false
	}
}

func intArg(m map[string]any, key string, fallback int) int {
	v, ok := m[key]
	if !ok || v == nil {
		return fallback
	}
	switch t := v.(type) {
	case float64:
		return int(t)
	case int:
		return t
	case json.Number:
		if n, err := t.Int64(); err == nil {
			return int(n)
		}
	}
	return fallback
}

func floatArg(m map[string]any, key string, fallback float64) float64 {
	v, ok := m[key]
	if !ok || v == nil {
		return fallback
	}
	switch t := v.(type) {
	case float64:
		return t
	case int:
		return float64(t)
	case json.Number:
		if n, err := t.Float64(); err == nil {
			return n
		}
	}
	return fallback
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}
