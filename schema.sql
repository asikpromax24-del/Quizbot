-- @quiz_bdbot Cloudflare D1 (SQLite) Schema
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS topics (
    slug TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    icon TEXT NOT NULL,
    name_bn TEXT NOT NULL,
    name_en TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    topic_slug TEXT NOT NULL,
    subtopic TEXT NOT NULL,
    difficulty TEXT NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
    correct_option_id TEXT NOT NULL CHECK (correct_option_id IN ('A', 'B', 'C', 'D')),
    question_hash TEXT NOT NULL UNIQUE,
    is_time_sensitive INTEGER NOT NULL DEFAULT 0,
    valid_until TEXT,
    status TEXT NOT NULL DEFAULT 'approved',
    version INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (topic_slug) REFERENCES topics(slug)
);

CREATE TABLE IF NOT EXISTS question_translations (
    question_id TEXT NOT NULL,
    lang TEXT NOT NULL CHECK (lang IN ('bn', 'en')),
    question TEXT NOT NULL,
    option_a TEXT NOT NULL,
    option_b TEXT NOT NULL,
    option_c TEXT NOT NULL,
    option_d TEXT NOT NULL,
    hint TEXT NOT NULL,
    explanation TEXT NOT NULL,
    PRIMARY KEY (question_id, lang),
    FOREIGN KEY (question_id) REFERENCES questions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS users (
    telegram_id INTEGER PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    lang TEXT NOT NULL DEFAULT 'bn' CHECK (lang IN ('bn', 'en')),
    timer_seconds INTEGER NOT NULL DEFAULT 35 CHECK (timer_seconds IN (25, 35, 45, 50, 60)),
    xp INTEGER NOT NULL DEFAULT 0,
    total_correct INTEGER NOT NULL DEFAULT 0,
    total_answered INTEGER NOT NULL DEFAULT 0,
    streak INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS question_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id INTEGER NOT NULL,
    question_id TEXT NOT NULL,
    reason TEXT DEFAULT 'reported_by_user',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_questions_topic_diff ON questions(topic_slug, difficulty);
CREATE INDEX IF NOT EXISTS idx_users_xp ON users(xp DESC);
