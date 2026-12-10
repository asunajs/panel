#!/usr/bin/env bash
# panel __run 端到端：一次性进程跑真插件，断言 runs / logs / 退出码。
#
# 为什么需要这条守卫：这是「一条任务 = 一个进程」的地基。
# 它坏掉的表现是「任务跑了但界面看不到」或「失败了却记 ok」，两种都很难从日志发现。
#
# 用法：bash scripts/check-child-run.sh   （要先 `cargo build --features llrt`）
# 注意：`__run` 只在带引擎的构建里（panel-js 那份）；面板本体不带引擎，跑不了这个子命令。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
BIN="${PANEL_BIN:-$PWD/target/debug/panel}"

# `__run` 只在带引擎的构建里，而它和不带引擎的构建共用同一个产物路径
# （target/debug/panel）—— 门禁前面刚跑过 `cargo build` / `cargo test` 就会把它覆盖掉，
# 于是这条测试报假红（2026-12-10 完整门禁撞上）。这里按需重建，别让人以为是代码坏了。
# 注意 `|| true`：本脚本开了 pipefail，`panel __run` 在不带引擎时退出码是 2，
# 直接放进管道会让 if 永远判假（试过，测试照样红）。
ENGINE_PROBE="$("$BIN" __run __probe__ __probe__ 1 2>&1 || true)"
if printf '%s' "$ENGINE_PROBE" | grep -q '不带 JS 引擎'; then
  echo '   ↻ 当前 panel 不带引擎，重建 --features llrt'
  cargo build --features llrt --offline >/dev/null 2>&1 || { echo '   构建失败'; exit 1; }
fi

T="$(mktemp -d)"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; rm -rf "$T"; }
trap cleanup EXIT

ok() { printf '   \033[32m✓\033[0m %s\n' "$*"; }
bad() { printf '   \033[31m✗\033[0m %s\n' "$*"; FAIL=1; }
FAIL=0

mkdir -p "$T/data" "$T/plugins"
export PANEL_DATA_DIR="$T/data" PANEL_PLUGINS_DIR="$T/plugins" PANEL_SCRIPTS_DIR="$T/scripts" PANEL_TOKEN=t

# 一个最小插件：成功一次、失败一次
cat > "$T/plugins/good.js" <<'JS'
import host from 'panel:host';
await host.register_cron('t', '0 8 * * *', 5000);
await host.register_handler('t', async () => { await host.log('info', '干完了'); }, 5000);
JS
cat > "$T/plugins/bad.js" <<'JS'
import host from 'panel:host';
await host.register_cron('t', '0 8 * * *', 5000);
await host.register_handler('t', async () => { throw new Error('boom'); }, 5000);
JS

# 初始化库结构：起一次主进程就够
PANEL_BIND=127.0.0.1:8866 "$BIN" >/dev/null 2>&1 &
PIDS+=($!)
for _ in $(seq 1 80); do curl -sf --max-time 1 http://127.0.0.1:8866/healthz >/dev/null 2>&1 && break; sleep 0.2; done
kill "${PIDS[0]}" 2>/dev/null; wait "${PIDS[0]}" 2>/dev/null; PIDS=()

new_run() { # $1 plugin $2 task
  sqlite3 "$T/data/panel.db" "INSERT INTO runs(plugin,task,started_at,status) VALUES('$1','$2',$(date +%s)000,'pending');"
  sqlite3 "$T/data/panel.db" "select max(id) from runs;"
}

# ① 成功路径
R1=$(new_run good t)
"$BIN" __run good t "$R1" '{}' >"$T/o1.log" 2>&1; C1=$?
[ "$C1" -eq 0 ] && ok "成功任务退出码 0" || bad "成功任务退出码 $C1"
grep -q "run $R1 ok" "$T/o1.log" && ok "子进程报告 ok" || bad "子进程没报 ok：$(tail -2 "$T/o1.log")"
[ "$(sqlite3 "$T/data/panel.db" "select status from runs where id=$R1;")" = ok ] && ok "runs 记 ok" || bad "runs 状态不对"
N1=$(sqlite3 "$T/data/panel.db" "select count(*) from logs where run_id=$R1;")
[ "${N1:-0}" -gt 0 ] && ok "日志按 run_id 归属（$N1 条）" || bad "日志没有 run_id 归属"

# ② 失败路径
R2=$(new_run bad t)
"$BIN" __run bad t "$R2" '{}' >"$T/o2.log" 2>&1; C2=$?
[ "$C2" -ne 0 ] && ok "失败任务退出码非 0（$C2）" || bad "失败任务居然退 0"
S2=$(sqlite3 "$T/data/panel.db" "select status from runs where id=$R2;")
[ "$S2" = error ] && ok "runs 记 error" || bad "runs 状态是 $S2"
sqlite3 "$T/data/panel.db" "select error from runs where id=$R2;" | grep -q boom && ok "error 里带着原因" || bad "error 没带原因"

# ③ 插件不存在
R3=$(new_run nope t)
"$BIN" __run nope t "$R3" '{}' >"$T/o3.log" 2>&1; C3=$?
[ "$C3" -ne 0 ] && ok "插件不存在也非 0" || bad "插件不存在却退 0"
[ "$(sqlite3 "$T/data/panel.db" "select status from runs where id=$R3;")" = error ] && ok "插件不存在也记 error" || bad "插件不存在的记录没写"

[ "$FAIL" -eq 0 ] && echo "ok: 一次性进程跑任务全过" || { echo "红: 一次性进程跑任务"; exit 1; }
