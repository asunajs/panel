# host API：能力、出站门（SSRF）、自检

## host-api 契约

三态：**已定**＝已确认 / 计划已批准 / 有一手读数 · **建议**＝agent 侧未拍板 · **❓**＝未测。

**状态：Stage 1 已实现。** 本文描述的是 `src/hostapi.rs` 的现状；每条限额都标了
 enforcement 位置。Stage 0 的引擎判据在 [engine.md](engine.md)。

### 1. 全 async（已定）

已定：host-api **全部 async**，插件写 `await host.fetch(...)`。

**这不是偏好，是唯一形状**（已定，有读数）：LLRT **没有 `node:worker_threads`**
（判据 5 实测 MISSING），所以旧版那套 fd3/fd4 + SAB + `Atomics.wait` 的同步 RPC 桥
在新引擎上不可能实现。进程内 native async op 已实测通（`await sleep(40)` → 41ms）。

实现形状：`ModuleBuilder::with_module(HostModule)`，op 用 `Func::from(Async(f))`，
Rust 侧 `Ctx::spawn` 挂到 tokio，返回 Promise。**没有 RPC，没有序列化边界。**

### 2. 最小集（已定＝计划批准的范围）

第一版只做这些，其余子系统后续逐个移植：

| 组 | op |
|---|---|
| 日志 | `log` / `debug` / `info` / `warn` / `error`（debug 0.8.2 起：记「正常但没人想逐条看」的内部流程；照常落库，界面/查询单独 debug 档） |
| DB | `sqlite_query` / `sqlite_exec` |
| 网络 | `fetch` |
| 时间 | `sleep` |
| 注册 | `register_cron` / `register_handler` / `run_once`（临时跑一次，不建任务行） |
| 通知 | `notify(title, body?)` —— 进面板通知列表；配了 `PANEL_NOTIFY_WEBHOOK` 也 POST 出去（见 [notify 一节](#通知)） |
| 配置 | `config`（**热**：界面上保存后立刻读到新值，见 `config_store.rs`）；`self_config`（**这个插件自己的**配置，见下） |
| 路径 | `plugin_dir()`（目录式插件自己的目录，单文件插件 `null`）；`plugin_data_dir()`（`plugin-data/<name>/`）—— 给 `node:fs` 拼绝对路径用，见下 |


#### `fs` 与路径 API

`node:fs` 是 LLRT 内置模块，**没有沙箱**：能读写面板进程有权限的任意路径（与 Node 一致）。
面板不再给它加门 —— 唯一的约束是运行身份本身的权限。所以「装插件 = 把文件权限交给它」。

`fs` 的相对路径按**面板进程 cwd** 解析（不是插件目录），因此读插件自己的资源要用绝对路径：
`await host.plugin_dir()`（目录式插件 = `plugins/<name>/`；单文件插件 = `null`）与
`await host.plugin_data_dir()`（`<data>/plugin-data/<name>/`，配置就在那）。

三个目录变量（`PANEL_DATA_DIR` / `PANEL_PLUGINS_DIR` / `PANEL_SCRIPTS_DIR`）在启动时会被解析成
**绝对路径并回填进进程环境**，所以插件用 `process.env.PANEL_DATA_DIR` 也读得到（0.3.x 时代的老
写法照旧能用）；面板没设这些变量时按默认 `data` / `plugins` / `scripts` 展开 —— 见 pitfalls 第 122 条。

导出的函数一共 15 个：`readFileSync` `writeFileSync` `readdirSync` `statSync` `lstatSync`
`mkdirSync` `renameSync` `rmSync` `rmdirSync` `chmodSync` `accessSync` `mkdtempSync`
`symlinkSync` `constants` `promises`。**没有 `existsSync`**（实测 `typeof === 'undefined'`），
也没有 `copyFileSync` / `createReadStream` / `realpath`；`readdirSync('/')` 会报
`IO Error: No such file or directory`（普通目录正常）。这些差异是 LLRT 侧的，面板不改。

#### 两份配置

| | `host.config()` | `host.self_config()` |
|---|---|---|
| 是什么 | **面板级**配置，所有插件拿到的快照一样 | **这个插件自己的**配置 |
| 文件 | `<PANEL_DATA_DIR>/config.json` | `<PANEL_DATA_DIR>/plugin-data/<name>/config.json` |
| 谁改 | 设置 → 配置（整份编辑） | 插件卡片 → 配置（界面里改，保存后自动重载该插件） |
| 没有时 | `{}` | `{}` |

为什么分两份：面板级配置是**全局面**（日志等级、通知渠道），插件自己的是**它的事**
（账号、映射表）。混在一份里，插件越多越没法看，而且改一处容易把别人的段落冲掉。
插件的数据目录不会随插件文件更新被覆盖，也不会被 `/plugins/` 静态服务暴露。

**第一版明确不做的**（现在多半已经补上了，逐个看 [plugins.md](plugins.md)）：
推送、备份/恢复、脚本任务、上传、完整鉴权面（先单令牌）、Bun/Node 外部运行时。
**仍然不做**：市场、插件 UI 的 iframe 隔离源。面板自身的优雅自更新已有（`update.rs`），但不作为插件 host op 暴露。

#### 同步 op（给「同步步骤机」风格的插件）

| op | 说明 |
|---|---|
| `http_fetch(url, opts?)` | 和 `fetch` 同一份实现（SSRF 门、重定向、1 MiB 上限），但**阻塞** |
| `sqlite_query_sync(sql, params?)` | 和 `sqlite_query` 同形，**阻塞** |
| `sqlite_exec_sync(sql, params?)` | 和 `sqlite_exec` 同形，**阻塞** |

插件生态里有一族是同步步骤机写的（`const r = http_fetch(...)` 用了几百处，mcloud 就是），
把工厂改 async 会连锁改到底。实现见 `src/sync_bridge.rs`：JS 线程阻塞等，实际工作在
**独立线程**的 current-thread runtime 上跑（不在 tokio worker 里 `block_on`，也不占着 worker）。
代价写清楚：同步 op 会占住这个插件的引擎线程，一次慢请求会推迟它自己的其它工作。

#### 注册任务

```js
register_cron(name, cron, budget_ms?, opts?)           // 定时任务
register_handler(name, handler, budget_ms?, opts?)     // 只手动/被派发的任务
```

`register_handler` 的 `budget_ms`（**0.4.1 起**）：这条手动任务的执行预算，缺省 300000（5 分钟，`PANEL_BUDGET_MS` 可改）。
多请求的长链路（十几个请求带间隔的那种）在注册时就要声明，否则跑到一半被预算掐死 ——
表现是任务失败、error 里一句「预算耗尽」。钳法与 `register_cron` 相同（`[1, 5400000]`）。
同名 cron 任务来注册时（`register_cron` + 同名 handler 的标准配法），预算以 `register_cron`
给的为准 —— 那条建议里本来就有它。

`register_handler` 的 `opts`（可选）：

| 字段 | 说明 |
|---|---|
| `paused` | `true` = 这条任务**注册即暂停**：只留手动入口，定时不跑 |
| `hidden` | `true` = **内部任务**：能按名字跑（`POST /api/tasks/<插件>/<任务>/run`，可带 `{params}`），但**不在任务页露面**。插件把一次性调用当内部实现时用它 —— 否则任务页会多出一行没人看得懂的「sign / 手动 / 8 分 0 秒」 |

为什么需要 `paused` 而不是「注册完再 `set_job_paused`」：两条消息走**不同的通道**
（注册走 `reg`，暂停走 `cmd`），队列之间没有顺序保证 —— 分两步写会被注册那一下按库里的
`enabled` 覆盖回「启用」（央视频的 `daily1` 就这么漏成了启用，定时照跑）。给成参数就和注册
同一个动作，天然有序；插件每次加载都会重新声明，所以它不需要落库。

`cron` 认五段式（`0 8,20 * * *`）和 `@every <n><s|m|h|d>`。`opts`（可选）：

| 字段 | 说明 |
|---|---|
| `params` | 派发时**原样**交给 handler 的 `payload.params`。没给是 `null`（JSON 里没有 undefined），判空写 `p.params == null`。形状由插件定，面板只存和交回 |
| `lead_ms` | 在 cron 目标前多久唤醒，`0 ~ 3600000`。越界**报错**（不静默截断） |

`lead_ms` 提前那一拍派发时，事件里 `early: true` 并带上 `lead_ms` —— 插件据此知道
「还没到点，可先做准备」。它和 `set_job_schedule` 写的是同一个字段（落库，重启不丢）。

> `lead_ms` 有两个来源：`register_cron` 的 opts（**插件默认值**，每次注册都以它为准）和
> `set_job_schedule`（**人的改动**，落库、热重载和重启都留住）。超上限（`LEAD_MAX_MS` = 1 小时）两边都报错。

```js
register_cron('兑换', '0 10 * * *', 600_000, {
  params: { accounts: ['a', 'b'], mode: 'fast' },
  lead_ms: 120_000,
});
```

#### 任务状态（set_job_*）

| op | 说明 |
|---|---|
| `set_job_paused(name, paused)` | 暂停/启用一条任务的定时（等价于界面上的暂停，落 `enabled`） |
| `set_job_summary(name, text)` | 卡片上的一行摘要（空串 = 清掉） |
| `set_job_blockers(name, list)` | 现在还不能跑的原因；**空数组 = 就绪**。非空只挡**定时**触发，手动运行照旧 |
| `set_job_schedule(name, {expr, lead_ms})` | 换调度（写的是面板的 `override_expr`，界面上能「恢复默认」）+ 提前唤醒量 |

`name` 两种写法：`'任务名'`（自己的），或 `'插件名/任务名'`（**同组** —— 插件名第一个
`-`/`_` 之前那段相同，例如 `mcloud-daily` 可以改 `mcloud-exchange` 的）。别的组直接报错，
不静默。这是便利边界，不是安全边界（插件本身是可信代码）。

语义细节：

* blockers 非空时，定时那拍**不补触发**：计划直接对齐到下一次（只记一行 warn 日志）；
* `lead_ms` = 提前多少毫秒唤醒（上限 1 小时）。提前那一拍派发时事件里 `early: true`、
  带上 `lead_ms`，插件据此知道「还没到点，可先做准备」；
* 这些状态**落库**：插件重新注册、面板重启都不会被冲掉（`tasks.enabled/summary/blockers/lead_ms/override_expr`）。
* 脚本里没有任务表：脚本调 `set_job_*` 会直接报错，而不是静默无事发生。

#### 一次性调用：`host.run_once(name, opts)`

``````js
// 想生成几条就几条；数量、每条多长、什么时候，都是插件说了算
await host.run_once('sign', { params: { account: 1 }, budget_ms: 20 * 60 * 1000 });
await host.run_once('sign', { params: { account: 2 }, budget_ms: 20 * 60 * 1000 });
await host.run_once('sign', { params: { account: 3 }, at: Date.now() + 60_000 });
// → { ok: true, state: 'queued', position: 1 }
``````

| 键 | 说明 |
|---|---|
| `params` | 原样进 `evt.params` |
| `budget_ms` | 这一次的预算；缺省用默认预算，上限是 `run.budget_max_ms`（默认 90 分钟） |
| `at` | 毫秒时间戳；缺省 = 立刻。到点才允许开始 |

语义（0.10.0 起）：

1. **每条一个进程**：和定时任务同一个执行路径，各自冷启动、各自退出。
2. **同一个插件串行**：插件之间并行，插件内部一次只跑一个 —— 插件把状态写进
   `plugin-data/<名字>/state.json`，两个进程同时写会互相踩（2026-12-04 央视频实测 ENOENT）。
3. **落库**：请求写进 `oneoff` 表，面板重启不丢；`position` 是它排在第几（1 = 下一个跑）。
4. **不建任务行**：不进任务页主表；运行记录留着（按 `name` 查得到），重名自动加序号
   （`sign` → `sign#2`），handler 名仍是注册时给的那个。
5. 失败只记运行记录 + 通知，**不熔断**（一次性调用没有「下一拍」）。

什么时候该用它、而不是 `register_handler` + `register_cron`：

- 一次性的活（登录后补一次同步、点了按钮才跑的事）；
- 「一个账号一条」这种数量由数据决定的任务 —— 注册 cron 要给每个账号编一个错开的时间，
  账号一多就撞车（央视频那个插件：`minute = (i*20)%60` 到第 7 个号就和第 4 个撞了）；
- 想让每个号各留一条运行记录，而不是一条大 run 里混着 8 个号。

反过来，**周期**任务仍然用 `register_cron`：它有下一次、有熔断、有「落后几拍」的记录，
这些是一次性调用故意没有的。

#### 面板版本：panel.version() / panel.atLeast()

```js
import { panel } from 'panel:host';

panel.version();          // "0.4.0" —— 正在跑的面板版本
panel.atLeast('0.3.0');   // true / false —— 够不够这个版本
```

`panel` 同时是**全局**（裸名 `panel.version()` 也能用），两处是同一个对象。

用途是**能力降级**，不是硬拒：

```js
if (panel.atLeast('0.3.0')) {
  // 走新路径
} else {
  log('面板版本较旧，走兼容路径；建议升级');
}
```

- 版本比较是 **semver**：`0.3` ≡ `0.3.0`、`v` 前缀忽略、`0.3.0-rc.1 < 0.3.0`；
- 非法版本串**抛错**，不静默返回 `false` ——「版本写错了」和「版本不够」是两件事。

⚠ 这个实现**没有**搬基线的 `/* @panel {"min":"0.3.0"} */` 加载期闸门：
面板-llrt 是重写，版本线（0.1.x）与基线（0.3.x）不是同一条，照基线的 min 硬拦会把
「明明能跑」的插件挡在门外。所以 `atLeast('0.3.0')` 在这里返回 `false` 是**正常的**
——它表示「别假设 0.3 的能力都在」，而不是「面板坏了」。

```text
读数（2026-11-12，真面板）
  version=0.4.0
  atLeast 0.0.1 = true    atLeast 0.3.0 = false    atLeast v0.1 = true
  非法 → "nope" 不是合法版本号（要 semver，例如 "0.3.0"）: unexpected character 'n'
```

#### 出站：邮件 / WebSocket / TLS 后端

挪到单独一篇了：[host-api.md](host-api.md)。
一句话：`smtp_send(opts)` 发邮件、`ws_open/send/recv/close` 长连接、
`fetch` 的 `tls: 'rustls' | 'native'` 选 TLS 后端、`binary: true` 把响应字节装进 `body_base64`；三者共用一道 SSRF 门与一份信任库。

#### 通知

notify(title, body?, {level})：插件主动喊话。`level` 取 `info`（默认）/ `warn` / `error` —— 推送规则可以按 `min_level` 卡，写死 info 会让「一趟挂了」这种被静默丢掉。落到面板的通知表（铃铛上的未读数），
配了 PANEL_NOTIFY_WEBHOOK 时额外 POST 一个 JSON 到那个 URL：

```json
{ "ts": 1794409631603, "level": "info", "plugin": "hello", "task": null,
  "run_id": 267, "title": "备份完成", "body": "3 个插件已导出" }
```

- **不阻塞调用方**：记录和投递都在后台，插件不会因为 webhook 慢而被拖住。
- **失败也只进日志**：webhook 挂了不会让任务失败 —— 通知是旁路，不是依赖。
- 任务失败、熔断由调度器自己发通知（level=error），插件不用操心。
- URL 是**运维填的**（环境变量），不是插件给的，所以不套插件的 SSRF 门；
  插件只能决定标题和正文。

#### 2.1 DB 必须走 host-api（已定）

LLRT **没有 `node:sqlite`**（判据 5 实测 MISSING）⇒ 插件不能自己开库。
宿主侧用专用 DB actor（`src/db.rs`），**不用**基线那种 `Arc<Mutex<Connection>>` +
168 处 `lock().unwrap()`（基线 `src/db.rs:11`，poison 之后全 500）。错误向上传播。

#### 2.2 结构化数据过边界走 JSON 文本（已定，有编译期读数）

rquickjs-core 0.14 **没有 serde feature**，vendored LLRT 全树零 `serde_json` 使用
（`grep -r serde_json vendor/llrt --include=*.rs` 无命中）。所以不存在现成的
`serde_json::Value ↔ JS Value` 转换器，`Func::from(Async(f))` 也不接受 serde 类型
（编译报 `Async<_>: IntoJsFunc not satisfied`）。

选择的形状：**op 的入参/返回值是 JSON 文本**，JS 侧由一个包装工厂
（`src/hostapi.rs` 的 `WRAP`）用引擎自己的 `JSON.parse/stringify` 转成对象。
插件看到的仍是 `await host.sqlite_query(...)` 返回对象，文本边界对插件不可见。

代价：每次调用多一次序列化 + 一次解析。对 sqlite 行结果（≤1000 行）与 fetch 响应
（≤1 MiB）这个量级可接受；**不**为它造 native 转换器。

#### 2.3 可选参数必须把参数列表填满（已定，有实测）

三个现成 helper 各覆盖一半，没有一个覆盖「少传 **或** 显式 undefined」：

| helper | 少传一个参数 | 显式 `undefined` | 出处 |
|---|---|---|---|
| rquickjs `Opt<T>` | None ✔ | 转换错 ✘ | `rquickjs-core-0.14.0/src/value/params.rs:291-303` |
| LLRT `Undefined<T>` | **arity 错 ✘**（没实现 `FromParam`） | None ✔ | `vendor/llrt/libs/llrt_utils/src/option.rs:10` |
| LLRT `NullableOpt<T>` | None ✔ | 转换错 ✘ | `vendor/llrt/libs/llrt_utils/src/option.rs:83` |

实测读数：`host.register_cron('h','@every 1h')` 用 `Undefined<u64>` 时报
`TypeError: Error calling function with 2 argument(s) while 3 where expected`。

⇒ `WRAP` 里每个带可选参数的 op 都写成显式形参再转调 raw
（`register_cron: async (name, cron, budget_ms) => raw.register_cron(name, cron, budget_ms)`），
把参数列表填满，同时满足两种语义。**新增 op 时照这个形状写**，否则少传参数会炸。

### 3. 限额（沿用基线，计划已批准）

| 项 | 值 | 现状 / enforcement |
|---|---|---|
| `sqlite_query` 结果行数 | **1000 行**，超了 `truncated: true` | 已实现 `src/hostapi.rs` `ROW_CAP` |
| `fetch` 响应体 | **不设上限**（2026-11-12 起） | 插件是可信代码，正文要多少给多少；`truncated` 字段留着但恒为 false。实测 3 MB 响应 → `len=3000000, truncated=false`（rustls 与 native 两条路都验过） |
| `fetch` `timeout_ms` | 默认 **10000**，钳到 `[100, 60000]` | 已实现 `clamp_timeout`；实测 500ms 打 4s 慢响应 → 502ms 报超时 |
| `fetch` 重定向 | **≤3 跳，每跳重判 SSRF** | 已实现 `MAX_HOPS`；实测自环 → 「重定向超过 3 跳，已中止」 |
| 单插件定时器 | 基线 **256 条** | **加载期拦掉了**：LLRT 原生定时器是进程级单例，与本项目「1 插件 1 runtime、随时析构」冲突 —— `setInterval` 会让 `load` 卡住、待触发的 `setTimeout` 让卸载等它烧完。现在 `setInterval` 直接抛错，`setTimeout` 上限 5000ms。要等用 `await host.sleep(ms)`，要周期用 `register_cron`。详见 [engine.md](engine.md) |
| `config` 体积 | **4 MiB**（`PANEL_CONFIG_MAX_BYTES` 可调，下限 4 KiB） | 已实现：`src/config.rs`。超限**拒绝启动**并报出真实字节数，不截断（截断 = 插件看到半个配置）。基线那个 64 KiB 是**任务参数**的上限，不是配置 |
| 执行预算默认 | 基线 600000ms（10 分钟） | **300000ms（5 分钟）**，`PANEL_BUDGET_MS` 可改（`config::budget_ms()`，夹在 1s–90min）。0.4.2 之前是 30000ms，实测太紧：拉一次接口/下个文件经常卡在边界上被判超时。想收紧就在任务上写 `budget_ms` |
| **新版执行预算上限** | **5400000ms（90 分钟）** | 已实现 `MAX_BUDGET_MS`；单测钉着 20 分钟放行、90 分钟封顶、0 钳到 1 |

`fetch` 的 `body_error`（传输层读正文失败）如实透传给插件，不吞。

### 超时错误会区分「网不通」与「服务端慢」（0.5.1）

以前超时只有一句 `请求超时（20000ms）`，分不清这两种情况 —— 2026-11-16 08:00 那趟
`mcloud-daily` 就是这样：17 条请求全在 20 秒上打光（整趟 343 秒），光看日志没法判断
是断网还是对端慢，只能人再手动 curl 一遍。

现在超时分支会在 **2 秒内**对同一 host:port 补一次 TCP 探测，把结论写进错误里：

| 探测结果 | 错误文案 | 该怎么理解 |
|---|---|---|
| 连得上 | `请求超时（20000ms）：已探测：m.mcloud.139.com:443 连得上（38ms），是服务端没回响应或太慢` | 线路没问题，重试/调大 `timeout_ms` 有意义 |
| 连不上 | `请求超时（1500ms）：已探测：93.184.216.34:80 2 秒内连不上，先查网络/链路` | 网络/对端不通，重试没用 |

两种 TLS 路径（rustls 默认、`tls:"native"`）都带；native 那条还会把**连接失败**单独报成
`连接失败（native-tls）：…`，不再混进「请求失败」。代价只在超时路径上多花最多 2 秒，
正常请求一点不受影响。

### `timeout_ms` 是「请求预算」，冷连接另给建连余地（0.6.3）

2026-11-17 15:45 领奖页反复「读不到 —— 请求超时（1500ms）：已探测：m.mcloud.139.com:443
连得上（1368ms）」。那句「连得上（1368ms）」就是线索：**建连本身比预算还长**。

先把基线量清楚（16:35，本机 Wi-Fi 5GHz，60 发 × 3 分钟，同一 host）：

| 项 | p50 | p90 | p99 / max |
|---|---|---|---|
| 建连 + 握手（node，HEAD 请求） | **323ms** | 388ms | 693ms |
| 其中 DNS | 3ms | 5ms | 26ms |
| 其中 TCP | 87ms | 97ms | 105ms |
| 其中 TLS | +176ms | | |
| curl 直连对照（同时刻） | 280~350ms | | |
| 同机对照 api.github.com / www.baidu.com | 365ms / 339ms | | |

⇒ **「握手要几秒」是错的**，正常就是 0.3 秒上下，和访问别家一样。

会咬人的是**丢包后的重传定时器**：RTO 从 1 秒起翻倍（1 / 3 / 7 秒）。15:45 那段时间面板
进程内的 `TcpStream::connect` 量到 **1.37 / 1.88 / 1.96 秒** —— 正好是「正常握手 + 一次 RTO」。
插件给 1500ms 时，0.4 秒握手 + 1 秒 RTO = 1.4 秒，一发就顶到墙；而超时又会把池里那条
连接丢掉，下一发还是冷的（**超时会自己续自己**，影子实例连打 4 次全超时、读到 0 件）。

所以现在分两段算：

| 情况 | 实际预算 | 说明 |
|---|---|---|
| 这个 host 上一发**成功**过、且不到 15 秒 | `timeout_ms` | 连接还热，按插件要的算 |
| 否则（冷） | `max(timeout_ms, 4000)` | 够「正常握手 + 两次 RTO」（0.4+1+2 秒） |
| 幂等方法（GET/HEAD/OPTIONS）**失败** | 用**剩下的上限**重试一次 | 链路抖一下不该等于一次失败 |
| 任何方法**建连失败** | 同上，重试一次 | 一个字节都没发出去，重试是安全的 |
| 写操作（POST/PUT/PATCH/DELETE）超时 | **不重试** | 「上游动作已经发生、任务却报失败」比多等一会儿糟得多 |
| 整发总上限（含重试） | `timeout_ms + 4000` | 一次 web 调用只有 30 秒，别让重试把它吃穿 |

⚠ 超时文案会带上实际预算，例如 `请求超时（4000ms，含冷建连预算）：已探测：…` ——
看到「含冷建连预算」就说明那一发是在建连上超的，不是服务端慢。

⚠ 重试只在**同一跳**上做，不和重定向的 `MAX_HOPS` 叠加；被 `stop()` 打断时照旧立刻返回
`AbortError`，不会因为重试把「停止」拖住。

另外记一条常被误判的事实（2026-11-16 测过）：**出站不读任何代理环境变量**。
`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 设了也没用 —— 默认链路是 hyper + `HttpConnector`
（没有代理层），`tls:"native"` 那条显式 `.no_proxy()`。实测把三个变量指到死端口
（`127.0.0.1:9`）后往 `https://www.baidu.com/` 发请求，两条路仍是 258ms / 255ms HTTP 200。
这不是环境变量的问题；要走代理得新增功能，不是配置项
（用户向说明见 [user/troubleshooting.md](user/troubleshooting.md)）。

⚠ **`fetch` 的 `body` 默认是 lossy UTF-8 字符串**（`String::from_utf8_lossy`）。
实测 windows-1252 响应 `café 中文` → `caf ??`：**非 UTF-8 字节在到插件手里之前就丢了**，
插件无法再按 latin1/GBK 解。基线央视频修补链里的「latin1 解码」在这一层做不到。

**fetch 同时在 globalThis 上**（裸名 `fetch(input, init?)`，不用 import），而且是
**标准 Web 契约**：返回真正的 `Response`（LLRT 自己的类）——`.text()`（utf-8 + 剥 BOM）、
`.json()`、`.arrayBuffer()`、`.bytes()`、`.ok/.status/.statusText/.url/.headers.get()`
全套原生方法；`init` 认 `method / headers（对象或 Headers 实例）/ body / redirect`。
`body` 可以是字符串，也可以是 **ArrayBuffer/Uint8Array**（二进制请求体走 `body_base64`
给出站门）。SSRF 门、预算、TLS 后端与 `host.fetch` 完全同一份实现（全局那个是
包装层：内部以 `binary: true` 调 `host.fetch` 拿原始字节，装进 Response）；LLRT 自带的
原生 fetch 被面板摘掉（直连 HTTP_CLIENT，绕过一切门），Request/Response 纯数据类保留。

两处已知偏差（诚实记录）：① 不支持流式读（`.body` 流存在，`.text()` 一次拿全）；②
`Response.redirected` 恒为 `false`（LLRT 的构造器不认这个 init 键），重定向本身照常发生。

`host.fetch` / `host.http_fetch`（模块导入那两个）**保持 JSON 契约不变**——mcloud 那族
靠它；要二进制响应就在模块入口用 `binary: true` 拿 `body_base64`（见上）。

**要二进制，opts 传 `binary: true`**（2026-11-14 落地，上面的 ❓ 就此销账）：
出参里 `body` 变空串、数据在 **`body_base64`**（原始字节的 base64，逐字节保真），
`fetch` / `http_fetch` 两条路（rustls / native TLS）同语义。为什么是 opt-in 而不是
永远都带：base64 会让每个响应多 33% 的体积，文本响应占绝大多数，让需要二进制的
调用方自己付这个成本。不按 charset 自动解（latin1/GBK 各是各的坑）—— 插件拿到
完整字节想怎么解都行，面板不做猜编码这种一定会错的事。

### 4. 两条预算怎么落到 op 上（已定，已实现）

- **CPU 预算**：`AsyncRuntime::set_interrupt_handler`，死线 = 该 invocation 的墙钟 deadline。
  **绝不用固定切片。** 已实测：精确触发、uncatchable、触发后 runtime 仍可用
  （回归测试 `engine_tests::cpu_budget_kills_a_busy_loop_and_the_runtime_survives`）。
- **挂起预算**：host 侧每个在途 op 用 `tokio::select!` 挂 `inv.cancelled()` 取消臂，
  停了投 `AbortError`，不让 Promise 永远挂着。
  长挂起不被切片打断的回归：`engine_tests::a_long_suspension_is_not_cut_by_a_fixed_slice`
  （`sleep(1200)` 在 10s 预算下跑满）。

⚠ **取消不能走 `ctx.with()`**：`idle()` 全程持 runtime 锁，外部 JS 访问会排队到插件跑完
（已实测，见 [engine.md §2.1](engine.md#21-idle-全程持锁已定硬约束)）。
stop token 必须在 idle 之前拿到手，之后纯 Rust 触发。

⚠ **stop token 绑 invocation，不绑插件、不绑全局**。基线 R1 High 就是绑错了层
（`src/engine.rs:815-834`）。跨插件取消回归已 PASS。

### 5. SSRF 门

挪到单独一篇了：[host-api.md](host-api.md)（判定表、门挂在哪一层、每条出口的读数）。
一句话：`src/outbound.rs` 里一道门，fetch / 重定向每一跳 / native TLS 都走它。

### 6. 日志脱敏（沿用基线的 6 道有序幂等）

基线 `src/log/mod.rs:705-727`，**顺序有意义**，前一条的结果会被后一条再扫一遍：

1. URL userinfo：`scheme://user:pass@host` → `scheme://***:***@host`
2. `Authorization:` / `Cookie:` / `Set-Cookie:` / `X-Api-Key:` … 整行值 → `***`
3. JSON 字段 `"token": "…"` → `"***"`
4. 裸 `key=value`（含 URL query 上的）→ `***`
5. `Bearer xxx` → `Bearer ***`
6. 11 位手机号 → 掩码

为什么这个顺序：JSON 那条必须排在裸 kv 前面，否则 `{"token":"abc"}` 里那个 `"`
会被当成 key 的分隔符；userinfo 排最前是因为它是**结构**脱敏（`user:pass` 两侧可能是
任意字符，包括 `=` `&`），先换掉后面才不会在密码串里做二次解释。这个顺序也保证**幂等**。

只排除**单字符值**（一个字符不可能是凭据），`token=x` 照样脱。

❓ **手机号掩码要不要保留尾号**：基线保留首 3 末 4，理由是「仍能区分账号」
（`src/log/mod.rs:712`）。新版是否照抄**未拍板**。
（另：本仓库**任何文档里都不许出现真实手机号**，示例一律用合成号。）

### 7. 代码纪律（已实现）

- `unsafe_code = "deny"`（`Cargo.toml`）+ 预算脚本 `scripts/check-unsafe-budget.sh`。
  脚本断言两件事：lint 还是 deny、`src/` 里**行首**的 `#[allow(unsafe_code)]` 数量**正好**
  等于 `EXPECTED`。**新版 `EXPECTED=0`** —— 产品代码零 unsafe（`grep -rnE '\bunsafe\b' src/`
  无命中）。只数行首 allow（朴素 grep 会把注释里提到的也算进去）；只数 `src/`，
  `spike/` 探针的 FFI 例外不属于产品预算。
  ⚠ **pipefail 坑**：`set -euo pipefail` 下 grep 无命中退出码是 1，会把整条管线判红 ——
  `EXPECTED=0` 时必踩。所以计数写成 `{ grep … || true; } | wc -l`，末尾那条列举 grep 也 `|| true`。
  三个方向都验过：绿（0 处）、红（注入一处 allow）、红（lint 改 warn），验完还原。
- `panic = "unwind"`（`Cargo.toml [profile.release]`）+ 引擎边界 `catch_unwind`，**已实现**：
  `scheduler.rs` 的 `catch_engine_panic` 把 `plugin.dispatch` 包起来，panic 收成 `Err` 走正常
  失败路径（`Cmd::Finished` → 清 `busy`/`in_flight` → 熔断计数）。不包的话，派发是
  `tokio::spawn` 出去、不 await JoinHandle 的，panic 会跳过末尾那条 `Cmd::Finished`，
  `busy` 永远卡 true，插件再也派发不动。回归：
  `scheduler_tests::catch_engine_panic_passes_ok_and_err_through` /
  `catch_engine_panic_turns_a_panic_into_a_failed_run`（&str 与 String 两种 payload）。
- `Invocation` 用 `#[derive(rquickjs::JsLifetime)]`（`engine.rs:41`），**不是**手写 unsafe impl，
  所以产品代码不需要任何 unsafe 例外（基线那 6 处、spike 那 2 处都不在产品预算里）。

### 8. 移植时最容易踩的三脚（已定，有读数）

1. **`process.versions.node == "0.0.0"`** ⇒ 任何 `>= 20.6` 版本闸在 LLRT 上失败。
2. **自定义 MD5 不能用标准 `createHash` 替代**；`createCipheriv` / `publicEncrypt` 等 Node 兼容方法已补齐，AES-CBC/ECB、3DES-CBC、RSA PKCS#1 v1.5/OAEP 可直接调用。RSA 用 Node 24 的 `({ key, ... }, buffer)` 签名，默认 OAEP-SHA1。
3. **`structuredClone` 缺失**（绕过 `Vm` 的代价）⇒ 见 [engine.md §1.1](engine.md#11-不用-vmfrom_options已定)。

现有插件（含央视频）**不能原样跑**，要按 async host-api 改写。这是已接受的重写代价。

逐个入口的自检读数（样例插件跑一遍）另开一篇：[host-api.md](host-api.md)。

## 出站响应压缩：走原生解压

`host.fetch` / `host.http_fetch` 现在**由 Rust 侧**处理响应压缩（reqwest 的 gzip / deflate /
brotli / zstd 特性）：

- 请求自动带 `Accept-Encoding: gzip, deflate, br, zstd`（调用方不用管，也没法覆盖成"不压缩"）；
- 上游回压缩体时**在这里就解开**，插件拿到的是**明文** `body`；
- 解压后 `content-encoding` / `content-length` 不再透传（已经不是那个字节数了）；
- 坏数据（声称 gzip 但内容是坏的）会走 `error` 分支，而不是给一段乱码。

⇒ 插件里**不要**自己 `gunzip` 上游响应；也不要在请求头里手写 `Accept-Encoding: identity`
去"绕开"压缩（面板会覆盖它）。

## 出站能力：邮件 / WebSocket / TLS 后端

> 从 [host-api.md](host-api.md) 拆出来的。三件事都是「插件往外连」，共用同一道 SSRF 门
> （[host-api.md](host-api.md)）和同一份信任库（`webpki-roots`）。

#### 发邮件：smtp_send(opts)

```js
import { smtp_send } from 'panel:host';

smtp_send({
  host: 'smtp.example.com',
  port: 587,                    // 不给就按 tls 推：implicit → 465，其余 → 587
  tls: 'starttls',              // starttls（默认）| implicit | none
  user: 'robot@example.com',
  pass: '…',
  from: '机器人 <robot@example.com>',
  to: ['me@example.com'],       // 也可以直接给一个字符串
  subject: '日常任务完成',
  text: '3 个账号都跑完了',
  html: '<b>3 个账号都跑完了</b>',   // text + html 都给 = multipart/alternative
});
// → { ok: true, response: "250 message accepted" }
```

| 字段 | 说明 |
|---|---|
| `host` | 必填。**过 SSRF 门**（和 fetch 同一套，见 [host-api.md](host-api.md)） |
| `port` | 1..=65535，越界**报错**（不静默截断成 4464） |
| `tls` | `starttls`（默认）/ `implicit` / `none`。**拼错报错**，不会默认成 `none` |
| `user` / `pass` | `user` 为空就跳过 `AUTH`（内网中继常见） |
| `from` | 可以写 `显示名 <a@b>`；**信封里只用裸地址**。含 `\r` / `\n` 的地址直接拒绝，不清洗 |
| `to` | 字符串或字符串数组 |
| `subject` / `text` / `html` | 至少给一个正文；中文主题走 RFC 2047 编码字 |
| `ca_file` | 额外信任锚（PEM），给自建 SMTP / 内网中继。必须是普通文件且 ≤ 1 MiB（`/dev/zero` 会拒） |
| `timeout_ms` | 默认 15000，夹在 1s ~ 60s |
| `ehlo` | EHLO 自报的名字，默认 `localhost` |

- 失败**抛错**，错误文本是服务器那句原话（`535 bad credentials` / `553 authentication is required`）。
- **阻塞调用**（和 `http_fetch` 同构），默认 15 秒，比默认执行预算长 —— 别放进要毫秒精度的链里。
- `tls: 'none'` 且 `user` 非空 ⇒ **拒绝**（明文通道上的 `AUTH` 只是 base64，等于明文过网）。
  这个开关只在宿主侧，插件打不开。
- 信任库与 `fetch` / `ws_*` 同一份（`webpki-roots`），目标机不需要装 CA。
- **不做附件**、不做 `8BITMIME` / `SMTPUTF8` 协商（正文一律 base64，头里有非 ASCII 就走编码字）。
  理由在 `src/smtp.rs` 文件头。

```text
读数（2026-11-12，真面板）
  tls:none      → {"ok":true,"response":"250 message accepted"}；服务器收到
                  Subject: =?UTF-8?B?5Lit5paH5Li76aKY5rWL6K+V?=、base64 正文、多收件人
  tls:implicit  → 自建 TLS 服务器 + ca_file：250；不给 ca_file → invalid peer certificate: UnknownIssuer
  tls:starttls  → 升级后重新 EHLO：250
  163:465       → TLS 握手通过，AUTH 被拒 535（假凭据，符合预期）
  tls 拼错      → tls 只认 "starttls" / "implicit" / "none"，收到 starltls
  回环          → 出站目标被 SSRF 防护拒绝：127.0.0.1（回环地址 127.0.0.0/8）
  端口 70000    → 端口越界（70000），必须是 1..=65535
```

⚠ 已知：`smtp.qq.com` / `smtp.gmail.com` 的 465 与 587 在握手后被对端直接断开
（`peer closed connection without sending TLS close_notify`），同机 `openssl s_client`
却能通 —— 本项目的 ClientHello 带了 SNI 与 TLS1.3（已 dump 核对），所以不是「没发 SNI」。
163 与自建服务器正常。主场景（自建 / 内网中继 / 常见服务商）不受影响，但这条没查清。

#### WebSocket（长连接）

| op | 说明 |
|---|---|
| `ws_open(url, opts?)` | 开一条连接，返回句柄（数字）。握手失败**抛错**，不留半死句柄 |
| `ws_send(id, text)` | 发一帧文本，入队即返回 |
| `ws_recv(id, timeout_ms?)` | 收一帧，**带超时**。默认 1500ms，最多 1800ms |
| `ws_close(id)` | 关掉，**幂等** |

`ws_recv` 返回**五种形状**（不是异常）：`{type:'text',data}` / `{type:'binary',hex}` /
`{type:'timeout'}` / `{type:'close',reason}` / `{type:'error',message}`。
**超时是结果不是错误** —— 插件按「一次调用推进一步」写：`recv(1500)` 超时等于
「这一步没收到东西」，状态落库、下次接着收，插件里不需要事件循环。

约束：同时最多 **8 条**连接；单帧 **256 KiB**（超了回 `error` 并关连接，不静默截断）；
**不自动重连**（重连策略是插件的业务判断）；句柄活在进程内存里，**面板重启后失效**，
插件拿到「句柄不存在」就应当重新 `ws_open`。

实现见 `src/wsclient.rs`（tokio-tungstenite）。同步语义由 `sync_bridge::run_on` 桥到
**进程级 runtime** 上 —— 长连接不能建在一次性 runtime 上：那个 runtime 一 drop，
socket 的 reactor 就没了，后续 send 会报「context is being shutdown」。

#### TLS 后端：`tls: 'rustls' | 'native'`

`fetch` 与 `ws_open` 都认这个选项（同一个判据，见 `wsclient::tls_choice`）：

| 值 | 传输 | 什么时候用 |
|---|---|---|
| `'rustls'`（默认） | LLRT 的 HTTP 客户端 / tungstenite + rustls | 绝大多数主机 |
| `'native'` | reqwest + 平台 TLS（macOS Security.framework / Linux OpenSSL） | **只给 CBC 套件的主机** |

rustls **不实现任何 CBC 套件**（设计选择，不是配置问题），所以只给 CBC 的主机在默认路径上
必然握手失败。`tls:'native'` 走另一条传输，**每跳仍然过 SSRF 门**、仍然不自动跟重定向、
正文上限与默认路径相同（2026-11-12 起不设上限；`binary: true` 同样给 `body_base64`）。

实测（2026-11-12，mcloud 直播那两个主机）：

```text
GET https://v.cmcc-cs.cn/             rustls → 失败(Connect)      native → 200
GET https://videoim.cmcc-cs.cn:20102  rustls → 失败(Connect)      native → 200
WSS wss://videoim.cmcc-cs.cn:20102/   rustls → HandshakeFailure  native → 过了 TLS（HTTP 200，不是 101）
```

## SSRF 门

> 从 [host-api.md](host-api.md) 拆出来的：它比「op 清单」长得快，单独一篇更好读。
> 代码在 `src/outbound.rs`（fetch / 重定向 / native TLS 三条路共用同一道门）。

### 判定表（沿用基线）

**必须自己做。** LLRT 的 `llrt_net_policy` 已逐条核过：`set_deny_list` / `set_allow_list`
是**公开** API（`vendor/llrt/libs/llrt_net_policy/src/lib.rs:23,28`），且被 fetch / net / dgram
每个出口共用（`llrt_fetch/src/fetch.rs:106,480`、`llrt_net/src/socket.rs:245,249`、
`llrt_dgram/src/socket.rs:375`）。但它当不了面板的门，两个硬缺口：

1. **没有 CIDR**：`host_matches` 只做 IP 字面量相等或域名后缀匹配（`:202-216`），
   表达不了 `127.0.0.0/8`、`169.254.0.0/16` 这类段 —— 而 SSRF 判定表全是段。
2. **不做 DNS 解析**：`parse_host` 只规范化字面量（`:184-200`）。

外加它是 `OnceLock` 进程级全局，不是 per-plugin。所以面板的门在 `src/ssrf.rs`，
LLRT 那层只作为「出口已被关掉」之后的纵深防御备选，不依赖它。

命中下表**直接报错，不发出连接**：

| 被拒 | 为什么 |
|---|---|
| 回环 `127.0.0.0/8`、`::1`、`localhost` | 那就是**面板自己**。插件能打 `/api/login` 就能把登录退避桶打满、把运维锁在门外 |
| 链路本地 `169.254.0.0/16`（含云元数据 `169.254.169.254`）、`fe80::/10` | 云上跑时这里能直接拿到实例凭据 |
| `0.0.0.0` / `::`、组播、广播 | 没有正常用途 |
| inet_aton 变体 `0x7f.0.0.1`、`0177.0.0.1`、`2130706433` | 换个写法就绕过上一条 |
| 单标签主机名（`metadata`、`redis`）、`*.internal`、`*.localhost` | 云厂商/容器编排的内网别名 |

**局域网放行**：`10/8`、`172.16/12`、`192.168/16`、`fc00::/7`、`*.local` ——
家里的 NAS / 打印机 / Home Assistant 正是这个 API 的主要用途。

⚠ 这一层**不做 DNS 解析后的校验**：挡的是字面量与常见内网别名，挡不住
「公网域名解析到 127.0.0.1」的 DNS 重绑定。**插件是可信代码，这层是纵深防御，不是沙箱。**

重定向：**≤3 跳，每跳重判**（基线 `src/hostapi.rs:868-897`：「重定向：**自己走**，
每一跳都重新过 SSRF 判定（安全审计 H8）」，超 `MAX_HOPS` 中止）。
门本身是 `ensure_outbound_url_allowed` / `ensure_outbound_url_allowed_with`（`:1982,1988`）。
判定内核**不读环境**，开关作为参数传入 —— 基线注释写明了理由：单测并行跑，
改进程环境会让别的用例看到随机开关状态。这条要照抄。

### 门挂在哪一层（已定，已实现，有前后读数）

**问题**：全局 `fetch` 在 LLRT 上是 `function`，插件能直接调。
**只包一层 `host.fetch` 挡不住绕过**。修复前实测（靶子 = 本机面板自己的回环 `/healthz`）：

```
BLOCKED host.fetch        : 出站目标被 SSRF 防护拒绝：127.0.0.1（回环地址 127.0.0.0/8）
BYPASS  global fetch      : 200
BYPASS  import('https')   : ["Agent","default"]
BYPASS  import('node:https'): ["Agent","default"]
BYPASS  import('net')     : ["Server","Socket","connect",...]
BYPASS  import('dgram')   : ["Socket","createSocket","default"]
BYPASS  import('child_process'): ["default","execFile","spawn"]
BYPASS  net.connect       : "connected"      ← 真连上了
```

**原建议是 `ModuleBuilder::new()` + 显式列举模块。没采纳**：`default()` 的清单有约 30 项
且全是 feature-gated（`module_builder.rs:44-194`），手抄一份会随上游 feature 变化腐烂，
也违背「能用 LLRT 的就别手写」。

**实际做法**（`src/engine.rs`）：保留 `default()`，在**解析层**加一道闸 + 摘掉 fetch 全局：

- `GatedResolver(ModuleResolver)` 实现公开的 `rquickjs::loader::Resolver`，
  先让内层归一化（`node:` 前缀、CJS 前缀、结尾斜杠都在它里面处理），再按归一化后的名字拒
  `["https", "net", "dgram", "child_process"]`。自己按原始名字判会漏掉 `node:https`。
- `globals().remove("fetch")`：fetch 全局是 `default()` 挂的，直连 `HTTP_CLIENT`，
  不过 hostapi 的 SSRF/限额。`Request/Response/Headers/FormData` 是纯数据类，留着。
- `child_process` 也在禁用名单里：留着它，插件 spawn 一个 curl 就绕过整道门。

修复后同一探针：

```
BLOCKED global fetch        : fetch is not defined
BLOCKED import('https')     : https 被面板禁用：出站请求请用 panel:host 的 fetch
BLOCKED import('node:https'): 同上（归一化生效）
BLOCKED require('https')    : 同上（CJS 路径也过闸）
BLOCKED net.connect         : 解析期就失败，连接没发出
```

**原 ❓ 已解决**：摘 fetch 全局不连带弄坏别的模块。回归测试
`engine_tests::ordinary_modules_still_resolve` 钉着 buffer / zlib / crypto 仍可用；
`the_fetch_global_is_gone` 钉着 `typeof fetch === 'undefined'`（走 miss 态）。

**`fs` 与 `dns` 没禁 —— 已定不加 jail**（插件按可信代码对待）。
`fs` 不受限意味着插件能读 `panel.db`，这比基线的 pluginfs jail 宽，是嵌入 LLRT 带来的
**新**攻击面。补偿控制落在令牌上：明文不落盘、不进 `process.env`、文件里的哈希不能当
令牌用（[engine.md §10](engine.md)、[api.md](api.md)）。

## 把 host API 挨个跑一遍（examples/demo-plugin.js）

这篇是一份**读数**：样例插件把 panel:host 的入口都跑一遍，证明它们真的通。


把 `panel:host` 的入口**都跑一遍**的样例插件。它是样例 + 自检，不默认加载：

```bash
cp examples/demo-plugin.js plugins/demo.js
curl -X POST -H 'x-panel: 1' localhost:8787/api/plugins/demo/reload
curl -X POST -H 'x-panel: 1' localhost:8787/api/tasks/demo/probe/run   # 读日志里的 probe … 行
curl localhost:8787/plugins/demo/api/ping?x=1                          # 插件自己的 HTTP
```

#### 实测读数（临时面板 8797，一次 probe 3.9 秒，`status=ok`）

```text
probe logs             = ok                      四级日志（log/info/warn/error）都进库
probe panel_version    = 0.4.0                   panel_at_least('0.1.0') = true
probe config_keys      = []                      没有 config.json 时是空对象，不报错
probe rows_async       = {rows:[{c:2}]}          sqlite_exec/query 异步版
probe rows_sync        = {rows:[{c:2}]}          sqlite_exec_sync/query_sync 同步版
probe sleep_ms         = 42                      host.sleep 真挂起、可被重载打断
probe fetch            = {status:403, …}         出站打通（这台机器的代理回 403，但链路是通的）
probe http_fetch       = {status:403}            同步版同样通
probe fetch_loopback   = 被挡住（对）：出站目标被 SSRF 防护拒绝：127.0.0.1（回环地址 127.0.0.0/8）
probe notify           = ok                      没配渠道时只落发件箱，不报错
probe bad_key          = 被拒绝（对）：set_job_schedule 的 opts 只认 expr / lead_ms，收到 "cron"
```

任务自述：`summary` = 「跑过 11 个入口」、`blockers` = 一条演示用 blocker，都在 `/api/state` 里看得见。
`set_job_schedule('probe', {expr: '@every 6h'})` 之后：`cron=@every 6h`、`cron_override=@every 6h`、`manual=false`。

插件 HTTP（`register_web`）实测：

```text
GET  /plugins/demo/api/ping?x=1 → {"ok":true,"method":"GET","path":"/plugins/demo/api/ping","query":"x=1"}
POST /plugins/demo/api/ping     → 同样 200（body 也传给了插件）
GET  /plugins/demo/other        → 插件返回的默认 HTML 响应
```

**踩到的坑**：`set_job_schedule('x', {cron: ...})` 以前**静默无效**（op 只认 `expr`），
插件作者看不到任何反馈。现在 host op 也做 opts 键名白名单（`only_keys`），
写错直接抛「只认 expr / lead_ms，收到 "cron"」。HTTP 侧同类问题见 [api.md](api.md)。

### 出站三件：WebSocket / SMTP / 静态文件（补）

`fetch` 之外还有三条出站/界面入口，也补进了自检。它们都要过同一道 SSRF 门，
所以**对端不能是回环**（那是面板自己）—— 用这台机器的局域网地址，配合
`node scripts/test-servers.mjs`（一个 WS echo + 一个假 SMTP，都绑 `0.0.0.0`）。

```bash
node scripts/test-servers.mjs 9911 9925   # [ws] echo / [smtp] fake
```

读数（临时面板 8797，一次 probe `status=ok`）：

```text
probe ws    = {"data":"hello from demo","type":"text"}      ws_open → ws_send → ws_recv → ws_close 全通
probe smtp  = {"ok":true,"response":"250 queued"}           smtp_send（tls: none）走完 EHLO/MAIL/RCPT/DATA
```

服务器侧看到的是同一来一回（echo 回来的正是发出去的文本；SMTP 收到了完整一封信）。

#### 插件自带界面的两种来源

`/plugins/<name>/` 先找**静态文件** `<plugins_dir>/<name>.webui/`，找不到才交给 `register_web` 注册的路由
（见 [plugins.md](plugins.md)）。实测同时挂两种：

```text
GET /plugins/demo/             → 200 text/html; charset=utf-8（来自 demo.webui/index.html）
GET /plugins/demo/api/ping?x=1 → {"ok":true,"method":"GET","path":"/plugins/demo/api/ping","query":"x=1"}
```

样例文件在 `examples/demo-plugin.webui/index.html`：要试就 `cp -r examples/demo-plugin.webui plugins/demo.webui`。

### 门禁：`node scripts/plugin-selftest.mjs`

把上面这些手工读数变成一条命令：起临时面板 → 起三个本地对端 → 加载样例插件 → 跑 probe → 逐条断言。

```bash
node scripts/plugin-selftest.mjs          # ok: 24 条 host API 自检全过
KEEP=1 node scripts/plugin-selftest.mjs   # 保留临时目录看现场
```

24 条覆盖：插件加载 / 任务与入口登记 / `has_web` / probe 能派发并成功 / 四级日志 / `panel_version` /
config / sqlite 异步与同步 / `sleep` 真挂起 / `fetch` 与 `http_fetch`（打本地对端 200）/
回环被 SSRF 挡 / `notify` / WebSocket 回声 / SMTP 250 / 写错 opts 键名被拒 /
`set_job_summary` / `blockers` / `schedule` 生效 / 静态 `index.html` / 插件路由的 GET 与 POST。

**为什么用本地对端**：以前 fetch 打 `api.github.com`，这台机器要过一个会回 403 的代理，
门禁就成了「看网络脸色」。现在 `scripts/test-servers.mjs` 同时起 WS echo、假 SMTP、本地 HTTP 三个服务，
插件从配置里读地址（`demo.ws_url` / `demo.smtp_host` / `demo.smtp_port` / `demo.http_url`），**不依赖外网**。

对端必须绑 `0.0.0.0` 并用本机**局域网地址**去连：回环被 SSRF 门挡（那是面板自己）。
机器上没有局域网地址时脚本会跳过（exit 0）而不是假装通过。

### `host.sidebar({ title, order })` —— 侧栏入口

在面板左侧栏给这个插件开一格，点进去就是它自己的界面（内嵌 iframe）。

```js
await host.sidebar({ title: '云盘', order: 20 });
```

| 字段 | 说明 |
|---|---|
| `title` | 侧栏上显示的名字，最多 24 字；缺省用插件名 |
| `order` | 越小越靠上；同值按插件名排。缺省 100 |

返回值 `{ok:true}`。插件卸载/删除时这一格自动消失（不用反注册）。
面板通过 `/api/state` 的 `plugins[].nav` 把它交给前端。

旧面板的 `register_nav({label, icon})` 现在映射到它（mcloud 那族插件里的 `register_nav` 已经从
「打一条降级日志」改成真注册）。

### register_cron 是**建议**，不是命令

- 生效的计划（cron / 预算 / 提前量）归面板，写在库里，用户随时能改；
- register_cron 每次加载都会更新「建议」，但**只在安装 / 重装时被采纳**；
- 所以「改插件里的 cron 再重载」不会改变线上计划 —— 要改请让用户点「采纳建议」或重装；
- 插件更新里新增的任务名会先列成「待采纳」，不调度。

想让某条任务跟着插件走，就在插件页点「重装（采纳计划建议）」；想只改一条，点那行的「采纳建议」。

## 版本与兼容：只面向 0.4

- **插件只面向 0.4**。0.3 的调用名、参数形状，一个都不要出现在产物里。
- 要表达「老面板不兼容」，就在清单里写下限，加载期**硬挡**（不是警告）：

      { "min_panel": "0.4.0" }

- **不要写兼容分支**：`if (panel.atLeast('0.3.0')) { … } else { … }` 这种源码出现，
  `panel plugin check` 会直接报错（规则见 [plugin-contract.md](plugin-contract.md) 的 R5）。
- `panel.atLeast` 只用来区分 0.4 内部的小版本（0.4.1 才有的能力 → 降级到 0.4.0 的写法）。
- 缺能力 → 在面板仓加 API（本文件 + 测试 + 一条 pitfalls 守卫），插件里不要拿
  `typeof host.x === 'undefined'` 兜着跑 —— 那是「每个插件各写一套」的起点。
