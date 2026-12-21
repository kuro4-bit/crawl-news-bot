import { boardNames, render } from './digest.js';
import { setTimeout as sleep } from 'node:timers/promises';

const delayedReply = 'Bot vừa nhận được tin nhắn đã chờ hơn một phút.';
const unavailable = 'Bot đang gặp lỗi khi mở bản tin. Bạn thử lại sau ít phút nhé.';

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
    let response;
    let result;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parameters),
        signal: AbortSignal.timeout(method === 'getUpdates' ? 30_000 : 12_000),
      });
      result = await response.json();
    } catch (error) {
      const causes = error.cause instanceof AggregateError ? error.cause.errors : [error.cause];
      const codes = [...new Set(causes.map(cause => cause?.code).filter(code =>
        typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)))];
      const detail = error.name === 'TimeoutError' ? 'hết thời gian chờ' : codes.join(', ');
      const responseError = response ? `HTTP ${response.status}, không đọc được phản hồi` : 'không kết nối được';
      throw new Error(`Telegram ${method}: ${detail || responseError}`);
    }
    if (!result.ok) throw new TelegramError(result.error_code ?? response.status, result.parameters?.retry_after);
    return result.result;
  }

  sendDigest(chat, digest, kind, notice) {
    const message = {
      chat_id: chat, text: [notice, render(digest, kind, true)].filter(Boolean).join('\n\n'), parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    };
    if (digest.updatedAt === undefined) {
      message.reply_markup = { inline_keyboard: [Object.entries(boardNames).map(([key, text]) => ({
        text, callback_data: `${key}:${digest.day}`,
      }))] };
    }
    return this.call('sendMessage', message);
  }
}

function matchesChat(chat, target) {
  return chat && (String(chat.id) === target || (chat.username && `@${chat.username.toLowerCase()}` === target.toLowerCase()));
}

function readCommand(text) {
  return text?.trim().match(/^\/(start|news|papers|digest|latest)(?:@\w+)?(?:\s|$)/)?.[1];
}

export async function respond({ telegram, store, target, getLatest }, update) {
  const callback = update.callback_query;
  const message = callback?.message ?? update.message;
  if (!matchesChat(message?.chat, target)) {
    if (callback) await telegram.call('answerCallbackQuery', { callback_query_id: callback.id });
    return;
  }
  const chat = message.chat.id;
  let kind;
  let day;
  let notice;
  let latest = false;
  if (callback) {
    const match = /^(news|paper):(\d{4}-\d{2}-\d{2})$/.exec(callback.data ?? '');
    if (!match) {
      await telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'Nút này hiện không khả dụng.' });
      return;
    }
    [, kind, day] = match;
  } else {
    const text = message.text?.trim();
    if (!text || message.from?.is_bot) return;
    if (Number.isInteger(message.date) && Date.now() - message.date * 1000 > 60_000) notice = delayedReply;
    const command = readCommand(text);
    if (!command) {
      if (message.chat.type === 'private') {
        const help = 'Bot chưa hiểu tin nhắn này. Dùng /latest để xem tin mới trong ngày, /digest để xem bản tin sáng, /news để xem tin AI hoặc /papers để xem nghiên cứu.';
        await telegram.call('sendMessage', { chat_id: chat, text: [notice, help].filter(Boolean).join('\n\n') });
      }
      return;
    }
    latest = command === 'latest';
    kind = { news: 'news', latest: 'news', papers: 'paper' }[command];
  }

  let snapshot;
  let errorText;
  try {
    snapshot = latest ? await getLatest() : store.sent(target, day);
  } catch (error) {
    console.error(`Không đọc được bản tin: ${error.message}`);
    errorText = unavailable;
  }
  if (callback) {
    await telegram.call('answerCallbackQuery', { callback_query_id: callback.id,
      ...(snapshot ? {} : { text: errorText ?? 'Bản tin này hiện không khả dụng.' }) });
  } else if (!snapshot) {
    const empty = latest ? 'Chưa có dữ liệu quét nguồn. Bạn thử lại sau ít phút nhé.' :
      'Chưa có bản tin đã gửi. Lịch gửi lúc 08:00 giờ Việt Nam.';
    const text = errorText ?? empty;
    await telegram.call('sendMessage', { chat_id: chat, text: [notice, text].filter(Boolean).join('\n\n') });
  }
  if (snapshot) await telegram.sendDigest(chat, snapshot, kind, notice);
}

export async function poll(context) {
  const { telegram, target } = context;
  let offset = 0;
  let pendingLatest;
  async function handle(update) {
    try {
      await respond(context, update);
    } catch (error) {
      console.error(`Không xử lý được cập nhật Telegram: ${error.message}`);
    }
  }
  try {
    while (true) {
      try {
        const updates = await telegram.call('getUpdates', { offset, timeout: 20, allowed_updates: ['message', 'callback_query'] });
        for (const update of updates) {
          offset = update.update_id + 1;
          const message = update.message;
          const latest = readCommand(message?.text) === 'latest' && !message.from?.is_bot && matchesChat(message.chat, target);
          if (latest) {
            // The configured chat shares one reply while a /latest request is in progress.
            pendingLatest ??= handle(update).finally(() => { pendingLatest = undefined; });
          } else {
            await handle(update);
          }
        }
      } catch (error) {
        if ([401, 409].includes(error.code)) throw error;
        console.error(`Mất kết nối nhận cập nhật Telegram: ${error.message}`);
        await sleep(Math.max(5, error.retryAfter || 0) * 1000);
      }
    }
  } finally {
    await pendingLatest;
  }
}
