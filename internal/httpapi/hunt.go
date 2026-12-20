package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"ocicore/internal/huntsvc"
	"ocicore/internal/i18n"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
	"ocicore/internal/store"
)

// huntTaskDTO 是任务的对外表示。
//
// 比 store.HuntTask 多出账号别名与规格摘要：表格一行要能自解释，
// 让前端拿着 accountId 再去别处拼装只会多一次查找和一次不同步的机会。
type huntTaskDTO struct {
	store.HuntTask
	Shape       string   `json:"shape"`
	Ocpus       float32  `json:"ocpus"`
	MemoryGB    float32  `json:"memoryGb"`
	DisplayName string   `json:"displayName"`
	ADs         []string `json:"ads"`
}

func toHuntDTO(t store.HuntTask) huntTaskDTO {
	dto := huntTaskDTO{HuntTask: t, ADs: t.ADList()}
	if spec, err := huntsvc.DecodeSpec(t.Spec); err == nil {
		dto.Shape = spec.Shape
		dto.Ocpus = spec.Ocpus
		dto.MemoryGB = spec.MemoryInGBs
		dto.DisplayName = spec.DisplayName
	}
	return dto
}

func (s *Server) handleListHuntTasks(w http.ResponseWriter, r *http.Request) {
	tasks, err := s.st.ListHuntTasks(r.Context())
	if err != nil {
		writeStoreError(w, err)
		return
	}
	out := make([]huntTaskDTO, 0, len(tasks))
	for _, t := range tasks {
		out = append(out, toHuntDTO(t))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"tasks": out,
		"limits": map[string]any{
			"minIntervalSeconds":     huntsvc.MinIntervalSeconds,
			"defaultIntervalSeconds": huntsvc.DefaultIntervalSeconds,
			"warnIntervalSeconds":    huntsvc.WarnIntervalSeconds,
		},
	})
}

type createHuntRequest struct {
	AccountID string   `json:"accountId"`
	Region    string   `json:"region"`
	Name      string   `json:"name"`
	ADs       []string `json:"availabilityDomains"`

	IntervalSeconds int `json:"intervalSeconds"`
	MaxAttempts     int `json:"maxAttempts"`
	ExpiresInHours  int `json:"expiresInHours"`
	// PrecheckCapacity 用指针：不传时默认开，而 bool 零值是 false——
	// 那会让老前端建出来的任务静默关掉预检，行为悄悄变差。
	PrecheckCapacity *bool `json:"precheckCapacity"`

	// 创建参数，与创建实例表单一致。
	DisplayName  string  `json:"displayName"`
	Shape        string  `json:"shape"`
	Ocpus        float32 `json:"ocpus"`
	MemoryInGBs  float32 `json:"memoryInGbs"`
	ImageID      string  `json:"imageId"`
	BootVolumeGB int64   `json:"bootVolumeGb"`
	// BaselineOcpuUtilization 为空表示不突发。
	BaselineOcpuUtilization string `json:"baselineOcpuUtilization"`

	SubnetID          string `json:"subnetId"`
	AutoCreateNetwork bool   `json:"autoCreateNetwork"`
	AssignPublicIP    *bool  `json:"assignPublicIp"`
	EnableIPv6        bool   `json:"enableIpv6"`

	SSHPublicKey string `json:"sshPublicKey"`
	CloudInit    string `json:"cloudInit"`
}

// defaultExpiryHours 是不指定时的任务寿命。
//
// 默认给上限而不是"永不过期"：这个功能最容易出的事故不是抢不到，
// 而是用户建完就忘，一个任务在无人看管下持续调用 Oracle 好几个月。
const defaultExpiryHours = 7 * 24

func (s *Server) handleCreateHuntTask(w http.ResponseWriter, r *http.Request) {
	var req createHuntRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if req.AccountID == "" || req.Shape == "" || req.ImageID == "" {
		writeError(w, http.StatusBadRequest, "missing_fields",
			i18n.M("api.need_account_shape_image"))
		return
	}
	if strings.TrimSpace(req.DisplayName) == "" {
		writeError(w, http.StatusBadRequest, "missing_fields", i18n.M("api.name_required"))
		return
	}
	if req.SubnetID == "" && !req.AutoCreateNetwork {
		writeError(w, http.StatusBadRequest, "missing_subnet",
			i18n.M("api.hunt_need_subnet"))
		return
	}

	client, acc, err := s.conns.ForID(r.Context(), req.AccountID)
	if err != nil {
		writeError(w, http.StatusBadGateway, "credentials", err.Error())
		return
	}

	region := ociclient.NormalizeRegion(req.Region)
	if region == "" {
		region = acc.DefaultRegion
	}

	// 单账号只允许一个在跑。并行不会更快抢到——容量是账号级共享的，
	// 只会把同一个账号的请求量翻倍，正好撞在风控上。
	active, err := s.st.CountActiveHuntTasks(r.Context(), acc.ID)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if active > 0 {
		writeError(w, http.StatusConflict, "hunt_already_running",
			i18n.M("api.hunt_running"))
		return
	}

	// 规格校验放在创建时做一次，而不是留给每一轮尝试。
	// 参数写错的话，任务会安静地失败几百次，用户看到的只是"一直没抢到"。
	ad := ""
	if len(req.ADs) > 0 {
		ad = req.ADs[0]
	} else {
		ads, err := client.ListAvailabilityDomains(r.Context(), region, acc.CompartmentOCID)
		if err != nil {
			writeOCIError(w, err)
			return
		}
		if len(ads) == 0 {
			writeError(w, http.StatusBadRequest, "no_ad", i18n.M("api.no_ads"))
			return
		}
		ad = ads[0].Name
	}

	shapes, err := client.ListShapes(r.Context(), region, acc.CompartmentOCID, ad)
	if err != nil {
		writeOCIError(w, err)
		return
	}
	var target *ociclient.Shape
	for i := range shapes {
		if shapes[i].Shape == req.Shape {
			target = &shapes[i]
			break
		}
	}
	if target == nil {
		writeError(w, http.StatusBadRequest, "invalid_shape",
			i18n.M("api.shape_not_in_ad", req.Shape))
		return
	}
	if target.IsFlexible {
		cfg := ociclient.ShapeConfig{Ocpus: req.Ocpus, MemoryInGBs: req.MemoryInGBs,
			BaselineOcpuUtilization: req.BaselineOcpuUtilization}
		if err := ociclient.ValidateShapeConfig(target, cfg); err != nil {
			writeError(w, http.StatusBadRequest, "invalid_shape_config", err.Error())
			return
		}
	}

	assignPublic := true
	if req.AssignPublicIP != nil {
		assignPublic = *req.AssignPublicIP
	}

	spec, err := huntsvc.EncodeSpec(huntsvc.Spec{
		DisplayName:       strings.TrimSpace(req.DisplayName),
		Shape:             req.Shape,
		Ocpus:             req.Ocpus,
		MemoryInGBs:       req.MemoryInGBs,
		BaselineOcpu:      req.BaselineOcpuUtilization,
		ImageID:           req.ImageID,
		BootVolumeGB:      req.BootVolumeGB,
		SubnetID:          req.SubnetID,
		AutoCreateNetwork: req.AutoCreateNetwork,
		AssignPublicIP:    assignPublic,
		EnableIPv6:        req.EnableIPv6,
		SSHPublicKey:      req.SSHPublicKey,
		CloudInit:         req.CloudInit,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "encode_spec", err.Error())
		return
	}

	hours := req.ExpiresInHours
	if hours <= 0 {
		hours = defaultExpiryHours
	}
	interval := huntsvc.NormalizeInterval(req.IntervalSeconds)

	precheck := true
	if req.PrecheckCapacity != nil {
		precheck = *req.PrecheckCapacity
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = strings.TrimSpace(req.DisplayName)
	}

	task, err := s.st.CreateHuntTask(r.Context(), store.HuntTask{
		AccountID:        acc.ID,
		Region:           region,
		Name:             name,
		Spec:             spec,
		ADs:              strings.Join(req.ADs, ","),
		State:            store.HuntRunning,
		IntervalSeconds:  interval,
		PrecheckCapacity: precheck,
		MaxAttempts:      req.MaxAttempts,
		ExpiresAt:        time.Now().Add(time.Duration(hours) * time.Hour),
	})
	if err != nil {
		if errors.Is(err, store.ErrHuntAlreadyRunning) {
			writeError(w, http.StatusConflict, "hunt_already_running",
				i18n.M("api.hunt_running"))
			return
		}
		writeStoreError(w, err)
		return
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, Action: "hunt_create", AccountID: acc.ID,
		Target: name, Detail: i18n.M("api.hunt_detail", req.Shape, region, interval),
		IP: s.clientIP(r),
	})

	notice := i18n.M("api.hunt_started")
	if interval < huntsvc.WarnIntervalSeconds {
		notice += i18n.M("api.hunt_fast_warn", huntsvc.WarnIntervalSeconds)
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"task":   toHuntDTO(*task),
		"notice": notice,
	})
}

type batchHuntRequest struct {
	Items []createHuntRequest `json:"items"`
}

type batchHuntError struct {
	Index     int    `json:"index"`
	AccountID string `json:"accountId"`
	Code      string `json:"code"`
	Error     string `json:"error"`
}

// handleBatchCreateHuntTasks 批量跨账号/多可用域创建抢机任务，逐项预检并隔离单条错误。
//
// POST /api/hunt/batch
func (s *Server) handleBatchCreateHuntTasks(w http.ResponseWriter, r *http.Request) {
	var req batchHuntRequest
	if !decodeJSON(w, r, &req) {
		return
	}
	if len(req.Items) == 0 {
		writeError(w, http.StatusUnprocessableEntity, "empty_items", "items 不能为空")
		return
	}
	if len(req.Items) > 50 {
		writeError(w, http.StatusUnprocessableEntity, "too_many_items", "单次批量抢机最多提交 50 条")
		return
	}

	created := make([]huntTaskDTO, 0, len(req.Items))
	errs := make([]batchHuntError, 0)
	user := userFrom(r.Context())

	for i, item := range req.Items {
		item.AccountID = strings.TrimSpace(item.AccountID)
		item.Shape = strings.TrimSpace(item.Shape)
		item.ImageID = strings.TrimSpace(item.ImageID)
		item.DisplayName = strings.TrimSpace(item.DisplayName)

		if item.AccountID == "" || item.Shape == "" || item.DisplayName == "" {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: item.AccountID, Code: "missing_fields",
				Error: "accountId、displayName 与 shape 均为必填项",
			})
			continue
		}
		if strings.TrimSpace(item.SubnetID) == "" && !item.AutoCreateNetwork {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: item.AccountID, Code: "missing_subnet",
				Error: "未指定 subnetId 时必须启用 autoCreateNetwork",
			})
			continue
		}

		acc, err := s.st.GetAccount(r.Context(), item.AccountID)
		if err != nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: item.AccountID, Code: "account_not_found",
				Error: "目标账号不存在",
			})
			continue
		}

		var client *ociclient.Client
		if s.testClientFor != nil {
			client, err = s.testClientFor(r.Context(), acc)
		} else {
			client, err = s.conns.For(r.Context(), acc)
		}
		if err != nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: item.AccountID, Code: "credentials",
				Error: err.Error(),
			})
			continue
		}

		region := ociclient.NormalizeRegion(item.Region)
		if region == "" {
			region = acc.DefaultRegion
		}

		active, err := s.st.CountActiveHuntTasks(r.Context(), acc.ID)
		if err != nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: "internal",
				Error: err.Error(),
			})
			continue
		}
		if active > 0 {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: "hunt_already_running",
				Error: "该账号已存在运行中的抢机任务",
			})
			continue
		}

		ad := ""
		if len(item.ADs) > 0 {
			ad = strings.TrimSpace(item.ADs[0])
		} else {
			ads, err := client.ListAvailabilityDomains(r.Context(), region, acc.CompartmentOCID)
			if err != nil {
				errs = append(errs, batchHuntError{
					Index: i, AccountID: acc.ID, Code: "oci_error",
					Error: err.Error(),
				})
				continue
			}
			if len(ads) == 0 {
				errs = append(errs, batchHuntError{
					Index: i, AccountID: acc.ID, Code: "no_ad",
					Error: "当前区域未返回可用域",
				})
				continue
			}
			ad = ads[0].Name
		}

		shapes, err := client.ListShapes(r.Context(), region, acc.CompartmentOCID, ad)
		if err != nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: "oci_error",
				Error: err.Error(),
			})
			continue
		}
		var targetShape *ociclient.Shape
		for idx := range shapes {
			if shapes[idx].Shape == item.Shape {
				targetShape = &shapes[idx]
				break
			}
		}
		if targetShape == nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: "invalid_shape",
				Error: "可用域不支持指定规格：" + item.Shape,
			})
			continue
		}
		if targetShape.IsFlexible {
			cfg := ociclient.ShapeConfig{
				Ocpus:                   item.Ocpus,
				MemoryInGBs:             item.MemoryInGBs,
				BaselineOcpuUtilization: item.BaselineOcpuUtilization,
			}
			if err := ociclient.ValidateShapeConfig(targetShape, cfg); err != nil {
				errs = append(errs, batchHuntError{
					Index: i, AccountID: acc.ID, Code: "invalid_shape_config",
					Error: err.Error(),
				})
				continue
			}
		}

		// 留空 imageId 时按账号目标区域自动解析兼容该 Shape 的最新 Canonical Ubuntu 镜像。
		if item.ImageID == "" {
			resolvedID, err := resolveBatchDefaultUbuntuImage(r.Context(), client, acc.CompartmentOCID, region, item.Shape)
			if err != nil {
				errs = append(errs, batchHuntError{
					Index: i, AccountID: acc.ID, Code: "resolve_image_failed",
					Error: err.Error(),
				})
				continue
			}
			item.ImageID = resolvedID
		}

		assignPublic := true
		if item.AssignPublicIP != nil {
			assignPublic = *item.AssignPublicIP
		}
		spec, err := huntsvc.EncodeSpec(huntsvc.Spec{
			DisplayName:       item.DisplayName,
			Shape:             item.Shape,
			Ocpus:             item.Ocpus,
			MemoryInGBs:       item.MemoryInGBs,
			BaselineOcpu:      item.BaselineOcpuUtilization,
			ImageID:           item.ImageID,
			BootVolumeGB:      item.BootVolumeGB,
			SubnetID:          item.SubnetID,
			AutoCreateNetwork: item.AutoCreateNetwork,
			AssignPublicIP:    assignPublic,
			EnableIPv6:        item.EnableIPv6,
			SSHPublicKey:      item.SSHPublicKey,
			CloudInit:         item.CloudInit,
		})
		if err != nil {
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: "encode_spec",
				Error: err.Error(),
			})
			continue
		}

		hours := item.ExpiresInHours
		if hours <= 0 {
			hours = defaultExpiryHours
		}
		interval := huntsvc.NormalizeInterval(item.IntervalSeconds)
		precheck := true
		if item.PrecheckCapacity != nil {
			precheck = *item.PrecheckCapacity
		}
		name := strings.TrimSpace(item.Name)
		if name == "" {
			name = item.DisplayName
		}

		task, err := s.st.CreateHuntTask(r.Context(), store.HuntTask{
			AccountID:        acc.ID,
			Region:           region,
			Name:             name,
			Spec:             spec,
			ADs:              strings.Join(item.ADs, ","),
			State:            store.HuntRunning,
			IntervalSeconds:  interval,
			PrecheckCapacity: precheck,
			MaxAttempts:      item.MaxAttempts,
			ExpiresAt:        time.Now().Add(time.Duration(hours) * time.Hour),
		})
		if err != nil {
			code := "store_error"
			if errors.Is(err, store.ErrHuntAlreadyRunning) {
				code = "hunt_already_running"
			}
			errs = append(errs, batchHuntError{
				Index: i, AccountID: acc.ID, Code: code, Error: err.Error(),
			})
			continue
		}

		_ = s.st.Audit(r.Context(), store.AuditEntry{
			UserID: user.ID, ActorKind: store.ActorKindSession,
			Action: "hunt_batch_create", AccountID: acc.ID,
			Target: name, Detail: i18n.M("api.hunt_detail", item.Shape, region, interval),
			IP: s.clientIP(r),
		})
		created = append(created, toHuntDTO(*task))
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"created": created,
		"errors":  errs,
	})
}

// resolveBatchDefaultUbuntuImage 在批量抢机未显式指定 imageId 时，
// 按区域与目标 Shape 自动匹配最新的 Canonical Ubuntu 兼容镜像（优先标准版，其次 Minimal）。
func resolveBatchDefaultUbuntuImage(ctx context.Context, client *ociclient.Client, compartmentID, region, shape string) (string, error) {
	images, err := client.ListImages(ctx, ociclient.ListImagesOptions{
		CompartmentID:   compartmentID,
		Region:          region,
		OperatingSystem: "Canonical Ubuntu",
		Shape:           shape,
		Limit:           25,
	})
	if err != nil {
		return "", fmt.Errorf("自动解析区域 %s 兼容 %s 的 Ubuntu 镜像失败：%v", region, shape, err)
	}
	if len(images) == 0 {
		return "", fmt.Errorf("未在区域 %s 找到兼容 %s 的 Canonical Ubuntu 镜像，请手动填写 imageId", region, shape)
	}
	// OCI 返回按 TIMECREATED DESC 排序：优先挑选最新的标准版 Ubuntu，避免误选 Minimal。
	for _, img := range images {
		if img.ID == "" {
			continue
		}
		if !strings.Contains(strings.ToLower(img.DisplayName), "minimal") {
			return img.ID, nil
		}
	}
	for _, img := range images {
		if img.ID != "" {
			return img.ID, nil
		}
	}
	return "", fmt.Errorf("未在区域 %s 找到可用的 Canonical Ubuntu 镜像 ID，请手动填写 imageId", region)
}

func (s *Server) handleSetHuntState(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	action := r.PathValue("action")

	var state string
	switch action {
	case "pause":
		state = store.HuntPaused
	case "resume":
		state = store.HuntRunning
	default:
		writeError(w, http.StatusBadRequest, "bad_action", i18n.M("api.hunt_bad_action"))
		return
	}

	task, err := s.st.SetHuntState(r.Context(), id, state)
	if errors.Is(err, store.ErrHuntNotFound) {
		writeError(w, http.StatusNotFound, "not_found", i18n.M("api.hunt_missing"))
		return
	}
	if errors.Is(err, store.ErrHuntAlreadyRunning) {
		writeError(w, http.StatusConflict, "hunt_already_running",
			i18n.M("api.hunt_running"))
		return
	}
	if errors.Is(err, store.ErrHuntInvalidState) {
		writeError(w, http.StatusConflict, "invalid_state", err.Error())
		return
	}
	if err != nil {
		writeStoreError(w, err)
		return
	}
	if state == store.HuntPaused && s.hunter != nil {
		s.hunter.CancelTask(id)
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, Action: "hunt_" + action, AccountID: task.AccountID,
		Target: task.Name, IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{"task": toHuntDTO(*task)})
}

func (s *Server) handleDeleteHuntTask(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")

	// 先读一次拿名字与账号，删完就查不到了，审计日志会缺关键信息。
	task, err := s.st.GetHuntTask(r.Context(), id)
	if errors.Is(err, store.ErrHuntNotFound) {
		writeError(w, http.StatusNotFound, "not_found", i18n.M("api.hunt_missing"))
		return
	}
	if err != nil {
		writeStoreError(w, err)
		return
	}

	if err := s.st.DeleteHuntTask(r.Context(), id); err != nil {
		if errors.Is(err, store.ErrHuntNotFound) {
			writeError(w, http.StatusNotFound, "not_found", i18n.M("api.hunt_missing"))
			return
		}
		writeStoreError(w, err)
		return
	}
	if s.hunter != nil {
		s.hunter.CancelTask(id)
	}

	user := userFrom(r.Context())
	_ = s.st.Audit(r.Context(), store.AuditEntry{
		UserID: user.ID, Action: "hunt_delete", AccountID: task.AccountID,
		Target: task.Name, IP: s.clientIP(r),
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"notice": i18n.M("api.hunt_deleted"),
	})
}

// ---- 调度器回调 ----

// RunHunter 启动容量守候的调度循环，直到 ctx 结束。
func (s *Server) RunHunter(ctx context.Context) { s.hunter.Run(ctx) }

// onHuntLaunched 在抢到实例后把它并入实例缓存。
//
// 不做这一步的话，实例要等到下一轮全量同步（默认 5 分钟）才会出现在列表里，
// 而用户刚收到"抢到了"的通知——那 5 分钟里他会以为通知是假的。
func (s *Server) onHuntLaunched(ctx context.Context, task *store.HuntTask,
	inst *ociclient.Instance, region, subnetID, imageID string) {

	if s.instances == nil {
		return
	}
	row := store.Instance{
		ID:                 inst.ID,
		AccountID:          task.AccountID,
		Region:             region,
		CompartmentID:      inst.CompartmentID,
		DisplayName:        inst.DisplayName,
		AvailabilityDomain: inst.AvailabilityDomain,
		FaultDomain:        inst.FaultDomain,
		Shape:              inst.Shape,
		LifecycleState:     inst.LifecycleState,
		ImageID:            imageID,
		SubnetID:           subnetID,
		TimeCreated:        inst.TimeCreated,
	}
	// 「实例已就绪」的提示里要给出 SSH 命令，用户名取决于镜像系统。
	if client, _, err := s.conns.ForID(ctx, task.AccountID); err == nil {
		row.ImageOS = s.instances.ImageOS(ctx, client, region, imageID)
	}
	if inst.ShapeConfig != nil {
		row.Ocpus = float64(inst.ShapeConfig.Ocpus)
		row.MemoryGB = float64(inst.ShapeConfig.MemoryInGBs)
		row.BaselineOcpu = inst.ShapeConfig.BaselineOcpuUtilization
	}
	if err := s.st.UpsertInstance(ctx, row); err != nil {
		slog.Warn("守候：写入实例缓存失败", "instance", inst.ID, "err", err)
		return
	}
	// 起轮询，等它从 PROVISIONING 落定并拿到公网 IP。
	s.instances.Watch(inst.ID)
	s.instances.Bus().Publish(instanceUpdatedEvent(&row))
}

// onHuntEvent 把守候的关键节点推到通知渠道。
//
// 这个功能的价值就在于"人不用盯着"，那么结果必须主动送达；
// 只写进面板等于要求用户定期回来看，等于没做。
func (s *Server) onHuntEvent(ctx context.Context, event, title, body string) {
	s.pruneHuntTasksOnce(ctx)
	ev := notify.EventHuntStopped
	if event == "hunt.succeeded" {
		ev = notify.EventHuntSucceeded
	}
	s.notifier.Dispatch(ctx, notify.Message{Event: ev, Title: title, Body: body})
}
