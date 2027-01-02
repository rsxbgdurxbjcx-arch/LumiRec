/**
 * 该平台 URL 解析器
 * 适配本项目的 LiveInfo / Streamer 接口
 */
import { getInfo, getStream, getInfoAndStream } from './stream.js';
import type { LiveInfo, RecordQuality } from '../types.js';

export class ChzzkParser {
  readonly platform = 'chzzk';
  readonly siteURL = 'https://chzzk.naver.com/';
  static readonly matchPattern = /chzzk\.naver\.com/i;

  private cookie?: string;

  constructor(options?: { cookie?: string }) {
    this.cookie = options?.cookie;
  }

  matchURL(url: string): boolean {
    return /https?:\/\/(?:[\w-]+\.)?chzzk\.naver\.com\//i.test(url);
  }

  /**
   * 从 URL 提取频道 ID
   * 支持 接口地址 与 接口地址
   * 频道 ID 为 32 位十六进制字符串, 是该平台的稳定标识(不随开播变化)
   */
  extractChannelId(url: string): string | null {
    const m = url.trim().match(/chzzk\.naver\.com\/(?:live\/)?([^/?#]+)/i);
    if (!m) return null;
    let id: string;
    try {
      id = decodeURIComponent(m[1]).trim();
    } catch {
      id = m[1].trim();
    }
    if (!/^[0-9a-fA-F]{32}$/.test(id)) return null;
    return id.toLowerCase();
  }

  /**
   * 从链接解析主播信息
   * 频道 ID 作为 userId / roomId 使用, 显示名取频道名
   */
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
    const channelId = this.extractChannelId(url);
    if (!channelId) throw new Error('无法从链接解析出 CHZZK 频道 ID');

    const info = await getInfo(channelId, {
      cookie: cookieStr ?? this.cookie,
    });

    return {
      userId: channelId,
      redId: null,
      name: info.owner,
      avatar: info.avatar,
      roomId: channelId,
      living: info.living,
      title: info.title,
    };
  }

  /** 获取频道信息(返回本项目的 LiveInfo 类型) */
  async getRoomInfo(channelId: string): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(channelId, {
      cookie: this.cookie,
    });

    return {
      living: info.living,
      roomId: info.roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      cover: info.cover,
      m3u8Url: stream?.url,
    };
  }

  /**
   * 获取流地址
   * 该平台仅提供 HLS, 画质映射(OD 为带宽最高的源画质)
   *
   * @param channelId 频道 ID
   * @param _format   输出格式(该平台仅支持 HLS)
   * @param quality   期望画质 (OD/UHD/HD/SD/LD), 默认 OD
   */
  async getStreams(
    channelId: string,
    _format: Array<'flv' | 'hls'> = ['hls'],
    quality?: string | RecordQuality,
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: 'flv' | 'hls' }>;
    }>
  > {
    const stream = await getStream({
      channelId,
      quality: quality || 'OD',
      cookie: this.cookie,
    });

    return [
      {
        name: '自动',
        streams: [{ url: stream.url, quality: stream.name, format: 'hls' }],
      },
    ];
  }
}
