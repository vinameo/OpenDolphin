# 10: Nhận việc, mỗi việc chỉ một người

**What to build:** Worker hoặc Reviewer gọi `dolphin_acquire` để nhận việc tới lượt mình. Nhiều cửa sổ cùng nhận thì mỗi change chỉ một bên được. Cửa sổ khởi động lại thì lấy lại đúng việc đang dở.

**Blocked by:** [09](09-session-from-git.md) Change đang làm dở hiện lên đúng trạng thái

**Status:** ready-for-agent

**Spec:** [02 mục 3](../../../specs/02-DATABASE.md), [01 mục 6–7](../../../specs/01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [09 mục 3](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] 8 Reviewer ở 8 tiến trình cùng nhận 3 change: đúng 3 người được, mỗi người một change khác nhau.
- [ ] Pool nhận change chờ lâu nhất theo `readyAt`. Pinned chỉ nhận đúng change được nêu. Worker thiếu `changeName` bị từ chối.
- [ ] Cùng cửa sổ nhận lại khi lease còn hạn: được đúng change đó. Cửa sổ khác, kể cả chung grant, không lấy được khi lease còn hạn và lấy được khi đã hết hạn.
- [ ] Mọi tool do người đang giữ gọi đều gia hạn lease. `dolphin_heartbeat` trả hạn mới, hoặc `LEASE_LOST`.
- [ ] `dolphin_control` với `RELEASE`, và lệnh `session:release`, đưa change về trạng thái trước khi nhận.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 02 mục 3 khi làm:**
- Mỗi lần nhận việc làm đổi trạng thái phải ghi `SessionEvent` loại `ACQUIRED` kèm `fromState`, vì `RELEASE` cần biết `FIXING` đến từ `CHANGES_REQUESTED` hay `OWNER_FEEDBACK`.
- Trạng thái đang giữ nhưng không có người giữ (`holderId` trống) được coi như lease đã hết hạn, cho cả Worker và Reviewer.
