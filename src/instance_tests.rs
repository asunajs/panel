//! 单实例锁：同一份 data 的第二个进程必须被拒（2026-11-30 现场是两个调度器各跑一遍）。

use super::*;

fn tmp(tag: &str) -> std::path::PathBuf {
    let p = std::env::temp_dir().join(format!("inst-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn a_second_instance_on_the_same_data_dir_is_refused() {
    let dir = tmp("dup");
    let first = InstanceLock::acquire(&dir).expect("第一个应当拿到锁");
    let err = InstanceLock::acquire(&dir).expect_err("第二个必须被拒");
    assert!(err.contains("已被另一个面板进程占用"), "现象要说清: {err}");
    assert!(err.contains("两遍"), "后果要说清: {err}");
    // pid 文件写出来了（给报错用）
    let pid = std::fs::read_to_string(dir.join("panel.pid")).unwrap();
    assert_eq!(pid.trim(), std::process::id().to_string());

    drop(first);
    // 放掉之后别人能进（正常重启路径）
    let again = InstanceLock::acquire(&dir).expect("前一个退出后应当能拿到");
    drop(again);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn different_data_dirs_do_not_block_each_other() {
    let a = tmp("a");
    let b = tmp("b");
    let _l1 = InstanceLock::acquire(&a).unwrap();
    let _l2 = InstanceLock::acquire(&b).expect("不同目录互不影响");
    let _ = std::fs::remove_dir_all(&a);
    let _ = std::fs::remove_dir_all(&b);
}
