#!/usr/bin/env node
/**
 * TrendLab S2 · 每日爆款流采集管线（零外部依赖）。
 *
 *   collectTrendFeed({ accounts, dailyHotBase, limit, ... }, options?)
 *     -> { ok, sources: { hotlist, seed }, items, message? }
 *
 * 数据来源：
 *   1. 公共热榜：DailyHotApi GET /douyin（默认 https://dailyhot-api.vercel.app，
 *      可用 TREND_DAILYHOT_BASE 覆盖为自部署地址），取前 limit 条话题。
 *   2. 种子账号：本机 catbus CLI（`catbus douyin user items <主页URL> --limit 20`），
 *      先跑 `--help` 探测实际支持的参数；未安装或未登录时如实写入每个账号的 error，
 *      绝不伪造数据。
 *
 * 两个来源的标题都各自「一次 LLM 调用批量打标」，输出 JSON 数组：
 *   [{ title, category: 'AI剧情|带货|短剧|其他', isAiDrama, isCommerce, isShortDrama, reason }]
 * 只保留 AI 剧情 / 短剧 / 带货任一为真的条目；全被过滤时返回空数组并附说明。
 *
 * CLI 调试：
 *   node scripts/trend-feed.mjs --limit 20
 *   node scripts/trend-feed.mjs --accounts ./accounts.json --daily-hot-base http://127.0.0.1:3000
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  callOllama,
  extractJson,
  findOnPath,
  resolveConfig,
  runProcess,
} from './trend-pipeline.mjs';

export const DEFAULT_DAILYHOT_BASE = 'https://dailyhot-api.vercel.app';
export const DEFAULT_FEED_LIMIT = 50;
export const DEFAULT_SEED_LIMIT = 20;
export const FEED_CATEGORIES = ['AI剧情', '带货', '短剧', '其他'];
export const CATBUS_NOT_READY_MESSAGE =
  'catbus_not_installed_or_not_logged_in: 请安装 catbus-cli 并扫码登录';

const DEFAULT_DAILYHOT_TIMEOUT_MS = 20 * 1000;
const DEFAULT_CATBUS_TIMEOUT_MS = 60 * 1000;
const CATBUS_PROBE_TIMEOUT_MS = 10 * 1000;
const ARRAY_WRAPPER_KEYS = ['items', 'data', 'results', 'tags', 'list', 'topics', 'videos', 'aweme_list'];

/* -------------------------------------------------------------------------- */
/* 通用小工具                                                                  */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function cleanText(value, max = 500) {
  return asString(value).trim().slice(0, max);
}

function optionalText(value, max = 2048) {
  return cleanText(value, max) || undefined;
}

function readBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    return ['true', '1', 'yes', 'y', '是'].includes(value.trim().toLowerCase());
  }
  return false;
}

function readFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const cleaned = value.trim().replace(/,/g, '');
    // 兼容 "1.2w" / "3.4万" 这类热度写法
    const wan = /^(\d+(?:\.\d+)?)\s*[wW万]$/.exec(cleaned);
    if (wan) return Math.round(Number(wan[1]) * 10000);
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : undefined;
  }
  return undefined;
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeTitleKey(title) {
  return asString(title).trim().replace(/\s+/g, ' ');
}

function safeIdPart(value) {
  const cleaned = asString(value).trim().replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.slice(0, 48);
}

function tailText(text, maxChars = 300) {
  const value = asString(text).trim();
  return value.length > maxChars ? value.slice(-maxChars) : value;
}

function toIsoTimestamp(value) {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))) {
    let ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return undefined;
    if (ms < 1e12) ms *= 1000; // 秒级时间戳
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string') {
    const date = new Date(value.trim());
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* LLM 批量打标：JSON 数组容错提取                                             */
/* -------------------------------------------------------------------------- */

function stripThinkBlocks(text) {
  let cleaned = text.replace(/^\uFEFF/, '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const strayClose = cleaned.lastIndexOf('</think>');
  if (strayClose !== -1 && !/<think>/i.test(cleaned)) {
    cleaned = cleaned.slice(strayClose + '</think>'.length);
  }
  return cleaned.trim();
}

function findBalancedEnd(text, start) {
  const open = text[start];
  const stack = [open === '[' ? ']' : '}'];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') stack.push(']');
    else if (ch === '{') stack.push('}');
    else if (ch === ']' || ch === '}') {
      if (stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * 本地小模型长数组输出容易被 max_tokens 截断：
 *   [{"title":"A",...},{"title":"B","isCom
 * 优先保留最后一个完整元素并闭合数组，能救回几条是几条，而不是整批丢弃。
 */
function repairTruncatedArray(text, start) {
  const stack = [']'];
  let inString = false;
  let escaped = false;
  let lastElementEnd = -1;

  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === ']' || ch === '}') {
      if (stack[stack.length - 1] !== ch) break;
      stack.pop();
      if (stack.length === 1) lastElementEnd = i;
    }
  }

  const candidates = [];
  if (lastElementEnd > start) {
    candidates.push(`${text.slice(start, lastElementEnd + 1)}]`);
  }
  // 元素内部被截断但括号仍可闭合时（不在字符串中间），尝试直接补齐右括号
  if (!inString) {
    let tail = text.slice(start).replace(/```[\s\S]*$/, '').trimEnd();
    tail = tail.replace(/,\s*$/, '');
    // 去掉写到一半的 key 或 key: 半截值
    if (/,\s*"[^"]*$/.test(tail)) tail = tail.replace(/,\s*"[^"]*$/, '');
    else if (/:\s*"[^"]*$/.test(tail)) tail = tail.replace(/:\s*"[^"]*$/, '');
    else if (/:\s*[^,}\]]*$/.test(tail) && !/:\s*(true|false|null|\d+(?:\.\d+)?)$/.test(tail)) {
      tail = tail.replace(/,\s*"[^"]*"\s*:\s*[^,}\]]*$/, '');
    }
    candidates.push(`${tail}${stack.slice().reverse().join('')}`);
  }

  for (const candidate of candidates) {
    for (const cleaned of [candidate, candidate.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
        // 尝试下一种修复
      }
    }
  }
  return undefined;
}

function unwrapArray(value) {
  if (Array.isArray(value)) return value;
  if (!isPlainObject(value)) return undefined;
  for (const key of ARRAY_WRAPPER_KEYS) {
    if (Array.isArray(value[key])) return value[key];
  }
  if (isPlainObject(value.data)) {
    const nested = unwrapArray(value.data);
    if (nested) return nested;
  }
  const firstArray = Object.values(value).find(Array.isArray);
  return firstArray;
}

/**
 * 从 LLM 原始输出中提取打标 JSON 数组。
 * 支持纯数组、```json 围栏、前后解释文字、<think> 块、尾逗号、
 * { items: [...] } / { data: [...] } 包装，以及被截断的长数组。
 */
export function extractJsonArray(raw) {
  const direct = unwrapArray(raw);
  if (direct) return direct;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('extractJsonArray: 打标输出为空或不是字符串');
  }

  const cleaned = stripThinkBlocks(raw);
  const start = cleaned.indexOf('[');
  if (start !== -1) {
    const end = findBalancedEnd(cleaned, start);
    if (end !== -1) {
      const slice = cleaned.slice(start, end + 1);
      for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
        try {
          const parsed = JSON.parse(candidate);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // 尝试去尾逗号或整体 extractJson
        }
      }
    } else {
      const repaired = repairTruncatedArray(cleaned, start);
      if (repaired) return repaired;
    }
  }

  try {
    const extracted = extractJson(cleaned);
    const unwrapped = unwrapArray(extracted);
    if (unwrapped) return unwrapped;
  } catch {
    // 统一在下方抛出带预览的错误
  }

  throw new Error(`extractJsonArray: 未找到合法 JSON 数组（预览：${cleaned.slice(0, 160)}）`);
}

/* -------------------------------------------------------------------------- */
/* LLM 批量打标：规范化与按标题对齐                                             */
/* -------------------------------------------------------------------------- */

function normalizeCategory(rawCategory, flags) {
  const compact = asString(rawCategory).trim().replace(/\s+/g, '').toLowerCase();
  if (['ai剧情', 'ai短剧', 'aigc', 'ai故事', 'ai演绎'].includes(compact)) {
    flags.isAiDrama = true;
    return 'AI剧情';
  }
  if (['带货', '电商', '好物', '商品', '种草'].includes(compact)) {
    flags.isCommerce = true;
    return '带货';
  }
  if (['短剧', '微短剧', '剧情'].includes(compact)) {
    flags.isShortDrama = true;
    return '短剧';
  }
  if (flags.isAiDrama) return 'AI剧情';
  if (flags.isShortDrama) return '短剧';
  if (flags.isCommerce) return '带货';
  return '其他';
}

export function normalizeTagEntry(entry) {
  if (!isPlainObject(entry)) return null;
  const title = cleanText(entry.title ?? entry.topic ?? entry.name, 500);
  const flags = {
    isAiDrama: readBoolean(entry.isAiDrama ?? entry.is_ai_drama ?? entry.aiDrama),
    isCommerce: readBoolean(entry.isCommerce ?? entry.is_commerce ?? entry.commerce),
    isShortDrama: readBoolean(entry.isShortDrama ?? entry.is_short_drama ?? entry.shortDrama),
  };
  const category = normalizeCategory(entry.category, flags);
  return {
    title,
    category,
    isAiDrama: flags.isAiDrama,
    isCommerce: flags.isCommerce,
    isShortDrama: flags.isShortDrama,
    reason: cleanText(entry.reason, 20),
  };
}

export function parseTaggingResponse(raw) {
  const list = extractJsonArray(raw);
  return list.map(normalizeTagEntry).filter(Boolean);
}

/**
 * 把打标结果对齐回原始条目：
 *   1. 精确标题匹配（与 LLM 返回顺序无关）
 *   2. 空白归一化后的标题匹配
 *   3. 数量一致、或该位置标签未匹配任何输入标题（模型改写了标题）时按位置对齐
 * 对齐不上的条目直接跳过，绝不瞎猜分类。
 */
export function matchTagsToItems(items, tags) {
  const exact = new Map();
  const loose = new Map();
  for (const tag of tags) {
    if (!tag.title) continue;
    if (!exact.has(tag.title)) exact.set(tag.title, tag);
    const key = normalizeTitleKey(tag.title);
    if (!loose.has(key)) loose.set(key, tag);
  }
  const inputKeys = new Set(items.map((item) => normalizeTitleKey(item.title)));
  const used = new Set();

  const matched = [];
  items.forEach((item, index) => {
    const key = normalizeTitleKey(item.title);
    let tag = exact.get(item.title) || loose.get(key);
    if (tag && used.has(tag)) tag = undefined;
    if (!tag && tags[index] && !used.has(tags[index])) {
      const candidate = tags[index];
      if (tags.length === items.length || !inputKeys.has(normalizeTitleKey(candidate.title))) {
        tag = candidate;
      }
    }
    if (!tag) return;
    used.add(tag);
    matched.push({ item, tag });
  });
  return matched;
}

export function buildTaggingPrompt(items, kind = 'hotlist') {
  const noun = kind === 'seed' ? '作品' : '热点话题';
  const lines = items.map((item, index) => `${index + 1}. ${item.title}`).join('\n');
  return `你是短视频内容分类专家。请判断下列抖音${noun}标题是否与「AI 剧情」、「短剧」或「带货」相关。

【判定标准】
- isAiDrama：明确涉及 AI 生成剧情、AI 短剧、AI 数字人剧情、AIGC 故事演绎等。
- isShortDrama：涉及微短剧、连续剧、剧情反转、古装/都市/霸总/重生等剧情演绎内容（普通新闻、明星八卦不算短剧）。
- isCommerce：涉及商品推荐、带货、开箱测评、好物分享、品牌促销、直播卖货、电商大促等。
- category：从 "AI剧情" | "带货" | "短剧" | "其他" 中选一个最贴切的；三者都不是时填 "其他"，且三个布尔值都为 false。
- reason：10 字以内的判定理由（例如 "AI生成短剧"、"商品开箱测评"、"娱乐新闻无关"）。
- 严格区分：普通时政、社会新闻、体育赛事、明星娱乐八卦、风景随拍等一律归为 "其他"，不要牵强附会。

【标题列表（共 ${items.length} 条）】
${lines}

【输出要求】
只输出一个合法 JSON 数组，禁止 markdown 代码块，禁止任何解释文字，禁止尾随逗号。
数组长度必须为 ${items.length}，顺序与标题列表一一对应，title 原样照抄。所有文本使用简体中文。
严格使用以下结构：
[
  {"title": "${asString(items[0]?.title).slice(0, 80)}", "category": "AI剧情|带货|短剧|其他", "isAiDrama": false, "isCommerce": false, "isShortDrama": false, "reason": "10字内理由"}
]`;
}

/**
 * 一次调用本地 LLM 批量打标全部标题（不逐条调用）。
 * 解析失败时带错误反馈重试一次，再回退到视觉模型（视觉模型同样支持纯文本）。
 */
export async function tagTitlesBatch({ items, kind = 'hotlist', config }) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const models = [...new Set([config.textModel, config.visionModel].filter(Boolean))];
  const errors = [];
  const basePrompt = buildTaggingPrompt(items, kind);

  for (const model of models) {
    let lastOutput = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prompt = attempt === 0
        ? basePrompt
        : `${basePrompt}\n\n---\n上次输出不是合法 JSON 数组，请只输出 JSON 数组（不要 markdown 代码块，不要解释文字，不要尾逗号），reason 控制在 10 字以内。\n解析错误：${errors[errors.length - 1] || 'invalid JSON array'}\n上次输出：\n${lastOutput.slice(0, 3000)}`;
      let output;
      try {
        output = await callOllama({ config, model, prompt, images: [] });
      } catch (error) {
        errors.push(error.message);
        config.logger?.(`tag_${kind}: ${error.message}`);
        break; // 连接/模型错误 -> 换下一个模型
      }
      lastOutput = output;
      try {
        return parseTaggingResponse(output);
      } catch (error) {
        errors.push(`${model} attempt ${attempt + 1}: ${error.message}`);
        config.logger?.(`tag_${kind}: ${errors[errors.length - 1]}`);
      }
    }
  }
  throw new Error(`llm_tagging_failed (${kind}): ${errors.join(' | ') || 'no model produced valid JSON array'}`);
}

/* -------------------------------------------------------------------------- */
/* 公共热榜（DailyHotApi）                                                     */
/* -------------------------------------------------------------------------- */

export function resolveDailyHotBase(value) {
  const raw = asString(value).trim() || process.env.TREND_DAILYHOT_BASE || DEFAULT_DAILYHOT_BASE;
  if (!isHttpUrl(raw)) {
    throw new Error(`dailyhot_base_invalid: DailyHotApi 地址必须是有效的 http/https 链接（${raw}）`);
  }
  return raw.replace(/\/+$/, '');
}

export function parseDailyHotResponse(payload, limit = DEFAULT_FEED_LIMIT) {
  if (!isPlainObject(payload)) {
    throw new Error('dailyhot_invalid_response: 返回不是 JSON 对象');
  }
  if (payload.code !== undefined && Number(payload.code) !== 200) {
    throw new Error(`dailyhot_error (code ${payload.code}): ${cleanText(payload.message, 200) || '未知错误'}`);
  }
  if (!Array.isArray(payload.data)) {
    throw new Error('dailyhot_invalid_response: 缺少 data 数组');
  }
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit)) || DEFAULT_FEED_LIMIT));
  const items = [];
  const seen = new Set();
  for (const entry of payload.data) {
    if (!isPlainObject(entry)) continue;
    const title = cleanText(entry.title, 500);
    const url = asString(entry.url || entry.mobileUrl).trim();
    if (!title || !isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    const pic = optionalText(entry.pic || entry.cover, 2048);
    const hotValue = readFiniteNumber(entry.hot ?? entry.hotValue ?? entry.heat);
    items.push({
      title,
      url,
      ...(pic && isHttpUrl(pic) ? { pic } : {}),
      ...(hotValue !== undefined ? { hotValue } : {}),
    });
    if (items.length >= safeLimit) break;
  }
  return {
    updateTime: optionalText(payload.updateTime, 60) ?? null,
    total: readFiniteNumber(payload.total) ?? payload.data.length,
    items,
  };
}

function hotlistItemId(url) {
  const match = /\/hot\/(\d+)/.exec(url);
  const suffix = match ? match[1] : safeIdPart(url.split('/').pop()) || crypto.randomUUID();
  return `hotlist-douyin-${suffix}`;
}

async function collectHotlist({ dailyHotBase, limit, config }) {
  const base = resolveDailyHotBase(dailyHotBase);
  let res;
  try {
    res = await config.fetchFn(`${base}/douyin`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(config.dailyHotTimeoutMs),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? `请求超时 (${Math.round(config.dailyHotTimeoutMs / 1000)}s)`
      : error?.message || String(error);
    throw new Error(`dailyhot_unreachable (${base}): ${reason}`);
  }
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`dailyhot_invalid_json (HTTP ${res.status}): ${tailText(text, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`dailyhot_http_${res.status}: ${cleanText(payload?.message, 200) || tailText(text, 200)}`);
  }
  const { updateTime, items: rawItems } = parseDailyHotResponse(payload, limit);
  if (rawItems.length === 0) {
    return {
      ok: true,
      updateTime,
      count: 0,
      scanned: 0,
      items: [],
      message: 'DailyHotApi 返回的热点列表为空。',
    };
  }

  const tags = await tagTitlesBatch({ items: rawItems, kind: 'hotlist', config });
  const collectedAt = Date.now();
  const kept = [];
  for (const { item, tag } of matchTagsToItems(rawItems, tags)) {
    if (!tag.isAiDrama && !tag.isCommerce && !tag.isShortDrama) continue;
    kept.push({
      id: hotlistItemId(item.url),
      sourceType: 'hotlist',
      platform: 'douyin',
      title: item.title,
      url: item.url,
      ...(item.pic ? { pic: item.pic } : {}),
      ...(item.hotValue !== undefined ? { hotValue: item.hotValue } : {}),
      category: tag.category,
      isAiDrama: tag.isAiDrama,
      isCommerce: tag.isCommerce,
      isShortDrama: tag.isShortDrama,
      reason: tag.reason,
      collectedAt,
    });
  }
  return {
    ok: true,
    updateTime,
    count: kept.length,
    scanned: rawItems.length,
    items: kept,
    ...(kept.length === 0
      ? {
          message:
            `已扫描 ${rawItems.length} 条抖音热点并完成打标，均无 AI 剧情 / 短剧 / 带货属性，` +
            '已如实过滤，未填充无关娱乐或新闻条目。',
        }
      : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* 种子账号（catbus CLI）                                                      */
/* -------------------------------------------------------------------------- */

function formatCatbusError(res, prefix = 'catbus_failed') {
  const combined = `${asString(res?.stdout)}\n${asString(res?.stderr)}`;
  const codeMatch = /"code"\s*:\s*"([A-Z_]+)"|\b(AUTH_REQUIRED|RISK_CONTROL|NOT_IMPLEMENTED|UNSUPPORTED|USAGE)\b/.exec(combined);
  const code = codeMatch ? codeMatch[1] || codeMatch[2] : '';
  const hintMatch = /"hint"\s*:\s*"([^"]+)"/.exec(combined);
  const detail = tailText(hintMatch?.[1] || res?.error?.message || combined, 240);

  if (res?.error?.code === 'ENOENT' || /ENOENT|command not found|not found/i.test(detail)) {
    return `${CATBUS_NOT_READY_MESSAGE}（未找到 catbus 命令，可执行 npm i -g catbus-cli）`;
  }
  if (code === 'AUTH_REQUIRED' || /未登录|登录态|扫码|login required|unauthorized/i.test(combined)) {
    return `${CATBUS_NOT_READY_MESSAGE}（${code || 'AUTH_REQUIRED'}${detail ? `：${detail}` : ''}）`;
  }
  if (res?.timedOut) {
    return `catbus_timeout: 采集超时${detail ? `（${detail}）` : ''}`;
  }
  if (code) {
    return `catbus_${code.toLowerCase()}: ${detail || '采集失败'}`;
  }
  const exit = res?.code ?? -1;
  return `${prefix} (exit ${exit}): ${detail || '未知错误'}`;
}

/**
 * 探测 catbus 是否安装，并读取 `catbus douyin user items --help`
 * 确认 JSON 输出参数（--json 还是 --output json）与 --limit 支持情况。
 */
export async function probeCatbus(config) {
  if (!config.runCommand) {
    const bin = config.catbusBin;
    const resolved = bin.includes(path.sep) ? (fs.existsSync(bin) ? bin : null) : findOnPath(bin);
    if (!resolved) {
      return {
        ok: false,
        error: `${CATBUS_NOT_READY_MESSAGE}（未找到 ${bin} 命令，可执行 npm i -g catbus-cli）`,
      };
    }
  }

  let help;
  try {
    help = await execCommand(config, config.catbusBin, ['douyin', 'user', 'items', '--help'], CATBUS_PROBE_TIMEOUT_MS);
  } catch (error) {
    return { ok: false, error: `${CATBUS_NOT_READY_MESSAGE}（${error.message}）` };
  }
  if (help.error || help.code !== 0) {
    return { ok: false, error: formatCatbusError(help, 'catbus_help_failed') };
  }

  const text = `${help.stdout || ''}\n${help.stderr || ''}`;
  const supportsJsonFlag = /(^|[\s,])--json([\s,=]|$)/m.test(text);
  const supportsOutputFlag = /--output\b/.test(text) || /(^|[\s,])-o\b/.test(text);
  const supportsLimit = /--limit\b/.test(text);
  const formatArgs = supportsJsonFlag ? ['--json'] : supportsOutputFlag ? ['--output', 'json'] : [];
  return { ok: true, formatArgs, supportsLimit };
}

async function execCommand(config, cmd, args, timeoutMs) {
  if (config.runCommand) {
    return config.runCommand(cmd, args, { timeoutMs });
  }
  return runProcess(cmd, args, { timeoutMs });
}

/**
 * 解析 catbus 输出：标准 Item[]、{ items: [...] } / { data: [...] } 分页包装、
 * { ok: false, error: { code, hint } } 错误对象，或 JSONL 行。
 */
export function parseCatbusItems(stdout) {
  const text = asString(stdout).trim();
  if (!text) return [];

  const readPayload = (payload) => {
    if (Array.isArray(payload)) return payload;
    if (!isPlainObject(payload)) return undefined;
    if (payload.ok === false || (payload.error && !Array.isArray(payload.data))) {
      const err = isPlainObject(payload.error) ? payload.error : {};
      const code = err.code || payload.code || 'ERROR';
      const hint = err.hint || err.message || (typeof payload.error === 'string' ? payload.error : '');
      throw new Error(`${code}: ${hint || 'catbus 返回失败'}`);
    }
    for (const key of ['items', 'list', 'results', 'aweme_list']) {
      if (Array.isArray(payload[key])) return payload[key];
    }
    if (isPlainObject(payload.data)) return readPayload(payload.data);
    if (Array.isArray(payload.data)) return payload.data;
    return undefined;
  };

  try {
    const fromJson = readPayload(JSON.parse(text));
    if (fromJson) return fromJson;
  } catch (error) {
    if (!error.message.startsWith('Unexpected') && !error.message.startsWith('Expected')) throw error;
  }

  try {
    const extracted = extractJson(text);
    const fromExtracted = readPayload(extracted);
    if (fromExtracted) return fromExtracted;
  } catch (error) {
    if (/^(AUTH_REQUIRED|RISK_CONTROL|ERROR|UNSUPPORTED|NOT_IMPLEMENTED)/.test(error.message)) throw error;
  }

  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const jsonl = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (isPlainObject(row)) jsonl.push(row);
    } catch {
      // 忽略非 JSON 行
    }
  }
  if (jsonl.length > 0) return jsonl;
  throw new Error(`catbus_invalid_output: 无法解析作品列表 JSON（预览：${tailText(text, 160)}）`);
}

export function normalizeCatbusItem(raw, account = {}) {
  if (!isPlainObject(raw)) return null;
  const id = cleanText(raw.id ?? raw.aweme_id ?? raw.item_id, 80);
  const rawUrl = asString(raw.url || raw.share_url || raw.web_url).trim();
  const url = rawUrl || (id ? `https://www.douyin.com/video/${id}` : '');
  if (!isHttpUrl(url)) return null;

  // 抖音作品通常 title 恒为 null，描述在 text / desc
  const title = cleanText(raw.title || raw.text || raw.desc || raw.caption, 500);
  if (!title) return null;

  const coverCandidate =
    (typeof raw.cover === 'string' ? raw.cover : raw.cover?.url) ||
    raw.video?.cover?.url_list?.[0] ||
    raw.video?.origin_cover?.url_list?.[0] ||
    (Array.isArray(raw.media) ? raw.media.find((m) => m?.type === 'image' || m?.url)?.url : undefined);
  const pic = isHttpUrl(coverCandidate) ? coverCandidate : undefined;
  const hotValue = readFiniteNumber(
    raw.stats?.likes ?? raw.stats?.views ?? raw.statistics?.digg_count ?? raw.digg_count,
  );
  const author = optionalText(
    raw.author?.name || raw.author?.nickname || raw.nickname || account.nickname,
    100,
  );
  const publishedAt = toIsoTimestamp(raw.created_at ?? raw.create_time ?? raw.createTime);
  const suffix = safeIdPart(id) || safeIdPart(url.split('/').filter(Boolean).pop()) || crypto.randomUUID();

  return {
    id: `seed-douyin-${suffix}`,
    accountId: account.id,
    title,
    url,
    ...(pic ? { pic } : {}),
    ...(hotValue !== undefined ? { hotValue } : {}),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  };
}

async function collectSeedAccounts(accounts, config) {
  const enabled = (Array.isArray(accounts) ? accounts : []).filter(
    (account) => isPlainObject(account) && account.enabled !== false && account.enabled !== 0,
  );
  if (enabled.length === 0) {
    return { ok: true, count: 0, scanned: 0, accounts: [], items: [] };
  }

  const probe = await probeCatbus(config);
  if (!probe.ok) {
    return {
      ok: false,
      count: 0,
      scanned: 0,
      error: probe.error,
      accounts: enabled.map((account) => ({
        id: account.id,
        ok: false,
        count: 0,
        scanned: 0,
        error: probe.error,
      })),
      items: [],
    };
  }

  const collectedAt = Date.now();
  const rawItems = [];
  const accountStates = [];

  // 串行抓取，避免触发平台风控
  for (const account of enabled) {
    const homepageUrl = asString(account.homepageUrl || account.homepage_url).trim();
    if (!isHttpUrl(homepageUrl)) {
      accountStates.push({
        id: account.id,
        ok: false,
        count: 0,
        scanned: 0,
        error: `invalid_homepage_url: 种子账号主页链接无效（${homepageUrl || '空'}）`,
      });
      continue;
    }
    const args = ['douyin', 'user', 'items', homepageUrl];
    if (probe.supportsLimit) args.push('--limit', String(config.seedLimit));
    args.push(...probe.formatArgs);

    try {
      const res = await execCommand(config, config.catbusBin, args, config.catbusTimeoutMs);
      if (res.error || res.code !== 0 || res.timedOut) {
        throw new Error(formatCatbusError(res));
      }
      let list;
      try {
        list = parseCatbusItems(res.stdout);
      } catch (error) {
        throw new Error(formatCatbusError({ ...res, code: res.code || 1, stderr: error.message }));
      }
      const normalized = list
        .slice(0, config.seedLimit)
        .map((entry) => normalizeCatbusItem(entry, { ...account, homepageUrl }))
        .filter(Boolean);
      rawItems.push(...normalized);
      accountStates.push({
        id: account.id,
        ok: true,
        scanned: normalized.length,
        pending: normalized,
      });
    } catch (error) {
      accountStates.push({
        id: account.id,
        ok: false,
        count: 0,
        scanned: 0,
        error: error.message,
      });
    }
  }

  let tags = [];
  let taggingError = '';
  if (rawItems.length > 0) {
    try {
      tags = await tagTitlesBatch({ items: rawItems, kind: 'seed', config });
    } catch (error) {
      taggingError = error.message;
    }
  }

  const kept = [];
  for (const state of accountStates) {
    if (!state.ok) continue;
    if (taggingError) {
      state.ok = false;
      state.count = 0;
      state.error = taggingError;
      delete state.pending;
      continue;
    }
    const mine = matchTagsToItems(state.pending, tags).filter(
      ({ tag }) => tag.isAiDrama || tag.isCommerce || tag.isShortDrama,
    );
    for (const { item, tag } of mine) {
      kept.push({
        id: item.id,
        accountId: item.accountId,
        sourceType: 'seed',
        platform: 'douyin',
        title: item.title,
        url: item.url,
        ...(item.pic ? { pic: item.pic } : {}),
        ...(item.hotValue !== undefined ? { hotValue: item.hotValue } : {}),
        ...(item.author ? { author: item.author } : {}),
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
        category: tag.category,
        isAiDrama: tag.isAiDrama,
        isCommerce: tag.isCommerce,
        isShortDrama: tag.isShortDrama,
        reason: tag.reason,
        collectedAt,
      });
    }
    state.count = mine.length;
    state.lastSyncedAt = collectedAt;
    delete state.pending;
  }

  const failed = accountStates.filter((state) => !state.ok);
  const scanned = accountStates.reduce((sum, state) => sum + state.scanned, 0);
  return {
    ok: failed.length === 0,
    count: kept.length,
    scanned,
    ...(failed.length > 0
      ? {
          error:
            failed.length === accountStates.length
              ? failed[0].error
              : `部分种子账号采集失败（${failed.length}/${accountStates.length}）：${failed[0].error}`,
        }
      : {}),
    accounts: accountStates,
    items: kept,
  };
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

export function resolveFeedConfig(options = {}) {
  const base = resolveConfig(options);
  return {
    ...base,
    dailyHotTimeoutMs: Number(options.dailyHotTimeoutMs || process.env.TREND_DAILYHOT_TIMEOUT_MS || DEFAULT_DAILYHOT_TIMEOUT_MS),
    catbusBin: options.catbusBin || process.env.TREND_CATBUS_BIN || process.env.CATBUS_BIN || 'catbus',
    catbusTimeoutMs: Number(options.catbusTimeoutMs || process.env.TREND_CATBUS_TIMEOUT_MS || DEFAULT_CATBUS_TIMEOUT_MS),
    seedLimit: Math.max(1, Math.min(100, Math.floor(Number(options.seedLimit || process.env.TREND_SEED_LIMIT || DEFAULT_SEED_LIMIT)))),
    runCommand: typeof options.runCommand === 'function' ? options.runCommand : null,
  };
}

/**
 * 采集每日爆款流：公共热榜（全站共享）+ 当前 profile 的启用种子账号。
 *
 * @param {object} input
 * @param {Array<{id: string, homepageUrl: string, nickname?: string, category?: string, enabled?: boolean|number}>} [input.accounts]
 * @param {string} [input.dailyHotBase]
 * @param {number} [input.limit=50]
 */
export async function collectTrendFeed(input = {}, options = {}) {
  const params = isPlainObject(input) ? input : {};
  const merged = { ...params, ...options };
  const config = resolveFeedConfig(merged);
  const limit = Math.max(1, Math.min(200, Math.floor(Number(params.limit ?? merged.limit)) || DEFAULT_FEED_LIMIT));
  const dailyHotBase = params.dailyHotBase ?? merged.dailyHotBase;
  const accounts = Array.isArray(params.accounts) ? params.accounts : [];

  const [hotlistResult, seedResult] = await Promise.all([
    collectHotlist({ dailyHotBase, limit, config }).catch((error) => ({
      ok: false,
      updateTime: null,
      count: 0,
      scanned: 0,
      error: error.message,
      items: [],
    })),
    collectSeedAccounts(accounts, config).catch((error) => ({
      ok: false,
      count: 0,
      scanned: 0,
      error: error.message,
      accounts: [],
      items: [],
    })),
  ]);

  const { items: hotItems, ...hotlist } = hotlistResult;
  const { items: seedItems, ...seed } = seedResult;
  const items = [...hotItems, ...seedItems];

  let message;
  if (items.length === 0) {
    const reasons = [hotlist.message, hotlist.error, seed.error].filter(Boolean);
    message = reasons.length > 0
      ? reasons.join('；')
      : '本次采集没有命中 AI 剧情 / 短剧 / 带货的条目。';
  }

  return {
    ok: true,
    sources: { hotlist, seed },
    items,
    ...(message ? { message } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* CLI 调试入口                                                                */
/* -------------------------------------------------------------------------- */

async function main(argv) {
  const readFlag = (name) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const accountsFile = readFlag('--accounts');
  let accounts = [];
  if (accountsFile) {
    const parsed = JSON.parse(await fsp.readFile(path.resolve(accountsFile), 'utf8'));
    accounts = Array.isArray(parsed) ? parsed : parsed.accounts || [];
  }
  const result = await collectTrendFeed(
    {
      accounts,
      dailyHotBase: readFlag('--daily-hot-base'),
      limit: readFlag('--limit') ? Number(readFlag('--limit')) : undefined,
    },
    { logger: (msg) => process.stderr.write(`[trend-feed] ${msg}\n`) },
  );
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
}
