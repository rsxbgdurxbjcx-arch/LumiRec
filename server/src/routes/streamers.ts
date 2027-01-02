import { Router } from 'express';
import { z } from 'zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PATHS, loadSettings } from '../config.js';
import { streamerRepo, fileRepo, jobRepo, markPathPendingDelete } from '../db/index.js';
import { monitorService } from '../services/monitor.js';
import { recorderService } from '../services/recorder.js';
import { postProcessService } from '../services/postprocess.js';
import { buildPlatformHeaderArgs } from '../services/platform-headers.js';
import { ffmpegHlsCompatArgs } from '../services/ffmpeg-compat.js';
import { getDiskAlertState } from '../services/disk-alert.js';
import type { ApiResponse, Streamer, Platform, RecordQuality } from '../types.js';
import { newId, nowIso, sleep, parseOrThrow, isValidStreamerName, isInsideDir } from '../utils.js';
import { XhsParser } from '../xhs/parser.js';
import { DouyinParser } from '../douyin/parser.js';
import { BilibiliParser } from '../bilibili/parser.js';
import { KuaishouParser } from '../kuaishou/parser.js';
import { SoopParser } from '../soop/parser.js';
import { PandaliveParser } from '../pandalive/parser.js';
import { StripchatParser } from '../stripchat/index.js';
import { getMouflonKeys } from '../stripchat/mouflon.js';
import { ChaturbateParser } from '../chaturbate/index.js';
import { DouyuParser } from '../douyu/parser.js';
import { HuyaParser } from '../huya/parser.js';
import { TwitchParser } from '../twitch/parser.js';
import { ChzzkParser } from '../chzzk/parser.js';
import { TikTokParser } from '../tiktok/parser.js';

export const streamersRouter = Router();

function normalizeUrl(input: string) {
  const u = input.trim();
  if (/^https?:\/\//i.test(u)) return u;
  return `https://${u}`;
}

/**
 * 导入文件中的头像 URL 只接受 http(s)；TikTok/Chaturbate 会走服务端
 * 头像代理，额外限制到平台头像 CDN，避免导入文件把代理变成 SSRF 入口。
 */
const IMPORTED_AVATAR_HOST_SUFFIXES: Partial<Record<Platform, string[]>> = {
  tiktok: ['tiktokcdn.com', 'tiktokcdn-us.com', 'ibytedtos.com', 'byteimg.com'],
  chaturbate: ['mmcdn.com', 'highwebmedia.com'],
};

function normalizeImportedAvatar(
  input: string | null | undefined,
  platform: Platform,
): string | null {
  const raw = input?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const suffixes = IMPORTED_AVATAR_HOST_SUFFIXES[platform];
  if (suffixes) {
    const host = url.hostname.toLowerCase();
    if (!suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return null;
    }
  }
  return url.toString().replace(/^http:\/\//i, 'https://');
}

/** 根据 URL 自动推断平台 */
function detectPlatform(url: string): Platform {
  if (/douyin\.com/i.test(url)) return 'douyin';
  if (/bilibili\.com|live\.bilibili|b23\.tv/i.test(url)) return 'bilibili';
  if (/kuaishou\.com|live\.kuaishou/i.test(url)) return 'kuaishou';
  if (/sooplive\.com|sooplive\.co\.kr|afreecatv\.com/i.test(url)) return 'soop';
  if (/pandalive\.co\.kr/i.test(url)) return 'pandalive';
  if (/stripchat\.com/i.test(url)) return 'stripchat';
  if (/chaturbate\.(?:com|eu|global)/i.test(url)) return 'chaturbate';
  if (/douyu\.com/i.test(url)) return 'douyu';
  if (/huya\.com/i.test(url)) return 'huya';
  if (/twitch\.tv/i.test(url)) return 'twitch';
  if (/chzzk\.naver\.com/i.test(url)) return 'chzzk';
  if (/tiktok\.com/i.test(url)) return 'tiktok';
  return 'xhs';
}

/** 获取平台对应的 Cookie */
function getPlatformCookie(platform: Platform): string {
  const settings = loadSettings();
  switch (platform) {
    case 'douyin':
      return settings.cookieDouyin || settings.cookie || '';
    case 'bilibili':
      return settings.cookieBilibili || settings.cookie || '';
    case 'kuaishou':
      return settings.cookieKuaishou || settings.cookie || '';
    case 'soop':
      return settings.cookieSoop || settings.cookie || '';
    case 'pandalive':
      return settings.cookiePandalive || settings.cookie || '';
    case 'stripchat':
      // 该平台不允许多设备同时登录，Cookie 无使用场景
      return '';
    case 'chaturbate':
      // 该平台公开秀无需登录，Cookie 无使用场景
      return '';
    case 'douyu':
    case 'huya':
      // 斗鱼/虎牙拉流不使用 Cookie
      return '';
    case 'twitch':
      return settings.cookieTwitch || settings.cookie || '';
    case 'chzzk':
      return settings.cookieChzzk || settings.cookie || '';
    case 'tiktok':
      return settings.cookieTiktok || settings.cookie || '';
    case 'xhs':
    default:
      return settings.cookieXhs || settings.cookie || '';
  }
}

const urlLike = z
  .string()
  .min(8)
  .refine(
    (v) =>
      /^(https?:\/\/)?([\w-]+\.)?(xiaohongshu\.com|xhslink\.com|douyin\.com|v\.douyin\.com|bilibili\.com|live\.bilibili\.com|space\.bilibili\.com|kuaishou\.com|live\.kuaishou\.com|sooplive\.com|sooplive\.co\.kr|afreecatv\.com|pandalive\.co\.kr|stripchat\.com|chaturbate\.com|chaturbate\.eu|chaturbate\.global|douyu\.com|huya\.com|twitch\.tv|chzzk\.naver\.com|tiktok\.com)\//i.test(
        v.trim(),
      ),
    '请输入有效的小红书、抖音、哔哩哔哩、快手、SOOP、PandaLive、Stripchat、Chaturbate、斗鱼、虎牙、Twitch、CHZZK 或 TikTok 链接',
  );

/**
 * 主播显示名称：名称会直接用作录制目录名，必须拦住路径穿越。
 * 允许空串（前端提交空串表示「恢复自动跟随平台昵称」）。
 */
const streamerNameSchema = z
  .string()
  .trim()
  .max(80, '名称最多 80 个字符')
  .refine(
    (v) => v === '' || isValidStreamerName(v),
    '名称不能包含 \\ / : * ? " < > | 或控制字符，也不能是 . 或 ..',
  );

const upsertSchema = z.object({
  name: streamerNameSchema.optional(),
  profileUrl: urlLike,
  platform: z.enum(['xhs', 'douyin', 'bilibili', 'kuaishou', 'soop', 'pandalive', 'stripchat', 'chaturbate', 'douyu', 'huya', 'twitch', 'chzzk', 'tiktok']).optional(),
  enabled: z.boolean().optional(),
  downloader: z
    .enum(['global', 'ffmpeg'])
    .optional(),
  recordQuality: z.enum(['OD', 'UHD', 'HD', 'SD', 'LD']).optional(),
  /** 录制弹幕开关 (仅虎牙/斗鱼支持) */
  recordDanmaku: z.boolean().optional(),
  redId: z.string().optional().nullable(),
  roomId: z.string().optional().nullable(),
});

const EXPORT_FORMAT = 'lumirec-streamers';
const EXPORT_VERSION = 1;

const importStreamerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '主播名称不能为空')
    .max(80, '名称最多 80 个字符')
    .refine(
      (v) => isValidStreamerName(v),
      '名称不能包含 \\ / : * ? " < > | 或控制字符，也不能是 . 或 ..',
    ),
  profileUrl: urlLike,
  platform: z.enum(['xhs', 'douyin', 'bilibili', 'kuaishou', 'soop', 'pandalive', 'stripchat', 'chaturbate', 'douyu', 'huya', 'twitch', 'chzzk', 'tiktok']),
  roomId: z.string().max(256).nullable().optional(),
  userId: z.string().max(256).nullable().optional(),
  redId: z.string().max(256).nullable().optional(),
  avatar: z.string().max(2048).nullable().optional(),
  title: z.string().max(500).nullable().optional(),
  enabled: z.boolean().optional(),
  downloader: z.enum(['global', 'ffmpeg']).optional(),
  recordQuality: z.enum(['OD', 'UHD', 'HD', 'SD', 'LD']).optional(),
  recordDanmaku: z.boolean().optional(),
  customName: z.boolean().optional(),
  createdAt: z.string().max(40).optional(),
});

const importSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  streamers: z.array(importStreamerSchema).min(1, '文件中没有主播').max(500),
});

function sameStreamer(
  existing: Streamer,
  item: { platform: Platform; userId?: string | null; profileUrl: string },
  profileUrl: string,
): boolean {
  if (existing.platform !== item.platform) return false;
  if (existing.userId && item.userId) return existing.userId === item.userId;
  const norm = (v: string) => v.replace(/\/+$/, '').toLowerCase();
  return norm(existing.profileUrl) === norm(profileUrl);
}

/* ============================================================
   直播画面快照:从当前录制中的直播流抓取一帧 JPEG
   - 仅对正在录制(有活跃 streamUrl)的主播可用
   - 内存缓存 2.5 秒,避免每 3 秒刷新时重复拉起 ffmpeg
   - 同一主播并发请求加锁,复用缓存或快速返回
   ============================================================ */
const snapshotCache = new Map<string, { buf: Buffer; ts: number }>();
/** 进行中的抓帧任务:并发/密集刷新时复用同一任务,避免重复拉起 ffmpeg 或返回 503 */
const snapshotPending = new Map<string, Promise<Buffer>>();
const SNAPSHOT_TTL_MS = 2500;
const SNAPSHOT_TIMEOUT_MS = 6000;

function captureFrame(
  ffmpeg: string,
  input: string,
  extraInputArgs: string[] = [],
  options: { localFile?: boolean } = {},
): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      ...(options.localFile ? [] : ['-rw_timeout', '4000000']),
      // 平台 CDN 特征头(如 B 站 pt=html5 流需 Referer/UA, 否则部分节点 403)
      ...extraInputArgs,
      '-i', input,
      '-frames:v', '1',
      '-vf', 'scale=480:-2',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', '4',
      '-',
    ];
    let child;
    try {
      child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve(Buffer.alloc(0));
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, SNAPSHOT_TIMEOUT_MS);
    child.stdout?.on('data', (c: Buffer) => chunks.push(c));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}

/** Stripchat 快照：从录制中的 fMP4 分片取最新一帧（优先最新分片，写入中读坏则回退上一片） */
async function captureStripchatSnapshot(
  streamerId: string,
  ffmpeg: string,
): Promise<Buffer> {
  const inputs = recorderService.getStripchatSnapshotInputs(streamerId);
  if (!inputs) return Buffer.alloc(0);
  const initBuf = await fs.promises.readFile(inputs.initPath).catch(() => null);
  if (!initBuf || initBuf.length === 0) return Buffer.alloc(0);
  for (const segmentPath of [...inputs.segmentPaths].reverse()) {
    const segBuf = await fs.promises.readFile(segmentPath).catch(() => null);
    if (!segBuf || segBuf.length === 0) continue;
    const tmpFile = path.join(
      os.tmpdir(),
      `lumirec-sc-snap-${streamerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`,
    );
    try {
      await fs.promises.writeFile(tmpFile, Buffer.concat([initBuf, segBuf]));
      const buf = await captureFrame(ffmpeg, tmpFile, [], { localFile: true });
      if (buf.length > 0) return buf;
    } catch {
      // 尝试上一片
    } finally {
      await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
    }
  }
  return Buffer.alloc(0);
}

streamersRouter.get('/:id/snapshot', async (req, res) => {
  const id = req.params.id;
  const streamer = streamerRepo.get(id);
  // 该平台的 master 地址 token 一次性:不能用 ffmpeg 抓帧,
  // 否则会消耗 token 导致录制 403;前端固定使用平台官方缩略图
  if (streamer?.platform === 'chaturbate') {
    res.status(409).json({ ok: false, error: 'Chaturbate 使用平台官方缩略图' } satisfies ApiResponse);
    return;
  }
  const isStripchat = streamer?.platform === 'stripchat';
  const streamUrl = isStripchat ? '' : (recorderService.getStreamUrl(id) || '');
  if (!isStripchat && !streamUrl) {
    res.status(404).json({ ok: false, error: '当前无可用直播流' } satisfies ApiResponse);
    return;
  }

  const cached = snapshotCache.get(id);
  if (cached && Date.now() - cached.ts < SNAPSHOT_TTL_MS) {
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(cached.buf);
    return;
  }

  // 并发/密集刷新:复用同一进行中的抓帧任务(等待其完成),避免重复拉起 ffmpeg
  let task = snapshotPending.get(id);
  if (!task) {
    const settings = loadSettings();
    // 先同步登记 promise, 再在内部异步准备参数:避免 ffmpeg 参数准备期间的
    // await 让并发请求各建一个抓帧任务
    task = (async () => {
      if (isStripchat) {
        return captureStripchatSnapshot(id, settings.ffmpegPath);
      }
      const inputArgs = buildPlatformHeaderArgs(
        streamer?.platform,
        streamer?.platform === 'bilibili' || streamer?.platform === 'pandalive'
          ? getPlatformCookie(streamer.platform)
          : undefined,
      );
      // 该平台的 HLS 分片为 .m4v, 需关闭 ffmpeg 7.1+ 的扩展名严格校验(详见 ffmpeg-compat)
      if (streamer?.platform === 'chzzk') {
        inputArgs.push(...(await ffmpegHlsCompatArgs(settings.ffmpegPath)));
      }
      return captureFrame(settings.ffmpegPath, streamUrl, inputArgs);
    })().finally(() => {
      snapshotPending.delete(id);
    });
    snapshotPending.set(id, task);
  }
  try {
    const buf = await task;
    if (buf.length > 0) {
      snapshotCache.set(id, { buf, ts: Date.now() });
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'no-store');
      res.send(buf);
    } else if (cached) {
      res.set('Content-Type', 'image/jpeg');
      res.set('Cache-Control', 'no-store');
      res.send(cached.buf);
    } else {
      let host = isStripchat ? 'stripchat-fmp4' : '';
      try {
        if (!isStripchat) host = new URL(streamUrl).host;
      } catch { /* ignore */ }
      console.warn(`[snapshot] 快照捕获失败 streamer=${id} host=${host}`);
      res.status(502).json({ ok: false, error: '快照捕获失败' } satisfies ApiResponse);
    }
  } catch {
    if (cached) {
      res.set('Content-Type', 'image/jpeg');
      res.send(cached.buf);
    } else {
      res.status(502).json({ ok: false, error: '快照捕获失败' } satisfies ApiResponse);
    }
  }
});

/* ============================================================
   主播头像代理：浏览器不再直连任何平台 CDN，所有平台统一由
   服务器取图并按平台补齐 Referer/Origin，随后缓存图片。
   这样国内被墙的 CDN、需要平台 Referer 的 CDN 都能正常显示。
   ============================================================ */
const avatarCache = new Map<string, { buf: Buffer; type: string; ts: number }>();
const AVATAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AVATAR_FETCH_TIMEOUT_MS = 8000;
const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
const AVATAR_CACHE_MAX = 200;

/** 各平台头像 CDN 通常校验来源页；统一在服务端补上 */
const AVATAR_REFERERS: Record<Platform, string> = {
  xhs: 'https://www.xiaohongshu.com/',
  douyin: 'https://www.douyin.com/',
  bilibili: 'https://www.bilibili.com/',
  kuaishou: 'https://live.kuaishou.com/',
  soop: 'https://www.sooplive.com/',
  pandalive: 'https://www.pandalive.co.kr/',
  stripchat: 'https://stripchat.com/',
  chaturbate: 'https://chaturbate.com/',
  douyu: 'https://www.douyu.com/',
  huya: 'https://www.huya.com/',
  twitch: 'https://www.twitch.tv/',
  chzzk: 'https://chzzk.naver.com/',
  tiktok: 'https://www.tiktok.com/',
};

streamersRouter.get('/:id/avatar', async (req, res) => {
  const streamer = streamerRepo.get(req.params.id);
  let avatarUrl = (streamer?.avatar || '').replace(/^http:\/\//i, 'https://');
  const chaturbateUsername = streamer?.platform === 'chaturbate'
    ? (streamer.userId || streamer.name || '')
    : '';
  // 旧数据可能保存了服务器/浏览器都不可达的 roomimg 静态地址;
  // 该平台统一改写到可访问的 thumb.live CDN。
  if (chaturbateUsername && (!avatarUrl || avatarUrl.includes('roomimg.stream.highwebmedia.com'))) {
    avatarUrl = `https://thumb.live.mmcdn.com/riw/${encodeURIComponent(chaturbateUsername)}.jpg`;
  }
  if (!avatarUrl) {
    res.status(404).json({ ok: false, error: '该主播没有头像' } satisfies ApiResponse);
    return;
  }

  // 按头像 URL 缓存(该平台的签名 URL 带过期参数, 换图会自动换 key, 不会返回旧图)
  const cached = avatarCache.get(avatarUrl);
  if (cached && Date.now() - cached.ts < AVATAR_CACHE_TTL_MS) {
    res.set('Content-Type', cached.type);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(cached.buf);
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AVATAR_FETCH_TIMEOUT_MS);
  try {
    const isChaturbate = streamer?.platform === 'chaturbate';
    const referer = streamer?.platform ? AVATAR_REFERERS[streamer.platform] : '';
    const resp = await fetch(avatarUrl, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
        ...(referer ? { referer } : {}),
        ...(isChaturbate ? { origin: 'https://chaturbate.com' } : {}),
        accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const type = resp.headers.get('content-type') || '';
    if (!type.startsWith('image/')) throw new Error(`非图片响应: ${type || 'unknown'}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0 || buf.length > AVATAR_MAX_BYTES) {
      throw new Error(`图片大小异常: ${buf.length}`);
    }
    if (avatarCache.size >= AVATAR_CACHE_MAX) {
      const oldest = [...avatarCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
      if (oldest) avatarCache.delete(oldest[0]);
    }
    avatarCache.set(avatarUrl, { buf, type, ts: Date.now() });
    res.set('Content-Type', type);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch (e) {
    console.warn(
      `[avatar] 代理取图失败 streamer=${req.params.id}:`,
      e instanceof Error ? e.message : e,
    );
    res.status(502).json({ ok: false, error: '头像获取失败' } satisfies ApiResponse);
  } finally {
    clearTimeout(timer);
  }
});

streamersRouter.get('/', (_req, res) => {
  const data = streamerRepo.list();
  const body: ApiResponse<Streamer[]> = { ok: true, data };
  res.json(body);
});

/** 导出全部主播：文件可直接在另一台 LumiRec 导入，不需要重新解析平台账号 */
streamersRouter.get('/export', (_req, res) => {
  const streamers = streamerRepo.list().map((s) => ({
    name: s.name,
    profileUrl: s.profileUrl,
    platform: s.platform,
    roomId: s.roomId,
    userId: s.userId,
    redId: s.redId,
    avatar: s.avatar,
    title: s.title,
    enabled: s.enabled,
    downloader: s.downloader,
    recordQuality: s.recordQuality,
    recordDanmaku: s.recordDanmaku,
    customName: s.customName,
    createdAt: s.createdAt,
  }));
  const now = nowIso();
  const stamp = now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="lumirec-streamers-${stamp}.json"`,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    JSON.stringify(
      {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        exportedAt: now,
        count: streamers.length,
        streamers,
      },
      null,
      2,
    ),
  );
});

/**
 * 导入主播：直接落库，不访问平台解析账号。
 * 导出文件来自本系统，重新安装后即使平台离线/Cookie 未配置也能先恢复主播列表。
 */
streamersRouter.post('/import', async (req, res) => {
  try {
    const parsed = parseOrThrow(importSchema, req.body);
    const existing = streamerRepo.list();

    let imported = 0;
    let skipped = 0;
    const cleanOptional = (v: string | null | undefined): string | null => {
      const s = v?.trim();
      return s ? s : null;
    };

    for (let i = 0; i < parsed.streamers.length; i += 1) {
      const item = parsed.streamers[i];
      const profileUrl = normalizeUrl(item.profileUrl);
      if (existing.some((s) => sameStreamer(s, item, profileUrl))) {
        skipped += 1;
        continue;
      }

      const now = nowIso();
      const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
      const createdAt = Number.isFinite(createdMs) ? item.createdAt! : now;
      const importedAvatar = normalizeImportedAvatar(item.avatar, item.platform);
      const streamer: Streamer = {
        id: newId('st'),
        name: item.name.trim(),
        profileUrl,
        platform: item.platform,
        roomId: cleanOptional(item.roomId),
        userId: cleanOptional(item.userId),
        redId: cleanOptional(item.redId),
        // 导入文件来自本系统导出，恢复头像可让导入后立即显示；
        // 仍校验协议，并对 TikTok/Chaturbate 的服务端代理限制 CDN 主机。
        avatar: importedAvatar,
        avatarUpdatedAt: importedAvatar ? now : null,
        title: cleanOptional(item.title),
        roomStatus: null,
        // 导入只恢复主播配置，不恢复「录制中/在线」等运行态
        status: 'unknown',
        enabled: item.enabled ?? true,
        downloader: item.downloader ?? 'global',
        recordQuality: (item.recordQuality as RecordQuality) ?? 'OD',
        recordDanmaku: item.recordDanmaku ?? false,
        customName: item.customName ?? false,
        lastError: null,
        lastCheckedAt: null,
        lastLiveAt: null,
        createdAt,
        updatedAt: now,
      };
      streamerRepo.create(streamer);
      existing.push(streamer);
      imported += 1;
    }

    res.json({
      ok: true,
      data: { imported, skipped, total: parsed.streamers.length },
    } satisfies ApiResponse<{ imported: number; skipped: number; total: number }>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

streamersRouter.get('/:id', (req, res) => {
  const s = streamerRepo.get(req.params.id);
  if (!s) {
    res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
    return;
  }
  res.json({ ok: true, data: s } satisfies ApiResponse<Streamer>);
});

streamersRouter.post('/', async (req, res) => {
  try {
    const parsed = parseOrThrow(upsertSchema, req.body);
    const profileUrl = normalizeUrl(parsed.profileUrl);
    const platform: Platform = parsed.platform || detectPlatform(profileUrl);

    let info: {
      userId: string;
      redId: string | null;
      name: string;
      avatar: string;
      roomId: string | null;
      living: boolean;
      title: string;
    };

    const cookie = getPlatformCookie(platform);

    if (platform === 'douyin') {
      const parser = new DouyinParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入抖音主页/直播链接 (douyin.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'bilibili') {
      const parser = new BilibiliParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入B站直播间/用户主页链接 (live.bilibili.com 或 space.bilibili.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'kuaishou') {
      const parser = new KuaishouParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入快手直播间/用户主页链接 (live.kuaishou.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'soop') {
      const settings = loadSettings();
      const parser = new SoopParser({
        cookie: cookie || undefined,
        username: settings.soopUsername || undefined,
        password: settings.soopPassword || undefined,
      });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 SOOP 直播间/主播主页链接 (sooplive.com 或 afreecatv.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'pandalive') {
      const parser = new PandaliveParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 Pandalive 主播主页链接 (pandalive.co.kr)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'stripchat') {
      const parser = new StripchatParser({ mouflonKeys: getMouflonKeys() });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 Stripchat 主播主页/直播间链接 (stripchat.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(profileUrl);
    } else if (platform === 'chaturbate') {
      const parser = new ChaturbateParser();
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 Chaturbate 主播主页/直播间链接 (chaturbate.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(profileUrl);
    } else if (platform === 'douyu') {
      const parser = new DouyuParser();
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入斗鱼直播间/主播主页链接 (douyu.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(profileUrl);
    } else if (platform === 'huya') {
      const parser = new HuyaParser();
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入虎牙直播间/主播主页链接 (huya.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(profileUrl);
    } else if (platform === 'twitch') {
      const parser = new TwitchParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 Twitch 频道链接 (twitch.tv/频道名)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'chzzk') {
      const parser = new ChzzkParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 CHZZK 频道链接 (chzzk.naver.com/频道ID)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else if (platform === 'tiktok') {
      const parser = new TikTokParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入 TikTok 直播间/用户主页链接 (tiktok.com/@用户名)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    } else {
      const parser = new XhsParser({ cookie: cookie || undefined });
      if (!parser.matchURL(profileUrl)) {
        res.status(400).json({
          ok: false,
          error: '请输入小红书主页/直播/分享链接 (xiaohongshu.com 或 xhslink.com)',
        } satisfies ApiResponse);
        return;
      }
      info = await parser.resolveFromProfileUrl(
        profileUrl,
        cookie || undefined,
      );
    }

    const now = nowIso();
    // 该平台 / 该平台 / 该平台 / 该平台 / 该平台: 显示名称自动使用主播ID
    const useStreamerId =
      platform === 'soop' || platform === 'pandalive' ||
      platform === 'stripchat' || platform === 'chaturbate' ||
      platform === 'twitch';
    // 主播卡片显示名称(与创建时一致):上述平台用主播ID,其余用用户填写名或解析名
    const displayName = useStreamerId
      ? (info.userId || info.name || '未知主播')
      : (parsed.name?.trim() || info.name || '未知主播');

    // 检查重复主播:通过显示名称判断(同平台同名视为同一主播,禁止重复添加)
    const existing = streamerRepo
      .list()
      .find((s) => s.platform === platform && s.name === displayName);
    if (existing) {
      res.status(409).json({
        ok: false,
        error: `该主播已添加过(平台:${platform},名称:${displayName}),请勿重复添加`,
      } satisfies ApiResponse);
      return;
    }

    const streamer: Streamer = {
      id: newId('st'),
      name: displayName,
      profileUrl,
      platform,
      roomId: parsed.roomId ?? info.roomId,
      userId: info.userId,
      redId: parsed.redId ?? info.redId,
      avatar: info.avatar || null,
      // 添加主播时获取一次头像并长久固定;失败保持空(前端显示占位符),后续不再重新获取
      avatarUpdatedAt: info.avatar ? now : null,
      title: info.title || null,
      roomStatus: null,
      status: info.living ? 'online' : 'offline',
      enabled: parsed.enabled ?? true,
      downloader: parsed.downloader ?? 'global',
      recordQuality: (parsed.recordQuality as RecordQuality) || 'OD',
      recordDanmaku: parsed.recordDanmaku ?? false,
      // 添加时若用户自己填了名称, 视为自定义(后续轮询不再被平台昵称覆盖)
      customName: !!parsed.name?.trim(),
      lastError: null,
      lastCheckedAt: now,
      lastLiveAt: info.living ? now : null,
      createdAt: now,
      updatedAt: now,
    };

    streamerRepo.create(streamer);
    res.status(201).json({ ok: true, data: streamer } satisfies ApiResponse<Streamer>);

    // 异步立即检查一次
    void monitorService.checkOne(streamer.id).catch(() => undefined);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

/**
 * 按平台解析主播信息(编辑链接、恢复自动名称共用)。
 * 调用方负责错误处理(解析器会抛出频道不存在等错误)。
 */
async function resolveStreamerInfo(
  platform: Platform,
  profileUrl: string,
  cookie: string | null,
): Promise<{
  userId: string;
  redId: string | null;
  name: string;
  avatar: string;
  roomId: string | null;
  living: boolean;
  title: string;
}> {
  if (platform === 'douyin') {
    return new DouyinParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'bilibili') {
    return new BilibiliParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'kuaishou') {
    return new KuaishouParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'soop') {
    const settings = loadSettings();
    return new SoopParser({
      cookie: cookie || undefined,
      username: settings.soopUsername || undefined,
      password: settings.soopPassword || undefined,
    }).resolveFromProfileUrl(profileUrl, cookie || undefined);
  }
  if (platform === 'pandalive') {
    return new PandaliveParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'stripchat') {
    return new StripchatParser({ mouflonKeys: getMouflonKeys() }).resolveFromProfileUrl(
      profileUrl,
    );
  }
  if (platform === 'chaturbate') {
    return new ChaturbateParser().resolveFromProfileUrl(profileUrl);
  }
  if (platform === 'douyu') {
    return new DouyuParser().resolveFromProfileUrl(profileUrl);
  }
  if (platform === 'huya') {
    return new HuyaParser().resolveFromProfileUrl(profileUrl);
  }
  if (platform === 'twitch') {
    return new TwitchParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'chzzk') {
    return new ChzzkParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  if (platform === 'tiktok') {
    return new TikTokParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
      profileUrl,
      cookie || undefined,
    );
  }
  return new XhsParser({ cookie: cookie || undefined }).resolveFromProfileUrl(
    profileUrl,
    cookie || undefined,
  );
}

streamersRouter.put('/:id', async (req, res) => {
  try {
    const cur = streamerRepo.get(req.params.id);
    if (!cur) {
      res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
      return;
    }
    const parsed = parseOrThrow(
      upsertSchema
        .partial()
        .extend({
          profileUrl: urlLike.optional(),
          name: streamerNameSchema.optional(),
          enabled: z.boolean().optional(),
        }),
      req.body,
    );

    // 名称: 用户填了就用用户的(并标记为自定义); 清空则恢复自动跟随平台昵称
    const submittedName = parsed.name?.trim();
    let patch: Partial<Streamer> = {
      name: submittedName ? submittedName : cur.name,
      enabled: parsed.enabled ?? cur.enabled,
      downloader: parsed.downloader ?? cur.downloader,
      recordQuality: (parsed.recordQuality as RecordQuality) ?? cur.recordQuality,
      recordDanmaku: parsed.recordDanmaku ?? cur.recordDanmaku,
      redId: parsed.redId === undefined ? cur.redId : parsed.redId,
      roomId: parsed.roomId === undefined ? cur.roomId : parsed.roomId,
      platform: parsed.platform ?? cur.platform,
      customName:
        submittedName === undefined
          ? cur.customName
          : submittedName === ''
            ? false
            : submittedName !== cur.name
              ? true
              : cur.customName,
    };

    // 名称留空 → 恢复"自动": 该平台/该平台用主播ID(本地可得), 其余重新解析平台昵称
    if (submittedName === '') {
      if (cur.platform === 'soop' || cur.platform === 'pandalive' ||
          cur.platform === 'stripchat' || cur.platform === 'chaturbate' ||
          cur.platform === 'twitch') {
        patch.name = cur.userId || cur.name;
      } else {
        try {
          const info = await resolveStreamerInfo(
            cur.platform,
            cur.profileUrl,
            getPlatformCookie(cur.platform),
          );
          if (info.name) patch.name = info.name;
        } catch {
          // 解析失败时保留当前名称
        }
      }
    }

    if (parsed.profileUrl && normalizeUrl(parsed.profileUrl) !== cur.profileUrl) {
      const profileUrl = normalizeUrl(parsed.profileUrl);
      const platform: Platform = parsed.platform || detectPlatform(profileUrl);
      const cookie = getPlatformCookie(platform);

      const info = await resolveStreamerInfo(platform, profileUrl, cookie);
      // 该平台 / 该平台 / 该平台 / 该平台 / 该平台: 显示名称自动使用主播ID
      const useStreamerIdPut =
        platform === 'soop' || platform === 'pandalive' ||
        platform === 'stripchat' || platform === 'chaturbate' ||
        platform === 'twitch';
      patch = {
        ...patch,
        profileUrl,
        platform,
        userId: info.userId,
        redId: parsed.redId ?? info.redId,
        roomId: parsed.roomId ?? info.roomId,
        // 头像仅在添加主播时获取一次,编辑不再重新获取
        // 用户填了名称就一直用用户的; 没填时该平台/该平台用主播ID, 其余用平台昵称
        name: submittedName
          ? submittedName
          : useStreamerIdPut
            ? (info.userId || info.name || cur.name)
            : (info.name || cur.name),
      };
    }

    const next = streamerRepo.update(cur.id, patch);
    res.json({ ok: true, data: next } satisfies ApiResponse<Streamer | null>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

/**
 * 删除主播时清理其快照缓存与锁定标记,防止内存中的大 Buffer 长期残留
 */
function clearStreamerSnapshotCache(id: string) {
  snapshotCache.delete(id);
  snapshotPending.delete(id);
}

/**
 * 删除主播及其全部文件(已录制 + 正在录制):
 * 1. 等待录制停止(确保段文件落盘、close 处理器完成入队);
 * 2. 丢弃该主播文件的排队后处理任务与进度,防止已删文件被再次上传;
 * 3. 删除物理文件(带重试 + 墓碑登记防复活)与全部文件记录;
 * 4. 删除主播记录、清理快照缓存,并删除整个主播文件夹(视频/预览图/弹幕 XML)。
 *
 * 文件归属规则:优先按 streamer_id 精确匹配;
 * 磁盘同步产生的记录(streamer_id=null)仅在"没有其他同主播名主播"时按名称匹配,
 * 避免误删不同平台同名主播(共用同一录制文件夹)的文件。
 */
async function removeStreamerWithFiles(
  id: string,
): Promise<{ removedStreamer: boolean; removedFiles: number }> {
  const cur = streamerRepo.get(id);
  if (!cur) return { removedStreamer: false, removedFiles: 0 };

  // 1. 停止录制:该平台分片录制不等待合并收尾,直接中断并删除;
  //    其它平台仍优雅收尾,避免文件损坏
  if (recorderService.isRecording(id)) {
    if (cur.platform === 'stripchat') {
      if (cur.enabled) streamerRepo.update(id, { enabled: false });
      recorderService.abortStripchat(id);
    } else {
      await recorderService.stop(id, 'manual_stop').catch((e) => {
        console.warn('[streamers] 删除前停止录制失败(继续删除):', e instanceof Error ? e.message : e);
      });
    }
  }

  const sameNameOthers = streamerRepo.list().some(
    (s) => s.id !== id && s.name === cur.name,
  );
  const files = fileRepo.list().filter(
    (f) =>
      f.streamerId === id ||
      (!sameNameOthers && f.streamerId === null && f.streamerName === cur.name),
  );

  // 2. 丢弃排队中的后处理任务与进度
  postProcessService.discard(files.map((f) => f.id));

  // 3. 删除物理文件(带重试)与文件记录
  let removedFiles = 0;
  const dirsToCleanup = new Set<string>();
  for (const f of files) {
    if (f.absolutePath) {
      markPathPendingDelete(f.absolutePath);
      if (fs.existsSync(f.absolutePath)) {
        for (let i = 0; i < 5; i++) {
          try {
            fs.unlinkSync(f.absolutePath);
            break;
          } catch (e) {
            if (i === 4) {
              console.warn(
                `[streamers] 删除文件失败(重试后仍失败): ${f.absolutePath}`,
                e instanceof Error ? e.message : e,
              );
            } else {
              await sleep(300);
            }
          }
        }
      }
      // 同步删除同名弹幕 XML (弹幕文件与视频段同名同目录)
      const xmlPath = f.absolutePath.replace(/\.[^./\\]+$/, '.xml');
      if (xmlPath !== f.absolutePath) {
        markPathPendingDelete(xmlPath);
        try {
          fs.unlinkSync(xmlPath);
        } catch {
          // ignore: 弹幕文件可能不存在
        }
      }
      dirsToCleanup.add(path.dirname(f.absolutePath));
    }
    fileRepo.remove(f.id);
    jobRepo.markDeletedByFile(f.id);
    removedFiles++;
  }

  // 4. 删除主播记录 + 快照缓存
  streamerRepo.remove(id);
  clearStreamerSnapshotCache(id);

  // 删除主播文件夹(内含该主播的视频、预览图 .webp/.jpg/.png 与弹幕 XML)
  for (const d of dirsToCleanup) {
    try {
      // 只删除录制根目录内的子目录；不允许删录制根本身、也不允许越界/符号链接
      if (!isInsideDir(PATHS.recordings, d)) continue;
      // 同名主播(跨平台)共用同一文件夹,其中可能还有其它平台主播的文件/正在录制的内容
      if (sameNameOthers) continue;
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore: 目录不存在/无权时跳过
    }
  }

  return { removedStreamer: true, removedFiles };
}

streamersRouter.delete('/:id', async (req, res) => {
  try {
    const result = await removeStreamerWithFiles(req.params.id);
    if (!result.removedStreamer) {
      res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
      return;
    }
    res.json({
      ok: true,
      message: result.removedFiles > 0
        ? `已删除主播及其 ${result.removedFiles} 个文件`
        : '已删除主播',
    } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

/** 批量删除主播(含各自文件) */
streamersRouter.post('/batch/delete', async (req, res) => {
  const ids = (req.body?.ids as string[]) || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ ok: false, error: '请提供要删除的主播ID列表' } satisfies ApiResponse);
    return;
  }
  let deleted = 0;
  let removedFiles = 0;
  for (const id of ids) {
    const result = await removeStreamerWithFiles(id);
    if (result.removedStreamer) {
      deleted++;
      removedFiles += result.removedFiles;
    }
  }
  res.json({
    ok: true,
    data: streamerRepo.list(),
    message: removedFiles > 0
      ? `已删除 ${deleted} 个主播及其 ${removedFiles} 个文件`
      : `已删除 ${deleted} 个主播`,
  } satisfies ApiResponse);
});

/**
 * 批量停止录制(同时关闭这些主播的监控)
 *
 * 关闭监控是必需的:若只停录制而保持 enabled=true,monitor 下一轮轮询
 * 会因主播仍在播而立刻重新开录。停止录制在后台优雅收尾(写文件尾 + 触发上传),
 * 此处不等待,以便前端立即得到反馈。
 */
streamersRouter.post('/batch/stop', (req, res) => {
  const ids = (req.body?.ids as string[]) || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ ok: false, error: '请提供要停止录制的主播ID列表' } satisfies ApiResponse);
    return;
  }
  let stopped = 0;
  for (const id of ids) {
    const s = streamerRepo.get(id);
    if (!s) continue;
    // 先关闭监控并落库,防止 monitor 读到旧的 enabled=true 又自动开录
    if (s.enabled) streamerRepo.update(id, { enabled: false });
    if (recorderService.isRecording(id)) {
      void recorderService.stop(id, 'manual_stop').catch((e) => {
        console.error('[streamers] batch stop failed', e instanceof Error ? e.message : e);
      });
      stopped++;
    } else {
      // 无活跃录制但库中残留录制态(进程重启):同步清理并触发上传
      recorderService.forceStop(id, 'manual_stop');
    }
  }
  res.json({
    ok: true,
    data: streamerRepo.list(),
    message: stopped > 0 ? `已请求停止 ${stopped} 个主播的录制` : '选中的主播当前均未在录制',
  } satisfies ApiResponse);
});

/**
 * 批量重启:恢复监控,录制中的先停止再重新开录
 *
 * 恢复监控(落库)同步完成,前端立即可见;停止录制需等 ffmpeg 收尾,
 * 故逐个在后台执行(先停止后重新检测开录),不阻塞响应。
 */
streamersRouter.post('/batch/restart', async (req, res) => {
  const ids = (req.body?.ids as string[]) || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ ok: false, error: '请提供要重启的主播ID列表' } satisfies ApiResponse);
    return;
  }
  const valid = ids.filter((id) => streamerRepo.get(id));
  if (valid.length === 0) {
    res.status(400).json({ ok: false, error: '选中的主播不存在' } satisfies ApiResponse);
    return;
  }

  for (const id of valid) {
    const s = streamerRepo.get(id)!;
    if (!s.enabled) streamerRepo.update(id, { enabled: true });
  }

  void (async () => {
    for (const id of valid) {
      try {
        const s = streamerRepo.get(id);
        if (!s) continue;
        // 录制中 → 先停止收尾(触发本段上传)
        if (recorderService.isRecording(id)) {
          await recorderService.stop(id, 'manual_stop').catch((e) => {
            console.warn('[streamers] batch restart stop failed', e instanceof Error ? e.message : e);
          });
        } else {
          recorderService.forceStop(id, 'manual_stop');
        }
        // 重新检测:在播则立即重新开录
        await monitorService.checkOne(id).catch((e) => {
          console.warn('[streamers] batch restart check failed', e instanceof Error ? e.message : e);
        });
      } catch (e) {
        console.warn('[streamers] batch restart failed', id, e instanceof Error ? e.message : e);
      }
    }
  })();

  res.json({
    ok: true,
    data: streamerRepo.list(),
    message: `已请求重启 ${valid.length} 个主播`,
  } satisfies ApiResponse);
});

streamersRouter.post('/:id/check', async (req, res) => {
  try {
    const data = await monitorService.checkOne(req.params.id);
    if (!data) {
      res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
      return;
    }
    res.json({ ok: true, data } satisfies ApiResponse<Streamer>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

streamersRouter.post('/:id/stop', (req, res) => {
  const id = req.params.id;
  if (recorderService.isRecording(id)) {
    // 后台异步停止录制(ffmpeg 优雅收尾 + 后处理上传),立即响应前端,避免按钮卡顿
    void recorderService.stop(id, 'manual_stop').catch((e) => {
      console.error('[recorder] stop failed', e);
    });
    res.json({
      ok: true,
      data: { stopped: true },
      message: '已请求停止录制',
    } satisfies ApiResponse);
    return;
  }
  // 无活跃录制(可能进程重启后残留),同步清理数据库状态并立即返回
  const cleaned = recorderService.forceStop(id, 'manual_stop');
  res.json({
    ok: true,
    data: { stopped: cleaned },
    message: cleaned ? '已清理残留录制状态并触发上传' : '当前未在录制',
  } satisfies ApiResponse);
});

streamersRouter.post('/:id/start', async (req, res) => {
  try {
    const s = streamerRepo.get(req.params.id);
    if (!s) {
      res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
      return;
    }
    // 磁盘预警期间不得手动开录（否则能绕过预警继续写盘）
    if (getDiskAlertState().active) {
      res.status(409).json({
        ok: false,
        error: '可用磁盘空间不足，已暂停录制；请清理空间后再试',
      } satisfies ApiResponse);
      return;
    }
    await monitorService.checkOne(s.id);
    const latest = streamerRepo.get(s.id);
    if (!latest) {
      res.status(404).json({ ok: false, error: '主播不存在' } satisfies ApiResponse);
      return;
    }
    res.json({ ok: true, data: latest } satisfies ApiResponse<Streamer>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});
