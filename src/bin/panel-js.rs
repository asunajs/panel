//! `panel-js`：**外置的 llrt 运行时**。
//!
//! 面板本体不带 JS 引擎。插件要用 llrt 跑时，面板起的就是这个可执行文件：
//!
//!   panel-js __run <插件> <handler> <run_id> [evt]     跑一次任务
//!   panel-js __web <插件> <handler> <预算毫秒>          处理一次界面请求（stdin 喂 evt）
//!   panel-js __declare <插件>                          把注册声明打到 stdout（一行 JSON）
//!   panel-js version                                   版本（面板探测运行时版本用）
//!
//! 契约和面板自己的子命令**完全一样** —— 面板只是把「起哪个可执行文件」换掉，
//! 所以两个产物可以互换（这也是为什么它能按需下载、按需升级）。

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("version") => {
            println!("{}", panel_lib::panelversion::current());
            0
        }
        Some("__run") => run(panel_lib::childrun::run(&args[1..], false)),
        Some("__web") => run(panel_lib::childrun::web(&args[1..])),
        Some("__declare") => run(panel_lib::childrun::declare(&args[1..])),
        other => {
            eprintln!(
                "panel-js {}:\n  __run <插件> <handler> <run_id> [evt]\n  __web <插件> <handler> <预算毫秒>\n  __declare <插件>\n  version\n\n不认识的子命令：{:?}",
                panel_lib::panelversion::current(),
                other.unwrap_or("(无)")
            );
            2
        }
    };
    std::process::exit(code);
}

/// childrun 的三个入口都是 async：这里起一个 tokio runtime 跑完就退。
fn run(fut: impl std::future::Future<Output = Result<i32, String>>) -> i32 {
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("建 tokio runtime 失败: {e}");
            return 1;
        }
    };
    match rt.block_on(fut) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}
