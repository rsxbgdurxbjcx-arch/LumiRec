/**
 * 该平台登录状态补验
 *
 * 登录状态为进程内状态（成功时间落盘），若进程里还没有成功记录（首次启动、
 * 状态文件缺失、旧版本没写过），前端轮询状态时静默补验一次：成功则标记已登录，
 * 失败不写状态、不弹错误提示，仍由监控轮询与保存凭据时的校验反馈。
 */
import { loadSettings } from '../config.js';
import { loginSoop } from './api.js';
import { getSoopLoginState, recordSoopLoginSuccess } from './login-state.js';

/** 失败后的重试间隔，避免前端高频轮询把登录接口打爆 */
const RETRY_INTERVAL_MS = 60_000;

let inFlight = false;
let lastAttemptAt = 0;

export async function ensureSoopLoginVerified(): Promise<void> {
  if (inFlight) return;
  if (getSoopLoginState().successAt) return;
  if (Date.now() - lastAttemptAt < RETRY_INTERVAL_MS) return;
  const settings = loadSettings();
  if (!settings.soopUsername || !settings.soopPassword) return;

  lastAttemptAt = Date.now();
  inFlight = true;
  try {
    await loginSoop(settings.soopUsername, settings.soopPassword);
    recordSoopLoginSuccess();
  } catch {
    // 保持「未登录」，不产生错误提示
  } finally {
    inFlight = false;
  }
}
