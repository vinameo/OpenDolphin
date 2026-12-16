# 06: Đổi code lấy token và gọi được tool MCP đầu tiên

**What to build:** Một MCP client chuẩn kết nối trọn vẹn vào `/worker/mcp` hoặc `/reviewer/mcp` qua OAuth, rồi gọi `dolphin_register` để được cấp `agentId`.

**Blocked by:** [05](05-sign-in-and-consent.md) Đăng nhập và đồng ý kết nối trên trình duyệt

**Status:** done

**Risk:** high

**Spec:** [04 mục 1, 3–4](../04-AUTH-OAUTH21.md), [05 mục 1–3](../05-MCP-SERVER-AND-TOOLS.md), [01 mục 3](../01-ARCHITECTURE-AND-FSM.md), [09 mục 2](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Test tự động đi trọn bằng client của MCP SDK: 401 → metadata → đăng ký → đăng nhập → đồng ý → token → gọi tool, cho cả hai vai trò.
- [x] Gọi không có token: 401, `resource_metadata` trỏ đúng endpoint đó.
- [x] Token Worker gọi `/reviewer/mcp`, token thiếu `aud`, sai `iss`, hết hạn, hoặc grant đã thu hồi: đều 401.
- [x] Code chỉ dùng được một lần, kể cả khi nhiều tiến trình đổi cùng lúc hoặc lần đầu sai PKCE.
- [x] `dolphin_register` không có `gitState`: tạo hoặc tìm lại project và AgentInstance. Cùng grant, hostname, workspace thì ra cùng `agentId`.
- [x] `PROJECT_POLICY=STRICT` và repo chưa được thêm: lỗi `PROJECT_NOT_ALLOWED`.
- [x] Tool của MCP nhận `agentId` của grant khác: `UNKNOWN_AGENT` (kiểm tra dùng chung cho mọi tool sau).

## Ghi chú

Cấp cả refresh token ngay ở đây; việc xoay token thuộc ticket 07. Phần `gitState` thuộc ticket 09.

## Comments

- Xong sau 2 vòng: vòng 1 reviewer PASS nhưng Opus FAIL vì `dolphin_register` ghi đè `baseBranch`/`mergeBranch` của project đã có (admin đặt bằng CLI); vòng 2 sửa (chỉ dùng branch của agent khi tạo mới, có test), gate, reviewer và Opus đều PASS.
- Việc nên làm ở ticket 07: bọc việc tạo grant và refresh token trong một transaction; thêm `Cache-Control: no-store` cho phản hồi `/oauth/token`; để test race dùng chính store Prisma thay vì bản SQL viết lại. Mã lỗi `INVALID_ARGUMENT` chưa có trong bảng lỗi của spec 05 §2: thêm vào spec hoặc đổi cách báo lỗi. Các tool sau này nhận `agentId` phải gọi `requireAgent`.
