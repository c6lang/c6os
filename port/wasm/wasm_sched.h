#ifndef C6OS_WASM_SCHED_H
#define C6OS_WASM_SCHED_H

/* port/wasm 的协作式任务面（P2 最小集）。
 * 语义沿用 c6os/task.h：prio 越小越高，delay 以 tick 计，exit 后任务不再运行。
 * 与 kernel/task.c6 不同点：不依赖 LxRegs / 原生栈切换，任务函数跑完一段
 * （return 或 yield）就把 CPU 交回调度循环。 */

#include "c6os/types.h"

#define WASM_TASK_FREE   0
#define WASM_TASK_READY  1
#define WASM_TASK_RUNNING 2
#define WASM_TASK_BLOCKED 3
#define WASM_TASK_DEAD   4

typedef void (*WasmTaskEntry)(void *);

int  wasm_task_create(const char *name, WasmTaskEntry entry, void *arg,
                      u32 prio, u32 stack_size);
void wasm_task_yield(void);
void wasm_task_delay(u32 ticks);
void wasm_task_exit(void);
u32  wasm_task_self(void);
u32  wasm_task_count(void);
u32  wasm_task_state(u32 idx);
/* 由 wasm_task_create 返回的 id 反查任务槽号（0=未找到）；P3 用登记模块任务。 */
u32  wasm_task_slot_of(int id);

#endif /* C6OS_WASM_SCHED_H */
