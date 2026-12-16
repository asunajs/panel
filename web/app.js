// 由 tools/web/build.mjs 从 app-base + app-views + app-panels + app-settings + app-misc 拼接生成，别直接改这个文件。
/* ==== app-base.ts ==== */
const TOKEN_KEY = "panel-llrt-token";
const THEME_KEY = "panel-llrt-theme";
const LOG_RING = 500;
const POLL_MS = 5e3;
const state = {
	token: localStorage.getItem(TOKEN_KEY) || "",
	view: "dashboard",
	version: "",
	/** 平台名（windows / macos / linux），来自 /api/state。界面据此换文案与默认值。 */
	os: "",
	/** 界面资源来源（内置 / 界面包）：来自 /api/state 的 `ui`。 */
	ui: {
		source: "builtin",
		version: ""
	},
	/** 装过的界面包版本（`GET /api/ui` 的 installed）。 */
	uiInstalled: [],
	/** 面板仓里有没有给当前版本的界面包（`GET /api/ui/check`）。 */
	uiLatest: null,
	/** 一键更新任务：idle / downloading / ready / draining / restarting / failed。 */
	updateJob: { phase: "idle" },
	update: {},
	auth: false,
	plugins: [],
	/** 插件目录里的文件（含未加载的：语法错的插件只能在界面里修）。 */
	files: [],
	/** 脚本列表（第三方程序 + 可选 cron）。 */
	scripts: [],
	scriptMeta: null,
	/** 通知：铃铛上的未读数 + 列表。 */
	notify: {
		unread: 0,
		items: []
	},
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
	logBackfilled: false,
	/** 最后一条**带 id** 的日志（补发/回填来的才有）。断线重连带它去补空档。 */
	logLastId: null,
	logsPaused: false,
	logLevel: "",
	// 日志来源过滤：panel / plugin / script / http（空 = 全部）
	logSource: "",
	// 磁盘快照（/api/state 的 disk）：{ total, avail, data_bytes, data_files, partial }
	disk: {},
	logQuery: "",
	q: {
		plugins: "",
		tasks: "",
		runs: "",
		scripts: ""
	},
	/** 下拉筛选：按插件过滤任务 / 运行记录。 */
	fp: {
		tasks: "",
		runs: ""
	},
	onlyFailed: false,
	// 任务页是否显示「已删除」（墓碑）的行
	showDeleted: false,
	showManual: false,
	taskSource: "all",
	/** 抽屉当前打开的插件（源码页签保存要用）。 */
	drawerPlugin: null,
	/** 抽屉里放的是插件还是脚本：保存按钮要分流。 */
	drawerKind: "plugin",
	drawerScript: null,
	settingsTab: "general",
	sort: {
		tasks: {
			key: "next_at",
			dir: 1
		},
		runs: {
			key: "id",
			dir: -1
		}
	},
	loaded: false,
	lastSync: 0,
	syncFailed: false,
	frame: 0,
	disabled: [],
	failed: []
};
/** 按 id 取元素。**返回非 null**：id 都写在 index.html 里，缺了就是编程错误 ——
*  以前是 `null.textContent` 当场抛，现在让类型也这么说，调用处不必逐个判空。 */
const $ = (id) => document.getElementById(id);
// ---------------------------------------------------------------- 小工具
function fmtTime(ms) {
	if (!ms) return "—";
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
/** 日志 / 运行记录行的时间：带日期 —— 只显示时分秒的话，隔天翻日志根本
*  不知道是哪天的。月-日 + 时分秒，等宽数字对齐。 */
function fmtLogTime(ms) {
	if (!ms) return "—";
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
function fmtDateTime(ms) {
	if (!ms) return "—";
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return d.getMonth() + 1 + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}
/** 普通用户看的是「多久以前」，不是时间戳。 */
function relTime(ms) {
	if (!ms) return "—";
	const diff = Date.now() - ms;
	if (diff < 0) return "待运行";
	const s = Math.floor(diff / 1e3);
	if (s < 45) return "刚刚";
	if (s < 3600) return Math.floor(s / 60) + " 分钟前";
	if (s < 86400) return Math.floor(s / 3600) + " 小时前";
	if (s < 86400 * 7) return Math.floor(s / 86400) + " 天前";
	return fmtDateTime(ms);
}
function humanMs(ms) {
	if (ms === null || ms === undefined) return "—";
	const s = Math.round(ms / 1e3);
	if (s < 60) return (ms / 1e3).toFixed(1) + " 秒";
	const m = Math.floor(s / 60);
	if (m < 60) return m + " 分 " + s % 60 + " 秒";
	const h = Math.floor(m / 60);
	if (h < 24) return h + " 小时 " + m % 60 + " 分";
	return Math.floor(h / 24) + " 天 " + h % 24 + " 小时";
}
function humanDur(ms) {
	if (ms === null || ms === undefined) return "进行中";
	if (ms < 1e3) return ms + " ms";
	if (ms < 6e4) return (ms / 1e3).toFixed(2) + " s";
	return humanMs(ms);
}
function humanBytes(n) {
	if (n === null || n === undefined) return "—";
	if (n < 1024) return n + " B";
	if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
	return (n / 1024 / 1024).toFixed(1) + " MB";
}
function el(tag, cls, text) {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text !== undefined) node.textContent = String(text);
	return node;
}
function clear(node) {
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
function setText(node, value) {
	if (!node) return;
	const v = value == null ? "" : String(value);
	const only = node.childNodes.length === 1 ? node.firstChild : null;
	if (only && only.nodeType === 3) {
		if (only.nodeValue !== v) only.nodeValue = v;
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
const renderSig = new Map();
function sameAsLast(key, parts) {
	let sig;
	try {
		sig = JSON.stringify(parts);
	} catch (_) {
		return false;
	}
	if (renderSig.get(key) === sig) return true;
	renderSig.set(key, sig);
	return false;
}
function emptyState(node, text, hint) {
	clear(node);
	const wrap = el("div", "empty");
	wrap.append(el("div", "", "∅"), el("div", "", text));
	if (hint) wrap.append(el("div", "hint", hint));
	node.append(wrap);
}
/** 命中高亮：返回 DocumentFragment（不拼 HTML）。 */
function markText(text, q) {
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
		const m = document.createElement("mark");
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
function notice(msg, kind) {
	const box = $("notices");
	const k = (kind || "info") + "|" + msg;
	const same = [...box.children].find((e) => e.dataset.key === k);
	if (same) {
		const n = Number(same.dataset.count || 1) + 1;
		same.dataset.count = String(n);
		const c = same.querySelector(".notice-count");
		if (c) c.textContent = "×" + n;
		else same.querySelector(".notice-body").insertAdjacentHTML("afterend", "<span class=\"notice-count\">×" + n + "</span>");
		return same;
	}
	const el = document.createElement("div");
	el.className = "notice notice-" + (kind || "info");
	el.dataset.key = k;
	el.dataset.count = "1";
	el.setAttribute("role", kind === "err" ? "alert" : "status");
	const body = document.createElement("div");
	body.className = "notice-body";
	body.textContent = msg;
	const x = document.createElement("button");
	x.type = "button";
	x.className = "notice-x";
	x.setAttribute("aria-label", "关闭这条提示");
	x.textContent = "×";
	x.addEventListener("click", () => el.remove());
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
function notify(msg, kind) {
	const text = msg == null ? "" : String(msg);
	const k = kind || "info";
	// 只看**长度**，不看是不是错误：
	// 「mcloud 当前没有在跑的任务」这种一句话的错误结果，用户一眼就懂，不需要一直摆在右上角让他去关；
	// 真正需要细看的错误（带路径、带字节数、带 os error）本来就很长，自然会去右边。
	const long = text.length > NOTICE_MIN_LEN || text.includes("\n");
	if (!long) {
		toast(text, k === "err");
		return null;
	}
	return notice(text, k);
}
const toast = (msg, isErr) => {
	const t = $("toast");
	t.textContent = msg;
	t.className = "toast" + (isErr ? " toast-err" : "");
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => {
		t.className = "toast hidden";
	}, 2600);
};
function banner(msg, isOk) {
	const b = $("banner");
	if (!msg) {
		b.className = "banner hidden";
		return;
	}
	b.textContent = msg;
	b.className = "banner" + (isOk ? " banner-ok" : "");
}
function matches(text, q) {
	return !q || String(text || "").toLowerCase().includes(q.toLowerCase());
}
/** 记账名给人看：`@script` 是脚本运行，不是插件。 */
function pluginLabel(name) {
	return name === "@script" ? "脚本" : name;
}
/** 通用排序：undefined/null 永远排在后面，数字按数值、其它按本地化字符串。 */
function sortBy(rows, sort, getters) {
	const arr = rows.slice();
	const get = getters && getters[sort.key] || ((r) => r[sort.key]);
	arr.sort((a, b) => {
		const va = get(a);
		const vb = get(b);
		if (va === vb) return 0;
		if (va === null || va === undefined) return 1;
		if (vb === null || vb === undefined) return -1;
		if (typeof va === "number" && typeof vb === "number") return (va - vb) * sort.dir;
		return String(va).localeCompare(String(vb), "zh") * sort.dir;
	});
	return arr;
}
// ---------------------------------------------------------------- 主题
function applyTheme(name) {
	document.documentElement.setAttribute("data-theme", name);
	$("theme-toggle").setAttribute("aria-label", name === "dark" ? "切换到浅色" : "切换到深色");
	localStorage.setItem(THEME_KEY, name);
	// 内嵌的插件页是另一个 document，收不到 data-theme 的变化：直接告诉它。
	pushThemeToFrame();
}
function initTheme() {
	const saved = localStorage.getItem(THEME_KEY);
	if (saved === "dark" || saved === "light") {
		applyTheme(saved);
		return;
	}
	const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
	applyTheme(dark ? "dark" : "light");
}
// ---------------------------------------------------------------- API
class Unauthorized extends Error {}
/** api() 抛的错：带上后端给的 code（`plugin_busy` 这类）和 HTTP 状态。 */
class ApiError extends Error {
	code;
	status;
}
/** 面板自己的 JSON 接口。返回 `any`：各端点的形状不一样，调用方按需收窄 ——
*  这是**序列化边界**，比在这里编一套假类型诚实。 */
async function api(path, opt = {}) {
	const headers = Object.assign({}, opt.headers || {});
	if (state.token) headers["x-panel-token"] = state.token;
	if (opt.method && opt.method !== "GET") headers["x-panel"] = "1";
	// body 只收对象：字符串不会带 content-type，后端的 Json 提取器会回 415
	// （HANDOFF §7.14 踩过）。这里直接拦，比在调用处写注释管用。
	let body = opt.body;
	if (typeof body === "string") {
		throw new Error("api() 别传字符串 body：传对象，让它自己序列化（字符串不带 content-type，后端会 415）");
	}
	if (body !== undefined) {
		body = JSON.stringify(body);
		headers["content-type"] = "application/json";
	}
	const init = {
		method: opt.method,
		headers,
		body,
		signal: opt.signal
	};
	const resp = await fetch(path, init);
	if (resp.status === 401) throw new Unauthorized("需要令牌");
	if (!resp.ok) {
		const text = (await resp.text().catch(() => "")).trim();
		// 后端的错误体是 JSON（code/error/ref）。直接显示整串 JSON
		// 用户看到的是 {"code":"not_found",...} —— 取 error，并把 ref 带上。
		let msg = text;
		let code = "";
		try {
			const j = JSON.parse(text);
			if (j && j.error) msg = j.error + (j.ref ? "（编号 " + j.ref + "）" : "");
			if (j && j.code) code = String(j.code);
		} catch (e) {}
		const err = new ApiError(msg || "HTTP " + resp.status);
		// 调用方偶尔要看「是哪一类失败」（比如 plugin_busy = 插件正忙，不必重试）
		err.code = code;
		err.status = resp.status;
		throw err;
	}
	const ct = resp.headers.get("content-type") || "";
	return ct.includes("json") ? resp.json() : resp.text();
}
/** 首次运行：还没有口令凭据时，让用户当场设一个。
*
* 为什么要有：面板没凭据时是「谁打开都能用」，但界面上只有一行日志说这事 —— 用户看不见。
* 设完**立即生效并当场登录**（服务端已经把 auth 换掉并发好了会话票），不用重启。
* 「先不设」要留着：本地开发就是图快，强迫设置会把人挡在门外。
*/
function showFirstRun(show) {
	// 注意别和「一个插件都没有时的引导」（也用了 first-run）撞 id —— 撞了就会互相抢 class。
	$("setup-gate").classList.toggle("hidden", !show);
	if (show) setTimeout(() => $("fu-token").focus(), 30);
}
async function submitFirstRun(body) {
	const out = $("fu-out");
	clear(out);
	$("fu-hint").textContent = "";
	$("fu-hint").className = "hint";
	try {
		const r = await api("/api/setup", {
			method: "POST",
			body
		});
		if (r.token) {
			// 面板生成的：只显示这一次，必须让人抄下来再继续
			out.append(el("p", "hint", "这是面板生成的口令，只显示这一次，请先抄下来："));
			out.append(el("code", "setup-token", r.token));
			const go = el("button", "btn btn-primary", "抄好了，继续");
			go.type = "button";
			go.addEventListener("click", async () => {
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
		notify("口令已生效，浏览器这边已经登录", "ok");
		await refresh();
		await loadDashboard();
	} catch (e) {
		$("fu-hint").textContent = e instanceof Error ? e.message : "设置失败";
		$("fu-hint").className = "hint hint-err";
	}
}
function showGate(show, hint) {
	$("gate").classList.toggle("hidden", !show);
	$("gate-hint").textContent = hint || "";
	$("gate-hint").className = "hint" + (hint ? " hint-err" : "");
	if (show) setTimeout(() => $("token").focus(), 30);
}
// ---------------------------------------------------------------- 确认弹窗
let confirmResolve = null;
function askConfirm(text, okLabel) {
	$("confirm-text").textContent = text;
	$("confirm-ok").textContent = okLabel || "确认";
	$("confirm").classList.remove("hidden");
	return new Promise((resolve) => {
		confirmResolve = resolve;
	});
}
function settleConfirm(ok) {
	$("confirm").classList.add("hidden");
	const fn = confirmResolve;
	confirmResolve = null;
	if (fn) fn(ok);
}

/* ==== app-views.ts ==== */
// 面板控制台 · 视图与表格：卡片、表格、计划表单、任务操作弹窗。
// ---------------------------------------------------------------- 卡片
function card(label, value, note, unit) {
	const c = el("div", "card");
	// 记下这张卡是哪一项：5s 轮询时靠它原地改数字（见 setCard）。
	c.dataset.k = label;
	c.append(el("div", "card-label", label));
	const v = el("div", "card-value", value);
	if (unit) v.append(el("small", "", unit));
	c.append(v);
	c.append(el("div", "card-note", note || ""));
	return c;
}
/** 卡片已经在场时只改数字：这些值每 5s 都在变，但没必要每轮把整棵卡片树重造一遍。 */
function setCard(box, label, value, note, unit) {
	const c = box.querySelector(".card[data-k=\"" + label + "\"]");
	if (!c) return false;
	const v = c.querySelector(".card-value");
	if (v) {
		// 数字这一格可能是「文本 + <small> 单位」两段：只改文本节点的 nodeValue，
		// 单位那截没变就复用 —— 每 5s 重造这两段就是那条 8.8 节点/秒的锯齿。
		const head = v.firstChild;
		const want = value == null ? "" : String(value);
		if (head && head.nodeType === 3) {
			if (head.nodeValue !== want) head.nodeValue = want;
		} else {
			v.insertBefore(document.createTextNode(want), v.firstChild);
		}
		const unitEl = v.querySelector("small");
		if (unit) {
			if (unitEl) setText(unitEl, unit);
			else v.append(el("small", "", unit));
		} else if (unitEl) {
			unitEl.remove();
		}
	}
	const n = c.querySelector(".card-note");
	if (n) setText(n, note || "");
	return true;
}
function skeletonCards(box, n) {
	for (let i = 0; i < n; i++) {
		const c = el("div", "card");
		c.append(el("div", "skeleton"));
		c.append(el("div", "skeleton"));
		box.append(c);
	}
}
/** 指标分两组：引擎侧（活不活、跑多久）和任务侧（多少活、压不压得住）。 */
function renderCards() {
	const engine = $("cards-engine");
	const taskBox = $("cards-tasks");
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
	const heartbeat = s.heartbeat_ms === undefined ? "—" : s.heartbeat_ms.toFixed(1);
	// 磁盘余量**不上仪表盘**：读数留在 /api/state，低于 500 MiB 时由服务端发 alert。
	// 只有「卡片数量」变了才重建；数字（运行时长/圈数/心跳/库大小）每轮都在变，
	// 走 setCard 原地改 —— 每 5s 重造 12 张卡是这页「DOM 节点只涨不跌」的主犯。
	const built = engine.querySelectorAll(".card").length === 3 && taskBox.querySelectorAll(".card").length === 4 && sameAsLast("cards", [state.plugins.length, state.tasks.length]);
	if (built) {
		setCard(engine, "运行时长", humanMs(s.uptime_ms), "自进程启动");
		setCard(engine, "调度循环", String(s.ticks === undefined ? "—" : s.ticks), "每圈一次任务扫描");
		setCard(engine, "心跳", heartbeat, "最近一圈调度耗时", s.heartbeat_ms === undefined ? "" : "ms");
		setCard(taskBox, "插件", String(state.plugins.length), busy ? busy + " 个正在跑" : "全部空闲");
		setCard(taskBox, "任务", String(state.tasks.length), tripped ? tripped + " 个熔断中" : "全部正常");
		setCard(taskBox, "单次预算", humanMs(s.default_budget_ms), "默认值；单条任务在「任务 → ⋯ → 计划」里改");
		setCard(taskBox, "预算打断", String(s.budget_kills === undefined ? 0 : s.budget_kills), "CPU 预算耗尽次数");
	} else {
		clear(engine);
		clear(taskBox);
		engine.append(card("运行时长", humanMs(s.uptime_ms), "自进程启动"), card("调度循环", String(s.ticks === undefined ? "—" : s.ticks), "每圈一次任务扫描"), card("心跳", heartbeat, "最近一圈调度耗时", s.heartbeat_ms === undefined ? "" : "ms"));
		taskBox.append(card("插件", String(state.plugins.length), busy ? busy + " 个正在跑" : "全部空闲"), card("任务", String(state.tasks.length), tripped ? tripped + " 个熔断中" : "全部正常"), card("单次预算", humanMs(s.default_budget_ms), "默认值；单条任务在「任务 → ⋯ → 计划」里改"), card("预算打断", String(s.budget_kills === undefined ? 0 : s.budget_kills), "CPU 预算耗尽次数"));
	}
	renderHealthCards();
}
/** 面板自己的健康摘要：插件有没有全起来、通知发得出去吗、库涨到多大了。 */
async function loadHealth() {
	try {
		state.health = await api("/api/health");
	} catch (e) {
		state.health = null;
	}
	renderHealthCards();
}
function renderHealthCards() {
	const box = $("cards-health");
	const warn = $("health-warn");
	if (!box) return;
	const h = state.health;
	if (!h) {
		clear(box);
		skeletonCards(box, 4);
		if (warn) {
			warn.classList.add("hidden");
		}
		return;
	}
	const bad = (h.failed || []).length;
	const out = h.outbox || {};
	const db = h.db || {};
	// 同 renderCards：结构没变就只改数字（库大小、发件箱积压每轮都在动）。
	const built = box.querySelectorAll(".card").length === 4 && sameAsLast("health-cards", [bad]);
	if (built) {
		setCard(box, "插件加载", String(h.plugins), bad ? bad + " 个没起来" : "全部加载成功");
		setCard(box, "发件箱", String(out.pending || 0), out.failed ? out.failed + " 条已放弃" : "没有放弃的通知");
		setCard(box, "数据库", humanBytes(db.bytes), "WAL " + humanBytes(db.wal_bytes));
		setCard(box, "保留策略", "2 万条", "运行记录与日志各留最近 2 万条");
	} else {
		clear(box);
		box.append(card("插件加载", String(h.plugins), bad ? bad + " 个没起来" : "全部加载成功"), card("发件箱", String(out.pending || 0), out.failed ? out.failed + " 条已放弃" : "没有放弃的通知"), card("数据库", humanBytes(db.bytes), "WAL " + humanBytes(db.wal_bytes)), card("保留策略", "2 万条", "运行记录与日志各留最近 2 万条"));
	}
	if (!warn) return;
	const list = h.warnings || [];
	if (!list.length) {
		warn.classList.add("hidden");
		warn.textContent = "";
		return;
	}
	warn.classList.remove("hidden");
	setText(warn, "需要看一眼：" + list.join("；"));
}
// ---------------------------------------------------------------- 表格
function pill(cls, text) {
	return el("span", "pill " + cls, text);
}
function runPill(status) {
	if (status === "ok") return pill("pill-ok", "成功");
	if (status === "running") return pill("pill-accent", "运行中");
	// 被重载/卸载打断：既不是成功也不是失败，别用红色吓人。
	if (status === "cancelled") return pill("pill", "已停止");
	return pill("pill-err", "失败");
}
function taskPill(t) {
	// 顺序即优先级：一行里可能同时挂着「已启用」和「已删除」。
	// 「已启用」的语义是「到点会跑」—— 删除的、待采纳的都不会跑，不能这么说。
	if (t.deleted) return pill("pill", "已删除");
	// 插件被停用：任务行还挂在表里（插件没加载，注册不会发生，行是历史遗留），
	// 但它**永远不会跑**。说「已启用」就是在骗人 —— 用户看到 next_at 停在过去，
	// 会以为调度坏了（quark：任务行「已启用 + 下次运行 11-20」，其实插件 11-15 就停用了）。
	if ((state.disabled || []).includes(t.plugin)) {
		const p2 = pill("pill-warn", "插件已停用");
		p2.title = "插件 " + t.plugin + " 已停用（不加载），这条任务不会跑。插件页点「启用」并重载后恢复。";
		return p2;
	}
	if (t.pending_adopt) return pill("pill", "待采纳");
	if (t.tripped) return pill("pill-err", "熔断 ×" + t.trips);
	if (!t.enabled) return pill("", "已暂停");
	if (t.in_flight) return pill("pill-accent", "运行中");
	return pill("pill-ok", "已启用");
}
/** 任务的**历史**运行次数。老接口没有这个字段时退回本进程计数（别显示成 0 骗人）。 */
function runTotal(t) {
	return Number(t && t.runs_total) || 0;
}
/** 带 data-label 的单元格：窄屏时 ::before 会把它当行内标签显示。 */
function td(label, cls, text) {
	const cell = el("td", cls, text);
	cell.dataset.label = label;
	return cell;
}
// 默认预算（毫秒）：优先用服务端的 default_budget_ms；缺失或非正数时显示 300000（5 分钟）。
// 这个数值只影响前端显示，运行时预算仍由服务端配置决定。
function defaultBudgetMs() {
	const s = state.stats || {};
	const n = Number(s.default_budget_ms);
	return Number.isFinite(n) && n > 0 ? n : 3e5;
}
function actionsCell(ops) {
	const td = el("td", "right");
	const wrap = el("div", "actions");
	for (const [label, fn, danger] of ops) {
		const b = el("button", "btn btn-sm" + (danger ? " btn-danger" : ""), label);
		b.type = "button";
		b.addEventListener("click", (ev) => {
			ev.stopPropagation();
			fn();
		});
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
function taskRowActions(t) {
	const cell = el("td", "right");
	const wrap = el("div", "actions");
	const mk = (label, fn, cls, title) => {
		const b = el("button", "btn btn-sm" + (cls ? " " + cls : ""), label);
		b.type = "button";
		if (title) b.title = title;
		b.addEventListener("click", (ev) => {
			ev.stopPropagation();
			fn();
		});
		wrap.append(b);
		return b;
	};
	const restore = () => act("/api/tasks/" + encodeURIComponent(t.plugin) + "/" + encodeURIComponent(t.name) + "/restore", "已恢复 " + t.name);
	if (t.deleted) {
		mk("恢复", restore, "", "恢复后会从当前时间重算下一拍");
	} else if (t.pending_adopt) {
		mk("采纳", () => act(taskPath(t, "schedule"), "已采纳建议 " + t.name, { expr: null }), "", "按插件注册的计划开始调度");
		mk("删除", () => deleteTask(t), "btn-danger");
	} else {
		mk("执行", () => runTask(t), "", "立刻跑一次；插件正忙就排队");
		const more = mk("⋯", () => openTaskPanel(t), "task-more", "计划 / 暂停 / 加载插件 / 删除…");
		more.setAttribute("aria-haspopup", "dialog");
		more.setAttribute("aria-label", "更多操作");
	}
	cell.append(wrap);
	return cell;
}
function rowMessage(text, span, hint) {
	const tr = el("tr");
	const td = el("td");
	td.colSpan = span;
	const wrap = el("div", "empty");
	wrap.append(el("div", "", "∅"), el("div", "", text));
	if (hint) wrap.append(el("div", "hint", hint));
	td.append(wrap);
	tr.append(td);
	return tr;
}
function sortHeaders(view) {
	const ths = document.querySelectorAll("#view-" + view + " th[data-sort]");
	const sort = state.sort[view];
	for (const th of ths) {
		if (th.dataset.sort === sort.key) {
			th.setAttribute("aria-sort", sort.dir > 0 ? "ascending" : "descending");
			let arrow = th.querySelector(".arrow");
			if (!arrow) {
				arrow = el("span", "arrow");
				th.append(arrow);
			}
			arrow.textContent = sort.dir > 0 ? "▲" : "▼";
		} else {
			th.removeAttribute("aria-sort");
			const arrow = th.querySelector(".arrow");
			if (arrow) arrow.remove();
		}
	}
}
let firstRunBuilt = false;
/** 一个插件都没有时的引导：光说「还没有加载任何插件」，新用户不知道下一步做什么。 */
function renderFirstRun() {
	const box = $("first-run");
	if (!box) return;
	if (state.plugins.length) {
		box.classList.add("hidden");
		return;
	}
	box.classList.remove("hidden");
	if (firstRunBuilt) return;
	firstRunBuilt = true;
	const code = (t) => el("code", "", t);
	const step = (parts) => {
		const li = el("li");
		for (const p of parts) li.append(typeof p === "string" ? document.createTextNode(p) : p);
		return li;
	};
	const panel = el("section", "panel");
	const head = el("header", "panel-head");
	head.append(el("h2", "", "开始使用"));
	const body = el("div", "panel-body");
	// 「现在缺什么」摆最前面：新用户最想知道的是「下一步点哪里」，
	// 而不是先读三步说明。口令这一项尤其重要 —— 没设的时候别人打开就能用。
	const ready = el("div", "ready-row");
	const chip = (ok, label, action) => {
		const box = el("span", "ready-chip" + (ok ? " ok" : ""));
		box.append(el("span", "ready-dot", ok ? "✓" : "!"));
		box.append(el("span", "", label));
		if (action) {
			const b = el("button", "btn btn-sm", action.label);
			b.type = "button";
			b.addEventListener("click", action.fn);
			box.append(b);
		}
		return box;
	};
	ready.append(state.auth ? chip(true, "口令已设（别的设备打开要输它）") : chip(false, "还没设口令（本机专用；设了才挡得住别的设备）", {
		label: "去设口令",
		fn: () => showFirstRun(true)
	}));
	ready.append(chip(state.plugins.length > 0, state.plugins.length + " 个插件已加载", {
		label: "去插件页",
		fn: () => {
			location.hash = "#plugins";
		}
	}));
	body.append(ready);
	const steps = el("ol", "steps");
	steps.append(step([
		"把插件文件放进 ",
		code("plugins/"),
		" 目录，例如 ",
		code("plugins/hello.js")
	]), step(["刷新页面。面板启动时会加载目录里所有 .js；之后改了文件，在「插件」页点「扫描」——", "扫描报告里会给一个「重载改过的插件」按钮"]), step([
		"插件里调 ",
		code("host.register_cron('名字', '@every 1m')"),
		" 之后，任务就会出现在「任务」页"
	]));
	body.append(steps);
	const sample = [
		"import host from 'panel:host';",
		"",
		"await host.register_handler('hello', async () => {",
		"  await host.info('hello 跑了一次');",
		"});",
		"",
		"await host.register_cron('hello', '@every 1m');"
	].join("\n");
	body.append(el("pre", "pre", sample));
	panel.append(head, body);
	box.append(panel);
}
/**
* 扫描插件目录。**只报告，不自动加载** —— 加载是人的决定。
* 监听文件在服务化机器上坑太多（句柄、编辑器的临时文件+rename、网络盘不发事件），
* 所以这里是「点一下才扫」。
*/
async function scanPlugins() {
	const box = $("scan-report");
	if (!box) return;
	box.classList.remove("hidden");
	clear(box);
	box.append(el("p", "settings-note", "扫描中…"));
	let d;
	try {
		d = await api("/api/plugins/scan");
	} catch (e) {
		clear(box);
		box.append(el("p", "hint-err", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "扫描失败"));
		return;
	}
	clear(box);
	const names = (arr) => (arr || []).map((x) => x.name).join("、");
	const line = (label, arr, cls) => {
		if (!arr || !arr.length) return;
		const p = el("p", "scan-line" + (cls ? " " + cls : ""));
		p.append(el("strong", "", label + " " + arr.length + " 个："), names(arr));
		box.append(p);
	};
	// 「新增」= 面板运行期间新出现的文件。以前还分出一档
	// 「新增（已在运行，无需动作）」—— 那是「加载过但没记指纹」的 bug 造成的假象
	// （用到就装 / 闲时唤醒装回来的插件从来没人记指纹），用户看到「新增 3 个：
	// mcloud-daily…」会以为这三个是新装的，其实一直在跑。现在每次加载都记指纹，
	// 启动时也会把磁盘上现有的全部记一遍，所以这一档不该再出现，直接去掉。
	const newToLoad = (d.new || []).filter((x) => !x.loaded);
	line("新增（未加载）", newToLoad);
	line("改过", d.changed);
	line("目录里没了（还记着）", d.removed);
	const bad = d.manifests || [];
	for (const m of bad) {
		box.append(el("p", "scan-line hint-err", m.name + "：" + m.problem));
	}
	const total = (d.new || []).length + (d.changed || []).length + (d.removed || []).length + bad.length;
	if (!total) {
		box.append(el("p", "settings-note", "目录和已加载的一致（" + (d.present || []).length + " 个 .js）。"));
		return;
	}
	const bar = el("div", "actions");
	// 新增（未加载）→ 热加载：/reinstall 对没加载过的插件就是「从文件首次加载」
	if (newToLoad.length) {
		const loadBtn = el("button", "btn btn-sm btn-primary", "加载新增的 " + newToLoad.length + " 个插件");
		loadBtn.type = "button";
		loadBtn.addEventListener("click", async () => {
			let okN = 0;
			for (const x of newToLoad) {
				try {
					await api("/api/plugins/" + encodeURIComponent(x.name) + "/reinstall", { method: "POST" });
					okN += 1;
				} catch (e) {
					notify(x.name + " 加载失败：" + (e instanceof Error ? e.message : ""), "err");
				}
			}
			if (okN) notify("已热加载 " + okN + " 个插件（不用重启）", "ok");
			scanPlugins();
		});
		bar.append(loadBtn);
	}
	const reload = el("button", "btn btn-sm", "重载改过的插件");
	reload.type = "button";
	reload.addEventListener("click", async () => {
		const todo = (d.changed || []).map((x) => x.name);
		for (const n of todo) {
			try {
				await api("/api/plugins/" + encodeURIComponent(n) + "/reload", { method: "POST" });
			} catch (e) {
				notify(n + " 重载失败：" + (e instanceof Error ? e.message : ""), "err");
			}
		}
		if (todo.length) notify("已重载 " + todo.length + " 个插件", "ok");
		scanPlugins();
	});
	bar.append(reload);
	box.append(bar);
	box.append(el("p", "settings-note", "加载 / 重载都是热操作（不用重启面板）；改完源码在这里点一下就能生效。"));
}
function renderPlugins() {
	const grid = $("plugin-grid");
	const q = state.q.plugins;
	// 数据没变就别重建（见 sameAsLast）：插件卡是一整棵子树，每 5s 扔了重造纯属给 GC 添活。
	if (sameAsLast("plugins", [
		state.plugins,
		state.disabled,
		state.suspended,
		state.failed,
		state.files,
		q
	])) return;
	const rows = state.plugins.filter((p) => matches(p.name, q) || matches(p.title || "", q));
	$("plugins-count").textContent = String(state.plugins.length);
	clear(grid);
	// 空态判定不能只看已加载列表：停用的插件（files 里有、没加载）也要能显示出来，
	// 否则「全部停用」之后页面只剩一句「还没有加载任何插件」，启用入口就没了
	//（2026-11-15 用户实测：停用后卡片整个消失）。
	if (!state.plugins.length && !(state.files || []).length) {
		emptyState(grid, "还没有加载任何插件", "把 .js 放进 plugins/ 目录后刷新页面");
		return;
	}
	const off = (state.disabled || []).filter((n) => matches(n, q));
	if (!rows.length && !off.length) {
		emptyState(grid, "没有匹配的插件");
		return;
	}
	// 按「系列」分组（从旧面板搬过来）：插件现实里成系列（mcloud-* / bilibili-*），
	// 摆在一起才看得清「这一系列有哪几个、哪个挂了」。组名由服务端推导（名字里第一个
	// `-`/`_` 之前那段，见 plugin_group），前端只负责摆。
	//
	// 规则：两个及以上才算系列，单个的放一起；只有一个成员的组**不叫系列**
	// —— 每来一个独立插件就多一个「xx 系列（1）」的标题，标题比卡片还多。单个的并进末尾
	// 一组「独立插件」，那组没有组级批量按钮（成员不同源，一起动没有意义）。
	const loadedNames = new Set(state.plugins.map((p) => p.name));
	const groupOf = (name, group) => group || name;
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
	const SOLO = "\0solo";
	/** 真实组名 → 分组键：成员 ≥2 用组名，否则并进 SOLO。 */
	const keyOf = (name, group) => {
		const g = groupOf(name, group);
		return (groupCount.get(g) || 0) >= 2 ? g : SOLO;
	};
	const sections = new Map();
	const slot = (key) => {
		let s = sections.get(key);
		if (s) return s;
		const sec = el("section", "plugin-group");
		const head = el("div", "plugin-group-head");
		const title = el("h3", "group-title", "");
		head.append(title);
		if (key !== SOLO) {
			const gacts = el("div", "plugin-group-actions");
			for (const [label, kind] of [["全部重载", "reload"], ["全部启用", "enable"]]) {
				const b = el("button", "btn btn-sm", label);
				b.type = "button";
				b.addEventListener("click", () => groupAct(key, kind));
				gacts.append(b);
			}
			head.append(gacts);
		}
		sec.append(head);
		const inner = el("div", "plugin-grid");
		sec.append(inner);
		grid.append(sec);
		s = {
			sec,
			inner,
			title
		};
		sections.set(key, s);
		return s;
	};
	for (const p of rows) {
		const mine = state.tasks.filter((t) => t.plugin === p.name);
		const lastRun = mine.reduce((m, t) => Math.max(m, t.last_run || 0), 0);
		const cardOff = (state.disabled || []).includes(p.name);
		const cardEl = el("article", "plugin-card" + (cardOff ? " plugin-card-off" : ""));
		cardEl.tabIndex = 0;
		const head = el("div", "plugin-head");
		head.append(el("div", "plugin-name", p.title || p.name));
		if (p.title && p.title !== p.name) head.append(el("div", "plugin-file", p.name));
		// 停用（用户明确关掉的）：最高优先级的状态 —— 它盖住下面的按需加载/空闲，
		// 不然停用后的插件还挂着「按需加载」，用户不知道它为什么一直 0 任务不运行
		//（停用了中国移动/夸克后，卡片只显示「按需加载 + 0 个任务」）。
		const off = (state.disabled || []).includes(p.name);
		if (off) {
			const pl = pill("pill-warn", "已停用");
			pl.title = "已停用：不加载（重启也不加载），任务全部不跑。源码和数据都在，点「启用」恢复。";
			head.append(pl);
		} else {
			// 面板不常驻插件（运行与界面都是子进程），所以只有「运行中 / 空闲」两种。
			head.append(pill(p.busy ? "pill-accent" : "pill-ok", p.busy ? "运行中" : "空闲"));
			// 暂停 ≠ 停用：插件在、任务也在，只是定时不触发。不标出来会被当成「定时坏了」。
			if ((state.suspended || []).includes(p.name)) head.append(pill("pill-warn", "已暂停定时"));
		}
		cardEl.append(head);
		const meta = el("div", "plugin-meta");
		meta.append(el("span", "", mine.length + " 个任务"));
		meta.append(el("span", "", "·"));
		// 运行时：同一份插件代码可能跑在 node / bun 上，
		// 卡片上得能一眼看出来（2026-12-06 用户：我无法知道用的是啥环境）。
		if (p.runtime) {
			const rt = el("span", "plugin-runtime", "运行时 " + p.runtime);
			rt.title = "这个插件用哪个运行时执行（设置 → 插件运行时 可改）";
			meta.append(rt);
			meta.append(el("span", "", "·"));
		}
		// last_run 是**进程内**状态：重启后为 null，但数据库里仍有历史运行记录。
		// 所以这里不说「还没运行过」，说「本次启动后未运行」—— 别让用户以为历史丢了。
		meta.append(el("span", "", lastRun ? "最近运行 " + relTime(lastRun) : "本次启动后未运行"));
		cardEl.append(meta);
		if (mine.length) {
			const chips = el("div", "chips");
			for (const t of mine.slice(0, 4)) chips.append(el("span", "chip", t.name));
			if (mine.length > 4) chips.append(el("span", "chip", "+" + (mine.length - 4)));
			cardEl.append(chips);
		}
		const acts = el("div", "plugin-actions");
		const mk = (label, fn, danger) => {
			const b = el("button", "btn btn-sm" + (danger ? " btn-danger" : ""), label);
			b.type = "button";
			b.addEventListener("click", (ev) => {
				ev.stopPropagation();
				fn();
			});
			return b;
		};
		// 卡片上只留两个：插件自己的界面（有才有）和「详情」。
		// 重载/停止/删除/配置/源码都放进详情抽屉 —— 卡片排了 6 个按钮之后，一屏全是按钮，
		// 反而看不出这个插件是干嘛的。危险操作也不该就摆在明面上。
		const hasWebui = state.files.some((f) => f.name === p.name && f.webui);
		if (hasWebui) acts.append(mk("界面", () => openWebui(p.name)));
		// 停用的插件：卡片上直接给「启用」（详情抽屉里也有一份，但两步太深）
		if (cardOff) acts.append(mk("启用", () => act("/api/plugins/" + encodeURIComponent(p.name) + "/enable", "已启用 " + p.name)));
		// 有界面入口但界面文件不在：卡片上直接说，别等人点进 404 才发现
		if (!cardOff && pluginWebMissing(p.name) && p.nav) {
			const pl = pill("pill-warn", "界面文件缺失");
			pl.title = "缺 " + p.name + ".webui：重装这个插件即可恢复";
			head.append(pl);
		}
		acts.append(mk("详情", () => showPlugin(p.name)));
		cardEl.append(acts);
		cardEl.addEventListener("click", () => showPlugin(p.name));
		cardEl.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === " ") showPlugin(p.name);
		});
		slot(keyOf(p.name, p.group)).inner.append(cardEl);
	}
	// 目录里有、但没加载成功的文件：语法错/启动失败的插件只能从这里进去修。
	const orphans = state.files.filter((f) => !loadedNames.has(f.name) && matches(f.name, q));
	for (const f of orphans) {
		// 禁用是**用户明确关掉的**，和「加载失败」不是一回事：分开显示，按钮也不同。
		const offNow = (state.disabled || []).includes(f.name);
		const cardEl = el("article", "plugin-card " + (offNow ? "plugin-card-off" : "plugin-card-bad"));
		const head = el("div", "plugin-head");
		head.append(el("div", "plugin-name", f.name));
		head.append(offNow ? pill("pill-warn", "已禁用") : pill("pill-err", "未加载"));
		cardEl.append(head);
		const meta = el("div", "plugin-meta");
		meta.append(el("span", "", humanBytes(f.bytes)));
		meta.append(el("span", "", "·"));
		// 没加载起来的时候要能说出**为什么** —— 只有「未加载」三个字等于让人去翻日志。
		const why = (state.failed || []).find((x) => x.name === f.name);
		meta.append(el("span", "", offNow ? "禁用了，不加载（重启也不加载）" : why ? "没加载起来" : "还没加载"));
		if (!offNow && why) {
			cardEl.append(el("p", "plugin-error", why.error));
		}
		cardEl.append(meta);
		const acts = el("div", "plugin-actions");
		const mk = (label, fn, danger) => {
			const b = el("button", "btn btn-sm" + (danger ? " btn-danger" : ""), label);
			b.type = "button";
			b.addEventListener("click", (ev) => {
				ev.stopPropagation();
				fn();
			});
			return b;
		};
		const btns = [];
		if (offNow) btns.push(mk("启用", () => act("/api/plugins/" + encodeURIComponent(f.name) + "/enable", "已启用 " + f.name)));
		btns.push(mk("编辑源码", () => {
			state.drawerPlugin = f.name;
			openDrawer("插件 " + f.name, true);
			openPluginSource(f.name);
		}));
		if (!offNow) btns.push(mk("尝试加载", () => act("/api/plugins/" + encodeURIComponent(f.name) + "/reload", "已尝试加载 " + f.name)));
		btns.push(mk("删除", () => deletePlugin(f.name), true));
		acts.append(...btns);
		cardEl.append(acts);
		slot(keyOf(f.name, f.group)).inner.append(cardEl);
	}
	// 组头的数量最后补：卡片是边建边塞进各组的，这时才数得准。
	for (const [key, s] of sections) {
		const n = s.inner.children.length;
		s.title.textContent = (key === SOLO ? "独立插件" : key + " 系列") + "（" + n + "）";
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
async function groupAct(group, kind) {
	const loaded = state.plugins.filter((p) => (p.group || p.name) === group).map((p) => p.name);
	const disabled = state.files.filter((f) => (f.group || f.name) === group && (state.disabled || []).includes(f.name)).map((f) => f.name);
	const names = kind === "reload" ? loaded : disabled;
	if (!names.length) {
		notify(kind === "reload" ? "这个系列没有已加载的插件" : "这个系列没有已停用的插件");
		return;
	}
	const fails = [];
	for (const n of names) {
		try {
			await api("/api/plugins/" + encodeURIComponent(n) + "/" + (kind === "reload" ? "reload" : "enable"), { method: "POST" });
		} catch (e) {
			if (e instanceof Unauthorized) {
				showGate(true, "令牌无效或已过期");
				return;
			}
			fails.push(n + "（" + (e instanceof Error ? e.message : "失败") + "）");
		}
	}
	const ok = names.length - fails.length;
	// 批量操作的结果必须常驻：失败清单是要一条条看的
	notify(fails.length ? group + " 系列：" + ok + " 个成功，失败 " + fails.join("、") : group + " 系列：" + names.length + " 个" + (kind === "reload" ? "已重载" : "已启用"), fails.length ? "err" : "ok");
	await refresh();
}
/** 计划列显示什么：结构化计划渲染成短句，cron 原样显示。 */
function cronLabel(cron) {
	if (!cron) return "";
	const s = String(cron);
	if (s.startsWith("json:") || s.startsWith("{")) {
		try {
			return PanelSchedule.toSentence(JSON.parse(s.replace(/^json:/, "")));
		} catch {
			return s;
		}
	}
	return s;
}
/** 正在改哪条任务（弹窗共用一份）。 */
let scheduleTarget = null;
// ---------------------------------------------------------------- 计划表单
//
// 口径（见 web/schedule.js 头注与 docs/schedule.md）：
//   · **JSON 是唯一真源**：表单写 JSON，短句/预览都从 JSON 派生；
//   · 短句是渲染结果，不提供编辑入口；
//   · 用户默认不写表达式；表达式只是「频率类型」里的一档，原样交给调度器。
// 表单值就是 JSON 本身，这里没有额外的转换层。
let schedJson = null;
/** 高级选项是否展开：重画表单时要把这个状态带过去，否则一勾选就自己收起来。 */
let schedAdvOpen = false;
/** 表单里可用的类型（顺序即下拉顺序）。 */
function schedTypes() {
	return [
		["interval", "每隔一段时间"],
		["daily", "每天"],
		["weekly", "每周"],
		["monthly", "每月"],
		["window", "每天窗口内随机"],
		["once", "仅执行一次"],
		["expr", "表达式（cron / @every）"],
		["multi", "多计划（几条规则取并集）"]
	];
}
/** 「多计划」里每条子计划的类型（不许嵌套）。 */
function schedSubTypes() {
	return schedTypes().filter(([v]) => v !== "multi");
}
function schedDefault(type) {
	const tz = PanelSchedule.defaultTimezone();
	switch (type) {
		case "interval": return {
			type,
			every: 1,
			unit: "hour",
			anchor: null,
			jitter: null,
			timezone: tz
		};
		case "daily": return {
			type,
			at: "09:00",
			jitter: null,
			timezone: tz
		};
		case "weekly": return {
			type,
			days: ["mon"],
			randomPick: false,
			at: "09:00",
			jitter: null,
			timezone: tz
		};
		case "monthly": return {
			type,
			day: 1,
			randomPick: false,
			at: "09:00",
			jitter: null,
			timezone: tz
		};
		case "window": return {
			type,
			every: "day",
			between: ["09:00", "18:00"],
			count: 1,
			timezone: tz
		};
		case "once": return {
			type,
			at: new Date(Date.now() + 36e5).toISOString().slice(0, 16),
			jitter: null,
			timezone: tz
		};
		case "multi": return {
			type,
			timezone: tz,
			items: [schedDefault("daily")]
		};
		default: return {
			type: "expr",
			expr: "",
			timezone: tz
		};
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
let taskActionTarget = null;
let taskActionTab = "run";
/** 打开任务操作弹窗。tab 省略时：待采纳的任务直接开在计划页，其余开在运行页。 */
function openTaskPanel(t, tab) {
	taskActionTarget = t;
	const title = $("task-action-title");
	clear(title);
	const who = t.script ? "脚本" : t.plugin;
	title.append(document.createTextNode(who + " "), el("span", "ta-who", "/ " + t.name));
	const st = $("task-action-status");
	clear(st);
	if (t.script) {
		const p = scriptPill(t.script);
		st.append(p || pill("pill", "手动"));
	} else {
		st.append(taskPill(t));
	}
	// 打开第一眼要能确认「点的是哪一条」：计划、预算、下次、跑过都写在副标题里
	$("task-action-meta").textContent = [
		t.manual ? t.script ? "手动（没有计划）" : "手动任务（计划由代码决定）" : cronLabel(t.cron),
		"预算 " + humanMs(t.budget_ms),
		"下次 " + (t.manual || !t.enabled ? "—" : fmtDateTime(t.next_at)),
		"跑过 " + runTotal(t) + " 次"
	].join(" · ");
	// 角标：真有没处理的东西才挂数字，别让它变成装饰
	setTabBadge("task-action-badge-plan", t.cron_base && t.cron_base !== t.cron ? 1 : 0);
	setTabBadge("task-action-badge-more", (t.blockers || []).length + (t.last_error ? 1 : 0));
	prepareScheduleEdit(t);
	renderTaskRunPane(t);
	renderTaskMorePane(t);
	// 脚本行从「计划」打开：任务页点 ⋯ 来就是为了管排程；插件任务保持原默认。
	setTaskTab(tab || (t.script ? "plan" : t.pending_adopt ? "plan" : "run"));
	$("task-action").classList.remove("hidden");
	// 焦点给卡片本身，**不要**落在第一颗动作按钮上：那会在「执行」外面留一圈蓝色焦点框，
	// 看起来像「这个动作被选中了」，而且键盘一进来就在一颗危险按钮上。
	const card = $("task-action").querySelector(".modal-card");
	if (card) {
		card.setAttribute("tabindex", "-1");
		card.focus();
	}
}
function closeTaskPanel() {
	$("task-action").classList.add("hidden");
	taskActionTarget = null;
}
function setTabBadge(id, n) {
	const b = $(id);
	if (!b) return;
	b.textContent = String(n || "");
	b.classList.toggle("hidden", !n);
}
function setTaskTab(name) {
	taskActionTab = name;
	for (const b of document.querySelectorAll("[data-ta-tab]")) {
		b.setAttribute("aria-selected", String(b.dataset.taTab === name));
	}
	for (const p of [
		"run",
		"plan",
		"more"
	]) {
		$("task-action-" + p).classList.toggle("hidden", p !== name);
	}
	// 页脚跟着页签走：只有计划页能保存；没覆盖过计划的任务没有「采纳建议」可点
	const t = taskActionTarget;
	// 脚本没有「手动不可改」这回事：手动脚本也能在这里加上计划。
	const isPlan = name === "plan" && !!t && !t.deleted && (!!t.script || !t.manual);
	$("task-action-save").classList.toggle("hidden", !isPlan);
	// 计划或预算任一是人改过的，就给「恢复插件建议」
	$("task-action-reset").classList.toggle("hidden", !isPlan || !t.cron_override && t.budget_override == null);
}
/** 「运行」页：会改状态的动作。每条带一句人话，不指望 tooltip。 */
function renderTaskRunPane(t) {
	if (t.script) {
		renderScriptRunPane(t);
		return;
	}
	const box = $("task-action-run");
	clear(box);
	if (t.in_flight && t.run_started) {
		box.append(el("p", "muted", "正在跑：已跑 " + elapsedLabel(Date.now() - t.run_started) + " / 预算 " + humanMs(t.budget_ms)));
	}
	const list = el("div", "act-list");
	// 只有**标签本身**是按钮，说明文字不接点击（可点击范围太宽容易误触）。
	// 原来整行都是一颗大按钮，右侧一大片空白也算命中区 —— 想点别处却执行了「恢复」「删除」。
	const item = (label, hint, fn, danger) => {
		const row = el("div", "act-row" + (danger ? " act-danger" : ""));
		const b = el("button", "act", label);
		b.type = "button";
		b.addEventListener("click", fn);
		row.append(b, el("span", "act-hint", hint));
		list.append(row);
	};
	// 动作一律先关弹窗再派发：refresh() 会重建整张表，弹窗留着就是对着旧行说话
	const then = (fn) => () => {
		closeTaskPanel();
		fn();
	};
	item("执行", "立刻跑一次；插件正忙就排在它后面", then(() => runTask(t)));
	item(t.enabled ? "暂停" : "恢复", t.enabled ? "停掉定时；手动「执行」照旧可用" : "恢复定时；从当前时间重新算下一拍", then(() => act(t.enabled ? taskPath(t, "pause") : taskPath(t, "resume"), (t.enabled ? "已暂停 " : "已恢复 ") + t.name)));
	if (t.lazy) {
		item("加载插件", "预热；不点也会在到点前 3 分钟自动装回", then(() => act("/api/plugins/" + encodeURIComponent(t.plugin) + "/reload", "已加载 " + t.plugin)));
	}
	// 熔断了才给这个出口：冷却是指数退避，人修好原因之后要能立刻恢复（通知里那句「检查完可以手动恢复」就是它）
	if (t.tripped) {
		item("重置熔断", "清掉退避冷却；确认原因已修好再点", then(() => act(taskPath(t, "reset"), "已重置熔断 " + t.name)));
	}
	list.append(el("div", "act-sep"));
	item("删除任务", "运行记录和日志都留着，可在「显示已删除」里恢复", then(() => deleteTask(t)), true);
	box.append(list);
}
/** 脚本的「运行」页：动作与插件任务同构（执行 / 暂停恢复 / 编辑源码 / 删除）。 */
function renderScriptRunPane(t) {
	const s = t.script;
	const box = $("task-action-run");
	clear(box);
	const list = el("div", "act-list");
	const item = (label, hint, fn, danger) => {
		const row = el("div", "act-row" + (danger ? " act-danger" : ""));
		const b = el("button", "act", label);
		b.type = "button";
		b.addEventListener("click", fn);
		row.append(b, el("span", "act-hint", hint));
		list.append(row);
	};
	const then = (fn) => () => {
		closeTaskPanel();
		fn();
	};
	item("执行", "立刻跑一次", then(() => runScriptTask(s)));
	item(t.enabled ? "暂停" : "恢复", t.enabled ? "停掉定时；手动「执行」照旧可用" : "恢复定时；从当前时间重新算下一拍", then(() => patchScript(s, { enabled: !t.enabled }, (t.enabled ? "已暂停 " : "已恢复 ") + t.name)));
	item("编辑源码", "打开脚本抽屉（源码 / 运行时）", then(() => openScript(s.name)));
	list.append(el("div", "act-sep"));
	item("删除脚本", "文件移到 trash，记录删掉；运行记录和日志留着", then(() => deleteScript(s.name)), true);
	box.append(list);
}
async function patchScript(s, body, okMsg) {
	try {
		await api("/api/scripts/" + encodeURIComponent(s.name), {
			method: "PATCH",
			body
		});
		notify(okMsg, "ok");
		await refresh();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		notify(e instanceof Error ? e.message : "操作失败", "err");
	}
}
/** 「详情」页：这些以前要么在 title 里，要么挤在状态列把行撑高。 */
function renderTaskMorePane(t) {
	if (t.script) {
		renderScriptMorePane(t);
		return;
	}
	const box = $("task-action-more");
	clear(box);
	const dl = el("dl", "ta-kv");
	const kv = (k, v, mono) => {
		dl.append(el("dt", "", k));
		dl.append(el("dd", mono ? "mono" : "", v === null || v === undefined ? "—" : String(v)));
	};
	kv("插件", t.plugin, true);
	kv("任务", t.name, true);
	kv("计划", t.manual ? "手动（由代码决定）" : cronLabel(t.cron), !t.manual);
	if (t.cron_base && t.cron_base !== t.cron) kv("插件注册", t.cron_base, true);
	kv("单次预算", humanMs(t.budget_ms) + (t.budget_override != null ? "（你改的；插件建议 " + humanMs(t.suggest_budget_ms) + "）" : "（超过就掐断这一次；连续超会被熔断）"));
	if (t.suggest_budget_ms && t.suggest_budget_ms !== t.budget_ms) {
		kv("插件建议预算", humanMs(t.suggest_budget_ms));
	}
	const off = !t.enabled || (state.disabled || []).includes(t.plugin);
	kv("下次运行", t.manual ? "手动" : off ? "—" : fmtDateTime(t.next_at));
	kv("跑过", runTotal(t) + " 次（本次启动以来 " + (t.runs || 0) + " 次）");
	if (t.in_flight && t.run_started) {
		kv("本次已跑", elapsedLabel(Date.now() - t.run_started));
	}
	box.append(dl);
	if (t.blockers && t.blockers.length) {
		box.append(el("h3", "ta-sub", "未就绪 " + t.blockers.length + " 项"));
		const ul = el("ul", "ta-blockers");
		for (const b of t.blockers) ul.append(el("li", "", b));
		box.append(ul);
	}
	if (t.last_error) {
		box.append(el("h3", "ta-sub", "上次错误"));
		box.append(el("pre", "ta-err", t.last_error));
	}
	const go = el("button", "btn btn-sm", "在日志里看 " + t.plugin);
	go.type = "button";
	go.addEventListener("click", () => {
		closeTaskPanel();
		jumpToLogs(t.plugin);
	});
	box.append(go);
}
/** 脚本的「详情」页：文件/运行时/上次结果 + 日志出口。 */
function renderScriptMorePane(t) {
	const s = t.script;
	const box = $("task-action-more");
	clear(box);
	const dl = el("dl", "ta-kv");
	const kv = (k, v, mono) => {
		dl.append(el("dt", "", k));
		dl.append(el("dd", mono ? "mono" : "", v === null || v === undefined ? "—" : String(v)));
	};
	kv("来源", "脚本", true);
	kv("文件", s.name, true);
	kv("运行时", s.runtime || "—", true);
	kv("计划", t.manual ? "手动" : cronLabel(t.cron), !t.manual);
	kv("单次预算", humanMs(t.budget_ms));
	kv("下次运行", t.manual || !t.enabled ? "—" : fmtDateTime(t.next_at));
	kv("跑过", runTotal(t) + " 次");
	if (s.last_run) {
		kv("上次", (s.last_status === "error" ? "失败 " : "成功 ") + relTime(s.last_run));
	}
	box.append(dl);
	if (s.exists === false) {
		box.append(el("p", "hint err-text", "文件不在目录里（记录还在）—— 重新上传同名文件即可。"));
	}
	const go = el("button", "btn btn-sm", "在日志里看 脚本");
	go.type = "button";
	go.addEventListener("click", () => {
		closeTaskPanel();
		jumpToLogs("@script");
	});
	box.append(go);
}
/** 详情页的出口：日志页搜索框直接填上插件名（同一个 state，不是另开一份筛选）。 */
function jumpToLogs(plugin) {
	const input = $("log-search");
	if (input) input.value = plugin;
	state.logQuery = plugin;
	if (typeof searchLogs === "function") searchLogs(true);
	location.hash = "#logs";
}
/** 计划页的数据准备：打开时算一次（之后用户改的是这份 schedJson）。 */
function prepareScheduleEdit(t) {
	scheduleTarget = t;
	const form = $("sched-form");
	clear(form);
	// 脚本：和插件任务同一张计划表单（结构化计划 / 表达式都认），只是保存走 PATCH 脚本。
	if (t.script) {
		const cur = t.cron || "";
		if (cur.startsWith("json:") || cur.startsWith("{")) {
			try {
				schedJson = PanelSchedule.normalize(JSON.parse(cur.replace(/^json:/, "")), { convertExpr: false });
			} catch {
				schedJson = {
					type: "expr",
					expr: cur,
					timezone: PanelSchedule.defaultTimezone()
				};
			}
		} else {
			const back = PanelSchedule.fromCron(cur);
			schedJson = back.ok && back.json ? back.json : {
				type: "expr",
				expr: cur,
				timezone: PanelSchedule.defaultTimezone()
			};
		}
		schedAdvOpen = false;
		renderScheduleForm();
		form.append(budgetRow(t));
		// 放在 renderScheduleForm 之后：它内部的 refreshSchedDerived 会覆写提示条。
		const hint = $("task-action-hint");
		hint.classList.remove("err-text");
		hint.textContent = "只改计划和预算，源码与运行历史都不动。";
		return;
	}
	if (t.manual) {
		form.append(el("p", "hint", "手动任务：计划由代码决定，这里不能改。"));
		const hint = $("task-action-hint");
		hint.classList.remove("err-text");
		hint.textContent = "";
		return;
	}
	// 当前计划 → JSON：认得出来就填表单，认不出来就原样进「表达式」模式
	const cur = t.cron_override || t.cron || "";
	if (cur.startsWith("json:") || cur.startsWith("{")) {
		// 结构化计划：直接读 JSON（这是真源，不需要从 cron 反推）
		try {
			schedJson = PanelSchedule.normalize(JSON.parse(cur.replace(/^json:/, "")), { convertExpr: false });
		} catch {
			schedJson = {
				type: "expr",
				expr: cur,
				timezone: PanelSchedule.defaultTimezone()
			};
		}
	} else {
		const back = PanelSchedule.fromCron(cur);
		schedJson = back.ok && back.json ? back.json : {
			type: "expr",
			expr: cur,
			timezone: PanelSchedule.defaultTimezone()
		};
	}
	schedAdvOpen = false;
	const hint = $("task-action-hint");
	hint.classList.remove("err-text");
	hint.textContent = "只换计划和预算，运行历史和暂停状态都保留。";
	renderScheduleForm();
	form.append(budgetRow(t));
}
/** 计划页的「单次预算（秒）」一行。
*
* 为什么要在这儿（第 207 轮）：用户改了插件配置里的预算，任务仍按旧值跑 ——
* tasks.budget_ms 只由「插件注册」和「采纳建议」写，而注册要等插件重新加载。
* 这一行直接改**生效值**，落库，插件重载和面板重启都不回退（和改计划同一个口径）。
*/
function budgetRow(t) {
	const wrap = el("div", "sched-budget");
	const row = el("label", "field-inline");
	row.append(el("span", "muted", "单次预算"));
	const inp = el("input", "input sched-budget-input");
	inp.type = "number";
	inp.min = "1";
	inp.max = String(Math.round((state.stats && state.stats.max_budget_ms || 54e5) / 1e3));
	inp.step = "1";
	inp.value = String(Math.round((t.budget_ms || 0) / 1e3));
	inp.dataset.budget = "1";
	row.append(inp, el("span", "muted", "秒"));
	const unit = el("span", "sched-budget-note");
	const maxS = Math.round((state.stats && state.stats.max_budget_ms || 54e5) / 1e3);
	const sync = () => {
		const n = Number(inp.value);
		const bad = !Number.isFinite(n) || n < 1 || Math.round(n) > maxS;
		unit.classList.toggle("err-text", bad);
		unit.textContent = bad ? "要在 1–" + maxS + " 秒之间" : "上限 " + humanMs(maxS * 1e3) + "；插件建议 " + humanMs(t.suggest_budget_ms || 0);
	};
	inp.addEventListener("input", sync);
	sync();
	wrap.append(row, unit);
	return wrap;
}
function budgetFromForm(t) {
	const inp = document.querySelector("#sched-form .sched-budget-input");
	if (!inp) return {
		ms: null,
		changed: false
	};
	const n = Number(inp.value);
	const maxS = Math.round((state.stats && state.stats.max_budget_ms || 54e5) / 1e3);
	if (!Number.isFinite(n) || n < 1 || Math.round(n) > maxS) return {
		ms: null,
		changed: false,
		bad: true
	};
	const ms = Math.round(n) * 1e3;
	return {
		ms,
		changed: ms !== t.budget_ms
	};
}
/** 一行「标签 + 控件」。 */
function schedRow(label, ...ctl) {
	const row = el("label", "field-inline");
	row.append(el("span", "muted", label));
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
function schedSelect(opts, value, onPick) {
	// matchMedia 而不是 innerWidth：窗口拖窄/旋屏时会重画表单，判断要跟着变
	if (window.matchMedia("(max-width: 720px)").matches) {
		const s = el("select", "modal-input");
		for (const [v, t] of opts) {
			const o = el("option", "", t);
			o.value = String(v);
			if (String(v) === String(value)) o.selected = true;
			s.append(o);
		}
		s.addEventListener("change", () => onPick(s.value));
		return s;
	}
	const box = el("div", "dropdown sched-dd");
	makeDropdown(box, opts.map(([v, t]) => ({
		value: String(v),
		label: t
	})), String(value), (v) => onPick(v));
	return box;
}
function schedTime(value, onPick, allowEmpty) {
	const i = el("input", "modal-input");
	i.type = "time";
	i.value = value || "";
	if (allowEmpty) i.dataset.allowEmpty = "1";
	i.addEventListener("change", () => onPick(i.value || null));
	return i;
}
function schedNumber(value, min, onPick) {
	const i = el("input", "modal-input");
	i.type = "number";
	i.min = String(min);
	i.step = "1";
	i.value = String(value);
	i.addEventListener("change", () => onPick(Number(i.value)));
	return i;
}
/** 重建整个表单（改动后重画，代价很小：十几个节点）。 */
/** 按类型渲染「基础字段」。plan 是被编辑的那条计划，set 改它，rebuild 重画整表。 */
function planRows(plan, set, rebuild) {
	const rows = [];
	if (plan.type === "interval") {
		rows.push(schedRow("每隔", schedNumber(plan.every, 1, (v) => set({ every: v })), schedSelect([
			["minute", "分钟"],
			["hour", "小时"],
			["day", "天"],
			["week", "周"]
		], plan.unit, (v) => set({ unit: v }))));
		rows.push(schedRow("锚点（可空）", schedTime(plan.anchor, (v) => set({ anchor: v }), true)));
	} else if (plan.type === "daily") {
		rows.push(schedRow("时间", schedTime(plan.at, (v) => set({ at: v || "09:00" }))));
	} else if (plan.type === "weekly") {
		const wrap = el("div", "chips");
		for (const d of PanelSchedule.DAYS) {
			const on = (plan.days || []).includes(d);
			const b = el("button", "chip" + (on ? " chip-on" : ""), PanelSchedule.DAY_LABEL[d]);
			b.type = "button";
			b.addEventListener("click", () => {
				const cur = new Set(plan.days || []);
				if (cur.has(d)) cur.delete(d);
				else cur.add(d);
				plan.days = PanelSchedule.DAYS.filter((x) => cur.has(x));
				rebuild();
			});
			wrap.append(b);
		}
		rows.push(schedRow("星期", wrap));
		rows.push(schedRow("时间", schedTime(plan.at, (v) => set({ at: v || "09:00" }))));
	} else if (plan.type === "monthly") {
		const opts = [];
		for (let d = 1; d <= 31; d++) opts.push([d, d + " 号"]);
		opts.push(["last", "最后一天"]);
		rows.push(schedRow("日期", schedSelect(opts, plan.day, (v) => set({ day: v === "last" ? "last" : Number(v) }))));
		rows.push(schedRow("时间", schedTime(plan.at, (v) => set({ at: v || "09:00" }))));
	} else if (plan.type === "window") {
		const b = plan.between || ["09:00", "18:00"];
		rows.push(schedRow("周期", schedSelect([["day", "每天"], ["week", "每周"]], plan.every, (v) => set({ every: v }))));
		rows.push(schedRow("窗口", schedTime(b[0], (v) => set({ between: [v || "09:00", b[1]] })), el("span", "muted", "到"), schedTime(b[1], (v) => set({ between: [b[0], v || "18:00"] }))));
		rows.push(schedRow("次数", schedNumber(plan.count, 1, (v) => set({ count: v }))));
	} else if (plan.type === "once") {
		const i = el("input", "modal-input");
		i.type = "datetime-local";
		i.value = String(plan.at || "").slice(0, 16);
		i.addEventListener("change", () => set({ at: i.value }));
		rows.push(schedRow("时刻", i));
	} else {
		// 表达式：多行文本框 + 识别状态；未识别**不阻断保存**
		const pe = plan;
		const ta = el("textarea", "modal-input mono");
		ta.rows = 2;
		ta.value = pe.expr || "";
		ta.placeholder = "0 9 * * * ／ 30 8 * * 1,3,5 ／ @every 3d ／ @daily";
		let exprTimer = 0;
		ta.addEventListener("input", () => {
			pe.expr = ta.value;
			clearTimeout(exprTimer);
			exprTimer = window.setTimeout(refreshSchedDerived, 200);
		});
		ta.addEventListener("blur", () => {
			clearTimeout(exprTimer);
			refreshSchedDerived();
		});
		rows.push(schedRow("表达式", ta));
		const st = el("p", "hint sched-expr-state");
		st.__plan = plan;
		rows.push(st);
	}
	return rows;
}
/** 抖动 / 随机选择。多计划里每条都要能看见，所以不折叠。 */
function planAdvancedRows(plan, refresh) {
	const rows = [];
	if (plan.type !== "window") {
		const kOf = (u) => ({
			m: 6e4,
			s: 1e3,
			h: 36e5
		})[u];
		let jMs = PanelSchedule.parseDur(plan.jitter) || 6e5;
		let unit = jMs % 36e5 === 0 ? "h" : jMs % 6e4 === 0 ? "m" : "s";
		const cb = el("input");
		cb.type = "checkbox";
		cb.checked = !!plan.jitter;
		const lab = el("label", "field-inline");
		lab.append(cb, el("span", "", "抖动（±）"));
		rows.push(lab);
		// 幅度行一直建好，靠 hidden 显隐 —— 重画会丢焦点，也会把折叠状态弄乱
		const num = el("input", "modal-input");
		num.type = "number";
		num.min = "1";
		num.value = String(Math.max(1, Math.round(jMs / kOf(unit))));
		// 数字改了就立刻更新（input 事件）：等 change（失焦/回车）才动，用户会以为「改不动」
		const applyJitter = () => {
			const n = Number(num.value);
			if (!Number.isFinite(n) || n < 1) return;
			jMs = n * kOf(unit);
			// 用**当前单位**写回去，不要归一：选了「60 分钟」就写 60m，
			// 归一成 1h 会让「幅度 60 分钟」和句子「± 1h」对不上。
			plan.jitter = n + unit;
			refresh();
		};
		num.addEventListener("input", applyJitter);
		num.addEventListener("change", applyJitter);
		const unitSel = schedSelect([
			["m", "分钟"],
			["s", "秒"],
			["h", "小时"]
		], unit, (u) => {
			unit = u;
			const uu = u;
			const n = Math.max(1, Math.round(jMs / kOf(uu)));
			num.value = String(n);
			jMs = n * kOf(uu);
			plan.jitter = n + u;
			refresh();
		});
		const mag = schedRow("幅度", num, unitSel);
		mag.classList.add("sched-narrow");
		mag.classList.toggle("hidden", !cb.checked);
		rows.push(mag);
		cb.addEventListener("change", () => {
			plan.jitter = cb.checked ? PanelSchedule.durToStr(jMs) || "10m" : null;
			mag.classList.toggle("hidden", !cb.checked);
			refresh();
		});
	}
	if (plan.type === "weekly" || plan.type === "monthly") {
		const cb = el("input");
		cb.type = "checkbox";
		cb.checked = !!plan.randomPick;
		cb.addEventListener("change", () => {
			plan.randomPick = cb.checked;
			refresh();
		});
		const lab = el("label", "field-inline");
		lab.append(cb, el("span", "", plan.type === "weekly" ? "每周从所选星期里随机挑一天" : "每月随机挑一天"));
		rows.push(lab);
	}
	if (plan.type === "window") rows.push(el("p", "hint", "窗口内随机本身就是随机，不再叠加抖动。"));
	if (plan.type === "expr") rows.push(el("p", "hint", "表达式原样执行，一个字都不改；抖动是单独的修饰符。"));
	return rows;
}
/** 多计划：可增删的列表，触发时刻取各条的并集。 */
function renderMultiEditor(box) {
	const j = schedJson;
	if (!j) return;
	if (!Array.isArray(j.items)) j.items = [];
	// 收成非空局部：后面每处都 `j.items` 会让 TS 反复提醒「可能是 undefined」
	const items = j.items;
	items.forEach((it, i) => {
		const block = el("div", "sched-item");
		const head = el("div", "sched-item-head");
		head.append(el("span", "muted", "第 " + (i + 1) + " 条"));
		head.append(schedSelect(schedSubTypes(), it.type, (v) => {
			const fresh = schedDefault(v);
			fresh.timezone = it.timezone || j.timezone;
			items[i] = fresh;
			renderScheduleForm();
		}));
		const del = el("button", "btn btn-sm", "删除");
		del.type = "button";
		del.title = "删掉这一条";
		del.addEventListener("click", () => {
			items.splice(i, 1);
			renderScheduleForm();
		});
		head.append(del);
		block.append(head);
		const set = (patch) => {
			Object.assign(items[i], patch);
			refreshSchedDerived();
		};
		for (const r of planRows(items[i], set, renderScheduleForm)) block.append(r);
		for (const r of planAdvancedRows(items[i], refreshSchedDerived)) block.append(r);
		box.append(block);
	});
	const add = el("button", "btn btn-sm", "＋ 添加一条计划");
	add.type = "button";
	add.addEventListener("click", () => {
		const fresh = schedDefault("daily");
		fresh.timezone = j.timezone;
		items.push(fresh);
		renderScheduleForm();
	});
	box.append(add);
}
function renderScheduleForm() {
	// 每次改一个控件都重建整张表单：先把还开着的下拉收起来，否则它的菜单会变成 body 上的孤儿
	closeOpenDropdown();
	const box = $("sched-form");
	clear(box);
	const j = schedJson;
	if (!j) return;
	// 顶层：频率类型（唯一的必选项）
	box.append(schedRow("执行频率", schedSelect(schedTypes(), j.type, (v) => {
		// 从单条切到「多计划」时，把当前这条直接变成第 1 条 —— 不让人重填一遍
		if (v === "multi" && j.type !== "multi") {
			schedJson = {
				type: "multi",
				timezone: j.timezone,
				items: [Object.assign({}, j)]
			};
		} else {
			schedJson = schedDefault(v);
		}
		renderScheduleForm();
	})));
	if (j.type === "multi") {
		renderMultiEditor(box);
	} else {
		const set = (patch) => {
			Object.assign(schedJson, patch);
			refreshSchedDerived();
		};
		for (const r of planRows(j, set, renderScheduleForm)) box.append(r);
		// 高级选项（折叠，默认收起）。展开状态记在 schedAdvOpen —— 重画时带过去，
		// 否则一勾选折叠就自己收起来。里面的控件不重画整表，只更新派生区。
		const adv = el("details", "sched-adv");
		adv.open = schedAdvOpen;
		adv.addEventListener("toggle", () => {
			schedAdvOpen = adv.open;
		});
		adv.append(el("summary", "", "高级选项"));
		const body = el("div");
		for (const r of planAdvancedRows(j, refreshSchedDerived)) body.append(r);
		adv.append(body);
		box.append(adv);
	}
	// 短句（只读渲染）
	const sent = el("p", "sched-sentence");
	sent.id = "sched-sentence";
	box.append(sent);
	// 预览（接下来 5 次）
	const pv = el("div", "sched-preview");
	pv.id = "sched-preview";
	box.append(pv);
	refreshSchedDerived();
}
/** 短句 + 预览 + 字段级提示：改一个控件就重画这三块。 */
function refreshSchedDerived() {
	const sent = $("sched-sentence");
	if (sent) sent.textContent = PanelSchedule.toSentence(schedJson);
	const box = $("sched-preview");
	if (box) {
		clear(box);
		const tid = scheduleTarget ? scheduleTarget.plugin + "/" + scheduleTarget.name : "preview";
		const r = PanelSchedule.nextRuns(schedJson, 5, { taskId: tid });
		box.append(el("p", "muted", "接下来 5 次执行"));
		if (r.ok) {
			const ul = el("ol", "sched-runs");
			for (const ms of r.runs) {
				const li = el("li", "", new Date(ms).toLocaleString("zh-CN", { hour12: false }));
				ul.append(li);
			}
			box.append(ul);
			if (r.jitterNote) box.append(el("p", "hint", r.jitterNote));
		} else {
			box.append(el("p", "hint", r.reason || "无法预览"));
		}
	}
	// 表达式模式：识别状态（多计划里可能有好几条表达式）
	for (const st of document.querySelectorAll(".sched-expr-state")) {
		const plan = st.__plan;
		if (!plan) continue;
		const ok = PanelSchedule.parseCron(plan.expr);
		st.textContent = ok ? "已识别" : "未识别（将原样交给调度器，不阻断保存）";
		st.classList.toggle("err-text", !ok);
	}
	// 字段级提示
	const hint = $("task-action-hint");
	if (hint) {
		const vs = PanelSchedule.validate(schedJson);
		const bad = vs.filter((v) => v.level === "error");
		const warn = vs.filter((v) => v.level === "warn");
		if (bad.length) {
			hint.textContent = bad.map((v) => v.message).join("；");
			hint.classList.add("err-text");
		} else if (warn.length) {
			hint.textContent = warn.map((v) => v.message).join("；");
			hint.classList.remove("err-text");
		} else {
			hint.textContent = "只换计划，运行历史和暂停状态都保留。";
			hint.classList.remove("err-text");
		}
	}
}
/** 保存：把 JSON 落成调度表达式。对不上就明说，绝不塞一个近似值。 */
async function submitTaskSchedule() {
	const cur = schedJson;
	if (!cur) return;
	// 脚本允许清空表达式 = 改回手动（插件的空表达式仍然按错误处理）。
	if (scheduleTarget?.script && cur.type === "expr" && !String(cur.expr || "").trim()) {
		await saveTaskSchedule("");
		return;
	}
	const vs = PanelSchedule.validate(cur).filter((v) => v.level === "error");
	if (vs.length) {
		refreshSchedDerived();
		return;
	}
	const tid = scheduleTarget ? scheduleTarget.plugin + "/" + scheduleTarget.name : "preview";
	const pv = PanelSchedule.nextRuns(cur, 5, { taskId: tid });
	if (!pv.ok && cur.type !== "expr") {
		const hint = $("task-action-hint");
		hint.textContent = pv.reason || "该规则不会触发，请检查";
		hint.classList.add("err-text");
		return;
	}
	// 落库：表达式原样交出去；结构化计划存成 `json:{...}` —— 调度器认得，
	// 而且**和预览同一份数据**，所以「接下来 5 次」就是实际会跑的时刻。
	const expr = cur.type === "expr" && !cur.jitter ? String(cur.expr || "").trim() : "json:" + JSON.stringify(cur);
	await saveTaskSchedule(expr);
}
/** 计划的一句话标签（中文、短）：只给提示条用；页面上的短句仍走 PanelSchedule.toSentence。 */
function planShortLabel(plan) {
	const j = plan || schedJson;
	if (!j) return "";
	const day = (d) => PanelSchedule.DAY_LABEL && PanelSchedule.DAY_LABEL[d] || d;
	const unit = (u) => u && PanelSchedule.UNIT_LABEL[u] || u || "";
	const tail = j.jitter ? " ±" + j.jitter : "";
	switch (j.type) {
		case "daily": return "每天 " + (j.at || "") + tail;
		case "weekly": return "每周 " + (j.days || []).map(day).join("") + " " + (j.at || "");
		case "interval": return "每 " + j.every + " " + unit(j.unit) + tail;
		case "monthly": return "每月 " + (j.day === "last" ? "最后一天" : j.day + " 号") + " " + (j.at || "");
		case "once": return "一次 " + (j.at || "");
		case "multi": return (j.items || []).length + " 条计划";
		case "expr": return String(j.expr || "").slice(0, 14);
		default: return "";
	}
}
async function saveTaskSchedule(expr) {
	if (!scheduleTarget) return;
	const target = scheduleTarget;
	const btn = $("task-action-save");
	btn.disabled = true;
	try {
		// 脚本：计划和预算一起 PATCH，不碰源码（二进制脚本也能改计划）。
		if (target.script) {
			const b = budgetFromForm(target);
			if (b.bad) {
				const hint = $("task-action-hint");
				hint.textContent = "单次预算要在 1–" + Math.round((state.stats && state.stats.max_budget_ms || 54e5) / 1e3) + " 秒之间";
				hint.classList.add("err-text");
				return;
			}
			const body = { cron: expr };
			if (b.changed) body.budget_ms = b.ms;
			await api("/api/scripts/" + encodeURIComponent(target.script.name), {
				method: "PATCH",
				body
			});
			closeTaskPanel();
			const shown = expr && schedJson ? planShortLabel(schedJson) : "手动";
			notify("计划已改成「" + shown + "」", "ok");
			await refresh();
			return;
		}
		// 预算先算：它要是填坏了，计划也别存一半（两个请求、一次点击，要么都成要么都别动）
		const budget = budgetFromForm(target);
		if (budget.bad) {
			const hint = $("task-action-hint");
			hint.textContent = "单次预算要在 1–" + Math.round((state.stats && state.stats.max_budget_ms || 54e5) / 1e3) + " 秒之间";
			hint.classList.add("err-text");
			return;
		}
		await api(taskPath(target, "schedule"), {
			method: "POST",
			body: { expr }
		});
		// expr === null 是「恢复插件建议」：计划和预算一起回退（按钮文案也是这么写的）
		if (expr === null) {
			if (target.budget_override != null) {
				await api(taskPath(target, "budget"), {
					method: "POST",
					body: { budget_ms: null }
				});
			}
		} else if (budget.changed) {
			await api(taskPath(target, "budget"), {
				method: "POST",
				body: { budget_ms: budget.ms }
			});
		}
		closeTaskPanel();
		// 提示语要短：结构化计划存的是 `json:{...}`，而 toSentence 是英文短句
		// （"every day at 09:00"）—— 拼进「计划已改成「…」」就超过 20 字，被当成「长提示」
		// 钉到右上角，用户还得手动关掉它。这里给一句中文、能装进 20 字的标签。
		const shown = expr !== null && schedJson ? planShortLabel(schedJson) : cronLabel(expr);
		notify(expr === null ? target.budget_override != null ? "已恢复插件注册的计划和预算" : "已恢复插件注册的计划" : "计划已改成「" + shown + "」", "ok");
		await refresh();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		const hint = $("task-action-hint");
		hint.textContent = e instanceof Error ? e.message : "保存失败";
		hint.classList.add("err-text");
	} finally {
		btn.disabled = false;
	}
}
/** 把一条脚本记录投影成任务行：任务页与插件任务同表展示。 */
function scriptAsTask(s) {
	const name = s.task || s.name;
	return {
		plugin: "@script",
		name,
		cron: s.cron || "",
		cron_override: null,
		cron_base: "",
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
		script: s
	};
}
function scriptPill(s) {
	if (s.exists === false) return pill("pill-err", "文件缺失");
	// 手动脚本的「计划」列已经写了「手动」，状态列只留上次结果，不重复同一个词。
	if (!s.cron) return null;
	return s.enabled ? pill("pill-ok", "定时中") : pill("pill-warn", "已暂停");
}
function renderScriptTaskRow(body, t) {
	const s = t.script;
	const tr = el("tr");
	tr.append(td("插件", "dim", "脚本"));
	const nameCell = td("任务", "strong", t.name);
	if (t.summary) nameCell.append(el("div", "mini-sub mono", t.summary));
	tr.append(nameCell);
	tr.append(td("计划", "mono", t.cron ? cronLabel(t.cron) : "手动"));
	tr.append(td("预算", "num", humanMs(t.budget_ms)));
	const dead = !t.enabled || !t.cron;
	tr.append(td("下次运行", "mono dim", t.manual ? "手动" : dead ? "—" : fmtDateTime(t.next_at)));
	tr.append(td("跑过", "num", String(t.runs_total)));
	const st = td("状态");
	const head = scriptPill(s);
	if (head) st.append(head);
	if (s.last_run) {
		st.append(el("div", "mini-sub" + (s.last_status === "error" ? " err-text" : ""), (s.last_status === "error" ? "上次失败 " : "上次成功 ") + relTime(s.last_run)));
	} else if (!head) {
		st.append(el("div", "mini-sub", "还没跑过"));
	}
	tr.append(st);
	const cell = el("td", "right");
	const wrap = el("div", "actions");
	const mk = (label, fn, title) => {
		const b = el("button", "btn btn-sm", label);
		b.type = "button";
		if (title) b.title = title;
		b.addEventListener("click", (ev) => {
			ev.stopPropagation();
			fn();
		});
		wrap.append(b);
		return b;
	};
	mk("运行", () => runScriptTask(s), "立刻跑一次");
	const more = mk("⋯", () => openTaskPanel(t), "计划 / 暂停 / 编辑源码 / 删除…");
	more.setAttribute("aria-haspopup", "dialog");
	more.setAttribute("aria-label", "更多操作");
	cell.append(wrap);
	tr.append(cell);
	tr.addEventListener("click", (ev) => {
		if (ev.target instanceof Element && ev.target.closest("button")) return;
		openScript(s.name);
	});
	body.append(tr);
}
async function runScriptTask(s) {
	try {
		const d = await api("/api/scripts/" + encodeURIComponent(s.name) + "/run", { method: "POST" });
		notify("已触发 " + (s.task || s.name) + "（run #" + d.run_id + "）", "ok");
		await refresh();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		notify(e instanceof Error ? e.message : "执行失败", "err");
	}
}
function renderTasks() {
	const body = $("tasks-body");
	const q = state.q.tasks;
	// 插件任务与脚本合成一张表：脚本行用 `script` 字段标记，渲染时分支。
	const all = state.tasks.concat((state.scripts || []).map(scriptAsTask));
	// 同上：数据没变的那几轮不该重建任务表（每轮 ~8 行 × 十几个节点）。
	// pending 也要进变更键：插件忙的时候任务行本身没变，变的只是「排队」那一行。
	// state.disabled 也在键里：插件停用/启用会改任务行的状态药丸与「下次运行」
	if (sameAsLast("tasks", [
		all,
		state.pending,
		state.showDeleted,
		state.showManual,
		state.taskSource,
		q,
		state.fp.tasks,
		state.sort.tasks,
		state.disabled
	])) return;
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
	const visible = all.filter((t) => (state.showDeleted || !t.deleted) && (state.showManual || !t.manual) && (state.taskSource === "all" || (state.taskSource === "script" ? !!t.script : !t.script)));
	const pending = state.pending || [];
	const deletedCount = all.filter((t) => t.deleted).length;
	const manualCount = all.filter((t) => !t.deleted && t.manual).length;
	const rows = sortBy(
		visible.filter((t) => !state.fp.tasks || t.plugin === state.fp.tasks).filter((t) => matches(pluginLabel(t.plugin), q) || matches(t.plugin, q) || matches(t.name, q) || matches(t.cron, q) || matches(t.script?.name || "", q)),
		state.sort.tasks,
		// runs 用历史累计排（列里显示的就是它），status 的优先级照旧
		// next_at：手动/停用的任务**没有下次运行**（列里显示 手动/—），排序时置空
		// 让它们恒排最后 —— 手动任务的 next_at 是调度器的远期占位（FALLBACK_DAYS），
		// 不置空的话按「下次运行」排序它们永远顶在最前（2026-12-13 用户截图）
		{
			status: (t) => t.deleted ? 3 : t.tripped ? 2 : !t.enabled ? 1 : 0,
			runs: (t) => runTotal(t),
			next_at: (t) => t.manual || !t.enabled || (state.disabled || []).includes(t.plugin) ? null : t.next_at
		}
	);
	$("tasks-count").textContent = pending.length ? visible.length + " · " + pending.length + " 排队" : String(visible.length);
	const toggle = $("tasks-show-deleted");
	if (toggle) {
		toggle.setAttribute("aria-pressed", state.showDeleted ? "true" : "false");
		toggle.textContent = state.showDeleted ? "隐藏已删除" + (deletedCount ? "（" + deletedCount + "）" : "") : "显示已删除" + (deletedCount ? "（" + deletedCount + "）" : "");
	}
	const manualToggle = $("tasks-show-manual");
	if (manualToggle) {
		manualToggle.setAttribute("aria-pressed", state.showManual ? "true" : "false");
		manualToggle.textContent = state.showManual ? "隐藏手动任务" + (manualCount ? "（" + manualCount + "）" : "") : "显示手动任务" + (manualCount ? "（" + manualCount + "）" : "");
	}
	clear(body);
	if (!all.length && !pending.length) {
		body.append(rowMessage("还没有定时任务或脚本", 8, "插件里调 host.register_cron，或在「脚本」页放一个脚本，就会出现在这里"));
		return;
	}
	if (!rows.length && !pending.length) {
		if (!state.showManual && manualCount > 0) {
			body.append(rowMessage("手动任务已隐藏", 8, "点右上角「显示手动任务」查看（共 " + manualCount + " 条）"));
		} else {
			body.append(rowMessage("没有匹配的任务", 8));
		}
		return;
	}
	for (const t of rows) {
		// 脚本行：插件任务那套建议/熔断/加载状态都不适用，走单独一列渲染。
		if (t.script) {
			renderScriptTaskRow(body, t);
			continue;
		}
		const tr = el("tr");
		const pluginCell = td("插件", "dim", t.plugin);
		// 「插件还没装进内存」是插件级状态，不是任务结论：
		// 挂在插件名下面（同 set_job_summary 的 mini-sub），状态列就只剩一个药丸了。
		if (t.lazy && !t.deleted) {
			const lz = el("div", "mini-sub", "未装载");
			lz.title = "插件还没装进内存。点「执行」会先自动装回来再跑；到点前 3 分钟也会自动装。";
			pluginCell.append(lz);
		}
		tr.append(pluginCell);
		const nameCell = td("任务", "strong", t.name);
		// 插件自己写的一行摘要（set_job_summary）：放在任务名下面，不占新列。
		if (t.summary) nameCell.append(el("div", "mini-sub", t.summary));
		tr.append(nameCell);
		const cronCell = td("计划", "mono", t.pending_adopt ? "（待采纳）" : cronLabel(t.cron));
		// cron 是面板的，插件只给建议。两者不一样时说清楚，并给「采纳」的出口。
		// cron 归面板，插件只给建议。两者不一样时**把建议写出来**，
		// 光挂一个 tooltip 等于没提示（截图里看到的就是这样）。
		if (t.cron_base && t.cron_base !== t.cron && !t.pending_adopt) {
			cronCell.append(el("div", "mini-sub", "插件建议 " + t.cron_base));
			if (t.cron_override) cronCell.append(el("span", "mini-sub", "已改"));
			cronCell.title = "插件建议 " + t.cron_base + "；当前按 " + t.cron + " 跑。重载不会自动采纳。";
		}
		if (t.suggest_budget_ms && t.suggest_budget_ms !== t.budget_ms) {
			cronCell.title = (cronCell.title ? cronCell.title + "；" : "") + "插件建议预算 " + humanMs(t.suggest_budget_ms) + "，当前 " + humanMs(t.budget_ms);
		}
		tr.append(cronCell);
		tr.append(td("预算", "num", humanMs(t.budget_ms)));
		// 暂停/插件停用的任务不显示「下次运行」：一个时间挂在旁边会让人以为它还要跑
		//（停用插件的那行过去 next_at，读起来就是「那天该跑而没跑」）。
		const dead = !t.enabled || (state.disabled || []).includes(t.plugin);
		tr.append(td("下次运行", "mono dim", t.manual ? "手动" : dead ? "—" : fmtDateTime(t.next_at)));
		// 「跑过」= 历史累计（runs 表），不是 TaskView.runs 那个本进程计数（重启归零）。
		// 本次启动跑过几次放小字里 —— 两个数都有人问，但主数字该是历史。
		// 只显示历史数字：「本次启动以来」放 title 和详情页（多一行小字会让每行 +8px，
		// 而这个数只在「刚重启」时才和表格里的 0 有关）。
		const runsCell = td("跑过", "num", String(runTotal(t)));
		runsCell.title = "历史累计 " + runTotal(t) + " 次（在「运行记录」里可查）；本次启动以来 " + (t.runs || 0) + " 次";
		tr.append(runsCell);
		const st = td("状态");
		// 药丸进一个显式的栈：以前两个药丸是 td 里的行内兄弟，
		// 列一窄就换行，中间那 1~2px 是行盒剩的，不是设计值 —— 看起来像两格数据黏在一起。
		const stack = el("div", "pill-stack");
		const head = taskPill(t);
		stack.append(head);
		// 「已跑 12:30 / 预算 20:00」：长任务最想知道的就是「还要多久」。
		// run_started 由 /api/state 带出来，跟着轮询自己走。
		if (t.in_flight && t.run_started) {
			st.append(el("div", "mini-sub", "已跑 " + elapsedLabel(Date.now() - t.run_started) + " / 预算 " + humanMs(t.budget_ms)));
		}
		if (t.deleted) {
			// 状态列只给一个结论：以前这里是「已启用」+「已删除」两个药丸并排，
			// 字面上自相矛盾。现在 taskPill 直接回「已删除」，说明放 tooltip 里。
			head.title = "用户删的（插件重新注册也不会复活）。恢复后会从当前时间重算下一拍。";
		}
		// blockers：插件说「现在还不能跑」的原因（只挡定时触发，手动跑照旧）。
		if (t.blockers && t.blockers.length) {
			const b = pill("pill-warn", "未就绪 " + t.blockers.length);
			b.title = t.blockers.join("；");
			stack.append(b);
		}
		st.append(stack);
		if (t.last_error) st.append(el("div", "mini-sub err-text", t.last_error));
		tr.append(st);
		// 动作列：只给「执行 + ⋯」。其余动作按语义进弹窗的三个页签 ——
		// 这里不再按条件 push 一串按钮，行高和右边缘才稳得住。
		tr.append(taskRowActions(t));
		body.append(tr);
	}
	// 排队中的运行：插件忙，这些在等执行位。它们不是任务行，
	// 所以排在同一张表的末尾、状态写「排队 第 N 位」——用户点完「执行」要看得见它。
	for (const q of pending) {
		const tr = el("tr", "is-pending");
		tr.append(td("插件", "dim", q.plugin));
		const nm = td("任务", "strong", q.name);
		nm.append(el("div", "mini-sub", q.source === "once" ? "插件生成的一次性调用" : "手动执行，等执行位"));
		tr.append(nm);
		tr.append(td("计划", "mono dim", "—"));
		tr.append(td("预算", "num", "—"));
		tr.append(td("下次运行", "mono dim", "排队中"));
		tr.append(td("跑过", "num", "—"));
		const st = td("状态");
		const p2 = pill("pill-warn", "排队 第 " + q.position + " 位");
		p2.title = "已等 " + elapsedLabel(q.waited_ms ?? 0) + "；插件同一时刻只跑一条，前面那条收尾它就开跑";
		st.append(p2);
		tr.append(st);
		tr.append(actionsCell([]));
		body.append(tr);
	}
	sortHeaders("tasks");
}
/** 秒表文案：mm:ss（超过一小时给 h:mm:ss）。 */
function elapsedLabel(ms) {
	const total = Math.max(0, Math.round(Number(ms) / 1e3));
	const h = Math.floor(total / 3600);
	const m = Math.floor(total % 3600 / 60);
	const sec = total % 60;
	const two = (n) => String(n).padStart(2, "0");
	return h ? h + ":" + two(m) + ":" + two(sec) : two(m) + ":" + two(sec);
}
/**
* 跑一次任务：插件忙的时候**排队**，不再报错。
*
* 以前这里只发一个 POST 然后弹「已派发」——插件忙的时候其实是 409，
* 用户点完只看到一行红字，事情没发生。现在服务端回 {queued:true, position}，
* 就把「排在第几位」说出来。
*/
async function runTask(t) {
	try {
		const d = await api(taskPath(t, "run"), { method: "POST" });
		if (d && d.queued) {
			notify("插件正在跑别的任务，这一次排在第 " + d.position + " 位", "ok");
		} else {
			notify("已派发 " + t.plugin + "/" + t.name, "ok");
		}
		await refresh();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		notify(e instanceof Error ? e.message : "执行失败", "err");
	}
}
/**
* 删任务。
*
* 为什么不直接 DELETE 完事：插件下次注册还会带上这条，抹了库就会「复活」。
* 服务端打墓碑（deleted_at），这里只需要说清「删了还能恢复」。
*/
async function deleteTask(t) {
	if (!await askConfirm("删掉任务 " + t.plugin + "/" + t.name + "？\n它不会再自动跑；插件重新加载也不会把它带回来。\n运行记录和日志都留着，任务页「显示已删除」里可以恢复。", "删除")) return;
	try {
		await api("/api/tasks/" + encodeURIComponent(t.plugin) + "/" + encodeURIComponent(t.name), { method: "DELETE" });
		notify("已删除 " + t.name, "ok");
		await refresh();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		notify(e instanceof Error ? e.message : "删除失败", "err");
	}
}
function taskPath(t, verb) {
	return "/api/tasks/" + encodeURIComponent(t.plugin) + "/" + encodeURIComponent(t.name) + "/" + verb;
}
function renderRuns() {
	const body = $("runs-body");
	const q = state.q.runs;
	// 运行记录是最能暴露这个问题的页面：50 行 × ~20 节点，每 5s 重建一次，
	// 一页什么都不干也能把「DOM 节点」顶到六位数（用户 2026-11-14 的截图）。
	if (sameAsLast("runs", [
		state.runs,
		state.runsTotal,
		q,
		state.fp.runs,
		state.onlyFailed,
		state.sort.runs
	])) return;
	let rows = state.runs.filter((r) => !state.fp.runs || r.plugin === state.fp.runs).filter((r) => matches(r.plugin, q) || matches(pluginLabel(r.plugin), q) || matches(r.task, q) || matches(r.error, q) || matches(r.status, q));
	// 「只看失败」不该把「被重载打断」算成失败（那是人的操作，不是插件的毛病）
	if (state.onlyFailed) rows = rows.filter((r) => r.status !== "ok" && r.status !== "cancelled");
	const total = typeof state.runsTotal === "number" ? state.runsTotal : state.runs.length;
	$("runs-count").textContent = "已加载 " + state.runs.length + " / 共 " + total;
	clear(body);
	// 「一条都没有」和「筛完一条都不剩」是两件事，别用同一句话。
	const narrowing = !!(state.q.runs || state.fp.runs || state.onlyFailed);
	if (!state.runs.length) {
		body.append(narrowing ? rowMessage("没有匹配的运行记录", 7, "换个词，或者清掉筛选") : rowMessage("还没有运行记录", 7, "任务的第一次执行会记在这里"));
		return;
	}
	if (!rows.length) {
		body.append(rowMessage("没有匹配的运行记录", 7, "换个词，或者清掉筛选"));
		return;
	}
	for (const r of rows) {
		const tr = el("tr", "clickable");
		tr.append(td("#", "num dim", String(r.id)));
		const plugCell = td("插件", "dim");
		plugCell.append(el("span", "", pluginLabel(r.plugin)));
		// 运行时：同一条任务换个运行时跑出来差别很大，事后查问题第一眼要看这个。
		if (r.runtime) plugCell.append(el("div", "mini-sub mono", r.runtime));
		tr.append(plugCell);
		tr.append(td("任务", "strong", r.task));
		const started = td("开始", "mono dim");
		started.append(markText(fmtLogTime(r.started_at), ""));
		started.dataset.tip = "开始于 " + fmtDateTime(r.started_at);
		tr.append(started);
		tr.append(td("耗时", "num", humanDur(r.ended_at ? r.ended_at - r.started_at : null)));
		const res = td("结果");
		res.append(runPill(r.status));
		if (r.error) res.append(el("div", "mini-sub err-text", r.error));
		tr.append(res);
		tr.append(actionsCell([["日志", () => showRun(r.id)]]));
		tr.addEventListener("click", () => showRun(r.id));
		body.append(tr);
	}
	sortHeaders("runs");
	// 还有更老的就给一个「加载更多」。排序/搜索只作用在已加载的行上 ——
	// 这一点要写在按钮上，否则用户会以为「搜不到 = 没有」。
	if (state.runs.length < total) {
		const tr = el("tr");
		const cell = el("td");
		cell.colSpan = 7;
		cell.style.textAlign = "center";
		const more = el("button", "btn btn-sm", "加载更多（还有 " + (total - state.runs.length) + " 条）");
		more.type = "button";
		more.addEventListener("click", (ev) => {
			ev.stopPropagation();
			loadRuns(false);
		});
		cell.append(more);
		tr.append(cell);
		body.append(tr);
	}
}
function renderDashRuns() {
	const box = $("dash-runs");
	if (sameAsLast("dash-runs", state.dashRuns)) return;
	clear(box);
	if (!state.dashRuns.length) {
		emptyState(box, "还没有运行记录");
		return;
	}
	const list = el("div", "mini");
	for (const r of state.dashRuns) {
		const row = el("div", "mini-row");
		const main = el("div", "mini-main");
		const title = el("div", "mini-title");
		title.append(el("span", "", pluginLabel(r.plugin) + " / " + r.task), runPill(r.status));
		main.append(title);
		if (r.error) main.append(el("div", "mini-sub err-text", r.error));
		const right = el("div", "mini-right");
		right.append(el("div", "", humanDur(r.ended_at ? r.ended_at - r.started_at : null)));
		right.append(el("div", "", relTime(r.started_at)));
		row.append(main, right);
		list.append(row);
	}
	box.append(list);
}
function renderDashLogs() {
	const box = $("dash-logs");
	if (sameAsLast("dash-logs", state.dashLogs)) return;
	clear(box);
	if (!state.dashLogs.length) {
		emptyState(box, "还没有日志");
		return;
	}
	const list = el("div", "mini");
	for (const l of state.dashLogs) {
		const row = el("div", "mini-row");
		const main = el("div", "mini-main");
		const title = el("div", "mini-title");
		title.append(el("span", "level level-" + (l.level || "info"), l.level || "info"));
		title.append(el("span", "dim", pluginLabel(l.plugin ?? "")));
		main.append(title, el("div", "mini-sub", l.message));
		row.append(main, el("div", "mini-right", relTime(l.ts)));
		list.append(row);
	}
	box.append(list);
}

/* ==== app-panels.ts ==== */
// ---------------------------------------------------------------- 日志
function logLine(l) {
	const row = el("div", "log-line");
	// 归位用（见 appendLog）：补发批次晚到时按 ts 插回该在的位置
	row.dataset.ts = String(l.ts);
	row.append(el("span", "log-time", fmtLogTime(l.ts)));
	row.append(el("span", "level level-" + (l.level || "info"), l.level || "info"));
	row.append(el("span", "log-plugin", pluginLabel(l.plugin || "")));
	const msg = el("span", "log-msg");
	msg.append(markText(l.message || "", state.logQuery));
	if (l.run_id) msg.dataset.tip = "run #" + l.run_id;
	row.append(msg);
	return row;
}
function logMatches(l) {
	if (state.logLevel && l.level !== state.logLevel) return false;
	// 「全部」= 常规视图，**不含 debug**：debug 是给排查用的（空闲卸载、建议变更这类
	// 副产品都降到了 debug），默认铺在日志页等于没降级。要看就点 debug。
	if (!state.logLevel && l.level === "debug") return false;
	return matches(l.message, state.logQuery) || matches(l.plugin, state.logQuery) || matches(pluginLabel(l.plugin || ""), state.logQuery);
}
function renderLogs() {
	const box = $("logs-view");
	clear(box);
	if (state.logMode) {
		renderLogSearch(box);
		return;
	}
	const rows = state.logs.filter(logMatches);
	if (!rows.length) {
		emptyState(box, state.logs.length ? "当前过滤条件下没有日志" : "还没有日志", state.logs.length ? "" : "插件第一次打日志就会出现在这里");
		return;
	}
	for (const l of rows) box.append(logLine(l));
	box.scrollTop = box.scrollHeight;
}
// ---- 服务端搜索：日志一多，前端那点环形缓冲就不够用了 ----
//
// 默认是「实时流 + 客户端过滤」，只看得见内存里那几百条。一旦有搜索词或等级，
// 就切成**服务端查询**：查的是全部历史（现在保留 2 万条），并带 id 游标往前翻。
async function searchLogs(reset) {
	const q = (state.logQuery || "").trim();
	const lv = state.logLevel || "";
	const src = state.logSource || "";
	if (!q && !lv && !src) {
		state.logMode = false;
		state.logRows = [];
		renderLogs();
		return;
	}
	state.logMode = true;
	if (reset) {
		state.logRows = [];
		state.logBefore = null;
	}
	const ps = new URLSearchParams({ limit: "200" });
	if (q) ps.set("q", q);
	if (lv) ps.set("level", lv);
	if (src) ps.set("source", src);
	if (!reset && state.logBefore) ps.set("before", String(state.logBefore));
	try {
		const d = await api("/api/logs?" + ps.toString());
		const rows = d.logs || [];
		state.logRows = state.logRows.concat(rows);
		state.logTotal = d.total || 0;
		if (rows.length) state.logBefore = rows[rows.length - 1].id;
	} catch (e) {
		notify(e instanceof Error ? e.message : "搜索失败", "err");
	}
	renderLogs();
}
/** 服务端搜索结果：按时间正序显示（和实时流一致），底部给「再往前」和总数。 */
function renderLogSearch(box) {
	if (!state.logRows.length) {
		emptyState(box, "没有匹配的日志", "换个词试试；搜索的是全部历史，不只是屏幕上这些");
		return;
	}
	const rows = state.logRows.filter((l) => state.logLevel || l.level !== "debug").slice().reverse();
	for (const l of rows) box.append(logLine(l));
	const foot = el("div", "log-foot");
	foot.append(el("span", "", "已显示 " + state.logRows.length + " / 共 " + state.logTotal + " 条"));
	if (state.logRows.length < state.logTotal) {
		const more = el("button", "btn btn-sm", "再往前 200 条");
		more.type = "button";
		more.addEventListener("click", () => searchLogs(false));
		foot.append(more);
	}
	box.append(foot);
}
/** 没 id 的实时行：和环里最后几行比一次（补发与广播的重叠窗口最多几行）。 */
function dupWithoutId(l) {
	const tail = state.logs.slice(-20);
	return tail.some((x) => x.ts === l.ts && x.plugin === l.plugin && String(x.run_id) === String(l.run_id) && x.level === l.level && x.message === l.message);
}
function appendLog(l) {
	if (l.id != null) {
		if (state.logs.some((x) => x.id === l.id)) return;
		// 环里可能已经有一条**没 id** 的同一行（重连前收到的实时行）：给它补上 id 就够，
		// 不要再画一遍；补上之后以后的重连才能按 id 去重。
		const twin = state.logs.find((x) => x.id == null && x.ts === l.ts && x.plugin === l.plugin && String(x.run_id) === String(l.run_id) && x.level === l.level && x.message === l.message);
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
	if (state.logMode || state.logsPaused || state.view !== "logs" || !logMatches(l)) return;
	const box = $("logs-view");
	const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
	if (box.querySelector(".empty")) clear(box);
	const node = logLine(l);
	// 从尾部往前找第一个 ts 不大于它的行，插在它后面；找不到就插到最前（比屏上所有行都早）。
	let anchor = null;
	for (let e = box.lastElementChild; e; e = e.previousElementSibling) {
		if (!e.classList || !e.classList.contains("log-line")) continue;
		if (Number(e.dataset.ts) <= l.ts) {
			anchor = e;
			break;
		}
	}
	if (anchor) box.insertBefore(node, anchor.nextSibling);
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
		const data = await api("/api/logs?limit=200");
		const rows = (data.logs || []).slice().reverse();
		if (!rows.length) return;
		const live = state.logs;
		const seenIds = new Set(live.filter((r) => r.id != null).map((r) => r.id));
		const history = [];
		for (const r of rows) {
			if (r.id != null) {
				if (seenIds.has(r.id)) continue;
				const twin = live.find((x) => x.id == null && x.ts === r.ts && x.plugin === r.plugin && String(x.run_id) === String(r.run_id) && x.level === r.level && x.message === r.message);
				if (twin) {
					twin.id = r.id;
					seenIds.add(r.id);
					continue;
				}
			}
			history.push(r);
		}
		state.logs = history.concat(live).sort((a, b) => a.ts - b.ts);
		if (state.logs.length > LOG_RING) state.logs.splice(0, state.logs.length - LOG_RING);
		const maxId = state.logs.reduce((m, r) => r.id && r.id > m ? r.id : m, 0);
		if (maxId > (state.logLastId || 0)) state.logLastId = maxId;
		if (state.view === "logs") renderLogs();
	} catch (_) {
		state.logBackfilled = false;
	}
}
let streamAbort = null;
async function streamLogs() {
	if (streamAbort) streamAbort.abort();
	let backoff = 1e3;
	for (;;) {
		// 每个循环用**自己的** AbortController。以前判据看的是全局 streamAbort，
		// 而重入（登录成功又调一次）会先把全局换成新的 —— 旧循环醒来读到的是新 controller，
		// abort 判据永远为假，于是两条 SSE 同时在读同一份日志流。
		const ac = new AbortController();
		streamAbort = ac;
		try {
			const headers = {};
			if (state.token) headers["x-panel-token"] = state.token;
			// 没有游标（页面刚开、或者环里只有实时行没 id）时先从库里取一个：
			// 不取的话第一次重连没有 since，断线那段就补不回来。
			if (!state.logLastId) {
				try {
					// 只要「最新一条的 id」当游标：以前这里取 200 行（首屏多传 43KB、多扫一遍库），
					// 而用户多半停在仪表盘、根本不看日志页。回填交给 backfillLogs（进日志页才取）。
					const d = await api("/api/logs?limit=1");
					const rows = d.logs || [];
					if (rows.length) state.logLastId = rows[0].id;
				} catch (_) {}
			}
			// 重连时带上「客户端最后看到的那条 id」：服务端先把断线期间的行补发过来，再走实时。
			const since = state.logLastId ? "?since=" + state.logLastId : "";
			const resp = await fetch("/api/logs/stream" + since, {
				headers,
				signal: ac.signal
			});
			if (resp.status === 401) {
				showGate(true, "需要令牌才能读日志");
				return;
			}
			if (!resp.ok || !resp.body) throw new Error("SSE 握手失败");
			setConn(true);
			backoff = 1e3;
			const reader = resp.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const parts = buf.split("\n\n");
				buf = parts.pop() || "";
				for (const chunk of parts) {
					// `event: lagged` 是「广播跟不上、中间丢了一段」的提示，payload 是 {"skipped":…}，
					// 不是日志行。以前一律当 data 塞进 appendLog，日志页会多出一条空行，id 还是 undefined。
					const ev = chunk.split("\n").find((s) => s.startsWith("event: "));
					if (ev && ev.slice(7).trim() === "lagged") continue;
					const line = chunk.split("\n").find((s) => s.startsWith("data: "));
					if (!line) continue;
					try {
						appendLog(JSON.parse(line.slice(6)));
					} catch (_) {}
				}
			}
		} catch (e) {
			if (ac.signal.aborted) return;
		}
		if (ac.signal.aborted) return;
		setConn(false);
		await new Promise((r) => setTimeout(r, backoff));
		if (ac.signal.aborted) return;
		backoff = Math.min(backoff * 1.6, 15e3);
	}
}
function setConn(ok) {
	const box = $("engine-state");
	const dot = box.querySelector(".dot");
	if (dot) dot.className = "dot " + (ok ? "dot-ok" : "dot-err");
	setText($("engine-text"), ok ? "引擎正常" : "日志流断开，重连中…");
	const p = $("health-pill");
	p.className = "pill " + (ok ? "pill-ok" : "pill-warn");
	if (p.lastChild) setText(p.lastChild, ok ? "引擎健康" : "连接异常");
}
function buildSchemaForm(fields, cfg) {
	const node = el("div", "schema-form");
	const readFrom = (src) => {
		for (const f of fields) {
			const input = node.querySelector("[data-f=\"" + f.name + "\"]");
			if (!input) continue;
			const cur = src[f.name] !== undefined ? src[f.name] : f.default === undefined ? "" : f.default;
			if (f.type === "bool") {
				const cb = input;
				cb.checked = cur === true || cur === "true";
				if (cb._unit) cb._unit.textContent = cb.checked ? "开" : "关";
			} else input.value = cur === null || cur === undefined ? "" : String(cur);
		}
	};
	for (const f of fields) {
		const line = el("label", "chan-line" + (f.type === "textarea" ? " chan-line-block" : ""));
		line.append(el("span", "chan-label", f.label || f.name));
		let input;
		let control = null;
		if (f.type === "bool") {
			// 勾选框**不能**带 .input 类：那个类有 min-height 与 flex 基准，会把 16px 的
			// 方框拉成一整条蓝色大块（那个「蓝色大勾」）。包一层带「开/关」字样的
			// 容器，和设置页的写法一致。
			const cb = el("input");
			cb.type = "checkbox";
			input = cb;
			const wrap = el("div", "chan-inline");
			const unit = el("span", "chan-unit", "关");
			cb._unit = unit;
			cb.addEventListener("change", () => {
				unit.textContent = cb.checked ? "开" : "关";
			});
			wrap.append(input, unit);
			control = wrap;
		} else if (f.type === "textarea") {
			// 用表单自己的多行框：`.editor` 是代码编辑器那套（min-height 340px + 等宽字体），
			// 一个「备注」字段被撑成半屏高，明显不对。
			const ta = el("textarea", "chan-area");
			ta.rows = 3;
			input = ta;
			if (f.placeholder) input.placeholder = f.placeholder;
		} else if (f.type === "select") {
			const sel = el("select", "input");
			input = sel;
			for (const o of f.options || []) {
				const op = el("option", "", o.label || o.value);
				op.value = o.value;
				sel.append(op);
			}
		} else {
			const ip = el("input", "input");
			ip.type = f.type === "password" ? "password" : f.type === "number" ? "number" : "text";
			input = ip;
			if (f.placeholder) input.placeholder = f.placeholder;
			// 手机端换键盘 / 验证码长度：只是提示，业务校验在插件里
			if (f.inputmode) ip.inputMode = f.inputmode;
			if (f.length && Number(f.length) > 0) ip.maxLength = Number(f.length);
		}
		input.dataset.f = f.name;
		if (f.required) input.required = true;
		line.append(control || input);
		if (f.help) line.append(el("span", "chan-hint", f.help));
		node.append(line);
	}
	readFrom(cfg);
	function collect(base) {
		const out = Object.assign({}, base || {});
		for (const f of fields) {
			const input = node.querySelector("[data-f=\"" + f.name + "\"]");
			if (!input) continue;
			if (f.type === "bool") {
				out[f.name] = !!input.checked;
			} else if (f.type === "number") {
				const v = input.value.trim();
				if (v === "") delete out[f.name];
				else if (Number.isFinite(Number(v))) out[f.name] = Number(v);
			} else if (f.type === "password") {
				// 空 = 不改（清单没说这个字段是必填就保持原值）
				if (input.value.trim() !== "") out[f.name] = input.value;
			} else {
				const v = input.value;
				if (v === "" && !f.required) delete out[f.name];
				else out[f.name] = v;
			}
		}
		return out;
	}
	return {
		node,
		readFrom,
		collect
	};
}
// 「保存后重载」这个偏好记在本机：它是使用者对「插件怎么读配置」的判断，
// 换插件也该沿用，所以不放内存、不跟插件走。'1' = 要重载（默认不要）。
const RELOAD_KEY = "panel.cfgReload";
async function openPluginConfig(name) {
	state.drawerKind = "plugin";
	state.drawerPlugin = name;
	setDrawerTab("config");
	const box = $("drawer-config");
	clear(box);
	box.append(el("div", "skeleton"));
	let data;
	try {
		data = await api("/api/plugins/" + encodeURIComponent(name) + "/config");
	} catch (e) {
		clear(box);
		box.append(el("p", "hint-err", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "读配置失败"));
		return;
	}
	clear(box);
	const fields = data.manifest && data.manifest.config && data.manifest.config.fields || [];
	const cfg = Object.assign({}, data.config || {});
	if (data.manifest_error) {
		box.append(el("p", "hint-err", "清单有问题（照常按 JSON 编辑）：" + data.manifest_error));
	}
	if (data.manifest && data.manifest.title) {
		const head = el("p", "settings-note schema-head");
		head.append(el("strong", "", data.manifest.title));
		if (data.manifest.description) head.append(" · " + data.manifest.description);
		box.append(head);
	}
	// 有 config.fields 就出表单；没有就还是裸 JSON。
	let ta = null;
	const built = fields.length ? buildSchemaForm(fields, cfg) : null;
	const form = built ? built.node : null;
	const readFrom = built ? built.readFrom : () => {};
	const collect = () => built ? built.collect(cfg) : Object.assign({}, cfg);
	if (form) box.append(form);
	ta = el("textarea", "editor" + (fields.length ? " hidden" : ""));
	ta.spellcheck = false;
	ta.value = JSON.stringify(cfg, null, 2);
	ta.rows = 14;
	box.append(ta);
	const row = el("div", "actions");
	// 按钮名跟着「保存后重载」的勾选状态走。
	// 196 轮起默认**不重载**（重载会打断正在跑的任务），按钮却还叫「保存并重载插件」，
	// 下面紧跟着又有一个「保存后重载插件」的勾选框 —— 读起来像「勾不勾都会重载」。
	// 现在：没勾 =「保存」，勾了 =「保存并重载」，按钮永远说的是它真会做的事。
	const save = el("button", "btn btn-primary", "保存");
	save.type = "button";
	// 和源码页同一个名字（那边叫「重新读取」）：这个按钮是**放弃手上的改动、从盘上重读一遍**。
	const reset = el("button", "btn", "重新读取");
	reset.type = "button";
	reset.addEventListener("click", () => openPluginConfig(name));
	row.append(save, reset);
	if (fields.length) {
		const toggle = el("button", "btn", "按 JSON 编辑");
		toggle.type = "button";
		toggle.addEventListener("click", () => {
			// 切到 JSON：先把表单当前值合进 JSON，免得手上填的东西白填
			const f = form;
			if (f.classList.contains("hidden")) {
				f.classList.remove("hidden");
				ta.classList.add("hidden");
				toggle.textContent = "按 JSON 编辑";
				try {
					readFrom(JSON.parse(ta.value || "{}"));
				} catch (e) {}
			} else {
				f.classList.add("hidden");
				ta.classList.remove("hidden");
				toggle.textContent = "按表单编辑";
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
	const reloadBox = el("input");
	reloadBox.type = "checkbox";
	reloadBox.dataset.reload = "1";
	reloadBox.checked = localStorage.getItem(RELOAD_KEY) === "1";
	const reloadRow = el("label", "hint cfg-reload");
	reloadRow.append(reloadBox, el("span", "", " 保存后重载插件"));
	box.append(reloadRow);
	// 为什么「一般不用勾」放成下一行说明，而不是塞进勾选框的字里：那串话比标题长三倍，
	// 勾选框被撑成一整段文字，反而看不出这是个开关。
	box.append(el("p", "hint cfg-reload-note", "会打断正在跑的任务；插件每次 self_config() 都读盘，一般不用勾。"));
	const syncSaveLabel = () => {
		save.textContent = reloadBox.checked ? "保存并重载" : "保存";
	};
	reloadBox.addEventListener("change", syncSaveLabel);
	syncSaveLabel();
	// 参考信息放最后（路径 / 插件怎么读），别挡在按钮和它的选项中间。
	// 带 .cfg-path：界面检查按它取落盘路径（用「第一个 .hint」会随排版顺序漂）。
	box.append(el("p", "hint cfg-path", "文件：" + (data.path || "") + "（只存这一份，不会被插件更新覆盖）"));
	box.append(el("p", "hint", "插件里用 host.self_config() 读它；没配过就是 {}。"));
	save.addEventListener("click", async () => {
		save.disabled = true;
		const text = fields.length && !form.classList.contains("hidden") ? JSON.stringify(collect(), null, 2) : ta.value;
		try {
			const reload = reloadBox.checked;
			const r = await api("/api/plugins/" + encodeURIComponent(name) + "/config", {
				method: "PUT",
				body: {
					text,
					reload
				}
			});
			try {
				localStorage.setItem(RELOAD_KEY, reload ? "1" : "0");
			} catch (e) {}
			if (r && r.skipped) notify("配置已保存（未重载）", "ok");
			else if (r && r.reloaded === false) notify("配置已保存，但插件重载失败：" + (r.error || ""), "err");
			else notify("配置已保存，插件已重载", "ok");
			await refresh();
		} catch (e) {
			notify(e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "保存失败", "err");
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
let declaredPageCtx = null;
function stopDeclaredPage() {
	if (declaredPageCtx) {
		declaredPageCtx.pollStop = true;
		declaredPageCtx = null;
	}
}
const PV_MAX_ROWS = 200;
const PV_CELL_MAX = 500;
/// 清单（/api/state 会给每个插件带一份 manifest）。
function manifestOf(name) {
	const p = (state.plugins || []).find((x) => x && x.name === name);
	return p && p.manifest || {};
}
function declaredOf(name) {
	const m = manifestOf(name);
	const cfg = m.config || {};
	return {
		fields: cfg.fields || [],
		actions: cfg.actions || [],
		views: m.views || []
	};
}
function hasDeclaredUI(name) {
	const d = declaredOf(name);
	return d.actions.length > 0 || d.views.length > 0;
}
/// 这个插件页该由面板渲染，还是照旧用它的 iframe？
///
/// 三条同时成立才走声明式：① 运行期没注册路由（has_web）② 声明了动作或视图
/// ③ 磁盘上没有 .webui/ 目录。**有 webui 的插件永远优先用它自己的页面** —— 声明是
/// 补充，不是覆盖，别把已经写好界面的插件抢过来。
function useDeclaredPage(name) {
	const p = (state.plugins || []).find((x) => x && x.name === name);
	if (p && p.has_web) return false;
	if (!hasDeclaredUI(name)) return false;
	const f = (state.files || []).find((x) => x && x.name === name);
	return !f || f.webui !== true;
}
/// 调插件的一个具名 handler（面板自己的那条路由，会「用到就装」）。
async function panelCall(name, handler, body) {
	const d = await api("/api/plugins/" + encodeURIComponent(name) + "/call/" + encodeURIComponent(handler), {
		method: "POST",
		body: body || {}
	});
	return d && d.value !== undefined ? d.value : null;
}
/// 单元格文本：null → —，对象/数组 → 截断 JSON，长文本截断（表格不是日志查看器）。
function pvCell(v) {
	if (v === null || v === undefined || v === "") return "—";
	let t;
	if (typeof v === "object") {
		try {
			t = JSON.stringify(v);
		} catch (e) {
			t = String(v);
		}
	} else {
		t = String(v);
	}
	return t.length > PV_CELL_MAX ? t.slice(0, PV_CELL_MAX) + "…" : t;
}
/// 把 handler 的返回值归一成行数组：数组 / {rows} / {items} 都收，其余当"没有数据"。
function pvRows(value) {
	if (Array.isArray(value)) return value;
	const o = value;
	if (o && Array.isArray(o.rows)) return o.rows;
	if (o && Array.isArray(o.items)) return o.items;
	return [];
}
/// 状态药丸：值必须是 ok / warn / err / accent（面板固定字典），其余当普通文本。
const PV_TONES = {
	ok: "正常",
	warn: "注意",
	err: "失败",
	accent: "信息"
};
function pvBadgeText(v) {
	const k = String(v);
	return PV_TONES[k] ? PV_TONES[k] : null;
}
function pvSleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}
/// 画一页声明式页面：页头 + 表单 + 动作 + 数据块。
async function renderPluginDeclared(name) {
	stopDeclaredPage();
	const host = $("plugin-declared");
	if (!host) return;
	clear(host);
	host.append(el("div", "skeleton"));
	let data;
	try {
		data = await api("/api/plugins/" + encodeURIComponent(name) + "/config");
	} catch (e) {
		clear(host);
		host.append(el("p", "hint-err", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "读插件声明失败"));
		return;
	}
	clear(host);
	const man = data.manifest || {};
	const cfgObj = data.config || {};
	// 优先用 /api/state 的 manifest，与侧栏一致；state 未加载或字段为空时，
	// fields/actions/views 逐项改用 config 接口返回的 manifest。
	const d = declaredOf(name);
	const fields = d.fields.length ? d.fields : man.config && man.config.fields || [];
	const actions = d.actions.length ? d.actions : man.config && man.config.actions || [];
	const views = d.views.length ? d.views : man.views || [];
	const ctx = {
		name,
		cfg: cfgObj,
		bag: {},
		views: [],
		pollStop: false,
		pollSeq: 0
	};
	declaredPageCtx = ctx;
	// 页头
	const head = el("div", "pv-head");
	const left = el("div");
	left.append(el("h2", "pv-title", man.title || name));
	if (man.description) left.append(el("p", "pv-desc", man.description));
	head.append(left);
	const right = el("div", "head-actions");
	const btnSet = el("button", "btn", "设置");
	btnSet.type = "button";
	btnSet.title = "编辑这个插件的配置（和抽屉里的「配置」是同一份）";
	btnSet.addEventListener("click", () => openPluginConfig(name));
	right.append(btnSet);
	const btnReload = el("button", "btn", "刷新");
	btnReload.type = "button";
	btnReload.addEventListener("click", () => reloadDeclaredViews(ctx));
	right.append(btnReload);
	head.append(right);
	host.append(head);
	if ((man.warnings || []).length) {
		host.append(el("p", "hint-warn", "清单里有声明被忽略：" + man.warnings.join("；")));
	}
	// 表单 + 动作
	if (fields.length || actions.length) {
		const card = el("div", "pv-card");
		if (fields.length) {
			card.append(el("h3", "pv-form-title", "参数"));
			const built = buildSchemaForm(fields, cfgObj);
			ctx.form = built;
			card.append(built.node);
		}
		const msgBox = el("div", "pv-msg");
		const imgBox = el("div", "pv-image hidden");
		card.append(imgBox, msgBox);
		if (actions.length) {
			const row = el("div", "actions pv-actions");
			for (const a of actions) {
				const btn = el("button", "btn" + (a.primary ? " btn-primary" : ""), a.label || a.handler);
				btn.type = "button";
				btn.dataset.action = a.id;
				btn.addEventListener("click", () => runDeclaredAction(ctx, a, btn, msgBox, imgBox));
				row.append(btn);
			}
			const save = el("button", "btn", "保存配置");
			save.type = "button";
			save.title = "只保存表单里的值（不会触发插件动作）";
			save.addEventListener("click", () => saveDeclaredConfig(ctx, save));
			row.append(save);
			card.append(row);
		}
		host.append(card);
	}
	// 数据块
	for (const v of views) {
		const box = el("section", "pv-card pv-view");
		box.dataset.view = v.id;
		const bar = el("div", "pv-view-head");
		bar.append(el("h3", "pv-view-title", v.title || v.id));
		const btn = el("button", "btn btn-sm", "刷新");
		btn.type = "button";
		const body = el("div", "pv-view-body");
		btn.addEventListener("click", () => loadDeclaredView(ctx, v, body));
		bar.append(btn);
		box.append(bar, body);
		host.append(box);
		ctx.views.push({
			view: v,
			body
		});
	}
	for (const item of ctx.views) await loadDeclaredView(ctx, item.view, item.body);
}
async function loadDeclaredView(ctx, view, body) {
	if (!view.handler) {
		clear(body);
		body.append(el("p", "hint-err", "这个视图没写 handler，取不了数"));
		return;
	}
	clear(body);
	body.append(el("div", "skeleton"));
	let value;
	try {
		// 带上视图 id：一个 handler 可以按 evt.view 服务好几个视图（少几个手动任务）
		value = await panelCall(ctx.name, view.handler, { __panel: {
			bag: ctx.bag,
			view: view.id
		} });
	} catch (e) {
		clear(body);
		body.append(el("p", "hint-err", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "取数失败"));
		return;
	}
	clear(body);
	const kind = view.kind || "table";
	if (kind === "kv") {
		renderKvView(body, value, view);
		return;
	}
	const rows = pvRows(value);
	if (rows === null) {
		body.append(el("p", "hint-err", "插件返回了认不出的结构（要数组，或 {rows:[]} / {items:[]}）"));
		return;
	}
	if (rows.length === 0) {
		body.append(el("p", "pv-empty", view.empty || "没有数据"));
		return;
	}
	if (kind === "list") {
		renderListView(body, rows, view);
	} else {
		renderTableView(body, rows, view);
	}
	if (rows.length > PV_MAX_ROWS) {
		body.append(el("p", "pv-more", "共 " + rows.length + " 行，只显示前 " + PV_MAX_ROWS + " 行"));
	}
}
function viewColumns(view, rows) {
	const declared = view.columns || [];
	if (declared.length) {
		// 清单里两种写法都认：`"name"` 或 `{ key, label, badge }`
		return declared.map((c) => typeof c === "string" ? {
			key: c,
			label: c,
			badge: false
		} : {
			key: String(c.key ?? ""),
			label: String(c.label ?? c.key ?? ""),
			badge: !!c.badge
		});
	}
	// 没声明列：按第一行的键现推（最多 8 列），让"随手返回一个数组"也能看
	const first = rows[0];
	if (!first || typeof first !== "object") return [{
		key: null,
		label: "值",
		badge: false
	}];
	return Object.keys(first).slice(0, 8).map((k) => ({
		key: k,
		label: k,
		badge: false
	}));
}
function renderTableView(body, rows, view) {
	const cols = viewColumns(view, rows);
	const wrap = el("div", "table-wrap");
	const table = el("table", "table");
	const thead = el("thead");
	const tr = el("tr");
	for (const c of cols) tr.append(el("th", "", c.label || c.key || ""));
	thead.append(tr);
	table.append(thead);
	const tb = el("tbody");
	for (const row of rows.slice(0, PV_MAX_ROWS)) {
		const t = el("tr");
		for (const c of cols) {
			const raw = c.key === null ? row : row && typeof row === "object" ? row[c.key] : row;
			const cell = el("td");
			const badge = c.badge ? pvBadgeText(raw) : null;
			if (badge) {
				const tone = [
					"ok",
					"warn",
					"err",
					"accent"
				].includes(String(raw)) ? String(raw) : "accent";
				cell.append(el("span", "pill pill-" + tone, badge));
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
function renderListView(body, rows, view) {
	const tk = view.title_key || "";
	const sk = view.subtitle_key || "";
	const mk = view.meta_key || "";
	const list = el("div", "pv-list");
	for (const row of rows.slice(0, PV_MAX_ROWS)) {
		const item = el("div", "pv-item");
		const obj = row && typeof row === "object" ? row : { value: row };
		const titleKey = tk || Object.keys(obj)[0];
		const subKey = sk || Object.keys(obj)[1];
		const metaKey = mk || Object.keys(obj)[2];
		item.append(el("div", "pv-item-title", pvCell(obj[titleKey])));
		if (subKey) item.append(el("div", "pv-item-sub", pvCell(obj[subKey])));
		if (metaKey) item.append(el("div", "pv-item-meta", pvCell(obj[metaKey])));
		list.append(item);
	}
	body.append(list);
}
function renderKvView(body, value, view) {
	let pairs = [];
	if (Array.isArray(value)) {
		pairs = value.map((x) => [x && (x.label || x.key) || "", x && x.value !== undefined ? x.value : x]);
	} else if (value && typeof value === "object") {
		pairs = Object.keys(value).map((k) => [k, value[k]]);
	}
	if (!pairs.length) {
		body.append(el("p", "pv-empty", view.empty || "没有数据"));
		return;
	}
	const dl = el("dl", "kv pv-kv");
	for (const [k, v] of pairs.slice(0, PV_MAX_ROWS)) {
		dl.append(el("dt", "", String(k)));
		dl.append(el("dd", "", pvCell(v)));
	}
	body.append(dl);
}
async function reloadDeclaredViews(ctx) {
	for (const item of ctx.views) await loadDeclaredView(ctx, item.view, item.body);
}
function pvShowImage(box, image) {
	clear(box);
	const src = image && (image.url || image.data_url);
	if (!src) {
		box.classList.add("hidden");
		return;
	}
	const img = el("img", "pv-image-img");
	img.alt = image.alt || "验证码";
	img.src = src;
	// 同源图片带时间戳，避免浏览器缓存旧验证码
	if (image.url) img.src = src + (src.includes("?") ? "&" : "?") + "_=" + Date.now();
	box.append(img);
	box.classList.remove("hidden");
}
async function saveDeclaredConfig(ctx, btn) {
	btn.disabled = true;
	try {
		const values = ctx.form ? ctx.form.collect(ctx.cfg) : Object.assign({}, ctx.cfg);
		// reload:false —— 声明式页的每个动作都把表单值随事件带给插件（evt.body），
		// 所以保存只是为了下次打开时能回填；重载反而会把这页的插件实例换掉（正在跑的轮询会断）。
		const r = await api("/api/plugins/" + encodeURIComponent(ctx.name) + "/config", {
			method: "PUT",
			body: {
				text: JSON.stringify(values, null, 2),
				reload: false
			}
		});
		if (r && r.reloaded === false && !r.skipped) {
			notify("配置已保存，但插件重载失败：" + (r.error || ""), "err");
		} else {
			notify("配置已保存（未重载）", "ok");
		}
		ctx.cfg = values;
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "保存失败", "err");
	} finally {
		btn.disabled = false;
	}
}
/// 跑一个动作，并按插件返回的指令做事（回填 / 出图 / 冷却 / 中间态 / 轮询）。
async function runDeclaredAction(ctx, action, btn, msgBox, imgBox) {
	// 面板禁用系统对话框（pitfalls §100）：确认一律走自绘的 askConfirm。
	if (action.confirm && !await askConfirm(action.confirm, action.label || "继续")) return;
	clear(msgBox);
	const label = btn.textContent;
	btn.disabled = true;
	ctx.pollStop = true;
	try {
		const values = ctx.form ? ctx.form.collect(ctx.cfg) : Object.assign({}, ctx.cfg);
		const body = Object.assign({}, values, { __panel: {
			bag: ctx.bag,
			action: action.id
		} });
		const r = await panelCall(ctx.name, action.handler ?? "", body);
		if (r && r.keep && typeof r.keep === "object") Object.assign(ctx.bag, r.keep);
		if (r && r.values && typeof r.values === "object" && ctx.form) {
			ctx.form.readFrom(Object.assign({}, ctx.cfg, r.values));
		}
		if (r && r.image) pvShowImage(imgBox, r.image);
		if (r && Number(r.cooldown_s) > 0) startCooldown(btn, label, Number(r.cooldown_s));
		if (r && r.ok === false) {
			msgBox.append(el("p", "hint-err", r.error || r.message || "失败"));
			if (r.message && r.error) msgBox.append(el("p", "hint", r.message));
			return;
		}
		notify(r && r.message || "完成", "ok");
		if (r && r.poll) {
			await runDeclaredPoll(ctx, r.poll, msgBox, imgBox);
		}
		await reloadDeclaredViews(ctx);
	} catch (e) {
		msgBox.append(el("p", "hint-err", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "调用失败"));
	} finally {
		if (!btn.dataset.cool) btn.disabled = false;
	}
}
/// 按钮冷却：`cooldown_s` 期间禁用并显示倒计时（发验证码 60 秒这种）。
function startCooldown(btn, label, seconds) {
	const total = Math.min(3600, Math.max(1, Math.round(seconds)));
	let left = total;
	btn.dataset.cool = "1";
	btn.disabled = true;
	btn.textContent = label + "（" + left + "s）";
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
		btn.textContent = label + "（" + left + "s）";
	}, 1e3);
}
/// 有界轮询（扫码登录）：切走视图/再点一次就停。
async function runDeclaredPoll(ctx, poll, msgBox, imgBox) {
	const interval = Math.min(1e4, Math.max(500, Number(poll.interval_ms) || 2e3));
	const timeout = Math.min(3e5, Math.max(2e3, Number(poll.timeout_ms) || 6e4));
	const deadline = Date.now() + timeout;
	ctx.pollStop = false;
	const mine = ++ctx.pollSeq;
	while (!ctx.pollStop && ctx.pollSeq === mine && Date.now() < deadline) {
		await pvSleep(interval);
		if (ctx.pollStop || ctx.pollSeq !== mine) return;
		let r;
		try {
			r = await panelCall(ctx.name, poll.handler, { __panel: {
				bag: ctx.bag,
				action: "poll"
			} });
		} catch (e) {
			msgBox.append(el("p", "hint-err", e instanceof Error ? e.message : "轮询失败"));
			return;
		}
		if (r && r.keep && typeof r.keep === "object") Object.assign(ctx.bag, r.keep);
		if (r && r.image) pvShowImage(imgBox, r.image);
		if (r && r.done === true) {
			notify(r.message || "完成", "ok");
			return;
		}
		if (r && r.ok === false) {
			msgBox.append(el("p", "hint-err", r.error || r.message || "失败"));
			return;
		}
	}
	if (!ctx.pollStop && ctx.pollSeq === mine) {
		msgBox.append(el("p", "hint-warn", "等待超时（" + Math.round(timeout / 1e3) + " 秒）"));
	}
}
function setDrawerTab(name) {
	for (const b of document.querySelectorAll("[data-drawer-tab]")) {
		b.setAttribute("aria-selected", String(b.dataset.drawerTab === name));
	}
	$("drawer-overview").classList.toggle("hidden", name !== "overview");
	$("drawer-source").classList.toggle("hidden", name !== "source");
	$("drawer-config").classList.toggle("hidden", name !== "config");
}
function openDrawer(title, withTabs, wide) {
	$("drawer").classList.remove("hidden");
	$("drawer-panel").classList.toggle("wide", !!wide);
	$("drawer-title").textContent = title;
	$("drawer-tabs").classList.toggle("hidden", !withTabs);
	setDrawerTab("overview");
	const body = $("drawer-overview");
	clear(body);
	body.append(el("div", "skeleton"));
	return body;
}
function closeDrawer() {
	$("drawer").classList.add("hidden");
	// 源码高亮层是一整棵 span 树（70KB 的 JS ≈ 2 万个节点）：抽屉关掉就没用了，
	// 别让它一直挂在隐藏的 DOM 上白白占着节点数。下次打开会重新从磁盘取源码再画。
	const hl = $("src-hl");
	if (hl) clear(hl);
	const ta = $("src-text");
	if (ta) ta.value = "";
	state.drawerPlugin = null;
	state.drawerScript = null;
}
function kvList(pairs) {
	const dl = el("dl", "kv");
	for (const [k, v, mono] of pairs) {
		dl.append(el("dt", "", k));
		dl.append(el("dd", mono ? "mono" : "", v === null || v === undefined || v === "" ? "—" : String(v)));
	}
	return dl;
}
async function showRun(id) {
	const body = openDrawer("运行 #" + id, false, true);
	try {
		const data = await api("/api/runs/" + id);
		const r = data.run;
		clear(body);
		body.append(kvList([
			["来源", pluginLabel(r.plugin)],
			["运行时", r.runtime || "—"],
			["任务", r.task],
			["开始", fmtDateTime(r.started_at)],
			["耗时", humanDur(r.ended_at ? r.ended_at - r.started_at : null)],
			["结果", r.status === "ok" ? "成功" : r.status === "running" ? "运行中" : r.status === "cancelled" ? "已停止（插件被重载或卸载）" : "失败"],
			[
				"错误",
				r.error || "—",
				true
			]
		]));
		body.append(el("h3", "card-label", "本次运行的日志"));
		if (!data.logs || !data.logs.length) {
			body.append(el("p", "muted", "这次运行没有日志。"));
		} else {
			const box = el("div", "console");
			for (const l of data.logs) box.append(logLine(l));
			body.append(box);
		}
	} catch (e) {
		clear(body);
		body.append(el("p", "muted", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "读取失败"));
	}
}
/** 插件界面的地址。
*
*  ⚠ 这里**不再**拼 ?t=：令牌进 URL 会留在浏览器历史、Referer 和代理日志里。
*  现在靠 HttpOnly 会话 cookie —— 浏览器导航会自动带上，新标签页也认。
*  宿主仍然接受 /plugins/* 的 ?t=（给脚本和书签留的后路）。 */
function webuiUrl(name) {
	return "/plugins/" + encodeURIComponent(name) + "/";
}
function openWebui(name) {
	window.open(webuiUrl(name), "_blank", "noopener");
}
/** 打开插件抽屉并直接停在「配置」页签（卡片上的「配置」按钮走这条）。 */
async function showPluginConfig(name) {
	openDrawer("插件 " + name, true);
	await openPluginConfig(name);
}
async function showPlugin(name) {
	state.drawerKind = "plugin";
	state.drawerPlugin = name;
	$("script-bar").classList.add("hidden");
	$("src-save").textContent = "保存并重载";
	const body = openDrawer("插件 " + name, true);
	const p = state.plugins.find((x) => x.name === name);
	const tasks = state.tasks.filter((t) => t.plugin === name);
	try {
		const data = await api("/api/runs?limit=8&plugin=" + encodeURIComponent(name));
		clear(body);
		body.append(kvList([
			["状态", p ? p.lazy ? "按需加载（还没装进内存）" : p.busy ? "运行中" : "空闲" : "—"],
			["任务数", tasks.length],
			["最近运行", (data.runs || []).length + " 条"]
		]));
		// 指标：卡片上只有「N 个任务」，看不出最近一周挂了几次。
		// 拿不到不影响其它操作 —— 统计是附加信息，不是打开抽屉的前提。
		try {
			const s = await api("/api/plugins/" + encodeURIComponent(name) + "/stats");
			const st = s && s.stats || {};
			const win = (w, label) => {
				const x = st[w] || {
					total: 0,
					failed: 0,
					avg_ms: null
				};
				let text = x.total + " 次";
				if (x.failed) text += "（失败 " + x.failed + "）";
				if (x.avg_ms) text += " · 平均 " + x.avg_ms + "ms";
				return [label, text];
			};
			body.append(el("h3", "drawer-sub", "指标"));
			body.append(kvList([
				win("day", "最近 24 小时"),
				win("week", "最近 7 天"),
				win("all", "全部")
			]));
			if (st.last_run) {
				body.append(el("p", "settings-note", "最近一次运行：" + fmtDateTime(st.last_run)));
			}
		} catch (e) {
			body.append(el("p", "settings-note", "指标暂时拿不到：" + (e instanceof Error ? e.message : "")));
		}
		// 操作分组：动作多时按语义分组，避免堆成一排。
		// 九颗按钮原来平铺成两行：看一眼的（打开界面 / 配置 / 编辑源码）、动它的（重载 / 停止 /
		// 重装 / 暂停定时 / 停用）、删它的（删除插件）混在一起，而且两边按钮宽度差得远，
		// 眼睛得一颗颗读才知道哪颗是「只是看看」、哪颗是「删掉它」。
		// 现在按「操作目的」分五行，左边两字标签说明这一行是什么；删除单独一行、上面加分隔线。
		const ops = el("div", "op-groups");
		const opRow = (label, btns, cls) => {
			const row = el("div", "op-row" + (cls ? " " + cls : ""));
			row.append(el("span", "op-row-name", label));
			const box = el("div", "op-row-btns");
			box.append(...btns.filter(Boolean));
			row.append(box);
			return row;
		};
		const mkOp = (label, fn, kind, hint) => {
			const cls = kind === "danger" ? " btn-danger" : kind === "primary" ? " btn-primary" : "";
			const b = el("button", "btn btn-sm" + cls, label);
			b.type = "button";
			// 「暂停定时」和「停用」差在哪、「停止」停的是哪一趟 —— 光看按钮名分不出，
			// 所以各带一句 title（鼠标悬停就有，不占版面）。
			if (hint) b.title = hint;
			b.addEventListener("click", fn);
			return b;
		};
		const hasWebui = state.files.some((f) => f.name === name && f.webui);
		const isOff = state.disabled.includes(name);
		const isHeld = (state.suspended || []).includes(name);
		ops.append(
			// ① 看一眼：不改变它任何状态
			opRow("查看", [
				hasWebui && mkOp("打开界面", () => openWebui(name), "primary"),
				mkOp("配置", () => openPluginConfig(name)),
				mkOp("编辑源码", () => openPluginSource(name))
			]),
			// ② 让它重新跑：按需加载的插件，「重载」就是「加载」—— 文案跟着实际情况走，别让人猜
			opRow("运行", [mkOp(p && p.lazy ? "加载" : "重载", () => act("/api/plugins/" + encodeURIComponent(name) + "/reload", (p && p.lazy ? "已加载 " : "已重载 ") + name)), mkOp("停止", () => act("/api/plugins/" + encodeURIComponent(name) + "/stop", "已停止 " + name), "", "只停掉正在跑的这一次；定时计划不变")]),
			// ③ 计划：重装 = 重新采纳插件这次的 cron 建议（和「重载」的区别就这一条，文案写清楚）；
			//    暂停只停定时，不保证驻留内存（闲着会被空闲卸载收走，用到时自动装回）
			//    —— 和下一行的「停用」不是一回事。
			opRow("计划", [mkOp("重装（采纳计划建议）", async () => {
				if (!await askConfirm("重装 " + name + "？\n会用插件这次的建议覆盖任务计划、预算、提前量；\n运行历史、暂停状态、摘要都保留。", "重装")) return;
				act("/api/plugins/" + encodeURIComponent(name) + "/reinstall", "已重装 " + name);
			}), isHeld ? mkOp("恢复定时", () => act("/api/plugins/" + encodeURIComponent(name) + "/resume", "已恢复定时：" + name)) : mkOp("暂停定时", () => act("/api/plugins/" + encodeURIComponent(name) + "/suspend", "已暂停定时：" + name), "", "只停定时任务，插件本身还在（闲着会被收走，用到时自动装回）")]),
			// ④ 开关：后端一直有 disable/enable，界面只在「已停用」的卡片上给过
			//    「启用」，抽屉里没有出口 —— 想停掉一个插件只能去删它。
			opRow("开关", [isOff ? mkOp("启用", () => act("/api/plugins/" + encodeURIComponent(name) + "/enable", "已启用 " + name)) : mkOp("停用", async () => {
				if (!await askConfirm("停用 " + name + "？会立刻卸载；重启面板后也不再自动加载。\n（源码和它的数据都留着，随时可以再启用。）", "停用")) return;
				act("/api/plugins/" + encodeURIComponent(name) + "/disable", "已停用 " + name);
			}, "", "立刻卸载；重启面板后也不再自动加载（源码和它的数据都留着）")]),
			// ⑤ 危险：只这一颗，隔一条线放最后 —— 别和「重载」这种随手点的挨着
			opRow("危险", [mkOp("删除插件", () => deletePlugin(name), "danger")], "op-row-danger")
		);
		body.append(ops);
		body.append(el("h3", "card-label", "它的任务"));
		if (!tasks.length) {
			body.append(el("p", "muted", "这个插件没有注册定时任务。"));
		} else {
			const list = el("div", "mini");
			for (const t of tasks) {
				const row = el("div", "mini-row");
				const main = el("div", "mini-main");
				const title = el("div", "mini-title");
				title.append(el("span", "", t.name), taskPill(t));
				main.append(title, el("div", "mini-sub", cronLabel(t.cron) + " · 预算 " + humanMs(t.budget_ms)));
				row.append(main, el("div", "mini-right", "跑过 " + t.runs));
				list.append(row);
			}
			body.append(list);
		}
		body.append(el("h3", "card-label", "最近运行"));
		if (!(data.runs || []).length) {
			body.append(el("p", "muted", "还没有运行记录。"));
		} else {
			const list = el("div", "mini");
			for (const r of data.runs) {
				const row = el("div", "mini-row clickable");
				const main = el("div", "mini-main");
				const title = el("div", "mini-title");
				title.append(el("span", "", r.task), runPill(r.status));
				main.append(title);
				if (r.error) main.append(el("div", "mini-sub err-text", r.error));
				row.append(main, el("div", "mini-right", relTime(r.started_at)));
				row.addEventListener("click", () => showRun(r.id));
				list.append(row);
			}
			body.append(list);
		}
	} catch (e) {
		clear(body);
		body.append(el("p", "muted", e instanceof Unauthorized ? "需要令牌" : e instanceof Error ? e.message : "读取失败"));
	}
}

/* ==== app-settings.ts ==== */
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
		{
			value: "sh",
			label: win ? "sh（需要 Git Bash / MSYS2，默认装没有）" : "sh（shell 脚本）"
		},
		{
			value: "node",
			label: "node（js/ts；ts 走 --experimental-strip-types）"
		},
		{
			value: "bun",
			label: "bun（js/ts 原生）"
		},
		{
			value: "python3",
			label: win ? "python（Windows 上一般叫 python，不是 python3）" : "python3"
		},
		{
			value: "php",
			label: "php"
		},
		{
			value: "bin",
			label: win ? "直接执行（.exe，请上传）" : "直接执行（二进制，请上传）"
		},
		{
			value: "@custom",
			label: "自定义命令…"
		}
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
			lastCell.append(pill(s.last_status === "error" ? "pill-err" : "pill-ok", s.last_status === "error" ? "失败" : "成功"));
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
			[
				"删除",
				() => deleteScript(s.name),
				"btn-danger"
			]
		]));
		tr.addEventListener("click", (ev) => {
			if (ev.target instanceof Element && ev.target.closest("button")) return;
			openScript(s.name);
		});
		body.append(tr);
	}
}
async function openScript(name) {
	state.drawerKind = "script";
	state.drawerScript = name;
	const body = openDrawer("脚本 " + name, true);
	setDrawerTab("overview");
	try {
		const d = await api("/api/scripts/" + encodeURIComponent(name));
		clear(body);
		body.append(kvList([
			["任务名", d.task || d.name],
			[
				"文件",
				d.path,
				true
			],
			["运行时", d.runtime || "node"],
			["大小", humanBytes(d.bytes)],
			[
				"计划",
				cronLabel(d.cron) || "手动（只在你点运行时跑）",
				true
			],
			["预算", humanMs(d.budget_ms)],
			["下次运行", d.cron && d.enabled ? fmtDateTime(d.next_at) : "—"],
			["状态", d.cron ? d.enabled ? "定时中" : "已暂停" : "手动"]
		]));
		body.append(el("p", "settings-note", "脚本是一次外部进程（runtime 见上）：面板只保管、定时、收 stdout/stderr 和退出码，没有 host-api。stdout 进日志 info，stderr 标 error，都带这次 run；退出码非 0 = 失败。"));
		const ops = el("div", "actions");
		const mk = (label, fn, danger) => {
			const b = el("button", "btn btn-sm" + (danger ? " btn-danger" : ""), label);
			b.type = "button";
			b.addEventListener("click", fn);
			return b;
		};
		ops.append(mk("编辑源码", () => openScriptSource(name)), mk("立即运行", () => runScript(name)), mk("删除", () => deleteScript(name), true));
		body.append(ops);
	} catch (e) {
		clear(body);
		body.append(el("p", "muted", e instanceof Unauthorized ? "需要令牌" : e.message || "读取失败"));
	}
}
async function openScriptSource(name) {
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
			opts.unshift({
				value: drawerScriptRuntime,
				label: "自定义: " + drawerScriptRuntime
			});
		}
		makeDropdown($("script-runtime-box"), opts, drawerScriptRuntime, (v) => {
			drawerScriptRuntime = v;
		});
		// 和插件源码共用同一个 #src-text：高亮层必须走 setValue，否则它不会重画
		// （直接赋值 value 时，行号与高亮还停在上一个插件的内容上）
		const lang = {
			js: "js",
			mjs: "js",
			cjs: "js",
			ts: "js",
			mts: "js",
			cts: "js",
			py: "python",
			sh: "bash",
			bash: "bash",
			php: "php"
		}[(name.split(".").pop() || "").toLowerCase()] || "js";
		const hl = window.PanelHL ? window.PanelHL.attach($("src-text"), { lang }) : null;
		$("src-save").disabled = false;
		$("src-text").disabled = false;
		if (d.binary) {
			// 二进制：编辑器里显示不了也不该显示（乱码无意义）—— 给一句「重新上传替换」
			if (hl) hl.setValue("");
			$("src-text").value = "";
			$("src-text").disabled = true;
			$("src-save").disabled = true;
			$("script-cron").value = d.cron || "";
			$("script-budget").value = String(Math.round((d.budget_ms || defaultBudgetMs()) / 1e3));
			$("script-enabled").checked = !!d.enabled;
			$("src-meta").textContent = d.path + " · " + humanBytes(d.bytes) + " · 二进制文件";
			srcError("这是二进制文件，不能在编辑器里改文本 —— 重新上传同名文件替换（cron / 运行时照常可改）");
			return;
		}
		if (hl) hl.setValue(d.source);
		else $("src-text").value = d.source;
		$("script-title").value = d.title || "";
		$("script-cron").value = d.cron || "";
		$("script-budget").value = String(Math.round((d.budget_ms || defaultBudgetMs()) / 1e3));
		$("script-enabled").checked = !!d.enabled;
		$("src-meta").textContent = d.path + " · " + humanBytes(d.bytes);
	} catch (e) {
		srcError(e instanceof Unauthorized ? "需要令牌" : e.message || "读取失败");
	}
}
async function saveScriptSource() {
	const name = state.drawerScript;
	if (!name) return;
	const btn = $("src-save");
	btn.disabled = true;
	const seconds = Number($("script-budget").value || 0);
	try {
		const d = await api("/api/scripts/" + encodeURIComponent(name), {
			method: "PUT",
			body: {
				source: $("src-text").value,
				runtime: drawerScriptRuntime,
				title: $("script-title").value.trim(),
				cron: $("script-cron").value.trim(),
				budget_ms: Math.max(1, Math.round(seconds)) * 1e3,
				enabled: $("script-enabled").checked
			}
		});
		$("src-error").classList.add("hidden");
		$("src-meta").textContent = "已保存 · " + humanBytes(d.bytes);
		notify("已保存 " + name);
		await loadScripts();
		renderScripts();
	} catch (e) {
		srcError(e instanceof Unauthorized ? "需要令牌" : e.message || "保存失败");
	} finally {
		btn.disabled = false;
	}
}
async function runScript(name) {
	try {
		const d = await api("/api/scripts/" + encodeURIComponent(name) + "/run", { method: "POST" });
		notify("已触发 " + name + "（run #" + d.run_id + "）", "ok");
		await loadScripts();
		renderScripts();
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "运行失败", "err");
	}
}
async function deleteScript(name) {
	const ok = await askConfirm("删除脚本「" + name + "」？文件会移到数据目录的 trash（还能找回）。", "删除");
	if (!ok) return;
	try {
		await api("/api/scripts/" + encodeURIComponent(name), { method: "DELETE" });
		notify("已删除 " + name);
		closeDrawer();
		await loadScripts();
		renderScripts();
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "删除失败", "err");
	}
}
// 名字里的扩展名 → 运行时推断（与面板 infer_runtime 同一张表）。
function inferScriptRuntime(name) {
	const ext = (name.split(".").pop() || "").toLowerCase();
	if ([
		"js",
		"mjs",
		"cjs",
		"ts",
		"mts",
		"cts"
	].includes(ext)) return "node";
	if (ext === "py") return "python3";
	if (ext === "sh" || ext === "bash") return "sh";
	if (ext === "php") return "php";
	return null;
}
let newScriptTouched = false;
let newScriptDropdownPicker = null;
function openNewScript() {
	$("new-script").classList.remove("hidden");
	$("new-script-hint").classList.add("hidden");
	$("new-script-name").value = "";
	newScriptRuntime = defaultScriptRuntime();
	newScriptTouched = false;
	$("new-script-custom").classList.add("hidden");
	$("new-script-custom").value = "";
	$("new-script-task-title").value = "";
	$("new-script-cron").value = "";
	newScriptDropdownPicker = (rt) => {
		makeDropdown($("new-script-runtime-box"), scriptRuntimes(), rt, (v) => {
			newScriptRuntime = v;
			newScriptTouched = true;
			$("new-script-custom").classList.toggle("hidden", v !== "@custom");
		});
	};
	newScriptDropdownPicker(newScriptRuntime);
	// 名字带了扩展名、用户又没手动选过运行时 → 自动跟着扩展名走（避免 .py 配 sh）
	$("new-script-name").addEventListener("input", syncRuntimeWithName);
	setTimeout(() => $("new-script-name").focus(), 30);
}
function syncRuntimeWithName() {
	if (newScriptTouched) return;
	const name = $("new-script-name").value.trim();
	const inferred = inferScriptRuntime(name);
	if (inferred && inferred !== newScriptRuntime) {
		newScriptRuntime = inferred;
		if (newScriptDropdownPicker) newScriptDropdownPicker(inferred);
		$("new-script-custom").classList.add("hidden");
	}
}
async function createScript() {
	const name = $("new-script-name").value.trim();
	const hint = $("new-script-hint");
	const showHint = (m) => {
		hint.textContent = m;
		hint.className = "hint hint-err";
	};
	if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.includes("..")) {
		showHint("名字只允许字母、数字、- _ .，且不能含 ..");
		return;
	}
	let runtime = newScriptRuntime;
	if (runtime === "@custom") {
		runtime = $("new-script-custom").value.trim();
		if (!runtime) {
			showHint("自定义命令不能为空（例：php；文件路径会拼在最后）");
			return;
		}
	}
	const btn = $("new-script-ok");
	btn.disabled = true;
	try {
		await api("/api/scripts", {
			method: "POST",
			body: {
				name,
				runtime,
				title: $("new-script-task-title").value.trim(),
				cron: $("new-script-cron").value.trim()
			}
		});
		$("new-script").classList.add("hidden");
		notify("已创建 " + name);
		await loadScripts();
		renderScripts();
		await openScript(name);
		await openScriptSource(name);
	} catch (e) {
		showHint(e instanceof Unauthorized ? "需要令牌" : e.message || "创建失败");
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
async function openPluginSource(name) {
	state.drawerKind = "plugin";
	state.drawerPlugin = name;
	$("script-bar").classList.add("hidden");
	$("src-save").textContent = "保存并重载";
	setDrawerTab("source");
	const ta = $("src-text");
	ta.value = "";
	$("src-error").classList.add("hidden");
	$("src-meta").textContent = "读取中…";
	try {
		const d = await api("/api/plugins/" + encodeURIComponent(name) + "/source");
		// 高亮 + 行号：textarea 管编辑，下面的 pre 管上色，滚动同步。
		const hl = window.PanelHL ? window.PanelHL.attach(ta, { lang: "js" }) : null;
		if (hl) hl.setValue(d.source);
		else ta.value = d.source;
		$("src-meta").textContent = d.path + " · " + humanBytes(d.bytes) + (d.has_backup ? " · 有上一版备份" : "");
		const goto = $("src-goto");
		if (goto) goto.value = "";
		srcPosRefresh();
	} catch (e) {
		srcError(e instanceof Unauthorized ? "需要令牌" : e.message || "读取失败");
	}
}
/// 光标在第几行：用 indexOf 数换行，不做 slice+split —— 52 万字符的文件每敲一键
/// 都 split 一次会分配一万多个小字符串。
function srcCaretLine(ta) {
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
	const ta = $("src-text");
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
	const ta = $("src-text");
	const box = $("src-goto");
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
	ta.scrollTop = Math.round(pos / Math.max(1, ta.value.length) * span);
	const lineH = parseFloat(getComputedStyle(ta).lineHeight) || 20;
	ta.scrollTop = Math.max(0, ta.scrollTop - Math.round(ta.clientHeight / 2) + lineH);
	srcPosRefresh();
}
function srcError(msg) {
	const box = $("src-error");
	box.textContent = msg;
	box.classList.remove("hidden");
}
/// 保存：后端会「写盘 → 重载」，失败则回滚文件并把旧版本装回去。
async function savePluginSource() {
	const name = state.drawerPlugin;
	if (!name) return;
	const btn = $("src-save");
	btn.disabled = true;
	try {
		const d = await api("/api/plugins/" + encodeURIComponent(name) + "/source", {
			method: "PUT",
			body: { source: $("src-text").value }
		});
		$("src-error").classList.add("hidden");
		// 只更新元信息，不把编辑器里的内容读回来覆盖 —— 用户刚写完的东西不该被抢走，
		// 而且「保存 → 重新读取」这两个异步动作叠在一起会把随后出现的错误提示吞掉。
		$("src-meta").textContent = "已保存并重载 · " + humanBytes(d.bytes);
		notify("已保存并重载 " + name + "（" + humanBytes(d.bytes) + "）", "ok");
		await refresh();
	} catch (e) {
		srcError(e instanceof Unauthorized ? "需要令牌" : e.message || "保存失败");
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
async function deletePlugin(name) {
	let info = null;
	try {
		info = await api("/api/plugins/" + encodeURIComponent(name) + "/data");
	} catch (e) {
		// 拿不到数据清单不该挡住卸载：退化成一句普通确认
		if (!await askConfirm("删除插件「" + name + "」？文件会移到数据目录的 trash（还能找回），它注册的任务一起消失。", "删除")) return;
		return doDeletePlugin(name, true);
	}
	const d = info && info.data || {};
	const choice = await askUninstall(name, d);
	if (!choice) return;
	await doDeletePlugin(name, choice.keepData);
}
/** 摊开「会删掉 / 它的数据」，返回 `{keepData}` 或 null（取消）。 */
function askUninstall(name, data) {
	$("uninstall-title").textContent = "卸载「" + name + "」";
	$("uninstall-lead").textContent = "插件代码会移进数据目录的 trash（还能恢复），它注册的任务会一起消失。";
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
	const keepBox = $("uninstall-keep");
	keepBox.checked = true;
	const hint = $("uninstall-keep-hint");
	const sync = () => {
		hint.textContent = keepBox.checked ? "保留：下次装回来还是原来的账号和配置。" : "不保留：配置目录、状态记录、它建的表都会删掉，找不回来。";
		hint.className = "hint" + (keepBox.checked ? "" : " hint-err");
	};
	sync();
	keepBox.onchange = sync;
	// 没有数据时这个开关没意义，禁用比留着让人困惑好
	keepBox.disabled = !has;
	const ok = $("uninstall-ok");
	ok.textContent = has ? "卸载" : "卸载";
	$("uninstall").classList.remove("hidden");
	return new Promise((resolve) => {
		const done = (v) => {
			$("uninstall").classList.add("hidden");
			ok.removeEventListener("click", onOk);
			$("uninstall").querySelectorAll("[data-close]").forEach((b) => b.removeEventListener("click", onCancel));
			document.removeEventListener("keydown", onKey);
			resolve(v);
		};
		const onOk = () => done({ keepData: keepBox.checked });
		const onCancel = () => done(null);
		const onKey = (ev) => {
			if (ev.key === "Escape") {
				ev.preventDefault();
				done(null);
			} else if (ev.key === "Enter" && !(ev.target instanceof HTMLInputElement)) {
				ev.preventDefault();
				onOk();
			}
		};
		ok.addEventListener("click", onOk);
		$("uninstall").querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", onCancel));
		document.addEventListener("keydown", onKey);
		ok.focus();
	});
}
async function doDeletePlugin(name, keepData) {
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
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "删除失败", "err");
	}
}
function openNewPlugin() {
	$("new-plugin").classList.remove("hidden");
	$("new-plugin-hint").classList.add("hidden");
	$("new-plugin-name").value = "";
	setTimeout(() => $("new-plugin-name").focus(), 30);
}
async function createPlugin() {
	const name = $("new-plugin-name").value.trim();
	const hint = $("new-plugin-hint");
	const showHint = (m) => {
		hint.textContent = m;
		hint.className = "hint hint-err";
	};
	if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.includes("..")) {
		showHint("名字只允许字母、数字、- _ .，且不能含 ..");
		return;
	}
	const btn = $("new-plugin-ok");
	btn.disabled = true;
	try {
		await api("/api/plugins", {
			method: "POST",
			body: { name }
		});
		$("new-plugin").classList.add("hidden");
		notify("已创建 " + name);
		await refresh();
		showPlugin(name);
		openPluginSource(name);
	} catch (e) {
		showHint(e instanceof Unauthorized ? "需要令牌" : e.message || "创建失败");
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
function panelConfirm(opts) {
	const o = opts || {};
	const wrap = el("div", "modal ui-confirm");
	wrap.setAttribute("role", "dialog");
	wrap.setAttribute("aria-modal", "true");
	const back = el("div", "modal-backdrop");
	const card = el("div", "modal-card");
	card.append(el("h2", "", o.title || "确认"));
	if (o.text) card.append(el("p", "muted", o.text));
	const acts = el("div", "actions");
	const cancel = el("button", "btn", o.cancelLabel || "取消");
	cancel.type = "button";
	const ok = el("button", "btn " + (o.danger ? "btn-danger" : "btn-primary"), o.okLabel || "确定");
	ok.type = "button";
	acts.append(cancel, ok);
	card.append(acts);
	wrap.append(back, card);
	document.body.append(wrap);
	return new Promise((resolve) => {
		const done = (v) => {
			document.removeEventListener("keydown", onKey);
			wrap.remove();
			resolve(v);
		};
		const onKey = (ev) => {
			if (ev.key === "Escape") {
				ev.preventDefault();
				done(false);
			} else if (ev.key === "Enter") {
				ev.preventDefault();
				done(true);
			}
		};
		cancel.addEventListener("click", () => done(false));
		ok.addEventListener("click", () => done(true));
		back.addEventListener("click", () => done(false));
		document.addEventListener("keydown", onKey);
		ok.focus();
	});
}
/// 装完之后**不自动启用**：多一步让人看清"装了什么"，装坏了也不至于当场换脸。
async function installUiPack(file) {
	const status = $("ui-status");
	if (status) status.textContent = "正在上传…";
	try {
		const buf = await file.arrayBuffer();
		const resp = await fetch("/api/ui/install", {
			method: "POST",
			headers: Object.assign({
				"x-panel": "1",
				"content-type": "application/octet-stream"
			}, state.token ? { "x-panel-token": state.token } : {}),
			body: buf
		});
		const text = await resp.text().catch(() => "");
		if (!resp.ok) throw new Error(text.trim() || "HTTP " + resp.status);
		const d = JSON.parse(text);
		if (status) status.textContent = "已装上 " + d.version + "（还没启用）";
		toast("界面包 " + d.version + " 已装上，点这一行的「启用」生效");
		await loadUiPack();
	} catch (e) {
		if (status) status.textContent = "装不上：" + e.message;
		toast("界面包装不上：" + e.message, true);
	}
}
async function activateUiPack(version) {
	try {
		const d = await api("/api/ui/activate", {
			method: "POST",
			body: { version },
			write: true
		});
		state.ui = d.current || state.ui;
		toast("已启用界面包 " + version + "，刷新页面即见");
		await loadUiPack();
	} catch (e) {
		toast("启用失败：" + e.message, true);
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
			text: "有 " + dep.length + " 个插件声明了界面共用件版本（" + dep.map((p) => p.name).join("、") + "）。回到内置后它们可能按 min_ui 停用。",
			okLabel: "仍然回到内置"
		});
		if (!ok) return;
	}
	try {
		const d = await api("/api/ui/reset", {
			method: "POST",
			body: {},
			write: true
		});
		state.ui = d.current || { source: "builtin" };
		toast("已回到内置界面");
		await loadUiPack();
	} catch (e) {
		toast("重置失败：" + e.message, true);
	}
}
/// 问一次面板仓：有没有给**当前面板版本**的界面包（6 小时缓存，服务端管）。
/// 失败不吵：断网/被墙/没有包都只是「这次不知道」。
async function checkUiPackUpdate(force) {
	try {
		state.uiLatest = await api("/api/ui/check" + (force ? "?force=1" : ""));
	} catch (e) {
		state.uiLatest = {
			available: false,
			error: e.message || "查不到"
		};
	}
	// 两处都要重画：设置页那一块，以及**顶栏 pill**（它可能正是靠这条才冒头的）。
	// 只画一块的话，结论回来了但入口一直不出现。
	renderUiPack();
	renderUpdate();
}
/// 一键应用：下载 → 校验（sha256 由安装接口对内联 url 的 https 通道兜着）→ 装 → 启用。
async function applyUiPackUpdate() {
	const u = state.uiLatest || {};
	if (!u.available || !u.url) return;
	const ok = await panelConfirm({
		title: "应用界面包 " + u.version + "？",
		text: "只换前端资源，不动二进制、不重启。装完会立刻启用，刷新页面即见。",
		okLabel: "应用"
	});
	if (!ok) return;
	const status = $("ui-status");
	if (status) status.textContent = "正在下载 " + u.version + "…";
	try {
		const d = await api("/api/ui/install", {
			method: "POST",
			body: { url: u.url },
			write: true
		});
		await api("/api/ui/activate", {
			method: "POST",
			body: { version: d.version },
			write: true
		});
		if (status) status.textContent = "已启用 " + d.version + "，刷新页面即见";
		toast("界面包 " + d.version + " 已启用，刷新页面即见");
		state.uiLoaded = false;
		await loadUiPack();
	} catch (e) {
		if (status) status.textContent = "应用失败：" + e.message;
		toast("应用失败：" + e.message, true);
	}
}
async function loadUiPack() {
	try {
		const d = await api("/api/ui");
		state.ui = d && d.current || state.ui || { source: "builtin" };
		state.uiInstalled = d && d.installed || [];
		state.uiLoaded = true;
		if ($("ui-status")) $("ui-status").textContent = "";
		// 换过包之后顶栏 pill 的判据也变了（`state.ui.version` 参与比较），一起重画。
		renderUpdate();
	} catch (e) {
		// 失败**不置位** loaded：下一次进设置页会重试（10 秒节流见 renderSettings）
		if ($("ui-status")) $("ui-status").textContent = "查不到界面包：" + e.message;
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
		note.textContent = cur.source === "pack" ? "给面板 " + (cur.panel || "?") + " · " + (cur.files || 0) + " 个文件" : "编在二进制里，跟着面板版本走";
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
		label.append(el("span", "cfg-unit", it.error ? "（这个包装不上：" + it.error + "）" : (it.panel ? " 给面板 " + it.panel : "") + (it.files ? " · " + it.files + " 个文件" : "")));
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
const SETTINGS_TABS = [
	"general",
	"config",
	"security",
	"notify",
	"data"
];
function setSettingsTab(name) {
	if (!SETTINGS_TABS.includes(name)) name = "general";
	state.settingsTab = name;
	for (const b of document.querySelectorAll("[data-tab]")) {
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
const CFG_GROUPS = [
	{
		title: "服务",
		note: "改了端口要重启；下面两个开关保存即生效",
		fields: [
			{
				path: "server.bind",
				label: "监听地址",
				kind: "text",
				placeholder: "127.0.0.1:3030",
				help: "host:port。没有令牌时只准绑回环地址；要对局域网开放，得先设令牌再写 0.0.0.0:3030。",
				restart: true
			},
			{
				path: "server.trust_xff",
				label: "信任 X-Forwarded-For",
				kind: "bool",
				help: "放在反向代理后面才打开。开了以后 HTTP 错误日志记真实客户端 IP；默认关——这个头谁都能伪造，信了等于让攻击者往日志里写假 IP。"
			},
			{
				path: "server.allow_any_host",
				label: "接受任意 Host",
				kind: "bool",
				help: "只给「同机反代 + 没设令牌」的场景用（等同 PANEL_ALLOW_ANY_HOST=1）。平时别开，那会放开 DNS rebinding 防护。"
			}
		]
	},
	{
		title: "网络",
		note: "出站代理：插件拉 GitHub 那些要走它",
		fields: [
			{
				path: "net.proxy",
				label: "出站代理（HTTP）",
				kind: "text",
				placeholder: "http://127.0.0.1:7890",
				help: "留空 = 直连。填 http:// 或 https:// 的正向代理（socks 没编进来）。保存即生效，插件的 host.fetch 和面板自己的检查更新都走它。"
			},
			{
				path: "net.prefix",
				label: "前缀代理（GitHub 镜像）",
				kind: "text",
				placeholder: "https://gh-proxy.com/",
				help: "不是正向代理：把 URL 拼在前缀后面，只对下面那些站点生效。国内拉 GitHub 直连常是 4 秒超时，填这类镜像就能通（如 https://gh-proxy.com/）。留空 = 关。"
			},
			{
				path: "net.prefix_hosts",
				label: "前缀代理适用站点",
				kind: "text",
				placeholder: "github.com, api.github.com, raw.githubusercontent.com",
				help: "逗号分隔；留空 = 默认那组 GitHub 域名（github.com / api.github.com / raw.、objects.、codeload.、gist.）。写 .github.com 可覆盖所有子域。"
			}
		]
	},
	{
		title: "运行",
		note: "",
		fields: [
			{
				path: "run.tz",
				label: "调度时区",
				kind: "text",
				placeholder: "Asia/Shanghai",
				help: "cron 按这个时区解释，默认北京时间（Asia/Shanghai）。填 IANA 名称，如 UTC / America/New_York；留空 = 默认。改了要重启面板生效 —— 插件与脚本子进程也按它算本地时间。"
			},
			{
				path: "run.budget_ms",
				label: "单次运行预算",
				kind: "seconds",
				help: "默认 300 秒（允许 1 秒–上限）。单条任务在「任务 → ⋯ → 计划 → 单次预算」里单独改，改完不会被插件重载冲掉。"
			},
			{
				path: "run.budget_max_ms",
				label: "单次运行上限",
				kind: "seconds",
				max: 43200,
				placeholder: "5400",
				help: "默认 5400 秒（90 分钟），可调到 12 小时。这是**所有任务的天花板**：插件建议的预算超过它会被夹住（日志里有 warn）。账号要跑很久的任务（看视频那类节奏等待）把它调大 —— 上限太小，插件只能把间隔压紧来赶时间。"
			},
			{
				path: "run.queue_max",
				label: "排队上限",
				kind: "int",
				unit: "条 / 插件",
				min: 1,
				placeholder: "32",
				help: "插件忙的时候，后来的运行默认排队（不再 409）。排到这么多才拒绝。"
			},
			{
				path: "run.queue_wait_ms",
				label: "单条最长排队",
				kind: "seconds",
				max: 86400,
				placeholder: "14400",
				help: "默认 14400 秒（4 小时）。等这么久还没轮到就丢掉，并记一条 warn —— 静默丢才是真事故。" + " 8 个号 × 20 分钟要 140 分钟，所以默认给 4 小时；号再多就往上调。"
			}
		]
	},
	{
		title: "插件运行时",
		note: "改了下一次运行生效（任务与界面请求都是新起的进程）",
		// 顶部状态区：有 node 或 bun 时只如实显示用的是哪个；都没有才给三颗按钮。
		extra: "runtime-status",
		fields: [{
			path: "plugins.runtime",
			label: "运行时",
			kind: "select",
			// 选项由 /api/runtime/probe 现填（见 renderRuntimeFields）：这里只标「该用下拉」，
			// 值域是 node / bun / __custom__。
			options: [],
			placeholder: "node",
			help: "node / bun = 用机器上装的那个；面板不再自带引擎（llrt 已于 2026-12-07 下线）。最低版本 node 20.6 / bun 1.1，低了不拦、只标注。其它名字按 node 语法跑，不兼容的后果自负。"
		}, {
			path: "plugins.runtime_bin",
			label: "运行时路径",
			kind: "path",
			placeholder: "留空 = 自动找",
			help: "这一个是**当前运行时**的路径（选别的运行时不用改它）。留空按 PATH → /opt/homebrew/bin → /usr/local/bin → ~/.volta/bin → ~/.bun/bin 找；面板由 launchd / systemd 拉起时 PATH 很小，找不到就点「选择…」挑。"
		}]
	},
	{
		title: "日志",
		note: "清理每小时跑一次（整点之外的固定分钟），改了下轮生效",
		fields: [
			{
				path: "log.keep",
				label: "日志保留",
				kind: "int",
				unit: "条",
				min: 100,
				placeholder: "20000",
				help: "上限。默认 2 万条；面板日志、插件日志、脚本日志各算一条，HTTP 错误日志也在里面。"
			},
			{
				path: "log.keep_low",
				label: "日志回落到",
				kind: "int",
				unit: "条",
				min: 100,
				placeholder: "10000",
				help: "到上限就一次裁到这个数（默认上限的一半）。腾出的空间够攒很久，不会每轮删一条、写一条。"
			},
			{
				path: "log.http_per_min",
				label: "HTTP 错误日志上限",
				kind: "int",
				unit: "条 / 分钟",
				min: 0,
				placeholder: "0",
				help: "0 = 不限。有人扫端口时这些行是证据也是噪音：设一个数，前 N 条照记、超出的丢弃。"
			}
		]
	},
	{
		title: "数据",
		note: "",
		fields: [{
			path: "runs.keep",
			label: "运行记录保留",
			kind: "int",
			unit: "条",
			min: 100,
			placeholder: "20000",
			help: "默认 2 万条。按天算：一天跑 500 次能存 40 天。"
		}, {
			path: "plugins.max_bytes",
			label: "单个插件源码上限",
			kind: "mb",
			unit: "MB",
			min: 1,
			placeholder: "8",
			help: "默认 8 MB（允许 64 KB–64 MB）。装插件时超过就直接拒绝，不截断。"
		}]
	}
];
/// 从 JSON 里按 `a.b` 取（没有就 undefined）。
function cfgGet(obj, path) {
	return path.split(".").reduce((o, k) => o && typeof o === "object" ? o[k] : undefined, obj);
}
/// 按 `a.b` 写；`value === undefined` 表示删掉这个键（表单清空 = 回到默认）。
function cfgSet(obj, path, value) {
	const keys = path.split(".");
	let cur = obj;
	for (const k of keys.slice(0, -1)) {
		if (!cur[k] || typeof cur[k] !== "object") {
			if (value === undefined) return;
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
		return JSON.parse($("config-editor").value || "{}");
	} catch (e) {
		configError("现有 config.json 不是合法 JSON，先修好它：" + e.message);
		return null;
	}
}
let RUNTIME_PROBE = {
	data: null,
	loading: false,
	error: ""
};
/// 「运行时」下拉选「自定义…」时表单里的标记（只是界面状态，不写进 config.json）。
const RUNTIME_CUSTOM = "__custom__";
/// 候选里不含自定义写法时，服务端返回的空列表要让用户至少看到这几项。
const RUNTIME_FALLBACK = ["node", "bun"];
/// 拉一次探测结果。设置页渲染前调 —— 30 秒缓存，连拉几次也只起一轮子进程。
async function loadRuntimeProbe() {
	if (RUNTIME_PROBE.loading) return;
	RUNTIME_PROBE.loading = true;
	try {
		const d = await api("/api/runtime/probe");
		RUNTIME_PROBE = {
			data: d.data || null,
			loading: false,
			error: ""
		};
	} catch (e) {
		RUNTIME_PROBE = {
			data: null,
			loading: false,
			error: e instanceof Unauthorized ? "需要令牌" : e.message || "探测失败"
		};
	}
}
/// 门槛去掉尾部 .0：`20.6.0` → `20.6`、`1.1.0` → `1.1`。
function shortVer(v) {
	return String(v || "").replace(/(\.0)+$/, "");
}
/// 版本行那一句：`node v24.16.0 ✓ 满足 ≥ 20.6` / `node v18.0.0 ⚠ 需要 ≥ 20.6` / `未找到`。
/// 返回 { text, cls }：cls 只决定颜色（ok / warn / dim）。
function runtimeVerdictLine(rt, bin) {
	if (!rt) {
		if (RUNTIME_PROBE.loading) return {
			text: "正在探测…",
			cls: "dim"
		};
		if (RUNTIME_PROBE.error) return {
			text: "探测失败：" + RUNTIME_PROBE.error,
			cls: "warn"
		};
		if (bin) return {
			text: "（" + bin + "）还没探测过",
			cls: "dim"
		};
		return {
			text: "未找到",
			cls: "warn"
		};
	}
	if (!rt.found) return {
		text: "未找到 · " + (rt.bin || rt.name) + (rt.note ? "（" + rt.note + "）" : ""),
		cls: "warn"
	};
	const head = rt.name + " " + (rt.version ? "v" + rt.version : "（版本未知）");
	// 门槛由后端算，界面只负责排版。
	const min = shortVer(rt.min);
	if (rt.ok) return {
		text: head + " ✓ 满足" + (min ? " ≥ " + min : ""),
		cls: "ok"
	};
	if (min) return {
		text: head + " ⚠ 需要 ≥ " + min,
		cls: "warn"
	};
	return {
		text: head + " · " + (rt.note || "不可用"),
		cls: "warn"
	};
}
/// 按路径去探测结果里找对应的一条：留空 = 自动找，按当前选中的运行时给结论。
function runtimeByBin(bin) {
	const list = RUNTIME_PROBE.data && RUNTIME_PROBE.data.runtimes || [];
	const v = String(bin || "").trim();
	if (!v) {
		const want = currentRuntimeName();
		return list.find((r) => r.name === want) || null;
	}
	// 服务端探的是解析后的路径，用户手里可能是当前目录里的名字：按**规范化之后**再比一次。
	const norm = (x) => String(x || "").replace(/\\/g, "/").replace(/\/(\.\/)+/g, "/").replace(/\/+$/, "");
	return list.find((r) => r.bin === v || norm(r.bin) === norm(v)) || null;
}
/// 表单里当前选的是哪个运行时（读下拉的隐藏 input；读不到就退到 config.json / 默认 node）。
function currentRuntimeName() {
	const node = document.querySelector("[data-cfg=\"plugins.runtime\"]");
	const v = node && node.value;
	if (v && v !== RUNTIME_CUSTOM) return v;
	const obj = configObject();
	const cfg = obj && cfgGet(obj, "plugins.runtime");
	return typeof cfg === "string" && cfg.trim() ? cfg.trim().toLowerCase() : "node";
}
/// 重画「运行时」下拉 + 「运行时路径」下面的版本行。幂等：表单渲染 / 探测回来 / 路径改完都调它。
/// 每个运行时各自的路径（会话内记着）：切到 bun 填 bun 的，切回 node 恢复 node 的。
/// 为什么需要：`plugins.runtime_bin` 在配置里是**一个**值（就是当前运行时的路径），
/// 不记的话切运行时会把上一个运行时的路径当成新的用 —— 拿 node 去跑 bun（2026-12-05）。
const RUNTIME_PATH_MEMO = Object.create(null);
function renderRuntimeFields() {
	const selBox = document.querySelector("[data-runtime-select]");
	const verdict = document.querySelector("[data-runtime-verdict]");
	const pathInput = document.querySelector("[data-cfg=\"plugins.runtime_bin\"]");
	const list = RUNTIME_PROBE.data && RUNTIME_PROBE.data.runtimes || [];
	if (selBox) {
		const obj = configObject();
		const cfgVal = obj ? cfgGet(obj, "plugins.runtime") : undefined;
		// 当前值优先取**表单里的隐藏 input**：用户刚选完还没保存时它才是最新的。
		// 只看配置的旧值会让「选完立刻重画回旧值」—— 界面表现就是「选择也无效」。
		const rpPick = document.querySelector("input[data-cfg=\"plugins.runtime\"]");
		const rawCur = rpPick && rpPick.value && rpPick.value.trim() || typeof cfgVal === "string" && cfgVal.trim() || "node";
		let cur = String(rawCur).toLowerCase();
		const customPath = pathInput && pathInput.value.trim() || RUNTIME_PROBE.data && RUNTIME_PROBE.data.configured_bin || "";
		// 配置里写了候选之外的名字（例如 deno）：当自定义显示，别把用户写的东西吃掉。
		if (!RUNTIME_FALLBACK.includes(cur)) cur = RUNTIME_CUSTOM;
		const opts = list.map((r) => {
			return {
				value: r.name,
				label: r.name,
				detail: r.found ? "v" + (r.version || "?") : "未找到",
				// 第二行给真实路径：面板由 launchd/systemd 拉起时 PATH 很小，
				// 「它到底找的是哪个 node」是排查第一步。
				sub: r.bin && r.bin !== r.name ? r.bin : "",
				// 未找到的置灰：选了也跑不起来。仍然列出来，是为了让用户看见「面板找过它、没找到」。
				disabled: !r.found
			};
		});
		// 当前值不在选项里（探测还没回来 / 手写了一个名字）：也要当成一项。
		// 否则 makeDropdown 的 `|| opts[0]` 会回落到第一项，触发器显示的就不是用户选的那个。
		if (cur !== RUNTIME_CUSTOM && !opts.some((o) => o.value === cur)) {
			opts.unshift({
				value: cur,
				label: cur,
				detail: RUNTIME_PROBE.loading ? "探测中…" : RUNTIME_PROBE.error ? "探测失败" : ""
			});
		}
		if (!opts.length) {
			// 探测没回来时至少留一个 node，否则下拉是空的、点开什么都没有
			opts.push({
				value: "node",
				label: "node",
				detail: RUNTIME_PROBE.loading ? "探测中…" : RUNTIME_PROBE.error || ""
			});
		}
		opts.push({
			value: RUNTIME_CUSTOM,
			label: "自定义…",
			detail: cur === RUNTIME_CUSTOM ? "" : "",
			sub: cur === RUNTIME_CUSTOM ? customPath : ""
		});
		// 下拉没有 <input>：用渲染时插进来的隐藏 input 存值，collectConfigForm 照常按 data-cfg 读。
		makeDropdown(selBox, opts, cur, (v) => {
			const input = document.querySelector("[data-cfg=\"plugins.runtime\"]");
			if (input) {
				input.value = v;
				input.dataset.custom = v === RUNTIME_CUSTOM ? "1" : "";
			}
			// 路径框跟着运行时走：先把它当前的内容记到旧运行时的账上，再换成新运行时的。
			if (pathInput) {
				const prev = String(cur === RUNTIME_CUSTOM ? RUNTIME_CUSTOM : cur);
				RUNTIME_PATH_MEMO[prev] = pathInput.value.trim();
				const want = RUNTIME_PATH_MEMO[v] !== undefined ? RUNTIME_PATH_MEMO[v] : (list.find((r) => r.name === v) || {}).bin || "";
				pathInput.value = v === RUNTIME_CUSTOM ? "" : want;
				pathInput.placeholder = "留空 = 自动找";
			}
			// 选「自定义…」时把光标送到路径框：下一步就是挑/填路径
			if (v === RUNTIME_CUSTOM && pathInput) pathInput.focus();
			renderRuntimeFields();
		});
	}
	if (pathInput) {
		const curName = currentRuntimeName();
		pathInput.placeholder = "留空 = 自动找";
		if (pathInput.value.trim()) RUNTIME_PATH_MEMO[curName] = pathInput.value.trim();
	}
	if (verdict) {
		const bin = pathInput ? pathInput.value.trim() : "";
		const line = runtimeVerdictLine(runtimeByBin(bin), bin);
		verdict.textContent = line.text;
		verdict.className = "cfg-verdict " + line.cls;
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
async function openPathPicker(startPath) {
	const wrap = el("div", "modal ui-confirm");
	wrap.setAttribute("role", "dialog");
	wrap.setAttribute("aria-modal", "true");
	const back = el("div", "modal-backdrop");
	const card = el("div", "modal-card wide");
	card.append(el("h2", "", "选择运行时"));
	card.append(el("p", "muted", "点目录进去，点文件选中（只有可执行的会标 ✓）。上面的地址栏可以直接粘路径。" + "选中的是**绝对路径**：面板起子进程时直接用它。"));
	const rootsBox = el("div", "fs-roots");
	const crumbs = el("div", "fs-crumbs");
	const upBtn = el("button", "btn btn-sm", "上一级");
	upBtn.type = "button";
	const hiddenCb = document.createElement("input");
	hiddenCb.type = "checkbox";
	const hiddenLbl = el("label", "cfg-inline fs-hidden");
	hiddenLbl.append(hiddenCb, el("span", "", "显示隐藏文件"));
	// 地址栏：目录树是**打通**的 —— 想从 / 一路点进去、或者直接粘一个绝对路径都行，
	// chip 只是快捷方式，不是可选范围（用户 2026-12-05：「不要完全预设」）。
	const addr = document.createElement("input");
	addr.type = "text";
	addr.className = "input fs-addr";
	addr.placeholder = "绝对路径，回车跳过去（例如 /usr/local/bin）";
	addr.setAttribute("spellcheck", "false");
	const head = el("div", "fs-head");
	head.append(upBtn, crumbs, hiddenLbl);
	const listBox = el("div", "fs-list");
	listBox.setAttribute("role", "listbox");
	const picked = el("div", "fs-picked");
	const acts = el("div", "actions");
	const cancel = el("button", "btn", "取消");
	cancel.type = "button";
	const ok = el("button", "btn btn-primary", "选定此文件");
	ok.type = "button";
	ok.disabled = true;
	acts.append(cancel, ok);
	card.append(rootsBox, addr, head, listBox, picked, acts);
	wrap.append(back, card);
	document.body.append(wrap);
	const st = {
		path: "",
		parent: null,
		root: "",
		file: ""
	};
	FS_PICK = st;
	const close = (v) => {
		FS_PICK = null;
		wrap.remove();
		resolvePick(v || null);
	};
	let resolvePick = (v) => {
		void v;
	};
	const done = new Promise((r) => {
		resolvePick = r;
	});
	cancel.addEventListener("click", () => close(null));
	back.addEventListener("click", () => close(null));
	ok.addEventListener("click", () => {
		if (!st.file) return;
		close(st.file);
	});
	const onKey = (ev) => {
		if (ev.key === "Escape") {
			ev.preventDefault();
			close(null);
		}
	};
	document.addEventListener("keydown", onKey);
	done.then(() => document.removeEventListener("keydown", onKey));
	function setCrumbs(p, rootLabel) {
		clear(crumbs);
		if (!p) return;
		// 面包屑：从起点（快捷入口 / 盘符）到当前目录，逐段可点。Windows 的 `D:\` 与 Unix 的 `/` 都按
		// 分隔符拆；拆出来拼回去必须是**原路径的前缀**（用 PathBuf 拼过的字符串，不自己加斜杠）。
		const sep = p.includes("\\") ? "\\" : "/";
		const rootBase = rootLabel || (sep === "/" ? "/" : /^[A-Za-z]:/.test(p) ? p.slice(0, 3) : p);
		let acc = rootBase;
		const rest = p.slice(rootBase.length).split(sep).filter(Boolean);
		const addCrumb = (label, target, isLast) => {
			const b = el("button", "crumb" + (isLast ? " crumb-here" : ""), label);
			b.type = "button";
			if (!isLast) b.addEventListener("click", () => load(target, rootBase));
			else b.setAttribute("aria-current", "true");
			crumbs.append(b);
		};
		addCrumb(rootBase === "/" ? "/" : rootBase.replace(/\\$/, ""), rootBase, rest.length === 0);
		for (let i = 0; i < rest.length; i++) {
			acc = acc.endsWith(sep) ? acc + rest[i] : acc + sep + rest[i];
			crumbs.append(el("span", "crumb-sep", sep));
			addCrumb(rest[i], acc, i === rest.length - 1);
		}
	}
	async function load(target, rootBase) {
		listBox.textContent = "";
		listBox.append(el("p", "settings-note", "读取中…"));
		const qs = "?path=" + encodeURIComponent(target || "") + (hiddenCb.checked ? "&hidden=1" : "");
		let d;
		try {
			d = await api("/api/fs/list" + qs);
		} catch (e) {
			listBox.textContent = "";
			listBox.append(el("p", "settings-note err-text", (e instanceof Unauthorized ? "需要令牌" : e.message || "读不了这个目录") + "（可以点「上一级」退回去）"));
			return;
		}
		// 错误响应也走 ok:false 之外的普通 JSON：服务端返回 400 时 api() 已经抛了，
		// 所以能走到这里的都是成功。
		const l = d.list || {};
		st.path = l.path || "";
		addr.value = st.path;
		st.parent = l.parent || null;
		st.root = rootBase || st.path;
		setCrumbs(st.path, st.root);
		upBtn.disabled = !st.parent;
		clear(listBox);
		const entries = l.entries || [];
		// 文件按「能不能执行」排在后面：用户要选的是解释器，混在一堆普通文件里很难找。
		const rows = entries.slice().sort((a, b) => {
			const ra = a.kind === "dir" ? 0 : a.exec ? 1 : 2;
			const rb = b.kind === "dir" ? 0 : b.exec ? 1 : 2;
			return ra - rb;
		});
		if (!rows.length) listBox.append(el("p", "settings-note", "空目录"));
		for (const it of rows) {
			const row = el("button", "fs-row" + (it.kind === "dir" ? " fs-dir" : "") + (it.exec ? " fs-exec" : ""));
			row.type = "button";
			row.dataset.name = it.name;
			row.dataset.kind = it.kind;
			row.append(el("span", "fs-kind", it.kind === "dir" ? "目录" : it.exec ? "可执行" : "文件"));
			row.append(el("span", "fs-name", it.name));
			row.append(el("span", "fs-size", it.kind === "dir" ? "" : humanBytes(it.size || 0)));
			row.addEventListener("click", () => {
				if (it.kind === "dir") {
					load(it.path, st.root);
					return;
				}
				st.file = it.path;
				for (const other of listBox.querySelectorAll(".fs-row")) other.setAttribute("aria-selected", String(other === row));
				row.setAttribute("aria-selected", "true");
				picked.textContent = "已选：" + it.path + (it.exec ? "" : "（不可执行 —— 选它多半跑不起来）");
				picked.className = "fs-picked" + (it.exec ? "" : " warn");
				ok.disabled = false;
			});
			row.addEventListener("dblclick", () => {
				if (it.kind === "dir") load(it.path, st.root);
			});
			listBox.append(row);
		}
	}
	upBtn.addEventListener("click", () => st.parent && load(st.parent, st.root));
	// 地址栏回车：跳过去。目录/文件都认（文件会退到父目录并选中它）。
	addr.addEventListener("keydown", (ev) => {
		if (ev.key !== "Enter") return;
		ev.preventDefault();
		jumpTo(addr.value.trim());
	});
	hiddenCb.addEventListener("change", () => load(st.path, st.root));
	// 快捷入口：只给存在的（服务端已经筛过）。点击 = 以它为根重新开始。
	try {
		const r = await api("/api/fs/roots");
		const roots = r && r.roots || [];
		for (const it of roots) {
			const chip = el("button", "chip", it.label);
			chip.type = "button";
			chip.dataset.path = it.path;
			chip.addEventListener("click", () => load(it.path, it.path));
			rootsBox.append(chip);
		}
	} catch (e) {
		rootsBox.append(el("span", "settings-note", "快捷入口读不到（" + (e.message || e) + "）"));
	}
	// 起点 / 地址栏跳转都走这里：传进来可能是目录也可能是文件。
	// 先按目录试；不是目录就退到父目录并顺手选中它。空则从平台默认目录开始。
	async function jumpAuto(target) {
		const want = String(target || "").trim();
		await load(want, "");
		if (want && listBox.querySelector(".err-text")) {
			const sep = want.includes("\\") ? "\\" : "/";
			const idx = want.lastIndexOf(sep);
			const dir = idx > 0 ? want.slice(0, idx) : idx === 0 ? sep : "";
			await load(dir, "");
			const base = idx >= 0 ? want.slice(idx + 1) : want;
			const hit = [...listBox.querySelectorAll(".fs-row")].find((r) => r.dataset.name === base);
			if (hit) hit.click();
		}
	}
	const jumpTo = (p) => jumpAuto(p || "");
	const start = String(startPath || "").trim();
	await jumpAuto(start);
	ok.focus();
	return done;
}
/// 「运行时路径」的「选择…」：弹出文件浏览器，选定后回填并刷新版本行。
async function chooseRuntimePath() {
	const input = document.querySelector("[data-cfg=\"plugins.runtime_bin\"]");
	if (!input) return;
	const picked = await openPathPicker(input.value);
	if (!picked) return;
	input.value = picked;
	await runtimePathChanged();
	notify("已选 " + picked);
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
function renderRuntimeStatus() {
	const box = $("runtime-status");
	if (!box) return;
	clear(box);
	const d = RUNTIME_PROBE.data || {};
	const list = d.runtimes || [];
	const node = list.find((r) => r.name === "node") || null;
	const bun = list.find((r) => r.name === "bun") || null;
	const using = d.using || "";
	const degraded = d.degraded_from || "";
	if (d.any_available) {
		const who = using === "bun" ? bun : node;
		const ver = who && who.version ? " v" + who.version : "";
		const line = el("p", "cfg-unit", "");
		if (degraded) {
			line.textContent = "node 未找到，正在用 bun" + ver;
		} else {
			line.textContent = (using || "node") + ver + " ✓" + (who && who.managed ? "（面板托管）" : "");
		}
		box.append(line);
		// 托管那份给个删除入口（删掉就回到用户自己那份）。
		const managed = list.filter((r) => r.managed);
		for (const m of managed) {
			const row = el("div", "cfg-inline");
			row.append(el("span", "cfg-unit", "面板托管的 " + m.name + " " + (m.managed_version || "")));
			const del = el("button", "btn btn-sm", "删除");
			del.type = "button";
			del.addEventListener("click", () => {
				void removeRuntime(m.name, del);
			});
			row.append(del);
			box.append(row);
		}
		return;
	}
	// 都没有：给三颗按钮，和首次弹窗同一套动作。
	box.append(el("p", "cfg-verdict warn", "这台机器上没有 node / bun —— 插件跑不起来。"));
	const acts = el("div", "cfg-inline");
	const b1 = el("button", "btn btn-sm", "我已经装了，只是没找到");
	b1.type = "button";
	b1.addEventListener("click", () => {
		// 不弹系统 prompt：页面里本来就有输入框（#rt-path），聚焦它让用户粘路径。
		const input = $("rt-path");
		if (input) {
			input.focus();
			toast("把 which node 的输出粘到下面这个框里，再点「验证并保存」");
		}
	});
	const b2 = el("button", "btn btn-sm", "我自己去装");
	b2.type = "button";
	b2.addEventListener("click", () => {
		const os = state.os || "";
		const cmd = os === "macos" ? "brew install node" : os === "windows" ? "winget install OpenJS.NodeJS.LTS" : "curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt install -y nodejs";
		void navigator.clipboard?.writeText(cmd);
		toast("已复制安装命令：" + cmd);
	});
	const b3 = el("button", "btn btn-sm btn-primary", "帮我装 node");
	b3.type = "button";
	b3.addEventListener("click", () => {
		void installRuntime("node", b3);
	});
	acts.append(b1, b2, b3);
	box.append(acts);
}
/** 删掉面板托管的那份运行时。 */
async function removeRuntime(kind, btn) {
	if (!await askConfirm("删掉面板托管的 " + kind + "？删完就回到系统里那份（没有就又是未找到）。", "删除")) return;
	btn.disabled = true;
	try {
		await api("/api/runtime/remove", {
			method: "POST",
			body: { kind },
			write: true
		});
		toast("已删除");
		await loadRuntimeProbe();
		await refresh();
	} catch (e) {
		toast("删除失败：" + (e.message || String(e)), true);
	} finally {
		btn.disabled = false;
	}
}
function renderConfigForm() {
	const box = $("cfg-form");
	if (!box) return;
	const obj = configObject();
	// 重画前先关掉挂 body 上的下拉菜单：宿主节点马上要被清掉，留着的下拉就成孤儿。
	closeOpenDropdown();
	box.textContent = "";
	if (!obj) return;
	for (const g of CFG_GROUPS) {
		const sec = el("section", "cfg-group");
		const head = el("div", "cfg-group-head");
		head.append(el("h3", "cfg-group-title", g.title));
		if (g.note) head.append(el("span", "cfg-group-note", g.note));
		sec.append(head);
		// 卡片级的附加区（目前只有「插件运行时」用）：状态行 + 三颗按钮。
		if (g.extra === "runtime-status") {
			const box = el("div", "runtime-status");
			box.id = "runtime-status";
			sec.append(box);
		}
		for (const f of g.fields) {
			const row = el("div", "cfg-row");
			row.dataset.path = f.path;
			const label = el("label", "cfg-label", f.label);
			if (f.restart) label.append(pill("pill-warn", "重启生效"));
			row.append(label);
			const cur = cfgGet(obj, f.path);
			if (f.kind === "select") {
				// 自绘下拉（和任务页筛选同一套）：选项文案 `node v24.16.0`、行尾灰字是版本号。
				// 值照常落在一个 hidden input 的 data-cfg 上，collectConfigForm 不用分叉。
				const wrap = el("div", "cfg-inline cfg-select");
				const hidden = el("input", "hidden");
				hidden.type = "hidden";
				hidden.dataset.cfg = f.path;
				const sel = el("div", "dropdown");
				sel.id = "cfg-" + f.path.replace(/\./g, "-") + "-sel";
				if (f.path === "plugins.runtime") sel.dataset.runtimeSelect = "1";
				// 初始值先按配置写进去；真实选项等探测结果回来由 renderRuntimeFields 重建。
				hidden.value = typeof cur === "string" && cur.trim() ? cur.trim() : "";
				wrap.append(hidden, sel);
				row.append(wrap);
			} else if (f.kind === "path") {
				// 路径：输入框 + 「选择…」（弹文件浏览器）。手打也行，但不用记绝对路径。
				const wrap = el("div", "cfg-inline cfg-path");
				const inp = el("input", "input");
				inp.type = "text";
				inp.value = typeof cur === "string" ? cur : "";
				inp.placeholder = f.placeholder || "";
				inp.dataset.cfg = f.path;
				inp.dataset.kind = "path";
				const pick = el("button", "btn btn-sm", "选择…");
				pick.type = "button";
				pick.dataset.pick = f.path;
				pick.addEventListener("click", () => chooseRuntimePath());
				inp.addEventListener("change", () => runtimePathChanged());
				wrap.append(inp, pick);
				row.append(wrap);
				// 探测结论单独一行（在说明文字上面）：`node v24.16.0 ✓ 满足 ≥ 20.6`
				const verdict = el("div", "cfg-verdict dim", "正在探测…");
				verdict.dataset.runtimeVerdict = "1";
				row.append(verdict);
			} else if (f.kind === "bool") {
				const wrap = el("div", "cfg-inline");
				const cb = document.createElement("input");
				cb.type = "checkbox";
				cb.id = "cfg-" + f.path.replace(/\./g, "-");
				cb.checked = cur === true;
				cb.dataset.cfg = f.path;
				const txt = el("span", "cfg-unit", cur === true ? "开" : "关");
				cb.addEventListener("change", () => {
					txt.textContent = cb.checked ? "开" : "关";
				});
				label.setAttribute("for", cb.id);
				wrap.append(cb, txt);
				row.append(wrap);
			} else if (f.kind === "seconds") {
				const wrap = el("div", "cfg-inline");
				const inp = el("input", "input");
				inp.type = "number";
				inp.min = "1";
				inp.max = String(f.max === undefined ? 5400 : f.max);
				inp.step = "1";
				inp.value = typeof cur === "number" ? String(Math.round(cur / 1e3)) : "";
				inp.placeholder = f.placeholder || "300";
				inp.dataset.cfg = f.path;
				inp.dataset.kind = "seconds";
				wrap.append(inp, el("span", "cfg-unit", "秒"));
				row.append(wrap);
			} else if (f.kind === "int" || f.kind === "mb") {
				const wrap = el("div", "cfg-inline");
				const inp = el("input", "input");
				inp.type = "number";
				inp.min = String(f.min === undefined ? 0 : f.min);
				inp.step = "1";
				if (f.kind === "mb") {
					inp.value = typeof cur === "number" ? String(Math.round(cur / (1024 * 1024))) : "";
				} else {
					inp.value = typeof cur === "number" ? String(cur) : "";
				}
				inp.placeholder = f.placeholder || "";
				inp.dataset.cfg = f.path;
				inp.dataset.kind = f.kind;
				wrap.append(inp, el("span", "cfg-unit", f.unit || ""));
				row.append(wrap);
			} else {
				const inp = el("input", "input");
				inp.type = "text";
				inp.value = typeof cur === "string" ? cur : "";
				inp.placeholder = f.placeholder || "";
				inp.dataset.cfg = f.path;
				row.append(inp);
			}
			if (f.help) row.append(el("div", "cfg-help", f.help));
			sec.append(row);
		}
		box.append(sec);
	}
	const chip = $("cfg-form-chip");
	if (chip) chip.textContent = "热生效";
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
			const node = document.querySelector("[data-cfg=\"" + f.path + "\"]");
			if (!node) continue;
			if (f.kind === "bool") {
				cfgSet(obj, f.path, node.checked ? true : undefined);
			} else if (f.kind === "seconds") {
				const secs = Number(node.value);
				cfgSet(obj, f.path, Number.isFinite(secs) && secs > 0 ? Math.round(secs * 1e3) : undefined);
			} else if (f.kind === "int") {
				const n = Number(node.value);
				cfgSet(obj, f.path, Number.isFinite(n) && node.value !== "" ? Math.round(n) : undefined);
			} else if (f.kind === "mb") {
				const n = Number(node.value);
				cfgSet(obj, f.path, Number.isFinite(n) && n > 0 ? Math.round(n * 1024 * 1024) : undefined);
			} else {
				const v = String(node.value || "").trim();
				// 「运行时」选了「自定义…」：config.json 里存的就是路径（runtime_bin 那一格），
				// 这里不写 runtime —— 自定义解释器不是一个「已知运行时名」，写进去只会让 runtime_for 认不出来。
				if (f.kind === "select" && v === RUNTIME_CUSTOM) {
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
	const btn = $("cfg-form-save");
	btn.disabled = true;
	try {
		const obj = collectConfigForm();
		if (!obj) return;
		const text = JSON.stringify(obj, null, 2) + "\n";
		const d = await api("/api/config", {
			method: "PUT",
			body: { text }
		});
		$("cfg-form-error").classList.add("hidden");
		notify("设置已保存（" + humanBytes(d.bytes) + "）", "ok");
		await loadConfigEditor();
	} catch (e) {
		const box = $("cfg-form-error");
		box.textContent = e instanceof Unauthorized ? "需要令牌" : e.message || "保存失败";
		box.classList.remove("hidden");
	} finally {
		btn.disabled = false;
	}
}
async function loadConfigEditor() {
	const ta = $("config-editor");
	try {
		const d = await api("/api/config");
		state.config = d;
		$("config-chip").textContent = (d.exists ? humanBytes(d.bytes) : "缺文件") + " / 上限 " + humanBytes(d.max_bytes);
		$("config-meta").textContent = d.path + (d.text_truncated ? " · 只显示前 20 万字符" : "");
		// 编辑器里放磁盘原文：保留用户的键顺序和缩进，别拿 pretty 版本覆盖人家。
		ta.value = d.exists ? d.text || "" : "{\n  \n}\n";
		$("config-error").classList.add("hidden");
		renderConfigForm();
		renderSettings();
	} catch (e) {
		configError(e instanceof Unauthorized ? "需要令牌" : e.message || "读取配置失败");
	}
}
function configError(msg) {
	const box = $("config-error");
	box.textContent = msg;
	box.classList.remove("hidden");
}
async function saveConfig() {
	const btn = $("config-save");
	btn.disabled = true;
	try {
		const d = await api("/api/config", {
			method: "PUT",
			body: { text: $("config-editor").value }
		});
		$("config-error").classList.add("hidden");
		notify("配置已保存，插件即刻生效（" + humanBytes(d.bytes) + "）", "ok");
		await loadConfigEditor();
	} catch (e) {
		configError(e instanceof Unauthorized ? "需要令牌" : e.message || "保存失败");
	} finally {
		btn.disabled = false;
	}
}
function formatConfig() {
	const ta = $("config-editor");
	try {
		ta.value = JSON.stringify(JSON.parse(ta.value), null, 2) + "\n";
		$("config-error").classList.add("hidden");
		toast("已格式化");
	} catch (e) {
		configError("JSON 解析失败：" + e.message);
	}
}
/** 引擎试跑：把源码 POST 给面板，在一次性上下文里跑。 */
async function runTest() {
	const code = $("test-code").value;
	const budget = Number($("test-budget").value) || 2e3;
	const out = $("test-out");
	const meta = $("test-meta");
	clear(out);
	meta.textContent = "跑着…";
	$("test-run").disabled = true;
	try {
		const r = await api("/api/test/js", {
			method: "POST",
			body: {
				code,
				budget_ms: budget
			}
		});
		for (const line of r.lines || []) out.append(el("div", "test-line", line));
		if (r.error) out.append(el("div", "test-err", r.error));
		if (!(r.lines || []).length && !r.error) out.append(el("div", "muted", "（没有输出）"));
		meta.textContent = (r.ok ? "ok" : "出错") + " · " + r.ms + "ms · 预算 " + r.budget_ms + "ms";
	} catch (e) {
		out.append(el("div", "test-err", e.message || "试跑失败"));
		meta.textContent = "失败";
	} finally {
		$("test-run").disabled = false;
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
	const box = el("div", "setup-box");
	box.append(el("h3", "", "修改口令"));
	box.append(el("p", "settings-note", "要旧口令、再给新口令。改完之后其它设备上的会话会立刻失效，这个浏览器会拿到一张新的。"));
	const row = el("div", "actions setup-row");
	const mk = (ph, ac) => {
		const i = el("input", "setup-input");
		i.type = "password";
		i.placeholder = ph;
		i.autocomplete = ac;
		return i;
	};
	const oldInp = mk("当前口令", "current-password");
	oldInp.id = "token-old";
	const newInp = mk("新口令（至少 8 个字符）", "new-password");
	newInp.id = "token-new";
	const again = mk("再输一遍新口令", "new-password");
	again.id = "token-confirm";
	row.append(oldInp, newInp, again);
	const ok = el("button", "btn btn-primary btn-sm", "修改口令");
	ok.type = "button";
	ok.id = "token-change";
	row.append(ok);
	box.append(row);
	const out = el("div", "setup-out");
	box.append(out);
	const submit = async () => {
		clear(out);
		const oldV = oldInp.value;
		const newV = newInp.value;
		if (!oldV) return out.append(el("p", "hint-err", "先填当前口令"));
		if (newV !== again.value) return out.append(el("p", "hint-err", "两次输入的新口令不一样"));
		if (newV.trim().length < 8) return out.append(el("p", "hint-err", "新口令至少 8 个字符"));
		ok.disabled = true;
		try {
			await api("/api/auth/token", {
				method: "POST",
				body: {
					old: oldV,
					new: newV
				}
			});
			oldInp.value = newInp.value = again.value = "";
			out.append(el("p", "settings-note", "口令已换，已经生效、不用重启；其它设备的会话已经失效。"));
			notify("口令已更换");
		} catch (e) {
			if (e instanceof Unauthorized) {
				out.append(el("p", "hint-err", "当前口令不对，什么都没改。"));
			} else {
				out.append(el("p", "hint-err", e.message || "修改失败"));
			}
		} finally {
			ok.disabled = false;
		}
	};
	ok.addEventListener("click", submit);
	for (const i of [
		oldInp,
		newInp,
		again
	]) {
		i.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") submit();
		});
	}
	return box;
}
function setupBox() {
	const box = el("div", "setup-box");
	box.append(el("h3", "", "这个面板还没有令牌"));
	box.append(el("p", "settings-note", "没有令牌时只允许绑回环、只接受回环 Host 头（挡 DNS rebinding）。要给局域网用，先设一个令牌。"));
	// 主路径是「自己设一个」：随机生成的令牌没人记得住，一旦没抄下来就得删 auth.json 重来。
	// 所以输入框直接摆在外面，随机生成退成次要选项（口令由使用者自己设置）。
	const row = el("div", "actions setup-row");
	const inp = el("input", "setup-input");
	inp.type = "password";
	inp.placeholder = "自己设一个（至少 8 个字符）";
	inp.autocomplete = "new-password";
	const ok = el("button", "btn btn-primary btn-sm", "就用这个");
	ok.type = "button";
	const gen = el("button", "btn btn-sm", "随机生成一个");
	gen.type = "button";
	row.append(inp, ok, gen);
	box.append(row);
	box.append(el("p", "settings-note", "建议 12 位以上、别用你在别处用过的。面板只存哈希（PBKDF2），明文不落盘 —— 所以忘了就只能删 auth.json 重来。"));
	const out = el("div", "setup-out");
	box.append(out);
	const submit = async (body) => {
		clear(out);
		try {
			const r = await api("/api/setup", {
				method: "POST",
				body
			});
			if (r.token) {
				out.append(el("p", "settings-note", "这是面板生成的令牌，只显示这一次，请先抄下来："));
				const code = el("code", "setup-token", r.token);
				out.append(code);
				const copy = el("button", "btn btn-sm", "复制");
				copy.type = "button";
				copy.addEventListener("click", async () => {
					try {
						await navigator.clipboard.writeText(r.token);
						toast("已复制");
					} catch {
						toast("复制失败，手动选一下吧");
					}
				});
				out.append(copy);
			} else {
				out.append(el("p", "settings-note", "令牌已写入 auth.json（明文没有落盘）。"));
			}
			// **立即生效**：服务端换掉了内存里的凭据并给这个浏览器发了会话票，不用重启。
			out.append(el("p", "settings-note", "**已经生效**：别的设备下次打开会要求输入令牌；这个浏览器已经登录（30 天会话票）。"));
			state.auth = true;
		} catch (e) {
			out.append(el("p", "hint-err", e.message || "设置失败"));
		}
	};
	const useTyped = () => {
		const v = inp.value.trim();
		if (v.length < 8) {
			toast("至少 8 个字符");
			inp.focus();
			return;
		}
		submit({ token: v });
	};
	ok.addEventListener("click", useTyped);
	inp.addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			useTyped();
		}
	});
	gen.addEventListener("click", () => submit({ generate: true }));
	return box;
}
// ---------------------------------------------------------------- 通知渠道
const NOTIFY_STATE = {
	pending: [],
	failed: [],
	ok: []
};
/** 拉一次渠道 + 发件箱，重画这一页。 */
// 每种渠道要填哪些字段。界面上只显示相关的，避免「12 种渠道一屏 20 个框」。
/* ---------- 通知工作台：渠道 = 怎么发，推送 = 什么时候发给谁 ---------- */
const NOTIFY_KINDS = {
	webhook: "webhook（通用 JSON）",
	wecom: "企业微信机器人",
	dingtalk: "钉钉（可加签）",
	feishu: "飞书（可加签）",
	slack: "Slack",
	discord: "Discord",
	telegram: "Telegram Bot",
	bark: "Bark（iOS 推送）",
	ntfy: "ntfy",
	gotify: "Gotify",
	serverchan: "Server酱",
	custom: "自定义（预设之外）",
	smtp: "SMTP 邮件"
};
// 每种类型在「连接」组里显示哪些字段
const KIND_FIELDS = {
	webhook: ["url", "headers"],
	wecom: ["url"],
	dingtalk: ["url", "secret"],
	feishu: ["url", "secret"],
	slack: ["url"],
	discord: ["url"],
	telegram: [
		"url",
		"secret",
		"chat_id"
	],
	bark: ["url", "secret"],
	ntfy: ["url", "topic"],
	gotify: [
		"url",
		"secret",
		"priority"
	],
	serverchan: ["secret"],
	custom: [
		"url",
		"method",
		"content_type",
		"headers",
		"template"
	],
	smtp: [
		"host",
		"port",
		"tls",
		"user",
		"pass",
		"from",
		"to"
	]
};
const KIND_HINT = {
	serverchan: "SendKey 在 Server酱 后台取（SCT 开头）。地址留空 = 官方 sctapi.ftqq.com。",
	wecom: "这条 URL 里的 key= 那段就是凭据 —— 换 token 就是换这一段。",
	slack: "Slack incoming webhook 的整条 URL 就是凭据。",
	discord: "Discord webhook 的整条 URL 就是凭据。",
	dingtalk: "URL 里带 access_token；加签机器人再填 secret（SEC 开头）。",
	feishu: "URL 里带 hook id；开了签名校验再填 secret。",
	telegram: "secret 填 bot token（123456:ABC…），chat_id 填会话 id。",
	bark: "secret 填设备 key；地址留空 = api.day.app。",
	gotify: "secret 填 app token，地址填服务器根地址。",
	custom: "预设之外用它：自己写 method / 编码 / 模板，变量 {{title}} {{body}} {{level}} {{plugin}} {{task}}。"
};
const NOTIFY = {
	seg: "routes",
	route: null,
	channel: null,
	draft: null,
	data: null,
	json: false
};
function splitList(text) {
	const out = [];
	for (const part of String(text || "").split(",")) {
		const v = part.trim();
		if (v && out.indexOf(v) < 0) out.push(v);
	}
	return out;
}
function notifyKindLabel(k) {
	return NOTIFY_KINDS[k] || k;
}
// URL 里的凭据打码：key / token / access_token / sign 的值换成 ***，其余照旧（方便核对域名）。
// 表格和预览都走它 —— 截图发出去不该带着别人的 SendKey。
function notifyMask(u) {
	if (!u) return "";
	return String(u).replace(/([?&](?:key|token|access_token|sign|secret|sendkey|device_key)=)[^&]*/gi, "$1***");
}
function notifyEventLabel(e) {
	const m = {
		task_ok: "任务成功",
		task_fail: "任务失败",
		circuit: "熔断",
		plugin: "插件喊话",
		system: "面板"
	};
	return m[e] || e;
}
function notifyRouteSummary(r) {
	let when;
	if (r.at && r.at.cron) {
		when = "定时 " + r.at.cron;
	} else if (r.events && r.events.length) {
		when = r.events.map(notifyEventLabel).join(" / ");
	} else {
		when = "全部事件";
	}
	return when + " → " + (r.channel_name || r.channel);
}
function notifyChannelTarget(c) {
	if (c.kind === "smtp") {
		return ((c.to || []).join(", ") + " @ " + (c.host || "") + ":" + (c.port || "")).trim();
	}
	if (c.kind === "telegram") return "chat " + (c.chat_id || "?");
	if (c.kind === "serverchan") return c.has_secret ? "SendKey ***" : "（没填 SendKey）";
	if (c.kind === "ntfy") return (notifyMask(c.url || "") + "/" + (c.topic || "")).replace(/\/+$/, "");
	return notifyMask(c.url || "") || "（没填地址）";
}
async function renderNotifyTab() {
	const errBox = $("notify-error");
	const list = $("notify-rows");
	if (!list) return;
	let d;
	try {
		d = await api("/api/notify");
	} catch (e) {
		clear(list);
		list.append(el("div", "nrow-sub", e.message || "读不到通知配置"));
		return;
	}
	NOTIFY.data = d;
	errBox.classList.toggle("hidden", d.ok !== false);
	errBox.textContent = d.ok === false ? "配置有问题：" + d.error : "";
	$("notify-counts").textContent = "待发 " + d.counts.pending + " · 成功 " + d.counts.ok + " · 放弃 " + d.counts.failed;
	const routes = d.routes || [];
	const chans = d.channels || [];
	if (NOTIFY.seg === "routes") {
		if (!routes.some((r) => r.id === NOTIFY.route)) NOTIFY.route = routes.length ? routes[0].id : null;
	} else if (!chans.some((c) => c.id === NOTIFY.channel)) {
		NOTIFY.channel = chans.length ? chans[0].id : null;
	}
	renderNotifySide();
	renderNotifyMain();
	renderNotifyOutbox();
}
function renderNotifySide() {
	const d = NOTIFY.data;
	if (!d) return;
	const list = $("notify-rows");
	clear(list);
	for (const btn of document.querySelectorAll("#notify-seg .seg-item")) {
		btn.setAttribute("aria-pressed", btn.dataset.seg === NOTIFY.seg ? "true" : "false");
	}
	const addBtn = $("notify-add");
	addBtn.textContent = NOTIFY.seg === "routes" ? "+ 新建推送" : "+ 添加渠道";
	// 「全局」不需要列表，也不需要新建按钮：左栏只留段控，别撑一个空盒子
	const isSettings = NOTIFY.seg === "settings";
	addBtn.classList.toggle("hidden", isSettings);
	list.classList.toggle("hidden", isSettings);
	const foot = document.querySelector(".notify-side-foot");
	if (foot) foot.classList.toggle("hidden", isSettings);
	if (NOTIFY.seg === "routes") {
		for (const r of d.routes || []) {
			const row = el("button", "nrow");
			row.type = "button";
			if (r.id === NOTIFY.route) row.classList.add("is-on");
			if (!r.enabled || !r.channel_enabled) row.classList.add("is-off");
			if (!r.channel_ok) row.classList.add("is-bad");
			const name = el("span", "nrow-name");
			name.append(el("span", "nrow-dot"));
			name.append(document.createTextNode(r.name || r.id));
			row.append(name);
			row.append(el("div", "nrow-sub", notifyRouteSummary(r)));
			row.addEventListener("click", () => {
				NOTIFY.route = r.id;
				renderNotifySide();
				renderNotifyMain();
			});
			list.append(row);
		}
	} else {
		for (const c of d.channels || []) {
			const row = el("button", "nrow");
			row.type = "button";
			if (c.id === NOTIFY.channel) row.classList.add("is-on");
			if (!c.enabled) row.classList.add("is-off");
			const name = el("span", "nrow-name");
			name.append(el("span", "nrow-dot"));
			name.append(document.createTextNode(c.name || c.id));
			row.append(name);
			row.append(el("div", "nrow-sub", notifyKindLabel(c.kind) + " · " + notifyChannelTarget(c)));
			row.addEventListener("click", () => {
				NOTIFY.channel = c.id;
				renderNotifySide();
				renderNotifyMain();
			});
			list.append(row);
		}
	}
}
// 小工具：一行「标签 + 控件 +（可选）提示」
function notifyLine(label, node, hint, wide) {
	const line = el("div", "chan-line" + (wide ? " wide" : ""));
	line.append(el("span", "chan-label", label));
	line.append(node);
	if (hint) line.append(el("span", "chan-hint", hint));
	return line;
}
function notifyMultiSelect(initial, emptyText) {
	const input = el("input");
	input.type = "hidden";
	input.value = (initial || []).join(",");
	let other = null;
	const wrap = el("div", "ms");
	const control = el("button", "ms-control");
	control.type = "button";
	control.setAttribute("role", "combobox");
	control.setAttribute("aria-expanded", "false");
	const label = el("span", "ms-label");
	const caret = el("span", "ms-caret", "▾");
	control.append(label, caret);
	const pop = el("div", "ms-pop hidden");
	pop.setAttribute("role", "listbox");
	const list = el("div", "ms-list");
	const custom = el("div", "ms-custom");
	const customIn = el("input", "ms-custom-input");
	customIn.type = "text";
	customIn.placeholder = "或手填前缀，如 mcloud*（回车添加）";
	custom.append(customIn);
	pop.append(list, custom);
	const read = (node) => String((node || input).value || "").split(",").map((x) => x.trim()).filter(Boolean);
	const write = (list2) => {
		input.value = list2.join(",");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	};
	const paint = () => {
		const cur = read();
		// 收起时的显示：已选项直接摆出来（能一眼看到选了什么），空着就说「全部插件」
		label.textContent = "";
		if (!cur.length) {
			label.append(el("span", "ms-placeholder", emptyText));
		} else {
			for (const v of cur) {
				const t = el("span", "ms-chip");
				t.append(el("span", "", v));
				const x = el("button", "ms-chip-x", "×");
				x.type = "button";
				x.title = "取消 " + v;
				x.setAttribute("aria-label", "取消 " + v);
				x.addEventListener("click", (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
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
	const boxes = {};
	const rebuild = () => {
		const names = Array.from(new Set([...(state.plugins || []).map((p) => p && p.name), ...(state.files || []).map((f) => f && f.name)].filter(Boolean))).sort();
		list.textContent = "";
		for (const k of Object.keys(boxes)) delete boxes[k];
		if (!names.length) {
			list.append(el("p", "ms-empty", "还没有插件"));
			return;
		}
		for (const name of names) {
			const row = el("label", "ms-opt");
			const cb = document.createElement("input");
			cb.type = "checkbox";
			cb.value = name;
			const txt = el("span", "ms-opt-name", name);
			row.append(cb, txt);
			cb.addEventListener("change", () => {
				const cur = read();
				const i = cur.indexOf(name);
				if (cb.checked && i < 0) {
					cur.push(name);
					// 互斥：从对面拿走
					if (other) {
						const oc = read(other).filter((y) => y !== name);
						if (read(other).length !== oc.length) {
							other.value = oc.join(",");
							other.dispatchEvent(new Event("input", { bubbles: true }));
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
		pop.classList.add("hidden");
		control.setAttribute("aria-expanded", "false");
		document.removeEventListener("mousedown", onDoc, true);
	};
	const onDoc = (ev) => {
		if (!(ev.target instanceof Node) || !wrap.contains(ev.target)) close();
	};
	const open = () => {
		rebuild();
		paint();
		pop.classList.remove("hidden");
		control.setAttribute("aria-expanded", "true");
		document.addEventListener("mousedown", onDoc, true);
		customIn.value = "";
	};
	control.addEventListener("click", (ev) => {
		ev.preventDefault();
		if (pop.classList.contains("hidden")) open();
		else close();
	});
	customIn.addEventListener("keydown", (ev) => {
		if (ev.key !== "Enter" && ev.key !== ",") return;
		ev.preventDefault();
		const v = customIn.value.trim().replace(/[,，]+$/, "");
		if (!v) return;
		const cur = read();
		if (!cur.includes(v)) cur.push(v);
		customIn.value = "";
		write(cur);
		rebuild();
		paint();
	});
	wrap.addEventListener("keydown", (ev) => {
		if (ev.key === "Escape") close();
	});
	input.addEventListener("input", paint);
	wrap.append(input, control, pop);
	paint();
	return {
		node: wrap,
		input,
		setOther(node) {
			other = node;
		}
	};
}
function notifyInput(value, placeholder, type) {
	const i = el("input", "input");
	i.type = type || "text";
	i.placeholder = placeholder || "";
	i.value = value === undefined || value === null ? "" : String(value);
	return i;
}
function notifySelect(pairs, cur) {
	const s = el("select", "input");
	for (const pair of pairs) {
		const o = el("option", "", pair[1]);
		o.value = pair[0];
		if ((cur || "") === pair[0]) o.selected = true;
		s.append(o);
	}
	return s;
}
function notifyGroup(title) {
	const g = el("div", "chan-group");
	g.append(el("h4", "", title));
	return g;
}
function notifyEmpty(box, title, text, buttons = []) {
	const wrap = el("div", "notify-empty");
	wrap.append(el("h3", "", title));
	wrap.append(el("p", "", text));
	const acts = el("div", "chan-actions");
	for (const b of buttons) acts.append(b);
	wrap.append(acts);
	box.append(wrap);
	return wrap;
}
function renderNotifyMain() {
	const box = $("notify-main");
	if (!box) return;
	clear(box);
	const d = NOTIFY.data;
	if (!d) return;
	if (NOTIFY.seg === "settings") {
		renderNotifySettings(box);
		return;
	}
	if (NOTIFY.draft && (NOTIFY.seg === "routes" && !NOTIFY.draft.id || NOTIFY.seg === "channels" && !NOTIFY.draft.id)) {
		if (NOTIFY.seg === "routes") renderRouteEditor(box, NOTIFY.draft);
		else renderChannelEditor(box, NOTIFY.draft);
		return;
	}
	if (NOTIFY.seg === "routes") {
		const r = (d.routes || []).find((x) => x.id === NOTIFY.route);
		if (!r) {
			const add = el("button", "btn btn-primary", "新建推送");
			add.type = "button";
			add.addEventListener("click", () => notifyAdd());
			const toChan = el("button", "btn", "去加渠道");
			toChan.type = "button";
			toChan.addEventListener("click", () => {
				NOTIFY.seg = "channels";
				renderNotifySide();
				renderNotifyMain();
			});
			notifyEmpty(box, "还没有推送规则", "推送 = 什么时候、把什么内容、发到哪个渠道。先有一个渠道（怎么发），再建推送（发给谁）。", [add, toChan]);
			return;
		}
		renderRouteEditor(box, r);
	} else {
		const c = (d.channels || []).find((x) => x.id === NOTIFY.channel);
		if (!c) {
			const add = el("button", "btn btn-primary", "添加渠道");
			add.type = "button";
			add.addEventListener("click", () => notifyAdd());
			notifyEmpty(box, "还没有渠道", "渠道是投递端：企业微信机器人、Server酱、SMTP 邮件、自定义 webhook 都算。一个渠道可以被多条推送引用。", [add]);
			return;
		}
		renderChannelEditor(box, c);
	}
}
function notifyCheck(label, checked) {
	const wrap = el("label", "chan-check");
	const i = el("input");
	i.type = "checkbox";
	i.checked = !!checked;
	wrap.append(i);
	wrap.append(document.createTextNode(label));
	return {
		node: wrap,
		input: i
	};
}
function notifyFoot(box, buttons = []) {
	const foot = el("div", "chan-actions");
	for (const b of buttons) foot.append(b);
	box.append(foot);
	return foot;
}
function notifyBtn(text, kind, onClick) {
	const b = el("button", "btn" + (kind ? " " + kind : ""), text);
	b.type = "button";
	if (onClick) b.addEventListener("click", onClick);
	return b;
}
// ---------------------------------------------------------------- 推送编辑器
function renderRouteEditor(box, r) {
	const d = NOTIFY.data;
	if (!d) return;
	const chans = d.channels || [];
	// ---- 基本 ----
	const g1 = notifyGroup("基本");
	const grid1 = el("div", "chan-grid");
	const name = notifyInput(r.name || r.id, "比如 任务失败 → 手机");
	const chanPairs = chans.map((c) => [c.id, (c.name || c.id) + " · " + notifyKindLabel(c.kind)]);
	if (!r.channel_ok) chanPairs.unshift([r.channel, r.channel + "（渠道缺失！）"]);
	const chan = notifySelect(chanPairs, r.channel);
	const en = notifyCheck("启用", r.enabled);
	grid1.append(notifyLine("名字", name));
	grid1.append(notifyLine("渠道", chan));
	const enLine = el("div", "chan-line");
	enLine.append(el("span", "chan-label", "状态"));
	enLine.append(en.node);
	grid1.append(enLine);
	if (!r.channel_ok) {
		grid1.append(notifyLine("", el("span", "chan-hint", "这条推送引用的渠道已经不在了，不会投递。选一个现有渠道再保存。"), ""));
	}
	g1.append(grid1);
	box.append(g1);
	// ---- 什么时候推 ----
	const g2 = notifyGroup("什么时候推");
	const mode = r.at && r.at.cron ? "at" : "events";
	const seg = el("div", "seg");
	const segEvents = el("button", "seg-item", "事件触发");
	const segAt = el("button", "seg-item", "定时推送");
	segEvents.type = "button";
	segAt.type = "button";
	segEvents.setAttribute("aria-pressed", mode === "events" ? "true" : "false");
	segAt.setAttribute("aria-pressed", mode === "at" ? "true" : "false");
	seg.append(segEvents);
	seg.append(segAt);
	g2.append(seg);
	const eventsBox = el("div");
	const atBox = el("div");
	atBox.classList.toggle("hidden", mode !== "at");
	eventsBox.classList.toggle("hidden", mode === "at");
	// 事件触发
	const evWrap = el("div", "chan-checks");
	// 「成功」和「失败」是两类事件：都勾 = 每次运行都推（想「只看运行后推送」就这么选）。
	// 只勾成功、配合下面的「只收」＝ 只推某个插件的每次运行。
	const EVENTS = [
		["task_ok", "任务成功"],
		["task_fail", "任务失败"],
		["circuit", "熔断"],
		["plugin", "插件喊话"],
		["system", "面板自身"]
	];
	const evInputs = {};
	for (const pair of EVENTS) {
		const c = notifyCheck(pair[1], (r.events || []).indexOf(pair[0]) >= 0);
		evInputs[pair[0]] = c.input;
		evWrap.append(c.node);
	}
	eventsBox.append(evWrap);
	eventsBox.append(el("p", "chan-hint", "一个都不勾 = 全部事件都收。想「每次跑完都告诉我」就同时勾上任务成功 + 任务失败；" + "只想推某个插件，把它填进下面的「只收」（支持前缀通配，比如 mcloud*）。"));
	const eg = el("div", "chan-grid");
	// 多选下拉：点开勾选，收起只看已选 —— 两排胶囊太占高度
	const inc = notifyMultiSelect(r.include_plugins, "全部插件（不限制）");
	const exc = notifyMultiSelect(r.exclude_plugins, "都不排除");
	inc.setOther(exc.input);
	exc.setOther(inc.input);
	eg.append(notifyLine("只收插件", inc.node, null, true));
	eg.append(notifyLine("不收插件", exc.node, null, true));
	eventsBox.append(eg);
	// 定时推送
	const ag = el("div", "chan-grid");
	const cron = notifyInput(r.at && r.at.cron || "", "0 9 * * *（分 时 日 月 周）");
	ag.append(notifyLine("cron", cron));
	const content = notifySelect([["summary", "最近 24 小时运行摘要"], ["fixed", "固定文本（自己写）"]], r.at && r.at.content || "summary");
	ag.append(notifyLine("内容", content));
	const bodyTpl = el("textarea", "input");
	bodyTpl.rows = 3;
	bodyTpl.placeholder = "固定文本模式下的正文，可用 {{date}} {{time}}";
	bodyTpl.value = r.at && r.at.body_template || "";
	ag.append(notifyLine("正文", bodyTpl, "", true));
	const nextHint = el("p", "chan-hint", r.at && r.at.next ? "下一次：" + new Date(r.at.next).toLocaleString() : "保存后会算出下一次触发时间。");
	ag.append(nextHint);
	atBox.append(ag);
	g2.append(eventsBox);
	g2.append(atBox);
	box.append(g2);
	const syncMode = (m) => {
		segEvents.setAttribute("aria-pressed", m === "events" ? "true" : "false");
		segAt.setAttribute("aria-pressed", m === "at" ? "true" : "false");
		eventsBox.classList.toggle("hidden", m === "at");
		atBox.classList.toggle("hidden", m !== "at");
		seg.dataset.mode = m;
	};
	seg.dataset.mode = mode;
	segEvents.addEventListener("click", () => syncMode("events"));
	segAt.addEventListener("click", () => syncMode("at"));
	// ---- 标题 ----
	const g3 = notifyGroup("推送标题");
	const titleTpl = notifyInput(r.title_template || "", "[告警] {{title}}（{{plugin}}）");
	const preview = el("div", "chan-preview", "");
	const renderPreview = () => {
		const tpl = titleTpl.value.trim();
		const sample = tpl ? tpl.replace(/\{\{title\}\}/g, "任务失败").replace(/\{\{level\}\}/g, "warn").replace(/\{\{plugin\}\}/g, "mcloud").replace(/\{\{task\}\}/g, "sign").replace(/\{\{time\}\}/g, "09:12").replace(/\{\{date\}\}/g, "2026-11-14") : "任务失败";
		preview.textContent = "预览：" + sample;
	};
	titleTpl.addEventListener("input", renderPreview);
	renderPreview();
	g3.append(notifyLine("模板", titleTpl, "留空 = 用通知自己的标题。可用 {{title}} {{level}} {{plugin}} {{task}} {{time}} {{date}}"));
	g3.append(preview);
	box.append(g3);
	// ---- 门槛与静默 ----
	const g4 = notifyGroup("门槛与静默");
	const grid4 = el("div", "chan-grid");
	const lvl = notifySelect([
		["", "跟随全局"],
		["info", "info 及以上"],
		["warn", "warn 及以上"],
		["error", "只收 error"]
	], r.min_level || "");
	const quiet = notifyInput(r.quiet_hours || "", "比如 23:00-07:00（空 = 跟随全局）");
	grid4.append(notifyLine("等级", lvl));
	grid4.append(notifyLine("静默", quiet));
	g4.append(grid4);
	box.append(g4);
	// ---- 底部动作 ----
	const save = notifyBtn("保存", "btn-primary", () => notifySaveRoute(r, {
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
		quiet: quiet.value.trim()
	}));
	const test = notifyBtn("试发", "", () => notifyTestRoute(r.id));
	const toggle = notifyBtn(r.enabled ? "停用（配置保留）" : "启用", "", () => notifyToggleRoute(r));
	const del = notifyBtn("删除推送", "btn-danger", () => notifyDeleteRoute(r));
	notifyFoot(box, [
		save,
		test,
		toggle,
		del
	]);
	box.append(el("p", "chan-hint", "停用只是这一条不再投递，配置全保留；删除只删这条规则，渠道还在。"));
}
async function notifySaveRoute(r, f) {
	const body = {
		name: f.name || r.id,
		channel: f.channel,
		enabled: f.enabled,
		events: f.events,
		include_plugins: splitList(f.include),
		exclude_plugins: splitList(f.exclude),
		min_level: f.minLevel || "",
		quiet_hours: f.quiet,
		title_template: f.titleTpl.trim(),
		at: f.mode === "at" ? {
			cron: f.cron,
			content: f.content,
			body_template: f.bodyTpl
		} : null
	};
	if (f.mode === "at" && !f.cron) {
		notify("定时推送要填 cron，比如 0 9 * * *", "err");
		return;
	}
	try {
		if (r.id) {
			await api("/api/notify/routes/" + encodeURIComponent(r.id), {
				method: "PATCH",
				body
			});
		} else {
			// 新建：POST 之后服务端给 id，选中它
			const d = await api("/api/notify/routes", {
				method: "POST",
				body
			});
			const last = (d.routes || []).slice(-1)[0];
			NOTIFY.route = last ? last.id : null;
			NOTIFY.draft = null;
		}
		notify("推送已保存", "ok");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "保存失败", "err");
	}
}
async function notifyTestRoute(id) {
	try {
		const d = await api("/api/notify/routes/" + encodeURIComponent(id) + "/test", {
			method: "POST",
			body: {}
		});
		const one = d.results && d.results[0] || {};
		notify(one.ok ? "试发成功" : "试发失败：" + (one.error || "未知原因"), one.ok ? "ok" : "err");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "试发失败", "err");
	}
}
async function notifyToggleRoute(r) {
	try {
		await api("/api/notify/routes/" + encodeURIComponent(r.id) + "/toggle", {
			method: "POST",
			body: {}
		});
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "操作失败", "err");
	}
}
async function notifyDeleteRoute(r) {
	if (!await askConfirm("删除推送「" + (r.name || r.id) + "」？渠道 " + r.channel + " 会保留。", "删除")) return;
	try {
		await api("/api/notify/routes/" + encodeURIComponent(r.id), { method: "DELETE" });
		NOTIFY.route = null;
		notify("推送已删除（渠道保留）", "ok");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "删除失败", "err");
	}
}
// ---------------------------------------------------------------- 渠道编辑器
// 密钥控件：三态 —— 未设置（明文输入）/ 已设置 *** + [替换][清除] / 清除待保存。
// 「留空 = 不改」和「清除」必须分开：前者是没动，后者是显式发空串。
function notifySecretBox(has, placeholder) {
	const wrap = el("div", "chan-secret");
	const st = { mode: has ? "keep" : "edit" };
	const input = notifyInput("", placeholder || "填上凭据", "password");
	const setText = el("span", "chan-secret-set", "");
	const btnReplace = notifyBtn("替换", "btn-sm");
	const btnClear = notifyBtn("清除", "btn-sm");
	const btnUndo = notifyBtn("撤销", "btn-sm");
	const render = () => {
		clear(wrap);
		if (st.mode === "edit") {
			wrap.append(input);
			if (has) wrap.append(btnUndo);
			return;
		}
		if (st.mode === "clear") {
			setText.textContent = "保存后清空";
			wrap.append(setText, btnUndo);
			return;
		}
		setText.textContent = "已设置 ***";
		wrap.append(setText, btnReplace, btnClear);
	};
	btnReplace.addEventListener("click", () => {
		st.mode = "edit";
		input.value = "";
		render();
		input.focus();
	});
	btnClear.addEventListener("click", () => {
		st.mode = "clear";
		render();
	});
	btnUndo.addEventListener("click", () => {
		st.mode = has ? "keep" : "edit";
		render();
	});
	render();
	return {
		node: wrap,
		// undefined = 不改；'' = 清除；其它 = 新值
		value: () => st.mode === "clear" ? "" : st.mode === "edit" ? input.value.trim() : undefined
	};
}
function notifyHeaderPairs(text) {
	const out = {};
	for (const line of String(text || "").split("\n")) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		const k = line.slice(0, i).trim();
		const v = line.slice(i + 1).trim();
		if (k) out[k] = v;
	}
	return out;
}
function renderChannelEditor(box, c) {
	const isNew = !c.id;
	const kind = c.kind || "wecom";
	const fields = KIND_FIELDS[kind] || ["url"];
	const vals = {};
	// ---- 基本 ----
	const g1 = notifyGroup("基本");
	const grid1 = el("div", "chan-grid");
	const name = notifyInput(c.name || c.id || "", "比如 Server酱 · 手机");
	grid1.append(notifyLine("名字", name));
	const kindPairs = Object.keys(NOTIFY_KINDS).map((k) => [k, NOTIFY_KINDS[k]]);
	const kindSel = notifySelect(kindPairs, kind);
	kindSel.disabled = !isNew;
	grid1.append(notifyLine("类型", kindSel, isNew ? "" : "类型建好就不改（换类型请新建一个渠道）"));
	const en = notifyCheck("启用", c.enabled !== false);
	const enLine = el("div", "chan-line");
	enLine.append(el("span", "chan-label", "状态"));
	enLine.append(en.node);
	grid1.append(enLine);
	if (isNew) {
		kindSel.addEventListener("change", () => {
			// 换类型要换字段集合：存草稿再重画（已填的值留着）
			const keep = {
				id: null,
				name: name.value,
				kind: kindSel.value,
				enabled: en.input.checked
			};
			for (const k of Object.keys(vals)) {
				const v = vals[k];
				keep[k] = v && typeof v.value === "function" ? v.value() : undefined;
			}
			NOTIFY.draft = Object.assign({}, c, keep);
			renderNotifyMain();
		});
	}
	g1.append(grid1);
	box.append(g1);
	// ---- 连接 ----
	const g2 = notifyGroup("连接");
	const grid2 = el("div", "chan-grid");
	const hasSecret = !!c.has_secret || kind === "smtp" && !!c.has_pass;
	const addField = (key) => {
		if (key === "url") {
			const i = notifyInput(c.url || "", "https://…");
			vals.url = i;
			grid2.append(notifyLine("地址", i, kind === "serverchan" ? "留空 = 官方 sctapi.ftqq.com" : "", true));
			return;
		}
		if (key === "secret" || key === "pass") {
			const s = notifySecretBox(hasSecret, key === "pass" ? "SMTP 密码 / 授权码" : "凭据");
			vals[key] = s;
			grid2.append(notifyLine(key === "pass" ? "密码" : "密钥", s.node));
			return;
		}
		if (key === "chat_id") {
			const i = notifyInput(c.chat_id || "", "比如 123456789");
			vals.chat_id = i;
			grid2.append(notifyLine("chat_id", i));
			return;
		}
		if (key === "topic") {
			const i = notifyInput(c.topic || "", "比如 panel");
			vals.topic = i;
			grid2.append(notifyLine("topic", i));
			return;
		}
		if (key === "priority") {
			const i = notifyInput(c.priority || 5, "1-10，默认 5", "number");
			vals.priority = i;
			grid2.append(notifyLine("优先级", i));
			return;
		}
		if (key === "method") {
			const s = notifySelect([["POST", "POST"], ["GET", "GET"]], c.method || "POST");
			vals.method = s;
			grid2.append(notifyLine("方法", s));
			return;
		}
		if (key === "content_type") {
			const s = notifySelect([
				["json", "JSON"],
				["form", "form（a=1&b=2，自动 url-encode）"],
				["text", "纯文本"]
			], c.content_type || "json");
			vals.content_type = s;
			grid2.append(notifyLine("编码", s));
			return;
		}
		if (key === "headers") {
			const t = el("textarea", "input");
			t.rows = 2;
			t.placeholder = "一行一个：X-Token: 值（留空 = 不改；填了就整组替换）";
			if ((c.headers || []).length) t.placeholder = "已设置：" + c.headers.join("、") + "（值不回显）";
			vals.headers = t;
			grid2.append(notifyLine("请求头", t, "", true));
			return;
		}
		if (key === "template") {
			const t = el("textarea", "input");
			t.rows = 4;
			t.placeholder = "{\"msg\":\"{{title}}\\n{{body}}\"}";
			t.value = c.template || "";
			vals.template = t;
			grid2.append(notifyLine("body", t, "变量：{{title}} {{body}} {{level}} {{plugin}} {{task}} {{payload}}", true));
			return;
		}
		if (key === "host") {
			const i = notifyInput(c.host || "", "smtp.example.com");
			vals.host = i;
			grid2.append(notifyLine("服务器", i));
			return;
		}
		if (key === "port") {
			const i = notifyInput(c.port || 465, "465", "number");
			vals.port = i;
			grid2.append(notifyLine("端口", i));
			return;
		}
		if (key === "tls") {
			const s = notifySelect([
				["implicit", "implicit（465）"],
				["starttls", "starttls（587）"],
				["none", "不加密"]
			], c.tls || "implicit");
			vals.tls = s;
			grid2.append(notifyLine("加密", s));
			return;
		}
		if (key === "user") {
			const i = notifyInput(c.user || "", "登录名");
			vals.user = i;
			grid2.append(notifyLine("账号", i));
			return;
		}
		if (key === "from") {
			const i = notifyInput(c.from || "", "发件人，如 panel@example.com");
			vals.from = i;
			grid2.append(notifyLine("发件人", i));
			return;
		}
		if (key === "to") {
			const i = notifyInput((c.to || []).join(","), "收件人，逗号分隔");
			vals.to = i;
			grid2.append(notifyLine("收件人", i));
			return;
		}
	};
	for (const k of fields) addField(k);
	g2.append(grid2);
	if (KIND_HINT[kind]) g2.append(el("p", "chan-hint", KIND_HINT[kind]));
	box.append(g2);
	// 请求预览（只对 HTTP 类有意义）
	if (kind !== "smtp") {
		const g3 = notifyGroup("请求预览");
		const pv = el("div", "chan-preview", "");
		const renderPv = () => {
			const url = notifyMask(vals.url ? vals.url.value : c.url || "");
			const m = vals.method ? vals.method.value : c.method || "POST";
			if (kind === "custom") {
				pv.textContent = m + " " + (url || "（还没填地址）") + " · " + (vals.content_type ? vals.content_type.value : c.content_type || "json");
			} else if (kind === "serverchan") {
				pv.textContent = "GET https://sctapi.ftqq.com/***.send?title=…&desp=…";
			} else if (kind === "telegram") {
				const base = (url || "https://api.telegram.org").replace(/\/+$/, "");
				pv.textContent = "POST " + base + "/bot***/sendMessage";
			} else if (kind === "gotify") {
				const base = (url || "（还没填地址）").replace(/\/+$/, "");
				pv.textContent = "POST " + base + "/message?token=***";
			} else {
				pv.textContent = "POST " + (url || "（还没填地址）");
			}
		};
		renderPv();
		if (vals.url) vals.url.addEventListener("input", renderPv);
		if (vals.method) vals.method.addEventListener("change", renderPv);
		if (vals.content_type) vals.content_type.addEventListener("change", renderPv);
		g3.append(pv);
		box.append(g3);
	}
	// 被哪些推送引用
	if (!isNew) {
		const refs = (NOTIFY.data && NOTIFY.data.routes || []).filter((r) => r.channel === c.id);
		if (refs.length) {
			box.append(el("p", "chan-refs", "被 " + refs.length + " 条推送引用：" + refs.map((r) => r.name || r.id).join("、") + "（删之前先改它们）"));
		}
	}
	// ---- 底部动作 ----
	const collect = () => {
		const out = {
			name: name.value.trim() || c.id || "",
			enabled: en.input.checked,
			kind
		};
		const grab = (k) => {
			const v = vals[k];
			if (!v) return;
			if (k === "secret" || k === "pass") {
				const s = v.value();
				if (s !== undefined) out[k] = s;
				return;
			}
			if (k === "headers") {
				const pairs = notifyHeaderPairs(v.value);
				if (Object.keys(pairs).length) out.headers = pairs;
				return;
			}
			if (k === "to") {
				out.to = splitList(v.value);
				return;
			}
			if (k === "port" || k === "priority") {
				out[k] = Number(v.value) || (k === "port" ? 465 : 5);
				return;
			}
			out[k] = v.value.trim ? v.value.trim() : v.value;
		};
		for (const k of fields) grab(k);
		return out;
	};
	const save = notifyBtn("保存", "btn-primary", () => notifySaveChannel(c, collect()));
	const test = notifyBtn("试发", "", () => notifyTestChannel(c));
	const dup = notifyBtn("复制", "", () => notifyDuplicateChannel(c));
	const del = notifyBtn("删除渠道", "btn-danger", () => notifyDeleteChannel(c));
	const acts = [save, test];
	if (!isNew) acts.push(dup, del);
	if (isNew) {
		acts.push(notifyBtn("取消", "", () => {
			NOTIFY.draft = null;
			renderNotifyMain();
		}));
	}
	notifyFoot(box, acts);
	if (!isNew) {
		box.append(el("p", "chan-hint", "复制 = 同类型再来一条（密钥一起带过来），用来做「同一类型、不同 token」。"));
	}
}

/* ==== app-misc.ts ==== */
// 面板控制台 · 其余：推送/渠道编辑、全局设置、检查更新、通知、备份、插件界面、文件管理、
// 视图切换与 main()。main() 必须是最后被调用的（它绑事件、起轮询）。
// ---------------------------------------------------------------- 渠道动作
async function notifySaveChannel(c, body) {
	try {
		if (c.id) {
			await api("/api/notify/channels/" + encodeURIComponent(c.id), {
				method: "PATCH",
				body
			});
			notify("渠道已保存", "ok");
		} else {
			const d = await api("/api/notify/channels", {
				method: "POST",
				body
			});
			const created = (d.channels || []).slice(-1)[0];
			NOTIFY.channel = created ? created.id : null;
			NOTIFY.draft = null;
			notify("渠道已添加", "ok");
		}
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "保存失败", "err");
	}
}
async function notifyTestChannel(c) {
	if (!c.id) {
		notify("先保存再试发", "err");
		return;
	}
	try {
		// 后端只有 POST /api/notify/test（body.channel 指定单个渠道）；
		// 渠道级没有独立路由，以前调 /channels/{id}/test 会被面板自己回 404。
		const d = await api("/api/notify/test", {
			method: "POST",
			body: { channel: c.id }
		});
		const one = d.results && d.results[0] || {};
		notify(one.ok ? "试发成功" : "试发失败：" + (one.error || "未知原因"), one.ok ? "ok" : "err");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "试发失败", "err");
	}
}
async function notifyDuplicateChannel(c) {
	if (!c.id) return;
	try {
		const d = await api("/api/notify/channels/" + encodeURIComponent(c.id) + "/duplicate", {
			method: "POST",
			body: {}
		});
		NOTIFY.channel = d.id;
		notify("已复制为 " + d.id + "，密钥一起带过来了 —— 改它的地址/密钥就得到另一条同类型渠道", "ok");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "复制失败", "err");
	}
}
async function notifyDeleteChannel(c) {
	if (!c.id) return;
	if (!await askConfirm("删除渠道「" + (c.name || c.id) + "」？被推送引用着的话会拒绝删除。", "删除")) return;
	try {
		await api("/api/notify/channels/" + encodeURIComponent(c.id), { method: "DELETE" });
		NOTIFY.channel = null;
		notify("渠道已删除", "ok");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "删除失败", "err");
	}
}
// ---------------------------------------------------------------- 全局设置
function renderNotifySettings(box) {
	const d = NOTIFY.data;
	if (!d) return;
	const g = notifyGroup("全局设置");
	const grid = el("div", "chan-grid");
	const lvl = notifySelect([
		["info", "info 及以上"],
		["warn", "warn 及以上（默认）"],
		["error", "只收 error"]
	], d.min_level || "warn");
	grid.append(notifyLine("等级门槛", lvl, "低于它的不进任何外部渠道（面板铃铛照旧记）"));
	const mute = notifyInput((d.mute || []).join(","), "插件或 插件/任务，逗号分隔");
	grid.append(notifyLine("静音", mute, "这些来源不往外部渠道发"));
	const quiet = notifyInput(d.quiet_hours || "", "23:00-07:00（空 = 不静默）");
	grid.append(notifyLine("静默时段", quiet, "静默期不是丢弃：推到静默结束再发"));
	const dedupe = notifyInput(Math.round((d.dedupe_secs || 600) / 60), "分钟", "number");
	grid.append(notifyLine("去重窗口", dedupe, "同一推送 + 同一标题在窗口内只发一条，重复的累加次数"));
	g.append(grid);
	box.append(g);
	const save = notifyBtn("保存全局设置", "btn-primary", async () => {
		try {
			await api("/api/notify/settings", {
				method: "PATCH",
				body: {
					min_level: lvl.value,
					mute: splitList(mute.value),
					quiet_hours: quiet.value.trim(),
					dedupe_secs: Math.max(0, Number(dedupe.value) || 0) * 60
				}
			});
			notify("全局设置已保存", "ok");
			await renderNotifyTab();
		} catch (e) {
			notify(e.message || "保存失败", "err");
		}
	});
	notifyFoot(box, [save]);
	box.append(el("p", "chan-hint", "渠道与推送都存在 config.json 的 notify 段。要直接改 JSON 就点右上角「高级：编辑 JSON」。"));
}
// ---------------------------------------------------------------- 新建 / JSON / 发件箱
function notifyAdd() {
	if (NOTIFY.seg === "routes") {
		const chans = (NOTIFY.data && NOTIFY.data.channels || []).filter((c) => c.enabled);
		if (!chans.length) {
			notify("先添加一个渠道（推送要有投递端）", "err");
			NOTIFY.seg = "channels";
			NOTIFY.channel = null;
			NOTIFY.draft = {
				id: null,
				kind: "wecom",
				enabled: true
			};
			renderNotifySide();
			renderNotifyMain();
			return;
		}
		NOTIFY.draft = {
			id: null,
			name: "新推送",
			channel: chans[0].id,
			enabled: true,
			events: [],
			include_plugins: [],
			exclude_plugins: [],
			min_level: "",
			quiet_hours: "",
			title_template: "",
			channel_ok: true,
			channel_enabled: true
		};
		NOTIFY.route = null;
	} else {
		NOTIFY.draft = {
			id: null,
			kind: "wecom",
			enabled: true
		};
		NOTIFY.channel = null;
	}
	renderNotifySide();
	renderNotifyMain();
}
async function notifyToggleJson() {
	NOTIFY.json = !NOTIFY.json;
	const box = $("notify-json-box");
	box.classList.toggle("hidden", !NOTIFY.json);
	$("notify-work").classList.toggle("hidden", NOTIFY.json);
	$("notify-json").textContent = NOTIFY.json ? "收起 JSON" : "高级：编辑 JSON";
	if (!NOTIFY.json) {
		renderNotifyTab();
		return;
	}
	clear(box);
	box.append(el("p", "chan-hint", "整段 notify 配置。保存走 PUT /api/notify：写坏了报错且不落盘，旧配置继续生效。"));
	const ta = el("textarea", "json-editor");
	const err = el("div", "src-error hidden", "");
	try {
		const cfg = await api("/api/config");
		const raw = cfg.raw || cfg.text || "{}";
		const obj = JSON.parse(raw);
		ta.value = JSON.stringify(obj.notify || {}, null, 2);
	} catch (e) {
		ta.value = "{}";
	}
	box.append(ta);
	box.append(err);
	const check = notifyBtn("校验", "", () => {
		try {
			JSON.parse(ta.value);
			err.classList.add("hidden");
			notify("JSON 语法没问题（保存时还会做语义校验）", "ok");
		} catch (e) {
			err.classList.remove("hidden");
			err.textContent = "JSON 写坏了：" + e.message;
		}
	});
	const save = notifyBtn("保存", "btn-primary", async () => {
		let obj;
		try {
			obj = JSON.parse(ta.value);
		} catch (e) {
			err.classList.remove("hidden");
			err.textContent = "JSON 写坏了：" + e.message;
			return;
		}
		try {
			await api("/api/notify", {
				method: "PUT",
				body: obj
			});
			err.classList.add("hidden");
			notify("通知配置已保存", "ok");
			NOTIFY.json = false;
			$("notify-json-box").classList.add("hidden");
			$("notify-work").classList.remove("hidden");
			$("notify-json").textContent = "高级：编辑 JSON";
			await renderNotifyTab();
		} catch (e) {
			err.classList.remove("hidden");
			err.textContent = e.message || "保存失败";
		}
	});
	notifyFoot(box, [check, save]);
}
function renderNotifyOutbox() {
	const d = NOTIFY.data;
	const box = $("notify-outbox");
	if (!box || !d) return;
	clear(box);
	const rows = d.outbox || [];
	const st = {
		pending: 0,
		ok: 0,
		failed: 0
	};
	for (const r of rows) {
		if (r.done === 1) st.ok += 1;
		else if (r.done === 2) st.failed += 1;
		else st.pending += 1;
	}
	$("notify-outbox-counts").textContent = "共 " + rows.length + " 条";
	if (!rows.length) {
		box.append(el("p", "chan-hint", "还没有投递记录。点上面的「试发」就会有一条。"));
		return;
	}
	// 名字（表里只有 ch0 / ch0-default 这种内部 id）。
	// 发件箱存 id 是对的 —— 渠道能改名、规则能删，历史不该跟着变；显示时再查一次名字。
	const chById = new Map((d.channels || []).map((c) => [c.id, c]));
	const rtById = new Map((d.routes || []).map((r) => [r.id, r]));
	const wrap = el("div", "table-wrap");
	const table = el("table", "table");
	const thead = el("thead");
	const tr = el("tr");
	for (const h of [
		"时间",
		"推送",
		"渠道",
		"标题",
		"状态",
		"次数",
		"错误"
	]) tr.append(el("th", "", h));
	thead.append(tr);
	table.append(thead);
	const tb = el("tbody");
	for (const r of rows) {
		const t = el("tr");
		t.append(el("td", "", new Date(r.ts).toLocaleString()));
		// 推送：写规则名；规则被删了才回落成 id，并明说「已删」（别让人以为是个正常 id）
		const rt = r.route ? rtById.get(r.route) : null;
		const pushCell = el("td", "", r.route ? rt ? rt.name || r.route : r.route + "（规则已删）" : "—");
		if (r.route) pushCell.title = r.route;
		t.append(pushCell);
		// 渠道：名字 + 投递端类型（Server酱 / 企业微信 …）。用户问「这是啥渠道」，答案就在这一格。
		const ch = chById.get(r.channel);
		const chCell = el("td");
		chCell.append(el("span", "", ch ? ch.name || r.channel : r.channel + "（渠道已删）"));
		const kindLabel = NOTIFY_KINDS[r.kind] || r.kind || ch && NOTIFY_KINDS[ch.kind] || "";
		if (kindLabel) chCell.append(el("span", "dim", " · " + kindLabel));
		chCell.title = r.channel;
		t.append(chCell);
		t.append(el("td", "", r.title + (r.repeat > 1 ? " ×" + r.repeat : "")));
		const state = r.done === 1 ? "成功" : r.done === 2 ? "放弃" : "待发";
		const pill = el("span", "pill " + (r.done === 1 ? "pill-ok" : r.done === 2 ? "pill-err" : "pill-warn"), state);
		const cell = el("td");
		cell.append(pill);
		t.append(cell);
		t.append(el("td", "", String(r.attempts)));
		t.append(el("td", "", r.last_error || ""));
		tb.append(t);
	}
	table.append(tb);
	wrap.append(table);
	box.append(wrap);
}
async function notifyTestAll() {
	try {
		const d = await api("/api/notify/test", {
			method: "POST",
			body: {}
		});
		const ok = (d.results || []).filter((x) => x.ok).length;
		const bad = (d.results || []).length - ok;
		notify("试发：" + ok + " 个成功" + (bad ? "，" + bad + " 个失败" : ""), bad ? "err" : "ok");
		await renderNotifyTab();
	} catch (e) {
		notify(e.message || "试发失败", "err");
	}
}
function wireNotify() {
	for (const btn of document.querySelectorAll("#notify-seg .seg-item")) {
		btn.addEventListener("click", () => {
			NOTIFY.seg = btn.dataset.seg || "routes";
			NOTIFY.draft = null;
			renderNotifySide();
			renderNotifyMain();
		});
	}
	const add = $("notify-add");
	if (add) add.addEventListener("click", () => notifyAdd());
	const all = $("notify-test-all");
	if (all) all.addEventListener("click", () => notifyTestAll());
	const json = $("notify-json");
	if (json) json.addEventListener("click", () => notifyToggleJson());
	const reload = $("notify-reload");
	if (reload) reload.addEventListener("click", () => renderNotifyTab());
	const retry = $("notify-retry");
	if (retry) {
		retry.addEventListener("click", async () => {
			try {
				const d = await api("/api/notify/outbox/retry", {
					method: "POST",
					body: {}
				});
				notify("重试了 " + (d.retried || 0) + " 条", "ok");
				await renderNotifyTab();
			} catch (e) {
				notify(e.message || "重试失败", "err");
			}
		});
	}
}
async function testNotify(id) {
	try {
		const r = await api("/api/notify/test", {
			method: "POST",
			body: id ? { channel: id } : {}
		});
		const bad = (r.results || []).filter((x) => !x.ok);
		notify(bad.length ? bad[0].channel + " 失败：" + bad[0].error : "试发成功", bad.length ? "err" : "ok");
	} catch (e) {
		notify(e.message || "试发失败", "err");
	}
	renderNotifyTab();
}
async function retryNotify() {
	try {
		const r = await api("/api/notify/outbox/retry", {
			method: "POST",
			body: {}
		});
		notify(r.retried ? "已打回 " + r.retried + " 条，等下一次扫描" : "没有要重试的", "ok");
	} catch (e) {
		notify(e.message || "重试失败", "err");
	}
	renderNotifyTab();
}
/** 从 0.3.x 面板迁移：扫描 → 预览 → 一键。
*
* 判据都在后端（crate::migrate），这里只负责把三个数字摆出来让人看清再点。
* 界面上**不猜路径**：扫描扫不到就让用户自己填，填错也是后端报错。
*/
function migrateBox() {
	const box = el("div", "migrate-card");
	box.append(el("h3", "card-label", "从 0.3.x 面板迁移"));
	box.append(el("p", "settings-note", "搬旧库的插件状态（账号、定时抢兑计划）、插件任务（含你改过的计划/暂停/预算）、" + "脚本任务、运行历史、通知渠道，可选连插件配置与脚本文件。" + "写入前自动做一份快照；重复执行不会重复写。迁完**重启面板**才生效。" + "没装 0.4 版的插件，它们的任务会先以占位形式列着，装上后自动接管。"));
	// 迁移内容勾选框（对应后端 Opts 的各项开关）
	const MIGRATE_OPTS = [
		[
			"with_tasks",
			"任务与脚本任务",
			true
		],
		[
			"with_runs_history",
			"运行历史",
			true
		],
		[
			"with_notify",
			"通知渠道（迁完默认停用）",
			true
		],
		[
			"with_plugin_data",
			"插件配置文件",
			true
		],
		[
			"with_scripts",
			"脚本文件目录",
			true
		],
		[
			"adopt_token",
			"接过旧令牌（仅当面板还没设口令；有口令则不覆盖）",
			false
		]
	];
	const optState = {};
	const optsRow = el("div", "actions migrate-opts");
	for (const [key, label, def] of MIGRATE_OPTS) {
		optState[key] = def;
		const lab = el("label", "check");
		const cb = el("input");
		cb.type = "checkbox";
		cb.checked = def;
		cb.addEventListener("change", () => {
			optState[key] = cb.checked;
		});
		lab.append(cb, el("span", "", label));
		optsRow.append(lab);
	}
	box.append(optsRow);
	const row = el("div", "actions migrate-row");
	const input = el("input", "input migrate-path");
	input.type = "text";
	input.placeholder = "旧数据目录或 panel.db（留空＝自动扫描）";
	const scanBtn = el("button", "btn btn-sm", "扫描");
	scanBtn.type = "button";
	row.append(input, scanBtn);
	box.append(row);
	const list = el("div", "migrate-list");
	box.append(list);
	const line = (c) => {
		const item = el("div", "migrate-item");
		const main = el("div", "migrate-main");
		main.append(el("div", "migrate-path", c.path));
		// 后端给的是 KB，humanBytes 吃字节 —— 直接传会把 532 KB 显示成「532 B」（第一次就错了）。
		main.append(el("div", "migrate-sub", humanBytes((c.kb || 0) * 1024) + " · " + c.keys + " 个键 · " + c.accounts + " 个号 · " + c.plans + " 条计划 · " + c.runs + " 行运行记录"));
		const acts = el("div", "migrate-acts");
		const pv = el("button", "btn btn-sm", "预览");
		pv.type = "button";
		pv.addEventListener("click", () => doPreview(c.path, item));
		const go = el("button", "btn btn-sm btn-primary", "迁移");
		go.type = "button";
		go.addEventListener("click", () => doApply(c.path));
		const ignore = el("button", "btn btn-sm", "不再提醒");
		ignore.type = "button";
		ignore.title = "这条旧数据的迁移提醒不再出现（要迁移还是可以手动填路径）";
		ignore.addEventListener("click", async () => {
			try {
				await api("/api/migrate/dismiss", {
					method: "POST",
					body: { source: c.db }
				});
				item.remove();
				notify("已忽略：" + c.path);
			} catch (e) {
				notify(e instanceof Unauthorized ? "需要令牌" : e.message || "操作失败", "err");
			}
		});
		acts.append(pv, go, ignore);
		item.append(main, acts);
		return item;
	};
	async function runScan(path) {
		clear(list);
		scanBtn.disabled = true;
		try {
			const q = path ? "?source=" + encodeURIComponent(path) : "";
			const d = await api("/api/migrate/scan" + q);
			const cs = d.candidates || [];
			if (!cs.length) {
				list.append(el("p", "settings-note", "没扫到 0.3.x 的旧面板数据。手动装过的话，把旧数据目录（里面有 panel.db）填到上面的框里再点扫描。"));
				return;
			}
			for (const c of cs) list.append(line(c));
		} catch (e) {
			notify(e instanceof Unauthorized ? "需要令牌" : e.message || "扫描失败", "err");
		} finally {
			scanBtn.disabled = false;
		}
	}
	scanBtn.addEventListener("click", () => runScan(input.value.trim()));
	// 卡片一渲染就自动扫（安装时后端会自动检查并提示一次；这里让用户随时能看到候选）
	runScan("");
	async function doPreview(path, item) {
		try {
			const d = await api("/api/migrate/preview", {
				method: "POST",
				body: { source: path }
			});
			const p = d.preview || {};
			const box2 = el("div", "migrate-preview");
			const ns = (p.namespaces || []).map((n) => n.name + " " + n.keys + " 键").join("、");
			box2.append(el("p", "settings-note", "会搬：state " + (p.namespaces || []).reduce((a, n) => a + n.keys, 0) + " 个键（" + (ns || "空") + "）· " + "运行记录 " + p.runs_rows + " 行（目标已有 " + p.target_runs + "）· 账号 " + (p.accounts || []).length + " 个" + ((p.orphan_bags || []).length ? "（另有 " + p.orphan_bags.length + " 个孤儿袋子默认不搬）" : "")));
			if ((p.tasks || []).length) {
				const takeover = p.tasks.filter((x) => x.has_0_4).length;
				box2.append(el("p", "settings-note", "插件任务 " + p.tasks.length + " 条（0.4 已有同名插件、迁完即接管的 " + takeover + " 条；其余是占位，装上 0.4 版后自动接管）· 脚本任务 " + (p.script_jobs || []).length + " 条 · 运行历史 " + (p.runs_history || 0) + " 条 · 通知渠道 " + (p.push_channels || []).length + " 条（迁完默认停用）"));
			}
			if ((p.plugins || []).length) {
				const missing = p.plugins.filter((x) => !x.has_0_4).map((x) => x.name);
				box2.append(el("p", "settings-note" + (missing.length ? " warn-note" : ""), missing.length ? "这些插件还没有 0.4 版，任务先以占位形式列着：" + missing.join("、") : "所有老插件都有 0.4 版，迁移后任务全部接管。"));
			}
			if ((p.plans || []).length) {
				const on = p.plans.filter((x) => x.enabled).length;
				box2.append(el("p", "settings-note warn-note", "定时抢兑计划 " + p.plans.length + " 条（启用 " + on + " 条）—— 迁移后它们会按 cron 真的跑。" + "不想带着就不勾「任务与脚本任务」，或跑 CLI 加 --skip-schedules。"));
			}
			item.append(box2);
		} catch (e) {
			notify(e instanceof Unauthorized ? "需要令牌" : e.message || "预览失败", "err");
		}
	}
	async function doApply(path) {
		if (!await askConfirm("把这个旧面板的状态搬进当前面板？\n写入前会自动快照；重复执行不会重复写。\n迁完要重启面板才生效。", "迁移")) return;
		try {
			const d = await api("/api/migrate/apply", {
				method: "POST",
				body: Object.assign({ source: path }, optState)
			});
			const parts = ["state " + d.state_keys + " 个键", "运行记录 " + d.runs_rows + " 行"];
			if (d.tasks_rows) parts.push("任务 " + d.tasks_rows + " 条");
			if (d.script_jobs_records) parts.push("脚本任务 " + d.script_jobs_records + " 个" + (d.script_jobs_missing ? "（" + d.script_jobs_missing + " 个文件缺失没搬）" : ""));
			if (d.runs_history_rows) parts.push("历史运行 " + d.runs_history_rows + " 条");
			if (d.notify_channels) parts.push("通知渠道 " + d.notify_channels + " 条（默认停用）");
			if (d.tasks_kept) parts.push(d.tasks_kept + " 条任务目标里已有、保留了你现在的设置");
			if (d.script_jobs_kept) parts.push(d.script_jobs_kept + " 个脚本文件已有、没覆盖");
			if (d.script_jobs_bad_name) parts.push(d.script_jobs_bad_name + " 个脚本文件名不合 0.4 规则没搬");
			if (d.plugin_data_files) parts.push("插件配置 " + d.plugin_data_files + " 个文件");
			if (d.scripts_files) parts.push("脚本文件 " + d.scripts_files + " 个");
			if (d.adopted_token) parts.push("旧令牌已接过");
			notify("迁移完成：" + parts.join("、") + (d.snapshot ? "（快照 " + d.snapshot.split("/").pop() + "）" : "") + "。重启面板后生效", "ok");
		} catch (e) {
			notify(e instanceof Unauthorized ? "需要令牌" : e.message || "迁移失败", "err");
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
		const key = p.name + "\0" + hook;
		if (state.panelHooksDone.has(key)) continue;
		const path = "/plugins/" + encodeURIComponent(p.name) + "/" + String(hook).replace(/^\/+/, "");
		// 先占位：钩子可能跑几秒，期间 refresh 每 5s 一次，不能叠着发。
		state.panelHooksDone.add(key);
		try {
			await api(path, { method: "POST" });
		} catch (e) {
			const n = (state.panelHookTries.get(key) || 0) + 1;
			state.panelHookTries.set(key, n);
			// 「插件正忙」不重试：钩子本身把插件占住了，重试只会再排 8 秒队、
			// 再刷一条 502 —— 插件慢是它自己的事，等下次打开面板再说。
			const busy = e && (e.code === "plugin_busy" || /正忙|没有响应/.test(e.message || ""));
			if (busy) state.panelHooksDone.add(key);
			else if (n < 3) state.panelHooksDone.delete(key);
			console.warn("panel-open hook failed:", p.name, e && e.message ? e.message : e);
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
async function checkUpdate(force) {
	try {
		const d = await api("/api/update/check" + (force ? "?force=1" : ""));
		state.update = d || {};
	} catch (e) {
		// 还没登录/没令牌时是 401：这不是「查不到」，别看人一眼就报错
		state.update = e instanceof Unauthorized ? { current: state.version } : {
			current: state.version,
			error: e.message || "查不到最新版本"
		};
	}
	renderUpdate();
	maybePromptUpdate();
	return state.update;
}
/// 顶栏那个 pill + 设置页那块，都从这一处渲染。
function renderUpdate() {
	const u = state.update || {};
	const job = state.updateJob || { phase: "idle" };
	const pillBtn = $("update-pill");
	if (pillBtn) {
		const panelShow = !!u.show || [
			"ready",
			"draining",
			"restarting",
			"downloading"
		].includes(job.phase);
		const ui = state.uiLatest || {};
		const uiNew = !panelShow && ui.available && ui.version !== ((state.ui || {}).version || "");
		const show = panelShow || uiNew;
		pillBtn.classList.toggle("hidden", !show);
		if (show) {
			const label = pillBtn.querySelector(".label");
			if (!label) return;
			if (job.phase === "ready") {
				label.textContent = "更新就绪 " + (job.version || "");
				pillBtn.dataset.tip = "已下载并校验，点进去选择「重启以更新」或「稍后」";
			} else if (job.phase === "draining") {
				label.textContent = "更新等待中";
				pillBtn.dataset.tip = "已停止接新任务，正在等当前任务和排队任务收尾";
			} else if (job.phase === "downloading") {
				label.textContent = "下载更新中";
				pillBtn.dataset.tip = "正在按本机平台下载并校验";
			} else if (job.phase === "restarting") {
				label.textContent = "更新切换中";
				pillBtn.dataset.tip = "任务已收尾，正在换二进制并重启";
			} else if (panelShow) {
				label.textContent = "有新版本 " + (u.latest || "");
				pillBtn.dataset.tip = "当前 " + (u.current || state.version) + " → " + u.latest;
			} else {
				label.textContent = "有新界面 " + ui.version;
				pillBtn.dataset.tip = "界面包 " + ui.version + "（只换前端，不重启）· 点开到设置 → 界面里一键应用";
			}
		}
	}
	const cur = $("update-current");
	if (cur) cur.textContent = u.current || state.version || "—";
	const st = $("update-status");
	if (st) {
		if (job.phase === "downloading") st.textContent = "正在下载并校验更新包…";
		else if (job.phase === "ready") st.textContent = "更新包已就绪：" + (job.version || "?") + "（等确认重启）";
		else if (job.phase === "draining") st.textContent = updateDrainText(job);
		else if (job.phase === "restarting") st.textContent = "任务已收尾，正在切换二进制并重启…";
		else if (job.phase === "failed") st.textContent = "更新失败：" + (job.error || "未知原因");
		else if (u.error) st.textContent = "查不到最新版本（" + u.error + "）";
		else if (u.has_update) st.textContent = "有新版 " + u.latest + "（当前 " + (u.current || state.version) + "）" + (u.skipped ? " · 已设为不再提示" : "");
		else if (u.latest) st.textContent = "已是最新（" + u.latest + "）";
		else st.textContent = "";
	}
	const box = $("update-box");
	if (!box) return;
	clear(box);
	if (job.phase === "ready") {
		const p = el("p", "settings-note", "更新包 " + (job.version || "?") + " 已下载并" + (job.verified ? "通过 sha256 校验" : "暂存（未校验：" + (job.verify_note || "发布方未提供校验值") + "）") + "。" + "确认后先停止接收新任务，等在途和已排队任务收尾，再换二进制并重启。");
		const bar = el("div", "cfg-inline");
		const go = el("button", "btn btn-sm btn-primary", "重启以更新");
		go.type = "button";
		go.addEventListener("click", restartUpdate);
		const later = el("button", "btn btn-sm", "稍后");
		later.type = "button";
		later.addEventListener("click", () => {
			notify("更新包已暂存，之后可随时回来点「重启以更新」", "ok");
		});
		bar.append(go, later);
		box.append(p, bar);
		return;
	}
	if (job.phase === "draining") {
		const p = el("p", "settings-note", updateDrainText(job));
		const bar = el("div", "cfg-inline");
		const cancel = el("button", "btn btn-sm", "取消更新");
		cancel.type = "button";
		cancel.addEventListener("click", cancelUpdate);
		bar.append(cancel);
		box.append(p, bar);
		if ((job.active_tasks || []).length) {
			box.append(el("pre", "update-notes", "正在收尾：\n" + job.active_tasks.join("\n")));
		}
		return;
	}
	if (job.phase === "restarting" || job.phase === "downloading") {
		box.append(el("p", "settings-note", job.phase === "restarting" ? "所有任务已收尾，正在切换并重启。页面会自动重连。" : "正在按面板所在主机下载更新包并校验，请稍等。"));
		return;
	}
	if (job.phase === "failed") {
		const p = el("p", "settings-note", "更新失败：" + (job.error || "未知原因") + "。旧面板仍在运行。");
		const bar = el("div", "cfg-inline");
		if (u.has_update && !u.skipped) {
			const retry = el("button", "btn btn-sm btn-primary", "重新下载");
			retry.type = "button";
			retry.addEventListener("click", () => downloadUpdate(retry));
			bar.append(retry);
		}
		if (job.version) {
			const retryInstall = el("button", "btn btn-sm", "重试安装暂存包");
			retryInstall.type = "button";
			retryInstall.addEventListener("click", restartUpdate);
			bar.append(retryInstall);
		}
		box.append(p, bar);
		return;
	}
	// 本机就有构建产物时，先给「用本地构建」—— 自己编译的那台机器不该传上 GitHub 再下回来。
	const local = Array.isArray(u.local) ? u.local.filter((x) => x && x.path) : [];
	if (local.length) {
		const fresh = local.filter((x) => x.version && x.version !== (u.current || state.version));
		const box2 = el("div", "cfg-inline");
		for (const cand of (fresh.length ? fresh : local).slice(0, 3)) {
			const b = el("button", "btn btn-sm btn-primary", "用本地构建" + (cand.version ? " " + cand.version : ""));
			b.type = "button";
			b.dataset.tip = cand.path + (cand.bytes ? "（" + humanBytes(cand.bytes) + "）" : "");
			b.addEventListener("click", () => stageLocal(cand.path, cand.version, b));
			box2.append(b);
		}
		const note = el("p", "settings-note", "本机有构建产物：直接拿它更新，不走 GitHub。" + "选中后同样先暂存、再排水、最后换二进制。");
		box.append(note, box2);
	}
	if (u.has_update && !u.skipped) {
		const p = el("p", "settings-note", "新版 " + u.latest + " 已发布。先下载并校验，再选择「重启以更新」或「稍后」；" + "重启时会等当前任务和排队任务收尾，不会硬切。按本机平台挑包，不看浏览器。");
		const bar = el("div", "cfg-inline");
		const dl = el("button", "btn btn-sm", local.length ? "从 GitHub 下载" : "下载更新");
		dl.type = "button";
		dl.addEventListener("click", () => downloadUpdate(dl));
		const go = el("button", "btn btn-sm", "打开下载页");
		go.type = "button";
		if (u.url) go.addEventListener("click", () => window.open(u.url, "_blank", "noopener"));
		else go.disabled = true;
		const skip = el("button", "btn btn-sm", "不再提示这个版本");
		skip.type = "button";
		skip.addEventListener("click", () => skipUpdate(u.latest));
		bar.append(dl, go, skip);
		box.append(p, bar);
		// 说明正文：优先用**内置 CHANGELOG**（和二进制同版本，离线可读），退回 GitHub 的
		// Release body。以前是 <pre> 原样贴 —— 一行 `**Full Changelog**: <compare 链接>`
		// 就是这么显示出来的（2026-12-02 用户：更新都没日志了）。现在走和「更新内容」弹窗
		// 同一套最小 Markdown 渲染，粗体/列表/代码都能看。
		const doc = String(u.notes_latest || u.notes || "").trim();
		if (doc) {
			const wrap = el("div", "update-notes");
			renderChangelog(wrap, doc);
			box.append(wrap);
		}
	}
	// 首页那块与设置页共用同一份 state：每次渲染都同步，别让两处说法打架。
	renderDashUpdate();
}
function updateDrainText(job) {
	const parts = [];
	if ((job.active_tasks || []).length) parts.push("正在收尾 " + job.active_tasks.length + " 项");
	if ((job.loading_plugins || []).length) parts.push("加载插件 " + job.loading_plugins.join("、"));
	if (job.queued_runs) parts.push("已排队 " + job.queued_runs + " 条");
	if (job.active_scripts) parts.push("脚本 " + job.active_scripts + " 个");
	return parts.length ? "已停止接收新任务，等待" + parts.join(" · ") : "任务已收尾，准备切换并重启…";
}
/// 首页的「版本更新」块：有新版 / 本地有构建 / 更新包已就绪 / 正在排水时出现。
///
/// 为什么不只在顶栏放个 pill：pill 只说明「有事」，用户还得自己找过去。
/// 首页这块直接给结论、动作和「更新内容」入口（日志编进二进制，离线可读）。
function renderDashUpdate() {
	const panel = $("dash-update");
	if (!panel) return;
	const u = state.update || {};
	const job = state.updateJob || { phase: "idle" };
	const local = Array.isArray(u.local) ? u.local.filter((x) => x && x.path) : [];
	const localNew = local.filter((x) => x.version && String(x.version) !== String(u.current || state.version));
	const hasNews = !!u.has_update || localNew.length > 0 || [
		"ready",
		"draining",
		"restarting",
		"downloading",
		"failed"
	].includes(job.phase);
	panel.classList.toggle("hidden", !hasNews);
	if (!hasNews) return;
	const chip = $("dash-update-chip");
	if (chip) {
		chip.textContent = job.phase === "draining" ? "等待任务收尾" : job.phase === "restarting" ? "正在切换" : job.phase === "downloading" ? "下载中" : job.phase === "ready" ? "已就绪 " + (job.version || "") : job.phase === "failed" ? "更新失败" : u.has_update ? "新版 " + (u.latest || "") : "本地有新构建";
	}
	const body = $("dash-update-body");
	if (!body) return;
	clear(body);
	const line = (text) => el("p", "settings-note", text);
	const actions = el("div", "cfg-inline");
	if (job.phase === "draining" || job.phase === "restarting" || job.phase === "downloading") {
		body.append(line(updateDrainText(job)));
		const more = el("button", "btn btn-sm", "去设置里看");
		more.type = "button";
		more.addEventListener("click", gotoUpdatePanel);
		actions.append(more);
	} else if (job.phase === "ready") {
		body.append(line("更新包 " + (job.version || "") + " 已就绪，点一下就重启并换上（会先等任务收尾）。"));
		const go = el("button", "btn btn-sm btn-primary", "重启以更新");
		go.type = "button";
		go.addEventListener("click", restartUpdate);
		const later = el("button", "btn btn-sm", "稍后");
		later.type = "button";
		later.addEventListener("click", () => notify("更新包已暂存，之后可随时回来", "ok"));
		actions.append(go, later);
	} else if (job.phase === "failed") {
		body.append(line("上次更新没成：" + (job.error || "未知原因") + "。旧面板还在跑。"));
		const go = el("button", "btn btn-sm", "去设置里重试");
		go.type = "button";
		go.addEventListener("click", gotoUpdatePanel);
		actions.append(go);
	} else if (localNew.length) {
		const cand = localNew[0];
		body.append(line("本机有更新的构建 " + (cand.version || "") + "（" + cand.path + "），可以直接换上，不必走 GitHub。"));
		const go = el("button", "btn btn-sm btn-primary", "用本地构建更新");
		go.type = "button";
		go.addEventListener("click", () => stageLocal(cand.path, cand.version, go));
		actions.append(go);
	} else if (u.has_update) {
		body.append(line("新版 " + (u.latest || "") + " 已发布（当前 " + (u.current || state.version) + "）。"));
		const go = el("button", "btn btn-sm btn-primary", "去更新");
		go.type = "button";
		go.addEventListener("click", gotoUpdatePanel);
		actions.append(go);
	}
	const log = el("button", "btn btn-sm", "更新内容");
	log.type = "button";
	log.addEventListener("click", () => {
		const want = (u.latest || job.version || state.version || "").replace(/^v/, "");
		const picked = pickChangelog(want);
		const note = picked.text && !picked.exact ? "没有 " + (want || "这一版") + " 的单独说明，下面是 " + (picked.version || "上一版") + " 的：" : null;
		openChangelog("更新内容 " + (picked.version || want || ""), picked.text, note);
	});
	actions.append(log);
	body.append(actions);
}
/** 从一段更新日志里取它自己的版本号（首行形如 0.9.7（2026-11-29））。 */
function changelogVersionOf(text) {
	const first = String(text || "").trim().split("\n")[0] || "";
	const m = /^(\d+\.\d+\.\d+)/.exec(first);
	return m ? m[1] : "";
}
/** 挑一段与目标版本对得上的说明；对不上就返回它的真实版本，让调用方标出来。 */
function pickChangelog(version) {
	const u = state.update || {};
	const want = String(version || "").replace(/^v/, "");
	const cur = String(u.notes_current || "").trim();
	if (cur && changelogVersionOf(cur) === want) return {
		text: cur,
		version: want,
		exact: true
	};
	const latest = String(u.notes_latest || "").trim();
	const lv = changelogVersionOf(latest);
	if (latest) return {
		text: latest,
		version: lv,
		exact: lv === want
	};
	const fallback = cur || latest;
	return {
		text: fallback,
		version: changelogVersionOf(fallback),
		exact: false
	};
}
/**
* 更新日志弹窗：正文是 CHANGELOG 的一段，做最小 Markdown 渲染。
*
* 以前用 pre 原样贴：**粗体** 和反引号代码在纯文本里就是一堆符号，像没排完版（2026-11-29 截图）。
* 只认三种：## 标题、- 列表、**粗体** / 反引号代码。不 innerHTML、不外链。
*/
function renderChangelogBody(box, text, note) {
	clear(box);
	const body = String(text || "").trim();
	if (note) box.append(el("p", "changelog-note", note));
	if (!body) {
		box.append(el("p", "changelog-note", "这一版没有单独的更新说明。"));
	} else {
		const doc = el("div", "changelog-doc");
		renderChangelog(doc, body);
		box.append(doc);
	}
}
function openChangelog(title, text, note) {
	const box = $("changelog-body");
	const t = $("changelog-title");
	if (!box) return;
	if (t) t.textContent = title || "更新内容";
	renderChangelogBody(box, text, note);
	$("changelog").classList.remove("hidden");
}
/** 行级只认 ## 与 - ；行内只认粗体与反引号代码。反引号用 fromCharCode 取，源码里不写它。 */
function renderChangelog(root, text) {
	const TICK = String.fromCharCode(96);
	const re = new RegExp("(\\*\\*[^*]+\\*\\*|" + TICK + "[^" + TICK + "]+" + TICK + ")");
	const inline = (parent, s) => {
		for (const part of String(s).split(re)) {
			if (!part) continue;
			if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
				parent.append(el("strong", "", part.slice(2, -2)));
			} else if (part.length > 2 && part.startsWith(TICK) && part.endsWith(TICK)) {
				parent.append(el("code", "", part.slice(1, -1)));
			} else {
				parent.append(document.createTextNode(part));
			}
		}
	};
	const lines = String(text || "").split("\n");
	let list = null;
	for (const raw of lines) {
		const line = raw.replace(/\s+$/, "");
		if (!line.trim()) {
			list = null;
			continue;
		}
		if (line.startsWith("## ")) {
			list = null;
			root.append(el("h3", "", line.slice(3).trim()));
			continue;
		}
		if (line.startsWith("- ")) {
			if (!list) {
				list = el("ul", "changelog-list");
				root.append(list);
			}
			const li = el("li");
			inline(li, line.slice(2));
			list.append(li);
			continue;
		}
		list = null;
		const p = el("p", "changelog-p");
		inline(p, line);
		root.append(p);
	}
}
/// 检测到有新版本就弹一次：给出更新内容和「立即更新 / 稍后 / 不再提示」。
/// 每个版本只自动弹一次（记在本机）；顶栏 pill 和设置页入口仍保留。
function maybePromptUpdate() {
	const u = state.update || {};
	if (!u.has_update || u.skipped) return;
	const v = String(u.latest || "").replace(/^v/, "");
	if (!v) return;
	let seen = "";
	try {
		seen = localStorage.getItem("panel.update-prompted") || "";
	} catch (_) {
		seen = "";
	}
	if (seen === v) return;
	try {
		localStorage.setItem("panel.update-prompted", v);
	} catch (_) {}
	const picked = pickChangelog(v);
	const meta = "当前 " + (u.current || state.version || "?") + " → " + v;
	const note = picked.text && !picked.exact ? meta + "；没有 " + v + " 的单独说明，下面是 " + (picked.version || "上一版") + " 的：" : meta;
	const title = $("update-prompt-title");
	if (title) title.textContent = "发现新版本 " + v;
	const box = $("update-prompt-body");
	if (!box) return;
	renderChangelogBody(box, picked.text, note);
	const now = $("update-prompt-now");
	if (now) now.onclick = () => {
		$("update-prompt")?.classList.add("hidden");
		downloadUpdate(null);
	};
	const skip = $("update-prompt-skip");
	if (skip) skip.onclick = () => {
		$("update-prompt")?.classList.add("hidden");
		skipUpdate(v);
	};
	$("update-prompt")?.classList.remove("hidden");
}
/** 用本机已有的二进制暂存更新（自己构建的那台机器走这条，不绕 GitHub）。 */
async function stageLocal(path, version, btn) {
	if (btn) {
		btn.disabled = true;
		btn.textContent = "暂存中…";
	}
	state.updateJob = { phase: "downloading" };
	renderUpdate();
	try {
		const d = await api("/api/update/local", {
			method: "POST",
			body: { path }
		});
		state.updateJob = d;
		renderUpdate();
		const ok = await panelConfirm({
			title: "本地构建已就绪 " + (d.version || version || ""),
			text: "已从 " + (d.src || path) + " 暂存（sha256 " + String(d.sha256 || "").slice(0, 12) + "…）。\n\n" + "重启以更新：先停收新任务，等在途和已排队任务收尾，再换二进制并重启。\n" + "稍后：不动正在运行的面板，暂存文件留在 data/updates/。",
			okLabel: "重启以更新",
			cancelLabel: "稍后"
		});
		if (ok) await restartUpdate();
		else notify("本地构建已暂存，之后可随时回来点「重启以更新」", "ok");
	} catch (e) {
		state.updateJob = {
			phase: "failed",
			error: e.message || "暂存失败"
		};
		renderUpdate();
		notify(e.message || "暂存失败", "err");
	} finally {
		if (btn && btn.isConnected) {
			btn.disabled = false;
			btn.textContent = "用本地构建" + (version ? " " + version : "");
		}
	}
}
/** 更新阶段一：只下载、校验、暂存；完成后问用户什么时候重启。 */
async function downloadUpdate(btn) {
	if (btn) {
		btn.disabled = true;
		btn.textContent = "下载中…";
	}
	state.updateJob = { phase: "downloading" };
	renderUpdate();
	try {
		const d = await api("/api/update/apply", { method: "POST" });
		state.updateJob = d;
		renderUpdate();
		const ok = await panelConfirm({
			title: "更新已就绪 " + (d.version || ""),
			text: "更新包已下载并" + (d.verified ? "通过 sha256 校验" : "暂存（未校验：" + (d.verify_note || "发布方未提供校验值") + "）") + "。\n\n" + "点「重启以更新」后会先停止接收新任务，等在途和已排队任务跑完，再自动切换并重启。\n" + "点「稍后」不会改动正在运行的面板，更新包会保留。",
			okLabel: "重启以更新",
			cancelLabel: "稍后"
		});
		if (ok) await restartUpdate();
		else notify("更新包已暂存，之后可随时回来点「重启以更新」", "ok");
	} catch (e) {
		state.updateJob = {
			phase: "failed",
			error: e.message || "下载失败"
		};
		renderUpdate();
		notify(e.message || "更新失败", "err");
	} finally {
		if (btn && btn.isConnected) {
			btn.disabled = false;
			btn.textContent = "下载更新";
		}
	}
}
/** 更新阶段二：确认安装。后台排水，页面每秒拉状态；切进程后自动探活。 */
async function restartUpdate() {
	if (state.updateWatching) return;
	state.updateWatching = true;
	const want = String((state.updateJob || {}).version || (state.update || {}).latest || "").replace(/^v/, "");
	try {
		const d = await api("/api/update/restart", { method: "POST" });
		state.updateJob = d;
		renderUpdate();
		notify("已停止接收新任务，正在等当前任务收尾", "ok");
		// 排水可能比 30 秒长得多（8 个号串行跑是常态），所以按状态循环，不设短超时。
		for (;;) {
			await new Promise((r) => setTimeout(r, 1e3));
			let job;
			try {
				job = await api("/api/update/status");
			} catch (_) {
				continue;
			}
			state.updateJob = job;
			renderUpdate();
			if (job.phase === "ready") {
				notify("已取消更新，面板继续运行", "ok");
				return;
			}
			if (job.phase === "failed") {
				notify(job.error || "更新失败", "err");
				return;
			}
			if (job.phase === "restarting") break;
			if (job.phase === "idle") {
				// 轮询刚好跨过 exec，落到了新进程：不再等旧状态，直接探活。
				try {
					await refresh();
					if (!want || String(state.version).replace(/^v/, "") === want) {
						notify("已更新到 " + state.version, "ok");
						return;
					}
				} catch (_) {}
			}
		}
		notify("任务已收尾，正在重启，页面会自动重连…", "ok");
		for (let i = 0; i < 120; i += 1) {
			await new Promise((r) => setTimeout(r, 1e3));
			// 切换阶段也可能在 commit 失败时回到 failed；先看状态，别把它误报成「进程没回来」。
			try {
				const job = await api("/api/update/status");
				state.updateJob = job;
				renderUpdate();
				if (job.phase === "failed") {
					notify(job.error || "更新失败", "err");
					return;
				}
				if (job.phase === "ready") {
					notify("更新已取消，面板继续运行", "ok");
					return;
				}
			} catch (_) {}
			try {
				await refresh();
				if (!want || String(state.version).replace(/^v/, "") === want) {
					notify("已更新到 " + state.version, "ok");
					return;
				}
			} catch (_) {}
		}
		notify("进程还没回来，请稍后手动刷新页面", "err");
	} catch (e) {
		notify(e.message || "更新失败", "err");
		try {
			state.updateJob = await api("/api/update/status");
			renderUpdate();
		} catch (_) {}
	} finally {
		state.updateWatching = false;
	}
}
async function cancelUpdate() {
	try {
		const d = await api("/api/update/cancel", { method: "POST" });
		state.updateJob = d;
		renderUpdate();
		notify("已取消更新，恢复接收新任务", "ok");
	} catch (e) {
		notify(e.message || "取消失败", "err");
	}
}
async function skipUpdate(version) {
	try {
		await api("/api/update/skip", {
			method: "POST",
			body: { version: version || "" }
		});
		state.update = {
			...state.update || {},
			skipped: true,
			show: false
		};
		renderUpdate();
		toast("这个版本不再提示（换版本会重新提示）");
	} catch (e) {
		notify(e.message || "记录失败", "err");
	}
}
/// 点顶栏那个 pill：直接滚到「设置 → 常规」的版本那块，省得用户找。
function gotoUpdatePanel() {
	location.hash = "#settings";
	const tab = document.querySelector("#view-settings [data-tab=general]");
	if (tab) tab.click();
	setTimeout(() => {
		const cur = $("update-current");
		if (cur) cur.scrollIntoView({ block: "center" });
	}, 200);
}
function renderSettings() {
	const cfg = state.config;
	const info = $("settings-info");
	clear(info);
	info.append(kvList([
		["版本", state.version],
		["令牌", state.auth ? "已启用（盐 + PBKDF2 哈希）" : "未启用（只允许绑回环）"],
		["运行时长", humanMs(state.stats && state.stats.uptime_ms)],
		["调度循环", state.stats && state.stats.ticks],
		["默认预算", humanMs(state.stats && state.stats.default_budget_ms)],
		["插件", state.plugins.length + " 个已加载"],
		["任务", state.tasks.length + " 个"]
	]));
	info.append(el("p", "settings-note", "主题在右上角切换，记在本机浏览器；这一页的其它内容都来自引擎实时状态。"));
	// 自启动：只给命令，不给按钮。装自启动要动 launchd / systemd / 计划任务，属于
	// 「出了事得能自己修」的操作，留在命令行里才有原始输出可看。
	const win = state.os === "windows";
	info.append(el("h3", "settings-sub", "开机自启动"));
	info.append(el("p", "settings-note", win ? "由命令行安装（Windows 用计划任务：登录时启动；`service print` 会打印出要跑的 schtasks 命令）：" : "由命令行安装（macOS 用 launchd，Linux 用 systemd --user）："));
	info.append(el("pre", "settings-code", [
		"panel service print      # 干跑：打印将要写入的单元文件",
		"panel service install    # 写入并启用",
		"panel service status     # 装没装、系统认不认",
		"panel service uninstall  # 卸载"
	].join("\n")));
	renderUiPack();
	const sec = $("settings-security");
	clear(sec);
	sec.append(kvList([
		["面板令牌", state.auth ? "已启用" : "未启用"],
		["暴露面", state.auth ? "需要令牌才能调用 API" : "只允许绑回环 + 回环 Host 头"],
		["写接口", "要求 x-panel: 1 请求头（防 CSRF）"],
		["插件", "视为可信代码：能读写数据库、发 HTTP、读配置"]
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
		["配置大小", cfg ? cfg.exists ? humanBytes(cfg.bytes) + " / 上限 " + humanBytes(cfg.max_bytes) : "缺文件（= 空配置）" : "—"],
		["删除回收站", cfg && cfg.trash_dir],
		["顶层键", cfg && cfg.keys && cfg.keys.length ? cfg.keys.join("、") : "（无）"]
	]));
	const keep = state.retention;
	dat.append(el("p", "settings-note", "删掉的插件文件会进 trash 目录，需要时可以从那里捞回来。"));
	if (keep) {
		dat.append(el("p", "settings-note", "运行记录保留最近 " + keep.runs_keep + " 条；日志上限 " + keep.logs_keep + " 条，到顶一次回落到 " + (keep.logs_keep_low || Math.floor(keep.logs_keep / 2)) + " 条（可在「配置」里改），每小时检查一次（不落整点）。只删最旧的，不归档。"));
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
	dat.append(el("p", "settings-note backup-note", "备份 = 配置 + 插件源码 + 脚本（含排程）。不含运行记录、日志，也不含任务状态" + "（暂停、摘要、改过的计划、提前量）—— 那些在数据库里，要连库一起备份用终端：" + "panel-llrt backup --out 备份.bk --with-db。恢复只增/覆盖，不删除。"));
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
	const li = (parts) => {
		const li = el("li", "");
		for (const p of parts) li.append(p);
		return li;
	};
	steps.append(li([el("code", "", "panel-llrt keygen"), " 生成一对密钥（私钥自己收着）"]), li([el("code", "", "panel-llrt backup --out 备份.bk --encrypt-to <公钥>"), " 加密导出"]), li([el("code", "", "panel-llrt backup --out 备份.bk --with-db"), " 连数据库一起（运行历史 + 任务状态；恢复要在面板停止时做）"]), li([el("code", "", "panel-llrt restore --in 备份.bk --secret <私钥>"), " 恢复"]));
	plain.append(steps, "私钥故意不进 HTTP。");
	dat.append(plain);
}
// ---------------------------------------------------------------- 通知
async function loadNotifications() {
	try {
		const d = await api("/api/notifications");
		state.notify = d;
		renderNotify();
	} catch (e) {}
}
function renderNotify() {
	const d = state.notify || {
		unread: 0,
		items: []
	};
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
function toggleNotify(force) {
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
async function markRead(ids) {
	try {
		const d = await api("/api/notifications/read", {
			method: "POST",
			body: ids ? { ids } : {}
		});
		const set = new Set(ids || []);
		state.notify = {
			unread: d.unread || 0,
			items: (state.notify.items || []).map((n) => ids === null || n.id !== undefined && set.has(n.id) ? Object.assign({}, n, { read: true }) : n)
		};
		renderNotify();
		return true;
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "标记已读失败", "err");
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
		setTimeout(() => URL.revokeObjectURL(url), 4e3);
		notify("已导出备份（" + (d.plugins || []).length + " 插件 / " + (d.scripts || []).length + " 脚本）", "ok");
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "导出失败", "err");
	}
}
async function importBackup(file) {
	const text = await file.text();
	let data;
	try {
		data = JSON.parse(text);
	} catch (e) {
		notify("这个文件不是合法 JSON", "err");
		return;
	}
	const ok = await askConfirm("用备份覆盖同名插件、脚本和配置？备份里没有的东西不会被删除。", "恢复");
	if (!ok) return;
	try {
		const r = await api("/api/backup", {
			method: "POST",
			body: data
		});
		const bad = [...r.plugins || [], ...r.scripts || []].filter((x) => x.loaded === false || x.ok === false);
		notify("已恢复 " + (r.plugins || []).length + " 个插件、" + (r.scripts || []).length + " 个脚本" + (bad.length ? "（" + bad.length + " 个有问题，看日志）" : ""));
		await refresh();
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "恢复失败", "err");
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
function pluginWebMissing(name) {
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
	for (const p of state.plugins || []) {
		if (!p || off.has(p.name)) continue;
		// 运行期注册的 sidebar 优先；没有就用清单里的 nav（/api/state 每个插件都带 manifest）。
		const nav = p.nav && p.nav.title ? p.nav : p.manifest && p.manifest.nav || null;
		if (!nav || !nav.title) continue;
		out.push({
			name: p.name,
			nav
		});
		seen.add(p.name);
	}
	for (const f of state.files || []) {
		if (!f || !f.nav || !f.nav.title || seen.has(f.name)) continue;
		if (off.has(f.name)) continue;
		out.push({
			name: f.name,
			nav: f.nav
		});
		seen.add(f.name);
	}
	return out.sort((a, b) => a.nav.order - b.nav.order || String(a.nav.title).localeCompare(String(b.nav.title), "zh"));
}
const PLUGIN_ICON = "<svg class=\"ico\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.7\" " + "stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"2\"/>" + "<path d=\"M3 9h18M8 4v5\"/></svg>";
function renderPluginNav() {
	const box = $("nav-plugins");
	const list = $("nav-plugin-list");
	if (!box || !list) return;
	const items = pluginEntries();
	if (sameAsLast("plugin-nav", [items, state.view])) return;
	box.classList.toggle("hidden", items.length === 0);
	list.textContent = "";
	for (const p of items) {
		const a = document.createElement("a");
		a.className = "nav-item";
		a.href = "#plugin:" + p.name;
		a.dataset.pluginView = p.name;
		a.innerHTML = PLUGIN_ICON;
		const span = document.createElement("span");
		span.textContent = p.nav.title;
		a.append(span);
		if (pluginWebMissing(p.name)) {
			a.classList.add("nav-item-warn");
			a.title = "界面文件缺失（缺 " + p.name + ".webui）：重装这个插件即可恢复";
			span.append(el("span", "nav-warn-dot", "缺界面"));
		}
		if (state.view === "plugin:" + p.name) a.setAttribute("aria-current", "page");
		// ⚠ 只改 hash，**不许** preventDefault + 直接 setView：
		//   主导航全靠 hashchange 切换，而这里原来绕过它 —— hash 停在旧页面上，
		//   从插件页点「仪表盘」（href="#dashboard"）时 hash 没变、没有事件，界面就赖着不动
		//   （先切到别的页再点才好）。交给 hash：已经在这一格上时浏览器不发事件，正好 no-op；
		//   顺带浏览器的前进/后退对插件页也算数了。
		a.addEventListener("click", () => {
			location.hash = "plugin:" + p.name;
		});
		list.append(a);
	}
}
/** 当前主题（iframe 里要跟它一致）。 */
function currentTheme() {
	return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}
/** 切主题时通知内嵌的插件页（没有监听也无害）。 */
function pushThemeToFrame() {
	const f = $("plugin-frame");
	if (!f || !f.contentWindow) return;
	try {
		f.contentWindow.postMessage({
			type: "panel-theme",
			theme: currentTheme()
		}, location.origin);
	} catch {}
}
/** 打开某个插件的界面：同一个 iframe 复用，避免来回切时反复重建文档。 */
function openPluginView(name) {
	const f = $("plugin-frame");
	if (!f) return;
	// 尾斜杠别漏：插件页的 style.css / boot.js 是相对路径（见 src/web.rs 的 plugin_webui_redirect）
	const want = "/plugins/" + encodeURIComponent(name) + "/?embed=1&theme=" + currentTheme();
	// 判据看 iframe **当前真正所在的地址**，不看 src 属性：插件页（或错误页）自己导航过之后，
	// src 属性还停在老值上 —— 只看 src 就永远不重新加载，用户再点这个插件还是眼前那个错页面
	// （错误页「回面板首页」把 iframe 导航到 /，于是面板套面板）。
	let cur = "";
	try {
		const w = f.contentWindow;
		if (w) cur = w.location.pathname + w.location.search;
	} catch {
		cur = f.getAttribute("src") || "";
	}
	const onPlugin = cur.indexOf("/plugins/") === 0;
	// 主题变了但插件没变：只补一个 postMessage，不重新加载（省一次首屏）
	if (onPlugin && cur.split("&theme=")[0] === want.split("&theme=")[0]) {
		pushThemeToFrame();
	} else {
		f.setAttribute("src", want);
	}
}
/** 插件界面把**自己的 iframe** 导航到面板的页面时（错误页的「回面板首页」、
*  插件里写的「回面板」链接），把这次导航提到最外层 —— 「面板套面板」永远不是用户要的。
*  错误页那边已经加了 target="_top"；这里兜住其它路子。 */
function guardPluginFrame() {
	const f = $("plugin-frame");
	if (!f) return;
	f.addEventListener("load", () => {
		try {
			const w = f.contentWindow;
			if (!w) return;
			const u = w.location;
			if (u.origin !== location.origin) return;
			if (u.pathname.indexOf("/plugins/") === 0 || u.pathname === "blank") return;
			const to = u.pathname + u.search + u.hash;
			// 用 replace 而不是 assign：别在历史里留一条「面板里的面板」
			location.replace(to);
		} catch {}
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
const FILES = {
	data: null,
	busy: false
};
const FILES_AREAS = [
	{
		key: "plugins",
		title: "插件目录",
		what: "插件本体、清单、界面"
	},
	{
		key: "scripts",
		title: "脚本目录",
		what: "脚本文件（单文件跑的）"
	},
	{
		key: "trash",
		title: "回收站",
		what: "删掉的插件与脚本，能恢复"
	}
];
async function loadFiles() {
	const box = $("files-areas");
	if (!box) return;
	if (!FILES.data) {
		clear(box);
		box.append(el("p", "settings-note", "正在读目录…"));
	}
	try {
		const d = await api("/api/files");
		FILES.data = d.files || null;
		renderFiles();
	} catch (e) {
		clear(box);
		box.append(el("p", "settings-note", "读不到：" + (e.message || e)));
	}
}
function renderFiles() {
	const box = $("files-areas");
	if (!box) return;
	const data = FILES.data;
	clear(box);
	if (!data) return;
	// 顶部合计：三个目录加起来多少
	const all = [
		"plugins",
		"scripts",
		"trash"
	].reduce((n, k) => n + ((data[k] || {}).bytes || 0), 0);
	const total = $("files-total");
	if (total) total.textContent = "共 " + humanBytes(all);
	for (const area of FILES_AREAS) {
		const sec = data[area.key] || {
			items: [],
			bytes: 0,
			dir: ""
		};
		const items = sec.items || [];
		const panel = el("section", "panel files-area");
		const head = el("header", "panel-head");
		head.append(el("h2", "", area.title));
		head.append(el("span", "chip", items.length + " 项 · " + humanBytes(sec.bytes || 0)));
		const acts = el("div", "head-actions");
		// 「清理可清理的 N 项」：只对**面板判定为残留**的那些动手，正常插件一个都不碰。
		const stale = items.filter((x) => x.removable && area.key !== "trash");
		if (area.key === "trash") {
			if (items.length) {
				const b = el("button", "btn btn-sm btn-danger", "清空回收站（" + items.length + "）");
				b.type = "button";
				b.addEventListener("click", () => purgeAllTrash(items));
				acts.append(b);
			}
		} else if (stale.length) {
			const b = el("button", "btn btn-sm", "清理残留（" + stale.length + " 项 · " + humanBytes(stale.reduce((n, x) => n + x.bytes, 0)) + "）");
			b.type = "button";
			b.title = "只清面板判定为残留的：旧形状拷贝、备份、孤儿清单、缓存目录";
			b.addEventListener("click", () => cleanupStale(area.key, stale));
			acts.append(b);
		}
		if (acts.childElementCount) head.append(acts);
		panel.append(head);
		const body = el("div", "panel-body");
		// 目录路径单独一个 class：手机上它是「一长串没有空格的路径」，不折行就横向溢出
		// （mobile-check 在 390 视口上量到 332 > 294，报的就是这一行）。
		body.append(el("p", "settings-note files-dir", sec.dir + "（" + area.what + "）"));
		if (!items.length) {
			body.append(el("p", "settings-note", area.key === "trash" ? "回收站是空的。" : "这个目录是空的。"));
		} else {
			const wrap = el("div", "table-wrap");
			const t = el("table", "table");
			const thead = el("thead");
			const hr = el("tr");
			for (const h of [
				"名字",
				"形状",
				"大小",
				"修改时间",
				"操作"
			]) hr.append(el("th", "", h));
			thead.append(hr);
			t.append(thead);
			const tb = el("tbody");
			for (const it of items) tb.append(fileRow(area.key, it));
			t.append(tb);
			wrap.append(t);
			body.append(wrap);
		}
		panel.append(body);
		box.append(panel);
	}
}
function fileRow(areaKey, it) {
	const tr = el("tr");
	tr.dataset.name = it.name;
	// 名字：残留的加个小字理由，正常的不加（否则一屏全是字）
	const nameTd = el("td", "mono");
	nameTd.append(el("span", "", it.name));
	if (it.note) nameTd.append(el("div", "settings-note", it.note));
	tr.append(nameTd);
	const kindTd = el("td");
	kindTd.append(el("span", "chip" + (it.removable ? " chip-warn" : ""), it.kind_label || it.kind));
	tr.append(kindTd);
	tr.append(el("td", "num", humanBytes(it.bytes)));
	const when = el("td", "", it.modified_ms ? relTime(it.modified_ms) : "—");
	if (it.modified_ms) when.title = fmtDateTime(it.modified_ms);
	tr.append(when);
	const op = el("td", "right");
	if (areaKey === "trash") {
		if (it.restore_area) {
			const rb = el("button", "btn btn-sm", "恢复");
			rb.type = "button";
			rb.title = "恢复到 " + it.restore_area + " 目录，原名";
			rb.addEventListener("click", () => restoreTrash(it));
			op.append(rb);
		}
		const pb = el("button", "btn btn-sm btn-danger", "彻底删");
		pb.type = "button";
		pb.disabled = !it.removable;
		pb.addEventListener("click", () => deleteOne("trash", it));
		op.append(pb);
	} else {
		const db = el("button", "btn btn-sm", "删除");
		db.type = "button";
		db.title = "移进回收站（能恢复）";
		db.addEventListener("click", () => deleteOne(areaKey, it));
		op.append(db);
	}
	tr.append(op);
	return tr;
}
async function deleteOne(area, it) {
	const hard = area === "trash";
	const ok = await panelConfirm({
		title: hard ? "彻底删除" : "移进回收站",
		text: hard ? it.name + "（" + humanBytes(it.bytes) + "）会被永久删除，恢复不了。" : it.name + " → 回收站。插件/脚本从目录里消失，需要时能从回收站恢复。",
		okLabel: hard ? "彻底删" : "移进回收站",
		danger: hard
	});
	if (!ok) return;
	await filesPost("/api/files/delete", {
		area,
		name: it.name
	});
}
/** 批量清残留：逐个删，任何一失败就停下并说明（别把「清了一半」显示成全清）。 */
async function cleanupStale(area, stale) {
	const bytes = stale.reduce((n, x) => n + x.bytes, 0);
	const ok = await panelConfirm({
		title: "清理残留",
		text: "要清 " + stale.length + " 项（" + humanBytes(bytes) + "）：" + stale.map((x) => x.name).join("、") + "。它们都是面板判定为「用不上」的旧形状拷贝 / 备份 / 孤儿文件，会进回收站，能恢复。",
		okLabel: "清理",
		danger: true
	});
	if (!ok) return;
	let done = 0;
	for (const it of stale) {
		try {
			await api("/api/files/delete", {
				method: "POST",
				body: {
					area,
					name: it.name
				}
			});
			done++;
		} catch (e) {
			notify("清到 " + it.name + " 停了：" + (e.message || e), "err");
			break;
		}
	}
	if (done) notify("清掉 " + done + " 项（已在回收站）", "ok");
	await loadFiles();
}
async function purgeAllTrash(items) {
	const ok = await panelConfirm({
		title: "清空回收站",
		text: "回收站里 " + items.length + " 项（" + humanBytes(items.reduce((n, x) => n + x.bytes, 0)) + "）会全部永久删除，恢复不了。",
		okLabel: "清空",
		danger: true
	});
	if (!ok) return;
	let done = 0;
	for (const it of items) {
		try {
			await api("/api/files/delete", {
				method: "POST",
				body: {
					area: "trash",
					name: it.name
				}
			});
			done++;
		} catch (e) {
			notify("清到 " + it.name + " 停了：" + (e.message || e), "err");
			break;
		}
	}
	if (done) notify("永久删除 " + done + " 项", "ok");
	await loadFiles();
}
async function restoreTrash(it) {
	try {
		const d = await api("/api/files/restore", {
			method: "POST",
			body: { name: it.name }
		});
		notify("已恢复到 " + (d.area || "?") + " / " + (d.restored || it.name), "ok");
		await loadFiles();
		await refresh();
	} catch (e) {
		notify(e.message || "恢复失败", "err");
	}
}
async function filesPost(path, body) {
	if (FILES.busy) return;
	FILES.busy = true;
	try {
		await api(path, {
			method: "POST",
			body
		});
		await loadFiles();
		await refresh();
	} catch (e) {
		notify(e.message || "操作失败", "err");
		await loadFiles();
	} finally {
		FILES.busy = false;
	}
}
// ---------------------------------------------------------------- 视图
const VIEWS = {
	dashboard: ["仪表盘", "引擎运行状态与最近活动"],
	plugins: ["插件", "已加载的插件与启停操作"],
	scripts: ["脚本", "第三方脚本：sh / node / bun / python3 / php / 二进制…，手动跑或按计划跑"],
	tasks: ["任务", "定时计划、预算与熔断状态"],
	runs: ["运行记录", "每次派发的耗时与结果，点开看这一次的日志"],
	logs: ["日志", "实时日志流（SSE），最多保留 500 条"],
	files: ["文件管理", "插件目录 / 脚本目录 / 回收站：看清占了什么，手动清理"],
	settings: ["设置", "面板信息、配置与安全"]
};
function setView(name) {
	// `plugin:<name>` 是插件自己的界面：一个 iframe，标题用插件注册的那个。
	// `plugin/<name>` 也认（旧版 href 就是斜杠写的，深链进来不能扑空），统一成冒号形式。
	if (typeof name === "string" && name.startsWith("plugin/")) name = "plugin:" + name.slice(7);
	const isPlugin = typeof name === "string" && name.startsWith("plugin:");
	if (!isPlugin) stopDeclaredPage();
	if (!isPlugin && !VIEWS[name]) name = "dashboard";
	state.view = name;
	const viewKey = isPlugin ? "plugin" : name;
	// 进设置页时拉一次"装过哪些界面包"（`/api/state` 只带当前来源）。
	// 放在这里而不是 renderSettings 里：那边每 5 秒轮询都会重跑，会变成请求风暴；
	// 也不靠"上次试过的时间戳"来猜 —— 切页本来就该是最新的一份。
	if (viewKey === "settings") {
		loadUiPack();
		checkUiPackUpdate(false);
	}
	// 切走日志页就把它的 DOM 倒掉：那几百行只在它可见时才有用，
	// 留着就是让隐藏视图替整个页面背一份节点（回来时 renderLogs() 会按 state.logs 重建）。
	if (viewKey !== "logs") {
		const lv = $("logs-view");
		if (lv) clear(lv);
	}
	for (const node of document.querySelectorAll(".view")) {
		node.classList.toggle("hidden", node.dataset.view !== viewKey);
	}
	for (const a of document.querySelectorAll(".nav-item")) {
		const mine = isPlugin ? a.dataset.pluginView === name.slice(7) : a.dataset.view === name;
		if (mine) a.setAttribute("aria-current", "page");
		else a.removeAttribute("aria-current");
	}
	if (isPlugin) {
		const plugin = name.slice(7);
		const entry = pluginEntries().find((p) => p.name === plugin);
		// 没写 .webui/ 但声明了 views/actions 的插件，这一格由**面板**渲染
		// （表单 + 按钮 + 数据块）；有界面的插件照旧走 iframe。
		const declared = useDeclaredPage(plugin);
		const frame = $("plugin-frame");
		const host = $("plugin-declared");
		if (frame) frame.classList.toggle("hidden", declared);
		if (host) host.classList.toggle("hidden", !declared);
		if (declared) renderPluginDeclared(plugin);
		else openPluginView(plugin);
		$("page-title").textContent = entry ? entry.nav.title : plugin;
		$("page-sub").textContent = (declared ? "面板渲染 · " : "插件界面 · ") + plugin;
		document.title = (entry ? entry.nav.title : plugin) + " · 插件面板";
		setSidebar(false);
		return;
	}
	// 换页就收起通知弹层：它挂在顶栏上，留着会挡住新页面的内容。
	const pop = $("notify-pop");
	if (pop && !pop.classList.contains("hidden")) toggleNotify(false);
	if (name === "scripts") {
		loadScripts().then(renderScripts);
	}
	$("page-title").textContent = VIEWS[name][0];
	$("page-sub").textContent = VIEWS[name][1];
	document.title = VIEWS[name][0] + " · 插件面板";
	setSidebar(false);
	if (name === "logs") {
		renderLogs();
		backfillLogs();
	}
	if (name === "runs") {
		loadRunPlugins();
		loadRuns();
	}
	if (name === "dashboard") loadDashboard();
	if (name === "settings") {
		renderSettings();
		loadConfig();
	}
	// 文件管理只在进页面时读一次：它要递归求目录大小（插件目录几百 MB），
	// 塞进 5 秒轮询等于让服务端一直爬盘。
	if (name === "files") loadFiles();
}
// ---------------------------------------------------------------- 数据
async function refresh() {
	// 重入保护：慢网下一次没回来，5 秒后的定时器又发一轮 ——
	// 四个请求叠两层，而且**回来的顺序**不保证，旧的一轮可能把新的覆盖掉。
	if (state.refreshing) return;
	state.refreshing = true;
	try {
		const data = await api("/api/state");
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
		state.version = data.version || "";
		state.updateJob = data.update || { phase: "idle" };
		// 界面资源来源（内置 / 界面包）：设置页那块与插件 min_ui 的解释都靠它
		if (data.ui) state.ui = data.ui;
		// 平台：脚本运行时的默认值、自启动的做法、路径示例都要跟着它变。
		state.os = data.os || "";
		state.tz = data.tz || "";
		globalThis.__panelTz = state.tz;
		// 磁盘余量 + 面板占用（服务端 30 秒缓存好的快照）
		state.disk = data.disk || {};
		// 进程内告警（磁盘满 / 日志写不进库）：每次刷新都重画，数据没了条就自己消失。
		renderAlerts(data.alerts || []);
		state.auth = !!data.auth;
		// 有口令才有「登出」可言；无凭据降级态下按了也没意义，索性不显示。
		$("topbar-logout").classList.toggle("hidden", !state.auth);
		state.loaded = true;
		setText($("version"), "v" + (state.version || "—"));
		setText($("auth-state"), state.auth ? "令牌已启用" : "未启用令牌");
		// 能读到 /api/state 就说明凭据是通的（请求头或会话 cookie），不用再看 state.token
		showGate(false);
		// 没配令牌就没有「登出」这回事（会话卡是给启用令牌的部署看的）
		$("session-card")?.classList.toggle("hidden", !state.auth);
		banner("");
		render();
		// 侧栏的插件入口跟着这一轮状态重画（插件可能刚注册/刚卸载）
		renderPluginNav();
		maybeShowRuntimeGate(data.runtime);
		// 首次成功读到状态后，跑一次「面板已打开」钩子（清单里声明了 on_panel_open 的插件）。
		// 不 await：检查更新是旁路，不能拖住首屏。
		runPanelOpenHooks();
	} catch (e) {
		if (e instanceof Unauthorized) {
			stopPolling();
			showGate(true, state.token ? "口令不对" : "需要登录");
			return;
		}
		banner("读取面板状态失败：" + (e.message || e) + "（自动重试中）");
		setConn(false);
	} finally {
		state.refreshing = false;
	}
}
/** 运行记录里出现过的插件名。单独一个接口，因为「已加载的那一页」里不一定有它 ——
*  插件删掉之后历史行还在，筛选下拉得能列出这些名字，否则那些行永远筛不出来。 */
async function loadRunPlugins() {
	try {
		const d = await api("/api/runs/plugins");
		state.runPlugins = d.plugins || [];
		renderFilterDropdowns();
	} catch (e) {}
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
		const qs = [
			"limit=50",
			"sort=" + sort.key,
			"dir=" + (sort.dir > 0 ? "asc" : "desc")
		];
		if (state.fp.runs) qs.push("plugin=" + encodeURIComponent(state.fp.runs));
		// 搜索也走服务端：在已加载的行里搜，「搜不到」和「没有」分不清 —— 和插件筛选同一个病。
		if (state.q.runs) qs.push("q=" + encodeURIComponent(state.q.runs));
		if (!reset && state.runs.length) {
			const last = state.runs[state.runs.length - 1];
			// 按 id 排序时游标就是 id；按别的列排序要用 (值, id) 复合游标，
			// 否则「同一秒里的两条」「同样 500ms 的两条」会重复或漏掉。
			if (sort.key === "id") qs.push("before=" + last.id);
			else {
				const v = sort.key === "dur" ? last.ended_at ? last.ended_at - last.started_at : -1 : last[sort.key];
				qs.push("after_v=" + encodeURIComponent(String(v)) + "&after_id=" + last.id);
			}
		}
		const data = await api("/api/runs?" + qs.join("&"));
		const got = data.runs || [];
		state.runs = reset ? got : state.runs.concat(got);
		state.runsTotal = typeof data.total === "number" ? data.total : state.runs.length;
		if (state.view === "runs") renderRuns();
	} catch (e) {
		if (!(e instanceof Unauthorized)) notify("读取运行记录失败", "err");
	} finally {
		state.runsLoading = false;
	}
}
async function loadDashboard() {
	try {
		const [runs, logs] = await Promise.all([api("/api/runs?limit=6"), api("/api/logs?limit=6")]);
		state.dashRuns = runs.runs || [];
		state.dashLogs = (logs.logs || []).slice().reverse();
		if (state.view === "dashboard") {
			renderDashRuns();
			renderDashLogs();
		}
	} catch (e) {
		if (!(e instanceof Unauthorized)) notify("读取最近活动失败", "err");
	}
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
		if (state.view === "scripts") {
			loadScripts().then(renderScripts);
		}
		loadNotifications();
		if (state.view === "runs") renderRuns();
	});
}
async function act(path, okMsg, body) {
	try {
		// body 可选：采纳建议要 POST {"expr": null}，而大多数动作不带 body
		const d = await api(path, body === undefined ? { method: "POST" } : {
			method: "POST",
			body
		});
		// 「本来就没在跑」不是错误，但也别报「已停止」—— 面板现在回 stopped:false + 说明
		// （点一次「停止」就吃一条 400 + WARN，而其实什么都没在跑）。
		notify(d && d.stopped === false ? d.note || "当时没有在跑的任务" : okMsg);
		await refresh();
		if (state.view === "runs") await loadRuns();
	} catch (e) {
		if (e instanceof Unauthorized) {
			showGate(true, "令牌无效或已过期");
			return;
		}
		notify(e.message || "操作失败", "err");
	}
}
/** 导出 CSV：整表导出，不带筛选（服务端就是 SELECT 整表，简单到没有参数可传）。
*
* 要精细查询请用 sqlite3；界面上的筛选只管「看」，不管「导出」——那套筛选导出已经删掉。
*/
function exportCsv(which) {
	window.location.href = "/api/export.csv?table=" + (which === "runs" ? "runs" : "logs");
}
// ---------------------------------------------------------------- 运行告警
/** 画顶部那条黄条。数据来自 state.alerts（进程内、不落库）。
*
* 为什么要有它：磁盘满 / 日志写不进库这类事**没法落库**（库本身就是坏的），
* 只留终端上的一句话，人看不到。这里最多显示 3 条，多的折成「还有 N 条」。
*/
function renderAlerts(alerts) {
	const bar = $("alerts-bar");
	if (!bar) return;
	const list = Array.isArray(alerts) ? alerts : [];
	bar.textContent = "";
	if (list.length === 0) {
		bar.classList.add("hidden");
		return;
	}
	bar.classList.remove("hidden");
	list.slice(-3).forEach((a) => {
		const row = el("div", "alert-row");
		const msg = el("div", "alert-msg");
		if (a.scope) msg.append(el("span", "alert-scope", "[" + a.scope + "]"));
		msg.append(document.createTextNode(a.message || ""));
		if (a.count > 1) msg.append(el("span", "alert-count", " ×" + a.count));
		row.append(msg);
		bar.append(row);
	});
	if (list.length > 3) bar.append(el("div", "alert-msg", "还有 " + (list.length - 3) + " 条告警"));
	const btn = el("button", "btn btn-sm alert-clear", "知道了");
	btn.type = "button";
	btn.addEventListener("click", async () => {
		try {
			await api("/api/alerts/clear", {
				method: "POST",
				body: {}
			});
		} catch (e) {
			if (e instanceof Unauthorized) {
				showGate(true, "令牌无效或已过期");
				return;
			}
		}
		renderAlerts([]);
		await refresh();
	});
	bar.append(btn);
}
// ---------------------------------------------------------------- 事件
// ---------------------------------------------------------------- 自绘控件
/** 搜索框：自带清空按钮（浏览器给 type=search 那个 ✕ 各家长得都不一样，已关掉）。 */
function wireSearch(inputId, setValue, rerender) {
	const input = $(inputId);
	const clearBtn = document.querySelector("[data-clear=\"" + inputId + "\"]");
	const syncClear = () => {
		if (clearBtn) clearBtn.hidden = !input.value;
	};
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
let openDropdown = null;
/** 关掉当前打开的自绘下拉。重画表单 / 关弹窗之前必须调：菜单挂在 body 上，
*  宿主节点一删它就成了孤儿 —— 还看得见，但点了没反应。 */
function closeOpenDropdown() {
	const box = openDropdown;
	openDropdown = null;
	if (box && box.__close) box.__close();
}
const CHEV = "<svg class=\"chev\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M6 9l6 6 6-6\"/></svg>";
/**
* 自绘下拉（listbox）。不用 <select>：原生下拉的展开层、字号、触摸行为在
* Chrome/Safari/Firefox 和不同 DPI 的设备上完全不一样，样式也管不住。
* opts: [{ value, label, count }]，value="" 表示「全部」。
*/
function makeDropdown(box, opts, current, onPick) {
	// 菜单开着的时候**不重建**：重建会把用户眼前那个菜单变成孤儿（还在 body 上，
	// 但已经和新按钮脱钩），点了也没反应 —— 先关掉，下一轮再建。
	if (openDropdown === box) box.__close && box.__close();
	// 上一轮挂到 body 的菜单要先摘掉，否则每次重渲染都在 body 里留一个孤儿菜单
	if (box.__menu && box.__menu.parentNode) box.__menu.parentNode.removeChild(box.__menu);
	box.__menu = null;
	if (openDropdown && openDropdown !== box) openDropdown.__close && openDropdown.__close();
	clear(box);
	const chosen = opts.find((o) => o.value === current) || opts[0];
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
	const items = opts.map((o, i) => {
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
			items.forEach((x, idx) => x.setAttribute("aria-selected", String(idx === i)));
			close();
		});
		li.addEventListener("mouseenter", () => setActive(i));
		menu.append(li);
		return li;
	});
	function setActive(i) {
		active = i;
		items.forEach((li, idx) => li.setAttribute("data-active", String(idx === i)));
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
		const hasSub = opts.some((o) => o && o.sub);
		menu.style.minWidth = hasSub ? Math.max(340, Math.round(r.width)) + "px" : Math.max(190, Math.round(r.width)) + "px";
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
		setActive(Math.max(0, opts.findIndex((o) => o.value === current)));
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
	function onOutside(ev) {
		// 菜单是 portal（挂在 body 上，fixed 定位），所以 box.contains 对它恒为 false ——
		// 只判 box 的话，**按下菜单项的那一刻就把菜单摘掉了**，click 永远发不到 li 上：
		// 表现就是「下拉能开、点不动」。菜单自己也得算「里面」。
		if (ev.target instanceof Node && box.contains(ev.target)) return;
		if (ev.target instanceof Node && menu.contains(ev.target)) return;
		close();
	}
	btn.addEventListener("click", () => menu.hidden ? open() : close());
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
			count: view === "tasks" ? state.tasks.length : undefined
		}];
		// 运行记录页的选项要**多看一步**：已卸载的插件也会留下历史行，
		// 只列 state.plugins 的话那些行在界面上永远筛不出来。
		const names = view === "runs" ? Array.from(new Set([...state.plugins.map((p) => p.name), ...state.runPlugins])).sort() : state.plugins.map((p) => p.name);
		for (const name of names) {
			const n = view === "tasks" ? state.tasks.filter((t) => t.plugin === name).length : undefined;
			opts.push({
				value: name,
				label: name,
				count: n
			});
		}
		// sig 里必须带上「当前选中值」：不带的话选完这一项，opts 没变 ⇒ sig 没变 ⇒ 直接跳过重建，
		// 按钮标题就停在旧值上（选了 hello，标题还是「全部插件」）。
		const fp = state.fp;
		const sig = view + "|" + fp[view] + "|" + opts.map((o) => o.value + ":" + o.count).join(",");
		if (box.dataset.sig === sig && box.querySelector(".dropdown-btn")) continue;
		box.dataset.sig = sig;
		makeDropdown(box, opts, state.fp[view], (v) => {
			state.fp[view] = v;
			renderFilterDropdowns();
			if (view === "tasks") renderTasks();
			else loadRuns(true);
		});
	}
}
/** 自绘提示气泡：不用 title（原生提示延迟、不可样式化、触摸设备上根本不出现）。 */
let tipTimer = 0;
function showTip(target) {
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
		const t = ev.target instanceof Element ? ev.target.closest("[data-tip]") : null;
		if (!t) return;
		clearTimeout(tipTimer);
		tipTimer = setTimeout(() => showTip(t), 140);
	});
	document.addEventListener("mouseout", (ev) => {
		if (ev.target instanceof Element && ev.target.closest("[data-tip]")) {
			clearTimeout(tipTimer);
			hideTip();
		}
	});
	document.addEventListener("focusin", (ev) => {
		const t = ev.target instanceof Element ? ev.target.closest("[data-tip]") : null;
		if (t) showTip(t);
	});
	document.addEventListener("focusout", hideTip);
	window.addEventListener("scroll", hideTip, true);
}
/** 窄屏侧栏是浮层：open 时同时挂遮罩、把汉堡按钮的 aria-expanded 同步过去。 */
function setSidebar(open) {
	$("sidebar").classList.toggle("open", open);
	$("sidebar-backdrop").hidden = !open;
	$("nav-toggle").setAttribute("aria-expanded", String(open));
	document.body.classList.toggle("nav-open", open);
}
function toggleSidebar() {
	setSidebar(!$("sidebar").classList.contains("open"));
}
function bind() {
	window.addEventListener("hashchange", () => setView(location.hash.slice(1)));
	$("nav-toggle").addEventListener("click", () => toggleSidebar());
	$("sidebar-close").addEventListener("click", () => setSidebar(false));
	$("sidebar-backdrop").addEventListener("click", () => setSidebar(false));
	// Esc 收起浮层侧栏：手机上最常见的「退出去」手势
	document.addEventListener("keydown", (ev) => {
		if (ev.key === "Escape" && $("sidebar").classList.contains("open")) setSidebar(false);
	});
	// 文件管理页的刷新：这一页不进 5 秒轮询（递归求大小很贵），
	// 所以给一个显式的刷新按钮 —— 在终端里删了东西之后要能立刻看到。
	const frefresh = $("files-refresh");
	if (frefresh) {
		frefresh.addEventListener("click", async () => {
			frefresh.disabled = true;
			try {
				await loadFiles();
			} finally {
				frefresh.disabled = false;
			}
		});
	}
	// 任务页「显示已删除」：墓碑行默认藏着，点了才列出来
	$("tasks-show-deleted").addEventListener("click", () => {
		state.showDeleted = !state.showDeleted;
		renderTasks();
	});
	// 手动任务（没有计划的）默认不列：任务页只留真正会自己跑的那几条。
	// 插件页触发的动作仍然能跑，运行记录照旧；想看清单时点开这个开关。
	$("tasks-show-manual").addEventListener("click", () => {
		state.showManual = !state.showManual;
		renderTasks();
	});
	// 任务页来源筛选：插件任务与脚本同表，默认全看。
	for (const b of document.querySelectorAll("[data-task-src]")) {
		b.addEventListener("click", () => {
			state.taskSource = b.dataset.taskSrc || "all";
			for (const x of document.querySelectorAll("[data-task-src]")) {
				x.setAttribute("aria-pressed", x === b ? "true" : "false");
			}
			renderTasks();
		});
	}
	$("theme-toggle").addEventListener("click", () => {
		applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
	});
	$("refresh-btn").addEventListener("click", async () => {
		const btn = $("refresh-btn");
		btn.classList.add("spinning");
		btn.disabled = true;
		try {
			await refresh();
			if (state.view === "dashboard") await loadDashboard();
			if (state.view === "runs") await loadRuns();
			if (state.view === "settings") await loadConfig();
			notify("已刷新");
		} finally {
			btn.classList.remove("spinning");
			btn.disabled = false;
		}
	});
	// 源码编辑器的位置提示 / 跳到行
	const srcText = $("src-text");
	if (srcText) {
		for (const ev of [
			"input",
			"click",
			"keyup",
			"select"
		]) srcText.addEventListener(ev, srcPosRefresh);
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
	$("gate-form").addEventListener("submit", async (ev) => {
		ev.preventDefault();
		const value = $("token").value.trim();
		if (!value) return;
		$("token").value = "";
		try {
			// 用令牌换一张 HttpOnly 会话票：之后所有请求（含浏览器导航）都靠它，
			// 令牌本身不再落 localStorage、也不进 URL。
			const r = await fetch("/api/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: value })
			});
			if (!r.ok) throw new Unauthorized();
			state.token = "";
			localStorage.removeItem(TOKEN_KEY);
			await api("/api/state");
			showGate(false);
			toast("已解锁");
			// 未登录时 logs / runs / settings 的请求全吃了 401，登录后要补一次；
			// 只调 refresh() 的话只有仪表盘会被定时器自动补回来（issue #16 问题 3）。
			await loadCurrentView();
			startPolling();
			streamLogs();
		} catch (e) {
			showGate(true, e instanceof Unauthorized ? "令牌不对" : e.message || "连不上面板");
		}
	});
	// 搜索（自绘清空按钮）
	wireSearch("plugins-search", (v) => {
		state.q.plugins = v;
	}, renderPlugins);
	wireSearch("tasks-search", (v) => {
		state.q.tasks = v;
	}, renderTasks);
	// 运行记录的搜索：**先本地过一遍**（打字立刻有反馈），250ms 后再问服务端要准确结果。
	// 只做本地那一步的话，搜到的是「已加载的 50 条里有没有」，不是「有没有」。
	let runsSearchTimer = 0;
	wireSearch("runs-search", (v) => {
		state.q.runs = v;
		clearTimeout(runsSearchTimer);
		runsSearchTimer = setTimeout(() => loadRuns(true), 250);
	}, renderRuns);
	$("fu-ok").addEventListener("click", () => {
		const v = $("fu-token").value.trim();
		if (v.length < 8) {
			toast("至少 8 个字符");
			$("fu-token").focus();
			return;
		}
		submitFirstRun({ token: v });
	});
	$("fu-token").addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			$("fu-ok").click();
		}
	});
	$("fu-gen").addEventListener("click", () => submitFirstRun({ generate: true }));
	$("fu-skip").addEventListener("click", () => {
		localStorage.setItem("panel.skipSetup", "1");
		showFirstRun(false);
		toast("好，先在本机用。想设口令：设置 → 安全");
	});
	$("runs-export").addEventListener("click", () => exportCsv("runs"));
	$("log-export").addEventListener("click", () => exportCsv("logs"));
	$("runs-only-failed").addEventListener("change", (ev) => {
		state.onlyFailed = ev.target.checked;
		renderRuns();
	});
	// 排序
	for (const view of ["tasks", "runs"]) {
		for (const th of document.querySelectorAll("#view-" + view + " th[data-sort]")) {
			th.addEventListener("click", () => {
				const key = th.dataset.sort || "";
				const cur = state.sort[view];
				// 换列时的默认方向：数值列（#/开始/耗时/预算/下次运行）先给大的 —— 点「耗时」
				// 想看的通常是「最慢的是哪次」，不是「最快的那 50 条」；文本列先给 A→Z。
				const numeric = [
					"id",
					"started_at",
					"dur",
					"budget_ms",
					"next_at",
					"runs"
				].includes(key);
				state.sort[view] = {
					key,
					dir: cur.key === key ? -cur.dir : numeric ? -1 : 1
				};
				if (view === "tasks") renderTasks();
				else loadRuns(true);
			});
		}
	}
	// 日志
	for (const btn of document.querySelectorAll(".seg-item[data-level]")) {
		btn.addEventListener("click", () => {
			state.logLevel = btn.dataset.level || "";
			for (const other of document.querySelectorAll(".seg-item[data-level]")) {
				other.setAttribute("aria-pressed", String(other === btn));
			}
			searchLogs(true);
		});
	}
	// 来源：面板 / 插件 / 脚本 / HTTP。选了就走服务端查询（和等级一样），
	// 否则只能筛到内存里那几百条，「HTTP 到底堆了多少」根本看不出来。
	for (const btn of document.querySelectorAll(".seg-item[data-source]")) {
		btn.addEventListener("click", () => {
			state.logSource = btn.dataset.source || "";
			for (const other of document.querySelectorAll(".seg-item[data-source]")) {
				other.setAttribute("aria-pressed", String(other === btn));
			}
			searchLogs(true);
		});
	}
	wireSearch("log-search", (v) => {
		state.logQuery = v;
	}, () => searchLogs(true));
	$("log-pause").addEventListener("click", (ev) => {
		state.logsPaused = !state.logsPaused;
		ev.target.textContent = state.logsPaused ? "继续" : "暂停";
		if (!state.logsPaused) renderLogs();
	});
	$("log-clear").addEventListener("click", () => {
		state.logs = [];
		state.logBackfilled = false;
		state.logRows = [];
		state.logMode = false;
		renderLogs();
	});
	// 设置页签
	for (const b of document.querySelectorAll("[data-tab]")) {
		b.addEventListener("click", () => setSettingsTab(b.dataset.tab || "general"));
	}
	$("config-save").addEventListener("click", saveConfig);
	// 面板设置表单
	if ($("cfg-form-save")) $("cfg-form-save").addEventListener("click", saveConfigForm);
	if ($("cfg-form-reload")) $("cfg-form-reload").addEventListener("click", loadConfigEditor);
	$("config-format").addEventListener("click", formatConfig);
	// 「重新读取」以前只刷新编辑器里的文本，名字和实际行为不一致（手改文件必须重启才生效）。
	// 现在它真的会让后端把盘上的文件重新读进内存：插件下一句 config() 就能看到。
	$("config-reload").addEventListener("click", async () => {
		try {
			const d = await api("/api/config/reload", { method: "POST" });
			notify("配置已从磁盘重新载入（" + humanBytes(d.bytes) + "）", "ok");
		} catch (e) {
			// 文件坏了：内存里的旧配置不动，编辑器里仍显示出问题的文本，方便就地改
			configError(e instanceof Unauthorized ? "需要令牌" : e.message || "重新读取失败");
		}
		await loadConfigEditor();
	});
	$("config-copy").addEventListener("click", async () => {
		const text = $("config-editor").value;
		if (!text) return notify("没有可复制的内容", "err");
		try {
			await navigator.clipboard.writeText(text);
			notify("已复制配置内容");
		} catch (_) {
			notify("浏览器不允许写剪贴板", "err");
		}
	});
	// 抽屉页签 + 源码保存
	for (const b of document.querySelectorAll("[data-drawer-tab]")) {
		b.addEventListener("click", () => {
			const tab = b.dataset.drawerTab || "";
			setDrawerTab(tab);
			if (tab === "source" && state.drawerPlugin) openPluginSource(state.drawerPlugin);
			if (tab === "config" && state.drawerPlugin) openPluginConfig(state.drawerPlugin);
		});
	}
	$("src-save").addEventListener("click", () => {
		if (state.drawerKind === "script") saveScriptSource();
		else savePluginSource();
	});
	$("src-reload").addEventListener("click", () => {
		if (state.drawerKind === "script" && state.drawerScript) openScriptSource(state.drawerScript);
		else if (state.drawerPlugin) openPluginSource(state.drawerPlugin);
	});
	// 脚本
	$("script-new").addEventListener("click", openNewScript);
	$("script-upload-btn").addEventListener("click", () => $("script-upload").click());
	$("script-upload").addEventListener("change", () => uploadFile("script-upload", "/api/scripts/upload", "已上传脚本"));
	// 通知
	$("bell").addEventListener("click", (ev) => {
		ev.stopPropagation();
		toggleNotify();
	});
	$("notify-read").addEventListener("click", (ev) => {
		ev.stopPropagation();
		markAllRead();
	});
	$("notify-pop").addEventListener("click", (ev) => ev.stopPropagation());
	document.addEventListener("click", () => {
		if (!$("notify-pop").classList.contains("hidden")) toggleNotify(false);
	});
	$("restore-file").addEventListener("change", async (ev) => {
		const inp = ev.target;
		const f = inp.files && inp.files[0];
		inp.value = "";
		if (f) await importBackup(f);
	});
	$("new-script-ok").addEventListener("click", createScript);
	// 表单负责写 JSON，这里只负责把 JSON 落成调度表达式（见 submitTaskSchedule）
	$("task-action-save").addEventListener("click", submitTaskSchedule);
	$("task-action-reset").addEventListener("click", () => saveTaskSchedule(""));
	// 页签：点 + ←/→（只在弹窗里、且焦点不在输入控件上时接管，别抢表单的方向键）
	for (const b of document.querySelectorAll("[data-ta-tab]")) {
		b.addEventListener("click", () => setTaskTab(b.dataset.taTab || ""));
	}
	$("task-action").addEventListener("keydown", (ev) => {
		if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
		const tag = ev.target instanceof Element && ev.target.tagName || "";
		if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
		const order = [
			"run",
			"plan",
			"more"
		];
		const next = order[(order.indexOf(taskActionTab) + (ev.key === "ArrowRight" ? 1 : order.length - 1)) % order.length];
		ev.preventDefault();
		setTaskTab(next);
		const tabBtn = document.querySelector("[data-ta-tab=\"" + next + "\"]");
		if (tabBtn) tabBtn.focus();
	});
	$("new-script-name").addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			createScript();
		}
	});
	$("new-script").addEventListener("click", (ev) => {
		if (ev.target instanceof HTMLElement && ev.target.dataset.close) $("new-script").classList.add("hidden");
	});
	$("script-run").addEventListener("click", () => {
		if (state.drawerScript) runScript(state.drawerScript);
	});
	wireSearch("scripts-search", (v) => {
		state.q.scripts = v;
	}, renderScripts);
	// 新建插件
	$("plugin-new").addEventListener("click", openNewPlugin);
	$("plugin-scan").addEventListener("click", () => scanPlugins());
	$("plugin-upload-btn").addEventListener("click", () => $("plugin-upload").click());
	$("panel-restart").addEventListener("click", restartPanel);
	// 检查更新：手点才 force 查，顶栏 pill 直接带用户去版本那块
	if ($("update-check")) $("update-check").addEventListener("click", () => checkUpdate(true));
	if ($("update-local-go")) {
		$("update-local-go").addEventListener("click", () => {
			const p = ($("update-local-input").value || "").trim();
			if (!p) {
				notify("先填一个本机二进制的路径", "err");
				$("update-local-input").focus();
				return;
			}
			stageLocal(p, "", $("update-local-go"));
		});
	}
	if ($("update-pill")) $("update-pill").addEventListener("click", gotoUpdatePanel);
	$("test-run").addEventListener("click", runTest);
	wireNotify();
	$("notify-retry").addEventListener("click", retryNotify);
	$("panel-logout").addEventListener("click", logoutPanel);
	$("topbar-logout").addEventListener("click", logoutPanel);
	$("plugin-upload").addEventListener("change", () => uploadFile("plugin-upload", "/api/plugins/upload", "已上传插件"));
	// 界面包：上传 → 装上（不启用）；「启用」在列表那一行上单独点
	$("ui-install").addEventListener("click", () => $("ui-upload").click());
	$("ui-upload").addEventListener("change", () => {
		const up = $("ui-upload");
		const f = up.files && up.files[0];
		if (f) installUiPack(f);
		$("ui-upload").value = "";
	});
	$("ui-reset").addEventListener("click", resetUiPack);
	$("new-plugin-ok").addEventListener("click", createPlugin);
	$("new-plugin-name").addEventListener("keydown", (ev) => {
		if (ev.key === "Enter") {
			ev.preventDefault();
			createPlugin();
		}
	});
	$("new-plugin").addEventListener("click", (ev) => {
		if (ev.target instanceof HTMLElement && ev.target.dataset.close) $("new-plugin").classList.add("hidden");
	});
	// 抽屉 / 弹窗关闭
	$("drawer").addEventListener("click", (ev) => {
		if (ev.target instanceof HTMLElement && ev.target.dataset.close) closeDrawer();
	});
	$("confirm").addEventListener("click", (ev) => {
		if (ev.target instanceof HTMLElement && ev.target.dataset.close) settleConfirm(false);
	});
	$("confirm-ok").addEventListener("click", () => settleConfirm(true));
	// 其余弹窗的「取消 / 点遮罩」统一在这里收。
	// 之前只有 #drawer / #confirm / #clash 各自绑了一份 —— 改计划、新建插件、新建脚本
	// 这三个弹窗的「取消」**根本没人管**，点了毫无反应（不支持取消，点击无效），
	// 只能按回去保存或者刷新页面。现在按 `data-close` 委托，新增弹窗也不用再记得绑。
	// #confirm / #clash 要 resolve 一个 promise，收尾归它们自己，这里跳过。
	const SELF_MANAGED_MODALS = new Set(["confirm", "clash"]);
	const closeTopModal = () => {
		const open = [...document.querySelectorAll(".modal:not(.hidden)")].filter((m) => !SELF_MANAGED_MODALS.has(m.id));
		const m = open[open.length - 1];
		if (!m) return false;
		m.classList.add("hidden");
		return true;
	};
	document.addEventListener("click", (ev) => {
		const t = ev.target instanceof Element ? ev.target : null;
		if (!t || !t.dataset.close) return;
		const m = t.closest(".modal");
		if (!m || SELF_MANAGED_MODALS.has(m.id)) return;
		m.classList.add("hidden");
	});
	document.addEventListener("keydown", (ev) => {
		if (ev.key !== "Escape") return;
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
		const r = await fetch("/api/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: legacy })
		});
		if (!r.ok) return;
	} catch {
		return;
	}
	localStorage.removeItem(TOKEN_KEY);
	state.token = "";
}
async function main() {
	initTheme();
	bind();
	bindTips();
	await migrateLegacyToken();
	setView(location.hash.slice(1) || "dashboard");
	await refresh();
	// 登录后查一次有没有新版：走 6 小时缓存，失败只记在 state.update.error（不弹条）。
	// 不 await：查更新是锦上添花，绝不能拖住首屏。
	checkUpdate(false);
	// 界面包也查一次：这样**顶栏 pill 不用等用户进设置页**才冒出来。
	// 同样不 await；服务端 6 小时缓存，一个页面只查一次。
	checkUiPackUpdate(false);
	// 只在「确实读回了 state 且确实没有口令」时问。读不到 state（401 = 面板有口令但还没登录）
	// 必须走 #gate，否则两个浮层会同时出现（实测撞到）。
	if (state.loaded && state.auth === false && !localStorage.getItem("panel.skipSetup")) {
		showFirstRun(true);
	}
	await loadDashboard();
	if (state.view === "runs") await loadRuns();
	if (state.view === "logs") await backfillLogs();
	if (state.view === "settings") await loadConfig();
	streamLogs();
	startPolling();
}
/** 轮询定时器：401 必须**停** —— 否则一个没登录的页面会每 5 秒打一次 401，
*  直到标签被关掉（issue #16 问题 2：实测 9 次请求 / 72 秒，日志一直涨）。登录成功再起。 */
let pollTimer = 0;
function startPolling() {
	if (pollTimer !== 0) return;
	pollTimer = window.setInterval(() => {
		void refresh();
		if (state.view === "dashboard") void loadDashboard();
	}, POLL_MS);
}
function stopPolling() {
	if (pollTimer === 0) return;
	window.clearInterval(pollTimer);
	pollTimer = 0;
}
/** 当前这一页的数据补一次：未登录时这些请求全吃了 401，登录后得补回来。 */
async function loadCurrentView() {
	await loadDashboard();
	if (state.view === "runs") await loadRuns();
	if (state.view === "logs") await backfillLogs();
	if (state.view === "settings") await loadConfig();
}
/** 运行时三选一窗口。**只在 node 与 bun 都没有时出现**（服务端 prompt 字段判定），
*  有任意一个就永远不弹 —— 不下载、不写文件、不打扰。 */
let runtimeGateShown = false;
function showRuntimeGate(show) {
	const box = $("runtime-gate");
	if (!box) return;
	box.classList.toggle("hidden", !show);
	if (show) runtimeGateShown = true;
}
/** 按当前探测结果决定要不要弹。只在「这次会话还没弹过」时弹一次。 */
function maybeShowRuntimeGate(rt) {
	if (!rt || runtimeGateShown) return;
	if (rt.prompt !== true) return;
	showRuntimeGate(true);
}
/** 装一份运行时（kind: node / bun）。node 失败时问一句要不要改装 bun。 */
async function installRuntime(kind, btn) {
	const hint = $("rt-hint");
	const old = btn ? btn.textContent : "";
	if (btn) {
		btn.disabled = true;
		btn.textContent = kind === "node" ? "下载 node 中…" : "下载 bun 中…";
	}
	if (hint) {
		hint.textContent = "正在下载并校验（几十 MB，慢网要几分钟）…";
		hint.className = "hint";
	}
	try {
		const r = await api("/api/runtime/install", {
			method: "POST",
			body: { kind },
			write: true
		});
		toast("已装好 " + kind + " " + (r.version || "") + "（面板托管）");
		if (hint) {
			hint.textContent = "装好了：" + (r.bin || "");
			hint.className = "hint";
		}
		showRuntimeGate(false);
		runtimeGateShown = true;
		await loadRuntimeProbe();
		await refresh();
		void scanPlugins();
		return true;
	} catch (e) {
		const msg = e.message || String(e);
		if (hint) {
			hint.textContent = msg;
			hint.className = "hint hint-err";
		}
		// node 装不上 → 问一句要不要改装 bun（不静默换后端，用户要知道自己在跑 bun）。
		if (kind === "node" && await askConfirm("node 装不上：\n" + msg + "\n\n改装 bun 试试？", "改装 bun")) {
			return await installRuntime("bun", btn);
		}
		return false;
	} finally {
		if (btn) {
			btn.disabled = false;
			btn.textContent = old;
		}
	}
}
/** 「我自己去装」：给各平台的安装命令与官网，不下载。 */
function renderSelfInstall() {
	const box = $("rt-self-box");
	if (!box) return;
	clear(box);
	const os = state.os || "";
	const cmd = os === "macos" ? "brew install node" : os === "windows" ? "winget install OpenJS.NodeJS.LTS" : "curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt install -y nodejs";
	box.append(el("p", "muted", "装完回来点一下「重新探测」，或者直接刷新页面。"));
	const pre = el("pre", "settings-code", cmd);
	box.append(pre);
	const a = el("a", "btn btn-sm", "打开官网下载页");
	a.href = "https://nodejs.org/zh-cn/download";
	a.target = "_blank";
	a.rel = "noopener";
	const acts = el("div", "gate-actions");
	acts.append(a);
	box.append(acts);
	box.classList.remove("hidden");
}
/** 「手动指定路径」：先让服务端验一次 --version，通过才落盘。 */
async function saveRuntimePath() {
	const input = $("rt-path");
	const hint = $("rt-hint");
	const bin = input.value.trim();
	if (!bin) {
		if (hint) {
			hint.textContent = "先填一个路径";
			hint.className = "hint hint-err";
		}
		return;
	}
	try {
		const v = await api("/api/runtime/verify", {
			method: "POST",
			body: { bin },
			write: true
		});
		const obj = configObject();
		if (!obj) throw new Error("读不到配置");
		cfgSet(obj, "plugins.runtime", "node");
		cfgSet(obj, "plugins.runtime_bin", bin);
		await api("/api/config", {
			method: "PUT",
			body: { text: JSON.stringify(obj, null, 2) },
			write: true
		});
		toast("已保存，node " + (v.version || "") + " 可用");
		showRuntimeGate(false);
		runtimeGateShown = true;
		await loadRuntimeProbe();
		await refresh();
		void scanPlugins();
	} catch (e) {
		if (hint) {
			hint.textContent = e.message || String(e);
			hint.className = "hint hint-err";
		}
	}
}
/** 接线：三颗按钮 + 两个子面板。 */
function wireRuntimeGate() {
	$("rt-pick-path")?.addEventListener("click", () => {
		$("rt-path-box")?.classList.remove("hidden");
		$("rt-self-box")?.classList.add("hidden");
		$("rt-path")?.focus();
	});
	$("rt-pick-self")?.addEventListener("click", () => {
		$("rt-path-box")?.classList.add("hidden");
		renderSelfInstall();
	});
	$("rt-pick-install")?.addEventListener("click", (ev) => {
		void installRuntime("node", ev.currentTarget);
	});
	$("rt-path-ok")?.addEventListener("click", () => {
		void saveRuntimePath();
	});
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
function askClash(info) {
	$("clash-text").textContent = info.kind === "script" ? "scripts/" + info.name + " 已存在（" + humanBytes(info.existingSize || 0) + "）。要覆盖它、还是换个名字上传？" : "plugins/" + info.name + " 已存在（" + humanBytes(info.existingSize || 0) + "）。要覆盖它、还是换个名字上传？";
	const field = $("clash-rename-field");
	const input = $("clash-name");
	field.classList.add("hidden");
	input.value = suggestName(info.name);
	$("clash").classList.remove("hidden");
	return new Promise((resolve) => {
		const done = (v) => {
			$("clash").classList.add("hidden");
			$("clash-overwrite").removeEventListener("click", onOverwrite);
			$("clash-rename").removeEventListener("click", onRename);
			$("clash").querySelectorAll("[data-close]").forEach((b) => b.removeEventListener("click", onCancel));
			// 每回同名冲突都会挂一个新的 keydown；以前从不摘，冲突几次就积几个闭包。
			input.removeEventListener("keydown", onInputKey);
			resolve(v);
		};
		const onOverwrite = () => done({
			name: info.name,
			overwrite: true
		});
		const onRename = () => {
			if (!field.classList.contains("hidden")) {
				const v = input.value.trim();
				if (!/\.js$/i.test(v)) {
					notify("名字要以 .js 结尾");
					return;
				}
				done({
					name: v,
					overwrite: false
				});
				return;
			}
			field.classList.remove("hidden");
			input.focus();
			input.select();
		};
		const onCancel = () => done(null);
		$("clash-overwrite").addEventListener("click", onOverwrite);
		$("clash-rename").addEventListener("click", onRename);
		$("clash").querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", onCancel));
		const onInputKey = (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				onRename();
			}
		};
		input.addEventListener("keydown", onInputKey);
	});
}
/** 重命名建议：`x.js` → `x-2.js`（再撞就 -3、-4…；只看当前列表，够用）。 */
function suggestName(name) {
	const m = /^(.*?)(\.js)$/i.exec(name);
	const base = m ? m[1] : name;
	const ext = m ? m[2] : ".js";
	for (let i = 2; i < 100; i++) {
		const cand = base + "-" + i + ext;
		const taken = state.files.some((f) => f.name === cand.replace(/\.js$/i, "")) || state.scripts.some((s) => s.name === cand.replace(/\.js$/i, ""));
		if (!taken) return cand;
	}
	return base + "-new" + ext;
}
async function uploadFile(inputId, url, okPrefix) {
	const input = $(inputId);
	const file = input.files && input.files[0];
	if (!file) return;
	const kind = url.includes("scripts") ? "script" : "plugin";
	try {
		let name = file.name;
		let overwrite = 1;
		const isZip = /\.zip$/i.test(name);
		if (!isZip) {
			const stem = name.replace(/\.js$/i, "");
			const hit = kind === "script" ? state.scripts.find((s) => s.name === name) : state.files.find((f) => f.name === stem);
			if (hit) {
				const choice = await askClash({
					kind,
					name,
					existingSize: hit.bytes || 0
				});
				if (!choice) {
					toast("已取消上传");
					return;
				}
				name = choice.name;
				overwrite = choice.overwrite ? 1 : 0;
			} else {
				overwrite = 0;
			}
		}
		const buf = await file.arrayBuffer();
		const resp = await fetch(url + "?name=" + encodeURIComponent(name) + (overwrite ? "&overwrite=1" : ""), {
			method: "POST",
			headers: Object.assign({
				"x-panel": "1",
				"content-type": "application/octet-stream"
			}, state.token ? { "x-panel-token": state.token } : {}),
			body: buf
		});
		if (!resp.ok) throw new Error((await resp.text().catch(() => "")).trim() || "HTTP " + resp.status);
		const d = await resp.json();
		const list = (d.files || []).join("、");
		const replaced = d.replaced || [];
		let msg;
		if (replaced.length && replaced.length === (d.files || []).length) {
			msg = "已覆盖：" + list;
		} else if (replaced.length) {
			msg = okPrefix + "：" + list + "（其中覆盖了 " + replaced.join("、") + "）";
		} else {
			msg = okPrefix + "：" + list;
		}
		// 落盘了但**没加载**（min_panel 不够 / 清单坏了 / 加载期报错）：
		// 必须说清楚，否则用户以为「装好了」，点插件才发现是空的。
		const blocked = d.blocked || [];
		if (blocked.length) {
			msg += "；但没加载：" + blocked.map((b) => b.name + "（" + b.why + "）").join("，");
			notify(msg + (d.zip ? "（zip）" : ""), "err");
		} else {
			notify(msg + (d.zip ? "（zip）" : ""), "ok");
		}
		await refresh();
		if (kind === "script") await loadScripts();
	} catch (e) {
		notify(e.message || "上传失败", "err");
	} finally {
		input.value = "";
	}
}
/** 登出：清掉服务端 cookie，回到「需要令牌」那一步。
*  无状态会话票没有服务端表要删，所以这里只是让浏览器把 cookie 扔掉。 */
async function logoutPanel() {
	if (!await askConfirm("登出后要重新输入面板令牌才能再进来。继续？", "登出")) return;
	try {
		await fetch("/api/logout", {
			method: "POST",
			headers: { "x-panel": "1" }
		});
	} catch {}
	state.token = "";
	localStorage.removeItem(TOKEN_KEY);
	showGate(true, "已登出");
}
/** 重启进程：exec 自身，PID 不变。要确认一次 —— 正在跑的任务会断。 */
async function restartPanel() {
	const ok = await askConfirm("重启面板进程？正在跑的任务会中断，之后要手动刷新页面（进程号不变，几秒就回来）。", "重启");
	if (!ok) return;
	try {
		await api("/api/restart", { method: "POST" });
		notify("正在重启，3 秒后自动刷新…");
		setTimeout(() => location.reload(), 3e3);
	} catch (e) {
		notify(e instanceof Unauthorized ? "需要令牌" : e.message || "重启失败", "err");
	}
}
