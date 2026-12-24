const dayMs = 86_400_000;
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', timeStyle: 'short', hourCycle: 'h23' });
const stopWords = new Set('a an and as at by for from in introduces introducing into is new now of on the to with'.split(' '));
export const boardNames = { news: 'Tin AI', paper: 'Paper nổi bật' };
export const vietnamDay = (now = new Date()) => dateFormat.format(now);
export const vietnamTime = (now = new Date()) => timeFormat.format(now);

export function canonicalUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(key) || /^(fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch {
    return null;
  }
}

export function arxivId(value) {
  const url = new URL(value);
  const match = /^(?:www\.)?arxiv\.org$/.test(url.hostname)
    ? url.pathname.match(/^\/(?:abs|pdf|html)\/(.+?)(?:v\d+)?(?:\.pdf)?$/i)
    : url.hostname === 'huggingface.co' && url.pathname.match(/^\/papers\/(.+?)(?:v\d+)?$/i);
  const id = match?.[1];
  return id && /^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})$/i.test(id) ? id : null;
}

function titleWords(title) {
  return new Set((title.toLowerCase().match(/[\p{L}\p{N}]+(?:\.\d+)*/gu) ?? [])
    .filter(word => !stopWords.has(word)));
}

export function hasNewsContext(title, description) {
  if (!description?.trim()) return false;
  const titleTerms = titleWords(title);
  return [...titleWords(description)].some(word => !titleTerms.has(word));
}

const hasContext = item => item.kind === 'news' ? hasNewsContext(item.title, item.description) : Boolean(item.description);

function similarNews(left, right) {
  if (Math.abs(left.published - right.published) > 2 * dayMs) return false;
  const versions = title => (title.toLowerCase().match(/\bv?\d+(?:\.\d+)+\b/g) ?? [])
    .map(version => version.replace(/^v/, '')).sort().join(',');
  if (versions(left.title) !== versions(right.title)) return false;
  const a = titleWords(left.title);
  const b = titleWords(right.title);
  const common = [...a].filter(word => b.has(word)).length;
  return common >= 3 && common / (a.size + b.size - common) >= 0.78;
}

export function normalize(items) {
  return items.flatMap(item => {
    const url = canonicalUrl(item.url);
    if (!url || !item.title || !Number.isFinite(item.published) || !Object.hasOwn(boardNames, item.kind)) return [];
    const paperId = arxivId(url);
    return [{ ...item, url, paperId, code: canonicalUrl(item.code), votes: Number(item.votes) || 0 }];
  });
}

function score(item, now) {
  const age = Math.max(0, (now - item.published) / dayMs);
  return (item.kind === 'news' && item.origin ? 3 : 0) + Math.log1p(Math.max(0, item.votes)) / 2 - age;
}

export function makeDigest(items, now = new Date(), delivered = [], { latestAt } = {}) {
  const day = vietnamDay(now);
  const latest = latestAt !== undefined;
  const paperIds = new Set(items.filter(item => item.kind === 'paper').map(item => item.paperId).filter(Boolean));
  const groups = [];
  const seen = new Map();
  const eligible = items.filter(item => {
    if (latest) return item.kind === 'news' && !paperIds.has(item.paperId) &&
      item.published <= latestAt && vietnamDay(item.published) === day;
    return item.published <= +now + 60 * 60_000 && item.published >= +now - (item.kind === 'news' ? 2 : 5) * dayMs &&
      (item.kind === 'paper' || !paperIds.has(item.paperId));
  });
  eligible.sort((a, b) => Number(b.origin) - Number(a.origin) || score(b, now) - score(a, now) || a.url.localeCompare(b.url));
  for (const item of eligible) {
    const key = `${item.kind}:${item.paperId ?? item.url}`;
    const match = seen.get(key) ?? groups.find(group => item.kind === 'news' && group.kind === 'news' && similarNews(group, item));
    if (!match) {
      const group = { ...item, related: [] };
      seen.set(key, group);
      groups.push(group);
      continue;
    }
    seen.set(key, match);
    match.votes = Math.max(match.votes, item.votes);
    if (latest) match.published = Math.max(match.published, item.published);
    match.code ??= item.code;
    if (!hasContext(match) && hasContext(item)) match.description = item.description;
    if (item.url !== match.url && match.related.length < 3 && !match.related.includes(item.url)) match.related.push(item.url);
  }
  const fresh = groups.filter(item => !delivered.some(old => item.kind === old.kind &&
    ((item.paperId && item.paperId === old.paperId) || [item.url, ...item.related].some(url => [old.url, ...(old.related ?? [])].includes(url)) ||
     (item.kind === 'news' && similarNews(item, old)))));
  fresh.sort((a, b) => (latest ? 0 : score(b, now) - score(a, now)) || b.published - a.published || a.url.localeCompare(b.url));
  return {
    day,
    news: fresh.filter(item => item.kind === 'news' && hasContext(item)).slice(0, 5),
    paper: fresh.filter(item => item.kind === 'paper').slice(0, 3),
  };
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[value]);
function clip(text, size) {
  if (!text) return '';
  if (text.length <= size) return text;
  return `${text.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

export function render(digest, kind, html = false) {
  const text = html ? escapeHtml : String;
  const bold = value => html ? `<b>${text(value)}</b>` : text(value);
  const link = (label, url) => html ? `<a href="${text(url)}">${text(label)}</a>` : `${label}: ${url}`;
  const kinds = kind ? [kind] : Object.keys(boardNames);
  const latest = digest.updatedAt !== undefined;
  const sections = kinds.map(section => {
    const list = digest[section].map((item, index) => {
      const title = item.translatedTitle || item.title;
      const summary = item.kind === 'news' && !hasNewsContext(title, item.summary) ? '' : item.summary;
      const evidence = summary || item.description;
      const label = item.kind === 'paper' ? 'Dựa trên abstract' : summary ? 'Tóm tắt' : 'Trích nguồn';
      const evidenceLimit = item.kind === 'paper' ? 135 : kind ? 320 : 240;
      const links = [link(item.source, item.url)];
      if (kind && item.code) links.push(link('Code', item.code));
      if (kind) (item.related ?? []).forEach((url, index) => links.push(link(`Đọc thêm ${index + 1}`, url)));
      const reason = item.reason || (item.kind === 'paper' ? 'Được cộng đồng Hugging Face bình chọn.' : '');
      return [bold(`${index + 1}. ${clip(title, 125)}`),
        evidence && `${label}: ${text(clip(evidence, evidenceLimit))}`,
        reason && `Đáng chú ý: ${text(clip(reason, 90))}`,
        links.join(' · ')].filter(Boolean).join('\n');
    });
    const entries = list.join('\n\n') || 'Chưa có mục mới phù hợp.';
    return latest ? entries : `${bold(boardNames[section])}\n${entries}`;
  });
  const heading = latest ? `${bold(`Tin mới trong ngày · ${digest.day}`)}\n` +
    `Cập nhật lúc ${vietnamTime(digest.updatedAt)} ngày ${vietnamDay(digest.updatedAt)} (giờ Việt Nam)` : bold(`Bản tin sáng · ${digest.day}`);
  return [heading, ...sections].join('\n\n');
}
