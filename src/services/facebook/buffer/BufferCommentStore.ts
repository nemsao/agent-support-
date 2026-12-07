import { createHash } from 'crypto';
import type { TrackingDb } from '../../ai/ChatZaloTrackingService';
import {
  normalizeBufferCommentConfig, SENDABLE_STATUSES,
  type BufferComment, type BufferCommentConfig, type BufferReplyStatus,
} from './bufferCommentTypes';

const CONFIG_ID = 'default';

export interface BufferReplyRow {
  comment_key: string;
  buffer_comment_id: string;
  page_id: string;
  post_id: string;
  author: string;
  comment_text: string;
  comment_url: string;
  reply: string;
  reply_source: string;
  intent: string;
  status: BufferReplyStatus;
  content_hash: string | null;
  reply_url: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** SQL for the comment-reply ledger. Takes the narrow TrackingDb so tests can use node:sqlite. */
export default class BufferCommentStore {
  constructor(private db: TrackingDb) {}

  getConfig(): BufferCommentConfig {
    const row = this.db.query<any>('SELECT config_json FROM fb_comment_config WHERE id = ?', [CONFIG_ID])[0];
    let parsed: any = {};
    try { parsed = row ? JSON.parse(row.config_json) : {}; } catch {}
    return normalizeBufferCommentConfig(parsed);
  }

  saveConfig(config: BufferCommentConfig): BufferCommentConfig {
    this.db.run(`INSERT INTO fb_comment_config (id, config_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    [CONFIG_ID, JSON.stringify(config), Date.now()]);
    return config;
  }

  get(key: string): BufferReplyRow | undefined {
    return this.db.query<BufferReplyRow>('SELECT * FROM fb_comment_replies WHERE comment_key = ?', [key])[0];
  }

  has(key: string): boolean {
    return this.db.query('SELECT 1 FROM fb_comment_replies WHERE comment_key = ?', [key]).length > 0;
  }

  /** Records a newly seen comment. INSERT OR IGNORE: an existing row always wins. */
  record(comment: BufferComment & { key: string }, input: { reply: string; source: string; intent?: string; status: 'draft' | 'skipped'; error?: string }): void {
    const [pageId, postId] = comment.key.split('/');
    const now = Date.now();
    this.db.run(`INSERT OR IGNORE INTO fb_comment_replies
      (comment_key, buffer_comment_id, page_id, post_id, author, comment_text, comment_url, reply, reply_source, intent, status, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [comment.key, comment.bufferCommentId, pageId, postId, comment.author, comment.text, comment.url,
      input.reply, input.source, input.intent || '', input.status, input.error || null, now, now]);
  }

  list(limit = 200, status?: string): BufferReplyRow[] {
    const capped = Math.min(1000, Math.max(1, Number(limit) || 200));
    return status
      ? this.db.query<BufferReplyRow>('SELECT * FROM fb_comment_replies WHERE status = ? ORDER BY updated_at DESC LIMIT ?', [status, capped])
      : this.db.query<BufferReplyRow>('SELECT * FROM fb_comment_replies ORDER BY updated_at DESC LIMIT ?', [capped]);
  }

  /** Rows the worker may send in this mode, oldest first. */
  sendable(mode: BufferCommentConfig['mode']): BufferReplyRow[] {
    const statuses = mode === 'auto' ? SENDABLE_STATUSES : mode === 'approve' ? ['approved'] : [];
    if (!statuses.length) return [];
    return this.db.query<BufferReplyRow>(`SELECT * FROM fb_comment_replies WHERE status IN (${statuses.map(() => '?').join(',')})
      AND reply != '' ORDER BY created_at ASC`, statuses);
  }

  /** Latest reply texts on a Page (sent or drafted), so the AI can avoid repeating itself. */
  recentReplies(pageId: string, limit = 8): string[] {
    return this.db.query<any>(`SELECT reply FROM fb_comment_replies WHERE page_id = ? AND reply != ''
      AND status IN ('sent', 'pending', 'approved', 'draft') ORDER BY updated_at DESC LIMIT ?`, [pageId, limit]).map(row => row.reply);
  }

  /** Sent or possibly-sent replies since `since` (pending counts: it may have gone out). */
  countSentSince(since: number): number {
    return Number(this.db.query<any>(`SELECT COUNT(*) AS n FROM fb_comment_replies
      WHERE (status = 'sent' AND sent_at >= ?) OR (status = 'pending' AND updated_at >= ?)`, [since, since])[0]?.n || 0);
  }

  /** Move `key` to `to` only from one of `from`; returns whether it happened. */
  transition(key: string, from: BufferReplyStatus[], to: BufferReplyStatus, extra: Partial<Pick<BufferReplyRow, 'reply' | 'error' | 'reply_url' | 'content_hash' | 'sent_at'>> = {}): boolean {
    const row = this.get(key);
    if (!row || !from.includes(row.status)) return false;
    const fields: Record<string, any> = { status: to, updated_at: Date.now(), ...extra };
    const columns = Object.keys(fields);
    this.db.run(`UPDATE fb_comment_replies SET ${columns.map(c => `${c} = ?`).join(', ')} WHERE comment_key = ? AND status = ?`,
      [...columns.map(c => fields[c]), key, row.status]);
    return this.get(key)?.status === to;
  }

  /** Durable pending mark taken right before clicking Reply; also pins the exact text sent. */
  markPending(key: string, reply: string): boolean {
    return this.transition(key, SENDABLE_STATUSES, 'pending', { reply, content_hash: hash(reply), error: null });
  }

  markSent(key: string, replyUrl: string): boolean {
    return this.transition(key, ['pending'], 'sent', { reply_url: replyUrl, sent_at: Date.now(), error: null });
  }

  setError(key: string, error: string): void {
    this.db.run('UPDATE fb_comment_replies SET error = ?, updated_at = ? WHERE comment_key = ?', [error, Date.now(), key]);
  }

  updateReply(key: string, reply: string): boolean {
    const text = String(reply ?? '').trim();
    if (!text) throw new Error('Câu trả lời không được để trống.');
    if (text.length > 5000) throw new Error('Câu trả lời tối đa 5000 ký tự.');
    const row = this.get(key);
    if (!row) throw new Error('Không tìm thấy comment.');
    if (!['draft', 'approved', 'failed', 'skipped'].includes(row.status)) throw new Error('Không sửa được reply đang gửi hoặc đã gửi.');
    this.db.run('UPDATE fb_comment_replies SET reply = ?, reply_source = ?, updated_at = ? WHERE comment_key = ? AND status = ?',
      [text, 'manual', Date.now(), key, row.status]);
    return true;
  }
}
