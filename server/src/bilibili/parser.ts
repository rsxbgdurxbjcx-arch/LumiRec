/**
 * B 站 URL 解析器
 */
import { getRoomIdByUid, resolveShortURL } from "./api.js";
import { getInfo, getStream } from "./stream.js";
import type { LiveInfo } from "../types.js";

export class BilibiliParser {
  readonly platform = "bilibili";
  readonly siteURL = "https://live.bilibili.com/";
  static readonly matchPattern = /bilibili\.com|live\.bilibili/;

  private cookie?: string;

  constructor(options?: { cookie?: string }) {
    this.cookie = options?.cookie;
  }

  matchURL(url: string): boolean {
    return (
      /https?:\/\/(?:.*?\.)?bilibili\.com\//.test(url) ||
      /https?:\/\/live\.bilibili\.com\//.test(url) ||
      /https?:\/\/b23\.tv\//.test(url) ||
      BilibiliParser.matchPattern.test(url)
    );
  }

  /** 从 URL 提取直播间号（live.bilibili.com/{roomId}、/h5/{roomId}、/blanc/{roomId}） */
  extractRoomId(url: string): string | null {
    url = url.trim();
    const m = url.match(/live\.bilibili\.com\/(?:(?:h5|blanc)\/)?(\d+)/);
    if (m) return m[1];
    return null;
  }

  /** 从 space.bilibili.com/{uid}/live 提取用户 UID */
  extractUid(url: string): string | null {
    const m = url.trim().match(/space\.bilibili\.com\/(\d+)/);
    return m ? m[1] : null;
  }

  /**
   * 从链接解析主播信息
   * 支持 live.bilibili.com/{roomId} 和 space.bilibili.com/{uid}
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
    const cookie = cookieStr ?? this.cookie;
    if (/https?:\/\/b23\.tv\//.test(url)) {
      url = await resolveShortURL(url);
    }

    let roomId = this.extractRoomId(url);
    if (!roomId) {
      const uid = this.extractUid(url);
      if (!uid) throw new Error("无法从链接解析出B站房间号");
      roomId = await getRoomIdByUid(uid, { cookie });
    }

    const info = await getInfo(roomId, { cookie }).catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith("B 站接口错误") || /不存在|无法访问/.test(msg)) {
        throw new Error(`哔哩哔哩 直播间不存在或无法访问: ${roomId}`);
      }
      throw e;
    });

    return {
      userId: info.uid || roomId,
      redId: null,
      name: info.owner || "未知主播",
      avatar: info.avatar,
      roomId: info.roomId,
      living: info.living,
      title: info.title,
    };
  }

  /** 获取房间信息（返回本项目的 LiveInfo，在播时附带流地址供快照使用） */
  async getRoomInfo(roomId: string): Promise<LiveInfo> {
    const info = await getInfo(roomId, { cookie: this.cookie });

    let flvUrl: string | undefined;
    let m3u8Url: string | undefined;
    if (info.living) {
      try {
        const stream = await getStream({ channelId: info.roomId, cookie: this.cookie });
        if (stream.format === "flv") flvUrl = stream.url;
        else m3u8Url = stream.url;
      } catch {
        // 取流失败不影响状态检测
      }
    }

    return {
      living: info.living,
      roomId: info.roomId,
      title: info.title,
      owner: info.owner,
      avatar: info.avatar,
      cover: info.cover,
      flvUrl,
      m3u8Url,
    };
  }

  /**
   * 获取流地址（最高档位：FLV 优先，无 FLV 回退 HLS）
   */
  async getStreams(
    roomId: string,
    _format: Array<"flv" | "hls"> = ["flv", "hls"],
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: "flv" | "hls" }>;
    }>
  > {
    const stream = await getStream({ channelId: roomId, cookie: this.cookie });
    return [
      {
        name: "自动",
        streams: [{ url: stream.url, quality: stream.quality, format: stream.format }],
      },
    ];
  }
}
