import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { vietnamDay, vietnamTime } from './digest.js';
import { createPipeline } from './pipeline.js';
import { Store } from './store.js';
import { Telegram, poll } from './telegram.js';

export async function deliver({ store, telegram, target, now = new Date(),
  prepare = () => createPipeline({ store, target }).prepareManual(now) }) {
  const day = vietnamDay(now);
  const existing = store.delivery(target, day);
  if (existing && existing.status !== 'retry') return existing.status;
  let digest = existing?.digest ?? await prepare();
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
    const pipeline = createPipeline({ store, target });
    console.log('Bot đang chạy. Các nguồn quét theo lịch riêng. Bản tin sáng chuẩn bị từ 07:45 và gửi lúc 08:00 (Asia/Ho_Chi_Minh).');
    let active = false;
    let doneDay;
    let retryAt = 0;
    const tick = async () => {
      const now = new Date();
      try {
        pipeline.tick(+now);
      } catch (error) {
        console.error(`Không cập nhật được lịch quét: ${error.message}`);
      }
      const day = vietnamDay(now);
      if (active || doneDay === day || +now < retryAt || !withinMorningWindow(now)) return;
      active = true;
      try {
        console.log(`Bản tin ${day}: ${await deliver({ ...context, now, prepare: () => pipeline.morningForSend(now) })}`);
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
      await poll({ ...context, getLatest: pipeline.latest });
    } finally {
      clearInterval(timer);
      await pipeline.drain();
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
