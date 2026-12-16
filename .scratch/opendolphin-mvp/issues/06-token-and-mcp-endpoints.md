# 06: Đổi code lấy token và gọi được tool MCP đầu tiên

**What to build:** Một MCP client chuẩn kết nối trọn vẹn vào `/worker/mcp` hoặc `/reviewer/mcp` qua OAuth, rồi gọi `dolphin_register` để được cấp `agentId`.

**Blocked by:** [05](05-sign-in-and-consent.md) Đăng nhập và đồng ý kết nối trên trình duyệt

**Status:** ready-for-agent

**Spec:** [04 mục 1, 3–4](../../../specs/04-AUTH-OAUTH21.md), [05 mục 1–3](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [01 mục 3](../../../specs/01-ARCHITECTURE-AND-FSM.md), [09 mục 2](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [ ] Test tự động đi trọn bằng client của MCP SDK: 401 → metadata → đăng ký → đăng nhập → đồng ý → token → gọi tool, cho cả hai vai trò.
- [ ] Gọi không có token: 401, `resource_metadata` trỏ đúng endpoint đó.
- [ ] Token Worker gọi `/reviewer/mcp`, token thiếu `aud`, sai `iss`, hết hạn, hoặc grant đã thu hồi: đều 401.
- [ ] Code chỉ dùng được một lần, kể cả khi nhiều tiến trình đổi cùng lúc hoặc lần đầu sai PKCE.
- [ ] `dolphin_register` không có `gitState`: tạo hoặc tìm lại project và AgentInstance. Cùng grant, hostname, workspace thì ra cùng `agentId`.
- [ ] `PROJECT_POLICY=STRICT` và repo chưa được thêm: lỗi `PROJECT_NOT_ALLOWED`.
- [ ] Tool của MCP nhận `agentId` của grant khác: `UNKNOWN_AGENT` (kiểm tra dùng chung cho mọi tool sau).

## Ghi chú

Cấp cả refresh token ngay ở đây; việc xoay token thuộc ticket 07. Phần `gitState` thuộc ticket 09.
