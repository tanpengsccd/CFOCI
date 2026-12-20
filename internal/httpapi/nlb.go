package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/jobsvc"
	"ocicore/internal/nlbsvc"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

const (
	jobNLBEnable  = "instance.nlb_500m_enable"
	jobNLBDisable = "instance.nlb_500m_disable"
)

func (s *Server) resolveAccountClient(w http.ResponseWriter, r *http.Request, accountID, regionOverride string) (*ociclient.Client, *store.Account, string, bool) {
	acc, err := s.st.GetAccount(r.Context(), strings.TrimSpace(accountID))
	if err != nil {
		writeStoreError(w, err)
		return nil, nil, "", false
	}
	var client *ociclient.Client
	if s.testClientFor != nil {
		client, err = s.testClientFor(r.Context(), acc)
	} else {
		client, err = s.conns.For(r.Context(), acc)
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, "credentials", err.Error())
		return nil, nil, "", false
	}
	region := ociclient.NormalizeRegion(regionOverride)
	if region == "" {
		region = ociclient.NormalizeRegion(r.URL.Query().Get("region"))
	}
	if region == "" {
		region = acc.DefaultRegion
	}
	return client, acc, region, true
}

// GET /api/accounts/{id}/instances/{instanceId}/nlb-500m?region=...
func (s *Server) handleGetNLB500M(w http.ResponseWriter, r *http.Request) {
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), "")
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	if instanceID == "" {
		writeError(w, http.StatusBadRequest, "missing_instance", "缺少 instanceId")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	status, err := nlbsvc.Inspect(ctx, client, acc.CompartmentOCID, region, instanceID)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

type enableNLB500MRequest struct {
	Region            string `json:"region"`
	SSHPort           int    `json:"sshPort"`
	AllowPaidFallback bool   `json:"allowPaidFallback"`
}

// POST /api/accounts/{id}/instances/{instanceId}/nlb-500m/enable
func (s *Server) handleEnableNLB500M(w http.ResponseWriter, r *http.Request) {
	var req enableNLB500MRequest
	if !decodeOptionalJSON(w, r, &req) {
		return
	}
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	if instanceID == "" {
		writeError(w, http.StatusBadRequest, "missing_instance", "缺少 instanceId")
		return
	}
	if req.SSHPort < 0 || req.SSHPort > 65535 {
		writeError(w, http.StatusUnprocessableEntity, "invalid_ssh_port", "sshPort 必须在 1–65535 之间")
		return
	}

	// 前置同步检测免费 NLB 配额，防止误开付费 NLB。
	checkCtx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	st, err := nlbsvc.Inspect(checkCtx, client, acc.CompartmentOCID, region, instanceID)
	cancel()
	if err != nil {
		writeOCIError(w, err)
		return
	}
	if err := nlbsvc.CheckQuotaForEnable(st, req.AllowPaidFallback); errors.Is(err, nlbsvc.ErrFreeQuotaExceeded) {
		writeError(w, http.StatusUnprocessableEntity, "nlb_free_quota_exceeded", nlbsvc.ErrFreeQuotaExceeded.Error())
		return
	}

	instName := instanceID
	if cached, err := s.st.GetInstance(r.Context(), instanceID); err == nil && cached != nil && cached.DisplayName != "" {
		instName = cached.DisplayName
	}

	who := s.actorOf(r)
	job, err := s.jobs.Submit(jobsvc.Spec{
		Kind:       jobNLBEnable,
		Title:      fmt.Sprintf("开启 500Mbps 解锁（%s）", instName),
		AccountID:  acc.ID,
		InstanceID: instanceID,
		Timeout:    8 * time.Minute,
	}, func(ctx context.Context, p *jobsvc.Progress) (jobsvc.Outcome, error) {
		res, err := nlbsvc.Enable(ctx, client, nlbsvc.EnableOptions{
			Region:            region,
			CompartmentID:     acc.CompartmentOCID,
			InstanceID:        instanceID,
			InstanceName:      instName,
			SSHPort:           req.SSHPort,
			AllowPaidFallback: req.AllowPaidFallback,
			PollInterval:      s.nlbPollInterval,
		}, p)
		if err != nil {
			return jobsvc.Outcome{}, err
		}
		if s.resources != nil {
			s.resources.invalidate(acc.ID)
		}
		summary := "500Mbps NLB 已就绪"
		if res.PublicIP != "" {
			summary = fmt.Sprintf("500Mbps NLB 已就绪（公网 IP：%s）", res.PublicIP)
		}
		return jobsvc.Outcome{Summary: summary, Result: res}, nil
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}

	s.audit(who, store.AuditEntry{
		ActorKind: store.ActorKindSession,
		Action:    "nlb_500m_enable",
		AccountID: acc.ID,
		Target:    instanceID,
		Detail:    fmt.Sprintf("region=%s sshPort=%d allowPaid=%v jobId=%s", region, req.SSHPort, req.AllowPaidFallback, job.ID),
	})
	writeJSON(w, http.StatusAccepted, map[string]any{
		"jobId": job.ID,
		"job":   job,
	})
}

type disableNLB500MRequest struct {
	Region string `json:"region"`
	NLBID  string `json:"nlbId"`
}

// POST /api/accounts/{id}/instances/{instanceId}/nlb-500m/disable
func (s *Server) handleDisableNLB500M(w http.ResponseWriter, r *http.Request) {
	var req disableNLB500MRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	client, acc, region, ok := s.resolveAccountClient(w, r, r.PathValue("id"), req.Region)
	if !ok {
		return
	}
	instanceID := strings.TrimSpace(r.PathValue("instanceId"))
	nlbID := strings.TrimSpace(req.NLBID)
	if nlbID == "" {
		writeError(w, http.StatusUnprocessableEntity, "missing_nlb_id", "缺少 nlbId")
		return
	}

	who := s.actorOf(r)
	job, err := s.jobs.Submit(jobsvc.Spec{
		Kind:       jobNLBDisable,
		Title:      fmt.Sprintf("关闭 500Mbps 解锁（%s）", nlbID),
		AccountID:  acc.ID,
		InstanceID: instanceID,
		Timeout:    6 * time.Minute,
	}, func(ctx context.Context, p *jobsvc.Progress) (jobsvc.Outcome, error) {
		res, err := nlbsvc.Disable(ctx, client, region, nlbID, s.nlbPollInterval, p)
		if err != nil {
			return jobsvc.Outcome{}, err
		}
		if s.resources != nil {
			s.resources.invalidate(acc.ID)
		}
		return jobsvc.Outcome{Summary: "NLB 已删除", Result: res}, nil
	})
	if err != nil {
		writeStoreError(w, err)
		return
	}

	s.audit(who, store.AuditEntry{
		ActorKind: store.ActorKindSession,
		Action:    "nlb_500m_disable",
		AccountID: acc.ID,
		Target:    nlbID,
		Detail:    fmt.Sprintf("region=%s instanceId=%s jobId=%s", region, instanceID, job.ID),
	})
	writeJSON(w, http.StatusAccepted, map[string]any{
		"jobId": job.ID,
		"job":   job,
	})
}
