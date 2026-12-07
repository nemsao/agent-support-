# Tự động trả lời comment qua Buffer Community

Công cụ Node.js chạy riêng, dùng Chrome và một profile Buffer riêng. Luồng:

`Đăng nhập Buffer → mở bài hoặc Community cấp Page → đọc comment → tạo bản nháp → gửi qua website → kiểm tra ReplyToComment và ID reply Facebook`.

Đây là tự động hóa website sử dụng API nội bộ của Buffer. Công cụ **không phải client gọi trực tiếp GraphQL** và không dùng Public API key. Website tự xử lý phiên đăng nhập, cấu trúc request và quyền của Page. Không cần dán cookie hoặc mật khẩu vào code.

## Cài và chạy trên PowerShell

Yêu cầu Node.js 20 trở lên và Google Chrome đã cài.

```powershell
Set-Location D:\Chatbot\Agents_in_action\deplao-builder\tools\buffer-community
npm ci
Copy-Item config.example.json config.local.json
npm run login
```

Chrome riêng sẽ mở đúng bài test đã cấu hình. Đăng nhập Buffer trong cửa sổ đó, đợi vào Community, rồi nhấn Enter ở terminal. Profile này độc lập với trình duyệt trong chat, nên cần đăng nhập một lần tại đây.

```powershell
# Đọc comment và xem trước; không gửi.
npm run preview

# Gửi thật, tối đa 3 reply mới trong lượt chạy.
npm run send

# Theo dõi mỗi 120 giây; tổng số gửi của cả lượt vẫn tối đa 3.
npm run watch
```

`Ctrl+C` dừng theo dõi. Nếu đang gửi, công cụ hoàn tất việc xác nhận request đó trước khi đóng. Khi hết phiên đăng nhập, công cụ dừng; chạy lại `npm run login`.

## Quét comment trên các bài của cả Page

Chế độ `channel` dùng trang `/channels/CHANNEL_ID/community` và tự chọn **List**. Danh sách này gộp comment của các bài thuộc Page; không cần lần lượt mở từng bài, kể cả các bài không có comment. Selector đã được kiểm tra trực tiếp trong phiên Buffer thật.

```powershell
# Dùng cùng profile đã đăng nhập ở trên. Nếu chưa có phiên, chạy login:page trước.
npm run login:page
npm run preview:page

# Gửi thật theo cấu hình cấp Page.
npm run send:page

# Theo dõi tất cả comment được Buffer hiển thị cho Page.
npm run watch:page
```

Các lệnh `:page` đọc `config.channel.example.json`, không đọc `config.local.json`. File mẫu cấp Page đã cấu hình `cctv aumatic`:

```json
{
  "scope": "channel",
  "communityUrl": "https://publish.buffer.com/channels/6a7046e099afb44349f16378/community",
  "facebookPageId": "122104069077415026",
  "pageName": "cctv aumatic"
}
```

Đây là phần định danh trong file đầy đủ; vẫn cần các trường mẫu reply, giới hạn và thời gian chờ. `facebookPageId` phải là chuỗi số. Không dùng URL Community tổng của mọi kênh. Với cấu hình riêng, ví dụ: `node cli.cjs run --config config.channel.local.json`; thêm `--send` và/hoặc `--watch` khi cần. Các file `config.*.local.json` được Git bỏ qua.

`maxRepliesPerRun: 3` giới hạn **tổng số reply trên cả Page trong một lượt chạy**, không phải 3 reply mỗi bài. Mỗi comment vẫn có khóa riêng theo Page/post/comment. Các lệnh cũ không có `:page` tiếp tục dùng chế độ một bài như trước.

Tùy chọn: `node cli.cjs run --send --watch --headless --config config.local.json`. Chỉ dùng headless sau khi đã đăng nhập. Nếu Chrome nằm ở vị trí khác, đặt biến môi trường `BUFFER_CHROME_PATH` thành đường dẫn executable.

## Cấu hình phản hồi

File `config.example.json` dùng `scope: "post"`, giới hạn vào Page `cctv aumatic` và bài Facebook đã test. Muốn dùng bài khác, sửa đồng thời `communityUrl`, `facebookPostUrl` và `pageName`. Với `scope: "channel"`, dùng file cấp Page ở trên; không cần `facebookPostUrl`.

`defaultReply` là câu trả lời mặc định. `rules` cho phép chọn mẫu theo từ khóa, không phân biệt chữ hoa/thường; quy tắc đầu tiên phù hợp được dùng. Ví dụ:

```json
{
  "defaultReply": "Cảm ơn bạn đã quan tâm bài viết của mình nhé!",
  "rules": [
    { "keywords": ["giá", "bao nhiêu"], "reply": "Bạn muốn hỏi sản phẩm hoặc cấu hình nào để mình tư vấn đúng nhé?" },
    { "keywords": ["bảo hành"], "reply": "Bạn cho mình biết mẫu sản phẩm đang quan tâm nhé." },
    { "keywords": ["quảng cáo hộ"], "reply": "" }
  ]
}
```

Đây là phần cần ghép vào file cấu hình đầy đủ. Reply rỗng bỏ qua comment. Bản này dùng mẫu cố định, chưa tích hợp AI. Nếu muốn chỉ nhắc “Bạn kiểm tra inbox giúp mình nhé ạ”, sửa `defaultReply`; công cụ không gửi tin nhắn Messenger.

## Chống trùng và kết quả

- Chỉ xử lý comment của đúng post ở chế độ `post`, hoặc đúng Facebook Page ở chế độ `channel`; không xử lý reply con như comment gốc.
- Bỏ qua comment đã có reply của Page, đã resolve, đã dismiss, hoặc do Page tự viết.
- Lưu `pending` **trước khi bấm gửi**. Mất mạng, crash hay lỗi xác nhận không dẫn đến tự gửi lại.
- Chỉ ghi `sent` khi request `ReplyToComment` không báo lỗi và giao diện trả về link Facebook có `reply_comment_id` cho đúng nội dung/Page.
- Một file khóa ngăn hai tiến trình dùng chung profile/state.

Trong `.runtime/` có `preview.json`, `comments.json`, `scan.json`, `state.json`, `operations.json`, ảnh kết quả và profile đăng nhập. Thư mục này được Git bỏ qua. `scan.json` ghi số comment, số bài, số lượt quét và việc đã chạm giới hạn cuộn hay chưa. `operations.json` chỉ ghi tên operation, không ghi cookie, token hoặc header xác thực.

Nếu có `pending`, mở link comment để kiểm tra thủ công. Chỉ bỏ entry đó khỏi `state.json` khi đã xác minh reply chưa được gửi và muốn cho phép gửi lại. Nếu tiến trình bị tắt cưỡng bức, xác minh nó đã đóng trước khi xóa `run.lock`.

Việc quét có giới hạn `maxScrollPages`, không bảo đảm lấy mọi comment lịch sử. Nếu chạm giới hạn, công cụ ghi `scrollLimitReached: true` và thông báo kết quả có thể chưa đầy đủ. Buffer chỉ cung cấp những comment nó đã đồng bộ và đang hiển thị theo bộ lọc Community. Giữ bộ lọc phù hợp; công cụ chỉ tự chọn List ở chế độ channel, không tự thay đổi bộ lọc trạng thái/ngày. Nên kiểm tra `preview.json` trước lần gửi đầu.

## Kiểm chứng

```powershell
npm test
```

Test dùng Chrome headless và trang giả lập; mọi request đều bị chặn/giả lập. Bao gồm gửi thành công, bỏ qua reply có sẵn, chống trùng sau restart, sai post, lỗi GraphQL và HTTP thành công nhưng thiếu ID reply. Không có test tự động nào gửi thêm comment đến khách thật.

Kết quả kiểm chứng: 22/22 test thành công, gồm chế độ nhiều bài, tự chuyển từ Posts sang List, phân trang/cuộn tải chậm, giới hạn quét và gửi giả lập trên hai bài với state riêng.

Kiểm tra trực tiếp Community cấp Page ngày 02/11/2026: hàm `extractDomComments` nhận 3 comment thuộc 2 bài của `cctv aumatic`; `buildPlan` bỏ qua 2 comment đã có reply và tạo 1 bản nháp cho comment chưa xử lý trên bài còn lại. Kết quả được lưu cục bộ trong `.runtime/channel-live-preview.json`. Không có reply mới nào được gửi trong lượt kiểm tra cấp Page.

Cấu trúc DOM và operation nội bộ dựa trên Community đã quan sát ngày 02/11/2026. Khi Buffer đổi giao diện/API, cần cập nhật selector và kiểm tra lại. Code này chưa được chạy gửi thật bằng profile riêng; trước đó đã xác minh một reply thật qua website trong chat.
