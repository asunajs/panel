#!/usr/bin/env node
/// 插件 import 的每个 host 符号，必须在 `host.mjs` 里真的存在。
///
/// 为什么要有它（2026-12-09 群反馈）：`http_fetch` 在 12-07「删掉同步桥」时删了，
/// 但货架上的 quark 0.3.0 还在 `import { http_fetch } from './panel-host.mjs'`，
/// 而清单写着 `min_panel: 0.10.0` —— 用户从商店装上，一加载就
/// `SyntaxError: does not provide an export named 'http_fetch'`，
/// 报的是 node 的语法错，看不出是面板删了 API。
///
/// 判据：`<插件>/panel-host.mjs` 的 `export { a, b, c }` 与 `export default` 之外，
/// 插件源码里 `import { … } from './panel-host.mjs'` 的每个名字都得在里面。
/// 扫的是**货架里能装到的产物**（本地单文件插件 + 各插件仓的 dist），不只面板仓。
///
/// 用法：
///   node scripts/check-plugin-host-exports.mjs          # 报告
///   node scripts/check-plugin-host-exports.mjs --strict # 门禁用：有缺就红
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PARENT = dirname(ROOT);
const STRICT = process.argv.includes('--strict');

/// host.mjs 顶层提供的键（`  name: …` 形式）。
function hostKeys(file) {
  if (!existsSync(file)) return null;
  const s = readFileSync(file, 'utf8');
  const i = s.indexOf('export function createHost');
  const seg = i >= 0 ? s.slice(i, i + 12000) : s;
  const keys = new Set();
  for (const m of seg.matchAll(/^ {2}([a-zA-Z_][a-zA-Z0-9_]*):/gm)) keys.add(m[1]);
  // 别名：`log` 是 info 的别名，插件 import 它也要认。
  for (const m of seg.matchAll(/^ {2}([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*/gm)) keys.add(m[1]);
  return keys;
}

/// 一个 .js/.ts/.mjs 里从 panel-host 具名导入了什么。
/** 插件源码里还在**用**已删除的网络 op 吗（host.fetch / ws_open 这类调用点）。
 *  与「import 了不存在的导出」是两类错：前者可能还没 import 就先用，一样装上去就挂。 */
function removedNetworkUses(file) {
  const s = readFileSync(file, 'utf8');
  const hits = [];
  for (const m of s.matchAll(/\b(host|panelHost)\.(fetch|ws_open|ws_send|ws_recv|ws_close)\s*\(/g)) {
    hits.push('host.' + m[1] + '()');
  }
  return [...new Set(hits)];
}

function importedNames(file) {
  const s = readFileSync(file, 'utf8');
  const out = [];
  for (const m of s.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"][^'"]*(?:panel-host|panel:host)[^'"]*['"]/gs)) {
    for (const raw of m[1].split(',')) {
      const n = raw.trim().split(/\s+as\s+/)[0].trim();
      if (n) out.push(n);
    }
  }
  return out;
}

function walk(dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (name === 'node_modules' || name === '.git' || name === 'target') continue;
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, out);
    // .d.ts 是类型声明（describe 的是契约，不是运行的代码），不扫
    else if (/\.(m?js|ts)$/.test(name) && !name.endsWith('.min.js') && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const hostFile = join(ROOT, 'tools/runner/host.mjs');
const keys = hostKeys(hostFile);
if (!keys || keys.size === 0) {
  console.log('✗ 读不到 tools/runner/host.mjs 的导出面');
  process.exit(STRICT ? 1 : 0);
}
console.log(`host.mjs 提供 ${keys.size} 个符号`);

// 扫的地方：面板仓的 plugins/ + 同级各插件仓 + 单文件货架仓
const roots = [
  join(ROOT, 'plugins'),
  join(PARENT, 'panel-single-plugins'),
  join(PARENT, 'panel-plugins', 'mcloud-plugin'),
  join(PARENT, 'panel-plugins', 'mgmusic-plugin'),
  join(PARENT, 'panel-plugins', 'yangshipin'),
  join(PARENT, 'panel-plugins', 'panel-store'),
  join(PARENT, 'panel-plugins', 'cmcc-plugin'),
].filter((d) => existsSync(d));

let bad = 0;
let scanned = 0;
for (const root of roots) {
  for (const f of walk(root)) {
    const names = importedNames(f);
    const uses = removedNetworkUses(f);
    if (!names.length && !uses.length) continue;
    scanned += 1;
    const missing = [...new Set(names)].filter((n) => !keys.has(n));
    if (missing.length || uses.length) {
      bad += 1;
      console.log(`  ✗ ${f.replace(ROOT + '/', '').replace(PARENT + '/', '')}`);
      if (missing.length) console.log(`      import 了 host.mjs 没有的: ${missing.join(', ')}`);
      if (uses.length) {
        console.log(`      还在用已删除的网络 op: ${uses.join(', ')}`);
        console.log('      改成插件自己的网络：await fetch(...)（node 内置）/ WebSocket（node 22+ 内置）');
      }
    }
  }
}

if (scanned === 0) {
  console.log('  ↷ 没扫到任何 import panel-host 的插件（跳过）');
  process.exit(0);
}
if (bad === 0) {
  console.log(`ok: ${scanned} 个插件文件，import 的符号全部存在`);
  process.exit(0);
}
console.log(`\n红: ${bad} 个文件 import 了 host.mjs 不存在的符号 —— 装上去一加载就 SyntaxError`);
console.log('修法：插件改成 await fetch(...) 之类的现有 API，或面板侧补上这个导出（要一起更新 docs/host-api.md）');
process.exit(STRICT ? 1 : 0);