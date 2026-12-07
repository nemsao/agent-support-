import axios from 'axios';
import Logger from '../../utils/Logger';
import { findStockMatch, parseMoney, readPath, sheetRowsToStock } from './quoteMath';
import type { QuotePipelineConfig, StockMatch } from './QuotePipelineTypes';

const SHEET_CACHE_MS = 60_000;

/** Stock agent data access: Google Sheet or a company ERP/HTTP API. */
export default class StockLookupService {
  private static instance: StockLookupService;
  public static getInstance(): StockLookupService {
    if (!StockLookupService.instance) StockLookupService.instance = new StockLookupService();
    return StockLookupService.instance;
  }

  private sheetCache: { key: string; at: number; rows: StockMatch[] } | null = null;

  /** Returns one match (or null) per product, in order. */
  async lookup(config: QuotePipelineConfig['stock'], products: string[]): Promise<Array<StockMatch | null>> {
    if (config.source === 'sheet') {
      const rows = await this.readSheet(config.sheet);
      return products.map(product => findStockMatch(rows, product));
    }
    if (config.source === 'http') {
      const results: Array<StockMatch | null> = [];
      for (const product of products) results.push(findStockMatch(await this.queryHttp(config.http, product), product));
      return results;
    }
    return products.map(() => null);
  }

  private async readSheet(cfg: QuotePipelineConfig['stock']['sheet']): Promise<StockMatch[]> {
    if (!cfg.spreadsheetId || !cfg.serviceAccountPath) throw new Error('Chưa cấu hình Google Sheet tồn kho (spreadsheetId / service account).');
    const key = `${cfg.spreadsheetId}|${cfg.range}`;
    if (this.sheetCache?.key === key && Date.now() - this.sheetCache.at < SHEET_CACHE_MS) return this.sheetCache.rows;
    const { google } = await import('googleapis');
    const auth = new google.auth.GoogleAuth({
      keyFile: cfg.serviceAccountPath,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });
    const sheets = google.sheets({ version: 'v4', auth });
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: cfg.spreadsheetId, range: cfg.range || 'Sheet1!A1:Z2000' }, { timeout: 30000 });
    const rows = sheetRowsToStock((res.data.values || []) as any[][], {
      name: cfg.nameColumn, sku: cfg.skuColumn, stock: cfg.stockColumn, price: cfg.priceColumn,
    });
    Logger.info(`[StockLookup] sheet loaded rows=${rows.length}`);
    this.sheetCache = { key, at: Date.now(), rows };
    return rows;
  }

  private async queryHttp(cfg: QuotePipelineConfig['stock']['http'], product: string): Promise<StockMatch[]> {
    if (!cfg.url) throw new Error('Chưa cấu hình URL API tồn kho.');
    let headers: Record<string, string> = {};
    try { headers = cfg.headersJson?.trim() ? JSON.parse(cfg.headersJson) : {}; }
    catch { throw new Error('Header API tồn kho phải là JSON hợp lệ.'); }
    const url = cfg.url.replace(/\{\{\s*query\s*\}\}/g, encodeURIComponent(product));
    const res = await axios.get(url, { headers, timeout: 20000 });
    const list = readPath(res.data, cfg.itemsPath);
    const items = Array.isArray(list) ? list : (list && typeof list === 'object' ? [list] : []);
    return items.map((item: any) => ({
      name: String(readPath(item, cfg.nameField) ?? '').trim(),
      sku: String(readPath(item, cfg.skuField) ?? '').trim(),
      stock: parseMoney(readPath(item, cfg.stockField)),
      price: parseMoney(readPath(item, cfg.priceField)),
    })).filter(item => item.name);
  }
}
