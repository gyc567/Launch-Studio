-- 人工开通的订阅（人工收款模式）记录表。
--
-- 场景：没有接支付通道时，用户微信/支付宝转账给你，你用
-- `scripts/grant_subscription.mjs` 给他开一个月的订阅。
--
-- commerce 的订阅本质是 `starter_orders` 里的一行（kind='subscription',
-- status='paid', subscription_status='active'）。但 commerce 自己不会过期它
-- （过期靠支付通道的 webhook 事件驱动），所以这里单独记一条到期时间，
-- 由脚本的 --expire 模式定期把过期的订阅置为 ended。
--
-- 与 commerce 的表互不干扰：这张表只放「谁在什么时候给谁开了多久」。

CREATE TABLE IF NOT EXISTS starter_manual_grants (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  buyer_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  order_id TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  note TEXT,
  created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS starter_manual_grants_account_idx
  ON starter_manual_grants(account_id, expires_at DESC);

CREATE INDEX IF NOT EXISTS starter_manual_grants_expiry_idx
  ON starter_manual_grants(expires_at);
