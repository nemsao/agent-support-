import * as fs from 'fs';
import * as path from 'path';
import { computeTotals, formatVnd } from './quoteMath';
import type { QuotePipelineConfig } from './QuotePipelineTypes';

export interface QuoteDocumentData {
  number: string;
  date: Date;
  customerName: string;
  customerPhone: string;
  items: Array<{ product: string; matched_name?: string | null; quantity: number; unit?: string; unit_price: number | null }>;
  document: QuotePipelineConfig['document'];
}

function escapeHtml(value: any): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}

function multiline(value: string): string {
  return escapeHtml(value).replace(/\n/g, '<br>');
}

/** Pure HTML rendering so the template can be tested without Electron. */
export function renderQuoteHtml(data: QuoteDocumentData) {
  const totals = computeTotals(data.items, data.document.vatPercent);
  const date = data.date.toLocaleDateString('vi-VN');
  const validUntil = new Date(data.date.getTime() + data.document.validityDays * 86_400_000).toLocaleDateString('vi-VN');
  const rows = data.items.map((item, index) => `
      <tr>
        <td class="c">${index + 1}</td>
        <td>${escapeHtml(item.matched_name || item.product)}</td>
        <td class="c">${escapeHtml(item.unit || '')}</td>
        <td class="r">${escapeHtml(item.quantity)}</td>
        <td class="r">${formatVnd(Number(item.unit_price || 0))}</td>
        <td class="r">${formatVnd(Number(item.quantity) * Number(item.unit_price || 0))}</td>
      </tr>`).join('');
  const html = `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><title>${escapeHtml(data.number)}</title>
<style>
  body { font-family: Arial, "Segoe UI", sans-serif; color: #1f2937; font-size: 12px; margin: 32px; }
  h1 { font-size: 22px; margin: 24px 0 4px; text-align: center; letter-spacing: 1px; }
  .meta { text-align: center; color: #6b7280; margin-bottom: 20px; }
  .company { font-size: 14px; font-weight: bold; }
  .muted { color: #4b5563; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; }
  th, td { border: 1px solid #d1d5db; padding: 6px 8px; }
  th { background: #f3f4f6; }
  .c { text-align: center; } .r { text-align: right; white-space: nowrap; }
  .totals td { border: none; padding: 3px 8px; }
  .grand { font-weight: bold; font-size: 14px; }
  .notes { margin-top: 20px; }
</style></head><body>
  <div class="company">${escapeHtml(data.document.companyName)}</div>
  <div class="muted">${multiline(data.document.companyInfo)}</div>
  <h1>BÁO GIÁ</h1>
  <div class="meta">Số: ${escapeHtml(data.number)} · Ngày: ${date} · Hiệu lực đến: ${validUntil}</div>
  <div>Kính gửi: <b>${escapeHtml(data.customerName || 'Quý khách')}</b>${data.customerPhone ? ` · SĐT: ${escapeHtml(data.customerPhone)}` : ''}</div>
  <table>
    <thead><tr><th>STT</th><th>Sản phẩm</th><th>ĐVT</th><th>SL</th><th>Đơn giá</th><th>Thành tiền</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <table class="totals">
    <tr><td class="r">Cộng tiền hàng:</td><td class="r" style="width:160px">${formatVnd(totals.subtotal)}</td></tr>
    <tr><td class="r">VAT (${escapeHtml(data.document.vatPercent)}%):</td><td class="r">${formatVnd(totals.vat)}</td></tr>
    <tr class="grand"><td class="r">Tổng cộng:</td><td class="r">${formatVnd(totals.total)}</td></tr>
  </table>
  ${data.document.notes ? `<div class="notes"><b>Ghi chú:</b><br>${multiline(data.document.notes)}</div>` : ''}
</body></html>`;
  return { html, ...totals };
}

/** Render HTML to an A4 PDF in a hidden window (Electron main process only). */
export async function renderPdf(html: string, outPath: string): Promise<string> {
  const { BrowserWindow } = require('electron');
  const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  try {
    await win.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(html, 'utf8').toString('base64')}`);
    const pdf: Buffer = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, pdf);
    return outPath;
  } finally {
    win.destroy();
  }
}

export function quoteOutputDir(): string {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'quotes');
}
