//! 运行记录与日志的保留策略。
//!
//! 为什么要有：这两张表**只增不减**。真面板上两千多条运行记录、五千多条日志，
//! 一个每天跑几百次任务的面板一年就是几十万行 —— 界面上的 `COUNT(*)`、翻页、
//! 备份体积都会慢慢变差，库文件也只涨不落。通知表早就封顶了（`notify::KEEP = 500`），
//! 这两张当初漏了。
//!
//! 策略：**只留最近 N 条**（按 id，不按时间 —— id 单调，不会因为系统时钟回拨而误删），
//! 后台每 5 分钟剪一次，启动时也剪一次。删了就删了，不归档：运行记录是「看最近发生了什么」
//! 的东西，不是审计账本；要留证据自己导出备份。

use std::time::Duration;

use rusqlite::Connection;

use crate::db::Db;
use crate::log::{Level, LogHub};

/// 运行记录保留条数。两万条够看很久：一天跑 500 次也能存 40 天。
pub const RUNS_KEEP: i64 = 20_000;
/// 日志保留条数。
pub const LOGS_KEEP: i64 = 20_000;
/// 清理周期。跟通知发件箱一样是 30 秒级太频繁，5 分钟足够。
pub const TICK: Duration = Duration::from_secs(300);

/// 日志裁剪的**低水位**：到顶后一次回落到 keep 的一半。
///
/// 为什么要水位线（2026-11-29 现场）：裁剪完会写一行「清理旧记录：…」到 logs 表，
/// 那一行让表又超一条 —— 下一拍再裁掉最旧的一条、再写一行，于是每 5 分钟一条自我循环。
/// 改成「到 keep 就裁回 keep/2」：
///   · 裁完瞬间腾出一半空间，下一次触发要再攒 10000 条日志；
///   · 每次触发都删一大批（而不是 -1 条），日志里那条 summary 才有信息量。
pub fn low_water(keep: i64) -> i64 {
    (keep / 2).max(1)
}

/// 一次清理删掉了多少。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pruned {
    pub runs: i64,
    pub logs: i64,
}

impl Pruned {
    pub fn is_empty(&self) -> bool {
        self.runs == 0 && self.logs == 0
    }
}

/// 按**当前配置**（`log.keep` / `runs.keep`）剪一次；配置改了下轮就生效。
pub async fn prune_configured(db: &Db) -> Result<Pruned, String> {
    let l = crate::config::limits();
    prune_with_low(db, l.runs_keep, l.logs_keep, l.logs_keep_low).await
}

/// 按默认保留条数剪一次。
/// 清理失败要说两处：日志（带上下文、可回溯）+ 顶部黄条（没人翻日志页时也能看到）。
///
/// 为什么两处都要：清理失败通常意味着库被锁/写不进去，表会一直长下去；
/// 只写在日志里，等于「谁也没看见」。
fn note_prune_failure(log: &LogHub, err: &str) {
    crate::alerts::global().push("warn", "retention", format!("清理旧记录失败：{err}"));
    log.emit("panel", None, Level::Warn, format!("清理旧记录失败: {err}"));
}
/// 按**内置常量**剪一次（ticker 用的是 `prune_configured`，这个留给测试与排查）。
#[allow(dead_code)]
pub async fn prune(db: &Db) -> Result<Pruned, String> {
    prune_with(db, RUNS_KEEP, LOGS_KEEP).await
}

/// 剪到只留最近 `runs_keep` 条；日志到 `logs_keep` 就回落到它的**一半**。
pub async fn prune_with(db: &Db, runs_keep: i64, logs_keep: i64) -> Result<Pruned, String> {
    prune_with_low(db, runs_keep, logs_keep, low_water(logs_keep)).await
}

/// 同上，但日志回落到 `logs_low`（界面上的两档配置：上限 / 回落）。
pub async fn prune_with_low(
    db: &Db,
    runs_keep: i64,
    logs_keep: i64,
    logs_low: i64,
) -> Result<Pruned, String> {
    let out = db
        .call(move |c| {
            let runs = trim_runs(c, runs_keep)?;
            let logs = trim_high_water(c, "logs", logs_keep, logs_low)?;
            if runs > 0 || logs > 0 {
                // 删完把 WAL 截回去：不 VACUUM 也不会把空间还给系统，但 WAL 可以截断，
                // 否则它会一直停在 4MB 那个自动 checkpoint 水位上。
                let _ = c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            }
            Ok(Pruned { runs, logs })
        })
        .await?;
    Ok(out)
}

/// 运行记录的裁剪：**正在跑的那条不删**。
///
/// 为什么单独写一份：`runs` 里的行先以 `status='running'` 落库、跑完才回填结果。
/// 如果这条还没跑完就被保留策略按 id 剪掉，`finish()` 那条 UPDATE 会静默命中 0 行 ——
/// 界面上这次运行就「凭空消失」了（既没有成功也没有失败）。20 分钟的长任务刚好最容易撞上，
/// 而它正是这个面板的主要用途。
fn trim_runs(conn: &Connection, keep: i64) -> Result<i64, String> {
    if keep <= 0 {
        return Ok(0);
    }
    let n = conn
        .execute(
            "DELETE FROM runs WHERE status <> 'running' AND id < \
             (SELECT id FROM runs WHERE status <> 'running' ORDER BY id DESC LIMIT 1 OFFSET ?1)",
            rusqlite::params![keep - 1],
        )
        .map_err(|e| format!("清理 runs 失败: {e}"))?;
    Ok(n as i64)
}

/// 到顶才裁、一次回落到低水位：**超过 `keep` 就删到 `keep / 2`**。
///
/// 直接「每次裁到 keep」会让「清理自己写的那行日志」立刻触发下一轮裁剪 ——
/// 表里永远多一条，于是每拍都删一条、写一条（每 5 分钟一行，看着像套娃）。
/// 有了低水位，summary 行要再攒半个水位才轮到下一轮。
fn trim_high_water(conn: &Connection, table: &str, keep: i64, low: i64) -> Result<i64, String> {
    if keep <= 0 {
        return Ok(0);
    }
    let count: i64 = conn
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .map_err(|e| format!("数 {table} 行数失败: {e}"))?;
    if count <= keep {
        return Ok(0);
    }
    // 目标必须落在 [1, keep]：keep=1 时就是「只留最新一条」（测试钉过这条语义）。
    let target = low.max(1).min(keep.max(1));
    trim(conn, table, target)
}

/// 保留最新 `keep` 条，删掉更旧的。行数不足时子查询是 NULL，一条都不删。
fn trim(conn: &Connection, table: &str, keep: i64) -> Result<i64, String> {
    if keep <= 0 {
        // 配置成 0 会把表清空 —— 这种「静默清库」不该由一次笔误触发。
        return Ok(0);
    }
    let sql = format!(
        "DELETE FROM {table} WHERE id < (SELECT id FROM {table} ORDER BY id DESC LIMIT 1 OFFSET ?1)"
    );
    // OFFSET 取 keep-1：第 keep 新的那一条的 id，删掉比它更小的 ⇒ 正好留 keep 条。
    // （取 keep 会多留一条 —— 第一版就是这么错的，测试当场逮到。）
    let n = conn
        .execute(&sql, rusqlite::params![keep - 1])
        .map_err(|e| format!("清理 {table} 失败: {e}"))?;
    Ok(n as i64)
}

/// 后台每 [`TICK`] 剪一次；剪到东西就在日志里留一行（否则静默删除让人摸不着头脑）。
pub fn spawn_ticker(db: Db, log: LogHub) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // 第一次 tick 立刻到，正好当「启动时剪一次」用。
        loop {
            tick.tick().await;
            match prune_configured(&db).await {
                Ok(p) if !p.is_empty() => log.emit(
                    "panel",
                    None,
                    Level::Info,
                    format!(
                        "清理旧记录：运行记录 -{} 条（留 {} 条）、日志 -{} 条（上限 {}，回落到 {} 条）",
                        p.runs,
                        crate::config::limits().runs_keep,
                        p.logs,
                        crate::config::limits().logs_keep,
                        crate::config::limits().logs_keep_low
                    ),
                ),
                Ok(_) => {}
                Err(e) => note_prune_failure(&log, &e),
            }
        }
    })
}

#[cfg(test)]
#[path = "retention_tests.rs"]
mod tests;
