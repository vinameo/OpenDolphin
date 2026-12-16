# 19: Gia cố bảo mật toàn diện theo chuẩn OpenSpec-Workflow-Kit và OWASP

**What to build:** Khắc phục toàn bộ các điểm hở bảo mật, toàn vẹn dữ liệu và chất lượng phát hiện qua đợt kiểm toán mã nguồn (`specs/feedback/02-CODE-AND-SECURITY-REVIEW.md`, mục `F01`–`F16`), bổ sung đầy đủ test hồi quy tự động.

**Blocked by:** [03](03-dolphin-script.md) `dolphin.py` có test đầy đủ, [07](07-refresh-and-revoke.md) Giữ đăng nhập lâu dài và thu hồi được, [15](15-full-change-simulation.md) Chạy thử trọn một change bằng hai agent giả

**Status:** done

**Risk:** high

**Spec:** [01 mục 3, 6](../01-ARCHITECTURE-AND-FSM.md), [04 mục 2–5](../04-AUTH-OAUTH21.md), [05 mục 2–4](../05-MCP-SERVER-AND-TOOLS.md), [06 mục 1](../06-WEB-AND-DASHBOARD.md), [07 mục 3–4](../07-DOCKER-COMPOSE-AND-INFRA.md), [08 mục 1](../08-KIT-INTEGRATION-AND-SKILLS.md), [feedback/02](../feedback/02-CODE-AND-SECURITY-REVIEW.md), [feedback/03](../feedback/03-REMEDIATION-REPORT.md)

- [x] `dolphin.py handoff`: xác định đúng commit bàn giao cuối cùng của Coder cho round hiện tại trước khi kiểm tra phạm vi file của Reviewer; Reviewer sửa `verification.md` hoặc mã nguồn (kể cả trong cùng commit với `review.md` hay qua merge commit) đều bị chặn với mã thoát `3`. Kiểm tra định dạng `changeName` ở đầu lệnh (`F01`, `F13`).
- [x] Chống Cross-Origin Drive-By / CSRF trên `/oauth/*`: bắt buộc `Content-Type: application/json` cho `/oauth/register`, `/oauth/login`, `/oauth/consent`; từ chối `403` mọi request `POST /oauth/*` có `Sec-Fetch-Site: cross-site` hoặc `Origin` khác `PUBLIC_BASE_URL` (`F02`).
- [x] Giới hạn tài nguyên & đầu vào OAuth: giới hạn độ dài và ký tự điều khiển cho `client_name`, `username` (`.trim()` đồng nhất giữa CLI và API), `password` (`max 256` chống Argon2 DoS), `reqId`, `state`, `code_challenge` và `code_verifier` theo RFC 7636; thêm rate limit theo IP cho `/oauth/register` và `/oauth/authorize`; giới hạn kích thước bộ nhớ `LoginThrottleService` và dọn định kỳ các mục hết hạn (`F03`, `F13`).
- [x] Tuân thủ OAuth 2.1 cho Refresh Token & Phiên: bắt buộc `client_id` khớp grant khi gọi `grant_type=refresh_token` (kể cả nhánh xoay song song) và đối chiếu `client_id` ở `/oauth/revoke` khi được truyền; giới hạn số token con tối đa sinh ra từ một token đã xoay trong cửa sổ 30 giây; gắn `Cache-Control: no-store` cho các phản hồi `/oauth/*` và xóa cookie `dolphin_login_<reqId>` ngay sau khi `/oauth/consent` hoàn tất (`F04`, `F07`).
- [x] Chuẩn hóa phản hồi lỗi HTTP (`L2` / `S1`): mọi lỗi HTTP do framework sinh ra (`400` JSON sai cú pháp, `404`, `405`, `500`) đều trả JSON thống nhất `{ error, error_description }`, không lộ chi tiết parser hay stack trace (`F13`).
- [x] Đảm bảo bất biến 1 cửa sổ – 1 lease & Ranh giới MCP: một `AgentInstance` không nhận thêm change thứ hai khi đang giữ một lease còn hạn; khi `dolphin_register` chuyển sang project khác, tự động nhả lease đang giữ ở project cũ; siết định dạng `reportFile` (chống `..` và chèn prompt), cấm ký tự điều khiển ở `hostname`/`workspace`/nhánh và khi in CLI, giới hạn số sự kiện lịch sử trả về ở `dolphin_status`, giảm ghi `lastSeenAt` thừa khi long-poll `/api/turn` (`F05`, `F08`, `F10`, `F15`).
- [x] Gia cố Webhook, Backup, Giao diện Web và Hạ tầng: `NotificationSender` không retry lỗi `4xx` cố định (trừ `408`/`429`), dùng giãn cách mũ + jitter và vô hiệu hóa mention hàng loạt (`@everyone`, `@here`, `<!channel>`) trong `reason`; file và thư mục `db:backup` đặt quyền `0700`/`0600`; màn hình Consent hiển thị rõ `redirectOrigin` (cảnh báo khi là loopback HTTP), kiểm tra URL an toàn trước `window.location.assign`, chuẩn hóa thẻ `<h1>` và vùng chạm nút bấm; `nginx.conf` bật `server_tokens off`, CSP đầy đủ, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`; `apps/server/Dockerfile` gọi trực tiếp `./node_modules/.bin/prisma` thay vì `npx` (`F06`, `F09`, `F11`, `F12`, `F14`, `F16`).

## Ghi chú

**Bổ sung so với spec:**

- `specs/04-AUTH-OAUTH21.md` mục 2 & 4: `POST /oauth/token` với `grant_type=refresh_token` bắt buộc có `client_id` khớp với grant (theo chuẩn OAuth 2.1 cho public client), và một refresh token đã xoay chỉ cấp tối đa 8 token con trong cửa sổ 30 giây (đủ cho 8 cửa sổ agent dùng chung file token, chặn nhân bản vô hạn). `POST /oauth/consent` xóa luôn cookie `dolphin_login_<reqId>` (`Max-Age=0`) khi trả kết quả.
- `specs/07-DOCKER-COMPOSE-AND-INFRA.md` mục 3 & 4: Nginx đặt `server_tokens off`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, và mở rộng `Content-Security-Policy` trên `location /` thành `"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"`. `apps/server/Dockerfile` dùng `./node_modules/.bin/prisma migrate deploy` thay cho `npx prisma migrate deploy` để tuân thủ quy tắc không gọi `npx`.

## Comments

- Hoàn tất và kiểm chứng đầy đủ qua cổng `node scripts/autopilot.mjs verify` (`GATE: PASS`: 165 test server trên 14 file, 5 test web, 20 test Python gồm cả replay lịch sử `SoHocVu`, 9 test Docker Compose thật và 5 bài mô phỏng change E2E) cùng kiểm thử trực tiếp trên trình duyệt qua Playwright Desktop Chrome (`1440x900`) và Mobile WebKit (`iPhone 15`). Chi tiết đối chiếu trước/sau tại `specs/feedback/03-REMEDIATION-REPORT.md`.
- Autopilot duyệt lại phần việc làm tay này: 3 vòng. Vòng 1 reviewer FAIL (F01 còn lách được, thiếu test F10/F11/F15); vòng 2 Opus FAIL (mốc F01 sai khi Coder nộp lại trong cùng round, thiếu test cho guard của login/consent); vòng 3 reviewer PASS và Opus PASS. Khác spec: `dolphin.py acquire` ghi SHA đã nhận vào `git config dolphin.acquired.<tên>` để làm mốc kiểm phạm vi.
- Ghi chú không chặn của Opus: `dolphin.py` chỉ chặn nhầm lẫn quy trình, chưa phải ranh giới bảo mật (Reviewer cố tình truyền SHA mới hơn khi `acquire` sẽ thu hẹp phạm vi kiểm); sau này server nên so SHA lúc `handoff`. `LoginThrottleService` đẩy khóa cũ ra khi đủ 4096 khóa, chấp nhận được cho server nội bộ.
