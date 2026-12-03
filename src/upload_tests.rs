//! 补充一组上传边界（upload::tests 已有 13 条：路径逃逸、隐藏路径、伪造声明值、
//! 总预算、覆盖冲突等）。这里只放那边没覆盖的几条，不重复。

use super::*;
use std::io::Write;
use zip::write::SimpleFileOptions;

fn tmp(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("upx-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

/// 造一个 zip：(名字, 内容)。
fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in entries {
        let opt = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        w.start_file(*name, opt).unwrap();
        w.write_all(data).unwrap();
    }
    w.finish().unwrap().into_inner()
}

/// 把 zip 里某个条目的 external attributes 改成符号链接（0o120777）。
///
/// 为什么要手工改：zip crate 的 unix_permissions(0o120777) 只取权限位，文件类型位被
/// 强制成 S_IFREG（实测拿到 0o100777），造不出真正的符号链接条目 —— 用它写的测试是假绿。
/// central directory 布局：external attr 在条目头偏移 38，4 字节小端。
fn forge_symlink(mut z: Vec<u8>, name: &str) -> Vec<u8> {
    let mut i = 0usize;
    while i + 46 <= z.len() {
        if z[i] == b'P' && z[i + 1] == b'K' && z[i + 2] == 1 && z[i + 3] == 2 {
            let nlen = u16::from_le_bytes([z[i + 28], z[i + 29]]) as usize;
            let nm = String::from_utf8_lossy(&z[i + 46..i + 46 + nlen]).to_string();
            if nm == name {
                let mode: u32 = 0o120777 << 16;
                z[i + 38..i + 42].copy_from_slice(&mode.to_le_bytes());
                return z;
            }
        }
        i += 1;
    }
    panic!("没找到 {name} 的 central directory 记录");
}

/// `forge_symlink` 能不能在 zip 里造出符号链接条目 —— **取决于 zip crate 在哪个平台编**：
/// Windows 上 `add_symlink` 不写 unix_mode 的 S_IFLNK 位（造出来是普通文件），
/// 于是下面两条测试在 Windows 上必然红。
///
/// 这**不影响**产品行为：拒绝符号链接读的是压缩包里的 `unix_mode` 字段（跨平台一致），
/// 只是「构造一个带符号链接条目的 zip」这个**测试手段**在 Windows 上不可用。
#[cfg(unix)]
#[test]
fn forge_symlink_really_produces_a_symlink_entry() {
    // 先钉住锻造函数本身：不然下面的拒绝测试可能是假绿。
    let z = forge_symlink(zip_of(&[("link.js", b"x")]), "link.js");
    let mut a = zip::ZipArchive::new(Cursor::new(z)).unwrap();
    let f = a.by_index(0).unwrap();
    assert_eq!(f.unix_mode().unwrap() & 0o170000, 0o120000, "锻造出来的不是符号链接");
}

#[cfg(unix)]
#[test]
fn zip_symlink_entries_are_rejected() {
    let root = tmp("symlink-entry");
    let z = forge_symlink(zip_of(&[("link.js", b"/etc/passwd")]), "link.js");
    let e = save(Kind::Plugins, &root, "b.zip", &z, false).unwrap_err();
    assert!(e.contains("符号链接"), "{e}");
    assert!(std::fs::read_dir(&root).unwrap().next().is_none());
}

/// 「目标目录里已有一个指向外部的符号链接」必须被拒 —— 否则解包会写到根目录之外。
///
/// 只在 Unix 上做：Windows 建符号链接要么要管理员权限、要么要开开发者模式，
/// 用 `symlink_dir` 还得区分文件/目录 —— 在 CI 里不稳定。**这不等于 Windows 上不做这个检查**：
/// 检查本身（逐级 `symlink_metadata`，见 upload.rs 文件头第 4 条）是跨平台的，
/// 只是这一条测试的**构造手段**是 Unix 的。
#[cfg(unix)]
#[test]
fn a_symlinked_directory_in_the_target_is_refused() {
    let root = tmp("symdir");
    let outside = tmp("symdir-out");
    std::os::unix::fs::symlink(&outside, root.join("sub")).unwrap();
    let z = zip_of(&[("sub/x.js", b"1")]);
    let e = save(Kind::Plugins, &root, "b.zip", &z, false).unwrap_err();
    assert!(e.contains("符号链接"), "{e}");
    assert!(
        std::fs::read_dir(&outside).unwrap().next().is_none(),
        "顺着符号链接写到了目标目录之外"
    );
}

#[test]
fn error_messages_do_not_leak_the_absolute_root() {
    let root = tmp("leak");
    let z = zip_of(&[("../evil.js", b"x")]);
    let e = save(Kind::Plugins, &root, "b.zip", &z, false).unwrap_err();
    assert!(
        !e.contains(&root.display().to_string()),
        "报错里带了绝对路径: {e}"
    );
}

#[test]
fn nothing_is_written_when_a_later_entry_is_bad() {
    let root = tmp("atomic");
    let z = zip_of(&[("ok.js", b"1"), ("../evil.js", b"x")]);
    assert!(save(Kind::Plugins, &root, "b.zip", &z, false).is_err());
    assert!(
        std::fs::read_dir(&root).unwrap().next().is_none(),
        "校验失败却写了文件"
    );
}

#[test]
fn too_many_entries_are_rejected() {
    let root = tmp("many");
    let owned: Vec<(String, Vec<u8>)> = (0..(MAX_ENTRIES + 1))
        .map(|i| (format!("f{i}.js"), b"1".to_vec()))
        .collect();
    let refs: Vec<(&str, &[u8])> = owned.iter().map(|(n, d)| (n.as_str(), d.as_slice())).collect();
    let e = save(Kind::Plugins, &root, "b.zip", &zip_of(&refs), false).unwrap_err();
    assert!(e.contains("条目太多"), "{e}");
}

#[test]
fn a_path_in_the_filename_is_reduced_to_the_basename() {
    let root = tmp("pathname");
    let saved = save(Kind::Plugins, &root, "../../etc/passwd.js", b"1", false).unwrap();
    assert_eq!(saved.files, vec!["passwd.js"]);
    assert!(root.join("passwd.js").exists());
    assert!(!root.parent().unwrap().join("passwd.js").exists());
}

#[test]
fn hidden_single_filenames_are_rejected() {
    let root = tmp("hidden");
    let e = save(Kind::Plugins, &root, ".env.js", b"1", false).unwrap_err();
    assert!(e.contains("隐藏"), "{e}");
}

#[test]
fn a_zip_without_any_js_is_rejected_and_writes_nothing() {
    // 这条曾经是红的：readme.md 先落了盘，最后才报「没有 .js」。
    let root = tmp("nojs");
    let z = zip_of(&[("readme.md", b"x")]);
    let e = save(Kind::Plugins, &root, "b.zip", &z, false).unwrap_err();
    assert!(e.contains("没有 .js"), "{e}");
    assert!(
        std::fs::read_dir(&root).unwrap().next().is_none(),
        "被拒的 zip 不能留下文件"
    );
}

#[test]
fn a_corrupt_zip_is_rejected_with_a_readable_error() {
    let root = tmp("corrupt");
    let e = save(Kind::Plugins, &root, "b.zip", b"not a zip at all", false).unwrap_err();
    assert!(e.contains("不是有效的 zip"), "{e}");
}

/// zip bomb：压缩后几十 KB，解压后 64 MB 以上。**按实际解压量记账**，不看中央目录的声明。
///
/// 这条以前没有守卫：e2e 里它是拦住的（`zip 解压后太大（上限 64 MiB）`），
/// 但代码里两个常量一旦被调大或被删掉，只有真上传一个炸弹才知道。
#[test]
fn a_zip_bomb_is_stopped_by_actually_expanding_it() {
    let dir = tmp("bomb");
    // 分块写，别在测试里真的拿一块 70MB 的 buffer
    let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    z.start_file("bomb.js", zip::write::SimpleFileOptions::default())
        .unwrap();
    let chunk = vec![0u8; 1024 * 1024];
    for _ in 0..70 {
        std::io::Write::write_all(&mut z, &chunk).unwrap();
    }
    let bytes = z.finish().unwrap().into_inner();
    assert!(
        bytes.len() < 2 * 1024 * 1024,
        "压缩后应当很小（真炸弹才可怕）：{} 字节",
        bytes.len()
    );

    let e = save(Kind::Plugins, &dir, "bomb.zip", &bytes, true).unwrap_err();
    assert!(e.contains("解压后太大"), "{e}");
    // 一个字节都不能落盘
    assert!(!dir.join("bomb.js").exists());
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}

/// 单个文件超过 32 MB：挡的是「一个巨大的合法文件名」。
#[test]
fn a_single_huge_file_is_rejected() {
    let dir = tmp("huge");
    let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    z.start_file("big.js", zip::write::SimpleFileOptions::default())
        .unwrap();
    let chunk = vec![b'x'; 1024 * 1024];
    for _ in 0..33 {
        std::io::Write::write_all(&mut z, &chunk).unwrap();
    }
    let bytes = z.finish().unwrap().into_inner();
    let e = save(Kind::Plugins, &dir, "big.zip", &bytes, true).unwrap_err();
    assert!(e.contains("单个文件太大"), "{e}");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}
/// 一个真实的 bzip2 zip（149 字节，单条目 `test.js`，内容 "x"）。
///
/// 为什么不用 `ZipWriter` 造：`zip` crate 只编了 store / deflate 两种解码器，
/// 写不出 bzip2 条目 —— 而这里要验的正是「解不开 bzip2 时说什么」。所以把字节固定下来，
/// 测试自包含、不依赖外部工具。
const BZIP2_ZIP: &[u8] = &[
    0x50, 0x4b, 0x03, 0x04, 0x2e, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x75, 0x96, 0x83, 0x5d, 0x83, 0x16,
    0xdc, 0x8c, 0x25, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x74, 0x65,
    0x73, 0x74, 0x2e, 0x6a, 0x73, 0x42, 0x5a, 0x68, 0x39, 0x31, 0x41, 0x59, 0x26, 0x53, 0x59, 0x77,
    0x4b, 0xb0, 0x14, 0x00, 0x00, 0x00, 0x00, 0x80, 0x00, 0x40, 0x20, 0x00, 0x21, 0x18, 0x46, 0x82,
    0xee, 0x48, 0xa7, 0x0a, 0x12, 0x0e, 0xe9, 0x76, 0x02, 0x80, 0x50, 0x4b, 0x01, 0x02, 0x2e, 0x03,
    0x2e, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x75, 0x96, 0x83, 0x5d, 0x83, 0x16, 0xdc, 0x8c, 0x25, 0x00,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x80, 0x01, 0x00, 0x00, 0x00, 0x00, 0x74, 0x65, 0x73, 0x74, 0x2e, 0x6a, 0x73, 0x50,
    0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x35, 0x00, 0x00, 0x00, 0x4a,
    0x00, 0x00, 0x00, 0x00, 0x00,
];

/// 不支持的压缩方法要**说人话**：编号 → 方法名，并给出重新打包的办法。
///
/// 起因：`zip` crate 只编了 store / deflate，用户用 bzip2 / lzma / zstd 打包时，
/// 原来只得到 `读取 zip 第 1 项失败: compression method not supported: 12` ——
/// 编号对用户是天书，也不知道该怎么办。
#[test]
fn unsupported_compression_says_what_and_how_to_fix() {
    // 编号 → 名字
    assert_eq!(compression_name(12), "bzip2");
    assert_eq!(compression_name(14), "lzma");
    assert_eq!(compression_name(93), "zstd");
    assert_eq!(compression_name(8), "deflate");

    // 翻成中文 + 给办法
    let msg = unsupported_compression(12);
    assert!(msg.contains("bzip2"), "{msg}");
    assert!(msg.contains("12"), "编号也要留着，方便对上游文档：{msg}");
    assert!(msg.contains("deflate"), "要说清面板认什么：{msg}");
    assert!(msg.contains("zip -r"), "要给出具体的重新打包办法：{msg}");

    // 不认识的编号也照样说人话（不能只回一个数字）
    let odd = unsupported_compression(4242);
    assert!(odd.contains("4242"), "{odd}");
    assert!(odd.contains("deflate"), "{odd}");
}

/// 端到端：真的丢一个 bzip2 zip 进去，用户看到的是中文解释，不是 crate 的英文原话。
#[test]
fn a_bzip2_zip_is_rejected_with_a_readable_reason() {
    let dir = tmp("bzip2");
    let e = save(Kind::Plugins, &dir, "bzip2.zip", BZIP2_ZIP, true).unwrap_err();
    assert!(e.contains("bzip2"), "要说出是哪种压缩：{e}");
    assert!(e.contains("deflate"), "要说清面板认什么：{e}");
    assert!(
        !e.contains("compression method not supported"),
        "别把 crate 的英文原话甩给用户：{e}"
    );
    // 一个字节都不能落盘
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}
