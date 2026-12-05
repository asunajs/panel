#!/usr/bin/env node
// 面板 WebUI 的压缩构建（构建器选型 Rolldown）。
//
// 为什么要预构建并**提交产物**：面板是「cargo build 就能跑」的零构建工程，
// 构建机上不该出现 node。所以源文件留在 web/，产物落在 web/dist/ 并进仓库，
// src/web.rs 用 include_str! 把产物编进二进制。改了源文件忘了重建，由
// scripts/check-web-build.sh 拦住（它会重建一遍并比字节）。
//
// 为什么不 mangle 顶层名字：这四个文件是**经典脚本**（不是 ESM），彼此靠全局
// 名字协作，index.html 之外还有 ui-check 之类在 window 上直接取函数名
// （比如 typeof changeTokenBox）。改名会静默打断这些引用 —— 只做压缩和去空白。

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { transformSync } from 'rolldown/experimental';
import { transform } from 'lightningcss';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const webSrc = path.join(root, 'web');
// 守卫脚本（scripts/check-web-build.sh）会把产物写到临时目录再和仓库里的比字节：
//   PANEL_WEB_OUT=/tmp/xxx node build.mjs
// 产物放在 web/ 根下（不是 web/dist/）：PANEL_WEB_DIR 那个开发口子按 web/<file> 从磁盘读，
// 放子目录里开发态会 500，而开发态正是调样式时最常用的形态。
const out = process.env.PANEL_WEB_OUT
  ? path.resolve(process.env.PANEL_WEB_OUT)
  : webSrc;

// 加载顺序必须和 index.html 里原来的一致（顺序反了会 ReferenceError 或行为变化）。
// 这里只写「基名」：同名 `.ts` 优先，没有才用 `.js` —— 逐步迁移期间两种并存。
//
// app.js 第 226 轮按区块切成五段（内容逐字节等于原来的单文件，只是切了边界）：
// 地基 → 视图/表格 → 面板块 → 设置区 → 其余+main()。切是为了能一块一块迁 TypeScript，
// 单文件 8881 行没法一次类型化。
const APP_PART_BASES = ['app-base', 'app-views', 'app-panels', 'app-settings', 'app-misc'];
const JS_PART_BASES = ['highlight', 'schedule', ...APP_PART_BASES];

/** 基名 → 实际文件（`.ts` 优先）。 */
function resolvePart(base) {
  for (const ext of ['.ts', '.js']) {
    const f = path.join(webSrc, base + ext);
    if (existsSync(f)) return f;
  }
  throw new Error('找不到 ' + base + '.ts / ' + base + '.js');
}

/**
 * 读一个源文件；`.ts` 用 rolldown 自带的 oxc 转换**只擦类型**。
 *
 * 为什么不引 typescript 做这一步：rolldown 已经带 oxc（构建链里就有），擦类型是它的
 * 本职工作；typescript 只在 `tsc --noEmit` 那道门禁里用（类型检查 oxc 不做）。
 * `lang: 'ts'` 是「纯类型擦除」——不打包、不包装模块作用域，所以经典脚本语义不变
 * （这几个文件靠全局名字协作，进模块作用域就全断了）。
 */
function readPart(file) {
  const code = readFileSync(file, 'utf8');
  if (!file.endsWith('.ts')) return code;
  const res = transformSync(file, code, { lang: 'ts' });
  if (res.errors && res.errors.length) {
    throw new Error(file + ' 转换失败：' + JSON.stringify(res.errors).slice(0, 800));
  }
  return res.code;
}

const kb = (n) => (n / 1024).toFixed(1) + 'KB';

const JS_PARTS = JS_PART_BASES.map(resolvePart);
const concat = JS_PARTS.map((f) => {
  // 每个文件之间留一行注释：出了运行时报错，堆栈/行号还能对回大致来源
  return '/* ==== ' + path.basename(f) + ' ==== */\n' + readPart(f);
}).join('\n');

mkdirSync(out, { recursive: true });
const entry = path.join(webSrc, '.entry.js');
writeFileSync(entry, concat);

const bundle = await rolldown({ input: entry });
const { output } = await bundle.generate({
  format: 'es',
  // compress: false —— oxc 的 compress 会把「本文件里没人引用」的顶层声明当死代码去掉，
  // 而面板这几个脚本是经典脚本：`changeTokenBox` 这种名字是给 index.html 之外的
  // 调用方（ui-check、CDP 里的 eval）用的，压缩器看不到那些引用 → 删掉就静默坏掉。
  // 只做去注释 + 去空白，够把 300KB 压到 90KB 量级。
  minify: { mangle: false, compress: false },
  comments: false,
});
const js = output.find((o) => o.type === 'chunk').code;
const jsOut = path.join(out, 'panel.min.js');
writeFileSync(jsOut, js);
rmSync(entry, { force: true });

// 单独成文件的产物：`/schedule.js` 与 `/highlight.js` 是**服务给浏览器的资源**
// （ui-kit.html 直接引 /highlight.js；插件页的 `<p-code>` 也靠它），
// 而它们的源现在是 .ts —— 浏览器不会擦类型，所以必须落一份编译后的 .js。
// 这两个文件同样是**提交进仓库**的产物（构建机不装 node），由 check-web-build 比对。
for (const base of ['schedule', 'highlight', 'ui']) {
  const src = resolvePart(base);
  if (!src.endsWith('.ts')) continue;
  const code = readPart(src);
  const header = '// 由 tools/web/build.mjs 从 ' + path.basename(src) + ' 生成，别直接改这个文件。\n';
  writeFileSync(path.join(out, base + '.js'), header + code);
}

// `web/app.js` 也是产物：它由五段 app-* 拼回来（`/app.js` 那条开发路由
// `include_str!` 的就是它，语义与拆分前完全一致）。
{
  const appParts = APP_PART_BASES.map(resolvePart);
  const appCode = appParts
    .map((f) => '/* ==== ' + path.basename(f) + ' ==== */\n' + readPart(f))
    .join('\n');
  const header = '// 由 tools/web/build.mjs 从 ' + APP_PART_BASES.join(' + ') +
    ' 拼接生成，别直接改这个文件。\n';
  writeFileSync(path.join(out, 'app.js'), header + appCode);
}

const cssSrc = readFileSync(path.join(webSrc, 'app.css'));
const { code: css } = transform({ filename: 'app.css', code: cssSrc, minify: true });
const cssOut = path.join(out, 'panel.min.css');
writeFileSync(cssOut, css);

const rawJs = JS_PARTS.reduce((n, f) => n + readFileSync(f).length, 0);
console.log('JS  ' + JS_PARTS.map((f) => path.basename(f)).join(' + ') + ': ' + kb(rawJs) + ' → ' + kb(js.length));
console.log('单文件  schedule.js / highlight.js / ui.js（从 .ts 擦类型生成）+ app.js（五段拼回）');
console.log('CSS app.css: ' + kb(cssSrc.length) + ' → ' + kb(css.length));
