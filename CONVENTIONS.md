# Quy ước viết code Starlight (party game)

Dùng chung cho `starlight-world` và `starlight-game-server`; hai repo giữ cùng một bản. Phần đánh dấu **(test)** được `conventions.test.ts` kiểm trong CI; phần còn lại do người review giữ. Sửa file này thì sửa cả hai repo trong cùng đợt.

## 1. Ngôn ngữ

- Code, tên biến, comment, tên commit và mô tả PR viết bằng tiếng Anh (commit gần đây có thể bằng tiếng Việt).
- Chữ người chơi nhìn thấy (UI, thông báo lỗi gửi về client) viết bằng tiếng Việt.
- Tài liệu thiết kế trong `docs/` viết bằng tiếng Việt.

## 2. Định dạng

- 2 dấu cách, không tab, xuống dòng LF, UTF-8, có dòng trống cuối file (`.editorconfig`).
- Nháy đơn cho chuỗi, có dấu chấm phẩy, dấu phẩy cuối khi viết nhiều dòng.
- Dòng nên dưới 160 ký tự.

## 3. TypeScript

- `strict` bật ở cả hai repo.
- Không dùng `any` trong code chạy thật **(test)**. Dữ liệu chưa rõ kiểu là `unknown`, rồi thu hẹp bằng kiểm tra (xem `parseClientMessage`).
- Không `@ts-ignore` **(test)**; không `enum` **(test)**: dùng hợp chuỗi (`'collapse' | 'stars'`) hoặc object `as const`.
- Chỉ export theo tên; `export default` chỉ ở file cấu hình (`*.config.ts`) và `*.d.ts` **(test)**.
- `import type` cho import chỉ có kiểu.
- Hằng số có đơn vị ghi đơn vị trong tên hoặc comment (`TILE_SIZE` m, `*_TICKS`).

## 4. Gói và ranh giới

| Gói | Được biết | Không được biết |
| --- | --- | --- |
| `party-sim` | Không gói nào | DOM, mạng, đồng hồ |
| `party-net` | `party-sim` | Socket, timer, DOM, `Date.now()` (đồng hồ được truyền vào) |
| `render-babylon` | Babylon | Luật game |
| `apps/party-web` | Mọi gói | |

- Luật game nằm trong `party-sim` để máy chủ và client chạy cùng một code.
- Trong `party-sim` và `party-net` không gọi `Math.random()` hay `Date.now()` **(test)**. Số ngẫu nhiên đi qua seed (`rng.ts`), thời gian đi qua tham số.
- Giữa các gói, import qua alias `@starlight/<gói>`; trong cùng gói, import tương đối. Không import tương đối sang gói khác **(test)**.
- Máy chủ lấy luật từ submodule `vendor/starlight-world`; đổi luật thì sửa ở `starlight-world` rồi bump submodule.

## 5. Mạng

- Server là nguồn sự thật; server tick là đồng hồ. Mọi tin từ client đi qua `parseClientMessage` (một cổng duy nhất).
- Đổi giao thức không tương thích thì tăng `PROTOCOL_VERSION`.
- Thay đổi netcode phải có kịch bản trong `party-net` (bộ mô phỏng mạng) chứng minh được.

## 6. Kích thước file

- File nguồn không quá 800 dòng **(test)**.
