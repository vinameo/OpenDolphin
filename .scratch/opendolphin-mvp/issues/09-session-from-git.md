# 09: Change đang làm dở hiện lên đúng trạng thái

**What to build:** Agent đăng ký kèm kết quả `dolphin.py state`, server biết ngay change đó đang ở bước nào và tới lượt ai, kể cả change làm dở từ trước. Xem được bằng `dolphin_status` và `session:list`.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** ready-for-agent

**Spec:** [01 mục 4–5](../../../specs/01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [02 mục 2–3, 5](../../../specs/02-DATABASE.md), [09 mục 3](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Chưa có session: tạo với trạng thái suy từ git, đủ mọi dòng của bảng sự kiện ở 01 mục 5.
- [ ] Đã có, không ai giữ, git nói khác: cập nhật theo git và ghi `SYNCED_FROM_GIT`.
- [ ] Người khác đang giữ và git nói khác: trả `drift`, không đổi gì.
- [ ] `BLOCKED`, `DROPPED` không bị git ghi đè.
- [ ] Không báo `drift` nhầm (xem phần bổ sung).
- [ ] `dolphin_status` và `session:list` liệt kê change chưa kết thúc, ai đang giữ, lần cuối thấy. `history` trả lịch sử. Văn bản của agent khác có nhãn `untrusted`.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 01 mục 5 khi làm:**
- Đang làm mà chưa push gì thì git vẫn nói sự kiện cũ. Đó **không** phải lệch: `BUILDING` khớp `SPEC_APPROVED`; `REVIEWING` khớp `READY_FOR_REVIEW`; `FIXING` khớp `CHANGES_REQUESTED` và `OWNER_FEEDBACK`, khi cùng round. Nếu không có quy tắc này, mở lại cửa sổ giữa round sẽ bị dừng vì `drift`.
- Chính mình đang giữ và git đã đi trước (đã push nhưng chưa kịp bàn giao): cập nhật theo git như khi không ai giữ.
