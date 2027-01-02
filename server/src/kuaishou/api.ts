/**
 * 快手直播 API 层
 * 将 Python aiohttp 替换为 undici，适配 red 项目
 */
import { fetch as undiciFetch } from "undici";
import { assert } from "../utils.js";
import type { KsLiveDetailResp } from "./types.js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 Edg/145.0.0.0";

/**
 * 快手 PC 端请求头（与官方网页端一致）
 * 注意：不含 cookie，cookie 仅在需要时通过参数追加
 */
export const KS_HEADERS: Record<string, string> = {
  "user-agent": DEFAULT_UA,
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
  "referer": "https://live.kuaishou.com/profile/cym030000",
};

async function doFetch(
  url: string,
  options: { headers?: Record<string, string>; timeout?: number } = {},
): Promise<Response> {
  const controller = new AbortController();
  const timeout = options.timeout ?? 15000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return (await undiciFetch(url, {
      method: "GET",
      headers: { ...KS_HEADERS, ...options.headers },
      signal: controller.signal,
      redirect: "follow" as const,
    } as any)) as Response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取快手用户直播状态
 * API: 接口地址
 *
 * 旧接口 live_api/baseuser/userinfo/byid 已失效（返回 result:400002，无 userInfo），
 * 改用网页端同一套 live_api 的直播间详情接口，可拿到 author.living / 昵称 / 头像。
 * 注意：请求可能只拿到降级数据（author 无 name/avatar），此时返回空串，
 * 由页面 __INITIAL_STATE__ 的 author 兜底。
 */
export async function getUserInfo(
  uid: string,
  cookie?: string,
  timeout?: number,
): Promise<{ name: string; living: boolean; userId: string; avatar: string }> {
  const api = `https://live.kuaishou.com/live_api/liveroom/livedetail?__NS_hxfalcon=&caver=2&principalId=${uid}`;
  const headers: Record<string, string> = {
    referer: `https://live.kuaishou.com/u/${uid}`,
  };
  if (cookie) headers["cookie"] = cookie;

  const resp = await doFetch(api, { headers, timeout });
  const data = (await resp.json()) as KsLiveDetailResp;
  const author = data.data?.author;
  assert(author, "快手直播详情 API 返回异常");

  return {
    name: author.name || "",
    living: !!author.living,
    userId: author.id || uid,
    avatar: author.avatar || "",
  };
}

/**
 * 获取快手直播间页面 HTML
 * 用于提取 __INITIAL_STATE__ 中的直播流数据
 *
 * @param url     直播间 URL
 * @param cookie  可选 Cookie（传入时可获取更完整的页面数据）
 * @param timeout 可选请求超时（毫秒）
 */
export async function fetchLivePage(
  url: string,
  cookie?: string,
  timeout?: number,
): Promise<string> {
  const headers: Record<string, string> = {};
  if (cookie) headers["cookie"] = cookie;
  const resp = await doFetch(url, { headers, timeout });
  return await resp.text();
}
