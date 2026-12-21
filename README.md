# LearnIt

A Duolingo-style adaptive learning app powered by Gemini. Give it a topic, choose your school year, and/or upload your own study material, and it builds an age-appropriate course with bite-sized lessons, mastery quizzes, and a tutor chatbot grounded in your sources.

## Features
- **Year-aware learning**: Select your school year ("Which year are you in?") from Grades 1–2 through University/Adult. Primary grades automatically use Simple English Wikipedia first and keep explanations, vocabulary, and quizzes scoped strictly to that grade.
- **Knowledge gathering**: Gemini web search + Wikipedia / Simple Wikipedia, plus your PDF/DOCX/PPTX/TXT/MD/CSV uploads and pasted URLs. Add more sources any time.
- **Duolingo-style path**: units and lessons that unlock in order, teaching cards, then 8-10 exercises (multiple choice, true/false, fill-in, ordering, matching), XP and a daily streak. Missed questions come back at the end of the lesson.
- **Mastery quizzes**: freshly generated each time, weighted toward the concepts you keep missing.
- **Mastery map**: per-concept accuracy so you can see weak spots.
- **Tutor chatbot**: retrieves from your sources via SQLite FTS5 (BM25), cites them as [S1], can search the web on request, and quizzes you back.
- **Surge resilience & higher upload capacity**: threaded Gunicorn workers, concurrency semaphore, exponential backoff retries with automatic Gemini model fallback, SQLite WAL mode, streaming PDF/DOCX extraction, and configurable upload limits.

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
- Course creation takes about a minute (web research + outline). Lessons are generated on first open, then cached.
- If the web search tool isn't enabled on your API account, the app falls back to Wikipedia plus your own material.
- Answers are checked in the browser, which is fine for a personal app. Move grading server-side if you ever expose it to others.

## Running it publicly
- **Separate data per visitor:** each browser gets a private random id (cookie). Courses, XP and streaks belong to it, and other visitors cannot open or delete them.
- **Daily limits** protect your API budget. Change them with environment variables: `LIMIT_COURSES_PER_DAY` (3), `LIMIT_LESSONS_PER_DAY` (40), `LIMIT_QUIZZES_PER_DAY` (15), `LIMIT_CHAT_PER_DAY` (60), `LIMIT_SOURCES_PER_DAY` (10), `MAX_COURSES_PER_USER` (10).
- **Upload & concurrency tuning:** `MAX_UPLOAD_MB` (50), `MAX_FILES_PER_UPLOAD` (15), `MAX_CHARS_PER_FILE` (250000), `MAX_CONCURRENT_AI` (2), `GEMINI_MODEL` (`gemini-3.8-flash`), `GEMINI_FALLBACK_MODELS` (`gemini-3.5-flash-lite,gemini-4-hydrogen`).
- **Safe URLs:** pasted links to internal or private addresses are refused.
- Set a monthly spending limit in Google AI Studio / Cloud console as a second safety net.
- Deploy with `render.yaml` (Render) or the `Procfile`; set `GEMINI_API_KEY` as a secret.
