# 15: Chạy thử trọn một change bằng hai agent giả

**What to build:** Một lệnh chạy cả quy trình trên Docker Compose thật: hai client MCP giả, hai checkout git tạm, `dolphin.py` thật. Không tốn quota, và cho thấy cả hệ thống khớp nhau trước khi đưa vào dự án thật.

**Blocked by:** [12](12-blocked-and-dropped.md) Dừng đúng lúc: bị kẹt, quá 3 lần trả lại, hủy change, [14](14-wait-for-turn.md) Chờ tới lượt bằng lệnh nền

**Status:** done

**Spec:** [01 mục 4](../01-ARCHITECTURE-AND-FSM.md), [08 mục 3–4](../08-KIT-INTEGRATION-AND-SKILLS.md), [09 mục 3, 6](../09-ACCEPTANCE-CHECKLIST.md)

- [x] Đi trọn: duyệt spec → code → trả lại một lần → duyệt → UAT → phản hồi UAT → duyệt → release PR → `DONE`. Mỗi lần đổi lượt đều do `dolphin.py wait` đánh thức.
- [x] Tắt Worker giả giữa round rồi chạy lại từ đầu vòng lặp: tiếp tục đúng chỗ, không bị `drift`.
- [x] Worker push xong thì chết trước khi bàn giao, rồi chạy lại: change vẫn sang lượt Reviewer.
- [x] SHA không có trên `origin`: bên nhận `BLOCK`, change dừng chờ owner.
- [x] Lịch sử cuối cùng đủ và đúng thứ tự.

## Comments

- Chạy bằng `pnpm simulate:change` (`scripts/simulate-change.py`): dựng stack Docker Compose thật ở cổng riêng 18789, tạo repo bare tạm phục vụ qua `git daemon` trên loopback làm `origin`, hai checkout tạm `Demo` (Worker) và `Demo-Review` (Reviewer) rồi xóa sau khi chạy. Hai client MCP giả có token OAuth riêng, gọi `dolphin.py` thật. Script không đụng project thật hay remote thật và không in token/vé chờ.
- Chạy hết 5 tiêu chí trong khoảng 30 giây nên đã thêm vào cổng kiểm tra thành bước riêng `simulation`, sau `compose`.
- Không phải sửa code ticket trước; không phát hiện lỗi mới.
- Làm xong sau 1 vòng, cổng kiểm tra đạt ngay, reviewer PASS (Risk normal, không cần Opus ký). Bước `simulation` thêm vào `scripts/autopilot.mjs` chỉ là thêm một bước, không làm cổng yếu đi.
- Ghi chú không chặn (reviewer): nếu `git daemon` chạy lên mà không nhận kết nối nào thì có thể còn sót một tiến trình (lỗi hiếm của hàm phụ trong script test). Bước này cần bản sao kit ở `DOLPHIN_KIT_REPO`, giống bài test của ticket 03.
