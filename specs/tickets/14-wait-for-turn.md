# 14: Chờ tới lượt bằng lệnh nền

**What to build:** Agent gọi `dolphin_wait`, nhận vé, chạy `dolphin.py wait` ở chế độ nền. Bên kia bàn giao thì lệnh thoát trong vòng 2 giây.

**Blocked by:** [03](03-dolphin-script.md) `dolphin.py` có test đầy đủ, [07](07-refresh-and-revoke.md) Giữ đăng nhập lâu dài và thu hồi được, [11](11-hand-over.md) Bàn giao qua lại giữa Worker và Reviewer

**Status:** done

**Risk:** high

**Spec:** [03](../03-WAIT.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [09 mục 4](../09-ACCEPTANCE-CHECKLIST.md)

- [x] `dolphin_wait` trả lời dưới 1 giây, đúng bảng `status` ở 03 mục 2 cho từng vai trò và chế độ, gồm `ownerAction` và `checkAfterSec`.
- [x] Bàn giao làm `dolphin.py wait` thoát dưới 2 giây, kể cả khi xảy ra đúng lúc `/api/turn` vừa được gọi.
- [x] Worker đang chờ ở `IN_UAT`: `OWNER_FEEDBACK` đánh thức được.
- [x] Trạng thái đổi mà không có sự kiện (`session:release`, lease hết hạn): phát hiện trong khoảng 30 giây.
- [x] Vé sai, hết hạn, bị thay, hoặc `grant:revoke`: script thoát mã 4, chậm nhất 30 giây.
- [x] Vé không gọi được hai endpoint MCP; token MCP không gọi được `/api/turn`. DB chỉ lưu `sha256` của vé.
- [x] Client ngắt kết nối: listener được dọn. Server tắt: trả `WAIT` cho mọi request đang giữ.
- [x] Chờ 60 phút qua Nginx, giữa chừng `docker compose restart server`: script không thoát, không in gì, rồi vẫn thức đúng lúc.

## Ghi chú

Bài 60 phút chạy riêng, không nằm trong bộ test thường.

## Comments

- Làm xong sau 2 vòng. Vòng 1: cổng đạt, reviewer PASS, nhưng Opus (ký vì Risk high) trả FAIL: Reviewer kiểu Pool bị trả `OWNER_TURN`/`TERMINAL`, trong khi spec 03 mục 2 chỉ cho `ACTION_REQUIRED` hoặc `WAIT`. Vòng 2 sửa lỗi này, thêm test, ghi chú vào `specs/03-WAIT.md` mục 2; reviewer PASS, Opus PASS.
- **Việc chủ phải làm:** tiêu chí cuối (chờ 60 phút qua Nginx, giữa chừng `docker compose restart server`) chưa chạy, nên chưa tích. Chạy bằng `pnpm test:wait-60min` (script `scripts/wait-60min.py`, không nằm trong bộ test thường). Opus và reviewer chỉ xét script có hợp lý hay không.
- Ghi chú không chặn (Opus): test "bàn giao đúng lúc `/api/turn` vừa được gọi" dựa vào thời gian, không ép sự kiện rơi vào khe giữa subscribe và đọc ở mỗi lần chạy; `syncFromGit` phát sự kiện cả khi trạng thái không đổi (chỉ gây một lần đọc lại thừa).
- Owner báo đã chạy xong `pnpm test:wait-60min` ngày 16/12/2026, nên tích tiêu chí cuối. Trước đó bản 2 phút (`WAIT_MINUTES=2`) đạt, thức sau 0,05 giây.
