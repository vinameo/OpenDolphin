# 08: Thử tay: đăng nhập hai vai trò trong Antigravity thật

**What to build:** Biết sớm Antigravity thật có dùng được hai kết nối Worker và Reviewer trên cùng một máy hay không, trước khi viết phần điều phối.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** done

**Spec:** [04 mục 7](../04-AUTH-OAUTH21.md), [08 mục 2](../08-KIT-INTEGRATION-AND-SKILLS.md)

- [x] Cùng máy, cùng user: đăng nhập Worker ở một checkout rồi Reviewer ở checkout kia, cả hai cùng thấy tool và cùng dùng được.
- [x] Ghi lại Antigravity có gửi `resource` khi authorize không.
- [x] `.agents/mcp_config.json` trong checkout được đọc dù bị git bỏ qua.
- [x] Kết quả được đánh dấu vào 04 mục 7. Nếu hai kết nối đè nhau: mở ticket mới cho phương án token tạo từ CLI.

## Ghi chú

Đăng nhập không cần quota; bảo agent gọi thử một tool thì cần.

## Comments

- Owner thử ngày 16/12/2026 trên server `http://localhost:8787`, đối chiếu với log Nginx, database và log hội thoại của app. Cả hai app nạp đủ 7 tool và gọi được `dolphin_status` (trả `UNKNOWN_AGENT` đúng thiết kế, vì agent dùng id thử). Chưa gọi `dolphin_register`.
- Antigravity **có** gửi `resource` khi authorize, đúng URL của từng vai trò.
- Token của hai vai trò nằm ở hai file khác nhau, vì Antigravity Reviewer chạy với home riêng (`~/.antigravity-reviewer-home`). Chưa thử hai vai trò trong **cùng một home**.
- CLI `agy` và app IDE giữ token riêng: đăng nhập ở CLI thì app vẫn 401, phải đăng nhập thêm trong app.
- Chưa thấy Antigravity tự refresh token, vì access token sống 24 giờ.
