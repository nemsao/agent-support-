#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { chromium } = require('playwright-core');
const { validateConfig, acquireLock, loadState, buildPlan, readComments, sendReply, operationName, assertScope, prepareCommunityPage } = require('./core.cjs');

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('node cli.cjs login | run [--send] [--watch] [--headless] [--config FILE]\nMặc định run chỉ xem trước. --send cho phép gửi thật. --watch theo dõi liên tục nhưng vẫn giới hạn tổng reply mỗi lượt chạy.');
    return;
  }
  const command = args[0] || 'run';
  if (!['run', 'login'].includes(command)) throw new Error('Lệnh hợp lệ: login hoặc run.');
  const known = new Set(['--send', '--watch', '--headless', '--config']);
  for (let i = 1; i < args.length; i++) {
    if (!known.has(args[i])) throw new Error(`Tham số không hợp lệ: ${args[i]}`);
    if (args[i] === '--config' && !args[++i]) throw new Error('Thiếu đường dẫn sau --config.');
  }
  const configIndex = args.indexOf('--config');
  const local = path.join(__dirname, 'config.local.json');
  const configFile = configIndex >= 0 ? path.resolve(args[configIndex + 1]) :
    fs.existsSync(local) ? local : path.join(__dirname, 'config.example.json');
  const config = validateConfig(JSON.parse(fs.readFileSync(configFile, 'utf8')));
  const runtime = path.join(__dirname, '.runtime');
  const unlock = acquireLock(path.join(runtime, 'run.lock'));
  let context;
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    context = await chromium.launchPersistentContext(path.join(runtime, 'profile'), {
      ...(process.env.BUFFER_CHROME_PATH ? { executablePath: process.env.BUFFER_CHROME_PATH } : { channel: 'chrome' }),
      headless: args.includes('--headless'), viewport: { width: 1280, height: 900 },
    });
    context.setDefaultTimeout(15000);
    const page = context.pages()[0] || await context.newPage();
    const operations = new Set();
    context.on('request', request => {
      const operation = operationName(request);
      if (operation) operations.add(operation);
    });
    await page.goto(config.communityUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (command === 'login') {
      const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
      try { await prompt.question('Đăng nhập Buffer trong Chrome vừa mở, vào đúng Community đã cấu hình, rồi nhấn Enter tại đây. '); }
      finally { prompt.close(); }
      await prepareCommunityPage(page, config);
      await assertScope(page, config);
      console.log('Đã lưu phiên đăng nhập trong .runtime/profile. Không có reply nào được gửi.');
      return;
    }
    const stateFile = path.join(runtime, 'state.json');
    const state = loadState(stateFile);
    let sent = 0;
    do {
      if (stopping) break;
      await prepareCommunityPage(page, config);
      const scan = {};
      const comments = await readComments(page, config, scan);
      fs.writeFileSync(path.join(runtime, 'scan.json'), JSON.stringify(scan, null, 2), { mode: 0o600 });
      fs.writeFileSync(path.join(runtime, 'comments.json'), JSON.stringify(comments, null, 2), { mode: 0o600 });
      const plan = buildPlan(comments, config, state, config.maxRepliesPerRun - sent);
      fs.writeFileSync(path.join(runtime, 'preview.json'), JSON.stringify(plan, null, 2), { mode: 0o600 });
      console.log(JSON.stringify({ mode: args.includes('--send') ? 'send' : 'preview', scope: config.scope || 'post', ...scan,
        planned: plan.map(item => ({ author: item.author, comment: item.text, reply: item.reply, url: item.url })) }, null, 2));
      if (scan.scrollLimitReached) console.warn('Đã chạm giới hạn quét; kết quả có thể chưa gồm mọi comment. Tăng maxScrollPages nếu cần.');
      if (args.includes('--send')) {
        for (const item of plan) {
          if (stopping || sent >= config.maxRepliesPerRun) break;
          const result = await sendReply(page, item, config, state, stateFile);
          if (result.sent) {
            sent++;
            console.log(`Đã gửi: ${result.replyUrl}`);
            // Failure to save the optional screenshot must not invalidate confirmed delivery.
            await page.screenshot({ path: path.join(runtime, `reply-${item.bufferCommentId}.png`) }).catch(() => {});
          }
        }
      }
      fs.writeFileSync(path.join(runtime, 'operations.json'), JSON.stringify([...operations].sort(), null, 2));
      if (!args.includes('--watch') || sent >= config.maxRepliesPerRun) break;
      console.log(`Chờ ${config.pollSeconds} giây. Đã gửi ${sent}/${config.maxRepliesPerRun}; Ctrl+C để dừng.`);
      for (let elapsed = 0; elapsed < config.pollSeconds && !stopping; elapsed++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!stopping) await page.goto(config.communityUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } while (!stopping);
  } finally {
    try { if (context) await context.close(); }
    finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); unlock(); }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
