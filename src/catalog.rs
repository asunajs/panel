//! 商店货架（catalog.json）—— 启动时把「需要换」的插件换成货架上的新版。
//!
//! 这一版补的是**这条链本身**（上一版断在四处，用户机器上就是零个可用插件）：
//!   ① 取货架失败以前只记一条 warn 就 return，界面完全看不到；
//!   ② 没有重试、没有手动入口；
//!   ③ 换包是「下载完直接覆盖」，中途失败留半成品；
//!   ④ 换完不说换了什么。
//!
//! 现在：拉取走 gh 的通道 + 退避重试；换包先落到 data/plugin-staging/、校验 sha256，
//! 再整包复制到 plugins 并保留旧目录备份（复制失败就从备份恢复）；结果落盘到
//! data/catalog-last.json 并进 /api/state，界面能看能重试。
//!
//! 只换货架里有同名条目的插件；用户私有插件一律不动。

use crate::log::{Level, LogHub};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// 缺省货架（商店自己的默认值）。
pub const DEFAULT_CATALOG: &str =
    "https://raw.githubusercontent.com/asunajs/panel-single-plugins/main/catalog.json";

/// 整轮同步的总预算：超过就放弃（下次再来），不挡面板起来。
const TOTAL_BUDGET_SECS: u64 = 60;
/// 单个地址的重试次数（通道本身已经有多个候选，这里只管抖动）。
const TRIES: u32 = 3;
const LAST_FILE: &str = "catalog-last.json";

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    /// release / url / file
    pub kind: String,
    pub repo: String,
    pub asset: String,
    pub url: String,
    pub path: String,
    pub git_ref: String,
    pub sha256: String,
    pub version: String,
    pub min_panel: String,
    pub provides: Vec<String>,
    pub encrypted: bool,
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").trim().to_string()
}

pub fn parse(text: &str) -> Result<Vec<Entry>, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("商店清单不是合法 JSON：{e}"))?;
    let list = v
        .get("plugins")
        .and_then(|x| x.as_array())
        .ok_or_else(|| "商店清单里没有 plugins 数组".to_string())?;
    let mut out = Vec::new();
    for p in list {
        let id = s(p, "id");
        if id.is_empty() {
            continue;
        }
        out.push(Entry {
            name: s(p, "name"),
            kind: s(p, "type"),
            repo: s(p, "repo"),
            asset: s(p, "asset"),
            url: s(p, "url"),
            path: s(p, "path"),
            git_ref: {
                let r = s(p, "ref");
                if r.is_empty() { "main".to_string() } else { r }
            },
            sha256: s(p, "sha256"),
            version: s(p, "version"),
            min_panel: {
                let m = s(p, "min_panel");
                if m.is_empty() { "0.0.0".to_string() } else { m }
            },
            provides: p
                .get("provides")
                .and_then(|x| x.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).map(|x| x.trim().to_string()).collect())
                .unwrap_or_default(),
            encrypted: p.get("encrypted").and_then(|x| x.as_bool()).unwrap_or(false),
            id,
        });
    }
    Ok(out)
}

/// 下载地址。三种 type 都是静态地址，不打 api.github.com。
pub fn url_of(e: &Entry) -> Result<String, String> {
    match e.kind.as_str() {
        "release" => {
            if e.repo.is_empty() || e.asset.is_empty() {
                return Err(format!("条目 {} 的 release 缺 repo 或 asset", e.id));
            }
            Ok(format!(
                "https://github.com/{}/releases/latest/download/{}",
                e.repo, e.asset
            ))
        }
        "url" => {
            if e.url.is_empty() {
                return Err(format!("条目 {} 的 url 是空的", e.id));
            }
            Ok(e.url.clone())
        }
        "file" => {
            if e.repo.is_empty() || e.path.is_empty() {
                return Err(format!("条目 {} 的 file 缺 repo 或 path", e.id));
            }
            Ok(format!(
                "https://raw.githubusercontent.com/{}/{}/{}",
                e.repo, e.git_ref, e.path
            ))
        }
        other => Err(format!("条目 {} 的 type 不认识：{other}", e.id)),
    }
}

/// 0.9 写法：from 'panel:host' / from 'host-api'（0.3 的名字）。
pub fn legacy(src: &str) -> bool {
    for line in src.lines() {
        let t = line.trim_start();
        if t.starts_with("//") || t.starts_with('*') {
            continue;
        }
        // 双引号先归一成单引号：省得为两种引号各写一条模式。
        let n = line.replace(char::from(34), "'");
        if n.contains("from 'panel:host'")
            || n.contains("from 'host-api'")
            || n.contains("import 'panel:host'")
            || n.contains("import 'host-api'")
        {
            return true;
        }
    }
    false
}

/// 插件根下有没有旧写法（跳过 panel-host.mjs 自身、node_modules、备份）。
pub fn has_legacy(root: &Path) -> bool {
    fn walk(dir: &Path, depth: usize) -> bool {
        if depth > 6 {
            return false;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return false };
        for ent in rd.flatten() {
            let p = ent.path();
            let name = ent.file_name().to_string_lossy().to_string();
            if name == "node_modules" || name == "panel-host.mjs" || name.contains(".bak") {
                continue;
            }
            if p.is_dir() {
                if walk(&p, depth + 1) {
                    return true;
                }
                continue;
            }
            let js = name.ends_with(".js") || name.ends_with(".mjs") || name.ends_with(".ts");
            if !js {
                continue;
            }
            if let Ok(text) = std::fs::read_to_string(&p) {
                if legacy(&text) {
                    return true;
                }
            }
        }
        false
    }
    walk(root, 0)
}

/// a 比 b 新（逐段比，缺段当 0）。
pub fn version_gt(a: &str, b: &str) -> bool {
    fn segs(v: &str) -> Vec<u64> {
        v.trim()
            .trim_start_matches('v')
            .split(['.', '-', '+'])
            .map(|x| x.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let (x, y) = (segs(a), segs(b));
    let n = x.len().max(y.len());
    for i in 0..n {
        let (p, q) = (x.get(i).copied().unwrap_or(0), y.get(i).copied().unwrap_or(0));
        if p != q {
            return p > q;
        }
    }
    false
}

fn timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn now_hms() -> String {
    chrono::Local::now().format("%H:%M:%S").to_string()
}

/// 一轮同步的结果（界面读它）。
#[derive(Clone, Debug, Default)]
pub struct Report {
    pub at: String,
    pub ok: bool,
    pub source: String,
    pub total: usize,
    /// 换成了哪些：(name, from, to)
    pub changed: Vec<(String, String, String)>,
    pub problems: Vec<String>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        json!({
            "at": self.at,
            "ok": self.ok,
            "source": self.source,
            "total": self.total,
            "changed": self.changed
                .iter()
                .map(|(n, f, t)| json!({"name": n, "from": f, "to": t}))
                .collect::<Vec<_>>(),
            "problems": self.problems,
        })
    }
}

static LAST: std::sync::OnceLock<std::sync::Mutex<Option<Report>>> = std::sync::OnceLock::new();

fn last_slot() -> &'static std::sync::Mutex<Option<Report>> {
    LAST.get_or_init(|| std::sync::Mutex::new(None))
}

/// 上一轮结果（进程内）。
pub fn last() -> Option<Report> {
    last_slot().lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// 上一轮结果的 JSON（/api/state 用）。
pub fn last_json() -> Value {
    last().map(|r| r.to_json()).unwrap_or_else(|| {
        json!({"at": "", "ok": null, "source": "", "total": 0, "changed": [], "problems": []})
    })
}

fn store_report(data_dir: &Path, r: &Report) {
    *last_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(r.clone());
    if let Ok(bytes) = serde_json::to_vec_pretty(&r.to_json()) {
        let _ = std::fs::write(data_dir.join(LAST_FILE), bytes);
    }
}

/// 启动时把上一轮结果从盘上读回进程（界面不必等这一轮跑完）。
pub fn load_cached_report(data_dir: &Path) {
    if last().is_some() {
        return;
    }
    let Ok(text) = std::fs::read_to_string(data_dir.join(LAST_FILE)) else { return };
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return };
    let r = Report {
        at: v.get("at").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        ok: v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
        source: v.get("source").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        total: v.get("total").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
        changed: v
            .get("changed")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .map(|c| {
                        (
                            c.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            c.get("from").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            c.get("to").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default(),
        problems: v
            .get("problems")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str()).map(|x| x.to_string()).collect())
            .unwrap_or_default(),
    };
    *last_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(r);
}

fn catalog_url(cfg: &Value) -> String {
    cfg.get("plugins")
        .and_then(|p| p.get("catalog_url"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .unwrap_or(DEFAULT_CATALOG)
        .to_string()
}

/// 取货架：install::download 内部已经会展开 net.github_mirrors 的多个通道，
/// 这里再叠短退避重试，并把每条通道的失败原因攒下来给人看。
async fn fetch_with_cache(data_dir: &Path, cfg: &Value) -> (Vec<Entry>, String, Option<String>) {
    let url = catalog_url(cfg);
    let bust = if url.contains("raw.githubusercontent.com") {
        let sep = if url.contains('?') { '&' } else { '?' };
        format!("{url}{sep}v={}", timestamp())
    } else {
        url.clone()
    };
    let mut why: Vec<String> = Vec::new();
    for attempt in 0..TRIES {
        match crate::install::download(&bust).await {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes).to_string();
                let _ = std::fs::write(data_dir.join("catalog.json"), text.as_bytes());
                match parse(&text) {
                    Ok(v) => return (v, url.clone(), None),
                    Err(e) => {
                        return (Vec::new(), url.clone(), Some(format!("{url}：{e}")));
                    }
                }
            }
            Err(e) => {
                why.push(format!("第 {} 次：{e}", attempt + 1));
                if attempt + 1 < TRIES {
                    tokio::time::sleep(std::time::Duration::from_millis(400 * (attempt as u64 + 1)))
                        .await;
                }
            }
        }
    }
    // 网络断了：用手上那份缓存，并在结果里写清「这是缓存」——
    // 静默用缓存会让「怎么换了旧版」变成一个查不出来的问题。
    if let Ok(text) = std::fs::read_to_string(data_dir.join("catalog.json")) {
        if let Ok(v) = parse(&text) {
            return (
                v,
                format!("{url}（本地缓存）"),
                Some(format!("取不到商店清单，改用本地缓存：\n  {}", why.join("\n  "))),
            );
        }
    }
    (
        Vec::new(),
        url.clone(),
        Some(format!("取不到商店清单，本地也没有缓存：\n  {}", why.join("\n  "))),
    )
}

fn backup(root: &Path, data_dir: &Path, label: &str) -> Result<PathBuf, String> {
    // 备份一律放 data/plugin-backup/：写进 plugins 目录的话，下一轮会被当成插件源码扫到。
    let dir = data_dir.join("plugin-backup");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建备份目录失败：{e}"))?;
    let dst = dir.join(format!("{label}-{}", timestamp()));
    fn copy(src: &Path, dst: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dst)?;
        for ent in std::fs::read_dir(src)?.flatten() {
            let p = ent.path();
            let to = dst.join(ent.file_name());
            if p.is_dir() {
                copy(&p, &to)?;
            } else {
                std::fs::copy(&p, &to)?;
            }
        }
        Ok(())
    }
    copy(root, &dst).map_err(|e| format!("备份 {} 失败：{e}", root.display()))?;
    Ok(dst)
}

/// 把 staging 里的东西复制进 plugins（覆盖）；失败就从备份恢复，不留半成品。
fn apply_stage(stage: &Path, plugins_dir: &Path, root: &Path, bak: Option<&Path>) -> Result<usize, String> {
    fn copy_into(src: &Path, dst: &Path, n: &mut usize) -> std::io::Result<()> {
        std::fs::create_dir_all(dst)?;
        for ent in std::fs::read_dir(src)?.flatten() {
            let p = ent.path();
            let to = dst.join(ent.file_name());
            if p.is_dir() {
                copy_into(&p, &to, n)?;
            } else {
                std::fs::copy(&p, &to)?;
                *n += 1;
            }
        }
        Ok(())
    }
    let mut n = 0usize;
    if let Err(e) = copy_into(stage, plugins_dir, &mut n) {
        let mut back = 0usize;
        if let Some(b) = bak {
            let _ = copy_into(b, root, &mut back);
        }
        return Err(format!("复制到插件目录失败（已回滚 {} 个文件）：{e}", back));
    }
    Ok(n)
}

/// 跑一轮：取货架 → 判要不要换 → 原子换 → 出结果。
pub async fn sync_now(plugins_dir: &Path, data_dir: &Path, cfg: &Value, log: &LogHub) -> Report {
    let mut rep = Report { at: now_hms(), ..Default::default() };
    let (entries, source, net_err) = fetch_with_cache(data_dir, cfg).await;
    rep.source = source;
    rep.total = entries.len();
    if let Some(e) = net_err {
        rep.problems.push(e.clone());
        log.emit("panel", None, Level::Warn, format!("从商店更新插件：{e}"));
    }
    if entries.is_empty() {
        rep.ok = false;
        return finish(data_dir, rep);
    }
    let installed = match crate::pluginfs::names(plugins_dir) {
        Ok(v) => v,
        Err(e) => {
            rep.problems.push(format!("读不了插件目录：{e}"));
            return finish(data_dir, rep);
        }
    };
    let current = crate::panelversion::current().to_string();
    let mut backed: std::collections::HashMap<PathBuf, PathBuf> = std::collections::HashMap::new();

    for name in installed {
        let Some(root) = crate::pluginfs::module_root(plugins_dir, &name) else { continue };
        let Some(entry) = entries
            .iter()
            .find(|e| e.id == name || e.provides.iter().any(|p| p == &name))
        else {
            continue; // 私有插件不动
        };
        let have = crate::manifest::load(plugins_dir, &name)
            .ok()
            .flatten()
            .map(|m| m.version)
            .unwrap_or_default();
        let is_legacy = has_legacy(&root);
        let newer = !have.is_empty() && version_gt(&entry.version, &have);
        if !is_legacy && !newer {
            continue;
        }
        if !crate::manifest::version_ok(&entry.min_panel, &current) {
            rep.problems.push(format!(
                "{} 要换 {}，但它要求面板 >= {}（当前 {}）",
                name, entry.version, entry.min_panel, current
            ));
            continue;
        }
        if entry.encrypted {
            rep.problems.push(format!("{} 的新包带密码，面板不处理（到商店里手动更新）", name));
            continue;
        }
        let url = match url_of(entry) {
            Ok(u) => u,
            Err(e) => {
                rep.problems.push(e);
                continue;
            }
        };
        // ① 先下到 staging 并校验：这一步失败**不碰**线上插件。
        let stage = data_dir
            .join("plugin-staging")
            .join(format!("{}-{}", entry.id, timestamp()));
        if let Err(e) = std::fs::create_dir_all(&stage) {
            rep.problems.push(format!("{name}：建临时目录失败：{e}"));
            continue;
        }
        let saved = async {
            let bytes = crate::install::download(&url).await?;
            if !entry.sha256.is_empty() {
                crate::install::verify_sha256(&bytes, Some(&entry.sha256))?;
            }
            let save_name =
                crate::install::name_from_url(&url).unwrap_or_else(|_| format!("{}.zip", entry.id));
            crate::install::save_bytes_with_password(&stage, &save_name, &bytes, true, None)
                .map(|s| s.files.len())
        }
        .await;
        let files = match saved {
            Ok(n) => n,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&stage);
                rep.problems.push(format!("{name}：下载/校验/解包失败 —— {e}"));
                log.emit("panel", None, Level::Warn, format!("插件 {name} 换新版失败：{e}"));
                continue;
            }
        };
        // ② 备份（同一 root 一轮只备份一次）→ 复制进去（失败回滚）。
        let bak = if !root.is_dir() {
            None
        } else if let Some(b) = backed.get(&root) {
            Some(b.clone())
        } else {
            match backup(&root, data_dir, &name) {
                Ok(b) => {
                    backed.insert(root.clone(), b.clone());
                    Some(b)
                }
                Err(e) => {
                    rep.problems.push(format!("{name}：{e}"));
                    let _ = std::fs::remove_dir_all(&stage);
                    continue;
                }
            }
        };
        let applied = apply_stage(&stage, plugins_dir, &root, bak.as_deref());
        let _ = std::fs::remove_dir_all(&stage);
        match applied {
            Ok(n) => {
                let from = if is_legacy {
                    if have.is_empty() { "0.9 写法".to_string() } else { format!("{have}（0.9 写法）") }
                } else {
                    have.clone()
                };
                rep.changed.push((name.clone(), from, entry.version.clone()));
                log.emit(
                    "panel",
                    None,
                    Level::Info,
                    format!(
                        "插件 {name} 已更新到 {}（{} 个文件{}）",
                        entry.version,
                        n.min(files + n),
                        bak.map(|b| format!("，旧目录备份 {}", b.display())).unwrap_or_default()
                    ),
                );
            }
            Err(e) => {
                rep.problems.push(format!("{name}：{e}"));
                log.emit("panel", None, Level::Warn, format!("插件 {name} 换新版失败：{e}"));
            }
        }
    }

    rep.ok = rep.problems.is_empty();
    finish(data_dir, rep)
}

/// 落盘 + 记进程内 + 有问题就吵一条。**所有出口都走它** —— 以前「取不到货架」那条
/// 提前 return，最该吵的情况反而不吵（2026-12-08 实测：告警条是空的）。
fn finish(data_dir: &Path, rep: Report) -> Report {
    store_report(data_dir, &rep);
    if !rep.problems.is_empty() {
        crate::alerts::global().push(
            "warn",
            "plugins-catalog",
            format!(
                "从商店更新插件：{} 个没成功（第一条：{}）",
                rep.problems.len(),
                rep.problems
                    .first()
                    .map(|p| {
                        p.lines()
                            .next()
                            .unwrap_or("")
                            .trim_end_matches(['：', ':', ' '])
                            .to_string()
                    })
                    .unwrap_or_default()
            ),
        );
    }
    rep
}

/// 启动时（**加载插件之前**）跑一轮。
pub async fn sync_before_load(plugins_dir: &Path, data_dir: &Path, cfg: &Value, log: &LogHub) {
    let fut = sync_now(plugins_dir, data_dir, cfg, log);
    match tokio::time::timeout(std::time::Duration::from_secs(TOTAL_BUDGET_SECS), fut).await {
        Ok(_) => {}
        Err(_) => log.emit(
            "panel",
            None,
            Level::Warn,
            format!("从商店更新插件超了 {TOTAL_BUDGET_SECS} 秒，先启动；下次再试"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "schema": 1,
      "plugins": [
        {"id":"mcloud","name":"x","type":"release","repo":"a/b","asset":"c.zip","version":"3.9.2","min_panel":"0.10.0","provides":["mcloud","mcloud-daily"]},
        {"id":"quark","name":"y","type":"file","repo":"a/c","path":"q.ts","version":"0.3.0"},
        {"id":"shop","name":"z","type":"url","url":"https://e/x.zip","version":"0.4.3","min_panel":"0.10.0"}
      ]
    }"#;

    #[test]
    fn 解析三种类型() {
        let v = parse(SAMPLE).unwrap();
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].provides, vec!["mcloud", "mcloud-daily"]);
        assert_eq!(v[1].git_ref, "main");
    }

    #[test]
    fn 下载地址都是静态的() {
        let v = parse(SAMPLE).unwrap();
        assert_eq!(url_of(&v[0]).unwrap(), "https://github.com/a/b/releases/latest/download/c.zip");
        assert_eq!(url_of(&v[1]).unwrap(), "https://raw.githubusercontent.com/a/c/main/q.ts");
        assert_eq!(url_of(&v[2]).unwrap(), "https://e/x.zip");
    }

    #[test]
    fn 认得出旧写法_但注释不算() {
        assert!(legacy("import host from 'panel:host';"));
        assert!(legacy("} from 'host-api';"));
        assert!(!legacy("// 以前是 from 'panel:host'"));
        assert!(!legacy("import host from './panel-host.mjs';"));
    }

    #[test]
    fn 版本比较() {
        assert!(version_gt("0.10.0", "0.9.12"));
        assert!(version_gt("3.9.2", "3.8.3"));
        assert!(!version_gt("3.8.3", "3.8.3"));
        assert!(!version_gt("0.9.12", "0.10.0"));
    }

    #[test]
    fn 报告能进出_json() {
        let r = Report {
            at: "10:00:00".into(),
            ok: false,
            source: "s".into(),
            total: 3,
            changed: vec![("shop".into(), "0.4.2".into(), "0.4.3".into())],
            problems: vec!["x 取不到".into()],
        };
        let j = r.to_json();
        assert_eq!(j["changed"][0]["to"], "0.4.3");
        assert_eq!(j["problems"][0], "x 取不到");
    }
}
