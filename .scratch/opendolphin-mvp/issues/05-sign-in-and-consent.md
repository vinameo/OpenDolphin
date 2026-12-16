# 05: Đăng nhập và đồng ý kết nối trên trình duyệt

**What to build:** Một MCP client tự đăng ký, mở trình duyệt, người dùng đăng nhập, thấy rõ mình đang cho kết nối vai trò nào, bấm Cho phép, và client nhận được authorization code.

**Blocked by:** [02](02-database-and-admin-cli.md) Dữ liệu và lệnh CLI đầu tiên

**Status:** ready-for-agent

**Spec:** [04 mục 1–3, 5](../../../specs/04-AUTH-OAUTH21.md), [06 mục 1](../../../specs/06-WEB-AND-DASHBOARD.md), [09 mục 2](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] `/.well-known/oauth-authorization-server` đúng như 04 mục 2.
- [ ] Đăng ký với `redirect_uri` ngoài danh sách cho phép bị từ chối.
- [ ] Vai trò suy từ `resource`, hoặc từ `scope` khi không có `resource`; không suy được thì lỗi `invalid_target`. Màn hình đồng ý không cho chọn vai trò.
- [ ] Trang đăng nhập và đồng ý đúng 06 mục 1, gồm màu theo vai trò và ba lỗi: sai mật khẩu, bị khóa tạm, yêu cầu hết hạn.
- [ ] Cho phép: về `redirect_uri` kèm `code`, `state`, `iss`. Từ chối: về kèm `error=access_denied`.
- [ ] Gọi `/oauth/consent` không có cookie của bước đăng nhập bị từ chối.
- [ ] Sai mật khẩu 5 lần trong 15 phút: lần thứ 6 trả 429. Thời gian trả lời như nhau dù username có tồn tại hay không.
- [ ] Khởi động lại server giữa bước đăng nhập và đồng ý: vẫn đi tiếp được.
