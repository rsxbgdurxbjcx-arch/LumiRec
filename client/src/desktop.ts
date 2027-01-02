/**
 * 「桌面端网站」模式检测。
 *
 * 手机浏览器开启「桌面端网站」(Request Desktop Site) 时,会把 UA 切换为
 * 桌面浏览器的 UA(不再包含 Android / iPhone / Mobile 等标记);
 * 桌面浏览器访问时 UA 本身就是桌面 UA。
 *
 * 因此按 UA 判定即可:
 * - 正常移动端 UA → false(展示移动端 UI,完全不变)
 * - 桌面 UA(桌面浏览器 / 手机浏览器桌面模式 / iPad 默认桌面模式) → true
 *
 * 注意:仅用于启动时一次性判定(UA 在会话内不会变化)。
 */
const MOBILE_UA =
  /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony|Windows Phone|IEMobile|BlackBerry|Opera Mini/i;

export function isDesktopSite(): boolean {
  return !MOBILE_UA.test(navigator.userAgent || '');
}
