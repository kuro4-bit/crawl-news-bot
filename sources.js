import { parseXml } from '@rgrove/parse-xml';
import { fetchArticleExcerpt } from './article.js';
import { hasNewsContext } from './digest.js';

const hnBase = 'https://hacker-news.firebaseio.com/v0';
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
    if ([403, 429].includes(response.status) && new URL(url).hostname === 'api.github.com') {
      const result = await response.json().catch(() => null);
      if (typeof result?.message === 'string') details.push(plainText(result.message).replace(/\p{Cc}+/gu, ' ').slice(0, 250));
      for (const header of ['x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after']) {
        const value = response.headers.get(header);
        if (/^\d{1,12}$/.test(value ?? '')) details.push(`${header}=${value}`);
      }
    }
    throw new Error(details.filter(Boolean).join(' · '));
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

async function fromHackerNews(get, getArticle, warn) {
  const ids = await get(`${hnBase}/topstories.json`);
  const stories = [];
  for (let i = 0; i < Math.min(ids.length, 60); i += 12) {
    const batch = await Promise.allSettled(ids.slice(i, i + 12).map(id => get(`${hnBase}/item/${id}.json`)));
    for (const result of batch) {
      if (result.status === 'fulfilled') stories.push(result.value);
    }
  }
  if (!stories.length && ids.length) throw new Error('Không đọc được các bài Hacker News');
  if (stories.length < Math.min(ids.length, 60)) warn('Hacker News: một số bài không tải được.');
  const items = stories.filter(story => story?.type === 'story' && story.url && !story.dead && !story.deleted && aiTopic.test(story.title))
    .map(story => ({ kind: 'news', title: plainText(story.title), url: story.url, source: 'Hacker News',
      origin: false, published: story.time * 1000, votes: story.score ?? 0, description: plainText(story.text) }));
  const needsContext = items.filter(item => !hasNewsContext(item.title, item.description)).slice(0, 12);
  const excerpts = await Promise.allSettled(needsContext.map(async item => getArticle(item.url, item.title)));
  for (const [index, result] of excerpts.entries()) {
    if (result.status === 'fulfilled' && result.value) needsContext[index].description = result.value;
  }
  return items;
}

async function fromReleases(get, repo, source) {
  const entries = await get(`https://api.github.com/repos/${repo}/releases?per_page=8`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'crawl-news-bot' },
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

export async function collect({ get = fetchJson, getText = fetchText, getArticle = fetchArticleExcerpt, warn = console.error } = {}) {
  const sources = [
    ['Hacker News', () => fromHackerNews(get, getArticle, warn)],
    ...feeds.map(([name, url]) => [name, async () => parseFeed(await getText(url), name, url)]),
    ...releases.map(([repo, name]) => [name, () => fromReleases(get, repo, name)]),
    ['Hugging Face Daily Papers', () => fromPapers(get)],
  ];
  const results = await Promise.allSettled(sources.map(([, load]) => load()));
  const items = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') items.push(...result.value);
    else warn(`${sources[index][0]}: ${result.reason.message}`);
  }
  if (results.every(result => result.status === 'rejected')) throw new Error('Không tải được nguồn nào.');
  return items;
}
