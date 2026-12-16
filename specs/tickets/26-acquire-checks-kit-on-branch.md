# 26: Nhận việc báo ngay khi branch thiếu kit

**What to build:** Khi branch của change được tạo trước lúc nâng kit, agent biết ngay lúc nhận việc và biết cách sửa, thay vì làm xong cả round rồi mới kẹt ở bước bàn giao.

**Blocked by:** [03](03-dolphin-script.md) Script `dolphin.py`, [17](17-kit-integration.md) Ghép vào kit

**Status:** done

**Spec:** [08](../08-KIT-INTEGRATION-AND-SKILLS.md)

- [x] `dolphin.py acquire` kiểm tra branch trên remote có `openspec/scripts/dolphin.py` và mục `[dolphin]` trong `openspec/workflow.toml` **trước khi** chuyển branch. Thiếu một trong hai thì thoát mã 2, checkout giữ nguyên.
- [x] Thông báo lỗi nói rõ thiếu gì và cách sửa: merge branch gốc (`cfg.base`) của remote vào branch của change, push, rồi chạy lại `acquire`.
- [x] Branch có đủ kit thì `acquire` chạy như cũ.
- [x] Có test trong `test_dolphin.py` cho: thiếu script, thiếu `[dolphin]`, đủ cả hai.

## Comments

- Gặp khi chạy thật change `0014-rename-workspace-nav-labels` của SoHocVu: branch tạo trước khi bản kit mới vào `production`, nên `acquire` chuyển Worker sang một checkout không có `dolphin.py`. Worker phải merge `origin/production` vào branch (`5310141`) mới bàn giao được.
- Sửa xong phải chép `dolphin.py` sang kit. Hỏi owner trước khi push ở repo kit.
- Xong sau 1 vòng review (gate fail một lần ở simulation vì `scripts/simulate-change.py` dựng branch chưa có kit; đã bổ sung kit vào branch mô phỏng). Lệch spec: không có.
- Còn việc của owner: chép `dolphin.py` mới sang repo kit rồi push. Worker và orchestrator không động tới repo kit.
