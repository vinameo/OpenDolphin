# 11: Bàn giao qua lại giữa Worker và Reviewer

**What to build:** Một change đi được từ `READY_TO_BUILD` tới `DONE` chỉ bằng `dolphin_acquire` và `dolphin_handoff`, gồm cả vòng trả lại và phản hồi của owner.

**Blocked by:** [10](10-claim-work.md) Nhận việc, mỗi việc chỉ một người

**Status:** ready-for-agent

**Spec:** [01 mục 4](../../../specs/01-ARCHITECTURE-AND-FSM.md), [02 mục 3](../../../specs/02-DATABASE.md), [05 mục 3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Test theo bảng cho mọi cặp (trạng thái, sự kiện, vai trò). Cặp ngoài bảng trả `INVALID_TRANSITION` kèm trạng thái hiện tại.
- [ ] 5 tiến trình gửi cùng một bàn giao: kết quả như nhau, một `SessionEvent`.
- [ ] Cùng sự kiện, cùng round, commit mới, bên kia chưa nhận: chỉ cập nhật `expectedSha`.
- [ ] Round cũ: `STALE_ROUND`. Lease hết hạn và người khác đã nhận: `LEASE_LOST`. Lease hết hạn nhưng chưa ai nhận: vẫn chấp nhận.
- [ ] `nextTurn` đúng cho mọi trạng thái đích.
- [ ] `readyAt` chỉ đổi khi trạng thái đổi.

## Ghi chú

Stop rule, `BLOCK`, `RESUME`, `DROP` thuộc ticket 12.
