# 09: Change đang làm dở hiện lên đúng trạng thái

**What to build:** Agent đăng ký kèm kết quả `dolphin.py state`, server biết ngay change đó đang ở bước nào và tới lượt ai, kể cả change làm dở từ trước. Xem được bằng `dolphin_status` và `session:list`.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** done

**Spec:** [01 mục 4–5](../01-ARCHITECTURE-AND-FSM.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [02 mục 2–3, 5](../02-DATABASE.md), [09 mục 3](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Chưa có session: tạo với trạng thái suy từ git, đủ mọi dòng của bảng sự kiện ở 01 mục 5.
- [x] Đã có, không ai giữ, git nói khác: cập nhật theo git và ghi `SYNCED_FROM_GIT`.
- [x] Người khác đang giữ và git nói khác: trả `drift`, không đổi gì.
- [x] `BLOCKED`, `DROPPED` không bị git ghi đè.
- [x] Không báo `drift` nhầm (xem phần bổ sung).
- [x] `dolphin_status` và `session:list` liệt kê change chưa kết thúc, ai đang giữ, lần cuối thấy. `history` trả lịch sử. Văn bản của agent khác có nhãn `untrusted`.

## Ghi chú

**Bổ sung so với spec, ghi lại vào 01 mục 5 khi làm:**
- Đang làm mà chưa push gì thì git vẫn nói sự kiện cũ. Đó **không** phải lệch: `BUILDING` khớp `SPEC_APPROVED`; `REVIEWING` khớp `READY_FOR_REVIEW`; `FIXING` khớp `CHANGES_REQUESTED` và `OWNER_FEEDBACK`, khi cùng round. Nếu không có quy tắc này, mở lại cửa sổ giữa round sẽ bị dừng vì `drift`.
- Chính mình đang giữ và git đã đi trước (đã push nhưng chưa kịp bàn giao): cập nhật theo git như khi không ai giữ.

## Comments

- Xong sau 2 vòng: vòng 1 reviewer FAIL (báo drift nhầm hoặc mất lease khi có commit review mới cùng round, và `dolphin_status` lộ change của project khác); vòng 2 sửa, gate và reviewer PASS.
- Khác spec: thêm cột `AgentInstance.projectId` (migration `20261216020000_agent_project`) để `dolphin_status` chỉ liệt kê change của project mà agent đã đăng ký; thêm mã lỗi `INVALID_ARGUMENT` vào bảng lỗi spec 05; hai quy tắc bổ sung của ticket đã ghi vào spec 01 mục 5. Đã ghi cột mới vào spec 02.
