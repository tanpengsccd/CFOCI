package autosvc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/netip"
	"strings"
	"sync"
	"time"

	"ocicore/internal/cfclient"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
	"ocicore/internal/ociconn"
	"ocicore/internal/store"
)

const (
	// TickInterval 是后台调度循环的唤醒周期。
	TickInterval = 5 * time.Second
	// lockDurationSec 是单轮执行持有的 SQLite 乐观锁租期（3 分钟），防止进程崩溃永久死锁。
	lockDurationSec = 180
	// reservedReleaseWaitSec 是预留 IP 第一阶段删除后等待配额释放的时长（60 秒）。
	reservedReleaseWaitSec = 60
	// resizeTransitionalDeferSec 是实例处于 STOPPING/STARTING 等过渡态时的自动延后时长（30 秒）。
	resizeTransitionalDeferSec = 30
)

// ErrTaskLocked 表示该任务正由其他调度轮次持有锁执行中。
var ErrTaskLocked = errors.New("autosvc: 任务正在执行中，请稍后重试")

// DNSSyncer 抽象 Cloudflare DNS 同步能力，便于服务解耦与离线单测。
type DNSSyncer interface {
	SyncDNS(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error)
}

// DNSSyncFunc 适配器。
type DNSSyncFunc func(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error)

func (f DNSSyncFunc) SyncDNS(ctx context.Context, req cfclient.SyncDNSRequest) (*cfclient.SyncDNSResult, error) {
	return f(ctx, req)
}

// Deps 聚合 Service 所需依赖。
type Deps struct {
	Store     *store.Store
	Conns     *ociconn.Factory
	Notifier  *notify.Dispatcher
	DNSSync   DNSSyncer
	CIDRStore *CIDRStore
	// ClientFor 允许测试注入自定义 OCI 客户端工厂；为 nil 时默认使用 Conns.ForID。
	ClientFor func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error)
	// OnInstanceMutated 在实例 IP 或配置成功变更后回调（如刷新实例缓存）。
	OnInstanceMutated func(ctx context.Context, instanceID, accountID string)
	// Now 供测试注入确定性时钟。
	Now func() time.Time
}

// Service 是自动化任务（按 CIDR 换 IP 与定时升配）的后台调度与执行引擎。
type Service struct {
	st        *store.Store
	conns     *ociconn.Factory
	notifier  *notify.Dispatcher
	dnsSync   DNSSyncer
	cidrs     *CIDRStore
	clientFor func(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error)
	onMutated func(ctx context.Context, instanceID, accountID string)
	now       func() time.Time

	sem chan struct{}
	wg  sync.WaitGroup
}

// New 构造自动化任务服务。
func New(deps Deps) *Service {
	cidrs := deps.CIDRStore
	if cidrs == nil {
		cidrs = NewCIDRStore("", nil)
	}
	nowFn := deps.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Service{
		st:        deps.Store,
		conns:     deps.Conns,
		notifier:  deps.Notifier,
		dnsSync:   deps.DNSSync,
		cidrs:     cidrs,
		clientFor: deps.ClientFor,
		onMutated: deps.OnInstanceMutated,
		now:       nowFn,
		sem:       make(chan struct{}, 4),
	}
}

// CIDRStore 返回内置的 OCI CIDR 段缓存库。
func (s *Service) CIDRStore() *CIDRStore { return s.cidrs }

// Run 启动后台调度循环，直到 ctx 取消并等待在途任务排空。
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(TickInterval)
	defer ticker.Stop()

	for {
		s.dispatchDue(ctx)
		select {
		case <-ctx.Done():
			s.wg.Wait()
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) dispatchDue(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	tasks, err := s.st.ListDueAutomationTasks(ctx, s.now().Unix(), 16)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("autosvc: 查询到期自动化任务失败", "err", err)
		}
		return
	}
	for _, task := range tasks {
		t := task
		select {
		case s.sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() { <-s.sem }()
			runCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			defer cancel()
			if _, err := s.executeTask(runCtx, &t, false); err != nil && !errors.Is(err, ErrTaskLocked) {
				slog.Warn("autosvc: 执行自动化任务异常", "task", t.ID, "kind", t.Kind, "err", err)
			}
		}()
	}
}

// RunNow 立即单次执行指定任务并返回最新状态（使用 SQLite 乐观锁防重入）。
func (s *Service) RunNow(ctx context.Context, id string) (*store.AutomationTask, error) {
	task, err := s.st.GetAutomationTask(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.executeTask(ctx, task, true)
}

func (s *Service) resolveClient(ctx context.Context, accountID string) (*ociclient.Client, *store.Account, error) {
	if s.clientFor != nil {
		return s.clientFor(ctx, accountID)
	}
	if s.conns == nil {
		return nil, nil, errors.New("autosvc: OCI 连接工厂未初始化")
	}
	return s.conns.ForID(ctx, accountID)
}

func (s *Service) executeTask(ctx context.Context, task *store.AutomationTask, manual bool) (*store.AutomationTask, error) {
	now := s.now().Unix()
	locked, err := s.st.AcquireAutomationLock(ctx, task.ID, now, now+lockDurationSec)
	if err != nil {
		return nil, err
	}
	if !locked {
		return nil, ErrTaskLocked
	}
	// 兜底释放锁：若 RecordAutomationRun 之前发生异常返回，不残留锁。
	recorded := false
	defer func() {
		if !recorded {
			_ = s.st.ReleaseAutomationLock(context.Background(), task.ID)
		}
	}()

	// 拿到锁后重读最新行，避免与并发 PATCH 竞态。
	fresh, err := s.st.GetAutomationTask(ctx, task.ID)
	if err != nil {
		return nil, err
	}
	if !manual && fresh.State != store.AutoStateRunning {
		return fresh, nil
	}

	// 禁止底层 ociclient 对 429 自动长时间睡眠：由调度器显式计算退避并落库 next_run_at。
	execCtx := ociclient.WithNoThrottleRetry(ctx)

	var upd store.AutomationRunUpdate
	switch fresh.Kind {
	case store.AutoKindIPRotate:
		upd = s.runIPRotate(execCtx, fresh)
	case store.AutoKindResize:
		upd = s.runResize(execCtx, fresh)
	default:
		upd = store.AutomationRunUpdate{
			State:       store.AutoStateFailed,
			Attempts:    fresh.Attempts + 1,
			LastIP:      fresh.LastIP,
			LastError:   fmt.Sprintf("不支持的任务类型: %s", fresh.Kind),
			LastMessage: "任务配置异常已停止",
		}
	}

	updated, err := s.st.RecordAutomationRun(context.Background(), fresh.ID, upd)
	if err != nil {
		return nil, err
	}
	recorded = true
	return updated, nil
}

func (s *Service) runIPRotate(ctx context.Context, task *store.AutomationTask) store.AutomationRunUpdate {
	now := s.now().Unix()
	interval := task.IntervalSec
	if interval < MinIntervalSec {
		interval = DefaultIntervalSec
	}
	base := store.AutomationRunUpdate{
		State:     store.AutoStateRunning,
		Attempts:  task.Attempts + 1,
		LastIP:    task.LastIP,
		NextRunAt: now + int64(interval),
	}

	var sp IPRotateSpec
	if err := json.Unmarshal([]byte(task.SpecJSON), &sp); err != nil {
		base.State = store.AutoStateFailed
		base.LastError = "解析任务参数失败: " + err.Error()
		base.LastMessage = "任务参数损坏"
		return base
	}
	if sp.IPVersion == "" {
		sp.IPVersion = IPVersionV4
	}
	wantV6 := sp.IPVersion == IPVersionV6
	prefixes, _, err := ValidateCIDRs(sp.CIDRList, wantV6)
	if err != nil {
		base.State = store.AutoStateFailed
		base.LastError = err.Error()
		base.LastMessage = "CIDR 参数非法"
		return base
	}

	client, acc, err := s.resolveClient(ctx, task.AccountID)
	if err != nil {
		base.LastError = err.Error()
		base.LastMessage = "获取 OCI 客户端失败，等待下轮重试"
		return base
	}

	region := ociclient.NormalizeRegion(task.Region)
	if region == "" {
		region = acc.DefaultRegion
	}

	var upd store.AutomationRunUpdate
	switch sp.IPVersion {
	case IPVersionV4:
		upd = s.runIPRotateV4(ctx, client, acc, region, task, &sp, prefixes, base, now, interval)
	case IPVersionV6:
		upd = s.runIPRotateV6(ctx, client, acc, region, task, &sp, prefixes, base, now, interval)
	case IPVersionReserved:
		upd = s.runIPRotateReserved(ctx, client, acc, region, task, &sp, prefixes, base, now, interval)
	default:
		base.State = store.AutoStateFailed
		base.LastError = "不支持的 ipVersion: " + sp.IPVersion
		return base
	}
	return s.applyIPRotateMaxAttempts(ctx, task, &sp, upd)
}

func (s *Service) applyIPRotateMaxAttempts(ctx context.Context, task *store.AutomationTask, sp *IPRotateSpec, upd store.AutomationRunUpdate) store.AutomationRunUpdate {
	if sp == nil || sp.MaxAttempts <= 0 {
		return upd
	}
	// 仅在仍计划继续重试、且非预留 IP 阶段 1 等待重建态时触发上限终止，防止删除旧预留 IP 后无人重建。
	if upd.State != store.AutoStateRunning || sp.ReservedPhase == ReservedPhaseAwaitCreate {
		return upd
	}
	if upd.Attempts < sp.MaxAttempts {
		return upd
	}
	upd.State = store.AutoStateFailed
	upd.NextRunAt = 0
	reason := fmt.Sprintf("已达到最大尝试次数上限（%d/%d），仍未命中目标 CIDR，任务已自动停止", upd.Attempts, sp.MaxAttempts)
	if upd.LastIP != "" {
		reason = fmt.Sprintf("已达到最大尝试次数上限（%d/%d，末次 IP：%s），仍未命中目标 CIDR，任务已自动停止", upd.Attempts, sp.MaxAttempts, upd.LastIP)
	}
	upd.LastMessage = reason
	if upd.LastError == "" {
		upd.LastError = reason
	}
	if s.notifier != nil {
		title := fmt.Sprintf("自动换 IP 达到最大尝试次数已停止（%d/%d）", upd.Attempts, sp.MaxAttempts)
		if task.InstanceName != "" {
			title = fmt.Sprintf("[%s] %s", task.InstanceName, title)
		}
		s.notifier.Dispatch(ctx, notify.Message{
			Event: notify.EventDangerOperation,
			Title: title,
			Body:  reason,
			Fields: map[string]string{
				"实例": task.InstanceName,
				"区域": task.Region,
			},
		})
	}
	return upd
}

func (s *Service) resolvePrimaryPrivateIP(ctx context.Context, client *ociclient.Client, acc *store.Account, region, instanceID string, sp *IPRotateSpec) (vnicID, privateIPID string, err error) {
	vnicID = strings.TrimSpace(sp.VnicID)
	privateIPID = strings.TrimSpace(sp.PrivateIPID)
	if privateIPID != "" && vnicID != "" {
		return vnicID, privateIPID, nil
	}
	if vnicID == "" && instanceID != "" {
		if s.st != nil {
			if inst, e := s.st.GetInstance(ctx, instanceID); e == nil && inst != nil && inst.VnicID != "" {
				vnicID = inst.VnicID
			}
		}
		if vnicID == "" {
			atts, e := client.ListVnicAttachments(ctx, region, acc.CompartmentOCID, instanceID)
			if e != nil {
				return "", "", e
			}
			for _, att := range atts {
				if att.LifecycleState == "ATTACHED" && att.VnicID != "" {
					vnicID = att.VnicID
					break
				}
			}
		}
	}
	if vnicID == "" {
		return "", "", errors.New("未找到目标实例的主网卡 VNIC")
	}
	if privateIPID == "" {
		privs, e := client.ListPrivateIPs(ctx, region, vnicID)
		if e != nil {
			return vnicID, "", e
		}
		for _, p := range privs {
			if p.IsPrimary {
				privateIPID = p.ID
				break
			}
		}
		if privateIPID == "" && len(privs) > 0 {
			privateIPID = privs[0].ID
		}
	}
	if privateIPID == "" {
		return vnicID, "", errors.New("未找到目标网卡的主私网 IP")
	}
	return vnicID, privateIPID, nil
}

func (s *Service) handleOCIAutoError(err error, sp *IPRotateSpec, base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {
	if apiErr, ok := ociclient.AsAPIError(err); ok {
		switch apiErr.Class {
		case ociclient.ClassThrottled:
			backoff := Backoff429Sec(sp.Consecutive429Count)
			sp.Consecutive429Count++
			if raw, mErr := json.Marshal(sp); mErr == nil {
				str := string(raw)
				base.SpecJSON = &str
			}
			base.State = store.AutoStateRunning
			base.NextRunAt = now + int64(backoff)
			base.LastError = err.Error()
			base.LastMessage = fmt.Sprintf("触发 OCI 限流（429），指数退避 %ds 后重试", backoff)
			return base
		case ociclient.ClassQuotaExceeded:
			base.State = store.AutoStateRunning
			base.NextRunAt = now + reservedReleaseWaitSec
			base.LastError = err.Error()
			base.LastMessage = "配额暂未释放（LimitExceeded），60s 后重试"
			return base
		case ociclient.ClassAuthFailed:
			base.State = store.AutoStateFailed
			base.LastError = err.Error()
			base.LastMessage = "OCI 认证失败，任务已停止"
			return base
		}
	}
	base.State = store.AutoStateRunning
	base.NextRunAt = now + int64(interval)
	base.LastError = err.Error()
	base.LastMessage = "执行失败，等待下轮重试"
	return base
}

func (s *Service) runIPRotateV4(ctx context.Context, client *ociclient.Client, acc *store.Account, region string,
	task *store.AutomationTask, sp *IPRotateSpec, prefixes []netip.Prefix,
	base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {

	_, privID, err := s.resolvePrimaryPrivateIP(ctx, client, acc, region, task.InstanceID, sp)
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}

	curPub, err := client.GetPublicIPByPrivateIP(ctx, region, privID)
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}
	if curPub != nil {
		if curPub.Lifetime == ociclient.PublicIPReserved {
			empty := ""
			if _, err := client.UpdatePublicIP(ctx, region, curPub.ID, ociclient.UpdatePublicIPRequest{PrivateIPID: &empty}); err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
		} else {
			if err := client.DeletePublicIP(ctx, region, curPub.ID); err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
		}
	}

	newPub, err := client.CreatePublicIP(ctx, region, acc.CompartmentOCID, ociclient.PublicIPEphemeral, privID, "")
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}

	sp.Consecutive429Count = 0
	if raw, err := json.Marshal(sp); err == nil {
		str := string(raw)
		base.SpecJSON = &str
	}
	return s.finalizeRotatedIP(ctx, task, sp, newPub.IPAddress, IPVersionV4, prefixes, base, now, interval)
}

func (s *Service) runIPRotateV6(ctx context.Context, client *ociclient.Client, acc *store.Account, region string,
	task *store.AutomationTask, sp *IPRotateSpec, prefixes []netip.Prefix,
	base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {

	vnicID, _, err := s.resolvePrimaryPrivateIP(ctx, client, acc, region, task.InstanceID, sp)
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}

	existing, err := client.ListIpv6s(ctx, region, vnicID)
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}
	for _, v6 := range existing {
		if v6.ID != "" {
			if err := client.DeleteIpv6(ctx, region, v6.ID); err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
		}
	}

	created, err := client.CreateIpv6(ctx, region, vnicID)
	if err != nil {
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}

	sp.Consecutive429Count = 0
	if raw, err := json.Marshal(sp); err == nil {
		str := string(raw)
		base.SpecJSON = &str
	}
	return s.finalizeRotatedIP(ctx, task, sp, created.IPAddress, IPVersionV6, prefixes, base, now, interval)
}

// runIPRotateReserved 实现预留公网 IP 的两阶段换 IP 状态机：
// 阶段 1：删除旧预留 IP 释放配额，落库 ReservedPhase="await_create" 并等待 60s；
// 阶段 2：重新创建预留 IP（若绑定实例则回绑私网 IP），并校验是否命中目标 CIDR。
func (s *Service) runIPRotateReserved(ctx context.Context, client *ociclient.Client, acc *store.Account, region string,
	task *store.AutomationTask, sp *IPRotateSpec, prefixes []netip.Prefix,
	base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {

	if sp.ReservedPhase != ReservedPhaseAwaitCreate {
		// 阶段 1：定位并删除旧预留 IP，释放配额后等待 60s。
		oldIPID := strings.TrimSpace(sp.ReservedIPID)
		if oldIPID == "" && task.InstanceID != "" {
			vnicID, privID, err := s.resolvePrimaryPrivateIP(ctx, client, acc, region, task.InstanceID, sp)
			if err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
			sp.VnicID = vnicID
			sp.PrivateIPID = privID
			curPub, err := client.GetPublicIPByPrivateIP(ctx, region, privID)
			if err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
			if curPub != nil && curPub.Lifetime == ociclient.PublicIPReserved {
				oldIPID = curPub.ID
			}
		} else if oldIPID != "" && sp.PrivateIPID == "" {
			if pub, err := client.GetPublicIP(ctx, region, oldIPID); err == nil && pub != nil {
				if pub.PrivateIPID != "" {
					sp.PrivateIPID = pub.PrivateIPID
				}
			}
		}

		if oldIPID != "" {
			if err := client.DeletePublicIP(ctx, region, oldIPID); err != nil {
				return s.handleOCIAutoError(err, sp, base, now, interval)
			}
			sp.ReservedIPID = ""
			sp.ReservedPhase = ReservedPhaseAwaitCreate
			sp.Consecutive429Count = 0
			if raw, err := json.Marshal(sp); err == nil {
				str := string(raw)
				base.SpecJSON = &str
			}
			base.State = store.AutoStateRunning
			base.NextRunAt = now + reservedReleaseWaitSec
			base.LastError = ""
			base.LastMessage = fmt.Sprintf("阶段 1/2：已删除旧预留 IP（%s），等待 %ds 释放配额后重建", oldIPID, reservedReleaseWaitSec)
			return base
		}
		// 原本没有旧预留 IP，直接进入阶段 2 创建。
		sp.ReservedPhase = ReservedPhaseAwaitCreate
	}

	// 阶段 2：创建新预留 IP 并回绑私网槽位（若有）。
	privID := strings.TrimSpace(sp.PrivateIPID)
	if privID == "" && task.InstanceID != "" {
		if vnicID, pID, err := s.resolvePrimaryPrivateIP(ctx, client, acc, region, task.InstanceID, sp); err == nil {
			sp.VnicID = vnicID
			sp.PrivateIPID = pID
			privID = pID
		}
	}

	newPub, err := client.CreatePublicIP(ctx, region, acc.CompartmentOCID, ociclient.PublicIPReserved, privID, "")
	if err != nil {
		// 保留 await_create 状态，下一轮直接重试创建。
		if raw, mErr := json.Marshal(sp); mErr == nil {
			str := string(raw)
			base.SpecJSON = &str
		}
		return s.handleOCIAutoError(err, sp, base, now, interval)
	}

	sp.ReservedIPID = newPub.ID
	sp.ReservedPhase = ""
	sp.Consecutive429Count = 0
	if raw, err := json.Marshal(sp); err == nil {
		str := string(raw)
		base.SpecJSON = &str
	}
	return s.finalizeRotatedIP(ctx, task, sp, newPub.IPAddress, IPVersionV4, prefixes, base, now, interval)
}

func (s *Service) finalizeRotatedIP(ctx context.Context, task *store.AutomationTask, sp *IPRotateSpec,
	newIP, dnsIPVer string, prefixes []netip.Prefix,
	base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {

	base.LastIP = newIP
	base.LastError = ""

	if s.onMutated != nil && task.InstanceID != "" {
		s.onMutated(ctx, task.InstanceID, task.AccountID)
	}

	if !MatchesAnyCIDR(newIP, prefixes) {
		base.State = store.AutoStateRunning
		base.NextRunAt = now + int64(interval)
		base.LastMessage = fmt.Sprintf("已获取新 IP %s，未命中目标 CIDR，%ds 后继续重试", newIP, interval)
		return base
	}

	base.State = store.AutoStateSucceeded
	base.NextRunAt = 0
	msg := fmt.Sprintf("换 IP 成功并命中目标 CIDR：%s", newIP)

	// 命中目标 CIDR 后自动联动同步 Cloudflare DNS 记录。
	if sp.DNSRecord != "" && s.dnsSync != nil {
		syncRes, err := s.dnsSync.SyncDNS(ctx, cfclient.SyncDNSRequest{
			RecordName: sp.DNSRecord,
			IP:         newIP,
			IPVersion:  dnsIPVer,
			ZoneID:     sp.DNSZoneID,
			Proxied:    sp.DNSProxied,
			TTL:        sp.DNSTTL,
		})
		if err != nil {
			base.LastError = "Cloudflare DNS 同步失败: " + err.Error()
			msg += fmt.Sprintf("（CF DNS %s 同步失败：%v）", sp.DNSRecord, err)
		} else {
			msg += fmt.Sprintf("；已同步 Cloudflare DNS %s（%s）", syncRes.Record.Name, syncRes.Action)
		}
	}

	base.LastMessage = msg
	if s.notifier != nil {
		title := fmt.Sprintf("自动换 IP 命中目标段：%s", newIP)
		if task.InstanceName != "" {
			title = fmt.Sprintf("[%s] 自动换 IP 成功：%s", task.InstanceName, newIP)
		}
		s.notifier.Dispatch(ctx, notify.Message{
			Event: notify.EventDangerOperation,
			Title: title,
			Body:  msg,
			Fields: map[string]string{
				"实例": task.InstanceName,
				"区域": task.Region,
				"新IP": newIP,
			},
		})
	}
	return base
}

func (s *Service) runResize(ctx context.Context, task *store.AutomationTask) store.AutomationRunUpdate {
	now := s.now().Unix()
	interval := task.IntervalSec
	if interval < MinIntervalSec {
		interval = DefaultIntervalSec
	}
	base := store.AutomationRunUpdate{
		State:     store.AutoStateRunning,
		Attempts:  task.Attempts + 1,
		LastIP:    task.LastIP,
		NextRunAt: now + int64(interval),
	}

	var sp ResizeSpec
	if err := json.Unmarshal([]byte(task.SpecJSON), &sp); err != nil {
		base.State = store.AutoStateFailed
		base.LastError = "解析升配参数失败: " + err.Error()
		base.LastMessage = "任务参数损坏"
		return base
	}

	client, acc, err := s.resolveClient(ctx, task.AccountID)
	if err != nil {
		base.LastError = err.Error()
		base.LastMessage = "获取 OCI 客户端失败，等待下轮重试"
		return base
	}

	region := ociclient.NormalizeRegion(task.Region)
	if region == "" {
		region = acc.DefaultRegion
	}

	// 检查实例状态：处于 STOPPING / STARTING 等过渡态自动延后 30s。
	inst, err := client.GetInstance(ctx, region, task.InstanceID)
	if err != nil {
		return s.handleResizeError(err, &sp, base, now, interval)
	}
	if ociclient.IsTransitionalState(inst.LifecycleState) {
		base.State = store.AutoStateRunning
		base.NextRunAt = now + resizeTransitionalDeferSec
		base.LastError = ""
		base.LastMessage = fmt.Sprintf("实例处于过渡态（%s），自动延后 %ds 重试", inst.LifecycleState, resizeTransitionalDeferSec)
		return base
	}

	req := ociclient.UpdateInstanceRequest{
		Shape: sp.TargetShape,
	}
	if sp.TargetOcpus > 0 || sp.TargetMemoryGB > 0 || sp.BaselineOcpu != "" {
		req.ShapeConfig = &ociclient.ShapeConfig{
			Ocpus:                   sp.TargetOcpus,
			MemoryInGBs:             sp.TargetMemoryGB,
			BaselineOcpuUtilization: sp.BaselineOcpu,
		}
	}

	if _, err := client.UpdateInstance(ctx, region, task.InstanceID, req); err != nil {
		return s.handleResizeError(err, &sp, base, now, interval)
	}

	sp.Consecutive429Count = 0
	targetCount := sp.TargetCount
	if targetCount <= 0 {
		targetCount = 1
	}
	sp.CompletedCount++
	if raw, err := json.Marshal(sp); err == nil {
		str := string(raw)
		base.SpecJSON = &str
	}
	base.LastError = ""
	if sp.CompletedCount < targetCount {
		base.State = store.AutoStateRunning
		base.NextRunAt = now + int64(interval)
		base.LastMessage = fmt.Sprintf("已完成第 %d/%d 次升配提交（%.1f OCPU / %.1f GB），%ds 后继续下一次", sp.CompletedCount, targetCount, sp.TargetOcpus, sp.TargetMemoryGB, interval)
	} else {
		base.State = store.AutoStateSucceeded
		base.NextRunAt = 0
		base.LastMessage = fmt.Sprintf("定时升配/改配提交成功（%.1f OCPU / %.1f GB）", sp.TargetOcpus, sp.TargetMemoryGB)
		if targetCount > 1 {
			base.LastMessage = fmt.Sprintf("已完成全部 %d/%d 次定时升配/改配（%.1f OCPU / %.1f GB）", sp.CompletedCount, targetCount, sp.TargetOcpus, sp.TargetMemoryGB)
		}
	}

	if s.onMutated != nil && task.InstanceID != "" {
		s.onMutated(ctx, task.InstanceID, task.AccountID)
	}
	if s.notifier != nil {
		s.notifier.Dispatch(ctx, notify.Message{
			Event: notify.EventDangerOperation,
			Title: fmt.Sprintf("[%s] 定时升配成功", task.InstanceName),
			Body:  base.LastMessage,
			Fields: map[string]string{
				"实例": task.InstanceName,
				"区域": region,
			},
		})
	}
	return base
}

func (s *Service) handleResizeError(err error, sp *ResizeSpec, base store.AutomationRunUpdate, now int64, interval int) store.AutomationRunUpdate {
	if apiErr, ok := ociclient.AsAPIError(err); ok {
		switch apiErr.Class {
		case ociclient.ClassOutOfCapacity:
			base.State = store.AutoStateRunning
			base.NextRunAt = now + int64(interval)
			base.LastError = err.Error()
			base.LastMessage = fmt.Sprintf("宿主机容量不足，%ds 后自动排队重试", interval)
			return base
		case ociclient.ClassThrottled:
			backoff := Backoff429Sec(sp.Consecutive429Count)
			sp.Consecutive429Count++
			if raw, mErr := json.Marshal(sp); mErr == nil {
				str := string(raw)
				base.SpecJSON = &str
			}
			base.State = store.AutoStateRunning
			base.NextRunAt = now + int64(backoff)
			base.LastError = err.Error()
			base.LastMessage = fmt.Sprintf("触发 OCI 限流（429），指数退避 %ds 后重试", backoff)
			return base
		case ociclient.ClassConflict:
			base.State = store.AutoStateRunning
			base.NextRunAt = now + resizeTransitionalDeferSec
			base.LastError = err.Error()
			base.LastMessage = fmt.Sprintf("实例状态冲突（%s），自动延后 %ds 重试", apiErr.Code, resizeTransitionalDeferSec)
			return base
		case ociclient.ClassAuthFailed, ociclient.ClassBadRequest:
			base.State = store.AutoStateFailed
			base.LastError = err.Error()
			base.LastMessage = "参数或权限错误，任务已停止"
			return base
		}
	}
	base.State = store.AutoStateRunning
	base.NextRunAt = now + int64(interval)
	base.LastError = err.Error()
	base.LastMessage = "升配请求失败，等待下轮重试"
	return base
}
