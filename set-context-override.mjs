/**
 * Set "Số ngữ cảnh" override cho AI Quick Panel qua CDP (DevTools protocol).
 * Tương đương việc user bấm nút chỉnh trong UI — cách 2.
 * Usage: node set-context-override.mjs [value]
 */
const port = process.argv[2] ? Number(process.argv[3]) : null; // unused placeholder
const value = process.argv[2] || '30';
const CDP_PORT = 63546;

async function main() {
  // 1. List targets
  const listRes = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const targets = await listRes.json();
  const page = targets.find((t) => t.type === 'page' && /localhost:27799/.test(t.url))
    || targets.find((t) => t.type === 'page');
  if (!page) {
    console.log('❌ Không tìm thấy page target. Targets:', targets.map(t => `${t.type}:${t.url}`).join(', '));
    process.exit(1);
  }
  console.log('Target:', page.url);

  // 2. Connect WebSocket
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  const send = (id, method, params) => ws.send(JSON.stringify({ id, method, params }));
  const waitMsg = (id) => new Promise((res) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) res(m);
    };
  });

  // 3. Đọc giá trị hiện tại
  send(1, 'Runtime.evaluate', {
    expression: `localStorage.getItem('ai_quick_panel_context_count_override')`,
    returnByValue: true,
  });
  const before = await waitMsg(1);
  console.log('Trước:', before.result?.result?.value ?? '(null — đang dùng mặc định trợ lý)');

  // 4. Set override = value (giống store setter: String(normalized))
  send(2, 'Runtime.evaluate', {
    expression: `localStorage.setItem('ai_quick_panel_context_count_override', '${value}'); localStorage.getItem('ai_quick_panel_context_count_override')`,
    returnByValue: true,
  });
  const after = await waitMsg(2);
  console.log('Sau:', after.result?.result?.value);

  if (after.result?.result?.value !== value) {
    console.log('❌ Set thất bại:', JSON.stringify(after.result));
    process.exit(1);
  }

  // 5. Reload renderer để store (Zustand) nạp lại override từ localStorage
  send(3, 'Runtime.evaluate', {
    expression: `location.reload(); 'reloading'`,
    returnByValue: true,
  });
  await waitMsg(3);
  console.log('✅ Đã set override =', value, 'và reload renderer — panel sẽ hiển thị số mới');
  ws.close();
  process.exit(0);
}

main().catch((e) => { console.error('❌', e.message); process.exit(1); });
