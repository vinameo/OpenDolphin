# 07: Giữ đăng nhập lâu dài và thu hồi được

**What to build:** Cửa sổ agent dùng được nhiều tuần mà không phải đăng nhập lại. Admin xem được các kết nối và cắt được ngay một kết nối.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** done

**Risk:** high

**Spec:** [04 mục 4](../04-AUTH-OAUTH21.md), [02 mục 5](../02-DATABASE.md), [09 mục 2](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Đủ bốn dòng của bảng refresh token ở 04 mục 4, mỗi dòng có test. Mọi từ chối trả 400 `invalid_grant`.
- [x] Nhiều tiến trình refresh cùng một token cùng lúc: đều thành công và các token con đều dùng tiếp được.
- [x] Dùng lại token cũ sau 30 giây: grant bị thu hồi, các token con cũng hết tác dụng.
- [x] `POST /oauth/revoke`, `grant:list`, `grant:revoke` hoạt động. Sau khi thu hồi, request MCP kế tiếp trả 401.
- [x] Refresh token và yêu cầu đăng nhập hết hạn được dọn mỗi ngày.

## Comments

- Xong sau 1 vòng: gate PASS, reviewer PASS, Opus ký duyệt PASS. Đã làm kèm các việc còn lại từ ticket 06: gói grant + refresh token đầu tiên vào một `$transaction`, thêm `Cache-Control: no-store` và `Pragma: no-cache` cho `/oauth/token`, test race của code exchange dùng Prisma store thật.
- Ghi chú không chặn (Opus): (1) đường xoay vòng lần đầu chưa kiểm lại `grant.revokedAt` trong transaction, token con phát ra vẫn vô dụng vì verifier kiểm `revokedAt`; (2) token hết hạn bị dùng lại sau cửa sổ 30 giây sẽ thu hồi grant thay vì báo hết hạn; (3) metadata của authorization server chưa liệt kê `revocation_endpoint`, thêm khi có client cần.
