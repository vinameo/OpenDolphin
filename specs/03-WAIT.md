# 03 — Chờ tới lượt

## 1. Cách hoạt động

LLM không chờ. Agent chạy một **lệnh nền** rồi kết thúc lượt. Lệnh đó hỏi server, và thoát khi tới lượt. Antigravity thấy lệnh nền kết thúc thì tự đánh thức agent.

```text
Agent                          dolphin.py wait (nền)             Server
  │ dolphin_wait ─────────────────────────────────────────────────► │
  │ ◄──────────────── WAIT, ticket, turnUrl ─────────────────────── │
  │ run_command, chạy nền ──► │                                     │
  │ kết thúc lượt             │ GET /api/turn?hold=50 ────────────► │ giữ tối đa 50 giây
  │                           │ ◄──────────────── WAIT ──────────── │
  │        (0 token)          │ … lặp lại, bao lâu cũng được …      │
  │                           │ ◄──────── ACTION_REQUIRED ───────── │
  │ ◄── Antigravity đánh thức │ in một dòng JSON rồi thoát          │
  │ dolphin_acquire ──────────────────────────────────────────────► │
```

Mỗi lần chờ tốn 3 lần gọi model (chạy lệnh, kết thúc lượt, thức dậy), dù chờ 1 phút hay 8 tiếng.

## 2. `dolphin_wait`

Tool trả lời **ngay**, không chặn, nên giới hạn 180 giây mỗi tool call của Antigravity không còn ảnh hưởng.

| `status` | Khi nào | Skill làm gì |
| :--- | :--- | :--- |
| `ACTION_REQUIRED` | Tới lượt mình | `dolphin_acquire` |
| `WAIT` | Chưa tới lượt. Kèm `ticket`, `turnUrl`, `checkAfterSec` | Chạy `dolphin.py wait`, kết thúc lượt |
| `OWNER_TURN` | Chỉ Reviewer: `APPROVED`, `IN_UAT`, `RELEASE_PR`, `BLOCKED` | Dừng, nói owner cần làm gì |
| `TERMINAL` | `DONE`, `DROPPED`. Riêng Worker: cả `RELEASE_PR` | Dừng |

**Worker không nhận `OWNER_TURN`** mà nhận `WAIT`, kèm `ownerAction` để báo người dùng một dòng. Chờ không tốn token, nên Worker chờ được qua cả UAT và tự thức khi có `OWNER_FEEDBACK`. Tới `RELEASE_PR` thì Worker xong việc và dừng, không chờ owner merge PR (ticket 23). Nếu owner mở lại change trước khi merge, chạy lại `dolphin-worker <name>`: Worker nhận `ACTION_REQUIRED` từ `OWNER_FEEDBACK`. Reviewer phải dừng, vì owner trả lời ngay tại cửa sổ đó.

Tới lượt khi:

| Vai trò | Điều kiện |
| :--- | :--- |
| Worker | `READY_TO_BUILD`, `CHANGES_REQUESTED`, `OWNER_FEEDBACK`; hoặc `BUILDING`, `FIXING` mà lease hết hạn hay chính mình đang giữ |
| Reviewer, Pinned | `READY_FOR_REVIEW`; hoặc `REVIEWING` với điều kiện lease như trên |
| Reviewer, Pool | Có ít nhất một change như trên trong project |

Reviewer Pool chỉ nhận ACTION_REQUIRED hoặc WAIT; OWNER_TURN và TERMINAL chỉ áp dụng cho change được nêu tên (Pinned) và cho Worker.

`dolphin_wait` và `/api/turn` **không nhận việc**. Nhiều Reviewer cùng thức dậy vì một change là bình thường: chỉ một người `acquire` được, người còn lại chờ tiếp.

## 3. Vé chờ

Script không đọc được token MCP của Antigravity, nên `dolphin_wait` cấp một vé riêng:

- 32 byte ngẫu nhiên, tiền tố `dt_`. Chỉ lưu `sha256` trong `AgentInstance`, hạn 7 ngày.
- Chỉ dùng được ở `GET /api/turn`, chỉ hỏi được tới lượt của đúng cửa sổ và change đó. Vé nằm trong lịch sử trò chuyện nên quyền phải nhỏ như vậy.
- Mỗi cửa sổ một vé. Cấp vé mới thì vé cũ mất hiệu lực, lệnh nền cũ tự thoát.
- Grant bị thu hồi thì vé cũng mất hiệu lực.

### `GET /api/turn?hold=50`

Header `Authorization: Bearer dt_…`. Trả cùng dạng với `dolphin_wait`, không kèm vé. Vé sai, hết hạn hoặc bị thay: 401.

```text
1. eventBus.subscribe(projectId)       ← trước khi kiểm tra, để không lỡ sự kiện
2. lặp:
     a. vé và grant còn hiệu lực?      → không thì 401
     b. findTurn() từ database         → khác WAIT thì trả về ngay
     c. hết `hold` giây (tối đa 50)?   → WAIT
     d. chờ một trong: sự kiện, 30 giây, hết giờ, client ngắt, server tắt
3. finally: hủy đăng ký
```

- Bước kiểm tra lại mỗi 30 giây bắt được lease vừa hết hạn và thay đổi do CLI làm từ tiến trình khác.
- 50 giây để nằm dưới mức 60 giây mà proxy thường cho phép.
- Mỗi lần gọi cập nhật `lastSeenAt`, nên biết được cửa sổ nào còn sống.

## 4. `dolphin.py wait`

```bash
python3 openspec/scripts/dolphin.py wait --url <turnUrl> --ticket <ticket>
```

Im lặng cho tới khi có câu trả lời. Mất mạng hoặc server khởi động lại thì tự thử lại, giãn dần từ 2 tới 30 giây.

| Mã thoát | Nghĩa | Skill làm gì |
| :--- | :--- | :--- |
| 0 | Có câu trả lời, in một dòng JSON | Theo `status` ở mục 2 |
| 4 | Vé hết hạn hoặc bị thay | Gọi lại `dolphin_wait` |
| 5 | Không tới được server suốt 30 phút | Báo người dùng, dừng |
| Khác, ví dụ 137 | Lệnh bị kill | Gọi lại `dolphin_wait` một lần. Lại hỏng thì báo người dùng |

Khi gọi `run_command`: `WaitMsBeforeAsync: 500`, `IsDaemon` để `false`, **không đặt** `NotificationTimeoutSeconds`. Đặt tham số cuối thì agent bị đánh thức giữa chừng và tốn token.

### Dự phòng: hẹn giờ

Khi không chạy được lệnh nền (máy không cho phép lệnh, không có `run_command`), skill dùng tool `schedule` của Antigravity: hẹn một lần sau `checkAfterSec` giây với lời nhắc "gọi lại dolphin_wait", rồi kết thúc lượt.

Server chọn `checkAfterSec` theo thời gian change đã ở trạng thái hiện tại: dưới 5 phút thì 300, dưới 15 phút thì 600, còn lại 1200. Đổi nhịp chỉ cần sửa server.

## 5. Vì sao chọn cách này

| Cách | Số lần gọi model khi chờ 23 phút | Khi chờ 502 phút | Biết trễ |
| :--- | :--- | :--- | :--- |
| **Lệnh nền** | 3 | 3 | Khoảng 1 giây |
| Tool chặn 25 phút | 1 | 21 | Khoảng 1 giây |
| Hẹn giờ 5, 10, rồi 20 phút | Khoảng 9 | Khoảng 81 | Tới 20 phút |
| Tool chặn 150 giây | 10 | 201 | Khoảng 1 giây |

23 và 502 phút là trung vị và mức lâu nhất Coder từng chờ review ở SoHocVu.

Đã thử với `agy` 1.5.27 thật, model giả và server giả:

| Tình huống | Kết quả |
| :--- | :--- |
| Chờ 25 giây và 70 giây, chạy `agy -p` (bài 70 giây dùng đúng `dolphin.py wait` và luật quyền của kit) | Đạt, 3 lần gọi model |
| Chờ 60 phút, chạy `agy -p`, server sập 90 giây ở giữa | Đạt: đánh thức ngay khi tới lượt, 3 lần gọi model, script tự nối lại |
| Chờ 60 phút trong giao diện `agy`, server sập 90 giây ở giữa | Đạt, như trên |
| Script chờ bị kill giữa chừng | Agent được báo ngay, mã 137 |
| Gõ `/compact` trong lúc chờ | Lệnh nền vẫn sống và đánh thức được agent |
| Chưa có luật cho phép lệnh, chạy `agy -p` | Lệnh bị từ chối, nên luật quyền là bắt buộc |
| Dự phòng hẹn giờ bằng `schedule` (20 giây, 2 lần) | Đạt |

Bài 60 phút dùng bản thử có cùng vòng lặp với `dolphin.py wait`.

Đã thử trong cửa sổ app Antigravity IDE 2.9.0 (Linux) với model thật Gemini 4 Hydrogen (High), ngày 16/12/2026. Lệnh nền là `sleep 120`, tham số như mục 4, đã đối chiếu với log hội thoại của app:

| Tình huống | Kết quả |
| :--- | :--- |
| Chờ 120 giây, không gõ gì | Đạt: tự thức ngay khi lệnh xong, 3 lần gọi model |
| Gõ `/compact` trong lúc chờ | Đạt: lệnh nền vẫn sống, agent tự thức và vẫn nhớ việc cần làm |
| Gõ tin nhắn thường trong lúc chờ | Đạt: agent trả lời ngay, không chạy lại lệnh, lệnh nền vẫn sống và đánh thức agent khi xong. Thêm 1 lần gọi model |

Chưa thử: `dolphin.py wait` trong cửa sổ app, model thật làm theo skill, chờ lâu hơn 60 phút (trong app: lâu hơn 120 giây), Windows.

Giới hạn: đóng cửa sổ hoặc thoát app thì lệnh nền dừng theo. Mở lại và chạy lại skill là tiếp tục được, nhờ đồng bộ từ git.

## 6. Báo sự kiện trong server

Chỉ có một server, nên sự kiện đi trong bộ nhớ của chính nó, sau một interface nhỏ:

```ts
export interface ChangeChanged { projectId: string; changeName: string; state: ChangeState; version: number }

export abstract class ChangeEventBus {
  abstract publish(event: ChangeChanged): void;
  abstract subscribe(projectId: string, listener: (event: ChangeChanged) => void): () => void; // trả hàm hủy
}
```

Bản đầu là `InMemoryChangeEventBus`, dùng `EventEmitter` của Node với `setMaxListeners(0)`.

**Sự kiện chỉ để đánh thức sớm.** "Tới lượt ai" luôn đọc từ database. Mất sự kiện thì chậm tối đa 30 giây, không bao giờ sai lượt.

## 7. Khi nào mới cần cache hay Redis

**Cache một kết quả** chỉ khi đủ ba điều kiện: nhiều người đọc cùng một thứ, tính ra nó tốn kém, và dữ liệu cũ vài giây không gây hại.

| Dữ liệu | Cache? | Lý do |
| :--- | :--- | :--- |
| Tới lượt ai, ai giữ lease | Không | Dữ liệu cũ sẽ báo sai lượt. 8 agent cùng chờ chỉ tạo vài truy vấn nhỏ mỗi phút cho mỗi agent |
| Grant, vé còn hiệu lực không | Không | Thu hồi phải có tác dụng ngay |
| `dolphin_status` | Không | Ít gọi, truy vấn nhẹ |
| Thống kê, lịch sử trên Dashboard (phase 7) | Có thể | Nhiều người xem cùng số liệu. Cache trong bộ nhớ 5–10 giây là đủ |

**Thêm Redis** khi chạy từ 2 server trở lên: cần một bản `ChangeEventBus` dùng Redis Pub/Sub và bộ đếm đăng nhập sai dùng chung. Lúc đó cũng phải chuyển sang PostgreSQL ([02 mục 1](02-DATABASE.md#1-vì-sao-sqlite)).
