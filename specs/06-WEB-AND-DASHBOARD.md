# 06 — Trang web và Dashboard

Ứng dụng web (`apps/web`, React 19 + Tailwind, đi sau Nginx) phục vụ hai nhóm màn hình độc lập: luồng xác thực OAuth cho Antigravity (`/connect/*`) và Dashboard giám sát tiến trình cho Owner (`/login`, `/`). Toàn bộ chữ hiển thị cho người dùng bằng tiếng Việt; không nhúng được vào iframe (`frame-ancestors 'none'`).

## 1. Đăng nhập và đồng ý OAuth (`/connect/*`)

| Đường dẫn | Nội dung |
| :--- | :--- |
| `/connect/login?req_id=…` | Username, mật khẩu, nút **Tiếp tục** |
| `/connect/consent?req_id=…` | "Cho **Antigravity** kết nối với vai trò **Worker**?", địa chỉ nhận mã, nút **Cho phép** và **Từ chối** |

- Vai trò hiện to và có màu riêng (Worker xanh dương, Reviewer tím), để thấy ngay nếu dán nhầm URL.
- Lỗi phải rõ: sai mật khẩu, bị khóa tạm (429, kèm số phút), yêu cầu hết hạn sau 10 phút (hướng dẫn kết nối lại từ Antigravity).
- **Từ chối** chuyển về client với `error=access_denied`.
- Màn hình đồng ý hiển thị rõ `redirectOrigin` (kèm cảnh báo khi nhận mã qua HTTP loopback cục bộ) và kiểm tra URL an toàn trước khi chuyển hướng.

---

## 2. Đường dẫn và bố cục Dashboard

| Đường dẫn | Nội dung |
| :--- | :--- |
| `/login` | Đăng nhập quản trị vào Dashboard (tên đăng nhập, mật khẩu, nút **Đăng nhập**). Đã có phiên hợp lệ thì chuyển sang `/` |
| `/` | Trang chính **Dashboard theo dõi tiến trình**. Chưa đăng nhập hoặc phiên hết hạn (`401`) thì chuyển sang `/login` |

Đăng nhập bị `403` vì mở sai địa chỉ (ví dụ mở `localhost` khi `PUBLIC_BASE_URL` là địa chỉ Tailscale): trang `/login` nói rõ lý do và hiện liên kết tới `expectedOrigin` mà API trả về (mục 7).

- **Tự động cập nhật:** Khi tab trình duyệt đang hiển thị (`document.visibilityState === 'visible'`), Dashboard gọi `GET /api/admin/overview` mỗi **5 giây**, gọi lại ngay khi người dùng quay lại tab (`visibilitychange`), sau mọi thao tác ghi, hoặc khi bấm nút **Làm mới**. Khi tab bị ẩn thì tạm dừng gọi định kỳ.
- **Bố cục từ trên xuống dưới (responsive trên cả Desktop và Mobile, không tràn ngang):**
  1. **Thanh đầu trang:** Tên hệ thống, bộ lọc theo `Project` (mặc định: tất cả project), công tắc **Hiện change đã kết thúc**, thời điểm đồng bộ gần nhất, nút **Làm mới** và **Đăng xuất**.
  2. **Hàng thẻ chỉ số nhanh:** Số change đang chạy, số tiến trình Agent đang làm việc (`WORKING`), số cửa sổ đang trực chờ (`WAITING`), số mục chờ Owner quyết định, và tổng số cảnh báo cần chú ý. Số lấy từ `counts`, không đếm lại từ danh sách đã bị cắt.
  3. **Khối "Cần chú ý & Vấn đề phát sinh":** Đưa lên đầu khi có ít nhất một cảnh báo (`critical` màu đỏ trước, `warning` màu vàng sau). Khi không có cảnh báo nào, hiển thị dải trạng thái xanh *"Mọi tiến trình đang vận hành bình thường"*.
  4. **Khối "Tiến trình Agent đang kết nối":** Danh sách các cửa sổ `AgentInstance` (của grant chưa bị thu hồi) kèm trạng thái sống, máy/thư mục checkout, vai trò và task/bước con đang thực hiện.
  5. **Khối "Change & Giai đoạn quy trình":** Bảng/thẻ các `ChangeSession` kèm thanh tiến trình 5 chặng, bước con mới nhất từ `dolphin_heartbeat`, người đang giữ, thời gian ở bước hiện tại. Bấm vào một change sẽ mở **Ngăn chi tiết (Drawer/Panel)** hiển thị thông tin Git, dòng thời gian `SessionEvent` và các nút thao tác gỡ kẹt.
  6. **Khối "Kết nối đã cấp (Grants)":** Danh sách các `OAuthGrant` kèm số cửa sổ trực thuộc, lần cuối hoạt động và nút **Thu hồi**.
- **Trạng thái giao diện bắt buộc:** Mọi khu vực phải xử lý rõ `loading`, `empty` (ví dụ khi mới cài chưa có project/change nào thì hướng dẫn cấu hình MCP cho Antigravity), `error` / mất kết nối máy chủ (giữ nguyên dữ liệu lần tải cuối nếu có, hiện dải cảnh báo mất kết nối kèm nút thử lại), và khóa nút chống bấm đúp khi thao tác đang gửi. Danh sách nào có `truncated` là `true` thì ghi rõ đang chỉ hiện một phần.

---

## 3. Xác thực Admin và bảo vệ API

Theo quyết định `D8` và [04 mục 8](04-AUTH-OAUTH21.md#8-admin), quyền Admin tách rời hoàn toàn khỏi token của Agent:

- **Tài khoản:** Dùng bảng `User` sẵn có (tạo bằng CLI `user:set <username>`, không có mật khẩu mặc định theo `D9`).
- **Bảng `AdminSession` và cookie `dolphin_admin`:**
  - `POST /api/admin/login` sinh token ngẫu nhiên 32 byte (`randomBytes(32)`), chỉ lưu `tokenHash = sha256(token)` vào bảng `AdminSession` với thời hạn **12 giờ** (`43200` giây). Không dùng chung `JWT_SECRET`.
  - Cookie `dolphin_admin` đặt cờ: `HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=43200`, thêm `Secure` khi `PUBLIC_BASE_URL` là `https://`. Đặt `Path=/api/admin` để trình duyệt không gửi cookie này tới `/oauth/*`, `/{role}/mcp` hay `/api/turn`.
  - Mỗi tài khoản giữ tối đa **10** phiên `AdminSession` còn hạn; khi tạo phiên mới vượt ngưỡng thì xóa phiên cũ nhất của tài khoản đó. Tác vụ dọn dẹp định kỳ xóa các dòng `AdminSession` đã hết hạn.
- **Thu hồi tức thì:**
  - `POST /api/admin/logout` xóa dòng `AdminSession` hiện tại và xóa cookie (`Max-Age=0`).
  - Lệnh CLI `user:set <username>` khi đổi mật khẩu phải xóa toàn bộ `AdminSession` của user đó trong cùng transaction thu hồi `OAuthGrant`.
- **Chống dò mật khẩu:** `POST /api/admin/login` dùng chung `LoginThrottleService` với `/oauth/login` (tối đa 5 lần sai / 15 phút theo `username` đã `.trim()` và theo IP; vượt ngưỡng trả `429` kèm `retryAfterSeconds` và `retryAfterMinutes`; khi `username` không tồn tại vẫn băm kiểm tra trên hash `argon2id` giả có cùng tham số chi phí để thời gian phản hồi không phân biệt được).
- **Cách ly hai chiều & Chống CSRF:**
  - Token Bearer MCP (`dolphin:worker`, `dolphin:reviewer`) và vé chờ `dt_…` gọi `/api/admin/*` luôn bị từ chối `401`. Cookie `dolphin_admin` không có hiệu lực ở MCP hay `/api/turn`.
  - Mọi `POST /api/admin/*` (kể cả `login`) bắt buộc có `Content-Type: application/json`, sai thì trả `415` như `/oauth/*`; từ chối `403` nếu `Sec-Fetch-Site` là `cross-site` hoặc **thiếu**/sai `Origin` so với `PUBLIC_BASE_URL`. Khác `/oauth/*`, nơi thiếu `Origin` vẫn được qua vì có client không phải trình duyệt (3 lớp bảo vệ độc lập: `SameSite=Strict` + `Content-Type: application/json` + kiểm `Origin` tuyệt đối).
  - Mọi phản hồi `/api/admin/*` đều đặt `Cache-Control: no-store`.

---

## 4. Theo dõi tiến trình, task con và giai đoạn

Thời gian tương đối trên giao diện (*"3 phút trước"*, *"còn 94 phút"*) được tính dựa trên `serverTime` (UTC ISO-8601) do API trả về để tránh lệch đồng hồ giữa máy chủ và trình duyệt.

### 4.1. Trạng thái sống của tiến trình Agent (`AgentInstance`)

Chỉ xét các `AgentInstance` thuộc `OAuthGrant` chưa bị thu hồi (`revokedAt === null`). Server phân loại mỗi cửa sổ tại thời điểm `now` theo thứ tự ưu tiên:

| Trạng thái (`activity`) | Điều kiện tại `now` | Hiển thị trên Dashboard |
| :--- | :--- | :--- |
| `WORKING` *(Đang làm việc)* | Đang giữ lease còn hạn (`leaseExpiresAt > now`) trên một change ở `BUILDING`, `FIXING` hoặc `REVIEWING`, và `now - lastSeenAt < 30 phút` | Tên máy (`hostname`), thư mục checkout (`workspace`), vai trò (`Worker`/`Reviewer`), tên change + round + giai đoạn, bước con `progressNote` mới nhất và thời hạn lease còn lại |
| `STALE` *(Mất tín hiệu khi giữ việc)* | Đang đứng tên `holderId` trên một change ở `BUILDING`, `FIXING` hoặc `REVIEWING`, nhưng `leaseExpiresAt <= now` **hoặc** `now - lastSeenAt >= 30 phút` | Tô cảnh báo vàng/đỏ: nêu rõ change đang giữ, lần cuối thấy (`lastSeenAt`) và nút nhanh **Gỡ lease** (có xác nhận khi lease còn hạn, mục 6) |
| `WAITING` *(Đang trực chờ lượt)* | Không giữ việc, có vé chờ còn hạn (`waitTicketHash !== null && waitTicketExpiresAt > now`) và `now - lastSeenAt < 90 giây` *(vì `dolphin.py wait` gọi `/api/turn?hold=50` tối đa mỗi 50 giây)* | Đang trực chờ change cụ thể (`waitChangeName`, chế độ Pinned) hoặc trực hàng chờ chung của project (`Pool`) |
| `IDLE` *(Nghỉ / Đã đóng cửa sổ)* | Các trường hợp còn lại | Lần cuối thấy (`lastSeenAt`), project đã đăng ký gần nhất |

Ngưỡng 30 phút chỉ là dấu hiệu, không phải bằng chứng cửa sổ đã chết: ở SoHocVu, 17 trong 41 khoảng chờ đo được dài hơn 30 phút ([01 mục 6](01-ARCHITECTURE-AND-FSM.md#6-lease)). Vì vậy giao diện viết "im lặng từ …", không viết "đã đóng", và server không tự gỡ lease theo ngưỡng này.

Một cửa sổ còn đứng tên trên nhiều change thì `session` của nó là change có lease còn hạn; không có thì lấy change có `readyAt` cũ nhất.

### 4.2. Bước con đang làm từ `dolphin_heartbeat` (`progressNote`)

Để biết trong một round kéo dài agent đang thực hiện tới ticket hay bước kiểm tra nào (ví dụ `"T02 xong"`, `"Đang chạy gate.py checks"`):

- `ChangeSession` lưu thêm hai cột: `progressNote String?` và `progressUpdatedAt DateTime?`.
- Khi người đang giữ lease còn hạn gọi `dolphin_heartbeat({ agentId, changeName, note? })`:
  - `note` (nếu có) được `.trim()`, giới hạn tối đa `1000` ký tự và không chứa ký tự điều khiển ASCII (`\x00`–`\x08`, `\x0b`, `\x0c`, `\x0e`–`\x1f`, `\x7f`).
  - Nếu không truyền `note` hoặc sau `.trim()` rỗng: chỉ gia hạn `leaseExpiresAt`, **giữ nguyên** `progressNote` và `progressUpdatedAt` hiện có.
  - Nếu `trimmed` khác rỗng: cập nhật `leaseExpiresAt`, `progressNote = trimmed`, `progressUpdatedAt = now` bằng khóa lạc quan (`version + 1`). Nếu `trimmed !== session.progressNote` trước đó, ghi thêm một dòng `SessionEvent` với `event = PROGRESS_NOTE` (`fromState = state`, `toState = state`, `summary = trimmed`, `agentId`) trong cùng transaction để lưu vết từng bước trong round.
- **Xóa `progressNote` và `progressUpdatedAt` về `null`** khi: bàn giao (`handoff` làm đổi trạng thái), trả lease (`release`), chuyển điều khiển (`BLOCK`, `RESUME`, `DROP`), đồng bộ từ git làm đổi trạng thái hoặc xóa người giữ (`syncFromGit`), hoặc khi một lượt `acquire` mới bắt đầu (đổi trạng thái sang trạng thái giữ việc, hoặc `AgentInstance` khác tiếp quản lease hết hạn). Riêng trường hợp **chính `AgentInstance` đang đứng tên** `acquire` lại change mình đang giữ (mở lại cửa sổ giữa round) thì giữ nguyên `progressNote`.
- `progressNote` là văn bản từ agent nên luôn bọc nhãn `{ untrusted: true, text }` trên API và chỉ hiển thị dạng văn bản thuần đã escape trên React.

### 4.3. Giai đoạn quy trình (Thanh 5 chặng và nhãn trạng thái)

Mỗi `ChangeSession` hiển thị một thanh tiến trình 5 chặng (**1. Xây dựng** → **2. Kiểm duyệt** → **3. Nghiệm thu UAT** → **4. Phát hành** → **5. Hoàn tất**), kèm huy hiệu vòng lặp **Sửa (`Round N`)** khi change đi qua nhánh sửa lỗi:

| `ChangeState` | Chặng trên thanh | Bước Kit | Nhãn tiếng Việt trên Dashboard | Tới lượt |
| :--- | :--- | :--- | :--- | :--- |
| `READY_TO_BUILD` | 1. Xây dựng | Bước 3 | Chờ Worker nhận code | Worker |
| `BUILDING` | 1. Xây dựng | Bước 4–5 | Worker đang code | Worker (đang giữ) |
| `READY_FOR_REVIEW` | 2. Kiểm duyệt | Bước 5 xong | Chờ Reviewer duyệt | Reviewer |
| `REVIEWING` | 2. Kiểm duyệt | Bước 6 | Reviewer đang duyệt | Reviewer (đang giữ) |
| `CHANGES_REQUESTED` | Nhánh sửa → 1 | Bước 6 → 7 | Chờ Worker sửa theo review | Worker |
| `OWNER_FEEDBACK` | Nhánh sửa → 1 | Bước 10a | Chờ Worker sửa góp ý UAT | Worker |
| `FIXING` | Nhánh sửa → 1 | Bước 7 → 5 | Worker đang sửa | Worker (đang giữ) |
| `APPROVED` | 3. Nghiệm thu UAT | Bước 8 | Đã duyệt — chờ Owner cho merge UAT | **Owner** |
| `IN_UAT` | 3. Nghiệm thu UAT | Bước 9–10 | Đang UAT trên nhánh merge | **Owner** |
| `RELEASE_PR` | 4. Phát hành | Bước 10b | Chờ Owner merge PR phát hành | **Owner** |
| `DONE` | 5. Hoàn tất | Kết thúc | Đã hoàn tất | Không |
| `BLOCKED` | Tạm dừng tại chỗ | Bị kẹt / Stop rule | **Bị chặn — cần Owner xử lý** | **Owner** |
| `DROPPED` | Đã hủy | Kết thúc | Đã hủy | Không |

---

## 5. Phát hiện vấn đề cần theo dõi (`alerts`)

Server tự động tính danh sách cảnh báo trên mọi `ChangeSession` chưa kết thúc (`state` khác `DONE`, `DROPPED`) tại thời điểm `now`, sắp xếp `critical` trước `warning`, cùng mức thì xếp theo `since` cũ nhất trước, rồi tới `sessionId`:

| Mã (`kind`) | Mức (`severity`) | Điều kiện phát hiện | `since` | Nội dung hiển thị & Hành động gợi ý |
| :--- | :--- | :--- | :--- | :--- |
| `CHANGE_BLOCKED` | `critical` | `state === 'BLOCKED'` | `readyAt` | Change bị kẹt, kèm `blockReason` và trạng thái quay lại (`resumeState`). Gợi ý kiểm tra Git rồi bấm **Cho chạy tiếp** hoặc **Hủy change** |
| `LEASE_EXPIRED` | `critical` | `state` thuộc `BUILDING`, `FIXING`, `REVIEWING` và (`holderId === null` hoặc `leaseExpiresAt <= now`) | `leaseExpiresAt`, trống thì `readyAt` | Phiên giữ việc đã **quá hạn lease** mà chưa bàn giao. Gợi ý bấm **Gỡ lease** để trả change về hàng chờ |
| `OWNER_ACTION_REQUIRED` | `warning` | `state` thuộc `APPROVED`, `IN_UAT`, `RELEASE_PR` | `readyAt` | Đang chờ **Owner** thực hiện bước tương ứng (`cho merge để UAT`, `thử trên nhánh merge`, `merge PR phát hành`) |
| `HOLDER_STALE` | `warning` | `state` thuộc `BUILDING`, `FIXING`, `REVIEWING`, lease còn hạn (`leaseExpiresAt > now`), và một trong hai: grant của người giữ đã bị thu hồi (`reason = GRANT_REVOKED`, báo ngay), hoặc `now - holder.lastSeenAt >= 30 phút` (`reason = SILENT`). Đủ cả hai thì lấy `GRANT_REVOKED` | `GRANT_REVOKED`: `grant.revokedAt`. `SILENT`: `holder.lastSeenAt` | `SILENT`: cửa sổ giữ việc trên máy `hostname` đã **im lặng quá 30 phút** không gọi tool hay heartbeat (có thể đang chạy việc dài, đứng chờ hỏi quyền hoặc đã đóng). Gợi ý kiểm tra cửa sổ **trước**, rồi mới **Gỡ lease**. `GRANT_REVOKED`: cửa sổ đang giữ việc không còn quyền kết nối, gợi ý **Gỡ lease** |
| `HIGH_REJECT_STREAK` | `warning` | `state !== 'BLOCKED'` và `consecutiveRejects >= STOP_RULE_ROUNDS - 1` (khi `STOP_RULE_ROUNDS >= 2`, mặc định `>= 2/3`) | `readyAt` | Đã bị Reviewer trả lại `consecutiveRejects / STOP_RULE_ROUNDS` vòng liên tiếp — thêm 1 vòng trả lại nữa sẽ tự động bị khóa `BLOCKED` |
| `QUEUE_UNATTENDED` | `warning` | Change chờ `WORKER` (`READY_TO_BUILD`, `CHANGES_REQUESTED`, `OWNER_FEEDBACK`) hoặc `REVIEWER` (`READY_FOR_REVIEW`) và `now - readyAt >= 5 phút`, nhưng trong project **không có** `AgentInstance` nào cùng vai trò (thuộc grant còn hiệu lực) đang `WAITING` khớp change đó (`waitChangeName === changeName`, hoặc `waitChangeName === null` với Reviewer Pool). `reason = AGENTS_BUSY` khi project có ít nhất một cửa sổ cùng vai trò đang `WORKING` trên change khác, còn lại là `NO_AGENT` | `readyAt` | `NO_AGENT`: **không có cửa sổ Worker/Reviewer nào mở trực** — cần mở cửa sổ Antigravity tương ứng. `AGENTS_BUSY`: các cửa sổ cùng vai trò **đang bận change khác** — chờ họ xong, hoặc mở thêm cửa sổ |

---

## 6. Thao tác gỡ kẹt trên Dashboard

Mọi thao tác ghi trên Dashboard đều đi qua khóa lạc quan `ChangeSession.version` ([02 mục 3](02-DATABASE.md#3-khóa-lạc-quan)), ghi lịch sử vào `SessionEvent` với `agentId = null`, và phát sự kiện qua `ChangeEventBus.publish()` ngay sau khi commit để đánh thức lệnh `dolphin.py wait` đang chờ trong dưới 2 giây.

**Chỉ tác động lên đúng thứ Admin đang thấy.** Màn hình có thể cũ vài giây, hoặc vài phút khi hộp thoại đang mở. Trong lúc đó change có thể đã bàn giao và người khác đã nhận. Khóa `version` không chặn được, vì vòng thử lại đọc bản mới rồi ghi tiếp. Vì vậy `release`, `resume`, `drop` bắt buộc gửi `expected: { state, round, holderId }` lấy từ dữ liệu đang hiển thị (`holderId` là `null` khi không ai giữ):

- Server so `expected` với bản vừa đọc ở **mỗi** lần thử, trước khi ghi. Lệch bất kỳ trường nào: `409` `session_changed` kèm `currentState`, không ghi gì.
- Khớp `expected` nhưng trạng thái không cho phép thao tác: `409` `invalid_state` kèm `currentState`.
- Không dùng `version` để so, vì mỗi lần agent gọi tool đều gia hạn lease và tăng `version`, Admin sẽ bị từ chối oan.
- Gặp `session_changed`, giao diện tải lại dữ liệu, báo change vừa thay đổi và để Admin tự quyết định lại. Không tự gửi lại.

Các thao tác:

1. **Gỡ lease (`POST /api/admin/sessions/:sessionId/release`):**
   - Chỉ hợp lệ khi change đang ở `BUILDING`, `FIXING`, `REVIEWING` (ngược lại trả `409`).
   - Trả change về trạng thái trước khi nhận (theo sự kiện `ACQUIRED` gần nhất hoặc bảng dự phòng như CLI `session:release`), xóa `holderId`, `leaseExpiresAt`, `progressNote`, `progressUpdatedAt`, cập nhật `readyAt = now`, ghi sự kiện `LEASE_RELEASED`.
   - Lease còn hạn thì bắt buộc hộp thoại xác nhận, nêu máy, checkout đang giữ, lần cuối thấy, và cảnh báo cửa sổ đó sẽ nhận `LEASE_LOST` và phải dừng. Lease đã hết hạn thì không cần xác nhận.
2. **Cho chạy tiếp (`POST /api/admin/sessions/:sessionId/resume`):**
   - Chỉ hợp lệ khi `state === 'BLOCKED'` và `resumeState` hợp lệ (ngược lại trả `409`). Bắt buộc nhập `reason` (`1..500` ký tự sau `.trim()`, không chứa ký tự điều khiển).
   - Đưa change về `resumeState`, đặt lại `consecutiveRejects = 0`, xóa `blockReason`, `resumeState`, `holderId`, `leaseExpiresAt`, `progressNote`, `progressUpdatedAt`, cập nhật `readyAt = now`, ghi sự kiện `RESUMED`. Nếu `resumeState` thuộc nhóm chờ Owner thì gửi thông báo như luồng MCP.
3. **Hủy change (`POST /api/admin/sessions/:sessionId/drop`):**
   - Hợp lệ với mọi trạng thái chưa kết thúc (`state` khác `DONE`, `DROPPED`; ngược lại trả `409`). Bắt buộc hộp thoại xác nhận và nhập `reason` (`1..500` ký tự).
   - Chuyển sang `DROPPED`, xóa lease và `progressNote`, ghi sự kiện `DROPPED`. Giao diện ghi rõ thao tác này chỉ dừng điều phối trên OpenDolphin, không xóa nhánh trên Git (`D3`), và **không hoàn tác được**: không có đường ra khỏi `DROPPED`, đồng bộ lại từ git cũng không mở lại change.
4. **Thu hồi kết nối Agent (`POST /api/admin/grants/:grantId/revoke`):**
   - Đặt `revokedAt = now` trên `OAuthGrant` (gọi lại trên grant đã thu hồi vẫn trả `200`, giữ nguyên `revokedAt` cũ, nhưng vẫn xóa vé và nhả lease còn sót), xóa vé chờ (`waitTicketHash = null`, `waitTicketExpiresAt = null`) của mọi `AgentInstance` thuộc grant đó.
   - Nếu có `AgentInstance` thuộc grant vừa thu hồi đang giữ lease trên `ChangeSession` (`BUILDING`, `FIXING`, `REVIEWING`), tự động nhả các lease đó bằng cùng quy tắc `release` (ghi `LEASE_RELEASED` với lý do `"Grant revoked"` và phát `ChangeEventBus`) để change không bị kẹt chờ hết 120 phút. Chỉ nhả khi `holderId` vẫn là cửa sổ của grant đó; người khác vừa nhận thì bỏ qua.
   - **Mọi đường thu hồi khác cũng xóa vé và nhả lease theo cùng quy tắc:** CLI `grant:revoke`, CLI `user:set` khi đổi mật khẩu, `POST /oauth/revoke`, và dùng lại refresh token cũ. Nhả lease chạy sau khi việc thu hồi đã commit; nhả lỗi thì ghi log và không làm hỏng việc thu hồi. CLI là tiến trình khác nên bên chờ biết sau tối đa 30 giây.
   - Request của agent đang chạy dở lúc thu hồi vẫn có thể nhận việc ngay sau đó. Cảnh báo `HOLDER_STALE` với `reason = GRANT_REVOKED` (mục 5) bắt trường hợp này.

> **Về thao tác "Yêu cầu sửa lại" (`OWNER_FEEDBACK`):** Theo quyết định `D3` (Server không truy cập Git), nội dung góp ý của Owner bắt buộc phải được ghi thành file `feedback.md` và commit lên nhánh change trong Git qua skill `owner-feedback` tại cửa sổ Reviewer. Vì vậy Dashboard không tạo nút ghi feedback ngoài Git; khi change ở `APPROVED`, `IN_UAT` hoặc `RELEASE_PR`, ngăn chi tiết hiển thị hướng dẫn rõ bước cần nói với cửa sổ Reviewer.

---

## 7. Hợp đồng API `/api/admin/*`

Mọi phản hồi lỗi đều dùng cấu trúc JSON thống nhất `{ error, error_description, currentState?, expectedOrigin?, retryAfterSeconds?, retryAfterMinutes? }` (`400` đầu vào sai, `401` chưa đăng nhập/phiên hết hạn, `403` `origin_not_allowed` khi vi phạm `Origin`/`Sec-Fetch-Site`, kèm `expectedOrigin` là `PUBLIC_BASE_URL`, `404` không tìm thấy tài nguyên, `409` `session_changed` hoặc `invalid_state` (mục 6), `415` sai `Content-Type`, `429` quá số lần đăng nhập sai). Tuyệt đối không trả các cột băm bí mật (`passwordHash`, `totpSecret`, `tokenHash`, `waitTicketHash`, `RefreshToken.hash`).

| Phương thức & Đường dẫn | Đầu vào | Đầu ra (`200`) & Giới hạn chặn trên |
| :--- | :--- | :--- |
| `POST /api/admin/login` | `{ username, password }` | `{ user: { id, username }, expiresAt }` + `Set-Cookie: dolphin_admin=…` |
| `POST /api/admin/logout` | `{}` | `{ ok: true }` + xóa cookie `dolphin_admin` |
| `GET /api/admin/session` | Cookie `dolphin_admin` | `{ user: { id, username }, expiresAt }` (hoặc `401`) |
| `GET /api/admin/overview` | Query tùy chọn: `project` (`slug`, tối đa 200 ký tự), `includeFinished` (`0` mặc định hoặc `1`) | `Overview` (mục 7.1). Mỗi danh sách tối đa **100** dòng, thứ tự cắt ở mục 7.2 |
| `GET /api/admin/sessions/:sessionId` | Tham số `sessionId` (`1..64` ký tự) | `SessionDetail` (mục 7.1), với `events` là tối đa **200** `SessionEvent` gần nhất (sắp xếp mới nhất trước) |
| `POST /api/admin/sessions/:sessionId/release` | `{ expected, reason?: string }` (`<= 500` ký tự, không ký tự điều khiển) | `{ session: SessionView }` đã cập nhật |
| `POST /api/admin/sessions/:sessionId/resume` | `{ expected, reason: string }` (`1..500` ký tự sau `.trim()`, không ký tự điều khiển) | `{ session: SessionView }` đã cập nhật |
| `POST /api/admin/sessions/:sessionId/drop` | `{ expected, reason: string }` (`1..500` ký tự sau `.trim()`, không ký tự điều khiển) | `{ session: SessionView }` đã cập nhật |
| `POST /api/admin/grants/:grantId/revoke` | `{}` | `{ grantId, revokedAt, releasedSessions: { id, changeName }[] }` |

### 7.1. Dạng dữ liệu

`expected` là `{ state: ChangeState; round: number; holderId: string | null }`. Mọi thời điểm là chuỗi UTC ISO-8601. `Untrusted` là `{ untrusted: true; text: string }`.

```ts
interface Overview {
  serverTime: string;
  stopRuleRounds: number;
  counts: {
    activeSessions: number;  // state khác DONE, DROPPED
    workingAgents: number;   // activity WORKING
    waitingAgents: number;   // activity WAITING
    ownerPending: number;    // APPROVED, IN_UAT, RELEASE_PR và BLOCKED
    criticalAlerts: number;
    warningAlerts: number;
  };
  truncated: { projects: boolean; agents: boolean; sessions: boolean; alerts: boolean; grants: boolean };
  projects: ProjectRef[];
  agents: AgentView[];
  sessions: SessionView[];
  alerts: AlertView[];
  grants: GrantView[];
}

interface SessionDetail {
  serverTime: string;
  stopRuleRounds: number;
  session: SessionView;
  alerts: AlertView[];
  events: EventView[];
}

interface ProjectRef { id: string; slug: string; name: string }

interface SessionView {
  id: string; project: ProjectRef; changeName: string; branch: string;
  state: ChangeState; round: number; expectedSha: string; reportFile: string | null;
  summary: Untrusted | null; consecutiveRejects: number;
  resumeState: ChangeState | null; blockReason: Untrusted | null;
  progressNote: Untrusted | null; progressUpdatedAt: string | null;
  readyAt: string; updatedAt: string; leaseExpiresAt: string | null;
  holder: {
    agentId: string; role: AgentRole; hostname: string; workspace: string;
    lastSeenAt: string; grantRevoked: boolean;
  } | null;
}

interface AgentView {
  id: string; grantId: string; role: AgentRole; hostname: string; workspace: string;
  project: ProjectRef | null; lastSeenAt: string;
  activity: 'WORKING' | 'STALE' | 'WAITING' | 'IDLE';
  session: SessionView | null;    // chỉ có khi WORKING, STALE
  waitChangeName: string | null;  // khi WAITING: null là Reviewer Pool. Activity khác: luôn null
}

interface AlertView {
  kind: AlertKind; severity: 'critical' | 'warning'; since: string;
  reason: 'SILENT' | 'GRANT_REVOKED' | 'NO_AGENT' | 'AGENTS_BUSY' | null;  // null với các kind khác
  session: SessionView;
}

interface GrantView {
  id: string; clientName: string; username: string; role: AgentRole; agentCount: number;
  createdAt: string; lastSeenAt: string; revokedAt: string | null;
}

interface EventView {
  id: string; event: ChangeEvent; fromState: ChangeState | null; toState: ChangeState; round: number;
  commitSha: string | null; reportFile: string | null; summary: Untrusted | null;
  agentId: string | null;  // null: Admin, CLI hoặc hệ thống
  createdAt: string;
}
```

### 7.2. Lọc, thứ tự và giới hạn

- Một request dùng đúng một mốc `now` cho `serverTime`, `activity` và `alerts`.
- `project` lọc `counts`, `agents`, `sessions`, `alerts`. `projects` và `grants` không bị lọc, vì grant không thuộc project nào và bộ lọc cần đủ lựa chọn. `slug` không tồn tại: `404`; giao diện quay về "tất cả project".
- `includeFinished` chỉ ảnh hưởng `sessions`. Giá trị khác `0`, `1`: `400`.
- `counts` và `alerts` tính trên **toàn bộ** dữ liệu khớp bộ lọc, rồi mới cắt danh sách. Danh sách bị cắt thì cờ `truncated` tương ứng là `true`. Giới hạn 20 change đã kết thúc và 20 grant đã thu hồi dưới đây là cố ý, không tính là bị cắt.

| Danh sách | Thứ tự, dòng đứng trước được giữ khi cắt |
| :--- | :--- |
| `projects` | `slug` A–Z |
| `agents` | `STALE`, `WORKING`, `WAITING`, `IDLE`; cùng loại thì `lastSeenAt` mới nhất trước |
| `sessions` | Change chưa kết thúc, `readyAt` cũ nhất trước; sau đó tối đa 20 change đã kết thúc, `updatedAt` mới nhất trước, khi `includeFinished=1` |
| `alerts` | Như mục 5 |
| `grants` | Grant còn hiệu lực, `lastSeenAt` mới nhất trước; sau đó tối đa 20 grant đã thu hồi, `revokedAt` mới nhất trước |
