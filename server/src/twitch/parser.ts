/**
 * 该平台 URL 解析器
 * 适配本项目的 LiveInfo / Streamer 接口
 */
import { getInfo, getStream, getInfoAndStream } from './stream.js';
import type { LiveInfo, RecordQuality } from '../types.js';

export class TwitchParser {
  readonly platform = 'twitch';
  readonly siteURL = 'https://www.twitch.tv/';
  static readonly matchPattern = /twitch\.tv/i;

  private cookie?: string;

  constructor(options?: { cookie?: string }) {
    this.cookie = options?.cookie;
  }

  matchURL(url: string): boolean {
    return /https?:\/\/(?:[\w-]+\.)?twitch\.tv\//i.test(url);
  }

  /**
   * 从 URL 提取频道名(login)
   * 支持 接口地址 以及 www/m 等子域与查询参数写法
   */
  extractLogin(url: string): string | null {
    const m = url.trim().match(/twitch\.tv\/([^/?#]+)/i);
    if (!m) return null;
    let login: string;
    try {
      login = decodeURIComponent(m[1]).trim();
    } catch {
      login = m[1].trim();
    }
    // 该平台频道名仅允许字母/数字/下划线, 长度 3-25
    if (!/^[A-Za-z0-9_]{3,25}$/.test(login)) return null;
    return login.toLowerCase();
  }

  /**
   * 从链接解析主播信息
   * 频道名(login)是该平台的稳定标识, 作为 userId / roomId 使用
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
    const login = this.extractLogin(url);
    if (!login) throw new Error('无法从链接解析出 Twitch 频道名');

    const info = await getInfo(login, {
      cookie: cookieStr ?? this.cookie,
      withAvatar: true,
    });

    return {
      userId: login,
      redId: null,
      name: info.owner,
      avatar: info.avatar,
      roomId: login,
      living: info.living,
      title: info.title,
    };
  }

  /** 获取频道信息(返回本项目的 LiveInfo 类型) */
  async getRoomInfo(login: string): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(login, {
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
   * @param login   频道名
   * @param _format 输出格式(该平台仅支持 HLS)
   * @param quality 期望画质 (OD/UHD/HD/SD/LD), 默认 OD
   */
  async getStreams(
    login: string,
    _format: Array<'flv' | 'hls'> = ['hls'],
    quality?: string | RecordQuality,
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: 'flv' | 'hls' }>;
    }>
  > {
    const stream = await getStream({
      login,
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
