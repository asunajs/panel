// `panel __run` 的 **Node 版**：跑一个插件的 handler，然后退出。
//
// 用法（由面板起，不给人手敲）：
//   node --import <loader.mjs> run.mjs <插件> <handler> <run_id> [事件 JSON]
//
// 契约和 LLRT 那条完全一样：退出码 0 = 成功；日志经 host.log 进面板的 logs 表；
// 运行记录由面板先建（pending），这里只负责让它能收尾。

import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import host, { installFetch, initSyncBridge } from 'panel:host';
import { createSyncBridge } from './sync-bridge.mjs';

// 同步 API 的桥：worker + Atomics.wait（插件调 host.http_fetch 时才会用到）。
initSyncBridge(
  createSyncBridge({
    base: process.env.PANEL_HOST_URL || 'http://127.0.0.1:8787',
    token: process.env.PANEL_RUN_TOKEN || '',
  }),
);

// 全局 fetch 换成走面板的那一份（代理 / 出站规则 / 重定向上限与 LLRT 一致）
installFetch();

const [plugin, handler, runIdText, evtText] = process.argv.slice(2);
const runId = Number(runIdText || '-1');
const evt = evtText ? JSON.parse(evtText) : null;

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
  await fn(evt);
}

let code = 0;
try {
  await main();
} catch (e) {
  code = 1;
  const msg = e && (e.stack || e.message) ? String(e.stack || e.message) : String(e);
  // 先写 stderr：面板一定收得到（父进程会把它记进日志），
  // 而 host.error 走 HTTP —— 万一连不上面板，那条路是哑的。
  process.stderr.write(msg + '\n');
  try {
    host.error('任务失败: ' + msg);
  } catch {}
} finally {
  try {
    await host.__flush();
  } catch {}
  // 显式退出：插件可能留了没清的定时器/句柄（Node 不会自己退）。
  process.exit(code);
}
