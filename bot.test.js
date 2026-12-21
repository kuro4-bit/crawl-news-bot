import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { excerptFromHtml, fetchArticleExcerpt } from './article.js';
import { deliver, withinMorningWindow } from './bot.js';
import { makeDigest, normalize, render, vietnamDay } from './digest.js';
import { collect, parseFeed } from './sources.js';
import { Store } from './store.js';
import { addSummaries } from './summarize.js';
import { respond, TelegramError } from './telegram.js';

const morning = new Date('2026-12-17T01:00:00Z');
const yesterday = +morning - 60 * 60_000;
const article = (fields = {}) => ({ kind: 'news', title: 'Acme Nova 2.1 open coding model released', url: 'https://acme.example/nova',
  source: 'Acme', origin: true, description: 'It runs locally with 8 GB of memory.', published: yesterday, votes: 0, ...fields });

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

test('Đọc mô tả và đoạn mở đầu bài gốc, bỏ qua điều hướng và nội dung ẩn', async () => {
  const html = `<html><head><meta property="og:description" content="The update adds local inference &amp; smaller downloads."></head>
    <body><article><nav><p>Links to other stories should never appear in this excerpt.</p></nav>
    <p>The model can now run on consumer hardware with eight gigabytes of memory.</p>
    <p hidden>This hidden paragraph should not appear in the description.</p></article></body></html>`;
  const excerpt = excerptFromHtml(html, 'Acme releases its AI model');
  assert.match(excerpt, /local inference & smaller downloads/);
  assert.match(excerpt, /consumer hardware with eight gigabytes of memory/);
  assert.doesNotMatch(excerpt, /other stories|hidden paragraph/);
  await assert.rejects(fetchArticleExcerpt('http://127.0.0.1/', 'Tin thử'), /URL bài viết không hợp lệ/);
});

test('Tin Hacker News có ngữ cảnh khi thiếu bản tóm tắt của Gemini', async () => {
  const stories = [
    { title: 'A new AI editor', url: 'https://example.com/editor', score: 90 },
    { title: 'An AI headline with no source context', url: 'https://example.com/headline', score: 100 },
    { title: 'How I run an LLM', url: 'https://example.com/setup', text: 'I ran a local model on a laptop.' },
  ];
  const requests = [];
  const context = 'The editor checks proposed code changes locally before showing them to the developer.';
  const items = await collect({
    get: async url => {
      if (url.endsWith('/topstories.json')) return [0, 1, 2];
      const match = url.match(/\/item\/(\d+)\.json$/);
      if (match) return { ...stories[Number(match[1])], type: 'story', time: yesterday / 1000 };
      throw new Error('offline');
    },
    getText: async () => { throw new Error('offline'); },
    getArticle: async url => {
      requests.push(url);
      if (url === stories[0].url) return context;
      throw new Error('offline');
    },
    warn: () => {},
  });
  const digest = makeDigest(normalize(items), morning);
  assert.deepEqual(requests, [stories[0].url, stories[1].url]);
  assert.deepEqual(digest.news.map(item => item.title), [stories[0].title, stories[2].title]);
  digest.news[0].summary = stories[0].title;
  const board = render(digest, 'news');
  assert.ok(board.includes(`Trích nguồn: ${context}`));
  assert.doesNotMatch(board, /headline with no source context|Được thảo luận trên Hacker News/);
});

test('Gộp URL, sự kiện và paper nhưng giữ hai phiên bản model', () => {
  const items = [article({ description: article().title }),
    article({ source: 'Hacker News', origin: false, votes: 100, url: 'https://acme.example/nova?utm_source=hn' }),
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
  assert.equal(release.description, article().description);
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
  const board = render(digest, 'news', true).replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|amp);/g, 'a');
  assert.ok(board.length < 4096);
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

test('Gọi Gemini với model đã chọn và ghi lỗi API mà không lộ key', async t => {
  const digest = { news: [article()], paper: [] };
  const calls = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    if (calls.length === 1) {
      return Response.json({ error: { status: 'PERMISSION_DENIED', message: 'fake-key' } }, { status: 403 });
    }
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
      { thought: true, text: 'Bỏ qua nội dung suy luận.' },
      { text: '{"items":[' },
      { text: JSON.stringify({ title: 'Tiêu đề', summary: 'Một model lập trình.', reason: 'Có bản công bố.' }) },
      { text: ']}' },
    ] } }] });
  });
  const log = t.mock.method(console, 'error', () => {});
  assert.equal(await addSummaries(digest, {}), digest);
  assert.equal(fetch.mock.callCount(), 0);
  await addSummaries(digest, { GEMINI_API_KEY: 'fake-key' });
  assert.match(log.mock.calls[0].arguments[0], /Gemini API HTTP 403 PERMISSION_DENIED/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /fake-key/);
  assert.equal(digest.news[0].summary, undefined);
  await addSummaries(digest, { GEMINI_API_KEY: 'fake-key', GEMINI_MODEL: 'gemini-3.6-flash' });
  assert.equal(digest.news[0].summary, 'Một model lập trình.');
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.match(calls[1].url, /\/gemini-3\.6-flash:generateContent$/);
  assert.equal(calls[1].headers['x-goog-api-key'], 'fake-key');
  assert.equal(calls[1].body.generationConfig.responseFormat.text.mimeType, 'APPLICATION_JSON');
  assert.deepEqual(JSON.parse(calls[1].body.contents[0].parts[0].text), [
    { kind: 'news', title: article().title, description: article().description },
  ]);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Dùng nội dung nguồn khi Gemini trả phản hồi bị chặn hoặc chưa hoàn tất', async t => {
  const digest = { news: [article()], paper: [] };
  const results = [
    { promptFeedback: { blockReason: 'SAFETY' } },
    { candidates: [{ finishReason: 'MAX_TOKENS' }] },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(results.shift()));
  const log = t.mock.method(console, 'error', () => {});
  for (const reason of ['SAFETY', 'MAX_TOKENS']) {
    assert.equal(await addSummaries(digest, { GEMINI_API_KEY: 'fake-key' }), digest);
    assert.deepEqual(digest.news, [article()]);
    assert.match(log.mock.calls.at(-1).arguments[0], new RegExp(reason));
  }
});
