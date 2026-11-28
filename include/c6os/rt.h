#ifndef C6OS_RT_H
#define C6OS_RT_H

#include "c6os/types.h"

/* 实时性统计（见 docs/design/rt-o1-latency.md §7）。
 *
 * 所有数值都是 port_cycles() 的原始计数：S3=CCOUNT@40MHz、x86=TSC、
 * risc6=rdcycle（1 指令=64 cycle）、host=rdtsc。跨平台只比较同口径的
 * 比值/上界，不做 ns 换算。
 *
 * 关闭办法：-DC6OS_RT_STATS=0。关闭后所有打点编译为空，零开销。 */

#define OS_RT_PICK_MAX     0u   /* 调度决策最坏周期 */
#define OS_RT_PICK_SCAN    1u   /* 最近一次 pick 扫描的节点数（O(1) 应恒为 0） */
#define OS_RT_SWITCH_MAX   2u   /* 切换最坏周期 */
#define OS_RT_WAKE_MAX     3u   /* 唤醒 -> 首次运行最坏周期 */
#define OS_RT_WAKE_LAST    4u   /* 最近一次唤醒延迟 */
#define OS_RT_IRQOFF_MAX   5u   /* 最长关中断周期 */
#define OS_RT_IRQOFF_LAST  6u   /* 最近一次关中断周期 */
#define OS_RT_TICK_MAX     7u   /* 最长 tick 间隔 */
#define OS_RT_TICK_LAST    8u   /* 最近一次 tick 间隔 */
#define OS_RT_N            9u

/* 清零全部统计并打开采样。 */
void os_rt_reset(void);
/* which = OS_RT_*；越界返回 0。 */
u64 os_rt_stat(u32 which);
/* 运行期开关：0 停止更新（已有数值保留），非 0 继续。 */
void os_rt_enable(u32 on);
u32 os_rt_enabled(void);

#endif
