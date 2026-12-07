import type { StockMatch } from './QuotePipelineTypes';

/** Lowercase, strip Vietnamese diacritics and punctuation so "PC AI Mini – GB10" ≈ "pc ai mini gb10". */
export function normalizeProductText(value: string): string {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokens(value: string): string[] {
  return normalizeProductText(value).split(' ').filter(Boolean);
}

/**
 * Deterministic product match. An exact SKU wins; otherwise every token of
 * the customer's wording must appear in the stock name. Among those, the
 * name with the fewest extra tokens wins. No fuzzy guessing: a miss sends
 * the item to suppliers instead of quoting the wrong product.
 */
export function findStockMatch(rows: StockMatch[], product: string): StockMatch | null {
  const wanted = tokens(product);
  if (!wanted.length) return null;
  const wantedKey = wanted.join(' ');
  const bySku = rows.find(row => row.sku && normalizeProductText(row.sku) === wantedKey);
  if (bySku) return bySku;
  let best: { row: StockMatch; extra: number } | null = null;
  for (const row of rows) {
    const nameTokens = tokens(row.name);
    if (!nameTokens.length) continue;
    const pool = new Set([...nameTokens, ...tokens(row.sku)]);
    if (!wanted.every(token => pool.has(token))) continue;
    const extra = nameTokens.length - wanted.filter(token => nameTokens.includes(token)).length;
    if (!best || extra < best.extra) best = { row, extra };
  }
  return best?.row ?? null;
}

/** Parse "12.500.000", "12,500,000đ", "12.5tr", "500k" into VND. */
export function parseMoney(value: any): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const raw = String(value ?? '').toLowerCase().replace(/\s+/g, '');
  if (!raw) return 0;
  const unit = /(tr|triệu|trieu)$/.test(raw) ? 1_000_000 : /(k|nghìn|ngàn|nghin|ngan)$/.test(raw) ? 1_000 : 1;
  const numeric = raw.replace(/[^\d.,]/g, '');
  if (!numeric) return 0;
  let normalized: string;
  if (unit > 1) {
    // "12.5tr" / "12,5tr" use the separator as a decimal point.
    normalized = numeric.replace(',', '.');
  } else {
    // Thousands separators: "12.500.000" / "12,500,000".
    normalized = numeric.replace(/[.,](?=\d{3}(?:[.,]|$))/g, '').replace(',', '.');
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? Math.round(n * unit) : 0;
}

/** Map sheet rows (first row = header) to stock records using header names. */
export function sheetRowsToStock(rows: any[][], columns: { name: string; sku: string; stock: string; price: string }): StockMatch[] {
  if (!rows.length) return [];
  const header = rows[0].map(cell => normalizeProductText(String(cell ?? '')));
  const index = (name: string) => header.indexOf(normalizeProductText(name));
  const nameIdx = index(columns.name);
  if (nameIdx < 0) throw new Error(`Không tìm thấy cột "${columns.name}" trong dòng tiêu đề của Sheet.`);
  const skuIdx = index(columns.sku);
  const stockIdx = index(columns.stock);
  const priceIdx = index(columns.price);
  if (stockIdx < 0) throw new Error(`Không tìm thấy cột "${columns.stock}" trong dòng tiêu đề của Sheet.`);
  return rows.slice(1).map(row => ({
    name: String(row[nameIdx] ?? '').trim(),
    sku: skuIdx >= 0 ? String(row[skuIdx] ?? '').trim() : '',
    stock: parseMoney(row[stockIdx]),
    price: priceIdx >= 0 ? parseMoney(row[priceIdx]) : 0,
  })).filter(row => row.name);
}

export function readPath(value: any, path: string): any {
  if (!path) return value;
  return path.split('.').filter(Boolean).reduce((current, key) => current == null ? undefined : current[key], value);
}

/** Round a selling price up to the nearest 1.000đ. */
export function applyMarkup(cost: number, markupPercent: number): number {
  // Round to whole đồng first: 48e6 * 1.1 is 52800000.000000007 in floating point.
  const price = Math.round(cost * (100 + markupPercent) / 100);
  return Math.ceil(price / 1000) * 1000;
}

export function pickBestOffer<T extends { unit_price: number | null; available: number | boolean }>(offers: T[]): T | null {
  const priced = offers.filter(offer => !!offer.available && Number(offer.unit_price) > 0);
  if (!priced.length) return null;
  return priced.reduce((best, offer) => Number(offer.unit_price) < Number(best.unit_price) ? offer : best);
}

export function computeTotals(items: Array<{ quantity: number; unit_price: number | null }>, vatPercent: number) {
  const subtotal = items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price || 0), 0);
  const vat = Math.round(subtotal * vatPercent / 100);
  return { subtotal, vat, total: subtotal + vat };
}

export function formatVnd(value: number): string {
  return `${Math.round(Number(value) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')} đ`;
}
