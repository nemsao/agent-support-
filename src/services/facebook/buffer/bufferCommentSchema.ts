/**
 * Ledger for Facebook comment replies sent through Buffer Community.
 * One row per Facebook comment (PAGE_ID/POST_ID/COMMENT_ID); any row blocks
 * drafting the same comment again, and `pending` blocks automatic resends.
 */
export const BUFFER_COMMENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS fb_comment_config (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fb_comment_replies (
    comment_key TEXT PRIMARY KEY,
    buffer_comment_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    post_id TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    comment_text TEXT NOT NULL DEFAULT '',
    comment_url TEXT NOT NULL DEFAULT '',
    reply TEXT NOT NULL DEFAULT '',
    reply_source TEXT NOT NULL DEFAULT '',
    intent TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    content_hash TEXT,
    reply_url TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_fb_comment_replies_status ON fb_comment_replies(status, updated_at);
`;
