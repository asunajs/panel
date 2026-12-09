//! 面板的核心库：`panel`（调度器 + WebUI）与 `panel-js`（外置 llrt 运行时）共用同一份代码。
//!
//! 为什么要拆库：引擎不该编进面板本体 —— 它是**外置运行时**（panel-js，按需下载），
//! 而调度器、WebUI、数据库这些两边都要用（2026-12-05）。

// 不带引擎的构建里，有些字段/方法只被「进程内运行」那条路用到（那条路不编译）。
// 它们留在结构里是为了两种构建共用同一份调度器代码；在这里一次性放宽 dead_code，
// 而不是散落一堆 #[cfg_attr] —— 散着加最容易漏（2026-12-05）。
#![cfg_attr(not(feature = "llrt"), allow(dead_code))]

use std::path::PathBuf;

pub mod alerts;
pub mod auth;
pub mod backup;
pub mod catalog;
pub mod backup_crypto;
pub mod config;
pub mod config_store;
#[cfg(feature = "llrt")]
pub mod childrun;
pub mod cron;
pub mod db;
pub mod disk;
#[cfg(not(feature = "llrt"))]
pub mod engine_stub;
#[cfg(feature = "llrt")]
pub mod engine;
pub mod fsx;
pub mod gh;
#[cfg(feature = "llrt")]
pub mod hostapi;
pub mod hostops;
pub mod httpc;
pub mod install;
pub mod instance;
pub mod log;
pub mod manifest;
pub mod migrate;
pub mod runtime_install;
pub mod scheduler;
pub mod notify;
pub mod outbound;
pub mod plan;
pub mod pluginfs;
pub mod plugin_data;
pub mod ui_pack;
pub mod ui_cli;
#[cfg(feature = "llrt")]
pub mod zlibsync;
pub mod jsslots;
pub mod ratelimit;
pub mod retention;
pub mod invocation;
pub mod runner;
pub mod registration;
pub mod runs;
pub mod panelversion;
pub mod platform;
pub mod plugin_cli;
pub mod scripts;
pub mod sync_bridge;
pub mod service;
pub mod smtp;
pub mod token_cli;
pub mod update;
pub mod ssrf;
pub mod stats;
pub mod storage;
pub mod upload;
pub mod web;
pub mod wsclient;

/// 插件「系列」名：名字里第一个 `-` / `_` 之前那段（`mcloud-signin` → `mcloud`）。
///
/// 规则从旧面板（`rust-plugin-panel` 的 `plugin_group`）原样搬来 —— 那边界面按它分组、
/// 给每组建「全部重载 / 全部启用」。为什么要推导而不是让插件声明：插件就是一个 .js 文件，
/// 为了填一个字符串再加一套清单格式不划算；而「按系列起名」本来就是插件作者的常态。
pub fn plugin_group(name: &str) -> String {
    name.split(['-', '_']).next().unwrap_or(name).to_string()
}

pub fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

/// 相对路径按 cwd 展开成绝对路径。
pub fn abs_path(p: PathBuf) -> PathBuf {
    if p.is_absolute() {
        return p;
    }
    match std::env::current_dir() {
        Ok(c) => c.join(p),
        Err(_) => p,
    }
}

/// 目录类环境变量的统一入口：解析成**绝对路径**，并**回填进进程环境**。
///
/// 为什么要回填：插件和面板跑在**同一个进程**里，插件的 `process.env` 看到的就是面板的
/// 环境。面板允许不设这些变量（默认 `data` / `plugins` / `scripts`，相对 cwd），但插件
/// 无从知道这个默认值 —— 按 0.3.x 契约读 `process.env.PANEL_DATA_DIR` 的插件就会
/// 「拿不到数据目录、账号改动无法落盘」，登录时抛异常还变成 HTTP 502「插件没有响应」
/// （用户 2026-11-22 报的 cmcc 就是这条）。回填之后：面板用什么值，插件读到的就是什么值，
/// 而且一定是绝对路径，不随 cwd 漂。
pub fn resolve_dir(key: &str, default: &str) -> PathBuf {
    let p = abs_path(PathBuf::from(env_or(key, default)));
    std::env::set_var(key, &p);
    p
}

