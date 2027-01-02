import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PATHS, loadSettings } from '../config.js';
import {
  fileRepo,
  jobRepo,
  streamerRepo,
  markPathPendingDelete,
  isPathPendingDelete,
} from '../db/index.js';
import type { PostProcessTrigger, RecordingFile, Settings } from '../types.js';
import {
  ensureDir,
  getDiskFreeBytes,
  newId,
  nowIso,
  removeSidecars,
  runCommand,
  safeName,
  sleep,
} from '../utils.js';
import { renderDanmakuVideo } from '../danmaku/burn.js';
import { danmakuService } from '../danmaku/service.js';
import { grammyService, generateTags } from './grammy.js';
import { isValidRemoteName, isValidRemotePath, sanitizeRcloneText, markRcloneConnected, clearRcloneCaptchaToken, primePikPakUploadCaptcha } from './rclone.js';

/**
 * 后处理:转码(可选) + 执行脚本(默认 rclone 上传到 pikpak:red/主播名/)
 * 支持最大并发上传数控制
 */

/** 上传阶段信息(供文件卡片显示 转码中/上传中) */
export interface UploadPhase {
  fileId: string;
  phase: 'transcoding' | 'uploading' | 'finalizing';
}

/** ExoPlayer/Telegram 在 TS 头尾各扫描 600 个 188 字节包来确定时长 */
const TS_TIMESTAMP_SEARCH_BYTES = 112800;
/** PCR 可能比 112800 字节稀疏得多，向文件尾回扫最多 32 MB 找最后一个 PCR */
const TS_PCR_SCAN_BYTES = 8 * 1024 * 1024;
const TS_PCR_SCAN_LIMIT = 32 * 1024 * 1024;
/** PCR 时钟为 27 MHz = 90 kHz 的 300 倍，33 位 base + 9 位 extension */
const PCR_MODULUS = 2 ** 33 * 300;

interface TsPcrSample {
  offset: number;
  pid: number;
  ticks: number;
}

interface TsPtsSample {
  offset: number;
  pts: number;
}

/** 后处理失败自动重试上限(超时/网络/限流等错误;FloodWait 已在 grammy 内处理) */
const POSTPROCESS_MAX_RETRY = 3;
/** 失败重试退避延迟基数(秒),第 n 次重试延迟 = BASE * 2^(n-1) */
const POSTPROCESS_RETRY_BASE_DELAY_SEC = 60;
/**
 * Telegram Bot API 的文件分片上限为 4000 × 512 KiB = 2,097,152,000 字节。
 * 留出余量，超过此值先无损重封装为 MP4；重封装仍超限则不再自动重试。
 */
const TELEGRAM_SAFE_UPLOAD_BYTES = 2_050_000_000;

/**
 * "结果未知"错误判定:超时类错误不保证请求未被服务端处理,
 * 自动重试可能把同一视频再次投递到 Telegram → 重复上传。
 * 此类错误改为"由用户确认后手动处理",系统不做自动重试。
 */
function isUnknownOutcomeError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes('timed out') ||
    m.includes('timeout') ||
    m.includes('上传超时') ||
    m.includes('结果未知') ||
    m.includes('结果不确定') ||
    m.includes('operation was aborted')
  );
}

/** 队列任务项(attempt = 已尝试次数,用于失败自动重试;resolve/reject 供手动上传等待结果) */
interface QueueItem {
  fileId: string;
  trigger: PostProcessTrigger;
  attempt: number;
  resolve?: () => void;
  reject?: (e: unknown) => void;
}

export class PostProcessService {
  private queue: QueueItem[] = [];
  private activeCount = 0;
  /** 正在执行后处理的文件 id 集合(防止同一文件被并发/排队重复上传) */
  private inFlight = new Set<string>();
  /** 上传阶段跟踪(fileId → 阶段) */
  private phaseMap = new Map<string, UploadPhase>();
  /** 阶段变更实时推送事件源(SSE) */
  private emitter = new EventEmitter();

  /** 当前所有阶段快照(供 SSE 新连接初始化) */
  getPhaseSnapshot(): UploadPhase[] {
    return Array.from(this.phaseMap.values());
  }

  /** 订阅实时阶段推送,返回取消订阅函数 */
  subscribe(listener: (p: UploadPhase) => void): () => void {
    this.emitter.on('progress', listener);
    return () => this.emitter.off('progress', listener);
  }

  /** 设置/更新上传阶段,并实时广播给所有 SSE 订阅者 */
  private setPhase(fileId: string, patch: Partial<UploadPhase>) {
    const existing = this.phaseMap.get(fileId);
    let next: UploadPhase;
    if (existing) {
      next = { ...existing, ...patch };
    } else {
      next = { fileId, phase: 'uploading', ...patch };
    }
    this.phaseMap.set(fileId, next);
    this.emitter.emit('progress', next);
  }

  /** 清除上传阶段 */
  private clearPhase(fileId: string) {
    this.phaseMap.delete(fileId);
  }

  enqueue(fileId: string, trigger: PostProcessTrigger, attempt = 0) {
    // 防重复入队:同一文件已在执行中或已排队时丢弃新任务。
    // 修复重复上传根因之一:同一段文件可能被多次触发(下播+手动停止+切片、
    // 手动上传+自动任务、失败重试+手动点击),旧逻辑排队两个任务分别执行,
    // 第一个成功后第二个又上传一遍。
    if (this.inFlight.has(fileId) || this.queue.some((q) => q.fileId === fileId)) {
      console.warn(`[postprocess] 忽略重复入队: ${fileId} (已有任务在队列/执行中)`);
      return;
    }
    this.queue.push({ fileId, trigger, attempt });
    void this.pump();
  }

  /**
   * 丢弃指定文件的排队任务与进度跟踪(删除主播/文件时调用),
   * 防止文件删除后队列中的任务再把已删文件上传/登记。
   * 已处于执行中的任务无法中止,但会因文件不存在而安全失败。
   */
  discard(fileIds: string[]) {
    const ids = new Set(fileIds);
    if (ids.size === 0) return;
    const removed = this.queue.filter((item) => item.fileId && ids.has(item.fileId));
    this.queue = this.queue.filter((item) => !item.fileId || !ids.has(item.fileId));
    // 手动上传在队列里等待时被取消:结束其 Promise,避免请求悬挂
    for (const item of removed) item.reject?.(new Error('文件已删除,任务已取消'));
    for (const id of ids) {
      this.clearPhase(id);
    }
  }

  /**
   * 启动恢复:进程重启会中断正在后处理/上传的任务,文件停在 processing、
   * 任务停在 running。这里统一回滚,避免界面一直显示"上传中"却没有任务在跑。
   * 返回回滚条数。
   */
  recoverInterrupted(): number {
    let count = 0;
    for (const job of jobRepo.list(500)) {
      if (job.status !== 'running') continue;
      jobRepo.update(job.id, {
        status: 'failed',
        finishedAt: nowIso(),
        log: `${job.log || ''}\n[interrupted] 进程重启,任务已中断\n`,
      });
      count++;
    }
    for (const f of fileRepo.list()) {
      if (f.status !== 'processing') continue;
      fileRepo.update(f.id, {
        status: 'ready',
        error: '上次处理被进程重启中断,可重新上传',
      });
      this.clearPhase(f.id);
      count++;
    }
    return count;
  }

  async runNow(fileId: string, trigger: PostProcessTrigger = 'manual') {
    // 同一文件正在处理或排队中:直接拒绝,避免"手动上传 + 自动任务"并发重复上传
    if (this.inFlight.has(fileId) || this.queue.some((q) => q.fileId === fileId)) {
      throw new Error('该文件正在后处理中,请稍候');
    }
    // 手动上传同样受「最大并发上传数」约束:有空位立即执行,否则排队等前面的传完
    if (this.activeCount < this.getMaxConcurrent()) {
      this.activeCount++;
      this.inFlight.add(fileId);
      try {
        await this.execute(fileId, trigger);
      } finally {
        this.activeCount--;
        this.inFlight.delete(fileId);
        void this.pump();
      }
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.queue.push({ fileId, trigger, attempt: 0, resolve, reject });
      void this.pump();
    });
  }

  /**
   * 上传并发上限变更后立即按新上限调度(保存配置、空间预警压到 1 时调用):
   * 调大即启动排队中的文件,调小不再启动新任务。
   */
  reschedule() {
    void this.pump();
  }

  private getMaxConcurrent(): number {
    const s = loadSettings();
    // grammY 与 rclone 完全独立并发:
    // grammY 使用 grammyMaxConcurrentUploads, rclone 使用 maxConcurrentUploads
    if (s.uploadTool === 'grammy') {
      const max = s.grammyMaxConcurrentUploads || 1;
      return Math.max(1, max);
    }
    const max = s.maxConcurrentUploads || 2;
    return Math.max(1, max);
  }

  private async pump() {
    // 并发调度:只要队列有任务且未达到并发上限,就启动新任务
    while (this.queue.length > 0 && this.activeCount < this.getMaxConcurrent()) {
      const item = this.queue.shift()!;
      // 同一文件已在执行中(理论上队列已去重,此处为二次防护):跳过该任务
      if (this.inFlight.has(item.fileId)) {
        console.warn(`[postprocess] 跳过重复任务: ${item.fileId} (执行中)`);
        item.reject?.(new Error('该文件正在后处理中,请稍候'));
        continue;
      }
      this.activeCount++;
      this.inFlight.add(item.fileId);
      void this.execute(item.fileId, item.trigger, item.attempt)
        .then(() => item.resolve?.())
        .catch((e) => {
          console.error('[postprocess]', e);
          item.reject?.(e instanceof Error ? e : new Error(String(e)));
        })
        .finally(() => {
          this.activeCount--;
          this.inFlight.delete(item.fileId);
          void this.pump();
        });
    }
  }

  private shouldRun(trigger: PostProcessTrigger): boolean {
    const s = loadSettings();
    if (trigger === 'manual') return true;
    if (trigger === 'stream_end') return s.postProcessOnStreamEnd;
    if (trigger === 'manual_stop') return s.postProcessOnManualStop;
    if (trigger === 'segment') return s.postProcessOnSegment;
    return false;
  }

  private async execute(fileId: string, trigger: PostProcessTrigger, attempt = 0) {
    if (!this.shouldRun(trigger)) {
      return { skipped: true };
    }

    const file = fileRepo.get(fileId);
    if (!file) throw new Error(`文件不存在: ${fileId}`);
    // 后端状态守卫:正在录制的文件不可上传;处理中的文件防止并发重复执行(转码竞态/重复上传)
    if (file.status === 'recording') {
      throw new Error('文件正在录制中,无法上传');
    }
    if (file.status === 'processing') {
      throw new Error('文件正在处理中,请稍候');
    }
    // 已上传(含 copy 模式保留本地副本)的文件禁止重复上传:
    // 防止"失败自动重试定时器"与"用户手动上传"竞态造成 Telegram 重复视频
    if (file.status === 'uploaded') {
      throw new Error('文件已上传,无需重复上传');
    }
    if (!fs.existsSync(file.absolutePath)) {
      throw new Error(`本地文件丢失: ${file.absolutePath}`);
    }

    const settings = loadSettings();
    // 兜底与默认一致:未配置时为 grammY
    const uploadTool = settings.uploadTool || 'grammy';
    const uploadMode = uploadTool === 'grammy' ? settings.grammyMode : settings.rcloneMode;
    const jobId = newId('job');
    const job = {
      id: jobId,
      trigger,
      fileId: file.id,
      streamerName: file.streamerName,
      filename: file.filename,
      status: 'running' as const,
      log: '',
      createdAt: nowIso(),
      finishedAt: null as string | null,
      uploadTool,
      uploadMode,
      size: file.size || (file.absolutePath && fs.existsSync(file.absolutePath) ? fs.statSync(file.absolutePath).size : 0),
    };
    jobRepo.create(job);

    // 记录上传工具和模式
    fileRepo.update(file.id, {
      status: 'processing',
      uploadTool,
      uploadMode,
    });

    // 初始化上传阶段跟踪
    this.setPhase(file.id, { phase: 'transcoding' });

    // 日志落库节流:部分 ffmpeg 输出会按字形/帧粒度刷屏(如 libass 对弹幕中
    // emoji 的缺字形提示, 单条视频可达数万行)。若每行都全量 UPDATE log 字段,
    // 会产生 O(n²) 写放大拖垮磁盘 IO 与事件循环(实测曾达 ~100MB/s 持续写入,
    // 导致 API 全部超时、UI 卡死)。合并为最多 1s 写一次并限制日志上限。
    const LOG_FLUSH_INTERVAL_MS = 1000;
    const LOG_MAX_CHARS = 256 * 1024;
    let log = '';
    let logDirty = false;
    let logTimer: NodeJS.Timeout | null = null;
    const flushLog = () => {
      if (logTimer) {
        clearTimeout(logTimer);
        logTimer = null;
      }
      if (!logDirty) return;
      logDirty = false;
      try {
        jobRepo.update(jobId, { log });
      } catch (e) {
        console.error('[postprocess] 任务日志写库失败(不影响上传):', e instanceof Error ? e.message : e);
      }
    };
    const append = (line: string) => {
      log += line + '\n';
      if (log.length > LOG_MAX_CHARS) {
        log = '...(较早日志已截断)\n' + log.slice(-LOG_MAX_CHARS);
      }
      logDirty = true;
      if (!logTimer) {
        logTimer = setTimeout(flushLog, LOG_FLUSH_INTERVAL_MS);
        logTimer.unref();
      }
    };

    try {
      let workFile = file;
      const isStripchat = this.isStripchatFile(file);

      // 弹幕烧录:开启录制弹幕且存在同名弹幕文件时,把弹幕渲染进画面(重编码为 mp4)
      let burned = false;
      const danmakuXml = this.resolveDanmakuXml(file);
      if (danmakuXml) {
        const srcBytes =
          file.size ||
          (fs.existsSync(file.absolutePath) ? fs.statSync(file.absolutePath).size : 0);
        const freeBytes = getDiskFreeBytes(path.dirname(file.absolutePath));
        if (freeBytes < srcBytes * 1.5 + 256 * 1024 * 1024) {
          append(`[danmaku] 磁盘空间不足,跳过弹幕烧录,按普通流程处理`);
        } else {
          const burnedFile = await this.burnDanmakuToMp4(
            file,
            danmakuXml,
            settings.ffmpegPath,
            append,
          );
          if (burnedFile) {
            workFile = burnedFile;
            burned = true;
          }
        }
      }

      // 「MP4 容器」开关:其他平台的 TS 只做无损重封装,绝不重编码。
      // Stripchat 走独立链路，始终输出 MP4，不受此开关控制。
      if (isStripchat) {
        append('[stripchat] 独立 MP4 链路:忽略「MP4 容器」开关');
        if (workFile.filename.toLowerCase().endsWith('.ts')) {
          // 兼容升级前已落盘的 Stripchat TS 文件：只做无损 MP4 重封装。
          append('[stripchat] 旧 TS 产物 → MP4 无损重封装');
          workFile = await this.remuxTsToMp4(workFile, settings.ffmpegPath, append);
        }
      } else if (!burned && settings.autoTranscode && !file.filename.toLowerCase().endsWith('.mp4')) {
        // 磁盘空间守卫:输出与源文件需同时存在
        const srcBytes =
          file.size ||
          (fs.existsSync(file.absolutePath) ? fs.statSync(file.absolutePath).size : 0);
        const freeBytes = getDiskFreeBytes(path.dirname(file.absolutePath));
        if (freeBytes < srcBytes * 1.1 + 256 * 1024 * 1024) {
          throw new Error(
            `「MP4 容器」无损重封装磁盘空间不足(可用 ${Math.round(freeBytes / 1024 / 1024)} MB,` +
              `需要约 ${Math.round((srcBytes * 1.1 + 256 * 1024 * 1024) / 1024 / 1024)} MB),已停止上传`,
          );
        }
        if (file.filename.toLowerCase().endsWith('.ts')) {
          append('[transcode] TS→MP4 无损重封装(不重编码,moov 置头)');
          workFile = await this.remuxTsToMp4(file, settings.ffmpegPath, append);
        } else {
          // 非 TS 的旧格式(如 FLV)保留原有转码兼容路径
          append('[transcode] 非 TS 源文件,使用兼容转码路径');
          workFile = await this.transcodeToMp4(file, settings.ffmpegPath, append);
        }
      } else if (burned) {
        append(`[transcode] 跳过(已完成弹幕烧录,输出已是 MP4)`);
      } else {
        const skipReason = file.filename.toLowerCase().endsWith('.mp4')
          ? '文件已是 MP4 容器,无需重封装'
          : '未开启「MP4 容器」开关,保留 TS 直传';
        append(`[transcode] 跳过(${skipReason})`);
      }

      if (isStripchat && !workFile.filename.toLowerCase().endsWith('.mp4')) {
        throw new Error(`Stripchat 独立链路产物不是 MP4: ${workFile.filename}`);
      }

      // MP4 产物统一补 faststart:
      // Stripchat 独立链路和 TS→MP4 重封装都应已置头；这里再做一次幂等检查，
      // 防止旧文件或异常产物把 moov 留在文件尾（时长/拖动异常）。
      // 仅移动 moov 位置，不重编码。
      if (workFile.filename.toLowerCase().endsWith('.mp4')) {
        if (this.hasFaststart(workFile.absolutePath)) {
          append(`[faststart] 跳过(moov 已在文件头)`);
        } else {
          workFile = await this.ensureFaststart(workFile, settings.ffmpegPath, append);
        }
      }

      // TS 容器没有时长索引，播放器只能靠文件头/尾 112800 字节内的 PCR
      // 计算总时长并启用拖动。默认 PCR 约 100ms 一个，高码率时会落在窗口外，
      // 表现为 Telegram 显示 00:00、进度条无法拖动。上传前必须再守一道门。
      if (workFile.filename.toLowerCase().endsWith('.ts')) {
        workFile = await this.ensureTsSeekable(workFile, append);
      }

      // Telegram 单文件有 4000 个 512KiB 分片的上限。TS 的 188 字节包开销
      // 会让 2.10GB 的录制超过该上限；先无损重封装为 MP4，通常可降到约 2.04GB。
      // 这样 2.10GB 的遗留 TS 也能上传，且不重编码、不丢画面。
      if (uploadTool === 'grammy') {
        const uploadSize = fs.statSync(workFile.absolutePath).size;
        if (uploadSize > TELEGRAM_SAFE_UPLOAD_BYTES) {
          if (workFile.filename.toLowerCase().endsWith('.ts')) {
            const freeBytes = getDiskFreeBytes(path.dirname(workFile.absolutePath));
            if (freeBytes < uploadSize * 1.05 + 256 * 1024 * 1024) {
              throw new Error(
                `文件 ${workFile.filename} 超出 Telegram 上传上限，` +
                  `重封装需要约 ${Math.round(uploadSize / 1024 / 1024)} MB 可用空间，当前不足`,
              );
            }
            append(
              `[upload] 文件 ${(uploadSize / 1024 / 1024).toFixed(1)} MB 超出 Telegram 安全上限，` +
                `先无损重封装为 MP4`,
            );
            workFile = await this.remuxTsToMp4(workFile, settings.ffmpegPath, append);
            const remuxedSize = fs.statSync(workFile.absolutePath).size;
            if (remuxedSize > TELEGRAM_SAFE_UPLOAD_BYTES) {
              throw new Error(
                `文件重封装后仍为 ${(remuxedSize / 1024 / 1024).toFixed(1)} MB，` +
                  `超出 Telegram 上传上限，请开启更小的切片大小后重新录制`,
              );
            }
          } else {
            throw new Error(
              `文件 ${workFile.filename} 为 ${(uploadSize / 1024 / 1024).toFixed(1)} MB，` +
                `超出 Telegram 上传上限，请开启更小的切片大小后重新录制`,
            );
          }
        }
      }

      // 根据上传工具选择上传路径
      this.setPhase(workFile.id, { phase: 'uploading' });
      if (uploadTool === 'grammy') {
        if (isStripchat) {
          await this.executeStripchatUpload(workFile, settings, trigger, append);
        } else {
          await this.executeGrammyUpload(workFile, settings, trigger, append);
        }
      } else {
        await this.executeRcloneUpload(workFile, settings, trigger, append, jobId);
      }
      this.setPhase(workFile.id, { phase: 'finalizing' });

      // move 模式:上传完成 → 先标记 uploaded(语义上"已上传成功"),
      // 再删除本地文件与记录。即使后续清理失败,记录也绝不会被再次上传
      // (修复重复上传根因之一:此前"上传成功→清理异常"会被标记 error,
      //  用户/自动重试会再次上传同一视频)。
      const isMoveMode =
        (uploadTool === 'grammy' && settings.grammyMode === 'move') ||
        (uploadTool === 'rclone' && settings.rcloneMode === 'move');

      let deletedLocal = false;
      let deleteFailed = '';
      if (isMoveMode) {
        // 1) 先标记 uploaded:任何后续清理异常都不会造成重复上传
        const stillExistsAtMark =
          !!workFile.absolutePath && fs.existsSync(workFile.absolutePath);
        fileRepo.update(workFile.id, {
          status: 'uploaded',
          uploadedAt: nowIso(),
          absolutePath: stillExistsAtMark ? workFile.absolutePath : '',
          size: stillExistsAtMark ? fs.statSync(workFile.absolutePath).size : 0,
          error: null,
        });

        // 2) 删除本地物理文件(带重试,确保真正删除;rclone/grammy move 可能已删)
        if (workFile.absolutePath && fs.existsSync(workFile.absolutePath)) {
          let unlinked = false;
          for (let i = 0; i < 5 && !unlinked; i++) {
            try {
              fs.unlinkSync(workFile.absolutePath);
              unlinked = true;
            } catch (e) {
              if (i < 4) {
                await sleep(300);
              } else {
                const msg = e instanceof Error ? e.message : String(e);
                deleteFailed = msg;
                append(`[cleanup] 删除本地文件失败(重试后仍失败): ${msg}`);
              }
            }
          }
          if (unlinked) {
            append(`[cleanup] ${uploadTool}·move 已删除本地文件`);
            deletedLocal = true;
          }
        }

        // 3) 同名侧车文件(预览图/弹幕 XML)一并清理,保留主播文件夹
        if (workFile.absolutePath) {
          const sidecars = removeSidecars(workFile.absolutePath);
          if (sidecars.length) {
            append(
              `[cleanup] 已删除同名侧车文件: ${sidecars.map((p) => path.basename(p)).join(', ')}`,
            );
          }
        }
        // 登记"待删除"墓碑:即使物理文件删除稍慢/失败(如被占用),
        // 磁盘同步 syncFilesFromDisk 也不会把该文件重新登记成幽灵卡片
        if (workFile.absolutePath) {
          markPathPendingDelete(workFile.absolutePath);
        }

        // 3) 删除文件记录(move:卡片随文件一起消失;失败仅告警,
        //    记录保留为 uploaded,不会再次上传)
        append(`[cleanup] ${uploadTool}·move 上传完成,删除文件记录`);
        try {
          fileRepo.remove(workFile.id);
          // 清理指向同一本地文件的残留记录:防止磁盘同步在转码期间
          // 生成重复记录,导致上传完成后残留"幽灵"卡片
          for (const dup of fileRepo.list()) {
            if (
              dup.id !== workFile.id &&
              dup.absolutePath &&
              dup.absolutePath === workFile.absolutePath
            ) {
              fileRepo.remove(dup.id);
            }
          }
          deletedLocal = true;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          append(
            `[cleanup] 删除文件记录失败(记录已保留为"已上传"状态,不会重复上传): ${msg}`,
          );
          console.warn(`[postprocess] 删除文件记录失败(已保留为 uploaded): ${msg}`);
        }
        // 上传成功但物理文件未能删除:发出醒目警告,提示手工清理,
        // 否则该文件将成为不占卡片、不再被同步登记的"孤儿文件"堆积在磁盘
        if (deleteFailed) {
          append(
            `[cleanup] 【警告】文件已上传,但本地文件删除失败(已记录墓碑,不再显示为卡片)。` +
              `请手动清理: ${workFile.absolutePath} (原因: ${deleteFailed})`,
          );
          console.error(
            `[postprocess] move 模式下本地文件删除失败,请手动清理: ${workFile.absolutePath} (${deleteFailed})`,
          );
        }
      } else {
        const stillExists =
          !!workFile.absolutePath && fs.existsSync(workFile.absolutePath);
        deletedLocal = !stillExists;
        fileRepo.update(workFile.id, {
          status: 'uploaded',
          uploadedAt: nowIso(),
          absolutePath: stillExists ? workFile.absolutePath : '',
          size: stillExists ? fs.statSync(workFile.absolutePath).size : 0,
          error: null,
        });
      }
      jobRepo.update(jobId, {
        status: 'success',
        log,
        finishedAt: nowIso(),
      });
      append('[done] 后处理成功');
      return { ok: true, deleted: deletedLocal };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      append(`[fail] ${msg}`);

      // PikPak captcha_token 失效会导致上传持续失败:删除后由下次重试自动重新获取
      if (/captcha_invalid/i.test(msg)) clearRcloneCaptchaToken();

      // 上传已成功(标记 uploaded)后发生的清理类异常:不再覆盖为 error,
      // 否则用户/自动重试会再次上传同一视频(重复上传根因之一)
      const latestRec = fileRepo.get(file.id);
      if (latestRec && latestRec.status === 'uploaded') {
        append('[warn] 文件已上传成功,仅记录清理异常,不标记失败、不重试');
        jobRepo.update(jobId, {
          status: 'success',
          log,
          finishedAt: nowIso(),
        });
        throw error;
      }

      // 结果未知错误(超时等):不自动重试 —— 请求可能已被服务端处理,
      // 自动重试会把同一视频二次投递到 Telegram;改为标记 error 并提示用户
      // 先确认群组是否已收到,确认未收到后再手动重试。
      const unknownOutcome = isUnknownOutcomeError(msg);
      const permanentUploadError =
        /FILE_PARTS_INVALID|超出 Telegram 上传上限|重封装后仍/i.test(msg);

      // 本地文件仍完好且非"结果未知"错误时自动延迟重试(网络/限流等瞬时错误),
      // 最多 POSTPROCESS_MAX_RETRY 次;全部失败后才标记永久 error。
      const fileStillExists = !!file.absolutePath && fs.existsSync(file.absolutePath);
      const canRetry =
        attempt < POSTPROCESS_MAX_RETRY &&
        fileStillExists &&
        !unknownOutcome &&
        !permanentUploadError;

      if (canRetry) {
        // 任务记录立即完结(该次尝试失败),文件记录回退为 ready 供重试/手动触发
        jobRepo.update(jobId, {
          status: 'failed',
          log,
          finishedAt: nowIso(),
        });
        fileRepo.update(file.id, {
          status: 'ready',
          error: msg,
        });
        const delaySec = POSTPROCESS_RETRY_BASE_DELAY_SEC * 2 ** attempt;
        append(`[retry] 将在 ${delaySec}s 后自动重试 (第 ${attempt + 1}/${POSTPROCESS_MAX_RETRY} 次)`);
        console.warn(
          `[postprocess] ${file.filename} 上传失败,将在 ${delaySec}s 后自动重试: ${msg}`,
        );
        setTimeout(() => {
          // 重试前复查:记录可能已被手动删除/上传完成(move 删除记录或 copy 标记 uploaded),
          // 此时不再入队,避免重复上传或对已删文件做无意义重试
          const latest = fileRepo.get(file.id);
          if (!latest) return;
          if (latest.status === 'uploaded' || latest.status === 'recording') return;
          this.enqueue(file.id, trigger, attempt + 1);
        }, delaySec * 1000);
      } else {
        fileRepo.update(file.id, {
          status: 'error',
          error: unknownOutcome
            ? `${msg}\n【注意】超时不代表未收到:请先在 Telegram 确认视频是否已上传成功,` +
              `确认未收到后再手动重试(系统不会自动重试超时错误,避免重复上传)`
            : msg,
        });
        jobRepo.update(jobId, {
          status: 'failed',
          log,
          finishedAt: nowIso(),
        });
      }
      throw error;
    } finally {
      // 清除上传进度跟踪
      this.clearPhase(file.id);
      // 清理日志节流定时器(避免任务结束后残留定时器持续写库)
      if (logTimer) {
        clearTimeout(logTimer);
        logTimer = null;
      }
      // 清理临时脚本(兼容两种命名,确保失败路径也不残留)
      for (const name of [`post_${jobId}.sh`, `post_rclone_${jobId}.sh`]) {
        try {
          const scriptPath = path.join(PATHS.data, 'scripts', name);
          if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
        } catch {
          // ignore
        }
      }
    }
  }

  /** grammY 上传路径(替代原 tdl) */
  private async executeGrammyUpload(
    workFile: RecordingFile,
    settings: Settings,
    trigger: PostProcessTrigger,
    append: (s: string) => void,
  ) {
    append(`[grammy] 使用 grammY 上传 trigger=${trigger}`);
    append(`[grammy] mode=${settings.grammyMode}`);

    // 生成标签
    const streamer = workFile.streamerId
      ? streamerRepo.get(workFile.streamerId)
      : null;
    const tags = generateTags({
      streamerName: workFile.streamerName,
      platform: streamer?.platform || 'xhs',
      douyinId: streamer?.platform === 'douyin' ? streamer.roomId || undefined : undefined,
    });
    append(`[grammy] 标签: ${tags}`);

    // 使用内置 grammY 上传(连接 Local Bot API Server)
    append(`[grammy] 使用内置 grammY + Local Bot API Server 上传`);
    const uploadResult = await grammyService.upload({
      settings,
      filePath: workFile.absolutePath,
      caption: tags,
      onLog: append,
    });
    append(`[grammy] 远程路径: ${uploadResult.remotePath}`);
    fileRepo.update(workFile.id, { remotePath: uploadResult.remotePath });

    // move 模式:删除本地文件
    if (
      settings.grammyMode === 'move' &&
      workFile.absolutePath &&
      fs.existsSync(workFile.absolutePath)
    ) {
      try {
        fs.unlinkSync(workFile.absolutePath);
        append('[cleanup] move 模式: 已删除本地文件');
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        append(`[cleanup] 删除本地文件失败: ${msg}`);
      }
    }
  }

  /** rclone 上传路径(原有逻辑) */
  private async executeRcloneUpload(
    workFile: RecordingFile,
    settings: Settings,
    trigger: PostProcessTrigger,
    append: (s: string) => void,
    jobId: string,
  ) {
    // remote 名与网盘根目录校验(防注入/路径穿越):不合法直接失败,不执行脚本
    if (!isValidRemoteName(settings.rcloneRemote) || !isValidRemotePath(settings.rcloneRemotePath)) {
      throw new Error('rclone 远程名或网盘根目录不合法,请到「后处理 → rclone」重新保存配置');
    }

    // 写临时脚本执行(文件名与 jobId 绑定,失败时由 execute() 的 finally 精确清理)
    const scriptDir = path.join(PATHS.data, 'scripts');
    ensureDir(scriptDir);
    const scriptPath = path.join(scriptDir, `post_rclone_${jobId}.sh`);
    const scriptBody = settings.postProcessScript || '';
    fs.writeFileSync(scriptPath, scriptBody.replace(/\r\n/g, '\n'), {
      mode: 0o755,
    });
    try {
      fs.chmodSync(scriptPath, 0o755);
    } catch {
      // ignore on some fs
    }

    const remotePath = `${settings.rcloneRemote}:${settings.rcloneRemotePath}/${safeName(workFile.streamerName)}/${workFile.filename}`;
    append(`[rclone] 执行后处理脚本 trigger=${trigger}`);
    append(`[rclone] mode=${settings.rcloneMode} delete_local=${settings.rcloneDeleteLocalOnMove}`);
    append(`[rclone] remote=${remotePath}`);

    const errLines: string[] = [];
    try {
      if (await primePikPakUploadCaptcha()) {
        append('[rclone] 已预取 PikPak 上传验证 token');
      }
    } catch (e) {
      append(
        `[rclone] 预取 PikPak 上传验证 token 失败: ${sanitizeRcloneText(
          e instanceof Error ? e.message : String(e),
        )}`,
      );
    }
    const { done } = runCommand('sh', [scriptPath], {
      env: {
        LUMIREC_FILE_PATH: workFile.absolutePath,
        LUMIREC_FILE_NAME: workFile.filename,
        LUMIREC_STREAMER: safeName(workFile.streamerName),
        LUMIREC_REMOTE: settings.rcloneRemote,
        LUMIREC_REMOTE_ROOT: settings.rcloneRemotePath,
        LUMIREC_TRIGGER: trigger,
        LUMIREC_RCLONE: settings.rclonePath,
        LUMIREC_RCLONE_MODE: settings.rcloneMode,
        LUMIREC_TRANSFERS: String(settings.maxConcurrentUploads || 2),
        LUMIREC_DELETE_LOCAL: settings.rcloneDeleteLocalOnMove ? '1' : '0',
        // 旧命名(RED_*)保留,兼容已保存的旧脚本
        RED_FILE_PATH: workFile.absolutePath,
        RED_FILE_NAME: workFile.filename,
        RED_STREAMER: safeName(workFile.streamerName),
        RED_REMOTE: settings.rcloneRemote,
        RED_REMOTE_ROOT: settings.rcloneRemotePath,
        RED_TRIGGER: trigger,
        RED_RCLONE: settings.rclonePath,
        RED_RCLONE_MODE: settings.rcloneMode,
        RED_DELETE_LOCAL: settings.rcloneDeleteLocalOnMove ? '1' : '0',
        RCLONE_CONFIG: process.env.RCLONE_CONFIG || '/config/rclone/rclone.conf',
        HOME: process.env.HOME || '/home/node',
        PATH: process.env.PATH,
      },
      onStdout: (raw) => {
        const line = sanitizeRcloneText(raw);
        append(`[out] ${line}`);
      },
      onStderr: (raw) => {
        const line = sanitizeRcloneText(raw);
        append(`[err] ${line}`);
        if (line.includes('ERROR')) errLines.push(line);
      },
    });

    const result = await done;
    if (result.code !== 0) {
      let detailMsg = '';
      if (errLines.length > 0) {
        const line = errLines[0];
        const codeMatch = line.match(/Error "([^"]+)"/);
        const titleMatch = line.match(/"title"\s*:\s*"([^"]+)"/);
        if (codeMatch && titleMatch) {
          detailMsg = `${codeMatch[1]}: ${titleMatch[1]}`;
        } else if (titleMatch) {
          detailMsg = titleMatch[1];
        } else if (codeMatch) {
          detailMsg = codeMatch[1];
        } else {
          const rawMatch = line.match(/\] ERROR\s*:\s*(.+)/);
          detailMsg = rawMatch
            ? rawMatch[1].trim()
            : line.replace(/^\[err\]\s*/, '').trim();
          if (detailMsg.length > 200) detailMsg = detailMsg.slice(0, 200) + '...';
        }
      }
      throw new Error(detailMsg || `脚本退出码 ${result.code}`);
    }

    fileRepo.update(workFile.id, { remotePath });
    // 实际上传成功 → 即时刷新 rclone 连接状态
    markRcloneConnected();

    // move 模式兜底:rclone move 已自带删除;此处仅在脚本可能未删时强制清一次
    if (
      settings.rcloneMode === 'move' &&
      workFile.absolutePath &&
      fs.existsSync(workFile.absolutePath)
    ) {
      try {
        fs.unlinkSync(workFile.absolutePath);
        append('[cleanup] move 模式: 已删除本地文件');
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        append(`[cleanup] 删除本地文件失败: ${msg}`);
      }
    }

    // 清理临时脚本
    try {
      if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath);
    } catch { /* ignore */ }
  }

  private async transcodeToMp4(
    file: RecordingFile,
    ffmpegPath: string,
    append: (s: string) => void,
  ): Promise<RecordingFile> {
    const dir = path.dirname(file.absolutePath);
    const base = path.basename(file.filename, path.extname(file.filename));
    const outName = `${base}.mp4`;
    const outPath = path.join(dir, outName);
    const rel = path
      .relative(loadSettings().recordingsDir, outPath)
      .replace(/\\/g, '/');

    // 关键:先更新文件记录指向 .mp4 目标路径(保持 processing 状态),再执行转码。
    // 否则转码期间磁盘同步 syncFilesFromDisk 扫描到"尚无记录"的 .mp4 时,
    // 会新建一条 ready 重复记录;move 上传完成后该重复记录残留成"幽灵卡片",
    // 表现为"上传完成后文件记录不会自动删除"。
    fileRepo.update(file.id, {
      filename: outName,
      absolutePath: outPath,
      relativePath: rel,
      format: 'mp4',
      status: 'processing',
    });

    try {
      // 策略1: 全流 copy(最佳 — 完全保留原始分辨率/码率/帧率/编码)
      append(`[transcode] 尝试 -c copy(保留原始画质)`);
      const tryCopy = await this.runFfmpeg(
        ffmpegPath,
        [
          '-y',
          '-i',
          file.absolutePath,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          outPath,
        ],
        append,
      );

      if (tryCopy && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) {
        append('[transcode] -c copy 成功,原始画质完整保留');
      } else {
        // 策略2: 视频copy + 音频转码(常用于音频编码不兼容 MP4 的情况)
        append('[transcode] -c copy 失败,尝试 -c:v copy -c:a aac');
        const tryVideoCopy = await this.runFfmpeg(
          ffmpegPath,
          [
            '-y',
            '-i',
            file.absolutePath,
            '-c:v',
            'copy',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            '-movflags',
            '+faststart',
            outPath,
          ],
          append,
        );

        if (tryVideoCopy && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) {
          append('[transcode] -c:v copy 成功,视频原始画质保留');
        } else {
          // 策略3: 高质量重编码(仅在 copy 完全失败时使用)
          // 使用 CRF 18(视觉无损)+ medium 预设,保留原始分辨率和帧率
          append('[transcode] copy 均失败,使用高质量重编码 CRF=18');
          const re = await this.runFfmpeg(
            ffmpegPath,
            [
              '-y',
              '-i',
              file.absolutePath,
              '-c:v',
              'libx264',
              '-preset',
              'medium',
              '-crf',
              '18',
              '-pix_fmt',
              'yuv420p',
              '-c:a',
              'aac',
              '-b:a',
              '192k',
              '-movflags',
              '+faststart',
              outPath,
            ],
            append,
          );
          // 转码失败:清理半成品文件,防止 syncFilesFromDisk 把残骸登记成"幽灵"卡片
          const outOk = re && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024;
          if (!outOk) {
            try {
              if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
            } catch { /* ignore */ }
            throw new Error('转码失败');
          }
        }
      }

      // 删除源文件(非 mp4)
      if (file.absolutePath !== outPath) {
        try {
          fs.unlinkSync(file.absolutePath);
        } catch {
          // ignore
        }
      }

      const size = fs.statSync(outPath).size;

      // 转码完成后保持 processing 状态(不能改回 ready):
      // 否则前端会误判为"就绪",进度轮询停止、上传进度/速度/进度条丢失,
      // 且可能被再次点击"上传"触发并发。等待后续上传完成后再更新最终状态。
      const updated = fileRepo.update(file.id, {
        size,
        status: 'processing',
      });
      return updated || file;
    } catch (e) {
      // 转码失败:回滚记录到源文件路径(状态由调用方置为 error),
      // 保证记录的 absolutePath 与实际存在的文件一致
      fileRepo.update(file.id, {
        filename: file.filename,
        absolutePath: file.absolutePath,
        relativePath: file.relativePath,
        size: file.size,
        format: file.format,
      });
      throw e;
    }
  }

  /** 是否为 Stripchat 独立录制产物（MP4 独立链路）。 */
  private isStripchatFile(file: RecordingFile): boolean {
    if (file.platform === 'stripchat') return true;
    if (!file.streamerId) return false;
    return streamerRepo.get(file.streamerId)?.platform === 'stripchat';
  }

  /**
   * 判断文件是否需要弹幕烧录: 主播开启录制弹幕且存在同名非空 XML 时返回其路径。
   */
  private resolveDanmakuXml(file: RecordingFile): string | null {
    if (!file.streamerId) return null;
    const streamer = streamerRepo.get(file.streamerId);
    if (!streamer || !streamer.recordDanmaku) return null;
    if (!danmakuService.supports(streamer.platform)) return null;
    const xmlPath = file.absolutePath.replace(/\.[^./\\]+$/, '.xml');
    try {
      const st = fs.statSync(xmlPath);
      if (!st.isFile() || st.size < 64) return null;
      // 已烧录过(如上传失败重试再次进入)不再重复烧录, 避免弹幕重影
      if (fs.readFileSync(xmlPath, 'utf8').includes('danmaku-burned')) return null;
    } catch {
      return null;
    }
    return xmlPath;
  }

  /** Stripchat 独立 Telegram 上传链路：上传前必须走 MP4 + 完整元数据。 */
  private async executeStripchatUpload(
    workFile: RecordingFile,
    settings: Settings,
    trigger: PostProcessTrigger,
    append: (s: string) => void,
  ) {
    append('[stripchat-upload] 独立 MP4 → Telegram 链路');
    await this.executeGrammyUpload(workFile, settings, trigger, append);
  }

  /**
   * TS → MP4 无损重封装：`-c copy`，只移动/生成 moov 索引，不重编码。
   * 失败即报错，不回退到重编码；保证“MP4 容器”开关不会改变画质。
   */
  private async remuxTsToMp4(
    file: RecordingFile,
    ffmpegPath: string,
    append: (s: string) => void,
  ): Promise<RecordingFile> {
    const dir = path.dirname(file.absolutePath);
    const base = path.basename(file.filename, path.extname(file.filename));
    const outName = `${base}.mp4`;
    const outPath = path.join(dir, outName);
    const rel = path
      .relative(loadSettings().recordingsDir, outPath)
      .replace(/\\/g, '/');

    fileRepo.update(file.id, {
      filename: outName,
      absolutePath: outPath,
      relativePath: rel,
      format: 'mp4',
      status: 'processing',
    });

    const rollback = () => {
      fileRepo.update(file.id, {
        filename: file.filename,
        absolutePath: file.absolutePath,
        relativePath: file.relativePath,
        size: file.size,
        format: file.format,
      });
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch { /* ignore */ }
    };

    try {
      const variants: string[][] = [
        ['-bsf:a', 'aac_adtstoasc'],
        [],
      ];
      let ok = false;
      for (const bsf of variants) {
        ok = await this.runFfmpeg(
          ffmpegPath,
          [
            '-y', '-i', file.absolutePath,
            '-c', 'copy',
            ...bsf,
            '-movflags', '+faststart',
            outPath,
          ],
          append,
        );
        if (ok && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) break;
        try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch { /* ignore */ }
        ok = false;
      }
      if (!ok) throw new Error('TS→MP4 无损重封装失败(未回退重编码)');

      if (path.resolve(file.absolutePath) !== path.resolve(outPath)) {
        try { fs.unlinkSync(file.absolutePath); } catch { /* ignore */ }
      }
      const size = fs.statSync(outPath).size;
      const updated = fileRepo.update(file.id, { size, status: 'processing' });
      append('[transcode] TS→MP4 完成(moov 已置文件头,未重编码)');
      return updated || { ...file, filename: outName, absolutePath: outPath, relativePath: rel, format: 'mp4', size };
    } catch (e) {
      rollback();
      throw e;
    }
  }

  /**
   * 弹幕烧录: 渲染同名 XML 弹幕到画面并输出 mp4(替代源文件)。
   * 与 transcodeToMp4 同套路: 先更新记录指向目标路径再处理,
   * 失败回滚记录并返回 null, 由调用方走普通转码/上传流程。
   */
  private async burnDanmakuToMp4(
    file: RecordingFile,
    xmlPath: string,
    ffmpegPath: string,
    append: (s: string) => void,
  ): Promise<RecordingFile | null> {
    const dir = path.dirname(file.absolutePath);
    const base = path.basename(file.filename, path.extname(file.filename));
    const outName = `${base}.mp4`;
    const outPath = path.join(dir, outName);
    const rel = path
      .relative(loadSettings().recordingsDir, outPath)
      .replace(/\\/g, '/');
    // 临时输出用隐藏名(磁盘同步跳过), 成功后原子替换:
    // 兼容"源文件已是 mp4"的情况, 避免 ffmpeg 输入输出同路径
    const tmpOut = path.join(dir, `.${base}.danmaku.tmp`);

    // 与 transcodeToMp4 相同:先更新文件记录指向目标路径,防止磁盘同步产生幽灵记录
    fileRepo.update(file.id, {
      filename: outName,
      absolutePath: outPath,
      relativePath: rel,
      format: 'mp4',
      status: 'processing',
    });

    const rollback = () => {
      fileRepo.update(file.id, {
        filename: file.filename,
        absolutePath: file.absolutePath,
        relativePath: file.relativePath,
        size: file.size,
        format: file.format,
      });
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch { /* ignore */ }
    };

    try {
      const platform = file.streamerId ? streamerRepo.get(file.streamerId)?.platform : undefined;
      const ok = await renderDanmakuVideo({
        videoPath: file.absolutePath,
        xmlPath,
        outPath: tmpOut,
        ffmpegPath,
        platform,
        append,
      });
      if (!ok) {
        rollback();
        return null;
      }
      fs.renameSync(tmpOut, outPath);
      if (path.resolve(file.absolutePath) !== path.resolve(outPath)) {
        try {
          fs.unlinkSync(file.absolutePath);
        } catch { /* ignore */ }
      }
      // 给 XML 打标记: 上传失败重试时跳过重复烧录(否则弹幕会重影)
      try {
        fs.appendFileSync(xmlPath, `<!-- danmaku-burned ${Date.now()} -->\n`);
      } catch { /* ignore */ }
      const size = fs.statSync(outPath).size;
      const updated = fileRepo.update(file.id, { size, status: 'processing' });
      return updated || file;
    } catch (e) {
      rollback();
      append(`[danmaku] 烧录异常,回退普通流程: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  /**
   * 判断 MP4 的 moov 是否位于 mdat 之前(置头 = 可流式播放、可 seek)。
   * 按 box 头逐个跳过(只读文件头部),读不出结果时保守地当作已置头,不做多余改动。
   */
  private hasFaststart(filePath: string): boolean {
    let fd: number | null = null;
    try {
      const size = fs.statSync(filePath).size;
      const readLen = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(readLen);
      fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buf, 0, readLen, 0);
      let pos = 0;
      while (pos + 8 <= buf.length) {
        let boxSize = buf.readUInt32BE(pos);
        const type = buf.toString('latin1', pos + 4, pos + 8);
        let headerLen = 8;
        if (boxSize === 1) {
          if (pos + 16 > buf.length) break;
          boxSize = Number(buf.readBigUInt64BE(pos + 8));
          headerLen = 16;
        } else if (boxSize === 0) {
          boxSize = buf.length - pos;
        }
        if (type === 'moov') return true;
        if (type === 'mdat') return false;
        if (boxSize < headerLen) break;
        pos += boxSize;
      }
      return true;
    } catch {
      return true;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private findTsSync(buf: Buffer): number {
    for (let s = 0; s < 188 && s + 564 < buf.length; s++) {
      if (buf[s] === 0x47 && buf[s + 188] === 0x47 && buf[s + 376] === 0x47 && buf[s + 564] === 0x47) {
        return s;
      }
    }
    return -1;
  }

  /** 扫描 TS 包内的 PCR，不修改任何字节。 */
  private scanPcrSamples(buf: Buffer, absoluteStart: number): TsPcrSample[] {
    const sync = this.findTsSync(buf);
    if (sync < 0) return [];
    const out: TsPcrSample[] = [];
    for (let off = sync; off + 188 <= buf.length; off += 188) {
      if (buf[off] !== 0x47) continue;
      const adaptation = (buf[off + 3] >> 4) & 0x3;
      if (!(adaptation & 0x2)) continue;
      const adaptationLength = buf[off + 4];
      if (adaptationLength < 7 || off + 5 + adaptationLength > buf.length) continue;
      const p = off + 5;
      if (!(buf[p] & 0x10)) continue;
      const base =
        (buf[p + 1] & 0xff) * 2 ** 25 +
        (buf[p + 2] & 0xff) * 2 ** 17 +
        (buf[p + 3] & 0xff) * 2 ** 9 +
        (buf[p + 4] & 0xff) * 2 +
        ((buf[p + 5] & 0x80) >>> 7);
      const ext = ((buf[p + 5] & 0x01) << 8) | (buf[p + 6] & 0xff);
      out.push({
        offset: absoluteStart + off,
        pid: ((buf[off + 1] & 0x1f) << 8) | buf[off + 2],
        ticks: base * 300 + ext,
      });
    }
    return out;
  }

  private bufferHasPcr(buf: Buffer): boolean {
    return this.scanPcrSamples(buf, 0).length > 0;
  }

  private readFileRange(filePath: string, start: number, length: number): Buffer {
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    return buf;
  }

  private tsWindowHasPcr(filePath: string, start: number, length: number): boolean {
    if (length <= 0) return false;
    return this.bufferHasPcr(this.readFileRange(filePath, start, length));
  }

  /** TS 文件头尾两个 ExoPlayer 时间戳窗口内是否都能找到 PCR。 */
  private tsHasSeekablePcr(filePath: string): boolean {
    const size = fs.statSync(filePath).size;
    if (size < 188 * 2) return false;
    const headLength = Math.min(size, TS_TIMESTAMP_SEARCH_BYTES);
    const tailStart = Math.max(0, size - TS_TIMESTAMP_SEARCH_BYTES);
    return (
      this.tsWindowHasPcr(filePath, 0, headLength) &&
      this.tsWindowHasPcr(filePath, tailStart, size - tailStart)
    );
  }

  /** 从文件头开始找第一个 PCR；先看 112800 字节窗口，再扩大到 8 MB。 */
  private findHeadPcrSamples(filePath: string, size: number): TsPcrSample[] {
    const window = Math.min(size, TS_TIMESTAMP_SEARCH_BYTES);
    const head = this.scanPcrSamples(this.readFileRange(filePath, 0, window), 0);
    if (head.length) return head;
    const broad = Math.min(size, TS_PCR_SCAN_BYTES);
    return this.scanPcrSamples(this.readFileRange(filePath, 0, broad), 0);
  }

  /** 从文件尾向前回扫，PCR 经常在最后 112800 字节之外。 */
  private findTailPcrSamples(filePath: string, size: number): TsPcrSample[] {
    let end = size;
    let scanned = 0;
    while (end > 0 && scanned < TS_PCR_SCAN_LIMIT) {
      const start = Math.max(0, end - TS_PCR_SCAN_BYTES);
      const samples = this.scanPcrSamples(this.readFileRange(filePath, start, end - start), start);
      if (samples.length) return samples;
      scanned += end - start;
      end = start;
    }
    return [];
  }

  /** PTS 兜底：源 TS 没有 PCR 时，用 PES 的 PTS 估算首尾时间。 */
  private scanPtsSamples(buf: Buffer, absoluteStart: number): TsPtsSample[] {
    const sync = this.findTsSync(buf);
    if (sync < 0) return [];
    const out: TsPtsSample[] = [];
    for (let off = sync; off + 188 <= buf.length; off += 188) {
      if (buf[off] !== 0x47 || !(buf[off + 1] & 0x40)) continue;
      const adaptation = (buf[off + 3] >> 4) & 0x3;
      const payload = off + 4 + (adaptation & 0x2 ? 1 + buf[off + 4] : 0);
      if (payload + 14 > buf.length) continue;
      if (buf[payload] !== 0 || buf[payload + 1] !== 0 || buf[payload + 2] !== 1) continue;
      const streamId = buf[payload + 3];
      if (streamId === 0xbc || streamId === 0xbe || streamId === 0xbf) continue;
      const flags = buf[payload + 6];
      if (!(flags & 0x80)) continue;
      const p = payload + 9;
      if (p + 5 > buf.length) continue;
      const pts =
        ((buf[p] & 0x0e) >>> 1) * 2 ** 30 +
        (buf[p + 1] & 0xff) * 2 ** 22 +
        ((buf[p + 2] & 0xfe) >>> 1) * 2 ** 15 +
        (buf[p + 3] & 0xff) * 2 ** 7 +
        ((buf[p + 4] & 0xfe) >>> 1);
      out.push({ offset: absoluteStart + off, pts });
    }
    return out;
  }

  private findPtsRange(filePath: string, size: number): { first: number; last: number } | null {
    const headLength = Math.min(size, TS_PCR_SCAN_BYTES);
    const tailStart = Math.max(0, size - TS_PCR_SCAN_BYTES);
    const head = this.scanPtsSamples(this.readFileRange(filePath, 0, headLength), 0);
    const tail = this.scanPtsSamples(
      this.readFileRange(filePath, tailStart, size - tailStart),
      tailStart,
    );
    const first = head[0] ?? tail[0];
    const last = tail[tail.length - 1] ?? head[head.length - 1];
    if (!first || !last) return null;
    // PTS 是 90 kHz；PCR 参数是 27 MHz，换算成 base*300+ext 的 tick。
    return { first: first.pts * 300, last: last.pts * 300 };
  }

  /** 生成一个只含 adaptation field + PCR 的 188 字节 TS 包。 */
  private makePcrPacket(pid: number, ticks: number): Buffer {
    const packet = Buffer.alloc(188, 0xff);
    const normalized = ((Math.round(ticks) % PCR_MODULUS) + PCR_MODULUS) % PCR_MODULUS;
    const base = Math.floor(normalized / 300) % 2 ** 33;
    const ext = normalized % 300;
    packet[0] = 0x47;
    packet[1] = (pid >>> 8) & 0x1f;
    packet[2] = pid & 0xff;
    packet[3] = 0x20; // adaptation field only，无 payload
    packet[4] = 183;
    packet[5] = 0x10; // PCR_flag
    packet[6] = Math.floor(base / 2 ** 25) & 0xff;
    packet[7] = Math.floor(base / 2 ** 17) & 0xff;
    packet[8] = Math.floor(base / 2 ** 9) & 0xff;
    packet[9] = Math.floor(base / 2) & 0xff;
    packet[10] = ((base % 2) * 0x80) | 0x7e | Math.floor(ext / 256);
    packet[11] = ext & 0xff;
    return packet;
  }

  /** 在文件头插入一个 PCR 包；只做字节复制，不重封装。 */
  private async prependPcrPacket(
    filePath: string,
    packet: Buffer,
    append: (s: string) => void,
  ): Promise<boolean> {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath, path.extname(filePath));
    const tmpPath = path.join(dir, `.${base}.pcr-head.tmp.ts`);
    try {
      const size = fs.statSync(filePath).size;
      if (getDiskFreeBytes(dir) < size + 188 * 4) {
        append(`[ts-seek] 磁盘空间不足,跳过头部 PCR 包,继续上传`);
        return false;
      }
      await new Promise<void>((resolve, reject) => {
        const rs = fs.createReadStream(filePath);
        const ws = fs.createWriteStream(tmpPath);
        let settled = false;
        const fail = (e: unknown) => {
          if (settled) return;
          settled = true;
          rs.destroy();
          ws.destroy();
          reject(e);
        };
        rs.on('error', fail);
        ws.on('error', fail);
        ws.on('finish', () => {
          if (settled) return;
          settled = true;
          resolve();
        });
        ws.write(packet, (err) => {
          if (err) fail(err);
          else rs.pipe(ws);
        });
      });
      fs.renameSync(tmpPath, filePath);
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      append(`[ts-seek] 头部 PCR 注入失败(${e instanceof Error ? e.message : String(e)}),继续上传`);
      return false;
    }
  }

  private pcrDelta(from: number, to: number): number {
    let delta = to - from;
    if (delta <= 0) delta += PCR_MODULUS;
    return delta;
  }

  /**
   * 上传前保证 TS 头尾窗口都有 PCR。缺少时直接在 TS 包层注入
   * PCR-only 包，绝不重封装，也不因时间戳问题阻断上传。
   */
  private async ensureTsSeekable(
    file: RecordingFile,
    append: (s: string) => void,
  ): Promise<RecordingFile> {
    const filePath = file.absolutePath;
    if (!fs.existsSync(filePath)) return file;
    const initialSize = fs.statSync(filePath).size;
    if (this.tsHasSeekablePcr(filePath)) {
      append(`[ts-seek] 头尾 PCR 正常,跳过`);
      return { ...file, size: initialSize };
    }

    try {
      const tailSamples = this.findTailPcrSamples(filePath, initialSize);
      const headSamples = this.findHeadPcrSamples(filePath, initialSize);
      const ptsRange = this.findPtsRange(filePath, initialSize);
      const first = headSamples[0] ?? tailSamples[0];
      const last = tailSamples[tailSamples.length - 1] ?? headSamples[headSamples.length - 1];
      const startTicks = first?.ticks ?? ptsRange?.first ?? 0;
      let endTicks = ptsRange?.last ?? last?.ticks;
      if (last && tailSamples.length > 1) {
        const prev = tailSamples[tailSamples.length - 2];
        const delta = this.pcrDelta(prev.ticks, last.ticks);
        const bytes = last.offset - prev.offset;
        if (delta > 0 && bytes > 0 && last.offset <= initialSize) {
          endTicks = last.ticks + Math.round(((initialSize - last.offset) * delta) / bytes);
        }
      }

      const headOk = this.tsWindowHasPcr(
        filePath,
        0,
        Math.min(initialSize, TS_TIMESTAMP_SEARCH_BYTES),
      );
      const tailOk = this.tsWindowHasPcr(
        filePath,
        Math.max(0, initialSize - TS_TIMESTAMP_SEARCH_BYTES),
        Math.min(initialSize, TS_TIMESTAMP_SEARCH_BYTES),
      );
      const headPid = first?.pid ?? last?.pid ?? 0x100;
      const tailPid = last?.pid ?? first?.pid ?? 0x100;

      if (!headOk) {
        append(`[ts-seek] 头部窗口缺少 PCR,注入 PCR-only 包(不重封装)...`);
        await this.prependPcrPacket(filePath, this.makePcrPacket(headPid, startTicks), append);
      }
      if (!tailOk) {
        if (endTicks === undefined) {
          append(`[ts-seek] 未找到可用 PCR/PTS,跳过尾部注入,继续上传`);
        } else {
          append(`[ts-seek] 尾部窗口缺少 PCR,注入 PCR-only 包(不重封装)...`);
          fs.appendFileSync(filePath, this.makePcrPacket(tailPid, endTicks));
        }
      }

      const produced = fs.statSync(filePath).size;
      if (produced !== file.size) fileRepo.update(file.id, { size: produced });
      if (this.tsHasSeekablePcr(filePath)) {
        append(`[ts-seek] 完成: ${(produced / 1024 / 1024).toFixed(1)} MB(已注入 PCR,未重封装)`);
      } else {
        append(`[ts-seek] 注入后仍缺少 PCR,继续上传(未重封装)`);
      }
      return { ...file, size: produced };
    } catch (e) {
      const produced = fs.existsSync(filePath) ? fs.statSync(filePath).size : file.size;
      if (produced !== file.size) fileRepo.update(file.id, { size: produced });
      append(
        `[ts-seek] PCR 注入失败(${e instanceof Error ? e.message : String(e)}),继续上传(未重封装)`,
      );
      return { ...file, size: produced };
    }
  }

  /**
   * 无损补 faststart: `-c copy -movflags +faststart` 把 moov 移到文件头。
   * 先写临时文件, 成功后再原子替换原文件; 任一步失败都保留原文件继续上传,
   * 绝不因重封装失败影响上传。磁盘不足时同样跳过。
   */
  private async ensureFaststart(
    file: RecordingFile,
    ffmpegPath: string,
    append: (s: string) => void,
  ): Promise<RecordingFile> {
    const dir = path.dirname(file.absolutePath);
    const base = path.basename(file.absolutePath, path.extname(file.absolutePath));
    const tmpPath = path.join(dir, `${base}.faststart.tmp.mp4`);

    const srcBytes =
      file.size || (fs.existsSync(file.absolutePath) ? fs.statSync(file.absolutePath).size : 0);
    const freeBytes = getDiskFreeBytes(dir);
    if (freeBytes < srcBytes * 1.1 + 256 * 1024 * 1024) {
      append(
        `[faststart] 磁盘空间不足(可用 ${Math.round(freeBytes / 1024 / 1024)} MB,` +
          `需要约 ${Math.round((srcBytes * 1.1 + 256 * 1024 * 1024) / 1024 / 1024)} MB),` +
          `跳过(文件照常上传,但播放器可能读不到时长)`,
      );
      return file;
    }

    append(`[faststart] moov 在文件尾,开始无损重封装(仅移动索引,不重编码)...`);
    const ok = await this.runFfmpeg(
      ffmpegPath,
      ['-y', '-i', file.absolutePath, '-c', 'copy', '-movflags', '+faststart', tmpPath],
      append,
    );
    const produced = fs.existsSync(tmpPath) ? fs.statSync(tmpPath).size : 0;
    if (!ok || produced <= 1024) {
      append(`[faststart] 重封装失败,保留原文件继续上传`);
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      return file;
    }
    try {
      fs.renameSync(tmpPath, file.absolutePath);
    } catch (e) {
      append(
        `[faststart] 替换原文件失败(${e instanceof Error ? e.message : String(e)}),保留原文件继续上传`,
      );
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      return file;
    }
    fileRepo.update(file.id, { size: produced });
    append(`[faststart] 完成: ${(produced / 1024 / 1024).toFixed(1)} MB(moov 已置文件头)`);
    return { ...file, size: produced };
  }

  private async runFfmpeg(
    ffmpegPath: string,
    args: string[],
    append: (s: string) => void,
  ) {
    // 强制 -nostats:ffmpeg 默认每秒向 stderr 输出进度行,
    // 长视频转码(30+ 分钟)会生成数千行日志并频繁写库(每行一次 jobRepo.update),
    // 拖慢上传流程且刷爆任务日志;错误/警告仍正常输出
    const fullArgs = ['-nostats', ...args];
    append(`[ffmpeg] ${ffmpegPath} ${fullArgs.join(' ')}`);
    const { done } = runCommand(ffmpegPath, fullArgs, {
      onStdout: (l) => append(`[ffmpeg] ${l}`),
      onStderr: (l) => append(`[ffmpeg] ${l}`),
    });
    const r = await done;
    return r.code === 0;
  }
}

export const postProcessService = new PostProcessService();
