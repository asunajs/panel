# 任务页的界面口径

> 从 [ui.md](ui.md) 拆出来的一篇：任务表这一页的「状态怎么说、操作放哪、下拉长什么样、
> 预算和跑过两个数字从哪来」。通用准则（token、组件、弹窗骨架）仍在 ui.md。

### 一行的状态只给一个结论

现象：任务表某行状态列并排两个药丸 —— 绿的「已启用」和灰的「已删除」。

- 根因：`taskPill(t)` 只看 `t.enabled`（删掉的任务 enabled 仍是 true），
  而「已删除」是行里**另外追加**的一个药丸，两处各说各话。同理「待采纳」的任务也照样报「已启用」，
  可它采纳前根本不会跑。
- 修法：状态判定收进 `taskPill` 一处，按「会不会跑」排优先级：
  `已删除 → 待采纳 → 熔断 → 已暂停 → 运行中 → 已启用`；行里不再追加第二个结论，
  补充说明走 tooltip。
- 顺带：那个「显示已删除」开关原来是 `.btn-ghost`（无边框无底色），夹在「全部插件」
  这种有边框控件中间像一行普通文字。改成 `.btn` + `.btn[aria-pressed="true"]` 高亮。
- 守卫：`ui-check` 两条 —— 「状态只说已删除，不再同时挂已启用」「开关有边框且与旁边下拉同宽」，
  反向例验过（把 `deleted` 分支拿掉，两条都红）。

### 任务行只放两个动作，其余进一个带页签的弹窗

现象：任务表操作列每行 2~6 颗同权重按钮（执行 / 改计划 / 加载插件 / 暂停 / 采纳建议 / 删除），
右边缘参差、行高 71 / 82.5 / 118px 三档；状态列「已启用」下面紧贴一个「待加载」，两个药丸只隔 1~2px。

- 根因 ①：动作列是 `ops` 数组按条件 `push` 出来的（2~6 个），`.table .actions` 只有 flex+wrap，
  按钮宽度随字数走（2 字 47px / 4 字 72px），右对齐换行后每行颗数不同。
  还有一条更隐蔽的：**换行的 flex 容器 min-content 只等于最宽那颗**，列被挤窄时
  「执行 / ⋯」会竖向叠，整行从 46 翻到 83px（真机上量到的）。
- 根因 ②：「待加载」是**插件级**状态，却挂在任务结论旁边；两个 `.pill` 是 td 里的行内兄弟，
  中间那 1~2px 是行盒剩下的，不是设计值 —— 列一窄就换行，看着像两格数据黏在一起。
- 修法：行内只留「执行 + ⋯」，其余按语义进 `#task-action` 弹窗三页：
  **运行**（执行 / 暂停·恢复 / 加载插件（lazy）/ 重置熔断（tripped）/ 删除）、
  **计划**（cron 编辑器**就地**）、**详情**（`last_error` 全文、`blockers` 列表、预算对比、去日志）。
  动作一律「先关弹窗再派发」——`refresh()` 会重建整张表，弹窗留着就是对着旧行说话。
- 「待加载」降级成插件名下的 `mini-sub`「未装载」；状态列的药丸进 `.pill-stack`（显式 6px gap），
  卡片态（≤720）改横排。
- 弹窗复用了现成的 `.modal` / `.modal-card` / `.tabs` / `.modal-actions`：
  `data-close` 委托 + `closeTopModal()` 白送「点关闭 / 点遮罩 / Esc」三个出口。
  新增只有 `.modal-card.wide`（560px）、`.ta-*` 布局、`.act` 动作行、`.tab-badge` 角标。
- `#task-schedule` 弹窗整个退役：`openTaskSchedule(t)` → `openTaskPanel(t, tab)`，
  `#sched-form` / `#sched-sentence` / `#sched-preview` 三个 id 原样搬进计划页，
  `renderScheduleForm()` 一行没改；只有 `#task-schedule #sched-form{overflow}` 那条改成
  `.ta-body` 做唯一滚动区（头尾固定，保存永远看得见）。
- 顺带：任务表给 `cron / budget_ms / next_at` 三列加 min-width。它们被挤到 min-content 时
  **按词**折行（「5 分 0 秒」折成 4 行、「@every 30s」折成两截），行高被撑到 98px。
- 数字：操作列 203 → 113px；行高 71 / 82.5 / 118 → 47px（带摘要或未就绪的行 75px）。
- 守卫：`ui-check` 新增 8 条（行内只有两颗按钮、⋯ 开弹窗、默认运行页、运行页无「保存」、
  计划页就地渲染且 `.modal:not(.hidden)` 只有一个、保存真的写回后端、保存后弹窗自己关、
  状态列不再出现「待加载」）；原来「改计划的取消 / 遮罩 / Esc」三条改成对着 `#task-action` ——
  弹窗换了 id 还留着旧断言，就会变成 `null.classList` 直接炸掉整轮（这次踩到了）。
- 反向例：把 `taskRowActions` 里的 `⋯` 换成直接 `openTaskPanel(t,'plan')`，
  「默认开在运行页」这条会红；把 `prepareScheduleEdit` 里的 `renderScheduleForm()` 去掉，
  「计划页就地渲染」这条会红。

### 计划下拉、预算口径、跑过口径

现象三连：计划页「执行频率」点开是深灰系统菜单；「这个预算是什么」；「这个跑过为啥全是 0」。

- **下拉**：`schedSelect()` 原来返回原生 `<select>` —— 展开态是**系统控件**，跟 `[data-theme]`
  无关（浅色面板 + 深色系统 = 一块深灰菜单），字体 / 打勾 / 选中态全改不了。桌面改成
  `makeDropdown`（自绘 listbox，portal 到 body；`.dropdown-menu` 的 z-index 85 > 弹窗 80），
  **≤720 仍返回原生**（系统滚轮选择器更好用）。闭合态用 `#sched-form .dropdown-btn` 对齐
  `.modal-input`：32px、`--surface-2` 底、等宽 13px —— 一行七个控件才对得齐。
  - 坑 1：菜单定位要收边。居中弹窗靠底那几行往下展开会出视口，现在不够高就向上翻、贴右边就左移。
  - 坑 2：`renderScheduleForm()` 每改一个控件都重建整张表单，菜单挂在 body 上会变孤儿（看得见、
    点不动）—— `closeOpenDropdown()` 在重画前先收。
- **预算**：`budget_ms` 是**单次运行**的墙钟上限（默认 300 秒；插件注册时可以给
  `suggest_budget_ms`）。超了由 `engine.rs` 掐断并把 `stats.budget_kills` +1，错误文本是
  「CPU 预算耗尽（Nms 墙钟死线）」；它算 error，所以**连续超预算会触发熔断**
  （`advance()` 里 `consecutive_failures` +1）。列头改成「单次预算」并带 title。
- **跑过**：原来绑的是 `TaskView.runs` —— 内存计数器，重启归零。用户看到「全是 0」就是这么来的：
  面板 22:16 重启，而几条任务的下一次都在未来（mgmusic 23:46、daily 次日 08:00…）。
  现在 `/api/state` 增加 `runs_total`（`runs::totals_by_task`：一条
  `GROUP BY plugin, task` 聚合），列里显示历史数；「本次启动以来 N 次」放 title 与详情页；
  `sortBy` 的 getter 也跟着换成历史数（列里显示什么就按什么排）。
- 守卫：`ui-check` 3 条 —— 「计划下拉：桌面自绘、手机原生」「『预算』列头是『单次预算』并带说明」
  「『跑过』显示历史次数（不是本进程计数）」；`cargo test` 的
  `historical_run_totals_are_counted_per_task` 钉住聚合口径。


### 单次预算改成能就地改（第 207 轮）

现象：用户在插件配置里把「日常预算」从 600 秒改成 900，任务仍按 600 秒跑。

- 根因两层：① 插件 `entries/daily.ts` 把 `daily_budget_s` 夹在 60–600（`MAX_BUDGET_MS = 6e5`），
  900 落盘了但注册时按 600 报；② 面板 `tasks.budget_ms` **只由「插件注册」和「采纳建议」写**，
  `/api/tasks/*` 里没有改它的入口，`docs/scheduler.md` 那张表自己写着「面板没有改它的入口」。
  而插件配置改完默认**不重载**（抽屉里「保存后重载插件」默认不勾），所以连建议值都不动。
- 实测链条（临时实例，插件复刻 mcloud 的钳法）：初始 600000 → 改配置 300（不重载）仍 600000 →
  只重启面板仍 600000 → 显式重载插件 300000。
- 修法：`Task` 加 `override_budget: Option<u64>`（与 `lead_override` 同构）、库加
  `tasks.override_budget_ms`、纯函数 `budget_after_override(suggest, over)` 决定生效值、
  `Cmd::SetBudget` + `POST /api/tasks/{plugin}/{name}/budget`、计划页底部一行「单次预算（秒）」
  （下面灰字写上限与插件建议，填超了当场变红）。
- 口径与「改计划」完全一致：人改的落库，插件热重载和面板重启都不回退；
  「恢复插件建议」把计划和预算一起清（显示条件从只看 `cron_override` 改成两者任一）。
- 插件报的预算从此只是**建议**：mcloud 内部仍按自己的 600 秒节奏，面板不再在 600 秒掐断它。
- 守卫：`ui-check` 4 条（输入框预填当前值、旁边写清上限与建议、超上限变红、保存后后端真是 900000）
  + `cargo test` 的 `override_budget_wins_over_the_registration`、
  `task_budget_route_validates_and_reports_the_override`。
- 反向例：把 `budget_after_override` 里 `Some(v)` 那一支改成返回 `suggest`，第一条会红；
  把路由的严格键校验去掉，「拼错的键 → 400」会红。

### 插件不再自己夹预算，天花板交给面板（第 208 轮）

上一轮把入口做出来了，但插件那边还留着一道自伤：`entries/daily.ts` 里 `MAX_BUDGET_MS = 600_000`。
用户填 900 秒 → 落盘 900 → 插件注册时按 600 报 → 面板「建议」600 → 用户以为没生效。

- 插件侧删掉那道上限，只留下限 60 秒（低于它连一个账号都跑不完，是填错了）。
  口径收进 `src/mcloud/dailyBudget.ts`（`MIN_BUDGET_S` / `MAX_BUDGET_S` / `DEFAULT_BUDGET_S` /
  `dailyBudgetMs`），路由、绑定表、入口三处都用它，不再各写一个数。
- `MAX_BUDGET_S = 43200`（12 小时）**是面板的**天花板（`run.budget_max_ms` 的最大值），
  不是插件自己选的：插件侧只做「不低于 60」，再往上让面板夹。
- 面板这边原来夹得**静默**：插件报 7200 秒、上限 5400 秒时生效值变 5400000，日志一个字都没有。
  现在打一条 warn：`任务 X 的建议预算 7200s 超过上限 5400s（run.budget_max_ms），按上限算；
  想要更长的单次预算请调大 run.budget_max_ms（最多 43200s）`。
- 设置页那两格的说明也跟着改：`run.budget_ms` 从「单个任务在任务里写 budget_ms」
  （那时没有入口，是空话）改成指向任务页；`run.budget_max_ms` 明说它是**所有任务的天花板**、
  超了会被夹且日志有 warn。
- 读数（临时实例，真插件）：插件配置填 900 → 任务 `budget=900000`；填 7200（旧版会被夹回 600）→
  `budget=5400000` + 一条 warn；把 `run.budget_max_ms` 调到 3 小时再重载 → `budget=7200000`。
- 守卫：插件仓 `test/dailyBudget.test.ts` 4 条（900 不被夹、到 12 小时照收、缺省/越下限用 600、
  小数秒取整）；面板 `an_over_cap_suggestion_is_clamped_and_says_so`；
  `ui-check` 一条（「单次运行上限」的说明写了天花板与被夹）。
- 反向例：把 `dailyBudgetMs` 里的 `sec * 1000` 改回 `Math.min(sec * 1000, 600_000)`，
  「填 900 秒就是 900 秒」当场红。
### 运行页「整行可点」改回「只有标签可点」

现象：「这个可点击按钮范围太宽容易误触」。

- 原来 `.act` 是 `width: 100%` 的大按钮，标签 + 说明都在里面 —— 右侧空白也算命中区，
  而「恢复定时」「删除任务」都是一点就生效的动作（删除还有确认框兜着，暂停/恢复没有）。
- 现在一行是 `.act-row` = `<button class="act">标签</button>` + `<span class="act-hint">说明</span>`：
  只有标签可点（`flex: none`，宽度按字走），说明是纯文本。危险行用 `.act-row.act-danger` 上色。
- 手机上只把标签按钮的内边距加高（8px 12px），**说明仍然不接点击** —— 误触的根源是整行命中，
  不是标签小；把整行做成大按钮在手机上反而更容易点错。
- 守卫：`ui-check`「运行页只有标签可点（不是整行）」—— 断言按钮宽度 < 弹窗宽度的一半。

**补的布局收尾**（同一处的截图反馈）：

- 标签用**固定列**（`grid-template-columns: 76px 1fr`），说明从同一条竖线开始 ——
  之前是 flex + 换行，说明的起点跟着标签字数跑（执行 / 加载插件 / 删除任务 三个起点），看着没对齐；
- 打开弹窗时**不再把焦点给第一颗动作按钮**：那会在「执行」外面留一圈蓝色焦点框（像被选中），
  而且键盘一进来就站在一颗危险按钮上。现在焦点落在 `.modal-card`（`tabindex=-1`，无轮廓）；
- 触屏（`@media (hover: none)`）给标签补一圈边框 + 底色：没有 hover 时它们只是一串粗体字，
  看不出能点；边框不改变宽度，也不改变命中区；
- 标签不再用负 margin 抵消内边距 —— 触屏带边框时左边框会被顶到卡片外（实测截图）。

计划表单里的控件按内容给上限（`#sched-form .field-inline > .modal-input` 260px、
时间 172px、数字 110px）。弹窗 560 宽，装的却是「每天」「10:00」这种三五个字的值，
铺满 520px 全是空白。

### 下拉选中后不刷新触发器 / 抖动单位归一

现象：幅度 3 分钟，短句写 `± 3s`；换小时以后短句 `± 1h`，下拉还显示「分钟」。

- 自绘下拉（`makeDropdown`）原来只在 build 时算一次 `chosen`，点选后不碰触发器。
  筛选下拉「选完重画整页」所以看不出问题；计划表单的 `refresh()` 只刷短句/预览，
  标签就停在旧值。修法：`li` 的 click 里顺手更新 `label.textContent` 与 `aria-selected`。
- 抖动那条「幅度」行：`plan.jitter` 原来用 `durToStr(jMs)` 归一（60 分钟 → `1h`），
  和表单里显示的单位对不上。现在按选中单位写回 `n + unit`；数字也改成 `input` 事件即时生效
  （以前 `change` 要失焦/回车，用户以为改不动）。
- 守卫：`ui-check` 两条（选完立刻改文字 / 改数字立刻进短句）；窄屏是原生 select，自动跳过第一条。
