import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deliver, withinMorningWindow } from './bot.js';
import { makeDigest, normalize, render, vietnamDay } from './digest.js';
import { collect, parseFeed } from './sources.js';
import { Store } from './store.js';
import { addSummaries } from './summarize.js';
import { respond, TelegramError } from './telegram.js';

const morning = new Date('2026-12-17T01:00:00Z');
const yesterday = +morning - 60 * 60_000;
const article = (fields = {}) => ({ kind: 'news', title: 'Acme Nova 2.1 open coding model released', url: 'https://acme.example/nova',
  source: 'Acme', origin: true, description: 'A coding model.', published: yesterday, votes: 0, ...fields });

test('Đọc RSS và Atom, kể cả CDATA và URL tương đối', () => {
  const rss = `<rss><channel><item><title>One &amp; two</title><link>/one</link><pubDate>${morning.toUTCString()}</pubDate><description><![CDATA[<p>Details</p>]]></description></item></channel></rss>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom</title><link rel="self" href="/feed"/><link href="/story"/><updated>${morning.toISOString()}</updated></entry></feed>`;
  const [item] = parseFeed(rss, 'RSS', 'https://example.com/feed');
  assert.equal(item.title, 'One & two');
  assert.equal(item.description, 'Details');
  assert.equal(item.published, +morning);
  assert.equal(parseFeed(atom, 'Atom', 'https://example.com/feed')[0].url, 'https://example.com/story');
});

test('Dùng được dữ liệu paper khi các nguồn khác lỗi', async () => {
  const failing = async () => { throw new Error('offline'); };
  const warnings = [];
  const items = await collect({
    get: async url => url.includes('daily_papers') ? [{ publishedAt: morning.toISOString(), paper: {
      id: '2612.12345', title: 'A study', summary: 'The abstract.', upvotes: 50,
    } }] : failing(),
    getText: failing,
    warn: warning => warnings.push(warning),
  });
  assert.equal(items[0].url, 'https://arxiv.org/abs/2612.12345');
  assert.ok(warnings.length > 0);
  await assert.rejects(collect({ get: failing, getText: failing, warn: () => {} }), /Không tải được nguồn nào/);
});

test('Gộp URL, sự kiện và paper nhưng giữ hai phiên bản model', () => {
  const items = [article(), article({ source: 'Hacker News', origin: false, votes: 100, url: 'https://acme.example/nova?utm_source=hn' }),
    article({ source: 'Other', origin: false, title: 'Acme released Nova 2.1 open coding model', url: 'https://other.example/one' }),
    article({ title: 'Acme Nova 2.2 open coding model released', url: 'https://acme.example/nova-2-2' }),
    article({ kind: 'paper', title: 'A study', url: 'https://arxiv.org/pdf/2612.12345v2.pdf' }),
    article({ kind: 'paper', title: 'A study', url: 'https://huggingface.co/papers/2612.12345' }),
    article({ url: 'https://arxiv.org/abs/2612.12345' })];
  const digest = makeDigest(normalize(items), morning);
  assert.equal(digest.news.length, 2);
  assert.equal(digest.paper.length, 1);
  const release = digest.news.find(item => item.url === 'https://acme.example/nova');
  assert.deepEqual(release.related, ['https://other.example/one']);
  assert.equal(release.votes, 100);
  assert.equal(makeDigest(normalize(items), morning, [release]).news.length, 1);
});

test('Giờ gửi dùng múi giờ Việt Nam và phần văn bản Telegram vừa giới hạn', () => {
  assert.equal(vietnamDay(new Date('2026-12-16T17:00:00Z')), '2026-12-17');
  assert.equal(withinMorningWindow(new Date('2026-12-17T00:59:59Z')), false);
  assert.equal(withinMorningWindow(morning), true);
  assert.equal(withinMorningWindow(new Date('2026-12-17T03:00:00Z')), false);
  const long = article({ title: '<test>' + '😀'.repeat(100), description: '&'.repeat(500), reason: '🙂'.repeat(100), related: [] });
  const digest = { day: '2026-12-17', news: Array(5).fill(long), paper: Array(3).fill({ ...long, kind: 'paper' }) };
  const html = render(digest, undefined, true);
  assert.match(html, /&lt;test&gt;/);
  const visible = html.replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|amp);/g, 'a');
  assert.ok(visible.length < 4096);
});

test('Gửi một lần, lưu SQLite và mở đúng bảng sau khi khởi động lại', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'crawl-news-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'bot.sqlite');
  let store = new Store(path);
  t.after(() => { if (store) store.close(); });
  const messages = [];
  const telegram = { sendDigest: async (...args) => { messages.push(args); return { message_id: 10 }; }, call: async () => {} };
  const options = { store, telegram, target: '123', now: morning, load: async () => [article()], summarize: async digest => digest };
  const results = await Promise.all([deliver(options), deliver(options)]);
  assert.deepEqual(results.sort(), ['sent', 'skipped']);
  store.close();
  store = new Store(path);
  assert.equal(await deliver({ ...options, store }), 'sent');
  await respond({ store, telegram, target: '123' }, { callback_query: { id: '1', data: 'news:2026-12-17', message: { chat: { id: 123 } } } });
  assert.equal(messages.length, 2);
  assert.equal(messages[1][2], 'news');
  assert.equal(messages[1][1].news[0].url, 'https://acme.example/nova');
  store.close();
  store = null;
});

test('Thử lại khi bị từ chối rõ ràng, tránh gửi lại khi kết quả không rõ', async () => {
  const store = new Store(':memory:');
  try {
    const options = { store, target: '123', now: morning, load: async () => [article()], summarize: async digest => digest };
    await assert.rejects(deliver({ ...options, telegram: { sendDigest: async () => { throw new TelegramError(429, 1); } } }), /429/);
    assert.equal(store.delivery('123', vietnamDay(morning)).status, 'retry');
    await assert.rejects(deliver({ ...options, telegram: { sendDigest: async () => { throw new Error('timeout'); } } }), /Chưa rõ/);
    assert.equal(await deliver(options), 'uncertain');
  } finally {
    store.close();
  }
});

test('Các lệnh trong menu trả đúng bảng của chat cấu hình', async () => {
  const digest = { day: '2026-12-17', news: [], paper: [] };
  const replies = [];
  const context = { target: '123', store: { sent: () => digest },
    telegram: { sendDigest: async (chat, snapshot, kind) => replies.push({ chat, snapshot, kind }) } };
  for (const text of ['/start', '/digest', '/news', '/papers@crawnewsbot']) {
    await respond(context, { message: { text, chat: { id: 123 } } });
  }
  await respond(context, { message: { text: '/digest', chat: { id: 456 } } });
  assert.deepEqual(replies, [undefined, undefined, 'news', 'paper'].map(kind => ({ chat: 123, snapshot: digest, kind })));
});

test('Báo phản hồi muộn khi nhận lại lệnh, rồi vẫn mở đúng bảng', async () => {
  const digest = { day: '2026-12-17', news: [], paper: [] };
  const replies = [];
  await respond({ target: '123', store: { sent: () => digest },
    telegram: { sendDigest: async (...args) => replies.push(args) } },
  { message: { text: '/news', date: Math.floor(Date.now() / 1000) - 120, chat: { id: 123, type: 'private' } } });
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].slice(0, 3), [123, digest, 'news']);
  assert.match(replies[0][3], /đã chờ hơn một phút/);
});

test('Hướng dẫn khi gặp tin nhắn lạ và báo lỗi khi không đọc được bản tin', async t => {
  const replies = [];
  const chat = { id: 123, type: 'private' };
  const context = { target: '123', store: { sent: () => { throw new Error('Lỗi SQLite'); } },
    telegram: { call: async (method, payload) => replies.push({ method, ...payload }) } };
  const log = t.mock.method(console, 'error', () => {});
  await respond(context, { message: { text: 'Có tin mới không?', chat } });
  await respond(context, { message: { text: '/news', chat } });
  await respond(context, { callback_query: { id: '1', message: { chat }, data: 'paper:2026-12-17' } });
  await respond(context, { message: { text: 'Có tin mới không?', chat: { ...chat, type: 'group' } } });
  assert.deepEqual(replies.map(reply => reply.method), ['sendMessage', 'sendMessage', 'answerCallbackQuery']);
  assert.match(replies[0].text, /Dùng \/digest/);
  assert.match(replies[1].text, /gặp lỗi khi mở bản tin/);
  assert.equal(replies[2].text, replies[1].text);
  assert.equal(log.mock.callCount(), 2);
});

test('Dùng model mới và ghi lỗi API mà không lộ key', async t => {
  const digest = { news: [article()], paper: [] };
  const calls = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) return Response.json({ error: { code: 'invalid_api_key', message: 'fake-key' } }, { status: 401 });
    return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text: JSON.stringify({ items: [
      { title: 'Tiêu đề', summary: 'Một model lập trình.', reason: 'Có bản công bố.' },
    ] }) }] }] });
  });
  const log = t.mock.method(console, 'error', () => {});
  await addSummaries(digest, { OPENAI_API_KEY: 'fake-key' });
  assert.match(log.mock.calls[0].arguments[0], /HTTP 401 invalid_api_key/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /fake-key/);
  assert.equal(digest.news[0].summary, undefined);
  await addSummaries(digest, { OPENAI_API_KEY: 'fake-key' });
  assert.equal(digest.news[0].summary, 'Một model lập trình.');
  assert.equal(calls[0].model, 'gpt-6.1-terra');
  assert.equal(fetch.mock.callCount(), 2);
});
