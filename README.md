# OpenDolphin

OpenDolphin - Orchestration Application for development software.

Đặc tả: [specs/](specs/00-INDEX-AND-BUILD-PLAN.md). Ticket: [.scratch/opendolphin-mvp/issues/](.scratch/opendolphin-mvp/issues/).

## Chạy

```bash
cp .env.example .env      # điền JWT_SECRET: openssl rand -hex 32
docker compose up -d --build --wait
```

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
