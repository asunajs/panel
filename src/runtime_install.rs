//! 面板托管运行时：没有 node / bun 的机器，用户点一次就装好一份。
//!
//! 为什么要有它：0.10 起插件一律跑在 node / bun 上，而**很多人的机器上两个都没有**
//! （面板是单文件二进制，用户从没装过 node）。那时的表现是「插件全都没加载起来」，
//! 报错还只说「如果 node 不在 PATH 里，在设置里填 plugins.runtime_bin」—— 用户不知道该填什么。
//!
//! 三条规矩：
//! 1. **有 node 或 bun 就什么都不做**：不下载、不写 `<data>/runtime/`、不弹窗、不告警。
//! 2. **node 永远优先**：node 能装能跑就绝不装 bun；只有 node 装不上/跑不起来才降级。
//! 3. **不自动下载**：56 MB 不该在用户不知情时发生，必须他自己点。
//!
//! 装的东西落在 `<data>/runtime/<kind>/`，不碰系统环境、不需要 root，删掉就回到用户自己那份。

use crate::log::{Level, LogHub};
use serde_json::{json, Value};
use std::path::Path;

/// 内置兜底版本：查不到最新 LTS 时用它（写死的，保证离线也有个能装的）。
pub const NODE_FALLBACK_VERSION: &str = "v26.14.0";
/// 下载上限。node 的 tar.gz 约 56 MiB、zip 约 35 MiB，bun 约 50 MiB ——
/// 不能沿用插件的 64 MiB（大包会直接被拦）。
const MAX_BYTES: u64 = 160 * 1024 * 1024;
/// 装之前要求的最小磁盘余量（解压后 node 约 124 MiB，加上临时目录要双份）。
const MIN_FREE_BYTES: u64 = 300 * 1024 * 1024;

/// 一次安装的进行状态（挡住并发点两次）。
#[derive(Debug, Clone, Default)]
pub struct InstallState {
    pub kind: String,
    pub phase: String,
    pub started_ms: i64,
    pub error: String,
}

static STATE: std::sync::OnceLock<std::sync::Mutex<Option<InstallState>>> = std::sync::OnceLock::new();
static LTS: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, String, bool)>>> =
    std::sync::OnceLock::new();

fn state_slot() -> &'static std::sync::Mutex<Option<InstallState>> {
    STATE.get_or_init(|| std::sync::Mutex::new(None))
}

/// 现在有没有正在跑的安装。
pub fn current() -> Option<InstallState> {
    state_slot().lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn set_state(s: Option<InstallState>) {
    *state_slot().lock().unwrap_or_else(|e| e.into_inner()) = s;
}

/// 平台三元组 → 资产名。`musl` 只对 linux 有意义。
///
/// 名字是**发布约定**：node 官方与 npmmirror 镜像同一套；bun 的 release 资产同一套。
pub fn asset_name(kind: &str, version: &str, os: &str, arch: &str, musl: bool) -> Result<String, String> {
    let arm = arch.contains("aarch64") || arch.contains("arm64");
    if kind == "bun" {
        let a = if arm { "aarch64" } else { "x64" };
        return match os {
            "windows" => Ok(format!("bun-windows-{a}.zip")),
            "macos" => Ok(format!("bun-darwin-{a}.zip")),
            "linux" => Ok(format!(
                "bun-linux-{a}{}.zip",
                if musl { "-musl" } else { "" }
            )),
            other => Err(format!("bun 没有 {other} 平台的产物")),
        };
    }
    // node
    let a = if arm { "arm64" } else { "x64" };
    match os {
        "windows" => Ok(format!("node-{version}-win-{a}.zip")),
        "macos" => Ok(format!("node-{version}-darwin-{a}.tar.gz")),
        "linux" => Ok(format!(
            "node-{version}-linux-{a}{}.tar.gz",
            if musl { "-musl" } else { "" }
        )),
        other => Err(format!("node 没有 {other} 平台的产物")),
    }
}

/// 本机的 `(os, arch, musl)`。
fn host_triple() -> (&'static str, &'static str, bool) {
    (
        crate::platform::os_name(),
        crate::platform::arch_name(),
        cfg!(target_env = "musl"),
    )
}

/// 下载地址候选（按序试，逐条留读数）。
///
/// node 先镜像后官方（国内镜像快得多）；musl 版官方主站没有，只能去 unofficial-builds。
/// bun 在 GitHub 上，交给 `gh::rewrite_all` 展开镜像通道。
fn sources(kind: &str, version: &str, asset: &str, musl: bool) -> Vec<String> {
    if kind == "bun" {
        let url = format!(
            "https://github.com/oven-sh/bun/releases/latest/download/{asset}"
        );
        return crate::gh::rewrite_all(&url);
    }
    let mut out = vec![
        format!("https://npmmirror.com/mirrors/node/{version}/{asset}"),
        format!("https://nodejs.org/dist/{version}/{asset}"),
    ];
    if musl {
        out.push(format!(
            "https://unofficial-builds.nodejs.org/download/release/{version}/{asset}"
        ));
    }
    out
}

/// SHASUMS256.txt 的地址（和资产同源，musl 资产也要带上 unofficial-builds）。
fn sums_sources(kind: &str, version: &str, musl: bool) -> Vec<String> {
    if kind == "bun" {
        return crate::gh::rewrite_all(
            "https://github.com/oven-sh/bun/releases/latest/download/SHASUMS256.txt",
        );
    }
    let mut out = vec![
        format!("https://npmmirror.com/mirrors/node/{version}/SHASUMS256.txt"),
        format!("https://nodejs.org/dist/{version}/SHASUMS256.txt"),
    ];
    if musl {
        out.push(format!(
            "https://unofficial-builds.nodejs.org/download/release/{version}/SHASUMS256.txt"
        ));
    }
    out
}
/// 从 SHASUMS256.txt 文本里按文件名取哈希。
///
/// 格式是 `<64位hex>  <文件名>`（两个空格）。取不到就 None —— 调用方会**拒绝安装**，
/// 不装来路不明的二进制。
pub fn pick_sha(text: &str, asset: &str) -> Option<String> {
    for line in text.lines() {
        let mut it = line.split_whitespace();
        let (Some(hex), Some(name)) = (it.next(), it.next()) else {
            continue;
        };
        if name == asset && hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hex.to_ascii_lowercase());
        }
    }
    None
}

/// 从 node 的 `index.json` 文本里取最新 LTS 版本号。
///
/// 取**第一条 `lts` 不为 false 的** —— 文件是按版本降序排的，所以第一条就是最新 LTS。
pub fn latest_lts_of(text: &str) -> Option<String> {
    let v: Value = serde_json::from_str(text).ok()?;
    let arr = v.as_array()?;
    for e in arr {
        let lts = e.get("lts")?;
        if lts == &Value::Bool(false) {
            continue;
        }
        let ver = e.get("version").and_then(Value::as_str)?.trim().to_string();
        if !ver.is_empty() {
            return Some(ver);
        }
    }
    None
}

/// 现查最新 LTS（镜像优先、官方兜底；进程内缓存 6 小时）。
///
/// 返回 `(version, 是不是真查到的)`：`false` 表示用了内置兜底版本，界面要能看出来。
pub async fn latest_lts() -> (String, bool) {
    if let Ok(v) = std::env::var("PANEL_NODE_VERSION") {
        let v = v.trim().to_string();
        if !v.is_empty() {
            return (v, true);
        }
    }
    {
        let g = LTS.get_or_init(|| std::sync::Mutex::new(None));
        let g = g.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, ver, live)) = g.as_ref() {
            if at.elapsed() < std::time::Duration::from_secs(6 * 3600) {
                return (ver.clone(), *live);
            }
        }
    }
    for url in [
        "https://npmmirror.com/mirrors/node/index.json",
        "https://nodejs.org/dist/index.json",
    ] {
        if let Ok(bytes) = crate::install::download_with(url, 4 * 1024 * 1024, false).await {
            let text = String::from_utf8_lossy(&bytes).to_string();
            if let Some(ver) = latest_lts_of(&text) {
                let g = LTS.get_or_init(|| std::sync::Mutex::new(None));
                *g.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some((std::time::Instant::now(), ver.clone(), true));
                return (ver, true);
            }
        }
    }
    (NODE_FALLBACK_VERSION.to_string(), false)
}

/// 一个 zip 里取出指定后缀的那个可执行文件（`node.exe` / `bun.exe` / `bun`）。
///
/// 只返回**一个**文件的字节：整个发行包里还有 npm、头文件、文档，一个都不要。
pub fn from_zip(data: &[u8], want: &str) -> Result<Vec<u8>, String> {
    let mut a = zip::ZipArchive::new(std::io::Cursor::new(data))
        .map_err(|e| format!("不是有效的 zip: {e}"))?;
    for i in 0..a.len() {
        let name = a
            .by_index(i)
            .map_err(|e| format!("读 zip 第 {i} 项失败: {e}"))?
            .name()
            .map_err(|e| format!("读 zip 第 {i} 项的名字失败: {e}"))?
            .to_string();
        let base = name.rsplit('/').next().unwrap_or("");
        if base == want {
            let mut f = a.by_index(i).map_err(|e| format!("读 {name} 失败: {e}"))?;
            let mut out = Vec::new();
            std::io::Read::read_to_end(&mut f, &mut out)
                .map_err(|e| format!("读 {name} 失败: {e}"))?;
            return Ok(out);
        }
    }
    Err(format!("包里没有 {want}（结构变了？）"))
}

/// 从 node 的 tar.gz 里只取出 `*/bin/node`。
pub fn from_tar_gz(data: &[u8]) -> Result<Vec<u8>, String> {
    let gz = flate2::read::GzDecoder::new(std::io::Cursor::new(data));
    let mut ar = tar::Archive::new(gz);
    let entries = ar.entries().map_err(|e| format!("不是有效的 tar.gz: {e}"))?;
    for e in entries {
        let mut e = e.map_err(|e| format!("读 tar 条目失败: {e}"))?;
        let path = e.path().map_err(|e| format!("读 tar 路径失败: {e}"))?.to_string_lossy().to_string();
        if path.ends_with("/bin/node") {
            let mut out = Vec::new();
            std::io::Read::read_to_end(&mut e, &mut out)
                .map_err(|e| format!("读 {path} 失败: {e}"))?;
            return Ok(out);
        }
    }
    Err("包里没有 bin/node（结构变了？）".to_string())
}
/// 装一份运行时。`kind` 只认 node / bun；`version` 不给就现查最新 LTS（bun 走 latest）。
///
/// 全程：**下载 → 校验 sha256 → 只解出那一个可执行文件 → 自检 --version → 原子落盘**。
/// 任何一步失败都删临时目录，不动已有的那份。
pub async fn install(
    data_dir: &Path,
    kind: &str,
    version: Option<&str>,
    log: &LogHub,
) -> Result<Value, String> {
    let kind = match kind.trim() {
        "bun" => "bun",
        "node" => "node",
        other => return Err(format!("只认 node 或 bun，收到 {other}")),
    };
    if let Some(s) = current() {
        if s.phase == "downloading" {
            return Err(format!("正在装 {}，别重复点", s.kind));
        }
    }
    // 磁盘余量先看：不够就别开始下 56 MB。
    if let Some(fs) = crate::disk::usage(data_dir) {
        if fs.avail < MIN_FREE_BYTES {
            return Err(format!(
                "磁盘只剩 {}，装 {} 至少要 {}（解压后约 124 MiB，临时目录还要一份）",
                crate::disk::human(fs.avail),
                kind,
                crate::disk::human(MIN_FREE_BYTES)
            ));
        }
    }
    let (os, arch, musl) = host_triple();
    // bun 不钉版本：GitHub 的 releases/latest 就是最新；node 走 LTS。
    let (version, live) = match (kind, version) {
        ("node", Some(v)) => (v.trim().to_string(), true),
        ("node", None) => latest_lts().await,
        ("bun", Some(v)) => (v.trim().to_string(), true),
        ("bun", None) => ("latest".to_string(), true),
        _ => return Err(format!("只认 node 或 bun，收到 {kind}")),
    };
    let asset = asset_name(kind, &version, os, arch, musl)?;
    set_state(Some(InstallState {
        kind: kind.to_string(),
        phase: "downloading".to_string(),
        started_ms: crate::tz::Local::now().timestamp_millis(),
        error: String::new(),
    }));
    let out = do_install(data_dir, kind, &version, &asset, log).await;
    match &out {
        Ok(_) => set_state(None),
        Err(e) => set_state(Some(InstallState {
            kind: kind.to_string(),
            phase: "failed".to_string(),
            started_ms: crate::tz::Local::now().timestamp_millis(),
            error: e.clone(),
        })),
    }
    let mut v = out?;
    v["version_live"] = json!(live);
    Ok(v)
}

async fn do_install(
    data_dir: &Path,
    kind: &str,
    version: &str,
    asset: &str,
    log: &LogHub,
) -> Result<Value, String> {
    let (_, _, musl) = host_triple();
    let mut readings: Vec<String> = Vec::new();
    // ① 先取 SHASUMS：拿不到就**不装**（不装来路不明的二进制）。
    let mut want_sha: Option<String> = None;
    for url in sums_sources(kind, version, musl) {
        match crate::install::download_with(&url, 8 * 1024 * 1024, false).await {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes).to_string();
                if let Some(h) = pick_sha(&text, asset) {
                    want_sha = Some(h);
                    break;
                }
                readings.push(format!("{url} → 里面没有 {asset} 的哈希"));
            }
            Err(e) => readings.push(format!("{url} → {e}")),
        }
    }
    let Some(want_sha) = want_sha else {
        return Err(format!(
            "拿不到 {asset} 的 sha256，拒绝安装（不装没有校验的二进制）：\n  {}",
            readings.join("\n  ")
        ));
    };
    // ② 下载（逐通道试，按实际字节挡上限、拒网页）。
    let mut got: Option<Vec<u8>> = None;
    for url in sources(kind, version, asset, musl) {
        match crate::install::download_with(&url, MAX_BYTES, false).await {
            Ok(bytes) => {
                if crate::gh::looks_like_html(&bytes) {
                    readings.push(format!("{url} → 200，但内容是网页"));
                    continue;
                }
                let got_sha = crate::install::sha256_hex(&bytes);
                if got_sha != want_sha {
                    readings.push(format!("{url} → sha256 不匹配（期望 {want_sha}，实际 {got_sha}）"));
                    continue;
                }
                got = Some(bytes);
                break;
            }
            Err(e) => readings.push(format!("{url} → {e}")),
        }
    }
    let Some(bytes) = got else {
        return Err(format!("所有通道都没下成：\n  {}", readings.join("\n  ")));
    };
    // ③ 只解出那一个可执行文件。
    let exe_name = if crate::platform::is_windows() {
        format!("{kind}.exe")
    } else {
        kind.to_string()
    };
    let bin = if asset.ends_with(".zip") {
        from_zip(&bytes, &exe_name)?
    } else {
        from_tar_gz(&bytes)?
    };
    // ④ 落临时目录 → 自检 → 原子换。
    let root = crate::config::managed_root(data_dir, kind);
    let parent = root.parent().map(Path::to_path_buf).unwrap_or_else(|| data_dir.to_path_buf());
    std::fs::create_dir_all(&parent).map_err(|e| format!("建 {} 失败: {e}", parent.display()))?;
    let tmp = parent.join(format!(".{kind}-installing-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let tmp_bin = tmp.join("bin").join(&exe_name);
    std::fs::create_dir_all(tmp.join("bin")).map_err(|e| format!("建临时目录失败: {e}"))?;
    std::fs::write(&tmp_bin, &bin).map_err(|e| format!("写 {} 失败: {e}", tmp_bin.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755));
    }
    // 自检：跑一次 --version。读不出版本号说明这个产物在这台机器上跑不起来
    // （典型：musl 机器下到了 glibc 版）。
    let probe = std::process::Command::new(&tmp_bin)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output();
    let seen = match probe {
        Ok(o) => {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            );
            crate::config::version_from_output(&text)
        }
        Err(e) => {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("这个产物跑不起来（{e}）—— musl 机器下到了 glibc 版？"));
        }
    };
    if seen.is_none() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err("装好的产物读不出版本号（结构或平台不对）".to_string());
    }
    let _ = std::fs::write(tmp.join("VERSION"), format!("{version}\n"));
    // 原子换：先删旧的再改名（同目录 rename 是原子的）。
    let _ = std::fs::remove_dir_all(&root);
    std::fs::rename(&tmp, &root).map_err(|e| format!("落盘失败（{} → {}）: {e}", tmp.display(), root.display()))?;
    let final_bin = root.join("bin").join(&exe_name);
    log.emit(
        "panel",
        None,
        Level::Info,
        format!(
            "已装好 {kind} {version}（面板托管，{}，{}）",
            final_bin.display(),
            crate::disk::human(bin.len() as u64)
        ),
    );
    Ok(json!({
        "ok": true,
        "kind": kind,
        "version": seen.unwrap_or_else(|| version.to_string()),
        "bin": final_bin.display().to_string(),
        "bytes": bin.len(),
        "sha256": want_sha,
        "readings": readings,
    }))
}
/// 删掉面板托管的那份（只在 `<data>/runtime/<kind>` 下才允许，防误删用户自己的）。
pub fn remove(data_dir: &Path, kind: &str) -> Result<Value, String> {
    if kind != "node" && kind != "bun" {
        return Err(format!("只认 node 或 bun，收到 {kind}"));
    }
    let root = crate::config::managed_root(data_dir, kind);
    if !root.is_dir() {
        return Ok(json!({ "ok": true, "removed": false, "note": "本来就没装" }));
    }
    // 兜底：真要删的必须是 `<data>/runtime/<kind>` 这一层，绝不允许删到 data/runtime 之外。
    let want = data_dir.join("runtime").join(kind);
    if root != want {
        return Err(format!("拒绝删除 {}：不是托管目录", root.display()));
    }
    std::fs::remove_dir_all(&root).map_err(|e| format!("删 {} 失败: {e}", root.display()))?;
    Ok(json!({ "ok": true, "removed": true }))
}

/// 现场验证一个可执行文件（给「手动指定路径」用）：跑一次 `--version`，通过才让用户落盘。
pub fn verify_bin(bin: &str) -> Result<Value, String> {
    let bin = bin.trim();
    if bin.is_empty() {
        return Err("路径是空的".to_string());
    }
    if !Path::new(bin).is_file() {
        return Err(format!("没有这个文件：{bin}"));
    }
    let out = std::process::Command::new(bin)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("跑不起来：{e}"))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let version = crate::config::version_from_output(&text);
    if version.is_none() {
        let head: String = text.trim().chars().take(120).collect();
        return Err(format!("读不出版本号（输出：{head}）"));
    }
    Ok(json!({ "ok": true, "version": version, "bin": bin }))
}

/// 有没有**任何**可用运行时（node 或 bun）。界面弹窗的判据就是它。
///
/// 只看「能不能找到」：版本太低不算可用（插件要 20.6+），但也不在这里拦 ——
/// 探测那边会给出 note，界面自己说。
pub fn any_available(cfg: &Value, _data_dir: &Path) -> bool {
    for name in ["node", "bun"] {
        let bin = crate::config::runtime_bin(cfg, name);
        let p = crate::config::probe_runtime(cfg, name, &bin);
        if p.found && p.ok {
            return true;
        }
    }
    false
}

/// 弹不弹窗：**node 与 bun 都没有**时才弹，与插件数量无关 ——
/// 没有运行时的面板是残废的，用户下一步就是装插件，早问比晚问好。
/// 有 node 或 bun 一律不打扰（不弹窗、不告警、不写任何文件）。
pub fn should_prompt(cfg: &Value, data_dir: &Path) -> bool {
    !any_available(cfg, data_dir)
}

/// 启动时跑一次：都没有运行时 → 推一条告警（界面据此弹窗）。有就什么都不做。
pub fn boot_check(cfg: &Value, data_dir: &Path, log: &LogHub) {
    if !should_prompt(cfg, data_dir) {
        return;
    }
    log.emit(
        "panel",
        None,
        Level::Warn,
        "这台机器上找不到 node / bun：插件跑不起来。到 设置 → 插件运行时 里选一种处理方式"
            .to_string(),
    );
    crate::alerts::global().push(
        "warn",
        "runtime",
        "找不到 node / bun，插件跑不起来 —— 去 设置 → 插件运行时 选「帮我装」或手动指定路径"
            .to_string(),
    );
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 资产名按平台拼对() {
        // node
        assert_eq!(asset_name("node", "v26.14.0", "linux", "x86_64", false).unwrap(), "node-v26.14.0-linux-x64.tar.gz");
        assert_eq!(asset_name("node", "v26.14.0", "linux", "aarch64", false).unwrap(), "node-v26.14.0-linux-arm64.tar.gz");
        assert_eq!(asset_name("node", "v26.14.0", "linux", "x86_64", true).unwrap(), "node-v26.14.0-linux-x64-musl.tar.gz");
        assert_eq!(asset_name("node", "v26.14.0", "macos", "aarch64", false).unwrap(), "node-v26.14.0-darwin-arm64.tar.gz");
        assert_eq!(asset_name("node", "v26.14.0", "windows", "x86_64", false).unwrap(), "node-v26.14.0-win-x64.zip");
        // bun
        assert_eq!(asset_name("bun", "latest", "linux", "x86_64", false).unwrap(), "bun-linux-x64.zip");
        assert_eq!(asset_name("bun", "latest", "linux", "aarch64", true).unwrap(), "bun-linux-aarch64-musl.zip");
        assert_eq!(asset_name("bun", "latest", "macos", "aarch64", false).unwrap(), "bun-darwin-aarch64.zip");
        assert_eq!(asset_name("bun", "latest", "windows", "x86_64", false).unwrap(), "bun-windows-x64.zip");
        assert!(asset_name("node", "v1", "freebsd", "x86_64", false).is_err());
    }

    #[test]
    fn 最新_lts_取第一条非_false() {
        let text = r#"[{"version":"v27.0.0","lts":false},{"version":"v26.14.0","lts":"Lithium"}]"#;
        assert_eq!(latest_lts_of(text).as_deref(), Some("v26.14.0"));
        let none = r#"[{"version":"v27.0.0","lts":false}]"#;
        assert_eq!(latest_lts_of(none), None);
        assert_eq!(latest_lts_of("不是 json"), None);
    }

    #[test]
    fn 从_shasums_取哈希() {
        let hex = "b3c071cdf47aab867c3b2aa287257df12ec5d7c962bf922b32fd33226c4295fd";
        let text = format!("aaa 别的文件.tar.gz\n{hex}  node-v26.14.0-linux-x64.tar.gz\n");
        assert_eq!(pick_sha(&text, "node-v26.14.0-linux-x64.tar.gz").as_deref(), Some(hex));
        assert_eq!(pick_sha(&text, "不存在.tar.gz"), None);
    }

    #[test]
    fn zip_只取那一个文件() {
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            let o: zip::write::FileOptions<()> = zip::write::FileOptions::default();
            use std::io::Write;
            w.start_file("bun-linux-x64/bun", o).unwrap();
            w.write_all(b"#!/bin/sh\necho 1.4.5\n").unwrap();
            w.start_file("bun-linux-x64/README.md", o).unwrap();
            w.write_all("不该被取走".as_bytes()).unwrap();
            w.finish().unwrap();
        }
        let got = from_zip(&buf, "bun").unwrap();
        assert_eq!(got, b"#!/bin/sh\necho 1.4.5\n");
        assert!(from_zip(&buf, "node.exe").is_err());
    }

    #[test]
    fn tar_gz_只取_bin_node() {
        let mut tar_buf = Vec::new();
        {
            let mut b = tar::Builder::new(&mut tar_buf);
            let mut h = tar::Header::new_gnu();
            h.set_size(4);
            h.set_mode(0o755);
            h.set_cksum();
            b.append_data(&mut h, "node-v26.14.0-linux-x64/bin/node", &b"NODE"[..]).unwrap();
            let mut h2 = tar::Header::new_gnu();
            h2.set_size(3);
            h2.set_mode(0o644);
            h2.set_cksum();
            b.append_data(&mut h2, "node-v26.14.0-linux-x64/README.md", &b"bad"[..]).unwrap();
            b.finish().unwrap();
        }
        let mut gz = Vec::new();
        {
            use std::io::Write;
            let mut e = flate2::write::GzEncoder::new(&mut gz, flate2::Compression::default());
            e.write_all(&tar_buf).unwrap();
            e.finish().unwrap();
        }
        assert_eq!(from_tar_gz(&gz).unwrap(), b"NODE");
        assert!(from_tar_gz("不是 gz".as_bytes()).is_err());
    }

    #[test]
    fn 删托管目录只认那两个名字() {
        let d = std::env::temp_dir().join(format!("ri-rm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("runtime/node/bin")).unwrap();
        std::fs::write(d.join("runtime/node/bin/node"), b"x").unwrap();
        assert!(remove(&d, "bogus").is_err());
        let v = remove(&d, "node").unwrap();
        assert_eq!(v["removed"], true);
        assert!(!d.join("runtime/node").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
