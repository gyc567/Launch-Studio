/**
 * Local viral-video teardown + remix pipeline (zero external dependencies).
 *
 *   analyzeVideo({ input, workRoot }, options?)  -> manifest -> keyframes -> vision -> JSON teardown
 *   remixScript({ analysis, product }, options?) -> viral structure + new product card -> JSON script
 *   extractJson(text)                            -> tolerant JSON extraction (fences / prose / <think>)
 *
 * Media extraction is delegated to scripts/trend_media.py (via .venv-trend/bin/python,
 * falling back to a system python3 that has mlx_whisper installed).
 * Vision and text generation go through the local Ollama /api/generate endpoint.
 *
 * Provider switch (TREND_LLM_PROVIDER):
 *   ollama (default) — local Ollama /api/generate, behaviour unchanged.
 *   openai           — OpenAI-compatible /v1/chat/completions (cloud LLM);
 *                      needs TREND_LLM_CLOUD_URL / _KEY / _MODEL.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const DEFAULT_MEDIA_SCRIPT = path.join(HERE, 'trend_media.py');
const VENV_PYTHON = path.join(PROJECT_ROOT, '.venv-trend', 'bin', 'python');

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
export const DEFAULT_VISION_MODEL = 'lukey03/qwen3.5-9b-abliterated-vision:latest';
// minimax-m2.7:cloud 已于 2026-11-09 上游下线；默认直接用视觉模型，可用 TREND_TEXT_MODEL 指定更快的云端文本模型。
export const DEFAULT_TEXT_MODEL = '';

/* LLM provider（TREND_LLM_PROVIDER，默认 ollama —— 本机行为与从前完全一致） */
export const LLM_PROVIDER_OLLAMA = 'ollama';
export const LLM_PROVIDER_OPENAI = 'openai';
export const DEFAULT_LLM_PROVIDER = LLM_PROVIDER_OLLAMA;
// 云 LLM 的默认输出上限（与 ollama 的 num_predict 默认值同口径）
const DEFAULT_MAX_TOKENS = 8192;
// 云 LLM 默认温度（与 ollama 的 options.temperature 默认值同口径）
const DEFAULT_TEMPERATURE = 0.2;

// 分享文案原文（#话题标签 + 标题文案）的长度上限，与 src/trend/source-text.ts 保持一致。
export const MAX_SOURCE_TEXT_LENGTH = 1000;

const MAX_FRAMES = 8;
const VISION_BATCH_SIZE = 4;
const DEFAULT_MEDIA_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_OLLAMA_TIMEOUT_MS = 5 * 60 * 1000;
const PLOT_ROLES = ['立靶子', '假解决', '真问题', '落点'];

/* closing_copy 末段专项抽取的参数（见 analyzeClosingCopy） */
const CLOSING_TAIL_RATIO = 0.25; // 片尾窗口占全片比例
const CLOSING_MIN_TAIL_SEC = 20; // 片尾窗口至少覆盖的秒数
const CLOSING_MAX_TAIL_LINES = 40; // 片尾窗口最多带多少句
const CLOSING_MIN_TAIL_LINES = 6; // 句数太少时按句数兜底
const CLOSING_FIELD_MAX = 40; // 单个字段字数上限（与 JSON 重试提示词同口径）
const CLOSING_MAX_RISKS = 4; // compliance_risks 条目上限
const CLOSING_NUM_PREDICT = 2048; // 小任务专用输出上限（主调用仍是 8192）

/* -------------------------------------------------------------------------- */
/* JSON extraction                                                             */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extract the first valid top-level JSON object/array from raw LLM output.
 * Handles pure JSON, ```json / ``` fences, <think>...</think> reasoning blocks,
 * and prose before/after the payload while respecting strings and escapes.
 */
export function extractJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('extractJson: empty or non-string input');
  }

  let cleaned = text.replace(/^\uFEFF/, '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const strayThinkClose = cleaned.lastIndexOf('</think>');
  if (strayThinkClose !== -1 && !/<think>/i.test(cleaned)) {
    cleaned = cleaned.slice(strayThinkClose + '</think>'.length);
  }
  cleaned = cleaned.trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to fenced / embedded extraction
  }

  const fenceRe = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g;
  let fence = fenceRe.exec(cleaned);
  while (fence !== null) {
    const inner = fence[1].trim();
    if (inner) {
      try {
        return JSON.parse(inner);
      } catch {
        const nested = extractBalancedJson(inner);
        if (nested !== undefined) return nested;
      }
    }
    fence = fenceRe.exec(cleaned);
  }

  const embedded = extractBalancedJson(cleaned);
  if (embedded !== undefined) return embedded;

  // Last resort: the model hit its output ceiling mid-object. Keep the
  // complete pairs instead of throwing the whole analysis away.
  const repaired = repairTruncatedJson(cleaned);
  if (repaired !== undefined) return repaired;

  throw new Error(`extractJson: no valid JSON found (preview: ${cleaned.slice(0, 160)})`);
}

function extractBalancedJson(str) {
  for (let start = 0; start < str.length; start += 1) {
    const open = str[start];
    if (open !== '{' && open !== '[') continue;

    const stack = [open === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let blockEnd = -1;

    for (let i = start + 1; i < str.length; i += 1) {
      const ch = str[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        stack.push('}');
      } else if (ch === '[') {
        stack.push(']');
      } else if (ch === '}' || ch === ']') {
        if (stack[stack.length - 1] !== ch) break;
        stack.pop();
        if (stack.length === 0) {
          blockEnd = i;
          break;
        }
      }
    }

    if (blockEnd !== -1) {
      try {
        return JSON.parse(str.slice(start, blockEnd + 1));
      } catch {
        // Skip the malformed top-level block so we never return a nested fragment
        // in place of a broken root object.
        start = blockEnd;
      }
    }
  }
  return undefined;
}

/**
 * Repair a JSON payload that was cut off mid-generation.
 *
 * Local models hit their output ceiling on long schemas: the text stops
 * mid-string or mid-object. Rather than throw the whole analysis away,
 * keep every complete key/value pair and close the braces ourselves.
 * A missing trailing field is recoverable; a discarded analysis is not.
 */
export function repairTruncatedJson(str) {
  if (typeof str !== 'string') return undefined;
  const start = str.indexOf('{');
  if (start === -1) return undefined;

  const body = str.slice(start).replace(/```[\s\S]*$/, '');
  const stack = [];
  let inString = false;
  let escaped = false;
  let lastComma = -1;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
      else break;
    } else if (ch === ',') {
      lastComma = i;
    }
  }

  // Cut back to the last complete pair, then close whatever is still open.
  let out = lastComma > 0 ? body.slice(0, lastComma) : body.slice(0, body.lastIndexOf('"') > 0 ? body.lastIndexOf('"') : body.length);
  out = out.replace(/,\s*$/, '').trimEnd();
  if (!out.endsWith('"')) {
    // the tail was cut inside a string literal — drop that key entirely
    const keyPos = out.lastIndexOf(':');
    if (keyPos > 0) out = out.slice(0, keyPos).replace(/,\s*$/, '').trimEnd();
    else return undefined;
  }
  for (const closer of stack.slice().reverse()) out += closer;

  try {
    const parsed = JSON.parse(out);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* config & process helpers                                                    */
/* -------------------------------------------------------------------------- */

export function resolveConfig(options = {}) {
  const config = {
    ollamaUrl: (options.ollamaUrl || process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_URL).replace(/\/+$/, ''),
    visionModel: options.visionModel || process.env.TREND_VISION_MODEL || DEFAULT_VISION_MODEL,
    textModel: options.textModel || process.env.TREND_TEXT_MODEL || DEFAULT_TEXT_MODEL,
    mediaScript: options.mediaScript || process.env.TREND_MEDIA_SCRIPT || DEFAULT_MEDIA_SCRIPT,
    pythonBin: options.pythonBin || process.env.TREND_PYTHON || '',
    mediaTimeoutMs: Number(options.mediaTimeoutMs || process.env.TREND_MEDIA_TIMEOUT_MS || DEFAULT_MEDIA_TIMEOUT_MS),
    ollamaTimeoutMs: Number(options.ollamaTimeoutMs || process.env.TREND_OLLAMA_TIMEOUT_MS || DEFAULT_OLLAMA_TIMEOUT_MS),
    // LLM provider：默认 ollama（本机行为不变）；openai 走 OpenAI 兼容协议。
    llmProvider: normalizeLlmProvider(options.llmProvider || process.env.TREND_LLM_PROVIDER),
    llmCloudUrl: String(options.llmCloudUrl || process.env.TREND_LLM_CLOUD_URL || '').trim(),
    llmCloudKey: String(options.llmCloudKey || process.env.TREND_LLM_CLOUD_KEY || '').trim(),
    llmCloudModel: String(options.llmCloudModel || process.env.TREND_LLM_CLOUD_MODEL || '').trim(),
    // 云端 max_tokens 可配：推理型模型（MiniMax 等）会把 token 花在 reasoning 上，
    // 8192 可能不够用而 content 为空。0 表示用默认值。
    llmCloudMaxTokens: Number(options.llmCloudMaxTokens || process.env.TREND_LLM_CLOUD_MAX_TOKENS || 0) || 0,
    // 推理强度：MiniMax 等推理型模型默认 reasoning_effort=max，推理 token 会是实际输出的十几倍，
    // 实测一次真实拆解 32k 推理 token 换来 2.7k 字符输出、耗时 7 分 20 秒。
    // 设成 low/medium 可以显著压缩耗时（值本身由云端模型决定）。
    // 默认 low；写 auto 表示不传该参数、走云端默认（推理型模型通常=max）。
    llmCloudReasoningEffort: (() => {
      const raw = String(options.llmCloudReasoningEffort ?? process.env.TREND_LLM_CLOUD_REASONING_EFFORT ?? 'low').trim().toLowerCase();
      // 'auto' / 'default' / 'max' 都交给云端自己决定（max 就是推理模型的默认档）
      return raw === 'auto' || raw === 'default' ? '' : raw;
    })(),
    llmTimeoutMs: Number(
      options.llmTimeoutMs || process.env.TREND_LLM_TIMEOUT_MS
      || process.env.TREND_OLLAMA_TIMEOUT_MS || DEFAULT_OLLAMA_TIMEOUT_MS,
    ),
    fetchFn: options.fetchFn || globalThis.fetch,
    runMedia: options.runMedia || null,
    logger: typeof options.logger === 'function' ? options.logger : null,
    keepWorkDir: Boolean(options.keepWorkDir),
  };
  // cloud provider 缺配置就直接报错退出 —— 绝不静默回落到 ollama。
  if (config.llmProvider === LLM_PROVIDER_OPENAI) assertOpenAICompatibleConfig(config);
  return config;
}

/**
 * 归一化 LLM provider 名；只认 ollama / openai，非法值直接报错。
 */
export function normalizeLlmProvider(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return DEFAULT_LLM_PROVIDER;
  if (raw === LLM_PROVIDER_OLLAMA || raw === LLM_PROVIDER_OPENAI) return raw;
  throw new Error(`llm_provider_invalid: TREND_LLM_PROVIDER 只能是 ollama 或 openai（当前 ${raw}）`);
}

/**
 * 校验 OpenAI 兼容 provider 的必填配置。
 * 缺任何一项都明确报错退出，不静默降级到 ollama。
 */
export function assertOpenAICompatibleConfig(config) {
  if (!config?.llmCloudUrl) {
    throw new Error('llm_cloud_url_missing: TREND_LLM_PROVIDER=openai 但未设置 TREND_LLM_CLOUD_URL');
  }
  if (!config?.llmCloudKey) {
    throw new Error('llm_cloud_key_missing: TREND_LLM_PROVIDER=openai 但未设置 TREND_LLM_CLOUD_KEY');
  }
  if (!config?.llmCloudModel) {
    throw new Error('llm_cloud_model_missing: TREND_LLM_PROVIDER=openai 但未设置 TREND_LLM_CLOUD_MODEL');
  }
  return true;
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function tailText(text, maxChars = 1200) {
  const value = String(text || '').trim();
  return value.length > maxChars ? value.slice(-maxChars) : value;
}

export function runProcess(cmd, args, { cwd, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, error });
      return;
    }

    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));

    let timedOut = false;
    const killTree = () => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    const timer = timeoutMs > 0 ? setTimeout(killTree, timeoutMs) : null;

    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        error,
      });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: code === null ? -1 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
      });
    });
  });
}

export function findOnPath(binary) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, binary);
    if (isExecutable(full)) return full;
  }
  return null;
}

function hasFasterWhisper(pythonBin) {
  const probe = spawnSync(pythonBin, ['-c', 'import mlx_whisper'], {
    stdio: 'ignore',
    timeout: 20000,
  });
  return probe.status === 0;
}

function resolvePython(config) {
  if (config.pythonBin) {
    const explicit = config.pythonBin.includes(path.sep) ? config.pythonBin : findOnPath(config.pythonBin);
    if (!explicit) throw new Error(`python_not_found: 指定的 Python 解释器不存在 (${config.pythonBin})`);
    if (!hasFasterWhisper(explicit)) {
      throw new Error(`mlx_whisper_unavailable: ${explicit} 未安装 mlx_whisper，请先安装后再试`);
    }
    return explicit;
  }

  const checked = [];
  if (isExecutable(VENV_PYTHON)) {
    if (hasFasterWhisper(VENV_PYTHON)) return VENV_PYTHON;
    checked.push(`${VENV_PYTHON} (缺少 mlx_whisper)`);
  } else {
    checked.push(`${VENV_PYTHON} (不存在)`);
  }

  const systemPython = findOnPath('python3');
  if (systemPython) {
    if (hasFasterWhisper(systemPython)) return systemPython;
    checked.push(`${systemPython} (缺少 mlx_whisper)`);
  } else {
    checked.push('系统 python3 (不存在)');
  }

  throw new Error(
    `mlx_whisper_unavailable: 未找到可用的 Python 媒体环境，已检查：${checked.join('、')}。` +
      '请在项目根目录创建 .venv-trend 并安装 mlx-whisper（例如：' +
      'uv venv .venv-trend && uv pip install --python .venv-trend/bin/python mlx-whisper），' +
      '或通过 TREND_PYTHON 指定已安装 mlx_whisper 的解释器。',
  );
}

/**
 * 归一化分享文案原文（#话题标签 + 标题文案）。
 *
 * 可选字段：非字符串 / 缺省一律当空字符串，缺省行为与从前完全一致。
 * 长度上限 MAX_SOURCE_TEXT_LENGTH，超出截断 —— 截断点落在话题标签中间时
 * 往回退到标签开头（#usmile色修 → #usmile）。
 * 与 src/trend/source-text.ts 保持同一套规则。
 */
export function normalizeSourceText(value, maxLength = MAX_SOURCE_TEXT_LENGTH) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  const cut = collapsed.slice(0, maxLength);
  const hash = cut.lastIndexOf('#');
  return (hash > maxLength * 0.5 ? cut.slice(0, hash) : cut).trim();
}

async function runMediaExtraction({ input, workDir, config, sourceText = '' }) {
  const sharedText = normalizeSourceText(sourceText);
  if (config.runMedia) {
    const result = await config.runMedia({ input, workDir, sourceText: sharedText });
    if (result && typeof result === 'object') return mergeSourceText(result, sharedText);
  } else {
    if (!fs.existsSync(config.mediaScript)) {
      throw new Error(`media_script_not_found: 未找到媒体脚本 ${config.mediaScript}`);
    }
    const pythonBin = resolvePython(config);
    const mediaArgs = [config.mediaScript, '--input', input, '--work-dir', workDir];
    // 分享文案原文交给媒体层写进 manifest（没有就不传，行为与从前一致）
    if (sharedText) mediaArgs.push('--source-text', sharedText);
    const res = await runProcess(
      pythonBin,
      mediaArgs,
      { cwd: PROJECT_ROOT, timeoutMs: config.mediaTimeoutMs },
    );
    if (res.error) {
      throw new Error(`trend_media_spawn_failed: ${res.error.message}`);
    }
    if (res.timedOut) {
      throw new Error(`trend_media_timeout: 媒体提取超过 ${Math.round(config.mediaTimeoutMs / 1000)}s`);
    }
    if (res.code !== 0) {
      throw new Error(`trend_media_failed (exit ${res.code}): ${tailText(res.stderr) || 'unknown error'}`);
    }
  }

  const manifestPath = path.join(workDir, 'manifest.json');
  let raw;
  try {
    raw = await fsp.readFile(manifestPath, 'utf8');
  } catch {
    throw new Error(`trend_media_manifest_missing: 未生成 ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new Error(`trend_media_manifest_invalid: ${error.message}`);
  }
  if (!isPlainObject(manifest) || manifest.ok !== true) {
    throw new Error(`trend_media_failed: ${manifest?.error || 'manifest.ok is not true'}`);
  }
  return mergeSourceText(manifest, sharedText);
}

/**
 * 把分享文案原文并进 manifest。
 *
 * 媒体层（trend_media.py）已经会写 sourceText；这里再兜一次底，
 * 这样即使换了自定义的 runMedia 实现，prompt 也一定拿得到原文。
 */
function mergeSourceText(manifest, sourceText) {
  if (!sourceText) return manifest;
  return { ...manifest, sourceText };
}

/* -------------------------------------------------------------------------- */
/* LLM calls                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 记录一次 LLM / 媒体步骤的耗时。只进 logger 和 config.llmTimings，
 * 不进请求体，也不带鉴权信息。
 */
function recordLlmTiming(config, record) {
  if (!config || typeof config !== 'object') return record;
  if (!Array.isArray(config.llmTimings)) config.llmTimings = [];
  config.llmTimings.push(record);
  if (typeof config.logger === 'function') {
    const keys = [
      'model', 'prompt_chars', 'output_chars', 'images', 'image_chars',
      'max_tokens', 'finish', 'prompt_tokens', 'completion_tokens', 'reasoning_tokens',
      'attempt', 'ok', 'error', 'transcript_lines', 'frames', 'duration_sec',
    ];
    const parts = [`label=${record.label || 'unnamed'}`, `ms=${record.ms ?? ''}`];
    for (const key of keys) {
      if (record[key] !== undefined && record[key] !== '') parts.push(`${key}=${record[key]}`);
    }
    config.logger(`timing ${parts.join(' ')}`);
  }
  return record;
}

function imagePayloadChars(images) {
  if (!Array.isArray(images)) return 0;
  return images.reduce((sum, img) => sum + (typeof img === 'string' ? img.length : 0), 0);
}

/**
 * 把图片编成 OpenAI 兼容的 messages content 数组。
 *
 * Ollama 那边传的是裸 base64（payload.images），OpenAI 兼容协议要求
 * data URL：{ type:'image_url', image_url:{ url:'data:image/jpeg;base64,…' } }。
 * 已经带 data: 前缀的原样透传。
 */
export function buildOpenAIImageContent(images) {
  const list = Array.isArray(images) ? images.filter((img) => typeof img === 'string' && img) : [];
  return list.map((b64) => ({
    type: 'image_url',
    image_url: { url: b64.startsWith('data:') ? b64 : `data:image/jpeg;base64,${b64}` },
  }));
}

/**
 * 组装 OpenAI 兼容的 user message content：
 * 有图 → [文本, 图片…] 数组；无图 → 纯字符串。
 */
export function buildOpenAIMessageContent(prompt, images) {
  const text = String(prompt ?? '');
  const imageParts = buildOpenAIImageContent(images);
  if (!imageParts.length) return text;
  return [{ type: 'text', text }, ...imageParts];
}

/**
 * OpenAI 兼容的 /chat/completions 调用（云 LLM）。
 *
 * 与 ollama 路径的映射关系：
 *   options.num_predict → max_tokens（num_ctx 无对应，忽略）
 *   options.temperature → temperature
 *   images（裸 base64） → messages[0].content 里的 image_url 段
 *   响应从 choices[0].message.content 取（不是 ollama 的 response）
 */
async function callOpenAICompatible({ config, prompt, images, options, label }) {
  assertOpenAICompatibleConfig(config);
  const opts = options || {};
  const cloudModel = config.llmCloudModel;
  const timeoutMs = Number(config.llmTimeoutMs) > 0 ? Number(config.llmTimeoutMs) : DEFAULT_OLLAMA_TIMEOUT_MS;
  const endpoint = `${config.llmCloudUrl.replace(/\/+$/, '')}/chat/completions`;
  const maxTokens = Number.isFinite(opts.num_predict)
    ? opts.num_predict
    : (config.llmCloudMaxTokens > 0 ? config.llmCloudMaxTokens : DEFAULT_MAX_TOKENS);
  const payload = {
    model: cloudModel,
    messages: [{ role: 'user', content: buildOpenAIMessageContent(prompt, images) }],
    temperature: Number.isFinite(opts.temperature) ? opts.temperature : DEFAULT_TEMPERATURE,
    max_tokens: maxTokens,
    stream: false,
  };
  if (config.llmCloudReasoningEffort) payload.reasoning_effort = config.llmCloudReasoningEffort;
  const started = Date.now();
  const baseTiming = {
    label: label || 'llm',
    model: cloudModel,
    prompt_chars: String(prompt ?? '').length,
    images: Array.isArray(images) ? images.length : 0,
    image_chars: imagePayloadChars(images),
    max_tokens: maxTokens,
    reasoning_effort: config.llmCloudReasoningEffort || undefined,
  };
  const finishTiming = (extra) => recordLlmTiming(config, {
    ...baseTiming,
    ms: Date.now() - started,
    ...extra,
  });

  let res;
  try {
    res = await config.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llmCloudKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const message = timedOut
      ? `llm_cloud_timeout (${cloudModel}): 请求超时 (${Math.round(timeoutMs / 1000)}s)`
      : `llm_cloud_unreachable (${cloudModel}): ${error?.message || String(error)}`;
    finishTiming({ ok: false, error: timedOut ? 'timeout' : 'unreachable' });
    throw new Error(message);
  }

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // keep raw text for error reporting
  }
  if (!res.ok) {
    const detail = data?.error?.message || data?.error || tailText(text, 300);
    finishTiming({ ok: false, error: `http_${res.status}` });
    throw new Error(`llm_cloud_http_${res.status} (${cloudModel}): ${detail}`);
  }
  if (!data || data.error) {
    const detail = data?.error?.message || data?.error || 'invalid response';
    finishTiming({ ok: false, error: 'invalid_response' });
    throw new Error(`llm_cloud_error (${cloudModel}): ${detail}`);
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const usage = data?.usage || {};
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
  const usageTiming = {
    finish: choice?.finish_reason || '',
    prompt_tokens: usage.prompt_tokens ?? '',
    completion_tokens: usage.completion_tokens ?? '',
    reasoning_tokens: reasoningTokens ?? '',
  };
  const content = choice?.message?.content;
  if (typeof content === 'string') {
    finishTiming({ ok: true, output_chars: content.length, ...usageTiming });
    return content;
  }
  // 少数网关把 content 拆成数组分段返回，拼回来即可。
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('');
    if (joined) {
      finishTiming({ ok: true, output_chars: joined.length, ...usageTiming });
      return joined;
    }
  }
  // 空 content 的常见原因：推理型模型把 max_tokens 全花在 reasoning 上，
  // finish_reason 会是 "length"。错误信息要带上它，否则只能靠猜。
  const finish = choice?.finish_reason || 'unknown';
  const reasoningLength = typeof choice?.message?.reasoning_content === 'string'
    ? choice.message.reasoning_content.length
    : 0;
  finishTiming({ ok: false, output_chars: 0, error: 'empty_content', ...usageTiming, finish });
  throw new Error(
    `llm_cloud_invalid_response (${cloudModel}): 缺少 choices[0].message.content `
    + `(finish_reason=${finish} usage=${JSON.stringify(usage)} `
    + `reasoning_chars=${reasoningLength} max_tokens=${payload.max_tokens})`,
  );
}

export async function callOllama({ config, model, prompt, images, options, label }) {
  // provider 分派：openai 走 OpenAI 兼容协议；下面这段 ollama 原逻辑一行未改。
  if (config.llmProvider === LLM_PROVIDER_OPENAI) {
    return callOpenAICompatible({ config, prompt, images, options, label });
  }
  const payload = {
    model,
    prompt,
    stream: false,
    think: false,
    options: { temperature: 0.2, num_predict: 8192, num_ctx: 16384, ...(options || {}) },
  };
  if (Array.isArray(images) && images.length > 0) payload.images = images;

  const started = Date.now();
  let res;
  try {
    res = await config.fetchFn(`${config.ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.ollamaTimeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    const reason = timedOut
      ? `请求超时 (${Math.round(config.ollamaTimeoutMs / 1000)}s)`
      : error?.message || String(error);
    recordLlmTiming(config, {
      label: label || 'llm',
      model,
      ms: Date.now() - started,
      prompt_chars: String(prompt ?? '').length,
      images: Array.isArray(images) ? images.length : 0,
      ok: false,
      error: timedOut ? 'timeout' : 'unreachable',
    });
    throw new Error(`ollama_unreachable (${model}): ${reason}`);
  }

  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // keep raw text for error reporting
  }
  const responseText = typeof data?.response === 'string' ? data.response : '';
  if (!res.ok) {
    const detail = data?.error || tailText(text, 300);
    recordLlmTiming(config, {
      label: label || 'llm',
      model,
      ms: Date.now() - started,
      prompt_chars: String(prompt ?? '').length,
      images: Array.isArray(images) ? images.length : 0,
      ok: false,
      error: `http_${res.status}`,
    });
    throw new Error(`ollama_http_${res.status} (${model}): ${detail}`);
  }
  if (!data || data.error) {
    recordLlmTiming(config, {
      label: label || 'llm',
      model,
      ms: Date.now() - started,
      prompt_chars: String(prompt ?? '').length,
      images: Array.isArray(images) ? images.length : 0,
      ok: false,
      error: 'ollama_error',
    });
    throw new Error(`ollama_error (${model}): ${data?.error || 'invalid response'}`);
  }
  recordLlmTiming(config, {
    label: label || 'llm',
    model,
    ms: Date.now() - started,
    prompt_chars: String(prompt ?? '').length,
    output_chars: responseText.length,
    images: Array.isArray(images) ? images.length : 0,
    image_chars: imagePayloadChars(images),
    ok: true,
  });
  return responseText;
}

async function generateJsonWithRetry({ prompt, config, label, options, parse }) {
  // 云 provider 只有一个模型（TREND_LLM_CLOUD_MODEL）；ollama 仍按原来的
  // 文本模型 → 视觉模型回退列表走。
  const models = config.llmProvider === LLM_PROVIDER_OPENAI
    ? [config.llmCloudModel]
    : [...new Set([config.textModel, config.visionModel].filter(Boolean))];
  const errors = [];

  for (const model of models) {
    let lastOutput = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptPrompt = attempt === 0
        ? prompt
        : `${prompt}\n\n---\n上次输出不是合法 JSON（可能被截断），请只输出 JSON（不要 markdown 代码块，不要任何解释文字），并把每个文本字段缩短到 40 字以内。\n` +
          `解析错误：${errors[errors.length - 1] || 'invalid JSON'}\n上次输出：\n${lastOutput.slice(0, 4000)}`;

      let output;
      try {
        output = await callOllama({
          config,
          model,
          prompt: attemptPrompt,
          options,
          label: attempt === 0 ? label : `${label}_retry`,
        });
      } catch (error) {
        errors.push(error.message);
        config.logger?.(`${label}: ${error.message}`);
        break; // transport / model error -> fall back to next model
      }
      lastOutput = output;
      // 末段小调用的原文此前成功路径完全不落日志，价格锚点空了无法判断是模型没抽到还是解析丢了。
      if (label === 'closing_copy') {
        config.logger?.(`closing_diag stage=raw attempt=${attempt + 1} chars=${output.length} text=${output.slice(0, 12000)}`);
        if (!config.closingDiag) config.closingDiag = {};
        config.closingDiag.raw = output;
        config.closingDiag.attempt = attempt + 1;
      }
      if (label === 'analyze') {
        const meta = (() => {
          try {
            return extractJson(output);
          } catch {
            return null;
          }
        })();
        const rawMeta = isPlainObject(meta?.video_meta) ? meta.video_meta : {};
        config.categoryDiag = {
          attempt: attempt + 1,
          rawChars: output.length,
          rawHasCategoryKey: /"category"\s*:/.test(output),
          topCategory: meta && Object.hasOwn(meta, 'category') ? meta.category : undefined,
          videoMetaCategory: Object.hasOwn(rawMeta, 'category') ? rawMeta.category : undefined,
          keys: isPlainObject(meta) ? Object.keys(meta) : [],
          videoMetaKeys: Object.keys(rawMeta),
        };
        config.logger?.(
          `analyze_diag stage=raw attempt=${attempt + 1} chars=${output.length} `
          + `has_category_key=${config.categoryDiag.rawHasCategoryKey} `
          + `video_meta.category=${JSON.stringify(config.categoryDiag.videoMetaCategory ?? null)} `
          + `top.category=${JSON.stringify(config.categoryDiag.topCategory ?? null)} `
          + `keys=${config.categoryDiag.keys.join(',')}`,
        );
      }

      try {
        const parsed = parse ? parse(output) : extractJson(output);
        if (!isPlainObject(parsed)) throw new Error('expected a JSON object');
        return parsed;
      } catch (error) {
        errors.push(`${model} attempt ${attempt + 1}: ${error.message}`);
        // 把原始输出尾巴一起打出来：模型吐了什么形状的坏 JSON，只有日志能回答。
        const rawLog = label === 'closing_copy' ? output.slice(0, 12000) : tailText(output, 300);
        config.logger?.(`${label}: ${errors[errors.length - 1]} | raw: ${rawLog}`);
      }
    }
  }

  throw new Error(`llm_json_failed (${label}): ${errors.join(' | ') || 'no model produced valid JSON'}`);
}

/* -------------------------------------------------------------------------- */
/* analyzeVideo                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Evenly sample up to `max` keyframes (always keeping first and last).
 */
export function sampleFrames(frames, max = MAX_FRAMES) {
  if (!Array.isArray(frames)) return [];
  const valid = frames
    .filter((frame) => isPlainObject(frame) && typeof frame.path === 'string' && frame.path)
    .slice()
    .sort((a, b) => Number(a.time_sec || 0) - Number(b.time_sec || 0));
  if (valid.length <= max) return valid;
  if (max <= 1) return valid.slice(0, 1);

  const picked = [];
  const seen = new Set();
  for (let i = 0; i < max; i += 1) {
    const index = Math.round((i * (valid.length - 1)) / (max - 1));
    if (!seen.has(index)) {
      seen.add(index);
      picked.push(valid[index]);
    }
  }
  return picked;
}

function formatTimestamp(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

function formatTranscript(transcript) {
  if (typeof transcript === 'string') return transcript.trim() || '（无口播转录）';
  if (!Array.isArray(transcript) || transcript.length === 0) return '（无口播转录）';
  return transcript
    .map((seg) => {
      if (typeof seg === 'string') return seg;
      return `[${formatTimestamp(seg?.start)}-${formatTimestamp(seg?.end)}s] ${seg?.text || ''}`;
    })
    .join('\n');
}

async function describeKeyframes(frames, config) {
  if (frames.length === 0) return '（无关键帧）';

  const descriptions = [];
  for (let start = 0; start < frames.length; start += VISION_BATCH_SIZE) {
    const batch = frames.slice(start, start + VISION_BATCH_SIZE);
    const images = await Promise.all(
      batch.map(async (frame) => {
        try {
          const buf = await fsp.readFile(frame.path);
          return buf.toString('base64');
        } catch (error) {
          throw new Error(`frame_read_failed (${frame.path}): ${error.message}`);
        }
      }),
    );

    const timeList = batch.map((frame) => `${formatTimestamp(frame.time_sec)}s`).join('、');
    const prompt =
      `你是短视频分镜分析师。以下是同一视频按时间顺序抽取的 ${batch.length} 张关键帧，` +
      `对应时间戳依次为：${timeList}。\n` +
      '请逐张客观描述画面，每张一行，以「[时间戳s]」开头，包含以下四项：\n' +
      '1. 画面构图（景别、机位、色调、主体位置）\n' +
      '2. 人物动作与表情\n' +
      '3. 画面中的硬字幕/花字原文（没有则写“无”）\n' +
      '4. 是否出现商品及展示方式（如手持、使用演示、特写、包装露出；没有则写“无商品”）\n' +
      '只描述画面可见信息，不要推测剧情，不要输出 JSON。';

    const text = await callOllama({
      config,
      model: config.visionModel,
      prompt,
      images,
      label: `vision_${start / VISION_BATCH_SIZE + 1}`,
    });
    descriptions.push(text.trim() || `（批次 ${start / VISION_BATCH_SIZE + 1} 无描述）`);
  }
  return descriptions.join('\n');
}

/**
 * Pick three real transcript timestamps to use as example beat boundaries.
 * Examples that are already true timestamps stop the model from inventing
 * evenly spaced (and usually wrong) time ranges.
 */
function pickTimelineMarks(transcript, durationSec) {
  const total = Number(durationSec) || 30;
  const stamps = (Array.isArray(transcript) ? transcript : [])
    .map((seg) => Number(seg?.start))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  const fallback = [total * 0.05, total * 0.25, total * 0.6];
  if (!stamps.length) return fallback;
  const at = (ratio) => {
    const idx = Math.min(stamps.length - 1, Math.max(0, Math.round(stamps.length * ratio)));
    return stamps[idx];
  };
  return [at(0.08), at(0.28), at(0.62)].map((v) => Math.min(total - 0.1, Math.max(0.1, v)));
}

/**
 * Sample the transcript for the prompt.
 * A 3-minute video can carry 100+ lines; feeding all of them in squeezes the
 * model's output budget until the JSON gets cut off mid-object.
 */
export function formatTranscriptSampled(transcript, maxLines = 30) {
  const rows = Array.isArray(transcript) ? transcript : [];
  if (rows.length <= maxLines) return formatTranscript(transcript);
  const step = rows.length / maxLines;
  const picked = [];
  for (let i = 0; i < maxLines; i += 1) {
    picked.push(rows[Math.min(rows.length - 1, Math.floor(i * step))]);
  }
  return formatTranscript(picked);
}

/**
 * Pick the tail of the transcript — the closing pitch lives there.
 *
 * The main prompt samples the transcript down to 30 evenly spaced lines, so a
 * 3-minute video's last 20 seconds (where the 逼单话术 sits) is usually
 * dropped. This window is what the dedicated closing-copy call gets instead.
 *
 * The window is the union of "last 25% of the video" and "last N seconds", so
 * short videos still hand over a usable chunk, and long videos keep enough
 * context around the price anchor.
 */
export function selectClosingTail(transcript, durationSec, options = {}) {
  const rows = Array.isArray(transcript) ? transcript : [];
  if (!rows.length) return [];

  const ratio = Number.isFinite(options.ratio) ? options.ratio : CLOSING_TAIL_RATIO;
  const minSec = Number.isFinite(options.minSec) ? options.minSec : CLOSING_MIN_TAIL_SEC;
  const maxLines = Number.isFinite(options.maxLines) ? options.maxLines : CLOSING_MAX_TAIL_LINES;
  const minLines = Number.isFinite(options.minLines) ? options.minLines : CLOSING_MIN_TAIL_LINES;

  const total = Number(durationSec) || Number(rows[rows.length - 1]?.end) || 0;
  // 起点取两者较早的那个 = 窗口取并集：最后 25% 与最后 minSec 秒。
  const tailStart = Math.max(0, Math.min(total * (1 - ratio), Math.max(0, total - minSec)));

  const inWindow = rows.filter((seg) => Number(seg?.end ?? seg?.start ?? 0) >= tailStart);
  let picked = inWindow.length >= minLines ? inWindow : rows.slice(-minLines);
  if (picked.length > maxLines) {
    // 保留窗口的最后 maxLines 句（离片尾最近的那几句才是逼单段）。
    picked = picked.slice(-maxLines);
  }
  return picked;
}

/**
 * Format the tail window for the prompt, and report where it starts so the
 * caller can describe the window to the model.
 */
export function formatClosingTail(transcript, durationSec, options = {}) {
  const rows = Array.isArray(transcript) ? transcript : [];
  const picked = selectClosingTail(rows, durationSec, options);
  if (!picked.length) {
    return { text: '（片尾没有口播转录）', startSec: 0, endSec: 0, lines: 0 };
  }
  const startSec = Number(picked[0]?.start ?? 0);
  const endSec = Number(picked[picked.length - 1]?.end ?? startSec);
  return {
    text: formatTranscript(picked),
    startSec,
    endSec,
    lines: picked.length,
  };
}

/**
 * Keep only the keyframe notes that cover the closing window.
 * The hard subtitle / 花字 on the last frames is where the price usually is.
 *
 * A vision note covers a whole batch of frames ("[11.90s、35.71s、59.52s] …"),
 * so the line is kept when *any* of its timestamps lands in the window.
 */
export function selectTailVisualNotes(visualNotes, tailStartSec) {
  // 视觉描述既可能是一整段字符串，也可能是按行给出的数组。
  const notes = (Array.isArray(visualNotes) ? visualNotes : String(visualNotes || '').split('\n'))
    .map((line) => String(line || '').trim())
    .filter(Boolean);
  const start = Number(tailStartSec) || 0;
  const kept = notes.filter((line) => {
    const stamps = [...line.matchAll(/([\d.]+)s/g)].map((m) => Number(m[1])).filter(Number.isFinite);
    if (!stamps.length) return false;
    return Math.max(...stamps) >= start;
  });
  return kept.join('\n');
}

function buildAnalysisPrompt({ input, manifest, visualNotes }) {
  const meta = {
    platform: manifest.platform || 'unknown',
    title: manifest.title || '',
    duration_sec: Number(manifest.duration_sec || 0),
    url: input,
  };
  const endSec = formatTimestamp(meta.duration_sec || 30);
  // 示例时间取自真实转录的分位点 —— 示例本身就是真实时间戳，模型照抄也不会错。
  const marks = pickTimelineMarks(manifest.transcript, meta.duration_sec);
  const m1 = formatTimestamp(marks[0]);
  const m2 = formatTimestamp(marks[1]);
  const m3 = formatTimestamp(marks[2]);
  // 分享文案里带话题标签（#usmile色修牙膏），那是品牌与品类的第一手信息，别浪费。
  const sourceText = asString(manifest.sourceText).trim();
  return `你是资深短视频带货编剧与爆款拆解专家。请结合「带时间戳的口播转录」和「关键帧画面描述」，拆解这条爆款视频。

【视频信息】
${JSON.stringify(meta, null, 2)}

【口播转录（带时间戳，长视频已按时间均匀抽样，请据抽样点推断未展示的过渡）】
${formatTranscriptSampled(manifest.transcript)}

【原始文案（分享时带的话题标签/标题，含品牌与品类信息）】
${sourceText || '（无）'}

【关键帧画面描述（含硬字幕/花字与商品展示）】
${visualNotes}

【输出要求】
只输出一个合法 JSON 对象，禁止 markdown 代码块，禁止任何解释文字，禁止尾随逗号。所有文本使用简体中文。
**不要输出 transcript / url / title / duration_sec**（系统会用媒体结果覆盖这几项，但不要因此省略整个 video_meta）。
**category 必填**：写在顶层字段 category，并在 video_meta.category 再写一次相同的值。只能从「家清、美妆、食品、服饰、数码、母婴、其他」里选一个最接近的，不要写「未分类」，不要省略，不要照抄字段说明。牙膏、护肤、彩妆归美妆，清洁剂归家清。
长度限制（重要）：plot_beats[].copy 不超过 30 字（只写该拍最关键的一句），visual 不超过 25 字；只写 4 拍；整体输出不超过 900 字。
全部文本一律使用**简体中文**（不要繁体字）。

**四拍时间轴**：每拍 time_range 必须取自【口播转录】里真实出现的时间戳，按剧情推进排列，覆盖 0.0s→${endSec}s；长度按剧情权重分配（钩子拍短、产品讲解拍长都可以），严禁平均分配，严禁照抄示例数值。
**用词纠错**：转录由语音识别生成，可能有同音错字（如「漱口→竖口」「氟→浮」「色修→生物霉」「色素菌斑→色字均斑」），引用前按上下文与画面纠正。**商品名称以【原始文案】的话题标签字面为准**（如「#usmile色修牙膏」→ 一律写「usmile 色修牙膏」），禁止沿用转录里的错字变体。
严格使用以下结构（字段名不可更改）：
{
  "category": "家清 | 美妆 | 食品 | 服饰 | 数码 | 母婴 | 其他（必填，只写其中一个）",
  "video_meta": {
    "platform": "${meta.platform}",
    "url": ${JSON.stringify(input)},
    "title": ${JSON.stringify(meta.title)},
    "duration_sec": ${meta.duration_sec},
    "category": "与顶层 category 相同",
    "transcript": [{"start": 0.0, "end": 2.5, "text": "原文"}]
  },
  "hook_3s": {
    "time_range": "0.0-3.0s",
    "visual_hook": "前3秒画面、景别、动作冲击",
    "copy_hook": "前3秒逐字口播/字幕",
    "hook_type": "反常识 | 痛点 | 悬念 | 利益 | 视觉奇观 | 冲突（选一）",
    "strength_score": 8
  },
  "plot_beats": [
    {"role": "立靶子", "time_range": "0.0-${m1}s", "emotion": "主导情绪", "intensity": 7, "copy": "该拍核心文案（转录原话精简，30字内）", "visual": "该拍关键画面"},
    {"role": "假解决", "time_range": "${m1}-${m2}s", "emotion": "主导情绪", "intensity": 5, "copy": "...", "visual": "..."},
    {"role": "真问题", "time_range": "${m2}-${m3}s", "emotion": "主导情绪", "intensity": 8, "copy": "...", "visual": "..."},
    {"role": "落点", "time_range": "${m3}-${endSec}s", "emotion": "主导情绪", "intensity": 6, "copy": "...", "visual": "..."}
  ],
  "（plot_beats 一共 4 项，角色依次为 立靶子 / 假解决 / 真问题 / 落点，时间段必须首尾相接覆盖全片）",
  "product_pitch": {
    "first_appear_sec": 12.0,
    "fabe": {
      "F": "Feature：产品客观特征/成分/参数",
      "A": "Advantage：由此带来的对比优势",
      "B": "Benefit：对用户/剧情人物的具体利益",
      "E": "Evidence：画面演示/前后对比/检测/口碑等证据"
    },
    "is_cause_of_twist": true
  },
  "closing_copy": {
    "price_anchor": "价格锚定话术（无则空字符串）",
    "urgency": "稀缺/紧迫感话术（无则空字符串）",
    "cta": "行动号召话术（无则空字符串）",
    "compliance_risks": ["绝对化用语、夸大功效、虚假承诺等风险，无则 []"]
  },
  "remix_brief": "可直接指导二创的骨架：钩子类型 + 四拍情绪节奏 + 商品介入时机 + 逼单逻辑"
}

注意：
1. plot_beats 必须严格按「立靶子 → 假解决 → 真问题 → 落点」四拍输出，时间范围连续覆盖全片。
2. strength_score 与 intensity 为 1-10 的整数。
3. first_appear_sec 为数字（秒）；若全片未出现商品则为 null，FABE 对应字段留空字符串。
4. is_cause_of_twist 判断商品是否是推动「真问题 → 落点」反转的关键（true/false）。
5. video_meta.transcript 保留完整原始转录数组。`;
}

function clampScore(value, fallback = 5) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num)) return fallback;
  return Math.min(10, Math.max(1, num));
}

function asString(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Trim a transcript quote down to a usable single line.
 * The model tends to dump a whole beat's dialogue into `copy`; the UI wants
 * the one line that carries the beat, so cut on a sentence boundary.
 */
export function trimQuote(text, maxChars = 45) {
  const value = asString(text).replace(/\s+/g, ' ').trim();
  if (value.length <= maxChars) return value;
  const cut = value.slice(0, maxChars);
  const boundary = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('、'), cut.lastIndexOf(' '));
  return (boundary > maxChars * 0.4 ? cut.slice(0, boundary) : cut) + '…';
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

function normalizePlotBeats(beats) {
  const list = Array.isArray(beats) ? beats.filter(isPlainObject) : [];
  const byRole = new Map();
  for (const beat of list) {
    if (PLOT_ROLES.includes(beat.role) && !byRole.has(beat.role)) {
      byRole.set(beat.role, beat);
    }
  }
  const normalized = PLOT_ROLES.map((role, index) => {
    const source = byRole.get(role) || list[index] || {};
    return {
      role,
      time_range: asString(source.time_range),
      emotion: asString(source.emotion),
      intensity: clampScore(source.intensity),
      copy: trimQuote(source.copy, 45),
      visual: trimQuote(source.visual, 30),
    };
  });
  return stitchBeatTimeline(normalized);
}

/**
 * Make the four beats cover the whole video without gaps.
 * The model picks boundaries from sampled transcript lines and leaves holes
 * between them; the UI draws the timeline, so holes read as missing footage.
 */
export function stitchBeatTimeline(beats) {
  const parsed = beats.map((beat) => {
    const match = asString(beat.time_range).match(/(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)/);
    return match ? { ...beat, start: Number(match[1]), end: Number(match[2]) } : { ...beat, start: null, end: null };
  });
  const known = parsed.filter((b) => b.start !== null && b.end !== null);
  if (known.length < 2) return parsed;
  // 前一拍结束于后一拍开始 —— 后者更贴近真实剧情，后者的结束时间更可信
  for (let i = 0; i < parsed.length - 1; i += 1) {
    const cur = parsed[i];
    const next = parsed[i + 1];
    if (cur.end === null || next.start === null) continue;
    if (Math.abs(cur.end - next.start) > 0.01) {
      cur.end = next.start;
      cur.time_range = `${formatTimestamp(cur.start)}-${formatTimestamp(cur.end)}s`;
    }
  }
  return parsed;
}

/**
 * Pull the brand/product out of the share text hashtags.
 * Speech recognition mangles product names ("色修" → "生物霉"), but the
 * hashtag the uploader typed is authoritative — so read it, don't ask the model.
 */
export function extractBrandFromSourceText(sourceText) {
  const text = asString(sourceText);
  if (!text) return '';
  const tags = [...text.matchAll(/#\s*([^#\s]{2,30})/g)].map((m) => m[1].trim()).filter(Boolean);
  if (!tags.length) return '';
  const first = tags[0];
  const brand = first.replace(/(牙膏|面膜|精华|水乳|套装|洗发水|沐浴露|纸巾|洗衣液|口红|面霜|防晒|护肤|彩妆|零食|螺蛳粉)$/u, '').trim();
  return brand || first;
}

/**
 * 类目只信模型写出的短文本。
 * 顶层 category 和 video_meta.category 都认（云端模型会按「别输出 video_meta」把类目漏掉，
 * 本地模型则写在 video_meta 里）。字段说明原文、空白都不当成类目，回落「未分类」。
 */
export function resolveCategory(parsed) {
  const raw = isPlainObject(parsed) ? parsed : {};
  const meta = isPlainObject(raw.video_meta) ? raw.video_meta : {};
  const fromMeta = cleanCategory(meta.category);
  const fromTop = cleanCategory(raw.category);
  return fromMeta || fromTop || '未分类';
}

function cleanCategory(value) {
  const text = asString(value).replace(/\s+/g, '').trim();
  if (!text) return '';
  if (text.includes('电商品类') || text.includes('如家清') || text.includes('必填') || text.includes('与顶层')) return '';
  if (text.length > 8) return '';
  return text;
}

function normalizeAnalysis(parsed, { input, manifest }) {
  const rawMeta = isPlainObject(parsed.video_meta) ? parsed.video_meta : {};
  const rawHook = isPlainObject(parsed.hook_3s) ? parsed.hook_3s : {};
  const rawPitch = isPlainObject(parsed.product_pitch) ? parsed.product_pitch : {};
  const rawFabe = isPlainObject(rawPitch.fabe) ? rawPitch.fabe : {};
  const rawClosing = isPlainObject(parsed.closing_copy) ? parsed.closing_copy : {};

  const firstAppear = Number(rawPitch.first_appear_sec);
  const brandFromSource = extractBrandFromSourceText(manifest.sourceText);
  const duration = Number(manifest.duration_sec ?? rawMeta.duration_sec ?? 0);

  return {
    video_meta: {
      platform: asString(manifest.platform || rawMeta.platform, 'unknown'),
      url: input,
      title: asString(manifest.title || rawMeta.title),
      duration_sec: Number.isFinite(duration) ? duration : 0,
      category: resolveCategory(parsed),
      transcript: Array.isArray(rawMeta.transcript) && rawMeta.transcript.length > 0
        ? rawMeta.transcript
        : Array.isArray(manifest.transcript)
          ? manifest.transcript
          : [],
    },
    hook_3s: {
      time_range: asString(rawHook.time_range, '0.0-3.0s'),
      visual_hook: asString(rawHook.visual_hook),
      copy_hook: asString(rawHook.copy_hook),
      hook_type: asString(rawHook.hook_type),
      strength_score: clampScore(rawHook.strength_score),
    },
    plot_beats: normalizePlotBeats(parsed.plot_beats),
    product_pitch: {
      first_appear_sec: Number.isFinite(firstAppear) ? firstAppear : null,
      // 品牌名由话题标签直填 —— 模型会把「色修」听成「生物霉」，但标签不会错。
      ...(brandFromSource ? { brand: brandFromSource } : {}),
      fabe: {
        F: asString(rawFabe.F),
        A: asString(rawFabe.A),
        B: asString(rawFabe.B),
        E: asString(rawFabe.E),
      },
      is_cause_of_twist: Boolean(rawPitch.is_cause_of_twist),
    },
    closing_copy: {
      price_anchor: asString(rawClosing.price_anchor),
      urgency: asString(rawClosing.urgency),
      cta: asString(rawClosing.cta),
      compliance_risks: asStringArray(rawClosing.compliance_risks),
    },
    remix_brief: asString(parsed.remix_brief),
  };
}

export async function analyzeVideo({ input, workRoot, sourceText } = {}, options = {}) {
  const url = typeof input === 'string' ? input.trim() : '';
  if (!url) throw new Error('input_required: 请提供非空视频 URL 或本地文件路径');
  // 分享文案原文（#话题标签 + 标题文案）：可选，用来纠正转录里的同音错字
  const sharedText = normalizeSourceText(sourceText);

  const config = resolveConfig(options);
  config.llmTimings = [];
  const analyzeStarted = Date.now();
  const baseWorkRoot = workRoot || process.env.TREND_WORK_ROOT || os.tmpdir();
  await fsp.mkdir(baseWorkRoot, { recursive: true });
  const workDir = await fsp.mkdtemp(path.join(baseWorkRoot, 'trend-'));

  try {
    const mediaStarted = Date.now();
    const manifest = await runMediaExtraction({ input: url, workDir, config, sourceText: sharedText });
    recordLlmTiming(config, {
      label: 'media_extract',
      ms: Date.now() - mediaStarted,
      transcript_lines: Array.isArray(manifest.transcript) ? manifest.transcript.length : 0,
      frames: Array.isArray(manifest.frames) ? manifest.frames.length : 0,
      duration_sec: Number(manifest.duration_sec) || 0,
    });
    const frames = sampleFrames(manifest.frames, MAX_FRAMES);
    const visualNotes = await describeKeyframes(frames, config);

    // The opening 3 seconds are the highest-value field, and the model keeps
    // it empty when it has to carry the whole schema in one long JSON.
    // Ask for it separately (short output, no truncation) and merge it back.
    const hook = await analyzeHook3s({ manifest, visualNotes, config });

    // The closing pitch lives in the last ~20s, which the main prompt's
    // 30-line transcript sampling usually drops. Same deal as the hook:
    // a dedicated tail-only call, merged back over the main result.
    const closing = await analyzeClosingCopy({ manifest, visualNotes, config });

    const prompt = buildAnalysisPrompt({ input: url, manifest, visualNotes });
    const parsed = await generateJsonWithRetry({ prompt, config, label: 'analyze' });
    const normalized = normalizeAnalysis(parsed, { input: url, manifest });
    if (hook?.copy_hook) normalized.hook_3s = { ...normalized.hook_3s, ...hook };
    // 小调用成功则以其为准，失败则保留主调用结果（合并函数内部处理）。
    normalized.closing_copy = mergeClosingCopy(normalized.closing_copy, closing);
    if (config.categoryDiag) config.categoryDiag.normalized = normalized.video_meta?.category;
    config.logger?.(
      `analyze_diag stage=normalized category=${JSON.stringify(normalized.video_meta.category)} `
      + `price_anchor=${JSON.stringify(normalized.closing_copy.price_anchor)}`,
    );
    return normalized;
  } finally {
    recordLlmTiming(config, { label: 'analyze_total', ms: Date.now() - analyzeStarted });
    if (options && typeof options === 'object') {
      options.llmTimings = config.llmTimings.slice();
      options.categoryDiag = config.categoryDiag || null;
      options.closingDiag = config.closingDiag || null;
    }
    if (!config.keepWorkDir) {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Ask for the opening hook on its own.
 * Short prompt + short answer = no truncation and a far better chance the
 * model actually fills the fields instead of leaving them empty.
 */
async function analyzeHook3s({ manifest, visualNotes, config }) {
  const transcript = Array.isArray(manifest.transcript) ? manifest.transcript : [];
  const opening = transcript
    .filter((seg) => Number(seg?.start ?? 0) < 3.2)
    .map((seg) => `[${formatTimestamp(seg.start)}-${formatTimestamp(seg.end)}s] ${seg.text}`)
    .join('\\n');
  const firstFrames = String(visualNotes || '')
    .split('\\n')
    .filter((line) => {
      // 视觉描述按批次拼接，形如 "[0.00s、3.00s、9.00s、12.00s] 构图: …"
      const m = line.match(/^\[([\d.]+)s/);
      return m ? Number(m[1]) <= 3.5 : false;
    })
    .join('\\n');

  const prompt = `你是短视频爆款拆解专家。只分析这条视频的**前 3 秒**。

【前3秒口播转录】
${opening || '（前3秒没有口播，可能是纯画面或字幕）'}

【前3秒关键帧画面描述】
${firstFrames || '（没有取到前3秒画面）'}

【输出要求】
只输出一个合法 JSON 对象，禁止 markdown 代码块与解释文字，所有文本用简体中文。
字段不得为空：
{
  "visual_hook": "前3秒的画面钩子：构图、动作、视觉冲击点（30字内）",
  "copy_hook": "前3秒的文案钩子：逐字口播或屏幕字幕原文（30字内，没有就写画面字幕）",
  "hook_type": "从这些里选一个：反常识 | 痛点 | 悬念 | 利益 | 视觉奇观 | 冲突",
  "strength_score": 1到10的整数
}`;
  try {
    const parsed = await generateJsonWithRetry({ prompt, config, label: 'hook_3s' });
    return {
      time_range: '0.0-3.0s',
      visual_hook: asString(parsed.visual_hook),
      copy_hook: asString(parsed.copy_hook),
      hook_type: asString(parsed.hook_type, '未分类'),
      strength_score: Number(parsed.strength_score) || 0,
    };
  } catch (error) {
    // A missing hook must not sink the whole analysis.
    config.logger?.(`hook_3s: ${error.message}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* closing_copy (末段专项抽取)                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Last-resort salvage: pull the closing fields straight out of the raw text.
 *
 * The local model is small and its JSON breaks in ways we cannot enumerate
 * (bare arrays, a wrapper object, a half-written key). The field values are
 * still sitting in the text, so read them out by key. A field that is not in
 * the text stays empty — we never invent one.
 */
export function salvageClosingFields(output) {
  const text = typeof output === 'string' ? output : '';
  if (!text.trim()) return undefined;
  const pick = (key) => {
    // 键名可能带引号也可能不带（坏 JSON 的常见形状）。
    const match = text.match(new RegExp(`"?${key}"?\\s*:\\s*"([^"]*)"`));
    return match ? match[1] : '';
  };
  const risks = [];
  const listMatch = text.match(/"?compliance_risks"?\s*:\s*\[([^\]]*)\]/);
  if (listMatch) {
    for (const item of listMatch[1].matchAll(/"([^"]*)"/g)) {
      if (item[1].trim()) risks.push(item[1]);
    }
  }
  const found = {
    price_anchor: pick('price_anchor'),
    urgency: pick('urgency'),
    cta: pick('cta'),
    compliance_risks: risks,
  };
  return hasClosingContent(found) || risks.length ? found : undefined;
}

/**
 * Parse the closing-copy JSON.
 *
 * extractJson() already falls back to repairTruncatedJson(), but a truncated
 * closing reply must never lose the fields that did finish — so the repair is
 * also tried explicitly here, and a partially-recovered object is returned
 * instead of throwing the whole reply away.
 */
export function parseClosingJson(output) {
  try {
    const parsed = extractJson(output);
    if (isPlainObject(parsed)) return parsed;
    // 模型偶尔把对象包成数组 —— 取第一个对象元素即可。
    if (Array.isArray(parsed)) {
      const first = parsed.find(isPlainObject);
      if (first) return first;
    }
  } catch {
    // fall through to the explicit repair below
  }
  const repaired = repairTruncatedJson(typeof output === 'string' ? output : '');
  if (isPlainObject(repaired)) return repaired;
  const salvaged = salvageClosingFields(output);
  if (salvaged) return salvaged;
  return undefined;
}

/**
 * Normalize the closing-copy fields: Simplified Chinese by contract, hard
 * length caps, and a bounded risk list. Never invents content — an absent
 * field stays an empty string.
 */
/**
 * 价格锚定 / 紧迫感 / CTA 的信号词。
 *
 * 2026-12-19 真实批量回归抓到：模型会拿片尾的**普通台词**冒充逼单话术
 * （实测把「对要带电脑过来。然后第四」当成 price_anchor）。
 * 提示词已经要求「没有就留空」，但模型仍倾向「必须填点什么」——
 * 所以代码层再兜一道：字段里没有对应信号词，就当没抽到。
 *
 * 宁可留空，也不给用户一个编出来的逼单话术。
 */
const PRICE_ANCHOR_SIGNALS = [
  '元', '块', '钱', '价', '折', '券', '优惠', '到手', '立减', '补贴', '免', '送',
  '¥', '￥', '$', '一支', '一盒', '一袋', '一件', '一次', '试用', '买', '拍', '下单',
  '链接', '橱窗', '小黄车', '性价比', '成本', '花了',
];
const URGENCY_SIGNALS = [
  '最后', '仅剩', '限时', '今天', '今晚', '马上', '赶紧', '抓紧', '快抢', '抢',
  '售罄', '手慢', '错过', '倒计时', '截止', '过期', '恢复原价', '涨价', '库存',
  '就这', '错过不再', '最后一天', '最后几',
];
const CTA_SIGNALS = [
  '点击', '点下方', '点小黄车', '小黄车', '购物车', '橱窗', '评论区', '主页', '私信',
  '关注', '下单', '链接', '加购', '扣1', '扣个1', '截图', '左下角', '下方链接', '下方',
  '评论区扣', '主页链接', '点击下方',
];

function hasSignal(text, signals) {
  const value = String(text || '');
  if (!value.trim()) return false;
  return signals.some((signal) => value.includes(signal));
}

/**
 * 只保留「像逼单话术」的字段；不像的一律清空。
 * 导出供测试直接验证。
 */
export function filterClosingBySignal(closing) {
  const source = isPlainObject(closing) ? closing : {};
  const price = trimQuote(source.price_anchor, CLOSING_FIELD_MAX);
  const urgency = trimQuote(source.urgency, CLOSING_FIELD_MAX);
  const cta = trimQuote(source.cta, CLOSING_FIELD_MAX);
  return {
    price_anchor: hasSignal(price, PRICE_ANCHOR_SIGNALS) ? price : '',
    urgency: hasSignal(urgency, URGENCY_SIGNALS) ? urgency : '',
    cta: hasSignal(cta, CTA_SIGNALS) ? cta : '',
    compliance_risks: asStringArray(source.compliance_risks)
      .slice(0, CLOSING_MAX_RISKS)
      .map((risk) => trimQuote(risk, CLOSING_FIELD_MAX)),
  };
}

export function normalizeClosingCopy(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    price_anchor: trimQuote(source.price_anchor, CLOSING_FIELD_MAX),
    urgency: trimQuote(source.urgency, CLOSING_FIELD_MAX),
    cta: trimQuote(source.cta, CLOSING_FIELD_MAX),
    compliance_risks: asStringArray(source.compliance_risks)
      .slice(0, CLOSING_MAX_RISKS)
      .map((risk) => trimQuote(risk, CLOSING_FIELD_MAX)),
  };
}

/**
 * A closing copy only counts as extracted when at least one of the three
 * text fields carries content. All-empty means "the tail had no pitch" — the
 * main call's result then stands (we never fabricate a pitch that wasn't in
 * the video).
 */
export function hasClosingContent(closing) {
  if (!isPlainObject(closing)) return false;
  return Boolean(
    asString(closing.price_anchor).trim() ||
    asString(closing.urgency).trim() ||
    asString(closing.cta).trim(),
  );
}

/**
 * Merge the dedicated closing call into the main analysis.
 *
 * The dedicated call wins for every field it actually filled (it saw the
 * tail, the main call usually didn't). Fields it left empty fall back to the
 * main call, and compliance risks from both are kept — a risk found anywhere
 * in the video is still a risk.
 */
export function mergeClosingCopy(mainClosing, tailClosing) {
  // 主调用有完整上下文和更严格的提示词，不做信号过滤；
  // 末段小调用是「模型乱填」的高风险处，必须过信号过滤（宁可留空也不给错的话术）。
  const main = normalizeClosingCopy(mainClosing);
  const tail = filterClosingBySignal(normalizeClosingCopy(tailClosing));
  if (!hasClosingContent(tail)) return main;
  const risks = [...tail.compliance_risks];
  for (const risk of main.compliance_risks) {
    if (!risks.includes(risk)) risks.push(risk);
  }
  return {
    price_anchor: tail.price_anchor || main.price_anchor,
    urgency: tail.urgency || main.urgency,
    cta: tail.cta || main.cta,
    compliance_risks: risks.slice(0, CLOSING_MAX_RISKS * 2),
  };
}

function buildClosingPrompt({ manifest, tail, tailVisual, windowSec }) {
  const title = asString(manifest.title);
  return `你是短视频爆款拆解专家。只分析这条视频的**片尾逼单段**（最后约 ${windowSec} 秒）。

【视频标题】
${title || '（无）'}

【片尾口播转录（带时间戳，已转简体；这是全片最后 ${tail.lines} 句）】
${tail.text}

【片尾关键帧画面描述（硬字幕/花字，价格与促销常写在这里）】
${tailVisual || '（没有取到片尾画面）'}

【输出要求】
只输出一个合法 JSON 对象，禁止 markdown 代码块、禁止任何解释文字、禁止尾随逗号。
所有文本一律使用**简体中文**（不要繁体字）。
每个文本字段不超过 ${CLOSING_FIELD_MAX} 字；compliance_risks 最多 ${CLOSING_MAX_RISKS} 条。
**只摘录原片片尾真实说过的话，不要改写、不要编造**；片尾没有的字段写空字符串，compliance_risks 没有就写 []。
⚠️ **三个字段各自独立判断**：
- 功效宣称（"清新口气24小时""锁白16小时""七天美白十倍"）属于 compliance_risks，**不是**逼单话术；
  但**绝不能**因为片尾里堆着功效宣称，就判定整段没有逼单话术。
- 只要片尾出现购买动作、购买数量、折算价格（例如"买三支试试""买两支更划算""一支不到一杯奶茶钱"），
  就把它**原样**摘进 price_anchor。它混在一堆功效宣称里也照样要摘。
- 找不到的字段才留空字符串；**只缺一个就只空那一个，不要把三个一起清空**。
- 叙述、总结、闲聊、剧情对白确实不是逼单话术，不要拿来填这三个字段。
严格使用以下结构（字段名不可更改）：
{
  "price_anchor": "价格锚定话术原文（如「一杯奶茶钱」「买三支试试」，没有则空字符串）",
  "urgency": "稀缺/紧迫感话术原文（如「今天拍一发三」「最后一百单」，没有则空字符串）",
  "cta": "行动号召话术原文（如「点下方小黄车」「评论区扣1」，没有则空字符串）",
  "compliance_risks": ["绝对化用语、夸大功效、虚假承诺等风险，没有则 []"]
}`;
}

/**
 * Extract the closing pitch (price anchor / urgency / CTA) on its own.
 *
 * Same trick as analyzeHook3s(): the 逼单话术 sits in the last ~20 seconds,
 * the main prompt samples the transcript down to 30 lines and drops it, so
 * the model has nothing to quote and returns an empty closing_copy. Give a
 * dedicated call just the tail of the transcript and it will actually fill
 * the fields.
 *
 * Failures are swallowed on purpose — a missing closing copy must not sink
 * the whole analysis, and we never fabricate one.
 */
async function analyzeClosingCopy({ manifest, visualNotes, config }) {
  const transcript = Array.isArray(manifest.transcript) ? manifest.transcript : [];
  const durationSec = Number(manifest.duration_sec) || 0;
  const tail = formatClosingTail(transcript, durationSec);
  if (!tail.lines) {
    config.logger?.('closing_copy: 片尾没有口播转录，跳过末段抽取');
    return null;
  }
  const tailVisual = selectTailVisualNotes(visualNotes, tail.startSec);
  const windowSec = Math.max(1, Math.round(tail.endSec - tail.startSec));
  const prompt = buildClosingPrompt({ manifest, tail, tailVisual, windowSec });

  try {
    const parsed = await generateJsonWithRetry({
      prompt,
      config,
      label: 'closing_copy',
      options: { num_predict: CLOSING_NUM_PREDICT },
      parse: parseClosingJson,
    });
    const beforeFilter = normalizeClosingCopy(parsed);
    const closing = filterClosingBySignal(beforeFilter);
    if (!config.closingDiag) config.closingDiag = {};
    config.closingDiag.parsed = parsed;
    config.closingDiag.beforeFilter = beforeFilter;
    config.closingDiag.afterFilter = closing;
    config.logger?.(`closing_diag stage=parsed ${JSON.stringify(parsed)}`);
    config.logger?.(`closing_diag stage=before_filter ${JSON.stringify(beforeFilter)}`);
    config.logger?.(`closing_diag stage=after_filter ${JSON.stringify(closing)}`);
    if (!hasClosingContent(closing)) {
      // 片尾确实没有逼单段 —— 如实返回空，不伪造。
      config.logger?.('closing_copy: 末段抽取没有拿到逼单话术，交回主调用结果');
      config.closingDiag.kept = false;
      return null;
    }
    config.closingDiag.kept = true;
    return closing;
  } catch (error) {
    // A missing closing copy must not sink the whole analysis.
    if (!config.closingDiag) config.closingDiag = {};
    config.closingDiag.error = error.message;
    config.logger?.(`closing_copy: ${error.message}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* remixScript                                                                 */
/* -------------------------------------------------------------------------- */

function buildRemixPrompt({ analysis, product }) {
  const structure = {
    category: analysis?.video_meta?.category || '',
    duration_sec: analysis?.video_meta?.duration_sec || 0,
    hook_3s: analysis?.hook_3s || {},
    plot_beats: analysis?.plot_beats || [],
    product_pitch: analysis?.product_pitch || {},
    closing_copy: analysis?.closing_copy || {},
    remix_brief: analysis?.remix_brief || '',
  };
  const duration = Number(analysis?.video_meta?.duration_sec) || 30;
  const endSec = formatTimestamp(duration);

  return `你是资深短视频带货编剧。请基于下面的「原爆款拆解」与「新商品卡」创作一条全新的二创带货短视频剧本。

【原爆款结构（仅复用结构，不复用商品与文案）】
${JSON.stringify(structure, null, 2)}

【新商品卡（全部替换为该商品）】
${JSON.stringify(product, null, 2)}

【创作要求】
1. 保留原爆款的「前3秒钩子类型（${analysis?.hook_3s?.hook_type || '强钩子'}）+ 情绪节奏（intensity 起伏）+ 四拍结构（立靶子 → 假解决 → 真问题 → 落点）+ 逼单逻辑（价格锚点 + 紧迫感 + CTA）」。
2. 全部替换为新商品：围绕目标人群「${asString(product?.audience, '目标用户')}」重写人设、场景、冲突、台词与画面；严禁残留原视频的商品名、品牌、品类或原台词。
3. 商品融入：在「假解决」失效后的「真问题」中让「${asString(product?.name, '新产品')}」自然登场并推动反转，体现 FABE（feature → advantage → benefit → evidence），并在「落点」给出可视化证据。
4. 台词口语化、有画面感，time_range 格式如 "0.0-5.0s" 且连续覆盖全片。
5. **总时长按新台词的字数估**（中文口播约每秒 4.5 字），整片控制在 25–45 秒；
   不要照抄原片时长（原片可能 3 分钟，那是它的长度不是你这版的）。
5. 合规要求：不使用绝对化用语（如最、第一、百分百、根治）与虚假功效承诺，将合规提示写入 compliance_notes。

【输出要求】
只输出一个合法 JSON 对象，禁止 markdown 代码块，禁止任何解释文字，禁止尾随逗号。所有文本使用简体中文。
严格使用以下结构：
{
  "title": "二创视频标题",
  "logline": "一句话剧情梗概",
  "total_duration_sec": ${duration},
  "beats": [
    {"role": "立靶子", "time_range": "0.0-5.0s", "visual": "分镜画面描述", "voiceover": "口播台词", "product_integration": "商品植入方式（未登场可写铺垫或无）"},
    {"role": "假解决", "time_range": "5.0-12.0s", "visual": "...", "voiceover": "...", "product_integration": "..."},
    {"role": "真问题", "time_range": "12.0-22.0s", "visual": "...", "voiceover": "...", "product_integration": "..."},
    {"role": "落点", "time_range": "22.0-${endSec}s", "visual": "...", "voiceover": "...", "product_integration": "..."}
  ],
  "closing": {
    "price_anchor": "结合新商品 price_anchor 的价格锚定话术",
    "urgency": "稀缺/紧迫感话术",
    "cta": "明确行动号召"
  },
  "compliance_notes": ["合规提示"]
}`;
}

/**
 * Re-time a remix script from its own words.
 * The model happily copies the source video's duration, which turns a 25-second
 * new script into a 3-minute short. The voiceover is the truth: count it.
 */
export function estimateBeatTimings(beats, { charsPerSec = 4.5, minBeatSec = 3 } = {}) {
  const list = Array.isArray(beats) ? beats : [];
  let cursor = 0;
  const timed = list.map((beat) => {
    const text = asString(beat?.voiceover);
    const chars = (text.match(/[\u4e00-\u9fff]/g) || []).length + (text.match(/[A-Za-z0-9]+/g) || []).length * 0.5;
    const seconds = Math.max(minBeatSec, Math.round((chars / charsPerSec + 1.2) * 10) / 10);
    const start = Math.round(cursor * 10) / 10;
    const end = Math.round((cursor + seconds) * 10) / 10;
    cursor = end;
    return { ...beat, time_range: `${start.toFixed(1)}-${end.toFixed(1)}s` };
  });
  return { beats: timed, totalSec: Math.round(cursor * 10) / 10 };
}

function normalizeRemix(parsed) {
  const rawClosing = isPlainObject(parsed.closing) ? parsed.closing : {};
  const beats = Array.isArray(parsed.beats) ? parsed.beats.filter(isPlainObject) : [];
  const byRole = new Map();
  for (const beat of beats) {
    if (PLOT_ROLES.includes(beat.role) && !byRole.has(beat.role)) {
      byRole.set(beat.role, beat);
    }
  }
  // 时间轴以**新台词的字数**为准 —— 模型会照抄原片时长（3 分钟的片子会把 25 秒的新脚本拖成 3 分钟）。
  const normalizedBeats = PLOT_ROLES.map((role, index) => {
    const source = byRole.get(role) || beats[index] || {};
    return {
      role,
      time_range: asString(source.time_range),
      visual: asString(source.visual),
      voiceover: asString(source.voiceover),
      product_integration: asString(source.product_integration),
    };
  });
  const timed = estimateBeatTimings(normalizedBeats);
  const modelDuration = Number(parsed.total_duration_sec);

  return {
    title: asString(parsed.title),
    logline: asString(parsed.logline),
    total_duration_sec: timed.totalSec > 0 ? timed.totalSec : (Number.isFinite(modelDuration) && modelDuration > 0 ? modelDuration : 30),
    beats: timed.beats,
    closing: {
      price_anchor: asString(rawClosing.price_anchor),
      urgency: asString(rawClosing.urgency),
      cta: asString(rawClosing.cta),
    },
    compliance_notes: asStringArray(parsed.compliance_notes),
  };
}

export async function remixScript({ analysis, product } = {}, options = {}) {
  if (!isPlainObject(analysis)) {
    throw new Error('analysis_required: 请提供 analyzeVideo 输出的拆解对象');
  }
  if (
    !isPlainObject(product) ||
    ![product.name, product.feature, product.benefit].some((v) => typeof v === 'string' && v.trim())
  ) {
    throw new Error('product_required: 请提供商品卡（至少包含 name / feature / benefit 之一）');
  }

  const config = resolveConfig(options);
  const prompt = buildRemixPrompt({ analysis, product });
  const parsed = await generateJsonWithRetry({ prompt, config, label: 'remix' });
  return normalizeRemix(parsed);
}
