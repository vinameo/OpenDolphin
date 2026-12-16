# 18: Chạy thật một change của SoHocVu

**What to build:** Một change rủi ro thấp đi hết quy trình với hai cửa sổ Antigravity thật. Owner chỉ trả lời ở các bước của owner.

**Blocked by:** [08](08-check-two-roles-in-antigravity.md) Thử tay: đăng nhập hai vai trò trong Antigravity thật, [13](13-notify-owner.md) Báo cho owner khi tới lượt owner, [15](15-full-change-simulation.md) Chạy thử trọn một change bằng hai agent giả, [17](17-kit-integration.md) Đưa OpenDolphin vào OpenSpec-Workflow-Kit

**Status:** ready-for-human

**Spec:** [09 mục 6](../09-ACCEPTANCE-CHECKLIST.md), [08 mục 2, 6](../08-KIT-INTEGRATION-AND-SKILLS.md)

- [ ] Change đi trọn từ duyệt spec tới `DONE`, có một lần trả lại và một lần phản hồi UAT.
- [ ] Không phải gõ "review change" hay "fix review" lần nào.
- [ ] Đóng cửa sổ Worker giữa round, mở lại, chạy lại skill: tiếp tục đúng chỗ.
- [ ] Owner nhận đủ thông báo.
- [ ] Vấn đề gặp phải được ghi thành ticket mới.

## Comments

- Owner tạm tắt thông báo (ticket 13). Muốn kiểm tiêu chí "Owner nhận đủ thông báo" thì phải bật `NOTIFY_KIND` trước.
- Khi thử đóng cửa sổ Worker giữa round: đóng sau khi một ticket đã commit và push. Nếu còn file chưa commit hoặc commit chưa push, `dolphin.py acquire` thoát mã 2 và skill gọi `BLOCK`, nên change dừng chờ owner thay vì làm tiếp. Nếu thấy phiền khi dùng thật thì ghi thành ticket mới.
