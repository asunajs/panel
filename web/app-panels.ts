// 面板控制台 · 面板块：日志页、抽屉、声明式插件页。
// 清单里的声明式界面（`config.fields` / `config.actions` / `views`）。
//
// 这几个是**插件作者写的**、面板按文档读一个子集 —— 所以核心字段声明出来
// （`name`/`type`/`handler` 这些拼错就是真 bug），其余键放开：插件多写几个字段
// 不该让面板编译不过。取值的地方仍要自己判空（`pvCell` 之类就是这么写的）。
interface SchemaField {
  name: string;
  label?: string;
  type?: string;
  help?: string;
  placeholder?: string;
  required?: boolean;
  length?: number;
  inputmode?: string;
  value?: unknown;
  /** 没配置时的默认值（表单初值）。 */
  default?: unknown;
  options?: { value: string; label?: string }[];
  [k: string]: any;
}
interface SchemaAction {
  id?: string;
  label?: string;
  handler?: string;
  kind?: string;
  hint?: string;
  danger?: boolean;
  [k: string]: any;
}
interface SchemaView {
  id?: string;
  title?: string;
  handler?: string;
  kind?: string;
  /** 列：字符串（键名）或 `{key,label,badge}`。 */
  columns?: (string | { key?: string; label?: string; badge?: boolean })[];
  empty?: string;
  [k: string]: any;
}

/** 声明式插件页的上下文（一个页面一份，存在 declaredPageCtx）。 */
interface DeclaredCtx {
  name: string;
  /** 插件自己的配置（`/api/plugins/<name>/config` 的 config）。 */
  cfg: Record<string, unknown>;
  /** 动作之间传递的袋子（keep）。 */
  bag: Record<string, unknown>;
  /** 已挂到页面上的视图：`{ view, body }`（body 是那个视图的容器）。 */
  views: { view: SchemaView; body: HTMLElement }[];
  pollStop: boolean;
  pollSeq: number;
  /** 参数表单（buildSchemaForm 的产物）。 */
  form?: SchemaForm;
}

// ---------------------------------------------------------------- 日志

function logLine(l: LogRow): HTMLElement {
  const row = el('div', 'log-line');
  // 归位用（见 appendLog）：补发批次晚到时按 ts 插回该在的位置
  row.dataset.ts = String(l.ts);
  row.append(el('span', 'log-time', fmtLogTime(l.ts)));
  row.append(el('span', 'level level-' + (l.level || 'info'), l.level || 'info'));
  row.append(el('span', 'log-plugin', pluginLabel(l.plugin || '')));
  const msg = el('span', 'log-msg');
  msg.append(markText(l.message || '', state.logQuery));
  if (l.run_id) msg.dataset.tip = 'run #' + l.run_id;
  row.append(msg);
  return row;
}

function logMatches(l: LogRow): boolean {
  if (state.logLevel && l.level !== state.logLevel) return false;
  // 「全部」= 常规视图，**不含 debug**：debug 是给排查用的（空闲卸载、建议变更这类
  // 副产品都降到了 debug），默认铺在日志页等于没降级。要看就点 debug。
  if (!state.logLevel && l.level === 'debug') return false;
  return matches(l.message, state.logQuery) || matches(l.plugin, state.logQuery)
    || matches(pluginLabel(l.plugin || ''), state.logQuery);
}

function renderLogs() {
  const box = $('logs-view');
  clear(box);
  if (state.logMode) { renderLogSearch(box); return; }
  const rows = state.logs.filter(logMatches);
  if (!rows.length) {
    emptyState(box, state.logs.length ? '当前过滤条件下没有日志' : '还没有日志', state.logs.length ? '' : '插件第一次打日志就会出现在这里');
    return;
  }
  for (const l of rows) box.append(logLine(l));
  box.scrollTop = box.scrollHeight;
}

// ---- 服务端搜索：日志一多，前端那点环形缓冲就不够用了 ----
//
// 默认是「实时流 + 客户端过滤」，只看得见内存里那几百条。一旦有搜索词或等级，
// 就切成**服务端查询**：查的是全部历史（现在保留 2 万条），并带 id 游标往前翻。
async function searchLogs(reset?: boolean): Promise<void> {
  const q = (state.logQuery || '').trim();
  const lv = state.logLevel || '';
  const src = state.logSource || '';
  if (!q && !lv && !src) {
    state.logMode = false;
    state.logRows = [];
    renderLogs();
    return;
  }
  state.logMode = true;
  if (reset) { state.logRows = []; state.logBefore = null; }
  const ps = new URLSearchParams({ limit: '200' });
  if (q) ps.set('q', q);
  if (lv) ps.set('level', lv);
  if (src) ps.set('source', src);
  if (!reset && state.logBefore) ps.set('before', String(state.logBefore));
  try {
    const d = await api('/api/logs?' + ps.toString());
    const rows = d.logs || [];
    state.logRows = state.logRows.concat(rows);
    state.logTotal = d.total || 0;
    if (rows.length) state.logBefore = rows[rows.length - 1].id;
  } catch (e) {
    notify(e instanceof Error ? e.message : '搜索失败', 'err');
  }
  renderLogs();
}

/** 服务端搜索结果：按时间正序显示（和实时流一致），底部给「再往前」和总数。 */
function renderLogSearch(box: HTMLElement): void {
  if (!state.logRows.length) {
    emptyState(box, '没有匹配的日志', '换个词试试；搜索的是全部历史，不只是屏幕上这些');
    return;
  }
  const rows = state.logRows
    .filter((l) => state.logLevel || l.level !== 'debug')
    .slice()
    .reverse();
  for (const l of rows) box.append(logLine(l));
  const foot = el('div', 'log-foot');
  foot.append(el('span', '', '已显示 ' + state.logRows.length + ' / 共 ' + state.logTotal + ' 条'));
  if (state.logRows.length < state.logTotal) {
    const more = el('button', 'btn btn-sm', '再往前 200 条');
    more.type = 'button';
    more.addEventListener('click', () => searchLogs(false));
    foot.append(more);
  }
  box.append(foot);
}

/** 没 id 的实时行：和环里最后几行比一次（补发与广播的重叠窗口最多几行）。 */
function dupWithoutId(l: LogRow): boolean {
  const tail = state.logs.slice(-20);
  return tail.some((x) =>
    x.ts === l.ts && x.plugin === l.plugin && String(x.run_id) === String(l.run_id) &&
    x.level === l.level && x.message === l.message);
}

function appendLog(l: LogRow): void {
  if (l.id != null) {
    if (state.logs.some((x) => x.id === l.id)) return;   // 补发和实时重叠：同一条只留一份
    // 环里可能已经有一条**没 id** 的同一行（重连前收到的实时行）：给它补上 id 就够，
    // 不要再画一遍；补上之后以后的重连才能按 id 去重。
    const twin = state.logs.find((x) =>
      x.id == null && x.ts === l.ts && x.plugin === l.plugin &&
      String(x.run_id) === String(l.run_id) && x.level === l.level && x.message === l.message);
    if (twin) {
      twin.id = l.id;
      if (!state.logLastId || l.id > state.logLastId) state.logLastId = l.id;
      return;
    }
    if (!state.logLastId || l.id > state.logLastId) state.logLastId = l.id;
  } else if (dupWithoutId(l)) {
    return;
  }
  // 按 ts 归位，而不是硬追加：实时帧**没有 id**（`LogLine` 里就没这个字段），游标推不动，
  // 所以重连时 `since` 会从旧游标补发一批 —— 那批行如果比屏上的新行还早，append 就会时间倒流。
  // 上面那条 twin 去重已经能挡住「同一条画两遍」，这里挡的是「顺序」。
  let at = state.logs.length;
  while (at > 0 && state.logs[at - 1].ts > l.ts) at -= 1;
  state.logs.splice(at, 0, l);
  if (state.logs.length > LOG_RING) state.logs.splice(0, state.logs.length - LOG_RING);
  if (state.logMode || state.logsPaused || state.view !== 'logs' || !logMatches(l)) return;
  const box = $('logs-view');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  if (box.querySelector('.empty')) clear(box);
  const node = logLine(l);
  // 从尾部往前找第一个 ts 不大于它的行，插在它后面；找不到就插到最前（比屏上所有行都早）。
  let anchor = null;
  for (let e = box.lastElementChild; e; e = e.previousElementSibling) {
    if (!e.classList || !e.classList.contains('log-line')) continue;
    if (Number((e as HTMLElement).dataset.ts) <= l.ts) { anchor = e; break; }
  }
  if (anchor) box.insertBefore(node, anchor.nextSibling as Node | null);
  else box.prepend(node);
  // DOM 侧也要封顶：内存环有上限（LOG_RING），DOM 以前只加不减 ——
  // 日志页开着的那段时间，节点数就完全交给日志速率了（一行 = 9 个节点）。
  while (box.childElementCount > LOG_RING) box.firstElementChild?.remove();
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

async function backfillLogs() {
  if (state.logBackfilled) return;
  state.logBackfilled = true;
  try {
    const data = await api('/api/logs?limit=200');
    const rows = (data.logs || []).slice().reverse();
    if (!rows.length) return;
    const live = state.logs;
    const seenIds = new Set(live.filter((r) => r.id != null).map((r) => r.id));
    const history: LogRow[] = [];
    for (const r of rows) {
      if (r.id != null) {
        if (seenIds.has(r.id)) continue;
        const twin = live.find((x) => x.id == null && x.ts === r.ts && x.plugin === r.plugin &&
          String(x.run_id) === String(r.run_id) && x.level === r.level && x.message === r.message);
        if (twin) { twin.id = r.id; seenIds.add(r.id); continue; }
      }
      history.push(r);
    }
    state.logs = history.concat(live).sort((a, b) => a.ts - b.ts);
    if (state.logs.length > LOG_RING) state.logs.splice(0, state.logs.length - LOG_RING);
    const maxId = state.logs.reduce((m: number, r: LogRow) => (r.id && r.id > m ? r.id : m), 0);
    if (maxId > (state.logLastId || 0)) state.logLastId = maxId;
    if (state.view === 'logs') renderLogs();
  } catch (_) { /* 回填失败不影响实时流；下次进日志页再试 */
    state.logBackfilled = false;
  }
}

let streamAbort: AbortController | null = null;

async function streamLogs() {
  if (streamAbort) streamAbort.abort();
  let backoff = 1000;
  for (;;) {
    // 每个循环用**自己的** AbortController。以前判据看的是全局 streamAbort，
    // 而重入（登录成功又调一次）会先把全局换成新的 —— 旧循环醒来读到的是新 controller，
    // abort 判据永远为假，于是两条 SSE 同时在读同一份日志流。
    const ac = new AbortController();
    streamAbort = ac;
    try {
      const headers: Record<string, string> = {};
      if (state.token) headers['x-panel-token'] = state.token;
      // 没有游标（页面刚开、或者环里只有实时行没 id）时先从库里取一个：
      // 不取的话第一次重连没有 since，断线那段就补不回来。
      if (!state.logLastId) {
        try {
          // 只要「最新一条的 id」当游标：以前这里取 200 行（首屏多传 43KB、多扫一遍库），
          // 而用户多半停在仪表盘、根本不看日志页。回填交给 backfillLogs（进日志页才取）。
          const d = await api('/api/logs?limit=1');
          const rows = d.logs || [];
          if (rows.length) state.logLastId = rows[0].id;
        } catch (_) { /* 取不到就这次先不补，下次再试 */ }
      }
      // 重连时带上「客户端最后看到的那条 id」：服务端先把断线期间的行补发过来，再走实时。
      const since = state.logLastId ? ('?since=' + state.logLastId) : '';
      const resp = await fetch('/api/logs/stream' + since, { headers, signal: ac.signal });
      if (resp.status === 401) { showGate(true, '需要令牌才能读日志'); return; }
      if (!resp.ok || !resp.body) throw new Error('SSE 握手失败');
      setConn(true);
      backoff = 1000;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const chunk of parts) {
          // `event: lagged` 是「广播跟不上、中间丢了一段」的提示，payload 是 {"skipped":…}，
          // 不是日志行。以前一律当 data 塞进 appendLog，日志页会多出一条空行，id 还是 undefined。
          const ev = chunk.split('\n').find((s) => s.startsWith('event: '));
          if (ev && ev.slice(7).trim() === 'lagged') continue;
          const line = chunk.split('\n').find((s) => s.startsWith('data: '));
          if (!line) continue;
          try { appendLog(JSON.parse(line.slice(6))); } catch (_) { /* 半截帧丢掉 */ }
        }
      }
    } catch (e) {
      if (ac.signal.aborted) return;
    }
    if (ac.signal.aborted) return;
    setConn(false);
    await new Promise((r) => setTimeout(r, backoff));
    if (ac.signal.aborted) return;
    backoff = Math.min(backoff * 1.6, 15000);
  }
}

function setConn(ok: boolean): void {
  const box = $('engine-state');
  const dot = box.querySelector<HTMLElement>('.dot');
  if (dot) dot.className = 'dot ' + (ok ? 'dot-ok' : 'dot-err');
  setText($('engine-text'), ok ? '引擎正常' : '日志流断开，重连中…');
  const p = $('health-pill');
  p.className = 'pill ' + (ok ? 'pill-ok' : 'pill-warn');
  if (p.lastChild) setText(p.lastChild, ok ? '引擎健康' : '连接异常');
}

// ---------------------------------------------------------------- 抽屉

/** 插件自己的配置：`<data_dir>/plugin-data/<name>/config.json`。
 *
 * 为什么单独一个页签而不是塞进「设置 → 配置」：那份是**面板级**配置，所有插件拿到的是同一份快照；
 * 插件自己的设置（账号、映射表）混进去会互相覆盖，而且插件一多就没法看。
 * 插件里用 `host.self_config()` 读这份；保存后会自动重载这个插件，改完立刻生效。
 */
/// 按清单里的 config.fields 造一个表单。抽屉的「配置」页和声明式插件页**共用**这一个渲染器
/// （原来内联在 openPluginConfig 里，插件页要用就得复制一份 —— 两处各写一套
/// 迟早改一处忘一处）。
///
/// 返回 `{ node, readFrom(src), collect(base) }`：
///   readFrom  把配置对象里的值填回控件；
///   collect   把控件里的值合回配置对象（**只动声明过的字段**，其它键原样保留 ——
///             插件自己写进配置里的东西不该被界面吃掉）。
/** 声明式页上的按钮：会挂一个冷却计时器（连点「发验证码」不该发两次）。 */
type CooldownBtn = HTMLButtonElement & { _coolTimer?: ReturnType<typeof setTimeout> };

/** 表单控件（文本框 / 多行 / 下拉三种）。 */
type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** `buildSchemaForm` 的产物：节点 + 两个把值搬进搬出的函数。 */
interface SchemaForm {
  node: HTMLElement;
  readFrom(src: Record<string, unknown>): void;
  collect(base: Record<string, unknown>): Record<string, unknown>;
}

function buildSchemaForm(fields: SchemaField[], cfg: Record<string, unknown>): SchemaForm {
  const node = el('div', 'schema-form');
  const readFrom = (src: Record<string, unknown>): void => {
    for (const f of fields) {
      const input = node.querySelector<FormControl>('[data-f="' + f.name + '"]');
      if (!input) continue;
      const cur = src[f.name] !== undefined ? src[f.name] : (f.default === undefined ? '' : f.default);
      if (f.type === 'bool') {
        const cb = input as HTMLInputElement & { _unit?: HTMLElement };
        cb.checked = cur === true || cur === 'true';
        if (cb._unit) cb._unit.textContent = cb.checked ? '开' : '关';
      } else input.value = cur === null || cur === undefined ? '' : String(cur);
    }
  };
  for (const f of fields) {
    const line = el('label', 'chan-line' + (f.type === 'textarea' ? ' chan-line-block' : ''));
    line.append(el('span', 'chan-label', f.label || f.name));
    let input: FormControl;
    let control: HTMLElement | null = null; // 真正塞进「控件那一格」的东西（勾选框要包一层）
    if (f.type === 'bool') {
      // 勾选框**不能**带 .input 类：那个类有 min-height 与 flex 基准，会把 16px 的
      // 方框拉成一整条蓝色大块（那个「蓝色大勾」）。包一层带「开/关」字样的
      // 容器，和设置页的写法一致。
      const cb = el('input');
      cb.type = 'checkbox';
      input = cb;
      const wrap = el('div', 'chan-inline');
      const unit = el('span', 'chan-unit', '关');
      (cb as HTMLInputElement & { _unit?: HTMLElement })._unit = unit;
      cb.addEventListener('change', () => { unit.textContent = cb.checked ? '开' : '关'; });
      wrap.append(input, unit);
      control = wrap;
    } else if (f.type === 'textarea') {
      // 用表单自己的多行框：`.editor` 是代码编辑器那套（min-height 340px + 等宽字体），
      // 一个「备注」字段被撑成半屏高，明显不对。
      const ta = el('textarea', 'chan-area');
      ta.rows = 3;
      input = ta;
      if (f.placeholder) input.placeholder = f.placeholder;
    } else if (f.type === 'select') {
      const sel = el('select', 'input');
      input = sel;
      for (const o of f.options || []) {
        const op = el('option', '', o.label || o.value);
        op.value = o.value;
        sel.append(op);
      }
    } else {
      const ip = el('input', 'input');
      ip.type = f.type === 'password' ? 'password' : (f.type === 'number' ? 'number' : 'text');
      input = ip;
      if (f.placeholder) input.placeholder = f.placeholder;
      // 手机端换键盘 / 验证码长度：只是提示，业务校验在插件里
      if (f.inputmode) ip.inputMode = f.inputmode;
      if (f.length && Number(f.length) > 0) ip.maxLength = Number(f.length);
    }
    (input as HTMLElement).dataset.f = f.name;
    if (f.required) (input as HTMLInputElement).required = true;
    line.append(control || input);
    if (f.help) line.append(el('span', 'chan-hint', f.help));
    node.append(line);
  }
  readFrom(cfg);
  function collect(base: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = Object.assign({}, base || {});
    for (const f of fields) {
      const input = node.querySelector<FormControl>('[data-f="' + f.name + '"]');
      if (!input) continue;
      if (f.type === 'bool') {
        out[f.name] = !!(input as HTMLInputElement).checked;
      } else if (f.type === 'number') {
        const v = input.value.trim();
        if (v === '') delete out[f.name];
        else if (Number.isFinite(Number(v))) out[f.name] = Number(v);
      } else if (f.type === 'password') {
        // 空 = 不改（清单没说这个字段是必填就保持原值）
        if (input.value.trim() !== '') out[f.name] = input.value;
      } else {
        const v = input.value;
        if (v === '' && !f.required) delete out[f.name];
        else out[f.name] = v;
      }
    }
    return out;
  }
  return { node, readFrom, collect };
}

// 「保存后重载」这个偏好记在本机：它是使用者对「插件怎么读配置」的判断，
// 换插件也该沿用，所以不放内存、不跟插件走。'1' = 要重载（默认不要）。
const RELOAD_KEY = 'panel.cfgReload';

async function openPluginConfig(name: string): Promise<void> {
  state.drawerKind = 'plugin';
  state.drawerPlugin = name;
  setDrawerTab('config');
  const box = $('drawer-config');
  clear(box);
  box.append(el('div', 'skeleton'));
  let data;
  try {
    data = await api('/api/plugins/' + encodeURIComponent(name) + '/config');
  } catch (e) {
    clear(box);
    box.append(el('p', 'hint-err', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '读配置失败')));
    return;
  }
  clear(box);
  const fields = ((data.manifest && data.manifest.config && data.manifest.config.fields) || []);
  const cfg = Object.assign({}, data.config || {});
  if (data.manifest_error) {
    box.append(el('p', 'hint-err', '清单有问题（照常按 JSON 编辑）：' + data.manifest_error));
  }
  if (data.manifest && data.manifest.title) {
    const head = el('p', 'settings-note schema-head');
    head.append(el('strong', '', data.manifest.title));
    if (data.manifest.description) head.append(' · ' + data.manifest.description);
    box.append(head);
  }

  // 有 config.fields 就出表单；没有就还是裸 JSON。
  let ta = null;
  const built = fields.length ? buildSchemaForm(fields, cfg) : null;
  const form = built ? built.node : null;
  const readFrom = built ? built.readFrom : () => {};
  const collect = () => (built ? built.collect(cfg) : Object.assign({}, cfg));
  if (form) box.append(form);

  ta = el('textarea', 'editor' + (fields.length ? ' hidden' : ''));
  ta.spellcheck = false;
  ta.value = JSON.stringify(cfg, null, 2);
  ta.rows = 14;
  box.append(ta);

  const row = el('div', 'actions');
  // 按钮名跟着「保存后重载」的勾选状态走。
  // 196 轮起默认**不重载**（重载会打断正在跑的任务），按钮却还叫「保存并重载插件」，
  // 下面紧跟着又有一个「保存后重载插件」的勾选框 —— 读起来像「勾不勾都会重载」。
  // 现在：没勾 =「保存」，勾了 =「保存并重载」，按钮永远说的是它真会做的事。
  const save = el('button', 'btn btn-primary', '保存');
  save.type = 'button';
  // 和源码页同一个名字（那边叫「重新读取」）：这个按钮是**放弃手上的改动、从盘上重读一遍**。
  const reset = el('button', 'btn', '重新读取');
  reset.type = 'button';
  reset.addEventListener('click', () => openPluginConfig(name));
  row.append(save, reset);
  if (fields.length) {
    const toggle = el('button', 'btn', '按 JSON 编辑');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      // 切到 JSON：先把表单当前值合进 JSON，免得手上填的东西白填
      const f = form as HTMLElement; // fields.length 时 built/form 必然有
      if (f.classList.contains('hidden')) {
        f.classList.remove('hidden');
        ta.classList.add('hidden');
        toggle.textContent = '按 JSON 编辑';
        try { readFrom(JSON.parse(ta.value || '{}')); } catch (e) { /* JSON 坏了就保持表单原值 */ }
      } else {
        f.classList.add('hidden');
        ta.classList.remove('hidden');
        toggle.textContent = '按表单编辑';
        ta.value = JSON.stringify(collect(), null, 2);
      }
    });
    row.append(toggle);
  }
  box.append(row);

  // 保存后要不要重载这个插件：**默认不重载**。重载会 unload 掉插件，
  // 在跑的任务当场断、排队的请求直接失败 —— 这是危险动作，不该是「保存一下」的副作用。
  // 勾上 = 明确要重载（给「加载期读一次配置」的插件用）。
  // 位置紧贴按钮：它是「保存」这颗按钮的选项，隔着一堆路径说明再出现，
  // 看起来像另一件事。
  const reloadBox = el('input');
  reloadBox.type = 'checkbox';
  reloadBox.dataset.reload = '1';
  reloadBox.checked = localStorage.getItem(RELOAD_KEY) === '1';
  const reloadRow = el('label', 'hint cfg-reload');
  reloadRow.append(reloadBox, el('span', '', ' 保存后重载插件'));
  box.append(reloadRow);
  // 为什么「一般不用勾」放成下一行说明，而不是塞进勾选框的字里：那串话比标题长三倍，
  // 勾选框被撑成一整段文字，反而看不出这是个开关。
  box.append(el('p', 'hint cfg-reload-note', '会打断正在跑的任务；插件每次 self_config() 都读盘，一般不用勾。'));
  const syncSaveLabel = () => { save.textContent = reloadBox.checked ? '保存并重载' : '保存'; };
  reloadBox.addEventListener('change', syncSaveLabel);
  syncSaveLabel();

  // 参考信息放最后（路径 / 插件怎么读），别挡在按钮和它的选项中间。
  // 带 .cfg-path：界面检查按它取落盘路径（用「第一个 .hint」会随排版顺序漂）。
  box.append(el('p', 'hint cfg-path', '文件：' + (data.path || '') + '（只存这一份，不会被插件更新覆盖）'));
  box.append(el('p', 'hint', '插件里用 host.self_config() 读它；没配过就是 {}。'));

  save.addEventListener('click', async () => {
    save.disabled = true;
    const text = fields.length && !(form as HTMLElement).classList.contains('hidden')
      ? JSON.stringify(collect(), null, 2)
      : ta.value;
    try {
      const reload = reloadBox.checked; // 勾着才重载（默认不勾）
      const r = await api('/api/plugins/' + encodeURIComponent(name) + '/config', {
        method: 'PUT',
        body: { text, reload },
      });
      try { localStorage.setItem(RELOAD_KEY, reload ? '1' : '0'); } catch (e) { /* 无痕模式 */ }
      if (r && r.skipped) notify('配置已保存（未重载）', 'ok');
      else if (r && r.reloaded === false) notify('配置已保存，但插件重载失败：' + (r.error || ''), 'err');
      else notify('配置已保存，插件已重载', 'ok');
      await refresh();
    } catch (e) {
      notify(e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '保存失败'), 'err');
    } finally {
      save.disabled = false;
    }
  });
}

// ---------------------------------------------------------------- 声明式插件页
//
// 插件在 panel.json 里声明 nav / config.fields / config.actions / views，面板就替它画一整页：
// 表单 + 按钮 + 数据块。这样"填个账号密码、点个登录、看一张表"这类常见需求不用再写 .webui/。
//
// 流程逻辑**在插件里**：面板只执行插件返回的几条响应指令（values / keep / image /
// cooldown_s / poll），见 docs/plugin-contract.md。绝不渲染插件给的 HTML。

// 当前这一页的上下文：换页 / 重新渲染时把它的轮询停掉 —— 不然它会对着
// 已经拆掉的 DOM 继续发请求，直到 poll 的 timeout 才罢休（用户看到的是「莫名多了几次请求」）。
let declaredPageCtx: DeclaredCtx | null = null;

function stopDeclaredPage() {
  if (declaredPageCtx) {
    declaredPageCtx.pollStop = true;
    declaredPageCtx = null;
  }
}

const PV_MAX_ROWS = 200;
const PV_CELL_MAX = 500;

/// 清单（/api/state 会给每个插件带一份 manifest）。
function manifestOf(name: string): PluginManifest {
  const p = (state.plugins || []).find((x) => x && x.name === name);
  return (p && p.manifest) || {};
}

function declaredOf(name: string): { fields: SchemaField[]; actions: SchemaAction[]; views: SchemaView[] } {
  const m = manifestOf(name);
  const cfg = m.config || {};
  return {
    fields: (cfg.fields || []) as SchemaField[],
    actions: (cfg.actions || []) as SchemaAction[],
    views: (m.views || []) as SchemaView[],
  };
}

function hasDeclaredUI(name: string): boolean {
  const d = declaredOf(name);
  return d.actions.length > 0 || d.views.length > 0;
}

/// 这个插件页该由面板渲染，还是照旧用它的 iframe？
///
/// 三条同时成立才走声明式：① 运行期没注册路由（has_web）② 声明了动作或视图
/// ③ 磁盘上没有 .webui/ 目录。**有 webui 的插件永远优先用它自己的页面** —— 声明是
/// 补充，不是覆盖，别把已经写好界面的插件抢过来。
function useDeclaredPage(name: string): boolean {
  const p = (state.plugins || []).find((x) => x && x.name === name);
  if (p && p.has_web) return false;
  if (!hasDeclaredUI(name)) return false;
  const f = (state.files || []).find((x) => x && x.name === name);
  return !f || f.webui !== true;
}

/// 调插件的一个具名 handler（面板自己的那条路由，会「用到就装」）。
async function panelCall(name: string, handler: string, body?: unknown): Promise<any> {
  const d = await api(
    '/api/plugins/' + encodeURIComponent(name) + '/call/' + encodeURIComponent(handler),
    { method: 'POST', body: body || {} },
  );
  return d && d.value !== undefined ? d.value : null;
}

/// 单元格文本：null → —，对象/数组 → 截断 JSON，长文本截断（表格不是日志查看器）。
function pvCell(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  let t;
  if (typeof v === 'object') {
    try { t = JSON.stringify(v); } catch (e) { t = String(v); }
  } else {
    t = String(v);
  }
  return t.length > PV_CELL_MAX ? t.slice(0, PV_CELL_MAX) + '…' : t;
}

/// 把 handler 的返回值归一成行数组：数组 / {rows} / {items} 都收，其余当"没有数据"。
function pvRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  const o = value as { rows?: unknown; items?: unknown } | null;
  if (o && Array.isArray(o.rows)) return o.rows as Record<string, unknown>[];
  if (o && Array.isArray(o.items)) return o.items as Record<string, unknown>[];
  return [];
}

/// 状态药丸：值必须是 ok / warn / err / accent（面板固定字典），其余当普通文本。
const PV_TONES: Record<string, string> = { ok: '正常', warn: '注意', err: '失败', accent: '信息' };
function pvBadgeText(v: unknown): string | null {
  const k = String(v);
  return PV_TONES[k] ? PV_TONES[k] : null;
}

function pvSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/// 画一页声明式页面：页头 + 表单 + 动作 + 数据块。
async function renderPluginDeclared(name: string): Promise<void> {
  stopDeclaredPage();
  const host = $('plugin-declared');
  if (!host) return;
  clear(host);
  host.append(el('div', 'skeleton'));
  let data;
  try {
    data = await api('/api/plugins/' + encodeURIComponent(name) + '/config');
  } catch (e) {
    clear(host);
    host.append(el('p', 'hint-err', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '读插件声明失败')));
    return;
  }
  clear(host);
  const man = data.manifest || {};
  const cfgObj = data.config || {};
  // 优先用 /api/state 的 manifest，与侧栏一致；state 未加载或字段为空时，
  // fields/actions/views 逐项改用 config 接口返回的 manifest。
  const d = declaredOf(name);
  const fields = (d.fields.length ? d.fields : ((man.config && man.config.fields) || [])) as SchemaField[];
  const actions = (d.actions.length ? d.actions : ((man.config && man.config.actions) || [])) as SchemaAction[];
  const views = (d.views.length ? d.views : (man.views || [])) as SchemaView[];
  const ctx: DeclaredCtx = { name, cfg: cfgObj as Record<string, unknown>, bag: {}, views: [], pollStop: false, pollSeq: 0 };
  declaredPageCtx = ctx;

  // 页头
  const head = el('div', 'pv-head');
  const left = el('div');
  left.append(el('h2', 'pv-title', man.title || name));
  if (man.description) left.append(el('p', 'pv-desc', man.description));
  head.append(left);
  const right = el('div', 'head-actions');
  const btnSet = el('button', 'btn', '设置');
  btnSet.type = 'button';
  btnSet.title = '编辑这个插件的配置（和抽屉里的「配置」是同一份）';
  btnSet.addEventListener('click', () => openPluginConfig(name));
  right.append(btnSet);
  const btnReload = el('button', 'btn', '刷新');
  btnReload.type = 'button';
  btnReload.addEventListener('click', () => reloadDeclaredViews(ctx));
  right.append(btnReload);
  head.append(right);
  host.append(head);

  if ((man.warnings || []).length) {
    host.append(el('p', 'hint-warn', '清单里有声明被忽略：' + man.warnings.join('；')));
  }

  // 表单 + 动作
  if (fields.length || actions.length) {
    const card = el('div', 'pv-card');
    if (fields.length) {
      card.append(el('h3', 'pv-form-title', '参数'));
      const built = buildSchemaForm(fields, cfgObj);
      ctx.form = built;
      card.append(built.node);
    }
    const msgBox = el('div', 'pv-msg');
    const imgBox = el('div', 'pv-image hidden');
    card.append(imgBox, msgBox);
    if (actions.length) {
      const row = el('div', 'actions pv-actions');
      for (const a of actions) {
        const btn = el('button', 'btn' + (a.primary ? ' btn-primary' : ''), a.label || a.handler);
        btn.type = 'button';
        btn.dataset.action = a.id;
        btn.addEventListener('click', () => runDeclaredAction(ctx, a, btn, msgBox, imgBox));
        row.append(btn);
      }
      const save = el('button', 'btn', '保存配置');
      save.type = 'button';
      save.title = '只保存表单里的值（不会触发插件动作）';
      save.addEventListener('click', () => saveDeclaredConfig(ctx, save));
      row.append(save);
      card.append(row);
    }
    host.append(card);
  }

  // 数据块
  for (const v of views) {
    const box = el('section', 'pv-card pv-view');
    box.dataset.view = v.id;
    const bar = el('div', 'pv-view-head');
    bar.append(el('h3', 'pv-view-title', v.title || v.id));
    const btn = el('button', 'btn btn-sm', '刷新');
    btn.type = 'button';
    const body = el('div', 'pv-view-body');
    btn.addEventListener('click', () => loadDeclaredView(ctx, v, body));
    bar.append(btn);
    box.append(bar, body);
    host.append(box);
    ctx.views.push({ view: v, body });
  }
  for (const item of ctx.views) await loadDeclaredView(ctx, item.view, item.body);
}

async function loadDeclaredView(ctx: DeclaredCtx, view: SchemaView, body: HTMLElement): Promise<void> {
  if (!view.handler) {
    clear(body);
    body.append(el('p', 'hint-err', '这个视图没写 handler，取不了数'));
    return;
  }
  clear(body);
  body.append(el('div', 'skeleton'));
  let value;
  try {
    // 带上视图 id：一个 handler 可以按 evt.view 服务好几个视图（少几个手动任务）
    value = await panelCall(ctx.name, view.handler, { __panel: { bag: ctx.bag, view: view.id } });
  } catch (e) {
    clear(body);
    body.append(el('p', 'hint-err', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '取数失败')));
    return;
  }
  clear(body);
  const kind = view.kind || 'table';
  if (kind === 'kv') {
    renderKvView(body, value, view);
    return;
  }
  const rows = pvRows(value);
  if (rows === null) {
    body.append(el('p', 'hint-err', '插件返回了认不出的结构（要数组，或 {rows:[]} / {items:[]}）'));
    return;
  }
  if (rows.length === 0) {
    body.append(el('p', 'pv-empty', view.empty || '没有数据'));
    return;
  }
  if (kind === 'list') {
    renderListView(body, rows, view);
  } else {
    renderTableView(body, rows, view);
  }
  if (rows.length > PV_MAX_ROWS) {
    body.append(el('p', 'pv-more', '共 ' + rows.length + ' 行，只显示前 ' + PV_MAX_ROWS + ' 行'));
  }
}

/** 一列：`key` 为 null 表示「整行当一个值」；`badge` 表示按状态药丸渲染。 */
interface ViewColumn { key: string | null; label: string; badge: boolean }

function viewColumns(view: SchemaView, rows: Record<string, unknown>[]): ViewColumn[] {
  const declared = view.columns || [];
  if (declared.length) {
    // 清单里两种写法都认：`"name"` 或 `{ key, label, badge }`
    return declared.map((c) =>
      typeof c === 'string'
        ? { key: c, label: c, badge: false }
        : { key: String(c.key ?? ''), label: String(c.label ?? c.key ?? ''), badge: !!c.badge },
    );
  }
  // 没声明列：按第一行的键现推（最多 8 列），让"随手返回一个数组"也能看
  const first = rows[0];
  if (!first || typeof first !== 'object') return [{ key: null, label: '值', badge: false }];
  return Object.keys(first).slice(0, 8).map((k) => ({ key: k, label: k, badge: false }));
}

function renderTableView(body: HTMLElement, rows: Record<string, unknown>[], view: SchemaView): void {
  const cols = viewColumns(view, rows);
  const wrap = el('div', 'table-wrap');
  const table = el('table', 'table');
  const thead = el('thead');
  const tr = el('tr');
  for (const c of cols) tr.append(el('th', '', c.label || c.key || ''));
  thead.append(tr);
  table.append(thead);
  const tb = el('tbody');
  for (const row of rows.slice(0, PV_MAX_ROWS)) {
    const t = el('tr');
    for (const c of cols) {
      const raw = c.key === null ? row : (row && typeof row === 'object' ? row[c.key] : row);
      const cell = el('td');
      const badge = c.badge ? pvBadgeText(raw) : null;
      if (badge) {
        const tone = ['ok', 'warn', 'err', 'accent'].includes(String(raw)) ? String(raw) : 'accent';
        cell.append(el('span', 'pill pill-' + tone, badge));
      } else {
        cell.textContent = pvCell(raw);
      }
      t.append(cell);
    }
    tb.append(t);
  }
  table.append(tb);
  wrap.append(table);
  body.append(wrap);
}

function renderListView(body: HTMLElement, rows: Record<string, unknown>[], view: SchemaView): void {
  const tk = view.title_key || '';
  const sk = view.subtitle_key || '';
  const mk = view.meta_key || '';
  const list = el('div', 'pv-list');
  for (const row of rows.slice(0, PV_MAX_ROWS)) {
    const item = el('div', 'pv-item');
    const obj = row && typeof row === 'object' ? row : { value: row };
    const titleKey = tk || Object.keys(obj)[0];
    const subKey = sk || Object.keys(obj)[1];
    const metaKey = mk || Object.keys(obj)[2];
    item.append(el('div', 'pv-item-title', pvCell(obj[titleKey])));
    if (subKey) item.append(el('div', 'pv-item-sub', pvCell(obj[subKey])));
    if (metaKey) item.append(el('div', 'pv-item-meta', pvCell(obj[metaKey])));
    list.append(item);
  }
  body.append(list);
}

function renderKvView(body: HTMLElement, value: Record<string, unknown>, view: SchemaView): void {
  let pairs: [string, unknown][] = [];
  if (Array.isArray(value)) {
    pairs = value.map((x) => [
      (x && (x.label || x.key)) || '',
      x && x.value !== undefined ? x.value : x,
    ]);
  } else if (value && typeof value === 'object') {
    pairs = Object.keys(value).map((k) => [k, value[k]]);
  }
  if (!pairs.length) {
    body.append(el('p', 'pv-empty', view.empty || '没有数据'));
    return;
  }
  const dl = el('dl', 'kv pv-kv');
  for (const [k, v] of pairs.slice(0, PV_MAX_ROWS)) {
    dl.append(el('dt', '', String(k)));
    dl.append(el('dd', '', pvCell(v)));
  }
  body.append(dl);
}

async function reloadDeclaredViews(ctx: DeclaredCtx): Promise<void> {
  for (const item of ctx.views) await loadDeclaredView(ctx, item.view, item.body);
}

function pvShowImage(box: HTMLElement, image: Record<string, any>): void {
  clear(box);
  const src = image && (image.url || image.data_url);
  if (!src) {
    box.classList.add('hidden');
    return;
  }
  const img = el('img', 'pv-image-img');
  img.alt = image.alt || '验证码';
  img.src = src;
  // 同源图片带时间戳，避免浏览器缓存旧验证码
  if (image.url) img.src = src + (src.includes('?') ? '&' : '?') + '_=' + Date.now();
  box.append(img);
  box.classList.remove('hidden');
}

async function saveDeclaredConfig(ctx: DeclaredCtx, btn: CooldownBtn): Promise<void> {
  btn.disabled = true;
  try {
    const values = ctx.form ? ctx.form.collect(ctx.cfg) : Object.assign({}, ctx.cfg);
    // reload:false —— 声明式页的每个动作都把表单值随事件带给插件（evt.body），
    // 所以保存只是为了下次打开时能回填；重载反而会把这页的插件实例换掉（正在跑的轮询会断）。
    const r = await api('/api/plugins/' + encodeURIComponent(ctx.name) + '/config', {
      method: 'PUT',
      body: { text: JSON.stringify(values, null, 2), reload: false },
    });
    if (r && r.reloaded === false && !r.skipped) {
      notify('配置已保存，但插件重载失败：' + (r.error || ''), 'err');
    } else {
      notify('配置已保存（未重载）', 'ok');
    }
    ctx.cfg = values;
  } catch (e) {
    notify(e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '保存失败'), 'err');
  } finally {
    btn.disabled = false;
  }
}

/// 跑一个动作，并按插件返回的指令做事（回填 / 出图 / 冷却 / 中间态 / 轮询）。
async function runDeclaredAction(ctx: DeclaredCtx, action: SchemaAction, btn: CooldownBtn, msgBox: HTMLElement, imgBox: HTMLElement): Promise<void> {
  // 面板禁用系统对话框（pitfalls §100）：确认一律走自绘的 askConfirm。
  if (action.confirm && !(await askConfirm(action.confirm, action.label || '继续'))) return;
  clear(msgBox);
  const label = btn.textContent;
  btn.disabled = true;
  ctx.pollStop = true; // 再点一次 = 取消上一条轮询（扫码那类会长跑）
  try {
    const values = ctx.form ? ctx.form.collect(ctx.cfg) : Object.assign({}, ctx.cfg);
    const body = Object.assign({}, values, {
      __panel: { bag: ctx.bag, action: action.id },
    });
    const r = await panelCall(ctx.name, action.handler ?? '', body);
    if (r && r.keep && typeof r.keep === 'object') Object.assign(ctx.bag, r.keep);
    if (r && r.values && typeof r.values === 'object' && ctx.form) {
      ctx.form.readFrom(Object.assign({}, ctx.cfg, r.values));
    }
    if (r && r.image) pvShowImage(imgBox, r.image);
    if (r && Number(r.cooldown_s) > 0) startCooldown(btn, label, Number(r.cooldown_s));
    if (r && r.ok === false) {
      msgBox.append(el('p', 'hint-err', r.error || r.message || '失败'));
      if (r.message && r.error) msgBox.append(el('p', 'hint', r.message));
      return;
    }
    notify((r && r.message) || '完成', 'ok');
    if (r && r.poll) {
      await runDeclaredPoll(ctx, r.poll, msgBox, imgBox);
    }
    await reloadDeclaredViews(ctx);
  } catch (e) {
    msgBox.append(el('p', 'hint-err', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '调用失败')));
  } finally {
    if (!btn.dataset.cool) btn.disabled = false;
  }
}

/// 按钮冷却：`cooldown_s` 期间禁用并显示倒计时（发验证码 60 秒这种）。
function startCooldown(btn: CooldownBtn, label: string, seconds: number): void {
  const total = Math.min(3600, Math.max(1, Math.round(seconds)));
  let left = total;
  btn.dataset.cool = '1';
  btn.disabled = true;
  btn.textContent = label + '（' + left + 's）';
  clearInterval(btn._coolTimer);
  btn._coolTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(btn._coolTimer);
      delete btn.dataset.cool;
      btn.disabled = false;
      btn.textContent = label;
      return;
    }
    btn.textContent = label + '（' + left + 's）';
  }, 1000);
}

/// 有界轮询（扫码登录）：切走视图/再点一次就停。
async function runDeclaredPoll(ctx: DeclaredCtx, poll: Record<string, any>, msgBox: HTMLElement, imgBox: HTMLElement): Promise<void> {
  const interval = Math.min(10000, Math.max(500, Number(poll.interval_ms) || 2000));
  const timeout = Math.min(300000, Math.max(2000, Number(poll.timeout_ms) || 60000));
  const deadline = Date.now() + timeout;
  ctx.pollStop = false;
  const mine = ++ctx.pollSeq;
  while (!ctx.pollStop && ctx.pollSeq === mine && Date.now() < deadline) {
    await pvSleep(interval);
    if (ctx.pollStop || ctx.pollSeq !== mine) return;
    let r;
    try {
      r = await panelCall(ctx.name, poll.handler, { __panel: { bag: ctx.bag, action: 'poll' } });
    } catch (e) {
      msgBox.append(el('p', 'hint-err', e instanceof Error ? e.message : '轮询失败'));
      return;
    }
    if (r && r.keep && typeof r.keep === 'object') Object.assign(ctx.bag, r.keep);
    if (r && r.image) pvShowImage(imgBox, r.image);
    if (r && r.done === true) {
      notify(r.message || '完成', 'ok');
      return;
    }
    if (r && r.ok === false) {
      msgBox.append(el('p', 'hint-err', r.error || r.message || '失败'));
      return;
    }
  }
  if (!ctx.pollStop && ctx.pollSeq === mine) {
    msgBox.append(el('p', 'hint-warn', '等待超时（' + Math.round(timeout / 1000) + ' 秒）'));
  }
}

function setDrawerTab(name: string): void {
  for (const b of document.querySelectorAll<HTMLElement>('[data-drawer-tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.drawerTab === name));
  }
  $('drawer-overview').classList.toggle('hidden', name !== 'overview');
  $('drawer-source').classList.toggle('hidden', name !== 'source');
  $('drawer-config').classList.toggle('hidden', name !== 'config');
}

function openDrawer(title: string, withTabs?: boolean, wide?: boolean): HTMLElement {
  $('drawer').classList.remove('hidden');
  $('drawer-panel').classList.toggle('wide', !!wide);
  $('drawer-title').textContent = title;
  $('drawer-tabs').classList.toggle('hidden', !withTabs);
  setDrawerTab('overview');
  const body = $('drawer-overview');
  clear(body);
  body.append(el('div', 'skeleton'));
  return body;
}

function closeDrawer() {
  $('drawer').classList.add('hidden');
  // 源码高亮层是一整棵 span 树（70KB 的 JS ≈ 2 万个节点）：抽屉关掉就没用了，
  // 别让它一直挂在隐藏的 DOM 上白白占着节点数。下次打开会重新从磁盘取源码再画。
  const hl = $('src-hl');
  if (hl) clear(hl);
  const ta = $('src-text') as HTMLTextAreaElement;
  if (ta) ta.value = '';
  state.drawerPlugin = null;
  state.drawerScript = null;
}

function kvList(pairs: [string, unknown, boolean?][]): HTMLElement {
  const dl = el('dl', 'kv');
  for (const [k, v, mono] of pairs) {
    dl.append(el('dt', '', k));
    dl.append(el('dd', mono ? 'mono' : '', v === null || v === undefined || v === '' ? '—' : String(v)));
  }
  return dl;
}

async function showRun(id: number): Promise<void> {
  const body = openDrawer('运行 #' + id, false, true);
  try {
    const data = await api('/api/runs/' + id);
    const r = data.run;
    clear(body);
    body.append(kvList([
      ['来源', pluginLabel(r.plugin)],
      // 这次跑在哪个运行时：同一条任务换个运行时结果可能完全不同。
      ['运行时', r.runtime || '—'],
      ['任务', r.task],
      ['开始', fmtDateTime(r.started_at)],
      ['耗时', humanDur(r.ended_at ? r.ended_at - r.started_at : null)],
      ['结果', r.status === 'ok' ? '成功' : r.status === 'running' ? '运行中' : r.status === 'cancelled' ? '已停止（插件被重载或卸载）' : '失败'],
      ['错误', r.error || '—', true],
    ]));
    body.append(el('h3', 'card-label', '本次运行的日志'));
    if (!data.logs || !data.logs.length) {
      body.append(el('p', 'muted', '这次运行没有日志。'));
    } else {
      const box = el('div', 'console');
      for (const l of data.logs) box.append(logLine(l));
      body.append(box);
    }
  } catch (e) {
    clear(body);
    body.append(el('p', 'muted', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '读取失败')));
  }
}

/** 插件界面的地址。
 *
 *  ⚠ 这里**不再**拼 ?t=：令牌进 URL 会留在浏览器历史、Referer 和代理日志里。
 *  现在靠 HttpOnly 会话 cookie —— 浏览器导航会自动带上，新标签页也认。
 *  宿主仍然接受 /plugins/* 的 ?t=（给脚本和书签留的后路）。 */
function webuiUrl(name: string): string {
  return '/plugins/' + encodeURIComponent(name) + '/';
}

function openWebui(name: string): void {
  window.open(webuiUrl(name), '_blank', 'noopener');
}

/** 打开插件抽屉并直接停在「配置」页签（卡片上的「配置」按钮走这条）。 */
async function showPluginConfig(name: string): Promise<void> {
  openDrawer('插件 ' + name, true);
  await openPluginConfig(name);
}

async function showPlugin(name: string): Promise<void> {
  state.drawerKind = 'plugin';
  state.drawerPlugin = name;
  $('script-bar').classList.add('hidden');
  $('src-save').textContent = '保存并重载';
  const body = openDrawer('插件 ' + name, true);
  const p = state.plugins.find((x) => x.name === name);
  const tasks = state.tasks.filter((t) => t.plugin === name);
  try {
    const data = await api('/api/runs?limit=8&plugin=' + encodeURIComponent(name));
    clear(body);
    body.append(kvList([
      ['状态', p ? (p.lazy ? '按需加载（还没装进内存）' : p.busy ? '运行中' : '空闲') : '—'],
      ['任务数', tasks.length],
      ['最近运行', (data.runs || []).length + ' 条'],
    ]));
    // 指标：卡片上只有「N 个任务」，看不出最近一周挂了几次。
    // 拿不到不影响其它操作 —— 统计是附加信息，不是打开抽屉的前提。
    try {
      const s = await api('/api/plugins/' + encodeURIComponent(name) + '/stats');
      const st = (s && s.stats) || {};
      const win = (w: 'day' | 'week' | 'all', label: string): [string, string] => {
        const x = st[w] || { total: 0, failed: 0, avg_ms: null };
        let text = x.total + ' 次';
        if (x.failed) text += '（失败 ' + x.failed + '）';
        if (x.avg_ms) text += ' · 平均 ' + x.avg_ms + 'ms';
        return [label, text];
      };
      body.append(el('h3', 'drawer-sub', '指标'));
      body.append(kvList([win('day', '最近 24 小时'), win('week', '最近 7 天'), win('all', '全部')]));
      if (st.last_run) {
        body.append(el('p', 'settings-note', '最近一次运行：' + fmtDateTime(st.last_run)));
      }
    } catch (e) {
      body.append(el('p', 'settings-note', '指标暂时拿不到：' + (e instanceof Error ? e.message : '')));
    }

    // 操作分组：动作多时按语义分组，避免堆成一排。
    // 九颗按钮原来平铺成两行：看一眼的（打开界面 / 配置 / 编辑源码）、动它的（重载 / 停止 /
    // 重装 / 暂停定时 / 停用）、删它的（删除插件）混在一起，而且两边按钮宽度差得远，
    // 眼睛得一颗颗读才知道哪颗是「只是看看」、哪颗是「删掉它」。
    // 现在按「操作目的」分五行，左边两字标签说明这一行是什么；删除单独一行、上面加分隔线。
    const ops = el('div', 'op-groups');
    const opRow = (label: string, btns: (HTMLButtonElement | false | null | undefined)[], cls?: string): HTMLElement => {
      const row = el('div', 'op-row' + (cls ? ' ' + cls : ''));
      row.append(el('span', 'op-row-name', label));
      const box = el('div', 'op-row-btns');
      box.append(...(btns.filter(Boolean) as HTMLButtonElement[]));
      row.append(box);
      return row;
    };
    const mkOp = (label: string, fn: () => void, kind?: string, hint?: string): HTMLButtonElement => {
      const cls = kind === 'danger' ? ' btn-danger' : kind === 'primary' ? ' btn-primary' : '';
      const b = el('button', 'btn btn-sm' + cls, label);
      b.type = 'button';
      // 「暂停定时」和「停用」差在哪、「停止」停的是哪一趟 —— 光看按钮名分不出，
      // 所以各带一句 title（鼠标悬停就有，不占版面）。
      if (hint) b.title = hint;
      b.addEventListener('click', fn);
      return b;
    };
    const hasWebui = state.files.some((f) => f.name === name && f.webui);
    const isOff = state.disabled.includes(name);
    const isHeld = (state.suspended || []).includes(name);
    ops.append(
      // ① 看一眼：不改变它任何状态
      opRow('查看', [
        hasWebui && mkOp('打开界面', () => openWebui(name), 'primary'),
        mkOp('配置', () => openPluginConfig(name)),
        mkOp('编辑源码', () => openPluginSource(name)),
      ]),
      // ② 让它重新跑：按需加载的插件，「重载」就是「加载」—— 文案跟着实际情况走，别让人猜
      opRow('运行', [
        mkOp(p && p.lazy ? '加载' : '重载', () => act('/api/plugins/' + encodeURIComponent(name) + '/reload', (p && p.lazy ? '已加载 ' : '已重载 ') + name)),
        mkOp('停止', () => act('/api/plugins/' + encodeURIComponent(name) + '/stop', '已停止 ' + name), '', '只停掉正在跑的这一次；定时计划不变'),
      ]),
      // ③ 计划：重装 = 重新采纳插件这次的 cron 建议（和「重载」的区别就这一条，文案写清楚）；
      //    暂停只停定时，不保证驻留内存（闲着会被空闲卸载收走，用到时自动装回）
      //    —— 和下一行的「停用」不是一回事。
      opRow('计划', [
        mkOp('重装（采纳计划建议）', async () => {
          if (!(await askConfirm('重装 ' + name + '？\n会用插件这次的建议覆盖任务计划、预算、提前量；\n运行历史、暂停状态、摘要都保留。', '重装'))) return;
          act('/api/plugins/' + encodeURIComponent(name) + '/reinstall', '已重装 ' + name);
        }),
        isHeld
          ? mkOp('恢复定时', () => act('/api/plugins/' + encodeURIComponent(name) + '/resume', '已恢复定时：' + name))
          : mkOp('暂停定时', () => act('/api/plugins/' + encodeURIComponent(name) + '/suspend', '已暂停定时：' + name), '', '只停定时任务，插件本身还在（闲着会被收走，用到时自动装回）'),
      ]),
      // ④ 开关：后端一直有 disable/enable，界面只在「已停用」的卡片上给过
      //    「启用」，抽屉里没有出口 —— 想停掉一个插件只能去删它。
      opRow('开关', [
        isOff
          ? mkOp('启用', () => act('/api/plugins/' + encodeURIComponent(name) + '/enable', '已启用 ' + name))
          : mkOp('停用', async () => {
              if (!(await askConfirm('停用 ' + name + '？会立刻卸载；重启面板后也不再自动加载。\n（源码和它的数据都留着，随时可以再启用。）', '停用'))) return;
              act('/api/plugins/' + encodeURIComponent(name) + '/disable', '已停用 ' + name);
            }, '', '立刻卸载；重启面板后也不再自动加载（源码和它的数据都留着）'),
      ]),
      // ⑤ 危险：只这一颗，隔一条线放最后 —— 别和「重载」这种随手点的挨着
      opRow('危险', [mkOp('删除插件', () => deletePlugin(name), 'danger')], 'op-row-danger'),
    );
    body.append(ops);

    body.append(el('h3', 'card-label', '它的任务'));
    if (!tasks.length) {
      body.append(el('p', 'muted', '这个插件没有注册定时任务。'));
    } else {
      const list = el('div', 'mini');
      for (const t of tasks) {
        const row = el('div', 'mini-row');
        const main = el('div', 'mini-main');
        const title = el('div', 'mini-title');
        title.append(el('span', '', t.name), taskPill(t));
        main.append(title, el('div', 'mini-sub', cronLabel(t.cron) + ' · 预算 ' + humanMs(t.budget_ms)));
        row.append(main, el('div', 'mini-right', '跑过 ' + t.runs));
        list.append(row);
      }
      body.append(list);
    }

    body.append(el('h3', 'card-label', '最近运行'));
    if (!(data.runs || []).length) {
      body.append(el('p', 'muted', '还没有运行记录。'));
    } else {
      const list = el('div', 'mini');
      for (const r of data.runs) {
        const row = el('div', 'mini-row clickable');
        const main = el('div', 'mini-main');
        const title = el('div', 'mini-title');
        title.append(el('span', '', r.task), runPill(r.status));
        main.append(title);
        if (r.error) main.append(el('div', 'mini-sub err-text', r.error));
        row.append(main, el('div', 'mini-right', relTime(r.started_at)));
        row.addEventListener('click', () => showRun(r.id));
        list.append(row);
      }
      body.append(list);
    }
  } catch (e) {
    clear(body);
    body.append(el('p', 'muted', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '读取失败')));
  }
}
