-- 爆款拆解：出片用量与拆解用量分列统计。
-- 拆解便宜，出图贵；299 档拆解仍是 500 条/月，出片单独封顶，避免云端用满必亏。
--
-- 不要改已经落地的 0003：新库先按 0003 建表，再由本迁移补列。
-- 本地若 ensureSchema() 已经补过 produce_count，这条 ALTER 会报 duplicate column；
-- 那种库以运行时补列为准，不必重放 0003。
--
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_migrations

ALTER TABLE starter_trend_usage ADD COLUMN produce_count INTEGER NOT NULL DEFAULT 0;
