#ifndef C6OS_TICK_H
#define C6OS_TICK_H

#include "c6os/types.h"

/* 内核 tick（M2）。目标机由 TIMG0 中断推进；host 测试用 os_tick_advance。 */
u64 os_tick_get(void);
void os_tick_advance(u32 n);
u32 os_tick_hz(void);
u64 os_ms_to_ticks(u64 ms);
u64 os_ticks_to_ms(u64 ticks);

/* ---- 中断下半部（C6OS_TICK_SPLIT=1 时启用）----------------------------
 * ISR 里只 os_bh_raise()，超时/软定时器在任务上下文的安全点 os_bh_run()。
 * 见 docs/design/rt-o1-latency.md §6.3。 */
#define OS_BH_TIMEOUT 0x1u
#define OS_BH_TIMER   0x2u
void os_bh_raise(u32 bits);
u32  os_bh_pending(void);
void os_bh_run(void);

#endif
