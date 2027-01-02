/**
 * PandaLive 账号会话管理
 *
 * - 设置中填写 PandaLive 账号/密码后，使用 Android 客户端头自动登录（跳过网页 reCAPTCHA）
 * - 登录 Cookie 落盘 `data/pandalive-session.json`（0600），便于容器重启后复用
 * - 定期通过 login_info 校验并更新轮换的 Cookie；失效时自动重新登录
 * - 媒体请求不携带 Cookie，仅 live/play 使用会话 Cookie
 */
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, loadSettings } from '../config.js';
import {
  loginPandalive,
  verifyPandaliveSession,
  PandaliveAuthError,
} from './api.js';
import {
  getPandaliveLoginState,
  recordPandaliveLoginFailure,
  recordPandaliveLoginSuccess,
  resetPandaliveLoginState,
} from './login-state.js';

interface StoredSession {
  cookie: string;
  savedAt: number;
  userIdx: number | null;
  isAdult: boolean | null;
}

const SESSION_FILE = path.join(PATHS.data, 'pandalive-session.json');
const VERIFY_INTERVAL_MS = 10 * 60 * 1000;
const LOGIN_COOLDOWN_MS = 15 * 1000;

let cached: StoredSession | null = loadPersistedSession();
let lastVerifiedAt = 0;
let lastLoginAttemptAt = 0;
let authInFlight: Promise<string> | null = null;

function loadPersistedSession(): StoredSession | null {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) as Partial<StoredSession>;
    if (typeof raw.cookie !== 'string' || !raw.cookie.includes('=')) return null;
    return {
      cookie: raw.cookie,
      savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0,
      userIdx: typeof raw.userIdx === 'number' ? raw.userIdx : null,
      isAdult: typeof raw.isAdult === 'boolean' ? raw.isAdult : null,
    };
  } catch {
    return null;
  }
}

function persistSession(session: StoredSession): void {
  try {
    fs.mkdirSync(PATHS.data, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session), { mode: 0o600 });
  } catch {
    // 落盘失败不影响当前进程使用
  }
}

function clearPersistedSession(): void {
  try {
    fs.rmSync(SESSION_FILE, { force: true });
  } catch {
    // ignore
  }
}

function clearSession(): void {
  cached = null;
  lastVerifiedAt = 0;
  clearPersistedSession();
}

/** 设置中的账号/密码变更或 reset 时调用：清除会话与登录状态 */
export function resetPandaliveAuthState(): void {
  clearSession();
  resetPandaliveLoginState();
  lastLoginAttemptAt = 0;
}

function applyLoginSuccess(
  cookie: string,
  isAdult: boolean,
  userIdx: number | null,
): string {
  cached = {
    cookie,
    savedAt: Date.now(),
    userIdx,
    isAdult,
  };
  lastVerifiedAt = Date.now();
  persistSession(cached);
  recordPandaliveLoginSuccess(isAdult);
  return cookie;
}

async function runLogin(
  username: string,
  password: string,
  options: { recordFailure?: boolean } = {},
): Promise<string> {
  if (authInFlight) return authInFlight;
  lastLoginAttemptAt = Date.now();
  authInFlight = (async () => {
    try {
      const res = await loginPandalive(username, password);
      let cookie = res.cookie;
      let isAdult = res.isAdult;
      let userIdx = res.userIdx;
      try {
        const verified = await verifyPandaliveSession(cookie);
        if (!verified.isLogin) {
          throw new PandaliveAuthError('PandaLive 登录状态校验失败');
        }
        cookie = verified.cookie || cookie;
        if (typeof verified.isAdult === 'boolean') isAdult = verified.isAdult;
        if (verified.userIdx !== null) userIdx = verified.userIdx;
      } catch (e) {
        if (e instanceof PandaliveAuthError) throw e;
        // 校验偶发网络错误时保留登录接口已下发的 Cookie
      }
      console.log(
        `[pandalive] 账号登录成功${isAdult ? '（已通过成人认证）' : '（未完成成人认证）'}`,
      );
      return applyLoginSuccess(cookie, isAdult, userIdx);
    } catch (e) {
      if (options.recordFailure !== false) {
        recordPandaliveLoginFailure(
          e instanceof Error ? e.message : String(e),
        );
      }
      clearSession();
      throw e;
    } finally {
      authInFlight = null;
    }
  })();
  return authInFlight;
}

/** 校验缓存的 Cookie，失效时返回 null（由调用方重新登录） */
async function verifyCachedSession(): Promise<string | null> {
  if (!cached) return null;
  const candidate = cached;
  try {
    const verified = await verifyPandaliveSession(candidate.cookie);
    if (!verified.isLogin) {
      clearSession();
      return null;
    }
    const cookie = verified.cookie || candidate.cookie;
    const isAdult =
      typeof verified.isAdult === 'boolean' ? verified.isAdult : candidate.isAdult;
    const userIdx = verified.userIdx ?? candidate.userIdx;
    cached = { cookie, savedAt: Date.now(), userIdx, isAdult };
    lastVerifiedAt = Date.now();
    persistSession(cached);
    recordPandaliveLoginSuccess(isAdult);
    return cookie;
  } catch {
    // 网络异常不否定已有 Cookie，交由实际 API 请求判定
    return candidate.cookie;
  }
}

async function ensureSessionCookie(forceRefresh = false): Promise<string> {
  const settings = loadSettings();
  const username = (settings.pandaliveUsername || '').trim();
  const password = settings.pandalivePassword || '';
  if (!username || !password) {
    throw new PandaliveAuthError('PandaLive 账号或密码未配置');
  }

  if (!forceRefresh && cached) {
    if (
      lastVerifiedAt > 0 &&
      Date.now() - lastVerifiedAt < VERIFY_INTERVAL_MS
    ) {
      return cached.cookie;
    }
    const verified = await verifyCachedSession();
    if (verified) return verified;
  }

  if (
    forceRefresh &&
    cached &&
    Date.now() - lastLoginAttemptAt < LOGIN_COOLDOWN_MS
  ) {
    return cached.cookie;
  }

  return runLogin(username, password);
}

/**
 * 获取可用于 API 的 Cookie：
 * - 配置了账号/密码：返回自动登录会话（必要时校验/重新登录）
 * - 未配置账号/密码：回退到设置中的手动 Cookie（cookiePandalive / 全局 cookie）
 */
export async function getPandaliveCookie(options: {
  forceRefresh?: boolean;
  manualCookie?: string;
} = {}): Promise<string | undefined> {
  const settings = loadSettings();
  const manual = (
    options.manualCookie ??
    settings.cookiePandalive ??
    settings.cookie ??
    ''
  ).trim();
  const username = (settings.pandaliveUsername || '').trim();
  const password = settings.pandalivePassword || '';
  if (!username || !password) return manual || undefined;
  return ensureSessionCookie(options.forceRefresh === true);
}

/** 强制刷新会话（API 返回 needAdult/needLogin 时调用，带冷却避免频繁登录） */
export async function refreshPandaliveSession(): Promise<string> {
  return ensureSessionCookie(true);
}

/** 设置保存后校验账号凭据（静默记录成功/失败状态，不抛错） */
export async function verifyPandaliveCredentials(
  username: string,
  password: string,
): Promise<void> {
  try {
    await runLogin(username, password);
  } catch {
    // 状态已在 runLogin 中记录
  }
}

/** 前端轮询登录状态时静默补验一次（失败不写错误提示） */
let lastUiVerifyAt = 0;
let uiVerifyInFlight = false;
export async function ensurePandaliveLoginVerified(): Promise<void> {
  if (uiVerifyInFlight) return;
  if (getPandaliveLoginState().successAt) return;
  const settings = loadSettings();
  if (!settings.pandaliveUsername || !settings.pandalivePassword) return;
  if (Date.now() - lastUiVerifyAt < 60_000) return;
  lastUiVerifyAt = Date.now();
  uiVerifyInFlight = true;
  try {
    if (cached) {
      const verified = await verifyCachedSession();
      if (verified) return;
    }
    await runLogin(settings.pandaliveUsername.trim(), settings.pandalivePassword, {
      recordFailure: false,
    });
  } catch {
    // 静默校验失败：不产生错误提示，仍由实际录制/保存凭据流程反馈
  } finally {
    uiVerifyInFlight = false;
  }
}
