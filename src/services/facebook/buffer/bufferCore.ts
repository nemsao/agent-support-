/**
 * Buffer Community automation, ported from tools/buffer-community/core.cjs.
 *
 * Drives the Buffer website (its own session handles auth and the internal
 * GraphQL API); never reads cookies, tokens or React internals. The DOM
 * selectors match Community as observed on 2026-11-02.
 *
 * Differences from the CLI: the JSON state file is replaced by hooks into the
 * SQLite ledger, and reply text is decided by the caller (rules / AI).
 */
import type { Page, Request, Response } from 'playwright-core';
import {
  postIdentity, type BufferComment, type BufferCommentConfig, type BufferReplyRule, type BufferScanDiagnostics,
} from './bufferCommentTypes';

// Main-process tsconfig has no DOM lib; extractDomComments runs in the page.
declare const document: any;

/** Serialized into the page by page.evaluate, so it must stay self-contained. */
export function extractDomComments(pageName: string): BufferComment[] {
  return Array.from(document.querySelectorAll('[data-comment-wrapper="true"]')).map((wrapper: any) => {
    const root = wrapper.querySelector('article[data-testid="comment-item"]:not([data-reply-id])');
    if (!root) return null;
    const translated = (element: any) => Array.from(element.querySelectorAll('[translate="no"]'))
      .filter((node: any) => !node.closest('header')).map((node: any) => node.textContent.trim()).join('\n');
    const link = root.querySelector('a[href*="comment_id="]');
    const author = root.querySelector('header [translate="no"]')?.textContent.trim() || '';
    const replies = Array.from(wrapper.querySelectorAll('article[data-reply-id]')).map((reply: any) => ({
      author: reply.querySelector('header [translate="no"]')?.textContent.trim() || '',
      text: translated(reply),
      url: reply.querySelector('a[href*="reply_comment_id="]')?.href || '',
    }));
    return {
      bufferCommentId: wrapper.getAttribute('data-comment-id'),
      author, text: translated(root), url: link?.href || '',
      resolved: wrapper.getAttribute('data-resolved') === 'true',
      dismissed: root.getAttribute('data-dismissed') === 'true',
      hasPageReply: root.getAttribute('data-replied') === 'true' || replies.some((reply: any) => reply.author === pageName),
      replies,
    };
  }).filter(Boolean) as BufferComment[];
}

/** Ledger key `PAGE_ID/POST_ID/COMMENT_ID`, or null for anything outside the configured scope. */
export function commentKey(comment: Pick<BufferComment, 'url' | 'bufferCommentId'>, config: BufferCommentConfig): string | null {
  const target: { pageId: string; postId?: string } = config.scope === 'channel' ? { pageId: config.facebookPageId } : postIdentity(config.facebookPostUrl);
  let url: URL;
  try { url = new URL(comment.url); } catch { return null; }
  let identity: { pageId: string; postId: string };
  try { identity = postIdentity(url.href); } catch { return null; }
  const id = url.searchParams.get('comment_id');
  if (!id || !/^\d+$/.test(id) || !/^[a-f\d]+$/.test(comment.bufferCommentId || '') ||
      url.searchParams.has('reply_comment_id') || identity.pageId !== target.pageId ||
      (config.scope !== 'channel' && identity.postId !== target.postId)) return null;
  return `${identity.pageId}/${identity.postId}/${id}`;
}

/** True when the Page should not answer this comment at all (independent of the ledger). */
export function isIneligible(comment: BufferComment, config: BufferCommentConfig): boolean {
  return comment.resolved || comment.dismissed || comment.hasPageReply ||
    comment.author === config.pageName || !comment.text.trim();
}

/** Scoped, eligible, deduplicated comments the ledger has never seen (buildPlan without reply text). */
export function selectNewComments(
  comments: BufferComment[], config: BufferCommentConfig, known: (key: string) => boolean,
): Array<BufferComment & { key: string }> {
  const seen = new Set<string>();
  const out: Array<BufferComment & { key: string }> = [];
  for (const comment of comments) {
    const key = commentKey(comment, config);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isIneligible(comment, config) || known(key)) continue;
    out.push({ ...comment, key });
  }
  return out;
}

/** First keyword rule matching the comment, case-insensitively; customer text is never interpreted. */
export function matchRule(text: string, rules: BufferReplyRule[]): BufferReplyRule | undefined {
  const normalized = text.toLocaleLowerCase('vi');
  return rules.find(rule => rule.keywords.some(keyword => normalized.includes(keyword.toLocaleLowerCase('vi'))));
}

export function operationName(request: Pick<Request, 'url' | 'postDataJSON'>): string | null {
  try {
    const url = new URL(request.url());
    if (url.protocol !== 'https:' || url.hostname !== 'graph.buffer.com') return null;
    let body: any;
    try { body = request.postDataJSON(); } catch { /* GET or non-JSON */ }
    return body?.operationName || url.searchParams.get('_o') || null;
  } catch { return null; }
}

function containsValue(value: any, wanted: string): boolean {
  if (value === wanted) return true;
  if (Array.isArray(value)) return value.some(item => containsValue(item, wanted));
  return !!value && typeof value === 'object' && Object.values(value).some(item => containsValue(item, wanted));
}

export function isReplyResponse(response: Response, bufferCommentId: string): boolean {
  const request = response.request();
  if (operationName(request) !== 'ReplyToComment' || request.method() !== 'POST') return false;
  try { return containsValue(request.postDataJSON()?.variables, bufferCommentId); } catch { return false; }
}

/** HTTP 200 with GraphQL errors or a typed *Error/*Failure result is not a success. */
export function graphqlFailure(payload: any): boolean {
  if (!payload || !payload.data || payload.errors?.length) return true;
  const visit = (value: any): boolean => !!value && typeof value === 'object' &&
    ((typeof value.__typename === 'string' && /(?:Error|Failure)$/.test(value.__typename)) || Object.values(value).some(visit));
  return visit(payload.data);
}

export async function assertScope(page: Page, config: BufferCommentConfig): Promise<void> {
  const current = new URL(page.url());
  const allowed = new URL(config.communityUrl);
  if (current.origin !== allowed.origin || current.pathname.replace(/\/$/, '') !== allowed.pathname.replace(/\/$/, '')) {
    throw new BufferLoginError('Trình duyệt đang ở trang khác hoặc cần đăng nhập lại Buffer. Dừng gửi.');
  }
  await page.getByRole('heading', { level: 1, name: config.pageName, exact: true }).waitFor({ timeout: 15000 });
  if (config.scope === 'channel' &&
      (await page.getByRole('radio', { name: 'Switch to comments view', exact: true }).getAttribute('aria-checked')) !== 'true') {
    throw new Error('Chế độ cả Page cần List view để đọc comment từ mọi bài của Page.');
  }
}

/** Login redirects or a foreign page; the caller should ask the user to log in again. */
export class BufferLoginError extends Error {}

export async function prepareCommunityPage(page: Page, config: BufferCommentConfig): Promise<void> {
  if (config.scope !== 'channel') return;
  const radio = page.getByRole('radio', { name: 'Switch to comments view', exact: true });
  try { await radio.waitFor({ timeout: 30000 }); }
  catch { throw new BufferLoginError('Không thấy trang Community. Có thể phiên Buffer đã hết, hãy đăng nhập lại.'); }
  const allowed = new URL(config.communityUrl);
  const current = new URL(page.url());
  const base = allowed.pathname.replace(/\/$/, '');
  const suffix = current.pathname.slice(base.length);
  if (current.origin !== allowed.origin || !current.pathname.startsWith(base) ||
      !/^(?:\/?|\/posts\/?|\/by-post\/[a-f\d]+\/?)$/.test(suffix)) {
    throw new Error('Trang hiện tại không thuộc đúng Community của channel đã cấu hình.');
  }
  if ((await radio.getAttribute('aria-checked')) !== 'true') await radio.click();
  await page.waitForURL(url => url.origin === allowed.origin && url.pathname.replace(/\/$/, '') === base, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[role="radio"][aria-label="Switch to comments view"]')
    ?.getAttribute('aria-checked') === 'true', null, { timeout: 15000 });
}

async function scrollFeed(page: Page, action: 'top' | 'next'): Promise<boolean> {
  return page.getByRole('list', { name: 'Comments list', exact: true }).evaluate((element: any, action) => {
    let container = element;
    while (container && container.scrollHeight <= container.clientHeight + 1) container = container.parentElement;
    if (!container) return false;
    const before = container.scrollTop;
    container.scrollTop = action === 'top' ? 0 : before + Math.max(300, container.clientHeight * 0.8);
    return container.scrollTop !== before;
  }, action);
}

export async function readComments(page: Page, config: BufferCommentConfig, diagnostics: BufferScanDiagnostics = {}): Promise<BufferComment[]> {
  await assertScope(page, config);
  const feed = page.getByRole('list', { name: 'Comments list', exact: true });
  if (config.scope !== 'channel') {
    await page.getByRole('region', { name: 'Comments for this post', exact: true }).waitFor({ timeout: 20000 });
  }
  // An empty post legitimately has no list. Wait for either the list or Buffer's empty state.
  await feed.or(page.getByRole('heading', { name: "We're listening for new comments", exact: true })).first()
    .waitFor({ timeout: 20000 });
  if (!(await feed.count())) {
    Object.assign(diagnostics, { commentsRead: 0, postsRead: 0, passes: 0, scrollLimitReached: false });
    return [];
  }
  const notBusy = () => page.waitForFunction(() => document.querySelector('[aria-label="Comments list"]')
    ?.getAttribute('aria-busy') !== 'true', null, { timeout: 20000 });
  await notBusy();
  await scrollFeed(page, 'top');
  const all = new Map<string, BufferComment>();
  let idle = 0;
  let passes = 0;
  let exhausted = false;
  for (let index = 0; index < config.maxScrollPages; index++) {
    await assertScope(page, config);
    passes++;
    const beforeCount = all.size;
    const comments = await page.evaluate(extractDomComments, config.pageName);
    for (const comment of comments) if (commentKey(comment, config)) all.set(comment.bufferCommentId, comment);
    const advanced = await scrollFeed(page, 'next');
    idle = !advanced && all.size === beforeCount ? idle + 1 : 0;
    if (idle >= 2) { exhausted = true; break; }
    await page.waitForTimeout(500);
    await notBusy();
  }
  Object.assign(diagnostics, {
    commentsRead: all.size,
    postsRead: new Set([...all.values()].map(comment => postIdentity(comment.url).postId)).size,
    passes, scrollLimitReached: !exhausted,
  });
  return [...all.values()];
}

export interface SendHooks {
  /**
   * Called after the reply is typed and right BEFORE clicking. Must durably mark
   * the ledger row pending and return false if the row is no longer sendable.
   */
  beforeClick(): boolean;
}

export interface SendResult {
  sent: boolean;
  replyUrl?: string;
  skipped?: 'gone' | 'replied' | 'ledger';
}

/** Errors thrown after beforeClick() leave the row pending; it is never resent automatically. */
export class BufferUnconfirmedError extends Error {}

export async function sendReply(
  page: Page, item: { key: string; bufferCommentId: string; reply: string },
  config: BufferCommentConfig, hooks: SendHooks,
): Promise<SendResult> {
  await assertScope(page, config);
  const card = page.locator(`[data-comment-wrapper="true"][data-comment-id="${item.bufferCommentId}"]`);
  // A virtualized feed may have unmounted an earlier comment while scanning later posts.
  if (!(await card.count())) {
    await scrollFeed(page, 'top');
    for (let pass = 0; pass < config.maxScrollPages && !(await card.count()); pass++) {
      await scrollFeed(page, 'next');
      await page.waitForTimeout(500);
    }
  }
  if (!(await card.count())) return { sent: false, skipped: 'gone' };
  const fresh = (await page.evaluate(extractDomComments, config.pageName)).find(c => c.bufferCommentId === item.bufferCommentId);
  if (!fresh || commentKey(fresh, config) !== item.key) return { sent: false, skipped: 'gone' };
  if (fresh.hasPageReply || fresh.resolved || fresh.dismissed) return { sent: false, skipped: 'replied' };
  const expand = card.getByTestId('comment-expand-button');
  if ((await expand.getAttribute('aria-expanded')) !== 'true') await expand.click();
  await card.getByRole('textbox', { name: `Reply to comment from ${fresh.author}`, exact: true }).fill(item.reply);
  await assertScope(page, config);
  // Persist BEFORE clicking. A timeout or crash must never cause an automatic resend.
  if (!hooks.beforeClick()) return { sent: false, skipped: 'ledger' };
  // Convert rejection to a value immediately, so click failures cannot leave an unhandled promise.
  const replyResponse = page.waitForResponse(response => isReplyResponse(response, item.bufferCommentId),
    { timeout: config.confirmationTimeoutMs }).then(response => ({ response, error: null as any }), error => ({ response: null as Response | null, error }));
  try {
    await card.getByRole('button', { name: 'Reply', exact: true }).click({ timeout: 10000 });
  } catch (error: any) {
    throw new BufferUnconfirmedError(`Không bấm được nút Reply (${error.message}). Giữ pending, kiểm tra thủ công.`);
  }
  const result = await replyResponse;
  if (result.error || !result.response?.ok()) throw new BufferUnconfirmedError('Chưa xác nhận được request ReplyToComment. Giữ pending, không tự gửi lại.');
  let payload: any;
  try { payload = await result.response.json(); } catch { throw new BufferUnconfirmedError('ReplyToComment không trả JSON. Giữ pending.'); }
  if (graphqlFailure(payload)) throw new BufferUnconfirmedError('ReplyToComment báo lỗi GraphQL/nghiệp vụ. Giữ pending để kiểm tra thủ công.');
  const deadline = Date.now() + config.confirmationTimeoutMs;
  while (Date.now() < deadline) {
    const current = (await page.evaluate(extractDomComments, config.pageName)).find(c => c.bufferCommentId === item.bufferCommentId);
    const proof = current?.replies.find(reply => reply.author === config.pageName && reply.text === item.reply &&
      new URL(reply.url || 'https://invalid.example').searchParams.has('reply_comment_id'));
    if (proof) return { sent: true, replyUrl: proof.url };
    await page.waitForTimeout(300);
  }
  throw new BufferUnconfirmedError('Request đã hoàn tất nhưng chưa thấy ID reply Facebook trên giao diện. Giữ pending, không tự gửi lại.');
}

export interface ReplyDecision {
  status: 'draft' | 'skipped';
  reply: string;
  source: 'rule' | 'ai' | 'default';
  intent?: string;
  error?: string;
}

/**
 * Keyword rules win (an empty rule reply skips), then the AI agent when an
 * assistant is configured, then defaultReply. AI errors propagate so the
 * caller can retry the comment later instead of recording a bad decision.
 */
export async function decideReply(
  comment: Pick<BufferComment, 'text' | 'author'>, config: BufferCommentConfig,
  ai?: () => Promise<{ action: 'reply' | 'skip'; intent: string; reply: string }>,
): Promise<ReplyDecision> {
  const rule = matchRule(comment.text, config.rules);
  if (rule) {
    const reply = rule.reply.trim();
    return reply ? { status: 'draft', reply, source: 'rule' } : { status: 'skipped', reply: '', source: 'rule', error: 'Khớp rule bỏ qua.' };
  }
  if (config.assistantId && ai) {
    const decision = await ai();
    const reply = decision.action === 'reply' ? decision.reply.trim() : '';
    return reply ? { status: 'draft', reply, source: 'ai', intent: decision.intent }
      : { status: 'skipped', reply: '', source: 'ai', intent: decision.intent, error: 'AI đề xuất không trả lời.' };
  }
  const reply = config.defaultReply.trim();
  return reply ? { status: 'draft', reply, source: 'default' } : { status: 'skipped', reply: '', source: 'default', error: 'Không có câu trả lời mặc định.' };
}

/**
 * Reads the Page name (Community's h1) and the Facebook Page/post IDs from the
 * comment links on screen, so the user only has to paste the Community link.
 * Missing values stay '' (e.g. no comment rendered yet).
 */
export async function detectPageIdentity(page: Page, config: BufferCommentConfig): Promise<{ pageName: string; facebookPageId: string; facebookPostUrl: string }> {
  if (config.scope === 'channel') await prepareCommunityPage(page, config).catch(() => {});
  const feed = page.getByRole('list', { name: 'Comments list', exact: true });
  await feed.or(page.getByRole('heading', { name: "We're listening for new comments", exact: true })).first()
    .waitFor({ timeout: 15000 }).catch(() => {});
  // The list renders empty with aria-busy="true" first; comments arrive a moment later.
  await page.waitForFunction(() => document.querySelector('[aria-label="Comments list"]')
    ?.getAttribute('aria-busy') !== 'true', null, { timeout: 20000 }).catch(() => {});
  const found = await page.evaluate(() => ({
    heading: (document.querySelector('h1')?.textContent || '').trim(),
    links: Array.from(document.querySelectorAll('article[data-testid="comment-item"]:not([data-reply-id]) a[href*="comment_id="]'))
      .map((a: any) => a.href as string),
  }));
  const counts = new Map<string, { pageId: string; postId: string; n: number }>();
  for (const href of found.links) {
    try {
      const id = postIdentity(href.split('?')[0]);
      const key = `${id.pageId}/${id.postId}`;
      counts.set(key, { ...id, n: (counts.get(key)?.n || 0) + 1 });
    } catch {}
  }
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return {
    pageName: found.heading,
    facebookPageId: best?.pageId || '',
    facebookPostUrl: best ? `https://www.facebook.com/${best.pageId}/posts/${best.postId}` : '',
  };
}

/**
 * Facebook channels in a Buffer GraphQL response (AppBoot / Account list every
 * channel of the account as { __typename: 'Channel', id, name, service }).
 * Only reads what the website already received; never issues requests itself.
 */
export function collectFacebookChannels(payload: any, into = new Map<string, string>()): Map<string, string> {
  const visit = (value: any) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    if (value.__typename === 'Channel' && typeof value.id === 'string' && /^[a-f\d]+$/.test(value.id) &&
        String(value.service || '').toLowerCase() === 'facebook') {
      const name = String(value.name || value.displayName || '').trim();
      if (name || !into.has(value.id)) into.set(value.id, name || into.get(value.id) || '');
    }
    Object.values(value).forEach(visit);
  };
  visit(payload?.data);
  return into;
}

const MAX_POST_TEXT_CHARS = 1500;

/**
 * Facebook post ID → post text, from Buffer's own GraphQL responses (the
 * Comments query embeds each comment's post with `text` and `externalLink`).
 * Only reads what the website already received.
 */
export function collectPostTexts(payload: any, into = new Map<string, string>()): Map<string, string> {
  const visit = (value: any) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    if (value.__typename === 'Post' && typeof value.externalLink === 'string' && typeof value.text === 'string') {
      try {
        const { postId } = postIdentity(value.externalLink);
        const text = value.text.replace(/\*\*/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_POST_TEXT_CHARS);
        if (text) into.set(postId, text);
      } catch { /* not a /PAGE/posts/POST link */ }
    }
    Object.values(value).forEach(visit);
  };
  visit(payload?.data);
  return into;
}
