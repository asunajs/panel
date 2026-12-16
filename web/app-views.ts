// 面板控制台 · 视图与表格：卡片、表格、计划表单、任务操作弹窗。
// ---------------------------------------------------------------- 卡片

function card(label: string, value: string | number, note?: string, unit?: string): HTMLElement {
  const c = el('div', 'card');
  // 记下这张卡是哪一项：5s 轮询时靠它原地改数字（见 setCard）。
  c.dataset.k = label;
  c.append(el('div', 'card-label', label));
  const v = el('div', 'card-value', value);
  if (unit) v.append(el('small', '', unit));
  c.append(v);
  c.append(el('div', 'card-note', note || ''));
  return c;
}

/** 卡片已经在场时只改数字：这些值每 5s 都在变，但没必要每轮把整棵卡片树重造一遍。 */
function setCard(box: HTMLElement, label: string, value: string | number, note?: string, unit?: string): boolean {
  const c = box.querySelector('.card[data-k="' + label + '"]');
  if (!c) return false;
  const v = c.querySelector('.card-value');
  if (v) {
    // 数字这一格可能是「文本 + <small> 单位」两段：只改文本节点的 nodeValue，
    // 单位那截没变就复用 —— 每 5s 重造这两段就是那条 8.8 节点/秒的锯齿。
    const head = v.firstChild;
    const want = value == null ? '' : String(value);
    if (head && head.nodeType === 3) {
      if (head.nodeValue !== want) head.nodeValue = want;
    } else {
      v.insertBefore(document.createTextNode(want), v.firstChild);
    }
    const unitEl = v.querySelector('small');
    if (unit) {
      if (unitEl) setText(unitEl, unit);
      else v.append(el('small', '', unit));
    } else if (unitEl) {
      unitEl.remove();
    }
  }
  const n = c.querySelector('.card-note');
  if (n) setText(n, note || '');
  return true;
}

function skeletonCards(box: HTMLElement, n: number): void {
  for (let i = 0; i < n; i++) {
    const c = el('div', 'card');
    c.append(el('div', 'skeleton'));
    c.append(el('div', 'skeleton'));
    box.append(c);
  }
}

/** 指标分两组：引擎侧（活不活、跑多久）和任务侧（多少活、压不压得住）。 */
function renderCards() {
  const engine = $('cards-engine');
  const taskBox = $('cards-tasks');
  if (!state.loaded) {
    clear(engine);
    clear(taskBox);
    skeletonCards(engine, 3);
    skeletonCards(taskBox, 4);
    return;
  }
  const s = state.stats || {};
  const busy = state.plugins.filter((p) => p.busy).length;
  const tripped = state.tasks.filter((t) => t.tripped).length;

  const heartbeat = s.heartbeat_ms === undefined ? '—' : s.heartbeat_ms.toFixed(1);
  // 磁盘余量**不上仪表盘**：读数留在 /api/state，低于 500 MiB 时由服务端发 alert。
  // 只有「卡片数量」变了才重建；数字（运行时长/圈数/心跳/库大小）每轮都在变，
  // 走 setCard 原地改 —— 每 5s 重造 12 张卡是这页「DOM 节点只涨不跌」的主犯。
  const built =
    engine.querySelectorAll('.card').length === 3 &&
    taskBox.querySelectorAll('.card').length === 4 &&
    sameAsLast('cards', [state.plugins.length, state.tasks.length]);
  if (built) {
    setCard(engine, '运行时长', humanMs(s.uptime_ms), '自进程启动');
    setCard(engine, '调度循环', String(s.ticks === undefined ? '—' : s.ticks), '每圈一次任务扫描');
    setCard(engine, '心跳', heartbeat, '最近一圈调度耗时', s.heartbeat_ms === undefined ? '' : 'ms');
    setCard(taskBox, '插件', String(state.plugins.length), busy ? busy + ' 个正在跑' : '全部空闲');
    setCard(taskBox, '任务', String(state.tasks.length), tripped ? tripped + ' 个熔断中' : '全部正常');
    setCard(taskBox, '单次预算', humanMs(s.default_budget_ms), '默认值；单条任务在「任务 → ⋯ → 计划」里改');
    setCard(taskBox, '预算打断', String(s.budget_kills === undefined ? 0 : s.budget_kills), 'CPU 预算耗尽次数');
  } else {
    clear(engine);
    clear(taskBox);
    engine.append(
      card('运行时长', humanMs(s.uptime_ms), '自进程启动'),
      card('调度循环', String(s.ticks === undefined ? '—' : s.ticks), '每圈一次任务扫描'),
      card('心跳', heartbeat, '最近一圈调度耗时', s.heartbeat_ms === undefined ? '' : 'ms'),
    );
    taskBox.append(
      card('插件', String(state.plugins.length), busy ? busy + ' 个正在跑' : '全部空闲'),
      card('任务', String(state.tasks.length), tripped ? tripped + ' 个熔断中' : '全部正常'),
      card('单次预算', humanMs(s.default_budget_ms), '默认值；单条任务在「任务 → ⋯ → 计划」里改'),
      card('预算打断', String(s.budget_kills === undefined ? 0 : s.budget_kills), 'CPU 预算耗尽次数'),
    );
  }
  renderHealthCards();
}

/** 面板自己的健康摘要：插件有没有全起来、通知发得出去吗、库涨到多大了。 */
async function loadHealth() {
  try {
    state.health = await api('/api/health');
  } catch (e) {
    state.health = null;
  }
  renderHealthCards();
}

function renderHealthCards() {
  const box = $('cards-health');
  const warn = $('health-warn');
  if (!box) return;
  const h = state.health;
  if (!h) { clear(box); skeletonCards(box, 4); if (warn) { warn.classList.add('hidden'); } return; }
  const bad = (h.failed || []).length;
  const out = h.outbox || {};
  const db = h.db || {};
  // 同 renderCards：结构没变就只改数字（库大小、发件箱积压每轮都在动）。
  const built = box.querySelectorAll('.card').length === 4 && sameAsLast('health-cards', [bad]);
  if (built) {
    setCard(box, '插件加载', String(h.plugins), bad ? bad + ' 个没起来' : '全部加载成功');
    setCard(box, '发件箱', String(out.pending || 0), out.failed ? (out.failed + ' 条已放弃') : '没有放弃的通知');
    setCard(box, '数据库', humanBytes(db.bytes), 'WAL ' + humanBytes(db.wal_bytes));
    setCard(box, '保留策略', '2 万条', '运行记录与日志各留最近 2 万条');
  } else {
    clear(box);
    box.append(
      card('插件加载', String(h.plugins), bad ? bad + ' 个没起来' : '全部加载成功'),
      card('发件箱', String(out.pending || 0), out.failed ? (out.failed + ' 条已放弃') : '没有放弃的通知'),
      card('数据库', humanBytes(db.bytes), 'WAL ' + humanBytes(db.wal_bytes)),
      card('保留策略', '2 万条', '运行记录与日志各留最近 2 万条'),
    );
  }
  if (!warn) return;
  const list = h.warnings || [];
  if (!list.length) { warn.classList.add('hidden'); warn.textContent = ''; return; }
  warn.classList.remove('hidden');
  setText(warn, '需要看一眼：' + list.join('；'));
}

// ---------------------------------------------------------------- 表格

function pill(cls: string, text: string): HTMLElement {
  return el('span', 'pill ' + cls, text);
}

function runPill(status: string): HTMLElement {
  if (status === 'ok') return pill('pill-ok', '成功');
  if (status === 'running') return pill('pill-accent', '运行中');
  // 被重载/卸载打断：既不是成功也不是失败，别用红色吓人。
  if (status === 'cancelled') return pill('pill', '已停止');
  return pill('pill-err', '失败');
}

function taskPill(t: TaskRow): HTMLElement {
  // 顺序即优先级：一行里可能同时挂着「已启用」和「已删除」。
  // 「已启用」的语义是「到点会跑」—— 删除的、待采纳的都不会跑，不能这么说。
  if (t.deleted) return pill('pill', '已删除');
  // 插件被停用：任务行还挂在表里（插件没加载，注册不会发生，行是历史遗留），
  // 但它**永远不会跑**。说「已启用」就是在骗人 —— 用户看到 next_at 停在过去，
  // 会以为调度坏了（quark：任务行「已启用 + 下次运行 11-20」，其实插件 11-15 就停用了）。
  if ((state.disabled || []).includes(t.plugin)) {
    const p2 = pill('pill-warn', '插件已停用');
    p2.title = '插件 ' + t.plugin + ' 已停用（不加载），这条任务不会跑。插件页点「启用」并重载后恢复。';
    return p2;
  }
  if (t.pending_adopt) return pill('pill', '待采纳');
  if (t.tripped) return pill('pill-err', '熔断 ×' + t.trips);
  if (!t.enabled) return pill('', '已暂停');
  if (t.in_flight) return pill('pill-accent', '运行中');
  return pill('pill-ok', '已启用');
}

/** 任务的**历史**运行次数。老接口没有这个字段时退回本进程计数（别显示成 0 骗人）。 */
function runTotal(t: TaskRow): number {
  return Number(t && t.runs_total) || 0;
}

/** 带 data-label 的单元格：窄屏时 ::before 会把它当行内标签显示。 */
function td(label: string, cls?: string, text?: string | number): HTMLElement {
  const cell = el('td', cls, text);
  cell.dataset.label = label;
  return cell;
}

// 默认预算（毫秒）：优先用服务端的 default_budget_ms；缺失或非正数时显示 300000（5 分钟）。
// 这个数值只影响前端显示，运行时预算仍由服务端配置决定。
function defaultBudgetMs() {
  const s = state.stats || {};
  const n = Number(s.default_budget_ms);
  return Number.isFinite(n) && n > 0 ? n : 300000;
}

function actionsCell(ops: [string, () => void, string?][]): HTMLElement {
  const td = el('td', 'right');
  const wrap = el('div', 'actions');
  for (const [label, fn, danger] of ops) {
    const b = el('button', 'btn btn-sm' + (danger ? ' btn-danger' : ''), label);
    b.type = 'button';
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
    wrap.append(b);
  }
  td.append(wrap);
  return td;
}

/**
 * 任务行的动作：正常任务只有「执行」+「⋯」。
 * 已删除只留「恢复」（运行记录、日志都还在，恢复后接着算）；待采纳只留「采纳 / 删除」
 * （它还没被调度，为它多造一条路径不值）。「加载插件」这类预热动作归 ⋯ 里的运行页。
 */
function taskRowActions(t: TaskRow): HTMLElement {
  const cell = el('td', 'right');
  const wrap = el('div', 'actions');
  const mk = (label: string, fn: () => void, cls?: string, title?: string): HTMLButtonElement => {
    const b = el('button', 'btn btn-sm' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
    wrap.append(b);
    return b;
  };
  const restore = () => act('/api/tasks/' + encodeURIComponent(t.plugin) + '/' + encodeURIComponent(t.name) + '/restore', '已恢复 ' + t.name);
  if (t.deleted) {
    mk('恢复', restore, '', '恢复后会从当前时间重算下一拍');
  } else if (t.pending_adopt) {
    mk('采纳', () => act(taskPath(t, 'schedule'), '已采纳建议 ' + t.name, { expr: null }), '', '按插件注册的计划开始调度');
    mk('删除', () => deleteTask(t), 'btn-danger');
  } else {
    mk('执行', () => runTask(t), '', '立刻跑一次；插件正忙就排队');
    const more = mk('⋯', () => openTaskPanel(t), 'task-more', '计划 / 暂停 / 加载插件 / 删除…');
    more.setAttribute('aria-haspopup', 'dialog');
    more.setAttribute('aria-label', '更多操作');
  }
  cell.append(wrap);
  return cell;
}

function rowMessage(text: string, span: number, hint?: string): HTMLElement {
  const tr = el('tr');
  const td = el('td');
  td.colSpan = span;
  const wrap = el('div', 'empty');
  wrap.append(el('div', '', '∅'), el('div', '', text));
  if (hint) wrap.append(el('div', 'hint', hint));
  td.append(wrap);
  tr.append(td);
  return tr;
}

function sortHeaders(view: string): void {
  const ths = document.querySelectorAll<HTMLElement>('#view-' + view + ' th[data-sort]');
  const sort = state.sort[view];
  for (const th of ths) {
    if (th.dataset.sort === sort.key) {
      th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending');
      let arrow = th.querySelector('.arrow');
      if (!arrow) { arrow = el('span', 'arrow'); th.append(arrow); }
      arrow.textContent = sort.dir > 0 ? '▲' : '▼';
    } else {
      th.removeAttribute('aria-sort');
      const arrow = th.querySelector('.arrow');
      if (arrow) arrow.remove();
    }
  }
}

let firstRunBuilt = false;

/** 一个插件都没有时的引导：光说「还没有加载任何插件」，新用户不知道下一步做什么。 */
function renderFirstRun() {
  const box = $('first-run');
  if (!box) return;
  if (state.plugins.length) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (firstRunBuilt) return;
  firstRunBuilt = true;

  const code = (t: string): HTMLElement => el('code', '', t);
  const step = (parts: (string | Node)[]): HTMLElement => {
    const li = el('li');
    for (const p of parts) li.append(typeof p === 'string' ? document.createTextNode(p) : p);
    return li;
  };

  const panel = el('section', 'panel');
  const head = el('header', 'panel-head');
  head.append(el('h2', '', '开始使用'));
  const body = el('div', 'panel-body');

  // 「现在缺什么」摆最前面：新用户最想知道的是「下一步点哪里」，
  // 而不是先读三步说明。口令这一项尤其重要 —— 没设的时候别人打开就能用。
  const ready = el('div', 'ready-row');
  const chip = (ok: boolean, label: string, action?: { label: string; fn: () => void }): HTMLElement => {
    const box = el('span', 'ready-chip' + (ok ? ' ok' : ''));
    box.append(el('span', 'ready-dot', ok ? '✓' : '!'));
    box.append(el('span', '', label));
    if (action) {
      const b = el('button', 'btn btn-sm', action.label);
      b.type = 'button';
      b.addEventListener('click', action.fn);
      box.append(b);
    }
    return box;
  };
  ready.append(
    state.auth
      ? chip(true, '口令已设（别的设备打开要输它）')
      : chip(false, '还没设口令（本机专用；设了才挡得住别的设备）', {
          label: '去设口令',
          fn: () => showFirstRun(true),
        }),
  );
  ready.append(
    chip(state.plugins.length > 0, state.plugins.length + ' 个插件已加载', {
      label: '去插件页',
      fn: () => { location.hash = '#plugins'; },
    }),
  );
  body.append(ready);

  const steps = el('ol', 'steps');
  steps.append(
    step(['把插件文件放进 ', code('plugins/'), ' 目录，例如 ', code('plugins/hello.js')]),
    step(['刷新页面。面板启动时会加载目录里所有 .js；之后改了文件，在「插件」页点「扫描」——',
      '扫描报告里会给一个「重载改过的插件」按钮']),
    step(['插件里调 ', code("host.register_cron('名字', '@every 1m')"), ' 之后，任务就会出现在「任务」页']),
  );
  body.append(steps);

  const sample = [
    "import host from 'panel:host';",
    "",
    "await host.register_handler('hello', async () => {",
    "  await host.info('hello 跑了一次');",
    "});",
    "",
    "await host.register_cron('hello', '@every 1m');",
  ].join('\n');
  body.append(el('pre', 'pre', sample));

  panel.append(head, body);
  box.append(panel);
}

/**
 * 扫描插件目录。**只报告，不自动加载** —— 加载是人的决定。
 * 监听文件在服务化机器上坑太多（句柄、编辑器的临时文件+rename、网络盘不发事件），
 * 所以这里是「点一下才扫」。
 */
async function scanPlugins() {
  const box = $('scan-report');
  if (!box) return;
  box.classList.remove('hidden');
  clear(box);
  box.append(el('p', 'settings-note', '扫描中…'));
  let d;
  try {
    d = await api('/api/plugins/scan');
  } catch (e) {
    clear(box);
    box.append(el('p', 'hint-err', e instanceof Unauthorized ? '需要令牌' : (e instanceof Error ? e.message : '扫描失败')));
    return;
  }
  clear(box);
  const names = (arr?: { name: string }[]): string => (arr || []).map((x) => x.name).join('、');
  const line = (label: string, arr?: { name: string }[], cls?: string): void => {
    if (!arr || !arr.length) return;
    const p = el('p', 'scan-line' + (cls ? ' ' + cls : ''));
    p.append(el('strong', '', label + ' ' + arr.length + ' 个：'), names(arr));
    box.append(p);
  };
  // 「新增」= 面板运行期间新出现的文件。以前还分出一档
  // 「新增（已在运行，无需动作）」—— 那是「加载过但没记指纹」的 bug 造成的假象
  // （用到就装 / 闲时唤醒装回来的插件从来没人记指纹），用户看到「新增 3 个：
  // mcloud-daily…」会以为这三个是新装的，其实一直在跑。现在每次加载都记指纹，
  // 启动时也会把磁盘上现有的全部记一遍，所以这一档不该再出现，直接去掉。
  const newToLoad = (d.new || []).filter((x: { name: string; loaded?: boolean }) => !x.loaded);
  line('新增（未加载）', newToLoad);
  line('改过', d.changed);
  line('目录里没了（还记着）', d.removed);
  const bad = d.manifests || [];
  for (const m of bad) {
    box.append(el('p', 'scan-line hint-err', m.name + '：' + m.problem));
  }
  const total = (d.new || []).length + (d.changed || []).length + (d.removed || []).length + bad.length;
  if (!total) {
    box.append(el('p', 'settings-note', '目录和已加载的一致（' + (d.present || []).length + ' 个 .js）。'));
    return;
  }
  const bar = el('div', 'actions');
  // 新增（未加载）→ 热加载：/reinstall 对没加载过的插件就是「从文件首次加载」
  if (newToLoad.length) {
    const loadBtn = el('button', 'btn btn-sm btn-primary', '加载新增的 ' + newToLoad.length + ' 个插件');
    loadBtn.type = 'button';
    loadBtn.addEventListener('click', async () => {
      let okN = 0;
      for (const x of newToLoad) {
        try {
          await api('/api/plugins/' + encodeURIComponent(x.name) + '/reinstall', { method: 'POST' });
          okN += 1;
        } catch (e) {
          notify(x.name + ' 加载失败：' + (e instanceof Error ? e.message : ''), 'err');
        }
      }
      if (okN) notify('已热加载 ' + okN + ' 个插件（不用重启）', 'ok');
      scanPlugins();
    });
    bar.append(loadBtn);
  }
  const reload = el('button', 'btn btn-sm', '重载改过的插件');
  reload.type = 'button';
  reload.addEventListener('click', async () => {
    const todo = (d.changed || []).map((x: { name: string }) => x.name);
    for (const n of todo) {
      try {
        await api('/api/plugins/' + encodeURIComponent(n) + '/reload', { method: 'POST' });
      } catch (e) {
        notify(n + ' 重载失败：' + (e instanceof Error ? e.message : ''), 'err');
      }
    }
    if (todo.length) notify('已重载 ' + todo.length + ' 个插件', 'ok');
    scanPlugins();
  });
  bar.append(reload);
  box.append(bar);
  box.append(el('p', 'settings-note',
    '加载 / 重载都是热操作（不用重启面板）；改完源码在这里点一下就能生效。'));
}

function renderPlugins() {
  const grid = $('plugin-grid');
  const q = state.q.plugins;
  // 数据没变就别重建（见 sameAsLast）：插件卡是一整棵子树，每 5s 扔了重造纯属给 GC 添活。
  if (sameAsLast('plugins', [state.plugins, state.disabled, state.suspended, state.failed, state.files, q])) return;
  const rows = state.plugins.filter((p) => matches(p.name, q) || matches(p.title || '', q));
  $('plugins-count').textContent = String(state.plugins.length);
  clear(grid);
  // 空态判定不能只看已加载列表：停用的插件（files 里有、没加载）也要能显示出来，
  // 否则「全部停用」之后页面只剩一句「还没有加载任何插件」，启用入口就没了
  //（2026-11-15 用户实测：停用后卡片整个消失）。
  if (!state.plugins.length && !(state.files || []).length) {
    emptyState(grid, '还没有加载任何插件', '把 .js 放进 plugins/ 目录后刷新页面');
    return;
  }
  const off = (state.disabled || []).filter((n: string) => matches(n, q));
  if (!rows.length && !off.length) { emptyState(grid, '没有匹配的插件'); return; }

  // 按「系列」分组（从旧面板搬过来）：插件现实里成系列（mcloud-* / bilibili-*），
  // 摆在一起才看得清「这一系列有哪几个、哪个挂了」。组名由服务端推导（名字里第一个
  // `-`/`_` 之前那段，见 plugin_group），前端只负责摆。
  //
  // 规则：两个及以上才算系列，单个的放一起；只有一个成员的组**不叫系列**
  // —— 每来一个独立插件就多一个「xx 系列（1）」的标题，标题比卡片还多。单个的并进末尾
  // 一组「独立插件」，那组没有组级批量按钮（成员不同源，一起动没有意义）。
  const loadedNames = new Set(state.plugins.map((p) => p.name));
  const groupOf = (name: string, group?: string): string => group || name;
  const groupCount = new Map();
  for (const p of rows) {
    const g = groupOf(p.name, p.group);
    groupCount.set(g, (groupCount.get(g) || 0) + 1);
  }
  for (const f of state.files) {
    if (loadedNames.has(f.name) || !matches(f.name, q)) continue;
    const g = groupOf(f.name, f.group);
    groupCount.set(g, (groupCount.get(g) || 0) + 1);
  }
  const SOLO = '\u0000solo';
  /** 真实组名 → 分组键：成员 ≥2 用组名，否则并进 SOLO。 */
  const keyOf = (name: string, group?: string): string => {
    const g = groupOf(name, group);
    return (groupCount.get(g) || 0) >= 2 ? g : SOLO;
  };
  const sections = new Map<string, { sec: HTMLElement; inner: HTMLElement; title: HTMLElement }>();
  const slot = (key: string): { sec: HTMLElement; inner: HTMLElement; title: HTMLElement } => {
    let s = sections.get(key);
    if (s) return s;
    const sec = el('section', 'plugin-group');
    const head = el('div', 'plugin-group-head');
    const title = el('h3', 'group-title', '');
    head.append(title);
    if (key !== SOLO) {
      const gacts = el('div', 'plugin-group-actions');
      for (const [label, kind] of [['全部重载', 'reload'], ['全部启用', 'enable']]) {
        const b = el('button', 'btn btn-sm', label);
        b.type = 'button';
        b.addEventListener('click', () => groupAct(key, kind));
        gacts.append(b);
      }
      head.append(gacts);
    }
    sec.append(head);
    const inner = el('div', 'plugin-grid');
    sec.append(inner);
    grid.append(sec);
    s = { sec, inner, title };
    sections.set(key, s);
    return s;
  };

  for (const p of rows) {
    const mine = state.tasks.filter((t) => t.plugin === p.name);
    const lastRun = mine.reduce((m, t) => Math.max(m, t.last_run || 0), 0);
    const cardOff = (state.disabled || []).includes(p.name);
    const cardEl = el('article', 'plugin-card' + (cardOff ? ' plugin-card-off' : ''));
    cardEl.tabIndex = 0;
    const head = el('div', 'plugin-head');
    head.append(el('div', 'plugin-name', p.title || p.name));
    if (p.title && p.title !== p.name) head.append(el('div', 'plugin-file', p.name));
    // 停用（用户明确关掉的）：最高优先级的状态 —— 它盖住下面的按需加载/空闲，
    // 不然停用后的插件还挂着「按需加载」，用户不知道它为什么一直 0 任务不运行
    //（停用了中国移动/夸克后，卡片只显示「按需加载 + 0 个任务」）。
    const off = (state.disabled || []).includes(p.name);
    if (off) {
      const pl = pill('pill-warn', '已停用');
      pl.title = '已停用：不加载（重启也不加载），任务全部不跑。源码和数据都在，点「启用」恢复。';
      head.append(pl);
    } else {
      // 面板不常驻插件（运行与界面都是子进程），所以只有「运行中 / 空闲」两种。
      head.append(pill(p.busy ? 'pill-accent' : 'pill-ok', p.busy ? '运行中' : '空闲'));
      // 暂停 ≠ 停用：插件在、任务也在，只是定时不触发。不标出来会被当成「定时坏了」。
      if ((state.suspended || []).includes(p.name)) head.append(pill('pill-warn', '已暂停定时'));
    }
    cardEl.append(head);
    const meta = el('div', 'plugin-meta');
    meta.append(el('span', '', mine.length + ' 个任务'));
    meta.append(el('span', '', '·'));
    // 运行时：同一份插件代码可能跑在 node / bun 上，
    // 卡片上得能一眼看出来（2026-12-06 用户：我无法知道用的是啥环境）。
    if (p.runtime) {
      const rt = el('span', 'plugin-runtime', '运行时 ' + p.runtime);
      rt.title = '这个插件用哪个运行时执行（设置 → 插件运行时 可改）';
      meta.append(rt);
      meta.append(el('span', '', '·'));
    }
    // last_run 是**进程内**状态：重启后为 null，但数据库里仍有历史运行记录。
    // 所以这里不说「还没运行过」，说「本次启动后未运行」—— 别让用户以为历史丢了。
    meta.append(el('span', '', lastRun ? '最近运行 ' + relTime(lastRun) : '本次启动后未运行'));
    cardEl.append(meta);
    if (mine.length) {
      const chips = el('div', 'chips');
      for (const t of mine.slice(0, 4)) chips.append(el('span', 'chip', t.name));
      if (mine.length > 4) chips.append(el('span', 'chip', '+' + (mine.length - 4)));
      cardEl.append(chips);
    }
    const acts = el('div', 'plugin-actions');
    const mk = (label: string, fn: () => void, danger?: boolean): HTMLButtonElement => {
      const b = el('button', 'btn btn-sm' + (danger ? ' btn-danger' : ''), label);
      b.type = 'button';
      b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
      return b;
    };
    // 卡片上只留两个：插件自己的界面（有才有）和「详情」。
    // 重载/停止/删除/配置/源码都放进详情抽屉 —— 卡片排了 6 个按钮之后，一屏全是按钮，
    // 反而看不出这个插件是干嘛的。危险操作也不该就摆在明面上。
    const hasWebui = state.files.some((f) => f.name === p.name && f.webui);
    if (hasWebui) acts.append(mk('界面', () => openWebui(p.name)));
    // 停用的插件：卡片上直接给「启用」（详情抽屉里也有一份，但两步太深）
    if (cardOff) acts.append(mk('启用', () => act('/api/plugins/' + encodeURIComponent(p.name) + '/enable', '已启用 ' + p.name)));
    // 有界面入口但界面文件不在：卡片上直接说，别等人点进 404 才发现
    if (!cardOff && pluginWebMissing(p.name) && p.nav) {
      const pl = pill('pill-warn', '界面文件缺失');
      pl.title = '缺 ' + p.name + '.webui：重装这个插件即可恢复';
      head.append(pl);
    }
    acts.append(mk('详情', () => showPlugin(p.name)));
    cardEl.append(acts);
    cardEl.addEventListener('click', () => showPlugin(p.name));
    cardEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') showPlugin(p.name); });
    slot(keyOf(p.name, p.group)).inner.append(cardEl);
  }
  // 目录里有、但没加载成功的文件：语法错/启动失败的插件只能从这里进去修。
  const orphans = state.files.filter((f) => !loadedNames.has(f.name) && matches(f.name, q));
  for (const f of orphans) {
    // 禁用是**用户明确关掉的**，和「加载失败」不是一回事：分开显示，按钮也不同。
    const offNow = (state.disabled || []).includes(f.name);
    const cardEl = el('article', 'plugin-card ' + (offNow ? 'plugin-card-off' : 'plugin-card-bad'));
    const head = el('div', 'plugin-head');
    head.append(el('div', 'plugin-name', f.name));
    head.append(offNow ? pill('pill-warn', '已禁用') : pill('pill-err', '未加载'));
    cardEl.append(head);
    const meta = el('div', 'plugin-meta');
    meta.append(el('span', '', humanBytes(f.bytes)));
    meta.append(el('span', '', '·'));
    // 没加载起来的时候要能说出**为什么** —— 只有「未加载」三个字等于让人去翻日志。
    const why = (state.failed || []).find((x: { name: string; error?: string }) => x.name === f.name);
    meta.append(el('span', '', offNow ? '禁用了，不加载（重启也不加载）' : (why ? '没加载起来' : '还没加载')));
    if (!offNow && why) {
      cardEl.append(el('p', 'plugin-error', why.error));
    }
    cardEl.append(meta);
    const acts = el('div', 'plugin-actions');
    const mk = (label: string, fn: () => void, danger?: boolean): HTMLButtonElement => {
      const b = el('button', 'btn btn-sm' + (danger ? ' btn-danger' : ''), label);
      b.type = 'button';
      b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
      return b;
    };
    const btns = [];
    if (offNow) btns.push(mk('启用', () => act('/api/plugins/' + encodeURIComponent(f.name) + '/enable', '已启用 ' + f.name)));
    btns.push(mk('编辑源码', () => { state.drawerPlugin = f.name; openDrawer('插件 ' + f.name, true); openPluginSource(f.name); }));
    if (!offNow) btns.push(mk('尝试加载', () => act('/api/plugins/' + encodeURIComponent(f.name) + '/reload', '已尝试加载 ' + f.name)));
    btns.push(mk('删除', () => deletePlugin(f.name), true));
    acts.append(...btns);
    cardEl.append(acts);
    slot(keyOf(f.name, f.group)).inner.append(cardEl);
  }
  // 组头的数量最后补：卡片是边建边塞进各组的，这时才数得准。
  for (const [key, s] of sections) {
    const n = s.inner.children.length;
    s.title.textContent = (key === SOLO ? '独立插件' : key + ' 系列') + '（' + n + '）';
  }
  // 「独立插件」固定排最后：它是收不进任何系列的那一组，不该插在真系列中间。
  const solo = sections.get(SOLO);
  if (solo && solo.sec !== grid.lastElementChild) grid.append(solo.sec);
}

/** 整个系列一起动：重载已加载的 / 启用被停用的。
 *
 * 从旧面板搬来的两条：①**不做「全部停用」** —— 那是破坏性的，逐条停用有确认流程，
 * 批量那条路不该绕过它；②每个都单独发请求，失败的列出来（一个失败不影响其它）。
 */
async function groupAct(group: string, kind: string): Promise<void> {
  const loaded = state.plugins.filter((p) => (p.group || p.name) === group).map((p) => p.name);
  const disabled = state.files
    .filter((f) => (f.group || f.name) === group && (state.disabled || []).includes(f.name))
    .map((f) => f.name);
  const names = kind === 'reload' ? loaded : disabled;
  if (!names.length) {
    notify(kind === 'reload' ? '这个系列没有已加载的插件' : '这个系列没有已停用的插件');
    return;
  }
  const fails = [];
  for (const n of names) {
    try {
      await api('/api/plugins/' + encodeURIComponent(n) + '/' + (kind === 'reload' ? 'reload' : 'enable'), {
        method: 'POST',
      });
    } catch (e) {
      if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
      fails.push(n + '（' + (e instanceof Error ? e.message : '失败') + '）');
    }
  }
  const ok = names.length - fails.length;
  // 批量操作的结果必须常驻：失败清单是要一条条看的
  notify(
    fails.length
      ? group + ' 系列：' + ok + ' 个成功，失败 ' + fails.join('、')
      : group + ' 系列：' + names.length + ' 个' + (kind === 'reload' ? '已重载' : '已启用'),
    fails.length ? 'err' : 'ok',
  );
  await refresh();
}
/** 计划列显示什么：结构化计划渲染成短句，cron 原样显示。 */
function cronLabel(cron: string): string {
  if (!cron) return '';
  const s = String(cron);
  if (s.startsWith('json:') || s.startsWith('{')) {
    try {
      return PanelSchedule.toSentence(JSON.parse(s.replace(/^json:/, '')));
    } catch {
      return s;
    }
  }
  return s;
}

/** 正在改哪条任务（弹窗共用一份）。 */
let scheduleTarget: TaskRow | null = null;

// ---------------------------------------------------------------- 计划表单
//
// 口径（见 web/schedule.js 头注与 docs/schedule.md）：
//   · **JSON 是唯一真源**：表单写 JSON，短句/预览都从 JSON 派生；
//   · 短句是渲染结果，不提供编辑入口；
//   · 用户默认不写表达式；表达式只是「频率类型」里的一档，原样交给调度器。
// 表单值就是 JSON 本身，这里没有额外的转换层。
let schedJson: Sched | null = null;
/** 高级选项是否展开：重画表单时要把这个状态带过去，否则一勾选就自己收起来。 */
let schedAdvOpen = false;

/** 表单里可用的类型（顺序即下拉顺序）。 */
function schedTypes(): [string, string][] {
  return [
    ['interval', '每隔一段时间'],
    ['daily', '每天'],
    ['weekly', '每周'],
    ['monthly', '每月'],
    ['window', '每天窗口内随机'],
    ['once', '仅执行一次'],
    ['expr', '表达式（cron / @every）'],
    ['multi', '多计划（几条规则取并集）'],
  ];
}

/** 「多计划」里每条子计划的类型（不许嵌套）。 */
function schedSubTypes(): [string, string][] {
  return schedTypes().filter(([v]) => v !== 'multi');
}

function schedDefault(type: string): Sched {
  const tz = PanelSchedule.defaultTimezone();
  switch (type) {
    case 'interval': return { type, every: 1, unit: 'hour', anchor: null, jitter: null, timezone: tz };
    case 'daily': return { type, at: '09:00', jitter: null, timezone: tz };
    case 'weekly': return { type, days: ['mon'], randomPick: false, at: '09:00', jitter: null, timezone: tz };
    case 'monthly': return { type, day: 1, randomPick: false, at: '09:00', jitter: null, timezone: tz };
    case 'window': return { type, every: 'day', between: ['09:00', '18:00'], count: 1, timezone: tz };
    case 'once': return { type, at: new Date(Date.now() + 3600e3).toISOString().slice(0, 16), jitter: null, timezone: tz };
    case 'multi': return { type, timezone: tz, items: [schedDefault('daily')] };
    default: return { type: 'expr', expr: '', timezone: tz };
  }
}

// ---------------------------------------------------------------- 任务操作弹窗
//
// 任务行的动作从「一排同权重按钮」收成「执行 + ⋯」。
//   · 2~6 个按钮换行后右边缘参差，实测行高 71 / 82.5 / 118px 三档；
//   · 「执行」和「删除」长得一模一样，没有层级；
//   · 「加载插件」「采纳建议」的解释只挂在 title 上，触屏等于没有。
// 现在全进这一个弹窗，按「会改变什么」分三页：
//   运行 = 动作；计划 = 就地的 cron 编辑器（不再另开弹窗）；详情 = 原来塞在 title 里的东西。

let taskActionTarget: TaskRow | null = null;
let taskActionTab = 'run';

/** 打开任务操作弹窗。tab 省略时：待采纳的任务直接开在计划页，其余开在运行页。 */
function openTaskPanel(t: TaskRow, tab?: string): void {
  taskActionTarget = t;
  const title = $('task-action-title');
  clear(title);
  const who = t.script ? '脚本' : t.plugin;
  title.append(document.createTextNode(who + ' '), el('span', 'ta-who', '/ ' + t.name));
  const st = $('task-action-status');
  clear(st);
  if (t.script) {
    const p = scriptPill(t.script);
    st.append(p || pill('pill', '手动'));
  } else {
    st.append(taskPill(t));
  }
  // 打开第一眼要能确认「点的是哪一条」：计划、预算、下次、跑过都写在副标题里
  $('task-action-meta').textContent = [
    t.manual ? (t.script ? '手动（没有计划）' : '手动任务（计划由代码决定）') : cronLabel(t.cron),
    '预算 ' + humanMs(t.budget_ms),
    '下次 ' + (t.manual || !t.enabled ? '—' : fmtDateTime(t.next_at)),
    '跑过 ' + runTotal(t) + ' 次',
  ].join(' · ');
  // 角标：真有没处理的东西才挂数字，别让它变成装饰
  setTabBadge('task-action-badge-plan', t.cron_base && t.cron_base !== t.cron ? 1 : 0);
  setTabBadge('task-action-badge-more', (t.blockers || []).length + (t.last_error ? 1 : 0));
  prepareScheduleEdit(t);
  renderTaskRunPane(t);
  renderTaskMorePane(t);
  // 脚本行从「计划」打开：任务页点 ⋯ 来就是为了管排程；插件任务保持原默认。
  setTaskTab(tab || (t.script ? 'plan' : t.pending_adopt ? 'plan' : 'run'));
  $('task-action').classList.remove('hidden');
  // 焦点给卡片本身，**不要**落在第一颗动作按钮上：那会在「执行」外面留一圈蓝色焦点框，
  // 看起来像「这个动作被选中了」，而且键盘一进来就在一颗危险按钮上。
  const card = $('task-action').querySelector('.modal-card');
  if (card) {
    card.setAttribute('tabindex', '-1');
    (card as HTMLElement).focus();
  }
}

function closeTaskPanel() {
  $('task-action').classList.add('hidden');
  taskActionTarget = null;
}

function setTabBadge(id: string, n: number): void {
  const b = $(id);
  if (!b) return;
  b.textContent = String(n || '');
  b.classList.toggle('hidden', !n);
}

function setTaskTab(name: string): void {
  taskActionTab = name;
  for (const b of document.querySelectorAll<HTMLElement>('[data-ta-tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.taTab === name));
  }
  for (const p of ['run', 'plan', 'more']) {
    $('task-action-' + p).classList.toggle('hidden', p !== name);
  }
  // 页脚跟着页签走：只有计划页能保存；没覆盖过计划的任务没有「采纳建议」可点
  const t = taskActionTarget;
  // 脚本没有「手动不可改」这回事：手动脚本也能在这里加上计划。
  const isPlan = name === 'plan' && !!t && !t.deleted && (!!t.script || !t.manual);
  $('task-action-save').classList.toggle('hidden', !isPlan);
  // 计划或预算任一是人改过的，就给「恢复插件建议」
  $('task-action-reset').classList.toggle(
    'hidden',
    !isPlan || (!t.cron_override && t.budget_override == null),
  );
}

/** 「运行」页：会改状态的动作。每条带一句人话，不指望 tooltip。 */
function renderTaskRunPane(t: TaskRow): void {
  if (t.script) {
    renderScriptRunPane(t);
    return;
  }
  const box = $('task-action-run');
  clear(box);
  if (t.in_flight && t.run_started) {
    box.append(el('p', 'muted', '正在跑：已跑 ' + elapsedLabel(Date.now() - t.run_started) +
      ' / 预算 ' + humanMs(t.budget_ms)));
  }
  const list = el('div', 'act-list');
  // 只有**标签本身**是按钮，说明文字不接点击（可点击范围太宽容易误触）。
  // 原来整行都是一颗大按钮，右侧一大片空白也算命中区 —— 想点别处却执行了「恢复」「删除」。
  const item = (label: string, hint: string, fn: () => void, danger?: boolean): void => {
    const row = el('div', 'act-row' + (danger ? ' act-danger' : ''));
    const b = el('button', 'act', label);
    b.type = 'button';
    b.addEventListener('click', fn);
    row.append(b, el('span', 'act-hint', hint));
    list.append(row);
  };
  // 动作一律先关弹窗再派发：refresh() 会重建整张表，弹窗留着就是对着旧行说话
  const then = (fn: () => void) => (): void => { closeTaskPanel(); fn(); };
  item('执行', '立刻跑一次；插件正忙就排在它后面', then(() => runTask(t)));
  item(t.enabled ? '暂停' : '恢复',
    t.enabled ? '停掉定时；手动「执行」照旧可用' : '恢复定时；从当前时间重新算下一拍',
    then(() => act(t.enabled ? taskPath(t, 'pause') : taskPath(t, 'resume'),
      (t.enabled ? '已暂停 ' : '已恢复 ') + t.name)));
  if (t.lazy) {
    item('加载插件', '预热；不点也会在到点前 3 分钟自动装回',
      then(() => act('/api/plugins/' + encodeURIComponent(t.plugin) + '/reload', '已加载 ' + t.plugin)));
  }
  // 熔断了才给这个出口：冷却是指数退避，人修好原因之后要能立刻恢复（通知里那句「检查完可以手动恢复」就是它）
  if (t.tripped) {
    item('重置熔断', '清掉退避冷却；确认原因已修好再点',
      then(() => act(taskPath(t, 'reset'), '已重置熔断 ' + t.name)));
  }
  list.append(el('div', 'act-sep'));
  item('删除任务', '运行记录和日志都留着，可在「显示已删除」里恢复', then(() => deleteTask(t)), true);
  box.append(list);
}

/** 脚本的「运行」页：动作与插件任务同构（执行 / 暂停恢复 / 编辑源码 / 删除）。 */
function renderScriptRunPane(t: TaskRow): void {
  const s = t.script!;
  const box = $('task-action-run');
  clear(box);
  const list = el('div', 'act-list');
  const item = (label: string, hint: string, fn: () => void, danger?: boolean): void => {
    const row = el('div', 'act-row' + (danger ? ' act-danger' : ''));
    const b = el('button', 'act', label);
    b.type = 'button';
    b.addEventListener('click', fn);
    row.append(b, el('span', 'act-hint', hint));
    list.append(row);
  };
  const then = (fn: () => void) => (): void => { closeTaskPanel(); fn(); };
  item('执行', '立刻跑一次', then(() => runScriptTask(s)));
  item(
    t.enabled ? '暂停' : '恢复',
    t.enabled ? '停掉定时；手动「执行」照旧可用' : '恢复定时；从当前时间重新算下一拍',
    then(() => patchScript(s, { enabled: !t.enabled }, (t.enabled ? '已暂停 ' : '已恢复 ') + t.name)),
  );
  item('编辑源码', '打开脚本抽屉（源码 / 运行时）', then(() => openScript(s.name)));
  list.append(el('div', 'act-sep'));
  item('删除脚本', '文件移到 trash，记录删掉；运行记录和日志留着', then(() => deleteScript(s.name)), true);
  box.append(list);
}

async function patchScript(s: ScriptRow, body: Record<string, unknown>, okMsg: string): Promise<void> {
  try {
    await api('/api/scripts/' + encodeURIComponent(s.name), { method: 'PATCH', body });
    notify(okMsg, 'ok');
    await refresh();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    notify(e instanceof Error ? e.message : '操作失败', 'err');
  }
}

/** 「详情」页：这些以前要么在 title 里，要么挤在状态列把行撑高。 */
function renderTaskMorePane(t: TaskRow): void {
  if (t.script) {
    renderScriptMorePane(t);
    return;
  }
  const box = $('task-action-more');
  clear(box);
  const dl = el('dl', 'ta-kv');
  const kv = (k: string, v: unknown, mono?: boolean): void => {
    dl.append(el('dt', '', k));
    dl.append(el('dd', mono ? 'mono' : '', v === null || v === undefined ? '—' : String(v)));
  };
  kv('插件', t.plugin, true);
  kv('任务', t.name, true);
  kv('计划', t.manual ? '手动（由代码决定）' : cronLabel(t.cron), !t.manual);
  if (t.cron_base && t.cron_base !== t.cron) kv('插件注册', t.cron_base, true);
  kv(
    '单次预算',
    humanMs(t.budget_ms) +
      (t.budget_override != null
        ? '（你改的；插件建议 ' + humanMs(t.suggest_budget_ms) + '）'
        : '（超过就掐断这一次；连续超会被熔断）'),
  );
  if (t.suggest_budget_ms && t.suggest_budget_ms !== t.budget_ms) {
    kv('插件建议预算', humanMs(t.suggest_budget_ms));
  }
  const off = !t.enabled || (state.disabled || []).includes(t.plugin);
  kv('下次运行', t.manual ? '手动' : (off ? '—' : fmtDateTime(t.next_at)));
  kv('跑过', runTotal(t) + ' 次（本次启动以来 ' + (t.runs || 0) + ' 次）');
  if (t.in_flight && t.run_started) {
    kv('本次已跑', elapsedLabel(Date.now() - t.run_started));
  }
  box.append(dl);
  if (t.blockers && t.blockers.length) {
    box.append(el('h3', 'ta-sub', '未就绪 ' + t.blockers.length + ' 项'));
    const ul = el('ul', 'ta-blockers');
    for (const b of t.blockers) ul.append(el('li', '', b));
    box.append(ul);
  }
  if (t.last_error) {
    box.append(el('h3', 'ta-sub', '上次错误'));
    box.append(el('pre', 'ta-err', t.last_error));
  }
  const go = el('button', 'btn btn-sm', '在日志里看 ' + t.plugin);
  go.type = 'button';
  go.addEventListener('click', () => { closeTaskPanel(); jumpToLogs(t.plugin); });
  box.append(go);
}

/** 脚本的「详情」页：文件/运行时/上次结果 + 日志出口。 */
function renderScriptMorePane(t: TaskRow): void {
  const s = t.script!;
  const box = $('task-action-more');
  clear(box);
  const dl = el('dl', 'ta-kv');
  const kv = (k: string, v: unknown, mono?: boolean): void => {
    dl.append(el('dt', '', k));
    dl.append(el('dd', mono ? 'mono' : '', v === null || v === undefined ? '—' : String(v)));
  };
  kv('来源', '脚本', true);
  kv('文件', s.name, true);
  kv('运行时', s.runtime || '—', true);
  kv('计划', t.manual ? '手动' : cronLabel(t.cron), !t.manual);
  kv('单次预算', humanMs(t.budget_ms));
  kv('下次运行', t.manual || !t.enabled ? '—' : fmtDateTime(t.next_at));
  kv('跑过', runTotal(t) + ' 次');
  if (s.last_run) {
    kv('上次', (s.last_status === 'error' ? '失败 ' : '成功 ') + relTime(s.last_run));
  }
  box.append(dl);
  if (s.exists === false) {
    box.append(el('p', 'hint err-text', '文件不在目录里（记录还在）—— 重新上传同名文件即可。'));
  }
  const go = el('button', 'btn btn-sm', '在日志里看 脚本');
  go.type = 'button';
  go.addEventListener('click', () => { closeTaskPanel(); jumpToLogs('@script'); });
  box.append(go);
}

/** 详情页的出口：日志页搜索框直接填上插件名（同一个 state，不是另开一份筛选）。 */
function jumpToLogs(plugin: string): void {
  const input = $('log-search') as HTMLInputElement;
  if (input) input.value = plugin;
  state.logQuery = plugin;
  if (typeof searchLogs === 'function') searchLogs(true);
  location.hash = '#logs';
}

/** 计划页的数据准备：打开时算一次（之后用户改的是这份 schedJson）。 */
function prepareScheduleEdit(t: TaskRow): void {
  scheduleTarget = t;
  const form = $('sched-form');
  clear(form);
  // 脚本：和插件任务同一张计划表单（结构化计划 / 表达式都认），只是保存走 PATCH 脚本。
  if (t.script) {
    const cur = t.cron || '';
    if (cur.startsWith('json:') || cur.startsWith('{')) {
      try {
        schedJson = PanelSchedule.normalize(JSON.parse(cur.replace(/^json:/, '')), { convertExpr: false });
      } catch {
        schedJson = { type: 'expr', expr: cur, timezone: PanelSchedule.defaultTimezone() };
      }
    } else {
      const back = PanelSchedule.fromCron(cur);
      schedJson = back.ok && back.json ? back.json : { type: 'expr', expr: cur, timezone: PanelSchedule.defaultTimezone() };
    }
    schedAdvOpen = false;
    renderScheduleForm();
    form.append(budgetRow(t));
    // 放在 renderScheduleForm 之后：它内部的 refreshSchedDerived 会覆写提示条。
    const hint = $('task-action-hint');
    hint.classList.remove('err-text');
    hint.textContent = '只改计划和预算，源码与运行历史都不动。';
    return;
  }
  if (t.manual) {
    form.append(el('p', 'hint', '手动任务：计划由代码决定，这里不能改。'));
    const hint = $('task-action-hint');
    hint.classList.remove('err-text');
    hint.textContent = '';
    return;
  }
  // 当前计划 → JSON：认得出来就填表单，认不出来就原样进「表达式」模式
  const cur = t.cron_override || t.cron || '';
  if (cur.startsWith('json:') || cur.startsWith('{')) {
    // 结构化计划：直接读 JSON（这是真源，不需要从 cron 反推）
    try {
      schedJson = PanelSchedule.normalize(JSON.parse(cur.replace(/^json:/, '')), { convertExpr: false });
    } catch {
      schedJson = { type: 'expr', expr: cur, timezone: PanelSchedule.defaultTimezone() };
    }
  } else {
    const back = PanelSchedule.fromCron(cur);
    schedJson = back.ok && back.json ? back.json : { type: 'expr', expr: cur, timezone: PanelSchedule.defaultTimezone() };
  }
  schedAdvOpen = false;
  const hint = $('task-action-hint');
  hint.classList.remove('err-text');
  hint.textContent = '只换计划和预算，运行历史和暂停状态都保留。';
  renderScheduleForm();
  form.append(budgetRow(t));
}

/** 计划页的「单次预算（秒）」一行。
 *
 * 为什么要在这儿（第 207 轮）：用户改了插件配置里的预算，任务仍按旧值跑 ——
 * tasks.budget_ms 只由「插件注册」和「采纳建议」写，而注册要等插件重新加载。
 * 这一行直接改**生效值**，落库，插件重载和面板重启都不回退（和改计划同一个口径）。
 */
function budgetRow(t: TaskRow): HTMLElement {
  const wrap = el('div', 'sched-budget');
  const row = el('label', 'field-inline');
  row.append(el('span', 'muted', '单次预算'));
  const inp = el('input', 'input sched-budget-input');
  inp.type = 'number';
  inp.min = '1';
  inp.max = String(Math.round((state.stats && state.stats.max_budget_ms || 5400000) / 1000));
  inp.step = '1';
  inp.value = String(Math.round((t.budget_ms || 0) / 1000));
  inp.dataset.budget = '1';
  row.append(inp, el('span', 'muted', '秒'));
  const unit = el('span', 'sched-budget-note');
  const maxS = Math.round((state.stats && state.stats.max_budget_ms || 5400000) / 1000);
  const sync = () => {
    const n = Number(inp.value);
    const bad = !Number.isFinite(n) || n < 1 || Math.round(n) > maxS;
    unit.classList.toggle('err-text', bad);
    unit.textContent = bad
      ? '要在 1–' + maxS + ' 秒之间'
      : '上限 ' + humanMs(maxS * 1000) + '；插件建议 ' + humanMs(t.suggest_budget_ms || 0);
  };
  inp.addEventListener('input', sync);
  sync();
  wrap.append(row, unit);
  return wrap;
}

/** 计划页填的预算（秒 → 毫秒）；没填/没变就是 null。 */
/** 计划页填的预算（秒 → 毫秒）。返回 `{ ms, changed }`；填得不对再带 `bad`。 */
interface BudgetEdit { ms: number | null; changed: boolean; bad?: boolean }
function budgetFromForm(t: TaskRow): BudgetEdit {
  const inp = document.querySelector<HTMLInputElement>('#sched-form .sched-budget-input');
  if (!inp) return { ms: null, changed: false };
  const n = Number(inp.value);
  const maxS = Math.round((state.stats && state.stats.max_budget_ms || 5400000) / 1000);
  if (!Number.isFinite(n) || n < 1 || Math.round(n) > maxS) return { ms: null, changed: false, bad: true };
  const ms = Math.round(n) * 1000;
  return { ms, changed: ms !== t.budget_ms };
}

/** 一行「标签 + 控件」。 */
function schedRow(label: string, ...ctl: Node[]): HTMLElement {
  const row = el('label', 'field-inline');
  row.append(el('span', 'muted', label));
  for (const c of ctl) row.append(c);
  return row;
}

/**
 * 计划表单里的一行下拉。
 *
 * 为什么不再用原生 <select>：它的**展开态是系统控件**，跟着操作系统主题走 ——
 * 浅色面板里会弹出一块深灰的 macOS 菜单，字体/行高/打勾/选中态全都改不了。
 * 桌面改用面板自绘的 .dropdown（portal 到 body；.dropdown-menu 的 z-index 85 比弹窗的 80 高，
 * 所以塞在弹窗里也不会被盖住）。**手机上保留原生**：系统滚轮选择器比自绘列表好用。
 *
 * 签名和调用点不变：opts 还是 [[value, label], ...]。
 */
function schedSelect(opts: [string | number, string][], value: string | number | null | undefined, onPick: (v: string) => void): HTMLElement {
  // matchMedia 而不是 innerWidth：窗口拖窄/旋屏时会重画表单，判断要跟着变
  if (window.matchMedia('(max-width: 720px)').matches) {
    const s = el('select', 'modal-input');
    for (const [v, t] of opts) {
      const o = el('option', '', t);
      o.value = String(v);
      if (String(v) === String(value)) o.selected = true;
      s.append(o);
    }
    s.addEventListener('change', () => onPick(s.value));
    return s;
  }
  const box = el('div', 'dropdown sched-dd');
  makeDropdown(
    box,
    opts.map(([v, t]) => ({ value: String(v), label: t })),
    String(value),
    (v) => onPick(v),
  );
  return box;
}

function schedTime(value: string | null | undefined, onPick: (v: string | null) => void, allowEmpty?: boolean): HTMLElement {
  const i = el('input', 'modal-input');
  i.type = 'time';
  i.value = value || '';
  if (allowEmpty) i.dataset.allowEmpty = '1';
  i.addEventListener('change', () => onPick(i.value || null));
  return i;
}

function schedNumber(value: number | undefined, min: number, onPick: (v: number) => void): HTMLElement {
  const i = el('input', 'modal-input');
  i.type = 'number';
  i.min = String(min);
  i.step = '1';
  i.value = String(value);
  i.addEventListener('change', () => onPick(Number(i.value)));
  return i;
}

/** 重建整个表单（改动后重画，代价很小：十几个节点）。 */
/** 按类型渲染「基础字段」。plan 是被编辑的那条计划，set 改它，rebuild 重画整表。 */
function planRows(plan: Sched, set: (patch: Partial<Sched>) => void, rebuild: () => void): HTMLElement[] {
  const rows = [];
  if (plan.type === 'interval') {
    rows.push(schedRow('每隔',
      schedNumber(plan.every, 1, (v) => set({ every: v })),
      schedSelect([['minute', '分钟'], ['hour', '小时'], ['day', '天'], ['week', '周']], plan.unit, (v) => set({ unit: v as SchedUnit }))));
    rows.push(schedRow('锚点（可空）', schedTime(plan.anchor, (v) => set({ anchor: v }), true)));
  } else if (plan.type === 'daily') {
    rows.push(schedRow('时间', schedTime(plan.at, (v) => set({ at: v || '09:00' }))));
  } else if (plan.type === 'weekly') {
    const wrap = el('div', 'chips');
    for (const d of PanelSchedule.DAYS) {
      const on = (plan.days || []).includes(d);
      const b = el('button', 'chip' + (on ? ' chip-on' : ''), PanelSchedule.DAY_LABEL[d]);
      b.type = 'button';
      b.addEventListener('click', () => {
        const cur = new Set(plan.days || []);
        if (cur.has(d)) cur.delete(d); else cur.add(d);
        plan.days = PanelSchedule.DAYS.filter((x) => cur.has(x));
        rebuild();
      });
      wrap.append(b);
    }
    rows.push(schedRow('星期', wrap));
    rows.push(schedRow('时间', schedTime(plan.at, (v) => set({ at: v || '09:00' }))));
  } else if (plan.type === 'monthly') {
    const opts: [string | number, string][] = [];
    for (let d = 1; d <= 31; d++) opts.push([d, d + ' 号']);
    opts.push(['last', '最后一天']);
    rows.push(schedRow('日期', schedSelect(opts, plan.day, (v) => set({ day: v === 'last' ? 'last' : Number(v) }))));
    rows.push(schedRow('时间', schedTime(plan.at, (v) => set({ at: v || '09:00' }))));
  } else if (plan.type === 'window') {
    const b = plan.between || ['09:00', '18:00'];
    rows.push(schedRow('周期',
      schedSelect([['day', '每天'], ['week', '每周']], plan.every, (v) => set({ every: v as 'day' | 'week' }))));
    rows.push(schedRow('窗口',
      schedTime(b[0], (v) => set({ between: [v || '09:00', b[1]] })),
      el('span', 'muted', '到'),
      schedTime(b[1], (v) => set({ between: [b[0], v || '18:00'] }))));
    rows.push(schedRow('次数', schedNumber(plan.count, 1, (v) => set({ count: v }))));
  } else if (plan.type === 'once') {
    const i = el('input', 'modal-input');
    i.type = 'datetime-local';
    i.value = String(plan.at || '').slice(0, 16);
    i.addEventListener('change', () => set({ at: i.value }));
    rows.push(schedRow('时刻', i));
  } else {
    // 表达式：多行文本框 + 识别状态；未识别**不阻断保存**
    const pe = plan as SchedExpr;
    const ta = el('textarea', 'modal-input mono');
    ta.rows = 2;
    ta.value = pe.expr || '';
    ta.placeholder = '0 9 * * * ／ 30 8 * * 1,3,5 ／ @every 3d ／ @daily';
    let exprTimer = 0;
    ta.addEventListener('input', () => {
      pe.expr = ta.value;
      clearTimeout(exprTimer);
      exprTimer = window.setTimeout(refreshSchedDerived, 200);
    });
    ta.addEventListener('blur', () => { clearTimeout(exprTimer); refreshSchedDerived(); });
    rows.push(schedRow('表达式', ta));
    const st = el('p', 'hint sched-expr-state') as HTMLElement & { __plan?: Sched };
    st.__plan = plan;
    rows.push(st);
  }
  return rows;
}

/** 抖动 / 随机选择。多计划里每条都要能看见，所以不折叠。 */
function planAdvancedRows(plan: Sched, refresh: () => void): HTMLElement[] {
  const rows = [];
  if (plan.type !== 'window') {
    const kOf = (u: 'm' | 's' | 'h'): number => ({ m: 60e3, s: 1000, h: 3600e3 }[u]);
    let jMs = PanelSchedule.parseDur(plan.jitter) || 600e3;
    let unit: 's' | 'm' | 'h' = jMs % 3600e3 === 0 ? 'h' : jMs % 60e3 === 0 ? 'm' : 's';

    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!plan.jitter;
    const lab = el('label', 'field-inline');
    lab.append(cb, el('span', '', '抖动（±）'));
    rows.push(lab);

    // 幅度行一直建好，靠 hidden 显隐 —— 重画会丢焦点，也会把折叠状态弄乱
    const num = el('input', 'modal-input');
    num.type = 'number';
    num.min = '1';
    num.value = String(Math.max(1, Math.round(jMs / kOf(unit))));
    // 数字改了就立刻更新（input 事件）：等 change（失焦/回车）才动，用户会以为「改不动」
    const applyJitter = () => {
      const n = Number(num.value);
      if (!Number.isFinite(n) || n < 1) return; // 打字中间态（空 / 0）先别改
      jMs = n * kOf(unit);
      // 用**当前单位**写回去，不要归一：选了「60 分钟」就写 60m，
      // 归一成 1h 会让「幅度 60 分钟」和句子「± 1h」对不上。
      plan.jitter = n + unit;
      refresh();
    };
    num.addEventListener('input', applyJitter);
    num.addEventListener('change', applyJitter);
    const unitSel = schedSelect([['m', '分钟'], ['s', '秒'], ['h', '小时']], unit, (u) => {
      unit = u as 's' | 'm' | 'h';
      const uu = u as 's' | 'm' | 'h';
      const n = Math.max(1, Math.round(jMs / kOf(uu)));
      num.value = String(n);
      jMs = n * kOf(uu);
      plan.jitter = n + u;
      refresh();
    });
    const mag = schedRow('幅度', num, unitSel);
    mag.classList.add('sched-narrow');
    mag.classList.toggle('hidden', !cb.checked);
    rows.push(mag);

    cb.addEventListener('change', () => {
      plan.jitter = cb.checked ? (PanelSchedule.durToStr(jMs) || '10m') : null;
      mag.classList.toggle('hidden', !cb.checked);
      refresh();
    });
  }
  if (plan.type === 'weekly' || plan.type === 'monthly') {
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !!plan.randomPick;
    cb.addEventListener('change', () => { plan.randomPick = cb.checked; refresh(); });
    const lab = el('label', 'field-inline');
    lab.append(cb, el('span', '', plan.type === 'weekly' ? '每周从所选星期里随机挑一天' : '每月随机挑一天'));
    rows.push(lab);
  }
  if (plan.type === 'window') rows.push(el('p', 'hint', '窗口内随机本身就是随机，不再叠加抖动。'));
  if (plan.type === 'expr') rows.push(el('p', 'hint', '表达式原样执行，一个字都不改；抖动是单独的修饰符。'));
  return rows;
}

/** 多计划：可增删的列表，触发时刻取各条的并集。 */
function renderMultiEditor(box: HTMLElement): void {
  const j = schedJson as SchedMulti | null;
  if (!j) return;
  if (!Array.isArray(j.items)) j.items = [];
  // 收成非空局部：后面每处都 `j.items` 会让 TS 反复提醒「可能是 undefined」
  const items: Sched[] = j.items;

  items.forEach((it, i) => {
    const block = el('div', 'sched-item');
    const head = el('div', 'sched-item-head');
    head.append(el('span', 'muted', '第 ' + (i + 1) + ' 条'));
    head.append(schedSelect(schedSubTypes(), it.type, (v) => {
      const fresh = schedDefault(v);
      fresh.timezone = it.timezone || j.timezone;
      items[i] = fresh;
      renderScheduleForm();
    }));
    const del = el('button', 'btn btn-sm', '删除');
    del.type = 'button';
    del.title = '删掉这一条';
    del.addEventListener('click', () => { items.splice(i, 1); renderScheduleForm(); });
    head.append(del);
    block.append(head);

    const set = (patch: Partial<Sched>) => { Object.assign(items[i], patch); refreshSchedDerived(); };
    for (const r of planRows(items[i], set, renderScheduleForm)) block.append(r);
    for (const r of planAdvancedRows(items[i], refreshSchedDerived)) block.append(r);
    box.append(block);
  });

  const add = el('button', 'btn btn-sm', '＋ 添加一条计划');
  add.type = 'button';
  add.addEventListener('click', () => {
    const fresh = schedDefault('daily');
    fresh.timezone = j.timezone;
    items.push(fresh);
    renderScheduleForm();
  });
  box.append(add);
}

function renderScheduleForm() {
  // 每次改一个控件都重建整张表单：先把还开着的下拉收起来，否则它的菜单会变成 body 上的孤儿
  closeOpenDropdown();
  const box = $('sched-form');
  clear(box);
  const j = schedJson;
  if (!j) return;

  // 顶层：频率类型（唯一的必选项）
  box.append(schedRow('执行频率',
    schedSelect(schedTypes(), j.type, (v) => {
      // 从单条切到「多计划」时，把当前这条直接变成第 1 条 —— 不让人重填一遍
      if (v === 'multi' && j.type !== 'multi') {
        schedJson = { type: 'multi', timezone: j.timezone, items: [Object.assign({}, j)] };
      } else {
        schedJson = schedDefault(v);
      }
      renderScheduleForm();
    })));

  if (j.type === 'multi') {
    renderMultiEditor(box);
  } else {
    const set = (patch: Partial<Sched>): void => {
      Object.assign(schedJson as Sched, patch);
      refreshSchedDerived();
    };
    for (const r of planRows(j, set, renderScheduleForm)) box.append(r);

    // 高级选项（折叠，默认收起）。展开状态记在 schedAdvOpen —— 重画时带过去，
    // 否则一勾选折叠就自己收起来。里面的控件不重画整表，只更新派生区。
    const adv = el('details', 'sched-adv') as HTMLDetailsElement;
    adv.open = schedAdvOpen;
    adv.addEventListener('toggle', () => { schedAdvOpen = adv.open; });
    adv.append(el('summary', '', '高级选项'));
    const body = el('div');
    for (const r of planAdvancedRows(j, refreshSchedDerived)) body.append(r);
    adv.append(body);
    box.append(adv);
  }

  // 短句（只读渲染）
  const sent = el('p', 'sched-sentence');
  sent.id = 'sched-sentence';
  box.append(sent);

  // 预览（接下来 5 次）
  const pv = el('div', 'sched-preview');
  pv.id = 'sched-preview';
  box.append(pv);

  refreshSchedDerived();
}

/** 短句 + 预览 + 字段级提示：改一个控件就重画这三块。 */
function refreshSchedDerived() {
  const sent = $('sched-sentence');
  if (sent) sent.textContent = PanelSchedule.toSentence(schedJson);

  const box = $('sched-preview');
  if (box) {
    clear(box);
    const tid = scheduleTarget ? scheduleTarget.plugin + '/' + scheduleTarget.name : 'preview';
    const r = PanelSchedule.nextRuns(schedJson, 5, { taskId: tid });
    box.append(el('p', 'muted', '接下来 5 次执行'));
    if (r.ok) {
      const ul = el('ol', 'sched-runs');
      for (const ms of r.runs) {
        const li = el('li', '', new Date(ms).toLocaleString('zh-CN', { hour12: false }));
        ul.append(li);
      }
      box.append(ul);
      if (r.jitterNote) box.append(el('p', 'hint', r.jitterNote));
    } else {
      box.append(el('p', 'hint', r.reason || '无法预览'));
    }
  }

  // 表达式模式：识别状态（多计划里可能有好几条表达式）
  for (const st of document.querySelectorAll<HTMLElement & { __plan?: Sched }>('.sched-expr-state')) {
    const plan = st.__plan;
    if (!plan) continue;
    const ok = PanelSchedule.parseCron((plan as SchedExpr).expr);
    st.textContent = ok ? '已识别' : '未识别（将原样交给调度器，不阻断保存）';
    st.classList.toggle('err-text', !ok);
  }

  // 字段级提示
  const hint = $('task-action-hint');
  if (hint) {
    const vs = PanelSchedule.validate(schedJson);
    const bad = vs.filter((v) => v.level === 'error');
    const warn = vs.filter((v) => v.level === 'warn');
    if (bad.length) {
      hint.textContent = bad.map((v) => v.message).join('；');
      hint.classList.add('err-text');
    } else if (warn.length) {
      hint.textContent = warn.map((v) => v.message).join('；');
      hint.classList.remove('err-text');
    } else {
      hint.textContent = '只换计划，运行历史和暂停状态都保留。';
      hint.classList.remove('err-text');
    }
  }
}

/** 保存：把 JSON 落成调度表达式。对不上就明说，绝不塞一个近似值。 */
async function submitTaskSchedule(): Promise<void> {
  const cur = schedJson;
  if (!cur) return;
  // 脚本允许清空表达式 = 改回手动（插件的空表达式仍然按错误处理）。
  if (scheduleTarget?.script && cur.type === 'expr' && !String((cur as SchedExpr).expr || '').trim()) {
    await saveTaskSchedule('');
    return;
  }
  const vs = PanelSchedule.validate(cur).filter((v) => v.level === 'error');
  if (vs.length) { refreshSchedDerived(); return; }
  const tid = scheduleTarget ? scheduleTarget.plugin + '/' + scheduleTarget.name : 'preview';
  const pv = PanelSchedule.nextRuns(cur, 5, { taskId: tid });
  if (!pv.ok && cur.type !== 'expr') {
    const hint = $('task-action-hint');
    hint.textContent = pv.reason || '该规则不会触发，请检查';
    hint.classList.add('err-text');
    return;
  }
  // 落库：表达式原样交出去；结构化计划存成 `json:{...}` —— 调度器认得，
  // 而且**和预览同一份数据**，所以「接下来 5 次」就是实际会跑的时刻。
  const expr = cur.type === 'expr' && !cur.jitter
    ? String((cur as SchedExpr).expr || '').trim()
    : 'json:' + JSON.stringify(cur);
  await saveTaskSchedule(expr);
}

/** 计划的一句话标签（中文、短）：只给提示条用；页面上的短句仍走 PanelSchedule.toSentence。 */
function planShortLabel(plan: Sched): string {
  const j = plan || schedJson;
  if (!j) return '';
  const day = (d: SchedDay): string => (PanelSchedule.DAY_LABEL && PanelSchedule.DAY_LABEL[d]) || d;
  const unit = (u: SchedUnit | undefined): string => (u && PanelSchedule.UNIT_LABEL[u]) || u || '';
  const tail = j.jitter ? ' ±' + j.jitter : '';
  switch (j.type) {
    case 'daily': return '每天 ' + (j.at || '') + tail;
    case 'weekly': return '每周 ' + (j.days || []).map(day).join('') + ' ' + (j.at || '');
    case 'interval': return '每 ' + j.every + ' ' + unit(j.unit) + tail;
    case 'monthly': return '每月 ' + (j.day === 'last' ? '最后一天' : j.day + ' 号') + ' ' + (j.at || '');
    case 'once': return '一次 ' + (j.at || '');
    case 'multi': return (j.items || []).length + ' 条计划';
    case 'expr': return String(j.expr || '').slice(0, 14);
    default: return '';
  }
}

async function saveTaskSchedule(expr: string): Promise<void> {
  if (!scheduleTarget) return;
  const target = scheduleTarget;
  const btn = $('task-action-save') as HTMLButtonElement;
  btn.disabled = true;
  try {
    // 脚本：计划和预算一起 PATCH，不碰源码（二进制脚本也能改计划）。
    if (target.script) {
      const b = budgetFromForm(target);
      if (b.bad) {
        const hint = $('task-action-hint');
        hint.textContent = '单次预算要在 1–' + Math.round((state.stats && state.stats.max_budget_ms || 5400000) / 1000) + ' 秒之间';
        hint.classList.add('err-text');
        return;
      }
      const body: Record<string, unknown> = { cron: expr };
      if (b.changed) body.budget_ms = b.ms;
      await api('/api/scripts/' + encodeURIComponent(target.script.name), {
        method: 'PATCH',
        body,
      });
      closeTaskPanel();
      const shown = expr && schedJson ? planShortLabel(schedJson) : '手动';
      notify('计划已改成「' + shown + '」', 'ok');
      await refresh();
      return;
    }
    // 预算先算：它要是填坏了，计划也别存一半（两个请求、一次点击，要么都成要么都别动）
    const budget = budgetFromForm(target);
    if (budget.bad) {
      const hint = $('task-action-hint');
      hint.textContent = '单次预算要在 1–' + Math.round((state.stats && state.stats.max_budget_ms || 5400000) / 1000) + ' 秒之间';
      hint.classList.add('err-text');
      return;
    }
    await api(taskPath(target, 'schedule'), { method: 'POST', body: { expr } });
    // expr === null 是「恢复插件建议」：计划和预算一起回退（按钮文案也是这么写的）
    if (expr === null) {
      if (target.budget_override != null) {
        await api(taskPath(target, 'budget'), { method: 'POST', body: { budget_ms: null } });
      }
    } else if (budget.changed) {
      await api(taskPath(target, 'budget'), { method: 'POST', body: { budget_ms: budget.ms } });
    }
    closeTaskPanel();
    // 提示语要短：结构化计划存的是 `json:{...}`，而 toSentence 是英文短句
    // （"every day at 09:00"）—— 拼进「计划已改成「…」」就超过 20 字，被当成「长提示」
    // 钉到右上角，用户还得手动关掉它。这里给一句中文、能装进 20 字的标签。
    const shown = expr !== null && schedJson ? planShortLabel(schedJson) : cronLabel(expr);
    notify(
      expr === null
        ? (target.budget_override != null ? '已恢复插件注册的计划和预算' : '已恢复插件注册的计划')
        : '计划已改成「' + shown + '」',
      'ok',
    );
    await refresh();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    const hint = $('task-action-hint');
    hint.textContent = e instanceof Error ? e.message : '保存失败';
    hint.classList.add('err-text');
  } finally {
    btn.disabled = false;
  }
}

/** 把一条脚本记录投影成任务行：任务页与插件任务同表展示。 */
function scriptAsTask(s: ScriptRow): TaskRow {
  const name = s.task || s.name;
  return {
    plugin: '@script',
    name,
    cron: s.cron || '',
    cron_override: null,
    cron_base: '',
    suggest_budget_ms: 0,
    budget_override: null,
    pending_adopt: false,
    summary: s.name !== name ? s.name : null,
    blockers: [],
    lead_ms: 0,
    params: null,
    manual: !s.cron,
    budget_ms: s.budget_ms || 0,
    enabled: !!s.enabled,
    deleted: false,
    next_at: s.next_at || 0,
    tripped: false,
    trips: 0,
    in_flight: false,
    run_started: null,
    runs: 0,
    runs_total: s.runs_total || 0,
    last_run: s.last_run ?? null,
    last_error: null,
    script: s,
  };
}

function scriptPill(s: ScriptRow): HTMLElement | null {
  if (s.exists === false) return pill('pill-err', '文件缺失');
  // 手动脚本的「计划」列已经写了「手动」，状态列只留上次结果，不重复同一个词。
  if (!s.cron) return null;
  return s.enabled ? pill('pill-ok', '定时中') : pill('pill-warn', '已暂停');
}

function renderScriptTaskRow(body: HTMLElement, t: TaskRow): void {
  const s = t.script!;
  const tr = el('tr');
  tr.append(td('插件', 'dim', '脚本'));
  const nameCell = td('任务', 'strong', t.name);
  if (t.summary) nameCell.append(el('div', 'mini-sub mono', t.summary));
  tr.append(nameCell);
  tr.append(td('计划', 'mono', t.cron ? cronLabel(t.cron) : '手动'));
  tr.append(td('预算', 'num', humanMs(t.budget_ms)));
  const dead = !t.enabled || !t.cron;
  tr.append(td('下次运行', 'mono dim', t.manual ? '手动' : (dead ? '—' : fmtDateTime(t.next_at))));
  tr.append(td('跑过', 'num', String(t.runs_total)));
  const st = td('状态');
  const head = scriptPill(s);
  if (head) st.append(head);
  if (s.last_run) {
    st.append(el('div', 'mini-sub' + (s.last_status === 'error' ? ' err-text' : ''),
      (s.last_status === 'error' ? '上次失败 ' : '上次成功 ') + relTime(s.last_run)));
  } else if (!head) {
    st.append(el('div', 'mini-sub', '还没跑过'));
  }
  tr.append(st);
  const cell = el('td', 'right');
  const wrap = el('div', 'actions');
  const mk = (label: string, fn: () => void, title?: string): HTMLButtonElement => {
    const b = el('button', 'btn btn-sm', label);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
    wrap.append(b);
    return b;
  };
  mk('运行', () => runScriptTask(s), '立刻跑一次');
  const more = mk('⋯', () => openTaskPanel(t), '计划 / 暂停 / 编辑源码 / 删除…');
  more.setAttribute('aria-haspopup', 'dialog');
  more.setAttribute('aria-label', '更多操作');
  cell.append(wrap);
  tr.append(cell);
  tr.addEventListener('click', (ev) => {
    if (ev.target instanceof Element && ev.target.closest('button')) return;
    openScript(s.name);
  });
  body.append(tr);
}

async function runScriptTask(s: ScriptRow): Promise<void> {
  try {
    const d = await api('/api/scripts/' + encodeURIComponent(s.name) + '/run', { method: 'POST' });
    notify('已触发 ' + (s.task || s.name) + '（run #' + d.run_id + '）', 'ok');
    await refresh();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    notify(e instanceof Error ? e.message : '执行失败', 'err');
  }
}

function renderTasks() {
  const body = $('tasks-body');
  const q = state.q.tasks;
  // 插件任务与脚本合成一张表：脚本行用 `script` 字段标记，渲染时分支。
  const all = (state.tasks as TaskRow[]).concat((state.scripts || []).map(scriptAsTask));
  // 同上：数据没变的那几轮不该重建任务表（每轮 ~8 行 × 十几个节点）。
  // pending 也要进变更键：插件忙的时候任务行本身没变，变的只是「排队」那一行。
  // state.disabled 也在键里：插件停用/启用会改任务行的状态药丸与「下次运行」
  if (sameAsLast('tasks', [all, state.pending, state.showDeleted, state.showManual, state.taskSource, q, state.fp.tasks, state.sort.tasks, state.disabled])) return;
  // 弹窗开着的任务没了（插件重载后不再注册 / 换名）：弹窗跟着关 ——
  // 留着它就是在对一条不存在的任务说「保存」。
  const cur = taskActionTarget;
  if (cur && !all.some((x) => x.plugin === cur.plugin && x.name === cur.name && !!x.script === !!cur.script)) {
    closeTaskPanel();
  }
  // 已删除的任务默认不出现：它们还在库里（墓碑），只是不调度。
  // 手动任务（没有计划）默认也不列：任务页只留会自己跑的那些，
  // 免得一排「手动 / 3 分 0 秒」把真正的计划任务淹掉；右上角可切换显示。
  // 一次性调用造出来的临时任务不进主表：它们只活一次运行的时间，
  // 混进来会让人以为插件注册了一堆怪名字的任务。排队的条目单独列在表尾。
  const visible = all.filter(
    (t) => (state.showDeleted || !t.deleted)
      && (state.showManual || !t.manual)
      && (state.taskSource === 'all'
        || (state.taskSource === 'script' ? !!t.script : !t.script)),
  );
  const pending = state.pending || [];
  const deletedCount = all.filter((t) => t.deleted).length;
  const manualCount = all.filter((t) => !t.deleted && t.manual).length;
  const rows = sortBy(
    visible
      .filter((t) => !state.fp.tasks || t.plugin === state.fp.tasks)
      .filter((t) => matches(pluginLabel(t.plugin), q) || matches(t.plugin, q)
        || matches(t.name, q) || matches(t.cron, q) || matches(t.script?.name || '', q)),
    state.sort.tasks,
    // runs 用历史累计排（列里显示的就是它），status 的优先级照旧
    // next_at：手动/停用的任务**没有下次运行**（列里显示 手动/—），排序时置空
    // 让它们恒排最后 —— 手动任务的 next_at 是调度器的远期占位（FALLBACK_DAYS），
    // 不置空的话按「下次运行」排序它们永远顶在最前（2026-12-13 用户截图）
    {
      status: (t) => (t.deleted ? 3 : t.tripped ? 2 : !t.enabled ? 1 : 0),
      runs: (t) => runTotal(t),
      next_at: (t) => (t.manual || !t.enabled || (state.disabled || []).includes(t.plugin) ? null : t.next_at),
    },
  );
  $('tasks-count').textContent = pending.length
    ? visible.length + ' · ' + pending.length + ' 排队'
    : String(visible.length);
  const toggle = $('tasks-show-deleted');
  if (toggle) {
    toggle.setAttribute('aria-pressed', state.showDeleted ? 'true' : 'false');
    toggle.textContent = state.showDeleted
      ? '隐藏已删除' + (deletedCount ? '（' + deletedCount + '）' : '')
      : '显示已删除' + (deletedCount ? '（' + deletedCount + '）' : '');
  }
  const manualToggle = $('tasks-show-manual');
  if (manualToggle) {
    manualToggle.setAttribute('aria-pressed', state.showManual ? 'true' : 'false');
    manualToggle.textContent = state.showManual
      ? '隐藏手动任务' + (manualCount ? '（' + manualCount + '）' : '')
      : '显示手动任务' + (manualCount ? '（' + manualCount + '）' : '');
  }
  clear(body);
  if (!all.length && !pending.length) {
    body.append(rowMessage('还没有定时任务或脚本', 8,
      '插件里调 host.register_cron，或在「脚本」页放一个脚本，就会出现在这里'));
    return;
  }
  if (!rows.length && !pending.length) {
    if (!state.showManual && manualCount > 0) {
      body.append(rowMessage('手动任务已隐藏', 8, '点右上角「显示手动任务」查看（共 ' + manualCount + ' 条）'));
    } else {
      body.append(rowMessage('没有匹配的任务', 8));
    }
    return;
  }
  for (const t of rows) {
    // 脚本行：插件任务那套建议/熔断/加载状态都不适用，走单独一列渲染。
    if (t.script) { renderScriptTaskRow(body, t); continue; }
    const tr = el('tr');
    const pluginCell = td('插件', 'dim', t.plugin);
    // 「插件还没装进内存」是插件级状态，不是任务结论：
    // 挂在插件名下面（同 set_job_summary 的 mini-sub），状态列就只剩一个药丸了。
    if (t.lazy && !t.deleted) {
      const lz = el('div', 'mini-sub', '未装载');
      lz.title = '插件还没装进内存。点「执行」会先自动装回来再跑；到点前 3 分钟也会自动装。';
      pluginCell.append(lz);
    }
    tr.append(pluginCell);
    const nameCell = td('任务', 'strong', t.name);
    // 插件自己写的一行摘要（set_job_summary）：放在任务名下面，不占新列。
    if (t.summary) nameCell.append(el('div', 'mini-sub', t.summary));
    tr.append(nameCell);
    const cronCell = td('计划', 'mono', t.pending_adopt ? '（待采纳）' : cronLabel(t.cron));
    // cron 是面板的，插件只给建议。两者不一样时说清楚，并给「采纳」的出口。
    // cron 归面板，插件只给建议。两者不一样时**把建议写出来**，
    // 光挂一个 tooltip 等于没提示（截图里看到的就是这样）。
    if (t.cron_base && t.cron_base !== t.cron && !t.pending_adopt) {
      cronCell.append(el('div', 'mini-sub', '插件建议 ' + t.cron_base));
      if (t.cron_override) cronCell.append(el('span', 'mini-sub', '已改'));
      cronCell.title = '插件建议 ' + t.cron_base + '；当前按 ' + t.cron + ' 跑。重载不会自动采纳。';
    }
    if (t.suggest_budget_ms && t.suggest_budget_ms !== t.budget_ms) {
      cronCell.title = (cronCell.title ? cronCell.title + '；' : '') +
        '插件建议预算 ' + humanMs(t.suggest_budget_ms) + '，当前 ' + humanMs(t.budget_ms);
    }
    tr.append(cronCell);
    tr.append(td('预算', 'num', humanMs(t.budget_ms)));
    // 暂停/插件停用的任务不显示「下次运行」：一个时间挂在旁边会让人以为它还要跑
    //（停用插件的那行过去 next_at，读起来就是「那天该跑而没跑」）。
    const dead = !t.enabled || (state.disabled || []).includes(t.plugin);
    tr.append(td('下次运行', 'mono dim', t.manual ? '手动' : (dead ? '—' : fmtDateTime(t.next_at))));
    // 「跑过」= 历史累计（runs 表），不是 TaskView.runs 那个本进程计数（重启归零）。
    // 本次启动跑过几次放小字里 —— 两个数都有人问，但主数字该是历史。
    // 只显示历史数字：「本次启动以来」放 title 和详情页（多一行小字会让每行 +8px，
    // 而这个数只在「刚重启」时才和表格里的 0 有关）。
    const runsCell = td('跑过', 'num', String(runTotal(t)));
    runsCell.title = '历史累计 ' + runTotal(t) + ' 次（在「运行记录」里可查）；本次启动以来 ' + (t.runs || 0) + ' 次';
    tr.append(runsCell);
    const st = td('状态');
    // 药丸进一个显式的栈：以前两个药丸是 td 里的行内兄弟，
    // 列一窄就换行，中间那 1~2px 是行盒剩的，不是设计值 —— 看起来像两格数据黏在一起。
    const stack = el('div', 'pill-stack');
    const head = taskPill(t);
    stack.append(head);
    // 「已跑 12:30 / 预算 20:00」：长任务最想知道的就是「还要多久」。
    // run_started 由 /api/state 带出来，跟着轮询自己走。
    if (t.in_flight && t.run_started) {
      st.append(el('div', 'mini-sub', '已跑 ' + elapsedLabel(Date.now() - t.run_started) +
        ' / 预算 ' + humanMs(t.budget_ms)));
    }
    if (t.deleted) {
      // 状态列只给一个结论：以前这里是「已启用」+「已删除」两个药丸并排，
      // 字面上自相矛盾。现在 taskPill 直接回「已删除」，说明放 tooltip 里。
      head.title = '用户删的（插件重新注册也不会复活）。恢复后会从当前时间重算下一拍。';
    }
    // blockers：插件说「现在还不能跑」的原因（只挡定时触发，手动跑照旧）。
    if (t.blockers && t.blockers.length) {
      const b = pill('pill-warn', '未就绪 ' + t.blockers.length);
      b.title = t.blockers.join('；');
      stack.append(b);
    }
    st.append(stack);
    if (t.last_error) st.append(el('div', 'mini-sub err-text', t.last_error));
    tr.append(st);
    // 动作列：只给「执行 + ⋯」。其余动作按语义进弹窗的三个页签 ——
    // 这里不再按条件 push 一串按钮，行高和右边缘才稳得住。
    tr.append(taskRowActions(t));
    body.append(tr);
  }
  // 排队中的运行：插件忙，这些在等执行位。它们不是任务行，
  // 所以排在同一张表的末尾、状态写「排队 第 N 位」——用户点完「执行」要看得见它。
  for (const q of pending) {
    const tr = el('tr', 'is-pending');
    tr.append(td('插件', 'dim', q.plugin));
    const nm = td('任务', 'strong', q.name);
    nm.append(el('div', 'mini-sub', q.source === 'once' ? '插件生成的一次性调用' : '手动执行，等执行位'));
    tr.append(nm);
    tr.append(td('计划', 'mono dim', '—'));
    tr.append(td('预算', 'num', '—'));
    tr.append(td('下次运行', 'mono dim', '排队中'));
    tr.append(td('跑过', 'num', '—'));
    const st = td('状态');
    const p2 = pill('pill-warn', '排队 第 ' + q.position + ' 位');
    p2.title = '已等 ' + elapsedLabel(q.waited_ms ?? 0) + '；插件同一时刻只跑一条，前面那条收尾它就开跑';
    st.append(p2);
    tr.append(st);
    tr.append(actionsCell([]));
    body.append(tr);
  }
  sortHeaders('tasks');
}

/** 秒表文案：mm:ss（超过一小时给 h:mm:ss）。 */
function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const two = (n: number): string => String(n).padStart(2, '0');
  return h ? h + ':' + two(m) + ':' + two(sec) : two(m) + ':' + two(sec);
}

/**
 * 跑一次任务：插件忙的时候**排队**，不再报错。
 *
 * 以前这里只发一个 POST 然后弹「已派发」——插件忙的时候其实是 409，
 * 用户点完只看到一行红字，事情没发生。现在服务端回 {queued:true, position}，
 * 就把「排在第几位」说出来。
 */
async function runTask(t: TaskRow): Promise<void> {
  try {
    const d = await api(taskPath(t, 'run'), { method: 'POST' });
    if (d && d.queued) {
      notify('插件正在跑别的任务，这一次排在第 ' + d.position + ' 位', 'ok');
    } else {
      notify('已派发 ' + t.plugin + '/' + t.name, 'ok');
    }
    await refresh();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    notify(e instanceof Error ? e.message : '执行失败', 'err');
  }
}

/**
 * 删任务。
 *
 * 为什么不直接 DELETE 完事：插件下次注册还会带上这条，抹了库就会「复活」。
 * 服务端打墓碑（deleted_at），这里只需要说清「删了还能恢复」。
 */
async function deleteTask(t: TaskRow): Promise<void> {
  if (!(await askConfirm('删掉任务 ' + t.plugin + '/' + t.name + '？\n它不会再自动跑；插件重新加载也不会把它带回来。\n运行记录和日志都留着，任务页「显示已删除」里可以恢复。', '删除'))) return;
  try {
    await api('/api/tasks/' + encodeURIComponent(t.plugin) + '/' + encodeURIComponent(t.name), { method: 'DELETE' });
    notify('已删除 ' + t.name, 'ok');
    await refresh();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    notify(e instanceof Error ? e.message : '删除失败', 'err');
  }
}

function taskPath(t: TaskRow, verb?: string): string {
  return '/api/tasks/' + encodeURIComponent(t.plugin) + '/' + encodeURIComponent(t.name) + '/' + verb;
}

function renderRuns() {
  const body = $('runs-body');
  const q = state.q.runs;
  // 运行记录是最能暴露这个问题的页面：50 行 × ~20 节点，每 5s 重建一次，
  // 一页什么都不干也能把「DOM 节点」顶到六位数（用户 2026-11-14 的截图）。
  if (sameAsLast('runs', [state.runs, state.runsTotal, q, state.fp.runs, state.onlyFailed, state.sort.runs])) return;
  let rows = state.runs
    .filter((r) => !state.fp.runs || r.plugin === state.fp.runs)
    .filter((r) => matches(r.plugin, q) || matches(pluginLabel(r.plugin), q) || matches(r.task, q) || matches(r.error, q) || matches(r.status, q));
  // 「只看失败」不该把「被重载打断」算成失败（那是人的操作，不是插件的毛病）
  if (state.onlyFailed) rows = rows.filter((r) => r.status !== 'ok' && r.status !== 'cancelled');
  const total = typeof state.runsTotal === 'number' ? state.runsTotal : state.runs.length;
  $('runs-count').textContent = '已加载 ' + state.runs.length + ' / 共 ' + total;
  clear(body);
  // 「一条都没有」和「筛完一条都不剩」是两件事，别用同一句话。
  const narrowing = !!(state.q.runs || state.fp.runs || state.onlyFailed);
  if (!state.runs.length) {
    body.append(narrowing
      ? rowMessage('没有匹配的运行记录', 7, '换个词，或者清掉筛选')
      : rowMessage('还没有运行记录', 7, '任务的第一次执行会记在这里'));
    return;
  }
  if (!rows.length) { body.append(rowMessage('没有匹配的运行记录', 7, '换个词，或者清掉筛选')); return; }
  for (const r of rows) {
    const tr = el('tr', 'clickable');
    tr.append(td('#', 'num dim', String(r.id)));
    const plugCell = td('插件', 'dim');
    plugCell.append(el('span', '', pluginLabel(r.plugin)));
    // 运行时：同一条任务换个运行时跑出来差别很大，事后查问题第一眼要看这个。
    if (r.runtime) plugCell.append(el('div', 'mini-sub mono', r.runtime));
    tr.append(plugCell);
    tr.append(td('任务', 'strong', r.task));
    const started = td('开始', 'mono dim');
    started.append(markText(fmtLogTime(r.started_at), ''));
    started.dataset.tip = '开始于 ' + fmtDateTime(r.started_at);
    tr.append(started);
    tr.append(td('耗时', 'num', humanDur(r.ended_at ? r.ended_at - r.started_at : null)));
    const res = td('结果');
    res.append(runPill(r.status));
    if (r.error) res.append(el('div', 'mini-sub err-text', r.error));
    tr.append(res);
    tr.append(actionsCell([['日志', () => showRun(r.id)]]));
    tr.addEventListener('click', () => showRun(r.id));
    body.append(tr);
  }
  sortHeaders('runs');
  // 还有更老的就给一个「加载更多」。排序/搜索只作用在已加载的行上 ——
  // 这一点要写在按钮上，否则用户会以为「搜不到 = 没有」。
  if (state.runs.length < total) {
    const tr = el('tr');
    const cell = el('td');
    cell.colSpan = 7;
    cell.style.textAlign = 'center';
    const more = el('button', 'btn btn-sm', '加载更多（还有 ' + (total - state.runs.length) + ' 条）');
    more.type = 'button';
    more.addEventListener('click', (ev) => { ev.stopPropagation(); loadRuns(false); });
    cell.append(more);
    tr.append(cell);
    body.append(tr);
  }
}

function renderDashRuns() {
  const box = $('dash-runs');
  if (sameAsLast('dash-runs', state.dashRuns)) return;
  clear(box);
  if (!state.dashRuns.length) { emptyState(box, '还没有运行记录'); return; }
  const list = el('div', 'mini');
  for (const r of state.dashRuns) {
    const row = el('div', 'mini-row');
    const main = el('div', 'mini-main');
    const title = el('div', 'mini-title');
    title.append(el('span', '', pluginLabel(r.plugin) + ' / ' + r.task), runPill(r.status));
    main.append(title);
    if (r.error) main.append(el('div', 'mini-sub err-text', r.error));
    const right = el('div', 'mini-right');
    right.append(el('div', '', humanDur(r.ended_at ? r.ended_at - r.started_at : null)));
    right.append(el('div', '', relTime(r.started_at)));
    row.append(main, right);
    list.append(row);
  }
  box.append(list);
}

function renderDashLogs() {
  const box = $('dash-logs');
  if (sameAsLast('dash-logs', state.dashLogs)) return;
  clear(box);
  if (!state.dashLogs.length) { emptyState(box, '还没有日志'); return; }
  const list = el('div', 'mini');
  for (const l of state.dashLogs) {
    const row = el('div', 'mini-row');
    const main = el('div', 'mini-main');
    const title = el('div', 'mini-title');
    title.append(el('span', 'level level-' + (l.level || 'info'), l.level || 'info'));
    title.append(el('span', 'dim', pluginLabel(l.plugin ?? '')));
    main.append(title, el('div', 'mini-sub', l.message));
    row.append(main, el('div', 'mini-right', relTime(l.ts)));
    list.append(row);
  }
  box.append(list);
}
