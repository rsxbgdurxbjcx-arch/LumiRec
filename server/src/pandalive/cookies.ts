/**
 * 简易 Cookie Jar：解析 Set-Cookie 并正确处理过期/删除（如 logout）。
 * PandaLive 登录响应会下发 logout 删除指令，必须按 Max-Age/Expires 剔除，
 * 否则携带过期 logout Cookie 访问接口会立即退出登录。
 */
export type PandaliveCookieJar = Map<string, string>;

export function createCookieJar(cookieString?: string): PandaliveCookieJar {
  const jar: PandaliveCookieJar = new Map();
  for (const part of (cookieString || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name) jar.set(name, value);
  }
  return jar;
}

export function serializeCookieJar(jar: PandaliveCookieJar): string {
  return [...jar.entries()]
    .filter(([name, value]) => name && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

export function applySetCookie(resp: Response, jar: PandaliveCookieJar): void {
  const headers = resp.headers as unknown as { getSetCookie?: () => string[] };
  const lines = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const line of lines) {
    if (!line) continue;
    const parts = line.split(";");
    const nv = (parts[0] || "").trim();
    if (!nv) continue;
    const eq = nv.indexOf("=");
    if (eq <= 0) continue;
    const name = nv.slice(0, eq).trim();
    const value = nv.slice(eq + 1).trim();
    if (!name) continue;

    let maxAge: number | null = null;
    let expires: number | null = null;
    for (const raw of parts.slice(1)) {
      const attr = raw.trim();
      const eqAttr = attr.indexOf("=");
      if (eqAttr <= 0) continue;
      const key = attr.slice(0, eqAttr).trim().toLowerCase();
      const val = attr.slice(eqAttr + 1).trim();
      if (key === "max-age") {
        const n = Number(val);
        if (Number.isFinite(n)) maxAge = n;
      } else if (key === "expires") {
        const t = Date.parse(val);
        if (Number.isFinite(t)) expires = t;
      }
    }

    const expired =
      value === "" ||
      (maxAge !== null && maxAge <= 0) ||
      (expires !== null && expires <= Date.now());
    if (expired) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}
