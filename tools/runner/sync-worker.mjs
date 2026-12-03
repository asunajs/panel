// 同步桥的 worker 侧：主线程阻塞在 Atomics.wait 上，这里做真正的异步 HTTP。
//
// 为什么要这么绕：Node 没有「阻塞等一个 Promise」的官方办法，而插件里有同步 API
// （host.http_fetch / host.sqlite_*_sync / host.ws_recv —— mcloud 那一族靠它们把面板
// 的同步接口用起来）。worker_threads + SharedArrayBuffer 是标准做法：
//   主线程 postMessage → Atomics.wait（让出 CPU 但不返回）→ worker 写结果 → notify。

import { parentPort, workerData } from 'node:worker_threads';

const { sab, base, token } = workerData;
// 头部 3 个 Int32：[0]=序号（0 表示还没写），[1]=字节数，[2]=状态（1=ok，2=失败）
const header = new Int32Array(sab, 0, 3);
const data = new Uint8Array(sab, 12);
const enc = new TextEncoder();

async function call(op, payload) {
  const r = await fetch(base + '/api/_runner/' + op, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-runner-token': token },
    body: JSON.stringify(payload ?? {}),
  });
  return { ok: r.ok, text: await r.text() };
}

parentPort.on('message', async (msg) => {
  const { seq, op, payload } = msg;
  let status = 1;
  let text = '';
  try {
    const res = await call(op, payload);
    text = res.text;
    if (!res.ok) status = 2;
  } catch (e) {
    status = 2;
    text = JSON.stringify({ ok: false, error: String((e && e.message) || e) });
  }
  const bytes = enc.encode(text);
  const n = Math.min(bytes.length, data.length);
  data.set(bytes.subarray(0, n));
  Atomics.store(header, 1, n);
  Atomics.store(header, 2, status);
  Atomics.store(header, 0, seq);
  Atomics.notify(header, 0);
});
