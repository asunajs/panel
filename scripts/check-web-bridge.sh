#!/usr/bin/env bash
# 插件**界面请求**那条链路（0.10.0 起是子进程）：真起面板，真的点一次插件页的接口。
#
# 为什么必须真起进程：单测里 `call_plugin_web` 走的是 `cfg!(test)` 那条**进程内**分支
# （`st.sched.web_call`），真实 spawn 的代码一行都没跑到。于是这条链上连着藏了三个 bug，
# 界面上只表现为一句「插件没有响应」：
#
#   ① 起的是 `current_exe()`（= panel 本体），而面板不带 JS 引擎 → stdout 空 → EOF
#   ② node 侧插件在加载期调 host.* 打面板自己，被 SSRF 回环防护挡掉
#   ③ 复用 run.mjs 但它是「成功时什么都不输出」的 → 永远 EOF
#
# 三条都只在真进程里才暴露。所以这道门禁就干一件事：起面板、打两个运行时的插件接口、
# 要求拿到真数据（不是 502）。
#
# 用法：bash scripts/check-web-bridge.sh        （要 target/debug/panel 与 node）
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

BIN=./target/debug/panel
PORT="${PORT:-8937}"
D=$(mktemp -d /tmp/webck.XXXXXX)
FAIL=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
[ -x "$BIN" ] || { echo "先 cargo build"; exit 1; }
command -v node >/dev/null 2>&1 || { echo "跳过：没有 node（node 那条跑不了）"; exit 0; }
mkdir -p "$D"/{data,plugins,scripts}

# llrt 插件要**外置运行时**（面板本体不带引擎）。优先用本机已有的那份
# （线上实例 <data>/runtime/llrt，或 PANEL_LLRT_BIN 指定），没有再联网装 ——
# 门禁不该依赖网络。
LLRT_SRC="${PANEL_LLRT_BIN:-$HOME/panel-3030/data/runtime/llrt}"
if [ -f "$LLRT_SRC" ]; then
  mkdir -p "$D/data/runtime"
  cp "$LLRT_SRC" "$D/data/runtime/llrt"
  chmod +x "$D/data/runtime/llrt"
else
  echo "跳过：没有 llrt 运行时（设 PANEL_LLRT_BIN 指向一份）"; exit 0
fi

# 两个插件：一个走 llrt（外置运行时），一个走 node。两边都要能处理界面请求。
# ⚠ host 的导入写法按运行时不同：
#   llrt 用 `panel:host`（引擎侧解析）；
#   node 用相对路径 `./panel-host.mjs` —— 面板在加载前把它写进插件目录。
#   写成 `panel:host` 在 node 下会 ERR_UNSUPPORTED_ESM_URL_SCHEME（自己踩过）。
cat > "$D/plugins/wi.js" <<'JS'
import host from 'panel:host';
await host.register_handler('hello', async () => ({ from: 'llrt', who: 'wi' }));
JS
cat > "$D/plugins/wn.js" <<'JS'
import host from './panel-host.mjs';
// 关键：加载期就调一次 host（0.10.0 的插件都这么干，比如取 plugin_data_dir）。
// 这一步会打面板自己的 /api/_runner/*，走的就是回环 —— 少了放行，插件在这里就抛了。
const dir = await host.plugin_data_dir();
await host.register_handler('hello', async () => ({ from: 'node', who: 'wn', dir: String(dir) }));
JS

cat > "$D/data/config.json" <<JSON
{"plugins":{"runtime":"node","runtime_llrt":["wi"],"runtime_bin":"$(command -v node)"}}
JSON

start() {
  PANEL_DATA_DIR="$D/data" PANEL_PLUGINS_DIR="$D/plugins" PANEL_SCRIPTS_DIR="$D/scripts" \
    PANEL_BIND="127.0.0.1:$PORT" PANEL_TOKEN=tok "$BIN" >> "$D/out.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 120); do
    curl -sf --max-time 1 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && break
    sleep 0.25
  done
  sleep 2
}
stop() { kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null; }
trap 'stop; rm -rf "$D"' EXIT

# 一次界面请求：返回体原样（好让人看到 detail 里的真实原因）
hit() {
  curl -s --max-time 40 -H 'x-panel-token: tok' -H 'x-panel: 1' \
    "http://127.0.0.1:$PORT/plugins/$1/api/hello"
}

# 第三个插件：加载期就抛错 —— 用来验「报错能不能带到界面上」。
# 放在启动前建好，否则面板扫不到它（第一版写在 start 之后，三条全红）。
cat > "$D/plugins/wbad.js" <<'JS'
throw new Error('这个插件故意在加载期炸掉');
JS
python3 - "$D/data/config.json" <<'PY'
import json,sys
p=sys.argv[1]; c=json.load(open(p)); c['plugins']['runtime_llrt'].append('wbad'); json.dump(c,open(p,'w'))
PY

start

# ① llrt 运行时
R=$(hit wi)
case "$R" in
  *'"ok":true'*'llrt'*) ok "llrt 插件的界面请求返回了真数据" ;;
  *) bad "llrt 插件界面请求失败：$(printf '%s' "$R" | head -c 200)" ;;
esac

# ② node 运行时
R=$(hit wn)
case "$R" in
  *'"ok":true'*'node'*) ok "node 插件的界面请求返回了真数据" ;;
  *) bad "node 插件界面请求失败：$(printf '%s' "$R" | head -c 200)" ;;
esac

# ③ 失败时要能说清原因（不是干巴巴一句 EOF）
R=$(hit wbad)
# 响应体对外只说「插件没有响应」（内部堆栈不外泄，这是刻意的），
# 插件自己的那句话在 **日志的 detail 里** —— 界面上点开错误详情能看到，所以查日志。
DETAIL=$(sqlite3 "$D/data/panel.db" \
  "select message from logs where message like '%/plugins/wbad/%' order by id desc limit 1" 2>/dev/null)
case "$R$DETAIL" in
  *故意在加载期炸掉*) ok "插件加载期报错时，原因进了日志（界面上点开能看到）" ;;
  *) bad "插件报错被吞了：响应=$(printf '%s' "$R" | head -c 120) 日志=$(printf '%s' "$DETAIL" | head -c 160)" ;;
esac
stop

echo ''
if [ "$FAIL" = "0" ]; then echo "ok: 界面请求链路 3 条检查全过（两个运行时 + 报错可读）"; else echo "红: $FAIL 条没过"; fi
exit "$FAIL"
