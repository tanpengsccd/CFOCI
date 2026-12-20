package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/autosvc"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// RunAutomation 启动按 CIDR 换 IP 与定时升配的后台调度循环，直到 ctx 取消。
func (s *Server) RunAutomation(ctx context.Context) {
	if s.auto != nil {
		s.auto.Run(ctx)
	}
}

// GET /api/oci-cidrs?region=...
func (s *Server) handleOCICIDRs(w http.ResponseWriter, r *http.Request) {
	region := strings.TrimSpace(r.URL.Query().Get("region"))
	if region == "" {
		writeError(w, http.StatusBadRequest, "missing_region", "缺少 region 查询参数")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := s.auto.CIDRStore().GetRegionCIDRs(ctx, region)
	if err != nil {
		if errors.Is(err, autosvc.ErrValidation) {
			writeError(w, http.StatusUnprocessableEntity, "invalid_region", err.Error())
			return
		}
		writeError(w, http.StatusBadGateway, "cidr_fetch_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// GET /api/automation/tasks?kind=ip_rotate|resize&accountId=&state=
func (s *Server) handleListAutomationTasks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	filter := store.AutomationFilter{
		Kind:      strings.TrimSpace(q.Get("kind")),
		AccountID: strings.TrimSpace(q.Get("accountId")),
		State:     strings.TrimSpace(q.Get("state")),
	}
	if filter.Kind != "" && !store.ValidAutomationKind(filter.Kind) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_kind", "kind 仅支持 ip_rotate 或 resize")
		return
	}
	if filter.State != "" && !store.ValidAutomationState(filter.State) {
		writeError(w, http.StatusUnprocessableEntity, "invalid_state", "state 仅支持 running / paused / succeeded / failed")
		return
	}
	items, err := s.st.ListAutomationTasks(r.Context(), filter)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

type createAutomationTaskRequest struct {
	Kind         string          `json:"kind"`
	AccountID    string          `json:"accountId"`
	Region       string          `json:"region"`
	InstanceID   string          `json:"instanceId"`
	InstanceName string          `json:"instanceName"`
	State        string          `json:"state"`
	Spec         json.RawMessage `json:"spec"`
	IntervalSec  int             `json:"intervalSec"`
}

// POST /api/automation/tasks
func (s *Server) handleCreateAutomationTask(w http.ResponseWriter, r *http.Request) {
	var req createAutomationTaskRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	req.Kind = strings.TrimSpace(req.Kind)
	req.AccountID = strings.TrimSpace(req.AccountID)
	req.InstanceID = strings.TrimSpace(req.InstanceID)
	req.InstanceName = strings.TrimSpace(req.InstanceName)

	if req.AccountID == "" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_input", "缺少 accountId")
		return
	}
	acc, err := s.st.GetAccount(r.Context(), req.AccountID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "账号不存在")
			return
		}
		writeStoreError(w, err)
		return
	}

	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = acc.DefaultRegion
	}
	if region == "" {
		writeError(w, http.StatusUnprocessableEntity, "invalid_region", "无法确定目标区域")
		return
	}

	interval, err := autosvc.ValidateInterval(req.IntervalSec, true)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_interval", err.Error())
		return
	}

	specJSON, err := autosvc.NormalizeAndValidateSpec(req.Kind, req.InstanceID, req.Spec)
	if err != nil {
		writeError(w, http.StatusUnprocessableEntity, "invalid_spec", err.Error())
		return
	}

	state := strings.TrimSpace(req.State)
	if state == "" {
		state = store.AutoStateRunning
	}
	if state != store.AutoStateRunning && state != store.AutoStatePaused {
		writeError(w, http.StatusUnprocessableEntity, "invalid_state", "新建任务 state 仅允许 running 或 paused")
		return
	}

	instanceName := req.InstanceName
	if instanceName == "" && req.InstanceID != "" {
		if inst, err := s.st.GetInstance(r.Context(), req.InstanceID); err == nil && inst != nil {
			instanceName = inst.DisplayName
		}
	}

	created, err := s.st.CreateAutomationTask(r.Context(), store.AutomationTask{
		Kind:         req.Kind,
		AccountID:    acc.ID,
		Region:       region,
		InstanceID:   req.InstanceID,
		InstanceName: instanceName,
		State:        state,
		SpecJSON:     specJSON,
		IntervalSec:  interval,
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "automation_task_create", AccountID: acc.ID,
		Target: created.ID,
		Detail: fmt.Sprintf("kind=%s region=%s instance=%s interval=%ds", created.Kind, created.Region, created.InstanceID, created.IntervalSec),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusCreated, map[string]any{"item": created})
}

type patchAutomationTaskRequest struct {
	State        *string          `json:"state"`
	Spec         *json.RawMessage `json:"spec"`
	IntervalSec  *int             `json:"intervalSec"`
	InstanceName *string          `json:"instanceName"`
}

// PATCH /api/automation/tasks/{id}
func (s *Server) handleUpdateAutomationTask(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	existing, err := s.st.GetAutomationTask(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrAutomationNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "自动化任务不存在")
			return
		}
		writeStoreError(w, err)
		return
	}

	var req patchAutomationTaskRequest
	if !decodeJSON(w, r, &req) {
		return
	}

	var patch store.AutomationPatch
	if req.State != nil {
		st := strings.TrimSpace(*req.State)
		if st != store.AutoStateRunning && st != store.AutoStatePaused {
			writeError(w, http.StatusUnprocessableEntity, "invalid_state", "仅允许将 state 切换为 running 或 paused")
			return
		}
		patch.State = &st
		if st == store.AutoStateRunning && existing.State != store.AutoStateRunning {
			now := time.Now().Unix()
			patch.NextRunAt = &now
		}
	}
	if req.IntervalSec != nil {
		interval, err := autosvc.ValidateInterval(*req.IntervalSec, false)
		if err != nil {
			writeError(w, http.StatusUnprocessableEntity, "invalid_interval", err.Error())
			return
		}
		patch.IntervalSec = &interval
	}
	if req.Spec != nil {
		specJSON, err := autosvc.NormalizeAndValidateSpec(existing.Kind, existing.InstanceID, *req.Spec)
		if err != nil {
			writeError(w, http.StatusUnprocessableEntity, "invalid_spec", err.Error())
			return
		}
		patch.SpecJSON = &specJSON
	}
	if req.InstanceName != nil {
		name := strings.TrimSpace(*req.InstanceName)
		patch.InstanceName = &name
	}

	updated, err := s.st.UpdateAutomationTask(r.Context(), id, patch)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "automation_task_update", AccountID: updated.AccountID,
		Target: updated.ID,
		Detail: fmt.Sprintf("state=%s interval=%ds", updated.State, updated.IntervalSec),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"item": updated})
}

// POST /api/automation/tasks/{id}/run
func (s *Server) handleRunAutomationTask(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	updated, err := s.auto.RunNow(ctx, id)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrAutomationNotFound):
			writeError(w, http.StatusNotFound, "not_found", "自动化任务不存在")
		case errors.Is(err, autosvc.ErrTaskLocked):
			writeError(w, http.StatusConflict, "task_locked", err.Error())
		default:
			writeStoreError(w, err)
		}
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "automation_task_run", AccountID: updated.AccountID,
		Target: updated.ID,
		Detail: fmt.Sprintf("state=%s attempts=%d lastIp=%s", updated.State, updated.Attempts, updated.LastIP),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"item": updated})
}

// DELETE /api/automation/tasks/{id}
func (s *Server) handleDeleteAutomationTask(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	existing, err := s.st.GetAutomationTask(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrAutomationNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "自动化任务不存在")
			return
		}
		writeStoreError(w, err)
		return
	}
	if err := s.st.DeleteAutomationTask(r.Context(), id); err != nil {
		writeStoreError(w, err)
		return
	}
	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, ActorKind: store.ActorKindSession,
		Action: "automation_task_delete", AccountID: existing.AccountID,
		Target: existing.ID,
		Detail: fmt.Sprintf("kind=%s instance=%s", existing.Kind, existing.InstanceID),
		IP:     s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
