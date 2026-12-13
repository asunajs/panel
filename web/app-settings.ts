// 面板控制台 · 设置区：脚本、插件文件、界面包、运行时探测、选文件弹层、通知渠道。
// ---------------------------------------------------------------- 脚本

async function loadScripts() {
  try {
    const d = await api("/api/scripts");
    state.scripts = d.scripts || [];
    state.scriptMeta = d;
  } catch (e) {
    state.scripts = [];
  }
}

// 脚本运行时（2026-11-14）：脚本 = 第三方程序，面板只保管 + 定时 + 收输出。
// 预设之外的值（php / deno run -A…）是自定义命令串，文件路径拼在最后。
// id 会存进库，所以**不按平台改 id**（改了老记录就对不上）；改的是标签与排序。
// Windows 上 `sh` 默认不存在（要 Git Bash / MSYS2）、`python3` 一般叫 `python`，
// 把这两个说清楚，别让用户配完才发现跑不起来。
function scriptRuntimes() {
  const win = state.os === "windows";
  const list = [
    { value: "sh", label: win ? "sh（需要 Git Bash / MSYS2，默认装没有）" : "sh（shell 脚本）" },
    { value: "node", label: "node（js/ts；ts 走 --experimental-strip-types）" },
    { value: "bun", label: "bun（js/ts 原生）" },
    { value: "python3", label: win ? "python（Windows 上一般叫 python，不是 python3）" : "python3" },
    { value: "php", label: "php" },
    { value: "bin", label: win ? "直接执行（.exe，请上传）" : "直接执行（二进制，请上传）" },
    { value: "@custom", label: "自定义命令…" },
  ];
  if (win) {
    // 默认运行时在 Windows 上是 node（见 defaultScriptRuntime），把它放到第一位
    const i = list.findIndex((r) => r.value === "node");
    list.unshift(list.splice(i, 1)[0]);
  }
  return list;
}

/** 新建脚本的默认运行时：Windows 用 node（sh 通常没有），其它平台用 sh。 */
function defaultScriptRuntime() {
  return state.os === "windows" ? "node" : "sh";
}

let newScriptRuntime = "sh";
let drawerScriptRuntime = "node";

function renderScripts() {
  const body = $("scripts-body");
  if (!body) return;
  const q = state.q.scripts || "";
  const rows = state.scripts.filter((s) => matches(s.name, q) || matches(s.task || s.name, q) || matches(s.cron, q));
  $("scripts-count").textContent = String(state.scripts.length);
  clear(body);
  if (!state.scripts.length) {
    body.append(rowMessage("还没有脚本", 6, "点「上传」放一个第三方脚本（js/ts/py/sh/php/二进制…），或「新建脚本」写一个；排程在「计划」里填"));
    return;
  }
  if (!rows.length) {
    body.append(rowMessage("没有匹配的脚本", 6));
    return;
  }
  for (const s of rows) {
    const tr = el("tr");
    tr.append(td("任务名", "strong", s.task || s.name));
    tr.append(td("文件", "mono dim", s.name));
    tr.append(td("运行时", "mono", s.runtime || "node"));
    tr.append(td("计划", "mono", cronLabel(s.cron || "") || "手动"));
    tr.append(td("预算", "num", humanMs(s.budget_ms)));
    const lastCell = td("上次运行");
    if (!s.last_run) {
      lastCell.append(el("span", "dim", "—"));
    } else {
      lastCell.append(
        pill(s.last_status === "error" ? "pill-err" : "pill-ok", s.last_status === "error" ? "失败" : "成功"),
      );
      lastCell.append(el("span", "mono dim", " " + relTime(s.last_run)));
    }
    tr.append(lastCell);
    tr.append(td("下次运行", "mono dim", s.cron && s.enabled ? fmtDateTime(s.next_at) : "—"));
    const st = td("状态");
    if (!s.exists) st.append(pill("pill-err", "文件缺失"));
    else if (!s.cron) st.append(pill("pill", "手动"));
    else if (s.enabled) st.append(pill("pill-ok", "定时中"));
    else st.append(pill("pill-warn", "已暂停"));
    tr.append(st);
    tr.append(actionsCell([
      ["运行", () => runScript(s.name)],
      ["编辑", () => openScript(s.name)],
      ["删除", () => deleteScript(s.name), "btn-danger"],
    ]));
    tr.addEventListener("click", (ev) => {
      if (ev.target instanceof Element && ev.target.closest('button')) return;
      openScript(s.name);
    });
    body.append(tr);
  }
}

async function openScript(name: string) {
  state.drawerKind = "script";
  state.drawerScript = name;
  const body = openDrawer("脚本 " + name, true);
  setDrawerTab("overview");
  try {
    const d = await api("/api/scripts/" + encodeURIComponent(name));
    clear(body);
    body.append(kvList([
      ["任务名", d.task || d.name],
      ["文件", d.path, true],
      ["运行时", d.runtime || "node"],
      ["大小", humanBytes(d.bytes)],
      ["计划", cronLabel(d.cron) || "手动（只在你点运行时跑）", true],
      ["预算", humanMs(d.budget_ms)],
      ["下次运行", d.cron && d.enabled ? fmtDateTime(d.next_at) : "—"],
      ["状态", d.cron ? (d.enabled ? "定时中" : "已暂停") : "手动"],
    ]));
    body.append(el("p", "settings-note", "脚本是一次外部进程（runtime 见上）：面板只保管、定时、收 stdout/stderr 和退出码，没有 host-api。stdout 进日志 info，stderr 标 error，都带这次 run；退出码非 0 = 失败。"));
    const ops = el("div", "actions");
    const mk = (label: string, fn: () => void, danger?: boolean) => {
      const b = el("button", "btn btn-sm" + (danger ? " btn-danger" : ""), label);
      b.type = "button";
      b.addEventListener("click", fn);
      return b;
    };
    ops.append(
      mk("编辑源码", () => openScriptSource(name)),
      mk("立即运行", () => runScript(name)),
      mk("删除", () => deleteScript(name), true),
    );
    body.append(ops);
  } catch (e) {
    clear(body);
    body.append(el("p", "muted", e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "读取失败")));
  }
}

async function openScriptSource(name: string) {
  state.drawerKind = "script";
  state.drawerScript = name;
  $("script-bar").classList.remove("hidden");
  $("src-save").textContent = "保存";
  setDrawerTab("source");
  $("src-meta").textContent = "读取中…";
  $("src-error").classList.add("hidden");
  try {
    const d = await api("/api/scripts/" + encodeURIComponent(name));
    drawerScriptRuntime = d.runtime || "node";
    // script-bar 上的运行时下拉：预设 + 当前值（自定义命令原样展示，可改回预设）
    const opts = scriptRuntimes().filter((r) => r.value !== "@custom" && r.value !== "bin");
    if (!opts.some((o) => o.value === drawerScriptRuntime)) {
      opts.unshift({ value: drawerScriptRuntime, label: "自定义: " + drawerScriptRuntime });
    }
    makeDropdown($("script-runtime-box"), opts, drawerScriptRuntime, (v) => { drawerScriptRuntime = v; });
    // 和插件源码共用同一个 #src-text：高亮层必须走 setValue，否则它不会重画
    // （直接赋值 value 时，行号与高亮还停在上一个插件的内容上）
    const lang = { js: "js", mjs: "js", cjs: "js", ts: "js", mts: "js", cts: "js", py: "python", sh: "bash", bash: "bash", php: "php" }[
      (name.split(".").pop() || "").toLowerCase()
    ] || "js";
    const hl = window.PanelHL ? window.PanelHL.attach($("src-text") as HTMLTextAreaElement, { lang }) : null;
    ($("src-save") as HTMLButtonElement).disabled = false;
    ($("src-text") as HTMLTextAreaElement).disabled = false;
    if (d.binary) {
      // 二进制：编辑器里显示不了也不该显示（乱码无意义）—— 给一句「重新上传替换」
      if (hl) hl.setValue("");
      ($("src-text") as HTMLInputElement).value = "";
      ($("src-text") as HTMLButtonElement).disabled = true;
      ($("src-save") as HTMLButtonElement).disabled = true;
      ($("script-cron") as HTMLInputElement).value = d.cron || "";
      ($("script-budget") as HTMLInputElement).value = String(Math.round((d.budget_ms || defaultBudgetMs()) / 1000));
      ($("script-enabled") as HTMLInputElement).checked = !!d.enabled;
      $("src-meta").textContent = d.path + " · " + humanBytes(d.bytes) + " · 二进制文件";
      srcError("这是二进制文件，不能在编辑器里改文本 —— 重新上传同名文件替换（cron / 运行时照常可改）");
      return;
    }
    if (hl) hl.setValue(d.source);
    else ($("src-text") as HTMLInputElement).value = d.source;
    ($("script-title") as HTMLInputElement).value = d.title || "";
    ($("script-cron") as HTMLInputElement).value = d.cron || "";
    ($("script-budget") as HTMLInputElement).value = String(Math.round((d.budget_ms || defaultBudgetMs()) / 1000));
    ($("script-enabled") as HTMLInputElement).checked = !!d.enabled;
    $("src-meta").textContent = d.path + " · " + humanBytes(d.bytes);
  } catch (e) {
    srcError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "读取失败"));
  }
}

async function saveScriptSource() {
  const name = state.drawerScript;
  if (!name) return;
  const btn = $("src-save") as HTMLButtonElement;
  btn.disabled = true;
  const seconds = Number(($("script-budget") as HTMLInputElement).value || 0);
  try {
    const d = await api("/api/scripts/" + encodeURIComponent(name), {
      method: "PUT",
      body: {
        source: ($("src-text") as HTMLInputElement).value,
        runtime: drawerScriptRuntime,
        title: ($("script-title") as HTMLInputElement).value.trim(),
        cron: ($("script-cron") as HTMLInputElement).value.trim(),
        budget_ms: Math.max(1, Math.round(seconds)) * 1000,
        enabled: ($("script-enabled") as HTMLInputElement).checked,
      },
    });
    $("src-error").classList.add("hidden");
    $("src-meta").textContent = "已保存 · " + humanBytes(d.bytes);
    notify("已保存 " + name);
    await loadScripts();
    renderScripts();
  } catch (e) {
    srcError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "保存失败"));
  } finally {
    btn.disabled = false;
  }
}

async function runScript(name: string) {
  try {
    const d = await api("/api/scripts/" + encodeURIComponent(name) + "/run", { method: "POST" });
    notify("已触发 " + name + "（run #" + d.run_id + "）", "ok");
    await loadScripts();
    renderScripts();
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "运行失败"), 'err');
  }
}

async function deleteScript(name: string) {
  const ok = await askConfirm(
    "删除脚本「" + name + "」？文件会移到数据目录的 trash（还能找回）。",
    "删除",
  );
  if (!ok) return;
  try {
    await api("/api/scripts/" + encodeURIComponent(name), { method: "DELETE" });
    notify("已删除 " + name);
    closeDrawer();
    await loadScripts();
    renderScripts();
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "删除失败"), 'err');
  }
}

// 名字里的扩展名 → 运行时推断（与面板 infer_runtime 同一张表）。
function inferScriptRuntime(name: string) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (["js", "mjs", "cjs", "ts", "mts", "cts"].includes(ext)) return "node";
  if (ext === "py") return "python3";
  if (ext === "sh" || ext === "bash") return "sh";
  if (ext === "php") return "php";
  return null;
}

let newScriptTouched = false;
let newScriptDropdownPicker: ((rt: string) => void) | null = null;

function openNewScript() {
  $("new-script").classList.remove("hidden");
  $("new-script-hint").classList.add("hidden");
  ($("new-script-name") as HTMLInputElement).value = "";
  newScriptRuntime = defaultScriptRuntime();
  newScriptTouched = false;
  $("new-script-custom").classList.add("hidden");
  ($("new-script-custom") as HTMLInputElement).value = "";
  ($("new-script-task-title") as HTMLInputElement).value = "";
  ($("new-script-cron") as HTMLInputElement).value = "";
  newScriptDropdownPicker = (rt: string) => {
    makeDropdown($("new-script-runtime-box"), scriptRuntimes(), rt, (v) => {
      newScriptRuntime = v;
      newScriptTouched = true;
      $("new-script-custom").classList.toggle("hidden", v !== "@custom");
    });
  };
  newScriptDropdownPicker(newScriptRuntime);
  // 名字带了扩展名、用户又没手动选过运行时 → 自动跟着扩展名走（避免 .py 配 sh）
  $("new-script-name").addEventListener('input', syncRuntimeWithName);
  setTimeout(() => $("new-script-name").focus(), 30);
}

function syncRuntimeWithName() {
  if (newScriptTouched) return;
  const name = ($("new-script-name") as HTMLInputElement).value.trim();
  const inferred = inferScriptRuntime(name);
  if (inferred && inferred !== newScriptRuntime) {
    newScriptRuntime = inferred;
    if (newScriptDropdownPicker) newScriptDropdownPicker(inferred);
    $("new-script-custom").classList.add("hidden");
  }
}

async function createScript() {
  const name = ($("new-script-name") as HTMLInputElement).value.trim();
  const hint = $("new-script-hint");
  const showHint = (m: string) => { hint.textContent = m; hint.className = "hint hint-err"; };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.includes("..")) {
    showHint("名字只允许字母、数字、- _ .，且不能含 ..");
    return;
  }
  let runtime = newScriptRuntime;
  if (runtime === "@custom") {
    runtime = ($("new-script-custom") as HTMLInputElement).value.trim();
    if (!runtime) { showHint("自定义命令不能为空（例：php；文件路径会拼在最后）"); return; }
  }
  const btn = $("new-script-ok") as HTMLButtonElement;
  btn.disabled = true;
  try {
    await api("/api/scripts", {
      method: "POST",
      body: {
        name,
        runtime,
        title: ($("new-script-task-title") as HTMLInputElement).value.trim(),
        cron: ($("new-script-cron") as HTMLInputElement).value.trim(),
      },
    });
    $("new-script").classList.add("hidden");
    notify("已创建 " + name);
    await loadScripts();
    renderScripts();
    await openScript(name);
    await openScriptSource(name);
  } catch (e) {
    showHint(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "创建失败"));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 插件文件（增删改查）


async function loadPluginFiles() {
  try {
    const d = await api("/api/plugins/files");
    state.files = d.files || [];
  } catch (e) {
    state.files = [];
  }
}

async function openPluginSource(name: string) {
  state.drawerKind = 'plugin';
  state.drawerPlugin = name;
  $('script-bar').classList.add('hidden');
  $('src-save').textContent = '保存并重载';
  setDrawerTab("source");
  const ta = $("src-text") as HTMLTextAreaElement;
  ta.value = "";
  $("src-error").classList.add("hidden");
  $("src-meta").textContent = "读取中…";
  try {
    const d = await api("/api/plugins/" + encodeURIComponent(name) + "/source");
    // 高亮 + 行号：textarea 管编辑，下面的 pre 管上色，滚动同步。
    const hl = window.PanelHL ? window.PanelHL.attach(ta, { lang: 'js' }) : null;
    if (hl) hl.setValue(d.source);
    else ta.value = d.source;
    $("src-meta").textContent =
      d.path + " · " + humanBytes(d.bytes) + (d.has_backup ? " · 有上一版备份" : "");
    const goto = $("src-goto") as HTMLButtonElement;
    if (goto) goto.value = "";
    srcPosRefresh();
  } catch (e) {
    srcError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "读取失败"));
  }
}

/// 光标在第几行：用 indexOf 数换行，不做 slice+split —— 52 万字符的文件每敲一键
/// 都 split 一次会分配一万多个小字符串。
function srcCaretLine(ta: HTMLTextAreaElement) {
  const v = ta.value;
  const upto = Math.min(ta.selectionStart, v.length);
  let line = 1;
  let i = v.indexOf("\n");
  while (i !== -1 && i < upto) {
    line += 1;
    i = v.indexOf("\n", i + 1);
  }
  return line;
}

/// 工具条上的「第 N 行 / 共 M 行」。纯文本模式没有行号层，这个就是唯一的位置感。
function srcPosRefresh() {
  const ta = $("src-text") as HTMLTextAreaElement;
  const out = $("src-pos");
  if (!ta || !out) return;
  if (!ta.value) {
    out.textContent = "—";
    return;
  }
  const total = ta.value.split("\n").length;
  out.textContent = "第 " + srcCaretLine(ta) + " 行 / 共 " + total + " 行";
}

/// 跳到第 n 行：把光标放过去并滚到视野里（一万多行的文件靠拖滚动条是没法用的）。
function srcGotoLine() {
  const ta = $("src-text") as HTMLTextAreaElement;
  const box = $("src-goto") as HTMLButtonElement;
  if (!ta || !box || !ta.value) return;
  const n = parseInt(box.value, 10);
  if (!Number.isFinite(n) || n < 1) return;
  const lines = ta.value.split("\n");
  const target = Math.min(n, lines.length);
  let pos = 0;
  for (let i = 0; i < target - 1; i += 1) pos += lines[i].length + 1;
  box.value = String(target);
  ta.focus();
  ta.setSelectionRange(pos, pos);
  // textarea 改选区**不保证**把它滚进视野：先按比例粗滚一次（正文是连续的，
  // 按字符位置的比例估行位置足够准），再把光标行居中收进来。
  const span = Math.max(1, ta.scrollHeight - ta.clientHeight);
  ta.scrollTop = Math.round((pos / Math.max(1, ta.value.length)) * span);
  const lineH = parseFloat(getComputedStyle(ta).lineHeight) || 20;
  ta.scrollTop = Math.max(0, ta.scrollTop - Math.round(ta.clientHeight / 2) + lineH);
  srcPosRefresh();
}

function srcError(msg: string) {
  const box = $("src-error");
  box.textContent = msg;
  box.classList.remove("hidden");
}

/// 保存：后端会「写盘 → 重载」，失败则回滚文件并把旧版本装回去。
async function savePluginSource() {
  const name = state.drawerPlugin;
  if (!name) return;
  const btn = $("src-save") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const d = await api("/api/plugins/" + encodeURIComponent(name) + "/source", {
      method: "PUT",
      body: { source: ($("src-text") as HTMLInputElement).value },
    });
    $("src-error").classList.add("hidden");
    // 只更新元信息，不把编辑器里的内容读回来覆盖 —— 用户刚写完的东西不该被抢走，
    // 而且「保存 → 重新读取」这两个异步动作叠在一起会把随后出现的错误提示吞掉。
    $("src-meta").textContent = "已保存并重载 · " + humanBytes(d.bytes);
    notify("已保存并重载 " + name + "（" + humanBytes(d.bytes) + "）", "ok");
    await refresh();
  } catch (e) {
    srcError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "保存失败"));
  } finally {
    btn.disabled = false;
  }
}

/**
 * 卸载插件：先问一次「它的数据留不留」，像 Windows 卸载程序那样
 * 把要删的和要留的分两栏列出来。
 *
 * 为什么不是简单一句「确定吗」：这个插件的账号、token 都在
 * `<data>/plugin-data/<name>/` 和库里，删了要重新登录。而「彻底清干净」
 * 也是正当需求 —— 所以摊开让用户选，默认选可逆的那一边。
 */
async function deletePlugin(name: string) {
  let info = null;
  try {
    info = await api("/api/plugins/" + encodeURIComponent(name) + "/data");
  } catch (e) {
    // 拿不到数据清单不该挡住卸载：退化成一句普通确认
    if (!(await askConfirm(
      "删除插件「" + name + "」？文件会移到数据目录的 trash（还能找回），它注册的任务一起消失。",
      "删除",
    ))) return;
    return doDeletePlugin(name, true);
  }
  const d = (info && info.data) || {};
  const choice = await askUninstall(name, d);
  if (!choice) return;
  await doDeletePlugin(name, choice.keepData);
}

/** 摊开「会删掉 / 它的数据」，返回 `{keepData}` 或 null（取消）。 */
function askUninstall(name: string, data: Record<string, any>) {
  $("uninstall-title").textContent = "卸载「" + name + "」";
  $("uninstall-lead").textContent =
    "插件代码会移进数据目录的 trash（还能恢复），它注册的任务会一起消失。";

  const gone = $("uninstall-gone");
  clear(gone);
  for (const t of ["插件代码、清单、界面（进 trash，可恢复）", "它注册的定时任务"]) {
    gone.append(el("li", "", t));
  }

  const list = $("uninstall-data");
  clear(list);
  const has = data && !data.empty;
  $("uninstall-data-empty").classList.toggle("hidden", !!has);
  list.classList.toggle("hidden", !has);
  if (has) {
    for (const t of String(data.summary || "").split("、").filter(Boolean)) {
      list.append(el("li", "", t));
    }
  }
  const keepBox = $("uninstall-keep") as HTMLInputElement;
  keepBox.checked = true; // 默认保留：可逆
  const hint = $("uninstall-keep-hint") as HTMLElement;
  const sync = () => {
    hint.textContent = keepBox.checked
      ? "保留：下次装回来还是原来的账号和配置。"
      : "不保留：配置目录、状态记录、它建的表都会删掉，找不回来。";
    hint.className = "hint" + (keepBox.checked ? "" : " hint-err");
  };
  sync();
  keepBox.onchange = sync;
  // 没有数据时这个开关没意义，禁用比留着让人困惑好
  keepBox.disabled = !has;

  const ok = $("uninstall-ok") as HTMLButtonElement;
  ok.textContent = has ? "卸载" : "卸载";
  $("uninstall").classList.remove("hidden");
  return new Promise<{ keepData: boolean } | null>((resolve) => {
    const done = (v: any) => {
      $("uninstall").classList.add("hidden");
      ok.removeEventListener("click", onOk);
      $("uninstall").querySelectorAll("[data-close]").forEach((b) => b.removeEventListener("click", onCancel));
      document.removeEventListener("keydown", onKey);
      resolve(v);
    };
    const onOk = () => done({ keepData: keepBox.checked });
    const onCancel = () => done(null);
    const onKey = (ev: Event) => {
      if ((ev as KeyboardEvent).key === "Escape") { ev.preventDefault(); done(null); }
      else if ((ev as KeyboardEvent).key === "Enter" && !(ev.target instanceof HTMLInputElement)) { ev.preventDefault(); onOk(); }
    };
    ok.addEventListener("click", onOk);
    $("uninstall").querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", onCancel));
    document.addEventListener("keydown", onKey);
  ok.focus();
  });
}

async function doDeletePlugin(name: string, keepData: boolean) {
  try {
    const q = keepData ? "" : "?keep_data=0";
    const d = await api("/api/plugins/" + encodeURIComponent(name) + q, { method: "DELETE" });
    const kept = d && d.data ? d.data.kept !== false : true;
    let msg = "已卸载 " + name + (d.moved_to ? "（副本在 trash）" : "");
    if (!kept && d.data) {
      const bits = [];
      if (d.data.files) bits.push(d.data.files + " 个配置文件");
      if (d.data.state_keys) bits.push(d.data.state_keys + " 条状态");
      if (d.data.tables && d.data.tables.length) bits.push(d.data.tables.length + " 张表");
      msg += bits.length ? "，数据已清除（" + bits.join("、") + "）" : "，数据已清除";
    } else if (kept) {
      msg += "，数据保留";
    }
    notify(msg, "ok");
    closeDrawer();
    await refresh();
  } catch (e) {
    notify(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "删除失败"), "err");
  }
}

function openNewPlugin() {
  $("new-plugin").classList.remove("hidden");
  $("new-plugin-hint").classList.add("hidden");
  ($("new-plugin-name") as HTMLInputElement).value = "";
  setTimeout(() => $("new-plugin-name").focus(), 30);
}

async function createPlugin() {
  const name = ($("new-plugin-name") as HTMLInputElement).value.trim();
  const hint = $("new-plugin-hint");
  const showHint = (m: string) => { hint.textContent = m; hint.className = "hint hint-err"; };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.includes("..")) {
    showHint("名字只允许字母、数字、- _ .，且不能含 ..");
    return;
  }
  const btn = $("new-plugin-ok") as HTMLButtonElement;
  btn.disabled = true;
  try {
    await api("/api/plugins", { method: "POST", body: { name } });
    $("new-plugin").classList.add("hidden");
    notify("已创建 " + name);
    await refresh();
    showPlugin(name);
    openPluginSource(name);
  } catch (e) {
    showHint(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "创建失败"));
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- 设置：界面包
//
// 干什么：让「只改了前端」的改动不必重发整个二进制。装一包 300 KB 的 zip，
// 应用后刷新即生效 —— 不换 `panel` 二进制、不重启进程。
//
// 规则只有一条要记住：**包的 `panel` 必须与当前面板版本精确相同**。面板一升级，
// 旧包自动失效、回到内置（内置那份就是新版本带的界面），用户不需要额外做什么。

/// 面板页自己的确认框（`.modal` 那套，和 #clash 同观感）。
///
/// ⚠ 别用 `PanelUI.confirm()`：那是**插件页**的套件（`/ui.js`），面板首页根本没引它，
/// 调了就是 `PanelUI is not defined` —— async 函数里抛的话连报错都看不到，
/// 表现成「点了按钮没反应」。
function panelConfirm(opts: any) {
  const o = opts || {};
  const wrap = el('div', 'modal ui-confirm');
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const back = el('div', 'modal-backdrop');
  const card = el('div', 'modal-card');
  card.append(el('h2', '', o.title || '确认'));
  if (o.text) card.append(el('p', 'muted', o.text));
  const acts = el('div', 'actions');
  const cancel = el('button', 'btn', o.cancelLabel || '取消');
  cancel.type = 'button';
  const ok = el('button', 'btn ' + (o.danger ? 'btn-danger' : 'btn-primary'), o.okLabel || '确定');
  ok.type = 'button';
  acts.append(cancel, ok);
  card.append(acts);
  wrap.append(back, card);
  document.body.append(wrap);
  return new Promise((resolve) => {
    const done = (v: any) => {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      resolve(v);
    };
    const onKey = (ev: Event) => {
      if ((ev as KeyboardEvent).key === 'Escape') { ev.preventDefault(); done(false); }
      else if ((ev as KeyboardEvent).key === 'Enter') { ev.preventDefault(); done(true); }
    };
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    back.addEventListener('click', () => done(false));
    document.addEventListener('keydown', onKey);
    ok.focus();
  });
}

/// 装完之后**不自动启用**：多一步让人看清"装了什么"，装坏了也不至于当场换脸。
async function installUiPack(file: File) {
  const status = $("ui-status");
  if (status) status.textContent = "正在上传…";
  try {
    const buf = await file.arrayBuffer();
    const resp = await fetch("/api/ui/install", {
      method: "POST",
      headers: Object.assign(
        { "x-panel": "1", "content-type": "application/octet-stream" } as Record<string, string>,
        state.token ? { "x-panel-token": state.token } : {},
      ),
      body: buf,
    });
    const text = await resp.text().catch(() => "");
    if (!resp.ok) throw new Error(text.trim() || "HTTP " + resp.status);
    const d = JSON.parse(text);
    if (status) status.textContent = "已装上 " + d.version + "（还没启用）";
    toast("界面包 " + d.version + " 已装上，点这一行的「启用」生效");
    await loadUiPack();
  } catch (e) {
    if (status) status.textContent = "装不上：" + (e as Error).message;
    toast("界面包装不上：" + (e as Error).message, true);
  }
}

async function activateUiPack(version: string) {
  try {
    const d = await api("/api/ui/activate", { method: "POST", body: { version }, write: true });
    state.ui = d.current || state.ui;
    toast("已启用界面包 " + version + "，刷新页面即见");
    await loadUiPack();
  } catch (e) {
    toast("启用失败：" + (e as Error).message, true);
  }
}

async function resetUiPack() {
  // 依赖这个包的插件在切回内置后会按 `min_ui` 停用 —— 先说清，再让人决定。
  const dep = (state.plugins || []).filter((p) => {
    const need = p.min_ui || "";
    return need !== "" && state.ui && state.ui.source === "pack";
  });
  if (dep.length) {
    const ok = await panelConfirm({
      title: "回到内置界面？",
      text: "有 " + dep.length + " 个插件声明了界面共用件版本（" +
        dep.map((p) => p.name).join("、") + "）。回到内置后它们可能按 min_ui 停用。",
      okLabel: "仍然回到内置",
    });
    if (!ok) return;
  }
  try {
    const d = await api("/api/ui/reset", { method: "POST", body: {}, write: true });
    state.ui = d.current || { source: "builtin" };
    toast("已回到内置界面");
    await loadUiPack();
  } catch (e) {
    toast("重置失败：" + (e as Error).message, true);
  }
}

/// 问一次面板仓：有没有给**当前面板版本**的界面包（6 小时缓存，服务端管）。
/// 失败不吵：断网/被墙/没有包都只是「这次不知道」。
async function checkUiPackUpdate(force: boolean) {
  try {
    state.uiLatest = await api('/api/ui/check' + (force ? '?force=1' : ''));
  } catch (e) {
    state.uiLatest = { available: false, error: (e as Error).message || '查不到' };
  }
  // 两处都要重画：设置页那一块，以及**顶栏 pill**（它可能正是靠这条才冒头的）。
  // 只画一块的话，结论回来了但入口一直不出现。
  renderUiPack();
  renderUpdate();
}

/// 一键应用：下载 → 校验（sha256 由安装接口对内联 url 的 https 通道兜着）→ 装 → 启用。
async function applyUiPackUpdate() {
  const u: Record<string, any> = (state.uiLatest as Record<string, any>) || {};
  if (!u.available || !u.url) return;
  const ok = await panelConfirm({
    title: '应用界面包 ' + u.version + '？',
    text: '只换前端资源，不动二进制、不重启。装完会立刻启用，刷新页面即见。',
    okLabel: '应用',
  });
  if (!ok) return;
  const status = $('ui-status');
  if (status) status.textContent = '正在下载 ' + u.version + '…';
  try {
    const d = await api('/api/ui/install', { method: 'POST', body: { url: u.url }, write: true });
    await api('/api/ui/activate', { method: 'POST', body: { version: d.version }, write: true });
    if (status) status.textContent = '已启用 ' + d.version + '，刷新页面即见';
    toast('界面包 ' + d.version + ' 已启用，刷新页面即见');
    state.uiLoaded = false;
    await loadUiPack();
  } catch (e) {
    if (status) status.textContent = '应用失败：' + (e as Error).message;
    toast('应用失败：' + (e as Error).message, true);
  }
}

async function loadUiPack() {
  try {
    const d = await api("/api/ui");
    state.ui = (d && d.current) || (state.ui || { source: "builtin" });
    state.uiInstalled = (d && d.installed) || [];
    state.uiLoaded = true;
    if ($("ui-status")) $("ui-status").textContent = "";
    // 换过包之后顶栏 pill 的判据也变了（`state.ui.version` 参与比较），一起重画。
    renderUpdate();
  } catch (e) {
    // 失败**不置位** loaded：下一次进设置页会重试（10 秒节流见 renderSettings）
    if ($("ui-status")) $("ui-status").textContent = "查不到界面包：" + (e as Error).message;
  }
  renderUiPack();
}

function renderUiPack() {
  const cur = state.ui || { source: "builtin" };
  const now = $("ui-current");
  if (now) {
    now.textContent = cur.source === "pack" ? "界面包 " + (cur.version || "?") : "内置（" + (cur.version || state.version) + "）";
  }
  const note = $("ui-current-note");
  if (note) {
    note.textContent = cur.source === "pack"
      ? "给面板 " + (cur.panel || "?") + " · " + (cur.files || 0) + " 个文件"
      : "编在二进制里，跟着面板版本走";
  }
  const box = $("ui-list");
  if (!box) return;
  clear(box);
  // 先摆「有新界面包」那一行（来自面板仓的 ui-* release，6 小时缓存）
  const latest = state.uiLatest || {};
  // 已经装过那一版就**不再提示"应用"**：下面那行「启用」才是该点的按钮，
  // 否则同一个版本会在列表里出现两次（一次「应用」、一次「启用」），看着像两个东西。
  const alreadyInstalled = (state.uiInstalled || []).some((it) => it.version === latest.version);
  if (latest.available && latest.version !== (cur.version || "") && !alreadyInstalled) {
    const row = el("div", "ui-pack-row ui-pack-new");
    const label = el("div", "ui-pack-label");
    label.append(el("code", "", latest.version));
    label.append(el("span", "cfg-unit", " 面板仓里的新版界面包" + (latest.size ? " · " + humanBytes(latest.size) : "")));
    row.append(label);
    const acts = el("div", "cfg-inline");
    const b = el("button", "btn btn-sm btn-primary", "应用");
    b.type = "button";
    b.addEventListener("click", applyUiPackUpdate);
    acts.append(b);
    row.append(acts);
    box.append(row);
  } else if (latest.error) {
    box.append(el("p", "settings-note", "查不到新版界面包（" + latest.error + "）"));
  }
  const list = state.uiInstalled || [];
  if (list.length === 0) {
    box.append(el("p", "settings-note", "还没装过界面包。"));
    return;
  }
  for (const it of list) {
    const row = el("div", "ui-pack-row");
    const label = el("div", "ui-pack-label");
    label.append(el("code", "", it.version));
    label.append(el("span", "cfg-unit",
      it.error ? "（这个包装不上：" + it.error + "）"
        : (it.panel ? " 给面板 " + it.panel : "") + (it.files ? " · " + it.files + " 个文件" : "")));
    row.append(label);
    const acts = el("div", "cfg-inline");
    if (it.active) {
      acts.append(el("span", "cfg-unit", "正在使用"));
    } else if (it.usable === false) {
      acts.append(el("span", "cfg-unit", "版本不匹配，不能启用"));
    } else {
      const b = el("button", "btn btn-sm", "启用");
      b.type = "button";
      b.addEventListener("click", () => activateUiPack(it.version));
      acts.append(b);
    }
    row.append(acts);
    box.append(row);
  }
}

/// 顶栏那个 pill 也认「只有界面包可用」：面板没新版时，别把这条渠道藏起来。
// ---------------------------------------------------------------- 设置

const SETTINGS_TABS = ["general", "config", "security", "notify", "data"];

function setSettingsTab(name: string) {
  if (!SETTINGS_TABS.includes(name)) name = "general";
  state.settingsTab = name;
  for (const b of document.querySelectorAll<HTMLElement>("[data-tab]")) {
    b.setAttribute("aria-selected", String(b.dataset.tab === name));
  }
  for (const t of SETTINGS_TABS) $("tab-" + t).classList.toggle("hidden", t !== name);
  if (name === "config") loadConfigEditor();
  if (name !== "config") renderSettings();
  if (name === "notify") renderNotifyTab();
}

/// 顶栏刷新按钮用：只把配置读回来，不切页签。
async function loadConfig() {
  await loadConfigEditor();
}

/// 面板设置表单：按功能分组，一行一个键。
///
/// 需要改的部署项有绑定端口、地址、x-forwarded-for 等，按功能分组、直接给表单。
/// 以前只有一个 config.json 文本框，想改端口得知道键名、记得它是 `server.bind`
/// 还能不能缺省。
///
/// 这里只列**面板自己认得**的键；插件用的键一律留在下面的「高级：config.json」里，
/// 保存时按「读原文 → 改表单管的键 → 写回原文」走，别人的键一个都不会丢。
const CFG_GROUPS: { title: string; note?: string; extra?: string; fields: Record<string, any>[] }[] = [
  {
    title: '服务',
    note: '改了端口要重启；下面两个开关保存即生效',
    fields: [
      {
        path: 'server.bind',
        label: '监听地址',
        kind: 'text',
        placeholder: '127.0.0.1:3030',
        help: 'host:port。没有令牌时只准绑回环地址；要对局域网开放，得先设令牌再写 0.0.0.0:3030。',
        restart: true,
      },
      {
        path: 'server.trust_xff',
        label: '信任 X-Forwarded-For',
        kind: 'bool',
        help: '放在反向代理后面才打开。开了以后 HTTP 错误日志记真实客户端 IP；默认关——这个头谁都能伪造，信了等于让攻击者往日志里写假 IP。',
      },
      {
        path: 'server.allow_any_host',
        label: '接受任意 Host',
        kind: 'bool',
        help: '只给「同机反代 + 没设令牌」的场景用（等同 PANEL_ALLOW_ANY_HOST=1）。平时别开，那会放开 DNS rebinding 防护。',
      },
    ],
  },
  {
    title: '网络',
    note: '出站代理：插件拉 GitHub 那些要走它',
    fields: [
      {
        path: 'net.proxy',
        label: '出站代理（HTTP）',
        kind: 'text',
        placeholder: 'http://127.0.0.1:7890',
        help: '留空 = 直连。填 http:// 或 https:// 的正向代理（socks 没编进来）。保存即生效，插件的 host.fetch 和面板自己的检查更新都走它。',
      },
      {
        path: 'net.prefix',
        label: '前缀代理（GitHub 镜像）',
        kind: 'text',
        placeholder: 'https://gh-proxy.com/',
        help: '不是正向代理：把 URL 拼在前缀后面，只对下面那些站点生效。国内拉 GitHub 直连常是 4 秒超时，填这类镜像就能通（如 https://gh-proxy.com/）。留空 = 关。',
      },
      {
        path: 'net.prefix_hosts',
        label: '前缀代理适用站点',
        kind: 'text',
        placeholder: 'github.com, api.github.com, raw.githubusercontent.com',
        help: '逗号分隔；留空 = 默认那组 GitHub 域名（github.com / api.github.com / raw.、objects.、codeload.、gist.）。写 .github.com 可覆盖所有子域。',
      },
    ],
  },
  {
    title: '运行',
    note: '',
    fields: [
      {
        path: 'run.tz',
        label: '调度时区',
        kind: 'text',
        placeholder: 'Asia/Shanghai',
        help: 'cron 按这个时区解释，默认北京时间（Asia/Shanghai）。填 IANA 名称，如 UTC / America/New_York；留空 = 默认。改了要重启面板生效 —— 插件与脚本子进程也按它算本地时间。',
      },
      {
        path: 'run.budget_ms',
        label: '单次运行预算',
        kind: 'seconds',
        help: '默认 300 秒（允许 1 秒–上限）。单条任务在「任务 → ⋯ → 计划 → 单次预算」里单独改，改完不会被插件重载冲掉。',
      },
      {
        path: 'run.budget_max_ms',
        label: '单次运行上限',
        kind: 'seconds',
        max: 43200,
        placeholder: '5400',
        help: '默认 5400 秒（90 分钟），可调到 12 小时。这是**所有任务的天花板**：插件建议的预算超过它会被夹住（日志里有 warn）。账号要跑很久的任务（看视频那类节奏等待）把它调大 —— 上限太小，插件只能把间隔压紧来赶时间。',
      },
      {
        path: 'run.queue_max',
        label: '排队上限',
        kind: 'int',
        unit: '条 / 插件',
        min: 1,
        placeholder: '32',
        help: '插件忙的时候，后来的运行默认排队（不再 409）。排到这么多才拒绝。',
      },
      {
        path: 'run.queue_wait_ms',
        label: '单条最长排队',
        kind: 'seconds',
        max: 86400,
        placeholder: '14400',
        help: '默认 14400 秒（4 小时）。等这么久还没轮到就丢掉，并记一条 warn —— 静默丢才是真事故。'
          + ' 8 个号 × 20 分钟要 140 分钟，所以默认给 4 小时；号再多就往上调。',
      },
    ],
  },
  {
    title: '插件运行时',
    note: '改了下一次运行生效（任务与界面请求都是新起的进程）',
    // 顶部状态区：有 node 或 bun 时只如实显示用的是哪个；都没有才给三颗按钮。
    extra: 'runtime-status',
    fields: [
      {
        path: 'plugins.runtime',
        label: '运行时',
        kind: 'select',
        // 选项由 /api/runtime/probe 现填（见 renderRuntimeFields）：这里只标「该用下拉」，
        // 值域是 node / bun / __custom__。
        options: [],
        placeholder: 'node',
        help: 'node / bun = 用机器上装的那个；面板不再自带引擎（llrt 已于 2026-12-07 下线）。最低版本 node 20.6 / bun 1.1，低了不拦、只标注。其它名字按 node 语法跑，不兼容的后果自负。',
      },
      {
        path: 'plugins.runtime_bin',
        label: '运行时路径',
        kind: 'path',
        placeholder: '留空 = 自动找',
        help: '这一个是**当前运行时**的路径（选别的运行时不用改它）。留空按 PATH → /opt/homebrew/bin → /usr/local/bin → ~/.volta/bin → ~/.bun/bin 找；面板由 launchd / systemd 拉起时 PATH 很小，找不到就点「选择…」挑。',
      },
    ],
  },
  {
    title: '日志',
    note: '清理每小时跑一次（整点之外的固定分钟），改了下轮生效',
    fields: [
      {
        path: 'log.keep',
        label: '日志保留',
        kind: 'int',
        unit: '条',
        min: 100,
        placeholder: '20000',
        help: '上限。默认 2 万条；面板日志、插件日志、脚本日志各算一条，HTTP 错误日志也在里面。',
      },
      {
        path: 'log.keep_low',
        label: '日志回落到',
        kind: 'int',
        unit: '条',
        min: 100,
        placeholder: '10000',
        help: '到上限就一次裁到这个数（默认上限的一半）。腾出的空间够攒很久，不会每轮删一条、写一条。',
      },
      {
        path: 'log.http_per_min',
        label: 'HTTP 错误日志上限',
        kind: 'int',
        unit: '条 / 分钟',
        min: 0,
        placeholder: '0',
        help: '0 = 不限。有人扫端口时这些行是证据也是噪音：设一个数，前 N 条照记、超出的丢弃。',
      },
    ],
  },
  {
    title: '数据',
    note: '',
    fields: [
      {
        path: 'runs.keep',
        label: '运行记录保留',
        kind: 'int',
        unit: '条',
        min: 100,
        placeholder: '20000',
        help: '默认 2 万条。按天算：一天跑 500 次能存 40 天。',
      },
      {
        path: 'plugins.max_bytes',
        label: '单个插件源码上限',
        kind: 'mb',
        unit: 'MB',
        min: 1,
        placeholder: '8',
        help: '默认 8 MB（允许 64 KB–64 MB）。装插件时超过就直接拒绝，不截断。',
      },
    ],
  },
];

/// 从 JSON 里按 `a.b` 取（没有就 undefined）。
function cfgGet(obj: any, path: string) {
  return path.split('.').reduce((o: any, k: string) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

/// 按 `a.b` 写；`value === undefined` 表示删掉这个键（表单清空 = 回到默认）。
function cfgSet(obj: any, path: string, value: any) {
  const keys = path.split('.');
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== 'object') {
      if (value === undefined) return; // 本来就没有，不用删
      cur[k] = {};
    }
    cur = cur[k];
  }
  const last = keys[keys.length - 1];
  if (value === undefined) delete cur[last];
  else cur[last] = value;
}

/// 把 config.json 的文本解析成对象（坏了就给空对象 + 报错行）。
function configObject() {
  try {
    return JSON.parse(($('config-editor') as HTMLInputElement).value || '{}');
  } catch (e) {
    configError('现有 config.json 不是合法 JSON，先修好它：' + (e as Error).message);
    return null;
  }
}


// ---------------------------------------------------------------- 设置：运行时探测
//
// 「运行时」下拉的选项与「运行时路径」下面那行结论都来自 GET /api/runtime/probe：
// 面板按**真实查找顺序**把每个候选跑一遍 `<bin> --version`（服务端缓存 30 秒），界面不做版本判断 ——
// 门槛、是否满足、给人看的那句话都由面板算好（min / ok / note），
// 两边各写一套比较迟早对不上。
//
// 探测回来之前：下拉只有「自定义…」，版本行写「正在探测…」（不编假结论）。
/** 运行时探测的缓存（`/api/runtime/probe` 的返回）。 */
interface RuntimeProbe { data: Record<string, any> | null; loading: boolean; error: string }
let RUNTIME_PROBE: RuntimeProbe = { data: null, loading: false, error: '' };
/// 「运行时」下拉选「自定义…」时表单里的标记（只是界面状态，不写进 config.json）。
const RUNTIME_CUSTOM = '__custom__';
/// 候选里不含自定义写法时，服务端返回的空列表要让用户至少看到这几项。
const RUNTIME_FALLBACK = ['node', 'bun'];

/// 拉一次探测结果。设置页渲染前调 —— 30 秒缓存，连拉几次也只起一轮子进程。
async function loadRuntimeProbe() {
  if (RUNTIME_PROBE.loading) return;
  RUNTIME_PROBE.loading = true;
  try {
    const d = await api('/api/runtime/probe');
    RUNTIME_PROBE = { data: d.data || null, loading: false, error: '' };
  } catch (e) {
    RUNTIME_PROBE = { data: null, loading: false, error: e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '探测失败') };
  }
}

/// 门槛去掉尾部 .0：`20.6.0` → `20.6`、`1.1.0` → `1.1`。
function shortVer(v: any): string {
  return String(v || '').replace(/(\.0)+$/, '');
}

/// 版本行那一句：`node v24.16.0 ✓ 满足 ≥ 20.6` / `node v18.0.0 ⚠ 需要 ≥ 20.6` / `未找到`。
/// 返回 { text, cls }：cls 只决定颜色（ok / warn / dim）。
function runtimeVerdictLine(rt: Record<string, any> | null, bin: string) {
  if (!rt) {
    if (RUNTIME_PROBE.loading) return { text: '正在探测…', cls: 'dim' };
    if (RUNTIME_PROBE.error) return { text: '探测失败：' + RUNTIME_PROBE.error, cls: 'warn' };
    if (bin) return { text: '（' + bin + '）还没探测过', cls: 'dim' };
    return { text: '未找到', cls: 'warn' };
  }
  if (!rt.found) return { text: '未找到 · ' + (rt.bin || rt.name) + (rt.note ? '（' + rt.note + '）' : ''), cls: 'warn' };
  const head = rt.name + ' ' + (rt.version ? 'v' + rt.version : '（版本未知）');
  // 门槛由后端算，界面只负责排版。
  const min = shortVer(rt.min);
  if (rt.ok) return { text: head + ' ✓ 满足' + (min ? ' ≥ ' + min : ''), cls: 'ok' };
  if (min) return { text: head + ' ⚠ 需要 ≥ ' + min, cls: 'warn' };
  return { text: head + ' · ' + (rt.note || '不可用'), cls: 'warn' };
}

/// 按路径去探测结果里找对应的一条：留空 = 自动找，按当前选中的运行时给结论。
function runtimeByBin(bin: string): Record<string, any> | null {
  const list = (RUNTIME_PROBE.data && RUNTIME_PROBE.data.runtimes) || [];
  const v = String(bin || '').trim();
  if (!v) {
    const want = currentRuntimeName();
    return list.find((r: any) => r.name === want) || null;
  }
  // 服务端探的是解析后的路径，用户手里可能是当前目录里的名字：按**规范化之后**再比一次。
  const norm = (x: any) => String(x || '').replace(/\\/g, '/').replace(/\/(\.\/)+/g, '/').replace(/\/+$/, '');
  return list.find((r: any) => r.bin === v || norm(r.bin) === norm(v)) || null;
}

/// 表单里当前选的是哪个运行时（读下拉的隐藏 input；读不到就退到 config.json / 默认 node）。
function currentRuntimeName() {
  const node = document.querySelector<HTMLInputElement>('[data-cfg="plugins.runtime"]');
  const v = node && node.value;
  if (v && v !== RUNTIME_CUSTOM) return v;
  const obj = configObject();
  const cfg = obj && cfgGet(obj, 'plugins.runtime');
  return typeof cfg === 'string' && cfg.trim() ? cfg.trim().toLowerCase() : 'node';
}

/// 重画「运行时」下拉 + 「运行时路径」下面的版本行。幂等：表单渲染 / 探测回来 / 路径改完都调它。
/// 每个运行时各自的路径（会话内记着）：切到 bun 填 bun 的，切回 node 恢复 node 的。
/// 为什么需要：`plugins.runtime_bin` 在配置里是**一个**值（就是当前运行时的路径），
/// 不记的话切运行时会把上一个运行时的路径当成新的用 —— 拿 node 去跑 bun（2026-12-05）。
const RUNTIME_PATH_MEMO = Object.create(null);
function renderRuntimeFields() {
  const selBox = document.querySelector<HTMLElement>('[data-runtime-select]');
  const verdict = document.querySelector<HTMLElement>('[data-runtime-verdict]');
  const pathInput = document.querySelector<HTMLInputElement>('[data-cfg="plugins.runtime_bin"]');
  const list = (RUNTIME_PROBE.data && RUNTIME_PROBE.data.runtimes) || [];
  if (selBox) {
    const obj = configObject();
    const cfgVal = obj ? cfgGet(obj, 'plugins.runtime') : undefined;
    // 当前值优先取**表单里的隐藏 input**：用户刚选完还没保存时它才是最新的。
    // 只看配置的旧值会让「选完立刻重画回旧值」—— 界面表现就是「选择也无效」。
    const rpPick = document.querySelector<HTMLInputElement>('input[data-cfg="plugins.runtime"]');
    const rawCur =
      (rpPick && rpPick.value && rpPick.value.trim()) ||
      (typeof cfgVal === 'string' && cfgVal.trim()) ||
      'node';
    let cur = String(rawCur).toLowerCase();
    const customPath = (pathInput && pathInput.value.trim()) || (RUNTIME_PROBE.data && RUNTIME_PROBE.data.configured_bin) || '';
    // 配置里写了候选之外的名字（例如 deno）：当自定义显示，别把用户写的东西吃掉。
    if (!RUNTIME_FALLBACK.includes(cur)) cur = RUNTIME_CUSTOM;
    const opts = list.map((r: any) => {
      return {
        value: r.name,
        label: r.name,
        detail: r.found ? 'v' + (r.version || '?') : '未找到',
        // 第二行给真实路径：面板由 launchd/systemd 拉起时 PATH 很小，
        // 「它到底找的是哪个 node」是排查第一步。
        sub: r.bin && r.bin !== r.name ? r.bin : '',
        // 未找到的置灰：选了也跑不起来。仍然列出来，是为了让用户看见「面板找过它、没找到」。
        disabled: !r.found,
      };
    });
    // 当前值不在选项里（探测还没回来 / 手写了一个名字）：也要当成一项。
    // 否则 makeDropdown 的 `|| opts[0]` 会回落到第一项，触发器显示的就不是用户选的那个。
    if (cur !== RUNTIME_CUSTOM && !opts.some((o: any) => o.value === cur)) {
      opts.unshift({
        value: cur,
        label: cur,
        detail: RUNTIME_PROBE.loading ? '探测中…' : (RUNTIME_PROBE.error ? '探测失败' : ''),
      });
    }
    if (!opts.length) {
      // 探测没回来时至少留一个 node，否则下拉是空的、点开什么都没有
      opts.push({ value: 'node', label: 'node', detail: RUNTIME_PROBE.loading ? '探测中…' : (RUNTIME_PROBE.error || '') });
    }
    opts.push({ value: RUNTIME_CUSTOM, label: '自定义…', detail: cur === RUNTIME_CUSTOM ? '' : '', sub: cur === RUNTIME_CUSTOM ? customPath : '' });
    // 下拉没有 <input>：用渲染时插进来的隐藏 input 存值，collectConfigForm 照常按 data-cfg 读。
    makeDropdown(selBox, opts, cur, (v) => {
      const input = document.querySelector<HTMLInputElement>('[data-cfg="plugins.runtime"]');
      if (input) {
        input.value = v;
        input.dataset.custom = v === RUNTIME_CUSTOM ? '1' : '';
      }
      // 路径框跟着运行时走：先把它当前的内容记到旧运行时的账上，再换成新运行时的。
      if (pathInput) {
        const prev = String(cur === RUNTIME_CUSTOM ? RUNTIME_CUSTOM : cur);
        RUNTIME_PATH_MEMO[prev] = pathInput.value.trim();
        const want = RUNTIME_PATH_MEMO[v] !== undefined
          ? RUNTIME_PATH_MEMO[v]
          : ((list.find((r: any) => r.name === v) || {}).bin || '');
        pathInput.value = v === RUNTIME_CUSTOM ? '' : want;
        pathInput.placeholder = '留空 = 自动找';
      }
      // 选「自定义…」时把光标送到路径框：下一步就是挑/填路径
      if (v === RUNTIME_CUSTOM && pathInput) pathInput.focus();
      renderRuntimeFields();
    });
  }
  if (pathInput) {
    const curName = currentRuntimeName();
    pathInput.placeholder = '留空 = 自动找';
    if (pathInput.value.trim()) RUNTIME_PATH_MEMO[curName] = pathInput.value.trim();
  }

  if (verdict) {
    const bin = pathInput ? pathInput.value.trim() : '';
    const line = runtimeVerdictLine(runtimeByBin(bin), bin);
    verdict.textContent = line.text;
    verdict.className = 'cfg-verdict ' + line.cls;
    verdict.hidden = false;
  }
}

// ---------------------------------------------------------------- 设置：选文件弹层
//
// 「运行时路径」右边那个「选择…」：不要手打路径。弹层只做三件事 —— 点目录进去、点文件选中、
// 「选定此文件」回填。列目录走 GET /api/fs/list（只读，一次一层），快捷入口走 /api/fs/roots。
// 为什么不用 <input type=file>：浏览器给的是**上传用**的 File 对象，拿不到真实路径（安全限制），
// 而且面板要的是「这台机器上的绝对路径」，两者语义不同。
let FS_PICK = null;

/// 打开选文件弹层。startPath 为空就从平台默认目录（HOME）开始。
async function openPathPicker(startPath: string): Promise<string | null> {
  const wrap = el('div', 'modal ui-confirm');
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  const back = el('div', 'modal-backdrop');
  const card = el('div', 'modal-card wide');
  card.append(el('h2', '', '选择运行时'));
  card.append(el('p', 'muted', '点目录进去，点文件选中（只有可执行的会标 ✓）。上面的地址栏可以直接粘路径。' +
    '选中的是**绝对路径**：面板起子进程时直接用它。'));
  const rootsBox = el('div', 'fs-roots');
  const crumbs = el('div', 'fs-crumbs');
  const upBtn = el('button', 'btn btn-sm', '上一级');
  upBtn.type = 'button';
  const hiddenCb = document.createElement('input');
  hiddenCb.type = 'checkbox';
  const hiddenLbl = el('label', 'cfg-inline fs-hidden');
  hiddenLbl.append(hiddenCb, el('span', '', '显示隐藏文件'));
  // 地址栏：目录树是**打通**的 —— 想从 / 一路点进去、或者直接粘一个绝对路径都行，
  // chip 只是快捷方式，不是可选范围（用户 2026-12-05：「不要完全预设」）。
  const addr = document.createElement('input');
  addr.type = 'text';
  addr.className = 'input fs-addr';
  addr.placeholder = '绝对路径，回车跳过去（例如 /usr/local/bin）';
  addr.setAttribute('spellcheck', 'false');
  const head = el('div', 'fs-head');
  head.append(upBtn, crumbs, hiddenLbl);
  const listBox = el('div', 'fs-list');
  listBox.setAttribute('role', 'listbox');
  const picked = el('div', 'fs-picked');
  const acts = el('div', 'actions');
  const cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  const ok = el('button', 'btn btn-primary', '选定此文件');
  ok.type = 'button';
  ok.disabled = true;
  acts.append(cancel, ok);
  card.append(rootsBox, addr, head, listBox, picked, acts);
  wrap.append(back, card);
  document.body.append(wrap);

  const st = { path: '', parent: null, root: '', file: '' };
  FS_PICK = st;
  const close = (v: any) => {
    FS_PICK = null;
    wrap.remove();
    resolvePick(v || null);
  };
  let resolvePick = (v: any) => { void v; };
  const done = new Promise<string | null>((r) => { resolvePick = r; });
  cancel.addEventListener('click', () => close(null));
  back.addEventListener('click', () => close(null));
  ok.addEventListener('click', () => {
    if (!st.file) return;
    close(st.file);
  });
  const onKey = (ev: Event) => {
    if ((ev as KeyboardEvent).key === 'Escape') {
      ev.preventDefault();
      close(null);
    }
  };
  document.addEventListener('keydown', onKey);
  done.then(() => document.removeEventListener('keydown', onKey));

  function setCrumbs(p: string, rootLabel: string) {
    clear(crumbs);
    if (!p) return;
    // 面包屑：从起点（快捷入口 / 盘符）到当前目录，逐段可点。Windows 的 `D:\` 与 Unix 的 `/` 都按
    // 分隔符拆；拆出来拼回去必须是**原路径的前缀**（用 PathBuf 拼过的字符串，不自己加斜杠）。
    const sep = p.includes('\\') ? '\\' : '/';
    const rootBase = rootLabel || (sep === '/' ? '/' : (/^[A-Za-z]:/.test(p) ? p.slice(0, 3) : p));
    let acc = rootBase;
    const rest = p.slice(rootBase.length).split(sep).filter(Boolean);
    const addCrumb = (label: string, target: string, isLast: boolean) => {
      const b = el('button', 'crumb' + (isLast ? ' crumb-here' : ''), label);
      b.type = 'button';
      if (!isLast) b.addEventListener('click', () => load(target, rootBase));
      else b.setAttribute('aria-current', 'true');
      crumbs.append(b);
    };
    addCrumb(rootBase === '/' ? '/' : rootBase.replace(/\\$/, ''), rootBase, rest.length === 0);
    for (let i = 0; i < rest.length; i++) {
      acc = acc.endsWith(sep) ? acc + rest[i] : acc + sep + rest[i];
      crumbs.append(el('span', 'crumb-sep', sep));
      addCrumb(rest[i], acc, i === rest.length - 1);
    }
  }

  async function load(target: string, rootBase: string) {
    listBox.textContent = '';
    listBox.append(el('p', 'settings-note', '读取中…'));
    const qs = '?path=' + encodeURIComponent(target || '') + (hiddenCb.checked ? '&hidden=1' : '');
    let d;
    try {
      d = await api('/api/fs/list' + qs);
    } catch (e) {
      listBox.textContent = '';
      listBox.append(el('p', 'settings-note err-text', (e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '读不了这个目录')) + '（可以点「上一级」退回去）'));
      return;
    }
    // 错误响应也走 ok:false 之外的普通 JSON：服务端返回 400 时 api() 已经抛了，
    // 所以能走到这里的都是成功。
    const l = d.list || {};
    st.path = l.path || '';
    addr.value = st.path;
    st.parent = l.parent || null;
    st.root = rootBase || st.path;
    setCrumbs(st.path, st.root);
    upBtn.disabled = !st.parent;
    clear(listBox);
    const entries = l.entries || [];
    // 文件按「能不能执行」排在后面：用户要选的是解释器，混在一堆普通文件里很难找。
    const rows = entries.slice().sort((a: any, b: any) => {
      const ra = a.kind === 'dir' ? 0 : (a.exec ? 1 : 2);
      const rb = b.kind === 'dir' ? 0 : (b.exec ? 1 : 2);
      return ra - rb;
    });
    if (!rows.length) listBox.append(el('p', 'settings-note', '空目录'));
    for (const it of rows) {
      const row = el('button', 'fs-row' + (it.kind === 'dir' ? ' fs-dir' : '') + (it.exec ? ' fs-exec' : ''));
      row.type = 'button';
      row.dataset.name = it.name;
      row.dataset.kind = it.kind;
      row.append(el('span', 'fs-kind', it.kind === 'dir' ? '目录' : (it.exec ? '可执行' : '文件')));
      row.append(el('span', 'fs-name', it.name));
      row.append(el('span', 'fs-size', it.kind === 'dir' ? '' : humanBytes(it.size || 0)));
      row.addEventListener('click', () => {
        if (it.kind === 'dir') {
          load(it.path, st.root);
          return;
        }
        st.file = it.path;
        for (const other of listBox.querySelectorAll('.fs-row')) other.setAttribute('aria-selected', String(other === row));
        row.setAttribute('aria-selected', 'true');
        picked.textContent = '已选：' + it.path + (it.exec ? '' : '（不可执行 —— 选它多半跑不起来）');
        picked.className = 'fs-picked' + (it.exec ? '' : ' warn');
        ok.disabled = false;
      });
      row.addEventListener('dblclick', () => {
        if (it.kind === 'dir') load(it.path, st.root);
      });
      listBox.append(row);
    }
  }

  upBtn.addEventListener('click', () => st.parent && load(st.parent, st.root));
  // 地址栏回车：跳过去。目录/文件都认（文件会退到父目录并选中它）。
  addr.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    jumpTo(addr.value.trim());
  });
  hiddenCb.addEventListener('change', () => load(st.path, st.root));
  // 快捷入口：只给存在的（服务端已经筛过）。点击 = 以它为根重新开始。
  try {
    const r = await api('/api/fs/roots');
    const roots = (r && r.roots) || [];
    for (const it of roots) {
      const chip = el('button', 'chip', it.label);
      chip.type = 'button';
      chip.dataset.path = it.path;
      chip.addEventListener('click', () => load(it.path, it.path));
      rootsBox.append(chip);
    }
  } catch (e) {
    rootsBox.append(el('span', 'settings-note', '快捷入口读不到（' + ((e as Error).message || e) + '）'));
  }
  // 起点 / 地址栏跳转都走这里：传进来可能是目录也可能是文件。
  // 先按目录试；不是目录就退到父目录并顺手选中它。空则从平台默认目录开始。
  async function jumpAuto(target: string) {
    const want = String(target || '').trim();
    await load(want, '');
    if (want && listBox.querySelector('.err-text')) {
      const sep = want.includes('\\') ? '\\' : '/';
      const idx = want.lastIndexOf(sep);
      const dir = idx > 0 ? want.slice(0, idx) : (idx === 0 ? sep : '');
      await load(dir, '');
      const base = idx >= 0 ? want.slice(idx + 1) : want;
      const hit = [...listBox.querySelectorAll<HTMLElement>('.fs-row')].find((r) => r.dataset.name === base);
      if (hit) hit.click();
    }
  }
  const jumpTo = (p: string) => jumpAuto(p || '');
  const start = String(startPath || '').trim();
  await jumpAuto(start);
  ok.focus();
  return done;
}
/// 「运行时路径」的「选择…」：弹出文件浏览器，选定后回填并刷新版本行。
async function chooseRuntimePath() {
  const input = document.querySelector<HTMLInputElement>('[data-cfg="plugins.runtime_bin"]');
  if (!input) return;
  const picked = await openPathPicker(input.value);
  if (!picked) return;
  input.value = picked;
  await runtimePathChanged();
  notify('已选 ' + picked);
}

/// 路径输入框变了（手打 / 选择器回填）：刷新下面那行版本结论。
async function runtimePathChanged() {
  renderRuntimeFields();
  renderRuntimeStatus();
}


/** 「插件运行时」卡片顶部的状态区。**如实显示，不主动劝**：
 *  - node 可用 → 只说用的是哪个；
 *  - 没 node 有 bun → 说「正在用 bun」（不加「去装 node」的提示）；
 *  - 都没有 → 红字 + 三颗按钮（和弹窗同一套动作）。 */
function renderRuntimeStatus(): void {
  const box = $('runtime-status');
  if (!box) return;
  clear(box);
  const d = RUNTIME_PROBE.data || {};
  const list = (d.runtimes || []) as Record<string, any>[];
  const node = list.find((r) => r.name === 'node') || null;
  const bun = list.find((r) => r.name === 'bun') || null;
  const using = d.using || '';
  const degraded = d.degraded_from || '';
  if (d.any_available) {
    const who = using === 'bun' ? bun : node;
    const ver = who && who.version ? ' v' + who.version : '';
    const line = el('p', 'cfg-unit', '');
    if (degraded) {
      line.textContent = 'node 未找到，正在用 bun' + ver;
    } else {
      line.textContent = (using || 'node') + ver + ' ✓' + (who && who.managed ? '（面板托管）' : '');
    }
    box.append(line);
    // 托管那份给个删除入口（删掉就回到用户自己那份）。
    const managed = list.filter((r) => r.managed);
    for (const m of managed) {
      const row = el('div', 'cfg-inline');
      row.append(el('span', 'cfg-unit', '面板托管的 ' + m.name + ' ' + (m.managed_version || '')));
      const del = el('button', 'btn btn-sm', '删除');
      del.type = 'button';
      del.addEventListener('click', () => { void removeRuntime(m.name, del as HTMLButtonElement); });
      row.append(del);
      box.append(row);
    }
    return;
  }
  // 都没有：给三颗按钮，和首次弹窗同一套动作。
  box.append(el('p', 'cfg-verdict warn', '这台机器上没有 node / bun —— 插件跑不起来。'));
  const acts = el('div', 'cfg-inline');
  const b1 = el('button', 'btn btn-sm', '我已经装了，只是没找到');
  b1.type = 'button';
  b1.addEventListener('click', () => {
    // 不弹系统 prompt：页面里本来就有输入框（#rt-path），聚焦它让用户粘路径。
    const input = $('rt-path') as HTMLInputElement;
    if (input) {
      input.focus();
      toast('把 which node 的输出粘到下面这个框里，再点「验证并保存」');
    }
  });
  const b2 = el('button', 'btn btn-sm', '我自己去装');
  b2.type = 'button';
  b2.addEventListener('click', () => {
    const os = state.os || '';
    const cmd = os === 'macos'
      ? 'brew install node'
      : os === 'windows'
        ? 'winget install OpenJS.NodeJS.LTS'
        : 'curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt install -y nodejs';
    void navigator.clipboard?.writeText(cmd);
    toast('已复制安装命令：' + cmd);
  });
  const b3 = el('button', 'btn btn-sm btn-primary', '帮我装 node');
  b3.type = 'button';
  b3.addEventListener('click', () => { void installRuntime('node', b3 as HTMLButtonElement); });
  acts.append(b1, b2, b3);
  box.append(acts);
}

/** 删掉面板托管的那份运行时。 */
async function removeRuntime(kind: string, btn: HTMLButtonElement): Promise<void> {
  if (!(await askConfirm('删掉面板托管的 ' + kind + '？删完就回到系统里那份（没有就又是未找到）。', '删除'))) return;
  btn.disabled = true;
  try {
    await api('/api/runtime/remove', { method: 'POST', body: { kind }, write: true });
    toast('已删除');
    await loadRuntimeProbe();
    await refresh();
  } catch (e) {
    toast('删除失败：' + ((e as Error).message || String(e)), true);
  } finally {
    btn.disabled = false;
  }
}

function renderConfigForm() {
  const box = $('cfg-form');
  if (!box) return;
  const obj = configObject();
  // 重画前先关掉挂 body 上的下拉菜单：宿主节点马上要被清掉，留着的下拉就成孤儿。
  closeOpenDropdown();
  box.textContent = '';
  if (!obj) return;
  for (const g of CFG_GROUPS) {
    const sec = el('section', 'cfg-group');
    const head = el('div', 'cfg-group-head');
    head.append(el('h3', 'cfg-group-title', g.title));
    if (g.note) head.append(el('span', 'cfg-group-note', g.note));
    sec.append(head);
    // 卡片级的附加区（目前只有「插件运行时」用）：状态行 + 三颗按钮。
    if (g.extra === 'runtime-status') {
      const box = el('div', 'runtime-status');
      box.id = 'runtime-status';
      sec.append(box);
    }
    for (const f of g.fields) {
      const row = el('div', 'cfg-row');
      row.dataset.path = f.path;
      const label = el('label', 'cfg-label', f.label);
      if (f.restart) label.append(pill('pill-warn', '重启生效'));
      row.append(label);
      const cur = cfgGet(obj, f.path);
      if (f.kind === 'select') {
        // 自绘下拉（和任务页筛选同一套）：选项文案 `node v24.16.0`、行尾灰字是版本号。
        // 值照常落在一个 hidden input 的 data-cfg 上，collectConfigForm 不用分叉。
        const wrap = el('div', 'cfg-inline cfg-select');
        const hidden = el('input', 'hidden');
        hidden.type = 'hidden';
        hidden.dataset.cfg = f.path;
        const sel = el('div', 'dropdown');
        sel.id = 'cfg-' + f.path.replace(/\./g, '-') + '-sel';
        if (f.path === 'plugins.runtime') sel.dataset.runtimeSelect = '1';
        // 初始值先按配置写进去；真实选项等探测结果回来由 renderRuntimeFields 重建。
        hidden.value = typeof cur === 'string' && cur.trim() ? cur.trim() : '';
        wrap.append(hidden, sel);
        row.append(wrap);
      } else if (f.kind === 'path') {
        // 路径：输入框 + 「选择…」（弹文件浏览器）。手打也行，但不用记绝对路径。
        const wrap = el('div', 'cfg-inline cfg-path');
        const inp = el('input', 'input');
        inp.type = 'text';
        inp.value = typeof cur === 'string' ? cur : '';
        inp.placeholder = f.placeholder || '';
        inp.dataset.cfg = f.path;
        inp.dataset.kind = 'path';
        const pick = el('button', 'btn btn-sm', '选择…');
        pick.type = 'button';
        pick.dataset.pick = f.path;
        pick.addEventListener('click', () => chooseRuntimePath());
        inp.addEventListener('change', () => runtimePathChanged());
        wrap.append(inp, pick);
        row.append(wrap);
        // 探测结论单独一行（在说明文字上面）：`node v24.16.0 ✓ 满足 ≥ 20.6`
        const verdict = el('div', 'cfg-verdict dim', '正在探测…');
        verdict.dataset.runtimeVerdict = '1';
        row.append(verdict);
      } else if (f.kind === 'bool') {
        const wrap = el('div', 'cfg-inline');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = 'cfg-' + f.path.replace(/\./g, '-');
        cb.checked = cur === true;
        cb.dataset.cfg = f.path;
        const txt = el('span', 'cfg-unit', cur === true ? '开' : '关');
        cb.addEventListener('change', () => {
          txt.textContent = cb.checked ? '开' : '关';
        });
        label.setAttribute('for', cb.id);
        wrap.append(cb, txt);
        row.append(wrap);
      } else if (f.kind === 'seconds') {
        const wrap = el('div', 'cfg-inline');
        const inp = el('input', 'input');
        inp.type = 'number';
        inp.min = '1';
        inp.max = String(f.max === undefined ? 5400 : f.max);
        inp.step = '1';
        inp.value = typeof cur === 'number' ? String(Math.round(cur / 1000)) : '';
        inp.placeholder = f.placeholder || '300';
        inp.dataset.cfg = f.path;
        inp.dataset.kind = 'seconds';
        wrap.append(inp, el('span', 'cfg-unit', '秒'));
        row.append(wrap);
      } else if (f.kind === 'int' || f.kind === 'mb') {
        const wrap = el('div', 'cfg-inline');
        const inp = el('input', 'input');
        inp.type = 'number';
        inp.min = String(f.min === undefined ? 0 : f.min);
        inp.step = '1';
        if (f.kind === 'mb') {
          inp.value = typeof cur === 'number' ? String(Math.round(cur / (1024 * 1024))) : '';
        } else {
          inp.value = typeof cur === 'number' ? String(cur) : '';
        }
        inp.placeholder = f.placeholder || '';
        inp.dataset.cfg = f.path;
        inp.dataset.kind = f.kind;
        wrap.append(inp, el('span', 'cfg-unit', f.unit || ''));
        row.append(wrap);
      } else {
        const inp = el('input', 'input');
        inp.type = 'text';
        inp.value = typeof cur === 'string' ? cur : '';
        inp.placeholder = f.placeholder || '';
        inp.dataset.cfg = f.path;
        row.append(inp);
      }
      if (f.help) row.append(el('div', 'cfg-help', f.help));
      sec.append(row);
    }
    box.append(sec);
  }
  const chip = $('cfg-form-chip');
  if (chip) chip.textContent = '热生效';
  // 运行时的两个控件要等探测结果：先按「正在探测」画出来，结果回来再填（见 loadRuntimeProbe）。
  renderRuntimeFields();
  loadRuntimeProbe().then(renderRuntimeFields);
}

/// 读表单 → 写进 config.json 的对象（不动别人的键）。
function collectConfigForm() {
  const obj = configObject();
  if (!obj) return null;
  for (const g of CFG_GROUPS) {
    for (const f of g.fields) {
      const node = document.querySelector<HTMLInputElement>('[data-cfg="' + f.path + '"]');
      if (!node) continue;
      if (f.kind === 'bool') {
        cfgSet(obj, f.path, node.checked ? true : undefined);
      } else if (f.kind === 'seconds') {
        const secs = Number(node.value);
        cfgSet(obj, f.path, Number.isFinite(secs) && secs > 0 ? Math.round(secs * 1000) : undefined);
      } else if (f.kind === 'int') {
        const n = Number(node.value);
        cfgSet(obj, f.path, Number.isFinite(n) && node.value !== '' ? Math.round(n) : undefined);
      } else if (f.kind === 'mb') {
        const n = Number(node.value);
        cfgSet(obj, f.path, Number.isFinite(n) && n > 0 ? Math.round(n * 1024 * 1024) : undefined);
      } else {
        const v = String(node.value || '').trim();
        // 「运行时」选了「自定义…」：config.json 里存的就是路径（runtime_bin 那一格），
        // 这里不写 runtime —— 自定义解释器不是一个「已知运行时名」，写进去只会让 runtime_for 认不出来。
        if (f.kind === 'select' && v === RUNTIME_CUSTOM) {
          cfgSet(obj, f.path, undefined);
          continue;
        }
        cfgSet(obj, f.path, v || undefined);
      }
    }
  }
  return obj;
}

async function saveConfigForm() {
  const btn = $("cfg-form-save") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const obj = collectConfigForm();
    if (!obj) return;
    const text = JSON.stringify(obj, null, 2) + '\n';
    const d = await api('/api/config', { method: 'PUT', body: { text } });
    $('cfg-form-error').classList.add('hidden');
    notify('设置已保存（' + humanBytes(d.bytes) + '）', 'ok');
    await loadConfigEditor();
  } catch (e) {
    const box = $('cfg-form-error');
    box.textContent = e instanceof Unauthorized ? '需要令牌' : ((e as Error).message || '保存失败');
    box.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

async function loadConfigEditor() {
  const ta = $("config-editor") as HTMLTextAreaElement;
  try {
    const d = await api("/api/config");
    state.config = d;
    $("config-chip").textContent =
      (d.exists ? humanBytes(d.bytes) : "缺文件") + " / 上限 " + humanBytes(d.max_bytes);
    $("config-meta").textContent =
      d.path + (d.text_truncated ? " · 只显示前 20 万字符" : "");
    // 编辑器里放磁盘原文：保留用户的键顺序和缩进，别拿 pretty 版本覆盖人家。
    ta.value = d.exists ? (d.text || "") : "{\n  \n}\n";
    $("config-error").classList.add("hidden");
    renderConfigForm();
    renderSettings();
  } catch (e) {
    configError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "读取配置失败"));
  }
}

function configError(msg: string) {
  const box = $("config-error");
  box.textContent = msg;
  box.classList.remove("hidden");
}

async function saveConfig() {
  const btn = $("config-save") as HTMLButtonElement;
  btn.disabled = true;
  try {
    const d = await api("/api/config", {
      method: "PUT",
      body: { text: ($("config-editor") as HTMLInputElement).value },
    });
    $("config-error").classList.add("hidden");
    notify("配置已保存，插件即刻生效（" + humanBytes(d.bytes) + "）", "ok");
    await loadConfigEditor();
  } catch (e) {
    configError(e instanceof Unauthorized ? "需要令牌" : ((e as Error).message || "保存失败"));
  } finally {
    btn.disabled = false;
  }
}

function formatConfig() {
  const ta = $("config-editor") as HTMLTextAreaElement;
  try {
    ta.value = JSON.stringify(JSON.parse(ta.value), null, 2) + "\n";
    $("config-error").classList.add("hidden");
    toast("已格式化");
  } catch (e) {
    configError("JSON 解析失败：" + (e as Error).message);
  }
}

/** 引擎试跑：把源码 POST 给面板，在一次性上下文里跑。 */
async function runTest() {
  const code = ($('test-code') as HTMLInputElement).value;
  const budget = Number(($('test-budget') as HTMLInputElement).value) || 2000;
  const out = $('test-out');
  const meta = $('test-meta');
  clear(out);
  meta.textContent = '跑着…';
  ($('test-run') as HTMLButtonElement).disabled = true;
  try {
    const r = await api('/api/test/js', { method: 'POST', body: { code, budget_ms: budget } });
    for (const line of r.lines || []) out.append(el('div', 'test-line', line));
    if (r.error) out.append(el('div', 'test-err', r.error));
    if (!(r.lines || []).length && !r.error) out.append(el('div', 'muted', '（没有输出）'));
    meta.textContent = (r.ok ? 'ok' : '出错') + ' · ' + r.ms + 'ms · 预算 ' + r.budget_ms + 'ms';
  } catch (e) {
    out.append(el('div', 'test-err', (e as Error).message || '试跑失败'));
    meta.textContent = '失败';
  } finally {
    ($('test-run') as HTMLButtonElement).disabled = false;
  }
}
/** 首次设置令牌的框（只在「还没凭据」时出现）。
 *
 *  写完 auth.json **不自动重启**：面板生成的令牌要让人先抄下来 ——
 *  自动重启会把人扔在「令牌已生效但没抄」的窗口里。 */
/** 修改口令：旧 + 新 + 确认。写完服务端立刻换凭据并给这个浏览器一张新会话票。
 *
 * 为什么还要旧口令：会话票是无状态的，手里有一张票只说明「登录过」；
 * 改凭据是另一档事 —— 也顺手挡住「有人借用了没锁屏的浏览器」。
 * 换完之后**所有**旧会话票失效（签名密钥就是口令哈希），其它设备的 30 天票会一起掉。
 */
function changeTokenBox() {
  const box = el('div', 'setup-box');
  box.append(el('h3', '', '修改口令'));
  box.append(el('p', 'settings-note',
    '要旧口令、再给新口令。改完之后其它设备上的会话会立刻失效，这个浏览器会拿到一张新的。'));
  const row = el('div', 'actions setup-row');
  const mk = (ph: string, ac: string) => {
    const i = el('input', 'setup-input');
    i.type = 'password';
    i.placeholder = ph;
    i.autocomplete = ac as AutoFill;
    return i;
  };
  const oldInp = mk('当前口令', 'current-password');
  oldInp.id = 'token-old';
  const newInp = mk('新口令（至少 8 个字符）', 'new-password');
  newInp.id = 'token-new';
  const again = mk('再输一遍新口令', 'new-password');
  again.id = 'token-confirm';
  row.append(oldInp, newInp, again);
  const ok = el('button', 'btn btn-primary btn-sm', '修改口令');
  ok.type = 'button';
  ok.id = 'token-change';
  row.append(ok);
  box.append(row);
  const out = el('div', 'setup-out');
  box.append(out);

  const submit = async () => {
    clear(out);
    const oldV = oldInp.value;
    const newV = newInp.value;
    if (!oldV) return out.append(el('p', 'hint-err', '先填当前口令'));
    if (newV !== again.value) return out.append(el('p', 'hint-err', '两次输入的新口令不一样'));
    if (newV.trim().length < 8) return out.append(el('p', 'hint-err', '新口令至少 8 个字符'));
    ok.disabled = true;
    try {
      await api('/api/auth/token', { method: 'POST', body: { old: oldV, new: newV } });
      oldInp.value = newInp.value = again.value = '';
      out.append(el('p', 'settings-note', '口令已换，已经生效、不用重启；其它设备的会话已经失效。'));
      notify('口令已更换');
    } catch (e) {
      if (e instanceof Unauthorized) {
        out.append(el('p', 'hint-err', '当前口令不对，什么都没改。'));
      } else {
        out.append(el('p', 'hint-err', (e as Error).message || '修改失败'));
      }
    } finally {
      ok.disabled = false;
    }
  };
  ok.addEventListener('click', submit);
  for (const i of [oldInp, newInp, again]) {
    i.addEventListener('keydown', (ev) => {
      if ((ev as KeyboardEvent).key === 'Enter') submit();
    });
  }
  return box;
}

function setupBox() {
  const box = el('div', 'setup-box');
  box.append(el('h3', '', '这个面板还没有令牌'));
  box.append(el('p', 'settings-note',
    '没有令牌时只允许绑回环、只接受回环 Host 头（挡 DNS rebinding）。要给局域网用，先设一个令牌。'));
  // 主路径是「自己设一个」：随机生成的令牌没人记得住，一旦没抄下来就得删 auth.json 重来。
  // 所以输入框直接摆在外面，随机生成退成次要选项（口令由使用者自己设置）。
  const row = el('div', 'actions setup-row');
  const inp = el('input', 'setup-input');
  inp.type = 'password';
  inp.placeholder = '自己设一个（至少 8 个字符）';
  inp.autocomplete = 'new-password';
  const ok = el('button', 'btn btn-primary btn-sm', '就用这个');
  ok.type = 'button';
  const gen = el('button', 'btn btn-sm', '随机生成一个');
  gen.type = 'button';
  row.append(inp, ok, gen);
  box.append(row);
  box.append(el('p', 'settings-note',
    '建议 12 位以上、别用你在别处用过的。面板只存哈希（PBKDF2），明文不落盘 —— 所以忘了就只能删 auth.json 重来。'));
  const out = el('div', 'setup-out');
  box.append(out);

  const submit = async (body: any) => {
    clear(out);
    try {
      const r = await api('/api/setup', { method: 'POST', body });
      if (r.token) {
        out.append(el('p', 'settings-note', '这是面板生成的令牌，只显示这一次，请先抄下来：'));
        const code = el('code', 'setup-token', r.token);
        out.append(code);
        const copy = el('button', 'btn btn-sm', '复制');
        copy.type = 'button';
        copy.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(r.token); toast('已复制'); }
          catch { toast('复制失败，手动选一下吧'); }
        });
        out.append(copy);
      } else {
        out.append(el('p', 'settings-note', '令牌已写入 auth.json（明文没有落盘）。'));
      }
      // **立即生效**：服务端换掉了内存里的凭据并给这个浏览器发了会话票，不用重启。
      out.append(el('p', 'settings-note', '**已经生效**：别的设备下次打开会要求输入令牌；这个浏览器已经登录（30 天会话票）。'));
      state.auth = true;
    } catch (e) {
      out.append(el('p', 'hint-err', (e as Error).message || '设置失败'));
    }
  };

  const useTyped = () => {
    const v = inp.value.trim();
    if (v.length < 8) { toast('至少 8 个字符'); inp.focus(); return; }
    submit({ token: v });
  };
  ok.addEventListener('click', useTyped);
  inp.addEventListener('keydown', (ev) => { if ((ev as KeyboardEvent).key === 'Enter') { ev.preventDefault(); useTyped(); } });
  gen.addEventListener('click', () => submit({ generate: true }));
  return box;
}

// ---------------------------------------------------------------- 通知渠道

const NOTIFY_STATE = { pending: [], failed: [], ok: [] };

/** 拉一次渠道 + 发件箱，重画这一页。 */
// 每种渠道要填哪些字段。界面上只显示相关的，避免「12 种渠道一屏 20 个框」。
/* ---------- 通知工作台：渠道 = 怎么发，推送 = 什么时候发给谁 ---------- */

const NOTIFY_KINDS: Record<string, string> = {
  webhook: 'webhook（通用 JSON）',
  wecom: '企业微信机器人',
  dingtalk: '钉钉（可加签）',
  feishu: '飞书（可加签）',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram Bot',
  bark: 'Bark（iOS 推送）',
  ntfy: 'ntfy',
  gotify: 'Gotify',
  serverchan: 'Server酱',
  custom: '自定义（预设之外）',
  smtp: 'SMTP 邮件',
};

// 每种类型在「连接」组里显示哪些字段
const KIND_FIELDS: Record<string, string[]> = {
  webhook: ['url', 'headers'],
  wecom: ['url'],
  dingtalk: ['url', 'secret'],
  feishu: ['url', 'secret'],
  slack: ['url'],
  discord: ['url'],
  telegram: ['url', 'secret', 'chat_id'],
  bark: ['url', 'secret'],
  ntfy: ['url', 'topic'],
  gotify: ['url', 'secret', 'priority'],
  serverchan: ['secret'],
  custom: ['url', 'method', 'content_type', 'headers', 'template'],
  smtp: ['host', 'port', 'tls', 'user', 'pass', 'from', 'to'],
};

const KIND_HINT: Record<string, string> = {
  serverchan: 'SendKey 在 Server酱 后台取（SCT 开头）。地址留空 = 官方 sctapi.ftqq.com。',
  wecom: '这条 URL 里的 key= 那段就是凭据 —— 换 token 就是换这一段。',
  slack: 'Slack incoming webhook 的整条 URL 就是凭据。',
  discord: 'Discord webhook 的整条 URL 就是凭据。',
  dingtalk: 'URL 里带 access_token；加签机器人再填 secret（SEC 开头）。',
  feishu: 'URL 里带 hook id；开了签名校验再填 secret。',
  telegram: 'secret 填 bot token（123456:ABC…），chat_id 填会话 id。',
  bark: 'secret 填设备 key；地址留空 = api.day.app。',
  gotify: 'secret 填 app token，地址填服务器根地址。',
  custom: '预设之外用它：自己写 method / 编码 / 模板，变量 {{title}} {{body}} {{level}} {{plugin}} {{task}}。',
};

// 工作台状态（不落盘；切走再回来尽量保住选中项）
/** 通知工作台的界面状态（一页一份）。 */
interface NotifyState {
  seg: string;
  route: string | null;
  channel: string | null;
  /** 正在编辑的草稿（新建渠道/规则时用）。 */
  draft: any;
  /** `/api/notify` 的返回：channels / routes / outbox … */
  data: { channels?: any[]; routes?: any[]; [k: string]: any } | null;
  json: boolean;
}
const NOTIFY: NotifyState = { seg: 'routes', route: null, channel: null, draft: null, data: null, json: false };

function splitList(text: string) {
  const out = [];
  for (const part of String(text || '').split(',')) {
    const v = part.trim();
    if (v && out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

function notifyKindLabel(k: string): string {
  return NOTIFY_KINDS[k] || k;
}

// URL 里的凭据打码：key / token / access_token / sign 的值换成 ***，其余照旧（方便核对域名）。
// 表格和预览都走它 —— 截图发出去不该带着别人的 SendKey。
function notifyMask(u: any) {
  if (!u) return '';
  return String(u).replace(/([?&](?:key|token|access_token|sign|secret|sendkey|device_key)=)[^&]*/gi, '$1***');
}

function notifyEventLabel(e: any) {
  const m: Record<string, string> = { task_ok: '任务成功', task_fail: '任务失败', circuit: '熔断', plugin: '插件喊话', system: '面板' };
  return m[e] || e;
}

function notifyRouteSummary(r: any) {
  let when;
  if (r.at && r.at.cron) {
    when = '定时 ' + r.at.cron;
  } else if (r.events && r.events.length) {
    when = r.events.map(notifyEventLabel).join(' / ');
  } else {
    when = '全部事件';
  }
  return when + ' → ' + (r.channel_name || r.channel);
}

function notifyChannelTarget(c: any) {
  if (c.kind === 'smtp') {
    return ((c.to || []).join(', ') + ' @ ' + (c.host || '') + ':' + (c.port || '')).trim();
  }
  if (c.kind === 'telegram') return 'chat ' + (c.chat_id || '?');
  if (c.kind === 'serverchan') return c.has_secret ? 'SendKey ***' : '（没填 SendKey）';
  if (c.kind === 'ntfy') return (notifyMask(c.url || '') + '/' + (c.topic || '')).replace(/\/+$/, '');
  return notifyMask(c.url || '') || '（没填地址）';
}

async function renderNotifyTab() {
  const errBox = $('notify-error');
  const list = $('notify-rows');
  if (!list) return;
  let d;
  try {
    d = await api('/api/notify');
  } catch (e) {
    clear(list);
    list.append(el('div', 'nrow-sub', (e as Error).message || '读不到通知配置'));
    return;
  }
  NOTIFY.data = d;
  errBox.classList.toggle('hidden', d.ok !== false);
  errBox.textContent = d.ok === false ? ('配置有问题：' + d.error) : '';
  $('notify-counts').textContent =
    '待发 ' + d.counts.pending + ' · 成功 ' + d.counts.ok + ' · 放弃 ' + d.counts.failed;
  const routes = d.routes || [];
  const chans = d.channels || [];
  if (NOTIFY.seg === 'routes') {
    if (!routes.some((r: any) => r.id === NOTIFY.route)) NOTIFY.route = routes.length ? routes[0].id : null;
  } else if (!chans.some((c: any) => c.id === NOTIFY.channel)) {
    NOTIFY.channel = chans.length ? chans[0].id : null;
  }
  renderNotifySide();
  renderNotifyMain();
  renderNotifyOutbox();
}

function renderNotifySide() {
  const d = NOTIFY.data;
  if (!d) return;
  const list = $('notify-rows');
  clear(list);
  for (const btn of document.querySelectorAll<HTMLElement>('#notify-seg .seg-item')) {
    btn.setAttribute('aria-pressed', btn.dataset.seg === NOTIFY.seg ? 'true' : 'false');
  }
  const addBtn = $('notify-add');
  addBtn.textContent = NOTIFY.seg === 'routes' ? '+ 新建推送' : '+ 添加渠道';
  // 「全局」不需要列表，也不需要新建按钮：左栏只留段控，别撑一个空盒子
  const isSettings = NOTIFY.seg === 'settings';
  addBtn.classList.toggle('hidden', isSettings);
  list.classList.toggle('hidden', isSettings);
  const foot = document.querySelector<HTMLElement>('.notify-side-foot');
  if (foot) foot.classList.toggle('hidden', isSettings);
  if (NOTIFY.seg === 'routes') {
    for (const r of d.routes || []) {
      const row = el('button', 'nrow');
      row.type = 'button';
      if (r.id === NOTIFY.route) row.classList.add('is-on');
      if (!r.enabled || !r.channel_enabled) row.classList.add('is-off');
      if (!r.channel_ok) row.classList.add('is-bad');
      const name = el('span', 'nrow-name');
      name.append(el('span', 'nrow-dot'));
      name.append(document.createTextNode(r.name || r.id));
      row.append(name);
      row.append(el('div', 'nrow-sub', notifyRouteSummary(r)));
      row.addEventListener('click', () => {
        NOTIFY.route = r.id;
        renderNotifySide();
        renderNotifyMain();
      });
      list.append(row);
    }
  } else {
    for (const c of d.channels || []) {
      const row = el('button', 'nrow');
      row.type = 'button';
      if (c.id === NOTIFY.channel) row.classList.add('is-on');
      if (!c.enabled) row.classList.add('is-off');
      const name = el('span', 'nrow-name');
      name.append(el('span', 'nrow-dot'));
      name.append(document.createTextNode(c.name || c.id));
      row.append(name);
      row.append(el('div', 'nrow-sub', notifyKindLabel(c.kind) + ' · ' + notifyChannelTarget(c)));
      row.addEventListener('click', () => {
        NOTIFY.channel = c.id;
        renderNotifySide();
        renderNotifyMain();
      });
      list.append(row);
    }
  }
}

// 小工具：一行「标签 + 控件 +（可选）提示」
function notifyLine(label: string, node: any, hint?: string | null, wide?: boolean) {
  const line = el('div', 'chan-line' + (wide ? ' wide' : ''));
  line.append(el('span', 'chan-label', label));
  line.append(node);
  if (hint) line.append(el('span', 'chan-hint', hint));
  return line;
}

function notifyMultiSelect(initial: any, emptyText: string) {
  const input = el('input');
  input.type = 'hidden';
  input.value = (initial || []).join(',');
  let other: any = null; // 另一侧的隐藏 input（互斥用）

  const wrap = el('div', 'ms');
  const control = el('button', 'ms-control');
  control.type = 'button';
  control.setAttribute('role', 'combobox');
  control.setAttribute('aria-expanded', 'false');
  const label = el('span', 'ms-label');
  const caret = el('span', 'ms-caret', '▾');
  control.append(label, caret);

  const pop = el('div', 'ms-pop hidden');
  pop.setAttribute('role', 'listbox');
  const list = el('div', 'ms-list');
  const custom = el('div', 'ms-custom');
  const customIn = el('input', 'ms-custom-input');
  customIn.type = 'text';
  customIn.placeholder = '或手填前缀，如 mcloud*（回车添加）';
  custom.append(customIn);
  pop.append(list, custom);

  const read = (node?: any) =>
    String((node || input).value || '').split(',').map((x) => x.trim()).filter(Boolean);
  const write = (list2: any[]) => {
    input.value = list2.join(',');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  const paint = () => {
    const cur = read();
    // 收起时的显示：已选项直接摆出来（能一眼看到选了什么），空着就说「全部插件」
    label.textContent = '';
    if (!cur.length) {
      label.append(el('span', 'ms-placeholder', emptyText));
    } else {
      for (const v of cur) {
        const t = el('span', 'ms-chip');
        t.append(el('span', '', v));
        const x = el('button', 'ms-chip-x', '×');
        x.type = 'button';
        x.title = '取消 ' + v;
        x.setAttribute('aria-label', '取消 ' + v);
        x.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation(); // 别把下拉一起点开
          write(read().filter((y) => y !== v));
        });
        t.append(x);
        label.append(t);
      }
    }
    // 勾选框状态跟着走（清单里可能有手填的值，那些不在清单里，用 chip 删）
    for (const [name, box] of Object.entries(boxes)) {
      box.checked = cur.includes(name);
    }
  };

  const boxes: Record<string, HTMLInputElement> = {};
  const rebuild = () => {
    const names = Array.from(new Set([
      ...(state.plugins || []).map((p) => p && p.name),
      ...(state.files || []).map((f) => f && f.name),
    ].filter(Boolean))).sort();
    list.textContent = '';
    for (const k of Object.keys(boxes)) delete boxes[k];
    if (!names.length) {
      list.append(el('p', 'ms-empty', '还没有插件'));
      return;
    }
    for (const name of names) {
      const row = el('label', 'ms-opt');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = name;
      const txt = el('span', 'ms-opt-name', name);
      row.append(cb, txt);
      cb.addEventListener('change', () => {
        const cur = read();
        const i = cur.indexOf(name);
        if (cb.checked && i < 0) {
          cur.push(name);
          // 互斥：从对面拿走
          if (other) {
            const oc = read(other).filter((y) => y !== name);
            if (read(other).length !== oc.length) {
              other.value = oc.join(',');
              other.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
          write(cur);
        } else if (!cb.checked && i >= 0) {
          cur.splice(i, 1);
          write(cur);
        }
      });
      boxes[name] = cb;
      list.append(row);
    }
  };

  const close = () => {
    pop.classList.add('hidden');
    control.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDoc, true);
  };
  const onDoc = (ev: Event) => {
    if (!(ev.target instanceof Node) || !wrap.contains(ev.target)) close();
  };
  const open = () => {
    rebuild();
    paint();
    pop.classList.remove('hidden');
    control.setAttribute('aria-expanded', 'true');
    document.addEventListener('mousedown', onDoc, true);
    customIn.value = '';
  };
  control.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (pop.classList.contains('hidden')) open();
    else close();
  });
  customIn.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ',') return;
    ev.preventDefault();
    const v = customIn.value.trim().replace(/[,，]+$/, '');
    if (!v) return;
    const cur = read();
    if (!cur.includes(v)) cur.push(v);
    customIn.value = '';
    write(cur);
    rebuild();
    paint();
  });
  wrap.addEventListener('keydown', (ev) => {
    if ((ev as KeyboardEvent).key === 'Escape') close();
  });
  input.addEventListener('input', paint);

  wrap.append(input, control, pop);
  paint();
  return {
    node: wrap,
    input,
    setOther(node: any) { other = node; },
  };
}

function notifyInput(value: any, placeholder?: string, type?: string) {
  const i = el('input', 'input');
  i.type = type || 'text';
  i.placeholder = placeholder || '';
  i.value = value === undefined || value === null ? '' : String(value);
  return i;
}

function notifySelect(pairs: any[], cur?: string) {
  const s = el('select', 'input');
  for (const pair of pairs) {
    const o = el('option', '', pair[1]);
    o.value = pair[0];
    if ((cur || '') === pair[0]) o.selected = true;
    s.append(o);
  }
  return s;
}

function notifyGroup(title: string) {
  const g = el('div', 'chan-group');
  g.append(el('h4', '', title));
  return g;
}

function notifyEmpty(box: HTMLElement, title: string, text?: string, buttons: any[] = []) {
  const wrap = el('div', 'notify-empty');
  wrap.append(el('h3', '', title));
  wrap.append(el('p', '', text));
  const acts = el('div', 'chan-actions');
  for (const b of buttons) acts.append(b);
  wrap.append(acts);
  box.append(wrap);
  return wrap;
}


function renderNotifyMain() {
  const box = $('notify-main');
  if (!box) return;
  clear(box);
  const d = NOTIFY.data;
  if (!d) return;
  if (NOTIFY.seg === 'settings') {
    renderNotifySettings(box);
    return;
  }
  if (NOTIFY.draft && ((NOTIFY.seg === 'routes' && !NOTIFY.draft.id) || (NOTIFY.seg === 'channels' && !NOTIFY.draft.id))) {
    if (NOTIFY.seg === 'routes') renderRouteEditor(box, NOTIFY.draft);
    else renderChannelEditor(box, NOTIFY.draft);
    return;
  }
  if (NOTIFY.seg === 'routes') {
    const r = (d.routes || []).find((x: any) => x.id === NOTIFY.route);
    if (!r) {
      const add = el('button', 'btn btn-primary', '新建推送');
      add.type = 'button';
      add.addEventListener('click', () => notifyAdd());
      const toChan = el('button', 'btn', '去加渠道');
      toChan.type = 'button';
      toChan.addEventListener('click', () => {
        NOTIFY.seg = 'channels';
        renderNotifySide();
        renderNotifyMain();
      });
      notifyEmpty(
        box,
        '还没有推送规则',
        '推送 = 什么时候、把什么内容、发到哪个渠道。先有一个渠道（怎么发），再建推送（发给谁）。',
        [add, toChan],
      );
      return;
    }
    renderRouteEditor(box, r);
  } else {
    const c = (d.channels || []).find((x: any) => x.id === NOTIFY.channel);
    if (!c) {
      const add = el('button', 'btn btn-primary', '添加渠道');
      add.type = 'button';
      add.addEventListener('click', () => notifyAdd());
      notifyEmpty(
        box,
        '还没有渠道',
        '渠道是投递端：企业微信机器人、Server酱、SMTP 邮件、自定义 webhook 都算。一个渠道可以被多条推送引用。',
        [add],
      );
      return;
    }
    renderChannelEditor(box, c);
  }
}

function notifyCheck(label: string, checked: boolean) {
  const wrap = el('label', 'chan-check');
  const i = el('input');
  i.type = 'checkbox';
  i.checked = !!checked;
  wrap.append(i);
  wrap.append(document.createTextNode(label));
  return { node: wrap, input: i };
}

function notifyFoot(box: HTMLElement, buttons: any[] = []) {
  const foot = el('div', 'chan-actions');
  for (const b of buttons) foot.append(b);
  box.append(foot);
  return foot;
}

function notifyBtn(text: string, kind?: string, onClick?: () => void) {
  const b = el('button', 'btn' + (kind ? ' ' + kind : ''), text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------- 推送编辑器

function renderRouteEditor(box: HTMLElement, r: any) {
  const d = NOTIFY.data;
  if (!d) return;
  const chans = d.channels || [];

  // ---- 基本 ----
  const g1 = notifyGroup('基本');
  const grid1 = el('div', 'chan-grid');
  const name = notifyInput(r.name || r.id, '比如 任务失败 → 手机');
  const chanPairs = chans.map((c: any) => [c.id, (c.name || c.id) + ' · ' + notifyKindLabel(c.kind)]);
  if (!r.channel_ok) chanPairs.unshift([r.channel, r.channel + '（渠道缺失！）']);
  const chan = notifySelect(chanPairs, r.channel);
  const en = notifyCheck('启用', r.enabled);
  grid1.append(notifyLine('名字', name));
  grid1.append(notifyLine('渠道', chan));
  const enLine = el('div', 'chan-line');
  enLine.append(el('span', 'chan-label', '状态'));
  enLine.append(en.node);
  grid1.append(enLine);
  if (!r.channel_ok) {
    grid1.append(
      notifyLine('', el('span', 'chan-hint', '这条推送引用的渠道已经不在了，不会投递。选一个现有渠道再保存。'), ''),
    );
  }
  g1.append(grid1);
  box.append(g1);

  // ---- 什么时候推 ----
  const g2 = notifyGroup('什么时候推');
  const mode = r.at && r.at.cron ? 'at' : 'events';
  const seg = el('div', 'seg');
  const segEvents = el('button', 'seg-item', '事件触发');
  const segAt = el('button', 'seg-item', '定时推送');
  segEvents.type = 'button';
  segAt.type = 'button';
  segEvents.setAttribute('aria-pressed', mode === 'events' ? 'true' : 'false');
  segAt.setAttribute('aria-pressed', mode === 'at' ? 'true' : 'false');
  seg.append(segEvents);
  seg.append(segAt);
  g2.append(seg);

  const eventsBox = el('div');
  const atBox = el('div');
  atBox.classList.toggle('hidden', mode !== 'at');
  eventsBox.classList.toggle('hidden', mode === 'at');

  // 事件触发
  const evWrap = el('div', 'chan-checks');
  // 「成功」和「失败」是两类事件：都勾 = 每次运行都推（想「只看运行后推送」就这么选）。
  // 只勾成功、配合下面的「只收」＝ 只推某个插件的每次运行。
  const EVENTS = [
    ['task_ok', '任务成功'],
    ['task_fail', '任务失败'],
    ['circuit', '熔断'],
    ['plugin', '插件喊话'],
    ['system', '面板自身'],
  ];
  const evInputs: Record<string, HTMLInputElement> = {};
  for (const pair of EVENTS) {
    const c = notifyCheck(pair[1], (r.events || []).indexOf(pair[0]) >= 0);
    evInputs[pair[0]] = c.input;
    evWrap.append(c.node);
  }
  eventsBox.append(evWrap);
  eventsBox.append(
    el('p', 'chan-hint',
      '一个都不勾 = 全部事件都收。想「每次跑完都告诉我」就同时勾上任务成功 + 任务失败；'
      + '只想推某个插件，把它填进下面的「只收」（支持前缀通配，比如 mcloud*）。'),
  );
  const eg = el('div', 'chan-grid');
  // 多选下拉：点开勾选，收起只看已选 —— 两排胶囊太占高度
  const inc = notifyMultiSelect(r.include_plugins, '全部插件（不限制）');
  const exc = notifyMultiSelect(r.exclude_plugins, '都不排除');
  inc.setOther(exc.input);
  exc.setOther(inc.input);
  eg.append(notifyLine('只收插件', inc.node, null, true));
  eg.append(notifyLine('不收插件', exc.node, null, true));
  eventsBox.append(eg);

  // 定时推送
  const ag = el('div', 'chan-grid');
  const cron = notifyInput((r.at && r.at.cron) || '', '0 9 * * *（分 时 日 月 周）');
  ag.append(notifyLine('cron', cron));
  const content = notifySelect(
    [
      ['summary', '最近 24 小时运行摘要'],
      ['fixed', '固定文本（自己写）'],
    ],
    (r.at && r.at.content) || 'summary',
  );
  ag.append(notifyLine('内容', content));
  const bodyTpl = el('textarea', 'input');
  bodyTpl.rows = 3;
  bodyTpl.placeholder = '固定文本模式下的正文，可用 {{date}} {{time}}';
  bodyTpl.value = (r.at && r.at.body_template) || '';
  ag.append(notifyLine('正文', bodyTpl, '', true));
  const nextHint = el(
    'p',
    'chan-hint',
    r.at && r.at.next
      ? '下一次：' + new Date(r.at.next).toLocaleString()
      : '保存后会算出下一次触发时间。',
  );
  ag.append(nextHint);
  atBox.append(ag);
  g2.append(eventsBox);
  g2.append(atBox);
  box.append(g2);

  const syncMode = (m: string) => {
    segEvents.setAttribute('aria-pressed', m === 'events' ? 'true' : 'false');
    segAt.setAttribute('aria-pressed', m === 'at' ? 'true' : 'false');
    eventsBox.classList.toggle('hidden', m === 'at');
    atBox.classList.toggle('hidden', m !== 'at');
    seg.dataset.mode = m;
  };
  seg.dataset.mode = mode;
  segEvents.addEventListener('click', () => syncMode('events'));
  segAt.addEventListener('click', () => syncMode('at'));

  // ---- 标题 ----
  const g3 = notifyGroup('推送标题');
  const titleTpl = notifyInput(
    r.title_template || '',
    '[告警] {{title}}（{{plugin}}）',
  );
  const preview = el('div', 'chan-preview', '');
  const renderPreview = () => {
    const tpl = titleTpl.value.trim();
    const sample = tpl
      ? tpl
          .replace(/\{\{title\}\}/g, '任务失败')
          .replace(/\{\{level\}\}/g, 'warn')
          .replace(/\{\{plugin\}\}/g, 'mcloud')
          .replace(/\{\{task\}\}/g, 'sign')
          .replace(/\{\{time\}\}/g, '09:12')
          .replace(/\{\{date\}\}/g, '2026-11-14')
      : '任务失败';
    preview.textContent = '预览：' + sample;
  };
  titleTpl.addEventListener('input', renderPreview);
  renderPreview();
  g3.append(notifyLine('模板', titleTpl, '留空 = 用通知自己的标题。可用 {{title}} {{level}} {{plugin}} {{task}} {{time}} {{date}}'));
  g3.append(preview);
  box.append(g3);

  // ---- 门槛与静默 ----
  const g4 = notifyGroup('门槛与静默');
  const grid4 = el('div', 'chan-grid');
  const lvl = notifySelect(
    [
      ['', '跟随全局'],
      ['info', 'info 及以上'],
      ['warn', 'warn 及以上'],
      ['error', '只收 error'],
    ],
    r.min_level || '',
  );
  const quiet = notifyInput(r.quiet_hours || '', '比如 23:00-07:00（空 = 跟随全局）');
  grid4.append(notifyLine('等级', lvl));
  grid4.append(notifyLine('静默', quiet));
  g4.append(grid4);
  box.append(g4);

  // ---- 底部动作 ----
  const save = notifyBtn('保存', 'btn-primary', () =>
    notifySaveRoute(r, {
      name: name.value.trim(),
      channel: chan.value,
      enabled: en.input.checked,
      mode: seg.dataset.mode,
      events: Object.keys(evInputs).filter((k) => evInputs[k].checked),
      // 值在**隐藏 input** 上：notifyMultiSelect 返回的是 {node, input, setOther}，没有 value。
      // 写成 inc.value 会拿到 undefined → 存盘后「只收/不收」永远是空数组
      // （填完插件点保存就消失，重新打开变成「全部插件（不限制）」）。
      include: inc.input.value,
      exclude: exc.input.value,
      cron: cron.value.trim(),
      content: content.value,
      bodyTpl: bodyTpl.value,
      titleTpl: titleTpl.value,
      minLevel: lvl.value,
      quiet: quiet.value.trim(),
    }),
  );
  const test = notifyBtn('试发', '', () => notifyTestRoute(r.id));
  const toggle = notifyBtn(r.enabled ? '停用（配置保留）' : '启用', '', () => notifyToggleRoute(r));
  const del = notifyBtn('删除推送', 'btn-danger', () => notifyDeleteRoute(r));
  notifyFoot(box, [save, test, toggle, del]);
  box.append(
    el('p', 'chan-hint', '停用只是这一条不再投递，配置全保留；删除只删这条规则，渠道还在。'),
  );
}

async function notifySaveRoute(r: any, f: any) {
  const body = {
    name: f.name || r.id,
    channel: f.channel,
    enabled: f.enabled,
    events: f.events,
    include_plugins: splitList(f.include),
    exclude_plugins: splitList(f.exclude),
    min_level: f.minLevel || '',
    quiet_hours: f.quiet,
    title_template: f.titleTpl.trim(),
    at:
      f.mode === 'at'
        ? { cron: f.cron, content: f.content, body_template: f.bodyTpl }
        : null,
  };
  if (f.mode === 'at' && !f.cron) {
    notify('定时推送要填 cron，比如 0 9 * * *', 'err');
    return;
  }
  try {
    if (r.id) {
      await api('/api/notify/routes/' + encodeURIComponent(r.id), {
        method: 'PATCH',
        body,
      });
    } else {
      // 新建：POST 之后服务端给 id，选中它
      const d = await api('/api/notify/routes', { method: 'POST', body });
      const last = (d.routes || []).slice(-1)[0];
      NOTIFY.route = last ? last.id : null;
      NOTIFY.draft = null;
    }
    notify('推送已保存', 'ok');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '保存失败', 'err');
  }
}

async function notifyTestRoute(id: string) {
  try {
    const d = await api('/api/notify/routes/' + encodeURIComponent(id) + '/test', {
      method: 'POST',
      body: {},
    });
    const one = (d.results && d.results[0]) || {};
    notify(one.ok ? '试发成功' : '试发失败：' + (one.error || '未知原因'), one.ok ? 'ok' : 'err');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '试发失败', 'err');
  }
}

async function notifyToggleRoute(r: any) {
  try {
    await api('/api/notify/routes/' + encodeURIComponent(r.id) + '/toggle', {
      method: 'POST',
      body: {},
    });
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '操作失败', 'err');
  }
}

async function notifyDeleteRoute(r: any) {
  if (!(await askConfirm('删除推送「' + (r.name || r.id) + '」？渠道 ' + r.channel + ' 会保留。', '删除'))) return;
  try {
    await api('/api/notify/routes/' + encodeURIComponent(r.id), { method: 'DELETE' });
    NOTIFY.route = null;
    notify('推送已删除（渠道保留）', 'ok');
    await renderNotifyTab();
  } catch (e) {
    notify((e as Error).message || '删除失败', 'err');
  }
}


// ---------------------------------------------------------------- 渠道编辑器

// 密钥控件：三态 —— 未设置（明文输入）/ 已设置 *** + [替换][清除] / 清除待保存。
// 「留空 = 不改」和「清除」必须分开：前者是没动，后者是显式发空串。
function notifySecretBox(has: boolean, placeholder?: string) {
  const wrap = el('div', 'chan-secret');
  const st = { mode: has ? 'keep' : 'edit' };
  const input = notifyInput('', placeholder || '填上凭据', 'password');
  const setText = el('span', 'chan-secret-set', '');
  const btnReplace = notifyBtn('替换', 'btn-sm');
  const btnClear = notifyBtn('清除', 'btn-sm');
  const btnUndo = notifyBtn('撤销', 'btn-sm');
  const render = () => {
    clear(wrap);
    if (st.mode === 'edit') {
      wrap.append(input);
      if (has) wrap.append(btnUndo);
      return;
    }
    if (st.mode === 'clear') {
      setText.textContent = '保存后清空';
      wrap.append(setText, btnUndo);
      return;
    }
    setText.textContent = '已设置 ***';
    wrap.append(setText, btnReplace, btnClear);
  };
  btnReplace.addEventListener('click', () => {
    st.mode = 'edit';
    input.value = '';
    render();
    input.focus();
  });
  btnClear.addEventListener('click', () => {
    st.mode = 'clear';
    render();
  });
  btnUndo.addEventListener('click', () => {
    st.mode = has ? 'keep' : 'edit';
    render();
  });
  render();
  return {
    node: wrap,
    // undefined = 不改；'' = 清除；其它 = 新值
    value: () => (st.mode === 'clear' ? '' : st.mode === 'edit' ? input.value.trim() : undefined),
  };
}

function notifyHeaderPairs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function renderChannelEditor(box: HTMLElement, c: any) {
  const isNew = !c.id;
  const kind = c.kind || 'wecom';
  const fields: string[] = KIND_FIELDS[kind] || ['url'];
  const vals: Record<string, any> = {};

  // ---- 基本 ----
  const g1 = notifyGroup('基本');
  const grid1 = el('div', 'chan-grid');
  const name = notifyInput(c.name || c.id || '', '比如 Server酱 · 手机');
  grid1.append(notifyLine('名字', name));
  const kindPairs = Object.keys(NOTIFY_KINDS).map((k) => [k, NOTIFY_KINDS[k]]);
  const kindSel = notifySelect(kindPairs, kind);
  kindSel.disabled = !isNew;
  grid1.append(
    notifyLine('类型', kindSel, isNew ? '' : '类型建好就不改（换类型请新建一个渠道）'),
  );
  const en = notifyCheck('启用', c.enabled !== false);
  const enLine = el('div', 'chan-line');
  enLine.append(el('span', 'chan-label', '状态'));
  enLine.append(en.node);
  grid1.append(enLine);
  if (isNew) {
    kindSel.addEventListener('change', () => {
      // 换类型要换字段集合：存草稿再重画（已填的值留着）
      const keep: Record<string, any> = { id: null, name: name.value, kind: kindSel.value, enabled: en.input.checked };
      for (const k of Object.keys(vals)) {
        const v = vals[k];
        keep[k] = v && typeof v.value === 'function' ? v.value() : undefined;
      }
      NOTIFY.draft = Object.assign({}, c, keep);
      renderNotifyMain();
    });
  }
  g1.append(grid1);
  box.append(g1);

  // ---- 连接 ----
  const g2 = notifyGroup('连接');
  const grid2 = el('div', 'chan-grid');
  const hasSecret = !!c.has_secret || (kind === 'smtp' && !!c.has_pass);

  const addField = (key: string) => {
    if (key === 'url') {
      const i = notifyInput(c.url || '', 'https://…');
      vals.url = i;
      grid2.append(
        notifyLine('地址', i, kind === 'serverchan' ? '留空 = 官方 sctapi.ftqq.com' : '', true),
      );
      return;
    }
    if (key === 'secret' || key === 'pass') {
      const s = notifySecretBox(hasSecret, key === 'pass' ? 'SMTP 密码 / 授权码' : '凭据');
      vals[key] = s;
      grid2.append(notifyLine(key === 'pass' ? '密码' : '密钥', s.node));
      return;
    }
    if (key === 'chat_id') {
      const i = notifyInput(c.chat_id || '', '比如 123456789');
      vals.chat_id = i;
      grid2.append(notifyLine('chat_id', i));
      return;
    }
    if (key === 'topic') {
      const i = notifyInput(c.topic || '', '比如 panel');
      vals.topic = i;
      grid2.append(notifyLine('topic', i));
      return;
    }
    if (key === 'priority') {
      const i = notifyInput(c.priority || 5, '1-10，默认 5', 'number');
      vals.priority = i;
      grid2.append(notifyLine('优先级', i));
      return;
    }
    if (key === 'method') {
      const s = notifySelect([['POST', 'POST'], ['GET', 'GET']], c.method || 'POST');
      vals.method = s;
      grid2.append(notifyLine('方法', s));
      return;
    }
    if (key === 'content_type') {
      const s = notifySelect(
        [
          ['json', 'JSON'],
          ['form', 'form（a=1&b=2，自动 url-encode）'],
          ['text', '纯文本'],
        ],
        c.content_type || 'json',
      );
      vals.content_type = s;
      grid2.append(notifyLine('编码', s));
      return;
    }
    if (key === 'headers') {
      const t = el('textarea', 'input');
      t.rows = 2;
      t.placeholder = '一行一个：X-Token: 值（留空 = 不改；填了就整组替换）';
      if ((c.headers || []).length) t.placeholder = '已设置：' + c.headers.join('、') + '（值不回显）';
      vals.headers = t;
      grid2.append(notifyLine('请求头', t, '', true));
      return;
    }
    if (key === 'template') {
      const t = el('textarea', 'input');
      t.rows = 4;
      t.placeholder = '{"msg":"{{title}}\\n{{body}}"}';
      t.value = c.template || '';
      vals.template = t;
      grid2.append(
        notifyLine('body', t, '变量：{{title}} {{body}} {{level}} {{plugin}} {{task}} {{payload}}', true),
      );
      return;
    }
    if (key === 'host') {
      const i = notifyInput(c.host || '', 'smtp.example.com');
      vals.host = i;
      grid2.append(notifyLine('服务器', i));
      return;
    }
    if (key === 'port') {
      const i = notifyInput(c.port || 465, '465', 'number');
      vals.port = i;
      grid2.append(notifyLine('端口', i));
      return;
    }
    if (key === 'tls') {
      const s = notifySelect(
        [
          ['implicit', 'implicit（465）'],
          ['starttls', 'starttls（587）'],
          ['none', '不加密'],
        ],
        c.tls || 'implicit',
      );
      vals.tls = s;
      grid2.append(notifyLine('加密', s));
      return;
    }
    if (key === 'user') {
      const i = notifyInput(c.user || '', '登录名');
      vals.user = i;
      grid2.append(notifyLine('账号', i));
      return;
    }
    if (key === 'from') {
      const i = notifyInput(c.from || '', '发件人，如 panel@example.com');
      vals.from = i;
      grid2.append(notifyLine('发件人', i));
      return;
    }
    if (key === 'to') {
      const i = notifyInput((c.to || []).join(','), '收件人，逗号分隔');
      vals.to = i;
      grid2.append(notifyLine('收件人', i));
      return;
    }
  };
  for (const k of fields) addField(k);
  g2.append(grid2);
  if (KIND_HINT[kind]) g2.append(el('p', 'chan-hint', KIND_HINT[kind]));
  box.append(g2);

  // 请求预览（只对 HTTP 类有意义）
  if (kind !== 'smtp') {
    const g3 = notifyGroup('请求预览');
    const pv = el('div', 'chan-preview', '');
    const renderPv = () => {
      const url = notifyMask(vals.url ? vals.url.value : c.url || '');
      const m = vals.method ? vals.method.value : c.method || 'POST';
      if (kind === 'custom') {
        pv.textContent = m + ' ' + (url || '（还没填地址）') + ' · ' + (vals.content_type ? vals.content_type.value : c.content_type || 'json');
      } else if (kind === 'serverchan') {
        pv.textContent = 'GET https://sctapi.ftqq.com/***.send?title=…&desp=…';
      } else if (kind === 'telegram') {
        const base = (url || 'https://api.telegram.org').replace(/\/+$/, '');
        pv.textContent = 'POST ' + base + '/bot***/sendMessage';
      } else if (kind === 'gotify') {
        const base = (url || '（还没填地址）').replace(/\/+$/, '');
        pv.textContent = 'POST ' + base + '/message?token=***';
      } else {
        pv.textContent = 'POST ' + (url || '（还没填地址）');
      }
    };
    renderPv();
    if (vals.url) vals.url.addEventListener('input', renderPv);
    if (vals.method) vals.method.addEventListener('change', renderPv);
    if (vals.content_type) vals.content_type.addEventListener('change', renderPv);
    g3.append(pv);
    box.append(g3);
  }

  // 被哪些推送引用
  if (!isNew) {
    const refs = ((NOTIFY.data && NOTIFY.data.routes) || []).filter((r: any) => r.channel === c.id);
    if (refs.length) {
      box.append(
        el(
          'p',
          'chan-refs',
          '被 ' + refs.length + ' 条推送引用：' + refs.map((r: any) => r.name || r.id).join('、') + '（删之前先改它们）',
        ),
      );
    }
  }

  // ---- 底部动作 ----
  const collect = () => {
    const out: Record<string, any> = {
      name: name.value.trim() || c.id || '',
      enabled: en.input.checked,
      kind,
    };
    const grab = (k: string) => {
      const v = vals[k];
      if (!v) return;
      if (k === 'secret' || k === 'pass') {
        const s = v.value();
        if (s !== undefined) out[k] = s;
        return;
      }
      if (k === 'headers') {
        const pairs = notifyHeaderPairs(v.value);
        if (Object.keys(pairs).length) out.headers = pairs;
        return;
      }
      if (k === 'to') {
        out.to = splitList(v.value);
        return;
      }
      if (k === 'port' || k === 'priority') {
        out[k] = Number(v.value) || (k === 'port' ? 465 : 5);
        return;
      }
      out[k] = v.value.trim ? v.value.trim() : v.value;
    };
    for (const k of fields) grab(k);
    return out;
  };

  const save = notifyBtn('保存', 'btn-primary', () => notifySaveChannel(c, collect()));
  const test = notifyBtn('试发', '', () => notifyTestChannel(c));
  const dup = notifyBtn('复制', '', () => notifyDuplicateChannel(c));
  const del = notifyBtn('删除渠道', 'btn-danger', () => notifyDeleteChannel(c));
  const acts = [save, test];
  if (!isNew) acts.push(dup, del);
  if (isNew) {
    acts.push(
      notifyBtn('取消', '', () => {
        NOTIFY.draft = null;
        renderNotifyMain();
      }),
    );
  }
  notifyFoot(box, acts);
  if (!isNew) {
    box.append(
      el('p', 'chan-hint', '复制 = 同类型再来一条（密钥一起带过来），用来做「同一类型、不同 token」。'),
    );
  }
}

