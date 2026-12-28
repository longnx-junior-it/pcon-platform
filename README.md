# PCon Platform

Nền tảng quản lý công trường xây dựng cho nhiều công ty (multi-tenant), đi từ thiết kế đến nghiệm thu bàn giao. Repo này hiện chứa máy chủ API và cơ sở dữ liệu.

## Mô hình nhiều công ty

- Mỗi công ty khách hàng là một **tenant**. Một người dùng có thể thuộc nhiều công ty, mỗi nơi một vai trò: `owner`, `admin`, `engineer`, `supervisor`, `viewer`.
- Mỗi công ty có nhiều **dự án**. Mỗi dự án có bảng khối lượng, tiến độ, nhật ký, nghiệm thu, tồn tại, yêu cầu làm rõ thiết kế và hồ sơ bàn giao.
- Dữ liệu được tách ở tầng cơ sở dữ liệu bằng Row Level Security của PostgreSQL. Mọi bảng nghiệp vụ mang `tenant_id`; mỗi giao dịch chạy dưới role `pcon_app` với `app.tenant_id` đã đặt, nên một truy vấn quên lọc cũng không đọc được dữ liệu công ty khác. Xem `db/migrations/001_init.sql` và `withTenant` trong `src/db.ts`.

## Linh động theo từng công ty, có hàng rào chung

Mỗi công ty tự chỉnh (`GET, PUT /t/:slug/settings`, định nghĩa ở `src/settings.ts`):

- Ngưỡng cảnh báo: chậm tiến độ, vượt khối lượng, số ngày chờ nghiệm thu, điểm rủi ro mức cao.
- Vai trò nào được kết luận nghiệm thu.
- Mẫu hồ sơ bàn giao và mẫu danh mục kiểm tra nghiệm thu.

Những điều không công ty nào tắt được:

- Ngưỡng chỉ chỉnh trong giới hạn của nền tảng, không đặt được về mức vô hiệu hoá cảnh báo.
- Vai trò chỉ đọc không bao giờ được duyệt nghiệm thu, và luôn phải có ít nhất một vai trò duyệt.
- Nghiệm thu đã đạt bị khoá: chỉ `admin` trở lên mới sửa, mở lại hay xoá, vì khối lượng thanh toán dựa vào đó.
- Mọi thao tác ghi đều vào nhật ký (`GET /t/:slug/audit`, chỉ `admin` đọc); thay đổi cấu hình lưu cả giá trị trước và sau.

Mỗi dự án có sổ rủi ro (`risks`: xác suất và tác động từ 1 đến 5, biện pháp, người phụ trách, hạn). Rủi ro mức cao tự vào cảnh báo của dự án và tổng quan công ty.

## Nhân công

Mỗi dự án có danh sách tổ đội và nhà thầu phụ (`crews`: tên, loại, công ty, nghề, đơn giá ngày công) và bảng chấm công theo ngày (`labor`: ngày, tổ đội, hạng mục khối lượng, số người, số công, đơn giá). Đơn giá được chép vào từng dòng chấm công để đổi giá về sau không làm sai chi phí cũ. `summary` trả về tổng số công và chi phí theo tổ đội, và với từng hạng mục: số công, khối lượng trên một công, chi phí nhân công trên một đơn vị.

## Chạy trên máy

Cần Node 22 và Docker.

```sh
docker compose up -d db
cp .env.example .env
npm install
DATABASE_URL=postgres://pcon:pcon@localhost:5432/pcon npm run dev
```

Máy chủ tự chạy migration khi khởi động và nghe ở cổng 3000.

## CI chạy tại máy

Repo không dùng CI trên cloud. Một lệnh chạy toàn bộ kiểm tra trên máy:

```sh
npm run ci
```

Lệnh này tự bật PostgreSQL bằng Docker, tạo cơ sở dữ liệu `pcon_test`, rồi chạy kiểm tra kiểu và toàn bộ kiểm thử trên PostgreSQL thật. Nếu đã có sẵn PostgreSQL, đặt `DATABASE_URL` trỏ tới một cơ sở dữ liệu có chữ `test` trong tên; kiểm thử **xoá sạch schema `public`** của cơ sở dữ liệu đó nên script từ chối tên khác.

Sau `npm install`, git tự chạy lệnh này trước mỗi lần `git push` (hook ở `.githooks/pre-push`). Push sẽ bị chặn khi có bài kiểm thử hỏng.

## API

Mọi yêu cầu trừ đăng ký và đăng nhập cần header `Authorization: Bearer <token>`.

| Đường dẫn | Việc |
| --- | --- |
| `POST /auth/register` | Tạo tài khoản và công ty mới, người tạo là `owner` |
| `POST /auth/login`, `POST /auth/logout`, `GET /me` | Phiên đăng nhập và danh sách công ty của tôi |
| `POST /auth/accept-invite` | Thành viên được mời đặt mật khẩu |
| `GET, POST /t/:slug/members`, `PATCH, DELETE /t/:slug/members/:userId` | Thành viên và vai trò trong công ty |
| `GET /t/:slug/overview` | Tiến độ, giá trị và số cảnh báo của mọi dự án trong công ty |
| `GET, POST /t/:slug/projects`, `GET, PUT, DELETE /t/:slug/projects/:pid` | Dự án |
| `GET /t/:slug/projects/:pid/summary` | Tiến độ, dự báo ngày xong, giá trị nghiệm thu, cảnh báo |
| `GET /t/:slug/projects/:pid/changes?since=` | Mọi thay đổi từ một thời điểm, gồm cả bản ghi đã xoá |
| `GET /t/:slug/projects/:pid/:loại`, `PUT, DELETE .../:loại/:id` | Bản ghi của dự án |

`:loại` là một trong `boq`, `tasks`, `logs`, `inspections`, `issues`, `rfis`, `risks`, `crews`, `labor`, `handover`. Định nghĩa trường nằm ở `src/resources.ts`.

`PUT` nhận `id` do phía client sinh (UUID) và là thao tác ghi đè an toàn khi gửi lại. Cùng với `changes`, đây là nền cho ứng dụng hiện trường chạy offline: lưu trên máy, gửi lại khi có mạng, rồi kéo thay đổi về.

Quyền: `viewer` chỉ đọc; `engineer` và `supervisor` ghi dữ liệu dự án; `admin` quản lý dự án và thành viên; chỉ `owner` xoá dự án.

## Chưa có

- Giao diện web và ứng dụng hiện trường offline.
- Các tính năng AI phía máy chủ (đọc nhật ký, bóc khối lượng, phân tích ảnh, soạn biên bản).
- Gửi email mời: hiện API trả `inviteToken` cho quản trị viên.
- Phân quyền theo từng dự án (bảng `project_members` đã có, API chưa dùng), giới hạn tần suất, lưu ảnh, tính phí theo gói.
