# 08: Thử tay: đăng nhập hai vai trò trong Antigravity thật

**What to build:** Biết sớm Antigravity thật có dùng được hai kết nối Worker và Reviewer trên cùng một máy hay không, trước khi viết phần điều phối.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** ready-for-human

**Spec:** [04 mục 7](../../../specs/04-AUTH-OAUTH21.md), [08 mục 2](../../../specs/08-KIT-INTEGRATION-AND-SKILLS.md)

- [ ] Cùng máy, cùng user: đăng nhập Worker ở một checkout rồi Reviewer ở checkout kia, cả hai cùng thấy tool và cùng dùng được.
- [ ] Ghi lại Antigravity có gửi `resource` khi authorize không.
- [ ] `.agents/mcp_config.json` trong checkout được đọc dù bị git bỏ qua.
- [ ] Kết quả được đánh dấu vào 04 mục 7. Nếu hai kết nối đè nhau: mở ticket mới cho phương án token tạo từ CLI.

## Ghi chú

Đăng nhập không cần quota; bảo agent gọi thử một tool thì cần.
