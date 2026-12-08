//! 不带引擎的构建里给调度器用的**空壳**：签名与 `engine::Plugin` 一致，永远返回错误。
//!
//! 为什么用空壳而不是把调用点全删：面板不带引擎之后，进程内运行这条路**永远走不到**
//! （没有任何东西能 load 出一个 Plugin）。把签名保留下来，改动就只落在「加载」这一处，
//! 而不用在调度器里散一堆 `#[cfg]` —— 那些分支多了迟早漏掉一条（2026-12-05）。

use std::sync::Arc;

use serde_json::Value as Json;

pub use crate::invocation::Invocation;

const NO_ENGINE: &str = "这一版面板不带 JS 引擎：插件请用 node / bun 运行时（设置 → 插件运行时）。\
插件一律 import host from './panel-host.mjs'（面板会把它放在插件根）。";

/// 与 `crate::engine::Plugin` 同名同签名；永远造不出来。
pub struct Plugin;

impl Plugin {
    pub fn invocation(&self) -> Arc<Invocation> {
        Arc::new(Invocation::default())
    }

    pub async fn dispatch(
        &self,
        _handler: &str,
        _evt: &Json,
        _budget_ms: u64,
    ) -> std::result::Result<(), String> {
        Err(NO_ENGINE.to_string())
    }

    /// 读堆占用：没有引擎，也就没有堆可读（界面显示「没取到」而不是假的 0）。
    pub async fn memory_usage(&self, _wait: std::time::Duration) -> Option<u64> {
        None
    }

    pub async fn call_json(
        &self,
        _handler: &str,
        _evt: &Json,
        _budget_ms: u64,
    ) -> std::result::Result<Option<Json>, String> {
        Err(NO_ENGINE.to_string())
    }
}

/// 空壳版的 panic 边界：没有引擎，也就没有要接的 panic。
pub async fn catch_panic<T, F>(fut: F) -> std::result::Result<T, String>
where
    F: std::future::Future<Output = std::result::Result<T, String>>,
{
    fut.await
}

/// 给「试跑」这类入口用的说明（web.rs 的 plugin check 会在失败文案里用）。
pub fn unavailable() -> String {
    NO_ENGINE.replace("\\\n", "")
}
