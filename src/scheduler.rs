//! 调度器：**插件表与任务表的唯一所有者**，跑在自己的 tokio task 上。
//!
//! 与 DB actor 同一个理由：不用 `Mutex<HashMap>`，就没有锁可 poison，也没有
//! 「谁先拿到锁」的竞态。所有改动都经 channel 进来，串行处理。
//!
//! ## deadline 驱动，不是固定 tick
//!
//! 算出最近一个到期时刻当睡眠时长：有任务就睡到那一刻，没任务就睡满 [`IDLE_SLEEP`]。
//! 任何命令都立刻打断睡眠。
//!
//! ## 熔断
//!
//! CPU 预算能保证死循环不拖垮引擎，但保不住 CPU —— 它每轮都会烧满整个预算。
//! 所以还要熔断：连续失败 N 次 → 冷却 base；冷却结束半开放行一次；
//! 成功则完全恢复，失败则再熔断且冷却 ×2（封顶 max）。语义移植自旧面板的
//! 调度器（QuickJS 那一版）；lead / blockers / 脚本任务现在都在（见 `docs/scheduler.md`）。
//!
//! ## 派发一律 spawn
//!
//! 一次 invocation 就是「一次 `idle()` 持续多久」（docs/engine.md 的 idle 节）。
//! 20 分钟的任务不能占着调度循环，所以 `tokio::spawn` 出去，完成后回一条
//! [`Cmd::Finished`]。同一插件同时只允许一个在途 invocation —— 第二个派发根本
//! 拿不到 Runtime 锁，排队只会让停止命令看起来「串台」。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Local};
use serde::Serialize;
use serde_json::Value as Json;
use tokio::sync::{mpsc, oneshot};

use crate::cron::{apply_jitter, Schedule};
use crate::db::Db;
use crate::engine::Plugin;
use crate::hostapi::{HostHandle, Registration};
use crate::log::{Level, LogHub};

/// 默认 CPU/墙钟预算。
/// 默认预算（毫秒）。跟配置走：`PANEL_BUDGET_MS`，不设就是 300 秒（见 `config::DEFAULT_BUDGET_MS`）。
/// 做成函数不是常量，是因为它随环境变量变 —— 常量会把「读一次环境」钉死在编译期。
/// 任务列表的原始行（插件、任务名、cron、预算、运行时、标题、投递时间…共 13 列）。
/// clippy: too complex（review A2）——起个名字，别让读者去数位置。
type TaskRow = (
    String,
    String,
    Option<String>,
    i64,
    Option<String>,
    String,
    Option<i64>,
    Option<i64>,
    Option<String>,
    Option<i64>,
    Option<i64>,
    i64,
    Option<i64>,
    Option<i64>,
);

pub fn default_budget_ms() -> u64 {
    crate::config::budget_ms()
}
/// per-task 预算上限：90 分钟。20 分钟的任务要能跑，上限就不能卡在分钟级。
/// 单次运行的上限（毫秒）。**可配**：`run.budget_max_ms`，默认 90 分钟。
///
/// 为什么从常量改成函数：硬顶 90 分钟会逼插件把节奏压紧（`squeeze`），而「一个账号的任务
/// 要跑很久」是真实需求。上限仍然是上限 —— 只是这个数该由用户定，不该写死在编译期。
pub fn max_budget_ms() -> u64 {
    crate::config::budget_max_ms()
}

const IDLE_SLEEP: Duration = Duration::from_secs(3600);
const MIN_SLEEP: Duration = Duration::from_millis(1);
/// 无下一次触发时使用的远未来时间（365 天）：手动任务、删除任务和
/// `next_base` 返回 None 的任务都借它阻止立即触发；一次性任务另用 ONCE_SPENT_DAYS。
const FALLBACK_DAYS: i64 = 365;
/// 「只执行一次」跑完之后把下次执行钉多远。取一个明显不会到的年份，
/// 界面上看到这个日期就知道「它不会再跑了」（而不是以为漏排了）。
const ONCE_SPENT_DAYS: i64 = 36_500;

/// 一圈最多睡这么久。为什么要有上限：`next_fire` 是绝对时刻，机器休眠/被改时钟之后
/// 那个「还有 3 小时」可能已经不对了。睡一小段就醒来看一眼（一次醒来就是一次 select，
/// 不做任何 IO），代价可以忽略，换来的是「时间被改」最多 60 秒内被发现。
const MAX_SLEEP: Duration = Duration::from_secs(60);

/// 系统时间往回跳了超过这个量，就当「时钟被改了」处理好（而不是「任务该跑了」）。
///
/// 为什么需要它：调度器的下一次触发时刻是**算好存下来的**绝对时间。时钟往回退一小时，
/// 那个 `next_fire` 就变成「一小时后」—— 任务会静默停摆一小时，日志里一个字都没有。
/// 移动端盒子（上电没 RTC、NTP 后校正）很容易撞上；桌面开发永远遇不到。
const CLOCK_BACK_SLACK_MS: i64 = 10_000;

/// 时间往回跳了吗（超出容忍量的那种）。
fn clock_went_back(prev: DateTime<Local>, now: DateTime<Local>) -> bool {
    (prev - now).num_milliseconds() > CLOCK_BACK_SLACK_MS
}


#[derive(Debug, Clone, Copy)]
pub struct TripConfig {
    pub threshold: u32,
    pub base_cooldown: Duration,
    pub max_cooldown: Duration,
}

impl Default for TripConfig {
    fn default() -> Self {
        Self {
            threshold: 5,
            base_cooldown: Duration::from_secs(30),
            max_cooldown: Duration::from_secs(600),
        }
    }
}

/// 指数退避：第 n 次熔断冷却 = base × 2^(n-1)，封顶 max。
fn cooldown_for(cfg: &TripConfig, trips: u32) -> ChronoDuration {
    let factor = 1u64 << trips.saturating_sub(1).min(16);
    let ms = (cfg.base_cooldown.as_millis() as u64)
        .saturating_mul(factor)
        .min(cfg.max_cooldown.as_millis() as u64);
    ChronoDuration::milliseconds(ms as i64)
}

/// 该落库的提前量：**只有面板改过的**才写。
///
/// `register_cron(..., {lead_ms})` 给的是插件的默认值，它不该盖住下次注册时插件
/// 自己改过的值；`set_job_schedule({lead_ms})` 是人的决定，必须留住。
/// bug 就是没分这两种：注册值也被写库，于是「handler 先注册、cron 后注册」
/// 这条最常见的写法里，cron 的 lead_ms 被库里那份 0 盖掉了。
fn saved_lead(lead_override: bool, lead_ms: u64) -> Option<u64> {
    lead_override.then_some(lead_ms)
}

/// 生效预算：有「人改的那份」就用它（并夹到上限），否则跟着插件注册的建议走。
///
/// 纯函数，因为这条判据错了的代价是「用户改了预算却按旧值跑」——
/// 第 207 轮用户报的就是这个现象（配置改了、任务仍按 600 秒）。
fn budget_after_override(suggest: u64, over: Option<u64>) -> u64 {
    match over {
        Some(v) => v.clamp(1, max_budget_ms()),
        // 建议可能是 0（老库里 suggest_budget_ms 缺省是 0）：退回默认预算，别变成 1 毫秒
        None => {
            let s = suggest.max(1).clamp(1, max_budget_ms());
            if suggest == 0 {
                default_budget_ms().clamp(1, max_budget_ms())
            } else {
                s
            }
        }
    }
}

/// 这次运行是被**主动停掉**的（插件重载/卸载、进程收尾把 invocation 停了），
/// 不是任务自己失败。rquickjs 那边冒出来的是 `AbortError: invocation 已停止`。
///
/// 为什么要分出来：这是人点「重载」的结果，不是插件的毛病。按失败处理会 ① 发一条
/// `任务 X 失败` 的通知（噪音）② 记进熔断的连续失败（重载几次就可能把任务熔断）。
fn cancelled(error: &str) -> bool {
    error.contains("invocation 已停止")
}

/// 这次调用被**「现在不行，等会儿再来」**挡回去了（插件还在忙 / JS 通道满了）。
///
/// 为什么要在 web 层分出来：这是**冲突**不是**请求写错了**，状态码该是 409 而不是 400。
/// 客户端（或脚本）能靠状态码判断「过两秒重试」还是「参数错了别重试」。
pub fn is_busy_error(msg: &str) -> bool {
    msg.contains("还有任务在跑") || msg.contains("JS 执行通道已满") || msg.contains("运行队列满了")
}

/// 给人看的说法（原来是 `Error: AbortError: invocation 已停止`）。
///
/// `by_hand`：人点的停止，还是重载/卸载顺手停的 —— 说错会让人去查「谁卸载了插件」。
fn cancel_text(by_hand: bool) -> String {
    if by_hand {
        "已停止（人点了停止）".to_string()
    } else {
        "已停止（插件被重载或卸载）".to_string()
    }
}

/// 「落后」告警要不要现在说：第一次一定说，之后每个任务最多 60 秒一次。
///
/// 为什么要节流：调度循环每秒都在看，一个被拖住的任务会连续几十圈都「已过点但跑不了」，
/// 不节流就变成刷屏，反而没人看。60 秒一行、行里带累计次数，够定位问题。
fn should_note_behind(noted: Option<DateTime<Local>>, now: DateTime<Local>) -> bool {
    match noted {
        None => true,
        Some(t) => (now - t).num_seconds() >= 60,
    }
}

/// 实际触发时刻 = 计划时刻 - 提前量（lead_ms）。0 就是准点。
fn trigger_at(t: &Task) -> DateTime<Local> {
    t.next_fire - ChronoDuration::milliseconds(t.lead_ms.min(LEAD_MAX_MS) as i64)
}

#[derive(Debug)]
struct Task {
    plugin: String,
    name: String,
    /// **生效的**调度表达式。空串 = 只有 handler、没有 cron，只能手动触发。
    cron: String,
    /// 插件注册时给的那条（用户改了计划也不动它，用来「恢复默认」）。
    base_cron: String,
    /// 插件建议的预算（毫秒）。生效的是 budget_ms。
    suggest_budget_ms: u64,
    /// 人改过的预算（毫秒）。None = 跟着插件注册走。
    ///
    /// 和 `lead_override` 同一个道理：注册值每次加载都会重算，而**人改的那份**必须落库，
    /// 否则插件一重载就被冲回去（第 207 轮用户报的「改了预算还是按 600 秒跑」）。
    override_budget: Option<u64>,
    /// 插件建议的提前量（毫秒）。
    suggest_lead_ms: u64,
    /// 这条任务只是建议、还没被采纳（插件更新引入的新任务名）→ 不调度、界面标「待采纳」。
    pending_adopt: bool,
    /// 用户在界面上改的调度；Some 时 `cron` 是它的副本。
    override_expr: Option<String>,
    /// 插件自己写的一行摘要（卡片上显示），set_job_summary。
    summary: Option<String>,
    /// 插件说「现在还不能跑」的原因；非空只挡**定时**触发，手动运行照旧。
    blockers: Vec<String>,
    /// 提前多少毫秒唤醒（register_cron 的 opts 或 set_job_schedule 的 lead_ms）。0 = 准点。
    lead_ms: u64,
    /// `lead_ms` 是不是**面板改的**（`set_job_schedule`），而不是插件注册时给的默认值。
    ///
    /// 为什么要分：插件热重载/重启时 `apply_saved` 会用库里的值盖掉注册值。如果注册值
    /// 也算「面板改过」，那 `register_cron(name, cron, budget, {lead_ms})` 给的提前量
    /// 会被库里那份 0 盖掉 —— 实测：任务表里 lead=0、事件 early=false。
    /// 所以只有面板改过的才写库、才在注册后盖回去。
    lead_override: bool,
    /// 注册时给的参数，派发时原样交给 handler 的 payload.params。
    params: Option<Json>,
    /// None = 手动任务，永远不自动到期。
    schedule: Option<Schedule>,
    budget_ms: u64,
    enabled: bool,
    /// 按需加载的**占位**任务：插件这次启动没加载，任务行是从库里搬来的。
    ///
    /// 它照样出现在任务表里（用户能看见、能暂停、能改计划），但不派发 —— 没有 JS 运行时，
    /// 派发只会炸。插件被唤醒/手动加载后，真正的 register_cron 会按同名替换掉它（lazy 归 false）。
    lazy: bool,
    /// 内部任务：注册了、能按名字跑（`/api/tasks/…/run` 带 params），但**不在任务页露面**。
    /// 为什么有它：插件拿一次性调用当内部实现时，不该在任务页多出一行看不懂的东西。
    hidden: bool,
    /// 注册时就声明「这条默认暂停」。内存态，不落库。
    ///
    /// 为什么需要：`register_handler` 走 reg 通道、`set_job_paused` 走 cmd 通道，
    /// 两条队列**没有顺序保证** —— 插件里「先注册再暂停」实测会被注册那一下按库里的
    /// `enabled` 覆盖回来（央视频的 daily1 就这么漏成了「启用」）。
    /// 有了它，暂停和注册是同一个动作，天然有序；插件每次加载都会重新声明，所以不用落库。
    force_paused: bool,
    /// 真正要调的 handler 名。None = 和任务名一样。
    ///
    /// 为什么需要它：一次性调用的任务名要唯一（重名加 `#2`），但 handler 名是插件给的那个。
    /// 两者混在一起时，第二条 `run_once('one')` 会变成调 `one#2` —— 没有这个 handler，
    /// 立刻失败（实测：三条调用 150ms 内全灭，任务页里干干净净，看着像「什么都没发生」）。
    handler: Option<String>,
    /// 一次性调用：由 `host.run_once` 排队后临时造出来的任务。
    ///
    /// 它**不落库**、不进任务页主表（`views()` 里带 `ephemeral: true`，前端归到折叠区），
    /// 跑完就从 `self.tasks` 里删掉 —— 「跑完自动删」。与 `lazy` 的区别：lazy 是「插件没装」，
    /// 这个是「本来就不该长期存在」。
    /// 用户删掉的时刻。None = 没删。
    ///
    /// 删掉不等于从库里抹掉：插件下次注册还会带上这条，没有墓碑的话它就会
    /// 「自己复活」—— 用户删三次复活三次。删除的任务仍在 self.tasks 里
    /// （内存结构完整），只是不调度、界面归到「已删除」。
    deleted_at: Option<i64>,
    /// 理论线自己走，抖动只加在实际那一份上 —— 否则抖动会累积成随机游走。
    base_fire: DateTime<Local>,
    next_fire: DateTime<Local>,
    consecutive_failures: u32,
    tripped: bool,
    trips: u32,
    in_flight: bool,
    /// 本次运行**开始**的时刻（派发那一刻记下）。`last_run` 是"上次跑过的时间"，
    /// 收尾时会被刷成本次完成时刻 —— 拿它算用时必然得 0.0 秒
    ///（2026-11-16 现场：日志写着「任务 直播 用时 0.0 秒」，而这一趟明明是几十秒）。
    /// 上一次**真正派发**（走到 dispatch）时的计划时刻。
    /// 和 `run_started` 的区别：这是「哪一拍被跑了」，用来对账（见 catch_swallowed_beat）。
    last_beat_fired: Option<i64>,
    /// 这一趟在跑的是不是「人点的那一次」（手动跑不动计划线，见 advance）。
    manual_in_flight: bool,
    /// 上一次派发时记下的启动毫秒（界面上「正在跑」的起点）。
    run_started: Option<i64>,
    /// 上一趟实际用了多久（毫秒）。收尾时算好，通知直接读 —— 不再回头去猜。
    last_took_ms: Option<i64>,
    /// 「计划已过点，但这一拍没能派发」累计了几次（上一拍还没跑完 / 插件还忙）。
    ///
    /// 以前这些拍是**静默**丢掉的：12 个 `@every 5s` 的任务挤 8 个 JS 名额时，
    /// 实测有 4 个只跑了 3 次（本该 5 次），日志里一条 warn 都没有 —— 用户只会看到
    /// 「有的整点任务没跑」。这两个字段负责把它说出来（按任务 60 秒节流，见 `note_behind`）。
    /// 上一次「落后」告警的时间（用来节流，别每个调度循环都刷一行）。
    behind_noted: Option<DateTime<Local>>,
    runs: u64,
    last_run: Option<i64>,
    last_error: Option<String>,
}

/// 这次到点时，中间**漏了几拍**（进程被挂起、机器休眠过）。
///
/// 为什么要单独算：调度器只认「现在到点了」，不知道中间那段时间进程没在跑。
/// 醒来时它会**补跑一次**然后按现在的节拍继续（不补一长串，否则插件会被打爆），
/// 但「少了 6 拍」这件事得说出来 —— 否则用户看到的是「日志里少了几次」，无从判断。
/// 把「生效的调度」说成人话：
///
/// `json:{"type":"expr","expr":"0 5 0,12,22 * * *","jitter":"30m"}` → `0 5 0,12,22 * * *（抖动 30m）`。
/// 日志里直接吐原始 JSON 是一屏噪音：用户要看的是「几点跑」，不是存储格式。
fn describe_schedule(expr: &str) -> String {
    let Some(rest) = expr.strip_prefix("json:") else {
        return expr.to_string();
    };
    let Ok(v) = serde_json::from_str::<Json>(rest) else {
        return expr.to_string();
    };
    let e = v.get("expr").and_then(Json::as_str).unwrap_or("");
    if e.is_empty() {
        return expr.to_string();
    }
    match v.get("jitter").and_then(Json::as_str) {
        Some(j) if !j.is_empty() => format!("{e}（抖动 {j}）"),
        _ => e.to_string(),
    }
}

fn skipped_beats(
    schedule: &crate::cron::Schedule,
    at: DateTime<Local>,
    now: DateTime<Local>,
) -> usize {
    let mut cur = at;
    let mut n = 0usize;
    while n < 1000 {
        match schedule.next_base(cur) {
            Some(next) if next <= now => {
                n += 1;
                cur = next;
            }
            _ => break,
        }
    }
    n
}

/// 按库里的行造一个「按需加载」的占位任务。
///
/// 与真注册只差两件事：`lazy = true`（没有 JS 运行时，派发不了），以及
/// **`base_cron` 来自插件建议**（`tasks.suggest_cron`）。
///
/// ⚠ 为什么 base 不能沿用 `with_opts` 给的那个：它等于库里**生效**的 cron，已经含了
/// 用户的覆盖。拿它当 base 的话 `cron == base_cron` ⇒ 面板判定「没有覆盖」：
///   · 界面不显示「恢复默认」，用户退不回去
///   · 真点「恢复默认」也只是把覆盖再抄一遍
/// 2026-11-16 实测就是这个：改计划 → 重启（mcloud 那三条是按需加载的）→ 覆盖值成了新默认。
fn lazy_placeholder(row: &LazyTask) -> Result<Task, String> {
    let budget = (row.budget_ms.max(1) as u64).clamp(1, max_budget_ms());
    // 建议值单独带过来：它是「恢复插件建议」要回到的那个数。
    // 用生效值当建议的话，点一下「恢复」只是把覆盖再抄一遍（cron 上踩过同一个坑）。
    let suggest = row
        .suggest_budget_ms
        .map(|v| (v.max(0) as u64).clamp(1, max_budget_ms()))
        .unwrap_or(0);
    let over = row
        .override_budget_ms
        .map(|v| (v.max(1) as u64).clamp(1, max_budget_ms()));
    let mut t = if row.cron.is_empty() {
        // 库里那行记得上次的预算（插件注册时声明的），占位也按它来，
        // 别回退成默认 30 秒 —— 真注册晚到之前这段是「按这个列」的形状。
        Task::manual(row.plugin.clone(), row.name.clone(), budget)
    } else {
        Task::with_opts(row.plugin.clone(), row.name.clone(), row.cron.clone(), budget, None, 0)?
    };
    t.lazy = true;
    t.base_cron = row.suggest_cron.clone().unwrap_or_default();
    t.suggest_budget_ms = suggest;
    t.override_budget = over;
    t.enabled = row.enabled;
    t.deleted_at = row.deleted_at;
    if let Some(ms) = row.next_at {
        if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
            t.next_fire = dt.with_timezone(&Local);
        }
    }
    Ok(t)
}

/// 向后兼容旧库或手改数据中的非法 cron：解析失败时转成手动任务，不再自动执行。
/// 插件、名称、预算、启用/删除状态照旧保留，`suggest_cron` 仍写入 `base_cron` 供恢复。
fn lazy_placeholder_fallback(row: &LazyTask) -> Task {
    let budget = (row.budget_ms.max(1) as u64).clamp(1, max_budget_ms());
    let mut t = Task::manual(row.plugin.clone(), row.name.clone(), budget);
    t.lazy = true;
    t.base_cron = row.suggest_cron.clone().unwrap_or_default();
    // 建议与覆盖照带：这条虽然排不了期（cron 坏了），用户仍然能在界面上改预算、看建议
    t.suggest_budget_ms = row
        .suggest_budget_ms
        .map(|v| (v.max(0) as u64).clamp(1, max_budget_ms()))
        .unwrap_or(0);
    t.override_budget = row
        .override_budget_ms
        .map(|v| (v.max(1) as u64).clamp(1, max_budget_ms()));
    t.enabled = row.enabled;
    t.deleted_at = row.deleted_at;
    t
}

impl Task {
    #[cfg(test)]
    fn new(plugin: String, name: String, cron: String, budget_ms: u64) -> Result<Self, String> {
        Self::with_opts(plugin, name, cron, budget_ms, None, 0)
    }

    fn with_opts(
        plugin: String,
        name: String,
        cron: String,
        budget_ms: u64,
        params: Option<Json>,
        lead_ms: u64,
    ) -> Result<Self, String> {
        // 任务 ID 参与 JSON 计划的哈希（抖动/随机选择）。必须和前端
        // `plugin + "/" + name` 完全一致，否则预览和实际执行对不上。
        let schedule = Schedule::parse_for(&cron, &format!("{plugin}/{name}"))?;
        let now = Local::now();
        let base = schedule
            .next_base(now)
            .unwrap_or_else(|| now + ChronoDuration::days(FALLBACK_DAYS));
        let (next, _) = apply_jitter(&schedule, base, None);
        Ok(Self {
            plugin,
            name,
            base_cron: cron.clone(),
            suggest_budget_ms: budget_ms.clamp(1, max_budget_ms()),
            override_budget: None,
            suggest_lead_ms: lead_ms,
            pending_adopt: false,
            cron,
            override_expr: None,
            summary: None,
            blockers: Vec::new(),
            lead_ms,
            lead_override: false,
            handler: None,
            hidden: false,
            force_paused: false,
            params,
            schedule: Some(schedule),
            budget_ms: budget_ms.clamp(1, max_budget_ms()),
            enabled: true,
            lazy: false,
            deleted_at: None,
            base_fire: base,
            next_fire: next,
            consecutive_failures: 0,
            tripped: false,
            trips: 0,
            in_flight: false,
            last_beat_fired: None,
            manual_in_flight: false,
            run_started: None,
            last_took_ms: None,
            behind_noted: None,
            runs: 0,
            last_run: None,
            last_error: None,
        })
    }

    /// 只注册了 handler、没注册 cron 的任务：出现在界面上、能手动执行，但不自动跑。
    fn manual(plugin: String, name: String, budget_ms: u64) -> Self {
        let far = Local::now() + ChronoDuration::days(FALLBACK_DAYS);
        Self {
            plugin,
            name,
            cron: String::new(),
            base_cron: String::new(),
            suggest_budget_ms: budget_ms,
            override_budget: None,
            suggest_lead_ms: 0,
            pending_adopt: false,
            override_expr: None,
            summary: None,
            blockers: Vec::new(),
            lead_ms: 0,
            lead_override: false,
            handler: None,
            hidden: false,
            force_paused: false,
            params: None,
            schedule: None,
            budget_ms: budget_ms.max(1),
            enabled: true,
            lazy: false,
            deleted_at: None,
            base_fire: far,
            next_fire: far,
            consecutive_failures: 0,
            tripped: false,
            trips: 0,
            in_flight: false,
            last_beat_fired: None,
            manual_in_flight: false,
            run_started: None,
            last_took_ms: None,
            behind_noted: None,
            runs: 0,
            last_run: None,
            last_error: None,
        }
    }

    /// 触发后推进状态、维护熔断、算下一次时刻。
    ///
    /// 正常推进以**原定理论时刻**为基准往后推，不以「现在」为基准 —— 否则执行耗时
    /// 会累积成漂移。只有算出来已经落在过去（积压了）才从 now 重对齐，即跳拍。
    fn advance(
        &mut self,
        cfg: &TripConfig,
        now: DateTime<Local>,
        error: Option<String>,
        manual: bool,
    ) {
        self.runs += 1;
        // 用时必须在**覆盖 last_run 之前**用派发时记下的起点算出来。
        // 以前通知里算的是 `now - last_run`，而 last_run 恰好在这行被刷成 now ⇒ 永远 0.0 秒。
        self.last_took_ms = self
            .run_started
            .take()
            .map(|started| now.timestamp_millis() - started)
            .filter(|d| *d >= 0);
        self.last_run = Some(now.timestamp_millis());
        self.last_error = error.clone();
        // 手动跑（界面「现在跑一次」）是**带外**动作：计划线一个字节都不许动。
        //
        // 2026-12-01/02 的事故就是这个：手动跑完照样走下面的「正常推进」，
        // `next_base(base_fire)` 把**还没到的那一拍**当成已跑过推掉了 ——
        // 用户点一次「现在跑一次」，下一次定时就不跑了，而且不报错、不记日志。
        // 12-02 早上 mcloud-daily 的 08:00 就是这么没的（下一拍直接成了 12-03 20:00）。
        if manual {
            // 计数与熔断照常：用户手动连跑 5 次都失败，界面上就该看到「熔断」。
            // 只有**计划线**不许动 —— 那是定时任务的东西，手动跑是带外动作。
            if error.is_some() {
                self.consecutive_failures += 1;
            } else {
                self.consecutive_failures = 0;
            }
            if error.is_some() && (self.tripped || self.consecutive_failures >= cfg.threshold) {
                self.tripped = true;
                self.trips = self.trips.saturating_add(1);
                self.consecutive_failures = 0;
            } else if error.is_none() && self.tripped {
                self.tripped = false;
                self.trips = 0;
            }
            return;
        }
        // 手动任务没有节奏可维护，也不熔断 —— 它由人触发，失败了下一次还是人决定。
        let Some(schedule) = self.schedule.clone() else {
            return;
        };
        if error.is_some() {
            self.consecutive_failures += 1;
        } else {
            self.consecutive_failures = 0;
        }
        // 「只执行一次」的计划跑完就到此为止。不特判的话，next_base 返回 None
        // 会使用 FALLBACK_DAYS 的 365 天远未来时间，等于把 once 变成周期任务。
        if schedule.one_shot_spent(now) {
            self.base_fire = now + ChronoDuration::days(ONCE_SPENT_DAYS);
            self.next_fire = self.base_fire;
            return;
        }

        // ① 半开重试成功 → 完全恢复，重新对齐正常节奏（重试不抖）
        if error.is_none() && self.tripped {
            self.tripped = false;
            self.trips = 0;
            self.realign(now);
            return;
        }

        // ② 已熔断的再失败一次就继续熔断（半开失败）；未熔断的要攒够 threshold
        if error.is_some() && (self.tripped || self.consecutive_failures >= cfg.threshold) {
            self.tripped = true;
            self.trips = self.trips.saturating_add(1);
            self.consecutive_failures = 0;
            let until = now + cooldown_for(cfg, self.trips);
            // 冷却结束即重试：理论线和实际线一起钉到冷却终点，否则冷却结束后
            // 会按老理论线算出过去的时刻。
            self.base_fire = until;
            self.next_fire = until;
            return;
        }

        // ③ 正常推进：理论线接着上一次的**理论**时刻走
        let prev_actual = self.next_fire;
        let base = schedule
            .next_base(self.base_fire)
            .unwrap_or_else(|| now + ChronoDuration::days(FALLBACK_DAYS));
        let (actual, _) = apply_jitter(&schedule, base, Some(prev_actual));
        if actual <= now {
            self.realign(now);
        } else {
            self.base_fire = base;
            self.next_fire = actual;
        }
    }

    fn realign(&mut self, now: DateTime<Local>) {
        let Some(schedule) = &self.schedule else {
            return;
        };
        let base = schedule
            .next_base(now)
            .unwrap_or_else(|| now + ChronoDuration::days(FALLBACK_DAYS));
        self.base_fire = base;
        self.next_fire = base;
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TaskView {
    pub plugin: String,
    pub name: String,
    pub cron: String,
    /// 用户改过的调度（None = 跟着插件注册的那条走）。
    pub cron_override: Option<String>,
    /// 插件注册时给的那条，用来「恢复默认」（ = 插件的建议）。
    pub cron_base: String,
    /// 插件建议的预算；和 budget_ms 不一样时可以提示「采纳建议」。
    pub suggest_budget_ms: u64,
    /// 人改过的预算（None = 跟着插件注册走）。界面据此决定「恢复插件建议」显不显示。
    pub budget_override: Option<u64>,
    /// 只有建议、还没采纳（插件更新引入的新任务名）：不调度，界面标「待采纳」。
    pub pending_adopt: bool,
    /// 插件写的一行摘要（set_job_summary）。
    pub summary: Option<String>,
    /// 插件说「还不能跑」的原因（set_job_blockers）；非空只挡定时触发。
    pub blockers: Vec<String>,
    /// 提前多少毫秒唤醒（set_job_schedule 的 lead_ms）。
    pub lead_ms: u64,
    /// 注册时给的参数（派发时原样交给 handler）。
    pub params: Option<Json>,
    /// 只有 handler、没有 cron：只能手动触发。
    pub manual: bool,
    pub budget_ms: u64,
    pub enabled: bool,
    /// 用户删过（墓碑）。界面默认不显示，带 deleted=1 才列出来。
    pub deleted: bool,
    /// 插件这次没加载，任务行是从库里搬来的（按需加载）。界面上标「待加载」。
    pub lazy: bool,
    pub next_at: i64,
    pub tripped: bool,
    pub trips: u32,
    pub in_flight: bool,
    /// 一次性调用造出来的临时任务（前端归到折叠区，不进主表）
    /// 这次运行**开始**的时刻（毫秒）；没在跑就是 None。界面拿它算「已跑 12:30」。
    pub run_started: Option<i64>,
    /// **本进程内**的触发次数（重启 / 插件重载归零）。不要拿它当「总共跑过几次」。
    pub runs: u64,
    /// 历史累计次数（runs 表聚合，重启不清零）。界面「跑过」显示的是它。
    /// 由 `/api/state` 的组装处填（调度器是单线程 actor，不在里面查库）。
    pub runs_total: u64,
    pub last_run: Option<i64>,
    pub last_error: Option<String>,
}

/// 懒加载的起步数据：库里的任务行，插件这次启动不加载。
///
/// 有了它，任务表在「插件没装进内存」时也能列出正确的计划、下次运行时间，
/// 用户照样能暂停/改计划 —— 只是不能立刻执行（没有 JS 运行时）。
#[derive(Debug, Clone)]
pub struct LazyTask {
    pub plugin: String,
    pub name: String,
    /// **生效**的调度（含用户覆盖）。占位任务照它排、界面上也显示它。
    pub cron: String,
    /// 插件注册时给的那条（`tasks.suggest_cron`）：用来判断「有没有覆盖」和「恢复默认」。
    pub suggest_cron: Option<String>,
    /// 生效预算（`tasks.budget_ms`）。
    pub budget_ms: i64,
    /// 插件注册时给的建议预算（`tasks.suggest_budget_ms`）：占位任务的 `base` 用它。
    pub suggest_budget_ms: Option<i64>,
    /// 人改过的预算（`tasks.override_budget_ms`，NULL = 跟着插件建议走）。
    pub override_budget_ms: Option<i64>,
    pub enabled: bool,
    pub next_at: Option<i64>,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PluginView {
    pub name: String,
    /// 「系列」名：名字里第一个 `-` / `_` 之前那段（`mcloud-signin` → `mcloud`）。
    ///
    /// 为什么由面板**推导**而不是让插件声明：插件就是一个 .js 文件，为了一个字符串
    /// 再加一套清单格式/API 不划算；而「按系列起名」本来就是插件作者的常态。
    /// 这条规则从旧面板（`rust-plugin-panel` 的 `plugin_group`）原样搬来。
    pub group: String,
    pub busy: bool,
    pub tasks: usize,
    /// 这个插件自己处理 `/plugins/<name>/*` 的路由（`register_web`）。
    pub has_web: bool,
    /// 侧栏入口（`host.sidebar({title, order})`）。`None` = 这个插件不要在侧栏出现。
    pub nav: Option<NavEntry>,
    /// 因为空闲被卸载了：任务还在、界面还能开，但 JS 运行时不在内存里。
    pub unloaded: bool,
    /// 启动时就没加载（「按需加载」）：下次到点前三分钟、或用户点「加载」时才装。
    pub lazy: bool,
}

/// 侧栏入口：面板左侧栏里的一格。
#[derive(Debug, Clone, serde::Serialize)]
pub struct NavEntry {
    pub title: String,
    pub order: i64,
}

/// 提前唤醒量的上限：一小时。再多就是「任务一直在跑」了。
pub const LEAD_MAX_MS: u64 = 60 * 60 * 1000;

/// 插件能改自己任务的那几样。
#[derive(Debug, Clone)]
pub enum JobOp {
    /// 暂停/启用（等价于界面上的暂停，落 `enabled`）。
    Paused(bool),
    /// 一行摘要（`None` = 清掉）。
    Summary(Option<String>),
    /// 摘要，但**目标插件还没装**时先记下来等它装好再写（见 `await_job`）。
    ///
    /// 为什么要有：面板按需加载插件，启动时 mcloud 先装、mcloud-daily 后装，
    /// 前者这时就往后者身上写摘要 —— 直接写必然失败。以前的做法是失败后打一行
    /// debug 然后**丢掉**，于是摘要要等到下一个小时级任务才补上（用户 2026-12-02
    /// 看到的就是一屏「跳过：对方插件还没加载」）。记下来，装好立刻补写，一次就够。
    SummaryAwait(String),
    /// 同上，blockers 版本。
    BlockersAwait(Vec<String>),
    /// 现在还不能跑的原因；空 = 就绪。
    Blockers(Vec<String>),
    /// 换调度（`None` = 恢复插件注册那条）并设提前唤醒量。
    Schedule {
        expr: Option<String>,
        lead_ms: Option<u64>,
    },
}

pub enum Cmd {
    Load {
        name: String,
        source: String,
        /// 这次加载要不要采纳插件的 cron 建议（安装 / 重装 = true）
        adopt: bool,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 确保插件在内存里：不在就装回来，正在装的排队等它装完。
    ///
    /// 这是「用到就装」的唯一入口：手动执行任务、插件界面的接口调用都先走它，
    /// 所以用户不再需要先去插件卡片上点「加载」。
    EnsureLoaded {
        name: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Unload {
        name: String,
    },
    /// 告诉调度器插件目录在哪（空闲卸载后要能读回来）。
    SetPluginsDir {
        dir: std::path::PathBuf,
    },
    /// 空闲卸载的一拍：看一圈谁闲着，把它的 JS 运行时收掉。
    IdleTick { reply: oneshot::Sender<usize> },
    /// 插件级「暂停 / 恢复」：不卸载，只是不再触发它的定时任务。
    /// 落库（plugins.suspended），所以重启后仍记得。
    SetSuspended {
        name: String,
        suspended: bool,
        reply: oneshot::Sender<()>,
    },
    RunNow {
        plugin: String,
        task: String,
        /// 这一次的 params 覆盖：界面「只跑这个号」靠它，
        /// 不用给每个账号各注册一条任务。None = 用任务注册时的 params。
        params: Option<Json>,
        reply: oneshot::Sender<Result<StartOutcome, String>>,
    },
    /// 插件的一次性调用：host.run_once 走这条 —— 落库（oneoff 表），
    /// 调度器捡到就起一个子进程；同一个插件串行，插件之间并行。
    /// 队列快照（界面的「临时调用」折叠区、任务行的「排队 N」）
    Pending {
        reply: oneshot::Sender<Vec<PendingView>>,
    },
    /// 开始排水（优雅更新）：停止新派发，让在途和已排队任务收尾。
    BeginDrain {
        reply: oneshot::Sender<DrainView>,
    },
    DrainStatus {
        reply: oneshot::Sender<DrainView>,
    },
    /// 取消排水：恢复接单。暂存的更新包还在，之后可以再试。
    CancelDrain {
        reply: oneshot::Sender<()>,
    },

    /// 插件 WebUI 的动态请求：交给插件注册的 handler，把它的返回值带回去。
    /// 和 RunNow 一样占用 busy：同一个 Context 不能并发派发。
    WebCall {
        plugin: String,
        handler: String,
        evt: serde_json::Value,
        budget_ms: u64,
        reply: oneshot::Sender<Result<Option<serde_json::Value>, String>>,
    },
    WebDone {
        plugin: String,
    },
    /// 排队的请求超时了（到点还没轮到）：还在队列里就回失败，派出去了就当没这条。
    WebExpire {
        plugin: String,
        id: u64,
    },
    HasWeb {
        plugin: String,
        reply: oneshot::Sender<bool>,
    },
    /// 插件在运行期改自己任务的状态（暂停/摘要/blockers/调度+提前量）。
    SetJobState {
        plugin: String,
        name: String,
        op: JobOp,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 补写「等这个插件装好」的 job 状态（见 `JobOp::SummaryAwait`）。
    FlushAwaitJob {
        plugin: String,
        reply: oneshot::Sender<usize>,
    },
    /// 子进程声明回来的注册（`panel __declare`）：按普通注册走一遍。
    Declare {
        plugin: String,
        regs: Vec<crate::hostapi::Registration>,
        adopt: bool,
        reply: oneshot::Sender<usize>,
    },
    /// 一次性子进程结束了：回写结果、推进计划线、通知。
    ChildFinished {
        run_id: i64,
        exit_code: Option<i32>,
        /// 撞上预算被杀了。
        killed: bool,
    },
    /// 改一条任务的调度。`expr = None` 表示恢复插件注册的那条。
    SetSchedule {
        plugin: String,
        name: String,
        expr: Option<String>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 改一条任务的**单次预算**。None = 恢复成插件注册时给的那个。
    SetBudget {
        plugin: String,
        name: String,
        budget: Option<u64>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 各 runtime 的 JS 堆占用。回 (字节合计, 取到的个数, 插件总数)。
    Memory {
        wait_ms: u64,
        reply: oneshot::Sender<(u64, usize, usize)>,
    },
    /// 停这个插件**当前在途的那一次** invocation。纯 Rust 置位，不碰 JS 锁。
    Stop {
        plugin: String,
        /// `Ok(true)` = 真停掉了一条在跑的；`Ok(false)` = 本来就没在跑（不是错误）。
        reply: oneshot::Sender<Result<bool, String>>,
    },
    SetEnabled {
        plugin: String,
        task: String,
        enabled: bool,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 启动时按需加载：把没加载的插件的任务行塞进任务表。
    SeedLazy {
        tasks: Vec<LazyTask>,
        /// 连任务行都没有的插件（只有 handler）：也要列在界面里，否则会「凭空消失」
        names: Vec<String>,
        reply: oneshot::Sender<usize>,
    },
    /// 用户删任务：打墓碑，不抹库。
    DeleteTask {
        plugin: String,
        task: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 用户恢复删掉的任务：清墓碑 + 重算下一拍。
    RestoreTask {
        plugin: String,
        task: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Tasks {
        reply: oneshot::Sender<Vec<TaskView>>,
    },
    Plugins {
        reply: oneshot::Sender<Vec<PluginView>>,
    },
    Finished {
        plugin: String,
        task: String,
        run_id: i64,
        error: Option<String>,
    },
    Loaded {
        name: String,
        result: Result<Arc<Plugin>, String>,
        /// 这次加载用的源码：成功时要记下来，供以后回滚。
        source: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 清掉一条任务的熔断状态（`tripped` / `trips` / 连续失败计数）。
    ///
    /// 熔断的语义是「指数退避冷却」：失败一次冷却翻倍（30s → 60s → … → 10min 封顶），
    /// 冷却结束就半开重试。问题是没有出口 —— 人把原因修好了（重新登录之类），
    /// 也只能等下一次冷却到期；`trips` 还会一直累着，越等越久。
    /// 通知里写着「检查完可以手动恢复」，那就得真的能恢复。
    ResetTrip {
        plugin: String,
        name: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// 问「这个插件最后一次成功加载用的是哪段源码」。
    SourceOf {
        name: String,
        reply: oneshot::Sender<Option<String>>,
    },
}

#[derive(Clone)]
pub struct Scheduler {
    tx: mpsc::UnboundedSender<Cmd>,
}

impl Scheduler {
    pub async fn call<T>(
        &self,
        make: impl FnOnce(oneshot::Sender<T>) -> Cmd,
    ) -> Result<T, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(make(tx))
            .map_err(|_| "调度器已退出".to_string())?;
        rx.await.map_err(|_| "调度器丢了回复".to_string())
    }

    pub async fn tasks(&self) -> Result<Vec<TaskView>, String> {
        self.call(|reply| Cmd::Tasks { reply }).await
    }

    pub async fn plugins(&self) -> Result<Vec<PluginView>, String> {
        self.call(|reply| Cmd::Plugins { reply }).await
    }

    /// 暂停 / 恢复一个插件的定时任务（不碰它的加载状态）。
    pub async fn set_suspended(&self, name: &str, suspended: bool) -> Result<(), String> {
        let name = name.to_string();
        self.call(|reply| Cmd::SetSuspended {
            name,
            suspended,
            reply,
        })
        .await
    }

    /// 告诉调度器插件目录（空闲卸载后要从这里把源码读回来）。
    pub fn set_plugins_dir(&self, dir: std::path::PathBuf) {
        let _ = self.tx.send(Cmd::SetPluginsDir { dir });
    }

    /// 跑一拍空闲检查，返回这一拍卸掉几个（后台每 30s 调一次）。
    #[allow(dead_code)] // 暂留：review A3（cron/空闲卸载那条线还没接上）
    pub async fn idle_tick(&self) -> usize {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::IdleTick { reply: tx }).is_err() {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// 安装 / 重装：这次加载要**采纳**插件给的 cron 建议。
    ///
    /// 和普通 load 的区别只有一个：adopt_mode 置上。注册消息和 Loaded 走同一个
    /// 串行通道，注册一定先到，所以采纳一定生效；Loaded（成功或失败）会把它清掉。
    /// 把「子进程声明回来的注册」交给调度器（见 `panel __declare`）。
    ///
    /// 为什么需要：面板不再把插件加载进自己的进程，注册声明只能由子进程吐出来。
    pub async fn declare(
        &self,
        plugin: &str,
        regs: Vec<crate::hostapi::Registration>,
        adopt: bool,
    ) -> Result<usize, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::Declare {
                plugin: plugin.to_string(),
                regs,
                adopt,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    pub async fn load_adopt(&self, name: &str, source: String, adopt: bool) -> Result<(), String> {
        let name = name.to_string();
        self.call(|reply| Cmd::Load {
            name,
            source,
            adopt,
            reply,
        })
        .await?
    }

    pub async fn load(&self, name: &str, source: String) -> Result<(), String> {
        self.load_adopt(name, source, false).await
    }

    /// 确保插件在内存里（不在就装回来）。「用到就装」的入口。
    ///
    /// 手动执行任务、插件界面的接口调用都先走它 —— 用户不该为了点一下界面
    /// 先去插件卡片上按「加载」。
    pub async fn ensure_loaded(&self, name: &str) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::EnsureLoaded {
                name: name.to_string(),
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?
    }

    /// 清掉一条任务的熔断状态，并把下一拍对齐到现在（立刻可以再跑）。
    pub async fn reset_trip(&self, plugin: &str, task: &str) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::ResetTrip {
            plugin,
            name: task,
            reply,
        })
        .await?
    }

    /// 这个插件最后一次**成功**加载用的源码（没加载过就是 None）。
    ///
    /// 重载失败时拿它把上一个能跑的版本装回去 —— 磁盘上的文件可能被改坏了。
    pub async fn last_good_source(&self, name: &str) -> Option<String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::SourceOf {
                name: name.to_string(),
                reply: tx,
            })
            .ok()?;
        rx.await.ok().flatten()
    }

    /// 插件 WebUI 的动态调用：把请求交给插件注册的 handler，返回它的返回值。
    /// 走调度器是为了和 cron 派发共用同一把 busy 锁 —— 同一个 Context 不能并发。
    pub async fn web_call(
        &self,
        plugin: &str,
        handler: &str,
        evt: serde_json::Value,
        budget_ms: u64,
    ) -> Result<Option<serde_json::Value>, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::WebCall {
                plugin: plugin.to_string(),
                handler: handler.to_string(),
                evt,
                budget_ms,
                reply: tx,
            })
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())?
    }

    /// 量一次 JS 堆占用：\`(字节合计, 取到的个数, 插件总数)\`。
    ///
    /// 取不到的（插件正忙，runtime 锁被 idle() 拿着）不计入合计，个数也单独回 ——
    /// 界面上要能说「7 个里量到 5 个」，而不是把 5 个的和当成全部。
    pub async fn memory(&self, wait: std::time::Duration) -> (u64, usize, usize) {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Cmd::Memory {
                wait_ms: wait.as_millis().max(1) as u64,
                reply: tx,
            })
            .is_err()
        {
            return (0, 0, 0);
        }
        rx.await.unwrap_or((0, 0, 0))
    }

    /// 这个插件是否自己处理 `/plugins/<name>/*` 的路由。
    pub async fn plugin_has_web(&self, plugin: &str) -> bool {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Cmd::HasWeb {
                plugin: plugin.to_string(),
                reply: tx,
            })
            .is_err()
        {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    /// 手动跑一次。执行位被占就**排队**（返回 `Queued { position }`），不再 409。
    /// 手动跑一次。`params` 是这一次的覆盖（界面「只跑这个号」靠它）：
    /// 同一个 handler 换参数跑，不必给每个账号各注册一条任务。`None` = 用任务注册时的 params。
    pub async fn run_now(
        &self,
        plugin: &str,
        task: &str,
        params: Option<Json>,
    ) -> Result<StartOutcome, String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::RunNow {
            plugin,
            task,
            params,
            reply,
        })
        .await?
    }

    /// 现在有哪些运行在排队（界面用）。
    pub async fn pending(&self) -> Result<Vec<PendingView>, String> {
        self.call(|reply| Cmd::Pending { reply }).await
    }

    /// 开始优雅更新排水。返回当前还在忙/加载/排队的东西。
    pub async fn begin_drain(&self) -> Result<DrainView, String> {
        self.call(|reply| Cmd::BeginDrain { reply }).await
    }

    pub async fn drain_status(&self) -> Result<DrainView, String> {
        self.call(|reply| Cmd::DrainStatus { reply }).await
    }

    pub async fn cancel_drain(&self) -> Result<(), String> {
        self.call(|reply| Cmd::CancelDrain { reply }).await
    }

    pub async fn stop(&self, plugin: &str) -> Result<bool, String> {
        let plugin = plugin.to_string();
        self.call(|reply| Cmd::Stop { plugin, reply }).await?
    }

    pub async fn set_enabled(&self, plugin: &str, task: &str, enabled: bool) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::SetEnabled {
            plugin,
            task,
            enabled,
            reply,
        })
        .await?
    }


    /// 启动时按需加载：把「这次没加载」的插件的任务行交给调度器。
    ///
    /// 返回塞进去多少条。插件本体不加载，等下次到点前三分钟或用户点「加载」。
    pub async fn seed_lazy(&self, tasks: Vec<LazyTask>, names: Vec<String>) -> usize {
        let (tx, rx) = oneshot::channel();
        if self
            .tx
            .send(Cmd::SeedLazy {
                tasks,
                names,
                reply: tx,
            })
            .is_err()
        {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// 删掉一条任务（打墓碑，不抹库）。见 Task::deleted_at。
    pub async fn delete_task(&self, plugin: &str, task: &str) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::DeleteTask {
            plugin,
            task,
            reply,
        })
        .await?
    }

    /// 恢复一条删掉的任务。
    pub async fn restore_task(&self, plugin: &str, task: &str) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::RestoreTask {
            plugin,
            task,
            reply,
        })
        .await?
    }

    /// 插件在运行期改自己任务的状态（暂停/摘要/blockers/调度+提前量）。
    pub async fn set_job_state(&self, plugin: &str, name: &str, op: JobOp) -> Result<(), String> {
        let (plugin, name) = (plugin.to_string(), name.to_string());
        self.call(|reply| Cmd::SetJobState {
            plugin,
            name,
            op,
            reply,
        })
        .await?
    }
    /// 改一条任务的调度。`expr = None` 恢复插件注册的那条。
    ///
    /// 只换表达式：`runs` / 熔断计数 / 暂停状态全部保留。
    pub async fn set_schedule(
        &self,
        plugin: &str,
        task: &str,
        expr: Option<String>,
    ) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::SetSchedule {
            plugin,
            name: task,
            expr,
            reply,
        })
        .await?
    }

    /// 改一条任务的单次预算（None = 恢复插件注册的建议）。
    ///
    /// 为什么要有（第 207 轮）：用户改了插件配置里的预算，任务仍按旧值跑 ——
    /// tasks.budget_ms 只由「插件注册」和「采纳建议」写，面板没有入口，
    /// 而插件注册要等它重新加载。这条入口让人改的那份**落库**，
    /// 插件重载、面板重启都不回退（和「改计划」同一个口径）。
    pub async fn set_budget(
        &self,
        plugin: &str,
        task: &str,
        budget: Option<u64>,
    ) -> Result<(), String> {
        let (plugin, task) = (plugin.to_string(), task.to_string());
        self.call(|reply| Cmd::SetBudget {
            plugin,
            name: task,
            budget,
            reply,
        })
        .await?
    }

    pub fn unload(&self, name: &str) {
        let _ = self.tx.send(Cmd::Unload {
            name: name.to_string(),
        });
    }
}

/// 空闲卸载的判定。**纯函数**，因为这里错了的代价很大：
/// 卸掉一个马上要跑定时任务的插件 = 那次任务直接漏跑。
///
/// 规则：
///   · idle_secs <= 0 → 关掉（默认就是关的）
///   · 忙（有在途 invocation）→ 不卸
///   · 距上次活动不到 idle_secs → 不卸
///   · 有任何任务在 wake_window 内要到点 → 不卸（留给下一轮）
pub fn should_idle_unload(
    now: i64,
    last_active: i64,
    idle_secs: i64,
    busy: bool,
    next_due: Option<i64>,
    wake_window_ms: i64,
) -> bool {
    if idle_secs <= 0 || busy {
        return false;
    }
    if now.saturating_sub(last_active) < idle_secs.saturating_mul(1000) {
        return false;
    }
    if let Some(due) = next_due {
        if due <= now.saturating_add(wake_window_ms) {
            return false;
        }
    }
    true
}

/// 提前唤醒窗口：任务在这个窗口内要到点，就把已卸载的插件先装回来。
///
/// ⚠ **这只是延迟优化，不是「能不能跑」的前提**（用户 2026-11-17 的原话：
/// 「到点执行插件脚本和插件有没有唤醒有毛关系啊，到点了运行插件就行；旧面板的提前唤醒
/// 是为了抢兑这种时间敏感的活准备的」）。
///
/// 装回来要读文件 + 跑顶层代码，通常几十到几百毫秒；`@every 1s` 这种卡秒的任务如果等到
/// 触发那一刻才装，就慢了一拍。抢兑类任务另有一个按任务配置的 `lead_ms`（也是提前量）。
/// 窗口错过/醒晚了不影响跑：`fire_due` 到点发现插件不在就 `request_load`，装完由
/// `run_overdue_of` 立刻把这一拍派发出去。
pub const IDLE_WAKE_WINDOW_MS: i64 = 180_000;

/// 空闲多久卸载 JS 运行时（默认 30 分钟；配置写 0 就是永不卸载）。
pub const IDLE_UNLOAD_DEFAULT_SECS: i64 = 1800;

/// 按需加载的插件「补跑」窗口：库里记着的那一拍**已经过去**，但只要没过这么久，
/// 装回来后照样补跑一次（而不是顺延到下一拍）。
///
/// 为什么要有补跑（用户 2026-11-17 报「8 点没跑」）：唤醒是「到点前 3 分钟」，
/// 进程被冻结、机器休眠、或者唤醒那一步卡住时，醒来时那一拍已经过期。
///
/// 注意这**不是**「省内存 vs 跑任务」的取舍 —— 旧面板闲时 JS 内存也是 0（运行时照卸），
/// 到点照样跑。省内存和跑任务本来就不冲突：丢拍是这条唤醒路径的实现缺陷，不是它的代价。
/// 所以补跑是修 bug，不是让步。签到类任务晚几小时无害，丢一整天才是真损失。
///
/// 上限存在的理由只有一个：别让一个几周没装过的插件在被人打开界面时突然跑起来。
pub const CATCH_UP_MAX_MS: i64 = 7 * 24 * 3_600_000;

/// 「正在装」这件事卡了多久就不再等：装载任务没有超时保护（插件顶层 await 可能永不返回），
/// 卡住时 waking 里的名字永远不删，这个插件从此再也不会被唤醒 —— 静默丢拍。
/// 到点过去这么久还卡着，就当它没在装，重来一次（两条 Loaded 都到的话，后到的替换先到的）。
pub const STUCK_WAKE_MS: i64 = 5 * 60_000;


/// 把库里记着的那一拍（`next_at`）放回任务上。
///
/// 为什么需要它：`set_schedule()` 是「换调度」用的，它的语义是**按现在重算下一拍**；
/// 而「加载插件时恢复用户改过的调度」不是换调度 —— 那一拍可能就在几分钟后（甚至已经过了
/// 一两分钟，正等着补跑）。用 `set_schedule` 重算，等于把这一拍吞掉：
///
///   12:05 那一拍抖到 12:18 → 12:15 被唤醒 → 加载时恢复 override → 重算「下一拍」
///   = 22:05 ⇒ **12:18 这一拍静默消失**，既不跑也不记。用户看到的就是「今天没触发」。
///
/// 已经在熔断/冷却里、或者太久远（超补跑窗口）的就不动它（`catch_up_at` 把关）。
fn restore_saved_beat(t: &mut Task, saved_ms: Option<i64>, now_ms: i64) {
    let Some(ms) = saved_ms else { return };
    let Some(ms) = catch_up_at(ms, now_ms) else { return };
    if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
        let at = dt.with_timezone(&Local);
        t.base_fire = at;
        t.next_fire = at;
    }
}

/// 库里记着的那一拍，注册时还要不要照原样恢复成 next_fire。
///
/// - 未来的：恢复（老代码就只认这种情况）。
/// - **已经过去的、但还在补跑窗口里：也恢复** —— 让 fire_due 把它当「到点了」跑一次。
/// - 太久远/离谱（手改库、时区搬家）：不恢复，交给正常排期，别半夜补跑一堆。
pub fn catch_up_at(saved_ms: i64, now_ms: i64) -> Option<i64> {
    if saved_ms - now_ms > CATCH_UP_MAX_MS {
        return None;
    }
    if now_ms - saved_ms > CATCH_UP_MAX_MS {
        return None;
    }
    Some(saved_ms)
}

/// 一个插件同时只有一个 JS 执行位（`Loaded::busy`）。忙的时候来的 HTTP 请求先**排队**：
/// 插件界面里两个请求挨着发（`Promise.all`）是极常见的写法，直接 502 会让人以为
/// 「有任务在跑」—— 其实是自己撞自己（pitfalls 89）。
const WEB_QUEUE_MS: u64 = 8_000;
/// 排队上限：超过就不排了，直接失败。队列是给「并发两三个」用的，不是无限缓冲。
const WEB_QUEUE_MAX: usize = 16;

/// 排队等执行位的一次 web 调用。
struct QueuedWeb {
    /// 排队编号：超时定时器回来时按它找，找到了才回失败（可能已经被派出去了）。
    id: u64,
    handler: String,
    evt: serde_json::Value,
    budget_ms: u64,
    reply: oneshot::Sender<Result<Option<serde_json::Value>, String>>,
    /// 到点还没轮到就失败（`WEB_QUEUE_MS`）。
    deadline: std::time::Instant,
}

struct Loaded {
    plugin: Arc<Plugin>,
    /// 同一 Context 同时只允许一个在途 invocation。
    busy: bool,
    /// 这份插件是**哪段源码**加载起来的（最后一次成功的那份）。
    ///
    /// 为什么留一份：磁盘上的文件可能被编辑器改坏，此时「重载」会把能跑的插件卸掉、
    /// 新的又装不回来 —— 插件直接消失。有了这份就能把上一个能跑的版本装回去。
    /// 代价是每插件多存一份源码（几 KB）。
    source: String,
    /// 最后一次「有事发生」的时刻（ms）：加载、跑任务、被 web 调用。
    /// 空闲卸载只看它 —— 用运行记录去猜太贵，也不准。
    last_active: i64,
}

/// 排队中的一次运行。
///
/// 为什么要有队列：一个插件只有一个执行位（一个 `AsyncContext`，不能重入）。以前第二个请求
/// 直接被拒（409「还有任务在跑，本次跳过」），用户点了没反应；现在**默认排队**，执行位空出来
/// 就接着跑。定时到点那条本来就是这样等的（留在 due 里），这里把「手动执行」和「插件自己
/// spawn 的一次性调用」也接进同一条队。
/// `host.run_once` 的请求入队：写一行，主进程下一秒捡起来起进程。
pub async fn push_oneoff(
    db: &Db,
    plugin: &str,
    handler: &str,
    params: Option<&Json>,
    budget_ms: u64,
    at: Option<i64>,
) -> Result<i64, String> {
    let (p, h) = (plugin.to_string(), handler.to_string());
    let params = params.map(|v| v.to_string());
    let now = Local::now().timestamp_millis();
    db.call(move |c| {
        c.execute(
            "INSERT INTO oneoff(plugin,handler,params,budget_ms,at,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
            rusqlite::params![p, h, params, budget_ms as i64, at, now],
        )
        .map_err(|e| format!("写一次性调用请求失败: {e}"))?;
        Ok(c.last_insert_rowid())
    })
    .await
}

/// 捡一条到点的请求并**立刻认领**（同一行不会被两个 tick 各起一个进程）。
/// 捡一条待跑的一次性调用。
///
/// `busy` 里的插件**跳过**（同插件串行，见 plugin_busy）：它们留在队列里，下一拍再捡。
async fn take_oneoff_excluding(
    db: &Db,
    busy: &[String],
) -> Result<Option<(i64, String, String, Option<Json>, u64)>, String> {
    let busy = busy.to_vec();
    let now = Local::now().timestamp_millis();
    db.call(move |c| {
        // 取一小批候选再在 Rust 里过滤：忙的插件可能排在最前面，SQL 里拼 NOT IN 反而难读。
        let mut row: Option<(i64, String, String, Option<String>, i64)> = None;
        {
            let mut st = c
                .prepare("SELECT id,plugin,handler,params,budget_ms FROM oneoff WHERE picked_at IS NULL AND (at IS NULL OR at <= ?1) ORDER BY id LIMIT 32")
                .map_err(|e| e.to_string())?;
            let mut rows = st.query([now]).map_err(|e| e.to_string())?;
            while let Some(r) = rows.next().map_err(|e| e.to_string())? {
                let plugin: String = r.get(1).map_err(|e| e.to_string())?;
                if busy.iter().any(|b| b == &plugin) {
                    continue;
                }
                row = Some((
                    r.get(0).map_err(|e| e.to_string())?,
                    plugin,
                    r.get(2).map_err(|e| e.to_string())?,
                    r.get(3).map_err(|e| e.to_string())?,
                    r.get(4).map_err(|e| e.to_string())?,
                ));
                break;
            }
        }
        let Some((id, plugin, handler, params, budget)) = row else {
            return Ok(None);
        };
        // 认领：条件里再带一次 picked_at IS NULL，两个人抢同一行只有一个成功
        let n = c
            .execute("UPDATE oneoff SET picked_at=?1 WHERE id=?2 AND picked_at IS NULL", rusqlite::params![now, id])
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(None);
        }
        let params = params.and_then(|t| serde_json::from_str::<Json>(&t).ok());
        Ok(Some((id, plugin, handler, params, budget.max(1) as u64)))
    })
    .await
}
/// 一个正在跑的一次性子进程（见 src/childrun.rs）。
#[derive(Debug, Clone)]
struct ChildRun {
    plugin: String,
    task: String,
    /// Node runner 的回调令牌（LLRT 那条是 None，它直接在进程内实现 host）。
    token: Option<String>,
    /// 要调的 handler（一次性调用的任务名带 #N，handler 是插件给的那个名字）。
    handler: String,
    started: i64,
}struct PendingRun {
    plugin: String,
    /// 任务名，或一次性调用的名字（由插件给，重名加序号）。
    name: String,
    params: Option<Json>,
    source: RunSource,
    /// 什么时候才允许开始（毫秒时间戳）：`run_once` 的 `at`，缺省 = 入队那一刻。
    ready_at: i64,
    enqueued_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunSource {
    /// 界面上点「执行」
    Manual,

}

impl RunSource {
    fn as_str(self) -> &'static str {
        match self {
            RunSource::Manual => "manual",
        }
    }
}

/// 队列里的条目（给界面看：谁在等、等多久、第几位）。
#[derive(Debug, Clone, Serialize)]
pub struct PendingView {
    pub plugin: String,
    pub name: String,
    pub source: String,
    /// 1 = 下一个跑
    pub position: usize,
    pub waited_ms: i64,
    pub ready_at: i64,
}

/// 优雅更新时的排水快照。已经开始的全部收尾，已经排队的也跑完；
/// 新的派发在 draining 期间一律拒绝。
#[derive(Debug, Clone, serde::Serialize)]
pub struct DrainView {
    pub active_tasks: Vec<String>,
    pub loading_plugins: Vec<String>,
    pub queued_runs: usize,
}

impl DrainView {
    pub fn idle(&self) -> bool {
        self.active_tasks.is_empty()
            && self.loading_plugins.is_empty()
            && self.queued_runs == 0
    }
}

/// 手动执行 / 一次性调用的结果：马上开跑，还是排到第几位。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum StartOutcome {
    Started { run_id: i64 },
    Queued { position: usize },
}

struct Inner {
    /// 数据目录：插件自己的配置在 <data_dir>/plugin-data/<name>/config.json。
    data_dir: std::path::PathBuf,
    /// 声明了自带路由的插件名（`register_web`）。注册发生在**加载期**，
    /// 那时插件还没进 `plugins` 表，所以单独记一份。
    /// 被「暂停」的插件：定时任务一律不触发，但插件照样在、界面照样能开。
    /// 与 plugins / tasks 无关 —— 暂停是调度层的事，不动任务自己的 enabled。
    suspended: std::collections::HashSet<String>,
    web: std::collections::HashSet<String>,
    /// 侧栏入口：插件名 → 入口
    sidebar: std::collections::HashMap<String, NavEntry>,
    /// 优雅更新排水中：到点任务不派发，手动/一次性/界面调用不再接收。
    draining: bool,
    /// 等执行位的 web 调用（插件名 → 队列）
    web_q: std::collections::HashMap<String, std::collections::VecDeque<QueuedWeb>>,
    /// 排队编号（单调递增，只用来认领超时）
    next_qid: u64,
    /// 排队等执行位的**运行**（插件名 → 队列）。手动执行、插件的一次性调用都进这里。
    pending: HashMap<String, std::collections::VecDeque<PendingRun>>,
    /// 一次性调用的名字序号（只增不减）。
    ///
    /// 为什么要单调：临时任务跑完就删，名字也就空出来了 —— 每次都从 `#2` 起的话，
    /// 三条调用的运行记录全叫 `cmd#2`，界面上根本分不清哪次是哪次。
    /// 库里记着的任务状态（暂停/摘要/blockers/提前量/调度覆盖）。
    ///
    /// 启动时读一次，**注册任务时同步套用**：插件重新注册、面板重启都不会把
    /// 用户（或插件自己）写下的状态冲掉。注册发生在 actor 循环里（同步），
    /// 那里没法 await DB，所以只能提前备好。
    saved: HashMap<(String, String), SavedTask>,
    db: Db,
    log: LogHub,
    cfg: TripConfig,
    plugins: HashMap<String, Loaded>,
    /// 因为**空闲**被卸载的插件：名字 → 卸载时刻。
    /// 与「接口坏了的卸载」不同：这里的任务、侧栏、web 路由都留着，随时能装回来。
    unloaded: HashMap<String, i64>,
    /// 启动时**没加载**的插件（「按需加载」）。它们也在 unloaded 里，
    /// 这里单独记一份是为了让界面能区分「闲下来被卸了」和「一开始就没装」。
    lazy: std::collections::HashSet<String>,
    /// 插件目录：空闲卸载后要能从磁盘把源码读回来。
    plugins_dir: Option<std::path::PathBuf>,
    /// 正在异步唤醒的插件（避免同一拍发两次 load）。
    waking: std::collections::HashSet<String>,
    /// 「下一拍对不上账」这条 warn 上次是什么时候说的（每个任务每小时最多一次）。
    /// 2026-12-01 的事故里，10:30 那一拍没跑而日志里一个字都没有 —— 见 audit_beats。
    beat_audit: std::collections::HashMap<(String, String), i64>,
    /// 目标插件还没装时挂起的 job 状态写入（装上就补写，见 JobOp::SummaryAwait）。
    await_job: Vec<(String, String, JobOp)>,
    /// 正在跑的**一次性子进程**：run_id → 记账信息。
    ///
    /// 「一条任务 = 一个进程」的记账处：调度器不再借插件的 busy 判断能不能派发，
    /// 只看这里还有几个在跑（上限 `run.max_concurrent`）。
    children: HashMap<i64, ChildRun>,
    /// 「到点了但插件还没装回来」的那一拍（任务键 → 该拍的触发时刻）。
    ///
    /// 按需加载的插件醒来时那一拍往往已经过去，注册时恢复 `next_at` 依赖
    /// 库里那份快照，遇到「注册比 Loaded 先到 / 后到」两种顺序会走出不同结果 —— 实测
    /// 同样的场景一次补跑成功、一次被吃掉。所以单独记一份：只要这一拍是「该跑没跑」，
    /// 装回来后**一定**把它排回队首，不再靠快照猜。
    missed: std::collections::HashMap<(String, String), i64>,
    /// 等某个插件装完的调用方：ensure_loaded 的 reply，
    /// Loaded（成功或失败）时一起放行 —— 两条通道，谁先到都得有个交代。
    waiters: std::collections::HashMap<String, Vec<oneshot::Sender<Result<(), String>>>>,
    /// 本次 load 是「安装 / 重装」吗：是的话插件给的 cron 建议会被采纳。
    /// Loaded（无论成败）后就清掉，避免之后动态 register_cron 也去采纳。
    adopt_mode: std::collections::HashSet<String>,
    tasks: Vec<Task>,
    tx: mpsc::UnboundedSender<Cmd>,
    reg: mpsc::UnboundedSender<Registration>,
    /// 面板级配置的热快照。取一次只 clone 一个 `Arc`，所以既能扛住热路径，
    /// 又能在界面保存配置后立刻生效（见 src/config_store.rs）。
    config: std::sync::Arc<crate::config_store::ConfigStore>,
    /// 任务状态的**串行**写通道。
    ///
    /// 为什么不是每次 `tokio::spawn` 一个写：两次注册挨着发生（handler 先、cron 后，
    /// 最常见的写法）时，两个写任务谁先落库是不确定的 —— 实测库里留下了
    /// 「cron 空、budget=默认值」的**旧版本**那一行，重启后 `enabled=true` 会把用户
    /// 暂停过的任务重新打开。串行通道保证「谁先调用谁先落库」。
    persist: mpsc::UnboundedSender<PersistJob>,
}

/// 一次任务状态落库（按发出顺序串行执行）。
struct PersistJob {
    plugin: String,
    name: String,
    cron: String,
    budget: i64,
    enabled: bool,
    next: i64,
    ov: Option<String>,
    summary: Option<String>,
    blockers: String,
    lead: Option<i64>,
    /// NULL = 没删；有值 = 删除时刻（毫秒）。
    deleted_at: Option<i64>,
    /// 插件最近一次的建议：重载/重启靠它判断「建议变没变」。
    suggest_cron: String,
    suggest_budget_ms: i64,
    suggest_lead_ms: i64,
    pending_adopt: bool,
    /// 人改过的预算（NULL = 跟着插件注册走）。
    override_budget: Option<i64>,
}

/// 起调度器。`config` 是所有插件共享的只读配置（`host.config()`）。
pub fn start(
    db: Db,
    log: LogHub,
    config: std::sync::Arc<crate::config_store::ConfigStore>,
    data_dir: std::path::PathBuf,
) -> (Scheduler, tokio::task::JoinHandle<()>) {
    let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
    let (reg_tx, mut reg_rx) = mpsc::unbounded_channel::<Registration>();
    let (persist_tx, mut persist_rx) = mpsc::unbounded_channel::<PersistJob>();
    let mut inner = Inner {
        data_dir,
        web: std::collections::HashSet::new(),
        suspended: std::collections::HashSet::new(),
        sidebar: std::collections::HashMap::new(),
        draining: false,
        web_q: std::collections::HashMap::new(),
        next_qid: 0,
        pending: HashMap::new(),
        saved: HashMap::new(),
        db,
        log,
        cfg: TripConfig::default(),
        plugins: HashMap::new(),
        unloaded: HashMap::new(),
        lazy: std::collections::HashSet::new(),
        plugins_dir: None,
        waking: std::collections::HashSet::new(),
        beat_audit: std::collections::HashMap::new(),
        await_job: Vec::new(),
        children: HashMap::new(),
        missed: std::collections::HashMap::new(),
        waiters: std::collections::HashMap::new(),
        adopt_mode: std::collections::HashSet::new(),
        tasks: Vec::new(),
        tx: tx.clone(),
        reg: reg_tx.clone(),
        config,
        persist: persist_tx,
    };
    // 调度心跳：**每秒**看一眼有没有到点的拍。
    //
    // 以前是 30 秒（空闲卸载用它），到点精度最多差 30 秒；现在这一拍只做纯计算
    // （比对 next_fire），没有 IO，1 秒一次的空转代价可以忽略，换来的是准点。
    {
        let itx = tx.clone();
        tokio::spawn(async move {
            let mut iv = tokio::time::interval(std::time::Duration::from_secs(1));
            loop {
                iv.tick().await;
                let (t, _r) = oneshot::channel();
                if itx.send(Cmd::IdleTick { reply: t }).is_err() {
                    break;
                }
            }
        });
    }

    // 串行落库：一条一条来，顺序就是调用顺序（见 `Inner::persist` 的注释）。
    let pdb = inner.db.clone();
    tokio::spawn(async move {
        while let Some(j) = persist_rx.recv().await {
            let _ = pdb
                .call(move |c| {
                    c.execute(
                        "INSERT INTO tasks(plugin,name,cron,budget_ms,enabled,next_at,override_expr,summary,blockers,lead_ms,deleted_at,
                                           suggest_cron,suggest_budget_ms,suggest_lead_ms,pending_adopt,override_budget_ms)
                         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
                         ON CONFLICT(plugin,name) DO UPDATE SET
                           cron=excluded.cron, budget_ms=excluded.budget_ms,
                           enabled=excluded.enabled, next_at=excluded.next_at,
                           override_expr=excluded.override_expr, summary=excluded.summary,
                           blockers=excluded.blockers, lead_ms=excluded.lead_ms,
                           deleted_at=excluded.deleted_at,
                           suggest_cron=excluded.suggest_cron,
                           suggest_budget_ms=excluded.suggest_budget_ms,
                           suggest_lead_ms=excluded.suggest_lead_ms,
                           pending_adopt=excluded.pending_adopt,
                           override_budget_ms=excluded.override_budget_ms",
                        rusqlite::params![
                            j.plugin, j.name, j.cron, j.budget, j.enabled, j.next, j.ov,
                            j.summary, j.blockers, j.lead, j.deleted_at,
                            j.suggest_cron, j.suggest_budget_ms, j.suggest_lead_ms,
                            j.pending_adopt as i64, j.override_budget
                        ],
                    )
                    .map(|_| ())
                    .map_err(|e| e.to_string())
                })
                .await;
        }
    });
    let handle = tokio::spawn(async move {
        // 先把用户改过的调度读进内存：注册发生在 actor 循环里（同步），
        // 那里没法 await DB，所以只能提前备好。
        inner.saved = load_saved(&inner.db).await;
        // 上一圈看到的「现在」：用来发现系统时钟往回跳（见 clock_went_back）。
        let mut last_now = Local::now();
        // 到点时刻是**绝对**的，而且只缩不涨（修）。
        //
        // 原来每圈都新建一个定时器（sleep(sleep_hint(now))）：只要 30 秒里来一批命令
        // （空闲卸载的 ticker 就是每 30 秒一次），定时器就被重置；而「没有已加载任务」时
        // sleep_hint 恒为 60 秒 —— 于是 fire_due 永远等不到。实测 90 秒一次没跑，
        // 连带「按需加载的插件到点前自动装回来」整条路成了摆设。
        let mut deadline = tokio::time::Instant::now();
        loop {
            let loop_start = std::time::Instant::now();
            let now = Local::now();
            if clock_went_back(last_now, now) {
                inner.on_clock_rolled_back(last_now, now);
            }
            last_now = now;
            let cand = tokio::time::Instant::now() + inner.sleep_hint(now);
            if cand < deadline {
                deadline = cand;
            }
            let mut fired = false;
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(cmd) => inner.handle(cmd).await,
                    None => break,
                },
                reg = reg_rx.recv() => match reg {
                    Some(r) => inner.register(r),
                    None => break,
                },
                _ = tokio::time::sleep_until(deadline) => {
                    inner.fire_due(Local::now()).await;
                    fired = true;
                },
            }
            if fired {
                // 重算，否则 deadline 停在过去，select 会立刻又进这条分支（空转）
                deadline = tokio::time::Instant::now() + inner.sleep_hint(Local::now());
            }
            // 心跳 = 这一圈本身花了多久（不含 select 的等待）。
            crate::stats::stats().record_loop(loop_start.elapsed());
        }
    });
    (Scheduler { tx }, handle)
}

impl Task {
    /// 换一条调度（用户的 override 或「恢复默认」）。
    ///
    /// 只动调度：`runs` / 熔断计数 / enabled 全部保留 —— 这正是「编辑」相对
    /// 「删了重建」的意义（删了重建会把运行历史清零）。
    fn set_schedule(&mut self, expr: &str) -> Result<(), String> {
        let schedule = Schedule::parse_for(expr, &format!("{}/{}", self.plugin, self.name))?;
        let now = Local::now();
        let base = schedule
            .next_base(now)
            .unwrap_or_else(|| now + ChronoDuration::days(FALLBACK_DAYS));
        let (next, _) = apply_jitter(&schedule, base, None);
        self.cron = expr.to_string();
        self.schedule = Some(schedule);
        self.base_fire = base;
        self.next_fire = next;
        Ok(())
    }
}

/// 启动时能不能省掉这次加载（「按需加载」）。
///
/// 判据两条，缺一不可：
///   ① 这个插件**没有界面**（上次加载时既没 register_web 也没 sidebar）——
///      有界面的不能省：用户可能正打开着它，省了就是一点就报错。
///   ② 它名下每条**没删**的任务，下次到点都还在唤醒窗口之外。
///      next_at 缺失（从没跑过/算不出来）也算「不能省」—— 宁可按老样子装上。
///
/// 没有任何任务也算能省：只注册 handler、又没有界面的插件，谁也碰不到它。
pub fn should_start_unloaded(
    has_web: bool,
    has_nav: bool,
    next_ats: &[Option<i64>],
    now_ms: i64,
    window_ms: i64,
) -> bool {
    if has_web || has_nav {
        return false;
    }
    next_ats
        .iter()
        .all(|v| v.map(|ms| ms > now_ms + window_ms).unwrap_or(false))
}

/// 库里记着的任务状态。读失败就当没有 —— 不能让一条坏行拦住启动。
#[derive(Debug, Clone, Default)]
struct SavedTask {
    override_expr: Option<String>,
    enabled: bool,
    summary: Option<String>,
    blockers: Vec<String>,
    /// `None` = 面板没改过提前量（库里存 NULL），注册时用插件的默认值。
    lead_ms: Option<u64>,
    /// 用户删过这条（毫秒时间戳）。注册时必须尊重它，否则插件一注册就「复活」。
    deleted_at: Option<i64>,
    /// 库里记着的下一次到点（毫秒）。占位任务被重建时用它，别重算。
    next_at: Option<i64>,
    /// 插件上一次的建议。
    suggest_cron: String,
    suggest_budget_ms: u64,
    suggest_lead_ms: u64,
    pending_adopt: bool,
    /// 人改过的预算（None = 跟着插件注册走）。
    override_budget: Option<u64>,
}

async fn load_saved(db: &Db) -> HashMap<(String, String), SavedTask> {
    let rows = db
        .call(|c| {
            let mut st = c
                .prepare(
                    "SELECT plugin,name,override_expr,enabled,summary,blockers,lead_ms,deleted_at,
                        suggest_cron,suggest_budget_ms,suggest_lead_ms,pending_adopt,next_at,
                        override_budget_ms FROM tasks",
                )
                .map_err(|e| e.to_string())?;
            let out: Vec<TaskRow> = st
                .query_map([], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5).unwrap_or_else(|_| "[]".to_string()),
                        r.get::<_, Option<i64>>(6)?,
                        r.get::<_, Option<i64>>(7)?,
                        r.get::<_, Option<String>>(8)?,
                        r.get::<_, Option<i64>>(9)?,
                        r.get::<_, Option<i64>>(10)?,
                        r.get::<_, i64>(11)?,
                        r.get::<_, Option<i64>>(12)?,
                        r.get::<_, Option<i64>>(13)?,
                    ))
                })
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            Ok(out)
        })
        .await;
    match rows {
        Ok(list) => list
            .into_iter()
            .map(|(p, n, ov, en, sum, bl, lead, del, sg, sgb, sgl, pend, nx, ovb)| {
                (
                    (p, n),
                    SavedTask {
                        override_expr: ov,
                        enabled: en != 0,
                        summary: sum,
                        blockers: serde_json::from_str(&bl).unwrap_or_default(),
                        lead_ms: lead.map(|v| v.max(0) as u64),
                        deleted_at: del,
                        next_at: nx,
                        suggest_cron: sg.unwrap_or_default(),
                        suggest_budget_ms: sgb.map(|v| v.max(0) as u64).unwrap_or(0),
                        suggest_lead_ms: sgl.map(|v| v.max(0) as u64).unwrap_or(0),
                        pending_adopt: pend != 0,
                        override_budget: ovb.map(|v| v.max(1) as u64),
                    },
                )
            })
            .collect(),
        Err(_) => HashMap::new(),
    }
}

impl Inner {
    /// 下一觉睡多久。
    ///
    /// ⚠ 这里**不能**再看「插件在不在内存」：一条任务一个进程之后，插件在不在面板里
    /// 与「到点要不要跑」无关。以前带着 `plugins.contains_key` 这个条件，node 运行时下
    /// 一个插件都不会加载 ⇒ 所有任务被跳过 ⇒ 退化成 60 秒才看一次 ⇒ 每一拍都晚几十秒，
    /// 靠 catch_swallowed_beat 补跑（2026-12-04 实测）。
    fn sleep_hint(&self, now: DateTime<Local>) -> Duration {
        let mut best: Option<DateTime<Local>> = None;
        for t in &self.tasks {
            if t.deleted_at.is_some()
                || t.pending_adopt
                || !t.enabled
                || t.in_flight
                || t.schedule.is_none()
                || self.plugin_busy(&t.plugin)
            {
                continue;
            }
            // 提前唤醒量要算进来，否则循环会睡到准点才醒。
            let at = trigger_at(t);
            if best.is_none_or(|b| at < b) {
                best = Some(at);
            }
        }
        let want = match best {
            None => IDLE_SLEEP,
            Some(at) => (at - now).to_std().unwrap_or(MIN_SLEEP).max(MIN_SLEEP),
        };
        // 上限：见 MAX_SLEEP 的注释。
        want.min(MAX_SLEEP)
    }

    async fn handle(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Load {
                name,
                source,
                adopt,
                reply,
            } => {
                if self.draining {
                    let _ = reply.send(Err("面板正在更新，暂不加载插件".to_string()));
                    return;
                }
                // 和 EnsureLoaded 共用一把「正在装」的锁：否则 reload 装到一半时
                // 用户点开插件界面，会再 spawn 一份，两个 Loaded 互相覆盖。
                if !self.plugins.contains_key(&name) {
                    self.waking.insert(name.clone());
                }
                self.spawn_load(name, Some(source), adopt, reply);
            }
            Cmd::EnsureLoaded { name, reply } => {
                if self.draining {
                    let _ = reply.send(Err("面板正在更新，暂不加载插件".to_string()));
                    return;
                }
                if let Some(l) = self.plugins.get_mut(&name) {
                    // 刚被"用到"：刷新活跃时间，避免 ensure_loaded 返回 Ok 后紧接着
                    // 被 idle_tick 当成"闲着"卸掉。
                    l.last_active = Local::now().timestamp_millis();
                    let _ = reply.send(Ok(()));
                } else if self.plugins_dir.is_some() {
                    // 已经开始装的（wake_unloaded 先动手了）就**只排队**等它：
                    // 再发一次会 spawn 第二份，两个 Loaded 互相覆盖。
                    if !self.waking.contains(&name) {
                        // 读盘交给加载任务（见 spawn_load 的注释），这里只发命令。
                        // 读不到 / 装失败都会走 Loaded 的 Err 分支：清 waking、放行 waiters。
                                self.waking.insert(name.clone());
                                let (tx, _rx) = oneshot::channel();
                        self.spawn_load(name.clone(), None, false, tx);
                                // 同上：这是「空闲已卸载」的另一半，成对出现，一进一出一条太吵。
                                self.log.emit(
                                    &name,
                                    None,
                                    Level::Debug,
                                    format!("插件 {name} 不在内存里，按需装回来"),
                                );
                    }
                    // 装好之后放行（Loaded 成功或失败都会放）
                    self.waiters.entry(name).or_default().push(reply);
                } else {
                    let _ = reply.send(Err(format!("插件目录未知，装不回 {name}")));
                }
            }
            Cmd::SetPluginsDir { dir } => {
                self.plugins_dir = Some(dir);
            }
            Cmd::IdleTick { reply } => {
                if self.draining {
                    let _ = reply.send(0);
                    return;
                }
                let n = self.idle_tick();
                // 一次性调用的请求也在这里捡（这条拍 1 秒一次），
                // run_once 的后续步骤不用等下一轮 fire_due。
                self.pump_oneoff().await;
                let _ = reply.send(n);
            }
            Cmd::SeedLazy { tasks, names, reply } => {
                let mut n = 0;
                let mut names: Vec<String> = names;
                for row in tasks {
                    if self.find(&row.plugin, &row.name).is_some() {
                        continue; // 插件已经注册过同名任务：真家伙优先
                    }
                    let t = match lazy_placeholder(&row) {
                        Ok(t) => t,
                        Err(e) => {
                            self.log.emit(
                                &row.plugin,
                                None,
                                Level::Warn,
                                format!("库里的任务 {} 调度不合法（{e}），按手动任务列出", row.name),
                            );
                            lazy_placeholder_fallback(&row)
                        }
                    };
                    // 占位的下一拍记一条 debug：排查「今天怎么没跑」时，这是唯一能回答
                    // 「启动那一刻它以为下一拍是什么时候」的记录。
                    // 真的对不上账由 audit_beats 每小时喊一次（这里不重复喊）。
                    self.log.emit(
                        &row.plugin,
                        None,
                        Level::Debug,
                        format!(
                            "按需加载的任务 {} 下一拍 {}",
                            row.name,
                            t.next_fire.format("%m-%d %H:%M")
                        ),
                    );
                    self.tasks.push(t);
                    n += 1;
                    if !names.contains(&row.plugin) {
                        names.push(row.plugin.clone());
                    }
                }
                // 这些插件也要进 unloaded：到点前三分钟由 wake_unloaded 装回来
                let now = Local::now().timestamp_millis();
                for name in names {
                    self.unloaded.insert(name.clone(), now);
                    self.lazy.insert(name.clone());
                    self.log.emit(
                        &name,
                        None,
                        Level::Info,
                        format!("插件 {name} 按需加载：这次启动没有加载它（下次到点前会自动装回来）"),
                    );
                }
                let _ = reply.send(n);
            }
            Cmd::Loaded {
                name,
                result,
                source,
                reply,
            } => {
                let out = match result {
                    Ok(p) => {
                        // 并发装了两份时，后到的替换先到的；先把旧的 invocation 停掉，
                        // 否则旧运行时会一直活着（不报错，只是白占内存/抢执行）。
                        if let Some(old) = self.plugins.insert(
                            name.clone(),
                            Loaded {
                                plugin: p,
                                busy: false,
                                source,
                                last_active: Local::now().timestamp_millis(),
                            },
                        ) {
                            old.plugin.invocation().stop();
                        }
                        self.unloaded.remove(&name);
                        self.waking.remove(&name);
                        self.lazy.remove(&name);
                        // 等这个插件的调用方（手动执行 / 界面接口）现在可以继续了
                        for w in self.waiters.remove(&name).unwrap_or_default() {
                            let _ = w.send(Ok(()));
                        }
                        // 占位任务里没有被真正 register_cron 顶掉的，说明插件已经不注册它了
                        // （改了名字、删了任务）：留着会让任务表显示不存在的东西。
                        self.tasks.retain(|t| !(t.plugin == name && t.lazy));
                        // 等这个插件装好的 job 状态（摘要/blockers）补写。
                        //
                        // 不能只在这里写一次：本插件**自己的**任务这时还没注册完（注册消息和
                        // Loaded 是两条通道，Loaded 先到很常见），直接写会「没有这个任务」。
                        // 所以立刻试一次（别人的任务这时已经在表里），再在 1 / 3 / 8 秒各试一次 ——
                        // 那时本插件的 register_cron 一定已经进来了。
                        self.flush_await_job(&name);
                        {
                            let tx = self.tx.clone();
                            let n = name.clone();
                            tokio::spawn(async move {
                                for delay in [1u64, 3, 8] {
                                    tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
                                    let (r, _rx) = oneshot::channel();
                                    if tx
                                        .send(Cmd::FlushAwaitJob {
                                            plugin: n.clone(),
                                            reply: r,
                                        })
                                        .is_err()
                                    {
                                        return;
                                    }
                                }
                            });
                        }
                        // 迟到唤醒：把「该跑没跑」的那一拍排回队首。
                        // 注册可能比这条 Loaded 先到、已经按「现在」把 next_fire 重算成下一拍；
                        // 也可能后到，走 register 里的那条路。两边都调一次，谁先到都不丢。
                        for i in 0..self.tasks.len() {
                            if self.tasks[i].plugin == name {
                                self.apply_missed(i);
                            }
                        }
                        // 记下「这个插件有没有界面」：下次启动据此决定要不要省这一次加载
                        self.note_surface_async(&name);
                        // 记下指纹：扫描要能回答「改没改」。以前只在
                        // load_all / enable / reload / save 里记，**用到就装**和**闲时唤醒**
                        // 这两条路装回来的插件永远没有指纹 —— 扫描就一直报它「新增」，
                        // 而它其实一直在跑（用户：这三个是老插件）。
                        self.note_fingerprint_async(&name);
                        // 到点了就把这一拍跑掉（插件刚装回来）—— 见 run_overdue_of
                        let n = name.clone();
                        self.run_overdue_of(&n).await;
                        // 队列里等着的运行（插件刚装回来）也接着跑
                        self.pump(&n).await;
                        Ok(())
                    }
                    Err(e) => {
                        // 加载失败：注册进来的任务是孤儿，清掉，别让它们钉住 sleep_hint
                        self.tasks.retain(|t| t.plugin != name);
                        // waking 必须清：留着它既挡住下一轮唤醒，也让 ensure_loaded 白等
                        self.waking.remove(&name);
                        for w in self.waiters.remove(&name).unwrap_or_default() {
                            let _ = w.send(Err(e.clone()));
                        }
                        Err(e)
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::ResetTrip {
                plugin,
                name,
                reply,
            } => {
                let out = match self.find(&plugin, &name) {
                    None => Err(format!("没有这个任务: {plugin}/{name}")),
                    Some(i) => {
                        let was = (self.tasks[i].tripped, self.tasks[i].trips);
                        self.tasks[i].tripped = false;
                        self.tasks[i].trips = 0;
                        self.tasks[i].consecutive_failures = 0;
                        self.tasks[i].realign(Local::now());
                        self.persist_task(i);
                        self.log.emit(
                            &plugin,
                            None,
                            Level::Info,
                            format!(
                                "任务 {name} 的熔断已重置（原来 tripped={} trips={}），下一拍按现在重算",
                                was.0, was.1
                            ),
                        );
                        Ok(())
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::SourceOf { name, reply } => {
                let _ = reply.send(self.plugins.get(&name).map(|l| l.source.clone()));
            }
            Cmd::SetSuspended {
                name,
                suspended,
                reply,
            } => {
                if suspended {
                    self.suspended.insert(name.clone());
                    self.log.emit(
                        &name,
                        None,
                        Level::Info,
                        "已暂停：这个插件的定时任务不再触发（手动运行照旧）".to_string(),
                    );
                } else {
                    self.suspended.remove(&name);
                    self.log.emit(
                        &name,
                        None,
                        Level::Info,
                        "已恢复：定时任务重新开始触发".to_string(),
                    );
                }
                // 立刻把到点的任务对齐到下一拍：恢复后不会「补跑」暂停期间漏的那些。
                let now = Local::now();
                for i in 0..self.tasks.len() {
                    if self.tasks[i].plugin == name && self.tasks[i].schedule.is_some() {
                        self.tasks[i].realign(now);
                        self.persist_task(i);
                    }
                }
                let _ = reply.send(());
            }
            Cmd::Unload { name } => {
                if let Some(l) = self.plugins.get(&name) {
                    l.plugin.invocation().stop();
                }
                self.plugins.remove(&name);
                self.web.remove(&name);
                self.sidebar.remove(&name);
                // 排队等这个插件的请求：插件没了，直接告诉它们失败（不然前端要干等到超时）
                if let Some(q) = self.web_q.remove(&name) {
                    for item in q {
                        let _ = item.reply.send(Err(format!("插件已卸载: {name}")));
                    }
                }
                self.tasks.retain(|t| t.plugin != name);
                // **不删** tasks 里的行：那是「人的改动」（暂停/摘要/blockers/调度覆盖/提前量），
                // 卸下插件不该把它抹掉 —— 重载/再启用之后还要靠它恢复。
                // 代价：插件被删掉后留下几行孤儿（只在注册时被读，没有副作用）。
                // 实测：原来在这里 DELETE，于是「重载」等于「清空这个插件的所有设置」。
            }
            Cmd::Tasks { reply } => {
                let _ = reply.send(self.views());
            }
            Cmd::Plugins { reply } => {
                let mut v: Vec<PluginView> = self
                    .plugins
                    .iter()
                    .map(|(name, l)| PluginView {
                        name: name.clone(),
                        group: crate::plugin_group(name),
                        busy: l.busy,
                        tasks: self
                            .tasks
                            .iter()
                            .filter(|t| &t.plugin == name && t.deleted_at.is_none())
                            .count(),
                        has_web: self.web.contains(name),
                        nav: self.sidebar.get(name).cloned(),
                        unloaded: false,
                        lazy: false,
                    })
                    .collect();
                // 空闲卸载的也要列出来：不然界面上「插件没了」，其实只是省内存。
                for name in self.unloaded.keys() {
                    v.push(PluginView {
                        name: name.clone(),
                        group: crate::plugin_group(name),
                        busy: false,
                        tasks: self
                            .tasks
                            .iter()
                            .filter(|t| &t.plugin == name && t.deleted_at.is_none())
                            .count(),
                        has_web: self.web.contains(name),
                        nav: self.sidebar.get(name).cloned(),
                        unloaded: true,
                        lazy: self.lazy.contains(name),
                    });
                }
                v.sort_by(|a, b| a.name.cmp(&b.name));
                let _ = reply.send(v);
            }
            Cmd::WebCall {
                plugin,
                handler,
                evt,
                budget_ms,
                reply,
            } => {
                if self.draining {
                    let _ = reply.send(Err("面板正在更新，暂不接收插件界面请求".to_string()));
                    return;
                }
                if let Some(l) = self.plugins.get_mut(&plugin) {
                    l.last_active = Local::now().timestamp_millis();
                }
                if !self.plugins.contains_key(&plugin) {
                    let _ = reply.send(Err(format!("插件未加载: {plugin}")));
                    return;
                }
                if !self.plugins[&plugin].busy {
                    self.start_web(plugin, handler, evt, budget_ms, reply);
                    return;
                }
                // 忙：**短排队**。原来这里直接 502，于是插件界面把两个请求
                // 并发发出来（`Promise.all`）必有一个失败 —— 用户看到的是「正忙」，
                // 而占着执行位的可能只是它自己的上一个请求。
                let full = self
                    .web_q
                    .get(&plugin)
                    .map(|q| q.len() >= WEB_QUEUE_MAX)
                    .unwrap_or(false);
                if full {
                    let _ = reply.send(Err(format!(
                        "{plugin} 正忙，排队的已经有 {WEB_QUEUE_MAX} 个，稍后再试"
                    )));
                    return;
                }
                let id = self.next_qid;
                self.next_qid += 1;
                self.web_q
                    .entry(plugin.clone())
                    .or_default()
                    .push_back(QueuedWeb {
                        id,
                        handler,
                        evt,
                        budget_ms,
                        reply,
                        deadline: std::time::Instant::now()
                            + std::time::Duration::from_millis(WEB_QUEUE_MS),
                    });
                // 到点没轮到就回失败：不能让前端一直挂着（HTTP 那边也在等）。
                let tx = self.tx.clone();
                let who = plugin.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(WEB_QUEUE_MS)).await;
                    let _ = tx.send(Cmd::WebExpire { plugin: who, id });
                });
            }
            Cmd::Declare {
                plugin,
                regs,
                adopt,
                reply,
            } => {
                if adopt {
                    self.adopt_mode.insert(plugin.clone());
                }
                let n = regs.len();
                for r in regs {
                    self.register(r);
                }
                // 注册完就清采纳标记：之后动态 register_cron 不该再被采纳
                self.adopt_mode.remove(&plugin);
                let _ = reply.send(n);
            }
            Cmd::ChildFinished { run_id, exit_code, killed } => {
                self.finish_child(run_id, exit_code, killed);
                // 子进程退了一个：等着的队列（手动连点）可以接着跑
                let names: Vec<String> = self.pending.keys().cloned().collect();
                for p in names {
                    self.pump(&p).await;
                }
            }            Cmd::FlushAwaitJob { plugin, reply } => {
                let before = self.await_job.len();
                self.flush_await_job(&plugin);
                let _ = reply.send(before - self.await_job.len());
            }
            Cmd::SetJobState {
                plugin,
                name,
                op,
                reply,
            } => {
                let out = (|| -> Result<(), String> {
                    let i = self
                        .find(&plugin, &name)
                        .ok_or_else(|| format!("没有这个任务: {plugin}/{name}"))?;
                    match op {
                        JobOp::Paused(p) => self.tasks[i].enabled = !p,
                        JobOp::Summary(s) => self.tasks[i].summary = s,
                        JobOp::Blockers(b) => self.tasks[i].blockers = b,
                        JobOp::SummaryAwait(s) => {
                            if self.plugins.contains_key(&plugin) {
                                self.tasks[i].summary = Some(s);
                            } else {
                                // 摘要这类信息没有时效性：记下来等它装好再写
                                self.await_job.push((plugin.clone(), name.clone(), JobOp::Summary(Some(s))));
                                return Ok(());
                            }
                        }
                        JobOp::BlockersAwait(b) => {
                            if self.plugins.contains_key(&plugin) {
                                self.tasks[i].blockers = b;
                            } else {
                                self.await_job.push((plugin.clone(), name.clone(), JobOp::Blockers(b)));
                                return Ok(());
                            }
                        }
                        JobOp::Schedule { expr, lead_ms } => {
                            match expr {
                                Some(e) => {
                                    self.tasks[i].set_schedule(&e)?;
                                    self.tasks[i].override_expr = Some(e);
                                }
                                None => {
                                    let base = self.tasks[i].base_cron.clone();
                                    if !base.is_empty() {
                                        self.tasks[i].set_schedule(&base)?;
                                    }
                                    self.tasks[i].override_expr = None;
                                }
                            }
                            // 和 register_cron 一个口径：超上限**报错**，不静默截断。
                            // 静默截断的话，插件以为「提前了两小时」，实际只有一小时，
                            // 而日志里一个字都不会有 —— 这种「悄悄改了调用方参数」最难查。
                            if let Some(l) = lead_ms {
                                if l > LEAD_MAX_MS {
                                    return Err(format!(
                                        "lead_ms 最大 {LEAD_MAX_MS} 毫秒（一小时），给的是 {l}"
                                    ));
                                }
                                self.tasks[i].lead_ms = l;
                                self.tasks[i].lead_override = true;
                            }
                        }
                    }
                    self.persist_task(i);
                    Ok(())
                })();
                let _ = reply.send(out);
            }
            Cmd::SetSchedule {
                plugin,
                name,
                expr,
                reply,
            } => {
                let out = (|| -> Result<(), String> {
                    let i = self
                        .find(&plugin, &name)
                        .ok_or_else(|| format!("没有这个任务: {plugin}/{name}"))?;
                    match expr {
                        // expr = null = 采纳插件的建议（把建议**复制**成生效计划）
                        None => {
                            if self.tasks[i].base_cron.is_empty() {
                                return Err(format!(
                                    "任务 {name} 没有可采纳的建议（插件没给它 register_cron 过）"
                                ));
                            }
                            self.adopt_suggestion(i);
                        }
                        Some(e) => {
                            // 用户改计划：改的是「生效的副本」，插件建议不受影响
                            self.tasks[i].set_schedule(&e)?;
                            self.tasks[i].cron = e.clone();
                            self.tasks[i].override_expr = Some(e);
                            self.tasks[i].pending_adopt = false;
                        }
                    }
                    self.persist_task(i);
                    Ok(())
                })();
                let _ = reply.send(out);
            }
            Cmd::SetBudget {
                plugin,
                name,
                budget,
                reply,
            } => {
                let out = (|| -> Result<(), String> {
                    let i = self
                        .find(&plugin, &name)
                        .ok_or_else(|| format!("没有这个任务: {plugin}/{name}"))?;
                    match budget {
                        Some(v) => {
                            // 超上限**报错不静默夹**：和 lead_ms 一个口径。静默夹住的话，
                            // 用户以为「改成 3 小时了」，实际只有 90 分钟，日志里一个字都没有。
                            if v == 0 {
                                return Err("预算不能是 0（要恢复插件的建议请传 null）".to_string());
                            }
                            if v > max_budget_ms() {
                                return Err(format!(
                                    "预算最大 {} 毫秒（{} 分钟），给的是 {v}",
                                    max_budget_ms(),
                                    max_budget_ms() / 60_000
                                ));
                            }
                            self.tasks[i].override_budget = Some(v);
                            self.tasks[i].budget_ms = v;
                        }
                        None => {
                            self.tasks[i].override_budget = None;
                            self.tasks[i].budget_ms =
                                budget_after_override(self.tasks[i].suggest_budget_ms, None);
                        }
                    }
                    self.persist_task(i);
                    Ok(())
                })();
                let _ = reply.send(out);
            }
            Cmd::Memory { wait_ms, reply } => {
                // 每个插件量一次要拿它的 runtime 锁；放在 actor 循环里 await 会把这个
                // 循环钉住（最坏 N × wait）。所以克隆 Arc 出去量，量完再回信。
                let plugins: Vec<std::sync::Arc<Plugin>> =
                    self.plugins.values().map(|l| l.plugin.clone()).collect();
                let total = plugins.len();
                tokio::spawn(async move {
                    let wait = std::time::Duration::from_millis(wait_ms);
                    // **并发**量，不是一个个等：每个插件最多等 `wait`，串着量最坏是 N × wait
                    // （30 个全忙时实测 /api/state 从 7ms 掉到 45ms）。并发之后最坏只多 `wait`。
                    let measured = futures::future::join_all(
                        plugins.into_iter().map(|p| async move { p.memory_usage(wait).await }),
                    )
                    .await;
                    let mut sum = 0u64;
                    let mut got = 0usize;
                    for m in measured.into_iter().flatten() {
                        sum += m;
                        got += 1;
                    }
                    let _ = reply.send((sum, got, total));
                });
            }
            Cmd::HasWeb { plugin, reply } => {
                let _ = reply.send(self.web.contains(&plugin));
            }
            Cmd::WebDone { plugin } => {
                if let Some(l) = self.plugins.get_mut(&plugin) {
                    l.busy = false;
                }
                // 执行位空出来了：把排队的那个派出去
                self.pump_web(&plugin);
                // 插件可能在这次 web 调用里 `run_once` 了一把——
                // 执行位刚空出来，正好接着跑。不在这里放行的话，要等到下一次
                // fire_due（最长 60 秒）才会动，用户看到的是「点了没反应」。
                self.pump(&plugin).await;
            }
            Cmd::WebExpire { plugin, id } => {
                let mut expired = None;
                let mut empty = false;
                if let Some(q) = self.web_q.get_mut(&plugin) {
                    if let Some(pos) = q.iter().position(|x| x.id == id) {
                        expired = q.remove(pos);
                    }
                    empty = q.is_empty();
                }
                if empty {
                    self.web_q.remove(&plugin);
                }
                if let Some(item) = expired {
                    let _ = item.reply.send(Err(format!(
                        "{plugin} 正忙（排队 {}s 没轮到），稍后再试",
                        WEB_QUEUE_MS / 1000
                    )));
                }
            }
            Cmd::BeginDrain { reply } => {
                self.draining = true;
                // 插件界面的短队列不是任务，没必要等：全部回失败，别让浏览器干等。
                let queued = std::mem::take(&mut self.web_q);
                for (plugin, q) in queued {
                    for item in q {
                        let _ = item.reply.send(Err(format!(
                            "{plugin} 正在更新，暂不接收插件界面请求"
                        )));
                    }
                }
                self.log.emit(
                    "panel",
                    None,
                    Level::Info,
                    "优雅更新：已停止接收新任务，等待在途和已排队任务收尾".to_string(),
                );
                let _ = reply.send(self.drain_view());
            }
            Cmd::DrainStatus { reply } => {
                let _ = reply.send(self.drain_view());
            }
            Cmd::CancelDrain { reply } => {
                self.draining = false;
                self.log.emit(
                    "panel",
                    None,
                    Level::Info,
                    "优雅更新已取消：恢复接收新任务".to_string(),
                );
                let _ = reply.send(());
            }
            Cmd::RunNow {
                plugin,
                task,
                params,
                reply,
            } => match self.find(&plugin, &task) {
                None => {
                    let _ = reply.send(Err(format!("没有这个任务: {plugin}/{task}")));
                }
                Some(_) if self.draining => {
                    let _ = reply.send(Err("面板正在更新，暂不接收新任务".to_string()));
                }
                // 走到这里说明调用方没先 ensure_loaded（或者刚装回来又失败了）。
                // 正常情况下 web 层会先装再跑，用户看不到这条。
                Some(i) if self.tasks[i].lazy => {
                    let (p0, n0) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
                    let _ = reply.send(Err(format!(
                        "插件 {p0} 还没装进内存，{n0} 暂时不能执行：装回失败，看日志里的加载错误"
                    )));
                }
                Some(i) => {
                    // 执行位被占 → **排队**。以前这里直接 409「本次跳过」，
                    // 用户点了没反应；现在排上队，位置回给界面。
                    if self.plugins.get(&plugin).map(|l| l.busy).unwrap_or(true) {
                        let now = Local::now().timestamp_millis();
                        let run = PendingRun {
                            plugin: plugin.clone(),
                            name: task.clone(),
                            // 排队也要带上这一次的 params（「只跑第 3 个号」排上队之后不能变成第 1 个）
                            params: params.clone().or_else(|| self.tasks[i].params.clone()),
                            source: RunSource::Manual,
                            ready_at: now,
                            enqueued_at: now,
                        };
                        match self.enqueue(run) {
                            Ok(position) => {
                                let _ = reply.send(Ok(StartOutcome::Queued { position }));
                            }
                            Err(e) => {
                                let _ = reply.send(Err(e));
                            }
                        }
                    } else {
                        self.dispatch(i, true, params, Some(reply)).await;
                    }
                }
            },
            Cmd::Pending { reply } => {
                let _ = reply.send(self.pending_view());
            }
            Cmd::Stop { plugin, reply } => {
                // 只停这个插件自己的在途 invocation。基线 R1 High 就是停 A 打断了 B。
                // 「本来就没在跑」不是错误（用户 2026-11-22 报：点一次停止就吃一条 400 + WARN）。
                // 只有「插件根本没加载」才算对不上 —— 那说明用户看到的界面和后台状态不一致。
                let out = match self.plugins.get(&plugin) {
                    None => Err(format!("插件未加载: {plugin}")),
                    Some(l) if !l.busy => Ok(false),
                    Some(l) => {
                        // 人点的停止：和重载/卸载区分开，落库的说法不一样。
                        l.plugin.invocation().stop_by_hand();
                        Ok(true)
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::DeleteTask {
                plugin,
                task,
                reply,
            } => {
                let out = match self.find(&plugin, &task) {
                    None => Err(format!("没有这个任务: {plugin}/{task}")),
                    Some(i) => {
                        self.tasks[i].deleted_at = Some(Local::now().timestamp_millis());
                        // 计划线推到很远：即便有哪条路径漏了 deleted_at 判断，也不会真跑
                        self.tasks[i].next_fire =
                            Local::now() + ChronoDuration::days(FALLBACK_DAYS);
                        self.persist_task(i);
                        self.log.emit(
                            &plugin,
                            None,
                            Level::Info,
                            format!(
                                "任务 {task} 已删除（插件再注册也不会自动复活；在任务页「已删除」里可以恢复）"
                            ),
                        );
                        Ok(())
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::RestoreTask {
                plugin,
                task,
                reply,
            } => {
                let out = match self.find(&plugin, &task) {
                    None => Err(format!("没有这个任务: {plugin}/{task}")),
                    Some(i) => {
                        self.tasks[i].deleted_at = None;
                        // 删除期间计划线没走，恢复时按当前调度重算，别补跑积压
                        let expr = self.tasks[i]
                            .override_expr
                            .clone()
                            .unwrap_or_else(|| self.tasks[i].base_cron.clone());
                        if !expr.is_empty() {
                            match self.tasks[i].set_schedule(&expr) {
                                Ok(()) => {}
                                Err(e) => {
                                    self.log.emit(
                                        &plugin,
                                        None,
                                        Level::Warn,
                                        format!("任务 {task} 恢复时调度算不出来（{e}），先按手动任务放着"),
                                    );
                                    self.tasks[i].schedule = None;
                                }
                            }
                        }
                        self.persist_task(i);
                        self.log.emit(
                            &plugin,
                            None,
                            Level::Info,
                            format!("任务 {task} 已恢复"),
                        );
                        Ok(())
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::SetEnabled {
                plugin,
                task,
                enabled,
                reply,
            } => {
                let out = match self.find(&plugin, &task) {
                    None => Err(format!("没有这个任务: {plugin}/{task}")),
                    Some(i) => {
                        self.tasks[i].enabled = enabled;
                        if enabled {
                            // 重新启用不补跑积压的拍
                            self.tasks[i].realign(Local::now());
                        }
                        self.persist_task(i);
                        Ok(())
                    }
                };
                let _ = reply.send(out);
            }
            Cmd::Finished {
                plugin,
                task,
                run_id,
                error,
            } => {
                self.finish(&plugin, &task, run_id, error);
                // 执行位空出来了：队列里的下一条接着跑
                self.pump(&plugin).await;
            }
        }
    }

    // ---------------------------------------------------------------- 运行队列
    //
    // 一个插件只有一个执行位（一个 `AsyncContext`，不能重入）。所以「同时要跑两条」这件事
    // 只能排队 —— 以前是直接拒（409「还有任务在跑，本次跳过」），用户点了像没反应。
    // 现在统一进这条队：手动执行、插件的一次性调用、以及「到点才允许跑」的 `run_once(at)`。

    /// 入队。返回 1 基的位置（1 = 下一个跑）。
    fn enqueue(&mut self, run: PendingRun) -> Result<usize, String> {
        let max = crate::config::queue_max();
        let q = self.pending.entry(run.plugin.clone()).or_default();
        if q.len() >= max {
            return Err(format!(
                "{} 的运行队列满了（{max} 条），等前面的跑完再试",
                run.plugin
            ));
        }
        q.push_back(run);
        Ok(q.len())
    }

    /// 清掉等太久的（`run.queue_wait_ms`，默认 1 小时）。丢掉要说出来 —— 静默丢才是真事故。
    fn drop_stale(&mut self, plugin: &str, now_ms: i64) {
        let wait = crate::config::queue_wait_ms() as i64;
        let mut dropped: Vec<String> = Vec::new();
        {
            let Some(q) = self.pending.get_mut(plugin) else {
                return;
            };
            q.retain(|r| {
                let keep = now_ms - r.enqueued_at <= wait;
                if !keep {
                    dropped.push(r.name.clone());
                }
                keep
            });
            if q.is_empty() {
                self.pending.remove(plugin);
            }
        }
        if !dropped.is_empty() {
            self.log.emit(
                plugin,
                None,
                Level::Warn,
                format!(
                    "排队超过 {} 分钟还没轮到，丢掉 {} 条（{}）—— 插件太忙，或者单次跑得太久",
                    wait / 60_000,
                    dropped.len(),
                    dropped.join("、")
                ),
            );
        }
    }

    /// 执行位空出来（或到了 `at`）就把队列里的下一条派出去。
    async fn pump(&mut self, plugin: &str) {
        loop {
            let now_ms = Local::now().timestamp_millis();
            self.drop_stale(plugin, now_ms);
            if self.plugins.get(plugin).map(|l| l.busy).unwrap_or(true) {
                return;
            }
            let Some(q) = self.pending.get_mut(plugin) else {
                return;
            };
            let Some(pos) = q.iter().position(|r| r.ready_at <= now_ms) else {
                return;
            };
            let run = q.remove(pos).expect("刚找到的位置");
            if q.is_empty() {
                self.pending.remove(plugin);
            }
            let idx = match run.source {
                // 手动执行：跑**原来那条任务**（运行记录的名字、预算、参数都该是它的）
                RunSource::Manual => match self.find(&run.plugin, &run.name) {
                    Some(i) if !self.tasks[i].lazy && self.tasks[i].deleted_at.is_none() => Some(i),
                    _ => {
                        self.log.emit(
                            plugin,
                            None,
                            Level::Warn,
                            format!("排队中的 {} 已经不存在了（删了？），跳过这一次", run.name),
                        );
                        None
                    }
                },
            };
            let Some(i) = idx else {
                continue;
            };
            self.dispatch(
                i,
                run.source == RunSource::Manual,
                run.params.clone(),
                None,
            )
            .await;
        }
    }

    /// 队列快照（界面用）：谁在等、等多久、第几位。
    fn pending_view(&self) -> Vec<PendingView> {
        let now = Local::now().timestamp_millis();
        let mut out = Vec::new();
        for (plugin, q) in &self.pending {
            for (i, r) in q.iter().enumerate() {
                out.push(PendingView {
                    plugin: plugin.clone(),
                    name: r.name.clone(),
                    source: r.source.as_str().to_string(),
                    position: i + 1,
                    waited_ms: (now - r.enqueued_at).max(0),
                    ready_at: r.ready_at,
                });
            }
        }
        out.sort_by(|a, b| a.plugin.cmp(&b.plugin).then(a.position.cmp(&b.position)));
        out
    }

    fn drain_view(&self) -> DrainView {
        let mut active_tasks: Vec<String> = self
            .tasks
            .iter()
            .filter(|t| t.in_flight)
            .map(|t| format!("{}/{}", t.plugin, t.name))
            .collect();
        // busy 但没有 in_flight 任务 = 插件界面调用。让它也进等待清单。
        for (name, loaded) in &self.plugins {
            if loaded.busy
                && !self
                    .tasks
                    .iter()
                    .any(|t| t.plugin == *name && t.in_flight)
            {
                active_tasks.push(format!("{name}/界面调用"));
            }
        }
        active_tasks.sort();
        active_tasks.dedup();
        let mut loading_plugins: Vec<String> = self.waking.iter().cloned().collect();
        loading_plugins.sort();
        DrainView {
            active_tasks,
            loading_plugins,
            queued_runs: self.pending.values().map(|q| q.len()).sum(),
        }
    }

    fn views(&self) -> Vec<TaskView> {
        self.tasks
            .iter()
            // 内部任务不露面：插件用一次性调用当内部实现时，任务页不该多一行
            .filter(|t| !t.hidden)
            .map(|t| TaskView {
                plugin: t.plugin.clone(),
                name: t.name.clone(),
                cron: t.cron.clone(),
                // cron 是面板的，override 由「和插件的建议不一样」推导，
                // 不再单独存一份（存两份迟早对不上）。
                cron_override: if t.cron != t.base_cron && !t.base_cron.is_empty() {
                    Some(t.cron.clone())
                } else {
                    None
                },
                cron_base: t.base_cron.clone(),
                suggest_budget_ms: t.suggest_budget_ms,
                budget_override: t.override_budget,
                pending_adopt: t.pending_adopt,
                summary: t.summary.clone(),
                blockers: t.blockers.clone(),
                lead_ms: t.lead_ms,
                params: t.params.clone(),
                manual: t.schedule.is_none(),
                budget_ms: t.budget_ms,
                enabled: t.enabled,
                deleted: t.deleted_at.is_some(),
                lazy: t.lazy,
                // 暂停的任务不报「下次运行」：界面上「已暂停」旁边挂一个未来时间只会让人以为它要跑。
                // 待采纳的任务不报「下次运行」：它还没被采纳，压根不会跑
                next_at: if t.enabled && t.deleted_at.is_none() && !t.pending_adopt {
                    t.next_fire.timestamp_millis()
                } else {
                    0
                },
                tripped: t.tripped,
                trips: t.trips,
                in_flight: t.in_flight,
                run_started: if t.in_flight { t.run_started } else { None },
                runs: t.runs,
                runs_total: 0, // 由 /api/state 用 runs 表聚合后填（见 web.rs）
                last_run: t.last_run,
                last_error: t.last_error.clone(),
            })
            .collect()
    }

    fn find(&self, plugin: &str, name: &str) -> Option<usize> {
        self.tasks
            .iter()
            .position(|t| t.plugin == plugin && t.name == name)
    }

    /// 装载。`source` 给了就直接用（安装 / 保存那条路，源码在手）；没给就从磁盘读。
    ///
    /// **读盘不在 actor 里**（性能 review）：1MB 的插件、或者数据目录挂在
    /// NAS / 移动盘上，一次 read 就是几毫秒到几十毫秒 —— 这段时间整个调度循环停摆，
    /// 所有 /api/state、到点派发、界面接口全排队。所以「读源码」和「是不是目录式插件」
    /// 那两个 stat 都挪进下面已经 spawn 出去的加载任务（spawn_blocking）。
    fn spawn_load(
        &mut self,
        name: String,
        source: Option<String>,
        adopt: bool,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        // 采纳模式在**加载开始时**定死：注册消息和 Loaded 是两条通道，谁先被处理不确定，
        // 在 Loaded 里清会让「后到的注册」看不到采纳标记（踩到：安装后任务成了待采纳）。
        if adopt {
            self.adopt_mode.insert(name.clone());
        } else {
            self.adopt_mode.remove(&name);
        }
        if self.plugins.contains_key(&name) {
            let _ = reply.send(Err(format!("插件已加载: {name}")));
            return;
        }
        let inv = Arc::new(crate::engine::Invocation::default());
        let reg = self.reg_sender();
        let (log, db, config, data_dir, sched) = (
            self.log.clone(),
            self.db.clone(),
            self.config.clone(),
            self.data_dir.clone(),
            Some(Scheduler {
                tx: self.tx.clone(),
            }),
        );
        let dir = self.plugins_dir.clone();
        let tx = self.tx.clone();
        // 加载期可能有很长的顶层 await，不能占着调度循环；读盘也一起挪进去。
        tokio::spawn(async move {
            // 目录式插件（plugins/<name>/index.js）要把自己的目录同时告诉引擎
            // （相对 import 的根）和 host（host.plugin_dir()）；单文件插件是 None。
            let (source, root) = match (source, dir) {
                (Some(src), dir) => {
                    // 模块根统一走 module_root：以前 `dir.join(&name)`，
                    // 老形态恰好相等；收拢形状 / 一包多插件时属地不是 `<name>/`。
                    let d2 = match dir.clone() {
                        Some(d) => d,
                        None => std::path::PathBuf::new(),
                    };
                    let n = name.clone();
                    let root = tokio::task::spawn_blocking(move || {
                        crate::pluginfs::module_root(&d2, &n)
                    })
                    .await
                    .unwrap_or(None);
                    (src, root)
                }
                (None, Some(d)) => {
                    let n = name.clone();
                    let d2 = d.clone();
                    let got = tokio::task::spawn_blocking(move || {
                        // 模块根与 read_source 用同一个函数：以前这里
                        // 是 `d.join(&name)`，老形态恰好相等、收拢形状就错了 ——
                        // mcloud-daily 的根该是 `mcloud/mcloud-daily/`，不是 `mcloud/`。
                        crate::pluginfs::read_source(&d2, &n).map_err(|e| e.to_string())
                    })
                    .await;
                    match got {
                        Ok(Ok((src, root))) => (src, root),
                        Ok(Err(e)) => {
                            let _ = tx.send(Cmd::Loaded {
                                name,
                                result: Err(e),
                                source: String::new(),
                                reply,
                            });
                            return;
                        }
                        Err(e) => {
                            let _ = tx.send(Cmd::Loaded {
                                name,
                                result: Err(format!("读插件源码的线程挂了: {e}")),
                                source: String::new(),
                                reply,
                            });
                            return;
                        }
                    }
                }
                (None, None) => {
                    let _ = tx.send(Cmd::Loaded {
                        name,
                        result: Err("插件目录未知".to_string()),
                        source: String::new(),
                        reply,
                    });
                    return;
                }
            };
        let handle = HostHandle {
            plugin: name.clone(),
            inv,
                log,
                db,
                reg,
                config,
                sched,
                data_dir,
            plugin_root: root.clone(),
        };
            let result = Plugin::load_in_dir(&source, root, handle)
                .await
                .map(Arc::new);
            let _ = tx.send(Cmd::Loaded {
                name,
                result,
                source,
                reply,
            });
        });
    }

    /// 把内存里的任务状态写回 saved（下次注册/重启要按它恢复）。
    fn remember(&mut self, i: usize) {
        let t = &self.tasks[i];
        self.saved.insert(
            (t.plugin.clone(), t.name.clone()),
            SavedTask {
                override_expr: t.override_expr.clone(),
                enabled: t.enabled,
                summary: t.summary.clone(),
                blockers: t.blockers.clone(),
                lead_ms: saved_lead(t.lead_override, t.lead_ms),
                next_at: Some(t.next_fire.timestamp_millis()),
                deleted_at: t.deleted_at,
                suggest_cron: t.base_cron.clone(),
                suggest_budget_ms: t.suggest_budget_ms,
                suggest_lead_ms: t.suggest_lead_ms,
                pending_adopt: t.pending_adopt,
                override_budget: t.override_budget,
            },
        );
    }

    /// 采纳插件当前的建议（安装 / 重装 / 用户点「采纳建议」都走这里）。
    ///
    /// 只动计划、预算、提前量：运行历史、熔断、暂停状态、摘要、blockers 全部保留 ——
    /// 这正是「重装」相对「删了重建」的意义。
    fn adopt_suggestion(&mut self, i: usize) {
        let expr = self.tasks[i].base_cron.clone();
        if !expr.is_empty() {
            match self.tasks[i].set_schedule(&expr) {
                Ok(()) => {
                    self.tasks[i].cron = expr.clone();
                }
                Err(e) => self.log.emit(
                    &self.tasks[i].plugin.clone(),
                    None,
                    Level::Warn,
                    format!("采纳建议 {expr} 失败（{e}），先按原来的计划跑"),
                ),
            }
        }
        self.tasks[i].budget_ms = self.tasks[i].suggest_budget_ms.clamp(1, max_budget_ms());
        // 采纳 = 回到插件当前的建议，人改的那份作废
        self.tasks[i].override_budget = None;
        if self.tasks[i].suggest_lead_ms > 0 {
            self.tasks[i].lead_ms = self.tasks[i].suggest_lead_ms.min(LEAD_MAX_MS);
            self.tasks[i].lead_override = true;
        }
        self.tasks[i].pending_adopt = false;
        self.tasks[i].override_expr = None;
    }

    /// 注册完把库里记着的状态套上去（暂停/摘要/blockers/提前量/调度覆盖）。
    fn apply_saved(&mut self, i: usize) {
        let key = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
        let Some(s) = self.saved.get(&key).cloned() else {
            return;
        };
        // force_paused 是插件**这次加载**的声明，比库里的 enabled 优先
        self.tasks[i].enabled = if self.tasks[i].force_paused {
            false
        } else {
            s.enabled
        };
        // 墓碑优先于插件注册：用户删过的任务，插件再注册也不复活
        self.tasks[i].deleted_at = s.deleted_at;
        // 库里的「建议」和「待采纳」也认 —— 重启后没加载插件时靠它们显示
        if !s.suggest_cron.is_empty() {
            self.tasks[i].base_cron = s.suggest_cron.clone();
        }
        if s.suggest_budget_ms > 0 {
            self.tasks[i].suggest_budget_ms = s.suggest_budget_ms;
        }
        // 人改过的预算优先：注册值只更新「建议」，生效值按覆盖算。
        self.tasks[i].override_budget = s.override_budget;
        self.tasks[i].budget_ms = budget_after_override(
            self.tasks[i].suggest_budget_ms,
            self.tasks[i].override_budget,
        );
        self.tasks[i].suggest_lead_ms = s.suggest_lead_ms;
        self.tasks[i].pending_adopt = s.pending_adopt;
        self.tasks[i].summary = s.summary;
        self.tasks[i].blockers = s.blockers;
        if let Some(l) = s.lead_ms {
            self.tasks[i].lead_ms = l.min(LEAD_MAX_MS);
            self.tasks[i].lead_override = true;
        }
        if let Some(expr) = s.override_expr {
            let (p, n) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
            let saved_next = s.next_at;
            match self.tasks[i].set_schedule(&expr) {
                Ok(()) => {
                    self.tasks[i].override_expr = Some(expr);
                    // ⚠ set_schedule 是按「现在」重算的，会把**即将要跑的那一拍**抹掉。
                    // 恢复 override 是「照旧」而不是「改计划」，所以要把库里那一拍放回去。
                    restore_saved_beat(
                        &mut self.tasks[i],
                        saved_next,
                        Local::now().timestamp_millis(),
                    );
                }
                Err(e) => {
                    self.tasks[i].override_expr = None;
                    self.log.emit(
                        &p,
                        None,
                        Level::Warn,
                        format!(
                            "库里记着的调度 {expr} 现在不合法了（{e}），先用插件注册的那条（任务 {n}）"
                        ),
                    );
                }
            }
        }
    }

    fn reg_sender(&self) -> mpsc::UnboundedSender<Registration> {
        self.reg.clone()
    }

    /// 把「这个插件有没有界面」写进库（懒加载的判据，见 load_all）。
    ///
    /// 为什么注册时就要写：Loaded 和 Registration::Web/Sidebar 是两条独立的消息，
    /// 谁先到不确定。只在 Loaded 时写，会记下 has_web=0 —— 下次启动就把有界面的插件
    /// 也当成「可以省」的省掉了（实测：第二次启动 uiface 直接不见了）。
    /// 记下这个插件在磁盘上的指纹（给「扫描插件目录」用）。IO 挪出调度循环。
    fn note_fingerprint_async(&self, name: &str) {
        let Some(dir) = self.plugins_dir.clone() else {
            return;
        };
        let n = name.to_string();
        tokio::task::spawn_blocking(move || crate::manifest::note_loaded(&dir, &n));
    }

    fn note_surface_async(&self, name: &str) {
        let (hw, hn) = (self.web.contains(name), self.sidebar.contains_key(name));
        let db = self.db.clone();
        let n = name.to_string();
        tokio::spawn(async move {
            crate::db::note_surface(&db, &n, hw, hn).await;
        });
    }

    /// 这一拍「该跑没跑」的，装回来就立刻排回队首（补跑一次）。
    ///
    /// 为什么不用库里那份 `next_at`：注册和 `Loaded` 谁先到不确定，两条路各有各的恢复点，
    /// 实测同一场景一次补跑成功、一次被吃掉。改成「谁该跑没跑」这件事自己记账，就不看顺序了。
    fn apply_missed(&mut self, i: usize) {
        let key = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
        let Some(beat) = self.missed.remove(&key) else {
            return;
        };
        if self.tasks[i].schedule.is_none()
            || !self.tasks[i].enabled
            || self.tasks[i].deleted_at.is_some()
        {
            return;
        }
        let now = Local::now().timestamp_millis();
        if now - beat > CATCH_UP_MAX_MS {
            return;
        }
        if let Some(dt) = chrono::DateTime::from_timestamp_millis(beat) {
            let at = dt.with_timezone(&Local);
            self.tasks[i].base_fire = at;
            self.tasks[i].next_fire = at;
            let (p, n) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
            let late = now - beat;
            let how = if late < 60_000 {
                format!("{} 秒", late.max(0) / 1000)
            } else {
                format!("{} 分钟", late / 60_000)
            };
            self.log.emit(
                &p,
                None,
                Level::Info,
                format!("任务 {n} 补跑：{} 那一拍装回来晚了 {how}", at.format("%m-%d %H:%M")),
            );
        }
    }

    /// 到点了就把这一拍跑掉 —— **不管插件刚才在不在内存里**。
    ///
    /// 到点的是**任务**，不是插件。按需加载/空闲卸载只负责省内存，不负责决定跑不跑；
    /// 插件刚被装回来时调一次，把已经过点、还没跑的那一拍派发出去（`dispatch` 自己会置
    /// `in_flight`，所以重复调用是幂等的）。
    ///
    /// 提前唤醒（`IDLE_WAKE_WINDOW_MS`、任务的 `lead_ms`）只是**延迟优化**：给抢兑这类卡秒
    /// 的活留的提前量，跟「这一拍能不能跑」无关。
    async fn run_overdue_of(&mut self, plugin: &str) {
        if self.draining {
            return;
        }
        let now = Local::now();
        let idxs: Vec<usize> = self
            .tasks
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.plugin == plugin
                    && t.enabled
                    && !t.pending_adopt
                    && !t.in_flight
                    && !t.lazy
                    && t.deleted_at.is_none()
                    && t.schedule.is_some()
                    && trigger_at(t) <= now
                    && self.plugins.get(&t.plugin).is_some_and(|l| !l.busy)
            })
            .map(|(i, _)| i)
            .collect();
        for i in idxs {
            let (pl, nm) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
            self.log.emit(
                &pl,
                None,
                Level::Info,
                format!("任务 {nm} 到点了（插件刚装回来），现在跑"),
            );
            self.dispatch(i, false, None, None).await;
        }
    }

    /// 到点了但插件不在内存里：现在就装回来（不等「到点前 N 分钟」那个窗口）。
    ///
    /// 窗口只是提前量；错过了窗口也照样得跑。所以到点这一拍发现插件不在，直接发一次装载，
    /// 装完由 `run_overdue_of` 把这一拍派发出去。
    fn request_load(&mut self, name: &str) {
        if self.plugins.contains_key(name) || self.waking.contains(name) {
            return;
        }
        if self.plugins_dir.is_none() {
            return;
        }
        // 读盘交给加载任务（读不到会走 Loaded 的 Err 分支）——actor 只发命令，
        // 别为了一个文件的 read 让整个调度循环停摆（性能 review）。
                self.waking.insert(name.to_string());
                let (tx, rx) = oneshot::channel();
        self.spawn_load(name.to_string(), None, false, tx);
                let log = self.log.clone();
                let n = name.to_string();
                tokio::spawn(async move {
                    if let Err(e) = rx.await.unwrap_or(Ok(())) {
                        log.emit(
                            &n,
                            None,
                            Level::Error,
                            format!("插件 {n} 装载失败（{e}）：到点这一拍没法跑"),
                        );
                    }
                });
            }

    fn register(&mut self, r: Registration) {
        match r {
            Registration::Cron {
                plugin,
                name,
                cron,
                budget_ms,
                params,
                lead_ms,
            } => {
                // cron 归面板所有，插件这里只是**建议**。
                //
                // 采纳只发生在「安装 / 重装」（adopt_mode），重载与重启一律只更新建议 ——
                // 否则用户改过的计划会在每次重启后被插件改回去。
                //
                // 预算也一样：插件报的是**建议**，生效值归面板。超天花板就夹，但**要说出来** ——
                // 静默夹住的代价是「插件说 2 小时、实际 90 分钟」，而日志里一个字都没有。
                // 注册是每次加载都会发生的事，所以按插件+任务记一次，别每拍刷一行。
                let want = budget_ms.max(1);
                let budget = want.clamp(1, max_budget_ms());
                if want > budget {
                    self.log.emit(
                        &plugin,
                        None,
                        Level::Warn,
                        format!(
                            "任务 {name} 的建议预算 {}s 超过上限 {}s（run.budget_max_ms），按上限算；想要更长的单次预算请调大 run.budget_max_ms（最多 43200s）",
                            want / 1000,
                            budget / 1000
                        ),
                    );
                }
                if let Err(e) = Schedule::parse(&cron) {
                    self.log.emit(
                        &plugin,
                        None,
                        Level::Error,
                        format!("任务 {name} 的调度建议无效（{e}），这条建议不记"),
                    );
                    return;
                }
                let adopt = self.adopt_mode.contains(&plugin);
                match self.find(&plugin, &name) {
                    Some(i) => {
                        // 先把库里的状态套上（暂停/摘要/blockers/墓碑/上一次的建议），
                        // 再记这次的建议 —— 顺序反了的话，apply_saved 会把刚记的建议盖回旧值。
                        self.apply_saved(i);
                        let before = self.tasks[i].cron.clone();
                        // 这条之前是「手动任务」占位吗（有 handler、没有 cron）：
                        // 要在 apply_saved 之后判断 —— 库里可能存着用户改的调度。
                        let was_manual = self.tasks[i].schedule.is_none();
                        self.tasks[i].base_cron = cron.clone();
                        self.tasks[i].suggest_budget_ms = budget;
                        // 建议变了，生效值要跟着重算：没人覆盖时按新建议跑
                        // （apply_saved 是用**库里那份旧建议**算的，这里得再算一次）
                        self.tasks[i].budget_ms = budget_after_override(
                            self.tasks[i].suggest_budget_ms,
                            self.tasks[i].override_budget,
                        );
                        self.tasks[i].suggest_lead_ms = lead_ms;
                        // 参数只能由插件给（是运行时 payload，不是配置）
                        self.tasks[i].params = params;
                        // 占位任务被「迟到唤醒」时，库里那拍可能已经过去。
                        // next_fire 保持不动（下面不重算），但 base_fire 要跟着挪到同一刻 ——
                        // advance 是从 base_fire 往前推的，不挪的话跑完这一次会从未来的 base
                        // 再推，白白跳掉下一拍。
                        if self.tasks[i].lazy && self.tasks[i].next_fire < Local::now() {
                            self.tasks[i].base_fire = self.tasks[i].next_fire;
                        }
                        // 真家伙来了：占位标记必须清掉，否则 Loaded 会把这条当「没被注册的
                        // 占位任务」删掉，任务就凭空消失了（实测：唤醒后任务不见）。
                        // 注意这里**不重算 next_fire**：库里的下一次到点是准的，
                        // @every 这种按间隔算的表达式重算会把它推到下一个周期（漏跑一次）。
                        self.tasks[i].lazy = false;
                        // 「手动任务」的占位（同名的 register_handler 在同一次加载里先到，
                        // 或者占位任务被 Loaded 清掉后 handler 重建了一个）没有调度，
                        // next_fire 是指向 365 天后的假值 —— 这种必须由这条注册把调度装上，
                        // 否则任务永远不会跑（实测：唤醒后任务挂在 2027 年）。
                        if adopt || was_manual {
                            self.adopt_suggestion(i);
                            // 占位/手动任务：库里的下一次到点还是准的，别重算掉那一拍
                            if was_manual {
                                if let Some(ms) = self
                                    .saved
                                    .get(&(plugin.clone(), name.clone()))
                                    .and_then(|s| s.next_at)
                                {
                                    if ms > Local::now().timestamp_millis() {
                                        if let Some(dt) = chrono::DateTime::from_timestamp_millis(ms) {
                                            self.tasks[i].next_fire = dt.with_timezone(&Local);
                                        }
                                    }
                                }
                            }
                        } else if before != cron && !self.tasks[i].pending_adopt {
                            // 这条**不配当 INFO**：它是「插件版本变了」的副产品，用户要看
                            // 的是任务行上的「采纳建议」按钮，不是每次重载都在日志里读一段 JSON
                            //（2026-11-29 用户原话：谁没事看日志啊）。降到 debug，留痕可查。
                            self.log.emit(
                                &plugin,
                                None,
                                Level::Debug,
                                format!(
                                    "任务 {name} 的建议计划变成 {cron}；当前按 {} 跑（任务行上有「采纳建议」）",
                                    describe_schedule(&before)
                                ),
                            );
                        }
                        // 迟到唤醒：这一拍该跑没跑（注册前就记下了），排回队首补跑
                        self.apply_missed(i);
                        self.remember(i);
                        self.persist_task(i);
                    }
                    None => {
                        // 内存里没有这条：插件更新引入的新任务名，或全新安装。
                        let mut t = match Task::with_opts(
                            plugin.clone(),
                            name.clone(),
                            cron.clone(),
                            budget,
                            params,
                            lead_ms,
                        ) {
                            Ok(t) => t,
                            Err(e) => {
                                self.log.emit(
                                    &plugin,
                                    None,
                                    Level::Error,
                                    format!("任务 {name} 的调度表达式无效: {e}"),
                                );
                                return;
                            }
                        };
                        // 库里记着的下一次到点优先：占位任务在 Loaded 里被清掉、
                        // 注册又晚到时会走到这儿，这时重算会把 @every 推到下一个周期 → 漏跑一拍。
                        //
                        // **已经过去的那一拍也恢复**（catch_up_at）。以前这里只认
                        // 「还没到」的时刻，于是按需加载的插件被唤醒晚了就静默丢一拍：
                        // 既不跑也不说，next 顺延，用户只看到「昨天跑了、今天没跑」。
                        let saved_next = self
                            .saved
                            .get(&(plugin.clone(), name.clone()))
                            .and_then(|s| s.next_at);
                        restore_saved_beat(&mut t, saved_next, Local::now().timestamp_millis());
                        // 不是安装/重装：先记成「待采纳」，不调度
                        t.pending_adopt = !adopt;
                        self.tasks.push(t);
                        let i = self.tasks.len() - 1;
                        self.apply_saved(i);
                        // apply_saved 会把「库里记着的待采纳」套上；这次带 adopt 的话以采纳为准
                        self.tasks[i].base_cron = cron.clone();
                        self.tasks[i].suggest_budget_ms = budget;
                        self.tasks[i].budget_ms = budget_after_override(
                            self.tasks[i].suggest_budget_ms,
                            self.tasks[i].override_budget,
                        );
                        self.tasks[i].suggest_lead_ms = lead_ms;
                        if adopt {
                            self.adopt_suggestion(i);
                        } else if self.tasks[i].pending_adopt {
                            self.log.emit(
                                &plugin,
                                None,
                                Level::Info,
                                format!(
                                    "插件建议了任务 {name}（{cron}），先列入「待采纳」、不调度；采纳后才会跑"
                                ),
                            );
                        }
                        // 迟到唤醒：这一拍该跑没跑（注册前就记下了），排回队首补跑
                        self.apply_missed(i);
                        self.remember(i);
                        self.persist_task(i);
                    }
                }
            }
            // handler 的名字已经在 JS 侧注册表里。这里建一条**手动任务**，
            // 否则只注册 handler、没注册 cron 的插件在界面上根本点不到。
            // 随后同名 register_cron 会把它升级成定时任务。
            Registration::Web { plugin } => {
                self.web.insert(plugin.clone());
                self.note_surface_async(&plugin);
            }
            Registration::Sidebar {
                plugin,
                title,
                order,
            } => {
                self.sidebar.insert(plugin.clone(), NavEntry { title, order });
                self.note_surface_async(&plugin);
            }
            Registration::Handler {
                plugin,
                name,
                budget_ms,
                paused,
                hidden,
            } => {
                if hidden {
                    if let Some(i) = self.find(&plugin, &name) {
                        self.tasks[i].hidden = true;
                    }
                }
                // 注册时就能说「这条默认暂停」（见 Task.force_paused 的注释）。
                if paused {
                    if let Some(i) = self.find(&plugin, &name) {
                        self.tasks[i].force_paused = true;
                        self.tasks[i].enabled = false;
                    }
                }
                if self.find(&plugin, &name).is_none() {
                    // 预算来自插件注册时的声明（0.4.1 起 register_handler 的第三个参数），
                    // 与 register_cron 同一钳法：长链路的手动任务在注册时就要说清楚。
                    let mut t = Task::manual(
                        plugin.clone(),
                        name.clone(),
                        budget_ms.clamp(1, max_budget_ms()),
                    );
                    t.force_paused = paused;
                    t.enabled = !paused;
                    t.hidden = hidden;
                    self.tasks.push(t);
                    // ⚠ 这里**不能** persist_task：它会 `remember`，把内存里 saved 的那份
                    // 用户状态（暂停/摘要/blockers/调度覆盖/提前量）换成刚建出来的默认值。
                    // 随后同名 register_cron 的 apply_saved 就读不回来了 ——
                    // 实测：热重载后暂停被恢复成「启用」、调度覆盖和摘要全丢。
                    // 手动任务本身不需要落库：它的状态是靠 set_job_* 落库的。
                }
            }
        }
    }

    fn persist_task(&mut self, idx: usize) {
        // 先同步内存里的 saved（下次注册/重启按它恢复），再落库。
        self.remember(idx);
        let t = &self.tasks[idx];
        let job = PersistJob {
            plugin: t.plugin.clone(),
            name: t.name.clone(),
            cron: t.cron.clone(),
            budget: t.budget_ms as i64,
            enabled: t.enabled,
            next: t.next_fire.timestamp_millis(),
            ov: t.override_expr.clone(),
            summary: t.summary.clone(),
            blockers: serde_json::to_string(&t.blockers).unwrap_or_else(|_| "[]".into()),
            // 只有面板改过的提前量才落库：插件注册给的是默认值，重启时应当以插件
            // 当时的注册为准（插件可能在两次启动之间改了 lead_ms）。
            lead: saved_lead(t.lead_override, t.lead_ms).map(|v| v as i64),
            // 墓碑时刻落库：重启、插件重载之后都要认它
            deleted_at: t.deleted_at,
            suggest_cron: t.base_cron.clone(),
            suggest_budget_ms: t.suggest_budget_ms as i64,
            suggest_lead_ms: t.suggest_lead_ms as i64,
            pending_adopt: t.pending_adopt,
            override_budget: t.override_budget.map(|v| v as i64),
        };
        let (p, n) = (job.plugin.clone(), job.name.clone());
        if self.persist.send(job).is_err() {
            self.log.emit(
                &p,
                None,
                Level::Warn,
                format!("任务 {n} 的状态没能落库（写通道已关闭）"),
            );
        }
    }

    /// 系统时钟往回跳了：把每条有计划的活任务按「现在」重新对齐，并说清楚。
    ///
    /// 不对齐的后果：`next_fire` 是算好的绝对时刻，回拨一小时它就跟着推后一小时，
    /// 任务静默停摆，而日志里什么都没有 —— 这是最难查的一类「面板好像卡住了」。
    fn on_clock_rolled_back(&mut self, was: DateTime<Local>, now: DateTime<Local>) {
        let back = (was - now).num_seconds();
        let mut fixed = 0usize;
        for i in 0..self.tasks.len() {
            if self.tasks[i].schedule.is_none() {
                continue;
            }
            self.tasks[i].realign(now);
            self.persist_task(i);
            fixed += 1;
        }
        self.log.emit(
            "panel",
            None,
            Level::Warn,
            format!(
                "检测到系统时间往回跳了 {back} 秒（{} → {}），已把 {fixed} 条任务按现在重新对齐；",
                was.format("%H:%M:%S"),
                now.format("%H:%M:%S")
            ) + "否则它们会按旧时刻静默等下去",
        );
        crate::alerts::global().push(
            "warn",
            "clock",
            format!("系统时间往回跳了 {back} 秒，任务已重新对齐（否则会静默停摆）"),
        );
    }
    /// 读配置里的空闲卸载秒数（0 = 关）。热生效：每一拍都重读，改配置不用重启。
    ///
    /// 之前默认 0（关）：那时界面插件本来就不在卸载范围内，开着也只是
    /// 卸掉不带界面的，收益小、风险大。现在「用到就装」补齐了（ensure_loaded），
    /// 卸掉谁都能自动回来，所以默认改 30 分钟 —— 内存是面板最贵的资源，
    /// 一个每天跑两次的插件没有理由 24 小时占着 JS 运行时。
    fn idle_unload_secs(&self) -> i64 {
        let text = self.config.snapshot();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        v.get("plugins")
            .and_then(|p| p.get("idle_unload_secs"))
            .and_then(|x| x.as_i64())
            .unwrap_or(IDLE_UNLOAD_DEFAULT_SECS)
    }

    /// 一拍空闲检查。返回这一拍卸掉了几个。
    fn idle_tick(&mut self) -> usize {
        let idle = self.idle_unload_secs();
        if idle <= 0 {
            return 0;
        }
        let now = Local::now().timestamp_millis();
        let names: Vec<String> = self.plugins.keys().cloned().collect();
        let mut n = 0;
        for name in names {
            // **有界面的插件也卸**。以前这里跳过 web/sidebar ——
            // 结果「闲时卸载」只对不带界面的插件生效，而占内存的恰恰是带界面的那几个。
            // 现在界面打开、接口调用都会走 ensure_loaded 自动装回来（静态文件照常从磁盘发，
            // 首屏不受影响），所以卸掉是安全的。
            //
            // 暂停的**也卸**。原来说「暂停 = 随时要用界面，只是别跑定时」，
            // 那是 ensure_loaded 之前的顾虑 —— 现在界面一调用就自动装回来，暂停不需要
            // 豁免（3030 上 shop 就是被这个例外钉在内存里的）。
            // 暂停插件的任务本来就不跑，它的 next_due 不该算进来（见下面的过滤）。
            let (busy, last) = match self.plugins.get(&name) {
                Some(l) => (l.busy, l.last_active),
                None => continue,
            };
            let suspended = self.suspended.contains(&name);
            let next_due = self
                .tasks
                .iter()
                .filter(|t| {
                    t.plugin == name
                        && t.enabled
                        && !t.pending_adopt
                        && t.schedule.is_some()
                        && t.deleted_at.is_none()
                        // 暂停的插件不会跑这些任务，别为它留着运行时
                        && !suspended
                })
                .map(|t| t.next_fire.timestamp_millis())
                .min();
            if !should_idle_unload(now, last, idle, busy, next_due, IDLE_WAKE_WINDOW_MS) {
                continue;
            }
            if let Some(l) = self.plugins.get(&name) {
                l.plugin.invocation().stop();
            }
            self.plugins.remove(&name);
            self.unloaded.insert(name.clone(), now);
            n += 1;
            // debug：用户看到的就是「同一句话一天刷好几遍」，而它回答的是
            // 「为什么现在没装」—— 排查时要点开 debug 才看，平时别占 info 的地。
            self.log.emit(
                &name,
                None,
                Level::Debug,
                format!("插件 {name} 空闲已卸载（省内存；到点前会自动装回来）"),
            );
        }
        n
    }

    /// 装上之后，把攒着的 job 状态写进去（见 `JobOp::SummaryAwait`）。
    ///
    /// 只在目标插件刚装好这一刻有意义：别的插件的挂起项保持不动。
    /// 目标任务已经不存在（插件改了任务名/删了任务）就丢掉 —— 一条过期的摘要没有价值，
    /// 留在队列里只会越攒越多。
    fn flush_await_job(&mut self, plugin: &str) {
        if self.await_job.is_empty() {
            return;
        }
        let ready: Vec<(String, String, JobOp)> = {
            let mut keep = Vec::new();
            let mut go = Vec::new();
            for (p, n, op) in std::mem::take(&mut self.await_job) {
                if p == plugin {
                    go.push((p, n, op));
                } else {
                    keep.push((p, n, op));
                }
            }
            self.await_job = keep;
            go
        };
        for (p, n, op) in ready {
            let Some(i) = self.find(&p, &n) else { continue };
            match op {
                JobOp::Summary(s) => self.tasks[i].summary = s,
                JobOp::Blockers(b) => self.tasks[i].blockers = b,
                // 其它变体不进这个队列（见 SetJobState 里只把 Await 两个推进来）
                _ => continue,
            }
            self.persist_task(i);
            self.log.emit(
                &p,
                None,
                Level::Debug,
                format!("任务 {n} 的摘要/条件补写成功（插件刚装好）"),
            );
        }
    }

    /// 兜底：**不信 `next_fire`**，直接问 cron「刚才那一拍是什么时候」。
    ///
    /// 为什么必须有它（2026-12-01 用户错过了直播奖励）：那天 10:30 那一拍没跑，
    /// 而内存里的 `next_fire` 已经是 15:30 —— 所有基于 `next_fire` 的检查（唤醒、
    /// 到点派发、落后提示）全都认为「还没到点」，于是不跑、不记、不喊。
    /// 只要 `next_fire` 被任何一条路径推后，这套逻辑就整体失明。
    ///
    /// 这里换成独立口径：`cron.next_base(now - 90s)` 就是「刚才应该跑的那一拍」。
    /// 如果它落在最近两分钟内、而这一拍从没派发过（`last_beat_fired` 比它早），
    /// 就**立刻补跑**并说明原因。晚一两分钟也远好过整天不跑。
    async fn catch_swallowed_beat(&mut self, now: DateTime<Local>) {
        if self.draining {
            return;
        }
        let now_ms = now.timestamp_millis();
        let mut todo: Vec<usize> = Vec::new();
        for i in 0..self.tasks.len() {
            let t = &self.tasks[i];
            if !t.enabled || t.deleted_at.is_some() || t.pending_adopt || t.tripped || t.in_flight {
                continue;
            }
            if self.suspended.contains(&t.plugin) {
                continue;
            }
            let Some(sc) = t.schedule.as_ref() else { continue };
            // 「刚才那一拍」：从 90 秒前算起的下一个理论时刻
            let Some(beat) = sc.next_base(now - ChronoDuration::seconds(90)) else {
                continue;
            };
            let beat_ms = beat.timestamp_millis();
            if beat_ms > now_ms || now_ms - beat_ms > 120_000 {
                continue; // 还没到，或者太久远（正常路径/补跑已经处理过）
            }
            // 这一拍跑过了吗？（给 lead_ms 提前派发留 5 分钟余量，避免重复跑）
            if t.last_beat_fired.is_some_and(|f| f >= beat_ms - 300_000) {
                continue;
            }
            todo.push(i);
        }
        for i in todo {
            let (p, n, beat) = (
                self.tasks[i].plugin.clone(),
                self.tasks[i].name.clone(),
                self.tasks[i].next_fire.format("%H:%M").to_string(),
            );
            // 先把这一拍对齐到「刚才那一拍」，再派发 —— 否则 dispatch 记的是旧时刻
            if let Some(sc) = self.tasks[i].schedule.as_ref() {
                if let Some(b) = sc.next_base(now - ChronoDuration::seconds(90)) {
                    self.tasks[i].base_fire = b;
                    self.tasks[i].next_fire = b;
                }
            }
            self.log.emit(
                &p,
                None,
                Level::Warn,
                format!(
                    "任务 {n} 刚才那一拍没跑（面板自己的下一拍是 {beat}，按 cron 早该跑了），现在补跑"
                ),
            );
            self.tasks[i].last_beat_fired = Some(self.tasks[i].next_fire.timestamp_millis());
            self.tasks[i].realign(now);
            self.persist_task(i);
            self.spawn_child(i, false, None).await;
        }
    }

    /// 对账：每条有计划的活任务的 `next_fire` 必须和 cron 算出来的下一拍对得上。
    ///
    /// 为什么要有它（2026-12-01）：mcloud-live 的「直播」（`30 10,15 * * *`）那天
    /// 10:30 那一拍**没跑，而且日志里一个字都没有** —— 没有 wake、没有 warn、没有 run。
    /// 事后能确认的只有：15:27 唤醒时它的下一拍是 15:30，也就是 10:30 在更早的某个
    /// 环节被推掉了，而面板对「下一拍」没有任何审计，事后无从复原。
    ///
    /// 这条检查把「静默」变成「一小时内说出来」：`next_fire` 比理论下一拍晚一小时以上
    /// 就是吞了一拍（抖动的上限是 30 分钟，正常不会差这么多）。
    fn audit_beats(&mut self, now: DateTime<Local>) {
        let now_ms = now.timestamp_millis();
        for i in 0..self.tasks.len() {
            let t = &self.tasks[i];
            if !t.enabled || t.deleted_at.is_some() || t.pending_adopt || t.tripped {
                continue;
            }
            let Some(sc) = t.schedule.as_ref() else { continue };
            let Some(nat) = sc.next_base(now) else { continue };
            let ahead = t.next_fire.timestamp_millis() - nat.timestamp_millis();
            if ahead <= 3_600_000 {
                continue;
            }
            let key = (t.plugin.clone(), t.name.clone());
            if self.beat_audit.get(&key).is_some_and(|last| now_ms - *last < 3_600_000) {
                continue;
            }
            self.beat_audit.insert(key, now_ms);
            let (p, n) = (t.plugin.clone(), t.name.clone());
            let (stored, nat) = (t.next_fire.format("%m-%d %H:%M").to_string(), nat.format("%m-%d %H:%M").to_string());
            self.log.emit(
                &p,
                None,
                Level::Warn,
                format!(
                    "任务 {n} 的下一拍是 {stored}，按 cron 算应该是 {nat}：中间那一拍没跑（面板没有它的运行记录）"
                ),
            );
        }
    }

    /// 把快到点的、已卸载的插件提前装回来（唤醒窗口 IDLE_WAKE_WINDOW_MS）。
    fn wake_unloaded(&mut self, now: DateTime<Local>) {
        if self.unloaded.is_empty() {
            return;
        }
        if self.plugins_dir.is_none() {
            return;
        }
        let now_ms = now.timestamp_millis();
        let names: Vec<String> = self.unloaded.keys().cloned().collect();
        for name in names {
            // 暂停的插件不会到点跑任务，别白装一次（界面调用会走 ensure_loaded）
            if self.suspended.contains(&name) {
                continue;
            }
            let next = self
                .tasks
                .iter()
                .filter(|t| {
                    t.plugin == name
                        && t.enabled
                        && !t.pending_adopt
                        && t.schedule.is_some()
                        && t.deleted_at.is_none()
                })
                .map(|t| t.next_fire.timestamp_millis())
                .min();
            let Some(next) = next else { continue };
            if self.waking.contains(&name) {
                // 装到一半：正常情况下 Loaded 一到就清掉。但装载没有超时保护
                // （插件顶层 await 可能永不返回），卡住时这个名字永远不删 ——
                // 这个插件从此再也不会被唤醒，任务静默丢拍。
                // 到点已经过去 STUCK_WAKE_MS 还卡着，就当它没在装，重来一次。
                if next <= now_ms && now_ms - next > STUCK_WAKE_MS {
                    self.waking.remove(&name);
                    self.log.emit(
                        &name,
                        None,
                        Level::Warn,
                        format!(
                            "插件 {name} 到点了还没装回来（唤醒卡了 {} 分钟），重新唤醒一次",
                            (now_ms - next) / 60_000
                        ),
                    );
                } else {
                    continue;
                }
            }
            if next > now_ms + IDLE_WAKE_WINDOW_MS {
                continue;
            }
            // 读盘在加载任务里做（actor 不碰文件 IO）。失败会走
            // Loaded 的 Err 分支，那里的错误日志和下面这个接收端都会喊。
                    self.waking.insert(name.clone());
            // 唤醒装载用的 reply 以前是**没人收**的（let (tx, _rx)）：装失败时
                    // 错误连日志都不会留 —— 线上表现为「这一拍没跑，而日志里一个字都没有」
                    // （2026-11-17 早上 mcloud-daily 就是这样）。这里挂个接收端，失败要喊。
                    let (tx, rx) = oneshot::channel();
            self.spawn_load(name.clone(), None, false, tx);
                    let log = self.log.clone();
                    let n = name.clone();
                    tokio::spawn(async move {
                        if let Err(e) = rx.await.unwrap_or(Ok(())) {
                            log.emit(
                                &n,
                                None,
                                Level::Error,
                                format!("插件 {n} 唤醒失败（{e}）：这一拍的定时任务没法跑"),
                            );
                        }
                    });
                    self.log.emit(
                        &name,
                        None,
                        Level::Info,
                        format!("插件 {name} 空转结束：下次到点前提前唤醒"),
                    );
                }
    }

    async fn fire_due(&mut self, now: DateTime<Local>) {
        if self.draining {
            return; // 不推进 next_fire：重启后欠下的那一拍还会补
        }
        // 对账：谁的「下一拍」比 cron 算出来的远了一小时以上，就说明中间有一拍被吞了。
        self.audit_beats(now);
        // 先把快到点的、已卸载的插件装回来。提前 3 分钟，够它读文件 + 跑顶层代码。
        self.wake_unloaded(now);
        // 按需加载的任务：到点了插件还是没装回来 —— **必须说出来**。
        // 正常情况 wake_unloaded 已经在窗口里把它装回来了；走到这里说明装失败/卡住了。
        // 以前这种任务是静默的：不跑、不记、next 顺延，用户只看到「今天怎么没跑」。
        for i in 0..self.tasks.len() {
            // 先把要用的东西取出来（下面要 &mut self 去发装载，不能再借着 t）
            let (lazy, plugin, name, at) = {
                let t = &self.tasks[i];
                (t.lazy, t.plugin.clone(), t.name.clone(), trigger_at(t))
            };
            let skip = {
                let t = &self.tasks[i];
                !lazy
                    || !t.enabled
                    || t.pending_adopt
                    || t.deleted_at.is_some()
                    || t.schedule.is_none()
                    || self.plugins.contains_key(&plugin)
            };
            if skip {
                continue;
            }
            if at > now {
                continue; // 还没到点：正常等唤醒
            }
            // 记账：这一拍「该跑没跑」。**无条件记**（哪怕只晚了 1 秒）——
            // 装回来后由 apply_missed 把它排回队首补跑一次，不依赖库里那份 next_at
            // 快照（注册与 Loaded 谁先到会改变结果，实测同一场景一次补跑成功、一次被吃掉）。
            self.missed.insert((plugin.clone(), name), at.timestamp_millis());
            // 到点了就装回来跑：不等「到点前 N 分钟」那个窗口（窗口只是提前量）。
            self.request_load(&plugin);
            // 喊不喊另说：正好在装、或者刚落点不到 1 分钟，给它装的时间，别制造噪音。
            if self.waking.contains(&plugin) || now - at < ChronoDuration::minutes(1) {
                continue;
            }
            if !should_note_behind(self.tasks[i].behind_noted, now) {
                continue;
            }
            self.tasks[i].behind_noted = Some(now);
            let (p, n, m) = (
                self.tasks[i].plugin.clone(),
                self.tasks[i].name.clone(),
                (now - trigger_at(&self.tasks[i])).num_minutes(),
            );
            self.log.emit(
                &p,
                None,
                Level::Warn,
                format!("任务 {n} 到点 {m} 分钟了，插件 {p} 还没装回来（按需加载没成功）；装回来后会补跑这一拍"),
            );
        }
        // 插件被暂停：到点也不跑，而且**不攒落后**（否则暂停一小时会攒出几十条「该跑没跑」）。
        // 直接把计划对齐到下一拍 —— 恢复后从下一拍开始，不补跑。
        if !self.suspended.is_empty() {
            for i in 0..self.tasks.len() {
                if !self.suspended.contains(&self.tasks[i].plugin) {
                    continue;
                }
                if self.tasks[i].schedule.is_some() && trigger_at(&self.tasks[i]) <= now {
                    self.tasks[i].realign(now);
                    self.persist_task(i);
                }
            }
        }
        // 到点的拍子：**不看运行时**。插件在不在内存、有没有在跑别的任务，都不影响这一拍
        // 是否发生 —— 它只是决定这个子进程什么时候被拉起来（见 spawn_child / 并发上限）。
        let due: Vec<usize> = self
            .tasks
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                t.enabled && !t.pending_adopt && t.schedule.is_some() && trigger_at(t) <= now
            })
            .map(|(i, _)| i)
            .collect();
        for i in due {
            // 同一插件串行：它还有进程在跑就等下一拍（任务仍是「到期」状态，不会丢拍）。
            if self.plugin_busy(&self.tasks[i].plugin) {
                continue;
            }
            // 先记「中间漏了几拍」：进程被挂起 / 机器休眠过才会有。补跑只补这一次，
            // 但少了几拍必须说出来（下面是「按现在的节拍继续」，不是「重放」）。
            if let Some(schedule) = self.tasks[i].schedule.clone() {
                let at = trigger_at(&self.tasks[i]);
                let missed = skipped_beats(&schedule, at, now);
                if missed > 0 {
                    let (p, n) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
                    self.log.emit(
                        &p,
                        None,
                        Level::Warn,
                        format!(
                            "任务 {n} 中间少了 {missed} 拍没跑（进程被挂起或机器休眠过？）已跳过，不补跑"
                        ),
                    );
                }
            }
            // blockers 非空只挡**定时**触发（手动运行是显式动作，照旧）。
            // 而且不能「攒着等就绪再补触发」：把计划直接对齐到下一次。
            if !self.tasks[i].blockers.is_empty() {
                let reasons = self.tasks[i].blockers.join("；");
                let (p, n) = (self.tasks[i].plugin.clone(), self.tasks[i].name.clone());
                self.log.emit(
                    &p,
                    None,
                    Level::Warn,
                    format!("任务 {n} 这次不跑：{reasons}"),
                );
                self.tasks[i].realign(now);
                self.persist_task(i);
                continue;
            }
            // 并发上限：满了就等这一拍（不丢，只是晚几秒起来）。
            while self.children.len() >= crate::config::max_concurrent() {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            // 计划线先走：这一拍「已发生」，无论子进程成败都不再重复触发。
            self.tasks[i].last_beat_fired = Some(self.tasks[i].next_fire.timestamp_millis());
            self.tasks[i].realign(now);
            self.persist_task(i);
            self.spawn_child(i, false, None).await;
        }
        // 兜底：**在正常派发之后**再查「刚才那一拍是不是真的没跑」。
        //
        // 放在前面的话，同一次 tick 里正常路径刚派发完、还没置 last_beat_fired，
        // 兜底会把它当成「漏了」再报一次（实测：准点跑的任务也留一条「现在补跑」）。
        self.catch_swallowed_beat(now).await;
        self.pump_oneoff().await;
    }

    /// 建 run 记录 → 置 run_id（日志归属）→ 派发。整段在 spawned task 里跑，
    /// 因为一次 invocation 可能长达 20 分钟，不能占着调度循环。
    /// `reply` 在 run_id 落地后才回，所以手动触发拿到的是真的 run id。
    /// 派发一次任务。
    ///
    /// **建 run 记录 + 回包都在这里（actor 里）做完，JS 只在 spawn 出去的任务里跑**。
    /// 为什么不是「全塞进 spawn」：建记录要 await 数据库，回包要唤醒 HTTP handler；
    /// 如果这些都在 spawned 任务里做，回包会把 handler 唤醒到**当前 worker 的 LIFO 槽位**，
    /// 而这个 worker 紧接着被 `while(true){}` 占住 —— handler 也跟着卡住。
    /// 实测：手动点「运行」在 JS 跑完（30s）之后才收到响应，界面看起来像卡死。
    /// 子进程结束：写结果、推进计划线、喊一声。
    fn finish_child(&mut self, run_id: i64, exit_code: Option<i32>, killed: bool) {
        let Some(child) = self.children.remove(&run_id) else {
            return; // 重复的 Finished（或重启前的旧 id）
        };
        let now = Local::now();
        // 令牌只活这一次运行。
        if let Some(t) = child.token.as_deref() {
            crate::runner::global().revoke(t);
        }
        let ok = exit_code == Some(0);
        let (status, err) = if ok {
            ("ok", None)
        } else if killed {
            ("error", Some(format!("超过预算被杀（退出码 {:?}）", exit_code)))
        } else {
            ("error", Some(format!("子进程退出码 {:?}", exit_code)))
        };
        // runs 行由子进程自己回填（它可能比这里先写）；这里只补没写的，避免覆盖真实原因。
        let (db, log) = (self.db.clone(), self.log.clone());
        let (st, e) = (status.to_string(), err.clone());
        let (plugin, task) = (child.plugin.clone(), child.task.clone());
        {
            let (p2, db2, log2) = (plugin.clone(), db, log);
            tokio::spawn(async move {
                let r = crate::runs::close_if_open(&db2, &log2, run_id, now.timestamp_millis(), &st, e).await;
                if let Err(err) = r {
                    log2.emit(&p2, Some(run_id), Level::Error, format!("回写运行记录失败: {err}"));
                }
            });
        }
        // 记账：这一拍是 ok 还是失败，只影响统计与熔断，不影响计划线（已经走过了）。
        if let Some(i) = self.find(&plugin, &task) {
            self.tasks[i].runs += 1;
            self.tasks[i].last_run = Some(now.timestamp_millis());
            self.tasks[i].last_error = err.clone();
            self.tasks[i].last_took_ms = Some(now.timestamp_millis() - child.started);
            if ok {
                self.tasks[i].consecutive_failures = 0;
                self.tasks[i].tripped = false;
                self.tasks[i].trips = 0;
            } else {
                self.tasks[i].consecutive_failures += 1;
                if self.tasks[i].consecutive_failures >= self.cfg.threshold {
                    self.tasks[i].tripped = true;
                    self.tasks[i].trips = self.tasks[i].trips.saturating_add(1);
                    self.tasks[i].consecutive_failures = 0;
                }
            }
            self.persist_task(i);
        }
        let took = (now.timestamp_millis() - child.started) / 1000;
        self.log.emit(
            &plugin,
            Some(run_id),
            if ok { Level::Info } else { Level::Warn },
            format!("任务 {task} {}（{took} 秒）", if ok { "完成" } else { "失败" }),
        );
    }
    /// 起一个一次性子进程跑这一拍（见 src/childrun.rs）。
    ///
    /// 顺序：先写 runs(pending) → 再 spawn → 记账。写库失败就只喊一声、不动计划线
    /// （下一拍 \(catch_swallowed_beat\) 会再来一次）。
    async fn spawn_child(&mut self, idx: usize, manual: bool, params: Option<Json>) {
        let t = &self.tasks[idx];
        let (plugin, task, handler, budget, lead) = (
            t.plugin.clone(),
            t.name.clone(),
            t.handler.clone().unwrap_or_else(|| t.name.clone()),
            t.budget_ms,
            t.lead_ms,
        );
        self.spawn_child_run(plugin, task, handler, budget, manual, params, lead)
            .await;
    }

    /// 起一个子进程跑「某插件的某个 handler」——定时任务与 `run_once` 共用这一条路。
    #[allow(clippy::too_many_arguments)]
    /// 捡 `oneoff` 表里的请求，一条起一个进程（受 `run.max_concurrent` 限制）。
    ///
    /// 由两处驱动：每秒的空闲拍（`Cmd::IdleTick`）与到点派发之后。
    /// 只靠 fire_due 的话，`run_once` 最坏要等 60 秒才被捡起来 —— 插件的
    /// 「后续步骤」等不起那么久。
    /// 这个插件现在有没有子进程在跑。
    ///
    /// **同一个插件同一时间只跑一个**：这是插件侧的硬假设 —— 它们把状态写成
    /// \`plugin-data/<名字>/state.json\` 这类文件，两个进程同时写就会互相踩
    /// （2026-12-04 现场：yangshipin 两个一次性调用同毫秒起进程，rename 的 tmp 文件被
    /// 对方先搬走 → ENOENT）。并发放在**插件之间**，插件内部保持串行。
    fn plugin_busy(&self, plugin: &str) -> bool {
        self.children.values().any(|c| c.plugin == plugin)
    }

    async fn pump_oneoff(&mut self) {
        while self.children.len() < crate::config::max_concurrent() {
            // 只挑「这个插件现在没在跑」的请求：忙的留在队列里，下一拍再捡。
            let busy: Vec<String> = self.children.values().map(|c| c.plugin.clone()).collect();
            match take_oneoff_excluding(&self.db, &busy).await {
                Ok(Some((id, plugin, handler, params, budget))) => {
                    self.log.emit(
                        &plugin,
                        None,
                        Level::Debug,
                        format!("一次性调用 {handler}（请求 #{id}）起一个进程"),
                    );
                    self.spawn_child_run(plugin, handler.clone(), handler, budget, false, params, 0)
                        .await;
                }
                Ok(None) => break,
                Err(e) => {
                    self.log.emit("panel", None, Level::Error, format!("读一次性调用请求失败: {e}"));
                    break;
                }
            }
        }
    }
    #[allow(clippy::too_many_arguments)]
    async fn spawn_child_run(
        &mut self,
        plugin: String,
        task: String,
        handler: String,
        budget: u64,
        manual: bool,
        params: Option<Json>,
        lead_ms: u64,
    ) {
        // 单测里**不起真进程**：`current_exe()` 那时是测试二进制，起出来只会是一堆噪音。
        // 真进程由 scripts/check-child-run.sh 端到端覆盖（那里有真二进制）。
        if cfg!(test) {
            return;
        }
        let started = Local::now().timestamp_millis();
        let evt = serde_json::json!({
            "task": task,
            "plugin": plugin,
            "manual": manual,
            "params": params.unwrap_or(Json::Null),
            "early": false,
            "lead_ms": lead_ms,
        });
        // 先落账：这一拍「已经发生」，之后无论进程怎么死都有记录。
        let run_id = match crate::runs::open(&self.db, &plugin, &task, started).await {
            Ok(id) => id,
            Err(e) => {
                self.log.emit(&plugin, None, Level::Error, format!("建运行记录失败（这一拍不派发，下一拍会重来）: {e}"));
                return;
            }
        };
        // 每个插件可以单独指定运行时（`plugins.runtime_llrt` 名单）：同步 API 在 Node
        // 里还没桥，用它的插件必须留 llrt。
        let cfg_text = self.config.snapshot();
        let cfg_json: Json = serde_json::from_str(&cfg_text).unwrap_or(Json::Null);
        let runtime = crate::config::runtime_for(&plugin, &cfg_json);
        // bun 先拒掉：它的模块解析钩子拦不住 `panel:host`（实测 1.3.13），
        // 与其让子进程报「Cannot find package 'panel:host'」，不如这里说清楚。
        if runtime == "bun" {
            self.log.emit(
                &plugin,
                Some(run_id),
                Level::Error,
                format!(
                    "插件 {plugin} 配的是 bun 运行时，但 bun 拦不住 `panel:host` 的模块解析（实测 1.3.13）：请改成 node 或 llrt"
                ),
            );
            return;
        }

        self.log.emit(
            &plugin,
            Some(run_id),
            Level::Debug,
            format!("选运行时 {runtime}（任务 {task}）"),
        );
        let node_dir = if runtime == "llrt" {
            None
        } else {
            match crate::runner::materialize(&self.data_dir) {
                Ok(d) => Some(d),
                Err(e) => {
                    self.log.emit(&plugin, Some(run_id), Level::Error, format!("准备 node runner 失败（改用 llrt）: {e}"));
                    None
                }
            }
        };
        let token = node_dir.as_ref().map(|_| crate::runner::global().issue(&plugin, run_id));
        let child = ChildRun {
            plugin: plugin.clone(),
            task: task.clone(),
            handler: handler.clone(),
            token: token.clone(),
            started,
        };
        self.children.insert(run_id, child.clone());
        let tx = self.tx.clone();
        let log = self.log.clone();
        let bin = std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("panel"));
        let evt_text = evt.to_string();
        tokio::spawn(async move {
            // 两个运行时的命令形状不同，但契约一样：argv + env + 退出码。
            let mut cmd = match (&node_dir, &token) {
                (Some(dir), Some(tok)) => {
                    let mut c = tokio::process::Command::new(crate::config::runtime_bin(&cfg_json, &runtime));
                    c.arg("--import")
                        .arg(dir.join("loader.mjs"))
                        .arg(dir.join("run.mjs"))
                        .arg(&child.plugin)
                        .arg(&child.handler)
                        .arg(run_id.to_string())
                        .arg(&evt_text)
                        .env("PANEL_RUN_TOKEN", tok)
                        .env("PANEL_RUN_ID", run_id.to_string())
                        .env("PANEL_PLUGIN", &child.plugin)
                        .env(
                            "PANEL_HOST_URL",
                            std::env::var("PANEL_HOST_URL")
                                .unwrap_or_else(|_| "http://127.0.0.1:8787".to_string()),
                        );
                    c
                }
                _ => {
                    let mut c = tokio::process::Command::new(&bin);
                    c.arg("__run")
                        .arg(&child.plugin)
                        .arg(&child.handler)
                        .arg(run_id.to_string())
                        .arg(&evt_text);
                    c
                }
            };
            cmd.env("PANEL_CHILD_TASK", &child.task)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            let mut spawned = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    log.emit(&child.plugin, Some(run_id), Level::Error, format!("起子进程失败: {e}"));
                    let _ = tx.send(Cmd::ChildFinished { run_id, exit_code: None, killed: false });
                    return;
                }
            };
            // 超预算就杀：子进程自己也有 interrupt handler，但那条只在回到解释器循环时才生效。
            // 两个运行时的失败原因都在 stderr 里（node 的栈、llrt 的报错），必须收下来：
            // 只报「退出码 1」等于让用户去猜。
            let mut err_pipe = spawned.stderr.take();
            let err_task = tokio::spawn(async move {
                let mut buf = Vec::new();
                if let Some(mut e) = err_pipe.take() {
                    use tokio::io::AsyncReadExt;
                    let _ = e.read_to_end(&mut buf).await;
                }
                buf
            });
            let waited = tokio::time::timeout(
                std::time::Duration::from_millis(budget),
                spawned.wait(),
            )
            .await;
            let (exit_code, killed) = match waited {
                Ok(Ok(st)) => (st.code(), false),
                Ok(Err(e)) => {
                    log.emit(&child.plugin, Some(run_id), Level::Warn, format!("等子进程失败: {e}"));
                    (None, false)
                }
                Err(_) => {
                    let _ = spawned.start_kill();
                    let _ = spawned.wait().await;
                    (None, true)
                }
            };
            let stderr_tail = err_task
                .await
                .ok()
                .map(|b| String::from_utf8_lossy(&b).trim().to_string())
                .filter(|t| !t.is_empty())
                .map(|t| if t.len() > 2000 { t[t.len() - 2000..].to_string() } else { t });
            if let Some(t) = stderr_tail.as_deref() {
                if exit_code != Some(0) {
                    log.emit(&child.plugin, Some(run_id), Level::Error, format!("子进程报错: {t}"));
                }
            }
            let _ = tx.send(Cmd::ChildFinished { run_id, exit_code, killed });
        });
    }
    async fn dispatch(
        &mut self,
        idx: usize,
        manual: bool,
        params_override: Option<Json>,
        reply: Option<oneshot::Sender<Result<StartOutcome, String>>>,
    ) {
        let (plugin_name, task_name, handler_name, budget, early, lead_ms, params) = {
            let t = &self.tasks[idx];
            (
                t.plugin.clone(),
                t.name.clone(),
                // 一次性调用的任务名可能带 #2 后缀，但 handler 是插件给的那个名字
                t.handler.clone().unwrap_or_else(|| t.name.clone()),
                t.budget_ms,
                Local::now() < t.next_fire,
                t.lead_ms,
                // 这一次的 params 覆盖优先（界面「只跑这个号」：同一个 handler 换参数）
                params_override
                    .clone()
                    .or_else(|| t.params.clone())
                    .unwrap_or(Json::Null),
            )
        };
        // 定时派发（reply = None，且不是一次性调用）**不看运行时**：它走一次性子进程，
        // 插件在不在内存都无所谓。
        //
        // **定时派发走一次性子进程**，插件在不在内存都无所谓；
        // 手动派发（人点的、以及从队列里放出来的手动运行）仍在面板进程里跑 ——
        // 它需要插件已加载，而且用户就盯着那一下的结果。
        if !manual {
            self.spawn_child(idx, false, params_override).await;
            return;
        }
        let blocked = match self.plugins.get(&plugin_name) {
            None => Some(format!("插件未加载: {plugin_name}")),
            Some(l) if l.busy => Some(format!("{plugin_name} 还有任务在跑，本次跳过")),
            Some(_) => None,
        };
        if let Some(e) = blocked {
            if let Some(r) = reply {
                let _ = r.send(Err(e));
            }
            return;
        }

        // 手动点「运行」时先看一眼 JS 通道有没有空位：没有就立刻回绝。
        // 排队的话 HTTP 请求要一直挂着（实测 9 个并发死循环时 8 个请求挂到 20s 超时），
        // 界面上看起来就是「点了没反应」。定时派发（reply 为 None）没人在等，照旧排队。
        let mut reply = reply;
        let manual_slot = match reply.as_ref() {
            None => None,
            Some(_) => match crate::jsslots::try_acquire() {
                Some(p) => Some(p),
                None => {
                    if let Some(r) = reply.take() {
                        let _ = r.send(Err(format!(
                            "JS 执行通道已满（同时最多 {} 段），等前面的跑完再点",
                            crate::jsslots::limit()
                        )));
                    }
                    return;
                }
            },
        };

        let started = Local::now().timestamp_millis();
        // **先占位，再 await**：`runs::open` 是这一路第一个挂起点，占位放在它后面的话，
        // 任何能在挂起期间再次走到这里的调用都会重复派发（同一毫秒两条 run、插件跑两遍）。
        // 目前所有调用都在同一个 actor 里、理论上是串行的 —— 但把「检查与占位」做成
        // 不可分割的一段，才是这条不变量该有的写法（2026-11-30 复查）。
        self.tasks[idx].in_flight = true;
        self.tasks[idx].manual_in_flight = manual;
        self.tasks[idx].last_beat_fired = Some(self.tasks[idx].next_fire.timestamp_millis());
        self.tasks[idx].run_started = Some(started);
        self.plugins.get_mut(&plugin_name).unwrap().busy = true;
        // 建 run 记录：失败就回滚占位、别派发（没有记录的成功等于没发生过）。
        let run_id = crate::runs::open(&self.db, &plugin_name, &task_name, started).await;
        let run_id = match run_id {
            Ok(id) => id,
            Err(e) => {
                self.tasks[idx].in_flight = false;
                self.tasks[idx].run_started = None;
                if let Some(l) = self.plugins.get_mut(&plugin_name) {
                    l.busy = false;
                }
                self.log.emit(&plugin_name, None, Level::Error, e.clone());
                if let Some(r) = reply {
                    let _ = r.send(Err(e));
                }
                return;
            }
        };
        // 回包在**这里**发：调用方拿到 run_id 就能去轮询，不用等 JS 跑完。
        if let Some(r) = reply {
            let _ = r.send(Ok(StartOutcome::Started { run_id }));
        }

        let plugin = self.plugins[&plugin_name].plugin.clone();
        let log = self.log.clone();
        let tx = self.tx.clone();
        let inv = plugin.invocation();

        tokio::spawn(async move {
            // 抢一个 JS 执行名额。手动的已经在上面抢到了；定时派发的在这里排队 ——
            // 排队时 run 记录已经存在，界面上看得出「这条在等」，不是一片空白。
            //
            // 没有这道闸会怎样：10 核机器 12 个死循环 handler 能把 10 个 worker 全占满
            // 30 秒，`/api/state` 直接连不上（实测）。
            let slot = match manual_slot {
                Some(p) => p,
                None => match crate::jsslots::try_acquire() {
                    Some(p) => p,
                    None => {
                        log.emit(
                            &plugin_name,
                            Some(run_id),
                            Level::Info,
                            format!(
                                "任务 {task_name} 排队中（同时最多 {} 段 JS，等前面的跑完）",
                                crate::jsslots::limit()
                            ),
                        );
                        match crate::jsslots::acquire().await {
                            Some(p) => p,
                            None => {
                                let _ = tx.send(Cmd::Finished {
                                    plugin: plugin_name,
                                    task: task_name,
                                    run_id,
                                    error: Some("拿不到 JS 执行名额".to_string()),
                                });
                                return;
                            }
                        }
                    }
                },
            };

            // run_id 必须在派发**之前**置好：日志在 op 边界上读它做归属。
            inv.run_id
                .store(run_id, std::sync::atomic::Ordering::SeqCst);
            let evt = serde_json::json!({
                "task": task_name,
                "plugin": plugin_name,
                "manual": manual,
                "run_id": run_id,
                // 注册时给的参数原样交回；没给是 null（JSON 里没有 undefined）。
                "params": params,
                // 提前唤醒（lead_ms）时为 true：插件据此知道「还没到点，是让插件先准备」。
                "early": early,
                "lead_ms": lead_ms
            });
            let error = crate::engine::catch_panic(plugin.dispatch(&handler_name, &evt, budget))
                .await
                .err();
            // 先还名额再收尾：收尾要写库/发通知，不该占着 JS 通道。
            drop(slot);
            inv.run_id
                .store(-1, std::sync::atomic::Ordering::SeqCst);
            let _ = tx.send(Cmd::Finished {
                plugin: plugin_name,
                task: task_name,
                run_id,
                error,
            });
        });
    }

    /// 派发一次 web 调用：占住执行位，跑完发 `WebDone`。
    fn start_web(
        &mut self,
        plugin: String,
        handler: String,
        evt: serde_json::Value,
        budget_ms: u64,
        reply: oneshot::Sender<Result<Option<serde_json::Value>, String>>,
    ) {
        let Some(l) = self.plugins.get_mut(&plugin) else {
            let _ = reply.send(Err(format!("插件未加载: {plugin}")));
            return;
        };
        let p = l.plugin.clone();
        l.busy = true;
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let out = crate::engine::catch_panic(p.call_json(&handler, &evt, budget_ms)).await;
            let _ = reply.send(out);
            let _ = tx.send(Cmd::WebDone { plugin });
        });
    }

    /// 执行位空出来之后，把队列里第一个（没过期的）派出去。
    fn pump_web(&mut self, plugin: &str) {
        if self.draining {
            if let Some(q) = self.web_q.remove(plugin) {
                for item in q {
                    let _ = item.reply.send(Err(format!(
                        "{plugin} 正在更新，暂不接收插件界面请求"
                    )));
                }
            }
            return;
        }
        loop {
            // 还占着（比如刚派出去的那次自己又排队了）：等下一次 WebDone。
            if self.plugins.get(plugin).map(|l| l.busy).unwrap_or(true) {
                return;
            }
            let item = match self.web_q.get_mut(plugin) {
                Some(q) => q.pop_front(),
                None => return,
            };
            let Some(item) = item else { return };
            if self.web_q.get(plugin).map(|q| q.is_empty()).unwrap_or(false) {
                self.web_q.remove(plugin);
            }
            if item.deadline < std::time::Instant::now() {
                let _ = item.reply.send(Err(format!(
                    "{plugin} 正忙（排队 {}s 没轮到），稍后再试",
                    WEB_QUEUE_MS / 1000
                )));
                continue;
            }
            self.start_web(
                plugin.to_string(),
                item.handler,
                item.evt,
                item.budget_ms,
                item.reply,
            );
            return;
        }
    }
    fn finish(&mut self, plugin: &str, task: &str, run_id: i64, error: Option<String>) {
        if let Some(l) = self.plugins.get_mut(plugin) {
            l.busy = false;
        }
        // 任务跑完，执行位空出来了：界面那边排着的请求可以走了
        self.pump_web(plugin);
        let now = Local::now();
        let was_tripped = self
            .find(plugin, task)
            .map(|i| self.tasks[i].tripped)
            .unwrap_or(false);
        // 被主动停掉（重载/卸载）不算任务失败：不计熔断、不发「任务失败」通知。
        let cancelled = error.as_deref().map(cancelled).unwrap_or(false);
        // 落库/日志里都换成给人看的说法（`Error: AbortError: invocation 已停止` 太开发者了）。
        // 「人点的停止」和「重载/卸载顺手停的」说法必须不同：后者会让人去查是谁卸载了插件。
        let by_hand = self
            .plugins
            .get(plugin)
            .map(|l| l.plugin.invocation().stopped_by_hand())
            .unwrap_or(false);
        let error = if cancelled {
            Some(cancel_text(by_hand))
        } else {
            error
        };
        if let Some(i) = self.find(plugin, task) {
            self.tasks[i].in_flight = false;
            let manual = self.tasks[i].manual_in_flight;
            self.tasks[i].manual_in_flight = false;
            self.tasks[i].advance(
                &self.cfg,
                now,
                if cancelled { None } else { error.clone() },
                manual,
            );
            self.persist_task(i);
        }
        if cancelled {
            self.log.emit(
                plugin,
                None,
                Level::Warn,
                format!(
                    "任务 {task} 被中止（{}），这次不算失败",
                    if by_hand {
                        "人点了停止"
                    } else {
                        "插件被重载或卸载"
                    }
                ),
            );
        }
        // 失败和「刚刚熔断」都要通知：面板是没人的时候在跑东西的地方，
        // 只把错误写进日志等于默认有人会去翻。
        // 内部运行（一次性调用 / hidden 任务）是插件自己的实现细节：
        // 成功不记（见下），失败**进铃铛但不推送** —— 央视频 8 个号各挂一次就是 8 条推送
        // （现场：ServerChan 被灌满）。留痕可查，不打扰。
        let internal = self
            .find(plugin, task)
            .map(|i| self.tasks[i].hidden)
            .unwrap_or(false);
        if let Some(e) = error.as_ref().filter(|_| !cancelled) {
            crate::notify::record_bg(
                self.db.clone(),
                self.log.clone(),
                self.config.clone(),
                crate::notify::Notice {
                    push: !internal,
                    event: "task_fail",
                    level: "error",
                    plugin: plugin.to_string(),
                    task: Some(task.to_string()),
                    run_id: (run_id >= 0).then_some(run_id),
                    title: format!("任务 {task} 失败"),
                    body: e.clone(),
                },
            );
        }
        // 成功也通知：有人只想「跑完通知一声」，或者只订某个插件的每次运行。
        // 但成功是高频事件，**先问一句有没有人订阅**再记 —— 否则每次运行都往铃铛表塞一条，
        // 500 条上限几天就滚完，真故障反而被挤掉。
        //
        // 内部运行成功**根本不记**：同上，它们是实现细节。
        if error.is_none()
            && !cancelled
            && !internal
            && crate::notify::wants_event(&self.config, "task_ok", plugin)
        {
            // ⚠ 用收尾时算好的时长，不要用 `now - last_run`：后者在 advance 里刚被
            //   刷成本次完成时刻，减出来永远是 0.0 秒（2026-11-16 现场）。
            let took = self
                .find(plugin, task)
                .and_then(|i| self.tasks[i].last_took_ms);
            let body = match took {
                Some(ms) => format!("任务 {task} 用时 {:.1} 秒，正常结束", ms as f64 / 1000.0),
                None => format!("任务 {task} 正常结束"),
            };
            crate::notify::record_bg(
                self.db.clone(),
                self.log.clone(),
                self.config.clone(),
                crate::notify::Notice {
                    push: true,
                    event: "task_ok",
                    level: "info",
                    plugin: plugin.to_string(),
                    task: Some(task.to_string()),
                    run_id: (run_id >= 0).then_some(run_id),
                    title: format!("任务 {task} 成功"),
                    body,
                },
            );
        }
        let now_tripped = self
            .find(plugin, task)
            .map(|i| self.tasks[i].tripped)
            .unwrap_or(false);
        if now_tripped && !was_tripped {
            crate::notify::record_bg(
                self.db.clone(),
                self.log.clone(),
                self.config.clone(),
                crate::notify::Notice {
                    push: true,
                    event: "circuit",
                    level: "error",
                    plugin: plugin.to_string(),
                    task: Some(task.to_string()),
                    run_id: None,
                    title: format!("任务 {task} 已熔断"),
                    body: "连续失败达到阈值，已暂停派发；检查完可以手动恢复".to_string(),
                },
            );
        }
        if let Some(e) = error.as_ref().filter(|_| !cancelled) {
            self.log.emit(
                plugin,
                (run_id >= 0).then_some(run_id),
                Level::Error,
                format!("任务 {task} 失败: {e}"),
            );
        }
        if run_id < 0 {
            return;
        }
        // 被重载/卸载打断的那次单独记 `cancelled`：它**不是失败**（不计熔断、不发通知），
        // 但以前和真失败一样记成 `error`，于是界面「只看失败」把它算进去、列表里也是红的。
        let (status, ended) = (
            if cancelled {
                "cancelled"
            } else if error.is_some() {
                "error"
            } else {
                "ok"
            },
            now.timestamp_millis(),
        );
        let db = self.db.clone();
        let log = self.log.clone();
        tokio::spawn(async move {
            if let Err(e) = crate::runs::close(&db, &log, run_id, ended, status, error).await {
                log.emit("panel", Some(run_id), Level::Warn, format!("收尾运行记录失败: {e}"));
            }
        });
    }
}

#[cfg(test)]
#[path = "scheduler_tests.rs"]
mod tests;
/// 插件能不能动这条任务：自己的，或者**同组**（插件名第一个 -/_ 之前那段相同）。
///
/// 这是便利边界，不是安全边界 —— 插件本身是可信代码（见 docs/host-api.md）。
pub fn may_touch(caller: &str, target_plugin: &str) -> bool {
    caller == target_plugin || group(caller) == group(target_plugin)
}

fn group(p: &str) -> &str {
    p.split(['-', '_']).next().unwrap_or(p)
}
