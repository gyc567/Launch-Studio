/**
 * 计费是否真的开着。
 *
 * ⚠️ 「装了 commerce 模块」≠「在收钱」：
 * `installed('commerce')` 只说明 /account 购买页与订阅 API 可用；
 * **真正开始锁功能的是 commerce 自己的计费模式**（`src/commerce/billing.ts` 的 `mode()`）：
 * 必须 `DEMO_MODE === 'false'` 且 `COMMERCE_MODE` 是 test/live。
 *
 * 所以本地开发、预览、部署但没配环境的站点 —— 一律 demo 放行，
 * 只有正式环境变量配齐了才开始收钱。**切换收费只改环境变量，不用改代码。**
 */

import { mode as commerceMode } from '../commerce/billing.ts';

/** 计费判定只需要这几个环境变量，其余 commerce 依赖与本判定无关 */
export interface BillingModeEnv {
  DEMO_MODE?: string;
  COMMERCE_MODE?: string;
  TEST_PROTECTION?: string;
  MEDIA_OWNER_MODE?: string;
  OFFICIAL_DEMO?: string;
}

/**
 * True 只有在「commerce 已安装 且 计费模式为 test/live」时成立。
 * 任何一种情况（没装 commerce、demo 模式、测试保护、官方演示）都返回 false，
 * 也就是「不收钱，按 demo 放行」。
 */
export function billingEnabled(
  env: BillingModeEnv | undefined | null,
  commerceInstalled = true,
): boolean {
  if (!env) return false;
  // commerce 是否已安装由调用方传入 —— `installed()` 依赖 Vite 的 import.meta.glob，
  // 单测（Node 环境）里没有它。
  if (!commerceInstalled) return false;
  // commerce 的 mode() 是唯一权威口径（DEMO_MODE / COMMERCE_MODE / TEST_PROTECTION / 官方演示）
  const mode = commerceMode(env as unknown as Parameters<typeof commerceMode>[0]);
  return mode !== null;
}
