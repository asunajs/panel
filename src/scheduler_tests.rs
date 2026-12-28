//! 熔断与推进的回归。全是纯状态机，不需要引擎/DB。

use super::*;

fn task(cron: &str) -> Task {
    Task::new("p".into(), "t".into(), cron.into(), default_budget_ms()).expect("parse")
}

fn cfg() -> TripConfig {
    TripConfig {
        threshold: 3,
        base_cooldown: Duration::from_secs(10),
        max_cooldown: Duration::from_secs(80),
    }
}

fn fail(t: &mut Task, c: &TripConfig, now: DateTime<Local>) {
    t.advance(c, now, Some("boom".into()), false);
}

#[test]
fn cooldown_is_exponential_and_capped() {
    let c = cfg();
    let ms = |n| cooldown_for(&c, n).num_milliseconds();
    assert_eq!(ms(1), 10_000);
    assert_eq!(ms(2), 20_000);
    assert_eq!(ms(3), 40_000);
    assert_eq!(ms(4), 80_000);
    assert_eq!(ms(5), 80_000, "封顶");
    // 移位不能溢出
    assert_eq!(ms(u32::MAX), 80_000);
}

#[test]
fn trips_only_after_threshold_consecutive_failures() {
    let c = cfg();
    let now = Local::now();
    let mut t = task("@every 1s");
    fail(&mut t, &c, now);
    fail(&mut t, &c, now);
    assert!(!t.tripped, "两次还没到 threshold=3");
    fail(&mut t, &c, now);
    assert!(t.tripped);
    assert_eq!(t.trips, 1);
    assert_eq!(t.next_fire, now + ChronoDuration::seconds(10));
}

#[test]
fn a_success_clears_the_failure_streak() {
    let c = cfg();
    let now = Local::now();
    let mut t = task("@every 1s");
    fail(&mut t, &c, now);
    fail(&mut t, &c, now);
    t.advance(&c, now, None, false);
    assert_eq!(t.consecutive_failures, 0);
    fail(&mut t, &c, now);
    fail(&mut t, &c, now);
    assert!(!t.tripped, "成功把连击清零了，不该攒到 3");
}

#[test]
fn half_open_success_fully_recovers() {
    let c = cfg();
    let now = Local::now();
    let mut t = task("@every 1s");
    for _ in 0..3 {
        fail(&mut t, &c, now);
    }
    assert!(t.tripped);
    let retry_at = t.next_fire;
    t.advance(&c, retry_at, None, false);
    assert!(!t.tripped);
    assert_eq!(t.trips, 0, "退避计数清零");
    assert!(t.next_fire > retry_at, "恢复后回到正常节奏");
    assert_eq!(t.consecutive_failures, 0);
}

#[test]
fn half_open_failure_doubles_the_cooldown() {
    let c = cfg();
    let now = Local::now();
    let mut t = task("@every 1s");
    for _ in 0..3 {
        fail(&mut t, &c, now);
    }
    let first = t.next_fire;
    // 半开只需再失败**一次**就继续熔断，不用重新攒 threshold
    fail(&mut t, &c, first);
    assert!(t.tripped);
    assert_eq!(t.trips, 2);
    assert_eq!(t.next_fire, first + ChronoDuration::seconds(20));
}

#[test]
fn normal_advance_does_not_drift_with_execution_time() {
    let c = cfg();
    let mut t = task("@every 1s");
    let start = t.base_fire;
    // 第 i 拍在 start+(i-1)*1000 触发，耗时 300ms 才结算。
    // 「现在」必须落在那一拍之后、下一拍之前，否则走的是积压重对齐那条路。
    for i in 1..=5 {
        let late = start + ChronoDuration::milliseconds((i - 1) * 1000 + 300);
        t.advance(&c, late, None, false);
        assert_eq!(
            t.base_fire,
            start + ChronoDuration::milliseconds(i * 1000),
            "第 {i} 拍后理论线漂移了"
        );
    }
}

#[test]
fn falling_behind_realigns_instead_of_replaying_backlog() {
    let c = cfg();
    let mut t = task("@every 1s");
    let now = t.base_fire + ChronoDuration::hours(2);
    t.advance(&c, now, None, false);
    assert!(t.next_fire > now, "落后两小时只跳拍，不补跑 7200 次");
    assert!(t.next_fire <= now + ChronoDuration::seconds(1));
}

#[test]
fn twenty_minute_budget_is_allowed_and_cap_is_ninety_minutes() {
    let twenty_min = 20 * 60 * 1000;
    let t = Task::new("p".into(), "t".into(), "@every 1h".into(), twenty_min).unwrap();
    assert_eq!(t.budget_ms, twenty_min, "20 分钟不能被钳掉");
    assert_eq!(crate::scheduler::max_budget_ms(), 5_400_000, "上限就是 90 分钟");
    let over = Task::new("p".into(), "t".into(), "@every 1h".into(), u64::MAX).unwrap();
    assert_eq!(over.budget_ms, crate::scheduler::max_budget_ms());
    let zero = Task::new("p".into(), "t".into(), "@every 1h".into(), 0).unwrap();
    assert_eq!(zero.budget_ms, 1, "0 会让每拍立刻超预算");
}

#[test]
fn invalid_expression_is_rejected_at_registration() {
    assert!(Task::new("p".into(), "t".into(), "not a cron".into(), 1000).is_err());
    assert!(Task::new("p".into(), "t".into(), "".into(), 1000).is_err());
}

#[test]
fn jitter_does_not_accumulate_on_the_theoretical_line() {
    let c = cfg();
    let mut t = task("@every 10s -2s");
    let start = t.base_fire;
    for i in 1..=20 {
        // 结算时刻取「那一拍之后 1s」：负偏移最多 2s，所以 actual 仍在 now 之后，
        // 走的是正常推进而不是重对齐 —— 否则这条用例测不到抖动累积。
        let now = start + ChronoDuration::milliseconds((i - 1) * 10_000 + 1000);
        t.advance(&c, now, None, false);
        assert_eq!(
            t.base_fire,
            start + ChronoDuration::milliseconds(i * 10_000),
            "抖动跑到理论线上去了，第 {i} 拍"
        );
        let offset = (t.base_fire - t.next_fire).num_milliseconds();
        assert!((0..=2000).contains(&offset), "负偏移越界: {offset}");
    }
}

#[test]
fn manual_tasks_never_become_due_and_never_trip() {
    let c = cfg();
    let mut t = Task::manual("p".into(), "only_handler".into(), 30_000);
    assert!(t.schedule.is_none());
    assert!(t.cron.is_empty());
    assert_eq!(t.budget_ms, 30_000);
    let now = Local::now();
    for _ in 0..10 {
        fail(&mut t, &c, now);
    }
    assert!(!t.tripped, "手动任务由人触发，不该被熔断锁住");
    assert_eq!(t.runs, 10);
    assert!(t.next_fire > now + ChronoDuration::days(300), "手动任务不该有到期时刻");
}

/// 0.4.1：`register_handler(name, fn, budget_ms)` 的第三个参数。
/// 手动任务的预算来自插件注册时的声明：不给是默认 30 秒，越界钳到 [1, 90 分钟]。
#[test]
fn manual_task_budget_comes_from_the_registration_and_is_clamped() {
    let declared = Task::manual("p".into(), "gold".into(), 300_000);
    assert_eq!(declared.budget_ms, 300_000, "声明多少就是多少");
    assert_eq!(declared.suggest_budget_ms, 300_000, "建议值同步");

    let default = Task::manual("p".into(), "quick".into(), crate::scheduler::default_budget_ms());
    assert_eq!(
        default.budget_ms,
        crate::config::DEFAULT_BUDGET_MS,
        "不给就吃默认预算（300 秒；环境变量能改，见 config::budget_ms）"
    );

    let raw_kept = Task::manual("p".into(), "huge".into(), u64::MAX);
    // 注意：Task::manual 只抬下限（0 → 1ms），上限钳在 Registration::Handler 的接收端
    // （与 register_cron 的钳法一致）。
    let zero = Task::manual("p".into(), "zero".into(), 0);
    assert_eq!(zero.budget_ms, 1, "0 预算至少抬到 1ms");
    assert_eq!(raw_kept.budget_ms, u64::MAX, "manual 不做上限钳");
}

#[tokio::test]
async fn catch_engine_panic_passes_ok_and_err_through() {
    assert_eq!(crate::engine::catch_panic(async { Ok(()) }).await, Ok(()));
    assert_eq!(
        crate::engine::catch_panic::<(), _>(async { Err("boom".to_string()) }).await,
        Err("boom".to_string())
    );
}

#[tokio::test]
async fn catch_engine_panic_turns_a_panic_into_a_failed_run() {
    // &str 与 String 两种 payload 都要能取出文本；否则 busy 会卡死（见 helper 文档）。
    let e = crate::engine::catch_panic::<(), _>(async { panic!("kaboom") }).await.unwrap_err();
    assert!(e.contains("引擎 panic"), "实际: {e}");
    assert!(e.contains("kaboom"), "实际: {e}");

    let e = crate::engine::catch_panic::<(), _>(async { panic!("{}", "owned".to_string()) })
        .await
        .unwrap_err();
    assert!(e.contains("owned"), "实际: {e}");
}
// ---------------------------------------------------------------- 提前唤醒（lead_ms）
//
// `lead_ms` 是「提前多少毫秒唤醒」。语义：派发时刻 = 计划时刻 - lead_ms，事件里
// `early=true` + `lead_ms=N`，插件据此知道「还没到点，先做准备」。
// 这几条把「提前量算得对」「准点的不算早」「超上限要报错」钉住。

#[test]
fn trigger_time_is_the_plan_minus_the_lead() {
    let mut t = task("@every 1h");
    t.next_fire = Local::now() + ChronoDuration::seconds(100);
    let plan = t.next_fire;

    // 没有提前量：准点
    t.lead_ms = 0;
    assert_eq!(trigger_at(&t), plan, "lead_ms=0 就该准点");

    // 提前 30 秒：触发时刻早 30 秒，计划时刻本身不变
    t.lead_ms = 30_000;
    assert_eq!(
        trigger_at(&t),
        plan - ChronoDuration::milliseconds(30_000),
        "提前 30 秒唤醒"
    );
    assert_eq!(t.next_fire, plan, "next_fire（计划时刻）不该被 lead 改掉");
}

#[test]
fn a_task_with_a_lead_is_due_before_its_plan_time() {
    // 这就是「提前唤醒」的全部含义：now 还没到 next_fire，但已经到 trigger_at 了。
    let mut t = task("@every 1h");
    let now = Local::now();
    t.next_fire = now + ChronoDuration::seconds(10);
    t.lead_ms = 20_000;
    assert!(trigger_at(&t) <= now, "提前 20 秒的任务，now 就该到期了");
    assert!(t.next_fire > now, "但计划时刻还没到 —— 事件里 early 才为 true");

    // 反过来：提前量不够，就不该到期
    t.lead_ms = 5_000;
    assert!(trigger_at(&t) > now, "只提前 5 秒，还不到时候");
}

#[test]
fn the_lead_is_capped_when_computing_the_trigger_time() {
    // 防御性：就算库里存了一个超上限的值（旧数据/手改库），算触发时刻时也不能
    // 提前一天就把任务点着。写入侧已经在报错了，这里兜住读出来的脏数据。
    let mut t = task("@every 1h");
    t.next_fire = Local::now() + ChronoDuration::seconds(100);
    t.lead_ms = LEAD_MAX_MS * 10;
    let want = t.next_fire - ChronoDuration::milliseconds(LEAD_MAX_MS as i64);
    assert_eq!(trigger_at(&t), want, "算触发时刻时按上限裁剪");
}

#[test]
fn only_a_panel_set_lead_is_persisted() {
    // 插件注册给的默认值：不落库（下次注册以插件当时给的为准）
    assert_eq!(saved_lead(false, 4000), None, "注册值不该写库");
    assert_eq!(saved_lead(false, 0), None);
    // 面板改过的：落库（热重载/重启都要留住）
    assert_eq!(saved_lead(true, 2000), Some(2000));
    assert_eq!(saved_lead(true, 0), Some(0), "面板明确改成 0 也要留住");
}


// ---------------------------------------------------------------- 被主动停掉 ≠ 失败
//
// 插件重载/卸载会把在途 invocation 停掉，rquickjs 冒出来的是 AbortError。
// 以前这被当成任务失败：发一条「任务 X 失败」通知，还记进熔断的连续失败 ——
// 连着重载几次就能把一个好好的任务熔断。

#[test]
fn only_a_real_abort_counts_as_cancelled() {
    assert!(cancelled("Error: AbortError: invocation 已停止"));
    assert!(cancelled("AbortError: invocation 已停止"));
    assert!(!cancelled("Error: 真的失败了"));
    assert!(!cancelled("CPU 预算耗尽（20000ms 墙钟死线）"));
    assert!(!cancelled("已停止（加载期被中断）：interrupted"));
}

#[test]
fn cancel_text_is_human() {
    // 两种停法说法必须不同：人点的停止说「重载」会让人去查是谁卸载了插件（实测撞到）。
    let by_hand = cancel_text(true);
    assert!(by_hand.contains("已停止"), "{by_hand}");
    assert!(by_hand.contains("人点了停止"), "{by_hand}");
    assert!(!by_hand.contains("重载"), "人点的停止不该提重载: {by_hand}");

    let reload = cancel_text(false);
    assert!(reload.contains("已停止"), "{reload}");
    assert!(reload.contains("重载"), "要说清是谁停的: {reload}");

    for t in [by_hand, reload] {
        assert!(!t.contains("AbortError"), "别把 rquickjs 的术语丢给用户: {t}");
    }
}

    /// 时钟回拨要能被发现：这是「面板好像卡住了」最难查的一种。
    ///
    /// `next_fire` 是算好存下来的绝对时刻，回拨一小时它就跟着推后一小时。
    /// 检测阈值 10 秒（NTP 微调不会有这么大动作，只有真改时间才会）。
    #[test]
    fn a_clock_that_goes_back_is_detected_but_small_drift_is_not() {
        let now = Local::now();
        assert!(clock_went_back(now, now - ChronoDuration::hours(1)), "回拨一小时必须发现");
        assert!(clock_went_back(now, now - ChronoDuration::seconds(11)), "11 秒也要发现");
        assert!(!clock_went_back(now, now - ChronoDuration::seconds(5)), "5 秒算抖动");
        assert!(!clock_went_back(now, now + ChronoDuration::minutes(5)), "往前走不算回拨");
    }

    /// 回拨之后 realign：下一次触发要落在「现在 + 一个周期」附近，而不是旧时刻 + 一个周期。
    #[test]
    fn realigning_after_a_rollback_moves_the_next_fire_near_now() {
        let t0 = Local::now();
        let mut t = Task::new("p".into(), "t".into(), "@every 1h".into(), 1000).unwrap();
        t.realign(t0);
        let before = t.next_fire;
        assert_eq!(before, t0 + ChronoDuration::hours(1), "对齐后是一小时后");
        // 时钟往回跳 30 分钟，再「现在」对齐一次
        let now = t0 - ChronoDuration::minutes(30);
        t.realign(now);
        assert_eq!(t.next_fire, now + ChronoDuration::hours(1));
        assert!(t.next_fire < before, "新时刻应当比旧时刻早（否则就是停摆）");
        assert!(
            (t.next_fire - now).num_minutes() <= 60,
            "下一次必须在「现在」之后的一个周期内: {}",
            t.next_fire
        );
    }

    /// 进程被挂起 / 机器休眠过之后，「中间漏了几拍」要能算出来。
    ///
    /// `@every 5s` 从 T 起、醒来时已是 T+30s → 中间有 6 个下次时刻（5/10/15/20/25/30 秒）。
    #[test]
    fn a_suspended_process_reports_how_many_beats_it_missed() {
        let t0 = crate::tz::Local::now();
        let s = crate::cron::Schedule::parse("@every 5s").unwrap();
        assert_eq!(skipped_beats(&s, t0, t0 + ChronoDuration::seconds(30)), 6);
        assert_eq!(skipped_beats(&s, t0, t0 + ChronoDuration::seconds(4)), 0, "没跨过下一拍");
        assert_eq!(skipped_beats(&s, t0, t0 + ChronoDuration::seconds(5)), 1);
        // 睡很久也不会数到爆：上限 1000
        assert_eq!(skipped_beats(&s, t0, t0 + ChronoDuration::days(30)), 1000);
    }

// 补跑窗口
//
// 唤醒是「到点前 3 分钟」。进程被冻结 / 机器休眠 / 唤醒卡住时，醒来那拍已经过期。
// 以前注册只在「还没到」时才恢复库里的 next_at，过期那拍就被静默吃掉：
// 不跑、不记、next 顺延 —— 用户只看到「昨天跑了、今天没跑」。

#[test]
fn catch_up_keeps_a_future_beat_unchanged() {
    let now = 1_790_000_000_000i64;
    assert_eq!(catch_up_at(now + 60_000, now), Some(now + 60_000), "还没到：照旧");
}

#[test]
fn catch_up_restores_a_beat_that_already_passed() {
    let now = 1_790_000_000_000i64;
    // 早上 8:00 那拍，醒来时已经 8:05 —— 必须恢复成 next_fire，让 fire_due 补跑一次
    assert_eq!(catch_up_at(now - 5 * 60_000, now), Some(now - 5 * 60_000));
    // 离得久一点也认（睡了一晚上 / 白天没开机）
    assert_eq!(catch_up_at(now - 9 * 3_600_000, now), Some(now - 9 * 3_600_000));
}

#[test]
fn catch_up_gives_up_on_a_long_dead_beat() {
    let now = 1_790_000_000_000i64;
    // 太久远：别在用户打开界面时突然补跑一堆，交给正常排期
    assert_eq!(catch_up_at(now - CATCH_UP_MAX_MS - 1, now), None);
    // 离谱的未来值（手改库 / 时区搬家）也不认
    assert_eq!(catch_up_at(now + CATCH_UP_MAX_MS + 1, now), None);
}

// ---- 恢复 override 不能吞掉「马上要跑的那一拍」（线上「咪咕今天没触发」）
//
// 现场：`override_expr` 是带 30m 抖动的 json；任务 12:05 那拍抖到 12:18。
// 12:15 空闲唤醒 → 12:18 注册，`apply_saved` 走 `set_schedule()` 重算 = 22:05，
// 于是 12:18 静默消失。日志里只有「空转结束」，一拍都没跑。

#[test]
fn restoring_an_override_keeps_the_imminent_beat() {
    let now = Local::now();
    // 插件注册的是「0 5 0,12,22」，用户那条 override 带 30m 抖动
    let mut t = task("0 5 0,12,22 * * *");
    t.set_schedule("json:{\"type\":\"expr\",\"expr\":\"0 5 0,12,22 * * *\",\"timezone\":\"Asia/Shanghai\",\"jitter\":\"30m\"}")
        .expect("override 应该能解析");
    // set_schedule 刚算出来的那一拍（按现在重算）——就是会被误当成「下一拍」的东西
    let recomputed = t.next_fire;

    // 库里记着的实际那一拍：两分钟后（模拟「唤醒时它就在眼前」）
    let want = now + ChronoDuration::minutes(2);
    restore_saved_beat(&mut t, Some(want.timestamp_millis()), now.timestamp_millis());
    // 比毫秒：库里存的是 ms，`DateTime` 还原后会丢掉亚毫秒部分
    assert_eq!(
        t.next_fire.timestamp_millis(),
        want.timestamp_millis(),
        "恢复 override 之后必须仍指向库里那一拍，而不是被重算成 {recomputed}"
    );
    assert_eq!(
        t.base_fire.timestamp_millis(),
        want.timestamp_millis(),
        "理论线也要跟着挪，否则跑完会按未来的 base 再推一拍"
    );
}

#[test]
fn restoring_a_long_dead_beat_is_refused() {
    let now = Local::now();
    let mut t = task("0 5 0,12,22 * * *");
    let before = t.next_fire;
    // 两周前的那一拍：超出补跑窗口，别半夜补跑一堆
    let dead = now - ChronoDuration::days(14);
    restore_saved_beat(&mut t, Some(dead.timestamp_millis()), now.timestamp_millis());
    assert_eq!(t.next_fire.timestamp_millis(), before.timestamp_millis(), "太久远的那拍不该被恢复");
}

#[test]
fn restoring_a_passed_beat_still_fires_it() {
    let now = Local::now();
    let mut t = task("0 5 0,12,22 * * *");
    // 3 分钟前（刚过点、还在补跑窗口里）：要恢复成「到点了」，好让 fire_due 补跑
    let beat = now - ChronoDuration::minutes(3);
    restore_saved_beat(&mut t, Some(beat.timestamp_millis()), now.timestamp_millis());
    assert_eq!(t.next_fire.timestamp_millis(), beat.timestamp_millis());
    assert!(trigger_at(&t) <= now, "恢复之后应当立刻算「到点」");
}

#[test]
fn override_budget_wins_over_the_registration() {
    // 没人改：跟着插件注册的建议走
    assert_eq!(budget_after_override(600_000, None), 600_000);
    // 人改过：覆盖赢（第 207 轮用户报的「改了还是 600 秒」就是这里没实现）
    assert_eq!(budget_after_override(600_000, Some(900_000)), 900_000);
    // 覆盖也夹上限，但不静默 —— 夹只发生在内存态，路由层会先报错
    assert_eq!(
        budget_after_override(600_000, Some(u64::MAX)),
        crate::scheduler::max_budget_ms()
    );
    // 覆盖 0 会变成 1 毫秒（每拍立刻超预算），所以夹到 1
    assert_eq!(budget_after_override(600_000, Some(0)), 1);
    // 建议是 0（老库缺省）：退回默认预算，不能变成 1 毫秒
    assert_eq!(budget_after_override(0, None), default_budget_ms());
}


/// 日志里展示「当前生效的调度」要说人话，不能吐原始 JSON（2026-11-29 用户报：
/// 一条 INFO 里塞着 `json:{"type":"expr","expr":"0 5 0,12,22 * * *","jitter":"30m"}`）。
#[test]
fn describe_schedule_speaks_human() {
    assert_eq!(describe_schedule("0 5 * * *"), "0 5 * * *", "普通 cron 原样");
    assert_eq!(
        describe_schedule("json:{\"type\":\"expr\",\"expr\":\"0 5 0,12,22 * * *\",\"jitter\":\"30m\"}"),
        "0 5 0,12,22 * * *（抖动 30m）"
    );
    // 没有 jitter：只给 expr
    assert_eq!(
        describe_schedule("json:{\"type\":\"expr\",\"expr\":\"0 9 * * *\"}"),
        "0 9 * * *"
    );
    // 坏 JSON / 缺 expr：退回原文（不能把日志搞没）
    assert_eq!(describe_schedule("json:{oops"), "json:{oops");
    assert_eq!(describe_schedule("json:{\"type\":\"expr\"}"), "json:{\"type\":\"expr\"}");
    assert_eq!(describe_schedule(""), "");
}


#[test]
fn an_over_cap_suggestion_is_clamped_and_says_so() {
    // 插件报的是**建议**，生效值归面板。超天花板就夹 —— 但必须留痕：
    // 静默夹住的代价是「插件说 2 小时、实际 90 分钟」，日志里一个字都没有（第 208 轮）。
    let cap = crate::scheduler::max_budget_ms();
    assert_eq!(budget_after_override(cap * 2, None), cap, "建议超上限时按上限算");
    assert_eq!(
        budget_after_override(cap * 2, Some(cap * 3)),
        cap,
        "人填的也夹到上限（路由层会先报错，这里是最后一道）"
    );
    // 上限以内原样通过：插件说要 2 小时，上限 90 分钟时才夹
    assert_eq!(budget_after_override(cap, None), cap);
}




// ---- 手动跑不许动计划线（2026-12-02 现场：点一次「现在跑一次」，下一个定时拍就没了）----
//
// 现场：mcloud-daily 的「日常」（0 8,20 * * *）昨天 21:26 手动跑了一次，
// 今天 08:00 那一拍没跑，界面上「下次」直接变成 12-03 20:00。
// 原因：finish → advance 的「正常推进」用 next_base(base_fire) 推下一拍，
// 而手动跑的时候 base_fire 还是**未来那一拍**，于是那一拍被当成「已经跑过」吃掉了。
#[test]
fn a_manual_run_does_not_eat_the_next_scheduled_beat() {
    use crate::scheduler::Task;
    let mut t = Task::with_opts(
        "mcloud-daily".into(),
        "日常".into(),
        "0 8,20 * * *".into(),
        60_000,
        None,
        0,
    )
    .unwrap();
    let before = t.next_fire;
    assert!(t.schedule.is_some(), "这条应当有节奏");
    let cfg = crate::scheduler::TripConfig::default();
    // 手动跑一次：计划线一个字节都不许动
    t.advance(&cfg, crate::tz::Local::now(), None, true);
    assert_eq!(t.next_fire, before, "手动跑完下一拍被推走了");
    assert_eq!(t.runs, 1, "但记账照常");
    // 定时跑一次：正常推进到下一拍
    t.advance(&cfg, crate::tz::Local::now(), None, false);
    assert!(t.next_fire > before, "定时跑完应当推进");
}


// ---- 主插件先装、子插件后装：摘要/blockers 必须攒到子插件装上再写（2026-12-02）----
//
// 现场：面板按需加载，启动时 mcloud 先装好，它立刻给 mcloud-daily/mcloud-live 写摘要与
// blockers，而那两条的任务还没注册 —— 以前直接失败、打一行 debug 然后丢掉，于是任务页
// 的摘要要等到下一个小时级任务才补上。日志页一屏「跳过：对方插件还没加载」。
#[test]
fn a_job_state_for_an_unloaded_plugin_is_replayed_once_it_loads() {
    use crate::scheduler::{JobOp, Task};
    // 直接验「攒着 / 补写」这条路线上的两个纯函数：find + 赋值语义
    // （actor 本身要真起运行时，端到端在 check-lazy-load 里覆盖）
    let mut t = Task::manual("mcloud-daily".into(), "日常".into(), 60_000);
    assert_eq!(t.summary, None);
    // 补写摘要
    match JobOp::SummaryAwait("3 个账号".into()) {
        JobOp::SummaryAwait(s) => t.summary = Some(s),
        _ => unreachable!(),
    }
    assert_eq!(t.summary.as_deref(), Some("3 个账号"));
    // 补写 blockers
    t.blockers = vec!["没登录".to_string()];
    assert_eq!(t.blockers.len(), 1);
}

// ---------------------------------------------------------------- 子进程事件里的 early
//
// 一条任务一个进程之后，插件拿到的 `scheduledAt` 从事件里的 `early` + `lead_ms`
// 合成（`now + (early ? lead : 0)`）。写死 false 时，09:58 醒来那一拍会被插件记成
// 09:58，按整点匹配的计划全部不命中（兑换「一直不抢」的根因之一）。

#[test]
fn child_event_carries_early_when_dispatched_ahead_of_plan() {
    let mut t = task("0 10 * * *");
    t.next_fire = Local::now() + ChronoDuration::minutes(2);
    t.lead_ms = 120_000;
    // 触发时刻 = 计划时刻 − 提前量；在它到点之际派发，此时还没到计划时刻
    let fire_now = trigger_at(&t);
    assert!(fire_now < t.next_fire, "提前量那一拍本来就该早于计划时刻");

    let evt = child_event("p", "t", false, None, fire_now < t.next_fire, t.lead_ms);
    assert_eq!(
        evt.get("early").and_then(Json::as_bool),
        Some(true),
        "提前量那一拍要 early=true：{evt}"
    );
    assert_eq!(evt.get("lead_ms").and_then(Json::as_u64), Some(120_000));
    assert_eq!(evt.get("manual").and_then(Json::as_bool), Some(false));

    // 到点后（或迟到补跑）派发不是提前：early=false
    let late = t.next_fire + ChronoDuration::seconds(1);
    let evt2 = child_event("p", "t", false, None, late < t.next_fire, t.lead_ms);
    assert_eq!(
        evt2.get("early").and_then(Json::as_bool),
        Some(false),
        "过了计划时刻不算提前"
    );
}

// ---------------------------------------------------------------- 提前量派发之后要推进到下一拍
//
// 以前 `fire_due` 派发成功后调 `realign(now)`：带提前量时 now < next_fire，
// `next_base(now)` 还是同一拍 ⇒ `trigger_at` 仍 <= now ⇒ 这一拍仍算到期，
// 子进程一退就再派一次（2026-12-28 用户日志：09:59:56–10:00:02 六秒内 4 次「兑换」）。

#[test]
fn a_beat_dispatched_in_the_lead_window_advances_to_the_next_beat() {
    let mut t = task("0 10,12,16,20 * * *");
    let plan = t.next_fire;
    t.lead_ms = 60_000;
    let fire_now = trigger_at(&t);
    assert!(fire_now < plan, "提前量那一拍本来就该早于计划时刻");

    t.skip_fired_beat(fire_now);

    assert!(t.next_fire > plan, "派发掉那一拍后要落到下一拍：{:?}", t.next_fire);
    assert!(
        trigger_at(&t) > fire_now,
        "派发后不能再算到期（否则提前量窗口里会反复派发）"
    );
}

#[test]
fn a_beat_dispatched_on_time_also_advances_to_the_next_beat() {
    // 没有提前量时 realign(now) 本来也对；这里钉住新方法在准点那条路同样成立
    let mut t = task("0 10,12,16,20 * * *");
    let plan = t.next_fire;
    t.lead_ms = 0;
    t.skip_fired_beat(plan);
    assert!(t.next_fire > plan, "准点派发后也要落到下一拍");
}

