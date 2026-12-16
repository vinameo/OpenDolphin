# OpenDolphin

OpenDolphin - Orchestration Application for development software.

Đặc tả: [specs/](specs/00-INDEX-AND-BUILD-PLAN.md). Ticket: [specs/tickets/](specs/tickets/).

## Chạy

```bash
./run-local.sh
```

Lần đầu, script tự tạo `.env` từ `.env.example` với quyền `0600` và `JWT_SECRET` ngẫu nhiên, dựng cụm Docker Compose, kiểm tra `/healthz` rồi hỏi tạo tài khoản `admin` (tối thiểu 12 ký tự) nếu database chưa có user nào. Chạy không có terminal tương tác hoặc thêm `--no-prompt` thì script in lệnh tạo tài khoản thay vì chờ stdin.

Các lệnh phụ: `./run-local.sh status`, `logs`, `stop`, `down [--volumes]`, `help`. Chạy lại lần hai giữ nguyên `.env` và dữ liệu cũ.

Mở http://localhost:8787/connect/login.

## Phát triển

Cần Node 24 trở lên và pnpm.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:compose         # dựng cả cụm Docker ở cổng 18787 rồi tự xóa
```
