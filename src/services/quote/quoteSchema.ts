/**
 * Durable state for the multi-agent quote pipeline:
 *   CSKH agent → stock agent → (sourcing agent) → quote agent → approval → customer.
 *
 * A request can wait hours for supplier replies, so every step reads and
 * writes these rows instead of holding state in memory.
 */
export const QUOTE_PIPELINE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS quote_pipeline_config (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS quote_requests (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    account_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '',
    customer_phone TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    sourcing_task_id TEXT,
    sourcing_deadline_at INTEGER,
    document_number TEXT,
    document_path TEXT,
    subtotal REAL,
    vat REAL,
    total REAL,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_quote_requests_status ON quote_requests(status, updated_at);
  CREATE INDEX IF NOT EXISTS idx_quote_requests_thread ON quote_requests(account_id, thread_id, status);
  CREATE TABLE IF NOT EXISTS quote_request_items (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES quote_requests(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    product TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit TEXT NOT NULL DEFAULT '',
    matched_sku TEXT,
    matched_name TEXT,
    stock_qty REAL,
    unit_cost REAL,
    unit_price REAL,
    price_source TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_quote_items_request ON quote_request_items(request_id, position);
  CREATE TABLE IF NOT EXISTS quote_supplier_offers (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES quote_requests(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES quote_request_items(id) ON DELETE CASCADE,
    reply_id TEXT NOT NULL,
    supplier_name TEXT NOT NULL DEFAULT '',
    unit_price REAL,
    available INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    raw_text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE(reply_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_quote_offers_item ON quote_supplier_offers(item_id);
`;
