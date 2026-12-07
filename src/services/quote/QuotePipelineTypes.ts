export type QuoteChannel = 'zalo' | 'facebook';

export type QuoteRequestStatus =
  | 'checking_stock'
  | 'sourcing'
  | 'needs_price'        // sourcing deadline passed without a price for every item
  | 'drafting'
  | 'awaiting_approval'
  | 'sent'
  | 'rejected'
  | 'failed';

export const OPEN_QUOTE_STATUSES: QuoteRequestStatus[] = ['checking_stock', 'sourcing', 'needs_price', 'drafting', 'awaiting_approval'];

export interface StockSheetConfig {
  spreadsheetId: string;
  range: string;               // e.g. "Kho!A1:F1000"; first row is the header
  serviceAccountPath: string;
  nameColumn: string;          // header names, case-insensitive
  skuColumn: string;
  stockColumn: string;
  priceColumn: string;
}

export interface StockHttpConfig {
  url: string;                 // {{query}} is replaced with the URL-encoded product name
  headersJson: string;         // JSON object of request headers (auth tokens etc.)
  itemsPath: string;           // dot path to the product array in the response, '' = root
  nameField: string;
  skuField: string;
  stockField: string;
  priceField: string;
}

export interface QuotePipelineConfig {
  enabled: boolean;
  /** AI assistant whose model, system prompt and knowledge files drive every agent. */
  assistantId: string;
  /** Zalo / Facebook accounts whose 1:1 chats the customer-care agent answers. */
  intakeAccountIds: string[];
  /** Also answer non-quote questions; otherwise only the quote flow replies. */
  autoReply: boolean;
  replyDebounceSeconds: number;
  stock: {
    source: 'none' | 'sheet' | 'http';
    sheet: StockSheetConfig;
    http: StockHttpConfig;
  };
  sourcing: {
    /** Zalo account that asks suppliers; recipients come from ai_quote_recipients. */
    accountId: string;
    waitMinutes: number;
    /** Finalize early once every item has this many priced offers. */
    minOffers: number;
    markupPercent: number;
  };
  document: {
    companyName: string;
    companyInfo: string;
    vatPercent: number;
    validityDays: number;
    notes: string;
  };
  requireApproval: boolean;
}

export const DEFAULT_QUOTE_PIPELINE_CONFIG: QuotePipelineConfig = {
  enabled: false,
  assistantId: '',
  intakeAccountIds: [],
  autoReply: false,
  replyDebounceSeconds: 6,
  stock: {
    source: 'none',
    sheet: { spreadsheetId: '', range: 'Sheet1!A1:Z2000', serviceAccountPath: '', nameColumn: 'Tên sản phẩm', skuColumn: 'Mã', stockColumn: 'Tồn kho', priceColumn: 'Giá bán' },
    http: { url: '', headersJson: '{}', itemsPath: '', nameField: 'name', skuField: 'sku', stockField: 'stock', priceField: 'price' },
  },
  sourcing: { accountId: '', waitMinutes: 60, minOffers: 1, markupPercent: 10 },
  document: { companyName: '', companyInfo: '', vatPercent: 8, validityDays: 7, notes: 'Giá đã bao gồm VAT theo dòng thuế bên dưới.' },
  requireApproval: true,
};

/** Deep-merge a stored/partial config over defaults so new fields never arrive undefined. */
export function normalizeQuotePipelineConfig(input: any): QuotePipelineConfig {
  const d = DEFAULT_QUOTE_PIPELINE_CONFIG;
  const src = input && typeof input === 'object' ? input : {};
  const num = (value: any, fallback: number, min: number, max: number) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    enabled: src.enabled === true,
    assistantId: String(src.assistantId || ''),
    intakeAccountIds: Array.isArray(src.intakeAccountIds) ? [...new Set(src.intakeAccountIds.map(String).filter(Boolean))] as string[] : [],
    autoReply: src.autoReply === true,
    // At least 2s so the incoming message is persisted before history is read.
    replyDebounceSeconds: num(src.replyDebounceSeconds, d.replyDebounceSeconds, 2, 120),
    stock: {
      source: ['sheet', 'http'].includes(src.stock?.source) ? src.stock.source : 'none',
      sheet: { ...d.stock.sheet, ...(src.stock?.sheet || {}) },
      http: { ...d.stock.http, ...(src.stock?.http || {}) },
    },
    sourcing: {
      accountId: String(src.sourcing?.accountId || ''),
      waitMinutes: num(src.sourcing?.waitMinutes, d.sourcing.waitMinutes, 1, 7 * 24 * 60),
      minOffers: num(src.sourcing?.minOffers, d.sourcing.minOffers, 1, 20),
      markupPercent: num(src.sourcing?.markupPercent, d.sourcing.markupPercent, 0, 500),
    },
    document: {
      companyName: String(src.document?.companyName ?? d.document.companyName),
      companyInfo: String(src.document?.companyInfo ?? d.document.companyInfo),
      vatPercent: num(src.document?.vatPercent, d.document.vatPercent, 0, 100),
      validityDays: num(src.document?.validityDays, d.document.validityDays, 1, 365),
      notes: String(src.document?.notes ?? d.document.notes),
    },
    requireApproval: src.requireApproval !== false,
  };
}

export interface QuoteItemInput {
  product: string;
  quantity: number;
  unit?: string;
}

export interface StockMatch {
  sku: string;
  name: string;
  stock: number;
  price: number;
}
