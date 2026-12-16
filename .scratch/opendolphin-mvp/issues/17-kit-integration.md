# 17: Đưa OpenDolphin vào OpenSpec-Workflow-Kit

**What to build:** Dự án dùng kit bật OpenDolphin bằng một dòng trong `workflow.toml`. Không bật thì mọi thứ chạy như cũ.

**Blocked by:** [16](16-agent-skills.md) Hai skill `dolphin-worker` và `dolphin-reviewer`

**Status:** ready-for-agent

**Spec:** [08 mục 1, 6](../../../specs/08-KIT-INTEGRATION-AND-SKILLS.md)

- [ ] Đủ bốn việc ở 08 mục 6.
- [ ] `enabled = false`: hành vi của kit không đổi, toàn bộ test sẵn có của kit vẫn đạt.
- [ ] `enabled = true`: năm skill nêu trong 08 bàn giao qua OpenDolphin thay vì tin nhắn ai-memory.
- [ ] Cài kit vào repo tạm thì có `dolphin.py` và hai skill.

## Ghi chú

Làm ở repo `OpenSpec-Workflow-Kit`, trên nhánh riêng. Hỏi owner trước khi push và mở PR.
