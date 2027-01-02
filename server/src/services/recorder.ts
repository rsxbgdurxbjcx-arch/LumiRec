import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { loadSettings } from '../config.js';
import { fileRepo, streamerRepo } from '../db/index.js';
import type {
  DownloaderType,
  Platform,
  PostProcessTrigger,
  Streamer,
} from '../types.js';
import {
  ensureDir,
  fileSize,
  formatStamp,
  newId,
  nowIso,
  parseDurationToSeconds,
  parseFileSizeToBytes,
  runCommand,
  safeName,
  isInsideDir,
  sleep,
} from '../utils.js';
import { postProcessService } from './postprocess.js';
import { danmakuService } from '../danmaku/service.js';
import { buildPlatformHeaderArgs } from './platform-headers.js';
import { ffmpegHlsCompatArgs } from './ffmpeg-compat.js';
import {
  fetchPlaylist,
  downloadSegment,
  parsePlaylist,
  getUrlPrefix,
  getStream as getStripchatStream,
} from '../stripchat/index.js';
import { getMouflonKeys } from '../stripchat/mouflon.js';
import { getStream as getChaturbateStream } from '../chaturbate/index.js';
import { PandalivePlaylistRelay } from '../pandalive/relay.js';

/**
 * Telegram 单文件分片上限约 2,097,152,000 字节；录制切片再留出收尾/缓冲余量，
 * 避免 1995MiB 的 TS 因实际码率略高而超出上限。rclone 上传不受此限制。
 */
const TELEGRAM_SAFE_SEGMENT_BYTES = 1900 * 1024 * 1024;

function effectiveSegmentFileSizeBytes(settings: ReturnType<typeof loadSettings>): number {
  const configured = parseFileSizeToBytes(settings.segmentFileSize);
  if (configured > 0 && (settings.uploadTool || 'grammy') === 'grammy') {
    return Math.min(configured, TELEGRAM_SAFE_SEGMENT_BYTES);
  }
  return configured;
}

export interface ActiveRecording {
  streamerId: string;
  roomId: string;
  streamUrl: string;
  downloader: DownloaderType;
  child: ChildProcess;
  currentFileId: string;
  currentFilePath: string;
  segmentIndex: number;
  startedAt: Date;
  stopReason?: string;
  stopping: boolean;
  /** 文件大小触发切片标记 */
  sizeTriggered?: boolean;
  /** resolve 时表示录制已完全停止(状态已写库) */
  donePromise: Promise<void>;
  resolveDone: () => void;
}

/** 该平台分片录制会话 (手动下载分片 + DRM 解密 + fMP4 转 TS + ffmpeg 合并) */
interface StripchatSession {
  streamerId: string;
  streamer: Streamer;
  roomId: string;
  streamUrl: string;
  title: string;
  fileId: string;
  filePath: string;
  segmentDir: string;
  segmentIndex: number;
  startedAt: Date;
  stopping: boolean;
  stopReason?: PostProcessTrigger;
  /** 删除场景:跳过合并/校验/入队,清理残留分段 */
  discard: boolean;
  abort: AbortController;
  donePromise: Promise<void>;
  resolveDone: () => void;
  sizeBytes: number;
}

/**
 * FFmpeg 录制:直接拉 flv/hls 流写入文件,支持 -t 切片
 * Stripchat 独立分片录制:下载 fMP4 init/media → 二进制拼接 → 无损重封装为 MP4
 */
export class RecorderService {
  private active = new Map<string, ActiveRecording>();
  /** 该平台分片录制会话 */
  private stripchatSessions = new Map<string, StripchatSession>();
  /** PandaLive 播放列表代理（自动续期一次性主清单授权） */
  private pandaliveRelays = new Map<string, PandalivePlaylistRelay>();
  /** 在线但未录制的主播的流地址缓存(用于实时画面快照) */
  private onlineStreamUrls = new Map<string, string>();

  isRecording(streamerId: string) {
    return this.active.has(streamerId) || this.stripchatSessions.has(streamerId);
  }

  /**
   * 删除主播/文件时立即中断该平台,不等待合并收尾。
   * 后台会跳过 finalize 并清理当前分段,避免删除后又被写回。
   */
  abortStripchat(streamerId: string): boolean {
    const session = this.stripchatSessions.get(streamerId);
    if (!session) return false;
    session.stopping = true;
    session.stopReason = 'manual_stop';
    session.discard = true;
    session.abort.abort();
    return true;
  }

  /** 缓存在线主播的流地址(供快照端点使用) */
  setOnlineStreamUrl(streamerId: string, url: string) {
    this.onlineStreamUrls.set(streamerId, url);
  }

  /** 清除在线主播的流地址缓存 */
  clearOnlineStreamUrl(streamerId: string) {
    this.onlineStreamUrls.delete(streamerId);
  }

  /** 获取某个主播的直播流地址(录制中优先,否则取在线缓存) */
  getStreamUrl(streamerId: string): string | null {
    const rec = this.active.get(streamerId);
    if (rec) return rec.streamUrl;
    const sc = this.stripchatSessions.get(streamerId);
    if (sc) return sc.streamUrl;
    return this.onlineStreamUrls.get(streamerId) || null;
  }

  /**
   * 该平台直播画面快照输入：录制中的最后几个 fMP4 分片 + init。
   * 该平台流地址带 DRM 参数，ffmpeg 不能直接拉流抓帧；
   * 改为从已下载解密分片取帧，不消耗一次性取流 token。
   */
  getStripchatSnapshotInputs(streamerId: string): {
    initPath: string;
    segmentPaths: string[];
  } | null {
    const session = this.stripchatSessions.get(streamerId);
    if (!session?.segmentDir) return null;
    const initPath = path.join(session.segmentDir, 'init.mp4');
    try {
      if (!fs.existsSync(initPath) || fs.statSync(initPath).size === 0) return null;
      const segmentPaths = fs
        .readdirSync(session.segmentDir)
        .filter((f) => /^\d+\.m4s$/.test(f))
        .sort((a, b) => Number(a.slice(0, -4)) - Number(b.slice(0, -4)))
        .slice(-2)
        .map((f) => path.join(session.segmentDir, f))
        .filter((p) => {
          try {
            return fs.statSync(p).size > 0;
          } catch {
            return false;
          }
        });
      if (segmentPaths.length === 0) return null;
      return { initPath, segmentPaths };
    } catch {
      return null;
    }
  }

  listActive() {
    const ffmpeg = Array.from(this.active.values()).map((a) => ({
      streamerId: a.streamerId,
      roomId: a.roomId,
      downloader: a.downloader,
      filePath: a.currentFilePath,
      startedAt: a.startedAt.toISOString(),
      segmentIndex: a.segmentIndex,
    }));
    const sc = Array.from(this.stripchatSessions.values()).map((s) => ({
      streamerId: s.streamerId,
      roomId: s.roomId,
      downloader: 'ffmpeg' as DownloaderType,
      filePath: s.filePath,
      startedAt: s.startedAt.toISOString(),
      segmentIndex: s.segmentIndex,
    }));
    return [...ffmpeg, ...sc];
  }

  getActiveCount() {
    return this.active.size + this.stripchatSessions.size;
  }

  async start(opts: {
    streamer: Streamer;
    roomId: string;
    streamUrl: string;
    title?: string;
  }) {
    const { streamer, roomId, streamUrl } = opts;

    // 该平台: 走分片下载录制引擎 (DRM 解密 + fMP4 转 TS + 合并)
    if (streamer.platform === 'stripchat') {
      return this.startStripchat(opts);
    }

    if (this.active.has(streamer.id)) {
      return this.active.get(streamer.id)!;
    }

    const settings = loadSettings();
    // maxConcurrentRecordings 为 -1 时表示不限制并发录制数
    if (
      settings.maxConcurrentRecordings > 0 &&
      this.active.size >= settings.maxConcurrentRecordings
    ) {
      throw new Error(
        `已达到最大并发录制数 ${settings.maxConcurrentRecordings}`,
      );
    }

    const downloader = this.resolveDownloader(streamer);
    const owner = safeName(streamer.name || 'unknown');
    const dir = path.join(settings.recordingsDir, owner);
    // 目录必须落在录制根目录内（拦截 ".." 之类的越界名称）
    if (!isInsideDir(settings.recordingsDir, dir)) {
      throw new Error(`主播名称不合法，无法创建录制目录: ${streamer.name}`);
    }
    ensureDir(dir);

    const segmentSec = parseDurationToSeconds(settings.segmentDuration);
    const segmentFileSizeBytes = effectiveSegmentFileSizeBytes(settings);
    let effectiveStreamUrl = streamUrl;
    if (streamer.platform === 'pandalive') {
      try {
        const relay = new PandalivePlaylistRelay({
          userId: roomId,
          quality: streamer.recordQuality,
          initialUrl: streamUrl,
        });
        effectiveStreamUrl = await relay.start();
        this.pandaliveRelays.set(streamer.id, relay);
        console.log(
          `[recorder] pandalive 播放列表代理已启动 ${streamer.name}: ${effectiveStreamUrl}`,
        );
      } catch (e) {
        console.warn(
          `[recorder] pandalive 播放列表代理启动失败，回退直连 ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }
    const session = {
      streamer,
      roomId,
      streamUrl: effectiveStreamUrl,
      downloader,
      dir,
      title: opts.title || streamer.title || 'live',
      segmentSec,
      segmentFileSizeBytes,
      segmentIndex: 0,
    };

    try {
      await this.spawnSegment(session, 'stream_end');
    } catch (e) {
      this.closePandaliveRelay(streamer.id);
      throw e;
    }
    streamerRepo.update(streamer.id, {
      status: 'recording',
      lastLiveAt: nowIso(),
      lastError: null,
      roomId,
      title: opts.title || streamer.title,
    });
    // 弹幕录制: 仅虎牙/斗鱼, 且主播开启了录制弹幕开关 (XML 与视频段同名同目录)
    if (streamer.recordDanmaku) {
      const rec = this.active.get(streamer.id);
      if (rec) {
        danmakuService.startFor({
          streamerId: streamer.id,
          platform: streamer.platform,
          roomId,
          videoPath: rec.currentFilePath,
          cookie:
            streamer.platform === 'bilibili'
              ? settings.cookieBilibili || settings.cookie
              : undefined,
        });
      }
    }
    return this.active.get(streamer.id)!;
  }

  async stop(streamerId: string, reason: PostProcessTrigger = 'manual_stop') {
    const sc = this.stripchatSessions.get(streamerId);
    if (sc) return this.stopStripchat(streamerId, reason);

    const rec = this.active.get(streamerId);
    if (!rec) return false;
    rec.stopping = true;
    rec.stopReason = reason;

    // 优雅结束:只发一次 SIGINT,等 ffmpeg 自己写完文件尾退出。
    // ffmpeg 信号语义:SIGINT = 正常收尾(写 trailer/索引);收到第二个信号则
    // 立即退出("Immediate exit requested") —— 已写入的数据会缺少 moov 索引,
    // 产出无法播放的 mp4。因此收尾未完成前绝不能再补第二刀。
    try {
      // 用 exitCode 判断是否仍在运行：child.killed 只表示“已调用过 kill()”，
      // 首次 kill 后即为 true，用它判断会让 SIGTERM/SIGKILL 永远发不出去
      if (rec.child.exitCode === null && !rec.child.killed) {
        rec.child.kill('SIGINT');
      }
      // 收尾等待:正常情况瞬时完成(moov 置尾);按文件大小给足余量
      const graceMs = Math.min(
        180_000,
        Math.max(20_000, Math.round(fileSize(rec.currentFilePath) / (20 * 1024 * 1024) * 1000)),
      );
      if (!(await this.waitForExit(rec, graceMs))) {
        console.warn(
          `[recorder] ffmpeg 收尾超过 ${Math.round(graceMs / 1000)}s 未退出,发送 SIGTERM: ${rec.currentFilePath}`,
        );
        try { rec.child.kill('SIGTERM'); } catch { /* ignore */ }
        if (!(await this.waitForExit(rec, 10_000))) {
          console.warn(`[recorder] ffmpeg 仍未退出,发送 SIGKILL: ${rec.currentFilePath}`);
          try { rec.child.kill('SIGKILL'); } catch { /* ignore */ }
          await this.waitForExit(rec, 5_000);
        }
      }
    } catch {
      // ignore
    }

    // 等待 close 事件触发的 finalize(含文件完整性校验与入队)
    await Promise.race([rec.donePromise, new Promise<void>((r) => setTimeout(r, 20_000))]);

    // 极端兜底:close 事件始终未触发、但进程确已退出时手动收尾
    if (this.active.get(streamerId) === rec && rec.child.exitCode !== null) {
      const fsize = fileSize(rec.currentFilePath);
      const fExists = fs.existsSync(rec.currentFilePath) && fsize > 1024;
      if (fExists) {
        const bad = await this.validateRecordedFile(rec.currentFilePath, loadSettings().ffmpegPath);
        if (bad) {
          fileRepo.update(rec.currentFileId, {
            size: fsize,
            status: 'error',
            error: `${bad},已停止上传`,
          });
        } else {
          fileRepo.update(rec.currentFileId, { size: fsize, status: 'ready' });
          postProcessService.enqueue(rec.currentFileId, reason);
        }
      }
      this.finalize(rec, reason);
    }

    return true;
  }

  async stopAll(reason: PostProcessTrigger = 'manual_stop') {
    const ids = Array.from(this.active.keys());
    for (const id of ids) {
      await this.stop(id, reason);
    }
    const scIds = Array.from(this.stripchatSessions.keys());
    for (const id of scIds) {
      await this.stop(id, reason);
    }
  }

  private closePandaliveRelay(streamerId: string) {
    const relay = this.pandaliveRelays.get(streamerId);
    if (!relay) return;
    this.pandaliveRelays.delete(streamerId);
    void relay.close().catch(() => {
      /* ignore */
    });
  }

  /**
   * 强制停止单个主播的残留录制状态
   * 用于进程重启后内存 active 为空、但数据库中仍为 recording 的情况
   * 将文件标记为 ready 并触发后处理上传
   */
  forceStop(streamerId: string, reason: PostProcessTrigger = 'manual_stop'): boolean {
    if (!this.active.has(streamerId)) {
      this.closePandaliveRelay(streamerId);
    }
    const s = streamerRepo.get(streamerId);
    if (!s) return false;

    let cleaned = false;

    // 更新主播状态(手动停止时主播多半仍在直播,置为在线交回轮询刷新)
    if (s.status === 'recording') {
      streamerRepo.update(streamerId, { status: reason === 'manual_stop' ? 'online' : 'offline' });
      cleaned = true;
    }

    // 查找该主播所有处于 recording 状态的文件
    const files = fileRepo.list().filter(
      (f) => f.streamerId === streamerId && f.status === 'recording',
    );

    for (const f of files) {
      const size = fileSize(f.absolutePath);
      const exists = fs.existsSync(f.absolutePath) && size > 1024;
      if (exists) {
        fileRepo.update(f.id, { size, status: 'ready' });
        postProcessService.enqueue(f.id, reason);
      } else {
        // 文件已不存在:删除记录而非标记 error,
        // 避免历史残留的"error 卡片"在前端堆积(旧逻辑会永久显示无效记录)
        console.warn(`[recorder] 忽略不存在的残留记录: ${f.filename} (${f.absolutePath})`);
        fileRepo.remove(f.id);
      }
      cleaned = true;
    }

    if (cleaned) {
      console.log(`[recorder] forceStop streamer=${streamerId} reason=${reason}`);
    }
    return cleaned;
  }

  /**
   * 清理数据库中已无对应活跃录制的 recording 文件/主播状态。
   * 用于处理 ffmpeg 异常退出、进程被强杀或磁盘预警收尾遗漏后，
   * 前端仍显示「录制中」并一直累计计时的问题。
   * 新文件创建后到 active/stripchatSessions 登记之间有几秒空窗，因此只处理
   * 创建超过 30 秒的记录，避免误删正在启动的录制。
   */
  reconcileOrphanedRecordings(reason: PostProcessTrigger = 'stream_end'): number {
    const activeFiles = new Set<string>();
    for (const rec of this.active.values()) {
      activeFiles.add(`${rec.streamerId}\u0000${rec.currentFilePath}`);
    }
    for (const session of this.stripchatSessions.values()) {
      activeFiles.add(`${session.streamerId}\u0000${session.filePath}`);
    }

    const activeStreamers = new Set([
      ...this.active.keys(),
      ...this.stripchatSessions.keys(),
    ]);
    let cleaned = 0;
    const now = Date.now();

    for (const f of fileRepo.list()) {
      if (f.status !== 'recording') continue;
      if (f.streamerId && activeFiles.has(`${f.streamerId}\u0000${f.absolutePath}`)) continue;
      const createdAt = new Date(f.createdAt).getTime();
      if (Number.isFinite(createdAt) && now - createdAt < 30_000) continue;

      const size = fileSize(f.absolutePath);
      const exists = fs.existsSync(f.absolutePath) && size > 1024;
      if (exists) {
        fileRepo.update(f.id, { size, status: 'ready' });
        postProcessService.enqueue(f.id, reason);
      } else {
        console.warn(`[recorder] 清理不存在的残留录制记录: ${f.filename} (${f.absolutePath})`);
        fileRepo.remove(f.id);
      }
      cleaned++;
    }

    for (const s of streamerRepo.list()) {
      if (s.status !== 'recording' || activeStreamers.has(s.id)) continue;
      streamerRepo.update(s.id, { status: 'offline' });
    }

    if (cleaned > 0) {
      console.log(`[recorder] reconcileOrphanedRecordings: cleaned=${cleaned} reason=${reason}`);
    }
    return cleaned;
  }

  /**
   * 恢复所有残留的录制状态(用于进程重启后或在线修复)
   * 清理所有处于 recording 状态的主播和文件,触发后处理上传
   */
  recoverOrphanedRecordings(reason: PostProcessTrigger = 'manual_stop'): number {
    let cleaned = 0;

    // 清理所有处于 recording 状态的主播
    const streamers = streamerRepo.list();
    for (const s of streamers) {
      if (s.status === 'recording') {
        streamerRepo.update(s.id, { status: 'offline' });
        cleaned++;
      }
    }

    // 清理所有处于 recording 状态的文件
    const files = fileRepo.list().filter((f) => f.status === 'recording');
    for (const f of files) {
      const size = fileSize(f.absolutePath);
      const exists = fs.existsSync(f.absolutePath) && size > 1024;
      if (exists) {
        fileRepo.update(f.id, { size, status: 'ready' });
        postProcessService.enqueue(f.id, reason);
      } else {
        // 文件已不存在:删除记录而非标记 error,
        // 防止进程重启后所有中断录制的"无效记录"在前端堆积成灾
        console.warn(`[recorder] 忽略不存在的残留记录: ${f.filename} (${f.absolutePath})`);
        fileRepo.remove(f.id);
      }
      cleaned++;
    }

    if (cleaned > 0) {
      console.log(`[recorder] recoverOrphanedRecordings: cleaned=${cleaned} reason=${reason}`);
    }
    return cleaned;
  }

  /** 等待录制子进程退出(不发送任何信号);超时返回 false */
  private async waitForExit(rec: ActiveRecording, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (rec.child.exitCode === null && Date.now() < deadline) {
      await sleep(200);
    }
    return rec.child.exitCode !== null;
  }

  /**
   * 校验录制产物是否为可播放视频。返回 null 表示正常;否则返回错误原因。
   *
   * 残缺 mp4(收尾未写完 moov 索引)在文件大小上与正常文件无异,只有 ffprobe
   * 能识别;这类文件上传到 Telegram 就是"0:00 / 无封面 / 无法播放"的废视频,
   * 因此必须在入队上传前拦住。
   */
  private async validateRecordedFile(
    filePath: string,
    ffmpegPath: string,
  ): Promise<string | null> {
    if (!fs.existsSync(filePath)) return '文件不存在';
    const ffprobePath = (ffmpegPath || 'ffmpeg').replace(/ffmpeg$/i, 'ffprobe') || 'ffprobe';
    let output = '';
    let stderr = '';
    let result: { code: number | null };
    try {
      const { done } = runCommand(
        ffprobePath,
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        {
          onStdout: (line) => { output += line + '\n'; },
          onStderr: (line) => { stderr = (stderr + line).slice(-400); },
        },
      );
      result = await done;
    } catch (e) {
      return `视频校验失败(${e instanceof Error ? e.message : String(e)})`;
    }
    if (result.code !== 0) {
      const reason = stderr.trim().split('\n').pop() || 'ffprobe 无法解析该文件';
      return `录制文件损坏(${reason.slice(0, 160)})`;
    }
    try {
      const data = JSON.parse(output) as {
        streams?: Array<{ codec_type?: string }>;
        format?: { duration?: string };
      };
      const hasVideo = (data.streams ?? []).some((s) => s.codec_type === 'video');
      if (!hasVideo) return '录制文件损坏(没有视频轨)';
      const duration = parseFloat(data.format?.duration ?? '0');
      if (!(duration > 0)) return '录制文件损坏(时长无效)';
      return null;
    } catch {
      return '录制文件损坏(无法解析元数据)';
    }
  }

  private resolveDownloader(streamer: Streamer): DownloaderType {
    const settings = loadSettings();
    if (streamer.downloader && streamer.downloader !== 'global') {
      return streamer.downloader;
    }
    return settings.downloader;
  }

  /* ============================================================
     该平台分片录制引擎
     下载变体 m3u8 → parse_playlist(DRM 解密) → 下载分片
     → fMP4 转 TS → 录制结束 ffmpeg concat 合并为 mp4/ts
     ============================================================ */

  private async startStripchat(opts: {
    streamer: Streamer;
    roomId: string;
    streamUrl: string;
    title?: string;
  }): Promise<StripchatSession> {
    const { streamer, roomId, streamUrl } = opts;
    if (this.stripchatSessions.has(streamer.id)) {
      return this.stripchatSessions.get(streamer.id)!;
    }

    const settings = loadSettings();
    if (
      settings.maxConcurrentRecordings > 0 &&
      this.getActiveCount() >= settings.maxConcurrentRecordings
    ) {
      throw new Error(`已达到最大并发录制数 ${settings.maxConcurrentRecordings}`);
    }

    const abort = new AbortController();
    let resolveDone: () => void = () => {};
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const session: StripchatSession = {
      streamerId: streamer.id,
      streamer,
      roomId,
      streamUrl,
      title: opts.title || streamer.title || 'live',
      fileId: '',
      filePath: '',
      segmentDir: '',
      segmentIndex: 0,
      startedAt: new Date(),
      stopping: false,
      discard: false,
      abort,
      donePromise,
      resolveDone,
      sizeBytes: 0,
    };

    const first = this.createStripchatSegmentFile(session);
    session.fileId = first.fileId;
    session.filePath = first.filePath;
    session.segmentDir = first.segmentDir;

    this.stripchatSessions.set(streamer.id, session);

    streamerRepo.update(streamer.id, {
      status: 'recording',
      lastLiveAt: nowIso(),
      lastError: null,
      roomId,
      title: opts.title || streamer.title,
    });

    void this.runStripchatLoop(session).catch((e) => {
      console.error('[stripchat] 录制循环异常退出:', e instanceof Error ? e.message : e);
    });

    return session;
  }

  /** 创建该平台录制段 (写入 files 表 + 创建分片临时目录) */
  private createStripchatSegmentFile(session: StripchatSession): {
    fileId: string;
    filePath: string;
    segmentDir: string;
  } {
    const settings = loadSettings();
    const owner = safeName(session.streamer.name || 'unknown');
    const dir = path.join(settings.recordingsDir, owner);
    if (!isInsideDir(settings.recordingsDir, dir)) {
      throw new Error(`主播名称不合法，无法创建录制目录: ${session.streamer.name}`);
    }
    ensureDir(dir);

    const stamp = formatStamp();
    const base = `${safeName(session.streamer.name)}_${stamp}`;
    // Stripchat 独立链路：无论「MP4 容器」开关如何，最终都产出 MP4。
    const ext = 'mp4';
    let filename = `${base}.${ext}`;
    for (let n = 2; fs.existsSync(path.join(dir, filename)); n++) {
      filename = `${base}_${n}.${ext}`;
    }
    const stem = filename.replace(/\.[^.]+$/, '');
    const filePath = path.join(dir, filename);
    const fileId = newId('file');
    const rel = path
      .relative(settings.recordingsDir, filePath)
      .replace(/\\/g, '/');

    // 分片临时目录(隐藏目录, 录完删除; syncFilesFromDisk 跳过隐藏目录)
    const segmentDir = path.join(dir, `.${stem}_segments`);
    ensureDir(segmentDir);

    fileRepo.create({
      id: fileId,
      streamerId: session.streamer.id,
      streamerName: session.streamer.name,
      filename,
      relativePath: rel,
      absolutePath: filePath,
      size: 0,
      durationSec: null,
      format: ext,
      status: 'recording',
      uploadTool: null,
      uploadMode: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      uploadedAt: null,
      remotePath: null,
      error: null,
    });

    return { fileId, filePath, segmentDir };
  }

  private async stopStripchat(
    streamerId: string,
    reason: PostProcessTrigger = 'manual_stop',
  ): Promise<boolean> {
    const session = this.stripchatSessions.get(streamerId);
    if (!session) return false;
    session.stopping = true;
    session.stopReason = reason;
    session.abort.abort();
    await session.donePromise;
    return true;
  }

  /** 下载循环: 持续拉取播放列表, 下载新分片并转 TS, 支持时长/文件大小切片 */
  private async runStripchatLoop(session: StripchatSession) {
    const username = session.roomId;
    const { streamer, abort } = session;
    let currentPlaylistUrl = session.streamUrl;
    let urlPrefix = getUrlPrefix(currentPlaylistUrl);

    let downloadedSequences = new Set<number>();
    let downloadedUrls = new Set<string>();
    let mp4Header: Buffer | null = null;
    let cachedInitUrl: string | null = null;
    let segmentStartedAt = Date.now();

    let retryCount = 0;
    let playlistRefreshFailures = 0;
    let consecutiveCdnFailures = 0;
    const MAX_RETRIES = 10;
    const MAX_PLAYLIST_REFRESH_FAILURES = 5;
    const CDN_FAILURE_REFRESH_THRESHOLD = 3;

    const initSettings = loadSettings();
    console.log(
      `[stripchat] 开始录制 ${username} → ${session.segmentDir}` +
        ` (切片: 时长=${initSettings.segmentDuration || '关'} 大小=${initSettings.segmentFileSize || '关'})`,
    );

    while (!abort.signal.aborted) {
      const settings = loadSettings();
      const segmentSec = parseDurationToSeconds(settings.segmentDuration);
      const segmentFileSizeBytes = effectiveSegmentFileSizeBytes(settings);
      try {
        const playlist = await fetchPlaylist(currentPlaylistUrl);
        const { segments, initUrl } = parsePlaylist(
          playlist,
          urlPrefix,
          getMouflonKeys(),
        );

        if (initUrl && initUrl !== cachedInitUrl) {
          try {
            const newHeader = await downloadSegment(initUrl);
            const changed = !!mp4Header && !newHeader.equals(mp4Header);
            if (changed && !session.stopping) {
              if (downloadedSequences.size > 0) {
                // init 变化意味着编码/分片配置切换，不能把旧 init 与新分片拼在一起。
                // 先收尾当前文件，再在新分片目录写入新 init。
                console.log(`[stripchat] init 段变化,切分当前文件 ${username}`);
                await this.rotateStripchatSegment(session);
                if (session.discard) break;
                downloadedSequences = new Set<number>();
                downloadedUrls = new Set<string>();
                segmentStartedAt = Date.now();
                retryCount = 0;
                consecutiveCdnFailures = 0;
                mp4Header = newHeader;
                fs.writeFileSync(path.join(session.segmentDir, 'init.mp4'), newHeader);
                cachedInitUrl = initUrl;
                // 当前播放列表可能仍包含旧 init 的分片；重新拉取列表后再写入新段。
                continue;
              }
              mp4Header = newHeader;
              fs.writeFileSync(path.join(session.segmentDir, 'init.mp4'), newHeader);
            } else if (!mp4Header) {
              mp4Header = newHeader;
              fs.writeFileSync(path.join(session.segmentDir, 'init.mp4'), newHeader);
            }
            cachedInitUrl = initUrl;
          } catch (e) {
            console.warn(`[stripchat] init 段下载失败 ${username}:`, e instanceof Error ? e.message : e);
          }
        }

        let written = 0;
        let cdnFail = 0;
        for (const segUrl of segments) {
          if (abort.signal.aborted) break;
          const seq = extractSequence(segUrl);
          if (seq !== null && downloadedSequences.has(seq)) continue;
          if (downloadedUrls.has(segUrl)) continue;
          try {
            if (!mp4Header) {
              cdnFail++;
              continue;
            }
            const bytes = await downloadSegment(segUrl);
            const m4sName = `${String(seq ?? downloadedSequences.size).padStart(8, '0')}.m4s`;
            fs.writeFileSync(path.join(session.segmentDir, m4sName), bytes);
            if (seq !== null) downloadedSequences.add(seq);
            downloadedUrls.add(segUrl);
            written++;
            session.sizeBytes = dirSize(session.segmentDir);
            fileRepo.update(session.fileId, { size: session.sizeBytes });
          } catch (e) {
            cdnFail++;
            console.warn(`[stripchat] 分片下载失败 ${username}:`, e instanceof Error ? e.message : e);
          }
        }

        if (written > 0) {
          consecutiveCdnFailures = 0;
          retryCount = 0;
        } else {
          retryCount++;
        }
        if (cdnFail > 0) consecutiveCdnFailures += cdnFail;

        if (consecutiveCdnFailures >= CDN_FAILURE_REFRESH_THRESHOLD) {
          consecutiveCdnFailures = 0;
          const newUrl = await this.refreshStripchatPlaylist(streamer, username);
          if (newUrl) {
            currentPlaylistUrl = newUrl;
            urlPrefix = getUrlPrefix(newUrl);
            playlistRefreshFailures = 0;
            retryCount = 0;
          } else {
            playlistRefreshFailures++;
          }
          if (playlistRefreshFailures >= MAX_PLAYLIST_REFRESH_FAILURES) {
            console.warn(`[stripchat] 流结束 → ${username} (播放列表刷新失败 ${playlistRefreshFailures} 次)`);
            break;
          }
        }

        if (retryCount >= MAX_RETRIES) {
          console.warn(`[stripchat] 流结束 → ${username} (max retries)`);
          break;
        }

        if (!session.stopping && written > 0) {
          const elapsedSec = (Date.now() - segmentStartedAt) / 1000;
          const sizeBytes = dirSize(session.segmentDir);
          const hitDuration = segmentSec > 0 && elapsedSec >= segmentSec;
          const hitSize =
            segmentFileSizeBytes > 0 && sizeBytes >= segmentFileSizeBytes;

          if (hitDuration || hitSize) {
            console.log(
              `[stripchat] 触发切片 ${username}: ` +
                `时长=${elapsedSec.toFixed(0)}s/${segmentSec}s ` +
                `大小=${sizeBytes}/${segmentFileSizeBytes}B`,
            );
            await this.rotateStripchatSegment(session);
            downloadedSequences = new Set<number>();
            downloadedUrls = new Set<string>();
            mp4Header = null;
            cachedInitUrl = null;
            segmentStartedAt = Date.now();
            retryCount = 0;
            consecutiveCdnFailures = 0;

            const newUrl = await this.refreshStripchatPlaylist(streamer, username);
            if (newUrl) {
              currentPlaylistUrl = newUrl;
              urlPrefix = getUrlPrefix(newUrl);
              playlistRefreshFailures = 0;
            }
          }
        }

        await sleep(1500);
      } catch (e) {
        console.error(`[stripchat] 拉流失败 ${username}:`, e instanceof Error ? e.message : e);
        // 密钥缺失时重试不会改变结果，只会留下永远 0B 的“录制中”记录。
        if (e instanceof Error && e.message.includes('缺少 Mouflon 密钥')) {
          console.warn(`[stripchat] 密钥缺失，终止录制并清理空文件: ${username}`);
          break;
        }
        retryCount++;
        if (retryCount >= MAX_RETRIES) break;
        await sleep(1500);
      }
    }

    await this.finishStripchatRecording(session);
  }

  /** 重新获取变体播放列表 URL (流中断时刷新) */
  private async refreshStripchatPlaylist(
    streamer: Streamer,
    username: string,
  ): Promise<string | null> {
    try {
      const stream = await getStripchatStream({
        username,
        quality: streamer.recordQuality || 'OD',
        mouflonKeys: getMouflonKeys(),
      });
      return stream.url || null;
    } catch (e) {
      console.warn(`[stripchat] 刷新播放列表失败 ${username}:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  /**
   * Stripchat 独立链路：init + 所有媒体 fragment 二进制拼接成单个 fMP4，
   * 再由 ffmpeg 无损重封装为 MP4（moov 置文件头）。不经过 TS，不重编码。
   */
  private async mergeFmp4Segments(session: StripchatSession): Promise<boolean> {
    const settings = loadSettings();
    const initPath = path.join(session.segmentDir, 'init.mp4');
    let mediaFiles: string[] = [];
    try {
      if (!fs.existsSync(initPath) || fs.statSync(initPath).size === 0) return false;
      mediaFiles = fs
        .readdirSync(session.segmentDir)
        .filter((f) => f.endsWith('.m4s'))
        .sort()
        .map((f) => path.join(session.segmentDir, f));
    } catch {
      return false;
    }
    if (mediaFiles.length === 0) return false;

    const tmpFmp4 = path.join(session.segmentDir, 'combined.fmp4');
    try {
      // 顺序追加 init + media，避免把整个录制读进内存；这仍是原始 fMP4 数据，
      // 只是把 HLS 的 init/media 片段合成一个完整 fMP4。
      const out = fs.openSync(tmpFmp4, 'w');
      try {
        const appendFile = (file: string) => {
          const fd = fs.openSync(file, 'r');
          const buf = Buffer.allocUnsafe(1024 * 1024);
          try {
            let pos = 0;
            for (;;) {
              const n = fs.readSync(fd, buf, 0, buf.length, pos);
              if (n <= 0) break;
              fs.writeSync(out, buf, 0, n);
              pos += n;
            }
          } finally {
            fs.closeSync(fd);
          }
        };
        appendFile(initPath);
        for (const file of mediaFiles) appendFile(file);
      } finally {
        fs.closeSync(out);
      }

      const args = [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', tmpFmp4,
        '-c', 'copy',
        '-movflags', '+faststart',
        session.filePath,
      ];
      try {
        const { done } = runCommand(settings.ffmpegPath, args, {});
        const r = await done;
        if (
          r.code === 0 &&
          fs.existsSync(session.filePath) &&
          fs.statSync(session.filePath).size > 1024
        ) {
          return true;
        }
      } catch (e) {
        console.warn(`[stripchat] fMP4→MP4 重封装失败 ${session.streamerId}:`, e instanceof Error ? e.message : e);
      }
      try { fs.unlinkSync(session.filePath); } catch { /* ignore */ }
      return false;
    } finally {
      try { fs.unlinkSync(tmpFmp4); } catch { /* ignore */ }
    }
  }

  /** 录制结束: 合并最后一段, 更新文件状态, 触发后处理, 清理, 关闭会话 */
  private async finishStripchatRecording(session: StripchatSession) {
    if (!this.stripchatSessions.has(session.streamerId)) return;

    const reason: PostProcessTrigger = session.stopReason || 'stream_end';
    if (session.discard) {
      this.closeDiscardedStripchat(session, reason);
      return;
    }

    await this.finalizeStripchatSegment(session, reason);
    if (session.discard) {
      this.closeDiscardedStripchat(session, reason);
      return;
    }

    this.stripchatSessions.delete(session.streamerId);
    const s = streamerRepo.get(session.streamerId);
    if (s && s.status === 'recording') {
      streamerRepo.update(session.streamerId, {
        status: reason === 'manual_stop' ? 'online' : 'offline',
      });
    }
    session.resolveDone();
    console.log(`[stripchat] finalize ${session.streamerId} reason=${reason}`);
  }

  /** 删除场景:跳过 finalize,清理当前分段并关闭会话 */
  private closeDiscardedStripchat(session: StripchatSession, reason: PostProcessTrigger) {
    this.stripchatSessions.delete(session.streamerId);
    this.discardStripchatSession(session);
    const s = streamerRepo.get(session.streamerId);
    if (s && s.status === 'recording') {
      streamerRepo.update(session.streamerId, {
        status: reason === 'manual_stop' ? 'online' : 'offline',
      });
    }
    session.resolveDone();
    console.log(`[stripchat] discard ${session.streamerId} reason=${reason}`);
  }

  /** 删除当前分段目录/最终文件与文件记录,不触发后处理 */
  private discardStripchatSession(session: StripchatSession) {
    try {
      fs.rmSync(session.segmentDir, { recursive: true, force: true });
    } catch { /* ignore */ }
    try {
      if (session.filePath) fs.rmSync(session.filePath, { force: true });
    } catch { /* ignore */ }
    fileRepo.remove(session.fileId);
  }

  /** 合并当前段的 TS 分片为最终视频, 更新文件状态并触发后处理 */
  private async finalizeStripchatSegment(
    session: StripchatSession,
    trigger: PostProcessTrigger,
  ): Promise<boolean> {
    if (session.discard) {
      this.discardStripchatSession(session);
      return false;
    }

    const merged = await this.mergeFmp4Segments(session);
    if (session.discard) {
      this.discardStripchatSession(session);
      return false;
    }

    const size = fileSize(session.filePath);
    const existed = merged && size > 1024;

    if (existed) {
      const bad = await this.validateRecordedFile(session.filePath, loadSettings().ffmpegPath);
      if (session.discard) {
        this.discardStripchatSession(session);
        return false;
      }
      if (bad) {
        fileRepo.update(session.fileId, {
          size,
          status: 'error',
          error: `${bad},已停止上传`,
        });
        console.warn(`[stripchat] 录制文件校验失败,不上传: ${session.filePath} — ${bad}`);
      } else {
        fileRepo.update(session.fileId, { size, status: 'ready' });
        postProcessService.enqueue(session.fileId, trigger);
      }
    } else {
      const hasFile = fs.existsSync(session.filePath) && size > 0;
      if (hasFile) {
        fileRepo.update(session.fileId, {
          status: 'error',
          error: '录制结束但无有效分片',
          size,
        });
      } else {
        console.warn(`[stripchat] 片段未产生文件,已删除记录: ${session.filePath}`);
        fileRepo.remove(session.fileId);
      }
    }

    try {
      fs.rmSync(session.segmentDir, { recursive: true, force: true });
    } catch (e) {
      console.warn(
        `[stripchat] 清理分片目录失败 ${session.segmentDir}:`,
        e instanceof Error ? e.message : e,
      );
    }

    return existed;
  }

  /** 切片: 结束当前段并创建新段 */
  private async rotateStripchatSegment(session: StripchatSession): Promise<void> {
    await this.finalizeStripchatSegment(session, 'segment');
    if (session.discard) return;
    session.segmentIndex += 1;
    const next = this.createStripchatSegmentFile(session);
    session.fileId = next.fileId;
    session.filePath = next.filePath;
    session.segmentDir = next.segmentDir;
    session.sizeBytes = 0;
    console.log(`[stripchat] 已切片 → ${session.streamerId} 段 ${session.segmentIndex}`);
  }

  /** 清理进程崩溃/强杀后残留的该平台分片临时目录 */
  cleanupOrphanedSegmentDirs(): number {
    const settings = loadSettings();
    const activeDirs = new Set<string>();
    for (const s of this.stripchatSessions.values()) {
      activeDirs.add(path.resolve(s.segmentDir));
    }

    let cleaned = 0;
    const walk = (dir: string) => {
      let entries: string[];
      try {
        entries = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const abs = path.join(dir, name);
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;
        if (name.startsWith('.') && name.endsWith('_segments')) {
          if (activeDirs.has(path.resolve(abs))) continue;
          try {
            fs.rmSync(abs, { recursive: true, force: true });
            cleaned++;
          } catch (e) {
            console.warn(
              `[recorder] 清理残留分片目录失败: ${abs}`,
              e instanceof Error ? e.message : e,
            );
          }
        } else if (!name.startsWith('.')) {
          walk(abs);
        }
      }
    };
    walk(settings.recordingsDir);
    return cleaned;
  }

  private async spawnSegment(
    session: {
      streamer: Streamer;
      roomId: string;
      streamUrl: string;
      downloader: DownloaderType;
      dir: string;
      title: string;
      segmentSec: number;
      segmentFileSizeBytes: number;
      segmentIndex: number;
    },
    endTrigger: PostProcessTrigger,
  ) {
    // 该平台: get_edge_hls_url_ajax 返回的 master 地址内 token 为一次性,
    // 切片后必须重新解析新地址(否则新的 ffmpeg 进程会 403)
    if (session.streamer.platform === 'chaturbate' && session.segmentIndex > 0) {
      try {
        const fresh = await getChaturbateStream({
          username: session.roomId,
          quality: session.streamer.recordQuality,
        });
        if (fresh.url) session.streamUrl = fresh.url;
      } catch (e) {
        console.warn(
          `[recorder] chaturbate 刷新流地址失败 ${session.streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    const settings = loadSettings();
    const stamp = formatStamp();
    const base = `${safeName(session.streamer.name)}_${stamp}`;

    // 统一先落到中间格式,后处理按「MP4 容器」开关决定是否无损重封装。
    // ffmpeg 一律录 TS：边录边写密 PCR，避免 MP4 收尾丢 moov；
    // 开关开启时由 postprocess 用 -c copy -movflags +faststart 转 MP4。
    let ext = 'flv';
    if (session.downloader === 'ffmpeg') {
      ext = 'ts';
    }
    // 同名主播共用同一目录、或同一秒内重启时,避免 ffmpeg 的 -y 覆盖已有录制
    let filename = `${base}.${ext}`;
    for (let n = 2; fs.existsSync(path.join(session.dir, filename)); n++) {
      filename = `${base}_${n}.${ext}`;
    }
    const filePath = path.join(session.dir, filename);
    const fileId = newId('file');
    const rel = path
      .relative(settings.recordingsDir, filePath)
      .replace(/\\/g, '/');

    fileRepo.create({
      id: fileId,
      streamerId: session.streamer.id,
      streamerName: session.streamer.name,
      filename,
      relativePath: rel,
      absolutePath: filePath,
      size: 0,
      durationSec: null,
      format: ext,
      status: 'recording',
      uploadTool: null,
      uploadMode: null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      uploadedAt: null,
      remotePath: null,
      error: null,
    });

    let child: ChildProcess;
    let engine: DownloaderType;
    try {
      ({ child, engine } = await this.spawnEngine({
        downloader: session.downloader,
        streamUrl: session.streamUrl,
        filePath,
        segmentSec: session.segmentSec,
        roomId: session.roomId,
        platform: session.streamer.platform,
        settings,
      }));
    } catch (e) {
      // FFmpeg 启动失败:回滚刚创建的 recording 文件记录,避免残留孤儿状态
      try {
        fileRepo.remove(fileId);
      } catch { /* ignore */ }
      throw e;
    }

    let resolveDone: () => void = () => {};
    const donePromise = new Promise<void>((r) => { resolveDone = r; });

    const rec: ActiveRecording = {
      streamerId: session.streamer.id,
      roomId: session.roomId,
      streamUrl: session.streamUrl,
      downloader: engine,
      child,
      currentFileId: fileId,
      currentFilePath: filePath,
      segmentIndex: session.segmentIndex,
      startedAt: new Date(),
      stopping: false,
      donePromise,
      resolveDone,
    };
    this.active.set(session.streamer.id, rec);

    // 录制中定时更新文件大小到数据库并检查大小切片(每 1 秒)
    const sizeUpdateTimer = setInterval(() => {
      try {
        if (fs.existsSync(filePath)) {
          const size = fs.statSync(filePath).size;
          fileRepo.update(fileId, { size });

          // 切片文件大小检查:当设置了切片文件大小时,无论是否设置了切片时长都生效
          // 切片时长与切片文件大小可以同时设置,先达到阈值的先触发切片
          if (
            session.segmentFileSizeBytes > 0 &&
            size >= session.segmentFileSizeBytes &&
            !rec.stopping &&
            !rec.sizeTriggered
          ) {
            console.log(
              `[recorder] 文件大小 ${size} 达到切片阈值 ${session.segmentFileSizeBytes},触发切片`,
            );
            rec.sizeTriggered = true;
            // 发送 SIGINT 让 ffmpeg 正常结束,触发 close 事件
            try { rec.child.kill('SIGINT'); } catch { /* ignore */ }
          }
        }
      } catch {
        // ignore
      }
    }, 1000);

    child.on('close', async (code) => {
      try {
      clearInterval(sizeUpdateTimer);
      const current = this.active.get(session.streamer.id);
      if (!current || current.currentFileId !== fileId) return;

      const size = fileSize(filePath);
      const existed = fs.existsSync(filePath) && size > 1024;

      // 检查实际录制时长,防止流中断导致提前切片
      const elapsedSec = (Date.now() - current.startedAt.getTime()) / 1000;
      const isRealSegment =
        (session.segmentSec > 0 &&
          code === 0 &&
          elapsedSec >= session.segmentSec * 0.8) ||
        (current.sizeTriggered && existed);

      if (existed) {
        // 完整性校验:残缺 mp4(moov 缺失)文件大小完全正常,只有 ffprobe 能识别;
        // 必须在入队上传前拦下 —— 否则 Telegram 上会出现 0:00 / 无封面 /
        // 无法播放的废视频,且全程没有任何报错
        const bad = await this.validateRecordedFile(filePath, settings.ffmpegPath);
        if (bad) {
          fileRepo.update(fileId, {
            size,
            status: 'error',
            error: `${bad},已停止上传`,
          });
          console.warn(`[recorder] 录制文件校验失败,不上传: ${filePath} — ${bad}`);
          danmakuService.stop(session.streamer.id);
          // 切片场景:本段作废,但直播仍在继续 → 照常开启下一段
          if (!current.stopping && isRealSegment) {
            session.segmentIndex += 1;
            try {
              await this.spawnSegment(session, 'stream_end');
              const next = this.active.get(session.streamer.id);
              if (next) danmakuService.rollTo(session.streamer.id, next.currentFilePath);
              return;
            } catch (e) {
              console.error('[recorder] next segment failed', e);
            }
          }
          this.finalize(current, current.stopReason as PostProcessTrigger || 'stream_end');
          return;
        }

        fileRepo.update(fileId, {
          size,
          status: 'ready',
        });
        // 切片完成触发后处理
        const trigger: PostProcessTrigger = current.stopping
          ? (current.stopReason as PostProcessTrigger) || 'manual_stop'
          : isRealSegment
            ? 'segment'
            : endTrigger;

        // 切片: 先开新段并滚动弹幕(收尾本段 XML), 再触发本段后处理
        if (!current.stopping && isRealSegment) {
          session.segmentIndex += 1;
          try {
            await this.spawnSegment(session, 'stream_end');
            const next = this.active.get(session.streamer.id);
            if (next) danmakuService.rollTo(session.streamer.id, next.currentFilePath);
            postProcessService.enqueue(fileId, trigger);
            return;
          } catch (e) {
            console.error('[recorder] next segment failed', e);
          }
        }

        // 非切片(停止/流结束)或切片失败: 先收尾弹幕(flush 缓冲、补 </i>),
        // 再触发后处理: 后处理会读取同名 XML 烧录/上传, 必须读到完整文件
        danmakuService.stop(session.streamer.id);
        postProcessService.enqueue(fileId, trigger);
      } else {
        const stillExists = fs.existsSync(filePath);
        if (stillExists) {
          fileRepo.update(fileId, {
            status: 'error',
            error: `录制结束但文件无效 code=${code}`,
            size,
          });
        } else {
          // 未产生任何文件(典型:切片后流地址已过期,下一段 ffmpeg 启动即被 403 拒绝;
          // 或文件被外部删除):没有可播放/上传的内容,直接删除记录,
          // 避免残留 0 字节、无法自动清理的“已上传”幽灵卡片
          console.warn(
            `[recorder] 片段未产生文件(ffmpeg code=${code}),已删除记录: ${filePath}`,
          );
          fileRepo.remove(fileId);
        }
      }

      this.finalize(current, current.stopReason as PostProcessTrigger || 'stream_end');
      } catch (e) {
        console.error('[recorder] close 事件处理异常:', e instanceof Error ? e.message : e);
      }
    });
  }

  private finalize(rec: ActiveRecording, reason: PostProcessTrigger) {
    this.active.delete(rec.streamerId);
    this.closePandaliveRelay(rec.streamerId);
    // 停止该主播的弹幕录制并收尾 XML (无会话时为 no-op)
    danmakuService.stop(rec.streamerId);
    const s = streamerRepo.get(rec.streamerId);
    if (s && s.status === 'recording') {
      // 手动停止时主播多半仍在直播:置为在线,交回轮询刷新真实状态;
      // 下播等原因结束时直接置离线
      streamerRepo.update(rec.streamerId, {
        status: reason === 'manual_stop' ? 'online' : 'offline',
      });
    }
    rec.resolveDone();
    console.log(
      `[recorder] finalize streamer=${rec.streamerId} reason=${reason}`,
    );
  }

  private async spawnEngine(opts: {
    downloader: DownloaderType;
    streamUrl: string;
    filePath: string;
    segmentSec: number;
    roomId: string;
    platform: Platform;
    settings: ReturnType<typeof loadSettings>;
  }): Promise<{ child: ChildProcess; engine: DownloaderType }> {
    const { streamUrl, filePath, segmentSec, platform, settings } = opts;

    const trySpawn = async (type: DownloaderType): Promise<ChildProcess | null> => {
      try {
        if (type === 'ffmpeg') {
          const args = [
            '-y',
            '-hide_banner',
            '-loglevel',
            'warning',
            '-rw_timeout',
            '10000000',
            '-timeout',
            '10000000',
          ];

          // 各平台 CDN 特征头(Referer/Origin/UA 等), 与快照抓帧共用同一构造逻辑
          args.push(
            ...buildPlatformHeaderArgs(
              platform,
              platform === 'bilibili'
                ? settings.cookieBilibili || settings.cookie
                : platform === 'pandalive'
                  ? settings.cookiePandalive || settings.cookie
                  : undefined,
            ),
          );

          // 该平台的 HLS 分片为 .m4v, 需关闭 ffmpeg 7.1+ 的扩展名严格校验(详见 ffmpeg-compat)
          if (platform === 'chzzk') {
            args.push(...(await ffmpegHlsCompatArgs(settings.ffmpegPath)));
          }

          args.push('-i', streamUrl, '-c', 'copy');
          if (segmentSec > 0) {
            args.push('-t', String(segmentSec));
          }
          // TS 直传路径:把 PCR 写密。
          // TS 容器不记录总时长,播放器(ExoPlayer)只能在文件头/尾各 112800 字节的
          // 窗口内各找一个 PCR 相减来推算时长;ffmpeg 默认 PCR 约每 100ms 一个,
          // 在 8Mbps 下 ≈100KB,与窗口几乎等长 → 文件尾那个窗口常常找不到 PCR,
          // 于是时长未知、进度条不可拖动(表现为 0:00)。改为 20ms 一个后,尾部
          // 窗口内必有多个 PCR,时长稳定可算;仍为原始 TS,不转封装。
          if (path.extname(filePath).toLowerCase() === '.ts') {
            args.push('-pcr_period', '20');
          }
          // 录制产物必须为 moov 置尾(不加 +faststart):
          // faststart 要求 ffmpeg 停止时重写整个文件把 moov 搬到文件头,数 GB
          // 文件需数十秒;这期间一旦收到第二个信号(见 stop()) ffmpeg 会
          // "Immediate exit requested" 立即退出,moov 永远写不进去,产出
          // 无索引的 mp4 —— Telegram 上表现为 0:00、无封面、无法播放。
          // moov 置尾只需在收尾瞬间写几百 KB,抗中断;
          // MP4 容器产物需要的 faststart 由后处理对已关闭的完整文件补做
          // (见 postprocess.ts 的 ensureFaststart)。
          args.push(filePath);
          const { child } = runCommand(settings.ffmpegPath, args, {
            onStderr: (l) => console.log(`[ffmpeg:${opts.roomId}] ${l}`),
          });
          return child;
        }
      } catch (e) {
        console.error(`[recorder] spawn ${type} failed`, e);
      }
      return null;
    };

    const child = await trySpawn('ffmpeg');
    if (!child) {
      throw new Error('无法启动任何录制引擎');
    }
    return { child, engine: 'ffmpeg' };
  }
}

/** 递归计算目录大小 (字节) */
function dirSize(dir: string): number {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.statSync(abs);
      if (st.isDirectory()) total += dirSize(abs);
      else total += st.size;
    }
  } catch {
    // ignore
  }
  return total;
}

/**
 * 从分片 URL 文件名提取序号 (最后一个 _ 后、. 前的数字)。
 * 与 参考实现 hls.rs 的 extract_sequence 一致。
 */
function extractSequence(url: string): number | null {
  const pathPart = url.split('?')[0];
  const filename = pathPart.split('/').pop() ?? '';
  const parts = filename.split('_');
  const last = parts[parts.length - 1] ?? '';
  const numStr = last.split('.')[0] ?? '';
  if (!/^\d+$/.test(numStr)) return null;
  const n = parseInt(numStr, 10);
  return Number.isFinite(n) ? n : null;
}

export const recorderService = new RecorderService();
