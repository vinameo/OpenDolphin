# 01 — Kiến trúc và máy trạng thái

## 1. Tổng thể

```text
 Cửa sổ Coder (SoHocVu)                     Cửa sổ Reviewer (SoHocVu-Review)
 skill kit + gate.py + dolphin.py           skill kit + gate.py + dolphin.py
      │            │                              │             │
      │ git        │ MCP /worker/mcp              │ /reviewer/mcp  git │
      ▼            └──────────────┐   ┌───────────┘             ▼
  GitHub origin                   ▼   ▼                   GitHub origin
                               Nginx :8787
                                    │
                              NestJS server ──► webhook báo owner
                                    │
                                 SQLite
```

Agent gọi tool qua MCP. Riêng việc chờ tới lượt do `dolphin.py wait` làm ở chế độ nền, qua `GET /api/turn` ([03](03-WAIT.md)).

Server **không nối tới GitHub**. Máy nào cũng đã có quyền git để làm việc, nên việc kiểm commit nằm ở máy đó:

| Câu hỏi | Ai trả lời |
| :--- | :--- |
| Commit đã lên `origin` chưa? | Bên giao: `dolphin.py handoff` fetch rồi mới đọc SHA từ `origin` |
| SHA có đúng không? | Bên nhận: `dolphin.py acquire` từ chối SHA không nằm trên nhánh ở `origin` |
| Review có đụng vào code không? | `dolphin.py handoff` của Reviewer chặn file ngoài phạm vi |
| Agent có còn đang làm không? | Lease và `lastSeenAt`, cập nhật mỗi lần agent gọi tool |

Giới hạn chấp nhận: agent cố tình sửa kết quả của script thì server không biết ngay. Bên nhận sẽ phát hiện khi acquire và chuyển change sang `BLOCKED`.

## 2. Vai trò

| OpenDolphin | Kit (`workflow.toml`) | Skill của kit |
| :--- | :--- | :--- |
| `WORKER` | `[agents.coder]` | `openspec-apply-change`, `coder-verify-change`, `coder-fix-review` |
| `REVIEWER` | `[agents.reviewer]` | `review-change`, `reviewer-merge-change`, `owner-feedback`, `release-change` |
| *(chưa kết nối)* | `[agents.designer]` | Claude Code; làm bước 1–3, push thẳng lên nhánh change |
| Owner | `owner` | Con người, nhận webhook |

Designer chưa cần kết nối: khi Coder hoặc Reviewer bắt đầu, trạng thái được đọc từ git (mục 5). Nếu sau này muốn Designer tự đánh thức Coder thì thêm `/designer/mcp` theo đúng mẫu hai endpoint kia.

## 3. Định danh

- **Project:** URL repo đã chuẩn hóa. `git@github.com:Org/Demo.git`, `https://user:token@github.com/org/demo`, `ssh://git@github.com/org/demo/` đều thành `github.com/org/demo`. Bỏ user, mật khẩu, cổng mặc định, `.git`, `/` cuối; chuyển chữ thường. Không lưu URL gốc.
- **ChangeSession:** `(project, changeName)`. `changeName` là tên kebab-case, không gồm số. Nhánh là `change/NNNN-<name>`.
- **AgentInstance:** `(grant, hostname, đường dẫn đầy đủ của checkout)`. Nhiều cửa sổ có thể dùng chung một grant, nên **lease gắn với AgentInstance**, không gắn với grant.

Một cửa sổ chỉ giữ **một change** tại một thời điểm, vì một checkout chỉ đứng ở một nhánh.

## 4. Trạng thái

| Trạng thái | Bước của kit | Tới lượt |
| :--- | :--- | :--- |
| `READY_TO_BUILD` | 3, spec đã duyệt | Worker |
| `BUILDING` | 4–5 | Worker đang giữ |
| `READY_FOR_REVIEW` | 5 xong | Reviewer |
| `REVIEWING` | 6 | Reviewer đang giữ |
| `CHANGES_REQUESTED` | 6 → 7 | Worker |
| `OWNER_FEEDBACK` | 10a | Worker |
| `FIXING` | 7 → 5 | Worker đang giữ |
| `APPROVED` | 8 | Owner: cho merge để UAT? |
| `IN_UAT` | 9–10 | Owner: thử trên merge branch |
| `RELEASE_PR` | 10b | Owner: merge PR |
| `BLOCKED` | stop rule, bị kẹt | Owner |
| `DONE`, `DROPPED` | — | Kết thúc |

### Chuyển trạng thái

| Từ | Sự kiện | Ai gọi | Sang |
| :--- | :--- | :--- | :--- |
| `READY_TO_BUILD` | acquire | Worker | `BUILDING` |
| `CHANGES_REQUESTED`, `OWNER_FEEDBACK` | acquire | Worker | `FIXING` |
| `READY_FOR_REVIEW` | acquire | Reviewer | `REVIEWING` |
| `BUILDING`, `FIXING` | `READY_FOR_REVIEW` | Worker | `READY_FOR_REVIEW` |
| `REVIEWING` | `CHANGES_REQUESTED`, dưới 3 lần liên tiếp | Reviewer | `CHANGES_REQUESTED` |
| `REVIEWING` | `CHANGES_REQUESTED`, lần thứ 3 liên tiếp | Reviewer | `BLOCKED` |
| `REVIEWING` | `APPROVED` | Reviewer | `APPROVED` |
| `APPROVED` | `MERGED_FOR_UAT` | Reviewer | `IN_UAT` |
| `APPROVED`, `IN_UAT`, `RELEASE_PR` | `OWNER_FEEDBACK` | Reviewer | `OWNER_FEEDBACK` |
| `IN_UAT` | `RELEASE_PR` | Reviewer | `RELEASE_PR` |
| `RELEASE_PR` | `DONE` | Reviewer | `DONE` |
| Mọi trạng thái chưa kết thúc | `BLOCK` | Worker, Reviewer | `BLOCKED` |
| `BLOCKED` | `RESUME` | Reviewer | `resumeState` |
| Mọi trạng thái chưa kết thúc | `DROP` | Reviewer | `DROPPED` |

Mọi cặp không có trong bảng đều bị từ chối với `INVALID_TRANSITION`, kèm trạng thái hiện tại.

**Sửa lại sau khi đã giao.** Lịch sử SoHocVu có nhiều commit `owner feedback round N` và `review round N` liên tiếp cho cùng một round. Vì vậy, gửi lại **cùng sự kiện, cùng round** khi bên kia chưa acquire thì chỉ cập nhật `expectedSha`, trạng thái giữ nguyên.

**Stop rule.** `consecutiveRejects` tăng một lần cho mỗi round bị trả lại, về 0 khi `APPROVED`, `OWNER_FEEDBACK` hoặc `RESUME`. Ngưỡng là `STOP_RULE_ROUNDS=3`, theo `review-change`.

**Bổ sung khi làm ticket 12:**

- `BLOCK` khi đang `BUILDING`, `FIXING`, `REVIEWING`: `resumeState` là trạng thái **trước khi nhận**, giống `RELEASE`, để việc được nhận lại bình thường.
- `BLOCK` khi đã `BLOCKED`: không đổi gì, trả trạng thái hiện tại. Nếu không, `resumeState` sẽ thành `BLOCKED` và không gỡ ra được.

**Hai nút owner cần:** "Yêu cầu sửa lại" là `OWNER_FEEDBACK` (skill `owner-feedback` ghi `feedback.md`), "Hủy change" là `DROP`. Chưa có Dashboard thì owner nói với Reviewer, đúng như kit đang làm.

## 5. Đồng bộ từ git

`dolphin_register` nhận `gitState`, là kết quả của `dolphin.py state <name>`:

1. Chưa có session: tạo mới với trạng thái suy từ git. Nhờ vậy change đang làm dở cũng dùng được ngay.
2. Đã có, và git nói khác: nếu **không ai đang giữ lease** thì cập nhật theo git, ghi sự kiện `SYNCED_FROM_GIT`. Đang có lease thì giữ nguyên và trả `drift` để agent báo người dùng.
3. `BLOCKED` và `DROPPED` không bị git ghi đè.

| Sự kiện từ git | Trạng thái |
| :--- | :--- |
| `SPEC_APPROVED` | `READY_TO_BUILD` |
| `MERGED_FOR_UAT` | `IN_UAT` |
| Các sự kiện còn lại | Trạng thái cùng tên |

**Bổ sung khi làm ticket 09:**

- Đang làm mà chưa push gì thì git vẫn nói sự kiện cũ. Đó **không** phải lệch: `BUILDING` khớp `SPEC_APPROVED`; `REVIEWING` khớp `READY_FOR_REVIEW`; `FIXING` khớp `CHANGES_REQUESTED` và `OWNER_FEEDBACK`, khi cùng round. Nếu không có quy tắc này, mở lại cửa sổ giữa round sẽ bị dừng vì `drift`.
- Chính mình đang giữ và git đã đi trước (đã push nhưng chưa kịp bàn giao): cập nhật theo git như khi không ai giữ.

## 6. Lease

- Thời hạn `LEASE_MINUTES=120`. Trong 41 khoảng chờ đo được ở SoHocVu, 17 khoảng dài hơn 30 phút, nên lease 30 phút là quá ngắn. Các khoảng này gồm cả lúc máy nghỉ nên chỉ là cận trên.
- Mọi lần gọi tool của người đang giữ đều gia hạn lease. `dolphin_heartbeat` dùng khi làm lâu mà không gọi tool nào khác.
- Cùng AgentInstance khởi động lại: nhận lại **ngay**, không chờ hết hạn.
- AgentInstance khác: chỉ nhận được khi lease đã hết hạn.
- Người giữ cũ quay lại sau khi đã mất lease: `LEASE_LOST`. Skill phải dừng, không push tiếp.

## 7. Chọn change

- **Pinned:** truyền `changeName`, chỉ theo change đó.
- **Pool:** Reviewer không truyền `changeName`, nhận change chờ lâu nhất theo `readyAt`. Nhận rồi thì **bám change đó** tới khi đến lượt owner. Kit yêu cầu mỗi change một cuộc trò chuyện riêng, nên change tiếp theo phải mở cuộc trò chuyện mới.
