# 03 — Báo cáo Đề xuất, Xử lý và Kiểm chứng Bảo mật Toàn diện (`Ticket 19`)

**Ngày hoàn tất:** 2026-12-16  
**Ticket thực hiện:** [`specs/tickets/19-security-and-quality-hardening.md`](../tickets/19-security-and-quality-hardening.md) (`Status: done`, `Risk: high`)  
**Tài liệu liên quan:**
- Bộ tiêu chuẩn đối chiếu: [`01-SECURITY-STANDARDS.md`](01-SECURITY-STANDARDS.md) (`OpenSpec-Workflow-Kit` & `OWASP`)
- Báo cáo phát hiện ban đầu: [`02-CODE-AND-SECURITY-REVIEW.md`](02-CODE-AND-SECURITY-REVIEW.md) (`F01`–`F16`, giả thuyết `H1`–`H6`)

---

## 1. Tóm tắt Điều hành ( dành cho Owner Review )

Theo yêu cầu tự đề xuất và tự xử lý triệt để mọi vấn đề phát hiện qua đợt kiểm toán bảo mật & chất lượng:

1. **Đã lập Ticket kỹ thuật chuẩn hóa:** Tạo [`specs/tickets/19-security-and-quality-hardening.md`](../tickets/19-security-and-quality-hardening.md) ghi nhận rõ 7 nhóm tiêu chí nghiệm thu và mục *"Bổ sung so với spec"*, tuân thủ tuyệt đối các quyết định kiến trúc đã chốt `D1`–`D11` trong `specs/00-INDEX-AND-BUILD-PLAN.md` và không cài thêm bất kỳ gói phụ thuộc bên ngoài nào.
2. **Đã khắc phục toàn bộ `F01`–`F16`:** Đóng toàn bộ 4 lỗ hổng mức **Cao**, 7 điểm hở mức **Trung bình** và các điểm cải thiện chất lượng mức **Thấp** trên cả 4 tầng (`scripts/dolphin/dolphin.py`, `apps/server`, `apps/web`, `nginx.conf` + `Dockerfile`).
3. **Đã bổ sung bộ test hồi quy tự động đầy đủ:** Thêm mới file [`apps/server/test/security-hardening.test.ts`](../../apps/server/test/security-hardening.test.ts), mở rộng [`scripts/dolphin/test_dolphin.py`](../../scripts/dolphin/test_dolphin.py), [`apps/web/test/view-model.test.ts`](../../apps/web/test/view-model.test.ts) và [`tests/compose.test.mjs`](../../tests/compose.test.mjs).
4. **Đã vượt qua trọn cổng kiểm định thực tế (`GATE: PASS`) & Playwright đa thiết bị:**
   - `node scripts/autopilot.mjs verify` (kèm `DOLPHIN_HISTORY_REPO=/home/kai-tran/Dev/SoHocVu`) đạt **`GATE: PASS`** trên toàn bộ 6 chặng: `install`, `typecheck`, `test` (**165 test server / 14 file**, **5 test web**, **20 test Python**), `build`, `compose` (**9 test Docker thật**), `simulation` (**5 kịch bản E2E đa tiến trình**).
   - Kiểm thử lại trực tiếp trên stack Docker thật bằng **Playwright Desktop Chrome (`1440x900`)** và **Mobile WebKit (`iPhone 15`, `393px`)** dưới chính sách `Content-Security-Policy` chặt mới.

---

## 2. Chi tiết Phương án Đã Xử lý theo Từng Phát hiện (`F01`–`F16`)

| Mã | Vấn đề gốc | Giải pháp kỹ thuật đã triển khai (kèm `file:line`) | Bài test tự động chứng minh | Trạng thái |
| :--- | :--- | :--- | :--- | :--- |
| **`F01`** *(Cao)* | `dolphin.py handoff` bị vượt rào kiểm tra phạm vi file của Reviewer nếu Reviewer sửa luôn `verification.md` cùng code sản phẩm (`H1`) hoặc dùng merge commit bất thường | • `acquire` ghi lại đúng SHA server đã phát hành (`git config --local dolphin.acquired.<name> <sha>`) (`scripts/dolphin/dolphin.py:267`). `outside_reviewer_scope()` (`dolphin.py:138-172`) dùng SHA đó làm ranh giới bàn giao khi nó là tổ tiên của upstream, nên Coder gửi lại trong cùng round (commit sau có code + `verification.md`) không bị tính nhầm là việc của Reviewer; khi chưa có SHA đã acquire thì quay về `coder_handoff_commit()` tìm commit bàn giao sớm nhất.<br>• Quét cả commit thường (`git log --no-merges`) lẫn thay đổi gộp trực tiếp trong merge commit (`git diff-tree --cc` trên `--merges`), từ chối mọi commit sau ranh giới sửa `verification.md` hoặc mã nguồn. | `scripts/dolphin/test_dolphin.py:358-399` (`test_reviewer_acquire_tracks_coder_resubmission_in_same_round`, `test_reviewer_code_edit_after_acquire_is_rejected`) và `scripts/dolphin/test_dolphin.py:401-475` (`test_reviewer_tampering_verification_md_cannot_bypass_scope_check`, `test_reviewer_own_out_of_scope_commit_cannot_bypass_scope_check`, `test_reviewer_later_verification_md_commit_is_rejected`, `test_reviewer_merge_commit_cannot_bypass_scope_check`) | **ĐÃ XỬ LÝ** |
| **`F02`** *(Cao)* | Cross-Origin Drive-By / CSRF trên `localhost:8787` do Express nhận `application/x-www-form-urlencoded` xuyên nguồn không cần preflight (`H4`) | • Thêm `assertJsonPost()` và `assertAllowedPostOrigin()` (`apps/server/src/auth/oauth.service.ts:185-205`, gắn tại `oauth.controller.ts:34-119`).<br>• Bắt buộc `Content-Type: application/json` (`415` nếu sai) cho `/oauth/register`, `/oauth/login`, `/oauth/consent`.<br>• Chặn `403` mọi request `POST /oauth/*` có `Sec-Fetch-Site: cross-site` hoặc `Origin` khác `PUBLIC_BASE_URL`, trong khi vẫn giữ tương thích 100% cho SPA cùng origin và MCP client gốc (không gửi `Origin`). | `apps/server/test/security-hardening.test.ts:210-333` (đủ `/oauth/register`, `/oauth/login`, `/oauth/consent`; xác nhận `OAuthRequest.codeHash` vẫn `null` sau hai trường hợp consent bị chặn) | **ĐÃ XỬ LÝ** |
| **`F03`** *(Cao)* | Thiếu rate limit cho `/oauth/register` & `/oauth/authorize`, không giới hạn độ dài `password` (rủi ro Argon2 DoS) / `client_name` / PKCE, `Map` của `LoginThrottleService` không có trần RAM, chưa dọn `OAuthClient` mồ côi | • Giới hạn chặt schema Zod & query (`oauth.service.ts:34-52, 270-335`, `code-exchange.ts:29, 55`): `password` `1..256` ký tự, `username` `1..100` (`.trim()` đồng nhất với `cli.ts:103`), `client_name` `<= 100` không chứa ký tự điều khiển, `code_challenge` & `code_verifier` chuẩn RFC 7636 (`43..128` ký tự).<br>• Áp dụng rate limit theo IP cho `/oauth/register` (`30 / 15 phút`) và `/oauth/authorize` (`60 / 15 phút`).<br>• Đặt trần `MAX_THROTTLE_KEYS = 4096` kèm `pruneExpired()` tự động trong `LoginThrottleService` (`login-throttle.service.ts:5-78`).<br>• Rút chu kỳ dọn rác xuống 30 phút và xóa `OAuthClient` mồ côi > 24 giờ không có grant/request (`oauth.service.ts:29-30, 207-227`). | `apps/server/test/security-hardening.test.ts:331-432` (test đủ cả 2 phía biên `256` vs `257` ký tự theo `L10`) | **ĐÃ XỬ LÝ** |
| **`F04`** *(Cao)* | `/oauth/token` (`refresh_token`) cho phép bỏ trống `client_id` (`H5`), chưa kiểm lại `grant.revokedAt` trong transaction lần xoay đầu, chưa chặn nhân bản vô hạn token con trong 30 giây, `/oauth/revoke` chưa đối chiếu `client_id` | • Bắt buộc `client_id` khớp tuyệt đối với `grant.clientId` ở cả ngoài lẫn trong `$transaction` và kiểm lại `freshGrant.revokedAt === null` khi xoay lần đầu (`apps/server/src/auth/refresh-token.ts:62-104`).<br>• Đặt trần `MAX_REFRESH_REUSE_CHILDREN = 8` token con trong cửa sổ xoay 30 giây (`refresh-token.ts:7, 122-131`).<br>• Đối chiếu `client_id` trong `OAuthService.revoke()` nếu client gửi kèm (`oauth.service.ts:448-474`). | `apps/server/test/security-hardening.test.ts:283-329` | **ĐÃ XỬ LÝ** |
| **`F05`** *(TB)* | Một cửa sổ (`AgentInstance`) giữ được nhiều lease cùng lúc (`H2`) và khi đổi sang project khác không nhả lease cũ mà còn gia hạn ngầm (`H3`) | • Kiểm tra `holdsAnotherActiveSession()` trước transaction và kiểm tra nguyên tử `activeCount > 1` ngay sau câu lệnh khóa lạc quan đầu tiên trong `$transaction` của `acquireWorker` & `acquireReviewer` (`apps/server/src/coordinator/session-claims.ts:45-60, 96-98, 134-141, 213-221, 270-277` — giữ đúng quy tắc `updateMany` đứng đầu transaction SQLite để không bao giờ bị `SQLITE_BUSY`).<br>• Tự động gọi `releaseAllForAgentInProject()` khi `dolphin_register` đổi project (`common-tools.service.ts:175-177`) và thu hẹp `renewLeasesForAgent` theo `projectId` (`session.service.ts:212-254`, `agent-context.service.ts:38`). | `apps/server/test/security-hardening.test.ts:436-515` (gồm test đua 2 tiến trình OS thật cùng `agentId`) | **ĐÃ XỬ LÝ** |
| **`F06`** *(TB)* | Lộ phiên bản Nginx (`Server: nginx/1.30.9`), CSP mới có `frame-ancestors`, thiếu `nosniff` và `no-referrer` (`H6`) | • Bật `server_tokens off;`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` trên toàn bộ `server` và `location /`, kèm CSP chặt `"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"` (`apps/web/nginx.conf:16-38`, đồng bộ `specs/07-DOCKER-COMPOSE-AND-INFRA.md`). | `tests/compose.test.mjs:30-45` | **ĐÃ XỬ LÝ** |
| **`F07`** *(TB)* | `/oauth/consent`, `/oauth/login`, `/oauth/request/:reqId`, `/oauth/revoke` thiếu `Cache-Control: no-store`; không xóa cookie đăng nhập sau khi consent (`H6`) | • Gắn `Cache-Control: no-store` và `Pragma: no-cache` cho toàn bộ các endpoint `/oauth/*` (`apps/server/src/auth/oauth.controller.ts:13-119`).<br>• Phát `Set-Cookie: dolphin_login_<reqId>=; ... Max-Age=0` ngay khi `/oauth/consent` xử lý xong (`oauth.service.ts:397`, `oauth.controller.ts:91`). | `apps/server/test/security-hardening.test.ts:264-281` | **ĐÃ XỬ LÝ** |
| **`F08`** *(TB)* | Rủi ro Indirect Prompt Injection / Path Traversal qua `reportFile` và chèn mã điều khiển ANSI qua `hostname`/`workspace`/`client_name` trên CLI | • Giới hạn `reportFile` bằng `REPORT_FILE_PATTERN` (`^openspec/changes/.../*.md$`) và cấm `..` (`apps/server/src/coordinator/git-state.ts:7-8, 29-33`).<br>• Cấm ký tự điều khiển (`[\x00-\x1f\x7f]`) trên `registerSchema` (`common-tools.service.ts:21-31`) và lọc sạch qua `sanitizeTerminalField()` khi in ra CLI (`apps/server/src/cli.ts:98-100, 199, 255`). | `apps/server/test/security-hardening.test.ts:517-591` | **ĐÃ XỬ LÝ** |
| **`F09`** *(TB)* | Màn hình Consent chỉ hiện `host` dễ nhầm client loopback với Antigravity chính thức; thiếu kiểm tra scheme URL trước `window.location.assign` | • Bổ sung `redirectOrigin` và `isLoopbackRedirect` vào `GET /oauth/request/:reqId` (`oauth.service.ts:378-392`).<br>• Hiển thị đầy đủ `redirectOrigin` (`https://antigravity.google` vs `http://localhost:...`) kèm hộp cảnh báo tiếng Việt khi là HTTP loopback, và kiểm tra qua `isSafeLoginRedirect()` / `isSafeConsentRedirect()` trước khi chuyển trang (`apps/web/src/view-model.ts:36-44`, `apps/web/src/App.tsx:136, 241, 267-274`). | `apps/web/test/view-model.test.ts:54-65` + Playwright E2E | **ĐÃ XỬ LÝ** |
| **`F10`** *(TB)* | `dolphin_status` với `history: true` chưa có trần số lượng sự kiện trả về (`AP5`) | • Giới hạn truy vấn lịch sử tối đa `500` sự kiện gần nhất theo thứ tự thời gian tăng dần (`apps/server/src/coordinator/session.service.ts:535-580`, `take: 500` ở cả nhánh chi tiết và danh sách). | `apps/server/test/session-from-git.test.ts:937-995` (tạo 520 sự kiện, kiểm tra cả chi tiết lẫn danh sách chỉ trả 500 sự kiện mới nhất theo đúng thứ tự) | **ĐÃ XỬ LÝ** |
| **`F11`** *(TB)* | `apps/server/Dockerfile` gọi `npx prisma migrate deploy` trái quy tắc `AGENTS.md` | • Đổi sang gọi trực tiếp binary nội bộ `./node_modules/.bin/prisma migrate deploy` (`apps/server/Dockerfile:19`, đồng bộ `specs/07-DOCKER-COMPOSE-AND-INFRA.md:133`). | `apps/server/test/security-hardening.test.ts:686-696` (kiểm tra CMD dùng `./node_modules/.bin/prisma` và không chứa `npx`) | **ĐÃ XỬ LÝ** |
| **`F12`** *(Thấp)* | `NotificationSender` retry cả lỗi `4xx` cố định, chưa có backoff + jitter và có thể bị kích hoạt `@everyone`/`<!channel>` qua `reason` | • Chỉ retry trên lỗi mạng, timeout, `408`, `429` hoặc `5xx` với giãn cách mũ kèm jitter (`apps/server/src/notifications/notification-sender.ts:36-46, 155-182`).<br>• Vô hiệu hóa `@everyone`, `@here`, `<!channel>`, `<!here>` bằng zero-width space trong `sanitizeNotificationReason()` (`apps/server/src/notifications/message.ts:26-31`). | `apps/server/test/security-hardening.test.ts:593-618` | **ĐÃ XỬ LÝ** |
| **`F13`** *(Thấp)* | Lỗi framework `400`/`404`/`405`/`500` chưa đồng nhất cấu trúc JSON (`L2`), thiếu kiểm tra sớm `changeName` ở `dolphin.py` (`L9`) | • Tạo global filter `HttpExceptionFilter` (`apps/server/src/http/http-exception.filter.ts`, đăng ký tại `app.ts:11`) chuẩn hóa mọi lỗi framework về `{ error, error_description }` kèm `Cache-Control: no-store`.<br>• Thêm `validate_change_name()` ngay đầu các lệnh `state`/`acquire`/`handoff` trong `scripts/dolphin/dolphin.py:132-134, 236-237`. | `apps/server/test/security-hardening.test.ts:241-261`, `scripts/dolphin/test_dolphin.py:378-384` | **ĐÃ XỬ LÝ** |
| **`F14`** *(Thấp)* | Thư mục và file sao lưu `db:backup` dùng quyền mặc định `0755`/`0644` | • Đặt cứng quyền thư mục `backup` là `0700` và file `.db` sau `VACUUM INTO` là `0600` (`apps/server/src/prisma/backup.ts:17-30`). | `apps/server/test/security-hardening.test.ts:563-568` | **ĐÃ XỬ LÝ** |
| **`F15`** *(Thấp)* | Ghi cập nhật `lastSeenAt` thừa khi `/api/turn` kết nối lại dồn dập | • Bỏ qua ghi DB trong `TurnService.touch()` nếu `lastSeenAt` vừa được cập nhật trong vòng `4 giây` (`apps/server/src/coordinator/turn.service.ts:20, 88-89`). | `apps/server/test/wait-for-turn.test.ts:1278-1329` (đặt `lastSeenAt` mới trong vòng 4 giây, gọi `/api/turn`, khẳng định cả `AgentInstance` lẫn `OAuthGrant` không bị ghi lại) | **ĐÃ XỬ LÝ** |
| **`F16`** *(Nit)* | Thứ bậc thẻ tiêu đề `<p>OpenDolphin</p>` và chiều cao vùng chạm nút bấm `40px` trên Mobile | • Đổi thành `<h1>OpenDolphin</h1>` và nâng đệm dọc input/button lên `py-2.5` (`44px`–`46px` trên thực tế, đạt chuẩn vùng chạm 44pt iOS HIG) (`apps/web/src/App.tsx:174, 188, 195, 280, 288, 309`). | Đã đo trực tiếp qua Playwright `browser_snapshot` (`boxes: true`) | **ĐÃ XỬ LÝ** |

---

## 3. Bằng chứng Kiểm chứng Thực tế Sau Khi Khắc phục

### 3.1. Kết quả Cổng Kiểm định Toàn diện (`autopilot.mjs verify`)

```text
$ DOLPHIN_HISTORY_REPO=/home/kai-tran/Dev/SoHocVu node scripts/autopilot.mjs verify
ok install (0s)
ok typecheck (2s)
ok test (73s)        # 165/165 server tests (14 files) + 5/5 web tests + 20/20 Python tests (gồm SoHocVu history)
ok build (1s)
ok compose (59s)     # 9/9 bài test Docker Compose + Nginx + SQLite thật
ok simulation (31s)  # 5/5 tiêu chí E2E hai agent giả trên Docker Compose + git daemon thật
GATE: PASS
```

### 3.2. Đối chiếu Thực tế Trước & Sau Bản vá trên Stack Docker Compose Thật

| Phép thử trên Stack Docker thật | Trước khi xử lý | Sau khi xử lý (`Ticket 19`) |
| :--- | :--- | :--- |
| `dolphin.py handoff` khi Reviewer sửa kèm `verification.md` + `server/app.py` (`H1`) | Thoát mã `0` (`APPROVED` — lọt kiểm tra) | Thoát mã **`3`** (`ERROR: a review round may not change: openspec/changes/.../verification.md, server/app.py`) |
| `POST /oauth/register` bằng `application/x-www-form-urlencoded` kèm `Origin: https://example.org` (`H4`) | `201 Created` (tạo client vào DB) | **`403 Forbidden`** `{"error":"invalid_request","error_description":"Cross-origin request is not allowed"}` |
| Gửi JSON hỏng `{broken` tới `POST /oauth/login` (`L2`) | `400` lộ thông báo V8 parser & `statusCode` | **`400`** `{"error":"invalid_request","error_description":"Malformed request payload or parameters"}` + `Cache-Control: no-store` |
| `POST /oauth/token` (`refresh_token`) bỏ trống `client_id` (`H5`) | `200 OK` (cấp token mới) | **`400 Bad Request`** `{"error":"invalid_grant","error_description":"client_id is required"}` |
| Một cửa sổ (`agentId`) gọi `dolphin_acquire` cho 2 change liên tiếp (`H2`) | Giữ đồng thời cả 2 lease (`BUILDING`) | Chỉ giữ **tối đa 1 lease**; change thứ 2 trả `claimed: false` (kể cả khi đua 2 tiến trình OS) |
| Đổi `projectId` qua `dolphin_register` khi đang giữ lease cũ (`H3`) | Lease ở project cũ bị khóa treo 120 phút | **Tự động nhả lease** ở project cũ ngay lập tức (`holderId = null`, ghi `LEASE_RELEASED`) |
| Header HTTP trên `/connect/login` & `/healthz` (`H6`) | Lộ `Server: nginx/1.30.9`; CSP chỉ có `frame-ancestors 'none'`; thiếu `nosniff`, `no-referrer` | `Server: nginx` (ẩn version); CSP đầy đủ `default-src 'self'; script-src 'self'; ...; frame-ancestors 'none'`; có `X-Content-Type-Options: nosniff` & `Referrer-Policy: no-referrer` trên cả web và API |
| Header phản hồi `POST /oauth/consent` (`H6`) | `Cache-Control=None`, `Set-Cookie=None` | `Cache-Control: no-store`, `Set-Cookie: dolphin_login_<reqId>=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0` |

### 3.3. Kết quả Kiểm thử Lại Giao diện Thực tế bằng Playwright

- **Desktop Chrome (`1440x900`, client chính thức `https://antigravity.google`):**
  - Cây tiếp cận chuẩn `heading "OpenDolphin" [level=1]` → `heading "Cho phép kết nối" [level=2]` → `heading "Cho Antigravity kết nối với vai trò Worker?" [level=3]`.
  - Hiển thị rõ `Địa chỉ nhận mã: https://antigravity.google`, không hiện cảnh báo loopback, nút bấm cao `44px`–`46px`, **0 lỗi hay cảnh báo trên Console** dưới CSP chặt.
- **Mobile WebKit (`iPhone 15`, `393px`, client cục bộ `http://localhost:18791`):**
  - Hiển thị huy hiệu `Reviewer` màu tím, `Địa chỉ nhận mã: http://localhost:18791` kèm hộp cảnh báo màu hổ phách: *"Lưu ý: Mã xác thực sẽ được gửi về cổng cục bộ (HTTP loopback) trên máy này. Chỉ cho phép nếu chính bạn vừa khởi tạo kết nối."*
  - Không tràn ngang trên màn hình `393px` (`main` rộng `393px`, vùng nội dung `329px`, nút bấm cao `46px`).

---

## 4. Các Lưu ý Còn Lại Dành cho Giai đoạn Tới (Không chặn hiện tại)

1. **Khi triển khai vận hành nhiều máy / nhiều dự án:** Nên đặt `PROJECT_POLICY=STRICT` trong `.env` thực tế và thêm dự án bằng `cli.js project:add` để chỉ các kho git được Owner duyệt mới tạo được phiên trên server.
2. **Khi triển khai sau Tailscale Serve + Nginx:** Lưu ý cả Tailscale Serve và Nginx đều nối thêm `X-Forwarded-For`; nếu nhiều người dùng khác nhau đi qua cùng một cổng Tailscale Serve, có thể nâng cấu hình `trust proxy` trong `apps/server/src/app.ts` lên `2` hop.
3. **Khi làm Phase 7 (Dashboard & TOTP):** Nhớ mã hóa đối xứng có xác thực (`AES-256-GCM`) cho cột `User.totpSecret` bằng khóa tách biệt với `JWT_SECRET` (theo đúng định hướng đã nêu tại `specs/04-AUTH-OAUTH21.md` mục 8).
