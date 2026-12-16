//! panel：Rust 宿主 + **外置** JS 运行时（node / bun）跑插件
//! （二进制叫 panel，包名沿用上游 plugin-panel）。
//!
//! 面板本体**不带 JS 引擎**：插件在子进程里活一次，由外置运行时的 runner 脚本承担
//! （`panel __run` / `__web` / `__declare` 那套 llrt 子命令只在 `--features llrt` 下存在，
//! 已不是运行时选项）。
//!
//! 启动顺序有依赖：DB actor → LogHub → 调度器 → 加载插件 → HTTP。
//! 插件加载放在 HTTP 之前，这样首个请求看到的任务表已经是全的。



use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use panel_lib::db::Db;
use panel_lib::{abs_path, resolve_dir};
use panel_lib::log::{Level, LogHub};

/// `panel --help` 的用法。别把「不认识的参数」当「没参数」——那是起服务的开关。
fn print_usage() {
    println!(
        "\
panel {}（panel-llrt）\n\
用法：\n  panel                      启动面板（默认读 ./data，听 127.0.0.1:8787）\n  panel version              打印版本后退出\n  panel --help               打印这段用法后退出\n\n离线动作（不启动服务）：\n  panel service print|install|status|uninstall   开机自启动\n  panel token ...            口令重置\n  panel ui ...               界面包\n  panel plugin ...           插件命令行（check 等）\n  panel migrate <目录> ...   从 0.3.x 面板迁移\n  panel keygen|backup|restore 备份与加密\n  panel net                  出站连通性自检\n  panel __run <插件> <handler> <run_id> [事件]   跑一次任务就退出（调度器内部用）\n  panel __web <插件> <handler> <预算>            处理一次界面请求（面板内部用）\n\n环境变量：PANEL_DATA_DIR / PANEL_PLUGINS_DIR / PANEL_SCRIPTS_DIR / PANEL_BIND / PANEL_TOKEN\n同一个数据目录只允许一个进程（第二个会直接报错退出）。",
        panel_lib::panelversion::current()
    );
}

/// 应用调度时区：config.json 的 `run.tz` > `PANEL_TZ` > 默认北京时间。
///
/// 容器默认 TZ=UTC，不兜底的话 cron 整体偏 8 小时（2026-12-13 群实例：计划
/// `0 10,16` 在本地 18:00 / 00:00 触发）。**不读系统 TZ**：那正是旧 bug 的来源，
/// 让它兜底等于原样复发。子进程（插件 / 脚本）继承这里设置的 TZ，
/// 所以它们内部看到的「现在几点」与排程一致。
/// 返回一条「回退」说明（给启动日志用）；没有回退就是 None。
fn apply_timezone(config_tz: Option<String>) -> Option<String> {
    let panel_tz = std::env::var("PANEL_TZ").ok();
    let wanted = panel_lib::config::resolve_timezone(config_tz.as_deref(), panel_tz.as_deref());
    match wanted.parse::<chrono_tz::Tz>() {
        Ok(tz) => {
            std::env::set_var("TZ", tz.name());
            panel_lib::tz::set(tz.name());
            None
        }
        Err(_) => {
            let fallback = panel_lib::config::DEFAULT_TZ;
            std::env::set_var("TZ", fallback);
            panel_lib::tz::set(fallback);
            Some(format!(
                "调度时区 {wanted:?} 不是合法的 IANA 名称，已回退 {fallback}"
            ))
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), String> {
    // 必须在任何 Local::now() 之前：cron 与子进程的本地时间都靠它。
    // 这里先用环境变量兜底；读到 config.json 后再按 `run.tz` 覆一次。
    apply_timezone(None);
    // 子命令：开机自启动的安装/卸载/查看。它不启动面板，所以放在最前面。
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|s| s.as_str()) == Some("service") {
        return panel_lib::service::run(&args[1..]);
    }
    // 备份相关是**离线**动作（私钥不过 HTTP），同样放在起服务之前。
    match args.first().map(|s| s.as_str()) {
        // `--help` 必须**打印用法就退出**。不认识它的话，`panel --help` 会当成「没有子命令」
        // 直接起服务：2026-11-29 就有人 `cd ~/panel-3030 && ./panel --help | head`，
        // 于是同一个 data 目录上跑了第二个调度器，cron 每次触发写两条 run（11-30 起）。
        Some("--help") | Some("-h") | Some("help") => {
            print_usage();
            return Ok(());
        }
        // 安装脚本的自检入口：二进制能跑、能报版本，就说明这台机器没问题。
        Some("version") => {
            println!("panel {}（panel-llrt）", panel_lib::panelversion::current());
            return Ok(());
        }
        // 从 0.3.x 面板搬插件状态：离线动作，不启动服务
        Some("plugin") => return panel_lib::plugin_cli::run(&args[1..]).await,
        // 界面包也是离线动作（直接改 <data>/ui/），不启动服务
        Some("ui") => return panel_lib::ui_cli::run(&args[1..]).await,
        // 口令重置是离线动作（要直接写 auth.json），同样放在起服务之前
        Some("token") => return panel_lib::token_cli::run(&args[1..]),
        // 一次性进程跑一条任务（见 childrun.rs）。放在**取单实例锁之前**：
        // 它不监听端口、不碰 data/panel.lock，几十个并发起来也不该互相挡。
        // 这三个子命令要直接跑 JS —— 只有带引擎的构建才有（`panel-js` 产物）。
        // 面板本体不带引擎，所以这里在不带引擎时给一句人话而不是「未知参数」。
        #[cfg(feature = "llrt")]
        Some("__run") => {
            let code = panel_lib::childrun::run(&args[1..], false).await?;
            std::process::exit(code);
        }
        #[cfg(feature = "llrt")]
        Some("__web") => {
            let code = panel_lib::childrun::web(&args[1..]).await?;
            std::process::exit(code);
        }
        #[cfg(feature = "llrt")]
        Some("__declare") => {
            let code = panel_lib::childrun::declare(&args[1..]).await?;
            std::process::exit(code);
        }
        #[cfg(not(feature = "llrt"))]
        Some(cmd @ ("__run" | "__web" | "__declare")) => {
            eprintln!("{}：这一版 panel 不带 JS 引擎（子命令 {cmd} 由外置运行时 panel-js 提供）。", panel_lib::panelversion::current());
            std::process::exit(2);
        }
        Some("net") => return panel_lib::gh::check_cli().await,
        Some("migrate") => return panel_lib::migrate::run(&args[1..]),
        Some("keygen") => return panel_lib::backup::keygen(),
        Some("backup") => return panel_lib::backup::backup_cmd(&args[1..]).await,
        Some("restore") => return panel_lib::backup::restore_cmd(&args[1..]).await,
        _ => {}
    }

    // 先起计时器：仪表盘的「运行时长」从这里开始算。
    panel_lib::stats::stats();
    // 三个目录一律解析成绝对路径并回填进环境：插件靠 `process.env` 找它们（见 resolve_dir）。
    let data_dir = resolve_dir("PANEL_DATA_DIR", "data");
    let plugins_dir = resolve_dir("PANEL_PLUGINS_DIR", "plugins");
    // 插件目录不存在不是错误（新实例、或者还没装过插件），但必须**建出来**：
    // 否则 /api/plugins/files 每次读目录都 ENOENT，界面每几秒刷一次就刷一屏 400
    // （两个残留实例指向被删掉的 /tmp 目录，日志里全是
    //  `GET /api/plugins/files → 400 code=bad_request detail=`）。
    if let Err(e) = std::fs::create_dir_all(&plugins_dir) {
        eprintln!("建插件目录失败 {}: {e}（继续启动，插件页会是空的）", plugins_dir.display());
    }
    // 插件默认 ESM：没有这份 package.json 时，.js 要靠 node 语法探测（20.19+ 才默认开）。
    panel_lib::ensure_plugins_esm_marker(&plugins_dir);
    // 带上路径：机器上可能挂了多个盘，「Permission denied」不说清是哪一个的话，
    // 运维只能靠猜（只读目录下启动，报的就是一句没有路径的 Permission denied）。
    std::fs::create_dir_all(&data_dir)
        .map_err(|e| format!("建数据目录失败 {}: {e}", data_dir.display()))?;
    // 调度时区：配置里的 `run.tz` 优先（设置页可改），其次 PANEL_TZ / TZ / 默认。
    let cfg_value = panel_lib::config::load(&data_dir)?;
    let tz_note = apply_timezone(panel_lib::config::timezone_from_value(&cfg_value));
    // 同一个 data 只准一个进程：两个调度器会把每个 cron 各跑一遍（见 instance.rs 的文件头）。
    // 放在最前面：还没读令牌、没起调度器，失败就干干净净地退出。
    let _instance = panel_lib::instance::InstanceLock::acquire(&data_dir)?;

    // 令牌只以「盐 + PBKDF2 哈希」的形式存在：`PANEL_TOKEN` 在这里被派生成
    // `<PANEL_DATA_DIR>/auth.json`，随即从进程环境里擦掉 —— 插件的 `process.env`
    // 读不到明文，拿到 auth.json 的人也不能把里面的哈希当令牌用。见 src/auth.rs。
    // 非 UTF-8 的值**不能**当成「没设置」：那会静默变成完全不鉴权（实测过，见
    // docs/api.md §1.5）。所以这里用 var_os + 显式报错。
    let env_token = panel_lib::auth::token_from_env()?;
    let provisioned = panel_lib::auth::provision(&data_dir, env_token)?;

    // 监听地址：环境变量 > config.json 的 server.bind > 默认（配置也能改，
    // 但**只启动时读一次** —— 端口没法热切，改了得重启）。
    let cfg_bind = panel_lib::config::init_server(&data_dir);
    let bind = std::env::var("PANEL_BIND")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or(cfg_bind)
        .unwrap_or_else(|| "127.0.0.1:8787".to_string());
    let addr: SocketAddr = bind
        .parse()
        .map_err(|e| format!("PANEL_BIND 不是合法的地址: {bind} ({e})"))?;
    // 子进程（node runner）回调面板要用它：端口可能是动态的，不能靠默认 8787 猜。
    if std::env::var_os("PANEL_HOST_URL").is_none() {
        let host = if addr.ip().is_unspecified() { "127.0.0.1".to_string() } else { addr.ip().to_string() };
        std::env::set_var("PANEL_HOST_URL", format!("http://{host}:{}", addr.port()));
    }
    // 没有凭据就只准绑回环 —— 否则局域网里任何人都能派发任务、读日志。
    if provisioned.auth.is_none() && !addr.ip().is_loopback() {
        return Err(format!(
            "没有令牌凭据（既没有 PANEL_TOKEN，也没有 {}），不允许绑到非回环地址 {addr}。\n\
             要么设 PANEL_TOKEN=<令牌>（启动时会派生成盐 + 哈希后落盘），\n\
             要么把 PANEL_BIND 改回 127.0.0.1。",
            data_dir.join(panel_lib::auth::FILE).display()
        ));
    }

    #[cfg(feature = "llrt")]
    panel_lib::engine::global_inits();

    let db = Db::open(&data_dir.join("panel.db"))?;
    let log = LogHub::new(db.clone());
    if let Some(note) = provisioned.note.clone() {
        log.emit("panel", None, Level::Info, note);
    }
    // 调度时区进日志：cron 偏 8 小时这类问题，第一眼就能对上。
    // 偏移量取进程实际生效的时区（跨平台都走 tz 模块，不再依赖系统 Local）。
    let tz_env = std::env::var("TZ").unwrap_or_else(|_| "(未设置)".to_string());
    let tz_hours = panel_lib::tz::offset_seconds() as f64 / 3600.0;
    log.emit(
        "panel",
        None,
        Level::Info,
        format!("调度时区: TZ={tz_env}（本地偏移 {tz_hours:+.2}h）"),
    );
    if let Some(note) = tz_note {
        log.emit("panel", None, Level::Warn, note);
    }
    // 配置做成热快照：界面保存后插件立刻读到新值（旧实现是启动时快照，要重启）。
    // 提到收尾之前：收尾要发通知，而通知渠道在配置里。
    // 出站代理在**启动**时也要装一次：refresh_server 只在保存配置时被调，
    // 少了这一句，配好的代理要「保存一次」才生效（重启后又丢）。
    panel_lib::outbound::set_proxy(&panel_lib::config::proxy_from_value(&cfg_value));
    let (pfx, pfx_hosts) = panel_lib::config::prefix_from_value(&cfg_value);
    panel_lib::outbound::set_prefix(&pfx, &pfx_hosts);
    let config = panel_lib::config_store::ConfigStore::new(&cfg_value);
    // 上次没跑完的运行记录（进程被杀/崩溃）在这里收尾，别让界面一直显示「运行中」。
    let mut interrupted: Vec<(String, String)> = Vec::new();
    match panel_lib::db::reap_stale_runs(&db).await {
        Ok(list) if !list.is_empty() => {
            log.emit(
                "panel",
                None,
                Level::Warn,
                format!("有 {} 条运行记录上次没跑完（进程被杀或崩溃），已标成失败", list.len()),
            );
            // 也发一条通知：面板是「没人看着也在跑东西」的地方，被杀掉的那次正是
            // 最该让人知道的事 —— 只写进日志等于默认有人会去翻。
            panel_lib::notify::record(&db, &log, &config, panel_lib::db::stale_notice(list.len())).await;
            interrupted = list;
        }
        Ok(_) => {}
        Err(e) => log.emit("panel", None, Level::Warn, format!("收尾未完成的运行记录失败: {e}")),
    }
    let (sched, _sched_task) = panel_lib::scheduler::start(db.clone(), log.clone(), config.clone(), data_dir.clone(), interrupted);
    // 调度器要用它算子进程的入口路径（一包多插件的查找规则在 pluginfs 里）。
    sched.set_plugins_dir(plugins_dir.clone());

    // 脚本：独立目录 + 自己的排程循环（不进任务表，见 src/scripts.rs）。
    // 默认放 data/scripts（用户内容归 data，与 plugin-data 同理）—— 实例根下的
    // scripts/ 是 deploy-daily 同步仓里门禁脚本的地方，两边不该混。
    let scripts_from_env = std::env::var_os("PANEL_SCRIPTS_DIR").is_some();
    let scripts_dir = match std::env::var_os("PANEL_SCRIPTS_DIR") {
        Some(v) => abs_path(PathBuf::from(v)),
        None => data_dir.join("scripts"),
    };
    // 回填（相对路径已展开）；下面的「旧 scripts/ 搬迁」要用「用户到底设没设」来判断，
    // 所以那个判断改用 scripts_from_env，不能再看环境变量。
    std::env::set_var("PANEL_SCRIPTS_DIR", &scripts_dir);
    std::fs::create_dir_all(&scripts_dir)
        .map_err(|e| format!("建脚本目录失败 {}: {e}", scripts_dir.display()))?;
    let scripts = panel_lib::scripts::Scripts::new(
        db.clone(),
        log.clone(),
        scripts_dir.clone(),
        data_dir.join("trash"),
        data_dir.clone(),
        config.clone(),
    );
    // 存量迁移第一步（与目录无关）：旧记录 name 不带扩展名，补上 .js（文件本来就
    // 叫这个；新模型里 name 就是文件名，不再靠回退规则）。
    match scripts.migrate_legacy_names().await {
        Ok(n) if n > 0 => log.emit("panel", None, Level::Info, format!("已把 {n} 条脚本记录改成「名字=文件名」的新形状")),
        Ok(_) => {}
        Err(e) => log.emit("panel", None, Level::Warn, format!("脚本记录改名失败: {e}")),
    }
    // 存量迁移第二步：旧默认目录（相对 cwd 的 scripts/，2026-11-14 前）里登记过的脚本搬进新家。
    // 显式设了 PANEL_SCRIPTS_DIR 的人自己负责路径，不做隐式搬迁。
    if !scripts_from_env {
        match scripts.migrate_from_legacy(&PathBuf::from("scripts")).await {
            Ok(n) if n > 0 => log.emit(
                "panel",
                None,
                Level::Info,
                format!("已把 {n} 个脚本从旧的 scripts/ 搬进 {}", scripts_dir.display()),
            ),
            Ok(_) => {}
            Err(e) => log.emit("panel", None, Level::Warn, format!("脚本目录迁移失败: {e}")),
        }
    }
    // 目录里有、库里没有的文件收编成「只手动跑」的脚本（不然手写的脚本面板里看不见）。
    match scripts.reconcile().await {
        Ok(n) if n > 0 => log.emit(
            "panel",
            None,
            Level::Info,
            format!("脚本目录里发现 {n} 个没登记过的文件，已按扩展名推断运行时收编"),
        ),
        Ok(_) => {}
        Err(e) => log.emit("panel", None, Level::Warn, format!("脚本目录对账失败: {e}")),
    }
    let _scripts_task = scripts.clone().spawn_ticker();
    // 安装（首次启动）自动检查：扫一圈常见位置有没有 0.3.x 的旧面板数据，
    // 有就**醒目提示一次**（告警 + 日志），迁移或忽略后不再唠叨（记 marker 文件）。
    {
        let data_dir = data_dir.clone();
        let log = log.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(2));
            let cands = panel_lib::migrate::unseen_candidates(&data_dir);
            for c in &cands {
                log.emit(
                    "panel",
                    None,
                    Level::Warn,
                    format!(
                        "发现 0.3.x 旧面板数据（{}）：插件任务 {} 条、账号 {} 个、运行历史 {} 行 —— 设置 → 从 0.3.x 面板迁移",
                        c.path, c.tasks, c.accounts, c.runs
                    ),
                );
                panel_lib::alerts::global().push(
                    "warn",
                    "migrate",
                    format!(
                        "发现 0.3.x 旧面板数据（{}）：插件任务 {} 条、账号 {} 个待迁移 —— 去 设置 → 从 0.3.x 面板迁移",
                        c.path, c.tasks, c.accounts
                    ),
                );
                panel_lib::migrate::marker_add(&data_dir, "seen", &c.db);
            }
        });
    }
    // 通知发件箱：外部渠道失败要重试，不能发一次就丢。
    let _notify_task = panel_lib::notify::spawn_ticker(db.clone(), log.clone(), config.clone());
    // 运行记录/日志只增不减：后台定期剪到最近 N 条（见 retention.rs）。
    let _retention_task =
        panel_lib::retention::spawn_ticker(db.clone(), log.clone(), data_dir.display().to_string());

    if panel_lib::ssrf::allow_private_outbound_targets() {
        log.emit(
            "panel",
            None,
            Level::Warn,
            "HOST_API_ALLOW_PRIVATE=1：SSRF 防护已关闭，回环/链路本地/元数据地址都会放行。"
                .into(),
        );
    }

    // 加载失败的插件要能在界面上看见（否则只是「静默少一个」）。
    let load_errors: panel_lib::web::LoadErrors = std::sync::Arc::new(std::sync::Mutex::new(
        std::collections::HashMap::new(),
    ));
    // ⚠ 插件加载**不能挡在监听之前**（实测）：插件在加载期求值顶层代码，
    // mcloud 那几个会打网络；网络卡住时整个进程连端口都不绑 —— 面板在用户眼里是「死了」，
    // 而真相只是某个插件还在等 TCP。现在先把监听起来，插件在后台加载，
    // 加载进度照旧写日志，界面能立刻打开（这时插件列表会短暂显示「未加载」）。


    // 界面包（`<data>/ui/`）：能装载就用它，装不上就用编进二进制的那份。
    // 放在这里是因为有两处要它：① 插件的 `min_ui` 判定；② `AppState` 里给 `asset()` 用。
    let (ui_pack, ui_notes) = panel_lib::ui_pack::boot(&data_dir);
    for (warn, msg) in ui_notes {
        log.emit(
            "panel",
            None,
            if warn { Level::Warn } else { Level::Info },
            msg,
        );
    }
    // 「生效的插件共用件版本」：装了包就是包版本，没装就是面板版本本身
    // （内置那份 web/ 与面板版本一一对应，这是打包时保证的）。
    let ui_version = ui_pack
        .as_ref()
        .map(|p| p.version.clone())
        .unwrap_or_else(|| panel_lib::panelversion::current().to_string());

    // 插件在后台加载：监听先起来，界面立刻能打开。
    let plugins_dir_for_load = plugins_dir.clone();
    let data_dir_for_load = data_dir.clone();
    let _load_task = {
        let sched = sched.clone();
        let log = log.clone();
        let db = db.clone();
        let errs = load_errors.clone();
        let cfg = config.clone();
        let ui_version = ui_version.clone();
        tokio::spawn(async move {
            // 先把「暂停」名单装回调度器，**再**加载插件：反过来的话，插件注册完的
            // 第一拍就能把「暂停中的任务」跑掉。
            for name in panel_lib::db::plugin_suspended_names(&db).await {
                let _ = sched.set_suspended(&name, true).await;
            }
            // 运行时检查：node 与 bun **都没有**时推一条告警（界面据此弹三选一窗口）。
            // 有 node 或 bun 就什么都不做 —— 不下载、不写 data/runtime/、不打扰用户。
            {
                let cfg_json: serde_json::Value =
                    serde_json::from_str(&cfg.snapshot()).unwrap_or(serde_json::Value::Null);
                panel_lib::runtime_install::boot_check(&cfg_json, &data_dir_for_load, &log);
            }
            // 0.9 → 0.10：插件契约换了（`panel:host` → `./panel-host.mjs`）。升上来的老包
            // 一个都跑不起来（含插件商店，而商店是唯一的自救通道），所以**加载之前**
            // 先从货架把需要的换成新版。带总超时、失败不挡启动；私有插件不动。
            let cfg_json: serde_json::Value =
                serde_json::from_str(&cfg.snapshot()).unwrap_or(serde_json::Value::Null);
            panel_lib::catalog::sync_before_load(
                &plugins_dir_for_load,
                &data_dir_for_load,
                &cfg_json,
                &log,
            )
            .await;
            load_all(&plugins_dir_for_load, &sched, &log, &db, &errs, &cfg, &ui_version).await;
        })
    };

    let auth_on = provisioned.auth.is_some();
    if !auth_on {
        // 无鉴权是**降级态**，必须吵：只写进 DB 的日志靠的正是这份鉴权。
        let msg = format!(
            "⚠ 没有令牌凭据（既没有 PANEL_TOKEN，也没有 {}）：API 完全不鉴权。\n\
             仅允许绑回环，且只接受回环 Host 头（挡 DNS rebinding）。\n\
             需要鉴权就设 PANEL_TOKEN=<令牌> 后重启。",
            data_dir.join(panel_lib::auth::FILE).display()
        );
        eprintln!("{msg}");
        log.emit("panel", None, Level::Warn, msg);
    }
    let st = panel_lib::web::AppState {
        runner_tokens: panel_lib::runner::global(),
        limits: std::sync::Arc::new(panel_lib::ratelimit::Limits::new()),
        db,
        log: log.clone(),
        sched: sched.clone(),
        plugins_dir,
        scripts_dir,
        scripts,
        update: Arc::new(panel_lib::update::UpdateControl::new(&data_dir)),
        data_dir,
        config,
        load_errors: load_errors.clone(),
        // 可热替换：`/api/setup` 设完口令当场生效，不用重启。
        auth: Arc::new(std::sync::RwLock::new(provisioned.auth.map(Arc::new))),
        // 界面包同样可热替换：应用/回到内置都不重启进程。
        ui: std::sync::Arc::new(panel_lib::web::UiAssets::new(ui_pack)),
    };
    let app = panel_lib::web::router(st);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("绑 {addr} 失败: {e}"))?;
    log.emit(
        "panel",
        None,
        Level::Info,
        format!(
            "面板已就绪 http://{addr}（鉴权 {}）",
            if auth_on { "开" } else { "关，仅回环" }
        ),
    );
    println!("panel listening on http://{addr}");

    // `with_connect_info` 是限流的前提：没有对端地址就只能全体共用一个桶。
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("HTTP 服务退出: {e}"))
}


/// 扫插件目录逐个**声明**（起 `__declare` 子进程），把注册交给调度器。
///
/// 一个插件声明失败只记进 `errors`、不影响其它插件 —— 每个插件是独立子进程，
/// 崩一个不会带走面板。
async fn load_all(
    dir: &std::path::Path,
    sched: &panel_lib::scheduler::Scheduler,
    log: &LogHub,
    db: &panel_lib::db::Db,
    errors: &panel_lib::web::LoadErrors,
    cfg: &std::sync::Arc<panel_lib::config_store::ConfigStore>,
    // 当前**生效的**插件共用件版本（装了界面包 = 包版本；否则 = 面板版本）。
    ui_version: &str,
) {
    // 先把磁盘上现有的插件都记进扫描快照：否则「这轮没加载」的插件会被报成「新增」
    // （按需加载跳过的、停用的都算）。见 panel_lib::manifest::seed 的注释。
    panel_lib::manifest::seed(dir);
    // 自愈：老版本把「一包多插件」压进子目录，子插件的相对 import 因此断掉（任务表空、
    // 点运行报「没有这个任务」）。启动时把这种嵌套挪成平级 —— 用户不用手动搬文件。
    // 两件事一起做（见 panel_lib::pluginfs::heal_nested_groups 的注释）：属地自身的同名子目录摊平，
    // 再把兄弟插件挪出来。只做后一件会让 `../mcloud/lib/…` 指向不存在的路径。
    {
        let d = dir.to_path_buf();
        let report: panel_lib::pluginfs::HealReport =
            tokio::task::spawn_blocking(move || panel_lib::pluginfs::heal_nested_groups(&d))
                .await
                .unwrap_or_default();
        if !report.is_empty() {
            log.emit(
                "panel",
                None,
                Level::Info,
                format!(
                    "插件目录自愈：{}（旧版装的形状会让子插件的相对 import 断掉）",
                    report.describe()
                ),
            );
        }
    }
    let names = match panel_lib::pluginfs::names(dir) {
        Ok(v) => v,
        Err(e) => {
            log.emit(
                "panel",
                None,
                Level::Warn,
                format!("插件目录 {} 读不到: {e}", dir.display()),
            );
            return;
        }
    };
    if names.is_empty() {
        log.emit(
            "panel",
            None,
            Level::Warn,
            format!(
                "插件目录 {} 里没有插件（既没有 .js 文件，也没有带 index.js 的子目录）",
                dir.display()
            ),
        );
    }
    // 界面上禁用过的插件不再加载（持久状态，不是这次进程的临时决定）。
    // （懒加载的判据在下面每个插件加载前现算，见 lazy_on / surfaces）
    let disabled = panel_lib::db::plugin_disabled_names(db).await;
    // 「这个插件装过没有」：安装（第一次见到它）时采纳它的 cron 建议。
    let known = panel_lib::db::plugin_surfaces(db).await;
    for name in names {
        if disabled.contains(&name) {
            log.emit(
                "panel",
                None,
                Level::Debug,
                format!("插件 {name} 已禁用，跳过（界面上可以启用）"),
            );
            continue;
        }
        // 清单里的 min_panel 是**硬挡**：面板版本不够就不加载，并说清为什么。
        // 软警告在这里没用 —— 插件跑在不匹配的宿主上，坏起来是随机崩。
        match panel_lib::manifest::load(dir, &name) {
            Ok(Some(m)) => {
                // 版本前提（面板 + 界面共用件）是**硬挡**：软警告在这里没用，
                // 插件跑在不匹配的宿主上，坏起来是随机崩。
                if let Some(why) = panel_lib::manifest::unmet(&m, ui_version) {
                    log.emit("panel", None, Level::Error, format!("插件 {name} {why}"));
                    if let Ok(mut g) = errors.lock() {
                        g.insert(name.clone(), why);
                    }
                    continue;
                }
            }
            Ok(None) => {}
            Err(e) => {
                log.emit(
                    "panel",
                    None,
                    Level::Warn,
                    format!("插件 {name} 的清单有问题（照常加载，只是界面没有标题/表单）: {e}"),
                );
            }
        }
        // 一律「跑一次声明」：面板进程不加载插件，声明由子进程做。
        let runtime = {
            let text = cfg.snapshot();
            let v: serde_json::Value =
                serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
            panel_lib::config::runtime_for(&name, &v)
        };
        let adopt = !known.contains_key(&name);
        let data_dir = panel_lib::resolve_dir("PANEL_DATA_DIR", "data");
        match panel_lib::runner::declare(&data_dir, dir, &name, &runtime).await {
            Ok(v) => {
                let regs = panel_lib::runner::regs_of(&name, &v);
                let n = regs.len();
                match sched.declare(&name, regs, adopt).await {
                    Ok(_) => {
                        panel_lib::manifest::note_loaded(dir, &name);
                        if let Ok(mut g) = errors.lock() {
                            g.remove(&name);
                        }
                        log.emit(
                            "panel",
                            None,
                            Level::Debug,
                            format!("插件 {name} 已声明（{n} 条注册，运行时 {runtime}）"),
                        );
                        // 声明期插件写的 set_job_*（摘要 / 条件 / 暂停 / 计划）：
                        // 那时面板还没起来，子进程攒着带回来，这里统一应用。
                        for j in v.get("jobs").and_then(|x| x.as_array()).cloned().unwrap_or_default() {
                            let op = j.get("op").and_then(|x| x.as_str()).unwrap_or("");
                            let tname = j.get("name").and_then(|x| x.as_str()).unwrap_or("");
                            let value = j.get("value").cloned().unwrap_or(serde_json::Value::Null);
                            if let Some(job_op) = panel_lib::runner::job_op_of(op, &value) {
                                if let Err(e) = sched.set_job_state(&name, tname, job_op).await {
                                    log.emit(
                                        "panel",
                                        None,
                                        Level::Debug,
                                        format!("插件 {name} 的 {op}({tname}) 没应用上: {e}"),
                                    );
                                }
                            }
                        }
                    }
                    Err(e) => {
                        if let Ok(mut g) = errors.lock() {
                            g.insert(name.clone(), e.clone());
                        }
                        log.emit(
                            "panel",
                            None,
                            Level::Error,
                            format!("插件 {name} 的注册没能进调度器: {e}"),
                        );
                    }
                }
            }
            Err(e) => {
                if let Ok(mut g) = errors.lock() {
                    g.insert(name.clone(), e.clone());
                }
                log.emit("panel", None, Level::Error, format!("插件 {name} 声明失败: {e}"));
            }
        }
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    println!("收到中断，正在退出");
}

#[cfg(test)]
mod dir_env_tests {
    use super::*;

    /// 回填必须给**绝对**路径：相对路径会随 cwd 漂，插件拼出来的配置路径就对不上。
    /// 用独立的名字，别碰真目录变量（测试并行跑，改全局环境会互相干扰）。
    #[test]
    fn resolve_dir_publishes_an_absolute_path() {
        std::env::remove_var("PANEL_TEST_DIR_PUBLISH");
        let p = resolve_dir("PANEL_TEST_DIR_PUBLISH", "data");
        assert!(p.is_absolute(), "{}", p.display());
        assert_eq!(
            std::env::var("PANEL_TEST_DIR_PUBLISH").unwrap_or_default(),
            p.display().to_string(),
            "解析出来的值要回填进环境，插件才读得到"
        );
        std::env::remove_var("PANEL_TEST_DIR_PUBLISH");
    }

    /// 显式设了相对路径的人也希望拿到绝对路径（插件那边同样按绝对路径用）。
    #[test]
    fn resolve_dir_expands_a_relative_override() {
        std::env::set_var("PANEL_TEST_DIR_REL", "some/dir");
        let p = resolve_dir("PANEL_TEST_DIR_REL", "data");
        assert!(p.is_absolute(), "{}", p.display());
        assert!(p.ends_with("some/dir"), "{}", p.display());
        std::env::remove_var("PANEL_TEST_DIR_REL");
    }
}
