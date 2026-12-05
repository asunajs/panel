// 面板控制台 · 地基：小工具、主题、API 封装、确认弹窗。
// 第 226 轮从单文件 app.js 按区块切出来（顺序见 tools/web/build.mjs）；
// 拼回去和原来的 app.js 逐字节相同 —— 目的是让 app.js 能逐块迁 TypeScript。
// panel-llrt 控制台前端。零构建、无框架、无外部依赖。
//
// 纪律（沿用仓库其它部分）：
// - 令牌只走请求头，绝不进 URL；只存本机 localStorage。
// - 所有外部可控文本一律 textContent / createTextNode，不用 innerHTML 拼字符串。
// - 页面状态只有一份 state，渲染函数只读它。

// ---------------------------------------------------------------- 类型
//
// script 文件（不写 import/export）的顶层声明是**全局**的：别的 app-*.js 直接引用
// `state` / `$` / `api`，迁到 .ts 后这些名字的类型对后面几段可见 —— 这是逐块迁移的底座。
//
// `state` 里没把握的字段（服务端 JSON）先标 `unknown`：读的地方必须自己收窄，
// 比 `any` 强 —— `any` 会把拼错的字段名也放过去。

// ---------------------------------------------------------------- 领域形状
//
// 真源是 Rust 侧的序列化结构（`src/scheduler.rs` 的 TaskView / PluginView，
// `src/web.rs` 的 runs / files 组装处）。这里只声明**界面真正读到**的字段：
// 少写一个，tsc 会在用到的地方报错，补上就行 —— 比写 `Record<string, unknown>`
// 然后到处 `as any` 强得多（那样拼错字段名永远不会报）。

/** 一个定时任务（`/api/state` 的 tasks[]）。 */
interface TaskRow {
  plugin: string;
  name: string;
  cron: string;
  cron_override: string | null;
  cron_base: string;
  suggest_budget_ms: number;
  budget_override: number | null;
  pending_adopt: boolean;
  summary: string | null;
  blockers: string[];
  lead_ms: number;
  params: unknown;
  manual: boolean;
  budget_ms: number;
  enabled: boolean;
  deleted: boolean;
  next_at: number;
  tripped: boolean;
  trips: number;
  in_flight: boolean;
  run_started: number | null;
  runs: number;
  runs_total: number;
  last_run: number | null;
  last_error: string | null;
  /** 按需加载的占位任务（插件还没装进内存）。 */
  lazy?: boolean;
  /** 一次性调用造出来的临时任务（不进主表，单独折叠）。 */
  ephemeral?: boolean;
}

/** 一个插件（`/api/state` 的 plugins[]）。 */
interface PluginRow {
  name: string;
  group: string;
  busy: boolean;
  tasks: number;
  has_web: boolean;
  nav: { title: string; order: number } | null;
  /** 清单里的标题（列表接口合并过，卡片优先用它）。 */
  title?: string;
  /** 按需加载：这次启动没装进内存。 */
  lazy?: boolean;
  /** 清单（`<name>.panel.json`）：标题、版本、声明式页面都在里面。 */
  manifest?: PluginManifest | null;
}

/** 清单里界面用得到的部分。 */
interface PluginManifest {
  title?: string;
  version?: string;
  description?: string;
  order?: number;
  nav?: { title: string; order: number } | null;
  config?: { fields?: unknown[]; actions?: unknown[] };
  views?: unknown[];
  warnings?: string[];
  /** 面板打开时要调的插件路由（清单里声明的）。 */
  on_panel_open?: string;
}

/** 一次运行（runs 表的一行）。 */
interface RunRow {
  id: number;
  plugin: string;
  task: string;
  started_at: number;
  ended_at: number | null;
  status: string;
  error: string | null;
}

/** 一条日志。 */
interface LogRow {
  id?: number | null;
  ts: number;
  level: string;
  message: string;
  plugin?: string | null;
  run_id?: number | null;
  source?: string | null;
}

/** 插件目录里的一个文件（`/api/plugins/files` 的 files[]）。 */
interface FileRow {
  name: string;
  group: string;
  version: string;
  bytes: number;
  modified_ms: number | null;
  loaded: boolean;
  webui: boolean;
  multi?: boolean;
  entry?: string;
  nav?: { title: string; order: number } | null;
  declared_ui?: boolean;
  /** 这个插件的界面是不是「系列共享」的那份（`<series>.webui/`）。 */
  series_webui?: boolean;
}

/** 一个脚本（`/api/scripts` 的一行）。 */
interface ScriptRow {
  name: string;
  title?: string;
  runtime?: string;
  cron?: string | null;
  budget_ms?: number;
  enabled?: boolean;
  last_run?: number | null;
  runs?: number;
}

/** `/api/state` 的 health：库/发件箱/告警。 */
interface HealthRow {
  plugins?: number;
  failed?: { name: string; error?: string }[];
  warnings?: string[];
  outbox?: { pending?: number; failed?: number };
  db?: { bytes?: number; wal_bytes?: number };
  [k: string]: unknown;
}

/** `/api/state` 的 stats：调度器自报的读数。 */
interface StatsRow {
  uptime_ms?: number;
  ticks?: number;
  heartbeat_ms?: number;
  /** null = 这次没取到（插件正忙，runtime 锁在它手里）。 */
  js_memory_bytes?: number | null;
  js_memory_total?: number;
  js_memory_measured?: number;
  default_budget_ms?: number;
  max_budget_ms?: number;
  budget_kills?: number;
  db_bytes?: number;
  [k: string]: unknown;
}

/** 排队等执行位的一次运行（`/api/state` 的 pending[]）。 */
interface PendingRow {
  plugin: string;
  name: string;
  /** once = 插件生成的一次性调用；否则手动执行。 */
  source?: string;
  /** 排第几位（1 起）。 */
  position?: number;
  waited_ms?: number;
}

/** 一条通知（铃铛里的）。 */
interface NotifyRow {
  id?: number;
  ts?: number;
  level?: string;
  title?: string;
  body?: string;
  plugin?: string | null;
  task?: string | null;
  run_id?: number | null;
  read?: boolean;
}

/** 面板的全部界面状态。只有一份，渲染函数只读它。 */
interface PanelState {
  token: string;
  view: string;
  version: string;
  os: string;
  ui: { source: string; version: string };
  uiInstalled: unknown[];
  uiLatest: unknown;
  /** 一键更新的任务状态（phase: idle/downloading/ready/draining/restarting/failed）。 */
  updateJob: Record<string, any>;
  auth: boolean;
  plugins: PluginRow[];
  files: FileRow[];
  scripts: ScriptRow[];
  scriptMeta: unknown;
  notify: { unread: number; items: NotifyRow[] };
  tasks: TaskRow[];
  pending: PendingRow[];
  stats: StatsRow | null;
  config: unknown;
  runs: RunRow[];
  runPlugins: string[];
  health: HealthRow | null;
  logMode: boolean;
  logRows: LogRow[];
  logTotal: number;
  logBefore: number | null;
  runsTotal: number | null;
  runsLoading: boolean;
  dashRuns: RunRow[];
  dashLogs: LogRow[];
  logs: LogRow[];
  logLastId: number | null;
  logsPaused: boolean;
  logLevel: string;
  logSource: string;
  disk: Record<string, unknown>;
  logQuery: string;
  q: { plugins: string; tasks: string; runs: string; scripts: string };
  fp: { tasks: string; runs: string };
  onlyFailed: boolean;
  showDeleted: boolean;
  drawerPlugin: string | null;
  drawerKind: string;
  drawerScript: string | null;
  settingsTab: string;
  /** 表格排序状态，按视图名索引（tasks / runs）。 */
  sort: Record<string, { key: string; dir: number }>;
  loaded: boolean;
  lastSync: number;
  syncFailed: boolean;
  frame: number;
  /** 禁用（不再加载）的插件名。 */
  disabled: string[];
  /** 暂停定时（仍驻留）的插件名。 */
  suspended?: string[];
  /** 有文件但没加载起来的插件：[{name, error}]。 */
  failed: { name: string; error?: string }[];
  /** 保留策略（运行记录/日志各留多少条）。 */
  retention?: Record<string, any>;
  /** 通知发件箱（外发渠道的待发/失败计数）。 */
  outbox?: Record<string, unknown>;
  /** 库文件大小等读数。 */
  db?: Record<string, unknown>;
  /** 「面板已打开」钩子跑过没有（键是「插件 + 钩子路径」）。 */
  panelHooksDone?: Set<string>;
  /** 每个钩子试了几次（超过上限就不试了）。 */
  panelHookTries?: Map<string, number>;
  /** 检查更新的状态（6 小时缓存 + 手动触发）。 */
  update: Record<string, any>;
  /** 正在盯着的更新任务（重启后回来看进度用）。 */
  updateWatching?: unknown;
  /** 刷新重入保护（第 190 轮）：慢网下一轮没回来时，5s 后的定时器直接跳过。 */
  refreshing?: boolean;
}

// app-settings.js 还没迁到 .ts（另一会话正在改它）。它定义、别的文件在用的名字
// 先在这里按「参数宽松、返回值 any」声明；等它迁过来就把这一整块删掉。
declare function openPluginSource(name: string): Promise<void>;
declare function deletePlugin(name: string): Promise<void>;

// app-settings.js 还没迁到 .ts（另一会话正在改它）。这些名字它定义、app-misc 在用 ——
// 先按「参数宽松、返回值 any」声明，等 app-settings 迁过来就把这一整块删掉
// （那时它们是真定义，类型检查自然接上）。
declare var NOTIFY: any;
declare var NOTIFY_KINDS: any;
declare function changeTokenBox(): any;
declare function checkUiPackUpdate(force?: any): any;
declare function configError(msg?: any): any;
declare function createPlugin(): any;
declare function createScript(): any;
declare function formatConfig(): any;
declare function installUiPack(file?: any): any;
declare function loadConfig(): any;
declare function loadConfigEditor(): any;
declare function loadPluginFiles(): any;
declare function loadScripts(): any;
declare function loadUiPack(): any;
declare function notifyBtn(text?: any, kind?: any, onClick?: any): any;
declare function notifyFoot(box?: any, buttons?: any): any;
declare function notifyGroup(title?: any): any;
declare function notifyInput(value?: any, placeholder?: any, type?: any): any;
declare function notifyLine(label?: any, node?: any, hint?: any, wide?: any): any;
declare function notifySelect(pairs?: any, cur?: any): any;
declare function openNewPlugin(): any;
declare function openNewScript(): any;
declare function openScriptSource(name?: any): any;
declare function panelConfirm(opts?: any): any;
declare function renderNotifyMain(): any;
declare function renderNotifySide(): any;
declare function renderNotifyTab(): any;
declare function renderScripts(): any;
declare function renderUiPack(): any;
declare function resetUiPack(): any;
declare function runScript(name?: any): any;
declare function runTest(): any;
declare function saveConfig(): any;
declare function saveConfigForm(): any;
declare function savePluginSource(): any;
declare function saveScriptSource(): any;
declare function setSettingsTab(name?: any): any;
declare function setupBox(): any;
declare function splitList(text?: any): any;
declare function srcGotoLine(): any;
declare function srcPosRefresh(): any;

const TOKEN_KEY = 'panel-llrt-token';
const THEME_KEY = 'panel-llrt-theme';
const LOG_RING = 500;
const POLL_MS = 5000;

const state: PanelState = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  view: 'dashboard',
  version: '',
  /** 平台名（windows / macos / linux），来自 /api/state。界面据此换文案与默认值。 */
  os: '',
  /** 界面资源来源（内置 / 界面包）：来自 /api/state 的 `ui`。 */
  ui: { source: 'builtin', version: '' },
  /** 装过的界面包版本（`GET /api/ui` 的 installed）。 */
  uiInstalled: [],
  /** 面板仓里有没有给当前版本的界面包（`GET /api/ui/check`）。 */
  uiLatest: null,
  /** 一键更新任务：idle / downloading / ready / draining / restarting / failed。 */
  updateJob: { phase: 'idle' },
  update: {},
  auth: false,
  plugins: [],
  /** 插件目录里的文件（含未加载的：语法错的插件只能在界面里修）。 */
  files: [],
  /** 脚本列表（第三方程序 + 可选 cron）。 */
  scripts: [],
  scriptMeta: null,
  /** 通知：铃铛上的未读数 + 列表。 */
  notify: { unread: 0, items: [] },
  tasks: [],
  /** 排队等执行位的运行：任务表末尾的「排队 第 N 位」。 */
  pending: [],
  stats: null,
  config: null,
  runs: [],
  /** 运行记录里出现过的插件名（服务端去重）：筛选下拉要用，含已卸载插件的历史行。 */
  runPlugins: [],
  health: null,
  logMode: false,
  logRows: [],
  logTotal: 0,
  logBefore: null,
  /** 服务端算的总条数（按当前插件筛选），用来显示「已加载 N / 共 M」。 */
  runsTotal: null,
  runsLoading: false,
  dashRuns: [],
  dashLogs: [],
  logs: [],
  /** 最后一条**带 id** 的日志（补发/回填来的才有）。断线重连带它去补空档。 */
  logLastId: null,
  logsPaused: false,
  logLevel: '',
  // 日志来源过滤：panel / plugin / script / http（空 = 全部）
  logSource: '',
  // 磁盘快照（/api/state 的 disk）：{ total, avail, data_bytes, data_files, partial }
  disk: {},
  logQuery: '',
  q: { plugins: '', tasks: '', runs: '', scripts: '' },
  /** 下拉筛选：按插件过滤任务 / 运行记录。 */
  fp: { tasks: '', runs: '' },
  onlyFailed: false,
  // 任务页是否显示「已删除」（墓碑）的行
  showDeleted: false,
  /** 抽屉当前打开的插件（源码页签保存要用）。 */
  drawerPlugin: null,
  /** 抽屉里放的是插件还是脚本：保存按钮要分流。 */
  drawerKind: 'plugin',
  drawerScript: null,
  settingsTab: 'general',
  sort: { tasks: { key: 'next_at', dir: 1 }, runs: { key: 'id', dir: -1 } },
  loaded: false,
  lastSync: 0,
  syncFailed: false,
  frame: 0,
  disabled: [],
  failed: [],
};

/** 按 id 取元素。**返回非 null**：id 都写在 index.html 里，缺了就是编程错误 ——
 *  以前是 `null.textContent` 当场抛，现在让类型也这么说，调用处不必逐个判空。 */
const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;

// ---------------------------------------------------------------- 小工具

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 日志 / 运行记录行的时间：带日期 —— 只显示时分秒的话，隔天翻日志根本
 *  不知道是哪天的。月-日 + 时分秒，等宽数字对齐。 */
function fmtLogTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function fmtDateTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 普通用户看的是「多久以前」，不是时间戳。 */
function relTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff < 0) return '待运行';
  const s = Math.floor(diff / 1000);
  if (s < 45) return '刚刚';
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
  if (s < 86400 * 7) return Math.floor(s / 86400) + ' 天前';
  return fmtDateTime(ms);
}

function humanMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return (ms / 1000).toFixed(1) + ' 秒';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时 ' + (m % 60) + ' 分';
  return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
}

function humanDur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '进行中';
  if (ms < 1000) return ms + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(2) + ' s';
  return humanMs(ms);
}

function humanBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

// 按标签收窄：`el('button')` 直接是 HTMLButtonElement（不然每个 `.type = 'button'`
// 都要 `as`）。只列面板真用到的标签，其余落到 HTMLElement。
function el(tag: 'button', cls?: string, text?: string | number): HTMLButtonElement;
function el(tag: 'input', cls?: string, text?: string | number): HTMLInputElement;
function el(tag: 'select', cls?: string, text?: string | number): HTMLSelectElement;
function el(tag: 'textarea', cls?: string, text?: string | number): HTMLTextAreaElement;
function el(tag: 'a', cls?: string, text?: string | number): HTMLAnchorElement;
function el(tag: 'td', cls?: string, text?: string | number): HTMLTableCellElement;
function el(tag: 'th', cls?: string, text?: string | number): HTMLTableCellElement;
function el(tag: 'tr', cls?: string, text?: string | number): HTMLTableRowElement;
function el(tag: 'table', cls?: string, text?: string | number): HTMLTableElement;
function el(tag: 'option', cls?: string, text?: string | number): HTMLOptionElement;
function el(tag: 'label', cls?: string, text?: string | number): HTMLLabelElement;
function el(tag: 'form', cls?: string, text?: string | number): HTMLFormElement;
function el(tag: 'img', cls?: string, text?: string | number): HTMLImageElement;
function el(tag: string, cls?: string, text?: string | number): HTMLElement;
function el(tag: string, cls?: string, text?: string | number): HTMLElement {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** 原地改文本：一个节点都不新建、也不扔。
 *
 *  为什么不用 `node.textContent = x`：它每次都**丢掉旧的 Text 节点、造一个新的**。
 *  于是「数字每 5s 刷一遍」的卡片、每秒刷一次的「N 秒前」，就成了 DevTools
 *  「DOM 节点」里一条只涨不跌的锯齿 —— 实测仪表盘 **8.8 节点/秒**，
 *  而挂载元素（`getElementsByTagName('*').length`）**零变化**：涨的全是这种
 *  「一换一扔」的文本节点，等 GC 才回落。只改 `nodeValue` 不换节点，
 *  值变了也照样不产生垃圾。 */
function setText(node: Node | null, value: unknown): void {
  if (!node) return;
  const v = value == null ? '' : String(value);
  const only = node.childNodes.length === 1 ? node.firstChild : null;
  if (only && only.nodeType === 3) {
    if (only.nodeValue !== v) only.nodeValue = v; // 原地改，不造新节点
    return;
  }
  if (!v && !node.firstChild) return;
  node.textContent = v;
}

/** 重建去抖：按「这次渲染真正读到的字段」算签名，没变就不重建。
 *
 *  为什么要有它：面板每 5s 轮询一次 /api/state，渲染函数都是「清空 + 重造」。
 *  数据一点没变的那几轮，等于每 5s 造几百个节点再扔掉 —— DevTools 的
 *  「DOM 节点」把还没被 GC 收走的游离节点也算进去，页面上就长成一条只涨不跌的曲线
 *  （实测每轮 ~870 个：插件卡 + 任务表 + 通知列表 + 运行表）。
 *  注意：入参必须覆盖渲染函数读到的**全部** state 字段，漏一个就会出现「改了不刷新」。 */
const renderSig = new Map<string, string>();
function sameAsLast(key: string, parts: unknown[]): boolean {
  let sig;
  try {
    sig = JSON.stringify(parts);
  } catch (_) {
    return false; // 算不出签名就当变了，宁可多画一遍
  }
  if (renderSig.get(key) === sig) return true;
  renderSig.set(key, sig);
  return false;
}

function emptyState(node: Element, text: string, hint?: string): void {
  clear(node);
  const wrap = el('div', 'empty');
  wrap.append(el('div', '', '∅'), el('div', '', text));
  if (hint) wrap.append(el('div', 'hint', hint));
  node.append(wrap);
}

/** 命中高亮：返回 DocumentFragment（不拼 HTML）。 */
function markText(text: string, q?: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!q) {
    frag.append(document.createTextNode(text));
    return frag;
  }
  const lower = text.toLowerCase();
  const ql = q.toLowerCase();
  let i = 0;
  for (;;) {
    const at = lower.indexOf(ql, i);
    if (at < 0) break;
    if (at > i) frag.append(document.createTextNode(text.slice(i, at)));
    const m = document.createElement('mark');
    m.textContent = text.slice(at, at + q.length);
    frag.append(m);
    i = at + q.length;
  }
  if (i < text.length) frag.append(document.createTextNode(text.slice(i)));
  return frag;
}

/** 右上角**常驻**提示。
 *
 * 用户的抱怨很具体：「瞬间消失字都没看完，压根不知道发生了什么」。
 * toast 是 2.6 秒自动消失，适合「已复制」「已刷新」这种一眼就懂的；
 * 但「已覆盖 x.js」「脚本有 1580716 字节，超过上限…」这类**要读**的信息，必须常驻，
 * 由用户自己关掉 —— 关掉之前它一直在，不需要去找日志。
 *
 * kind: 'ok' | 'err' | 'warn' | 'info'（默认 info）。同一条重复出现只累加计数，不堆一列。
 */
function notice(msg: string, kind?: string): HTMLElement {
  const box = $('notices');
  const k = (kind || 'info') + '|' + msg;
  const same = [...box.children].find((e) => (e as HTMLElement).dataset.key === k) as HTMLElement | undefined;
  if (same) {
    const n = Number(same.dataset.count || 1) + 1;
    same.dataset.count = String(n);
    const c = same.querySelector('.notice-count');
    if (c) c.textContent = '×' + n;
    else (same.querySelector('.notice-body') as HTMLElement).insertAdjacentHTML('afterend', '<span class="notice-count">×' + n + '</span>');
    return same;
  }
  const el = document.createElement('div');
  el.className = 'notice notice-' + (kind || 'info');
  el.dataset.key = k;
  el.dataset.count = '1';
  el.setAttribute('role', kind === 'err' ? 'alert' : 'status');
  const body = document.createElement('div');
  body.className = 'notice-body';
  body.textContent = msg;
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'notice-x';
  x.setAttribute('aria-label', '关闭这条提示');
  x.textContent = '×';
  x.addEventListener('click', () => el.remove());
  el.append(body, x);
  box.appendChild(el);
  // 只留最近 4 条：常驻不等于糊满屏幕
  while (box.children.length > 4) box.firstElementChild?.remove();
  return el;
}
/** 什么时候「顶部居中闪一下」、什么时候「右上角常驻」——由**内容**决定，不靠调用点记得。
 *
 * 用户的判据很干脆：
 *   短结果（「mcloud 当前没有在跑的任务」）→ 顶部居中闪一下就行，用户只要知道结果；
 *   长提示 / 错误（要看完、要截图、要拿去分析）→ 右上角常驻，用户自己关。
 * 所以规则写成：错误 或 超过 20 字 或 带换行 → notice()；其余 → toast()。
 */
const NOTICE_MIN_LEN = 20;
function notify(msg: unknown, kind?: string): HTMLElement | null {
  const text = msg == null ? '' : String(msg);
  const k = kind || 'info';
  // 只看**长度**，不看是不是错误：
  // 「mcloud 当前没有在跑的任务」这种一句话的错误结果，用户一眼就懂，不需要一直摆在右上角让他去关；
  // 真正需要细看的错误（带路径、带字节数、带 os error）本来就很长，自然会去右边。
  const long = text.length > NOTICE_MIN_LEN || text.includes('\n');
  if (!long) {
    toast(text, k === 'err'); // 短的错误照样红底，只是闪一下
    return null;
  }
  return notice(text, k);
}
interface ToastFn {
  (msg: string, isErr?: boolean): void;
  timer?: ReturnType<typeof setTimeout>;
}
const toast: ToastFn = (msg: string, isErr?: boolean): void => {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' toast-err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast hidden'; }, 2600);
};

function banner(msg: string | null | undefined, isOk?: boolean): void {
  const b = $('banner');
  if (!msg) { b.className = 'banner hidden'; return; }
  b.textContent = msg;
  b.className = 'banner' + (isOk ? ' banner-ok' : '');
}

function matches(text: unknown, q?: string): boolean {
  return !q || String(text || '').toLowerCase().includes(q.toLowerCase());
}

/** 通用排序：undefined/null 永远排在后面，数字按数值、其它按本地化字符串。 */
function sortBy<T>(rows: T[], sort: { key: string; dir: number }, getters?: Record<string, (r: T) => unknown>): T[] {
  const arr = rows.slice();
  const get = (getters && getters[sort.key]) || ((r: T) => (r as Record<string, unknown>)[sort.key]);
  arr.sort((a, b) => {
    const va = get(a);
    const vb = get(b);
    if (va === vb) return 0;
    if (va === null || va === undefined) return 1;
    if (vb === null || vb === undefined) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sort.dir;
    return String(va).localeCompare(String(vb), 'zh') * sort.dir;
  });
  return arr;
}

// ---------------------------------------------------------------- 主题

function applyTheme(name: string): void {
  document.documentElement.setAttribute('data-theme', name);
  $('theme-toggle').setAttribute('aria-label', name === 'dark' ? '切换到浅色' : '切换到深色');
  localStorage.setItem(THEME_KEY, name);
  // 内嵌的插件页是另一个 document，收不到 data-theme 的变化：直接告诉它。
  pushThemeToFrame();
}

function initTheme(): void {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === 'dark' || saved === 'light') { applyTheme(saved); return; }
  const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(dark ? 'dark' : 'light');
}

// ---------------------------------------------------------------- API

class Unauthorized extends Error {}

/** api() 抛的错：带上后端给的 code（`plugin_busy` 这类）和 HTTP 状态。 */
class ApiError extends Error {
  code?: string;
  status?: number;
}

interface ApiOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

/** 面板自己的 JSON 接口。返回 `any`：各端点的形状不一样，调用方按需收窄 ——
 *  这是**序列化边界**，比在这里编一套假类型诚实。 */
async function api(path: string, opt: ApiOpts = {}): Promise<any> {
  const headers = Object.assign({}, opt.headers || {});
  if (state.token) headers['x-panel-token'] = state.token;
  if (opt.method && opt.method !== 'GET') headers['x-panel'] = '1';
  // body 只收对象：字符串不会带 content-type，后端的 Json 提取器会回 415
  // （HANDOFF §7.14 踩过）。这里直接拦，比在调用处写注释管用。
  let body = opt.body;
  if (typeof body === 'string') {
    throw new Error('api() 别传字符串 body：传对象，让它自己序列化（字符串不带 content-type，后端会 415）');
  }
  if (body !== undefined) {
    body = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const init: RequestInit = {
    method: opt.method,
    headers,
    body: body as BodyInit | null | undefined,
    signal: opt.signal,
  };
  const resp = await fetch(path, init);
  if (resp.status === 401) throw new Unauthorized('需要令牌');
  if (!resp.ok) {
    const text = (await resp.text().catch(() => '')).trim();
    // 后端的错误体是 JSON（code/error/ref）。直接显示整串 JSON
    // 用户看到的是 {"code":"not_found",...} —— 取 error，并把 ref 带上。
    let msg = text;
    let code = '';
    try {
      const j = JSON.parse(text);
      if (j && j.error) msg = j.error + (j.ref ? '（编号 ' + j.ref + '）' : '');
      if (j && j.code) code = String(j.code);
    } catch (e) {
      /* 不是 JSON 就用原文 */
    }
    const err = new ApiError(msg || ('HTTP ' + resp.status));
    // 调用方偶尔要看「是哪一类失败」（比如 plugin_busy = 插件正忙，不必重试）
    err.code = code;
    err.status = resp.status;
    throw err;
  }
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('json') ? resp.json() : resp.text();
}

/** 首次运行：还没有口令凭据时，让用户当场设一个。
 *
 * 为什么要有：面板没凭据时是「谁打开都能用」，但界面上只有一行日志说这事 —— 用户看不见。
 * 设完**立即生效并当场登录**（服务端已经把 auth 换掉并发好了会话票），不用重启。
 * 「先不设」要留着：本地开发就是图快，强迫设置会把人挡在门外。
 */
function showFirstRun(show: boolean): void {
  // 注意别和「一个插件都没有时的引导」（也用了 first-run）撞 id —— 撞了就会互相抢 class。
  $('setup-gate').classList.toggle('hidden', !show);
  if (show) setTimeout(() => $('fu-token').focus(), 30);
}

async function submitFirstRun(body: unknown): Promise<void> {
  const out = $('fu-out');
  clear(out);
  $('fu-hint').textContent = '';
  $('fu-hint').className = 'hint';
  try {
    const r = await api('/api/setup', { method: 'POST', body });
    if (r.token) {
      // 面板生成的：只显示这一次，必须让人抄下来再继续
      out.append(el('p', 'hint', '这是面板生成的口令，只显示这一次，请先抄下来：'));
      out.append(el('code', 'setup-token', r.token));
      const go = el('button', 'btn btn-primary', '抄好了，继续') as HTMLButtonElement;
      go.type = 'button';
      go.addEventListener('click', async () => {
        showFirstRun(false);
        state.auth = true;
        state.loaded = true;
        await refresh();
        await loadDashboard();
      });
      out.append(go);
      return;
    }
    // 不 reload：服务端已经把凭据换掉、会话票也发下来了，直接收浮层 + 重跑一遍刷新即可。
    // （reload 会和「页面还没导航完就读 DOM」抢时间，实测会看到浮层还在的那一帧。）
    showFirstRun(false);
    state.auth = true;
    state.loaded = true;
    notify('口令已生效，浏览器这边已经登录', 'ok');
    await refresh();
    await loadDashboard();
  } catch (e) {
    $('fu-hint').textContent = e instanceof Error ? e.message : '设置失败';
    $('fu-hint').className = 'hint hint-err';
  }
}
function showGate(show: boolean, hint?: string): void {
  $('gate').classList.toggle('hidden', !show);
  $('gate-hint').textContent = hint || '';
  $('gate-hint').className = 'hint' + (hint ? ' hint-err' : '');
  if (show) setTimeout(() => $('token').focus(), 30);
}

// ---------------------------------------------------------------- 确认弹窗

let confirmResolve: ((ok: boolean) => void) | null = null;

function askConfirm(text: string, okLabel?: string): Promise<boolean> {
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = okLabel || '确认';
  $('confirm').classList.remove('hidden');
  return new Promise((resolve) => { confirmResolve = resolve; });
}

function settleConfirm(ok: boolean): void {
  $('confirm').classList.add('hidden');
  const fn = confirmResolve;
  confirmResolve = null;
  if (fn) fn(ok);
}
