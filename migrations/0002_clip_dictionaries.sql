-- 一键剪辑 · 用户节拍词表（M6）
-- 每个浏览器身份（clip_profile cookie）一条记录：选了哪个题材 + 自定义钩子词。
-- 与限流计数共用同一个 D1（项目目前唯一的 D1 绑定），但表是分开的。
--
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_migrations

CREATE TABLE IF NOT EXISTS starter_clip_dictionaries (
  owner_key TEXT NOT NULL PRIMARY KEY,
  genre_id TEXT NOT NULL DEFAULT 'general',
  custom_beats TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_clip_dictionaries_updated
  ON starter_clip_dictionaries (updated_at);
