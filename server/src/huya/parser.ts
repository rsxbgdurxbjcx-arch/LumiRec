/**
 * 虎牙 URL 解析器
 * 适配 LumiRec 的 LiveInfo / Streamer 接口
 */
import { resolveRoomId } from './api.js';
import {
  HUYA_QUALITY_MAX_RATIO,
  getInfo,
  getInfoAndStream,
  getStream,
} from './stream.js';
import type { LiveInfo, RecordQuality } from '../types.js';

export class HuyaParser {
  readonly platform = 'huya';
  readonly siteURL = 'https://www.huya.com/';
  static readonly matchPattern = /huya\.com/;

  matchURL(url: string): boolean {
    return (
      /https?:\/\/(?:(?:www|m)\.)?huya\.com\//.test(url) ||
      HuyaParser.matchPattern.test(url)
    );
  }

  /**
   * 从链接解析主播信息
   * 支持 平台域名/{房间号或别名}
   */
  async resolveFromProfileUrl(url: string): Promise<{
    userId: string;
    redId: string | null;
    name: string;
    avatar: string;
    roomId: string | null;
    living: boolean;
    title: string;
  }> {
    const roomId = await resolveRoomId(url);

    // 房间不存在 / 无法访问时直接抛错(与该平台、该平台、该平台一致),
    // 避免随意填写房间号也能添加主播
    const info = await getInfo(roomId);

    return {
      userId: roomId,
      redId: null,
      name: info.owner || roomId,
      avatar: info.avatar,
      // 真实房间号是稳定标识, 离线时也保留
      roomId,
      living: info.living,
      title: info.title,
    };
  }

  /** 获取房间信息 (在播时附带拉流地址, 供快照与开录使用) */
  async getRoomInfo(roomId: string): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(roomId);
    return {
      living: info.living,
      roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      cover: info.cover,
      flvUrl: stream?.url,
    };
  }

  /**
   * 获取流地址
   * 画质按码率上限映射 (OD=原画不限)
   */
  async getStreams(
    roomId: string,
    _format: Array<'flv' | 'hls'> = ['flv', 'hls'],
    quality?: string | RecordQuality,
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: 'flv' | 'hls' }>;
    }>
  > {
    const maxRatio = HUYA_QUALITY_MAX_RATIO[String(quality || 'OD')] ?? 0;
    const stream = await getStream(roomId, maxRatio);
    return [
      {
        name: '自动',
        streams: [{ url: stream.url, quality: 'OD', format: 'flv' }],
      },
    ];
  }
}
