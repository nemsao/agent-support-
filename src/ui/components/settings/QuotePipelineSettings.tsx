import React, { useCallback, useEffect, useState } from 'react';
import ipc from '@/lib/ipc';
import { useAccountStore } from '@/store/accounts/accountStore';
import { useAppStore } from '@/store/app/appStore';
import { showConfirm } from '../common/ConfirmDialog';
import { CheckIcon, FileTextIcon, RefreshIcon } from '../common/icons';
import AIQuoteRecipientsModal from '../integration/ai/AIQuoteRecipientsModal';

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  checking_stock:    { label: 'Đang kiểm kho',  cls: 'bg-blue-900/40 text-blue-300' },
  sourcing:          { label: 'Đang hỏi giá NCC', cls: 'bg-yellow-900/40 text-yellow-300' },
  needs_price:       { label: 'Cần nhập giá',   cls: 'bg-orange-900/40 text-orange-300' },
  drafting:          { label: 'Đang làm báo giá', cls: 'bg-blue-900/40 text-blue-300' },
  awaiting_approval: { label: 'Chờ duyệt',      cls: 'bg-purple-900/40 text-purple-300' },
  sent:              { label: 'Đã gửi khách',   cls: 'bg-green-900/40 text-green-300' },
  rejected:          { label: 'Đã hủy',         cls: 'bg-gray-700 text-gray-300' },
  failed:            { label: 'Lỗi',            cls: 'bg-red-900/40 text-red-300' },
};
const EDITABLE = ['sourcing', 'needs_price', 'awaiting_approval', 'failed'];
const inputCls = 'w-full bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-blue-500';
const vnd = (value: any) => value == null || value === '' ? '—' : `${Math.round(Number(value)).toLocaleString('vi-VN')} đ`;

export default function QuotePipelineSettings() {
  const { showNotification } = useAppStore();
  const { accounts } = useAccountStore();
  const [config, setConfig] = useState<any>(null);
  const [assistants, setAssistants] = useState<any[]>([]);
  const [saving, setSaving] = useState(false);
  const [recipientsOpen, setRecipientsOpen] = useState(false);

  useEffect(() => {
    ipc.quote?.getConfig().then((res: any) => res?.success && setConfig(res.config)).catch(() => {});
    ipc.ai?.listAssistants().then((res: any) => setAssistants(res?.assistants || [])).catch(() => {});
  }, []);

  const patch = (path: string, value: any) => setConfig((prev: any) => {
    const next = structuredClone(prev);
    const keys = path.split('.');
    let target = next;
    for (const key of keys.slice(0, -1)) target = target[key];
    target[keys[keys.length - 1]] = value;
    return next;
  });

  const save = async () => {
    setSaving(true);
    try {
      const res = await ipc.quote?.saveConfig(config);
      if (res?.success) { setConfig(res.config); showNotification('✅ Đã lưu cấu hình báo giá tự động', 'success'); }
      else showNotification('❌ ' + (res?.error || 'Lưu thất bại'), 'error');
    } finally { setSaving(false); }
  };

  if (!config) return <p className="text-sm text-gray-400 p-4">Đang tải cấu hình...</p>;
  const chatAccounts = accounts.filter((a: any) => ['zalo', 'facebook'].includes(a.channel || 'zalo'));
  const zaloAccounts = accounts.filter((a: any) => (a.channel || 'zalo') === 'zalo');
  const toggleIntake = (id: string) => patch('intakeAccountIds',
    config.intakeAccountIds.includes(id) ? config.intakeAccountIds.filter((x: string) => x !== id) : [...config.intakeAccountIds, id]);

  return (
    <>
      <h2 className="text-base font-semibold text-white flex items-center gap-2"><FileTextIcon className="w-4 h-4" /> Báo giá tự động (Multi-Agent)</h2>
      <p className="text-xs text-gray-400 leading-relaxed">
        Agent CSKH nhận yêu cầu trên Zalo/Facebook → Agent tồn kho kiểm tra Google Sheet / API ERP → nếu thiếu hàng, Agent hỏi giá gửi vào các nhóm Zalo đã chọn
        → Agent báo giá tạo file PDF → duyệt → gửi lại cho khách đúng kênh ban đầu.
      </p>

      <Section title="1. Agent chăm sóc khách hàng">
        <Toggle label="Bật pipeline báo giá tự động" checked={config.enabled} onChange={v => patch('enabled', v)} />
        <Field label="Trợ lý AI (model, system prompt, file kiến thức dùng cho mọi Agent)">
          <select value={config.assistantId} onChange={e => patch('assistantId', e.target.value)} className={inputCls}>
            <option value="">— Chọn trợ lý —</option>
            {assistants.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </Field>
        <Field label="Tài khoản nhận tin khách (chỉ hội thoại 1-1)">
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {chatAccounts.map((a: any) => (
              <label key={a.zalo_id} className="flex items-center gap-2 text-sm text-gray-200">
                <input type="checkbox" checked={config.intakeAccountIds.includes(a.zalo_id)} onChange={() => toggleIntake(a.zalo_id)} />
                {a.full_name || a.zalo_id} <span className="text-[10px] text-gray-500 uppercase">{a.channel || 'zalo'}</span>
              </label>
            ))}
            {!chatAccounts.length && <p className="text-xs text-gray-500">Chưa có tài khoản Zalo/Facebook.</p>}
          </div>
        </Field>
        <Toggle label="Trả lời cả câu hỏi khác (không chỉ báo giá)" checked={config.autoReply} onChange={v => patch('autoReply', v)} />
        <Field label="Chờ khách nhắn xong (giây) trước khi trả lời">
          <input type="number" min={0} value={config.replyDebounceSeconds} onChange={e => patch('replyDebounceSeconds', Number(e.target.value))} className={inputCls} />
        </Field>
      </Section>

      <Section title="2. Agent kiểm tra tồn kho">
        <Field label="Nguồn tồn kho">
          <select value={config.stock.source} onChange={e => patch('stock.source', e.target.value)} className={inputCls}>
            <option value="none">Không kiểm kho (luôn hỏi giá NCC)</option>
            <option value="sheet">Google Sheet</option>
            <option value="http">API ERP (HTTP GET)</option>
          </select>
        </Field>
        {config.stock.source === 'sheet' && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Spreadsheet ID"><input value={config.stock.sheet.spreadsheetId} onChange={e => patch('stock.sheet.spreadsheetId', e.target.value)} className={inputCls} /></Field>
            <Field label="Vùng dữ liệu (dòng đầu là tiêu đề)"><input value={config.stock.sheet.range} onChange={e => patch('stock.sheet.range', e.target.value)} className={inputCls} /></Field>
            <Field label="File JSON service account"><input value={config.stock.sheet.serviceAccountPath} onChange={e => patch('stock.sheet.serviceAccountPath', e.target.value)} placeholder="C:\\keys\\sa.json" className={inputCls} /></Field>
            <Field label="Cột tên sản phẩm"><input value={config.stock.sheet.nameColumn} onChange={e => patch('stock.sheet.nameColumn', e.target.value)} className={inputCls} /></Field>
            <Field label="Cột mã (SKU)"><input value={config.stock.sheet.skuColumn} onChange={e => patch('stock.sheet.skuColumn', e.target.value)} className={inputCls} /></Field>
            <Field label="Cột tồn kho"><input value={config.stock.sheet.stockColumn} onChange={e => patch('stock.sheet.stockColumn', e.target.value)} className={inputCls} /></Field>
            <Field label="Cột giá bán"><input value={config.stock.sheet.priceColumn} onChange={e => patch('stock.sheet.priceColumn', e.target.value)} className={inputCls} /></Field>
          </div>
        )}
        {config.stock.source === 'http' && (
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2"><Field label="URL (dùng {{query}} cho tên sản phẩm)"><input value={config.stock.http.url} onChange={e => patch('stock.http.url', e.target.value)} placeholder="https://erp.congty.vn/api/products?search={{query}}" className={inputCls} /></Field></div>
            <div className="col-span-2"><Field label="Headers (JSON)"><input value={config.stock.http.headersJson} onChange={e => patch('stock.http.headersJson', e.target.value)} placeholder='{"Authorization":"Bearer ..."}' className={inputCls} /></Field></div>
            <Field label="Đường dẫn mảng sản phẩm (vd data.items)"><input value={config.stock.http.itemsPath} onChange={e => patch('stock.http.itemsPath', e.target.value)} className={inputCls} /></Field>
            <Field label="Trường tên"><input value={config.stock.http.nameField} onChange={e => patch('stock.http.nameField', e.target.value)} className={inputCls} /></Field>
            <Field label="Trường mã"><input value={config.stock.http.skuField} onChange={e => patch('stock.http.skuField', e.target.value)} className={inputCls} /></Field>
            <Field label="Trường tồn kho"><input value={config.stock.http.stockField} onChange={e => patch('stock.http.stockField', e.target.value)} className={inputCls} /></Field>
            <Field label="Trường giá bán"><input value={config.stock.http.priceField} onChange={e => patch('stock.http.priceField', e.target.value)} className={inputCls} /></Field>
          </div>
        )}
      </Section>

      <Section title="3. Agent hỏi giá (nhóm Zalo nhà cung cấp)">
        <Field label="Tài khoản Zalo dùng để hỏi giá">
          <div className="flex gap-2">
            <select value={config.sourcing.accountId} onChange={e => patch('sourcing.accountId', e.target.value)} className={inputCls}>
              <option value="">— Chọn tài khoản —</option>
              {zaloAccounts.map((a: any) => <option key={a.zalo_id} value={a.zalo_id}>{a.full_name || a.zalo_id}</option>)}
            </select>
            <button disabled={!config.assistantId || !config.sourcing.accountId} onClick={() => setRecipientsOpen(true)}
              className="px-3 py-2 bg-gray-700 hover:bg-gray-600 text-gray-200 text-sm rounded-lg border border-gray-600 whitespace-nowrap disabled:opacity-50">
              Chọn nhóm hỏi giá
            </button>
          </div>
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Chờ NCC tối đa (phút)"><input type="number" min={1} value={config.sourcing.waitMinutes} onChange={e => patch('sourcing.waitMinutes', Number(e.target.value))} className={inputCls} /></Field>
          <Field label="Chốt sớm khi đủ N giá"><input type="number" min={1} value={config.sourcing.minOffers} onChange={e => patch('sourcing.minOffers', Number(e.target.value))} className={inputCls} /></Field>
          <Field label="Lãi cộng thêm (%)"><input type="number" min={0} value={config.sourcing.markupPercent} onChange={e => patch('sourcing.markupPercent', Number(e.target.value))} className={inputCls} /></Field>
        </div>
      </Section>

      <Section title="4. Agent làm báo giá">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Tên công ty"><input value={config.document.companyName} onChange={e => patch('document.companyName', e.target.value)} className={inputCls} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="VAT (%)"><input type="number" min={0} value={config.document.vatPercent} onChange={e => patch('document.vatPercent', Number(e.target.value))} className={inputCls} /></Field>
            <Field label="Hiệu lực (ngày)"><input type="number" min={1} value={config.document.validityDays} onChange={e => patch('document.validityDays', Number(e.target.value))} className={inputCls} /></Field>
          </div>
          <Field label="Thông tin công ty (địa chỉ, MST, SĐT)"><textarea rows={3} value={config.document.companyInfo} onChange={e => patch('document.companyInfo', e.target.value)} className={inputCls} /></Field>
          <Field label="Ghi chú cuối báo giá"><textarea rows={3} value={config.document.notes} onChange={e => patch('document.notes', e.target.value)} className={inputCls} /></Field>
        </div>
        <Toggle label="Bắt buộc duyệt trước khi gửi báo giá cho khách" checked={config.requireApproval} onChange={v => patch('requireApproval', v)} />
      </Section>

      <button onClick={save} disabled={saving} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white text-sm rounded-lg disabled:opacity-50">
        {saving ? <><RefreshIcon className="w-4 h-4 inline animate-spin" /> Đang lưu...</> : <><CheckIcon className="w-4 h-4 inline" /> Lưu cấu hình</>}
      </button>

      <QuoteRequestList />

      {recipientsOpen && <AIQuoteRecipientsModal assistantId={config.assistantId} accountId={config.sourcing.accountId} onClose={() => setRecipientsOpen(false)} />}
    </>
  );
}

function QuoteRequestList() {
  const { showNotification } = useAppStore();
  const [requests, setRequests] = useState<any[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const openIdRef = React.useRef<string | null>(null);
  openIdRef.current = openId;

  const load = useCallback(async () => {
    const res = await ipc.quote?.listRequests(100);
    if (res?.success) setRequests(res.requests);
  }, []);
  const loadDetail = useCallback(async (id: string) => {
    const res = await ipc.quote?.getRequest(id);
    if (res?.success) { setDetail(res.request); setPrices({}); }
  }, []);

  useEffect(() => {
    void load();
    const unsub = ipc.on?.('quote:updated', (event: any) => {
      void load();
      if (event?.requestId && event.requestId === openIdRef.current) void loadDetail(event.requestId);
    });
    return () => { unsub?.(); };
  }, [load, loadDetail]);

  const toggle = (id: string) => {
    if (openId === id) { setOpenId(null); setDetail(null); return; }
    setOpenId(id);
    void loadDetail(id);
  };

  const act = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res?.success) showNotification(ok, 'success');
      else showNotification('❌ ' + (res?.error || 'Thao tác thất bại'), 'error');
      await load();
      if (openId) await loadDetail(openId);
    } finally { setBusy(false); }
  };

  const savePrices = () => act(async () => {
    for (const [itemId, value] of Object.entries(prices)) {
      const n = Number(String(value).replace(/[^\d]/g, ''));
      if (!n) continue;
      const res = await ipc.quote?.setItemPrice(detail.id, itemId, n);
      if (!res?.success) return res;
    }
    return ipc.quote?.regenerate(detail.id);
  }, '✅ Đã cập nhật giá và tạo lại báo giá');

  const reject = async () => {
    const ok = await showConfirm({ title: 'Hủy yêu cầu báo giá?', message: 'Khách sẽ không nhận được báo giá này.', confirmText: 'Hủy yêu cầu', variant: 'warning' });
    if (ok) await act(() => ipc.quote!.reject(detail.id), 'Đã hủy yêu cầu');
  };

  return (
    <Section title="Yêu cầu báo giá" action={<button onClick={() => void load()} className="text-xs text-gray-400 hover:text-white"><RefreshIcon className="w-3.5 h-3.5 inline" /> Tải lại</button>}>
      {!requests.length && <p className="text-xs text-gray-500">Chưa có yêu cầu nào.</p>}
      <div className="space-y-2">
        {requests.map(r => {
          const status = STATUS_LABEL[r.status] || { label: r.status, cls: 'bg-gray-700 text-gray-300' };
          return (
            <div key={r.id} className="border border-gray-700 rounded-lg">
              <button onClick={() => toggle(r.id)} className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-gray-700/40">
                <span className={`text-[10px] px-2 py-0.5 rounded ${status.cls}`}>{status.label}</span>
                <span className="text-sm text-gray-200 flex-1 truncate">{r.customer_name || r.thread_id} — {r.item_summary}</span>
                <span className="text-[10px] text-gray-500 uppercase">{r.channel}</span>
                <span className="text-xs text-gray-400">{new Date(r.created_at).toLocaleString('vi-VN')}</span>
              </button>
              {openId === r.id && detail?.id === r.id && (
                <div className="px-3 pb-3 space-y-3 text-sm">
                  {detail.error && <div className="text-xs text-orange-300 bg-orange-900/20 border border-orange-700/40 rounded px-2 py-1">{detail.error}</div>}
                  <table className="w-full text-xs">
                    <thead><tr className="text-gray-400 text-left"><th className="py-1">Sản phẩm</th><th>SL</th><th>Khớp kho</th><th>Tồn</th><th>Giá vốn</th><th>Giá bán</th><th>Nguồn</th></tr></thead>
                    <tbody>
                      {detail.items.map((item: any) => (
                        <tr key={item.id} className="border-t border-gray-700 text-gray-200">
                          <td className="py-1">{item.product}</td>
                          <td>{item.quantity} {item.unit}</td>
                          <td className="text-gray-400">{item.matched_name || '—'}</td>
                          <td>{item.stock_qty ?? '—'}</td>
                          <td>{vnd(item.unit_cost)}</td>
                          <td>
                            {EDITABLE.includes(detail.status)
                              ? <input value={prices[item.id] ?? (item.unit_price ? String(Math.round(item.unit_price)) : '')}
                                  onChange={e => setPrices(p => ({ ...p, [item.id]: e.target.value }))}
                                  placeholder="Nhập giá" className="w-28 bg-gray-700 border border-gray-600 rounded px-2 py-0.5 text-xs text-white" />
                              : vnd(item.unit_price)}
                          </td>
                          <td className="text-gray-400">{item.price_source || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {!!detail.offers.length && (
                    <div>
                      <p className="text-xs text-gray-400 mb-1">Giá NCC đã nhận:</p>
                      <ul className="text-xs text-gray-300 space-y-0.5">
                        {detail.offers.map((o: any) => {
                          const item = detail.items.find((i: any) => i.id === o.item_id);
                          return <li key={o.id}>• <b>{o.supplier_name || 'NCC'}</b> — {item?.product}: {o.available ? vnd(o.unit_price) : 'hết hàng'} {o.note && <span className="text-gray-500">({o.note})</span>}</li>;
                        })}
                      </ul>
                    </div>
                  )}
                  {detail.total != null && <p className="text-xs text-gray-300">Báo giá {detail.document_number}: tạm tính {vnd(detail.subtotal)} · VAT {vnd(detail.vat)} · <b>Tổng {vnd(detail.total)}</b></p>}
                  <div className="flex flex-wrap gap-2">
                    {detail.status === 'awaiting_approval' && (
                      <button disabled={busy} onClick={() => act(() => ipc.quote!.approve(detail.id), '✅ Đã gửi báo giá cho khách')}
                        className="px-3 py-1.5 bg-green-600 hover:bg-green-500 text-white text-xs rounded-lg disabled:opacity-50">Duyệt & gửi khách</button>
                    )}
                    {EDITABLE.includes(detail.status) && (
                      <button disabled={busy} onClick={savePrices}
                        className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 text-white text-xs rounded-lg disabled:opacity-50">Lưu giá & tạo lại PDF</button>
                    )}
                    {detail.document_path && (
                      <button onClick={() => act(() => ipc.quote!.openDocument(detail.id), 'Đã mở file báo giá')}
                        className="px-3 py-1.5 bg-gray-700 hover:bg-gray-600 text-gray-200 text-xs rounded-lg border border-gray-600">Mở PDF</button>
                    )}
                    {!['sent', 'rejected'].includes(detail.status) && (
                      <button disabled={busy} onClick={reject}
                        className="px-3 py-1.5 bg-gray-700 hover:bg-red-700 text-gray-200 text-xs rounded-lg border border-gray-600 disabled:opacity-50">Hủy</button>
                    )}
                  </div>
                </div>
              )}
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
