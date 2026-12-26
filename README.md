# LearnIt

A fast, Duolingo-style adaptive learning app powered by Gemini. Give it a topic, choose your school year, and/or upload your own study material, and it builds an age-appropriate course with bite-sized lessons, mastery quizzes, and a tutor chatbot grounded in your sources.

## Features
- **Year-aware learning**: Select your school year ("Which year are you in?") from Grades 1–2 through University/Adult. Primary grades automatically use Simple English Wikipedia first and keep explanations, vocabulary, and quizzes scoped strictly to that grade.
- **Fast parallel ingestion & caching**: Files (PDF (including scanned PDFs), DOCX, PPTX, Photos/Images (PNG/JPG/WEBP), TXT, MD, CSV), URLs, batched Wikipedia lookups, and Gemini web search all run in parallel. Shared caching makes repeat topics load almost instantly, and background pre-fetching prepares your next lesson ahead of time.
- **Duolingo-style path**: units and lessons that unlock in order, teaching cards, then 8-10 exercises (multiple choice, true/false, fill-in, ordering, matching), XP and a daily streak. Missed questions come back at the end of the lesson.
- **Mastery quizzes**: freshly generated each time, weighted toward the concepts you keep missing.
- **Mastery map**: per-concept accuracy so you can see weak spots.
- **Tutor chatbot**: retrieves from your sources via SQLite FTS5 (BM25), cites them as [S1], can search the web on request, and quizzes you back.
- **Surge resilience & higher upload capacity**: threaded Gunicorn workers, concurrency semaphore, exponential backoff retries with automatic Gemini model fallback, native JSON output mode, thread-local SQLite WAL pooling, gzip compression, and configurable upload limits.

## Run
```bash
cd learnit
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env        # then put your GEMINI_API_KEY in it
python app.py
```
Open http://127.0.0.1:5000

## Notes
- Data lives in `learnit.db` (SQLite with WAL mode and FTS5 full-text search) next to the app.
- Uploaded files automatically uncheck web research by default so courses build in ~10–20 seconds (re-tick if you also want internet research). Repeat web-only topics for the same school year load in under a second from cache.
- Lesson 1 starts pre-generating in the background as soon as a course is created, and the next lesson pre-fetches while you complete the current one.
- If the web search tool isn't enabled on your API account, the app falls back to Wikipedia plus your own material.

## Running it publicly
- **Accounts & cross-device sync:** users can create an account (email + password, securely hashed) and sign in from any device to access their courses, XP, streaks, and mastery. Guest progress created before signing in is automatically merged into the account.
- **Daily limits** protect your API budget: `LIMIT_COURSES_PER_DAY` (3), `LIMIT_LESSONS_PER_DAY` (40), `LIMIT_QUIZZES_PER_DAY` (15), `LIMIT_CHAT_PER_DAY` (60), `LIMIT_SOURCES_PER_DAY` (10), `MAX_COURSES_PER_USER` (10).
- **Speed & upload tuning:** `GEMINI_MODEL` (`gemini-3.5-flash-lite`), `GEMINI_FALLBACK_MODELS` (`gemini-3.8-flash,gemini-4-hydrogen`), `MAX_CONCURRENT_AI` (4), `PREFETCH_LESSONS` (`true`), `CACHE_TTL_DAYS` (14), `MAX_UPLOAD_MB` (50), `MAX_FILES_PER_UPLOAD` (15), `MAX_CHARS_PER_FILE` (250000).
- **Safe URLs:** pasted links to internal or private addresses are refused.
- Deploy with `render.yaml` (Render) or the `Procfile`; set `GEMINI_API_KEY` as a secret.

## Persistent Database with Supabase (Free on Render)
Render's free tier resets local disk storage whenever the app sleeps or redeploys, which deletes `learnit.db`. To keep courses permanently for free:
1. Create a free project at [supabase.com](https://supabase.com).
2. Click **Connect** -> **Connection string** -> choose **Transaction pooler** (or **Session pooler** — both are IPv4-compatible with Render) and copy the `postgresql://...` URI (replace `[YOUR-PASSWORD]` with your database password).
3. In Render -> **Environment**, add `DATABASE_URL` with that URI and redeploy.
4. `app.py` automatically creates all PostgreSQL tables and full-text search (`tsvector` + GIN) indexes on startup (the raw SQL is also included in `supabase_schema.sql`).

## New in v8
- **Spaced-repetition Daily Revision (`/revise`) & Problem Reports (`/report`)**: Missed concepts return tomorrow; mastered ones space out to 1, 3, 7, 14, and 30 days.
- **Photo & Scanned PDF OCR**: Upload phone photos of notes/textbooks or scanned PDFs — Gemini Vision extracts the study text automatically.
- **Read-Aloud Audio**: Built-in browser speech button ("🔊 Listen") on every teaching card, exercise, and flashcard.
- **Math (KaTeX) & Code Formatting**: Formulas (`$...$`, `$$...$$`) and code blocks render cleanly across lessons, flashcards, cheat sheets, and tutor chat.
- **Flashcards & Printable Cheat Sheet**: Dedicated **Cards** tab with flip cards and a 1-click printable summary sheet.
- **Shareable Course Links**: Click **Share course** to copy a link so classmates can clone the course instantly without re-running Gemini.
- **Password Reset**: Self-service "Forgot password?" flow supporting Resend (`RESEND_API_KEY`) or SMTP (`SMTP_HOST`).

## Install as a Mobile App (PWA)
- LearnIt includes `static/manifest.json`, `static/sw.js`, `static/offline.html`, and 192×192 / 512×512 PNG icons.
- Open your live Render URL on Android (Chrome) or iOS (Safari) and tap **⬇ Install** (or **Add to Home Screen**) to install it full-screen.
- To publish on Google Play, paste your live Render URL into [PWABuilder](https://www.pwabuilder.com/) to generate a signed Android `.aab` / `.apk` package.

## New in v11 (Free & Immediate Hardening Pack)
- **Cheat-Proof Server-Side Grading (`/check` & `/exam-finish`)**: Answers and explanations stay on the server in `exercise_sessions` — zero answers leaked to browser DevTools.
- **Page-by-Page Mixed Scanned PDF OCR**: Uses `pypdfium2` + Gemini Vision to transcribe only low-text/scanned pages inside mixed PDFs (capped by `MAX_SINGLE_PDF_MB=10` and `MAX_OCR_PAGES=12` for 512 MB RAM safety).
- **Map-Reduce Textbook Outlines**: Large textbooks (> 32,000 chars) are summarized section-by-section in parallel before building the outline so no chapters are skipped.
- **Curriculum / Board Selector**: Align courses with CBSE, ICSE, GCSE/UK National, US Common Core, AP, IB, or General International standards.
- **Quiz Validation & Grounded Source Quotes**: Drops malformed AI exercises automatically and attaches verified `[From your notes]` excerpts to cards and explanations.
- **Private Admin Dashboard (`ADMIN_EMAIL`)**: Rate-limit bypass + `#/admin` overview with user/course stats, daily usage, and one-click resolution for flagged question reports.
- **COPPA Under-13 Age Gate**: Account creation requires 13+ / parent confirmation while letting younger students learn anonymously without an email.
- **Offline Study Mode (IndexedDB) + ⚡ Lite FX Toggle**: Caches opened courses, teaching cards, flashcards, and cheat sheets for offline reading, and auto-enables Lite FX on low-RAM phones for smooth 60 FPS.
- **Automated Free Weekly DB Backups**: `.github/workflows/db-backup.yml` runs `pg_dump` every Sunday against your `DATABASE_URL` secret (works with Neon Free or Supabase).

## New in v12 (LearnIt Pro / Premium System)
- **Free vs. Pro Tiers**: Pro unlocks `gemini-3.8-flash` (Pro AI Brain), 50 courses (vs. 5), 6× daily limits (20 courses & 400 tutor chats/day), **Timed Exam Mode**, **Printable 1-Page Cheat Sheets**, **Deep Scanned PDF OCR** (25 pages vs. 4), and up to 15 files per upload.
- **Stripe Subscriptions + Verified Idempotent Webhook**: Set `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, and `STRIPE_WEBHOOK_SECRET` in Render to accept real card subscriptions (`POST /api/billing/checkout`, `/portal`, `/webhook`) with `stripe_events` deduplication.
- **Pro Access / Promo Codes (Zero-Setup)**: Generate single-use or multi-use access codes (`PRO-XXXX-XXXX`, 30d / 90d / 1yr / Lifetime) right from `#/admin`, and users can redeem them inside the **✦ Upgrade** modal immediately without needing Stripe.
- **Admin One-Click Grant/Revoke**: Grant or revoke Pro for any user email directly inside `#/admin`.

## New in v13 (Animated Explainer Video Studio with Voiceover)
- **Video Tab**: Generates a 6-scene (Free) or 8-scene (Pro) 720p HD animated explainer storyboard directly from your uploaded PDFs, slides, photos, and notes (`GET/POST /api/courses/<cid>/video`).
- **Neural Voiceover (`POST /api/courses/<cid>/tts`)**: Powered by `edge-tts` (free, no extra API key) with selectable voices (Aria, Guy, Neerja, Sonia) plus offline browser `speechSynthesis` fallback.
- **Downloadable Narrated `.webm` Export**: Mixes the 720p Canvas animation and neural voiceover audio track in-browser using Web Audio + `MediaRecorder` at zero server RAM/CPU load.

## New in v14 (Security, Stability & UX Hardening)
- **Rate-Limited, Semaphore-Capped & Cached TTS**: `POST /api/courses/<cid>/tts` now enforces daily Free/Pro quotas (`40/day` Free, `300/day` Pro), caps concurrent synthesis (`MAX_CONCURRENT_TTS=2`), and caches recent audio in an in-memory LRU cache.
- **Server-Authoritative XP & Anti-Replay**: `/api/courses/<cid>/result` computes XP, scores, and concept results directly from the server-side `exercise_sessions` record and deletes the session immediately to prevent DevTools tampering or replay exploits.
- **Atomic Promo Redemption**: Single-query `UPDATE ... WHERE code=? AND uses < max_uses` eliminates concurrent double-redemption race conditions.
- **CSRF Origin Verification**: Mutating `/api/*` requests reject mismatched `Origin` / `Referer` headers with `403`.
- **PostgreSQL Connection Pool (`psycopg_pool`)**: Uses `ConnectionPool` with `check_connection` so Neon scale-to-zero dropped sockets heal automatically.
- **iOS Safari MP4 + WebM Video Export**: Auto-detects `video/mp4` on Safari/iOS and `video/webm` on Chrome/Edge/Firefox.
- **Zero-Refetch Tab Switching & Toast Notifications**: Switching course tabs no longer re-fetches `/api/courses/<id>` or loses scroll position, and intrusive `alert()` popups are replaced by non-blocking holographic toasts.
- **Automated Test Suite (`tests/test_app.py`)**: Run `python -m unittest discover -s tests -v` before deploying.
