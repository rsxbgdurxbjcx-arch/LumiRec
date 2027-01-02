import { Router } from 'express';
import { loadSettings } from '../config.js';
import { fileRepo, streamerRepo } from '../db/index.js';
import { monitorService } from '../services/monitor.js';
import { recorderService } from '../services/recorder.js';
import { getSoopLoginState } from '../soop/login-state.js';
import { ensureSoopLoginVerified } from '../soop/verify.js';
import { getPandaliveLoginState } from '../pandalive/login-state.js';
import { ensurePandaliveLoginVerified } from '../pandalive/session.js';
import { getDiskAlertState } from '../services/disk-alert.js';
import type {
  ApiResponse,
  DiskAlertState,
  DiskSpace,
  PandaliveLoginState,
  SoopLoginState,
  SystemStatus,
} from '../types.js';
import { whichSync, getDiskSpace } from '../utils.js';

export const systemRouter = Router();

systemRouter.get('/status', (_req, res) => {
  const settings = loadSettings();
  const streamers = streamerRepo.list();
  const data: SystemStatus = {
    uptimeSec: monitorService.getUptimeSec(),
    recordingCount: recorderService.getActiveCount(),
    streamerCount: streamers.length,
    onlineCount: streamers.filter(
      (s) => s.status === 'online' || s.status === 'recording',
    ).length,
    diskRecordingsBytes: fileRepo.sumSize(),
    tools: {
      ffmpeg: whichSync(settings.ffmpegPath),
      rclone: whichSync(settings.rclonePath),
      telegramBotApi: whichSync(settings.telegramBotApiPath),
    },
    version: 'v0.1.8',
  };
  res.json({ ok: true, data } satisfies ApiResponse<SystemStatus>);
});

systemRouter.get('/recordings', (_req, res) => {
  res.json({
    ok: true,
    data: recorderService.listActive(),
  } satisfies ApiResponse);
});

// 该平台登录状态（前端据此提示「该平台登录成功」或「账号或密码错误」）
systemRouter.get('/soop-login', (_req, res) => {
  // 进程内还没有成功记录时补验一次，避免重启后一直显示「未登录」
  void ensureSoopLoginVerified();
  res.json({
    ok: true,
    data: getSoopLoginState(),
  } satisfies ApiResponse<SoopLoginState>);
});

// PandaLive 登录状态（前端据此显示登录/成人认证状态与失败提示）
systemRouter.get('/pandalive-login', (_req, res) => {
  void ensurePandaliveLoginVerified();
  res.json({
    ok: true,
    data: getPandaliveLoginState(),
  } satisfies ApiResponse<PandaliveLoginState>);
});

// 磁盘空间监控（文件页顶部进度条：已用/总量，可用不足时标红）
systemRouter.get('/disk-space', (_req, res) => {
  const settings = loadSettings();
  const data: DiskSpace | null = getDiskSpace(settings.recordingsDir);
  res.json({ ok: true, data } satisfies ApiResponse<DiskSpace | null>);
});

// 磁盘空间预警状态（前端据此弹窗提示「空间预警」，录制已由监控循环停止）
systemRouter.get('/disk-alert', (_req, res) => {
  res.json({
    ok: true,
    data: getDiskAlertState(),
  } satisfies ApiResponse<DiskAlertState>);
});

systemRouter.post('/monitor/restart', (_req, res) => {
  monitorService.restart();
  res.json({ ok: true, message: '监控循环已重启' } satisfies ApiResponse);
});

// 在线修复：清理残留的录制状态/该平台分片目录并触发后处理上传
systemRouter.post('/recover', (_req, res) => {
  const orphanDirs = recorderService.cleanupOrphanedSegmentDirs();
  const cleaned = recorderService.recoverOrphanedRecordings('manual_stop');
  res.json({
    ok: true,
    data: { cleaned, orphanDirs },
    message:
      cleaned > 0 || orphanDirs > 0
        ? `已恢复 ${cleaned} 个残留录制状态，清理 ${orphanDirs} 个残留分片目录`
        : '无残留录制状态需要恢复',
  } satisfies ApiResponse);
});
