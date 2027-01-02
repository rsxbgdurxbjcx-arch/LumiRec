/**
 * 各平台直播流 CDN 浏览器特征请求头 — 录制(recorder)与快照(streamers)共用
 *
 * 部分平台 CDN 对 FLV/HLS 拉流校验 Referer/Origin/UA:
 * - 缺失时直接 403(B 站 pt=html5 流的部分节点);
 * - 或数秒内被服务端掐断(虎牙 FLV 长连接)。
 *
 * 返回可直接展开进 ffmpeg 参数数组的 ['-headers', '...'](无头时为空数组)。
 * 统一在此构造, 避免录制与快照两处逻辑漂移。
 */
import type { Platform } from '../types.js';
import {
  PANDALIVE_ORIGIN,
  PANDALIVE_USER_AGENT,
} from '../pandalive/constants.js';

export function buildPlatformHeaderArgs(
  platform: Platform | undefined,
  cookie?: string,
): string[] {
  const headerLines: string[] = [];

  if (platform === 'pandalive') {
    // IVS CDN 强制校验 Origin，且仅接受不带 www 的 https://pandalive.co.kr；
    // 媒体请求不能携带 Cookie（携带 Cookie 会返回 403）
    headerLines.push(
      `Referer: ${PANDALIVE_ORIGIN}/`,
      `Origin: ${PANDALIVE_ORIGIN}`,
      `User-Agent: ${PANDALIVE_USER_AGENT}`,
      'Accept: */*',
    );
  } else if (platform === 'stripchat') {
    // 该平台: CDN HLS 分片需要 Referer 与浏览器 UA
    headerLines.push(
      'Referer: https://stripchat.com/',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    );
  } else if (platform === 'chaturbate') {
    // 该平台: LL-HLS master/分片来自平台 CDN, 携带 Referer 与浏览器 UA
    headerLines.push(
      'Referer: https://chaturbate.com/',
      'Origin: https://chaturbate.com',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
    );
  } else if (platform === 'huya') {
    // 虎牙:FLV 长连接校验浏览器特征头, 缺失时数秒内即被掐断
    headerLines.push(
      'Referer: https://www.huya.com/',
      'Origin: https://www.huya.com',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept: */*',
    );
  } else if (platform === 'bilibili') {
    // B 站:pt=html5 的 FLV 流部分 CDN 节点校验浏览器特征头，缺失时直接 403
    // (与官方网页端保持一致)；2K/4K 流的 CDN 还会校验 Cookie，
    // 不携带时表现为拉流直接失败
    headerLines.push(
      'Referer: https://live.bilibili.com',
      'Origin: https://live.bilibili.com',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    );
    if (cookie && cookie.trim()) {
      headerLines.push(`Cookie: ${cookie.trim()}`);
    }
  } else if (platform === 'tiktok') {
    // 该平台 CDN 校验 Referer/UA, 缺失时可能 403 或返回空流
    headerLines.push(
      'Referer: https://www.tiktok.com/',
      'Origin: https://www.tiktok.com',
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
    );
  }

  if (headerLines.length === 0) return [];
  return ['-headers', `${headerLines.join('\r\n')}\r\n`];
}
