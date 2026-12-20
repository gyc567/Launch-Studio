# 出图 provider 切换：本机 ComfyUI → 云端小云雀（pippit）

> 目标：在既有 **comfy（本机）/ 即梦（jimeng）** 之外，加第三条云端出图通道 **小云雀**。
>
> 为什么加：**即梦和小云雀是同一个钱包**（同一账户、同一「个人空间 team_id=0」），
> 但小云雀 CLI 更好用（**显示名模型**、无需画布概念），而且**即梦积分不刷新**。
> 小云雀是字节系另一条通道，能作为即梦的备份。
>
> 与即梦 provider 的关系：**平行**。共用同一套花钱闸、同一套 hash 算法、同一套退出码。

---

## 0. 一句话原理

```
TREND_IMAGE_PROVIDER = comfy | jimeng | pippit   → scripts/gen_frames.py
```

**默认值不变**：不设任何变量 = 本机 ComfyUI（`scripts/gen_local_frames.py`），一个字节都不变。
只有显式切到 `pippit` 才会走小云雀云端出图。

```bash
python3 scripts/gen_frames.py --provider pippit --shotlist <json> --out <frames目录> [--shots S03,S05]
```

> ⚠️ **本机自测期间余额只有 1 分**，一次真实出图（Seedream 5.0 Lite 2K = 6 分/张）会直接失败。
> `--plan` 只读不花钱，可以随便跑。

---

## 1. 环境变量总表

| 变量 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `TREND_IMAGE_PROVIDER` | `comfy` \| `jimeng` \| `pippit` | `comfy` | 出图后端。`pippit` = 小云雀云端（**花积分**） |
| `TREND_PIPPIT_MODEL` | 模型**显示名** | `Seedream 5.0 Lite` | ⚠️ 小云雀收显示名（如 `"图片模型 2.5 Pro"`），**不是**即梦那种 key，必须原样传 |
| `TREND_PIPPIT_PARAMS` | `k=v,k=v` | 自动 | 传给 `generate-image` 的参数。默认按 `model describe` 实查结果自动带 `ratio=2`（=16:9）+ 模型必填的 `resolution=2K` |
| `TREND_PIPPIT_CREDITS_PER_IMAGE` | 数字 | `6` | **每张积分单价（配置项，不是服务端报价）** —— 见第 4 节 |
| `TREND_PIPPIT_BIN` | 可执行文件路径 | `pippit-tool-cli` | 小云雀 CLI 路径（自测里用假 CLI 顶替） |
| `TREND_PIPPIT_WORK_DIR` | 目录 | `<out>.pippit` | 小云雀工作目录（plan.json / runs/*.json / work/*），frames 目录的同级兄弟 |
| `TREND_PIPPIT_POLL_ATTEMPTS` | 整数 | `3` | `query-result` 重查次数 |
| `TREND_PIPPIT_POLL_INTERVAL` | 整数（秒） | `20` | `query-result` 重查间隔 |
| `TREND_IMAGE_APPROVED` | 16 位 hash | 空 | 批准 hash（自动流水线用；和 `--approved` 二选一，**hash 必须和当前清单对得上**） |
| `TREND_PIPPIT_SOURCE` | 字符串 | 空 | 宿主来源标识（可选，仅统计用，CLI 不支持时省略） |

命令行覆盖：`--provider` / `--model` / `--param` / `--work-dir` / `--poll-attempts` /
`--poll-interval` / `--credits-per-image` / `--approved` / `--plan` / `--force`。

非法 provider 值直接报错（`image_provider_invalid`），**绝不静默回落 comfy**。

---

## 2. 🔴 铁律：两步走 + **重查不重提**

小云雀的出图是**两步走**：

```bash
# ① 提交（**一提交就扣费**）→ 拿到 thread_id / run_id
pippit-tool-cli generate-image \
  --model "Seedream 5.0 Lite" \
  --resolution 2K \
  --ratio 2 \
  --prompt "<提示词>"

# ② 查结果（**同一个 thread_id / run_id**，可重复执行，不重复扣费）
pippit-tool-cli query-result \
  --thread-id <thread_id> \
  --run-id <run_id> \
  --download-dir <目录>
```

**`generate-image` 一提交就扣费。** 所以：

> `query-result` 没就绪、下载失败、进程被 kill ——
> **必须重试 `query-result`（同一个 thread_id/run_id）**，
> **绝对不能重新调 `generate-image`**，否则**重复扣费**。
> 这是小云雀 CLI 最容易踩的坑。

### 代码里怎么保证的（三层）

| 层 | 机制 | 位置 |
|---|---|---|
| 1. 结构隔离 | 提交和轮询是**两个函数**：`pippit_submit_shot()` 每镜**只被调用一次**；轮询失败只会走 `pippit_poll_shot()` 的重试循环，那个函数**永远不会**调 `generate-image` | `scripts/gen_frames.py` |
| 2. 跨进程回执 | 提交成功后**立刻**把 `thread_id/run_id` 写进 `<work-dir>/runs/<shot_id>.json`；下次跑同一个 hash 时**复用旧任务只查不重提** | `save_pippit_run_state()` / `load_pippit_run_state()` |
| 3. 失败即停 | 某一镜失败 → 明确报错退出（退出码 1），**不产出残缺的 frames 目录**，并打印「用同一个 thread_id/run_id 继续查」的提示 | `run_pippit()` |

> ⚠️ 回执只在**模型 + 提示词指纹**都一致时才复用 —— 换模型或改提示词就是另一笔账，会重新提交。
> 想强制重出一张（**会再扣一次费**）用 `--force`（它会跳过回执复用）。

### 重试次数和间隔

默认 **3 次 × 20 秒**（`TREND_PIPPIT_POLL_ATTEMPTS` / `TREND_PIPPIT_POLL_INTERVAL`）。
重试**只**发生在 `query-result` 上，**永远不**重新提交。

`query-result` 的 `status` 处理（对齐小云雀官方契约）：

| status | 处理 |
|---|---|
| `succeeded` + `completed=true` | 取 `images[].output_path`，转 PNG 落盘 |
| `succeeded` 但没有产物 | 报错 `pippit_output_missing`（**不重新提交**） |
| `failed` / `canceled` | 报错 `pippit_run_failed`（**不重新提交**） |
| `input_required` / `interrupted` | 报错 `pippit_run_interrupted`（**不重新提交**） |
| `running` / `unknown` | **重查同一个 run**（默认 3 次 × 20 秒） |
| `error_message` 非空 | 报错 `pippit_query_failed` |

---

## 3. ratio / resolution **必须先查**

**不能猜** —— 每个模型支持的参数不一样：

```bash
# 有哪些模型（显示名）
pippit-tool-cli model list --type image

# 某个模型的参数（比例枚举、分辨率、上限）
pippit-tool-cli model describe "Seedream 5.0 Lite" --type image
```

`model describe` 返回的关键字段：

```jsonc
{
  "model": {
    "material_limits": { "total_limit": 50 },          // 一次生成上限
    "parameter_config": {
      "dimensions": [
        { "key": "resolution", "required_field": true, "default_value": "2K",
          "option_list": [ { "label": "2K", "value": "2K" } ] }   // ← 合法分辨率
      ]
    },
    "ratio": {
      "options": [0, 2, 3, 4, 5],                        // ← 合法比例**枚举**
      "option_labels": { "0": "adaptive", "2": "16:9", "3": "9:16", "4": "4:3", "5": "3:4" },
      "default": 2
    },
    "resolution": { "options": ["2K"], "default": "2K", "required_field": true }
  }
}
```

**坑：小云雀的 `--ratio` 收的是数字枚举，不是 "16:9"。**
`16:9` → `2`、`9:16` → `3`、`4:3` → `4`、`3:4` → `5`、`adaptive` → `0`。

本实现**自动**做了这件事：

1. 先 `model describe` 拿到能力；
2. 把想要的 `16:9` 通过 `ratio.option_labels` **映射**成枚举 `2`；
3. 模型不支持 → **明确报错**（`pippit_ratio_unsupported` / `pippit_resolution_unsupported`），
   **不静默降级**。例如 Seedream 5.0 Lite **只有 2K，没有 1K**；
4. 想手动指定就用 `--param`（和即梦 provider 同一套覆盖机制）：
   `--param ratio=2`、`--param resolution=2K`、`--param effort=<low|high>`；
   未知参数 → `pippit_param_unknown`（**不静默丢弃**）。

---

## 4. 💰 报价口径：**配置单价，不是服务端报价**

小云雀 CLI **没有 `credit estimate` 命令**（只有 `get-credit-balance`）。
所以本实现**不可能**拿到服务端报价，只能基于**本地配置的单价表**：

| 项 | 值 | 说明 |
|---|---|---|
| 单价来源 | `TREND_PIPPIT_CREDITS_PER_IMAGE` | **配置项**，默认 `6` |
| 默认值依据 | Seedream 5.0 Lite @ 2K = **6 积分/张** | **本机 2026-12-20 实测口径** |
| 报价公式 | 单价 × 镜数 | 例：3 镜 × 6 = 18 积分 |

> ⚠️ **这个数字是配置项，不是服务端报价。**
> 服务端涨价、换模型、换分辨率都会变，**以服务端实际扣费为准**。
> 报价只用来给人看规模、做批准闸，**不替代服务端扣费**。
> 换模型请自己同步改 `TREND_PIPPIT_CREDITS_PER_IMAGE`。

报价里**同时显示当前余额**（`get-credit-balance` → `total_remain_amount`）：

```
=== 小云雀出图报价（**配置单价，不是服务端报价**）===
  模型    Seedream 5.0 Lite
  参数    ratio=2 resolution=2K
  工作目录 /path/to/frames.pippit
  镜数    3
    S01        6 积分
    S02        6 积分
    S03        6 积分
  合计    18 积分（6 积分/张 × 3 镜）
  余额    1 积分
  ⚠ 余额不足（1 < 18）—— 是否放行由服务端决定，脚本不阻断
  单价来源 配置项 TREND_PIPPIT_CREDITS_PER_IMAGE
           Seedream 5.0 Lite @ 2K = 6 积分/张（本机 2026-12-20 实测口径）
           ⚠ 这是**配置单价，不是服务端报价**；服务端改价以服务端为准
  模型能力 ratio=0/2/3/4/5 resolution=2K 单次上限=50（model describe 实查）
  清单    /path/to/frames.pippit/plan.json
  APPROVAL-HASH  c2bd679d7a191933
  复算    python3 -c "…sha256…[:16]" /path/to/frames.pippit/plan.json
```

**余额不足只警告、不阻断** —— 是不是放行由服务端说了算，脚本不替服务端做主。

---

## 5. 批准 hash（和即梦**完全一致**）

小云雀和即梦共用**同一个清单结构**（只有 `provider` 字段的值不同）和**同一个 hash 算法**：

```json
{
  "provider": "pippit",
  "model": "Seedream 5.0 Lite",
  "params": ["ratio=2", "resolution=2K"],
  "shots": [
    { "id": "S01", "prompt_sha256": "…", "credits": 6 },
    { "id": "S02", "prompt_sha256": "…", "credits": 6 }
  ],
  "total_credits": 12
}
```

计算口径（即梦、小云雀一模一样）：

```
sha256( json.dumps(plan, sort_keys=True, separators=(',',':'), ensure_ascii=False) )[:16]
```

自己复算：

```bash
python3 -c "import hashlib,json,sys;m=json.load(open(sys.argv[1]));print(hashlib.sha256(json.dumps(m,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()[:16])" <work-dir>/plan.json
```

**清单一变，旧批准立刻失效**：换模型、改参数、改提示词、增减镜数、改单价 —— 任何一项变了
`prompt_sha256` / `credits` / `total_credits` 就变了 → hash 变了 → 用旧 hash 跑会被拒（退出码 3）。

### 退出码（和即梦一样）

| 码 | 含义 |
|---|---|
| 0 | 全部镜头成功 |
| 1 | 出错（CLI 失败、某一镜失败、模型/参数不合法……） |
| 2 | **需要批准**（只报价，没花钱） |
| 3 | **批准已失效**（hash 和当前清单对不上，清单变了） |

---

## 6. 小云雀 provider 的完整流程

```
scripts/gen_frames.py --provider pippit --shotlist <json> --out <frames目录>
        │
        ├─ 1. 读分镜、挑镜（--shots 过滤，按 start 数值排序；已有的图跳过）
        │
        ├─ 2. 查模型能力  model describe "<显示名>" --type image     ← 只读，不扣费
        │                → 合法 ratio 枚举 / 合法 resolution / 单次上限
        │                → 把 16:9 映射成数字枚举；不支持 → **明确报错**
        │
        ├─ 3. 报价      单价（TREND_PIPPIT_CREDITS_PER_IMAGE）× 镜数   ← **配置单价**
        │                + get-credit-balance（余额）
        │                → 每镜一行 + 合计 + 余额 + 余额不足警告
        │
        ├─ 4. 算 hash   plan.json ← 清单；hash = sha256(清单)[:16]（和即梦同一算法）
        │                打印报价表 + APPROVAL-HASH + 复算命令
        │
        ├─ 5. 闸门      没有 --approved → 打印报价、退出码 2（一分钱不花）
        │                hash 对不上 → 退出码 3（一分钱不花）
        │
        ├─ 6. 逐镜出图（两步走）
        │      6a. 提交  generate-image --model <显示名> --prompt <提示词>
        │                  --ratio <枚举> --resolution <值>
        │                  → thread_id / run_id → **立刻**写 runs/<shot_id>.json
        │                  （有同指纹的旧回执 → 跳过提交，直接复用 ← 不重复扣费）
        │      6b. 查结果 query-result --thread-id T --run-id R --download-dir <临时目录>
        │                  → 没就绪就**重查同一个 run**（默认 3 次 × 20 秒）
        │                  → **任何情况下都不重新调 generate-image**
        │
        └─ 7. 落盘      全部镜头都成功才 move 到 <out>/<shot_id>.png
                         （失败时 frames 目录保持原样，不留残缺产物）
```

提示词**复用 `gen_local_frames.py` 的 `prompt_for(shot, shotlist)`**（style + shot.prompt + scene + negatives），
不另起一套 —— 三条 provider 口径永远一致。

---

## 7. 产物契约

`scripts/make_sample_from_frames.py` 的 `load_frames` 要求：

```python
candidate   = frames_dir / f"{shot['id']}.png"          # 首选
alternative = list(frames_dir.glob(f"{shot['id']}.*"))  # 兜底
```

所以文件名必须等于分镜里的 `shot['id']`（`S01` / `S02` …）。
小云雀 provider 统一落成 **`<shot_id>.png`**（真 PNG，不是改名的 JPEG）。

---

## 8. 失败处理

| 场景 | 行为 |
|---|---|
| 某一镜 `generate-image` 失败 | 立刻报错退出，错误里带镜号，**跳过该镜不算成功** |
| `query-result` 一直 `running` | 重查同一个 run（默认 3 次 × 20 秒），仍不就绪 → `pippit_incomplete`（**不重新提交**） |
| `query-result` 报 `failed` | `pippit_run_failed`（**不重新提交**） |
| 任务成功但产物缺失 | `pippit_output_missing`（**不重新提交**）—— 用同一个 thread_id/run_id 再查 |
| 中间产物 | 留在 `<work-dir>/work/<时间戳>-<pid>/`（失败时打印路径，便于排查），成功时自动清掉 |
| frames 目录 | **只有全部镜头成功才写入**，失败时一个字节都不动 |
| 提交回执 | `<work-dir>/runs/<shot_id>.json` —— 下次同 hash 重跑时**只查不重提** |

---

## 9. 自测

```bash
node scripts/gen-frames-selftest.mjs      # 或 pnpm run test:frames
```

用**假 CLI**（`scripts/pippit_mock_cli.py`，靠 PATH 覆盖）跑，
**不连真小云雀、不花任何积分**，也不去打扰本机 ComfyUI。覆盖：

- provider 解析（`TREND_IMAGE_PROVIDER=pippit` / `--provider pippit` / 非法值报错）
- **没有 `--approved` → 退出码 2 + `generate-image` 调用数 = 0**（零扣费）
- 报价 = 单价 × 镜数，并显示余额；余额不足只警告不阻断
- `--approved <hash>` → `generate-image` 调用数 = 镜数（**每镜一次，不重复**）
- 参数来自 `model describe` 实查（ratio 是**数字枚举** 2、resolution 是 2K）
- **`query-result` 未就绪 → 重查同一个 run，`generate-image` 调用数仍是镜数**
- **中断后重跑复用提交回执 → `generate-image` 调用数 = 0**（不重复扣费）
- 产物落成 `<shot_id>.png`，能被 `make_sample_from_frames.load_frames` 认出来
- 某一镜失败 / run 失败 → 明确报错退出，**不产出残缺的 frames 目录**
- 模型不支持的分辨率 / 未知参数 → 明确报错（不静默降级、不静默丢弃）
- `plan.json` 记录 `provider: "pippit"`，hash 用户自己可复算
- **既有的 comfy / jimeng 17 项一项没挂**

---

## 10. 常见坑

| 坑 | 说明 |
|---|---|
| 模型名用 key 而不是显示名 | 小云雀 `--model` 收显示名（`"Seedream 5.0 Lite"`）。用错名字会报「未找到该图片模型名称」 |
| `--ratio` 写 `"16:9"` | 小云雀要数字枚举（`2`）。本实现自动映射，手写 `--param` 时也认 `"16:9"`，但直接调 CLI 必须写数字 |
| 下载失败就重新提交 | ❌ 重复扣费。正确做法是拿同一个 thread_id/run_id 再 `query-result` |
| 以为 `credit estimate` 能报价 | ❌ 小云雀没有这个命令。报价是**配置单价** |
| 余额 1 分还去出图 | 服务端会拒绝。本实现会先警告，但**阻断由服务端决定** |
| `TREND_IMAGE_PARAMS` 误用 | 那是**即梦**的参数。小云雀用 `TREND_PIPPIT_PARAMS`（或 `--param`） |
