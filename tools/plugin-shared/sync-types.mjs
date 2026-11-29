// 同步面板仓契约到本仓，供离线类型检查；--check 逐字节比较。
// 副本包括 PanelUI、panel:host、LLRT node 类型、tsconfig 与手机号泄露门禁。
// node scripts/sync-types.mjs          写入副本
// node scripts/sync-types.mjs --check  校验副本与真源一致
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'types/panel-ui.d.ts');
// 面板仓路径优先取 PANEL_REPO_DIR，否则探测相邻目录。
const CANDIDATES = [
  process.env.PANEL_REPO_DIR,
  join(ROOT, '..', '..', 'panel-llrt'),
  join(ROOT, '..', 'panel-llrt'),
].filter(Boolean);

const FILES = [
  { from: 'web/ui.d.ts', to: 'types/panel-ui.d.ts' },
  { from: 'tools/plugin-shared/tsconfig.webui.base.json', to: 'tsconfig.webui.base.json' },
  { from: 'tools/plugin-shared/panel-host.d.ts', to: 'types/panel-host.d.ts' },
  { from: 'tools/plugin-shared/node-llrt.d.ts', to: 'types/node-llrt.d.ts' },
  { from: 'tools/plugin-shared/tsconfig.node.base.json', to: 'tsconfig.node.base.json' },
  // 手机号泄露门禁也是同步副本，不在插件仓单独修改。
  { from: 'tools/plugin-shared/check-phone-leak.mjs', to: 'scripts/check-phone-leak.mjs' },
];

const check = process.argv.includes('--check');
let bad = 0;

for (const f of FILES) {
  const src = CANDIDATES.map((d) => join(d, f.from)).find((p) => existsSync(p));
  const dest = join(ROOT, f.to);

  if (!src) {
    console.error('找不到面板仓的 ' + f.from);
    console.error('提示：用 PANEL_REPO_DIR=<面板仓路径> 指一下（试过：' + CANDIDATES.join(' / ') + '）');
    process.exit(2);
  }

  const want = readFileSync(src, 'utf8');
  const have = existsSync(dest) ? readFileSync(dest, 'utf8') : '';

  if (check) {
    if (have !== want) {
      console.error('✗ ' + f.to + ' 与面板的 ' + f.from + ' 不一致 —— 跑 `node scripts/sync-types.mjs`');
      bad += 1;
    }
    continue;
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, want);
  console.log('ok: ' + f.from + ' → ' + f.to);
}

if (check) {
  if (bad === 0) console.log('ok: 面板契约副本与真源一致（' + FILES.length + ' 份）');
  process.exit(bad === 0 ? 0 : 1);
}
