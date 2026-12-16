# 02 — Báo cáo Review Toàn bộ Mã nguồn, Bảo mật & Kiểm thử Thực tế

**Ngày thực hiện:** 2026-12-16  
**Phạm vi:** Toàn bộ kho mã nguồn `OpenDolphin` (`apps/server`, `apps/web`, `scripts/dolphin`, `docker-compose.yml`, `Dockerfile`, `nginx.conf`, `prisma/`, `tests/`) đối chiếu với đặc tả `specs/00`–`09`, các ticket `01`–`18` và bộ tiêu chuẩn trong [`01-SECURITY-STANDARDS.md`](01-SECURITY-STANDARDS.md).  
**Trạng thái xử lý:** **ĐÃ KHẮC PHỤC & KIỂM ĐỊNH XONG (`GATE: PASS`)** — Toàn bộ các phát hiện `F01`–`F16` dưới đây đã được tự động đề xuất qua ticket [`specs/tickets/19-security-and-quality-hardening.md`](../tickets/19-security-and-quality-hardening.md), triển khai bản vá, bổ sung test hồi quy và kiểm chứng lại bằng Docker Compose + Playwright. Xem báo cáo chi tiết kết quả xử lý tại **[`03-REMEDIATION-REPORT.md`](03-REMEDIATION-REPORT.md)**.

---

## 1. Tổng quan Đánh giá & Điểm mạnh Kiến trúc

Nhìn chung, nền tảng mã nguồn hiện tại (hoàn thành các ticket `01`–`07` và `09`–`15`) có chất lượng thiết kế rất tốt, bám sát đặc tả, không dùng `any`/`@ts-ignore`, và đã chủ động giải quyết nhiều bài toán bảo mật khó:

- **Mật mã học & Lưu trữ bí mật chuẩn mực (`S5`, `A04:2025`):**
  - Mật khẩu quản trị băm bằng `argon2id` (`apps/server/src/cli.ts:102`); có sẵn `dummyHash` `argon2id` thật được tính trước lúc khởi động (`apps/server/src/auth/oauth.service.ts:133, 294`) để giữ thời gian phản hồi đồng đều khi sai username, tuân thủ đúng bài học `L3`.
  - Mọi authorization code, cookie phiên đăng nhập, refresh token và vé chờ (`dt_`) đều sinh từ 32 byte ngẫu nhiên mật mã (`randomBytes(32)`), chỉ lưu giá trị băm `sha256` trong SQLite và dùng `timingSafeEqual` khi đối chiếu (`oauth.service.ts:67-71`, `code-exchange.ts:58`).
  - Chuẩn hóa URL repo (`apps/server/src/projects/normalize-repo-url.ts:29-66`) loại bỏ hoàn toàn user/password/PAT trước khi lưu hoặc ghi log.
- **Bảo mật giao thức OAuth 2.1 & Phân tách vai trò MCP (`D1`, `MCP01`, `MCP02`):**
  - Hai endpoint `/worker/mcp` và `/reviewer/mcp` tách riêng `resource`, `aud` và `scope` (`apps/server/src/app.module.ts:19-35`); có tham số `iss` chống Mix-up Attack theo RFC 9207 (`oauth.service.ts:173, 395, 510`).
  - Thu hồi authorization code nguyên tử bằng `deleteMany` trước khi kiểm tra PKCE (`code-exchange.ts:46-60`), đảm bảo mã chỉ dùng được đúng 1 lần ngay cả khi bị gọi song song từ nhiều tiến trình hoặc sai PKCE.
  - Thu hồi grant (`revokedAt`) có hiệu lực ngay ở request MCP kế tiếp và đánh bật tiến trình `dolphin.py wait` với mã thoát `4` trong tối đa 30 giây (`turn.service.ts:158-161`).
- **Xử lý đồng thời trên SQLite & Hạ tầng (`S3`, `S4`, `S7`, `S8`):**
  - Mọi thao tác ghi `ChangeSession` đều áp dụng khóa lạc quan `version` kèm tối đa 20 lần thử lại và được kiểm chứng bằng tiến trình con thực sự (`apps/server/test/helpers/multi-process.ts`).
  - Kiểm chứng thực tế trên `@prisma/adapter-better-sqlite3` 7.10.1 xác nhận `PRAGMA foreign_keys = 1` đã được bật mặc định trên kết nối Prisma và `PRAGMA journal_mode = WAL` được kích hoạt trong `PrismaService.onModuleInit()`.
  - `NotificationSender` (`notification-sender.ts:36-50, 139`) đặt `AbortSignal.timeout(5000)` và lọc sạch thông báo lỗi qua `safeErrorLabel` để không bao giờ rò rỉ `NOTIFY_URL` hay `NOTIFY_TELEGRAM_TOKEN` vào log.
  - Container `server` chạy bằng user `node`, không cài `git` hay `openssh`; `dolphin.py wait` chặn chuyển hướng HTTP qua `NoRedirect` (`dolphin.py:143-145`) để không lộ vé chờ sang máy chủ khác.

Bên cạnh các điểm mạnh trên, quá trình review mã nguồn sâu và kiểm thử thực nghiệm trên stack thật đã phát hiện **16 vấn đề** (gồm **4 mức Cao**, **7 mức Trung bình**, **5 mức Thấp / Cải thiện chất lượng**), trong đó **6 giả thuyết lỗi tinh vi (`H1`–`H6`) đã được kiểm chứng thực tế (`Confirmed`)**.

---

## 2. Kết quả Chạy thử Thực tế & Kiểm thử với Playwright

### 2.1. Kiểm tra tự động toàn bộ dự án & Lịch sử Git thật

Tất cả các bộ kiểm thử có sẵn và kiểm thử tích hợp Docker thực tế đều được chạy lại từ đầu và đạt 100%:

| Bước kiểm tra | Lệnh thực thi | Kết quả thực tế |
| :--- | :--- | :--- |
| Kiểm tra kiểu tĩnh toàn monorepo | `pnpm typecheck` | **ĐẠT** (`@opendolphin/server` & `@opendolphin/web`, 0 lỗi) |
| Unit & Multi-process Integration Tests | `pnpm test` | **ĐẠT** — `157/157` test server (13 file), `4/4` test web |
| Kiểm thử `dolphin.py` + Replay lịch sử thật `SoHocVu` | `DOLPHIN_HISTORY_REPO=/home/kai-tran/Dev/SoHocVu python3 -m unittest discover -s scripts/dolphin -p "test_*.py"` | **ĐẠT** — `18/18` test (0 skipped; replay toàn bộ lịch sử commit bàn giao của `SoHocVu` khớp 100% sự kiện) |
| Đóng gói sản phẩm | `pnpm build` | **ĐẠT** (`tsc` server + `vite build` web) |
| Kiểm thử hạ tầng Docker Compose thật | `pnpm test:compose` | **ĐẠT** — `9/9` bài test (2 container `healthy`, quyền `node`, không `git`/`ssh`, migration, `db:backup`, fail-fast env, DNS re-resolve khi đổi IP container, `SIGTERM` tắt sạch dưới 8 giây) |
| Mô phỏng trọn vòng đời Change đa tiến trình | `pnpm simulate:change` | **ĐẠT** — `5/5` tiêu chí (luồng đầy đủ đánh thức `dolphin.py wait`, Worker restart giữa round không `drift`, Worker chết sau khi push vẫn giao lượt cho Reviewer, SHA thiếu trên `origin` chuyển `BLOCKED`, lịch sử đầy đủ đúng thứ tự) |

### 2.2. Kiểm chứng thực nghiệm 6 giả thuyết bảo mật & bất biến (`H1`–`H6`)

Các giả thuyết rủi ro phát hiện khi đọc code đã được kiểm nghiệm bằng kiểm thử chức năng an toàn trên kho git tạm và stack Docker Compose QA cô lập (`port 18790`, đã dọn sạch hoàn toàn sau khi kiểm tra):

| Mã | Giả thuyết kiểm chứng | Phương pháp kiểm tra an toàn | Kết quả thực nghiệm |
| :--- | :--- | :--- | :--- |
| **`H1`** | `outside_reviewer_scope` trong `dolphin.py:136` bị vượt qua nếu commit của Reviewer sửa cả `verification.md` lẫn mã nguồn sản phẩm | Tạo repo git tạm theo mẫu `test_dolphin.py`; Reviewer commit sửa đồng thời `review.md`, `verification.md` và `app.py`, sau đó chạy `dolphin.py handoff` | **XÁC NHẬN (`CONFIRMED`)** — Lệnh thoát với mã `0` (`APPROVED`) thay vì mã `3`! Xem chi tiết tại **`F01`**. |
| **`H2`** | Một cửa sổ (`AgentInstance`) có thể chiếm giữ đồng thời nhiều change khác nhau, trái với bất biến tại `specs/01-ARCHITECTURE-AND-FSM.md:49` | Cùng một `agentId` gọi `dolphin_acquire` cho `change-a` rồi gọi tiếp cho `change-b` trên stack QA | **XÁC NHẬN (`CONFIRMED`)** — Cả `change-a` và `change-b` đều chuyển sang `BUILDING` với cùng `holder.agentId`. Xem **`F05`**. |
| **`H3`** | Khi `AgentInstance` đổi sang project khác qua `dolphin_register`, lease cũ ở project trước không được nhả mà còn tiếp tục được gia hạn ngầm | Cùng `agentId` đang giữ lease ở `proj-a` gọi `dolphin_register` sang `proj-b`, sau đó kiểm tra lại trạng thái `proj-a` | **XÁC NHẬN (`CONFIRMED`)** — Các phiên ở `proj-a` vẫn bị khóa bởi `agentId` cũ suốt 120 phút (và được gia hạn mỗi khi agent gọi tool ở `proj-b`). Xem **`F05`**. |
| **`H4`** | Các endpoint OAuth chấp nhận body `application/x-www-form-urlencoded` xuyên nguồn (`cross-origin`) mà không kiểm tra `Origin` / `Sec-Fetch-Site` | Gửi 1 request hợp lệ `Content-Type: application/x-www-form-urlencoded` kèm `Origin: https://example.org` tới `POST /oauth/register` | **XÁC NHẬN (`CONFIRMED`)** — Server trả `201 Created` và tạo mới `OAuthClient` trong DB (do Express `qs` parse `redirect_uris[0]=...` thành mảng). Xem **`F02`**. |
| **`H5`** | `POST /oauth/token` (`grant_type=refresh_token`) cho phép bỏ qua kiểm tra ràng buộc `client_id` khi tham số `client_id` bị lược bỏ | Đổi 1 refresh token hợp lệ trên stack QA nhưng không gửi kèm trường `client_id` | **XÁC NHẬN (`CONFIRMED`)** — Server trả `200 OK` và cấp cặp token mới mà không kiểm tra `client_id`. Xem **`F04`**. |
| **`H6`** | Thiếu các HTTP Security Headers quan trọng trên Nginx/OAuth, lộ phiên bản Nginx và lỗi parse JSON lệch cấu trúc lỗi OAuth (`L2`) | Kiểm tra header `curl -sI` trên `/connect/login`, `/.well-known/...`, header của `/oauth/consent` và phản hồi khi gửi JSON sai cú pháp vào `/oauth/login` | **XÁC NHẬN (`CONFIRMED`)** — Lộ `Server: nginx/1.30.9`; `/oauth/consent` trả `Cache-Control=None` và không xóa cookie đăng nhập; JSON lỗi cú pháp trả `{ statusCode: 400, error: "Bad Request" }` thay vì `{ error: "invalid_request" }`. Xem **`F06`, `F07`, `F13`**. |

### 2.3. Kiểm thử Giao diện Thực tế Đa thiết bị bằng Playwright (`S11`–`S12`)

Đã chạy kiểm thử trình duyệt thật qua cả hai MCP server **`playwright` (Desktop Chrome `1440x900`)** và **`playwright-iphone` (Mobile WebKit `iPhone 15`, chiều rộng `393px`)** trên stack Docker Compose thật:

1. **Luồng `Worker` trên Desktop Chrome (`1440x900`):**
   - Mở `/oauth/authorize?...&resource=.../worker/mcp` → chuyển hướng `302` chính xác sang `/connect/login?req_id=...`.
   - Hiển thị đúng tiếng Việt ("Đăng nhập", huy hiệu `Worker` màu xanh dương, "Tên đăng nhập", "Mật khẩu", nút "Tiếp tục").
   - Nhập sai mật khẩu → hiển thị rõ hộp cảnh báo `role="alert"` *"Sai mật khẩu hoặc tên đăng nhập."*, không rò rỉ tài khoản có tồn tại hay không.
   - Nhập đúng mật khẩu → chuyển sang `/connect/consent?req_id=...`, hiển thị câu hỏi *"Cho **Antigravity** kết nối với vai trò **Worker**?"*, huy hiệu lớn `Worker` xanh dương, địa chỉ nhận mã, nút **"Cho phép"** và **"Từ chối"**.
   - Bấm **"Cho phép"** → chuyển hướng về `redirect_uri` kèm đầy đủ `code`, `state=pw-worker` và `iss=http://localhost:18790`.
2. **Luồng `Reviewer` trên Mobile WebKit (`iPhone 15`, `393px`):**
   - Mở `/oauth/authorize?...&resource=.../reviewer/mcp` → hiển thị huy hiệu `Reviewer` màu tím tách biệt rõ ràng với `Worker`.
   - Kiểm tra hộp tọa độ (`bounding boxes`): trên chiều rộng `393px`, toàn bộ phần tử (`main` rộng `393px`, vùng nội dung `329px`, hai nút "Cho phép" `158x42` và "Từ chối" `160x42`) cân đối, không bị tràn ngang hay cắt chữ.
   - Bấm **"Từ chối"** → chuyển hướng về `redirect_uri` với `error=access_denied`, `state=pw-reviewer`, `iss=...` và xóa dòng `OAuthRequest`.
   - Truy cập `/connect/login` khi thiếu/hết hạn `req_id` → ẩn form đăng nhập và hiện thông báo rõ ràng *"Yêu cầu đã hết hạn sau 10 phút. Hãy kết nối lại từ Antigravity."*
   - Kiểm tra `browser_console_messages` trên cả hai thiết bị: **0 lỗi JavaScript runtime**.

---

## 3. Danh sách Phát hiện Chi tiết (Code & Security Findings)

### Nhóm A — Mức độ Cao (Cần ưu tiên khắc phục trước khi vận hành thực tế)

#### `F01` [Cao / Toàn vẹn quy trình] `dolphin.py handoff` bị vượt qua kiểm tra phạm vi file của Reviewer nếu `verification.md` cũng bị sửa (`H1` Confirmed)
- **Vị trí:** `scripts/dolphin/dolphin.py:132-140`
- **Tiêu chuẩn liên quan:** `OWASP A08:2025 (Software or Data Integrity Failures)`, `MCP06`, Quy tắc phân vai của `OpenSpec-Workflow-Kit` (`AGENTS.block.md:17`, `specs/08-KIT-INTEGRATION-AND-SKILLS.md:23`).
- **Phân tích nguyên nhân:**
  ```python
  def outside_reviewer_scope(ref: str, name: str, base_ref: str) -> list[str]:
      base = f"openspec/changes/{name}/"
      since = git("log", "-1", "--format=%H", ref, "--", f"{base}verification.md")
      out = git("log", "--no-merges", "--format=", "--name-only", "-z", ref, f"^{since}", f"^{base_ref}")
  ```
  Hàm `outside_reviewer_scope` giả định commit gần nhất chạm vào `verification.md` luôn là commit bàn giao của Coder. Tuy nhiên:
  1. Nếu Reviewer (do nhầm lẫn hoặc bị prompt injection) chỉnh sửa luôn `verification.md` trong cùng commit với `review.md` và file mã nguồn bất kỳ (ví dụ `apps/server/...`), thì `since` chính bằng `ref`. Khi đó phạm vi `ref ^ref` rỗng hoàn toàn, `outside_reviewer_scope` trả về `[]`, và `dolphin.py handoff` cho phép bàn giao `APPROVED` với mã thoát `0` dù cả `verification.md` lẫn code sản phẩm đã bị sửa!
  2. Tương tự, việc dùng `git log --no-merges` bỏ qua các thay đổi nằm trực tiếp trong merge commit ("evil merge").
- **Đề xuất khắc phục:**
  - Cho phép truyền `--since-sha <expectedSha>` (hoặc xác định mốc bàn giao của Coder từ commit thêm `## Round <rev>` vào `verification.md` mà không chứa thay đổi `## Round <rev>` của `review.md`), kết hợp dùng `git diff --name-only -z <coder_sha>..<ref>` (hoặc kiểm tra mọi commit sau commit bàn giao hợp lệ cuối cùng của Coder) và cấm tuyệt đối Reviewer chạm vào `verification.md`.

---

#### `F02` [Cao / Bảo mật Web & Localhost] Rủi ro Cross-Origin Drive-By Request / CSRF trên `localhost:8787` và các endpoint `/oauth/*` (`H4` Confirmed)
- **Vị trí:** `apps/server/src/app.ts:6-11`, `apps/server/src/auth/oauth.controller.ts:26-73`
- **Tiêu chuẩn liên quan:** `OpenSpec S5 (CSRF, CORS & Abuse limits)`, `OWASP A01:2025 (Broken Access Control)`, `OWASP A02:2025`.
- **Phân tích & Kịch bản rủi ro:**
  - Mặc định `@nestjs/platform-express` bật sẵn `bodyParser.urlencoded({ extended: true })` (dùng thư viện `qs`) cho toàn bộ ứng dụng và không kiểm tra header `Origin` / `Sec-Fetch-Site`.
  - Vì `OpenDolphin` thường chạy tại `http://localhost:8787` trên máy lập trình viên (hoặc trong mạng Tailscale), khi lập trình viên mở trình duyệt truy cập một trang web bất kỳ bên ngoài, trang web đó có thể gửi request `POST` chế độ `no-cors` với `Content-Type: application/x-www-form-urlencoded` (thuộc nhóm CORS-safelisted simple request, **trình duyệt không gửi preflight `OPTIONS`**) thẳng tới `http://localhost:8787`:
    1. `POST /oauth/register`: chuỗi form `redirect_uris[0]=http://localhost:19999/cb` được `qs` biến thành mảng hợp lệ, tạo hàng loạt `OAuthClient` rác trong SQLite (đã xác nhận trả `201 Created` trong `H4`).
    2. `POST /oauth/login`: gửi 5 request sai mật khẩu cho `username=admin` sẽ kích hoạt khóa tài khoản `admin` trong 15 phút (Denial of Service chống lại Owner).
    3. `POST /oauth/revoke`: gọi thu hồi nếu biết token hoặc làm nhiễu hệ thống.
- **Đề xuất khắc phục:**
  - Bắt buộc `Content-Type: application/json` cho `/oauth/register`, `/oauth/login` và `/oauth/consent` (trình duyệt luôn bắt buộc CORS preflight cho `application/json`, và vì server không bật `Access-Control-Allow-Origin`, trình duyệt sẽ chặn ngay trước khi gửi `POST`).
  - Thêm một Guard/Middleware nhẹ cho toàn bộ `/oauth/*`: nếu request có gửi header `Origin` hoặc `Sec-Fetch-Site: cross-site`, chỉ cho phép `Origin === env.PUBLIC_BASE_URL` trên các route trình duyệt (`/oauth/login`, `/oauth/consent`, `/oauth/request/:reqId`), từ chối `403` với mọi `Origin` lạ. (Các CLI/desktop MCP client như Antigravity gọi `/oauth/register`, `/oauth/token`, `/oauth/revoke` từ Node/Go/Python không gửi header `Origin` nên vẫn hoạt động bình thường 100%).

---

#### `F03` [Cao / Chống lạm dụng & Tài nguyên] Thiếu Rate Limit và giới hạn kích thước/số lượng trên `/oauth/register`, `/oauth/authorize`, mật khẩu Argon2 và bộ nhớ `LoginThrottleService`
- **Vị trí:**
  - `apps/server/src/auth/oauth.service.ts:31-40, 178-253, 286, 294`
  - `apps/server/src/auth/login-throttle.service.ts:9, 26-38`
  - `apps/server/src/app.ts:8` & `apps/web/nginx.conf:1-4, 20-21`
- **Tiêu chuẩn liên quan:** `OpenSpec S1, S5, S8, L9, L11, AP4, AP9`, `OWASP A06:2025`, `OWASP A07:2025`, `API4:2023 (Unrestricted Resource Consumption)`.
- **Phân tích các điểm hở:**
  1. **DCR không giới hạn (`oauth.service.ts:32, 178`):** `POST /oauth/register` không yêu cầu xác thực, không có rate limit theo IP, `client_name` không giới hạn độ dài tối đa (cho phép chuỗi gần 100 KB mỗi dòng) và bảng `OAuthClient` không bao giờ hết hạn, có thể bị làm đầy ổ đĩa `/data/opendolphin.db`. Tương tự, `GET /oauth/authorize` tạo dòng `OAuthRequest` không có rate limit, không giới hạn độ dài `state`/`code_challenge`, và chỉ dọn rác mỗi 24 giờ (`CLEANUP_INTERVAL_MS`).
  2. **Không giới hạn độ dài tối đa `password` đưa vào `argon2.verify` (`oauth.service.ts:39, 286, 294`):** `loginSchema` chỉ kiểm `z.string().min(1)` mà không đặt `.max(256)` cho `password` hay `.max(100)` cho `username`, `reqId`. Gửi mật khẩu dài hàng chục KB buộc `argon2id` băm khối dữ liệu lớn gây tốn CPU/RAM, đồng thời lệch quy tắc với `cli.ts:101` (`L9`).
  3. **Rò rỉ bộ nhớ `Map` trong `LoginThrottleService` (`login-throttle.service.ts:9`):** Mỗi lần đăng nhập sai với một `username` ngẫu nhiên sẽ lưu key `user:<random>` vào `this.failures` mãi mãi (chỉ được xóa khi chính key đó được gọi lại sau 15 phút), vi phạm `S8` (bộ đệm RAM không chặn trên).
  4. **Sai lệch IP thật khi chạy sau Tailscale Serve + Docker Nginx (`app.ts:8`, `nginx.conf:1-4, 20`):**
     - `app.set('trust proxy', 1)` chỉ tin 1 hop (Nginx). Khi chạy chế độ nhiều máy qua `tailscale serve --bg 8787` (`specs/07-DOCKER-COMPOSE-AND-INFRA.md:146`), luồng đi qua 2 lớp proxy (`Tailscale Serve` → `Nginx` → `NestJS`), khiến `@Ip()` của mọi máy khách đều bị gom chung thành một IP bridge/loopback duy nhất — chỉ 1 người gõ sai 5 lần sẽ khóa IP của tất cả người dùng khác.
     - Ngoài ra `map $http_x_forwarded_proto $proxy_proto` trong `nginx.conf:1-4` tin tưởng mù quáng header `X-Forwarded-Proto` do client tự gửi lên khi truy cập trực tiếp cổng Nginx.
  5. **Khóa tài khoản toàn cục `user:admin`:** Bất kỳ ai gọi được `/oauth/register` + `/oauth/authorize` + 5 lần `/oauth/login` sai đều khóa tài khoản `admin` của Owner trong 15 phút từ mọi IP.
- **Đề xuất khắc phục:**
  - Đặt giới hạn chặt trong Zod: `client_name: z.string().trim().max(100)` (loại bỏ ký tự điều khiển), `redirect_uris` mỗi phần tử `.max(500)`, `username: z.string().trim().min(1).max(100)`, `password: z.string().min(1).max(256)`, `reqId: z.string().min(1).max(64)`, `state: z.string().max(500)`, `code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/)`, `code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/)`.
  - Áp dụng rate limit theo IP cho `POST /oauth/register` (ví dụ tối đa 10 client / 15 phút / IP) và `GET /oauth/authorize` (ví dụ 30 yêu cầu / 15 phút / IP); rút chu kỳ `CLEANUP_INTERVAL_MS` từ 24 giờ xuống 15–30 phút và dọn các `OAuthClient` mồ côi không có grant/request sau 7 ngày.
  - Giới hạn số lượng key tối đa trong `LoginThrottleService` (ví dụ `MAX_KEYS = 5_000` kèm dọn định kỳ các mảng hết hạn) và ưu tiên khóa theo cặp `(username, ip)` + giới hạn toàn cục cao hơn cho `username` để tránh kẻ lạ khóa cứng Owner.
  - Cho phép cấu hình số hop proxy tin cậy (`TRUST_PROXY_HOPS`, mặc định `1`, đặt `2` khi đứng sau Tailscale Serve / Reverse Proxy ngoài).

---

#### `F04` [Cao / OAuth 2.1] Bỏ sót kiểm tra `client_id` bắt buộc khi làm mới Refresh Token và chưa giới hạn số token con trong cửa sổ 30 giây (`H5` Confirmed)
- **Vị trí:** `apps/server/src/auth/oauth.service.ts:410-429, 469-475`, `apps/server/src/auth/refresh-token.ts:65-67, 97-105`
- **Tiêu chuẩn liên quan:** `OAuth 2.1 Section 4.3.1`, `RFC 9700`, `RFC 7009`, `OpenSpec S5, S8`, `OWASP A07:2025`.
- **Phân tích nguyên nhân:**
  1. Trong `refresh-token.ts:65`:
     ```ts
     if (clientId !== undefined && clientId !== existing.grant.clientId) {
       return { ok: false, description: 'Invalid client' };
     }
     ```
     Khi bên gọi không gửi trường `client_id`, `clientId` là `undefined` nên điều kiện kiểm tra bị bỏ qua hoàn toàn (đã xác nhận trả `200 OK` trong `H5`), và thậm chí ở nhánh xoay song song (`refresh-token.ts:90-113`) cũng không kiểm tra lại `clientId`. Theo chuẩn OAuth 2.1 cho Public Client (`token_endpoint_auth_method: 'none'`), `client_id` là bắt buộc khi dùng `refresh_token` để gắn kết token với đúng định danh client đã đăng ký.
  2. Trong cửa sổ 30 giây kể từ lúc `rotatedAt` được đặt (`REFRESH_REUSE_WINDOW_MS = 30_000`), mọi request gửi lại refresh token cũ đều sinh thêm một dòng `RefreshToken` con mới vào SQLite mà không có trần số lượng (có thể bị nhân bản hàng trăm token hợp lệ hạn 30 ngày trong vòng 30 giây).
  3. `POST /oauth/revoke` (`oauth.service.ts:410-429`) không kiểm tra `client_id` (nếu được gửi kèm) và thiếu header `Cache-Control: no-store`.
- **Đề xuất khắc phục:**
  - Yêu cầu bắt buộc `client_id` phải có mặt và khớp tuyệt đối với `existing.grant.clientId` trong `refreshTokenGrant` (hoặc kiểm tra chặt khi client là public client theo RFC 6749/OAuth 2.1).
  - Giới hạn số token con tối đa được cấp từ một refresh token đã xoay trong cửa sổ 30 giây (ví dụ tối đa 3–5 token con cho trường hợp 2–3 cửa sổ Antigravity cùng đọc chung một file token; vượt ngưỡng thì từ chối hoặc thu hồi grant).
  - Thêm `Cache-Control: no-store` cho `/oauth/revoke` và đối chiếu `client_id` nếu request có truyền `client_id`.

---

### Nhóm B — Mức độ Trung bình (Bảo mật chiều sâu, Bất biến FSM & Ranh giới Prompt Injection)

#### `F05` [Trung bình / Bất biến FSM] Một cửa sổ (`AgentInstance`) có thể giữ nhiều lease cùng lúc và bỏ rơi/gia hạn ngầm lease cũ khi đổi Project (`H2` & `H3` Confirmed)
- **Vị trí:**
  - `apps/server/src/coordinator/session-claims.ts:60-148, 150-258`
  - `apps/server/src/mcp/common/common-tools.service.ts:169-174`
  - `apps/server/src/coordinator/session.service.ts:212-241`
- **Tiêu chuẩn liên quan:** `specs/01-ARCHITECTURE-AND-FSM.md:49` (*"Một cửa sổ chỉ giữ một change tại một thời điểm, vì một checkout chỉ đứng ở một nhánh"*), `OpenSpec S3, AP2, DB2`, `OWASP A06:2025 (Insecure Design)`.
- **Phân tích:**
  - `acquireWorker` và `acquireReviewer` chưa kiểm tra xem `agent.id` hiện có đang nắm giữ lease còn hạn ở một `ChangeSession` khác hay không. Thử nghiệm `H2` chứng minh một `agentId` gọi `dolphin_acquire` lần lượt cho `change-a` và `change-b` sẽ khóa cả hai change cùng lúc.
  - Trong `common-tools.service.ts:169-174`, khi `agent.projectId !== project.id`, server cập nhật thẳng `agent.projectId = project.id` mà không nhả các lease mà `agent.id` đang giữ ở project cũ. Sau đó, mỗi lần agent gọi bất kỳ tool nào ở project mới, `renewLeasesForAgent(agent.id)` (`session.service.ts:214` truy vấn `where: { holderId: agentId }` không lọc `projectId`) lại tiếp tục gia hạn thêm 120 phút cho các lease bị bỏ quên ở project cũ (`H3`).
- **Đề xuất khắc phục:**
  - Trong `dolphin_register`, nếu `agent.projectId` cũ khác `project.id` mới, tự động nhả (`releaseChangeSession`) các phiên mà `agent.id` đang giữ ở project cũ trước khi chuyển project.
  - Trong `acquireWorker` và `acquireReviewer`, kiểm tra nếu `agent.id` đang giữ một lease còn hạn của một `changeName` khác thì từ chối nhận thêm (trả `claimed: false` hoặc yêu cầu `RELEASE` change đang giữ trước).

---

#### `F06` [Trung bình / Cấu hình Bảo mật HTTP] Thiếu CSP đầy đủ, thiếu Security Headers, lộ phiên bản Nginx và container `web` chạy quyền `root` (`H6` Confirmed)
- **Vị trí:** `apps/web/nginx.conf:13-33`, `apps/web/Dockerfile:10-12`
- **Tiêu chuẩn liên quan:** `OpenSpec S5`, `OWASP A02:2025 (Security Misconfiguration)`.
- **Phân tích (đã xác nhận qua `curl -sI` trên stack thật):**
  - Header phản hồi lộ rõ `Server: nginx/1.30.9` (thiếu `server_tokens off;`).
  - `location /` chỉ đặt `Content-Security-Policy: frame-ancestors 'none'`, chưa chặn nạp script/kết nối lạ (`default-src`, `script-src`, `connect-src`, `base-uri`, `form-action`), khiến trang đăng nhập và đồng ý OAuth thiếu lớp phòng thủ chiều sâu chống XSS.
  - Thiếu `Referrer-Policy: no-referrer`: URL `/connect/login?req_id=...` và `/connect/consent?req_id=...` chứa `req_id` trên thanh địa chỉ; thiếu `no-referrer` tạo nguy cơ rò rỉ `req_id` qua header `Referer`.
  - Thiếu `X-Content-Type-Options: nosniff` trên toàn bộ server block (bao gồm cả các route proxy `/oauth/*`, `/api/*`, `/.well-known/*`).
  - `apps/web/Dockerfile` dùng `nginx:stable-alpine` chạy tiến trình master dưới quyền `root` (khác với `apps/server/Dockerfile` đã hạ quyền xuống `USER node`).
- **Đề xuất khắc phục:**
  - Thêm vào cấp `server` trong `apps/web/nginx.conf`:
    - `server_tokens off;`
    - `add_header X-Content-Type-Options "nosniff" always;`
    - `add_header Referrer-Policy "no-referrer" always;`
    - Trên `location /`: `add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" always;`
  - Cân nhắc chuyển base image của `web` sang `nginxinc/nginx-unprivileged:stable-alpine` (đổi cổng container sang `8080` trong `docker-compose.yml` và healthcheck) để cả hai container đều chạy non-root.

---

#### `F07` [Trung bình / Bảo mật Phiên OAuth] `/oauth/consent` và `/oauth/login` thiếu `Cache-Control: no-store` và không xóa cookie đăng nhập sau khi dùng (`H6` Confirmed)
- **Vị trí:** `apps/server/src/auth/oauth.controller.ts:38-59`, `apps/server/src/auth/oauth.service.ts:314-316, 338-397`
- **Tiêu chuẩn liên quan:** `OAuth 2.1 / RFC 6749 / RFC 9700`, `OpenSpec S5`, `OWASP A04:2025`, `OWASP A07:2025`.
- **Phân tích:**
  - Phản hồi JSON của `POST /oauth/consent` chứa trực tiếp **authorization code** bên trong trường `redirectUrl` (`?code=...`), nhưng không gắn header `Cache-Control: no-store` (chỉ có `/oauth/token` và `/api/turn` có đặt header này). Tương tự `/oauth/request/:reqId` và `/oauth/login` cũng chưa đặt `Cache-Control: no-store`.
  - Cookie `dolphin_login_<reqId>` có `Max-Age=900` (15 phút) nhưng sau khi người dùng đã bấm **Cho phép** hoặc **Từ chối** tại `/oauth/consent`, server không gửi `Set-Cookie: dolphin_login_<reqId>=; Max-Age=0; ...` để thu hồi ngay cookie khỏi trình duyệt.
  - Khi `PUBLIC_BASE_URL` dùng `https://`, có thể dùng tiền tố `__Host-dolphin_login_<reqId>` (với `Path=/`) hoặc giữ `SameSite=Strict` (vì chuyển trang từ `/connect/login` sang `/connect/consent` là cùng origin nội bộ thông qua `window.location.assign`, `SameSite=Strict` hoạt động hoàn toàn bình thường và chống CSRF chặt hơn `SameSite=Lax`).
- **Đề xuất khắc phục:**
  - Đặt `Cache-Control: no-store` cho mọi phản hồi dưới `/oauth/*` (trừ metadata công khai nếu muốn).
  - Xóa ngay cookie `dolphin_login_<reqId>` (`Max-Age=0`) trong phản hồi của `POST /oauth/consent`, và đổi `SameSite=Lax` thành `SameSite=Strict`.

---

#### `F08` [Trung bình / Bảo mật MCP & Prompt Injection] Các trường chuỗi xuyên tác tử (`reportFile`, `hostname`, `workspace`, `newerCommits`) chưa siết chặt định dạng hoặc gắn nhãn `untrusted`
- **Vị trí:**
  - `apps/server/src/coordinator/git-state.ts:27`
  - `apps/server/src/mcp/common/common-tools.service.ts:21-28`
  - `apps/server/src/coordinator/session-view.ts:17, 27-28, 46`
  - `scripts/dolphin/dolphin.py:233-234`
  - `apps/server/src/cli.ts:192, 246`
- **Tiêu chuẩn liên quan:** `OWASP LLM01:2025`, `MCP03 / MCP06 (Indirect Prompt Injection)`, `OpenSpec AI/LLM Domain Standard`, `OpenSpec L6 & S5`.
- **Phân tích:**
  - Server đã làm rất tốt việc bọc `summary` và `blockReason` bằng `untrustedText()` (`{ untrusted: true, text }`). Tuy nhiên:
    1. `reportFile` (`git-state.ts:27`) chỉ kiểm `z.string().max(300)` mà không kiểm tra biểu thức chính quy đường dẫn hợp lệ của OpenSpec. Một agent bị xâm nhập gọi thẳng MCP tool có thể nhét chỉ dẫn Prompt Injection hoặc chuỗi `../../...` vào `reportFile`, và trường này được trả nguyên văn (không bọc `untrusted`) cho agent kế tiếp trong `dolphin_acquire` và `dolphin_status`.
    2. `hostname`, `workspace`, `baseBranch`, `mergeBranch` trong `dolphin_register` cho phép ký tự điều khiển / xuống dòng / chuỗi thoát ANSI (`\x1b[...]`). Khi quản trị viên chạy `cli.js session:list` hoặc `grant:list` (`cli.ts:192, 246`), các giá trị này cùng `client.name` được in thẳng ra terminal phân tách bằng `\t`, tạo nguy cơ chèn mã điều khiển terminal (ANSI Escape Injection) hoặc làm lệch cột hiển thị.
    3. `newerCommits` trong `dolphin.py:233-234` trả danh sách tiêu đề commit git trực tiếp vào JSON kết quả `acquire` mà chưa đánh dấu dữ liệu không tin cậy.
- **Đề xuất khắc phục:**
  - Giới hạn `reportFile` bằng regex chỉ chấp nhận rỗng `""` hoặc đường dẫn báo cáo chuẩn `^openspec/changes/(?:archive/\d{4}-\d{2}-\d{2}-)?[a-z0-9-]+/(?:proposal|verification|review|feedback)\.md$`.
  - Cấm ký tự điều khiển (`[\x00-\x1f\x7f]`) trên `client_name`, `hostname`, `workspace`, `baseBranch`, `mergeBranch`, và lọc bỏ ký tự điều khiển khi in bảng trên `cli.ts`.
  - Bọc hoặc ghi chú rõ `newerCommits` là dữ liệu không tin cậy trong đặc tả skill `dolphin-worker` / `dolphin-reviewer` (Ticket 16).

---

#### `F09` [Trung bình / Giao diện Ủy quyền OAuth] Màn hình Consent dễ bị giả mạo tên ứng dụng từ DCR và thiếu kiểm tra giao thức URL chuyển hướng ở Frontend
- **Vị trí:** `apps/server/src/auth/oauth.service.ts:330-335`, `apps/web/src/App.tsx:125-129, 231-235, 254-265`
- **Tiêu chuẩn liên quan:** `OpenSpec S5, UI1`, `OWASP A01:2025`, `OAuth 2.1 Security Considerations (Client Impersonation)`.
- **Phân tích:**
  1. Do `POST /oauth/register` là DCR công khai, bất kỳ tiến trình cục bộ nào cũng có thể đăng ký `client_name: "Antigravity"` với `redirect_uris: ["http://127.0.0.1:19999/callback"]`. Khi người dùng mở link, màn hình Consent hiện chữ đậm **"Cho Antigravity kết nối với vai trò Worker?"** và dòng nhỏ `Địa chỉ nhận mã: 127.0.0.1:19999` (chỉ hiện `host`, ẩn mất giao thức `http://` không mã hóa và đường dẫn), dễ khiến người dùng lầm tưởng là Antigravity chính thức (`https://antigravity.google`).
  2. Trong `apps/web/src/App.tsx:127` (`LoginPage`) và `233` (`ConsentPage`), client gọi thẳng `window.location.assign(redirectUrl)` từ phản hồi JSON mà không kiểm tra phòng thủ ở tầng giao diện: tại `LoginPage`, `redirectUrl` lẽ ra chỉ được phép là đường dẫn nội bộ `/connect/consent?req_id=...`; tại `ConsentPage`, cần xác minh URL có scheme `https:` hoặc `http:` hợp lệ (chặn tuyệt đối `javascript:` / `data:` trong mọi tình huống).
- **Đề xuất khắc phục:**
  - Hiển thị đầy đủ `origin` (`https://antigravity.google` so với `http://127.0.0.1:19999`) trên màn hình Consent và hiển thị cảnh báo nổi bật khi `redirectUri` là cổng loopback `http://localhost` / `http://127.0.0.1` khác với `OAUTH_ALLOWED_REDIRECTS` chính thức.
  - Kiểm tra `redirectUrl.startsWith('/connect/consent?')` tại `LoginPage` và kiểm tra `['https:', 'http:'].includes(new URL(redirectUrl).protocol)` tại `ConsentPage` trước khi gọi `window.location.assign`.

---

#### `F10` [Trung bình / Phân quyền Đa dự án] Chế độ mặc định `PROJECT_POLICY=AUTO_REGISTER` cho phép mọi Grant đọc/tạo/hủy phiên xuyên dự án
- **Vị trí:** `.env.example:12`, `docker-compose.yml:14`, `apps/server/src/mcp/common/common-tools.service.ts:116-139, 344-366`
- **Tiêu chuẩn liên quan:** `OpenSpec S5 (Deny-by-default AuthZ), AP1, AP5`, `OWASP A01:2025`, `API1:2023`, `MCP02`.
- **Phân tích:**
  - `OAuthGrant` hiện gắn với `role` (`WORKER` / `REVIEWER`) trên phạm vi toàn server chứ không gắn với một `Project` cụ thể.
  - Khi để mặc định `PROJECT_POLICY=AUTO_REGISTER`, một token MCP bất kỳ có thể gọi `dolphin_register` để tạo không giới hạn số dòng `Project` mới trong DB, hoặc đăng ký vào bất kỳ `repoUrl` nào khác trên cùng server để xem `dolphin_status` (kèm toàn bộ `history` không giới hạn phân trang — `AP5`), gọi `BLOCK`, hoặc (nếu là token `REVIEWER`) gọi `DROP` hủy change của project khác.
- **Đề xuất khắc phục:**
  - Khuyến nghị đặt `PROJECT_POLICY=STRICT` cho môi trường dùng chung nhiều máy/nhiều repo trong tài liệu vận hành (chỉ cho phép repo mà Owner đã khai báo qua `cli.js project:add`).
  - Bổ sung giới hạn số lượng bản ghi trả về (`take: 100` hoặc tham số `limit`) cho `dolphin_status` khi `history: true` (`apps/server/src/coordinator/session.service.ts:542-553`) để tuân thủ `S3` / `AP5`.

---

#### `F11` [Trung bình / Chuỗi cung ứng & Quy tắc dự án] `apps/server/Dockerfile` gọi `npx` lúc khởi động container production
- **Vị trí:** `apps/server/Dockerfile:19` (`CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/main.js"]`)
- **Tiêu chuẩn liên quan:** Quy tắc bắt buộc trong `AGENTS.md` (*"pnpm only, never npm, npx or yarn"*), `OpenSpec S9`, `OWASP A03:2025 (Software Supply Chain Failures)`.
- **Phân tích:**
  - Mặc dù đoạn mã này chép theo ví dụ trong `specs/07-DOCKER-COMPOSE-AND-INFRA.md:125`, việc gọi `npx` trong container production vừa vi phạm quy tắc `AGENTS.md`, vừa chậm hơn gọi trực tiếp binary nội bộ và tiềm ẩn rủi ro `npx` cố tải gói từ registry ngoài nếu đường dẫn binary bị lệch.
- **Đề xuất khắc phục:**
  - Đổi thành `./node_modules/.bin/prisma migrate deploy && exec node dist/main.js` (và cập nhật dòng tương ứng trong `specs/07-DOCKER-COMPOSE-AND-INFRA.md`).

---

### Nhóm C — Mức độ Thấp & Cải thiện Chất lượng Mã nguồn (`Should fix` / `Nit`)

#### `F12` [Thấp / Webhook & Gọi ngoài] `NotificationSender` retry cả lỗi `4xx` cố định, chưa có backoff + jitter và có thể gây ping `@everyone` trên Discord/Slack
- **Vị trí:** `apps/server/src/notifications/notification-sender.ts:28, 96-113, 135-168`
- **Tiêu chuẩn liên quan:** `OpenSpec S4 (Exponential backoff + jitter, transient failures only)`, `OpenSpec L6`, `OWASP A05:2025`.
- **Phân tích:**
  - Khi webhook trả mã `400`, `401`, `403` hoặc `404` (lỗi cấu hình vĩnh viễn, không phải lỗi mạng tạm thời), `NotificationSender` vẫn gửi lại đủ 3 lần với khoảng nghỉ cố định `200ms`.
  - Trường `reason` (văn bản không tin cậy từ agent khi gọi `BLOCK`, dài tới 1000 ký tự) được ghép thẳng vào `content` của Discord / `text` của Slack. Nếu `reason` chứa `@everyone` hoặc `<!channel>`, webhook sẽ kích hoạt thông báo hàng loạt ngoài ý muốn.
- **Đề xuất khắc phục:** Chỉ retry khi lỗi mạng, timeout, HTTP `429` hoặc `5xx` với giãn cách mũ kèm jitter (`200ms`, `500ms`, `1000ms`); thêm `allowed_mentions: { parse: [] }` vào payload JSON gửi tới Discord (`notification-sender.ts:101`).

#### `F13` [Thấp / Hợp đồng lỗi & Chuẩn hóa đầu vào] Lỗi framework `400`/`404` chưa đồng nhất envelope (`L2`), tham số `note` thừa trong `dolphin_heartbeat` (`L1`), và chưa đồng bộ validate giữa CLI/Python/Server (`L9`)
- **Vị trí:**
  - `apps/server/src/app.ts:6-11` (thiếu Exception Filter chuẩn hóa lỗi JSON hỏng / route không tồn tại под `/oauth/*` và `/api/*` — đã xác nhận qua kiểm tra `L2`).
  - `apps/server/src/mcp/common/common-tools.service.ts:51, 276-289`: `heartbeatSchema` khai báo `note: z.string().max(1000).optional()` nhưng hàm `heartbeat()` bỏ qua hoàn toàn tham số này (nếu không lưu và không dùng thì nên ghi nhận rõ hoặc lưu vào trường trạng thái tạm theo spec `05` mục 3, tránh để tùy chọn chết theo `AGENTS.md`).
  - `apps/server/src/cli.ts:98` & `oauth.service.ts:38`: `username` chưa được `.trim()` đồng nhất; `scripts/dolphin/dolphin.py:183-189` chưa kiểm tra sớm `args.name` theo `^[a-z0-9]+(-[a-z0-9]+)*$` trước khi gọi `git`.

#### `F14` [Thấp / Bảo mật File Sao lưu & TOTP tương lai] Quyền truy cập file `db:backup` và lưu ý mã hóa `totpSecret` ở Phase 7
- **Vị trí:** `apps/server/src/prisma/backup.ts:17-29`, `apps/server/prisma/schema.prisma:52`
- **Tiêu chuẩn liên quan:** `OpenSpec S5, DB7`, `OWASP A04:2025`.
- **Phân tích & Đề xuất:**
  - `backupDatabase` tạo thư mục `/data/backup` và file `.db` theo `umask` mặc định (`0755` / `0644`), cho phép mọi tiến trình đọc được file chứa `passwordHash` và các bản băm token. Nên đặt `mode: 0o700` cho thư mục `backupDir` và `chmodSync(destination, 0o600)` sau khi `VACUUM INTO` hoàn tất.
  - Cột `User.totpSecret` đã tạo sẵn cho Phase 7: khi triển khai TOTP cho Dashboard, tuyệt đối không lưu plaintext (khác với mật khẩu, TOTP không thể băm một chiều mà bắt buộc phải mã hóa đối xứng có xác thực như `AES-256-GCM` bằng khóa tách biệt trước khi ghi xuống SQLite).

#### `F15` [Thấp / Hiệu năng SQLite khi chờ lượt] Ghi `UPDATE` hai bảng trên mỗi chu kỳ long-poll `/api/turn`
- **Vị trí:** `apps/server/src/coordinator/turn.service.ts:85-96, 114`
- **Tiêu chuẩn liên quan:** `OpenSpec S8`.
- **Phân tích & Đề xuất:** Mỗi chu kỳ 50 giây của `dolphin.py wait` từ mỗi cửa sổ agent đều thực hiện 2 câu lệnh ghi SQLite (`agentInstance.update` và `oAuthGrant.update` cập nhật `lastSeenAt`). Với quy mô ~8 agent hiện tại hoàn toàn nhẹ nhàng, nhưng nếu mở rộng lên hàng chục cửa sổ chờ liên tục, chỉ cần cập nhật `lastSeenAt` khi giá trị cũ đã cách hiện tại trên 60 giây để giảm ~60% số giao dịch ghi nền trên SQLite.

#### `F16` [Nit / UI & Accessibility] Thứ bậc thẻ tiêu đề và chiều cao nút bấm trên Mobile Web
- **Vị trí:** `apps/web/src/App.tsx:181, 271, 279, 299`
- **Tiêu chuẩn liên quan:** `OpenSpec S1, UI5`.
- **Phân tích & Đề xuất:**
  - Tiêu đề thương hiệu `<p className="text-2xl font-semibold">OpenDolphin</p>` đang dùng thẻ `<p>` rồi nhảy thẳng vào `<h2>Đăng nhập</h2>` / `<h2>Cho phép kết nối</h2>`; nên đổi dòng tiêu đề chính thành `<h1>` để cây ngữ nghĩa màn hình đọc (`screen reader`) chuẩn xác.
  - Chiều cao nút bấm trên iPhone 15 đo qua Playwright là `40px`–`42px` (`py-2`); tăng nhẹ lên `py-2.5` (`44px`) sẽ đạt chuẩn vùng chạm tối ưu 44pt của iOS HIG.

---

## 4. Đánh giá Bộ Kiểm thử Hiện tại & Lộ trình Khắc phục Đề xuất

### 4.1. Đánh giá chất lượng Test Suite hiện có (`S6`, `L8`, `L10`, `L11`)
- **Điểm rất xuất sắc:** Không dùng `.only`/`.skip` (bài test thứ 18 của Python chỉ skip có điều kiện khi chưa trỏ biến môi trường tới repo `SoHocVu`, và khi trỏ vào đã chạy xanh 100%); không có test giả tạo chỉ kiểm tra mock; các bài toán tranh chấp (`claimAuthorizationCode`, `redeemRefreshToken`, `acquireChange`, `handoffChange`) đều được kiểm thử bằng **nhiều tiến trình Node thật** cùng ghi vào một file SQLite; có bài test đo thời gian thực tế chống dò username (`oauth-sign-in.test.ts:592`, tuân thủ `L3`) và bài test gửi 8 request sai mật khẩu đồng thời (`oauth-sign-in.test.ts:562`, tuân thủ `L11`).
- **Khoảng trống kiểm thử nên bổ sung khi vá lỗi:**
  1. Chưa có test Playwright tự động cho `apps/web` (hiện `apps/web/test/view-model.test.ts` mới kiểm tra các hàm thuần trong `view-model.ts`, chưa mount component `App.tsx` hay kiểm tra luồng trình duyệt).
  2. Chưa có test âm tính (negative test) trong `test_dolphin.py` cho trường hợp Reviewer cố sửa đồng thời `verification.md` + code (`F01`).
  3. Chưa có test từ chối refresh token thiếu `client_id` (`F04`), test chặn cross-origin form POST trên `/oauth/*` (`F02`), và test chặn một `AgentInstance` giữ 2 change cùng lúc (`F05`).

### 4.2. Thứ tự ưu tiên đề xuất

1. **Ưu tiên 1 — Vá ngay trước khi tích hợp vào Kit & chạy thật trên `SoHocVu` (trước Ticket 17–18):**
   - Vá **`F01`** trong `scripts/dolphin/dolphin.py` (chặn tuyệt đối Reviewer sửa `verification.md` hoặc vượt rào kiểm tra file).
   - Vá **`F02`**, **`F03`**, **`F04`**, **`F07`** trong `apps/server/src/auth/*` (chặn cross-origin `urlencoded` / kiểm tra `Origin`, thêm giới hạn độ dài Zod + rate limit DCR/Authorize + dọn bộ nhớ throttle, bắt buộc `client_id` khi refresh token, thêm `Cache-Control: no-store` và xóa cookie sau consent).
   - Vá **`F05`** trong `coordinator/session-claims.ts` & `common-tools.service.ts` (đảm bảo bất biến 1 cửa sổ chỉ giữ tối đa 1 lease và tự nhả lease cũ khi đổi project).
2. **Ưu tiên 2 — Gia cố hạ tầng & chiều sâu phòng thủ:**
   - Vá **`F06`** & **`F11`** (`nginx.conf` CSP đầy đủ, `nosniff`, `no-referrer`, `server_tokens off`, bỏ `npx` trong `apps/server/Dockerfile`).
   - Vá **`F08`**, **`F09`**, **`F10`** (regex cho `reportFile`, lọc ký tự điều khiển, hiển thị đầy đủ `origin` trên màn hình Consent + kiểm tra URL trước `window.location.assign`, giới hạn `history` trong `dolphin_status`).
3. **Ưu tiên 3 — Tinh chỉnh chất lượng & chuẩn bị cho Phase 7 (Dashboard):**
   - Thực hiện **`F12`–`F16`** (backoff + `allowed_mentions` cho webhook, Exception Filter chuẩn hóa lỗi `400`/`404`, quyền `0600` cho file `db:backup`, mã hóa `AES-256-GCM` cho `totpSecret` khi làm Dashboard).
