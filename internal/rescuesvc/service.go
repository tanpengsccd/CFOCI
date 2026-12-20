// Package rescuesvc 实现一键自动救砖 / 缩小硬盘的 9 步安全状态机编排。
//
// 安全红线：
//   - 严禁任何硬编码密码；random_password 模式使用 crypto/rand 生成 20 位高熵随机密码；
//   - 严禁将明文密码输出至普通日志、任务步骤文本、审计日志或外部通知推送；
//   - keepBackupVolume 默认 true，且必须在确认原卷全量备份进入 AVAILABLE 后才允许删除原卷。
package rescuesvc

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	"ocicore/internal/jobsvc"
	"ocicore/internal/notify"
	"ocicore/internal/ociclient"
)

const (
	AuthModeSSHKey         = "ssh_key"
	AuthModeRandomPassword = "random_password"

	DefaultTargetBootSizeGB = 47
	DefaultTempShape        = "VM.Standard.E2.1.Micro"
	RandomPasswordLength    = 20

	defaultPollInterval = 3 * time.Second
	defaultInitWait     = 5 * time.Second
	defaultWaitTimeout  = 15 * time.Minute
)

var (
	// ErrConfirmPhraseMismatch 表示 confirmInstanceName 与目标实例名不完全一致。
	ErrConfirmPhraseMismatch = errors.New("确认实例名与目标实例显示名不一致")
	// ErrValidation 表示请求参数未通过静态校验。
	ErrValidation = errors.New("rescuesvc: 参数校验失败")
)

// Request 描述一键自动救砖 / 缩小硬盘请求参数。
type Request struct {
	Region              string `json:"region"`
	TargetBootSizeGB    int64  `json:"targetBootSizeGb,omitempty"`
	AuthMode            string `json:"authMode"` // ssh_key | random_password
	SSHPublicKey        string `json:"sshPublicKey,omitempty"`
	KeepBackupVolume    *bool  `json:"keepBackupVolume,omitempty"` // 缺省 true
	TempShape           string `json:"tempShape,omitempty"`
	ConfirmInstanceName string `json:"confirmInstanceName"`
}

// KeepBackup 返回是否保留原引导卷全量备份（缺省为 true）。
func (r Request) KeepBackup() bool {
	if r.KeepBackupVolume == nil {
		return true
	}
	return *r.KeepBackupVolume
}

// ValidateRequest 对请求体执行同步前置校验（确认名精确一致、认证模式与 SSH 公钥格式校验）。
func ValidateRequest(req Request, expectedInstanceName string) error {
	if expectedInstanceName == "" || req.ConfirmInstanceName != expectedInstanceName {
		return fmt.Errorf("%w（期望 %q）", ErrConfirmPhraseMismatch, expectedInstanceName)
	}
	mode := strings.TrimSpace(req.AuthMode)
	switch mode {
	case AuthModeSSHKey:
		pub := strings.TrimSpace(req.SSHPublicKey)
		if pub == "" {
			return fmt.Errorf("%w: ssh_key 模式必须提供合法的 SSH 公钥", ErrValidation)
		}
		if _, _, _, _, err := ssh.ParseAuthorizedKey([]byte(pub)); err != nil {
			return fmt.Errorf("%w: SSH 公钥格式无效: %v", ErrValidation, err)
		}
	case AuthModeRandomPassword:
		// 合法：执行期将使用 crypto/rand 生成 20 位高熵密码。
	default:
		return fmt.Errorf("%w: 不支持的 authMode %q（仅支持 ssh_key 或 random_password）", ErrValidation, req.AuthMode)
	}
	if req.TargetBootSizeGB != 0 && (req.TargetBootSizeGB < 47 || req.TargetBootSizeGB > 32768) {
		return fmt.Errorf("%w: targetBootSizeGb 必须在 47–32768 之间", ErrValidation)
	}
	return nil
}

// GenerateRandomPassword 使用 crypto/rand 生成指定长度（至少 20 位）的高熵随机密码，
// 保证同时包含大写字母、小写字母、数字与安全符号，杜绝任何硬编码口令。
func GenerateRandomPassword(length int) (string, error) {
	if length < RandomPasswordLength {
		length = RandomPasswordLength
	}
	const (
		upper   = "ABCDEFGHJKLMNPQRSTUVWXYZ"
		lower   = "abcdefghijkmnopqrstuvwxyz"
		digits  = "23456789"
		symbols = "!@#$%^&*-_=+"
		all     = upper + lower + digits + symbols
	)

	pick := func(charset string) (byte, error) {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(charset))))
		if err != nil {
			return 0, err
		}
		return charset[n.Int64()], nil
	}

	buf := make([]byte, length)
	required := []string{upper, lower, digits, symbols}
	for i, set := range required {
		ch, err := pick(set)
		if err != nil {
			return "", fmt.Errorf("rescuesvc: 生成随机密码失败: %w", err)
		}
		buf[i] = ch
	}
	for i := len(required); i < length; i++ {
		ch, err := pick(all)
		if err != nil {
			return "", fmt.Errorf("rescuesvc: 生成随机密码失败: %w", err)
		}
		buf[i] = ch
	}
	// Fisher-Yates 洗牌打散前 4 个必选字符的位置
	for i := len(buf) - 1; i > 0; i-- {
		jBig, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			return "", fmt.Errorf("rescuesvc: 打散随机密码失败: %w", err)
		}
		j := int(jBig.Int64())
		buf[i], buf[j] = buf[j], buf[i]
	}
	return string(buf), nil
}

// Options 控制 9 步自动救砖执行上下文。
type Options struct {
	Region        string
	CompartmentID string
	AccountAlias  string
	InstanceID    string
	Request       Request
	Notifier      *notify.Dispatcher
	PollInterval  time.Duration
	InitWait      time.Duration
}

// Result 是 9 步自动救砖完成后的结构化结果。
// GeneratedPassword 仅在 random_password 模式下于受鉴权的 Job Result 中单次返回，绝不写入日志或通知。
type Result struct {
	InstanceID        string   `json:"instanceId"`
	InstanceName      string   `json:"instanceName"`
	Region            string   `json:"region"`
	OldBootVolumeID   string   `json:"oldBootVolumeId"`
	NewBootVolumeID   string   `json:"newBootVolumeId"`
	BackupID          string   `json:"backupId"`
	BackupKept        bool     `json:"backupKept"`
	AuthMode          string   `json:"authMode"`
	GeneratedPassword string   `json:"generatedPassword,omitempty"`
	Steps             []string `json:"steps"`
}

// Run 执行完整的 9 步安全自动救砖/缩小硬盘状态机。
func Run(ctx context.Context, client *ociclient.Client, opts Options, p *jobsvc.Progress) (*Result, error) {
	pollInterval := opts.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultPollInterval
	}
	initWait := opts.InitWait
	if initWait <= 0 {
		initWait = defaultInitWait
	}
	compartmentID := opts.CompartmentID
	if compartmentID == "" {
		compartmentID = client.TenancyOCID()
	}
	targetSize := opts.Request.TargetBootSizeGB
	if targetSize <= 0 {
		targetSize = DefaultTargetBootSizeGB
	}
	tempShape := strings.TrimSpace(opts.Request.TempShape)
	if tempShape == "" {
		tempShape = DefaultTempShape
	}
	keepBackup := opts.Request.KeepBackup()

	inst, err := client.GetInstance(ctx, opts.Region, opts.InstanceID)
	if err != nil {
		return nil, fmt.Errorf("rescuesvc: 读取目标实例失败: %w", err)
	}
	if err := ValidateRequest(opts.Request, inst.DisplayName); err != nil {
		return nil, err
	}

	res := &Result{
		InstanceID:   inst.ID,
		InstanceName: inst.DisplayName,
		Region:       opts.Region,
		BackupKept:   keepBackup,
		AuthMode:     opts.Request.AuthMode,
	}

	recordStep := func(text string, pct int) {
		res.Steps = append(res.Steps, text)
		if p != nil {
			p.Step(text)
			if pct > 0 {
				p.Set(pct)
			}
		}
	}

	failWithRollback := func(stepNo int, stage string, cause error) (*Result, error) {
		guidance := "失败回滚指引：原引导卷尚未被删除，可直接重新启动实例。"
		if res.BackupID != "" {
			guidance = fmt.Sprintf(
				"失败回滚指引：原引导卷全量备份 %s 已安全保留，请前往块存储备份页由此备份恢复引导卷，并将其重新挂载至实例 %s。",
				res.BackupID, inst.ID,
			)
		}
		msg := fmt.Sprintf("（%d/9）%s失败：%v；%s", stepNo, stage, cause, guidance)
		recordStep(msg, 0)
		return res, fmt.Errorf("%s", msg)
	}

	// 解析目标实例引导卷与主子网。
	bootAtts, err := client.ListBootVolumeAttachments(ctx, opts.Region, compartmentID, inst.AvailabilityDomain, inst.ID)
	if err != nil {
		return failWithRollback(1, "查询引导卷挂载关系", err)
	}
	var bootAtt *ociclient.BootVolumeAttachment
	for i := range bootAtts {
		if strings.EqualFold(bootAtts[i].LifecycleState, "ATTACHED") {
			bootAtt = &bootAtts[i]
			break
		}
	}
	if bootAtt == nil {
		return failWithRollback(1, "查询引导卷挂载关系", errors.New("未找到已挂载的引导卷"))
	}
	res.OldBootVolumeID = bootAtt.BootVolumeID

	vnicAtts, err := client.ListVnicAttachments(ctx, opts.Region, compartmentID, inst.ID)
	if err != nil {
		return failWithRollback(1, "查询实例子网信息", err)
	}
	subnetID := ""
	for _, va := range vnicAtts {
		if strings.EqualFold(va.LifecycleState, "ATTACHED") && va.SubnetID != "" {
			subnetID = va.SubnetID
			break
		}
	}
	if subnetID == "" {
		return failWithRollback(1, "查询实例子网信息", errors.New("未找到实例所属子网"))
	}

	// Step 1/9: 停机
	recordStep("（1/9）正在停止目标实例并等待引导卷就绪", 10)
	if !strings.EqualFold(inst.LifecycleState, ociclient.LifecycleStopped) {
		if _, err := client.InstanceAction(ctx, opts.Region, inst.ID, ociclient.ActionStop); err != nil {
			return failWithRollback(1, "停止实例", err)
		}
		if err := waitInstanceState(ctx, client, opts.Region, inst.ID, ociclient.LifecycleStopped, pollInterval); err != nil {
			return failWithRollback(1, "等待实例停机", err)
		}
	}
	if err := waitBootVolumeState(ctx, client, opts.Region, bootAtt.BootVolumeID, ociclient.VolumeAvailable, pollInterval); err != nil {
		return failWithRollback(1, "等待原引导卷 AVAILABLE", err)
	}
	recordStep("（1/9）实例已停机，原引导卷处于 AVAILABLE", 15)

	// Step 2/9: 全量备份原卷
	recordStep("（2/9）正在创建原引导卷全量备份（用于故障兜底恢复）", 20)
	backup, err := client.CreateBootVolumeBackup(ctx, opts.Region, ociclient.CreateBootVolumeBackupRequest{
		BootVolumeID: bootAtt.BootVolumeID,
		DisplayName:  fmt.Sprintf("rescue-backup-%s", inst.DisplayName),
		Type:         "FULL",
	})
	if err != nil {
		return failWithRollback(2, "创建原引导卷全量备份", err)
	}
	res.BackupID = backup.ID
	recordStep(fmt.Sprintf("（2/9）已发起原引导卷全量备份：%s", backup.ID), 25)

	// Step 3/9: 分离原卷并确保备份达到 AVAILABLE
	recordStep("（3/9）正在分离原引导卷并等待全量备份落盘完成", 32)
	if err := client.DetachBootVolume(ctx, opts.Region, bootAtt.ID); err != nil {
		return failWithRollback(3, "分离原引导卷", err)
	}
	if err := waitBootVolumeBackupAvailable(ctx, client, opts.Region, backup.ID, pollInterval); err != nil {
		return failWithRollback(3, "等待原引导卷全量备份 AVAILABLE", err)
	}
	recordStep("（3/9）原引导卷已分离且全量备份已进入 AVAILABLE", 40)

	// Step 4/9: 删除原卷（仅在备份确认 AVAILABLE 后才允许执行）
	recordStep("（4/9）正在删除原引导卷以释放存储额度", 45)
	if err := client.DeleteBootVolume(ctx, opts.Region, bootAtt.BootVolumeID); err != nil {
		return failWithRollback(4, "删除原引导卷", err)
	}
	if err := waitBootVolumeTerminated(ctx, client, opts.Region, bootAtt.BootVolumeID, pollInterval); err != nil {
		return failWithRollback(4, "等待原引导卷彻底删除", err)
	}
	recordStep("（4/9）原引导卷已删除", 50)

	// Step 5/9: 在同一可用域拉起临时 47GB 实例
	recordStep(fmt.Sprintf("（5/9）正在同可用域 %s 拉起临时 %dGB 引导实例（%s）", inst.AvailabilityDomain, targetSize, tempShape), 55)
	images, err := client.ListImages(ctx, ociclient.ListImagesOptions{
		CompartmentID:   compartmentID,
		Region:          opts.Region,
		OperatingSystem: "Canonical Ubuntu",
		Shape:           tempShape,
		Limit:           10,
	})
	if err != nil || len(images) == 0 {
		// 退化查询不限 OS 的可用镜像，兼容只提供通用镜像的测试桩或自定义区域。
		images, err = client.ListImages(ctx, ociclient.ListImagesOptions{
			CompartmentID: compartmentID,
			Region:        opts.Region,
			Shape:         tempShape,
			Limit:         10,
		})
	}
	if err != nil || len(images) == 0 {
		if err == nil {
			err = fmt.Errorf("未找到兼容 %s 的可用镜像", tempShape)
		}
		return failWithRollback(5, "查询临时实例镜像", err)
	}

	metadata := map[string]string{}
	if opts.Request.AuthMode == AuthModeSSHKey {
		metadata["ssh_authorized_keys"] = strings.TrimSpace(opts.Request.SSHPublicKey)
	} else {
		genPwd, err := GenerateRandomPassword(RandomPasswordLength)
		if err != nil {
			return failWithRollback(5, "生成高熵随机密码", err)
		}
		res.GeneratedPassword = genPwd
		cloudInit := buildPasswordCloudInit(genPwd)
		metadata["user_data"] = base64.StdEncoding.EncodeToString([]byte(cloudInit))
	}

	assignPub := false
	tempInst, err := client.LaunchInstance(ctx, opts.Region, ociclient.LaunchInstanceRequest{
		CompartmentID:      compartmentID,
		AvailabilityDomain: inst.AvailabilityDomain,
		DisplayName:        fmt.Sprintf("rescue-tmp-%d", time.Now().Unix()),
		Shape:              tempShape,
		SourceDetails: &ociclient.SourceDetails{
			SourceType:          ociclient.SourceTypeImage,
			ImageID:             images[0].ID,
			BootVolumeSizeInGBs: targetSize,
		},
		CreateVnicDetails: &ociclient.CreateVnicDetails{
			SubnetID:       subnetID,
			AssignPublicIP: &assignPub,
		},
		Metadata: metadata,
	})
	if err != nil {
		return failWithRollback(5, "创建临时实例", err)
	}
	if err := waitInstanceState(ctx, client, opts.Region, tempInst.ID, ociclient.LifecycleRunning, pollInterval); err != nil {
		_ = client.TerminateInstance(context.Background(), opts.Region, tempInst.ID, false)
		return failWithRollback(5, "等待临时实例启动", err)
	}
	select {
	case <-ctx.Done():
		return failWithRollback(5, "等待临时实例 cloud-init 初始化", ctx.Err())
	case <-time.After(initWait):
	}
	recordStep(fmt.Sprintf("（5/9）临时实例 %s 已就绪", tempInst.ID), 65)

	// Step 6/9: 克隆干净 47GB 引导卷
	recordStep("（6/9）正在克隆临时实例的干净引导卷", 70)
	tempBootAtts, err := client.ListBootVolumeAttachments(ctx, opts.Region, compartmentID, inst.AvailabilityDomain, tempInst.ID)
	if err != nil || len(tempBootAtts) == 0 {
		_ = client.TerminateInstance(context.Background(), opts.Region, tempInst.ID, false)
		if err == nil {
			err = errors.New("未找到临时实例的引导卷")
		}
		return failWithRollback(6, "定位临时实例引导卷", err)
	}
	clonedVol, err := client.CreateBootVolume(ctx, opts.Region, ociclient.CreateBootVolumeRequest{
		CompartmentID:      compartmentID,
		AvailabilityDomain: inst.AvailabilityDomain,
		DisplayName:        fmt.Sprintf("%s-rescued-%dgb", inst.DisplayName, targetSize),
		SizeInGBs:          targetSize,
		SourceDetails: &ociclient.BootVolumeSourceDetails{
			Type: "bootVolume",
			ID:   tempBootAtts[0].BootVolumeID,
		},
	})
	if err != nil {
		_ = client.TerminateInstance(context.Background(), opts.Region, tempInst.ID, false)
		return failWithRollback(6, "克隆干净引导卷", err)
	}
	res.NewBootVolumeID = clonedVol.ID
	if err := waitBootVolumeState(ctx, client, opts.Region, clonedVol.ID, ociclient.VolumeAvailable, pollInterval); err != nil {
		_ = client.TerminateInstance(context.Background(), opts.Region, tempInst.ID, false)
		return failWithRollback(6, "等待克隆引导卷 AVAILABLE", err)
	}
	recordStep(fmt.Sprintf("（6/9）已克隆新引导卷：%s", clonedVol.ID), 78)

	// Step 7/9: 将克隆卷挂载至原实例
	recordStep("（7/9）正在将新引导卷挂载至目标实例", 82)
	if _, err := client.AttachBootVolume(ctx, opts.Region, inst.ID, clonedVol.ID, clonedVol.DisplayName); err != nil {
		_ = client.TerminateInstance(context.Background(), opts.Region, tempInst.ID, false)
		return failWithRollback(7, "挂载新引导卷", err)
	}
	if err := waitBootVolumeState(ctx, client, opts.Region, clonedVol.ID, ociclient.VolumeAvailable, pollInterval); err != nil {
		return failWithRollback(7, "确认新引导卷挂载状态", err)
	}
	recordStep("（7/9）新引导卷已成功挂载至目标实例", 86)

	// Step 8/9: 终止临时实例，并仅在显式 keepBackupVolume==false 时删除原卷备份
	recordStep("（8/9）正在清理临时实例", 90)
	if err := client.TerminateInstance(ctx, opts.Region, tempInst.ID, false); err != nil {
		recordStep(fmt.Sprintf("（8/9）⚠ 终止临时实例 %s 失败（请手动清理）：%v", tempInst.ID, err), 91)
	}
	if !keepBackup {
		recordStep("（8/9）按显式选项删除原引导卷备份", 92)
		if err := client.DeleteBootVolumeBackup(ctx, opts.Region, res.BackupID); err != nil {
			recordStep(fmt.Sprintf("（8/9）⚠ 删除备份 %s 失败：%v", res.BackupID, err), 93)
		} else {
			res.BackupKept = false
		}
	} else {
		recordStep(fmt.Sprintf("（8/9）已按安全默认策略保留原引导卷备份：%s", res.BackupID), 93)
	}

	// Step 9/9: 启动目标实例并推送通知（通知绝不含明文密码！）
	recordStep("（9/9）正在启动目标实例并等待进入 RUNNING 状态", 95)
	if _, err := client.InstanceAction(ctx, opts.Region, inst.ID, ociclient.ActionStart); err != nil {
		return failWithRollback(9, "启动目标实例", err)
	}
	if err := waitInstanceState(ctx, client, opts.Region, inst.ID, ociclient.LifecycleRunning, pollInterval); err != nil {
		return failWithRollback(9, "等待目标实例 RUNNING", err)
	}
	recordStep("（9/9）自动救砖/缩小硬盘完成，实例已恢复运行", 99)

	if opts.Notifier != nil {
		// 严格安全红线：外部通知严禁携带明文随机密码！
		opts.Notifier.Dispatch(ctx, notify.Message{
			Event: notify.EventDangerOperation,
			Title: fmt.Sprintf("[%s] 自动救砖/缩容已完成", inst.DisplayName),
			Body:  fmt.Sprintf("实例已完成 9 步自动救砖并恢复运行（新引导卷 %s，原卷备份保留：%v）。如需查看一次性登录凭据请登录控制面板作业结果页。", res.NewBootVolumeID, res.BackupKept),
			Fields: map[string]string{
				"账号":   opts.AccountAlias,
				"区域":   opts.Region,
				"实例":   inst.DisplayName,
				"新引导卷": res.NewBootVolumeID,
			},
		})
	}

	return res, nil
}

func buildPasswordCloudInit(password string) string {
	// 通过 chpasswd 安全设置密码，禁止在任何日志中打印此内容。
	return fmt.Sprintf(`#cloud-config
ssh_pwauth: true
chpasswd:
  expire: false
  list: |
    root:%s
    ubuntu:%s
`, password, password)
}

func waitInstanceState(ctx context.Context, client *ociclient.Client, region, instanceID, target string, interval time.Duration) error {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()
	for {
		inst, err := client.GetInstance(waitCtx, region, instanceID)
		if err != nil {
			return err
		}
		if strings.EqualFold(inst.LifecycleState, target) {
			return nil
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func waitBootVolumeState(ctx context.Context, client *ociclient.Client, region, volID, target string, interval time.Duration) error {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()
	for {
		vol, err := client.GetBootVolume(waitCtx, region, volID)
		if err != nil {
			return err
		}
		if strings.EqualFold(vol.LifecycleState, target) {
			return nil
		}
		if strings.EqualFold(vol.LifecycleState, ociclient.VolumeFaulty) {
			return fmt.Errorf("引导卷 %s 进入 FAULTY 状态", volID)
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func waitBootVolumeTerminated(ctx context.Context, client *ociclient.Client, region, volID string, interval time.Duration) error {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()
	for {
		vol, err := client.GetBootVolume(waitCtx, region, volID)
		if err != nil {
			if apiErr, ok := ociclient.AsAPIError(err); ok && apiErr.StatusCode == http.StatusNotFound {
				return nil
			}
			return err
		}
		if strings.EqualFold(vol.LifecycleState, ociclient.VolumeTerminated) {
			return nil
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-time.After(interval):
		}
	}
}

func waitBootVolumeBackupAvailable(ctx context.Context, client *ociclient.Client, region, backupID string, interval time.Duration) error {
	waitCtx, cancel := context.WithTimeout(ctx, defaultWaitTimeout)
	defer cancel()
	for {
		bk, err := client.GetBootVolumeBackup(waitCtx, region, backupID)
		if err != nil {
			return err
		}
		if strings.EqualFold(bk.LifecycleState, "AVAILABLE") {
			return nil
		}
		if strings.EqualFold(bk.LifecycleState, "FAULTY") || strings.EqualFold(bk.LifecycleState, "TERMINATED") {
			return fmt.Errorf("引导卷备份 %s 进入异常状态 %s", backupID, bk.LifecycleState)
		}
		select {
		case <-waitCtx.Done():
			return waitCtx.Err()
		case <-time.After(interval):
		}
	}
}
