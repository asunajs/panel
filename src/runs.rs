//! `runs` 表的两个动作：**开局**写一行 `running`、**收尾**回填结果。
//!
//! 为什么要单独一个模块：任务（`scheduler.rs`）和脚本（`scripts.rs`）各写了一份
//! 一模一样的 SQL，两份的收尾都写成 `let _ = ...` —— 命中 0 行时**完全静默**。
//! 0 行意味着「界面上这次运行既没有成功也没有失败」，是最需要说出来的一种情况
//! （修掉的「保留策略剪掉正在跑的行」就是它的一个成因）。

use crate::db::Db;
use crate::log::{Level, LogHub};
use std::collections::HashMap;

/// 开局：插一行 `status='running'`，返回 run id。
///
/// 建记录失败就不该派发 —— 没有记录的成功等于没发生过。
pub async fn open(
    db: &Db,
    plugin: &str,
    task: &str,
    started_ms: i64,
    runtime: &str,
) -> Result<i64, String> {
    let (p, t, rt) = (plugin.to_string(), task.to_string(), runtime.to_string());
    db.call(move |c| {
        c.execute(
            "INSERT INTO runs(plugin,task,started_at,status,runtime) VALUES(?1,?2,?3,'running',?4)",
            rusqlite::params![p, t, started_ms, rt],
        )
        .map_err(|e| format!("建 run 记录失败: {e}"))?;
        Ok(c.last_insert_rowid())
    })
    .await
}

/// 每条任务的**历史**运行次数（runs 表聚合）。
///
/// 界面「跑过」这一列要的是它：`TaskView.runs` 只是**本进程内**的计数
/// （`advance()` 里 +1，重启 / 插件重载就归零），拿它当「总共跑过几次」会全是 0。
/// 一条聚合覆盖所有任务，别逐行去问库。
pub async fn totals_by_task(db: &Db) -> Result<HashMap<(String, String), u64>, String> {
    db.call(|c| {
        let mut stmt = c
            .prepare("SELECT plugin, task, COUNT(*) FROM runs GROUP BY plugin, task")
            .map_err(|e| format!("统计运行次数失败: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                    r.get::<_, i64>(2)?.max(0) as u64,
                ))
            })
            .map_err(|e| format!("统计运行次数失败: {e}"))?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, n) = row.map_err(|e| format!("统计运行次数失败: {e}"))?;
            map.insert(k, n);
        }
        Ok(map)
    })
    .await
}

/// 收尾：回填 `ended_at` / `status` / `error`。
///
/// 返回**是否真的写回了一行**；写不回去（记录被清理掉、或库被手工改过）会留一条 warn，
/// 而不是像以前那样 `let _ =` 吞掉 —— 那会让这次运行在界面上凭空消失。
pub async fn close(
    db: &Db,
    log: &LogHub,
    run_id: i64,
    ended_ms: i64,
    status: &str,
    error: Option<String>,
) -> Result<bool, String> {
    let (s, e) = (status.to_string(), error);
    let n = db
        .call(move |c| {
            c.execute(
                "UPDATE runs SET ended_at=?1, status=?2, error=?3 WHERE id=?4",
                rusqlite::params![ended_ms, s, e, run_id],
            )
            .map_err(|e| e.to_string())
        })
        .await?;
    if n == 0 {
        log.emit(
            "panel",
            Some(run_id),
            Level::Warn,
            format!(
                "运行记录 {run_id} 没写回去（这条记录已经不在了：被清理或库被改过？），界面上会看不到这次结果"
            ),
        );
    }
    Ok(n > 0)
}

/// 补一条**已经跑完**的记录（`started_at`/`ended_at` 都给齐）。
///
/// 只给「一次性子进程」用：父进程没来得及建行（手动调试、行被清理）时，
/// 子进程自己把事实写进去 —— 「跑过就有记录」不该依赖调用方先建行。
pub async fn record_completed(
    db: &Db,
    plugin: &str,
    task: &str,
    started_ms: i64,
    ended_ms: i64,
    status: &str,
    error: Option<String>,
) -> Result<i64, String> {
    let (p, t, s, e) = (plugin.to_string(), task.to_string(), status.to_string(), error);
    db.call(move |c| {
        c.execute(
            "INSERT INTO runs(plugin,task,started_at,ended_at,status,error) VALUES(?1,?2,?3,?4,?5,?6)",
            rusqlite::params![p, t, started_ms, ended_ms, s, e],
        )
        .map_err(|e| format!("补写运行记录失败: {e}"))?;
        Ok(c.last_insert_rowid())
    })
    .await
}

/// 只在「还在跑」（`ended_at IS NULL`）时回填结果 —— 不覆盖子进程已经写好的原因。
///
/// 为什么要这个：一条任务一个进程时，**子进程和父进程都会写这一行**。
/// 谁先写谁算，后写的那个不能把真实错误（比如 `Error: boom`）冲成「退出码 1」。
pub async fn close_if_open(
    db: &Db,
    log: &LogHub,
    run_id: i64,
    ended_ms: i64,
    status: &str,
    error: Option<String>,
) -> Result<bool, String> {
    let (s, e) = (status.to_string(), error);
    let n = db
        .call(move |c| {
            c.execute(
                "UPDATE runs SET ended_at=?1, status=?2, error=?3 WHERE id=?4 AND ended_at IS NULL",
                rusqlite::params![ended_ms, s, e, run_id],
            )
            .map_err(|e| e.to_string())
        })
        .await?;
    if n == 0 {
        log.emit("panel", Some(run_id), Level::Debug, format!("运行记录 {run_id} 已被子进程写过了"));
    }
    Ok(n > 0)
}
#[cfg(test)]
#[path = "runs_tests.rs"]
mod tests;
