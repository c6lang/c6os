/* wifi_win2.h —— "宽 retw"单元（wifi_win2.c）与 wifi_glue.c 共享的
 * ETS 定时器槽布局。定义只放在这里，两侧编译单元必须看到逐字段一致的布局。
 *
 * 为什么要有独立文件：这些函数处在"任务切走 → 切回"的恢复点上，返回必须
 * 用宽 `retw`（它会走窗口欠载处理，把祖先帧从栈里填回来）。gas 默认把
 * `retw` 收窄成 `retw.n`，而窄格式**不做欠载检查** —— 窗口不在寄存器里时
 * 直接 IllegalInstruction（真板：cause=0、pc=s3_ets_timer_dispatch+0xba
 * 的 `retw.n`）。wifi_glue.c 太大，整体加 -Wa,--no-transform 会让 gas 不再
 * 做分支松弛、编译器直出的窄分支（bnez.n 等）一旦越界就汇编报错，所以只把
 * 需要宽 retw 的函数搬到 wifi_win2.c 单独编。
 */
#ifndef C6OS_PORT_S3_WIFI_WIN2_H
#define C6OS_PORT_S3_WIFI_WIN2_H

/* 定义在 wifi_glue.c（非 static，供 wifi_win2.c 的 dispatch 遍历）。 */
#define S3_ETS_TIMER_MAX 32u

typedef struct {
    void *t;
    void (*fn)(void *);
    void *arg;
    u32 expire;      /* tick 绝对截止；0=未 armed */
    u32 period;      /* tick 周期；0=一次性 */
    u8 active;
} S3EtsTimer;

extern S3EtsTimer s3_ets_timers[S3_ETS_TIMER_MAX];

#endif /* C6OS_PORT_S3_WIFI_WIN2_H */
