/**
 * 该平台直播 API 层
 *
 * 1. 直播状态 + 流地址:
 *    POST 接口地址 (form: room_slug={username})
 *    → { success, url, room_status, hidden_message }
 *    - url 为 LL-HLS master(llhls.m3u8), 含多档变体; 交给 ffmpeg 会自动选用
 *      最高码率变体(并合并 master 中独立声明的音频轨)。
 *    - room_status: public(公开秀, 可录制) / private / group / away / hidden /
 *      password / offline / notconnected。
 * 2. 房间元数据(标题/观众数/缩略图):
 *    GET 接口地址
 *    (参考实现 用 /api/chatvideocontext/{username}/ 获取 room_title, 但该端点在
 *     部分机房 IP 会返回 403 age-gate-required, 故改用房间列表接口按用户名匹配)
 *
 * 关键约束: get_edge_hls_url_ajax 返回的 url 内 token 为一次性 —— 对同一 URL
 * 二次请求返回 403; 但 master 内部的变体/分片地址(session)在持续拉流期间可复用。
 * 因此录制应直接使用该 url(ffmpeg 只请求一次 master); 切片/重连时需重新调用本接口。
 */
import { fetch as undiciFetch } from 'undici';
import type { ChaturbateEdgeResponse, ChaturbateRoomMeta } from './types.js';
import { sleep } from '../utils.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const EDGE_API = 'https://chaturbate.com/get_edge_hls_url_ajax/';
const ROOMLIST_API = 'https://chaturbate.com/api/ts/roomlist/room-list/';

/** 需要退避重试的瞬时状态码 (429 = 限流, 5xx = 服务端抖动) */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

function roomReferer(username: string): string {
  return `https://chaturbate.com/${encodeURIComponent(username)}/`;
}

/** 带退避重试的请求:对网络错误与瞬时状态码重试,最后一次响应原样返回 */
async function doFetch(
  url: string,
  init: RequestInit & { timeout?: number },
): Promise<Response> {
  const timeout = init.timeout ?? 20000;
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const resp = await undiciFetch(url, {
        ...init,
        signal: controller.signal,
      } as never) as unknown as Response;
      if (!RETRYABLE_STATUS.has(resp.status) || attempt >= MAX_ATTEMPTS) {
        return resp;
      }
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS) throw e;
    } finally {
      clearTimeout(timer);
    }
    await sleep(Math.min(3000, 800 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 400));
  }
}

/**
 * 查询房间直播状态并获取 LL-HLS master 地址。
 * 未在播时 url 为空串, 状态见 roomStatus。
 */
export async function fetchEdgeStream(username: string): Promise<ChaturbateEdgeResponse> {
  const body = new URLSearchParams({ room_slug: username }).toString();
  const resp = await doFetch(EDGE_API, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: roomReferer(username),
      Origin: 'https://chaturbate.com',
    },
    body,
  });
  if (!resp.ok) {
    throw new Error(`Chaturbate 状态接口返回 HTTP ${resp.status}`);
  }
  const json = (await resp.json()) as Record<string, unknown>;
  return {
    success: json.success === true,
    url: typeof json.url === 'string' ? json.url : '',
    roomStatus: typeof json.room_status === 'string' ? json.room_status : '',
    hiddenMessage: typeof json.hidden_message === 'string' ? json.hidden_message : '',
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 按用户名在房间列表中匹配并提取元数据;未找到或请求失败时返回 null(不抛错) */
export async function fetchRoomMeta(username: string): Promise<ChaturbateRoomMeta | null> {
  const url = `${ROOMLIST_API}?limit=20&offset=0&keywords=${encodeURIComponent(username)}`;
  let resp: Response;
  try {
    resp = await doFetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: 'https://chaturbate.com/',
      },
    });
  } catch {
    return null;
  }
  if (!resp.ok) return null;
  let json: Record<string, unknown>;
  try {
    json = (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
  const rooms = Array.isArray(json.rooms) ? (json.rooms as Array<Record<string, unknown>>) : [];
  const room = rooms.find(
    (r) => text(r.username).toLowerCase() === username.toLowerCase(),
  );
  if (!room) return null;
  let thumbnail = text(room.img) || text(room.thumbnail) || text(room.thumbnail_url);
  if (thumbnail.startsWith('//')) thumbnail = `https:${thumbnail}`;
  return {
    title: text(room.room_subject) || text(room.subject),
    viewers: Number(room.num_users ?? room.viewers ?? 0) || 0,
    thumbnail,
    gender: text(room.gender),
  };
}

/** 元数据缓存:房间列表接口与状态接口共享 IP 限流,30 秒内不重复请求 */
const metaCache = new Map<string, { data: ChaturbateRoomMeta | null; ts: number }>();
const META_TTL_MS = 30000;

/** 带 TTL 缓存的元数据查询(失败/未找到同样缓存,避免限流期间反复请求) */
export async function fetchRoomMetaCached(
  username: string,
): Promise<ChaturbateRoomMeta | null> {
  const key = username.toLowerCase();
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.ts < META_TTL_MS) return hit.data;
  const data = await fetchRoomMeta(username);
  metaCache.set(key, { data, ts: Date.now() });
  return data;
}

/** 无元数据时的静态缩略图地址(使用服务器可访问的该平台 CDN 主机) */
export function staticThumbnail(username: string): string {
  return `https://thumb.live.mmcdn.com/riw/${encodeURIComponent(username)}.jpg`;
}

/** 将 room_status 转为中文描述 */
export function statusText(status: string): string {
  switch (status) {
    case 'public':
      return '公开秀';
    case 'private':
      return '私密秀';
    case 'group':
      return '群组秀';
    case 'away':
      return '离开';
    case 'hidden':
      return '隐藏';
    case 'password':
      return '密码保护';
    case 'notconnected':
      return '未连接';
    case 'offline':
      return '离线';
    default:
      return status || '离线';
  }
}
