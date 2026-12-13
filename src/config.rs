//! 面板级只读配置（`host.config()`）：`<PANEL_DATA_DIR>/config.json`。
//!
//! 为什么要有体积上限：这份配置**每个插件各拿一份**，而 `config()` 在热路径上
//! （插件每次派发都可能读）。一个几十 MB 的文件会把内存和每次调用的开销一起放大。
//!
//! 它是**护栏不是安全边界**：能写这个文件的只有运维自己，或插件（`fs` 不受限）。
//! 所以超限的处理是「拒绝启动并报出真实字节数」，不是静默截断 —— 截断会让插件看到
//! 半个配置，属于最难查的一类问题（同基线 §22.2「越界要拒绝不要夹回」）。

use std::path::Path;

use serde_json::Value;

/// 默认上限 **4 MiB**。
///
/// 基线写的是 64 KiB，但那是**任务参数**的上限，不是插件配置
/// （`rust-plugin-panel` 的 `docs/host-api.md:197`）—— 本面板没有任务参数这个面，
/// 64 KiB 对「放账号表 / 映射表」的配置太小，所以这里给到 4 MiB 并允许环境变量调整。
pub const DEFAULT_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// 下限：再小就放不下正常配置了。误配成 0 会表现成「配置莫名其妙坏了」。
const MIN_MAX_BYTES: u64 = 4 * 1024;
/// 覆盖上限的环境变量（运维自己调，不是给插件用的）。
pub const ENV_MAX: &str = "PANEL_CONFIG_MAX_BYTES";
/// 文件名（相对 `PANEL_DATA_DIR`）。
pub const FILE: &str = "config.json";

/// 本次启动生效的上限。环境变量非法就退回默认值（不因为一个笔误拒绝启动）。
pub fn max_bytes() -> u64 {
    match std::env::var(ENV_MAX) {
        Ok(s) => match s.trim().parse::<u64>() {
            Ok(n) if n >= MIN_MAX_BYTES => n,
            _ => DEFAULT_MAX_BYTES,
        },
        Err(_) => DEFAULT_MAX_BYTES,
    }
}

/// 单次运行的**默认预算**：300 秒（5 分钟）。
///
/// 原来是 30 秒。改的理由：面板上跑的多是「拉一次接口、下个文件、转存一下」这类
/// 真实网络活，30 秒经常卡在边界上（用户实测：任务时不时被判超时，其实再给两分钟就完）；
/// 默认值应该是「绝大多数任务不用改」，想收紧的人在任务上写 `budget_ms` 就行。
pub const DEFAULT_BUDGET_MS: u64 = 300_000;
/// 下限：再小连一次 HTTP 握手都跑不完，设成 100ms 只会让所有任务集体超时。
const MIN_BUDGET_MS: u64 = 1_000;
/// 单次运行**上限**的默认值：90 分钟（可配）。
///
/// 为什么做成可配：90 分钟是拍出来的默认值，不是物理上限。「一个账号的任务要跑很久」是真实需求
/// （央视频看视频类任务光节奏等待就 20 分钟量级），硬顶 90 分钟只会逼插件把节奏压紧。
pub const DEFAULT_BUDGET_MAX_MS: u64 = 5_400_000;
const MIN_BUDGET_MAX_MS: u64 = 60_000;
const MAX_BUDGET_MAX_MS: u64 = 43_200_000; // 12 小时

/// 每插件运行队列上限（`run.queue_max`，默认 32）：忙的时候后来的**排队**，超过才拒。
pub const DEFAULT_QUEUE_MAX: usize = 32;
/// 单条最大排队时间（`run.queue_wait_ms`，默认 1 小时）：等这么久还没轮到就丢掉并说清。
/// 单条最长排队时间，默认 **4 小时**。
///
/// 为什么不是 1 小时：排队这条路的旗舰场景就是「N 个账号 × 每个跑很久」——
/// 8 个号 × 20 分钟，第 8 条要等 140 分钟；默认 1 小时会把它当「陈旧」丢掉，
/// 表现是「前 3 个号跑了，后面的没动静，日志里一句 warn」。4 小时能装下 12 个 20 分钟的号。
pub const DEFAULT_QUEUE_WAIT_MS: u64 = 14_400_000;
/// 同时能跑几个**一次性子进程**（`run.max_concurrent`，默认 4）。
///
/// 以前并发是靠「一个插件一个执行位」互斥的；改成一条任务一个进程之后，
/// 唯一需要限制的是别把机器打爆 —— 4 个够签到类任务用，盒子内存小可以调到 1。
pub const DEFAULT_MAX_CONCURRENT: usize = 4;

static RUN_BUDGET_MAX_MS: std::sync::RwLock<Option<u64>> = std::sync::RwLock::new(None);
static RUN_QUEUE_MAX: std::sync::RwLock<Option<usize>> = std::sync::RwLock::new(None);
static RUN_QUEUE_WAIT_MS: std::sync::RwLock<Option<u64>> = std::sync::RwLock::new(None);
static RUN_MAX_CONCURRENT: std::sync::RwLock<Option<usize>> = std::sync::RwLock::new(None);

/// 上限的钳法（纯函数，好测）：再小连握手都不够，再大就是笔误。
pub fn clamp_budget_max_ms(ms: u64) -> u64 {
    ms.clamp(MIN_BUDGET_MAX_MS, MAX_BUDGET_MAX_MS)
}

/// 单次运行的上限（毫秒）。`run.budget_max_ms` 覆盖默认 90 分钟，夹在 [1 分钟, 12 小时]。
pub fn budget_max_ms() -> u64 {
    clamp_budget_max_ms(
        RUN_BUDGET_MAX_MS
            .read()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(DEFAULT_BUDGET_MAX_MS),
    )
}

/// 队列上限的钳法（纯函数）：0 会让「排队」直接失效，所以下限是 1。
pub fn clamp_queue_max(n: usize) -> usize {
    n.clamp(1, 1000)
}

/// 每插件队列上限。没配 = 默认 32。
pub fn queue_max() -> usize {
    clamp_queue_max(
        RUN_QUEUE_MAX
            .read()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(DEFAULT_QUEUE_MAX),
    )
}

/// 排队上限的钳法（纯函数）：10 秒以下等于「不让排队」。
pub fn clamp_queue_wait_ms(ms: u64) -> u64 {
    ms.clamp(10_000, 86_400_000)
}

/// 单条最大排队时间（毫秒）。没配 = 1 小时。
pub fn queue_wait_ms() -> u64 {
    clamp_queue_wait_ms(
        RUN_QUEUE_WAIT_MS
            .read()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(DEFAULT_QUEUE_WAIT_MS),
    )
}

fn set_run_budget_max(ms: Option<u64>) {
    if let Ok(mut g) = RUN_BUDGET_MAX_MS.write() {
        *g = ms;
    }
}

fn set_run_queue(max: Option<usize>, wait_ms: Option<u64>) {
    if let Ok(mut g) = RUN_QUEUE_MAX.write() {
        *g = max;
    }
    if let Ok(mut g) = RUN_QUEUE_WAIT_MS.write() {
        *g = wait_ms;
    }
}
/// 覆盖默认预算的环境变量（毫秒）。
pub const ENV_BUDGET_MS: &str = "PANEL_BUDGET_MS";

/// 本次启动生效的默认预算。环境变量非法就退回默认值（同 `max_bytes`：不因为一个笔误拒绝启动），
/// 但会在 `[1s, 90min]` 之间夹一次 —— 0 或天文数字都是笔误，夹回可用范围比报错更有用。
pub fn budget_ms() -> u64 {
    // 优先级：环境变量 > config.json 的 `run.budget_ms` > 默认（加了中间这层，
    // 界面上的「单次运行预算」就是它；环境变量留着给老部署/临时覆盖）。
    if let Ok(s) = std::env::var(ENV_BUDGET_MS) {
        return match s.trim().parse::<u64>() {
            Ok(n) => n.clamp(MIN_BUDGET_MS, budget_max_ms()),
            Err(_) => DEFAULT_BUDGET_MS,
        };
    }
    match RUN_BUDGET_MS.read().ok().and_then(|g| *g) {
        Some(n) => n.clamp(MIN_BUDGET_MS, budget_max_ms()),
        None => DEFAULT_BUDGET_MS,
    }
}

/// config.json 里的默认预算（毫秒）。设成 `None` = 回到内置默认。
static RUN_BUDGET_MS: std::sync::RwLock<Option<u64>> = std::sync::RwLock::new(None);

pub fn set_run_budget(ms: Option<u64>) {
    if let Ok(mut g) = RUN_BUDGET_MS.write() {
        *g = ms;
    }
}

/// 调度时区：用户填的 cron 默认按**北京时间**解释。
///
/// 容器默认 TZ=UTC，不兜底的话 cron 整体偏 8 小时（2026-12-13 群实例：计划
/// `0 10,16` 在本地 18:00 / 00:00 触发）。优先级：config.json `run.tz` >
/// `PANEL_TZ` > 默认。**不读系统 `TZ`** —— 那个值正是旧 bug 的来源（容器 UTC），
/// 让它当兜底等于原样复发；要别的时区请显式配 `run.tz` / `PANEL_TZ`。
pub const DEFAULT_TZ: &str = "Asia/Shanghai";

/// config.json 的 `run.tz`（空 / 非字符串 = 没设）。
pub fn timezone_from_value(v: &Value) -> Option<String> {
    v.get("run")
        .and_then(|r| r.get("tz"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 生效的调度时区（纯函数，便于测试）。
pub fn resolve_timezone(config_tz: Option<&str>, panel_tz: Option<&str>) -> String {
    [config_tz, panel_tz]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or(DEFAULT_TZ)
        .to_string()
}

/// 保存配置时校验 `run.tz`：写错的 IANA 名称放进去，启动时只能回退默认 —— 当场报。
pub fn check_timezone(v: &Value) -> Result<(), String> {
    if let Some(tz) = timezone_from_value(v) {
        tz.parse::<chrono_tz::Tz>().map_err(|_| {
            format!(
                "run.tz 不是合法的 IANA 时区: {tz}（如 Asia/Shanghai / UTC / America/New_York）"
            )
        })?;
    }
    Ok(())
}

/// 读配置。缺文件 = 空对象（不是错误：新装的面板没有 config.json 很正常）。
pub fn load(dir: &Path) -> Result<Value, String> {
    let path = dir.join(FILE);
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Value::Object(Default::default()))
        }
        Err(e) => return Err(format!("读 {} 失败: {e}", path.display())),
    };
    // 先看大小再读：超限的文件连读都不读，别先分配几十 MB 再拒绝。
    let cap = max_bytes();
    if meta.len() > cap {
        return Err(format!(
            "{} 有 {} 字节，超过上限 {} 字节（{} 可调）。\n\
             这份配置每个插件各拿一份、每次 config() 都要用；要存数据请用插件自己的 SQLite。",
            path.display(),
            meta.len(),
            cap,
            ENV_MAX
        ));
    }
    let s = std::fs::read_to_string(&path).map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
    serde_json::from_str(&s).map_err(|e| format!("{} 不是合法 JSON: {e}", path.display()))
}


/// 插件自己的配置放在哪：`<PANEL_DATA_DIR>/plugin-data/<name>/config.json`。
///
/// 为什么**不放**在 `config.json` 里：那是面板级配置（每个插件各拿一份快照），
/// 混进去之后「插件自己的设置」和「面板的设置」会互相覆盖，而且插件一多就变成一坨。
/// 也不放在 `plugins/` 旁边：那个目录会被静态服务暴露，配置里通常有账号。
pub fn plugin_config_path(data_dir: &Path, name: &str) -> std::path::PathBuf {
    data_dir.join("plugin-data").join(name).join(FILE)
}

/// 读某个插件自己的配置。缺文件 = 空对象（还没配过很正常）。
pub fn load_plugin(data_dir: &Path, name: &str) -> Result<Value, String> {
    let path = plugin_config_path(data_dir, name);
    let meta = match std::fs::metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Value::Object(Default::default()))
        }
        Err(e) => return Err(format!("读 {} 失败: {e}", path.display())),
    };
    let cap = max_bytes();
    if meta.len() > cap {
        return Err(format!(
            "{} 有 {} 字节，超过上限 {} 字节（{} 可调）",
            path.display(),
            meta.len(),
            cap,
            ENV_MAX
        ));
    }
    let s = std::fs::read_to_string(&path).map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
    serde_json::from_str(&s).map_err(|e| format!("{} 不是合法 JSON: {e}", path.display()))
}

#[cfg(test)]
#[path = "config_tests.rs"]
mod tests;

// ---------------------------------------------------------------- 服务段
//
// 以前监听地址只能靠环境变量 `PANEL_BIND`、反代只能靠 `PANEL_ALLOW_ANY_HOST` ——
// 需求：更多可配置项（绑定端口、地址、x-forwarded-for）。
// 现在这些进 config.json 的 `server` 段，界面上是表单：
//
//   "server": { "bind": "127.0.0.1:3030", "trust_xff": false, "allow_any_host": false }
//
// 优先级：环境变量 > config.json > 内置默认（环境变量是老部署的兼容路径，不能丢）。
// `bind` 只能启动时读一次（改端口必须重启）；另两个是**热**的，中间件每请求读缓存。

/// `server` 段里那两个热开关。
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Server {
    /// 信任 `X-Forwarded-For`（放在反代后面才该开）。开了以后 HTTP 错误日志会记真实来源 IP。
    pub trust_xff: bool,
    /// 没有令牌时也接受任意 Host（给同机反代留口子；等于 `PANEL_ALLOW_ANY_HOST=1`）。
    pub allow_any_host: bool,
}

static SERVER: std::sync::RwLock<Option<Server>> = std::sync::RwLock::new(None);

pub fn set_server(s: Server) {
    if let Ok(mut g) = SERVER.write() {
        *g = Some(s);
    }
}

pub fn server() -> Server {
    SERVER.read().ok().and_then(|g| *g).unwrap_or_default()
}

/// 从整份配置里取 `server` 段（不合法就退回默认，不让一个拼错的键把面板弄挂）。
pub fn server_from_value(v: &Value) -> (Option<String>, Server) {
    let seg = v.get("server");
    let bind = seg
        .and_then(|s| s.get("bind"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let flag = |k: &str| {
        seg.and_then(|s| s.get(k))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    };
    (
        bind,
        Server {
            trust_xff: flag("trust_xff"),
            allow_any_host: flag("allow_any_host"),
        },
    )
}

/// 启动流程里调：把 config.json 的 `server` 段读进缓存（读不到就用默认）。
pub fn init_server(dir: &Path) -> Option<String> {
    let value = load(dir).unwrap_or_else(|_| Value::Object(Default::default()));
    let (bind, s) = server_from_value(&value);
    set_server(s);
    set_run_budget(
        value
            .get("run")
            .and_then(|r| r.get("budget_ms"))
            .and_then(Value::as_u64),
    );
    set_limits(limits_from_value(&value));
    bind
}

/// 配置保存/重读之后调：让热开关立刻跟上（不用重启）。
/// `server.trust_xff` / `server.allow_any_host` / `run.budget_ms` 都在这里刷新。
/// 出站代理（`net.proxy`）：空/缺省 = 直连。
///
/// 放在 config.json 而不是环境变量：服务是 launchd/systemd 起的，那里没有 shell 环境；
/// 而且用户改这个是在界面上（设置 → 配置 → 网络），改完立刻生效，不用重启。
pub fn proxy_from_value(v: &Value) -> String {
    v.get("net")
        .and_then(|n| n.get("proxy"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 前缀代理（`net.prefix`）与它适用的站点（`net.prefix_hosts`，空 = 默认 GitHub 名单）。
///
/// 和 HTTP 正向代理的区别：这个是把 URL **拼在**前缀后面（gh-proxy 那一类镜像），
/// 所以必须限定站点 —— 镜像只管 GitHub，别的请求拼上去就是全盘坏掉。
pub fn prefix_from_value(v: &Value) -> (String, Vec<String>) {
    let net = v.get("net");
    let url = net
        .and_then(|n| n.get("prefix"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let hosts = match net.and_then(|n| n.get("prefix_hosts")) {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) => s
            .split(|c: char| c == ',' || c.is_whitespace())
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect(),
        _ => Vec::new(),
    };
    (url, hosts)
}

/// GitHub 通道：`net.github_mirrors`（有序前缀，`""` = 直连）+ `net.github_token`。
///
/// 旧键 `net.prefix` 仍然生效：没写 `github_mirrors` 时它就是 mirrors 的第一项（老配置不变）。
pub fn github_from_value(v: &Value) -> (Vec<String>, String) {
    let net = v.get("net");
    let list = |key: &str| -> Vec<String> {
        match net.and_then(|n| n.get(key)) {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .collect(),
            Some(Value::String(s)) => s
                .split(|c: char| c == ',' || c.is_whitespace())
                .map(|x| x.trim().to_string())
                .collect(),
            _ => Vec::new(),
        }
    };
    let mut mirrors = list("github_mirrors");
    mirrors.retain(|m| !m.is_empty() || true); // 空串有意保留（= 直连）
    if mirrors.iter().all(|m| m.trim().is_empty()) {
        // 没配新键 → 退回老的单前缀（空 = 直连）
        let (pfx, _) = prefix_from_value(v);
        let pfx = pfx.trim().to_string();
        mirrors = if pfx.is_empty() {
            crate::gh::DEFAULT_MIRRORS.iter().map(|s| s.to_string()).collect()
        } else {
            vec![pfx, String::new()]
        };
    }
    let token = net
        .and_then(|n| n.get("github_token"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    (mirrors, token)
}

pub fn refresh_server(v: &Value) {
    // 出站代理也是热的：保存即换客户端，下一发请求就走新代理
    crate::outbound::set_proxy(&proxy_from_value(v));
    // 前缀代理：同样热生效，下一发 GitHub 请求就换个走法
    let (pfx, hosts) = prefix_from_value(v);
    crate::outbound::set_prefix(&pfx, &hosts);
    // GitHub 通道：mirrors 有序 + token，面板自己和插件共用这一份
    let (mirrors, token) = github_from_value(v);
    crate::gh::set(mirrors, token, hosts);
    set_server(server_from_value(v).1);
    set_run_budget(
        v.get("run")
            .and_then(|r| r.get("budget_ms"))
            .and_then(Value::as_u64),
    );
    // 单次上限、队列上限、单条排队上限 —— 都是热的
    set_run_budget_max(
        v.get("run")
            .and_then(|r| r.get("budget_max_ms"))
            .and_then(Value::as_u64),
    );
    set_run_queue(
        v.get("run")
            .and_then(|r| r.get("queue_max"))
            .and_then(Value::as_u64)
            .map(|n| n as usize),
        v.get("run")
            .and_then(|r| r.get("queue_wait_ms"))
            .and_then(Value::as_u64),
    );
    set_limits(limits_from_value(v));
}

// ---------------------------------------------------------------- 保留与上限
//
// 「设置 → 配置」里的第二组：保留多少条记录、HTTP 错误日志每分钟最多记几条、
// 单个插件源码多大。都是**热**的：清理任务每小时读一次，中间件每条错误读一次，
// 保存后下一轮就按新值走，不用重启。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// 日志保留条数（`log.keep`）——**上限**：超过它才裁剪。
    pub logs_keep: i64,
    /// 裁剪时回落到多少（`log.keep_low`）。0 / 没配 = 上限的一半。
    ///
    /// 为什么两档：裁剪本身会写一行日志，如果「裁到上限」就永远多一条 → 每轮删一条、
    /// 写一条（2026-11-29 的无限套娃）。两档让它一次腾出一半，下一轮要再攒半个上限。
    pub logs_keep_low: i64,
    /// 运行记录保留条数（`runs.keep`）。
    pub runs_keep: i64,
    /// HTTP 错误日志每分钟最多几条（`log.http_per_min`）。0 = 不限。
    ///
    /// 为什么要有：扫描器一秒几十个 404 时，这些行是**证据**但也是噪音 ——
    /// 线上出过「日志被刷满」。限流后前 N 条照记，超出的丢弃（不是不记，是先到先得）。
    pub http_per_min: u32,
    /// 单个插件源码上限（`plugins.max_bytes`）。
    pub plugin_max_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            logs_keep: 20_000,
            logs_keep_low: 10_000,
            runs_keep: 20_000,
            http_per_min: 0,
            plugin_max_bytes: 8 * 1024 * 1024,
        }
    }
}

/// 两档的约束：回落到多少必须**小于**上限，否则「到顶裁到上限」等于没裁。
///
/// 夹到 `[MIN_KEEP, keep-1]`：写反了（10000 / 20000 写颠倒）也能救回来，
/// 但不会静默把它变成「清空」。
pub fn clamp_logs_low(keep: i64, low: i64) -> i64 {
    if keep <= MIN_KEEP {
        return MIN_KEEP;
    }
    low.clamp(MIN_KEEP, keep - 1)
}

/// 下限/上限：这些值写错了会把面板弄成「什么都留不住」或「一个 1 GiB 的插件卡死界面」。
const MIN_KEEP: i64 = 100;
const MAX_KEEP: i64 = 2_000_000;
const MIN_PLUGIN_BYTES: u64 = 64 * 1024;
const MAX_PLUGIN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HTTP_PER_MIN: u32 = 100_000;

static LIMITS: std::sync::RwLock<Option<Limits>> = std::sync::RwLock::new(None);

pub fn set_limits(l: Limits) {
    if let Ok(mut g) = LIMITS.write() {
        *g = Some(l);
    }
}

pub fn limits() -> Limits {
    LIMITS.read().ok().and_then(|g| *g).unwrap_or_default()
}

/// 从整份配置里取这几项：缺失或类型不对时采用 `Limits::default()`（保留 20,000 条、
/// HTTP 错误日志不限流、插件 8 MiB）；合法整数再夹到允许范围，不拒绝启动。
pub fn limits_from_value(v: &Value) -> Limits {
    let d = Limits::default();
    let num = |path: &[&str]| -> Option<u64> {
        let mut cur = v;
        for k in path {
            cur = cur.get(k)?;
        }
        cur.as_u64()
    };
    let keep = |path: &[&str], fallback: i64| -> i64 {
        match num(path) {
            Some(n) => (n as i64).clamp(MIN_KEEP, MAX_KEEP),
            None => fallback,
        }
    };
    let logs_keep = keep(&["log", "keep"], d.logs_keep);
    Limits {
        logs_keep,
        // 没配「回落到」就用上限的一半 —— 不能拿默认 10000 硬套：用户把上限设成 5000 时，
        // 10000 会被夹成 4999，等于每轮只删一条，又回到自我循环。
        logs_keep_low: clamp_logs_low(
            logs_keep,
            num(&["log", "keep_low"]).map(|n| n as i64).unwrap_or(logs_keep / 2),
        ),
        runs_keep: keep(&["runs", "keep"], d.runs_keep),
        http_per_min: num(&["log", "http_per_min"])
            .map(|n| (n as u32).min(MAX_HTTP_PER_MIN))
            .unwrap_or(d.http_per_min),
        plugin_max_bytes: num(&["plugins", "max_bytes"])
            .map(|n| n.clamp(MIN_PLUGIN_BYTES, MAX_PLUGIN_BYTES))
            .unwrap_or(d.plugin_max_bytes),
    }
}

/// 并发上限的钳法（纯函数）：至少 1，最多 32（再多内存和网络都扛不住）。
pub fn clamp_max_concurrent(n: usize) -> usize {
    n.clamp(1, 32)
}

/// 同时跑几个一次性子进程（`run.max_concurrent`，默认 4）。
pub fn max_concurrent() -> usize {
    clamp_max_concurrent(
        RUN_MAX_CONCURRENT
            .read()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(DEFAULT_MAX_CONCURRENT),
    )
}

/// 插件跑在哪个运行时里（`plugins.runtime`）：`node` 或 `bun`。
///
/// 没有 llrt 这个选项了：它于 2026-12-07 下线（引擎代码还编在仓库里、`--features llrt`
/// 能跑，但面板不再把插件跑在它上面，设置页的下拉也只有 node / bun 两项）。
/// 两种运行时走同一条契约（argv + 环境变量 + 退出码 + 日志），插件代码不用改。
///
/// 缺省按机器上有什么判（node 优先、没有才 bun，见 `resolve_runtime`）；
/// 环境变量 `PANEL_PLUGIN_RUNTIME` 可以强制指定，调试/测试用。
pub fn plugin_runtime() -> String {
    if let Ok(v) = std::env::var("PANEL_PLUGIN_RUNTIME") {
        let v = v.trim();
        if !v.is_empty() {
            return v.to_ascii_lowercase();
        }
    }
    // 没配就按「node 优先、没有才 bun」判；两个都没有也返回 node ——
    // 那时插件跑不起来是事实，界面会问用户怎么处理（见 runtime_install）。
    // ⚠ 这里**不再回落到 llrt**：llrt 已于 0.10 下线，回落到它只会给出更糊涂的报错。
    let data = crate::resolve_dir("PANEL_DATA_DIR", "data");
    resolve_runtime(&serde_json::Value::Null, &data).name
}

/// 外置的 llrt 运行时在哪：`<data>/runtime/llrt`（存在才算装了）。
///
/// 文件名故意不带扩展名：Windows 上加 `.exe`（下载时按平台命名），判定时两个都看。
pub fn external_llrt_path() -> Option<std::path::PathBuf> {
    let data = crate::resolve_dir("PANEL_DATA_DIR", "data");
    for name in ["llrt", "llrt.exe"] {
        let p = data.join("runtime").join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}
/// 只按名字在 PATH / 常见目录里找（不看 plugins.runtime_bin）。
///
/// 为什么要有它：`plugins.runtime_bin` 是「**当前这个**运行时的路径」，
/// 把它套到每个候选上，会给 bun 也返回 node 的路径 —— 探测里 bun 直接消失
/// （同一个 bin 去重掉了）。2026-12-05 现场：下拉里只剩一个选项。
pub fn runtime_bin_byname(runtime: &str) -> String {
    let name = if runtime == "bun" { "bun" } else { runtime };
    if let Some(p) = which_path(name) {
        return p.display().to_string();
    }
    let home = crate::platform::home_dir().unwrap_or_default();
    if let Some(p) = search_candidates(&home, name).into_iter().next() {
        return p.display().to_string();
    }
    let data = crate::resolve_dir("PANEL_DATA_DIR", "data");
    if let Some(p) = managed_bin(&data, name) {
        return p.display().to_string();
    }
    name.to_string()
}
/// 某个插件用哪个运行时：`plugins.runtime`（默认取 plugin_runtime()）。
///
/// 只有 node 与 bun 两种，其它名字一律当 node（插件就是 ESM，node 语法）。
///
/// `plugins.runtime_llrt` 那份「强制某几个插件走 llrt」的名单已作废：llrt 于 2026-12-07
/// 下线，而它当初存在的理由（「某些插件还要用同步 API」）也一起没了 —— 同步桥已删除，
/// 插件一律 async（`await host.sqlite_query` / 全局 fetch）。所以不再按插件区分能力。
pub fn runtime_for(plugin: &str, cfg: &serde_json::Value) -> String {
    let _ = plugin;
    let want = cfg
        .get("plugins")
        .and_then(|p| p.get("runtime"))
        .and_then(serde_json::Value::as_str)
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_else(|| plugin_runtime().to_ascii_lowercase());
    if want == "bun" {
        "bun".to_string()
    } else {
        "node".to_string()
    }
}

/// 面板托管运行时的根：`<data>/runtime/<kind>`。
///
/// 用户点「帮我装」时装到这里 —— 不碰系统环境、不需要 root，删掉就回到「用户自己那份」。
pub fn managed_root(data_dir: &std::path::Path, kind: &str) -> std::path::PathBuf {
    data_dir.join("runtime").join(kind)
}

/// 托管那份运行时的可执行文件（存在且是文件才算装了）。
pub fn managed_bin(data_dir: &std::path::Path, kind: &str) -> Option<std::path::PathBuf> {
    let exe = if crate::platform::is_windows() {
        format!("{kind}.exe")
    } else {
        kind.to_string()
    };
    let p = managed_root(data_dir, kind).join("bin").join(exe);
    if p.is_file() { Some(p) } else { None }
}

/// 托管那份运行时写的版本号（`VERSION` 文件，内容如 `v26.14.0`）。
pub fn managed_version(data_dir: &std::path::Path, kind: &str) -> Option<String> {
    let p = managed_root(data_dir, kind).join("VERSION");
    std::fs::read_to_string(p)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 版本号目录名按**数值**降序排（`v22.3.0` 比 `v20.1.0` 新）。
///
/// 不能直接字符串排序：字典序里 `v9.0.0` 比 `v22.0.0` 大。
fn newest_first(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items: Vec<(Vec<u64>, std::path::PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let nums: Vec<u64> = name
                .trim_start_matches('v')
                .split(['.', '-', '+'])
                .map(|x| x.parse::<u64>().unwrap_or(0))
                .collect();
            if nums.is_empty() { None } else { Some((nums, e.path())) }
        })
        .collect();
    items.sort_by(|a, b| b.0.cmp(&a.0));
    items.into_iter().map(|(_, p)| p).collect()
}

/// 按**真实查找顺序**列出候选路径（纯函数：`home` 由调用方给，不读环境变量，可单测）。
///
/// 顺序就是「谁的优先」：PATH 由调用方先查，这里给的是 PATH 之后的固定位置。
/// 为什么要有这一层：fnm / nvm / asdf 装的 node 不在任何固定位置，面板由 launchd /
/// systemd 拉起时 PATH 又只有 `/usr/bin:/bin` —— 用户「明明装了 node」却起不来。
pub fn search_candidates(home: &std::path::Path, name: &str) -> Vec<std::path::PathBuf> {
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    // ① 包管理器与系统的固定位置
    for dir in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/opt/homebrew/opt/node/bin",
        "/usr/local/opt/node/bin",
        "/opt/local/bin",
    ] {
        let p = std::path::Path::new(dir).join(name);
        if p.is_file() && !out.contains(&p) { out.push(p); }
    }
    // ② 版本管理器（volta / bun 自己的目录 / 用户级 bin / asdf）
    for dir in [".volta/bin", ".bun/bin", ".local/bin", ".asdf/shims"] {
        let p = home.join(dir).join(name);
        if p.is_file() && !out.contains(&p) { out.push(p); }
    }
    // ③ nvm / fnm：每个版本一个目录，取最新的那个有可执行文件的
    for (base, tail) in [
        (".nvm/versions/node", "bin"),
        (".local/share/fnm/node-versions", "installation/bin"),
    ] {
        for ver in newest_first(&home.join(base)) {
            let cand = ver.join(tail).join(name);
            if cand.is_file() {
                if !out.contains(&cand) { out.push(cand); }
                break;
            }
        }
    }
    out
}

/// 运行时的解析结果：用哪个、在哪、是不是降级来的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub name: String,
    pub bin: String,
    /// 降级时是从哪个运行时降下来的（只有 bun 顶替 node 时才有值）。
    pub degraded_from: Option<String>,
}

/// 决定这次用哪个运行时。**规则单测钉死**（见 config_tests）：
///
/// 1. 用户显式配了 `plugins.runtime` → 照他的，不自动降级（跑不起来就照实报错）；
/// 2. node 可用 → node；
/// 3. bun 可用 → bun，并记 `degraded_from = node`（只用于日志与设置页显示，不弹窗）；
/// 4. 都没有 → node（未找到态，交给界面问用户）。
pub fn resolve_runtime(cfg: &Value, data_dir: &std::path::Path) -> Resolved {
    let explicit = cfg
        .get("plugins")
        .and_then(|p| p.get("runtime"))
        .and_then(Value::as_str)
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty());
    let available = |name: &str| -> Option<String> {
        // 显式路径只算给**当前这个**运行时；否则会把 node 的路径当成 bun 的。
        if explicit.as_deref() == Some(name) {
            let b = runtime_bin(cfg, name);
            if b != name || which(name) {
                return Some(b);
            }
        }
        if which(name) {
            return Some(name.to_string());
        }
        let home = crate::platform::home_dir().unwrap_or_default();
        if let Some(p) = search_candidates(&home, name).into_iter().next() {
            return Some(p.display().to_string());
        }
        managed_bin(data_dir, name).map(|p| p.display().to_string())
    };
    if let Some(want) = explicit.as_deref() {
        let name = if want == "bun" { "bun" } else { "node" };
        if let Some(bin) = available(name) {
            return Resolved { name: name.to_string(), bin, degraded_from: None };
        }
        // 配了但**机器上压根没有**：降级到另一个（node 优先）。
        // 「配了 node 而机器上没有 node」是升级上来的常见状态 —— 照旧给 node 只会让
        // 每个插件都报 program not found，而旁边明明有个能用的 bun。
        let other = if name == "bun" { "node" } else { "bun" };
        if let Some(bin) = available(other) {
            return Resolved {
                name: other.to_string(),
                bin,
                degraded_from: Some(name.to_string()),
            };
        }
        return Resolved {
            name: name.to_string(),
            bin: name.to_string(),
            degraded_from: None,
        };
    }
    if let Some(bin) = available("node") {
        return Resolved { name: "node".to_string(), bin, degraded_from: None };
    }
    if let Some(bin) = available("bun") {
        return Resolved { name: "bun".to_string(), bin, degraded_from: Some("node".to_string()) };
    }
    Resolved { name: "node".to_string(), bin: "node".to_string(), degraded_from: None }
}

/// 跑 node / bun 的可执行文件路径。
///
/// 顺序：`plugins.runtime_bin`（显式路径）→ 环境变量 `PANEL_RUNTIME_BIN` → PATH 里的名字
/// → 几个常见安装位置。最后那一步是为 launchd/systemd 准备的：它们的 PATH 是最小集合，
/// 用户 shell 里有的 volta / nvm / homebrew / bun 它看不见（2026-12-03 现场）。
pub fn runtime_bin(cfg: &serde_json::Value, runtime: &str) -> String {
    let explicit = cfg
        .get("plugins")
        .and_then(|p| p.get("runtime_bin"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| std::env::var("PANEL_RUNTIME_BIN").ok().filter(|s| !s.trim().is_empty()));
    if let Some(p) = explicit {
        return p;
    }
    let name = if runtime == "bun" { "bun" } else { "node" };
    // PATH 里有就直接用名字（Command 自己会搜 PATH）
    if which(name) {
        return name.to_string();
    }
    // PATH 里没有：按 search_candidates 的顺序探（launchd 下 PATH 只有 /usr/bin:/bin，
    // 而用户 shell 里 fnm / nvm / volta 装的 node 它一个都看不见）。
    let home = crate::platform::home_dir().unwrap_or_default();
    if let Some(p) = search_candidates(&home, name).into_iter().next() {
        return p.display().to_string();
    }
    // 都没有再看面板托管那份（用户点「帮我装」装的）
    let data = crate::resolve_dir("PANEL_DATA_DIR", "data");
    if let Some(p) = managed_bin(&data, name) {
        return p.display().to_string();
    }
    name.to_string()
}

/// PATH 里有没有这个命令（只查存在性，不执行）。
fn which(name: &str) -> bool {
    which_path(name).is_some()
}

/// PATH 里这个命令的**绝对路径**（找不到就给 None）。
///
/// 界面要显示「这个运行时到底用的是哪个文件」—— 只回 `bun` 这种裸名字就白显示了。
fn which_path(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}


// ---------------------------------------------------------------- 运行时探测
//
// 设置页「插件运行时」那一栏要回答一个问题：**这个运行时能不能用、版本够不够**。
// 原来只有一个文本框「node 路径」，填错了要到某次运行失败才知道（报错还长得像插件坏了）。
//
// 两个约定：
// - 路径解析**复用 runtime_bin**：界面看到的路径 = 子进程真正会起的那条，
//   不另写一套查找顺序（两套迟早对不上）。
// - 版本不够**不拦**（ok=false + note）：面板不知道用户的插件有没有用到新语法，
//   把门焊死等于替用户做决定；说清楚差在哪，让他自己换。

/// llrt 的「名字」。
///
/// ⚠ 它**不在候选里**（见下）：2026-12-07 下线后，面板不再把插件跑在它上面。
/// 这个常量只剩两处用途 —— `--features llrt` 构建时 `runtime_path` 分支、以及
/// 读老配置里残留的 `runtime: "llrt"` 时给个明确说法。别再把它当运行时选项用。
pub const RUNTIME_LLRT: &str = "llrt";
/// 候选运行时的展示顺序。
///
/// llrt 不在里面：2026-12-07 起它**不再作为运行时**（引擎代码还留在仓库里，
/// 但面板不再把插件跑在它上面 —— 插件一律 node / bun）。
pub const RUNTIME_CANDIDATES: [&str; 2] = ["node", "bun"];

/// 解析某个运行时真正要跑的可执行文件。
///
/// node/bun 走 `runtime_bin`（配置里的路径 → 环境变量 → PATH）。
/// llrt 是历史分支：外置产物在 `<data>/runtime/llrt`，没装就回落到面板自身
/// （`--features llrt` 那份二进制才带引擎）。生产不走这条。
/// exe 只给测试传：单测里 current_exe 是测试二进制，直接用它起进程只是噪音。
pub fn runtime_path(cfg: &Value, runtime: &str, exe: Option<std::path::PathBuf>) -> String {
    if runtime == RUNTIME_LLRT {
        // llrt 是历史分支（2026-12-07 下线）：外置产物落在 <data>/runtime/llrt，
        // 没装就回落到面板自身（只有 `--features llrt` 那份带引擎）。
        // 生产路径不会走到这里 —— 保留是为了 `--features llrt` 构建能跑通。
        if let Some(p) = external_llrt_path() {
            return p.display().to_string();
        }
        return match exe.or_else(|| std::env::current_exe().ok()) {
            Some(p) => p.display().to_string(),
            None => RUNTIME_LLRT.to_string(),
        };
    }
    runtime_bin(cfg, runtime)
}

/// 运行时探测结果。字段名就是 GET /api/runtime/probe 给的形状，界面直接渲染。
#[derive(Debug, Clone)]
pub struct RuntimeProbe {
    /// 运行时名：node / bun（候选见 `RUNTIME_CANDIDATES`）
    pub name: String,
    /// 实际会起的可执行文件
    pub bin: String,
    pub found: bool,
    /// 探测到的版本号（24.16.0，不带 v）
    pub version: Option<String>,
    /// 能不能用（找到 + 版本满足 + 面板支持）
    pub ok: bool,
    /// 给人看的一句结论
    pub note: String,
}

/// 版本门槛。node 20.6.0（ESM 语法探测默认开的那版）、bun 1.1.0。
///
/// llrt 那一支跟面板同主次版本 —— 只在 `--features llrt` 构建里有意义。
pub fn runtime_min_version(name: &str) -> String {
    match name {
        "node" => "20.6.0".to_string(),
        "bun" => "1.1.0".to_string(),
        RUNTIME_LLRT => {
            let v = crate::panelversion::current();
            let mut it = v.split('.');
            let a = it.next().unwrap_or("0");
            let b = it.next().unwrap_or("0");
            format!("{a}.{b}.0")
        }
        _ => String::new(),
    }
}

/// 从一个版本串里取版本号：取第一处「数字.数字[.数字]」。
///
/// 各运行时的输出形状不同 —— `v24.16.0`（node）、`1.3.13`（bun）。
/// 取错版本号比取不到更糟，所以只认有版本形状的第一处。
pub fn version_from_output(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let digit = |i: usize| b.get(i).map(|c| c.is_ascii_digit()).unwrap_or(false);
    let mut i = 0;
    while i < b.len() {
        if !digit(i) {
            i += 1;
            continue;
        }
        let mut j = i;
        let mut dots = 0;
        while j < b.len() && (b[j].is_ascii_digit() || b[j] == b'.') {
            if b[j] == b'.' {
                // 1..2、结尾的点：不算版本
                if !digit(j + 1) || dots >= 2 {
                    break;
                }
                dots += 1;
            }
            j += 1;
        }
        let tok = &s[i..j];
        if tok.contains('.') {
            return Some(tok.trim_end_matches('.').to_string());
        }
        i = if j <= i { i + 1 } else { j };
    }
    None
}

/// 版本是否满足门槛（按 semver 比；解析不了就是 None = 不知道）。
pub fn version_ok(got: &str, min: &str) -> Option<bool> {
    let ord = crate::panelversion::compare(got, min).ok()?;
    Some(ord != std::cmp::Ordering::Less)
}

/// 探查一个运行时：跑 <bin> --version（3 秒超时）。
///
/// **同步**：调用方负责挪到阻塞线程池。超时 / 起不来都当「没找到」并写明原因，不挂住请求。
pub fn probe_runtime(cfg: &Value, name: &str, bin: &str) -> RuntimeProbe {
    let _ = cfg;
    let mut p = RuntimeProbe {
        name: name.to_string(),
        bin: bin.to_string(),
        found: false,
        version: None,
        ok: false,
        note: String::new(),
    };

    // llrt 分支（历史，候选里已没有它）：它不是机器上的独立命令，而是**面板自己的二进制**，
    // 给它 `--version` 会当成「开始跑服务」—— 抢单实例锁、在 8787 监听，子进程卡在那里
    // （实测 3 秒超时、父进程随后被它挤到 /api/state 401）。面板的子命令是 `version`。
    // 只有 `--features llrt` 构建 + 老配置里写着 llrt 时才会走到这一支。
    let arg: &[&str] = if name == RUNTIME_LLRT { &["version"] } else { &["--version"] };
    let out = std::process::Command::new(bin)
        .args(arg)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output_with_timeout(std::time::Duration::from_secs(3));
    let text = match out {
        Ok(Some((_code, text))) => text,
        Ok(None) => {
            p.note = "3 秒内没回应（超时）".to_string();
            return p;
        }
        Err(e) => {
            p.note = format!("起不来：{e}");
            return p;
        }
    };
    p.found = true;
    p.version = version_from_output(&text);

    let Some(got) = p.version.clone() else {
        let head: String = text.trim().chars().take(80).collect();
        p.note = format!("读不出版本号（输出：{head}）");
        return p;
    };
    // llrt 分支（历史）：外置的那份（<data>/runtime/llrt）才算「装了运行时」。
    if name == RUNTIME_LLRT {
        let external = crate::config::external_llrt_path();
        let min = runtime_min_version(name);
        p.ok = match (&external, &p.version) {
            (_, None) => false,
            (None, Some(_)) => true, // 面板自身带引擎（--features llrt）
            (Some(_), Some(v)) => version_ok(v, &min).unwrap_or(false),
        };
        p.note = match (&external, &p.version) {
            (Some(_), Some(v)) => format!("外置 llrt v{v}（{}）", p.bin),
            (Some(_), None) => "外置 llrt 读不出版本".to_string(),
            (None, Some(v)) => format!("面板自带引擎 v{v}（llrt 已下线，不建议再用）"),
            (None, None) => "没有外置 llrt，这一版面板也没带引擎".to_string(),
        };
        return p;
    }
    let min = runtime_min_version(name);
    match version_ok(&got, &min) {
        Some(true) => {
            p.ok = true;
            p.note = format!("满足 ≥ {min}");
        }
        Some(false) => p.note = format!("需要 ≥ {min}（这是 {got}）"),
        None => p.note = format!("版本号「{got}」不是 semver，无法比较 ≥ {min}"),
    }
    p
}

/// 给 std::process::Command 加超时输出。
///
/// 标准库没有 wait_timeout，这里自己轮询 try_wait（20ms 一次，探测只看人眼结果）。
/// 超时就 kill —— 否则留一个僵住的 node --version，下次探测还得再等。
trait OutputTimeout {
    fn output_with_timeout(
        &mut self,
        d: std::time::Duration,
    ) -> std::io::Result<Option<(Option<i32>, String)>>;
}

impl OutputTimeout for std::process::Command {
    fn output_with_timeout(
        &mut self,
        d: std::time::Duration,
    ) -> std::io::Result<Option<(Option<i32>, String)>> {
        use std::io::Read;
        // 两个读线程：子进程写满管道会卡住，不等它退出就先读完（封顶 64 KB，--version 吐不出更多）。
        let mut child = self.spawn()?;
        let take = |r: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                if let Some(r) = r {
                    let _ = r.take(64 * 1024).read_to_end(&mut buf);
                }
                buf
            })
        };
        let so = take(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
        let se = take(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
        let start = std::time::Instant::now();
        loop {
            match child.try_wait()? {
                Some(_st) => {
                    let mut text = String::from_utf8_lossy(&so.join().unwrap_or_default()).into_owned();
                    let err = String::from_utf8_lossy(&se.join().unwrap_or_default()).into_owned();
                    if !err.trim().is_empty() {
                        text.push('\n');
                        text.push_str(&err);
                    }
                    return Ok(Some((_st.code(), text)));
                }
                None if start.elapsed() >= d => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(None);
                }
                None => std::thread::sleep(std::time::Duration::from_millis(20)),
            }
        }
    }
}
