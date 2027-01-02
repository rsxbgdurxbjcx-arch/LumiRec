/**
 * 该平台登录状态（进程内 + 成功时间落盘）
 *
 * 登录发生在监控轮询与保存凭据后的校验里，前端需要跨页面感知登录成功或
 * 「账号或密码错误」，因此在这里记录。at / successAt 只在状态发生变化时更新，
 * 前端据此去重，避免每轮弹一次提示。
 *
 * 成功时间写入数据目录：状态若只存在内存里，容器重启后界面会一直显示「未登录」。
 * 失败不落盘，避免重启后重复弹错误提示，交由下一次校验/监控重新判定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { SoopLoginState } from '../types.js';

const STATE_FILE = path.join(PATHS.data, 'soop-login.json');

function loadPersistedSuccessAt(): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as { successAt?: unknown };
    return typeof raw.successAt === 'number' ? raw.successAt : null;
  } catch {
    return null;
  }
}

function persistSuccessAt(successAt: number | null): void {
  try {
    if (successAt === null) {
      fs.rmSync(STATE_FILE, { force: true });
      return;
    }
    fs.mkdirSync(PATHS.data, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ successAt }), { mode: 0o600 });
  } catch {
    // 落盘失败不影响运行，最坏情况是重启后需要重新校验
  }
}

let state: SoopLoginState = { error: null, at: null, successAt: loadPersistedSuccessAt() };

export function recordSoopLoginFailure(message: string): void {
  if (state.error === message) return;
  const hadSuccess = state.successAt !== null;
  state = { error: message, at: Date.now(), successAt: null };
  if (hadSuccess) persistSuccessAt(null);
}

/** 登录成功：首次成功或从失败恢复时更新一次，避免每轮登录成功都弹提示 */
export function recordSoopLoginSuccess(): void {
  if (state.successAt && !state.error) return;
  state = { error: null, at: null, successAt: Date.now() };
  persistSuccessAt(state.successAt);
}

/** 账号/密码变更后重置，下一次成功登录可再次提示 */
export function resetSoopLoginState(): void {
  state = { error: null, at: null, successAt: null };
  persistSuccessAt(null);
}

export function getSoopLoginState(): SoopLoginState {
  return { ...state };
}
