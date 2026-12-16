# 01 — Tiêu chuẩn Bảo mật và Chất lượng Kỹ thuật (OpenSpec-Workflow-Kit & OWASP)

> Tài liệu này tổng hợp đầy đủ các tiêu chuẩn bảo mật, toàn vẹn dữ liệu và chất lượng kỹ thuật từ **OpenSpec-Workflow-Kit** (`standards.md`, `lessons.md`, `openspec-setup-standards`, `openspec-review-spec`, `gate.py`) kết hợp với các bộ khung bảo mật quốc tế (**OWASP Top 10:2025 & 2021**, **OWASP API Security Top 10:2023**, **OWASP LLM & MCP Top 10**, và **OAuth 2.1 / RFC 9700**), được ánh xạ trực tiếp vào kiến trúc của **OpenDolphin**.

---

## 1. Tiêu chuẩn Bảo mật & Kỹ thuật từ OpenSpec-Workflow-Kit

Trong quy trình của `OpenSpec-Workflow-Kit`, mọi thay đổi từ khâu thiết kế (`Designer`), lập trình (`Coder`) tới kiểm duyệt (`Reviewer`) đều phải tuân thủ bộ chuẩn nền tảng `S1`–`S13`, bài học thực chiến `L1`–`L12`, danh mục kiểm tra đặc tả `RQ`/`BA`/`DB`/`AP`/`UI`/`CX` và kiểm tra vệ sinh tự động (`hygiene`) trong `gate.py`.

### 1.1. Chuẩn nền tảng `S1`–`S13` (`kit/openspec/standards.md`)

| Mã | Nhóm tiêu chuẩn | Yêu cầu cốt lõi liên quan đến bảo mật, độ tin cậy và an toàn hệ thống |
| :--- | :--- | :--- |
| **`S1`** | **UI/UX & Hợp đồng API** | • Mọi màn hình xử lý đủ các trạng thái `loading`, `empty`, `error` (kèm hướng dẫn khôi phục), `timeout`/`offline`; nút ghi dữ liệu phải khóa chống bấm đúp khi request đang chạy.<br>• Giao diện đạt chuẩn tiếp cận (nhãn `aria-label`/label rõ ràng, điều hướng bàn phím, kích thước vùng chạm đủ lớn, không tràn bố cục trên màn hình nhỏ).<br>• Mã trạng thái HTTP chuẩn xác; **mọi phản hồi lỗi** (kể cả lỗi `400`/`404`/`405`/`422`/`500` do framework sinh ra) đều dùng chung một cấu trúc JSON thống nhất, không trả HTML hay chuỗi tự do.<br>• **Một hợp đồng kiểm tra đầu vào duy nhất**: giới hạn kiểu, độ dài, miền giá trị, định dạng phải được quy định trong spec và áp dụng đồng nhất tại mọi điểm vào; client không bao giờ chặt hơn server. |
| **`S2`** | **Phân lớp & Kiểu dữ liệu** | • Tầng giao vận (Controller, CLI, View) mỏng: chỉ đọc/validate đầu vào, ủy quyền cho tầng domain/service, ánh xạ đầu ra.<br>• Không đoán mò API thư viện; không tự ý thêm trường, cờ hay endpoint ngoài spec.<br>• Strict TypeScript/type-safety: cấm `any`, `@ts-ignore`, ép kiểu không kiểm tra.<br>• Không để lại mã chết, `TODO` dở dang hoặc lệnh debug (`console.log`, `debugger`). |
| **`S3`** | **Cơ sở dữ liệu & Ngữ nghĩa dữ liệu** | • Ràng buộc toàn vẹn quan hệ bằng khóa ngoại (`FOREIGN KEY`) với quy tắc `ON DELETE` tường minh; đánh chỉ mục cho mọi khóa ngoại và cột truy vấn `WHERE`/`ORDER BY`; tránh truy vấn N+1.<br>• **Giao dịch & đồng thời**: bọc các bước ghi phụ thuộc nhau trong một transaction; bảo vệ bộ đếm, hạn mức và token dùng một lần bằng cập nhật nguyên tử có điều kiện (`atomic conditional UPDATE`), khóa lạc quan hoặc ràng buộc `UNIQUE`.<br>• Lưu và trao đổi thời gian ở dạng **UTC (ISO-8601)**; chuẩn hóa/cắt khoảng trắng (`trim`/normalize) các định danh như username, URL, mã code đồng nhất trước khi tra cứu và kiểm tra trùng.<br>• Phân trang hoặc đặt giới hạn trên cho mọi truy vấn danh sách (tránh `SELECT` không giới hạn). |
| **`S4`** | **Thiết kế hệ thống** | • **Cuộc gọi ra ngoài có bảo vệ**: mọi lời gọi qua mạng/tiến trình (webhook, API bên thứ ba, tiến trình con) bắt buộc đặt `timeout` kết nối và đọc; chỉ retry có giới hạn số lần với giãn cách mũ + jitter (`exponential backoff + jitter`) cho lỗi tạm thời và thao tác bất biến (`idempotent`).<br>• Chịu lỗi từng phần: luồng đổi trạng thái phải an toàn khi tiến trình sập giữa chừng sau khi DB đã commit nhưng thông báo ngoài chưa gửi.<br>• Một nguồn sự thật duy nhất cho trạng thái nhạy cảm (lượt đi, lease, thu hồi quyền). |
| **`S5`** | **Chuẩn Bảo mật Cốt lõi (Security Baseline)** | • **AuthN & AuthZ từ chối mặc định (Deny-by-default)**: kiểm tra xác thực và phân quyền trên server ở mọi route, hành động và truy vấn; gắn phạm vi truy vấn theo chủ thể sở hữu (`grantId`, `projectId`) để chống IDOR.<br>• **Chống Injection, Mass-Assignment & Escape đầu ra**: allowlist các trường DTO/schema trên server; chỉ dùng truy vấn tham số hóa (không nối chuỗi vào SQL, lệnh shell, đường dẫn file, template); escape dữ liệu không tin cậy trước khi đưa vào HTML, Markdown, thiết bị đầu cuối hoặc log.<br>• **Bí mật, Token & Mật mã học**: tuyệt đối không commit `.env`, khóa bí mật hay chứng chỉ; không lộ bí mật qua bundle web hoặc query URL; lưu phiên web bằng cookie `HttpOnly` + `Secure` + `SameSite`; dùng thư viện mật mã chuẩn (`argon2id`, `jose`, `crypto.timingSafeEqual`); giữ thông báo lỗi và **thời gian phản hồi không thể phân biệt** khi chống dò tài khoản.<br>• **Header bảo mật, CSRF, CORS & Chống lạm dụng**: bảo vệ các route thay đổi trạng thái trên trình duyệt khỏi CSRF; cấu hình CORS chặt; áp dụng **rate limit nguyên tử** cho đăng nhập, cấp mã và các endpoint tốn tài nguyên. |
| **`S6`** | **Chất lượng & Tính tất định của Kiểm thử** | • Kiểm thử phải khẳng định giá trị cụ thể từ spec (`literal values`), hợp đồng lỗi và cả hai phía của mọi giới hạn.<br>• **Chỉ mock ranh giới bên ngoài** (webhook ngoài, đồng hồ, ngẫu nhiên); không mock DB, validator hay bộ kiểm tra phân quyền khi có thể chạy trên SQLite thật.<br>• Không gọi mạng ngoài thật, không phụ thuộc thứ tự chạy test. |
| **`S7`** | **Xử lý lỗi & Quan sát hệ thống** | • **Không nuốt lỗi im lặng**: cấm khối `catch` rỗng.<br>• **An toàn ra ngoài, đầy đủ bên trong**: phản hồi ra ngoài chỉ chứa mã lỗi ổn định và thông điệp an toàn — tuyệt đối không lộ stack trace, lỗi SQL, đường dẫn nội bộ hay bí mật.<br>• **Tự động che giấu (Redaction)**: loại bỏ hoặc che mật khẩu, bearer token, cookie, khóa API, URL webhook bí mật khỏi mọi dòng log. |
| **`S8`** | **Hiệu năng & An toàn tài nguyên** | • **Giới hạn kích thước đầu vào, bộ nhớ & vòng lặp**: giới hạn kích thước body request, độ dài mảng/chuỗi, bộ đệm trong RAM (`Map`/queue) và số lần lặp tối đa.<br>• **Dọn dẹp tất định**: đóng mọi kết nối DB, file descriptor, timer, `EventEmitter` listener trong khối `finally` hoặc lifecycle shutdown.<br>• Không chạy tác vụ đồng bộ chặn event loop chính. |
| **`S9`** | **Cấu hình & Phụ thuộc** | • **Cấu hình fail-fast**: không hardcode URL, cổng hay khóa bí mật trong mã; mọi biến môi trường phải có mặt trong `.env.example` và kiểm tra nghiêm ngặt ngay khi khởi động.<br>• Kỷ luật phụ thuộc: chỉ cài gói được duyệt, khóa phiên bản bằng lockfile, kiểm soát script build (`allowBuilds`). |
| **`S10`–`S13`** | **Tương thích ngược & Bằng chứng thiết bị UI** | • Thay đổi schema/API theo hướng tương thích ngược; có cơ chế kiểm soát rủi ro.<br>• **Bằng chứng UI thực tế (`S11`–`S13`)**: mọi luồng giao diện người dùng (Web Desktop, Mobile Web) phải được chạy và xác minh thực tế trên trình duyệt/thiết bị qua Playwright thay vì chỉ kiểm tra unit test logic. |

---

### 1.2. Các bài học bảo mật & chất lượng bắt buộc `L1`–`L12` (`kit/project/openspec/lessons.md`)

1. **`L1` (Không thêm trường/tính năng ngoài spec):** Không để tham số thừa hoặc tính năng chưa đặc tả làm mở rộng bề mặt tấn công.
2. **`L2` (Kiểm thử lỗi do framework sinh ra):** Phải kiểm thử cả các lỗi `400` (JSON hỏng), `404` (sai đường dẫn), `405` (sai phương thức), `422`, `500` để chắc chắn framework không trả HTML hoặc cấu trúc JSON lệch chuẩn làm hỏng client.
3. **`L3` (Chứng minh bản vá bảo mật bằng phép đo thực tế):** Ví dụ chống dò username qua thời gian phản hồi (`timing attack`) phải băm mật khẩu giả bằng hash `argon2id` hợp lệ có cùng chi phí tính toán với hash thật và đo thời gian thực tế, không chỉ nhận định bằng lời.
4. **`L4` (Tra cứu đúng tài liệu phiên bản đã khóa):** Không suy đoán hành vi bảo mật của thư viện (ví dụ Express `trust proxy`, `bodyParser.urlencoded`, SQLite `PRAGMA`, `jose`).
5. **`L6` (Escape mọi chuỗi đến từ dữ liệu):** Dữ liệu từ người dùng, agent khác hoặc phản hồi lỗi phải được escape hoặc đóng gói an toàn trước khi kết xuất ra HTML, Markdown, thông báo webhook hoặc terminal.
6. **`L8` (Kiểm thử giá trị cố định theo spec):** Các hằng số bảo mật trong spec (thời hạn token, ngưỡng khóa 5 lần / 15 phút, cửa sổ xoay refresh token 30 giây, mã lỗi OAuth) phải được test bằng giá trị cụ thể.
7. **`L9` (Đồng nhất luật kiểm tra đầu vào tại mọi cửa ngõ):** Cùng một dữ liệu (ví dụ `username`, `password`, `changeName`, `repoUrl`) phải có cùng quy tắc chuẩn hóa và giới hạn giữa CLI, API server, script Python và giao diện Web.
8. **`L10` (Kiểm thử hai phía của mọi biên):** Mọi giới hạn độ dài, số lượng, thời gian hết hạn phải có test cho giá trị hợp lệ cuối cùng và giá trị bị từ chối đầu tiên.
9. **`L11` (Chống race condition trên Rate Limit kiểu "kiểm tra trước, đếm sau"):** Mọi giới hạn tần suất (như khóa đăng nhập sai) bắt buộc ghi nhận lượt thử một cách nguyên tử ngay lúc kiểm tra và phải được chứng minh bằng kiểm thử gửi nhiều yêu cầu đồng thời.

---

### 1.3. Danh mục Kiểm tra Bảo mật API, DB, UI & AI Agent của Kit (`checks.md` & `openspec-setup-standards`)

- **Cơ sở dữ liệu (`DB1`–`DB7` & Stack SQLite):**
  - Bật `PRAGMA journal_mode = WAL`, `busy_timeout` và đảm bảo `PRAGMA foreign_keys = ON` trên mọi kết nối SQLite.
  - Các quy tắc duy nhất và tham chiếu phải được cưỡng chế bằng constraint/index ở tầng DB (`DB2`), không chỉ kiểm bằng code.
  - Mọi câu lệnh `UPDATE`/`DELETE` phải thu hẹp phạm vi `WHERE` theo chủ sở hữu/dự án và chạy bất biến khi gọi lại (`DB5`).
  - Xác định rõ dữ liệu nhạy cảm lưu trữ, thời hạn lưu và cơ chế dọn dẹp (`DB7`).
- **API & Hành vi máy chủ (`AP1`–`AP9`):**
  - `AP1` (Authorization seam): Tải và kiểm quyền tài nguyên qua một lớp dùng chung (`AgentContextService`), tránh bỏ sót dẫn tới IDOR.
  - `AP2` (One read per decision / Chống TOCTOU): Tránh quyết định quyền ở một câu đọc rồi ghi ở một câu không kiểm tra lại phiên bản (`version`).
  - `AP3` (Chống dò quét): Phản hồi "không tồn tại" và "không có quyền" không tiết lộ thông tin nhạy cảm; giới hạn tốc độ tra cứu lỗi.
  - `AP4` (Đầu vào đối kháng): Mọi trường đều có giới hạn rõ cho trường hợp thiếu, sai kiểu, `null`, rỗng, quá dài, chứa ký tự điều khiển (`\x00`–`\x1f`), sai định dạng — luôn trả `4xx`, không bao giờ gây `5xx`.
  - `AP5` (Phản hồi có chặn trên): Mọi danh sách trả về đều có giới hạn số dòng hoặc phân trang.
  - `AP7` (Đồng thời & Idempotency): Hai yêu cầu ghi trùng nhau chạy song song chỉ cho một thành công (hoặc trả lại cùng kết quả idempotent).
  - `AP9` (Chống lạm dụng & Bảo mật log): Giới hạn tốc độ ở các endpoint xác thực và ghi dữ liệu; log chỉ ghi ID định danh, không ghi bí mật.
- **Bảo mật tính năng AI / LLM & Agent (`openspec-setup-standards` — Domain AI/LLM):**
  - **Ranh giới chống Prompt Injection**: Tách biệt nghiêm ngặt dữ liệu không tin cậy (văn bản từ agent khác, commit message, đường dẫn file, tên máy) khỏi chỉ dẫn hệ thống; đánh dấu `untrusted` và kiểm soát định dạng chặt chẽ để đầu ra từ một agent không thể điều khiển trái phép công cụ/hành động của agent kế tiếp.
- **Kiểm tra vệ sinh tự động `[hygiene]` (`wfconfig.py` / `gate.py`):**
  - Cấm tuyệt đối file nhạy cảm lọt vào git (`.env`, `*.pem`, `*.key`, `*.db*`), cấm `.only`/`.skip` trong test, cấm `console.log`/`debugger` bỏ sót trong mã sản phẩm, cấm `DELETE`/`UPDATE` không có `WHERE`.

---

## 2. Các Tiêu chuẩn Bảo mật Quốc tế (OWASP & OAuth 2.1)

### 2.1. OWASP Top 10:2025 (kèm ánh xạ OWASP Top 10:2021)

| Hạng 2025 | Danh mục OWASP Top 10:2025 | Tương ứng 2021 | Trọng tâm kiểm tra trên ứng dụng Web / OAuth / API |
| :--- | :--- | :--- | :--- |
| **`A01:2025`** | **Broken Access Control** *(bao gồm cả SSRF)* | `A01:2021` + `A10:2021` | Kiểm quyền theo vai trò (`WORKER` vs `REVIEWER`), gắn kết chủ thể (`grantId` → `agentId` → `projectId`), chống CSRF/CORS drive-by trên `localhost`, chống Open Redirect và SSRF qua URL cấu hình/đầu vào. |
| **`A02:2025`** | **Security Misconfiguration** | `A05:2021` | Header bảo mật HTTP (`Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, HSTS), ẩn phiên bản máy chủ (`server_tokens off`), chạy container không dùng quyền `root`, tắt parser body không cần thiết. |
| **`A03:2025`** | **Software Supply Chain Failures** | `A06:2021` | Khóa phiên bản dependency (`pnpm-lock.yaml`), kiểm soát `allowBuilds`, không gọi trình tải gói động (`npx`) lúc chạy container production, tối giản image Docker. |
| **`A04:2025`** | **Cryptographic Failures** | `A02:2021` | Băm mật khẩu bằng `argon2id`, chỉ lưu SHA-256 cho token/code/cookie/wait-ticket, entropy tối thiểu 256-bit (`randomBytes(32)`), so sánh hằng thời gian (`timingSafeEqual`), bắt buộc HTTPS ngoài `localhost`, bảo vệ `totpSecret`. |
| **`A05:2025`** | **Injection** | `A03:2021` | Chống SQL Injection (Prisma tham số hóa), chống Git/CLI Argument Injection trong `dolphin.py`, chống XSS trên giao diện React, chống ANSI/Log Injection trên CLI/log và Mention Injection trên webhook. |
| **`A06:2025`** | **Insecure Design** | `A04:2021` | Ràng buộc bất biến của máy trạng thái (FSM), chống một cửa sổ giữ nhiều lease hoặc bỏ rơi lease khi đổi project, chống tấn công khóa tài khoản quản trị (Account Lockout DoS), giới hạn lạm dụng DCR. |
| **`A07:2025`** | **Authentication Failures** | `A07:2021` | Độ mạnh mật khẩu, giới hạn độ dài tối đa mật khẩu chống Argon2 DoS, chống dò mật khẩu theo user/IP (lưu ý `X-Forwarded-For` qua nhiều lớp proxy), vòng đời cookie đăng nhập và thu hồi grant tức thì. |
| **`A08:2025`** | **Software or Data Integrity Failures** | `A08:2021` | Xác minh SHA commit trên `origin`, kiểm soát chặt phạm vi file mà `Reviewer` được phép sửa trong `dolphin.py handoff`, đảm bảo khóa lạc quan `version` cho mọi lần ghi `ChangeSession`. |
| **`A09:2025`** | **Security Logging and Alerting Failures** | `A09:2021` | Ghi nhận sự kiện xác thực thất bại, khóa tạm thời, thu hồi grant vì nghi lộ refresh token, cảnh báo cho Owner khi change bị `BLOCKED`, đồng thời tuyệt đối không ghi lộ secret/token vào log. |
| **`A10:2025`** | **Mishandling of Exceptional Conditions** | *(Mới 2025)* | Xử lý ngoại lệ theo nguyên tắc `fail-closed`, không để lỗi parse JSON, lỗi DB tranh chấp hay ngắt kết nối long-poll làm rò rỉ tài nguyên, treo listener hoặc trả lỗi bất nhất. |

---

### 2.2. OWASP API Security Top 10 (2023)

- **`API1:2023` — Broken Object Level Authorization (BOLA):** Kiểm tra `agent.grantId === grantId` và `session.projectId === agent.projectId` ở mọi thao tác đọc/ghi phiên.
- **`API2:2023` — Broken Authentication:** Bảo vệ luồng OAuth `/oauth/authorize` → `/oauth/login` → `/oauth/consent` → `/oauth/token`, `/api/turn` (vé chờ `dt_`) và Bearer JWT trên `/{role}/mcp`.
- **`API3:2023` — Broken Object Property Level Authorization:** Chỉ nhận các trường được khai báo qua Zod schema; không lộ các cột nhạy cảm (`cookieHash`, `codeHash`, `waitTicketHash`, `passwordHash`).
- **`API4:2023` — Unrestricted Resource Consumption:** Giới hạn tốc độ gọi DCR (`/oauth/register`), `/oauth/authorize`, `/oauth/login`, giới hạn độ dài chuỗi đầu vào (tránh băm Argon2 trên chuỗi hàng chục KB), giới hạn số lượng kết nối giữ `/api/turn` và bộ nhớ `LoginThrottleService`.
- **`API5:2023` — Broken Function Level Authorization:** Phân tách tuyệt đối quyền giữa `WORKER` và `REVIEWER` (ví dụ chỉ `REVIEWER` mới được gọi `RESUME`, `DROP`, `APPROVED`, `CHANGES_REQUESTED`, `MERGED_FOR_UAT`, `OWNER_FEEDBACK`, `RELEASE_PR`, `DONE`) và không bao giờ cấp quyền Admin cho token của agent.

---

### 2.3. OWASP Top 10 cho Ứng dụng LLM (2025) & OWASP MCP Top 10

Vì OpenDolphin là **MCP Server điều phối đa tác tử (Multi-Agent Coordinator)**, hệ thống chịu tác động trực tiếp của các rủi ro đặc thù MCP:

1. **`MCP01` — Token Mismanagement & Secret Exposure:** Token MCP, refresh token và vé chờ (`dt_`) xuất hiện trong cấu hình máy trạm hoặc lịch sử hội thoại của LLM. Vé chờ phải có quyền tối thiểu (chỉ hỏi lượt tại `/api/turn`), thời hạn hợp lý và hủy ngay khi cấp vé mới hoặc thu hồi grant.
2. **`MCP02` — Privilege Escalation via Scope Creep:** Phải tách riêng hai endpoint `/worker/mcp` (`dolphin:worker`) và `/reviewer/mcp` (`dolphin:reviewer`) kèm kiểm tra `aud` (`resource`) để token của Worker không bao giờ gọi được hành động của Reviewer.
3. **`MCP03` & `MCP06` / `LLM01:2025` — Tool Poisoning & Indirect Prompt Injection:** Mọi dữ liệu văn bản do một agent ghi vào rồi trả ra cho agent khác đọc (`summary`, `blockReason`, `reportFile`, `hostname`, `workspace`, `newerCommits`) đều có thể trở thành kênh chèn chỉ dẫn độc hại (Indirect Prompt Injection). Phải siết chặt định dạng (regex cho đường dẫn/tên nhánh) và bọc nhãn `untrusted: true` cho văn bản tự do.
4. **`MCP05` — Command & Argument Injection:** Script `dolphin.py` gọi `git` trực tiếp với dữ liệu tên change và commit SHA; phải kiểm tra định dạng nghiêm ngặt trước khi truyền vào đối số CLI, không bao giờ dùng `shell=True`.
5. **`LLM06:2025` — Excessive Agency (Cấp quyền tự chủ quá mức):** Tuân thủ nguyên tắc con người kiểm soát ở các mốc trọng yếu (`APPROVED` → hỏi Owner merge UAT; `IN_UAT` → chờ Owner nghiệm thu; quá 3 vòng trả lại liên tiếp → tự động chuyển `BLOCKED` và báo Owner).

---

### 2.4. Tiêu chuẩn Bảo mật OAuth 2.1, RFC 9700 & MCP Authorization

- **Bắt buộc PKCE `S256`** cho mọi authorization request; kiểm tra độ dài và tập ký tự `code_verifier` / `code_challenge` theo RFC 7636.
- **So khớp tuyệt đối (`Exact match`) `redirect_uri`** cả lúc đăng ký (theo allowlist + loopback RFC 8252) lẫn lúc `/oauth/authorize` và `/oauth/token`.
- **Chống Mix-up Attack (RFC 9207):** Trả tham số `iss` trong mọi phản hồi chuyển hướng từ `/oauth/authorize` và `/oauth/consent`, khớp với `authorization_response_iss_parameter_supported: true`.
- **Audience & Resource Binding (RFC 8707):** Gắn chặt claim `aud` trong JWT với URL tài nguyên MCP cụ thể (`${PUBLIC_BASE_URL}/worker/mcp` hoặc `/reviewer/mcp`).
- **Ràng buộc Public Client khi xoay Refresh Token (OAuth 2.1 Mục 4.3.1 / RFC 9700):** Với public client (`token_endpoint_auth_method: "none"`), yêu cầu làm mới token phải kiểm tra bắt buộc `client_id` khớp với grant ban đầu và thực hiện xoay vòng refresh token kèm phát hiện tái sử dụng bất thường.
- **Chống lưu đệm dữ liệu nhạy cảm:** Mọi phản hồi mang mã ủy quyền (`code`) hoặc token phải kèm header `Cache-Control: no-store`.

---

## 3. Ma trận Ánh xạ Tiêu chuẩn vào Kiến trúc OpenDolphin

| Thành phần OpenDolphin | Tiêu chuẩn OpenSpec áp dụng | Tiêu chuẩn OWASP & OAuth áp dụng |
| :--- | :--- | :--- |
| **`apps/server/src/auth/*`** (OAuth 2.1, DCR, Login, Consent, JWT, Refresh) | `S1`, `S3`, `S5`, `S7`, `S8`, `L2`, `L3`, `L8`, `L9`, `L10`, `L11`, `AP3`, `AP4`, `AP9` | `A01:2025`, `A04:2025`, `A07:2025`, `API2:2023`, `API4:2023`, OAuth 2.1, RFC 7636/8252/8707/9207/9700 |
| **`apps/server/src/coordinator/*` & `prisma/*`** (FSM, Lease, SQLite, `/api/turn`) | `S3`, `S4`, `S6`, `S8`, `DB1`–`DB7`, `AP1`, `AP2`, `AP7` | `A01:2025`, `A06:2025`, `A08:2025`, `A10:2025`, `API1:2023`, `MCP01` |
| **`apps/server/src/mcp/*`** (7 MCP Tools, Role Scoping) | `S1`, `S2`, `S5`, `L1`, `AP1`, `AP4`, `AP5`, AI Prompt-Injection Rule | `A01:2025`, `A05:2025`, `API1:2023`, `API3:2023`, `API5:2023`, `MCP01`–`MCP06`, `LLM01`/`LLM06` |
| **`apps/server/src/notifications/*`** (Webhook Owner Alerts) | `S4`, `S7`, `L6` | `A01:2025` (SSRF), `A05:2025` (Mention Injection), `A09:2025` |
| **`apps/web/*` & `nginx.conf`** (Trang Đăng nhập, Đồng ý & Reverse Proxy) | `S1`, `S5`, `S11`, `S12`, `L6`, `UI1`–`UI6` | `A01:2025` (CSRF/Open Redirect), `A02:2025` (CSP/Headers/Proxy IP), `A05:2025` (XSS) |
| **`scripts/dolphin/dolphin.py`** (Đồng bộ Git & Long-poll nền) | `S4`, `S5`, `S7`, `S8`, `L9` | `A05:2025`, `A08:2025` (Toàn vẹn phạm vi file review), `MCP05`, `MCP06` |
| **`Dockerfile`, `docker-compose.yml`, `config/env.ts`** | `S5`, `S8`, `S9`, `[hygiene]` | `A02:2025`, `A03:2025` (Supply Chain), `A04:2025` (HTTPS enforcement) |
