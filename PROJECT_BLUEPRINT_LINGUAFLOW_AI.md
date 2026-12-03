# LinguaFlow AI --- Project Blueprint

> Tài liệu đặc tả tổng quan và hướng dẫn khởi tạo dự án dành cho
> Antigravity.
>
> **Mục tiêu:** dùng tài liệu này làm nguồn ngữ cảnh chính để
> Antigravity hiểu sản phẩm, kiến trúc, công nghệ, cấu trúc repository,
> các luồng nghiệp vụ và lộ trình triển khai.

------------------------------------------------------------------------

## 1. Tổng quan dự án

**LinguaFlow AI** là nền tảng web ứng dụng AI để dịch nội dung âm
thanh/video theo thời gian thực hoặc từ nội dung có sẵn. Sản phẩm phục
vụ hai nhóm tình huống chính:

1.  **Video Translator:** người dùng tải video lên hoặc cung cấp nội
    dung video để hệ thống nhận diện lời nói, dịch và hiển thị phụ đề
    song ngữ. Người dùng có thể bật giọng đọc AI cho bản dịch.
2.  **Meeting Assistant:** người dùng sử dụng nền tảng trong các buổi
    họp trực tuyến để nhận phụ đề song ngữ gần thời gian thực, lưu
    transcript, tạo bản tóm tắt và trích xuất các việc cần làm.

### 1.1. Giá trị cốt lõi

-   Giúp người dùng hiểu video hoặc cuộc họp bằng ngôn ngữ họ mong muốn.
-   Hiển thị đồng thời câu gốc và câu đã dịch.
-   Có thể nghe bản dịch bằng giọng đọc AI.
-   Lưu lại nội dung cuộc họp để tra cứu sau.
-   Tự động tạo summary, key points và action items.
-   Thiết kế theo hướng có thể mở rộng thêm ngôn ngữ, nhà cung cấp AI và
    hình thức thu âm.

### 1.2. Nền tảng và phạm vi

  Hạng mục               Quyết định
  ---------------------- -------------------------------------
  Loại sản phẩm          Web application
  Nội dung hỗ trợ        Video có sẵn và cuộc họp trực tuyến
  Đầu ra                 Phụ đề/văn bản dịch và giọng đọc AI
  AI provider ban đầu    OpenAI
  Backend architecture   Modular Monolith
  Backend framework      NestJS + TypeScript
  Frontend               React + TypeScript
  Database               PostgreSQL
  ORM                    Prisma
  Cache/Queue            Redis + BullMQ
  Realtime               Socket.IO / WebSocket
  Repository             Monorepo
  Package manager        pnpm Workspaces
  Build orchestration    Turborepo

**Lưu ý về phạm vi:** website không thể tự do thu âm mọi âm thanh hệ
thống hoặc mọi ứng dụng họp trên máy người dùng. Với browser tab audio,
hướng triển khai phù hợp về sau là Chrome Extension Manifest V3 sử dụng
`chrome.tabCapture`. Với web API thuần, `getDisplayMedia()` cần người
dùng chọn nguồn chia sẻ và khả năng lấy audio phụ thuộc browser/nguồn
được chọn. Không được thiết kế UI giả định rằng website có thể tự động
nghe mọi ứng dụng đang chạy.

------------------------------------------------------------------------

## 2. Người dùng mục tiêu và use cases

### 2.1. Nhóm người dùng

-   Người xem video bằng ngôn ngữ nước ngoài.
-   Sinh viên/người học ngoại ngữ.
-   Nhân viên tham gia cuộc họp đa ngôn ngữ.
-   Người cần lưu biên bản, nội dung và đầu việc sau cuộc họp.

### 2.2. Use case chính

**UC-01 --- Dịch video đã có** 1. Người dùng đăng nhập. 2. Mở Video
Translator. 3. Upload video. 4. Chọn ngôn ngữ nguồn (hoặc Auto Detect)
và ngôn ngữ đích. 5. Backend lưu file và tạo processing job. 6. Worker
dùng FFmpeg trích xuất audio. 7. STT chuyển audio thành transcript có
timestamp. 8. Translation service dịch transcript. 9. Frontend hiển thị
phụ đề gốc và phụ đề dịch đồng bộ theo thời gian. 10. Người dùng có thể
bật/tắt AI voice, nghe lại và xem transcript.

**UC-02 --- Hỗ trợ cuộc họp trực tuyến** 1. Người dùng mở Meeting
Assistant. 2. Chọn nguồn âm thanh được browser/extension hỗ trợ. 3. Cấp
quyền thu âm/chia sẻ tab theo yêu cầu của browser. 4. Audio được chia
thành các chunk phù hợp. 5. Backend nhận audio và xử lý STT. 6. Kết quả
transcript/translation được gửi về frontend qua Socket.IO. 7. UI hiển
thị phụ đề song ngữ gần thời gian thực. 8. Khi kết thúc, hệ thống lưu
transcript và tạo summary/action items.

**UC-03 --- Xem lại cuộc họp** 1. Người dùng mở lịch sử meeting. 2. Chọn
một meeting. 3. Xem transcript theo timestamp/speaker. 4. Xem summary,
key points và action items. 5. Có thể tìm kiếm hoặc sao chép nội dung.

**UC-04 --- Quản lý lịch sử** - Xem danh sách video đã xử lý. - Xem danh
sách meeting. - Xem trạng thái xử lý. - Xóa nội dung khi được phép. -
Xem lại kết quả đã lưu.

------------------------------------------------------------------------

## 3. Chức năng sản phẩm

### 3.1. Authentication & User

-   Đăng ký, đăng nhập, đăng xuất.
-   Xem và cập nhật hồ sơ cá nhân.
-   Bảo vệ API theo user.
-   Không để lộ API key của OpenAI ở frontend.
-   Có thể bổ sung refresh token, email verification và password reset ở
    giai đoạn sau.

### 3.2. Dashboard

-   Tổng quan số video đã xử lý.
-   Tổng quan số meeting.
-   Các hoạt động gần đây.
-   Trạng thái những tác vụ đang xử lý.
-   Lối tắt đến Video Translator và Meeting Assistant.

### 3.3. Video Translator

-   Upload video.
-   Kiểm tra định dạng và dung lượng.
-   Chọn ngôn ngữ nguồn/đích.
-   Tạo job xử lý nền.
-   Hiển thị tiến trình.
-   Hiển thị phụ đề song ngữ.
-   Đồng bộ subtitle với video timestamp.
-   Bật/tắt AI voice.
-   Xem transcript và tải/xuất kết quả ở giai đoạn sau.

### 3.4. Meeting Assistant

-   Tạo phiên họp.
-   Chọn ngôn ngữ nguồn/đích.
-   Bắt đầu/dừng phiên.
-   Nhận audio từ nguồn được hỗ trợ.
-   Hiển thị transcript từng phần và bản hoàn chỉnh.
-   Hiển thị bản dịch.
-   Hỗ trợ speaker label khi công nghệ và chất lượng audio cho phép.
-   Lưu meeting và transcript.
-   Tạo summary, key points và action items sau cuộc họp.

### 3.5. AI Voice / Text-to-Speech

-   Chuyển nội dung dịch thành giọng nói.
-   Cho phép bật/tắt voice.
-   Có thể cấu hình voice và tốc độ đọc ở giai đoạn sau.
-   Cần tránh phát âm thanh dịch ngược trở lại nguồn thu âm, gây vòng
    lặp echo trong meeting.

### 3.6. History

-   Danh sách video jobs.
-   Danh sách meetings.
-   Trạng thái: queued, processing, completed, failed.
-   Chi tiết transcript, bản dịch và summary.
-   Phân quyền để người dùng chỉ truy cập dữ liệu của chính họ.

------------------------------------------------------------------------

## 4. Kiến trúc tổng thể

### 4.1. Kiến trúc đề xuất

Sử dụng **Modular Monolith** cho backend ở phiên bản đầu. Các domain
được chia thành module rõ ràng trong cùng một NestJS application. Không
tách microservices khi chưa có nhu cầu thực tế.

``` text
                         ┌────────────────────────┐
                         │      React Web App     │
                         │ Dashboard / Video /    │
                         │ Meeting / History      │
                         └───────────┬────────────┘
                                     │ REST + Socket.IO
                                     ▼
                         ┌────────────────────────┐
                         │      NestJS API        │
                         │    Modular Monolith    │
                         ├────────────────────────┤
                         │ Auth Module            │
                         │ Users Module           │
                         │ Video Module           │
                         │ Meetings Module        │
                         │ Transcription Module   │
                         │ Translation Module     │
                         │ TTS Module             │
                         │ Summary Module         │
                         │ Storage Module         │
                         │ Realtime Gateway       │
                         └───────┬─────────┬──────┘
                                 │         │
                         ┌───────▼───┐ ┌───▼──────────┐
                         │PostgreSQL │ │ Redis/BullMQ │
                         │ Prisma    │ │ Queue/Cache  │
                         └───────────┘ └───┬──────────┘
                                           │
                                           ▼
                                  ┌─────────────────┐
                                  │ Background      │
                                  │ Workers         │
                                  │ FFmpeg + OpenAI │
                                  └──────┬──────────┘
                                         │
                         ┌───────────────▼──────────────┐
                         │ OpenAI APIs / Object Storage│
                         └──────────────────────────────┘
```

### 4.2. Nguyên tắc kiến trúc

-   Controller chỉ xử lý HTTP input/output; không chứa business logic
    phức tạp.
-   Service xử lý nghiệp vụ.
-   Repository/data access thông qua Prisma.
-   Tách provider integration khỏi domain logic.
-   Dùng interface/abstraction vừa đủ để có thể thay OpenAI hoặc storage
    provider.
-   Tác vụ nặng như FFmpeg, transcription video dài và summary nên chạy
    qua queue/worker, không giữ HTTP request mở lâu.
-   Realtime meeting và video batch processing có thể dùng chung các
    service AI ở tầng application, nhưng luồng điều phối khác nhau.
-   Không tạo microservice chỉ để chia folder.
-   Không đưa OpenAI secret vào code frontend, response API hoặc log.

------------------------------------------------------------------------

## 5. Công nghệ sử dụng

### 5.1. Frontend

  Công nghệ          Mục đích
  ------------------ ---------------------
  React              UI
  TypeScript         Type safety
  Vite               Dev server và build
  Tailwind CSS       Styling
  shadcn/ui          UI components
  React Router       Routing
  Zustand            Client state
  Axios              HTTP client
  Socket.IO Client   Realtime events
  React Hook Form    Form management
  Zod                Validation/schema
  Lucide React       Icons

### 5.2. Backend

  Công nghệ          Mục đích
  ------------------ -------------------------------
  Node.js            Runtime
  NestJS             Backend framework
  TypeScript         Type safety
  PostgreSQL         Relational database
  Prisma ORM         Database access/migrations
  Redis              Cache và queue backend
  BullMQ             Background jobs
  Socket.IO          Realtime communication
  OpenAI SDK         AI API integration
  FFmpeg / ffprobe   Audio/video processing
  Multer             Multipart upload
  Swagger            API documentation
  Zod                Environment/shared validation

### 5.3. Infrastructure và tooling

-   pnpm Workspaces.
-   Turborepo.
-   Docker Compose.
-   PostgreSQL Docker image.
-   Redis Docker image.
-   MinIO hoặc S3-compatible object storage khi cần.
-   Git.
-   Prettier và ESLint.
-   Vitest/Jest và e2e testing ở các giai đoạn phù hợp.

### 5.4. Quy tắc lựa chọn thư viện

-   Ưu tiên thư viện chính thức và ít dependency.
-   Dùng OpenAI SDK trực tiếp ở giai đoạn đầu; chưa cần LangChain.
-   Không thêm abstraction/framework phức tạp nếu chưa có use case.
-   Pin phiên bản thông qua lockfile; không tự ý nâng major version.
-   Trước khi cài package hoặc dùng API model, kiểm tra tài liệu chính
    thức và khả năng hỗ trợ phiên bản hiện tại.

------------------------------------------------------------------------

## 6. Cấu trúc Monorepo

Cấu trúc mục tiêu:

``` text
linguaflow-ai/
├── apps/
│   ├── web/                    # React + Vite frontend
│   ├── api/                    # NestJS backend
│   └── extension/              # Chrome extension (giai đoạn sau)
│
├── packages/
│   ├── shared-types/            # Shared TypeScript types
│   ├── shared-schemas/          # Shared Zod schemas
│   ├── shared-config/           # Shared lint/tsconfig config
│   └── shared-utils/            # Utilities dùng chung
│
├── infrastructure/
│   ├── docker/
│   └── scripts/
│
├── docs/
│   ├── architecture.md
│   ├── api-conventions.md
│   └── decisions/
│
├── .env.example
├── .gitignore
├── .npmrc
├── compose.yaml
├── package.json
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
├── turbo.json
└── tsconfig.base.json
```

### 6.1. Workspace

`pnpm-workspace.yaml`:

``` yaml
packages:
  - "apps/*"
  - "packages/*"
```

Đặt `private: true` ở root. Không publish root monorepo như một package
công khai.

### 6.2. Quy tắc package

-   Tên package có scope `@linguaflow/`.
-   Ví dụ: `@linguaflow/web`, `@linguaflow/api`,
    `@linguaflow/shared-types`.
-   Dùng `workspace:*` cho dependency nội bộ.
-   Chỉ đưa type/schema thực sự dùng chung vào shared packages.
-   Không để frontend import trực tiếp source nội bộ của backend.

------------------------------------------------------------------------

## 7. Cấu trúc Backend NestJS

Cấu trúc gợi ý:

``` text
apps/api/
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── src/
│   ├── main.ts
│   ├── app.module.ts
│   ├── config/
│   │   ├── env.validation.ts
│   │   └── configuration.ts
│   ├── common/
│   │   ├── decorators/
│   │   ├── filters/
│   │   ├── guards/
│   │   ├── interceptors/
│   │   ├── pipes/
│   │   └── utils/
│   ├── database/
│   │   ├── database.module.ts
│   │   └── prisma.service.ts
│   ├── modules/
│   │   ├── auth/
│   │   ├── users/
│   │   ├── videos/
│   │   ├── meetings/
│   │   ├── transcription/
│   │   ├── translation/
│   │   ├── text-to-speech/
│   │   ├── summaries/
│   │   ├── storage/
│   │   └── health/
│   ├── realtime/
│   │   ├── gateways/
│   │   └── events/
│   ├── queue/
│   │   ├── queue.module.ts
│   │   └── processors/
│   └── providers/
│       └── openai/
└── test/
```

### 7.1. Trách nhiệm module

-   **AuthModule:** register/login/logout, token lifecycle, guards.
-   **UsersModule:** profile và thông tin user.
-   **VideosModule:** upload, metadata, tạo và theo dõi video processing
    job.
-   **MeetingsModule:** tạo, bắt đầu, kết thúc và truy vấn meeting.
-   **TranscriptionModule:** orchestration STT, transcript segments.
-   **TranslationModule:** dịch transcript và quản lý translation
    segments.
-   **TextToSpeechModule:** tạo audio từ nội dung đã dịch.
-   **SummariesModule:** summary, key points, action items.
-   **StorageModule:** abstraction lưu file.
-   **Realtime Gateway:** phát transcript/translation/progress đến đúng
    client/session.
-   **QueueModule:** enqueue và xử lý background jobs.
-   **DatabaseModule:** Prisma service dùng chung.
-   **OpenAI provider:** đóng gói việc gọi OpenAI SDK, không để API call
    rải rác trong controller.

### 7.2. Ví dụ phân lớp trong một module

``` text
videos/
├── videos.module.ts
├── videos.controller.ts
├── videos.service.ts
├── dto/
│   ├── create-video.dto.ts
│   └── list-videos-query.dto.ts
├── jobs/
│   └── process-video.job.ts
└── interfaces/
    └── video-processing.interface.ts
```

Giữ controller mỏng. DTO chịu trách nhiệm validate request. Service điều
phối nghiệp vụ. Worker xử lý tác vụ nền.

------------------------------------------------------------------------

## 8. Cấu trúc Frontend React

Cấu trúc gợi ý:

``` text
apps/web/src/
├── app/
│   ├── App.tsx
│   ├── router.tsx
│   └── providers/
├── assets/
├── components/
│   ├── ui/
│   ├── layout/
│   └── shared/
├── features/
│   ├── auth/
│   ├── dashboard/
│   ├── video-translator/
│   ├── meeting-assistant/
│   ├── transcript/
│   ├── summaries/
│   └── history/
├── hooks/
├── lib/
│   ├── api-client.ts
│   ├── socket-client.ts
│   └── utils.ts
├── stores/
├── types/
└── main.tsx
```

### 8.1. Frontend conventions

-   Tổ chức theo feature/domain, tránh gom mọi component vào một thư mục
    lớn.
-   Component chỉ nên xử lý UI; logic nghiệp vụ phức tạp đưa vào
    hooks/services.
-   Axios instance tập trung tại `lib/api-client.ts`.
-   Socket.IO client tập trung tại `lib/socket-client.ts`.
-   Zustand dùng cho state chia sẻ giữa nhiều màn hình; state form/local
    UI để tại component khi phù hợp.
-   React Hook Form + Zod cho form.
-   Không lưu secret trong biến môi trường `VITE_*`.
-   Hiển thị rõ trạng thái: idle, uploading, queued, processing,
    completed, failed.

### 8.2. Các trang chính

-   `/login`
-   `/register`
-   `/dashboard`
-   `/video-translator`
-   `/video-translator/:videoId`
-   `/meeting-assistant`
-   `/meetings/:meetingId`
-   `/history`
-   `/settings`

Có thể điều chỉnh URL khi thiết kế UX, nhưng cần giữ ranh giới feature
rõ ràng.

------------------------------------------------------------------------

## 9. Audio/Video Processing Engine

Đây là lõi kỹ thuật của sản phẩm. Cần xây dựng thành các service có
trách nhiệm riêng.

### 9.1. Pipeline cho video có sẵn

``` text
Video Upload
    │
    ▼
Validate File
    │
    ▼
Store Original Video
    │
    ▼
Create Processing Job
    │
    ▼
FFmpeg Extract Audio
    │
    ▼
Speech-to-Text
    │
    ▼
Transcript Segments + Timestamps
    │
    ▼
Translation
    │
    ▼
Translated Segments
    │
    ├──────────────► Persist Transcript/Translation
    │
    ▼
Optional Text-to-Speech
    │
    ▼
Frontend Subtitle + Audio Playback
```

### 9.2. Pipeline cho meeting realtime

``` text
Browser / Extension Audio Capture
             │
             ▼
      Audio Chunking
             │
             ▼
      Realtime Transport
       (Socket.IO/WebSocket)
             │
             ▼
      Transcription Service
             │
             ▼
      Partial / Final Transcript
             │
             ▼
      Translation Service
             │
             ▼
      Realtime Events to UI
             │
             ▼
      Persist Final Segments
             │
             ▼
      Meeting Summary after End
```

### 9.3. Service boundaries

**AudioExtractionService** - Nhận file đầu vào. - Dùng FFmpeg/ffprobe
kiểm tra metadata. - Trích xuất audio ở định dạng phù hợp với API. - Xử
lý file tạm và cleanup. - Không thực hiện translation.

**TranscriptionService** - Gửi audio đến speech-to-text provider. -
Chuẩn hóa kết quả thành transcript segment nội bộ. - Bảo toàn timestamp
nếu provider trả về. - Phân biệt partial và final result trong
realtime. - Không phụ thuộc UI.

**TranslationService** - Nhận text/segments và target language. - Dịch
theo batch hoặc từng segment tùy luồng. - Giữ quan hệ giữa source
segment và translated segment. - Không tự ý làm mất timestamp hoặc thứ
tự. - Có thể bổ sung glossary/thuật ngữ riêng về sau.

**TextToSpeechService** - Nhận translated text. - Gọi TTS provider. -
Trả về audio hoặc storage reference. - Có thể chia đoạn dài thành các
phần nhỏ. - Hỗ trợ tắt TTS để tiết kiệm chi phí.

**SummaryService** - Nhận transcript đã hoàn tất. - Tạo summary, key
points và action items. - Có thể bổ sung speaker/context khi có dữ liệu
tin cậy. - Lưu kết quả gắn với meeting.

**AudioStorageService** - Quản lý audio/video artifacts. - Tách logic
lưu file khỏi business modules. - Hỗ trợ local storage ở môi trường dev
và S3-compatible storage khi deploy.

### 9.4. Transcript segment model

Một segment nội bộ có thể có dạng:

``` ts
export interface TranscriptSegment {
  id: string;
  sessionId: string;
  speakerId?: string;
  sourceText: string;
  translatedText?: string;
  sourceLanguage?: string;
  targetLanguage: string;
  startMs?: number;
  endMs?: number;
  status: "partial" | "final";
  createdAt: string;
}
```

Đây là contract ban đầu; có thể điều chỉnh khi chốt schema database và
khả năng của STT provider.

### 9.5. Những vấn đề kỹ thuật phải xử lý

-   Độ trễ STT và translation.
-   Partial transcript có thể bị sửa khi có final transcript.
-   Đồng bộ subtitle theo timestamp.
-   Chia audio chunk không làm mất ngữ cảnh.
-   Speaker diarization không phải lúc nào cũng chính xác.
-   Echo/feedback loop khi TTS phát lại vào nguồn capture.
-   Giới hạn kích thước file và thời lượng audio.
-   Retry job, timeout và idempotency.
-   Xử lý file tạm và xóa dữ liệu theo chính sách.
-   API cost tăng theo thời lượng audio và số lần xử lý.
-   Thông báo rõ cho người dùng khi recording/capture đang hoạt động.

------------------------------------------------------------------------

## 10. OpenAI integration

OpenAI là AI provider ban đầu. Tất cả API call phải nằm ở backend.

### 10.1. Các tác vụ AI

-   Speech-to-text / transcription.
-   Translation bằng model text phù hợp.
-   Text-to-speech.
-   Summary và extraction action items.

### 10.2. Quy tắc triển khai

1.  Dùng OpenAI SDK chính thức.
2.  Tạo provider/service wrapper trong backend.
3.  Đọc API key từ environment.
4.  Không hard-code model name trong nhiều nơi; tập trung cấu hình.
5.  Không giả định một model name luôn tồn tại hoặc luôn được cấp quyền.
6.  Trước khi triển khai, kiểm tra tài liệu OpenAI mới nhất, endpoint,
    giới hạn file, định dạng, model availability và pricing.
7.  Thiết kế interface để có thể thay provider mà không viết lại toàn bộ
    domain logic.
8.  Ghi log metadata cần thiết nhưng không ghi API key hoặc nội dung
    nhạy cảm đầy đủ.
9.  Thực hiện retry có giới hạn và xử lý rate limit.
10. Tính toán cost theo user/job để có thể giới hạn usage trong tương
    lai.

### 10.3. Environment variables liên quan

``` env
OPENAI_API_KEY=
OPENAI_TRANSCRIPTION_MODEL=
OPENAI_REALTIME_TRANSCRIPTION_MODEL=
OPENAI_TTS_MODEL=
OPENAI_TRANSLATION_MODEL=
```

Để trống model chưa xác nhận; không tự điền model ID không được kiểm
chứng. Có thể dùng một model text phù hợp cho translation và summary,
nhưng cần kiểm thử chất lượng/chi phí.

------------------------------------------------------------------------

## 11. Database design --- định hướng ban đầu

Schema cuối cùng cần được thiết kế sau khi chốt luồng nghiệp vụ. Các
entity dự kiến:

### 11.1. User

-   `id`
-   `email`
-   `passwordHash` (nullable nếu hỗ trợ OAuth sau này)
-   `fullName`
-   `createdAt`
-   `updatedAt`

### 11.2. Video

-   `id`
-   `userId`
-   `title`
-   `originalFileKey`
-   `durationMs`
-   `fileSize`
-   `sourceLanguage`
-   `targetLanguage`
-   `status`
-   `errorMessage`
-   `createdAt`
-   `updatedAt`

### 11.3. Meeting

-   `id`
-   `userId`
-   `title`
-   `sourceLanguage`
-   `targetLanguage`
-   `status`
-   `startedAt`
-   `endedAt`
-   `createdAt`

### 11.4. TranscriptSegment

-   `id`
-   `meetingId` hoặc `videoId` tùy thiết kế liên kết
-   `speakerId` (nullable)
-   `sourceText`
-   `translatedText`
-   `startMs`
-   `endMs`
-   `status`
-   `createdAt`

Nên cân nhắc model transcript chung có quan hệ optional với
video/meeting, hoặc tách transcript theo aggregate. Chọn phương án dễ
enforce integrity và query theo use case; không tạo quan hệ mơ hồ.

### 11.5. MeetingSummary

-   `id`
-   `meetingId`
-   `overview`
-   `keyPoints` (JSON hoặc bảng riêng tùy nhu cầu query)
-   `actionItems` (JSON hoặc bảng riêng tùy nhu cầu query)
-   `createdAt`
-   `updatedAt`

### 11.6. ProcessingJob

Có thể lưu trạng thái job nghiệp vụ trong database, bên cạnh BullMQ: -
`id` - `userId` - `resourceType` - `resourceId` - `jobType` - `status` -
`progress` - `errorCode` - `errorMessage` - `startedAt` -
`completedAt` - `createdAt`

BullMQ là queue runtime; database là nơi lưu trạng thái nghiệp vụ có thể
truy vấn lâu dài.

### 11.7. Database conventions

-   UUID cho primary key.
-   Tên field TypeScript camelCase; mapping tên cột SQL snake_case nếu
    thống nhất convention này.
-   Có `createdAt`, `updatedAt` ở các bảng phù hợp.
-   Index cho foreign keys và các trường thường lọc.
-   Unique constraint cho email.
-   Cascade delete chỉ khi hành vi xóa đã được xác định rõ.
-   Lưu file bằng object key/URL tham chiếu, không lưu binary lớn trong
    PostgreSQL.
-   Mọi query dữ liệu người dùng phải kiểm tra ownership.

------------------------------------------------------------------------

## 12. API và Realtime conventions

### 12.1. REST API

Prefix:

``` text
/api/v1
```

Endpoint định hướng:

``` text
POST   /api/v1/auth/register
POST   /api/v1/auth/login
GET    /api/v1/users/me

POST   /api/v1/videos
GET    /api/v1/videos
GET    /api/v1/videos/:videoId
DELETE /api/v1/videos/:videoId

POST   /api/v1/meetings
GET    /api/v1/meetings
GET    /api/v1/meetings/:meetingId
POST   /api/v1/meetings/:meetingId/start
POST   /api/v1/meetings/:meetingId/stop

GET    /api/v1/meetings/:meetingId/transcript
GET    /api/v1/meetings/:meetingId/summary
POST   /api/v1/meetings/:meetingId/summary
```

Đây là endpoint dự kiến, không phải yêu cầu phải tạo tất cả ngay từ đầu.
Chỉ triển khai endpoint phục vụ vertical slice đang làm.

### 12.2. Realtime events

Tên event phải nhất quán, có namespace và payload type rõ ràng. Ví dụ:

Client → Server: - `meeting:join` - `meeting:leave` -
`meeting:audio-chunk` - `meeting:start` - `meeting:stop`

Server → Client: - `meeting:status` - `transcript:partial` -
`transcript:final` - `translation:result` - `processing:progress` -
`meeting:error`

Yêu cầu: - Xác thực socket connection. - Kiểm tra user có quyền tham gia
meeting. - Không tin `userId` do client tự gửi. - Có giới hạn kích thước
chunk và tần suất gửi. - Có cơ chế reconnect và xử lý session mất kết
nối. - Phân biệt event partial/final. - Không gửi audio/transcript của
meeting cho socket không có quyền.

------------------------------------------------------------------------

## 13. Security, privacy và reliability

-   OpenAI API key chỉ ở backend.
-   Secrets chỉ nằm trong `.env` local hoặc secret manager khi deploy.
-   Validate mọi input ở server.
-   Giới hạn dung lượng, định dạng và thời lượng upload.
-   Kiểm tra file thực tế bằng ffprobe, không chỉ tin MIME type hoặc
    extension.
-   Rate limit endpoint nhạy cảm.
-   AuthN/AuthZ cho REST và Socket.IO.
-   Kiểm tra ownership của video, meeting và transcript.
-   Không ghi raw audio hoặc transcript nhạy cảm vào log nếu không cần.
-   Thông báo rõ khi người dùng đang capture/record meeting.
-   Có chính sách retention và delete dữ liệu.
-   Dùng HTTPS khi deploy.
-   Cấu hình CORS đúng domain.
-   Job phải có retry có giới hạn, timeout, trạng thái failed và khả
    năng quan sát.
-   Không để lỗi một job làm chết toàn bộ worker.
-   Dùng idempotency hoặc cơ chế chống xử lý trùng khi retry.

------------------------------------------------------------------------

## 14. Environment và local development

### 14.1. Công cụ cần cài

-   Node.js 24.x (dùng phiên bản LTS/được framework và package hỗ trợ
    tại thời điểm setup).
-   Corepack và pnpm 10.x.
-   Git.
-   Docker Desktop.
-   FFmpeg và ffprobe.
-   Antigravity hoặc IDE tương đương.
-   Tài khoản OpenAI Platform/API key khi bắt đầu tích hợp AI.

Người phát triển đang sử dụng Windows và PowerShell; ưu tiên lệnh tương
thích PowerShell. Nếu PowerShell chặn `npm.ps1`, có thể chạy qua
Corepack/pnpm hoặc cấu hình execution policy phù hợp theo chính sách
máy, không cần chuyển toàn bộ dự án sang npm.

### 14.2. Docker Compose

Dùng PostgreSQL và Redis trong local development. Ví dụ service:

``` yaml
services:
  postgres:
    image: postgres:17-alpine
    container_name: linguaflow-postgres
    restart: unless-stopped
    environment:
      POSTGRES_DB: linguaflow
      POSTGRES_USER: linguaflow
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    ports:
      - "5432:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U linguaflow -d linguaflow"]
      interval: 5s
      timeout: 5s
      retries: 10

  redis:
    image: redis:7-alpine
    container_name: linguaflow-redis
    restart: unless-stopped
    command: ["sh", "-c", "redis-server --requirepass \"$${REDIS_PASSWORD}\""]
    environment:
      REDIS_PASSWORD: ${REDIS_PASSWORD}
    ports:
      - "6379:6379"
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD-SHELL", "REDISCLI_AUTH=\"$${REDIS_PASSWORD}\" redis-cli ping | grep PONG"]
      interval: 5s
      timeout: 5s
      retries: 10

volumes:
  postgres_data:
  redis_data:
```

Nếu port local đã được sử dụng, đổi host port, ví dụ `5433:5432`, và cập
nhật `DATABASE_URL`.

### 14.3. `.env.example`

``` env
NODE_ENV=development
APP_NAME="LinguaFlow AI"

API_PORT=3000
WEB_PORT=5173
API_URL=http://localhost:3000
WEB_URL=http://localhost:5173
CORS_ORIGIN=http://localhost:5173

POSTGRES_HOST=localhost
POSTGRES_PORT=5432
POSTGRES_DB=linguaflow
POSTGRES_USER=linguaflow
POSTGRES_PASSWORD=CHANGE_ME_LOCAL_PASSWORD
DATABASE_URL=postgresql://linguaflow:CHANGE_ME_LOCAL_PASSWORD@localhost:5432/linguaflow?schema=public

REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=CHANGE_ME_REDIS_PASSWORD
REDIS_URL=redis://:CHANGE_ME_REDIS_PASSWORD@localhost:6379

OPENAI_API_KEY=
OPENAI_TRANSCRIPTION_MODEL=
OPENAI_REALTIME_TRANSCRIPTION_MODEL=
OPENAI_TTS_MODEL=
OPENAI_TRANSLATION_MODEL=

JWT_ACCESS_SECRET=CHANGE_ME_ACCESS_SECRET
JWT_REFRESH_SECRET=CHANGE_ME_REFRESH_SECRET
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d

MAX_VIDEO_SIZE_MB=500
MAX_AUDIO_SIZE_MB=100
UPLOAD_DIR=./uploads

S3_ENDPOINT=
S3_REGION=us-east-1
S3_BUCKET=linguaflow
S3_ACCESS_KEY=
S3_SECRET_KEY=
```

Không commit `.env`. Commit `.env.example` nhưng không đưa secret thật
vào file này.

### 14.4. Prisma

Prisma version cần được pin và cấu hình theo đúng major version đã chọn.
Nếu dùng Prisma 7: - Đọc hướng dẫn Prisma 7 chính thức. - Dùng
generator/client configuration theo phiên bản đang cài. - PostgreSQL cần
driver adapter tương ứng, ví dụ `@prisma/adapter-pg` và `pg`. - Không
copy cấu hình Prisma 6 vào Prisma 7 mà không kiểm tra. - Chạy
generate/migrate bằng CLI tương ứng với package version đã pin.

Ví dụ model khởi đầu có thể là `User`, nhưng chỉ tạo migration sau khi
kiểm tra schema và config của phiên bản Prisma thực tế.

------------------------------------------------------------------------

## 15. Quality standards và coding conventions

### 15.1. General

-   TypeScript strict mode.
-   Tránh `any`; nếu bắt buộc phải dùng, ghi rõ lý do.
-   Đặt tên rõ nghĩa.
-   Hàm/service nên có một trách nhiệm chính.
-   Không tạo file hoặc abstraction chỉ để làm cấu trúc trông phức tạp.
-   Không để business logic trong controller hoặc React component lớn.
-   Không duplicate validation giữa các layer một cách tùy tiện.
-   Dùng constants/enums hoặc union types cho trạng thái.
-   Xử lý lỗi có cấu trúc; không nuốt lỗi.

### 15.2. Backend

-   Controller → Service → Prisma/provider.
-   DTO validate request.
-   Guard kiểm tra authentication/authorization.
-   Global ValidationPipe.
-   Swagger cho REST API.
-   Prisma migrations được commit.
-   Không sửa migration đã chạy ở môi trường dùng chung; tạo migration
    mới.
-   Không trả stack trace hoặc secret ra client.

### 15.3. Frontend

-   Feature-based structure.
-   Component tái sử dụng nằm trong shared/components khi thực sự dùng
    chung.
-   API calls tách khỏi component.
-   Có loading, empty, error và success states.
-   Form validation bằng Zod.
-   Responsive layout.
-   Accessibility cơ bản: label, keyboard navigation, focus state,
    contrast.

### 15.4. Testing

-   Unit test cho domain services quan trọng.
-   Integration test cho database/provider adapter khi phù hợp.
-   E2E test cho auth, upload video, tạo meeting và xem transcript.
-   Mock OpenAI ở test thường; không gọi API trả phí trong test mặc
    định.
-   Test job retry/failure và quyền truy cập dữ liệu.

------------------------------------------------------------------------

## 16. Lộ trình triển khai

Không nên tạo toàn bộ chức năng cùng lúc. Triển khai theo vertical slice
để luôn có sản phẩm chạy được.

### Phase 0 --- Project foundation

-   [ ] Tạo monorepo pnpm.
-   [ ] Tạo React + Vite app.
-   [ ] Tạo NestJS app.
-   [ ] Cấu hình TypeScript, ESLint, Prettier.
-   [ ] Cấu hình Turborepo.
-   [ ] Cấu hình Docker Compose PostgreSQL + Redis.
-   [ ] Cấu hình environment validation.
-   [ ] Kết nối Prisma và chạy migration đầu tiên.
-   [ ] Tạo health endpoint.
-   [ ] Tạo Swagger.
-   [ ] Tạo shared-types/shared-schemas nếu có nhu cầu thực tế.
-   [ ] Chạy được frontend và backend bằng một lệnh root.

**Definition of Done:** frontend mở được, API chạy được,
PostgreSQL/Redis healthy, Prisma kết nối thành công, Swagger truy cập
được.

### Phase 1 --- Video Translator MVP

-   [ ] Upload một video.
-   [ ] Validate file và lưu local/object storage.
-   [ ] Tạo processing job bằng BullMQ.
-   [ ] Worker dùng FFmpeg trích xuất audio.
-   [ ] Gọi STT.
-   [ ] Chuẩn hóa transcript segments.
-   [ ] Dịch transcript sang ngôn ngữ đích.
-   [ ] Lưu transcript và translation.
-   [ ] UI hiển thị trạng thái processing.
-   [ ] UI phát video và hiển thị subtitle.
-   [ ] Xử lý lỗi, retry và file cleanup.

**Definition of Done:** người dùng upload video tiếng Anh và xem được
transcript/phụ đề tiếng Việt đồng bộ tương đối theo timestamp.

### Phase 2 --- AI Voice

-   [ ] Tích hợp TTS.
-   [ ] Tạo audio từ bản dịch.
-   [ ] Phát audio trên frontend.
-   [ ] Đồng bộ trải nghiệm subtitle và voice ở mức phù hợp.
-   [ ] Cho phép bật/tắt voice.
-   [ ] Theo dõi chi phí và giới hạn độ dài.

### Phase 3 --- Meeting Assistant MVP

-   [ ] Tạo meeting session.
-   [ ] Thiết kế audio capture flow cho browser.
-   [ ] Xây dựng prototype bằng `getDisplayMedia()` để xác minh giới hạn
    browser.
-   [ ] Nếu cần thu tab audio ổn định hơn, tạo Chrome Extension MV3 dùng
    `chrome.tabCapture`.
-   [ ] Chia audio thành chunks.
-   [ ] Gửi audio qua realtime transport.
-   [ ] STT partial/final.
-   [ ] Translation realtime.
-   [ ] Socket.IO events.
-   [ ] Persist final transcript.
-   [ ] Reconnect và error handling.

**Definition of Done:** người dùng có thể chủ động cấp quyền nguồn âm
thanh được hỗ trợ và nhìn thấy transcript/dịch trong phiên họp thử
nghiệm.

### Phase 4 --- Meeting Summary

-   [ ] Tạo summary sau khi meeting kết thúc.
-   [ ] Trích xuất key points.
-   [ ] Trích xuất action items.
-   [ ] Lưu và hiển thị kết quả.
-   [ ] Cho phép regenerate nếu cần, có kiểm soát chi phí.

### Phase 5 --- Product hardening

-   [ ] Auth và authorization đầy đủ.
-   [ ] Quản lý lịch sử.
-   [ ] Rate limit và quota.
-   [ ] Upload/storage production.
-   [ ] Logging/monitoring.
-   [ ] Privacy/retention controls.
-   [ ] Security review.
-   [ ] Deployment và CI.
-   [ ] Cost monitoring.

------------------------------------------------------------------------

## 17. MVP ưu tiên và những gì chưa làm

### Bắt buộc cho MVP đầu tiên

1.  Monorepo chạy được.
2.  Database + Prisma.
3.  Upload video.
4.  FFmpeg extract audio.
5.  STT.
6.  Translation.
7.  Lưu transcript segments.
8.  UI phát video và hiển thị phụ đề.

### Để sau

-   Chrome extension hoàn chỉnh.
-   Hỗ trợ nhiều nền tảng họp.
-   Speaker diarization nâng cao.
-   Nhiều AI providers.
-   Subscription/payment.
-   Team workspace và collaboration.
-   Advanced analytics.
-   Mobile app.
-   Voice cloning.
-   Dịch video bằng cách thay thế hoàn toàn audio gốc.
-   Tự động thu âm toàn bộ system audio.

Không triển khai các mục "để sau" trước khi vertical slice Video
Translator chạy ổn định.

------------------------------------------------------------------------

## 18. Rủi ro và hướng xử lý

  -----------------------------------------------------------------------
  Rủi ro                              Hướng xử lý
  ----------------------------------- -----------------------------------
  STT/translation chậm                Chunking, streaming, queue, hiển
                                      thị partial results

  Timestamp lệch                      Giữ timestamp từ STT, test đồng bộ
                                      video

  File quá lớn                        Giới hạn upload, xử lý nền, object
                                      storage

  OpenAI rate limit                   Retry có backoff, queue concurrency

  API cost cao                        Quota, usage tracking, cache có
                                      kiểm soát

  Browser không lấy được audio        Prototype sớm; dùng extension khi
                                      cần

  Echo do TTS                         Không đưa output TTS vào input
                                      capture; tách audio route

  Partial transcript bị sửa           Phân biệt partial/final và upsert
                                      theo segment

  Worker crash                        Job retry, timeout, failed state

  Lộ dữ liệu meeting                  Auth, ownership, retention, access
                                      control
  -----------------------------------------------------------------------

------------------------------------------------------------------------

## 19. Hướng dẫn giao việc cho Antigravity

Antigravity cần xem file này là **project specification**, nhưng không
được tạo toàn bộ ứng dụng trong một lần. Làm từng phase, chạy kiểm tra
sau mỗi bước.

### 19.1. Prompt khởi tạo đề xuất

Dán prompt sau vào Antigravity khi mở thư mục repository:

``` text
You are the Senior Software Architect and Senior Full-Stack Engineer for
LinguaFlow AI.

Read the complete project specification in PROJECT_BLUEPRINT.md before
making changes.

Your responsibilities:
1. Follow the product scope, architecture, stack, folder conventions and
   implementation phases described in the specification.
2. Use a pnpm monorepo with Turborepo.
3. Keep the backend as a NestJS Modular Monolith.
4. Use React + TypeScript + Vite for the frontend.
5. Use PostgreSQL + Prisma, Redis + BullMQ, Socket.IO and OpenAI SDK.
6. Keep secrets on the backend only.
7. Do not introduce microservices or unnecessary libraries.
8. Do not implement every feature at once. Work phase by phase.
9. Before editing, inspect the existing repository and report what already
   exists. Do not overwrite working code without explaining why.
10. For each task, first provide:
    - objective
    - files to create/change
    - implementation approach
    - commands to run
    - acceptance criteria
11. Implement only the approved current phase/task.
12. Run relevant lint, typecheck, tests and build commands after changes.
13. Fix errors caused by your changes before reporting completion.
14. Never invent OpenAI model IDs or assume API access. Verify current
    official documentation and keep model names configurable.
15. Prefer simple, readable, beginner-friendly code over clever abstractions.
16. Update documentation when architecture, commands or environment
    variables change.

Start with Phase 0 only. First inspect the repository and propose a
step-by-step implementation plan. Do not start Phase 1 until Phase 0
acceptance criteria pass.
```

### 19.2. Prompt cho từng task

``` text
Read PROJECT_BLUEPRINT.md and inspect the current codebase.

Implement only this task:
[DESCRIBE ONE TASK]

Constraints:
- Follow the existing architecture and naming conventions.
- Do not refactor unrelated code.
- Do not add unnecessary dependencies.
- Explain important files and implementation decisions.
- Add or update tests where appropriate.
- Run lint, typecheck, tests and build relevant to the changed app.
- Report changed files, commands executed, results and remaining issues.
- Do not claim a check passed unless you actually ran it.
```

### 19.3. Quy trình làm việc với Antigravity

1.  Tạo folder `linguaflow-ai`.
2.  Đặt file `PROJECT_BLUEPRINT.md` ở root.
3.  Mở root folder bằng Antigravity.
4.  Yêu cầu Antigravity đọc blueprint và kiểm tra môi trường/repository.
5.  Bắt đầu Phase 0, chia nhỏ thành các task: monorepo → frontend
    scaffold → backend scaffold → Docker → Prisma → integration.
6.  Sau mỗi task, yêu cầu chạy lệnh kiểm tra và xem diff.
7.  Commit theo từng mốc nhỏ.
8.  Chỉ chuyển sang Phase tiếp theo khi Definition of Done của phase
    hiện tại đạt.

### 19.4. Quy tắc quan trọng khi dùng AI coding agent

-   Không yêu cầu "build toàn bộ project" trong một prompt.
-   Không chấp nhận file/config được tạo nhưng chưa chạy thử.
-   Không để agent tự nâng major version package.
-   Không để agent xóa hoặc ghi đè `.env`, migration hay dữ liệu local.
-   Không commit secret/API key.
-   Yêu cầu agent giải thích khi thay đổi kiến trúc.
-   Kiểm tra `git diff` trước khi chấp nhận thay đổi.
-   Nếu lỗi, cung cấp log terminal đầy đủ và yêu cầu xử lý đúng nguyên
    nhân.

------------------------------------------------------------------------

## 20. Definition of Done tổng thể

Một feature chỉ được xem là hoàn thành khi:

-   [ ] Đúng yêu cầu nghiệp vụ.
-   [ ] Có validation input.
-   [ ] Có xử lý loading/success/error phù hợp.
-   [ ] Có authorization nếu truy cập dữ liệu riêng tư.
-   [ ] Không làm lộ secret.
-   [ ] Có test phù hợp.
-   [ ] Lint/typecheck/build liên quan chạy thành công.
-   [ ] Không tạo regression ở feature hiện tại.
-   [ ] Documentation/environment được cập nhật nếu cần.
-   [ ] Có thể giải thích được cách hoạt động và cách chạy local.

------------------------------------------------------------------------

## 21. Tài liệu tham khảo chính thức

Luôn ưu tiên tài liệu chính thức và kiểm tra phiên bản mới nhất trước
khi triển khai:

-   pnpm Workspaces: https://pnpm.io/workspaces
-   Turborepo: https://turborepo.com/docs
-   NestJS: https://docs.nestjs.com/
-   React: https://react.dev/
-   Vite: https://vite.dev/guide/
-   Prisma: https://www.prisma.io/docs
-   PostgreSQL: https://www.postgresql.org/docs/
-   Redis: https://redis.io/docs/
-   BullMQ: https://docs.bullmq.io/
-   Socket.IO: https://socket.io/docs/v4/
-   OpenAI API: https://platform.openai.com/docs
-   FFmpeg: https://ffmpeg.org/documentation.html
-   Chrome Extensions: https://developer.chrome.com/docs/extensions/

------------------------------------------------------------------------

## 22. Kết luận

LinguaFlow AI nên được phát triển theo hướng **vertical slice, modular
monolith và backend-first cho audio processing**.

Thứ tự ưu tiên:

1.  Dựng nền tảng monorepo ổn định.
2.  Làm Video Translator từ upload đến subtitle.
3.  Bổ sung AI voice.
4.  Xây dựng Meeting Assistant realtime và kiểm chứng audio capture.
5.  Thêm summary/action items.
6.  Hoàn thiện security, quota, storage và deployment.

**Nguyên tắc quan trọng nhất:** ưu tiên một luồng end-to-end hoạt động
thật trước khi mở rộng số lượng module hoặc tính năng.
