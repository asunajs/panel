//! panel plugin new|check。
//!
//! 两件写插件时最常干的事：**起一个新文件**、**看看它能不能加载**。
//! 以前这两步都得手写模板 + 把文件丢进目录重启面板看日志。现在都在命令行里：
//!
//!     panel plugin new mcloud-signin      # 出 .js + .panel.json 两个文件
//!     panel plugin check plugins/x.js     # 只编译不执行（不连网、不写文件）
//! panel plugin install <url|路径> # 装：商店就是靠这条侧载进来的

use std::path::{Path, PathBuf};

/// 插件名的规则和面板加载时一致：文件名就等于插件名。
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn usage() -> String {
    [
        "用法：",
        "  panel plugin new <名字> [--dir <插件目录>] [--force]",
        "  panel plugin check <文件.js>",
        "  panel plugin install <url|文件.js|文件.zip|目录> [--overwrite] [--sha256 <64位十六进制>]",
        "",
        "install 从 URL 或本地路径装插件；落点 = $PANEL_PLUGINS_DIR（缺省 ./plugins）。",
        "密码 ZIP 的口令从环境变量 PANEL_PLUGIN_PASSPHRASE 读，别放进 argv。",
        "CLI 不加载插件：装完到界面点「重载」或重启面板才生效。",
    ]
    .join("\n")
}

pub async fn run(args: &[String]) -> Result<(), String> {
    match args.first().map(|s| s.as_str()) {
        Some("new") => new_plugin(&args[1..]),
        Some("check") => check(&args[1..]),
        Some("install") => install(&args[1..]).await,
        _ => Err(usage()),
    }
}

/// 语法检查：带引擎就直接编译一遍；不带引擎只能说清楚「跳过了」。
///
/// 为什么不在不带引擎时假装成功：`panel plugin check` 是发布前的门禁，静默通过等于把
/// 语法错放到用户机器上（2026-12-05 拆产物时定下的口径）。
#[cfg(feature = "llrt")]
fn check_syntax(source: &str, name: &str) -> Result<(), String> {
    crate::engine::check_syntax(source, name)
}

#[cfg(not(feature = "llrt"))]
fn check_syntax(_source: &str, _name: &str) -> Result<(), String> {
    Err(crate::engine_stub::unavailable())
}
fn template_js(name: &str) -> String {
    format!(
        r#"// {name} —— 面板插件。保存后点「重载」即可生效（不需要重启面板）。
//
// host 是面板投放的同目录文件（不是 npm 包）：插件跑在外部运行时里，靠相对路径找到它。
import host from './panel-host.mjs';

// 插件自己的配置：<data>/plugin-data/{name}/config.json（界面上由清单 config.fields 生成表单）
async function cfg() {{
  return (await host.self_config()) || {{}};
}}

// 跑一次。预算 60 秒 —— 长链路任务要在第三个参数里说清楚，别用默认 30 秒。
await host.register_handler('tick', async (evt) => {{
  const c = await cfg();
  await host.info('跑了一次：manual=' + evt.manual + ' 配置项=' + Object.keys(c).length);
  return {{ ok: true }};
}}, 60000);

// 定时：cron 表达式 + 预算（毫秒）+ 选项。不写这行就是纯手动任务。
await host.register_cron('tick', '@every 1h', 60000);

// 插件自己的接口：前端 fetch('/plugins/{name}/api/hello')
await host.register_web(async (evt) => {{
  return {{ ok: true, path: evt.path, method: evt.method }};
}});

// 侧栏入口（有界面的插件才需要）
await host.sidebar({{ title: '{name}', order: 100 }});
"#
    )
}

fn template_manifest(name: &str) -> String {
    format!(
        r#"{{
  "title": "{name}",
  "order": 100,
  "description": "一句话说明这个插件干什么",
  "min_panel": "0.4.0",
  "config": {{
    "fields": [
      {{ "name": "token", "label": "令牌", "type": "password", "help": "留空就先不填" }}
    ]
  }}
}}
"#
    )
}

fn new_plugin(args: &[String]) -> Result<(), String> {
    let mut name: Option<String> = None;
    let mut dir = std::env::var("PANEL_PLUGINS_DIR").unwrap_or_else(|_| "plugins".to_string());
    let mut force = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" => {
                dir = args.get(i + 1).cloned().ok_or("--dir 缺一个值")?;
                i += 1;
            }
            "--force" => force = true,
            other if other.starts_with("--") => {
                return Err(format!("不认识的参数 {other}\n{}", usage()))
            }
            other => {
                if name.is_some() {
                    return Err(format!("只能给一个名字\n{}", usage()));
                }
                name = Some(other.to_string());
            }
        }
        i += 1;
    }
    let name = name.ok_or_else(usage)?;
    if !valid_name(&name) {
        return Err(format!(
            "插件名只能用字母、数字、- _ .（且不能以点开头），收到 {name:?}"
        ));
    }
    let dir = PathBuf::from(dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录 {} 失败: {e}", dir.display()))?;
    let js = dir.join(format!("{name}.js"));
    let mf = dir.join(format!("{name}.panel.json"));
    if (js.exists() || mf.exists()) && !force {
        return Err(format!(
            "{} 已经存在（要覆盖加 --force）",
            if js.exists() {
                js.display().to_string()
            } else {
                mf.display().to_string()
            }
        ));
    }
    std::fs::write(&js, template_js(&name)).map_err(|e| format!("写 {} 失败: {e}", js.display()))?;
    std::fs::write(&mf, template_manifest(&name))
        .map_err(|e| format!("写 {} 失败: {e}", mf.display()))?;
    println!("建好了：");
    println!("  {}", js.display());
    println!("  {}", mf.display());
    println!();
    println!("下一步：");
    println!("  1) 改 {} 里的逻辑（模板里已经有一个每小时跑一次的 tick）", js.display());
    println!("  2) panel plugin check {}", js.display());
    println!("  3) 面板「插件 → 扫描目录」会发现它；上传或重启后加载");
    Ok(())
}

/// 取 atLeast( 后面引号里的那段（"0.3.0" / '0.3.0'），取不到就返回到右括号为止。
fn quoted_arg(rest: &str) -> String {
    let t = rest.trim_start();
    let mut chars = t.chars();
    match chars.next() {
        Some(q @ ('\'' | '"')) => t[1..].split(q).next().unwrap_or("").to_string(),
        _ => t.split(')').next().unwrap_or("").trim().to_string(),
    }
}

/// 面向 0.4 的插件不该带 0.3 的兼容分支（docs/plugin-contract.md 的 R5）。
///
/// 只认确定性写法：atLeast 里写 0.3 / 0.2 / 0.1，以及把版本串当字符串比
/// （version 上的 startsWith / indexOf 带 0.3）。不做语义分析 -- 宁可漏，不要误报。
fn compat_smells(src: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (i, line) in src.lines().enumerate() {
        let n = i + 1;
        // 注释行跳过：文档里提到 0.3 是正常的
        let code = match line.find("//") {
            Some(cut) => &line[..cut],
            None => line,
        };
        if let Some(rest) = code.split("atLeast(").nth(1) {
            let arg = quoted_arg(rest);
            if arg.starts_with("0.3") || arg.starts_with("0.2") || arg.starts_with("0.1") {
                let shown = arg;
                out.push(format!(
                    "第 {n} 行：atLeast({shown}) 是 0.3 时代的兼容分支 -- 插件只面向 0.4，删掉分支，下限写进清单 min_panel"
                ));
            }
        }
        let version_compared = code.contains("version")
            && (code.contains("startsWith('0.3")
                || code.contains("startsWith(\"0.3")
                || code.contains("indexOf('0.3")
                || code.contains("indexOf(\"0.3"));
        if version_compared {
            out.push(format!(
                "第 {n} 行：拿版本串去比 0.3 -- 插件只面向 0.4，别在运行时猜宿主版本，用清单 min_panel 表态"
            ));
        }
    }
    out
}

fn check(args: &[String]) -> Result<(), String> {
    let path = args.iter().find(|a| !a.starts_with("--")).ok_or_else(usage)?;
    let path = Path::new(path);
    let src =
        std::fs::read_to_string(path).map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("plugin-check");

    let mut problems: Vec<String> = Vec::new();
    // 1) 语法（只编译不执行）
    if let Err(e) = check_syntax(&src, stem) {
        problems.push(e);
    }
    // 2) 面向 0.4：不许留 0.3 兼容分支（docs/plugin-contract.md 的 R5）
    problems.extend(compat_smells(&src));
    // 2) 清单（旁边有就一起看）
    if let Some(dir) = path.parent() {
        match crate::manifest::load(dir, stem) {
            Ok(Some(m)) => {
                if !crate::manifest::version_ok(&m.min_panel, env!("CARGO_PKG_VERSION")) {
                    problems.push(format!(
                        "清单要求面板 >= {}（当前 {}）",
                        m.min_panel,
                        env!("CARGO_PKG_VERSION")
                    ));
                }
                if !m.min_panel.trim().is_empty()
                    && !crate::manifest::version_ok("0.4.0", &m.min_panel)
                {
                    problems.push(format!(
                            "清单下限写的是 {}：插件面向 0.4，写 \"min_panel\": \"0.4.0\"（低于 0.4 的老面板不该装它）",
                            m.min_panel
                        ));
                }
                if m.min_panel.trim().is_empty() {
                    problems.push(
                            "清单没写 min_panel：面向 0.4 就写 min_panel = 0.4.0（不写等于不设下限）"
                                .to_string(),
                    );
                }
                if m.fields.is_empty() {
                    println!("提示：清单里没有 config.fields，配置页会退化成裸 JSON 编辑器");
                }
            }
            Ok(None) => {}
            Err(e) => problems.push(e),
        }
    }
    if problems.is_empty() {
        println!("ok: {} 能加载（语法 + 清单都过了）", path.display());
        println!("注意：这里只编译不执行，运行时错误（比如连不上网）要真跑一次才知道");
        Ok(())
    } else {
        for p in &problems {
            eprintln!("✗ {p}");
        }
        Err(format!("{} 有 {} 个问题", path.display(), problems.len()))
    }
}

/// `panel plugin install <url|文件.js|文件.zip|目录>`。
///
/// 和界面上的 `POST /api/plugins/install` 是同一条链（`crate::install`），区别只有一个：
/// **CLI 不加载插件** —— 它跑在「面板还没起来」的时候，只能把文件放到位，
/// 生效要等下一次启动或界面上点「重载」。这一点必须打印出来，别让人以为装完就在跑。
async fn install(args: &[String]) -> Result<(), String> {
    let mut target: Option<&str> = None;
    let mut overwrite = false;
    let mut sha: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--overwrite" => overwrite = true,
            "--sha256" => {
                i += 1;
                sha = Some(
                    args.get(i)
                        .ok_or("--sha256 后面要跟 64 位十六进制")?
                        .clone(),
                );
            }
            other if other.starts_with("--") => return Err(usage()),
            other => {
                if target.is_some() {
                    return Err(usage());
                }
                target = Some(other);
            }
        }
        i += 1;
    }
    let target = target.ok_or_else(usage)?.to_string();
    let dir = plugins_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("建 {} 失败: {e}", dir.display()))?;
    // 插件默认 ESM：CLI 装的也要有这份标记（离线场景没有面板帮忙写）。
    crate::ensure_plugins_esm_marker(&dir);
    let passphrase = std::env::var("PANEL_PLUGIN_PASSPHRASE").unwrap_or_default();
    let password_for = |name: &str| -> Option<&str> {
        if !passphrase.is_empty() && name.to_ascii_lowercase().ends_with(".zip") {
            Some(passphrase.as_str())
        } else {
            None
        }
    };

    let saved = if target.starts_with("http://") || target.starts_with("https://") {
        let data = crate::install::download(&target).await?;
        let got = crate::install::verify_sha256(&data, sha.as_deref())?;
        println!("下载 {}（{} 字节，sha256 {}）", target, data.len(), got);
        let name = crate::install::name_from_url(&target)?;
        crate::install::save_bytes_with_password(
            &dir,
            &name,
            &data,
            overwrite,
            password_for(&name),
        )?
    } else {
        let path = Path::new(&target);
        if path.is_dir() {
            if sha.is_some() {
                return Err("装目录时没法校验 sha256（一整个目录没有单一哈希）".to_string());
            }
            crate::install::save_dir(&dir, path, overwrite)?
        } else if path.is_file() {
            let data = std::fs::read(path).map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
            let got = crate::install::verify_sha256(&data, sha.as_deref())?;
            println!("读取 {}（{} 字节，sha256 {}）", path.display(), data.len(), got);
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| format!("文件名看不懂: {}", path.display()))?
                .to_string();
            crate::install::save_bytes_with_password(
                &dir,
                &name,
                &data,
                overwrite,
                password_for(&name),
            )?
        } else {
            return Err(format!("找不到：{target}"));
        }
    };

    println!(
        "已装到 {}（{} 个文件，{} 字节{}{}）",
        dir.display(),
        saved.files.len(),
        saved.bytes,
        if saved.zip { "，zip" } else { "" },
        if saved.replaced.is_empty() {
            String::new()
        } else {
            format!("，覆盖了 {} 个已有文件", saved.replaced.len())
        }
    );
    // 文件多的时候别刷屏：列前 12 个就够确认形状了
    for f in saved.files.iter().take(12) {
        println!("  {f}");
    }
    if saved.files.len() > 12 {
        println!("  …还有 {} 个", saved.files.len() - 12);
    }
    println!("CLI 不加载插件：到界面点「重载」，或重启面板后生效。");
    Ok(())
}

/// 落点规则和面板本体一致：`$PANEL_PLUGINS_DIR`，缺省 `./plugins`。
fn plugins_dir() -> PathBuf {
    PathBuf::from(std::env::var("PANEL_PLUGINS_DIR").unwrap_or_else(|_| "plugins".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_names_follow_the_loader_rules() {
        for ok in ["demo", "mcloud-signin", "a_b.c", "x1"] {
            assert!(valid_name(ok), "{ok} 该过");
        }
        for bad in ["", ".hidden", "../evil", "a/b", "名字", "a b"] {
            assert!(!valid_name(bad), "{bad} 该拒");
        }
    }

    /// 只编译不执行：好代码过、坏代码报「人话」，而且不该栽在 import 解析上。
    /// 0.3 兼容分支要被点名（R5）；只用 0.4 的写法不该误报。
    #[test]
    fn compat_branches_against_0_3_are_reported() {
        let bad = [
            "if (panel.atLeast('0.3.0')) { a(); } else { b(); }",
            "const v = panel.version(); if (v.startsWith('0.3')) { old(); }",
        ];
        for src in bad {
            assert!(!compat_smells(src).is_empty(), "该报：{src}");
        }
        let good = [
            "if (panel.atLeast('0.4.1')) { fresh(); }",
            "// 0.3 时代这里是另一套写法，现在没有了",
            "import host from './panel-host.mjs';",
        ];
        for src in good {
            assert!(compat_smells(src).is_empty(), "不该报：{src}");
        }
    }

#[cfg(feature = "llrt")]
    #[test]
    fn check_syntax_reports_real_problems() {
        let good = "import host from 'panel:host';\nawait host.register_cron('t', '@every 1h');\n";
        crate::engine::check_syntax(good, "good").expect("模板级别的代码该过");

        let bad = "const a = ;\n";
        let e = crate::engine::check_syntax(bad, "bad").unwrap_err();
        assert!(e.contains("语法错误"), "{e}");
        assert!(!e.contains("could not load module"), "不该栽在 import 解析上：{e}");

        // 字符串没闭合
        let bad2 = "const s = 'abc;\n";
        assert!(crate::engine::check_syntax(bad2, "bad2").is_err());
    }
}
