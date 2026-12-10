// `panel __declare` 的 **Node 版**：跑一遍插件的顶层，把它注册了什么打印出来。
//
// 为什么需要它：面板不再把插件加载进自己的进程（运行时分离），但「这个插件有哪些定时任务」
// 必须有人告诉面板。这个动作就是声明：加载 → 收集 → 打印 JSON → 退出，不跑任何任务。
//
// 输出（一行 JSON）：
//   {"crons":[{"name","cron","budget_ms","opts"}],
//    "handlers":[{"name","budget_ms","opts"}],
//    "web":[...], "sidebar":{...}}

import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
// 面板把 host 核心写在这一份脚本旁边；插件入口 import 的是它自己目录里的 './panel-host.mjs'
// （实例，转发到核心）。两边是同一个进程里的两份模块 —— 先 load() 核心，插件那份才拿得到
// 同一个 `__panelHost`（日志队列与令牌都是模块级的，实例只做无状态转发）。
import { load, setLoading } from './host.mjs';

await load();

globalThis.__handlers = Object.create(null);
globalThis.__declared = {};

const plugin = process.argv[2];
const pluginsDir = process.env.PANEL_PLUGINS_DIR || 'plugins';

/// 入口文件：面板算好就按它来（一包多插件 / 属地目录这些形状，规则在面板的 pluginfs 里），
/// 没给才按老规矩在自己目录里找 —— 脚本不要重新发明查找规则，两边必然对不上。
function entryOf(name) {
  const told = process.env.PANEL_PLUGIN_ENTRY || '';
  if (told && fs.existsSync(told)) return told;
  const dir = path.join(pluginsDir, name);
  for (const cand of [path.join(dir, 'index.js'), path.join(dir, name + '.js'), path.join(pluginsDir, name + '.js')]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

const entry = entryOf(plugin);
if (!entry) {
  process.stderr.write(`找不到插件 ${plugin}\n`);
  process.exit(1);
}

try {
  // 声明期就是加载期：这时打的 info 都算「加载期播报」（面板会降成 debug）。
  setLoading(true);
  try {
    await import(pathToFileURL(entry).href);
  } finally {
    setLoading(false);
  }
} catch (e) {
  process.stderr.write(String((e && (e.stack || e.message)) || e) + '\n');
  process.exit(1);
}

process.stdout.write(JSON.stringify(globalThis.__declared || {}) + '\n');
process.exit(0);

