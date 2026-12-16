# 04: Thử tay: lệnh nền đánh thức agent trong cửa sổ Antigravity

**What to build:** Biết chắc cách chờ đã chọn có chạy trong **cửa sổ app** Antigravity với model thật hay không. Tới nay mới thử trên bản dòng lệnh `agy` với model giả. Không cần server: một lệnh ngủ 2 phút là đủ.

**Blocked by:** Không có, làm được ngay

**Status:** done

**Spec:** [03 mục 4–5](../03-WAIT.md), [04 mục 7](../04-AUTH-OAUTH21.md)

- [x] Bảo agent chạy nền một lệnh ngủ 120 giây với tham số ở 03 mục 4 rồi kết thúc lượt: agent tự thức khi lệnh xong.
- [x] Lặp lại và gõ `/compact` trong lúc chờ: agent vẫn tự thức.
- [x] Lặp lại và gõ một tin nhắn thường trong lúc chờ: ghi lại chuyện gì xảy ra.
- [x] Kết quả được ghi vào bảng ở 03 mục 5. Nếu không đạt, chuyển cách chờ chính sang hẹn giờ (03 mục 4, "Dự phòng") trước khi làm ticket 16.

## Ghi chú

Cần quota Gemini (reset ngày 19/12/2026).

## Comments

- Cả ba bài đạt ngày 16/12/2026 trên Antigravity IDE 2.9.0 với Gemini 4 Hydrogen (High). Giữ lệnh nền làm cách chờ chính, không cần chuyển sang hẹn giờ.
- Bài này dùng `sleep 120`, nên ô về `dolphin.py wait` ở 04 mục 7 vẫn để mở.
