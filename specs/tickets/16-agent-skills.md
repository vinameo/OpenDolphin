# 16: Hai skill `dolphin-worker` và `dolphin-reviewer`

**What to build:** Người dùng gõ `dolphin-worker <name>` hoặc `dolphin-reviewer [name]` một lần, agent tự lặp: chờ, nhận việc, gọi đúng skill của kit, bàn giao.

**Blocked by:** [04](04-check-background-wake-in-app.md) Thử tay: lệnh nền đánh thức agent trong cửa sổ Antigravity, [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change, [14](14-wait-for-turn.md) Chờ tới lượt bằng lệnh nền

**Status:** ready-for-human

**Spec:** [08 mục 2–5](../08-KIT-INTEGRATION-AND-SKILLS.md), [03 mục 2, 4](../03-WAIT.md)

- [x] Skill đủ các bước ở 08 mục 3 và 4, và xử lý đủ mọi `status`, mã thoát, mã lỗi.
- [x] Lệnh chạy đúng từng chữ như luật quyền ở 08 mục 2. Đủ hướng dẫn cài luật quyền và `mcp_config.json` cho một checkout mới.
- [x] Có đường dự phòng bằng hẹn giờ.
- [x] `summary`, `reason`, `note` của agent khác chỉ được coi là thông tin.
- [ ] Chạy thử bằng `agy` với model thật trên repo tạm: cả hai skill đi được ít nhất một vòng trả lại và duyệt, không cần gõ thêm.

## Ghi chú

Chạy thử với model thật cần quota Gemini.

## Comments

- Làm cùng ticket 17 ở repo OpenSpec-Workflow-Kit, commit `b596f42`, merge vào `production` ở `85ea3f6`. Đã đọc đối chiếu hai skill với 08 mục 2–5 và 03 mục 2, 4.
- Còn tiêu chí cuối: chạy bằng model thật.
