# 15: Chạy thử trọn một change bằng hai agent giả

**What to build:** Một lệnh chạy cả quy trình trên Docker Compose thật: hai client MCP giả, hai checkout git tạm, `dolphin.py` thật. Không tốn quota, và cho thấy cả hệ thống khớp nhau trước khi đưa vào dự án thật.

**Blocked by:** [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change, [14](14-wait-for-turn.md) Chờ tới lượt bằng lệnh nền

**Status:** ready-for-agent

**Spec:** [01 mục 4](../../../specs/01-ARCHITECTURE-AND-FSM.md), [08 mục 3–4](../../../specs/08-KIT-INTEGRATION-AND-SKILLS.md), [09 mục 3, 6](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Đi trọn: duyệt spec → code → trả lại một lần → duyệt → UAT → phản hồi UAT → duyệt → release PR → `DONE`. Mỗi lần đổi lượt đều do `dolphin.py wait` đánh thức.
- [ ] Tắt Worker giả giữa round rồi chạy lại từ đầu vòng lặp: tiếp tục đúng chỗ, không bị `drift`.
- [ ] Worker push xong thì chết trước khi bàn giao, rồi chạy lại: change vẫn sang lượt Reviewer.
- [ ] SHA không có trên `origin`: bên nhận `BLOCK`, change dừng chờ owner.
- [ ] Lịch sử cuối cùng đủ và đúng thứ tự.
