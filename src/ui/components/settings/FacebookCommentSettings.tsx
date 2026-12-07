import React, { useCallback, useEffect, useState } from 'react';
import ipc from '@/lib/ipc';
import { useAppStore } from '@/store/app/appStore';
import { showConfirm } from '../common/ConfirmDialog';
import { CheckIcon, MessageSquareIcon, PlusIcon, RefreshIcon, TrashIcon } from '../common/icons';

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  draft:    { label: 'Bản nháp',       cls: 'bg-blue-900/40 text-blue-300' },
  approved: { label: 'Đã duyệt, chờ gửi', cls: 'bg-purple-900/40 text-purple-300' },
  pending:  { label: 'Chưa xác nhận',  cls: 'bg-orange-900/40 text-orange-300' },
  sent:     { label: 'Đã trả lời',     cls: 'bg-green-900/40 text-green-300' },
  skipped:  { label: 'Bỏ qua',         cls: 'bg-gray-700 text-gray-300' },
  failed:   { label: 'Lỗi',            cls: 'bg-red-900/40 text-red-300' },
};
const SOURCE_LABEL: Record<string, string> = { rule: 'rule', ai: 'AI', default: 'mặc định', manual: 'sửa tay' };
const EDITABLE = ['draft', 'approved', 'failed', 'skipped'];
const inputCls = 'w-full bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-blue-500';
const btn = 'px-3 py-1.5 text-xs rounded-lg disabled:opacity-50';
const time = (ms: any) => ms ? new Date(ms).toLocaleString('vi-VN') : '—';

export default function FacebookCommentSettings() {
  const { showNotification } = useAppStore();
  const [config, setConfig] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [assistants, setAssistants] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  useEffect(() => {
    ipc.fbComment?.getConfig().then((res: any) => { if (res?.success) { setConfig(res.config); setStatus(res.status); } }).catch(() => {});
    ipc.ai?.listAssistants().then((res: any) => setAssistants(res?.assistants || [])).catch(() => {});
    const unsub = ipc.on?.('fbComment:updated', (event: any) => { if (event?.status) setStatus(event.status); });
    return () => { unsub?.(); };
  }, []);

  const patch = (key: string, value: any) => setConfig((prev: any) => ({ ...prev, [key]: value }));
  const patchRule = (index: number, value: any) => patch('rules', config.rules.map((r: any, i: number) => i === index ? { ...r, ...value } : r));
  const togglePage = (channelId: string) => patch('pages', config.pages.map((p: any) => p.channelId === channelId ? { ...p, enabled: !p.enabled } : p));

  const persist = () => ipc.fbComment!.saveConfig({
    ...config,
    rules: config.rules.map((r: any) => ({ ...r, keywords: typeof r.keywords === 'string' ? r.keywords.split(',') : r.keywords })),
  });

  // Every button saves what is on screen first, so there is no separate "save before" step.
  const run = async (fn: (() => Promise<any>) | null, ok: string) => {
    setBusy(true);
    try {
      const saved = await persist();
      if (!saved?.success) { showNotification('❌ ' + (saved?.error || 'Lưu cấu hình thất bại'), 'error'); return; }
      setConfig(saved.config);
      if (!fn) { showNotification(ok, 'success'); return; }
      const res = await fn();
      if (res?.success) { showNotification(ok, 'success'); if (res.status) setStatus(res.status); if (res.config) setConfig(res.config); }
      else showNotification('❌ ' + (res?.error || 'Thao tác thất bại'), 'error');
    } finally { setBusy(false); }
  };

  if (!config) return <p className="text-sm text-gray-400 p-4">Đang tải cấu hình...</p>;
  const working = status?.state && status.state !== 'idle';
  const chosen = config.pages.filter((p: any) => p.enabled).length;

  return (
    <>
      <h2 className="text-base font-semibold text-white flex items-center gap-2"><MessageSquareIcon className="w-4 h-4" /> Trả lời comment Facebook Page</h2>
      <p className="text-xs text-gray-400">Kết nối Buffer một lần → tích các Page → app tự đọc comment mới trên mọi bài của các Page đó và trả lời.</p>

      <Section title="Bước 1 — Kết nối Buffer & chọn Page">
        <div className="flex items-center gap-3">
          <button disabled={busy || working} onClick={() => run(() => ipc.fbComment!.connect(), '✅ Đã kết nối Buffer và tải danh sách Page')}
            className={`${btn} bg-blue-600 hover:bg-blue-500 text-white`}>
            {status?.state === 'login' ? <RefreshIcon className="w-3.5 h-3.5 inline animate-spin" /> : null} {config.pages.length ? 'Kết nối lại / tải lại Page' : 'Kết nối Buffer'}
          </button>
          <span className="text-[11px] text-gray-500">
            {status?.state === 'login' ? 'Đăng nhập Buffer trong cửa sổ Chrome vừa mở; cửa sổ tự đóng khi xong.' : 'Mở Chrome để đăng nhập Buffer (nếu đã đăng nhập, cửa sổ tự đóng sau vài giây).'}
          </span>
        </div>
        {status?.needsLogin && <p className="text-xs text-orange-300">Phiên Buffer đã hết — bấm "Kết nối lại".</p>}
        {config.pages.length > 0 && (
          <div className="space-y-1">
            {config.pages.map((p: any) => (
              <label key={p.channelId} className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
                <input type="checkbox" checked={p.enabled} onChange={() => togglePage(p.channelId)} />
                {p.name || p.channelId}
                <span className="text-[11px] text-gray-500">{p.facebookPageId ? `ID ${p.facebookPageId}` : 'tự nhận ID khi có comment'}</span>
              </label>
            ))}
          </div>
        )}
      </Section>

      <Section title="Bước 2 — Cách trả lời">
        <Toggle label={`Bật tự động trả lời (quét lại mỗi ${config.pollSeconds} giây)`} checked={config.enabled} onChange={v => patch('enabled', v)} />
        <div className="grid grid-cols-2 gap-3">
          <Field label="Gửi reply">
            <select value={config.mode} onChange={e => patch('mode', e.target.value)} className={inputCls}>
              <option value="approve">Tôi duyệt trước khi gửi</option>
              <option value="auto">Tự động gửi</option>
              <option value="preview">Chỉ tạo bản nháp, không gửi</option>
            </select>
          </Field>
          <Field label="Viết câu trả lời bằng">
            <select value={config.assistantId} onChange={e => patch('assistantId', e.target.value)} className={inputCls}>
              <option value="">Câu mặc định / rule (không dùng AI)</option>
              {assistants.map(a => <option key={a.id} value={a.id}>AI: {a.name}</option>)}
            </select>
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button disabled={busy || working} onClick={() => run(null, '✅ Đã lưu')}
            className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600`}><CheckIcon className="w-3.5 h-3.5 inline" /> Lưu</button>
          <button disabled={busy || working || !chosen} onClick={() => run(() => ipc.fbComment!.runNow(), '✅ Đã quét xong')}
            className={`${btn} bg-blue-600 hover:bg-blue-500 text-white`}>{status?.state === 'running' ? <RefreshIcon className="w-3.5 h-3.5 inline animate-spin" /> : null} Quét ngay</button>
          <button onClick={() => setAdvanced(v => !v)} className="text-xs text-blue-400 hover:underline">{advanced ? 'Ẩn nâng cao' : 'Nâng cao'}</button>
        </div>
        <StatusLine status={status} enabled={config.enabled} />

        {advanced && (
          <div className="space-y-3 border-t border-gray-700 pt-3">
            {config.assistantId && (
              <Field label="Khi khách hỏi giá, AI mời inbox theo ý (AI không bao giờ nêu giá công khai)">
                <input value={config.quoteHint} onChange={e => patch('quoteHint', e.target.value)} className={inputCls} />
              </Field>
            )}
            <Field label="Câu mặc định khi không dùng AI (trống = bỏ qua comment không khớp rule)">
              <input value={config.defaultReply} onChange={e => patch('defaultReply', e.target.value)} className={inputCls} />
            </Field>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Rule từ khóa — ưu tiên trước AI; câu trả lời rỗng = bỏ qua comment</label>
              <div className="space-y-2">
                {config.rules.map((rule: any, index: number) => (
                  <div key={index} className="flex gap-2">
                    <input value={Array.isArray(rule.keywords) ? rule.keywords.join(', ') : rule.keywords}
                      onChange={e => patchRule(index, { keywords: e.target.value })} placeholder="giá, bao nhiêu" className={`${inputCls} w-1/3`} />
                    <input value={rule.reply} onChange={e => patchRule(index, { reply: e.target.value })} placeholder="Câu trả lời (rỗng = bỏ qua)" className={inputCls} />
                    <button onClick={() => patch('rules', config.rules.filter((_: any, i: number) => i !== index))}
                      className="px-2 text-gray-400 hover:text-red-400"><TrashIcon className="w-4 h-4" /></button>
                  </div>
                ))}
                <button onClick={() => patch('rules', [...config.rules, { keywords: '', reply: '' }])}
                  className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600`}><PlusIcon className="w-3.5 h-3.5 inline" /> Thêm rule</button>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-3">
              <Field label="Reply tối đa / lượt"><input type="number" min={1} value={config.maxRepliesPerRun} onChange={e => patch('maxRepliesPerRun', Number(e.target.value))} className={inputCls} /></Field>
              <Field label="Reply tối đa / ngày"><input type="number" min={1} value={config.maxRepliesPerDay} onChange={e => patch('maxRepliesPerDay', Number(e.target.value))} className={inputCls} /></Field>
              <Field label="Quét lại sau (giây)"><input type="number" min={30} value={config.pollSeconds} onChange={e => patch('pollSeconds', Number(e.target.value))} className={inputCls} /></Field>
              <Field label="Lượt cuộn tối đa"><input type="number" min={1} max={100} value={config.maxScrollPages} onChange={e => patch('maxScrollPages', Number(e.target.value))} className={inputCls} /></Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Đường dẫn chrome.exe (trống = Chrome đã cài)"><input value={config.chromePath} onChange={e => patch('chromePath', e.target.value)} className={inputCls} /></Field>
              <div className="flex items-end pb-2"><Toggle label="Chạy Chrome ẩn khi quét" checked={config.headless} onChange={v => patch('headless', v)} /></div>
            </div>
            <p className="text-[11px] text-gray-500">Bấm "Lưu" sau khi sửa phần nâng cao.</p>
          </div>
        )}
      </Section>

      <ReplyList mode={config.mode} pages={config.pages} />
    </>
  );
}

function StatusLine({ status, enabled }: { status: any; enabled: boolean }) {
  const scan = status?.lastScan;
  return (
    <div className="text-xs space-y-0.5">
      <p className="text-gray-300">
        {status?.state === 'running' ? '🔄 Đang quét comment...' : enabled ? '✅ Đang bật' : '⏸ Đang tắt — chỉ quét khi bấm "Quét ngay"'}
        {status?.lastRunAt && <span className="text-gray-500"> · lần quét gần nhất {time(status.lastRunAt)}</span>}
      </p>
      {scan && status?.lastRunAt && (
        <p className="text-gray-400">Đọc {scan.commentsRead ?? 0} comment trên {scan.postsRead ?? 0} bài · nháp mới {scan.drafted} · đã gửi {scan.sent} · bỏ qua {scan.skipped}{scan.aiErrors ? ` · lỗi AI ${scan.aiErrors}` : ''}</p>
      )}
      {status?.lastError && <p className="text-orange-300">{status.lastError}</p>}
    </div>
  );
}

function ReplyList({ mode, pages }: { mode: string; pages: any[] }) {
  const { showNotification } = useAppStore();
  const [rows, setRows] = useState<any[]>([]);
  const [filter, setFilter] = useState('');
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await ipc.fbComment?.listReplies(200, filter || undefined);
    if (res?.success) setRows(res.replies || []);
  }, [filter]);

  useEffect(() => {
    void load();
    const unsub = ipc.on?.('fbComment:updated', () => { void load(); });
    return () => { unsub?.(); };
  }, [load]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res?.success) showNotification(ok, 'success');
      else showNotification('❌ ' + (res?.error || 'Thao tác thất bại'), 'error');
      await load();
    } finally { setBusy(false); }
  };

  const approve = (row: any) => {
    const edited = edits[row.comment_key];
    return act(async () => {
      const res = await ipc.fbComment!.approve(row.comment_key, edited !== undefined && edited !== row.reply ? edited : undefined);
      if (res?.success) setEdits(e => { const next = { ...e }; delete next[row.comment_key]; return next; });
      return res;
    }, mode === 'preview' ? 'Đã duyệt. Chế độ "Chỉ xem trước" sẽ không gửi — đổi sang "Duyệt rồi mới gửi".' : '✅ Đã duyệt, sẽ gửi ở lượt quét kế tiếp');
  };

  const allowResend = async (row: any) => {
    const ok = await showConfirm({
      title: 'Cho phép gửi lại?',
      message: 'Chỉ chọn khi bạn đã mở comment trên Facebook và chắc chắn reply này CHƯA xuất hiện. Nếu đã có, chọn "Đã có trên Facebook" để tránh trả lời 2 lần.',
      confirmText: 'Chưa gửi — cho gửi lại', variant: 'warning',
    });
    if (ok) await act(() => ipc.fbComment!.allowResend(row.comment_key), 'Sẽ gửi lại ở lượt quét kế tiếp');
  };

  const openLink = (url: string) => { if (/^https:\/\/(www\.)?facebook\.com\//.test(url)) ipc.shell?.openExternal(url); };

  return (
    <Section title="Comment & câu trả lời" action={
      <div className="flex items-center gap-2">
        <select value={filter} onChange={e => setFilter(e.target.value)} className="bg-gray-700 border border-gray-600 rounded px-2 py-0.5 text-xs text-gray-200">
          <option value="">Tất cả</option>
          {Object.entries(STATUS_LABEL).map(([value, s]) => <option key={value} value={value}>{s.label}</option>)}
        </select>
        <button onClick={() => void load()} className="text-xs text-gray-400 hover:text-white"><RefreshIcon className="w-3.5 h-3.5 inline" /> Tải lại</button>
      </div>
    }>
      {!rows.length && <p className="text-xs text-gray-500">Chưa có comment nào. Kết nối Buffer, tích Page rồi bấm "Quét ngay".</p>}
      <div className="space-y-2">
        {rows.map(row => {
          const s = STATUS_LABEL[row.status] || { label: row.status, cls: 'bg-gray-700 text-gray-300' };
          const editable = EDITABLE.includes(row.status);
          return (
            <div key={row.comment_key} className="border border-gray-700 rounded-lg p-3 space-y-2 text-sm">
              <div className="flex items-center gap-2">
                <span className={`text-[10px] px-2 py-0.5 rounded ${s.cls}`}>{s.label}</span>
                <span className="text-gray-200 font-medium">{row.author || 'Khách'}</span>
                {pages.length > 1 && <span className="text-[10px] text-gray-500">{pages.find(p => p.facebookPageId === row.page_id)?.name || row.page_id}</span>}
                {row.intent && <span className="text-[10px] text-gray-500 uppercase">{row.intent}</span>}
                <span className="flex-1" />
                <span className="text-xs text-gray-500">{time(row.updated_at)}</span>
              </div>
              <p className="text-gray-300 whitespace-pre-wrap">💬 {row.comment_text}</p>
              {editable
                ? <textarea rows={2} value={edits[row.comment_key] ?? row.reply} onChange={e => setEdits(x => ({ ...x, [row.comment_key]: e.target.value }))}
                    placeholder="Nhập câu trả lời" className={inputCls} />
                : row.reply && <p className="text-gray-200 whitespace-pre-wrap">↳ {row.reply}</p>}
              <p className="text-[11px] text-gray-500">Nguồn: {SOURCE_LABEL[row.reply_source] || row.reply_source || '—'}</p>
              {row.error && <p className="text-xs text-orange-300">{row.error}</p>}
              <div className="flex flex-wrap gap-2">
                {editable && (
                  <button disabled={busy || !(edits[row.comment_key] ?? row.reply)?.trim()} onClick={() => approve(row)}
                    className={`${btn} bg-green-600 hover:bg-green-500 text-white`}>{row.status === 'approved' ? 'Lưu & giữ duyệt' : 'Duyệt & gửi'}</button>
                )}
                {editable && edits[row.comment_key] !== undefined && edits[row.comment_key] !== row.reply && row.status !== 'approved' && (
                  <button disabled={busy} onClick={() => act(() => ipc.fbComment!.updateReply(row.comment_key, edits[row.comment_key]), 'Đã lưu câu trả lời')}
                    className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600`}>Lưu nháp</button>
                )}
                {['draft', 'approved', 'failed'].includes(row.status) && (
                  <button disabled={busy} onClick={() => act(() => ipc.fbComment!.skip(row.comment_key), 'Đã bỏ qua comment')}
                    className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600`}>Bỏ qua</button>
                )}
                {row.status === 'pending' && <>
                  <button disabled={busy} onClick={() => act(() => ipc.fbComment!.confirmSent(row.comment_key), 'Đã đánh dấu đã trả lời')}
                    className={`${btn} bg-green-700 hover:bg-green-600 text-white`}>Đã có trên Facebook</button>
                  <button disabled={busy} onClick={() => allowResend(row)}
                    className={`${btn} bg-gray-700 hover:bg-orange-700 text-gray-200 border border-gray-600`}>Chưa gửi — cho gửi lại</button>
                </>}
                {(row.reply_url || row.comment_url) && (
                  <button onClick={() => openLink(row.reply_url || row.comment_url)}
                    className={`${btn} bg-gray-700 hover:bg-gray-600 text-gray-200 border border-gray-600`}>Mở trên Facebook</button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="bg-gray-800 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between"><p className="text-sm text-gray-200 font-medium">{title}</p>{action}</div>
      {children}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><label className="block text-xs text-gray-400 mb-1">{label}</label>{children}</div>;
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-gray-200 cursor-pointer">
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
