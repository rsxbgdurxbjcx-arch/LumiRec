/**
 * FFmpeg 输入参数兼容处理(仅该平台的 HLS 输入需要)
 *
 * FFmpeg 7.1 起 hls 解复用器新增 extension_picky 选项(默认开启):分片 URL 的
 * 扩展名与探测到的容器格式不一致时直接拒绝加载。该平台的 HLS 分片扩展名为
 * .m4v(fMP4), 不在 mp4 解复用器的扩展名白名单中, 于是 ffmpeg 在
 * 「Error when loading first segment ... Invalid data found」处失败, 完全无法录制;
 * 需显式传入 -extension_picky 0 关闭该检查。
 *
 * 该选项只存在于 hls 解复用器, 且 6.x 及更早版本没有:若贸然传入, ffmpeg 会以
 * 「Option extension_picky not found」直接退出。因此此处按 ffmpeg 路径探测一次
 * hls 解复用器是否支持该选项, 仅在支持时下发(结果缓存, 每路径只探测一次)。
 */
import { runCommand } from '../utils.js';

const supportCache = new Map<string, Promise<boolean>>();

function detectExtensionPicky(ffmpegPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let output = '';
    const collect = (line: string) => {
      output += line + '\n';
    };
    try {
      const { done } = runCommand(ffmpegPath, ['-hide_banner', '-h', 'demuxer=hls'], {
        onStdout: collect,
        onStderr: collect,
      });
      done
        .then(({ code }) => resolve(code === 0 && output.includes('extension_picky')))
        .catch(() => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

/** 返回关闭 HLS 扩展名严格校验所需的 ffmpeg 输入参数(不支持时为空数组) */
export async function ffmpegHlsCompatArgs(ffmpegPath: string): Promise<string[]> {
  let pending = supportCache.get(ffmpegPath);
  if (!pending) {
    pending = detectExtensionPicky(ffmpegPath);
    supportCache.set(ffmpegPath, pending);
  }
  return (await pending) ? ['-extension_picky', '0'] : [];
}
