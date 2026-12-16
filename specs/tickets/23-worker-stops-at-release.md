# 23: Worker dừng khi change đã mở PR release

**What to build:** Khi Reviewer mở PR release, cửa sổ Worker tự thức, báo change đã release và dừng. Không chờ owner merge PR.

**Blocked by:** [14](14-wait-for-turn.md) Chờ tới lượt bằng lệnh nền

**Status:** done

**Spec:** [03 mục 2](../03-WAIT.md)

- [x] Change vào `RELEASE_PR` thì lệnh chờ của Worker thoát ngay với `TERMINAL`.
- [x] Ở `APPROVED` và `IN_UAT`, Worker vẫn chờ như cũ.
- [x] Reviewer vẫn nhận `OWNER_TURN` ở `RELEASE_PR`.
- [x] Owner mở lại change từ `RELEASE_PR`: chạy lại Worker thì nhận được việc.

## Comments

- Gặp khi chạy thật change `0014-rename-workspace-nav-labels` của SoHocVu: PR release đã mở mà Worker vẫn chờ, vì trước đây chỉ `DONE` và `DROPPED` mới kết thúc.
