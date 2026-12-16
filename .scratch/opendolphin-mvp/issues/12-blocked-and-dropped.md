# 12: Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change

**What to build:** Change bị kẹt hoặc bị trả lại 3 round liên tiếp thì dừng để chờ owner. Owner đồng ý thì Reviewer cho chạy tiếp hoặc hủy.

**Blocked by:** [11](11-hand-over.md) Bàn giao qua lại giữa Worker và Reviewer

**Status:** ready-for-agent

**Spec:** [01 mục 4](../../../specs/01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Trả lại round thứ 3 liên tiếp (theo `STOP_RULE_ROUNDS`): `BLOCKED`. `RESUME` về `CHANGES_REQUESTED`.
- [ ] Bộ đếm tăng một lần mỗi round, gửi lại cùng round không tăng; về 0 khi `APPROVED`, `OWNER_FEEDBACK`, `RESUME`.
- [ ] `BLOCK` gọi được từ cả hai vai trò ở mọi trạng thái chưa kết thúc, xóa lease, lưu lý do.
- [ ] `RESUME`, `DROP` chỉ Reviewer gọi được.
- [ ] Người đang giữ việc lúc bị chặn hoặc hủy: lần gọi sau nhận lỗi, không bàn giao được nữa.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 01 mục 4 khi làm:**
- `BLOCK` khi đang `BUILDING`, `FIXING`, `REVIEWING`: `resumeState` là trạng thái **trước khi nhận**, giống `RELEASE`, để việc được nhận lại bình thường.
- `BLOCK` khi đã `BLOCKED`: không đổi gì, trả trạng thái hiện tại. Nếu không, `resumeState` sẽ thành `BLOCKED` và không gỡ ra được.
