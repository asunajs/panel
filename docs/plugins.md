# 插件：生命周期、自带界面、上传、和旧面板的差异

> 仓库分工与硬规则在 [plugin-contract.md](plugin-contract.md)：面板项目开发面板、
> 插件项目开发插件、部署到实例目录；面板仓 `plugins/` 不放插件产物。
> 这一页讲「插件在面板里的行为」，那一页讲「谁能写哪里」。

## 产物形状：一个插件一个目录

推荐形状 —— **删插件 = 删一个目录**：

```
plugins/
├── mgmusic/                  ← 一个插件一个目录
│   ├── mgmusic.js                主文件（也认 index.js）
│   ├── mgmusic.panel.json        清单
│   └── mgmusic.webui/            界面（可选）
└── mcloud/                   ← 一包多插件也放得下
    ├── mcloud/mcloud.panel.json 等 4 个清单
    ├── mcloud/index.js  mcloud-daily/index.js …
    └── mcloud.webui/
```

老形状（`mgmusic.js` + `mgmusic.panel.json` + `mgmusic.webui/` 三个顶层散件）**照样能跑** ——
发现顺序是 `<name>.js` → `<name>/index.js` → `<name>/<name>.js`，清单和界面也两级查找。
迁移是可选的，新装/迁移之后才变成收拢形状。

**相对 import 的根**：目录式插件是「入口文件所在目录」。所以
`mgmusic/mgmusic.js` 里 `import './lib/x.js'` 指 `mgmusic/lib/x.js`；
一包多插件里 `mcloud/mcloud-daily/index.js` 的 `import '../lib.js'` 指 `mcloud/lib.js` ——
与老形状 `mcloud-daily/index.js` 的语义完全一致，插件源码不用改。

## 多文件插件：`<name>/index.js`

从一个 `<name>.js` 升级成「可以拆文件」的插件，**形态是加法，不是替换**：

```
plugins/
  single.js                 ← 单文件插件（老形态，行为完全不变）
  single.panel.json         ← 清单仍放在插件旁边
  multi/                    ← 目录式插件
    index.js                ←   入口（面板按它发现插件）
    lib/greet.js            ←   想怎么拆都行
    lib/deep/index.js       ←   目录补 index.js
  multi.panel.json          ← 清单同样放在插件旁边（不在目录里）
  multi.webui/index.html    ← 界面目录照旧并列
```

发现规则：**先看 `<name>.js`，没有才看 `<name>/index.js`**（两个都有时以单文件为准，
日志里不会报错 —— 这是升级期的安全垫）。名字仍然是 `^[a-z0-9][a-z0-9_-]*$`。

### host 从哪来

面板把 host 实现写成一个文件放在**插件自己目录里**：`panel-host.mjs`（每次声明/运行前按面板版本
校验，旧的就重写）。所以插件写相对路径 import，任何 ESM 运行时都能跑 —— node、bun 都一样
（内嵌 llrt 已于 2026-12-07 下线），不需要任何 loader 或模块解析钩子。

```js
// 目录式插件：plugins/<name>/<name>.js → 同目录
import host from './panel-host.mjs';
// 嵌套文件（plugins/<name>/lib/entry.js）→ 按层级往上
import host from '../../panel-host.mjs';
```

单文件插件（`plugins/x.js`）的 `panel-host.mjs` 在 `plugins/` 根上，也是 `'./panel-host.mjs'`。
这个文件**不用提交**（`.gitignore` 里有），也别手改 —— 下次运行会被覆盖。

### 能 import 什么

| 写法 | 结果 |
|---|---|
| `import host from './panel-host.mjs'` | ✅ 全部 host API（面板投放的同目录文件） |
| `import host from 'panel:host'` | ⚠️ 只有 llrt 运行时认（内置模块表）；node/bun 下会报 `Cannot find package` |
| `import fs from 'node:fs'` / `node:path` / `node:crypto` … | ✅ LLRT 内置模块，静态与 `await import()` 都行 |
| `import { x } from './lib/x.js'` | ✅ **相对路径以插件目录为根**（现在支持） |
| `import { d } from './lib/deep'` | ✅ 没写扩展名补 `.js` / `.mjs`；指向目录补 `index.js` |
| `import x from '../outside.js'` | ✅ 跑出插件目录也行（**与 Node 一致**）；只有文件不存在才报「import 的文件不存在」 |
| `require('./x.cjs')` | ⚠️ CJS 兼容层在，但它按**面板进程 cwd** 解析，指不到插件目录 —— 多文件请用 ESM `import` |
| `import 'node:https' / net / dgram / child_process` | ✅ **这就是正道**（0.10.10 起 host 的网络 op 已删：插件用自己的 node 栈发请求 —— 见 [host-api.md §0](host-api.md)）。插件是可信代码，node 内建本来就在 |

实现：`src/engine.rs` 的 `PluginResolver` / `PluginLoader`（配对：一个解析名字、一个读文件；
rquickjs 只给了 `FileResolver` 却**没有配读文件的 loader**，所以以前相对 import 必然失败），
路径归一化在 `src/pluginfs.rs::resolve_module`。

**这里没有围栏**：相对 import 就是「相对引用它的那个文件」，`../` 指到哪都行，绝对路径也认。
理由和用户点出的一致 —— `node:fs` 本来就能读整台机器（见下节），再给 import 上一把
「只能读插件自己的文件」的锁既拦不住谁，又让面板和 Node/LLRT 的语义分叉。文件不存在才是错误。

### 读自己的资源（`fs` 与两个路径 API）

`node:fs` 是 LLRT 内置模块，**没有任何沙箱**：能读写面板进程有权限的任意路径
（实测 `readFileSync('/etc/hosts')`、读面板自己的源码、写 `/tmp` 都行）。
代价是「装插件 = 把文件权限交给它」，所以只装能看懂的插件。

但 `fs` 的相对路径是按**面板进程 cwd** 解析的（不是插件目录），所以要读插件自己目录里的
非 JS 资源（模板、词表、证书）得用绝对路径 —— 面板给两个：

```js
import host from './panel-host.mjs';
import fs from 'node:fs';
import path from 'node:path';

const dir = await host.plugin_dir();       // 目录式插件：/…/plugins/<name>；单文件插件：null
const data = await host.plugin_data_dir(); // /…/data/plugin-data/<name>（配置就在里面）
const tpl = fs.readFileSync(path.join(dir, 'tpl.txt'), 'utf8');
```

`fs` 是精简版（15 个导出）：有 `readFileSync/writeFileSync/readdirSync/statSync/lstatSync/
mkdirSync/renameSync/rmSync/rmdirSync/chmodSync/accessSync/mkdtempSync/symlinkSync/constants/
promises`；**没有 `existsSync`**（`typeof fs.existsSync === 'undefined'`），也没有
`copyFileSync`/`createReadStream`/`realpath`。判断存在用 `accessSync` 或 `statSync` 包 try。

### 一条命令就能验

```bash
mkdir -p /tmp/pf/lib && cd /tmp/pf
printf "import { g } from './lib/g.js';\nimport host from './panel-host.mjs';\nawait host.info(g);\n" > index.js
printf "export const g = '多文件 OK';\n" > lib/g.js
# 丢进实例的 plugins/<name>/ 再启动：日志里会出现「多文件 OK」
```

### 各条路怎么处理它（都有测试钉着）

| 动作 | 目录式插件的行为 |
|---|---|
| 列表 `/api/plugins/files` | 一条记录，`multi: true`、`entry: "<name>/index.js"`、`bytes` 是**整个目录** |
| 读/存源码 | 读写入口 `index.js`；**其它文件目前不能在界面里改**（用编辑器 / 上传 / 部署脚本） |
| 扫描 / 热加载指纹 | 指纹算整个目录（改 `lib/x.js` 也会被认成「改过」） |
| 删除 | 整个目录进回收站 `trash/<name>-<时间戳>.plugin`，界面目录另存 |
| 备份 / 恢复 | 备份里带 `multi: true` + `files: [{path, source\|base64}]`；恢复时清空目录再原样铺回 |
| 上传 / 安装 | `.zip` 包外层目录是插件名（`demo/index.js` + `demo/lib/…`）→ 保留外层目录落成 `plugins/demo/`；外层名不合规直接拒 |

为什么不做「一个插件散着写多个 `<name>.part1.js`」：发现规则会歧义（谁属于谁），
备份/删除/指纹也得各自重新定义一遍；一个插件一个目录，边界最清楚。

## 信任模型：插件是可信代码（写给要装插件的人）

面板里有两种外部程序：**插件**是定制外部程序（host-api + WebUI + 任务注册），**脚本**是
通用外部程序（文件 + cron + 输出）。两者都是面板起的子进程，区别在契约，不在运行时。

**插件是可信代码**，跟面板自己一个待遇：跑在面板起的独立子进程里（node/bun），host-api
给它完整的 db / 网络 / 文件能力，能读 `data/` 下的全部内容（含 `panel.db`、别的插件的凭据）、
能读 `process.env`、能结束自己的进程。面板**不给插件加围栏** ——
理由和 [gaps.md](gaps.md) 的 N1 一样：应用层沙箱对「有完整进程权限的可信代码」挡不住任何真实风险，
只会挡住正常用法（先例：2026-11-18 试过把 `process.env` 改白名单，当场把 mgmusic 的
`MGMUSIC_MCLOUD_STORE` 覆盖开关挡掉了；这类收紧已回退）。

所以装插件这件事本身是**一次信任决定**：装了它，它就能读面板的全部数据（包括别的插件存在
`state` 表里的账号凭据）、能影响面板进程本身。只装能读懂、来源明确的插件。

| 谁 | 谁负责 |
|---|---|
| **插件** | 可信代码。故障由插件作者处理，面板只保留自己的错误边界 |
| **第三方脚本** | 使用者负责：脚本是普通子进程，运行者的权限就是它的权限（[user/scripts.md](user/scripts.md)） |
| **面板** | 只守自己的边界：单令牌鉴权（令牌只走 header）、`/api/*` 一条不漏、`/api/setup` 的 Host 闸（挡 rebinding）、转发给插件的请求头里不带面板自己的会话票、上传/保存的临时文件不跟随软链。这些见 [api.md](api.md) 与 0.6.3 的 CHANGELOG |

插件界面与面板**同源**（`/plugins/<名字>/`）是这条模型的一部分：可信插件的界面当然能用面板的会话。
想隔离就别指望面板内的隔离 —— 把**整个面板**跑进容器，插件与脚本一起被关住。

## 插件的一生：加载 / 重载 / 停用 / 删除

一个插件在面板里有五种「不在跑」的方式，各自保住什么、丢掉什么不一样。这张表是唯一口径。

| 动作 | 入口 | 文件 | 内存 | `tasks` 行 | `runs` 历史 |
|---|---|---|---|---|---|
| 重载 | `POST /api/plugins/{n}/reload` | 不动 | 换一份新加载 | **留**（用户状态恢复） | 留 |
| 停用 | 插件卡「停止」/ `POST .../stop` | 不动 | 停调用、不进 `plugins` | 留 | 留 |
| 禁用 | `POST .../disable` | 不动 | 不加载（记在库里） | 留 | 留 |
| 卸载 | `POST .../unload` | 不动 | 移出 `plugins` | **留** | 留 |
| 删除 | `DELETE /api/plugins/{n}` | 移到 `data/trash/<n>-<ts>.js` | 移出 | **删** | **留** |

「留」和「删」的分界线：`tasks` 是**配置**（暂停、摘要、blockers、调度覆盖、提前量），
`runs` 是**历史**。重载/卸载保留配置是必须的（否则点一次重载就把设置清了）；
删除意味着「不再需要这个插件」，配置跟着走；但历史是既成事实，删插件不该把「它上次为什么失败」也删掉。

### 实测：删除 → 从 trash 找回（2026-11-12，临时面板 8797）

```text
删之前    runs 2 条（p1/t），任务暂停中
DELETE    200  {"moved_to":".../data/trash/p1-1794476877097.js","name":"p1","ok":true}
          插件目录空、trash 里 p1-<ts>.js
          /api/state：插件 []、任务 []
          tasks 表里 p1 的行 0（配置删了）
          runs 里 p1 的 2 条还在；/api/runs?plugin=p1 → 2 条
          /api/runs/plugins → ['p1']（历史下拉里还选得到这个「已经不存在的插件」）

找回      把 trash 里的文件 cp 回 plugins/p1.js，重启
          插件加载回来了，任务 t 回来了 —— 但 enabled=true（**暂停状态没了**，它原本在 tasks 行里）
          历史仍是 2 条
```

所以「删了又找回」是**恢复代码 + 任务结构，不恢复任务设置**。界面的删除确认里写着
「它注册的任务一起消失」，就是这个意思。要连设置一起保住，别用删除，用「停止」或「卸载」。

### 删除是幂等的

再删一次已不存在的插件仍然 `200`（`web_tests.rs::plugin_delete_moves_the_file_into_trash` 断言）——
别让界面卡在「删除失败」。

### 守卫

- `plugin_delete_moves_the_file_into_trash`：文件进 trash、命名带时间戳、重复删 200
- `deleting_a_plugin_keeps_its_run_history`：历史行还在、历史下拉里有它、任务表里没有它

## 插件 WebUI

插件可以带自己的界面。**不做模板、不做组件库**：插件想怎么画就怎么画，
宿主只负责把文件送出去、把请求转进来。

### 0. 三种做法，先挑一个

| 做法 | 需要写 | 适合 | 边界 |
|---|---|---|---|
| **声明式**（推荐先试） | 只写 `panel.json` 的 `nav` / `config.fields` / `config.actions` / `views` + 几个 handler | 配置表单、登录（含验证码/扫码多步）、看几张表格/列表 | 只读展示；不能编辑单元格、不能自定义布局 |
| **静态目录** | `<name>.webui/` 里的 html/css/js，`api/<handler>` 走约定 | 固定版式的小页面 | 仍需自己写前端 |
| **动态路由** | `register_web()` + 一个 `__route` handler | 要完全掌控路由/响应头/流 | 自由度最高、成本最高 |

声明式的完整契约在 [plugin-contract.md](plugin-contract.md) §9，活样例是
`plugins/preview-demo.{js,panel.json}`（没有 `.webui/` 也能有一整页）。

两条界面规则（用户两次截图）：

- **停用的插件不在侧栏留入口**。它每个接口都回 409「已停用，不会自动加载」——
  点进去必然报错，所以入口直接藏起来；要启用去插件页的卡片（那里有「已禁用」徽标和「启用」按钮）。
- **声明式插件不标「缺界面」**。判据看**磁盘清单**（`views` / `config.actions`），
  不看「加载了没有」—— 0.10.0 起面板不加载插件（运行与界面都是子进程），拿运行期状态判断必然误报
  （`/api/plugins/files` 的 `declared_ui` 就是给这件事用的）。

### 1. 放哪

```
plugins/
  hello.js              # 插件代码（已有）
  webui-demo.js         # 插件代码
  webui-demo.webui/     # 这个插件的界面（目录名 = <插件名>.webui）
    index.html          # 必需：/plugins/webui-demo/ 返回它
    style.css
    app.js
```

目录名是 `<插件名>.webui`，和 `<插件名>.js` 并排。这样插件删了界面跟着删，
也不会和「插件名」抢命名空间（插件名里不允许出现两个连续的点，见 `safe_name`）。

### 2. 路由（已定）

| 路由 | 行为 |
|---|---|
| `GET /plugins/<name>/` | 读 `index.html`；没有就是 404 |
| `GET /plugins/<name>/<rel>` | 静态文件；MIME 按扩展名（html/js/css/json/svg/png/webp/ico/woff2/wasm/txt），`cache-control: no-store`，`nosniff` |
| `POST /plugins/<name>/api/<handler>` | 交给插件注册的 handler，返回它的**返回值** |

路径安全：只允许普通路径段。`..`、绝对路径、盘符一律 400 —— 界面的路径来自 URL，
不能拿它直接拼文件名。

### 3. 动态请求长什么样

插件侧：

```js
import host from './panel-host.mjs';

await host.register_handler('hello', async (req) => {
  // req = { body, query, path, handler }
  const who = (req.body && req.body.who) || "世界";
  return { msg: '你好，' + who };
});
```

浏览器侧：

```js
const r = await fetch('./api/hello', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ who: 'WebUI' }),
});
const { ok, value } = await r.json();   // value 就是 handler 的返回值
```

请求体（JSON）进 `evt.body`，query 字符串进 `evt.query`。handler 抛异常 → 502 + 纯文本错误
（错误来自引擎，可能带栈，所以不包装成 JSON 骗人）。

### 4. 为什么复用 handler 机制

插件已经在用 `register_handler` 给 cron 派发用了，WebUI 的请求就是**另一种触发**。
`Plugin::call_json` 和 `Plugin::dispatch` 是同一条代码路径，只多把返回值带出来 ——
预算死线、中断、`catch_engine_panic` 边界、日志归属全都直接继承，不需要第二套机制。

代价是 WebUI 请求和 cron 任务**共用同一个 busy 锁**：插件有任务在跑时，界面请求会拿到
502「正忙」。这是对的 —— 一个 Context 不能并发派发（`__result` 是全局的）。

### 5. 鉴权与嵌入（已定）

- `/plugins/*` 和面板其它路由**同一个令牌门**（`require_token`）。
- 新标签页里的页面加不了自定义请求头，所以**只对 `/plugins/*`** 额外接受 `?t=<token>`；
  面板自己的页面永远走 `x-panel-token` 头。代价是令牌会进浏览器历史 —— 本机自用可接受，
  共享机器应该干脆不启令牌（那时只允许绑回环）。
- `x-frame-options: DENY` + `frame-ancestors 'none'` 对所有响应生效，所以插件界面
  **不能被任何页面嵌**（包括面板自己）。入口就是「新标签打开」。
  想内嵌就得放宽这两条，收益只是省一个标签页，暂不做。

### 6. 读数（真面板 8787）

| 项 | 结果 |
|---|---|
| `GET /plugins/webui-demo/` | `200 text/html; charset=utf-8` |
| `GET /plugins/webui-demo/style.css` | `200 text/css; charset=utf-8` |
| `GET /plugins/webui-demo/app.js` | `200 text/javascript; charset=utf-8` |
| `POST /plugins/webui-demo/api/hello` | `{"ok":true,"value":{"msg":"你好，WebUI","at":…,"query":""}}` |
| `GET /plugins/webui-demo/../../data/config.json` | `400`（路径穿不出去） |
| `GET /plugins/webui-demo/nope.js` | `404` |
| `POST /plugins/nobody/api/hello` | `502 插件未加载: nobody` |
| `GET /api/plugins/files` | 每个文件带 `webui: true/false`、`version`（清单里的插件版本，没有就是空串） |

### 7. 不做

- **iframe 内嵌**：见 §5，要放宽 XFO/CSP，收益不值。
- **上传 zip / 多文件包**：单文件插件用「新建 + 编辑源码」已经够，界面文件直接放目录里。
- **插件页面之间的路由表**：静态文件 + 一个 `api/<handler>` 已经能表达所有需求，
  再做一层路由分发就是把 Express 抄一遍。

## 上传：插件 / 脚本（单文件或 zip）

入口：`POST /api/plugins/upload?name=x.js[&overwrite=0]`、`POST /api/scripts/upload?name=x.js`。
body 是**原始字节**（不走 multipart：浏览器端 `file.arrayBuffer()` 直接 POST，省得自己解析边界）。

### 接受什么

| 输入 | 落点 | 说明 |
|---|---|---|
| `x.js` | `plugins/x.js` / `scripts/x.js` | 单文件 |
| `x.mjs` | 同上，扩展名规范成 `.js` | 实测：传 `job.mjs` 写出来是 `job.js` |
| `x.zip` | 解出来的文件**保留内部路径**（`x.webui/…` 原样落盘，插件包靠它带界面） | 实测一个包 → `bundle.js` + `bundle.webui/index.html`，顶层 `.js` 自动重载 |

传完**顶层 `.js` 直接重载**：不用再点一次「重载」（响应里 `reloaded: [...]`）。

### 同名怎么办

`overwrite` **默认不覆盖**（改的默认值：手滑传错名不该静默毁掉旧文件）。
要覆盖就显式传 `overwrite=1`：

```text
$ curl -X POST '.../api/plugins/upload?name=up1.js' --data-binary @one.js      # 第二次
文件已存在: up1.js（要覆盖请显式勾选覆盖）      [400]

$ curl -X POST '.../api/plugins/upload?name=up1.js&overwrite=1' --data-binary @one.js
{"ok":true,"files":["up1.js"],"replaced":["up1.js"],…}                          [200]
```

### 从 URL 装

同一个落盘链路多一个入口：`POST /api/plugins/install {url, name?, sha256?, overwrite?, encrypted?, passphrase?}`
（面板下载 → 校验 sha256 → 解密（可选）→ 落盘 → 重载），以及 CLI
`panel plugin install <url|文件|目录> [--overwrite] [--sha256 <hex>]`。
这条链是通用的，面板不知道什么是商店 —— 任何按 URL 分发的插件包都能用；接口细节见 [api.md](api.md)。

密码 ZIP 仍是普通 `.zip`：面板用调用方给的口令逐条目解压后落盘，支持 AES ZIP 与传统
ZipCrypto。CLI 从环境变量 `PANEL_PLUGIN_PASSPHRASE` 读口令（别放进 argv，进程列表会看见）。
CLI 不加载插件：装完要到界面点「重载」或重启面板才生效。

**压缩方法只认 store 与 deflate**（zip 的默认值）。bzip2 / lzma / zstd / xz / ppmd 的 zip
解不开 —— 面板只编了这两种解码器（见 `Cargo.toml` 的 `zip` features），不为少见格式拖进
几份解压实现。这类包会明确报「这个压缩包用了 bzip2（方法 12）压缩，面板只认 store 与 deflate」
并给出重新打包的办法，而不是抛一个 `compression method not supported: 12` 让人猜。

### 挡什么（每条都有读数）

| 攻击面 | 报错 | 实测 |
|---|---|---|
| `../escape.js` 想写到目录外 | `zip 里有不安全的路径: ../escape.js` | 400，目录外没有文件 |
| zip 里的符号链接 | 拒绝（见 `upload_tests.rs::zip_symlink_entries_are_rejected`） | 400 |
| `.` 开头的路径段（`.env`、`.git/config`） | 拒绝 | 400 |
| zip 里没有 `.js` | `zip 里没有 .js 插件文件` | 400，`readme.md` 也没落盘 |
| 条目太多 | `zip 条目太多（2100，上限 2000）` | 400 |
| **zip bomb**（压缩 80 KB → 解压 80 MB） | `zip 解压后太大（上限 64 MiB）` | 400，一个字节不落盘 |
| 单个文件超 32 MB | `zip 里单个文件太大: big.js` | 400 |
| 用 bzip2 / lzma / zstd 压缩的 zip | `这个压缩包用了 bzip2（方法 12）压缩，面板只认 store 与 deflate…` | 400，附重新打包的办法 |
| 传 `.txt` / `.sh` 当插件 | `插件只支持 .js 单文件（或 .zip）` | 400 |
| body 超 64 MiB | 由 `DefaultBodyLimit` 截住 | 413/400 |

**按实际解压量记账**：不信 zip 中央目录里声明的大小（那是攻击者写的）。所以炸弹是被「真的解出来」
这一步挡住的 —— 代价是要解到超限为止，所以 32 MiB 的单文件上限先兜一层。

报错里的路径一律是**相对上传根**的：错误会原样回给浏览器，吐绝对路径等于送信息。

### 守卫

`src/upload_tests.rs`：符号链接（含真造一个 symlink 条目）、目标目录里已有的符号链接、
条目数、单文件、总解压量（炸弹）、没有 `.js`、坏 zip、隐藏文件、路径降级到 basename、
错误里不含绝对路径。

HTTP 层：`web_tests.rs::upload_saves_a_plugin_and_a_script`、
`upload_overwrites_by_default_and_can_be_made_a_conflict`。

## 与旧面板的功能对照（`rust-plugin-panel`）

**按旧面板的功能实现，实现方式不必照搬**。所以这张表只谈「有没有这个能力」，
不谈内部结构。旧面板那一列来自 `rust-plugin-panel/src/web.rs` 的路由表与
`web/index.html` 的导航项（dashboard / plugins / tasks / scripts / push / settings / logs）。

### 1. 已经能用的

| 功能 | 旧面板 | 现在 | 说明 |
|---|---|---|---|
| 仪表盘（运行时长/任务数/最近活动） | ✅ | ✅ | 指标分「引擎 / 任务与预算」两组，见 [ui.md](ui.md) §1 |
| 任务：cron、预算、熔断、手动执行、暂停/恢复 | ✅ | ✅ | 调度器是插件表/任务表的唯一所有者 |
| 运行记录 + 日志（SSE 实时 + 历史回填） | ✅ | ✅ | 日志 500 条环形缓冲，级别段控 + 搜索高亮 |
| 插件启停 / 重载 / 停止 | ✅ | ✅ | 命令通道串行，Unload 一定先于 Load。三个动作不是一回事：`unload` 卸掉（文件留着）、`disable` 卸载 + 落库（重启不再加载）、`stop` 只中断**正在跑**的那次 invocation（没在跑就 400「当前没有在跑的任务」） |
| 插件源码查看 + 编辑 + 保存并重载 | ✅（source / source/restore） | ✅ | 保存 = 写盘 → 重载；重载失败**自动回滚文件**并把旧版本装回去 |
| 新建插件（模板起步） | ✅（upload） | ✅ | 界面填名字，后端写模板文件并加载 |
| 删除插件 | ✅（delete 文件） | ✅ | 移进 `data/trash/`，不是直接删 —— 误点可捞 |
| **插件分组（系列）** | ✅ 按名字前缀推导，组头带「全部重载 / 全部启用」 | ✅ | 规则原样搬来：名字里第一个 `-` / `_` 之前那段（`mcloud-signin` → `mcloud`）。后端 `plugin_group()` 推导并放进 `/api/state`、`/api/plugins/files`，前端只负责摆；**不做「全部停用」**（破坏性动作不该走批量路径）。补 |
| 未加载插件的可见性 | ❌（列表只看已加载） | ✅ | `/api/plugins/files` 列出目录里所有 `.js`，语法错的也能进去修 |
| **插件 WebUI** | ✅ `register_route` + `/plugins/<name>/*` | ✅ | `plugins/<name>.webui/` 静态目录 + `POST /plugins/<name>/api/<handler>` 动态调用（复用 handler 机制，把返回值带出来）。面板里用 `#view-plugin` 的**同源 iframe** 嵌着打开；也可以在新标签里直开。契约见 [plugin-contract.md](plugin-contract.md) |
| 脚本增删改查 + 手动/定时运行 | ✅ `/api/scripts`、`/api/scripts/jobs` | ✅ | 脚本 = **第三方程序**（`sh`/`node`/`bun`/`python3`/`php`/二进制…），每次运行**起一个子进程**收 stdout/stderr（没有 host-api，见 `src/scripts.rs`）；排程在记录里（不在代码里）；日志/运行记录复用 `runs`/`logs`（plugin 列 = `@script`）；列表带「上次运行」 |
| 配置 UI 化（读 + 写 + 校验） | ✅（settings/save，需重启） | ✅ | 4 MiB 上限、必须是 JSON 对象、0600 原子写；**保存即生效**（热快照），旧面板要重启 |
| 设置页 tabs 分页 | ✅ | ✅ | 常规 / 配置 / 安全 / 通知 / 数据（通知页是加的） |
| 推送（通知） | ✅ push 通道 / outbox | ✅ | `host.notify()` + 任务失败/熔断自动通知 → 面板铃铛（未读数、点回那次运行）+ 外部渠道（13 种：webhook / smtp / 企业微信 / 钉钉 / 飞书 / Slack / Discord / Telegram / Bark / ntfy / Gotify / Server酱 / 自定义，见 [notify.md](user/notify.md)） |
| 备份 / 恢复 | ✅ `/api/restore*` | ✅ | `GET/POST /api/backup`：配置原文 + 插件源码 + 脚本（含排程）打成一个 JSON。**恢复只增/覆盖，绝不删** —— 「恢复」变成「删除」最容易让人丢数据。不含数据库（运行记录/日志是历史，搬过去 run id 会对不上） |
| 自启动 | ✅ `install.sh`（systemd/launchd） | ✅ | `panel service print\|install\|uninstall\|status`：生成 launchd plist / systemd --user unit，`print` 干跑出来的 plist 过 `plutil -lint`。不进界面：装自启动要动系统服务，出错时要有原始输出 |

**核心六项**（插件增删改查、脚本增删改查、插件 webui、配置 ui 化、设置 tabs、自启动）
**全部落地**，另外补了备份/恢复和通知两块，以及一轮「双主题 × 窄屏」的界面一致性核查。

### 2. 还差的（2026-11-12 复核）

复核方法：把旧面板 `src/web.rs` 的路由表、`src/*.rs` 的模块、`web/index.html` 的导航，
和旧库 `panel.db` 的表结构（`jobs` / `plugin_state` / `push_*`）逐条对照过。

#### 2.1 面板功能

| 旧面板 | 本项目 | 差在哪 / 影响 |
|---|---|---|
| `POST /api/jobs/{p}/{n}/edit`（只换表达式，可撤销，runs/trips 全保留） | ✅ 11-12 `/api/tasks/{p}/{n}/schedule` | 只换表达式：运行历史/熔断计数/暂停状态全保留；落库，插件热重载和面板重启都不冲掉；`{expr:null}` 恢复插件注册那条 |
| `POST /api/jobs/{p}/{n}/delete` / `restore` / `cleanup`（软删 `deleted` 列） | ✅ `/api/tasks/{p}/{n}` DELETE + `/restore` | 墓碑：删掉的记 `deleted_at`，插件再注册也不复活；「显示已删除」里能恢复（见 [scheduler.md](scheduler.md)）。`cleanup`（物理清）没做 |
| `plugin_state.disabled` + `/api/plugins/{n}/enable|disable` | ✅ 11-12（禁用持久化） | 禁用 = 卸载 + 落库，**重启后不再加载**；界面上那张卡变「已禁用」+「启用」。`keep_warm` / 引擎选择（`engine`/`command`）/ `runtime` 仍然没有 |
| `POST /api/plugins/install`（按 URL 装 + sha256 校验）、`panel plugin install`（CLI，含目录） | ✅ 11-14 | 面板下载 → 校验 → 落盘 → 重载；密码 ZIP 用口令逐条目解压（CLI 读 `PANEL_PLUGIN_PASSPHRASE`）；货架 / 商店属于外部插件，不在本仓 |
| `/api/plugins/upload`、`/api/scripts/upload`（单文件或 zip） | ✅ 11-12 | body 是原始字节 + `?name=`；zip 解压保留内部路径（`x.webui/` 原样落盘）、拒穿越/符号链接/隐藏段、按**实际解压量**挡 zip bomb；传完自动重载。脚本上传顺带建记录 |
| `/login` `/api/login` `/api/logout` | ✅ 11-12（换了形状） | 没做独立登录页，做的是**会话 cookie**：`POST /api/login` 用令牌换一张 30 天 HttpOnly 票，`/api/logout` 清掉。好处是插件界面不再需要 `?t=`（令牌不进 URL）。见 [api.md §1](api.md) |
| `/setup` `/api/setup`（首次设令牌） | ✅ 11-12（形状不同） | 没做独立向导页：设置 → 安全 里一个框，能「生成一个」或自己输入；写入 PBKDF2 哈希（明文不落盘），**不自动重启**（生成的令牌要让人先抄下来）。已存在凭据 → 409。见 [api.md §2](api.md) |
| `/api/restart` | ✅ 11-12 | `exec` 自身：**PID 不变**、参数/环境/工作目录都在；设置页有按钮（带确认） |
| `/api/test/{lang}`（引擎自测） | ✅ 11-12（换了形状） | 只做 js（基线也只剩 js）：`POST /api/test/js` 在**一次性上下文**里跑源码，`console.*` 抢过来接进响应，不写 runs 表、不碰插件状态；同时只跑一个 + 独立配额。界面上是设置 → 常规的「引擎试跑」框 |
| 推送：`push_config` / `push_tasks` / `push_outbox` / `push_deliveries` 四张表 + `/api/push/*` | ✅ 11-12（形状不同） | 渠道写在 `config.json` 的 `notify` 键（webhook / SMTP 两种）；发件箱 `notify_outbox` 一条一渠道，失败按 1m/5m/15m/1h/6h 退避，5 次放弃且**留在表里**可手动重试；按任务开关用 `mute` 名单（`插件` 或 `插件/任务`）而不是 `push_tasks` 那张表；没有独立的 deliveries 表（发件箱行本身就是记录）。见 [ops.md](user/ops.md) |
| 备份加密（`backup_crypto.rs`）+ 原子切换 | ✅ 11-12（CLI 那条） | 移植基线的 X25519+HKDF+ChaCha20-Poly1305 分块格式（`PANELBK1`）：`keygen` / `backup --encrypt-to` / `restore --secret`。**私钥故意不进 HTTP**。见 [ops.md](user/ops.md)。`/api/restore/activate`（备份里带数据目录、整体切换）仍然没有 |
| `/api/market*`、`/api/update*` | 部分 | 商店是**侧载插件**（本仓不做货架）；在线更新已有：检查、下载暂存、排水、换二进制、exec（`/api/update/check|apply|status|restart|cancel`，见 [ui.md](ui.md)） |
| `/readyz` | ✅ 11-12 | 库能读 + 调度器活着才 200，否则 **503**（不是 200+`ok:false` —— 反向代理会把它当健康） |

已经对齐的：`/api/state`、`/api/logs`(+stream)、`/api/runs`(+`/{id}`)、`/api/scripts` 全套、
`/api/plugins/{n}/source|reload|unload|delete`、`/api/config`（比旧的 `/api/settings/save` 强：热生效）、
`/api/backup`、`/api/tasks/{p}/{n}/run|pause|resume|schedule`。

**插件自己的配置**（补齐旧面板那条）：`GET/PUT /api/plugins/{n}/config`，文件在
`<PANEL_DATA_DIR>/plugin-data/<name>/config.json`（旧面板也是 `PLUGIN_DATA_DIR/<plugin>/config.json`）。
插件里读它用 `await host.self_config()`（和面板级的 `host.config()` 分开，理由见
[host-api.md](host-api.md#两份配置第-89-轮)）。界面入口：插件卡片上的「配置」。

**写配置默认不重载**：`PUT` 的 body 是 `{text, reload}`，`reload` 缺省 `false`。
`host.self_config()` 是**每次调用都读盘**的，所以「用到才读」的插件不需要重载 ——
而重载要付一次 unload+load：`Cmd::Unload` 第一件事就是 `invocation().stop()`，
在跑的任务当场被打断、排队的请求直接失败。所以默认**不重载**（回 `skipped:true`，和「重载失败」的 `reloaded:false` 分得开）；
要重载得显式 `reload:true` —— 界面里就是配置抽屉那个勾选，**默认不勾**。
声明式页面（`panel.json` 的 `config.fields`）保存时**总是** `reload:false`：
那一页的每个动作都把表单值随事件带给插件，保存只为下次回填。

#### 2.2 宿主 API（插件能力）

| 旧 | 本项目 | 影响 |
|---|---|---|
| `ws_open/ws_send/ws_recv/ws_close` | ✅ 11-12 | tokio-tungstenite；同步语义 + 句柄，超时是结果不是错误 |
| `smtp_send` | ✅ 11-12 | 移植基线的 SMTP 客户端（starttls / implicit / none、AUTH、RFC2047、ca_file）；**过 SSRF 门**；明文连接上默认不发凭据。见 [host-api.md](host-api.md#发邮件smtp_sendopts) |
| `tls: 'native'`（legacy CBC 套件） | ✅ 11-12 | reqwest + 平台 TLS；`v.cmcc-cs.cn` 实测 rustls 失败、native 200 |
| `register_nav({label,icon,path})` | ❌（记一行日志） | 插件不会出现在侧栏；走「插件页 → 界面」 |
| `worker_hint('exclusive')` | ❌（忽略） | 本项目本来就是一插件一 runtime |
| `{ params, lead_ms, surface, summary, blockers, paused, manage_url }` | 大部分 | `params`（注册期给、派发原样交回，没给是 `null`）、`lead_ms`、`summary`、`blockers`、`paused` 都有了；`surface` / `manage_url` 还没有（面板没做侧栏注册与外部管理页） |
| `set_job_paused/blockers/summary/schedule` | ✅ 11-12 | 落库（重启/重载都不丢）；blockers 只挡定时、不补触发；`lead_ms` 提前唤醒且事件带 `early`；只认自己/同组 |
| `panel.version()` / `panel.atLeast()` | ✅ 11-12 | semver 比较（0.3≡0.3.0、v 前缀、预发布），非法串抛错；`panel` 同时是全局。**刻意没做**基线的 `@panel min` 加载期闸门（版本线不同，硬拦会挡住能跑的插件） |

实测**已经有的**（2026-11-12 用脚本探过）：`setTimeout` / `setInterval` / `queueMicrotask` /
`TextEncoder` / `crypto` / `performance` / `node:fs`（可 import，且本项目**没有**旧面板那种
「限制在插件数据根」的约束）。

#### 2.3 工程层

| 旧 | 本项目 |
|---|---|
| 多运行时（`runtimes.rs`：Node / Bun；内嵌 QuickJS 已在他们那版移除） | 内嵌 LLRT（QuickJS-ng），单运行时 |
| 外部进程插件（`extproc.rs`，native 逃生口） | ❌ **明确不做** | 基线是 1592 行 Rust + 1760 行子进程侧 JS 的第二套插件运行时（双通道 + 杀进程即预算）。判断不做的理由、改判条件、以及真要做的形状都写在 [engine.md](engine.md)。替代：`host.fetch` 外置 / 调度器长任务 / 引擎试跑 |
| 文件监听热重载（`watcher.rs`） | ❌（手动 reload） |
| 限流（`ratelimit.rs`） | ✅ 11-12（范围不同） | 基线只给 `/api/test/*` 加（挡「一条引擎线程被测试运行占满」）；本项目没有那个接口，改成给**真正会烧 CPU 的两类**加：`POST /api/login`（PBKDF2 放大，5 次突发后 429）与写接口（30 次突发后 429）。读接口一律不挡 —— 界面每隔几秒就在轮询。按**客户端 IP** 分桶 |
| 时区（`tz.rs`） | 本地时（chrono `Local`） |
| 面板版本 / 自更新（`panelversion.rs` / `update.rs`） | 版本有了（`panel.version()` / `atLeast()`，见 §2.2）；自更新也有：下载暂存 → 排水 → 换二进制 → exec（见 [changelog-full.md](changelog-full.md) 的「优雅更新」） |
| 任务目录（`taskdir.rs`，`tasks/*.json`） | 任务在 DB |
| 懒加载（`docs/lazy-plugins.md`） | 启动即全加载 |

#### 2.4 对「把剩下的插件也迁过来」的实际影响

| 插件 | 还缺什么 |
|---|---|
| `mcloud` | 阶段 A/B 跑过真读数；`ws_*` 与 native TLS **都已补上**（见 §2.2），直播那半剩下的只是**真跑一次**（要开播，得先确认） |
| `mgmusic` | ✅ **已经迁完**（2026-11-13）：契约换完、账号配置从老 `config.json` 播种到 `state` 表、界面换成 `/app.css` + 套件。读数是「路由/界面/播种」这一层，**真账号的写链路还没跑**。详见 [mgmusic-migration.md](mgmusic-migration.md) |
| `cmread` / `yangshipin` | ❓ **没验过**：从源码看只用 `node:fs` + `setTimeout` + `register_nav`（前两个本项目有、nav 忽略），理论上换 host-api 就能打。mgmusic 的迁移证明这条路可行（多看两条坑：[mgmusic-migration.md §5](mgmusic-migration.md)），下一个照它的形状打即可 |
| `quark` | 只用 host-api 的 fetch/sqlite，最容易 |

### 3. 明确不做的

- **不为旧插件契约做垫片**：旧插件要改就改，不写兼容层。
- **多用户 / 登录页**：单令牌 + 只绑回环。多用户意味着权限模型，不是面板该有的复杂度。
- **插件沙箱**：插件是**可信代码**，和本机其它程序同权。这条写在安全页里，不藏着。
- **插件界面 iframe 内嵌**：`x-frame-options: DENY` 对所有响应生效，放宽它只省一个标签页。

### 4. 四条纪律（踩出来的）

1. **写文件先写临时文件再 rename**：半截的插件文件下次启动会被当成真插件加载，比写失败更糟。
2. **保存 = 先写盘再重载，失败回滚**：反过来会得到「内存跑新代码、磁盘是旧代码」，下次重启行为突变。
3. **界面上能改的东西，后端必须先校验**：配置必须是对象、名字必须过 `safe_name`、源码有 8 MiB 上限（`PANEL_PLUGIN_MAX_BYTES` / 脚本用 `PANEL_SCRIPT_MAX_BYTES` 可调） —— 前端校验只是体验，不是边界。
4. **通知是旁路，不是依赖**：失败/熔断照发通知，但 webhook 挂了不能让任务失败，也不能拖慢插件。

### 5. 复核记录（2026-11-12）

最后一条「部分」补完（通知渠道）之后，反过来做一件事：**逐条查那些 ✅ 是不是
真做到了「够用」**，而不是「有个接口」。方法是拿一个空数据目录起面板（8793），用 curl 打真接口
读真返回，再对着旧面板的源码看语义。

#### 5.1 查出来的四件事（都已改掉）

| 原来写的 | 实际 | 怎么发现的 |
|---|---|---|
| 设置页 tabs = 常规 / 配置 / 安全 / 数据 | 加了「通知」，现在是 **5 个** | `grep data-tab web/index.html` |
| 工程层「面板版本：只有 `CARGO_PKG_VERSION`」 | `panel.version()` / `atLeast()` 早就有了（§2.2 自己也写着 ✅） | 同一篇里两处自相矛盾 |
| 「`mcloud` 只差 `ws_*` + native TLS」 | 这两样 11-12 都补上了（§2.2 两行 ✅），剩下的是**真跑一次** | 同上，同一篇里对不上 |
| 「cmread / mgmusic / yangshipin 换 host-api 就能打」 | 没验过，是**推测** | 措辞把推测写成了结论 |

#### 5.2 顺手补上精确语义（原来写得太粗）

`unload` / `disable` / `stop` 三个动作不是一回事，原来只写「启停 / 重载 / 停止」：

```text
POST /api/plugins/{n}/unload   → 200  卸掉（文件留着）
POST /api/plugins/{n}/disable  → 200  {"enabled":false} 卸载 + 落库，重启不再加载
POST /api/plugins/{n}/stop     → 400  「scratch2 当前没有在跑的任务」（只中断正在跑的那次）
```

#### 5.3 这一轮的真读数（空目录 + curl）

```text
POST /api/plugins {"name":"scratch1"}     200 {"bytes":378,"ok":true}，文件出现、loaded:true
GET  /api/plugins/files                   列出 name/bytes/loaded/webui/version/modified_ms
GET  /api/plugins/scratch1/source         378 字节原文 + has_backup:false
PUT  源码 = "this is not js ((("           400「保存失败，已回滚：expecting ';'」
                                          文件仍是 378 字节，旁边多一个 scratch1.js.bak
PUT  合法源码                              200 {"reloaded":true}
POST .../disable                          200，/api/state 里立刻消失，plugins 表留一行
POST .../enable                           200，/api/state 里回来
DELETE /api/plugins/scratch1              200，文件进 trash/scratch1-1794453885698.js
panel service print                  打出 launchd plist（Label dev.panel）

POST /api/scripts {"name":"s1",...}       200，返回 budget_ms/cron/enabled
POST /api/scripts/s1/run                  200 {"run_id":1}
GET  /api/scripts                         之后 last_run=1794453951804 / last_status="ok"
GET  /api/runs?plugin=@script             1 条，plugin="@script"、task="s1"
```

#### 5.4 复核结论

- §1 那 15 行「已经能用的」逐条对过，**没有虚报**：每条都能指到一个真接口或一段真代码。
- 有虚报风险的是**措辞**（「就能打」这种），已经降级成 ❓ + 测法。
- 任务软删已补；市场仍 ❌；自更新已补（下载暂存 + 排水 + exec）。外部进程插件仍 ❌，理由各有记录。

## 界面：面板 UI 套件

插件带界面时**别自己画一套外观** —— 控件、颜色、弹窗形状都归面板，插件只写布局。
完整清单与写法（自定义元素、弹窗表单、发码格、`p-number` / `p-select`、勾选框、
`?diag=1` 自检、样式硬准则）见 **[plugin-ui.md](plugin-ui.md)**。

最常用的三条：

```html
<link rel="stylesheet" href="/app.css" />   <!-- token + 组件样式 -->
<script src="/ui.js"></script>              <!-- <p-button> <p-field> <p-dialog> … -->

<p-dialog id="dlg" title="添加账号">
  <p-field label="手机号"><p-sms-code id="phone" length="11" seconds="60"></p-sms-code></p-field>
  <div class="dialog-actions"><p-button variant="primary">登录</p-button></div>
</p-dialog>
```

- `.field` 的排布（竖排、控件吃满宽度）**面板已经定义**，插件不要再写一份。
- 弹窗宽度是 `min(520px, calc(100vw - 32px))`，四个插件的登录弹窗都是这个宽度。
- 改 `<p-button>` 的文字用 `.label`，不要写 `textContent`（里面还包着一颗 `<button>`）。


## 从 0.3.x 面板迁移插件状态（`panel migrate`）

0.3.x 把插件状态放在它自己 `panel.db` 的 `state` 表里（mcloud 那族是 `mcloud.accounts` +
每号一个 JSON 袋）。0.4.x 是**另一个库**，用户手上只有旧目录 —— 这条路让他们不用手工 sqlite3 抄键。

```bash
# 1) 先看：不写任何东西
panel migrate from "$HOME/Library/Application Support/plugin-panel/data"

# 2) 真写（写之前自动做快照 panel.db.premigrate-<时间戳>）
panel migrate from <旧数据目录> --apply

# 3) 重启面板，让插件重新读状态
launchctl kickstart -k gui/$(id -u)/dev.panel
```

来源参数既可以是**数据目录**（里面找 `panel.db`），也可以直接指到 `panel.db`。
目标库默认 `$PANEL_DATA_DIR/panel.db`（没设就是 `data/panel.db`），可用 `--data-dir` 改。

预览长这样（数字都是实测，不是估算）：

```text
来源  …/mcloud-plugin/data/panel.db（532 KB）
目标  …/panel-3030/data/panel.db（0 B）

state 里 36 个键，按命名空间：
  命名空间                     键         字节        会覆盖
  mcloud                  35     179 KB          0
  plugin                   1       24 B          0

运行历史 mcloud_runs：来源 128 行，目标已有 0 行
账号：3 个 —— 138***3800, 199***0000, anon-aohk08
孤儿袋：phone1、phone2（账号表里没有这些号；默认不搬，要搬加 --with-orphan-bags）
```

计划也会被摆出来 —— 它们迁过去是**会真按 cron 跑**的：

```text
定时抢兑计划 1 条（启用 1 条）：
  · 移动云盘100G云空间月卡 · 138***3800 · 0 10,20 * * * · 已跑 1/2 · 到 2026-12-31T23:59 停（启用）
⚠ 启用的计划会在面板起来后按 cron 真的去抢兑；不想带着它们迁就加 --skip-schedules
```

这一行是补上去的：第一版只报「键/账号/孤儿袋」，用户迁完发现兑换页多出一条**自己没印象的**
定时抢兑（老库里 `enabled: true`、`mode: once`、`once_date` 早就过期），第一反应是「莫名其妙」。
数据本身没错（老库就是那么存的），错在**没有提前说**。

| 开关 | 作用 |
|---|---|
| 不带 `--apply` | 只预览，一个字节都不写 |
| `--only <命名空间>` | 只搬这一个命名空间（例如 `--only mcloud`） |
| `--data-dir <目录>` | 目标数据目录（默认 `$PANEL_DATA_DIR` 或 `data`） |
| `--with-orphan-bags` | 把账号表里已经没有的 `mcloud.acct.<id>` 袋子也搬过来 |
| `--skip-schedules` | 不搬定时抢兑计划（`mcloud.exchange.plans` / `plan.runs` / `schedule.*`）—— 迁完不会自己开抢 |

三条纪律，都写进了测试（`src/migrate_tests.rs`，7 条）：

1. **默认只预览**：不带 `--apply` 不写。
2. **写之前先快照**：`VACUUM INTO panel.db.premigrate-<时间戳>` —— 直接 `cp` 会漏掉 WAL 里的内容。
   目标库本来不存在/是空的就不拍（拍出来是空文件，只添乱）。
3. **可重复跑**：键是 upsert；运行历史按 `(task, 计划时刻, 实际时刻)` 去重，重复跑不会翻倍
   （mcloud 那份 128 行里有 73 行是完全重复的，迁完剩 55 行 —— 会明说合并了多少）。

只搬 `state`（插件键值）和 `mcloud_runs`（插件自己的运行历史）。面板自己的
`runs` / `logs` / `tasks` **不搬** —— 那是面板的，不是插件的；旧库的任务表结构也未必一样。

迁移期间应停止面板：同一个库两个写者会互相阻塞。命令的 10 秒 busy timeout 只等待锁释放，
不是并发写方案。

### 插件的三个「关掉它」不是一个意思

原先只有「停止」（中断正在跑的那一次）和「停用」（卸载 + 重启不加载），
「暂停使用」这一档没有。现在三档齐了：

| 动作 | 端点 | 发生什么 | 任务会怎样 | 重启后 |
|---|---|---|---|---|
| **停止** | `POST /api/plugins/{n}/stop` | 只中断**正在跑**的那次调用（没在跑就 400） | 不动 | 不变 |
| **暂停定时** | `POST /api/plugins/{n}/suspend` | 只停定时：界面照开、手动照跑（面板本来就不常驻插件，每次运行/界面请求都是子进程） | 仍在列表里，但到点不触发；不攒「落后」 | 仍暂停（`plugins.suspended`） |
| **停用** | `POST /api/plugins/{n}/disable` | 卸载 + 落库，重启不再加载 | 从界面上消失（插件没加载，任务也就没有） | 仍停用 |

恢复：`/resume`（暂停）与 `/enable`（停用）。**恢复不补跑**暂停期间漏掉的那些拍 ——
`/resume` 会把到点的任务直接对齐到下一拍（`realign`），这与「blockers 挡掉的那次不补触发」是同一套判据。

界面入口：插件卡 → 详情抽屉（「暂停定时」/「恢复定时」），卡片上会多一个 `已暂停定时` 的药丸 ——
不标出来，用户会以为是自己 cron 写错了。

### 零参数：自动扫描，别让人自己找旧库

不知旧库在哪时，不给路径就先扫一圈：

```bash
panel migrate                # 扫描 + 预览，不写任何东西
```

扫描面：`PANEL_LEGACY_DIR`、当前目录（及上一级）的 `data/panel.db`、`~/.panel`、`~/panel*`、
`~/mobile/workspace/*/data`。判据是「有 state 表」，打分是「有账号 > 有键 > 有计划 > 有运行记录」，
输出像这样：

```text
扫描到 3 个候选（按可信度排）：
  1. …/mcloud-plugin/data  532 KB · 36 个键 · 3 个号 · 1 条计划 · 128 行运行记录
  2. …/panel-3030/data     540 KB · 39 个键 · 3 个号 · 0 条计划 · 131 行运行记录
  3. …/panel-llrt/data     2.8 MB · 41 个键 · 3 个号 · 0 条计划 · 512 行运行记录

先用最像的那个：…/mcloud-plugin/data
（不是它就把路径直接传给 panel migrate <目录>）
```

### 界面上也能做（设置 → 数据）

同一份实现（`crate::migrate`），界面只是把三步摆出来：

| 按钮 | 端点 | 做什么 |
|---|---|---|
| 扫描 | `GET /api/migrate/scan` | 列候选（只读） |
| 预览 | `POST /api/migrate/preview` | 摆出「会搬多少键 / 多少运行记录 / 多少号 / 哪些计划」 |
| 迁移 | `POST /api/migrate/apply` | 真写：先快照，再搬；返回各项计数与快照路径 |

**迁完要重启面板**（插件加载时读 state 表）。界面上会明说这一句。

### 还能一起搬的东西（都是可选，默认不搬）

| 参数 | 搬什么 | 为什么默认关 |
|---|---|---|
| `--with-plugin-data` | `<旧数据目录>/plugin-data/<插件>/config.json` | 各插件自己的配置文件；有些插件已改用 state 表，搬了也不会读 |
| `--with-scripts` | `<旧数据目录>/scripts/*.js` + 排程 | 脚本是另一套东西，很多人旧面板里根本没有 |
| `--adopt-token` | `<旧数据目录>/auth.json` | 换令牌是大事：目标已有凭据时不覆盖，且要显式点名 |

`jobs`（旧面板的任务表）**默认不搬**：0.4.x 的任务是插件注册出来的，直接搬过来会被下次加载覆盖 —— 只会造成「看着有、其实没有」。要搬就显式加 `--with-tasks`（见 [migrate.md](user/migrate.md)）。

## 插件清单 panel.json

一个 .js 能干活，但界面上三件事它说不清：**叫什么、排第几、要填什么配置**。
侧车文件把这些说出来，和代码并列放：

```text
plugins/mcloud.js            ← 代码
plugins/mcloud.panel.json    ← 清单（可选；没有就用文件名 / 字典序 / 裸 JSON）
```

```json
{
  "title": "移动云盘",
  "version": "0.4.2",
  "icon": "cloud",
  "order": 5,
  "description": "签到、抽奖、抢兑",
  "min_panel": "0.4.0",
  "on_panel_open": "api/updates",
  "capabilities": ["notify", "sqlite"],
  "config": {
    "fields": [
      { "name": "cookie", "label": "Cookie", "type": "password", "required": true,
        "help": "抓包里整行 Cookie" },
      { "name": "concurrency", "label": "并发", "type": "number", "default": 2 },
      { "name": "mode", "label": "模式", "type": "select",
        "options": ["fast", { "value": "safe", "label": "稳妥" }] }
    ]
  }
}
```

| 字段 | 作用 |
|---|---|
| title / icon / order | 界面上的名字、图标、排序（没有就按文件名与字典序） |
| version | 插件自己的版本（semver 文本）。面板原样透传到 `/api/state`、`/api/plugins/files`，外部货架 / 商店据此判断已装哪一版、有没有新版 |
| min_panel | **硬挡**：面板版本不够就不加载，并在「加载失败」里说明要哪个版本。**别凭印象写** —— 用了哪些面板能力、各自从哪版才有，跑 `node scripts/check-plugin-compat.mjs` 对一遍（写低了跑不起来，写高了白写兼容，见 contract R7） |
| on_panel_open | 面板前端**每次打开**时 POST 一次的插件路由（例如 `api/updates`）。按「插件 + 路径」记账，等该插件首次出现在状态里才发（冷启动插件加载慢也不会漏）；失败最多重试 2 次，之后只记控制台。没有 webui 的插件也会收到这次调用 |
| capabilities | 声明用到的能力（现在的面板不据此限权，只是给人看） |
| config.fields | 配置表单：type 属于 text / password / number / bool / select / textarea |

约定：

- **清单是可选的**。没有它插件照常跑，只是界面回退到「文件名 + 裸 JSON 编辑器」；
- 清单坏了不静默：加载照常（只 warn），但 GET /api/plugins/{name}/manifest 会回
  {ok:false, error}，界面上把具体文件路径摆出来；
- 表单只写**清单声明过的字段**，配置里插件自己塞的其它键原样保留；
- type 为 password 的字段留空 = 不改（和通知渠道的密钥一个约定）。

## 扫描目录（不是文件监听）

服务化机器上监听文件是一堆隐形坑：inotify 句柄数、编辑器「写临时文件再 rename」
一次保存触发三个事件、iCloud / 网络盘根本不发事件。所以这里是**主动扫描**：

```text
GET /api/plugins/scan        ← 界面「插件 → 扫描目录」按钮
{ "present": [...], "loaded": [...],
  "new":     [{name,size,loaded}],     // 目录里有、从没加载过
  "changed": [{name,size,was}],        // 加载过之后文件变了（大小/时间）
  "removed": [{name}],                 // 记着加载过，但文件没了
  "manifests": [{name,problem}] }      // 清单坏了，或 min_panel 不满足
```

它**只报告不加载**：加载这个动作始终是人喊的（按钮/重载/重启）。
「加载过」的指纹是加载成功那一刻的文件大小 + mtime，所以「改过」= 与那次不同。

**「新增」到底指什么**（用户看到「新增 3 个：mcloud-daily…」以为这三个是新装的）：
快照在进程内存里，所以「新增」= **面板运行期间新出现的文件**，不是「没装过的插件」。
为此启动时会先把磁盘上现有的插件全部记一遍（`manifest::seed`），而每次加载成功
（每次声明成功）都会刷新指纹 —— 否则没轮到的老插件
会被一直报成新增，而那三个 mcloud 只是还没轮到装进内存。判断标准：

| 情况 | 报什么 |
|---|---|
| 启动时就在目录里，这次没加载 | 什么都不报（已知） |
| 运行期间往目录里丢了个新文件 | 新增 |
| 加载过之后文件（含目录式插件的 `lib/`）变了 | 改过 |
| 记着加载过，文件被删了 | 目录里没了 |

## 命令行：新建与检查

```bash
panel plugin new mcloud-signin          # 出 mcloud-signin.js + mcloud-signin.panel.json
panel plugin new demo --dir plugins-wip # 指定目录
panel plugin check plugins/demo.js      # 只编译不执行
```

- `new` 拒绝重名（要覆盖加 `--force`），名字规则与加载器一致：字母数字 `-` `_` `.`，不能以点开头；
- 模板里已经有一个每小时跑一次的 `tick`、一个 handler、以及 state 读写的样子，改逻辑就行；
- `check` **只编译不执行**（Module::declare）：插件顶层代码可能连网、写文件、注册定时任务，
  拿「跑一遍」当检查等于让检查动作自己有副作用。它同时会看旁边的清单（版本要求、字段有没有写）。
- 检查用的运行时装了一个「任何 import 都解析成空模块」的 loader —— 否则真插件都会因为
  找不到 panel:host 而失败（第一次就是这样，报 could not load module 'panel:host'）。
- 语法错误先取 `ctx.catch()` 的 message/stack；仍取不到时，用 `describe` 输出 rquickjs 描述或
  「未知异常」，避免只显示「Exception generated by QuickJS」。

## `<p-plugin-ver>`

插件页右上角的版本药丸：`<p-plugin-ver></p-plugin-ver>`。
版本从**面板读的那份清单**取（`/api/plugins/files`），插件自己不需要再存一份；
拿不到版本时整格 `hidden`，不留空药丸。也可以在 JS 里用 `await PanelUI.pluginVersion()`。

## 更新后旧的东西去哪了

| 东西 | 位置 | 谁清 |
|---|---|---|
| 插件本体（旧版本） | 覆盖写，不留旧的 | 安装本身 |
| **形状切换的残留**：`<X>.js` / `<X>.panel.json` / `<X>.webui/` | `plugins/` 顶层 | 装成 `<X>/` 时自动清同名散件（只清这次装的插件） |
| 一包多插件搬家：顶层 `mcloud-daily/` | `plugins/` 顶层 | 属地里已有同一份时清顶层那个 |
| 部署备份 `<插件>-<时间戳>/` | `<实例>/backups/` | `scripts/prune-leftovers.sh`（部署时自动跑，留 3 份） |
| 旧二进制 `panel.bak-*` | `<实例>/` | 同上 |
| 删掉的插件 | `<实例>/data/trash/` | 面板自己的回收站，手动清 |

```bash
bash scripts/prune-leftovers.sh              # 预览（默认不删）
bash scripts/prune-leftovers.sh --apply      # 动手，留最近 3 份
bash scripts/prune-leftovers.sh --apply --keep 5
```

**不动**：`data/`（账号、库、配置）、`data/trash/`（用户删掉的插件在里面，可捞）、
`plugins/README.md`。

为什么备份也要清：那是「装坏了能立刻换回来」的保险，不是版本库 —— 实测一天能堆到
`backups/` 153 MB + `panel.bak-*` 105 MB，留 3 份足够覆盖「刚装坏」这个场景。

## 运行时怎么找（0.10.7 起）

插件跑在 node 或 bun 上，面板按这个顺序解析：

```
plugins.runtime_bin（显式路径）
  → PATH
  → 常见目录：/opt/homebrew/bin、/usr/local/bin、/opt/homebrew/opt/node/bin、
    /usr/local/opt/node/bin、~/.volta/bin、~/.bun/bin、~/.local/bin、~/.asdf/shims
  → nvm：~/.nvm/versions/node/*/bin（按版本号数值取最新）
  → fnm：~/.local/share/fnm/node-versions/*/installation/bin（同上）
  → 面板托管：<data>/runtime/node/bin/node
  → 面板托管：<data>/runtime/bun/bin/bun（仅当 node 全都没有时）
```

**node 永远优先**。配了 `plugins.runtime: node` 但机器上只有 bun 时，会**降级用 bun** 并把
`degraded_from: node` 报出来（日志、`/api/runtime/probe`、设置页都能看到）—— 否则每个插件都会
报 `program not found`，而旁边明明有个能用的 bun。

### 机器上两个都没有

面板**不会自己下载**。它做三件事：

1. 启动时推一条告警（`scope: runtime`）；
2. `/api/state` 的 `runtime.prompt` 为 `true`，界面弹一次三选一窗口：
   - 「我已经装了，只是没找到」→ 填路径，先跑一次 `--version` 验过才落盘；
   - 「我自己去装」→ 给各平台的安装命令与官网；
   - 「帮我装 node」→ 面板下载（失败会问一句要不要改装 bun）。
3. 设置 → 插件运行时 顶部一条状态区，同样三种动作。

有 node **或** bun 的机器看不到上面任何东西：不下载、不写 `data/runtime/`、不弹窗、不告警。

### 面板托管的运行时

用户点「帮我装」时装到 `<data>/runtime/<kind>/`，不碰系统环境、不需要 root：

```
data/runtime/node/bin/node     可执行文件（chmod 0755）
data/runtime/node/VERSION      装的是哪个版本，如 v26.14.0
```

装的过程是**下载 → 校验 sha256 → 只解出那一个可执行文件 → 跑一次 --version 自检 → 原子 rename**。
拿不到 `SHASUMS256.txt` 就拒绝安装（不装来路不明的二进制）；自检不过（典型：musl 机器下到了 glibc 版）
会删掉临时目录并报错。

版本是**现查最新 LTS**（npmmirror → nodejs.org，缓存 6 小时），查不到才用内置兜底版本；
`PANEL_NODE_VERSION` 可以钉死（自建分发用）。删掉 `data/runtime/<kind>/` 就回到用户自己那份。

接口：`GET /api/runtime/lts`、`POST /api/runtime/install {kind}`、`POST /api/runtime/verify {bin}`、
`POST /api/runtime/remove {kind}`。
