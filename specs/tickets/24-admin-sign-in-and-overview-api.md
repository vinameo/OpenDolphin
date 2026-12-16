# 24: Đăng nhập Admin và API xem tình trạng

**What to build:** Owner đăng nhập bằng phiên Admin riêng và đọc được qua API: cửa sổ nào đang sống, change nào đang ở đâu, việc gì cần chú ý.

**Blocked by:** [14](14-wait-for-turn.md) Chờ tới lượt bằng lệnh nền, [19](19-security-and-quality-hardening.md) Gia cố bảo mật toàn diện theo chuẩn OpenSpec-Workflow-Kit và OWASP, [21](21-heartbeat-progress-note.md) Ghi chú tiến độ từ heartbeat

**Status:** done

**Risk:** high

**Spec:** [06 mục 3, 4.1, 5, 7](../06-WEB-AND-DASHBOARD.md), [04 mục 5, 8](../04-AUTH-OAUTH21.md), [02 mục 4–5](../02-DATABASE.md), [schema.prisma](../reference/schema.prisma), [feedback/01](../feedback/01-SECURITY-STANDARDS.md)

- [x] Migration thêm bảng `AdminSession` đúng như `specs/reference/schema.prisma`, chạy sạch qua `prisma migrate deploy`.
- [x] `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/session` đúng 06 mục 3: token ngẫu nhiên 32 byte chỉ lưu `sha256`, hạn 12 giờ, tối đa 10 phiên mỗi tài khoản, phiên hết hạn được dọn, cookie `dolphin_admin` đủ cờ. CLI `user:set` đổi mật khẩu thì xóa mọi phiên của người đó.
- [x] Chống dò mật khẩu dùng chung bộ đếm với `/oauth/login`: sai ở cả hai nơi cộng dồn, lần thứ 6 trả `429`. Username không tồn tại vẫn băm kiểm tra.
- [x] Cách ly quyền: token MCP và vé `dt_…` gọi `/api/admin/*` nhận `401`; cookie `dolphin_admin` không dùng được ở `/{role}/mcp` và `/api/turn`.
- [x] Mọi `POST /api/admin/*`, kể cả `login`: `Sec-Fetch-Site: cross-site`, **thiếu** `Origin` hoặc sai `Origin` trả `403` `origin_not_allowed` kèm `expectedOrigin`; sai `Content-Type` trả `415`. Hành vi của `/oauth/*` không đổi. Mọi phản hồi có `Cache-Control: no-store` và không chứa cột băm nào.
- [x] `GET /api/admin/overview` và `GET /api/admin/sessions/:sessionId` trả đúng dạng ở 06 mục 7.1.
- [x] Phân loại đúng 4 `activity` và 6 loại cảnh báo, đúng `since` và `reason`. Có test hai phía của mỗi ngưỡng: 90 giây, 5 phút, 30 phút, hạn lease, `STOP_RULE_ROUNDS - 1`. Có test Reviewer duy nhất đang bận change khác ra `AGENTS_BUSY`, và người giữ thuộc grant đã thu hồi ra `GRANT_REVOKED`.
- [x] Lọc, thứ tự và giới hạn đúng 06 mục 7.2. Có test vượt 100 dòng: `counts` vẫn đếm đủ, `truncated` đúng, dòng ưu tiên được giữ.

## Ghi chú

- Không thêm biến môi trường. Phiên Admin không dùng `JWT_SECRET`.
- Hàm kiểm `POST` hiện có của `/oauth/*` cho qua khi thiếu `Origin`, nên không dùng nguyên cho `/api/admin/*`.

## Comments

- Xong sau 1 vòng, reviewer PASS và architect sign-off PASS, không lệch spec.
