# 02 — Dữ liệu

SQLite, một file `/data/opendolphin.db` trên named volume. Schema: [`reference/schema.prisma`](reference/schema.prisma), đã kiểm với Prisma 7.10.1.

## 1. Vì sao SQLite

Chỉ có một server, khoảng 8 agent và vài lần ghi mỗi phút. SQLite bớt được một container, một mật khẩu và việc chờ database khởi động.

Đã thử trong `node:24-alpine`, mỗi agent là một tiến trình riêng cùng mở một file:

| Phép thử | Kết quả |
| :--- | :--- |
| 8 Reviewer cùng nhận 3 change, 3 lượt | Mỗi lượt đúng 3 người nhận được, không trùng |
| 5 tiến trình gửi cùng một bàn giao | 1 lần ghi, 4 lần nhận lại kết quả cũ |
| 8 tiến trình dùng cùng một authorization code | Đúng 1 lần thành công |
| 8 tiến trình, mỗi bên ghi 100 lần vào cùng một dòng | Đủ 800 lần. Trung vị khoảng 2 ms, lâu nhất 142 ms |

**Chuyển sang PostgreSQL** khi cần chạy từ 2 server trở lên. Cách khóa ở mục 3 không phụ thuộc loại database, nên chủ yếu chỉ đổi `provider`, adapter và tạo lại migration.

## 2. Cấu hình

`apps/server/prisma.config.ts`, vì Prisma 7 không nhận `url` trong schema:

```ts
import { defineConfig } from 'prisma/config';
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
```

`PrismaService`:

```ts
super({ adapter: new PrismaBetterSqlite3({ url: process.env.DATABASE_URL!, timeout: 5000 }) });
// onModuleInit: đọc được trong khi tiến trình khác đang ghi
await this.$queryRawUnsafe('PRAGMA journal_mode = WAL');
```

- Khóa ngoại đã bật sẵn.
- pnpm mặc định chặn script cài đặt, nên `pnpm-workspace.yaml` phải có:

  ```yaml
  allowBuilds: { better-sqlite3: true, prisma: true, "@prisma/engines": true }
  ```

  Thiếu `better-sqlite3`: server báo `Could not locate the bindings file`. Thiếu hai gói Prisma: `migrate deploy` báo `Can't write to …/@prisma/engines` khi chạy bằng user `node`. Ở pnpm 12, khóa cũ `onlyBuiltDependencies` không còn tác dụng.
- File phải nằm trên ổ đĩa của máy chạy Docker, không đặt trên ổ mạng.

## 3. Khóa lạc quan

`ChangeSession.version` tăng 1 ở **mọi** lần ghi, kể cả gia hạn lease. Quy tắc:

1. Đọc session và kiểm tra điều kiện, **ngoài** transaction.
2. `updateMany({ where: { id, version }, data: { …, version: { increment: 1 } } })`.
3. `count === 1` là thành công. `count === 0` là có người vừa ghi trước: quay lại bước 1. Quá 20 lần thì báo lỗi.

Cần ghi thêm bảng khác thì mở transaction và đặt lệnh `updateMany` này **đầu tiên**. Transaction đọc trước rồi mới ghi có thể bị SQLite trả `SQLITE_BUSY` khi tiến trình khác vừa ghi.

### Reviewer nhận việc

```ts
for (let i = 0; i < 20; i++) {
  const now = new Date();
  const mine = await db.changeSession.findFirst({
    where: { projectId, state: 'REVIEWING', holderId: agentId, ...byName } });
  const next = mine ?? await db.changeSession.findFirst({
    where: { projectId, ...byName, OR: [
      { state: 'READY_FOR_REVIEW' },
      { state: 'REVIEWING', OR: [{ holderId: null }, { leaseExpiresAt: { lt: now } }] }] },
    orderBy: [{ readyAt: 'asc' }, { id: 'asc' }] });
  if (!next) return null;
  const { count } = await db.changeSession.updateMany({
    where: { id: next.id, version: next.version },
    data: { state: 'REVIEWING', holderId: agentId,
            leaseExpiresAt: new Date(+now + leaseMs), version: { increment: 1 } } });
  if (count === 1) return next.id;
}
```

`byName` là `{ changeName }` khi Pinned, `{}` khi Pool. Tìm `mine` trước để máy vừa khởi động lại lấy lại đúng việc đang dở.

### Worker nhận việc

Luôn có `changeName`. Cùng cách khóa, theo bảng:

| Trạng thái | Điều kiện | Sang |
| :--- | :--- | :--- |
| `READY_TO_BUILD` | — | `BUILDING` |
| `CHANGES_REQUESTED`, `OWNER_FEEDBACK` | — | `FIXING` |
| `BUILDING`, `FIXING` | Chính mình đang giữ, hoặc lease hết hạn | Giữ nguyên, gia hạn |
| Khác | — | `claimed: false` kèm trạng thái |

**Bổ sung so với spec, ghi khi làm ticket 10:**

- Mỗi lần nhận việc làm đổi trạng thái phải ghi `SessionEvent` loại `ACQUIRED` kèm `fromState`, vì `RELEASE` cần biết `FIXING` đến từ `CHANGES_REQUESTED` hay `OWNER_FEEDBACK`.
- Trạng thái đang giữ nhưng không có người giữ (`holderId` trống) được coi như lease đã hết hạn, cho cả Worker và Reviewer.

### Bàn giao

1. `dedupeKey = sessionId:event:round:commitSha` đã có: trả kết quả hiện tại, không báo lỗi. Đây là trường hợp mất response rồi gọi lại.
2. Nếu trạng thái là `BUILDING`, `FIXING`, `REVIEWING`: người gọi phải là `holderId`. Lease hết hạn nhưng chưa ai lấy thì vẫn chấp nhận. Người khác đã lấy thì `LEASE_LOST`.
3. `round` nhỏ hơn round hiện tại: `STALE_ROUND`.
4. Áp bảng chuyển trạng thái ở [01](01-ARCHITECTURE-AND-FSM.md#4-trạng-thái).
5. Một transaction: `updateMany` có `version` (đổi `state`, `round`, `expectedSha`, `reportFile`, `summary`, xóa lease; đặt `readyAt` chỉ khi trạng thái đổi), rồi tạo `SessionEvent`. `count === 0` hoặc trùng `dedupeKey` (`P2002`): hủy transaction, quay lại bước 1.

> Bổ sung khi làm ticket 11: code kiểm bảng chuyển trạng thái (bước 4) trước lease và round (bước 2, 3). Cặp ngoài bảng luôn trả `INVALID_TRANSITION` kèm trạng thái hiện tại, kể cả khi round cũ; chỉ khác ở mã lỗi nào được trả, không ghi gì thêm. Gửi lại cùng sự kiện phải cùng round hiện tại mới được coi là gửi lại (chỉ đổi `expectedSha`).

Sau khi commit mới gọi `ChangeEventBus.publish()` và gửi thông báo. Nếu server chết ngay giữa hai bước, bên chờ vẫn tự thấy nhờ kiểm tra lại định kỳ.

## 4. Vài điểm của schema

| Điểm | Lý do |
| :--- | :--- |
| `AgentInstance` giữ lease, không phải grant | Nhiều cửa sổ có thể chung một grant |
| `AgentInstance.waitTicketHash` | Vé để script chờ tới lượt ([03 mục 3](03-WAIT.md#3-vé-chờ)) |
| `AgentInstance.projectId` | Project mà cửa sổ đã đăng ký; `dolphin_status` chỉ liệt kê change của project này (ticket 09) |
| `RefreshToken` là bảng riêng | Hai cửa sổ dùng chung file token có thể refresh cùng lúc |
| `OAuthClient` không có hạn | Client phải sống lâu hơn refresh token của nó |
| `OAuthRequest` | Lần đăng nhập đang dở và authorization code ([04 mục 3](04-AUTH-OAUTH21.md#3-lần-đăng-nhập-đang-dở)) |
| `readyAt` riêng cho thứ tự chờ | `updatedAt` đổi theo mọi lần ghi, làm change bị đẩy xuống cuối hàng |
| `ChangeSession.progressNote` | Ghi chú bước con mới nhất từ `dolphin_heartbeat` (`progressUpdatedAt`), xóa khi rời trạng thái giữ việc ([06 mục 4.2](06-WEB-AND-DASHBOARD.md#42-bước-con-đang-làm-từ-dolphin_heartbeat-progressnote)) |
| `SessionEvent` | Lịch sử đầy đủ (gồm cả `PROGRESS_NOTE`), `dedupeKey` giúp gọi lại không gây hại |
| `AdminSession` | Phiên đăng nhập Dashboard của Admin, chỉ lưu `sha256`, tách rời `JWT_SECRET` ([06 mục 3](06-WEB-AND-DASHBOARD.md#3-xác-thực-admin-và-bảo-vệ-api)) |

## 5. CLI quản trị

Các lệnh quản trị chạy trực tiếp trên máy chủ (song song với Dashboard ở [06](06-WEB-AND-DASHBOARD.md)):

```bash
docker compose exec server node dist/cli.js user:set <username>      # hỏi mật khẩu, tối thiểu 12 ký tự
docker compose exec server node dist/cli.js project:add <repo-url> --base production --merge develop
docker compose exec server node dist/cli.js session:list [--project <slug>]
docker compose exec server node dist/cli.js session:release <slug> <change>   # gỡ lease đang kẹt
docker compose exec server node dist/cli.js grant:list
docker compose exec server node dist/cli.js grant:revoke <grant-id>
docker compose exec server node dist/cli.js db:backup                # VACUUM INTO /data/backup/<ngày giờ>.db
```

CLI là tiến trình riêng, không báo được sự kiện cho server đang chạy. Agent đang chờ sẽ thấy thay đổi ở lần kiểm tra lại kế tiếp, chậm tối đa 30 giây.

Đổi mật khẩu thì thu hồi mọi grant và xóa mọi phiên `AdminSession` của người đó. Mật khẩu băm bằng `argon2id`.
