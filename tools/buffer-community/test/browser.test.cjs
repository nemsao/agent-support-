const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { readComments, buildPlan, sendReply, loadState, assertScope, prepareCommunityPage } = require('../core.cjs');
const baseConfig = require('../config.example.json');
const channelConfig = require('../config.channel.example.json');

// Isolated fixture; every URL is intercepted. No real Buffer or Facebook request is sent.
async function fixture(t, options = {}) {
  const browser = await chromium.launch({
    ...(process.env.BUFFER_CHROME_PATH ? { executablePath: process.env.BUFFER_CHROME_PATH } : { channel: 'chrome' }), headless: true,
  });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const config = { ...(options.channel ? channelConfig : baseConfig), confirmationTimeoutMs: 1200 };
  const firstPost = baseConfig.facebookPostUrl;
  const secondPost = 'https://www.facebook.com/122104069077415026/posts/122106085053415026';
  const cardHtml = (id, url) => `<li data-comment-wrapper="true" data-comment-id="${id}" data-resolved="false" style="min-height:320px">
      <button data-testid="comment-expand-button" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');this.closest('li').querySelector('form').hidden=false">Expand</button>
      <article data-testid="comment-item" data-replied="false" data-dismissed="false">
        <header><span translate="no">Khách test</span></header><div><span translate="no">Hay</span></div>
        <a href="${url}?comment_id=${id === 'abc123' ? '123' : '124'}">Open in new tab</a>
      </article>
      <form hidden onsubmit="return false"><textarea aria-label="Reply to comment from Khách test"></textarea><button data-fixture-send type="button">Reply</button></form>
      </li>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-browser-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const state = loadState(stateFile);
  let requests = 0;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'graph.buffer.com') {
      requests++;
      return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(
        options.businessError ? { data: { replyToComment: { __typename: 'PermissionError' } } } :
          { data: { replyToComment: { __typename: 'ReplyToCommentSuccess' } } }) });
    }
    if (![config.communityUrl, `${config.communityUrl}/posts`].includes(route.request().url())) return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8"></head><body>
      <h1>cctv aumatic</h1>
      ${options.channel ? `<a role="radio" aria-label="Switch to comments view" aria-checked="${!options.postsView}" onclick="this.setAttribute('aria-checked','true');history.pushState({},'', '${config.communityUrl}')">List</a>` : ''}
      <section ${options.channel ? '' : 'role="region" aria-label="Comments for this post"'}>
      <div id="feed-container" ${options.lazy ? 'style="height:180px;overflow:auto"' : ''}>
      <ol aria-label="Comments list" aria-busy="false">${cardHtml('abc123', firstPost)}
      ${options.channel && !options.lazy ? cardHtml('abc124', secondPost) : ''}</ol></div></section><script>
      function bindSend(){document.querySelectorAll('[data-fixture-send]').forEach(button=>{button.onclick=async()=>{
        const card=button.closest('li'),text=card.querySelector('textarea').value;
        const response=await fetch('https://graph.buffer.com/?_o=ReplyToComment',{method:'POST',body:JSON.stringify({operationName:'ReplyToComment',variables:{input:{commentId:card.getAttribute('data-comment-id'),text}}})});
        const payload=await response.json();
        if(payload.data.replyToComment.__typename!=='ReplyToCommentSuccess'||${!!options.missingProof})return;
        const article=document.createElement('article');article.setAttribute('data-reply-id','local-fixture');
        const header=document.createElement('header'),author=document.createElement('span');author.setAttribute('translate','no');author.textContent='cctv aumatic';header.append(author);
        const body=document.createElement('span');body.setAttribute('translate','no');body.textContent=text;
        const link=document.createElement('a');link.href=card.querySelector('a').href+'&reply_comment_id=456';
        article.append(header,body,link);card.append(article);
      };});}bindSend();
      if(${!!options.lazy}) document.querySelector('#feed-container').addEventListener('scroll',()=>{
        const feed=document.querySelector('ol');feed.setAttribute('aria-busy','true');
        setTimeout(()=>{feed.insertAdjacentHTML('beforeend',${JSON.stringify(cardHtml('abc124', secondPost))});feed.setAttribute('aria-busy','false');bindSend();},200);
      },{once:true});
      </script></body></html>` });
  });
  await page.goto(config.communityUrl + (options.postsView ? '/posts' : ''));
  return { page, config, state, stateFile, requests: () => requests };
}

test('preview reads a rendered comment and sends no network write', async t => {
  const f = await fixture(t);
  const plan = buildPlan(await readComments(f.page, f.config), f.config, f.state);
  assert.equal(plan.length, 1); assert.equal(plan[0].author, 'Khách test'); assert.equal(plan[0].text, 'Hay');
  assert.equal(f.requests(), 0); assert.equal(fs.existsSync(f.stateFile), false);
});

test('send verifies the internal request and final Facebook reply ID, then blocks duplicate execution', async t => {
  const f = await fixture(t);
  const [item] = buildPlan(await readComments(f.page, f.config), f.config, f.state);
  const result = await sendReply(f.page, item, f.config, f.state, f.stateFile);
  assert.equal(result.sent, true); assert.match(result.replyUrl, /reply_comment_id=456/);
  assert.equal(loadState(f.stateFile).entries[item.key].status, 'sent');
  assert.equal((await sendReply(f.page, item, f.config, f.state, f.stateFile)).skipped, true);
  assert.equal(f.requests(), 1);
  assert.equal(buildPlan(await readComments(f.page, f.config), f.config, { entries: {} }).length, 0);
});

test('GraphQL business errors leave a persistent pending record and never retry', async t => {
  const f = await fixture(t, { businessError: true });
  const [item] = buildPlan(await readComments(f.page, f.config), f.config, f.state);
  await assert.rejects(sendReply(f.page, item, f.config, f.state, f.stateFile), /GraphQL/);
  assert.equal(loadState(f.stateFile).entries[item.key].status, 'pending');
  assert.equal(buildPlan([item], f.config, loadState(f.stateFile)).length, 0);
  assert.equal(f.requests(), 1);
});

test('HTTP success without a rendered Facebook reply link stays pending', async t => {
  const f = await fixture(t, { missingProof: true });
  const [item] = buildPlan(await readComments(f.page, f.config), f.config, f.state);
  await assert.rejects(sendReply(f.page, item, f.config, f.state, f.stateFile), /chưa thấy ID reply/);
  assert.equal(loadState(f.stateFile).entries[item.key].status, 'pending');
});

test('changing the page scope prevents any reply', async t => {
  const f = await fixture(t);
  await f.page.goto('about:blank');
  await assert.rejects(assertScope(f.page, f.config), /trang khác/);
  assert.equal(f.requests(), 0);
});

test('channel List scans comments from multiple posts without a per-post region', async t => {
  const f = await fixture(t, { channel: true });
  const diagnostics = {};
  const comments = await readComments(f.page, f.config, diagnostics);
  assert.equal(comments.length, 2);
  assert.equal(diagnostics.postsRead, 2);
  assert.equal(diagnostics.scrollLimitReached, false);
  assert.equal(buildPlan(comments, f.config, f.state).length, 2);
  assert.equal(f.requests(), 0);
});

test('channel setup switches a persisted posts view into the scoped List view', async t => {
  const f = await fixture(t, { channel: true, postsView: true });
  await assert.rejects(assertScope(f.page, f.config), /trang khác/);
  await prepareCommunityPage(f.page, f.config);
  await assertScope(f.page, f.config);
  assert.equal(f.page.url(), f.config.communityUrl);
  await f.page.getByRole('radio').evaluate(element => element.setAttribute('aria-checked', 'false'));
  await assert.rejects(assertScope(f.page, f.config), /List view/);
});

test('channel scan scrolls and waits for a lazily loaded comment from another post', async t => {
  const f = await fixture(t, { channel: true, lazy: true });
  const diagnostics = {};
  const comments = await readComments(f.page, f.config, diagnostics);
  assert.equal(comments.length, 2);
  assert.equal(diagnostics.postsRead, 2);
  assert.equal(diagnostics.scrollLimitReached, false);
  assert.equal(f.requests(), 0);
});

test('scan reports a reached scrolling limit instead of claiming full coverage', async t => {
  const f = await fixture(t, { channel: true });
  const diagnostics = {};
  await readComments(f.page, { ...f.config, maxScrollPages: 1 }, diagnostics);
  assert.equal(diagnostics.scrollLimitReached, true);
});

test('channel sends to two different posts with separate duplicate records', async t => {
  const f = await fixture(t, { channel: true });
  const plan = buildPlan(await readComments(f.page, f.config), f.config, f.state);
  for (const item of plan) assert.equal((await sendReply(f.page, item, f.config, f.state, f.stateFile)).sent, true);
  assert.equal(f.requests(), 2);
  assert.equal(Object.keys(loadState(f.stateFile).entries).length, 2);
  assert.equal(buildPlan(await readComments(f.page, f.config), f.config, loadState(f.stateFile)).length, 0);
});
