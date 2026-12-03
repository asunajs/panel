//! SQLite 持久化层：专用 actor 线程独占 `Connection`。
//!
//! 为什么不用基线那种 `Arc<Mutex<Connection>>`：`std::sync::Mutex` 会 poison，
//! 基线里 168 处 `lock().unwrap()` 意味着任何一次 panic 之后所有 DB 调用全变 500。
//! actor 没有锁可 poison，错误一律沿 `Result` 向上传。

use std::path::Path;

use rusqlite::Connection;
use tokio::sync::{mpsc, oneshot};

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Db(mpsc::UnboundedSender<Job>);

impl Db {
    /// 起 actor 线程。建表失败直接返回 Err —— 面板不该带着半个 schema 启动。
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut conn = Connection::open(path).map_err(|e| format!("打开数据库失败: {e}"))?;
        migrate(&mut conn)?;
        let (tx, mut rx) = mpsc::unbounded_channel::<Job>();
        std::thread::Builder::new()
            .name("panel-db".into())
            .spawn(move || {
                while let Some(job) = rx.blocking_recv() {
                    job(&mut conn);
                }
            })
            .map_err(|e| format!("起 DB 线程失败: {e}"))?;
        Ok(Self(tx))
    }

    /// 每次调用自带一条 typed oneshot，所以返回值不用擦成 JSON 再解回来。
    pub async fn call<T, F>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let (tx, rx) = oneshot::channel::<Result<T, String>>();
        let job: Job = Box::new(move |conn| {
            let _ = tx.send(f(conn));
        });
        self.0.send(job).map_err(|_| "DB actor 已退出".to_string())?;
        rx.await.map_err(|_| "DB actor 丢了回复".to_string())?
    }
}

fn migrate(conn: &mut Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS plugins (
            name        TEXT PRIMARY KEY,
            path        TEXT NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            loaded_at   INTEGER
        );

        CREATE TABLE IF NOT EXISTS tasks (
            id          INTEGER PRIMARY KEY,
            plugin      TEXT NOT NULL,
            name        TEXT NOT NULL,
            cron        TEXT NOT NULL,
            budget_ms   INTEGER NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            next_at     INTEGER,
            UNIQUE(plugin, name)
        );

        CREATE TABLE IF NOT EXISTS notifications (
            id      INTEGER PRIMARY KEY,
            ts      INTEGER NOT NULL,
            level   TEXT NOT NULL,
            plugin  TEXT NOT NULL,
            task    TEXT,
            run_id  INTEGER,
            title   TEXT NOT NULL,
            body    TEXT NOT NULL,
            read    INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS notifications_ts ON notifications(ts DESC);

        -- 外部通知渠道的发件箱：一条 = 一次「要发到某个渠道」的尝试。
        -- 为什么要有它：webhook / SMTP 失败是常态（对端重启、网络抖动），
        -- 失败一次就把这条通知丢掉，等于渠道形同虚设。done: 0=待发 1=成功 2=放弃。
        CREATE TABLE IF NOT EXISTS notify_outbox (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            ts         INTEGER NOT NULL,
            channel    TEXT NOT NULL,
            kind       TEXT NOT NULL,
            title      TEXT NOT NULL,
            body       TEXT NOT NULL,
            payload    TEXT NOT NULL,
            attempts   INTEGER NOT NULL DEFAULT 0,
            next_try   INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '',
            done       INTEGER NOT NULL DEFAULT 0,
            repeat     INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS notify_outbox_due ON notify_outbox(done, next_try);

        CREATE TABLE IF NOT EXISTS scripts (
            name        TEXT PRIMARY KEY,
            cron        TEXT,
            budget_ms   INTEGER NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 1,
            next_at     INTEGER,
            updated_at  INTEGER NOT NULL,
            runtime     TEXT NOT NULL DEFAULT 'node',
            title       TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS runs (
            id          INTEGER PRIMARY KEY,
            plugin      TEXT NOT NULL,
            task        TEXT NOT NULL,
            started_at  INTEGER NOT NULL,
            ended_at    INTEGER,
            status      TEXT NOT NULL,
            error       TEXT
        );
        CREATE INDEX IF NOT EXISTS runs_plugin_started ON runs(plugin, started_at DESC);
        -- 脚本页/任务页的「上一次运行」是 (plugin, task) → 最新一条。
        -- 没有这条索引时实测 1.5 万行同插件要 9ms/行，还带 USE TEMP B-TREE FOR ORDER BY。
        CREATE INDEX IF NOT EXISTS runs_plugin_task_id ON runs(plugin, task, id DESC);
        -- 一次性调用的**请求队列**（`host.run_once`）。
        --
        -- 为什么是一张表而不是内存队列：调用方现在是**子进程**（一条任务一个进程），
        -- 它和主进程之间只有这份库。写一行 = 请求一次；主进程每秒捡起来起一个新进程。
        -- 子进程崩了也不丢（行还在），主进程重启也不丢。
        CREATE TABLE IF NOT EXISTS oneoff (
            id          INTEGER PRIMARY KEY,
            plugin      TEXT NOT NULL,
            handler     TEXT NOT NULL,
            params      TEXT,
            budget_ms   INTEGER NOT NULL,
            at          INTEGER,          -- 最早什么时候可以跑（NULL = 立刻）
            created_at  INTEGER NOT NULL,
            picked_at   INTEGER           -- 已被主进程认领（起进程）的时刻
        );
        CREATE INDEX IF NOT EXISTS oneoff_pending ON oneoff(picked_at, at);

        CREATE TABLE IF NOT EXISTS logs (
            id          INTEGER PRIMARY KEY,
            run_id      INTEGER,
            plugin      TEXT NOT NULL,
            level       TEXT NOT NULL,
            ts          INTEGER NOT NULL,
            message     TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS logs_run ON logs(run_id);
        ",
    )
    .map_err(|e| format!("建表失败: {e}"))?;

    // 后加的列都走这条：SQLite 没有 ADD COLUMN IF NOT EXISTS。
    // 插件级「暂停」：不卸载，只是不再触发它的定时任务。
    if !has_column(conn, "plugins", "suspended")? {
        conn.execute(
            "ALTER TABLE plugins ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(|e| format!("加 suspended 失败: {e}"))?;
    }
    // 发件箱的「重复次数」：同一个失败连着来 5 次，不该发 5 条。
    if !has_column(conn, "notify_outbox", "repeat")? {
        conn.execute(
            "ALTER TABLE notify_outbox ADD COLUMN repeat INTEGER NOT NULL DEFAULT 1",
            [],
        )
        .map_err(|e| format!("加 repeat 失败: {e}"))?;
    }
    // 脚本的「运行时」（2026-11-14，脚本改第三方程序模型）：sh / node / bun / python3 /
    // bin（直接执行文件本身）/ 自定义命令串。旧库没有这一列，存量脚本默认 'node'。
    if !has_column(conn, "scripts", "runtime")? {
        conn.execute(
            "ALTER TABLE scripts ADD COLUMN runtime TEXT NOT NULL DEFAULT 'node'",
            [],
        )
        .map_err(|e| format!("加 scripts.runtime 失败: {e}"))?;
    }
    // 脚本的「任务名」（2026-11-14）：用户设置的显示名，运行记录/日志按它记账；
    // 空 = 用文件名。文件名是存储键，任务名是给人看的。
    if !has_column(conn, "scripts", "title")? {
        conn.execute(
            "ALTER TABLE scripts ADD COLUMN title TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("加 scripts.title 失败: {e}"))?;
    }
    // 定时推送要记住「上次什么时候发的」，不然每次 tick 都会重发。
    conn.execute(
        "CREATE TABLE IF NOT EXISTS notify_route_state (
            route     TEXT PRIMARY KEY,
            last_fire INTEGER NOT NULL
        )",
        [],
    )
    .map_err(|e| format!("建 notify_route_state 失败: {e}"))?;
    // 发件箱要知道「这条是哪个推送触发的」（渠道与推送分开了）。
    if !has_column(conn, "notify_outbox", "route")? {
        conn.execute(
            "ALTER TABLE notify_outbox ADD COLUMN route TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("加 route 失败: {e}"))?;
    }
    // 懒加载要知道「这个插件上次加载时有没有界面」——
    // 有界面的必须立刻加载（用户可能正打开着它），没有的可以等下一次到点前再装。
    // 日志要能按「来源」分开看 —— 面板自己的、插件内部的、脚本的、
    // 以及 **HTTP 请求错误**。最后一种最需要隔离：有人刷 404/401 的时候，
    // 它会以每秒几十条的速度把面板自己的日志挤没。
    if !has_column(conn, "logs", "source")? {
        conn.execute(
            "ALTER TABLE logs ADD COLUMN source TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("加 logs.source 失败: {e}"))?;
        // 存量行回填：面板 / @script（脚本）/ 其它（插件）。
        conn.execute(
            "UPDATE logs SET source = CASE \
                WHEN plugin = 'panel' THEN 'panel' \
                WHEN plugin LIKE '@%' THEN 'script' \
                ELSE 'plugin' END \
             WHERE source = ''",
            [],
        )
        .map_err(|e| format!("回填 logs.source 失败: {e}"))?;
    }
    for (col, ddl) in [
        ("has_web", "ALTER TABLE plugins ADD COLUMN has_web INTEGER NOT NULL DEFAULT 0"),
        ("has_nav", "ALTER TABLE plugins ADD COLUMN has_nav INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !has_column(conn, "plugins", col)? {
            conn.execute(ddl, [])
                .map_err(|e| format!("加 {col} 失败: {e}"))?;
        }
    }
    for (col, ddl) in [
        ("override_expr", "ALTER TABLE tasks ADD COLUMN override_expr TEXT"),
        ("summary", "ALTER TABLE tasks ADD COLUMN summary TEXT"),
        ("blockers", "ALTER TABLE tasks ADD COLUMN blockers TEXT NOT NULL DEFAULT '[]'"),
        ("lead_ms", "ALTER TABLE tasks ADD COLUMN lead_ms INTEGER"),
        // 任务删除的墓碑（NULL = 没删）。插件重载时靠它判断「这条是用户删的」
        ("deleted_at", "ALTER TABLE tasks ADD COLUMN deleted_at INTEGER"),
        // cron 归「面板所有、插件只给建议」——
        //   生效的是 cron / budget_ms（以用户在界面上的改动为准），下面这四个存插件最近一次的建议。
        ("suggest_cron", "ALTER TABLE tasks ADD COLUMN suggest_cron TEXT"),
        (
            "suggest_budget_ms",
            "ALTER TABLE tasks ADD COLUMN suggest_budget_ms INTEGER",
        ),
        (
            "suggest_lead_ms",
            "ALTER TABLE tasks ADD COLUMN suggest_lead_ms INTEGER",
        ),
        // 1 = 这条任务只是插件建议（插件更新引入的新任务名），还没被用户采纳 → 不调度
        (
            "pending_adopt",
            "ALTER TABLE tasks ADD COLUMN pending_adopt INTEGER NOT NULL DEFAULT 0",
        ),
        // 人改过的单次预算（NULL = 跟着插件注册走）。和 lead_ms 同构：
        // 插件每次加载都会重算注册值，人改的那份必须落库，否则重载就冲回去。
        (
            "override_budget_ms",
            "ALTER TABLE tasks ADD COLUMN override_budget_ms INTEGER",
        ),
    ] {
        if !has_column(conn, "tasks", col)? {
            conn.execute(ddl, [])
                .map_err(|e| format!("加 {col} 失败: {e}"))?;
        }
    }

    // `runs` 的三列：0.4 的 runs 一行先以 `status='running'` 落库、跑完回填 `ended_at`/`error`。
    // 老库（0.3.x 的库直接指过来，或者更早的 0.4 快照）没有 `status` —— 不补的话不光
    // 「清理旧记录」报 `no such column: status`，**凡是查 runs 的地方全炸**（运行记录页、
    // 上次运行、retention 每一拍）。用户 2026-11-22 报的就是这个。
    let runs_patched = if !has_column(conn, "runs", "status")? {
        conn.execute(
            "ALTER TABLE runs ADD COLUMN status TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(|e| format!("加 runs.status 失败: {e}"))?;
        true
    } else {
        false
    };
    for (col, ddl) in [
        ("ended_at", "ALTER TABLE runs ADD COLUMN ended_at INTEGER"),
        ("error", "ALTER TABLE runs ADD COLUMN error TEXT"),
    ] {
        if !has_column(conn, "runs", col)? {
            conn.execute(ddl, [])
                .map_err(|e| format!("加 runs.{col} 失败: {e}"))?;
        }
    }
    if runs_patched {
        // 老库如果有 `ok` 列（0.3.x 就是这样记结果的），按它回填；没有就当成功 ——
        // 老记录里没留下失败原因的，编不出来也不该瞎猜。
        let sql = if has_column(conn, "runs", "ok")? {
            "UPDATE runs SET status = CASE WHEN ifnull(ok, 1) <> 0 THEN 'ok' ELSE 'error' END \
             WHERE status = ''"
        } else {
            "UPDATE runs SET status = 'ok' WHERE status = ''"
        };
        conn.execute(sql, [])
            .map_err(|e| format!("回填 runs.status 失败: {e}"))?;
        // 说清楚：这是老形状的库，能跑但建议搬一份干净的。
        eprintln!(
            "⚠ 这个数据库是 0.3.x 形状的（runs 表没有 status 列，已自动补上并回填）。\n\
             这次能跑，但建议用 `panel migrate` 把它搬成 0.4 的形状再用，别直接指着老目录。"
        );
    }
    Ok(())
}

/// 表里有没有这一列（pragma table_info）。
fn has_column(conn: &Connection, table: &str, col: &str) -> Result<bool, String> {
    let mut st = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| format!("读表结构失败: {e}"))?;
    let names: Vec<String> = st
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    Ok(names.iter().any(|n| n == col))
}

/// 库里的「已暂停」插件名单（`plugins.suspended = 1`）。
///
/// 暂停 ≠ 停用：停用会卸载且重启不再加载（`disable`），暂停只是**不触发定时任务** ——
/// 界面仍能打开、手动运行照旧能跑，但**不保证插件驻留内存**（空闲卸载
/// 也会把它收走，用到时 `ensure_loaded` 自动装回）。重启后仍记得。
pub async fn plugin_suspended_names(db: &Db) -> Vec<String> {
    let rows = db
        .call(|c| {
            let mut st = c
                .prepare("SELECT name FROM plugins WHERE suspended=1 ORDER BY name")
                .map_err(|e| e.to_string())?;
            let v: Vec<String> = st
                .query_map([], |r| r.get(0))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            Ok(v)
        })
        .await;
    rows.unwrap_or_default()
}

/// 写「暂停」标记。用 upsert：这个插件可能还没在 `plugins` 表里留过行。
pub async fn set_plugin_suspended(db: &Db, name: &str, suspended: bool) -> Result<(), String> {
    let name = name.to_string();
    db.call(move |c| {
        c.execute(
            "INSERT INTO plugins(name,path,enabled,suspended) VALUES(?1,'',1,?2)
             ON CONFLICT(name) DO UPDATE SET suspended=excluded.suspended",
            rusqlite::params![name, suspended as i64],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
}

/// 库里的「已禁用」插件名单（`plugins.enabled = 0`）。
///
/// 启动加载和 `/api/state` 都用这一份判据 —— 两处不一致就会出现
/// 「界面说禁用了，重启又活了」。
/// 记下「这个插件有没有 web 路由 / 侧栏入口」。
///
/// 懒加载的判据靠它：有界面的插件不能省（用户可能正打开着），
/// 没有的才能等下一次到点前再装。首次加载时会补上这一行。
///
/// **只增不减**（MAX）：一次加载里 register_web / sidebar 的注册消息可能比 Loaded 晚到，
/// 那样 Loaded 会先写下 0 —— 之后那条注册没来得及写就重启，库里就停在 0，下次启动
/// 会把有界面的插件省掉（实测：mcloud 被跳过，界面打不开）。
/// 单调的代价是「插件自己把界面删了」也会被当成有界面 —— 比界面打不开好。
pub async fn note_surface(db: &Db, name: &str, has_web: bool, has_nav: bool) {
    let name = name.to_string();
    let _ = db
        .call(move |c| {
            c.execute(
                "INSERT INTO plugins(name, path, enabled, has_web, has_nav)
                 VALUES(?1, '', 1, ?2, ?3)
                 ON CONFLICT(name) DO UPDATE SET
                   has_web = MAX(has_web, excluded.has_web),
                   has_nav = MAX(has_nav, excluded.has_nav)",
                rusqlite::params![name, has_web as i64, has_nav as i64],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .await;
}

/// 每个插件「有没有界面」的上次记录。没有记录的插件 = 从没加载过（要加载一次去发现）。
pub async fn plugin_surfaces(db: &Db) -> std::collections::HashMap<String, (bool, bool)> {
    let rows = db
        .call(|c| {
            let mut st = c
                .prepare("SELECT name, has_web, has_nav FROM plugins")
                .map_err(|e| e.to_string())?;
            let out: Vec<(String, i64, i64)> = st
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            Ok(out)
        })
        .await
        .unwrap_or_default();
    rows.into_iter()
        .map(|(n, w, v)| (n, (w != 0, v != 0)))
        .collect()
}

/// 库里记着的任务（还没删的），给懒加载起步用：不加载插件也能把它们列进任务表。
///
/// 返回 (plugin, name, cron, budget_ms, enabled, next_at, deleted_at, suggest_cron,
/// suggest_budget_ms, override_budget_ms)。
#[allow(clippy::type_complexity)]
/// 最后两项是预算的两个口径，占位任务必须分开用：
/// `suggest_budget_ms` 是插件注册时给的**建议**，`override_budget_ms` 是人改的那份。
/// 拿生效的 `budget_ms` 当建议，「恢复插件建议」就变成「把覆盖再抄一遍」——
/// 和 `suggest_cron` 是同一个坑（2026-11-16 在 cron 上踩过，2026-11-29 在预算上又踩了一次）。
///
/// 库里 `tasks` 表的原始行（enabled 还是 0/1）。
type RawTaskRow = (
    String,
    String,
    String,
    i64,
    i64,
    Option<i64>,
    Option<i64>,
    Option<String>,
    Option<i64>,
    Option<i64>,
);

/// 库里存着的任务行（插件、任务名、标题、预算、启用、下次时间、上次时间）。
/// clippy: too complex（review A2）——起名字比数位置强。
/// 最后一项是插件注册时给的那条调度（`tasks.suggest_cron`）：
/// 按需加载的占位任务要靠它算「有没有被用户覆盖」和「恢复默认」。
pub type SavedTaskRow = (
    String,
    String,
    String,
    i64,
    bool,
    Option<i64>,
    Option<i64>,
    Option<String>,
    Option<i64>,
    Option<i64>,
);

pub async fn saved_task_rows(db: &Db) -> Vec<SavedTaskRow> {
    db.call(|c| {
        let mut st = c
            .prepare(
                "SELECT plugin, name, cron, budget_ms, enabled, next_at, deleted_at, suggest_cron,
                        suggest_budget_ms, override_budget_ms
                   FROM tasks ORDER BY plugin, name",
            )
            .map_err(|e| e.to_string())?;
        let out: Vec<RawTaskRow> = st
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        Ok(out
            .into_iter()
            .map(|(p, n, c, b, e, nx, d, sg, sb, ob)| (p, n, c, b, e != 0, nx, d, sg, sb, ob))
            .collect())
    })
    .await
    .unwrap_or_default()
}

pub async fn plugin_disabled_names(db: &Db) -> Vec<String> {
    let rows = db
        .call(|c| {
            let mut st = c
                .prepare("SELECT name FROM plugins WHERE enabled=0 ORDER BY name")
                .map_err(|e| e.to_string())?;
            let v: Vec<String> = st
                .query_map([], |r| r.get(0))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            Ok(v)
        })
        .await;
    rows.unwrap_or_default()
}

/// 置插件启用/禁用（**持久**：重启后仍然生效）。
pub async fn set_plugin_enabled(db: &Db, name: &str, enabled: bool) -> Result<(), String> {
    let name = name.to_string();
    db.call(move |c| {
        c.execute(
            "INSERT INTO plugins(name,path,enabled) VALUES(?1,'',?2)
             ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled",
            rusqlite::params![name, enabled as i64],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
    .await
}

/// 启动时收尾：把上次没跑完的运行记录标成失败。
///
/// `runs` 先写一行 `status='running'`，跑完再回填 `ended_at` + 结果。面板被 kill -9 /
/// 断电时那行就永远停在 running：界面会一直显示「运行中」，而且永远不会有人来收尾。
/// 启动时统一标成 error 并写明原因 —— 比留一条假「运行中」诚实。
/// 「面板重启时收尾了 N 条没跑完的运行」这条通知的内容。
///
/// 单独拿出来是为了能测：面板是「没人看着也在跑东西」的地方，被杀掉的那次运行
/// 正是最该让人知道的事 —— 只写进日志等于默认有人会去翻。
pub fn stale_notice(n: usize) -> crate::notify::Notice {
    crate::notify::Notice {
        push: true,
        event: "system",
        level: "warn",
        plugin: "panel".to_string(),
        task: None,
        run_id: None,
        title: format!("面板重启：{n} 条运行没有跑完"),
        body: "上一次进程被杀（或崩溃）时还在跑的运行，已按失败收尾。运行记录里筛 status=error 能看是哪些。"
            .to_string(),
    }
}

pub async fn reap_stale_runs(db: &Db) -> Result<usize, String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    db.call(move |c| {
        c.execute(
            "UPDATE runs SET status='error', ended_at=?1, error=?2 WHERE status='running'",
            rusqlite::params![now, "面板重启：这次运行没有跑完（进程被杀或崩溃）"],
        )
        .map_err(|e| format!("收尾未完成的运行记录失败: {e}"))
    })
    .await
}

#[cfg(test)]
#[path = "db_tests.rs"]
mod tests;
