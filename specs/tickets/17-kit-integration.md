# 17: Đưa OpenDolphin vào OpenSpec-Workflow-Kit

**What to build:** Dự án dùng kit bật OpenDolphin bằng một dòng trong `workflow.toml`. Không bật thì mọi thứ chạy như cũ.

**Blocked by:** [16](16-agent-skills.md) Hai skill `dolphin-worker` và `dolphin-reviewer`

**Status:** done

**Spec:** [08 mục 1, 6](../08-KIT-INTEGRATION-AND-SKILLS.md)

- [x] Đủ bốn việc ở 08 mục 6.
- [x] `enabled = false`: hành vi của kit không đổi, toàn bộ test sẵn có của kit vẫn đạt.
- [x] `enabled = true`: năm skill nêu trong 08 bàn giao qua OpenDolphin thay vì tin nhắn ai-memory.
- [x] Cài kit vào repo tạm thì có `dolphin.py` và hai skill.

## Ghi chú

Làm ở repo `OpenSpec-Workflow-Kit`, trên nhánh riêng. Hỏi owner trước khi push và mở PR.

## Comments

- Kit `production` ở `85ea3f6`. Chạy lại trên bản clone sạch ngày 16/12/2026: `e2e_test.py`, `devices_test.py`, `rounds_test.py`, `dolphin_test.py` đều đạt. `dolphin.py` giống hệt bản ở repo này.
- **Lỗi ở tiêu chí 3 (đã sửa, xem dòng cuối).** Trong vòng lặp `dolphin-worker`/`dolphin-reviewer` thì đúng. Khi gọi thẳng `coder-verify-change` hoặc `review-change` với `enabled = true`, skill gọi `dolphin_register` không có `gitState` rồi `dolphin_handoff`. Server từ chối: `INVALID_ARGUMENT` nếu chưa có session, `INVALID_TRANSITION` nếu change chưa được `acquire`. Bên kia không được đánh thức.
- Cách sửa: ở nhánh gọi thẳng, chạy `dolphin.py handoff <name>`, rồi gọi `dolphin_register` với JSON đó làm `gitState` (01 mục 5) và không gọi `dolphin_handoff`. Không cần sửa server.
- Kit `05f71c6` đã sửa đúng cách trên ở cả năm skill, có test. `dolphin_test.py` đạt (32 test, bỏ qua 1). Mới đối chiếu bằng cách đọc skill và chạy test, chưa chạy nhánh gọi thẳng với server thật.
