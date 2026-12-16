# 07: Giữ đăng nhập lâu dài và thu hồi được

**What to build:** Cửa sổ agent dùng được nhiều tuần mà không phải đăng nhập lại. Admin xem được các kết nối và cắt được ngay một kết nối.

**Blocked by:** [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên

**Status:** ready-for-agent

**Spec:** [04 mục 4](../../../specs/04-AUTH-OAUTH21.md), [02 mục 5](../../../specs/02-DATABASE.md), [09 mục 2](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Đủ bốn dòng của bảng refresh token ở 04 mục 4, mỗi dòng có test. Mọi từ chối trả 400 `invalid_grant`.
- [ ] Nhiều tiến trình refresh cùng một token cùng lúc: đều thành công và các token con đều dùng tiếp được.
- [ ] Dùng lại token cũ sau 30 giây: grant bị thu hồi, các token con cũng hết tác dụng.
- [ ] `POST /oauth/revoke`, `grant:list`, `grant:revoke` hoạt động. Sau khi thu hồi, request MCP kế tiếp trả 401.
- [ ] Refresh token và yêu cầu đăng nhập hết hạn được dọn mỗi ngày.
