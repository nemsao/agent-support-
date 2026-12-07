import { applyMarkup, computeTotals, findStockMatch, parseMoney, pickBestOffer, sheetRowsToStock } from '../services/quote/quoteMath';
import { normalizeQuotePipelineConfig } from '../services/quote/QuotePipelineTypes';
import QuoteStore from '../services/quote/QuoteStore';
import { QUOTE_PIPELINE_SCHEMA } from '../services/quote/quoteSchema';
import { renderQuoteHtml } from '../services/quote/QuoteDocumentService';
import ChatZaloTrackingService from '../services/ai/ChatZaloTrackingService';
import { AI_ZALO_TRACKING_SCHEMA } from '../services/database/aiZaloTrackingSchema';

const { DatabaseSync } = require('node:sqlite');

describe('quote math', () => {
  const stock = [
    { sku: 'GB10-128', name: 'PC AI Mini NVIDIA GB10 128GB', stock: 3, price: 99_000_000 },
    { sku: 'GB10-64', name: 'PC AI Mini NVIDIA GB10 64GB Bản Mở Rộng Đặc Biệt', stock: 0, price: 80_000_000 },
    { sku: 'RTX5090', name: 'Card đồ họa RTX 5090', stock: 2, price: 70_000_000 },
  ];

  it('matches by every customer token, preferring the tightest name, and by exact SKU', () => {
    expect(findStockMatch(stock, 'pc ai mini gb10')?.sku).toBe('GB10-128');
    expect(findStockMatch(stock, 'Card đồ hoạ RTX 5090')?.sku).toBe('RTX5090');
    expect(findStockMatch(stock, 'gb10-64')?.sku).toBe('GB10-64');
    expect(findStockMatch(stock, 'PC AI Mini GB20')).toBeNull();
    expect(findStockMatch(stock, '')).toBeNull();
  });

  it('parses Vietnamese money formats', () => {
    expect(parseMoney('12.500.000')).toBe(12_500_000);
    expect(parseMoney('12,500,000đ')).toBe(12_500_000);
    expect(parseMoney('12.5tr')).toBe(12_500_000);
    expect(parseMoney('12,5 triệu')).toBe(12_500_000);
    expect(parseMoney('500k')).toBe(500_000);
    expect(parseMoney(42)).toBe(42);
    expect(parseMoney('')).toBe(0);
  });

  it('maps sheet rows by header name', () => {
    const rows = sheetRowsToStock([
      ['Mã', 'Tên sản phẩm', 'Tồn kho', 'Giá bán'],
      ['A1', 'PC AI Mini GB10', '5', '99.000.000'],
      ['', '', '', ''],
    ], { name: 'tên sản phẩm', sku: 'Mã', stock: 'Tồn kho', price: 'Giá bán' });
    expect(rows).toEqual([{ sku: 'A1', name: 'PC AI Mini GB10', stock: 5, price: 99_000_000 }]);
    expect(() => sheetRowsToStock([['X']], { name: 'Tên', sku: '', stock: 'Tồn', price: '' })).toThrow(/Tên/);
  });

  it('picks the cheapest available offer and rounds the markup up to 1.000đ', () => {
    expect(pickBestOffer([
      { unit_price: 50_000_000, available: 1 },
      { unit_price: 45_000_000, available: 0 },
      { unit_price: 48_000_000, available: 1 },
      { unit_price: null, available: 1 },
    ])?.unit_price).toBe(48_000_000);
    expect(pickBestOffer([{ unit_price: null, available: 1 }])).toBeNull();
    expect(applyMarkup(48_000_000, 10)).toBe(52_800_000);
    expect(applyMarkup(1_234_567, 0)).toBe(1_235_000);
    expect(computeTotals([{ quantity: 2, unit_price: 1_000_000 }], 8)).toEqual({ subtotal: 2_000_000, vat: 160_000, total: 2_160_000 });
  });

  it('normalizes partial config over defaults and clamps numbers', () => {
    const config = normalizeQuotePipelineConfig({ enabled: true, sourcing: { waitMinutes: -5 }, stock: { source: 'bogus' }, intakeAccountIds: ['a', 'a', ''] });
    expect(config.enabled).toBe(true);
    expect(config.sourcing.waitMinutes).toBe(1);
    expect(config.sourcing.markupPercent).toBe(10);
    expect(config.stock.source).toBe('none');
    expect(config.intakeAccountIds).toEqual(['a']);
    expect(config.requireApproval).toBe(true);
  });
});

describe('quote store and document', () => {
  let sql: any;
  let store: QuoteStore;
  beforeEach(() => {
    sql = new DatabaseSync(':memory:');
    sql.exec(QUOTE_PIPELINE_SCHEMA);
    store = new QuoteStore({
      run: (query: string, params: any[] = []) => { sql.prepare(query).run(...params); },
      query: (query: string, params: any[] = []) => sql.prepare(query).all(...params),
    });
  });
  afterEach(() => sql.close());

  it('persists config, requests and guarded transitions', () => {
    expect(store.getConfig().enabled).toBe(false);
    store.saveConfig({ enabled: true, assistantId: 'asst' });
    expect(store.getConfig()).toMatchObject({ enabled: true, assistantId: 'asst' });

    const id = store.createRequest({ channel: 'facebook', accountId: 'fb1', threadId: 't1', items: [
      { product: 'PC AI Mini GB10', quantity: 2 }, { product: '  ', quantity: 1 }, { product: 'RAM', quantity: 0 },
    ] });
    expect(store.getItems(id)).toHaveLength(1);
    expect(store.findOpenRequest('fb1', 't1')?.id).toBe(id);
    expect(store.transition(id, ['sourcing'], 'drafting')).toBe(false);
    expect(store.transition(id, ['checking_stock'], 'sourcing', { sourcing_task_id: 'qp_x' })).toBe(true);
    expect(store.requestBySourcingTask('qp_x')?.id).toBe(id);
    store.setStatus(id, 'sent');
    expect(store.findOpenRequest('fb1', 't1')).toBeUndefined();
    expect(() => store.createRequest({ channel: 'zalo', accountId: 'z', threadId: 't', items: [] })).toThrow();
  });

  it('numbers documents per day and ignores duplicate offers for the same reply', () => {
    const day = new Date(2026, 10, 2);
    expect(store.nextDocumentNumber(day)).toBe('BG-20261102-001');
    const id = store.createRequest({ channel: 'zalo', accountId: 'z', threadId: 't', items: [{ product: 'X', quantity: 1 }] });
    store.setStatus(id, 'awaiting_approval', { document_number: 'BG-20261102-001' });
    expect(store.nextDocumentNumber(day)).toBe('BG-20261102-002');
    const [item] = store.getItems(id);
    const offer = { requestId: id, itemId: item.id, replyId: 'r1', supplierName: 'NCC', unitPrice: 10, available: true, note: '', rawText: '10đ' };
    store.addOffer(offer);
    store.addOffer(offer);
    expect(store.getOffers(id)).toHaveLength(1);
  });

  it('renders an escaped quote with totals', () => {
    const { html, total } = renderQuoteHtml({
      number: 'BG-1', date: new Date(2026, 10, 2), customerName: '<script>x</script>', customerPhone: '0900',
      items: [{ product: 'PC AI Mini GB10', quantity: 2, unit: 'bộ', unit_price: 100_000_000 }],
      document: { companyName: 'Công ty A', companyInfo: 'Hà Nội', vatPercent: 10, validityDays: 7, notes: '' },
    });
    expect(total).toBe(220_000_000);
    expect(html).toContain('220.000.000 đ');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });
});

describe('supplier reply tracking for pipeline tasks', () => {
  it('accepts replies to pipeline_quote tasks', () => {
    const sql = new DatabaseSync(':memory:');
    sql.exec(AI_ZALO_TRACKING_SCHEMA);
    sql.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT, cli_msg_id TEXT, owner_zalo_id TEXT, thread_id TEXT,
      thread_type INTEGER, sender_id TEXT, content TEXT, msg_type TEXT, timestamp INTEGER, is_sent INTEGER, is_recalled INTEGER, quote_data TEXT);`);
    const db = { run: (q: string, p: any[] = []) => { sql.prepare(q).run(...p); }, query: (q: string, p: any[] = []) => sql.prepare(q).all(...p) };
    db.run(`INSERT INTO ai_zalo_tasks (id, assistant_id, source_account_id, source_thread_id, task_type, instruction, draft, created_at)
      VALUES ('qp_1', 'asst', 'fb1', 'cust', 'pipeline_quote', 'x', 'Báo giúp giá', 1)`);
    const tracking = new ChatZaloTrackingService(db);
    const deliveryId = tracking.beginSend('qp_1', 'sourcing', 'group', 1, 'Báo giúp giá', 'NCC A');
    tracking.finishSend(deliveryId, { msgId: 'anchor' });
    const started = Number(db.query('SELECT started_at FROM ai_zalo_deliveries')[0].started_at);
    const event = ChatZaloTrackingService.handleIncomingMessage(db, 'sourcing', {
      threadId: 'group', type: 1, data: { msgId: 'reply-1', uidFrom: 'supplier', ts: started + 1000, content: 'GB10 giá 95tr' },
    });
    expect(event).toMatchObject({ taskId: 'qp_1', deliveryId });
    sql.close();
  });
});
