import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadSettings } from '../config.js';
import { fileRepo, jobRepo, streamerRepo, syncFilesFromDisk, markPathPendingDelete } from '../db/index.js';
import { postProcessService } from '../services/postprocess.js';
import { recorderService } from '../services/recorder.js';
import { removeSidecars } from '../utils.js';
import { buildPlatformHeaderArgs } from '../services/platform-headers.js';
import type { ApiResponse, RecordingFile } from '../types.js';

export const filesRouter = Router();

/**
 * 磁盘同步节流:前端每秒轮询 GET /api/files,若每次请求都递归遍历整个
 * recordings 目录 + 全量数据库比对(syncFilesFromDisk 为同步阻塞调用),
 * 录制文件多时会拖垮服务器/Web UI(表现为页面卡死、API 超时、看似"崩溃")。
 * 因此列表接口仅在距上次同步超过阈值时执行扫描,其余请求直接读数据库;
 * 精确同步由 POST /api/files/sync(下拉刷新)与启动时完成。
 */
const DISK_SYNC_THROTTLE_MS = 30_000;
let lastDiskSyncAt = 0;

/**
 * 对外输出时抹掉服务器绝对路径(absolutePath),
 * 防止文件系统目录结构泄露;前端仅使用 relativePath/媒体相对路径。
 */
function toPublicFile(f: RecordingFile): RecordingFile {
  return { ...f, absolutePath: '' };
}

filesRouter.get('/', (_req, res) => {
  const settings = loadSettings();
  // 节流同步:避免每秒轮询触发全盘递归扫描,详见 DISK_SYNC_THROTTLE_MS 注释
  if (Date.now() - lastDiskSyncAt > DISK_SYNC_THROTTLE_MS) {
    lastDiskSyncAt = Date.now();
    syncFilesFromDisk(settings.recordingsDir);
  }
  // 录制中的文件卡片需要展示主播当前秀场状态(公开秀/P2P 等):
  // 状态实时保存在 streamers.room_status,这里按 streamerId 附加,不额外落库
  const streamers = new Map(streamerRepo.list().map((s) => [s.id, s] as const));
  const data = fileRepo.list().map((f) => {
    const streamer = f.streamerId ? streamers.get(f.streamerId) : null;
    return toPublicFile({
      ...f,
      platform: streamer?.platform ?? null,
      roomStatus: streamer?.roomStatus ?? null,
    });
  });
  res.json({ ok: true, data } satisfies ApiResponse<RecordingFile[]>);
});

/** 上传阶段实时推送(SSE,供前端 EventSource 订阅,用于显示转码中/上传中) */
filesRouter.get('/progress/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const write = (p: unknown) => {
    res.write(`data: ${JSON.stringify(p)}\n\n`);
  };

  // 新连接建立后,先推送当前所有阶段快照
  for (const p of postProcessService.getPhaseSnapshot()) {
    write(p);
  }

  const unsubscribe = postProcessService.subscribe(write);

  // 心跳保活,防止代理/浏览器断开空闲连接
  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
});

/**
 * 实时获取录制中文件的真实大小(字节)
 * 返回 { fileId: size },供文件菜单"录制中"卡片实时刷新文件大小
 */
filesRouter.get('/sizes', (_req, res) => {
  const result: Record<string, number> = {};
  for (const f of fileRepo.list()) {
    if (f.status !== 'recording') continue;
    try {
      if (f.absolutePath && fs.existsSync(f.absolutePath)) {
        result[f.id] = fs.statSync(f.absolutePath).size;
      }
    } catch {
      // ignore
    }
  }
  res.json({ ok: true, data: result } satisfies ApiResponse);
});

/** 录制中文件实时大小推送(SSE,供前端 EventSource 订阅) */
filesRouter.get('/sizes/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const readSizes = (): Record<string, number> => {
    const result: Record<string, number> = {};
    for (const f of fileRepo.list()) {
      if (f.status !== 'recording') continue;
      try {
        if (f.absolutePath && fs.existsSync(f.absolutePath)) {
          result[f.id] = fs.statSync(f.absolutePath).size;
        }
      } catch {
        // ignore
      }
    }
    return result;
  };

  const push = () => {
    res.write(`data: ${JSON.stringify(readSizes())}\n\n`);
  };

  // 连接建立后立即推送一次
  push();

  // 录制文件持续写入磁盘,无事件源,采用短周期后端读取+推送(真实数据)
  const timer = setInterval(push, 500);

  // 心跳保活
  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(timer);
    clearInterval(heartbeat);
    res.end();
  });
});

filesRouter.get('/:id', (req, res) => {
  const f = fileRepo.get(req.params.id);
  if (!f) {
    res.status(404).json({ ok: false, error: '文件不存在' } satisfies ApiResponse);
    return;
  }
  res.json({ ok: true, data: toPublicFile(f) } satisfies ApiResponse<RecordingFile>);
});

filesRouter.delete('/:id', async (req, res) => {
  const f = fileRepo.get(req.params.id);
  if (!f) {
    res.status(404).json({ ok: false, error: '文件不存在' } satisfies ApiResponse);
    return;
  }
  const recordingStreamer = f.streamerId ? streamerRepo.get(f.streamerId) : null;
  const stripchatRecording = recordingStreamer?.platform === 'stripchat';
  // 该平台分片录制:只中断,不等待合并收尾,立即删除;
  // 其它平台仍先等待 ffmpeg 收尾,避免 unlink 后继续写入
  if (f.status === 'recording') {
    if (!f.streamerId) {
      res
        .status(409)
        .json({ ok: false, error: '该文件正在录制中且未关联主播，无法停止录制' } satisfies ApiResponse);
      return;
    }
    try {
      // 先关闭监控，否则停止后 monitor 下一轮检测到在播会立即重录
      streamerRepo.update(f.streamerId, { enabled: false });
      if (stripchatRecording) {
        recorderService.abortStripchat(f.streamerId);
      } else {
        await recorderService.stop(f.streamerId);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(409).json({ ok: false, error: `停止录制失败: ${msg}` } satisfies ApiResponse);
      return;
    }
  }
  // 兼容 move 后 absolutePath 已清空的情况
  if (f.absolutePath) {
    try {
      if (fs.existsSync(f.absolutePath)) {
        fs.unlinkSync(f.absolutePath);
      }
      // 登记墓碑:防止删除稍慢被磁盘同步重新登记成复活卡片
      markPathPendingDelete(f.absolutePath);
      // 一并删除同名预览图(.webp/.jpg/.png)与弹幕 XML,保留主播文件夹
      removeSidecars(f.absolutePath);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res
        .status(500)
        .json({ ok: false, error: `删除物理文件失败: ${msg}` } satisfies ApiResponse);
      return;
    }
  }
  fileRepo.remove(f.id);
  // 文件被删：该文件已失败的任务记录显示为“已删除”
  jobRepo.markDeletedByFile(f.id);
  res.json({ ok: true, message: '已删除' } satisfies ApiResponse);
});

filesRouter.post('/:id/upload', async (req, res) => {
  try {
    await postProcessService.runNow(req.params.id, 'manual');
    const f = fileRepo.get(req.params.id);
    // move 模式:上传完成后记录已被删除,data 返回 null,前端立即移除卡片
    res.json({
      ok: true,
      data: f ? toPublicFile(f) : null,
      message: f ? '上传任务完成' : '上传完成,文件已删除(move 模式)',
    } satisfies ApiResponse);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(400).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

/**
 * 录制中文件的实时预览:把当前直播流转封装为 fragmented MP4 流
 * (frag_keyframe + empty_moov 允许边下边播)。仅当文件关联主播且
 * 当前有可用直播流时可用。媒体路由无法携带 header,鉴权走 ?token=
 * (全局中间件已支持 GET query token)。
 */
filesRouter.get('/:id/live', (req, res) => {
  const f = fileRepo.get(req.params.id);
  if (!f) {
    res.status(404).json({ ok: false, error: '文件不存在' } satisfies ApiResponse);
    return;
  }
  const streamUrl = f.streamerId ? recorderService.getStreamUrl(f.streamerId) : null;
  if (!streamUrl) {
    res.status(404).json({ ok: false, error: '当前无可用直播流' } satisfies ApiResponse);
    return;
  }
  const settings = loadSettings();
  const streamer = streamerRepo.get(f.streamerId as string);
  // 各平台 CDN 特征头(与录制/快照共用同一构造逻辑)
  const headerArgs = buildPlatformHeaderArgs(
    streamer?.platform,
    streamer?.platform === 'bilibili'
      ? settings.cookieBilibili || settings.cookie
      : streamer?.platform === 'pandalive'
        ? settings.cookiePandalive || settings.cookie
        : undefined,
  );
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-rw_timeout', '10000000',
    ...headerArgs,
    '-i', streamUrl,
    '-c', 'copy',
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-',
  ];
  let child;
  try {
    child = spawn(settings.ffmpegPath || 'ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    res.status(502).json({ ok: false, error: '无法启动实时转封装' } satisfies ApiResponse);
    return;
  }
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');
  let stderrTail = '';
  child.stderr?.on('data', (c: Buffer) => {
    stderrTail = (stderrTail + c.toString()).slice(-400);
  });
  child.stdout?.pipe(res);
  const killChild = () => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  };
  req.on('close', killChild);
  child.on('error', () => {
    if (!res.headersSent) {
      res.status(502).json({ ok: false, error: '实时转封装启动失败' } satisfies ApiResponse);
    } else {
      res.end();
    }
  });
  child.on('close', (code) => {
    if (code !== 0 && !res.headersSent) {
      const detail = stderrTail.trim().split('\n').slice(-2).join(' ').slice(0, 200);
      res.status(502).json({ ok: false, error: `实时流不可用: ${detail}` } satisfies ApiResponse);
    } else {
      res.end();
    }
  });
});

filesRouter.post('/sync', (_req, res) => {
  const settings = loadSettings();
  syncFilesFromDisk(settings.recordingsDir);
  res.json({
    ok: true,
    data: fileRepo.list().map(toPublicFile),
    message: '已同步磁盘文件',
  } satisfies ApiResponse);
});

/** 批量删除文件；录制中的文件先停止录制再删除(该平台不等待收尾) */
filesRouter.post('/batch/delete', async (req, res) => {
  const ids = (req.body?.ids as string[]) || [];
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ ok: false, error: '请提供要删除的文件ID列表' } satisfies ApiResponse);
    return;
  }
  let deleted = 0;
  let stoppedRecording = 0;
  let skippedRecording = 0;
  for (const id of ids) {
    const f = fileRepo.get(id);
    if (!f) continue;
    if (f.status === 'recording') {
      // 录制中:先关闭监控(否则停止后会被立即重录),再删除
      if (!f.streamerId) {
        skippedRecording++;
        continue;
      }
      const recordingStreamer = streamerRepo.get(f.streamerId);
      try {
        streamerRepo.update(f.streamerId, { enabled: false });
        if (recordingStreamer?.platform === 'stripchat') {
          // 该平台不等待合并收尾;后台会丢弃当前分段
          if (recorderService.abortStripchat(f.streamerId)) stoppedRecording++;
        } else if (await recorderService.stop(f.streamerId)) {
          // 返回 false 表示内存中已无录制会话(重启残留),文件不再被写入,可直接删除
          stoppedRecording++;
        }
      } catch {
        skippedRecording++;
        continue;
      }
    }
    if (f.absolutePath) {
      try {
        if (fs.existsSync(f.absolutePath)) {
          fs.unlinkSync(f.absolutePath);
        }
      } catch { /* ignore */ }
      // 无论 unlink 是否成功都登记墓碑:文件若残留,磁盘同步也不会复活该卡片
      markPathPendingDelete(f.absolutePath);
      // 一并删除同名预览图与弹幕 XML,保留主播文件夹
      removeSidecars(f.absolutePath);
    }
    fileRepo.remove(id);
    jobRepo.markDeletedByFile(id);
    deleted++;
  }
  res.json({
    ok: true,
    data: fileRepo.list().map(toPublicFile),
    message:
      (skippedRecording > 0
        ? `已删除 ${deleted} 个文件，${skippedRecording} 个录制中的文件无法停止录制已跳过`
        : `已删除 ${deleted} 个文件`) +
      (stoppedRecording > 0 ? `，${stoppedRecording} 个录制中已停止录制并删除` : ''),
  } satisfies ApiResponse);
});

/** 删除所有已上传的上传记录,保留录制中的卡片 */
filesRouter.delete('/uploaded/batch', (_req, res) => {
  const all = fileRepo.list();
  let deleted = 0;
  for (const f of all) {
    // 保留录制中的卡片
    if (f.status === 'recording') continue;
    // 删除已上传的记录(包括 uploaded 状态)
    if (f.status === 'uploaded') {
      // 本地文件可能已被 move 删除,尝试清理
      if (f.absolutePath) {
        try {
          if (fs.existsSync(f.absolutePath)) {
            fs.unlinkSync(f.absolutePath);
          }
        } catch {
          // ignore
        }
        // 登记墓碑:文件若残留,磁盘同步也不会复活该卡片
        markPathPendingDelete(f.absolutePath);
        // 一并删除同名预览图与弹幕 XML
        removeSidecars(f.absolutePath);
      }
      fileRepo.remove(f.id);
      deleted++;
    }
  }
  res.json({
    ok: true,
    data: fileRepo.list().map(toPublicFile),
    message: `已删除 ${deleted} 条已上传记录`,
  } satisfies ApiResponse);
});

/** 安全校验:仅允许 recordings 目录内文件 */
export function resolveMediaPath(relativePath: string): string | null {
  const settings = loadSettings();
  const root = path.resolve(settings.recordingsDir);
  const abs = path.resolve(root, relativePath);
  // 防止 /data/recordings2 之类的目录穿越
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  if (!fs.existsSync(abs)) return null;
  if (!fs.statSync(abs).isFile()) return null;
  return abs;
}
