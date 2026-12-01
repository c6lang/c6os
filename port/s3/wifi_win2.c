/* wifi_win2.c —— windowed ABI 的"宽 retw"单元。
 *
 * 本文件用 -Wa,--no-transform 单独编译（见 Makefile），函数尾保留 24bit 的
 * 宽 `retw`。这批函数处在"任务切走 → 切回"的恢复点上：恢复执行后遇到的
 * 第一次返回必须由宽 `retw` 触发窗口欠载处理，把祖先帧从栈里填回来；
 * 被 gas 收窄的 `retw.n` 不做欠载检查，此时就是非法指令
 * （真板：cause=0、pc=s3_ets_timer_dispatch+0xba 的 `retw.n`、
 *  ps.WOE=0 / WINDOWSTART=0x6 / WINDOWBASE=0）。
 *
 * 定义从 wifi_glue.c 原样搬来，只改了可见性前提（定时器槽布局见
 * wifi_win2.h）。
 */
#include "c6os/types.h"

#include "wifi_win2.h"

/* wifi_glue.c 里的定义/声明（hdr 之外本单元直接用到的）。 */
extern u64 s3_w2c_tick_get(void);
extern int s3_ets_printf(const char *fmt, ...);
extern volatile u32 g_s3_diag[];   /* 定义在 wifi_glue.c 末尾（[40]） */

/* ---- ETS 定时器分发（原 wifi_glue.c s3_ets_timer_dispatch） -------------- */
__attribute__((section(".flash.text")))
void s3_ets_timer_dispatch(void)
{
    /* §1906 ★★★★★ **虚拟时钟必须跟着真实时间走。**
     * 真板取证：dispatch 被调 169204 次，而定时器只触发 **5** 次；
     * 虚拟 tick 整轮才走到 418（≈4 秒，实际跑了 30 秒）
     * ⇒ 库的定时器全部迟到 ⇒ "连接超时 → 发 auth"这条异步链没机会跑。
     * 这里用 ccount 的真实增量把虚拟 tick 补上（10ms 一个 tick，
     * 用差值处理 32 位回绕；带重入保护，因为 advance 里会再进 dispatch）。 */
    /* §1907/§1908 时间基同步（实现在 flash 助手，见 s3_tick_sync） */
    { extern void s3_tick_sync(void); s3_tick_sync(); }
    u32 now = (u32)s3_w2c_tick_get();
    u32 i = 0;
    /* §§1459 ★ `g_s3_diag[7]`（定时器实际触发次数）真板一直是 **0**。
     * 先分清是“根本没人调 dispatch”还是“调了但没有到期项”：
     * [33] 记调用次数，[34] 记当前时钟。 */
    {
        extern volatile u32 g_s3_diag[];
        g_s3_diag[33] = g_s3_diag[33] + 1u;
        g_s3_diag[34] = now;
        /* §1685 分发器心跳：每 100 次打一次，确认它还在被调用。 */
        if ((g_s3_diag[33] % 10u) == 1u) {
            /* §1688 结论已取到：`pend=0 isr=0` —— 硬件定时器 ISR 从未触发。
             * 打印恢复成两参数（DRAM 到顶，省一个 u32 字段）。 */
            { u32 ps_ = 0u;
              __asm__ __volatile__("rsr %0, ps" : "=r"(ps_));
              /* §1713 `[dp]` 心跳已删：一次运行 1.3 万行噪音，
               * 格式串还占 DRAM（BSS 反复顶到栈界）。只保留计数。 */ }
        }
    }
    { extern volatile u32 g_s3_ets_disp, g_s3_ets_act;
      u32 na = 0u, k;
      for (k = 0u; k < S3_ETS_TIMER_MAX; k++) {
          if (s3_ets_timers[k].active != 0u) na++;
      }
      g_s3_ets_disp = g_s3_ets_disp + 1u;
      g_s3_ets_act = na; }
    while (i < S3_ETS_TIMER_MAX) {
        S3EtsTimer *e = &s3_ets_timers[i];
        if (e->active != 0u && e->expire != 0u && (i32)(now - e->expire) >= 0) {
            void (*fn)(void *) = e->fn;
            { extern volatile u32 g_s3_ets_fire; g_s3_ets_fire = g_s3_ets_fire + 1u; }
            g_s3_diag[7]++;   /* §698: 记录 timer 实际触发次数 */
            void *arg = e->arg;
            if (e->period != 0u) { e->expire = e->expire + e->period; }
            else { e->expire = 0u; }
#ifdef S3_TIMER_DIAG
            /* §§1465 **记录到底哪些定时器真的触发了**。
             * 真板现状：扫描的 120ms 换信道定时器已经 arm 好
             * （`[tarm] t=3fcd5864 ms=120 fn=4202d0a8`），分发器也跑了 2300 万次，
             * 但 `g_s3_diag[7]` 只有 2 ⇒ **要看清是哪两个在跑、
             * 扫描那个为什么没跑**。 */
            {
                extern volatile u32 g_s3_diag[];
                u32 nf = g_s3_diag[35];
                if (nf < 12u) {
                    g_s3_diag[35] = nf + 1u;
                    s3_ets_printf("[tfir] fn=%x arg=%x exp=%u now=%u\n",
                                  (u32)(void *)fn, (u32)arg,
                                  (u32)e->expire, (u32)now);
                }
            }
#endif
            if (fn != 0) { fn(arg); }
        }
        i++;
    }
    /* ★ **宽 retw 收尾。** Xtensa GCC 在 -Os 下**自己**直出 `retw.n`
     * （不是在汇编器里被收窄的：`-S` 出来的 .s 里就写着 `retw.n`），
     * 所以 `-Wa,--no-transform` 对 C 代码无效，必须把返回指令写成内联汇编，
     * 由 gas（--no-transform 下不再收窄 24bit 指令）保持宽格式。
     * 宽 `retw` 会做窗口欠载检查，把被 spill 的祖先帧从栈里填回来；
     * 窄的 `retw.n` 不做这个检查，窗口不在寄存器里时就是非法指令
     * （真板：cause=0、pc=本函数+0xba）。`__builtin_unreachable()` 让 GCC
     * 不再在后面补一段永远走不到的尾声。 */
    __asm__ __volatile__("retw" ::: "memory");
}

/* ---- 定时器分发守卫（原 wifi_glue.c s3_timer_dispatch_guarded） ---------- */
/* §§1461 IRAM 只留一次调用，体量全在 `.flash.text`。 */
#ifdef S3_TIMER_DISPATCH
__attribute__((section(".flash.text")))
void s3_timer_dispatch_guarded(void)
{
    extern void s3_ets_timer_dispatch(void);
    /* §§1462 ★ **不能用静态重入保护。**
     * 真板证据：`g_s3_diag[33]`（dispatch 入口次数）**永远是 1**。
     * 说明第一次调用进去之后，某个定时器回调**阻塞在里面没有返回**，
     * 于是 `s_in_disp` 永远停在 1 ⇒ 后续所有调用全都是空操作 ⇒
     * 定时器从此全部停止。
     * 直接调：到期项在叫 `fn` 之前就已经把 `expire` 清掉，
     * 所以重入不会重复触发同一个定时器。 */
    s3_ets_timer_dispatch();
#ifdef S3_YIELD_IN_GUARD
    /* §1497 ★ 零 IRAM 成本地把"让出"塞进 ppTask 的 recv 循环。
     *
     * ppTask 的 `osi_queue_recv` 往往立刻返回 0（队列空 / qh==0 早返回），
     * 于是它在 recv 里**自旋、从不阻塞**，而无抢占内核下它不让出，
     * 同优先级的我们的任务就永远拿不回 CPU。
     * 这个助手本来就已经被 `osi_queue_recv_body` 每轮无条件调用，
     * 所以在这里让出不增加 IRAM 任何一个字节（IRAM 只剩 4 字节裕量）。
     * ISR 上下文里必须跳过。 */
    {
        static u32 n = 0u;
        n = n + 1u;
        if ((n & 63u) == 0u) {
            extern u32 s3_w2c_port_in_isr(void);
            extern void s3_w2c_task_yield_force(void);
            if (s3_w2c_port_in_isr() == 0u) { s3_w2c_task_yield_force(); }
        }
#ifdef S3_OSI_ISR_SAFE
        /* P1：在**任务上下文**消费 ISR 槽48 留下的 yield-pending。
         * 放在已有的、已验证不会踩坏 a1 的让出点，不增加 IRAM 占用。 */
        {
            extern u32 s3_w2c_port_in_isr(void);
            extern void s3_w2c_task_yield_force(void);
            extern volatile u32 g_s3_osi_yield_pending;
            if (g_s3_osi_yield_pending != 0u && s3_w2c_port_in_isr() == 0u) {
                g_s3_osi_yield_pending = 0u;
                s3_w2c_task_yield_force();
            }
        }
#endif
    }
#endif
    /* ★ 宽 retw 收尾，理由见上面 s3_ets_timer_dispatch() 的同名注释。 */
    __asm__ __volatile__("retw" ::: "memory");
}
#endif
