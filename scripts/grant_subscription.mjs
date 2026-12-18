#!/usr/bin/env node
/**
 * 人工收款模式下的管理员工具：给用户开通 / 到期回收订阅。
 *
 * 为什么需要它：没有支付通道时（还没拿到商户资质），用户转账给你，
 * 你需要一条命令给他开一个月的订阅。commerce 自己的订阅是「支付通道的
 * webhook 事件」驱动的，人工开通必须自己写一行订单，并自己管到期。
 *
 * 用法：
 *   node scripts/grant_subscription.mjs --email user@example.com --plan pro --days 30
 *   node scripts/grant_subscription.mjs --list
 *   node scripts/grant_subscription.mjs --expire
 *
 * 需要的环境变量（都在 Cloudflare Dashboard / 部署环境里）：
 *   CLOUDFLARE_ACCOUNT_ID   Cloudflare 账号 ID
 *   CLOUDFLARE_API_TOKEN    API Token（需 D1 编辑权限）
 *   COMMERCE_DB_ID          commerce 用的 D1 数据库 ID
 *   COMMERCE_AUTH_SECRET    ≥32 字符（算 email 的 login_hash 用，必须与线上环境一致）
 *
 * 原理：commerce 把 email 存成 HMAC-SHA256(COMMERCE_AUTH_SECRET, 'email:'+email)，
 * 这里复用同一套口径（src/commerce/accounts.ts 的 loginHash），查到账号后往
 * `starter_orders` 插一行订阅，并在这里记一条到期时间。
 */

import crypto from 'node:crypto';

const PLANS = {
  lite: { sku: 'trend_lite', amount: 9900, label: '拆解版 99 元/月' },
  pro: { sku: 'trend_pro', amount: 19900, label: '二创版 199 元/月' },
  studio: { sku: 'trend_studio', amount: 29900, label: '出片版 299 元/月' },
};

const API = process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_DB_ID
  ? `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${process.env.CLOUDFLARE_DB_ID}/query`
  : null;

async function readEnvFile() {
  // 本地 .dev.vars 优先（部署环境变量在 shell 里）
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const file = path.resolve(process.cwd(), '.dev.vars');
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key]) continue;
      process.env[key] = rawValue.replace(/^['"]|['"]$/g, '').trim();
    }
  } catch {
    /* 没有 .dev.vars 也没关系 */
  }
}

async function d1(sql, params = []) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token || !API) {
    throw new Error(
      '缺少 Cloudflare 凭证：请设置 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN / COMMERCE_DB_ID',
    );
  }
  const response = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const payload = await response.json();
  if (!response.ok || payload?.success === false) {
    throw new Error(`D1 查询失败：${JSON.stringify(payload?.errors || payload).slice(0, 400)}`);
  }
  return payload?.result || [];
}

/** 与 commerce 相同的 email 口径：HMAC-SHA256(COMMERCE_AUTH_SECRET, 'email:'+email) */
async function loginHash(email) {
  const secret = process.env.COMMERCE_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error('缺少 COMMERCE_AUTH_SECRET（≥32 字符）');
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  const normalized = address.slice(0, at) + '@' + address.slice(at + 1).toLowerCase();
  return crypto.createHmac('sha256', secret).update(`email:${normalized}`).digest('hex');
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) args[key] = true;
    else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

async function grant(args) {
  const plan = PLANS[args.plan];
  if (!plan) throw new Error(`--plan 必须是 ${Object.keys(PLANS).join(' / ')}`);
  const email = String(args.email || '');
  if (!email.includes('@')) throw new Error('需要 --email <用户注册邮箱>');
  const days = Number(args.days || 30);
  if (!Number.isFinite(days) || days <= 0 || days > 366) throw new Error('--days 需在 1–366 之间');

  const hash = await loginHash(email);
  const rows = await d1(
    `SELECT u.id AS user_id, a.id AS account_id
       FROM starter_users u
       JOIN starter_accounts a ON a.personal_user = u.id
      WHERE u.login_hash = ?`,
    [hash],
  );
  if (!rows.length) {
    throw new Error(`查不到这个邮箱对应的账号（${email}）。让用户先在 /account 注册并登录。`);
  }
  const { user_id: userId, account_id: accountId } = rows[0];

  const now = Date.now();
  const orderId = `admin_${crypto.randomUUID().replace(/-/g, '')}`;
  const grantId = `grant_${crypto.randomUUID().replace(/-/g, '')}`;
  const subscriptionRef = `admin-sub-${crypto.randomUUID()}`;
  const expiresAt = now + days * 24 * 60 * 60 * 1000;

  await d1(
    `INSERT INTO starter_orders (
        id, account_id, buyer_id, request_key, provider, environment, sku, product_ref,
        kind, units, minor_amount, currency, allow_discount, status, created,
        subscription_ref, subscription_status, subscription_checked
     ) VALUES (?, ?, ?, ?, 'admin', 'live', ?, 'admin-manual-grant',
        'subscription', 1, ?, 'CNY', 0, 'paid', ?, ?, 'active', ?)`,
    [orderId, accountId, userId, `admin-grant-${grantId}`, plan.sku, plan.amount, now, subscriptionRef, now],
  );
  await d1(
    `INSERT INTO starter_manual_grants
       (id, account_id, buyer_id, sku, order_id, granted_at, expires_at, note, created)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [grantId, accountId, userId, plan.sku, orderId, now, expiresAt, String(args.note || ''), now],
  );

  console.log(`✅ 已开通：${email} → ${plan.label}（${plan.sku}）`);
  console.log(`   account_id: ${accountId}`);
  console.log(`   到期时间  : ${new Date(expiresAt).toISOString()}（${days} 天）`);
  console.log('   用户刷新 /account 即可看到订阅生效。');
}

async function listGrants() {
  const rows = await d1(
    `SELECT g.sku, g.granted_at, g.expires_at, g.note, g.account_id
       FROM starter_manual_grants g ORDER BY g.created DESC LIMIT 50`,
  );
  if (!rows.length) {
    console.log('（还没有人工开通记录）');
    return;
  }
  for (const row of rows) {
    const active = Number(row.expires_at) > Date.now();
    console.log(
      `${active ? '🟢' : '⚪️'} ${row.sku} | ${new Date(Number(row.granted_at)).toISOString().slice(0, 10)} → ` +
        `${new Date(Number(row.expires_at)).toISOString().slice(0, 10)} | ${row.account_id} ${row.note || ''}`,
    );
  }
}

async function expire() {
  const now = Date.now();
  const rows = await d1(
    `SELECT g.id, g.order_id, g.account_id, g.sku FROM starter_manual_grants g
      WHERE g.expires_at <= ? AND g.id IN (
        SELECT id FROM starter_manual_grants WHERE expires_at <= ?
      )`,
    [now, now],
  );
  if (!rows.length) {
    console.log('没有到期的订阅，无需处理。');
    return;
  }
  for (const row of rows) {
    await d1(
      `UPDATE starter_orders SET subscription_status = 'ended', subscription_checked = ?
        WHERE id = ? AND subscription_status = 'active'`,
      [now, row.order_id],
    );
    console.log(`⛔ 已到期：${row.sku} | account ${row.account_id} | order ${row.order_id}`);
  }
}

await readEnvFile();
const args = parseArgs(process.argv.slice(2));
try {
  if (args.expire) await expire();
  else if (args.list) await listGrants();
  else await grant(args);
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
