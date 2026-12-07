// 同步桥的主线程侧：把「异步调面板」变成插件眼里的**同步函数**。
//
// 用法：const bridge = createSyncBridge({ base, token }); bridge.call('http_fetch', {...})
//
// 限制：一次结果最多 8 MB（超了明确报错，不截断 —— 截断的 JSON 比报错更难查）。

import { Worker } from 'node:worker_threads';

const HEADER = 12; // 3 个 Int32
const DATA = 8 * 1024 * 1024;

export function createSyncBridge({ base, token, timeoutMs = 60_000 }) {
  const sab = new SharedArrayBuffer(HEADER + DATA);
  const header = new Int32Array(sab, 0, 3);
  const data = new Uint8Array(sab, HEADER);
  const dec = new TextDecoder();
  const worker = new Worker(new URL('./sync-worker.mjs', import.meta.url), {
    workerData: { sab, base, token },
  });
  // worker 崩了要让主线程醒来，否则会一直卡在 Atomics.wait 上
  worker.on('error', () => {
    Atomics.store(header, 2, 2);
    Atomics.store(header, 0, 1);
    Atomics.notify(header, 0);
  });

  let seq = 0;
  return {
    call(op, payload) {
      seq += 1;
      Atomics.store(header, 0, 0);
      Atomics.store(header, 1, 0);
      worker.postMessage({ seq, op, payload });
      const waited = Atomics.wait(header, 0, 0, timeoutMs);
      if (waited === 'timed-out') {
        throw new Error(`同步调用 ${op} 超时（${timeoutMs} ms）`);
      }
      const n = Atomics.load(header, 1);
      const status = Atomics.load(header, 2);
      if (n >= data.length) {
        throw new Error(`同步调用 ${op} 的结果超过 ${DATA / 1024 / 1024} MB，没法经同步桥带回`);
      }
      const text = dec.decode(data.subarray(0, n));
      if (status !== 1) {
        let why = text;
        try {
          const v = JSON.parse(text);
          why = v.error || v.detail || text;
        } catch {}
        throw new Error(why);
      }
      // 和 host.mjs 的异步 call() 一个口径：面板回的是 {ok,value}，插件要的是 value。
      // 不解包的话，插件拿到 {ok:true,value:{body:…}} 而 llrt 那边是 {body:…} ——
      // 同一份插件代码在两个运行时下形状不同（2026-12-07 mgmusic「响应形状异常」）。
      const v = JSON.parse(text);
      return v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, 'value')
        ? v.value
        : v;
    },
    close() {
      void worker.terminate();
    },
  };
}
