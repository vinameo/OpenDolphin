# 01: Khung dự án chạy được bằng một lệnh

**What to build:** `docker compose up -d --build --wait` dựng lên hai container khỏe. Mở `localhost:8787/connect/login` thấy trang web (nội dung tạm), gọi `/healthz` thấy server NestJS trả lời. Thiếu cấu hình thì server không chạy và nói rõ thiếu gì.

**Blocked by:** Không có, làm được ngay

**Status:** done

**Spec:** [00 mục 4–5](../../../specs/00-INDEX-AND-BUILD-PLAN.md), [07](../../../specs/07-DOCKER-COMPOSE-AND-INFRA.md), [09 mục 1](../../../specs/09-ACCEPTANCE-CHECKLIST.md)

- [x] Hai container `healthy` với đúng các lệnh ở 07 mục 5 (trừ `user:set`, thuộc ticket 02).
- [x] Thiếu `JWT_SECRET`, `JWT_SECRET` dưới 32 ký tự hoặc là giá trị mẫu, `PUBLIC_BASE_URL` là `http` với host ngoài localhost: server không khởi động, log nêu đúng tên biến và lý do.
- [x] `/connect/login` và `/connect/consent` trả trang web, có `frame-ancestors 'none'`. `/oauth/*`, `/.well-known/*`, `/api/*`, `/worker/mcp`, `/reviewer/mcp` tới NestJS (lúc này 404 của NestJS là đúng).
- [x] Image server chạy bằng user `node` và không có `git`.
- [x] `docker compose stop` dừng server ngay nhờ `SIGTERM`, không đợi hết 15 giây.
- [x] Từ thư mục gốc có một lệnh cho mỗi việc: build, kiểm tra kiểu, test. Có ít nhất một test chạy được cho server.

## Ghi chú

Ghim phiên bản theo bảng ở 00 mục 4. Thêm `.scratch` và `.claude` vào `.dockerignore`.

## Comments

- Nginx thêm `upstream … resolve` so với spec ban đầu, vì nếu không sẽ trả 502 khi container server đổi địa chỉ. Đã cập nhật 07 mục 3–4.
- `packages/shared` chưa tạo vì chưa có gì dùng chung. Tạo ở ticket đầu tiên cần tới.
- `DATABASE_URL` mới được kiểm tra, chưa dùng. Các biến `NOTIFY_*` chưa được kiểm tra, thuộc ticket 13.
