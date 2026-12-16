# 14: Chờ tới lượt bằng lệnh nền

**What to build:** Agent gọi `dolphin_wait`, nhận vé, chạy `dolphin.py wait` ở chế độ nền. Bên kia bàn giao thì lệnh thoát trong vòng 2 giây.

**Blocked by:** [03](03-dolphin-script.md) `dolphin.py` có test đầy đủ, [07](07-refresh-and-revoke.md) Giữ đăng nhập lâu dài và thu hồi được, [11](11-hand-over.md) Bàn giao qua lại giữa Worker và Reviewer

**Status:** ready-for-agent

**Spec:** [03](../../../specs/03-WAIT.md), [05 mục 3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [09 mục 4](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] `dolphin_wait` trả lời dưới 1 giây, đúng bảng `status` ở 03 mục 2 cho từng vai trò và chế độ, gồm `ownerAction` và `checkAfterSec`.
- [ ] Bàn giao làm `dolphin.py wait` thoát dưới 2 giây, kể cả khi xảy ra đúng lúc `/api/turn` vừa được gọi.
- [ ] Worker đang chờ ở `IN_UAT`: `OWNER_FEEDBACK` đánh thức được.
- [ ] Trạng thái đổi mà không có sự kiện (`session:release`, lease hết hạn): phát hiện trong khoảng 30 giây.
- [ ] Vé sai, hết hạn, bị thay, hoặc `grant:revoke`: script thoát mã 4, chậm nhất 30 giây.
- [ ] Vé không gọi được hai endpoint MCP; token MCP không gọi được `/api/turn`. DB chỉ lưu `sha256` của vé.
- [ ] Client ngắt kết nối: listener được dọn. Server tắt: trả `WAIT` cho mọi request đang giữ.
- [ ] Chờ 60 phút qua Nginx, giữa chừng `docker compose restart server`: script không thoát, không in gì, rồi vẫn thức đúng lúc.

## Ghi chú

Bài 60 phút chạy riêng, không nằm trong bộ test thường.
