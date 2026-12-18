// 启用 commerce（A7s Builder 付费模块）。
//
// `installed('commerce')` 的实现是 `import.meta.glob('./installed/*.ts')` ——
// **这个文件存在，commerce 就启用**：/account 购买页、订阅状态、订单、
// 额度门禁（src/trend-api.ts 的 trendAccess）全部随之生效。
//
// 启用前必须配好这些环境变量，否则 commerce 会 503：
//   COMMERCE_CATALOG     商品目录 JSON（见 docs/订阅与收费-上线指南.md）
//   COMMERCE_DB          订阅/订单所在的 D1 绑定
//   COMMERCE_AUTH_SECRET ≥32 字符
//   COMMERCE_MODE        test | live
//   COMMERCE_ORIGIN      站点公开地址
//   支付通道凭证（stripe / waffo / dodo，见 providers/）
export {}
