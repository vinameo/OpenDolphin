# 25: Gỡ kẹt change và thu hồi kết nối từ Admin

**What to build:** Owner gỡ lease, cho chạy tiếp, hủy change và thu hồi kết nối qua API Admin, không tác động nhầm lên người vừa nhận việc. Thu hồi bằng bất kỳ đường nào cũng không làm change bị kẹt.

**Blocked by:** [07](07-refresh-and-revoke.md) Giữ đăng nhập lâu dài và thu hồi được, [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change, [24](24-admin-sign-in-and-overview-api.md) Đăng nhập Admin và API xem tình trạng

**Status:** done

**Risk:** high

**Spec:** [06 mục 6–7](../06-WEB-AND-DASHBOARD.md), [02 mục 3, 5](../02-DATABASE.md), [01 mục 4, 6](../01-ARCHITECTURE-AND-FSM.md), [03 mục 3](../03-WAIT.md)

- [x] `release`, `resume`, `drop` chạy đúng 06 mục 6: đổi trạng thái, xóa lease và ghi chú tiến độ, ghi `SessionEvent` với `agentId = null`. `resume` về trạng thái chờ Owner thì gửi thông báo. `reason` sai quy định trả `400`.
- [x] Cả ba bắt buộc có `expected`. Lệch `state`, `round` hoặc `holderId` thì trả `409` `session_changed` kèm `currentState` và không ghi gì. Khớp nhưng trạng thái không cho phép thì trả `409` `invalid_state`. Agent chỉ gọi tool hay heartbeat giữa chừng thì thao tác vẫn thành công.
- [x] Sau mỗi thao tác, `dolphin.py wait` của bên tới lượt thoát trong dưới 2 giây.
- [x] `POST /api/admin/grants/:grantId/revoke`: thu hồi, xóa vé chờ, nhả mọi lease mà cửa sổ của grant đó còn giữ. Gọi lại vẫn `200`, giữ `revokedAt` cũ và nhả lease còn sót.
- [x] CLI `grant:revoke`, CLI `user:set` khi đổi mật khẩu, `POST /oauth/revoke` và dùng lại refresh token cũ cũng xóa vé và nhả lease. Nhả lease lỗi thì có log và grant vẫn bị thu hồi. Mỗi đường có test.
- [x] Test **nhiều tiến trình** trên một file SQLite:
  - Admin gỡ lease hoặc hủy change cùng lúc với agent `handoff` hoặc `heartbeat`: không mất lần ghi nào, lịch sử khớp trạng thái cuối.
  - Admin gỡ lease của A trong lúc A bàn giao và B nhận việc: B không bao giờ mất lease.
  - Thu hồi grant của A trong lúc B vừa nhận change: lease của B còn nguyên.

## Ghi chú

Không so bằng `version`: mỗi lần agent gọi tool đều tăng `version`.

## Comments

- Xong sau 2 vòng: vòng 1 architect FAIL vì test race thu hồi grant không trúng cùng change; vòng 2 thêm test nhiều tiến trình và test xác định trên cùng change, reviewer và architect PASS.
- Lệch spec: `fallbackReleaseState` trong `session-claims.ts` nay đưa FIXING về CHANGES_REQUESTED (cùng mặc định với BLOCK), để thu hồi grant không làm kẹt change.
