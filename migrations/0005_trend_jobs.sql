-- 爆款拆解 TrendLab（S3）：一键出片任务
-- 出图 + 装配在本地渲染机上跑（十几分钟），Worker 只落一条任务记录用于轮询与回写。
-- 任务按 profile_id 隔离：同一浏览器身份（clip_profile cookie）只看得到自己的出片记录。
-- 与限流计数、剪辑词表、S1 拆解表、S2 爆款流共用同一个 D1（RATE_LIMIT_DB）。
--
-- Apply with:
--   pnpm exec cf d1 migrations apply "$STARTER_RATE_LIMIT_DB_ID" --dir migrations --table starter_migrations

CREATE TABLE IF NOT EXISTS starter_trend_jobs (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  analysis_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  -- 渲染机侧的 jobId（POST /produce 返回的那个），用于回查实时状态与取产物
  job_id TEXT NOT NULL,
  -- 'running' | 'completed' | 'failed'
  status TEXT NOT NULL,
  error TEXT,
  -- {"progress": "出图 3/12", "result": { ...渲染机产物 }}
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_starter_trend_jobs_profile_created
  ON starter_trend_jobs (profile_id, created_at DESC);
