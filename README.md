# crawl-news-bot

Bot Telegram gom tin AI và nghiên cứu, gộp bài trùng và gửi bản tin lúc **08:00 giờ Việt Nam** (`Asia/Ho_Chi_Minh`). Mỗi bản tin có tối đa **5 tin AI** và **3 paper**. Hai nút **Tin AI** và **Paper nổi bật** mở từng bảng từ bản tin đã gửi.

Với mục Hacker News chỉ có tiêu đề, bot thử lấy mô tả và đoạn mở đầu từ bài gốc. Tin AI thiếu ngữ cảnh sau khi gộp nguồn sẽ được bỏ qua. Bảng **Tin AI** hiển thị phần tóm tắt dài hơn bản tin chính.

## Cài đặt lần đầu

Cần Node.js 24 trở lên và truy cập Internet. Chạy các lệnh sau trong PowerShell từ thư mục repo.

```powershell
node --version
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

| Biến trong `.env` | Điền giá trị gì |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Token lấy từ [@BotFather](https://t.me/BotFather). |
| `TELEGRAM_CHAT_ID` | ID dạng số của chat nhận tin. Với nhóm công khai hoặc kênh công khai, có thể dùng `@username`. |
| `GEMINI_API_KEY` | Key API từ [Google AI Studio](https://aistudio.google.com/apikey) để bot tóm tắt bằng tiếng Việt. Có thể để trống. |
| `GEMINI_MODEL` | Mặc định `gemini-3.5-flash-lite`. Nếu đổi, chọn model Gemini hỗ trợ đầu ra JSON có cấu trúc và có thể dùng với key của bạn. |
| `CF_AIG_BASE_URL` | URL tùy chọn để gọi Gemini qua Cloudflare AI Gateway, dạng `https://gateway.ai.cloudflare.com/v1/ACCOUNT_ID/GATEWAY_ID/google-ai-studio`. |
| `CF_AIG_TOKEN` | Token có quyền chạy Gateway. Lưu Gemini key trong **Provider Keys** với provider **Google AI Studio** và alias `default`. |
| `GITHUB_TOKEN` | Token GitHub tùy chọn để đọc các bản phát hành công khai với hạn mức theo tài khoản. Dùng [fine-grained token](https://github.com/settings/personal-access-tokens/new) với quyền chỉ đọc tài nguyên công khai. |
| `NEWS_DB_PATH` | Vị trí SQLite, mặc định `data/news.sqlite` tính từ thư mục chạy bot. |

Giữ token và key trong `.env` trên máy chạy bot. Git đã bỏ qua `.env`, các file `.env.*` chứa cấu hình riêng và thư mục `data/` mặc định.

Nếu đã có `.env` từ phiên bản dùng OpenAI, thêm `GEMINI_API_KEY`, chạy `node --env-file=.env preview.js` để kiểm tra rồi khởi động lại `bot.js run`.

Khi dùng Cloudflare AI Gateway, điền cả `CF_AIG_BASE_URL` và `CF_AIG_TOKEN`. Gateway lấy Gemini key đã lưu. Để gọi Gemini trực tiếp, để trống cả hai biến Cloudflare và điền `GEMINI_API_KEY`. [Hướng dẫn Google AI Studio trên Cloudflare](https://developers.cloudflare.com/ai-gateway/usage/providers/google-ai-studio/)

### Lấy chat ID cho chat riêng

1. Điền token vào `.env` và lưu. Tạm dừng `bot.js run` nếu đang chạy.
2. Mở chat riêng với bot vừa tạo, bấm **Start** và gửi `/start`.
3. Chạy đoạn PowerShell dưới đây. Kết quả chỉ in ID của chat riêng có tin nhắn `/start`. Điền ID đó vào `TELEGRAM_CHAT_ID`. [Telegram Bot API `getUpdates`](https://core.telegram.org/bots/api#getupdates)

```powershell
@'
const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) throw new Error('Chua dien TELEGRAM_BOT_TOKEN trong .env');
const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
const result = await response.json();
if (!result.ok) throw new Error(`Telegram HTTP ${result.error_code ?? response.status}`);
const ids = new Set(result.result.map(update => update.message)
  .filter(message => message?.chat?.type === 'private' && !message.from?.is_bot && /^\/start(?:\s|$)/.test(message.text ?? ''))
  .map(message => message.chat.id));
if (!ids.size) console.log('Chua thay /start. Hay gui lai lenh trong chat rieng voi bot.');
else console.log([...ids].join('\n'));
'@ | node --env-file=.env --input-type=module -
```

Với **nhóm hoặc kênh**, thêm bot và cấp quyền gửi tin. Khi gửi vào kênh, cấp quyền quản trị cho phép đăng bài. Dùng ID trong `message.chat.id` cho nhóm. Để lấy ID kênh riêng tư, gọi `getUpdates` với `allowed_updates` gồm `channel_post` trước khi đăng một tin kiểm tra, rồi đọc `channel_post.chat.id`.

### Cài menu lệnh trong Telegram

Gửi `/setcommands` cho [@BotFather](https://t.me/BotFather), chọn bot rồi dán danh sách sau.

```text
start - Mở bot và xem bản tin gần nhất
digest - Xem bản tin sáng gần nhất
news - Xem bảng Tin AI
latest - Xem tin AI mới trong ngày và giờ cập nhật
papers - Xem bảng Paper nổi bật
```

## Chạy và kiểm soát bot

| Bạn muốn | Lệnh chạy trong thư mục repo |
| --- | --- |
| Xem bản tin từ nguồn thật trong terminal | `node preview.js` |
| Xem trước với cấu hình tóm tắt tiếng Việt | `node --env-file=.env preview.js` |
| Gửi một bản tin ngay vào chat đã cấu hình | `node --env-file=.env bot.js send` |
| Bật quét tin, nhận lệnh và gửi bản tin sáng | `node --env-file=.env bot.js run` |
| Chạy các bài kiểm thử | `npm test` |

**Thứ tự thử lần đầu** là `preview.js`, `bot.js send`, rồi `bot.js run`. Khi thấy dòng `Bot đang chạy`, mở chat đã cấu hình và thử `/news` hoặc `/papers`. `/start` và `/digest` mở bản tin đã gửi gần nhất. Các nút trên một bản tin cũ mở bảng đã lưu cho đúng ngày ghi trên bản tin đó.

- **Tin mới trong ngày.** `/latest` đọc bản đã chuẩn bị trong SQLite, với tối đa 5 tin AI đăng hôm nay, mới nhất trước, cùng giờ quét thành công gần nhất. Bot cập nhật bản lưu khi nguồn hoặc tóm tắt hoàn tất. Trong lúc Gemini đang xử lý, bản lưu dùng trích đoạn nguồn cho những mục chưa có tóm tắt. `/news` mở bảng Tin AI của bản tin sáng đã gửi.
- **Lịch quét từng nguồn.** RSS và Hacker News bắt đầu với nhịp **15 phút**, giãn tới **30 phút** khi ít thay đổi. GitHub Releases và Daily Papers chạy mỗi **60–120 phút**. Nguồn có tin mới quay về nhịp nhanh. Các nguồn chạy độc lập. GitHub chờ đến mốc reset nếu hết hạn mức và bot lưu lịch quét trong SQLite qua các lần khởi động lại.
- **Gửi và xem trước.** `preview.js` chỉ in ra terminal và lấy nguồn tại thời điểm chạy. `send` quét các nguồn đã đến lượt, dùng dữ liệu và tóm tắt đã lưu để gửi bản tin ngày hiện tại rồi thoát. Lần gửi đó được tính là bản tin của ngày và lịch sáng dùng cùng lịch sử chống gửi lặp.
- **Bật và dừng.** Giữ `bot.js run` hoạt động để nhận lệnh. Khi chạy trực tiếp trong terminal, nhấn **Ctrl+C** để dừng. Sau khi sửa `.env`, khởi động lại `run` để nạp cấu hình mới. Chỉ chạy một tiến trình `run` cho mỗi token.
- **Khi bot bị gián đoạn.** Bot chỉ có thể trả lời khi kết nối với Telegram. Telegram giữ cập nhật chưa nhận tối đa 24 giờ. Khi bot nhận lại tin nhắn đã chờ hơn một phút, bot báo phản hồi muộn và xử lý lệnh. Tin nhắn riêng ngoài danh sách lệnh nhận hướng dẫn. Nếu bot đang chạy nhưng gặp lỗi đọc bản tin, bot báo để bạn thử lại sau. [Telegram Bot API](https://core.telegram.org/bots/api#getting-updates)
- **Lịch gửi.** Bot chuẩn bị bản tin từ **07:45** và gửi lúc **08:00** giờ Việt Nam. Lúc gửi, bot lấy danh sách đã chuẩn bị và những tóm tắt đang có trong SQLite. Nếu bot khởi động muộn, nó có thể gửi bù từ dữ liệu đã lưu đến trước **10:00**. Sau 10:00, dùng `send` nếu chat chưa có lượt gửi thành công hôm đó.
- **Thử mà giữ nguyên lịch của chat chính.** Cấu hình một chat thử và file SQLite riêng trong `.env.test` rồi chạy `node --env-file=.env.test bot.js send`. Giữ `run` dùng `.env` nếu muốn chat chính tiếp tục nhận lệnh và lịch sáng.

### Xem tiến trình và log trên Windows

Nếu chạy trực tiếp, log xuất hiện trong terminal. Nếu chạy nền và chuyển log vào `data/`, lệnh dưới đây tìm tiến trình nhận lệnh và xem các file log gần nhất.

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -match '\bbot\.js["'']?\s+run\b' } |
  Select-Object ProcessId, CommandLine

Get-ChildItem data -Filter 'bot-*.log' |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 2 |
  ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 30 }
```

Để dừng bot chạy nền, kiểm tra dòng lệnh của đúng tiến trình trong kết quả trên rồi chạy `Stop-Process -Id <ProcessId>`, thay `<ProcessId>` bằng số vừa kiểm tra. Sau đó có thể bật lại bằng `node --env-file=.env bot.js run` trong terminal.

### Kiểm tra trạng thái gửi hôm nay

Đoạn PowerShell sau chỉ đọc SQLite và in trạng thái cùng ID tin nhắn Telegram. Nếu đã thay `NEWS_DB_PATH`, lệnh sử dụng đường dẫn trong `.env`.

```powershell
@'
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { vietnamDay } from './digest.js';

const day = vietnamDay();
const path = process.env.NEWS_DB_PATH || 'data/news.sqlite';
const chat = process.env.TELEGRAM_CHAT_ID?.trim();
const db = existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null;
try {
  const row = chat && db?.prepare('SELECT status, message_id FROM deliveries WHERE chat = ? AND day = ?').get(chat, day);
  console.log({ day, status: row?.status ?? 'no_record', message_id: row?.message_id ?? null });
} finally {
  db?.close();
}
'@ | node --env-file=.env --input-type=module -
```

| Trạng thái | Cách xử lý |
| --- | --- |
| `no_record` | Chưa có bản ghi gửi hôm nay cho chat này. Kiểm tra lịch hoặc dùng `send`. |
| `sent` | Telegram đã xác nhận nhận bản tin. Dùng `message_id` để đối chiếu và `/digest` để mở lại bản tin. |
| `retry` | Telegram đã từ chối. Xem log, sửa nguyên nhân rồi dùng `send` để thử lại. |
| `sending` hoặc `uncertain` | Đang gửi hoặc chưa xác định Telegram đã nhận hay chưa. Kiểm tra tiến trình và chat trước khi xử lý để tránh đăng trùng. Bot giữ nguyên bản ghi này khi chạy lại. |

## Xử lý lỗi thường gặp

| Triệu chứng | Kiểm tra |
| --- | --- |
| Có menu nhưng `/news`, `/papers` hoặc nút bấm im lặng | Kiểm tra `bot.js run` đang chạy, lệnh được gửi trong đúng chat nhận tin và đã có một bản tin được gửi. |
| Telegram `401` | Kiểm tra token của đúng bot trong `.env`. Nếu đã đổi token ở BotFather, cập nhật file rồi khởi động lại. |
| Telegram `400` hoặc `403` khi gửi | Kiểm tra chat ID. Với chat riêng, dùng ID tài khoản đã nhắn `/start`, tránh dùng ID của bot. Với nhóm hoặc kênh, kiểm tra bot còn ở trong chat và có quyền gửi bài. |
| Telegram `409` khi nhận lệnh | Kiểm tra tiến trình `run` trùng, lệnh `getUpdates` đang chạy hoặc webhook cũ. Dừng tiến trình thừa và chỉ giữ một chế độ nhận cập nhật. |
| Gemini `400 INVALID_ARGUMENT`, `401` hoặc `403` | Kiểm tra `GEMINI_API_KEY` và quyền gọi Gemini API. Với lỗi `400`, kiểm tra model có hỗ trợ đầu ra JSON có cấu trúc. Trong lúc lỗi, bản tin dùng tiêu đề và trích đoạn gốc. |
| Gemini `404 NOT_FOUND` | Kiểm tra `GEMINI_MODEL` và quyền truy cập model. Thử lại bằng `preview.js` trước khi gửi thật. |
| Gemini `429 RESOURCE_EXHAUSTED` | Kiểm tra hạn mức của dự án trên Google AI Studio. Trong lúc lỗi, bản tin dùng nội dung nguồn. |
| Gemini `503 UNAVAILABLE` | Bot chờ rồi thử lại tối đa hai lần trong giới hạn 60 giây. Nếu Gemini vẫn chưa phục vụ được, bot dùng tiêu đề và trích đoạn gốc. |
| Cloudflare AI Gateway `401`, `403` hoặc `2044` | Kiểm tra token có quyền gọi Gateway, URL trỏ đến đúng Gateway và key Google AI Studio đã lưu với alias `default`. |
| Gemini `FAILED_PRECONDITION` do vị trí | Tiến trình quét tạm ngừng gọi Gemini 60 phút, dùng tóm tắt đã lưu và trích đoạn nguồn, rồi thử lại các mục còn thiếu. |
| GitHub Releases `403` với `x-ratelimit-remaining=0` | IP máy chạy bot đã hết hạn mức gọi công khai. Thêm `GITHUB_TOKEN` vào cấu hình server rồi khởi động lại bot để dùng hạn mức theo tài khoản. |
| Tin hoặc paper ít hơn bình thường | Xem log lỗi nguồn. Bot có thể dùng các nguồn còn tải được và dữ liệu đã lưu, đồng thời bỏ qua mục đã gửi gần đây. |

## Dữ liệu và nơi chỉnh hành vi

- [sources.js](sources.js) chứa danh sách RSS của OpenAI, Google AI, Hugging Face Blog, cùng Hacker News, GitHub Releases và Hugging Face Daily Papers.
- [digest.js](digest.js) lọc và xếp hạng mục, rồi chọn tối đa 5 tin và 3 paper. Tin dùng cửa sổ 48 giờ, paper dùng 5 ngày. Bot gộp URL có mã theo dõi, paper theo mã arXiv và tin cùng sự kiện khi tiêu đề đủ giống. Hai bài viết rất khác tiêu đề vẫn có thể lọt qua bộ lọc.
- [bot.js](bot.js) chứa khung giờ gửi. [pipeline.js](pipeline.js) điều phối lịch quét, bản tin đã chuẩn bị và cache tóm tắt theo bài, nội dung, model và phiên bản prompt.
- [summarize.js](summarize.js) gọi Gemini API để tóm tắt tiếng Việt. Paper được tóm tắt dựa trên abstract. Tăng `summaryPromptVersion` khi thay đổi prompt hoặc định dạng tóm tắt.
- SQLite lưu các mục đã gom, lịch quét, tóm tắt, bản tin theo ngày và lịch sử gửi. Giữ `data/` hoặc vị trí `NEWS_DB_PATH` trên ổ đĩa lâu dài để dùng lại dữ liệu và giữ cơ chế chống gửi lặp sau khi khởi động lại.
