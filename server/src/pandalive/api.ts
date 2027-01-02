/**
 * 该平台直播 API 层
 * 将 Python aiohttp/requests 替换为 undici，适配LumiRec
 *
 * 该平台关键接口 (与 参考实现 一致):
 * - 主播信息: POST 接口地址 (form: userId, info=media fanGrade)
 * - 播放地址: POST 接口地址 (form: action=watch, userId, password, shareLinkType='')
 * - 播放地址位于 json.PlayList.hls3/hls2/hls[0].url
 * - 错误信息位于 json.errorData (如 needAdult / needLogin)
 * - 账号登录: POST /v1/member/login (Android 客户端头可跳过网页 reCAPTCHA)
 * - 登录校验: POST /v1/member/login_info
 *
 * 公共直播间与回放无需登录 Cookie；成人(19+)/受限房间需要登录且已通过成人认证的账号。
 * 媒体请求统一使用 Origin: https://pandalive.co.kr 且禁止携带 Cookie。
 */
import { fetch as undiciFetch } from "undici";
import type {
  PandaliveMemberInfo,
  PandalivePlayResult,
} from "./types.js";
import {
  PANDALIVE_ORIGIN,
  buildPandaliveHeaders,
  buildPandaliveMediaHeaders,
  pandaliveRoomUrl,
} from "./constants.js";
import {
  applySetCookie,
  createCookieJar,
  serializeCookieJar,
} from "./cookies.js";

const MEMBER_API = "https://api.pandalive.co.kr/v1/member/bj";
const PLAY_API = "https://api.pandalive.co.kr/v1/live/play";
const LOGIN_API = "https://api.pandalive.co.kr/v1/member/login";
const LOGIN_INFO_API = "https://api.pandalive.co.kr/v1/member/login_info";

export class PandalivePlayError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PandalivePlayError";
    this.code = code;
  }
}

export class PandaliveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PandaliveAuthError";
  }
}

export interface PandaliveLoginResult {
  cookie: string;
  userIdx: number | null;
  userId: string;
  isAdult: boolean;
  authYN: string;
}

export interface PandaliveSessionVerifyResult {
  isLogin: boolean;
  cookie: string;
  userIdx: number | null;
  userId: string;
  isAdult: boolean | null;
  authYN: string | null;
}

interface FetchOptions {
  headers?: Record<string, string>;
  timeout?: number;
  cookie?: string;
  referer?: string;
  json?: boolean;
  app?: boolean;
}

async function doPost(
  url: string,
  body: URLSearchParams,
  options: FetchOptions = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeout = options.timeout ?? 15000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers: Record<string, string> = {
      ...buildPandaliveHeaders({
        cookie: options.cookie,
        referer: options.referer,
        json: options.json !== false,
        app: options.app === true,
      }),
      "Content-Type": "application/x-www-form-urlencoded",
      ...options.headers,
    };
    return (await undiciFetch(url, {
      method: "POST",
      headers,
      body: body.toString(),
      signal: controller.signal,
      redirect: "follow" as const,
    } as any)) as Response;
  } finally {
    clearTimeout(timer);
  }
}

async function doGet(
  url: string,
  options: FetchOptions = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeout = options.timeout ?? 15000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return (await undiciFetch(url, {
      method: "GET",
      headers: { ...(options.headers || {}) },
      signal: controller.signal,
      redirect: "follow" as const,
    } as any)) as Response;
  } finally {
    clearTimeout(timer);
  }
}

function describePlayError(code: string, message?: string): string {
  switch (code) {
    case "needAdult":
      return "PandaLive 成人限制直播间需要已通过成人认证的账号，请在设置中填写 PandaLive 账号密码（或登录 Cookie）";
    case "needLogin":
      return "PandaLive 该直播间需要登录，请在设置中填写 PandaLive 账号密码（或 Cookie）";
    case "needPw":
    case "needPassword":
      return "PandaLive 该直播间为密码房，需要密码";
    case "wrongPw":
      return "PandaLive 直播间密码错误";
    case "needFan":
      return "PandaLive 该直播间仅限粉丝团成员观看";
    case "needCoin":
    case "needCoinPurchase":
    case "needUnlimitItem":
      return "PandaLive 该直播间需要付费或入场券";
    case "castEnd":
      return "PandaLive 直播已结束";
    case "block":
      return "PandaLive 当前 IP 被限制访问";
    case "recaptcha":
      return "PandaLive 触发验证码校验";
    default:
      return `PandaLive API 错误: ${code || "unknown"}${message ? ` ${message}` : ""}`;
  }
}

/**
 * 获取该平台主播信息（直播状态 + 用户信息）
 * POST 接口地址
 * form: userId={userId}&info=media fanGrade
 */
export async function fetchMemberInfo(
  userId: string,
  cookie?: string,
): Promise<PandaliveMemberInfo> {
  const params = new URLSearchParams();
  params.set("userId", userId);
  params.set("info", "media fanGrade");

  const resp = await doPost(MEMBER_API, params, {
    cookie,
    referer: pandaliveRoomUrl(userId),
    json: true,
  });
  return (await resp.json()) as PandaliveMemberInfo;
}

/**
 * 获取直播播放地址
 * POST 接口地址
 * form: action=watch, userId, password, shareLinkType=''
 *
 * 带登录态时使用 Android 客户端请求头，与登录会话的设备标识保持一致。
 */
export async function fetchPlayInfo(
  userId: string,
  password?: string,
  cookie?: string,
): Promise<PandalivePlayResult> {
  const params = new URLSearchParams();
  params.set("action", "watch");
  params.set("userId", userId);
  params.set("password", password || "");
  params.set("shareLinkType", "");

  const resp = await doPost(PLAY_API, params, {
    cookie,
    referer: pandaliveRoomUrl(userId),
    json: true,
    app: true,
  });

  const text = await resp.text();
  let result: PandalivePlayResult;
  try {
    result = JSON.parse(text) as PandalivePlayResult;
  } catch {
    throw new PandalivePlayError(
      "parse",
      `PandaLive API 响应解析失败: HTTP ${resp.status}`,
    );
  }

  if (result.result === false || result.errorData) {
    const code = result.errorData?.code || "";
    throw new PandalivePlayError(
      code,
      describePlayError(code, result.errorData?.message || result.message),
    );
  }

  return result;
}

/**
 * 获取流地址（从 live/play 返回的 PlayList 主清单地址）
 */
export async function fetchStreamUrl(
  userId: string,
  password?: string,
  cookie?: string,
): Promise<string> {
  const play = await fetchPlayInfo(userId, password, cookie);
  const lists = [play.PlayList?.hls3, play.PlayList?.hls2, play.PlayList?.hls];
  for (const list of lists) {
    const url = list?.find((item) => item?.url)?.url;
    if (url) return url;
  }
  throw new PandalivePlayError(
    "no_hls",
    "PandaLive live/play 未返回有效的 HLS 地址",
  );
}

/**
 * 获取 M3U8 播放列表内容（用于解析多画质变体）
 * 媒体 CDN 请求不携带 Cookie（携带会返回 403）。
 */
export async function fetchM3u8Content(
  m3u8Url: string,
  _cookie?: string,
  userId?: string,
): Promise<string> {
  const resp = await doGet(m3u8Url, {
    headers: buildPandaliveMediaHeaders(userId),
  });
  if (!resp.ok) {
    throw new Error(`PandaLive 主清单请求失败: HTTP ${resp.status}`);
  }
  return await resp.text();
}

/**
 * 账号密码登录（Android 客户端请求头跳过网页 reCAPTCHA）
 * 返回解析后的会话 Cookie（已剔除过期/删除指令 Cookie）。
 */
export async function loginPandalive(
  username: string,
  password: string,
): Promise<PandaliveLoginResult> {
  const id = username.trim();
  if (!id || !password) {
    throw new PandaliveAuthError("PandaLive 账号和密码不能为空");
  }
  const params = new URLSearchParams();
  params.set("id", id);
  params.set("pw", password);
  params.set("idSave", "Y");

  const resp = await doPost(LOGIN_API, params, {
    app: true,
    referer: `${PANDALIVE_ORIGIN}/`,
    json: true,
  });
  const text = await resp.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PandaliveAuthError(
      `PandaLive 登录响应解析失败: HTTP ${resp.status}`,
    );
  }

  const jar = new Map<string, string>();
  applySetCookie(resp, jar);
  const cookie = serializeCookieJar(jar);

  if (data?.result !== true) {
    const code = String(data?.errorData?.code || "");
    const msg = String(data?.errorData?.message || data?.message || "");
    switch (code) {
      case "recaptcha":
        throw new PandaliveAuthError("PandaLive 登录触发人机验证，请稍后重试");
      case "nopw":
        throw new PandaliveAuthError("PandaLive 账号或密码错误");
      case "noid":
        throw new PandaliveAuthError("PandaLive 账号不存在");
      case "wrongId":
        throw new PandaliveAuthError(
          "PandaLive 账号格式不正确（6~15 位小写字母/数字）",
        );
      default:
        throw new PandaliveAuthError(
          `PandaLive 登录失败${code ? ` (${code})` : ""}${msg ? `: ${msg}` : ""}`,
        );
    }
  }

  if (!jar.has("sessKey") || !cookie) {
    throw new PandaliveAuthError("PandaLive 登录失败: 未返回有效会话");
  }

  const ui = data?.loginInfo?.userInfo || data?.userInfo || {};
  return {
    cookie,
    userIdx: typeof ui.idx === "number" ? ui.idx : null,
    userId: String(ui.id || id),
    isAdult: ui.isAdult === true,
    authYN: ui.authYN != null ? String(ui.authYN) : "",
  };
}

/**
 * 校验已保存的会话 Cookie 是否仍有效，并更新服务端轮换的 Cookie。
 */
export async function verifyPandaliveSession(
  cookie: string,
): Promise<PandaliveSessionVerifyResult> {
  const jar = createCookieJar(cookie);
  const resp = await doPost(
    LOGIN_INFO_API,
    new URLSearchParams({ loginYN: "Y" }),
    {
      app: true,
      cookie,
      referer: `${PANDALIVE_ORIGIN}/`,
      json: false,
    },
  );
  const text = await resp.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`PandaLive 登录状态校验响应解析失败: HTTP ${resp.status}`);
  }
  applySetCookie(resp, jar);
  const updatedCookie = serializeCookieJar(jar) || cookie;
  const ui = data?.loginInfo?.userInfo || data?.userInfo || {};
  return {
    isLogin: data?.result === true && ui.isLogin === true,
    cookie: updatedCookie,
    userIdx: typeof ui.idx === "number" ? ui.idx : null,
    userId: ui.id != null ? String(ui.id) : "",
    isAdult: typeof ui.isAdult === "boolean" ? ui.isAdult : null,
    authYN: ui.authYN != null ? String(ui.authYN) : null,
  };
}
