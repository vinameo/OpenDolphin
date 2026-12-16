# 02: Dữ liệu và lệnh CLI đầu tiên

**What to build:** Admin tạo được tài khoản, thêm được project và sao lưu database bằng CLI. Dữ liệu còn nguyên sau khi tạo lại container.

**Blocked by:** [01](01-project-skeleton.md) Khung dự án chạy được bằng một lệnh

**Status:** done

**Spec:** [02](../02-DATABASE.md), [01 mục 3](../01-ARCHITECTURE-AND-FSM.md), [07 mục 4–5](../07-DOCKER-COMPOSE-AND-INFRA.md), [schema.prisma](../reference/schema.prisma)

- [x] Migration đầu tiên tạo đủ các bảng của schema tham chiếu, tự chạy khi container khởi động, bằng user `node`, trên named volume mới.
- [x] `user:set <username>` hỏi mật khẩu (tối thiểu 12 ký tự), lưu bằng `argon2id`. Chạy lại với user đã có thì đổi mật khẩu và thu hồi mọi grant của người đó.
- [x] `project:add` lưu URL đã chuẩn hóa. Bốn cách viết URL của một repo (01 mục 3) ra cùng một project. Token trong URL không có trong DB hay log.
- [x] `db:backup` tạo được file mở được khi server vẫn đang chạy.
- [x] Có sẵn công cụ test dùng lại được ở ticket sau: mở **nhiều tiến trình** trên cùng một file SQLite tạm.

## Ghi chú

Nếu thư viện `argon2` có script cài đặt thì phải thêm vào `allowBuilds`, nếu không pnpm sẽ chặn.

## Comments

Xong sau 2 vòng (vòng 1: reviewer bắt lỗi `slug` trùng giữa hai host khác nhau; vòng 2 đạt). Khác spec: `slug` của project gồm host, port, đường dẫn và 8 ký tự băm, vì `Project.slug` là duy nhất; `project:add` báo lỗi rõ ràng khi trùng thay vì lỗi Prisma thô.
