//! 外置 llrt 运行时的安装：从 release 下 panel-js-<平台>，校验 sha256，落到 <data>/runtime/llrt。
//!
//! 为什么要自动装：面板本体不带引擎，用户机器上既没有 node 也没有 bun 时，插件一个都跑不起来。
//! 首次启动检查这几个运行时，一个都没有就自己把 llrt 拉下来（用户什么都不用做）。

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// 这台机器的 llrt 产物名（与 panel-<平台> 同一套后缀，见 .github/workflows/release.yml）。
///
/// 没有预编译产物的平台（macOS 开发机等）返回 None —— 调用方应该说清「这个平台没有预编译运行时」。
pub fn llrt_asset_name() -> Option<String> {
    // 自建/内网分发可以直接指定资产名（测试也用它：macOS 开发机没有预编译产物）。
    if let Ok(v) = std::env::var("PANEL_RUNTIME_ASSET") {
        let v = v.trim();
        if !v.is_empty() {
            return Some(v.to_string());
        }
    }
    if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("panel-js-aarch64-linux-musl".to_string())
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("panel-js-x86_64-linux-musl".to_string())
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("panel-js-x86_64-pc-windows-msvc.exe".to_string())
    } else {
        None
    }
}

/// 外置运行时落在哪：<data>/runtime/llrt（Windows 上加 .exe）。
pub fn llrt_target(data_dir: &Path) -> PathBuf {
    let name = if cfg!(windows) { "llrt.exe" } else { "llrt" };
    data_dir.join("runtime").join(name)
}

/// 这台机器上有没有**任何**能跑插件的运行时：外置 llrt / PATH 里的 node / PATH 里的 bun。
///
/// 只看「找得到」不看版本：版本低是用户自己机器的事，不该因此强行下载一个运行时。
pub fn any_runtime_available() -> bool {
    crate::config::external_llrt_path().is_some()
        || crate::config::runtime_bin_byname("node") != "node"
        || crate::config::runtime_bin_byname("bun") != "bun"
}

/// 下载并安装 llrt 运行时。tag 缺省 = 当前面板版本（v0.10.0）。
pub async fn install(data_dir: &Path, tag: Option<&str>) -> Result<Value, String> {
    let name = llrt_asset_name().ok_or_else(|| {
        "这个平台没有预编译的 llrt 运行时（只有 linux x86_64/aarch64 与 windows x86_64）\
         ：请装一个 node 或 bun，或者在插件运行时里选它们"
            .to_string()
    })?;
    let tag = tag
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| format!("v{}", crate::panelversion::current()));
    // 允许整段换基址：镜像 / 内网分发（gh 的重写通道只认 github.com 前缀）。
    let base = match std::env::var("PANEL_RUNTIME_URL") {
        Ok(u) if !u.trim().is_empty() => u.trim().trim_end_matches('/').to_string(),
        _ => format!(
            "https://github.com/{}/releases/download/{tag}",
            crate::update::repo_for_url()
        ),
    };
    let url = format!("{base}/{name}");
    let sums = format!("{base}/SHA256SUMS");
    // 复用自更新那条通道：镜像重写、逐通道比 sha256、拒绝网页/截断。
    let got = crate::update::download(data_dir, &name, &url, Some(&sums)).await?;
    let staged = got
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "下载成功但没拿到路径".to_string())?;
    let target = llrt_target(data_dir);
    if let Some(dir) = target.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("建 {} 失败: {e}", dir.display()))?;
    }
    // 先落同名临时文件再改名：中途失败不会留下半个可执行文件。
    let tmp = target.with_extension("installing");
    std::fs::copy(staged, &tmp).map_err(|e| format!("拷到 {} 失败: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
    }
    std::fs::rename(&tmp, &target).map_err(|e| format!("替换 {} 失败: {e}", target.display()))?;
    let _ = std::fs::remove_file(staged);
    Ok(json!({
        "ok": true,
        "path": target.display().to_string(),
        "version": tag,
        "bytes": got.get("bytes"),
        "sha256": got.get("sha256"),
    }))
}
