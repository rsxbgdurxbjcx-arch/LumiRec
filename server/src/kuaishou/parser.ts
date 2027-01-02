/**
 * 快手 URL 解析器
 * 适配 red 项目的 LiveInfo / Streamer 接口
 */
import { getInfo, getStream, getInfoAndStream } from "./stream.js";
import { getUserInfo } from "./api.js";
import type { LiveInfo } from "../types.js";

/**
 * 监控检查（getRoomInfo）的请求超时。
 * 单次检查最多两个请求（API + HTML 页面），各自放宽到 60s，
 * 以容忍偶发慢响应，避免把网络抖动当成「解析失败」。
 */
const CHECK_TIMEOUT_MS = 60000;

export class KuaishouParser {
  readonly platform = "kuaishou";
  readonly siteURL = "https://live.kuaishou.com/";
  static readonly matchPattern = /kuaishou\.com|live\.kuaishou/;

  private cookie?: string;

  constructor(options?: { cookie?: string }) {
    this.cookie = options?.cookie;
  }

  matchURL(url: string): boolean {
    return (
      /https?:\/\/(?:.*?\.)?kuaishou\.com\//.test(url) ||
      /https?:\/\/live\.kuaishou\.com\//.test(url) ||
      KuaishouParser.matchPattern.test(url)
    );
  }

  /**
   * 从 URL 提取快手用户 ID (eid)
   * 支持的 URL 格式：
   * - 接口地址     → 用户主页/直播页
   * - 接口地址       → 直播间
   * - 接口地址 → 用户主页
   */
  extractEid(url: string): string | null {
    url = url.trim();
    // live.kuaishou.com/u/{eid}
    const m = url.match(/live\.kuaishou\.com\/u\/([\w]+)/);
    if (m) return m[1];
    // live.kuaishou.com/{eid} (非 u/ 路径，排除已知路径)
    const m2 = url.match(/live\.kuaishou\.com\/([\w]+)/);
    if (m2 && m2[1] !== "u" && !["u", "profile"].includes(m2[1])) return m2[1];
    // 平台域名/profile/{eid}
    const m3 = url.match(/kuaishou\.com\/profile\/([\w]+)/);
    if (m3) return m3[1];
    return null;
  }

  /**
   * 从链接解析主播信息
   * 支持 live.kuaishou.com/u/{eid} 和 live.kuaishou.com/{eid}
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
    const eid = this.extractEid(url);
    if (!eid) throw new Error("无法从链接解析出快手用户ID");

    const cookie = cookieStr ?? this.cookie;

    // 用户不存在时直播详情接口只返回无任何身份信息的空壳(id/name/avatar 全空且未在播),
    // 但降级请求也会出现类似空壳, 因此不单独据此判定, 留到页面解析也拿不到信息时才拒绝
    let userInfo: Awaited<ReturnType<typeof getUserInfo>> | null = null;
    try {
      userInfo = await getUserInfo(eid, cookie);
    } catch {
      userInfo = null;
    }
    const identified =
      !!userInfo && (!!userInfo.name || !!userInfo.avatar || userInfo.living);

    let name = userInfo?.name || "";
    let userId = userInfo?.userId || eid;
    let avatar = userInfo?.avatar || "";
    let living = userInfo?.living || false;

    // 通过页面解析获取完整信息(API 降级时也能确认用户确实存在);
    // 页面拿到"错误页"时不会抛错, 只是解析不出主播信息, 因此不在此处判定
    let roomId: string | null = null;
    let title = "";
    try {
      const info = await getInfo(eid, { cookie });
      if (info.owner) name = info.owner;
      if (info.avatar) avatar = info.avatar;
      if (info.userId) userId = info.userId;
      living = info.living || living;
      roomId = info.roomId !== eid ? info.roomId : null;
      title = info.title || "";
    } catch {
      // 忽略: 由下面的统一判定决定是否拒绝
    }

    // API 与页面两条路径都没能给出任何主播信息(昵称/头像/在播)
    // → 判定用户不存在(与该平台、该平台、该平台一致)
    if (!identified && !name && !avatar && !living) {
      throw new Error(`快手 用户不存在或无法访问: ${eid}`);
    }

    return {
      userId,
      redId: null,
      name: name || "未知主播",
      avatar,
      roomId,
      living,
      title,
    };
  }

  /** 获取房间信息（返回 red 项目的 LiveInfo 类型）
   *  使用 getInfoAndStream 只请求一次 HTML 页面，避免重复请求导致限流
   */
  async getRoomInfo(eid: string): Promise<LiveInfo> {
    const { info, stream } = await getInfoAndStream(eid, {
      cookie: this.cookie,
      timeout: CHECK_TIMEOUT_MS,
    });

    let flvUrl: string | undefined;
    let m3u8Url: string | undefined;

    if (stream?.url) {
      if (stream.url.includes(".m3u8")) {
        m3u8Url = stream.url;
      } else {
        flvUrl = stream.url;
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
   * 默认请求最高画质（OD=原画），自动降级
   */
  async getStreams(
    eid: string,
    _format: Array<"flv" | "hls"> = ["flv", "hls"],
  ): Promise<
    Array<{
      name: string;
      streams: Array<{ url: string; quality: string; format: "flv" | "hls" }>;
    }>
  > {
    const stream = await getStream({
      eid,
      cookie: this.cookie,
    });

    const isHls = stream.url.includes(".m3u8") || stream.url.includes("/ts/");
    const fmt: "flv" | "hls" = isHls ? "hls" : "flv";

    return [
      {
        name: "自动",
        streams: [{ url: stream.url, quality: stream.name, format: fmt }],
      },
    ];
  }
}

export { getUserInfo, getInfo, getStream, getInfoAndStream };
