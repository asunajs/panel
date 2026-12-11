//! 插件「注册了什么」的那几条声明（cron / handler / 界面 / 侧栏）。
//!
//! 为什么单独一个模块：面板不带引擎也要读它 —— 声明是子进程吐出来的 JSON
//! （panel __declare / panel-js __declare），调度器自己解析，跟 JS 无关。
use serde_json::Value as Json;
/// 重定向跳数上限，**每跳重判 SSRF**。

#[derive(Debug, Clone)]
pub enum Registration {
    Cron {
        plugin: String,
        name: String,
        cron: String,
        budget_ms: u64,
        /// 交给 handler 的 payload.params（形状由插件定，面板只原样存/交回）。
        params: Option<Json>,
        /// 在 cron 目标前多久唤醒（毫秒）。
        lead_ms: u64,
        /// 错过/被打断的拍要不要补跑（`register_cron(n, c, b, {catchUp:false})` 关）。
        /// 缺省 true = 补：重启跨过、待采纳期间到点的拍都补跑一次。
        /// 固定窗口任务（秒杀、场次）关掉它——错过的窗口补跑必失败。
        catch_up: bool,
    },
    Handler {
        plugin: String,
        name: String,
        /// 手动任务的执行预算（毫秒）。0.4.1 起 `register_handler` 的第三个参数，
        /// 不给就是默认 30 秒 —— 长链路任务要在注册时显式声明。
        budget_ms: u64,
        /// 注册成「默认暂停」（`register_handler(n, fn, budget, {paused:true})`）：
        /// 只留手动入口，定时不跑。和注册是同一个动作，所以不会跟 `set_job_paused` 抢顺序。
        paused: bool,
        /// 内部任务（`{hidden:true}`）：能按名字跑，但**不在任务页露面**。
        /// 插件把一次性调用当内部实现时用它 —— 否则任务页会多出一行没人看得懂的东西。
        hidden: bool,
    },
    /// 插件自己带 HTTP 路由（`register_web`）：宿主把 `/plugins/<name>/*` 里
    /// 没命中静态文件的请求交给它，handler 名固定 `__route`。
    Web {
        plugin: String,
    },
    /// 侧边栏入口（`host.sidebar({title, order})`）：
    /// 插件带界面的，要在面板左侧栏里有一格 —— 否则用户只能去「插件 → 详情 → 开界面」
    /// 找它（旧面板用 `register_nav` 干这件事，插件里那句 `[nav] 这个面板没有侧栏注册`
    /// 就是当年留下的坑）。
    Sidebar {
        plugin: String,
        title: String,
        /// 越小越靠上；同值按插件名排。
        order: i64,
    },
}
