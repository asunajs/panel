//! 同一个数据目录只允许一个面板进程（2026-11-30）。
//!
//! 为什么必须挡：调度器的「下一次到点」存在库里，**每个进程各算各的**。两个进程指向同一份
//! `data/` 时，同一个 cron 会在同一毫秒被两边各派发一次，runs 表就出现两条 started_at 相同的
//! 记录、插件被跑两遍（现场：`cd ~/panel-3030 && ./panel --help` 被当成正常启动，多出一个
//! 监听 8787 的实例，跟 launchd 那个共用一份生产数据，11-30 的 10:30 / 15:30 各两条）。
//!
//! 实现用 SQLite 的排他事务当锁，不引新依赖、不写 unsafe：
//!   · 锁文件是单独的 `<data>/panel.lock`，不碰别人的库；
//!   · 进程退出（含崩溃）时内核释放文件锁，不会留死锁；
//!   · 第二个进程拿到 SQLITE_BUSY 就带着说明退出，而不是悄悄抢同一份数据。

use std::path::{Path, PathBuf};
use std::time::Duration;

/// 持锁句柄：进程活着它就活着，丢了才允许别人进来。
#[derive(Debug)]
pub struct InstanceLock {
    /// 排他事务挂着不动；drop 时回滚并关连接，锁随之释放。
    conn: rusqlite::Connection,
    pid_file: PathBuf,
}

impl InstanceLock {
    /// 拿锁。失败时返回**给人看**的原因（含占用者 pid，如果读得到）。
    pub fn acquire(data_dir: &Path) -> Result<Self, String> {
        let lock = data_dir.join("panel.lock");
        let conn = rusqlite::Connection::open(&lock)
            .map_err(|e| format!("打开 {} 失败: {e}", lock.display()))?;
        // 不设 busy_timeout：重试由下面这圈 sleep 控制，避免「每试一次都白等 200ms」。
        let _ = conn.busy_timeout(Duration::from_millis(0));
        // 重试窗口只用来吸收「重启时的交叠」：kickstart/launchd 先拉新进程、旧进程还没收完锁。
        // 真正的第二个实例（另一个终端、另一个端口）会在 3 秒后照样被拒。
        let mut attempt = 0;
        loop {
            match conn.execute_batch("BEGIN EXCLUSIVE;") {
                Ok(()) => break,
                Err(e) if is_busy(&e) && attempt < 30 => {
                    attempt += 1;
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) if is_busy(&e) => {
                let holder = std::fs::read_to_string(data_dir.join("panel.pid"))
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                return Err(format!(
                    "数据目录 {} 已被另一个面板进程占用{}。\n\
                     同一份 data 跑两个面板 = 每个定时任务会被跑两遍（各自算到点、各写一条运行记录）。\n\
                     先停掉那个进程（launchctl / systemctl / 直接 kill），或者换一个 PANEL_DATA_DIR。",
                    data_dir.display(),
                    holder.map(|p| format!("（pid {p}）")).unwrap_or_default()
                ));
                }
                Err(e) => return Err(format!("给 {} 加锁失败: {e}", lock.display())),
            }
        }
        // 拿到锁了：把 pid 写出来，给「第二个进程」的报错用，也方便人排查。
        let pid_file = data_dir.join("panel.pid");
        let _ = std::fs::write(&pid_file, format!("{}\n", std::process::id()));
        Ok(Self { conn, pid_file })
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        let _ = self.conn.execute_batch("ROLLBACK;");
        // 只删自己的（正常退出路径；崩溃时文件留着，但锁已被内核释放，下一个进程会覆盖）
        let _ = std::fs::remove_file(&self.pid_file);
    }
}

fn is_busy(e: &rusqlite::Error) -> bool {
    matches!(
        e,
        rusqlite::Error::SqliteFailure(err, _)
            if err.code == rusqlite::ErrorCode::DatabaseBusy
                || err.code == rusqlite::ErrorCode::DatabaseLocked
    )
}

#[cfg(test)]
#[path = "instance_tests.rs"]
mod tests;
