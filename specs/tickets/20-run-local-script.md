# 20: Script `run-local.sh` khởi chạy nhanh trên máy cục bộ

**What to build:** Chủ máy chỉ cần gõ `./run-local.sh` một lần tại thư mục gốc để tự chuẩn bị `.env` an toàn, dựng cụm Docker Compose khỏe trên máy cục bộ, nhắc tạo tài khoản `admin` ở lần chạy đầu và in sẵn cấu hình kết nối Worker/Reviewer cho Antigravity.

**Blocked by:** [01](01-project-skeleton.md) Khung dự án chạy được bằng một lệnh, [02](02-database-and-admin-cli.md) Dữ liệu và lệnh CLI đầu tiên, [06](06-token-and-mcp-endpoints.md) Đổi code lấy token và gọi được tool MCP đầu tiên, [19](19-security-and-quality-hardening.md) Gia cố bảo mật toàn diện theo chuẩn OpenSpec-Workflow-Kit và OWASP

**Status:** done

**Spec:** [07 mục 1, 2, 5](../07-DOCKER-COMPOSE-AND-INFRA.md), [02 mục 5](../02-DATABASE.md), [08 mục 2](../08-KIT-INTEGRATION-AND-SKILLS.md)

- [x] `run-local.sh` có quyền thực thi (`chmod +x`), bật `set -euo pipefail`, kiểm tra sẵn `docker` và `docker compose` (thiếu hoặc daemon chưa chạy thì báo lỗi rõ và thoát mã khác `0`).
- [x] Tự chuẩn bị cấu hình an toàn: nếu chưa có `.env` thì tạo từ `.env.example` với quyền `0600` và tự điền `JWT_SECRET` ngẫu nhiên mật mã 64 ký tự hex (32 byte); nếu đã có `.env` mà `JWT_SECRET` trống thì chỉ bổ sung `JWT_SECRET`, giữ nguyên mọi biến khác. Tuyệt đối không in, không log giá trị `JWT_SECRET` hay nội dung `.env` ra màn hình.
- [x] Mặc định (`./run-local.sh` hoặc `./run-local.sh up`): chạy `docker compose up -d --build --wait`, kiểm tra `/healthz` trả `200`, và nếu database chưa có user nào thì ở terminal tương tác (`tty`) tự gọi `user:set` để chủ máy đặt mật khẩu `admin` (chế độ không có `tty` hoặc truyền `--no-prompt` thì không treo chờ stdin mà in lệnh hướng dẫn tạo user). Chạy lại lần hai giữ nguyên `.env` và dữ liệu cũ.
- [x] Khi stack đã lên khỏe, in tóm tắt tiếng Việt gồm URL máy chủ và hai đoạn `.agents/mcp_config.json` mẫu cho `dolphin-worker` (`/worker/mcp`) và `dolphin-reviewer` (`/reviewer/mcp`) đúng theo 08 mục 2. Hỗ trợ các lệnh phụ `status`, `logs`, `stop`, `down` (chỉ xóa volume khi có `--volumes`) và `help`.
- [x] Cập nhật mục `## Chạy` trong `README.md` hướng dẫn dùng `./run-local.sh`.
- [x] Có test tự động chạy `run-local.sh` với tên project Compose, cổng và file env tạm riêng (không đụng tới `.env` thật hay cổng `8787` đang chạy), kiểm chứng: sinh env quyền `0600` không lộ secret ra stdout/stderr, dựng stack `healthy` với `--no-prompt`, chạy lại lần hai giữ nguyên `JWT_SECRET`, và `down --volumes` dọn sạch.

## Ghi chú

Tuân thủ quy tắc bảo mật ở `AGENTS.md` và `specs/feedback/01-SECURITY-STANDARDS.md`: không bao giờ đọc/in nội dung `.env` ra stdout, không đặt mật khẩu mặc định trong script (theo quyết định `D9` ở `00-INDEX-AND-BUILD-PLAN.md`).

## Comments

- Hoàn tất ở vòng 1 (gate PASS, reviewer PASS). Test thật chạy stack Docker ở cổng 18788 và được nối vào `pnpm test:compose`. Chưa thử `./run-local.sh` trên máy bạn với `.env` thật. Ghi chú không chặn: chạy bằng `bash run-local.sh` (không có `./`) có thể lỗi khi xác định thư mục script; nhánh `wget` của kiểm tra sức khỏe chưa có test riêng.
