# Ứng dụng TOTP/2FA

Ứng dụng web tối giản để tạo mã TOTP trực tiếp trên trình duyệt. Secret không được gửi lên server.

## Input hỗ trợ

- Secret Base32.
- URI `otpauth://totp/...`.
- Chuỗi có nhãn `secret:` hoặc `secret=`.

## Cách hoạt động

- Đồng bộ giờ qua `/api/time`, fallback sang đồng hồ hệ thống nếu API không khả dụng.
- Tạo mã bằng `otpauth`; nếu CDN không khả dụng, ứng dụng có fallback TOTP SHA-1 nội bộ.
- Hiển thị thời gian còn lại và cho phép sao chép mã.

## Chạy local

```bash
npm install
npm run dev:frontend
```

Build và chạy production trên VPS:

```bash
npm ci
npm run build
npm start
```

Mặc định `server.js` lắng nghe ở `0.0.0.0:3000` (tùy chỉnh qua `HOST`, `PORT` trong `.env` hoặc biến môi trường; đặt `HOST=127.0.0.1` / `BIND_HOST=127.0.0.1` nếu chỉ mở qua Nginx cùng máy) và phục vụ cả `dist/` lẫn `/api/*`. Nếu đứng sau Nginx, cấu hình proxy `/api/` về Node (truyền `Host` và `X-Forwarded-Host`):

```nginx
location /api/ {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Host $host;
}
```
