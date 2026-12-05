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
// host 核心：桥与 installFetch 都在 load() 里建好。**顺序有讲究** —— 必须在 import
// 插件入口之前，因为插件那份 './panel-host.mjs' 是另一个模块实例，要用这里的桥和原生 fetch。
const host = await load();
const [plugin, handler, runIdText, evtText, modeArg] = process.argv.slice(2);
const runId = Number(runIdText || '-1');
const evt = evtText ? JSON.parse(evtText) : null;
// `web` 模式（`panel __web` 的 node 版）：处理**一次界面请求**，结果要以
// 一行 JSON 打到 stdout —— 面板读的就是它。
//
// 为什么复用这个脚本而不是另写一个：加载插件、装 host、跑 handler 那一整套
// 两条路完全一样，差别只在「结果怎么交回去」。另写一份等于把这段复制一遍，
// 以后改一处忘一处（llrt 侧就是 __run/__web 共用一个 childrun）。
const isWeb = modeArg === 'web';

globalThis.__handlers = Object.create(null);

// 插件目录：面板传下来（PANEL_PLUGINS_DIR + 插件名）。
const pluginsDir = process.env.PANEL_PLUGINS_DIR || 'plugins';
const entry = (() => {
  const dir = path.join(pluginsDir, plugin);
  for (const cand of [path.join(dir, 'index.js'), path.join(dir, plugin + '.js'), path.join(pluginsDir, plugin + '.js')]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
})();

async function main() {
  if (!entry) {
    throw new Error(`找不到插件 ${plugin}：${pluginsDir}/${plugin}/index.js 与 ${pluginsDir}/${plugin}.js 都不存在`);
  }
  // 顶层执行：插件在这里 register_cron / register_handler。
  // 注册请求会打到面板的 _runner/register_*（run 模式下面板只记账不采纳，cron 归它自己）。
  await import(pathToFileURL(entry).href);

  const fn = globalThis.__handlers[handler];
  if (typeof fn !== 'function') {
    throw new Error(`没有这个 handler: ${handler}`);
  }
  const out = await fn(evt);
  if (isWeb) {
    // 形状和 llrt 的 `__web` 一致：面板两边共用同一段解析。
    process.stdout.write(JSON.stringify({ ok: true, value: out === undefined ? null : out }) + '\n');
  }
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  const msg = e && (e.stack || e.message) ? String(e.stack || e.message) : String(e);
  if (isWeb) {
    // 界面请求的失败要**以 JSON 交回**：面板按 ok:false 把它变成 502 的 detail，
    // 而不是「没返回合法 JSON（EOF）」—— 后者把真正的原因藏起来了。
    process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  }
  // 先写 stderr：面板一定收得到（父进程会把它记进日志），
  // 而 host.error 走 HTTP —— 万一连不上面板，那条路是哑的。
  process.stderr.write(msg + '\n');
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
