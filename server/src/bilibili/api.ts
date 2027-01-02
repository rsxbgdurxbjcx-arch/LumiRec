/**
 * B 站直播 API 层
 *
 * 实现要点：
 * - 房间信息：room_init → Master/info → getH5InfoByRoom；
 * - 取流优先旧版 room/v1/Room/playUrl，再回退 getRoomPlayInfo
 *   （platform=web、protocol/format/codec 全开、ptype=8、dolby=5、panorama=1、hdr_type=0,1）。
 */
import type {
  BilibiliResp,
  H5RoomInfoData,
  MasterInfoData,
  PlayUrlData,
  RoomInitData,
  RoomPlayInfoData,
} from "./types.js";

const API_BASE = "https://api.live.bilibili.com";
const TIMEOUT_MS = 15000;

/** PC 端请求头 */
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:109.0) Gecko/20100101 Firefox/115.0";
const DEFAULT_AC_NONCE = "__ac_nonce=064caded4009deafd8b89;";

export interface BiliApiOptions {
  cookie?: string;
  timeout?: number;
}

function headers(opts: BiliApiOptions = {}): Record<string, string> {
  return {
    "user-agent": DEFAULT_UA,
    "accept-language": "zh-CN,zh;q=0.8,zh-TW;q=0.7,zh-HK;q=0.5,en-US;q=0.3,en;q=0.2",
    cookie: opts.cookie || DEFAULT_AC_NONCE,
    origin: "https://live.bilibili.com",
    referer: "https://live.bilibili.com/26066074",
  };
}

async function getJson<T>(url: string, opts: BiliApiOptions = {}): Promise<BilibiliResp<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout ?? TIMEOUT_MS);
  try {
    const resp = await fetch(url, { headers: headers(opts), signal: controller.signal });
    if (!resp.ok) throw new Error(`B 站接口 HTTP ${resp.status}`);
    return (await resp.json()) as BilibiliResp<T>;
  } finally {
    clearTimeout(timer);
  }
}

function assertOk<T>(json: BilibiliResp<T>, label: string): T {
  if (json.code !== 0) {
    throw new Error(`${label}: ${json.message || json.msg || `code=${json.code}`}`);
  }
  return json.data;
}

/** 房间初始化（短号 → 真实 room_id、uid、直播状态） */
export async function roomInit(
  roomId: string | number,
  opts: BiliApiOptions = {},
): Promise<RoomInitData> {
  const json = await getJson<RoomInitData>(
    `${API_BASE}/room/v1/Room/room_init?id=${encodeURIComponent(String(roomId))}`,
    opts,
  );
  return assertOk(json, "B 站房间初始化失败");
}

/** 主播信息（昵称、头像） */
export async function masterInfo(
  uid: string | number,
  opts: BiliApiOptions = {},
): Promise<MasterInfoData> {
  const json = await getJson<MasterInfoData>(
    `${API_BASE}/live_user/v1/Master/info?uid=${encodeURIComponent(String(uid))}`,
    opts,
  );
  return assertOk(json, "B 站主播信息获取失败");
}

/** H5 房间信息（标题、封面） */
export async function h5InfoByRoom(
  roomId: string | number,
  opts: BiliApiOptions = {},
): Promise<H5RoomInfoData> {
  const json = await getJson<H5RoomInfoData>(
    `${API_BASE}/xlive/web-room/v1/index/getH5InfoByRoom?room_id=${encodeURIComponent(String(roomId))}`,
    opts,
  );
  return assertOk(json, "B 站房间信息获取失败");
}

/**
 * 旧版取流接口（首选）。
 * 实测部分房间只返回低画质（current_qn < 10000），调用方需自行判断是否采用。
 */
export async function legacyPlayUrl(
  roomId: string | number,
  qn: string | number,
  opts: BiliApiOptions = {},
): Promise<PlayUrlData> {
  const query = new URLSearchParams({
    cid: String(roomId),
    qn: String(qn),
    platform: "web",
  });
  const json = await getJson<PlayUrlData>(`${API_BASE}/room/v1/Room/playUrl?${query}`, opts);
  return assertOk(json, "B 站 playUrl 获取失败");
}

/** 播放信息（回退接口） */
export async function getRoomPlayInfo(
  roomId: string | number,
  qn: string | number,
  opts: BiliApiOptions = {},
): Promise<RoomPlayInfoData> {
  const query = new URLSearchParams({
    room_id: String(roomId),
    protocol: "0,1",
    format: "0,1,2",
    codec: "0,1,2",
    qn: String(qn),
    platform: "web",
    ptype: "8",
    dolby: "5",
    panorama: "1",
    hdr_type: "0,1",
  });
  const json = await getJson<RoomPlayInfoData>(
    `${API_BASE}/xlive/web-room/v2/index/getRoomPlayInfo?${query}`,
    opts,
  );
  return assertOk(json, "B 站播放信息获取失败");
}

/**
 * 解析 b23.tv 分享短链，返回最终地址。
 */
export async function resolveShortURL(url: string, opts: BiliApiOptions = {}): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout ?? TIMEOUT_MS);
  try {
    const resp = await fetch(url, { headers: headers(opts), redirect: "follow", signal: controller.signal });
    return resp.url;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 用户主页（space.bilibili.com/{uid}）→ 直播间号。
 * 支持用户主页链接（space.bilibili.com/{uid}）。
 */
export async function getRoomIdByUid(
  uid: string | number,
  opts: BiliApiOptions = {},
): Promise<string> {
  const query = `uids%5B%5D=${encodeURIComponent(String(uid))}`;
  const json = await getJson<Record<string, { room_id?: number }>>(
    `${API_BASE}/room/v1/Room/get_status_info_by_uids?${query}`,
    opts,
  );
  const data = assertOk(json, "B 站用户信息获取失败");
  const roomId = data?.[String(uid)]?.room_id;
  if (!roomId) throw new Error(`哔哩哔哩 用户不存在或未开通直播间: ${uid}`);
  return String(roomId);
}
