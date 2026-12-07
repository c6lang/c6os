> **已归档（2026-12-07）**：ppTask 事件分派链的一次性反汇编核对与任务派发包（ESP32-S3 WiFi 阶段）。任务已结束，内容仅作追溯；现行文档见仓库根 `README.md` 的文档表。

# ppTask 事件分派机制（打通「TX-done → ppTask」的关键）

> 本文是**独立反汇编核对**的结果（不依赖任何 worker 的结论），
> 目的是确认 objective 要求的那条链到底该怎么接。
> 反汇编对象：`$(IDF)/components/esp_wifi/lib/esp32s3/libpp.a` → `pp.o`。

## 1. 结论（可直接执行）

**不要从端口调用 `lmacProcessTxComplete()`**（历史：200 ms 内必 `TRAP vaddr=00000004`）。
正确做法是：**把 TX-done 事件投递进 ppTask 的队列 `s_wifi_queue`，让 ppTask 自己走到
`lmacProcessTxComplete` 那个 case。**

## 2. 证据链

### 2.1 ppTask 的取事件循环

```
00000074 <ppTask>:
  74: entry  a1, 48
  77: l32r   a2, [.wifi0iram.8+0x4]      ; a2 = &s_wifi_queue（或 pp_task_hdl 相关）
  7a: l32r   a4, [.wifi0iram.8+0x0]
  7d: l32i.n a3, a2, 0
  7f: l32i.n a10, a4, 0
  81: l32i   a3, a3, 64                  ; vtable 偏移 64
  86: callx8 a3                          ; 初始化/attach
  ...
  92: l32i   a5, a2, 0
  96: l32i   a5, a5, 116                 ; vtable 偏移 116
  99: movi   a12, -1                     ; portMAX_DELAY
  9b: or     a11, a1, a1                 ; a11 = &evt（栈上）
  9e: callx8 a5                          ; xQueueReceive(queue, &evt, -1)
```

### 2.2 事件 id → case 的跳转表

```
  ec: l32i.n a10, a1, 0                 ; a10 = evt.id
  ee: movi   a5, 29                     ; 合法 id 上限 = 29
  f0: bgeu   a5, a10, f6                ; if (29 >= id) → 走表
  f3: j      1d8                        ; 否则走默认/丢弃
  f6: l32r   a5, [.wifi0iram.8+0x14]    ; a5 = 跳转表基址（内容为 &.rodata）
  f9: addx4  a5, a10, a5                ; a5 = table + 4*id
  fc: l32i.n a5, a5, 0                  ; 取 case 地址
  fe: jx     a5                         ; 跳过去
```

⇒ **事件 id 取值 0..29，一一对应 30 个 case。**

### 2.3 已确认的 case 及其实参

| case 代码偏移 | 目标函数 | 实参 |
|---|---|---|
| `0x101` | `pp_timer_do_process` | `a10 = a1[4]`（payload） |
| `0x124` | `ppProcessTxQ` | `a10 = 4` |
| `0x13c` | `ppProcTxDone` | `a10 = 1` |
| `0x147` | `ppRxPkt` | — |
| `0x150` | `ppResortTxAMPDU` | `a10 = a1[4]`（字节） |
| `0x15c` | `ppProcessRxPktHdr` | `a10 = a1[4]` |
| `0x167` | `lmacProcessTxTimeout` | — |
| **`0x172`** | **`lmacProcessTxComplete`** | **无参** |

签名核对（IDF 头文件）：
`void lmacProcessTxComplete(void);` —— 见
`components/esp_coex/include/private/esp_coexist_debug.h:115`。
**确实无参**，所以投递时不需要 payload。

### 2.4 TX-done 链（投递成功后会依次执行）

```
ppTask → lmacProcessTxComplete        @ 0x40382ff4（全库唯一调用点 0x4038239d）
       → ppEnqueueTxDone
       → ppProcTxDone                 @ 0x40382b88（dequeue 走 ROM 0x40005940）
       → esf_buf_recycle              @ 0x40385308
         └ 0x40385385 callx8 osi_funcs[44]=_free @0x4038538f → osi_free
```

## 3. 现状：为什么这条链从不执行

端口对**每一条 probe** 都打印 `[td] lmac=0 pp=0`
⇒ `lmacProcessTxComplete` 与 `ppProcTxDone` **一次都没被调用**。
即 **我们从来没有把对应事件 id 投递进 `s_wifi_queue`**。

后果（全部已量化）：
1. 每条 probe 泄漏 **364~432 B**（`[t3] eb=` 步进 `0x1B0`；`[lt] f` 13888→6976 = 16×432）。
2. **AC0 完成位不消**（`idle=16 pre=1`、`qget=1`）。
3. **`rcGetSched` 未附着** ⇒ 无重传、无速率自适应。

## 4. 实现要点

- 投递目标：ppTask 的队列（`s_wifi_queue`，经 `pp_post` 系列封装）。
- 事件 id：**就是跳转表中指向 case `0x172` 的那一项**。
  id 的绝对值可由"逐个尝试 + 观察 `[td] lmac>0`"确定（**只能**这样验证，
  因为跳转表内容需要完整重定位才能静态算出）。
- **投递后必须由 ppTask 在任务上下文里执行**，不能在 ISR 里直接跳（ISR 不得调 windowed 代码）。
- 硬件侧：TX 完成中断/PMD 轮询发现"已完成"时，**只做"投递"这一个动作**。

## 5. 验证判据（不需要目标 AP，发 probe 即可）

1. **`[td] lmac>0` 且 `pp>0`** —— 链真的执行了（最关键）。
2. **`[lt] n=1..200 f=` 持平**（泄漏消失）。
3. **`[t3] eb=` 地址稳定**（复用，而非每步 +0x1B0）。
4. **AC0 完成位消掉**（`idle/pre/qget` 不再卡固定值）。
5. **`rcGetSched` 附着**的可见证据。
6. **`TRAP=0`**，probe 仍 648/648 真发射。
