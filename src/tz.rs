//! 调度时区：进程统一用配置的 IANA 时区（`run.tz` > `PANEL_TZ` > 默认北京时间）。
//!
//! 为什么不用 `chrono::Local`：它读系统时区，Unix 上能靠 `TZ` 环境变量改，Windows 上不认
//! `TZ` —— 设置里的调度时区在 Windows 会静默无效。这里用 `chrono_tz::Tz` 实现一个
//! `TimeZone`，所有 `DateTime<Local>` 的墙钟字段都落在配置时区里，跨平台一致。

use chrono::offset::{LocalResult, Offset};
use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use chrono_tz::{Tz, TzOffset};
use std::sync::RwLock;

static CURRENT: RwLock<Option<Tz>> = RwLock::new(None);

/// 设置当前时区；非法 IANA 名返回 false（调用方负责回退默认值）。
pub fn set(name: &str) -> bool {
    match name.parse::<Tz>() {
        Ok(tz) => {
            *CURRENT.write().unwrap_or_else(|e| e.into_inner()) = Some(tz);
            true
        }
        Err(_) => false,
    }
}

pub fn current() -> Tz {
    if let Some(tz) = *CURRENT.read().unwrap_or_else(|e| e.into_inner()) {
        return tz;
    }
    crate::config::DEFAULT_TZ
        .parse()
        .unwrap_or(chrono_tz::Asia::Shanghai)
}

/// 替代 `chrono::Local`：时区来自上面的全局配置，而不是系统。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Local;

impl Local {
    pub fn now() -> DateTime<Local> {
        Utc::now().with_timezone(&Local)
    }
}

impl TimeZone for Local {
    type Offset = TzOffset;

    fn from_offset(_offset: &Self::Offset) -> Self {
        Local
    }

    fn offset_from_local_date(&self, local: &NaiveDate) -> LocalResult<Self::Offset> {
        current().offset_from_local_date(local)
    }

    fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<Self::Offset> {
        current().offset_from_local_datetime(local)
    }

    fn offset_from_utc_date(&self, utc: &NaiveDate) -> Self::Offset {
        current().offset_from_utc_date(utc)
    }

    fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> Self::Offset {
        current().offset_from_utc_datetime(utc)
    }
}

/// 当前时区相对 UTC 的秒偏移（启动日志用）。
pub fn offset_seconds() -> i32 {
    Local::now().offset().fix().local_minus_utc()
}
