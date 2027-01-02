import { getRoomInfo as apiGetRoomInfo, resolveShortURL, parseUser, setProxy } from "./api.js";
import type { StreamInfo } from "./types.js";
import type { LiveInfo } from "../types.js";

/**
 * 画质档位优先级。
 *
 * 抖音的 origin 经常是真正的 1080p/原画，但 qualities.v_bit_rate 可能
 * 低于 hd（例如 origin 5.47Mbps、hd 6.0Mbps），此时不能按码率把原画降级。
 * 档位优先，码率只在同档位/未知档位之间决胜。
 */
const QUALITY_PRIORITY = ["origin", "real_origin", "uhd", "hd", "sd", "ld", "md"];

/** 档位排序权重（越小越优先;未知档位排最后） */
function qualityRank(q: string): number {
  const i = QUALITY_PRIORITY.indexOf(q);
  return i === -1 ? QUALITY_PRIORITY.length : i;
}

function resolutionPixels(stream: StreamInfo): number {
  const width = Number(stream.width) || 0;
  const height = Number(stream.height) || 0;
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * 选择最高画质的流。
 *
 * 1. 优先保留可解码的非 ByteVC1 视频流；
 * 2. 已知分辨率不同的流，优先更高像素（避免 hd 标称码率更高但只有 720p）；
 * 3. origin > real_origin > uhd > hd > sd > ld > md，原画永远优先于降级档；
 * 4. 同档位再按 sdk_params.vbitrate 降序；
 * 5. ByteVC1 全部兜底时不再按档位丢弃，取码率最高者。
 *
 * 关键：不要用 qualities.v_bit_rate 直接把 origin 降级到 hd。抖音原画
 * 的 v_bit_rate 元数据可能低于 hd，但实际输出仍是 1080p/更高分辨率。
 */
export function selectBestStream(streams: StreamInfo[]): StreamInfo | undefined {
  const hasUrl = (s: StreamInfo): boolean => Boolean(s.flv || s.hls);

  const compare = (a: StreamInfo, b: StreamInfo): number => {
    const aPixels = resolutionPixels(a);
    const bPixels = resolutionPixels(b);
    // 两边都有分辨率时，分辨率是最高优先级的硬指标。
    if (aPixels > 0 && bPixels > 0 && aPixels !== bPixels) return bPixels - aPixels;
    const rank = qualityRank(a.quality) - qualityRank(b.quality);
    if (rank !== 0) return rank;
    if (aPixels !== bPixels) return bPixels - aPixels;
    return (b.bitRate ?? 0) - (a.bitRate ?? 0);
  };

  const usable = streams.filter(
    (s) => s.quality !== "ao" && hasUrl(s) && s.codec !== "bytevc1",
  );
  if (usable.length > 0) return [...usable].sort(compare)[0];

  // 兜底:所有流均为 ByteVC1(或仅音频)时,取其中码率最高者
  const any = streams.filter((s) => s.quality !== "ao" && hasUrl(s));
  if (any.length > 0) {
    return [...any].sort(
      (a, b) => (b.bitRate ?? 0) - (a.bitRate ?? 0) || qualityRank(a.quality) - qualityRank(b.quality),
    )[0];
  }
  return streams.find(hasUrl);
}

/**
 * 监控检查（getRoomInfo）的请求超时。
 * 抖音检查就是单个 webcast 接口请求，放宽到 60s 以容忍偶发慢响应，
 * 避免把网络抖动当成「解析失败」。
 */
const CHECK_TIMEOUT_MS = 60000;

export class DouyinParser {
  readonly platform = "douyin";
  readonly siteURL = "https://live.douyin.com/";
  static readonly matchPattern = /douyin\.com/;

  private cookie?: string;

  constructor(options?: { cookie?: string; proxy?: string }) {
    this.cookie = options?.cookie;
    if (options?.proxy) {
      setProxy(options.proxy);
    }
  }

  matchURL(url: string): boolean {
    return (
      /https?:\/\/(live|v|www)\.douyin\.com\//.test(url) ||
      DouyinParser.matchPattern.test(url)
    );
  }

  /**
   * 解析 URL，返回 roomId(webRid) 和 userId(sec_uid)
   *
   * 支持的 URL 格式：
   * - 平台域名/{webRid}  → roomId, kind='live'
   * - 平台域名/xxx          → 需网络请求解析，返回 roomId, kind='live'
   * - 平台域名/user/{secUid} → userId, kind='profile'
   */
  async extractUrl(url: string): Promise<{
    roomId: string | null;
    userId: string | null;
    kind: "live" | "profile" | "unknown";
  }> {
    url = url.trim();

    // 短链接：需要网络请求解析得到 webRid
    if (/v\.douyin\.com/.test(url)) {
      try {
        const webRid = await resolveShortURL(url);
        return { roomId: webRid, userId: null, kind: "live" };
      } catch {
        return { roomId: null, userId: null, kind: "unknown" };
      }
    }

    if (!/douyin\.com/.test(url)) {
      throw new Error(`不支持的 URL: ${url}`);
    }

    const urlObj = new URL(url);
    const parts = urlObj.pathname.split("/").filter(Boolean);

    // live.douyin.com/{webRid}
    if (urlObj.hostname === "live.douyin.com") {
      return {
        roomId: parts[0] || null,
        userId: null,
        kind: "live",
      };
    }

    // 平台域名/user/{secUid}
    if (parts[0] === "user" && parts[1]) {
      return {
        roomId: null,
        userId: parts[1],
        kind: "profile",
      };
    }

    return { roomId: null, userId: null, kind: "unknown" };
  }

  /**
   * 从任意链接解析主播信息
   *
   * 支持：
   * - 平台域名/{webRid}  → 直接获取房间信息
   * - 平台域名/xxx          → 解析短链接获取 webRid
   * - 平台域名/user/{secUid} → 通过 parseUser 获取 uniqueId(webRid)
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
    const extracted = await this.extractUrl(url);

    let webRid: string | null = extracted.roomId;
    const secUid = extracted.userId;

    // 主页链接：通过 parseUser 获取 uniqueId（即 webRid）
    if (extracted.kind === "profile" && secUid) {
      try {
        const uniqueId = await parseUser(`https://www.douyin.com/user/${secUid}`);
        if (uniqueId) {
          webRid = uniqueId;
        }
      } catch {
        // ignore parse errors
      }
    }

    if (!webRid) {
      throw new Error("无法从链接解析出直播间ID");
    }

    // 获取房间信息
    const info = await apiGetRoomInfo(webRid, {
      auth: cookieStr ?? this.cookie,
    });

    return {
      userId: secUid ?? info.uid ?? webRid,
      redId: null, // 抖音没有 redId
      name: info.owner || "未知主播",
      avatar: info.avatar,
      roomId: info.roomId,
      living: info.living,
      title: info.title || "",
    };
  }

  /**
   * 获取房间信息（返回 red 项目的 LiveInfo 类型）
   */
  async getRoomInfo(roomId: string): Promise<LiveInfo> {
    const info = await apiGetRoomInfo(roomId, {
      auth: this.cookie,
      timeout: CHECK_TIMEOUT_MS,
    });

    // 选择最高画质的流地址
    let flvUrl: string | undefined;
    let m3u8Url: string | undefined;

    if (info.sources.length > 0) {
      const source = info.sources[0];

      // 按画质优先级选择最高画质(跳过不可解码的 ByteVC1 流)
      const bestStream = selectBestStream(source.streams);

      if (bestStream) {
        flvUrl = bestStream.flv;
        m3u8Url = bestStream.hls;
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
   * 获取流地址
   *
   * 从 sources[0].streams 中按画质优先级选择最高画质，
   * 优先选择 origin，然后 real_origin, uhd, hd, sd, ld
   * flv 优先于 hls
   */
  async getStreams(
    roomId: string,
    format: Array<"flv" | "hls"> = ["flv", "hls"],
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: "flv" | "hls" }>;
    }>
  > {
    const info = await apiGetRoomInfo(roomId, { auth: this.cookie });
    if (!info.living) return [];
    if (info.sources.length === 0) return [];

    const source = info.sources[0];

    // 按画质优先级选择最高画质(跳过不可解码的 ByteVC1 流)
    const targetStream = selectBestStream(source.streams);
    if (!targetStream) return [];

    // 按格式优先级返回 URL（默认 flv 优先于 hls）
    const streams: Array<{
      url: string;
      quality: string;
      format: "flv" | "hls";
    }> = [];
    for (const fmt of format) {
      const url = targetStream[fmt];
      if (url) {
        streams.push({ url, quality: targetStream.name, format: fmt });
      }
    }

    return streams.length ? [{ name: "自动", streams }] : [];
  }
}

export { resolveShortURL, parseUser, apiGetRoomInfo as getRoomInfo };
