# 10: Nhận việc, mỗi việc chỉ một người

**What to build:** Worker hoặc Reviewer gọi `dolphin_acquire` để nhận việc tới lượt mình. Nhiều cửa sổ cùng nhận thì mỗi change chỉ một bên được. Cửa sổ khởi động lại thì lấy lại đúng việc đang dở.

**Blocked by:** [09](09-session-from-git.md) Change đang làm dở hiện lên đúng trạng thái

**Status:** done

**Risk:** high

**Spec:** [02 mục 3](../02-DATABASE.md), [01 mục 6–7](../01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../09-ACCEPTANCE-CHECKLIST.md)

- [x] 8 Reviewer ở 8 tiến trình cùng nhận 3 change: đúng 3 người được, mỗi người một change khác nhau.
- [x] Pool nhận change chờ lâu nhất theo `readyAt`. Pinned chỉ nhận đúng change được nêu. Worker thiếu `changeName` bị từ chối.
- [x] Cùng cửa sổ nhận lại khi lease còn hạn: được đúng change đó. Cửa sổ khác, kể cả chung grant, không lấy được khi lease còn hạn và lấy được khi đã hết hạn.
- [x] Mọi tool do người đang giữ gọi đều gia hạn lease. `dolphin_heartbeat` trả hạn mới, hoặc `LEASE_LOST`.
- [x] `dolphin_control` với `RELEASE`, và lệnh `session:release`, đưa change về trạng thái trước khi nhận.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 02 mục 3 khi làm:**
- Mỗi lần nhận việc làm đổi trạng thái phải ghi `SessionEvent` loại `ACQUIRED` kèm `fromState`, vì `RELEASE` cần biết `FIXING` đến từ `CHANGES_REQUESTED` hay `OWNER_FEEDBACK`.
- Trạng thái đang giữ nhưng không có người giữ (`holderId` trống) được coi như lease đã hết hạn, cho cả Worker và Reviewer.

## Comments

- Xong sau 2 vòng: vòng 1 gate và reviewer PASS nhưng Opus FAIL vì thiếu test (Worker hai cửa sổ cùng grant; Pinned phải khác Pool); vòng 2 chỉ thêm test, có kiểm bằng cách xoá dòng bảo vệ thì test fail. Gate, reviewer và Opus đều PASS.
- Ghi chú không chặn (Opus), nên mở ticket sau: (1) spec 01 mục 3 nói một cửa sổ chỉ giữ một change nhưng chưa có gì ép điều đó, Pinned có thể nhận change thứ hai và gia hạn lease giữ nó; (2) `RELEASE` cho phép người giữ đã hết lease nhả change, còn heartbeat lại trả `LEASE_LOST`; (3) truy vấn pool dùng `lt`, `leaseExpired` dùng `<=`, lệch 1 ms.
