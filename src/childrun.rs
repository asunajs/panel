//! `panel __run <plugin> <handler> <run_id> [evt-json]` —— **一次性进程**跑一条任务。
//!
//! 为什么是进程而不是常驻 runtime：面板上每个插件就是一个独立的 node 脚本，
//! 插件之间只共享**本地 json 文件**（原子写 tmp+rename），不需要共享内存。
//! 「常驻一个 runtime 再把任务塞进去」这件事带来了 busy / 排队 / 空闲卸载 / 唤醒窗口
//! 一整套协调机制 —— 而那套机制正是丢拍的来源（2026-12-01 直播 10:30 没跑）。
//!
//! 拉起来、跑、退出：崩溃只带走这一条，内存不随插件数增长，调度器也再不用关心
//! 「插件在不在内存里」。
//!
//! 日志直接写 `logs` 表（与主进程同一份库、同一套 WAL 语义），运行记录由主进程先建
//! （`runs` 里是 pending），这里只负责把它收尾。

use std::io::Write;
use std::path::PathBuf;

use serde_json::Value as Json;

/// 跑一次。返回进程退出码（0 = 成功）。
///
/// `is_web`：这是 WebUI 的一次请求（`__web`），不是定时/手动任务。两者共用这条加载路径，
/// 差别只有一处 —— 引擎把全局 `fetch` 指向面板时，WebUI 请求必须放行回环
/// （父进程里那条 `/plugins/<name>/...` 是面板自己）；任务里照样过 SSRF 门。
pub async fn run(args: &[String], is_web: bool) -> Result<i32, String> {
    let (plugin, handler, run_id, evt) = parse(args)?;
    let data_dir = crate::resolve_dir("PANEL_DATA_DIR", "data");
    let plugins_dir = crate::resolve_dir("PANEL_PLUGINS_DIR", "plugins");

    // 自己开一份库连接：日志与运行记录都落这同一份 panel.db。
    let db = crate::db::Db::open(&data_dir.join("panel.db"))?;
    let log = crate::log::LogHub::new(db.clone());
    let started = chrono::Utc::now().timestamp_millis();

    // 配置：面板级（插件读 host.config() 用），与主进程读同一份文件。
    let cfg = crate::config::load(&data_dir).unwrap_or(Json::Null);
    let config = crate::config_store::ConfigStore::new(&cfg);

    // 一次性调用**不注册 handler**：顶层执行会跑 register_cron，那只有主进程该做。
    // 子进程里这些注册请求被丢弃（reg 的接收端直接丢掉），不会污染任务表。
    // run_id 先塞进 invocation：日志在 op 边界读它做归属，插件一加载就会打日志。
    let inv = std::sync::Arc::new(crate::engine::Invocation::default());
    inv.run_id.store(run_id, std::sync::atomic::Ordering::SeqCst);
    let (reg, mut reg_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        // 一直收，收到通道关闭为止。子进程可能注册几十条，丢干净就好。
        while reg_rx.recv().await.is_some() {}
    });

    // 读不到插件也要写结果：「跑过就有记录」不能因为插件不存在就变成空白。
    // （WebUI 请求不写 runs —— 它不是一次运行，只把原因交回父进程。）
    let (source, root) = match crate::pluginfs::read_source(&plugins_dir, &plugin) {
        Ok(v) => v,
        Err(e) => {
            if is_web {
                return emit_err(&log, &plugin, &handler, e);
            }
            finish(&db, &log, &plugin, run_id, started, Err(e.clone())).await;
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
            return Ok(report(&log, run_id, Err(e)));
        }
    };
    let handle = crate::hostapi::HostHandle {
        plugin: plugin.clone(),
        inv,
        log: log.clone(),
        db: db.clone(),
        reg,
        config,
        // 子进程没有调度器：set_job_* 走 HTTP 回面板（见 hostapi::job_fallback）。
        sched: None,
        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: data_dir.clone(),
        plugin_root: root.clone(),
    };

    let plugin_rt = match crate::engine::Plugin::load_in_dir_with(&source, root, handle, is_web).await {
        Ok(p) => p,
        Err(e) => {
            if is_web {
                return emit_err(&log, &plugin, &handler, e);
            }
            finish(&db, &log, &plugin, run_id, started, Err(e.clone())).await;
            return Ok(report(&log, run_id, Err(e)));
        }
    };

    let budget = budget_ms(&cfg);
    // WebUI 请求要的是插件**返回的那个值**（web.rs 把它当响应体），任务只要成/败。
    if is_web {
        return match crate::engine::catch_panic(plugin_rt.call_json(&handler, &evt, budget)).await {
            Ok(v) => {
                let line = serde_json::json!({"ok": true, "value": v.unwrap_or(Json::Null)});
                // 协议行：管道那头可能已经关了（父进程超时），写失败就当没事，别 panic。
                let mut out = std::io::stdout();
                let _ = writeln!(out, "{line}");
                Ok(0)
            }
            Err(e) => emit_err(&log, &plugin, &handler, e),
        };
    }
    let outcome = crate::engine::catch_panic(plugin_rt.call_json(&handler, &evt, budget))
        .await
        .map(|_| ());
    finish(&db, &log, &plugin, run_id, started, outcome.clone()).await;
    // 让日志落库（LogHub 是异步队列）：显式等一拍，别在写库前退出。
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    Ok(report(&log, run_id, outcome))
}

fn report(_log: &crate::log::LogHub, run_id: i64, outcome: Result<(), String>) -> i32 {
    match outcome {
        Ok(()) => {
            eprintln!("[__run] run {run_id} ok");
            0
        }
        Err(e) => {
            eprintln!("[__run] run {run_id} failed: {e}");
            1
        }
    }
}

/// 收尾：写 `runs` 的结果。失败只喊一声，不影响退出码的判断（退出码看任务本身）。
async fn finish(
    db: &crate::db::Db,
    log: &crate::log::LogHub,
    plugin: &str,
    run_id: i64,
    started: i64,
    outcome: Result<(), String>,
) {
    let now = chrono::Utc::now().timestamp_millis();
    let (status, err) = match outcome {
        Ok(()) => ("ok", None),
        Err(e) => ("error", Some(e)),
    };
    // 主进程建的那一行带着 started_at；这里只在缺行时兜底插一条，保证「跑过就有记录」。
    let r = crate::runs::close(db, log, run_id, now, status, err.clone()).await;
    match r {
        Ok(true) => {}
        Ok(false) => {
            // 主进程没先建行（手动调试、或那条记录被清理了）：补一条完整记录，
            // 「跑过就有记录」不依赖调用方。
            let task = task_name();
            let _ = crate::runs::record_completed(db, plugin, &task, started, now, status, err).await;
        }
        Err(e) => log.emit(
            "panel",
            Some(run_id),
            crate::log::Level::Error,
            format!("子进程写运行记录失败: {e}"),
        ),
    }
}

/// 子进程写日志时用的任务名：环境变量给（主进程起进程时带上），缺省是 handler。
fn task_name() -> String {
    std::env::var("PANEL_CHILD_TASK").unwrap_or_else(|_| "task".to_string())
}

fn budget_ms(cfg: &Json) -> u64 {
    cfg.get("run")
        .and_then(|r| r.get("budget_ms"))
        .and_then(Json::as_u64)
        .unwrap_or_else(crate::scheduler::default_budget_ms)
}

/// 参数：`<plugin> <handler> <run_id> [evt-json]`
fn parse(args: &[String]) -> Result<(String, String, i64, Json), String> {
    let usage = "用法：panel __run <插件> <handler> <run_id> [事件 JSON]";
    if args.len() < 3 {
        return Err(usage.to_string());
    }
    let run_id = args[2]
        .parse::<i64>()
        .map_err(|_| format!("run_id 不是数字: {}（{usage}）", args[2]))?;
    let evt = match args.get(3) {
        Some(text) => serde_json::from_str::<Json>(text)
            .map_err(|e| format!("事件 JSON 解析失败: {e}"))?,
        None => Json::Null,
    };
    Ok((args[0].clone(), args[1].clone(), run_id, evt))
}

#[allow(dead_code)]
fn _unused(_p: PathBuf) {}

/// `panel __web <plugin> <handler> <budget_ms>` —— 为一次 WebUI 请求起一个**一次性的**插件进程。
///
/// stdin  : 一个 JSON 对象（method / path / rel / query / headers / body）
/// stdout : 一行 JSON `{"ok":true,"value":<handler 返回值>}` 或 `{"ok":false,"error":"..."}`
///
/// 与 `__run` 共用同一条加载路径（childrun::run）。WebUI 请求也走进程，是因为插件代码只活
/// 一次：不必让主进程替某个插件的界面长期占着一份引擎（见 docs/plugins.md「运行时分离」）。
/// 代价是每次点击约 0.3 秒冷启动 —— 人点出来的请求可以接受；每几秒一次的轮询应该打
/// 面板自己的 /api/state、/api/runs。
///
/// ⚠ 为什么不再在 panel 进程内加载：面板进程里的引擎把全局 `fetch` 指向面板自己，
/// 而 node 插件的全局 `fetch` 打的是**父进程**的 `/plugins/<name>/...`（同样是面板）。
/// 两条都是回环：引擎侧走 `_runner/fetch` 时放行（is_web），node 侧走 HTTP 时由 SSRF 门放行
/// —— 而且 node 只需要一个普通子进程，没有运行时差别，界面行为与 llrt 一致。
pub async fn web(args: &[String]) -> Result<i32, String> {
    let usage = "用法：panel __web <插件> <handler> <预算毫秒>";
    if args.len() < 3 {
        return Err(usage.to_string());
    }
    let (plugin, handler) = (args[0].clone(), args[1].clone());

    // 事件从 stdin 读：body 可能是二进制/大 JSON，走参数会撞上限。
    let mut text = String::new();
    {
        use std::io::Read;
        std::io::stdin()
            .read_to_string(&mut text)
            .map_err(|e| format!("读 stdin 失败: {e}"))?;
    }
    // run_id 用 -1：界面请求不是一次「运行」，runs 表里不该有它。
    // 预算照旧由 run 那边的 plugins 预算决定（界面请求的人点着等，不需要单独调）。
    run(&[plugin, handler, "-1".to_string(), text], true).await
}

fn emit_err(log: &crate::log::LogHub, plugin: &str, handler: &str, e: String) -> Result<i32, String> {
    // 带上 handler：一个插件有十几个 handler，只说「界面请求失败」等于没说清是哪条路
    // （2026-12-05 截图那条 client error (Connect) 就是因此没法定位）。
    log.emit(
        plugin,
        None,
        crate::log::Level::Warn,
        format!("界面请求失败（{handler}）: {e}"),
    );
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{}", serde_json::json!({"ok": false, "error": e}));
    // 退出码 0：错误已经写在 stdout 的 JSON 里，父进程按 ok:false 处理。
    // 非 0 只留给「连 JSON 都没吐出来」的崩溃。
    Ok(0)
}


/// `panel __declare <插件>`：跑一遍插件顶层，把它注册了什么打到 stdout（一行 JSON）。
///
/// llrt 插件只有这一条声明路径（node/bun 走 runner::declare）—— 面板进程自己不加载插件。
/// 输出形状和 node 侧 declare.mjs 完全一致（`runner::regs_of` 两边共用）。
pub async fn declare(args: &[String]) -> Result<i32, String> {
    let plugin = args
        .first()
        .cloned()
        .ok_or_else(|| "用法：panel __declare <插件>".to_string())?;
    let data_dir = crate::resolve_dir("PANEL_DATA_DIR", "data");
    let plugins_dir = crate::resolve_dir("PANEL_PLUGINS_DIR", "plugins");
    let db = crate::db::Db::open(&data_dir.join("panel.db"))?;
    let log = crate::log::LogHub::new(db.clone());
    let cfg = crate::config::load(&data_dir).unwrap_or(Json::Null);
    let config = crate::config_store::ConfigStore::new(&cfg);

    let inv = std::sync::Arc::new(crate::engine::Invocation::default());
    let (reg, mut reg_rx) = tokio::sync::mpsc::unbounded_channel();
    let collector = tokio::spawn(async move {
        let mut out: Vec<crate::hostapi::Registration> = Vec::new();
        while let Some(r) = reg_rx.recv().await {
            out.push(r);
        }
        out
    });
    // set_job_* 在声明期没有调度器：先攒着，父进程声明完统一应用。
    let (jobs_tx, mut jobs_rx) = tokio::sync::mpsc::unbounded_channel();
    let jobs_collector = tokio::spawn(async move {
        let mut out: Vec<Json> = Vec::new();
        while let Some(j) = jobs_rx.recv().await {
            out.push(j);
        }
        out
    });

    // host 实现要落在插件根里（插件入口就是 import './panel-host.mjs'）。
    // 正常情况父进程已经投放过；直接跑这个子命令（排查/脚本）时这里兜一次。
    let runtime = crate::config::runtime_for(&plugin, &cfg);
    crate::runner::ensure_plugin_host(&plugins_dir, &plugin, &runtime)?;
    let (source, root) = crate::pluginfs::read_source(&plugins_dir, &plugin)?;
    let handle = crate::hostapi::HostHandle {
        plugin: plugin.clone(),
        inv,
        log: log.clone(),
        db: db.clone(),
        reg,
        config,
        sched: None,
        jobs: Some(jobs_tx),
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: data_dir.clone(),
        plugin_root: root.clone(),
    };
    // 只要顶层跑完：注册全在通道里。drop 掉 runtime 让 handle 释放，通道关闭。
    // ⚠ 加载失败**必须**报出去：静默返回空注册会让父进程把插件当成「没有任务」，
    // 任务表里凭空少几条（2026-12-05 排查 cmcc 时踩到）。
    if let Err(e) = crate::engine::Plugin::load_in_dir(&source, root, handle).await {
        return Err(format!("插件 {plugin} 声明失败: {e}"));
    }
    let regs = collector.await.map_err(|e| e.to_string())?;
    let jobs = jobs_collector.await.map_err(|e| e.to_string())?;

    let mut crons = Vec::new();
    let mut handlers = Vec::new();
    let mut web = Vec::new();
    let mut sidebar: Option<Json> = None;
    for r in regs {
        match r {
            crate::hostapi::Registration::Cron {
                name,
                cron,
                budget_ms,
                params,
                lead_ms,
                catch_up,
                ..
            } => crons.push(serde_json::json!({
                "name": name,
                "cron": cron,
                "budget_ms": budget_ms,
                "opts": { "params": params, "lead_ms": lead_ms, "catchUp": catch_up },
            })),
            crate::hostapi::Registration::Handler {
                name,
                budget_ms,
                paused,
                hidden,
                ..
            } => handlers.push(serde_json::json!({
                "name": name,
                "budget_ms": budget_ms,
                "opts": { "paused": paused, "hidden": hidden },
            })),
            crate::hostapi::Registration::Web { .. } => web.push(Json::Null),
            crate::hostapi::Registration::Sidebar { title, order, .. } => {
                sidebar = Some(serde_json::json!({ "title": title, "order": order }));
            }
        }
    }
    let out = serde_json::json!({
        "crons": crons,
        "handlers": handlers,
        "web": web,
        "sidebar": sidebar,
        "jobs": jobs,
    });
    let mut w = std::io::stdout();
    let _ = writeln!(w, "{out}");
    Ok(0)
}
