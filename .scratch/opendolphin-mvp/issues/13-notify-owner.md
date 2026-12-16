# 13: Báo cho owner khi tới lượt owner

**What to build:** Owner nhận tin nhắn trên kênh đã chọn khi change cần mình duyệt, UAT, merge PR hoặc gỡ kẹt.

**Blocked by:** [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change

**Status:** ready-for-agent

**Spec:** [05 mục 4](../../../specs/05-MCP-SERVER-AND-TOOLS.md), [07 mục 1](../../../specs/07-DOCKER-COMPOSE-AND-INFRA.md)

- [ ] Gửi đúng một lần khi change vào `APPROVED`, `IN_UAT`, `RELEASE_PR`, `BLOCKED`. Gửi lại cùng một bàn giao không báo lần nữa.
- [ ] Nội dung có project, change, round, việc owner cần làm.
- [ ] Năm kiểu `NOTIFY_KIND` hoạt động, test với server HTTP giả. Thiếu biến đi kèm thì server không khởi động và nói rõ.
- [ ] Kênh báo lỗi: thử lại 3 lần, ghi log, bàn giao vẫn thành công và không bị chậm. Log không chứa URL hay token.
