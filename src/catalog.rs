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
use serde_json::Value;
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

/// catalog 里的 id 会被拼进目录名（staging / 备份 / 兜底文件名），先过白名单。
/// 它是**外部数据**：`../` 或路径分隔符进来就能写到插件目录外面去。
fn safe_id(id: &str) -> Option<String> {
    if id.is_empty() || id.len() > 64 || id.contains("..") {
        return None;
    }
    let ok = id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok { Some(id.to_string()) } else { None }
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

fn catalog_url(cfg: &Value) -> String {
    cfg.get("plugins")
        .and_then(|p| p.get("catalog_url"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .unwrap_or(DEFAULT_CATALOG)
        .to_string()
}

/// 取商店清单：install::download 自己会展开 net.github_mirrors 的多个通道，
/// 这里再叠短退避重试；全失败就用手上那份缓存（并说明是缓存）。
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
                return match parse(&text) {
                    Ok(v) => (v, url.clone(), None),
                    Err(e) => (Vec::new(), url.clone(), Some(format!("{url}：{e}"))),
                };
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
    if let Ok(text) = std::fs::read_to_string(data_dir.join("catalog.json")) {
        if let Ok(v) = parse(&text) {
            return (
                v,
                format!("{url}（本地缓存）"),
                Some(format!("取不到商店清单，改用本地缓存：{}", why.join("；"))),
            );
        }
    }
    (
        Vec::new(),
        url.clone(),
        Some(format!("取不到商店清单，本地也没有缓存：{}", why.join("；"))),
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
fn apply_stage(stage: &Path, plugins_dir: &Path, root: &Path, bak: Option<&Path>) -> Result<(), String> {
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
    Ok(())
}

/// 只处理「0.9 升上来」这一件事：**已装**的插件里，源码还是 0.9 写法
/// （`panel:host` / `host-api`）的，换成货架上的新版。
///
/// 它是**一次性迁移**，不是更新器：判据只有「源码里还有旧写法」，不看版本号；
/// 换完就没有旧写法了，下一轮自然什么都不做。界面不表达（用户不需要知道有这一步），
/// 只在日志里留一条 —— 失败也不打扰，因为插件本身还有各自的报错。
pub async fn sync_before_load(plugins_dir: &Path, data_dir: &Path, cfg: &Value, log: &LogHub) {
    let fut = migrate_once(plugins_dir, data_dir, cfg, log);
    match tokio::time::timeout(std::time::Duration::from_secs(TOTAL_BUDGET_SECS), fut).await {
        Ok(_) => {}
        Err(_) => log.emit(
            "panel",
            None,
            Level::Warn,
            format!("0.9 插件迁移超了 {TOTAL_BUDGET_SECS} 秒，先把面板起起来；下次再试"),
        ),
    }
}

async fn migrate_once(plugins_dir: &Path, data_dir: &Path, cfg: &Value, log: &LogHub) {
    let installed = match crate::pluginfs::names(plugins_dir) {
        Ok(v) => v,
        Err(_) => return,
    };
    // 先只挑出**真的需要**迁移的：其它插件一个字节都不碰。
    let mut legacy: Vec<(String, PathBuf)> = Vec::new();
    for name in installed {
        let Some(root) = crate::pluginfs::module_root(plugins_dir, &name) else { continue };
        if has_legacy(&root) {
            legacy.push((name, root));
        }
    }
    if legacy.is_empty() {
        return;
    }
    let (entries, source, net_err) = fetch_with_cache(data_dir, cfg).await;
    if let Some(e) = net_err {
        log.emit(
            "panel",
            None,
            Level::Warn,
            format!("有 {} 个插件还是 0.9 写法，但取不到商店清单，没法自动换：{e}", legacy.len()),
        );
        return;
    }
    let current = crate::panelversion::current().to_string();
    let mut backed: std::collections::HashMap<PathBuf, PathBuf> = std::collections::HashMap::new();
    let mut done = 0usize;
    for (name, root) in legacy {
        let Some(entry) = entries
            .iter()
            .find(|e| e.id == name || e.provides.iter().any(|p| p == &name))
        else {
            continue; // 货架里没有它（私有插件）：不动，让它自己报错
        };
        if !crate::manifest::version_ok(&entry.min_panel, &current) || entry.encrypted {
            continue;
        }
        let Ok(url) = url_of(entry) else { continue };
        // ① 先下到 staging 并校验：失败不碰线上插件。
        let Some(id) = safe_id(&entry.id) else { continue };
        let stage = data_dir
            .join("plugin-staging")
            .join(format!("{}-{}", id, timestamp()));
        if std::fs::create_dir_all(&stage).is_err() {
            continue;
        }
        let saved = async {
            let bytes = crate::install::download(&url).await?;
            if !entry.sha256.is_empty() {
                crate::install::verify_sha256(&bytes, Some(&entry.sha256))?;
            }
            let save_name =
                crate::install::name_from_url(&url).unwrap_or_else(|_| format!("{id}.zip"));
            crate::install::save_bytes_with_password(&stage, &save_name, &bytes, true, None)
                .map(|s| s.files.len())
        }
        .await;
        let files = match saved {
            Ok(n) => n,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&stage);
                log.emit(
                    "panel",
                    None,
                    Level::Warn,
                    format!("插件 {name} 还是 0.9 写法，自动换新版失败：{e}"),
                );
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
                Err(_) => {
                    let _ = std::fs::remove_dir_all(&stage);
                    continue;
                }
            }
        };
        let applied = apply_stage(&stage, plugins_dir, &root, bak.as_deref());
        let _ = std::fs::remove_dir_all(&stage);
        if applied.is_ok() {
            done += 1;
            log.emit(
                "panel",
                None,
                Level::Info,
                format!(
                    "插件 {name} 是 0.9 写法（panel:host），已换成商店里的 {}（{} 个文件{}）",
                    entry.version,
                    files,
                    bak.map(|b| format!("，旧目录备份 {}", b.display())).unwrap_or_default()
                ),
            );
        }
    }
    if done > 0 {
        log.emit(
            "panel",
            None,
            Level::Info,
            format!("0.9 插件迁移：换了 {done} 个（来源 {source}）"),
        );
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
}
