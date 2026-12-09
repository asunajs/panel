//! 子进程（runner）与面板之间的**内部接口**：`/api/_runner/*`。
//!
//! 为什么需要它：插件代码现在只在子进程里活一次（见 docs/plugins.md「运行时分离」），
//! 但 `host.log` / `host.fetch` 这些能力都在面板进程里（脱敏、限额、
//! SSRF、镜像、串行落库）。所以子进程要通过一条**只对本次运行有效**的通道回调面板。
//!
//! 鉴权：父进程起子进程时生成一个随机令牌，写进 `PANEL_RUN_TOKEN`；
//! 面板记住「令牌 → (插件, run_id)」。子进程只能用这个令牌，而且只能代表它自己那次运行 ——
//! 拿不到面板的登录令牌，也改不了别的插件。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json as JsonBody;
use serde_json::{json, Value};

use crate::web::{ApiError, AppState};

/// 一次运行的凭据。
#[derive(Debug, Clone)]
pub struct RunCtx {
    pub plugin: String,
    pub run_id: i64,
}

/// 令牌表。进程内存，重启即失效（子进程活不过面板重启）。
#[derive(Default)]
pub struct RunnerTokens {
    map: Mutex<HashMap<String, RunCtx>>,
}

impl RunnerTokens {
    /// 发一个令牌给刚起的子进程。
    pub fn issue(&self, plugin: &str, run_id: i64) -> String {
        let token = random_token();
        if let Ok(mut g) = self.map.lock() {
            g.insert(token.clone(), RunCtx { plugin: plugin.to_string(), run_id });
        }
        token
    }

    /// 校验并取出上下文。
    pub fn check(&self, token: &str) -> Option<RunCtx> {
        self.map.lock().ok()?.get(token).cloned()
    }

    /// 运行结束就作废（令牌不该比这次运行活得更久）。
    pub fn revoke(&self, token: &str) {
        if let Ok(mut g) = self.map.lock() {
            g.remove(token);
        }
    }

    /// 当前还有多少个活跃令牌（测试用；配套的 is_empty 没有语义，故就地允许）。
    #[cfg(test)]
    #[allow(clippy::len_without_is_empty)]
    pub fn len(&self) -> usize {
        self.map.lock().map(|g| g.len()).unwrap_or(0)
    }
}

fn random_token() -> String {
    // 不用 rand（这个仓没依赖它）：拿 RandomState 的随机种子 + 时间 + pid 混一个。
    // 这是**进程内**的一次性能力令牌，只在一次运行期间有效，不落盘、不外传。
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u32(std::process::id());
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    format!("{:016x}{:016x}", h.finish(), h.finish())
}

/// 从请求头取令牌并校验；顺便把「令牌属于谁」带出来。
fn ctx_of(st: &AppState, h: &HeaderMap) -> Result<RunCtx, ApiError> {
    let token = h
        .get("x-runner-token")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::unauthorized("runner 请求缺少 x-runner-token"))?;
    st.runner_tokens
        .check(token)
        .ok_or_else(|| ApiError::unauthorized("runner 令牌无效或已过期"))
}

fn ok(v: Value) -> Response {
    JsonBody(json!({ "ok": true, "value": v })).into_response()
}

/// `POST /api/_runner/log` —— 批量写日志（子进程那边攒一批再发）。
pub async fn log(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let lines = body.get("lines").and_then(Value::as_array).cloned().unwrap_or_default();
    for l in lines {
        let level = match l.get("level").and_then(Value::as_str).unwrap_or("info") {
            "debug" => crate::log::Level::Debug,
            "warn" => crate::log::Level::Warn,
            "error" => crate::log::Level::Error,
            _ => crate::log::Level::Info,
        };
        let message = l.get("message").and_then(Value::as_str).unwrap_or("").to_string();
        st.log.emit(&ctx.plugin, Some(ctx.run_id), level, message);
    }
    Ok(ok(Value::Null))
}

/// `POST /api/_runner/fetch` —— 走面板的出站实现（SSRF 门 / 代理 / 限额 / 重定向）。
pub async fn fetch(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let opts = body.get("opts").cloned().unwrap_or(Value::Null);
    // 界面请求（run_id < 0）放行回环：插件的 WebUI 会去打**面板自己**的 /plugins/<name>/...，
    // 那是它自己的页面资源，不是可控出站。任务（run_id > 0）照旧过 SSRF 门。
    // llrt 侧一直这么做（install_global_fetch 的 allow_loopback），node 侧漏了 ——
    // 于是同样的插件在 node 上「创建失败：出站目标被 SSRF 防护拒绝：127.0.0.1」。
    let allow_loopback = ctx.run_id < 0 || crate::ssrf::allow_private_outbound_targets();
    let out = crate::outbound::fetch_json_with(url, &opts, None, allow_loopback)
        .await
        .map_err(ApiError::bad_gateway)?;
    Ok(ok(out))
}

/// `POST /api/_runner/config` / `self_config` / `plugin_data_dir` / `panel_version` / `panel_at_least`
pub async fn config(State(st): State<AppState>, h: HeaderMap) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let text = st.config.snapshot().to_string();
    Ok(ok(serde_json::from_str(&text).unwrap_or(Value::Null)))
}

pub async fn self_config(State(st): State<AppState>, h: HeaderMap) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let v = crate::config::load_plugin(&st.data_dir, &ctx.plugin).unwrap_or(Value::Null);
    Ok(ok(v))
}

pub async fn plugin_data_dir(State(st): State<AppState>, h: HeaderMap) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let dir = st.data_dir.join("plugin-data").join(&ctx.plugin);
    let _ = std::fs::create_dir_all(&dir);
    Ok(ok(Value::String(dir.display().to_string())))
}

pub async fn panel_version(State(st): State<AppState>, h: HeaderMap) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    Ok(ok(Value::String(crate::panelversion::current().to_string())))
}

pub async fn panel_at_least(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let want = body.get("version").and_then(Value::as_str).unwrap_or("");
    Ok(ok(Value::Bool(crate::panelversion::at_least(want).unwrap_or(false))))
}

/// `POST /api/_runner/job` —— set_job_* 的统一入口。
pub async fn job(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let op = body.get("op").and_then(Value::as_str).unwrap_or("");
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    let value = body.get("value").cloned().unwrap_or(Value::Null);
    let Some(job) = job_op_of(op, &value) else {
        return Err(ApiError::new(
            axum::http::StatusCode::BAD_REQUEST,
            "bad_request",
            format!("不认识的 job op: {op}"),
        ));
    };
    // `plugin/task` 形式要拆开：mcloud 那个服务插件会替 mcloud-daily / -live / -exchange
    // 写摘要与就绪原因（跨插件写，同组 mcloud-* 才允许）。llrt 侧一直这么解析
    // （hostapi::job_target），node 侧漏了 —— 于是 mcloud 写摘要全回
    // 「没有这个任务: mcloud-daily/mcloud-daily/日常」（2026-12-07 日志里那串 400）。
    let (target, task) = match name.split_once('/') {
        Some((p, t)) if !p.is_empty() && !t.is_empty() => {
            if !crate::scheduler::may_touch(&ctx.plugin, p) {
                return Err(ApiError::new(
                    axum::http::StatusCode::BAD_REQUEST,
                    "bad_request",
                    format!("不能改别的插件的任务：{p}/{t}（只允许自己的，或同组 mcloud-* 这种）"),
                ));
            }
            (p.to_string(), t.to_string())
        }
        _ => (ctx.plugin.clone(), name.clone()),
    };
    st.sched
        .set_job_state(&target, &task, job)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_REQUEST, "bad_request", e))?;
    Ok(ok(Value::Null))
}

/// `POST /api/_runner/register_*` / `sidebar` —— run 模式下的注册请求。
///
/// 子进程顶层执行时会照常调 `register_cron`，但**cron 归面板**：这里只回 ok，不采纳。
/// 收集声明是 `__declare` 那一步的事（见 docs/plugins.md）。
pub async fn register(State(st): State<AppState>, h: HeaderMap) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    Ok(ok(Value::Null))
}

pub type Tokens = Arc<RunnerTokens>;

/// 进程级单例：调度器（actor 里）和 HTTP 层都要用它，传引用比到处加字段省事。
pub fn global() -> Tokens {
    static T: std::sync::OnceLock<Tokens> = std::sync::OnceLock::new();
    T.get_or_init(|| Arc::new(RunnerTokens::default())).clone()
}

// ── Node runner 的脚本 ────────────────────────────────────────────────────
//
// 面板是单文件二进制，不能指望用户另装一份 runner。所以把这些文件**编进二进制**，
// 启动时按需写到 <data>/runner/（内容变了才重写）。
//
// 插件的 host 导入走**相对路径** `./panel-host.mjs`（见 ensure_host_module）：
// 不再需要 Node 的模块解析钩子（loader.mjs / --import），llrt 与 node 用同一种写法。
pub const NODE_RUN: &str = include_str!("../tools/runner/run.mjs");
pub const NODE_HOST: &str = include_str!("../tools/runner/host.mjs");
pub const NODE_DECLARE: &str = include_str!("../tools/runner/declare.mjs");

/// 把 runner 脚本落到 `<data>/runner/`，返回目录。内容没变就不动（避免每次启动都写盘）。
pub fn materialize(data_dir: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let dir = data_dir.join("runner");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建 runner 目录失败 {}: {e}", dir.display()))?;
    for (name, body) in [
        ("run.mjs", NODE_RUN),
        ("host.mjs", NODE_HOST),
        ("declare.mjs", NODE_DECLARE),
    ] {
        let p = dir.join(name);
        let stale = std::fs::read_to_string(&p).map(|s| s != body).unwrap_or(true);
        if stale {
            std::fs::write(&p, body).map_err(|e| format!("写 {} 失败: {e}", p.display()))?;
        }
    }
    Ok(dir)
}

/// 插件根里那份 host 实现的文件名（插件 import 的就是它）。
pub const PANEL_HOST_FILE: &str = "panel-host.mjs";

/// 把内置的 host 实现写成 `<plugin_dir>/panel-host.mjs`，让插件用**相对路径**导入宿主 API。
///
/// 为什么不用裸说明符 `panel:host`：那要运行时配合（llrt 有内置模块表；node 得靠 loader，
/// 而 bun 的解析钩子实测不生效）。一个相对路径在哪里都一样，少一层。
///
/// 与 materialize() 同一套写法：内容一致就不重写（每次声明/派发都会调到这里）。
/// 文件带“不许手改”的头，免得有人当成插件资源去编辑（下次派发就被覆盖回去）。
/// 从 `from_dir` 到 `target` 的**相对** import 路径（正斜杠）。
///
/// 为什么不用绝对路径：Windows 上 import 一个裸盘符路径会被 ESM 当成「未知协议 d:」，
/// 直接抛 ERR_UNSUPPORTED_ESM_URL_SCHEME（2026-12-08 现场截图）。相对路径在所有平台都合法。
///
/// 几个边界都处理了：
///   · Windows 的 verbatim / device 前缀（//?/C:/、//./C:/）先剥掉；
///   · Windows 大小写不敏感，逐段比较时统一小写（C: 与 c: 是同一个盘）；
///   · 没有公共前缀（跨盘、UNC 不同主机）→ 退回 file:// URL，并把空格 / # / ? / % 转义。
fn import_path_from(from_dir: &std::path::Path, target: &std::path::Path) -> String {
    fn parts(p: &std::path::Path) -> Option<Vec<String>> {
        let abs = std::path::absolute(p).ok()?;
        let s = abs.to_string_lossy().replace('\\', "/");
        let s = match s.strip_prefix("//?/") {
            Some(rest) => rest.to_string(),
            None => s,
        };
        let s = match s.strip_prefix("//./") {
            Some(rest) => rest.to_string(),
            None => s,
        };
        let v: Vec<String> = s
            .split('/')
            .filter(|x| !x.is_empty())
            .map(|x| x.to_string())
            .collect();
        if v.is_empty() { None } else { Some(v) }
    }
    fn as_file_url(target: &std::path::Path) -> String {
        let p = target.to_string_lossy().replace('\\', "/");
        let mut out = String::with_capacity(p.len());
        for ch in p.chars() {
            match ch {
                ' ' => out.push_str("%20"),
                '#' => out.push_str("%23"),
                '?' => out.push_str("%3F"),
                '%' => out.push_str("%25"),
                c => out.push(c),
            }
        }
        if out.starts_with('/') {
            format!("file://{out}")
        } else {
            format!("file:///{out}")
        }
    }
    let (Some(a), Some(b)) = (parts(from_dir), parts(target)) else {
        return as_file_url(target);
    };
    let ci = cfg!(windows);
    let same_seg = |x: &String, y: &String| {
        if ci {
            x.eq_ignore_ascii_case(y)
        } else {
            x == y
        }
    };
    let mut same = 0usize;
    while same < a.len() && same < b.len() && same_seg(&a[same], &b[same]) {
        same += 1;
    }
    if same == 0 {
        return as_file_url(target);
    }
    let mut out: Vec<String> = Vec::new();
    for _ in 0..(a.len() - same) {
        out.push("..".to_string());
    }
    out.extend(b[same..].iter().cloned());
    if out.is_empty() {
        return as_file_url(target);
    }
    let joined = out.join("/");
    if joined.starts_with("..") {
        joined
    } else {
        format!("./{joined}")
    }
}

pub fn ensure_host_module(plugin_dir: &std::path::Path, runtime: &str) -> Result<(), String> {
    std::fs::create_dir_all(plugin_dir)
        .map_err(|e| format!("建插件目录失败 {}: {e}", plugin_dir.display()))?;
    let p = plugin_dir.join(PANEL_HOST_FILE);
    // 两种运行时拿 host 的方式不同，这个文件就分两种写法（换运行时会被覆写）：
    //   · llrt：host 由 rquickjs 作为模块 panel:host 注入 —— 这里只做转发，零开销；
    //     具名导出要逐个列（export * 在 rquickjs 的模块系统里不转发具名导出，实测插件
    //     拿到的是 undefined，注册静默变成 0 条）；
    //   · 其它（node / bun / …）：host 在 runner 的 host 核心（tools/runner/host.mjs）里，
    //     通过 /api/_runner/* 回调面板；插件目录与 data 目录通常不在一棵树下，用绝对路径。
    let body = if runtime == "llrt" {
        let list = crate::hostops::OP_NAMES.join(", ");
        format!(
            "// 由面板生成 —— 不要手改（每次声明/派发都会按运行时覆写）。\n\
             //\n\
             // llrt 运行时里 host 是面板注入的模块，这个文件把相对路径接到它上面：\n\
             // 于是任何运行时下插件都写 import host from './panel-host.mjs';\n\
             import host from 'panel:host';\n\
             const {{ {list} }} = host;\n\
             export default host;\n\
             export {{ {list} }};\n"
        )
    } else {
        let core = crate::runner::core_host_path()
            .map(|p| import_path_from(plugin_dir, &p))
            .unwrap_or_else(|| "host.mjs".to_string());
        // 具名导出也要给：插件写 `import {{ http_fetch }} from './panel-host.mjs'` 是常态
        // （cmcc 就这样）。`export *` 只转发核心自己的导出，实例上的 op 转发不出去 ——
        // 于是那些插件在 node 上拿到 undefined（2026-12-07：要让所有插件都能跑 node）。
        let list = crate::hostops::OP_NAMES.join(", ");
        format!(
            "// 由面板生成 —— 不要手改（每次声明/派发都会按运行时覆写）。\n\
             //\n\
             // 插件用相对路径导入它：import host from './panel-host.mjs';\n\
             // 它只是**转发**：日志队列、同步桥、全局 fetch 都在 runner 的 host 核心那里\n\
             // （一个进程一份；为什么分两半见 tools/runner/host.mjs 与 src/runner.rs）。\n\
             import {{ createHost }} from {core:?};\n\
             export * from {core:?};\n\
             const host = createHost();\n\
             const {{ {list} }} = host;\n\
             export default host;\n\
             export {{ {list} }};\n"
        )
    };
    let stale = std::fs::read_to_string(&p).map(|s| s != body).unwrap_or(true);
    if stale {
        std::fs::write(&p, &body).map_err(|e| format!("写 {} 失败: {e}", p.display()))?;
    }
    Ok(())
}

/// runner 目录里 host 核心的绝对路径（`<data>/runner/host.mjs`）。
///
/// 插件根里那份 panel-host.mjs 用它做 import 目标：插件目录与 data 目录一般不在一棵树下，
/// 相对路径算不准；绝对路径在声明与派发两条路上都是同一个文件。
pub fn core_host_path() -> Option<std::path::PathBuf> {
    let data_dir = crate::resolve_dir("PANEL_DATA_DIR", "data");
    // 顺手确保它真的在：`ensure_host_module` 会把这个路径写进 panel-host.mjs，
    // 少了这一步，插件 import 到的是一个指向空路径的文件（测试/首次运行时踩过）。
    if let Err(e) = materialize_core(&data_dir) {
        eprintln!("投放 host 核心失败: {e}");
        return None;
    }
    Some(data_dir.join("runner").join("host.mjs"))
}

/// 只落 host 核心那三个文件里最关键的 `host.mjs`（其余由 `materialize` 全量处理）。
fn materialize_core(data_dir: &std::path::Path) -> Result<(), String> {
    materialize(data_dir).map(|_| ())
}

/// 一个插件的根目录（目录式 = 模块根，单文件 = plugins 根）。
///
/// 与 LLRT 侧加载插件时的规则是同一条（pluginfs::module_root），
/// 不另写一份「目录式 / 单文件」的判定。
pub fn plugin_host_dir(plugins_dir: &std::path::Path, plugin: &str) -> std::path::PathBuf {
    crate::pluginfs::module_root(plugins_dir, plugin).unwrap_or_else(|| plugins_dir.to_path_buf())
}

/// `ensure_host_module` 的 `plugin_dir` 那一半：按插件名算出根目录再写。
pub fn ensure_plugin_host(
    plugins_dir: &std::path::Path,
    plugin: &str,
    runtime: &str,
) -> Result<(), String> {
    ensure_host_module(&plugin_host_dir(plugins_dir, plugin), runtime)
}

/// 跑一次 `__declare`：让插件把「注册了什么」吐出来（不起任何任务）。
///
/// 两种运行时都支持：node 走 declare.mjs，llrt 走面板自己的 `__declare` 子命令。
/// 失败不致命（插件可能用了当前运行时没有的 API）—— 调用方只记一条 warn，任务表保持原样。
pub async fn declare(
    data_dir: &std::path::Path,
    plugins_dir: &std::path::Path,
    plugin: &str,
    runtime: &str,
) -> Result<Value, String> {
    // 两种运行时都要先把 host 实现落到插件根：插件的入口就是 import './panel-host.mjs'。
    ensure_plugin_host(plugins_dir, plugin, runtime)?;
    let mut cmd = if runtime == "llrt" {
        // llrt 是**外置运行时**：<data>/runtime/llrt。只有它没装时才回落到面板自带那份
        // （过渡期）。两者命令行完全一样，所以这里只换可执行文件。
        let cfg = crate::config::load(data_dir).unwrap_or(Value::Null);
        let exe = std::path::PathBuf::from(crate::config::runtime_path(&cfg, "llrt", None));
        let mut c = tokio::process::Command::new(exe);
        c.arg("__declare").arg(plugin);
        c
    } else {
        let dir = materialize(data_dir)?;
        let cfg_text = crate::config::load(data_dir).unwrap_or(Value::Null);
        // 用解析结果里的 bin：node 配了但机器上没有时会降级到 bun（见 resolve_runtime）。
        let data = crate::resolve_dir("PANEL_DATA_DIR", "data");
        let resolved = crate::config::resolve_runtime(&cfg_text, &data);
        let mut c = tokio::process::Command::new(&resolved.bin);
        c.arg(dir.join("declare.mjs")).arg(plugin);
        c
    };
    // 入口路径由面板算好交给 runner：一包多插件（`mcloud/mcloud-daily.js`）与老形态
    // （`<name>/index.js`）的查找规则在 pluginfs 里，脚本自己再猜一套必然对不上。
    if runtime != "llrt" {
        if let Some(entry) = crate::pluginfs::entry(plugins_dir, plugin) {
            cmd.env("PANEL_PLUGIN_ENTRY", entry);
        }
    }
    cmd.env("PANEL_DATA_DIR", data_dir)
        .env("PANEL_PLUGINS_DIR", plugins_dir)
        .env("PANEL_DECLARE", "1")
        .env("PANEL_PLUGIN", plugin)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // 声明期也给一个令牌：插件可能先读 config/self_config 再决定 cron 表达式。
    // run_id 用 -1（声明不是一次运行）。
    let token = global().issue(plugin, -1);
    cmd.env("PANEL_RUN_TOKEN", &token)
        .env("PANEL_RUN_ID", "-1")
        .env(
            "PANEL_HOST_URL",
            std::env::var("PANEL_HOST_URL").unwrap_or_else(|_| "http://127.0.0.1:8787".to_string()),
        );
    let out = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| format!("插件 {plugin} 的声明超时（60 秒）"))?
        .map_err(|e| format!("起声明进程失败（{e}）：如果 node 不在面板的 PATH 里，在设置里填 plugins.runtime_bin（例如 /usr/local/bin/node）"))?;
    global().revoke(&token);
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("插件 {plugin} 声明失败: {}", err.trim().chars().take(400).collect::<String>()));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().last().unwrap_or("");
    serde_json::from_str::<Value>(line).map_err(|e| format!("插件 {plugin} 的声明不是合法 JSON（{e}）：{line}"))
}

/// 把 `__declare` 吐出来的 JSON 变成调度器认的注册列表。
///
/// 形状（declare.mjs / childrun::declare 都按这个）：
/// `{ crons:[{name,cron,budget_ms,opts}], handlers:[{name,budget_ms,opts}], sidebar:{...} }`
pub fn regs_of(plugin: &str, v: &Value) -> Vec<crate::registration::Registration> {
    let mut out = Vec::new();
    let default_budget = crate::scheduler::default_budget_ms();
    for c in v.get("crons").and_then(Value::as_array).cloned().unwrap_or_default() {
        let Some(name) = c.get("name").and_then(Value::as_str) else { continue };
        let Some(cron) = c.get("cron").and_then(Value::as_str) else { continue };
        let opts = c.get("opts").cloned().unwrap_or(Value::Null);
        out.push(crate::registration::Registration::Cron {
            plugin: plugin.to_string(),
            name: name.to_string(),
            cron: cron.to_string(),
            budget_ms: c.get("budget_ms").and_then(Value::as_u64).unwrap_or(default_budget),
            params: opts.get("params").filter(|x| !x.is_null()).cloned(),
            lead_ms: opts.get("lead_ms").and_then(Value::as_u64).unwrap_or(0),
        });
    }
    for h in v.get("handlers").and_then(Value::as_array).cloned().unwrap_or_default() {
        let Some(name) = h.get("name").and_then(Value::as_str) else { continue };
        let opts = h.get("opts").cloned().unwrap_or(Value::Null);
        out.push(crate::registration::Registration::Handler {
            plugin: plugin.to_string(),
            name: name.to_string(),
            budget_ms: h.get("budget_ms").and_then(Value::as_u64).unwrap_or(default_budget),
            paused: opts.get("paused").and_then(Value::as_bool).unwrap_or(false),
            hidden: opts.get("hidden").and_then(Value::as_bool).unwrap_or(false),
        });
    }
    // WebUI 两半：register_web（插件自带接口）与 sidebar（侧栏入口）。
    // 少了这两条，node 插件会被判成「没有界面」，侧栏也不出现。
    if v.get("web").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
        out.push(crate::registration::Registration::Web { plugin: plugin.to_string() });
    }
    if let Some(title) = v.get("sidebar").and_then(|x| x.get("title")).and_then(Value::as_str) {
        let order = v
            .get("sidebar")
            .and_then(|x| x.get("order"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        out.push(crate::registration::Registration::Sidebar {
            plugin: plugin.to_string(),
            title: title.to_string(),
            order,
        });
    }
    out
}

/// `POST /api/_runner/sqlite` —— 插件用面板这份库（mcloud 那一族把状态存在这里）。
///
/// 同步/异步两个入口在插件侧是不同签名，但落到面板都是「一条 SQL + 绑定参数」，
/// 所以这里一个端点、`op` 区分 query/exec。
pub async fn sqlite(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let op = body.get("op").and_then(Value::as_str).unwrap_or("query");
    let sql = body.get("sql").and_then(Value::as_str).unwrap_or("").to_string();
    let params = body.get("params").cloned().unwrap_or(Value::Null);
    let binds = match crate::hostops::params_from_json(&params) {
        Ok(v) => v,
        Err(e) => {
            return Err(ApiError::new(axum::http::StatusCode::BAD_REQUEST, "bad_request", e))
        }
    };
    let out = if op == "exec" {
        crate::hostops::db_exec(st.db.clone(), sql, binds).await
    } else {
        crate::hostops::db_query(st.db.clone(), sql, binds).await
    };
    match out {
        Ok(text) => Ok(ok(serde_json::from_str(&text).unwrap_or(Value::Null))),
        Err(e) => Err(ApiError::new(axum::http::StatusCode::BAD_REQUEST, "bad_request", e)),
    }
}

/// `POST /api/_runner/ws_open` —— 面板代管 WebSocket 连接（插件侧是同步 API）。
///
/// 为什么连接在面板侧而不是插件进程里：插件进程是一次性的，跑完就退；弹幕这种要跨多次
/// 运行活着的连接只能由面板持有。`wsclient` 本来就是干这个的（LLRT 侧同一份实现）。
pub async fn ws_open(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let opts = body.get("opts").cloned().unwrap_or(Value::Null);
    let id = crate::wsclient::open(&url, &opts)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "ws_error", e))?;
    Ok(ok(json!(id)))
}

pub async fn ws_send(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let id = body.get("id").and_then(Value::as_i64).unwrap_or(-1);
    let text = body.get("text").and_then(Value::as_str).unwrap_or("").to_string();
    crate::wsclient::send(id, text)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "ws_error", e))?;
    Ok(ok(Value::Null))
}

pub async fn ws_recv(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let id = body.get("id").and_then(Value::as_i64).unwrap_or(-1);
    let ms = body.get("timeout_ms").and_then(Value::as_u64);
    let frame = crate::wsclient::recv(id, ms)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "ws_error", e))?;
    Ok(ok(frame))
}

pub async fn ws_close(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let _ctx = ctx_of(&st, &h)?;
    let id = body.get("id").and_then(Value::as_i64).unwrap_or(-1);
    crate::wsclient::close(id)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "ws_error", e))?;
    Ok(ok(Value::Null))
}

/// 把 (op, value) 变成调度器的 JobOp —— `_runner/job` 端点与声明期回放共用。
pub fn job_op_of(op: &str, value: &Value) -> Option<crate::scheduler::JobOp> {
    Some(match op {
        "paused" => crate::scheduler::JobOp::Paused(value.as_bool().unwrap_or(false)),
        "summary" => {
            let s = value.as_str().unwrap_or("");
            if s.trim().is_empty() {
                crate::scheduler::JobOp::Summary(None)
            } else {
                crate::scheduler::JobOp::SummaryAwait(s.trim().to_string())
            }
        }
        "blockers" => crate::scheduler::JobOp::BlockersAwait(
            value
                .as_array()
                .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
        ),
        "schedule" => crate::scheduler::JobOp::Schedule {
            expr: value.get("expr").and_then(Value::as_str).map(str::to_string),
            lead_ms: value.get("lead_ms").and_then(Value::as_u64),
        },
        _ => return None,
    })
}

#[cfg(test)]
mod import_path_tests {
    use super::import_path_from;
    use std::path::Path;

    #[test]
    fn 子目录到兄弟目录用点点斜杠() {
        // 插件根 <root>/plugins/shop，host 在 <root>/data/runner/host.mjs
        let got = import_path_from(
            Path::new("/tmp/x/plugins/shop"),
            Path::new("/tmp/x/data/runner/host.mjs"),
        );
        assert_eq!(got, "../../data/runner/host.mjs");
    }

    #[test]
    fn 同一目录下加点点斜杠() {
        let got = import_path_from(Path::new("/tmp/x/plugins"), Path::new("/tmp/x/plugins/host.mjs"));
        assert_eq!(got, "./host.mjs");
    }

    #[test]
    fn 祖先目录也能算() {
        let got = import_path_from(Path::new("/tmp/x/plugins/a/b"), Path::new("/tmp/x/host.mjs"));
        assert_eq!(got, "../../../host.mjs");
    }

    #[test]
    fn 带空格与中文的目录不会被拼坏() {
        let got = import_path_from(
            Path::new("/tmp/有 空格/plugins/shop"),
            Path::new("/tmp/有 空格/data/runner/host.mjs"),
        );
        assert_eq!(got, "../../data/runner/host.mjs");
        assert!(!got.contains("file://"));
    }

    #[test]
    fn 相对路径一定不以盘符或协议开头() {
        for (a, b) in [
            ("/tmp/a/b", "/tmp/a/c/d.mjs"),
            ("/tmp/a", "/tmp/a/b/c/d.mjs"),
            ("/tmp/a/b/c", "/tmp/a/d.mjs"),
        ] {
            let got = import_path_from(Path::new(a), Path::new(b));
            assert!(
                got.starts_with('.') || got.starts_with("file://"),
                "必须是相对路径或 file URL，实际：{got}"
            );
            // 冒号只可能出现在 file:// 里
            if !got.starts_with("file://") {
                assert!(!got.contains(':'), "相对路径里不该有冒号（Windows 盘符）：{got}");
            }
        }
    }
}
