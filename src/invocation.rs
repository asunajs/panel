//! 「这次运行」的取消信号与 run_id —— **不依赖 JS 引擎**。
//!
//! 为什么单独一个模块：面板本体不带引擎之后（`panel` 与 `panel-js` 两个产物），
//! 日志归属、出站预算的取消臂、停止按钮这些还要用它。放在 engine.rs 里会让
//! 「不带引擎的构建」连这一小块都得编进去（2026-12-05）。

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use tokio::sync::Notify;

/// 一次运行的身份 + 取消信号。
#[cfg_attr(feature = "llrt", derive(rquickjs::JsLifetime))]
pub struct Invocation {
    stopped: AtomicBool,
    /// 是不是**人**点的「停止」（而不是重载/卸载顺手停的）。
    /// 两者都置 `stopped`，但给人看的说法不一样 —— 说错会让人以为插件被卸载了。
    manual: AtomicBool,
    notify: Notify,
    /// 当前 run 的 id，供日志归属；-1 = 没有。
    pub run_id: AtomicI64,
}

impl Default for Invocation {
    fn default() -> Self {
        // 不能用 derive：AtomicI64 的默认值是 0，而 0 是一个合法的 run id，
        // 加载期的日志会被错记到「第 0 次运行」上。
        Self {
            stopped: AtomicBool::new(false),
            manual: AtomicBool::new(false),
            notify: Notify::new(),
            run_id: AtomicI64::new(-1),
        }
    }
}

impl Invocation {
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
    /// 人点的「停止」（面板按钮 / `POST /api/plugins/<name>/stop`）。
    pub fn stop_by_hand(&self) {
        self.manual.store(true, Ordering::SeqCst);
        self.stop();
    }
    /// 这次停下来是不是人点的。只在 `stopped` 为真时有意义。
    pub fn stopped_by_hand(&self) -> bool {
        self.manual.load(Ordering::SeqCst)
    }
    pub fn reset(&self) {
        self.stopped.store(false, Ordering::SeqCst);
        self.manual.store(false, Ordering::SeqCst);
    }
    /// 已经停了就立刻返回，否则等通知。host op 用它做挂起预算的取消臂。
    pub async fn cancelled(&self) {
        if self.is_stopped() {
            return;
        }
        self.notify.notified().await;
    }
    pub fn run_id(&self) -> Option<i64> {
        let v = self.run_id.load(Ordering::SeqCst);
        if v < 0 {
            None
        } else {
            Some(v)
        }
    }
}
