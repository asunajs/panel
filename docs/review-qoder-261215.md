# 全局 review（qoder · 2026-12-15）

范围：整个仓库（Rust `src/` + `web/` + `scripts/` + `docs/`），不是当天 diff。
基线：`d0ade71` + 工作树 7 个未提交改动（脚本并入任务页 / PATCH 元数据），审查包含未提交改动。
方式：7 路并行子代理分维度读 + 主代理逐条读源码复核。标 ★ = 主代理逐行复看过；未标★ = 只有子代理读数或未实测。
本次只读，未改任何代码，也未提交。

## 结论速览

| | Rust | Web |
|---|---|---|
| 阻断 | 3 | 0 |
| 重要 | 15 | 3 |
| 次要 | 18（另文档/门禁 9） | 4 |

---

# 一、Rust

## 阻断

### R-B1 ★ 并发满了在 actor 里忙等，自锁死
`src/scheduler.rs:3577-3579`，`finish_child` 在 `3699-3706`。
`fire_due` 里 `while self.children.len() >= max_concurrent() { sleep(150ms).await; }` 位于 actor 任务内；`children` 只在 actor 处理 `Cmd::ChildFinished` 时 `remove`。并发打满后 actor 卡在这个循环里，`ChildFinished` 永远收不到 → 槽位永不释放。后果：整个调度器停摆（后续到点任务、停止/改计划/删除、状态查询全部等不到回复）。触发：并发数达到 `max_concurrent`（默认值见 config）。

### R-B2 ★ 界面包 `version` 路径穿越：越界删目录/改写
`src/ui_pack.rs:193-197`，`325-358`。
`load_pack` 只校验 `version` 非空，没挡 `/`、`..`；`install_zip` 直接 `root.join(&pack.version)` → `remove_dir_all(&final_dir)` → `rename(&tmp, &final_dir)`。`activate` 在 `355-358` 才校验，已经晚了。带 `version: "../../plugins/x"` 的界面包可在安装阶段删掉/覆盖 `ui-packs/` 之外的同级目录。前提：管理员上传构造过的 ui-pack。

### R-B3 ★ 错误/输出尾部按字节切 UTF-8 可 panic，且切在关键收尾前
`src/scheduler.rs:4043`、`src/scripts.rs:1340`。
两处都是 `&text[text.len() - MAX..]`。截断点落在多字节字符中间即 panic：
- scheduler 在子进程监视任务里、`tx.send(Cmd::ChildFinished)` 之前 → `children` 不 remove、令牌不 revoke、run 不收尾，并直接叠加 R-B1；
- scripts 在 spawned execute 里、`finish_run` 之前 → run 永远 running、无通知。

## 重要

### R-I1 ★ 生产路径熔断不冷却，`tripped` 不挡派发
`src/scheduler.rs:3766-3789`、`517-525`、`3530-3538`。
生产收尾 `finish_child` 只置 `tripped/trips`，从不按 `cooldown_for` 推 `next_fire`；`advance` 里的冷却逻辑只在进程内旧路径 `finish`（`4301` 附近）走到。`fire_due` 的 due 过滤也没有 `!tripped`。结果：任务熔断后仍按 cron 每拍照跑，`trips` 要再攒满一个 threshold 才涨；`cooldown_for` 在生产上是死代码。测试走的是 `advance`，所以没暴露。

### R-I2 ★ 计划线先推进后 spawn，失败即丢拍；半途失败留 running 行
`src/scheduler.rs:3579-3583`、`3856-3901`。
`last_beat_fired` 与 `realign` 在 `spawn_child` 之前落账；`spawn_child` 里 `runs::open`、`runner::materialize`、`ensure_plugin_host` 失败直接 `return None`：
- `runs::open` 失败：日志写「下一拍会重来」，但 `last_beat_fired` 已更新，`catch_swallowed_beat`（`3419-3455`）认定为已跑 → 这一拍静默丢失；
- `runs::open` 成功后任一步失败：已建 run 行无人关闭，界面永远显示运行中。

### R-I3 ★ musl 的 node 安装必然失败：源的列表与校验和列表不一致
`src/runtime_install.rs:95-125`。
`sources` 在 musl 时追加 `unofficial-builds.nodejs.org`，但 `sums_sources` 只有 npmmirror 与 nodejs.org；musl 资产在 sums 源里找不到 → 取不到期望 sha → 安装被拒（校验要求 sha 的那条见同文件后续流程）。

### R-I4 ★ 脚本超时只杀直接子进程；文档写成「杀整棵树」
`src/scripts.rs:1221`、`1236-1265`；`docs/user/scripts.md:40`。
Unix 已设 `process_group(0)`，但 `kill_tree` 只有 `child.kill().await`，没有 `killpg`（`1242-1248` 注释自己承认是已知缺口）。孙子进程存活并占着管道/资源。`docs/user/scripts.md:40` 却写「Windows 上 taskkill /T 杀整棵树，unix 上独立进程组」，与实现不符。

### R-I5 ★ declare 超时：令牌不撤销，子进程不杀
`src/runner.rs:461-472`。
`tokio::time::timeout(60s, cmd.output()).await.map_err(...)?` 超时提前返回，跳过下面的 `global().revoke(&token)`；`Command` 未设 `kill_on_drop`，超时的声明进程继续跑。结果是运行令牌留在 `runner_tokens` 里永久有效，`run_id=-1` 的能力不回收。

### R-I6 ★ 更新下载：取不到 SHA256SUMS 就静默不校验，commit 不要求 verified
`src/update.rs:356-368`、`402-413`、`768-789`。
`expect = fetch_sha256(u, name).await.ok()`：网络失败或 `sums_url` 缺失都变成 `None`，下载照常完成并返回 `verified:false`；`commit` 只比对暂存文件与 `staged.sha256`，不检查 `verified`。供应链校验实际是「能拿到就查，拿不到放行」。

### R-I7 ★ 备份文件头未做认证，块边界截断可过
`src/backup_crypto.rs:126-131`、`176-227`。
头部（MAGIC/eph_pub/prefix/plain_len）明文写入且不作为 chunk AEAD 的 AAD；解密只验每个 chunk 的 AEAD，`plain_len` 最后才核对。截断到块边界并改写头部长度可通过认证得到缩短的明文。

### R-I8 ★ 插件恢复先删现有目录再铺，失败即丢当前版本
`src/backup.rs:245-251`。
多文件插件恢复先 `remove_dir_all(&root)` 再按备份文件写回；中途缺文件/写失败，现有插件已删除。与「恢复应可逆/只增」的口径相悖。

### R-I9 ★ `web.rs` 的 `safe_name` 漏了 `.` 守卫，删除可搬走整个 `plugins/`
`src/web.rs:2199-2212` 对照 `src/scripts.rs:109-125`；`web.rs:5250-5309`。
`scripts.rs` 明确加了「至少一个字母数字且 != `.`」并写了原因；`web.rs` 的版本没有，`.`/`___` 可过。`DELETE /api/plugins/.`（裸路径，需绕过客户端规范化）到 `plugin_delete` 后，若 `plugins/` 根层恰有一个 `*.panel.json`/`index.js` 等让 `group_dir(plugins_dir, ".")` 命中，`moves` 会把整个 `plugins/` 目录搬进回收站。

### R-I10 ★ `set_meta` 重算 `next_at`，且读改写无事务
`src/scripts.rs:883-951`、`953-1018`。
`set_meta` 改标题/预算/暂停都会经 `insert_record` 重新 `next_fire(now)` 覆盖 `next_at`：改个标题就可能把即将到点/已过期待补跑的那一拍推后。另：SELECT →（await）→ upsert 不在一个事务里，两个并发 PATCH 后写覆盖前写。

### R-I11 ★ 时区配置在 Windows 不生效
`src/main.rs:90-169`、`src/config.rs` `resolve_timezone`/`apply_timezone`。
`run.tz` 通过 `std::env::set_var("TZ", ...)` 生效，`chrono::Local` 在 Unix 读 TZ、Windows 走系统 API，所以 Windows 上「调度时区」设置静默无效，cron 仍按系统时区。

### R-I12 ★ DB actor 无 panic 兜底；主连接无 busy_timeout
`src/db.rs:10-34`。
模块注释把 actor 说成「没有锁可 poison」，但线程循环 `job(&mut conn)` 没有 `catch_unwind`：任一闭包 panic 直接杀 DB 线程，之后所有调用返回「DB actor 已退出」，只能重启。另主连接未设 `busy_timeout`（仅 `migrate.rs:890` 设了 10s），多进程写同一 `panel.db`（如 llrt `__run` 子进程 `childrun.rs:30`）时可能 `SQLITE_BUSY`。

### R-I13 ★ Windows 跨盘移动错误码写死 18
`src/fsx.rs:13-18`。
`EXDEV=18` 只在 Unix 成立；Windows `ERROR_NOT_SAME_DEVICE` 是 17。Windows 上插件目录与数据目录不同盘时，`move_path` 不回落「复制+删除」而直接报错（影响插件删除/恢复）。

### R-I14 ★ 插件界面反代每次请求都发新运行令牌且永不回收
`src/web.rs:5970-6035`、`6100-6150`。
`call_plugin_web` 每次都 `runner::global().issue(name, -1)`，成功/失败/超时三条路都没有 `revoke`，`runner_tokens` 随界面请求无限增长；超时提前返回还不杀子进程（无 `kill_on_drop`），进程继续持有有效令牌。注释「令牌只对这次界面请求有效」与实现不符。

### R-I15 ★ 声明输出格式缺 `catchUp`
`src/childrun.rs:314-322` 对照 `src/runner.rs:493-500`。
node 侧 declare 输出 `opts.catchUp`，llrt 侧漏了。当前 `runtime_for`（`config.rs:638-651`）已不返回 llrt，属休眠路径，见「被推翻/降级」。

## 次要

- ★ `src/runner.rs:65-78`：`random_token` 对同一个 hasher 调两次 `h.finish()`，两段 16 位 hex 相同，有效熵 64 bit；注释称「一次性能力令牌」尚可，但注释里「混一个」是误以为两次摘要不同。
- ★ `src/web.rs:1596-1604`：`query_token` 里 `pair.split_once('=')?` 在循环内用 `?`，`?a&t=xxx` 这种前面有无等号参数时直接返回 None，`t` 找不到。
- ★ `src/web.rs:1083-1092`：`presented_session` 同样对第一段 cookie 用 `?`，首个 cookie 段无等号就放弃整个 Cookie 头。
- ★ `src/web.rs:1237-1277`：`api_setup` 检查 `auth().is_none() && !exists()` 后 await 写文件，并发两个请求可同时通过，后写覆盖前写，先拿到令牌的人被静默踢掉。
- ★ `src/web.rs:6423-6445`：`save_notify` 快照读取 → 闭包改 → await 写盘 → `set`，无互斥；并发改两个渠道/推送规则会丢其中一个更新。
- ★ `src/web.rs:6058-6116`：`plugin_webui_any` 任意方法不查 `guard_write`（见降级说明）；`__route` 转发头时已剔除 cookie/authorization/x-panel-token。
- ★ `src/update.rs:124-131`、`src/gh.rs:100-121`、`161-168`：`authorization: Bearer` 发往 `rewrite_all` 的**每个**候选（含用户配置的第三方镜像），凭据范围超出 origin；注释称「镜像也认这个头」，属取舍但应只在直连/可信通道带。
- ★ `src/notify.rs:1600-1633`：`post_http` 直接用 `httpc::client()`，没有 SSRF 校验，与插件 fetch 的 SSRF 门口径不一致（渠道 URL 由管理员配置，风险较低）。
- ★ `src/notify.rs:763-774`、`1481-1511`：`has_default` 把 Bark/Ntfy 等可空 url 渠道算进去；url 为空时拼出 `/push`、`/{topic}` 相对地址。
- ★ `src/notify.rs:1270-1275`：发件箱清理只删 `done=1`，`done=2`（放弃）永不清理。
- ★ `src/notify.rs:1708-1717`：`deliver` 里 `let _ = db.call(...)` 吞掉更新失败，退避/放弃状态可能没落库 → 下轮重发。
- ★ `src/notify.rs:1097-1100`、`837-849`：显式 route 命中时跳过 `Config::wants`（连 `mute` 一起绕过，注释只声明要压过等级门槛）；`wants_event` 也不看 mute/min_level。
- ★ `src/notify.rs:1032-1075` 对照 `src/log/mod.rs:190-205`：通知落库/写日志未过 `prepare_msg` 脱敏，而日志出口统一脱敏。
- ★ `src/hostapi.rs:750-755`、`763-804`、`833-846`：子进程回退 `job_fallback` 丢掉解析出的插件名，只传任务名；`runner.rs:172-183` 无 `/` 时归到调用者自身。仅 llrt 路径可达。
- ★ `src/childrun.rs:314-322`：声明丢 `catchUp`（同 R-I15，仅 llrt 路径）。
- ★ `src/fsx.rs:39-54`：注释说符号链接按链接复制，实际 `tokio::fs::copy` 跟随链接。
- ★ `src/notify.rs:1751-1791`：`sweep` 查询 `done=0 AND next_try<=now` 后无认领/租约，若两次 sweep 重叠会重复投递（当前定时串行调用，属潜在）。
- ★ `src/scheduler.rs:3530-3538`：due 过滤无 `deleted_at` 检查；`DeleteTask`（`2298-2312`）把 `next_fire` 推到远期、恢复/兜底路径各自跳过 deleted，目前不成立为独立缺陷，见降级节。

## 文档与门禁（Rust/共享）

- ★ `docs/user/notify.md:186`、`docs/api.md:615`：仍写 `POST /api/notify/channels/{id}/test`，实际路由是 `/api/notify/test`（`src/web.rs:638`）。
- ★ `docs/README.md:3,9,50,99,148`：仍以 LLRT 描述面板、写「511 passed」、列已删的 `check-lazy-load.sh`。
- ★ `docs/loading.md:66`、`docs/pitfalls.md:590,705`：引用不存在的 `scripts/check-lazy-load.sh`（本轮 `ls` 实测 No such file）。
- ★ `docs/user/daily.md:114`：仍称部署同步 `scripts/`，`scripts/deploy-daily.sh` 已删该步。
- ★ `docs/user/scripts.md:40`：超时杀进程组与实现不符（见 R-I4）。
- ★ `docs/schedule.md`：写死条数与 `schedule-check.mjs` 实际 27 条不一致（子代理实测 27/27）。
- ★ `docs/ui.md`：恰好 1000 行，顶格 `check-docs.sh` 上限，再加一行就红。
- ★ `scripts/gate.sh:31`：clippy 门禁是 `cargo clippy ... 2>&1 | grep ... | grep -q . && exit 1 || exit 0`，`cargo clippy` 自身失败码被管道吃掉，只要没匹配到 warning/error 行就绿；`schedule-check.mjs` 也没接进门禁（`27/27` 不在 `gate.sh` 里）。
- ★ `.gitignore:22`：忽略 `perf-run/runs/`，但 `perf-run/runs/run-20261020-184448/panel-20261020-184448.db`（3.7M）、`perf-run/plugin-panel`、`run/mcloud.sqlite` 已被 git 跟踪（`git check-ignore --no-index` 证实，子代理读数）。

## 测试覆盖

- ★ `src/scheduler.rs:4301`（测试路径 `finish`/`advance`）与生产 `finish_child`（`3699`）是两套逻辑：熔断冷却、`catchUp` 等只在旧路径测到，R-I1 因此漏网。建议测试直接走 `finish_child`。
- ★ `src/scripts_tests.rs`：21 项通过（上一段实测），但无「非 ASCII 输出尾部截断」「`set_meta` 是否动 `next_at`」「并发 PATCH」用例。
- ★ `scripts/gate.sh:27-43`：快门禁 15 条本次未重跑；子代理读数 `cargo test --offline --lib` 410 passed、`check-docs.sh` 35 篇通过。
- ★ `scripts/check-child-run.sh` 只覆盖 llrt 路径；node/bun 路径的 declare 超时回收令牌、runner 超时杀进程无端到端断言。
- ★ 无并发 `max_concurrent` 打满后再发停止/查询的回归测试，R-B1 无保护。
- ★ `src/notify.rs:2272-2276`：部分 notify 测试挂在 `#[cfg(all(test, feature = "llrt"))]` 下，默认测试不跑（gate 有 llrt 一轮，但单独 `cargo test` 会少）。

## 写得好的

- ★ 日志脱敏单出口：`LogHub::emit_src`（`src/log/mod.rs:190-205`）统一 `prepare_msg`，插件/HTTP/面板都走它，口径集中。
- ★ 调度器的独立判据：`catch_swallowed_beat`（`scheduler.rs:3408-3460`）不信 `next_fire`、另用 cron 反推，还有时钟回拨 `realign` 与 `audit_beats`，注释写明事故日期与原因。
- ★ `scripts::safe_name`（`scripts.rs:109-125`）拒绝 `.` 并写清「`dir.join(".")` 是目录自己」的原因，是安全 review 落成代码注释的好例子。
- ★ `web.rs:1775-1786` `host_allowed` 对方括号 IPv6 的处理（挡 `[::1].evil.com`）、`session_cookie` 不加 `Secure` 的取舍说明、`api_setup` 自己补 Host 闸的注释。
- ★ `write_atomic` 用 `create_new` 拒绝跟随软链（`web.rs:4190-4205`）。
- ★ 一次性子进程模型（`childrun.rs:1-12` 的长注释）把「为什么不要常驻 runtime」和丢拍事故写清。
- ★ `ui_pack` 白名单 + 逐文件 sha256、`update` 两段式 stage/commit、`backup_crypto` 分块 AEAD 的整体方向正确。
- ★ `scripts.rs` 输出上限 + 溢出提示文案、Windows `taskkill /T` 注释记录了 CI 挂 25 分钟的事故。

---

# 二、Web（`web/` TS + 构建产物 + 脚本）

## 阻断

本轮未确认阻断级 Web 项。

## 重要

### W-I1 ★ 脚本任务弹窗在任意一次任务刷新后被关掉
`web/app-views.ts:1626-1634`、`1525-1555`。
`renderTasks` 的弹窗存活检查只查 `state.tasks.some(x => x.plugin===cur.plugin && x.name===cur.name)`；脚本行投影 `scriptAsTask` 的 `plugin` 是 `'@script'`，`state.tasks` 里没有 `@script` 条目 → 只要下一次 `renderTasks` 重绘（任何脚本/任务运行状态变化推动刷新），弹窗就被 `closeTaskPanel()` 关掉，正在编辑的计划/预算丢失。应改查合并后的 `all`。

### W-I2 ★ 不可能命中的表达式会让界面卡死（每次输入）
`web/schedule.ts:739-759`、`426`；`web/app-views.ts:1189`。
`nextRunsCron` 按分钟扫描，上限 `MAX_SCAN_DAYS = 400`，最坏 40 万×1.44 ≈ 57.6 万次循环，每次 `tzParts` 走 `Intl`；表达式 textarea 每次 `input`（`1189`）都调 `refreshSchedDerived()` → `nextRuns`。输入 `0 0 30 2 *` 这类永不命中表达式即触发主线程长时间卡顿（循环次数代码可算，卡顿毫秒数未实测）。

### W-I3 ★ 计划编辑器默认时区取浏览器，不是面板 `run.tz`
`web/schedule.ts:136-142`、`web/app-views.ts:704-714`、`985`、`1014`。
后端刚把调度默认时区定为 `run.tz > PANEL_TZ > Asia/Shanghai` 且不看系统 TZ；前端默认时区仍是 `Intl.DateTimeFormat().resolvedOptions().timeZone`。浏览器时区不是北京时间时，编辑器默认时区、预览的「接下来 5 次」与实际服务端 `next_at` 不一致。面板 `state` 里目前没把生效时区带给前端。

## 次要

- ★ `web/app-views.ts:1065-1071`、`1486-1492`：预算只校验 `finite && >=1 秒`，没挡上限；服务端静默 clamp 到 `MAX_BUDGET_MS`，提示文案也只写「1 秒以上」。
- ★ `web/app-views.ts:1189`：表达式每次按键都全量重算预览（叠加 W-I2）。
- ★ `web/schedule.ts:603-605`：`const date = { ... };` 后还有 `date = date` 类冗余赋值（死代码）。
- ★ `web/ui.ts:269`：`p-select` 选项行用 `row.innerHTML = '<span>' + o.label + ...` 拼未转义 label（CSP `script-src 'self'` 挡得住 inline handler，但 HTML 注入仍会坏 DOM）；页面主构建器已经遵守 `textContent` 纪律，这一处是漏网。

## 测试覆盖

- ★ `scripts/ui-e2e.mjs:147-157`、`331-340`：仍在操作已删除的 `#task-schedule`、`#task-schedule-expr`、`#task-schedule-ok` 和「改计划」按钮（`web/index.html:661` 只剩一行说明旧弹窗已废）；该脚本不在 `gate.sh` 里，手跑必挂。
- ★ `scripts/ui-check.mjs` 在 `gate.sh:53` 内，会真起面板做 DOM 断言；但本轮未重跑，修改后的新任务页交互（脚本弹窗、PATCH 元数据）没有自动化断言覆盖。
- ★ 前端时区/预览只测了纯函数 `schedule.ts` 与否未知；W-I3 的默认时区没有对拍测试（面板 tz 字段传入后应补）。

## 写得好的

- ★ `web/app-base.ts:8` 起明确「外部可控文本一律 textContent/createTextNode」的纪律，主体代码执行到位；`app-misc.ts:846` Markdown 渲染不用 innerHTML、不外链。
- ★ `sameAsLast`（`app-base.ts:498-508`）用 JSON 签名跳过无变化重绘，注释说明变更键为什么要带 `pending`/`disabled`。
- ★ 任务页把脚本投影成 `TaskRow`（`app-views.ts:1525-1555`）复用同一张表与同一套弹窗，避免第二套交互。
- ★ 嵌套计划的结构化编辑（`schedule.ts` 的 `normalize`/`validate`/`nextRuns`）与后端 `Scheduled` 结构一一对应，预览失败不阻断保存。
- ★ `tools/web/build.mjs` 的产物由 `check-web-build.sh` 逐字节校验，源码与 `web/app.js`/`panel.min.js` 不会漂移。

---

# 三、复核中被推翻 / 降级的结论

1. **`hostapi::job_fallback` 丢插件名（子代理判阻断）→ 降为休眠路径次要项。**
   证据：`src/config.rs:638-651` `runtime_for` 只会返回 `bun`/`node`，老 `runtime: llrt` 已明确废弃（`config.rs:880-881`）；`Cargo.toml:176` `default = []`，release 工作流默认构建不带 `llrt`，`__run` 仅在 `--features llrt` 的 `panel-js` 产物里存在。故跨插件写丢目标只影响已下线的 llrt 运行时，不影响线上 node/bun 插件。

2. **`childrun` 声明漏 `catchUp`（子代理判重要）→ 同上，休眠路径。**
   llrt-only 分支（`childrun.rs:245-350`），线上不走到；保留记录是为了防止哪天 panel-js 复活。

3. **「deleted 任务仍被派发」（子代理列阻断级 sched 项）→ 不成立为独立缺陷。**
   `due` 过滤确实没写 `deleted_at`（`scheduler.rs:3530-3538`），但 `DeleteTask`（`2298-2312`）同时把 `next_fire` 推到 `FALLBACK_DAYS` 远未来，`sleep_hint`（`3419` 附近）、`catch_swallowed_beat`、`audit_beats` 都显式跳过 `deleted_at`。属纵深不足，不是现网可触发的派发缺陷；`tripped` 才是真问题（R-I1，due 过滤与生产收尾都缺冷却）。

4. **插件 WebUI 反代缺 `guard_write`（子代理判重要）→ 降为次要口径项。**
   鉴权仍过 `require_token`（Cookie/`?t=`/头），Cookie `SameSite=Strict`；现有插件 UI 的写请求不带 `x-panel: 1`，硬加会当场打挂所有插件页面的 POST。归到「写保护口径与面板自身 API 不一致」记录，不按漏洞定级。

5. **`wants_event` 渠道 `events=[]` 等价全收会刷爆铃铛（子代理判重要）→ 降为口径/疑点。**
   `Route::accepts`（`notify.rs:610-625`）本来就是空 `events` = 全收，`wants_event` 与它语义一致；真正需要注意的是它忽略 `mute`/`min_level` 以及显式 route 绕过 `mute`（列次要）。是否算 bug 取决于产品是否要让 mute 抑制铃铛记录，文档没写死。

6. **`update.rs` SHA256SUMS 可选（子代理判阻断级供应链）→ 保留为重要风险项，不判阻断。**
   注释与返回字段明确「有的话」「verified:false」，UI 能看到是否校验；缺的是 commit 阶段不拦未校验包。按「静默降级」记重要，避免按阻断去改语义（比如强迫无 sums 源时必须失败，会破坏私有镜像部署口径，需要先定策略）。

7. **`docs/README.md` 的「511 passed」→ 未采信为缺陷。**
   本轮没有重跑全量测试去核对总数（只有子代理 `--lib` 410 passed），不把数字不一致写成结论；README 的 LLRT 描述与 `check-lazy-load.sh` 引用已实测过期，照写。

8. **`scripts::kill_tree` Unix 不杀进程组（子代理判重要，带「文档称杀整棵树」）→ 维持重要，但更正归因。**
   代码注释（`scripts.rs:1242-1248`）明确写了这是已登记的缺口（要 killpg 得有 libc 依赖），不是遗忘；缺陷点收窄为「`docs/user/scripts.md:40` 的对外说法与实现不符 + 超时后孙子进程残留」。
