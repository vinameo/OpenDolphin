# 12: Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change

**What to build:** Change bị kẹt hoặc bị trả lại 3 round liên tiếp thì dừng để chờ owner. Owner đồng ý thì Reviewer cho chạy tiếp hoặc hủy.

**Blocked by:** [11](11-hand-over.md) Bàn giao qua lại giữa Worker và Reviewer

**Status:** done

**Spec:** [01 mục 4](../01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Trả lại round thứ 3 liên tiếp (theo `STOP_RULE_ROUNDS`): `BLOCKED`. `RESUME` về `CHANGES_REQUESTED`.
- [x] Bộ đếm tăng một lần mỗi round, gửi lại cùng round không tăng; về 0 khi `APPROVED`, `OWNER_FEEDBACK`, `RESUME`.
- [x] `BLOCK` gọi được từ cả hai vai trò ở mọi trạng thái chưa kết thúc, xóa lease, lưu lý do.
- [x] `RESUME`, `DROP` chỉ Reviewer gọi được.
- [x] Người đang giữ việc lúc bị chặn hoặc hủy: lần gọi sau nhận lỗi, không bàn giao được nữa.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 01 mục 4 khi làm:**
- `BLOCK` khi đang `BUILDING`, `FIXING`, `REVIEWING`: `resumeState` là trạng thái **trước khi nhận**, giống `RELEASE`, để việc được nhận lại bình thường.
- `BLOCK` khi đã `BLOCKED`: không đổi gì, trả trạng thái hiện tại. Nếu không, `resumeState` sẽ thành `BLOCKED` và không gỡ ra được.

## Comments

- Làm xong sau 1 vòng, reviewer PASS (Risk normal, không cần Opus ký). Cổng kiểm tra trượt một lần ở bài test compose "Nginx tìm lại server sau khi container đổi địa chỉ" (502), chạy lại thì đạt; bài này không liên quan đến ticket, nên coi là chập chờn, cần để mắt nếu còn lặp lại.
- Khác spec: ghi chú về luật dừng, `BLOCK`/`RESUME`/`DROP` đã thêm vào `specs/01-ARCHITECTURE-AND-FSM.md` mục 4. Việc báo cho chủ khi thành `BLOCKED` để ticket 13 làm.
