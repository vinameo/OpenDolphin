# 13: Báo cho owner khi tới lượt owner

**What to build:** Owner nhận tin nhắn trên kênh đã chọn khi change cần mình duyệt, UAT, merge PR hoặc gỡ kẹt.

**Blocked by:** [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change

**Status:** done

**Spec:** [05 mục 4](../05-MCP-SERVER-AND-TOOLS.md), [07 mục 1](../07-DOCKER-COMPOSE-AND-INFRA.md)

- [x] Gửi đúng một lần khi change vào `APPROVED`, `IN_UAT`, `RELEASE_PR`, `BLOCKED`. Gửi lại cùng một bàn giao không báo lần nữa.
- [x] Nội dung có project, change, round, việc owner cần làm.
- [x] Năm kiểu `NOTIFY_KIND` hoạt động, test với server HTTP giả. Thiếu biến đi kèm thì server không khởi động và nói rõ.
- [x] Kênh báo lỗi: thử lại 3 lần, ghi log, bàn giao vẫn thành công và không bị chậm. Log không chứa URL hay token.

## Comments

- Làm xong sau 1 vòng, cổng kiểm tra đạt ngay, reviewer PASS (Risk normal, không cần Opus ký). Không có chỗ nào khác spec.
- Chưa thử gửi tin thật tới Telegram/Slack/… (chỉ test với server HTTP giả); chủ nên thử một lần khi có URL thật.
- Owner quyết định 16/12/2026: tạm tắt, sau này dùng mới bật. Không phải sửa gì, mặc định đã là `NOTIFY_KIND=none`.
