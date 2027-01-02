/**
 * 该平台登录状态（进程内 + 成功时间/成人认证状态落盘）
 * 与 SOOP 登录状态同样用于设置页状态徽章与失败提示。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { PandaliveLoginState } from '../types.js';

const STATE_FILE = path.join(PATHS.data, 'pandalive-login.json');

interface PersistedState {
  successAt: number | null;
  isAdult: boolean | null;
}

function loadPersisted(): PersistedState {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
      successAt?: unknown;
      isAdult?: unknown;
    };
    return {
      successAt: typeof raw.successAt === 'number' ? raw.successAt : null,
      isAdult: typeof raw.isAdult === 'boolean' ? raw.isAdult : null,
    };
  } catch {
    return { successAt: null, isAdult: null };
  }
}

function persist(successAt: number | null, isAdult: boolean | null): void {
  try {
    if (successAt === null) {
      fs.rmSync(STATE_FILE, { force: true });
      return;
    }
    fs.mkdirSync(PATHS.data, { recursive: true });
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ successAt, isAdult }),
      { mode: 0o600 },
    );
  } catch {
    // 落盘失败不影响运行
  }
}

const initial = loadPersisted();
let state: PandaliveLoginState = {
  error: null,
  at: null,
  successAt: initial.successAt,
  isAdult: initial.isAdult,
};

export function recordPandaliveLoginFailure(message: string): void {
  if (state.error === message) return;
  const hadSuccess = state.successAt !== null;
  state = { error: message, at: Date.now(), successAt: null, isAdult: null };
  if (hadSuccess) persist(null, null);
}

export function recordPandaliveLoginSuccess(isAdult: boolean | null): void {
  if (state.successAt && !state.error && state.isAdult === isAdult) return;
  state = { error: null, at: null, successAt: Date.now(), isAdult };
  persist(state.successAt, state.isAdult);
}

export function resetPandaliveLoginState(): void {
  state = { error: null, at: null, successAt: null, isAdult: null };
  persist(null, null);
}

export function getPandaliveLoginState(): PandaliveLoginState {
  return { ...state };
}
