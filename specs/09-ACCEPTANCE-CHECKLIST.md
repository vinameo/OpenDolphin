# 09 — Tiêu chí nghiệm thu

Mục có **(thử tay)** cần Antigravity thật. Các mục còn lại phải là test tự động.

## 1. Hạ tầng
- [ ] `docker compose up -d --build --wait` xong với 2 container `healthy`.
- [ ] Thiếu một biến bắt buộc, `JWT_SECRET` quá ngắn, hoặc `PUBLIC_BASE_URL` là http ngoài localhost: server không khởi động và nói rõ lý do.
- [ ] `/connect/login` và `/connect/consent` trả trang web; `/oauth/*`, `/.well-known/*`, `/worker/mcp`, `/reviewer/mcp` tới NestJS.
- [ ] Image của server không có `git`, không cần quyền GitHub.

## 2. OAuth
- [ ] Gọi `/worker/mcp` không có token: 401, `resource_metadata` trỏ đúng `/worker/mcp`.
- [ ] Trọn luồng DCR → authorize → đăng nhập → đồng ý → token, PKCE sai bị từ chối.
- [ ] Token Worker gọi `/reviewer/mcp`, token thiếu `aud`, sai `iss`, hết hạn: đều 401.
- [ ] `redirect_uri` lạ bị từ chối khi đăng ký.
- [ ] Gọi `/oauth/consent` không có cookie đăng nhập bị từ chối.
- [ ] Authorization code chỉ dùng được một lần, kể cả khi hai request tới cùng lúc hoặc lần đầu sai PKCE.
- [ ] Khởi động lại server giữa bước đăng nhập và đồng ý: vẫn đi tiếp được.
- [ ] Hai lần refresh song song cùng một token: cả hai thành công và cả hai token con đều dùng tiếp được.
- [ ] Dùng lại refresh token cũ sau 30 giây: 400 `invalid_grant`, grant bị thu hồi.
- [ ] Sai mật khẩu 5 lần: lần thứ 6 trả 429.
- [ ] `grant:revoke`: request kế tiếp 401, `dolphin.py wait` đang chạy thoát mã 4 trong 30 giây.

## 3. Điều phối
- [ ] Các test tranh chấp dưới đây chạy bằng **nhiều tiến trình** cùng mở một file SQLite, không chỉ nhiều Promise trong một tiến trình.
- [ ] Test theo bảng: mọi cặp (trạng thái, sự kiện, vai trò). Cặp ngoài bảng bị từ chối.
- [ ] 8 Reviewer cùng `acquire` 3 change: đúng 3 người nhận được, mỗi người một change khác nhau.
- [ ] Cùng AgentInstance `acquire` lại khi lease còn hạn: nhận lại đúng change.
- [ ] Hai cửa sổ chung một grant: không lấy được việc của nhau khi lease còn hạn.
- [ ] Lease hết hạn, người khác nhận, người cũ bàn giao: `LEASE_LOST`.
- [ ] Gửi cùng một bàn giao hai lần: kết quả như nhau, một `SessionEvent`.
- [ ] Bị trả lại 3 round liên tiếp: `BLOCKED`, owner nhận thông báo. `RESUME` về `CHANGES_REQUESTED`.
- [ ] Owner feedback gửi hai lần cùng round: `expectedSha` là bản mới nhất.
- [ ] Session lệch với git và không ai giữ: tự cập nhật. Có người giữ: trả `drift`, không đổi gì.
- [ ] Bốn cách viết URL của một repo ra cùng một project. Token trong URL không xuất hiện ở DB hay log.

## 4. Chờ tới lượt
- [ ] `dolphin_wait` luôn trả lời trong dưới 1 giây.
- [ ] Bàn giao đánh thức bên kia: `dolphin.py wait` thoát trong dưới 2 giây.
- [ ] Bàn giao xảy ra đúng lúc bên kia vừa gọi `/api/turn`: không bị lỡ.
- [ ] Trạng thái đổi mà không có sự kiện (CLI `session:release`, lease hết hạn): vẫn phát hiện trong khoảng 30 giây.
- [ ] Chờ 60 phút qua Nginx, giữa chừng `docker compose restart server`: `dolphin.py wait` không thoát, không in gì.
- [ ] Vé sai, hết hạn, bị thay: mã thoát 4. Server tắt quá 30 phút: mã thoát 5.
- [ ] Vé chờ không gọi được `/worker/mcp`, `/reviewer/mcp`; token MCP không gọi được `/api/turn`.
- [ ] Client ngắt kết nối: listener được dọn.
- [ ] Worker đang chờ ở `IN_UAT`: `OWNER_FEEDBACK` đánh thức được.

## 5. `dolphin.py`
- [ ] Chạy lại toàn bộ lịch sử SoHocVu: mọi commit bàn giao ra đúng sự kiện.
- [ ] Mọi dòng trong bảng ở [08 mục 1](08-KIT-INTEGRATION-AND-SKILLS.md#1-dolphinpy) có test.
- [ ] Chạy được trên Windows (khi có máy Windows).

## 6. Chạy thật trên SoHocVu (thử tay)
- [ ] Bốn điểm ở [04 mục 7](04-AUTH-OAUTH21.md#7-cần-thử-với-antigravity-thật).
- [ ] Một change rủi ro thấp đi trọn: duyệt spec → code → trả lại một lần → duyệt → UAT → phản hồi UAT → duyệt → release PR → `DONE`.
- [ ] Trong lúc đó người dùng chỉ phải trả lời ở các bước của owner và `/compact`, không phải gõ "review change" hay "fix review".
- [ ] Đóng cửa sổ Worker giữa round, mở lại, chạy lại skill: tiếp tục đúng chỗ.
