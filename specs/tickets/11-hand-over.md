# 11: Bàn giao qua lại giữa Worker và Reviewer

**What to build:** Một change đi được từ `READY_TO_BUILD` tới `DONE` chỉ bằng `dolphin_acquire` và `dolphin_handoff`, gồm cả vòng trả lại và phản hồi của owner.

**Blocked by:** [10](10-claim-work.md) Nhận việc, mỗi việc chỉ một người

**Status:** done

**Risk:** high

**Spec:** [01 mục 4](../01-ARCHITECTURE-AND-FSM.md), [02 mục 3](../02-DATABASE.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Test theo bảng cho mọi cặp (trạng thái, sự kiện, vai trò). Cặp ngoài bảng trả `INVALID_TRANSITION` kèm trạng thái hiện tại.
- [x] 5 tiến trình gửi cùng một bàn giao: kết quả như nhau, một `SessionEvent`.
- [x] Cùng sự kiện, cùng round, commit mới, bên kia chưa nhận: chỉ cập nhật `expectedSha`.
- [x] Round cũ: `STALE_ROUND`. Lease hết hạn và người khác đã nhận: `LEASE_LOST`. Lease hết hạn nhưng chưa ai nhận: vẫn chấp nhận.
- [x] `nextTurn` đúng cho mọi trạng thái đích.
- [x] `readyAt` chỉ đổi khi trạng thái đổi.

## Ghi chú

Stop rule, `BLOCK`, `RESUME`, `DROP` thuộc ticket 12.

## Comments

- 2 vòng: vòng 1 gate và reviewer PASS, Opus FAIL (thiếu test cho điều kiện "cùng round" khi gửi lại); vòng 2 chỉ thêm test (đã thử xóa guard thì test fail), Opus PASS.
- Khác spec: code kiểm bảng chuyển trạng thái trước lease và round, đã ghi vào specs/02 §3. Cặp ngoài bảng luôn trả `INVALID_TRANSITION` kèm trạng thái hiện tại.
- Ghi nhận chưa sửa (Opus, không chặn): trạng thái đang giữ mà không có người giữ trả `LEASE_LOST` cho mọi người gọi (phải `dolphin_acquire` trước); `round` có thể nhảy cách quãng (bất kỳ giá trị >= round hiện tại); nên xem lại nếu kit luôn tăng đúng +1.
