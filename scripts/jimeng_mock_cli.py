#!/usr/bin/env python3
"""jimeng-novel 的**假 CLI**（测试替身）。

⚠️ 只给自测用：它**不连即梦、不打任何真实服务、不花任何积分**。
   它按命令名回放假数据，并把每次调用写进 $JIMENG_MOCK_LOG（JSONL），
   供 scripts/gen-frames-selftest.mjs 断言"到底提交了几次生成"。

被测代码路径：scripts/gen_frames.py 的即梦 provider（报价 → 批准 → 出图 → 落盘）。

环境变量：
  JIMENG_MOCK_LOG           调用日志路径（JSONL，每行 {argv, cwd, ts}）
  JIMENG_MOCK_FAIL_KEYS     逗号分隔的 key：这些 key 的 node run/result 返回 failed
  JIMENG_MOCK_RUNNING_KEYS  逗号分隔的 key：node run 返回 running（逼出 node result 分支）
  JIMENG_MOCK_CREDITS       单价（默认 3）
  JIMENG_MOCK_BALANCE       余额（默认 100）
  JIMENG_MOCK_ESTIMATE_FAIL 非空时 credit estimate 直接失败
  JIMENG_MOCK_RATIOS        模型支持的比例（默认 16:9,9:16,4:3,3:4）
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


def log_call(argv: list[str]) -> None:
    path = (os.environ.get("JIMENG_MOCK_LOG") or "").strip()
    if not path:
        return
    record = {
        "argv": argv,
        "cwd": os.getcwd(),
        "ts": time.time(),
    }
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def env_list(name: str) -> set[str]:
    raw = (os.environ.get(name) or "").strip()
    return {item.strip() for item in raw.split(",") if item.strip()}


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


def envelope(data: dict) -> None:
    print(json.dumps({"status": "success", "data": data, "error": None, "context": {}}, ensure_ascii=False))


def fail(code: str, message: str) -> int:
    print(
        json.dumps(
            {"status": "error", "data": None, "error": {"code": code, "message": message}, "context": {}},
            ensure_ascii=False,
        )
    )
    return 1


def cmd_init(argv: list[str]) -> int:
    title = flag_value(argv, "--title") or "mock-canvas"
    config_dir = Path.cwd() / ".jimeng"
    config_dir.mkdir(parents=True, exist_ok=True)
    config = config_dir / "config.json"
    config.write_text(
        json.dumps({"projectId": "mock-project", "name": title}, ensure_ascii=False),
        encoding="utf-8",
    )
    envelope(
        {
            "projectId": "mock-project",
            "name": title,
            "url": "https://mock.invalid/canvas/mock-project",
            "configPath": str(config),
        }
    )
    return 0


def cmd_model_describe(argv: list[str]) -> int:
    model = argv[0] if argv else "mock-model"
    ratios = [r.strip() for r in (os.environ.get("JIMENG_MOCK_RATIOS") or "16:9,9:16,4:3,3:4").split(",")]
    envelope(
        {
            "modelId": model,
            "name": model,
            "type": "image",
            "ratios": ratios,
            "resolutions": ["2K"],
            "priceHint": {"credits": int(os.environ.get("JIMENG_MOCK_CREDITS") or 3), "billedUnit": "image"},
        }
    )
    return 0


def cmd_credit_estimate(argv: list[str]) -> int:
    if (os.environ.get("JIMENG_MOCK_ESTIMATE_FAIL") or "").strip():
        return fail("ESTIMATE_FAILED", "mock: 报价故意失败")
    credits = int(os.environ.get("JIMENG_MOCK_CREDITS") or 3)
    models = flag_values(argv, "--model")
    items = [
        {
            "modelId": model,
            "estimatedCredits": credits,
            "billedAmount": 1,
            "billedUnit": "image",
            "priceStatus": "reference",
        }
        for model in models
    ]
    envelope(
        {
            "items": items,
            "modelId": models[0] if models else None,
            "estimatedCredits": credits * len(models),
            "priceStatus": "reference",
            "team_id": "0",
        }
    )
    return 0


def cmd_credit_get(_argv: list[str]) -> int:
    envelope({"balance": int(os.environ.get("JIMENG_MOCK_BALANCE") or 100), "unit": "credit", "team_id": "0"})
    return 0


def cmd_node_create(argv: list[str]) -> int:
    key = flag_value(argv, "--key") or ""
    envelope(
        {
            "nodeId": f"mock-node-{key}",
            "key": key,
            "created": True,
            "state": "idle",
            "config": {
                "type": flag_value(argv, "--type"),
                "model": flag_value(argv, "--model"),
                "prompt": flag_value(argv, "--prompt"),
                "params": flag_values(argv, "--param"),
            },
        }
    )
    return 0


def write_png(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(PNG_1PX)


def cmd_node_run(argv: list[str], is_result: bool) -> int:
    key = flag_value(argv, "--key") or ""
    out = flag_value(argv, "--out") or ""
    if key in env_list("JIMENG_MOCK_FAIL_KEYS"):
        envelope({"items": [{"key": key, "status": "failed", "error": "mock: 故意失败"}]})
        return 0
    if not is_result and key in env_list("JIMENG_MOCK_RUNNING_KEYS"):
        # 逼出 node result 分支：run 返回 running，result 才给产物
        envelope({"items": [{"key": key, "status": "running"}]})
        return 0
    local = ""
    if out:
        target = Path(out)
        if out.endswith("/") or target.is_dir():
            target = target / f"{key}.png"
        write_png(target)
        local = str(target)
    envelope(
        {
            "items": [
                {
                    "key": key,
                    "status": "succeeded",
                    "runId": f"mock-run-{key}",
                    "credits": {"deducted": int(os.environ.get("JIMENG_MOCK_CREDITS") or 3)},
                    "localPath": local,
                }
            ]
        }
    )
    return 0


def cmd_canvas_get(_argv: list[str]) -> int:
    envelope({"projectId": "mock-project", "nodes": [], "assets": []})
    return 0


def main(argv: list[str]) -> int:
    log_call(argv)
    if not argv:
        return fail("INVALID_ARGUMENT", "mock: 没有子命令")
    command = argv[0]
    rest = argv[1:]
    if command == "init":
        return cmd_init(rest)
    if command == "model":
        if rest and rest[0] == "describe":
            return cmd_model_describe(rest[1:])
        if rest and rest[0] == "list":
            envelope({"models": [{"modelId": "seedream_5.0", "kind": "image"}]})
            return 0
        return fail("INVALID_ARGUMENT", "mock: 不支持的 model 子命令")
    if command == "credit":
        if rest and rest[0] == "estimate":
            return cmd_credit_estimate(rest[1:])
        if rest and rest[0] == "get":
            return cmd_credit_get(rest[1:])
        return fail("INVALID_ARGUMENT", "mock: 不支持的 credit 子命令")
    if command == "node":
        if rest and rest[0] == "create":
            return cmd_node_create(rest[1:])
        if rest and rest[0] == "run":
            return cmd_node_run(rest[1:], is_result=False)
        if rest and rest[0] == "result":
            return cmd_node_run(rest[1:], is_result=True)
        return fail("INVALID_ARGUMENT", "mock: 不支持的 node 子命令")
    if command == "canvas" and rest and rest[0] == "get":
        return cmd_canvas_get(rest[1:])
    return fail("INVALID_ARGUMENT", f"mock: 不支持的命令 {command}")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
