#!/usr/bin/env python3
"""统一出图入口：comfy（本机 ComfyUI）/ jimeng（即梦云端）。

用法：
    python3 scripts/gen_frames.py --shotlist <json> --out <frames目录> [--shots S03,S05]
    python3 scripts/gen_frames.py --provider jimeng --approved <hash>

provider（读 TREND_IMAGE_PROVIDER，默认 comfy —— **本机现有行为一个字都不变**）：
    comfy    本机 ComfyUI，0 积分。委托 scripts/gen_local_frames.py（不复制它的逻辑）。
    jimeng   即梦云端出图，**花积分**。走 jimeng-novel CLI：
             报价 → 显式批准 → 出图 → 落盘，四步缺一不可。

即梦模型（读 TREND_IMAGE_MODEL，默认 seedream_5.0 = Seedream 5.0 Lite = 3 积分/张）。

环境变量：
    TREND_IMAGE_PROVIDER   comfy | jimeng   默认 comfy
    TREND_IMAGE_MODEL      即梦图片模型 key   默认 seedream_5.0
    TREND_IMAGE_PARAMS     即梦模型参数 k=v（逗号分隔）  默认按模型能力自动带 ratio=16:9
    TREND_IMAGE_CANVAS_DIR 即梦画布目录        默认 <out>.jimeng
    TREND_IMAGE_APPROVED   批准 hash（自动流水线用；和 --approved 二选一）
    JIMENG_NOVEL_BIN       即梦 CLI 路径       默认 jimeng-novel

花钱闸（即梦专用，铁律）：
    1. 先跑 `jimeng-novel credit estimate` 报价（不扣费），汇总总价；
    2. 没有 `--approved <hash>`（也没有 TREND_IMAGE_APPROVED）就
       **只打印报价然后退出（退出码非 0），一分钱都不花**；
    3. hash = 出图清单（模型/参数/每镜提示词指纹/每镜积分/合计）的 sha256 前 16 位，
       清单一变 hash 就变 → 旧批准自动失效；
    4. 某一镜失败 → 明确报错退出，**不产出残缺的 frames 目录**（先在临时目录攒齐再落盘）。

产物契约（scripts/make_sample_from_frames.py 的 load_frames）：
    文件名必须等于 shotlist 里的 shot['id']，扩展名任意（本实现统一落成 <id>.png）。

画布绑定：
    即梦画布绑在 `--canvas-dir`（默认 **<out>.jimeng**，即 frames 目录的同级兄弟目录，
    不污染 frames 目录、也不把 .jimeng 写进仓库根）。没有 .jimeng/config.json 就先
    `jimeng-novel init --title <标题>`，之后所有即梦命令都在该目录下执行。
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
PROVIDERS = (PROVIDER_COMFY, PROVIDER_JIMENG)

DEFAULT_SHOTLIST = "samples/ai-sample/shotlist.json"
DEFAULT_OUT = "samples/ai-sample/frames"
DEFAULT_IMAGE_MODEL = "seedream_5.0"
DEFAULT_RATIO = "16:9"
DEFAULT_RUN_WAIT = 120
DEFAULT_RESULT_WAIT = 480

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}

# 退出码
EXIT_OK = 0
EXIT_ERROR = 1
EXIT_NEEDS_APPROVAL = 2
EXIT_STALE_APPROVAL = 3


class JimengError(RuntimeError):
    """即梦 CLI 调用失败（消息里带原始输出，方便定位）。"""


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
    """读 TREND_IMAGE_PROVIDER；只认 comfy / jimeng，非法值直接报错（不静默回落）。"""
    raw = (explicit or os.environ.get("TREND_IMAGE_PROVIDER") or "").strip().lower()
    if not raw:
        return PROVIDER_COMFY
    if raw not in PROVIDERS:
        raise RuntimeError(
            f"image_provider_invalid: TREND_IMAGE_PROVIDER 只能是 comfy 或 jimeng（当前 {raw}）"
        )
    return raw


def resolve_model(explicit: str | None = None) -> str:
    """读 TREND_IMAGE_MODEL；默认 seedream_5.0（Seedream 5.0 Lite = 3 积分/张）。"""
    raw = (explicit or os.environ.get("TREND_IMAGE_MODEL") or "").strip()
    return raw or DEFAULT_IMAGE_MODEL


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
) -> dict:
    """出图清单 —— 批准 hash 的计算对象。

    包含模型、参数、每镜提示词的 sha256 指纹、每镜积分和合计。
    任何一项变了（换模型/改提示词/改镜数/价格变了）→ hash 变 → 旧批准失效。
    """
    return {
        "provider": PROVIDER_JIMENG,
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
        raise JimengError("pillow_missing: 需要 Pillow 把即梦产物转成 PNG") from exc
    try:
        with Image.open(src) as img:
            img.convert("RGB").save(dst, format="PNG")
    except Exception as exc:  # noqa: BLE001
        raise JimengError(f"image_convert_failed: {src} 不是可读的图片（{exc}）") from exc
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
# 入口                                                                         #
# --------------------------------------------------------------------------- #


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="统一出图入口（comfy 本机 / jimeng 云端）")
    parser.add_argument("--shotlist", default=DEFAULT_SHOTLIST, help="分镜 JSON")
    parser.add_argument("--out", default=DEFAULT_OUT, help="帧输出目录")
    parser.add_argument("--shots", help="只出这些镜（逗号分隔）")
    parser.add_argument(
        "--provider",
        help="comfy | jimeng（默认读 TREND_IMAGE_PROVIDER，默认 comfy）",
    )
    parser.add_argument(
        "--model", help="即梦图片模型 key（默认读 TREND_IMAGE_MODEL，默认 seedream_5.0）"
    )
    parser.add_argument(
        "--approved",
        help="出图清单的批准 hash（sha256 前 16 位）；也可用环境变量 TREND_IMAGE_APPROVED",
    )
    parser.add_argument("--plan", action="store_true", help="只打印报价和 hash，不出图")
    parser.add_argument("--canvas-dir", help="即梦画布目录（默认 <out>.jimeng）")
    parser.add_argument("--param", action="append", help="即梦模型参数 k=v（可重复）")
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
    args = parser.parse_args(argv)

    args.shotlist = resolve_path(args.shotlist)
    args.out = resolve_path(args.out)
    args.canvas_dir = (
        resolve_path(args.canvas_dir)
        if args.canvas_dir
        else Path(str(args.out) + ".jimeng")
    )
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        provider = resolve_provider(args.provider)
        if provider == PROVIDER_JIMENG:
            return run_jimeng(args)
        return run_comfy(args)
    except (JimengError, RuntimeError) as exc:
        warn(f"❌ {exc}")
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
