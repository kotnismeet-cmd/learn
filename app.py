"""
LearnIt - a fast, adaptive learning app (Duolingo-style lessons + quizzes + tutor chatbot).

Knowledge comes from:
  1. The web      (Gemini web search tool + batched Wikipedia / Simple Wikipedia)
  2. Your uploads (PDF, DOCX, PPTX, TXT, MD, CSV) and pasted URLs
Storage:
  - Set DATABASE_URL (e.g. Supabase PostgreSQL URI) for persistent cloud storage + native tsvector search.
  - Otherwise falls back to local SQLite (learnit.db) with WAL + FTS5 search.
"""
import asyncio
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import datetime
import gzip
import io
import ipaddress
import json
import os
import random
import re
from email.message import EmailMessage
import secrets
import smtplib
import socket
import sqlite3
import threading
import time
import uuid
from urllib.parse import urljoin, urlparse

from google import genai
from google.genai import types
import requests
from requests.adapters import HTTPAdapter
from bs4 import BeautifulSoup
from flask import Flask, Response, g, has_request_context, jsonify, request, send_from_directory
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
PRO_MODEL = os.getenv("PRO_GEMINI_MODEL", "gemini-3.8-flash")
FALLBACK_MODELS = [
    m.strip()
    for m in os.getenv("GEMINI_FALLBACK_MODELS", "gemini-3.8-flash,gemini-4-hydrogen").split(",")
    if m.strip()
]
STRIPE_SECRET_KEY = os.getenv("STRIPE_SECRET_KEY", "").strip()
STRIPE_PRICE_ID = os.getenv("STRIPE_PRICE_ID", "").strip()
STRIPE_WEBHOOK_SECRET = os.getenv("STRIPE_WEBHOOK_SECRET", "").strip()
PRO_PRICE_LABEL = os.getenv("PRO_PRICE_LABEL", "$7 / month")
DEFAULT_TTS_VOICE = os.getenv("TTS_VOICE", "en-US-AriaNeural")
TTS_VOICES = {
    "en-US-AriaNeural": "Aria (US · Friendly)",
    "en-US-GuyNeural": "Guy (US · Clear)",
    "en-IN-NeerjaNeural": "Neerja (India · Clear)",
    "en-GB-SoniaNeural": "Sonia (UK · Warm)",
}
DB_PATH = os.getenv("DB_PATH", "learnit.db")
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
if DATABASE_URL.startswith("postgres://"):
    DATABASE_URL = "postgresql://" + DATABASE_URL[len("postgres://"):]
IS_PG = DATABASE_URL.startswith("postgresql://")

if IS_PG:
    import psycopg
    from psycopg.rows import dict_row
    try:
        from psycopg_pool import ConnectionPool
    except ImportError:
        ConnectionPool = None

MAX_UPLOAD_MB = int(os.getenv("MAX_UPLOAD_MB", 25))
MAX_SINGLE_PDF_MB = int(os.getenv("MAX_SINGLE_PDF_MB", 10))
MAX_FILES_FREE = int(os.getenv("MAX_FILES_FREE", 5))
MAX_FILES_PER_UPLOAD = int(os.getenv("MAX_FILES_PER_UPLOAD", 15))
MAX_OCR_PAGES_FREE = int(os.getenv("MAX_OCR_PAGES_FREE", 4))
MAX_OCR_PAGES_PRO = int(os.getenv("MAX_OCR_PAGES_PRO", 25))
MAX_CHARS_PER_FILE = int(os.getenv("MAX_CHARS_PER_FILE", 250_000))  # ~120 pages of text
ADMIN_EMAILS = {e.strip().lower() for e in os.getenv("ADMIN_EMAIL", "").split(",") if e.strip()}
PREFETCH_LESSONS = os.getenv("PREFETCH_LESSONS", "true").lower() == "true"
CACHE_TTL_DAYS = int(os.getenv("CACHE_TTL_DAYS", 14))

# Limit simultaneous Gemini calls so bursts queue cleanly instead of tripping RPM limits
AI_SEMAPHORE = threading.Semaphore(int(os.getenv("MAX_CONCURRENT_AI", 4)))

# Pooled HTTP session for faster Wikipedia & URL fetching (reuses TCP/TLS connections)
HTTP = requests.Session()
HTTP.headers.update({"User-Agent": "LearnIt/1.0"})
_adapter = HTTPAdapter(pool_connections=16, pool_maxsize=16)
HTTP.mount("https://", _adapter)
HTTP.mount("http://", _adapter)

client = genai.Client()  # reads GEMINI_API_KEY
app = Flask(__name__, static_folder="static", static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)  # correct IP/https behind a host like Render


@app.errorhandler(413)
def file_too_large(_):
    return jsonify(error=f"Upload too large. Keep total files under {MAX_UPLOAD_MB} MB."), 413


# ----------------------------------------------------------------------------- DB (Supabase PostgreSQL or SQLite WAL)
SCHEMA_SQLITE = """
CREATE TABLE IF NOT EXISTS courses(
  id INTEGER PRIMARY KEY, topic TEXT, level TEXT, year TEXT DEFAULT 'adult',
  board TEXT DEFAULT 'general', goal TEXT, outline TEXT, created TEXT, owner TEXT, share_code TEXT);
CREATE TABLE IF NOT EXISTS sources(
  id INTEGER PRIMARY KEY, course_id INT, kind TEXT, title TEXT, url TEXT);
CREATE TABLE IF NOT EXISTS chunks(
  id INTEGER PRIMARY KEY, course_id INT, source_id INT, text TEXT);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, course_id UNINDEXED, source_id UNINDEXED, tokenize='porter unicode61');
CREATE TABLE IF NOT EXISTS lessons(
  course_id INT, unit INT, idx INT, content TEXT, completed INT DEFAULT 0, best INT DEFAULT 0,
  PRIMARY KEY(course_id, unit, idx));
CREATE TABLE IF NOT EXISTS concepts(
  course_id INT, name TEXT, correct INT DEFAULT 0, wrong INT DEFAULT 0, last TEXT,
  stage INT DEFAULT 0, due TEXT, PRIMARY KEY(course_id, name));
CREATE TABLE IF NOT EXISTS flashcards(
  course_id INT PRIMARY KEY, content TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS videos(
  course_id INT PRIMARY KEY, content TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS reports(
  id INTEGER PRIMARY KEY, course_id INT, uid TEXT, question TEXT, ref TEXT, reason TEXT, created TEXT, resolved INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS exercise_sessions(
  sid TEXT PRIMARY KEY, course_id INT, uid TEXT, data TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS stats(
  id INTEGER PRIMARY KEY CHECK (id = 1), xp INT DEFAULT 0, streak INT DEFAULT 0, last_day TEXT);
INSERT INTO stats(id) VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS users(
  uid TEXT PRIMARY KEY, xp INT DEFAULT 0, streak INT DEFAULT 0, last_day TEXT);
CREATE TABLE IF NOT EXISTS usage(
  k TEXT, day TEXT, kind TEXT, n INT DEFAULT 0, PRIMARY KEY(k, day, kind));
CREATE TABLE IF NOT EXISTS research_cache(
  topic_key TEXT, year TEXT, level TEXT, sources_json TEXT, outline_json TEXT, updated TEXT,
  PRIMARY KEY(topic_key, year, level));
CREATE TABLE IF NOT EXISTS accounts(
  id INTEGER PRIMARY KEY, uid TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '', pw_hash TEXT NOT NULL, created TEXT,
  plan TEXT DEFAULT 'free', plan_until TEXT, stripe_customer_id TEXT, stripe_sub_id TEXT);
CREATE TABLE IF NOT EXISTS promo_codes(
  code TEXT PRIMARY KEY, days INT DEFAULT 30, max_uses INT DEFAULT 1, uses INT DEFAULT 0, created TEXT);
CREATE TABLE IF NOT EXISTS stripe_events(
  id TEXT PRIMARY KEY, created TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, created TEXT, expires TEXT);
CREATE TABLE IF NOT EXISTS reset_tokens(
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, email TEXT NOT NULL, expires TEXT);
CREATE INDEX IF NOT EXISTS idx_courses_owner ON courses(owner);
CREATE INDEX IF NOT EXISTS idx_courses_share ON courses(share_code);
CREATE INDEX IF NOT EXISTS idx_sources_course ON sources(course_id);
CREATE INDEX IF NOT EXISTS idx_chunks_course ON chunks(course_id);
CREATE INDEX IF NOT EXISTS idx_lessons_course ON lessons(course_id);
CREATE INDEX IF NOT EXISTS idx_concepts_course ON concepts(course_id);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
"""

SCHEMA_PG = """
CREATE TABLE IF NOT EXISTS courses(
  id SERIAL PRIMARY KEY, topic TEXT, level TEXT, year TEXT DEFAULT 'adult',
  board TEXT DEFAULT 'general', goal TEXT, outline TEXT, created TEXT, owner TEXT, share_code TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS sources(
  id SERIAL PRIMARY KEY, course_id INT, kind TEXT, title TEXT, url TEXT);
CREATE TABLE IF NOT EXISTS chunks(
  id SERIAL PRIMARY KEY, course_id INT, source_id INT, text TEXT,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(text, ''))) STORED);
CREATE TABLE IF NOT EXISTS lessons(
  course_id INT, unit INT, idx INT, content TEXT, completed INT DEFAULT 0, best INT DEFAULT 0,
  PRIMARY KEY(course_id, unit, idx));
CREATE TABLE IF NOT EXISTS concepts(
  course_id INT, name TEXT, correct INT DEFAULT 0, wrong INT DEFAULT 0, last TEXT,
  stage INT DEFAULT 0, due TEXT, PRIMARY KEY(course_id, name));
CREATE TABLE IF NOT EXISTS flashcards(
  course_id INT PRIMARY KEY, content TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS videos(
  course_id INT PRIMARY KEY, content TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS reports(
  id SERIAL PRIMARY KEY, course_id INT, uid TEXT, question TEXT, ref TEXT, reason TEXT, created TEXT, resolved INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS exercise_sessions(
  sid TEXT PRIMARY KEY, course_id INT, uid TEXT, data TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS stats(
  id INT PRIMARY KEY CHECK (id = 1), xp INT DEFAULT 0, streak INT DEFAULT 0, last_day TEXT);
INSERT INTO stats(id) VALUES (1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS users(
  uid TEXT PRIMARY KEY, xp INT DEFAULT 0, streak INT DEFAULT 0, last_day TEXT);
CREATE TABLE IF NOT EXISTS usage(
  k TEXT, day TEXT, kind TEXT, n INT DEFAULT 0, PRIMARY KEY(k, day, kind));
CREATE TABLE IF NOT EXISTS research_cache(
  topic_key TEXT, year TEXT, level TEXT, sources_json TEXT, outline_json TEXT, updated TEXT,
  PRIMARY KEY(topic_key, year, level));
CREATE TABLE IF NOT EXISTS accounts(
  id SERIAL PRIMARY KEY, uid TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '', pw_hash TEXT NOT NULL, created TEXT,
  plan TEXT DEFAULT 'free', plan_until TEXT, stripe_customer_id TEXT, stripe_sub_id TEXT);
CREATE TABLE IF NOT EXISTS promo_codes(
  code TEXT PRIMARY KEY, days INT DEFAULT 30, max_uses INT DEFAULT 1, uses INT DEFAULT 0, created TEXT);
CREATE TABLE IF NOT EXISTS stripe_events(
  id TEXT PRIMARY KEY, created TEXT);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, created TEXT, expires TEXT);
CREATE TABLE IF NOT EXISTS reset_tokens(
  token TEXT PRIMARY KEY, uid TEXT NOT NULL, email TEXT NOT NULL, expires TEXT);
CREATE INDEX IF NOT EXISTS idx_courses_owner ON courses(owner);
CREATE INDEX IF NOT EXISTS idx_courses_share ON courses(share_code);
CREATE INDEX IF NOT EXISTS idx_sources_course ON sources(course_id);
CREATE INDEX IF NOT EXISTS idx_chunks_course ON chunks(course_id);
CREATE INDEX IF NOT EXISTS idx_chunks_tsv ON chunks USING GIN(tsv);
CREATE INDEX IF NOT EXISTS idx_lessons_course ON lessons(course_id);
CREATE INDEX IF NOT EXISTS idx_concepts_course ON concepts(course_id);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
"""

_db_local = threading.local()


def _sql(sql):
    return sql.replace("?", "%s") if IS_PG else sql


_pg_pool = None
_pg_pool_lock = threading.Lock()


def _get_pg_pool():
    global _pg_pool
    if not (IS_PG and ConnectionPool is not None):
        return None
    if _pg_pool is None:
        with _pg_pool_lock:
            if _pg_pool is None:
                kw = dict(row_factory=dict_row, prepare_threshold=None, connect_timeout=15)
                if "sslmode=" not in DATABASE_URL:
                    kw["sslmode"] = "require"
                _pg_pool = ConnectionPool(
                    DATABASE_URL,
                    min_size=1,
                    max_size=12,
                    timeout=15,
                    kwargs=kw,
                    check=ConnectionPool.check_connection,
                    open=True,
                )
    return _pg_pool


def _close_thread_db():
    conn = getattr(_db_local, "conn", None)
    if conn is not None:
        try:
            if getattr(_db_local, "from_pool", False) and _pg_pool is not None:
                _pg_pool.putconn(conn)
            else:
                conn.close()
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
    _db_local.conn = None
    _db_local.from_pool = False


@app.teardown_appcontext
def _teardown_db(_exc=None):
    if IS_PG and getattr(_db_local, "from_pool", False):
        _close_thread_db()


def get_db():
    conn = getattr(_db_local, "conn", None)
    if IS_PG:
        if conn is None or getattr(conn, "closed", True):
            pool = _get_pg_pool() if has_request_context() else None
            if pool is not None:
                conn = pool.getconn()
                _db_local.conn = conn
                _db_local.from_pool = True
            else:
                kw = dict(row_factory=dict_row, prepare_threshold=None, connect_timeout=15)
                if "sslmode=" not in DATABASE_URL:
                    kw["sslmode"] = "require"
                conn = psycopg.connect(DATABASE_URL, **kw)
                _db_local.conn = conn
                _db_local.from_pool = False
        return conn

    if conn is None or getattr(_db_local, "path", None) != DB_PATH:
        _close_thread_db()
        conn = sqlite3.connect(DB_PATH, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA cache_size=-16000")
        conn.execute("PRAGMA mmap_size=67108864")
        conn.execute("PRAGMA busy_timeout=15000")
        _db_local.conn = conn
        _db_local.path = DB_PATH
    return conn


def q(sql, args=(), one=False, commit=False, returning_id=False):
    stmt = _sql(sql)
    if returning_id and IS_PG:
        stmt = stmt.rstrip().rstrip(";") + " RETURNING id"

    if IS_PG:
        pool = _get_pg_pool()
        if pool is not None:
            for attempt in range(2):
                try:
                    with pool.connection() as conn:
                        cur = conn.execute(stmt, args)
                        if returning_id:
                            rid = cur.fetchone()["id"]
                            conn.commit()
                            return rid
                        if commit:
                            conn.commit()
                            return None
                        rows = cur.fetchall()
                        return (rows[0] if rows else None) if one else rows
                except (psycopg.OperationalError, psycopg.InterfaceError):
                    if attempt == 0:
                        continue
                    raise

    for attempt in range(2):
        conn = get_db()
        try:
            cur = conn.execute(stmt, args)
            if returning_id:
                rid = cur.fetchone()["id"] if IS_PG else cur.lastrowid
                conn.commit()
                return rid
            if commit:
                conn.commit()
                return None if IS_PG else cur.lastrowid
            rows = cur.fetchall()
            return (rows[0] if rows else None) if one else rows
        except Exception as e:
            if IS_PG:
                try:
                    conn.rollback()
                except Exception:
                    pass
                if attempt == 0 and isinstance(e, (psycopg.OperationalError, psycopg.InterfaceError)):
                    _close_thread_db()
                    continue
            raise


def init_db():
    conn = get_db()
    if IS_PG:
        for stmt in SCHEMA_PG.split(";"):
            s = stmt.strip()
            if s:
                conn.execute(s)
        conn.execute("ALTER TABLE courses ADD COLUMN IF NOT EXISTS owner TEXT")
        conn.execute("ALTER TABLE courses ADD COLUMN IF NOT EXISTS year TEXT DEFAULT 'adult'")
        conn.execute("ALTER TABLE courses ADD COLUMN IF NOT EXISTS share_code TEXT")
        conn.execute("ALTER TABLE concepts ADD COLUMN IF NOT EXISTS stage INT DEFAULT 0")
        conn.execute("ALTER TABLE concepts ADD COLUMN IF NOT EXISTS due TEXT")
        conn.execute("ALTER TABLE courses ADD COLUMN IF NOT EXISTS board TEXT DEFAULT 'general'")
        conn.execute("ALTER TABLE reports ADD COLUMN IF NOT EXISTS resolved INT DEFAULT 0")
        conn.execute("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'free'")
        conn.execute("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS plan_until TEXT")
        conn.execute("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT")
        conn.execute("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS stripe_sub_id TEXT")
        conn.commit()
        return

    conn.executescript(SCHEMA_SQLITE)
    for tbl, col in (
        ("courses", "owner TEXT"),
        ("courses", "year TEXT DEFAULT 'adult'"),
        ("courses", "share_code TEXT"),
        ("concepts", "stage INT DEFAULT 0"),
        ("concepts", "due TEXT"),
        ("courses", "board TEXT DEFAULT 'general'"),
        ("reports", "resolved INT DEFAULT 0"),
        ("accounts", "plan TEXT DEFAULT 'free'"),
        ("accounts", "plan_until TEXT"),
        ("accounts", "stripe_customer_id TEXT"),
        ("accounts", "stripe_sub_id TEXT"),
    ):
        try:
            conn.execute(f"ALTER TABLE {tbl} ADD COLUMN {col}")
        except sqlite3.OperationalError:
            pass  # column already exists
    if conn.execute("SELECT COUNT(*) FROM chunks_fts").fetchone()[0] == 0:
        conn.execute(
            "INSERT INTO chunks_fts(rowid, text, course_id, source_id) "
            "SELECT id, text, course_id, source_id FROM chunks"
        )
    conn.commit()


init_db()

# ----------------------------------------------------------------------------- visitors & limits
LIMITS = {"course": int(os.getenv("LIMIT_COURSES_PER_DAY", 3)),
          "lesson": int(os.getenv("LIMIT_LESSONS_PER_DAY", 40)),
          "quiz": int(os.getenv("LIMIT_QUIZZES_PER_DAY", 15)),
          "chat": int(os.getenv("LIMIT_CHAT_PER_DAY", 60)),
          "source": int(os.getenv("LIMIT_SOURCES_PER_DAY", 10)),
          "tts": int(os.getenv("LIMIT_TTS_PER_DAY", 40)),
          "tts": int(os.getenv("PRO_LIMIT_TTS_PER_DAY", 300)),
              "auth": int(os.getenv("LIMIT_AUTH_PER_DAY", 40))}
PRO_LIMITS = {"course": int(os.getenv("PRO_LIMIT_COURSES_PER_DAY", 20)),
              "lesson": int(os.getenv("PRO_LIMIT_LESSONS_PER_DAY", 200)),
              "quiz": int(os.getenv("PRO_LIMIT_QUIZZES_PER_DAY", 100)),
              "chat": int(os.getenv("PRO_LIMIT_CHAT_PER_DAY", 400)),
              "source": int(os.getenv("PRO_LIMIT_SOURCES_PER_DAY", 50)),
              "auth": int(os.getenv("LIMIT_AUTH_PER_DAY", 40))}
MAX_COURSES_FREE = int(os.getenv("MAX_COURSES_FREE", os.getenv("MAX_COURSES_PER_USER", 5)))
MAX_COURSES_PRO = int(os.getenv("MAX_COURSES_PRO", 50))

PLANS = {
    "free": {
        "name": "Free",
        "price": "$0",
        "max_courses": MAX_COURSES_FREE,
        "max_files": MAX_FILES_FREE,
        "max_ocr_pages": MAX_OCR_PAGES_FREE,
        "limits": LIMITS,
        "model": MODEL,
        "exam_mode": False,
        "cheat_sheet": False,
    },
    "pro": {
        "name": "LearnIt Pro",
        "price": PRO_PRICE_LABEL,
        "max_courses": MAX_COURSES_PRO,
        "max_files": MAX_FILES_PER_UPLOAD,
        "max_ocr_pages": MAX_OCR_PAGES_PRO,
        "limits": PRO_LIMITS,
        "model": PRO_MODEL,
        "exam_mode": True,
        "cheat_sheet": True,
    },
}


def _account_plan_active(row):
    if not row:
        return "free", None
    email = (row["email"] or "").lower()
    if email in ADMIN_EMAILS:
        return "pro", "lifetime"
    plan = (row["plan"] if "plan" in row.keys() else None) or "free"
    until = row["plan_until"] if "plan_until" in row.keys() else None
    if plan == "pro":
        if not until or until == "lifetime":
            return "pro", "lifetime"
        if until >= datetime.date.today().isoformat():
            return "pro", until
    return "free", None


def is_pro():
    acct = getattr(g, "account", None)
    return bool(acct and (acct.get("is_admin") or acct.get("plan") == "pro"))


def current_plan_cfg():
    return PLANS["pro"] if is_pro() else PLANS["free"]


def upgrade_required(msg, feature="pro"):
    return jsonify(error=msg, upgrade_required=True, feature=feature), 402
_last_usage_prune = ""


SESSION_DAYS = int(os.getenv("SESSION_DAYS", 30))


def _create_session(uid):
    token = secrets.token_hex(32)
    now = datetime.datetime.utcnow()
    expires = (now + datetime.timedelta(days=SESSION_DAYS)).isoformat()
    q("DELETE FROM sessions WHERE expires < ?", (now.isoformat(),), commit=True)
    q(
        "INSERT INTO sessions(token,uid,created,expires) VALUES (?,?,?,?)",
        (token, uid, now.isoformat(), expires),
        commit=True,
    )
    return token


def _set_session_cookie(resp, token):
    resp.set_cookie(
        "lsid",
        token,
        max_age=60 * 60 * 24 * SESSION_DAYS,
        httponly=True,
        samesite="Lax",
        secure=request.is_secure,
    )


def _merge_guest_into_account(guest_uid, account_uid):
    """Move any courses & XP created as a guest on this device into the signed-in account."""
    if not guest_uid or guest_uid == account_uid:
        return 0
    # Never merge if guest_uid actually belongs to another registered account
    if q("SELECT 1 FROM accounts WHERE uid=?", (guest_uid,), one=True):
        return 0
    moved = q("SELECT COUNT(*) AS n FROM courses WHERE owner=?", (guest_uid,), one=True)["n"]
    guest_user = q("SELECT * FROM users WHERE uid=?", (guest_uid,), one=True)
    acct_user = q("SELECT * FROM users WHERE uid=?", (account_uid,), one=True)
    if moved:
        q("UPDATE courses SET owner=? WHERE owner=?", (account_uid, guest_uid), commit=True)
    if guest_user and acct_user:
        new_xp = (acct_user["xp"] or 0) + (guest_user["xp"] or 0)
        new_streak = max(acct_user["streak"] or 0, guest_user["streak"] or 0)
        last_days = [d for d in (acct_user["last_day"], guest_user["last_day"]) if d]
        new_last = max(last_days) if last_days else None
        q(
            "UPDATE users SET xp=?, streak=?, last_day=? WHERE uid=?",
            (new_xp, new_streak, new_last, account_uid),
            commit=True,
        )
        q("DELETE FROM users WHERE uid=?", (guest_uid,), commit=True)
    return moved


@app.before_request
def identify():
    if not request.path.startswith("/api"):
        return None
    # CSRF protection: verify Origin / Referer on mutating API calls (Stripe webhook uses signature auth)
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and request.path != "/api/billing/webhook":
        origin = request.headers.get("Origin") or request.headers.get("Referer") or ""
        if origin:
            o_host = urlparse(origin).netloc.lower()
            r_host = (request.host or "").lower()
            if o_host and r_host and o_host != r_host:
                return jsonify(error="Cross-origin request blocked."), 403
    g.account = None
    g.new_uid = False
    g.guest_uid = request.cookies.get("lid", "")
    if not re.fullmatch(r"[0-9a-f]{32}", g.guest_uid):
        g.guest_uid = ""

    token = request.cookies.get("lsid", "")
    if re.fullmatch(r"[0-9a-f]{64}", token):
        row = q(
            "SELECT a.uid, a.email, a.name, a.plan, a.plan_until, a.stripe_customer_id, s.expires "
            "FROM sessions s JOIN accounts a ON a.uid = s.uid WHERE s.token=?",
            (token,),
            one=True,
        )
        if row and row["expires"] > datetime.datetime.utcnow().isoformat():
            g.uid = row["uid"]
            plan, until = _account_plan_active(row)
            g.account = dict(
                email=row["email"],
                name=row["name"] or row["email"].split("@")[0],
                is_admin=(row["email"].lower() in ADMIN_EMAILS),
                plan=plan,
                plan_until=until,
                has_stripe=bool(row["stripe_customer_id"]),
            )
        else:
            q("DELETE FROM sessions WHERE token=?", (token,), commit=True)

    if g.account is None:
        if g.guest_uid:
            g.uid = g.guest_uid
        else:
            g.uid, g.new_uid = uuid.uuid4().hex, True
            g.guest_uid = g.uid

    if g.new_uid or not q("SELECT 1 FROM users WHERE uid=?", (g.uid,), one=True):
        q("INSERT INTO users(uid) VALUES (?) ON CONFLICT DO NOTHING", (g.uid,), commit=True)
    cid = (request.view_args or {}).get("cid")
    if cid is not None and not q("SELECT 1 FROM courses WHERE id=? AND owner=?", (cid, g.uid), one=True):
        return jsonify(error="not found"), 404
    return None


@app.after_request
def finalize_response(resp):
    if getattr(g, "new_uid", False):
        resp.set_cookie("lid", g.uid, max_age=60 * 60 * 24 * 730, httponly=True,
                        samesite="Lax", secure=request.is_secure)
    # Ensure service worker updates cleanly; cache other static assets for faster repeat loads
    if request.path == "/sw.js":
        resp.headers["Cache-Control"] = "no-cache"
        resp.headers["Service-Worker-Allowed"] = "/"
    elif not request.path.startswith("/api") and resp.status_code == 200 and "Cache-Control" not in resp.headers:
        resp.headers["Cache-Control"] = "public, max-age=3600"
    # Lightweight gzip compression for JSON/HTML/JS/CSS responses
    if (
        resp.status_code == 200
        and not resp.direct_passthrough
        and "Content-Encoding" not in resp.headers
        and "gzip" in request.headers.get("Accept-Encoding", "").lower()
    ):
        ct = (resp.content_type or "").split(";")[0]
        if ct in ("application/json", "text/html", "text/css", "application/javascript", "text/javascript"):
            body = resp.get_data()
            if len(body) > 512:
                compressed = gzip.compress(body, compresslevel=5)
                resp.set_data(compressed)
                resp.headers["Content-Encoding"] = "gzip"
                resp.headers["Content-Length"] = str(len(compressed))
                resp.headers["Vary"] = "Accept-Encoding"
    return resp


def is_admin():
    acct = getattr(g, "account", None)
    return bool(acct and acct.get("is_admin"))


def over_limit(kind):
    """True if this visitor (or their network address) used up today's quota; otherwise counts one use."""
    if is_admin():
        return False
    global _last_usage_prune
    day = datetime.date.today().isoformat()
    if _last_usage_prune != day:
        q("DELETE FROM usage WHERE day < ?", ((datetime.date.today() - datetime.timedelta(days=7)).isoformat(),), commit=True)
        _last_usage_prune = day
    keys = [(g.uid, 1), ("ip:" + (request.remote_addr or "?"), 3)]
    cap = current_plan_cfg()["limits"].get(kind, LIMITS.get(kind, 20))
    for k, mult in keys:
        row = q("SELECT n FROM usage WHERE k=? AND day=? AND kind=?", (k, day, kind), one=True)
        if row and row["n"] >= cap * mult:
            return True
    conn = get_db()
    stmt = _sql("INSERT INTO usage(k,day,kind,n) VALUES (?,?,?,1) ON CONFLICT(k,day,kind) DO UPDATE SET n=usage.n+1")
    for k, _ in keys:
        conn.execute(stmt, (k, day, kind))
    conn.commit()
    return False


def too_many():
    if not is_pro():
        return jsonify(
            error="You've reached today's Free limit for this feature. Upgrade to LearnIt Pro for 6× higher daily limits!",
            upgrade_required=True,
            feature="limits",
        ), 429
    return jsonify(error="You've reached today's limit for this. Please come back tomorrow."), 429


# ----------------------------------------------------------------------------- school year profiles
LEVELS = {"beginner": "complete beginner", "intermediate": "intermediate", "advanced": "advanced"}

# key -> (display label, board/syllabus prompt guidance)
BOARDS = {
    "general": ("General / International", "Follow clear, standard international school progression."),
    "cbse": ("CBSE (NCERT)", "Align strictly with Indian CBSE / NCERT textbook scope, terminology, and exam question patterns for this grade."),
    "icse": ("ICSE / ISC", "Align with Indian ICSE / ISC syllabus depth, structured definitions, and reasoning expectations for this grade."),
    "gcse": ("UK National / GCSE / A-Level", "Align with UK National Curriculum / GCSE / A-Level specification terminology, command words, and mark-scheme clarity."),
    "common_core": ("US Common Core / NGSS", "Align with US Common Core / NGSS standards, conceptual reasoning, and grade-band benchmarks."),
    "ap": ("AP (College Board)", "Align with College Board AP course framework, key concepts, and analytical multiple-choice/application style."),
    "ib": ("IB (PYP / MYP / DP)", "Align with International Baccalaureate inquiry-based framing, command terms, and conceptual understanding."),
}


def board_info(board):
    return BOARDS.get(board or "general", BOARDS["general"])

# key -> (display label, pedagogical depth/exclusion rules, use_simple_wikipedia, note_words, outline_size)
YEARS = {
    "grade_1_2": (
        "Grades 1–2 / Years 2–3 (Ages 6–8)",
        "Early primary school (ages 6–8). Use very simple everyday words, short sentences, and concrete real-world examples. "
        "Teach only the most basic big picture. Do NOT use technical jargon, formulas, or complex sub-steps.",
        True,
        "450-700",
        "3 units, 3 short lessons each",
    ),
    "grade_3_4": (
        "Grades 3–4 / Years 4–5 (Ages 8–10)",
        "Primary school (ages 8–10). Use clear, friendly language and relatable everyday examples. "
        "Cover core ideas and basic vocabulary only. Avoid chemical formulas, advanced mechanisms, and middle/high-school jargon.",
        True,
        "600-900",
        "3-4 units, 3 lessons each",
    ),
    "grade_5": (
        "Grade 5 / Year 6 (Ages 10–11)",
        "5th grade / Year 6 (ages 10–11). Focus strictly on the big-picture process, main inputs/outputs, and basic age-appropriate vocabulary. "
        "Do NOT include high-school or college biochemistry, chemical equations, microscopic sub-reactions, or heavy jargon.",
        True,
        "700-1000",
        "3-4 units, 3-4 lessons each",
    ),
    "grade_6": (
        "Grade 6 / Year 7 (Ages 11–12)",
        "6th grade / Year 7 (ages 11–12). Explain core concepts clearly with introductory subject terms and simple cause-and-effect. "
        "Avoid high-school formulas, detailed molecular pathways, or advanced proofs.",
        True,
        "800-1100",
        "4 units, 3-4 lessons each",
    ),
    "grade_7_8": (
        "Grades 7–8 / Years 8–9 (Ages 12–14)",
        "Middle school (ages 12–14). Use standard school vocabulary, clear cause-and-effect explanations, and basic word equations where standard. "
        "Skip upper high-school or university-level sub-mechanisms and formal derivations.",
        False,
        "900-1300",
        "4-5 units, 3-4 lessons each",
    ),
    "grade_9_10": (
        "Grades 9–10 / Years 10–11 (Ages 14–16)",
        "Early high school / GCSE level (ages 14–16). Include standard mechanisms, balanced equations/terminology, and structured reasoning expected in high school. "
        "Avoid university-only edge cases or research-level detail.",
        False,
        "1000-1500",
        "4-5 units, 3-5 lessons each",
    ),
    "grade_11_12": (
        "Grades 11–12 / Years 12–13 (Ages 16–18)",
        "Upper high school / AP / A-level (ages 16–18). Provide thorough mechanisms, precise terminology, multi-step reasoning, and exam-level rigor.",
        False,
        "1200-1700",
        "4-6 units, 3-5 lessons each",
    ),
    "university": (
        "University / College",
        "University / undergraduate level. Use formal academic terminology, detailed mechanisms, analytical rigor, and nuance.",
        False,
        "1200-1800",
        "4-6 units, 3-5 lessons each",
    ),
    "adult": (
        "Adult / Self-learner",
        "General adult self-learner. Match depth to the chosen skill level (beginner/intermediate/advanced) with clear, practical explanations.",
        False,
        "1000-1500",
        "4-6 units, 3-5 lessons each",
    ),
}


def year_info(year):
    return YEARS.get(year or "adult", YEARS["adult"])


def norm_topic(topic):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", (topic or "").lower())).strip()


# ----------------------------------------------------------------------------- Gemini helpers
def _is_transient(err):
    msg = str(err).lower()
    code = getattr(err, "code", None) or getattr(err, "status_code", None)
    return code in (429, 500, 502, 503, 504) or any(
        k in msg
        for k in ("503", "429", "high demand", "surge", "overloaded", "unavailable", "resource_exhausted", "rate limit")
    )


def ask(system, user=None, messages=None, max_tokens=3000, web=False, json_mode=False):
    """Call Gemini with concurrency queueing, native JSON mode, fast backoff, and model fallback."""
    if messages:
        contents = [
            types.Content(
                role="model" if m["role"] == "assistant" else "user",
                parts=[types.Part.from_text(text=m["content"])],
            )
            for m in messages
        ]
    else:
        contents = user

    cfg = dict(system_instruction=system, max_output_tokens=max_tokens)
    if web:
        cfg["tools"] = [types.Tool(google_search=types.GoogleSearch())]
    elif json_mode:
        cfg["response_mime_type"] = "application/json"
    config = types.GenerateContentConfig(**cfg)

    primary = PRO_MODEL if (getattr(g, "account", None) and is_pro()) else MODEL
    models_to_try = []
    for m in [primary, MODEL] + FALLBACK_MODELS:
        if m and m not in models_to_try:
            models_to_try.append(m)
    last_err = None

    for model_name in models_to_try:
        for attempt in range(3):
            try:
                with AI_SEMAPHORE:
                    resp = client.models.generate_content(
                        model=model_name,
                        contents=contents,
                        config=config,
                    )
                text, cites = (resp.text or "").strip(), []
                if resp.candidates:
                    gm = getattr(resp.candidates[0], "grounding_metadata", None)
                    for chunk in getattr(gm, "grounding_chunks", None) or []:
                        w = getattr(chunk, "web", None)
                        url = getattr(w, "uri", None)
                        if url and url not in [u for _, u in cites]:
                            cites.append((getattr(w, "title", None) or url, url))
                return text, cites
            except Exception as e:
                last_err = e
                if json_mode and "mime" in str(e).lower():
                    cfg.pop("response_mime_type", None)
                    config = types.GenerateContentConfig(**cfg)
                    json_mode = False
                    continue
                if not _is_transient(e):
                    raise
                time.sleep((1.5 ** attempt) + random.uniform(0.2, 0.8))
        print(f"Model {model_name} busy ({last_err}); trying fallback...")

    raise RuntimeError("The AI service is momentarily busy due to high demand. Please wait 15 seconds and try again.")


def ask_json(system, user, max_tokens=4500):
    text, _ = ask(
        system + "\nRespond with ONE valid JSON object only. No markdown fences, no commentary.",
        user,
        max_tokens=max_tokens,
        json_mode=True,
    )
    s, e = text.find("{"), text.rfind("}")
    if s == -1 or e == -1:
        raise ValueError("Model did not return JSON")
    return json.loads(text[s:e + 1])


# ----------------------------------------------------------------------------- ingestion & caching
def chunk_text(text, size=900):
    paras = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    chunks, buf = [], ""
    for p in paras:
        while len(p) > size * 1.5:  # split very long paragraphs
            cut = p.rfind(". ", 0, size) + 1 or size
            chunks.append(p[:cut].strip())
            p = p[cut:].strip()
        if len(buf) + len(p) > size and buf:
            chunks.append(buf.strip())
            buf = ""
        buf += p + "\n\n"
    if buf.strip():
        chunks.append(buf.strip())
    return chunks


def add_source(course_id, kind, title, url, text):
    text = (text or "").strip()
    if len(text) < 40:
        return None
    chunks = chunk_text(text)
    sid = q(
        "INSERT INTO sources(course_id,kind,title,url) VALUES (?,?,?,?)",
        (course_id, kind, title, url),
        returning_id=True,
    )
    conn = get_db()
    if IS_PG:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO chunks(course_id,source_id,text) VALUES (%s,%s,%s)",
                [(course_id, sid, c) for c in chunks],
            )
    else:
        cur = conn.cursor()
        for c in chunks:
            cur.execute("INSERT INTO chunks(course_id,source_id,text) VALUES (?,?,?)", (course_id, sid, c))
            cur.execute(
                "INSERT INTO chunks_fts(rowid,text,course_id,source_id) VALUES (?,?,?,?)",
                (cur.lastrowid, c, course_id, sid),
            )
    conn.commit()
    return sid


def _pptx_shape_texts(shapes):
    """Yield text from text frames, tables, and grouped shapes in a PowerPoint slide."""
    for shape in shapes:
        if getattr(shape, "has_text_frame", False):
            t = shape.text_frame.text.strip()
            if t:
                yield t
        if getattr(shape, "has_table", False):
            for row in shape.table.rows:
                cells = [c.text.strip() for c in row.cells if c.text and c.text.strip()]
                if cells:
                    yield " | ".join(cells)
        if hasattr(shape, "shapes"):
            yield from _pptx_shape_texts(shape.shapes)


IMAGE_MIMES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}


def _extract_with_vision(data, mime_type, label):
    """Use Gemini Vision to transcribe photos of notes, diagrams, or scanned PDFs."""
    if not data or len(data) > 15 * 1024 * 1024:
        return ""
    prompt = (
        f"Transcribe and extract all educational study content from this {label}. "
        "Include headings, bullet points, definitions, formulas (use $...$ for math), tables, "
        "and brief text descriptions of any labeled diagrams or charts. Output clean plain text study notes only."
    )
    contents = [
        types.Part.from_bytes(data=data, mime_type=mime_type),
        types.Part.from_text(text=prompt),
    ]
    config = types.GenerateContentConfig(max_output_tokens=4000)
    primary = PRO_MODEL if (getattr(g, "account", None) and is_pro()) else MODEL
    models_to_try = []
    for m in [primary, MODEL] + FALLBACK_MODELS:
        if m and m not in models_to_try:
            models_to_try.append(m)
    for model_name in models_to_try:
        for attempt in range(2):
            try:
                with AI_SEMAPHORE:
                    resp = client.models.generate_content(model=model_name, contents=contents, config=config)
                return (resp.text or "").strip()[:MAX_CHARS_PER_FILE]
            except Exception as e:
                if not _is_transient(e):
                    print("vision extract failed:", label, e)
                    return ""
                time.sleep((1.5 ** attempt) + random.uniform(0.2, 0.7))
    return ""


def extract_file(name, stream, max_ocr_pages=MAX_OCR_PAGES_FREE):
    if isinstance(stream, (bytes, bytearray)):
        raw = bytes(stream)
        stream = io.BytesIO(raw)
    else:
        raw = None
    ext = name.lower().rsplit(".", 1)[-1] if "." in name else ""
    if ext in IMAGE_MIMES:
        img_bytes = raw if raw is not None else stream.read(16 * 1024 * 1024)
        return _extract_with_vision(img_bytes, IMAGE_MIMES[ext], f"image ({name})")
    if ext == "pdf":
        from pypdf import PdfReader
        max_pdf_bytes = MAX_SINGLE_PDF_MB * 1024 * 1024
        pdf_bytes = raw if raw is not None else stream.read(max_pdf_bytes + 1)
        if len(pdf_bytes) > max_pdf_bytes:
            raise ValueError(f"PDF '{name}' exceeds the {MAX_SINGLE_PDF_MB} MB per-PDF limit (keeps server memory safe).")
        reader = PdfReader(io.BytesIO(pdf_bytes))
        parts, low_text_pages, total = [], [], 0
        for pi, page in enumerate(reader.pages):
            txt = (page.extract_text() or "").strip()
            parts.append(txt)
            total += len(txt)
            if len(txt) < 60:
                low_text_pages.append(pi)
            if total >= MAX_CHARS_PER_FILE:
                break

        # Page-by-page Vision OCR for scanned or mixed typed+scanned PDFs
        if low_text_pages:
            ocr_done = False
            try:
                import pypdfium2 as pdfium
                pdf_doc = pdfium.PdfDocument(pdf_bytes)
                try:
                    for pi in low_text_pages[:max_ocr_pages]:
                        if total >= MAX_CHARS_PER_FILE or pi >= len(pdf_doc):
                            break
                        pg = pdf_doc[pi]
                        bmp = pg.render(scale=1.5)
                        pil_img = bmp.to_pil().convert("RGB")
                        img_buf = io.BytesIO()
                        pil_img.save(img_buf, format="JPEG", quality=82, optimize=True)
                        pil_img.close()
                        bmp.close()
                        pg.close()
                        ocr_txt = _extract_with_vision(img_buf.getvalue(), "image/jpeg", f"PDF page {pi + 1} of {name}")
                        if ocr_txt:
                            parts[pi] = f"[Page {pi + 1}]\n{ocr_txt}"
                            total += len(ocr_txt)
                            ocr_done = True
                finally:
                    pdf_doc.close()
            except Exception as e:
                print("page-by-page OCR skipped:", e)
            if not ocr_done and total < 80:
                vision_txt = _extract_with_vision(pdf_bytes, "application/pdf", f"scanned PDF ({name})")
                if len(vision_txt) > total:
                    return vision_txt

        return "\n\n".join(p for p in parts if p)[:MAX_CHARS_PER_FILE]
    if ext == "docx":
        import docx
        d = docx.Document(stream)
        parts, total = [], 0
        for p in d.paragraphs:
            parts.append(p.text)
            total += len(p.text)
            if total >= MAX_CHARS_PER_FILE:
                break
        return "\n\n".join(parts)[:MAX_CHARS_PER_FILE]
    if ext == "pptx":
        from pptx import Presentation
        prs = Presentation(stream)
        parts, total = [], 0
        for i, slide in enumerate(prs.slides, 1):
            slide_bits = list(_pptx_shape_texts(slide.shapes))
            if getattr(slide, "has_notes_slide", False) and slide.notes_slide.notes_text_frame:
                notes = slide.notes_slide.notes_text_frame.text.strip()
                if notes:
                    slide_bits.append("Notes: " + notes)
            if slide_bits:
                chunk = f"Slide {i}:\n" + "\n".join(slide_bits)
                parts.append(chunk)
                total += len(chunk)
                if total >= MAX_CHARS_PER_FILE:
                    break
        return "\n\n".join(parts)[:MAX_CHARS_PER_FILE]
    return stream.read(MAX_CHARS_PER_FILE * 2).decode("utf-8", errors="ignore")[:MAX_CHARS_PER_FILE]


def _public_host(host):
    try:
        return all(ipaddress.ip_address(i[4][0]).is_global for i in socket.getaddrinfo(host, None))
    except Exception:
        return False


def fetch_url(url):
    """Fetch a public web page with connection pooling and tight timeout."""
    for _ in range(4):
        p = urlparse(url)
        if p.scheme not in ("http", "https") or not p.hostname or not _public_host(p.hostname):
            raise ValueError("That URL is not allowed.")
        r = HTTP.get(url, timeout=10, allow_redirects=False)
        if r.is_redirect and r.headers.get("Location"):
            url = urljoin(url, r.headers["Location"])
            continue
        r.raise_for_status()
        soup = BeautifulSoup(r.text[:1_500_000], "html.parser")
        for t in soup(["script", "style", "nav", "footer", "header", "aside"]):
            t.decompose()
        title = soup.title.string.strip() if soup.title and soup.title.string else url
        return title, soup.get_text("\n")[:MAX_CHARS_PER_FILE]
    raise ValueError("Too many redirects.")


def _fetch_wiki(topic, lang="en"):
    """Fetch top 2 Wikipedia extracts in a single batched query after search."""
    api = f"https://{lang}.wikipedia.org/w/api.php"
    s = HTTP.get(
        api,
        params={"action": "query", "list": "search", "srsearch": topic, "format": "json", "srlimit": 2},
        timeout=8,
    ).json()
    titles = [hit["title"] for hit in s.get("query", {}).get("search", [])]
    if not titles:
        return []
    r = HTTP.get(
        api,
        params={
            "action": "query",
            "prop": "extracts",
            "explaintext": 1,
            "titles": "|".join(titles),
            "format": "json",
        },
        timeout=8,
    ).json()
    suffix = "Simple Wikipedia" if lang == "simple" else "Wikipedia"
    out = []
    for page in r.get("query", {}).get("pages", {}).values():
        extract = page.get("extract", "")[:24000]
        if len(extract.strip()) >= 80:
            out.append((
                f"{page['title']} ({suffix})",
                f"https://{lang}.wikipedia.org/wiki/" + page["title"].replace(" ", "_"),
                extract,
            ))
    return out


def wikipedia(topic, simple=False):
    """Use Simple English Wikipedia for younger grades, falling back to standard Wikipedia if needed."""
    try:
        if simple:
            hits = _fetch_wiki(topic, "simple")
            if hits:
                return hits
        return _fetch_wiki(topic, "en")
    except Exception:
        return []


def _fetch_web_notes(topic, level, goal, year, board="general"):
    """Run Gemini Google Search study-note generation and return (title, url, notes, cites)."""
    year_label, year_guide, _, word_range, _ = year_info(year)
    board_label, board_guide = board_info(board)
    notes, cites = ask(
        "You are a concise research assistant building age-appropriate study notes from current web sources. "
        "Strictly match depth, scope, and vocabulary to the learner's school year and curriculum board — never include "
        "advanced concepts or jargon that belong to higher grades.",
        f"Research '{topic}' for a learner in {year_label} ({LEVELS.get(level, level)} level; "
        f"curriculum/board: {board_label}; goal: {goal or 'general mastery'}).\n"
        f"Depth & curriculum guidelines: {year_guide} {board_guide}\n\n"
        f"Search the web for {year_label}-level explanations of '{topic}'. "
        "Write clear, factual study notes covering only what someone in this year needs to know: "
        "key definitions, core ideas, how things work at this level, simple worked examples, and common mistakes. "
        f"Use headings and short paragraphs. Aim for {word_range} words.",
        max_tokens=2800,
        web=True,
    )
    url = cites[0][1] if cites else None
    return f"Web research: {topic} ({year_label})", url, notes, cites[:8]


def _get_cached_research(topic, year, level):
    key = norm_topic(topic)
    if not key:
        return None
    row = q(
        "SELECT sources_json, outline_json, updated FROM research_cache WHERE topic_key=? AND year=? AND level=?",
        (key, year, level),
        one=True,
    )
    if not row:
        return None
    try:
        age = (datetime.date.today() - datetime.date.fromisoformat(row["updated"][:10])).days
        if age > CACHE_TTL_DAYS:
            return None
    except Exception:
        return None
    return json.loads(row["sources_json"]), (json.loads(row["outline_json"]) if row["outline_json"] else None)


def _save_cached_research(topic, year, level, sources_list, outline=None):
    key = norm_topic(topic)
    if not key or not sources_list:
        return
    q(
        "INSERT INTO research_cache(topic_key,year,level,sources_json,outline_json,updated) "
        "VALUES (?,?,?,?,?,?) ON CONFLICT(topic_key,year,level) DO UPDATE SET "
        "sources_json=excluded.sources_json, outline_json=excluded.outline_json, updated=excluded.updated",
        (
            key,
            year,
            level,
            json.dumps(sources_list),
            json.dumps(outline) if outline else None,
            datetime.date.today().isoformat(),
        ),
        commit=True,
    )


def gather_web_research(topic, level, goal, year="adult", board="general"):
    """Fetch Wikipedia + Gemini web search IN PARALLEL. Returns list of dicts: {kind,title,url,text}."""
    _, _, use_simple_wiki, _, _ = year_info(year)
    results = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        wiki_fut = pool.submit(wikipedia, topic, use_simple_wiki)
        ai_fut = pool.submit(_fetch_web_notes, topic, level, goal, year, board)
        for title, url, text in wiki_fut.result():
            results.append(dict(kind="web", title=title, url=url, text=text))
        try:
            title, url, notes, cites = ai_fut.result()
            if notes and len(notes.strip()) >= 40:
                results.append(dict(kind="web", title=title, url=url, text=notes))
            for ct, cu in cites:
                results.append(dict(kind="cite", title=ct, url=cu, text=""))
        except Exception as e:
            print("web research skipped:", e)
    return results


def store_web_items(course_id, items):
    found = 0
    for it in items:
        if it["kind"] == "cite":
            q(
                "INSERT INTO sources(course_id,kind,title,url) VALUES (?,?,?,?)",
                (course_id, "cite", it["title"], it["url"]),
                commit=True,
            )
        elif add_source(course_id, it["kind"], it["title"], it["url"], it["text"]):
            found += 1
    return found


def research_web(course_id, topic, level, goal, year="adult", board="general"):
    items = gather_web_research(topic, level, goal, year, board)
    return store_web_items(course_id, items)


# ----------------------------------------------------------------------------- retrieval (PostgreSQL tsvector or SQLite FTS5)
STOP = set("the a an of and or to in is are was were be for on with as by at from that this it its into".split())


def retrieve(course_id, query, k=6):
    terms = [w for w in re.findall(r"[a-z0-9]+", query.lower()) if w not in STOP][:12]
    rows = []
    if terms:
        if IS_PG:
            tsq = " | ".join(terms)
            rows = q(
                "SELECT c.text, s.title, s.id AS sid "
                "FROM chunks c JOIN sources s ON s.id = c.source_id "
                "WHERE c.course_id = ? AND c.tsv @@ to_tsquery('english', ?) "
                "ORDER BY ts_rank_cd(c.tsv, to_tsquery('english', ?)) DESC LIMIT ?",
                (course_id, tsq, tsq, k),
            )
        else:
            match_expr = " OR ".join(f'"{t}"' for t in terms)
            rows = q(
                "SELECT chunks_fts.text, s.title, s.id AS sid "
                "FROM chunks_fts JOIN sources s ON s.id = chunks_fts.source_id "
                "WHERE chunks_fts MATCH ? AND chunks_fts.course_id = ? "
                "ORDER BY bm25(chunks_fts) LIMIT ?",
                (match_expr, course_id, k),
            )
    if not rows:
        rows = q(
            "SELECT c.text, s.title, s.id AS sid "
            "FROM chunks c JOIN sources s ON s.id = c.source_id "
            "WHERE c.course_id = ? LIMIT ?",
            (course_id, k),
        )
    return [dict(text=r["text"], title=r["title"], sid=r["sid"]) for r in rows]


def context_block(chunks):
    return "\n\n".join(f"[S{i+1}] ({c['title']})\n{c['text']}" for i, c in enumerate(chunks))


# ----------------------------------------------------------------------------- course building & lesson prefetch
def _summarize_section(idx, text, topic, year_label):
    summary, _ = ask(
        "Summarize the chapters, key headings, definitions, and core topics present in this section of study material. "
        "Be concise (bullet points, max 180 words).",
        f"Topic: {topic} | School year: {year_label} | Section {idx + 1}:\n{text[:14000]}",
        max_tokens=450,
    )
    return f"=== Section {idx + 1} ===\n{summary}"


def build_outline(course_id, topic, level, goal, year="adult", board="general"):
    year_label, year_guide, _, _, outline_size = year_info(year)
    board_label, board_guide = board_info(board)
    rows = q("SELECT text FROM chunks WHERE course_id=?", (course_id,))
    all_texts = [r["text"] for r in rows]
    total_chars = sum(len(t) for t in all_texts)

    # Map-Reduce outline for large textbooks (> 32,000 chars) so every chapter is represented
    if total_chars > 32000 and len(all_texts) >= 12:
        n_sections = min(6, max(3, total_chars // 22000))
        chunk_per_sec = max(1, (len(all_texts) + n_sections - 1) // n_sections)
        sections = [
            "\n\n".join(all_texts[i:i + chunk_per_sec])
            for i in range(0, len(all_texts), chunk_per_sec)
        ][:6]
        with ThreadPoolExecutor(max_workers=min(4, len(sections))) as pool:
            futs = [pool.submit(_summarize_section, i, sec, topic, year_label) for i, sec in enumerate(sections)]
            material_text = "\n\n".join(f.result() for f in futs)
    else:
        sample, total = [], 0
        step = max(1, len(all_texts) // 30)
        for t in all_texts[::step]:
            if total > 28000:
                break
            sample.append(t)
            total += len(t)
        material_text = "\n".join(sample)

    return ask_json(
        "You are an expert curriculum designer who builds Duolingo-style courses: short, focused, bite-sized lessons. "
        "Strictly keep every unit and lesson scoped to the learner's school year and curriculum board.",
        f"Topic: {topic}\nSchool year: {year_label}\nCurriculum/Board: {board_label}\n"
        f"Depth guidelines: {year_guide} {board_guide}\n"
        f"Skill level: {LEVELS.get(level, level)}\nGoal: {goal or 'solid mastery'}\n\n"
        f"Source material:\n{material_text}\n\n"
        'Design a course as JSON: {"title": str, "description": str, "units": [{"title": str, "summary": str, '
        '"lessons": [{"title": str, "goal": str}]}]}. '
        f"{outline_size}, ordered from easiest to hardest. Each lesson teaches ONE small idea appropriate for {year_label} "
        "(skip any advanced details in the source material that are above this school year).",
        max_tokens=3000,
    )


EXERCISE_SPEC = """Each exercise is an object with a "concept" (short tag, 2-4 words) and "explain" (1-2 sentences shown after answering), plus:
- {"type":"mcq","q":str,"options":[4 strings],"answer":<index of correct option>}
- {"type":"tf","q":str (a statement),"answer":true|false}
- {"type":"fill","q":str containing ___ for the blank,"answer":str,"accept":[alternative accepted answers]}
- {"type":"order","q":str (e.g. 'Put the steps in order'),"items":[3-6 strings in the CORRECT order]}
- {"type":"match","q":str,"pairs":[[left,right], ... 3-5 pairs]}"""

def _norm_ans(s):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", "", str(s or "").lower())).strip()


def _best_source_quote(text, chunks):
    """Find the most relevant source chunk and return {title, quote} for grounded citations."""
    if not chunks:
        return None
    words = {w for w in re.findall(r"[a-z0-9]{3,}", str(text or "").lower()) if w not in STOP}
    if not words:
        return None
    best_ch, best_score = None, 0
    for ch in chunks:
        cwords = set(re.findall(r"[a-z0-9]{3,}", ch["text"].lower()))
        score = len(words & cwords)
        if score > best_score:
            best_score, best_ch = score, ch
    if not best_ch or best_score < 2:
        return None
    # Pick the single sentence inside best_ch with highest word overlap
    sents = [s.strip() for s in re.split(r"(?<=[.!?])\s+", best_ch["text"].replace("\n", " ")) if len(s.strip()) >= 25]
    quote = best_ch["text"].replace("\n", " ").strip()[:160]
    if sents:
        best_s = max(sents, key=lambda s: len(words & set(re.findall(r"[a-z0-9]{3,}", s.lower()))))
        quote = best_s[:170] + ("…" if len(best_s) > 170 else "")
    return {"title": best_ch["title"], "quote": quote}


def _validate_exercises(raw_list, chunks=None):
    """Filter out malformed AI exercises and attach verified source quotes."""
    clean = []
    for ex in raw_list or []:
        if not isinstance(ex, dict) or not ex.get("q"):
            continue
        t = ex.get("type")
        item = {
            "type": t,
            "q": str(ex["q"]).strip(),
            "concept": str(ex.get("concept") or "general").strip()[:80],
            "explain": str(ex.get("explain") or "").strip(),
        }
        if t == "mcq":
            opts = [str(o).strip() for o in (ex.get("options") or []) if str(o).strip()]
            ans = ex.get("answer")
            if len(opts) < 2 or not isinstance(ans, int) or not (0 <= ans < len(opts)):
                continue
            item["options"] = opts
            item["answer"] = ans
        elif t == "tf":
            ans = ex.get("answer")
            if isinstance(ans, str):
                ans = ans.strip().lower() == "true"
            if not isinstance(ans, bool):
                continue
            item["answer"] = ans
        elif t == "fill":
            ans = str(ex.get("answer") or "").strip()
            if not ans:
                continue
            item["answer"] = ans
            item["accept"] = [str(a).strip() for a in (ex.get("accept") or []) if str(a).strip()]
        elif t == "num":
            try:
                ans = float(str(ex.get("answer")).replace(",", ""))
            except Exception:
                continue
            item["answer"] = ans
            item["unit"] = str(ex.get("unit") or "").strip()
            try:
                item["tolerance"] = float(ex.get("tolerance") or 0)
            except Exception:
                item["tolerance"] = 0
        elif t == "order":
            items = [str(x).strip() for x in (ex.get("items") or []) if str(x).strip()]
            if len(items) < 2:
                continue
            item["items"] = items
        elif t == "match":
            pairs = [
                [str(p[0]).strip(), str(p[1]).strip()]
                for p in (ex.get("pairs") or [])
                if isinstance(p, (list, tuple)) and len(p) >= 2 and str(p[0]).strip() and str(p[1]).strip()
            ]
            if len(pairs) < 2:
                continue
            item["pairs"] = pairs
        else:
            continue
        if chunks:
            src = _best_source_quote(f"{item['q']} {item['explain']}", chunks)
            if src:
                item["source"] = src
        clean.append(item)
    return clean


def _answer_text(ex):
    t = ex.get("type")
    if t == "mcq":
        return ex["options"][ex["answer"]]
    if t == "tf":
        return "True" if ex["answer"] else "False"
    if t == "order":
        return "  ".join(f"{i + 1}. {x}" for i, x in enumerate(ex["items"]))
    if t == "match":
        return "; ".join(f"{p[0]} → {p[1]}" for p in ex["pairs"])
    if t == "num":
        unit = f" {ex['unit']}" if ex.get("unit") else ""
        return f"{ex['answer']}{unit}"
    return str(ex.get("answer") or "")


def _grade_exercise(ex, response):
    t = ex.get("type")
    if t == "mcq":
        try:
            return int(response) == int(ex["answer"])
        except Exception:
            return False
    if t == "tf":
        return str(response).strip().lower() == ("true" if ex["answer"] else "false")
    if t == "fill":
        accepted = [_norm_ans(ex["answer"])] + [_norm_ans(a) for a in (ex.get("accept") or [])]
        return _norm_ans(response) in accepted
    if t == "num":
        try:
            v = float(str(response).replace(",", "").strip())
            a = float(ex["answer"])
            tol = float(ex.get("tolerance") or 0)
            if tol <= 0:
                tol = abs(a) * 0.01
            return abs(v - a) <= tol + 1e-9
        except Exception:
            return False
    if t == "order":
        if not isinstance(response, list):
            return False
        return [str(x).strip() for x in response] == ex["items"]
    if t == "match":
        if not isinstance(response, dict):
            return False
        expected = {p[0]: p[1] for p in ex["pairs"]}
        return len(response) == len(expected) and all(str(response.get(k, "")).strip() == v for k, v in expected.items())
    return False


def _prepare_client_session(course_id, exercises, exam=False):
    """Store answers server-side in exercise_sessions and return (sid, sanitized_exercises) with zero answers leaked."""
    sid = secrets.token_hex(16)
    now = datetime.datetime.utcnow()
    cutoff = (now - datetime.timedelta(days=2)).isoformat()
    q("DELETE FROM exercise_sessions WHERE created < ?", (cutoff,), commit=True)

    stored = []
    public = []
    for idx, ex in enumerate(exercises):
        ex_copy = json.loads(json.dumps(ex))
        pub = {"qidx": idx, "type": ex_copy["type"], "q": ex_copy["q"], "concept": ex_copy.get("concept", "general")}
        t = ex_copy["type"]
        if t == "mcq":
            # Shuffle options server-side and remap correct index
            indexed = list(enumerate(ex_copy["options"]))
            random.shuffle(indexed)
            new_opts = [opt for _, opt in indexed]
            new_ans = next(ni for ni, (oi, _) in enumerate(indexed) if oi == ex_copy["answer"])
            ex_copy["options"] = new_opts
            ex_copy["answer"] = new_ans
            pub["options"] = new_opts
        elif t == "num":
            pub["unit"] = ex_copy.get("unit", "")
        elif t == "order":
            shuffled = list(ex_copy["items"])
            random.shuffle(shuffled)
            pub["items"] = shuffled
        elif t == "match":
            lefts = [p[0] for p in ex_copy["pairs"]]
            rights = [p[1] for p in ex_copy["pairs"]]
            random.shuffle(lefts)
            random.shuffle(rights)
            pub["left"] = lefts
            pub["right"] = rights
        stored.append(ex_copy)
        public.append(pub)

    payload = {"exam": bool(exam), "exercises": stored, "answers": {}}
    q(
        "INSERT INTO exercise_sessions(sid,course_id,uid,data,created) VALUES (?,?,?,?,?)",
        (sid, course_id, g.uid, json.dumps(payload), now.isoformat()),
        commit=True,
    )
    return sid, public


_lesson_locks_guard = threading.Lock()
_lesson_locks = {}


def _lesson_lock(course_id, unit, idx):
    key = (course_id, unit, idx)
    with _lesson_locks_guard:
        lock = _lesson_locks.get(key)
        if lock is None:
            if len(_lesson_locks) > 500:
                _lesson_locks.clear()
            lock = threading.Lock()
            _lesson_locks[key] = lock
        return lock


def gen_lesson(course_id, unit, idx, force=False):
    with _lesson_lock(course_id, unit, idx):
        if not force:
            existing = q(
                "SELECT content FROM lessons WHERE course_id=? AND unit=? AND idx=?",
                (course_id, unit, idx),
                one=True,
            )
            if existing and existing["content"] and existing["content"] != "{}":
                return json.loads(existing["content"])

        c = q("SELECT * FROM courses WHERE id=?", (course_id,), one=True)
        if not c:
            raise ValueError("Course not found")
        year_label, year_guide, _, _, _ = year_info(c["year"])
        board_label, board_guide = board_info(c["board"] if "board" in c.keys() else "general")
        outline = json.loads(c["outline"])
        u = outline["units"][unit]
        l = u["lessons"][idx]
        chunks = retrieve(course_id, f"{c['topic']} {u['title']} {l['title']} {l['goal']}", k=6)
        data = ask_json(
            "You are a warm, concise teacher creating a Duolingo-style lesson. Use ONLY the provided material for facts "
            "(you may add simple analogies). Strictly match reading level, vocabulary, and depth to the learner's school year and curriculum board — "
            "leave out any advanced facts from the material that go beyond their grade.",
            f"Course: {outline['title']} | Unit: {u['title']} | Lesson: {l['title']} - {l['goal']}\n"
            f"School year: {year_label} | Curriculum/Board: {board_label}\n"
            f"Depth guidelines: {year_guide} {board_guide}\nSkill level: {c['level']}\n\n"
            f"Material:\n{context_block(chunks)}\n\n"
            'Return JSON: {"cards":[{"title":str,"body":str,"example":str}] (3-4 teaching cards, body <= 60 words, '
            'plain text), "exercises":[...]}\n'
            f"Create 8-10 varied exercises (mix all types, mostly mcq/tf/fill, at least one order or match).\n{EXERCISE_SPEC}",
            max_tokens=4500,
        )
        for card in data.get("cards") or []:
            src = _best_source_quote(f"{card.get('title', '')} {card.get('body', '')}", chunks)
            if src:
                card["source"] = src
        data["exercises"] = _validate_exercises(data.get("exercises"), chunks)
        data["title"] = l["title"]
        q(
            "INSERT INTO lessons(course_id,unit,idx,content) VALUES (?,?,?,?) "
            "ON CONFLICT(course_id,unit,idx) DO UPDATE SET content=excluded.content",
            (course_id, unit, idx, json.dumps(data)),
            commit=True,
        )
        return data


def _prefetch_lesson_bg(course_id, unit, idx):
    """Warm up the next lesson in the background so opening it feels instant."""
    if not PREFETCH_LESSONS:
        return

    def _run():
        try:
            row = q(
                "SELECT content FROM lessons WHERE course_id=? AND unit=? AND idx=?",
                (course_id, unit, idx),
                one=True,
            )
            if row and row["content"] and row["content"] != "{}":
                return
            gen_lesson(course_id, unit, idx, force=False)
        except Exception as e:
            print(f"prefetch skipped ({course_id}, {unit}, {idx}):", e)
        finally:
            if IS_PG:
                _close_thread_db()

    threading.Thread(target=_run, daemon=True).start()


def _next_lesson_coords(outline, unit, idx):
    units = outline.get("units") or []
    if unit >= len(units):
        return None
    if idx + 1 < len(units[unit].get("lessons") or []):
        return unit, idx + 1
    if unit + 1 < len(units) and units[unit + 1].get("lessons"):
        return unit + 1, 0
    return None


def _purge_course(cid):
    tables = (
        ("sources", "chunks", "lessons", "concepts", "flashcards", "videos", "reports", "exercise_sessions")
        if IS_PG
        else ("sources", "chunks", "chunks_fts", "lessons", "concepts", "flashcards", "videos", "reports", "exercise_sessions")
    )
    for t in tables:
        q(f"DELETE FROM {t} WHERE course_id=?", (cid,), commit=True)
    q("DELETE FROM courses WHERE id=?", (cid,), commit=True)


# ----------------------------------------------------------------------------- API
@app.route("/")
def home():
    return send_from_directory("static", "index.html")


@app.route("/privacy")
def privacy():
    return send_from_directory("static", "privacy.html")


@app.route("/api/stats")
def stats():
    s = q("SELECT * FROM users WHERE uid=?", (g.uid,), one=True)
    today = datetime.date.today()
    streak = s["streak"]
    if s["last_day"] and (today - datetime.date.fromisoformat(s["last_day"])).days > 1:
        streak = 0
    return jsonify(xp=s["xp"], streak=streak)


@app.route("/api/auth/me")
def auth_me():
    cfg = current_plan_cfg()
    return jsonify(
        signed_in=bool(g.account),
        user=g.account,
        plan="pro" if is_pro() else "free",
        limits=cfg,
        plans=PLANS,
        stripe_enabled=bool(STRIPE_SECRET_KEY and STRIPE_PRICE_ID),
    )


@app.route("/api/auth/register", methods=["POST"])
def auth_register():
    if over_limit("auth"):
        return too_many()
    d = request.json or {}
    email = str(d.get("email", "")).strip().lower()
    password = str(d.get("password", ""))
    name = str(d.get("name", "")).strip()[:80]
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email) or len(email) > 200:
        return jsonify(error="Enter a valid email address."), 400
    if len(password) < 6:
        return jsonify(error="Password must be at least 6 characters."), 400
    if len(password) > 128:
        return jsonify(error="Password is too long."), 400
    if not d.get("age_confirmed"):
        return jsonify(error="Please confirm you are 13 or older (or a parent/guardian). Under-13 learners can study anonymously without an account."), 400
    if q("SELECT 1 FROM accounts WHERE email=?", (email,), one=True):
        return jsonify(error="An account with that email already exists. Try signing in."), 409

    # Reuse current guest uid if it has not been linked to another account, so existing courses stay attached
    guest_uid = g.guest_uid
    if guest_uid and not q("SELECT 1 FROM accounts WHERE uid=?", (guest_uid,), one=True):
        uid = guest_uid
    else:
        uid = uuid.uuid4().hex
        q("INSERT INTO users(uid) VALUES (?) ON CONFLICT DO NOTHING", (uid,), commit=True)

    pw_hash = generate_password_hash(password)
    display = name or email.split("@")[0]
    q(
        "INSERT INTO accounts(uid,email,name,pw_hash,created) VALUES (?,?,?,?,?)",
        (uid, email, display, pw_hash, datetime.datetime.utcnow().isoformat()),
        commit=True,
    )
    token = _create_session(uid)
    resp = jsonify(ok=True, user=dict(email=email, name=display, is_admin=(email.lower() in ADMIN_EMAILS), plan="pro" if email.lower() in ADMIN_EMAILS else "free", plan_until="lifetime" if email.lower() in ADMIN_EMAILS else None))
    _set_session_cookie(resp, token)
    return resp


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    if over_limit("auth"):
        return too_many()
    d = request.json or {}
    email = str(d.get("email", "")).strip().lower()
    password = str(d.get("password", ""))
    if not email or not password:
        return jsonify(error="Enter your email and password."), 400
    acct = q("SELECT * FROM accounts WHERE email=?", (email,), one=True)
    if not acct or not check_password_hash(acct["pw_hash"], password):
        return jsonify(error="Incorrect email or password."), 401

    merged = _merge_guest_into_account(g.guest_uid, acct["uid"])
    token = _create_session(acct["uid"])
    display = acct["name"] or acct["email"].split("@")[0]
    p_name, p_until = _account_plan_active(acct)
    resp = jsonify(ok=True, user=dict(email=acct["email"], name=display, is_admin=(acct["email"].lower() in ADMIN_EMAILS), plan=p_name, plan_until=p_until, has_stripe=bool(acct["stripe_customer_id"])), merged=merged)
    _set_session_cookie(resp, token)
    return resp


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    token = request.cookies.get("lsid", "")
    if token:
        q("DELETE FROM sessions WHERE token=?", (token,), commit=True)
    resp = jsonify(ok=True)
    resp.delete_cookie("lsid")
    resp.delete_cookie("lid")
    return resp


@app.route("/healthz")
def healthz():
    return jsonify(ok=True, db="postgres" if IS_PG else "sqlite")


def _send_reset_email(to_email, reset_url):
    """Send password reset email via Resend API or SMTP. Returns True if sent, False if email isn't configured."""
    resend_key = os.getenv("RESEND_API_KEY", "").strip()
    mail_from = os.getenv("MAIL_FROM", "").strip() or "LearnIt <onboarding@resend.dev>"
    subject = "Reset your LearnIt password"
    text_body = (
        f"Hi,\n\nWe received a request to reset your LearnIt password.\n"
        f"Open this link within 1 hour to choose a new password:\n\n{reset_url}\n\n"
        "If you didn't request this, you can safely ignore this email."
    )
    if resend_key:
        r = HTTP.post(
            "https://api.resend.com/emails",
            headers={"Authorization": f"Bearer {resend_key}", "Content-Type": "application/json"},
            json={"from": mail_from, "to": [to_email], "subject": subject, "text": text_body},
            timeout=10,
        )
        r.raise_for_status()
        return True

    smtp_host = os.getenv("SMTP_HOST", "").strip()
    if smtp_host:
        smtp_port = int(os.getenv("SMTP_PORT", 587))
        smtp_user = os.getenv("SMTP_USER", "").strip()
        smtp_pass = os.getenv("SMTP_PASS", "").strip()
        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = mail_from if "@" in mail_from else (smtp_user or "noreply@learnit.local")
        msg["To"] = to_email
        msg.set_content(text_body)
        with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as s:
            s.starttls()
            if smtp_user:
                s.login(smtp_user, smtp_pass)
            s.send_message(msg)
        return True
    return False


@app.route("/api/auth/forgot", methods=["POST"])
def auth_forgot():
    if over_limit("auth"):
        return too_many()
    d = request.json or {}
    email = str(d.get("email", "")).strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        return jsonify(error="Enter a valid email address."), 400
    acct = q("SELECT uid, email FROM accounts WHERE email=?", (email,), one=True)
    if not acct:
        # Don't reveal whether an email is registered
        return jsonify(ok=True, message="If an account exists for that email, a reset link has been sent.")
    token = secrets.token_urlsafe(32)
    expires = (datetime.datetime.utcnow() + datetime.timedelta(hours=1)).isoformat()
    q("DELETE FROM reset_tokens WHERE expires < ?", (datetime.datetime.utcnow().isoformat(),), commit=True)
    q("INSERT INTO reset_tokens(token,uid,email,expires) VALUES (?,?,?,?)", (token, acct["uid"], email, expires), commit=True)
    reset_url = request.url_root.rstrip("/") + "/#/reset/" + token
    try:
        sent = _send_reset_email(email, reset_url)
    except Exception as e:
        print("reset email failed:", e)
        return jsonify(error="Could not send reset email right now. Please try again later."), 500
    if not sent:
        return jsonify(
            error="Password reset emails are not configured on this server yet. Ask the site admin to set RESEND_API_KEY or SMTP_HOST."
        ), 503
    return jsonify(ok=True, message="If an account exists for that email, a reset link has been sent.")


@app.route("/api/auth/reset", methods=["POST"])
def auth_reset():
    if over_limit("auth"):
        return too_many()
    d = request.json or {}
    token = str(d.get("token", "")).strip()
    password = str(d.get("password", ""))
    if not token or len(password) < 6 or len(password) > 128:
        return jsonify(error="Invalid reset link or password (must be at least 6 characters)."), 400
    row = q("SELECT * FROM reset_tokens WHERE token=?", (token,), one=True)
    if not row or row["expires"] < datetime.datetime.utcnow().isoformat():
        return jsonify(error="This password reset link has expired. Request a new one."), 400
    pw_hash = generate_password_hash(password)
    q("UPDATE accounts SET pw_hash=? WHERE uid=?", (pw_hash, row["uid"]), commit=True)
    q("DELETE FROM reset_tokens WHERE uid=?", (row["uid"],), commit=True)
    q("DELETE FROM sessions WHERE uid=?", (row["uid"],), commit=True)
    new_sess = _create_session(row["uid"])
    acct = q("SELECT email, name FROM accounts WHERE uid=?", (row["uid"],), one=True)
    resp = jsonify(ok=True, user=dict(email=acct["email"], name=acct["name"] or acct["email"].split("@")[0]))
    _set_session_cookie(resp, new_sess)
    return resp


@app.route("/api/me", methods=["DELETE"])
def delete_me():
    for r in q("SELECT id FROM courses WHERE owner=?", (g.uid,)):
        _purge_course(r["id"])
    q("DELETE FROM usage WHERE k=?", (g.uid,), commit=True)
    q("DELETE FROM sessions WHERE uid=?", (g.uid,), commit=True)
    q("DELETE FROM accounts WHERE uid=?", (g.uid,), commit=True)
    q("DELETE FROM users WHERE uid=?", (g.uid,), commit=True)
    resp = jsonify(ok=True)
    resp.delete_cookie("lsid")
    resp.delete_cookie("lid")
    return resp


@app.route("/api/courses", methods=["GET"])
def list_courses():
    today = datetime.date.today().isoformat()
    out = []
    for c in q("SELECT * FROM courses WHERE owner=? ORDER BY id DESC", (g.uid,)):
        o = json.loads(c["outline"])
        total = sum(len(u["lessons"]) for u in o["units"])
        done = q("SELECT COUNT(*) AS n FROM lessons WHERE course_id=? AND completed=1", (c["id"],), one=True)["n"]
        due = q("SELECT COUNT(*) AS n FROM concepts WHERE course_id=? AND due IS NOT NULL AND due <= ?",
                (c["id"], today), one=True)["n"]
        yr = c["year"] or "adult"
        bd = (c["board"] if "board" in c.keys() else None) or "general"
        out.append(dict(id=c["id"], title=o["title"], topic=c["topic"], level=c["level"],
                        year=yr, year_label=year_info(yr)[0], board=bd, board_label=board_info(bd)[0],
                        total=total, done=done, due=due))
    return jsonify(out)


@app.route("/api/courses", methods=["POST"])
def create_course():
    topic = request.form.get("topic", "").strip()
    level = request.form.get("level", "beginner")
    year = request.form.get("year", "adult")
    board = request.form.get("board", "general")
    goal = request.form.get("goal", "").strip()
    use_web = request.form.get("web", "true") == "true"
    urls = [u.strip() for u in request.form.get("urls", "").splitlines() if u.strip()]
    files = request.files.getlist("files")
    if not topic and not files:
        return jsonify(error="Give a topic or upload study material."), 400
    if not topic:
        topic = files[0].filename.rsplit(".", 1)[0]
    cfg = current_plan_cfg()
    max_courses = cfg["max_courses"]
    if q("SELECT COUNT(*) AS n FROM courses WHERE owner=?", (g.uid,), one=True)["n"] >= max_courses:
        if not is_pro():
            return upgrade_required(f"Free accounts can keep up to {max_courses} courses. Upgrade to LearnIt Pro for up to {MAX_COURSES_PRO} courses!", "max_courses")
        return jsonify(error=f"You can keep up to {max_courses} courses. Delete one to make room."), 400
    if over_limit("course"):
        return too_many()

    max_files = cfg["max_files"]
    max_ocr = cfg["max_ocr_pages"]
    urls, files = urls[:10], files[:max_files]
    level = level if level in LEVELS else "beginner"
    year = year if year in YEARS else "adult"
    board = board if board in BOARDS else "general"
    cache_level_key = f"{level}:{board}"
    cid = q(
        "INSERT INTO courses(topic,level,year,board,goal,outline,created,owner) VALUES (?,?,?,?,?,?,?,?)",
        (topic[:200], level, year, board, goal[:300], "{}", datetime.datetime.now().isoformat(), g.uid),
        returning_id=True,
    )

    try:
        # Fast path: reuse cached web research (and outline for standard web-only courses)
        cached = _get_cached_research(topic, year, cache_level_key) if use_web else None
        cached_web_items, cached_outline = cached if cached else (None, None)

        if use_web and cached_web_items and cached_outline and not files and not urls and not goal:
            store_web_items(cid, cached_web_items)
            q("UPDATE courses SET outline=? WHERE id=?", (json.dumps(cached_outline), cid), commit=True)
            _prefetch_lesson_bg(cid, 0, 0)
            return jsonify(id=cid, cached=True)

        # Parallel extraction of files, URLs, and web research all at once
        file_tasks, url_tasks, web_fut = [], [], None
        max_workers = min(8, max(2, len(files) + len(urls) + (2 if use_web else 0)))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            for f in files:
                file_tasks.append((f.filename, pool.submit(extract_file, f.filename, f.stream, max_ocr)))
            for u in urls:
                url_tasks.append((u, pool.submit(fetch_url, u)))
            if use_web and not cached_web_items:
                web_fut = pool.submit(gather_web_research, topic, level, goal, year, board)

            for fname, fut in file_tasks:
                try:
                    add_source(cid, "upload", fname, None, fut.result())
                except Exception as e:
                    print("file failed:", fname, e)

            for u, fut in url_tasks:
                try:
                    t, text = fut.result()
                    add_source(cid, "url", t, u, text)
                except Exception as e:
                    print("url failed:", u, e)

            web_items = cached_web_items
            if web_fut is not None:
                web_items = web_fut.result()
            if web_items:
                store_web_items(cid, web_items)

        if not q("SELECT 1 FROM chunks WHERE course_id=? LIMIT 1", (cid,)):
            raise ValueError("No material found. Upload a readable file or enable web research.")

        outline = build_outline(cid, topic, level, goal, year, board)
        q("UPDATE courses SET outline=? WHERE id=?", (json.dumps(outline), cid), commit=True)

        if use_web and web_items:
            _save_cached_research(
                topic,
                year,
                cache_level_key,
                web_items,
                outline if (not files and not urls and not goal) else cached_outline,
            )

        _prefetch_lesson_bg(cid, 0, 0)
    except Exception as e:
        _purge_course(cid)
        return jsonify(error=str(e)), 500
    return jsonify(id=cid, cached=False)


@app.route("/api/courses/<int:cid>")
def get_course(cid):
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    if not c:
        return jsonify(error="not found"), 404
    today = datetime.date.today().isoformat()
    done = {(r["unit"], r["idx"]): r["best"] for r in
            q("SELECT unit, idx, best FROM lessons WHERE course_id=? AND completed=1", (cid,))}
    outline = json.loads(c["outline"])
    for ui, u in enumerate(outline["units"]):
        for li, l in enumerate(u["lessons"]):
            l["done"] = (ui, li) in done
            l["best"] = done.get((ui, li), 0)
    concepts = []
    due_count = 0
    for r in q("SELECT * FROM concepts WHERE course_id=? ORDER BY (correct*1.0/(correct+wrong+0.01))", (cid,)):
        due = r["due"]
        is_due = bool(due and due <= today)
        if is_due:
            due_count += 1
        concepts.append(dict(
            name=r["name"],
            correct=r["correct"],
            wrong=r["wrong"],
            stage=r["stage"] or 0,
            due=due,
            is_due=is_due,
            mastery=round(100 * r["correct"] / max(1, r["correct"] + r["wrong"])),
        ))
    sources = [dict(id=s["id"], kind=s["kind"], title=s["title"], url=s["url"])
               for s in q("SELECT * FROM sources WHERE course_id=?", (cid,))]
    yr = c["year"] or "adult"
    bd = (c["board"] if "board" in c.keys() else None) or "general"
    return jsonify(
        id=cid,
        outline=outline,
        concepts=concepts,
        due_count=due_count,
        sources=sources,
        level=c["level"],
        year=yr,
        year_label=year_info(yr)[0],
        board=bd,
        board_label=board_info(bd)[0],
        share_code=c["share_code"],
    )


@app.route("/api/courses/<int:cid>", methods=["DELETE"])
def delete_course(cid):
    _purge_course(cid)
    return jsonify(ok=True)


@app.route("/api/courses/<int:cid>/sources", methods=["POST"])
def more_sources(cid):
    """Add more study material later (files, URLs) or refresh web research in parallel, and optionally rebuild the course path."""
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    if over_limit("source"):
        return too_many()
    cfg = current_plan_cfg()
    max_ocr = cfg["max_ocr_pages"]
    files = request.files.getlist("files")[:cfg["max_files"]]
    urls = [u.strip() for u in request.form.get("urls", "").splitlines() if u.strip()][:10]
    extra = request.form.get("research", "").strip()
    rebuild = request.form.get("rebuild", "false") == "true"

    n = 0
    file_tasks, url_tasks, web_fut = [], [], None
    with ThreadPoolExecutor(max_workers=min(8, max(2, len(files) + len(urls) + (1 if extra else 0)))) as pool:
        for f in files:
            file_tasks.append((f.filename, pool.submit(extract_file, f.filename, f.stream, max_ocr)))
        for u in urls:
            url_tasks.append((u, pool.submit(fetch_url, u)))
        if extra:
            web_fut = pool.submit(gather_web_research, f"{c['topic']} - {extra}", c["level"], "", c["year"] or "adult", (c["board"] if "board" in c.keys() else "general") or "general")

        for fname, fut in file_tasks:
            try:
                n += bool(add_source(cid, "upload", fname, None, fut.result()))
            except Exception as e:
                print("file failed:", fname, e)
        for u, fut in url_tasks:
            try:
                t, text = fut.result()
                n += bool(add_source(cid, "url", t, u, text))
            except Exception as e:
                print("url failed:", u, e)
        if web_fut is not None:
            n += store_web_items(cid, web_fut.result())

    rebuilt = False
    if n > 0:
        if rebuild:
            try:
                outline = build_outline(cid, c["topic"], c["level"], c["goal"], c["year"] or "adult", (c["board"] if "board" in c.keys() else "general") or "general")
                q("DELETE FROM lessons WHERE course_id=?", (cid,), commit=True)
                q("DELETE FROM flashcards WHERE course_id=?", (cid,), commit=True)
                q("DELETE FROM videos WHERE course_id=?", (cid,), commit=True)
                q("UPDATE courses SET outline=? WHERE id=?", (json.dumps(outline), cid), commit=True)
                _prefetch_lesson_bg(cid, 0, 0)
                rebuilt = True
            except Exception as e:
                return jsonify(error=f"Added {n} source(s), but rebuilding the course path failed: {e}"), 500
        else:
            q("DELETE FROM lessons WHERE course_id=? AND completed=0", (cid,), commit=True)
            outline = json.loads(c["outline"])
            done_set = {
                (r["unit"], r["idx"])
                for r in q("SELECT unit, idx FROM lessons WHERE course_id=? AND completed=1", (cid,))
            }
            for ui, u in enumerate(outline.get("units") or []):
                for li, _ in enumerate(u.get("lessons") or []):
                    if (ui, li) not in done_set:
                        _prefetch_lesson_bg(cid, ui, li)
                        break
                else:
                    continue
                break

    return jsonify(added=n, rebuilt=rebuilt)


@app.route("/api/courses/<int:cid>/lesson/<int:unit>/<int:idx>")
def get_lesson(cid, unit, idx):
    row = q("SELECT content FROM lessons WHERE course_id=? AND unit=? AND idx=?", (cid, unit, idx), one=True)
    has_cached = bool(row and row["content"] and row["content"] != "{}")
    if not has_cached and over_limit("lesson"):
        return too_many()
    try:
        data = json.loads(row["content"]) if has_cached else gen_lesson(cid, unit, idx)
        c = q("SELECT outline FROM courses WHERE id=?", (cid,), one=True)
        if c:
            nxt = _next_lesson_coords(json.loads(c["outline"]), unit, idx)
            if nxt:
                _prefetch_lesson_bg(cid, nxt[0], nxt[1])
        sid, pub_ex = _prepare_client_session(cid, data.get("exercises") or [], exam=False)
        return jsonify(title=data.get("title", ""), cards=data.get("cards") or [], exercises=pub_ex, sid=sid)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/courses/<int:cid>/lesson/<int:unit>/<int:idx>/regenerate", methods=["POST"])
def regen_lesson(cid, unit, idx):
    if over_limit("lesson"):
        return too_many()
    try:
        data = gen_lesson(cid, unit, idx, force=True)
        sid, pub_ex = _prepare_client_session(cid, data.get("exercises") or [], exam=False)
        return jsonify(title=data.get("title", ""), cards=data.get("cards") or [], exercises=pub_ex, sid=sid)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/courses/<int:cid>/result", methods=["POST"])
def result(cid):
    """Record answers server-authoritatively using exercise_sessions sid (anti-cheat & anti-replay)."""
    d = request.json or {}
    today = datetime.date.today()
    conn = get_db()
    best_fn = "GREATEST" if IS_PG else "MAX"
    sr_days = (1, 3, 7, 14, 30)

    sid = str(d.get("sid") or "").strip()
    verified_results = None
    verified_score = None
    verified_xp = None

    if sid:
        srow = conn.execute(
            _sql("SELECT data FROM exercise_sessions WHERE sid=? AND course_id=? AND uid=?"),
            (sid, cid, g.uid),
        ).fetchone()
        if not srow:
            return jsonify(error="Session already submitted or expired."), 409
        sess = json.loads(srow["data"])
        exercises = sess.get("exercises") or []
        saved = sess.get("answers") or {}
        verified_results = []
        correct_first = 0
        retry_hits = 0
        for i, ex in enumerate(exercises):
            rec = saved.get(str(i)) or {}
            ok = bool(rec.get("ok"))
            verified_results.append({"concept": ex.get("concept") or "general", "correct": ok})
            if ok:
                correct_first += 1
            elif rec.get("retry_ok"):
                retry_hits += 1
        verified_score = round(100 * correct_first / max(1, len(exercises)))
        verified_xp = correct_first * 10 + retry_hits * 5 + 10
        # Consume session atomically so it can never be replayed for infinite XP
        conn.execute(_sql("DELETE FROM exercise_sessions WHERE sid=?"), (sid,))

    res_items = verified_results if verified_results is not None else (d.get("results") or [])[:30]
    for r in res_items:
        name = str(r.get("concept") or "general")[:80]
        ok = bool(r.get("correct"))
        cur_row = conn.execute(
            _sql("SELECT stage FROM concepts WHERE course_id=? AND name=?"),
            (cid, name),
        ).fetchone()
        cur_stage = (cur_row["stage"] or 0) if cur_row else 0
        next_stage = min(cur_stage + 1, 5) if ok else 0
        wait_days = sr_days[min(next_stage, len(sr_days) - 1)] if ok else 1
        next_due = (today + datetime.timedelta(days=wait_days)).isoformat()
        col = "correct" if ok else "wrong"
        conn.execute(
            _sql(
                f"INSERT INTO concepts(course_id,name,{col},last,stage,due) VALUES (?,?,1,?,?,?) "
                f"ON CONFLICT(course_id,name) DO UPDATE SET {col}=concepts.{col}+1, "
                f"last=excluded.last, stage=excluded.stage, due=excluded.due"
            ),
            (cid, name, today.isoformat(), next_stage, next_due),
        )

    earned_xp = verified_xp if verified_xp is not None else max(0, min(int(d.get("xp", 0)), 100))
    if d.get("kind") == "lesson":
        pct = verified_score if verified_score is not None else max(0, min(int(d.get("score", 0)), 100))
        prev = conn.execute(
            _sql("SELECT best FROM lessons WHERE course_id=? AND unit=? AND idx=?"),
            (cid, d["unit"], d["idx"]),
        ).fetchone()
        if verified_xp is not None and prev and (prev["best"] or 0) > 0 and pct > (prev["best"] or 0):
            earned_xp += 20
        conn.execute(
            _sql("INSERT INTO lessons(course_id,unit,idx,content) VALUES (?,?,?,'{}') ON CONFLICT DO NOTHING"),
            (cid, d["unit"], d["idx"]),
        )
        conn.execute(
            _sql(f"UPDATE lessons SET completed=1, best={best_fn}(best, ?) WHERE course_id=? AND unit=? AND idx=?"),
            (pct, cid, d["unit"], d["idx"]),
        )

    s = conn.execute(_sql("SELECT * FROM users WHERE uid=?"), (g.uid,)).fetchone()
    streak = s["streak"]
    if s["last_day"] != today.isoformat():
        yday = (today - datetime.timedelta(days=1)).isoformat()
        streak = streak + 1 if s["last_day"] == yday else 1
    conn.execute(
        _sql("UPDATE users SET xp=xp+?, streak=?, last_day=? WHERE uid=?"),
        (max(0, min(earned_xp, 300)), streak, today.isoformat(), g.uid),
    )
    conn.commit()
    return jsonify(ok=True, streak=streak, xp=earned_xp, score=verified_score)


@app.route("/api/courses/<int:cid>/quiz", methods=["POST"])
def quiz(cid):
    """Adaptive mastery quiz: targets weak concepts first, fresh questions every time."""
    exam_mode = bool((request.json or {}).get("exam"))
    if exam_mode and not current_plan_cfg()["exam_mode"]:
        return upgrade_required("Timed Exam Mode is a LearnIt Pro feature. Upgrade to practice under real exam conditions!", "exam_mode")
    if over_limit("quiz"):
        return too_many()
    n = max(3, min(20, int(request.json.get("n", 10))))
    focus = request.json.get("focus", "").strip()
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    year_label, year_guide, _, _, _ = year_info(c["year"])
    outline = json.loads(c["outline"])
    weak = [r["name"] for r in q(
        "SELECT name FROM concepts WHERE course_id=? AND wrong>0 ORDER BY (correct*1.0/(correct+wrong)) LIMIT 6", (cid,))]
    lesson_titles = [l["title"] for u in outline["units"] for l in u["lessons"]]
    query = focus or " ".join(weak) or " ".join(lesson_titles[:6])
    chunks = retrieve(cid, f"{c['topic']} {query}", k=7)
    try:
        board_label, board_guide = board_info(c["board"] if "board" in c.keys() else "general")
        data = ask_json(
            "You are an exam writer creating a mastery quiz. Base every question on the material provided, "
            "and strictly match the reading level, curriculum board, and difficulty to the learner's school year.",
            f"Course: {outline['title']}\nSchool year: {year_label} | Curriculum/Board: {board_label}\n"
            f"Depth guidelines: {year_guide} {board_guide}\n"
            f"Skill level: {c['level']}\n"
            f"Weak concepts to emphasise (about half the questions): {weak or 'none yet - cover broadly'}\n"
            f"Focus request: {focus or 'none'}\nTopics covered: {', '.join(lesson_titles)}\n\n"
            f"Material:\n{context_block(chunks)}\n\n"
            f'Return JSON {{"exercises":[...]}} with {n} questions of rising difficulty appropriate for {year_label}, mixing types. '
            f"Include at least two simple scenario/reasoning questions suited to this age group.\n{EXERCISE_SPEC}",
            max_tokens=4500,
        )
        valid_ex = _validate_exercises(data.get("exercises"), chunks)
        sid, pub_ex = _prepare_client_session(cid, valid_ex, exam=exam_mode)
        return jsonify(exercises=pub_ex, sid=sid)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/courses/<int:cid>/chat", methods=["POST"])
def chat(cid):
    d = request.json
    if over_limit("chat"):
        return too_many()
    history = [{"role": m["role"], "content": str(m["content"])[:2000]}
               for m in d.get("messages", [])[-12:] if m.get("role") in ("user", "assistant")]
    while history and history[0]["role"] != "user":
        history.pop(0)
    if not history or history[-1]["role"] != "user":
        return jsonify(error="Send a message first."), 400
    use_web = bool(d.get("web"))
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    year_label, year_guide, _, _, _ = year_info(c["year"])
    chunks = retrieve(cid, history[-1]["content"] + " " + c["topic"], k=5)
    weak = [r["name"] for r in q(
        "SELECT name FROM concepts WHERE course_id=? AND wrong>0 ORDER BY wrong DESC LIMIT 5", (cid,))]
    board_label, board_guide = board_info(c["board"] if "board" in c.keys() else "general")
    system = (
        f"You are a friendly, Socratic tutor helping a learner in {year_label} ({board_label}, {c['level']} level) master '{c['topic']}'.\n"
        f"Depth & reading-level guidelines: {year_guide} {board_guide}\n"
        "Never overwhelm the learner with details above their school year.\n"
        "Ground answers in the study material below and cite it like [S1]. If the material doesn't cover "
        + ("the question, use web search and say so.\n" if use_web else "the question, say so, then answer cautiously from general knowledge.\n")
        + "Be concise. Explain with analogies and examples. After explaining, check understanding with ONE short "
        "follow-up question. If the learner is confused, simplify. Use markdown sparingly.\n"
        f"Concepts this learner struggles with: {weak or 'unknown yet'}.\n\nSTUDY MATERIAL:\n{context_block(chunks)}")
    try:
        text, cites = ask(system, messages=history, max_tokens=900, web=use_web)
        refs = [dict(n=i + 1, title=ch["title"]) for i, ch in enumerate(chunks)]
        return jsonify(reply=text, refs=refs, web=[dict(title=t, url=u) for t, u in cites])
    except Exception as e:
        return jsonify(error=str(e)), 500




@app.route("/api/courses/<int:cid>/revise", methods=["POST"])
def revise(cid):
    """Spaced-repetition daily revision targeting concepts due today."""
    today = datetime.date.today().isoformat()
    due_rows = q(
        "SELECT name FROM concepts WHERE course_id=? AND due IS NOT NULL AND due <= ? "
        "ORDER BY stage ASC, due ASC LIMIT 8",
        (cid, today),
    )
    if not due_rows:
        return jsonify(empty=True, exercises=[])
    if over_limit("quiz"):
        return too_many()
    due_names = [r["name"] for r in due_rows]
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    year_label, year_guide, _, _, _ = year_info(c["year"])
    outline = json.loads(c["outline"])
    chunks = retrieve(cid, f"{c['topic']} {' '.join(due_names)}", k=7)
    n = max(4, min(10, len(due_names) * 2))
    try:
        data = ask_json(
            "You are a warm tutor writing a quick spaced-repetition revision session. "
            "Base every question on the material provided and match the learner's school year.",
            f"Course: {outline['title']}\nSchool year: {year_label}\nDepth guidelines: {year_guide}\n"
            f"Concepts due for review (focus on these exact concept tags): {', '.join(due_names)}\n\n"
            f"Material:\n{context_block(chunks)}\n\n"
            f'Return JSON {{"exercises":[...]}} with {n} varied review questions using the exact due concept names in each "concept" field.\n'
            f"{EXERCISE_SPEC}",
            max_tokens=4000,
        )
        valid_ex = _validate_exercises(data.get("exercises"), chunks)
        sid, pub_ex = _prepare_client_session(cid, valid_ex, exam=False)
        return jsonify(empty=False, exercises=pub_ex, sid=sid)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/courses/<int:cid>/report", methods=["POST"])
def report_question(cid):
    d = request.json or {}
    q(
        "INSERT INTO reports(course_id,uid,question,ref,reason,created) VALUES (?,?,?,?,?,?)",
        (
            cid,
            g.uid,
            str(d.get("question", ""))[:600],
            str(d.get("ref", ""))[:120],
            str(d.get("reason", "wrong or unclear"))[:300],
            datetime.datetime.utcnow().isoformat(),
        ),
        commit=True,
    )
    return jsonify(ok=True)


@app.route("/api/courses/<int:cid>/flashcards", methods=["GET", "POST"])
def course_flashcards(cid):
    """Get or generate cached flashcards + a 1-page cheat sheet for this course."""
    row = q("SELECT content FROM flashcards WHERE course_id=?", (cid,), one=True)
    if request.method == "GET":
        return jsonify(json.loads(row["content"]) if row else {"ready": False})
    force = bool((request.json or {}).get("force"))
    if row and not force:
        return jsonify(json.loads(row["content"]))
    if over_limit("quiz"):
        return too_many()
    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    year_label, year_guide, _, _, _ = year_info(c["year"])
    outline = json.loads(c["outline"])
    lesson_titles = [l["title"] for u in outline["units"] for l in u["lessons"]]
    chunks = retrieve(cid, f"{c['topic']} {' '.join(lesson_titles[:8])}", k=8)
    try:
        data = ask_json(
            "You are a concise teacher creating flashcards and a crisp 1-page revision cheat sheet. "
            "Ground everything in the provided material and match the learner's school year strictly.",
            f"Course: {outline['title']}\nSchool year: {year_label}\nDepth guidelines: {year_guide}\n"
            f"Topics: {', '.join(lesson_titles)}\n\nMaterial:\n{context_block(chunks)}\n\n"
            'Return JSON: {"cards":[{"front":str,"back":str,"tag":str}] (10-14 concise Q/A or term/definition flashcards), '
            '"cheatsheet":[{"heading":str,"bullets":[str,...]}] (3-5 crisp summary sections with 3-5 short bullets each)}. '
            "Use $...$ for math formulas where appropriate.",
            max_tokens=4000,
        )
        data["ready"] = True
        q(
            "INSERT INTO flashcards(course_id,content,updated) VALUES (?,?,?) "
            "ON CONFLICT(course_id) DO UPDATE SET content=excluded.content, updated=excluded.updated",
            (cid, json.dumps(data), datetime.datetime.utcnow().isoformat()),
            commit=True,
        )
        return jsonify(data)
    except Exception as e:
        return jsonify(error=str(e)), 500




TTS_SEMAPHORE = threading.Semaphore(int(os.getenv("MAX_CONCURRENT_TTS", 2)))
_tts_cache = OrderedDict()
_tts_cache_lock = threading.Lock()
MAX_TTS_CACHE = 64


def _synthesize_tts_mp3(text, voice):
    """Generate natural neural MP3 narration using edge-tts with concurrency cap & in-memory LRU cache."""
    cache_key = (voice, text)
    with _tts_cache_lock:
        hit = _tts_cache.get(cache_key)
        if hit is not None:
            _tts_cache.move_to_end(cache_key)
            return hit

    import edge_tts

    async def _run():
        comm = edge_tts.Communicate(text, voice)
        buf = bytearray()
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                buf.extend(chunk["data"])
        return bytes(buf)

    with TTS_SEMAPHORE:
        audio = asyncio.run(_run())

    if audio:
        with _tts_cache_lock:
            _tts_cache[cache_key] = audio
            _tts_cache.move_to_end(cache_key)
            while len(_tts_cache) > MAX_TTS_CACHE:
                _tts_cache.popitem(last=False)
    return audio


@app.route("/api/courses/<int:cid>/video", methods=["GET", "POST"])
def course_video(cid):
    """Get or generate a cached multi-scene Animated Explainer Video storyboard from course material."""
    row = q("SELECT content FROM videos WHERE course_id=?", (cid,), one=True)
    if request.method == "GET":
        data = json.loads(row["content"]) if row else {"ready": False}
        data["voices"] = TTS_VOICES
        data["default_voice"] = DEFAULT_TTS_VOICE
        return jsonify(data)

    body = request.json or {}
    force = bool(body.get("force"))
    focus = str(body.get("focus") or "").strip()[:160]
    if row and not force and not focus:
        data = json.loads(row["content"])
        data["voices"] = TTS_VOICES
        data["default_voice"] = DEFAULT_TTS_VOICE
        return jsonify(data)
    if over_limit("quiz"):
        return too_many()

    c = q("SELECT * FROM courses WHERE id=?", (cid,), one=True)
    year_label, year_guide, _, _, _ = year_info(c["year"])
    board_label, board_guide = board_info(c["board"] if "board" in c.keys() else "general")
    outline = json.loads(c["outline"])
    lesson_titles = [l["title"] for u in outline["units"] for l in u["lessons"]]
    query = focus or " ".join(lesson_titles[:8])
    chunks = retrieve(cid, f"{c['topic']} {query}", k=8)
    scene_count = 8 if is_pro() else 6

    try:
        data = ask_json(
            "You are an educational video director turning study notes into a crisp, engaging animated explainer video. "
            "Ground every fact in the provided study material, and strictly match the learner's school year and curriculum board.",
            f"Course: {outline['title']}\nSchool year: {year_label} | Board: {board_label}\n"
            f"Depth guidelines: {year_guide} {board_guide}\n"
            f"Focus request: {focus or 'full course overview'}\nTopics: {', '.join(lesson_titles)}\n\n"
            f"Material:\n{context_block(chunks)}\n\n"
            f"Create a {scene_count}-scene animated explainer video storyboard as JSON:\n"
            '{"title": str, "subtitle": str, "scenes": ['
            '{"layout": "title"|"bullets"|"diagram"|"formula"|"compare"|"summary", '
            '"badge": str (short uppercase tag, <= 24 chars), '
            '"heading": str (<= 52 chars), '
            '"subtitle": str (optional <= 85 chars), '
            '"bullets": [str, ...] (2-4 crisp points, <= 78 chars each, for title/bullets/summary), '
            '"diagram": {"inputs": [2-3 short labels], "core": str (short center process), "outputs": [2-3 short labels]} (required when layout=="diagram"), '
            '"formula": str (key equation or rule, <= 72 chars, when layout=="formula"), '
            '"tip": str (memorable exam tip or analogy, <= 95 chars), '
            '"compare": {"left_title": str, "left": [2-3 short points], "right_title": str, "right": [2-3 short points]} (required when layout=="compare"), '
            '"caption": str (1 clear subtitle sentence <= 95 chars shown at bottom), '
            '"narration": str (warm, clear spoken voiceover 20-35 words in plain spoken English with no markdown or symbols), '
            '"duration": number (6 to 10 seconds)'
            ']}\n'
            "Rules: Scene 1 MUST use layout 'title'. Include at least one 'diagram' scene and one 'formula' or 'compare' scene. "
            "Final scene MUST use layout 'summary'. Keep all on-screen text short and readable at 720p.",
            max_tokens=4500,
        )
        scenes = [s for s in (data.get("scenes") or []) if isinstance(s, dict) and s.get("heading")]
        if not scenes:
            raise ValueError("Could not generate video scenes. Try again.")
        data["scenes"] = scenes
        data["ready"] = True
        data["title"] = data.get("title") or outline["title"]
        data["subtitle"] = data.get("subtitle") or f"{year_label} · {c['level']}"
        if not focus:
            q(
                "INSERT INTO videos(course_id,content,updated) VALUES (?,?,?) "
                "ON CONFLICT(course_id) DO UPDATE SET content=excluded.content, updated=excluded.updated",
                (cid, json.dumps(data), datetime.datetime.utcnow().isoformat()),
                commit=True,
            )
        data["voices"] = TTS_VOICES
        data["default_voice"] = DEFAULT_TTS_VOICE
        return jsonify(data)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/courses/<int:cid>/tts", methods=["POST"])
def course_tts(cid):
    """Synthesize neural MP3 voiceover for an explainer video scene (rate-limited)."""
    if over_limit("tts"):
        return too_many()
    d = request.json or {}
    text = re.sub(r"\s+", " ", str(d.get("text") or "")).strip()[:700]
    if not text:
        return jsonify(error="No text to narrate."), 400
    voice = str(d.get("voice") or DEFAULT_TTS_VOICE).strip()
    if voice not in TTS_VOICES:
        voice = DEFAULT_TTS_VOICE
    try:
        audio_bytes = _synthesize_tts_mp3(text, voice)
        if not audio_bytes:
            raise RuntimeError("Empty audio returned")
        return Response(
            audio_bytes,
            mimetype="audio/mpeg",
            headers={"Cache-Control": "private, max-age=3600"},
        )
    except Exception as e:
        print("TTS failed:", e)
        return jsonify(error="Neural voice is temporarily unavailable; falling back to browser voice."), 503


@app.route("/api/courses/<int:cid>/share", methods=["POST"])
def share_course(cid):
    c = q("SELECT share_code FROM courses WHERE id=?", (cid,), one=True)
    code = c["share_code"]
    if not code:
        code = secrets.token_urlsafe(7).replace("-", "").replace("_", "")[:10]
        q("UPDATE courses SET share_code=? WHERE id=?", (code, cid), commit=True)
    url = request.url_root.rstrip("/") + "/#/share/" + code
    return jsonify(code=code, url=url)


@app.route("/api/share/<code>", methods=["GET"])
def get_shared_course(code):
    c = q("SELECT * FROM courses WHERE share_code=?", (code,), one=True)
    if not c:
        return jsonify(error="Shared course not found."), 404
    outline = json.loads(c["outline"])
    src_count = q("SELECT COUNT(*) AS n FROM sources WHERE course_id=?", (c["id"],), one=True)["n"]
    yr = c["year"] or "adult"
    return jsonify(
        code=code,
        topic=c["topic"],
        level=c["level"],
        year=yr,
        year_label=year_info(yr)[0],
        outline=outline,
        source_count=src_count,
    )


@app.route("/api/share/<code>/clone", methods=["POST"])
def clone_shared_course(code):
    src = q("SELECT * FROM courses WHERE share_code=?", (code,), one=True)
    if not src:
        return jsonify(error="Shared course not found."), 404
    max_courses = current_plan_cfg()["max_courses"]
    if q("SELECT COUNT(*) AS n FROM courses WHERE owner=?", (g.uid,), one=True)["n"] >= max_courses:
        if not is_pro():
            return upgrade_required(f"Free accounts can keep up to {max_courses} courses. Upgrade to LearnIt Pro for up to {MAX_COURSES_PRO} courses!", "max_courses")
        return jsonify(error=f"You can keep up to {max_courses} courses. Delete one to make room."), 400
    new_cid = q(
        "INSERT INTO courses(topic,level,year,board,goal,outline,created,owner) VALUES (?,?,?,?,?,?,?,?)",
        (src["topic"], src["level"], src["year"] or "adult", (src["board"] if "board" in src.keys() else "general") or "general", src["goal"], src["outline"],
         datetime.datetime.now().isoformat(), g.uid),
        returning_id=True,
    )
    sid_map = {}
    for s in q("SELECT * FROM sources WHERE course_id=?", (src["id"],)):
        new_sid = q(
            "INSERT INTO sources(course_id,kind,title,url) VALUES (?,?,?,?)",
            (new_cid, s["kind"], s["title"], s["url"]),
            returning_id=True,
        )
        sid_map[s["id"]] = new_sid
    chunks = q("SELECT source_id, text FROM chunks WHERE course_id=?", (src["id"],))
    conn = get_db()
    if IS_PG:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO chunks(course_id,source_id,text) VALUES (%s,%s,%s)",
                [(new_cid, sid_map.get(ch["source_id"], ch["source_id"]), ch["text"]) for ch in chunks],
            )
    else:
        cur = conn.cursor()
        for ch in chunks:
            nsid = sid_map.get(ch["source_id"], ch["source_id"])
            cur.execute("INSERT INTO chunks(course_id,source_id,text) VALUES (?,?,?)", (new_cid, nsid, ch["text"]))
            cur.execute("INSERT INTO chunks_fts(rowid,text,course_id,source_id) VALUES (?,?,?,?)",
                        (cur.lastrowid, ch["text"], new_cid, nsid))
    # Copy cached flashcards & lesson content (with completed=0, best=0) so cloned courses open instantly!
    fc = q("SELECT content FROM flashcards WHERE course_id=?", (src["id"],), one=True)
    if fc:
        conn.execute(
            _sql("INSERT INTO flashcards(course_id,content,updated) VALUES (?,?,?) ON CONFLICT DO NOTHING"),
            (new_cid, fc["content"], datetime.datetime.utcnow().isoformat()),
        )
    vd = q("SELECT content FROM videos WHERE course_id=?", (src["id"],), one=True)
    if vd:
        conn.execute(
            _sql("INSERT INTO videos(course_id,content,updated) VALUES (?,?,?) ON CONFLICT DO NOTHING"),
            (new_cid, vd["content"], datetime.datetime.utcnow().isoformat()),
        )
    for ls in q("SELECT unit, idx, content FROM lessons WHERE course_id=?", (src["id"],)):
        if ls["content"] and ls["content"] != "{}":
            conn.execute(
                _sql("INSERT INTO lessons(course_id,unit,idx,content,completed,best) VALUES (?,?,?,?,0,0) ON CONFLICT DO NOTHING"),
                (new_cid, ls["unit"], ls["idx"], ls["content"]),
            )
    conn.commit()
    return jsonify(id=new_cid)




@app.route("/api/courses/<int:cid>/check", methods=["POST"])
def check_answer(cid):
    """Cheat-proof server-side grading for a single exercise in an active session."""
    d = request.json or {}
    sid = str(d.get("sid") or "")
    try:
        qidx = int(d.get("qidx"))
    except Exception:
        return jsonify(error="Invalid question index."), 400
    row = q(
        "SELECT data FROM exercise_sessions WHERE sid=? AND course_id=? AND uid=?",
        (sid, cid, g.uid),
        one=True,
    )
    if not row:
        return jsonify(error="Session expired. Please restart this lesson or quiz."), 404
    sess = json.loads(row["data"])
    exercises = sess.get("exercises") or []
    if not (0 <= qidx < len(exercises)):
        return jsonify(error="Question not found."), 404
    ex = exercises[qidx]
    response = d.get("response")
    ok = _grade_exercise(ex, response)

    answers = sess.setdefault("answers", {})
    key = str(qidx)
    if sess.get("exam"):
        # Record answer without revealing correctness until exam ends
        answers[key] = {"response": response, "ok": ok}
        q("UPDATE exercise_sessions SET data=? WHERE sid=?", (json.dumps(sess), sid), commit=True)
        return jsonify(saved=True)

    # Track first-try and retry results authoritatively on the server for anti-cheat XP/scoring
    if key not in answers:
        answers[key] = {"ok": ok, "retry_ok": False}
    elif ok:
        answers[key]["retry_ok"] = True
    q("UPDATE exercise_sessions SET data=? WHERE sid=?", (json.dumps(sess), sid), commit=True)

    return jsonify(
        ok=ok,
        correct_text=_answer_text(ex),
        correct_value=ex.get("answer") if ex.get("type") in ("mcq", "tf") else None,
        explain=ex.get("explain", ""),
        source=ex.get("source"),
    )


@app.route("/api/courses/<int:cid>/exam-finish", methods=["POST"])
def exam_finish(cid):
    """Finalize a timed exam server-side and reveal score + missed questions."""
    d = request.json or {}
    sid = str(d.get("sid") or "")
    row = q(
        "SELECT data FROM exercise_sessions WHERE sid=? AND course_id=? AND uid=?",
        (sid, cid, g.uid),
        one=True,
    )
    if not row:
        return jsonify(error="Exam session expired."), 404
    sess = json.loads(row["data"])
    exercises = sess.get("exercises") or []
    saved = sess.get("answers") or {}
    results, missed = [], []
    correct_first = 0
    for i, ex in enumerate(exercises):
        rec = saved.get(str(i))
        ok = bool(rec and rec.get("ok"))
        results.append({"concept": ex.get("concept") or "general", "correct": ok})
        if ok:
            correct_first += 1
        else:
            missed.append({
                "q": ex["q"],
                "concept": ex.get("concept") or "general",
                "correct_text": _answer_text(ex),
                "explain": ex.get("explain", ""),
                "source": ex.get("source"),
            })
    score = round(100 * correct_first / max(1, len(exercises)))
    xp = correct_first * 10 + 10
    sess["exam_finished"] = True
    q("UPDATE exercise_sessions SET data=? WHERE sid=?", (json.dumps(sess), sid), commit=True)
    return jsonify(score=score, correct_first=correct_first, xp=xp, results=results, missed=missed)


@app.route("/api/admin/overview")
def admin_overview():
    if not is_admin():
        return jsonify(error="Forbidden"), 403
    today = datetime.date.today().isoformat()
    counts = {
        "users": q("SELECT COUNT(*) AS n FROM users", one=True)["n"],
        "accounts": q("SELECT COUNT(*) AS n FROM accounts", one=True)["n"],
        "courses": q("SELECT COUNT(*) AS n FROM courses", one=True)["n"],
        "lessons": q("SELECT COUNT(*) AS n FROM lessons", one=True)["n"],
        "open_reports": q("SELECT COUNT(*) AS n FROM reports WHERE COALESCE(resolved, 0)=0", one=True)["n"],
        "db": "postgres" if IS_PG else "sqlite",
        "model": MODEL,
    }
    usage_rows = q(
        "SELECT kind, SUM(n) AS total FROM usage WHERE day=? AND k NOT LIKE ? GROUP BY kind",
        (today, "ip:%"),
    )
    usage_today = {r["kind"]: int(r["total"] or 0) for r in usage_rows}
    reports = [
        dict(
            id=r["id"],
            course_id=r["course_id"],
            question=r["question"],
            ref=r["ref"],
            reason=r["reason"],
            created=r["created"],
        )
        for r in q(
            "SELECT * FROM reports WHERE COALESCE(resolved, 0)=0 ORDER BY id DESC LIMIT 50"
        )
    ]
    accounts_list = []
    pro_count = 0
    for a in q("SELECT email, name, plan, plan_until, created FROM accounts ORDER BY id DESC LIMIT 50"):
        p_name, p_until = _account_plan_active(a)
        if p_name == "pro":
            pro_count += 1
        accounts_list.append(dict(email=a["email"], name=a["name"], plan=p_name, plan_until=p_until))
    counts["pro_accounts"] = pro_count
    promos = [
        dict(code=p["code"], days=p["days"], max_uses=p["max_uses"], uses=p["uses"])
        for p in q("SELECT * FROM promo_codes ORDER BY created DESC LIMIT 30")
    ]
    return jsonify(counts=counts, usage_today=usage_today, reports=reports, accounts=accounts_list, promos=promos)


@app.route("/api/admin/reports/<int:rid>/resolve", methods=["POST"])
def admin_resolve_report(rid):
    if not is_admin():
        return jsonify(error="Forbidden"), 403
    q("UPDATE reports SET resolved=1 WHERE id=?", (rid,), commit=True)
    return jsonify(ok=True)




# ----------------------------------------------------------------------------- Premium / Billing (Stripe + Access Codes)
def _grant_pro_days(uid, days):
    """Extend or set an account's Pro plan. days <= 0 grants lifetime."""
    if days <= 0:
        q("UPDATE accounts SET plan='pro', plan_until='lifetime' WHERE uid=?", (uid,), commit=True)
        return "lifetime"
    row = q("SELECT plan, plan_until FROM accounts WHERE uid=?", (uid,), one=True)
    today = datetime.date.today()
    base = today
    if row and row["plan"] == "pro" and row["plan_until"] and row["plan_until"] != "lifetime":
        try:
            existing = datetime.date.fromisoformat(row["plan_until"])
            if existing > today:
                base = existing
        except Exception:
            pass
    new_until = (base + datetime.timedelta(days=int(days))).isoformat()
    q("UPDATE accounts SET plan='pro', plan_until=? WHERE uid=?", (new_until, uid), commit=True)
    return new_until


@app.route("/api/billing/status")
def billing_status():
    return jsonify(
        signed_in=bool(g.account),
        plan="pro" if is_pro() else "free",
        plan_until=(g.account or {}).get("plan_until"),
        has_stripe=bool((g.account or {}).get("has_stripe")),
        stripe_enabled=bool(STRIPE_SECRET_KEY and STRIPE_PRICE_ID),
        plans=PLANS,
    )


@app.route("/api/billing/redeem", methods=["POST"])
def billing_redeem():
    if not g.account:
        return jsonify(error="Please sign in or create an account before redeeming a Pro access code."), 401
    if over_limit("auth"):
        return too_many()
    code = str((request.json or {}).get("code", "")).strip().upper()
    if not code or len(code) > 40:
        return jsonify(error="Enter a valid Pro access code."), 400
    conn = get_db()
    cur = conn.execute(
        _sql("UPDATE promo_codes SET uses=uses+1 WHERE code=? AND COALESCE(uses,0) < COALESCE(max_uses,1)"),
        (code,),
    )
    if cur.rowcount != 1:
        conn.rollback()
        return jsonify(error="That access code is invalid or has already been used."), 404
    promo = conn.execute(_sql("SELECT days FROM promo_codes WHERE code=?"), (code,)).fetchone()
    conn.commit()
    until = _grant_pro_days(g.uid, int(promo["days"] or 30))
    return jsonify(ok=True, plan="pro", plan_until=until)


@app.route("/api/billing/checkout", methods=["POST"])
def billing_checkout():
    if not g.account:
        return jsonify(error="Sign in or create an account first to upgrade to LearnIt Pro."), 401
    if not (STRIPE_SECRET_KEY and STRIPE_PRICE_ID):
        return jsonify(error="Online Stripe checkout is not enabled on this server yet. Redeem a Pro access code below or contact the site admin."), 503
    try:
        import stripe
        stripe.api_key = STRIPE_SECRET_KEY
        acct = q("SELECT email, stripe_customer_id FROM accounts WHERE uid=?", (g.uid,), one=True)
        base_url = request.url_root.rstrip("/")
        params = dict(
            mode="subscription",
            line_items=[{"price": STRIPE_PRICE_ID, "quantity": 1}],
            success_url=base_url + "/#/billing/success",
            cancel_url=base_url + "/#/pricing",
            client_reference_id=g.uid,
            metadata={"uid": g.uid, "email": acct["email"]},
            allow_promotion_codes=True,
        )
        if acct["stripe_customer_id"]:
            params["customer"] = acct["stripe_customer_id"]
        else:
            params["customer_email"] = acct["email"]
        session = stripe.checkout.Session.create(**params)
        return jsonify(url=session.url)
    except Exception as e:
        return jsonify(error=f"Could not start checkout: {e}"), 500


@app.route("/api/billing/portal", methods=["POST"])
def billing_portal():
    if not g.account:
        return jsonify(error="Sign in first."), 401
    if not STRIPE_SECRET_KEY:
        return jsonify(error="Stripe billing portal is not configured."), 503
    acct = q("SELECT stripe_customer_id FROM accounts WHERE uid=?", (g.uid,), one=True)
    if not acct or not acct["stripe_customer_id"]:
        return jsonify(error="No Stripe subscription is linked to this account."), 400
    try:
        import stripe
        stripe.api_key = STRIPE_SECRET_KEY
        portal = stripe.billing_portal.Session.create(
            customer=acct["stripe_customer_id"],
            return_url=request.url_root.rstrip("/") + "/#/pricing",
        )
        return jsonify(url=portal.url)
    except Exception as e:
        return jsonify(error=str(e)), 500


@app.route("/api/billing/webhook", methods=["POST"])
def billing_webhook():
    """Verified, idempotent Stripe webhook — single source of truth for Pro subscriptions."""
    if not (STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET):
        return jsonify(error="Webhook not configured"), 503
    import stripe
    stripe.api_key = STRIPE_SECRET_KEY
    payload = request.get_data()
    sig = request.headers.get("Stripe-Signature", "")
    try:
        event = stripe.Webhook.construct_event(payload, sig, STRIPE_WEBHOOK_SECRET)
    except Exception:
        return jsonify(error="Invalid signature"), 400

    eid = event.get("id")
    if eid and q("SELECT 1 FROM stripe_events WHERE id=?", (eid,), one=True):
        return jsonify(ok=True, duplicate=True)
    if eid:
        q("INSERT INTO stripe_events(id,created) VALUES (?,?) ON CONFLICT DO NOTHING",
          (eid, datetime.datetime.utcnow().isoformat()), commit=True)

    etype = event.get("type")
    obj = event.get("data", {}).get("object", {})

    if etype == "checkout.session.completed":
        uid = obj.get("client_reference_id") or (obj.get("metadata") or {}).get("uid")
        cust_id = obj.get("customer")
        sub_id = obj.get("subscription")
        if uid:
            until = (datetime.date.today() + datetime.timedelta(days=35)).isoformat()
            q(
                "UPDATE accounts SET plan='pro', plan_until=?, stripe_customer_id=COALESCE(?, stripe_customer_id), "
                "stripe_sub_id=COALESCE(?, stripe_sub_id) WHERE uid=?",
                (until, cust_id, sub_id, uid),
                commit=True,
            )
    elif etype in ("customer.subscription.updated", "customer.subscription.created"):
        cust_id = obj.get("customer")
        status = obj.get("status")
        period_end = obj.get("current_period_end")
        if cust_id:
            if status in ("active", "trialing"):
                until = (
                    datetime.datetime.utcfromtimestamp(int(period_end)).date().isoformat()
                    if period_end
                    else (datetime.date.today() + datetime.timedelta(days=35)).isoformat()
                )
                q("UPDATE accounts SET plan='pro', plan_until=?, stripe_sub_id=? WHERE stripe_customer_id=?",
                  (until, obj.get("id"), cust_id), commit=True)
            elif status in ("canceled", "unpaid", "incomplete_expired"):
                q("UPDATE accounts SET plan='free', plan_until=NULL WHERE stripe_customer_id=?",
                  (cust_id,), commit=True)
    elif etype == "customer.subscription.deleted":
        cust_id = obj.get("customer")
        if cust_id:
            q("UPDATE accounts SET plan='free', plan_until=NULL WHERE stripe_customer_id=?",
              (cust_id,), commit=True)
    elif etype == "invoice.paid":
        cust_id = obj.get("customer")
        if cust_id:
            until = (datetime.date.today() + datetime.timedelta(days=35)).isoformat()
            q("UPDATE accounts SET plan='pro', plan_until=? WHERE stripe_customer_id=?",
              (until, cust_id), commit=True)

    return jsonify(ok=True)


@app.route("/api/admin/plan", methods=["POST"])
def admin_set_plan():
    if not is_admin():
        return jsonify(error="Forbidden"), 403
    d = request.json or {}
    email = str(d.get("email", "")).strip().lower()
    plan = str(d.get("plan", "pro")).strip().lower()
    days = int(d.get("days", 30))
    acct = q("SELECT uid, email FROM accounts WHERE email=?", (email,), one=True)
    if not acct:
        return jsonify(error="No registered account found with that email."), 404
    if plan == "free":
        q("UPDATE accounts SET plan='free', plan_until=NULL WHERE uid=?", (acct["uid"],), commit=True)
        return jsonify(ok=True, email=email, plan="free", plan_until=None)
    until = _grant_pro_days(acct["uid"], days)
    return jsonify(ok=True, email=email, plan="pro", plan_until=until)


@app.route("/api/admin/promos", methods=["POST"])
def admin_create_promo():
    if not is_admin():
        return jsonify(error="Forbidden"), 403
    d = request.json or {}
    code = re.sub(r"[^A-Z0-9-]", "", str(d.get("code", "")).strip().upper())[:32]
    if not code:
        code = "PRO-" + secrets.token_hex(4).upper()
    days = max(0, min(3650, int(d.get("days", 30))))
    max_uses = max(1, min(1000, int(d.get("max_uses", 1))))
    q(
        "INSERT INTO promo_codes(code,days,max_uses,uses,created) VALUES (?,?,?,0,?) "
        "ON CONFLICT(code) DO UPDATE SET days=excluded.days, max_uses=excluded.max_uses",
        (code, days, max_uses, datetime.datetime.utcnow().isoformat()),
        commit=True,
    )
    return jsonify(ok=True, code=code, days=days, max_uses=max_uses)


if __name__ == "__main__":
    if not os.getenv("GEMINI_API_KEY"):
        print("Set GEMINI_API_KEY first (see .env.example).")
    app.run(host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", 5000)), debug=False, threaded=True)
