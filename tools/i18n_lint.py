#!/usr/bin/env python3
"""i18n 位置参数对齐机检。

`src/i18n.ts` 的 `labels(...values)` 是**位置参数数组**：
keys 数组与每个语言的 values 数组必须**一一对应、顺序一致**。

一旦错位，界面会出现「中文界面显示英文标签」这种事故，而且
typecheck 不会报错、Playwright 也未必覆盖到 —— 所以需要一条专门的机检。

检查两件事：
1. 每个语言的值数 == keys 数
2. 每个语言的值数一致（8 个语言必须一样多）

用法：
    python3 tools/i18n_lint.py            # 检查并打印结果
    python3 tools/i18n_lint.py --quiet    # 只在失败时输出（适合 CI）
退出码：0 = 全对齐，1 = 有错位
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
I18N = ROOT / "src" / "i18n.ts"
LOCALES = ("en", "zh", "ja", "ko", "de", "fr", "es", "pt")
KEYS_RE = re.compile(r"const keys = \[(.*?)\n\] as const", re.S)
LOCALE_RE = r"  {loc}: labels\(\n(.*?)\n  \),\n"
STRING_RE = re.compile(r"'((?:[^'\\]|\\.)*)'")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--quiet", action="store_true", help="只在失败时输出")
    args = parser.parse_args()

    if not I18N.exists():
        print(f"找不到 {I18N}", file=sys.stderr)
        return 1
    src = I18N.read_text(encoding="utf-8")

    keys_match = KEYS_RE.search(src)
    if not keys_match:
        print("❌ 解析不出 keys 数组 —— 文件可能被改坏了（keys 数组应以 `] as const` 结尾）", file=sys.stderr)
        return 1
    keys = STRING_RE.findall(keys_match.group(1))

    failures: list[str] = []
    counts: dict[str, int] = {}
    for locale in LOCALES:
        match = re.search(LOCALE_RE.format(loc=locale), src, re.S)
        if not match:
            failures.append(f"{locale}: 找不到语言块")
            continue
        values = STRING_RE.findall(match.group(1))
        counts[locale] = len(values)
        if len(values) != len(keys):
            failures.append(f"{locale}: {len(values)} 个值，keys 有 {len(keys)} 个 —— 位置会错位")

    unique = set(counts.values())
    if len(unique) > 1:
        failures.append(f"各语言值数不一致：{counts}")

    if failures:
        print("❌ i18n 位置参数错位：")
        for line in failures:
            print(f"   - {line}")
        return 1

    if not args.quiet:
        print(f"✅ i18n 对齐：{len(keys)} 个 key × {len(LOCALES)} 个语言")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
