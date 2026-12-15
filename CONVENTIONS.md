# Quy ước viết code Starlight

Dùng chung cho `starlight-world` và `starlight-game-server`; hai repo giữ cùng một bản. Đây là cách code đang được viết, ghi lại thành quy tắc. Phần đánh dấu **(test)** được `conventions.test.ts` kiểm trong CI; phần còn lại do người review giữ.

Sửa file này thì sửa cả hai repo trong cùng đợt.

## 1. Ngôn ngữ

- Code, tên biến, comment, tên commit và mô tả PR viết bằng tiếng Anh.
- Chữ người chơi nhìn thấy (UI, lời thoại, thông báo lỗi gửi về client) viết bằng tiếng Việt.
- Tài liệu quy tắc và bàn giao trong `docs/` viết bằng tiếng Việt; tài liệu kỹ thuật cho người ngoài (README, PLATFORM) có thể bằng tiếng Anh.

## 2. Định dạng

- 2 dấu cách, không tab, xuống dòng LF, UTF-8, có dòng trống cuối file (`.editorconfig`).
- Nháy đơn cho chuỗi, có dấu chấm phẩy, dấu phẩy cuối khi viết nhiều dòng.
- Dòng nên dưới 160 ký tự. Dòng dài hơn thì tách ra, trừ một biểu thức JSX hoặc một lời gọi mà tách ra khó đọc hơn.
- Chưa dùng Prettier hay ESLint: gần 800 dòng hiện có dài hơn 160 ký tự, chạy formatter bây giờ sẽ đụng vào mọi PR đang mở. Khi bật, làm một PR chỉ có định dạng, lúc không còn PR nào mở.

## 3. TypeScript

- `strict` bật ở cả hai repo; không tắt từng phần.
- Không dùng `any` trong code chạy thật **(test)**. Dữ liệu chưa rõ kiểu là `unknown`, rồi thu hẹp bằng kiểm tra (xem `parseClientMessage`). Test được dùng `any` khi giả lập.
- Không `@ts-ignore` **(test)**. Khi thật cần, dùng `@ts-expect-error` kèm lý do, và chỉ trong test.
- Không `enum` **(test)**. Dùng hợp chuỗi (`'swing' | 'thrust'`) hoặc object `as const` như `PType` trong `particles.ts`.
- `interface` cho hình dạng object, `type` cho hợp, giao và kiểu suy ra.
- Chỉ export theo tên. `export default` chỉ ở file vào (`apps/*/entry.tsx`), file cấu hình (`*.config.ts`) và khai báo `*.d.ts` **(test)**.
- `import type` cho import chỉ có kiểu.
- Hằng số có đơn vị ghi đơn vị trong tên hoặc trong comment: `MAX_MOVE_WINDOW_MS`, `GATHER_RANGE` (ô), `/** tiles per second */`.

## 4. Gói và ranh giới

| Gói | Được biết | Không được biết |
| --- | --- | --- |
| `content`, `sim`, `net-protocol` | Nhau (sim dùng content) | React, DOM, Babylon, `save`, `runtime`, `ui`, `platform` (`sim/boundary.test.ts`) |
| `client-net`, `save` | `sim`, `content`, `net-protocol` | React, Babylon, `runtime`, `ui` |
| `platform` | Không gói nào khác | |
| `render-babylon` | Babylon | Luật game (`sim`, `content`) |
| `runtime` | Mọi gói trên | `ui` (trừ font) |
| `ui` | Mọi gói | |
| `server-core` (repo server) | `sim`, `content`, `net-protocol` | Socket, timer, `fs`, `Date.now()` (đồng hồ được truyền vào) |

- Luật game nằm trong `sim` để máy chủ chạy được cùng một code. Code mới về chiến đấu, quái hay kinh tế đặt ở `sim`, không đặt trong `GameCanvas.tsx`.
- Trong `sim`, `content`, `net-protocol` không gọi `Math.random()` hay `Date.now()` **(test)**. Số ngẫu nhiên đi qua tham số `Rng` (`sim/rng.ts`), thời gian đi qua tham số. `ambientRng` chỉ dành cho client offline.
- Giữa các gói, import qua alias `@starlight/<gói>/<file>`; trong cùng gói, import tương đối. Không import tương đối sang gói khác (`../../sim/src/...`) **(test)**.
- Máy chủ lấy luật từ submodule `vendor/starlight-world`; đổi luật thì sửa ở `starlight-world` rồi bump submodule.

## 5. Hiệu năng trong vòng lặp khung hình

Áp dụng cho code chạy mỗi khung hình (`frame` trong `GameCanvas.tsx`, `Renderer.render`, `Scene3D.update/render/lighting`) và mỗi tick máy chủ (`Room.tick`, `presenceTick`).

- Không tạo object, mảng, closure hay `Color3`/`Vector3` mới mỗi khung hình khi có thể dùng lại. Dùng `setRgb`, `vec.set(...)`, `copyFrom`, mảng giữ trên instance rồi đặt `length = 0`.
- Không `map().filter().sort()` trên danh sách lớn mỗi khung hình; một vòng `for` đổ vào mảng dùng lại.
- Thứ chỉ đổi theo ngày, theo mùa hay theo lần dựng (thời tiết, nhân vật nhiệm vụ, danh sách vật che) thì tính một lần rồi giữ, kèm khoá để biết khi nào tính lại.
- Không spread hai mảng lớn chỉ để `find` (`[...a, ...b].find`); tìm trong từng mảng.
- So khoảng cách bằng bình phương khi chỉ cần so (`dx * dx + dy * dy < r * r`).
- Máy chủ: chuỗi JSON đã dựng để so thay đổi thì dùng lại để gửi (`encodedText`); tin gửi nhiều người chỉ mã hoá một lần.
- Mesh, vật liệu và texture tạo một lần rồi bật/tắt hoặc dùng instance; không tạo lại khi chỉ đổi vị trí hay màu.

## 6. Kích thước file và cấu trúc

- File mới không quá 800 dòng **(test)**. Các file đã lớn hơn (`GameCanvas.tsx`, `SocialHud.tsx`, `renderer.ts`, `content.ts`, `village.ts`, `sprites.ts`, `GameScreen.tsx`, `scene.ts`, `monsters.ts`) nằm trong danh sách ngoại lệ của test; tách chúng dần, không thêm phần mới vào chúng nếu có thể đặt ở file riêng.
- Một file một việc. Hàm thuần (không đọc DOM, không giữ trạng thái) tách khỏi component để test được.
- Không để code chết: module không ai import, hàm public không ai gọi thì xoá. Git còn giữ lịch sử.
- Không giữ comment kiểu nhật ký (ngày, tên PR); lịch sử thuộc về commit.

## 7. Comment

- Comment giải thích vì sao, không lặp lại code. Viết thành câu đầy đủ.
- Export có JSDoc một dòng `/** ... */` khi tên chưa nói đủ.
- Giá trị chỉnh tay (tốc độ, khoảng cách, màu) ghi lý do chọn hoặc nguồn đo.

## 8. Test

- Test đặt cạnh file: `foo.ts` có `foo.test.ts`. Dùng vitest.
- Luật game (`sim`), giao thức và `server-core` có test cho mỗi thay đổi hành vi. Code vẽ chỉ test phần thuần (tính toán, chọn màu, chọn vật).
- Test không phụ thuộc giờ thật hay `Math.random`: truyền đồng hồ và `Rng` vào.
- Sửa lỗi thì thêm test tái hiện lỗi trước.
- Trước khi mở PR: `npm run typecheck` và `npm test` (repo world thêm `npm run build:web`, `npm run build:plugin`).

## 9. Commit, nhánh và PR

- Tên commit và PR theo Conventional Commits: `feat(scope): ...`, `fix(scope): ...`, `perf(...)`, `refactor(...)`, `docs: ...`, `chore: ...`. Phần sau dấu hai chấm nói kết quả người chơi thấy, viết thường.
- Mỗi PR một việc, nhỏ đủ để đọc trong một lần. Đổi hành vi và dọn code không chung một PR.
- Mô tả PR có "Before:" và "After:" bằng lời thường, rồi "How" ngắn.
- Squash merge khi CI xanh, rồi xoá nhánh.
- Không commit khoá API, token, `.env`, đường dẫn cá nhân, file build (`dist/`, `*.tsbuildinfo`).
