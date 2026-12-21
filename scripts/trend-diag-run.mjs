#!/usr/bin/env node
/**
 * 云端 LLM 真实拆解诊断跑（临时用）
 * - key 只从环境变量读，不落盘、不进命令行
 * - 打印每次 LLM 调用的耗时/prompt字数/输出字数/reasoning_tokens
 * - 打印末段专项调用的原始响应 + 过滤前/后值
 */
import { analyzeVideo } from './trend-pipeline.mjs';

const key = process.env.TREND_LLM_CLOUD_KEY;
if (!key) {
  console.error('缺少 TREND_LLM_CLOUD_KEY');
  process.exit(2);
}

const url = process.argv[2] || 'https://v.douyin.com/AOKiDBd4KTM/';
const options = {
  llmProvider: 'openai',
  llmCloudUrl: process.env.TREND_LLM_CLOUD_URL || 'https://api.minimax.chat/v1',
  llmCloudKey: key,
  llmCloudModel: process.env.TREND_LLM_CLOUD_MODEL || 'MiniMax-M4',
  llmCloudMaxTokens: Number(process.env.TREND_LLM_CLOUD_MAX_TOKENS || 32768),
  llmTimeoutMs: 600000,
  logger: (msg) => process.stderr.write(`${msg}\n`),
};

const t0 = Date.now();
let result = null;
try {
  result = await analyzeVideo({ input: url, workRoot: '/tmp/trend-diag' }, options);
} catch (err) {
  console.error(`拆解失败: ${err?.message}`);
  console.error(`已耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.error('=== 部分诊断 ===');
  console.error(JSON.stringify({ timings: options.llmTimings || [], closingDiag: options.closingDiag || null }, null, 2));
  process.exit(1);
}

const a = result?.analysis || result;
console.log('\n================ 结果 ================');
console.log('总墙钟', ((Date.now() - t0) / 1000).toFixed(1), '秒');
console.log('category:', a?.video_meta?.category ?? a?.category);
console.log('hook:', JSON.stringify(a?.hook_3s ?? a?.hook)?.slice(0, 200));
console.log('price_anchor:', JSON.stringify(a?.closing_copy?.price_anchor ?? a?.price_anchor));
console.log('cta:', JSON.stringify(a?.closing_copy?.cta ?? a?.cta));
console.log('urgency:', JSON.stringify(a?.closing_copy?.urgency ?? a?.urgency));
console.log('\n=== 调用级耗时 ===');
console.log(JSON.stringify(options.llmTimings, null, 2));
console.log('\n=== 末段诊断 ===');
console.log(JSON.stringify(options.closingDiag, null, 2));
