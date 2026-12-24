# Tộc Phạm Phú — Gia phả số

Ứng dụng quản lý gia phả dòng họ, đang chạy tại [tocphamphu.com](https://tocphamphu.com). Con cháu ở nhiều nơi cùng xem sơ đồ phả hệ, tra cứu danh xưng, theo dõi ngày giỗ, đọc tin tức dòng họ và hỏi **Trợ lý AI** về gia phả. Dữ liệu do chính dòng họ tự lưu trữ.

Dự án phát triển tiếp từ mã nguồn mở [homielab/giapha-os](https://github.com/homielab/giapha-os). Toàn bộ giao diện được thiết kế trước trong [pen.dev](https://pen.dev) (file `tocphamphu.pen`); ảnh trong README này được xuất trực tiếp từ file thiết kế đó.

![Trang chủ](docs/screenshots/pencil/desktop/01-home.jpg)

## Mục lục

- [Tính năng](#tính-năng)
- [Giao diện](#giao-diện)
  - [Gia phả](#gia-phả)
  - [Trợ lý AI](#trợ-lý-ai)
  - [Quản trị & responsive](#quản-trị--responsive)
- [Kiến trúc](#kiến-trúc)
- [Chạy trên máy cá nhân](#chạy-trên-máy-cá-nhân)
- [Kiểm thử](#kiểm-thử)
- [Triển khai](#triển-khai)
- [Phân quyền](#phân-quyền)
- [Quyền riêng tư](#quyền-riêng-tư)
- [Giấy phép](#giấy-phép)

## Tính năng

- **Sơ đồ phả hệ**: xem dạng danh sách, cây (tree) và sơ đồ tư duy (mindmap), lọc theo đời, phái, chi.
- **Hồ sơ thành viên**: thông tin, ảnh đại diện, cha mẹ, vợ/chồng, con, con dâu/con rể; nút **Xem cây gia phả** mở cây tại đúng người đó.
- **Tra cứu danh xưng**: tự xác định cách gọi (Bác, Chú, Cô, Dì…) giữa hai người.
- **Trợ lý AI** (`/ai-advisor`): hỏi đáp về gia phả bằng tiếng Việt, mỗi cuộc trò chuyện có URL riêng (`/ai-advisor/{id}`), chọn người trùng tên kèm ảnh (đời cao nhất lên đầu), trả lời kèm cây gia phả 1 đời.
- **Sự kiện & ngày giỗ**, **tin tức / bài viết**, **thư viện ảnh**.
- **Thống kê**: nhân khẩu học dòng họ, thống kê sử dụng Trợ lý AI.
- **Dữ liệu**: nhập/xuất JSON, CSV, GEDCOM; xét duyệt yêu cầu bổ sung thông tin.
- **Đăng nhập bằng số điện thoại + mã PIN**, OTP qua SMS, phân quyền Admin / Editor / Member, lịch sử đăng nhập.
- **Responsive**: sidebar quản trị đầy đủ trên desktop, thanh icon trên tablet, menu trượt (drawer) trên điện thoại.

## Giao diện

### Gia phả

| Danh sách thành viên | Sơ đồ cây |
| --- | --- |
| ![Danh sách thành viên](docs/screenshots/pencil/desktop/10-members.jpg) | ![Sơ đồ cây](docs/screenshots/pencil/desktop/11-tree.jpg) |
| **Mindmap** | **Chi tiết thành viên** |
| ![Mindmap](docs/screenshots/pencil/desktop/12-mindmap.jpg) | ![Chi tiết thành viên](docs/screenshots/pencil/desktop/13-member-detail.jpg) |
| **Tra cứu danh xưng** | **Thống kê** |
| ![Tra cứu danh xưng](docs/screenshots/pencil/desktop/17-kinship.jpg) | ![Thống kê](docs/screenshots/pencil/desktop/18-stats.jpg) |

### Trợ lý AI

| Màn chào | Hội thoại |
| --- | --- |
| ![Trợ lý AI](docs/screenshots/pencil/desktop/07-ai-advisor.jpg) | ![Hội thoại](docs/screenshots/pencil/desktop/07-ai-advisor-chat.jpg) |

### Quản trị & responsive

Menu quản trị chia 4 nhóm (**Nội dung**, **Gia phả & Dữ liệu**, **Trợ lý AI**, **Hệ thống**), dùng chung một cấu hình (`frontend/lib/dashboardNav.ts`) cho cả ba kích thước màn hình:

| Màn hình | Hiển thị |
| --- | --- |
| Desktop (≥ 1024px) | Sidebar 240px, các nhóm thu gọn/mở được |
| Tablet (768–1023px) | Thanh icon 76px, rê chuột hiện tên; nút cuối mở menu đầy đủ |
| Điện thoại (< 768px) | Nút ☰ trên header mở drawer: các trang chính + menu quản trị (chỉ mở nhóm đang xem) |

| Sidebar (desktop) | Điện thoại — menu mở | Tablet — thanh icon | Tablet — menu mở |
| --- | --- | --- | --- |
| ![Admin sidebar](docs/screenshots/pencil/responsive/admin-sidebar.png) | ![Drawer điện thoại](docs/screenshots/pencil/responsive/mobile-admin-drawer.png) | ![Rail tablet](docs/screenshots/pencil/responsive/tablet-admin-rail.png) | ![Drawer tablet](docs/screenshots/pencil/responsive/tablet-admin-drawer.png) |

| Đăng nhập | Lịch sử chat AI (điện thoại) |
| --- | --- |
| ![Đăng nhập](docs/screenshots/pencil/desktop/08-login.jpg) | ![Lịch sử chat trên điện thoại](docs/screenshots/pencil/responsive/mobile-chat-history.png) |

Ảnh chụp từ ứng dụng thật (phiên bản cũ) vẫn nằm trong [docs/screenshots/](docs/screenshots/).

## Kiến trúc

```
Trình duyệt ──► frontend (Next.js 16, Vercel)
                 │  /api/v1/*  ──rewrite──►  backend (Rust + Axum, /v1/*)
                 │                              └─► PostgreSQL 16 + pgvector
                 └  /api/chat  ────────────►  AI service (Python, repo rag riêng, :5000)
                                                └─ đọc dữ liệu gia phả qua backend
```

| Thư mục | Thành phần | Cổng local |
| --- | --- | --- |
| `frontend/` | Next.js App Router, Tailwind v4, Vitest, Playwright | 3002 |
| `backend/` | Rust, Axum, sqlx | 4000 |
| `docker-compose.yml` | Postgres 16 + pgvector | 5434 |
| repo rag (riêng) | Trợ lý AI (Flask + LangChain) | 5000 |
| `deploy/backend/` | Docker Compose cho server production | — |

Tài liệu thêm: biến môi trường ở [docs/deploy/ENVIRONMENT.md](docs/deploy/ENVIRONMENT.md), ghi chú chuyển từ Supabase sang PostgreSQL ở `docs/migration/`, bảng đối chiếu NestJS → Rust ở [backend/PARITY.md](backend/PARITY.md), SQL Supabase cũ ở `docs/legacy-supabase/`.

## Chạy trên máy cá nhân

Yêu cầu: Node.js 22+ (frontend), Rust stable (backend), Docker.

1. **Database**

   ```bash
   docker compose up -d   # Postgres 16 + pgvector trên cổng 5434
   ```

2. **Backend**

   ```bash
   cd backend
   cp .env.example .env   # điền DATABASE_URL, JWT_ACCESS_SECRET, ...
   cargo run -- migrate deploy   # áp dụng backend/prisma/migrations (ghi vào _prisma_migrations)
   cargo run                     # http://localhost:4000/v1/health
   ```

3. **Frontend**

   ```bash
   cd frontend
   cp .env.example .env.local   # BACKEND_INTERNAL_URL=http://localhost:4000, JWT_ACCESS_SECRET giống backend
   npm ci
   npm run dev                  # http://localhost:3002
   ```

4. **Trợ lý AI** (tuỳ chọn): chạy repo rag trên cổng 5000 và đặt `BACK_END_AI_URL=http://localhost:5000` trong `frontend/.env.local`. Không có AI service thì các trang khác vẫn chạy bình thường.

Migration mới: thêm thư mục `backend/prisma/migrations/<YYYYMMDDHHMMSS>_<tên>/migration.sql` (SQL thuần) rồi chạy `cargo run -- migrate deploy`. Lịch sử `_prisma_migrations` cũ được giữ nguyên; `cargo run -- migrate status` cho biết migration nào chưa áp dụng.

## Kiểm thử

```bash
# frontend
cd frontend
npm test            # Vitest
npm run lint
npm run build
npx playwright test # E2E, cần backend + frontend đang chạy

# backend
cd backend
cargo run -- seed-test   # tạo lại giapha_test (migrations + dữ liệu mẫu)
cargo clippy --all-targets -- -D warnings
cargo test               # unit test + test theo route (cần DATABASE_URL_TEST)
```

## Triển khai

- **Frontend**: Vercel, Root Directory `frontend`. `BACKEND_INTERNAL_URL` và `JWT_ACCESS_SECRET` được gắn lúc build, nên đổi biến môi trường thì phải redeploy production (không dùng build cache).
- **Backend**: GitHub Actions [`backend-deploy.yml`](.github/workflows/backend-deploy.yml) chạy khi push lên `main` có thay đổi trong `backend/**` hoặc `deploy/backend/**`, build image và khởi động lại Docker Compose trên server. Secrets nằm trong GitHub Actions secrets.
- **Trợ lý AI**: deploy từ repo rag riêng, sau backend.

## Phân quyền

1. **Admin**: toàn quyền, gồm toàn bộ menu quản trị.
2. **Editor**: thêm, sửa, xoá hồ sơ và quan hệ; xét duyệt **Yêu cầu bổ sung**.
3. **Member**: xem gia phả, sự kiện, tin tức, tra cứu và dùng Trợ lý AI.

## Quyền riêng tư

- Dữ liệu gia phả nằm trong database do dòng họ tự quản lý; tác giả mã nguồn không truy cập được.
- Trang sự kiện công khai ẩn thông tin của người còn sống; trang gia phả chỉ dành cho tài khoản đã đăng nhập.
- Không nhập thông tin cá nhân thật khi thử nghiệm trên môi trường demo.

## Giấy phép

Phân phối theo giấy phép MIT, kế thừa từ dự án gốc [homielab/giapha-os](https://github.com/homielab/giapha-os).
