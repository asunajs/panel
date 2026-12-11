# 重启拍点契约 —— 实验记录

> 2026-12-12 实测。起因：keepalive 上线时发现重启后 next_at 被推走、待采纳期间到点的拍丢失。
> 四项契约全部以 `/tmp` 独立实例实验证实，过程与原始读数如下；实验装置可复跑（`/tmp/beattest/scripts/exp.mjs`，用法见文末）。

## 实验装置

- 独立实例：`/tmp/beattest`，面板二进制取当前 release 构建，端口 8899，与生产实例隔离。
- 实验插件 `beattest`：三条定时任务，处理器往标记文件追加 `start/end` 行。
  - `every20`：`@every 20s`，处理器**故意睡 6 秒**（给「执行中重启」留窗口），默认补跑。
  - `cron20`：`*/20 * * * * *`（秒级 cron 表达式），瞬发。
  - `every30`：`@every 30s`，同样睡 6 秒，注册时声明 `{catchUp: false}`（不补跑对照组）。
- 取证：`runs` 表（面板记账）+ 标记文件（处理器真实起止）。
- 重启方式：对面板进程 `SIGKILL`（模拟崩溃，比 SIGTERM 更严）。

## 契约 ①：重启不改变下一拍时间 —— **成立**

过程：跑 2 拍 → 记两条任务的 `next_at` → SIGKILL → 重启 → 再读。

    E1 before: { e: '1797005760058', c: '1797005760000' }
    E1 after:  { e: '1797005760058', c: '1797005760000' }
    beats before/after restart: 3 → 3

`@every` 与 cron 表达式两种任务的 next_at 重启前后**逐毫秒一致**，拍数无重复无丢失。
机制：注册路径 `restore_saved_beat`（库里 `next_at` 在 7 天补跑窗口内原样恢复）。

## 契约 ③：即将执行时重启，错过时间依然补跑 —— **成立**

过程：等 `next_at` 进入 4 秒窗口内 SIGKILL（拍还没来得及跑）→ 重启。

    runs（节选）：
    1 cron20  ok  00:17:00
    2 every20 ok  00:17:00   ← 错过的这一拍，重启后照跑
    3 every20 ok  00:17:20

机制：同上，恢复出的过去时刻会被 fire_due 当「到点了」执行。

## 契约 ②：执行过程中重启，被打断的拍补跑一次 —— **成立**

过程：等到 `every20:start` 出现（处理器睡 6 秒的窗口内）SIGKILL → 重启。

    runs：
    1 cron20   error 00:16:00   ← 被杀的那次，收尸记账为失败
    2 every20  ok    00:16:00   ← 补跑：中断的那拍重跑一次
    3 cron20   ok    00:16:20   ← 计划内的下一拍，不受影响

语义：启动时收尾 stale-running（runs 表还挂 running 的），把任务清单交给调度器；
注册落地后入队补跑一次（runs 记一条新的）。**默认补跑**；任务注册时声明
`{catchUp: false}` 则不补（只记 error）。

⚠ 补跑 = 重跑被打断的动作。对幂等任务（签到、refreshSession 续期）无害；
**不可逆动作（发短信、下单）的插件必须自己声明 `catchUp: false`**，否则宿主重启
会导致重复执行。

## 契约 ④：`catchUp: false` 按任务关闭补跑 —— **成立**

过程：让 `every20`（默认）与 `every30`（`catchUp:false`）同时处于睡眠执行窗口，SIGKILL → 重启。

    runs：
    1 cron20   error 00:45:40
    2 every20  error 00:45:40
    3 every30  error 00:45:40
    4 every20  ok    00:45:40   ← 默认任务：中断的拍立刻补跑
    5 cron20   running …
    标记 starts：every20 1→2（补了），every30 1→1（没补）

范围：`catchUp:false` 跳过「过去的那一拍」的恢复与中断补跑；未来的 next_at 照常恢复
（契约 ① 不受影响）。典型受益者：秒杀、场次类固定窗口任务——错过的窗口补跑必失败。

## 结论

| 契约 | 结果 |
|---|---|
| ① 重启不影响下一拍时间 | 成立（逐毫秒不变） |
| ② 执行中重启 | **默认补跑一次**；`catchUp:false` 可关 |
| ③ 即将执行时重启 | 错过的拍补跑一次（7 天补跑窗口把关） |
| ④ `catchUp:false` 按任务关闭补跑 | 成立；只影响过去的拍 |

相关修复：`7ecb10e`（采纳后补回那一拍）、`1c740a6`（恢复插件建议时保拍）、`63c6d6e`
（删除从未实现的 missed 记账）、中断补跑与 `catchUp` opt（本次）。

## 复跑

```bash
node /tmp/beattest/scripts/exp.mjs E1   # 或 E2 / E3 / E4
```

装置与编排脚本在 `/tmp`（重启即失）；如需长期保留，把 `beattest` 插件与 `exp.mjs` 拷进仓再跑。
