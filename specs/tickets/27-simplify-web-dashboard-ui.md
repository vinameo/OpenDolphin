# 27: Tối giản giao diện Web Dashboard, giảm chữ lặp và phân tầng theo tab

**What to build:** Tổ chức lại giao diện `/login` và `/` theo phong cách tối giản: gom thành thanh đầu trang 1 dòng, dải chỉ số gọn, cảnh báo 1 dòng kèm thao tác nhanh và 3 tab (`Change`, `Agent`, `Kết nối`), cắt bỏ chữ lặp/mã nội bộ thô và hoàn thiện trải nghiệm đóng mở ngăn chi tiết, hộp thoại, thông báo.

**Blocked by:** [22](22-web-dashboard-ui.md) Giao diện Web Dashboard theo dõi tiến trình và xử lý sự cố

**Status:** done

**Risk:** high

**Spec:** [06 mục 2, 4–7](../06-WEB-AND-DASHBOARD.md)

- [x] Nền trang `/login` và `/` dùng `bg-slate-50 text-slate-900 min-h-screen`; form `/login` đặt gọn trong thẻ trắng có viền ở giữa màn hình (giữ nguyên toàn bộ nhánh xử lý lỗi đăng nhập ở ticket 22; `/connect/login` và `/connect/consent` không đổi). Thanh đầu trang `/` nằm gọn trên 1 hàng ở Desktop `1440px` (không rớt nút **Đăng xuất** sang dòng lẻ): bên trái chỉ ghi **`OpenDolphin`**, giờ đồng bộ `HH:mm:ss` và huy hiệu trạng thái nhỏ, xét theo thứ tự: **`Mất kết nối`** màu xám khi lần tải gần nhất thất bại (không hiện `Ổn định` trên dữ liệu cũ), số cảnh báo (`counts.criticalAlerts + counts.warningAlerts`, đỏ khi có `critical`, còn lại vàng) khi `> 0`, **`Ổn định`** màu xanh khi bằng `0`; không hiện huy hiệu khi chưa tải được dữ liệu lần nào; bên phải gồm bộ lọc `Project`, nút **Làm mới** (kèm icon SVG `aria-hidden="true"`) và **Đăng xuất**.
- [x] Trạng thái hệ thống hoàn toàn trống (`projects`, `agents`, `sessions`, `grants` đều rỗng): chỉ hiển thị **duy nhất một** thẻ hướng dẫn cấu hình MCP (`/worker/mcp`, `/reviewer/mcp`), ẩn dải chỉ số `0`, cảnh báo và vùng tab rỗng bên dưới để không lặp hướng dẫn nhiều lần. Khi đã có dữ liệu: thay 5 thẻ cao bằng 1 dải 5 ô chỉ số gọn (`grid-cols-2 sm:grid-cols-5`, nhãn ngắn: **Đang chạy**, **Agent bận**, **Trực chờ**, **Chờ bạn**, **Cảnh báo**, số lấy từ `counts`); ô **Cảnh báo** chỉ tô màu nhấn và hiện dòng phụ `nghiêm trọng · cảnh báo` khi tổng `> 0`.
- [x] Khối cảnh báo chỉ hiển thị khi `alerts.length > 0` (khi bằng `0` thì ẩn hẳn khối này, không hiện hộp xanh lớn). Mỗi cảnh báo là 1 dòng gọn ở Desktop (Mobile được xuống dòng, không tràn ngang) có viền trái theo `severity` (`border-l-4` đỏ cho `critical`, vàng cho `warning`): nhãn mức, `project.slug / changeName` (bấm được để mở ngăn chi tiết, ở mọi loại cảnh báo), 1 câu ngắn nêu đúng vấn đề theo `kind`/`reason` (bỏ câu phụ thừa kiểu *"Mở chi tiết change để xem hướng dẫn."* hoặc câu lặp đôi của `GRANT_REVOKED`), thời gian tương đối, và nút thao tác ngay cuối dòng (**Gỡ lease** cho `LEASE_EXPIRED` và `HOLDER_STALE`; nút mở ngăn chi tiết cho các loại còn lại). Câu của `HOLDER_STALE` với `reason = SILENT` vẫn phải nhắc kiểm tra cửa sổ trước khi gỡ.
- [x] Nút **Gỡ lease** ở dòng cảnh báo, dòng `Agent` và Ngăn chi tiết đi chung một đường và giữ quy tắc xác nhận ở 06 mục 6: lease còn hạn (gồm mọi cảnh báo `HOLDER_STALE`) thì **bắt buộc** mở hộp thoại xác nhận, lease đã hết hạn thì gửi ngay. Thao tác gửi ngay mà thất bại (mất mạng, `5xx`, lỗi khác) phải báo lỗi qua `notice`: hiện lỗi này chỉ ghi vào `dialogError` nên không hiện ở đâu khi không có hộp thoại.
- [x] Thay 4 khối xếp chồng dài bằng thanh chuyển 3 tab **`Change`** (mặc định, kèm số `counts.activeSessions`), **`Agent`** (kèm số cửa sổ đang `WORKING` + `STALE` + `WAITING`), **`Kết nối`** (kèm số grant chưa thu hồi). Đưa công tắc **`Hiện đã kết thúc`** từ thanh đầu trang chung vào thanh công cụ của tab `Change`. Trong tab `Agent`, các cửa sổ `IDLE` mặc định thu gọn dưới nút bật/tắt *"Hiện N cửa sổ đang nghỉ"*. Trong tab `Kết nối`, các grant đã thu hồi mặc định thu gọn dưới nút bật/tắt *"Hiện N kết nối đã thu hồi"*. Cờ `truncated` nào là `true` thì ghi chú gọn ngay trong tab/khối tương ứng (`truncated.projects`: trong bộ lọc `Project`). Số trên tab `Agent` và `Kết nối` đếm từ danh sách vì `counts` không có đủ; thêm dấu `+` (ví dụ `100+`) khi danh sách bị cắt và không còn dòng `IDLE` (tab `Agent`) hay dòng đã thu hồi (tab `Kết nối`) nào. Tự làm mới không làm đổi tab đang chọn hay trạng thái thu gọn/mở rộng.
- [x] Tối giản chữ trong từng dòng danh sách (gom các dòng trong một khung trắng `divide-y` thay vì nhiều hộp viền rời):
  - **Dòng `Change`:** Cả dòng bấm được và mở được bằng bàn phím (`Enter`/`Space`, `cursor-pointer`, `hover`, `focus-visible`) để mở ngăn chi tiết; bỏ nút *"Chi tiết"* lặp ở mỗi dòng (thay bằng icon mũi tên mảnh `aria-hidden="true"`). Thay 5 ô chữ *"1. Xây dựng … 5. Hoàn tất"* lặp ở từng dòng bằng **thanh tiến trình 5 đoạn mảnh** (`h-1.5`, giữ màu chặng theo `stageFor`; `BLOCKED` tô đỏ tại chặng của `resumeState`, các chặng trước đó tô như đã qua; `resumeState` trống hoặc `DROPPED` thì cả 5 đoạn xám; có `aria-label` nêu chặng, ví dụ `"Chặng 2/5: Kiểm duyệt"`, `"Bị chặn ở chặng 2/5: Kiểm duyệt"`) kèm 1 huy hiệu trạng thái và huy hiệu `Round` (chỉ hiện khi `round > 1` hoặc ở nhánh sửa). Bỏ các tiền tố văn xuôi dài (*"Đang giữ: không ai"*, *"Ở bước hiện tại:"*, *"Bước con mới nhất:"*, *"Tới lượt:"* và câu thừa *"Change đang bị chặn."*): chỉ hiện gọn `project.slug`, người giữ hoặc vai trò tới lượt, thời gian (kèm hạn lease còn lại nếu đang giữ), và tối đa 1 dòng `truncate` cho `blockReason` (ưu tiên) hoặc `progressNote`. Change `DONE`, `DROPPED` không hiện phần vai trò tới lượt (không in chữ `"Không"` trơ trọi).
  - **Dòng `Agent`:** Hiện gọn trạng thái, vai trò, `hostname`, tên thư mục cuối của `workspace` (đường dẫn đầy đủ trong `title` hoặc `font-mono` 1 dòng `truncate`), chip `project.slug`, thời gian thấy gần nhất, liên kết mở nhanh change đang giữ (hoặc chế độ trực chờ `Pool` / `Pinned`), và nút **Gỡ lease** khi `STALE`. Cửa sổ `WORKING` và `STALE` có thêm **một** dòng phụ `truncate`: nhãn trạng thái change, `Round N` (cùng quy tắc hiện với dòng `Change`), hạn lease còn lại và `progressNote`. Dòng `STALE` viết *"im lặng từ …"*; mọi nhãn kể cả `IDLE` không viết *"đã đóng"* (06 mục 4.1).
  - **Dòng `Kết nối`:** Hiện gọn 1 hàng gồm `clientName`, vai trò, `username · N cửa sổ · thời gian hoạt động` và nút **Thu hồi** (khi chưa thu hồi).
  - Chuỗi `Untrusted` hiện trên 1 dòng `truncate` phải gộp mọi khoảng trắng và xuống dòng thành 1 dấu cách bằng hàm thuần, và không dùng `whitespace-pre-wrap` (`progressNote` được phép chứa xuống dòng). Trong Ngăn chi tiết vẫn giữ nguyên xuống dòng.
- [x] Làm sạch Ngăn chi tiết, Hộp thoại, Thông báo (`notice`) và định dạng dữ liệu:
  - Giữ thanh 5 chặng có đủ chữ tên chặng bên trong Ngăn chi tiết, cùng quy tắc tô màu `BLOCKED` như dòng `Change`. Đưa cụm nút thao tác (**Gỡ lease**, **Cho chạy tiếp**, **Hủy change**) lên đầu ngăn, theo thứ tự: trạng thái, cảnh báo, hướng dẫn bước của Owner (nếu có), rồi tới cụm nút, để **Hủy change** không đứng trước hướng dẫn; **ẩn hoàn toàn** mục **Thao tác** khi không có nút nào hợp lệ (`DONE`, `DROPPED`).
  - Mã commit (`expectedSha`, `commitSha`) hiển thị 7 ký tự đầu `font-mono` kèm `title` chứa đủ 40 ký tự; ẩn các dòng rỗng (`reportFile === null`, `summary === null`) thay vì in `"—"`.
  - Dòng thời gian sự kiện hiển thị hoàn toàn bằng nhãn tiếng Việt cho mọi `ChangeEvent` (theo bảng nhãn ở phần Ghi chú, không in mã enum tiếng Anh thô như `PROGRESS_NOTE`, `ACQUIRED`); không in chuyển trạng thái lặp `A → A` khi `fromState === toState`; **không bao giờ in mã CUID thô** của `agentId` (đối chiếu với `agents` của overview và `holder` của change để hiện `Vai trò · hostname`, không khớp thì ghi `"Agent"`, `null` thì ghi `"Admin / Hệ thống"`). Mặc định hiện 10 sự kiện mới nhất, có nút *"Xem tất cả (N)"* khi nhiều hơn 10.
  - Đóng Ngăn chi tiết và Hộp thoại được bằng phím `Escape` và khi bấm nền mờ bên ngoài (nếu Hộp thoại đang mở trên Ngăn chi tiết thì `Escape` chỉ đóng Hộp thoại trước; khi đang `busy` gửi thao tác thì không đóng). Chỉ đóng bằng nền khi cú nhấn chuột **bắt đầu** trên nền (bôi đen chữ trong ô lý do rồi thả ra ngoài không được làm đóng). Bỏ qua `Escape` khi bộ gõ đang soạn chữ (`isComposing`).
  - Mở Ngăn chi tiết hoặc Hộp thoại thì focus chuyển vào trong; đóng thì focus trở lại phần tử đã mở nó nếu phần tử đó còn trên trang. Ngăn chi tiết có `role="dialog"` và `aria-modal="true"`.
  - Thông báo `notice` chuyển xuống góc dưới (`bottom-4 right-4` trên Desktop, `inset-x-4 bottom-4` trên Mobile) để không che tiêu đề hay nút Đóng của Ngăn chi tiết, và luôn có nút đóng tay. Chỉ thông báo **thành công** tự ẩn sau 4 giây; thông báo thất bại (`session_changed`, `invalid_state`, lỗi gỡ lease…) có màu riêng, `role="alert"` và giữ tới khi người dùng đóng. Mở Hộp thoại mới hoặc bắt đầu thao tác ghi mới thì ẩn `notice` cũ, để không che nút xác nhận ở đáy màn hình Mobile.
  - `formatDuration` định dạng khoảng thời gian từ `60` phút tới dưới `24` giờ theo giờ và phút (ví dụ `"1 giờ"`, `"1 giờ 34 phút"` thay vì `"94 phút"`, `"403 phút"`), từ `24` giờ trở lên theo ngày.
- [x] Bảo toàn nguyên vẹn lịch tự làm mới 5 giây theo `visibilityState`, khóa bấm đúp, bản chụp `expected` lúc mở hộp thoại, xử lý `session_changed`, trạng thái mất mạng giữ dữ liệu cũ, và hiển thị văn bản thuần cho mọi chuỗi `Untrusted`. Mọi phần tử tương tác có `cursor-pointer` và `focus-visible` rõ ràng, tôn trọng `prefers-reduced-motion`.
- [x] Mọi logic mới/đã sửa nằm trong hàm thuần: định dạng, rút gọn, phân nhóm; huy hiệu đầu trang; điều kiện hệ thống trống; số trên tab (kể cả khi bị cắt); màu và `aria-label` của thanh chặng (đủ mọi `ChangeState`); nhãn đủ 15 `ChangeEvent`; tên người ghi sự kiện; `Escape` đóng lớp nào theo hộp thoại/ngăn/`busy`/`isComposing`; `notice` nào tự ẩn; lỗi hiện ở hộp thoại hay `notice`. Các hàm này đặt ở `apps/web/src/dashboard-model.ts`, có unit test đầy đủ bằng `node --test` ở `apps/web/test/dashboard-model.test.ts`. `node scripts/autopilot.mjs verify` đạt trọn vẹn.
- [ ] **(thử tay)** Xem bằng Playwright trên Desktop `1440x900` và `iPhone 15`: kiểm tra mật độ chữ và hiển thị trên màn hình đầu tiên, chuyển 3 tab, thu gọn/mở rộng cửa sổ `IDLE` và grant đã thu hồi, đóng ngăn/hộp thoại bằng `Escape` và backdrop, thông báo thành công ở góc dưới tự ẩn, thông báo thất bại giữ lại, không che nút Đóng, **Gỡ lease** từ dòng cảnh báo (lease còn hạn và đã hết hạn), huy hiệu khi mất mạng, không tràn ngang. Xong thì đóng trình duyệt và xóa `.playwright-mcp/`.

## Ghi chú

- Không thêm thư viện nào (kể cả thư viện icon, router hay test DOM); dùng SVG nội tuyến tối giản với `aria-hidden="true"`.
- **Bổ sung so với spec** ([06 mục 2, 4, 5, 6](../06-WEB-AND-DASHBOARD.md)):
  - Thay bố cục xếp chồng dọc 4 danh sách ở 06 mục 2 bằng: thanh đầu trang + dải chỉ số gọn + khối cảnh báo 1 dòng (chỉ hiện khi `alerts.length > 0`; khi không có cảnh báo và còn kết nối thì hiện huy hiệu **`Ổn định`** trên thanh đầu trang thay cho dải xanh riêng) + 3 tab chuyển đổi (`Change`, `Agent`, `Kết nối`). Công tắc **Hiện đã kết thúc** chuyển vào thanh công cụ của tab `Change`.
  - Ở trạng thái chưa có dữ liệu nào (`projects`, `agents`, `sessions`, `grants` đều trống), chỉ hiện duy nhất thẻ hướng dẫn cấu hình MCP, ẩn dải chỉ số và các khối rỗng còn lại.
  - Ở danh sách `Change`, thanh tiến trình 5 chặng hiển thị dạng 5 đoạn màu mảnh (không lặp 5 nhãn chữ trên từng dòng); thanh 5 chặng có nhãn chữ đầy đủ giữ ở Ngăn chi tiết.
  - Cửa sổ `IDLE` trong tab `Agent` và kết nối đã thu hồi trong tab `Kết nối` mặc định thu gọn dưới nút bật/tắt thay vì xổ hết ra màn hình.
  - Nội dung cảnh báo ở `alertContent` giữ đúng ngữ nghĩa từng `kind` và `reason` ở 06 mục 5 nhưng viết gọn thành 1 câu súc tích, bỏ câu dẫn thừa do dòng cảnh báo đã có sẵn nút thao tác. Quy tắc xác nhận khi gỡ lease ở 06 mục 6 **không đổi**.
  - Số trên tab `Agent` và `Kết nối` đếm từ danh sách (ngoại lệ của quy tắc "lấy từ `counts`" ở 06 mục 2), có dấu `+` khi bị cắt.
  - Tên project trong dòng `Agent` chỉ hiện `slug`; `Bước Kit` (`kitStep`) chỉ hiện ở Ngăn chi tiết.
- Nhãn sự kiện trong dòng thời gian (mã lạ thì ghi *"Sự kiện khác"*):

  | `ChangeEvent` | Nhãn |
  | :--- | :--- |
  | `SPEC_APPROVED` | Spec đã duyệt |
  | `READY_FOR_REVIEW` | Bàn giao chờ duyệt |
  | `CHANGES_REQUESTED` | Reviewer yêu cầu sửa |
  | `APPROVED` | Reviewer đã duyệt |
  | `MERGED_FOR_UAT` | Đã merge để UAT |
  | `OWNER_FEEDBACK` | Owner góp ý cần sửa |
  | `RELEASE_PR` | Đã mở PR phát hành |
  | `DONE` | Hoàn tất |
  | `ACQUIRED` | Nhận việc |
  | `LEASE_RELEASED` | Nhả lease |
  | `BLOCKED` | Bị chặn |
  | `RESUMED` | Cho chạy tiếp |
  | `DROPPED` | Đã hủy |
  | `SYNCED_FROM_GIT` | Đồng bộ từ Git |
  | `PROGRESS_NOTE` | Cập nhật bước con |

- Test cũ phải sửa theo định dạng mới (ví dụ `"còn 94 phút"` thành `"còn 1 giờ 34 phút"`), không được xóa trường hợp đang kiểm.
- Tiêu chí thử tay không phải việc của worker: để trống và báo lại cho owner.

## Comments

- Xong trong 1 round (gate đạt, reviewer PASS, architect ký duyệt vì Risk high). Không có điểm nào khác spec ngoài các mục "Bổ sung so với spec" ở trên.
- Còn tiêu chí **(thử tay)** bằng Playwright trên Desktop `1440x900` và `iPhone 15`: chỉ người xem được, owner cần kiểm rồi xóa `.playwright-mcp/` nếu có.
