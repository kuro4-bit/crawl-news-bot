# crawl-news-bot

Bot Telegram gom tin AI và nghiên cứu, gộp bài trùng và gửi bản tin lúc **08:00 giờ Việt Nam** (`Asia/Ho_Chi_Minh`). Mỗi ngày chọn tối đa **5 tin AI** và **3 paper**. Hai nút trong Telegram mở các bảng từ bản tin đã gửi.

## Xem trước

Cần Node.js 24 trở lên. Chạy trong thư mục repo.

```sh
npm ci
node preview.js
npm test
```

Lệnh xem trước đọc dữ liệu thật, in ra terminal và không cần Telegram hay SQLite. Có thể dùng `node --env-file-if-exists=.env preview.js` để thử tóm tắt tiếng Việt. Nếu chưa cấu hình OpenAI hoặc API lỗi, bản tin dùng tiêu đề và trích đoạn gốc với nhãn tiếng Việt.

## Chạy Telegram

1. Sao chép `.env.example` thành `.env`. Tạo bot với [BotFather](https://t.me/BotFather) và điền `TELEGRAM_BOT_TOKEN`.
2. Điền `TELEGRAM_CHAT_ID` của chat nhận tin. Với chat riêng, nhắn `/start` cho bot. Với nhóm hoặc kênh, thêm bot và cấp quyền gửi bài. Giá trị nhận ID dạng số hoặc `@username` của nhóm công khai hoặc kênh. Có thể xác định ID từ trường `message.chat.id` trong [`getUpdates`](https://core.telegram.org/bots/api#getupdates) trước khi chạy bot.
3. Chạy lệnh sau trên máy hoặc máy chủ luôn bật. Giữ `data/` trên ổ lưu trữ lâu dài nếu chạy trong container. Chạy một tiến trình nhận cập nhật cho mỗi token.

```sh
node --env-file=.env bot.js run
```

Bot kiểm tra lịch mỗi 5 giây và thử gửi bù trong khoảng **08:00 đến trước 10:00** giờ Việt Nam nếu khởi động muộn hoặc gặp lỗi có thể thử lại. Nếu Telegram đã nhận bản tin, chạy lại trong cùng ngày không gửi thêm. Khi mất kết nối lúc gửi và chưa có xác nhận, bot giữ trạng thái để kiểm tra chat trước khi thực hiện lần gửi khác.

- `/start` hoặc `/digest` mở bản tin gần nhất.
- `/news` và `/papers` mở từng bảng. Hai nút trên bản tin cũ mở đúng ngày ghi trên bản tin đó.
- `node --env-file=.env bot.js send` gửi ngay bản tin hôm nay vào chat cấu hình. Lệnh này dùng chung lịch sử gửi với lịch tự động. Dùng chat thử riêng nếu cần kiểm tra vào cùng ngày.

## Nguồn và cách chọn tin

- RSS từ OpenAI, Google AI và Hugging Face Blog, tin thảo luận từ Hacker News và thông báo phát hành của Transformers, Ollama, vLLM.
- Paper từ Hugging Face Daily Papers, gộp theo mã arXiv. Phần mô tả paper dựa trên abstract.
- Bot gộp URL có mã theo dõi và tin cùng sự kiện khi tiêu đề đủ giống trong 48 giờ. Khi có bản gốc, link đó được ưu tiên. Tiêu đề khác nhiều vẫn có thể lọt qua bước lọc.
- Tin dùng cửa sổ 48 giờ, paper dùng 5 ngày. Xếp hạng theo độ mới, nguồn và tương tác, rồi bỏ các mục đã gửi gần đây. Một nguồn lỗi vẫn dùng được các nguồn còn lại hoặc dữ liệu đã lưu.

Danh sách nguồn nằm trong `sources.js`. `NEWS_DB_PATH` có thể đổi đường dẫn SQLite. Dữ liệu SQLite, thư mục `data/` và `.env` dùng cho máy chạy bot.
