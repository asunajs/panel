// host API 的 **Node 实现（核心）** —— 和 LLRT 那份（src/hostapi.rs 的 WRAP）同一个形状。
//
// 一个进程一份的东西都在这里：日志队列、同步桥、令牌、installFetch 换掉的全局 fetch。
// 插件侧看到的是它的**实例**：<插件根>/panel-host.mjs = `export default createHost()`，
// 并且点名 re-export 这里的所有导出。
// 为什么分两半：插件不能再写裸说明符 `panel:host`，只能 import 自己目录里的相对路径 ——
// 那是**另一个模块实例**。若它自带队列/桥，runner 的 flush 与 installFetch 都管不到它
// （实测：日志丢、fetch 自己调自己、同步 API 报「桥没初始化」）。实例只做无状态转发。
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
// 原生 fetch 必须先抓住：installFetch() 之后全局 fetch 变成「走面板」的那份，
// 而 call() 自己就是靠 HTTP 和面板说话 —— 用全局那个会自己调自己（实测栈溢出）。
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
/// 实例只放**无状态**的转发；队列 / 桥 / 令牌都是模块级的（一个进程一份）。
export function createHost() {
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

  set_job_paused: (name, paused) => call('job', { op: 'paused', name: String(name), value: !!paused }),
  set_job_summary: (name, text) => call('job', { op: 'summary', name: String(name), value: String(text ?? '') }),
  set_job_blockers: (name, list) => call('job', { op: 'blockers', name: String(name), value: list ?? [] }),
  set_job_schedule: (name, opts) => call('job', { op: 'schedule', name: String(name), value: opts ?? {} }),

  smtp_send: (opts) => call('smtp_send', { opts: opts ?? {} }),

  panel_version: () => call('panel_version'),
  panel_at_least: (v) => call('panel_at_least', { version: String(v) }),
  config: () => call('config'),
  self_config: () => call('self_config'),
  plugin_dir: () => process.env.PANEL_PLUGIN_ROOT || null,
  plugin_data_dir: () => call('plugin_data_dir'),

  fetch: (url, opts) => call('fetch', { url: String(url), opts: opts ?? {} }),

  // 同步 API：Node 里做不到「阻塞等 HTTP」而不引入 worker/子进程，
  // 所以先明确报错 —— 宁可插件作者看到这句话，也不要静默给出错误结果。
  // 同步 fetch：和 host.fetch 同一条出站（代理 / SSRF / 限额），只是阻塞等待。
  // 老插件 `import { log } from 'panel:host'`（cmcc 就是），别名到 info。
  log: logFn('info'),
  // 异步 sqlite：以前 node 侧只有 *_sync，用异步 API 的插件换到 node 会拿到 undefined。
  sqlite_query: (sql, params) => call('sqlite', { op: 'query', sql: String(sql), params: params ?? null }),
  sqlite_exec: (sql, params) => call('sqlite', { op: 'exec', sql: String(sql), params: params ?? null }),

  // WebSocket：连接由**面板**代管（插件进程一次性的，跑完就退；弹幕要跨多次运行）。
  // 插件侧仍是同步 API，所以走同步桥。
  ws_open: (url, opts) => call('ws_open', { url: String(url), opts: opts ?? {} }),
  ws_send: (id, text) => call('ws_send', { id: Number(id), text: String(text) }),
  ws_recv: (id, ms) => call('ws_recv', { id: Number(id), timeout_ms: ms ?? null }),
  ws_close: (id) => call('ws_close', { id: Number(id) }),
  };
}

// 把全局 fetch 换成「走面板」的那一份。
//
// 为什么必须换：Node 原生 fetch **不读**面板的 net.proxy，也不受面板的出站规则约束。
// 不换的话，同一个插件在 node 上和在 llrt 上行为不一样（有代理的机器上 node 全废）。
// 换掉之后两边语义一致：同样的超时、同样的重定向上限、同样走面板的出口。
//
// 已知差异（写进文档，不假装一致）：响应是一次性读入内存，没有 res.body 流。
export function installFetch() {
  const b64ToBytes = (b64) => {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  };
  globalThis.fetch = async (input, init) => {
    let url = input;
    let i = init || {};
    if (input && typeof input === 'object' && typeof input.url === 'string') {
      i = Object.assign({ method: input.method, headers: input.headers }, i);
      url = input.url;
    }
    if (typeof url !== 'string') throw new TypeError('fetch: 第一个参数要是 URL 字符串或 Request');
    const o = {};
    if (i.method !== undefined) o.method = String(i.method);
    if (i.headers !== undefined) {
      const h = i.headers;
      if (h && typeof h.entries === 'function') {
        o.headers = {};
        for (const [k, v] of h.entries()) o.headers[k] = String(v);
      } else {
        o.headers = h;
      }
    }
    const body = i.body;
    if (body !== undefined && body !== null) {
      if (typeof body === 'string') {
        o.body = body;
      } else if (body instanceof URLSearchParams) {
        // 和浏览器一致：补默认 content-type（不补的话服务端按纯文本读，解析失败）
        o.body = body.toString();
        o.headers = Object.assign({}, o.headers || {});
        if (!Object.keys(o.headers).some((k) => k.toLowerCase() === 'content-type')) {
          o.headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
        }
      } else if (body instanceof ArrayBuffer) {
        o.body_base64 = Buffer.from(new Uint8Array(body)).toString('base64');
      } else if (ArrayBuffer.isView(body)) {
        o.body_base64 = Buffer.from(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)).toString('base64');
      } else if (typeof body.arrayBuffer === 'function') {
        // Blob / File
        o.body_base64 = Buffer.from(new Uint8Array(await body.arrayBuffer())).toString('base64');
        if (body.type) {
          o.headers = Object.assign({}, o.headers || {});
          if (!Object.keys(o.headers).some((k) => k.toLowerCase() === 'content-type')) o.headers['content-type'] = body.type;
        }
      } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
        // 明确报错，不要静默发出 "[object FormData]"。要发 multipart 就自己拼。
        throw new TypeError('fetch: 面板的 fetch 不支持 FormData 请求体（会变成无效包）。请自己拼 multipart 或改用 URLSearchParams');
      } else {
        o.body = String(body);
      }
    }
    if (i.redirect !== undefined) o.redirect = String(i.redirect);
    o.binary = true;
    const raw = await call('fetch', { url, opts: o });
    return new Response(b64ToBytes(raw.body_base64), {
      status: raw.status,
      headers: raw.headers,
    });
  };
}

/// runner 脚本的入口：把「一个进程一份」的东西建好并挂到全局，返回 host 实例。
///
/// 这里**必须最先执行**（import 它 + `await load()`，在 import 插件入口之前）：
/// `nativeFetch` 要先抓住原生那个，插件里再装面板的 fetch 才不会递归。
///
/// 同步桥已经不在了：插件一律 async（await host.fetch / sqlite_query / ws_*），
/// 没有「阻塞等结果」这回事，也就不需要 worker + Atomics。
export async function load() {
  const host = createHost();
  globalThis.__panelHost = host;
  installFetch();
  return host;
}
