/**
 * grammY 上传服务:通过内置 Local Bot API Server 上传视频到 Telegram 群组
 *
 * 核心能力:
 * 1. 连接 LumiRec 内置拉起的 Local Bot API Server(不走外部网络)
 * 2. 通过 file:// 本地路径交由 Local Bot API Server 直接读盘上传,不产生中转副本
 * 3. ffmpeg/ffprobe 提取 duration/width/height + 首帧封面 → 原生视频气泡
 * 4. 自动生成 Hashtag 标签作为 caption
 * 5. Chat ID 兼容用户ID与超级群组ID(-100 前缀长数字),全程 String 处理
 * 6. 队列限流 + 429 FloodWait 自动重试,防封号
 */
import { Bot, GrammyError, HttpError, InputFile } from 'grammy';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Platform, Settings } from '../types.js';
import { loadSettings } from '../config.js';
import { runCommand, sleep } from '../utils.js';
import { botServerManager } from './bot-server-manager.js';

/** Telegram Bot API 文件分片上限(4000 × 512KiB)的留有余量值 */
const TELEGRAM_SAFE_UPLOAD_BYTES = 2_050_000_000;

/** 预览图(contact sheet)时间戳水印所需字体。
 * 按部署环境常见路径探测,均不存在时仍生成预览图,仅不带时间戳。
 */
const SHEET_FONT_CANDIDATES = [
  '/usr/share/fonts/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/TTF/DejaVuSans.ttf',
];

/**
 * 预览图生成串行锁:多个上传任务并发时,同时解码大文件会把 CPU 吃满,
 * 因此同一时间只允许一个预览图生成任务在跑。
 */
let sheetLock: Promise<void> = Promise.resolve();

/** Telegram 图片限制:宽+高 ≤ 10000;统一按 9990 精确缩放 */
const TELEGRAM_PHOTO_MAX_SIDE_SUM = 9990;

/** 按「宽+高 = 9990」等比缩放(宽高取偶数,避免编码器尺寸告警) */
function fitTelegramPhotoSize(width: number, height: number): { width: number; height: number } {
  const k = TELEGRAM_PHOTO_MAX_SIDE_SUM / (width + height);
  const w = Math.max(2, Math.min(TELEGRAM_PHOTO_MAX_SIDE_SUM - 2, Math.floor((width * k) / 2) * 2));
  return { width: w, height: TELEGRAM_PHOTO_MAX_SIDE_SUM - w };
}

/** 视频元数据 */
interface VideoMeta {
  duration: number;
  width: number;
  height: number;
}

/** 媒体探测结果(用于 Telegram 兼容性判断) */
interface MediaProbe {
  hasVideo: boolean;
  hasAudio: boolean;
  vCodec: string;
  aCodec: string;
  width: number;
  height: number;
  pixFmt: string;
}

/** 上传入参 */
export interface GrammyUploadOptions {
  settings: Settings;
  filePath: string;
  caption: string;
  onLog?: (line: string) => void;
}

/** 上传结果 */
interface UploadResult {
  ok: boolean;
  remotePath: string;
}

/** 队列任务 */
interface QueueTask {
  opts: GrammyUploadOptions;
  resolve: (result: UploadResult) => void;
  reject: (error: Error) => void;
}

/**
 * 根据文件大小动态计算单次上传的超时上限(秒)
 *
 * 超时必须覆盖完整链路:grammY →(127.0.0.1 回环)→ Local Bot API Server 接收文件
 * + Local Bot API Server →(外网)→ Telegram DC 上传完成并返回 message_id。
 * 外网上传速度取决于 VPS 带宽,无法提前预知,因此:
 * - 按最低 0.05 MB/s(约 0.4 Mbps)的保守带宽估算耗时。
 *   1.9GB 慢速 VPS 实测约 3 小时才传完,旧的 0.2 MB/s 估算会在
 *   2.9 小时左右中止请求,表现为 socket hang up,文件停在“错误”状态
 *   无法自动删除,最终把磁盘堆满。宁可等久一点,也不要中途放弃。
 * - 额外加 1 小时缓冲,避免慢速窗口期误杀
 * - 下限 1 小时(小文件也保留足够余量),上限 24 小时
 */
function calcTimeoutSeconds(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 3600;
  const MIN_BANDWIDTH = 0.05 * 1024 * 1024; // 0.05 MB/s 保守下限
  const estimatedSec = totalBytes / MIN_BANDWIDTH;
  const withBuffer = estimatedSec + 3600; // +1 小时缓冲
  const clamped = Math.min(24 * 3600, Math.max(3600, withBuffer));
  return Math.ceil(clamped);
}

class GrammyService {
  /** 等待上传的任务(按提交顺序) */
  private queue: QueueTask[] = [];
  /** 已启动的任务(含被挂起的),按启动顺序排列 */
  private running: QueueTask[] = [];
  /** 缓存的 Bot 实例(避免重复创建) */
  private cachedBot: {
    token: string;
    apiRoot: string;
    timeoutSeconds: number;
    bot: Bot;
  } | null = null;
  /**
   * 主入口:上传视频到 Telegram
   * 内部按当前「最大并发上传」排队并发执行,自动处理 FloodWait 重试。
   */
  upload(opts: GrammyUploadOptions): Promise<UploadResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ opts, resolve, reject });
      void this.pump();
    });
  }

  /**
   * 配置变更后立即按新的并发上限调度:保存设置、空间预警把并发压到 1 时调用。
   */
  reschedule() {
    void this.pump();
  }

  /** 并发上限:每次都读当前配置(与 rclone 侧独立) */
  private getMaxConcurrent(): number {
    return Math.max(1, loadSettings().grammyMaxConcurrentUploads || 1);
  }

  /**
   * 调度:按当前并发上限从等待队列取任务启动。
   * 本地路径直读上传期间无法挂起,并发下调只会影响是否启动新任务。
   */
  private pump() {
    const max = this.getMaxConcurrent();
    while (this.running.length < max && this.queue.length > 0) {
      this.startTask(this.queue.shift()!);
    }
  }

  private startTask(task: QueueTask) {
    this.running.push(task);
    void this.executeUpload(task.opts)
      .then((result) => task.resolve(result))
      .catch((e) => task.reject(e instanceof Error ? e : new Error(String(e))))
      .finally(() => {
        const i = this.running.indexOf(task);
        if (i >= 0) this.running.splice(i, 1);
        void this.pump();
      });
  }

  /** 执行单次上传(含重试) */
  private async executeUpload(opts: GrammyUploadOptions): Promise<UploadResult> {
    const { settings, filePath, caption, onLog } = opts;
    const log = (s: string) => onLog?.(s);

    const botToken = settings.grammyBotToken?.trim();
    const chatId = settings.grammyChatId?.trim();
    const apiId = settings.grammyApiId?.trim();
    const apiHash = settings.grammyApiHash?.trim();
    const localPort = settings.grammyLocalPort || 13462;
    const ffmpegPath = settings.ffmpegPath || 'ffmpeg';

    if (!botToken) throw new Error('请填写 grammY Bot Token');
    if (!chatId) throw new Error('请填写 Chat ID');
    if (!apiId || !apiHash) throw new Error('请填写 API ID 和 API HASH(用于启动 Local Server)');

    // 1. 确保 Local Bot API Server 已启动
    log(`[grammy] 检查 Local Bot API Server (端口 ${localPort})...`);
    const serverStatus = botServerManager.getStatus();
    if (serverStatus.status !== 'running') {
      log(`[grammy] Local Server 状态: ${serverStatus.status},正在启动...`);
      await botServerManager.start({
        apiId,
        apiHash,
        port: localPort,
        binaryPath: settings.telegramBotApiPath || 'telegram-bot-api',
        botToken,
      });
    } else {
      // 已运行但配置可能不同,重新确保配置一致
      await botServerManager.start({
        apiId,
        apiHash,
        port: localPort,
        binaryPath: settings.telegramBotApiPath || 'telegram-bot-api',
        botToken,
      });
    }

    const apiRoot = botServerManager.getApiRoot();
    log(`[grammy] Local Server 就绪: ${apiRoot}`);

    // 2. 完整性守卫:不做任何转封装/转码,文件原样上传;仅拒绝 ffprobe 读不出
    //    视频轨的残缺文件(这类文件在 Telegram 里表现为 0:00、无封面、无法播放)
    await this.assertVideoReadable(filePath, ffmpegPath);
    const uploadPath = filePath;

    // 3. 计算上传超时上限并获取 Bot 实例
    const totalBytes = fs.existsSync(uploadPath) ? fs.statSync(uploadPath).size : 0;
    if (totalBytes > TELEGRAM_SAFE_UPLOAD_BYTES) {
      throw new Error(
        `文件大小 ${(totalBytes / 1024 / 1024).toFixed(1)} MB 超出 Telegram 上传上限`,
      );
    }
    const timeoutSeconds = calcTimeoutSeconds(totalBytes);
    log(
      `[grammy] 文件大小: ${(totalBytes / 1024 / 1024).toFixed(1)} MB, ` +
      `上传超时上限: ${timeoutSeconds}s (动态计算, 覆盖本地接收 + Telegram 外网上传)`,
    );
    const bot = await this.getBot(botToken, apiRoot, timeoutSeconds, log);

    // 4. 标准化 Chat ID(全程 String,防止 -100 长数字精度丢失)
    const normalizedChatId = this.normalizeChatId(chatId);
    log(`[grammy] 原始 Chat ID: ${chatId}`);
    log(`[grammy] 标准化 Chat ID: ${normalizedChatId}`);

    // 5. 视频元数据仅用于生成原生视频气泡；读不出时降级为文件上传，
    //    绝不拒绝上传——拒绝会让文件永远留在磁盘上，最终堆满硬盘。
    const isVideoFile = /\.(mp4|mkv|ts|webm|avi|mov|flv|m4v)$/i.test(uploadPath);
    log(`[grammy] 提取视频元数据...`);
    const meta = await this.getVideoMeta(uploadPath, ffmpegPath);
    const sendAsVideo = isVideoFile && !!meta;
    if (meta) {
      log(`[grammy] 时长=${meta.duration}s 分辨率=${meta.width}x${meta.height} supports_streaming=true`);
    } else if (isVideoFile) {
      log('[grammy] 无法提取视频元数据，改为按文件上传（不拒绝，避免文件堆积占满磁盘）');
    }

    // 6. 生成视频封面缩略图(首帧)；生成失败时继续上传，不拒绝。
    log(`[grammy] 生成视频封面...`);
    const thumbnailPath = sendAsVideo
      ? await this.generateThumbnail(uploadPath, ffmpegPath, log)
      : null;
    if (thumbnailPath) {
      log(`[grammy] 封面已生成: ${thumbnailPath}`);
    } else if (sendAsVideo) {
      log('[grammy] 未能生成视频封面，继续上传（不拒绝）');
    }

    // 6.1 预览图(可选):带时间戳的多帧网格图,上传完视频后作为独立图片消息一起发出
    let sheetPath: string | null = null;
    if (settings.grammyPreviewSheet) {
      try {
        log(`[grammy] 生成预览图(contact sheet)...`);
        sheetPath = await this.generateContactSheet(
          uploadPath,
          meta?.duration ?? 0,
          ffmpegPath,
          settings,
          log,
        );
      } catch (e) {
        log(`[grammy] 预览图生成失败，继续上传（不拒绝）: ${e instanceof Error ? e.message : String(e)}`);
        sheetPath = null;
      }
    }

    // 7. 文件类型日志
    log(`[grammy] 文件: ${uploadPath}`);
    log(`[grammy] 上传类型: ${sendAsVideo ? '视频' : '文件'}`);
    log(`[grammy] Caption: ${caption}`);

    try {
      // 9. 构建上传参数
      const sendParams: Record<string, unknown> = {
        caption,
        parse_mode: 'HTML',
        supports_streaming: true,
      };

      // 视频元数据
      if (meta) {
        sendParams.duration = meta.duration;
        sendParams.width = meta.width;
        sendParams.height = meta.height;
      }

      // 10. 发送视频与预览图(同一媒体组;file:// 本地路径直读,带 FloodWait 重试)
      log(`[grammy] 开始上传 (file:// 本地路径直读 Local Bot API Server)...`);
      let result: unknown;
      let sheetSent = !!sheetPath;
      const logCursor = botServerManager.getLogCursor();
      try {
        result = await this.send(
          bot,
          normalizedChatId,
          uploadPath,
          thumbnailPath,
          sheetPath,
          sendParams,
          sendAsVideo,
          log,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 只有 Telegram 明确拒绝（参数/权限/限流等）才回退为仅上传视频；
        // 网络错误/超时的结果是不确定的：Local Bot API Server 可能已在后台完成相册投递，
        // 此时立即回退会重复发送。等待服务端延迟回执确认，确认失败也绝不自动回退。
        const deterministic = /请求参数错误|Bot Token 无效|权限不足|Telegram API 错误|Chat ID 无效|预览图尺寸|封面缩略图|Caption 标签过长|Telegram 限流/i.test(msg);
        if (sheetPath && !deterministic) {
          log(`[grammy] 含预览图上传出现网络/超时错误(${msg})，等待 Local Server 延迟回执确认...`);
          const late = await botServerManager.waitForQueryResult(
            'sendmediagroup',
            `file://${uploadPath}`,
            logCursor,
            45 * 60 * 1000,
          );
          if (late && late.code === 200) {
            log('[grammy] Local Server 已确认 sendMediaGroup 成功(延迟回执)，不再重复上传');
            return { ok: true, remotePath: `telegram:${chatId}/unknown` };
          }
          throw new Error(
            `上传结果不确定（${msg}）。为避免重复上传，系统已停止自动回退；` +
            `请先确认 Telegram 群组是否已收到视频，确认未收到后再手动重试。`,
          );
        }
        // Telegram 明确拒绝时才回退为仅上传视频
        if (sheetPath) {
          log(`[grammy] 含预览图上传失败(${msg}),改为仅上传视频重试`);
          sheetSent = false;
          result = await this.send(
            bot,
            normalizedChatId,
            uploadPath,
            thumbnailPath,
            null,
            sendParams,
            sendAsVideo,
            log,
          );
        } else {
          throw e;
        }
      }

      const msgId = (result as { message_id?: number })?.message_id ?? 'unknown';
      log(`[grammy] 上传成功! 消息ID: ${msgId}${sheetSent ? '(视频+预览图同一媒体组)' : ''}`);

      return {
        ok: true,
        remotePath: `telegram:${chatId}/${msgId}`,
      };
    } catch (e) {
      throw e;
    } finally {
      // 清理临时封面文件
      if (thumbnailPath) {
        try { fs.unlinkSync(thumbnailPath); } catch { /* ignore */ }
      }
    }
  }

  /** 获取或创建缓存的 Bot 实例 */
  private async getBot(
    token: string,
    apiRoot: string,
    timeoutSeconds: number,
    log: (s: string) => void,
  ): Promise<Bot> {
    if (
      this.cachedBot &&
      this.cachedBot.token === token &&
      this.cachedBot.apiRoot === apiRoot &&
      this.cachedBot.timeoutSeconds === timeoutSeconds
    ) {
      log(`[grammy] 复用已缓存的 Bot 实例`);
      return this.cachedBot.bot;
    }

    // 清理旧实例
    if (this.cachedBot) {
      try { await this.cachedBot.bot.stop(); } catch { /* ignore */ }
      this.cachedBot = null;
    }

    log(`[grammy] 创建新的 Bot 实例 (apiRoot=${apiRoot}, timeoutSeconds=${timeoutSeconds})`);
    const bot = new Bot(token, {
      client: {
        apiRoot,
        timeoutSeconds,
      },
    });

    // 验证连接
    try {
      const me = await bot.api.getMe();
      log(`[grammy] Bot 认证成功: @${me.username} (${me.first_name})`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`Bot 认证失败: ${msg}。请检查 Bot Token 和 Local Server 是否正常。`);
    }

    this.cachedBot = { token, apiRoot, timeoutSeconds, bot };
    return bot;
  }

  /**
   * 标准化 Chat ID — 全程使用 String,绝不转 Number
   */
  private normalizeChatId(chatId: string): string {
    const trimmed = chatId.trim();
    if (!trimmed) return trimmed;

    // @username
    if (trimmed.startsWith('@')) return trimmed;
    // URL
    if (/^https?:\/\//i.test(trimmed)) return trimmed;

    // 纯数字(含负号):原样返回,由 Bot API 处理
    return trimmed;
  }

  /**
   * 探测媒体编码信息(ffprobe)。
   * 失败(ffprobe 不可用/文件无法解析)时返回 null,由调用方按"原样上传"处理。
   */
  private async probeMedia(
    filePath: string,
    ffmpegPath: string,
  ): Promise<MediaProbe | null> {
    try {
      const ffprobePath = ffmpegPath.replace(/ffmpeg$/i, 'ffprobe') || 'ffprobe';
      const args = [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_streams',
        filePath,
      ];

      let output = '';
      const { done } = runCommand(ffprobePath, args, {
        onStdout: (line) => { output += line + '\n'; },
      });

      const result = await done;
      if (result.code !== 0 || !output.trim()) return null;

      const data = JSON.parse(output) as { streams?: Array<Record<string, unknown>> };
      const streams = data.streams ?? [];
      const v = streams.find((s) => s.codec_type === 'video');
      const a = streams.find((s) => s.codec_type === 'audio');

      return {
        hasVideo: !!v,
        hasAudio: !!a,
        vCodec: String(v?.codec_name ?? '').toLowerCase(),
        aCodec: String(a?.codec_name ?? '').toLowerCase(),
        width: Number(v?.width ?? 0),
        height: Number(v?.height ?? 0),
        pixFmt: String(v?.pix_fmt ?? '').toLowerCase(),
      };
    } catch {
      return null;
    }
  }

  /**
   * 上传前的完整性守卫:ffprobe 解析不出视频轨的文件一律拒绝上传。
   *
   * 旧行为是"原样上传",结果是无 moov 索引的残缺 mp4 被静默发进 Telegram
   * (显示 0:00、无封面、点开提示无法播放),且全程没有任何报错。
   * 上传本身不做任何转封装/转码,文件原样发送。
   */
  private async assertVideoReadable(
    filePath: string,
    ffmpegPath: string,
  ): Promise<void> {
    const probe = await this.probeMedia(filePath, ffmpegPath);
    if (probe && probe.hasVideo) return;
    throw new Error(
      '视频文件损坏或已被删除(ffprobe 读取失败),已拒绝上传',
    );
  }

  /** 使用 ffprobe 提取视频元数据 */
  private async getVideoMeta(
    filePath: string,
    ffmpegPath: string,
  ): Promise<VideoMeta | null> {
    try {
      const ffprobePath = ffmpegPath.replace(/ffmpeg$/i, 'ffprobe') || 'ffprobe';
      const args = [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ];

      let output = '';
      const { done } = runCommand(ffprobePath, args, {
        onStdout: (line) => { output += line + '\n'; },
      });

      const result = await done;
      if (result.code !== 0 || !output.trim()) return null;

      const data = JSON.parse(output);
      const format = data.format || {};
      const videoStream = (data.streams || []).find(
        (s: { codec_type?: string }) => s.codec_type === 'video',
      );

      if (!videoStream) return null;

      const duration = Math.ceil(parseFloat(format.duration || videoStream.duration || '0'));
      const width = parseInt(videoStream.width || '0', 10);
      const height = parseInt(videoStream.height || '0', 10);

      if (duration > 0 && width > 0 && height > 0) {
        return { duration, width, height };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 使用 ffmpeg 截取首帧作为封面缩略图
   * Telegram 要求封面:≤320x320,JPEG 格式,≤200KB
   */
  private async generateThumbnail(
    filePath: string,
    ffmpegPath: string,
    log: (s: string) => void,
  ): Promise<string | null> {
    const tmpDir = os.tmpdir();
    const thumbPath = path.join(tmpDir, `lumirec_thumb_${Date.now()}.jpg`);

    try {
      const args = [
        '-y',
        '-ss', '1',
        '-i', filePath,
        '-vframes', '1',
        '-vf', 'scale=320:-1',
        '-q:v', '3',
        '-f', 'image2',
        thumbPath,
      ];

      const { done } = runCommand(ffmpegPath, args, {
        onStderr: (l) => log(`[ffmpeg:thumb] ${l}`),
      });

      const result = await done;
      if (result.code !== 0 || !fs.existsSync(thumbPath)) {
        // 第 1 秒可能不存在(短视频),尝试第 0 秒
        const args0 = [
          '-y',
          '-ss', '0',
          '-i', filePath,
          '-vframes', '1',
          '-vf', 'scale=320:-1',
          '-q:v', '3',
          '-f', 'image2',
          thumbPath,
        ];
        const r2 = runCommand(ffmpegPath, args0, {});
        const res2 = await r2.done;
        if (res2.code !== 0 || !fs.existsSync(thumbPath)) return null;
      }

      // 检查封面大小(Telegram 限制 ≤200KB)
      const stat = fs.statSync(thumbPath);
      if (stat.size > 200 * 1024) {
        // 过大则压缩
        const compressedPath = thumbPath.replace('.jpg', '_s.jpg');
        const compressArgs = [
          '-y',
          '-i', thumbPath,
          '-vf', 'scale=320:-1',
          '-q:v', '8',
          '-f', 'image2',
          compressedPath,
        ];
        const { done: d } = runCommand(ffmpegPath, compressArgs, {});
        await d;
        if (fs.existsSync(compressedPath)) {
          fs.unlinkSync(thumbPath);
          return compressedPath;
        }
      }

      return thumbPath;
    } catch (e) {
      log(`[ffmpeg:thumb] 封面生成异常: ${e instanceof Error ? e.message : String(e)}`);
      try { if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath); } catch { /* ignore */ }
      return null;
    }
  }

  /**
   * 生成多帧网格预览图(contact sheet)
   *
   * 每隔 interval 秒截一帧、叠加时间戳水印,再拼成 cols×rows 网格图,
   * 保存到视频同目录(与视频同名 + .{format});已存在则直接复用。
   */
  /** 生成预览图(串行执行:并发解码大文件会占满 CPU) */
  private async generateContactSheet(
    filePath: string,
    duration: number,
    ffmpegPath: string,
    settings: Settings,
    log: (s: string) => void,
  ): Promise<string | null> {
    const prev = sheetLock;
    let release!: () => void;
    sheetLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await this.buildContactSheet(filePath, duration, ffmpegPath, settings, log);
    } finally {
      release();
    }
  }

  /** 多帧网格预览图的实际生成逻辑 */
  private async buildContactSheet(
    filePath: string,
    duration: number,
    ffmpegPath: string,
    settings: Settings,
    log: (s: string) => void,
  ): Promise<string | null> {
    const interval = Math.max(1, Math.round(settings.grammySheetInterval || 30));
    const thumbWidth = Math.max(16, Math.round(settings.grammySheetThumbWidth || 320));
    const fontSize = Math.max(8, Math.round(settings.grammySheetFontSize || 18));
    const quality = Math.min(100, Math.max(1, Math.round(settings.grammySheetQuality || 100)));
    const format = settings.grammySheetFormat || 'webp';
    const sheetPath = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}.${format}`,
    );

    if (fs.existsSync(sheetPath)) {
      log(`[grammy] 预览图已存在,直接复用: ${sheetPath}`);
      await this.fitSheetForTelegram(sheetPath, ffmpegPath, format, quality, log);
      return sheetPath;
    }
    if (!(duration > 0)) {
      log(`[grammy] 无法获取视频时长,跳过预览图生成`);
      return null;
    }

    const frameCount = Math.max(1, Math.floor(duration / interval));
    const cols =
      settings.grammySheetCols > 0
        ? Math.round(settings.grammySheetCols)
        : Math.max(1, Math.ceil(Math.sqrt(frameCount) * 1.33));
    const rows =
      settings.grammySheetRows > 0
        ? Math.round(settings.grammySheetRows)
        : Math.ceil(frameCount / cols);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumirec_sheet_'));
    const font = SHEET_FONT_CANDIDATES.find((p) => fs.existsSync(p));
    if (!font) log(`[grammy] 未找到可用字体,预览图将不含时间戳`);

    // 截帧用 select (而非 fps)保持原始 pts; drawtext 用 eif 自行拼 HH:MM:SS，
    // 避免 %{pts:hms} 固定带三位毫秒（00:00:00.000）
    const drawtext = font
      ? `,drawtext=fontfile='${font}':text='%{eif\\:floor(t/3600)\\:d\\:2}\\:%{eif\\:floor(mod(t/60,60))\\:d\\:2}\\:%{eif\\:floor(mod(t,60))\\:d\\:2}':x=w-tw-8:y=h-th-8:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=3`
      : '';
    const selectFilter = `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${interval})',scale=${thumbWidth}:-1${drawtext}`;

    let stderrTail = '';
    const collect = (l: string) => {
      stderrTail = `${stderrTail}${l}\n`.slice(-600);
    };

    try {
      // 1. 按间隔截帧到临时目录
      const extract = runCommand(
        ffmpegPath,
        [
          // 只解码关键帧:不再整片解码(长视频 CPU 与耗时降约 10 倍)
          '-skip_frame',
          'nokey',
          // 单任务最多 2 线程:避免预览图在 4 核机器上独自吃满 CPU
          '-threads',
          '2',
          '-y',
          '-i',
          filePath,
          '-vf',
          selectFilter,
          '-vsync',
          'vfr',
          '-frames:v',
          String(frameCount),
          // 中间帧用 JPEG:PNG 编码慢且体积大
          '-q:v',
          '2',
          path.join(tmpDir, 'frame_%06d.jpg'),
        ],
        { onStderr: collect },
      );
      const r1 = await extract.done;
      if (r1.code !== 0) {
        log(`[grammy] 预览图截帧失败: ${stderrTail.trim()}`);
        return null;
      }

      const frames = fs
        .readdirSync(tmpDir)
        .filter((f) => f.startsWith('frame_') && f.endsWith('.jpg'))
        .sort();
      if (frames.length === 0) {
        log(`[grammy] 预览图未截到任何帧`);
        return null;
      }

      // Telegram 图片限制:宽+高 ≤ 10000。任何网格超出时都按比例精确缩放到宽+高=9990,
      // 而不是只限定某种固定网格尺寸。
      const frameProbe = await this.probeMedia(path.join(tmpDir, frames[0]), ffmpegPath);
      const frameW = frameProbe?.width || thumbWidth;
      const frameH = frameProbe?.height || thumbWidth;
      const gridW = cols * frameW + Math.max(0, cols - 1) * 4;
      const gridH = rows * frameH + Math.max(0, rows - 1) * 4;
      let fitFilter = '';
      if (gridW + gridH > TELEGRAM_PHOTO_MAX_SIDE_SUM) {
        const fit = fitTelegramPhotoSize(gridW, gridH);
        fitFilter = `,scale=${fit.width}:${fit.height}`;
        log(`[grammy] 预览图 ${gridW}×${gridH} 超出 Telegram 图片尺寸限制,将缩放为 ${fit.width}×${fit.height}(宽+高=${TELEGRAM_PHOTO_MAX_SIDE_SUM})`);
      }

      // 2. concat + tile 拼成网格图
      const listPath = path.join(tmpDir, 'frames.txt');
      fs.writeFileSync(
        listPath,
        frames.map((f) => `file '${path.join(tmpDir, f)}'`).join('\n') + '\n',
      );
      const tileArgs = [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-vf',
        `tile=${cols}x${rows}:padding=4${fitFilter}`,
        '-frames:v',
        '1',
      ];
      if (format === 'jpg') {
        // 质量 1-100 映射到 mjpeg 的 -q:v(1 最佳、31 最差)
        const qv = Math.max(1, Math.min(31, Math.round(31 - ((quality - 1) * 30) / 99)));
        tileArgs.push('-q:v', String(qv));
      } else if (format === 'webp') {
        tileArgs.push('-quality', String(quality));
      }
      tileArgs.push(sheetPath);

      stderrTail = '';
      const tile = runCommand(ffmpegPath, tileArgs, { onStderr: collect });
      const r2 = await tile.done;
      if (r2.code !== 0 || !fs.existsSync(sheetPath)) {
        log(`[grammy] 预览图拼合失败: ${stderrTail.trim()}`);
        return null;
      }

      await this.fitSheetForTelegram(sheetPath, ffmpegPath, format, quality, log);
      log(`[grammy] 预览图已生成: ${sheetPath} (${cols}×${rows}, ${frames.length} 帧)`);
      return sheetPath;
    } catch (e) {
      log(`[grammy] 预览图生成异常: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Telegram 图片要求宽+高 ≤ 10000。只要超限就精确缩放为宽+高=9990,
   * 无论网格列数/行数如何;复用的旧预览图也会走同一逻辑。
   */
  private async fitSheetForTelegram(
    sheetPath: string,
    ffmpegPath: string,
    format: string,
    quality: number,
    log: (s: string) => void,
  ): Promise<void> {
    const probe = await this.probeMedia(sheetPath, ffmpegPath);
    if (!probe?.width || !probe.height) return;
    if (probe.width + probe.height <= TELEGRAM_PHOTO_MAX_SIDE_SUM) return;

    const fit = fitTelegramPhotoSize(probe.width, probe.height);
    const width = fit.width;
    const height = fit.height;
    const tmpPath = `${sheetPath}.fit${path.extname(sheetPath)}`;
    const args = ['-y', '-i', sheetPath, '-vf', `scale=${width}:${height}`, '-frames:v', '1'];
    if (format === 'jpg') {
      const qv = Math.max(1, Math.min(31, Math.round(31 - ((quality - 1) * 30) / 99)));
      args.push('-q:v', String(qv));
    } else if (format === 'webp') {
      args.push('-quality', String(quality));
    }
    args.push(tmpPath);

    try {
      const result = await runCommand(ffmpegPath, args, {}).done;
      if (result.code === 0 && fs.existsSync(tmpPath)) {
        fs.renameSync(tmpPath, sheetPath);
        log(`[grammy] 预览图 ${probe.width}×${probe.height} 超出 Telegram 图片尺寸限制,已缩放为 ${width}×${height}(宽+高=${TELEGRAM_PHOTO_MAX_SIDE_SUM})`);
      } else {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        log(`[grammy] 预览图缩放失败(${probe.width}×${probe.height} 可能被 Telegram 拒绝)`);
      }
    } catch (e) {
      log(`[grammy] 预览图缩放异常: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 通过 Local Bot API Server 的本地路径直读上传(--local 模式)。
   * 服务器直接从磁盘读取文件分片上传,不再把内容写进 --temp-dir,
   * 因此不会产生与文件等大的中转副本。
   */
  private async sendByLocalPath(
    bot: Bot,
    chatId: string,
    filePath: string,
    thumbnailPath: string | null,
    sheetPath: string | null,
    sendParams: Record<string, unknown>,
    isVideo: boolean,
  ): Promise<unknown> {
    const localMedia = `file://${filePath}`;
    const params: Record<string, unknown> = {
      ...sendParams,
      ...(thumbnailPath
        ? { thumbnail: new InputFile(thumbnailPath, 'thumbnail.jpg') }
        : {}),
    };
    // 预览图与视频同一媒体组(同一气泡):视频在前、预览图在后
    if (sheetPath) {
      const first: Record<string, unknown> = isVideo
        ? { type: 'video', media: localMedia, ...params }
        : {
            type: 'document',
            media: localMedia,
            caption: params.caption,
            parse_mode: params.parse_mode,
          };
      const media = [first, { type: 'photo', media: `file://${sheetPath}` }];
      const sent = await bot.api.sendMediaGroup(chatId as never, media as never);
      return Array.isArray(sent) ? sent[0] : sent;
    }
    if (isVideo) {
      return await bot.api.sendVideo(chatId as never, localMedia as never, params as never);
    }
    return await bot.api.sendDocument(chatId as never, localMedia as never, {
      caption: params.caption,
      parse_mode: params.parse_mode,
    } as never);
  }

  /**
   * 通过本地路径直读发送,自动处理 429 FloodWait 重试(最多 3 次)。
   */
  private async send(
    bot: Bot,
    chatId: string,
    filePath: string,
    thumbnailPath: string | null,
    sheetPath: string | null,
    sendParams: Record<string, unknown>,
    isVideo: boolean,
    log: (s: string) => void,
  ): Promise<unknown> {
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.sendByLocalPath(
          bot,
          chatId,
          filePath,
          thumbnailPath,
          sheetPath,
          sendParams,
          isVideo,
        );
      } catch (e) {
        if (this.isFloodWaitError(e) && attempt < maxRetries) {
          const waitSec = this.extractRetryAfter(e) || Math.pow(2, attempt) * 5;
          log(
            `[grammy] FloodWait 429: 需等待 ${waitSec}s 后重试 (第 ${attempt + 1}/${maxRetries} 次)`,
          );
          await sleep(waitSec * 1000);
          continue;
        }
        throw this.wrapError(e, log);
      }
    }
    throw new Error('上传失败:重试次数耗尽');
  }


  /** 判断是否为 FloodWait 429 错误 */
  private isFloodWaitError(e: unknown): boolean {
    if (e instanceof GrammyError) {
      return e.error_code === 429 || e.message.includes('Too Many Requests');
    }
    if (e instanceof Error) {
      return e.message.includes('429') || e.message.includes('Too Many Requests') ||
             e.message.includes('FLOOD_WAIT');
    }
    return false;
  }

  /** 从错误中提取 retry_after 秒数 */
  private extractRetryAfter(e: unknown): number {
    if (e instanceof GrammyError) {
      const params = (e as unknown as { parameters?: { retry_after?: number } }).parameters;
      if (params?.retry_after) return params.retry_after;
    }
    if (e instanceof Error) {
      const m = e.message.match(/(\d+)\s*seconds?/i);
      if (m) return parseInt(m[1], 10);
    }
    return 0;
  }

  /** 将原始错误包装为用户友好的错误信息 */
  private wrapError(e: unknown, log: (s: string) => void): Error {
    if (e instanceof GrammyError) {
      log(`[grammy] GrammyError: code=${e.error_code} ${e.message}`);
      switch (e.error_code) {
        case 400:
          if (e.message.includes('CHAT_ID_INVALID') || e.message.includes('chat not found')) {
            return new Error('Chat ID 无效。请确认 Bot 已加入目标群组,且 Chat ID 正确。');
          }
          if (e.message.includes('PHOTO_INVALID_DIMENSIONS')) {
            return new Error('预览图尺寸超出 Telegram 图片限制,请调小预览图列数/行数或单帧宽度。');
          }
          if (e.message.includes('THUMBNAIL')) {
            return new Error('封面缩略图尺寸无效,请检查视频文件。');
          }
          if (e.message.includes('MESSAGE_CAPTION_TOO_LONG')) {
            return new Error('Caption 标签过长,请减少标签数量。');
          }
          return new Error(`请求参数错误: ${e.message}`);
        case 401:
          return new Error('Bot Token 无效,请检查 Token 是否正确。');
        case 403:
          if (e.message.includes('CHAT_WRITE_FORBIDDEN')) {
            return new Error('Bot 没有在群组中发送消息的权限。请将 Bot 加入群组并设为管理员。');
          }
          if (e.message.includes('CHAT_ADMIN_REQUIRED')) {
            return new Error('Bot 需要群组管理员权限。请将 Bot 设为群组管理员。');
          }
          return new Error(`权限不足: ${e.message}`);
        case 429:
          return new Error('Telegram 限流 (FloodWait):请求过于频繁,请稍后重试。');
        default:
          return new Error(`Telegram API 错误 (${e.error_code}): ${e.message}`);
      }
    }
    if (e instanceof HttpError) {
      const raw = e.error;
      const cause =
        raw instanceof Error
          ? raw.message
          : raw !== undefined && raw !== null
            ? String(raw)
            : '';
      log(`[grammy] HttpError: ${e.message}${cause ? ` (${cause})` : ''}`);
      return new Error(
        `网络错误: ${e.message}${cause ? `(原因: ${cause})` : ''}。请检查 Local Bot API Server 是否正常运行。`,
      );
    }
    const msg = e instanceof Error ? e.message : String(e);
    log(`[grammy] 上传失败: ${msg}`);
    // grammY 超时错误:Request to 'sendVideo' timed out after X seconds
    if (e instanceof Error && /timed out after/i.test(e.message)) {
      return new Error(
        `上传超时(${msg})。上传链路为 127.0.0.1 回环 + Telegram 外网上传,` +
        `已超过按文件大小计算的动态超时上限。请检查 VPS 上传带宽,` +
        `或减小切片文件大小。` +
        `【注意】超时不代表未收到:请先确认 Telegram 群组是否已出现该视频,` +
        `确认未收到后再手动重试(系统不会自动重试超时错误,避免重复上传)。`,
      );
    }
    return new Error(`grammY 上传失败: ${msg}`);
  }

}

export const grammyService = new GrammyService();

/**
 * 根据主播信息和平台生成标签
 * 统一命名规则: #主播名 #平台名,每个标签之间严格用一个空格隔开
 */
export function generateTags(opts: {
  streamerName: string;
  platform: Platform;
  /** 抖音号(仅抖音平台): 添加主播链接中的 ID, 作为额外标签随视频上传(格式 #cxm2023321) */
  douyinId?: string;
}): string {
  const { streamerName, platform, douyinId } = opts;

  // 主播名标签:保留主播卡片内显示的名称(含中文),仅清理空格/换行等分隔符与 #/@ 前缀字符
  const nameTag = (streamerName || '')
    .replace(/[\s#@]+/g, '')
    .trim();
  const tags: string[] = [`#${nameTag || 'unknown'}`];

  // 平台名标签(与 README「标签自动生成」约定一致)
  let platformTag = '';
  switch (platform) {
    case 'douyin':
      platformTag = '#抖音';
      break;
    case 'bilibili':
      platformTag = '#哔哩哔哩';
      break;
    case 'xhs':
      platformTag = '#小红书';
      break;
    case 'kuaishou':
      platformTag = '#快手';
      break;
    case 'soop':
      platformTag = '#soop';
      break;
    case 'pandalive':
      platformTag = '#pandalive';
      break;
    case 'stripchat':
      platformTag = '#stripchat';
      break;
    case 'chaturbate':
      platformTag = '#chaturbate';
      break;
    case 'douyu':
      platformTag = '#斗鱼';
      break;
    case 'huya':
      platformTag = '#虎牙';
      break;
    case 'twitch':
      platformTag = '#twitch';
      break;
    case 'chzzk':
      platformTag = '#chzzk';
      break;
    case 'tiktok':
      platformTag = '#tiktok';
      break;
    default:
      platformTag = '';
  }
  // 抖音平台: 抖音号标签(如 #cxm2023321)插在平台标签之前
  // 顺序: #主播名 #抖音号 #平台
  if (platform === 'douyin') {
    const id = (douyinId || '').replace(/[\s#@]+/g, '').trim();
    if (id) tags.push(`#${id}`);
  }
  if (platformTag) tags.push(platformTag);

  return tags.join(' ');
}
