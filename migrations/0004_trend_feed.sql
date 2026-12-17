-- 爆款拆解 TrendLab（S2）：每日爆款流与种子账号
-- 公共热榜（source_type = 'hotlist'，profile_id 为 NULL）全站共享读；
-- 种子账号作品（source_type = 'seed'，profile_id 为采集者）仅归属当前 profile 可读。
-- 与限流计数、剪辑词表、S1 拆解表共用同一个 D1（RATE_LIMIT_DB）。
--
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_migrations

CREATE TABLE IF NOT EXISTS starter_trend_feed (
  id TEXT PRIMARY KEY,
  -- 'hotlist' | 'seed'
  source_type TEXT NOT NULL,
  profile_id TEXT,
  account_id TEXT,
  platform TEXT NOT NULL DEFAULT 'douyin',
  title TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  pic TEXT,
  hot_value INTEGER,
  author TEXT,
  published_at TEXT,
  -- 'AI剧情' | '带货' | '短剧' | '其他'
  category TEXT NOT NULL DEFAULT '其他',
  is_ai_drama INTEGER NOT NULL DEFAULT 0,
  is_commerce INTEGER NOT NULL DEFAULT 0,
  is_short_drama INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  collected_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_trend_feed_scope_collected
  ON starter_trend_feed (source_type, profile_id, collected_at DESC);

CREATE TABLE IF NOT EXISTS starter_trend_accounts (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  homepage_url TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (profile_id, homepage_url)
);

CREATE INDEX IF NOT EXISTS idx_starter_trend_accounts_profile_created
  ON starter_trend_accounts (profile_id, created_at DESC);
