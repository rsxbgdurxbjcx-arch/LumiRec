/**
 * LumiRec 本地登录认证
 * - 单账号本地认证：默认账号 lumirec、默认密码 admin，不依赖任何外部服务
 * - 账号与密码以 scrypt 哈希保存在 data/auth.json（权限 0600）
 * - 登录会话持久化到 data/session.json，重启不丢失；会话不过期，仅退出登录或清除 data 后失效
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDirs } from './config.js';

const SESSION_FILE = path.join(PATHS.data, 'session.json');
const CREDENTIALS_FILE = path.join(PATHS.data, 'auth.json');

export const DEFAULT_USERNAME = 'lumirec';
export const DEFAULT_PASSWORD = 'admin';

/** 同时在线设备（浏览器会话）上限：超出后最早登录的一台被下线 */
const MAX_SESSIONS = 2;
const SCRYPT_KEY_LEN = 64;

export interface AuthState {
  username: string;
}

interface SessionData {
  token: string;
  username: string;
  createdAt: number;
}

interface CredentialsData {
  username: string;
  salt: string;
  passwordHash: string;
  updatedAt: string;
}

/** 认证相关错误（status 为对外建议的 HTTP 状态码） */
export class AuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

let sessions: SessionData[] = [];
let sessionsLoaded = false;
let credentials: CredentialsData | null = null;

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, SCRYPT_KEY_LEN).toString('hex');
}

function generateSalt(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** 恒定时间比较字符串,避免时序侧信道 */
function safeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function safeEqualHash(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadCredentials(): CredentialsData {
  ensureDirs();
  if (fs.existsSync(CREDENTIALS_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8')) as Partial<CredentialsData>;
      if (
        typeof raw.username === 'string' &&
        raw.username.trim() &&
        typeof raw.salt === 'string' &&
        raw.salt &&
        typeof raw.passwordHash === 'string' &&
        /^[0-9a-f]+$/i.test(raw.passwordHash)
      ) {
        return {
          username: raw.username,
          salt: raw.salt,
          passwordHash: raw.passwordHash,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        };
      }
    } catch (e) {
      console.warn('[auth] auth.json 解析失败，将恢复默认账号:', e instanceof Error ? e.message : e);
    }
  }
  const salt = generateSalt();
  const fresh: CredentialsData = {
    username: DEFAULT_USERNAME,
    salt,
    passwordHash: hashPassword(DEFAULT_PASSWORD, salt),
    updatedAt: new Date().toISOString(),
  };
  saveCredentials(fresh);
  console.log(
    `[auth] 已初始化默认账号 ${DEFAULT_USERNAME}（默认密码 ${DEFAULT_PASSWORD}），可在「设置 → 重置密码」中修改`,
  );
  return fresh;
}

function saveCredentials(data: CredentialsData): void {
  ensureDirs();
  const tmp = `${CREDENTIALS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 部分文件系统不支持 chmod，忽略
  }
  fs.renameSync(tmp, CREDENTIALS_FILE);
}

function getCredentials(): CredentialsData {
  if (!credentials) credentials = loadCredentials();
  return credentials;
}

function ensureLoaded(): void {
  if (sessionsLoaded) return;
  sessionsLoaded = true;
  ensureDirs();
  try {
    if (!fs.existsSync(SESSION_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) as unknown;
    const list = (Array.isArray(raw) ? raw : [raw]) as Partial<SessionData>[];
    sessions = list.filter(
      (s): s is SessionData => !!s && typeof s.token === 'string' && typeof s.username === 'string',
    );
  } catch {
    sessions = [];
  }
}

function saveSessions(): void {
  ensureDirs();
  try {
    if (sessions.length) {
      fs.writeFileSync(SESSION_FILE, JSON.stringify(sessions, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } else {
      fs.rmSync(SESSION_FILE, { force: true });
    }
  } catch (e) {
    console.error('[auth] 会话保存失败:', e);
  }
}

/** 按令牌查找会话 */
function findSession(token: string | undefined): SessionData | null {
  if (!token) return null;
  return sessions.find((s) => safeEqualStr(token, s.token)) || null;
}

/**
 * 登录：校验本地账号密码，成功后建立会话
 * 达到设备上限（MAX_SESSIONS）时，最早登录的一台设备被下线
 * @throws {AuthError} 账号或密码错误
 */
export function login(
  username: string,
  password: string,
): { token: string; username: string } {
  ensureLoaded();
  const creds = getCredentials();
  const cleanUsername = username.trim();
  const computed = hashPassword(password, creds.salt);
  // 同时校验账号与密码（都走恒定时间比较），错误文案不区分具体哪一项错误
  const userOk = safeEqualStr(cleanUsername, creds.username);
  const passOk = safeEqualHash(computed, creds.passwordHash);
  if (!userOk || !passOk) {
    throw new AuthError('账号或密码错误', 401);
  }

  const fresh: SessionData = {
    token: crypto.randomBytes(32).toString('hex'),
    username: creds.username,
    createdAt: Date.now(),
  };
  sessions.sort((a, b) => a.createdAt - b.createdAt);
  while (sessions.length >= MAX_SESSIONS) sessions.shift();
  sessions.push(fresh);
  saveSessions();
  return { token: fresh.token, username: fresh.username };
}

/** 退出登录（仅退出当前设备；令牌无效时不做任何事） */
export function logout(token: string | undefined): void {
  ensureLoaded();
  if (!token) return;
  const before = sessions.length;
  sessions = sessions.filter((s) => !safeEqualStr(token, s.token));
  if (sessions.length !== before) saveSessions();
}

/** 验证本地会话令牌（会话不过期，仅退出登录 / 文件损坏后失效） */
export function verifyToken(token: string | undefined): boolean {
  if (!token) return false;
  ensureLoaded();
  return findSession(token) !== null;
}

/** 当前登录状态（按请求令牌对应的设备会话） */
export function getAuthState(token: string | undefined): AuthState | null {
  ensureLoaded();
  const s = findSession(token);
  if (!s) return null;
  return { username: s.username };
}

/**
 * 修改账号和/或密码（需提供当前密码验证身份）
 * - 新账号留空表示不修改；新密码省略/留空表示不修改
 * - 至少有一项发生变化，否则报错；修改成功后所有登录会话立即失效（需重新登录）
 * @throws {AuthError}
 */
export function changeCredentials(
  token: string | undefined,
  currentPassword: string,
  newUsername?: string,
  newPassword?: string,
): { username: string } {
  ensureLoaded();
  const cur = findSession(token);
  if (!cur) throw new AuthError('未登录', 401);

  const creds = getCredentials();
  const currentHash = hashPassword(currentPassword, creds.salt);
  if (!safeEqualHash(currentHash, creds.passwordHash)) {
    throw new AuthError('当前密码错误', 400);
  }

  const nextUsername = (newUsername ?? creds.username).trim();
  if (!nextUsername) throw new AuthError('请输入账号', 400);
  if (nextUsername.length > 64) throw new AuthError('账号长度不能超过 64 个字符', 400);
  if (/\s/.test(nextUsername)) throw new AuthError('账号不能包含空白字符', 400);

  const nextPassword = newPassword ?? '';
  if (nextPassword.length > 128) throw new AuthError('密码长度不能超过 128 个字符', 400);

  const usernameChanged = nextUsername !== creds.username;
  const passwordChanged = nextPassword !== '';
  if (!usernameChanged && !passwordChanged) {
    throw new AuthError('账号和密码均未修改', 400);
  }

  const salt = passwordChanged ? generateSalt() : creds.salt;
  const next: CredentialsData = {
    username: nextUsername,
    salt,
    passwordHash: passwordChanged ? hashPassword(nextPassword, salt) : creds.passwordHash,
    updatedAt: new Date().toISOString(),
  };
  saveCredentials(next);
  credentials = next;

  // 凭据变更后全部登录会话立即失效，需使用新账号密码重新登录
  sessions = [];
  saveSessions();

  return { username: nextUsername };
}

/** 从 Authorization header 提取 token */
export function extractToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7);
  }
  return authHeader;
}
