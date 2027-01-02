import { loadSettings } from '../config.js';
import { streamerRepo } from '../db/index.js';
import type { Streamer, Platform } from '../types.js';
import { nowIso } from '../utils.js';
import { XhsParser } from '../xhs/parser.js';
import { DouyinParser } from '../douyin/parser.js';
import { BilibiliParser } from '../bilibili/parser.js';
import { KuaishouParser } from '../kuaishou/parser.js';
import { SoopParser } from '../soop/parser.js';
import { PandaliveParser } from '../pandalive/parser.js';
import { getInfo as getPandaliveInfo } from '../pandalive/stream.js';
import { PandalivePlayError } from '../pandalive/api.js';
import {
  getPandaliveCookie,
  refreshPandaliveSession,
} from '../pandalive/session.js';
import { getPandaliveLoginState } from '../pandalive/login-state.js';
import { StripchatParser } from '../stripchat/index.js';
import { ChaturbateParser } from '../chaturbate/index.js';
import { DouyuParser } from '../douyu/parser.js';
import { HuyaParser } from '../huya/parser.js';
import { TwitchParser } from '../twitch/parser.js';
import { ChzzkParser } from '../chzzk/parser.js';
import { TikTokParser } from '../tiktok/parser.js';
import { getInfo as getStripchatInfo } from '../stripchat/stream.js';
import { getMouflonKeys } from '../stripchat/mouflon.js';
import { recorderService } from './recorder.js';
import { enforceDiskAlert } from './disk-alert.js';

/**
 * 循环监控主播开播状态并自动开录
 * 支持该平台(xhs)、抖音(该平台)、哔哩哔哩(该平台)、快手(该平台)、
 * 该平台(该平台)、该平台(该平台)、该平台(该平台)、该平台(该平台)、
 * 斗鱼(该平台)、虎牙(该平台)、该平台(该平台)、该平台(该平台)、该平台(该平台) 十三平台
 */

/**
 * 快手/该平台的检查间隔。
 * 这两个平台对高频页面请求极敏感（快手返回「请求过快」、该平台风控），
 * 按全局轮询间隔（默认 5s）会持续被拦，因此单独降频到 30s，即每分钟最多两次请求。
 */
const RATE_LIMITED_CHECK_INTERVAL_MS = 30000;

export class MonitorService {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private startedAt = Date.now();
  /** Chaturbate 录制中刷新秀场状态的节流时间(该平台接口对高频请求敏感) */
  private recordingStatusPolledAt = new Map<string, number>();

  start() {
    if (this.timer) return;
    const settings = loadSettings();
    const interval = Math.max(5, settings.pollIntervalSec) * 1000;
    console.log(`[monitor] start poll every ${interval / 1000}s`);
    this.timer = setInterval(() => void this.tick(), interval);
    void this.tick();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  restart() {
    this.stop();
    this.start();
  }

  getUptimeSec() {
    return Math.floor((Date.now() - this.startedAt) / 1000);
  }

  /** 获取平台对应的 Cookie */
  private getPlatformCookie(platform: Platform): string {
    const settings = loadSettings();
    switch (platform) {
      case 'douyin':
        return settings.cookieDouyin || settings.cookie || '';
      case 'bilibili':
        return settings.cookieBilibili || settings.cookie || '';
      case 'kuaishou':
        return settings.cookieKuaishou || settings.cookie || '';
      case 'soop':
        return settings.cookieSoop || settings.cookie || '';
      case 'pandalive':
        return settings.cookiePandalive || settings.cookie || '';
      case 'stripchat':
        // 该平台不允许多设备同时登录，Cookie 无使用场景
        return '';
      case 'chaturbate':
        // 该平台公开秀无需登录，Cookie 无使用场景
        return '';
      case 'douyu':
      case 'huya':
        // 斗鱼/虎牙拉流不使用 Cookie
        return '';
      case 'twitch':
        return settings.cookieTwitch || settings.cookie || '';
      case 'chzzk':
        return settings.cookieChzzk || settings.cookie || '';
      case 'tiktok':
        return settings.cookieTiktok || settings.cookie || '';
      case 'xhs':
      default:
        return settings.cookieXhs || settings.cookie || '';
    }
  }

  async checkOne(streamerId: string) {
    const s = streamerRepo.get(streamerId);
    if (!s) throw new Error('主播不存在');
    await this.checkStreamer(s);
    return streamerRepo.get(streamerId);
  }

  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // 磁盘空间预警：可用空间不足 4GB 时立即停止所有录制、关闭全部监控并限制上传并发为 1
      // （磁盘写满会让转码/上传/删除全面失败并拖垮 Web UI）
      await enforceDiskAlert();
      // 清理异常退出/预警收尾遗漏的「录制中」残留；否则前端会一直累计时长
      recorderService.reconcileOrphanedRecordings('stream_end');
      // 轮询所有主播的状态（无论是否启用监控），
      // 使卡片始终能实时反映在线/离线状态；
      // 仅启用了监控的主播在检测到开播时自动录制。
      const list = streamerRepo.list();
      for (const s of list) {
        try {
          // 每次检查前重新读取 DB 最新记录:
          // 防止 tick 期间用户点击「停止」(enabled 已落库为 false)后,
          // 旧快照(enabled=true)仍触发自动开录 —— 手动停止录制后不再自动重启录制。
          const fresh = streamerRepo.get(s.id);
          if (!fresh) continue;
          // 快手/该平台单独降频:距上次检查不足间隔则本轮跳过
          if (
            fresh.platform === 'kuaishou' ||
            fresh.platform === 'tiktok'
          ) {
            const lastChecked = fresh.lastCheckedAt
              ? new Date(fresh.lastCheckedAt).getTime()
              : 0;
            if (Date.now() - lastChecked < RATE_LIMITED_CHECK_INTERVAL_MS) continue;
          }
          await this.checkStreamer(fresh);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[monitor] ${s.name}: ${msg}`);
          streamerRepo.update(s.id, {
            status: 'parse_error',
            lastError: msg,
            lastCheckedAt: nowIso(),
          });
        }
        // 轻微错开请求
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (e) {
      // 外层兑底：list()/批量 update 等抛错不能让 fire-and-forget 的 tick 变成 unhandledRejection
      console.error('[monitor] tick 异常:', e instanceof Error ? e.stack : e);
    } finally {
      this.ticking = false;
    }
  }

  private async checkStreamer(streamer: Streamer) {
    // 已在录制则只更新时间戳,并刷新该类平台的秀场状态(文件卡片据此展示公开秀/P2P 等)
    if (recorderService.isRecording(streamer.id)) {
      const patch: Partial<Streamer> = {
        status: 'recording',
        lastCheckedAt: nowIso(),
      };
      // 该平台: 录制中仍刷新官方缩略图 URL(监控循环照常轮询 cam API)
      if (streamer.platform === 'stripchat') {
        try {
          const info = await getStripchatInfo(
            streamer.userId || streamer.roomId || streamer.name || '',
            { mouflonKeys: getMouflonKeys() },
          );
          if (info.avatar) patch.avatar = info.avatar;
          if (info.title) patch.roomStatus = info.title;
        } catch {
          // 忽略: 录制中缩略图刷新失败不影响录制
        }
      } else if (streamer.platform === 'chaturbate') {
        const lastPolled = this.recordingStatusPolledAt.get(streamer.id) || 0;
        if (Date.now() - lastPolled >= 30000) {
          this.recordingStatusPolledAt.set(streamer.id, Date.now());
          try {
            const info = await new ChaturbateParser().getRoomInfo(
              streamer.userId || streamer.roomId || streamer.name || '',
            );
            if (info.roomStatus) patch.roomStatus = info.roomStatus;
          } catch {
            // 忽略: 状态刷新失败不影响录制
          }
        }
      }
      streamerRepo.update(streamer.id, patch);
      return;
    }

    // 根据平台分发
    const platform = streamer.platform || 'xhs';
    if (platform === 'douyin') {
      await this.checkDouyinStreamer(streamer);
    } else if (platform === 'bilibili') {
      await this.checkBilibiliStreamer(streamer);
    } else if (platform === 'kuaishou') {
      await this.checkKuaishouStreamer(streamer);
    } else if (platform === 'soop') {
      await this.checkSoopStreamer(streamer);
    } else if (platform === 'pandalive') {
      await this.checkPandaliveStreamer(streamer);
    } else if (platform === 'stripchat') {
      await this.checkStripchatStreamer(streamer);
    } else if (platform === 'chaturbate') {
      await this.checkChaturbateStreamer(streamer);
    } else if (platform === 'douyu') {
      await this.checkDouyuStreamer(streamer);
    } else if (platform === 'huya') {
      await this.checkHuyaStreamer(streamer);
    } else if (platform === 'twitch') {
      await this.checkTwitchStreamer(streamer);
    } else if (platform === 'chzzk') {
      await this.checkChzzkStreamer(streamer);
    } else if (platform === 'tiktok') {
      await this.checkTikTokStreamer(streamer);
    } else {
      await this.checkXhsStreamer(streamer);
    }
  }

  /**
   * 哔哩哔哩主播监控逻辑
   * B站的 roomId 是稳定的，直接用 getInfo 检测直播状态
   */
  private async checkBilibiliStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('bilibili');
    const parser = new BilibiliParser({ cookie: cookie || undefined });

    let roomId: string | null = streamer.roomId;

    // 如果没有 roomId，尝试从 profileUrl 重新解析
    if (!roomId) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        roomId = info.roomId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] bilibili resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!roomId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取B站房间ID，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;

    try {
      const info = await parser.getRoomInfo(roomId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      if (living) {
        console.log(`[monitor] bilibili detect: ${streamer.name} is LIVE roomId=${roomId}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] bilibili check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 在线时获取流地址并缓存（供快照端点使用），离线时清除缓存
    let cachedStreamUrl: string | null = null;
    if (living) {
      try {
        const streams = await parser.getStreams(roomId, ['flv', 'hls']);
        const stream =
          streams[0]?.streams.find((s) => s.format === 'flv') ||
          streams[0]?.streams[0];
        cachedStreamUrl = stream?.url || null;
        if (cachedStreamUrl) recorderService.setOnlineStreamUrl(streamer.id, cachedStreamUrl);
      } catch { /* ignore */ }
    } else {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    if (!cachedStreamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId,
      streamUrl: cachedStreamUrl,
      title,
    });
  }

  /**
   * 快手主播监控逻辑
   * 快手的 eid (用户ID) 是稳定的，通过页面解析检测直播状态
   */
  private async checkKuaishouStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('kuaishou');
    const parser = new KuaishouParser({ cookie: cookie || undefined });

    // 快手用 userId 或 roomId 作为 eid
    let eid: string | null = streamer.userId || streamer.roomId;

    // 如果没有 eid，尝试从 profileUrl 重新解析
    if (!eid) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        eid = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] kuaishou resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!eid) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取快手用户ID，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(eid);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      // getRoomInfo 已通过 getInfoAndStream 一次性获取了流地址
      streamUrl = info.flvUrl || info.m3u8Url || null;
      if (living) {
        console.log(`[monitor] kuaishou detect: ${streamer.name} is LIVE eid=${eid}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] kuaishou check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      userId: eid,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 使用 getRoomInfo 已获取的流地址开录（避免重复请求页面导致限流）
    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: eid,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台 (原该平台) 主播监控逻辑
   * 该平台的 bjId 是稳定的，通过站点状态 API 检测直播状态
   * 需要登录时使用 settings 中的该平台Username/该平台Password
   */
  private async checkSoopStreamer(streamer: Streamer) {
    const settings = loadSettings();
    // 设置该平台代理 (可选，用于特殊网络环境)
    const cookie = this.getPlatformCookie('soop');
    const parser = new SoopParser({
      cookie: cookie || undefined,
      username: settings.soopUsername || undefined,
      password: settings.soopPassword || undefined,
    });

    // 该平台用 userId (bjId) 作为唯一标识
    let bjId: string | null = streamer.userId;

    // 如果没有 bjId，尝试从 profileUrl 重新解析
    if (!bjId) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        bjId = info.userId;
        // 该平台: 不覆盖主播ID名称
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] soop resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!bjId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 SOOP 主播ID (bjId)，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(bjId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      streamUrl = info.m3u8Url || null;
      if (living) {
        console.log(`[monitor] soop detect: ${streamer.name} is LIVE bjId=${bjId}`);
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      console.warn(
        `[monitor] soop check failed for ${streamer.name}:`,
        errMsg,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: errMsg,
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      // 该平台: 保持主播ID作为显示名称，不覆盖为昵称
      title: title || streamer.title,
      userId: bjId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 使用 getRoomInfo 已获取的流地址开录，若无则按画质重新获取
    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(
          bjId,
          ['hls'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] soop getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: bjId,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台主播监控逻辑
   * 频道名(login)是稳定标识, 通过 GraphQL 查询直播状态;
   * 在播时才取播放令牌换取 m3u8 地址(未开播仅消耗一次 GraphQL 请求)
   */
  private async checkTwitchStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('twitch');
    const parser = new TwitchParser({ cookie: cookie || undefined });

    let login: string | null = streamer.userId || streamer.roomId;

    // 如果没有频道名,尝试从 profileUrl 重新解析
    if (!login) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        login = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] twitch resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!login) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 Twitch 频道名，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(login);
      living = info.living;
      if (info.title) title = info.title;
      streamUrl = info.m3u8Url || null;
      if (living) {
        console.log(`[monitor] twitch detect: ${streamer.name} is LIVE login=${login}`);
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      console.warn(
        `[monitor] twitch check failed for ${streamer.name}:`,
        errMsg,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: errMsg,
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 按主播画质设置取流: 非 OD(原画)时重新取流,
    // OD 直接复用 getRoomInfo 已获取的地址(避免重复请求)
    if (living && streamer.recordQuality && streamer.recordQuality !== 'OD') {
      try {
        const streams = await parser.getStreams(
          login,
          ['hls'],
          streamer.recordQuality,
        );
        const q = streams[0]?.streams[0]?.url || null;
        if (q) streamUrl = q;
      } catch (e) {
        console.warn(
          `[monitor] twitch getStreams(${streamer.recordQuality}) failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      // 该平台: 保持添加时解析的显示名称，不覆盖
      title: title || streamer.title,
      userId: login,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 在播但流地址缺失时补取一次
    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(
          login,
          ['hls'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] twitch getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: login,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台主播监控逻辑
   * 频道 ID(32 位十六进制)是稳定标识, 通过 live-detail 检测直播状态;
   * 在播时才解析 livePlaybackJson 取 master 播放列表并按带宽选流
   */
  private async checkChzzkStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('chzzk');
    const parser = new ChzzkParser({ cookie: cookie || undefined });

    let channelId: string | null = streamer.userId || streamer.roomId;

    // 如果没有频道 ID,尝试从 profileUrl 重新解析
    if (!channelId) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        channelId = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] chzzk resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!channelId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 CHZZK 频道 ID，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(channelId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      streamUrl = info.m3u8Url || null;
      if (living) {
        console.log(`[monitor] chzzk detect: ${streamer.name} is LIVE channelId=${channelId}`);
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      console.warn(
        `[monitor] chzzk check failed for ${streamer.name}:`,
        errMsg,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: errMsg,
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 按主播画质设置取流: 非 OD(原画)时重新取流,
    // OD 直接复用 getRoomInfo 已获取的地址(避免重复请求)
    if (living && streamer.recordQuality && streamer.recordQuality !== 'OD') {
      try {
        const streams = await parser.getStreams(
          channelId,
          ['hls'],
          streamer.recordQuality,
        );
        const q = streams[0]?.streams[0]?.url || null;
        if (q) streamUrl = q;
      } catch (e) {
        console.warn(
          `[monitor] chzzk getStreams(${streamer.recordQuality}) failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      userId: channelId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 在播但流地址缺失时补取一次
    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(
          channelId,
          ['hls'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] chzzk getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: channelId,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台主播监控逻辑
   * 直播页 SIGI_STATE 同时给出开播状态与多档拉流地址, 一轮请求即可完成检测;
   * roomId 为主播 uniqueId(稳定), 录制地址按码率档位选流(OD=最高码率)
   */
  private async checkTikTokStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('tiktok');
    const parser = new TikTokParser({ cookie: cookie || undefined });

    let uniqueId: string | null = streamer.roomId || streamer.userId;

    // 没有 uniqueId 时从链接重新解析
    if (!uniqueId) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        uniqueId = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] tiktok resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!uniqueId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 TikTok 用户名，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let avatar = streamer.avatar || '';
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(uniqueId, streamer.recordQuality);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      if (info.avatar) avatar = info.avatar;
      streamUrl = info.m3u8Url || info.flvUrl || null;
      if (living) {
        console.log(`[monitor] tiktok detect: ${streamer.name} is LIVE uniqueId=${uniqueId}`);
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      console.warn(`[monitor] tiktok check failed for ${streamer.name}:`, errMsg);
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: errMsg,
        lastCheckedAt: nowIso(),
      });
      return;
    }

    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      userId: uniqueId,
      roomId: uniqueId,
      avatar: avatar || streamer.avatar,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(
          uniqueId,
          ['hls', 'flv'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] tiktok getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: uniqueId,
      streamUrl,
      title,
    });
  }

  /**
   * 抖音主播监控逻辑
   * 抖音的 webRid(roomId) 是稳定的，直接用 getRoomInfo 检测直播状态
   */
  private async checkDouyinStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('douyin');
    const parser = new DouyinParser({ cookie: cookie || undefined });

    let roomId: string | null = streamer.roomId;

    // 如果没有 roomId，尝试从 profileUrl 重新解析
    if (!roomId) {
      try {
        const info = await parser.resolveFromProfileUrl(streamer.profileUrl);
        roomId = info.roomId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] douyin resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!roomId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取抖音房间ID，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;

    try {
      const info = await parser.getRoomInfo(roomId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      if (living) {
        console.log(`[monitor] douyin detect: ${streamer.name} is LIVE roomId=${roomId}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] douyin check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 在线时获取流地址并缓存（供快照端点使用），离线时清除缓存
    let cachedStreamUrl: string | null = null;
    if (living) {
      try {
        const streams = await parser.getStreams(roomId, ['flv', 'hls']);
        const stream =
          streams[0]?.streams.find((s) => s.format === 'flv') ||
          streams[0]?.streams[0];
        cachedStreamUrl = stream?.url || null;
        if (cachedStreamUrl) recorderService.setOnlineStreamUrl(streamer.id, cachedStreamUrl);
      } catch { /* ignore */ }
    } else {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    if (!cachedStreamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId,
      streamUrl: cachedStreamUrl,
      title,
    });
  }

  /**
   * 斗鱼主播监控逻辑
   * 斗鱼用真实房间号(roomId)作为稳定标识,通过 betard 接口检测直播状态
   */
  private async checkDouyuStreamer(streamer: Streamer) {
    const parser = new DouyuParser();

    let roomId: string | null = streamer.roomId;

    // 如果没有 roomId,尝试从 profileUrl 重新解析
    if (!roomId) {
      try {
        const info = await parser.resolveFromProfileUrl(streamer.profileUrl);
        roomId = info.roomId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] douyu resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!roomId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取斗鱼房间号，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(roomId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      // getRoomInfo 在播时已附带取流(供快照/开录复用)
      streamUrl = info.flvUrl || null;
      if (living) {
        console.log(`[monitor] douyu detect: ${streamer.name} is LIVE roomId=${roomId}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] douyu check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 在播但流地址缺失(如取流瞬时失败)时补取一次
    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(roomId, ['flv']);
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] douyu getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId,
      streamUrl,
      title,
    });
  }

  /**
   * 虎牙主播监控逻辑
   * 虎牙用真实房间号(roomId)作为稳定标识,通过房间页 + WUP 取流检测
   */
  private async checkHuyaStreamer(streamer: Streamer) {
    const parser = new HuyaParser();

    let roomId: string | null = streamer.roomId;

    // 如果没有 roomId,尝试从 profileUrl 重新解析
    if (!roomId) {
      try {
        const info = await parser.resolveFromProfileUrl(streamer.profileUrl);
        roomId = info.roomId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] huya resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!roomId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取虎牙房间号，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;
    let streamUrl: string | null = null;

    try {
      const info = await parser.getRoomInfo(roomId);
      living = info.living;
      if (info.title) title = info.title;
      if (info.owner) owner = info.owner;
      streamUrl = info.flvUrl || null;
      if (living) {
        console.log(`[monitor] huya detect: ${streamer.name} is LIVE roomId=${roomId}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] huya check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    // 按主播画质设置取流: 非 OD(原画)时按码率上限重新取流,
    // OD 直接复用 getRoomInfo 已获取的地址(避免重复请求)
    if (living && streamer.recordQuality && streamer.recordQuality !== 'OD') {
      try {
        const streams = await parser.getStreams(roomId, ['flv'], streamer.recordQuality);
        const q = streams[0]?.streams[0]?.url || null;
        if (q) streamUrl = q;
      } catch (e) {
        console.warn(
          `[monitor] huya getStreams(${streamer.recordQuality}) failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 缓存/清除在线流地址（供快照端点使用）
    if (living && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled) return;

    // 在播但流地址缺失时补取一次
    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(roomId, ['flv'], streamer.recordQuality);
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        console.warn(
          `[monitor] huya getStreams failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId,
      streamUrl,
      title,
    });
  }

  /**
   * 小红书主播监控逻辑
   */
  /**
   * 该平台主播监控逻辑
   * 该平台的 userId 是稳定的，通过 member/bj API 检测直播状态
   */
  private async checkPandaliveStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('pandalive');
    const parser = new PandaliveParser({ cookie: cookie || undefined });

    let userId: string | null = streamer.userId;
    let avatar = streamer.avatar || '';
    if (!userId) {
      try {
        const info = await parser.resolveFromProfileUrl(
          streamer.profileUrl,
          cookie || undefined,
        );
        userId = info.userId;
        if (info.userId) streamer.userId = info.userId;
        if (info.avatar) avatar = info.avatar;
      } catch (e) {
        console.warn(
          `[monitor] pandalive resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!userId) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 Pandalive 用户ID，请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let title = streamer.title || '';

    try {
      // 公共直播间匿名调用 member/bj 即可检测开播；不在此处请求 live/play，
      // 避免每次轮询消耗一次性主清单 token。
      const info = await getPandaliveInfo(userId, { cookie: cookie || undefined });
      living = info.living;
      if (info.title) title = info.title;
      if (info.avatar) avatar = info.avatar;
      if (living) {
        console.log(`[monitor] pandalive detect: ${streamer.name} is LIVE userId=${userId}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] pandalive check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    if (!living) {
      recorderService.clearOnlineStreamUrl(streamer.id);
      streamerRepo.update(streamer.id, {
        title: title || streamer.title,
        userId,
        avatar: avatar || streamer.avatar,
        lastCheckedAt: nowIso(),
        lastError: '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
        status: 'offline',
        lastLiveAt: streamer.lastLiveAt,
      });
      return;
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      userId,
      avatar: avatar || streamer.avatar,
      lastCheckedAt: nowIso(),
      lastError: null,
      status: 'online',
      lastLiveAt: nowIso(),
    });

    if (!streamer.enabled) return;
    if (recorderService.isRecording(streamer.id)) return;

    let streamUrl: string | null = null;
    let streamError: string | null = null;
    try {
      const cookie = await getPandaliveCookie();
      let streamParser = new PandaliveParser({ cookie: cookie || undefined });
      try {
        const streams = await streamParser.getStreams(
          userId,
          ['hls'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
      } catch (e) {
        const settings = loadSettings();
        const hasAutoLogin = !!(
          settings.pandaliveUsername && settings.pandalivePassword
        );
        if (
          hasAutoLogin &&
          e instanceof PandalivePlayError &&
          (e.code === 'needAdult' || e.code === 'needLogin')
        ) {
          if (getPandaliveLoginState().isAdult === false) {
            throw new Error('PandaLive 账号未完成成人认证，无法录制 19+ 房间');
          }
          const freshCookie = await refreshPandaliveSession();
          streamParser = new PandaliveParser({ cookie: freshCookie });
          const streams = await streamParser.getStreams(
            userId,
            ['hls'],
            streamer.recordQuality,
          );
          streamUrl = streams[0]?.streams[0]?.url || null;
        } else {
          throw e;
        }
      }
      if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } catch (e) {
      streamError = e instanceof Error ? e.message : String(e);
      console.warn(
        `[monitor] pandalive getStreams failed for ${streamer.name}:`,
        streamError,
      );
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: streamError || '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: userId,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台主播监控逻辑
   * 仅 public 状态的公开秀可录制（与 参考实现 一致）
   */
  private async checkStripchatStreamer(streamer: Streamer) {
    const parser = new StripchatParser({ mouflonKeys: getMouflonKeys() });

    let username: string | null = streamer.userId;
    if (!username) {
      try {
        const info = await parser.resolveFromProfileUrl(streamer.profileUrl);
        username = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] stripchat resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!username) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 Stripchat 主播用户名,请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let recordable = true;
    let title = streamer.title || '';
    let roomStatus = streamer.roomStatus || '';
    let streamUrl: string | null = null;
    let liveAvatar: string | null = null;
    let streamError: string | null = null;

    try {
      const info = await parser.getRoomInfo(username, streamer.recordQuality);
      living = info.living;
      recordable = info.recordable !== false;
      if (info.title) title = info.title;
      if (info.roomStatus) roomStatus = info.roomStatus;
      streamUrl = info.m3u8Url || null;
      liveAvatar = info.avatar || null;
      if (living) {
        console.log(`[monitor] stripchat detect: ${streamer.name} is LIVE username=${username}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] stripchat check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    if (living && recordable && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living || !recordable) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomStatus: roomStatus || streamer.roomStatus,
      userId: username,
      avatar: liveAvatar || streamer.avatar,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控,直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled || !recordable) return;

    if (!streamUrl) {
      try {
        const streams = await parser.getStreams(
          username,
          ['hls'],
          streamer.recordQuality,
        );
        streamUrl = streams[0]?.streams[0]?.url || null;
        if (streamUrl) recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
      } catch (e) {
        streamError = e instanceof Error ? e.message : String(e);
        console.warn(
          `[monitor] stripchat getStreams failed for ${streamer.name}:`,
          streamError,
        );
      }
    }

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'online',
        lastError: streamError || '直播中但暂时无法获取播放列表,系统将持续重试',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: username,
      streamUrl,
      title,
    });
  }

  /**
   * 该平台主播监控逻辑
   * 该平台的 username 是稳定标识, 通过 get_edge_hls_url_ajax 检测直播状态
   * 仅 public 公开秀可录制
   */
  private async checkChaturbateStreamer(streamer: Streamer) {
    const parser = new ChaturbateParser();

    let username: string | null = streamer.userId || streamer.roomId;
    if (!username) {
      try {
        const info = await parser.resolveFromProfileUrl(streamer.profileUrl);
        username = info.userId;
        if (info.userId) streamer.userId = info.userId;
      } catch (e) {
        console.warn(
          `[monitor] chaturbate resolve failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    if (!username) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '无法获取 Chaturbate 主播用户名,请确认链接正确',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    let living = false;
    let recordable = true;
    let title = streamer.title || '';
    let roomStatus = streamer.roomStatus || '';
    let streamUrl: string | null = null;
    let liveAvatar: string | null = null;

    try {
      const info = await parser.getRoomInfo(username);
      living = info.living;
      recordable = info.recordable !== false;
      if (info.title) title = info.title;
      if (info.roomStatus) roomStatus = info.roomStatus;
      streamUrl = info.m3u8Url || null;
      liveAvatar = info.avatar || null;
      if (living) {
        console.log(`[monitor] chaturbate detect: ${streamer.name} is LIVE username=${username}`);
      }
    } catch (e) {
      console.warn(
        `[monitor] chaturbate check failed for ${streamer.name}:`,
        e instanceof Error ? e.message : e,
      );
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: e instanceof Error ? e.message : String(e),
        lastCheckedAt: nowIso(),
      });
      return;
    }

    if (living && recordable && streamUrl) {
      recorderService.setOnlineStreamUrl(streamer.id, streamUrl);
    } else if (!living || !recordable) {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomStatus: roomStatus || streamer.roomStatus,
      userId: username,
      avatar: liveAvatar || streamer.avatar,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控,直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !streamer.enabled || !recordable) return;

    if (!streamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId: username,
      streamUrl,
      title,
    });
  }

  private async checkXhsStreamer(streamer: Streamer) {
    const cookie = this.getPlatformCookie('xhs');
    const parser = new XhsParser({ cookie: cookie || undefined });

    let roomId: string | null = streamer.roomId;
    let living = false;
    let title = streamer.title || '';
    let owner = streamer.name;

    // 策略1（首选，无需特殊签名）：始终尝试从用户主页页面检测直播状态
    if (streamer.userId) {
      try {
        const profileLive = await parser.checkLiveFromProfilePage(streamer.userId);
        if (profileLive.living && profileLive.roomId) {
          living = true;
          roomId = profileLive.roomId;
          title = profileLive.title || title;
          if (profileLive.owner) owner = profileLive.owner;
          console.log(`[monitor] profile detect: ${streamer.name} is LIVE roomId=${roomId}`);
        }
      } catch (e) {
        console.warn(
          `[monitor] profile check failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 策略2（增强）：Cookie + redId → usersearch
    if (!living && cookie && streamer.redId) {
      try {
        const live = await parser.checkLiveByRedId(streamer.redId, cookie);
        if (live.living) {
          living = true;
          if (live.roomId) roomId = live.roomId;
          if (live.owner) owner = live.owner;
          console.log(`[monitor] usersearch detect: ${streamer.name} is LIVE roomId=${roomId}`);
        }
      } catch (e) {
        console.warn(
          `[monitor] usersearch failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 策略3（兜底）：有旧 roomId 时用直播页确认
    if (!living && roomId) {
      try {
        const info = await parser.getRoomInfo(roomId);
        if (info.living) {
          living = true;
          if (info.roomId) roomId = info.roomId;
          if (info.title) title = info.title;
          if (info.owner) owner = info.owner;
          console.log(`[monitor] room page detect: ${streamer.name} is LIVE roomId=${roomId}`);
        } else {
          roomId = null;
        }
      } catch (e) {
        // 瞬时网络错误/限流时保留原 roomId：
        // 只有拿到明确的 living=false 才清空，否则存量主播的 roomId 一旦丢失就永远无法再检测开播
        console.warn(
          `[monitor] room page check failed for ${streamer.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }

    // 已检测到直播 + 有 roomId → 补标题
    if (living && roomId) {
      try {
        const info = await parser.getRoomInfo(roomId);
        if (info.title) title = info.title;
        if (info.owner) owner = info.owner;
        living = info.living || living;
      } catch {
        // 已有的检测结果足以继续
      }
    }

    // 在线时获取流地址并缓存（供快照端点使用），离线时清除缓存
    let cachedStreamUrl: string | null = null;
    if (living && roomId) {
      try {
        const streams = await parser.getStreams(roomId, ['flv', 'hls']);
        const stream =
          streams[0]?.streams.find((s) => s.format === 'flv') ||
          streams[0]?.streams[0];
        cachedStreamUrl = stream?.url || null;
        if (cachedStreamUrl) recorderService.setOnlineStreamUrl(streamer.id, cachedStreamUrl);
      } catch { /* ignore */ }
    } else {
      recorderService.clearOnlineStreamUrl(streamer.id);
    }

    streamerRepo.update(streamer.id, {
      title: title || streamer.title,
      roomId,
      lastCheckedAt: nowIso(),
      lastError: living ? null : '暂未检测到开播。系统每轮持续监控，直播开始后自动录制',
      status: living ? 'online' : 'offline',
      lastLiveAt: living ? nowIso() : streamer.lastLiveAt,
    });

    if (!living || !roomId || !streamer.enabled) return;

    if (!cachedStreamUrl) {
      streamerRepo.update(streamer.id, {
        status: 'parse_error',
        lastError: '在播但未解析到流地址',
        lastCheckedAt: nowIso(),
      });
      return;
    }

    const latest = streamerRepo.get(streamer.id)!;
    // 兜底:开录前再次用最新 enabled 校验,防止停止后旧快照自动重启录制
    if (!latest.enabled) return;
    await recorderService.start({
      streamer: latest,
      roomId,
      streamUrl: cachedStreamUrl,
      title,
    });
  }
}

export const monitorService = new MonitorService();
