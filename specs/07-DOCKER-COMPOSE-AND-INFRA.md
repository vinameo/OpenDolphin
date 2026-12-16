# 07 — Docker Compose và hạ tầng

Hai container (server, web), chỉ Nginx mở cổng ra ngoài, mặc định `127.0.0.1:8787`.

## 1. `.env.example`

```env
# http chỉ dùng được với localhost. Nhiều máy: https://<máy>.<tailnet>.ts.net
PUBLIC_BASE_URL=http://localhost:8787
APP_BIND=127.0.0.1
APP_PORT=8787

# Bắt buộc, không có mặc định. Tạo bằng: openssl rand -hex 32
JWT_SECRET=

OAUTH_ALLOWED_REDIRECTS=https://antigravity.google/oauth-callback

# AUTO_REGISTER: repo mới được tự thêm. STRICT: chỉ repo thêm bằng CLI
PROJECT_POLICY=AUTO_REGISTER
LEASE_MINUTES=120
STOP_RULE_ROUNDS=3

# none | ntfy | discord | slack | telegram
NOTIFY_KIND=none
NOTIFY_URL=
NOTIFY_TELEGRAM_TOKEN=
NOTIFY_TELEGRAM_CHAT_ID=
```

Server từ chối khởi động khi `JWT_SECRET` ngắn hơn 32 ký tự hoặc là giá trị mẫu.

## 2. `docker-compose.yml`

```yaml
services:
  server:
    build: { context: ., dockerfile: apps/server/Dockerfile }
    restart: unless-stopped
    stop_grace_period: 15s
    volumes: ["data:/data"]
    environment:
      NODE_ENV: production
      PORT: "3000"
      PUBLIC_BASE_URL: ${PUBLIC_BASE_URL:?required}
      DATABASE_URL: file:/data/opendolphin.db
      JWT_SECRET: ${JWT_SECRET:?required}
      OAUTH_ALLOWED_REDIRECTS: ${OAUTH_ALLOWED_REDIRECTS:-https://antigravity.google/oauth-callback}
      PROJECT_POLICY: ${PROJECT_POLICY:-AUTO_REGISTER}
      LEASE_MINUTES: ${LEASE_MINUTES:-120}
      STOP_RULE_ROUNDS: ${STOP_RULE_ROUNDS:-3}
      NOTIFY_KIND: ${NOTIFY_KIND:-none}
      NOTIFY_URL: ${NOTIFY_URL:-}
      NOTIFY_TELEGRAM_TOKEN: ${NOTIFY_TELEGRAM_TOKEN:-}
      NOTIFY_TELEGRAM_CHAT_ID: ${NOTIFY_TELEGRAM_CHAT_ID:-}
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 30s

  web:
    build: { context: ., dockerfile: apps/web/Dockerfile }
    restart: unless-stopped
    depends_on:
      server: { condition: service_healthy }
    ports: ["${APP_BIND:-127.0.0.1}:${APP_PORT:-8787}:80"]
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://127.0.0.1/healthz"]
      interval: 10s
      timeout: 5s
      retries: 5

volumes:
  data:
```

Không cần file compose riêng cho lúc phát triển: chạy `prisma migrate dev` với `DATABASE_URL=file:./dev.db`.

## 3. `apps/web/nginx.conf`

```nginx
map $http_x_forwarded_proto $proxy_proto {
    default $http_x_forwarded_proto;
    ""      $scheme;
}

# "resolve": find the server again when its container is recreated with another address
upstream dolphin {
    zone dolphin 64k;
    resolver 127.0.0.11 valid=5s;
    server server:3000 resolve;
}

server {
    listen 80;
    server_name _;
    server_tokens off;
    root /usr/share/nginx/html;

    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;

    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $proxy_proto;

    # Không request nào dài quá 50 giây (/api/turn), dưới mức mặc định 60 giây của Nginx
    location ~ ^/(worker|reviewer)/mcp$ { proxy_pass http://dolphin; }
    location ~ ^/(\.well-known|oauth|api)/ { proxy_pass http://dolphin; }
    location = /healthz { proxy_pass http://dolphin; }

    # Trang web: /connect/login, /connect/consent
    location / {
        add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Referrer-Policy "no-referrer" always;
        try_files $uri /index.html;
    }
}
```

## 4. Dockerfile

**`apps/server`:** nhiều stage, `node:24-alpine`, chạy bằng user `node`. Không cài `git` hay `openssh`. `prisma` là dependency thường, vì container chạy `prisma migrate deploy` khi khởi động:

```dockerfile
RUN mkdir /data && chown node:node /data   # named volume mới nhận quyền này
USER node
CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy && exec node dist/main.js"]
```

`exec` để Node nhận `SIGTERM`: server trả `WAIT` cho mọi request `/api/turn` đang giữ rồi mới thoát. `dolphin.py wait` tự kết nối lại.

Nginx phải có `resolve` ở `upstream`: không có thì Nginx nhớ mãi địa chỉ cũ, và trả 502 khi container server được tạo lại với địa chỉ khác.

**`apps/web`:** build bằng Node, chạy bằng `nginx:stable-alpine`.

`.dockerignore`: `node_modules`, `dist`, file SQLite, `.git`, `.env*`, `specs`, `tests`, `.claude`, `.opencode`.

## 5. Chạy lần đầu

```bash
cp .env.example .env      # điền JWT_SECRET
docker compose up -d --build --wait
docker compose exec server node dist/cli.js user:set admin
```

Nhiều máy:

1. Trên máy chủ: `tailscale serve --bg 8787`.
2. Đặt `PUBLIC_BASE_URL=https://<máy>.<tailnet>.ts.net`, rồi `docker compose up -d`.
3. Đổi `PUBLIC_BASE_URL` làm mọi token cũ mất hiệu lực, vì `iss` và `aud` đổi. Các máy đăng nhập lại.

Sao lưu: `docker compose exec server node dist/cli.js db:backup`. Không chép thẳng file `.db` khi server đang chạy, vì dữ liệu mới có thể còn nằm ở file `-wal`. Mất dữ liệu cũng không mất việc, vì trạng thái dựng lại được từ git; chỉ mất lịch sử và phải đăng nhập lại.
