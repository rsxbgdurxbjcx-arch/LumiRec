import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import {
  HOST,
  PORT,
  PATHS,
  ensureDirs,
  loadSettings,
} from './config.js';
import { getDb, syncFilesFromDisk } from './db/index.js';
import { monitorService } from './services/monitor.js';
import { recorderService } from './services/recorder.js';
import { botServerManager } from './services/bot-server-manager.js';
import { loadCredentialValuesFromConfig } from './services/rclone.js';
import { postProcessService } from './services/postprocess.js';
import { syncMouflonKeys } from './stripchat/mouflon.js';

async function main() {
  ensureDirs();
  getDb();
  // 将已有 rclone 配置中的账号加入日志脱敏名单
  loadCredentialValuesFromConfig();
  const settings = loadSettings();
  syncFilesFromDisk(settings.recordingsDir);

  // 启动时清理历史遗留的临时后处理脚本(旧版本失败任务可能残留,一次性清除)
  try {
    const scriptsDir = path.join(PATHS.data, 'scripts');
    if (fs.existsSync(scriptsDir)) {
      for (const name of fs.readdirSync(scriptsDir)) {
        if (name.startsWith('post_')) {
          try { fs.unlinkSync(path.join(scriptsDir, name)); } catch { /* ignore */ }
        }
      }
    }
  } catch { /* ignore */ }

  // 启动时同步该平台 DRM 解密密钥 (Worker)
  void syncMouflonKeys()
    .then((updated) => {
      if (updated) console.log('[stripchat] 启动时已同步 Mouflon 密钥');
    })
    .catch((e) => {
      console.warn('[stripchat] 启动同步 Mouflon 密钥失败:', e instanceof Error ? e.message : e);
    });

  // 每小时定时同步 DRM 密钥
  setInterval(() => {
    void syncMouflonKeys().catch((e) => {
      console.warn('[stripchat] 定时同步 Mouflon 密钥失败:', e instanceof Error ? e.message : e);
    });
  }, 3600 * 1000);

  // 启动恢复：清理进程崩溃/强杀残留的该平台分片临时目录
  const orphanDirs = recorderService.cleanupOrphanedSegmentDirs();
  if (orphanDirs > 0) {
    console.log(`[LumiRec] 启动恢复: 清理了 ${orphanDirs} 个残留 Stripchat 分片目录`);
  }

  // 启动恢复：清理进程重启后数据库中残留的 recording 状态
  // 将残留的录制中文件标记为 ready 并触发 rclone 上传
  const recovered = recorderService.recoverOrphanedRecordings('manual_stop');
  if (recovered > 0) {
    console.log(`[LumiRec] 启动恢复: 清理了 ${recovered} 个残留录制状态，已触发后处理上传`);
  }

  // 启动恢复：回滚被进程重启中断的后处理任务（文件 processing → ready，任务 running → failed）
  const recoveredJobs = postProcessService.recoverInterrupted();
  if (recoveredJobs > 0) {
    console.log(`[LumiRec] 启动恢复: 回滚了 ${recoveredJobs} 个被中断的后处理任务`);
  }

  console.log(`[LumiRec] ROOT=${PATHS.root}`);
  console.log(`[LumiRec] clientDist=${PATHS.clientDist}`);
  console.log(`[LumiRec] clientDist exists=${fs.existsSync(PATHS.clientDist)}`);
  if (fs.existsSync(PATHS.clientDist)) {
    console.log(`[LumiRec] clientDist files: ${fs.readdirSync(PATHS.clientDist).join(', ')}`);
  }

  const app = createApp();
  app.listen(PORT, HOST, () => {
    console.log(`[LumiRec] listening on http://${HOST}:${PORT}`);
    console.log(`[LumiRec] data=${PATHS.data}`);
    console.log(`[LumiRec] recordings=${PATHS.recordings}`);
    console.log(
      `[LumiRec] downloader=${settings.downloader} poll=${settings.pollIntervalSec}s segment=${settings.segmentDuration}`,
    );
  });

  monitorService.start();

  const shutdown = async (signal: string) => {
    console.log(`[LumiRec] received ${signal}, shutting down...`);
    monitorService.stop();
    await recorderService.stopAll('manual_stop');
    await botServerManager.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// 兑底：未捕获的异步异常只记日志，不让整个进程退出（录制/上传中断代价太高）
process.on('unhandledRejection', (reason) => {
  console.error('[LumiRec] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[LumiRec] uncaughtException:', err);
});

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
