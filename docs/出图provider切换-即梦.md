# 出图 provider 切换：本机 ComfyUI → 云端即梦

> 目标：同一套代码能在 **Linux 云服务器（2C4G）**上出图，
> 同时**本机开发行为完全不变**（默认仍是本机 ComfyUI，0 积分）。
>
> 背景：全云端媒体层已经做完 ASR / LLM 的 provider 解耦（提交 `fd6cd1e`），
> **出图是最后一个缺口** —— 云端 2C4G 跑不了扩散模型，出图必须走云 API。
> 用户已拍板：**出图走即梦**（`jimeng-novel` CLI）。
>
> 📌 **第三条通道**：后来又加了 **小云雀（pippit）** provider —— 即梦和小云雀是**同一个钱包**
> （同一账户、同一「个人空间 team_id=0」），但小云雀 CLI 更好用（显示名模型、无需画布概念），
> 而且即梦积分不刷新 → 小云雀可作为即梦的备份通道。
> 小云雀的完整说明见 **[出图provider切换-小云雀.md](出图provider切换-小云雀.md)**。
> 两条云端 provider 共用**同一套花钱闸、同一套 hash 算法、同一套退出码**。

---

## 0. 一句话原理

```
TREND_IMAGE_PROVIDER = comfy | jimeng   → scripts/gen_frames.py
```

**默认值就是旧行为**：不设任何变量 = 本机 ComfyUI（`scripts/gen_local_frames.py`），一个字节都不变。
只有显式切到 `jimeng` 才会走云端出图。

新入口 `scripts/gen_frames.py` 是**统一入口**：

```bash
python3 scripts/gen_frames.py --shotlist <json> --out <frames目录> [--shots S03,S05] [--provider comfy|jimeng]
```

- `comfy` → 委托现有的 `scripts/gen_local_frames.py`（**只做参数透传，不复制它的逻辑**）
- `jimeng` → 新写的即梦 provider（报价 → 批准 → 出图 → 落盘）

`scripts/run_comfy_batch.sh` 也改调这个统一入口（provider 默认 comfy，行为不变）。

---

## 1. 环境变量总表

| 变量 | 取值 | 默认 | 说明 |
|---|---|---|---|
| `TREND_IMAGE_PROVIDER` | `comfy` \| `jimeng` \| `pippit` | `comfy` | 出图后端。`comfy` = 本机 ComfyUI；`jimeng` = 即梦云端（**花积分**）；`pippit` = 小云雀云端（**花积分**，见[小云雀文档](出图provider切换-小云雀.md)） |
| `TREND_IMAGE_MODEL` | 即梦模型 key | `seedream_5.0` | Seedream 5.0 Lite = **3 积分/张**（最便宜）。`gpt_image_2_5_sunburst` = 2.5 Pro = 4 积分/张 |
| `TREND_IMAGE_PARAMS` | `k=v,k=v` | 自动 | 传给即梦的模型参数。默认按模型能力自动带 `ratio=16:9` |
| `TREND_IMAGE_CANVAS_DIR` | 目录 | `<out>.jimeng` | 即梦画布绑定目录（frames 目录的同级兄弟，不污染 frames、也不把 `.jimeng` 写进仓库根） |
| `TREND_IMAGE_APPROVED` | 16 位 hash | 空 | 批准 hash（自动流水线用；和 `--approved` 二选一，**hash 必须和当前清单对得上**） |
| `JIMENG_NOVEL_BIN` | 可执行文件路径 | `jimeng-novel` | 即梦 CLI 路径（自测里用假 CLI 顶替） |

非法 provider 值直接报错（`image_provider_invalid`），**绝不静默回落 comfy**。

---

## 2. 铁律：出图前必须报价 + 显式批准

即梦积分不刷新，**生成一次真花 3+ 分**。所以出图链路强制三步闸：

1. **报价**：对要出的每一镜跑 `jimeng-novel credit estimate`（**不扣费**），汇总总价。
2. **确认**：必须有显式批准（`--approved <hash>` 或 `TREND_IMAGE_APPROVED`）才继续。
   **没有批准 → 只打印报价然后退出（退出码 2），一分钱都不花。**
3. **出图**：批准之后才建画布、才 `node create` / `node run`。

### 退出码

| 码 | 含义 |
|---|---|
| 0 | 全部镜头成功 |
| 1 | 出错（CLI 失败、某一镜失败、配置非法……） |
| 2 | **需要批准**（只报价，没花钱） |
| 3 | **批准已失效**（hash 和当前清单对不上，清单变了） |

---

## 3. 批准 hash 怎么算（可自己复算）

hash = **出图清单的 sha256 前 16 位**。清单由脚本写进 `<canvas-dir>/plan.json`：

```json
{
  "provider": "jimeng",
  "model": "seedream_5.0",
  "params": ["ratio=16:9"],
  "shots": [
    { "id": "S01", "prompt_sha256": "56cfd70a…", "credits": 3 },
    { "id": "S02", "prompt_sha256": "d2fb74f5…", "credits": 3 }
  ],
  "total_credits": 6
}
```

计算口径（脚本每次都会把这条命令打印出来）：

```
sha256( json.dumps(plan, sort_keys=True, separators=(',',':'), ensure_ascii=False) )[:16]
```

自己复算：

```bash
python3 -c "import hashlib,json,sys;m=json.load(open(sys.argv[1]));print(hashlib.sha256(json.dumps(m,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf-8')).hexdigest()[:16])" <canvas-dir>/plan.json
```

**清单一变，旧批准立刻失效**：换模型、改参数、改提示词、增减镜数、服务端改价 —— 任何一项变了，
`prompt_sha256` / `credits` / `total_credits` 就变了 → hash 变了 → 用旧 hash 跑会被拒（退出码 3）。

---

## 4. 即梦 provider 的完整流程

```
scripts/gen_frames.py --provider jimeng --shotlist <json> --out <frames目录>
        │
        ├─ 1. 读分镜、挑镜（--shots 过滤，按 start 数值排序）
        │
        ├─ 2. 参数决策  model describe <model> → 支持 16:9 就带 ratio=16:9
        │                （模型不支持 → 明确报错，不静默降级）
        │
        ├─ 3. 报价      credit estimate --model M --model M … --type image   ← 不扣费
        │                + credit get（余额）
        │                → 每镜一行 + 合计
        │
        ├─ 4. 算 hash   plan.json ← 清单；hash = sha256(清单)[:16]
        │                打印报价表 + APPROVAL-HASH + 复算命令
        │
        ├─ 5. 闸门      没有 --approved → 打印报价、退出码 2（一分钱不花）
        │                hash 对不上 → 退出码 3（一分钱不花）
        │
        ├─ 6. 建画布    没有 .jimeng/config.json → jimeng-novel init --title <标题>
        │                （画布在 <canvas-dir>，默认 <out>.jimeng）
        │
        ├─ 7. 出图（逐镜）
        │                node create --key <shot_id> --type image --model <model> --prompt <提示词>
        │                node run    --key <shot_id> --wait 120 --out <临时目录>
        │                node result --key <shot_id> --wait 480 --out <临时目录>   ← 没完成就再执行一次
        │                （失败 → 明确报错退出，带镜号和 CLI 原始错误）
        │
        └─ 8. 落盘      全部镜头都成功才 move 到 <out>/<shot_id>.png
                         （失败时 frames 目录保持原样，不留残缺产物）
```

提示词**复用 `gen_local_frames.py` 的 `prompt_for(shot, shotlist)`**（style + shot.prompt + scene + negatives），
不另起一套 —— 两边口径永远一致。

---

## 5. 产物契约

`scripts/make_sample_from_frames.py` 的 `load_frames` 要求：

```python
candidate   = frames_dir / f"{shot['id']}.png"      # 首选
alternative = list(frames_dir.glob(f"{shot['id']}.*"))  # 兜底
```

所以文件名必须等于分镜里的 `shot['id']`（`S01` / `S02` …）。
即梦 provider 统一落成 **`<shot_id>.png`**（真 PNG，不是改名的 JPEG）。

---

## 6. 失败处理

| 场景 | 行为 |
|---|---|
| 某一镜 `node run` 返回 failed | 立刻报错退出，错误里带镜号 + CLI 原始错误，**跳过该镜不算成功** |
| 等超时仍未完成 | `node run` → `node result` → `node result`，三次都没完成就报错退出 |
| 中间产物 | 留在 `<canvas-dir>/work/<时间戳>-<pid>/`（失败时打印路径，便于排查），成功时自动清掉 |
| frames 目录 | **只有全部镜头成功才写入**，失败时一个字节都不动 |

---

## 7. 自测

```bash
node scripts/gen-frames-selftest.mjs      # 或 pnpm run test:frames
```

用**假 CLI**（`scripts/jimeng_mock_cli.py`，靠 PATH 覆盖）跑，
**不连真即梦、不花任何积分**，也不去打扰本机 ComfyUI。覆盖：

- provider 解析（默认 comfy / 切 jimeng / 非法值报错）
- comfy provider 委托 `gen_local_frames.py` 且参数原样透传
- 没有 `--approved` → 退出码非 0 + **一个 generate 都没提交**
- 报价按镜汇总、总价正确
- `--approved <hash>` → mock 收到正确的 create/run(/result) 序列 + 帧落成 `<id>.png`
- hash 失效 → 拒绝出图
- 某一镜失败 → 报错退出 + 不产出残缺的 frames 目录
- 批准 hash 用户自己可复算
- 产出的帧能被 `make_sample_from_frames.load_frames` 认出来
