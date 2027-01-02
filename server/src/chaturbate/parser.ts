/**
 * 该平台 URL 解析器
 * 适配LumiRec的 LiveInfo / Streamer 接口
 */
import { getInfo, getStream, getInfoAndStream } from './stream.js';
import { fetchEdgeStream, statusText } from './api.js';
import type { LiveInfo, RecordQuality } from '../types.js';

/** 非主播名的保留路径段 */
const RESERVED_SEGMENTS = new Set([
  'api', 'auth', 'login', 'signup', 'logout', 'register', 'follow', 'unfollow',
  'tags', 'tag', 'girls', 'boys', 'couples', 'trans', 'vr', 'apps', 'ads',
  'search', 'affiliate', 'content', 'settings', 'account', 'upgrade',
]);

export class ChaturbateParser {
  readonly platform = 'chaturbate';
  readonly siteURL = 'https://chaturbate.com/';
  static readonly matchPattern = /chaturbate\.(?:com|eu|global)/;

  matchURL(url: string): boolean {
    return (
      /https?:\/\/(?:.*?\.)?chaturbate\.(?:com|eu|global)\//.test(url) ||
      ChaturbateParser.matchPattern.test(url)
    );
  }

  /**
   * 从 URL 提取该平台主播用户名
   * 支持的 URL 格式:
   * - 接口地址   → 主播主页/直播间
   * - 接口地址
   */
  extractUsername(url: string): string | null {
    const m = url.trim().match(/chaturbate\.(?:com|eu|global)\/([^/?#]+)/i);
    if (!m) return null;
    const seg = decodeURIComponent(m[1]).trim();
    if (!seg || RESERVED_SEGMENTS.has(seg.toLowerCase())) return null;
    return seg;
  }

  /** 从链接解析主播信息 */
  async resolveFromProfileUrl(url: string): Promise<{
    userId: string;
    redId: string | null;
    name: string;
    avatar: string;
    roomId: string | null;
    living: boolean;
    title: string;
  }> {
    const username = this.extractUsername(url);
    if (!username) throw new Error('无法从链接解析出 Chaturbate 主播用户名');

    try {
      const info = await getInfo(username);
      return {
        userId: username,
        redId: null,
        name: username,
        avatar: info.avatar,
        roomId: username,
        living: info.living,
        title: info.title || '',
      };
    } catch {
      // 状态接口失败时返回基础信息, 由后续监控轮询重试
      return {
        userId: username,
        redId: null,
        name: username,
        avatar: '',
        roomId: username,
        living: false,
        title: '',
      };
    }
  }

  /** 获取房间信息 (返回LumiRec的 LiveInfo 类型) */
  async getRoomInfo(username: string): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(username);
    return {
      living: info.living,
      roomId: info.roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      cover: info.cover,
      m3u8Url: stream?.url,
      recordable: info.isRecordable,
      roomStatus: statusText(info.status),
    };
  }

  /**
   * 获取流地址
   * 该平台为单条 LL-HLS master(内部自动选最高码率), 仅支持 HLS
   *
   * @param username 主播用户名
   * @param _format  输出格式 (该平台仅支持 HLS)
   * @param quality  期望画质 (该平台恒定取最高码率, 该参数仅用于展示)
   */
  async getStreams(
    username: string,
    _format: Array<'flv' | 'hls'> = ['hls'],
    quality?: string | RecordQuality,
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: 'flv' | 'hls' }>;
    }>
  > {
    const stream = await getStream({ username, quality: quality || 'OD' });
    return [
      {
        name: '自动',
        streams: [{ url: stream.url, quality: stream.name, format: 'hls' }],
      },
    ];
  }
}

export { getInfo, getStream, getInfoAndStream, fetchEdgeStream };
