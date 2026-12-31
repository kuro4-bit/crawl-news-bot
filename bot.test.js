import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { excerptFromHtml, fetchArticleExcerpt } from './article.js';
import { deliver, withinMorningWindow } from './bot.js';
import { makeDigest, normalize, render, vietnamDay } from './digest.js';
import { createPipeline, createSummaryCache } from './pipeline.js';
import { collect, fetchJson, parseFeed, sourceDefinitions } from './sources.js';
import { Store } from './store.js';
import { addSummaries } from './summarize.js';
import { poll, respond, Telegram, TelegramError } from './telegram.js';

const morning = new Date('2026-12-17T01:00:00Z');
const yesterday = +morning - 60 * 60_000;
const minute = 60_000;
const article = (fields = {}) => ({ kind: 'news', title: 'Acme Nova 2.1 open coding model released', url: 'https://acme.example/nova',
  source: 'Acme', origin: true, description: 'It runs locally with 8 GB of memory.', published: yesterday, votes: 0, ...fields });
const source = (name, interval, load, group) => ({ name, minInterval: interval * minute, maxInterval: interval * 2 * minute, load, group });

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

test('Ghi lý do và giới hạn khi GitHub Releases trả 403', async t => {
  const reset = Math.floor(Date.now() / 1_000) + 600;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'API rate limit exceeded. Token: example-token' }, {
    status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset) },
  }));
  await assert.rejects(fetchJson('https://api.github.com/repos/ollama/ollama/releases', {
    headers: { Authorization: 'Bearer example-token' },
  }), error => {
    assert.match(error.message, /HTTP 403 · API rate limit exceeded\. Token: \[redacted\] · x-ratelimit-remaining=0/);
    assert.equal(error.retryAt, reset * 1_000);
    return true;
  });
});

test('GITHUB_TOKEN chỉ xác thực yêu cầu đọc GitHub Releases', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    requests.push({ host: url.hostname, authorization: new Headers(options.headers).get('authorization'), redirect: options.redirect });
    if (url.hostname === 'api.github.com') {
      return Response.json([{ tag_name: 'v1.0', html_url: 'https://github.com/example/model/releases/tag/v1.0',
        published_at: morning.toISOString(), body: 'The model now supports a smaller download.' }]);
    }
    if (url.pathname.endsWith('.json') || url.pathname.startsWith('/api/')) return Response.json([]);
    return new Response('<rss><channel/></rss>');
  });
  const items = await collect({ env: { GITHUB_TOKEN: ' example-token ' } });
  assert.equal(items.length, 3);
  const github = requests.filter(request => request.host === 'api.github.com');
  assert.equal(github.length, 3);
  assert.ok(github.every(request => request.authorization === 'Bearer example-token' && request.redirect === 'error'));
  assert.ok(requests.filter(request => request.host !== 'api.github.com').every(request => request.authorization === null));
  requests.length = 0;
  await collect({ env: {} });
  assert.ok(requests.every(request => request.authorization === null));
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
  store.saveItems(normalize([article()]), +morning - 86_400_000, +morning);
  const options = { store, telegram, target: '123', now: morning, prepare: () => makeDigest(normalize([article()]), morning) };
  const results = await Promise.all([deliver(options), deliver(options)]);
  assert.deepEqual(results.sort(), ['sent', 'skipped']);
  store.close();
  store = new Store(path);
  assert.equal(store.lastSourceScan(), +morning);
  assert.equal(await deliver({ ...options, store }), 'sent');
  await respond({ store, telegram, target: '123' }, { callback_query: { id: '1', data: 'news:2026-12-17', message: { chat: { id: 123 } } } });
  assert.equal(messages.length, 2);
  assert.equal(messages[1][2], 'news');
  assert.equal(messages[1][1].news[0].url, 'https://acme.example/nova');
  store.close();
  store = null;
});

test('Tạo bảng mới khi mở SQLite cũ và giữ bản tin đã gửi', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-news-migration-'));
  const path = join(dir, 'legacy.sqlite');
  const day = vietnamDay(morning);
  const item = article();
  const original = new DatabaseSync(path);
  original.exec(`CREATE TABLE items (source TEXT, url TEXT, published INTEGER, payload TEXT, PRIMARY KEY (source, url));
    CREATE TABLE deliveries (chat TEXT, day TEXT, status TEXT, payload TEXT, message_id INTEGER, PRIMARY KEY (chat, day));
    CREATE TABLE source_scan (id INTEGER PRIMARY KEY CHECK (id = 1), updated_at INTEGER NOT NULL);`);
  original.prepare('INSERT INTO items VALUES (?, ?, ?, ?)').run(item.source, item.url, item.published, JSON.stringify(item));
  original.prepare('INSERT INTO source_scan VALUES (1, ?)').run(+morning);
  original.prepare('INSERT INTO deliveries VALUES (?, ?, ?, ?, ?)').run('123', day, 'sent', JSON.stringify({ day, news: [item], paper: [] }), 7);
  original.close();
  const store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const pipeline = createPipeline({ store, target: '123', clock: () => +morning, sources: [], env: {} });
  pipeline.tick();
  await pipeline.drain();
  assert.equal(pipeline.latest().news[0].title, item.title);
  assert.equal(pipeline.latest().updatedAt, +morning);
  assert.equal(store.delivery('123', day).status, 'sent');
  assert.doesNotThrow(() => render(store.sent('123'), 'news'));
});

test('Mỗi nguồn có nhịp riêng, tự giãn lịch và cập nhật độc lập khi nguồn khác chậm', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = +morning;
  let fast = 0;
  let slow = 0;
  const slowSource = Promise.withResolvers();
  const sources = [source('RSS', 15, async () => ({ items: [article({ source: 'RSS',
    description: ++fast > 2 ? 'A new description adds hardware support.' : article().description })] })),
  source('GitHub', 60, () => { slow++; return slowSource.promise; }, 'github')];
  const pipeline = createPipeline({ store, target: '123', env: {}, clock: () => now, sources, log: () => {}, warn: () => {} });
  pipeline.tick();
  await nextTurn();
  assert.equal(pipeline.latest().news.length, 1);
  assert.equal(store.sourceSchedule('RSS').nextAt, now + 15 * minute);
  now += 15 * minute;
  pipeline.tick();
  await nextTurn();
  assert.equal(fast, 2);
  assert.equal(slow, 1);
  assert.equal(store.sourceSchedule('RSS').nextAt, now + 30 * minute);
  now += 29 * minute;
  pipeline.tick();
  assert.equal(fast, 2);
  now += minute;
  pipeline.tick();
  await nextTurn();
  assert.equal(fast, 3);
  assert.equal(store.sourceSchedule('RSS').nextAt, now + 15 * minute);
  slowSource.resolve({ items: [] });
  await pipeline.drain();
  assert.equal(store.sourceSchedule('GitHub').nextAt, now + 120 * minute);
});

test('/latest giữ trích đoạn đã lưu khi lượt quét lại thiếu ngữ cảnh', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = +morning;
  let entry = article({ source: 'Hacker News', origin: false });
  const pipeline = createPipeline({ store, target: '123', env: {}, clock: () => now, log: () => {},
    sources: [source('Hacker News', 15, async () => ({ items: [entry] }))] });
  pipeline.tick();
  await pipeline.drain();
  const saved = entry.description;
  assert.equal(pipeline.latest().news[0].description, saved);

  const replacement = 'The new build ships with offline support.';
  for (const [description, expected] of [['', saved], [entry.title, saved], [replacement, replacement]]) {
    now += 30 * 60_000;
    entry = { ...entry, description, votes: entry.votes + 1 };
    pipeline.tick();
    await pipeline.drain();
    const latest = pipeline.latest();
    assert.equal(latest.updatedAt, now);
    assert.equal(latest.news.length, 1);
    assert.equal(latest.news[0].description, expected);
    assert.equal(latest.news[0].votes, entry.votes);
  }
});

test('/latest hiện tin hôm nay theo giờ Việt Nam và giữ /news là bản tin sáng', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const newest = article({ title: 'An AI announcement this afternoon', url: 'https://acme.example/afternoon',
    published: Date.parse('2026-12-17T08:00:00Z'), origin: false });
  const lastNight = article({ title: 'A post from yesterday', url: 'https://acme.example/yesterday', published: Date.parse('2026-12-16T16:59:00Z') });
  let now = Date.parse('2026-12-17T08:31:00Z');
  const updatedAt = now - 60_000;
  const sent = makeDigest(normalize([article()]), morning);
  store.reserve('123', sent);
  store.finish('123', sent.day, 'sent', 1);

  const pipeline = createPipeline({ store, target: '123', env: {}, clock: () => now, sources: [] });
  const getLatest = pipeline.latest;
  const telegram = new Telegram('fake-token');
  const replies = [];
  t.mock.method(telegram, 'call', async (method, payload) => replies.push({ method, ...payload }));
  const command = (text, id = 123) => respond({ telegram, store, target: '123', getLatest }, { message: { text, chat: { id } } });

  await command('/latest');
  assert.match(replies.at(-1).text, /Chưa có dữ liệu quét nguồn/);
  store.saveItems(normalize([article(), newest, lastNight]), +morning - 86_400_000, updatedAt);
  pipeline.tick();
  await command('/latest@crawnewsbot');
  const latest = replies.at(-1);
  assert.match(latest.text, /Tin mới trong ngày · 2026-12-17/);
  assert.match(latest.text, /Cập nhật lúc 15:30 ngày 2026-12-17/);
  assert.match(latest.text, /1\. An AI announcement this afternoon/);
  assert.doesNotMatch(latest.text, /A post from yesterday/);
  assert.equal(latest.reply_markup, undefined);
  await command('/latest');
  assert.equal(replies.at(-1).text, latest.text);

  await command('/news');
  assert.match(replies.at(-1).text, /Bản tin sáng · 2026-12-17/);
  assert.doesNotMatch(replies.at(-1).text, /announcement this afternoon/);
  assert.equal(replies.at(-1).reply_markup.inline_keyboard[0][0].callback_data, 'news:2026-12-17');
  const replyCount = replies.length;
  await command('/latest', 456);
  assert.equal(replies.length, replyCount);

  now = Date.parse('2026-12-17T09:00:00Z');
  store.saveItems(normalize([article({ title: 'A later AI announcement', url: 'https://acme.example/latest', published: now - 1_000 })]),
    +morning - 86_400_000, now);
  pipeline.tick();
  await command('/latest');
  assert.match(replies.at(-1).text, /Cập nhật lúc 16:00/);
  assert.match(replies.at(-1).text, /1\. A later AI announcement/);

  now = Date.parse('2026-12-17T17:00:00Z');
  pipeline.tick();
  await command('/latest');
  assert.match(replies.at(-1).text, /Tin mới trong ngày · 2026-12-18/);
  assert.match(replies.at(-1).text, /Chưa có mục mới phù hợp/);
});

test('Thử lại khi bị từ chối rõ ràng, tránh gửi lại khi kết quả không rõ', async () => {
  const store = new Store(':memory:');
  try {
    const options = { store, target: '123', now: morning, prepare: () => makeDigest(normalize([article()]), morning) };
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

test('GitHub chờ đúng mốc reset dù bot khởi động lại, RSS vẫn quét theo lịch', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = +morning;
  const reset = now + 20 * minute;
  let github = 0;
  let rss = 0;
  const sources = [source('GitHub', 60, async () => {
    if (++github === 1) throw Object.assign(new Error('quota'), { retryAt: reset });
    return { items: [] };
  }, 'github'), source('RSS', 15, async () => { rss++; return { items: [article({ source: 'RSS' })] }; })];
  const options = { store, target: '123', env: {}, clock: () => now, sources, log: () => {}, warn: () => {} };
  let pipeline = createPipeline(options);
  pipeline.tick();
  await pipeline.drain();
  assert.equal(store.sourceSchedule('GitHub').nextAt, reset);
  assert.equal(pipeline.latest().news.length, 1);
  pipeline = createPipeline(options);
  now += 15 * minute;
  pipeline.tick();
  await pipeline.drain();
  assert.equal(rss, 2);
  assert.equal(github, 1);
  now = reset;
  pipeline.tick();
  await pipeline.drain();
  assert.equal(github, 2);
});

test('Hacker News ưu tiên ID mới và giới hạn số bài gốc phải tải', async () => {
  const now = +morning;
  const requested = [];
  const excerpts = [];
  let recent = Array.from({ length: 20 }, (_, index) => index + 100);
  const job = sourceDefinitions({ env: {}, warn: () => {}, get: async input => {
    if (input.endsWith('/newstories.json')) return recent;
    if (input.endsWith('/topstories.json')) return [11, 12];
    const id = Number(input.match(/\/item\/(\d+)\.json$/)[1]);
    requested.push(id);
    return { type: 'story', title: `AI performance update ${id}`, url: `https://example.com/articles/${id}`,
      time: (now - (200 - id) * 1_000) / 1_000, score: id < 20 ? 100 : 5 };
  }, getArticle: async url => {
    excerpts.push(url);
    return 'The new model includes support for lower memory devices.';
  } }).find(entry => entry.group === 'hn');
  const first = await job.load({ now, storedItems: [] });
  assert.equal(requested[0], recent[0]);
  assert.ok(excerpts.length <= 8 && excerpts.length > 0);
  assert.ok(excerpts.includes('https://example.com/articles/11'));
  recent = [200, ...recent];
  requested.length = 0;
  await job.load({ now: now + 15 * minute, cursor: first.cursor, storedItems: normalize(first.items) });
  assert.deepEqual(requested, [200, 11, 12]);
});

test('Dùng lại tóm tắt sau khi mở lại SQLite và tách cache theo nội dung và model', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crawl-news-cache-'));
  const path = join(dir, 'cache.sqlite');
  let store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let requests = 0;
  const summarize = async ({ news }) => {
    requests++;
    for (const item of news) Object.assign(item, { translatedTitle: 'Tin AI', summary: 'Hỗ trợ máy cấu hình thấp.', reason: '' });
  };
  const env = { GEMINI_API_KEY: 'fake-key' };
  const digest = { day: vietnamDay(morning), news: [article()], paper: [] };
  const cache = () => createSummaryCache(store, { env, summarize, clock: () => +morning });
  assert.deepEqual(await Promise.all([cache().fill([digest, digest]), cache().fill([digest])]), [true, false]);
  assert.equal(requests, 1);
  store.close();
  store = new Store(path);
  assert.equal(await cache().fill([digest]), false);
  assert.equal(cache().apply(digest).news[0].summary, 'Hỗ trợ máy cấu hình thấp.');
  const edited = { ...digest, news: [article({ description: 'It now supports another platform.' })] };
  assert.equal(await cache().fill([edited]), true);
  env.GEMINI_MODEL = 'alternative-model';
  assert.equal(await cache().fill([digest]), true);
  assert.equal(requests, 3);
});

test('Gemini lỗi vùng được tạm nghỉ và tiếp tục tóm tắt sau thời gian chờ', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  t.mock.method(console, 'error', () => {});
  let now = +morning;
  let tries = 0;
  const options = { env: { GEMINI_API_KEY: 'fake-key' }, clock: () => now,
    summarize: async ({ news }, _env, onFailure) => {
      if (++tries === 1) onFailure({ locationRestricted: true });
      else Object.assign(news[0], { translatedTitle: 'Tin hôm nay', summary: 'Model chạy trên thiết bị cũ.', reason: '' });
    } };
  const digest = { news: [article()], paper: [] };
  assert.equal(await createSummaryCache(store, options).fill([digest]), false);
  now += 59 * minute;
  assert.equal(await createSummaryCache(store, options).fill([digest]), false);
  assert.equal(tries, 1);
  now += minute;
  const cache = createSummaryCache(store, options);
  assert.equal(await cache.fill([digest]), true);
  assert.equal(cache.apply(digest).news[0].summary, 'Model chạy trên thiết bị cũ.');
});

test('Tóm tắt qua Gateway khi đường gọi trực tiếp còn trong thời gian chờ', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.setCooldown('gemini:gemini-3.5-flash-lite', +morning + 60 * minute);
  const gateway = 'https://gateway.ai.cloudflare.com/v1/abc123/crawl-news-gemini/google-ai-studio';
  const items = [{ title: 'Tin AI', summary: 'Model hỗ trợ thiết bị cấu hình thấp.', reason: '' }];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ items }) }] } }],
  }));
  const cache = createSummaryCache(store, {
    env: { CF_AIG_BASE_URL: `${gateway}/`, CF_AIG_TOKEN: 'fake-gateway-token' }, clock: () => +morning,
  });
  const digest = { news: [article()], paper: [] };

  assert.equal(await cache.fill([digest]), true);
  assert.equal(cache.apply(digest).news[0].summary, items[0].summary);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, `${gateway}/v1beta/models/gemini-3.5-flash-lite:generateContent`);
  assert.deepEqual(options.headers, {
    'Content-Type': 'application/json',
    'cf-aig-authorization': 'Bearer fake-gateway-token',
    'cf-aig-no-wholesale': 'true',
  });
  assert.equal(JSON.parse(options.body).generationConfig.responseFormat.text.mimeType, 'APPLICATION_JSON');
});

test('Chuẩn bị lúc 07:45 và gửi lúc 08:00 dù nguồn và Gemini còn chạy', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = +morning - 15 * minute;
  store.saveItems(normalize([article()]), now - 86_400_000, now);
  const slowSource = Promise.withResolvers();
  const slowGemini = Promise.withResolvers();
  let summaries = 0;
  const pipeline = createPipeline({ store, target: '123', clock: () => now, env: { GEMINI_API_KEY: 'fake-key' },
    log: () => {}, sources: [source('RSS', 15, () => slowSource.promise)], summarize: async ({ news }) => {
      summaries++;
      await slowGemini.promise;
      Object.assign(news[0], { translatedTitle: 'Tin mới', summary: 'Thiết bị cũ cũng chạy được.', reason: '' });
    } });
  pipeline.tick();
  try {
    assert.equal(store.board('morning', vietnamDay(now), '123').news.length, 1);
    const responses = [];
    const telegram = { sendDigest: async (_chat, digest) => { responses.push(digest); return { message_id: 1 }; } };
    await respond({ telegram, store, target: '123', getLatest: pipeline.latest }, { message: { chat: { id: 123 }, text: '/latest' } });
    assert.equal(responses[0].news[0].description, article().description);
    assert.equal(responses[0].news[0].summary, undefined);
    now = +morning;
    const send = { store, target: '123', telegram, now, prepare: () => pipeline.morningForSend(now) };
    assert.equal(await deliver(send), 'sent');
    assert.equal(await deliver(send), 'sent');
    assert.equal(responses.length, 2);
    assert.equal(responses[1].news[0].description, article().description);
    assert.equal(summaries, 1);
  } finally {
    slowSource.resolve({ items: [] });
    slowGemini.resolve();
    await pipeline.drain();
  }
  assert.equal(pipeline.latest().news[0].summary, 'Thiết bị cũ cũng chạy được.');
});

test('Tiếp tục nhận lệnh và trả nút bấm khi đang gửi kết quả /latest', async () => {
  const latestSend = Promise.withResolvers();
  const replies = [];
  const offsets = [];
  const digest = { day: '2026-12-17', news: [], paper: [] };
  const chat = { id: 123 };
  const commands = [
    { message: { chat: { id: 456 }, text: '/latest' } },
    { message: { chat, text: '/latest@crawnewsbot' } },
    { message: { chat, text: '/news' } },
    { callback_query: { id: '1', message: { chat }, data: 'paper:2026-12-17' } },
    { message: { chat, text: '/latest' } },
  ];
  let reads = 0;
  const context = { target: '123', store: { sent: () => digest },
    getLatest: () => { reads++; return { ...digest, updatedAt: +morning }; },
    telegram: {
      call: async (method, params) => {
        if (method === 'answerCallbackQuery') return replies.push(method);
        offsets.push(params.offset);
        if (offsets.length > 1) throw new TelegramError(409);
        return commands.map((update, index) => ({ ...update, update_id: index + 1 }));
      },
      sendDigest: async (_chat, snapshot, kind) => {
        if (snapshot.updatedAt) await latestSend.promise;
        replies.push(snapshot.updatedAt ? 'latest' : kind);
      },
    },
  };
  const stopped = assert.rejects(poll(context), error => error.code === 409);
  await nextTurn();
  const whileWaiting = { replies: [...replies], offsets: [...offsets] };
  latestSend.resolve();
  await stopped;

  assert.deepEqual(whileWaiting, { replies: ['news', 'answerCallbackQuery', 'paper'], offsets: [0, 6] });
  assert.deepEqual(replies, ['news', 'answerCallbackQuery', 'paper', 'latest']);
  assert.equal(reads, 1);
});

test('Lỗi kết nối Telegram hiện mã mạng và giữ kín token', async t => {
  const token = 'fake-telegram-token';
  const telegram = new Telegram(token);
  t.mock.method(globalThis, 'fetch', async () => {
    const first = Object.assign(new Error(token), { code: 'ETIMEDOUT' });
    const second = Object.assign(new Error(token), { code: 'ENETUNREACH' });
    throw new TypeError('fetch failed', { cause: new AggregateError([first, second]) });
  });
  await assert.rejects(telegram.call('getUpdates', {}), error => {
    assert.match(error.message, /Telegram getUpdates: ETIMEDOUT, ENETUNREACH/);
    assert.ok(!error.message.includes(token));
    return true;
  });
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
  assert.match(replies[0].text, /\/latest/);
  assert.match(replies[0].text, /\/digest/);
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
  assert.match(calls[1].body.systemInstruction.parts[0].text, /^Write the digest in Vietnamese\./);
  assert.equal(calls[1].body.generationConfig.responseFormat.text.mimeType, 'APPLICATION_JSON');
  assert.deepEqual(JSON.parse(calls[1].body.contents[0].parts[0].text), [
    { kind: 'news', title: article().title, description: article().description },
  ]);
  assert.equal(fetch.mock.callCount(), 2);
});

test('Log giữ thông báo FAILED_PRECONDITION của Gemini và che key', async t => {
  const digest = { news: [article()], paper: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: { status: 'FAILED_PRECONDITION', message: 'User location is not supported.\nKey: fake-key' },
  }, { status: 400 }));
  const log = t.mock.method(console, 'error', () => {});
  let failure;
  assert.equal(await addSummaries(digest, { GEMINI_API_KEY: 'fake-key' }, error => { failure = error; }), digest);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(failure.locationRestricted, true);
  assert.match(log.mock.calls[0].arguments[0], /400 FAILED_PRECONDITION · User location is not supported\. Key: \[redacted\]/);
  assert.doesNotMatch(log.mock.calls[0].arguments[0], /fake-key|\n/);
});

test('Kiểm tra địa chỉ Gateway và che token trong lỗi của Cloudflare', async t => {
  const digest = { news: [article()], paper: [] };
  const env = {
    CF_AIG_BASE_URL: 'https://example.com/v1/abc123/my-gateway/google-ai-studio',
    CF_AIG_TOKEN: 'fake-gateway-token', GEMINI_API_KEY: 'fake-key',
  };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    errors: [{ code: 2044, message: 'Provider credentials required. fake-gateway-token fake-key' }],
  }, { status: 400 }));
  const log = t.mock.method(console, 'error', () => {});
  assert.equal(await addSummaries(digest, env), digest);
  assert.equal(fetch.mock.callCount(), 0);
  assert.match(log.mock.calls[0].arguments[0], /CF_AIG_BASE_URL/);

  env.CF_AIG_BASE_URL = 'https://gateway.ai.cloudflare.com/v1/abc123/my-gateway/google-ai-studio';
  assert.equal(await addSummaries(digest, env), digest);
  assert.equal(fetch.mock.callCount(), 1);
  const detail = log.mock.calls[1].arguments[0];
  assert.match(detail, /Cloudflare AI Gateway HTTP 400 2044/);
  assert.doesNotMatch(detail, /fake-gateway-token|fake-key/);
  assert.deepEqual(digest.news, [article()]);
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

test('Thử lại khi Gemini trả 503 và tôn trọng thời gian Retry-After', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const digest = { news: [article()], paper: [] };
  const signals = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signals.push(signal);
    if (signals.length === 1) {
      return Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503, headers: { 'Retry-After': '4' } });
    }
    const items = [{ title: 'Model lập trình mới', summary: 'Model chạy cục bộ với 8 GB RAM.', reason: '' }];
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ items }) }] } }] });
  });
  const log = t.mock.method(console, 'error', () => {});
  const result = addSummaries(digest, { GEMINI_API_KEY: 'fake-key' });
  await nextTurn();
  t.mock.timers.tick(3_999);
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await result;
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(signals[0], signals[1]);
  assert.equal(digest.news[0].summary, 'Model chạy cục bộ với 8 GB RAM.');
  assert.equal(log.mock.callCount(), 0);
});

test('Dùng trích đoạn gốc sau hai lần thử lại nếu Gemini vẫn trả 503', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const digest = { news: [article()], paper: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503 }));
  const log = t.mock.method(console, 'error', () => {});
  const result = addSummaries(digest, { GEMINI_API_KEY: 'fake-key' });
  await nextTurn();
  t.mock.timers.tick(2_500);
  await nextTurn();
  t.mock.timers.tick(2_500);
  assert.deepEqual(await result, { news: [article()], paper: [] });
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments[0], /Gemini API HTTP 503 UNAVAILABLE/);
});

test('Dùng nội dung nguồn khi Retry-After vượt thời gian còn lại', async t => {
  const digest = { news: [article()], paper: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { status: 'UNAVAILABLE' } }, { status: 503, headers: { 'Retry-After': '120' } }));
  t.mock.method(console, 'error', () => {});
  assert.deepEqual(await addSummaries(digest, { GEMINI_API_KEY: 'fake-key' }), { news: [article()], paper: [] });
  assert.equal(fetch.mock.callCount(), 1);
});
