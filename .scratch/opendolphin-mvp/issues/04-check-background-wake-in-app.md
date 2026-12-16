# 04: Thử tay: lệnh nền đánh thức agent trong cửa sổ Antigravity

**What to build:** Biết chắc cách chờ đã chọn có chạy trong **cửa sổ app** Antigravity với model thật hay không. Tới nay mới thử trên bản dòng lệnh `agy` với model giả. Không cần server: một lệnh ngủ 2 phút là đủ.

**Blocked by:** Không có, làm được ngay

**Status:** ready-for-human

**Spec:** [03 mục 4–5](../../../specs/03-WAIT.md), [04 mục 7](../../../specs/04-AUTH-OAUTH21.md)

- [ ] Bảo agent chạy nền một lệnh ngủ 120 giây với tham số ở 03 mục 4 rồi kết thúc lượt: agent tự thức khi lệnh xong.
- [ ] Lặp lại và gõ `/compact` trong lúc chờ: agent vẫn tự thức.
- [ ] Lặp lại và gõ một tin nhắn thường trong lúc chờ: ghi lại chuyện gì xảy ra.
- [ ] Kết quả được ghi vào bảng ở 03 mục 5. Nếu không đạt, chuyển cách chờ chính sang hẹn giờ (03 mục 4, "Dự phòng") trước khi làm ticket 16.

## Ghi chú

Cần quota Gemini (reset ngày 19/12/2026).
