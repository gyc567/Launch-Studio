#!/usr/bin/env python3
"""统一出图入口：comfy（本机 ComfyUI）/ jimeng（即梦云端）/ pippit（小云雀云端）。

用法：
    python3 scripts/gen_frames.py --shotlist <json> --out <frames目录> [--shots S03,S05]
    python3 scripts/gen_frames.py --provider jimeng --approved <hash>
    python3 scripts/gen_frames.py --provider pippit --approved <hash>

provider（读 TREND_IMAGE_PROVIDER，默认 comfy —— **本机现有行为一个字都不变**）：
    comfy    本机 ComfyUI，0 积分。委托 scripts/gen_local_frames.py（不复制它的逻辑）。
    jimeng   即梦云端出图，**花积分**。走 jimeng-novel CLI：
             报价 → 显式批准 → 出图 → 落盘，四步缺一不可。
    pippit   小云雀云端出图，**花积分**。走 pippit-tool-cli CLI：
             查模型参数 → 报价 → 显式批准 → **两步走**出图 → 落盘。
             即梦和小云雀是**同一个钱包**（同一账户、同一「个人空间 team_id=0」），
             小云雀 CLI 更好用（显示名模型、无需画布概念），可作为即梦的备份通道。

即梦模型（读 TREND_IMAGE_MODEL，默认 seedream_5.0 = Seedream 5.0 Lite = 3 积分/张）。
小云雀模型（读 TREND_PIPPIT_MODEL，默认 **Seedream 5.0 Lite**）——
⚠️ 小云雀的 `--model` 收的是**显示名**（"Seedream 5.0 Lite"），不是即梦那种 key，必须原样传。

环境变量：
    TREND_IMAGE_PROVIDER   comfy | jimeng | pippit   默认 comfy
    TREND_IMAGE_MODEL      即梦图片模型 key   默认 seedream_5.0
    TREND_IMAGE_PARAMS     即梦模型参数 k=v（逗号分隔）  默认按模型能力自动带 ratio=16:9
    TREND_IMAGE_CANVAS_DIR 即梦画布目录        默认 <out>.jimeng
    TREND_IMAGE_APPROVED   批准 hash（自动流水线用；和 --approved 二选一）
    JIMENG_NOVEL_BIN       即梦 CLI 路径       默认 jimeng-novel

    TREND_PIPPIT_MODEL     小云雀图片模型**显示名**  默认 Seedream 5.0 Lite
    TREND_PIPPIT_PARAMS    小云雀模型参数 k=v（逗号分隔）  默认按 model describe 实查结果自动带
    TREND_PIPPIT_CREDITS_PER_IMAGE 小云雀每张积分单价  默认 6
                           （**配置项，不是服务端报价** —— 小云雀 CLI 没有 credit estimate）
    TREND_PIPPIT_BIN       小云雀 CLI 路径       默认 pippit-tool-cli
    TREND_PIPPIT_WORK_DIR  小云雀工作目录        默认 <out>.pippit
    TREND_PIPPIT_POLL_ATTEMPTS  query-result 重查次数  默认 3
    TREND_PIPPIT_POLL_INTERVAL  query-result 重查间隔秒 默认 20

花钱闸（即梦 / 小云雀通用，铁律）：
    1. 先报价（jimeng 走服务端 `credit estimate`；pippit 走**配置单价 × 镜数**），汇总总价；
    2. 没有 `--approved <hash>`（也没有 TREND_IMAGE_APPROVED）就
       **只打印报价然后退出（退出码非 0），一分钱都不花**；
    3. hash = 出图清单（provider/模型/参数/每镜提示词指纹/每镜积分/合计）的 sha256 前 16 位，
       清单一变 hash 就变 → 旧批准自动失效；
       （pippit 与 jimeng **同一个 hash 算法**：同样的规范化 JSON + sha256[:16]）
    4. 某一镜失败 → 明确报错退出，**不产出残缺的 frames 目录**（先在临时目录攒齐再落盘）。

🔴 小云雀铁律：**下载失败要重查原任务，不要重新提交**。
    `generate-image` 一提交就扣费。`query-result` 没就绪/下载失败时，
    **只重试 query-result（同一个 thread_id/run_id）**，**绝不重新调 generate-image**。
    本实现在结构上保证：提交和轮询是两个函数，`submit_shot()` 每镜**只被调用一次**，
    轮询失败只会走 `poll_shot()` 的重试循环；提交成功后还会把 thread_id/run_id 写进
    `<work-dir>/runs/<shot_id>.json`，下次跑同一个 hash 时**复用旧任务只查不重提**。

产物契约（scripts/make_sample_from_frames.py 的 load_frames）：
    文件名必须等于 shotlist 里的 shot['id']，扩展名任意（本实现统一落成 <id>.png）。

画布绑定：
    即梦画布绑在 `--canvas-dir`（默认 **<out>.jimeng**，即 frames 目录的同级兄弟目录，
    不污染 frames 目录、也不把 .jimeng 写进仓库根）。没有 .jimeng/config.json 就先
    `jimeng-novel init --title <标题>`，之后所有即梦命令都在该目录下执行。

    小云雀**没有画布概念** —— 它的工作目录是 `--work-dir`（默认 **<out>.pippit**），
    放 plan.json / runs/*.json（提交回执）/ work/*（临时产物）。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PROVIDER_COMFY = "comfy"
PROVIDER_JIMENG = "jimeng"
PROVIDER_PIPPIT = "pippit"
PROVIDERS = (PROVIDER_COMFY, PROVIDER_JIMENG, PROVIDER_PIPPIT)

DEFAULT_SHOTLIST = "samples/ai-sample/shotlist.json"
DEFAULT_OUT = "samples/ai-sample/frames"
DEFAULT_IMAGE_MODEL = "seedream_5.0"
DEFAULT_RATIO = "16:9"
DEFAULT_RUN_WAIT = 120
DEFAULT_RESULT_WAIT = 480

# ── 小云雀（pippit）默认值 ────────────────────────────────────────────────
# ⚠️ 小云雀 CLI **没有 credit estimate**（只有 get-credit-balance），
#    所以下面的单价是**本机配置项**，不是服务端报价。
#    来源：Seedream 5.0 Lite @ 2K = **6 积分/张**（本机 2026-12-20 实测口径）。
#    服务端涨价/换模型都要自己改 TREND_PIPPIT_CREDITS_PER_IMAGE；
#    报价只是**预估**，真正的扣费由服务端说了算。
DEFAULT_PIPPIT_MODEL = "Seedream 5.0 Lite"
DEFAULT_PIPPIT_CREDITS_PER_IMAGE = 6
DEFAULT_PIPPIT_RATIO = "16:9"
DEFAULT_PIPPIT_POLL_ATTEMPTS = 3
DEFAULT_PIPPIT_POLL_INTERVAL = 20

# 小云雀 `--param k=v` → CLI flag 的映射（只有这三个维度是 generate-image 支持的）
PIPPIT_PARAM_FLAGS = {"ratio": "--ratio", "resolution": "--resolution", "effort": "--effort"}

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}

# 退出码
EXIT_OK = 0
EXIT_ERROR = 1
EXIT_NEEDS_APPROVAL = 2
EXIT_STALE_APPROVAL = 3


class ImageGenError(RuntimeError):
    """出图链路通用错误（消息里带原始输出，方便定位）。"""


class JimengError(ImageGenError):
    """即梦 CLI 调用失败（消息里带原始输出，方便定位）。"""


class PippitError(ImageGenError):
    """小云雀 CLI 调用失败（消息里带原始输出，方便定位）。"""


def log(message: str) -> None:
    print(message, flush=True)


def warn(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- #
# 通用                                                                         #
# --------------------------------------------------------------------------- #


def resolve_path(value: str) -> Path:
    """相对路径按仓库根解析（和 gen_local_frames.py 同一个口径）。"""
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = ROOT / path
    return path.resolve()


def resolve_provider(explicit: str | None = None) -> str:
    """读 TREND_IMAGE_PROVIDER；只认 comfy / jimeng / pippit，非法值直接报错（不静默回落）。"""
    raw = (explicit or os.environ.get("TREND_IMAGE_PROVIDER") or "").strip().lower()
    if not raw:
        return PROVIDER_COMFY
    if raw not in PROVIDERS:
        raise RuntimeError(
            "image_provider_invalid: TREND_IMAGE_PROVIDER 只能是 "
            f"comfy / jimeng / pippit（当前 {raw}）"
        )
    return raw


def resolve_model(explicit: str | None = None) -> str:
    """读 TREND_IMAGE_MODEL（即梦用）；默认 seedream_5.0（Seedream 5.0 Lite = 3 积分/张）。"""
    raw = (explicit or os.environ.get("TREND_IMAGE_MODEL") or "").strip()
    return raw or DEFAULT_IMAGE_MODEL


def resolve_pippit_model(explicit: str | None = None) -> str:
    """小云雀模型（读 TREND_PIPPIT_MODEL）。

    ⚠️ 小云雀的 `--model` 收的是**显示名**（"Seedream 5.0 Lite"、"图片模型 2.5 Pro"），
    不是即梦那种 key —— 必须原样传给 CLI，不能自己映射。
    """
    raw = (explicit or os.environ.get("TREND_PIPPIT_MODEL") or "").strip()
    return raw or DEFAULT_PIPPIT_MODEL


def resolve_pippit_unit_price(explicit: int | None = None) -> int:
    """小云雀每张积分单价（配置项，**不是服务端报价**）。

    小云雀 CLI 没有 `credit estimate`，只能自己配一个单价表。
    默认 6 = Seedream 5.0 Lite @ 2K（本机 2026-12-20 实测口径）。
    """
    if explicit is not None:
        return max(0, int(explicit))
    raw = (os.environ.get("TREND_PIPPIT_CREDITS_PER_IMAGE") or "").strip()
    if not raw:
        return DEFAULT_PIPPIT_CREDITS_PER_IMAGE
    try:
        return max(0, int(float(raw)))
    except (TypeError, ValueError) as exc:
        raise RuntimeError(
            f"pippit_credits_invalid: TREND_PIPPIT_CREDITS_PER_IMAGE 必须是数字（当前 {raw}）"
        ) from exc


def load_shotlist(path: Path) -> dict:
    if not path.exists():
        raise RuntimeError(f"shotlist_missing: 找不到分镜文件 {path}")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"shotlist_invalid: {path} 不是合法 JSON（{exc}）") from exc


def select_shots(shotlist: dict, wanted: str | None) -> list[dict]:
    """挑镜并按镜内时间排序。

    ⚠️ 必须按**数值**排序：start 在 shotlist 里是字符串（"9.00" / "24.00"），
    字符串排序会把 "24.00" 排到 "4.00" 前面，出图顺序整个乱掉。
    """
    shots = list(shotlist.get("shots") or [])
    if wanted:
        keys = {s.strip() for s in wanted.split(",") if s.strip()}
        shots = [s for s in shots if str(s.get("id")) in keys]
    shots.sort(key=lambda s: float(s.get("start", 0)))
    return shots


def build_prompts(shots: list[dict], shotlist: dict) -> dict[str, str]:
    """提示词复用 gen_local_frames.py 的 prompt_for（style + prompt + negatives）。

    刻意**不另起一套**：从 gen_local_frames 直接 import，两边口径永远一致。
    （放在函数里 import 是为了 comfy 路径不依赖 Pillow。）
    """
    try:
        from gen_local_frames import prompt_for  # noqa: PLC0415
    except ImportError as exc:
        raise RuntimeError(
            f"prompt_import_failed: 读不到 gen_local_frames.prompt_for（{exc}）—— 需要 Pillow"
        ) from exc

    return {str(shot["id"]): prompt_for(shot, shotlist) for shot in shots}


def frame_path(out_dir: Path, shot_id: str) -> Path | None:
    """帧是否存在（先看 <id>.png，再看 <id>.* —— 和 load_frames 的口径一致）。"""
    candidate = out_dir / f"{shot_id}.png"
    if candidate.exists():
        return candidate
    for match in sorted(out_dir.glob(f"{shot_id}.*")):
        if match.is_file():
            return match
    return None


# --------------------------------------------------------------------------- #
# comfy provider（本机，行为与从前完全一致）                                   #
# --------------------------------------------------------------------------- #


def run_comfy(args: argparse.Namespace) -> int:
    """委托 scripts/gen_local_frames.py 出图 —— 只做参数透传，不复制逻辑。"""
    script = Path(__file__).resolve().parent / "gen_local_frames.py"
    if not script.exists():
        raise RuntimeError(f"comfy_script_missing: 找不到 {script}")
    cmd = [
        sys.executable,
        str(script),
        "--shotlist",
        str(args.shotlist),
        "--out",
        str(args.out),
    ]
    if args.shots:
        cmd += ["--shots", args.shots]
    # 只在显式给了才透传，让 gen_local_frames.py 用自己的默认值（行为不变）
    if args.candidates is not None:
        cmd += ["--candidates", str(args.candidates)]
    if args.denoise is not None:
        cmd += ["--denoise", str(args.denoise)]
    if args.steps is not None:
        cmd += ["--steps", str(args.steps)]
    if args.force:
        cmd += ["--force"]
    log(f"→ provider=comfy（本机 ComfyUI，0 积分）：{' '.join(cmd[1:])}")
    return subprocess.run(cmd, cwd=str(ROOT)).returncode


# --------------------------------------------------------------------------- #
# 即梦 CLI 封装                                                                #
# --------------------------------------------------------------------------- #


def jimeng_bin(explicit: str | None = None) -> str:
    raw = (explicit or os.environ.get("JIMENG_NOVEL_BIN") or "").strip()
    return raw or "jimeng-novel"


def run_jimeng_cli(args: list[str], cwd: Path, timeout: int = 900) -> tuple[int, str, str]:
    cmd = [jimeng_bin(), *args]
    log(f"  $ jimeng-novel {' '.join(args[:6])}{' …' if len(args) > 6 else ''}")
    try:
        proc = subprocess.run(
            cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout
        )
    except FileNotFoundError as exc:
        raise JimengError(
            f"jimeng_cli_missing: 找不到 {jimeng_bin()}（装即梦 CLI，或用 JIMENG_NOVEL_BIN 指定路径）"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise JimengError(f"jimeng_timeout: {args[0]} 超过 {timeout}s 没返回") from exc
    return proc.returncode, proc.stdout, proc.stderr


def parse_envelope(text: str) -> dict | None:
    """解析即梦的 JSON 信封 {status,data,error,context}（容忍前置说明行）。"""
    text = (text or "").strip()
    if not text:
        return None
    try:
        payload = json.loads(text)
        return payload if isinstance(payload, dict) else None
    except json.JSONDecodeError:
        pass
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict) and "status" in payload:
            return payload
    return None


def format_error(payload: dict | None, code: int, out: str, err: str) -> str:
    error = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(error, dict):
        parts = [str(error.get(k)) for k in ("code", "message", "hint") if error.get(k)]
        if parts:
            return " / ".join(parts)
    if error:
        return str(error)
    tail = ((err or "") + "\n" + (out or "")).strip()
    return tail[-600:] or f"exit {code}"


def jimeng_call(args: list[str], cwd: Path, timeout: int = 900) -> dict:
    """跑一次即梦 CLI（-j --full），返回 data 段；失败即报错（带原始输出）。"""
    code, out, err = run_jimeng_cli([*args, "-j", "--full"], cwd, timeout)
    payload = parse_envelope(out)
    if payload is None:
        raise JimengError(
            f"jimeng_bad_output: {args[0]} 没有返回 JSON 信封\n{((err or '') + (out or ''))[-600:]}"
        )
    if code != 0 or payload.get("status") != "success":
        raise JimengError(f"jimeng_failed: {args[0]} → {format_error(payload, code, out, err)}")
    data = payload.get("data")
    if isinstance(data, dict):
        return data
    if isinstance(data, list):
        return {"items": data}
    return {}


def node_entries(data: dict) -> list[dict]:
    """从 node run/result 的返回里挑出节点条目。"""
    for field in ("items", "results", "nodes", "rows", "outputs"):
        value = data.get(field)
        if isinstance(value, list):
            return [item for item in value if isinstance(item, dict)]
    if "key" in data or "status" in data:
        return [data]
    return []


def node_status(data: dict, key: str) -> tuple[str, str | None]:
    """返回 (status, localPath)；status 取不到就是空串。"""
    for entry in node_entries(data):
        if str(entry.get("key") or "") != key:
            continue
        local = entry.get("localPath") or entry.get("local_path")
        return str(entry.get("status") or "").lower(), (str(local) if local else None)
    return "", None


def node_deducted(data: dict, key: str) -> int:
    """这一镜实际扣了多少积分（服务端返回的 credits.deducted）。"""
    for entry in node_entries(data):
        if str(entry.get("key") or "") != key:
            continue
        credits = entry.get("credits")
        if isinstance(credits, dict):
            try:
                return int(credits.get("deducted") or 0)
            except (TypeError, ValueError):
                return 0
        try:
            return int(credits or 0)
        except (TypeError, ValueError):
            return 0
    return 0


# --------------------------------------------------------------------------- #
# 报价 / 批准                                                                   #
# --------------------------------------------------------------------------- #


def estimate_price(
    model: str, count: int, params: list[str], cwd: Path
) -> tuple[list[int], dict]:
    """跑 `credit estimate` 报价（**不扣费**），返回每镜单价和原始 data 段。

    一镜一条报价：`--model` 重复 count 次，服务端按出现次数逐条返回。
    万一服务端去重了模型，就用单价 × 镜数兜底（并在输出里如实显示）。
    """
    args = ["credit", "estimate"]
    for _ in range(count):
        args += ["--model", model]
    args += ["--type", "image"]
    for item in params:
        args += ["--param", item]
    data = jimeng_call(args, cwd)
    items = [item for item in (data.get("items") or []) if isinstance(item, dict)]
    unit = 0
    for entry in items:
        if str(entry.get("modelId") or "") == model:
            unit = int(entry.get("estimatedCredits") or 0)
            break
    if not unit and items:
        unit = int(items[0].get("estimatedCredits") or 0)
    if not unit:
        raise JimengError("jimeng_estimate_failed: 报价没有返回积分单价（credit estimate 无输出）")
    if len(items) >= count:
        per_shot = [int(entry.get("estimatedCredits") or unit) for entry in items[:count]]
    else:
        per_shot = [unit] * count
    return per_shot, data


def credit_balance(cwd: Path) -> int | None:
    """余额（只用于展示；拿不到不影响出图）。"""
    try:
        data = jimeng_call(["credit", "get"], cwd)
    except JimengError:
        return None
    value = data.get("balance")
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def build_manifest(
    model: str,
    params: list[str],
    shots: list[dict],
    prompts: list[str],
    credits: list[int],
    provider: str = PROVIDER_JIMENG,
) -> dict:
    """出图清单 —— 批准 hash 的计算对象。

    包含 provider、模型、参数、每镜提示词的 sha256 指纹、每镜积分和合计。
    任何一项变了（换 provider/换模型/改提示词/改镜数/价格变了）→ hash 变 → 旧批准失效。

    ⚠️ 即梦和小云雀**共用这个清单结构**（只有 provider 字段的值不同），
    所以 hash 算法完全一致（同样的规范化 JSON + sha256[:16]）。
    """
    return {
        "provider": provider,
        "model": model,
        "params": list(params),
        "shots": [
            {
                "id": str(shot["id"]),
                "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
                "credits": int(credit),
            }
            for shot, prompt, credit in zip(shots, prompts, credits)
        ],
        "total_credits": int(sum(credits)),
    }


def manifest_hash(manifest: dict) -> str:
    """hash = 清单规范化 JSON 的 sha256 前 16 位。

    规范化：key 排序、分隔符无空格、ensure_ascii=False。
    用户可以自己复算（脚本会把复算命令打印出来）。
    """
    blob = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:16]


HASH_RECIPE = (
    "python3 -c \"import hashlib,json,sys;m=json.load(open(sys.argv[1]));"
    "print(hashlib.sha256(json.dumps(m,sort_keys=True,separators=(',',':'),"
    "ensure_ascii=False).encode('utf-8')).hexdigest()[:16])\" {plan}"
)


def print_quote(
    model: str,
    params: list[str],
    canvas_dir: Path,
    shots: list[dict],
    credits: list[int],
    estimate_data: dict,
    balance: int | None,
    approval_hash: str,
    plan_path: Path,
) -> None:
    total = sum(credits)
    price_status = str(estimate_data.get("priceStatus") or "")
    print("\n=== 即梦出图报价（credit estimate，不扣费）===")
    print(f"  模型    {model}")
    if params:
        print(f"  参数    {' '.join(params)}")
    print(f"  画布    {canvas_dir}")
    print(f"  镜数    {len(shots)}")
    for shot, credit in zip(shots, credits):
        print(f"    {str(shot['id']):<6} {credit:>5} 积分")
    print(f"  合计    {total} 积分")
    if balance is not None:
        print(f"  余额    {balance} 积分")
    if price_status:
        print(f"  计价    {price_status}")
    print(f"  清单    {plan_path}")
    print(f"  APPROVAL-HASH  {approval_hash}")
    print("  复算    " + HASH_RECIPE.format(plan=plan_path))


# --------------------------------------------------------------------------- #
# 即梦出图                                                                     #
# --------------------------------------------------------------------------- #


def model_ratios(model: str, cwd: Path) -> list[str]:
    """模型支持的比例（model describe，读取不扣费）。"""
    data = jimeng_call(["model", "describe", model], cwd)
    ratios = data.get("ratios")
    if isinstance(ratios, list):
        return [str(ratio) for ratio in ratios]
    return []


def resolve_params(model: str, explicit: list[str] | None, cwd: Path) -> list[str]:
    """决定传给 node create 的模型参数。

    默认带 ratio=16:9（成片是 1280×720，比例不对会被裁掉大半构图）。
    模型不支持 16:9 → **明确报错**，让调用方显式选比例，不静默降级。
    """
    if explicit:
        return list(explicit)
    env_params = (os.environ.get("TREND_IMAGE_PARAMS") or "").strip()
    if env_params:
        return [item.strip() for item in env_params.split(",") if item.strip()]
    try:
        ratios = model_ratios(model, cwd)
    except JimengError as exc:
        raise JimengError(
            f"{exc}\n（拿不到模型比例信息就不猜 ratio —— 用 --param ratio=16:9 显式指定可跳过检查）"
        ) from exc
    if not ratios:
        return []
    if DEFAULT_RATIO in ratios:
        return [f"ratio={DEFAULT_RATIO}"]
    raise JimengError(
        f"jimeng_ratio_unsupported: 模型 {model} 不支持 {DEFAULT_RATIO}"
        f"（可选 {'/'.join(ratios)}），用 --param ratio=<比例> 显式指定"
    )


def ensure_canvas(canvas_dir: Path, title: str) -> Path:
    """确保画布已绑定（没有 .jimeng/config.json 就 init 一次）。"""
    canvas_dir.mkdir(parents=True, exist_ok=True)
    config = canvas_dir / ".jimeng" / "config.json"
    if config.exists():
        return config
    log(f"→ 绑定即梦画布：{canvas_dir}（init --title {title}）")
    jimeng_call(["init", "--title", title], canvas_dir)
    if not config.exists():
        raise JimengError(f"jimeng_init_failed: init 之后仍然没有 {config}")
    return config


def find_produced(staging: Path, key: str, local: str | None) -> Path:
    """找到 CLI 下载下来的那张图。"""
    if local:
        candidate = Path(local)
        if candidate.exists():
            return candidate
    for ext in sorted(IMAGE_EXTS):
        candidate = staging / f"{key}{ext}"
        if candidate.exists():
            return candidate
    matches = sorted(
        path
        for path in staging.glob(f"{key}.*")
        if path.is_file() and path.suffix.lower() in IMAGE_EXTS
    )
    if matches:
        return matches[0]
    images = sorted(
        path
        for path in staging.glob("*")
        if path.is_file() and path.suffix.lower() in IMAGE_EXTS
    )
    if len(images) == 1:
        return images[0]
    raise JimengError(f"jimeng_output_missing: {key} 没有产出图片（{staging}）")


def to_png(src: Path, dst: Path) -> Path:
    """统一转成真 PNG（frames 契约认 <id>.png）。"""
    try:
        from PIL import Image  # noqa: PLC0415
    except ImportError as exc:
        raise ImageGenError("pillow_missing: 需要 Pillow 把云端产物转成 PNG") from exc
    try:
        with Image.open(src) as img:
            img.convert("RGB").save(dst, format="PNG")
    except Exception as exc:  # noqa: BLE001
        raise ImageGenError(f"image_convert_failed: {src} 不是可读的图片（{exc}）") from exc
    return dst


def generate_shot(
    key: str,
    prompt: str,
    model: str,
    params: list[str],
    staging: Path,
    run_wait: int,
    result_wait: int,
    canvas_dir: Path,
) -> tuple[Path, int]:
    """出一镜：node create → node run →（没完成就）node result →（再没完成就）node result。

    返回 (落好的 PNG 路径, 这一镜实际扣的积分)。失败即抛 JimengError（带镜号）。
    """
    param_args: list[str] = []
    for item in params:
        param_args += ["--param", item]
    jimeng_call(
        [
            "node",
            "create",
            "--key",
            key,
            "--type",
            "image",
            "--model",
            model,
            "--prompt",
            prompt,
            *param_args,
        ],
        canvas_dir,
    )

    out_arg = str(staging) + os.sep
    data = jimeng_call(
        ["node", "run", "--key", key, "--wait", str(run_wait), "--out", out_arg],
        canvas_dir,
        timeout=run_wait + 180,
    )
    status, local = node_status(data, key)
    deducted = node_deducted(data, key)
    if status == "failed":
        raise JimengError(f"jimeng_run_failed: {key} 生成失败")
    if status != "succeeded":
        # 没完成就查结果（node result 可重复执行，不会重复扣费）
        for _ in range(2):
            data = jimeng_call(
                ["node", "result", "--key", key, "--wait", str(result_wait), "--out", out_arg],
                canvas_dir,
                timeout=result_wait + 180,
            )
            status, local = node_status(data, key)
            deducted = node_deducted(data, key) or deducted
            if status == "succeeded":
                break
            if status == "failed":
                raise JimengError(f"jimeng_run_failed: {key} 生成失败")
    if status != "succeeded":
        raise JimengError(
            f"jimeng_incomplete: {key} 等待 {run_wait}s + {result_wait}s ×2 仍未完成"
            f"（status={status or 'unknown'}）"
        )
    source = find_produced(staging, key, local)
    return to_png(source, staging / f"{key}.png"), deducted


def run_jimeng(args: argparse.Namespace) -> int:
    """即梦 provider：报价 → 批准 → 出图 → 落盘。"""
    shotlist = load_shotlist(args.shotlist)
    shots = select_shots(shotlist, args.shots)
    if not shots:
        warn("❌ 没有匹配到任何镜")
        return EXIT_ERROR

    out_dir: Path = args.out
    todo = [shot for shot in shots if args.force or frame_path(out_dir, str(shot["id"])) is None]
    todo_ids = {str(shot["id"]) for shot in todo}
    skipped = [shot for shot in shots if str(shot["id"]) not in todo_ids]
    if skipped:
        log(f"→ 已有图跳过：{' '.join(str(shot['id']) for shot in skipped)}（要重出加 --force）")
    if not todo:
        log("→ 没有需要出图的镜，全部已存在")
        return EXIT_OK

    model = resolve_model(args.model)
    canvas_dir: Path = args.canvas_dir
    title = str(shotlist.get("title") or "TrendLab 出图").strip() or "TrendLab 出图"
    canvas_dir.mkdir(parents=True, exist_ok=True)

    params = resolve_params(model, args.param, canvas_dir)

    prompts = build_prompts(todo, shotlist)
    prompt_list = [prompts[str(shot["id"])] for shot in todo]

    # ① 报价（credit estimate，不扣费；按模型报价，不需要先建画布）
    credits, estimate_data = estimate_price(model, len(todo), params, canvas_dir)
    balance = credit_balance(canvas_dir)

    # ② 批准 hash
    manifest = build_manifest(model, params, todo, prompt_list, credits)
    approval_hash = manifest_hash(manifest)
    plan_path = canvas_dir / "plan.json"
    plan_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print_quote(
        model, params, canvas_dir, todo, credits, estimate_data, balance, approval_hash, plan_path
    )

    if args.plan:
        log("\n--plan：只报价，不出图（没有花任何积分）")
        return EXIT_OK
    # 批准可以走命令行 --approved，也可以走环境变量 TREND_IMAGE_APPROVED
    # （自动流水线用；**hash 必须和当前清单对得上**，旧值一样会被拒）。
    approved = (args.approved or os.environ.get("TREND_IMAGE_APPROVED") or "").strip()
    if not approved:
        warn(
            "\n❌ 没有 --approved <hash>：按铁律一分钱都不花。\n"
            f"   带 --approved {approval_hash} 重跑同一条命令即可出图。"
        )
        return EXIT_NEEDS_APPROVAL
    if approved.lower() != approval_hash:
        warn(
            "\n❌ 批准已失效：--approved 与当前清单的 hash 不一致"
            "（清单变了 —— 换模型/改提示词/价格变了都会变）。\n"
            f"   当前 hash 是 {approval_hash}，请用它重新批准。"
        )
        return EXIT_STALE_APPROVAL

    # ③ 绑定画布（**批准之后才建**，没批准不留服务端垃圾）
    ensure_canvas(canvas_dir, title)

    # ④ 出图（先在临时目录攒齐，全成了才落盘 → 不产出残缺的 frames 目录）
    staging = canvas_dir / "work" / f"{int(time.time())}-{os.getpid()}"
    staging.mkdir(parents=True, exist_ok=True)
    produced: dict[str, Path] = {}
    deducted_total = 0
    complete = False
    try:
        for shot in todo:
            shot_id = str(shot["id"])
            log(f"→ 出图 {shot_id}（{model}）…")
            try:
                png, deducted = generate_shot(
                    shot_id,
                    prompts[shot_id],
                    model,
                    params,
                    staging,
                    args.run_wait,
                    args.result_wait,
                    canvas_dir,
                )
            except JimengError as exc:
                warn(f"❌ {shot_id} 失败：{exc}")
                warn(f"   中间产物在 {staging}（frames 目录没有被改动）")
                return EXIT_ERROR
            produced[shot_id] = png
            deducted_total += deducted
        complete = True
    finally:
        # ⚠️ 只有**全部镜头都成功**才落盘 —— 失败时不产出残缺的 frames 目录。
        if complete:
            out_dir.mkdir(parents=True, exist_ok=True)
            for shot_id, png in produced.items():
                shutil.move(str(png), str(out_dir / f"{shot_id}.png"))
            shutil.rmtree(staging, ignore_errors=True)

    log("\n=== 汇总 ===")
    for shot in todo:
        shot_id = str(shot["id"])
        log(f"  ✓ {shot_id} → {out_dir / (shot_id + '.png')}")
    log(f"  共 {len(todo)} 镜，报价合计 {sum(credits)} 积分")
    log(f"  服务端返回的实际扣费 {deducted_total} 积分")
    return EXIT_OK


# --------------------------------------------------------------------------- #
# 小云雀（pippit）CLI 封装                                                     #
# --------------------------------------------------------------------------- #


def pippit_bin(explicit: str | None = None) -> str:
    """小云雀 CLI 路径（默认 TREND_PIPPIT_BIN 或 pippit-tool-cli）。"""
    raw = (explicit or os.environ.get("TREND_PIPPIT_BIN") or "").strip()
    return raw or "pippit-tool-cli"


def _pippit_log_args(args: list[str]) -> str:
    """日志里把提示词截断（避免刷屏）。"""
    shown = list(args)
    for index, item in enumerate(shown):
        if item == "--prompt" and index + 1 < len(shown):
            prompt = shown[index + 1]
            shown[index + 1] = f"{prompt[:40]}…" if len(prompt) > 40 else prompt
    return " ".join(shown)


def run_pippit_cli(args: list[str], timeout: int = 180) -> tuple[int, str, str]:
    cmd = [pippit_bin(), *args]
    log(f"  $ pippit-tool-cli {_pippit_log_args(args)}")
    try:
        proc = subprocess.run(
            cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=timeout
        )
    except FileNotFoundError as exc:
        raise PippitError(
            f"pippit_cli_missing: 找不到 {pippit_bin()}（装小云雀 CLI，或用 TREND_PIPPIT_BIN 指定路径）"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise PippitError(f"pippit_timeout: {args[0]} 超过 {timeout}s 没返回") from exc
    return proc.returncode, proc.stdout, proc.stderr


def parse_json_payload(text: str) -> dict | None:
    """解析小云雀 CLI 的 JSON 输出（容忍前置的人话行）。

    小云雀的 stdout **不一定**是纯 JSON，余额命令就是两行：
        本次空间：个人空间（team_id=0）；积分账户：个人
        {"total_remain_amount":"1"}
    所以先整体试一次，再逐行找最后一个能解析的 JSON 对象。
    """
    text = (text or "").strip()
    if not text:
        return None
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        payload = None
    else:
        if isinstance(payload, dict):
            return payload
        if isinstance(payload, list):
            return {"items": payload}
    found: dict | None = None
    for line in text.splitlines():
        line = line.strip()
        if not (line.startswith("{") or line.startswith("[")):
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            found = parsed
        elif isinstance(parsed, list):
            found = {"items": parsed}
    return found


def pippit_error_message(payload: dict, code: int, out: str, err: str) -> str:
    """从小云雀的返回里抽出人话错误。"""
    for key in ("error_message", "error", "errmsg", "message", "fail_reason"):
        value = payload.get(key)
        if not value:
            continue
        if isinstance(value, dict):
            parts = [str(value.get(k)) for k in ("code", "message", "hint") if value.get(k)]
            if parts:
                return " / ".join(parts)
            continue
        return str(value)
    tail = ((err or "") + "\n" + (out or "")).strip()
    return tail[-600:] or f"exit {code}"


def pippit_call(args: list[str], timeout: int = 180) -> dict:
    """跑一次小云雀 CLI，返回解析后的 JSON 对象；失败即报错（带原始输出）。

    ⚠️ query-result 的「任务没就绪 / 任务失败」是**正常返回**（status 字段），
    不是 CLI 调用失败 —— 所以这里只在退出码非 0 或输出不是 JSON 时报错。
    """
    code, out, err = run_pippit_cli(args, timeout)
    payload = parse_json_payload(out)
    if payload is None:
        raise PippitError(
            f"pippit_bad_output: {args[0]} 没有返回 JSON\n{((err or '') + (out or ''))[-600:]}"
        )
    if code != 0:
        raise PippitError(
            f"pippit_failed: {args[0]} → {pippit_error_message(payload, code, out, err)}"
        )
    return payload


# --------------------------------------------------------------------------- #
# 小云雀：模型能力（model describe，只读不扣费）                                #
# --------------------------------------------------------------------------- #


def pippit_model_config(model: str) -> dict:
    """model describe —— **只读不扣费**，返回模型能力（比例/分辨率/单次上限）。

    ⚠️ 小云雀的 `--model` 收**显示名**，不是 key。名字不对这里就会失败，
    不会「猜一个模型」—— 先 `pippit-tool-cli model list --type image` 查名字。
    """
    try:
        payload = pippit_call(["model", "describe", model, "--type", "image"])
    except PippitError as exc:
        # 小云雀对未知模型名回的是人话（不是 JSON）—— 原样带出来，方便定位
        raise PippitError(
            f"pippit_model_unknown: 模型 {model} 查不到能力信息 —— "
            "用 `pippit-tool-cli model list --type image` 查**显示名**并原样传\n"
            f"  {exc}"
        ) from exc
    info = payload.get("model")
    if not isinstance(info, dict):
        raise PippitError(
            f"pippit_model_unknown: 模型 {model} 没有返回能力信息"
            "（用 `pippit-tool-cli model list --type image` 查显示名）"
        )
    return info


def pippit_param_options(config: dict, key: str) -> list[str]:
    """从 model describe 的返回里抽出某个参数维度的合法取值（去重保序）。"""
    values: list[str] = []
    param_config = config.get("parameter_config")
    if isinstance(param_config, dict):
        for dim in param_config.get("dimensions") or []:
            if not isinstance(dim, dict) or str(dim.get("key")) != key:
                continue
            for opt in dim.get("option_list") or []:
                value = opt.get("value") if isinstance(opt, dict) else opt
                if value is not None:
                    values.append(str(value))
    top = config.get(key)
    if isinstance(top, dict):
        for opt in top.get("options") or []:
            values.append(str(opt))
    seen: set[str] = set()
    ordered: list[str] = []
    for value in values:
        if value not in seen:
            seen.add(value)
            ordered.append(value)
    return ordered


def pippit_ratio_labels(config: dict) -> dict[str, str]:
    """比例枚举 → 比例含义（{"2": "16:9", ...}）。"""
    ratio = config.get("ratio")
    if not isinstance(ratio, dict):
        return {}
    labels = ratio.get("option_labels")
    if not isinstance(labels, dict):
        return {}
    return {str(key): str(value) for key, value in labels.items()}


def pippit_ratio_enum(config: dict, model: str, wanted: str) -> str:
    """把「16:9」这种比例含义映射成小云雀要的**数字枚举**（--ratio 收数字）。

    映射来自 model describe 的 ratio.option_labels；
    模型不支持 → **明确报错**（不静默降级，可用 --param ratio=<枚举> 显式指定）。
    """
    wanted = (wanted or "").strip().lower()
    for enum, label in pippit_ratio_labels(config).items():
        if label.strip().lower() == wanted:
            return enum
    options = pippit_param_options(config, "ratio")
    if wanted in options:
        return wanted
    known = "、".join(
        f"{enum}={label}" for enum, label in sorted(pippit_ratio_labels(config).items())
    )
    raise PippitError(
        f"pippit_ratio_unsupported: 模型 {model} 不支持比例 {wanted}"
        f"（model describe 实查：{known or '无'}），用 --param ratio=<枚举> 显式指定"
    )


def pippit_resolution_default(config: dict) -> str | None:
    """模型**声明必填**的分辨率默认值（没有就返回 None —— 不自己编）。"""
    top = config.get("resolution")
    if isinstance(top, dict) and top.get("required_field"):
        value = top.get("default")
        if value:
            return str(value)
    param_config = config.get("parameter_config")
    if isinstance(param_config, dict):
        for dim in param_config.get("dimensions") or []:
            if (
                isinstance(dim, dict)
                and str(dim.get("key")) == "resolution"
                and dim.get("required_field")
            ):
                value = dim.get("default_value")
                if value:
                    return str(value)
    return None


def resolve_pippit_params(model: str, config: dict, explicit: list[str] | None) -> list[str]:
    """决定传给 `generate-image` 的模型参数（**先 model describe 查，再用**）。

    覆盖机制和即梦 provider 同一套：
      1. 显式 `--param k=v` 优先；
      2. 其次 `TREND_PIPPIT_PARAMS`；
      3. 都没有 → 按实查结果自动带 ratio=16:9（映射成数字枚举），
         以及模型**声明必填**的分辨率（用模型自己的默认值）。

    模型不支持某个参数 → **明确报错**（不静默降级）。
    """
    if explicit:
        raw_items = [item for item in explicit if item.strip()]
    else:
        env_params = (os.environ.get("TREND_PIPPIT_PARAMS") or "").strip()
        raw_items = [item.strip() for item in env_params.split(",") if item.strip()]

    if not raw_items:
        raw_items = [f"ratio={pippit_ratio_enum(config, model, DEFAULT_PIPPIT_RATIO)}"]
        resolution = pippit_resolution_default(config)
        if resolution:
            raw_items.append(f"resolution={resolution}")

    normalized: list[str] = []
    for item in raw_items:
        if "=" not in item:
            raise PippitError(f"pippit_param_invalid: --param 必须是 k=v（当前 {item}）")
        key, value = item.split("=", 1)
        key = key.strip()
        value = value.strip()
        if key not in PIPPIT_PARAM_FLAGS:
            raise PippitError(
                f"pippit_param_unknown: 小云雀 generate-image 不支持参数 {key}"
                f"（可用 {'/'.join(sorted(PIPPIT_PARAM_FLAGS))}）"
            )
        if key == "ratio":
            value = pippit_ratio_enum(config, model, value)
        elif key == "resolution":
            options = pippit_param_options(config, "resolution")
            match = next((opt for opt in options if opt.upper() == value.upper()), None)
            if not match:
                raise PippitError(
                    f"pippit_resolution_unsupported: 模型 {model} 不支持分辨率 {value}"
                    f"（model describe 实查：{'/'.join(options) or '无'}）"
                )
            value = match
        elif key == "effort":
            options = pippit_param_options(config, "effort")
            match = next((opt for opt in options if opt.lower() == value.lower()), None)
            if not match:
                raise PippitError(
                    f"pippit_effort_unsupported: 模型 {model} 不支持推理强度 {value}"
                    f"（model describe 实查：{'/'.join(options) or '该模型没有 effort 维度'}）"
                )
            value = match
        normalized.append(f"{key}={value}")
    return normalized


# --------------------------------------------------------------------------- #
# 小云雀：报价 / 批准                                                          #
# --------------------------------------------------------------------------- #


def pippit_credit_balance() -> int | None:
    """余额（只读；拿不到不影响出图）。"""
    try:
        payload = pippit_call(["get-credit-balance"])
    except PippitError:
        return None
    for key in ("total_remain_amount", "remain_amount", "balance", "amount"):
        if key in payload:
            try:
                return int(float(payload[key]))
            except (TypeError, ValueError):
                continue
    return None


def print_pippit_quote(
    model: str,
    params: list[str],
    work_dir: Path,
    shots: list[dict],
    credits: list[int],
    unit: int,
    balance: int | None,
    config: dict,
    approval_hash: str,
    plan_path: Path,
) -> None:
    """打印小云雀报价。

    ⚠️ 小云雀 CLI **没有 credit estimate** —— 这里的单价是**配置项**，
    不是服务端报价。报价只用来给人看规模、做批准闸，不替代服务端扣费。
    """
    total = sum(credits)
    print("\n=== 小云雀出图报价（**配置单价，不是服务端报价**）===")
    print(f"  模型    {model}")
    if params:
        print(f"  参数    {' '.join(params)}")
    print(f"  工作目录 {work_dir}")
    print(f"  镜数    {len(shots)}")
    for shot, credit in zip(shots, credits):
        print(f"    {str(shot['id']):<6} {credit:>5} 积分")
    print(f"  合计    {total} 积分（{unit} 积分/张 × {len(shots)} 镜）")
    if balance is not None:
        print(f"  余额    {balance} 积分")
        if balance < total:
            print(
                f"  ⚠ 余额不足（{balance} < {total}）—— 是否放行由服务端决定，脚本不阻断"
            )
    print("  单价来源 配置项 TREND_PIPPIT_CREDITS_PER_IMAGE")
    print(
        f"           Seedream 5.0 Lite @ 2K = {DEFAULT_PIPPIT_CREDITS_PER_IMAGE} 积分/张"
        "（本机 2026-12-20 实测口径）"
    )
    print("           ⚠ 这是**配置单价，不是服务端报价**；服务端改价以服务端为准")
    ratio_opts = "/".join(pippit_param_options(config, "ratio")) or "无"
    res_opts = "/".join(pippit_param_options(config, "resolution")) or "无"
    limits = config.get("material_limits")
    limit = limits.get("total_limit") if isinstance(limits, dict) else None
    capability = f"  模型能力 ratio={ratio_opts} resolution={res_opts}"
    if limit:
        capability += f" 单次上限={limit}"
    print(capability + "（model describe 实查）")
    print(f"  清单    {plan_path}")
    print(f"  APPROVAL-HASH  {approval_hash}")
    print("  复算    " + HASH_RECIPE.format(plan=plan_path))


# --------------------------------------------------------------------------- #
# 小云雀：两步走（提交 → 查结果）                                               #
# --------------------------------------------------------------------------- #


def pippit_submit_shot(
    shot_id: str,
    prompt: str,
    model: str,
    params: list[str],
) -> tuple[str, str]:
    """**提交一次**出图，返回 (thread_id, run_id)。

    🔴 铁律：这一函数**每镜只允许调用一次** —— `generate-image` 一提交就扣费。
    下载失败 / 没就绪 → 一律走 poll_shot() 重查，**绝不重新提交**。
    """
    args = ["generate-image", "--model", model, "--prompt", prompt]
    for item in params:
        key, value = item.split("=", 1)
        args += [PIPPIT_PARAM_FLAGS[key], value]
    source = (os.environ.get("TREND_PIPPIT_SOURCE") or "").strip()
    if source:
        args += ["--source", source]
    payload = pippit_call(args, timeout=300)
    thread_id = str(payload.get("thread_id") or "").strip()
    run_id = str(payload.get("run_id") or "").strip()
    if not thread_id or not run_id:
        raise PippitError(
            f"pippit_submit_failed: {shot_id} 提交后没返回 thread_id/run_id"
            f"（{json.dumps(payload, ensure_ascii=False)[:300]}）"
        )
    link = str(payload.get("web_thread_link") or "").strip()
    if link:
        log(f"  · 任务链接 {link}")
    return thread_id, run_id


def pippit_find_output(download_dir: Path, payload: dict) -> Path | None:
    """从 query-result 的返回里找到下载好的那张图。

    download_dir 是**这一镜专属**的下载目录（staging/<shot_id>）——
    所以"目录里唯一的图片"这个兜底是精确的，不会认错别的镜的产物。
    """
    images = payload.get("images")
    if isinstance(images, list):
        for item in images:
            if not isinstance(item, dict):
                continue
            raw = str(item.get("output_path") or "").strip()
            if not raw:
                continue
            path = Path(raw).expanduser()
            candidates = [path] if path.is_absolute() else [ROOT / path, download_dir / path.name]
            for candidate in candidates:
                if candidate.exists() and candidate.is_file():
                    return candidate
    # 兜底：下载目录里唯一的图片
    files = sorted(
        item for item in download_dir.glob("*") if item.is_file() and item.suffix.lower() in IMAGE_EXTS
    )
    if len(files) == 1:
        return files[0]
    return None


def pippit_poll_shot(
    shot_id: str,
    thread_id: str,
    run_id: str,
    download_dir: Path,
    attempts: int,
    interval: int,
) -> Path:
    """查**同一个 run** 的结果并下载图片。

    🔴 **只重查，绝不重新提交**：这个函数永远不会调 generate-image。
    没就绪就按 attempts × interval 重查同一个 thread_id/run_id。
    """
    attempts = max(1, int(attempts))
    download_dir.mkdir(parents=True, exist_ok=True)
    status = "unknown"
    error_message = ""
    for attempt in range(1, attempts + 1):
        payload = pippit_call(
            [
                "query-result",
                "--thread-id",
                thread_id,
                "--run-id",
                run_id,
                "--download-dir",
                str(download_dir),
            ]
        )
        status = str(payload.get("status") or "").lower()
        error_message = str(payload.get("error_message") or "").strip()
        if status in ("failed", "canceled"):
            raise PippitError(
                f"pippit_run_failed: {shot_id} 生成失败（status={status}）"
                + (f"：{error_message}" if error_message else "")
            )
        if status in ("input_required", "interrupted"):
            raise PippitError(
                f"pippit_run_interrupted: {shot_id} 需要人工介入（status={status}）—— 不会重新提交"
            )
        if status == "succeeded":
            source = pippit_find_output(download_dir, payload)
            if source is None:
                raise PippitError(
                    f"pippit_output_missing: {shot_id} 任务成功但没有产物（{download_dir}）"
                    + (f"：{error_message}" if error_message else "")
                    + " —— **不会重新提交**，请用同一个 thread_id/run_id 再查一次"
                )
            return source
        if error_message:
            raise PippitError(f"pippit_query_failed: {shot_id} 查询报错：{error_message}")
        if attempt < attempts:
            log(
                f"  … {shot_id} 还没就绪（status={status or 'unknown'}），"
                f"{interval}s 后重查同一个 run（第 {attempt}/{attempts} 次）"
            )
            if interval > 0:
                time.sleep(interval)
    raise PippitError(
        f"pippit_incomplete: {shot_id} 重查 {attempts} 次仍未就绪（status={status or 'unknown'}）"
        f" —— thread_id={thread_id} run_id={run_id}（**没有重新提交，没有重复扣费**）"
    )


def pippit_run_state_path(work_dir: Path, shot_id: str) -> Path:
    return work_dir / "runs" / f"{shot_id}.json"


def load_pippit_run_state(
    work_dir: Path, shot_id: str, model: str, prompt_sha: str
) -> tuple[str, str] | None:
    """读上一轮提交的回执（thread_id/run_id）。

    作用：**跨进程也不重复扣费** —— 上次提交过、这轮还没落盘的镜，
    复用旧任务只查结果，绝不重新调 generate-image。
    模型或提示词变了 → 回执作废（那是另一笔账）。
    """
    path = pippit_run_state_path(work_dir, shot_id)
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    if not isinstance(state, dict):
        return None
    if str(state.get("model") or "") != model:
        return None
    if str(state.get("prompt_sha256") or "") != prompt_sha:
        return None
    thread_id = str(state.get("thread_id") or "").strip()
    run_id = str(state.get("run_id") or "").strip()
    if not thread_id or not run_id:
        return None
    return thread_id, run_id


def save_pippit_run_state(
    work_dir: Path, shot_id: str, model: str, prompt_sha: str, thread_id: str, run_id: str
) -> None:
    """把提交回执落盘（提交成功后**立刻**写 —— 中途崩了也不会重复扣费）。"""
    path = pippit_run_state_path(work_dir, shot_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "shot_id": shot_id,
                "model": model,
                "prompt_sha256": prompt_sha,
                "thread_id": thread_id,
                "run_id": run_id,
                "submitted_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )


def run_pippit(args: argparse.Namespace) -> int:
    """小云雀 provider：查参数 → 报价 → 批准 → 两步走出图 → 落盘。"""
    shotlist = load_shotlist(args.shotlist)
    shots = select_shots(shotlist, args.shots)
    if not shots:
        warn("❌ 没有匹配到任何镜")
        return EXIT_ERROR

    out_dir: Path = args.out
    todo = [shot for shot in shots if args.force or frame_path(out_dir, str(shot["id"])) is None]
    todo_ids = {str(shot["id"]) for shot in todo}
    skipped = [shot for shot in shots if str(shot["id"]) not in todo_ids]
    if skipped:
        log(f"→ 已有图跳过：{' '.join(str(shot['id']) for shot in skipped)}（要重出加 --force）")
    if not todo:
        log("→ 没有需要出图的镜，全部已存在")
        return EXIT_OK

    model = resolve_pippit_model(args.model)
    work_dir: Path = args.work_dir
    work_dir.mkdir(parents=True, exist_ok=True)

    # ① model describe —— 参数**先查后用**（只读，不扣费）
    config = pippit_model_config(model)
    params = resolve_pippit_params(model, config, args.param)

    prompts = build_prompts(todo, shotlist)
    prompt_list = [prompts[str(shot["id"])] for shot in todo]

    # ② 报价（配置单价 × 镜数）+ 余额（余额不足只警告，不阻断 —— 服务端说了算）
    unit = resolve_pippit_unit_price(args.credits_per_image)
    credits = [unit] * len(todo)
    balance = pippit_credit_balance()

    # ③ 批准 hash（和即梦同一套清单结构 + 同一个 hash 算法）
    manifest = build_manifest(
        model, params, todo, prompt_list, credits, provider=PROVIDER_PIPPIT
    )
    approval_hash = manifest_hash(manifest)
    plan_path = work_dir / "plan.json"
    plan_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print_pippit_quote(
        model, params, work_dir, todo, credits, unit, balance, config, approval_hash, plan_path
    )

    if args.plan:
        log("\n--plan：只报价，不出图（没有花任何积分）")
        return EXIT_OK

    # 批准可以走命令行 --approved，也可以走环境变量 TREND_IMAGE_APPROVED
    # （自动流水线用；**hash 必须和当前清单对得上**，旧值一样会被拒）。
    approved = (args.approved or os.environ.get("TREND_IMAGE_APPROVED") or "").strip()
    if not approved:
        warn(
            "\n❌ 没有 --approved <hash>：按铁律一分钱都不花。\n"
            f"   带 --approved {approval_hash} 重跑同一条命令即可出图。"
        )
        return EXIT_NEEDS_APPROVAL
    if approved.lower() != approval_hash:
        warn(
            "\n❌ 批准已失效：--approved 与当前清单的 hash 不一致"
            "（清单变了 —— 换模型/改参数/改提示词/价格变了都会变）。\n"
            f"   当前 hash 是 {approval_hash}，请用它重新批准。"
        )
        return EXIT_STALE_APPROVAL

    # ④ 出图（两步走：generate-image 提交 → query-result 查结果）
    staging = work_dir / "work" / f"{int(time.time())}-{os.getpid()}"
    staging.mkdir(parents=True, exist_ok=True)
    produced: dict[str, Path] = {}
    complete = False
    try:
        for shot in todo:
            shot_id = str(shot["id"])
            prompt = prompts[shot_id]
            prompt_sha = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
            log(f"→ 出图 {shot_id}（{model}）…")
            try:
                # 4a. 提交 —— **每镜最多一次**；有旧回执就复用 → 只查不重提
                state = (
                    None
                    if args.force
                    else load_pippit_run_state(work_dir, shot_id, model, prompt_sha)
                )
                if state:
                    thread_id, run_id = state
                    log(
                        f"  ↺ 复用已提交的任务（thread_id={thread_id} run_id={run_id}）"
                        "—— **不重新提交**"
                    )
                else:
                    thread_id, run_id = pippit_submit_shot(shot_id, prompt, model, params)
                    save_pippit_run_state(
                        work_dir, shot_id, model, prompt_sha, thread_id, run_id
                    )
                # 4b. 查结果 —— **只重查同一个 run**，绝不重新提交
                source = pippit_poll_shot(
                    shot_id,
                    thread_id,
                    run_id,
                    staging / shot_id,
                    args.poll_attempts,
                    args.poll_interval,
                )
                produced[shot_id] = to_png(source, staging / f"{shot_id}.png")
            except ImageGenError as exc:
                warn(f"❌ {shot_id} 失败：{exc}")
                warn(f"   中间产物在 {staging}（frames 目录没有被改动）")
                warn(
                    f"   已提交的镜请用**同一个** thread_id/run_id 继续查"
                    f"（**不要重新提交**）：{work_dir / 'runs'}"
                )
                warn(
                    "   确实要重出一张（**会再扣一次费**）才用 --force："
                    f" --shots {shot_id} --force --approved <当前 hash>"
                )
                return EXIT_ERROR
        complete = True
    finally:
        # ⚠️ 只有**全部镜头都成功**才落盘 —— 失败时不产出残缺的 frames 目录。
        if complete:
            out_dir.mkdir(parents=True, exist_ok=True)
            for shot_id, png in produced.items():
                shutil.move(str(png), str(out_dir / f"{shot_id}.png"))
            shutil.rmtree(staging, ignore_errors=True)

    log("\n=== 汇总 ===")
    for shot in todo:
        shot_id = str(shot["id"])
        log(f"  ✓ {shot_id} → {out_dir / (shot_id + '.png')}")
    log(f"  共 {len(todo)} 镜，报价合计 {sum(credits)} 积分（配置单价 {unit} 积分/张）")
    log("  提示：报价是**配置单价估算**，实际扣费以服务端为准")
    return EXIT_OK


# --------------------------------------------------------------------------- #
# 入口                                                                         #
# --------------------------------------------------------------------------- #


def env_int(name: str, default: int) -> int:
    """读环境变量里的整数（读不到就用默认值）。"""
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        return default


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="统一出图入口（comfy 本机 / jimeng 即梦 / pippit 小云雀）")
    parser.add_argument("--shotlist", default=DEFAULT_SHOTLIST, help="分镜 JSON")
    parser.add_argument("--out", default=DEFAULT_OUT, help="帧输出目录")
    parser.add_argument("--shots", help="只出这些镜（逗号分隔）")
    parser.add_argument(
        "--provider",
        help="comfy | jimeng | pippit（默认读 TREND_IMAGE_PROVIDER，默认 comfy）",
    )
    parser.add_argument(
        "--model",
        help="图片模型：即梦用 key（TREND_IMAGE_MODEL）/ 小云雀用显示名（TREND_PIPPIT_MODEL）",
    )
    parser.add_argument(
        "--approved",
        help="出图清单的批准 hash（sha256 前 16 位）；也可用环境变量 TREND_IMAGE_APPROVED",
    )
    parser.add_argument("--plan", action="store_true", help="只打印报价和 hash，不出图")
    parser.add_argument("--canvas-dir", help="即梦画布目录（默认 <out>.jimeng）")
    parser.add_argument("--param", action="append", help="模型参数 k=v（可重复；即梦/小云雀各按自己的格式）")
    parser.add_argument("--run-wait", type=int, default=DEFAULT_RUN_WAIT, help="node run 等待秒数")
    parser.add_argument(
        "--result-wait", type=int, default=DEFAULT_RESULT_WAIT, help="node result 等待秒数"
    )
    parser.add_argument("--force", action="store_true", help="已有的图重出")
    # comfy 透传（不给就不传，保持 gen_local_frames.py 自己的默认值）
    parser.add_argument("--candidates", type=int)
    parser.add_argument("--denoise", type=float)
    parser.add_argument("--steps", type=int)
    parser.add_argument("--jimeng-bin", help="即梦 CLI 路径（默认 JIMENG_NOVEL_BIN 或 jimeng-novel）")
    # ── 小云雀（pippit）─────────────────────────────────────────────────────
    parser.add_argument("--work-dir", help="小云雀工作目录（默认 <out>.pippit）")
    parser.add_argument(
        "--pippit-bin", help="小云雀 CLI 路径（默认 TREND_PIPPIT_BIN 或 pippit-tool-cli）"
    )
    parser.add_argument(
        "--poll-attempts",
        type=int,
        default=env_int("TREND_PIPPIT_POLL_ATTEMPTS", DEFAULT_PIPPIT_POLL_ATTEMPTS),
        help="query-result 重查次数（**只重查，绝不重新提交**）",
    )
    parser.add_argument(
        "--poll-interval",
        type=int,
        default=env_int("TREND_PIPPIT_POLL_INTERVAL", DEFAULT_PIPPIT_POLL_INTERVAL),
        help="query-result 重查间隔秒",
    )
    parser.add_argument(
        "--credits-per-image",
        type=int,
        help="小云雀每张积分单价（覆盖 TREND_PIPPIT_CREDITS_PER_IMAGE；**配置项，不是服务端报价**）",
    )
    args = parser.parse_args(argv)

    args.shotlist = resolve_path(args.shotlist)
    args.out = resolve_path(args.out)
    args.canvas_dir = (
        resolve_path(args.canvas_dir)
        if args.canvas_dir
        else Path(str(args.out) + ".jimeng")
    )
    args.work_dir = (
        resolve_path(args.work_dir) if args.work_dir else Path(str(args.out) + ".pippit")
    )
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        provider = resolve_provider(args.provider)
        if provider == PROVIDER_JIMENG:
            return run_jimeng(args)
        if provider == PROVIDER_PIPPIT:
            return run_pippit(args)
        return run_comfy(args)
    except (JimengError, RuntimeError) as exc:
        warn(f"❌ {exc}")
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
