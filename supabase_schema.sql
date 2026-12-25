-- LearnIt v13 schema for PostgreSQL (Neon Free or Supabase)
-- app.py creates and migrates all tables automatically on startup when DATABASE_URL is set.

CREATE TABLE IF NOT EXISTS courses(
  id SERIAL PRIMARY KEY,
  topic TEXT,
  level TEXT,
  year TEXT DEFAULT 'adult',
  board TEXT DEFAULT 'general',
  goal TEXT,
  outline TEXT,
  created TEXT,
  owner TEXT,
  share_code TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS sources(
  id SERIAL PRIMARY KEY,
  course_id INT,
  kind TEXT,
  title TEXT,
  url TEXT
);

CREATE TABLE IF NOT EXISTS chunks(
  id SERIAL PRIMARY KEY,
  course_id INT,
  source_id INT,
  text TEXT,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(text, ''))) STORED
);

CREATE TABLE IF NOT EXISTS lessons(
  course_id INT,
  unit INT,
  idx INT,
  content TEXT,
  completed INT DEFAULT 0,
  best INT DEFAULT 0,
  PRIMARY KEY(course_id, unit, idx)
);

CREATE TABLE IF NOT EXISTS concepts(
  course_id INT,
  name TEXT,
  correct INT DEFAULT 0,
  wrong INT DEFAULT 0,
  last TEXT,
  stage INT DEFAULT 0,
  due TEXT,
  PRIMARY KEY(course_id, name)
);

CREATE TABLE IF NOT EXISTS flashcards(
  course_id INT PRIMARY KEY,
  content TEXT,
  updated TEXT
);

CREATE TABLE IF NOT EXISTS videos(
  course_id INT PRIMARY KEY,
  content TEXT,
  updated TEXT
);

CREATE TABLE IF NOT EXISTS reports(
  id SERIAL PRIMARY KEY,
  course_id INT,
  uid TEXT,
  question TEXT,
  ref TEXT,
  reason TEXT,
  created TEXT,
  resolved INT DEFAULT 0
);

CREATE TABLE IF NOT EXISTS exercise_sessions(
  sid TEXT PRIMARY KEY,
  course_id INT,
  uid TEXT,
  data TEXT,
  created TEXT
);

CREATE TABLE IF NOT EXISTS stats(
  id INT PRIMARY KEY CHECK (id = 1),
  xp INT DEFAULT 0,
  streak INT DEFAULT 0,
  last_day TEXT
);
INSERT INTO stats(id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS users(
  uid TEXT PRIMARY KEY,
  xp INT DEFAULT 0,
  streak INT DEFAULT 0,
  last_day TEXT
);

CREATE TABLE IF NOT EXISTS usage(
  k TEXT,
  day TEXT,
  kind TEXT,
  n INT DEFAULT 0,
  PRIMARY KEY(k, day, kind)
);

CREATE TABLE IF NOT EXISTS research_cache(
  topic_key TEXT,
  year TEXT,
  level TEXT,
  sources_json TEXT,
  outline_json TEXT,
  updated TEXT,
  PRIMARY KEY(topic_key, year, level)
);

CREATE TABLE IF NOT EXISTS accounts(
  id SERIAL PRIMARY KEY,
  uid TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '',
  pw_hash TEXT NOT NULL,
  created TEXT,
  plan TEXT DEFAULT 'free',
  plan_until TEXT,
  stripe_customer_id TEXT,
  stripe_sub_id TEXT
);

CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  created TEXT,
  expires TEXT
);

CREATE TABLE IF NOT EXISTS reset_tokens(
  token TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  email TEXT NOT NULL,
  expires TEXT
);

CREATE TABLE IF NOT EXISTS promo_codes(
  code TEXT PRIMARY KEY,
  days INT DEFAULT 30,
  max_uses INT DEFAULT 1,
  uses INT DEFAULT 0,
  created TEXT
);

CREATE TABLE IF NOT EXISTS stripe_events(
  id TEXT PRIMARY KEY,
  created TEXT
);

CREATE INDEX IF NOT EXISTS idx_courses_owner ON courses(owner);
CREATE INDEX IF NOT EXISTS idx_courses_share ON courses(share_code);
CREATE INDEX IF NOT EXISTS idx_sources_course ON sources(course_id);
CREATE INDEX IF NOT EXISTS idx_chunks_course ON chunks(course_id);
CREATE INDEX IF NOT EXISTS idx_chunks_tsv ON chunks USING GIN(tsv);
CREATE INDEX IF NOT EXISTS idx_lessons_course ON lessons(course_id);
CREATE INDEX IF NOT EXISTS idx_concepts_course ON concepts(course_id);
CREATE INDEX IF NOT EXISTS idx_sessions_uid ON sessions(uid);
CREATE INDEX IF NOT EXISTS idx_ex_sessions_course ON exercise_sessions(course_id);
