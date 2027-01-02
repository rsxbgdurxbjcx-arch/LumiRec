import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { nanoid } from 'nanoid';
import { z } from 'zod';

/**
 * zod 校验失败的默认文案统一中文化。
 * 默认是英文（如 "Expected number, received string"），而各路由的通用 catch 会把
 * e.message 直接透出到界面，所以在入口统一兜底；schema 内自定义过 message 的仍然优先。
 */
const TYPE_NAMES: Record<string, string> = {
  number: '数字',
  integer: '整数',
  string: '文本',
  boolean: '布尔值',
  array: '列表',
  object: '对象',
};

z.setErrorMap((issue) => {
  switch (issue.code) {
    case 'invalid_type':
      if (issue.received === 'undefined' || issue.received === 'null') {
        return { message: '此项不能为空' };
      }
      return { message: `需为${TYPE_NAMES[issue.expected] ?? '正确类型'}` };
    case 'too_small':
      return {
        message:
          issue.type === 'string'
            ? `长度不能少于 ${issue.minimum} 个字符`
            : `不能小于 ${issue.minimum}`,
      };
    case 'too_big':
      return {
        message:
          issue.type === 'string'
            ? `长度不能超过 ${issue.maximum} 个字符`
            : `不能大于 ${issue.maximum}`,
      };
    case 'invalid_enum_value':
    case 'invalid_literal':
      return { message: '取值不在允许范围内' };
    case 'invalid_string':
      return { message: issue.validation === 'email' ? '邮箱格式不正确' : '内容格式不正确' };
    case 'unrecognized_keys':
      return { message: `包含未知字段:${issue.keys.join('、')}` };
    default:
      return { message: '输入不合法' };
  }
});

/**
 * 数字字段：前端输入框被清空时会传空串，这里视为「未提供」而不是报错，
 * 否则 z.number() 会因 received string 让整份配置保存失败。
 */
export function optionalNumber(min: number, max: number) {
  return z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : typeof v === 'string' ? Number(v) : v),
    z.number().int().min(min).max(max).optional(),
  );
}

/**
 * 校验并返回解析结果；失败时抛出带用户可读文案的 Error。
 * zod 的 ZodError.message 是 issues 数组的 JSON，直接 e.message 透出会让用户看到一坨 JSON，
 * 因此统一在抛出口把各条校验文案（schema 里写的就是给用户看的）拼好。
 */
export function parseOrThrow<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const msg = [...new Set(r.error.issues.map((i) => i.message))].join('；');
    throw new Error(msg || '请求参数不合法');
  }
  return r.data;
}

export function nowIso() {
  return new Date().toISOString();
}

export function safeName(input: string, fallback = 'unknown') {
  const cleaned = (input || fallback)
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  // 纯点号名称(如 ".."、".")会被 path.join 当成目录跳转，必须回退，否则会写/删到录制根目录之外
  if (!cleaned || /^\.+$/.test(cleaned)) return fallback;
  return cleaned;
}

/**
 * 主播名称校验：允许中英文、数字、空格与常见符号，禁止路径分隔符、
 * 控制字符和纯点号（".."/"." 会把目录跳转出录制根目录）。
 * 后端存储与前端展示共用同一条规则。
 */
export function isValidStreamerName(name: string): boolean {
  const v = name.trim();
  if (!v || v.length > 80) return false;
  if (/^\.+$/.test(v)) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\\/:*?"<>|\u0000-\u001f]/.test(v);
}

/** 把目录限制在录制根目录内（拒绝 ".." 绕越与符号链接） */
export function isInsideDir(parent: string, target: string): boolean {
  const root = path.resolve(parent);
  const abs = path.resolve(target);
  if (abs === root || !abs.startsWith(root + path.sep)) return false;
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return false;
  } catch {
    // 目标尚不存在：纯路径校验已通过即可
  }
  return true;
}

export function formatStamp(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 03:00:00 / 180 / 180m / 3h → 秒 */
export function parseDurationToSeconds(input: string | number): number {
  if (typeof input === 'number' && Number.isFinite(input)) {
    return Math.max(0, Math.floor(input));
  }
  const s = String(input || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s) * 60; // 纯数字按分钟
  if (/^\d+s$/i.test(s)) return Number(s.slice(0, -1));
  if (/^\d+m$/i.test(s)) return Number(s.slice(0, -1)) * 60;
  if (/^\d+h$/i.test(s)) return Number(s.slice(0, -1)) * 3600;
  const m = s.match(/^(\d+):(\d{2}):(\d{2})$/);
  if (m) {
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  const m2 = s.match(/^(\d+):(\d{2})$/);
  if (m2) {
    return Number(m2[1]) * 60 + Number(m2[2]);
  }
  return 0;
}

export function secondsToHms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(r)}`;
}

/** 文件大小字符串(MB) → 字节数,空字符串返回 0 */
export function parseFileSizeToBytes(input: string | number): number {
  if (typeof input === 'number' && Number.isFinite(input)) {
    return Math.max(0, Math.floor(input * 1024 * 1024));
  }
  const s = String(input || '').trim();
  if (!s) return 0;
  const n = parseFloat(s);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n * 1024 * 1024);
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

export function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/**
 * 获取目录所在文件系统的剩余可用字节数。
 * statfs 不可用(如某些受限容器/非 POSIX 文件系统)时返回 Number.MAX_SAFE_INTEGER,
 * 表示"不限制",避免误报磁盘不足。
 */
export function getDiskFreeBytes(dir: string): number {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/**
 * 磁盘空间信息（录制目录所在分区），取值与 参考实现 一致：
 * total = blocks * bsize、available = bavail * bsize、used = total - available。
 * 目录不存在时向上找已存在的父目录；完全取不到时返回 null（前端隐藏监控条）。
 */
export function getDiskSpace(dir: string): { totalBytes: number; usedBytes: number; availableBytes: number } | null {
  let target = dir;
  for (let i = 0; i < 20; i++) {
    if (pathExists(target)) break;
    const parent = path.dirname(target);
    if (!parent || parent === target) break;
    target = parent;
  }
  try {
    const st = fs.statfsSync(target);
    const bsize = Number(st.bsize);
    const totalBytes = Number(st.blocks) * bsize;
    const availableBytes = Number(st.bavail) * bsize;
    if (!totalBytes) return null;
    return { totalBytes, usedBytes: Math.max(0, totalBytes - availableBytes), availableBytes };
  } catch {
    return null;
  }
}

export function pathExists(p: string) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function whichSync(cmd: string): boolean {
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
    return pathExists(cmd);
  }
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE').split(';')
      : [''];
  const paths = (process.env.PATH || '').split(path.delimiter);
  for (const dir of paths) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      if (pathExists(full)) return true;
    }
  }
  return false;
}

export function runCommand(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onStdout?: (line: string) => void;
    onStderr?: (line: string) => void;
  } = {},
): {
  child: ReturnType<typeof spawn>;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
} {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const bind = (
    stream: NodeJS.ReadableStream | null,
    cb?: (line: string) => void,
  ) => {
    if (!stream || !cb) return;
    let buf = '';
    stream.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      // 同时识别 \r\n / \n / \r 三种行分隔符:
      // rclone 的 --stats-one-line 每 1 秒以回车符 \r 覆盖输出单行(不以 \n 结尾),
      // 若只按 \n 切分,实时进度行会全部滞留缓冲区、直到进程结束才触发一次,
      // 导致"处理中"卡片永远收不到真实上传进度/速度/进度条。
      const lines = buf.split(/\r\n|\n|\r/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) cb(line);
      }
    });
    stream.on('end', () => {
      if (buf.trim() && cb) cb(buf);
    });
  };

  bind(child.stdout, opts.onStdout);
  bind(child.stderr, opts.onStderr);

  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', () => resolve({ code: 1, signal: null }));
  });

  return { child, done };
}

export function newId(prefix: string) {
  return `${prefix}_${nanoid(10)}`;
}

export function assert(assertion: unknown, msg?: string): asserts assertion {
  if (!assertion) {
    throw new Error(msg);
  }
}

/**
 * 视频文件对应的同名侧车文件：预览图(.webp/.jpg/.png)与弹幕 XML。
 * 三者与视频同名、仅扩展名不同（分别由预览图生成与弹幕录制产生）。
 */
export function sidecarPaths(filePath: string): string[] {
  const base = filePath.replace(/\.[^./\\]+$/, '');
  return [`${base}.webp`, `${base}.jpg`, `${base}.png`, `${base}.xml`];
}

/**
 * 删除视频的同名侧车文件(预览图/弹幕 XML)，返回实际删除的路径。
 * 文件不存在或删除失败都静默跳过，不影响调用方主流程。
 */
export function removeSidecars(filePath: string): string[] {
  const removed: string[] = [];
  for (const candidate of sidecarPaths(filePath)) {
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.unlinkSync(candidate);
      removed.push(candidate);
    } catch {
      // ignore: 侧车文件清理失败不影响主流程
    }
  }
  return removed;
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
