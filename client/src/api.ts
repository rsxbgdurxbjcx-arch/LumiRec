import { sanitizeMessage } from './format';
import { localizeServerMessage, t } from './locale';
import type {
  ApiResponse,
  RecordingFile,
  Settings,
  Streamer,
  StreamerExportFile,
  StreamerImportResult,
  PostProcessJob,
  PostProcessConfig,
  Platform,
  RecordQuality,
  BotServerStatus,
  RcloneStatus,
  PandaliveLoginState,
  SoopLoginState,
  DiskAlertState,
  DiskSpace,
} from './types';

const TOKEN_KEY = 'lumirec_auth_token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

/**
 * 把服务端返回的错误内容统一转成可读文案。
 * 服务端正常给字符串；但校验失败等情况下可能给出 zod issues 这类数组/对象，
 * 甚至它们的 JSON 字符串，直接显示会让用户看到一坨 JSON。
 */
function humanizeError(raw: unknown, fallback: string): string {
  return sanitizeMessage(localizeServerMessage(humanizeErrorRaw(raw, fallback)));
}

function humanizeErrorRaw(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return fallback;
    if (s[0] === '[' || s[0] === '{') {
      try {
        const parsed = JSON.parse(s) as unknown;
        const m = issueMessages(parsed);
        if (m) return m;
      } catch { /* 不是 JSON，按普通文案处理 */ }
    }
    return s;
  }
  return issueMessages(raw) || fallback;
}

/** 从 zod issues（数组）或 { message } 对象里取可读文案 */
function issueMessages(v: unknown): string | null {
  const one = (x: unknown): string => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object' && 'message' in x) return String((x as { message: unknown }).message);
    return '';
  };
  const list = (Array.isArray(v) ? v : [v]).map(one).filter(Boolean);
  return list.length ? [...new Set(list)].join(t('common.listSeparator')) : null;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(url, { ...init, headers });
  } catch (e) {
    throw new Error(t('api.networkError', { message: (e as Error).message }));
  }

  // 401 → 清除 token，跳转登录
  if (res.status === 401) {
    clearToken();
    if (window.location.pathname !== '/login') {
      window.location.href = '/login';
    }
    let msg = t('api.sessionExpired');
    try {
      const body = (await res.clone().json()) as ApiResponse;
      msg = humanizeError(body?.error || body?.message, msg);
    } catch { /* ignore */ }
    throw new Error(msg);
  }

  let data: ApiResponse<T>;
  try {
    data = (await res.json()) as ApiResponse<T>;
  } catch {
    throw new Error(t('api.invalidResponse', { status: res.status }));
  }

  if (!res.ok || data.ok === false) {
    throw new Error(humanizeError(data.error || data.message, `HTTP ${res.status}`));
  }
  return data.data as T;
}

/** 下载主播导出文件（需带 Bearer Token，不能直接用 <a href>） */
export async function exportStreamersFile(): Promise<{ blob: Blob; filename: string }> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch('/api/streamers/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch (e) {
    throw new Error(t('api.networkError', { message: (e as Error).message }));
  }

  if (res.status === 401) {
    clearToken();
    if (window.location.pathname !== '/login') window.location.href = '/login';
    throw new Error(t('api.sessionExpired'));
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as ApiResponse;
      msg = humanizeError(body?.error || body?.message, msg);
    } catch {
      // 非 JSON 错误响应，保留 HTTP 状态
    }
    throw new Error(msg);
  }

  const disposition = res.headers.get('Content-Disposition') || '';
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  return {
    blob: await res.blob(),
    filename: match?.[1] || 'lumirec-streamers.json',
  };
}

export const api = {
  // -- 认证 --（本地账号）
  login: (username: string, password: string) =>
    request<{ token: string; username: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => request<unknown>('/api/auth/logout', { method: 'POST' }),
  authStatus: () =>
    request<{
      authenticated: boolean;
      username: string | null;
    }>('/api/auth/status'),
  changeCredentials: (body: { currentPassword: string; username: string; password?: string }) =>
    request<{ username: string }>('/api/auth/change-credentials', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // -- 系统 --
  restartMonitor: () => request<unknown>('/api/system/monitor/restart', { method: 'POST' }),
  soopLoginState: () => request<SoopLoginState>('/api/system/soop-login'),
  pandaliveLoginState: () => request<PandaliveLoginState>('/api/system/pandalive-login'),
  diskAlertState: () => request<DiskAlertState>('/api/system/disk-alert'),
  diskSpace: () => request<DiskSpace | null>('/api/system/disk-space'),

  // -- 主播 --
  listStreamers: () => request<Streamer[]>('/api/streamers'),
  getStreamer: (id: string) => request<Streamer>(`/api/streamers/${id}`),
  createStreamer: (body: {
    profileUrl: string;
    name?: string;
    platform?: Platform;
    enabled?: boolean;
    downloader?: string;
    redId?: string | null;
    roomId?: string | null;
    recordQuality?: RecordQuality;
    recordDanmaku?: boolean;
  }) => request<Streamer>('/api/streamers', { method: 'POST', body: JSON.stringify(body) }),
  importStreamers: (body: StreamerExportFile) =>
    request<StreamerImportResult>('/api/streamers/import', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateStreamer: (id: string, body: Record<string, unknown>) =>
    request<Streamer>(`/api/streamers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteStreamer: (id: string) => request<unknown>(`/api/streamers/${id}`, { method: 'DELETE' }),
  batchDeleteStreamers: (ids: string[]) =>
    request<Streamer[]>('/api/streamers/batch/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  batchStopStreamers: (ids: string[]) =>
    request<Streamer[]>('/api/streamers/batch/stop', { method: 'POST', body: JSON.stringify({ ids }) }),
  batchRestartStreamers: (ids: string[]) =>
    request<Streamer[]>('/api/streamers/batch/restart', { method: 'POST', body: JSON.stringify({ ids }) }),
  checkStreamer: (id: string) => request<Streamer>(`/api/streamers/${id}/check`, { method: 'POST' }),
  stopStreamer: (id: string) => request<{ stopped: boolean }>(`/api/streamers/${id}/stop`, { method: 'POST' }),
  startStreamer: (id: string) => request<Streamer>(`/api/streamers/${id}/start`, { method: 'POST' }),

  // -- 文件 --
  listFiles: () => request<RecordingFile[]>('/api/files'),
  deleteFile: (id: string) => request<unknown>(`/api/files/${id}`, { method: 'DELETE' }),
  batchDeleteFiles: (ids: string[]) =>
    request<RecordingFile[]>('/api/files/batch/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  /** move 模式上传完成后记录会被删除,返回 null */
  uploadFile: (id: string) => request<RecordingFile | null>(`/api/files/${id}/upload`, { method: 'POST' }),
  /** 实时获取录制中文件的真实大小 { fileId: bytes } */
  getRecordingFileSizes: () => request<Record<string, number>>('/api/files/sizes'),
  syncFiles: () => request<RecordingFile[]>('/api/files/sync', { method: 'POST' }),
  deleteUploadedFiles: () => request<RecordingFile[]>('/api/files/uploaded/batch', { method: 'DELETE' }),

  // -- 后处理 --
  getPostConfig: () => request<PostProcessConfig>('/api/postprocess/config'),
  savePostConfig: (body: Record<string, unknown>) =>
    request<Record<string, unknown>>('/api/postprocess/config', { method: 'PUT', body: JSON.stringify(body) }),
  listJobs: () => request<PostProcessJob[]>('/api/postprocess/jobs'),
  getJob: (id: string) =>
    request<PostProcessJob>(`/api/postprocess/jobs/${encodeURIComponent(id)}`),
  clearJobs: () => request<unknown>('/api/postprocess/jobs', { method: 'DELETE' }),
  runPost: (fileId: string) => request<unknown>(`/api/postprocess/run/${fileId}`, { method: 'POST' }),

  // -- rclone 网盘配置(账号密码自动生成 rclone.conf) --
  getRcloneStatus: (force = false) =>
    request<RcloneStatus>(`/api/postprocess/rclone/status${force ? '?force=1' : ''}`),
  connectRclone: (body: { provider: string; account: string; password: string }) =>
    request<{ provider: string; providerLabel: string; remote: string }>(
      '/api/postprocess/rclone/connect',
      { method: 'POST', body: JSON.stringify(body) },
    ),

  // -- Local Bot API Server 管理 --
  getBotServerStatus: () => request<BotServerStatus>('/api/postprocess/bot-server/status'),
  startBotServer: () => request<BotServerStatus>('/api/postprocess/bot-server/start', { method: 'POST' }),
  stopBotServer: () => request<BotServerStatus>('/api/postprocess/bot-server/stop', { method: 'POST' }),

  // -- 设置 --
  getSettings: () => request<Settings>('/api/settings'),
  saveSettings: (body: Partial<Settings>) =>
    request<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(body) }),
  resetSettings: () => request<Settings>('/api/settings/reset', { method: 'POST' }),
};

export function mediaUrl(relativePath: string) {
  const base = `/media/${String(relativePath).split('/').map(encodeURIComponent).join('/')}`;
  // 媒体路由已要求鉴权:<video> 无法携带 header,统一附带 ?token=
  const token = getToken();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/** 构建主播头像代理 URL（带 token 认证，用于 <img> 标签；该平台头像 CDN 国内直连被屏蔽） */
export function avatarUrl(streamerId: string): string {
  const token = getToken();
  const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';
  return `/api/streamers/${streamerId}/avatar${tokenParam}`;
}

/** 构建主播直播画面快照 URL（带 token 认证，用于 <img> 标签） */
export function snapshotUrl(streamerId: string, t: number): string {
  const token = getToken();
  const tokenParam = token ? `&token=${encodeURIComponent(token)}` : '';
  return `/api/streamers/${streamerId}/snapshot?t=${t}${tokenParam}`;
}

/** 构建录制中文件的实时预览 URL（直播流转封装,带 token 认证,用于 <video> 标签） */
export function liveUrl(fileId: string): string {
  const token = getToken();
  const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';
  return `/api/files/${fileId}/live${tokenParam}`;
}
