/**
 * QuotePipelineService — orchestrates the multi-agent quote flow:
 *
 *   Agent CSKH (Zalo/Facebook 1:1 chat) ─► quote_requests[checking_stock]
 *     ─► Agent tồn kho (Google Sheet / ERP API)
 *          ├─ all in stock ─────────────────────────────► drafting
 *          └─ missing items ─► Agent hỏi giá (Zalo supplier groups) ─► drafting | needs_price
 *     ─► Agent báo giá (PDF) ─► awaiting_approval ─► sent to the customer's original chat
 *
 * Every step is persisted, so supplier waits survive restarts; a 30s tick
 * resumes interrupted steps and closes sourcing windows.
 * Main process only.
 */
import * as path from 'path';
import DatabaseService from '../database/DatabaseService';
import EventBroadcaster from '../event/EventBroadcaster';
import ConnectionManager from '../../utils/connection/ConnectionManager';
import Logger from '../../utils/Logger';
import ChatZaloTrackingService, { type TrackingDb } from '../ai/ChatZaloTrackingService';
import QuoteStore from './QuoteStore';
import StockLookupService from './StockLookupService';
import { renderPdf, renderQuoteHtml, quoteOutputDir } from './QuoteDocumentService';
import { runIntakeAgent, runOfferExtractionAgent } from './quoteAgents';
import { applyMarkup, formatVnd, pickBestOffer } from './quoteMath';
import type { QuoteChannel, QuotePipelineConfig } from './QuotePipelineTypes';

const TICK_MS = 30_000;
const HISTORY_LIMIT = 20;
const SUPPLIER_SEND_DELAY = { min: 3, max: 6 }; // seconds between supplier messages
const REPLY_RETRY_MS = 5 * 60_000;

let WorkflowEngine: any = null;
function engine(): any {
  // Lazy: WorkflowEngineService imports half the app.
  if (!WorkflowEngine) WorkflowEngine = require('../workflow/WorkflowEngineService').default;
  return WorkflowEngine.getInstance();
}

/** All pipeline rows live in the default (boss) workspace DB, like the Zalo reply tracking. */
export function bossDb(): TrackingDb {
  const exec = <T>(fn: (db: DatabaseService) => T): T => {
    let out!: T;
    EventBroadcaster.runOnBossDb(db => { out = fn(db); });
    return out;
  };
  return {
    run: (sql, params = []) => exec(db => db.run(sql, params)),
    query: <T = any>(sql: string, params: any[] = []) => exec(db => db.query<T>(sql, params)),
    getDbPath: () => exec(db => db.getDbPath()),
  };
}

function readableContent(raw: any): string {
  const text = String(raw ?? '');
  if (!text.trim().startsWith('{') && !text.trim().startsWith('"')) return text;
  try {
    const value = JSON.parse(text);
    if (typeof value === 'string') return value;
    return String(value?.msg || value?.title || value?.description || '[tin đính kèm]');
  } catch { return text; }
}

export default class QuotePipelineService {
  private static instance: QuotePipelineService;
  public static getInstance(): QuotePipelineService {
    if (!QuotePipelineService.instance) QuotePipelineService.instance = new QuotePipelineService();
    return QuotePipelineService.instance;
  }

  private started = false;
  private intakeTimers = new Map<string, NodeJS.Timeout>();
  private intakeRunning = new Set<string>();
  private intakeRerun = new Set<string>();
  private advancing = new Set<string>();
  private delivering = new Set<string>();
  private replyRetryAt = new Map<string, number>();

  private store() { return new QuoteStore(bossDb()); }
  getConfig(): QuotePipelineConfig { return this.store().getConfig(); }
  saveConfig(input: any): QuotePipelineConfig { return this.store().saveConfig(input); }

  start(): void {
    if (this.started) return;
    this.started = true;
    EventBroadcaster.onBeforeSend('event:message', data => this.onZaloMessage(data));
    EventBroadcaster.onBeforeSend('fb:onMessage', data => this.onFacebookMessage(data));
    ChatZaloTrackingService.onQuoteReply(event => { void this.onSupplierReply(event); });
    setInterval(() => { void this.tick(); }, TICK_MS).unref();
    setTimeout(() => { void this.tick(); }, 5_000).unref();
    Logger.info('[QuotePipeline] started');
  }

  // ─── Agent CSKH: intake ─────────────────────────────────────────────────

  private onZaloMessage(data: any): void {
    const accountId = String(data?.zaloId || '');
    const message = data?.message;
    if (!accountId || !message || message.isSelf || Number(message.type) !== 0) return;
    const account = DatabaseService.getInstance().getAccounts().find(a => a.zalo_id === accountId);
    if ((account as any)?.channel && (account as any).channel !== 'zalo') return;
    this.scheduleIntake('zalo', accountId, String(message.threadId || ''));
  }

  private onFacebookMessage(data: any): void {
    const accountId = String(data?.fbAccountId || '');
    const message = data?.message;
    if (!accountId || !message || message.isSelf || message.type === 'group') return;
    const threadId = String(message.replyToID && message.replyToID !== '0' ? message.replyToID : message.threadId || '');
    this.scheduleIntake('facebook', accountId, threadId);
  }

  private scheduleIntake(channel: QuoteChannel, accountId: string, threadId: string): void {
    if (!threadId) return;
    let config: QuotePipelineConfig;
    try { config = this.getConfig(); } catch { return; }
    if (!config.enabled || !config.assistantId || !config.intakeAccountIds.includes(accountId)) return;
    // Never treat supplier chats of the sourcing account as customers.
    if (channel === 'zalo' && accountId === config.sourcing.accountId && this.isSupplierThread(config, threadId)) return;
    const key = `${channel}:${accountId}:${threadId}`;
    clearTimeout(this.intakeTimers.get(key));
    this.intakeTimers.set(key, setTimeout(() => {
      this.intakeTimers.delete(key);
      void this.runIntake(key, channel, accountId, threadId, config);
    }, config.replyDebounceSeconds * 1000));
  }

  private isSupplierThread(config: QuotePipelineConfig, threadId: string): boolean {
    return bossDb().query(`SELECT 1 FROM ai_quote_recipients WHERE assistant_id = ? AND account_id = ? AND thread_id = ? LIMIT 1`,
      [config.assistantId, config.sourcing.accountId, threadId]).length > 0;
  }

  private async runIntake(key: string, channel: QuoteChannel, accountId: string, threadId: string, config: QuotePipelineConfig): Promise<void> {
    if (this.intakeRunning.has(key)) { this.intakeRerun.add(key); return; }
    this.intakeRunning.add(key);
    try {
      const history = this.readHistory(accountId, threadId);
      if (!history.length || history[history.length - 1].role !== 'customer') return;
      const store = this.store();
      const open = store.findOpenRequest(accountId, threadId);
      const openSummary = open ? { status: open.status, items: store.getItems(open.id).map(i => `${i.product} x${i.quantity}`).join('; ') } : null;
      const result = await runIntakeAgent({ assistantId: config.assistantId, history, openRequest: openSummary, autoReply: config.autoReply });
      Logger.info(`[QuotePipeline] intake ${key} intent=${result.intent} ready=${!!result.quote?.ready} items=${result.quote?.items?.length || 0}`);

      let requestId: string | undefined;
      const quoteItems = (result.quote?.items || []).filter(item => item.product?.trim() && Number(item.quantity) > 0);
      if (result.intent === 'quote' && result.quote?.ready && quoteItems.length) {
        const products = quoteItems.map(i => i.product.trim().toLowerCase()).sort().join('|');
        const openProducts = open ? store.getItems(open.id).map(i => String(i.product).trim().toLowerCase()).sort().join('|') : '';
        if (!open || products !== openProducts) {
          requestId = store.createRequest({
            channel, accountId, threadId,
            customerName: result.quote.customerName || this.contactName(accountId, threadId),
            customerPhone: result.quote.customerPhone,
            items: quoteItems,
          });
          Logger.info(`[QuotePipeline] request created ${requestId} from ${key}`);
        }
      }
      if (requestId) {
        this.emitUpdate(requestId);
        void this.advance(requestId);
      }
      if (result.reply.trim() && (result.intent === 'quote' || config.autoReply)) {
        await this.sendText(channel, accountId, threadId, result.reply.trim());
      }
    } catch (error: any) {
      Logger.error(`[QuotePipeline] intake ${key} failed: ${error.message}`);
    } finally {
      this.intakeRunning.delete(key);
      if (this.intakeRerun.delete(key)) void this.runIntake(key, channel, accountId, threadId, config);
    }
  }

  private readHistory(accountId: string, threadId: string): Array<{ role: 'customer' | 'shop'; content: string }> {
    const rows = bossDb().query<any>(`SELECT content, is_sent, is_recalled FROM messages
      WHERE owner_zalo_id = ? AND thread_id = ? ORDER BY timestamp DESC, id DESC LIMIT ?`, [accountId, threadId, HISTORY_LIMIT]);
    return rows.reverse()
      .filter(row => !row.is_recalled)
      .map(row => ({ role: row.is_sent ? 'shop' as const : 'customer' as const, content: readableContent(row.content).slice(0, 2000) }))
      .filter(row => row.content.trim());
  }

  private contactName(accountId: string, threadId: string): string {
    const row = bossDb().query<any>(`SELECT display_name FROM contacts WHERE owner_zalo_id = ? AND contact_id = ? LIMIT 1`, [accountId, threadId])[0];
    return String(row?.display_name || '');
  }

  // ─── State machine ──────────────────────────────────────────────────────

  async advance(requestId: string): Promise<void> {
    if (this.advancing.has(requestId)) return;
    this.advancing.add(requestId);
    try {
      const request = this.store().getRequest(requestId);
      if (!request) return;
      if (request.status === 'checking_stock') await this.checkStock(request);
      else if (request.status === 'drafting') await this.draft(request);
    } catch (error: any) {
      Logger.error(`[QuotePipeline] request ${requestId} failed: ${error.message}`);
      this.store().setStatus(requestId, 'failed', { error: String(error.message).slice(0, 1000) });
      this.emitUpdate(requestId);
    } finally {
      this.advancing.delete(requestId);
    }
  }

  /** Agent tồn kho */
  private async checkStock(request: any): Promise<void> {
    const config = this.getConfig();
    const store = this.store();
    const items = store.getItems(request.id);
    const matches = await StockLookupService.getInstance().lookup(config.stock, items.map(i => i.product));
    const missing: any[] = [];
    items.forEach((item, index) => {
      const match = matches[index];
      const inStock = !!match && match.stock >= Number(item.quantity) && match.price > 0;
      store.updateItem(item.id, {
        matched_sku: match?.sku || null, matched_name: match?.name || null, stock_qty: match ? match.stock : null,
        ...(inStock ? { unit_price: match!.price, price_source: 'stock' } : {}),
      });
      if (!inStock) missing.push(item);
    });
    Logger.info(`[QuotePipeline] stock ${request.id}: ${items.length - missing.length}/${items.length} in stock`);
    if (!missing.length) {
      store.transition(request.id, ['checking_stock'], 'drafting');
      this.emitUpdate(request.id);
      await this.draft(store.getRequest(request.id));
      return;
    }
    await this.startSourcing(request, missing, config);
  }

  /** Agent hỏi giá: ask configured supplier groups on Zalo, tracked by ChatZaloTrackingService anchors. */
  private async startSourcing(request: any, missing: any[], config: QuotePipelineConfig): Promise<void> {
    const store = this.store();
    const db = bossDb();
    const accountId = config.sourcing.accountId;
    const recipients = accountId ? db.query<any>(`SELECT * FROM ai_quote_recipients WHERE assistant_id = ? AND account_id = ? AND enabled = 1`,
      [config.assistantId, accountId]) : [];
    if (!recipients.length || !ConnectionManager.getConnection(accountId)?.api) {
      store.setStatus(request.id, 'needs_price', {
        error: !recipients.length ? 'Chưa cấu hình nhóm Zalo hỏi giá cho tài khoản hỏi giá.' : 'Tài khoản Zalo hỏi giá chưa kết nối.',
      });
      this.emitUpdate(request.id);
      return;
    }
    const message = [
      `Có khách cần báo giá:`,
      ...missing.map(item => `- ${item.product}, số lượng ${item.quantity}${item.unit ? ` ${item.unit}` : ''}`),
      '',
      'Báo giúp giá.',
    ].join('\n');
    const taskId = `qp_${request.id}`;
    db.run(`INSERT OR IGNORE INTO ai_zalo_tasks (id, assistant_id, source_account_id, source_thread_id, task_type, instruction, draft, created_at)
      VALUES (?, ?, ?, ?, 'pipeline_quote', ?, ?, ?)`,
    [taskId, config.assistantId, request.account_id, request.thread_id, `Pipeline báo giá ${request.id}`, message, Date.now()]);
    if (!store.transition(request.id, ['checking_stock'], 'sourcing', {
      sourcing_task_id: taskId, sourcing_deadline_at: Date.now() + config.sourcing.waitMinutes * 60_000, error: null,
    })) return;
    this.emitUpdate(request.id);

    const tracking = new ChatZaloTrackingService(db);
    let sent = 0;
    for (const recipient of recipients) {
      let deliveryId: string | undefined;
      try {
        deliveryId = tracking.beginSend(taskId, accountId, recipient.thread_id, Number(recipient.thread_type), message, recipient.display_name || '');
        const result = await engine().runAction('zalo.sendMessage', {
          message, threadId: recipient.thread_id, threadType: Number(recipient.thread_type),
          sendDelayMinSeconds: SUPPLIER_SEND_DELAY.min, sendDelayMaxSeconds: SUPPLIER_SEND_DELAY.max,
        }, accountId);
        tracking.finishSend(deliveryId, result);
        sent++;
      } catch (error: any) {
        Logger.warn(`[QuotePipeline] supplier send ${recipient.display_name || recipient.thread_id} failed: ${error.message}`);
        if (deliveryId) { try { tracking.failSend(deliveryId, error.message); } catch {} }
      }
    }
    Logger.info(`[QuotePipeline] sourcing ${request.id}: asked ${sent}/${recipients.length} suppliers`);
    if (!sent) {
      store.setStatus(request.id, 'needs_price', { error: 'Không gửi được tin hỏi giá tới nhóm nào.' });
      this.emitUpdate(request.id);
    }
  }

  private async onSupplierReply(event: any): Promise<void> {
    try {
      const store = this.store();
      const request = event?.taskId ? store.requestBySourcingTask(event.taskId) : undefined;
      // Late replies after the window closed still fill a needs_price request.
      if (!request || !['sourcing', 'needs_price'].includes(request.status)) return;
      const db = bossDb();
      const reply = db.query<any>(`SELECT r.*, d.display_name FROM ai_zalo_quote_replies r JOIN ai_zalo_deliveries d ON d.id = r.delivery_id
        WHERE r.id = ? AND r.status = 'pending'`, [event.id])[0];
      if (!reply) return;
      const config = this.getConfig();
      const items = store.getItems(request.id).filter(item => item.price_source !== 'stock');
      const result = await runOfferExtractionAgent({
        assistantId: config.assistantId,
        items: items.map(item => ({ product: item.product, quantity: Number(item.quantity), unit: item.unit })),
        supplierName: reply.display_name,
        replyText: readableContent(reply.content),
      });
      for (const offer of result.offers) {
        const item = items[offer.itemIndex];
        if (!item) continue;
        store.addOffer({
          requestId: request.id, itemId: item.id, replyId: reply.id, supplierName: reply.display_name || '',
          unitPrice: offer.unitPrice && offer.unitPrice > 0 ? Math.round(offer.unitPrice) : null,
          available: offer.available, note: offer.note || '', rawText: readableContent(reply.content),
        });
      }
      db.run(`UPDATE ai_zalo_quote_replies SET status = 'completed', processed_at = ? WHERE id = ?`, [Date.now(), reply.id]);
      this.replyRetryAt.delete(reply.id);
      Logger.info(`[QuotePipeline] supplier reply ${request.id} from ${reply.display_name}: offers=${result.offers.length}`);
      this.emitUpdate(request.id);
      await this.finalizeSourcing(request.id, false);
    } catch (error: any) {
      // Reply stays pending; the tick retries it after a backoff.
      if (event?.id) this.replyRetryAt.set(event.id, Date.now() + REPLY_RETRY_MS);
      Logger.error(`[QuotePipeline] supplier reply failed task=${event?.taskId}: ${error.message}`);
    }
  }

  /** Pick the best offer per item once enough offers exist, or when the window closes (`force`). */
  private async finalizeSourcing(requestId: string, force: boolean): Promise<void> {
    const store = this.store();
    const request = store.getRequest(requestId);
    if (!request || !['sourcing', 'needs_price'].includes(request.status)) return;
    const status = request.status;
    const config = this.getConfig();
    const offers = store.getOffers(requestId);
    // Manually priced items are already settled.
    const items = store.getItems(requestId).filter(item => item.price_source !== 'stock' && item.price_source !== 'manual');
    const best = items.map(item => {
      const own = offers.filter(offer => offer.item_id === item.id);
      return { item, best: pickBestOffer(own), priced: own.filter(o => o.available && Number(o.unit_price) > 0).length };
    });
    const complete = best.every(entry => entry.priced >= config.sourcing.minOffers);
    if (!complete && !force) {
      // needs_price only needs one priced offer per item to proceed.
      if (status !== 'needs_price' || best.some(entry => !entry.best)) return;
    }
    for (const entry of best) {
      if (!entry.best) continue;
      store.updateItem(entry.item.id, {
        unit_cost: entry.best.unit_price,
        unit_price: applyMarkup(Number(entry.best.unit_price), config.sourcing.markupPercent),
        price_source: 'supplier',
      });
    }
    const unpriced = best.filter(entry => !entry.best).map(entry => entry.item.product);
    if (unpriced.length) {
      if (status === 'sourcing') {
        store.transition(requestId, ['sourcing'], 'needs_price', { error: `Hết thời gian chờ, chưa có giá cho: ${unpriced.join(', ')}` });
        this.emitUpdate(requestId);
      }
      return;
    }
    if (store.transition(requestId, [status], 'drafting')) {
      this.emitUpdate(requestId);
      await this.advance(requestId);
    }
  }

  /** Agent làm báo giá */
  private async draft(request: any): Promise<void> {
    const config = this.getConfig();
    const store = this.store();
    const items = store.getItems(request.id);
    const unpriced = items.filter(item => !(Number(item.unit_price) > 0));
    if (unpriced.length) {
      store.transition(request.id, ['drafting'], 'needs_price', { error: `Chưa có giá cho: ${unpriced.map(i => i.product).join(', ')}` });
      this.emitUpdate(request.id);
      return;
    }
    const number = request.document_number || store.nextDocumentNumber();
    const { html, subtotal, vat, total } = renderQuoteHtml({
      number, date: new Date(), customerName: request.customer_name, customerPhone: request.customer_phone,
      items: items.map(item => ({ ...item, quantity: Number(item.quantity), unit_price: Number(item.unit_price) })),
      document: config.document,
    });
    const filePath = await renderPdf(html, path.join(quoteOutputDir(), `${number}.pdf`));
    if (!store.transition(request.id, ['drafting'], 'awaiting_approval', {
      document_number: number, document_path: filePath, subtotal, vat, total, error: null,
    })) return;
    Logger.info(`[QuotePipeline] drafted ${request.id} ${number} total=${total}`);
    this.emitUpdate(request.id);
    if (!config.requireApproval) await this.deliver(request.id);
  }

  private async deliver(requestId: string): Promise<void> {
    if (this.delivering.has(requestId)) throw new Error('Báo giá đang được gửi.');
    this.delivering.add(requestId);
    try {
      const store = this.store();
      const request = store.getRequest(requestId);
      if (!request || request.status !== 'awaiting_approval') throw new Error('Báo giá không ở trạng thái chờ duyệt.');
      if (!request.document_path) throw new Error('Chưa có file báo giá.');
      const channel = request.channel as QuoteChannel;
      await this.sendFile(channel, request.account_id, request.thread_id, request.document_path);
      store.setStatus(requestId, 'sent', { error: null });
      this.emitUpdate(requestId);
      await this.sendText(channel, request.account_id, request.thread_id,
        `Dạ, em gửi báo giá ${request.document_number}. Tổng cộng ${formatVnd(Number(request.total))} (đã gồm VAT). Anh/chị xem giúp em, cần điều chỉnh gì cứ nhắn em nhé.`)
        .catch(error => Logger.warn(`[QuotePipeline] follow-up text ${requestId} failed: ${error.message}`));
      Logger.info(`[QuotePipeline] sent ${requestId} to ${channel}:${request.thread_id}`);
    } finally {
      this.delivering.delete(requestId);
    }
  }

  // ─── Human actions (IPC) ────────────────────────────────────────────────

  async approve(requestId: string): Promise<void> {
    await this.deliver(requestId);
  }

  reject(requestId: string, reason = ''): void {
    const store = this.store();
    const request = store.getRequest(requestId);
    if (!request || ['sent', 'rejected'].includes(request.status)) throw new Error('Không thể hủy yêu cầu này.');
    store.setStatus(requestId, 'rejected', { error: reason.slice(0, 500) || null });
    this.emitUpdate(requestId);
  }

  /** Manual price entry; regenerates the document when the request was waiting on prices or approval. */
  async setItemPrice(requestId: string, itemId: string, unitPrice: number): Promise<void> {
    const store = this.store();
    const request = store.getRequest(requestId);
    if (!request || !['sourcing', 'needs_price', 'awaiting_approval', 'failed'].includes(request.status)) throw new Error('Không thể sửa giá ở trạng thái hiện tại.');
    if (!store.getItems(requestId).some(item => item.id === itemId)) throw new Error('Không tìm thấy sản phẩm.');
    if (!(unitPrice > 0)) throw new Error('Đơn giá phải lớn hơn 0.');
    const item = store.getItems(requestId).find(row => row.id === itemId);
    // 'stock' items stay 'stock' so the supplier item list (and offer indexes) never shifts.
    store.updateItem(itemId, { unit_price: Math.round(unitPrice), price_source: item.price_source === 'stock' ? 'stock' : 'manual' });
    this.emitUpdate(requestId);
  }

  /** Rebuild the PDF once every item has a price; a request that failed before sourcing re-checks stock. */
  async regenerate(requestId: string): Promise<void> {
    const store = this.store();
    const request = store.getRequest(requestId);
    if (!request || !['sourcing', 'needs_price', 'awaiting_approval', 'failed'].includes(request.status)) throw new Error('Không thể tạo lại báo giá ở trạng thái hiện tại.');
    const unpriced = store.getItems(requestId).filter(item => !(Number(item.unit_price) > 0));
    if (!unpriced.length) store.setStatus(requestId, 'drafting', { error: null });
    else if (request.status === 'failed' && !request.sourcing_task_id) store.setStatus(requestId, 'checking_stock', { error: null });
    else throw new Error(`Còn sản phẩm chưa có giá: ${unpriced.map(item => item.product).join(', ')}`);
    this.emitUpdate(requestId);
    await this.advance(requestId);
  }

  // ─── Recovery / deadlines ───────────────────────────────────────────────

  private async tick(): Promise<void> {
    let store: QuoteStore;
    try { store = this.store(); store.getConfig(); } catch { return; }
    try {
      for (const request of store.listByStatus(['checking_stock', 'drafting'])) {
        // Interrupted by a restart: resume.
        if (Date.now() - Number(request.updated_at) > TICK_MS) void this.advance(request.id);
      }
      for (const request of store.listByStatus(['sourcing', 'needs_price'])) {
        if (!request.sourcing_task_id) continue;
        const pending = bossDb().query<any>(`SELECT id, task_id FROM ai_zalo_quote_replies WHERE task_id = ? AND status = 'pending' LIMIT 20`, [request.sourcing_task_id]);
        for (const reply of pending) {
          if ((this.replyRetryAt.get(reply.id) || 0) > Date.now()) continue;
          await this.onSupplierReply({ id: reply.id, taskId: reply.task_id });
        }
        if (request.status === 'sourcing' && Number(request.sourcing_deadline_at) <= Date.now()) await this.finalizeSourcing(request.id, true);
      }
    } catch (error: any) {
      Logger.warn(`[QuotePipeline] tick: ${error.message}`);
    }
  }

  // ─── Channel helpers ────────────────────────────────────────────────────

  private async sendText(channel: QuoteChannel, accountId: string, threadId: string, message: string): Promise<void> {
    if (channel === 'facebook') {
      await engine().runAction('fb.action.sendMessage', { accountId, threadId, message }, accountId);
      return;
    }
    if (!ConnectionManager.getConnection(accountId)?.api) throw new Error(`Tài khoản Zalo ${accountId} chưa kết nối.`);
    await engine().runAction('zalo.sendMessage', { message, threadId, threadType: 0 }, accountId);
  }

  private async sendFile(channel: QuoteChannel, accountId: string, threadId: string, filePath: string): Promise<void> {
    if (channel === 'facebook') {
      await engine().runAction('fb.action.sendImage', { accountId, threadId, filePath }, accountId);
      return;
    }
    if (!ConnectionManager.getConnection(accountId)?.api) throw new Error(`Tài khoản Zalo ${accountId} chưa kết nối.`);
    await engine().runAction('zalo.sendFile', { filePath, threadId, threadType: 0 }, accountId);
  }

  private emitUpdate(requestId: string): void {
    try {
      const request = this.store().getRequest(requestId);
      EventBroadcaster.emit('quote:updated', { requestId, status: request?.status, error: request?.error || null });
    } catch {}
  }

  // ─── Read API (IPC) ─────────────────────────────────────────────────────

  listRequests(limit?: number) { return this.store().listRequests(limit); }
  getRequestDetail(id: string) { return this.store().getDetail(id); }
}
