/**
 * PandaLive 请求头与域名常量
 *
 * IVS 媒体 CDN 强制校验 Origin，且只接受不带 www 的
 * `https://pandalive.co.kr`；使用 `https://www.pandalive.co.kr`
 * 会返回 403 disallowed origin。
 */
export const PANDALIVE_ORIGIN = "https://pandalive.co.kr";
export const PANDALIVE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
export const PANDALIVE_APP_USER_AGENT = "okhttp/4.12.0";
export const PANDALIVE_APP_DEVICE_INFO = JSON.stringify({
  t: "android",
  v: "4.11.6",
  ui: 0,
});

export function pandaliveRoomUrl(userId?: string): string {
  if (!userId) return `${PANDALIVE_ORIGIN}/`;
  return `${PANDALIVE_ORIGIN}/play/${encodeURIComponent(userId)}`;
}

export function normalizePandaliveCookie(cookie?: string): string {
  return (cookie || "").replace(/[\r\n]+/g, "").trim();
}

export function buildPandaliveHeaders(options: {
  cookie?: string;
  referer?: string;
  json?: boolean;
  app?: boolean;
} = {}): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": options.app ? PANDALIVE_APP_USER_AGENT : PANDALIVE_USER_AGENT,
    Accept: options.json ? "application/json, text/plain, */*" : "*/*",
    "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
    Origin: PANDALIVE_ORIGIN,
    Referer: options.referer || pandaliveRoomUrl(),
  };
  if (options.app) headers["X-Device-Info"] = PANDALIVE_APP_DEVICE_INFO;
  const cookie = normalizePandaliveCookie(options.cookie);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

/** 媒体请求头：IVS CDN 只校验 Origin，不能携带 Cookie（否则 403） */
export function buildPandaliveMediaHeaders(userId?: string): Record<string, string> {
  return {
    "User-Agent": PANDALIVE_USER_AGENT,
    Accept: "*/*",
    Origin: PANDALIVE_ORIGIN,
    Referer: pandaliveRoomUrl(userId),
  };
}
