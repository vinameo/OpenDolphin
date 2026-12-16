# OpenDolphin — Đặc tả

OpenDolphin báo cho đúng cửa sổ agent biết **đã tới lượt mình**, trong quy trình [OpenSpec-Workflow-Kit](https://github.com/vinameo/OpenSpec-Kit) đang chạy thật (ví dụ: `SoHocVu` là Coder, `SoHocVu-Review` là Reviewer). Trước đây người dùng phải tự sang từng cửa sổ gõ "review change…", "fix review…".

## 1. Ai giữ phần nào

| Phần | Nguồn sự thật |
| :--- | :--- |
| Code, spec, kết quả từng round | **Git** (`openspec/changes/<name>/`) |
| Chất lượng bàn giao có đạt không | **`gate.py`** của kit |
| Tới lượt ai, ai đang giữ việc | **OpenDolphin** (SQLite) |
| Kiến thức lâu dài (decisions, gotchas, debrief) | **ai-memory**, giữ nguyên |

OpenDolphin chỉ thay phần **tin nhắn** của ai-memory (`memory_message_send`). Khi OpenDolphin và git khác nhau, **git thắng**.

## 2. Mục lục

| File | Nội dung |
| :--- | :--- |
| [01](01-ARCHITECTURE-AND-FSM.md) | Kiến trúc, vai trò, máy trạng thái, lease |
| [02](02-DATABASE.md) | SQLite, bảng dữ liệu, khóa lạc quan |
| [03](03-WAIT.md) | Chờ tới lượt bằng lệnh nền, vé chờ, khi nào mới cần cache hay Redis |
| [04](04-AUTH-OAUTH21.md) | OAuth 2.1, hai URL theo vai trò |
| [05](05-MCP-SERVER-AND-TOOLS.md) | 7 MCP tool |
| [06](06-WEB-AND-DASHBOARD.md) | Trang đăng nhập, đồng ý và Dashboard theo dõi tiến trình |
| [07](07-DOCKER-COMPOSE-AND-INFRA.md) | Docker Compose, Nginx, biến môi trường |
| [08](08-KIT-INTEGRATION-AND-SKILLS.md) | Script Git, skill, thay đổi cần có trong kit |
| [09](09-ACCEPTANCE-CHECKLIST.md) | Tiêu chí nghiệm thu |
| [tickets/](tickets/) | Các ticket để code, mỗi ticket một file |
| [scripts/dolphin/dolphin.py](../scripts/dolphin/dolphin.py) | Script Git và chờ tới lượt. Phần Git đã thử trên lịch sử SoHocVu |
| [reference/schema.prisma](reference/schema.prisma) | Schema, đã kiểm với Prisma 7.10.1 và SQLite |

## 3. Quyết định đã chốt

| # | Quyết định | Lý do |
| :--- | :--- | :--- |
| D1 | Mỗi vai trò một URL: `/worker/mcp`, `/reviewer/mcp`. Vai trò lấy từ URL, không chọn trên màn hình | Hai cửa sổ trên cùng máy có token riêng, không nhầm vai trò |
| D2 | Theo đúng quy trình kit: nhánh `change/NNNN-<name>`, `review.md`, `gate.py sync`, UAT trên merge branch | Đây là quy trình đang chạy |
| D3 | **Server không truy cập Git**, không giữ PAT, SSH key hay `gh auth` | Máy agent đã có quyền git: bên giao tự kiểm, bên nhận kiểm lại |
| D4 | Sự kiện và số round do script đọc từ git, LLM không tự khai | Tránh khai sai |
| D5 | **SQLite với khóa lạc quan**, không có cache. Đây là nơi duy nhất giữ trạng thái | Một server, khoảng 8 agent. Đã thử tranh chấp nhiều tiến trình: [02 mục 1](02-DATABASE.md#1-vì-sao-sqlite) |
| D6 | Script viết bằng Python như kit, không viết Bash | Chạy được trên Windows, sau này khỏi viết thêm file `.bat` |
| D7 | Không thêm `[skip ci]` | CI của SoHocVu chỉ chạy ở PR và khi push `develop`/`production`, không chạy ở nhánh change |
| D8 | Một tài khoản admin. Token của agent không có quyền admin | Dashboard làm sau vẫn tách quyền |
| D9 | Không có tài khoản hay mật khẩu mặc định | Tạo bằng lệnh CLI |
| D10 | **Không dùng Redis.** Chạy đúng một container server | Một server thì báo sự kiện trong bộ nhớ là đủ. Điều kiện để thêm lại: [03 mục 7](03-WAIT.md#7-khi-nào-mới-cần-cache-hay-redis) |
| D11 | **Chờ tới lượt bằng lệnh nền** `dolphin.py wait`, dự phòng bằng hẹn giờ. `dolphin_wait` trả lời ngay | Không tốn token khi chờ, không vướng giới hạn thời gian của tool call: [03 mục 5](03-WAIT.md#5-vì-sao-chọn-cách-này) |

## 4. Công nghệ

| Phần | Bản dùng |
| :--- | :--- |
| Node.js, pnpm workspace | Node 24 LTS, ESM (`"type": "module"`) |
| NestJS | 12 |
| `@nestjs/mcp` | 1.x, cùng `@modelcontextprotocol/server` 2.x |
| Prisma | `prisma` và `@prisma/client` **cùng ghim 7.10.1**, kèm `@prisma/adapter-better-sqlite3`. Không cài `latest`: tag đó của CLI đang là 8.0.0-rc |
| Zod | 4 |
| SQLite | Đi kèm `better-sqlite3` 12 |
| Web | React 19, Vite, Tailwind |

## 5. Cấu trúc thư mục

```text
opendolphin/
├── docker-compose.yml, .env.example, pnpm-workspace.yaml
├── packages/shared/src/      # enum, Zod schema dùng chung
├── apps/server/
│   ├── prisma/schema.prisma, prisma.config.ts
│   └── src/
│       ├── main.ts, cli.ts
│       ├── config/           # kiểm tra env bằng Zod
│       ├── prisma/
│       ├── auth/             # OAuth server, McpTokenVerifier
│       ├── projects/         # chuẩn hóa URL repo
│       ├── coordinator/      # FSM, SessionRepository, TurnController (/api/turn), ChangeEventBus
│       ├── notifications/
│       └── mcp/              # common/ worker/ reviewer/
├── apps/web/                 # trang đăng nhập, đồng ý và Dashboard
└── scripts/dolphin/          # dolphin.py và 2 skill, để đưa vào kit
```

## 6. Các phase

Mỗi phase phải build và test đạt rồi mới sang phase sau.

1. **Khung dự án:** monorepo, Docker Compose, Nginx, kiểm tra env, `/healthz`.
2. **Dữ liệu:** schema, migration, CLI tạo admin.
3. **OAuth và trang web:** discovery, DCR, đăng nhập, đồng ý, token, refresh, thu hồi.
4. **Điều phối:** FSM, lease, vé chờ và `/api/turn`, thông báo cho owner.
5. **MCP:** hai endpoint, 7 tool.
6. **Nối vào kit:** `dolphin.py`, hai skill, chạy thật một change của SoHocVu.
7. **Mở rộng:** Dashboard ([06 mục 2–7](06-WEB-AND-DASHBOARD.md#2-đường-dẫn-và-bố-cục-dashboard)); làm sau: endpoint cho Designer, CIMD, TOTP.

Sau phase 5 phải thử với Antigravity thật trước khi làm phase 6, vì [04 mục 7](04-AUTH-OAUTH21.md#7-cần-thử-với-antigravity-thật) còn điểm tài liệu Antigravity không nói rõ.
