# Hướng dẫn Deploy LinguaFlow AI lên Oracle Cloud Always Free + Neon + Docker Redis

Kiến trúc triển khai tối ưu chi phí (**\$0 hosting**):
- **Database (PostgreSQL):** Neon Free (Direct URL, tự scale về 0 khi rảnh).
- **Backend + Redis + HTTPS:** 1 VM **Oracle Cloud Always Free (Ampere A1)** chạy `compose.prod.yaml` (`redis` + `api` + `worker` + `caddy`).
- **Web Frontend:** Cloudflare Pages hoặc Vercel (Free, có sẵn `public/_redirects` và `vercel.json` cho SPA routing).
- **Chrome Extension:** `frontend/extension/` đã mở quyền `https://*/*` để nhập trực tiếp URL backend HTTPS trong popup.

---

## 0. Việc cần làm ngay ở máy local (khi bạn vừa gắn Neon URL vào `backend/.env`)

Vì `DATABASE_URL` đã chuyển sang Neon, khi test ở máy local bạn **không cần bật container Postgres nữa**, chỉ cần bật Redis và đẩy schema lên Neon:

```powershell
cd d:\Translate\backend

# 1. Chỉ bật Redis local (nếu chưa bật)
docker compose up -d redis

# 2. Tạo toàn bộ bảng trên Neon PostgreSQL
pnpm prisma:deploy

# 3. Chạy backend + worker như bình thường
pnpm start:dev
```

> **Lưu ý về chuỗi kết nối Neon:**
> Lấy chuỗi **Direct connection** (hostname **không** chứa `-pooler`, cuối chuỗi có `?sslmode=require`), ví dụ:
> `postgresql://user:pass@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`
> Tránh dùng `-pooler` vì `prisma migrate deploy` cần kết nối trực tiếp để giữ advisory lock.

---

## 1. Tạo VM trên Oracle Cloud Always Free

1. Tạo Compute Instance với shape **`VM.Standard.A1.Flex` (Ampere ARM64)**:
   - Chọn **2 OCPU + 12 GB RAM** (hoặc 1 OCPU + 6 GB RAM nếu muốn chia 2 VM), Boot Volume **50 GB**.
   - OS: **Ubuntu 24.04 Minimal / Standard**.
   - **Không** dùng `VM.Standard.E2.1.Micro` (1 GB RAM) vì sẽ thiếu RAM khi build Docker image.
2. Lưu file SSH private key (`.key`) và ghi lại **Public IP** của VM.

---

## 2. Mở Firewall cổng 80 & 443 trên Oracle (bắt buộc để Caddy cấp HTTPS)

Oracle chặn cổng ở **2 lớp** — cần mở cả 2:

### Lớp 1: Oracle Cloud Web Console (VCN Security List)
1. Vào **Networking -> Virtual Cloud Networks -> chọn VCN của VM -> Subnet -> Security Lists -> Default Security List**.
2. Bấm **Add Ingress Rules** và thêm 2 rule:
   - Source CIDR: `0.0.0.0/0`, IP Protocol: `TCP`, Destination Port Range: **`80`**
   - Source CIDR: `0.0.0.0/0`, IP Protocol: `TCP`, Destination Port Range: **`443`**

### Lớp 2: Firewall bên trong Ubuntu VM
SSH vào VM và mở port `80`, `443` trong `iptables` (image Ubuntu của Oracle có sẵn rule chặn 80/443):

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

*(Nếu hệ thống báo chưa có `netfilter-persistent`, cài bằng `sudo apt-get update && sudo apt-get install -y iptables-persistent` rồi chạy lại `sudo netfilter-persistent save`.)*

---

## 3. Trỏ tên miền (DNS) về Oracle VM

Caddy cần tên miền thật để tự động xin chứng chỉ SSL (HTTPS + WSS cho Socket.IO):
1. Tạo bản ghi **A**: `api.yourdomain.com` -> **Public IP của Oracle VM** (có thể dùng domain riêng hoặc subdomain miễn phí như DuckDNS).
2. Nếu bạn dùng **Cloudflare DNS** và bật Proxy (đám mây cam), vào mục **SSL/TLS -> Overview** chọn chế độ **Full (strict)** (hoặc tắt proxy tạm trong vài phút đầu để Caddy lấy cert xong rồi bật lại).

---

## 4. Cài Docker và chạy Backend trên Oracle VM

SSH vào Oracle VM và chạy:

```bash
# Cài Docker + Docker Compose plugin
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
newgrp docker

# Kéo source code (nhớ dùng đúng nhánh bạn đang phát triển)
git clone <URL_REPO_CUA_BAN> linguaflow
cd linguaflow/backend
```

Tạo file `.env` trong `linguaflow/backend/.env` với thông tin production (sinh secret ngẫu nhiên bằng `openssl rand -hex 32`):

```env
NODE_ENV=production
APP_NAME="LinguaFlow AI"

# Domain backend trỏ về Oracle VM (Caddy dùng để cấp HTTPS)
DOMAIN=api.yourdomain.com
API_PORT=3000
API_URL=https://api.yourdomain.com

# Domain Web Frontend (Vercel / Cloudflare Pages)
WEB_URL=https://app.yourdomain.com
CORS_ORIGIN=https://app.yourdomain.com

# Neon Direct Connection String (không dùng -pooler)
DATABASE_URL=postgresql://USER:PASS@ep-xxxx.region.aws.neon.tech/neondb?sslmode=require

# Redis chạy trong Docker trên cùng Oracle VM (chỉ cần đặt password mạnh)
REDIS_PASSWORD=THAY_BANG_MAT_KHAU_MANH_32_KY_TU

# Auth JWT (mỗi cái >= 16 ký tự, nên dùng openssl rand -hex 32)
JWT_ACCESS_SECRET=THAY_BANG_CHUOI_NGAU_NHIEN_ACCESS
JWT_REFRESH_SECRET=THAY_BANG_CHUOI_NGAU_NHIEN_REFRESH
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
JWT_EXTENSION_EXPIRES_IN=30d

# Google Sign-In (tùy chọn, để trống nếu chỉ dùng email/mật khẩu)
GOOGLE_CLIENT_ID=

# AI & Streaming STT
AI_PROVIDER=groq
AI_API_KEY=gsk_...
AI_BASE_URL=
AI_TRANSCRIPTION_MODEL=
AI_TRANSLATION_MODEL=llama-3.1-8b-instant
AI_TEXT_API_KEY=
AI_TEXT_BASE_URL=
AI_TTS_MODEL=
AI_TTS_VOICE=
AI_REALTIME_TRANSCRIPTION_MODEL=

DEEPGRAM_API_KEY=...
DEEPGRAM_MODEL=nova-3

# Upload & Storage
MAX_VIDEO_SIZE_MB=500
MAX_AUDIO_SIZE_MB=100
STORAGE_DRIVER=local
```

Khởi chạy toàn bộ stack (`redis` + `api` + `worker` + `caddy`):

```bash
docker compose -f compose.prod.yaml --env-file .env up -d --build
```

> `api` sẽ tự động chạy `prisma migrate deploy` trước khi khởi động server, nên nếu Neon DB chưa có bảng thì nó tự tạo luôn.

Kiểm tra trạng thái và test kết nối:

```bash
docker compose -f compose.prod.yaml ps
docker compose -f compose.prod.yaml logs -f api caddy

# Test API & kết nối Neon
curl https://api.yourdomain.com/api/v1/health/ready
```

Kết quả mong đợi: `database` trả về `"up"`.

---

## 5. Deploy Web Frontend (Vercel hoặc Cloudflare Pages)

1. Import repo lên **Vercel** hoặc **Cloudflare Pages**:
   - **Root Directory:** `frontend`
   - **Build Command:** `pnpm build`
   - **Output Directory:** `dist`
2. Thêm biến môi trường khi build:
   - `VITE_API_URL=https://api.yourdomain.com`
3. SPA routing đã cấu hình sẵn qua [frontend/vercel.json](frontend/vercel.json) và [frontend/public/_redirects](frontend/public/_redirects).
4. Nếu dùng **Google Sign-In**, vào [Google Cloud Console](https://console.cloud.google.com/apis/credentials) -> OAuth Client ID -> thêm `https://app.yourdomain.com` vào **Authorized JavaScript origins**.

---

## 6. Chia sẻ Chrome Extension cho người dùng

Thư mục extension nằm ở `frontend/extension/`. Hiện tại `manifest.json` đã bật `https://*/*` nên bạn có thể phát hành theo 2 cách:

- **Cách nhanh (nhóm bạn bè/nội bộ):**
  1. *(Tùy chọn)* Đổi `DEFAULT_API_URL` trong `frontend/extension/service-worker.js` và giá trị mặc định trong `frontend/extension/popup.js` thành `https://api.yourdomain.com` để người dùng không cần gõ tay.
  2. Nén thư mục `frontend/extension/` thành `.zip` gửi cho người dùng.
  3. Người dùng giải nén -> mở `chrome://extensions` -> bật **Developer mode** -> **Load unpacked** -> mở popup Extension -> nhập **Backend URL** (`https://api.yourdomain.com`), đăng nhập và dùng.
- **Cách công khai rộng rãi (Chrome Web Store):**
  - Trước khi submit lên Chrome Web Store, nên thu hẹp `"https://*/*"` trong `frontend/extension/manifest.json` về đúng `"https://api.yourdomain.com/*"` để duyệt nhanh hơn.

---

## 7. Vận hành & cập nhật sau này

Khi sửa code mới và muốn cập nhật lên Oracle VM:

```bash
cd ~/linguaflow/backend
git pull
docker compose -f compose.prod.yaml --env-file .env up -d --build
```

Backup dữ liệu upload video/audio nằm trong Docker volume `uploads_data` (database đã có Neon quản lý & backup riêng).
