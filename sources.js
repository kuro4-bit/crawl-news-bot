import { parseXml } from '@rgrove/parse-xml';
import { fetchArticleExcerpt } from './article.js';
import { canonicalUrl, hasNewsContext, vietnamDay } from './digest.js';

const hnBase = 'https://hacker-news.firebaseio.com/v0';
const minuteMs = 60_000;
const hackerNews = 'Hacker News';
const feeds = [
  ['OpenAI', 'https://openai.com/news/rss.xml'],
  ['Google AI', 'https://blog.google/innovation-and-ai/technology/ai/rss/'],
  ['Hugging Face Blog', 'https://huggingface.co/blog/feed.xml'],
];
const releases = [
  ['huggingface/transformers', 'Hugging Face Transformers'],
  ['ollama/ollama', 'Ollama'],
  ['vllm-project/vllm', 'vLLM'],
];
const aiTopic = /\b(ai|llms?|machine learning|deep learning|openai|anthropic|claude|gemini|qwen|deepseek|hugging face|ollama|mistral|codex|chatgpt|language models?|inference|agents?|transformers)\b/i;

export async function fetchJson(url, options = {}, timeout = 10_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    const details = [`HTTP ${response.status}`];
    let retryAt;
    if ([403, 429].includes(response.status) && new URL(url).hostname === 'api.github.com') {
      const result = await response.json().catch(() => null);
      if (typeof result?.message === 'string') {
        const authorization = new Headers(options.headers).get('authorization');
        const token = authorization?.match(/^Bearer (.+)$/i)?.[1];
        const message = token ? result.message.replaceAll(token, '[redacted]') : result.message;
        details.push(plainText(message).replace(/\p{Cc}+/gu, ' ').slice(0, 250));
      }
      for (const header of ['x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after']) {
        const value = response.headers.get(header);
        if (/^\d{1,12}$/.test(value ?? '')) details.push(`${header}=${value}`);
      }
      const now = Date.now();
      const resetAt = response.headers.get('x-ratelimit-remaining') === '0' ? Number(response.headers.get('x-ratelimit-reset')) * 1_000 : 0;
      const retryAfter = response.headers.get('retry-after');
      const secondaryAt = /^\d+$/.test(retryAfter ?? '') ? now + Number(retryAfter) * 1_000 : Date.parse(retryAfter);
      retryAt = Math.max(resetAt || 0, secondaryAt || 0);
      if (!retryAt && (response.status === 429 || /rate limit/i.test(result?.message ?? ''))) retryAt = now + minuteMs;
    }
    throw Object.assign(new Error(details.filter(Boolean).join(' · ')), { retryAt });
  }
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export function plainText(value = '') {
  return String(value ?? '').replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39);/g, entity => ({
      '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&nbsp;': ' ',
    })[entity]).replace(/\s+/g, ' ').trim();
}

export function parseFeed(xml, source, feedUrl) {
  const root = parseXml(xml).root;
  const elements = (node, name) => node.children.filter(child => child.type === 'element' && child.name === name);
  const content = (node, name) => elements(node, name)[0]?.text;
  const atom = root?.name === 'feed';
  const container = atom ? root : root?.name === 'rss' ? elements(root, 'channel')[0] : null;
  if (!container) throw new Error('Định dạng RSS/Atom không hợp lệ');
  return elements(container, atom ? 'entry' : 'item').slice(0, 40).flatMap(entry => {
    const link = atom ? elements(entry, 'link').find(node => !node.attributes.rel || node.attributes.rel === 'alternate')?.attributes.href
      : content(entry, 'link');
    if (!link) return [];
    let url;
    try {
      url = new URL(link.trim(), feedUrl).href;
    } catch {
      return [];
    }
    return [{ kind: 'news', title: plainText(content(entry, 'title')), url, source, origin: true,
      published: Date.parse(content(entry, 'pubDate') ?? content(entry, 'published') ?? content(entry, 'updated')),
      votes: 0, description: plainText(content(entry, 'description') ?? content(entry, 'summary') ?? content(entry, 'content')).slice(0, 2200) }];
  });
}

async function readHackerNewsStories(get, ids, warn) {
  const stories = [];
  const checked = [];
  for (let i = 0; i < ids.length; i += 12) {
    const idsInBatch = ids.slice(i, i + 12);
    const batch = await Promise.allSettled(idsInBatch.map(async id => get(`${hnBase}/item/${id}.json`)));
    for (const [index, result] of batch.entries()) {
      if (result.status !== 'fulfilled' || !result.value) continue;
      checked.push(idsInBatch[index]);
      stories.push(result.value);
    }
  }
  if (!stories.length && ids.length) throw new Error('Không đọc được các bài Hacker News');
  if (stories.length < ids.length) warn('Hacker News: một số bài không tải được.');
  const items = stories.filter(story => story.type === 'story' && story.url && !story.dead && !story.deleted && aiTopic.test(story.title))
    .map(story => ({ kind: 'news', title: plainText(story.title), url: story.url, source: hackerNews,
      origin: false, published: story.time * 1000, votes: story.score ?? 0, description: plainText(story.text) }));
  return { items, checked };
}

async function readExcerpts(candidates, getArticle, now) {
  const excerpts = await Promise.allSettled(candidates.map(async item => getArticle(item.url, item.title)));
  for (const [index, result] of excerpts.entries()) {
    const item = candidates[index];
    if (result.status === 'fulfilled' && result.value) item.description = result.value;
    if (now !== undefined) item.excerptAttemptedAt = now;
  }
}

async function fromHackerNews(get, getArticle, warn, context) {
  if (!context) {
    const ids = await get(`${hnBase}/topstories.json`);
    const { items } = await readHackerNewsStories(get, ids.slice(0, 60), warn);
    await readExcerpts(items.filter(item => !hasNewsContext(item.title, item.description)).slice(0, 12), getArticle);
    return { items };
  }

  const { now, cursor, storedItems } = context;
  const lists = await Promise.allSettled(['newstories', 'topstories'].map(async list => get(`${hnBase}/${list}.json`)));
  if (lists.every(result => result.status === 'rejected')) throw new Error('Không tải được danh sách Hacker News');
  const [recent, top] = lists.map(result => result.value ?? []);
  const seen = new Set(cursor ?? []);
  const ids = [...new Set([
    ...recent.filter(id => !seen.has(id)).slice(0, 28),
    ...top.slice(0, 24).filter(id => !seen.has(id)).slice(0, 12),
    ...top.slice(0, 8),
  ])];
  const { items, checked } = await readHackerNewsStories(get, ids, warn);
  const current = new Map(storedItems.map(item => [item.url, { ...item }]));
  const updates = new Map();
  for (const item of items) {
    const url = canonicalUrl(item.url);
    if (!url || !Number.isFinite(item.published)) continue;
    const saved = current.get(url);
    const merged = { ...saved, ...item, url };
    if (!hasNewsContext(item.title, item.description) && saved?.description) merged.description = saved.description;
    current.set(url, merged);
    updates.set(url, merged);
  }
  const missing = [...current.values()].filter(item => item.published >= now - 48 * 60 * minuteMs && item.published <= now &&
    !hasNewsContext(item.title, item.description) && (item.excerptAttemptedAt ?? -Infinity) <= now - 120 * minuteMs);
  const latest = missing.filter(item => vietnamDay(item.published) === vietnamDay(now))
    .sort((a, b) => b.published - a.published).slice(0, 4);
  const popular = missing.sort((a, b) => b.votes - a.votes || b.published - a.published).slice(0, 4);
  const candidates = [...new Set([...latest, ...popular])];
  await readExcerpts(candidates, getArticle, now);
  for (const item of candidates) updates.set(item.url, item);
  return { items: [...updates.values()], cursor: [...new Set([...checked, ...seen])].slice(0, 240) };
}

async function fromReleases(get, repo, source, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'crawl-news-bot' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const entries = await get(`https://api.github.com/repos/${repo}/releases?per_page=8`, {
    headers, ...(token && { redirect: 'error' }),
  });
  return entries.filter(entry => !entry.draft && !entry.prerelease && entry.published_at)
    .map(entry => ({ kind: 'news', title: `${source} ${plainText(entry.tag_name)}${entry.name && entry.name !== entry.tag_name ? ` — ${plainText(entry.name)}` : ''}`,
      url: entry.html_url, source, origin: true, published: Date.parse(entry.published_at), votes: 0,
      description: plainText(entry.body).slice(0, 2200) }));
}

async function fromPapers(get) {
  const entries = await get('https://huggingface.co/api/daily_papers?limit=50');
  return entries.filter(entry => entry.paper?.id).map(entry => {
    const paper = entry.paper;
    return { kind: 'paper', title: plainText(paper.title ?? entry.title), url: `https://arxiv.org/abs/${paper.id}`,
      source: 'Hugging Face Daily Papers', origin: true, description: plainText(paper.summary ?? entry.summary).slice(0, 3000),
      published: Date.parse(entry.publishedAt ?? paper.publishedAt), votes: paper.upvotes ?? 0, code: paper.githubRepo };
  });
}

export function sourceDefinitions({ get = fetchJson, getText = fetchText, getArticle = fetchArticleExcerpt,
  warn = console.error, env = process.env } = {}) {
  const githubToken = env.GITHUB_TOKEN?.trim();
  const defineSource = (name, minutes, load, group) => ({
    name, minInterval: minutes * minuteMs, maxInterval: minutes * 2 * minuteMs, group, load,
  });
  return [
    defineSource(hackerNews, 15, context => fromHackerNews(get, getArticle, warn, context), 'hn'),
    ...feeds.map(([name, url]) => defineSource(name, 15, async () => ({ items: parseFeed(await getText(url), name, url) }))),
    ...releases.map(([repo, name]) => defineSource(name, 60, async () => {
      try {
        return { items: await fromReleases(get, repo, name, githubToken) };
      } catch (error) {
        const message = String(error.message);
        throw Object.assign(new Error(githubToken ? message.replaceAll(githubToken, '[redacted]') : message), { retryAt: error.retryAt });
      }
    }, 'github')),
    defineSource('Hugging Face Daily Papers', 60, async () => ({ items: await fromPapers(get) })),
  ];
}

export async function collect(options = {}) {
  const sources = sourceDefinitions(options);
  const warn = options.warn ?? console.error;
  const results = await Promise.allSettled(sources.map(source => source.load()));
  const items = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') items.push(...result.value.items);
    else warn(`${sources[index].name}: ${result.reason.message}`);
  }
  if (results.every(result => result.status === 'rejected')) throw new Error('Không tải được nguồn nào.');
  return items;
}
