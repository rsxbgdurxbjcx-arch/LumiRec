import { ref } from 'vue';
import enUS from './locales/en-US';
import zhCN from './locales/zh-CN';
import zhTW from './locales/zh-TW';
import jaJP from './locales/ja-JP';
import koKR from './locales/ko-KR';

export type LocaleCode = 'en-US' | 'zh-CN' | 'zh-TW' | 'ja-JP' | 'ko-KR';

/** 默认界面语言：English */
export const DEFAULT_LOCALE: LocaleCode = 'en-US';
const STORAGE_KEY = 'lumirec_locale';

type Dict = { [key: string]: unknown };
const messages: Record<LocaleCode, Dict> = {
  'en-US': enUS as Dict,
  'zh-CN': zhCN as Dict,
  'zh-TW': zhTW as Dict,
  'ja-JP': jaJP as Dict,
  'ko-KR': koKR as Dict,
};

const LOCALE_CODES: readonly LocaleCode[] = ['en-US', 'zh-CN', 'zh-TW', 'ja-JP', 'ko-KR'];

function readStoredLocale(): LocaleCode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (LOCALE_CODES.includes(stored as LocaleCode)) return stored as LocaleCode;
  } catch {
    // localStorage 不可用时使用默认语言
  }
  return DEFAULT_LOCALE;
}

export const locale = ref<LocaleCode>(readStoredLocale());

export const LOCALE_OPTIONS: ReadonlyArray<{ value: LocaleCode; label: string }> = [
  { value: 'en-US', label: 'English' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'ja-JP', label: '日本語' },
  { value: 'ko-KR', label: '한국어' },
];

function lookup(dict: Dict, key: string): string | undefined {
  let current: unknown = dict;
  for (const part of key.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Dict)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

/** 按当前语言取文案；缺失时回退英文，最后回退 key */
export function t(key: string, params?: Record<string, string | number>): string {
  const message =
    lookup(messages[locale.value], key) ??
    lookup(messages[DEFAULT_LOCALE], key) ??
    key;
  if (!params) return message;
  return message.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

function applyDocumentLang(): void {
  if (typeof document === 'undefined') return;
  const lang: Record<LocaleCode, string> = {
    'en-US': 'en',
    'zh-CN': 'zh-CN',
    'zh-TW': 'zh-TW',
    'ja-JP': 'ja',
    'ko-KR': 'ko',
  };
  document.documentElement.lang = lang[locale.value];
}

export function setLocale(code: LocaleCode, persist = true): void {
  locale.value = code;
  applyDocumentLang();
  if (!persist) return;
  try {
    localStorage.setItem(STORAGE_KEY, code);
  } catch {
    // 隐私模式下写入失败时仍保留本次会话内的语言选择
  }
}

/** 是否已完成首次语言选择 */
export function hasStoredLocale(): boolean {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return !!stored && LOCALE_CODES.includes(stored as LocaleCode);
  } catch {
    return false;
  }
}

/**
 * 服务端返回的常见中文错误提示：其他界面语言下转为对应语言。
 * 未命中的文案保持原样，避免误解码业务信息。
 */
export function localizeServerMessage(text: string): string {
  if (locale.value === 'zh-CN' || !text) return text;
  const value = text.trim();

  const localizedErrors: Partial<Record<LocaleCode, Record<string, string>>> = {
    'zh-TW': {
      账号或密码错误: '帳號或密碼錯誤。',
      请输入账号: '請輸入帳號。',
      请输入当前密码: '請輸入目前密碼。',
      当前密码错误: '目前密碼錯誤。',
      '账号不能包含空白字符': '帳號不能包含空白字元。',
      '账号长度不能超过 64 个字符': '帳號長度不能超過 64 個字元。',
      '密码长度不能超过 128 个字符': '密碼長度不能超過 128 個字元。',
      '账号和密码均未修改': '帳號和密碼均未修改。',
      账号不存在或已被禁用: '帳號不存在或已被停用。',
      '该账号已被禁用，如有疑问请联系管理员': '此帳號已被停用，如有疑問請聯絡管理員。',
      缺少令牌: '缺少驗證權杖。',
      '令牌无效或已过期，请重新登录': '驗證權杖無效或已過期，請重新登入。',
      请输入密码: '請輸入密碼。',
      未登录: '尚未登入。',
      '登录失败，请稍后重试': '登入失敗，請稍後再試。',
      文件不存在: '檔案不存在。',
      当前无可用直播流: '目前沒有可用的直播串流。',
      SOOP密码错误: 'SOOP 密碼錯誤。',
      SOOP账号不存在: '找不到 SOOP 帳號。',
      'SOOP 登录失败: 未返回有效的 Cookie': 'SOOP 登入失敗：未傳回有效的 Cookie。',
    },
    'ja-JP': {
      账号或密码错误: 'アカウントまたはパスワードが正しくありません。',
      请输入账号: 'アカウントを入力してください。',
      请输入当前密码: '現在のパスワードを入力してください。',
      当前密码错误: '現在のパスワードが正しくありません。',
      '账号不能包含空白字符': 'アカウントに空白文字は使用できません。',
      '账号长度不能超过 64 个字符': 'アカウントは 64 文字以内で入力してください。',
      '密码长度不能超过 128 个字符': 'パスワードは 128 文字以内で入力してください。',
      '账号和密码均未修改': 'アカウントもパスワードも変更されていません。',
      账号不存在或已被禁用: 'アカウントが存在しないか、無効化されています。',
      '该账号已被禁用，如有疑问请联系管理员': 'このアカウントは無効化されています。管理者にお問い合わせください。',
      缺少令牌: '認証トークンがありません。',
      '令牌无效或已过期，请重新登录': 'トークンが無効または期限切れです。再度ログインしてください。',
      请输入密码: 'パスワードを入力してください。',
      未登录: 'ログインしていません。',
      '登录失败，请稍后重试': 'ログインに失敗しました。後でもう一度お試しください。',
      文件不存在: 'ファイルが見つかりません。',
      当前无可用直播流: '現在利用可能なライブストリームがありません。',
      SOOP密码错误: 'SOOP のパスワードが正しくありません。',
      SOOP账号不存在: 'SOOP アカウントが見つかりません。',
      'SOOP 登录失败: 未返回有效的 Cookie': 'SOOP ログインに失敗しました：有効な Cookie が返されませんでした。',
    },
    'ko-KR': {
      账号或密码错误: '계정 또는 비밀번호가 올바르지 않습니다.',
      请输入账号: '계정을 입력하세요.',
      请输入当前密码: '현재 비밀번호를 입력하세요.',
      当前密码错误: '현재 비밀번호가 올바르지 않습니다.',
      '账号不能包含空白字符': '계정에는 공백 문자를 포함할 수 없습니다.',
      '账号长度不能超过 64 个字符': '계정은 64자를 초과할 수 없습니다.',
      '密码长度不能超过 128 个字符': '비밀번호는 128자를 초과할 수 없습니다.',
      '账号和密码均未修改': '계정과 비밀번호가 모두 변경되지 않았습니다.',
      账号不存在或已被禁用: '계정이 존재하지 않거나 비활성화되었습니다.',
      '该账号已被禁用，如有疑问请联系管理员': '이 계정은 비활성화되었습니다. 관리자에게 문의하세요.',
      缺少令牌: '인증 토큰이 없습니다.',
      '令牌无效或已过期，请重新登录': '토큰이 유효하지 않거나 만료되었습니다. 다시 로그인하세요.',
      请输入密码: '비밀번호를 입력하세요.',
      未登录: '로그인하지 않았습니다.',
      '登录失败，请稍后重试': '로그인에 실패했습니다. 나중에 다시 시도하세요.',
      文件不存在: '파일을 찾을 수 없습니다.',
      当前无可用直播流: '현재 사용 가능한 라이브 스트림이 없습니다.',
      SOOP密码错误: 'SOOP 비밀번호가 올바르지 않습니다.',
      SOOP账号不存在: 'SOOP 계정을 찾을 수 없습니다.',
      'SOOP 登录失败: 未返回有效的 Cookie': 'SOOP 로그인에 실패했습니다: 유효한 쿠키가 반환되지 않았습니다.',
    },
  };

  const localized = localizedErrors[locale.value as LocaleCode]?.[value];
  if (localized) return localized;

  const exact: Record<string, string> = {
    账号或密码错误: 'Incorrect account or password.',
    请输入账号: 'Enter your account.',
    请输入当前密码: 'Enter your current password.',
    当前密码错误: 'Current password is incorrect.',
    '账号不能包含空白字符': 'The account must not contain whitespace.',
    '账号长度不能超过 64 个字符': 'The account must be 64 characters or fewer.',
    '密码长度不能超过 128 个字符': 'The password must be 128 characters or fewer.',
    '账号和密码均未修改': 'No changes were made to the account or password.',
    账号不存在或已被禁用: 'The account does not exist or has been disabled.',
    '该账号已被禁用，如有疑问请联系管理员': 'This account has been disabled. Contact support if you need help.',
    缺少令牌: 'Missing authentication token.',
    '令牌无效或已过期，请重新登录': 'Your token is invalid or has expired. Sign in again.',
    请输入密码: 'Enter your password.',
    未登录: 'Not signed in.',
    '登录失败，请稍后重试': 'Sign-in failed. Try again later.',
    文件不存在: 'File not found.',
    当前无可用直播流: 'No live stream is currently available.',
    SOOP密码错误: 'Incorrect SOOP password.',
    SOOP账号不存在: 'SOOP account not found.',
    'SOOP 登录失败: 未返回有效的 Cookie': 'SOOP sign-in failed: no valid cookie was returned.',
  };
  if (exact[value]) return exact[value];
  if (value.startsWith('账号或密码错误')) return exact['账号或密码错误'];
  if (value.startsWith('该账号已被禁用')) return exact['该账号已被禁用，如有疑问请联系管理员'];

  const rate = value.match(/^登录尝试次数过多[，,]\s*请\s*(\d+)\s*分钟后再试$/);
  if (rate) {
    if (locale.value === 'zh-TW') return `登入嘗試次數過多，請 ${rate[1]} 分鐘後再試。`;
    if (locale.value === 'ja-JP') return `ログイン試行回数が多すぎます。${rate[1]} 分後にもう一度お試しください。`;
    if (locale.value === 'ko-KR') return `로그인 시도가 너무 많습니다. ${rate[1]}분 후 다시 시도하세요.`;
    return `Too many sign-in attempts. Try again in ${rate[1]} minute${rate[1] === '1' ? '' : 's'}.`;
  }
  const soop = value.match(/^SOOP 登录失败[:：]\s*(.+)$/);
  if (soop) return `SOOP sign-in failed: ${soop[1]}`;
  const cloud = value.match(/^网盘登录失败[:：]\s*(.+)$/);
  if (cloud) return `Cloud storage sign-in failed: ${cloud[1]}`;

  return text;
}

applyDocumentLang();
