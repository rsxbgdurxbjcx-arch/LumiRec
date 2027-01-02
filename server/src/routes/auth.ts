import { Router } from 'express';
import { z } from 'zod';
import { parseOrThrow } from '../utils.js';
import {
  AuthError,
  changeCredentials,
  extractToken,
  getAuthState,
  login,
  logout,
  verifyToken,
} from '../auth.js';
import type { ApiResponse } from '../types.js';

export const authRouter = Router();

// -- 登录限流(防爆破):同 IP 15 分钟窗口内最多 10 次尝试（成功也计数）--
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function checkLoginRateLimit(ip: string): { limited: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    // 先计数再校验：避免并发请求在验证窗口期全部通过检查
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return { limited: false, retryAfterSec: 0 };
  }
  entry.count += 1;
  if (entry.count > LOGIN_MAX_ATTEMPTS) {
    return { limited: true, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { limited: false, retryAfterSec: 0 };
}

// 定期清理过期条目,避免 map 无限增长
const loginRateCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
}, 10 * 60 * 1000);
loginRateCleanupTimer.unref?.();

/** 登录：使用本地账号（默认 lumirec / admin） */
authRouter.post('/login', (req, res) => {
  const schema = z.object({
    username: z.string().trim().min(1, '请输入账号'),
    password: z.string().min(1, '请输入密码'),
  });
  try {
    const ip = req.ip || 'unknown';
    const rate = checkLoginRateLimit(ip);
    if (rate.limited) {
      res.status(429).json({
        ok: false,
        error: `登录尝试次数过多,请 ${Math.max(1, Math.ceil(rate.retryAfterSec / 60))} 分钟后再试`,
      } satisfies ApiResponse);
      return;
    }
    const { username, password } = parseOrThrow(schema, req.body);
    const result = login(username, password);
    res.json({
      ok: true,
      data: result,
      message: '登录成功',
    } satisfies ApiResponse);
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 400;
    const msg = e instanceof Error ? e.message : String(e);
    res.status(status).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});

authRouter.post('/logout', (req, res) => {
  const token = extractToken(req.headers.authorization);
  logout(token);
  res.json({ ok: true, message: '已退出登录' } satisfies ApiResponse);
});

/** 当前登录状态 */
authRouter.get('/status', (req, res) => {
  const token = extractToken(req.headers.authorization);
  if (!verifyToken(token)) {
    res.json({
      ok: true,
      data: { authenticated: false, username: null },
    } satisfies ApiResponse);
    return;
  }
  const state = getAuthState(token);
  res.json({
    ok: true,
    data: {
      authenticated: true,
      username: state?.username ?? null,
    },
  } satisfies ApiResponse);
});

/** 修改账号和/或密码（重置密码页面调用） */
authRouter.post('/change-credentials', (req, res) => {
  const token = extractToken(req.headers.authorization);
  if (!verifyToken(token)) {
    res.status(401).json({ ok: false, error: '未登录' } satisfies ApiResponse);
    return;
  }
  const schema = z.object({
    currentPassword: z.string().min(1, '请输入当前密码'),
    username: z.string().trim().min(1, '请输入账号').max(64, '账号长度不能超过 64 个字符'),
    password: z.string().max(128, '密码长度不能超过 128 个字符').optional(),
  });
  try {
    const { currentPassword, username, password } = parseOrThrow(schema, req.body);
    const result = changeCredentials(token, currentPassword, username, password);
    res.json({
      ok: true,
      data: result,
      message: '账号密码已更新',
    } satisfies ApiResponse);
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 400;
    const msg = e instanceof Error ? e.message : String(e);
    res.status(status).json({ ok: false, error: msg } satisfies ApiResponse);
  }
});
