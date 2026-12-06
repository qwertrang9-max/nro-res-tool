# NRO Res Tool (GitHub Actions & Web Studio)

Công cụ kéo tài nguyên (`ImgSources`, `ImgByName`, `Icon`, `BgItem`, `Effect`, `Monster`) từ các server Ngọc Rồng Online (NRO) qua **TCP** và **WebSocket (`ws://` / `wss://`)**, hỗ trợ **chạy trực tiếp trên trình duyệt (WebSocket Trực tiếp / GitHub Pages)**, **GitHub Actions**, cũng như chạy local qua Bridge/CLI và xem/lọc/xuất file ZIP ngay trên trình duyệt.

## Tính năng chính

- **Tương thích giao thức NRO & các server biến thể (SV Băng Giá, Girlkun75, J2ME, Unity)**:
  - Bắt tay key XOR (`CMD -27`), mã hoá luồng đọc/ghi, gói tin lớn 3 byte, Modified UTF-8.
  - Hỗ trợ cả **TCP thuần** lẫn **WebSocket (`ws://` / `wss://`)**, tự động ánh xạ `game.nrobang.xyz` → `wss://nrobang.xyz/game-ws`.
  - Kéo đủ 3 chế độ: **Session** (không cần tài khoản), **Account** (tự động tạo nhân vật nếu tài khoản mới chưa có nhân vật `CMD 2`, tự chờ hồi phiên `Vui lòng chờ Xs` khi chuyển zoom, và tự thử danh sách version `2.3.7` → `2.4.7` → `2.5.1` → `2.6.1` → `2.6.7` → `2.7.9`), và **Guest / Chơi mới (`userAo`)** (`CMD -29` sub `1`).
  - Tự động **khôi phục header PNG bị xáo trộn** ngay khi lưu hoặc nạp vào Kho Res: hỗ trợ cả PNG bị đảo ngược `N` byte đầu (VD: đảo 51 byte đầu trên một số server Girlkun/Unity) lẫn mặt nạ XOR 7 byte J2ME (`cRBC...`).
  - Tự động nhận diện packet `Monster` 1 byte / 2 byte, xử lý gói `Mob` không kèm byte cờ `frame` cuối, và tự phát hiện byte `loop` tuỳ chọn trong gói `Effect` (`CMD -66`).
  - Hỗ trợ `sendDelay` (mặc định `22ms` cho WebSocket) và kéo tuần tự từng zoom (`sequentialZooms`, tự bật cho cả WebSocket lẫn chế độ `Account`); tự kết nối lại và **tiếp tục đúng ID còn thiếu** khi rớt mạng.
  - Tự dò `ImgByName` (`mount_`, `aura_`, `set_eff_`, `hat_sau_`, `Skills_`, `banner_`, `log_`) + danh sách tên tuỳ chỉnh.
  - Hỗ trợ `Monster` (`DataMonster_*`, `ImageMonster_*.png`, `frameHT_NEWBOSS_*`).
- **Chạy trực tiếp trên GitHub Actions**:
  - Chạy trên runner đám mây của GitHub, đóng gói kết quả thành **Artifact ZIP** (`nro-res-<run_number>.zip`) và xuất bảng thống kê trực tiếp trong Job Summary.
- **Web UI (`index.html`) — Kho Res & Lọc ZIP**:
  - **WebSocket Trực tiếp**: Kéo thẳng từ trình duyệt (kể cả trên GitHub Pages) tới các server mở WebSocket (`wss://...`, có sẵn Preset **SV Băng Giá**), không cần Bridge hay GitHub PAT; tự chuyển sang Bridge/Actions khi đổi sang host TCP thuần.
  - Kích hoạt & theo dõi GitHub Actions ngay từ trình duyệt (với Fine-grained PAT).
  - Kéo server TCP hoặc `127.0.0.1` / LAN qua **WebSocket Bridge** (`bridge/nro-bridge.mjs`) với xem trước sprite trực tiếp.
  - Kéo thả file `.zip` (hỗ trợ cả **ZIP64** >65.535 file) tải từ GitHub Actions hoặc thư mục `res/` để xem ảnh sắc nét (`pixelated`), tự giải mã ảnh PNG bị đảo byte / XOR J2ME, xem mã Hex `DataMonster_*`, lọc theo Zoom / Loại / ID hoặc dải ID (`100-500`), và xuất lại file `.zip` đã lọc.

## Cách sử dụng

### 1. Kéo trực tiếp từ trình duyệt (WebSocket Trực tiếp — dùng ngay trên GitHub Pages)

1. Mở Web UI (`index.html`), ở mục **Cách chạy** chọn **WebSocket Trực tiếp**.
2. Nếu kéo **SV Băng Giá**, chọn nhanh ở ô **Chọn nhanh Server** → **SV Băng Giá** (tự điền `wss://nrobang.xyz/game-ws`, dải ID và `sendDelay=22ms`, `Kéo từng zoom`), hoặc nhập trực tiếp `wss://...` / `game.nrobang.xyz`.
3. Bấm **Bắt đầu kéo**, xem ảnh tải về trực tiếp và bấm **Xuất ZIP kết quả**.

### 2. Chạy trực tiếp trên GitHub Actions (không cần cài gì trên máy)

1. Mở repository trên GitHub → chọn tab **Actions** → chọn workflow **Kéo Res NRO (GitHub Actions)**.
2. Bấm **Run workflow**, nhập:
   - `host`: IP, domain TCP hoặc URL `ws://` / `wss://` (VD: `sv.example.com` hoặc `wss://nrobang.xyz/game-ws` / `game.nrobang.xyz`).
   - `port`: mặc định `14445` (hoặc `443` với `wss://`).
   - `mode`: `session`, `account` hoặc `guest` (nếu chọn `account`, nhập `username` và `password` — mật khẩu được che tự động bằng `::add-mask::` trong log; `guest` tự tạo tài khoản tạm `userAo`).
   - `zooms`, `types`, `ranges`, `img_names`, `advanced` (hỗ trợ thêm `senddelay=22`, `sequential=1`).
3. Chờ chạy xong rồi tải file `nro-res-<số>.zip` ở mục **Artifacts**.
4. Mở Web UI (`index.html`) → tab **Kho Res & Lọc ZIP** → kéo thả file ZIP vừa tải để xem và lọc xuất lại.

### 3. Chạy Web UI + Bridge trên máy (hỗ trợ cả `127.0.0.1` / LAN)

Yêu cầu **Node.js 22+** (khuyến nghị Node 22+ để có `WebSocket` client tích hợp sẵn, không cần `npm install` thêm bất kỳ gói nào):

```bash
# Khởi chạy cả Web UI lẫn WS Bridge trên http://127.0.0.1:8080
npm run serve
```

Hoặc chỉ bật Bridge để kết nối từ trang Web UI trên GitHub Pages (`ws://127.0.0.1:14446`):

```bash
npm run bridge
```

### 4. Chạy CLI trực tiếp (Terminal / GitHub Codespaces)

```bash
node cli/nro-res.mjs \
  --host wss://nrobang.xyz/game-ws \
  --port 443 \
  --mode session \
  --zooms 1,2,3,4 \
  --types ImgSources,ImgByName,Icon,BgItem,Mob \
  --ranges icon:0-32767,bgItem:0-1800,mob:0-150 \
  --send-delay 22 \
  --sequential 1 \
  --out ./res \
  --zip ./nro-res.zip
```

## Cấu trúc dự án

- `.github/workflows/pull-res.yml`: Workflow GitHub Actions kéo res và upload artifact.
- `shared/nro-protocol.js`: Lõi giao thức NRO (Reader, Writer, Session XOR, WebSocket transport, Puller, StorePaths) chạy chung cho cả Browser và Node.js.
- `shared/zip.js`: Trình đọc/ghi ZIP thuần JS hỗ trợ UTF-8, Store/Deflate và ZIP64.
- `cli/nro-res.mjs`: Công cụ dòng lệnh kéo res & tạo báo cáo.
- `cli/serve.mjs`: Server local phục vụ Web UI + WS Bridge.
- `bridge/nro-bridge.mjs`: Cầu nối WebSocket ↔ TCP / WebSocket thuần Node.js.
- `index.html`, `styles.css`, `app.js`: Giao diện Web Studio.
- `tests/`: Mock server NRO & bộ kiểm thử tự động (`npm test`).

## Kiểm thử

```bash
npm test
```
