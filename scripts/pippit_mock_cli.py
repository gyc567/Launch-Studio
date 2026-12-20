#!/usr/bin/env python3
"""pippit-tool-cli 的**假 CLI**（测试替身）。

⚠️ 只给自测用：它**不连小云雀、不打任何真实服务、不花任何积分**。
   它按命令名回放假数据，并把每次调用写进 $PIPPIT_MOCK_LOG（JSONL），
   供 scripts/gen-frames-selftest.mjs 断言"到底提交了几次 generate-image"。

被测代码路径：scripts/gen_frames.py 的小云雀 provider
（model describe → 报价 → 批准 → generate-image → query-result → 落盘）。

环境变量：
  PIPPIT_MOCK_LOG            调用日志路径（JSONL，每行 {argv, cwd, ts}）
  PIPPIT_MOCK_STATE          状态文件路径（轮询计数 / run 序号），默认 <log>.state
  PIPPIT_MOCK_NOT_READY      query-result 先返回几次「未就绪」（默认 0）
  PIPPIT_MOCK_FAIL_PROMPT    提示词含这个子串 → generate-image 直接失败
  PIPPIT_MOCK_FAIL_RUN_PROMPT 提示词含这个子串 → 对应的 run 查询返回 failed
  PIPPIT_MOCK_CREDITS        单价（默认 6，只在 describe 里当 priceHint 用）
  PIPPIT_MOCK_BALANCE        余额（默认 1，和真账户一个量级）
  PIPPIT_MOCK_RATIOS         模型支持的比例枚举（默认 0,2,3,4,5）
  PIPPIT_MOCK_RATIO_LABELS   比例枚举 → 含义（默认 0=adaptive,2=16:9,3=9:16,4=4:3,5=3:4）
  PIPPIT_MOCK_RESOLUTIONS    模型支持的分辨率（默认 2K）
  PIPPIT_MOCK_EFFORTS        模型支持的推理强度（默认空 = 该模型没有 effort 维度）
  PIPPIT_MOCK_IMAGE_COUNT    一次生成几张（默认 1）
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path

# 1×1 像素的合法 PNG（自测只验文件契约，不看画面）
PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

DEFAULT_MODELS = [
    "Seedream 5.0 Lite",
    "Seedream 5.0 Pro",
    "图片模型 2.5 Pro",
    "图片模型 2.5 Flash",
]


def log_call(argv: list[str]) -> None:
    path = (os.environ.get("PIPPIT_MOCK_LOG") or "").strip()
    if not path:
        return
    record = {
        "argv": argv,
        "cwd": os.getcwd(),
        "ts": time.time(),
    }
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def state_path() -> Path:
    raw = (os.environ.get("PIPPIT_MOCK_STATE") or "").strip()
    if raw:
        return Path(raw)
    log = (os.environ.get("PIPPIT_MOCK_LOG") or "").strip()
    return Path(log + ".state") if log else Path(".pippit-mock-state.json")


def load_state() -> dict:
    path = state_path()
    if not path.exists():
        return {}
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    return state if isinstance(state, dict) else {}


def save_state(state: dict) -> None:
    path = state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")


def flag_value(argv: list[str], flag: str) -> str | None:
    """取 --flag value；也支持 --flag=value。"""
    for index, item in enumerate(argv):
        if item == flag and index + 1 < len(argv):
            return argv[index + 1]
        if item.startswith(flag + "="):
            return item.split("=", 1)[1]
    return None


def flag_values(argv: list[str], flag: str) -> list[str]:
    values: list[str] = []
    for index, item in enumerate(argv):
        if item == flag and index + 1 < len(argv):
            values.append(argv[index + 1])
        elif item.startswith(flag + "="):
            values.append(item.split("=", 1)[1])
    return values


def env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        return default


def emit(payload: dict) -> int:
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return 0


def fail(message: str, code: str = "MOCK_ERROR") -> int:
    print(
        json.dumps({"error_message": message, "code": code}, ensure_ascii=False),
        flush=True,
    )
    return 1


def ratio_labels() -> dict[str, str]:
    raw = (os.environ.get("PIPPIT_MOCK_RATIO_LABELS") or "").strip()
    if not raw:
        raw = "0=adaptive,2=16:9,3=9:16,4=4:3,5=3:4"
    labels: dict[str, str] = {}
    for item in raw.split(","):
        if "=" not in item:
            continue
        key, value = item.split("=", 1)
        labels[key.strip()] = value.strip()
    return labels


def ratio_options() -> list[int]:
    raw = (os.environ.get("PIPPIT_MOCK_RATIOS") or "").strip() or "0,2,3,4,5"
    options: list[int] = []
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        try:
            options.append(int(item))
        except ValueError:
            continue
    return options


# --------------------------------------------------------------------------- #
# model                                                                        #
# --------------------------------------------------------------------------- #


def cmd_model_list(argv: list[str]) -> int:
    kind = (flag_value(argv, "--type") or "video").strip()
    if kind != "image":
        return emit({"models": [], "scene": "web_turbo_video_generator"})
    return emit(
        {
            "models": [{"name": name, "kind": "image"} for name in DEFAULT_MODELS],
            "scene": "web_image_agent",
            "cached": True,
        }
    )


def cmd_model_describe(argv: list[str]) -> int:
    name = argv[0] if argv else ""
    if name not in DEFAULT_MODELS:
        return fail(f"mock: 找不到模型 {name}", "MODEL_NOT_FOUND")
    resolutions = [
        item.strip()
        for item in (os.environ.get("PIPPIT_MOCK_RESOLUTIONS") or "2K").split(",")
        if item.strip()
    ]
    efforts = [
        item.strip()
        for item in (os.environ.get("PIPPIT_MOCK_EFFORTS") or "").split(",")
        if item.strip()
    ]
    options = ratio_options()
    labels = ratio_labels()
    model: dict = {
        "description": "mock 图片模型",
        "kind": "image",
        "material_limits": {"total_limit": 50},
        "name": name,
        "parameter_config": {
            "need_available_combinations": False,
            "dimensions": [
                {
                    "key": "resolution",
                    "label": "分辨率",
                    "required_field": True,
                    "default_value": resolutions[0] if resolutions else "2K",
                    "option_list": [
                        {"label": res, "value": res, "priority": index + 1}
                        for index, res in enumerate(resolutions)
                    ],
                }
            ],
            "default_combination": {"resolution": resolutions[0] if resolutions else "2K"},
        },
        "ratio": {
            "default": options[1] if len(options) > 1 else (options[0] if options else 2),
            "option_labels": labels,
            "options": options,
        },
        "resolution": {
            "default": resolutions[0] if resolutions else "2K",
            "label": "分辨率",
            "options": resolutions,
            "required_field": True,
        },
    }
    if efforts:
        model["effort"] = {"default": efforts[0], "options": efforts}
        model["parameter_config"]["dimensions"].append(
            {
                "key": "effort",
                "label": "推理强度",
                "required_field": False,
                "default_value": efforts[0],
                "option_list": [
                    {"label": item, "value": item, "priority": index + 1}
                    for index, item in enumerate(efforts)
                ],
            }
        )
    return emit({"model": model, "scene": "web_image_agent", "cached": True})


# --------------------------------------------------------------------------- #
# 积分                                                                         #
# --------------------------------------------------------------------------- #


def cmd_get_credit_balance(_argv: list[str]) -> int:
    balance = env_int("PIPPIT_MOCK_BALANCE", 1)
    print("本次空间：个人空间（team_id=0）；积分账户：个人", flush=True)
    return emit({"total_remain_amount": str(balance)})


def cmd_status(_argv: list[str]) -> int:
    return emit(
        {
            "default_space": {"team_id": "0", "name": "个人空间"},
            "logged_in": True,
            "source": "browser",
            "expires_at": "2027-11-29T18:04:55+08:00",
        }
    )


def cmd_space_list(_argv: list[str]) -> int:
    return emit(
        {
            "spaces": [{"team_id": "0", "name": "个人空间", "current": True}],
            "current": {"team_id": "0", "name": "个人空间"},
        }
    )


# --------------------------------------------------------------------------- #
# 生图（两步走）                                                                #
# --------------------------------------------------------------------------- #


def cmd_generate_image(argv: list[str]) -> int:
    prompt = flag_value(argv, "--prompt") or ""
    model = flag_value(argv, "--model") or ""
    if not prompt.strip():
        return fail("mock: --prompt 不能为空", "INVALID_ARGUMENT")
    if not model.strip():
        return fail("mock: --model 不能为空", "INVALID_ARGUMENT")
    if model not in DEFAULT_MODELS:
        return fail(f"mock: 找不到模型 {model}", "MODEL_NOT_FOUND")

    fail_prompt = (os.environ.get("PIPPIT_MOCK_FAIL_PROMPT") or "").strip()
    if fail_prompt and fail_prompt in prompt:
        return fail("mock: 故意让这次生成失败", "GENERATE_FAILED")

    state = load_state()
    index = int(state.get("run_seq") or 0) + 1
    state["run_seq"] = index
    save_state(state)

    thread_id = f"mock-thread-{index}"
    run_id = f"mock-run-{index}"
    # 记下 prompt → run 的对应关系（query-result 要靠它判断该不该失败）
    state.setdefault("runs", {})[run_id] = {"prompt": prompt, "polls": 0}
    save_state(state)

    return emit(
        {
            "thread_id": thread_id,
            "run_id": run_id,
            "web_thread_link": f"https://mock.invalid/thread/{thread_id}",
        }
    )


def write_png(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(PNG_1PX)


def cmd_query_result(argv: list[str]) -> int:
    thread_id = flag_value(argv, "--thread-id") or ""
    run_id = flag_value(argv, "--run-id") or ""
    download_dir = flag_value(argv, "--download-dir") or ""
    if not thread_id or not run_id:
        return fail("mock: --thread-id / --run-id 必填", "INVALID_ARGUMENT")

    state = load_state()
    runs = state.setdefault("runs", {})
    run = runs.setdefault(run_id, {"prompt": "", "polls": 0})
    polls = int(run.get("polls") or 0) + 1
    run["polls"] = polls
    save_state(state)

    fail_run_prompt = (os.environ.get("PIPPIT_MOCK_FAIL_RUN_PROMPT") or "").strip()
    if fail_run_prompt and fail_run_prompt in str(run.get("prompt") or ""):
        return emit(
            {
                "status": "failed",
                "completed": True,
                "error_message": "mock: 故意让这次 run 失败",
                "thread_id": thread_id,
                "run_id": run_id,
                "images": [],
                "videos": [],
            }
        )

    not_ready = env_int("PIPPIT_MOCK_NOT_READY", 0)
    if polls <= not_ready:
        # 没就绪 → 返回 running（逼出「重查同一个 run」的分支）
        return emit(
            {
                "status": "running",
                "completed": False,
                "error_message": "",
                "thread_id": thread_id,
                "run_id": run_id,
                "images": [],
                "videos": [],
            }
        )

    count = max(1, env_int("PIPPIT_MOCK_IMAGE_COUNT", 1))
    images: list[dict] = []
    target_dir = Path(download_dir) if download_dir else Path.cwd() / "xyq_output"
    for index in range(count):
        target = target_dir / f"{run_id}-{index + 1}.png"
        write_png(target)
        images.append(
            {
                "download_url": f"https://mock.invalid/{run_id}-{index + 1}.png",
                "output_path": str(target),
            }
        )
    return emit(
        {
            "status": "succeeded",
            "completed": True,
            "error_message": "",
            "thread_id": thread_id,
            "run_id": run_id,
            "images": images,
            "videos": [],
        }
    )


def main(argv: list[str]) -> int:
    log_call(argv)
    if not argv:
        return fail("mock: 没有子命令", "INVALID_ARGUMENT")
    command = argv[0]
    rest = argv[1:]
    if command == "generate-image":
        return cmd_generate_image(rest)
    if command == "query-result":
        return cmd_query_result(rest)
    if command == "get-credit-balance":
        return cmd_get_credit_balance(rest)
    if command == "status":
        return cmd_status(rest)
    if command == "space":
        if rest and rest[0] == "list":
            return cmd_space_list(rest[1:])
        return fail("mock: 不支持的 space 子命令", "INVALID_ARGUMENT")
    if command == "model":
        if rest and rest[0] == "describe":
            return cmd_model_describe(rest[1:])
        if rest and rest[0] in ("list", "search"):
            return cmd_model_list(rest[1:])
        return fail("mock: 不支持的 model 子命令", "INVALID_ARGUMENT")
    return fail(f"mock: 不支持的命令 {command}", "INVALID_ARGUMENT")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
