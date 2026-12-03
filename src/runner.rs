//! 子进程（runner）与面板之间的**内部接口**：`/api/_runner/*`。
//!
//! 为什么需要它：插件代码现在只在子进程里活一次（见 docs/plugins.md「运行时分离」），
//! 但 `host.log` / `host.fetch` / `host.run_once` 这些能力都在面板进程里（脱敏、限额、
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

    /// 当前还有多少个活跃令牌（测试用）。
    #[allow(dead_code)]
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
    let _ctx = ctx_of(&st, &h)?;
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let opts = body.get("opts").cloned().unwrap_or(Value::Null);
    let out = crate::outbound::fetch_json(url, &opts, None)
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

/// `POST /api/_runner/run_once` —— 一次运行里的「再排一条」，走 oneoff 表。
pub async fn run_once(
    State(st): State<AppState>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Value>,
) -> Result<Response, ApiError> {
    let ctx = ctx_of(&st, &h)?;
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    let opts = body.get("opts").cloned().unwrap_or(Value::Null);
    let params = opts.get("params").filter(|v| !v.is_null()).cloned();
    let budget = opts
        .get("budget_ms")
        .and_then(Value::as_u64)
        .unwrap_or_else(crate::scheduler::default_budget_ms);
    let at = opts.get("at").and_then(Value::as_i64);
    let id = crate::scheduler::push_oneoff(&st.db, &ctx.plugin, &name, params.as_ref(), budget, at)
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_REQUEST, "bad_request", e))?;
    Ok(ok(json!({ "state": "queued", "id": id })))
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
    let job = match op {
        "paused" => crate::scheduler::JobOp::Paused(value.as_bool().unwrap_or(false)),
        "summary" => crate::scheduler::JobOp::SummaryAwait(value.as_str().unwrap_or("").to_string()),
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
        other => return Err(ApiError::new(axum::http::StatusCode::BAD_REQUEST, "bad_request", format!("不认识的 job op: {other}"))),
    };
    st.sched
        .set_job_state(&ctx.plugin, &name, job)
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

// ── Node runner 的三份脚本 ────────────────────────────────────────────────
//
// 面板是单文件二进制，不能指望用户另装一份 runner。所以把这三个文件**编进二进制**，
// 启动时按需写到 <data>/runner/（内容变了才重写）。
pub const NODE_RUN: &str = include_str!("../tools/runner/run.mjs");
pub const NODE_HOST: &str = include_str!("../tools/runner/host.mjs");
pub const NODE_LOADER: &str = include_str!("../tools/runner/loader.mjs");

/// 把 runner 脚本落到 `<data>/runner/`，返回目录。内容没变就不动（避免每次启动都写盘）。
pub fn materialize(data_dir: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let dir = data_dir.join("runner");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建 runner 目录失败 {}: {e}", dir.display()))?;
    for (name, body) in [
        ("run.mjs", NODE_RUN),
        ("host.mjs", NODE_HOST),
        ("loader.mjs", NODE_LOADER),
    ] {
        let p = dir.join(name);
        let stale = std::fs::read_to_string(&p).map(|s| s != body).unwrap_or(true);
        if stale {
            std::fs::write(&p, body).map_err(|e| format!("写 {} 失败: {e}", p.display()))?;
        }
    }
    Ok(dir)
}
