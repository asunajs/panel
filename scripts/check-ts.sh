#!/usr/bin/env bash
# 前端 TypeScript 的类型门禁（第 226 轮：web/ 逐步从 JS 迁到 TS）。
#
# 为什么需要：`build.mjs` 用 rolldown 的 oxc **只擦类型**（快，但不检查）——
# 类型写错、字段名拼错、可选字段没判空，构建一样成功，运行期才炸。
# 所以类型检查单独一道：`tsc --noEmit`，只查 `.ts`（未迁移的 `.js` 不查，
# 否则一次几千条，改不动）。
#
# 判据：`web/` 下至少有一个 `.ts` 才算有东西可查；tsconfig 在 tools/web。
# 反向例：把一个字段名改错（`timeZone`），这里必须报 TS2339 并红。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; }

TSC="tools/web/node_modules/typescript/bin/tsc"
if ! command -v node >/dev/null 2>&1; then
  echo "skip: 没有 node，跳过 TS 类型检查（cargo build 不依赖它）"
  exit 0
fi
if [ ! -f "$TSC" ]; then
  echo "skip: tools/web/node_modules 里没有 typescript（先 cd tools/web && npm install）"
  exit 0
fi

n_ts=$(ls web/*.ts 2>/dev/null | wc -l | tr -d ' ')
if [ "$n_ts" = "0" ]; then
  echo "skip: web/ 下还没有 .ts 文件"
  exit 0
fi

out=$(cd tools/web && node "node_modules/typescript/bin/tsc" -p tsconfig.json 2>&1)
code=$?
errs=$(printf '%s\n' "$out" | grep -c "error TS" || true)
if [ "$code" = "0" ] && [ "${errs:-0}" = "0" ]; then
  ok "$n_ts 个 .ts 文件类型检查全过（strict）"
  exit 0
fi
printf '%s\n' "$out" | head -40
bad "类型检查红了：${errs:-?} 条（全量见上，最多显示 40 行）"
exit 1
