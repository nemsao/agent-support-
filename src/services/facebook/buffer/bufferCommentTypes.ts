/**
 * Config for answering Facebook Page comments through Buffer Community.
 * Ported from tools/buffer-community (validateConfig) and extended with
 * the AI reply source and the approval mode.
 */
export interface BufferReplyRule {
  keywords: string[];
  /** Empty reply = skip comments matching this rule. */
  reply: string;
}

export type BufferCommentMode = 'preview' | 'approve' | 'auto';

/** A Facebook Page connected in Buffer (a Buffer "channel"), picked by the user. */
export interface BufferPage {
  channelId: string;
  name: string;
  /** Page ID as it appears in comment links; detected from the first comments seen. */
  facebookPageId: string;
  enabled: boolean;
}

export interface BufferCommentConfig {
  enabled: boolean;
  /** Pages to answer; each one is scanned in channel scope. */
  pages: BufferPage[];
  /**
   * The fields below describe ONE scan target. The worker fills them per Page
   * via pageScope(); stored values only matter for configs saved before pages.
   * post = one Buffer post; channel = every post of the Page (List view).
   */
  scope: 'post' | 'channel';
  communityUrl: string;
  facebookPostUrl: string;
  facebookPageId: string;
  pageName: string;
  /** preview = drafts only; approve = send drafts a human approved; auto = send every draft. */
  mode: BufferCommentMode;
  /** '' = no AI, only rules and defaultReply. */
  assistantId: string;
  /** Wording the AI uses to move price questions to the inbox. */
  quoteHint: string;
  defaultReply: string;
  rules: BufferReplyRule[];
  maxRepliesPerRun: number;
  maxRepliesPerDay: number;
  pollSeconds: number;
  maxScrollPages: number;
  confirmationTimeoutMs: number;
  headless: boolean;
  /** Chrome executable; '' = installed Google Chrome. */
  chromePath: string;
}

export const DEFAULT_BUFFER_COMMENT_CONFIG: BufferCommentConfig = {
  enabled: false,
  pages: [],
  scope: 'channel',
  communityUrl: '',
  facebookPostUrl: '',
  facebookPageId: '',
  pageName: '',
  mode: 'approve',
  assistantId: '',
  quoteHint: 'Bạn inbox page giúp mình để được báo giá chi tiết nhé ạ.',
  defaultReply: 'Cảm ơn bạn đã quan tâm bài viết của mình nhé!',
  rules: [],
  maxRepliesPerRun: 3,
  maxRepliesPerDay: 30,
  pollSeconds: 120,
  maxScrollPages: 100,
  confirmationTimeoutMs: 45000,
  headless: true,
  chromePath: '',
};

/** Merge stored/partial input over defaults. Never throws; see validateBufferConfig. */
export function normalizeBufferCommentConfig(input: any): BufferCommentConfig {
  const d = DEFAULT_BUFFER_COMMENT_CONFIG;
  const src = input && typeof input === 'object' ? input : {};
  const int = (value: any, fallback: number, min: number, max: number) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const str = (value: any, fallback: string) => typeof value === 'string' ? value.trim() : fallback;
  const pages: BufferPage[] = [];
  for (const item of Array.isArray(src.pages) ? src.pages : []) {
    const channelId = String(item?.channelId || '');
    if (!/^[a-f\d]+$/.test(channelId) || pages.some(p => p.channelId === channelId)) continue;
    pages.push({
      channelId, name: String(item?.name || '').trim(),
      facebookPageId: /^\d+$/.test(String(item?.facebookPageId || '')) ? String(item.facebookPageId) : '',
      enabled: item?.enabled === true,
    });
  }
  // Configs saved before the Page picker: keep the one channel link the user pasted.
  const legacy = String(src.communityUrl || '').match(/^https:\/\/publish\.buffer\.com\/channels\/([a-f\d]+)\/community\/?$/);
  if (!pages.length && legacy) {
    const name = String(src.pageName || '').trim();
    pages.push({ channelId: legacy[1], name: /^https?:/i.test(name) ? '' : name,
      facebookPageId: /^\d+$/.test(String(src.facebookPageId || '')) ? String(src.facebookPageId) : '', enabled: true });
  }
  return {
    enabled: src.enabled === true,
    pages,
    scope: scopeFromUrl(str(src.communityUrl, '')) || (src.scope === 'post' ? 'post' : 'channel'),
    communityUrl: str(src.communityUrl, d.communityUrl),
    facebookPostUrl: str(src.facebookPostUrl, d.facebookPostUrl),
    facebookPageId: str(src.facebookPageId, d.facebookPageId),
    // A pasted link is not a Page name (Buffer shows the plain name in its h1).
    pageName: /^https?:\/\//i.test(str(src.pageName, '')) ? '' : str(src.pageName, d.pageName),
    mode: ['preview', 'approve', 'auto'].includes(src.mode) ? src.mode : d.mode,
    assistantId: str(src.assistantId, d.assistantId),
    quoteHint: str(src.quoteHint, d.quoteHint),
    defaultReply: typeof src.defaultReply === 'string' ? src.defaultReply : d.defaultReply,
    rules: Array.isArray(src.rules) ? src.rules.map((rule: any) => ({
      keywords: Array.isArray(rule?.keywords) ? rule.keywords.map((k: any) => String(k).trim()).filter(Boolean) : [],
      reply: typeof rule?.reply === 'string' ? rule.reply : '',
    })).filter((rule: BufferReplyRule) => rule.keywords.length) : [],
    maxRepliesPerRun: int(src.maxRepliesPerRun, d.maxRepliesPerRun, 1, 100),
    maxRepliesPerDay: int(src.maxRepliesPerDay, d.maxRepliesPerDay, 1, 1000),
    pollSeconds: int(src.pollSeconds, d.pollSeconds, 30, 24 * 3600),
    maxScrollPages: int(src.maxScrollPages, d.maxScrollPages, 1, 100),
    confirmationTimeoutMs: int(src.confirmationTimeoutMs, d.confirmationTimeoutMs, 1000, 300000),
    headless: src.headless !== false,
    chromePath: str(src.chromePath, d.chromePath),
  };
}

export const communityUrlFor = (channelId: string) => `https://publish.buffer.com/channels/${channelId}/community`;

/** Effective single-target config for scanning one Page in channel (List view) scope. */
export function pageScope(config: BufferCommentConfig, page: BufferPage): BufferCommentConfig {
  return { ...config, scope: 'channel', communityUrl: communityUrlFor(page.channelId), facebookPostUrl: '',
    facebookPageId: page.facebookPageId, pageName: page.name };
}

export function postIdentity(value: string): { pageId: string; postId: string } {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !['www.facebook.com', 'facebook.com'].includes(url.hostname)) {
    throw new Error('facebookPostUrl phải là URL HTTPS của facebook.com.');
  }
  const match = url.pathname.match(/^\/(\d+)\/posts\/(\d+)\/?$/);
  if (!match) throw new Error('Dùng URL Facebook dạng /PAGE_ID/posts/POST_ID.');
  return { pageId: match[1], postId: match[2] };
}

/** The pasted link decides the scope: /community/by-post/ID = one post, /channels/ID/community = the whole Page. */
export function scopeFromUrl(value: string): 'post' | 'channel' | null {
  try {
    const { pathname } = new URL(value);
    if (/\/community\/by-post\/[a-f\d]+\/?$/.test(pathname)) return 'post';
    if (/^\/channels\/[a-f\d]+\/community\/?$/.test(pathname)) return 'channel';
  } catch {}
  return null;
}

/** Only the Community link; enough to open the login window and auto-detect the Page. */
export function validateCommunityUrl(config: BufferCommentConfig): void {
  if (!config.communityUrl) throw new Error('Chưa nhập link Buffer Community (mục 1. Kết nối Buffer).');
  let url: URL;
  try { url = new URL(config.communityUrl); } catch { throw new Error(`Link Buffer Community không hợp lệ: ${config.communityUrl}`); }
  const channelMode = config.scope === 'channel';
  const pattern = channelMode ? /^\/channels\/[a-f\d]+\/community\/?$/ :
    /^\/(?:channels\/[a-f\d]+\/)?community\/by-post\/[a-f\d]+\/?$/;
  if (url.origin !== 'https://publish.buffer.com' || url.username || url.password || !pattern.test(url.pathname)) {
    throw new Error('Link cần dạng https://publish.buffer.com/channels/CHANNEL_ID/community (cả Page) hoặc .../community/by-post/POST_ID (một bài).');
  }
}

/** Scope checks from the CLI tool: refuse anything that is not exactly one Page/post. */
export function validateBufferConfig(config: BufferCommentConfig): BufferCommentConfig {
  validateCommunityUrl(config);
  const detectHint = 'Bấm "Đăng nhập Buffer" để app tự đọc, hoặc nhập trong "Nâng cao".';
  if (!config.pageName.trim()) throw new Error(`Chưa có tên Page. ${detectHint}`);
  if (config.scope === 'channel') {
    if (!/^\d+$/.test(config.facebookPageId)) throw new Error(`Chưa có Facebook Page ID. ${detectHint}`);
  } else {
    try { postIdentity(config.facebookPostUrl); } catch { throw new Error(`Chưa có link bài Facebook. ${detectHint}`); }
  }
  for (const text of [config.defaultReply, ...config.rules.map(rule => rule.reply)]) {
    if (text.length > 5000) throw new Error('Câu trả lời tối đa 5000 ký tự.');
  }
  return config;
}

export type BufferReplyStatus = 'draft' | 'approved' | 'pending' | 'sent' | 'skipped' | 'failed';
/** Statuses a send may start from. `pending` is deliberately absent: it never auto-resends. */
export const SENDABLE_STATUSES: BufferReplyStatus[] = ['draft', 'approved'];

export interface BufferComment {
  bufferCommentId: string;
  author: string;
  text: string;
  url: string;
  resolved: boolean;
  dismissed: boolean;
  hasPageReply: boolean;
  replies: Array<{ author: string; text: string; url: string }>;
}

export interface BufferScanDiagnostics {
  commentsRead?: number;
  postsRead?: number;
  passes?: number;
  scrollLimitReached?: boolean;
}
