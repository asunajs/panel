//! 引擎层测试：出站门、预算、取消归属。
//!
//! 这些判据都来自基线踩过的坑，不是假想场景：
//! - 出站门：LLRT 自带的 fetch/net 绕过 SSRF（实测见 docs/host-api.md 的 SSRF 判据）
//! - 预算：0.3.1 的固定 50ms 切片把正常的长挂起打断成 `InternalError: interrupted`
//! - 取消归属：R1 High 停 A 打断了 B，还把 B 记成失败

use super::*;
use crate::db::Db;
use crate::hostapi::{HostHandle, OP_NAMES, Registration};
use crate::log::LogHub;
use serde_json::json;
use tokio::sync::mpsc;

// super::* 带进来的 Result 是 llrt_core::Result<T>（只有一个泛型参数）
type LoadResult = std::result::Result<Plugin, String>;

/// 每个用例独立的库与 invocation。`_rx` 必须活着，否则 register_* 会报「调度器已退出」。
async fn load(source: &str) -> (LoadResult, mpsc::UnboundedReceiver<Registration>) {
    load_cfg(source, "{}").await
}

/// 同上，但带一份指定的面板配置 JSON 文本（`host.config()` 的来源）。
async fn load_cfg(
    source: &str,
    cfg: &str,
) -> (LoadResult, mpsc::UnboundedReceiver<Registration>) {
    global_inits();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());
    let (reg, rx) = mpsc::unbounded_channel();
    let handle = HostHandle {
        plugin: "t".into(),
        inv: Arc::new(Invocation::default()),
        log,
        db,
        reg,
        config: crate::config_store::ConfigStore::new(&serde_json::from_str(cfg).unwrap_or(serde_json::json!({}))),        sched: None,        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: std::path::PathBuf::from("data"),
        plugin_root: None,
    };
    (Plugin::load(source, handle).await, rx)
}

async fn ok(source: &str) -> Plugin {
    let (p, _rx) = load(source).await;
    p.expect("插件应当加载成功")
}

const HANDLERS: &str = "import host from 'panel:host';\n";

#[tokio::test]
async fn outbound_modules_are_denied_at_resolution() {
    for name in ["https", "node:https", "net", "node:net", "dgram", "child_process"] {
        let src = format!("{HANDLERS}await import('{name}');");
        let (p, _rx) = load(&src).await;
        let err = p.err().unwrap_or_else(|| panic!("{name} 应当被拒，却加载成功了"));
        assert!(err.contains("被面板禁用"), "{name} 的拒绝理由不对: {err}");
    }
}

/// 裸名 `fetch` 的契约（2026-11-14 起）：**存在，但必须是面板的实现** ——
/// LLRT 原生那个（直连 HTTP_CLIENT、不经 SSRF 门）在 engine.rs 被摘掉，
/// 换装的是与 `host.fetch` 同一 WRAP 的函数。判据不是「没有 fetch」，
/// 而是「有 fetch 且过门」（见 bare_fetch_on_globalthis_is_the_panel_fetch）。
#[tokio::test]
async fn the_fetch_global_is_the_panel_implementation() {
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{
           if (typeof fetch !== 'function') throw new Error('裸 fetch 没装上');
           if (fetch !== globalThis.fetch) throw new Error('fetch 不是全局那一个');
         }});"
    ))
    .await;
    p.dispatch("h", &json!({}), 5_000).await.unwrap();
}

#[tokio::test]
async fn ordinary_modules_still_resolve() {
    // 门只关出站，不能把 LLRT 的原生能力一起关掉
    let p = ok(&format!(
        "{HANDLERS}const {{ Buffer }} = await import('buffer');
         const zlib = await import('zlib');
         const {{ createHash }} = await import('crypto');
         await host.register_handler('h', async () => {{
           if (Buffer.from('hi').toString('hex') !== '6869') throw new Error('buffer 坏了');
           if (typeof zlib.gzipSync !== 'function') throw new Error('zlib 坏了');
           if (typeof createHash !== 'function') throw new Error('crypto 坏了');
         }});"
    ))
    .await;
    p.dispatch("h", &json!({}), 5_000).await.unwrap();
}

#[tokio::test]
async fn node_crypto_implements_plugin_algorithms() {
    let key = include_str!("../vendor/llrt/libs/llrt_test_tls/data/server.key");
    let public_key = include_str!("../vendor/llrt/libs/llrt_test_tls/data/server.pub");
    let p = ok(&format!(
        r#"{HANDLERS}const c = await import('node:crypto');
         await host.register_handler('h', async () => {{
           if (c.createHmac('md5', 'key').update('message').digest('hex') !== '4e4748e62b463521f6775fbf921234b5') throw new Error('HMAC-MD5 坏了');
           const vectors = [
             ['aes-128-cbc', 16, '1c90dd4078388a2f2cdee31205b1f222'],
             ['aes-192-cbc', 24, '7125d62daf039a53cb3c12b8f138837c'],
             ['aes-256-cbc', 32, 'f563737a376afbed282274255a7fcabd'],
             ['aes-128-ecb', 16, '5c77a4f1c277a7629f98220cd0fa26d9'],
             ['aes-192-ecb', 24, 'a101f4b86915e04cbd977551e3be9d06'],
             ['aes-256-ecb', 32, '8238edc08278b8f99480d94112e7be94'],
             ['des-ede3-cbc', 24, '4dfc79f8e17fbfdce7ea20f23fba2be6'],
           ];
           for (const [algorithm, size, expected] of vectors) {{
             const ecb = algorithm.includes('ecb');
             const key = Buffer.alloc(size, 1);
             const iv = ecb ? null : Buffer.alloc(algorithm.startsWith('des') ? 8 : 16, 2);
             const cipher = c.createCipheriv(algorithm, key, iv);
             const encrypted = Buffer.concat([cipher.update('hello'), cipher.update(' world'), cipher.final()]).toString('hex');
             if (encrypted !== expected) throw new Error(algorithm + ' 向量不对: ' + encrypted);
             const decipher = c.createDecipheriv(algorithm, key, iv);
             if (Buffer.concat([decipher.update(encrypted, 'hex'), decipher.final()]).toString() !== 'hello world') throw new Error(algorithm + ' 解密坏了');
           }}
           const key = Buffer.alloc(16, 1), iv = Buffer.alloc(16, 2);
           const cipher = c.createCipheriv('aes-128-cbc', key, iv);
           cipher.setAutoPadding(false);
           const encrypted = Buffer.concat([cipher.update('1234567890123456'), cipher.final()]).toString('hex');
           if (encrypted !== '5a097394afcc265fcf88b0bb306b0d86') throw new Error('无填充 AES 坏了');
           const empty = c.createDecipheriv('aes-128-cbc', key, iv);
           empty.setAutoPadding(false);
           if (empty.final().length !== 0) throw new Error('空 final 应当返回空 Buffer');
           if (c.pbkdf2Sync('password', 'salt', 2, 32, 'md5').toString('hex') !== '042407b552be345ad6eee2cf2f7ed01dd9662d8f0c6950eaec7124aa0c82279e') throw new Error('PBKDF2-MD5 坏了');
           const rsaKey = `{key}`;
           const publicKey = `{public_key}`;
           const toDer = (pem) => Buffer.from(pem.replace(/-----[^-]+-----/g, ''), 'base64');
           for (const options of [
             {{key: rsaKey}},
             {{key: rsaKey, padding: c.constants.RSA_PKCS1_PADDING}},
             {{key: rsaKey, oaepHash: 'sha256', oaepLabel: 'label'}},
           ]) {{
             const sealed = c.publicEncrypt(options, Buffer.from('secret'));
             if (c.privateDecrypt(options, sealed).toString() !== 'secret') throw new Error('RSA 坏了: ' + JSON.stringify(options));
           }}
           const sealed = c.publicEncrypt({{key: publicKey, padding: c.constants.RSA_PKCS1_PADDING}}, Buffer.from('secret'));
           if (c.privateDecrypt({{key: rsaKey, padding: c.constants.RSA_PKCS1_PADDING}}, sealed).toString() !== 'secret') throw new Error('RSA 公钥 PEM 坏了');
           const derOptions = {{key: toDer(publicKey), oaepHash: 'sha256', oaepLabel: 'label'}};
           const derSealed = c.publicEncrypt(derOptions, Buffer.from('secret'));
           if (c.privateDecrypt({{key: toDer(rsaKey), oaepHash: 'sha256', oaepLabel: 'label'}}, derSealed).toString() !== 'secret') throw new Error('RSA DER 坏了');
         }});"#
    ))
    .await;
    p.dispatch("h", &json!({}), 5_000).await.unwrap();
}

/// 加载期顶层 host.info 是启动播报，不该占常规日志：首条降成 debug，其余丢弃。
#[tokio::test]
async fn loading_phase_info_is_debug_and_only_first_kept() {
    global_inits();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());
    let mut lines = log.subscribe();
    let (reg, _reg_rx) = mpsc::unbounded_channel();
    let handle = HostHandle {
        plugin: "t".into(),
        inv: Arc::new(Invocation::default()),
        log,
        db,
        reg,
        config: crate::config_store::ConfigStore::new(&serde_json::json!({})),
        sched: None,
        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: std::path::PathBuf::from("data"),
        plugin_root: None,
    };
    let _p = Plugin::load(
        "import host from 'panel:host';\nawait host.info('加载一号');\nawait host.info('加载二号');",
        handle,
    )
    .await
    .expect("插件应当加载成功");
    let mut got = Vec::new();
    while let Ok(l) = lines.try_recv() {
        got.push((l.level, l.message));
    }
    assert_eq!(got, vec![("debug", "加载一号".to_string())]);
}

#[tokio::test]
async fn load_errors_carry_the_real_message() {
    let (p, _rx) = load("throw new Error('加载期炸了');").await;
    let err = p.err().expect("应当加载失败");
    // Error::Exception 本身不带消息，必须从 ctx.catch() 里捞
    assert!(err.contains("加载期炸了"), "错误信息不可读: {err}");
}

/// OP_NAMES 的每一项都必须以 function 落到插件侧——default 与具名两条路都要。
/// WRAP 是手写的对象字面量：ops() 加了 op 而 WRAP 漏了，会**静默**导出 undefined
/// （0.8.2 的 debug 正是漏在这，546 条旧测试无一报警）。清单从 OP_NAMES 生成：
/// 以后再往 ops() 加 op、忘改 WRAP，会被这条对账拦下。
#[tokio::test]
async fn every_host_op_is_a_function_on_both_export_paths() {
    let named = OP_NAMES.join(", ");
    let list = OP_NAMES
        .iter()
        .map(|n| format!("'{n}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let named_checks = OP_NAMES
        .iter()
        .map(|n| format!("if (typeof {n} !== 'function') miss.push('{n}');"))
        .collect::<Vec<_>>()
        .join("\n");
    let src = format!(
        "import H, {{ {named} }} from 'panel:host';\n\
         const OPS = [{list}];\n\
         for (const n of OPS) if (typeof H[n] !== 'function') throw new Error('default 导出缺 op：' + n);\n\
         const miss = [];\n\
         {named_checks}\n\
         if (miss.length) throw new Error('具名导出缺 op：' + miss.join(','));"
    );
    ok(&src).await;
}

/// PANEL PATCH 的回归：上游 `llrt_process::init` 用 `env::vars()`，任意非 UTF-8 的
/// 环境变量都会让它 panic，插件的 ctx 根本起不来（而面板 HTTP 还活着，看起来像
/// 「插件加载失败」）。补丁用 `vars_os()` + lossy，见 src/auth.rs 的头注（派生与明文清理）。
#[cfg(unix)]
#[tokio::test]
async fn a_non_utf8_env_var_does_not_kill_the_plugin() {
    use std::os::unix::ffi::OsStringExt;
    let key = "PANEL_TEST_NON_UTF8";
    std::env::set_var(key, std::ffi::OsString::from_vec(vec![0xff, 0xfe]));
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{\n\
           const v = process.env['{key}'];\n\
           if (typeof v !== 'string') throw new Error('环境变量读不到: ' + typeof v);\n\
         }});"
    ))
    .await;
    let out = p.dispatch("h", &json!({}), 5_000).await;
    std::env::remove_var(key);
    out.expect("非 UTF-8 环境变量不该让插件加载或派发失败");
}

/// `config()` 走的是「启动时序列化一次、插件共享 Arc<str>」这条路：
/// 每次调用只拷贝文本，不重新 serde 序列化。这里钉住「同一份文本、同一份内容」。
/// `sqlite_exec` 的返回值不能是**连接级残留**：连接和 LogHub 共用，日志 INSERT 随时插进来。
/// 回归的原始读数（老账）：CREATE TABLE 报 `changes:1, rowid:2`。
#[tokio::test]
async fn sqlite_exec_does_not_report_stale_changes_or_rowid() {
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{\n\
           const a = await host.sqlite_exec('CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)');\n\
           if (a.changes !== 0) throw new Error('DDL 的 changes 不是 0: ' + JSON.stringify(a));\n\
           if (a.last_insert_rowid !== null) throw new Error('DDL 不该给 rowid: ' + JSON.stringify(a));\n\
           const b = await host.sqlite_exec('INSERT INTO t(v) VALUES(?1)', ['x']);\n\
           if (b.changes !== 1) throw new Error('INSERT 的 changes 不对: ' + JSON.stringify(b));\n\
           if (typeof b.last_insert_rowid !== 'number') throw new Error('INSERT 应当给出 rowid: ' + JSON.stringify(b));\n\
           const d = await host.sqlite_exec('CREATE TABLE IF NOT EXISTS t2 (id INTEGER PRIMARY KEY)');\n\
           if (d.changes !== 0) throw new Error('INSERT 之后的 DDL 报了陈旧的 changes: ' + JSON.stringify(d));\n\
           if (d.last_insert_rowid !== null) throw new Error('INSERT 之后的 DDL 报了陈旧的 rowid: ' + JSON.stringify(d));\n\
           const c = await host.sqlite_exec('UPDATE t SET v=?1 WHERE 1=0', ['y']);\n\
           if (c.changes !== 0) throw new Error('空 UPDATE 的 changes 不对: ' + JSON.stringify(c));\n\
           if (c.last_insert_rowid !== null) throw new Error('UPDATE 不该给 rowid: ' + JSON.stringify(c));\n\
         }});"
    ))
    .await;
    p.dispatch("h", &json!({}), 5_000).await.unwrap();
}

#[tokio::test]
async fn config_is_the_same_text_on_every_call() {
    let cfg = r#"{"greet":"hi","list":[1,2,3]}"#;
    let (p, _rx) = load_cfg(
        &format!(
            "{HANDLERS}await host.register_handler('h', async () => {{\n\
               const a = await host.config();\n\
               const b = await host.config();\n\
               if (a.greet !== 'hi') throw new Error('配置内容不对: ' + a.greet);\n\
               if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('两次 config() 不一致');\n\
               if (a.list.length !== 3) throw new Error('数组没解出来');\n\
             }});"
        ),
        cfg,
    )
    .await;
    p.expect("插件应当加载成功")
        .dispatch("h", &json!({}), 5_000)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_long_suspension_is_not_cut_by_a_fixed_slice() {
    // 基线 0.3.1 的 50ms 切片会在这里抛 InternalError: interrupted
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{ await host.sleep(1200); }});"
    ))
    .await;
    let t0 = std::time::Instant::now();
    p.dispatch("h", &json!({}), 10_000).await.unwrap();
    assert!(t0.elapsed() >= std::time::Duration::from_millis(1100), "挂起被提前打断了");
}

#[tokio::test]
async fn cpu_budget_kills_a_busy_loop_and_the_runtime_survives() {
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('spin', async () => {{ while (true) {{}} }});
         await host.register_handler('calm', async () => {{}});"
    ))
    .await;
    let err = p.dispatch("spin", &json!({}), 300).await.unwrap_err();
    assert!(err.contains("预算"), "应当报预算耗尽: {err}");
    // interrupt 抛的是 uncatchable 异常，但 runtime 必须还能用
    p.dispatch("calm", &json!({}), 5_000).await.unwrap();
}

#[tokio::test]
async fn stopping_one_plugin_does_not_touch_another() {
    let slow = Arc::new(
        ok(&format!(
            "{HANDLERS}await host.register_handler('h', async () => {{ await host.sleep(10_000); }});"
        ))
        .await,
    );
    let fast = Arc::new(
        ok(&format!(
            "{HANDLERS}await host.register_handler('h', async () => {{ await host.sleep(150); }});"
        ))
        .await,
    );

    let a = slow.clone();
    let running = tokio::spawn(async move { a.dispatch("h", &json!({}), 30_000).await });
    tokio::time::sleep(Duration::from_millis(200)).await;

    // 只停 A
    slow.invocation().stop();
    let a_out = running.await.unwrap();
    let a_err = a_out.err().unwrap_or_else(|| panic!("A 应当被停止，却成功了"));
    assert!(a_err.contains("停止"), "A 应当报被停止: {a_err}");

    // B 完全不受影响 —— 基线 R1 High 就是这里把 B 也打断了
    fast.dispatch("h", &json!({}), 5_000).await.expect("B 不该被 A 的停止波及");
}

#[tokio::test]
async fn stop_is_per_invocation_not_sticky() {
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{ await host.sleep(50); }});"
    ))
    .await;
    p.dispatch("h", &json!({}), 5_000).await.unwrap();
    p.invocation().stop();
    // 下一次派发要自己复位停止位，否则一次 stop 就把插件永久废掉
    p.dispatch("h", &json!({}), 5_000).await.expect("停止位应当按 invocation 复位");
}

#[tokio::test]
async fn a_rejected_handler_is_reported_with_its_stack() {
    let p = ok(&format!(
        "{HANDLERS}await host.register_handler('h', async () => {{ throw new Error('处理器炸了'); }});"
    ))
    .await;
    let err = p.dispatch("h", &json!({}), 5_000).await.unwrap_err();
    assert!(err.contains("处理器炸了"), "错误信息不可读: {err}");
}

#[tokio::test]
async fn an_unknown_handler_is_an_error_not_a_hang() {
    let p = ok(HANDLERS).await;
    let err = p.dispatch("没有这个", &json!({}), 5_000).await.unwrap_err();
    assert!(err.contains("没有这个 handler"), "应当报 handler 不存在: {err}");
}

/// 定时器闸门：`setInterval` 在加载期就该被拒（它会让 load 永不返回），
/// 超长 `setTimeout` 也拒（卸载会等它烧完）。短的 `setTimeout` 放行。
///
/// 这三条以前是「会卡住/会崩」的探针，现在是**必须立刻返回**的判据：
/// 加载期就报错，比事后崩溃好一百倍。
#[tokio::test]
async fn timers_are_gated_at_load() {
    // setInterval：直接拒
    let src = "import host from 'panel:host';\nsetInterval(() => {}, 1000);\nawait host.register_handler('go', async () => 1);";
    let t0 = std::time::Instant::now();
    let (p, _rx) = load(src).await;
    let err = p.err().expect("setInterval 应当被拒");
    assert!(err.contains("不能用 setInterval"), "拒绝理由要说清怎么办: {err}");
    assert!(
        t0.elapsed().as_millis() < 5000,
        "拒绝必须立刻发生，不能卡住（卡了 {}ms）",
        t0.elapsed().as_millis()
    );

    // 超长 setTimeout：拒，并说明上限
    let src = "import host from 'panel:host';\nsetTimeout(() => {}, 60000);\nawait host.register_handler('go', async () => 1);";
    let (p, _rx) = load(src).await;
    let err = p.err().expect("超长 setTimeout 应当被拒");
    assert!(err.contains("最多 5000"), "要说清上限: {err}");

    // 短 setTimeout：放行，而且真能回调
    let src = "import host from 'panel:host';\nawait host.register_handler('go', async () => { await new Promise(r => setTimeout(() => r(7), 10)); return 1; });";
    let p = ok(src).await;
    assert!(p.dispatch("go", &json!({}), 5_000).await.is_ok(), "短定时器应当正常跑");
}

/// 卸载清理：handler 用过定时器、甚至留了个没触发的，析构也必须是干净且快的。
///
/// 修之前这两个场景一个会等定时器烧完、一个会在 `JS_FreeRuntime` 里 assert abort。
/// 修法在 vendored `llrt_timers`：`Plugin::drop` 先 `forget_runtime` 把状态摘掉。
#[tokio::test]
async fn dropping_a_plugin_with_live_timers_is_clean() {
    // 场景 1：handler 里 await 一个 30ms 的 setTimeout（这条以前会 SIGABRT）
    let src = "import host from 'panel:host';\nawait host.register_handler('go', async () => { await new Promise(r => setTimeout(() => r(1), 30)); return 1; });";
    let p = ok(src).await;
    assert!(p.dispatch("go", &json!({}), 5_000).await.is_ok());
    drop(p);

    // 场景 2：handler 里留一个 3 秒没触发的定时器就退出（这条以前要等 3 秒）
    let src = "import host from 'panel:host';\nawait host.register_handler('go', async () => { setTimeout(() => {}, 1500); return 1; });";
    let p = ok(src).await;
    assert!(p.dispatch("go", &json!({}), 5_000).await.is_ok());
    let t0 = std::time::Instant::now();
    drop(p);
    let ms = t0.elapsed().as_millis();
    assert!(ms < 500, "卸载等了 {ms}ms —— 定时器状态没摘掉");
}

/// §7.2 可选参数的 arity：`WRAP` 里每个带可选参的 op 都写成**显式形参填满**再转调 raw。
///
/// 三种写法必须都能用：少传、显式 `undefined`、`null`。漏填一个形参的话，JS 侧少传一个
/// 参数就会被 LLRT 的 `Undefined<T>` 判成 arity 错误 —— 这是加新 op 时最容易踩的地方。
#[tokio::test]
async fn optional_args_accept_omitted_undefined_and_null() {
    let src = r#"
import host from 'panel:host';
await host.register_cron('a', '@every 1h');                 // 只给必填
await host.register_cron('b', '@every 1h', undefined);      // 显式 undefined
await host.register_cron('c', '@every 1h', null, null);     // null 当没给
await host.register_cron('d', '@every 1h', 1234, { params: { x: 1 }, lead_ms: 0 });
await host.register_handler('go', async () => 1);
"#;
    let (p, mut rx) = load(src).await;
    let _plugin = p.expect("三种写法都该能加载");

    let mut crons: Vec<(String, u64, bool)> = Vec::new();
    while let Ok(reg) = rx.try_recv() {
        if let Registration::Cron { name, budget_ms, params, .. } = reg {
            crons.push((name, budget_ms, params.is_some()));
        }
    }
    crons.sort();
    assert_eq!(crons.len(), 4, "四条注册都要到：{crons:?}");
    // 不给预算 = 调度器的默认预算（不是 0，也不是报错）
    let def = crate::scheduler::default_budget_ms();
    assert_eq!(crons[0], ("a".into(), def, false), "少传 = 默认预算: {crons:?}");
    assert_eq!(crons[1], ("b".into(), def, false), "显式 undefined = 默认预算: {crons:?}");
    assert_eq!(crons[2], ("c".into(), def, false), "null = 默认预算: {crons:?}");
    assert_eq!(crons[3], ("d".into(), 1234, true), "给了就照给: {crons:?}");
}


/// §7.4 预算用的是**不可捕获**的中断：插件用 try/catch 吞不掉。
///
/// 这条比 `cpu_budget_kills_a_busy_loop_and_the_runtime_survives` 更狠 —— 那个死循环没有
/// try/catch，可捕获的异常也能杀掉它。这里包一层 `for(;;) { try { 死循环 } catch {} }`：
/// 如果哪天中断变成可捕获的（比如误用了 OOM 那条路），异常会被吞掉、外层继续转，
/// 这条测试就会超时失败。
#[tokio::test]
async fn the_budget_interrupt_cannot_be_swallowed_by_try_catch() {
    let src = "import host from 'panel:host';\n\
await host.register_handler('sneaky', async () => {\n\
  for (;;) { try { while (true) {} } catch (e) { /* 想吞掉预算中断 */ } }\n\
});\n\
await host.register_handler('calm', async () => 1);\n";
    let p = ok(src).await;
    // 用外层 timeout 兜住：万一中断变成可捕获的，这个 dispatch 永远不会返回，
    // 让用例**红**，而不是把测试挂住。
    let err = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        p.dispatch("sneaky", &json!({}), 300),
    )
    .await
    .expect("死循环被吞掉了：预算中断变成了可捕获的")
    .unwrap_err();
    assert!(err.contains("预算"), "吞不掉，必须报预算耗尽: {err}");
    // runtime 还得能用
    p.dispatch("calm", &json!({}), 5_000).await.unwrap();
}

/// 裸名 `fetch`（globalThis 上）= 面板的实现，不是 LLRT 原生那个（直连 client、不经门）。
/// 判据两条：存在；打回环被 SSRF 门拒（LLRT 原生那个是能拿到 200 的，见 spike 判据 7）。
#[tokio::test]
async fn bare_fetch_on_globalthis_is_the_panel_fetch() {
    let (out, _rx) = load(
        "if (typeof fetch !== 'function') throw new Error('globalThis 上没有 fetch');\n\
         try { await fetch('http://127.0.0.1:9/nope'); throw new Error('绕过了出站门'); }\n\
         catch (e) {\n\
           const t = String(e);\n\
           if (!t.includes('SSRF')) throw new Error('错误不像出站门: ' + t);\n\
         }\n",
    )
    .await;
    match &out {
        Ok(_) => {}
        Err(e) => panic!("裸 fetch 应当存在且打回环要被门拒住: {e}"),
    }
}

// ── Web 版全局 fetch（标准 Response 契约）─────────────────────────────
//
// 打本机局域网 IP 的假服务器：SSRF 门放行局域网（禁的是回环/链路本地），
// 所以不用动 HOST_API_ALLOW_PRIVATE —— 门的行为本身就是被测的一部分。
// 选 IP 要避开 VPN 的 fake-IP 段（198.18.0.0/15 的 tun 会"接住"任何 TCP 连接
// 但永远到不了本机监听），所以候选→过滤→TCP 探针验证三步走。

use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn read_request_and_respond(sock: &mut tokio::net::TcpStream, body: &[u8], echo: bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let content_len: Option<usize> = loop {
        // 探针连接：对端一个字节都不写就关 —— 直接当探针处理
        match sock.read(&mut chunk).await {
            Ok(0) | Err(_) => break None,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
        let split = match buf.windows(4).position(|w| w == b"\r\n\r\n") {
            Some(p) => p,
            None => continue,
        };
        let head = String::from_utf8_lossy(&buf[..split]).to_string();
        let len = head
            .split("\r\n")
            .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
            .and_then(|l| l.split(':').nth(1))
            .and_then(|v| v.trim().parse::<usize>().ok());
        let got = buf.len() - split - 4;
        match len {
            Some(l) if got >= l => {
                if echo {
                    break Some(l);
                }
                break None;
            }
            Some(_) => continue,
            None => break None,
        }
    };
    let (resp_body, head) = if echo && content_len.is_some() {
        let split = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or(0);
        let echoed = &buf[split + 4..];
        (
            echoed.to_vec(),
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                echoed.len()
            ),
        )
    } else {
        (
            body.to_vec(),
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nX-Marker: panel\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            ),
        )
    };
    let _ = sock.write_all(head.as_bytes()).await;
    let _ = sock.write_all(&resp_body).await;
    let _ = sock.shutdown().await;
}

/// 起一个循环 accept 的假服务器：`echo=true` 回显请求体（测请求侧），
/// 否则回固定字节（测响应侧）。
async fn serve(body: &'static [u8], echo: bool) -> u16 {
    let listener = tokio::net::TcpListener::bind("0.0.0.0:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let body = body;
            tokio::spawn(async move {
                let _ = read_request_and_respond(&mut sock, body, echo).await;
            });
        }
    });
    port
}

/// 从候选目标的 UDP connect 里选一个**真能到达本机监听**的局域网 IP。
/// VPN 的 fake-IP 段（198.18.0.0/15）能"连上"但到不了，所以先过滤再 TCP 探针验证。
async fn pick_ip(port: u16) -> String {
    let candidates = [
        "192.168.3.1",
        "192.168.1.1",
        "192.168.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "223.5.5.5",
        "8.8.8.8",
    ];
    for t in candidates {
        let s = match std::net::UdpSocket::bind("0.0.0.0:0") {
            Ok(s) => s,
            Err(e) => { eprintln!("[pick_ip] bind 失败 {t}: {e}"); continue; }
        };
        if let Err(e) = s.connect((t, 9)) {
            eprintln!("[pick_ip] udp connect 失败 {t}: {e}");
            continue;
        }
        let ip = s.local_addr().unwrap().ip().to_string();
        eprintln!("[pick_ip] {t} → {ip}");
        if ip.starts_with("127.")
            || ip.starts_with("169.254.")
            || ip.starts_with("198.18.")
        {
            eprintln!("[pick_ip] {ip} 被过滤");
            continue;
        }
        // TCP 探针：连得上（服务器 accept 到）才算数
        match std::net::TcpStream::connect((&ip[..], port)) {
            Ok(_) => {
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                eprintln!("[pick_ip] {ip} 探针通过");
                return ip;
            }
            Err(e) => eprintln!("[pick_ip] {ip} TCP 探针失败: {e}"),
        }
    }
    panic!("找不到一个能到达本机监听的局域网地址（VPN fake-IP 环境？）—— 加一个候选或换测法");
}

#[tokio::test]
async fn web_fetch_returns_a_real_response_with_text_and_binary_bodies() {
    let text_payload: &'static [u8] = "café 中文 ok".as_bytes();
    let bin_payload: &'static [u8] = b"\x00\x01\xff\xfe-binary-\x80end";
    let p1 = serve(text_payload, false).await;
    let p2 = serve(bin_payload, false).await;
    let base = format!("http://{}", pick_ip(p1).await);
    let src = format!(
        "const base = '{base}';\n\
         const r1 = await fetch(base + ':{p1}/x');\n\
         if (!(r1 instanceof Response)) throw new Error('返回的要是 Response: ' + (r1 && r1.constructor && r1.constructor.name));\n\
         if (r1.status !== 200 || !r1.ok) throw new Error('status 不对: ' + r1.status);\n\
         if (r1.headers.get('x-marker') !== 'panel') throw new Error('headers.get 不对: ' + r1.headers.get('x-marker'));\n\
         const t = await r1.text();\n\
         if (t !== 'café 中文 ok') throw new Error('text 不对: ' + JSON.stringify(t));\n\
         const r2 = await fetch(base + ':{p2}/x');\n\
         const ab = await r2.arrayBuffer();\n\
         const u8 = new Uint8Array(ab);\n\
         const want = [0, 1, 255, 254, 45, 98, 105, 110, 97, 114, 121, 45, 128, 101, 110, 100];\n\
         if (u8.length !== want.length) throw new Error('二进制长度不对: ' + u8.length);\n\
         for (let i = 0; i < want.length; i++) if (u8[i] !== want[i]) throw new Error('二进制第 ' + i + ' 字节不对: ' + u8[i]);\n"
    );
    let (out, _rx) = load(&src).await;
    match &out {
        Ok(_) => {}
        Err(e) => panic!("web fetch 形状不对: {e}"),
    }
}

#[tokio::test]
async fn web_fetch_sends_string_and_binary_request_bodies() {
    let port = serve(b"probe-target", true).await;
    let base = format!("http://{}", pick_ip(port).await);
    let src = format!(
        "const url = '{base}:{p}/echo';\n\
         const r1 = await fetch(url, {{ method: 'POST', body: '中文-body' }});\n\
         if ((await r1.text()) !== '中文-body') throw new Error('字符串体回显不对: ' + (await r1.clone().text().catch(() => 'n/a')));\n\
         const sent = new Uint8Array([1, 2, 254, 255, 0, 128]);\n\
         const r2 = await fetch(url, {{ method: 'POST', body: sent }});\n\
         const back = new Uint8Array(await r2.arrayBuffer());\n\
         if (back.length !== sent.length) throw new Error('二进制体长度不对: ' + back.length);\n\
         for (let i = 0; i < sent.length; i++) if (back[i] !== sent[i]) throw new Error('二进制体第 ' + i + ' 字节不对');\n",
        base = base,
        p = port,
    );
    let (out, _rx) = load(&src).await;
    match &out {
        Ok(_) => {}
        Err(e) => panic!("请求体（字符串/二进制）没走通: {e}"),
    }
}

/// 目录式插件：`import './lib/x.js'` 要在插件自己的目录里解析，
/// 且 `..` 跑出插件目录必须被拒。
#[tokio::test]
async fn dir_plugin_can_import_its_own_files() {
    let root = std::env::temp_dir().join(format!("panel-engdir-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("lib/deep")).unwrap();
    std::fs::write(
        root.join("index.js"),
        format!(
            "{HANDLERS}import {{ greet }} from './lib/greet.js';\n\
             import {{ deep }} from './lib/deep';\n\
             import fs from 'node:fs';\n\
             import path from 'node:path';\n\
             const dir = await host.plugin_dir();\n\
             if (!dir) throw new Error('目录式插件应当拿到 plugin_dir');\n\
             const asset = fs.readFileSync(path.join(dir, 'asset.txt'), 'utf8').trim();\n\
             const dataDir = await host.plugin_data_dir();\n\
             if (!dataDir.endsWith('t')) throw new Error('plugin_data_dir 不对: ' + dataDir);\n\
             await host.register_handler('hi', async () => {{\n\
               const a = greet('世界');\n\
               if (asset !== '资源文件') throw new Error('读自己目录的资源失败: ' + asset);\n\
               if (a !== '你好，世界') throw new Error('greet 结果不对: ' + a);\n\
               if (deep !== '目录补 index.js') throw new Error('目录 import 结果不对: ' + deep);\n\
               return {{ ok: true }};\n\
             }});\n"
        ),
    )
    .unwrap();
    std::fs::write(root.join("lib/greet.js"), "export const greet = (w) => '你好，' + w;").unwrap();
    std::fs::write(root.join("lib/deep/index.js"), "export const deep = '目录补 index.js';").unwrap();
    // 非 JS 资源（模板/词表一类）：只能靠 host.plugin_dir() + fs 读
    std::fs::write(root.join("asset.txt"), "资源文件\n").unwrap();

    let src = std::fs::read_to_string(root.join("index.js")).unwrap();
    global_inits();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());
    let (reg, _rx) = mpsc::unbounded_channel();
    let handle = HostHandle {
        plugin: "t".into(),
        inv: Arc::new(Invocation::default()),
        log,
        db,
        reg,
        config: crate::config_store::ConfigStore::new(&json!({})),        sched: None,        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: root.clone(),
        plugin_root: Some(root.clone()),
    };
    let p = Plugin::load_in_dir(&src, Some(root.clone()), handle)
        .await
        .expect("目录式插件应当加载成功（相对 import 走 PluginResolver/PluginLoader）");
    // handler 里自己断言（dispatch 不回值）：通过 = 两个 import 的结果都对
    p.dispatch("hi", &json!({}), 5_000)
        .await
        .expect("handler 应当能跑，且 import 进来的值都对");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn dir_plugin_may_import_above_its_dir_like_node() {
    // 与 Node 对齐：`import '../outside.js'` 是合法的（文件存在就行）。
    // 之前这里拦着是错的 —— `node:fs` 本来就能读整台机器，import 设围栏是自欺欺人。
    let root = std::env::temp_dir().join(format!("panel-engesc-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("p")).unwrap();
    std::fs::write(root.join("outside.js"), "export const x = '上级目录里的模块';").unwrap();
    let src = format!(
        "{HANDLERS}import {{ x }} from '../outside.js';\n\
         await host.register_handler('hi', async () => {{\n\
           if (x !== '上级目录里的模块') throw new Error('上级 import 结果不对: ' + x);\n\
           return {{ ok: true }};\n\
         }});\n"
    );
    global_inits();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());
    let (reg, _rx) = mpsc::unbounded_channel();
    let handle = HostHandle {
        plugin: "t".into(),
        inv: Arc::new(Invocation::default()),
        log,
        db,
        reg,
        config: crate::config_store::ConfigStore::new(&json!({})),        sched: None,        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: root.clone(),
        plugin_root: Some(root.join("p")),
    };
    let p = Plugin::load_in_dir(&src, Some(root.join("p")), handle)
        .await
        .expect("上级目录的 import 应当成功（Node 语义）");
    p.dispatch("hi", &json!({}), 5_000)
        .await
        .expect("handler 应当能跑，且拿到上级目录模块的值");
    let _ = std::fs::remove_dir_all(&root);
}

// 收拢形状 / 一包多插件下，入口文件在属地目录的**子目录**里。
// base 必须指到那个文件，否则 `import '../lib.js'` 会从属地表层算 —— 实测（2026-11-25）
// mcloud-daily 在 mcloud/mcloud-daily/index.js，`import '../lib.js'` 解析成
// mcloud/mcloud/lib.js（不存在）而加载失败，错误是 `from 'eval_script'`。
#[tokio::test]
async fn collapsed_pack_entry_base_points_at_the_entry_file() {
    let root = std::env::temp_dir().join(format!("panel-collapsed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    // mcloud/ 是属地；mcloud-daily/ 是里面的子插件
    std::fs::create_dir_all(root.join("mcloud/mcloud-daily")).unwrap();
    std::fs::write(root.join("mcloud/lib.js"), "export const lib = '属地共享模块';").unwrap();
    let src = format!("{HANDLERS}import {{ lib }} from '../lib.js';\n\
         await host.register_handler('hi', async () => ({{ lib }}));\n");
    global_inits();
    let db = Db::open(std::path::Path::new(":memory:")).unwrap();
    let log = LogHub::new(db.clone());
    let (reg, _rx) = mpsc::unbounded_channel();
    let handle = HostHandle {
        plugin: "mcloud-daily".into(),
        inv: Arc::new(Invocation::default()),
        log,
        db,
        reg,
        config: crate::config_store::ConfigStore::new(&json!({})),        sched: None,        jobs: None,
        loading: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
        loading_logged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir: root.clone(),
        plugin_root: Some(root.join("mcloud/mcloud-daily")),
    };
    let entry_root = root.join("mcloud/mcloud-daily");
    let p = Plugin::load_in_dir(&src, Some(entry_root), handle)
        .await
        .expect("入口在子目录的插件应能加载（base 指到入口文件）");
    let out = p
        .call_json("hi", &json!({}), 5_000)
        .await
        .expect("handler 应能跑且返回值")
        .expect("handler 应有返回值");
    assert_eq!(out["lib"], "属地共享模块", "相对 import 拿到的应是属地里的模块");
    let _ = std::fs::remove_dir_all(&root);
}
