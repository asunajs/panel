//! 商店货架（`catalog.json`）—— 启动时把「需要换」的插件换成货架上的新版。
//!
//! 为什么要有它（2026-12-08 实测）：0.9 的插件写 `from 'panel:host'`（内置 llrt 的
//! native module），0.10 改成 `from './panel-host.mjs'`。从 0.9 升上来的实例里，老包
//! **一个都跑不起来**：`ERR_UNSUPPORTED_ESM_URL_SCHEME`，7 个插件全 502 —— 包括插件商店
//! 自己，而商店是唯一的自救通道。
//!
//! 用户不该被要求「先升商店再升面板」。所以面板在**加载插件之前**自己读货架，
//! 把需要的换成新版：
//!
//! - 判据一：已装包的源码里还有 `panel:host` / `host-api`（0.9 写法）⇒ 必须换；
//! - 判据二：货架 version 比已装的新 ⇒ 顺手换。
//!
//! 只换**货架里有同名条目**的插件，用户自己的私有插件一律不动；装前把旧目录备份，
//! 整包替换（不改用户源码）。货架不可达就只记一条 warn，面板照常起来。

use crate::log::{Level, LogHub};
use std::path::{Path, PathBuf};

/// 缺省货架（商店自己的默认值，同 `panel-store` 清单里的 `catalog_url`）。
pub const DEFAULT_CATALOG: &str =
    "https://raw.githubusercontent.com/asunajs/panel-single-plugins/main/catalog.json";

/// 整轮同步的总预算：超过就放弃（下次启动再来），不挡面板起来。
const TOTAL_BUDGET_SECS: u64 = 40;

/// 货架里的一条。
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    /// `release` / `url` / `file`
    pub kind: String,
    pub repo: String,
    pub asset: String,
    pub url: String,
    pub path: String,
    pub git_ref: String,
    pub sha256: String,
    pub version: String,
    pub min_panel: String,
    /// 这个包会装出哪些插件名（一包多插件时比 `id` 更有用）。
    pub provides: Vec<String>,
    pub encrypted: bool,
}

fn s(v: &serde_json::Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").trim().to_string()
}

/// 解析货架。`updated_at` 不参与判断，只给日志用。
pub fn parse(text: &str) -> Result<Vec<Entry>, String> {
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("货架不是合法 JSON：{e}"))?;
    let list = v
        .get("plugins")
        .and_then(|x| x.as_array())
        .ok_or_else(|| "货架里没有 plugins 数组".to_string())?;
    let mut out = Vec::new();
    for p in list {
        let id = s(p, "id");
        if id.is_empty() {
            continue; // 没 id 的条目没法对上已装插件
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

/// 下载地址。三种 type 都是**静态**的，不用打 api.github.com：
///
/// - `release` → `github.com/<repo>/releases/latest/download/<asset>`（GitHub 的固定写法）
/// - `url`     → 条目给的地址
/// - `file`    → `raw.githubusercontent.com/<repo>/<ref>/<path>`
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

/// 0.9 写法：`from 'panel:host'` / `from 'host-api'`（0.3 的名字）。
pub fn legacy(src: &str) -> bool {
    for line in src.lines() {
        let t = line.trim_start();
        if t.starts_with("//") || t.starts_with('*') {
            continue; // 注释里提到历史写法不算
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

/// 插件根下有没有 0.9 写法（跳过 `panel-host.mjs` 自身、`node_modules`、备份）。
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

/// `a` 比 `b` 新（逐段比，缺段当 0）。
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
        let (p, q) = (
            x.get(i).copied().unwrap_or(0),
            y.get(i).copied().unwrap_or(0),
        );
        if p != q {
            return p > q;
        }
    }
    false
}

/// 备份目录（`<root>.bak-<时间戳>`）。
fn backup(root: &Path, data_dir: &Path, label: &str) -> Result<PathBuf, String> {
    let ts = timestamp();
    // 备份一律放到 `<data>/plugin-backup/`：写进 `plugins/` 的话，单文件插件的 root 就是
    // `plugins/`，下一轮扫描会扫到备份里的旧源码，又判成「0.9 写法」无限重装
    // （2026-12-08 演练第二轮实测）。
    let dir = data_dir.join("plugin-backup");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建备份目录失败：{e}"))?;
    let dst = dir.join(format!("{label}-{ts}"));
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

fn timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

/// 读货架：`plugins.catalog_url` → 网络；拿不到就用本地缓存；都没有就 Err。
async fn load_catalog(
    data_dir: &Path,
    cfg: &serde_json::Value,
) -> Result<Vec<Entry>, String> {
    let url = cfg
        .get("plugins")
        .and_then(|p| p.get("catalog_url"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .unwrap_or(DEFAULT_CATALOG)
        .to_string();
    let cache = data_dir.join("catalog.json");
    // raw.githubusercontent.com 会缓存几分钟：刚推上去的货架改动读回来还是旧的（实测 15:57 那次
    // 读到的仍是上一版，等 90 秒才拿到新的）。加一个查询参数把 CDN 缓存绕开 —— 静态文件，参数被忽略。
    let bust = if url.contains("raw.githubusercontent.com") {
        let sep = if url.contains('?') { '&' } else { '?' };
        format!("{url}{sep}v={}", timestamp())
    } else {
        url.clone()
    };
    let fetched = crate::install::download(&bust).await.ok();
    let text = match fetched {
        Some(bytes) => {
            let t = String::from_utf8_lossy(&bytes).to_string();
            // 存一份给「下次没网」用；写失败不影响这次。
            let _ = std::fs::write(&cache, t.as_bytes());
            t
        }
        None => std::fs::read_to_string(&cache)
            .map_err(|_| format!("取不到货架（{url}），本地也没有缓存"))?,
    };
    parse(&text).map_err(|e| format!("{url}：{e}"))
}

/// 启动时（**加载插件之前**）跑一轮。
pub async fn sync_before_load(
    plugins_dir: &Path,
    data_dir: &Path,
    cfg: &serde_json::Value,
    log: &LogHub,
) {
    let fut = run(plugins_dir, data_dir, cfg, log);
    match tokio::time::timeout(std::time::Duration::from_secs(TOTAL_BUDGET_SECS), fut).await {
        Ok(()) => {}
        Err(_) => log.emit(
            "panel",
            None,
            Level::Warn,
            format!("按货架换插件超了 {TOTAL_BUDGET_SECS} 秒，先启动；下次再试"),
        ),
    }
}

async fn run(
    plugins_dir: &Path,
    data_dir: &Path,
    cfg: &serde_json::Value,
    log: &LogHub,
) {
    let entries = match load_catalog(data_dir, cfg).await {
        Ok(v) => v,
        Err(e) => {
            log.emit("panel", None, Level::Warn, format!("跳过货架同步：{e}"));
            return;
        }
    };
    let Ok(installed) = crate::pluginfs::names(plugins_dir) else {
        return;
    };
    let current = crate::panelversion::current().to_string();
    let mut changed = 0usize;
    // 同一个 root 只备份一次：单文件插件的 module_root 就是 `<plugins>/`，
    // 不记一下的话 mcloud 的 4 个单文件插件会把整个 plugins 目录备份 4 遍（演练现场）。
    let mut backed: std::collections::HashMap<PathBuf, PathBuf> = std::collections::HashMap::new();
    for name in installed {
        let Some(root) = crate::pluginfs::module_root(plugins_dir, &name) else {
            continue;
        };
        // 货架里按 id 或 provides 找这个插件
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
            log.emit(
                "panel",
                None,
                Level::Warn,
                format!(
                    "插件 {name} 要换新版 {}，但它要求面板 ≥ {}（当前 {current}）—— 先不动",
                    entry.version, entry.min_panel
                ),
            );
            continue;
        }
        let url = match url_of(entry) {
            Ok(u) => u,
            Err(e) => {
                log.emit("panel", None, Level::Warn, format!("{e} —— 跳过"));
                continue;
            }
        };
        let bytes = match crate::install::download(&url).await {
            Ok(b) => b,
            Err(e) => {
                log.emit(
                    "panel",
                    None,
                    Level::Warn,
                    format!("插件 {name} 换新版失败（下载 {url}）：{e}"),
                );
                continue;
            }
        };
        if !entry.sha256.is_empty() {
            if let Err(e) = crate::install::verify_sha256(&bytes, Some(&entry.sha256)) {
                log.emit(
                    "panel",
                    None,
                    Level::Warn,
                    format!("插件 {name} 换新版失败（校验）：{e}"),
                );
                continue;
            }
        }
        if entry.encrypted {
            // 有口令的包：口令在商店的配置里（`plugin-data/shop/config.*`），面板不猜。
            log.emit(
                "panel",
                None,
                Level::Warn,
                format!("插件 {name} 的新包带密码 —— 面板不处理，到商店里手动更新"),
            );
            continue;
        }
        let bak = if !root.is_dir() {
            None
        } else if let Some(b) = backed.get(&root) {
            Some(b.clone()) // 这一轮已经备份过这个 root
        } else {
            match backup(&root, data_dir, &name) {
                Ok(b) => {
                    backed.insert(root.clone(), b.clone());
                    Some(b)
                }
                Err(e) => {
                    log.emit("panel", None, Level::Warn, format!("{e} —— 不动这个插件"));
                    continue;
                }
            }
        };
        // 落盘要按**下载地址**取名（`.zip` / `.js` / `.ts`）：`save_bytes` 只认这三种扩展名，
        // 拿条目的 id（`shop`）去装会被挡回来（2026-12-08 演练现场）。
        let save_name = crate::install::name_from_url(&url)
            .unwrap_or_else(|_| format!("{}.zip", entry.id));
        match crate::install::save_bytes_with_password(plugins_dir, &save_name, &bytes, true, None) {
            Ok(saved) => {
                changed += 1;
                let why = if is_legacy { "0.9 写法" } else { "有新版" };
                log.emit(
                    "panel",
                    None,
                    Level::Info,
                    format!(
                        "插件 {name} 已按货架换成 {}（{}，{} 个文件{}）",
                        entry.version,
                        why,
                        saved.files.len(),
                        bak.map(|b| format!("，旧目录备份 {}", b.display()))
                            .unwrap_or_default()
                    ),
                );
            }
            Err(e) => log.emit(
                "panel",
                None,
                Level::Warn,
                format!("插件 {name} 换新版失败（落盘）：{e}"),
            ),
        }
    }
    if changed > 0 {
        log.emit(
            "panel",
            None,
            Level::Info,
            format!("按货架换了 {changed} 个插件（旧目录都留了 .bak 备份）"),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "schema": 1,
      "updated_at": "2026-12-08T00:00:00Z",
      "plugins": [
        {"id":"mcloud","name":"移动云盘","type":"release","repo":"asunajs/mcloud-plugin",
         "asset":"mcloud-plugin-3.9.0-panel08.zip","version":"3.9.0","min_panel":"0.10.0",
         "sha256":"ab","provides":["mcloud","mcloud-daily"]},
        {"id":"quark","name":"夸克","type":"file","repo":"asunajs/panel-single-plugins",
         "path":"quark/quark.ts","ref":"main","version":"0.3.0"},
        {"id":"shop","name":"商店","type":"url","url":"https://example.com/shop.zip",
         "version":"0.4.3","min_panel":"0.10.0"}
      ]
    }"#;

    #[test]
    fn 解析三种类型() {
        let v = parse(SAMPLE).unwrap();
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].kind, "release");
        assert_eq!(v[0].provides, vec!["mcloud", "mcloud-daily"]);
        assert_eq!(v[1].git_ref, "main");
        assert_eq!(v[2].min_panel, "0.10.0");
    }

    #[test]
    fn 下载地址都是静态的() {
        let v = parse(SAMPLE).unwrap();
        assert_eq!(
            url_of(&v[0]).unwrap(),
            "https://github.com/asunajs/mcloud-plugin/releases/latest/download/mcloud-plugin-3.9.0-panel08.zip"
        );
        assert_eq!(
            url_of(&v[1]).unwrap(),
            "https://raw.githubusercontent.com/asunajs/panel-single-plugins/main/quark/quark.ts"
        );
        assert_eq!(url_of(&v[2]).unwrap(), "https://example.com/shop.zip");
    }

    #[test]
    fn 认得出0_9写法_但注释不算() {
        assert!(legacy("import host from 'panel:host';"));
        assert!(legacy(r#"import { fetch } from "panel:host";"#));
        assert!(legacy("} from 'host-api';"));
        assert!(!legacy("// 以前是 from 'panel:host'"));
        assert!(!legacy("import host from './panel-host.mjs';"));
    }

    #[test]
    fn 版本比较() {
        assert!(version_gt("0.10.0", "0.9.12"));
        assert!(version_gt("3.9.0", "3.8.3"));
        assert!(!version_gt("3.8.3", "3.8.3"));
        assert!(!version_gt("0.9.12", "0.10.0"));
        assert!(version_gt("v1.2.10", "1.2.9"));
    }
}
