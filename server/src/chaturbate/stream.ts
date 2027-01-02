/**
 * 该平台直播流解析逻辑
 *
 * 流程:
 * 1. get_edge_hls_url_ajax 获取 room_status 与 LL-HLS master 地址
 * 2. status == public 视为在播且可录制(其余为私密/群组/离开/隐藏等, 不可录制)
 * 3. master 地址直接作为录制流地址: ffmpeg 会自动选用最高码率变体 + 独立音频轨
 */
import {
  fetchEdgeStream,
  fetchRoomMetaCached,
  staticThumbnail,
  statusText,
} from './api.js';
import type { ChaturbateEdgeResponse } from './types.js';

export interface ChaturbateGetInfoResult {
  living: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  userId: string;
  status: string;
  isRecordable: boolean;
}

export interface ChaturbateStreamResult {
  url: string;
  name: string;
  quality: string;
  bitrate: number;
}

/** 在线状态(公开/私密/群组/离开/隐藏/密码房),离线或未连接不在线 */
const ONLINE_STATUSES = new Set(['public', 'private', 'group', 'away', 'hidden', 'password']);

function isLiveStatus(status: string): boolean {
  return ONLINE_STATUSES.has(status);
}

/** 仅 public(公开秀)可录制 */
function isRecordableStatus(status: string): boolean {
  return status === 'public';
}

/** 由状态接口响应构造房间信息(必要时补充房间列表元数据) */
async function buildInfo(
  username: string,
  edge: ChaturbateEdgeResponse,
): Promise<ChaturbateGetInfoResult> {
  const status = edge.roomStatus || 'offline';
  const living = isLiveStatus(status);
  const meta = living ? await fetchRoomMetaCached(username) : null;
  return {
    living,
    owner: username,
    // 有房间标题时用标题, 否则回退状态描述(与该平台一致)
    title: meta?.title || statusText(status),
    roomId: username,
    avatar: meta?.thumbnail || staticThumbnail(username),
    cover: '',
    userId: username,
    status,
    isRecordable: living && isRecordableStatus(status),
  };
}

/** 获取该平台直播间完整信息 */
export async function getInfo(username: string): Promise<ChaturbateGetInfoResult> {
  const edge = await fetchEdgeStream(username);
  return buildInfo(username, edge);
}

/**
 * 获取流地址(对外主入口)
 * 返回 LL-HLS master 地址;ffmpeg 默认选用其中最高码率变体(含音频)
 */
export async function getStream(opts: {
  username: string;
  quality?: string;
}): Promise<ChaturbateStreamResult> {
  const edge = await fetchEdgeStream(opts.username);
  if (!edge.url) {
    throw new Error(
      `Chaturbate 主播 ${opts.username} 未开播(${statusText(edge.roomStatus)})`,
    );
  }
  return {
    url: edge.url,
    name: '原画',
    quality: opts.quality || 'OD',
    bitrate: 0,
  };
}

/** 一次性获取直播信息与流地址(共享同一次状态接口请求) */
export async function getInfoAndStream(
  username: string,
  opts: { quality?: string } = {},
): Promise<{ info: ChaturbateGetInfoResult; stream: ChaturbateStreamResult | null }> {
  const edge = await fetchEdgeStream(username);
  const info = await buildInfo(username, edge);
  const stream: ChaturbateStreamResult | null = info.isRecordable && edge.url
    ? { url: edge.url, name: '原画', quality: opts.quality || 'OD', bitrate: 0 }
    : null;
  return { info, stream };
}

/** 获取该平台用户直播状态 */
export async function getUserLiveStatus(
  username: string,
): Promise<{ name: string; living: boolean; userId: string }> {
  const info = await getInfo(username);
  return { name: info.owner, living: info.living, userId: info.userId };
}
