# LinguaFlow AI — Backend API

NestJS 12 (ESM) modular monolith for LinguaFlow AI. This is the `backend/` app;
the React frontend will live in a sibling `frontend/` folder.

## Stack

- Node 24, TypeScript (strict), NestJS 12 (ESM)
- PostgreSQL 17 + Prisma 7 (driver adapter `@prisma/adapter-pg`)
- Redis 7 + BullMQ (background jobs)
- Socket.IO (realtime gateway)
- OpenAI SDK (server-side only — never expose keys to the client)
- Zod for environment validation, class-validator for DTOs
- Vitest (unit), Swagger (API docs)

## Structure

```
backend/
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── prisma.config.ts          # Prisma 7 CLI config (datasource URL from .env)
├── compose.yaml              # Postgres + Redis for local dev
└── src/
    ├── main.ts               # bootstrap: prefix, CORS, pipes, filters, Swagger
    ├── app.module.ts
    ├── config/               # env validation + typed config
    ├── common/               # filters, interceptors, guards, decorators
    ├── database/             # PrismaService + DatabaseModule
    ├── modules/
    │   ├── auth/             # register / login / refresh, JWT strategy, guard
    │   ├── users/            # profile read/update
    │   ├── health/           # liveness + readiness probes
    │   └── storage/          # local file storage abstraction
    ├── providers/openai/     # OpenAI wrapper (STT, chat/completion)
    ├── queue/                # BullMQ queue service
    └── realtime/             # Socket.IO gateway
```

Meetings, text-to-speech, summaries and usage tracking are implemented (Phases 2–5).

### Video processing pipeline (Phase 1)

```
POST /videos (multipart)
   → ffprobe validation (real media + audio track, size/ext limits)
   → store original file
   → ProcessingJob row + BullMQ "video-processing" job
   → worker: ffmpeg extract 16kHz mono mp3
   → OpenAI STT (verbose_json → timestamped segments)
   → OpenAI translation (batch of 25, JSON array)
   → persist TranscriptSegment rows (source + translated + timestamps)
   → status COMPLETED (or FAILED + errorMessage), progress via Socket.IO room `video:<id>`
```

### AI Voice (Phase 2)

```
POST /videos/:id/voice  → video must be COMPLETED
  → BullMQ "video-voice" job → TTS (tts-1, chunked by sentences)
  → store mp3 at videos/<user>/<video>/voice.mp3
  → video.voiceStatus = COMPLETED, GET /videos/:id/voice returns the file
```

### Meeting Assistant (Phase 3)

```
POST /meetings → start → stop
Socket.IO /realtime (auth via handshake token):
  client → meeting:join, meeting:leave, meeting:audio-chunk
  server → meeting:status, meeting:joined, transcript:partial,
           transcript:final, meeting:error, processing:progress
On audio-chunk: STT + translation → persist final segment → broadcast.
Ownership is verified server-side on join and every chunk.
```

### Summaries (Phase 4)

```
POST /meetings/:id/stop → enqueue "meeting-summary"
  → processor: LLM summary (overview, keyPoints, actionItems) via JSON mode
  → MeetingSummary upsert; GET /meetings/:id/summary
```

### Hardening / usage (Phase 5)

- Global JWT guard (HTTP only; WebSocket auth is done at handshake).
- Per-user usage records with estimated cost; `GET /usage/me`.
- Rate limiting on auth and upload endpoints.
- Dockerfile for production (includes ffmpeg).

## Prerequisites

- Node.js 24.x, pnpm 10.x
- Docker Desktop (for Postgres + Redis)
- FFmpeg/ffprobe (needed from Phase 1 onward)

## Local setup

```powershell
# 1. Install dependencies
pnpm install

# 2. Create your env file and fill in secrets
Copy-Item .env.example .env

# 3. Start Postgres + Redis (defaults: Postgres 5433, Redis 6380)
docker compose up -d

# 4. Generate Prisma client and apply migrations
pnpm prisma:generate
pnpm prisma:migrate

# 5. Run the API in watch mode
pnpm start:dev
```

> **Ports:** if 5432 / 6379 are already taken by other local services, this repo
> maps Postgres to `5433` and Redis to `6380` on the host. Adjust `POSTGRES_PORT`
> / `REDIS_PORT` in `.env` to match.

## URLs

- API base: `http://localhost:3000/api/v1`
- Swagger UI: `http://localhost:3000/api/v1/docs`
- Health: `GET /api/v1/health` and `GET /api/v1/health/ready`

## API (current)

| Method | Path             | Auth   | Description                     |
| ------ | ---------------- | ------ | ------------------------------- |
| POST   | `/auth/register` | —      | Create user, returns token pair |
| POST   | `/auth/login`    | —      | Login, returns token pair       |
| POST   | `/auth/refresh`  | —      | Exchange refresh token          |
| GET    | `/users/me`      | Bearer | Current profile                 |
| PATCH  | `/users/me`      | Bearer | Update profile                  |
| POST   | `/videos`        | Bearer | Upload video (multipart), queue |
| GET    | `/videos`        | Bearer | List own videos (pagination)    |
| GET    | `/videos/:id`    | Bearer | Video detail + bilingual segments |
| DELETE | `/videos/:id`    | Bearer | Delete video + files            |
| POST   | `/videos/:id/voice` | Bearer | Generate AI voice (TTS)      |
| GET    | `/videos/:id/voice` | Bearer | Voice audio metadata/file    |
| POST   | `/meetings`      | Bearer | Create meeting session          |
| GET    | `/meetings`      | Bearer | List meetings                   |
| GET    | `/meetings/:id`  | Bearer | Meeting + transcript + summary  |
| GET    | `/meetings/:id/transcript` | Bearer | Transcript segments   |
| GET    | `/meetings/:id/summary`    | Bearer | Summary               |
| POST   | `/meetings/:id/start` | Bearer | Start recording            |
| POST   | `/meetings/:id/stop`  | Bearer | Stop + queue summary       |
| DELETE | `/meetings/:id`  | Bearer | Delete meeting                  |
| GET    | `/usage/me`      | Bearer | Usage + estimated cost          |
| GET    | `/health`        | —      | Liveness                        |
| GET    | `/health/ready`  | —      | Readiness (checks DB)           |

All responses are wrapped as `{ "data": ... }`; errors return
`{ statusCode, path, timestamp, message, error? }`.

## Scripts

| Script                 | Purpose                    |
| ---------------------- | -------------------------- |
| `pnpm start:dev`       | Watch mode                 |
| `pnpm build`           | Compile to `dist/`         |
| `pnpm lint`            | oxlint (type-aware)        |
| `pnpm test`            | Vitest unit tests          |
| `pnpm test:e2e`        | Vitest e2e tests           |
| `pnpm prisma:generate` | Generate Prisma client     |
| `pnpm prisma:migrate`  | Create + apply a migration |
| `pnpm prisma:studio`   | Open Prisma Studio         |
| `pnpm start:worker`    | Standalone BullMQ worker (`dist/worker`) |
| `pnpm storage:check`   | Opt-in storage/R2 check (roundtrip, Range, presignGet + ffmpeg, multipart, CORS) |
| `pnpm providers:check` | Opt-in live AI provider check (translation, summary, TTS, STT, Deepgram) |

## AI providers

Every AI call goes through one `AiProvider` (`src/providers/ai`). The default
implementation speaks the OpenAI-compatible API, so switching backends is just
an env change — no code edits.

| `AI_PROVIDER` | Default base URL | Notes |
| ------------- | ---------------- | ----- |
| `openai`      | api.openai.com   | Paid |
| `groq`        | api.groq.com     | Free tier; STT + LLM + TTS |
| `openrouter`  | openrouter.ai    | Free/paid models; no STT/TTS by default |
| `ollama`      | localhost:11434  | Fully local (LLM only unless you add STT/TTS) |
| `localai`     | localhost:8080   | Self-hosted OpenAI-compatible |
| `custom`      | set `AI_BASE_URL`| Any OpenAI-compatible gateway |

Model/voice defaults per provider live in `src/config/ai-providers.ts`. Override
with `AI_TRANSCRIPTION_MODEL`, `AI_TRANSLATION_MODEL`, `AI_TTS_MODEL`,
`AI_TTS_VOICE`. If a capability is unset for a provider, that feature errors
clearly instead of silently doing nothing.

**Groq example (free):**
```env
AI_PROVIDER=groq
AI_API_KEY=gsk_...
# models default to whisper-large-v3-turbo / openai/gpt-oss-20b / canopylabs/orpheus-v1-english
```

## Storage

`STORAGE_DRIVER=local` writes to `UPLOAD_DIR` (default `./uploads`).
`STORAGE_DRIVER=s3` uses any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO,
Backblaze B2) via `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.

On S3-compatible storage the browser uploads media directly to the bucket with an
S3 multipart upload (the API only signs parts), playback redirects to a short-lived
presigned URL, and ffprobe/ffmpeg read the object through one instead of downloading
it. This requires bucket CORS: allow `GET`, `PUT`, `HEAD` from the web origin with
`AllowedHeaders: *` and expose `ETag` (completion needs it). Add a lifecycle rule that
aborts incomplete multipart uploads after a day or two. Tune the upload with
`S3_MULTIPART_PART_SIZE_MB` (default 8) and the URL lifetime with
`S3_PRESIGN_EXPIRES_SECONDS` (default 3600). `MAX_AUDIO_SIZE_MB` (default 20) splits
long audio into STT-sized parts with the original timeline restored.

Verify a driver before relying on it (uses `--env-file-if-exists=.env`, so it also works on Render Shell without a `.env` file on disk):
```powershell
pnpm build && pnpm storage:check -- --require-s3
# or during dev, no build needed:
pnpm storage:check:dev -- --require-s3 --full-multipart --require-cors --cors-origin=https://your-web-origin
```
It runs isolated checks under `healthcheck/live-verify/<date>/<runId>/` (`save`, `saveFile`, `openStream` Range/404, `getLocalPath` cache cleanup, `presignGet` HTTP 200/206 + `ffprobe`/`ffmpeg`, multipart complete/abort, optional CORS `ETag` probe) and deletes all test artifacts in `finally`.

Verify live AI providers (Groq/OpenAI/Gemini text/Deepgram) on demand:
```powershell
pnpm providers:check:dev
# Targeted steps or strict requirements:
pnpm providers:check:dev -- --only=translation,summary,stt
pnpm providers:check:dev -- --require-tts --require-deepgram --audio=path/to/speech.mp3
```

## Deploy (Oracle Cloud Always Free + Neon + Docker Redis)

Configured for a single VM (e.g. Oracle Cloud Always Free Ampere A1) using external
PostgreSQL (**Neon** via `DATABASE_URL`) + local Docker **Redis** + **API** +
**Worker** + **Caddy** (automatic HTTPS for `DOMAIN`):

```powershell
# Fill production values in .env (DOMAIN, API_URL, WEB_URL, CORS_ORIGIN,
# DATABASE_URL [Neon Direct URL], REDIS_PASSWORD, JWT secrets, AI/DEEPGRAM keys)
docker compose -f compose.prod.yaml --env-file .env up -d --build
```

`api` automatically runs `prisma migrate deploy` on startup. Step-by-step deploy guides:
- Render + Neon + Redis Cloud (no credit card): [DEPLOY_RENDER.md](./DEPLOY_RENDER.md)
- Oracle Cloud Always Free + Neon + Docker Redis: [DEPLOY_ORACLE.md](./DEPLOY_ORACLE.md)

## Google Sign-In

Optional. Uses **Google Identity Services** (ID token verified server-side), so
there is no redirect/secret flow and it works with the existing JWT tokens.

1. Create an OAuth **Web** client at
   https://console.cloud.google.com/apis/credentials
2. Add authorized JS origins: `http://localhost:5173` (and your prod frontend URL)
3. Set `GOOGLE_CLIENT_ID=<client id>` in `backend/.env`
4. Restart the API. Frontend auto-detects it via `GET /api/v1/auth/config`
   and shows the Google button; if unset, the button is hidden.

Endpoints:
- `GET /auth/config` → `{ googleClientId }`
- `POST /auth/google` `{ credential }` → `{ accessToken, refreshToken, isNewUser }`

Behavior: first Google login creates the user; if a password account already
exists with the same email, the Google identity is linked to it.

## Security notes
- AI keys and JWT secrets stay server-side only.
- Auth is enforced globally via `GlobalJwtGuard`; mark open routes with `@Public()`.
- Input is validated globally (`whitelist`, `forbidNonWhitelisted`, `transform`).
- WebSocket connections authenticate during the handshake (token in `auth`).
