// `panel __run` 的 **Node 版**：跑一个插件的 handler，然后退出。
//
// 用法（由面板起，不给人手敲）：
//   node <data>/runner/run.mjs <插件> <handler> <run_id> [事件 JSON]
//
// 契约和 LLRT 那条完全一样：退出码 0 = 成功；日志经 host.info/warn/error 进面板的 logs 表；
// 运行记录由面板先建（pending），这里只负责让它能收尾。

import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
// 相对路径：面板把 host 核心写到 <data>/runner/host.mjs，把实例写到每个插件的根目录
// （插件侧 import 的是 './panel-host.mjs'）。一个相对路径 llrt 与 node 都认，不再要解析钩子。
import { load } from './host.mjs';
// host 核心：load() 把实例挂到 globalThis.__panelHost。**顺序有讲究** —— 必须在 import
// 插件入口之前：插件那份 './panel-host.mjs' 是另一个模块实例，日志队列与令牌都在核心这边。
const host = await load();
const [plugin, handler, runIdText, evtText] = process.argv.slice(2);
const runId = Number(runIdText || '-1');
// run_id = -1 表示「界面请求」：面板等的是插件返回值，不是一次运行记录。
const isWeb = runId < 0;
const evt = evtText ? JSON.parse(evtText) : null;

globalThis.__handlers = Object.create(null);

// 插件目录：面板传下来（PANEL_PLUGINS_DIR + 插件名）。
const pluginsDir = process.env.PANEL_PLUGINS_DIR || 'plugins';
const entry = (() => {
  // 面板算好入口就按它来（一包多插件 / 属地目录这些形状的规则在面板的 pluginfs 里），
  // 没给才按老规矩在自己目录里找。
  const told = process.env.PANEL_PLUGIN_ENTRY || '';
  if (told && fs.existsSync(told)) return told;
  const dir = path.join(pluginsDir, plugin);
  for (const cand of [path.join(dir, 'index.js'), path.join(dir, plugin + '.js'), path.join(pluginsDir, plugin + '.js')]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
})();

/** 写一行协议输出，**等它真的冲进管道**再返回。
 *
 * 为什么必须等：`process.stdout.write` 对管道是**异步**的，而下面 finally 里
 * 立刻 `process.exit()` 会把还没冲出去的尾巴丢掉。实测：界面请求的响应超过
 * 64 KB 时正好被截在 65536 字节，父进程解析成「插件没有响应」
 * （2026-12-07：mcloud 选了账号之后读数 502）。
 */
function writeOut(line) {
  return new Promise((resolve) => {
    process.stdout.write(line, () => resolve(undefined));
  });
}
async function main() {
  if (!entry) {
    throw new Error(`找不到插件 ${plugin}：${pluginsDir}/${plugin}/index.js 与 ${pluginsDir}/${plugin}.js 都不存在`);
  }
  // 顶层执行：插件在这里 register_cron / register_handler。
  // 注册请求会打到面板的 _runner/register_*（run 模式下面板只记账不采纳，cron 归它自己）。
  //
  // 加载期标记：入口文件顶层打的 info 是「加载期播报」（「插件已加载 v…」），
  // 一条任务一个进程之后它每次运行都会重打一遍。标成 loading 让面板把它降成 debug，
  // 只留 warn/error —— 那才是「这次加载出事了」。
  host.__setLoading(true);
  try {
    await import(pathToFileURL(entry).href);
  } finally {
    host.__setLoading(false);
  }

  const fn = globalThis.__handlers[handler];
  if (typeof fn !== 'function') {
    throw new Error(`没有这个 handler: ${handler}`);
  }
  const value = await fn(evt);
  // 界面请求（run_id = -1）要把返回值交给面板当响应体：一行 JSON 打到 stdout。
  // 任务运行不写 stdout —— 面板那边只认退出码，多打反而污染协议行。
  if (isWeb) {
    await writeOut(JSON.stringify({ ok: true, value: value === undefined ? null : value }) + '\n');
  }
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  const msg = e && (e.stack || e.message) ? String(e.stack || e.message) : String(e);
  // 插件给的结构化失败明细（约定：error.lines = 逐条人话，如 mgmusic 的
  // 「[migu-2716] FAIL 登录已失效…」）。只有一句「2/2 个账号失败」加栈，
  // 用户什么都看不出 —— 明细必须逐行进日志与 stderr（2026-12-11 用户截图）。
  const lines = e && Array.isArray(e.lines) ? e.lines.map(String).filter((x) => x.trim() !== '') : [];
  // stderr 顺序：**人话在前**（message + 明细行），栈殿后 —— 日志里「子进程报错」
  // 先看到为什么，栈留给要查现场的人（2026-12-11 用户：没有 message 只有栈）。
  process.stderr.write((e && e.message ? String(e.message) : msg) + '\n');
  for (const l of lines) process.stderr.write(l + '\n');
  if (msg !== (e && e.message ? String(e.message) : '')) process.stderr.write(msg + '\n');
  // 界面请求的失败也要给面板一行 JSON：面板靠它把插件原文显示成红字，
  // 只写 stderr 的话界面只能看到「没返回合法 JSON」。
  if (isWeb) {
    await writeOut(JSON.stringify({ ok: false, error: msg, lines }) + '\n');
  }
  try {
    for (const l of lines) host.error(l);
  } catch {}
  try {
    host.error('任务失败: ' + msg);
  } catch {}
} finally {
  // 日志在 host 核心的队列里排队（一个进程一份）：由这里统一 flush。
  try {
    await host.__flush();
  } catch {}
  // 显式退出：插件可能留了没清的定时器/句柄（Node 不会自己退）。
  process.exit(code);
}
