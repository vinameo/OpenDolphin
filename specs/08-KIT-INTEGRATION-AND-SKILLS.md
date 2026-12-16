# 08 — Nối vào OpenSpec-Workflow-Kit

Nguyên tắc: OpenDolphin **không viết lại** skill nào của kit. Hai skill mới chỉ là vòng lặp: chờ, nhận việc, gọi đúng skill của kit, bàn giao.

## 1. `dolphin.py`

Mã nguồn: [`scripts/dolphin/dolphin.py`](../scripts/dolphin/dolphin.py). Đặt tại `openspec/scripts/`, cạnh `wfconfig.py`. Chỉ dùng thư viện chuẩn, Python 3.11+ như kit.

| Lệnh | Việc |
| :--- | :--- |
| `info` | Tham số cho `dolphin_register`. Vai trò lấy theo tên thư mục trong `workflow.toml` |
| `state <name>` | Git đang nói gì về change. Chỉ đọc |
| `acquire <name> --sha <sha>` | Chuyển sang nhánh và pull `--ff-only` |
| `handoff <name>` | Kiểm tra rồi in tham số cho `dolphin_handoff` |
| `wait --url … --ticket …` | Chờ tới lượt, chạy ở chế độ nền ([03 mục 4](03-WAIT.md#4-dolphinpy-wait)). Không đụng tới git |

Script không commit, không push, không reset, không force. Kit đã làm phần commit, push và `gate.py sync`.

**Đã thử** trên bản sao của SoHocVu: đọc lại 81 commit bàn giao trong lịch sử, cả 81 ra đúng sự kiện.

| Tình huống | Script làm gì |
| :--- | :--- |
| Có commit chưa push, nhận việc lại | Từ chối, commit còn nguyên |
| Commit khi HEAD đang detached | Từ chối, vì code chưa lên remote |
| Reviewer sửa code rồi push | Từ chối, nêu tên file |
| Tên file có dấu tiếng Việt | Nhận đúng |
| SHA rút gọn hoặc không có trên `origin` | Từ chối, nêu lý do |
| Designer push thêm sau khi bàn giao | Nhận, liệt kê ở `newerCommits` |

Mã thoát: 1 cấu hình, 2 trạng thái git, 3 sai vai trò hoặc sai phạm vi file, 4 vé chờ hết hạn, 5 không tới được server.

## 2. Cấu hình Antigravity

Mỗi checkout một file `.agents/mcp_config.json`, chỉ chứa server của vai trò đó:

```json
{ "mcpServers": { "dolphin-worker": {
    "serverUrl": "https://<host>/worker/mcp" } } }
```

`SoHocVu-Review` dùng `dolphin-reviewer` và `/reviewer/mcp`.

- `.agents/` được git theo dõi và hai checkout chung một repo, nên **không commit** file này. Thêm `.agents/mcp_config.json` vào `.git/info/exclude` của từng checkout. Đặt ở cấu hình chung `~/.gemini/config/` thì cửa sổ nào cũng thấy tool của cả hai vai trò.
- CLI `agy` và app IDE giữ token riêng, nên phải đăng nhập ở từng nơi.
- Cho phép sẵn `mcp(dolphin-worker/*)` hoặc `mcp(dolphin-reviewer/*)`. Mặc định Antigravity hỏi trước mỗi lần gọi, vòng lặp sẽ đứng chờ.
- Cho phép sẵn `command(python3 openspec/scripts/dolphin.py)`. Sandbox của Antigravity mặc định chặn mạng, và lệnh này cần mạng để gọi server và `git fetch`. Luật khớp theo phần đầu của lệnh, nên skill phải gọi đúng từng chữ như vậy. Đã thử: thiếu luật này thì `agy -p` từ chối lệnh.

## 3. Skill `dolphin-worker <name>`

1. `gate.py info` phải xác nhận đây là checkout của coder.
2. `dolphin.py info` và `dolphin.py state <name>`, rồi `dolphin_register`. Có `drift` thì báo người dùng và dừng.
3. `dolphin_wait({ agentId, changeName })`, xử lý theo bảng ở [03 mục 2](03-WAIT.md#2-dolphin_wait). `WAIT` thì chạy `dolphin.py wait` ở chế độ nền, báo người dùng một dòng và **kết thúc lượt**. Khi được đánh thức, xử lý theo mã thoát ở [03 mục 4](03-WAIT.md#4-dolphinpy-wait).
4. `dolphin_acquire`. `claimed: false` thì về bước 3.
5. `dolphin.py acquire <name> --sha <expectedSha>`. Mã thoát 2: gọi `dolphin_control` với `BLOCK`, báo nguyên văn lỗi, dừng.
6. Chạy skill của kit theo `state`:
   - `BUILDING`: `openspec-apply-change`, rồi `coder-verify-change`
   - `FIXING`: `coder-fix-review` (tự chuyển sang `coder-verify-change`)
   - Gọi `dolphin_heartbeat` sau mỗi ticket và sau `gate.py checks`. `LEASE_LOST` thì dừng.
7. `dolphin.py handoff <name>`, rồi `dolphin_handoff`.
8. Về bước 3.

## 4. Skill `dolphin-reviewer [name]`

Như trên, khác ở:

- Không có `name` là chế độ Pool. Nhận được change nào thì bám change đó.
- Bước 6: `review-change`.
- Sau `APPROVED`: `reviewer-merge-change` hỏi owner ngay tại cửa sổ này. Owner đồng ý và merge xong thì `dolphin.py handoff` sẽ ra `MERGED_FOR_UAT`. Owner chưa trả lời thì dừng.
- Owner báo kết quả UAT: chạy `owner-feedback` hoặc `release-change`, rồi bàn giao như bước 7.

Hai skill đặt tên `dolphin-*` vì OpenSpec tự sinh `openspec-apply-change`. Trùng tên thì `openspec update` có thể ghi đè.

## 5. Ngữ cảnh và `/compact`

Kit khuyên `/compact` giữa hai round, và hook `openspec-round-guard` nhắc khi ngữ cảnh vượt 80.000 token. Hook chỉ xét **tin nhắn người dùng gõ**, nên khi vòng lặp tự gọi `coder-fix-review` thì hook không chạy.

Vì agent đã kết thúc lượt trong lúc chờ, người dùng gõ `/compact` được ngay lúc đó. Đã thử với `agy`: nén xong, lệnh nền vẫn chạy và vẫn đánh thức agent khi tới lượt.

Sau mỗi lần bàn giao, skill nhắc một dòng: "Đang chờ. Gõ `/compact dolphin-worker <name>` lúc này để round sau nhẹ hơn". Bỏ qua thì vòng lặp vẫn chạy.

Bản tóm tắt sau khi nén phải còn đủ: tên skill, `agentId`, `changeName`, và việc đang chờ lệnh nền. Mất `agentId` thì gọi lại `dolphin_register`.

## 6. Việc cần làm trong kit

Repo `OpenSpec-Workflow-Kit`, làm ở phase 6, qua PR riêng:

1. Thêm `dolphin.py` vào `kit/openspec/scripts/`, hai skill vào `kit/skills/`, kèm test.
2. `workflow.toml` thêm `[dolphin] enabled = false`.
3. Khi `enabled = true`, bước "Notify … through ai-memory" trong `coder-verify-change`, `review-change`, `reviewer-merge-change`, `owner-feedback`, `release-change` đổi thành bàn giao qua OpenDolphin. `false` thì giữ ai-memory như cũ.
4. `release-change` và `openspec-debrief` vẫn ghi kiến thức vào ai-memory.

Nhánh change đang làm dở chưa có `dolphin.py`. Merge nhánh base vào **trước khi bắt đầu round kế tiếp**, không merge khi round đang chờ review.
