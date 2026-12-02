#!/usr/bin/env python3
"""从 CHANGELOG.md 取出某一版的说明，当作 GitHub Release 的正文。

为什么要有这一步（2026-12-02 用户截图）：面板的「更新日志」优先用**自己二进制里嵌的**
CHANGELOG，但它只认识 ≤ 自己版本的那几节。老面板看到新版本时只能退回读 Release 的 body ——
而 `gh release create --generate-notes` 生成的是 `**Full Changelog**: <compare 链接>`，
于是 0.9.10 升 0.9.11 的弹窗里只有那一行，看着像「更新都没日志了」。

用法：scripts/release-body.py v0.9.11 > release-body.md
"""

import pathlib
import re
import sys


def section(tag: str, changelog: pathlib.Path = pathlib.Path("CHANGELOG.md")) -> str:
    want = tag.strip().lstrip("v")
    out: list[str] = []
    inside = False
    for line in changelog.read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            if inside:
                break
            head = re.split(r"[（(\s]", line[3:].strip())[0]
            if head == want:
                inside = True
                out.append(line[3:].strip())
            continue
        if inside:
            out.append(line)
    body = "\n".join(out).strip()
    # 没有这一节也要发：宁可写清「没有单独说明」，也别让 Release 正文变成 compare 链接
    return body or f"这一版（{want}）没有单独的说明，见仓库里的 CHANGELOG.md。"


def main() -> int:
    if len(sys.argv) != 2:
        print("用法：scripts/release-body.py <tag>", file=sys.stderr)
        return 2
    sys.stdout.write(section(sys.argv[1]) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
