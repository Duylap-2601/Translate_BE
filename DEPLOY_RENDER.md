# Hướng dẫn Deploy LinguaFlow AI Miễn Phí (Không Cần Thẻ Tín Dụng)

Kiến trúc **Kế hoạch 2** (chuyển từ Oracle sang PaaS free, **100% không cần thẻ tín dụng**):
- **Database (PostgreSQL):** Neon Free (`DATABASE_URL`)
- **Redis (BullMQ):** Redis Cloud Free 30 MB (`REDIS_URL`)
- **Backend (API + WebSocket + Worker trong 1 container):** Render Web Service Free (`region: singapore`, tự cấp link HTTPS + WSS)
- **Web Frontend:** Vercel hoặc Cloudflare Pages Free
- **Chrome Extension:** `frontend/extension/`

---

## Bước 1: Tạo Redis miễn phí trên Redis Cloud (1 phút, không cần thẻ)

1. Vào [redis.io/try-free](https://redis.io/try-free/) đăng ký tài khoản (dùng Google/GitHub).
2. Tạo 1 database mới:
   - Chọn **Free plan (30 MB)**.
   - Cloud provider & Region: chọn **AWS -> `ap-southeast-1` (Singapore)** (cùng khu vực với Render Singapore và Neon để độ trễ thấp nhất).
3. Tạo xong, vào tab **Configuration / Overview** của database đó lấy thông tin kết nối, ghép thành `REDIS_URL`:
   - `Public endpoint`: dạng `redis-12345.c1.ap-southeast-1-1.ec2.redns.redis-cloud.com:12345`
   - `Default user password`: bấm icon con mắt để copy.
   - Chuỗi `REDIS_URL` có dạng:
     ```text
     redis://default:PASSWORD_CUA_BAN@redis-12345.c1.ap-southeast-1-1.ec2.redns.redis-cloud.com:12345
     ```

---

## Bước 2: Đẩy code Backend mới lên GitHub

Code `backend/` đã được cập nhật sẵn để hỗ trợ `PORT` của Render, `REDIS_URL` (cả `redis://` và `rediss://` TLS) và tự chạy `prisma migrate deploy` khi container khởi động.

Trên máy Windows, commit & push nhánh `feat/streaming-deepgram-groq` trong `d:\Translate\backend`:

```powershell
cd d:\Translate\backend
git status
git add .
git commit -m "chore: support Render PORT, REDIS_URL TLS and auto migrate"
git push -u origin feat/streaming-deepgram-groq
```

---

## Bước 3: Deploy Backend lên Render (Free, không cần thẻ)

1. Vào [dashboard.render.com](https://dashboard.render.com/) -> đăng nhập bằng **GitHub**.
2. Bấm **New + -> Web Service** (hoặc **Blueprint** để tự đọc file `backend/render.yaml`):
   - Chọn repo **`Duylap-2601/Translate_BE`**
   - **Branch:** `feat/streaming-deepgram-groq`
   - **Region:** **Singapore**
   - **Runtime:** **Docker**
   - **Instance Type:** **Free** (`512 MB RAM`)
   - **Health Check Path:** `/api/v1/health`
3. Ở mục **Environment Variables**, thêm các biến sau:

   | Key | Value |
   | --- | --- |
   | `NODE_ENV` | `production` |
   | `DATABASE_URL` | Chuỗi Neon Direct URL (`postgresql://...?sslmode=require`, không có `-pooler`) |
   | `REDIS_URL` | `redis://default:PASSWORD@redis-xxxx...:PORT` lấy ở Bước 1 |
   | `TRUST_PROXY` | `1` (Render là edge 1 hop; nếu edge không ghi đè `X-Forwarded-For` thì đặt CIDR của proxy hoặc để `false`) |
   | `CORS_ORIGIN` | Tạm điền `http://localhost:5173` (xong Bước 4 quay lại sửa thành link Vercel) |
   | `JWT_ACCESS_SECRET` | Bấm **Generate** (hoặc nhập chuỗi ngẫu nhiên >= 16 ký tự) |
   | `JWT_REFRESH_SECRET` | Bấm **Generate** (hoặc nhập chuỗi ngẫu nhiên >= 16 ký tự) |
   | `AI_PROVIDER` | `groq` |
   | `AI_API_KEY` | Key Groq của bạn (`gsk_...`) |
   | `AI_TRANSLATION_MODEL` | `llama-3.1-8b-instant` |
   | `DEEPGRAM_API_KEY` | Key Deepgram của bạn |
   | `DEEPGRAM_MODEL` | `nova-3` |
   | `GOOGLE_CLIENT_ID` | *(Để trống nếu không dùng đăng nhập Google)* |

4. Bấm **Create Web Service**, đợi Render build Docker image (~3–5 phút).
5. Khi trạng thái chuyển sang **Live**, mở URL Render cấp (ví dụ `https://linguaflow-api.onrender.com/api/v1/health/ready`) — thấy `"status": "ok"` và `"database": "up"` là thành công!

---

## Bước 4: Deploy Web Frontend lên Vercel (1 lệnh từ Windows)

Mở PowerShell trên máy Windows:

```powershell
cd d:\Translate\frontend

# Thay URL bên dưới bằng URL Render thật ở Bước 3
Set-Content -Path .env.production -Value "VITE_API_URL=https://linguaflow-api.onrender.com`nVITE_APP_NAME=`"LinguaFlow AI`""

pnpm build
npx vercel --prod
```

Sau khi có URL Vercel (ví dụ `https://linguaflow-web.vercel.app`):
1. Quay lại **Render Dashboard -> Environment**, sửa **`CORS_ORIGIN`** thành `https://linguaflow-web.vercel.app` -> **Save Changes** (Render tự restart lại service).
2. *(Nếu có bật Google Sign-In)*: vào Google Cloud Console thêm `https://linguaflow-web.vercel.app` vào **Authorized JavaScript origins**.

---

## Bước 5: Nối Chrome Extension & chia sẻ

1. Trên Chrome của bạn, vào `chrome://extensions` -> bấm **Reload** extension LinguaFlow.
2. Mở popup Extension -> ô **Backend URL** nhập `https://linguaflow-api.onrender.com` -> đăng nhập và test trên YouTube/Facebook.
3. Gửi link Web Vercel và file `.zip` thư mục `d:\Translate\frontend\extension` cho bạn bè cài qua **Developer mode -> Load unpacked**.

---

## Lưu ý khi chạy gói Render Free

- **Ngủ sau 15 phút không dùng (Cold Start):** Nếu 15 phút không ai mở web/extension, Render Free sẽ tạm ngủ; lần gọi đầu tiên sau đó sẽ mất **~40–60 giây** để server thức dậy, sau đó chạy mượt bình thường (và khi đang mở WebSocket stream phụ đề live thì server luôn thức).
- **File upload video:** Trên Render Free ổ đĩa là tạm thời (reset mỗi lần deploy/restart). Live subtitle (YouTube/Facebook/Meet) và transcript đã lưu ở **Neon** thì bền vững không bị mất; còn tính năng upload file video lớn nếu dùng lâu dài sau này nên gắn thêm `STORAGE_DRIVER=s3` (Cloudflare R2 miễn phí 10 GB).
