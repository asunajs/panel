# panel-llrt

Rust（axum + SQLite）写的插件面板：插件与外部脚本都以独立 Node / Bun 子进程运行，
面板管文件、调度、日志、通知与界面，不再内嵌 JS 运行时（LLRT 已下线）。
**这是重写，不是重构**：基线是原 QuickJS 那一支（`rust-plugin-panel` 的 `b252bd0`），
旧的有问题的东西直接抛弃：**不为上一代插件契约留适配层**。
（注意范围：这条只管「迁就一个已经不用了的旧接口」。防挂死的超时、失败回退、
可观测性日志这些**兜底**不在此列 —— 判据见 [AGENTS.md](../AGENTS.md) 工程纪律第 5 条。）

## 怎么把面板和插件分开（谁来写哪一层）

**插件契约**在 [plugin-contract.md](plugin-contract.md)：两个仓库、两条部署路径、
十条铁律、面向 0.4 不保留 0.3 兼容。面板与各插件项目都按这一页做，
机器能查的部分由 `scripts/check-plugin-boundary.sh§ 守着。

## 当前状态

**Stage 0（spike 退风险）六条判据全部通过**，读数见 [engine.md](engine.md)。
**Stage 1（最小垂直切片）已实现并验证**：`src/` 是产品代码，`spike/` 是探针；
端到端读数（构建/测试、九个 op、fetch 限额、SSRF 单通道、20 分钟长任务 p99、熔断/SSE/热重载）
见 [engine.md](engine.md) 与 [host-api.md](host-api.md)。
控制台（WebUI）在 2026-11-11 晚**整体重写**：侧栏 + 仪表盘指标 + 五视图 + 浅/深两套主题
（主色粉），设计约束与读数见 [ui.md](ui.md)。

**2026-11-12：面板开始「自己管自己」** —— 插件源码可以在界面里读/写/新建/删除
（保存 = 写盘 → 重载，失败自动回滚），配置可以在设置页直接改并**热生效**（不用重启），
设置页拆成常规 / 配置 / 安全 / 数据四个 tabs。
**同一天还补了两块**：脚本（2026-11-14 起是**第三方程序**：sh/node/bun/python3/二进制/自定义命令，面板只保管+定时+收输出，见 [scripts.md](user/scripts.md)）
和开机自启动（`panel service print|install|uninstall|status`）。
插件也能带自己的界面了：`plugins/<name>.webui/` + `/plugins/<name>/api/<handler>`，
契约见 [plugins.md](plugins.md)。
任务失败、熔断和插件主动喊话都会进顶栏铃铛，配 `PANEL_NOTIFY_WEBHOOK` 还能推到外部。
备份/恢复（`GET/POST /api/backup`）也在设置页数据 tab 里。
最后做了一次「浅色/暗色 × 宽屏/窄屏」的界面一致性核查。

**平台面**：Linux（静态 musl，aarch64 / x86_64）与 Windows（`.exe`）有发布档；macOS 本地构建
（面板内可用「用本地构建更新」）。Windows 的桌面细节仍以 [windows.md](windows.md) 的验收表为准。

**与旧面板的功能对照见 [plugins.md](plugins.md)**：核心六项（插件增删改查、脚本增删改查、
插件 webui、配置 ui 化、设置 tabs、自启动）全部落地，**0.3.x → 这一版的迁移也已经在日常实例上跑完**
（迁移代码 `src/migrate.rs` 留着给别的实例用，见 [user/migrate.md](user/migrate.md)），另外补了备份/恢复和通知；
市场那一项没有内置：面板只提供一条通用能力（`POST /api/plugins/install` +
`panel plugin install`），货架 / 商店这类应用由外部插件自己实现（私有，不在本仓文档范围）；
在线更新做的是**检查 + 下载**（知道有新版本、把资产拿到手），**自动替换自己**仍然不做。

## 从零构建

```bash
cargo build && cargo test
```

**离线可构建**：仓库里带了 `vendor/llrt/bundle/js`（168K）。它是 LLRT 的 JS 侧字节码源，
由 `tools/bundle/build.mjs` 生成、上游不跟踪 —— 但本仓库**刻意入库**，因为本机 github.com
直连不通（见 [engine.md §1.2](engine.md)），构建必须完全离线。

要重新生成（改了 LLRT 的 js 源，或重新 vendor 上游时）：

```bash
cd tools/bundle && npm install && cd ../..   # node_modules 不入库
node tools/bundle/build.mjs                   # 重写 vendor/llrt/bundle/js
```

⚠ `vendor/` 里有**一处本仓库补丁**（`llrt_process` 的环境变量初始化，见
[api.md §7](api.md)）。重新 vendor 上游时必须重打：`grep -rn 'PANEL PATCH' vendor/`。

## 代码地图

### 宿主（`src/`）

| 文件 | 干什么 |
|---|---|
| `main.rs` | 启动、参数、加载全部插件、按需加载的判定（`should_start_unloaded`） |
| `web.rs` | 全部 HTTP：路由、鉴权中间件、插件 WebUI 反代、错误页（最长的文件） |
| `scheduler.rs` | 单线程 actor：注册、派发、熔断、按需加载/唤醒/空闲卸载、任务表真源 |
| `engine.rs` | LLRT 运行时封装：一次 invocation 一个 `AsyncRuntime`、CPU 预算、panic 转 `Err` |
| `hostapi.rs` | 插件能 `import 'panel:host'` 到什么（全 async，清单见 [host-api.md](host-api.md)） |
| `notify.rs` | 通知：渠道（13 种）+ 推送路线 + 发件箱退避 |
| `db.rs` | SQLite actor（`Db::call`）：表结构、迁移、常用查询 |
| `scripts.rs` | 脚本 = 第三方程序子进程（不进 JS 引擎），预算/回收 |
| `migrate.rs` | 从 0.3.x（QuickJS）面板搬插件状态。本机已迁移完，代码留给还没搬的实例 |
| 其余 | `auth` / `backup` / `install` / `upload` / `pluginfs` / `manifest` / `plan` / `cron` / `log` / `retention` / `outbound` / `ssrf` / `sync_bridge` / `alerts` / `disk` / `update` / `platform` … |

### WebUI（`web/`）

页面加载压缩产物 `panel.min.js` / `panel.min.css`（rolldown 打 JS + lightningcss 压 CSS，构建在
`tools/web`）；源文件 `index.html` + `app.css` + `app.js`（视图渲染与轮询）+ `ui.js`（控件）+
`schedule.ts`（排程表单，纯函数、可脱离浏览器测）+ `highlight.ts`（极简高亮）+
`ui-kit.*`（插件作者样板页）。

**`.ts` 与 `.js` 并存是刻意的**（第 226 轮起逐步迁移，见 [ui.md](ui.md)「前端 TypeScript」）：
`schedule.ts` / `highlight.ts` 是源，`schedule.js` / `highlight.js` 是构建产物（浏览器不擦类型，
`src/web.rs` 用 `include_str!` 服务它们），别手改产物。

## 门禁（`scripts/`）

`gate.sh` 一把跑完（`fast` 只跑不起面板的 16 条：`cargo test`、`cargo test --features llrt`、
`cargo clippy`、`check-docs.sh`、`check-pitfalls.sh`、`check-unsafe-budget.sh`、
`check-css-tokens.py`、`check-plugin-style.mjs`、`check-phone-leak.mjs`、`check-ui-pack`、
`check-plugin-shared.mjs`、`check-plugin-compat.mjs`、`check-plugin-host-exports.mjs`、
`check-web-build.sh`、`check-ts.sh`、`schedule-check.mjs`）；完整模式另起面板跑
`ui-kit-check.mjs`、`ui-check.mjs` 与 `check-wake` / `check-catchup` / `check-cron-owner` /
`check-task-delete` / `check-token-change` / `check-plugin-boundary` /
`check-single-instance` / `check-child-run` 端到端。
提交前至少：cargo test + ui-check + check-docs + check-pitfalls。

## 本机实例与发版

- `8787`：开发实例，无令牌只绑回环。`cargo build --release` 后可 `panel --replace` 热替换（PID 不变）。
- `3030`：日常实例（`~/panel-3030`），部署用 `bash scripts/deploy-daily.sh`，起来后看 `/readyz`。
  日志在库里的 `logs` 表（界面「日志」页），别去 grep 文件。
- **发版前先跑 `bash scripts/pre-release.sh`**：查版本号三处一致、货架对得上、工作区干净。
  发版是**三条线** —— 面板 tag、插件 tag、货架 `catalog.json`，前两条不会自动带动第三条
  （已发生过两次「发版漏更新货架」）。
- **更新日志分两份**：`CHANGELOG.md` 简版（一版一节、每条一行，只写用户能感知的变化，
  它就是 Release 说明的来源）；[changelog-full.md](changelog-full.md) 完整版留档
  （为什么这么改、踩了什么坑、哪条门禁盯着）。守卫条数/行号/内部重构不进简版。
- 发版步骤：① 改 `Cargo.toml` 版本 ② 两份更新日志各加一段 ③ 把读数记进对应文档
  ④ 提交 `release: <版本>（一句话）` ⑤ 确认后打 tag 并推（CI 出资产、发 Release）。
- 读数会漂：文档不写死单测条数/文件行数，以命令实际输出为准。

## 文档索引

> **两区**：`user/` 是给**装面板、用面板的人**看的（装、配、排障，按步骤能照抄）；
> 根目录这一区是给**开发者和 agent** 看的（契约、判据、踩坑记录——承载「为什么这么写」）。
> 从 README（用户入口）进来的，优先读 user/ 区。

### 面向用户（docs/user/）

| 文档 | 内容 |
|---|---|
| [user/scripts.md](user/scripts.md) | 脚本 = 第三方程序：运行时表（sh/node/bun/python3/bin/自定义命令）、任务名、护栏 |
| [user/migrate.md](user/migrate.md) | 从 0.3.x 面板迁移：矩阵、任务平滑接管、步骤与坑 |
| [user/nginx.md](user/nginx.md) | nginx 反向代理教程：SSE / 上传体积 / 限流语义，certbot 上 HTTPS |
| [user/caddy.md](user/caddy.md) | Caddy 反代教程：三行配置自动 HTTPS，大陆备案场景的两条绕法 |
| [user/notify.md](user/notify.md) | 通知渠道与推送：13 种渠道、两层模型、配置形状 |
| [user/ops.md](user/ops.md) | 运维手册：配置、备份恢复、保留策略、日志流水线、故障排查 |
| [user/daily.md](user/daily.md) | 3030 日常实例：安装、升级、口令重置 |
| [user/troubleshooting.md](user/troubleshooting.md) | 排障：插件请求超时 / 连不上（含「代理变量对面板无效」的实测） |
| [user/docker.md](user/docker.md) | Docker 部署：镜像只装 Release 产物、不重编 Rust；一个 ./data 带走全部状态 |

### 开发者与 agent（docs/ 根）

| 文档 | 内容 |
|---|---|
| [../AGENTS.md](../AGENTS.md) | 会话协作规范：工程纪律、环境与 git、手机号泄露边界与占位规范 |
| [plugin-contract.md](plugin-contract.md) | 插件契约：两个仓库、两条部署路径、十条铁律（唯一口径） |
| [host-api.md](host-api.md) | host API：能力、限额、SSRF 门、日志脱敏 |
| [plugins.md](plugins.md) | 插件生命周期、自带界面、上传规则、与旧面板的对照 |
| [api.md](api.md) | HTTP API：请求体/查询参数（多余或写错一律 400）、鉴权与会话 |
| [engine.md](engine.md) | 引擎历史：LLRT 下线前的嵌入形态、隔离模型、两条预算、定时器坑 |
| [scheduler.md](scheduler.md) | 调度：任务状态、熔断、时钟回拨、休眠补跑 |
| [ui.md](ui.md) | 界面与界面门禁（scripts/ui-check.mjs / ui-e2e.mjs） |
| [windows.md](windows.md) | Windows：现状、缺口、分步计划、验收表 |
| [pitfalls.md](pitfalls.md) | 踩过的坑（每条带复现方式或守卫位置） |
| [gaps.md](gaps.md) | 0.3 → 0.4 重写的差距表（做完 / 没做 / 决定不做） |
| [mcloud-migration.md](mcloud-migration.md) | mcloud 插件迁移记录 |
| [mgmusic-migration.md](mgmusic-migration.md) | 咪咕音乐迁移记录（0.3.x QuickJS → 0.4.x LLRT） |
| [schedule.md](schedule.md) | 任务调度配置：JSON 真源与五条口径 |

## 三态约定

所有文档里的结论分三态，**不混写**：

- **已定** —— 已确认，或有一手实测读数（附命令与出处行号）
- **建议** —— agent 侧的设计倾向，未拍板
- **❓** —— 没测过。必须同时写出「怎么测」，不许写成断言

## 目录

```
vendor/llrt/     LLRT v0.10.0-beta 源码（vendored，理由见 engine.md 判据 1）
tools/bundle/    生成 vendor/llrt/bundle/js 的最小 esbuild 脚本
tools/parity/    跨运行时对拍：一份源两边跑（LLRT vs 真 Node）
spike/           Stage 0 探针（不是产品代码）
docs/            上表
```