//! 保留策略的测试：只留最近 N 条，不足时一条不删，keep=0 不清库。

use super::*;
use crate::db::Db;

async fn seed(db: &Db, runs: usize, logs: usize) {
    db.call(move |c| {
        for i in 0..runs {
            c.execute(
                "INSERT INTO runs(plugin,task,started_at,ended_at,status) VALUES ('p','t',?1,?1,'ok')",
                rusqlite::params![i as i64],
            )
            .map_err(|e| e.to_string())?;
        }
        for i in 0..logs {
            c.execute(
                "INSERT INTO logs(plugin,level,ts,message) VALUES ('p','info',?1,'m')",
                rusqlite::params![i as i64],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .unwrap();
}

async fn count(db: &Db, table: &str) -> i64 {
    let t = table.to_string();
    db.call(move |c| {
        c.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
            .map_err(|e| e.to_string())
    })
    .await
    .unwrap()
}

async fn min_id(db: &Db, table: &str) -> i64 {
    let t = table.to_string();
    db.call(move |c| {
        c.query_row(&format!("SELECT MIN(id) FROM {t}"), [], |r| r.get(0))
            .map_err(|e| e.to_string())
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn keeps_the_newest_n() {
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 30, 30).await;

    let p = prune_with(&db, 10, 5).await.unwrap();
    // runs 裁到 keep（10）；logs 到顶后回落到低水位 keep/2（2）—— 见 low_water 的注释。
    assert_eq!(p, Pruned { runs: 20, logs: 28 }, "删掉的数量要对得上");
    assert_eq!(count(&db, "runs").await, 10);
    assert_eq!(count(&db, "logs").await, 2);
    // 留下的是**最新的**：30 条里留 10 条 ⇒ 最小 id 是第 21 条
    assert_eq!(min_id(&db, "runs").await, 21, "留的应该是最新的那批");
    assert_eq!(min_id(&db, "logs").await, 29);
}

#[tokio::test]
async fn under_the_limit_deletes_nothing() {
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 3, 2).await;
    let p = prune_with(&db, 10, 10).await.unwrap();
    assert!(p.is_empty(), "没超上限就该一条不删: {p:?}");
    assert_eq!(count(&db, "runs").await, 3);
    assert_eq!(count(&db, "logs").await, 2);
}

#[tokio::test]
async fn empty_tables_are_fine() {
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let p = prune_with(&db, 10, 10).await.unwrap();
    assert!(p.is_empty());
}

#[tokio::test]
async fn keep_zero_does_not_wipe_the_table() {
    // keep=0 的子查询是 NULL，按 SQL 语义一条都删不掉；这里把这条**语义**钉住，
    // 免得以后有人「优化」成 `DELETE ... LIMIT 0` 之类反而清库。
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 5, 5).await;
    let p = prune_with(&db, 0, 0).await.unwrap();
    assert!(p.is_empty());
    assert_eq!(count(&db, "runs").await, 5);
    assert_eq!(count(&db, "logs").await, 5);
}

/// 清理只碰 `runs` 和 `logs`。**通知发件箱、任务状态、令牌都不能被它顺手带走**。
///
/// 守的是：以前只数 runs/logs 的条数，没人验过「别的表还在」。
#[tokio::test]
async fn pruning_leaves_every_other_table_alone() {
    let db = crate::db::Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 40, 40).await;
    db.call(|c| {
        c.execute(
            "INSERT INTO notify_outbox(ts,channel,kind,title,body,payload,attempts,next_try,done) \
             VALUES (0,'dead','webhook','t','b','{}',3,0,0)",
            [],
        )
        .map_err(|e| e.to_string())?;
        c.execute(
            "INSERT INTO tasks(plugin,name,cron,budget_ms,enabled) VALUES ('p','t','@every 1h',5000,0)",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .unwrap();

    let p = crate::retention::prune_with(&db, 10, 10).await.unwrap();
    assert_eq!(p.runs, 30, "{p:?}");
    assert_eq!(p.logs, 35, "{p:?}");  // 40 条到顶 → 回落到 keep/2 = 5
    assert_eq!(count(&db, "notify_outbox").await, 1, "发件箱不能被清理带走");
    assert_eq!(count(&db, "tasks").await, 1, "任务状态（暂停等）不能被清理带走");
    // 暂停标记也得原样留着（enabled=0 是测试写入的值）
    let enabled: i64 = db
        .call(|c| {
            c.query_row("SELECT enabled FROM tasks WHERE plugin='p'", [], |r| r.get(0))
                .map_err(|e| e.to_string())
        })
        .await
        .unwrap();
    assert_eq!(enabled, 0);
}

/// 按 id 剪、不看状态：卡住的『running』行如果老到被剪掉，也会被剪 —— 但要能说清楚
/// 「真在跑的那次永远是最新的，剪不到它」。这里把这条语义钉住。
#[tokio::test]
async fn the_newest_row_survives_even_if_keep_is_one() {
    let db = crate::db::Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 5, 5).await;
    // 最新那条标成 running
    db.call(|c| {
        c.execute(
            "UPDATE runs SET status='running', ended_at=NULL WHERE id=(SELECT max(id) FROM runs)",
            [],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
    .unwrap();
    crate::retention::prune_with(&db, 1, 1).await.unwrap();
    // 留 1 条 ok + 那条 running：正在跑的不占 keep 名额，也不许被剪。
    assert_eq!(count(&db, "runs").await, 2);
    let st: String = db
        .call(|c| {
            c.query_row(
                "SELECT status FROM runs WHERE status='running'",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())
        })
        .await
        .unwrap();
    assert_eq!(st, "running", "最新那条（正在跑的）必须留下");
}

/// 清理失败要推到顶部黄条：表会一直长下去，而没人会天天翻日志页。
/// 同一次失败重复发生时只累加 count（`alerts` 的去重语义）。
#[tokio::test]
async fn a_failed_prune_is_announced_on_the_alert_bar() {
    crate::alerts::global().clear();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());

    note_prune_failure(&log, "database is locked");
    note_prune_failure(&log, "database is locked");
    let list = crate::alerts::global().list();
    let mine: Vec<_> = list.iter().filter(|a| a.scope == "retention").collect();
    assert_eq!(mine.len(), 1, "同一句只该有一条: {list:?}");
    assert_eq!(mine[0].count, 2, "第二次是累加而不是新开一条");
    assert!(mine[0].message.contains("database is locked"), "{}", mine[0].message);
    crate::alerts::global().clear();
}

/// 正在跑的那次就算**老到该剪**也不许剪（修）。
///
/// 场景：20 分钟的长任务在跑，期间又跑了两万多次短任务。按 id 剪时它是最老的，
/// 一剪掉，`finish()` 那条 UPDATE 就静默命中 0 行 —— 界面上这次运行凭空消失（既不是成功也不是失败）。
#[tokio::test]
async fn a_running_row_is_never_pruned_even_when_it_is_the_oldest() {
    let db = crate::db::Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 5, 0).await;
    // 最老的那条标成 running：模拟「长任务先开始，后面又来了很多短任务」
    db.call(|c| {
        c.execute(
            "UPDATE runs SET status='running', ended_at=NULL WHERE id=(SELECT min(id) FROM runs)",
            [],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
    .unwrap();
    crate::retention::prune_with(&db, 2, 0).await.unwrap();
    // 留 2 条 ok + 那条 running
    assert_eq!(count(&db, "runs").await, 3, "running 那条被剪掉了");
    let running: i64 = db
        .call(|c| {
            c.query_row("SELECT count(*) FROM runs WHERE status='running'", [], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())
        })
        .await
        .unwrap();
    assert_eq!(running, 1, "正在跑的那条必须还在");
}


/// 现场回归（2026-11-29）：清理自己写的那行「清理旧记录：…」曾让表又超一条，
/// 于是每 5 分钟删一条、写一条，日志里看着像无限套娃。
///
/// 现在：正好在 keep 上**一条都不删**；要到 keep+1 才整批回落到 keep/2。
#[tokio::test]
async fn a_summary_line_at_the_limit_does_not_trigger_another_prune() {
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    seed(&db, 0, 200).await;
    let p = prune_with(&db, 10, 200).await.unwrap();
    assert!(p.logs == 0 && p.runs == 0, "正好 200 条（= keep）不该删: {p:?}");
    assert_eq!(count(&db, "logs").await, 200);

    // 多一条（典型来源：清理自己写的那行 summary）→ 整批回落到 100
    seed(&db, 0, 1).await;
    let p = prune_with(&db, 10, 200).await.unwrap();
    assert_eq!(p.logs, 101, "到顶后要回落到 keep/2，而不是只删多出来的那一条");
    assert_eq!(count(&db, "logs").await, 100);
}

#[test]
fn low_water_is_half_and_never_zero() {
    assert_eq!(low_water(20_000), 10_000);
    assert_eq!(low_water(1), 1, "keep=1 时不能退化成 0（0 会被 trim 当成「不清库」）");
    assert_eq!(low_water(0), 1);
}

// ── 时机：每小时一次，且不落整点（2026-11-29）

/// 偏移必须是 3–52 分：0 分就是整点，59 分又贴着下一个整点。
#[test]
fn minute_offset_is_stable_and_off_the_hour() {
    let a = minute_offset("/Users/x/panel-3030/data");
    let b = minute_offset("/Users/x/panel-3030/data");
    assert_eq!(a, b, "同一个目录必须每次一样，否则每次重启都换时刻");
    assert!((3..=52).contains(&a), "偏移要落在 3–52 分，实际 {a}");
    // 不同目录大概率不同时刻（多实例不同时动手）；这里只验它在范围内、可为 0 的可能性被排除
    for seed in ["a", "b", "panel-3030", "panel-3031", "/tmp/x"] {
        let m = minute_offset(seed);
        assert!((3..=52).contains(&m), "{seed} 的偏移越界: {m}");
    }
}

/// 下一次时刻：分秒都对，且**永远不是整点**；已过就顺延一小时。
#[test]
fn next_run_at_never_lands_on_the_hour() {
    use chrono::Timelike;
    let base = crate::tz::Local::now();
    for m in [3u32, 7, 30, 52] {
        let t = next_run_at(base, m);
        assert_eq!(t.minute(), m);
        assert_eq!(t.second(), 0);
        assert!(t > base, "必须指向未来");
        assert_ne!(t.minute(), 0, "不能落在整点");
        assert!(t - base <= chrono::Duration::hours(1), "最多等一小时");
    }
    // 已经过了这个分钟：顺延到下一小时同一分（秒/纳秒归零，所以只比「大约一小时」）
    let just_after = base.with_minute(20).unwrap().with_second(1).unwrap();
    let t = next_run_at(just_after, 20);
    assert_eq!(t.minute(), 20);
    assert!(t > just_after);
    let gap = t - just_after;
    assert!(gap > chrono::Duration::minutes(58) && gap <= chrono::Duration::hours(1), "实际间隔 {gap}");
}
