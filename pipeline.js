import { createHash } from 'node:crypto';
import { makeDigest, normalize, vietnamDay, vietnamTime } from './digest.js';
import { sourceDefinitions } from './sources.js';
import { addSummaries, geminiModel, geminiRoute, summaryPromptVersion } from './summarize.js';

const minute = 60_000;
export const retentionMs = 7 * 24 * 60 * minute;
const sourceItemsWindow = 48 * 60 * minute;
const summaryPollMs = 30_000;

function withinPreparationWindow(now) {
  const time = vietnamTime(now);
  return time >= '07:45' && time < '08:00';
}

export function createSummaryCache(store, { env = process.env, clock = Date.now, summarize = addSummaries } = {}) {
  const model = geminiModel(env);
  const route = geminiRoute(env);
  const cooldown = route === 'gateway' ? `gemini:gateway:${model}` : `gemini:${model}`;
  const keyFor = item => createHash('sha256').update(JSON.stringify([
    item.paperId ?? item.url, model, summaryPromptVersion, item.kind, item.title, item.description,
  ])).digest('hex');

  function apply(digest) {
    const withSummary = item => {
      const saved = store.summary(keyFor(item));
      return saved ? { ...item, ...saved } : item;
    };
    return { ...digest, news: digest.news.map(withSummary), paper: digest.paper.map(withSummary) };
  }

  async function fill(digests) {
    const now = +clock();
    if (!route || store.cooldown(cooldown) > now) return false;
    const until = now + 2 * minute;
    const claimed = new Map();
    let added = false;
    try {
      for (const digest of digests) {
        for (const item of [...digest.news, ...digest.paper]) {
          if (claimed.size >= 8 || !item.description?.trim()) continue;
          const key = keyFor(item);
          if (store.claimSummary(key, now, until)) claimed.set(key, { ...item });
        }
      }
      if (!claimed.size) return false;
      const items = [...claimed.values()];
      const batch = { news: items.filter(item => item.kind === 'news'), paper: items.filter(item => item.kind === 'paper') };
      let failure;
      await summarize(batch, env, error => { failure = error; });
      if (failure) {
        store.setCooldown(cooldown, +clock() + (failure.locationRestricted ? 60 : 5) * minute);
        if (failure.locationRestricted) console.error('Tạm dừng gọi Gemini trong 60 phút vì lỗi vị trí.');
        return false;
      }
      for (const [key, item] of claimed) {
        if (!Object.hasOwn(item, 'translatedTitle')) continue;
        const { translatedTitle, summary, reason } = item;
        store.finishSummary(key, until, { translatedTitle, summary, reason });
        claimed.delete(key);
        added = true;
      }
      return added;
    } finally {
      for (const key of claimed.keys()) store.finishSummary(key, until);
    }
  }

  return { apply, fill };
}

export function createPipeline({ store, target, env = process.env, clock = Date.now,
  sources = sourceDefinitions({ env }), summarize = addSummaries, log = console.log, warn = console.error }) {
  const summaries = createSummaryCache(store, { env, clock, summarize });
  const pendingSources = new Map();
  const githubCooldown = env.GITHUB_TOKEN?.trim() ? 'github:authenticated' : 'github:public';
  let latest;
  let morning;
  let preparedDay;
  let publishedDay;
  let publishedAt;
  let nextSummaryAt = 0;
  let pendingSummary;

  function buildMorning(now) {
    const cutoff = +now - retentionMs;
    const previous = store.recentlySentItems(target, vietnamDay(cutoff));
    return makeDigest(store.itemsSince(cutoff), now, previous);
  }

  function publish(now = +clock()) {
    const day = vietnamDay(now);
    const updatedAt = store.lastSourceScan();
    if (updatedAt !== undefined) {
      const current = makeDigest(store.itemsSince(now - retentionMs), now, [], { latestAt: updatedAt });
      current.updatedAt = updatedAt;
      const candidate = buildMorning(now);
      store.saveBoard('latest', summaries.apply(current));
      if (withinPreparationWindow(now)) {
        store.saveBoard('morning', candidate, target);
        preparedDay = day;
      }
      latest = current;
      morning = candidate;
    }
    publishedDay = day;
    publishedAt = updatedAt;
  }

  async function scan(source, state, now) {
    try {
      const storedItems = source.group === 'hn' ? store.sourceItems(source.name, now - sourceItemsWindow) : [];
      const result = await source.load({ now, storedItems, cursor: state?.cursor });
      const finishedAt = +clock();
      const changed = store.saveItems(normalize(result.items), finishedAt - retentionMs, finishedAt);
      const interval = changed ? source.minInterval : Math.min(source.maxInterval, (state?.interval ?? source.minInterval) * 2);
      store.saveSourceSchedule(source.name, { nextAt: finishedAt + interval, interval, cursor: result.cursor ?? state?.cursor });
      publish(finishedAt);
      log(`${source.name}: quét xong lúc ${vietnamTime(finishedAt)} giờ Việt Nam.`);
    } catch (error) {
      const finishedAt = +clock();
      const interval = state?.interval ?? source.minInterval;
      const retryAt = Number.isSafeInteger(error.retryAt) && error.retryAt > finishedAt ? error.retryAt : undefined;
      if (source.group === 'github' && retryAt) store.setCooldown(githubCooldown, retryAt);
      store.saveSourceSchedule(source.name, { nextAt: retryAt ?? finishedAt + interval, interval, cursor: state?.cursor });
      warn(`${source.name}: ${error.message}`);
    }
  }

  function scanDue(now) {
    for (const source of sources) {
      if (pendingSources.has(source.name) || (source.group === 'github' && store.cooldown(githubCooldown) > now)) continue;
      const state = store.sourceSchedule(source.name);
      if (state?.nextAt > now || !store.claimSource(source.name, now, source.minInterval)) continue;
      const task = scan(source, state, now).catch(error => warn(`${source.name}: không lưu được lịch quét (${error.message})`))
        .finally(() => pendingSources.delete(source.name));
      pendingSources.set(source.name, task);
    }
  }

  function tick(now = +clock()) {
    const day = vietnamDay(now);
    if (publishedDay !== day || publishedAt !== store.lastSourceScan() || (withinPreparationWindow(now) && preparedDay !== day)) publish(now);
    scanDue(now);
    if (pendingSummary || now < nextSummaryAt || !latest) return;
    nextSummaryAt = now + summaryPollMs;
    pendingSummary = summaries.fill([latest, morning]).then(changed => { if (changed) publish(); })
      .catch(error => warn(`Không lưu được tóm tắt: ${error.message}`)).finally(() => { pendingSummary = undefined; });
  }

  function morningForSend(now) {
    const prepared = store.board('morning', vietnamDay(now), target);
    if (prepared) return summaries.apply(prepared);
    if (store.lastSourceScan() === undefined) throw new Error('Chưa có dữ liệu nguồn để chuẩn bị bản tin.');
    return summaries.apply(buildMorning(now));
  }

  return {
    tick,
    morningForSend,
    latest: () => store.board('latest', vietnamDay(clock())),
    async prepareManual(now) {
      scanDue(+now);
      await Promise.all(pendingSources.values());
      if (store.lastSourceScan() === undefined) throw new Error('Chưa có dữ liệu nguồn để chuẩn bị bản tin.');
      const digest = buildMorning(now);
      await summaries.fill([digest]);
      return summaries.apply(digest);
    },
    async drain() {
      await Promise.all([...pendingSources.values(), pendingSummary]);
    },
  };
}
