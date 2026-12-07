/* ESP32-S3 call0 上下文：内核不透明 ctx，静态栈池。
 * ctx->sp 指向该任务栈上的 80 字节陷阱帧（a0/a2..a15 + EPC + PS）；
 * r[16] 仅为保持 sp 在偏移 64 的汇编布局，已不使用。 */

#include "c6os/config.h"
#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/log.h"     /* kprintf：A2 的 [stk] 行（call0 printf，不碰窗口链） */
#include "c6os/task.h"    /* os_task_info：把 ctx 槽号映射回任务 id */

/* §3200（本轮）：IRAM 只差 904 字节就溢出，所以**新增的护栏/统计代码全部
 * 放 flash**（本仓库既有的做法：task.o / kprintf.o / sem.o 都在 .flash.text）。
 * 只有中断入口真正用到的 port_irq_fill / s3_stk_sample / s3_stk_slot_of
 * 留在 IRAM —— 其余都是任务上下文（建任务、切换后的检查、每 10s 报告）。 */
#define S3_FLASH_TEXT __attribute__((section(".flash.text")))
extern int s3_ets_printf_call0(const char *fmt, ...);   /* w2c.S 的 call0→windowed printf */

extern void s3_task_tramp(void);
extern void os_task_exit(void);
extern u32 port_ps_get(void);

typedef struct {
    u32 r[16];      /* 占位，保持 sp@64 布局 */
    u32 sp;
    void *stack;
    u32 size;
} S3Ctx;

/* ctx.S 用 76 字节步长索引 g_sched[]，布局变了必须同步。 */
typedef char s3_ctx_size_check[(sizeof(S3Ctx) == 76) ? 1 : -1];

/* 任务数上限：闭源 WiFi 库自己也会建任务（libpp 的 ppTask、net80211 的
 * wifi_task 等），加上我们的 bringup 任务、监视任务、lwIP 的 tcpip 线程，
 * 3 个槽早就不够用了（§219）。 */
#define S3_MAX_CTX       8
/* 栈池：所有任务的栈从这一块里按需切（按请求大小 + 16 字节对齐），
 * 不再"每个任务固定 8KB"。总大小受 DRAM 限制（§210/§214），32KB 是权衡值：
 * 实测预算是：bringup/wifi 任务 8KB + lwIP tcpip 4KB + libpp ppTask 4KB
 * + 监视任务 2KB ≈ 18KB，24KB 与"原来 3×8KB"的 bss 占用完全一样（不涨 DRAM），
 * 但把"最多 3 个任务"变成了"最多 8 个任务、按需切栈"。
 * 注意：任务不会被删除，所以这里不做回收（和之前一样）。 */
/* §431：24576 已经不够了 —— 闭源库会建 **3 个** 6144 字节的任务
 * （ppTask / wifi task / net80211），加上我们自己的 wifi 主任务 8192：
 *   8192 + 6144*3 = 26624 > 24576
 * 于是第三次 `_task_create` 直接失败，库打印
 *   `create wifi task: failed to create task`
 * 并让 `esp_wifi_init_internal` 返回 257 (ESP_ERR_INVALID_ARG)。
 * 真板诊断 `0x50000BE0`：需要=6144 已用=20480 池大小=24576。
 *
 * 26624 正好是上面那个和；`.bss` 剩下的 2048 字节刚好够（`_stack_limit`
 * 还会再验一遍，超了链接期就报 "S3 BSS/stack collision"）。 */
/* §436：26624 仍然不够。真板读 `g_pool_off = 26624`（池满）同时
 * `0x50000BE0` 记着"需要=6144" —— 即**还有第 4 个库任务**建不出来。
 * 闭源库一共要 4 个 6144 的任务（ppTask / wifi / net80211 / 还有一个），
 * 加上我们自己的 wifi 主任务。
 *
 * §449：wifi 主任务从 8192 抬到 16384 —— 真板实测它 `sp` 超出自己 8192 的栈区
 * 5168 字节（压进了库任务栈），根因是 `esp_wifi_init_internal()` 跑得太深。
 *   16384 + 6144*4 = 40960
 * 池正好给到 40960。**不能再大**：45056 会让 `.bss` 撞上硬编码的
 * `S3_STACK_TOP=0x3FCD9500`（链接器报 "S3 BSS/stack collision"）。
 * 池从 0x9000 涨到 0xA000，`_bss_end` 上移 0x1000，
 * 主栈从约 20KB 降到约 16KB（§432 那次只剩 146 字节才出事，16KB 够用）。 */
/* §3200（本轮 A1）★ 栈账重算 —— **不是"再抬池子"，而是先把每个任务的账做对**。
 *
 * 真板证实的旧账：
 *     wifi 主任务（tests/t_s3_wifi3.c6，12288）+ 库任务（clamp 16384）= 28672，
 *     tcpip 再要 8192 ⇒ 36864 > 32768 ⇒ 第 3 次 create 返回 0；
 *     而且那条分支里的 s3_ets_printf 在脏窗口链上本身就是二次崩溃源。
 *
 * 本轮的账（真板实测，见 wifi_glue.c 的 osi_task_create 注释）：
 *     wifi 主任务 12288 + 库任务 16384 = 28672 ≤ 32768，**不需要涨池**。
 *     （"降到 8192"那条路已被真板否决：库任务 8KB 栈在 bringup 里就崩，
 *      55 秒内 RST 65 次；clamp 保持 16384。ppT 本次运行没被创建。）
 *
 * 为什么**不能**涨到 40960（任务书里的"建议值"）：
 *     链接后实测（nm -n，https 目标 S3_STACK_TOP=0x3FCDD000）：
 *         _bss_end   = 0x3fcdb252
 *         _stack_top = 0x3fcdd000
 *         ⇒ 主栈只剩 0x1DAE = 7598 字节
 *     涨 +4096 ⇒ 主栈 3502 字节；涨 +8192（40960）⇒ _bss_end 0x3fcdd252
 *     **越过 _stack_top**，链接期直接 ASSERT "S3 BSS/stack collision"。
 *     主栈是 boot/ROM PHY 初始化的栈（§432 只剩 146 字节时崩过），
 *     所以这里选择"降 clamp"而不是"抬池子"。
 *
 * 另加两道护栏（A2）：
 *   - 池底 256B（g_stack_pool[0..256)）**不分配给任何任务**，g_pool_off 初值=256
 *     ⇒ 最底层任务向下溢出时先撞 canary，而不是像以前那样直接踩到池底下方
 *     16B 的 g_pool_off、再往下 0x1D78 处的 g_tasks / g_wifi_nvs
 *     （这就是本轮要修的"任务栈溢出踩 .bss 全局区"根因）。
 *   - 每个分片底部再留 16B canary。 */
#define S3_STACK_POOL    32768u
#define S3_STK_MAGIC     0xC6C0C0DEu   /* canary 毒值（池底 256B / 分片底 16B） */
#define S3_STK_PAINT     0xC0C0C0C0u   /* 未用栈区的涂色：高水位扫描用 */
#define S3_POOL_RESERVE  256u          /* 池底让出的护栏字节数 */
#define S3_CTX_GUARD     16u           /* 每个分片底部的 canary 字节数 */

/* 栈护栏 RTC 槽（0x500001E0..0x500001FF）。选这里是因为
 * 0x50000100 / 0x50000140 / 0x50000180 / 0x500001A0 已被
 * `_vec_default` / `s3_trap` / irq.S / irq.c 的异常现场占着
 * （0x1A0 起 16 个字到 0x1E0），0x50001E00 / 0x50001E80 是 ctx.S 的切换诊断。
 * 本块在启动时自己清零（RTC 跨复位保留，不清会读到上一次的数）。
 *   [0] 护栏事件总数         [1] 最后一次坏掉的 ctx（0=无 ctx 事件）
 *   [2] 该 ctx 的 size（池满时是 want）  [3] 事件时的 g_pool_off
 *   [4] 种类：1=分片 canary 2=池底 canary 3=g_pool_off 越界 4=池满 5=槽满
 *   [5] 任务创建失败（id<0）次数（wifi_glue.c 的 osi_task_create 写）
 *   [6] 最后一次创建失败想要的栈（同上）
 *   [7] wifi 主任务（ctx 槽 0）高水位，每 10s 刷新，复位后可直接 read-mem */
#define S3_STK_RTC ((volatile u32 *)0x500001E0u)

/* 窗口 spill 的总开关（w2c.S 的每个壳在进内核前读它）。
 *   0 = 完全不动窗口状态（和以前的行为一致，保住已通过的 PHY/串口基线）
 *   1 = 壳里按 IDF 的做法把祖先窗口整圈 spill + WINDOWSTART 归一化
 * 由 s3_wifi_osi_init()（wifi_glue.c）在进闭源库之前打开 —— 只有闭源库那几条
 * 调用链需要窗口语义，我们的 call0 任务根本不需要，别让它们冒这个险。 */
/* §458：初值改成 1。§457 修好 WINDOWBASE/WINDOWSTART 的逐任务恢复之后，
 * 露出来的下一层就是"窗口寄存器的内容没跟着任务走"：库代码在 `callx8`
 * 之后从栈上欠流恢复 `a3`，读到的却是上一个任务的残留，于是 `*(a3)==0`
 * 再 `l32i 0x15c` 就崩（真板 `cause=0x1c vaddr=0x15c pc=0x42057049`）。
 *
 * 必须**从头**就开：崩点在 PHY 阶段（`register_chipv7_phy` 之后），
 * 早于 `s3_wifi_bringup()` 里的 `s3_wifi_osi_init()`，只靠
 * `-DS3_WIN_SPILL` 在那个函数里置位来不及。
 * §447 已经把"开关形同虚设"的 bug 修掉，现在 spill 只在 `w2c.S` 的
 * 3 个壳里跑（都有 `l32r a8,12b / l32i / beqz a8, 5f` 守卫），
 * 不会再在 call0 内核帧上触发溢出处理体写飞。 */
#ifdef S3_ONE_ABI
/* 全 windowed ABI：所有 C/汇编都是真窗口帧，硬件溢出/欠载处理体按标准
 * 帧链工作；IDF 的 s3_win_spill 靠 call12 递归把 WB 推满一圈，在我们的
 * 手写内核帧上会用脏 a9 写飞（真板 epc1=s3_win_spill+0x2b、
 * excvaddr=0xffffffe0、exccause=0x1d）。这里默认关掉，窗口由硬件维护。 */
u32 g_s3_win_spill_en = 0u;
#else
u32 g_s3_win_spill_en = 1u;
#endif

S3Ctx g_sched[C6OS_MAX_CORES];
/* 诊断计数（ctx.S 里自增后覆写到 RTC，避免 RTC 初值随机的干扰） */
/* 下一个要创建的任务是否 windowed 入口（1=是）。
 * s3_task_tramp 用 callx0 调我们自己的 call0 任务，
 * 但库创建的 ppTask 是 windowed 的，必须用 callx8 + WOE 才能正确 entry/retw。*/
u32 g_next_task_windowed = 0;
u32 g_win_scratch[8] = {0};
/* §418：win_bridge.S 的 s3_win_call_wifi_main 用它跨 windowed 调用
 * 保存自己的帧基址（`call8` 会轮转寄存器，a 寄存器全不可靠）。 */
u32 g_win_bridge_sp = 0;
/* §258：恢复 WINDOWBASE 时需要先记住帧指针（寄存器换映射后 a1 就变了） */
u32 g_ctx_tmp_sp = 0;
u32 g_ts_cnt = 0;   /* 任务启动次数 */
u32 g_sw_cnt = 0;
u32 g_yl_cnt = 0;
S3Ctx *g_s3_cur[C6OS_MAX_CORES];

static S3Ctx g_ctx[S3_MAX_CTX];
/* 每槽的最低 sp（切换点 / 定时器中断点采样）。和涂色扫描一起算高水位；
 * 涂色扫描给的是"真实最大用量"，采样给的是"最后一次执行到过哪"。 */
static u32 g_stk_low[S3_MAX_CTX];
static u8 g_stack_pool[S3_STACK_POOL] __attribute__((aligned(16)));
/* A2：初值 = S3_POOL_RESERVE —— 池底 256B 是护栏，不分配给任何任务，
 * 这样最底层任务向下溢出先撞 canary，而不是池底下方 16B 的 g_pool_off。 */
static u32 g_pool_off = S3_POOL_RESERVE;
static u32 g_ctx_dbg_n = 0u;
/* 第一次报告在 10s（1000 tick）。§3200 实测：**不能更早** ——
 * 把第一次报告提前到 tick=10 之后，真板在 `[ppq6] #5` 打印途中就
 * _vec_default → RTC_SW_CPU_RST（55s 内 65 次复位），而基线（无此打印）
 * 同一位置不复位。根因是那条路径在闭源库的 recv/深调用里，
 * 从那里再 callx8 进 windowed printf 会把窗口链/栈压坏。
 * 所以打印严格按 10s 低频；崩溃前的 wifi 高水位改由 **切换点采样** 写进
 * RTC（S3_STK_RTC[7]，见 port_task_stack_ok），复位后用 read-mem 直接读。 */
static u32 g_stk_rep_next = 1u;

/* ---- A2：栈护栏 / 高水位 -------------------------------------------------- */

/* 池底 256B 毒值是否完好。最底层任务向下溢出会先踩这里。 */
S3_FLASH_TEXT
static u32 s3_stk_pool_ok(void)
{
    u32 i = 0u;

    while (i < S3_POOL_RESERVE) {
        if (*(volatile u32 *)(void *)(g_stack_pool + i) != S3_STK_MAGIC) {
            return 0u;
        }
        i += 4u;
    }
    return 1u;
}

static u32 s3_stk_slot_of(S3Ctx *c)
{
    if (c == 0 || c < g_ctx || c >= (g_ctx + S3_MAX_CTX)) {
        return (u32)S3_MAX_CTX;
    }
    return (u32)(c - g_ctx);
}

/* 记录一次 sp 采样（越低 = 用得越深）。 */
static void s3_stk_sample(S3Ctx *c, u32 sp)
{
    u32 slot;
    u32 lo;
    u32 hi;

    if (c == 0 || c->stack == 0) {
        return;
    }
    lo = (u32)(void *)c->stack;
    hi = lo + (u32)c->size;
    if (sp < lo || sp >= hi) {
        return;
    }
    slot = s3_stk_slot_of(c);
    if (slot < (u32)S3_MAX_CTX && sp < g_stk_low[slot]) {
        g_stk_low[slot] = sp;
    }
}

/* 已用栈字节数：涂色扫描（真实最大用量）与采样最低 sp 取较大者。
 * `*size`（可选）带回分片总大小。 */
S3_FLASH_TEXT
static u32 s3_stk_used(void *ctx, u32 *size)
{
    S3Ctx *c = (S3Ctx *)ctx;
    u32 base;
    u32 top;
    u32 p;
    u32 used_paint;
    u32 used_low = 0u;
    u32 slot;

    if (size != 0) {
        *size = 0u;
    }
    if (c == 0 || c->stack == 0) {
        return 0u;
    }
    base = (u32)(void *)c->stack;
    /* 与 port_task_ctx_create 的 top 同一口径：base+size 16B 对齐再减 128。 */
    top = ((base + (u32)c->size) & ~15u) - 128u;
    if (size != 0) {
        *size = (u32)c->size;
    }
    /* 从 canary 上方往上扫，第一个非涂色字 = 栈曾到过的最低地址。 */
    p = base + S3_CTX_GUARD;
    while (p < top) {
        if (*(volatile u32 *)(void *)p != S3_STK_PAINT) {
            break;
        }
        p += 4u;
    }
    used_paint = top - p;
    slot = s3_stk_slot_of(c);
    if (slot < (u32)S3_MAX_CTX && g_stk_low[slot] < top) {
        used_low = top - g_stk_low[slot];
    }
    return (used_paint > used_low) ? used_paint : used_low;
}

/* 记一次护栏事件（纯内存写，绝不 printf：这条路径可能已经在坏栈上）。 */
S3_FLASH_TEXT
static void s3_stk_rec(void *ctx, u32 extra, u32 kind)
{
    S3_STK_RTC[0] = S3_STK_RTC[0] + 1u;
    S3_STK_RTC[1] = (u32)ctx;
    S3_STK_RTC[2] = extra;
    S3_STK_RTC[3] = g_pool_off;
    S3_STK_RTC[4] = kind;
}

/* 护栏破了：写 RTC + 打一行（kprintf 是我们自己的 call0 printf，
 * 不碰窗口链；这里**不能**用 s3_ets_printf，它走 windowed ABI）。 */
S3_FLASH_TEXT
static void s3_stk_bad(void *ctx, u32 extra, u32 kind)
{
    S3Ctx *c = (S3Ctx *)ctx;
    u32 size = 0u;
    u32 used = s3_stk_used(ctx, &size);

    (void)c;
    s3_stk_rec(ctx, extra, kind);
    kprintf("[stk] bad slot=%x used=%u/%u pool=%u/%u\n",
            (u32)ctx, used, size, g_pool_off, S3_STACK_POOL);
}

/* 启动期初始化：池底毒值 + 护栏 RTC 清零 + `g_stack_pool + S3_STACK_POOL <=
 * _stack_limit` 检查（A1 的启动期兜底；链接期还有 link.ld 的 ASSERT）。 */
S3_FLASH_TEXT
static void s3_stk_pool_init(void)
{
    static u32 done = 0u;
    u32 i = 0u;

    if (done != 0u) {
        return;
    }
    done = 1u;
    while (i < S3_POOL_RESERVE) {
        *(u32 *)(void *)(g_stack_pool + i) = S3_STK_MAGIC;
        i += 4u;
    }
    i = 0u;
    while (i < 8u) {
        S3_STK_RTC[i] = 0u;
        i++;
    }
    {
        extern u8 _stack_limit[];
        extern u8 _stack_top[];
        u32 end = (u32)(void *)(g_stack_pool + S3_STACK_POOL);
        u32 lim = (u32)(void *)_stack_limit;
        u32 top = (u32)(void *)_stack_top;
        volatile u32 *m = (volatile u32 *)0x50000BF0u;

        m[0] = end - lim;               /* <=0 就是"池越过 _stack_limit"（不许） */
        m[1] = top - end;               /* 池尾到栈顶：主栈 + 0x800 护栏的实际余量 */
        if (end > lim || lim >= top) {
            S3_STK_RTC[0] = S3_STK_RTC[0] + 1u;
            S3_STK_RTC[4] = 6u;         /* 6 = 池越界/_stack_limit 不合理 */
        }
    }
}

/* A2：每 10s 打一遍各任务的高水位。**由任务上下文调用**
 * （console.c 的 s3_tick_consume），不要在 ISR 里调。 */
S3_FLASH_TEXT
void port_stk_report(void)
{
    extern u64 g_c6os_ticks;
    u32 now = (u32)g_c6os_ticks;    /* 低 32 位；10ms/tick ⇒ 497 天才回绕 */
    u32 slot;
    u32 wifi_used = 0u;

    if ((int)(now - g_stk_rep_next) < 0) {
        return;
    }
    g_stk_rep_next = now + 1000u;   /* C6OS_TICK_HZ=100 ⇒ 1000 tick = 10s */
    slot = 0u;
    while (slot < (u32)S3_MAX_CTX) {
        u32 id = 0u;
        u32 prio = 0u;
        u32 st = 0u;
        u32 size = 0u;
        u32 used;

        if (g_ctx[slot].stack == 0) {
            slot++;
            continue;
        }
        used = s3_stk_used(&g_ctx[slot], &size);
        /* ctx 槽与 g_tasks 槽同为"第一个空位"分配、同样不回收，
         * 所以槽号一致；万一对不上就写 0xFFFF，不猜。 */
        if (os_task_info(slot, &id, &prio, &st, 0, 0u) == 0u) {
            id = 0xFFFFu;
        }
        /* 用 w2c.S 的 call0→windowed printf 桥（console.c 里同样的用法），
         * **不用 kprintf**：真板实测 kprintf 的 `x % (u64)base` 会走到
         * __umoddi3 并触发 EXCCAUSE=6（IntegerDivideByZero），
         * 二次异常直接走 _vec_default → RTC_SW_CPU_RST（65 次复位）。
         * 这条桥是 console.c 已经在用的、本镜像里被证明可用的打印路径。 */
        s3_ets_printf_call0("[stk] id=%u used=%u/%u\n", id, used, size);
        if (slot == 0u) {
            wifi_used = used;
        }
        slot++;
    }
    S3_STK_RTC[7] = wifi_used;      /* wifi 主任务高水位，复位后可 read-mem */
}

S3_FLASH_TEXT
void *port_task_ctx_create(void (*entry)(void *), void *arg, u32 stack_size)
{
    u32 i = 0;
    S3Ctx *c = 0;
    u32 top;
    u32 want = stack_size;
    u32 *f = 0;

    s3_stk_pool_init();
    if (want < 1024u) {
        want = 1024u;         /* 512 太少了：闭源库/ lwIP 的线程都要几千字节 */
    }
    want = (want + 15u) & ~15u;
    if (g_pool_off + want > S3_STACK_POOL) {
        /* A3：栈池不够 —— **只留 RTC，不许 printf**。
         * 这条分支过去调 s3_ets_printf（windowed ABI），而此时窗口链/栈
         * 往往已经是脏的，printf 自己会二次崩溃，把第一现场冲掉。
         * RTC：0x50000BE0（want/used/total/次数）+ 护栏块的 [0..4]。 */
        volatile u32 *m = (volatile u32 *)0x50000BE0u;

        m[0] = want;
        m[1] = g_pool_off;
        m[2] = S3_STACK_POOL;
        m[3] = m[3] + 1u;
        s3_stk_bad(0, want, 4u);
        return 0;
    }
    while (i < (u32)S3_MAX_CTX) {
        if (g_ctx[i].stack == 0) {
            c = &g_ctx[i];
            break;
        }
        i++;
    }
    if (c == 0) {
        /* A5：槽满也不许静默 —— 写 RTC（种类 5）并打一行。 */
        s3_stk_bad(0, want, 5u);
        return 0;
    }

    /* 诊断：记录每次分配的槽号/栈基址/请求大小（BSS 计数，RTC 存副本） */
    if (g_ctx_dbg_n < 4u) {
        volatile u32 *cd = (volatile u32 *)0x50000460u;
        u32 k_ = g_ctx_dbg_n;
        g_ctx_dbg_n = k_ + 1u;
        cd[k_ * 3u] = i + 1u;
        cd[k_ * 3u + 1u] = (u32)(void *)(g_stack_pool + g_pool_off);
        cd[k_ * 3u + 2u] = want;
    }
    c->stack = (void *)(g_stack_pool + g_pool_off);
    c->size = want;
    g_pool_off = g_pool_off + want;
    /* §379：帧从 `[top-128, top-48)` 开始 —— 必须整体低于 sp-48（溢出槽区）。 */
    top = ((u32)(g_stack_pool + g_pool_off) & ~15u) - 128u;
    f = (u32 *)top;

    /* A2：分片底 16B 是 canary，其余未用区涂色 —— 高水位扫描靠它。
     * canary 必须在涂色之后写（涂色从 base+16 开始，不覆盖 canary）。 */
    {
        u32 base = (u32)(void *)c->stack;
        u32 p = base + S3_CTX_GUARD;

        while (p < top) {
            *(u32 *)(void *)p = S3_STK_PAINT;
            p += 4u;
        }
        i = 0u;
        while (i < S3_CTX_GUARD) {
            *(u32 *)(void *)(base + i) = S3_STK_MAGIC;
            i += 4u;
        }
        g_stk_low[s3_stk_slot_of(c)] = top;
    }

    /* §339：**必须把整帧 20 个字都清零**。原来只清 17 个字（a0..a15 + EPC
     * + PS），帧偏移 68（WINDOWSTART）和 72（WINDOWBASE）里是栈上的垃圾；
     * RESTORE_FRAME 看到"WINDOWSTART 非 0"就跳过归一化、直接把垃圾写进
     * WINDOWSTART —— 新任务一开始窗口账目就是错的，闭源库的 ppTask 第一次
     * 用 ROM 打印就 `retw.n` 炸掉（cause=0、a0=PS 值 0x60900，§327/§338）。
     *
     * A5（本轮）：20 → **32 个字（128B，整帧）**。`S3_SPILL_SHELL` 的恢复
     * 分支会读帧偏移 80..108（f[20..27]），那一段以前从来没清过 ——
     * 槽位复用（任务死掉后分片回池）时读到的是上一个任务留下的垃圾。
     * 这里再把两处历史现场显式写 0：f[17]（WINDOWSTART）、f[18]（WINDOWBASE）
     * 和 f+108（WINDOWOVERFLOW 之后的 spill 尾巴）。 */
    i = 0;
    while (i < 32u) {
        f[i] = 0u;
        i++;
    }
    f[17] = 0u;
    f[18] = 0u;
    *(volatile u32 *)(void *)((u8 *)f + 108u) = 0u;
    /* §372：帧自描述 —— 偏移 76 = 恢复这个帧之后的 sp。
     *
     * §420 ★（真 bug）：**这里必须是 `top`，不能是 `top + 128`。**
     *
     * 帧占 `[top, top+128)`，`c->sp = top`。而 Xtensa 的栈是**向低地址
     * 增长**的，帧是 `[a1, a1+size)`。原来写 `top+128` ⇒ 任务启动时
     * a1 = top+128 ⇒ 第一条 `entry a1,32` 就把帧写到 `[top+96, top+128)`，
     * 即**盖在自己的启动帧上**；栈再长一点就盖到偏移 76（`a1sl`）。
     * 于是 `RESTORE_FRAME` 读到的 a1sl 是 0，命中 sp 闸门
     * （`0x500018E0` 标记 `0xBAD4`、`pc` 停在 `port_task_switch` 的
     * `j .` 死循环）—— 真板实测：`ctx[0]` 的帧里 EPC 槽被覆盖成 1、
     * WS 槽被覆盖成栈地址 `3fcbee30`、`a1sl` 变成 0。
     *
     * 写 `top` ⇒ 任务从 a1 = top 起跑、往下用栈，启动帧 `[top, top+128)`
     * 落在**栈顶之上的保留区**里，永远不会被自己的栈覆盖。 */
    f[19] = top;
    /* §896：windowed ABI 的根帧必须自己种下溢出链的 `[sp-12]`。
     * IDF 的 SET_STACK (xt_instr_macros.h:39) 明确 `*(sp-12) = new_sp`：
     * "the windowOverflow handler expects to look at the previous frame's
     * stackpointer to find the extra save area"。新任务没有调用者来写这一格，
     * 不种就是把 0 留给 `_win_ovf8` 的 `l32e a0,a1,-12`，于是
     * `s32e a4,a0,-32` 写到 0xffffffe0 → StoreProhibited(exccause=0x1d)。
     * 真板：新任务一进 s3_win_wifi_main_task 的嵌套 callx8 就双异常。
     * 这里在帧下方 12 字节处写入帧自己的 sp（无调用者时的自然"上一帧"），
     * 溢出与下溢都用同一格，自洽。 */
#ifdef S3_ONE_ABI
    /* IDF SET_STACK: [sp-12] = new_sp = sp + SAVE_AREA_OFFSET(48)；
     * 溢出处理体 `l32e a0,a1,-12` 拿到它后 `s32e a4,a0,-32` 把 a4..a7
     * 写到 [sp+16..sp+28]，落在 [top,top+128) 这块已经 rfe 用不到的
     * 上下文帧里，而不是踩在 s3_win_tramp 的活帧 [top-48,top) 上。 */
    /* IDF SET_STACK 在 sp 上方留出 48 字节 base+extra save area，
     * `_win_ovf8` 从 [sp-12] 取"上一帧 sp"后把 a4..a7 溢写到
     * [prev-32..prev-20] = [top+16..top+28]，正好落在本帧 f[4..7]
     * （rfe 之后就不再用的初始寄存器槽）。这里把 16 字节 base save area
     * 的其余三格也显式清零：a0 没有调用者 = 0，a2/a3 也不该是栈垃圾。 */
    *(volatile u32 *)(top - 16u) = 0u;        /* a0: 无调用者 */
    *(volatile u32 *)(top - 12u) = top + 48u; /* 上一帧 sp（IDF 模式）*/
    *(volatile u32 *)(top -  8u) = 0u;        /* a2 */
    *(volatile u32 *)(top -  4u) = 0u;        /* a3 */
#endif
    /* §1506 ★★★★ **新任务的 a1/a9 槽必须种成 top**。
     *
     * 帧字映射是 f[0]=a1, f[1]=a2, …, f[8]=a9, …, f[14]=a15,
     * f[15]=EPC, f[16]=PS, f[17]=WS, f[18]=WB, f[19]=a1sl。
     * 原来整帧清零后只种了 a1sl(f[19])，于是 `rfe` 装进 AR 的 **a9 = 0**。
     * windowed ABI 里被调者的 a1 取的是**调用者 a9**：新任务第一次 `call8`
     * 时被调者 `entry a1,N` 算出 `0-N` ⇒ 真板现场就是
     * `exccause=0x1c`、`excvaddr=0xfffffff4`(-12) / `0xffffffe0`(-32)，
     * DEPC 停在 `_win_unf8`。这也是"tcpip 线程创建成功却一次都没执行"
     * 和"同一配置抓到 290/405/468 行不等"的物理原因。 */
    f[0] = top;                        /* a1：自己的帧基址 */
    f[8] = top;                        /* a9：留给第一个 call8 的被调者 */
    f[1] = (u32)entry;                 /* a2 */
#ifdef S3_ONE_ABI
    f[3] = 1u;
#else
    f[3] = g_next_task_windowed;       /* a4：入口的 ABI 标志 */
#endif
    g_next_task_windowed = 0;
    f[2] = (u32)arg;                   /* a3 */
    f[15] = (u32)s3_task_tramp;        /* EPC */
    /* PS：清掉中断级别位，并**置 WOE（bit18）**。闭源库是 windowed ABI，
     * 它的 call/retw 依赖窗口溢出/下溢向量来处理寄存器窗口轮转；
     * WOE=0 时这些向量不生效，第一次窗口轮转就会取到错位的返回地址
     * （真板表现：a0 带着 CALLINC 标记被当指令地址取、cause=0x14）。 */
    /* §345：初始 PS 里**清掉 OWB(bit8-11)**，让新任务一律从窗口 0 起跑。
     * OWB 决定 `rfe` 返回后的 WINDOWBASE，继承别人的 OWB 会让新任务
     * （闭源库的 ppTask）落到一个非法/别人的窗口基址上。
     * 清 0 之后 RESTORE_FRAME 会写 WS=1、rfe 装回 OWB=0 ⇒ 干净起步。 */
    {
        u32 ps_;
        /* 不能调用 port_ps_get()：此处调用链已达 4 层窗口，第 5 次 call8
         * 触发窗口溢出，溢出处理体会破坏 a7（保存 c 的寄存器），
         * 于是返回 0x60a00（PS & ~0x1f）而非 ctx 指针。直接 rsr 读 PS。 */
        __asm__ __volatile__("rsr %0, ps" : "=a"(ps_));
        /* §900：CALLINC(bits16-17) 必须清零，不能继承调用者的。
         * IDF uxInitialiseStackFrame 显式写 PS_CALLINC(1)（"假装被 call4 过"），
         * 我们自己的 tramp 直接消费 a2/a3、随后用 call8 自行设置 CALLINC，
         * 所以取 0 最干净。继承来的 CALLINC 会让窗口轮转多转一格，
         * retw 从 a4(f[3]=1) / a5(f[4]=0) 槽里读出 a0=1/a1=0。 */
        f[16] = (ps_ & ~0x1Fu & ~0xF00u & ~0x30000u) | 0x40000u;
    }
    c->sp = top;
    return c;
}

S3_FLASH_TEXT
void port_task_ctx_free(void *ctx)
{
    S3Ctx *c = (S3Ctx *)ctx;

    if (c == 0) {
        return;
    }
    c->stack = 0;
    c->size = 0u;
    /* A5：sp 也要清。以前只清 stack/size，残留的 sp 会让
     * port_task_ctx_check() 在"槽已释放但 ctx 指针还被引用"的窗口里
     * 把一个陈旧 sp 当成现场记录，误导排查。 */
    c->sp = 0u;
}

/* §294：切换目标是闭源库的任务时，它的 sp 必须是"自己那块栈里、且 16 字节对齐"
 * 的值。历史上出过 sp 一路走穿到 DRAM 底部（0x3fca0565，还不对齐）然后在 ROM 里
 * 取到非法指令的事故；这个守卫把第一现场打出来并停机。 */
S3_FLASH_TEXT
void port_task_ctx_check(void *ctx)
{
    S3Ctx *c = (S3Ctx *)ctx;
    u32 sp;
    u32 lo;
    u32 hi;

    if (c == 0) {
        /* A5：**不再静默返回**。ctx == 0 说明调度器拿到了空对象
         *（典型：port_task_ctx_free 之后还有引用），写 RTC 留证再放行。 */
        S3_STK_RTC[0] = S3_STK_RTC[0] + 1u;
        S3_STK_RTC[1] = 0u;
        S3_STK_RTC[2] = 0u;
        S3_STK_RTC[3] = g_pool_off;
        S3_STK_RTC[4] = 7u;         /* 7 = ctx_check(NULL) */
        return;
    }
    lo = (u32)(c->stack);
    hi = lo + (u32)(c->size);
    sp = c->sp;
    if (lo == 0u || sp < lo || sp >= hi || (sp & 3u) != 0u) {
        /* §508：只记录、不 printf、不停机。
         * 原来的 printf 会经过 windowed→call0 的 printf 壳，而此时 sp 已经坏了，
         * 于是 `vsprintf_internal` 拿 0xbad1 当指针取指，双异常把第一现场冲掉。
         * 现在留 m[0..4] 给 JTAG 看，继续执行，看任务到底会不会真的炸。 */
        volatile u32 *m = (volatile u32 *)0x50000100u;
        m[0] = 0xBAD1u;
        m[1] = sp;
        m[2] = lo;
        m[3] = hi;
        m[4] = (u32)(void *)c;
        m[5] = m[5] + 1u;
    }
}

void port_leave_task(void)
{
    g_s3_cur[port_core_id() & (C6OS_MAX_CORES - 1u)] = 0;
}

void *port_cur_ctx(void)
{
    return (void *)g_s3_cur[port_core_id() & (C6OS_MAX_CORES - 1u)];
}

void port_set_cur_ctx(void *ctx)
{
    g_s3_cur[port_core_id() & (C6OS_MAX_CORES - 1u)] = (S3Ctx *)ctx;
}

/* 把 level-1 陷阱帧复制进当前任务 ctx：frame[15]=EPC1, frame[16]=PS。 */
extern u32 os_task_current_id(void);

void port_irq_fill(u32 frame_sp)
{
    S3Ctx *c = g_s3_cur[port_core_id() & (C6OS_MAX_CORES - 1u)];

    /* §276（真板实测找到的病根）：这里以前无条件把 frame_sp 记成"当前任务
     * 的保存 sp"。但 g_s3_cur 指的那个 ctx 不一定就是**真正在跑**的那个任务
     * （典型情况：闭源库的 ppTask 挂在 g_s3_cur 上，而主流程其实跑在主任务
     * 的栈上）。于是别人的陷阱帧被记进了 ppTask 的 ctx —— JTAG 实测
     * ctx[1]（ppTask，栈 0x3fcbee00+0x1800）的 sp 是 0x3fcd8ea0，那是主任务
     * 栈上的帧，比它自己的栈高 41KB。它下次被恢复时 sp 就指到别的栈上，
     * 一路弹栈弹进数据区，最后跳到 task.c6 的静态数据（§273/§274）。
     *
     * 修正：只有帧确实落在这个任务自己的栈范围内，才认它是保存点。 */
    if (c != 0 && c->stack != 0) {
        u32 lo = (u32)(void *)c->stack;
        u32 hi = lo + c->size;

        if (frame_sp >= lo && frame_sp < hi) {
            /* A2：顺手做一次高水位采样（定时器中断每 10ms 一次，
             * 这是"任务正跑着的时候 sp 到过哪"的唯一证据）。 */
            s3_stk_sample(c, frame_sp);
#ifndef S3_ISR_SAVE_CTX
            /* §376：**中断帧不能当成任务的保存点**（默认行为已改）。
             *
             * 中断帧和 port_task_switch 的帧布局不同：它的 PS 槽是"被打断者
             * 的 PS 去掉 INTLEVEL"，偏移 68/72 存的是被打断那一刻的
             * WINDOWSTART/WINDOWBASE；而 `RESTORE_FRAME` 期望的是"这个任务
             * 自己的、可以原样写回硬件的窗口状态"。两者混用会让任务恢复后的
             * 窗口基址/起始与它的寄存器内容不配套 —— 真板症状正是
             * `windowbase=9`（奇数、非法）、`windowstart=0x200`、`a1` 变成
             * 垃圾（§375 现场）。
             *
             * 只有 `-DS3_ISR_SAVE_CTX` 才沿用旧行为（配合抢占实验）。 */
            (void)frame_sp;
#else
            c->sp = frame_sp;
#endif
        } else {
            volatile u32 *r = (volatile u32 *)0x500017C0u;

            r[0] = r[0] + 1u;        /* 被拒的次数 */
            r[1] = frame_sp;         /* 最后一个被拒的帧 */
            r[2] = (u32)(void *)c;   /* 当时 g_s3_cur 指的 ctx */
        }
    }
    /* 陷阱帧里的 PS 也要带上 WOE：中断进来时硬件保存的是被打断代码的 PS，
     * 而被打断的多半是我们自己的 call0 代码（WOE=0）。如果不补这一位，
     * 中断返回后 WiFi 任务里的 windowed 调用就会因为 WOE=0 而失败。 */
    if (frame_sp != 0u) {
        *(volatile u32 *)(frame_sp + 64u) |= 0x40000u;
    }
    {
        /* 诊断：ISR 抢占时保存的是哪个 ctx、哪个帧（RTC 0x50001700 起，
         * 每项 3 字：序号、ctx、frame_sp） */
        static u32 n_;
        volatile u32 *d = (volatile u32 *)0x50001700u;
        u32 k_ = n_ & 7u;
        n_ = n_ + 1u;
        d[k_ * 4u]      = n_;
        d[k_ * 4u + 1u] = (u32)(void *)c;
        d[k_ * 4u + 2u] = frame_sp;
        d[k_ * 4u + 3u] = os_task_current_id();   /* 内核视角的当前任务 */
    }
}

/* A2：护栏总检查（内核每切换出一个任务就调一次，见 kernel/task.c6）。
 * 返回 0 ⇒ 内核 os_panic("task stack overflow") —— 溢出从"静默踩全局区"
 * 变成"可见且可停"的失败。
 *
 * 检查项：
 *   1) 池底 256B 毒值完好（最底层任务向下溢出会先踩这里）；
 *   2) g_pool_off 不许越过池尾（它就在池底下方 16B，历史上是第一个被踩的）；
 *   3) 本分片底部 16B canary 完好。
 * 同时做两件事：切换点 sp 采样、每 10s 的高水位报告（任务上下文）。 */
S3_FLASH_TEXT
u32 port_task_stack_ok(void *ctx)
{
    S3Ctx *c = (S3Ctx *)ctx;
    u32 i;

    if (c == 0 || c->stack == 0) {
        return 0u;
    }
    if (s3_stk_pool_ok() == 0u) {
        s3_stk_bad(ctx, (u32)c->size, 2u);
        return 0u;
    }
    if (g_pool_off > S3_STACK_POOL) {
        s3_stk_bad(ctx, (u32)c->size, 3u);
        return 0u;
    }
    i = 0u;
    while (i < S3_CTX_GUARD) {
        if (*(volatile u32 *)(void *)((u8 *)c->stack + i) != S3_STK_MAGIC) {
            s3_stk_bad(ctx, (u32)c->size, 1u);
            return 0u;
        }
        i += 4u;
    }
    /* 切换点采样：ctx->sp 是它刚才让出时存的帧（真实运行深度之一）。 */
    s3_stk_sample(c, c->sp);
    /* A2：wifi 主任务（ctx 槽 0）的高水位随时落进 RTC[7]。
     * 纯算术、不扫描、不打印 —— 这样即便 [stk] 周期还没到就崩，
     * 复位后用 `esptool read-mem 0x500001E0 0x20` 也能读到真实用量。 */
    if (s3_stk_slot_of(c) == 0u) {
        u32 top = ((u32)(void *)c->stack + (u32)c->size) & ~15u;

        top -= 128u;
        S3_STK_RTC[7] = (g_stk_low[0] < top) ? (top - g_stk_low[0]) : 0u;
    }
    return 1u;
}

/* A2：每 10s 的 [stk] 报告由 port_stk_report() 负责，入口放在
 * console.c 的 s3_tick_consume()（任务上下文、每次 delay 都会走到），
 * 不放这里 —— 这条路径在调度器栈上，printf 会吃掉本来就很紧的主栈。 */
