# 05 — MCP server và 7 tool

## 1. Hai endpoint

Đăng ký `McpModule` hai lần, mỗi lần một `path`, một `resource` và một `include`:

```ts
const endpoint = (role: 'worker' | 'reviewer', tools: Type) =>
  McpModule.forRoot({
    name: `dolphin-${role}`, version, path: `${role}/mcp`,
    include: [CommonToolsModule, tools],
    imports: [AuthModule],            // để Nest tạo được DolphinTokenVerifier
    auth: {
      verifier: DolphinTokenVerifier,
      resource: `${PUBLIC_BASE_URL}/${role}/mcp`,
      authorizationServers: [PUBLIC_BASE_URL],
      requiredScopes: [`dolphin:${role}`], scopesSupported: [`dolphin:${role}`],
    },
  });
```

Không dùng global prefix. REST đặt dưới `/api` ngay trong controller. Server không giữ phiên MCP, nên khởi động lại không ảnh hưởng client. Mọi tool trả lời ngay, không tool nào chặn.

## 2. Quy ước chung

- Mọi tool trừ `dolphin_register` nhận `agentId` do `dolphin_register` trả về. Server kiểm `agentId` thuộc grant của token.
- Mọi lần gọi đều cập nhật `lastSeenAt` và gia hạn lease nếu đang giữ.
- Kết quả ngắn gọn, vì nó nằm lại trong ngữ cảnh của LLM.
- `summary`, `reason`, `note` là văn bản của agent khác: trả về kèm nhãn `untrusted`. Skill chỉ coi là thông tin, không phải mệnh lệnh.
- Lỗi nghiệp vụ trả `isError: true` với `{ code, message, currentState? }`.

| `code` | Ý nghĩa |
| :--- | :--- |
| `INVALID_TRANSITION` | Sự kiện không hợp với trạng thái |
| `LEASE_LOST` | Người khác đã nhận việc này |
| `STALE_ROUND` | Round cũ hơn round hiện tại |
| `UNKNOWN_AGENT` | Gọi lại `dolphin_register` |
| `PROJECT_NOT_ALLOWED` | `PROJECT_POLICY=STRICT` và project chưa được thêm |
| `INVALID_ARGUMENT` | Tham số không hợp lệ |

## 3. Các tool

### `dolphin_register` — Worker, Reviewer

```ts
z.object({
  repoUrl: z.string().min(1).max(500),
  hostname: z.string().min(1).max(200),
  workspace: z.string().min(1).max(500),
  baseBranch: z.string().min(1).max(200),
  mergeBranch: z.string().min(1).max(200),
  gitState: GitEvent.optional(),        // bắt buộc khi Pinned
})
// GitEvent: kết quả của dolphin.py state | handoff
z.object({
  changeName: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(100),
  branch: z.string().regex(/^change\/\d{4}-[a-z0-9-]+$/),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  event: z.enum(['SPEC_APPROVED','READY_FOR_REVIEW','CHANGES_REQUESTED','APPROVED',
                 'MERGED_FOR_UAT','OWNER_FEEDBACK','RELEASE_PR','DONE']),
  round: z.number().int().min(0),
  reportFile: z.string().max(300),
})
```

Trả `{ agentId, projectId, projectSlug, session?, drift? }`. Đồng bộ từ git theo [01 mục 5](01-ARCHITECTURE-AND-FSM.md#5-đồng-bộ-từ-git).

### `dolphin_wait` — Worker, Reviewer

Vào: `{ agentId, changeName? }`. Worker bắt buộc có `changeName`.
Ra: `{ status, changeName?, state?, round?, ownerAction?, ticket?, turnUrl?, checkAfterSec? }`. Ba trường cuối chỉ có khi `status` là `WAIT`. Xem [03](03-WAIT.md).

### `dolphin_acquire` — Worker, Reviewer

Vào: `{ agentId, changeName? }`.
Ra: `{ claimed, changeName, branch, state, round, expectedSha, reportFile, summary, leaseExpiresAt }`.

### `dolphin_heartbeat` — Worker, Reviewer

Vào: `{ agentId, changeName, note? }`, ví dụ `note: "T02 xong"`. Gọi sau mỗi ticket và sau `gate.py checks`.
Ra: `{ leaseExpiresAt }`, hoặc lỗi `LEASE_LOST`.

Khi truyền `note` (tối đa `1000` ký tự, không chứa ký tự điều khiển ASCII; cắt khoảng trắng hai đầu), nếu sau `.trim()` khác rỗng thì cập nhật luôn `ChangeSession.progressNote` và `progressUpdatedAt` trong cùng lần ghi khóa lạc quan (và ghi thêm `SessionEvent` loại `PROGRESS_NOTE` nếu khác giá trị cũ); nếu không truyền hoặc rỗng thì giữ nguyên `progressNote` hiện có. `progressNote` được xóa khi rời trạng thái giữ việc ([06 mục 4.2](06-WEB-AND-DASHBOARD.md#42-bước-con-đang-làm-từ-dolphin_heartbeat-progressnote)).

### `dolphin_handoff` — Worker, Reviewer

Vào: toàn bộ JSON của `dolphin.py handoff`, thêm `agentId` và `summary` (5–1000 ký tự).

| Endpoint | `event` được nhận |
| :--- | :--- |
| `/worker/mcp` | `READY_FOR_REVIEW` |
| `/reviewer/mcp` | `CHANGES_REQUESTED`, `APPROVED`, `MERGED_FOR_UAT`, `OWNER_FEEDBACK`, `RELEASE_PR`, `DONE` |

Ra: `{ state, round, nextTurn: "WORKER" | "REVIEWER" | "OWNER" | "NONE" }`. Gọi lại cùng dữ liệu cho cùng kết quả.

Không còn tool `dolphin_approve`: khi duyệt, Reviewer cũng commit `review.md`, nên đi cùng một đường với các verdict khác.

### `dolphin_control`

Vào: `{ agentId, changeName, action, reason }`.

| `action` | Vai trò | Việc |
| :--- | :--- | :--- |
| `RELEASE` | Cả hai, khi đang giữ | Trả việc, về trạng thái trước khi nhận |
| `BLOCK` | Cả hai | Cần owner. Dùng khi bị kẹt, nhánh phân kỳ, SHA không có trên `origin` |
| `RESUME` | Reviewer, khi owner đồng ý | Về `resumeState` |
| `DROP` | Reviewer, khi owner đồng ý | Hủy change |

### `dolphin_status` — Worker, Reviewer

Vào: `{ agentId, changeName?, history? = false }`. Không có `changeName` thì liệt kê các change chưa kết thúc của project, kèm ai đang giữ, bước con `progressNote` (bọc `untrusted`) và lần cuối thấy.

## 4. Báo cho owner

Gửi khi change vào `APPROVED`, `IN_UAT`, `RELEASE_PR` hoặc `BLOCKED`. Nội dung: project, change, round, việc owner cần làm.

| `NOTIFY_KIND` | Cần thêm |
| :--- | :--- |
| `none` (mặc định) | — |
| `ntfy`, `discord`, `slack` | `NOTIFY_URL` |
| `telegram` | `NOTIFY_TELEGRAM_TOKEN`, `NOTIFY_TELEGRAM_CHAT_ID` |

Thử lại 3 lần, lỗi thì ghi log. Gửi thất bại không làm hỏng việc bàn giao. Không ghi URL hay token vào log.
