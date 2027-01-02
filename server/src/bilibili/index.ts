/** B 站模块导出 */
export { BilibiliParser } from "./parser.js";
export {
  roomInit,
  masterInfo,
  h5InfoByRoom,
  legacyPlayUrl,
  getRoomPlayInfo,
  getRoomIdByUid,
  resolveShortURL,
} from "./api.js";
export { getInfo, getStream, getInfoAndStream, selectCandidate } from "./stream.js";
export type { BiliGetInfoResult, BiliStreamResult } from "./stream.js";
export type * from "./types.js";
