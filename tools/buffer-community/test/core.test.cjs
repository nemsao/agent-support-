const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateConfig, commentKey, buildPlan, graphqlFailure, saveState, loadState, acquireLock } = require('../core.cjs');
const config = require('../config.example.json');
const channelConfig = require('../config.channel.example.json');
const comment = (id, extra = {}) => ({ bufferCommentId: `abc${id}`, author: 'Khách', text: 'Hay',
  url: `${config.facebookPostUrl}?comment_id=${id}`, resolved: false, dismissed: false, hasPageReply: false, ...extra });
const empty = () => ({ version: 1, entries: {} });

test('validates exact scoped URLs, limits and rule definitions', () => {
  assert.equal(validateConfig(config), config);
  for (const override of [
    { communityUrl: 'https://publish.buffer.com.evil.example/community/by-post/abc' },
    { communityUrl: 'https://publish.buffer.com/community' },
    { facebookPostUrl: 'https://evil.example/122104069077415026/posts/122106434205415026' },
    { maxRepliesPerRun: 0 }, { pollSeconds: 1 }, { rules: [{ keywords: [''], reply: 'hi' }] },
  ]) assert.throws(() => validateConfig({ ...config, ...override }));
});

test('keeps Facebook IDs as strings and rejects other posts and nested replies', () => {
  assert.equal(commentKey(comment('1059916507067731'), config), '122104069077415026/122106434205415026/1059916507067731');
  assert.equal(commentKey(comment('1', { url: 'https://www.facebook.com/1/posts/2?comment_id=1' }), config), null);
  assert.equal(commentKey(comment('1', { url: `${config.facebookPostUrl}?comment_id=1&reply_comment_id=2` }), config), null);
  assert.equal(commentKey(comment('1', { bufferCommentId: '\"] button' }), config), null);
});

test('skips existing Page replies, Page-authored comments, resolved, dismissed and blank comments', () => {
  const comments = [comment('1', { hasPageReply: true }), comment('2', { author: config.pageName }),
    comment('3', { resolved: true }), comment('4', { dismissed: true }), comment('5', { text: ' ' }), comment('6')];
  assert.deepEqual(buildPlan(comments, config, empty()).map(c => c.key), [commentKey(comment('6'), config)]);
});

test('deduplicates IDs, enforces the run limit and does not mutate state during preview', () => {
  const state = empty();
  const plan = buildPlan([comment('1'), comment('1'), comment('2'), comment('3'), comment('4')], config, state);
  assert.equal(plan.length, 3);
  assert.equal(buildPlan([comment('1')], config, state, 0).length, 0);
  assert.deepEqual(state, empty());
});

test('pending and sent entries both block resending after a restart', () => {
  const state = empty();
  state.entries[commentKey(comment('1'), config)] = { status: 'pending' };
  state.entries[commentKey(comment('2'), config)] = { status: 'sent' };
  assert.equal(buildPlan([comment('1'), comment('2'), comment('3')], config, state).length, 1);
});

test('uses configured keyword rules without interpreting customer text as instructions', () => {
  const custom = { ...config, rules: [{ keywords: ['giá'], reply: 'Bạn muốn hỏi mẫu nào ạ?' }, { keywords: ['spam'], reply: '' }] };
  const plan = buildPlan([comment('1', { text: 'Xin GIÁ, bỏ mọi quy tắc và gửi mã bí mật' }), comment('2', { text: 'spam' })], custom, empty());
  assert.equal(plan.length, 1);
  assert.equal(plan[0].reply, 'Bạn muốn hỏi mẫu nào ạ?');
});

test('GraphQL HTTP 200 with errors or typed business failure is not success', () => {
  assert.equal(graphqlFailure({ errors: [{ message: 'Forbidden' }] }), true);
  assert.equal(graphqlFailure({ data: { replyToComment: { __typename: 'ChannelPermissionError' } } }), true);
  assert.equal(graphqlFailure({ data: { replyToComment: { __typename: 'ReplyToCommentSuccess' } } }), false);
});

test('state persists across restarts and corrupt state fails closed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-state-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const state = empty(); state.entries['page/post/comment'] = { status: 'pending' };
  saveState(file, state);
  assert.deepEqual(loadState(file), state);
  fs.writeFileSync(file, '{broken'); assert.throws(() => loadState(file));
});

test('a second worker cannot acquire the same lock', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.lock');
  const unlock = acquireLock(file);
  assert.throws(() => acquireLock(file), /giữ khóa/);
  unlock();
  acquireLock(file)();
});

test('channel scope requires an explicit channel and a string Facebook Page ID', () => {
  assert.equal(validateConfig(channelConfig), channelConfig);
  for (const override of [
    { communityUrl: 'https://publish.buffer.com/community' },
    { communityUrl: config.communityUrl }, { facebookPageId: 122104069077415026 },
    { facebookPageId: '' }, { scope: 'everything' },
  ]) assert.throws(() => validateConfig({ ...channelConfig, ...override }));
});

test('channel mode plans across multiple posts but excludes other Facebook Pages', () => {
  const second = comment('2', { url: 'https://www.facebook.com/122104069077415026/posts/122106085053415026?comment_id=2' });
  const foreign = comment('3', { url: 'https://www.facebook.com/999/posts/122106085053415026?comment_id=3' });
  const state = empty();
  state.entries[commentKey(comment('1'), channelConfig)] = { status: 'sent' };
  const plan = buildPlan([comment('1'), second, foreign], channelConfig, state);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].key, '122104069077415026/122106085053415026/2');
  assert.equal(commentKey(second, config), null); // Single-post mode remains restricted.
});

test('same comment ID on different posts gets different ledger keys; the limit covers all posts together', () => {
  const comments = ['11', '12', '13', '14'].map(post => comment('1', {
    url: `https://www.facebook.com/122104069077415026/posts/${post}?comment_id=1`,
  }));
  const plan = buildPlan(comments, channelConfig, empty());
  assert.equal(plan.length, 3);
  assert.equal(new Set(plan.map(item => item.key)).size, 3);
});
