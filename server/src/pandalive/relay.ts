/**
 * PandaLive 播放列表代理
 *
 * IVS 主清单 token 只能读取一次，变体播放列表授权约 30 分钟后过期。
 * 该代理在本地提供稳定的播放列表 URL，按周期或失败时重新调用
 * live/play + 读取主清单获取新的变体地址，使 ffmpeg 可以长时间连续录制。
 */
import http from "node:http";
import { fetch as undiciFetch } from "undici";
import { getStream } from "./stream.js";
import { buildPandaliveMediaHeaders } from "./constants.js";
import { PandalivePlayError } from "./api.js";
import { getPandaliveCookie, refreshPandaliveSession } from "./session.js";
import { getPandaliveLoginState } from "./login-state.js";
import { loadSettings } from "../config.js";

const DEFAULT_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

export interface PandalivePlaylistRelayOptions {
  userId: string;
  initialUrl: string;
  quality?: string;
  password?: string;
  refreshIntervalMs?: number;
}

/**
 * 将播放列表中的相对 URI 转为绝对地址，避免 ffmpeg 以本地代理地址为基准解析。
 */
export function rewritePandalivePlaylist(text: string, baseUrl: string): string {
  const base = new URL(baseUrl);
  const resolve = (value: string): string => {
    const trimmed = value.trim();
    if (!trimmed) return trimmed;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    try {
      return new URL(trimmed, base).href;
    } catch {
      return trimmed;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(
          /URI="([^"]+)"/g,
          (_match, uri: string) => `URI="${resolve(uri)}"`,
        );
      }
      return resolve(line);
    })
    .join("\n");
}

export class PandalivePlaylistRelay {
  private server: http.Server | null = null;
  private variantUrl: string;
  private lastRefreshAt: number;
  private lastRefreshAttemptAt = 0;
  private refreshPromise: Promise<boolean> | null = null;
  private ended = false;
  private closed = false;
  private readonly userId: string;
  private readonly quality?: string;
  private readonly password?: string;
  private readonly refreshIntervalMs: number;

  constructor(opts: PandalivePlaylistRelayOptions) {
    this.userId = opts.userId;
    this.variantUrl = opts.initialUrl;
    this.quality = opts.quality;
    this.password = opts.password;
    this.refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.lastRefreshAt = Date.now();
  }

  async start(): Promise<string> {
    if (this.server) throw new Error("PandaLive 播放列表代理已启动");
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        try {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("playlist error");
        } catch {
          /* ignore */
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") {
      await this.close();
      throw new Error("无法获取 PandaLive 播放列表代理端口");
    }
    return `http://127.0.0.1:${address.port}/playlist.m3u8`;
  }

  async close(): Promise<void> {
    this.closed = true;
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(finish);
      } catch {
        finish();
      }
      try {
        (server as any).closeAllConnections?.();
      } catch {
        /* ignore */
      }
      const timer = setTimeout(finish, 1000);
      timer.unref?.();
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      pathname = "";
    }
    if (pathname !== "/playlist.m3u8") {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }

    const playlist = await this.getPlaylist();
    if (playlist === null) {
      res.writeHead(404, {
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
      });
      res.end(this.ended ? "stream ended" : "playlist unavailable");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/vnd.apple.mpegurl",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : playlist);
  }

  private async getPlaylist(): Promise<string | null> {
    if (this.closed || this.ended) return null;
    if (Date.now() - this.lastRefreshAt >= this.refreshIntervalMs) {
      await this.refresh(0);
      if (this.ended) return null;
    }

    let playlist = await this.fetchPlaylist();
    if (playlist !== null) return playlist;

    const refreshed = await this.refresh(10_000);
    if (refreshed && !this.ended) {
      playlist = await this.fetchPlaylist();
    }
    return playlist;
  }

  private async fetchPlaylist(): Promise<string | null> {
    if (this.closed || this.ended) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const resp = (await undiciFetch(this.variantUrl, {
        method: "GET",
        headers: buildPandaliveMediaHeaders(this.userId),
        signal: controller.signal,
        redirect: "follow" as const,
      } as any)) as Response;
      if (!resp.ok) return null;
      const text = await resp.text();
      if (!text.includes("#EXTM3U")) return null;
      return rewritePandalivePlaylist(text, this.variantUrl);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async refresh(minIntervalMs = 0): Promise<boolean> {
    if (this.closed || this.ended) return false;
    if (this.refreshPromise) return this.refreshPromise;
    const now = Date.now();
    if (now - this.lastRefreshAttemptAt < minIntervalMs) return false;
    this.lastRefreshAttemptAt = now;
    this.refreshPromise = this.doRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async loadStreamWithCookie() {
    const cookie = await getPandaliveCookie();
    return getStream({
      userId: this.userId,
      quality: this.quality,
      password: this.password,
      cookie: cookie || undefined,
    });
  }

  private async doRefresh(): Promise<boolean> {
    try {
      let stream;
      try {
        stream = await this.loadStreamWithCookie();
      } catch (e) {
        const settings = loadSettings();
        const autoLogin = !!(
          settings.pandaliveUsername && settings.pandalivePassword
        );
        if (
          autoLogin &&
          getPandaliveLoginState().isAdult !== false &&
          e instanceof PandalivePlayError &&
          (e.code === "needAdult" || e.code === "needLogin")
        ) {
          const freshCookie = await refreshPandaliveSession();
          stream = await getStream({
            userId: this.userId,
            quality: this.quality,
            password: this.password,
            cookie: freshCookie,
          });
        } else {
          throw e;
        }
      }
      if (!stream?.url) return false;
      this.variantUrl = stream.url;
      this.lastRefreshAt = Date.now();
      console.log(
        `[pandalive:${this.userId}] 播放地址已续期 (${stream.name || stream.quality})`,
      );
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (
        msg.includes("castEnd") ||
        msg.includes("直播已结束") ||
        msg.includes("未返回有效的 HLS")
      ) {
        this.ended = true;
        console.log(`[pandalive:${this.userId}] 直播已结束，播放列表代理停止`);
      } else {
        console.warn(`[pandalive:${this.userId}] 播放地址续期失败: ${msg}`);
      }
      return false;
    }
  }
}
