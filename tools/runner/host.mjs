// host API 的 **Node 实现（核心）** —— 和 LLRT 那份（src/hostapi.rs 的 WRAP）同一个形状。
//
// 一个进程一份的东西都在这里：日志队列、令牌。
// 插件侧看到的是它的**实例**：<插件根>/panel-host.mjs = `export default createHost()`，
// 并且点名 re-export 这里的所有导出。
// 为什么分两半：插件不能再写裸说明符 `panel:host`，只能 import 自己目录里的相对路径 ——
// 那是**另一个模块实例**。若它自带日志队列，runner 的 flush 就管不到它
// （实测：日志全丢）。实例只做无状态转发。
//
// 每个 op 都映射成对面板的一次 HTTP 调用（面板侧见 src/runner.rs）。为什么走 HTTP 而不是
// 直连 sqlite/文件：面板已经在这些 op 上做了脱敏、限额、SSRF、镜像、串行落库，插件绕过它
// 就等于把那些保证丢掉一半。
//
// 令牌：父进程起 runner 时给 PANEL_RUN_TOKEN（只对这一次运行有效），
// 面板校验「令牌 ↔ 插件 ↔ run_id」三者一致。
//
// 入口是 load()：runner 脚本最先 import 本文件并 `await load()`（在 import 插件入口之前）。

const BASE = process.env.PANEL_HOST_URL || 'http://127.0.0.1:8787';

// call() 走的是面板回调 API（/api/_runner/*），不是插件的网络 —— 用的就是全局 fetch。
const nativeFetch = globalThis.fetch;

const TOKEN = process.env.PANEL_RUN_TOKEN || '';
// declare 模式：只收集声明（cron / handler / 界面），不起任务、不连面板。
const DECLARE = process.env.PANEL_DECLARE === '1';

async function call(op, payload) {
  const r = await nativeFetch(BASE + '/api/_runner/' + op, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-runner-token': TOKEN },
    body: JSON.stringify(payload ?? {}),
  });
  const text = await r.text();
  let v;
  try {
    v = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`面板返回的不是 JSON（${r.status}）：${text.slice(0, 200)}`);
  }
  if (!r.ok || (v && v.ok === false)) {
    throw new Error((v && (v.error || v.detail)) || `面板拒绝了 ${op}（${r.status}）`);
  }
  return v && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v;
}

// 日志：本地排队 + 批量发，避免每条日志一次 HTTP（一次任务可能打几百行）。
// 进程退出前必须 flush —— run.mjs 的 finally 会 await host.__flush()。
const logQueue = [];
let flushing = null;
/// 定时冲的把手：攒批是为了少发 HTTP，但**不能等到 32 条或进程退出**才发 ——
/// 长任务里插件可能十几秒才打一行，界面上就是「半天没动静，然后一堆」。
/// 400ms 冲一次：足够合并高频日志，也让人眼觉得是实时的（2026-12-07 用户反馈）。
let flushTimer = null;
const FLUSH_DELAY_MS = 400;
function scheduleFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushLogs();
  }, FLUSH_DELAY_MS);
  // 别因为这个定时器把进程吊着（插件跑完该退就退）。
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}
function enqueueLog(level, message) {
  logQueue.push({ level, message: String(message) });
  if (logQueue.length >= 32) {
    void flushLogs();
    return;
  }
  scheduleFlush();
}
async function flushLogs() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (flushing) return flushing;
  if (logQueue.length === 0) return;
  const batch = logQueue.splice(0, logQueue.length);
  flushing = call('log', { lines: batch })
    .catch(() => {})
    .finally(() => {
      flushing = null;
      // 冲的过程中又进来的日志：接着冲，别等下一次 enqueue 或进程退出。
      if (logQueue.length > 0) scheduleFlush();
    });
  return flushing;
}

/// 加载期标记：入口文件顶层求值期间为 true。
/// 面板收到日志时把 info 降成 debug（见 src/runner.rs 的 log 端点）——
/// 「一条任务一个进程」之后，顶层那几条「插件已加载」会每轮重打一遍。
let loading = false;
/// 导出给 declare.mjs 用：那边没有 host 实例（核心是 load() 进来的），只有模块级函数。
export function setLoading(v) {
  loading = !!v;
  // 每次进入加载期重新计数：一次进程只放行一条「开始加载」。
  if (loading) loadingLogged = false;
}

// 加载期（入口文件顶层求值）的 info 基本丢掉：一条任务一个进程，顶层每次都重跑，
// 「插件已加载 v…」这类播报每轮刷一条。降到 debug 不够（日志页切「全部」照样满屏）。
// 加载期只留 warn/error —— 那才是「这次加载出事了」。
//
// 但**第一条要放行**：否则「派发 → 插件第一行业务日志」之间是一个纯空白
// （2026-12-07 mcloud-daily 有 3 分 9 秒），界面上看起来就是卡死。
// 留一条就足以把「进程起来了、正在加载」和「根本没起来」区分开。
let loadingLogged = false;
const logFn = (level) => (message) => {
  if (loading && level === 'info') {
    if (loadingLogged) return;
    loadingLogged = true;
  }
  enqueueLog(level, message);
};

/// 建一份 host 实例（插件侧那份 `./panel-host.mjs` 就是 `export default createHost()`）。
/// 实例只放**无状态**的转发；日志队列 / 令牌都是模块级的（一个进程一份）。
export function createHost() {
  // 此刻的全局 fetch：新面板 = node 原生（undici）；0.10.x 旧面板 = 此时还没被
  // installFetch 接管，也是原生的。**抓在这里**，保证 host.fetch 永远不被面板改道。
  const ownFetch = globalThis.fetch;
  return {
  debug: logFn('debug'),
  info: logFn('info'),
  warn: logFn('warn'),
  error: logFn('error'),
  __flush: async () => {
    await flushLogs();
    while (flushing) await flushing;
  },
  /// 由 run.mjs / declare.mjs 在入口求值前后调用（见上面的 loading 注释）。
  __setLoading: (v) => setLoading(v),

  // 通知：Node 侧先只落一条日志（面板的 notify 通道要额外接一层，见 docs/plugins.md）。
  notify: async (title, body) => enqueueLog('info', '通知: ' + String(title) + (body === undefined ? '' : ' — ' + String(body))),
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))),

  // 注册类：只有 __declare 模式有意义（run 模式下注册会被丢弃，cron 归面板）。
  register_cron: async (name, cron, budget_ms, opts) => {
    if (DECLARE) {
      (globalThis.__declared.crons ||= []).push({ name: String(name), cron: String(cron), budget_ms: budget_ms ?? null, opts: opts ?? null });
      return null;
    }
    return call('register_cron', { name: String(name), cron: String(cron), budget_ms: budget_ms ?? null, opts: opts ?? null });
  },
  register_handler: async (name, fn, budget_ms, opts) => {
    globalThis.__handlers[String(name)] = fn;
    if (DECLARE) {
      (globalThis.__declared.handlers ||= []).push({ name: String(name), budget_ms: budget_ms ?? null, opts: opts ?? null });
      return null;
    }
    return call('register_handler', { name: String(name), budget_ms: budget_ms ?? null, opts: opts ?? null });
  },
  register_web: async (v) => {
    if (DECLARE) { (globalThis.__declared.web ||= []).push(v ?? null); return null; }
    // 和 llrt 那份一致：函数挂固定名字 `__route`，面板按名字派发（见 hostapi::op_register_web）。
    // 不挂的话，node/bun 下插件自己的接口一律 404「没有这个 handler: __route」。
    if (typeof v === 'function') globalThis.__handlers.__route = v;
    return call('register_web', { value: null });
  },
  sidebar: (v) => {
    const val = typeof v === 'string' ? { title: v } : (v ?? {});
    if (DECLARE) { globalThis.__declared.sidebar = val; return null; }
    return call('sidebar', { value: val });
  },

  // set_job_*：declare 期 HTTP 还没起，直接 call 必然连接失败 —— 攒进声明结果，
  // 由面板在加载完成后回放（main.rs 的 jobs 段；调度器侧对「比注册先到」的 op 另有兜底）。
  // run 模式下任务行已存在，照常直发。
  set_job_paused: (name, paused) => {
    if (DECLARE) { (globalThis.__declared.jobs ||= []).push({ op: 'paused', name: String(name), value: !!paused }); return null; }
    return call('job', { op: 'paused', name: String(name), value: !!paused });
  },
  set_job_summary: (name, text) => {
    if (DECLARE) { (globalThis.__declared.jobs ||= []).push({ op: 'summary', name: String(name), value: String(text ?? '') }); return null; }
    return call('job', { op: 'summary', name: String(name), value: String(text ?? '') });
  },
  set_job_blockers: (name, list) => {
    if (DECLARE) { (globalThis.__declared.jobs ||= []).push({ op: 'blockers', name: String(name), value: list ?? [] }); return null; }
    return call('job', { op: 'blockers', name: String(name), value: list ?? [] });
  },
  set_job_schedule: (name, opts) => {
    if (DECLARE) { (globalThis.__declared.jobs ||= []).push({ op: 'schedule', name: String(name), value: opts ?? {} }); return null; }
    return call('job', { op: 'schedule', name: String(name), value: opts ?? {} });
  },

  smtp_send: (opts) => call('smtp_send', { opts: opts ?? {} }),

  panel_version: () => call('panel_version'),
  panel_at_least: (v) => call('panel_at_least', { version: String(v) }),
  config: () => call('config'),
  self_config: () => call('self_config'),
  plugin_dir: () => process.env.PANEL_PLUGIN_ROOT || null,
  plugin_data_dir: () => call('plugin_data_dir'),

  // host.fetch：**名字保留，实现换掉**（0.10.10 起）。老插件（shop 0.4.3 / mgmusic 0.9.0 /
  // 旧版 mcloud）还在 host.fetch(...)，直接删名字 = 它们的商店与签到一起死，而商店死了
  // 又没法自更新（2026-12-11 实报）。实现 = createHost 时抓的 ownFetch（node 原生，
  // 不走面板、没有 SSRF 门），包成老契约形状 { status, headers 平铺, body 文本 }；
  // binary: true 给 body_base64；网络层失败照旧抛错，HTTP 状态码交给插件自己判。
  fetch: async (url, opts) => {
    const o = opts ?? {};
    const init = { method: o.method ?? "GET", headers: o.headers ?? {} };
    if (o.body !== undefined && o.body !== "") init.body = String(o.body);
    if (typeof o.timeout_ms === "number" && o.timeout_ms > 0) init.signal = AbortSignal.timeout(o.timeout_ms);
    const res = await ownFetch(String(url), init);
    const headers = {};
    res.headers.forEach((v, k) => { headers[k] = v; });
    if (o.binary === true) {
      const buf = await res.arrayBuffer();
      return { status: res.status, headers, body: "", body_base64: Buffer.from(buf).toString("base64"), body_error: null, truncated: false };
    }
    return { status: res.status, headers, body: await res.text(), body_error: null, truncated: false };
  },

  // 老插件 `import { log } from 'panel:host'`（cmcc 就是），别名到 info。
  log: logFn('info'),
  // sqlite 一律异步：同步版本（*_sync）随同步桥一起删了 —— 插件写 `await host.sqlite_query`。
  sqlite_query: (sql, params) => call('sqlite', { op: 'query', sql: String(sql), params: params ?? null }),
  sqlite_exec: (sql, params) => call('sqlite', { op: 'exec', sql: String(sql), params: params ?? null }),

  };
}

/// runner 脚本的入口：建 host 实例、挂到全局，返回它。
///
/// 这里**必须最先执行**（import 它 + `await load()`，在 import 插件入口之前）：
/// 模块顶层的 `nativeFetch` 要抓住**原生**那个 —— 插件可能改写全局 `fetch`（包装、
/// 加头、打日志），runner 自己的回调（`/api/_runner/*`）不能被它套进去。
///
/// 没有同步 API，也没有桥：插件一律 async（`await host.sqlite_query`、自己用全局
/// `fetch` / WebSocket），没有「阻塞等结果」这回事，不需要 worker + Atomics。
export async function load() {
  const host = createHost();
  globalThis.__panelHost = host;
  return host;
}
