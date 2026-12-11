//! 不带引擎也要有的几样东西：host op 的名字表、SQL 的绑定与编码。
//!
//! 它们在 hostapi（随引擎编译）里活得很好，但两处**不带引擎**的地方要用：
//!   ① 外置运行时回调端点 /api/_runner/sqlite（panel-js 直接调它）
//!   ② 按 OP_NAMES 生成 panel-host.mjs（llrt 那份具名导出）
//! 所以搬到这个模块里（2026-12-05）。

use serde_json::{json, Map, Value as Json};

// 网络 op 只剩 fetch（ws_* 已删）：fetch 的实现 = host.mjs 里 node 原生 fetch 的
// 老形状包装（不走面板、没有 SSRF 门），老插件（shop 0.4.3 等）的 host.fetch 调用不能断。
// ws_* 不回来：mcloud 旧版以外的 WS 用户都迁到了插件自己的 WebSocket。
pub(crate) const OP_NAMES: [&str; 25] = [
    // log 是 info 的别名：老插件有 `import { log }`（cmcc 就是），少这个导出整个插件加载失败。
    "log",
    "debug",
    "info",
    "warn",
    "error",
    "fetch",
    "notify",
    "sleep",
    "config",
    "self_config",
    "plugin_dir",
    "plugin_data_dir",
    "sqlite_query",
    "sqlite_exec",
    "register_cron",
    "register_handler",
    "register_web",
    "sidebar",
    "set_job_paused",
    "set_job_summary",
    "set_job_blockers",
    "set_job_schedule",
    "smtp_send",
    "panel_version",
    "panel_at_least",
];


pub(crate) const ROW_CAP: usize = 1000;


pub(crate) fn json_to_sql(v: &Json) -> rusqlite::types::Value {
    use rusqlite::types::Value as S;
    match v {
        Json::Null => S::Null,
        Json::Bool(b) => S::Integer(i64::from(*b)),
        Json::Number(n) => n
            .as_i64()
            .map(S::Integer)
            .unwrap_or_else(|| S::Real(n.as_f64().unwrap_or(0.0))),
        Json::String(s) => S::Text(s.clone()),
        // 数组/对象按 JSON 文本存，读回来是字符串 —— 不假装 SQLite 有 JSON 列类型
        other => S::Text(other.to_string()),
    }
}


pub(crate) fn sql_to_json(v: rusqlite::types::ValueRef<'_>) -> Json {
    use rusqlite::types::ValueRef as R;
    match v {
        R::Null => Json::Null,
        R::Integer(i) => json!(i),
        R::Real(f) => json!(f),
        R::Text(t) => Json::String(String::from_utf8_lossy(t).into_owned()),
        R::Blob(b) => Json::String(format!("<blob {} bytes>", b.len())),
    }
}


/// 参数是 JSON 文本（见 [`WRAP`]）。空/`null` 都是「无参数」。
/// 把 JSON 形式的绑定参数变成 rusqlite 的值（runner 端点也用这一份）。
pub fn params_from_json(v: &Json) -> std::result::Result<Vec<rusqlite::types::Value>, String> {
    Ok(match v {
        Json::Array(a) => a.iter().map(json_to_sql).collect(),
        Json::Null => vec![],
        other => vec![json_to_sql(other)],
    })
}


/// SQL 查询（纯 Rust，同步风格插件和 async op 共用）。
pub async fn db_query(
    db: crate::db::Db,
    sql: String,
    binds: Vec<rusqlite::types::Value>,
) -> std::result::Result<String, String> {
    db.call(move |conn| {
        let mut stmt = conn.prepare(&sql).map_err(|e| format!("SQL 准备失败: {e}"))?;
        let cols: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut rows = stmt
            .query(rusqlite::params_from_iter(binds.iter()))
            .map_err(|e| format!("SQL 查询失败: {e}"))?;
        let mut out = Vec::new();
        let mut truncated = false;
        while let Some(row) = rows.next().map_err(|e| format!("读行失败: {e}"))? {
            if out.len() >= ROW_CAP {
                truncated = true;
                break;
            }
            let mut m = Map::new();
            for (i, name) in cols.iter().enumerate() {
                let v = row.get_ref(i).map_err(|e| format!("取列失败: {e}"))?;
                m.insert(name.clone(), sql_to_json(v));
            }
            out.push(Json::Object(m));
        }
        Ok(json!({ "rows": out, "truncated": truncated }).to_string())
    })
    .await
}


/// SQL 执行（纯 Rust，和 async op 共用）。
pub async fn db_exec(
    db: crate::db::Db,
    sql: String,
    binds: Vec<rusqlite::types::Value>,
) -> std::result::Result<String, String> {
    db.call(move |conn| {
        // ⚠ 不能用 execute() 的返回值当 changes，也不能无条件读 last_insert_rowid()：
        // 两者都是**连接级**状态。execute() 内部读的是 sqlite3_changes，而 DDL
        // （CREATE TABLE 之类）不会重置它 —— 于是返回值是**上一条语句**的残留（实测：
        // CREATE TABLE 报 changes:1 / rowid:2，那是前一条 LogHub 日志 INSERT 的）。
        // 连接是和 LogHub 共用的，日志写入随时插进来，所以这个污染不是偶发。
        // 改法：changes 用 total_changes() 的差值（对 DDL 是 0，对 DML 准确）；
        // rowid 只在它**真的变了**的时候给，否则给 null —— 不撒一个看起来像数的谎。
        let before_rowid = conn.last_insert_rowid();
        let before_total = conn.total_changes();
        conn.execute(&sql, rusqlite::params_from_iter(binds.iter()))
            .map_err(|e| format!("SQL 执行失败: {e}"))?;
        let changes = conn.total_changes() - before_total;
        let after_rowid = conn.last_insert_rowid();
        let rowid = if after_rowid != before_rowid {
            json!(after_rowid)
        } else {
            Json::Null
        };
        Ok(json!({ "changes": changes, "last_insert_rowid": rowid }).to_string())
    })
    .await
}

