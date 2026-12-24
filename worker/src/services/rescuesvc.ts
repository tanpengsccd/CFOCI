import { generateRescuePassword, utf8ToBase64, type CryptoBox } from '../crypto';
import { ApiHttpError } from '../middleware/errors';
import {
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
import type { Env } from '../types/env';
import { buildOciClientForAccount, getAccountRow, type AccountRow } from './accountsvc';
import { createJob, getJob, listJobs, scheduleRescueAlarm, updateJob, type JobDTO } from './jobsvc';
import { dispatchNotification, NOTIFY_EVENTS } from './notify';

export const JOB_KIND_AUTO_RESCUE = 'instance.auto_rescue';
export const DEFAULT_RESCUE_BOOT_SIZE_GB = 47;
export const DEFAULT_RESCUE_TEMP_SHAPE = 'VM.Standard.E2.1.Micro';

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
 * 安全红线：随机密码通过 CryptoBox 密文存于 encryptedPassword，绝不写入日志、步骤文本、审计或外部通知。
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
  keepBackupVolume: boolean;
  oldBootVolumeId?: string;
  oldBootAttachmentId?: string;
  backupId?: string;
  tempInstanceId?: string;
  newBootVolumeId?: string;
  backupKept: boolean;
  generatedPassword?: string;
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
  const client = await buildOciClientForAccount(env, box, acc);
  const inst = await getInstance(client, region, instanceId);
  validateAutoRescueRequest(req, inst.displayName);

  const keepBackup = req.keepBackupVolume !== undefined ? Boolean(req.keepBackupVolume) : true;
  const targetBootSizeGb = req.targetBootSizeGb && req.targetBootSizeGb >= 47 ? req.targetBootSizeGb : DEFAULT_RESCUE_BOOT_SIZE_GB;
  const tempShape = req.tempShape?.trim() || DEFAULT_RESCUE_TEMP_SHAPE;
  const compartmentId = inst.compartmentId || acc.compartment_ocid || acc.tenancy_ocid;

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
  };

  const job = await createJob(env, {
    kind: JOB_KIND_AUTO_RESCUE,
    title: `自动救砖/缩容（${inst.displayName}）`,
    accountId: acc.id,
    instanceId: inst.id,
    status: 'running',
    progress: 5,
    steps: [{ at: new Date().toISOString(), text: '已受理 9 步步进自动救砖作业，准备执行第 1/9 步' }],
    result: initialState,
  });

  // 若为 random_password 模式，使用 20 位高熵随机密码并加密落盘（绝不写入普通日志或步骤文本）
  if (req.authMode === 'random_password') {
    const plainPwd = generateRescuePassword(20);
    initialState.encryptedPassword = await box.encrypt(plainPwd, rescuePasswordAad(job.id));
    await updateJob(env, job.id, { result: initialState });
  }

  // 触发 EventHub DO Alarm 快速推进状态机（每分钟 Cron 亦会兜底推进）
  await scheduleRescueAlarm(env, job.id, 5_000);

  return { jobId: job.id, job: (await getJob(env.DB, job.id))! };
}

/**
 * 推进单个自动救砖作业状态机（单次调用仅执行 1–2 个 OCI API 请求，彻底避免 Workers 10ms CPU / 50 子请求超时）。
 */
export async function advanceRescueJob(
  env: Env,
  box: CryptoBox,
  jobId: string,
  budget?: SubrequestBudget,
): Promise<{ job: JobDTO | null; done: boolean }> {
  const job = await getJob(env.DB, jobId);
  if (!job || job.kind !== JOB_KIND_AUTO_RESCUE || job.status !== 'running') {
    return { job, done: true };
  }

  const state = job.result as RescueMachineState | undefined;
  if (!state || typeof state.step !== 'number') {
    const failed = await updateJob(env, job.id, {
      status: 'failed',
      error: '救砖状态机上下文损坏',
    });
    return { job: failed, done: true };
  }

  const acc = await getAccountRow(env.DB, job.accountId ?? '');
  if (!acc) {
    const failed = await updateJob(env, job.id, {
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
    const guidance = state.backupId
      ? `失败回滚指引：原引导卷全量备份 ${state.backupId} 已安全保留，请前往块存储备份页由此备份恢复引导卷并重新挂载至实例 ${state.instanceId}。`
      : '失败回滚指引：原引导卷尚未被删除，可直接重新启动实例。';
    const text = `（${stepNo}/9）${stage}失败：${err instanceof Error ? err.message : String(err)}；${guidance}`;
    const safeState: RescueMachineState = { ...state, encryptedPassword: undefined };
    const failed = await updateJob(env, job.id, {
      status: 'failed',
      error: text,
      addStep: text,
      result: safeState,
    });
    return { job: failed, done: true };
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
        if (!attached) return failStep(1, '查询引导卷挂载关系', new Error('未找到已挂载的引导卷'));
        state.oldBootVolumeId = attached.bootVolumeId;
        state.oldBootAttachmentId = attached.id;
      }

      if (!state.subnetId) {
        const vnicAtts = await listVnicAttachments(client, state.region, state.compartmentId, state.instanceId);
        const vnic = vnicAtts.find((a) => a.lifecycleState.toUpperCase() === 'ATTACHED' && a.subnetId);
        if (!vnic) return failStep(1, '查询实例子网信息', new Error('未找到实例所属子网'));
        state.subnetId = vnic.subnetId;
      }

      const inst = await getInstance(client, state.region, state.instanceId);
      if (inst.lifecycleState.toUpperCase() !== 'STOPPED') {
        if (state.substep !== 'waiting') {
          await instanceAction(client, state.region, state.instanceId, 'STOP');
          state.substep = 'waiting';
          const updated = await updateJob(env, job.id, {
            progress: 10,
            addStep: '（1/9）已发送停机指令，等待目标实例进入 STOPPED 状态',
            result: state,
          });
          return { job: updated, done: false };
        }
        return { job, done: false };
      }

      state.step = 2;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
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
      const updated = await updateJob(env, job.id, {
        progress: 25,
        addStep: `（2/9）已发起原引导卷全量备份：${backup.id}`,
        result: state,
      });
      return { job: updated, done: false };
    }

    // STEP 3: 分离原引导卷并等待全量备份进入 AVAILABLE
    if (state.step === 3) {
      if (state.substep !== 'waiting') {
        await detachBootVolume(client, state.region, state.oldBootAttachmentId!);
        state.substep = 'waiting';
        const updated = await updateJob(env, job.id, {
          progress: 32,
          addStep: '（3/9）已分离原引导卷，等待全量备份落盘进入 AVAILABLE',
          result: state,
        });
        return { job: updated, done: false };
      }
      const bk = await getBootVolumeBackup(client, state.region, state.backupId!);
      const bkState = bk.lifecycleState.toUpperCase();
      if (bkState === 'FAULTY' || bkState === 'TERMINATED') {
        return failStep(3, '等待全量备份 AVAILABLE', new Error(`备份进入异常状态 ${bkState}`));
      }
      if (bkState !== 'AVAILABLE') {
        return { job, done: false };
      }
      state.step = 4;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
        progress: 40,
        addStep: '（3/9）原引导卷已分离且全量备份已进入 AVAILABLE',
        result: state,
      });
      return { job: updated, done: false };
    }

    // STEP 4: 仅在备份确认 AVAILABLE 后删除原引导卷
    if (state.step === 4) {
      if (state.substep !== 'waiting') {
        await deleteBootVolume(client, state.region, state.oldBootVolumeId!);
        state.substep = 'waiting';
        const updated = await updateJob(env, job.id, {
          progress: 45,
          addStep: '（4/9）正在删除原引导卷以释放存储额度',
          result: state,
        });
        return { job: updated, done: false };
      }
      try {
        const vol = await getBootVolume(client, state.region, state.oldBootVolumeId!);
        if (vol.lifecycleState.toUpperCase() !== 'TERMINATED') {
          return { job, done: false };
        }
      } catch (err) {
        if (!(isOciApiError(err) && err.status === 404)) throw err;
      }
      state.step = 5;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
        progress: 50,
        addStep: '（4/9）原引导卷已删除',
        result: state,
      });
      return { job: updated, done: false };
    }

    // STEP 5: 同可用域拉起临时目标容量引导实例
    if (state.step === 5) {
      if (state.substep !== 'waiting') {
        let images = await listImages(client, {
          compartmentId: state.compartmentId,
          region: state.region,
          operatingSystem: 'Canonical Ubuntu',
          shape: state.tempShape,
          limit: 10,
        });
        if (images.length === 0) {
          images = await listImages(client, {
            compartmentId: state.compartmentId,
            region: state.region,
            shape: state.tempShape,
            limit: 10,
          });
        }
        if (images.length === 0) {
          return failStep(5, '查询临时实例镜像', new Error(`未找到兼容 ${state.tempShape} 的可用镜像`));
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
        const updated = await updateJob(env, job.id, {
          progress: 58,
          addStep: `（5/9）已发起临时 ${state.targetBootSizeGb}GB 引导实例（${tempInst.id}），等待启动`,
          result: state,
        });
        return { job: updated, done: false };
      }

      const tempLive = await getInstance(client, state.region, state.tempInstanceId!);
      if (tempLive.lifecycleState.toUpperCase() !== 'RUNNING') {
        return { job, done: false };
      }
      state.step = 6;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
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
          return failStep(6, '定位临时实例引导卷', new Error('未找到临时实例的引导卷'));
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
        const updated = await updateJob(env, job.id, {
          progress: 72,
          addStep: `（6/9）已发起克隆干净引导卷：${cloned.id}`,
          result: state,
        });
        return { job: updated, done: false };
      }

      const vol = await getBootVolume(client, state.region, state.newBootVolumeId!);
      if (vol.lifecycleState.toUpperCase() === 'FAULTY') {
        return failStep(6, '等待克隆引导卷 AVAILABLE', new Error('克隆引导卷进入 FAULTY 状态'));
      }
      if (vol.lifecycleState.toUpperCase() !== 'AVAILABLE') {
        return { job, done: false };
      }
      state.step = 7;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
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
      const updated = await updateJob(env, job.id, {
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
      }
      let backupMsg = `（8/9）已清理临时实例，按安全默认策略保留原卷备份 ${state.backupId}`;
      if (!state.keepBackupVolume && state.backupId) {
        await deleteBootVolumeBackup(client, state.region, state.backupId).catch(() => undefined);
        state.backupKept = false;
        backupMsg = `（8/9）已清理临时实例并按显式选项删除原卷备份 ${state.backupId}`;
      }
      state.step = 9;
      state.substep = 'init';
      const updated = await updateJob(env, job.id, {
        progress: 92,
        addStep: backupMsg,
        result: state,
      });
      return { job: updated, done: false };
    }

    // STEP 9: 启动目标实例并完成作业（单次在受鉴权 Job Result 暴露随机密码，绝不发进通知/日志）
    if (state.step === 9) {
      if (state.substep !== 'waiting') {
        await instanceAction(client, state.region, state.instanceId, 'START');
        state.substep = 'waiting';
        const updated = await updateJob(env, job.id, {
          progress: 96,
          addStep: '（9/9）已发送启动指令，等待目标实例恢复 RUNNING',
          result: state,
        });
        return { job: updated, done: false };
      }

      const inst = await getInstance(client, state.region, state.instanceId);
      if (inst.lifecycleState.toUpperCase() !== 'RUNNING') {
        return { job, done: false };
      }

      let generatedPassword: string | undefined;
      if (state.authMode === 'random_password' && state.encryptedPassword) {
        generatedPassword = await box.decrypt(state.encryptedPassword, rescuePasswordAad(job.id));
      }

      const finalResult = {
        instanceId: state.instanceId,
        instanceName: state.instanceName,
        region: state.region,
        oldBootVolumeId: state.oldBootVolumeId,
        newBootVolumeId: state.newBootVolumeId,
        backupId: state.backupId,
        backupKept: state.backupKept,
        authMode: state.authMode,
        ...(generatedPassword ? { generatedPassword } : {}),
        step: 9,
      };

      const doneJob = await updateJob(env, job.id, {
        status: 'succeeded',
        progress: 100,
        addStep: '（9/9）自动救砖/缩小硬盘完成，实例已恢复运行',
        summary: `实例 ${state.instanceName} 9 步自动救砖完成（新引导卷 ${state.newBootVolumeId}，保留备份：${state.backupKept}）`,
        result: finalResult,
      });

      // 通知严格禁止携带明文随机密码！
      await dispatchNotification(env.DB, {
        event: NOTIFY_EVENTS.dangerOperation,
        title: `[${state.instanceName}] 自动救砖/缩容已完成`,
        body: `实例已完成 9 步自动救砖并恢复运行（新引导卷 ${state.newBootVolumeId}，原卷备份保留：${state.backupKept}）。如需查看一次性登录凭据请登录控制面板作业结果页。`,
        fields: {
          账号: state.accountAlias,
          区域: state.region,
          实例: state.instanceName,
          新引导卷: state.newBootVolumeId ?? '',
        },
      });

      return { job: doneJob, done: true };
    }

    return { job, done: true };
  } catch (err) {
    return failStep(state.step, `执行第 ${state.step} 步`, err);
  }
}

export async function advanceAllRunningRescueJobs(
  env: Env,
  box: CryptoBox,
  budget?: SubrequestBudget,
): Promise<number> {
  const running = await listJobs(env.DB, { activeOnly: true, kind: JOB_KIND_AUTO_RESCUE, limit: 10 });
  let advanced = 0;
  for (const job of running) {
    if (budget && !budget.canSpend(3)) break;
    await advanceRescueJob(env, box, job.id, budget);
    advanced++;
  }
  return advanced;
}
