# 媒体层上云：ASR / LLM provider 切换

> 目标：同一套代码能在 **Linux 云服务器**上跑（ASR / LLM 走云 API），
> 同时**本机开发行为完全不变**（默认仍是本机 mlx-whisper + 本机 Ollama）。
>
> 本轮只动 ASR 与 LLM 两层。**出图链路（ComfyUI）本来就是远程的**，
> `scripts/comfy_local.py` 的 `COMFY_HOST` 已经支持远程地址，这轮不碰。

---

## 0. 一句话原理

```
TREND_ASR_PROVIDER = local | cloud      → scripts/trend_media.py
TREND_LLM_PROVIDER = ollama | openai    → scripts/trend-pipeline.mjs
```

**默认值就是旧行为**：不设任何变量 = 本机 mlx-whisper + 本机 Ollama，一个字节都不变。
只有显式切到 `cloud` / `openai` 才会走云端。

---

## 1. 环境变量总表

### 1.1 ASR（`scripts/trend_media.py`）

| 变量 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `TREND_ASR_PROVIDER` | `local` \| `cloud` | `local` | 转录后端。`local` = 本机 mlx-whisper；`cloud` = OpenAI 兼容转录端点 |
| `TREND_ASR_CLOUD_URL` | URL | 空（cloud 必填） | 云 ASR 端点。填 base（如 `https://api.x.com/v1`）会自动补 `/audio/transcriptions`；已含该路径则原样使用 |
| `TREND_ASR_CLOUD_KEY` | 字符串 | 空（cloud 必填） | API key，走 `Authorization: Bearer <key>` |
| `TREND_ASR_CLOUD_MODEL` | 字符串 | `whisper-1` | 模型名 |
| `TREND_ASR_CLOUD_PROVIDER_NAME` | 字符串 | 空 | 只用于日志，方便分辨是哪家服务 |

### 1.2 LLM（`scripts/trend-pipeline.mjs`）

| 变量 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `TREND_LLM_PROVIDER` | `ollama` \| `openai` | `ollama` | LLM 后端。`ollama` = 本机 `/api/generate`；`openai` = OpenAI 兼容 `/v1/chat/completions` |
| `TREND_LLM_CLOUD_URL` | URL | 空（openai 必填） | OpenAI 兼容 **base URL，要带 `/v1`**。实际请求 `${TREND_LLM_CLOUD_URL}/chat/completions` |
| `TREND_LLM_CLOUD_KEY` | 字符串 | 空（openai 必填） | API key，走 `Authorization: Bearer <key>` |
| `TREND_LLM_CLOUD_MODEL` | 字符串 | 空（openai 必填） | 模型名（文本与多模态都用它） |

### 1.3 附带的可选项

| 变量 | 默认 | 说明 |
|---|---|---|
| `TREND_LLM_TIMEOUT_MS` | 同 `TREND_OLLAMA_TIMEOUT_MS`（5 分钟） | 云 LLM 单次请求超时。超时按 `llm_cloud_timeout` 明确报错 |
| `TREND_ASR_CLOUD_PROVIDER_NAME` | 空 | 见 1.1 |

---

## 2. 铁律：缺配置就报错，绝不静默回落

| 场景 | 报错码 |
|---|---|
| `TREND_ASR_PROVIDER=cloud` 但没给 key | `cloud_asr_key_missing` |
| `TREND_ASR_PROVIDER=cloud` 但没给 URL | `cloud_asr_url_missing` |
| `TREND_LLM_PROVIDER=openai` 但没给 URL | `llm_cloud_url_missing` |
| `TREND_LLM_PROVIDER=openai` 但没给 key | `llm_cloud_key_missing` |
| `TREND_LLM_PROVIDER=openai` 但没给模型 | `llm_cloud_model_missing` |
| provider 名字写错 | `asr_provider_invalid` / `llm_provider_invalid` |

云端返回格式不对、超时、HTTP 4xx/5xx 也都是明确报错（`cloud_asr_invalid_response`、
`cloud_asr_http_<status>`、`cloud_asr_timeout`、`llm_cloud_invalid_response`、
`llm_cloud_http_<status>`、`llm_cloud_timeout`），**不会偷偷改走本机路径**。

---

## 3. 云 ASR 的时间戳分配策略（最容易做错的地方）

云 ASR 的 `POST /v1/audio/transcriptions` 默认只回一整段文本：

```json
{ "text": "姐妹们注意了！刷完牙千万别漱口，不然牙釉质会被冲掉。…" }
```

**没有时间戳**，而下游（`formatTranscriptSampled`、`selectClosingTail`、
`analyzeHook3s`、`analyzeClosingCopy`）全都按 `{start, end, text}` 数组工作。
所以 `scripts/trend_media.py` 里做了三步：

### 第 1 步：分句（`split_sentences`）

- 句末标点断句：`。！？；…`（中英文都收），连续标点（`……`、`？！`）算一句；
- 标点后面紧跟的收尾引号/括号（`”』）》` 等）并回本句；
- 换行也算断句；
- 单句超过 60 字且内部没有标点 → 再按 `，、,` 二次切分（避免一句顶半分钟）。

### 第 2 步：算权重（`speech_weight`）

按「说这句话大概要多久」加权，而不是按句数平均分：

```
权重 = 中文字数 + 英文/数字词数 × 0.5      # 中文约 4.5 字/秒，英文按词折算
```

口径与 Node 侧 `estimateBeatTimings()` 一致。

### 第 3 步：摊时间轴（`assign_timestamps`）

```
累计权重占比 → 时间点
第 i 句：start = 总时长 × 累计权重比(前)      end = 总时长 × 累计权重比(到)
末句 end 强制 = 总时长
```

- 总时长 = `ffprobe` 量到的 **audio.wav 自己的时长**（不是视频时长）；
  量不到时退回视频时长，再不行按 4.5 字/秒估算；
- 结果保证：`start` 单调不减、`end > start`、末句 `end` = 总时长。

**产出的结构与本机 mlx-whisper 完全一致**，下游代码一行都不用改。

> 少数端点会返回带时间戳的 `segments`（verbose_json）——有就直接用（不重新摊），
> 没有才走上面三步。

---

## 4. 云 LLM 的请求/响应映射

| 本机 ollama | 云 OpenAI 兼容 |
|---|---|
| `POST ${OLLAMA_BASE_URL}/api/generate` | `POST ${TREND_LLM_CLOUD_URL}/chat/completions` |
| `model` | `model`（用 `TREND_LLM_CLOUD_MODEL`） |
| `prompt`（字符串） | `messages[0].content`（字符串或数组） |
| `images`（裸 base64 数组） | `messages[0].content` 里的 `{type:'image_url', image_url:{url:'data:image/jpeg;base64,…'}}` |
| `options.temperature` | `temperature` |
| `options.num_predict` | `max_tokens` |
| `options.num_ctx` | 无对应，忽略 |
| `stream:false` | `stream:false` |
| 响应 `data.response` | 响应 `data.choices[0].message.content` |

`max_tokens` 默认 **8192**（与 ollama 的 `num_predict` 默认同口径），给足避免 JSON 被截断；
`closing_copy` 小调用仍是 2048。云 API 上限更低时会直接报 `llm_cloud_http_400`（带服务端原话）。

**重试 / 修复逻辑完全没动**：`generateJsonWithRetry` 的两次重试、
`extractJson` 的容错解析、`repairTruncatedJson` 的截断修复、模型回退列表，
都只是把底下的调用换了 provider。

---

## 5. Linux 云服务器怎么配

```bash
export TREND_ASR_PROVIDER=cloud
export TREND_ASR_CLOUD_URL="https://api.example.com/v1"     # 自动补 /audio/transcriptions
export TREND_ASR_CLOUD_KEY="sk-xxx"
export TREND_ASR_CLOUD_MODEL="whisper-1"

export TREND_LLM_PROVIDER=openai
export TREND_LLM_CLOUD_URL="https://api.example.com/v1"     # 要带 /v1
export TREND_LLM_CLOUD_KEY="sk-yyy"
export TREND_LLM_CLOUD_MODEL="gpt-4o-mini"                  # 要支持多模态（关键帧分析要用）

node scripts/render-agent.mjs
```

云机器上不需要装 `mlx-whisper`（那是 Apple Silicon 专属）：只要切到 `cloud`，
`scripts/trend_media.py` 就不会 import 它。

---

## 6. 怎么验证

```bash
node scripts/trend-selftest.mjs      # 含 [7] provider 切换用例（mock fetch + 真实 Python 子进程）
node scripts/trend-feed-selftest.mjs
pnpm run typecheck
python3 tools/i18n_lint.py
```

自测里第 [7] 组覆盖：

- 云 ASR 整段文本 → 句级结构与 local 一致（有 start/end/text、时间轴单调、末句盖到音频末尾）；
- 云 ASR 缺 key / 缺 URL → 明确报错，**且一个请求都不发**；
- ASR provider 缺省是 `local`，切到 `cloud` 才走云端；
- openai LLM 的响应从 `choices[0].message.content` 解析；
- openai LLM 多模态 body 是 `messages[0].content` 数组（`text` + `image_url`）；
- 切 provider 不影响 ollama 路径（请求仍打 `/api/generate`，payload 不变）；
- `analyzeVideo` 在 openai provider 下端到端跑通。
