import { boardNames, render } from './digest.js';
import { setTimeout as sleep } from 'node:timers/promises';

export class TelegramError extends Error {
  constructor(code, retryAfter) {
    super(`Telegram API HTTP ${code}`);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export class Telegram {
  constructor(token) {
    this.token = token;
  }

  async call(method, parameters) {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 30_000 : 12_000),
    });
    const result = await response.json();
    if (!result.ok) throw new TelegramError(result.error_code ?? response.status, result.parameters?.retry_after);
    return result.result;
  }

  sendDigest(chat, digest, kind) {
    return this.call('sendMessage', {
      chat_id: chat, text: render(digest, kind, true), parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [Object.entries(boardNames).map(([key, text]) => ({
        text, callback_data: `${key}:${digest.day}`,
      }))] },
    });
  }
}

function matchesChat(chat, target) {
  return chat && (String(chat.id) === target || (chat.username && `@${chat.username.toLowerCase()}` === target.toLowerCase()));
}

export async function respond({ telegram, store, target }, update) {
  const callback = update.callback_query;
  const message = callback?.message ?? update.message;
  if (!matchesChat(message?.chat, target)) {
    if (callback) await telegram.call('answerCallbackQuery', { callback_query_id: callback.id });
    return;
  }
  const chat = message.chat.id;
  if (callback) {
    const match = /^(news|paper):(\d{4}-\d{2}-\d{2})$/.exec(callback.data ?? '');
    const snapshot = match && store.sent(target, match[2]);
    await telegram.call('answerCallbackQuery', { callback_query_id: callback.id,
      ...(snapshot ? {} : { text: 'Bản tin này hiện không khả dụng.' }) });
    if (snapshot) await telegram.sendDigest(chat, snapshot, match[1]);
    return;
  }
  const command = message.text?.trim().match(/^\/(start|news|papers|digest)(?:@\w+)?(?:\s|$)/)?.[1];
  if (!command) return;
  const snapshot = store.sent(target);
  if (snapshot) await telegram.sendDigest(chat, snapshot, { news: 'news', papers: 'paper' }[command]);
  else await telegram.call('sendMessage', { chat_id: chat, text: 'Chưa có bản tin đã gửi. Lịch gửi lúc 08:00 giờ Việt Nam.' });
}

export async function poll({ telegram, store, target }) {
  let offset = 0;
  while (true) {
    try {
      const updates = await telegram.call('getUpdates', { offset, timeout: 20, allowed_updates: ['message', 'callback_query'] });
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          await respond({ telegram, store, target }, update);
        } catch (error) {
          console.error(`Không xử lý được cập nhật Telegram: ${error.message}`);
        }
      }
    } catch (error) {
      if ([401, 409].includes(error.code)) throw error;
      console.error(`Mất kết nối nhận cập nhật Telegram: ${error.message}`);
      await sleep(Math.max(5, error.retryAfter || 0) * 1000);
    }
  }
}
