/**
 * 该平台 URL 解析器
 * 适配本项目的 LiveInfo / Streamer 接口
 */
import { getInfo, getInfoAndStream, getStream } from './stream.js';
import type { LiveInfo, RecordQuality } from '../types.js';

export class TikTokParser {
  readonly platform = 'tiktok';
  readonly siteURL = 'https://www.tiktok.com/';
  static readonly matchPattern = /tiktok\.com/i;

  private cookie?: string;

  constructor(options?: { cookie?: string }) {
    this.cookie = options?.cookie;
  }

  matchURL(url: string): boolean {
    return /https?:\/\/(?:[\w-]+\.)?tiktok\.com\//i.test(url);
  }

  /**
   * 从 URL 提取该平台用户名(uniqueId)
   * 支持:
   * - 接口地址
   * - 接口地址
   * - 纯用户名(可带 @)
   */
  extractUid(url: string): string | null {
    const raw = url.trim();
    const m = raw.match(/tiktok\.com\/@([^/?#]+)/i);
    if (m) {
      try {
        return decodeURIComponent(m[1]).replace(/^@/, '');
      } catch {
        return m[1].replace(/^@/, '');
      }
    }
    const plain = raw.replace(/^@/, '');
    if (/^[\w.-]{2,}$/.test(plain) && !plain.includes('.')) return plain;
    return null;
  }

  /** 从链接解析主播信息 */
  async resolveFromProfileUrl(
    url: string,
    cookieStr?: string,
  ): Promise<{
    userId: string;
    redId: string | null;
    name: string;
    avatar: string;
    roomId: string | null;
    living: boolean;
    title: string;
  }> {
    const uid = this.extractUid(url);
    if (!uid) throw new Error('无法从链接解析出 TikTok 用户名');

    const info = await getInfo(uid, { cookie: cookieStr ?? this.cookie });

    return {
      userId: info.userId,
      redId: null,
      name: info.owner || info.userId,
      avatar: info.avatar,
      roomId: info.roomId,
      living: info.living,
      title: info.title,
    };
  }

  /**
   * 获取主播/直播间信息(返回本项目的 LiveInfo 类型)
   * 一次页面请求同时解析拉流地址, 避免监控轮询对该平台重复请求
   */
  async getRoomInfo(
    roomId: string,
    quality?: string | RecordQuality,
  ): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(roomId, {
      quality: quality ? String(quality) : undefined,
      cookie: this.cookie,
    });

    return {
      living: info.living,
      roomId: info.roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      cover: info.cover,
      flvUrl: stream?.format === 'flv' ? stream.url : undefined,
      m3u8Url: stream?.format === 'hls' ? stream.url : undefined,
    };
  }

  /**
   * 获取流地址
   * 该平台优先使用 HLS(m3u8), 缺失时退回 FLV
   *
   * @param roomId  主播 uniqueId
   * @param _format 期望格式(实际由该平台返回的档位决定)
   * @param quality 期望画质 (OD/UHD/HD/SD/LD), 默认 OD
   */
  async getStreams(
    roomId: string,
    _format: Array<'flv' | 'hls'> = ['hls', 'flv'],
    quality?: string | RecordQuality,
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: 'flv' | 'hls' }>;
    }>
  > {
    const stream = await getStream({
      uniqueId: roomId,
      quality: quality ? String(quality) : 'OD',
      cookie: this.cookie,
    });

    return [
      {
        name: '自动',
        streams: [
          { url: stream.url, quality: stream.name, format: stream.format },
        ],
      },
    ];
  }
}
