/**
 * 磁盘空间预警
 *
 * 可用空间低于 4GB 时暂停所有录制、关闭全部监控，并把最大并发上传压到 1；
 * 空间恢复到 8GB 以上后，自动恢复预警前的监控开关与上传并发，监控下一轮
 * 会重新检测直播间并继续录制。两个阈值之间保留滞回区，避免在 4GB 边缘
 * 反复触发/恢复。
 *
 * 预警前的监控开关会持久化到 data 目录，进程在预警期间重启后仍能恢复。
 * 只暂停录制与监控，不干预已在进行的上传：分段照常收尾并走正常后处理流程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, loadSettings, saveSettings } from '../config.js';
import { streamerRepo } from '../db/index.js';
import type { DiskAlertState } from '../types.js';
import { getDiskFreeBytes } from '../utils.js';
import { recorderService } from './recorder.js';
import { grammyService } from './grammy.js';
import { postProcessService } from './postprocess.js';

/** 进入预警的阈值：可用空间低于 4GB */
export const DISK_ALERT_BYTES = 4 * 1024 * 1024 * 1024;
/** 解除预警并恢复监控的阈值：可用空间达到 8GB */
export const DISK_RECOVER_BYTES = 8 * 1024 * 1024 * 1024;

const STATE_FILE = path.join(PATHS.data, 'disk-alert-state.json');

interface PersistedDiskAlertState {
  active: true;
  at: number;
  suspendedStreamerIds: string[];
  uploadConcurrency?: {
    grammyMaxConcurrentUploads: number;
    maxConcurrentUploads: number;
  };
}

let state: DiskAlertState = { active: false, at: null };
let suspendedStreamerIds: string[] = [];
let previousUploadConcurrency: PersistedDiskAlertState['uploadConcurrency'];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function loadPersistedState(): void {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<PersistedDiskAlertState>;
    if (raw.active !== true || !isFiniteNumber(raw.at)) {
      fs.rmSync(STATE_FILE, { force: true });
      return;
    }
    state = { active: true, at: raw.at };
    suspendedStreamerIds = Array.isArray(raw.suspendedStreamerIds)
      ? raw.suspendedStreamerIds.filter((id): id is string => typeof id === 'string')
      : [];
    if (
      raw.uploadConcurrency &&
      isFiniteNumber(raw.uploadConcurrency.grammyMaxConcurrentUploads) &&
      isFiniteNumber(raw.uploadConcurrency.maxConcurrentUploads)
    ) {
      previousUploadConcurrency = {
        grammyMaxConcurrentUploads: raw.uploadConcurrency.grammyMaxConcurrentUploads,
        maxConcurrentUploads: raw.uploadConcurrency.maxConcurrentUploads,
      };
    }
    console.warn(
      `[disk] 读取到未完成的磁盘预警状态（${new Date(raw.at).toISOString()}），` +
        `空间恢复后将自动恢复 ${suspendedStreamerIds.length} 个监控`,
    );
  } catch (e) {
    console.warn('[disk] 读取磁盘预警状态失败，忽略:', e instanceof Error ? e.message : e);
  }
}

function persistState(): void {
  try {
    fs.mkdirSync(PATHS.data, { recursive: true });
    const payload: PersistedDiskAlertState = {
      active: true,
      at: state.at ?? Date.now(),
      suspendedStreamerIds,
      ...(previousUploadConcurrency ? { uploadConcurrency: previousUploadConcurrency } : {}),
    };
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.warn('[disk] 保存磁盘预警状态失败:', e instanceof Error ? e.message : e);
  }
}

function clearPersistedState(): void {
  try {
    fs.rmSync(STATE_FILE, { force: true });
  } catch (e) {
    console.warn('[disk] 清理磁盘预警状态失败:', e instanceof Error ? e.message : e);
  }
}

export function getDiskAlertState(): DiskAlertState {
  return { ...state };
}

/**
 * 预警期间把上传并发压到最低（grammY 与 rclone 均为 1）。
 * 多路大文件同时写盘（尤其 Local Bot API 会先把整份文件复制到同盘临时目录）
 * 会迅速吃光剩余空间；预警期间每轮轮询都兜底一次，手动改大也会被压回。
 */
function clampUploadConcurrency(): void {
  const s = loadSettings();
  if (s.grammyMaxConcurrentUploads === 1 && s.maxConcurrentUploads === 1) return;
  saveSettings({ ...s, grammyMaxConcurrentUploads: 1, maxConcurrentUploads: 1 });
  console.warn('[disk] 已将 grammY / rclone 最大并发上传限制为 1');
  grammyService.reschedule();
  postProcessService.reschedule();
}

function restoreUploadConcurrency(): void {
  if (!previousUploadConcurrency) return;
  const s = loadSettings();
  if (
    s.grammyMaxConcurrentUploads === previousUploadConcurrency.grammyMaxConcurrentUploads &&
    s.maxConcurrentUploads === previousUploadConcurrency.maxConcurrentUploads
  ) {
    return;
  }
  saveSettings({
    ...s,
    grammyMaxConcurrentUploads: previousUploadConcurrency.grammyMaxConcurrentUploads,
    maxConcurrentUploads: previousUploadConcurrency.maxConcurrentUploads,
  });
  console.log(
    `[disk] 已恢复上传并发: grammY=${previousUploadConcurrency.grammyMaxConcurrentUploads}, ` +
      `rclone=${previousUploadConcurrency.maxConcurrentUploads}`,
  );
  grammyService.reschedule();
  postProcessService.reschedule();
}

function enterAlert(freeBytes: number): void {
  const settings = loadSettings();
  state = { active: true, at: Date.now() };
  suspendedStreamerIds = streamerRepo
    .list()
    .filter((s) => s.enabled)
    .map((s) => s.id);
  previousUploadConcurrency = {
    grammyMaxConcurrentUploads: settings.grammyMaxConcurrentUploads,
    maxConcurrentUploads: settings.maxConcurrentUploads,
  };
  persistState();
  console.warn(
    `[disk] 磁盘可用空间不足 4GB（可用 ${Math.round(freeBytes / 1024 / 1024)} MB），` +
      `已暂停全部录制与监控，空间恢复到 8GB 以上后将自动恢复 ${suspendedStreamerIds.length} 个监控；` +
      `最大并发上传限制为 1（已在进行的分段上传不受影响）`,
  );
}

function recoverFromAlert(freeBytes: number): void {
  let restored = 0;
  for (const id of suspendedStreamerIds) {
    const streamer = streamerRepo.get(id);
    if (!streamer) continue;
    if (!streamer.enabled) {
      streamerRepo.update(id, { enabled: true });
      restored++;
    }
  }
  restoreUploadConcurrency();
  const paused = suspendedStreamerIds.length;
  suspendedStreamerIds = [];
  previousUploadConcurrency = undefined;
  state = { active: false, at: null };
  clearPersistedState();
  console.log(
    `[disk] 磁盘可用空间已恢复到 ${(freeBytes / 1024 / 1024 / 1024).toFixed(1)} GB（≥8GB），` +
      `预警解除，已恢复 ${restored}/${paused} 个监控开关，监控将自动继续录制`,
  );
}

loadPersistedState();

export async function enforceDiskAlert(): Promise<void> {
  const settings = loadSettings();
  const freeBytes = getDiskFreeBytes(settings.recordingsDir);

  // 只有恢复到 8GB 以上才解除预警；4GB~8GB 之间保持暂停，避免反复触发。
  if (freeBytes >= DISK_RECOVER_BYTES) {
    if (!state.active) return;
    recoverFromAlert(freeBytes);
    return;
  }

  // 4GB~8GB 且当前没有预警：不进入预警，也不改动监控。
  if (freeBytes >= DISK_ALERT_BYTES) {
    if (!state.active) return;
  } else if (!state.active) {
    enterAlert(freeBytes);
  }

  clampUploadConcurrency();

  // 关闭监控必须先落库：否则监控下一轮会因主播仍在播而立刻重新开录
  for (const s of streamerRepo.list()) {
    if (s.enabled) streamerRepo.update(s.id, { enabled: false });
    if (recorderService.isRecording(s.id)) {
      // 优雅收尾(写文件尾 + 触发本段上传)，后台执行不阻塞轮询
      void recorderService.stop(s.id, 'stream_end').catch((e) => {
        console.error('[disk] 停止录制失败:', e instanceof Error ? e.message : e);
      });
    } else if (s.status === 'recording') {
      // 无活跃录制但库中残留录制态(进程重启)：同步清理并触发上传
      recorderService.forceStop(s.id, 'stream_end');
    }
  }
}
