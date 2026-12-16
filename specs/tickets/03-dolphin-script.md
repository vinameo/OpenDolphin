# 03: `dolphin.py` có test đầy đủ

**What to build:** Script đọc git và chờ tới lượt nằm trong repo này, có test tự động, để mọi ticket sau dùng chung một bản.

**Blocked by:** Không có, làm được ngay

**Status:** done

**Spec:** [08 mục 1](../08-KIT-INTEGRATION-AND-SKILLS.md), [03 mục 4](../03-WAIT.md), [09 mục 5](../09-ACCEPTANCE-CHECKLIST.md), [dolphin.py](../../scripts/dolphin/dolphin.py)

- [x] Chạy được `info`, `state`, `acquire`, `handoff`, `wait` từ bản trong `scripts/dolphin/`. Bản trong `specs/reference/` bị xóa, link trong spec trỏ sang bản mới, để không có hai bản.
- [x] Mọi dòng trong bảng tình huống ở 08 mục 1 có test, dùng repo git tạm.
- [x] `wait` có test với server giả cho mọi mã thoát ở 03 mục 4: mã 0; mã 4 khi 401; mã 5 khi không tới được server (rút ngắn giới hạn trong test); tự nối lại sau 502 và khi đứt kết nối; không đi theo redirect; từ chối URL lạ.
- [x] Chạy lại toàn bộ lịch sử SoHocVu: mọi commit bàn giao ra đúng sự kiện. Đường dẫn repo truyền qua biến môi trường; không có thì test báo bỏ qua.

## Ghi chú

Cần `wfconfig.py` của OpenSpec-Workflow-Kit: lấy từ checkout của kit khi test, không chép vào repo này. Chỉ làm việc trên bản clone của SoHocVu, không đụng vào checkout đang dùng.

## Comments

Xong sau 1 vòng. Tiêu chí 4 do orchestrator chạy trên bản clone mới của SoHocVu (208 commit), đạt; trong gate, test này tự bỏ qua vì không có `DOLPHIN_HISTORY_REPO`. Test chưa kiểm số commit bàn giao (spec 08 ghi 81), nên nếu mẫu nhận dạng sau này bỏ sót thì độ phủ giảm mà không báo.
