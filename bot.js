import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeDigest, normalize, vietnamDay, vietnamTime } from './digest.js';
import { collect } from './sources.js';
import { Store } from './store.js';
import { addSummaries } from './summarize.js';
import { Telegram, poll } from './telegram.js';

const weekMs = 7 * 86_400_000;
const scanIntervalMs = 30 * 60_000;
const scanSlot = now => Math.floor(+now / scanIntervalMs);

async function refreshSources(store, load, now, clock = Date.now) {
  const items = normalize(await load());
  const updatedAt = clock();
  store.saveItems(items, +now - weekMs, updatedAt);
  return updatedAt;
}

export function createSourceScanner(store, { load = collect, clock = Date.now } = {}) {
  let pending;
  let lastSlot;
  function scan(now = clock()) {
    if (pending) return pending;
    lastSlot = scanSlot(now);
    pending = refreshSources(store, load, now, clock).finally(() => { pending = undefined; });
    return pending;
  }
  return {
    scan,
    scanIfDue(now = clock()) {
      if (!pending && lastSlot !== scanSlot(now)) return scan(now);
    },
  };
}

export function createLatestReader(store, { summarize = addSummaries, clock = Date.now } = {}) {
  let cached;
  return async () => {
    const now = clock();
    const day = vietnamDay(now);
    const snapshot = store.latestItems();
    if (!snapshot) return;
    const { updatedAt, items } = snapshot;
    if (cached?.updatedAt === updatedAt && cached.day === day) return cached.result;
    const digest = makeDigest(items, now, [], { latestAt: updatedAt });
    const result = summarize(digest).then(summary => ({ ...summary, updatedAt }));
    cached = { day, updatedAt, result };
    return result;
  };
}

export async function deliver({ store, telegram, target, now = new Date(), load = collect, summarize = addSummaries,
  refresh = () => refreshSources(store, load, now) }) {
  const day = vietnamDay(now);
  const existing = store.delivery(target, day);
  if (existing && existing.status !== 'retry') return existing.status;
  let digest = existing?.digest;
  if (!digest) {
    const cutoff = +now - weekMs;
    const cached = store.itemsSince(cutoff);
    try {
      await refresh();
    } catch (error) {
      if (!cached.length) throw error;
      console.error(`Dùng dữ liệu đã lưu: ${error.message}`);
    }
    const previous = store.recentlySentItems(target, vietnamDay(new Date(cutoff)));
    digest = await summarize(makeDigest(store.itemsSince(cutoff), now, previous));
  }
  if (!store.reserve(target, digest)) return 'skipped';
  digest = store.delivery(target, day).digest;
  try {
    const message = await telegram.sendDigest(target, digest);
    if (!Number.isInteger(message?.message_id)) throw new Error('Không nhận được mã tin nhắn từ Telegram');
    store.finish(target, day, 'sent', message.message_id);
  } catch (error) {
    const rejected = [400, 401, 403, 404, 429].includes(error.code);
    store.finish(target, day, rejected ? 'retry' : 'uncertain');
    if (!rejected) throw new Error('Chưa rõ Telegram đã nhận bản tin hay chưa. Kiểm tra cuộc trò chuyện trước khi gửi lại.', { cause: error });
    throw error;
  }
  return 'sent';
}

export function withinMorningWindow(now) {
  const time = vietnamTime(now);
  return time >= '08:00' && time < '10:00';
}

async function main() {
  const mode = process.argv[2] ?? 'run';
  if (!['run', 'send'].includes(mode)) throw new Error('Dùng: node --env-file=.env bot.js [run|send]');
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const target = process.env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !target) throw new Error('Cần cấu hình TELEGRAM_BOT_TOKEN và TELEGRAM_CHAT_ID.');
  const telegram = new Telegram(token);
  await telegram.call('getMe', {});
  const store = new Store(process.env.NEWS_DB_PATH || 'data/news.sqlite');
  const context = { store, telegram, target };
  try {
    if (mode === 'send') {
      console.log(`Bản tin hôm nay: ${await deliver(context)}`);
      return;
    }
    const scanner = createSourceScanner(store);
    const getLatest = createLatestReader(store);
    console.log('Bot đang chạy. Quét nguồn mỗi 30 phút. Bản tin sáng được gửi lúc 08:00 (Asia/Ho_Chi_Minh).');
    let active = false;
    let doneDay;
    let retryAt = 0;
    let scheduledScan;
    const tick = async () => {
      const now = new Date();
      const scan = scanner.scanIfDue(now);
      if (scan) {
        scheduledScan = scan.then(updatedAt => console.log(`Quét nguồn xong lúc ${vietnamTime(updatedAt)} giờ Việt Nam.`))
          .catch(error => console.error(`Không cập nhật được nguồn tin: ${error.message}`));
      }
      const day = vietnamDay(now);
      if (active || doneDay === day || +now < retryAt || !withinMorningWindow(now)) return;
      active = true;
      try {
        console.log(`Bản tin ${day}: ${await deliver({ ...context, now, refresh: () => scanner.scan(now) })}`);
        doneDay = day;
      } catch (error) {
        console.error(`Bản tin ${day}: ${error.message}`);
        retryAt = Date.now() + Math.max(60, error.retryAfter || 0) * 1000;
      } finally {
        active = false;
      }
    };
    const timer = setInterval(tick, 5_000);
    void tick();
    try {
      await poll({ ...context, getLatest });
    } finally {
      clearInterval(timer);
      await scheduledScan;
      while (active) await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
