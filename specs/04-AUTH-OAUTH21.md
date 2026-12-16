# 04 — Xác thực OAuth 2.1

## 1. Hai URL, hai vai trò

| | Worker | Reviewer |
| :--- | :--- | :--- |
| Endpoint, cũng là `resource` và `aud` | `${PUBLIC_BASE_URL}/worker/mcp` | `${PUBLIC_BASE_URL}/reviewer/mcp` |
| Scope | `dolphin:worker` | `dolphin:reviewer` |
| Metadata | `/.well-known/oauth-protected-resource/worker/mcp` | `/.well-known/oauth-protected-resource/reviewer/mcp` |

Đã thử với `@nestjs/mcp` 1.0.0: hai endpoint chạy chung một ứng dụng, mỗi bên chỉ thấy tool của mình. Token Worker gọi `/reviewer/mcp` bị 401 `Token was not issued for this resource`. Token thiếu `aud` cũng bị 401.

Vai trò suy từ tham số `resource` của yêu cầu authorize. Không có `resource` thì suy từ `scope` nếu có đúng một scope `dolphin:*`; còn lại trả lỗi `invalid_target`. **Màn hình đồng ý chỉ hiện vai trò, không cho chọn.**

## 2. Endpoint

| Đường dẫn | Việc |
| :--- | :--- |
| `GET /.well-known/oauth-protected-resource/{role}/mcp` | `@nestjs/mcp` tự phục vụ |
| `GET /.well-known/oauth-authorization-server` | `issuer`, các endpoint, `S256`, `registration_endpoint`, `authorization_response_iss_parameter_supported: true` |
| `POST /oauth/register` | DCR. Lưu `OAuthClient` trong database |
| `GET /oauth/authorize` | Kiểm client, `redirect_uri` khớp tuyệt đối, PKCE S256, `resource`. Chuyển tới `/connect/login?req_id=…` |
| `POST /oauth/login` | `{ reqId, username, password }`. Đúng thì gắn user vào yêu cầu và đặt cookie HttpOnly cho `reqId` đó (mục 3) |
| `GET /oauth/request/:reqId` | Tên client, host nhận code, vai trò, để màn hình đồng ý hiển thị |
| `POST /oauth/consent` | Cần cookie của bước đăng nhập. Trả `redirectUrl` có `code`, `state`, `iss` và xóa cookie `dolphin_login_<reqId>` (`Max-Age=0`) ngay khi xong |
| `POST /oauth/token` | `authorization_code` và `refresh_token` |
| `POST /oauth/revoke` | Thu hồi grant |

Các `POST /oauth/register`, `/oauth/login`, `/oauth/consent` bắt buộc `Content-Type: application/json`. Mọi `POST /oauth/*` bị từ chối `403` khi có `Sec-Fetch-Site: cross-site` hoặc `Origin` khác `PUBLIC_BASE_URL`; client gốc (native) không gửi `Origin` vẫn được phép.

Trang web nằm ở `/connect/*` vì `/oauth/*` là của API. Dùng chung tiền tố thì Nginx chuyển nhầm trang đăng nhập sang API và trả 404.

`redirect_uri` khi đăng ký chỉ được là một trong:

- URL có trong `OAUTH_ALLOWED_REDIRECTS`, mặc định `https://antigravity.google/oauth-callback` (địa chỉ Antigravity App, CLI và IDE dùng)
- `http://localhost`, `http://127.0.0.1` với cổng bất kỳ

DCR bị đánh dấu deprecated từ bản MCP 2026-07-28 nhưng còn được giữ ít nhất 12 tháng, và Antigravity vẫn hỗ trợ. CIMD thêm ở phase 7.

## 3. Lần đăng nhập đang dở

Bảng `OAuthRequest`, mỗi lần đăng nhập một dòng:

| Bước | Ghi gì |
| :--- | :--- |
| `/oauth/authorize` | Tạo dòng: client, `redirect_uri`, `code_challenge`, `state`, vai trò, `resource`. Hạn 10 phút |
| `/oauth/login` | `userId`, và `cookieHash` = `sha256` của cookie ngẫu nhiên vừa đặt |
| `/oauth/consent` | `codeHash` = `sha256` của authorization code, đặt lại hạn 5 phút. Chỉ ghi khi `codeHash` còn trống |
| `/oauth/token` | Đọc dòng, xóa dòng, rồi kiểm client, `redirect_uri`, PKCE và tạo `OAuthGrant` |

```ts
const { count } = await db.oAuthRequest.deleteMany({ where: { id, codeHash, expiresAt: { gt: new Date() } } });
if (count !== 1) throw invalidGrant();
```

Ai xóa được dòng thì người đó được đổi code, nên code chỉ dùng được một lần, kể cả khi hai request tới cùng lúc. Lệnh xóa phải giữ nguyên hiệu lực cả khi PKCE sai, để không thử lại được với cùng code. Server khởi động lại giữa chừng thì người dùng vẫn đăng nhập tiếp được. Dòng hết hạn được xóa mỗi ngày.

## 4. Token

**Access token:** JWT HS256, 24 giờ.

```json
{ "iss": "<PUBLIC_BASE_URL>", "aud": "<PUBLIC_BASE_URL>/worker/mcp", "sub": "<user>",
  "client_id": "…", "grant_id": "…", "scope": "dolphin:worker", "iat": 0, "exp": 86400 }
```

`McpTokenVerifier` kiểm chữ ký, `iss`, `exp`, rồi đọc `OAuthGrant` theo khóa chính để xem `revokedAt`. `@nestjs/mcp` kiểm `aud` và scope. Thu hồi có tác dụng ngay ở request kế tiếp, và trong tối đa 30 giây với lệnh `dolphin.py wait` đang chạy.

**Refresh token:** 32 byte ngẫu nhiên, chỉ lưu `sha256`, hạn 30 ngày tính từ lần xoay gần nhất.

| Token gửi lên | Kết quả |
| :--- | :--- |
| Chưa xoay, còn hạn | Cấp token con, ghi `rotatedAt` |
| Đã xoay trong vòng 30 giây | Cấp thêm một token con, tối đa 8 token con trong cửa sổ 30 giây. Hai cửa sổ refresh cùng lúc đều dùng tiếp được |
| Đã xoay quá 30 giây | Nghi lộ token: thu hồi cả grant |
| Không có hoặc hết hạn | Từ chối |

Khi gọi `grant_type=refresh_token`, bắt buộc gửi `client_id` khớp với grant (kể cả nhánh xoay song song).

Mọi trường hợp từ chối trả **HTTP 400** `invalid_grant`, theo RFC 6749. Xoay token bằng `updateMany({ where: { id, rotatedAt: null } })` ở đầu transaction: `count === 0` nghĩa là token vừa bị xoay, đọc lại rồi xử lý theo bảng. Xóa token hết hạn mỗi ngày.

## 5. Chống dò mật khẩu

Tối đa 5 lần sai trong 15 phút theo username, và theo IP. Vượt quá thì trả 429. Thời gian phản hồi như nhau dù username có tồn tại hay không. Bộ đếm nằm trong bộ nhớ, về 0 khi server khởi động lại; với một server nội bộ thì chấp nhận được. NestJS đặt `trust proxy` là 1, vì chỉ có Nginx đứng trước.

## 6. HTTPS

Ngoài `localhost` bắt buộc HTTPS. Server từ chối khởi động nếu `PUBLIC_BASE_URL` là `http://` với host khác `localhost` hay `127.0.0.1`. Dùng Tailscale Serve cho nhiều máy ([07](07-DOCKER-COMPOSE-AND-INFRA.md)).

## 7. Cần thử với Antigravity thật

Tài liệu Antigravity nói token nằm ở `~/.gemini/antigravity/mcp_oauth_tokens.json`, nhưng **không nói** file đó phân biệt theo tên server hay URL. Thiết kế này khác nhau ở cả hai nên dự kiến đều ổn. Thử ngay sau phase 5:

- [x] Cùng một máy, cùng user: đăng nhập Worker rồi Reviewer, cả hai cùng dùng được. Đã thử 16/12/2026 với hai app có home riêng; chưa thử chung một home.
- [x] Antigravity có gửi `resource` khi authorize.
- [ ] Trong cửa sổ app Antigravity: `dolphin.py wait` chạy nền, agent tự thức khi lệnh xong, và gõ `/compact` trong lúc chờ không làm hỏng. Bản CLI `agy` đã thử đạt ([03 mục 5](03-WAIT.md#5-vì-sao-chọn-cách-này)).
- [x] `.agents/mcp_config.json` trong checkout được đọc, kể cả khi bị git bỏ qua.
- [ ] Antigravity tự refresh khi access token hết hạn (24 giờ).

Nếu điểm đầu không đạt: dùng `headers.Authorization` với token tạo từ CLI.

## 8. Admin

Agent không bao giờ nhận được quyền admin. Dashboard dùng phiên riêng bằng cookie `dolphin_admin` (`HttpOnly`, `SameSite=Strict`, `Path=/api/admin`) chứa token ngẫu nhiên 32 byte chỉ lưu `sha256` trong bảng `AdminSession`, hoàn toàn không dùng chung `JWT_SECRET` ([06 mục 3](06-WEB-AND-DASHBOARD.md#3-xác-thực-admin-và-bảo-vệ-api)). `totpSecret` và `totpEnabled` đã có sẵn trong schema cho bước mở rộng sau.
