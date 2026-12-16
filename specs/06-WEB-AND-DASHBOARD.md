# 06 — Trang web

## 1. Làm ngay: đăng nhập và đồng ý

| Đường dẫn | Nội dung |
| :--- | :--- |
| `/connect/login?req_id=…` | Username, mật khẩu, nút **Tiếp tục** |
| `/connect/consent?req_id=…` | "Cho **Antigravity** kết nối với vai trò **Worker**?", địa chỉ nhận mã, nút **Cho phép** và **Từ chối** |

- Vai trò hiện to và có màu riêng (Worker xanh dương, Reviewer tím), để thấy ngay nếu dán nhầm URL.
- Lỗi phải rõ: sai mật khẩu, bị khóa tạm (429, kèm số phút), yêu cầu hết hạn sau 10 phút (hướng dẫn kết nối lại từ Antigravity).
- **Từ chối** chuyển về client với `error=access_denied`.
- Không cho nhúng iframe (`frame-ancestors 'none'`).

## 2. Làm sau: Dashboard

Chưa làm ở MVP. Trong lúc đó dùng CLI ([02 mục 5](02-DATABASE.md#5-cli-quản-trị)), webhook và `board.py`.

Khi làm, gồm: change nào đang ở bước nào và ai giữ; hai nút **Yêu cầu sửa lại** và **Hủy change**; gỡ lease; danh sách máy kèm nút thu hồi. "Yêu cầu sửa lại" chỉ ghi ý kiến và báo agent chạy `owner-feedback`, vì `feedback.md` phải nằm trong git.
