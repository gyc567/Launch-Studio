# 云端 provider 真实联调：MiniMax（OpenAI 兼容）

> 2026-12-21 实测。**这是第一次用真 key 跑通云 LLM**，之前全是 mock 验证。

## 一句话结论

`TREND_LLM_PROVIDER=openai` + MiniMax 的 OpenAI 兼容端点**可以直接用**，
但有两个必须知道的点：**推理 token 要额外算**、**模型选 `MiniMax-M4`（支持视觉）**。

---

## 1. 端点与模型

| 项 | 值 |
|---|---|
| Base URL | `https://api.minimax.chat/v1`（国内）/ `https://api.minimaxi.com/v1`（国际）—— **两个都通** |
| 鉴权 | `Authorization: Bearer <key>` |
| 可用模型 | 11 个：`MiniMax-M4` / `MiniMax-M3.1-Flash` / `MiniMax-M3` / `MiniMax-M2.7` / `M2.7-highspeed` / `M2.5` / `M2.5-highspeed` / `M2.1` / `M2.1-highspeed` / `M2` / `DeepSeek-Flash` |
| **视觉支持** | ✅ `MiniMax-M4`、`MiniMax-M3.1-Flash`、`MiniMax-M3` ／ ❌ `MiniMax-M2.7` |

**视觉是实测的**，不是看文档猜的 —— 用一张内容已知的图（写着 `VISION-TEST-7391`）逐模型问「图上大字是什么」：

| 模型 | 结果 |
|---|---|
| `MiniMax-M4` | ✅ 读出 `VISION-TEST-7391` |
| `MiniMax-M3.1-Flash` | ✅ 读出 |
| `MiniMax-M3` | ✅ 读出（但 content 里混着 `<think>` 标签） |
| `MiniMax-M2.7` | ❌ 看不到（它的 reasoning 里直接说 "no image attached in visible prompt"） |

⚠️ 用**杂乱**的真实桌面截图测会得到误导性结论（第一次测 M4 答了句胡话 "Rattle"，
因为那张截图有十几个窗口）。**测视觉一定要用内容确定的图。**

---

## 2. 关键坑：推理 token 会把 `max_tokens` 吃光

MiniMax 是**推理模型**，响应里有两段：

```json
{"choices":[{"finish_reason":"stop","message":{
  "content":"最终答案",
  "reasoning_content":"思考过程…"}}],
 "usage":{"completion_tokens":453,"completion_tokens_details":{"reasoning_tokens":326}}}
```

`max_tokens` 是 **content + reasoning 合计**的上限。给 8192 时，
一条真实视频的拆解 prompt（96 句转录 + 多张关键帧 + 要求复杂 JSON）
把 token 全花在 reasoning 上 → **`content` 为空** → 报
`llm_cloud_invalid_response: 缺少 choices[0].message.content`。

### 修法

1. **`max_tokens` 做成可配**（本次新增）：`TREND_LLM_CLOUD_MAX_TOKENS`
   - 显式传入的 `num_predict` 优先 → 其次这个环境变量 → 最后默认 8192
2. **错误信息带上诊断**（本次新增）：现在会报
   ```
   llm_cloud_invalid_response (MiniMax-M4): 缺少 choices[0].message.content
   (finish_reason=length usage={...} reasoning_chars=5213 max_tokens=8192)
   ```
   —— `finish_reason=length` 一眼就能看出是被截断，不是返回格式不对。

**实测值**：`max_tokens=32768` 跑通完整拆解。

---

## 3. 完整环境变量

```bash
export TREND_LLM_PROVIDER=openai
export TREND_LLM_CLOUD_URL="https://api.minimax.chat/v1"
export TREND_LLM_CLOUD_KEY="$(security find-generic-password -a "$USER" -s "minimax-api-key" -w)"
export TREND_LLM_CLOUD_MODEL="MiniMax-M4"
export TREND_LLM_CLOUD_MAX_TOKENS=32768
export TREND_ASR_PROVIDER=local      # 或 cloud
node scripts/render-agent.mjs
```

**key 建议存钥匙串**，不写进 `.dev.vars`（那个文件在项目目录里，容易被提交）。

---

## 4. 端到端实测结果

素材：`https://v.douyin.com/AOKiDBd4KTM/`（usmile 色修牙膏，189.94 秒）

| 项 | 结果 |
|---|---|
| ASR（本地 mlx-whisper） | ✅ 96 句 |
| 钩子 | ✅ 「反常识」，强度 8 |
| 四拍 | ✅ 立靶子 / 假解决 / 真问题 / 落点 全齐 |
| 商品卡 / 品牌 | ✅ `product_pitch.brand = "usmile色修"`（话题标签直填生效） |
| FABE | ✅ 齐全（三种生物酶 / 专利甘氨酸 / 唾液激活后成膜 / 挂色演示），`is_cause_of_twist=true` |
| 合规风险 | ✅ 比本地 Ollama 细得多（具体指出「七天十倍美白效果」缺检测条件与对照） |
| 类目 | ⚠️ `未分类`（`rawMeta.category` 没输出，代码回落默认值） |
| **耗时** | ⚠️ **7 分 19 秒**（同素材本地 Ollama 约 2 分钟） |

⚠️ **字段位置别找错**：`brand` 在 `analysis.product_pitch.brand`，**不在** `analysis.video_meta.brand`。
我第一次验收就是在 `video_meta` 里找，误判成「brand 丢了」。

### 与本地 Ollama 的质量对比

| 维度 | 本地 qwen3.5-9b | MiniMax-M4 |
|---|---|---|
| 钩子/四拍 | ✅ | ✅ |
| 合规风险 | 笼统（「功效夸大」） | **具体**（逐条指出哪句话、有什么问题） |
| 价格锚定 | ✅ 抽到「买三支试试」 | 见第 5 节 |
| 耗时 | ~2 分钟 | 7 分 19 秒 |
| 成本 | 0 | 按 token 计费 |

---

## 5. 仍待查的问题

- **价格锚定（`price_anchor`）**：MiniMax 两轮都是空的，Ollama 抽到了「买三支试试」。
  合规风险却抽得很细，说明末段窗口本身是读到了的 —— 更像是**模型差异**或**信号过滤误伤**，
  需要把末段专项调用的原始输出打出来才能定位（当前失败路径不打原文）。
- **类目（`category`）**：`rawMeta.category` 没输出 → 代码回落「未分类」。
  本地 Ollama 会输出「美妆类」。要么提示词再强调一次，要么对类目也加独立小调用。
- **耗时**：7 分钟对生产不可接受（用户要等）。要优化：
  - 换 `MiniMax-M3.1-Flash`（Flash 系列 reasoning 少得多）
  - 或降 `max_tokens`（但会再被截断）
  - 或减少 LLM 调用次数
- **ASR 还没真实联调**（仍走本地 mlx-whisper）—— 缺一个云 ASR 的 key。

---

## 6. 踩过的坑清单

1. **`content` 为空 ≠ 接口坏了** —— 推理模型很常见，先看 `finish_reason`。
2. **测视觉要用内容确定的图** —— 杂乱截图会给出误导性结论。
3. **`extractJson` 对 `<think>` 前缀是鲁棒的**（实测三种形态都能正确提取最后的 JSON）。
4. **key 存钥匙串**，不落项目目录。
