import { Router } from 'express';
import { z } from 'zod';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../config.js';
import { monitorService } from '../services/monitor.js';
import {
  getMouflonSyncState,
  recordManualKeysChange,
  syncMouflonKeysNow,
} from '../stripchat/mouflon.js';
import type { ApiResponse, Settings } from '../types.js';
import { parseDurationToSeconds, secondsToHms, optionalNumber, parseOrThrow } from '../utils.js';
import { isValidRemotePath } from '../services/rclone.js';
import {
  recordSoopLoginFailure,
  recordSoopLoginSuccess,
  resetSoopLoginState,
} from '../soop/login-state.js';
import { loginSoop } from '../soop/api.js';
import {
  resetPandaliveAuthState,
  verifyPandaliveCredentials,
} from '../pandalive/session.js';

let soopLoginTimer: ReturnType<typeof setTimeout> | null = null;
let pandaliveLoginTimer: ReturnType<typeof setTimeout> | null = null;

/** 保存该平台凭据后自动验证一次，配合前端轮询提示成功/失败 */
async function verifySoopCredentials(username: string, password: string): Promise<void> {
  try {
    await loginSoop(username, password);
    recordSoopLoginSuccess();
  } catch (e) {
    recordSoopLoginFailure(e instanceof Error ? e.message : String(e));
  }
}

export const settingsRouter = Router();

const schema = z.object({
  pollIntervalSec: optionalNumber(5, 3600),
  segmentDuration: z.string().optional(),
  segmentFileSize: z
    .union([z.string(), z.number()])
    .transform(String)
    .refine(
      (v) => v.trim() === '' || /^\d+(\.\d{1,2})?$/.test(v.trim()),
      '切片文件大小需为非负数字,最多精确到小数点后两位(如 1950)',
    )
    .optional(),
  downloader: z.enum(['ffmpeg']).optional(),
  autoTranscode: z.boolean().optional(),
  cookie: z.string().optional(),
  cookieXhs: z.string().optional(),
  cookieDouyin: z.string().optional(),
  cookieBilibili: z.string().optional(),
  cookieKuaishou: z.string().optional(),
  cookieSoop: z.string().optional(),
  cookiePandalive: z.string().optional(),
  pandaliveUsername: z.string().optional(),
  pandalivePassword: z.string().optional(),
  cookieTwitch: z.string().optional(),
  cookieChzzk: z.string().optional(),
  cookieTiktok: z.string().optional(),
  soopUsername: z.string().optional(),
  soopPassword: z.string().optional(),
  stripchatMouflonKeys: z.string().optional(),
  stripchatMouflonSyncUrl: z.string().optional(),
  stripchatMouflonSyncToken: z.string().optional(),
  recordQuality: z.enum(['OD', 'UHD', 'HD', 'SD', 'LD']).optional(),
  uploadTool: z.enum(['grammy', 'rclone']).optional(),
  rcloneRemotePath: z
    .string()
    .refine(
      (v) => isValidRemotePath(v.trim()),
      '网盘根目录无效(不能为空、不允许 .. 与控制字符)',
    )
    .optional(),
  rcloneMode: z.enum(['move', 'copy']).optional(),
  rcloneDeleteLocalOnMove: z.boolean().optional(),
  postProcessScript: z.string().optional(),
  postProcessOnStreamEnd: z.boolean().optional(),
  postProcessOnManualStop: z.boolean().optional(),
  postProcessOnSegment: z.boolean().optional(),
  // grammY 配置(替代 tdl)
  grammyBotToken: z.string().optional(),
  grammyChatId: z.string().optional(),
  grammyApiId: z.string().optional(),
  grammyApiHash: z.string().optional(),
  grammyLocalPort: optionalNumber(1, 65535),
  grammyMode: z.enum(['move', 'copy']).optional(),
  grammyMaxConcurrentUploads: optionalNumber(1, 20),
  telegramBotApiPath: z.string().optional(),
  ffmpegPath: z.string().optional(),
  rclonePath: z.string().optional(),
  maxConcurrentRecordings: optionalNumber(-1, 1000),
  maxConcurrentUploads: optionalNumber(1, 20),
});

settingsRouter.get('/', (_req, res) => {
  const data = loadSettings();
  res.json({ ok: true, data } satisfies ApiResponse<Settings>);
});

settingsRouter.put('/', (req, res) => {
  try {
    const body = parseOrThrow(schema, req.body);
    const cur = loadSettings();

    if (body.segmentDuration !== undefined) {
      if (body.segmentDuration.trim() === '') {
        // 空字符串表示不切片
        body.segmentDuration = '';
      } else {
        const sec = parseDurationToSeconds(body.segmentDuration);
        // 规范化为 HH:MM:SS
        body.segmentDuration = secondsToHms(sec);
      }
    }

    if (body.rcloneRemotePath !== undefined) {
      body.rcloneRemotePath = body.rcloneRemotePath.trim();
    }

    // 该平台账号/密码变更：重置状态并自动验证一次（防抖，避免输入过程中频繁登录）
    if (
      (body.soopUsername !== undefined && body.soopUsername !== cur.soopUsername) ||
      (body.soopPassword !== undefined && body.soopPassword !== cur.soopPassword)
    ) {
      resetSoopLoginState();
      const username = body.soopUsername ?? cur.soopUsername;
      const password = body.soopPassword ?? cur.soopPassword;
      if (username && password) {
        if (soopLoginTimer !== null) clearTimeout(soopLoginTimer);
        soopLoginTimer = setTimeout(() => {
          soopLoginTimer = null;
          void verifySoopCredentials(username, password);
        }, 1500);
      }
    }

    // PandaLive 账号/密码变更：清除旧会话并延迟验证一次（防抖）
    if (
      (body.pandaliveUsername !== undefined &&
        body.pandaliveUsername !== cur.pandaliveUsername) ||
      (body.pandalivePassword !== undefined &&
        body.pandalivePassword !== cur.pandalivePassword)
    ) {
      if (pandaliveLoginTimer !== null) {
        clearTimeout(pandaliveLoginTimer);
        pandaliveLoginTimer = null;
      }
      resetPandaliveAuthState();
      const username = body.pandaliveUsername ?? cur.pandaliveUsername;
      const password = body.pandalivePassword ?? cur.pandalivePassword;
      if (username && password) {
        pandaliveLoginTimer = setTimeout(() => {
          pandaliveLoginTimer = null;
          void verifyPandaliveCredentials(username, password);
        }, 1500);
      }
    }

    const next: Settings = { ...cur, ...body };
    saveSettings(next);

    // 该平台 DRM 手动密钥变更 → 记录手动更新时间
    if (
      body.stripchatMouflonKeys !== undefined &&
      body.stripchatMouflonKeys !== cur.stripchatMouflonKeys
    ) {
      recordManualKeysChange();
    }

    // 轮询间隔变更时重启监控
    if (
      body.pollIntervalSec !== undefined &&
      body.pollIntervalSec !== cur.pollIntervalSec
    ) {
      monitorService.restart();
    }

    res.json({
      ok: true,
      data: next,
      message: '设置已保存并生效',
    } satisfies ApiResponse<Settings>);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

settingsRouter.post('/reset', (_req, res) => {
  saveSettings({ ...DEFAULT_SETTINGS });
  if (pandaliveLoginTimer !== null) {
    clearTimeout(pandaliveLoginTimer);
    pandaliveLoginTimer = null;
  }
  resetPandaliveAuthState();
  monitorService.restart();
  res.json({
    ok: true,
    data: loadSettings(),
    message: '已恢复默认设置',
  } satisfies ApiResponse<Settings>);
});

// -- 该平台 DRM 密钥同步状态 --
settingsRouter.get('/stripchat/mouflon/status', (_req, res) => {
  res.json({ ok: true, data: getMouflonSyncState() } satisfies ApiResponse);
});

// -- 手动触发一次 DRM 密钥同步 --
settingsRouter.post('/stripchat/mouflon/sync', async (_req, res) => {
  try {
    const result = await syncMouflonKeysNow();
    res.json({
      ok: true,
      data: result,
      message: result.updated
        ? '已从 Worker 同步到新的 Mouflon 密钥'
        : 'Mouflon 密钥已是最新,无需更新',
    } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});
