import { randomUUID } from 'crypto';
import type { TrackingDb } from '../ai/ChatZaloTrackingService';
import {
  normalizeQuotePipelineConfig, OPEN_QUOTE_STATUSES,
  type QuoteChannel, type QuoteItemInput, type QuotePipelineConfig, type QuoteRequestStatus,
} from './QuotePipelineTypes';

const CONFIG_ID = 'default';

/** SQL access for the quote pipeline. Takes the narrow TrackingDb so tests can use node:sqlite. */
export default class QuoteStore {
  constructor(private db: TrackingDb) {}

  getConfig(): QuotePipelineConfig {
    const row = this.db.query<any>('SELECT config_json FROM quote_pipeline_config WHERE id = ?', [CONFIG_ID])[0];
    let parsed: any = {};
    try { parsed = row ? JSON.parse(row.config_json) : {}; } catch {}
    return normalizeQuotePipelineConfig(parsed);
  }

  saveConfig(input: any): QuotePipelineConfig {
    const config = normalizeQuotePipelineConfig(input);
    this.db.run(`INSERT INTO quote_pipeline_config (id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    [CONFIG_ID, JSON.stringify(config), Date.now()]);
    return config;
  }

  findOpenRequest(accountId: string, threadId: string): any | undefined {
    return this.db.query<any>(`SELECT * FROM quote_requests WHERE account_id = ? AND thread_id = ?
      AND status IN (${OPEN_QUOTE_STATUSES.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`,
    [accountId, threadId, ...OPEN_QUOTE_STATUSES])[0];
  }

  createRequest(input: {
    channel: QuoteChannel; accountId: string; threadId: string;
    customerName?: string; customerPhone?: string; items: QuoteItemInput[];
  }): string {
    const items = input.items.filter(item => item.product?.trim() && Number(item.quantity) > 0);
    if (!items.length) throw new Error('Yêu cầu báo giá phải có ít nhất một sản phẩm với số lượng hợp lệ.');
    const id = `qr_${randomUUID()}`;
    const now = Date.now();
    this.db.run(`INSERT INTO quote_requests (id, channel, account_id, thread_id, customer_name, customer_phone, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'checking_stock', ?, ?)`,
    [id, input.channel, input.accountId, input.threadId, (input.customerName || '').slice(0, 200), (input.customerPhone || '').slice(0, 50), now, now]);
    items.forEach((item, position) => {
      this.db.run(`INSERT INTO quote_request_items (id, request_id, position, product, quantity, unit) VALUES (?, ?, ?, ?, ?, ?)`,
        [`qi_${randomUUID()}`, id, position, item.product.trim().slice(0, 500), Number(item.quantity), (item.unit || '').trim().slice(0, 50)]);
    });
    return id;
  }

  getRequest(id: string): any | undefined {
    return this.db.query<any>('SELECT * FROM quote_requests WHERE id = ?', [id])[0];
  }

  getItems(requestId: string): any[] {
    return this.db.query<any>('SELECT * FROM quote_request_items WHERE request_id = ? ORDER BY position', [requestId]);
  }

  getOffers(requestId: string): any[] {
    return this.db.query<any>('SELECT * FROM quote_supplier_offers WHERE request_id = ? ORDER BY created_at', [requestId]);
  }

  getDetail(id: string) {
    const request = this.getRequest(id);
    if (!request) return null;
    return { ...request, items: this.getItems(id), offers: this.getOffers(id) };
  }

  listRequests(limit = 100): any[] {
    return this.db.query<any>(`SELECT r.*, (SELECT COUNT(*) FROM quote_request_items i WHERE i.request_id = r.id) AS item_count,
        (SELECT group_concat(product || ' x' || quantity, '; ') FROM quote_request_items i WHERE i.request_id = r.id) AS item_summary
      FROM quote_requests r ORDER BY r.created_at DESC LIMIT ?`, [Math.min(500, Math.max(1, limit))]);
  }

  listByStatus(statuses: QuoteRequestStatus[]): any[] {
    return this.db.query<any>(`SELECT * FROM quote_requests WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at`, statuses);
  }

  setStatus(id: string, status: QuoteRequestStatus, extra: Record<string, any> = {}): void {
    const keys = Object.keys(extra);
    this.db.run(`UPDATE quote_requests SET status = ?, updated_at = ?${keys.map(key => `, ${key} = ?`).join('')} WHERE id = ?`,
      [status, Date.now(), ...keys.map(key => extra[key]), id]);
  }

  /** Move only from an expected status; returns false if another step already advanced it. */
  transition(id: string, from: QuoteRequestStatus[], to: QuoteRequestStatus, extra: Record<string, any> = {}): boolean {
    const current = this.getRequest(id);
    if (!current || !from.includes(current.status)) return false;
    this.setStatus(id, to, extra);
    return true;
  }

  updateItem(itemId: string, fields: Record<string, any>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.db.run(`UPDATE quote_request_items SET ${keys.map(key => `${key} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map(key => fields[key]), itemId]);
  }

  addOffer(input: { requestId: string; itemId: string; replyId: string; supplierName: string; unitPrice: number | null; available: boolean; note: string; rawText: string }): void {
    this.db.run(`INSERT OR IGNORE INTO quote_supplier_offers (id, request_id, item_id, reply_id, supplier_name, unit_price, available, note, raw_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [`qo_${randomUUID()}`, input.requestId, input.itemId, input.replyId, input.supplierName.slice(0, 200),
      input.unitPrice, input.available ? 1 : 0, input.note.slice(0, 1000), input.rawText.slice(0, 4000), Date.now()]);
  }

  requestBySourcingTask(taskId: string): any | undefined {
    return this.db.query<any>('SELECT * FROM quote_requests WHERE sourcing_task_id = ? LIMIT 1', [taskId])[0];
  }

  nextDocumentNumber(now = new Date()): string {
    const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const prefix = `BG-${day}-`;
    const row = this.db.query<any>(`SELECT COUNT(*) AS n FROM quote_requests WHERE document_number LIKE ?`, [`${prefix}%`])[0];
    return `${prefix}${String(Number(row?.n || 0) + 1).padStart(3, '0')}`;
  }
}
