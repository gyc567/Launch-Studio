-- 爆款拆解 TrendLab（S1）：拆解历史、商品卡（FABE）与月度拆解用量
-- 每个浏览器身份（clip_profile cookie，与一键剪辑共用）按 profile_id 归档。
-- 与限流计数、剪辑词表共用同一个 D1（RATE_LIMIT_DB），表分开。
--
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_migrations

CREATE TABLE IF NOT EXISTS starter_trend_analyses (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  -- 'completed' | 'failed'
  status TEXT NOT NULL,
  analysis_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_trend_analyses_profile_created
  ON starter_trend_analyses (profile_id, created_at DESC);

CREATE TABLE IF NOT EXISTS starter_trend_products (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  name TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT '',
  feature TEXT NOT NULL DEFAULT '',
  advantage TEXT NOT NULL DEFAULT '',
  benefit TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  price_anchor TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_trend_products_profile_created
  ON starter_trend_products (profile_id, created_at DESC);

CREATE TABLE IF NOT EXISTS starter_trend_usage (
  profile_id TEXT NOT NULL,
  -- 'YYYY-MM'（UTC）
  month TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, month)
);
