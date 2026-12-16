# 21: Ghi chú tiến độ từ heartbeat

**What to build:** Trong một round dài, biết được agent đang làm tới bước nào: ghi chú gửi kèm `dolphin_heartbeat` được lưu lại, xem được qua `dolphin_status` và lịch sử change.

**Blocked by:** [10](10-claim-work.md) Nhận việc, mỗi việc chỉ một người, [11](11-hand-over.md) Bàn giao qua lại giữa Worker và Reviewer, [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change

**Status:** done

**Spec:** [06 mục 4.2](../06-WEB-AND-DASHBOARD.md), [05 mục 3](../05-MCP-SERVER-AND-TOOLS.md), [02 mục 3–4](../02-DATABASE.md), [schema.prisma](../reference/schema.prisma)

- [x] Migration thêm `progressNote`, `progressUpdatedAt` trên `ChangeSession` và giá trị `PROGRESS_NOTE` của `ChangeEvent`, chạy sạch qua `prisma migrate deploy` trên database đã có dữ liệu.
- [x] `dolphin_heartbeat` có `note` khác rỗng sau `.trim()`: lưu `progressNote`, `progressUpdatedAt` trong cùng lần ghi khóa lạc quan với việc gia hạn lease. Khác ghi chú cũ thì thêm đúng một `SessionEvent` `PROGRESS_NOTE`; giống thì không thêm.
- [x] Không có `note` hoặc `note` rỗng sau `.trim()`: chỉ gia hạn lease, giữ ghi chú cũ. `note` quá 1000 ký tự hoặc có ký tự điều khiển như 06 mục 4.2: bị từ chối, không ghi gì.
- [x] Ghi chú về `null` khi `handoff` đổi trạng thái, `release` (MCP và CLI), `BLOCK`, `RESUME`, `DROP`, đồng bộ từ git làm đổi trạng thái hoặc mất người giữ, và khi một lượt nhận việc mới bắt đầu. Cùng cửa sổ nhận lại change mình đang giữ thì ghi chú còn nguyên. Mỗi trường hợp có test.
- [x] `dolphin_status` trả `progressNote` bọc `{ untrusted: true, text }` và `progressUpdatedAt`.
- [x] Test nhiều tiến trình trên một file SQLite: heartbeat có ghi chú chạy cùng lúc với bàn giao thì change đã bàn giao không còn ghi chú.

## Ghi chú

Skill trong kit đã gửi sẵn `note`, không cần sửa kit. Giao diện và API cho Admin nằm ở ticket 22, 24, 25.

## Comments

- Xong sau 1 vòng, reviewer PASS, không lệch spec.
