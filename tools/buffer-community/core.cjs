const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function postIdentity(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !['www.facebook.com', 'facebook.com'].includes(url.hostname)) {
    throw new Error('facebookPostUrl phải là URL HTTPS của facebook.com.');
  }
  const match = url.pathname.match(/^\/(\d+)\/posts\/(\d+)\/?$/);
  if (!match) throw new Error('Dùng URL Facebook dạng /PAGE_ID/posts/POST_ID.');
  return { pageId: match[1], postId: match[2] };
}

function validateConfig(config) {
  const url = new URL(config.communityUrl);
  const channelMode = config.scope === 'channel';
  if (config.scope !== undefined && !['post', 'channel'].includes(config.scope)) throw new Error('scope chỉ nhận post hoặc channel.');
  const pattern = channelMode ? /^\/channels\/[a-f\d]+\/community\/?$/ :
    /^\/(?:channels\/[a-f\d]+\/)?community\/by-post\/[a-f\d]+\/?$/;
  if (url.origin !== 'https://publish.buffer.com' || url.username || url.password ||
      !pattern.test(url.pathname)) {
    throw new Error(channelMode ? 'Chế độ channel cần URL /channels/CHANNEL_ID/community.' :
      'communityUrl phải trỏ đến đúng một bài trong Buffer Community.');
  }
  if (channelMode) {
    if (typeof config.facebookPageId !== 'string' || !/^\d+$/.test(config.facebookPageId)) {
      throw new Error('Chế độ channel cần facebookPageId dạng chuỗi số.');
    }
  } else postIdentity(config.facebookPostUrl);
  if (typeof config.pageName !== 'string' || !config.pageName.trim()) throw new Error('Thiếu pageName.');
  if (!Number.isInteger(config.maxRepliesPerRun) || config.maxRepliesPerRun < 1 || config.maxRepliesPerRun > 100) {
    throw new Error('maxRepliesPerRun phải từ 1 đến 100.');
  }
  if (!Number.isInteger(config.maxScrollPages) || config.maxScrollPages < 1 || config.maxScrollPages > 100) {
    throw new Error('maxScrollPages phải từ 1 đến 100.');
  }
  if (!Number.isFinite(config.pollSeconds) || config.pollSeconds < 30) throw new Error('pollSeconds tối thiểu 30.');
  if (!Number.isFinite(config.confirmationTimeoutMs) || config.confirmationTimeoutMs < 1000) {
    throw new Error('confirmationTimeoutMs tối thiểu 1000.');
  }
  for (const text of [config.defaultReply, ...(config.rules || []).map(rule => rule.reply)]) {
    if (typeof text !== 'string' || text.length > 5000) throw new Error('Reply phải là chuỗi tối đa 5000 ký tự.');
  }
  if (!Array.isArray(config.rules)) throw new Error('rules phải là danh sách.');
  for (const rule of config.rules) {
    if (!Array.isArray(rule.keywords) || !rule.keywords.length || rule.keywords.some(k => typeof k !== 'string' || !k.trim())) {
      throw new Error('Mỗi rule cần danh sách keywords không rỗng.');
    }
  }
  return config;
}

// Runs entirely against the rendered DOM. Never reads cookies, tokens or React internals.
function extractDomComments(pageName) {
  return Array.from(document.querySelectorAll('[data-comment-wrapper="true"]')).map(wrapper => {
    const root = wrapper.querySelector('article[data-testid="comment-item"]:not([data-reply-id])');
    if (!root) return null;
    const translated = element => Array.from(element.querySelectorAll('[translate="no"]'))
      .filter(node => !node.closest('header')).map(node => node.textContent.trim()).join('\n');
    const link = root.querySelector('a[href*="comment_id="]');
    const author = root.querySelector('header [translate="no"]')?.textContent.trim() || '';
    const replies = Array.from(wrapper.querySelectorAll('article[data-reply-id]')).map(reply => ({
      author: reply.querySelector('header [translate="no"]')?.textContent.trim() || '',
      text: translated(reply),
      url: reply.querySelector('a[href*="reply_comment_id="]')?.href || '',
    }));
    return {
      bufferCommentId: wrapper.getAttribute('data-comment-id'),
      author, text: translated(root), url: link?.href || '',
      resolved: wrapper.getAttribute('data-resolved') === 'true',
      dismissed: root.getAttribute('data-dismissed') === 'true',
      hasPageReply: root.getAttribute('data-replied') === 'true' || replies.some(reply => reply.author === pageName),
      replies,
    };
  }).filter(Boolean);
}

function commentKey(comment, config) {
  const target = config.scope === 'channel' ? { pageId: config.facebookPageId } : postIdentity(config.facebookPostUrl);
  let url;
  try { url = new URL(comment.url); } catch { return null; }
  let identity;
  try { identity = postIdentity(url.href); } catch { return null; }
  const id = url.searchParams.get('comment_id');
  if (!id || !/^\d+$/.test(id) || !/^[a-f\d]+$/.test(comment.bufferCommentId || '') ||
      url.searchParams.has('reply_comment_id') || identity.pageId !== target.pageId ||
      (config.scope !== 'channel' && identity.postId !== target.postId)) return null;
  return `${identity.pageId}/${identity.postId}/${id}`;
}

function buildPlan(comments, config, state, limit = config.maxRepliesPerRun) {
  if (limit <= 0) return [];
  const seen = new Set();
  const plan = [];
  for (const comment of comments) {
    const key = commentKey(comment, config);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (comment.resolved || comment.dismissed || comment.hasPageReply || comment.author === config.pageName ||
        !comment.text.trim() || state.entries[key]) continue;
    const normalized = comment.text.toLocaleLowerCase('vi');
    const rule = config.rules.find(rule => rule.keywords.some(keyword => normalized.includes(keyword.toLocaleLowerCase('vi'))));
    const reply = (rule ? rule.reply : config.defaultReply).trim();
    if (!reply) continue; // An empty reply rule explicitly skips this kind of comment.
    plan.push({ ...comment, key, reply });
    if (plan.length >= limit) break;
  }
  return plan;
}

function operationName(request) {
  try {
    const url = new URL(request.url());
    if (url.protocol !== 'https:' || url.hostname !== 'graph.buffer.com') return null;
    let body;
    try { body = request.postDataJSON(); } catch { /* GET or non-JSON */ }
    return body?.operationName || url.searchParams.get('_o') || null;
  } catch { return null; }
}

function containsValue(value, wanted) {
  if (value === wanted) return true;
  if (Array.isArray(value)) return value.some(item => containsValue(item, wanted));
  return value && typeof value === 'object' && Object.values(value).some(item => containsValue(item, wanted));
}

function isReplyResponse(response, bufferCommentId) {
  const request = response.request();
  if (operationName(request) !== 'ReplyToComment' || request.method() !== 'POST') return false;
  try { return containsValue(request.postDataJSON()?.variables, bufferCommentId); } catch { return false; }
}

function graphqlFailure(payload) {
  if (!payload || !payload.data || payload.errors?.length) return true;
  const visit = value => value && typeof value === 'object' &&
    ((typeof value.__typename === 'string' && /(?:Error|Failure)$/.test(value.__typename)) || Object.values(value).some(visit));
  return !!visit(payload.data);
}

function loadState(file) {
  if (!fs.existsSync(file)) return { version: 1, entries: {} };
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (state.version !== 1 || !state.entries || Array.isArray(state.entries) || typeof state.entries !== 'object') {
    throw new Error('State không hợp lệ. Không gửi để tránh mất dấu reply đã xử lý.');
  }
  for (const entry of Object.values(state.entries)) {
    if (!entry || !['pending', 'sent'].includes(entry.status)) throw new Error('State có trạng thái không hợp lệ.');
  }
  return state;
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}

function acquireLock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let handle;
  try { handle = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Một lượt chạy đang giữ khóa: ${file}. Nếu lần trước bị crash, kiểm tra đã đóng tiến trình trước khi xóa file khóa.`);
    throw error;
  }
  fs.writeFileSync(handle, String(process.pid));
  return () => { fs.closeSync(handle); fs.unlinkSync(file); };
}

async function assertScope(page, config) {
  const current = new URL(page.url());
  const allowed = new URL(config.communityUrl);
  if (current.origin !== allowed.origin || current.pathname.replace(/\/$/, '') !== allowed.pathname.replace(/\/$/, '')) {
    throw new Error('Trình duyệt đang ở trang khác hoặc cần đăng nhập lại. Dừng gửi.');
  }
  await page.getByRole('heading', { level: 1, name: config.pageName, exact: true }).waitFor({ timeout: 15000 });
  if (config.scope === 'channel' &&
      (await page.getByRole('radio', { name: 'Switch to comments view', exact: true }).getAttribute('aria-checked')) !== 'true') {
    throw new Error('Chế độ channel cần List view để đọc comment từ mọi bài của Page.');
  }
}

async function prepareCommunityPage(page, config) {
  if (config.scope !== 'channel') return;
  const radio = page.getByRole('radio', { name: 'Switch to comments view', exact: true });
  await radio.waitFor({ timeout: 30000 });
  const allowed = new URL(config.communityUrl);
  const current = new URL(page.url());
  const base = allowed.pathname.replace(/\/$/, '');
  const suffix = current.pathname.slice(base.length);
  if (current.origin !== allowed.origin || !current.pathname.startsWith(base) ||
      !/^(?:\/?|\/posts\/?|\/by-post\/[a-f\d]+\/?)$/.test(suffix)) {
    throw new Error('Trang hiện tại không thuộc đúng Community của channel đã cấu hình.');
  }
  if ((await radio.getAttribute('aria-checked')) !== 'true') await radio.click();
  await page.waitForURL(url => url.origin === allowed.origin && url.pathname.replace(/\/$/, '') === base,
    { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('[role="radio"][aria-label="Switch to comments view"]')
    ?.getAttribute('aria-checked') === 'true', null, { timeout: 15000 });
}

async function scrollFeed(page, action) {
  return page.getByRole('list', { name: 'Comments list', exact: true }).evaluate((element, action) => {
    let container = element;
    while (container && container.scrollHeight <= container.clientHeight + 1) container = container.parentElement;
    if (!container) return false;
    const before = container.scrollTop;
    container.scrollTop = action === 'top' ? 0 : before + Math.max(300, container.clientHeight * 0.8);
    return container.scrollTop !== before;
  }, action);
}

async function readComments(page, config, diagnostics = {}) {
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
  await page.waitForFunction(() => {
    const element = document.querySelector('[aria-label="Comments list"]');
    return element && element.getAttribute('aria-busy') !== 'true';
  }, null, { timeout: 20000 });
  await scrollFeed(page, 'top');
  const all = new Map();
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
    await page.waitForFunction(() => document.querySelector('[aria-label="Comments list"]')
      ?.getAttribute('aria-busy') !== 'true', null, { timeout: 20000 });
  }
  Object.assign(diagnostics, {
    commentsRead: all.size,
    postsRead: new Set([...all.values()].map(comment => postIdentity(comment.url).postId)).size,
    passes, scrollLimitReached: !exhausted,
  });
  return [...all.values()];
}

async function sendReply(page, item, config, state, stateFile) {
  await assertScope(page, config);
  if (state.entries[item.key]) return { skipped: true };
  const card = page.locator(`[data-comment-wrapper="true"][data-comment-id="${item.bufferCommentId}"]`);
  // A virtualized feed may have unmounted an earlier comment while scanning later posts.
  if (!(await card.count())) {
    await scrollFeed(page, 'top');
    for (let pass = 0; pass < config.maxScrollPages && !(await card.count()); pass++) {
      await scrollFeed(page, 'next');
      await page.waitForTimeout(500);
    }
  }
  await card.waitFor({ state: 'attached', timeout: 15000 });
  const fresh = (await page.evaluate(extractDomComments, config.pageName)).find(c => c.bufferCommentId === item.bufferCommentId);
  if (!fresh || commentKey(fresh, config) !== item.key || fresh.hasPageReply || fresh.resolved || fresh.dismissed) {
    return { skipped: true };
  }
  const expand = card.getByTestId('comment-expand-button');
  if ((await expand.getAttribute('aria-expanded')) !== 'true') await expand.click();
  await card.getByRole('textbox', { name: `Reply to comment from ${fresh.author}`, exact: true }).fill(item.reply);
  await assertScope(page, config);
  // Persist BEFORE clicking. A timeout or crash must never cause an automatic resend.
  state.entries[item.key] = {
    status: 'pending', bufferCommentId: item.bufferCommentId,
    contentHash: crypto.createHash('sha256').update(item.reply).digest('hex'), at: new Date().toISOString(),
  };
  saveState(stateFile, state);
  // Convert rejection to a value immediately, so click failures cannot leave an unhandled promise.
  const replyResponse = page.waitForResponse(response => isReplyResponse(response, item.bufferCommentId),
    { timeout: config.confirmationTimeoutMs }).then(response => ({ response }), error => ({ error }));
  await card.getByRole('button', { name: 'Reply', exact: true }).click({ timeout: 10000 });
  const result = await replyResponse;
  if (result.error || !result.response.ok()) throw new Error('Chưa xác nhận được request ReplyToComment. Giữ pending, không tự gửi lại.');
  let payload;
  try { payload = await result.response.json(); } catch { throw new Error('ReplyToComment không trả JSON. Giữ pending.'); }
  if (graphqlFailure(payload)) throw new Error('ReplyToComment báo lỗi GraphQL/nghiệp vụ. Giữ pending để kiểm tra thủ công.');
  const deadline = Date.now() + config.confirmationTimeoutMs;
  while (Date.now() < deadline) {
    const current = (await page.evaluate(extractDomComments, config.pageName)).find(c => c.bufferCommentId === item.bufferCommentId);
    const proof = current?.replies.find(reply => reply.author === config.pageName && reply.text === item.reply &&
      new URL(reply.url || 'https://invalid.example').searchParams.has('reply_comment_id'));
    if (proof) {
      state.entries[item.key] = { ...state.entries[item.key], status: 'sent', replyUrl: proof.url, at: new Date().toISOString() };
      saveState(stateFile, state);
      return { sent: true, replyUrl: proof.url };
    }
    await page.waitForTimeout(300);
  }
  throw new Error('Request đã hoàn tất nhưng chưa thấy ID reply Facebook trên giao diện. Giữ pending, không tự gửi lại.');
}

module.exports = { postIdentity, validateConfig, extractDomComments, commentKey, buildPlan, operationName,
  isReplyResponse, graphqlFailure, loadState, saveState, acquireLock, assertScope, prepareCommunityPage, readComments, sendReply };
