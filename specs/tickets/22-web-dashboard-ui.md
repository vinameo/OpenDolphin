# 22: Giao diện Web Dashboard theo dõi tiến trình và xử lý sự cố

**What to build:** Owner mở trình duyệt tại `/`, đăng nhập bằng tài khoản Admin, thấy cửa sổ agent nào đang chạy, từng change đang ở bước nào, việc gì cần chú ý, và gỡ kẹt ngay trên giao diện tiếng Việt.

**Blocked by:** [05](05-sign-in-and-consent.md) Đăng nhập và đồng ý kết nối trên trình duyệt, [24](24-admin-sign-in-and-overview-api.md) Đăng nhập Admin và API xem tình trạng, [25](25-admin-unblock-actions.md) Gỡ kẹt change và thu hồi kết nối từ Admin

**Status:** ready-for-agent

**Risk:** high

**Spec:** [06](../06-WEB-AND-DASHBOARD.md), [07 mục 3](../07-DOCKER-COMPOSE-AND-INFRA.md), [feedback/01](../feedback/01-SECURITY-STANDARDS.md)

- [ ] `/login` và `/` tự chuyển qua lại theo phiên Admin, có nút **Đăng xuất**. Trang đăng nhập báo rõ từng lỗi: sai mật khẩu, khóa tạm kèm số phút, mất mạng, và mở sai địa chỉ kèm liên kết tới `expectedOrigin`. `/connect/login` và `/connect/consent` không đổi.
- [ ] Dashboard tự làm mới mỗi 5 giây khi tab đang hiện, dừng khi tab ẩn, làm mới ngay khi quay lại tab, sau thao tác ghi và khi bấm **Làm mới**. Lọc được theo project, bật tắt được **Hiện change đã kết thúc**.
- [ ] Đủ các khu vực ở 06 mục 2: thẻ chỉ số (lấy từ `counts`), **Cần chú ý**, **Tiến trình Agent**, **Change & Giai đoạn** với thanh 5 chặng và `Round N`, **Kết nối đã cấp**. Nội dung cảnh báo theo đúng `reason`. Thời gian tính theo `serverTime`. Danh sách bị cắt có ghi rõ.
- [ ] Ngăn chi tiết change: thông tin git, tóm tắt bàn giao, dòng thời gian sự kiện, và hướng dẫn bước của Owner khi ở `APPROVED`, `IN_UAT`, `RELEASE_PR`.
- [ ] Thao tác ghi gửi `expected` theo đúng dữ liệu Admin đang thấy lúc mở hộp thoại, kể cả khi bảng phía sau đã tự làm mới. Nút khóa khi đang gửi. Gặp `session_changed` thì tải lại, báo change vừa thay đổi, không tự gửi lại.
- [ ] Hộp thoại xác nhận: **Gỡ lease** khi lease còn hạn (nêu ai đang giữ và họ sẽ mất lease), **Hủy change** (nhập lý do, ghi rõ không hoàn tác được và không xóa nhánh git), **Thu hồi**. **Cho chạy tiếp** bắt buộc nhập lý do.
- [ ] Đủ trạng thái đang tải, trống (hướng dẫn kết nối MCP), và mất mạng (giữ dữ liệu lần cuối, cảnh báo, nút thử lại). Mọi chuỗi từ agent chỉ hiện dạng văn bản thuần.
- [ ] Logic nằm trong hàm thuần, có test bằng `node --test` và đồng hồ giả: lịch làm mới theo trạng thái tab, khóa bấm đúp, dữ liệu `expected`, nội dung cảnh báo, chặng của từng `ChangeState`, thông báo lỗi đăng nhập.
- [ ] `pnpm test:compose` kiểm qua Nginx: đăng nhập Admin, đọc `/api/admin/overview`, gỡ một change bị kẹt.
- [ ] **(thử tay)** Xem bằng Playwright trên Desktop `1440x900` và `iPhone 15`: đi hết các luồng trên, không tràn ngang. Xong thì đóng trình duyệt và xóa `.playwright-mcp/`.

## Ghi chú

- Không thêm thư viện nào, kể cả router hay thư viện test DOM: vì vậy logic phải tách khỏi component.
- Tiêu chí thử tay không phải việc của worker: để trống và báo lại cho owner.
