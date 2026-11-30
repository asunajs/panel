#!/usr/bin/env bash
# 单实例：同一份 data 上的第二个面板必须被拒（2026-11-30）。
#
# 为什么值得一条独立的端到端检查：进程内单测只能证明「同进程第二次 acquire 失败」，
# 而真实事故是两个 OS 进程各跑一个调度器、把每个 cron 跑两遍。这里真起两个进程。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
BIN="${PANEL_BIN:-$PWD/target/debug/panel}"
T="$(mktemp -d)"
PORT="${PANEL_CHECK_PORT:-8891}"
A_PID=""
cleanup() { [ -n "$A_PID" ] && kill "$A_PID" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT

mkdir -p "$T/data" "$T/plugins"
export PANEL_DATA_DIR="$T/data" PANEL_PLUGINS_DIR="$T/plugins" PANEL_SCRIPTS_DIR="$T/scripts"
export PANEL_TOKEN=t PANEL_BIND="127.0.0.1:$PORT"

ok() { printf '   \033[32m✓\033[0m %s\n' "$*"; }
bad() { printf '   \033[31m✗\033[0m %s\n' "$*"; FAIL=1; }
FAIL=0

# ① --help 不能起服务
if "$BIN" --help 2>&1 | grep -q 用法; then ok "--help 打印用法"; else bad "--help 没打印用法"; fi
if "$BIN" --help >/dev/null 2>&1; then ok "--help 退出码 0"; else bad "--help 退出码非 0"; fi

# ② 第一个进程正常起
"$BIN" >"$T/a.log" 2>&1 &
A_PID=$!
for _ in $(seq 1 80); do
  curl -sf --max-time 1 "http://127.0.0.1:$PORT/readyz" >/dev/null 2>&1 && break
  sleep 0.25
done
if curl -sf --max-time 1 "http://127.0.0.1:$PORT/readyz" >/dev/null 2>&1; then
  ok "第一个实例起来了"
else
  bad "第一个实例没起来"; cat "$T/a.log"; exit 1
fi

# ③ 第二个进程：必须非零退出，且说清原因
set +e
"$BIN" >"$T/b.log" 2>&1
CODE=$?
set -e
if [ "$CODE" -ne 0 ]; then ok "第二个实例被拒（退出码 $CODE）"; else bad "第二个实例居然起来了"; fi
if grep -q "已被另一个面板进程占用" "$T/b.log"; then ok "报错说明了「已被占用」"; else bad "报错不清楚"; fi
if grep -q "跑两遍" "$T/b.log"; then ok "报错说明了后果"; else bad "报错没说明后果"; fi
if grep -q "$A_PID" "$T/b.log"; then ok "报错带上了占用者 pid"; else bad "报错没带 pid"; fi

# ④ 第一个进程仍然健康（第二个没把它挤掉）
if curl -sf --max-time 2 "http://127.0.0.1:$PORT/readyz" >/dev/null 2>&1; then ok "第一个实例仍健康"; else bad "第一个实例被影响了"; fi

[ "$FAIL" -eq 0 ] && echo "ok: 单实例检查全过" || { echo "红: 单实例检查"; exit 1; }
