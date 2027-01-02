/**
 * B 站取流与选流
 *
 * 实现要点：旧版 room/v1/Room/playUrl 优先，失败/画质过低时回退
 * getRoomPlayInfo（platform=web，protocol/format/codec 全开）。
 *
 * 选流修正（按数组下标取档容易取低）：
 * 1. 旧版 playUrl 只有 current_qn >= 10000 时才采用（实测不少房间只给 720P/480P）；
 * 2. 回退接口先用 qn=10000 探测房间真实可选档位 accept_qn，
 *    存在 2K/4K/杜比时只用该档再请求一次；向不可用档位请求会被 B 站降级；
 * 3. 候选池取 qn 最大；同 qn 优先 avc > hevc > av1，编码相同按 FLV > ts > fmp4。
 */
import { getRoomPlayInfo, h5InfoByRoom, legacyPlayUrl, masterInfo, roomInit } from "./api.js";
import { qualityDesc } from "./types.js";
import type { PlayUrlData, RoomPlayInfoData } from "./types.js";

export const DEFAULT_QN = 10000;

export interface BiliGetInfoResult {
  living: boolean;
  roomId: string;
  uid: string;
  title: string;
  owner: string;
  avatar: string;
  cover: string;
  liveStartTime: number;
  specialType: number;
}

export interface BiliStreamResult {
  url: string;
  quality: string;
  qn: number;
  format: "flv" | "hls";
}

interface Candidate {
  qn: number;
  url: string;
  codec: string;
  format: "flv" | "hls";
  container: string;
}

const CODEC_RANK: Record<string, number> = { avc: 0, hevc: 1, av1: 2 };
const CONTAINER_RANK: Record<string, number> = { flv: 0, ts: 1, fmp4: 2 };
const qualityWarned = new Set<string>();

function parsePlayInfo(data: RoomPlayInfoData): Candidate[] {
  const out: Candidate[] = [];
  for (const protocol of data.playurl_info?.playurl?.stream || []) {
    for (const format of protocol.format || []) {
      const kind: "flv" | "hls" | null =
        protocol.protocol_name === "http_stream" && format.format_name === "flv"
          ? "flv"
          : protocol.protocol_name === "http_hls" &&
              (format.format_name === "ts" || format.format_name === "fmp4")
            ? "hls"
            : null;
      if (!kind) continue;
      for (const codec of format.codec || []) {
        const qn = Number(codec.current_qn) || 0;
        if (!qn) continue;
        for (const info of codec.url_info || []) {
          if (!info.host) continue;
          out.push({
            qn,
            url: `${info.host}${codec.base_url}${info.extra || ""}`,
            codec: String(codec.codec_name || ""),
            format: kind,
            container: format.format_name,
          });
        }
      }
    }
  }
  return out;
}

function acceptQns(data: RoomPlayInfoData): number[] {
  const set = new Set<number>();
  for (const protocol of data.playurl_info?.playurl?.stream || []) {
    for (const format of protocol.format || []) {
      for (const codec of format.codec || []) {
        for (const qn of codec.accept_qn || []) set.add(Number(qn));
      }
    }
  }
  return [...set].filter((qn) => qn > 0).sort((a, b) => b - a);
}

function maxQn(candidates: Candidate[]): number {
  return candidates.reduce((max, c) => Math.max(max, c.qn), 0);
}

export function selectCandidate(candidates: Candidate[]): Candidate | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    if (b.qn !== a.qn) return b.qn - a.qn;
    const codecDiff = (CODEC_RANK[a.codec] ?? 9) - (CODEC_RANK[b.codec] ?? 9);
    if (codecDiff !== 0) return codecDiff;
    return (CONTAINER_RANK[a.container] ?? 9) - (CONTAINER_RANK[b.container] ?? 9);
  })[0];
}

/** 旧版 playUrl 的 durl（d1--cn-gotcha 优先） */
function pickLegacyUrl(data: PlayUrlData): { url: string; qn: number } | null {
  const durl = data.durl || [];
  if (!durl.length) return null;
  const preferred = durl.find((item) => item.url && item.url.includes("d1--cn-gotcha"));
  const chosen = preferred || durl[durl.length - 1];
  if (!chosen?.url) return null;
  return { url: chosen.url, qn: Number(data.current_qn) || 0 };
}

function formatOf(url: string): "flv" | "hls" {
  return url.includes(".m3u8") ? "hls" : "flv";
}

/** 房间信息（room_init → Master/info → getH5InfoByRoom） */
export async function getInfo(
  roomId: string,
  opts: { cookie?: string } = {},
): Promise<BiliGetInfoResult> {
  const init = await roomInit(roomId, opts);
  const [master, h5] = await Promise.all([
    masterInfo(init.uid, opts).catch(() => null),
    h5InfoByRoom(init.room_id, opts).catch(() => null),
  ]);
  const room = h5?.room_info;
  return {
    living: init.live_status === 1,
    roomId: String(init.room_id || roomId),
    uid: String(init.uid || ""),
    title: room?.title || "",
    owner: h5?.anchor_info?.base_info?.uname || master?.info?.uname || "",
    avatar: h5?.anchor_info?.base_info?.face || master?.info?.face || "",
    cover: room?.cover || "",
    liveStartTime: Number(room?.live_start_time) || Number(init.live_time) || 0,
    specialType: 0,
  };
}

/** 取流：旧接口优先，画质过低时回退，并取房间最高可选档 */
export async function getStream(opts: {
  channelId: string;
  cookie?: string;
}): Promise<BiliStreamResult> {
  // 1) 首选：旧版 playUrl（仅当实际下发 >= 1080P 时采用）
  try {
    const legacy = await legacyPlayUrl(opts.channelId, DEFAULT_QN, opts);
    const picked = pickLegacyUrl(legacy);
    if (picked && picked.qn >= DEFAULT_QN) {
      return {
        url: picked.url,
        quality: qualityDesc(picked.qn),
        qn: picked.qn,
        format: formatOf(picked.url),
      };
    }
  } catch {
    // 旧接口失败继续走回退
  }

  // 2) 回退：getRoomPlayInfo（web 平台）
  let bestData = await getRoomPlayInfo(opts.channelId, DEFAULT_QN, opts);
  const available = acceptQns(bestData);
  const targetQn = available.find((qn) => qn > DEFAULT_QN);

  if (targetQn) {
    try {
      const upgraded = await getRoomPlayInfo(opts.channelId, targetQn, opts);
      if (maxQn(parsePlayInfo(upgraded)) > maxQn(parsePlayInfo(bestData))) {
        bestData = upgraded;
      }
    } catch (e) {
      console.warn(
        `[bilibili] 请求 qn=${targetQn} 失败, 使用 qn=${DEFAULT_QN} 结果: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  const candidates = parsePlayInfo(bestData);
  const best = selectCandidate(candidates);
  if (!best) {
    throw new Error("B 站未返回可用直播流（可能是付费/密码房、未开播或需要登录）");
  }

  const wanted = targetQn || DEFAULT_QN;
  if (best.qn < wanted) {
    const key = `${opts.channelId}@${best.qn}`;
    if (!qualityWarned.has(key)) {
      qualityWarned.add(key);
      console.warn(
        `[bilibili] 画质受限: 房间可选 qn=${available.join("/") || "未知"}, 请求 qn=${wanted}, 实际下发 qn=${best.qn}` +
          (opts.cookie ? "(B 站 Cookie 可能已失效或无对应画质权限)" : "(未配置 B 站 Cookie)"),
      );
    }
  } else {
    qualityWarned.clear();
  }

  return {
    url: best.url,
    quality: qualityDesc(best.qn),
    qn: best.qn,
    format: best.format,
  };
}

/** 一次性取直播间信息与流地址（在播才取流） */
export async function getInfoAndStream(
  roomId: string,
  opts: { cookie?: string } = {},
): Promise<{ info: BiliGetInfoResult; stream: BiliStreamResult | null }> {
  const info = await getInfo(roomId, opts);
  let stream: BiliStreamResult | null = null;
  if (info.living) {
    try {
      stream = await getStream({ channelId: info.roomId, cookie: opts.cookie });
    } catch (e) {
      console.warn(`[bilibili] 流地址获取失败: ${e instanceof Error ? e.message : e}`);
    }
  }
  return { info, stream };
}
