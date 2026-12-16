// 面板控制台 · 其余：推送/渠道编辑、全局设置、检查更新、通知、备份、插件界面、文件管理、
// 视图切换与 main()。main() 必须是最后被调用的（它绑事件、起轮询）。
// ---------------------------------------------------------------- 渠道动作

async function notifySaveChannel(c: any, body: any) {
  try {
    if (c.id) {
      await api('/api/notify/channels/' + encodeURIComponent(c.id), {
        method: 'PATCH',
        body,
      });
      notify('渠道已保存', 'ok');
    } else {
      const d = await api('/api/notify/channels', { method: 'POST', body });
      const created = (d.channels || []).slice(-1)[0];
      NOTIFY.channel = created ? created.id : null;
      NOTIFY.draft = null;
      notify('渠道已添加', 'ok');
    }
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '保存失败', 'err');
  }
}

async function notifyTestChannel(c: any) {
  if (!c.id) {
    notify('先保存再试发', 'err');
    return;
  }
  try {
    // 后端只有 POST /api/notify/test（body.channel 指定单个渠道）；
    // 渠道级没有独立路由，以前调 /channels/{id}/test 会被面板自己回 404。
    const d = await api('/api/notify/test', {
      method: 'POST',
      body: { channel: c.id },
    });
    const one = (d.results && d.results[0]) || {};
    notify(one.ok ? '试发成功' : '试发失败：' + (one.error || '未知原因'), one.ok ? 'ok' : 'err');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '试发失败', 'err');
  }
}

async function notifyDuplicateChannel(c: any) {
  if (!c.id) return;
  try {
    const d = await api('/api/notify/channels/' + encodeURIComponent(c.id) + '/duplicate', {
      method: 'POST',
      body: {},
    });
    NOTIFY.channel = d.id;
    notify('已复制为 ' + d.id + '，密钥一起带过来了 —— 改它的地址/密钥就得到另一条同类型渠道', 'ok');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '复制失败', 'err');
  }
}

async function notifyDeleteChannel(c: any) {
  if (!c.id) return;
  if (!(await askConfirm('删除渠道「' + (c.name || c.id) + '」？被推送引用着的话会拒绝删除。', '删除'))) return;
  try {
    await api('/api/notify/channels/' + encodeURIComponent(c.id), { method: 'DELETE' });
    NOTIFY.channel = null;
    notify('渠道已删除', 'ok');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '删除失败', 'err');
  }
}

// ---------------------------------------------------------------- 全局设置

function renderNotifySettings(box: any) {
  const d = NOTIFY.data;
  if (!d) return;
  const g = notifyGroup('全局设置');
  const grid = el('div', 'chan-grid');
  const lvl = notifySelect(
    [
      ['info', 'info 及以上'],
      ['warn', 'warn 及以上（默认）'],
      ['error', '只收 error'],
    ],
    d.min_level || 'warn',
  );
  grid.append(notifyLine('等级门槛', lvl, '低于它的不进任何外部渠道（面板铃铛照旧记）'));
  const mute = notifyInput((d.mute || []).join(','), '插件或 插件/任务，逗号分隔');
  grid.append(notifyLine('静音', mute, '这些来源不往外部渠道发'));
  const quiet = notifyInput(d.quiet_hours || '', '23:00-07:00（空 = 不静默）');
  grid.append(notifyLine('静默时段', quiet, '静默期不是丢弃：推到静默结束再发'));
  const dedupe = notifyInput(Math.round((d.dedupe_secs || 600) / 60), '分钟', 'number');
  grid.append(notifyLine('去重窗口', dedupe, '同一推送 + 同一标题在窗口内只发一条，重复的累加次数'));
  g.append(grid);
  box.append(g);
  const save = notifyBtn('保存全局设置', 'btn-primary', async () => {
    try {
      await api('/api/notify/settings', {
        method: 'PATCH',
        body: {
          min_level: lvl.value,
          mute: splitList(mute.value),
          quiet_hours: quiet.value.trim(),
          dedupe_secs: Math.max(0, Number(dedupe.value) || 0) * 60,
        },
      });
      notify('全局设置已保存', 'ok');
      await renderNotifyTab();
    } catch (e) {
      notify((e as Error).message || '保存失败', 'err');
    }
  });
  notifyFoot(box, [save]);
  box.append(
    el('p', 'chan-hint', '渠道与推送都存在 config.json 的 notify 段。要直接改 JSON 就点右上角「高级：编辑 JSON」。'),
  );
}

// ---------------------------------------------------------------- 新建 / JSON / 发件箱

function notifyAdd() {
  if (NOTIFY.seg === 'routes') {
    const chans = ((NOTIFY.data && NOTIFY.data.channels) || []).filter((c: any) => c.enabled);
    if (!chans.length) {
      notify('先添加一个渠道（推送要有投递端）', 'err');
      NOTIFY.seg = 'channels';
      NOTIFY.channel = null;
      NOTIFY.draft = { id: null, kind: 'wecom', enabled: true };
      renderNotifySide();
      renderNotifyMain();
      return;
    }
    NOTIFY.draft = {
      id: null,
      name: '新推送',
      channel: chans[0].id,
      enabled: true,
      events: [],
      include_plugins: [],
      exclude_plugins: [],
      min_level: '',
      quiet_hours: '',
      title_template: '',
      channel_ok: true,
      channel_enabled: true,
    };
    NOTIFY.route = null;
  } else {
    NOTIFY.draft = { id: null, kind: 'wecom', enabled: true };
    NOTIFY.channel = null;
  }
  renderNotifySide();
  renderNotifyMain();
}

async function notifyToggleJson() {
  NOTIFY.json = !NOTIFY.json;
  const box = $('notify-json-box');
  box.classList.toggle('hidden', !NOTIFY.json);
  $('notify-work').classList.toggle('hidden', NOTIFY.json);
  $('notify-json').textContent = NOTIFY.json ? '收起 JSON' : '高级：编辑 JSON';
  if (!NOTIFY.json) {
    renderNotifyTab();
    return;
  }
  clear(box);
  box.append(el('p', 'chan-hint', '整段 notify 配置。保存走 PUT /api/notify：写坏了报错且不落盘，旧配置继续生效。'));
  const ta = el('textarea', 'json-editor');
  const err = el('div', 'src-error hidden', '');
  try {
    const cfg = await api('/api/config');
    const raw = cfg.raw || cfg.text || '{}';
    const obj = JSON.parse(raw);
    ta.value = JSON.stringify(obj.notify || {}, null, 2);
  } catch (e) {
    ta.value = '{}';
  }
  box.append(ta);
  box.append(err);
  const check = notifyBtn('校验', '', () => {
    try {
      JSON.parse(ta.value);
      err.classList.add('hidden');
      notify('JSON 语法没问题（保存时还会做语义校验）', 'ok');
    } catch (e) {
      err.classList.remove('hidden');
      err.textContent = 'JSON 写坏了：' + (e as Error).message;
    }
  });
  const save = notifyBtn('保存', 'btn-primary', async () => {
    let obj;
    try {
      obj = JSON.parse(ta.value);
    } catch (e) {
      err.classList.remove('hidden');
      err.textContent = 'JSON 写坏了：' + (e as Error).message;
      return;
    }
    try {
      await api('/api/notify', { method: 'PUT', body: obj });
      err.classList.add('hidden');
      notify('通知配置已保存', 'ok');
      NOTIFY.json = false;
      $('notify-json-box').classList.add('hidden');
      $('notify-work').classList.remove('hidden');
      $('notify-json').textContent = '高级：编辑 JSON';
      await renderNotifyTab();
    } catch (e) {
      err.classList.remove('hidden');
      err.textContent = (e as Error).message || '保存失败';
    }
  });
  notifyFoot(box, [check, save]);
}

function renderNotifyOutbox() {
  const d = NOTIFY.data;
  const box = $('notify-outbox');
  if (!box || !d) return;
  clear(box);
  const rows = d.outbox || [];
  const st = { pending: 0, ok: 0, failed: 0 };
  for (const r of rows) {
    if (r.done === 1) st.ok += 1;
    else if (r.done === 2) st.failed += 1;
    else st.pending += 1;
  }
  $('notify-outbox-counts').textContent = '共 ' + rows.length + ' 条';
  if (!rows.length) {
    box.append(el('p', 'chan-hint', '还没有投递记录。点上面的「试发」就会有一条。'));
    return;
  }
  // 名字（表里只有 ch0 / ch0-default 这种内部 id）。
  // 发件箱存 id 是对的 —— 渠道能改名、规则能删，历史不该跟着变；显示时再查一次名字。
  const chById = new Map<string, any>((d.channels || []).map((c: any) => [c.id, c] as [string, any]));
  const rtById = new Map<string, any>((d.routes || []).map((r: any) => [r.id, r] as [string, any]));
  const wrap = el('div', 'table-wrap');
  const table = el('table', 'table');
  const thead = el('thead');
  const tr = el('tr');
  for (const h of ['时间', '推送', '渠道', '标题', '状态', '次数', '错误']) tr.append(el('th', '', h));
  thead.append(tr);
  table.append(thead);
  const tb = el('tbody');
  for (const r of rows) {
    const t = el('tr');
    t.append(el('td', '', new Date(r.ts).toLocaleString()));
    // 推送：写规则名；规则被删了才回落成 id，并明说「已删」（别让人以为是个正常 id）
    const rt = r.route ? rtById.get(r.route) : null;
    const pushCell = el('td', '', r.route ? (rt ? (rt.name || r.route) : r.route + '（规则已删）') : '—');
    if (r.route) pushCell.title = r.route;
    t.append(pushCell);
    // 渠道：名字 + 投递端类型（Server酱 / 企业微信 …）。用户问「这是啥渠道」，答案就在这一格。
    const ch = chById.get(r.channel);
    const chCell = el('td');
    chCell.append(el('span', '', ch ? (ch.name || r.channel) : r.channel + '（渠道已删）'));
    const kindLabel = NOTIFY_KINDS[r.kind] || r.kind || (ch && NOTIFY_KINDS[ch.kind]) || '';
    if (kindLabel) chCell.append(el('span', 'dim', ' · ' + kindLabel));
    chCell.title = r.channel;
    t.append(chCell);
    t.append(el('td', '', r.title + (r.repeat > 1 ? ' ×' + r.repeat : '')));
    const state = r.done === 1 ? '成功' : r.done === 2 ? '放弃' : '待发';
    const pill = el('span', 'pill ' + (r.done === 1 ? 'pill-ok' : r.done === 2 ? 'pill-err' : 'pill-warn'), state);
    const cell = el('td');
    cell.append(pill);
    t.append(cell);
    t.append(el('td', '', String(r.attempts)));
    t.append(el('td', '', r.last_error || ''));
    tb.append(t);
  }
  table.append(tb);
  wrap.append(table);
  box.append(wrap);
}

async function notifyTestAll() {
  try {
    const d = await api('/api/notify/test', { method: 'POST', body: {} });
    const ok = (d.results || []).filter((x: any) => x.ok).length;
    const bad = (d.results || []).length - ok;
    notify('试发：' + ok + ' 个成功' + (bad ? '，' + bad + ' 个失败' : ''), bad ? 'err' : 'ok');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '试发失败', 'err');
  }
}

function wireNotify() {
  for (const btn of document.querySelectorAll<HTMLElement>('#notify-seg .seg-item')) {
    btn.addEventListener('click', () => {
      NOTIFY.seg = btn.dataset.seg || 'routes';
      NOTIFY.draft = null;
      renderNotifySide();
      renderNotifyMain();
    });
  }
  const add = $('notify-add');
  if (add) add.addEventListener('click', () => notifyAdd());
  const all = $('notify-test-all');
  if (all) all.addEventListener('click', () => notifyTestAll());
  const json = $('notify-json');
  if (json) json.addEventListener('click', () => notifyToggleJson());
  const reload = $('notify-reload');
  if (reload) reload.addEventListener('click', () => renderNotifyTab());
  const retry = $('notify-retry');
  if (retry) {
    retry.addEventListener('click', async () => {
      try {
        const d = await api('/api/notify/outbox/retry', { method: 'POST', body: {} });
        notify('重试了 ' + (d.retried || 0) + ' 条', 'ok');
        await renderNotifyTab();
      } catch (e) {
        notify((e as Error).message || '重试失败', 'err');
      }
    });
  }
}

async function testNotify(id: any) {
  try {
    const r = await api('/api/notify/test', { method: 'POST', body: id ? { channel: id } : {} });
    const bad = (r.results || []).filter((x: any) => !x.ok);
    notify(bad.length ? (bad[0].channel + ' 失败：' + bad[0].error) : '试发成功', bad.length ? 'err' : 'ok');
  } catch (e) {
    notify((e as Error).message || '试发失败', 'err');
  }
  renderNotifyTab();
}

async function retryNotify() {
  try {
    const r = await api('/api/notify/outbox/retry', { method: 'POST', body: {} });
    notify(r.retried ? ('已打回 ' + r.retried + ' 条，等下一次扫描') : '没有要重试的', 'ok');
  } catch (e) {
    notify((e as Error).message || '重试失败', 'err');
  }
  renderNotifyTab();
}
/** 从 0.3.x 面板迁移：扫描 → 预览 → 一键。
 *
 * 判据都在后端（crate::migrate），这里只负责把三个数字摆出来让人看清再点。
 * 界面上**不猜路径**：扫描扫不到就让用户自己填，填错也是后端报错。
 */
function migrateBox() {
  const box = el('div', 'migrate-card');
  box.append(el('h3', 'card-label', '从 0.3.x 面板迁移'));
  box.append(el('p', 'settings-note',
    '搬旧库的插件状态（账号、定时抢兑计划）、插件任务（含你改过的计划/暂停/预算）、' +
    '脚本任务、运行历史、通知渠道，可选连插件配置与脚本文件。' +
    '写入前自动做一份快照；重复执行不会重复写。迁完**重启面板**才生效。' +
    '没装 0.4 版的插件，它们的任务会先以占位形式列着，装上后自动接管。'));

  // 迁移内容勾选框（对应后端 Opts 的各项开关）
  const MIGRATE_OPTS: [string, string, boolean][] = [
    ['with_tasks', '任务与脚本任务', true],
    ['with_runs_history', '运行历史', true],
    ['with_notify', '通知渠道（迁完默认停用）', true],
    ['with_plugin_data', '插件配置文件', true],
    ['with_scripts', '脚本文件目录', true],
    ['adopt_token', '接过旧令牌（仅当面板还没设口令；有口令则不覆盖）', false],
  ];
  const optState: Record<string, boolean> = {};
  const optsRow = el('div', 'actions migrate-opts');
  for (const [key, label, def] of MIGRATE_OPTS) {
    optState[key] = def;
    const lab = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = def;
    cb.addEventListener('change', () => { optState[key] = cb.checked; });
    lab.append(cb, el('span', '', label));
    optsRow.append(lab);
  }
  box.append(optsRow);

  const row = el('div', 'actions migrate-row');
  const input = el('input', 'input migrate-path');
  input.type = 'text';
  input.placeholder = '旧数据目录或 panel.db（留空＝自动扫描）';
  const scanBtn = el('button', 'btn btn-sm', '扫描');
  scanBtn.type = 'button';
  row.append(input, scanBtn);
  box.append(row);

  const list = el('div', 'migrate-list');
  box.append(list);

  const line = (c: any) => {
    const item = el('div', 'migrate-item');
    const main = el('div', 'migrate-main');
    main.append(el('div', 'migrate-path', c.path));
    // 后端给的是 KB，humanBytes 吃字节 —— 直接传会把 532 KB 显示成「532 B」（第一次就错了）。
    main.append(el('div', 'migrate-sub',
      humanBytes((c.kb || 0) * 1024) + ' · ' + c.keys + ' 个键 · ' + c.accounts + ' 个号 · ' +
      c.plans + ' 条计划 · ' + c.runs + ' 行运行记录'));
    const acts = el('div', 'migrate-acts');
    const pv = el('button', 'btn btn-sm', '预览');
    pv.type = 'button';
    pv.addEventListener('click', () => doPreview(c.path, item));
    const go = el('button', 'btn btn-sm btn-primary', '迁移');
    go.type = 'button';
    go.addEventListener('click', () => doApply(c.path));
    const ignore = el('button', 'btn btn-sm', '不再提醒');
    ignore.type = 'button';
    ignore.title = '这条旧数据的迁移提醒不再出现（要迁移还是可以手动填路径）';
    ignore.addEventListener('click', async () => {
      try {
        await api('/api/migrate/dismiss', { method: 'POST', body: { source: c.db } });
        item.remove();
        notify('已忽略：' + c.path);
      } catch (e) {
        notify(e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '操作失败'), 'err');
      }
    });
    acts.append(pv, go, ignore);
    item.append(main, acts);
    return item;
  };

  async function runScan(path: string) {
    clear(list);
    scanBtn.disabled = true;
    try {
      const q = path ? '?source=' + encodeURIComponent(path) : '';
      const d = await api('/api/migrate/scan' + q);
      const cs = d.candidates || [];
      if (!cs.length) {
        list.append(el('p', 'settings-note',
          '没扫到 0.3.x 的旧面板数据。手动装过的话，把旧数据目录（里面有 panel.db）填到上面的框里再点扫描。'));
        return;
      }
      for (const c of cs) list.append(line(c));
    } catch (e) {
      notify(e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '扫描失败'), 'err');
    } finally {
      scanBtn.disabled = false;
    }
  }
  scanBtn.addEventListener('click', () => runScan(input.value.trim()));
  // 卡片一渲染就自动扫（安装时后端会自动检查并提示一次；这里让用户随时能看到候选）
  runScan('');

  async function doPreview(path: string, item: any) {
    try {
      const d = await api('/api/migrate/preview', { method: 'POST', body: { source: path } });
      const p = d.preview || {};
      const box2 = el('div', 'migrate-preview');
      const ns = (p.namespaces || []).map((n: any) => n.name + ' ' + n.keys + ' 键').join('、');
      box2.append(el('p', 'settings-note',
        '会搬：state ' + (p.namespaces || []).reduce((a: number, n: any) => a + n.keys, 0) + ' 个键（' + (ns || '空') + '）· ' +
        '运行记录 ' + p.runs_rows + ' 行（目标已有 ' + p.target_runs + '）· 账号 ' +
        ((p.accounts || []).length) + ' 个' + ((p.orphan_bags || []).length ? '（另有 ' + p.orphan_bags.length + ' 个孤儿袋子默认不搬）' : '')));
      if ((p.tasks || []).length) {
        const takeover = p.tasks.filter((x: any) => x.has_0_4).length;
        box2.append(el('p', 'settings-note',
          '插件任务 ' + p.tasks.length + ' 条（0.4 已有同名插件、迁完即接管的 ' + takeover +
          ' 条；其余是占位，装上 0.4 版后自动接管）· 脚本任务 ' + (p.script_jobs || []).length +
          ' 条 · 运行历史 ' + (p.runs_history || 0) + ' 条 · 通知渠道 ' + (p.push_channels || []).length + ' 条（迁完默认停用）'));
      }
      if ((p.plugins || []).length) {
        const missing = p.plugins.filter((x: any) => !x.has_0_4).map((x: any) => x.name);
        box2.append(el('p', 'settings-note' + (missing.length ? ' warn-note' : ''),
          missing.length
            ? '这些插件还没有 0.4 版，任务先以占位形式列着：' + missing.join('、')
            : '所有老插件都有 0.4 版，迁移后任务全部接管。'));
      }
      if ((p.plans || []).length) {
        const on = p.plans.filter((x: any) => x.enabled).length;
        box2.append(el('p', 'settings-note warn-note',
          '定时抢兑计划 ' + p.plans.length + ' 条（启用 ' + on + ' 条）—— 迁移后它们会按 cron 真的跑。' +
          '不想带着就不勾「任务与脚本任务」，或跑 CLI 加 --skip-schedules。'));
      }
      item.append(box2);
    } catch (e) {
      notify(e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '预览失败'), 'err');
    }
  }

  async function doApply(path: string) {
    if (!(await askConfirm('把这个旧面板的状态搬进当前面板？\n写入前会自动快照；重复执行不会重复写。\n迁完要重启面板才生效。', '迁移'))) return;
    try {
      const d = await api('/api/migrate/apply', {
        method: 'POST',
        body: Object.assign({ source: path }, optState),
      });
      const parts = [
        'state ' + d.state_keys + ' 个键',
        '运行记录 ' + d.runs_rows + ' 行',
      ];
      if (d.tasks_rows) parts.push('任务 ' + d.tasks_rows + ' 条');
      if (d.script_jobs_records) parts.push('脚本任务 ' + d.script_jobs_records + ' 个' + (d.script_jobs_missing ? '（' + d.script_jobs_missing + ' 个文件缺失没搬）' : ''));
      if (d.runs_history_rows) parts.push('历史运行 ' + d.runs_history_rows + ' 条');
      if (d.notify_channels) parts.push('通知渠道 ' + d.notify_channels + ' 条（默认停用）');
      if (d.tasks_kept) parts.push(d.tasks_kept + ' 条任务目标里已有、保留了你现在的设置');
      if (d.script_jobs_kept) parts.push(d.script_jobs_kept + ' 个脚本文件已有、没覆盖');
      if (d.script_jobs_bad_name) parts.push(d.script_jobs_bad_name + ' 个脚本文件名不合 0.4 规则没搬');
      if (d.plugin_data_files) parts.push('插件配置 ' + d.plugin_data_files + ' 个文件');
      if (d.scripts_files) parts.push('脚本文件 ' + d.scripts_files + ' 个');
      if (d.adopted_token) parts.push('旧令牌已接过');
      notify('迁移完成：' + parts.join('、') + (d.snapshot ? '（快照 ' + d.snapshot.split('/').pop() + '）' : '') + '。重启面板后生效', 'ok');
    } catch (e) {
      notify(e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '迁移失败'), 'err');
    }
  }

  return box;
}

// ---------------------------------------------------------------- 面板打开钩子

/** 面板每次打开：按插件清单里的 `on_panel_open` 各 POST 一次。
 *
 * 为什么由面板前端发起，而不是插件页面自己跑：插件页面是 iframe，用户不点侧栏就不会加载；
 * 「一打开面板就检查一次」只能由面板在**首次拿到状态之后**触发。钩子失败不打扰用户 ——
 * 插件可能还在按需加载、清单是旧版、或者它自己选择不处理。
 */
async function runPanelOpenHooks() {
  // 按「插件 + 钩子路径」记账，不是全页一次性：冷启动时 /api/state 常常先返回
  // `plugins: []`（mcloud 那些加载 100s+），用一个全局 boolean 会把这一页的钩子永久吞掉。
  if (!state.panelHooksDone) state.panelHooksDone = new Set();
  if (!state.panelHookTries) state.panelHookTries = new Map();
  for (const p of state.plugins || []) {
    const hook = p && p.manifest && p.manifest.on_panel_open;
    if (!hook) continue;
    const key = p.name + '\u0000' + hook;
    if (state.panelHooksDone.has(key)) continue;
    const path = '/plugins/' + encodeURIComponent(p.name) + '/' + String(hook).replace(/^\/+/, '');
    // 先占位：钩子可能跑几秒，期间 refresh 每 5s 一次，不能叠着发。
    state.panelHooksDone.add(key);
    try {
      await api(path, { method: 'POST' });
    } catch (e) {
      const n = (state.panelHookTries.get(key) || 0) + 1;
      state.panelHookTries.set(key, n);
      // 「插件正忙」不重试：钩子本身把插件占住了，重试只会再排 8 秒队、
      // 再刷一条 502 —— 插件慢是它自己的事，等下次打开面板再说。
      const busy = (e as { code?: string }) && ((e as { code?: string }).code === 'plugin_busy' || /正忙|没有响应/.test((e as Error).message || ''));
      if (busy) state.panelHooksDone.add(key);
      // 其余失败前两次允许下一次 refresh 重试（插件可能还在装）；之后就不再骚扰。
      else if (n < 3) state.panelHooksDone.delete(key);
      console.warn('panel-open hook failed:', p.name, e && (e as Error).message ? (e as Error).message : e);
    }
  }
}

// ---------------------------------------------------------------- 检查更新
//
// 行为契约：**有更新时右上角提示**、可以**不再提示**、
// 已经是最新就不出现。查的是 GitHub 的 latest release（后端 6 小时缓存），
// 更新动作永远是手动点出来的。

/// 查一次（`force` = 用户手点「检查更新」）。失败只记在 `state.update.error`，
/// 不弹条也不打扰 —— 断网/被墙是常态，一个版本提示不值得红一片。
async function checkUpdate(force: boolean) {
  try {
    const d = await api('/api/update/check' + (force ? '?force=1' : ''));
    state.update = d || {};
  } catch (e) {
    // 还没登录/没令牌时是 401：这不是「查不到」，别看人一眼就报错
    state.update = e instanceof Unauthorized
      ? { current: state.version }
      : { current: state.version, error: (e as Error).message || '查不到最新版本' };
  }
  renderUpdate();
  maybePromptUpdate();
  return state.update;
}

/// 顶栏那个 pill + 设置页那块，都从这一处渲染。
function renderUpdate() {
  const u: Record<string, any> = state.update || {};
  const job = state.updateJob || { phase: 'idle' };
  const pillBtn = $('update-pill');
  if (pillBtn) {
    const panelShow = !!u.show || ['ready', 'draining', 'restarting', 'downloading'].includes(job.phase);
    const ui: Record<string, any> = (state.uiLatest as Record<string, any>) || {};
    const uiNew = !panelShow && ui.available && ui.version !== ((state.ui || {}).version || '');
    const show = panelShow || uiNew;
    pillBtn.classList.toggle('hidden', !show);
    if (show) {
      const label = pillBtn.querySelector<HTMLElement>('.label');
      if (!label) return;
      if (job.phase === 'ready') {
        label.textContent = '更新就绪 ' + (job.version || '');
        pillBtn.dataset.tip = '已下载并校验，点进去选择「重启以更新」或「稍后」';
      } else if (job.phase === 'draining') {
        label.textContent = '更新等待中';
        pillBtn.dataset.tip = '已停止接新任务，正在等当前任务和排队任务收尾';
      } else if (job.phase === 'downloading') {
        label.textContent = '下载更新中';
        pillBtn.dataset.tip = '正在按本机平台下载并校验';
      } else if (job.phase === 'restarting') {
        label.textContent = '更新切换中';
        pillBtn.dataset.tip = '任务已收尾，正在换二进制并重启';
      } else if (panelShow) {
        label.textContent = '有新版本 ' + (u.latest || '');
        pillBtn.dataset.tip = '当前 ' + (u.current || state.version) + ' → ' + u.latest;
      } else {
        label.textContent = '有新界面 ' + ui.version;
        pillBtn.dataset.tip = '界面包 ' + ui.version + '（只换前端，不重启）· 点开到设置 → 界面里一键应用';
      }
    }
  }
  const cur = $('update-current');
  if (cur) cur.textContent = u.current || state.version || '—';
  const st = $('update-status');
  if (st) {
    if (job.phase === 'downloading') st.textContent = '正在下载并校验更新包…';
    else if (job.phase === 'ready') st.textContent = '更新包已就绪：' + (job.version || '?') + '（等确认重启）';
    else if (job.phase === 'draining') st.textContent = updateDrainText(job);
    else if (job.phase === 'restarting') st.textContent = '任务已收尾，正在切换二进制并重启…';
    else if (job.phase === 'failed') st.textContent = '更新失败：' + (job.error || '未知原因');
    else if (u.error) st.textContent = '查不到最新版本（' + u.error + '）';
    else if (u.has_update) st.textContent = '有新版 ' + u.latest + '（当前 ' + (u.current || state.version) + '）' + (u.skipped ? ' · 已设为不再提示' : '');
    else if (u.latest) st.textContent = '已是最新（' + u.latest + '）';
    else st.textContent = '';
  }
  const box = $('update-box');
  if (!box) return;
  clear(box);

  if (job.phase === 'ready') {
    const p = el('p', 'settings-note',
      '更新包 ' + (job.version || '?') + ' 已下载并' + (job.verified ? '通过 sha256 校验' : '暂存（未校验：' + (job.verify_note || '发布方未提供校验值') + '）') + '。' +
      '确认后先停止接收新任务，等在途和已排队任务收尾，再换二进制并重启。');
    const bar = el('div', 'cfg-inline');
    const go = el('button', 'btn btn-sm btn-primary', '重启以更新');
    go.type = 'button';
    go.addEventListener('click', restartUpdate);
    const later = el('button', 'btn btn-sm', '稍后');
    later.type = 'button';
    later.addEventListener('click', () => {
      notify('更新包已暂存，之后可随时回来点「重启以更新」', 'ok');
    });
    bar.append(go, later);
    box.append(p, bar);
    return;
  }

  if (job.phase === 'draining') {
    const p = el('p', 'settings-note', updateDrainText(job));
    const bar = el('div', 'cfg-inline');
    const cancel = el('button', 'btn btn-sm', '取消更新');
    cancel.type = 'button';
    cancel.addEventListener('click', cancelUpdate);
    bar.append(cancel);
    box.append(p, bar);
    if ((job.active_tasks || []).length) {
      box.append(el('pre', 'update-notes', '正在收尾：\n' + job.active_tasks.join('\n')));
    }
    return;
  }

  if (job.phase === 'restarting' || job.phase === 'downloading') {
    box.append(el('p', 'settings-note', job.phase === 'restarting'
      ? '所有任务已收尾，正在切换并重启。页面会自动重连。'
      : '正在按面板所在主机下载更新包并校验，请稍等。'));
    return;
  }

  if (job.phase === 'failed') {
    const p = el('p', 'settings-note', '更新失败：' + (job.error || '未知原因') + '。旧面板仍在运行。');
    const bar = el('div', 'cfg-inline');
    if (u.has_update && !u.skipped) {
      const retry = el('button', 'btn btn-sm btn-primary', '重新下载');
      retry.type = 'button';
      retry.addEventListener('click', () => downloadUpdate(retry));
      bar.append(retry);
    }
    if (job.version) {
      const retryInstall = el('button', 'btn btn-sm', '重试安装暂存包');
      retryInstall.type = 'button';
      retryInstall.addEventListener('click', restartUpdate);
      bar.append(retryInstall);
    }
    box.append(p, bar);
    return;
  }

  // 本机就有构建产物时，先给「用本地构建」—— 自己编译的那台机器不该传上 GitHub 再下回来。
  const local = Array.isArray(u.local) ? u.local.filter((x: any) => x && x.path) : [];
  if (local.length) {
    const fresh = local.filter((x: any) => x.version && x.version !== (u.current || state.version));
    const box2 = el('div', 'cfg-inline');
    for (const cand of (fresh.length ? fresh : local).slice(0, 3)) {
      const b = el('button', 'btn btn-sm btn-primary',
        '用本地构建' + (cand.version ? ' ' + cand.version : ''));
      b.type = 'button';
      b.dataset.tip = cand.path + (cand.bytes ? '（' + humanBytes(cand.bytes) + '）' : '');
      b.addEventListener('click', () => stageLocal(cand.path, cand.version, b));
      box2.append(b);
    }
    const note = el('p', 'settings-note',
      '本机有构建产物：直接拿它更新，不走 GitHub。' +
      '选中后同样先暂存、再排水、最后换二进制。');
    box.append(note, box2);
  }

  if (u.has_update && !u.skipped) {
    const p = el('p', 'settings-note',
      '新版 ' + u.latest + ' 已发布。先下载并校验，再选择「重启以更新」或「稍后」；' +
      '重启时会等当前任务和排队任务收尾，不会硬切。按本机平台挑包，不看浏览器。');
    const bar = el('div', 'cfg-inline');
    const dl = el('button', 'btn btn-sm', local.length ? '从 GitHub 下载' : '下载更新');
    dl.type = 'button';
    dl.addEventListener('click', () => downloadUpdate(dl));
    const go = el('button', 'btn btn-sm', '打开下载页');
    go.type = 'button';
    if (u.url) go.addEventListener('click', () => window.open(u.url, '_blank', 'noopener'));
    else go.disabled = true;
    const skip = el('button', 'btn btn-sm', '不再提示这个版本');
    skip.type = 'button';
    skip.addEventListener('click', () => skipUpdate(u.latest));
    bar.append(dl, go, skip);
    box.append(p, bar);
    // 说明正文：优先用**内置 CHANGELOG**（和二进制同版本，离线可读），退回 GitHub 的
    // Release body。以前是 <pre> 原样贴 —— 一行 `**Full Changelog**: <compare 链接>`
    // 就是这么显示出来的（2026-12-02 用户：更新都没日志了）。现在走和「更新内容」弹窗
    // 同一套最小 Markdown 渲染，粗体/列表/代码都能看。
    const doc = String(u.notes_latest || u.notes || '').trim();
    if (doc) {
      const wrap = el('div', 'update-notes');
      renderChangelog(wrap, doc);
      box.append(wrap);
    }
  }
  // 首页那块与设置页共用同一份 state：每次渲染都同步，别让两处说法打架。
  renderDashUpdate();
}

function updateDrainText(job: any) {
  const parts = [];
  if ((job.active_tasks || []).length) parts.push('正在收尾 ' + job.active_tasks.length + ' 项');
  if ((job.loading_plugins || []).length) parts.push('加载插件 ' + job.loading_plugins.join('、'));
  if (job.queued_runs) parts.push('已排队 ' + job.queued_runs + ' 条');
  if (job.active_scripts) parts.push('脚本 ' + job.active_scripts + ' 个');
  return parts.length ? '已停止接收新任务，等待' + parts.join(' · ') : '任务已收尾，准备切换并重启…';
}

/// 首页的「版本更新」块：有新版 / 本地有构建 / 更新包已就绪 / 正在排水时出现。
///
/// 为什么不只在顶栏放个 pill：pill 只说明「有事」，用户还得自己找过去。
/// 首页这块直接给结论、动作和「更新内容」入口（日志编进二进制，离线可读）。
function renderDashUpdate() {
  const panel = $('dash-update');
  if (!panel) return;
  const u: Record<string, any> = state.update || {};
  const job = state.updateJob || { phase: 'idle' };
  const local = Array.isArray(u.local) ? u.local.filter((x: any) => x && x.path) : [];
  const localNew = local.filter((x: any) => x.version && String(x.version) !== String(u.current || state.version));
  const hasNews = !!u.has_update || localNew.length > 0 || ['ready', 'draining', 'restarting', 'downloading', 'failed'].includes(job.phase);
  panel.classList.toggle('hidden', !hasNews);
  if (!hasNews) return;

  const chip = $('dash-update-chip');
  if (chip) {
    chip.textContent = job.phase === 'draining' ? '等待任务收尾'
      : job.phase === 'restarting' ? '正在切换'
        : job.phase === 'downloading' ? '下载中'
          : job.phase === 'ready' ? '已就绪 ' + (job.version || '')
            : job.phase === 'failed' ? '更新失败'
              : u.has_update ? '新版 ' + (u.latest || '') : '本地有新构建';
  }
  const body = $('dash-update-body');
  if (!body) return;
  clear(body);

  const line = (text: string) => el('p', 'settings-note', text);
  const actions = el('div', 'cfg-inline');

  if (job.phase === 'draining' || job.phase === 'restarting' || job.phase === 'downloading') {
    body.append(line(updateDrainText(job)));
    const more = el('button', 'btn btn-sm', '去设置里看');
    more.type = 'button';
    more.addEventListener('click', gotoUpdatePanel);
    actions.append(more);
  } else if (job.phase === 'ready') {
    body.append(line('更新包 ' + (job.version || '') + ' 已就绪，点一下就重启并换上（会先等任务收尾）。'));
    const go = el('button', 'btn btn-sm btn-primary', '重启以更新');
    go.type = 'button';
    go.addEventListener('click', restartUpdate);
    const later = el('button', 'btn btn-sm', '稍后');
    later.type = 'button';
    later.addEventListener('click', () => notify('更新包已暂存，之后可随时回来', 'ok'));
    actions.append(go, later);
  } else if (job.phase === 'failed') {
    body.append(line('上次更新没成：' + (job.error || '未知原因') + '。旧面板还在跑。'));
    const go = el('button', 'btn btn-sm', '去设置里重试');
    go.type = 'button';
    go.addEventListener('click', gotoUpdatePanel);
    actions.append(go);
  } else if (localNew.length) {
    const cand = localNew[0];
    body.append(line('本机有更新的构建 ' + (cand.version || '') + '（' + cand.path + '），可以直接换上，不必走 GitHub。'));
    const go = el('button', 'btn btn-sm btn-primary', '用本地构建更新');
    go.type = 'button';
    go.addEventListener('click', () => stageLocal(cand.path, cand.version, go));
    actions.append(go);
  } else if (u.has_update) {
    body.append(line('新版 ' + (u.latest || '') + ' 已发布（当前 ' + (u.current || state.version) + '）。'));
    const go = el('button', 'btn btn-sm btn-primary', '去更新');
    go.type = 'button';
    go.addEventListener('click', gotoUpdatePanel);
    actions.append(go);
  }

  const log = el('button', 'btn btn-sm', '更新内容');
  log.type = 'button';
  log.addEventListener('click', () => {
    const want = (u.latest || job.version || state.version || '').replace(/^v/, '');
    const picked = pickChangelog(want);
    const note = picked.text && !picked.exact
      ? '没有 ' + (want || '这一版') + ' 的单独说明，下面是 ' + (picked.version || '上一版') + ' 的：'
      : null;
    openChangelog('更新内容 ' + (picked.version || want || ''), picked.text, note);
  });
  actions.append(log);
  body.append(actions);
}

/** 从一段更新日志里取它自己的版本号（首行形如 0.9.7（2026-11-29））。 */
function changelogVersionOf(text: string) {
  const first = String(text || '').trim().split('\n')[0] || '';
  const m = /^(\d+\.\d+\.\d+)/.exec(first);
  return m ? m[1] : '';
}

/** 挑一段与目标版本对得上的说明；对不上就返回它的真实版本，让调用方标出来。 */
function pickChangelog(version: string) {
  const u: Record<string, any> = state.update || {};
  const want = String(version || '').replace(/^v/, '');
  const cur = String(u.notes_current || '').trim();
  if (cur && changelogVersionOf(cur) === want) return { text: cur, version: want, exact: true };
  const latest = String(u.notes_latest || '').trim();
  const lv = changelogVersionOf(latest);
  if (latest) return { text: latest, version: lv, exact: lv === want };
  const fallback = cur || latest;
  return { text: fallback, version: changelogVersionOf(fallback), exact: false };
}

/**
 * 更新日志弹窗：正文是 CHANGELOG 的一段，做最小 Markdown 渲染。
 *
 * 以前用 pre 原样贴：**粗体** 和反引号代码在纯文本里就是一堆符号，像没排完版（2026-11-29 截图）。
 * 只认三种：## 标题、- 列表、**粗体** / 反引号代码。不 innerHTML、不外链。
 */
function renderChangelogBody(box: HTMLElement, text: string | null, note: string | null) {
  clear(box);
  const body = String(text || '').trim();
  if (note) box.append(el('p', 'changelog-note', note));
  if (!body) {
    box.append(el('p', 'changelog-note', '这一版没有单独的更新说明。'));
  } else {
    const doc = el('div', 'changelog-doc');
    renderChangelog(doc, body);
    box.append(doc);
  }
}

function openChangelog(title: string, text: string | null, note: string | null) {
  const box = $('changelog-body');
  const t = $('changelog-title');
  if (!box) return;
  if (t) t.textContent = title || '更新内容';
  renderChangelogBody(box, text, note);
  $('changelog').classList.remove('hidden');
}

/** 行级只认 ## 与 - ；行内只认粗体与反引号代码。反引号用 fromCharCode 取，源码里不写它。 */
function renderChangelog(root: HTMLElement, text: string) {
  const TICK = String.fromCharCode(96);
  const re = new RegExp('(\\*\\*[^*]+\\*\\*|' + TICK + '[^' + TICK + ']+' + TICK + ')');
  const inline = (parent: HTMLElement, s: string) => {
    for (const part of String(s).split(re)) {
      if (!part) continue;
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        parent.append(el('strong', '', part.slice(2, -2)));
      } else if (part.length > 2 && part.startsWith(TICK) && part.endsWith(TICK)) {
        parent.append(el('code', '', part.slice(1, -1)));
      } else {
        parent.append(document.createTextNode(part));
      }
    }
  };
  const lines = String(text || '').split('\n');
  let list = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { list = null; continue; }
    if (line.startsWith('## ')) { list = null; root.append(el('h3', '', line.slice(3).trim())); continue; }
    if (line.startsWith('- ')) {
      if (!list) { list = el('ul', 'changelog-list'); root.append(list); }
      const li = el('li');
      inline(li, line.slice(2));
      list.append(li);
      continue;
    }
    list = null;
    const p = el('p', 'changelog-p');
    inline(p, line);
    root.append(p);
  }
}

/// 检测到有新版本就弹一次：给出更新内容和「立即更新 / 稍后 / 不再提示」。
/// 每个版本只自动弹一次（记在本机）；顶栏 pill 和设置页入口仍保留。
function maybePromptUpdate() {
  const u: Record<string, any> = state.update || {};
  if (!u.has_update || u.skipped) return;
  const v = String(u.latest || '').replace(/^v/, '');
  if (!v) return;
  let seen = '';
  try { seen = localStorage.getItem('panel.update-prompted') || ''; } catch (_) { seen = ''; }
  if (seen === v) return;
  try { localStorage.setItem('panel.update-prompted', v); } catch (_) {}
  const picked = pickChangelog(v);
  const meta = '当前 ' + (u.current || state.version || '?') + ' → ' + v;
  const note = picked.text && !picked.exact
    ? meta + '；没有 ' + v + ' 的单独说明，下面是 ' + (picked.version || '上一版') + ' 的：'
    : meta;
  const title = $('update-prompt-title');
  if (title) title.textContent = '发现新版本 ' + v;
  const box = $('update-prompt-body');
  if (!box) return;
  renderChangelogBody(box, picked.text, note);
  const now = $('update-prompt-now');
  if (now) now.onclick = () => {
    $('update-prompt')?.classList.add('hidden');
    downloadUpdate(null);
  };
  const skip = $('update-prompt-skip');
  if (skip) skip.onclick = () => {
    $('update-prompt')?.classList.add('hidden');
    skipUpdate(v);
  };
  $('update-prompt')?.classList.remove('hidden');
}

/** 用本机已有的二进制暂存更新（自己构建的那台机器走这条，不绕 GitHub）。 */
async function stageLocal(path: string, version: string, btn: any) {
  if (btn) { btn.disabled = true; btn.textContent = '暂存中…'; }
  state.updateJob = { phase: 'downloading' };
  renderUpdate();
  try {
    const d = await api('/api/update/local', { method: 'POST', body: { path: path } });
    state.updateJob = d;
    renderUpdate();
    const ok = await panelConfirm({
      title: '本地构建已就绪 ' + (d.version || version || ''),
      text: '已从 ' + (d.src || path) + ' 暂存（sha256 ' + String(d.sha256 || '').slice(0, 12) + '…）。\n\n' +
        '重启以更新：先停收新任务，等在途和已排队任务收尾，再换二进制并重启。\n' +
        '稍后：不动正在运行的面板，暂存文件留在 data/updates/。',
      okLabel: '重启以更新',
      cancelLabel: '稍后',
    });
    if (ok) await restartUpdate();
    else notify('本地构建已暂存，之后可随时回来点「重启以更新」', 'ok');
  } catch (e) {
    state.updateJob = { phase: 'failed', error: (e as Error).message || '暂存失败' };
    renderUpdate();
    notify((e as Error).message || '暂存失败', 'err');
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '用本地构建' + (version ? ' ' + version : ''); }
  }
}

/** 更新阶段一：只下载、校验、暂存；完成后问用户什么时候重启。 */
async function downloadUpdate(btn: any) {
  if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
  state.updateJob = { phase: 'downloading' };
  renderUpdate();
  try {
    const d = await api('/api/update/apply', { method: 'POST' });
    state.updateJob = d;
    renderUpdate();
    const ok = await panelConfirm({
      title: '更新已就绪 ' + (d.version || ''),
      text: '更新包已下载并' + (d.verified ? '通过 sha256 校验' : '暂存（未校验：' + (d.verify_note || '发布方未提供校验值') + '）') + '。\n\n' +
        '点「重启以更新」后会先停止接收新任务，等在途和已排队任务跑完，再自动切换并重启。\n' +
        '点「稍后」不会改动正在运行的面板，更新包会保留。',
      okLabel: '重启以更新',
      cancelLabel: '稍后',
    });
    if (ok) await restartUpdate();
    else notify('更新包已暂存，之后可随时回来点「重启以更新」', 'ok');
  } catch (e) {
    state.updateJob = { phase: 'failed', error: (e as Error).message || '下载失败' };
    renderUpdate();
    notify((e as Error).message || '更新失败', 'err');
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '下载更新'; }
  }
}

/** 更新阶段二：确认安装。后台排水，页面每秒拉状态；切进程后自动探活。 */
async function restartUpdate() {
  if (state.updateWatching) return;
  state.updateWatching = true;
  const want = String((state.updateJob || {}).version || (state.update || {}).latest || '').replace(/^v/, '');
  try {
    const d = await api('/api/update/restart', { method: 'POST' });
    state.updateJob = d;
    renderUpdate();
    notify('已停止接收新任务，正在等当前任务收尾', 'ok');

    // 排水可能比 30 秒长得多（8 个号串行跑是常态），所以按状态循环，不设短超时。
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      let job;
      try { job = await api('/api/update/status'); }
      catch (_) { continue; } // 进程可能刚好开始 exec
      state.updateJob = job;
      renderUpdate();
      if (job.phase === 'ready') { notify('已取消更新，面板继续运行', 'ok'); return; }
      if (job.phase === 'failed') { notify(job.error || '更新失败', 'err'); return; }
      if (job.phase === 'restarting') break;
      if (job.phase === 'idle') {
        // 轮询刚好跨过 exec，落到了新进程：不再等旧状态，直接探活。
        try {
          await refresh();
          if (!want || String(state.version).replace(/^v/, '') === want) {
            notify('已更新到 ' + state.version, 'ok');
            return;
          }
        } catch (_) { /* 新进程还没起来 */ }
      }
    }

    notify('任务已收尾，正在重启，页面会自动重连…', 'ok');
    for (let i = 0; i < 120; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      // 切换阶段也可能在 commit 失败时回到 failed；先看状态，别把它误报成「进程没回来」。
      try {
        const job = await api('/api/update/status');
        state.updateJob = job;
        renderUpdate();
        if (job.phase === 'failed') { notify(job.error || '更新失败', 'err'); return; }
        if (job.phase === 'ready') { notify('更新已取消，面板继续运行', 'ok'); return; }
      } catch (_) { /* 可能刚好在 exec */ }
      try {
        await refresh();
        if (!want || String(state.version).replace(/^v/, '') === want) {
          notify('已更新到 ' + state.version, 'ok');
          return;
        }
      } catch (_) { /* 还没起来 */ }
    }
    notify('进程还没回来，请稍后手动刷新页面', 'err');
  } catch (e) {
    notify((e as Error).message || '更新失败', 'err');
    try { state.updateJob = await api('/api/update/status'); renderUpdate(); } catch (_) {}
  } finally {
    state.updateWatching = false;
  }
}

async function cancelUpdate() {
  try {
    const d = await api('/api/update/cancel', { method: 'POST' });
    state.updateJob = d;
    renderUpdate();
    notify('已取消更新，恢复接收新任务', 'ok');
  } catch (e) {
    notify((e as Error).message || '取消失败', 'err');
  }
}

async function skipUpdate(version: string) {
  try {
    await api('/api/update/skip', { method: 'POST', body: { version: version || '' } });
    state.update = { ...(state.update || {}), skipped: true, show: false };
    renderUpdate();
    toast('这个版本不再提示（换版本会重新提示）');
  } catch (e) {
    notify((e as Error).message || '记录失败', 'err');
  }
}

/// 点顶栏那个 pill：直接滚到「设置 → 常规」的版本那块，省得用户找。
function gotoUpdatePanel() {
  location.hash = '#settings';
  const tab = document.querySelector<HTMLElement>('#view-settings [data-tab=general]');
  if (tab) tab.click();
  setTimeout(() => {
    const cur = $('update-current');
    if (cur) cur.scrollIntoView({ block: 'center' });
  }, 200);
}

function renderSettings() {
  const cfg: Record<string, any> | null = state.config as Record<string, any> | null;
  const info = $("settings-info");
  clear(info);
  info.append(kvList([
    ["版本", state.version],
    ["令牌", state.auth ? "已启用（盐 + PBKDF2 哈希）" : "未启用（只允许绑回环）"],
    ["运行时长", humanMs(state.stats && state.stats.uptime_ms)],
    ["调度循环", state.stats && state.stats.ticks],
    ["默认预算", humanMs(state.stats && state.stats.default_budget_ms)],
    ["插件", state.plugins.length + " 个已加载"],
    ["任务", state.tasks.length + " 个"],
  ]));
  info.append(el("p", "settings-note", "主题在右上角切换，记在本机浏览器；这一页的其它内容都来自引擎实时状态。"));
  // 自启动：只给命令，不给按钮。装自启动要动 launchd / systemd / 计划任务，属于
  // 「出了事得能自己修」的操作，留在命令行里才有原始输出可看。
  const win = state.os === "windows";
  info.append(el("h3", "settings-sub", "开机自启动"));
  info.append(
    el(
      "p",
      "settings-note",
      win
        ? "由命令行安装（Windows 用计划任务：登录时启动；`service print` 会打印出要跑的 schtasks 命令）："
        : "由命令行安装（macOS 用 launchd，Linux 用 systemd --user）：",
    ),
  );
  info.append(
    el(
      "pre",
      "settings-code",
      [
        "panel service print      # 干跑：打印将要写入的单元文件",
        "panel service install    # 写入并启用",
        "panel service status     # 装没装、系统认不认",
        "panel service uninstall  # 卸载",
      ].join("\n"),
    ),
  );

  renderUiPack();
  const sec = $("settings-security");
  clear(sec);
  sec.append(kvList([
    ["面板令牌", state.auth ? "已启用" : "未启用"],
    ["暴露面", state.auth ? "需要令牌才能调用 API" : "只允许绑回环 + 回环 Host 头"],
    ["写接口", "要求 x-panel: 1 请求头（防 CSRF）"],
    ["插件", "视为可信代码：能读写数据库、发 HTTP、读配置"],
  ]));
  sec.append(el("p", "settings-note", "插件不是沙箱里跑的：它和你本机的其它程序同权。只装自己看得懂的插件。"));
  if (!state.auth) sec.append(setupBox());
  // 有口令才能改口令（没口令时上面那个 setupBox 就是入口）
  if (state.auth) sec.append(changeTokenBox());

  const dat = $("settings-data");
  clear(dat);
  dat.append(kvList([
    ["插件目录", cfg && cfg.plugins_dir],
    ["配置文件", cfg && cfg.path],
    ["配置大小", cfg ? (cfg.exists ? humanBytes(cfg.bytes) + " / 上限 " + humanBytes(cfg.max_bytes) : "缺文件（= 空配置）") : "—"],
    ["删除回收站", cfg && cfg.trash_dir],
    ["顶层键", cfg && cfg.keys && cfg.keys.length ? cfg.keys.join("、") : "（无）"],
  ]));
  const keep = state.retention;
  dat.append(el("p", "settings-note",
    "删掉的插件文件会进 trash 目录，需要时可以从那里捞回来。"));
  if (keep) {
    dat.append(el("p", "settings-note",
      "运行记录保留最近 " + keep.runs_keep + " 条；日志上限 " + keep.logs_keep +
      " 条，到顶一次回落到 " + (keep.logs_keep_low || Math.floor(keep.logs_keep / 2)) +
      " 条（可在「配置」里改），每小时检查一次（不落整点）。只删最旧的，不归档。"));
  }

  const bar = el("div", "actions backup-bar");
  const expBtn = el("button", "btn btn-sm", "导出备份");
  expBtn.type = "button";
  expBtn.addEventListener("click", exportBackup);
  const impBtn = el("button", "btn btn-sm", "导入备份…");
  impBtn.type = "button";
  impBtn.addEventListener("click", () => $("restore-file").click());
  bar.append(expBtn, impBtn);
  dat.append(bar);
  dat.append(
    el(
      "p",
      "settings-note backup-note",
      "备份 = 配置 + 插件源码 + 脚本（含排程）。不含运行记录、日志，也不含任务状态" +
        "（暂停、摘要、改过的计划、提前量）—— 那些在数据库里，要连库一起备份用终端：" +
        "panel-llrt backup --out 备份.bk --with-db。恢复只增/覆盖，不删除。",
    ),
  );
  // 从 0.3.x 迁移：以前这里只指路不给按钮，理由是「要停面板、要写库」。
  // 现在后端有了 scan / preview / apply，界面上就能真做，而且写前自动快照。
  dat.append(migrateBox());

  // 明文那两个星号以前是直接写在字符串里的 —— 页面上就真显示成 **明文**。
  // 这里改成 strong，长句里的命令也用 code 包起来，别让它糊成一片。
  const plain = el("p", "settings-note backup-note");
  plain.append("这里的导出是", el("strong", "", "明文"), "（插件源码 + 配置原样在 JSON 里）。要加密导出得在终端跑：");
  const steps = el("ol", "backup-steps");
  // 注意：append 对字符串是建文本节点、对元素是插入 —— 别再包一层 el('code')，
  // 那会把元素当文本塞进去，页面上显示成 [object HTMLElement]（这次自己踩的）。
  const li = (parts: (string | Node)[]) => {
    const li = el("li", "");
    for (const p of parts) li.append(p);
    return li;
  };
  steps.append(
    li([el("code", "", "panel-llrt keygen"), " 生成一对密钥（私钥自己收着）"]),
    li([el("code", "", "panel-llrt backup --out 备份.bk --encrypt-to <公钥>"), " 加密导出"]),
    li([
      el("code", "", "panel-llrt backup --out 备份.bk --with-db"),
      " 连数据库一起（运行历史 + 任务状态；恢复要在面板停止时做）",
    ]),
    li([el("code", "", "panel-llrt restore --in 备份.bk --secret <私钥>"), " 恢复"]),
  );
  plain.append(steps, "私钥故意不进 HTTP。");
  dat.append(plain);
}



// ---------------------------------------------------------------- 通知

async function loadNotifications() {
  try {
    const d = await api("/api/notifications");
    state.notify = d;
    renderNotify();
  } catch (e) {
    // 通知拉不到不该把整页搞红：它只是提示层。
  }
}

function renderNotify() {
  const d = state.notify || { unread: 0, items: [] };
  const dot = $("bell-dot");
  if (dot) dot.classList.toggle("hidden", !d.unread);
  const list = $("notify-list");
  if (!list) return;
  // 弹层关着就不画列表：服务端一次给 50 条，每条 ≈9 个节点，每 5s 重造一遍
  // 而用户根本看不到 —— 这是 5s 那轮里最贵的一笔（~450 节点/轮）。
  const pop = $("notify-pop");
  if (pop && pop.classList.contains("hidden")) return;
  if (sameAsLast("notify", [d, true])) return;
  clear(list);
  if (!d.items || !d.items.length) {
    list.append(el("div", "notify-empty", "还没有通知。任务失败、熔断、插件主动喊话都会出现在这里。"));
    return;
  }
  for (const n of d.items) {
    const item = el("div", "notify-item" + (n.read ? "" : " unread"));
    const head = el("div", "t");
    const kind = n.level === "error" ? ["pill-err", "失败"] : n.level === "warn" ? ["pill-warn", "提醒"] : ["pill", "信息"];
    head.append(pill(kind[0], kind[1]));
    head.append(el("span", "", n.title));
    item.append(head);
    item.append(el("div", "m", n.plugin + (n.task ? " · " + n.task : "") + " · " + fmtDateTime(n.ts)));
    if (n.body) item.append(el("div", "b", n.body));
    // 每一条都能点：**点一下就标记已读**。原来是「只有带 run_id 的能点，
    // 且点了只跳转、不标已读」—— 用户点了通知、看完那次运行，红点还在，像是没生效。
    item.classList.add("notify-clickable");
    item.addEventListener("click", async () => {
      toggleNotify(false);
      if (!n.read && n.id !== undefined) await markRead([n.id]);
      if (n.run_id) showRun(n.run_id);
    });
    list.append(item);
  }
}

function toggleNotify(force?: boolean) {
  const pop = $("notify-pop");
  const open = force === undefined ? pop.classList.contains("hidden") : force;
  pop.classList.toggle("hidden", !open);
  $("bell").setAttribute("aria-expanded", String(open));
  if (open) loadNotifications();
}

/** 标记已读：`ids` 为数组就只标这几条，传 null 就是全部。
 *
 * 本地状态跟着改（红点/未读底色立刻消失），再把服务端回的 unread 覆盖上去 ——
 * 不重新拉一遍列表：否则刚点开的那条会因为排序/刷新闪一下。
 */
async function markRead(ids: number[] | null) {
  try {
    const d = await api("/api/notifications/read", {
      method: "POST",
      body: ids ? { ids } : {},
    });
    const set = new Set(ids || []);
    state.notify = {
      unread: d.unread || 0,
      items: (state.notify.items || []).map((n) =>
        ids === null || (n.id !== undefined && set.has(n.id)) ? Object.assign({}, n, { read: true }) : n,
      ),
    };
    renderNotify();
    return true;
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "标记已读失败"), 'err');
    return false;
  }
}

async function markAllRead() {
  if (await markRead(null)) notify("已全部标记已读");
}

// ---------------------------------------------------------------- 备份 / 恢复

async function exportBackup() {
  try {
    const d = await api("/api/backup");
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "panel-llrt-backup-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "") + ".json";
    document.body.append(a);
    a.click();
    a.remove();
    // 立刻 revoke 会让部分浏览器取消下载，等一会儿。
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    notify("已导出备份（" + (d.plugins || []).length + " 插件 / " + (d.scripts || []).length + " 脚本）", "ok");
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "导出失败"), 'err');
  }
}

async function importBackup(file: File) {
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    notify("这个文件不是合法 JSON", 'err');
    return;
  }
  const ok = await askConfirm(
    "用备份覆盖同名插件、脚本和配置？备份里没有的东西不会被删除。",
    "恢复",
  );
  if (!ok) return;
  try {
    const r = await api("/api/backup", { method: "POST", body: data });
    const bad = [...(r.plugins || []), ...(r.scripts || [])].filter((x) => x.loaded === false || x.ok === false);
    notify(
      "已恢复 " + (r.plugins || []).length + " 个插件、" + (r.scripts || []).length + " 个脚本" +
        (bad.length ? "（" + bad.length + " 个有问题，看日志）" : ""),
    );
    await refresh();
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "恢复失败"), 'err');
  }
}

// ---------------------------------------------------------------- 插件界面
//
// 插件用 `host.sidebar({title, order})` 在侧栏注册一格（面板一侧的数据在
// `/api/state` 的 `plugins[].nav` 上）。点进去是**内嵌 iframe**，不是新标签页：
// 侧栏和顶栏还在，用户不会有「跳出面板」的割裂感。
//
// 主题：iframe 是另一个 document，`data-theme` 不会继承。所以两头都做 ——
// ① 打开时带 `?theme=`；② 切主题时 `postMessage` 过去（插件页那边监听）。

/// 插件的界面文件（`<name>.webui/index.html`）在不在。
/// 不在 = 侧栏入口点进去必然 404（JS 和配置都还在，只是界面被删了/没装上）——
/// 所以侧栏和插件卡都要标出来：不标的话，点进去只会看到 404，像是没反应。
function pluginWebMissing(name: string) {
  // 有声明式页面（views / actions）的插件本来就不需要 .webui/ —— 别给它挂「缺界面」的
  // 警告点，那是给"该有界面却没文件"的插件用的。
  if (hasDeclaredUI(name)) return false;
  const f = (state.files || []).find((x) => x && x.name === name);
  // ⚠ 目录式插件的**子插件**本来就不带自己的 .webui：mcloud 系列的 daily/exchange/live
  //   共用 mcloud.webui，界面上却给每个都挂「界面文件缺失」（用户 2026-11-30 报 #33）。
  //   `series_webui` 由后端算（它在 `plugins/<系列>/` 里找有没有 *.webui/index.html），
  //   前端不自己猜目录结构 —— 判据只留一处。
  if (f && f.series_webui) return false;
  // ⚠ 必须也认**磁盘清单**：`hasDeclaredUI` 只查
  //   `state.plugins`（已加载的），停用/按需加载的插件不在里面 —— 于是一个有 4 个
  //   views 的声明式插件被标成「缺界面」。`declared_ui` 来自 /api/plugins/files 的清单。
  if (f && f.declared_ui) return false;
  return !!f && f.webui === false;
}


/// 侧栏里的插件格。两个来源：运行期注册的 `host.sidebar()`，和清单里声明的 `nav`。
///
/// 为什么要有第二个来源：按需加载的插件这次启动根本没加载，运行期注册的
/// nav 不存在 —— 但清单在磁盘上，所以「声明式页面」的插件**没加载也能在侧栏出现**，
/// 点进去取数时才装（沿用「用到就装」）。
function pluginEntries() {
  const out = [];
  const seen = new Set();
  // 停用的插件**不进侧栏**（停用就该藏入口）。
  // 它的每个接口都是 409「已停用，不会自动加载」—— 点进去必然报错，那就不该让它可点。
  // 想启用它去插件页的卡片（那里有「已禁用」徽标和「启用」按钮）。
  const off = new Set(state.disabled || []);
  for (const p of (state.plugins || [])) {
    if (!p || off.has(p.name)) continue;
    // 运行期注册的 sidebar 优先；没有就用清单里的 nav（/api/state 每个插件都带 manifest）。
    const nav = (p.nav && p.nav.title) ? p.nav : ((p.manifest && p.manifest.nav) || null);
    if (!nav || !nav.title) continue;
    out.push({ name: p.name, nav });
    seen.add(p.name);
  }
  for (const f of (state.files || [])) {
    if (!f || !f.nav || !f.nav.title || seen.has(f.name)) continue;
    if (off.has(f.name)) continue;
    out.push({ name: f.name, nav: f.nav });
    seen.add(f.name);
  }
  return out.sort((a, b) => (a.nav.order - b.nav.order) || String(a.nav.title).localeCompare(String(b.nav.title), 'zh'));
}

const PLUGIN_ICON =
  '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/>' +
  '<path d="M3 9h18M8 4v5"/></svg>';

function renderPluginNav() {
  const box = $('nav-plugins');
  const list = $('nav-plugin-list');
  if (!box || !list) return;
  const items = pluginEntries();
  if (sameAsLast('plugin-nav', [items, state.view])) return;
  box.classList.toggle('hidden', items.length === 0);
  list.textContent = '';
  for (const p of items) {
    const a = document.createElement('a');
    a.className = 'nav-item';
    a.href = '#plugin:' + p.name;
    a.dataset.pluginView = p.name;
    a.innerHTML = PLUGIN_ICON;
    const span = document.createElement('span');
    span.textContent = p.nav.title;
    a.append(span);
    if (pluginWebMissing(p.name)) {
      a.classList.add('nav-item-warn');
      a.title = '界面文件缺失（缺 ' + p.name + '.webui）：重装这个插件即可恢复';
      span.append(el('span', 'nav-warn-dot', '缺界面'));
    }
    if (state.view === 'plugin:' + p.name) a.setAttribute('aria-current', 'page');
    // ⚠ 只改 hash，**不许** preventDefault + 直接 setView：
    //   主导航全靠 hashchange 切换，而这里原来绕过它 —— hash 停在旧页面上，
    //   从插件页点「仪表盘」（href="#dashboard"）时 hash 没变、没有事件，界面就赖着不动
    //   （先切到别的页再点才好）。交给 hash：已经在这一格上时浏览器不发事件，正好 no-op；
    //   顺带浏览器的前进/后退对插件页也算数了。
    a.addEventListener('click', () => {
      location.hash = 'plugin:' + p.name;
    });
    list.append(a);
  }
}

/** 当前主题（iframe 里要跟它一致）。 */
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

/** 切主题时通知内嵌的插件页（没有监听也无害）。 */
function pushThemeToFrame() {
  const f = $('plugin-frame') as HTMLIFrameElement;
  if (!f || !f.contentWindow) return;
  try {
    f.contentWindow.postMessage({ type: 'panel-theme', theme: currentTheme() }, location.origin);
  } catch {
    /* 跨源/还没加载好：它自己会用 ?theme= 那次的值，忽略 */
  }
}

/** 打开某个插件的界面：同一个 iframe 复用，避免来回切时反复重建文档。 */
function openPluginView(name: string) {
  const f = $('plugin-frame') as HTMLIFrameElement;
  if (!f) return;
  // 尾斜杠别漏：插件页的 style.css / boot.js 是相对路径（见 src/web.rs 的 plugin_webui_redirect）
  const want = '/plugins/' + encodeURIComponent(name) + '/?embed=1&theme=' + currentTheme();
  // 判据看 iframe **当前真正所在的地址**，不看 src 属性：插件页（或错误页）自己导航过之后，
  // src 属性还停在老值上 —— 只看 src 就永远不重新加载，用户再点这个插件还是眼前那个错页面
  // （错误页「回面板首页」把 iframe 导航到 /，于是面板套面板）。
  let cur = '';
  try {
    const w = f.contentWindow;
    if (w) cur = w.location.pathname + w.location.search;
  } catch {
    cur = f.getAttribute('src') || ''; // about:blank / 还没加载：退回看属性
  }
  const onPlugin = cur.indexOf('/plugins/') === 0;
  // 主题变了但插件没变：只补一个 postMessage，不重新加载（省一次首屏）
  if (onPlugin && cur.split('&theme=')[0] === want.split('&theme=')[0]) {
    pushThemeToFrame();
  } else {
    f.setAttribute('src', want);
  }
}

/** 插件界面把**自己的 iframe** 导航到面板的页面时（错误页的「回面板首页」、
 *  插件里写的「回面板」链接），把这次导航提到最外层 —— 「面板套面板」永远不是用户要的。
 *  错误页那边已经加了 target="_top"；这里兜住其它路子。 */
function guardPluginFrame() {
  const f = $('plugin-frame') as HTMLIFrameElement;
  if (!f) return;
  f.addEventListener('load', () => {
    try {
      const w = f.contentWindow;
      if (!w) return;
      const u = w.location;
      if (u.origin !== location.origin) return;
      if (u.pathname.indexOf('/plugins/') === 0 || u.pathname === 'blank') return;
      const to = u.pathname + u.search + u.hash;
      // 用 replace 而不是 assign：别在历史里留一条「面板里的面板」
      location.replace(to);
    } catch {
      /* 跨源或还没加载好：什么都不做 */
    }
  });
}
// ---------------------------------------------------------------- 文件管理

/**
 * 只管三个目录：插件 / 脚本 / 回收站。
 *
 * 为什么不是通用文件浏览器：面板自己的 data/（配置、库、账号、auth.json）就在隔壁，
 * 给一个能点删除的列表等于把「误删凭据」变成一个手滑的距离。这里只碰这三处，
 * 而且插件/脚本的删除一律先进回收站。
 */
const FILES: { data: Record<string, any> | null; busy: boolean } = { data: null, busy: false };

const FILES_AREAS = [
  { key: 'plugins', title: '插件目录', what: '插件本体、清单、界面' },
  { key: 'scripts', title: '脚本目录', what: '脚本文件（单文件跑的）' },
  { key: 'trash', title: '回收站', what: '删掉的插件与脚本，能恢复' },
];

async function loadFiles() {
  const box = $('files-areas');
  if (!box) return;
  if (!FILES.data) {
    clear(box);
    box.append(el('p', 'settings-note', '正在读目录…'));
  }
  try {
    const d = await api('/api/files');
    FILES.data = d.files || null;
    renderFiles();
  } catch (e) {
    clear(box);
    box.append(el('p', 'settings-note', '读不到：' + ((e as Error).message || e)));
  }
}

function renderFiles() {
  const box = $('files-areas');
  if (!box) return;
  const data = FILES.data;
  clear(box);
  if (!data) return;
  // 顶部合计：三个目录加起来多少
  const all = ['plugins', 'scripts', 'trash'].reduce((n, k) => n + ((data[k] || {}).bytes || 0), 0);
  const total = $('files-total');
  if (total) total.textContent = '共 ' + humanBytes(all);

  for (const area of FILES_AREAS) {
    const sec = data[area.key] || { items: [], bytes: 0, dir: '' };
    const items = sec.items || [];
    const panel = el('section', 'panel files-area');
    const head = el('header', 'panel-head');
    head.append(el('h2', '', area.title));
    head.append(el('span', 'chip', items.length + ' 项 · ' + humanBytes(sec.bytes || 0)));
    const acts = el('div', 'head-actions');

    // 「清理可清理的 N 项」：只对**面板判定为残留**的那些动手，正常插件一个都不碰。
    const stale = items.filter((x: any) => x.removable && area.key !== 'trash');
    if (area.key === 'trash') {
      if (items.length) {
        const b = el('button', 'btn btn-sm btn-danger', '清空回收站（' + items.length + '）');
        b.type = 'button';
        b.addEventListener('click', () => purgeAllTrash(items));
        acts.append(b);
      }
    } else if (stale.length) {
      const b = el('button', 'btn btn-sm', '清理残留（' + stale.length + ' 项 · ' + humanBytes(stale.reduce((n: number, x: any) => n + x.bytes, 0)) + '）');
      b.type = 'button';
      b.title = '只清面板判定为残留的：旧形状拷贝、备份、孤儿清单、缓存目录';
      b.addEventListener('click', () => cleanupStale(area.key, stale));
      acts.append(b);
    }
    if (acts.childElementCount) head.append(acts);
    panel.append(head);

    const body = el('div', 'panel-body');
    // 目录路径单独一个 class：手机上它是「一长串没有空格的路径」，不折行就横向溢出
    // （mobile-check 在 390 视口上量到 332 > 294，报的就是这一行）。
    body.append(el('p', 'settings-note files-dir', sec.dir + '（' + area.what + '）'));
    if (!items.length) {
      body.append(el('p', 'settings-note', area.key === 'trash' ? '回收站是空的。' : '这个目录是空的。'));
    } else {
      const wrap = el('div', 'table-wrap');
      const t = el('table', 'table');
      const thead = el('thead');
      const hr = el('tr');
      for (const h of ['名字', '形状', '大小', '修改时间', '操作']) hr.append(el('th', '', h));
      thead.append(hr);
      t.append(thead);
      const tb = el('tbody');
      for (const it of items) tb.append(fileRow(area.key, it));
      t.append(tb);
      wrap.append(t);
      body.append(wrap);
    }
    panel.append(body);
    box.append(panel);
  }
}

function fileRow(areaKey: string, it: any) {
  const tr = el('tr');
  tr.dataset.name = it.name;
  // 名字：残留的加个小字理由，正常的不加（否则一屏全是字）
  const nameTd = el('td', 'mono');
  nameTd.append(el('span', '', it.name));
  if (it.note) nameTd.append(el('div', 'settings-note', it.note));
  tr.append(nameTd);
  const kindTd = el('td');
  kindTd.append(el('span', 'chip' + (it.removable ? ' chip-warn' : ''), it.kind_label || it.kind));
  tr.append(kindTd);
  tr.append(el('td', 'num', humanBytes(it.bytes)));
  const when = el('td', '', it.modified_ms ? relTime(it.modified_ms) : '—');
  if (it.modified_ms) when.title = fmtDateTime(it.modified_ms);
  tr.append(when);

  const op = el('td', 'right');
  if (areaKey === 'trash') {
    if (it.restore_area) {
      const rb = el('button', 'btn btn-sm', '恢复');
      rb.type = 'button';
      rb.title = '恢复到 ' + it.restore_area + ' 目录，原名';
      rb.addEventListener('click', () => restoreTrash(it));
      op.append(rb);
    }
    const pb = el('button', 'btn btn-sm btn-danger', '彻底删');
    pb.type = 'button';
    pb.disabled = !it.removable;
    pb.addEventListener('click', () => deleteOne('trash', it));
    op.append(pb);
  } else {
    const db = el('button', 'btn btn-sm', '删除');
    db.type = 'button';
    db.title = '移进回收站（能恢复）';
    db.addEventListener('click', () => deleteOne(areaKey, it));
    op.append(db);
  }
  tr.append(op);
  return tr;
}

async function deleteOne(area: any, it: any) {
  const hard = area === 'trash';
  const ok = await panelConfirm({
    title: hard ? '彻底删除' : '移进回收站',
    text: hard
      ? it.name + '（' + humanBytes(it.bytes) + '）会被永久删除，恢复不了。'
      : it.name + ' → 回收站。插件/脚本从目录里消失，需要时能从回收站恢复。',
    okLabel: hard ? '彻底删' : '移进回收站',
    danger: hard,
  });
  if (!ok) return;
  await filesPost('/api/files/delete', { area, name: it.name });
}

/** 批量清残留：逐个删，任何一失败就停下并说明（别把「清了一半」显示成全清）。 */
async function cleanupStale(area: any, stale: any[]) {
  const bytes = stale.reduce((n: number, x: any) => n + x.bytes, 0);
  const ok = await panelConfirm({
    title: '清理残留',
    text:
      '要清 ' + stale.length + ' 项（' + humanBytes(bytes) + '）：' +
      stale.map((x: any) => x.name).join('、') +
      '。它们都是面板判定为「用不上」的旧形状拷贝 / 备份 / 孤儿文件，会进回收站，能恢复。',
    okLabel: '清理',
    danger: true,
  });
  if (!ok) return;
  let done = 0;
  for (const it of stale) {
    try {
      await api('/api/files/delete', { method: 'POST', body: { area, name: it.name } });
      done++;
    } catch (e) {
      notify('清到 ' + it.name + ' 停了：' + ((e as Error).message || e), 'err');
      break;
    }
  }
  if (done) notify('清掉 ' + done + ' 项（已在回收站）', 'ok');
  await loadFiles();
}

async function purgeAllTrash(items: any[]) {
  const ok = await panelConfirm({
    title: '清空回收站',
    text: '回收站里 ' + items.length + ' 项（' + humanBytes(items.reduce((n: number, x: any) => n + x.bytes, 0)) + '）会全部永久删除，恢复不了。',
    okLabel: '清空',
    danger: true,
  });
  if (!ok) return;
  let done = 0;
  for (const it of items) {
    try {
      await api('/api/files/delete', { method: 'POST', body: { area: 'trash', name: it.name } });
      done++;
    } catch (e) {
      notify('清到 ' + it.name + ' 停了：' + ((e as Error).message || e), 'err');
      break;
    }
  }
  if (done) notify('永久删除 ' + done + ' 项', 'ok');
  await loadFiles();
}

async function restoreTrash(it: any) {
  try {
    const d = await api('/api/files/restore', { method: 'POST', body: { name: it.name } });
    notify('已恢复到 ' + (d.area || '?') + ' / ' + (d.restored || it.name), 'ok');
    await loadFiles();
    await refresh();
  } catch (e) {
    notify((e as Error).message || '恢复失败', 'err');
  }
}

async function filesPost(path: string, body: any) {
  if (FILES.busy) return;
  FILES.busy = true;
  try {
    await api(path, { method: 'POST', body });
    await loadFiles();
    await refresh();
  } catch (e) {
    notify((e as Error).message || '操作失败', 'err');
    await loadFiles();
  } finally {
    FILES.busy = false;
  }
}

// ---------------------------------------------------------------- 视图

const VIEWS: Record<string, string[]> = {
  dashboard: ['仪表盘', '引擎运行状态与最近活动'],
  plugins: ['插件', '已加载的插件与启停操作'],
  scripts: ['脚本', '第三方脚本：sh / node / bun / python3 / php / 二进制…，手动跑或按计划跑'],
  tasks: ['任务', '定时计划、预算与熔断状态'],
  runs: ['运行记录', '每次派发的耗时与结果，点开看这一次的日志'],
  logs: ['日志', '实时日志流（SSE），最多保留 500 条'],
  files: ['文件管理', '插件目录 / 脚本目录 / 回收站：看清占了什么，手动清理'],
  settings: ['设置', '面板信息、配置与安全'],
};

function setView(name: string) {
  // `plugin:<name>` 是插件自己的界面：一个 iframe，标题用插件注册的那个。
  // `plugin/<name>` 也认（旧版 href 就是斜杠写的，深链进来不能扑空），统一成冒号形式。
  if (typeof name === 'string' && name.startsWith('plugin/')) name = 'plugin:' + name.slice(7);
  const isPlugin = typeof name === 'string' && name.startsWith('plugin:');
  if (!isPlugin) stopDeclaredPage();
  if (!isPlugin && !VIEWS[name]) name = 'dashboard';
  state.view = name;
  const viewKey = isPlugin ? 'plugin' : name;
  // 进设置页时拉一次"装过哪些界面包"（`/api/state` 只带当前来源）。
  // 放在这里而不是 renderSettings 里：那边每 5 秒轮询都会重跑，会变成请求风暴；
  // 也不靠"上次试过的时间戳"来猜 —— 切页本来就该是最新的一份。
  if (viewKey === 'settings') { loadUiPack(); checkUiPackUpdate(false); }
  // 切走日志页就把它的 DOM 倒掉：那几百行只在它可见时才有用，
  // 留着就是让隐藏视图替整个页面背一份节点（回来时 renderLogs() 会按 state.logs 重建）。
  if (viewKey !== 'logs') {
    const lv = $('logs-view');
    if (lv) clear(lv);
  }
  for (const node of document.querySelectorAll<HTMLElement>('.view')) {
    node.classList.toggle('hidden', node.dataset.view !== viewKey);
  }
  for (const a of document.querySelectorAll<HTMLElement>('.nav-item')) {
    const mine = isPlugin ? a.dataset.pluginView === name.slice(7) : a.dataset.view === name;
    if (mine) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (isPlugin) {
    const plugin = name.slice(7);
    const entry = pluginEntries().find((p) => p.name === plugin);
    // 没写 .webui/ 但声明了 views/actions 的插件，这一格由**面板**渲染
    // （表单 + 按钮 + 数据块）；有界面的插件照旧走 iframe。
    const declared = useDeclaredPage(plugin);
    const frame = $('plugin-frame') as HTMLIFrameElement;
    const host = $('plugin-declared');
    if (frame) frame.classList.toggle('hidden', declared);
    if (host) host.classList.toggle('hidden', !declared);
    if (declared) renderPluginDeclared(plugin);
    else openPluginView(plugin);
    $('page-title').textContent = entry ? entry.nav.title : plugin;
    $('page-sub').textContent = (declared ? '面板渲染 · ' : '插件界面 · ') + plugin;
    document.title = (entry ? entry.nav.title : plugin) + ' · 插件面板';
    setSidebar(false);
    return;
  }
  // 换页就收起通知弹层：它挂在顶栏上，留着会挡住新页面的内容。
  const pop = $('notify-pop');
  if (pop && !pop.classList.contains('hidden')) toggleNotify(false);
  if (name === 'scripts') {
    loadScripts().then(renderScripts);
  }
  $('page-title').textContent = VIEWS[name][0];
  $('page-sub').textContent = VIEWS[name][1];
  document.title = VIEWS[name][0] + ' · 插件面板';
  setSidebar(false);
  if (name === 'logs') { renderLogs(); backfillLogs(); }
  if (name === 'runs') { loadRunPlugins(); loadRuns(); }
  if (name === 'dashboard') loadDashboard();
  if (name === 'settings') { renderSettings(); loadConfig(); }
  // 文件管理只在进页面时读一次：它要递归求目录大小（插件目录几百 MB），
  // 塞进 5 秒轮询等于让服务端一直爬盘。
  if (name === 'files') loadFiles();
}

// ---------------------------------------------------------------- 数据

async function refresh() {
  // 重入保护：慢网下一次没回来，5 秒后的定时器又发一轮 ——
  // 四个请求叠两层，而且**回来的顺序**不保证，旧的一轮可能把新的覆盖掉。
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    const data = await api('/api/state');
    state.plugins = data.plugins || [];
    state.disabled = data.disabled || [];
  state.suspended = data.suspended || [];
    // 有文件、没禁用、也没加载起来的插件（带原因）：界面上要能说清为什么。
    state.failed = data.failed || [];
    await loadPluginFiles();
    state.tasks = data.tasks || [];
    // 脚本：任务页与脚本页共用这一份（任务页合并展示、脚本页另有 /api/scripts 的目录信息）
    state.scripts = data.scripts || [];
    // 排队等执行位的运行：任务表末尾的「排队 第 N 位」靠它
    state.pending = data.pending || [];
    state.stats = data.stats || null;
    state.version = data.version || '';
    state.updateJob = data.update || { phase: 'idle' };
  // 界面资源来源（内置 / 界面包）：设置页那块与插件 min_ui 的解释都靠它
  if (data.ui) state.ui = data.ui;
    // 平台：脚本运行时的默认值、自启动的做法、路径示例都要跟着它变。
    state.os = data.os || '';
    state.tz = data.tz || '';
    (globalThis as unknown as { __panelTz?: string }).__panelTz = state.tz;
    // 磁盘余量 + 面板占用（服务端 30 秒缓存好的快照）
    state.disk = data.disk || {};
    // 进程内告警（磁盘满 / 日志写不进库）：每次刷新都重画，数据没了条就自己消失。
    renderAlerts(data.alerts || []);
    state.auth = !!data.auth;
    // 有口令才有「登出」可言；无凭据降级态下按了也没意义，索性不显示。
    $('topbar-logout').classList.toggle('hidden', !state.auth);
    state.loaded = true;
    setText($('version'), 'v' + (state.version || '—'));
    setText($('auth-state'), state.auth ? '令牌已启用' : '未启用令牌');
    // 能读到 /api/state 就说明凭据是通的（请求头或会话 cookie），不用再看 state.token
    showGate(false);
    // 没配令牌就没有「登出」这回事（会话卡是给启用令牌的部署看的）
    $('session-card')?.classList.toggle('hidden', !state.auth);
    banner('');
    render();
    // 侧栏的插件入口跟着这一轮状态重画（插件可能刚注册/刚卸载）
    renderPluginNav();
    maybeShowRuntimeGate(data.runtime);
    // 首次成功读到状态后，跑一次「面板已打开」钩子（清单里声明了 on_panel_open 的插件）。
    // 不 await：检查更新是旁路，不能拖住首屏。
    runPanelOpenHooks();
  } catch (e) {
    if (e instanceof Unauthorized) { stopPolling(); showGate(true, state.token ? '口令不对' : '需要登录'); return; }
    banner('读取面板状态失败：' + ((e as Error).message || e) + '（自动重试中）');
    setConn(false);
  } finally {
    state.refreshing = false;
  }
}

/** 运行记录里出现过的插件名。单独一个接口，因为「已加载的那一页」里不一定有它 ——
 *  插件删掉之后历史行还在，筛选下拉得能列出这些名字，否则那些行永远筛不出来。 */
async function loadRunPlugins() {
  try {
    const d = await api('/api/runs/plugins');
    state.runPlugins = d.plugins || [];
    renderFilterDropdowns();
  } catch (e) { /* 拉不到就退回「只看已加载的插件」，不该把整页搞红 */ }
}

/** 运行记录：游标分页 + **服务端**按插件筛。
 *
 *  为什么筛选要放服务端：原来是在已加载的 50 条里过一遍，筛一个跑得少的插件
 *  直接得到空表 —— 那不是「没跑过」，是「最近 50 条里没有」。
 *  reset=false 时带 before=<最后一行的 id> 取下一页（id 倒序，所以是「更老的」）。 */
async function loadRuns(reset = true) {
  if (state.runsLoading) return;
  state.runsLoading = true;
  try {
    const sort = state.sort.runs;
    const qs = ['limit=50', 'sort=' + sort.key, 'dir=' + (sort.dir > 0 ? 'asc' : 'desc')];
    if (state.fp.runs) qs.push('plugin=' + encodeURIComponent(state.fp.runs));
    // 搜索也走服务端：在已加载的行里搜，「搜不到」和「没有」分不清 —— 和插件筛选同一个病。
    if (state.q.runs) qs.push('q=' + encodeURIComponent(state.q.runs));
    if (!reset && state.runs.length) {
      const last = state.runs[state.runs.length - 1];
      // 按 id 排序时游标就是 id；按别的列排序要用 (值, id) 复合游标，
      // 否则「同一秒里的两条」「同样 500ms 的两条」会重复或漏掉。
      if (sort.key === 'id') qs.push('before=' + last.id);
      else {
        const v = sort.key === 'dur'
          ? (last.ended_at ? last.ended_at - last.started_at : -1)
          : (last as unknown as Record<string, unknown>)[sort.key];
        qs.push('after_v=' + encodeURIComponent(String(v)) + '&after_id=' + last.id);
      }
    }
    const data = await api('/api/runs?' + qs.join('&'));
    const got = data.runs || [];
    state.runs = reset ? got : state.runs.concat(got);
    state.runsTotal = typeof data.total === 'number' ? data.total : state.runs.length;
    if (state.view === 'runs') renderRuns();
  } catch (e) { if (!(e instanceof Unauthorized)) notify('读取运行记录失败', 'err'); }
  finally { state.runsLoading = false; }
}

async function loadDashboard() {
  try {
    const [runs, logs] = await Promise.all([
      api('/api/runs?limit=6'),
      api('/api/logs?limit=6'),
    ]);
    state.dashRuns = runs.runs || [];
    state.dashLogs = (logs.logs || []).slice().reverse();
    if (state.view === 'dashboard') { renderDashRuns(); renderDashLogs(); }
  } catch (e) { if (!(e instanceof Unauthorized)) notify('读取最近活动失败', 'err'); }
}

function render() {
  if (state.frame) cancelAnimationFrame(state.frame);
  state.frame = requestAnimationFrame(() => {
    state.frame = 0;
    renderCards();
    loadHealth();
    renderFirstRun();
    renderPlugins();
    renderFilterDropdowns();
    renderTasks();
    if (state.view === 'scripts') { loadScripts().then(renderScripts); }
    loadNotifications();
    if (state.view === 'runs') renderRuns();
  });
}

async function act(path: string, okMsg: string, body?: any) {
  try {
    // body 可选：采纳建议要 POST {"expr": null}，而大多数动作不带 body
    const d = await api(path, body === undefined ? { method: 'POST' } : { method: 'POST', body });
    // 「本来就没在跑」不是错误，但也别报「已停止」—— 面板现在回 stopped:false + 说明
    // （点一次「停止」就吃一条 400 + WARN，而其实什么都没在跑）。
    notify(d && d.stopped === false ? d.note || '当时没有在跑的任务' : okMsg);
    await refresh();
    if (state.view === 'runs') await loadRuns();
  } catch (e) {
    if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    notify((e as Error).message || '操作失败', 'err');
  }
}



/** 导出 CSV：整表导出，不带筛选（服务端就是 SELECT 整表，简单到没有参数可传）。
 *
 * 要精细查询请用 sqlite3；界面上的筛选只管「看」，不管「导出」——那套筛选导出已经删掉。
 */
function exportCsv(which: string) {
  window.location.href = '/api/export.csv?table=' + (which === 'runs' ? 'runs' : 'logs');
}

// ---------------------------------------------------------------- 运行告警

/** 画顶部那条黄条。数据来自 state.alerts（进程内、不落库）。
 *
 * 为什么要有它：磁盘满 / 日志写不进库这类事**没法落库**（库本身就是坏的），
 * 只留终端上的一句话，人看不到。这里最多显示 3 条，多的折成「还有 N 条」。
 */
function renderAlerts(alerts: any[]) {
  const bar = $('alerts-bar');
  if (!bar) return;
  const list = Array.isArray(alerts) ? alerts : [];
  bar.textContent = '';
  if (list.length === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  list.slice(-3).forEach((a) => {
    const row = el('div', 'alert-row');
    const msg = el('div', 'alert-msg');
    if (a.scope) msg.append(el('span', 'alert-scope', '[' + a.scope + ']'));
    msg.append(document.createTextNode(a.message || ''));
    if (a.count > 1) msg.append(el('span', 'alert-count', ' ×' + a.count));
    row.append(msg);
    bar.append(row);
  });
  if (list.length > 3) bar.append(el('div', 'alert-msg', '还有 ' + (list.length - 3) + ' 条告警'));
  const btn = el('button', 'btn btn-sm alert-clear', '知道了');
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    try {
      await api('/api/alerts/clear', { method: 'POST', body: {} });
    } catch (e) {
      if (e instanceof Unauthorized) { showGate(true, '令牌无效或已过期'); return; }
    }
    renderAlerts([]);
    await refresh();
  });
  bar.append(btn);
}
// ---------------------------------------------------------------- 事件

// ---------------------------------------------------------------- 自绘控件

/** 搜索框：自带清空按钮（浏览器给 type=search 那个 ✕ 各家长得都不一样，已关掉）。 */
function wireSearch(inputId: string, setValue: (v: string) => void, rerender: () => void) {
  const input = $(inputId) as HTMLInputElement;
  const clearBtn = document.querySelector<HTMLElement>('[data-clear="' + inputId + '"]');
  const syncClear = () => { if (clearBtn) clearBtn.hidden = !input.value; };
  input.addEventListener("input", () => {
    setValue(input.value.trim());
    syncClear();
    rerender();
  });
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      input.value = "";
      setValue("");
      syncClear();
      rerender();
      input.focus();
    });
  }
  syncClear();
}

/** 下拉的宿主：挂了 `__close`（收起）和 `__menu`（portal 菜单，挂在 body 上）。 */
type DropdownBox = HTMLElement & { __close?: () => void; __menu?: HTMLElement | null };
let openDropdown: DropdownBox | null = null;

/** 关掉当前打开的自绘下拉。重画表单 / 关弹窗之前必须调：菜单挂在 body 上，
 *  宿主节点一删它就成了孤儿 —— 还看得见，但点了没反应。 */
function closeOpenDropdown() {
  const box = openDropdown;
  openDropdown = null;
  if (box && box.__close) box.__close();
}

const CHEV = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

/**
 * 自绘下拉（listbox）。不用 <select>：原生下拉的展开层、字号、触摸行为在
 * Chrome/Safari/Firefox 和不同 DPI 的设备上完全不一样，样式也管不住。
 * opts: [{ value, label, count }]，value="" 表示「全部」。
 */
function makeDropdown(box: DropdownBox, opts: any[], current: string, onPick: (v: string) => void) {
  // 菜单开着的时候**不重建**：重建会把用户眼前那个菜单变成孤儿（还在 body 上，
  // 但已经和新按钮脱钩），点了也没反应 —— 先关掉，下一轮再建。
  if (openDropdown === box) box.__close && box.__close();
  // 上一轮挂到 body 的菜单要先摘掉，否则每次重渲染都在 body 里留一个孤儿菜单
  if (box.__menu && box.__menu.parentNode) box.__menu.parentNode.removeChild(box.__menu);
  box.__menu = null;
  if (openDropdown && openDropdown !== box) openDropdown.__close && openDropdown.__close();
  clear(box);
  const chosen = opts.find((o: any) => o.value === current) || opts[0];
  const btn = el("button", "dropdown-btn");
  btn.type = "button";
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  const label = el("span", "dropdown-label", chosen.label);
  btn.innerHTML = "";
  btn.append(label);
  btn.insertAdjacentHTML("beforeend", CHEV);

  // 菜单挂到 body 上（fixed 定位）：面板是 overflow:hidden，绝对定位会被裁掉；
  // 抽屉里、表格滚动容器里也一样会被裁，所以统一走 portal。
  const menu = el("ul", "dropdown-menu");
  menu.setAttribute("role", "listbox");
  menu.style.position = "fixed";
  menu.hidden = true;
  let active = -1;

  const items = opts.map((o: any, i: number) => {
    const li = el("li", "dropdown-item");
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(o.value === current));
    li.dataset.value = o.value;
    // 选项可以带 disabled（置灰、点不动：例如「未找到」的运行时）与 detail（行尾灰字：
    // 版本号 / 路径）。disabled 的项**不响应点击**，也不进键盘导航的那个位置感 ——
    // 键盘 Enter 仍会落到它上面，所以 click 里再挡一次，视觉与行为才一致。
    if (o.disabled) {
      li.dataset.disabled = "true";
      li.setAttribute("aria-disabled", "true");
    }
    li.append(el("span", "", o.label));
    // sub：第二行灰字（运行时路径那种长文本）。放同一个 li 里、跨整行，
    // 不然它会把 detail 挤到菜单外面去（2026-12-05 截图里就是歪的）。
    if (o.sub) li.append(el("span", "sub", o.sub));
    if (o.detail) li.append(el("span", "detail", o.detail));
    if (o.count !== undefined) li.append(el("span", "count", String(o.count)));
    li.addEventListener("click", () => {
      if (o.disabled) return;
      onPick(o.value);
      // 单选下拉要**立刻**反映选中项：调用方不一定重画整个表单 ——
      // 计划表单只刷新「短句/预览」那块，不更新触发器就会「选完看着还是旧值」。
      label.textContent = o.label;
      items.forEach((x: any, idx: number) => x.setAttribute("aria-selected", String(idx === i)));
      close();
    });
    li.addEventListener("mouseenter", () => setActive(i));
    menu.append(li);
    return li;
  });

  function setActive(i: number) {
    active = i;
    items.forEach((li: any, idx: number) => li.setAttribute("data-active", String(idx === i)));
  }
  function open() {
    if (openDropdown && openDropdown !== box) openDropdown.__close && openDropdown.__close();
    openDropdown = box;
    box.__menu = menu;
    document.body.append(menu);
    const r = btn.getBoundingClientRect();
    menu.style.left = Math.round(r.left) + "px";
    menu.style.top = Math.round(r.bottom + 6) + "px";
    // 菜单挂到 body 之后 .cfg-select 那套 CSS 管不到它（祖先没了），所以宽度只能在这里定：
    // 有第二行（运行时路径）的选项按内容给，否则长路径会被省略号吃掉、看着「歪」。
    const hasSub = opts.some((o: any) => o && o.sub);
    menu.style.minWidth = hasSub
      ? Math.max(340, Math.round(r.width)) + "px"
      : Math.max(190, Math.round(r.width)) + "px";
    menu.hidden = false;
    // 定位收边：计划表单里的下拉在**居中弹窗**里，靠近底部那几行往下展开会出视口 ——
    // 空间不够就改成向上展开；贴右边缘时也收一下（菜单是 fixed，走出去就点不到了）。
    const mr = menu.getBoundingClientRect();
    let top = r.bottom + 6;
    if (top + mr.height > window.innerHeight - 8) top = Math.max(8, r.top - 6 - mr.height);
    menu.style.top = Math.round(top) + "px";
    if (r.left + mr.width > window.innerWidth - 8) {
      menu.style.left = Math.round(Math.max(8, window.innerWidth - 8 - mr.width)) + "px";
    }
    box.dataset.open = "true";
    btn.setAttribute("aria-expanded", "true");
    setActive(Math.max(0, opts.findIndex((o: any) => o.value === current)));
    document.addEventListener("mousedown", onOutside, true);
  }
  function close() {
    menu.hidden = true;
    if (menu.parentNode) menu.parentNode.removeChild(menu);
    if (openDropdown === box) openDropdown = null;
    box.dataset.open = "false";
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", onOutside, true);
  }
  function onOutside(ev: Event) {
    // 菜单是 portal（挂在 body 上，fixed 定位），所以 box.contains 对它恒为 false ——
    // 只判 box 的话，**按下菜单项的那一刻就把菜单摘掉了**，click 永远发不到 li 上：
    // 表现就是「下拉能开、点不动」。菜单自己也得算「里面」。
    if (ev.target instanceof Node && box.contains(ev.target)) return;
    if (ev.target instanceof Node && menu.contains(ev.target)) return;
    close();
  }

  btn.addEventListener("click", () => (menu.hidden ? open() : close()));
  btn.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (menu.hidden) open();
      else setActive(Math.min(active + 1, items.length - 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      setActive(Math.max(active - 1, 0));
    } else if (ev.key === "Escape") {
      close();
    } else if (ev.key === "Enter" && !menu.hidden && active >= 0) {
      items[active].click();
    }
  });

  box.__close = close;
  box.append(btn, menu);
}

/** 插件筛选下拉：选项来自当前已加载的插件。 */
function renderFilterDropdowns() {
  for (const [view, boxId] of [["tasks", "tasks-plugin-filter"], ["runs", "runs-plugin-filter"]]) {
    const box = $(boxId);
    if (!box) continue;
    // 「全部」上的数字是这一页的行数（任务页=任务数），不是插件数 —— 别让两个数字对不上。
    const opts = [{
      value: "",
      label: "全部插件",
      count: view === "tasks" ? state.tasks.length : undefined,
    }];
    // 运行记录页的选项要**多看一步**：已卸载的插件也会留下历史行，
    // 只列 state.plugins 的话那些行在界面上永远筛不出来。
    const names = view === "runs"
      ? Array.from(new Set([...state.plugins.map((p) => p.name), ...state.runPlugins])).sort()
      : state.plugins.map((p) => p.name);
    for (const name of names) {
      const n = view === "tasks"
        ? state.tasks.filter((t) => t.plugin === name).length
        : undefined;
      opts.push({ value: name, label: name, count: n });
    }
    // sig 里必须带上「当前选中值」：不带的话选完这一项，opts 没变 ⇒ sig 没变 ⇒ 直接跳过重建，
    // 按钮标题就停在旧值上（选了 hello，标题还是「全部插件」）。
    const fp = state.fp as unknown as Record<string, string>;
    const sig = view + "|" + fp[view] + "|" + opts.map((o: any) => o.value + ":" + o.count).join(",");
    if (box.dataset.sig === sig && box.querySelector(".dropdown-btn")) continue;
    box.dataset.sig = sig;
    makeDropdown(box, opts, (state.fp as unknown as Record<string, string>)[view], (v: string) => {
      (state.fp as unknown as Record<string, string>)[view] = v;
      renderFilterDropdowns();
      if (view === "tasks") renderTasks();
      else loadRuns(true);
    });
  }
}

/** 自绘提示气泡：不用 title（原生提示延迟、不可样式化、触摸设备上根本不出现）。 */
let tipTimer = 0;

function showTip(target: Element) {
  const text = target.getAttribute("data-tip");
  const node = $("tip");
  if (!text || !node) return;
  node.textContent = text;
  node.classList.add("show");
  node.setAttribute("aria-hidden", "false");
  const r = target.getBoundingClientRect();
  const tw = node.offsetWidth;
  const th = node.offsetHeight;
  let left = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), window.innerWidth - tw - 8);
  let top = r.top - th - 8;
  if (top < 8) top = r.bottom + 8;
  node.style.left = left + "px";
  node.style.top = top + "px";
}

function hideTip() {
  const node = $("tip");
  if (!node) return;
  node.classList.remove("show");
  node.setAttribute("aria-hidden", "true");
}

function bindTips() {
  document.addEventListener("mouseover", (ev) => {
    const t = ev.target instanceof Element ? ev.target.closest('[data-tip]') : null;
    if (!t) return;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => showTip(t), 140);
  });
  document.addEventListener("mouseout", (ev) => {
    if (ev.target instanceof Element && ev.target.closest('[data-tip]')) {
      clearTimeout(tipTimer);
      hideTip();
    }
  });
  document.addEventListener("focusin", (ev) => {
    const t = ev.target instanceof Element ? ev.target.closest('[data-tip]') : null;
    if (t) showTip(t);
  });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, true);
}

/** 窄屏侧栏是浮层：open 时同时挂遮罩、把汉堡按钮的 aria-expanded 同步过去。 */
function setSidebar(open: boolean) {
  $('sidebar').classList.toggle('open', open);
  $('sidebar-backdrop').hidden = !open;
  $('nav-toggle').setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('nav-open', open);
}

function toggleSidebar() {
  setSidebar(!$('sidebar').classList.contains('open'));
}

function bind() {
  window.addEventListener('hashchange', () => setView(location.hash.slice(1)));

  $('nav-toggle').addEventListener('click', () => toggleSidebar());
  $('sidebar-close').addEventListener('click', () => setSidebar(false));
  $('sidebar-backdrop').addEventListener('click', () => setSidebar(false));
  // Esc 收起浮层侧栏：手机上最常见的「退出去」手势
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && $('sidebar').classList.contains('open')) setSidebar(false);
  });

  // 文件管理页的刷新：这一页不进 5 秒轮询（递归求大小很贵），
  // 所以给一个显式的刷新按钮 —— 在终端里删了东西之后要能立刻看到。
  const frefresh = $('files-refresh') as HTMLButtonElement;
  if (frefresh) {
    frefresh.addEventListener('click', async () => {
      frefresh.disabled = true;
      try {
        await loadFiles();
      } finally {
        frefresh.disabled = false;
      }
    });
  }

  // 任务页「显示已删除」：墓碑行默认藏着，点了才列出来
  $('tasks-show-deleted').addEventListener('click', () => {
    state.showDeleted = !state.showDeleted;
    renderTasks();
  });
  // 手动任务（没有计划的）默认不列：任务页只留真正会自己跑的那几条。
  // 插件页触发的动作仍然能跑，运行记录照旧；想看清单时点开这个开关。
  $('tasks-show-manual').addEventListener('click', () => {
    state.showManual = !state.showManual;
    renderTasks();
  });
  // 任务页来源筛选：插件任务与脚本同表，默认全看。
  for (const b of document.querySelectorAll<HTMLElement>('[data-task-src]')) {
    b.addEventListener('click', () => {
      state.taskSource = (b.dataset.taskSrc as 'all' | 'plugin' | 'script') || 'all';
      for (const x of document.querySelectorAll<HTMLElement>('[data-task-src]')) {
        x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      }
      renderTasks();
    });
  }

  $('theme-toggle').addEventListener('click', () => {
    applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });

  $('refresh-btn').addEventListener('click', async () => {
    const btn = $('refresh-btn') as HTMLButtonElement;
    btn.classList.add('spinning');
    btn.disabled = true;
    try {
      await refresh();
      if (state.view === 'dashboard') await loadDashboard();
      if (state.view === 'runs') await loadRuns();
      if (state.view === 'settings') await loadConfig();
      notify('已刷新');
    } finally {
      btn.classList.remove('spinning');
      btn.disabled = false;
    }
  });

  // 源码编辑器的位置提示 / 跳到行
  const srcText = $("src-text");
  if (srcText) {
    for (const ev of ["input", "click", "keyup", "select"]) srcText.addEventListener(ev, srcPosRefresh);
  }
  const srcGoto = $("src-goto");
  if (srcGoto) {
    srcGoto.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        srcGotoLine();
      }
    });
    srcGoto.addEventListener("change", srcGotoLine);
  }
  // 插件 iframe 自己导航到面板页面时把它提到最外层（见 guardPluginFrame）
  guardPluginFrame();


  wireRuntimeGate();
  $('gate-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const value = ($('token') as HTMLInputElement).value.trim();
    if (!value) return;
    ($('token') as HTMLInputElement).value = '';
    try {
      // 用令牌换一张 HttpOnly 会话票：之后所有请求（含浏览器导航）都靠它，
      // 令牌本身不再落 localStorage、也不进 URL。
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: value }),
      });
      if (!r.ok) throw new Unauthorized();
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      await api('/api/state');
      showGate(false);
      toast('已解锁');
      // 未登录时 logs / runs / settings 的请求全吃了 401，登录后要补一次；
      // 只调 refresh() 的话只有仪表盘会被定时器自动补回来（issue #16 问题 3）。
      await loadCurrentView();
      startPolling();
      streamLogs();
    } catch (e) {
      showGate(true, e instanceof Unauthorized ? '令牌不对' : ((e as Error).message || '连不上面板'));
    }
  });

  // 搜索（自绘清空按钮）
  wireSearch('plugins-search', (v: string) => { state.q.plugins = v; }, renderPlugins);
  wireSearch('tasks-search', (v: string) => { state.q.tasks = v; }, renderTasks);
  // 运行记录的搜索：**先本地过一遍**（打字立刻有反馈），250ms 后再问服务端要准确结果。
  // 只做本地那一步的话，搜到的是「已加载的 50 条里有没有」，不是「有没有」。
  let runsSearchTimer = 0;
  wireSearch('runs-search', (v: string) => {
    state.q.runs = v;
    clearTimeout(runsSearchTimer);
    runsSearchTimer = setTimeout(() => loadRuns(true), 250);
  }, renderRuns);
  $('fu-ok').addEventListener('click', () => {
    const v = ($('fu-token') as HTMLInputElement).value.trim();
    if (v.length < 8) { toast('至少 8 个字符'); $('fu-token').focus(); return; }
    submitFirstRun({ token: v });
  });
  $('fu-token').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); $('fu-ok').click(); }
  });
  $('fu-gen').addEventListener('click', () => submitFirstRun({ generate: true }));
  $('fu-skip').addEventListener('click', () => {
    localStorage.setItem('panel.skipSetup', '1');
    showFirstRun(false);
    toast('好，先在本机用。想设口令：设置 → 安全');
  });
  $('runs-export').addEventListener('click', () => exportCsv('runs'));
  $('log-export').addEventListener('click', () => exportCsv('logs'));
  $('runs-only-failed').addEventListener('change', (ev) => {
    state.onlyFailed = (ev.target as HTMLInputElement).checked;
    renderRuns();
  });

  // 排序
  for (const view of ['tasks', 'runs']) {
    for (const th of document.querySelectorAll<HTMLElement>('#view-' + view + ' th[data-sort]')) {
      th.addEventListener('click', () => {
        const key = th.dataset.sort || '';
        const cur = (state.sort as Record<string, { key: string; dir: number }>)[view];
        // 换列时的默认方向：数值列（#/开始/耗时/预算/下次运行）先给大的 —— 点「耗时」
        // 想看的通常是「最慢的是哪次」，不是「最快的那 50 条」；文本列先给 A→Z。
        const numeric = ['id', 'started_at', 'dur', 'budget_ms', 'next_at', 'runs'].includes(key);
        (state.sort as Record<string, { key: string; dir: number }>)[view] = { key, dir: cur.key === key ? -cur.dir : (numeric ? -1 : 1) };
        if (view === 'tasks') renderTasks();
        else loadRuns(true);
      });
    }
  }

  // 日志
  for (const btn of document.querySelectorAll<HTMLElement>('.seg-item[data-level]')) {
    btn.addEventListener('click', () => {
      state.logLevel = btn.dataset.level || '';
      for (const other of document.querySelectorAll<HTMLElement>('.seg-item[data-level]')) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      searchLogs(true);
    });
  }
  // 来源：面板 / 插件 / 脚本 / HTTP。选了就走服务端查询（和等级一样），
  // 否则只能筛到内存里那几百条，「HTTP 到底堆了多少」根本看不出来。
  for (const btn of document.querySelectorAll<HTMLElement>('.seg-item[data-source]')) {
    btn.addEventListener('click', () => {
      state.logSource = btn.dataset.source || '';
      for (const other of document.querySelectorAll<HTMLElement>('.seg-item[data-source]')) {
        other.setAttribute('aria-pressed', String(other === btn));
      }
      searchLogs(true);
    });
  }
  wireSearch('log-search', (v: string) => { state.logQuery = v; }, () => searchLogs(true));
  $('log-pause').addEventListener('click', (ev) => {
    state.logsPaused = !state.logsPaused;
    (ev.target as HTMLElement).textContent = state.logsPaused ? '继续' : '暂停';
    if (!state.logsPaused) renderLogs();
  });
  $('log-clear').addEventListener('click', () => { state.logs = []; state.logBackfilled = false; state.logRows = []; state.logMode = false; renderLogs(); });

  // 设置页签
  for (const b of document.querySelectorAll<HTMLElement>('[data-tab]')) {
    b.addEventListener('click', () => setSettingsTab(b.dataset.tab || 'general'));
  }
  $('config-save').addEventListener('click', saveConfig);
  // 面板设置表单
  if ($('cfg-form-save')) $('cfg-form-save').addEventListener('click', saveConfigForm);
  if ($('cfg-form-reload')) $('cfg-form-reload').addEventListener('click', loadConfigEditor);
  $('config-format').addEventListener('click', formatConfig);
  // 「重新读取」以前只刷新编辑器里的文本，名字和实际行为不一致（手改文件必须重启才生效）。
  // 现在它真的会让后端把盘上的文件重新读进内存：插件下一句 config() 就能看到。
  $('config-reload').addEventListener('click', async () => {
    try {
      const d = await api('/api/config/reload', { method: 'POST' });
      notify('配置已从磁盘重新载入（' + humanBytes(d.bytes) + '）', 'ok');
    } catch (e) {
      // 文件坏了：内存里的旧配置不动，编辑器里仍显示出问题的文本，方便就地改
      configError(e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '重新读取失败'));
    }
    await loadConfigEditor();
  });
  $('config-copy').addEventListener('click', async () => {
    const text = ($('config-editor') as HTMLInputElement).value;
    if (!text) return notify('没有可复制的内容', 'err');
    try {
      await navigator.clipboard.writeText(text);
      notify('已复制配置内容');
    } catch (_) {
      notify('浏览器不允许写剪贴板', 'err');
    }
  });

  // 抽屉页签 + 源码保存
  for (const b of document.querySelectorAll<HTMLElement>('[data-drawer-tab]')) {
    b.addEventListener('click', () => {
      const tab = b.dataset.drawerTab || '';
      setDrawerTab(tab);
      if (tab === 'source' && state.drawerPlugin) openPluginSource(state.drawerPlugin);
      if (tab === 'config' && state.drawerPlugin) openPluginConfig(state.drawerPlugin);
    });
  }
  $('src-save').addEventListener('click', () => {
    if (state.drawerKind === 'script') saveScriptSource();
    else savePluginSource();
  });
  $('src-reload').addEventListener('click', () => {
    if (state.drawerKind === 'script' && state.drawerScript) openScriptSource(state.drawerScript);
    else if (state.drawerPlugin) openPluginSource(state.drawerPlugin);
  });

  // 脚本
  $('script-new').addEventListener('click', openNewScript);
  $('script-upload-btn').addEventListener('click', () => $('script-upload').click());
  $('script-upload').addEventListener('change', () =>
    uploadFile('script-upload', '/api/scripts/upload', '已上传脚本'));
  // 通知
  $('bell').addEventListener('click', (ev) => { ev.stopPropagation(); toggleNotify(); });
  $('notify-read').addEventListener('click', (ev) => { ev.stopPropagation(); markAllRead(); });
  $('notify-pop').addEventListener('click', (ev) => ev.stopPropagation());
  document.addEventListener('click', () => { if (!$('notify-pop').classList.contains('hidden')) toggleNotify(false); });
  $('restore-file').addEventListener('change', async (ev) => {
    const inp = ev.target as HTMLInputElement;
    const f = inp.files && inp.files[0];
    inp.value = '';
    if (f) await importBackup(f);
  });
  $('new-script-ok').addEventListener('click', createScript);
  // 表单负责写 JSON，这里只负责把 JSON 落成调度表达式（见 submitTaskSchedule）
  $('task-action-save').addEventListener('click', submitTaskSchedule);
  $('task-action-reset').addEventListener('click', () => saveTaskSchedule(''));
  // 页签：点 + ←/→（只在弹窗里、且焦点不在输入控件上时接管，别抢表单的方向键）
  for (const b of document.querySelectorAll<HTMLElement>('[data-ta-tab]')) {
    b.addEventListener('click', () => setTaskTab(b.dataset.taTab || ''));
  }
  $('task-action').addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    const tag = (ev.target instanceof Element && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const order = ['run', 'plan', 'more'];
    const next = order[(order.indexOf(taskActionTab) + (ev.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
    ev.preventDefault();
    setTaskTab(next);
    const tabBtn = document.querySelector<HTMLElement>('[data-ta-tab="' + next + '"]');
    if (tabBtn) tabBtn.focus();
  });
  $('new-script-name').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); createScript(); }
  });
  $('new-script').addEventListener('click', (ev) => {
    if (ev.target instanceof HTMLElement && ev.target.dataset.close) $('new-script').classList.add('hidden');
  });
  $('script-run').addEventListener('click', () => {
    if (state.drawerScript) runScript(state.drawerScript);
  });
  wireSearch('scripts-search', (v: string) => { state.q.scripts = v; }, renderScripts);

  // 新建插件
  $('plugin-new').addEventListener('click', openNewPlugin);
  $('plugin-scan').addEventListener('click', () => scanPlugins());
  $('plugin-upload-btn').addEventListener('click', () => $('plugin-upload').click());
  $('panel-restart').addEventListener('click', restartPanel);
  // 检查更新：手点才 force 查，顶栏 pill 直接带用户去版本那块
  if ($('update-check')) $('update-check').addEventListener('click', () => checkUpdate(true));
  if ($('update-local-go')) {
    $('update-local-go').addEventListener('click', () => {
      const p = (($('update-local-input') as HTMLInputElement).value || '').trim();
      if (!p) { notify('先填一个本机二进制的路径', 'err'); $('update-local-input').focus(); return; }
      stageLocal(p, '', $('update-local-go') as HTMLButtonElement);
    });
  }
  if ($('update-pill')) $('update-pill').addEventListener('click', gotoUpdatePanel);
  $('test-run').addEventListener('click', runTest);
  wireNotify();
  $('notify-retry').addEventListener('click', retryNotify);

  $('panel-logout').addEventListener('click', logoutPanel);
  $('topbar-logout').addEventListener('click', logoutPanel);
  $('plugin-upload').addEventListener('change', () =>
    uploadFile('plugin-upload', '/api/plugins/upload', '已上传插件'));
  // 界面包：上传 → 装上（不启用）；「启用」在列表那一行上单独点
  $('ui-install').addEventListener('click', () => $('ui-upload').click());
  $('ui-upload').addEventListener('change', () => {
    const up = $('ui-upload') as HTMLInputElement;
    const f = up.files && up.files[0];
    if (f) installUiPack(f);
    ($('ui-upload') as HTMLInputElement).value = '';
  });
  $('ui-reset').addEventListener('click', resetUiPack);
  $('new-plugin-ok').addEventListener('click', createPlugin);
  $('new-plugin-name').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); createPlugin(); }
  });
  $('new-plugin').addEventListener('click', (ev) => {
    if (ev.target instanceof HTMLElement && ev.target.dataset.close) $('new-plugin').classList.add('hidden');
  });

  // 抽屉 / 弹窗关闭
  $('drawer').addEventListener('click', (ev) => { if (ev.target instanceof HTMLElement && ev.target.dataset.close) closeDrawer(); });
  $('confirm').addEventListener('click', (ev) => { if (ev.target instanceof HTMLElement && ev.target.dataset.close) settleConfirm(false); });
  $('confirm-ok').addEventListener('click', () => settleConfirm(true));

  // 其余弹窗的「取消 / 点遮罩」统一在这里收。
  // 之前只有 #drawer / #confirm / #clash 各自绑了一份 —— 改计划、新建插件、新建脚本
  // 这三个弹窗的「取消」**根本没人管**，点了毫无反应（不支持取消，点击无效），
  // 只能按回去保存或者刷新页面。现在按 `data-close` 委托，新增弹窗也不用再记得绑。
  // #confirm / #clash 要 resolve 一个 promise，收尾归它们自己，这里跳过。
  const SELF_MANAGED_MODALS = new Set(['confirm', 'clash']);
  const closeTopModal = () => {
    const open = [...document.querySelectorAll('.modal:not(.hidden)')]
      .filter((m) => !SELF_MANAGED_MODALS.has(m.id));
    const m = open[open.length - 1];
    if (!m) return false;
    m.classList.add('hidden');
    return true;
  };
  document.addEventListener('click', (ev) => {
    const t = ev.target instanceof Element ? ev.target : null;
    if (!t || !(t as HTMLElement).dataset.close) return;
    const m = t.closest('.modal');
    if (!m || SELF_MANAGED_MODALS.has(m.id)) return;
    m.classList.add('hidden');
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    closeDrawer();
    settleConfirm(false);
    closeTopModal();
    toggleNotify(false);
    setSidebar(false);
  });
}

// ---------------------------------------------------------------- 启动

/** 老版本把令牌存在 localStorage 里，还把它拼进插件页 URL。
 *  现在换成 HttpOnly 会话 cookie：先把老令牌换成会话票，再从 localStorage 删掉。
 *  删掉之后 api() 不再发 x-panel-token 头，插件页也不用带 ?t= 了。 */
async function migrateLegacyToken() {
  const legacy = localStorage.getItem(TOKEN_KEY);
  if (!legacy) return;
  try {
    const r = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: legacy }),
    });
    if (!r.ok) return; // 换不了就留着，走老的请求头那条路
  } catch {
    return;
  }
  localStorage.removeItem(TOKEN_KEY);
  state.token = '';
}

async function main() {
  initTheme();
  bind();
  bindTips();
  await migrateLegacyToken();
  setView(location.hash.slice(1) || 'dashboard');
  await refresh();
  // 登录后查一次有没有新版：走 6 小时缓存，失败只记在 state.update.error（不弹条）。
  // 不 await：查更新是锦上添花，绝不能拖住首屏。
  checkUpdate(false);
  // 界面包也查一次：这样**顶栏 pill 不用等用户进设置页**才冒出来。
  // 同样不 await；服务端 6 小时缓存，一个页面只查一次。
  checkUiPackUpdate(false);
  // 只在「确实读回了 state 且确实没有口令」时问。读不到 state（401 = 面板有口令但还没登录）
  // 必须走 #gate，否则两个浮层会同时出现（实测撞到）。
  if (state.loaded && state.auth === false && !localStorage.getItem('panel.skipSetup')) {
    showFirstRun(true);
  }
  await loadDashboard();
  if (state.view === 'runs') await loadRuns();
  if (state.view === 'logs') await backfillLogs();
  if (state.view === 'settings') await loadConfig();
  streamLogs();
  startPolling();
}

/** 轮询定时器：401 必须**停** —— 否则一个没登录的页面会每 5 秒打一次 401，
 *  直到标签被关掉（issue #16 问题 2：实测 9 次请求 / 72 秒，日志一直涨）。登录成功再起。 */
let pollTimer = 0;
function startPolling(): void {
  if (pollTimer !== 0) return;
  pollTimer = window.setInterval(() => {
    void refresh();
    if (state.view === 'dashboard') void loadDashboard();
  }, POLL_MS);
}
function stopPolling(): void {
  if (pollTimer === 0) return;
  window.clearInterval(pollTimer);
  pollTimer = 0;
}

/** 当前这一页的数据补一次：未登录时这些请求全吃了 401，登录后得补回来。 */
async function loadCurrentView(): Promise<void> {
  await loadDashboard();
  if (state.view === 'runs') await loadRuns();
  if (state.view === 'logs') await backfillLogs();
  if (state.view === 'settings') await loadConfig();
}



/** 运行时三选一窗口。**只在 node 与 bun 都没有时出现**（服务端 prompt 字段判定），
 *  有任意一个就永远不弹 —— 不下载、不写文件、不打扰。 */
let runtimeGateShown = false;

function showRuntimeGate(show: boolean): void {
  const box = $('runtime-gate');
  if (!box) return;
  box.classList.toggle('hidden', !show);
  if (show) runtimeGateShown = true;
}

/** 按当前探测结果决定要不要弹。只在「这次会话还没弹过」时弹一次。 */
function maybeShowRuntimeGate(rt: Record<string, any> | null | undefined): void {
  if (!rt || runtimeGateShown) return;
  if (rt.prompt !== true) return;
  showRuntimeGate(true);
}

/** 装一份运行时（kind: node / bun）。node 失败时问一句要不要改装 bun。 */
async function installRuntime(kind: 'node' | 'bun', btn: HTMLButtonElement | null): Promise<boolean> {
  const hint = $('rt-hint');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = kind === 'node' ? '下载 node 中…' : '下载 bun 中…'; }
  if (hint) { hint.textContent = '正在下载并校验（几十 MB，慢网要几分钟）…'; hint.className = 'hint'; }
  try {
    const r = await api('/api/runtime/install', { method: 'POST', body: { kind }, write: true });
    toast('已装好 ' + kind + ' ' + (r.version || '') + '（面板托管）');
    if (hint) { hint.textContent = '装好了：' + (r.bin || ''); hint.className = 'hint'; }
    showRuntimeGate(false);
    runtimeGateShown = true;
    await loadRuntimeProbe();
    await refresh();
    void scanPlugins();
    return true;
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (hint) { hint.textContent = msg; hint.className = 'hint hint-err'; }
    // node 装不上 → 问一句要不要改装 bun（不静默换后端，用户要知道自己在跑 bun）。
    if (kind === 'node' && (await askConfirm('node 装不上：\n' + msg + '\n\n改装 bun 试试？', '改装 bun'))) {
      return await installRuntime('bun', btn);
    }
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

/** 「我自己去装」：给各平台的安装命令与官网，不下载。 */
function renderSelfInstall(): void {
  const box = $('rt-self-box');
  if (!box) return;
  clear(box);
  const os = state.os || '';
  const cmd = os === 'macos'
    ? 'brew install node'
    : os === 'windows'
      ? 'winget install OpenJS.NodeJS.LTS'
      : 'curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt install -y nodejs';
  box.append(el('p', 'muted', '装完回来点一下「重新探测」，或者直接刷新页面。'));
  const pre = el('pre', 'settings-code', cmd);
  box.append(pre);
  const a = el('a', 'btn btn-sm', '打开官网下载页');
  (a as HTMLAnchorElement).href = 'https://nodejs.org/zh-cn/download';
  (a as HTMLAnchorElement).target = '_blank';
  (a as HTMLAnchorElement).rel = 'noopener';
  const acts = el('div', 'gate-actions');
  acts.append(a);
  box.append(acts);
  box.classList.remove('hidden');
}

/** 「手动指定路径」：先让服务端验一次 --version，通过才落盘。 */
async function saveRuntimePath(): Promise<void> {
  const input = $('rt-path') as HTMLInputElement;
  const hint = $('rt-hint');
  const bin = input.value.trim();
  if (!bin) { if (hint) { hint.textContent = '先填一个路径'; hint.className = 'hint hint-err'; } return; }
  try {
    const v = await api('/api/runtime/verify', { method: 'POST', body: { bin }, write: true });
    const obj = configObject();
    if (!obj) throw new Error('读不到配置');
    cfgSet(obj, 'plugins.runtime', 'node');
    cfgSet(obj, 'plugins.runtime_bin', bin);
    await api('/api/config', { method: 'PUT', body: { text: JSON.stringify(obj, null, 2) }, write: true });
    toast('已保存，node ' + (v.version || '') + ' 可用');
    showRuntimeGate(false);
    runtimeGateShown = true;
    await loadRuntimeProbe();
    await refresh();
    void scanPlugins();
  } catch (e) {
    if (hint) { hint.textContent = (e as Error).message || String(e); hint.className = 'hint hint-err'; }
  }
}

/** 接线：三颗按钮 + 两个子面板。 */
function wireRuntimeGate(): void {
  $('rt-pick-path')?.addEventListener('click', () => {
    $('rt-path-box')?.classList.remove('hidden');
    $('rt-self-box')?.classList.add('hidden');
    ($('rt-path') as HTMLInputElement)?.focus();
  });
  $('rt-pick-self')?.addEventListener('click', () => {
    $('rt-path-box')?.classList.add('hidden');
    renderSelfInstall();
  });
  $('rt-pick-install')?.addEventListener('click', (ev) => {
    void installRuntime('node', ev.currentTarget as HTMLButtonElement);
  });
  $('rt-path-ok')?.addEventListener('click', () => { void saveRuntimePath(); });
}

main();

/** 上传：单文件或 zip，body 是原始字节（服务端按 ?name= 决定落点）。 */
/** 上传：单文件或 zip，body 是原始字节（服务端按 ?name= 决定落点）。
 *
 * 单文件且**同名已存在**时先问（覆盖 / 重命名 / 取消），并如实说结果：
 *   「已上传：x.js」（新建） / 「已覆盖：x.js」（替换了旧的）
 * zip 没法在客户端预判里面有哪些同名文件，所以照旧带 overwrite=1 —— 但会在提示里
 * 说出「覆盖了 N 个已有文件」，不再含糊。
 */
/** 同名文件的三种选择。
 *
 * 为什么不是「默认覆盖」：上传的本意可能是更新，也可能是手滑。原来默认覆盖，界面只回一句
 * 「已上传」，用户根本不知道内容到底换没换。这里把选择权交回去，三种结果都说清楚：
 * 覆盖（并告诉覆盖了哪个）/ 改名上传（新名字打出来）/ 取消。
 *
 * 返回 `{name, overwrite}`；取消返回 null。
 */
function askClash(info: any): Promise<{ name: string; overwrite: boolean } | null> {
  $('clash-text').textContent =
    info.kind === 'script'
      ? 'scripts/' + info.name + ' 已存在（' + humanBytes(info.existingSize || 0) + '）。要覆盖它、还是换个名字上传？'
      : 'plugins/' + info.name + ' 已存在（' + humanBytes(info.existingSize || 0) + '）。要覆盖它、还是换个名字上传？';
  const field = $('clash-rename-field');
  const input = $('clash-name') as HTMLInputElement;
  field.classList.add('hidden');
  input.value = suggestName(info.name);
  $('clash').classList.remove('hidden');
  return new Promise((resolve) => {
    const done = (v: { name: string; overwrite: boolean } | null) => {
      $('clash').classList.add('hidden');
      $('clash-overwrite').removeEventListener('click', onOverwrite);
      $('clash-rename').removeEventListener('click', onRename);
      $('clash').querySelectorAll('[data-close]').forEach((b) => b.removeEventListener('click', onCancel));
      // 每回同名冲突都会挂一个新的 keydown；以前从不摘，冲突几次就积几个闭包。
      input.removeEventListener('keydown', onInputKey);
      resolve(v);
    };
    const onOverwrite = () => done({ name: info.name, overwrite: true });
    const onRename = () => {
      if (!field.classList.contains('hidden')) {
        const v = input.value.trim();
        if (!/\.js$/i.test(v)) { notify('名字要以 .js 结尾'); return; }
        done({ name: v, overwrite: false });
        return;
      }
      field.classList.remove('hidden');
      input.focus();
      input.select();
    };
    const onCancel = () => done(null);
    $('clash-overwrite').addEventListener('click', onOverwrite);
    $('clash-rename').addEventListener('click', onRename);
    $('clash').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', onCancel));
    const onInputKey = (ev: Event) => {
      if ((ev as KeyboardEvent).key === 'Enter') { ev.preventDefault(); onRename(); }
    };
    input.addEventListener('keydown', onInputKey);
  });
}

/** 重命名建议：`x.js` → `x-2.js`（再撞就 -3、-4…；只看当前列表，够用）。 */
function suggestName(name: string) {
  const m = /^(.*?)(\.js)$/i.exec(name);
  const base = m ? m[1] : name;
  const ext = m ? m[2] : '.js';
  for (let i = 2; i < 100; i++) {
    const cand = base + '-' + i + ext;
    const taken =
      state.files.some((f) => f.name === cand.replace(/\.js$/i, '')) ||
      state.scripts.some((s) => s.name === cand.replace(/\.js$/i, ''));
    if (!taken) return cand;
  }
  return base + '-new' + ext;
}
async function uploadFile(inputId: string, url: any, okPrefix: any) {
  const input = $(inputId) as HTMLInputElement;
  const file = input.files && input.files[0];
  if (!file) return;
  const kind = url.includes('scripts') ? 'script' : 'plugin';
  try {
    let name = file.name;
    let overwrite = 1; // zip 用；单文件若同名会被下面的询问改成 0 或 1
    const isZip = /\.zip$/i.test(name);
    if (!isZip) {
      const stem = name.replace(/\.js$/i, '');
      const hit =
        kind === 'script'
          ? state.scripts.find((s) => s.name === name)
          : state.files.find((f) => f.name === stem);
      if (hit) {
        const choice = await askClash({
          kind,
          name: name,
          existingSize: (hit as { bytes?: number }).bytes || 0,
        });
        if (!choice) { toast('已取消上传'); return; }
        name = choice.name;
        overwrite = choice.overwrite ? 1 : 0;
      } else {
        overwrite = 0; // 新文件：服务端默认不覆盖，明确带上
      }
    }
    const buf = await file.arrayBuffer();
    const resp = await fetch(
      url + '?name=' + encodeURIComponent(name) + (overwrite ? '&overwrite=1' : ''),
      {
        method: 'POST',
        headers: Object.assign(
          { 'x-panel': '1', 'content-type': 'application/octet-stream' } as Record<string, string>,
          state.token ? { 'x-panel-token': state.token } : {},
        ),
        body: buf,
      },
    );
    if (!resp.ok) throw new Error((await resp.text().catch(() => '')).trim() || ('HTTP ' + resp.status));
    const d = await resp.json();
    const list = (d.files || []).join('、');
    const replaced = d.replaced || [];
    let msg;
    if (replaced.length && replaced.length === (d.files || []).length) {
      msg = '已覆盖：' + list;
    } else if (replaced.length) {
      msg = okPrefix + '：' + list + '（其中覆盖了 ' + replaced.join('、') + '）';
    } else {
      msg = okPrefix + '：' + list;
    }
    // 落盘了但**没加载**（min_panel 不够 / 清单坏了 / 加载期报错）：
    // 必须说清楚，否则用户以为「装好了」，点插件才发现是空的。
    const blocked = d.blocked || [];
    if (blocked.length) {
      msg += '；但没加载：' + blocked.map((b: any) => b.name + '（' + b.why + '）').join('，');
      notify(msg + (d.zip ? '（zip）' : ''), 'err');
    } else {
      notify(msg + (d.zip ? '（zip）' : ''), 'ok');
    }
    await refresh();
    if (kind === 'script') await loadScripts();
  } catch (e) {
    notify((e as Error).message || '上传失败', 'err');
  } finally {
    input.value = '';
  }
}
/** 登出：清掉服务端 cookie，回到「需要令牌」那一步。
 *  无状态会话票没有服务端表要删，所以这里只是让浏览器把 cookie 扔掉。 */
async function logoutPanel() {
  if (!(await askConfirm('登出后要重新输入面板令牌才能再进来。继续？', '登出'))) return;
  try {
    await fetch('/api/logout', { method: 'POST', headers: { 'x-panel': '1' } });
  } catch {
    // 服务端不可达也要把本地状态清掉
  }
  state.token = '';
  localStorage.removeItem(TOKEN_KEY);
  showGate(true, '已登出');
}

/** 重启进程：exec 自身，PID 不变。要确认一次 —— 正在跑的任务会断。 */
async function restartPanel() {
  const ok = await askConfirm(
    "重启面板进程？正在跑的任务会中断，之后要手动刷新页面（进程号不变，几秒就回来）。",
    "重启",
  );
  if (!ok) return;
  try {
    await api("/api/restart", { method: "POST" });
    notify("正在重启，3 秒后自动刷新…");
    setTimeout(() => location.reload(), 3000);
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "重启失败"), 'err');
  }
}
