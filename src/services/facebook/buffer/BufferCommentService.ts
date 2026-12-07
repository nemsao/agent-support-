/**
 * BufferCommentService — answers Facebook Page comments through Buffer Community.
 *
 *   connect(): log in to Buffer once → its Facebook channels become the Page list
 *   every pollSeconds, for each ticked Page: Community List view → read comments
 *     → new comment: rule / Agent CSKH (AI) / default reply → fb_comment_replies[draft|skipped]
 *     → mode auto: send drafts; mode approve: send rows a human approved; preview: never send
 *     → pending is written before clicking Reply and only becomes sent with a
 *       Facebook reply_comment_id as proof, so a crash never causes a resend.
 *
 * One browser at a time (worker or login window) because they share the profile.
 * Main process only.
 */
import * as path from 'path';
import type { BrowserContext, Page } from 'playwright-core';
import EventBroadcaster from '../../event/EventBroadcaster';
import Logger from '../../../utils/Logger';
import { bossDb } from '../../quote/QuotePipelineService';
import BufferCommentStore, { type BufferReplyRow } from './BufferCommentStore';
import {
  BufferLoginError, BufferUnconfirmedError, collectFacebookChannels, collectPostTexts, commentKey, decideReply, detectPageIdentity, isIneligible, matchRule,
  prepareCommunityPage, readComments, selectNewComments, sendReply,
} from './bufferCore';
import {
  communityUrlFor, normalizeBufferCommentConfig, pageScope, SENDABLE_STATUSES, validateBufferConfig,
  type BufferCommentConfig, type BufferPage, type BufferScanDiagnostics,
} from './bufferCommentTypes';
import { runCommentReplyAgent } from './commentAgent';

const FIRST_RUN_DELAY_MS = 20_000;
const KICK_DELAY_MS = 3_000;
const MAX_AI_DRAFTS_PER_RUN = 10;
const AI_RETRY_MS = 5 * 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface BufferWorkerStatus {
  state: 'idle' | 'running' | 'login';
  enabled: boolean;
  needsLogin: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  nextRunAt: number | null;
  lastScan: (BufferScanDiagnostics & { drafted: number; sent: number; skipped: number; aiErrors: number }) | null;
}

export default class BufferCommentService {
  private static instance: BufferCommentService;
  public static getInstance(): BufferCommentService {
    if (!BufferCommentService.instance) BufferCommentService.instance = new BufferCommentService();
    return BufferCommentService.instance;
  }

  private started = false;
  private timer: NodeJS.Timeout | null = null;
  private rerun = false;
  private stopping = false;
  private context: BrowserContext | null = null;
  private aiRetryAt = new Map<string, number>();
  private status: BufferWorkerStatus = {
    state: 'idle', enabled: false, needsLogin: false, lastRunAt: null, lastError: null, nextRunAt: null, lastScan: null,
  };

  private store() { return new BufferCommentStore(bossDb()); }
  getConfig(): BufferCommentConfig { return this.store().getConfig(); }

  saveConfig(input: any): BufferCommentConfig {
    const config = normalizeBufferCommentConfig(input);
    this.store().saveConfig(config);
    this.status.enabled = config.enabled;
    if (config.enabled) this.kick();
    this.emit('status');
    return config;
  }

  getStatus(): BufferWorkerStatus { return { ...this.status }; }
  listReplies(limit?: number, status?: string): BufferReplyRow[] { return this.store().list(limit, status); }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.status.enabled = this.getConfig().enabled; } catch {}
    this.schedule(FIRST_RUN_DELAY_MS);
    try {
      const { app } = require('electron');
      app.on('before-quit', () => { this.stopping = true; void this.context?.close().catch(() => {}); });
    } catch {}
    Logger.log('[BufferComment] Started');
  }

  // ─── Human actions ─────────────────────────────────────────────────

  approve(key: string, reply?: string): void {
    const store = this.store();
    if (reply !== undefined) store.updateReply(key, reply);
    if (store.get(key)?.status === 'approved') { this.emit('replies'); return; }
    if (!store.transition(key, ['draft', 'failed', 'skipped'], 'approved', { error: null })) {
      throw new Error('Chỉ duyệt được bản nháp, reply lỗi hoặc đã bỏ qua.');
    }
    this.emit('replies');
    this.kick();
  }

  updateReply(key: string, reply: string): void { this.store().updateReply(key, reply); this.emit('replies'); }

  skip(key: string): void {
    if (!this.store().transition(key, ['draft', 'approved', 'failed'], 'skipped', { error: 'Bỏ qua thủ công.' })) {
      throw new Error('Không bỏ qua được reply đang gửi hoặc đã gửi.');
    }
    this.emit('replies');
  }

  /** The user opened the comment and confirmed the pending reply is NOT on Facebook. */
  allowResend(key: string): void {
    if (!this.store().transition(key, ['pending'], 'approved', { error: null })) throw new Error('Chỉ áp dụng cho reply đang pending.');
    this.emit('replies');
    this.kick();
  }

  /** The user confirmed the pending reply IS on Facebook. */
  confirmSent(key: string): void {
    if (!this.store().transition(key, ['pending'], 'sent', { sent_at: Date.now(), error: null })) throw new Error('Chỉ áp dụng cho reply đang pending.');
    this.emit('replies');
  }

  // ─── Scheduling ────────────────────────────────────────────────────

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.status.nextRunAt = Date.now() + ms;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.status.nextRunAt = null;
      void this.cycle(false)
        .catch(error => Logger.warn(`[BufferComment] cycle failed: ${error.message}`))
        .finally(() => {
          if (this.stopping) return;
          let poll = 120;
          try { poll = this.getConfig().pollSeconds; } catch {}
          this.schedule(this.rerun ? KICK_DELAY_MS : poll * 1000);
          this.rerun = false;
        });
    }, ms);
    this.timer.unref?.();
  }

  /** Run soon (after an approval or a config change) without overlapping a running browser. */
  private kick(): void {
    if (this.status.state !== 'idle') this.rerun = true;
    else this.schedule(KICK_DELAY_MS);
  }

  async runNow(): Promise<BufferWorkerStatus> {
    await this.cycle(true);
    if (this.rerun && !this.timer) { this.rerun = false; this.schedule(KICK_DELAY_MS); }
    return this.getStatus();
  }

  private async launch(config: BufferCommentConfig, headless: boolean): Promise<BrowserContext> {
    const { chromium } = await import('playwright-core');
    const { app } = require('electron');
    const profile = path.join(app.getPath('userData'), 'buffer-community', 'profile');
    const executablePath = config.chromePath || process.env.BUFFER_CHROME_PATH;
    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(profile, {
        ...(executablePath ? { executablePath } : { channel: 'chrome' }),
        headless, viewport: { width: 1280, height: 900 },
      });
    } catch (error: any) {
      throw new Error(`Không mở được Chrome (${error.message.split('\n')[0]}). Cài Google Chrome hoặc nhập đường dẫn chrome.exe.`);
    }
    context.setDefaultTimeout(15000);
    this.context = context;
    context.on('close', () => { if (this.context === context) this.context = null; });
    return context;
  }

  // ─── Worker cycle ──────────────────────────────────────────────────

  private async cycle(manual: boolean): Promise<void> {
    if (this.status.state !== 'idle') {
      if (manual) throw new Error(this.status.state === 'login' ? 'Đang mở cửa sổ kết nối Buffer.' : 'Đang quét comment, thử lại sau.');
      this.rerun = true;
      return;
    }
    const store = this.store();
    const config = store.getConfig();
    this.status.enabled = config.enabled;
    if (!manual && !config.enabled) return;

    this.status.state = 'running';
    this.emit('status');
    const scan: NonNullable<BufferWorkerStatus['lastScan']> = {
      commentsRead: 0, postsRead: 0, scrollLimitReached: false, drafted: 0, sent: 0, skipped: 0, aiErrors: 0,
    };
    let context: BrowserContext | null = null;
    try {
      const pages = config.pages.filter(page => page.enabled);
      if (!pages.length) {
        throw new Error(config.pages.length ? 'Chưa tích Page nào để trả lời comment.' : 'Chưa có Page nào. Bấm "Kết nối Buffer" để tải danh sách Page.');
      }
      context = await this.launch(config, config.headless);
      // Buffer's Comments query carries each comment's post text: keep it as AI context.
      const postTexts = new Map<string, string>();
      context.on('response', response => {
        let host = '';
        try { host = new URL(response.url()).hostname; } catch {}
        if (host === 'graph.buffer.com') response.json().then(json => collectPostTexts(json, postTexts), () => {});
      });
      const tab = context.pages()[0] || await context.newPage();
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      // Shared across Pages: the per-run and per-day caps are for the whole account.
      const budget = {
        send: Math.min(config.maxRepliesPerRun, config.maxRepliesPerDay - store.countSentSince(startOfDay.getTime())),
        ai: MAX_AI_DRAFTS_PER_RUN,
      };
      const notes: string[] = [];
      for (const target of pages) {
        if (this.stopping) break;
        try { await this.scanPage(tab, config, target, scan, budget, postTexts); }
        catch (error: any) {
          if (error instanceof BufferLoginError) throw error;
          notes.push(`${target.name || target.channelId}: ${error.message}`);
          Logger.warn(`[BufferComment] page ${target.channelId}: ${error.message}`);
        }
      }
      if (scan.scrollLimitReached) notes.push(`Đã chạm giới hạn ${config.maxScrollPages} lượt cuộn; có thể chưa đọc hết comment.`);
      this.status.lastError = notes.join(' · ') || null;
      this.status.needsLogin = false;
      Logger.log(`[BufferComment] scan: ${JSON.stringify(scan)}`);
    } catch (error: any) {
      this.status.lastError = error.message;
      if (error instanceof BufferLoginError) this.status.needsLogin = true;
      Logger.warn(`[BufferComment] ${error.message}`);
      if (manual) throw error;
    } finally {
      await context?.close().catch(() => {});
      this.status.state = 'idle';
      this.status.lastRunAt = Date.now();
      this.status.lastScan = scan;
      this.emit('status');
    }
  }

  /** One Page: read every post's comments (List view), draft new ones, send what the mode allows. */
  private async scanPage(
    tab: Page, config: BufferCommentConfig, target: BufferPage,
    scan: NonNullable<BufferWorkerStatus['lastScan']>, budget: { send: number; ai: number },
    postTexts: Map<string, string>,
  ): Promise<void> {
    const store = this.store();
    await tab.goto(communityUrlFor(target.channelId), { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (new URL(tab.url()).origin !== 'https://publish.buffer.com') {
      throw new BufferLoginError('Phiên Buffer đã hết. Bấm "Kết nối Buffer" để đăng nhập lại.');
    }
    let scope = pageScope(config, target);
    if (!scope.pageName || !scope.facebookPageId) {
      // The Facebook Page ID only shows in comment links, so learn it from the first comments.
      const found = await detectPageIdentity(tab, scope);
      target = this.updatePage(target.channelId, {
        name: target.name || found.pageName, facebookPageId: target.facebookPageId || found.facebookPageId,
      });
      scope = pageScope(config, target);
      if (!scope.facebookPageId) return; // No comment on this Page yet: nothing to answer.
    }
    validateBufferConfig(scope);
    await prepareCommunityPage(tab, scope);
    const diagnostics: BufferScanDiagnostics = {};
    const comments = await readComments(tab, scope, diagnostics);
    scan.commentsRead += diagnostics.commentsRead || 0;
    scan.postsRead += diagnostics.postsRead || 0;
    scan.scrollLimitReached = scan.scrollLimitReached || !!diagnostics.scrollLimitReached;

    // Answered/resolved elsewhere (e.g. by hand in Buffer) → drop the waiting draft.
    for (const comment of comments) {
      const key = commentKey(comment, scope);
      if (key && isIneligible(comment, scope) &&
          store.transition(key, ['draft', 'approved', 'failed'], 'skipped', { error: 'Comment đã được trả lời / resolve / ẩn trên Buffer.' })) scan.skipped++;
    }

    for (const comment of selectNewComments(comments, scope, key => store.has(key))) {
      if (this.stopping) break;
      if ((this.aiRetryAt.get(comment.key) || 0) > Date.now()) continue;
      const usesAi = !!config.assistantId && !matchRule(comment.text, config.rules);
      if (usesAi && budget.ai <= 0) continue;
      if (usesAi) budget.ai--;
      try {
        const [pageId, postId] = comment.key.split('/');
        const decision = await decideReply(comment, scope, () => runCommentReplyAgent({
          assistantId: config.assistantId, pageName: scope.pageName, author: comment.author,
          text: comment.text, quoteHint: config.quoteHint,
          postText: postTexts.get(postId), recentReplies: store.recentReplies(pageId),
        }));
        store.record(comment, decision);
        this.aiRetryAt.delete(comment.key);
        if (decision.status === 'draft') scan.drafted++; else scan.skipped++;
      } catch (error: any) {
        scan.aiErrors++;
        this.aiRetryAt.set(comment.key, Date.now() + AI_RETRY_MS);
        Logger.warn(`[BufferComment] AI reply failed for ${comment.key}: ${error.message}`);
      }
    }
    this.emit('replies');

    if (config.mode === 'preview') return;
    const visible = new Set(comments.map(comment => commentKey(comment, scope)).filter(Boolean));
    for (const row of store.sendable(config.mode)) {
      if (budget.send <= 0 || this.stopping) break;
      if (!visible.has(row.comment_key)) continue; // Other Page, beyond the scroll limit, or removed.
      const outcome = await this.sendOne(tab, row, scope);
      if (outcome.clicked) budget.send--;
      if (outcome.sent) scan.sent++;
      this.emit('replies');
      if (outcome.loginLost) throw new BufferLoginError('Phiên Buffer đã hết khi đang gửi. Bấm "Kết nối Buffer" để đăng nhập lại.');
    }
  }

  private updatePage(channelId: string, patch: Partial<BufferPage>): BufferPage {
    const config = this.getConfig();
    const pages = config.pages.map(page => page.channelId === channelId ? { ...page, ...patch } : page);
    this.store().saveConfig(normalizeBufferCommentConfig({ ...config, pages }));
    return pages.find(page => page.channelId === channelId)!;
  }

  private async sendOne(page: Page, row: BufferReplyRow, config: BufferCommentConfig): Promise<{ clicked: boolean; sent: boolean; loginLost: boolean }> {
    const store = this.store();
    let clicked = false;
    try {
      const result = await sendReply(page, { key: row.comment_key, bufferCommentId: row.buffer_comment_id, reply: row.reply }, config, {
        beforeClick: () => (clicked = store.markPending(row.comment_key, row.reply)),
      });
      if (result.sent) {
        store.markSent(row.comment_key, result.replyUrl);
        Logger.log(`[BufferComment] sent ${row.comment_key}: ${result.replyUrl}`);
        return { clicked, sent: true, loginLost: false };
      }
      if (result.skipped === 'replied') {
        store.transition(row.comment_key, SENDABLE_STATUSES, 'skipped', { error: 'Comment đã có reply của Page.' });
      } else if (result.skipped === 'gone') {
        store.setError(row.comment_key, 'Không tìm thấy comment trên Buffer ở lượt này; sẽ thử lại.');
      }
    } catch (error: any) {
      if (clicked || error instanceof BufferUnconfirmedError) store.setError(row.comment_key, error.message); // stays pending
      else store.transition(row.comment_key, SENDABLE_STATUSES, 'failed', { error: error.message });
      Logger.warn(`[BufferComment] send ${row.comment_key}: ${error.message}`);
      return { clicked, sent: false, loginLost: error instanceof BufferLoginError };
    }
    return { clicked, sent: false, loginLost: false };
  }

  // ─── Connect (login + Page list) ───────────────────────────────────

  /**
   * Opens a visible Chrome on Buffer. Once the user is logged in, the Facebook
   * channels Buffer loads for its own UI become the Page list to pick from.
   * Closes by itself after a few seconds when the session is already valid.
   */
  async connect(): Promise<BufferPage[]> {
    if (this.status.state !== 'idle') throw new Error('Đang quét comment, thử lại sau ít giây.');
    const config = this.getConfig();
    this.status.state = 'login';
    this.emit('status');
    let context: BrowserContext | null = null;
    try {
      context = await this.launch(config, false);
      let closed = false;
      context.on('close', () => { closed = true; });
      const channels = new Map<string, string>();
      context.on('response', response => {
        let host = '';
        try { host = new URL(response.url()).hostname; } catch {}
        if (host === 'graph.buffer.com') response.json().then(json => collectFacebookChannels(json, channels), () => {});
      });
      const page = context.pages()[0] || await context.newPage();
      await page.goto('https://publish.buffer.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      let inAppSince = 0;
      while (!closed && !page.isClosed() && Date.now() < deadline && !this.stopping) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        let inApp = false;
        try { inApp = !page.isClosed() && new URL(page.url()).origin === 'https://publish.buffer.com'; } catch {}
        if (!inApp) { inAppSince = 0; continue; }
        inAppSince = inAppSince || Date.now();
        const waited = Date.now() - inAppSince;
        // Give the boot requests a moment so every channel has arrived.
        if (channels.size ? waited < 3000 : waited < 15000) continue;
        if (!channels.size) throw new Error('Tài khoản Buffer này chưa kết nối Facebook Page nào.');
        const current = this.getConfig();
        const pages: BufferPage[] = [...channels].map(([channelId, name]) => {
          const known = current.pages.find(p => p.channelId === channelId);
          return known ? { ...known, name: name || known.name }
            : { channelId, name, facebookPageId: '', enabled: channels.size === 1 && !current.pages.length };
        });
        this.store().saveConfig(normalizeBufferCommentConfig({ ...current, pages }));
        this.status.needsLogin = false;
        this.status.lastError = null;
        Logger.log(`[BufferComment] Buffer connected; ${pages.length} Facebook Page(s)`);
        return pages;
      }
      throw new Error(closed || page.isClosed() ? 'Cửa sổ Buffer đã đóng trước khi đăng nhập xong.' : 'Hết 10 phút chờ đăng nhập Buffer.');
    } finally {
      await context?.close().catch(() => {});
      this.status.state = 'idle';
      this.emit('status');
      if (this.rerun) { this.rerun = false; this.kick(); }
    }
  }

  private emit(kind: 'status' | 'replies'): void {
    try { EventBroadcaster.emit('fbComment:updated', { kind, status: this.getStatus() }); } catch {}
  }
}
