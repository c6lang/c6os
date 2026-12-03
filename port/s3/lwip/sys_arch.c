/* c6LOS 的 lwIP sys_arch 实现（NO_SYS=0）
 *
 * 全部落在内核原语上，经 port/s3/w2c.S 的 windowed 壳调用：
 *   sys_sem   → os_sem_init / os_sem_pend / os_sem_post
 *   sys_mutex → os_mutex_init / os_mutex_pend / os_mutex_post
 *   sys_mbox  → os_queue_init_ex / os_queue_get_item / os_queue_try_put_item
 *   sys_thread_new → os_task_create（任务入口是 windowed 代码，所以要带
 *                    "下一个任务用 windowed ABI" 的标记，见 g_next_task_windowed）
 *
 * 为什么用**静态池**而不是 malloc：句柄要能长期有效、且要在
 * "内核堆还没准备好"的极端时序下也不炸。数量由 lwIP 的配置上界决定
 * （MEMP_NUM_NETCONN=4 时，tcpip 线程 1 个 mbox + 每个 socket 一个 mbox，
 *  再算上 tcpip 内部的几个信号量/互斥量，16/8/8 绰绰有余）。
 */
#include "lwip/opt.h"
#include "lwip/sys.h"
#include "lwip/stats.h"
#include "arch/sys_arch.h"

#if !NO_SYS

/* ---- 内核原语（windowed 壳，见 port/s3/w2c.S）---------------------------- */
extern int  s3_w2c_sem_init(void *s, u32_t initial, u32_t max);
extern int  s3_w2c_sem_destroy(void *s);
extern int  s3_w2c_sem_pend(void *s, u32_t timeout);
extern int  s3_w2c_sem_post(void *s);
extern int  s3_w2c_mutex_init(void *m);
extern int  s3_w2c_mutex_destroy(void *m);
extern int  s3_w2c_mutex_pend(void *m, u32_t timeout);
extern int  s3_w2c_mutex_post(void *m);
extern int  s3_w2c_queue_init(void *q, void *storage, u32_t cap, u32_t item_size);
extern int  s3_w2c_queue_put(void *q, const void *item, u32_t timeout);
extern int  s3_w2c_queue_get(void *q, void *out, u32_t timeout);
extern int  s3_w2c_queue_try_put(void *q, const void *item);
extern int  s3_w2c_queue_try_get(void *q, void *out);
extern int  s3_w2c_queue_destroy(void *q);
extern u32_t  s3_w2c_tick_get(void);
extern u32_t  s3_w2c_tick_hz(void);

/* 内核对象的内存布局（和 include/c6os/{sem,mutex,queue}.h 一致）。
 * 这里不 include 那些头：它们拉进来的 types.h 是内核侧的头，windowed 侧
 * 只需要尺寸和"指针"语义，重复声明反而更安全（同一个 ABI 下 C 结构体布局一致）。 */
#define C6_SEM_BYTES   16u    /* OsSem:  count/max/magic/waiters */
#define C6_MUTEX_BYTES 12u    /* OsMutex: owner/count/magic */
#define C6_QUEUE_BYTES 40u    /* OsQueue: buf/item_size/cap/head/tail/count/magic/waiters_get/waiters_put */

#define C6_LWIP_MAX_SEM   16
#define C6_LWIP_MAX_MUTEX  8
#define C6_LWIP_MAX_MBOX   8
#define C6_LWIP_MBOX_SLOTS 16          /* 每个邮箱最多排 16 个指针（lwIP mbox 语义是"至少这么多"，不要求精确） */

struct c6_lwip_sem {
    u32_t  obj[C6_SEM_BYTES / 4u];
    u8_t   used;
};

struct c6_lwip_mutex {
    u32_t  obj[C6_MUTEX_BYTES / 4u];
    u8_t   used;
};

struct c6_lwip_mbox {
    u32_t  obj[C6_QUEUE_BYTES / 4u];
    void  *slots[C6_LWIP_MBOX_SLOTS];
    u8_t   used;
};

static struct c6_lwip_sem   s_sems[C6_LWIP_MAX_SEM];
static struct c6_lwip_mutex s_mutexes[C6_LWIP_MAX_MUTEX];
static struct c6_lwip_mbox  s_mboxes[C6_LWIP_MAX_MBOX];

/* =0 时表示"无限等待"（内核里 timeout 0 就是永久） */
#define C6_WAIT_FOREVER 0u

/* §4015 ★★★★★ **等待期 WiFi RX 泵（HTTPS/DNS 必需）。**
 *
 * 本端口的 WiFi 收包**不是中断驱动**：硬件中断只置 pending，真正的
 * `s3_wifi_isr_poll()`（wifi_glue.c）必须由任务上下文显式调用，帧才会
 * 经 `c6_lwip_rx → tcpip_input` 进入 lwIP（见 /tmp/dhcp-plan.md §7）。
 *
 * 这带来一个隐藏死结：`lwip_getaddrinfo()` / `lwip_connect()` / `lwip_read()`
 * 都会**阻塞**在 sys_arch 的 sem/mbox 等待上，而阻塞期间没有任何人在泵 RX
 * ⇒ DNS 应答 / SYN-ACK / TLS 记录永远进不了 lwIP ⇒ HTTPS demo 卡死。
 * DHCP 之所以能通，是因为 `c6_lwip_wait_ip()` 在等待循环里每轮泵一次。
 *
 * 解法：在这里挂一个**可选**钩子。默认 NULL ⇒ 走原来的"一次等到底"路径，
 * 行为完全不变；`c6_https_demo()` 开始时把它设成 `s3_wifi_isr_poll`，
 * 之后所有阻塞等待都按 10ms 切片：先泵一次 RX，再等一个切片。
 * 只改等待的**粒度**，超时语义（0=永久、毫秒→tick、返回值）保持不变。
 */
void (*c6_lwip_wait_pump)(void) = 0;

#define C6_LWIP_PUMP_SLICE_MS 10u

/* 毫秒 → 内核 tick（与原来的两处公式一致：0 在两边都表示"永久"） */
static u32_t c6_wait_ticks(u32_t ms)
{
    u32_t hz;

    if (ms == 0u) {
        return 0u;               /* ★ 0 = 永远等待；绝不能 +1 变成 1 tick */
    }
    hz = s3_w2c_tick_hz();
    return (hz == 0u) ? ms : ((ms * hz) / 1000u + 1u);
}

/* 这一轮切片等多久（毫秒）：不超过 C6_LWIP_PUMP_SLICE_MS，也不超过剩余时间；
 * 返回 0 = 已到期。 */
static u32_t c6_slice_ms(u32_t timeout, u32_t before)
{
    u32_t slice = C6_LWIP_PUMP_SLICE_MS;

    if (timeout != 0u) {
        u32_t el = sys_now() - before;

        if (el >= timeout) {
            return 0u;
        }
        if ((timeout - el) < slice) {
            slice = timeout - el;
        }
    }
    return slice;
}

void sys_init(void)
{
    /* 静态池，什么都不用做 */
}

/* ---- 信号量 ------------------------------------------------------------- */

err_t sys_sem_new(sys_sem_t *sem, u8_t count)
{
    int i;

    for (i = 0; i < C6_LWIP_MAX_SEM; i++) {
        if (s_sems[i].used == 0u) {
            if (s3_w2c_sem_init(s_sems[i].obj, (u32_t)count, 0xFFFFu) != 0) {
                return ERR_MEM;
            }
            s_sems[i].used = 1u;
            *sem = &s_sems[i];
            return ERR_OK;
        }
    }
    return ERR_MEM;      /* 池满：比 malloc 失败更好定位 */
}

void sys_sem_free(sys_sem_t *sem)
{
    if (sem != 0 && *sem != 0) {
        (void)s3_w2c_sem_destroy((*sem)->obj);
        (*sem)->used = 0u;
        *sem = SYS_SEM_NULL;
    }
}

void sys_sem_signal(sys_sem_t *sem)
{
    if (sem != 0 && *sem != 0) {
        (void)s3_w2c_sem_post((*sem)->obj);
    }
}

u32_t sys_arch_sem_wait(sys_sem_t *sem, u32_t timeout)
{
    u32_t before;
    u32_t slice;

    if (sem == 0 || *sem == 0) {
        return SYS_ARCH_TIMEOUT;
    }
    before = sys_now();
    if (c6_lwip_wait_pump == 0) {
        /* 原路径（钩子没装）：一次等到唤醒或超时，行为完全不变。 */
        if (s3_w2c_sem_pend((*sem)->obj, c6_wait_ticks(timeout)) != 0) {
            return SYS_ARCH_TIMEOUT;
        }
        return sys_now() - before;
    }
    /* §4015 切片等待：每片之前泵一次 WiFi RX（钩子见文件头）。
     * timeout==0 的"永久"语义靠 c6_slice_ms() 返回 10ms 切片保持：
     * 永不判定到期，只是把等待拆成一片一片。 */
    for (;;) {
        slice = c6_slice_ms(timeout, before);
        if (slice == 0u) {
            return SYS_ARCH_TIMEOUT;
        }
        c6_lwip_wait_pump();
        if (s3_w2c_sem_pend((*sem)->obj, c6_wait_ticks(slice)) == 0) {
            return sys_now() - before;
        }
    }
}

/* ---- 互斥量 ------------------------------------------------------------- */

err_t sys_mutex_new(sys_mutex_t *mutex)
{
    int i;

    for (i = 0; i < C6_LWIP_MAX_MUTEX; i++) {
        if (s_mutexes[i].used == 0u) {
            if (s3_w2c_mutex_init(s_mutexes[i].obj) != 0) {
                return ERR_MEM;
            }
            s_mutexes[i].used = 1u;
            *mutex = &s_mutexes[i];
            return ERR_OK;
        }
    }
    return ERR_MEM;
}

void sys_mutex_free(sys_mutex_t *mutex)
{
    if (mutex != 0 && *mutex != 0) {
        (void)s3_w2c_mutex_destroy((*mutex)->obj);
        (*mutex)->used = 0u;
        *mutex = 0;
    }
}

void sys_mutex_lock(sys_mutex_t *mutex)
{
    if (mutex != 0 && *mutex != 0) {
        (void)s3_w2c_mutex_pend((*mutex)->obj, C6_WAIT_FOREVER);
    }
}

void sys_mutex_unlock(sys_mutex_t *mutex)
{
    if (mutex != 0 && *mutex != 0) {
        (void)s3_w2c_mutex_post((*mutex)->obj);
    }
}

/* ---- 邮箱（= 内核队列，元素是指针）------------------------------------- */

err_t sys_mbox_new(sys_mbox_t *mbox, int size)
{
    int i;

    (void)size;      /* 统一用 C6_LWIP_MBOX_SLOTS，容量只会更大 */
    for (i = 0; i < C6_LWIP_MAX_MBOX; i++) {
        if (s_mboxes[i].used == 0u) {
            if (s3_w2c_queue_init(s_mboxes[i].obj, s_mboxes[i].slots,
                                  C6_LWIP_MBOX_SLOTS, 4u) != 0) {
                return ERR_MEM;
            }
            s_mboxes[i].used = 1u;
            *mbox = &s_mboxes[i];
            return ERR_OK;
        }
    }
    return ERR_MEM;
}

void sys_mbox_free(sys_mbox_t *mbox)
{
    if (mbox != 0 && *mbox != 0) {
        (void)s3_w2c_queue_destroy((*mbox)->obj);
        (*mbox)->used = 0u;
        *mbox = SYS_MBOX_NULL;
    }
}

void sys_mbox_post(sys_mbox_t *mbox, void *msg)
{
    if (mbox != 0 && *mbox != 0) {
        (void)s3_w2c_queue_put((*mbox)->obj, &msg, C6_WAIT_FOREVER);
    }
}

err_t sys_mbox_trypost(sys_mbox_t *mbox, void *msg)
{
    if (mbox == 0 || *mbox == 0) {
        return ERR_MEM;
    }
    return (s3_w2c_queue_try_put((*mbox)->obj, &msg) == 0) ? ERR_OK : ERR_MEM;
}

err_t sys_mbox_trypost_fromisr(sys_mbox_t *mbox, void *msg)
{
    /* 单核 + 我们的队列在中断里也能 try_put（不睡眠），所以直接复用 */
    return sys_mbox_trypost(mbox, msg);
}

u32_t sys_arch_mbox_fetch(sys_mbox_t *mbox, void **msg, u32_t timeout)
{
    u32_t before;
    u32_t slice;
    void *got = 0;

    if (mbox == 0 || *mbox == 0) {
        return SYS_ARCH_TIMEOUT;
    }
    before = sys_now();
    if (c6_lwip_wait_pump == 0) {
        /* 原路径（钩子没装）：一次等到有消息或超时。 */
        if (s3_w2c_queue_get((*mbox)->obj, &got, c6_wait_ticks(timeout)) != 0) {
            return SYS_ARCH_TIMEOUT;
        }
        if (msg != 0) {
            *msg = got;
        }
        return sys_now() - before;
    }
    /* §4015 切片等待：每片之前泵一次 WiFi RX（DNS 应答 / SYN-ACK / TLS
     * 记录都要靠它进来）。timeout==0 的"永久"语义由 c6_slice_ms() 保持。 */
    for (;;) {
        slice = c6_slice_ms(timeout, before);
        if (slice == 0u) {
            return SYS_ARCH_TIMEOUT;
        }
        c6_lwip_wait_pump();
        if (s3_w2c_queue_get((*mbox)->obj, &got,
                             c6_wait_ticks(slice)) == 0) {
            if (msg != 0) {
                *msg = got;
            }
            return sys_now() - before;
        }
    }
}

u32_t sys_arch_mbox_tryfetch(sys_mbox_t *mbox, void **msg)
{
    void *got = 0;

    if (mbox == 0 || *mbox == 0) {
        return SYS_ARCH_TIMEOUT;
    }
    if (s3_w2c_queue_try_get((*mbox)->obj, &got) != 0) {
        return SYS_ARCH_TIMEOUT;
    }
    if (msg != 0) {
        *msg = got;
    }
    return 0u;
}

/* ---- 线程 --------------------------------------------------------------- */

/* 任务入口的中间层：lwIP 的线程函数是 void (*)(void *)，保持原样转过去。
 * 内核的任务入口类型是 void (*)(void *)（OsTaskEntry），所以可以直接转。 */
extern int s3_w2c_task_create(const char *name, void *entry, void *arg,
                              u32_t prio, u32_t stack_size);
/* g_next_task_windowed：下一个创建的任务是否用 windowed ABI（见
 * port/s3/wifi_glue.c）。lwIP 的线程体是 windowed 编译的，必须置 1。 */
extern volatile u32_t g_next_task_windowed;

extern volatile unsigned int g_lwip_stage[8];

/* §1502 ★ tcpip 线程到底跑没跑过？直接在线程入口打一行。
 * 没有这行 ⇒ 线程从未被调度（问题在内核唤醒/调度，不在 lwIP）。 */
static lwip_thread_fn s_real_thread;
static void *s_real_arg;
static void s_thread_thunk(void *a)
{
    extern int s3_ets_printf(const char *fmt, ...);
    /* §1504 ★ 用 RTC 魔数取证（跨复位保留，不怕串口丢字）：
     *   0x50001588 = 0x600D ⇒ 线程入口真的被执行了
     *   0x5000158C = 0xDEAD ⇒ 线程入口跑完返回了（说明它立刻退出） */
    *(volatile unsigned int *)0x50001588u = 0x600Du;
    s3_ets_printf("[lwipt] go\n");
    s_real_thread(s_real_arg);
    *(volatile unsigned int *)0x5000158Cu = 0xDEADu;
}

sys_thread_t sys_thread_new(const char *name, lwip_thread_fn thread,
                            void *arg, int stacksize, int prio)
{
    u32_t saved = g_next_task_windowed;

    g_lwip_stage[2] = (unsigned int)(void *)thread;   /* 线程入口 */
    g_lwip_stage[3] = (unsigned int)(void *)arg;      /* 线程参数 */

    /* §841: tcpip 线程栈：4096 窗口溢出，16384 把 40960 栈池占满导致
     * os_task_create TRAP。取 8192（24576+8192=32768，留 8192 余量）。 */
    if (stacksize < 8192) {
        stacksize = 8192;
    }

#ifdef S3_NO_TCPIP_TASK
    /* §1562 ★ 不创建 tcpip 线程：§1514 起 DHCP 已改成直调 `dhcp_start()`，
     * 不再依赖 tcpip 线程。省下的 8KB 栈从栈池让给 WiFi 堆
     * （两者都是静态数组，一增一减总 DRAM 不变）。 */
    if (name != 0 && name[0] == 't' && name[1] == 'c') {
        g_next_task_windowed = 0;
        return 1;
    }
#endif
    g_next_task_windowed = 1u;
    g_lwip_stage[4] = 0x541u; {
        extern int s3_ets_printf(const char *fmt, ...);
        /* §1502 ★ 原来这里 `(void)` 把返回值丢掉 —— 栈池不够时 tcpip 线程
         * **创建失败也没有任何提示**，于是 tcpip_init 看似成功、DHCP 回调
         * 永远没人执行。必须把它打出来。 */
        int t;
        s_real_thread = thread;
        s_real_arg = arg;
        t = (int)s3_w2c_task_create(name, (void *)s_thread_thunk, 0,
                                    (u32_t)prio, (u32_t)stacksize);
        g_lwip_stage[5] = (unsigned int)t;
        /* §P1 ★★★★★ **必须走 s3_w2c 的窗口化壳，不能直调 os_task_count。**
         *
         * 本轮 GDB 单步铁证（P1 镜像，pc=0x42090bc3 `call8 os_task_count`）：
         *   执行前 pc=42090bc1 a0=820906c6 wb=4 ws=0x14
         *   执行后 pc=42021f04 a0=820906c6 wb=4 ws=0x14
         * 即 `call8` **只把返回地址写进"未来被调者"的 a0 槽并置
         * PS.CALLINC=2，真正轮转窗口的是被调者的 `entry`**。而
         * `os_task_count` 是 call0 内核函数（`l32r/movi/loop/ret.n`，没有
         * entry）⇒ 窗口不轮转，它看到的 a0 还是调用者 `sys_thread_new`
         * 自己的返回地址 0x820906c6（= tcpip_init+0x4a 带 CALLINC 标记），
         * `ret.n`=jx a0 直接跳到 0x820906c6（未映射）⇒ EXCCAUSE=0x14、
         * pc=0x820906c6、vaddr=0x820906c4，tcpip 线程一个字节都没跑就停在
         * wifi 主任务的栈上。
         *
         * 这正是 w2c.S 文件头写的"windowed 单元直调 call0 内核符号"坑；
         * 表里早就有现成的 `s3_w2c_task_count` 壳（entry a1,160 → callx0 →
         * retw），换成它即可。 */
        { extern unsigned int s3_w2c_task_count(void);
          s3_ets_printf("[lwip] tcpip=%d cnt=%u\n", t, s3_w2c_task_count()); }
        g_lwip_stage[4] = 0x542u;
        g_next_task_windowed = saved;
        if (t <= 0) {
            /* A4（本轮）：**创建失败必须返回失败**。
             * 原来无论 s3_w2c_task_create 返回什么都是 `return 1`，
             * lwIP 永远以为线程已建 —— 于是 tcpip_init 成功、mbox 有人投、
             * 任务却不存在，整条 TCP/IP 后半段静默停摆。 */
            return (sys_thread_t)0;
        }
        return (sys_thread_t)1;
    }
}

#endif /* !NO_SYS */
