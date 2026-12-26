import { generateRescuePassword, newId, utf8ToBase64, type CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { ApiHttpError } from '../middleware/errors';
import {
  OciSubrequestBudgetError,
  SubrequestBudget,
  attachBootVolume,
  createBootVolume,
  createBootVolumeBackup,
  deleteBootVolume,
  deleteBootVolumeBackup,
  detachBootVolume,
  getBootVolume,
  getBootVolumeBackup,
  getInstance,
  instanceAction,
  isOciApiError,
  launchInstance,
  listBootVolumeAttachments,
  listImages,
  listVnicAttachments,
  terminateInstance,
} from '../oci';
import { invalidateWorkspace } from '../routes/workspace';
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow, type AccountRow } from './accountsvc';
import {
  createJob,
  getJob,
  getJobRaw,
  listJobs,
  sanitizeJobDto,
  scheduleRescueAlarm,
  updateJob,
  type JobDTO,
} from './jobsvc';
import { dispatchNotification, NOTIFY_EVENTS } from './notify';
import { runtimeNowSec } from './runtime';

export const JOB_KIND_AUTO_RESCUE = 'instance.auto_rescue';
export const DEFAULT_RESCUE_BOOT_SIZE_GB = 47;
export const DEFAULT_RESCUE_TEMP_SHAPE = 'VM.Standard.E2.1.Micro';
export const RESCUE_LOCK_TTL_SEC = 90;
export const RESCUE_STEP_MIN_BUDGET = 5;
export const RESCUE_MAX_TRANSIENT_RETRIES = 5;

export interface AutoRescueRequest {
  region?: string;
  targetBootSizeGb?: number;
  authMode: 'ssh_key' | 'random_password';
  sshPublicKey?: string;
  keepBackupVolume?: boolean;
  tempShape?: string;
  confirmInstanceName: string;
}

/**
 * 持久化在 jobs.result 内的 9 步状态机上下文（每次 Alarm / Cron 推进 1–2 个 OCI API 步骤即落盘退出）。
 * 安全红线：随机密码仅通过 CryptoBox 密文存于 encryptedPassword，绝不以明文落库、写入步骤/审计或广播给 SSE/只读接口。
 */
export interface RescueMachineState {
  step: number; // 1..9
  substep?: 'init' | 'waiting';
  region: string;
  compartmentId: string;
  accountAlias: string;
  instanceId: string;
  instanceName: string;
  availabilityDomain: string;
  subnetId: string;
  targetBootSizeGb: number;
  tempShape: string;
  authMode: 'ssh_key' | 'random_password';
  sshPublicKey?: string;
  encryptedPassword?: string;
  passwordClaimable?: boolean;
  keepBackupVolume: boolean;
  oldBootVolumeId?: string;
  oldBootAttachmentId?: string;
  oldBootDetached?: boolean;
  backupId?: string;
  tempInstanceId?: string;
  newBootVolumeId?: string;
  backupKept: boolean;
  transientRetries?: number;
}

const SSH_PUBKEY_PREFIX_RE = /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]{16,}/;

export function validateAutoRescueRequest(req: AutoRescueRequest, expectedInstanceName: string): void {
  if (!expectedInstanceName || req.confirmInstanceName !== expectedInstanceName) {
    throw new ApiHttpError(
      422,
      'confirm_phrase_mismatch',
      `确认实例名与目标实例显示名不一致（期望 "${expectedInstanceName}"）`,
    );
  }
  if (req.authMode !== 'ssh_key' && req.authMode !== 'random_password') {
    throw new ApiHttpError(
      422,
      'invalid_input',
      `不支持的 authMode "${req.authMode}"（仅支持 ssh_key 或 random_password）`,
    );
  }
  if (req.authMode === 'ssh_key') {
    const pub = (req.sshPublicKey ?? '').trim();
    if (!pub || !SSH_PUBKEY_PREFIX_RE.test(pub)) {
      throw new ApiHttpError(422, 'invalid_input', 'ssh_key 模式必须提供合法的 OpenSSH 公钥');
    }
  }
  if (
    req.targetBootSizeGb !== undefined &&
    req.targetBootSizeGb !== 0 &&
    (!Number.isInteger(req.targetBootSizeGb) || req.targetBootSizeGb < 47 || req.targetBootSizeGb > 32768)
  ) {
    throw new ApiHttpError(422, 'invalid_input', 'targetBootSizeGb 必须在 47–32768 之间');
  }
}

function rescuePasswordAad(jobId: string): string {
  return `rescue:${jobId}:password`;
}

function buildPasswordCloudInit(password: string): string {
  return `#cloud-config
ssh_pwauth: true
chpasswd:
  expire: false
  list: |
    root:${password}
    ubuntu:${password}
`;
}

export async function startAutoRescueJob(
  env: Env,
  box: CryptoBox,
  acc: AccountRow,
  region: string,
  instanceId: string,
  req: AutoRescueRequest,
): Promise<{ jobId: string; job: JobDTO }> {
  await ensureSchema(env.DB);
  const existingRunning = await env.DB.prepare(
    `SELECT id FROM jobs WHERE kind = ? AND instance_id = ? AND status IN ('queued', 'running') LIMIT 1`,
  )
    .bind(JOB_KIND_AUTO_RESCUE, instanceId)
    .first<{ id: string }>();
  if (existingRunning) {
    throw new ApiHttpError(
      409,
      'rescue_already_running',
      `该实例已有进行中的自动救砖作业（${existingRunning.id}），请等待完成后再试`,
    );
  }

  const client = await buildOciClientForAccount(env, box, acc);
  const inst = await getInstance(client, region, instanceId);
  validateAutoRescueRequest(req, inst.displayName);

  // 再次复核同实例互斥，缩窄并发窗口
  const recheckRunning = await env.DB.prepare(
    `SELECT id FROM jobs WHERE kind = ? AND instance_id = ? AND status IN ('queued', 'running') LIMIT 1`,
  )
    .bind(JOB_KIND_AUTO_RESCUE, inst.id)
    .first<{ id: string }>();
  if (recheckRunning) {
    throw new ApiHttpError(
      409,
      'rescue_already_running',
      `该实例已有进行中的自动救砖作业（${recheckRunning.id}），请等待完成后再试`,
    );
  }

  const keepBackup = req.keepBackupVolume !== undefined ? Boolean(req.keepBackupVolume) : true;
  const targetBootSizeGb =
    req.targetBootSizeGb && req.targetBootSizeGb >= 47
      ? req.targetBootSizeGb
      : DEFAULT_RESCUE_BOOT_SIZE_GB;
  const tempShape = req.tempShape?.trim() || DEFAULT_RESCUE_TEMP_SHAPE;
  const compartmentId = inst.compartmentId || acc.compartment_ocid || acc.tenancy_ocid;

  // 预先生成 jobId 并一次性完成密码加密再原子落库，彻底消除 createJob + updateJob 两段写盘竞态
  const jobId = newId();
  const initialState: RescueMachineState = {
    step: 1,
    substep: 'init',
    region,
    compartmentId,
    accountAlias: acc.alias,
    instanceId: inst.id,
    instanceName: inst.displayName,
    availabilityDomain: inst.availabilityDomain,
    subnetId: '',
    targetBootSizeGb,
    tempShape,
    authMode: req.authMode,
    sshPublicKey: req.authMode === 'ssh_key' ? req.sshPublicKey?.trim() : undefined,
    keepBackupVolume: keepBackup,
    backupKept: keepBackup,
    passwordClaimable: false,
    transientRetries: 0,
  };

  // 若为 random_password 模式，使用 20 位高熵随机密码并加密落盘（绝不写入明文、日志、步骤或广播）
  if (req.authMode === 'random_password') {
    const plainPwd = generateRescuePassword(20);
    initialState.encryptedPassword = await box.encrypt(plainPwd, rescuePasswordAad(jobId));
  }

  let job: JobDTO;
  try {
    job = await createJob(env, {
      id: jobId,
      kind: JOB_KIND_AUTO_RESCUE,
      title: `自动救砖/缩容（${inst.displayName}）`,
      accountId: acc.id,
      instanceId: inst.id,
      status: 'running',
      progress: 5,
      steps: [{ at: new Date().toISOString(), text: '已受理 9 步步进自动救砖作业，准备执行第 1/9 步' }],
      result: initialState,
    });
  } catch (err) {
    if (/UNIQUE constraint failed/i.test(String(err))) {
      throw new ApiHttpError(
        409,
        'rescue_already_running',
        '该实例已有进行中的自动救砖作业，请等待完成后再试',
      );
    }
    throw err;
  }

  // 触发 EventHub DO Alarm 快速推进状态机（每分钟 Cron 亦会兜底推进）
  await scheduleRescueAlarm(env, job.id, 5_000);

  return { jobId: job.id, job: (await getJob(env.DB, job.id))! };
}

/**
 * 管理员专属阅后即焚接口核心：解密一次性救砖密码后原子销毁 D1 密文，重复读取返回 410。
 */
export async function revealRescueJobPassword(
  db: D1Database,
  box: CryptoBox,
  jobId: string,
): Promise<{ password: string; accountId: string; instanceId: string; instanceName: string }> {
  const raw = await getJobRaw(db, jobId);
  if (!raw || raw.job.kind !== JOB_KIND_AUTO_RESCUE) {
    throw new ApiHttpError(404, 'not_found', '救砖任务不存在');
  }
  if (raw.job.status !== 'succeeded') {
    throw new ApiHttpError(409, 'rescue_not_finished', '救砖任务尚未完成，暂不可查阅一次性密码');
  }
  const result = raw.job.result as Record<string, unknown> | undefined;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new ApiHttpError(404, 'no_rescue_password', '该救砖任务无可用凭据记录');
  }
  if (result.authMode !== 'random_password') {
    throw new ApiHttpError(404, 'no_rescue_password', '该救砖任务未启用随机密码模式');
  }
  const encryptedPassword =
    typeof result.encryptedPassword === 'string' ? result.encryptedPassword.trim() : '';
  if (!encryptedPassword || result.passwordClaimable === false) {
    throw new ApiHttpError(
      410,
      'rescue_password_already_claimed',
      '一次性救砖密码已被查阅并销毁，无法再次获取',
    );
  }

  const plainPassword = await box.decrypt(encryptedPassword, rescuePasswordAad(jobId));

  // 阅后即焚：基于原始 result 文本做 CAS 原子销毁，防止并发双取
  const burnedResult: Record<string, unknown> = { ...result, passwordClaimable: false };
  delete burnedResult.encryptedPassword;
  delete burnedResult.generatedPassword;

  const burn = await db
    .prepare('UPDATE jobs SET result = ? WHERE id = ? AND result = ?')
    .bind(JSON.stringify(burnedResult), jobId, raw.rawResult)
    .run();
  if (Number(burn.meta.changes ?? 0) !== 1) {
    throw new ApiHttpError(
      410,
      'rescue_password_already_claimed',
      '一次性救砖密码已被查阅并销毁，无法再次获取',
    );
  }

  return {
    password: plainPassword,
    accountId: raw.job.accountId ?? '',
    instanceId: raw.job.instanceId ?? '',
    instanceName: String(result.instanceName ?? raw.job.instanceId ?? jobId),
  };
}

function isRetryableRescueError(err: unknown): boolean {
  if (err instanceof OciSubrequestBudgetError) return true;
  if (isOciApiError(err)) {
    return (
      err.status === 0 ||
      err.status === 429 ||
      err.status === 409 ||
      err.status >= 500 ||
      err.errorClass === 'Throttled' ||
      err.errorClass === 'Transient'
    );
  }
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

/**
 * 推进单个自动救砖作业状态机（CAS 租约锁防 DO Alarm + Cron 双驱动撞车；单次仅执行 1–2 个 OCI API 请求）。
 */
export async function advanceRescueJob(
  env: Env,
  box: CryptoBox,
  jobId: string,
  budget?: SubrequestBudget,
  opts?: { onBroadcast?: (event: Record<string, unknown>) => void },
): Promise<{ job: JobDTO | null; done: boolean }> {
  await ensureSchema(env.DB);
  const now = runtimeNowSec();
  const lockUntil = now + RESCUE_LOCK_TTL_SEC;

  // 原子抢占租约锁：仅当任务处于 running 且锁已过期/未持有时才允许推进
  const claim = await env.DB.prepare(
    `UPDATE jobs SET locked_until = ?, updated_at = ?
     WHERE id = ? AND kind = ? AND status = 'running' AND locked_until <= ?`,
  )
    .bind(lockUntil, now, jobId, JOB_KIND_AUTO_RESCUE, now)
    .run();

  if (Number(claim.meta.changes ?? 0) !== 1) {
    const existing = await getJob(env.DB, jobId);
    if (!existing || existing.kind !== JOB_KIND_AUTO_RESCUE || existing.status !== 'running') {
      return { job: existing, done: true };
    }
    return { job: existing, done: false };
  }

  try {
    const raw = await getJobRaw(env.DB, jobId);
    if (!raw || raw.job.kind !== JOB_KIND_AUTO_RESCUE || raw.job.status !== 'running') {
      return { job: raw ? sanitizeJobDto(raw.job) : null, done: true };
    }
    const job = raw.job;
    const safeJob = sanitizeJobDto(job);

    const updateLocked = (patch: {
      status?: JobDTO['status'];
      progress?: number;
      addStep?: string;
      summary?: string;
      error?: string;
      result?: unknown;
    }) =>
      updateJob(env, job.id, {
        ...patch,
        expectedLockedUntil: lockUntil,
        releaseLock: true,
        budget,
        onBroadcast: opts?.onBroadcast,
      });

    const state = job.result as RescueMachineState | undefined;
    if (!state || typeof state.step !== 'number') {
      const failed = await updateLocked({
        status: 'failed',
        error: '救砖状态机上下文损坏',
      });
      return { job: failed, done: true };
    }

    const acc = await getAccountRow(env.DB, job.accountId ?? '');
    if (!acc) {
      const failed = await updateLocked({
        status: 'failed',
        error: '关联账号不存在',
      });
      return { job: failed, done: true };
    }

    const client = await buildOciClientForAccount(env, box, acc, {
      subrequestBudget: budget,
      maxRetries: 0,
    });

    const failStep = async (stepNo: number, stage: string, err: unknown) => {
      let tempCleanupNote = '';
      if (state.tempInstanceId) {
        try {
          // 使用独立清理预算 SubrequestBudget(2)，绝不受主预算归零阻断而遗留孤儿临时实例
          const cleanupClient = client.withSubrequestBudget(new SubrequestBudget(2), 0);
          await terminateInstance(cleanupClient, state.region, state.tempInstanceId, false);
          tempCleanupNote = `；已自动发起回收临时实例 ${state.tempInstanceId}`;
        } catch (cleanupErr) {
          tempCleanupNote = `；尝试自动回收临时实例 ${state.tempInstanceId} 失败（${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}），请尽快手动终止避免计费`;
        }
      }
      const guidance = state.backupId
        ? `失败回滚指引：原引导卷全量备份 ${state.backupId} 已安全保留，请前往块存储备份页由此备份恢复引导卷并重新挂载至实例 ${state.instanceId}。`
        : '失败回滚指引：原引导卷尚未被删除，可直接重新启动实例。';
      const text = `（${stepNo}/9）${stage}失败：${err instanceof Error ? err.message : String(err)}${tempCleanupNote}；${guidance}`;
      const safeState: RescueMachineState = {
        ...state,
        encryptedPassword: undefined,
        passwordClaimable: false,
      };
      const failed = await updateLocked({
        status: 'failed',
        error: text,
        addStep: text,
        result: safeState,
      });
      return { job: failed, done: failed !== null };
    };

    try {
      // STEP 1: 解析引导卷/子网并停机
      if (state.step === 1) {
        if (!state.oldBootVolumeId || !state.oldBootAttachmentId) {
          const bootAtts = await listBootVolumeAttachments(
            client,
            state.region,
            state.compartmentId,
            state.availabilityDomain,
            state.instanceId,
          );
          const attached = bootAtts.find((a) => a.lifecycleState.toUpperCase() === 'ATTACHED');
          if (!attached) return await failStep(1, '查询引导卷挂载关系', new Error('未找到已挂载的引导卷'));
          state.oldBootVolumeId = attached.bootVolumeId;
          state.oldBootAttachmentId = attached.id;
        }

        if (!state.subnetId) {
          const vnicAtts = await listVnicAttachments(
            client,
            state.region,
            state.compartmentId,
            state.instanceId,
          );
          const vnic = vnicAtts.find((a) => a.lifecycleState.toUpperCase() === 'ATTACHED' && a.subnetId);
          if (!vnic) return await failStep(1, '查询实例子网信息', new Error('未找到实例所属子网'));
          state.subnetId = vnic.subnetId;
        }

        const inst = await getInstance(client, state.region, state.instanceId);
        if (inst.lifecycleState.toUpperCase() !== 'STOPPED') {
          if (state.substep !== 'waiting') {
            await instanceAction(client, state.region, state.instanceId, 'STOP');
            state.substep = 'waiting';
            const updated = await updateLocked({
              progress: 10,
              addStep: '（1/9）已发送停机指令，等待目标实例进入 STOPPED 状态',
              result: state,
            });
            return { job: updated, done: false };
          }
          return { job: safeJob, done: false };
        }

        state.step = 2;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 15,
          addStep: '（1/9）目标实例已停机，进入备份阶段',
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 2: 创建原引导卷全量备份
      if (state.step === 2) {
        const backup = await createBootVolumeBackup(client, state.region, {
          bootVolumeId: state.oldBootVolumeId!,
          displayName: `rescue-backup-${state.instanceName}`,
          type: 'FULL',
        });
        state.backupId = backup.id;
        state.step = 3;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 25,
          addStep: `（2/9）已发起原引导卷全量备份：${backup.id}`,
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 3: 分离原引导卷并等待分离完成（DETACHED）且全量备份进入 AVAILABLE
      if (state.step === 3) {
        if (state.substep !== 'waiting') {
          await detachBootVolume(client, state.region, state.oldBootAttachmentId!);
          state.substep = 'waiting';
          state.oldBootDetached = false;
          state.transientRetries = 0;
          const updated = await updateLocked({
            progress: 32,
            addStep: '（3/9）已发起分离原引导卷，等待分离完成且全量备份进入 AVAILABLE',
            result: state,
          });
          return { job: updated, done: false };
        }
        if (!state.oldBootDetached) {
          const atts = await listBootVolumeAttachments(
            client,
            state.region,
            state.compartmentId,
            state.availabilityDomain,
            state.instanceId,
            state.oldBootVolumeId,
          );
          const targetAtt = atts.find((a) => a.id === state.oldBootAttachmentId);
          const stillAttached = targetAtt
            ? targetAtt.lifecycleState.toUpperCase() !== 'DETACHED'
            : atts.some(
                (a) =>
                  a.bootVolumeId === state.oldBootVolumeId &&
                  a.lifecycleState.toUpperCase() !== 'DETACHED',
              );
          if (stillAttached) {
            return { job: safeJob, done: false };
          }
          state.oldBootDetached = true;
        }
        const bk = await getBootVolumeBackup(client, state.region, state.backupId!);
        const bkState = bk.lifecycleState.toUpperCase();
        if (bkState === 'FAULTY' || bkState === 'TERMINATED') {
          return await failStep(3, '等待全量备份 AVAILABLE', new Error(`备份进入异常状态 ${bkState}`));
        }
        if (bkState !== 'AVAILABLE') {
          const updated = await updateLocked({ result: state });
          return { job: updated ?? safeJob, done: false };
        }
        state.step = 4;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 40,
          addStep: '（3/9）原引导卷已确认 DETACHED 且全量备份已进入 AVAILABLE',
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 4: 仅在备份确认 AVAILABLE 后删除原引导卷
      if (state.step === 4) {
        if (state.substep !== 'waiting') {
          await deleteBootVolume(client, state.region, state.oldBootVolumeId!);
          state.substep = 'waiting';
          const updated = await updateLocked({
            progress: 45,
            addStep: '（4/9）正在删除原引导卷以释放存储额度',
            result: state,
          });
          return { job: updated, done: false };
        }
        try {
          const vol = await getBootVolume(client, state.region, state.oldBootVolumeId!);
          if (vol.lifecycleState.toUpperCase() !== 'TERMINATED') {
            return { job: safeJob, done: false };
          }
        } catch (err) {
          if (!(isOciApiError(err) && err.status === 404)) throw err;
        }
        state.step = 5;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 50,
          addStep: '（4/9）原引导卷已删除',
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 5: 同可用域拉起临时目标容量引导实例（显式 maxPages: 1 避免 20 页翻页打穿预算）
      if (state.step === 5) {
        if (state.substep !== 'waiting') {
          let images = await listImages(client, {
            compartmentId: state.compartmentId,
            region: state.region,
            operatingSystem: 'Canonical Ubuntu',
            shape: state.tempShape,
            limit: 10,
            maxPages: 1,
          });
          if (images.length === 0) {
            images = await listImages(client, {
              compartmentId: state.compartmentId,
              region: state.region,
              shape: state.tempShape,
              limit: 10,
              maxPages: 1,
            });
          }
          if (images.length === 0) {
            return await failStep(5, '查询临时实例镜像', new Error(`未找到兼容 ${state.tempShape} 的可用镜像`));
          }

          const metadata: Record<string, string> = {};
          if (state.authMode === 'ssh_key' && state.sshPublicKey) {
            metadata.ssh_authorized_keys = state.sshPublicKey;
          } else if (state.authMode === 'random_password' && state.encryptedPassword) {
            const plainPwd = await box.decrypt(state.encryptedPassword, rescuePasswordAad(job.id));
            metadata.user_data = utf8ToBase64(buildPasswordCloudInit(plainPwd));
          }

          const tempInst = await launchInstance(client, state.region, {
            compartmentId: state.compartmentId,
            availabilityDomain: state.availabilityDomain,
            displayName: `rescue-tmp-${Date.now()}`,
            shape: state.tempShape,
            sourceDetails: {
              sourceType: 'image',
              imageId: images[0]!.id,
              bootVolumeSizeInGBs: state.targetBootSizeGb,
            },
            createVnicDetails: {
              subnetId: state.subnetId,
              assignPublicIp: false,
            },
            metadata,
          });
          state.tempInstanceId = tempInst.id;
          state.substep = 'waiting';
          const updated = await updateLocked({
            progress: 58,
            addStep: `（5/9）已发起临时 ${state.targetBootSizeGb}GB 引导实例（${tempInst.id}），等待启动`,
            result: state,
          });
          return { job: updated, done: false };
        }

        const tempLive = await getInstance(client, state.region, state.tempInstanceId!);
        if (tempLive.lifecycleState.toUpperCase() !== 'RUNNING') {
          return { job: safeJob, done: false };
        }
        state.step = 6;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 65,
          addStep: `（5/9）临时实例 ${state.tempInstanceId} 已进入 RUNNING`,
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 6: 克隆干净引导卷
      if (state.step === 6) {
        if (state.substep !== 'waiting') {
          const tempAtts = await listBootVolumeAttachments(
            client,
            state.region,
            state.compartmentId,
            state.availabilityDomain,
            state.tempInstanceId!,
          );
          if (tempAtts.length === 0) {
            return await failStep(6, '定位临时实例引导卷', new Error('未找到临时实例的引导卷'));
          }
          const cloned = await createBootVolume(client, state.region, {
            compartmentId: state.compartmentId,
            availabilityDomain: state.availabilityDomain,
            displayName: `${state.instanceName}-rescued-${state.targetBootSizeGb}gb`,
            sizeInGBs: state.targetBootSizeGb,
            sourceDetails: { type: 'bootVolume', id: tempAtts[0]!.bootVolumeId },
          });
          state.newBootVolumeId = cloned.id;
          state.substep = 'waiting';
          const updated = await updateLocked({
            progress: 72,
            addStep: `（6/9）已发起克隆干净引导卷：${cloned.id}`,
            result: state,
          });
          return { job: updated, done: false };
        }

        const vol = await getBootVolume(client, state.region, state.newBootVolumeId!);
        if (vol.lifecycleState.toUpperCase() === 'FAULTY') {
          return await failStep(6, '等待克隆引导卷 AVAILABLE', new Error('克隆引导卷进入 FAULTY 状态'));
        }
        if (vol.lifecycleState.toUpperCase() !== 'AVAILABLE') {
          return { job: safeJob, done: false };
        }
        state.step = 7;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 78,
          addStep: `（6/9）新引导卷 ${state.newBootVolumeId} 已就绪`,
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 7: 将克隆卷挂载至目标实例
      if (state.step === 7) {
        await attachBootVolume(
          client,
          state.region,
          state.instanceId,
          state.newBootVolumeId!,
          `${state.instanceName}-rescued-${state.targetBootSizeGb}gb`,
        );
        state.step = 8;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 85,
          addStep: '（7/9）新引导卷已挂载至目标实例',
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 8: 清理临时实例，仅在显式 keepBackupVolume === false 时删备份
      if (state.step === 8) {
        if (state.tempInstanceId) {
          await terminateInstance(client, state.region, state.tempInstanceId, false).catch(() => undefined);
          state.tempInstanceId = undefined;
        }
        let backupMsg = `（8/9）已清理临时实例，按安全默认策略保留原卷备份 ${state.backupId}`;
        if (!state.keepBackupVolume && state.backupId) {
          await deleteBootVolumeBackup(client, state.region, state.backupId).catch(() => undefined);
          state.backupKept = false;
          backupMsg = `（8/9）已清理临时实例并按显式选项删除原卷备份 ${state.backupId}`;
        }
        state.step = 9;
        state.substep = 'init';
        state.transientRetries = 0;
        const updated = await updateLocked({
          progress: 92,
          addStep: backupMsg,
          result: state,
        });
        return { job: updated, done: false };
      }

      // STEP 9: 启动目标实例并完成作业（严禁将明文密码落库或广播；仅密文暂存并标 passwordClaimable: true）
      if (state.step === 9) {
        if (state.substep !== 'waiting') {
          await instanceAction(client, state.region, state.instanceId, 'START');
          state.substep = 'waiting';
          const updated = await updateLocked({
            progress: 96,
            addStep: '（9/9）已发送启动指令，等待目标实例恢复 RUNNING',
            result: state,
          });
          return { job: updated, done: false };
        }

        const inst = await getInstance(client, state.region, state.instanceId);
        if (inst.lifecycleState.toUpperCase() !== 'RUNNING') {
          return { job: safeJob, done: false };
        }

        const hasClaimablePassword =
          state.authMode === 'random_password' && Boolean(state.encryptedPassword);

        const finalResult = {
          instanceId: state.instanceId,
          instanceName: state.instanceName,
          region: state.region,
          oldBootVolumeId: state.oldBootVolumeId,
          newBootVolumeId: state.newBootVolumeId,
          backupId: state.backupId,
          backupKept: state.backupKept,
          authMode: state.authMode,
          passwordClaimable: hasClaimablePassword,
          ...(hasClaimablePassword ? { encryptedPassword: state.encryptedPassword } : {}),
          step: 9,
        };

        const doneJob = await updateLocked({
          status: 'succeeded',
          progress: 100,
          addStep: '（9/9）自动救砖/缩小硬盘完成，实例已恢复运行',
          summary: `实例 ${state.instanceName} 9 步自动救砖完成（新引导卷 ${state.newBootVolumeId}，保留备份：${state.backupKept}）`,
          result: finalResult,
        });

        if (doneJob) {
          await invalidateWorkspace(env.DB, acc.id);
          // 通知严格禁止携带明文随机密码！
          await dispatchNotification(
            env.DB,
            {
              event: NOTIFY_EVENTS.dangerOperation,
              title: `[${state.instanceName}] 自动救砖/缩容已完成`,
              body: `实例已完成 9 步自动救砖并恢复运行（新引导卷 ${state.newBootVolumeId}，原卷备份保留：${state.backupKept}）。如需查看一次性登录凭据请登录控制面板经管理员二次验证单次取出。`,
              fields: {
                账号: state.accountAlias,
                区域: state.region,
                实例: state.instanceName,
                新引导卷: state.newBootVolumeId ?? '',
              },
            },
            { box, budget },
          );
        }

        return { job: doneJob, done: doneJob !== null };
      }

      return { job: safeJob, done: true };
    } catch (err) {
      if (isRetryableRescueError(err)) {
        const nextRetry = (state.transientRetries ?? 0) + 1;
        if (nextRetry <= RESCUE_MAX_TRANSIENT_RETRIES) {
          state.transientRetries = nextRetry;
          const errMsg = err instanceof Error ? err.message : String(err);
          const updated = await updateLocked({
            addStep: `（${state.step}/9）遇到瞬态/限流/预算波动，将在下轮自动重试（${nextRetry}/${RESCUE_MAX_TRANSIENT_RETRIES}）：${errMsg}`,
            result: state,
          });
          return { job: updated ?? safeJob, done: false };
        }
      }
      return await failStep(state.step, `执行第 ${state.step} 步`, err);
    }
  } finally {
    // 无论等待态退出或异常退出，仅释放当前持有的租约锁
    await env.DB.prepare('UPDATE jobs SET locked_until = 0 WHERE id = ? AND locked_until = ?')
      .bind(jobId, lockUntil)
      .run()
      .catch(() => undefined);
  }
}

export async function advanceAllRunningRescueJobs(
  env: Env,
  box: CryptoBox,
  budget?: SubrequestBudget,
  isPastDeadline?: () => boolean,
): Promise<number> {
  const running = await listJobs(env.DB, { activeOnly: true, kind: JOB_KIND_AUTO_RESCUE, limit: 10 });
  let advanced = 0;
  for (const job of running) {
    if (isPastDeadline?.()) break;
    if (budget && !budget.canSpend(RESCUE_STEP_MIN_BUDGET)) break;
    await advanceRescueJob(env, box, job.id, budget);
    advanced++;
  }
  return advanced;
}
