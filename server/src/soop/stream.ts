/**
 * 该平台 (formerly 该平台) 直播流解析逻辑
 *
 * 关键实现细节:
 * 1. 通过 get_station_status 获取主播昵称
 * 2. 调用 player_live_api (type='') 获取 RESULT / VIEWPRESET / TITLE / BNO
 * 3. 若 RESULT 不在 [0,1]，尝试登录后重试
 * 4. 若 VIEWPRESET 存在 (表示在直播):
 *    a. 调用 broad_stream_assign 获取 view_url
 *    b. 调用 player_live_api (type='aid') 获取 AID
 *    c. m3u8_url = view_url + '?aid=' + AID
 *    d. 解析 master m3u8 获取 play_url_list (各画质子流 URL)
 * 5. 根据画质从 play_url_list 选择对应的子流 URL 作为录制地址
 *
 * 重要: 不检测 geo_cc 地理位置限制。
 */
import {
  fetchStationAvatar,
  fetchStationStatus,
  fetchStreamUrl,
  loginSoop,
  selectQualityUrl,
  SoopAuthError,
} from "./api.js";
import { recordSoopLoginFailure, recordSoopLoginSuccess } from "./login-state.js";
import { SoopQualityDesc, SoopQualityMappingBit } from "./types.js";

export interface SoopGetInfoResult {
  living: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  userId: string;
  bno: string;
}

export interface SoopStreamResult {
  url: string;
  name: string;
  quality: string;
  bitrate: number;
}

/**
 * 获取该平台直播间完整信息
 *
 * 流程:
 * 1. 调用 get_station_status 获取主播昵称
 * 2. 调用 player_live_api 获取直播状态
 * 3. 若 RESULT 不在 [0,1]，尝试登录后重试
 * 4. 通过 VIEWPRESET 判断是否在直播
 */
export async function getInfo(
  bjId: string,
  opts: { cookie?: string; username?: string; password?: string } = {},
): Promise<SoopGetInfoResult> {
  // Step 1: 校验频道是否存在, 并取主播昵称
  // get_station_status 对不存在的 ID 返回 RESULT=0(存在的频道为 1),
  // 与"存在但未开播"(RESULT=1 且无 VIEWPRESET) 区分开, 因此这里直接抛错,
  // 避免随意填写 ID 也能添加主播(与该平台 / 该平台行为一致)
  const station = await fetchStationStatus(bjId, opts.cookie);
  const stationResult = Number(station.RESULT);
  if (stationResult !== 1) {
    throw new Error(
      stationResult === 0
        ? `SOOP 频道不存在或无法访问: ${bjId}`
        : `SOOP 频道无法访问(RESULT=${station.RESULT ?? "空"}): ${bjId}`,
    );
  }
  const owner = String(station.DATA?.user_nick || bjId);

  // Step 1.5: 获取主播头像 (该平台头像 CDN 规范拼接, 无需调用接口)
  // 规范: 接口地址
  let avatar = "";
  try {
    avatar = fetchStationAvatar(bjId);
  } catch (e) {
    console.warn(`[soop] 获取头像失败: ${e instanceof Error ? e.message : e}`);
  }

  // Step 2: 调用 player_live_api 获取直播信息
  let streamResult;
  try {
    streamResult = await fetchStreamUrl(bjId, opts.cookie);
  } catch (e) {
    console.warn(`[soop] fetchStreamUrl 失败: ${e instanceof Error ? e.message : e}`);
    streamResult = {
      m3u8Url: null,
      playUrlList: [],
      title: "",
      broadNo: "",
      result: -1,
      isLive: false,
    };
  }

  // Step 3: 若 RESULT 不在 [0,1]，尝试登录后重试
  if (
    streamResult.result !== 0 &&
    streamResult.result !== 1 &&
    opts.username &&
    opts.password
  ) {
    console.log("[soop] RESULT 不在 [0,1], 尝试登录后重试...");
    try {
      const loginCookie = await loginSoop(opts.username, opts.password);
      recordSoopLoginSuccess();
      const mergedCookie = [opts.cookie, loginCookie]
        .filter(Boolean)
        .join("; ")
        .trim();
      streamResult = await fetchStreamUrl(bjId, mergedCookie || undefined);
    } catch (e) {
      if (e instanceof SoopAuthError) recordSoopLoginFailure(e.message);
      console.warn(`[soop] 登录后重试失败: ${e instanceof Error ? e.message : e}`);
    }
  }

  return {
    living: streamResult.isLive,
    owner,
    title: streamResult.title || "",
    roomId: streamResult.broadNo || bjId,
    avatar,
    cover: "",
    userId: bjId,
    bno: streamResult.broadNo,
  };
}

/**
 * 获取流地址（对外主入口）
 *
 * 流程:
 * 1. 调用 player_live_api 获取 RESULT / BNO / VIEWPRESET
 * 2. 若 RESULT 不在 [0,1]，尝试登录后重试
 * 3. 若 VIEWPRESET 存在 (在直播):
 *    a. 获取 CDN URL (broad_stream_assign)
 *    b. 获取 AID (player_live_api type='aid')
 *    c. 构建 m3u8_url
 *    d. 解析 master m3u8 获取 play_url_list
 * 4. 根据画质从 play_url_list 选择录制地址
 *    - 优先使用选中画质的子流 URL
 *    - 若解析失败则回退到 master m3u8 URL
 */
export async function getStream(opts: {
  bjId: string;
  quality?: string;
  cookie?: string;
  username?: string;
  password?: string;
}): Promise<SoopStreamResult> {
  const desiredQuality = opts.quality || "OD";
  const bjId = opts.bjId;

  // 调用 fetchStreamUrl 获取流地址
  let streamResult = await fetchStreamUrl(bjId, opts.cookie);

  // 若 RESULT 不在 [0,1]，尝试登录后重试
  if (
    streamResult.result !== 0 &&
    streamResult.result !== 1 &&
    opts.username &&
    opts.password
  ) {
    console.log("[soop] getStream: RESULT 不在 [0,1], 尝试登录...");
    try {
      const loginCookie = await loginSoop(opts.username, opts.password);
      const mergedCookie = [opts.cookie, loginCookie]
        .filter(Boolean)
        .join("; ")
        .trim();
      streamResult = await fetchStreamUrl(bjId, mergedCookie || undefined);
    } catch (e) {
      throw new Error(
        `SOOP 获取流地址失败（登录后仍失败）: ${e instanceof Error ? e.message : e}`
      );
    }
  }

  if (!streamResult.m3u8Url) {
    if (streamResult.result !== 0 && streamResult.result !== 1) {
      throw new Error(
        `SOOP 获取流地址失败: RESULT=${streamResult.result}，可能需要登录或主播未开播`
      );
    }
    throw new Error("SOOP 主播未开播或无法获取流地址");
  }

  // 根据画质选择录制地址
  // 优先使用 play_url_list 中选中画质的子流 URL
  let recordUrl = streamResult.m3u8Url;
  if (streamResult.playUrlList.length > 0) {
    const selectedUrl = selectQualityUrl(streamResult.playUrlList, desiredQuality);
    if (selectedUrl) {
      recordUrl = selectedUrl;
      console.log(`[soop] 选中画质 ${desiredQuality} 的子流 URL: ${recordUrl.slice(0, 80)}...`);
    }
  }

  const qualityDesc = SoopQualityDesc[desiredQuality] || desiredQuality;
  const bitrate = SoopQualityMappingBit[desiredQuality] || 0;

  return {
    url: recordUrl,
    name: qualityDesc,
    quality: desiredQuality,
    bitrate,
  };
}

/**
 * 一次性获取直播信息和流地址
 */
export async function getInfoAndStream(
  bjId: string,
  opts: { cookie?: string; quality?: string; username?: string; password?: string } = {},
): Promise<{ info: SoopGetInfoResult; stream: SoopStreamResult | null }> {
  const desiredQuality = opts.quality || "OD";
  const info = await getInfo(bjId, opts);

  let stream: SoopStreamResult | null = null;
  if (info.living) {
    try {
      stream = await getStream({
        bjId,
        quality: desiredQuality,
        cookie: opts.cookie,
        username: opts.username,
        password: opts.password,
      });
    } catch (e) {
      console.warn(
        `[soop] 流地址获取失败:`,
        e instanceof Error ? e.message : e,
      );
    }
  }

  return { info, stream };
}

/**
 * 获取该平台用户直播状态
 */
export async function getUserLiveStatus(
  bjId: string,
  cookie?: string,
): Promise<{ name: string; living: boolean; userId: string }> {
  const info = await getInfo(bjId, { cookie });
  return {
    name: info.owner,
    living: info.living,
    userId: info.userId,
  };
}
