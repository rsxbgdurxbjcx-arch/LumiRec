import { Router } from 'express';
import { z } from 'zod';
import { loadSettings, saveSettings } from '../config.js';
import { jobRepo, getDb } from '../db/index.js';
import { postProcessService } from '../services/postprocess.js';
import { grammyService } from '../services/grammy.js';
import { botServerManager } from '../services/bot-server-manager.js';
import {
  getProviderLabel,
  getRcloneStatusView,
  isValidProvider,
  isValidRemotePath,
  markRcloneConnected,
  resetRcloneStatus,
  sanitizeRcloneText,
  triggerRcloneCheck,
  writeRemoteConfig,
} from '../services/rclone.js';
import type { ApiResponse, PostProcessJob, Settings } from '../types.js';
import { optionalNumber, parseOrThrow } from '../utils.js';

export const postprocessRouter = Router();

postprocessRouter.get('/jobs', (req, res) => {
  const limit = Number(req.query.limit || 50);
  const data = jobRepo.list(Number.isFinite(limit) ? limit : 50);
  res.json({ ok: true, data } satisfies ApiResponse<PostProcessJob[]>);
});

postprocessRouter.get('/jobs/:id', (req, res) => {
  const job = jobRepo.get(req.params.id);
  if (!job) {
    res.status(404).json({ ok: false, error: '任务不存在' } satisfies ApiResponse);
    return;
  }
  res.json({ ok: true, data: job } satisfies ApiResponse<PostProcessJob>);
});

const scriptSchema = z.object({
  uploadTool: z.enum(['grammy', 'rclone']).optional(),
  postProcessScript: z.string().optional(),
  postProcessOnStreamEnd: z.boolean().optional(),
  postProcessOnManualStop: z.boolean().optional(),
  postProcessOnSegment: z.boolean().optional(),
  rcloneProvider: z.string().optional(),
  rcloneRemotePath: z
    .string()
    .refine(
      (v) => isValidRemotePath(v.trim()),
      '网盘根目录无效(不能为空、不允许 .. 与控制字符)',
    )
    .optional(),
  rcloneMode: z.enum(['move', 'copy']).optional(),
  rcloneDeleteLocalOnMove: z.boolean().optional(),
  maxConcurrentUploads: optionalNumber(1, 20),
  // grammY 配置(替代 tdl)
  grammyBotToken: z.string().optional(),
  // Chat ID 必须用 String 处理,防止 -100 前缀长数字精度丢失
  grammyChatId: z.string().optional(),
  grammyApiId: z.string().optional(),
  grammyApiHash: z.string().optional(),
  grammyLocalPort: optionalNumber(1, 65535),
  grammyMode: z.enum(['move', 'copy']).optional(),
  grammyMaxConcurrentUploads: optionalNumber(1, 20),
  grammyPreviewSheet: z.boolean().optional(),
  grammySheetInterval: optionalNumber(1, 3600),
  grammySheetThumbWidth: optionalNumber(16, 1920),
  grammySheetCols: optionalNumber(0, 50),
  grammySheetRows: optionalNumber(0, 50),
  grammySheetFontSize: optionalNumber(8, 200),
  grammySheetFormat: z.enum(['webp', 'jpg', 'png']).optional(),
  grammySheetQuality: optionalNumber(1, 100),
  telegramBotApiPath: z.string().optional(),
});

/** 网盘账号密码提交(生成 rclone 配置) */
const connectSchema = z.object({
  provider: z.string(),
  account: z.string(),
  password: z.string(),
});

postprocessRouter.get('/config', (_req, res) => {
  const s = loadSettings();
  res.json({
    ok: true,
    data: {
      uploadTool: s.uploadTool,
      postProcessScript: s.postProcessScript,
      postProcessOnStreamEnd: s.postProcessOnStreamEnd,
      postProcessOnManualStop: s.postProcessOnManualStop,
      postProcessOnSegment: s.postProcessOnSegment,
      rcloneProvider: s.rcloneProvider,
      rcloneRemote: s.rcloneRemote,
      rcloneRemotePath: s.rcloneRemotePath,
      rcloneMode: s.rcloneMode,
      rcloneDeleteLocalOnMove: s.rcloneDeleteLocalOnMove,
      maxConcurrentUploads: s.maxConcurrentUploads,
      grammyBotToken: s.grammyBotToken,
      grammyChatId: s.grammyChatId,
      grammyApiId: s.grammyApiId,
      grammyApiHash: s.grammyApiHash,
      grammyLocalPort: s.grammyLocalPort,
      grammyMode: s.grammyMode,
      grammyMaxConcurrentUploads: s.grammyMaxConcurrentUploads,
      grammyPreviewSheet: s.grammyPreviewSheet,
      grammySheetInterval: s.grammySheetInterval,
      grammySheetThumbWidth: s.grammySheetThumbWidth,
      grammySheetCols: s.grammySheetCols,
      grammySheetRows: s.grammySheetRows,
      grammySheetFontSize: s.grammySheetFontSize,
      grammySheetFormat: s.grammySheetFormat,
      grammySheetQuality: s.grammySheetQuality,
      telegramBotApiPath: s.telegramBotApiPath,
    },
  } satisfies ApiResponse);
});

postprocessRouter.put('/config', (req, res) => {
  try {
    const body = parseOrThrow(scriptSchema, req.body);
    const cur = loadSettings();

    if (body.rcloneProvider !== undefined) {
      const p = body.rcloneProvider.trim();
      if (p !== '' && !isValidProvider(p)) {
        res.status(400).json({ ok: false, error: '不支持的网盘类型' } satisfies ApiResponse);
        return;
      }
      body.rcloneProvider = p;
    }
    if (body.rcloneRemotePath !== undefined) {
      body.rcloneRemotePath = body.rcloneRemotePath.trim();
    }

    const next: Settings = {
      ...cur,
      ...body,
    };
    saveSettings(next);

    // 并发上传相关配置变更 → 立即重新调度:
    // 调大时排队中的文件/上传立刻启动;调小时 grammY 侧挂起多余的在传任务
    if (
      next.maxConcurrentUploads !== cur.maxConcurrentUploads ||
      next.grammyMaxConcurrentUploads !== cur.grammyMaxConcurrentUploads ||
      next.uploadTool !== cur.uploadTool
    ) {
      postProcessService.reschedule();
      grammyService.reschedule();
    }

    // 网盘类型变化 → rclone 配置状态需重新检测
    if (body.rcloneProvider !== undefined && body.rcloneProvider !== cur.rcloneProvider) {
      resetRcloneStatus();
    }
    res.json({
      ok: true,
      data: {
        uploadTool: next.uploadTool,
        postProcessScript: next.postProcessScript,
        postProcessOnStreamEnd: next.postProcessOnStreamEnd,
        postProcessOnManualStop: next.postProcessOnManualStop,
        postProcessOnSegment: next.postProcessOnSegment,
        rcloneProvider: next.rcloneProvider,
        rcloneRemote: next.rcloneRemote,
        rcloneRemotePath: next.rcloneRemotePath,
        rcloneMode: next.rcloneMode,
        rcloneDeleteLocalOnMove: next.rcloneDeleteLocalOnMove,
        maxConcurrentUploads: next.maxConcurrentUploads,
        grammyBotToken: next.grammyBotToken,
        grammyChatId: next.grammyChatId,
        grammyApiId: next.grammyApiId,
        grammyApiHash: next.grammyApiHash,
        grammyLocalPort: next.grammyLocalPort,
        grammyMode: next.grammyMode,
        grammyMaxConcurrentUploads: next.grammyMaxConcurrentUploads,
        grammyPreviewSheet: next.grammyPreviewSheet,
        grammySheetInterval: next.grammySheetInterval,
        grammySheetThumbWidth: next.grammySheetThumbWidth,
        grammySheetCols: next.grammySheetCols,
        grammySheetRows: next.grammySheetRows,
        grammySheetFontSize: next.grammySheetFontSize,
        grammySheetFormat: next.grammySheetFormat,
        grammySheetQuality: next.grammySheetQuality,
        telegramBotApiPath: next.telegramBotApiPath,
      },
      message: '后处理配置已保存',
    } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

// -- rclone 连接状态(供前端 rclone 卡片展示;?force=1 强制重新检测) --
postprocessRouter.get('/rclone/status', (req, res) => {
  const force = req.query.force === '1';
  const data = getRcloneStatusView(force);
  res.json({ ok: true, data } satisfies ApiResponse);
});

// -- 保存网盘账号密码 → 自动生成/更新 rclone 配置并验证连接 --
postprocessRouter.post('/rclone/connect', async (req, res) => {
  try {
    const body = parseOrThrow(connectSchema, req.body);
    // 提交新凭据即作废旧状态:旧结果不对应即将写入的新配置
    resetRcloneStatus();
    const { remote } = await writeRemoteConfig({
      provider: body.provider,
      account: body.account,
      password: body.password,
    });
    const cur = loadSettings();
    saveSettings({ ...cur, rcloneProvider: body.provider, rcloneRemote: remote });
    // 配置写入已确认拿到 token(登录成功),先记为已连接,再后台复检
    markRcloneConnected();
    triggerRcloneCheck();
    res.json({
      ok: true,
      data: {
        provider: body.provider,
        providerLabel: getProviderLabel(body.provider),
        remote,
      },
      message: 'rclone 配置已保存,正在验证连接',
    } satisfies ApiResponse);
  } catch (e) {
    // 账号/密码错误、登录未完成等:旧配置已被本次写入清除,状态必须回到「未连接」
    resetRcloneStatus();
    // 错误信息经脱敏处理(排除账号等敏感值)后返回
    const msg = sanitizeRcloneText(e instanceof Error ? e.message : String(e)).slice(0, 300);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

// -- Local Bot API Server 状态查询 --
postprocessRouter.get('/bot-server/status', (_req, res) => {
  const status = botServerManager.getStatus();
  res.json({ ok: true, data: status } satisfies ApiResponse);
});

// -- Local Bot API Server 启动 --
postprocessRouter.post('/bot-server/start', async (_req, res) => {
  try {
    const s = loadSettings();
    if (!s.grammyApiId?.trim() || !s.grammyApiHash?.trim()) {
      res.status(400).json({ ok: false, error: '请先填写 API ID 和 API HASH' } satisfies ApiResponse);
      return;
    }
    await botServerManager.start({
      apiId: s.grammyApiId,
      apiHash: s.grammyApiHash,
      port: s.grammyLocalPort || 13462,
      binaryPath: s.telegramBotApiPath || 'telegram-bot-api',
      botToken: s.grammyBotToken,
    });
    const status = botServerManager.getStatus();
    res.json({ ok: true, data: status, message: 'Local Bot API Server 已启动' } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

// -- Local Bot API Server 停止 --
postprocessRouter.post('/bot-server/stop', async (_req, res) => {
  try {
    await botServerManager.stop();
    const status = botServerManager.getStatus();
    res.json({ ok: true, data: status, message: 'Local Bot API Server 已停止' } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

postprocessRouter.post('/run/:fileId', async (req, res) => {
  try {
    await postProcessService.runNow(req.params.fileId, 'manual');
    res.json({ ok: true, message: '已执行后处理' } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

postprocessRouter.delete('/jobs', (req, res) => {
  // Delete all postprocess jobs from database
  getDb().exec('DELETE FROM postprocess_jobs');
  res.json({ ok: true, message: '已清除所有日志' });
});
