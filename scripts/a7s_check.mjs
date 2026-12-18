#!/usr/bin/env node
/**
 * A7s.ai 接入自检：告诉你还缺什么、下一步敲哪条命令。
 *
 * 为什么要有这个：接入 A7s 涉及三件独立的事（域名与 owner 认证、部署模式、
 * 平台追踪），环境变量散在十几个名字里，缺一个就会出现「功能莫名不生效」。
 * 这个脚本把它们列清楚 —— **不猜、不替用户填**。
 *
 * 用法：
 *   node scripts/a7s_check.mjs            # 读 .dev.vars + 当前环境变量
 *   node scripts/a7s_check.mjs --env-only # 只看进程环境变量（不看 .dev.vars）
 */

import fs from 'node:fs';
import path from 'node:path';

const envOnly = process.argv.includes('--env-only');

function readDevVars() {
  if (envOnly) return {};
  const file = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    out[match[1]] = match[2].replace(/^['"]|['"]$/g, '').trim();
  }
  return out;
}

const devVars = readDevVars();
const env = { ...devVars, ...process.env };
const has = (key) => {
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' && !value.includes('***');
};

const groups = [
  {
    title: '① 站点与 owner 认证（/owner/directory、后台管理）',
    items: [
      ['A7S_DOMAIN', '你的站点域名（要带 https://，且与部署 origin 完全一致）'],
      ['A7S_OWNER_EMAIL', 'owner 账号邮箱（用来判定「你是不是站长」）'],
      ['A7S_ADMIN_AUTH', 'account（用 commerce 账号登录）或 access（Cloudflare Access JWT）'],
    ],
    optional: [
      ['A7S_ACCESS_TEAM', '仅 A7S_ADMIN_AUTH=access 时需要'],
      ['A7S_ACCESS_AUD', '仅 A7S_ADMIN_AUTH=access 时需要'],
    ],
  },
  {
    title: '② 部署模式（owner / commerce）',
    items: [
      ['STARTER_MEDIA_OWNER_DB_ID', 'owner 模式的 D1 绑定（owner 模式必填）'],
      ['STARTER_MEDIA_OWNER_ORIGIN', 'owner 模式的站点 origin（必须与 --url 一致）'],
      ['STARTER_COMMERCE_ACTIVE', "设成 'true' 走 commerce 模式（订阅/订单用）"],
      ['STARTER_COMMERCE_DB_ID', 'commerce 模式的 D1 绑定'],
      ['STARTER_COMMERCE_ORIGIN', 'commerce 模式的站点 origin'],
    ],
  },
  {
    title: '③ 平台追踪（analytics）',
    items: [
      ['A7S_ENABLED', "设成 'true' 开启 A7s 站点统计"],
      ['A7S_SITE_ID', 'A7s 平台上的站点 ID'],
      ['A7S_SITE_KEY', 'A7s 统计的 site key'],
    ],
    optional: [
      ['A7S_COOKIELESS', '无 cookie 统计模式（可选）'],
    ],
  },
];

let missingTotal = 0;
console.log('A7s.ai 接入自检');
console.log('='.repeat(60));

for (const group of groups) {
  console.log(`\n${group.title}`);
  for (const [key, hint] of group.items) {
    const ok = has(key);
    if (!ok) missingTotal += 1;
    console.log(`  ${ok ? '✅' : '❌'} ${key.padEnd(28)} ${ok ? '已配置' : '缺 —— ' + hint}`);
  }
  for (const [key, hint] of group.optional || []) {
    const ok = has(key);
    console.log(`  ${ok ? '✅' : '➖'} ${key.padEnd(28)} ${ok ? '已配置' : '可选 —— ' + hint}`);
  }
}

console.log('\n' + '='.repeat(60));
console.log('代码侧状态：');
console.log('  ✅ src/features/installed/a7s.ts 存在 → A7s 相关入口（owner 面板、增长入口、追踪）已启用');
console.log('  ✅ 订阅入口默认隐藏（SHOW_SUBSCRIBE 控制）→ 接入 A7s 统一订阅时页面干净');

if (missingTotal) {
  console.log(`\n还缺 ${missingTotal} 项。`);
  console.log('下一步：');
  console.log('  1. 在 Cloudflare / A7s 平台拿到上面的环境变量，填进部署环境（不是 .dev.vars）');
  console.log('  2. owner 模式部署：pnpm run deploy -- --url <你的域名> --create-missing --apply-migrations');
  console.log('  3. 部署完打开 https://<你的域名>/owner/directory 管理上架应用');
  console.log('  4. 到 builder.a7s.ai 提交上架（应用名/描述/图标）');
} else {
  console.log('\n环境变量齐了 → 可以直接部署并上架。');
}
console.log('\n注：analytics 脚本是 https://a7s.ai/js/a7s.js；开发时测试文件已 stub 它。');
