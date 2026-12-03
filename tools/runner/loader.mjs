// 让 `import host from 'panel:host'` 在 Node 里也成立。
//
// 面板的插件都这么写（LLRT 里由 rquickjs 的模块解析器提供）。Node 不认这个裸 specifier，
// 所以 runner 用 module.register() 装一个 resolve 钩子，把它指到同目录的 host.mjs。
//
// 用 --import 注册（Node >= 20.6），不依赖任何第三方包。

import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const HOST = pathToFileURL(new URL('./host.mjs', import.meta.url).pathname).href;

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'panel:host') {
    return { url: '${HOST}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);
