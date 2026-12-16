# 05: Đăng nhập và đồng ý kết nối trên trình duyệt

**What to build:** Một MCP client tự đăng ký, mở trình duyệt, người dùng đăng nhập, thấy rõ mình đang cho kết nối vai trò nào, bấm Cho phép, và client nhận được authorization code.

**Blocked by:** [02](02-database-and-admin-cli.md) Dữ liệu và lệnh CLI đầu tiên

**Status:** done

**Risk:** high

**Spec:** [04 mục 1–3, 5](../04-AUTH-OAUTH21.md), [06 mục 1](../06-WEB-AND-DASHBOARD.md), [09 mục 2](../09-ACCEPTANCE-CHECKLIST.md)

- [x] `/.well-known/oauth-authorization-server` đúng như 04 mục 2.
- [x] Đăng ký với `redirect_uri` ngoài danh sách cho phép bị từ chối.
- [x] Vai trò suy từ `resource`, hoặc từ `scope` khi không có `resource`; không suy được thì lỗi `invalid_target`. Màn hình đồng ý không cho chọn vai trò.
- [x] Trang đăng nhập và đồng ý đúng 06 mục 1, gồm màu theo vai trò và ba lỗi: sai mật khẩu, bị khóa tạm, yêu cầu hết hạn.
- [x] Cho phép: về `redirect_uri` kèm `code`, `state`, `iss`. Từ chối: về kèm `error=access_denied`.
- [x] Gọi `/oauth/consent` không có cookie của bước đăng nhập bị từ chối.
- [x] Sai mật khẩu 5 lần trong 15 phút: lần thứ 6 trả 429. Thời gian trả lời như nhau dù username có tồn tại hay không.
- [x] Khởi động lại server giữa bước đăng nhập và đồng ý: vẫn đi tiếp được.

## Comments

Xong sau 2 vòng, có Opus duyệt. Vòng 1: reviewer đạt nhưng Opus bắt 4 điểm (gửi song song vượt giới hạn 5 lần đăng nhập, test cookie sai chưa chạm nhánh so khớp hash, từ chối sau khi cho phép làm mất code đã cấp, thiếu quyết định bị hiểu là cho phép). Vòng 2 đã sửa, Opus và reviewer đều đạt. Giao diện web (`apps/web`) chưa ai xem bằng mắt.
