#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "c6os/linux_vma.h"
#include "c6os/linux_dev.h"


/* Linux x86-64 系统调用实现（personality 的语义层）。
 *
 * 约定：返回负 errno；未实现的统一 -ENOSYS 并打一条日志（可观测性优先，
 * 绝不让用户进程把内核卡死）。见 docs/linux-abi.md §8。 */

static u64 g_as;
static u64 g_brk;
static u64 g_brk_init;
static u64 g_mmap_top = C6OS_LINUX_MMAP_BASE;
static u32 g_seed;

static u64 neg(u64 e)
{
    return (u64)0 - e;
}

/* 墙钟：x86 用 CMOS RTC（QEMU 默认与宿主同步），其它 port 退回原来的
 * TSC 假时钟。固定 1700000000 会让 Alpine ssl_client 把当前服务器证书
 * 判成 "not yet valid"，HTTPS 握手必败。 */
static u64 wall_sec_(void)
{
    u64 rtc = port_wallclock_sec();

    return (rtc != 0ull) ? rtc :
           (1700000000ull + port_cycles() / 1000000000ull);
}

static void put_hex(u64 v)
{
    int i;

    for (i = 60; i >= 0; i -= 4) {
        port_putc("0123456789abcdef"[(v >> (u8)i) & 0xfull]);
    }
}

static void put_dec(u64 v)
{
    char buf[24];
    int i = 0;

    if (v == 0ull) {
        port_putc('0');
        return;
    }
    while (v != 0ull && i < 24) {
        buf[i] = (char)('0' + (int)(v % 10ull));
        v /= 10ull;
        i++;
    }
    while (i > 0) {
        i--;
        port_putc(buf[i]);
    }
}

/* 内存调试埋点：默认关闭，`-DC6OS_DEBUG_MM=1` 打开。
 * 只记 >=1MB 的 mmap/mprotect 和落在 V8 sandbox 高地址区间的调用，避免刷屏。 */
#ifndef C6OS_DEBUG_MM
#define C6OS_DEBUG_MM 0
#endif

#if C6OS_DEBUG_MM
#define MM_CAGE_LO 0x10000000000ull
#define MM_CAGE_HI 0x20000000000ull

static int mm_interesting(u64 addr, u64 len)
{
    return (len >= 0x100000ull) ||
           (addr >= MM_CAGE_LO && addr < MM_CAGE_HI) ||
           (addr + len >= MM_CAGE_LO && addr + len < MM_CAGE_HI);
}

static void mm_log(const char *op, u64 addr, u64 len, u64 a, u64 b)
{
    LxProc *p = lx_cur_proc();

    port_puts("[mm] ");
    port_puts(op);
    port_puts(" pid=");
    put_dec((p != (LxProc *)0) ? (u64)p->pid : 0ull);
    port_puts(" addr=");
    put_hex(addr);
    port_puts(" len=");
    put_hex(len);
    port_puts(" a=");
    put_hex(a);
    port_puts(" b=");
    put_hex(b);
    port_puts("\n");
}
#endif

void lx_proc_init(u64 as, u64 brk_start)
{
    g_as = as;
    g_brk = brk_start;
    g_brk_init = brk_start;
    g_seed = 0x9e3779b9u;
    lx_vma_init();                         /* VMA 表 + AS 释放回调 */
    lx_proc_attach(as, brk_start);         /* L5：登记成 0 号进程 */
}

/* ---- 进程切换要用到的状态存取（linux/proc.c 调用） ---- */
u64  lx_brk_get(void) { return g_brk; }
void lx_brk_set(u64 v) { g_brk = v; }
u64  lx_mmap_top_get(void) { return g_mmap_top; }
void lx_mmap_top_set(u64 v) { g_mmap_top = v; }
void lx_set_as(u64 as) { g_as = as; port_as_activate(as); }
u64  lx_as_get(void) { return g_as; }

/* 从用户态读一个 NUL 结尾的字符串；返回长度，<0 是 -errno。 */
i64 lx_user_cstr(u64 upath, char *dst, u64 max)
{
    u64 i;

    if (max == 0ull) {
        return (i64)0 - (i64)LX_EINVAL;
    }
    for (i = 0ull; i + 1ull < max; i++) {
        if (lx_user_ok(upath + i, 1ull, C6OS_PROT_R) == 0) {
            return (i64)0 - (i64)LX_EFAULT;
        }
        dst[i] = *(const char *)(upath + i);
        if (dst[i] == 0) {
            return (i64)i;
        }
    }
    dst[max - 1ull] = 0;
    return (i64)(max - 1ull);
}

static u64 sys_write(u64 fd, u64 buf, u64 len);

/* 管道写之外的写路径（控制台）最终落到 sys_write。 */
u64 lx_console_write(u64 fd, u64 ubuf, u64 len)
{
    return sys_write(fd, ubuf, len);
}

/* 按 **node** 而不是 fd 号判断目标是不是控制台：dup 出来的高位 fd 也是终端
 * （ash/lineedit 真的会那么用），只看 fd==1/2 会把它们判成 EBADF。 */
u64 lx_console_put(u64 ubuf, u64 len)
{
    if (lx_user_ok(ubuf, len, C6OS_PROT_R) == 0) {
        return (u64)0 - LX_EFAULT;
    }
    return lx_console_put_k(ubuf, len);
}

/* M58：内核缓冲版 —— sendfile/copy_file_range 用内核中转缓冲写控制台。
 * 内核缓冲不是用户 VA，绝不能走 lx_user_ok 的用户页表校验（否则 EFAULT）。 */
u64 lx_console_put_k(u64 kbuf, u64 len)
{
    u64 i;

    if (lx_tty_enabled() != 0u) {
        return lx_tty_write(kbuf, len);
    }
    for (i = 0ull; i < len; i++) {
        port_putc((int)(*(const u8 *)(kbuf + i)));
    }
    return len;
}

u64 lx_proc_brk(void)
{
    return g_brk;
}

int lx_user_ok(u64 va, u64 len, u32 prot)
{
    if (len == 0ull) {
        return 1;
    }
    if (va + len < va) {
        return 0;
    }
    if (port_as_user_range_ok(g_as, va, len, prot) != 0) {
        return 1;
    }
    /* 惰性匿名页还没有 PTE：只要 VMA 承诺过这段地址，先把页补上再交给页表
     * 检查。否则内核 copy_to/from_user 会对"还没被碰过的 malloc 缓冲"误判
     * EFAULT（RSI 回归里 wait 写 status 就是这么坏的）。 */
    if (lx_vma_fault_range(g_as, va, va + len, prot) != 0) {
        return 0;
    }
    return port_as_user_range_ok(g_as, va, len, prot);
}

u64 lx_copy_from_user(void *dst, u64 src, u64 len)
{
    u8 *d = (u8 *)dst;
    const u8 *s;
    u64 i;

    if (lx_user_ok(src, len, C6OS_PROT_R) == 0) {
        return neg(LX_EFAULT);
    }
    s = (const u8 *)src;
    for (i = 0; i < len; i++) {
        d[i] = s[i];
    }
    return 0;
}

static int user_streq(u64 uva, const char *lit)
{
    u64 i = 0;

    for (;;) {
        u8 c;

        if (lx_user_ok(uva + i, 1ull, C6OS_PROT_R) == 0) {
            return 0;
        }
        c = *(const u8 *)(uva + i);
        if (c != (u8)lit[i]) {
            return 0;
        }
        if (c == 0u) {
            return 1;
        }
        i++;
    }
}

static int brk_extend(u64 want)
{
    u64 from = (g_brk + 4095ull) & ~4095ull;
    u64 to = (want + 4095ull) & ~4095ull;

    if (to > from) {
        if (port_as_map(g_as, from, 0ull, to - from, C6OS_PROT_R | C6OS_PROT_W) != 0) {
            return -1;
        }
        /* 堆也进 VMA：munmap/mprotect/栈增长都要看到它，否则堆上的 mprotect
         * 会被当成"未映射区间"而返回 ENOMEM。 */
        lx_vma_remove(g_as, from, to);
        if (lx_vma_add(g_as, from, to, C6OS_PROT_R | C6OS_PROT_W, LX_VM_HEAP,
                       0ull) != 0) {
            return -1;
        }
    }
    g_brk = want;
    return 0;
}

static u64 sys_write(u64 fd, u64 buf, u64 len)
{
    u64 i;

    if (fd != 1ull && fd != 2ull) {
        return lx_fs_write(fd, buf, len);        /* /tmp 等 VFS 文件（M9-4） */
    }
    if (lx_user_ok(buf, len, C6OS_PROT_R) == 0) {
        return neg(LX_EFAULT);
    }
    /* M12：tty 开着时输出要经过它 —— busybox 的 lineedit 会写 ESC[6n 问光标
     * 位置，必须由终端从输入方向回 ESC[1;1R，否则程序一直等、最后退出。
     * 没开 tty 就是原来的逐字节直写。 */
    if (lx_tty_enabled() != 0u) {
        return lx_tty_write(buf, len);
    }
    for (i = 0; i < len; i++) {
        port_putc((int)(*(const u8 *)(buf + i)));
    }
    return len;
}


static u64 sys_getrandom(u64 buf, u64 len, u64 flags)
{
    u64 i;

    (void)flags;
    if (lx_user_ok(buf, len, C6OS_PROT_W) == 0) {
        return neg(LX_EFAULT);
    }
    for (i = 0; i < len; i++) {
        g_seed = g_seed * 1103515245u + 12345u;
        *(u8 *)(buf + i) = (u8)((g_seed >> 16) & 0xffu);
    }
    return len;
}

static u64 sys_brk(u64 want)
{
    if (want == 0ull) {
        return g_brk;
    }
    if (want < g_brk_init) {
        return g_brk;                      /* 不允许降到映像内 */
    }
    if (want < g_brk) {                    /* 收缩：Linux 会真把页还回去 */
        u64 from = (want + 4095ull) & ~4095ull;
        u64 to = (g_brk + 4095ull) & ~4095ull;

        if (to > from) {
            lx_vma_remove(g_as, from, to);
            (void)port_as_unmap(g_as, from, to - from);
        }
        g_brk = want;
        return g_brk;
    }
    if (brk_extend(want) != 0) {
        return g_brk;
    }
    return g_brk;
}

/* mmap 标志位补充（公共 ABI 头里没有的，只在本文件用）。
 * MAP_NORESERVE 与 MAP_POPULATE/MAP_LOCKED 一样是性能提示：本内核没有 swap、
 * 也没有预分配语义，接受即可（Chrome/PartitionAlloc 会带 MAP_NORESERVE）。
 * MAP_FIXED_NOREPLACE 必须实现：冲突时按 Linux 返回 EEXIST，PartitionAlloc
 * 的地址池预留（SystemPageAllocator::MapFixedNoReserve）依赖这个返回值——
 * 当成普通提示返回别的地址，它会以为预留成功，之后 CHECK 地址不匹配。 */
#define LX_MAP_NORESERVE        0x4000ull
#define LX_MAP_FIXED_NOREPLACE  0x100000ull

/* [start,end) 是否与任何 VMA 相交（不只是首末页）。 */
static int mmap_overlaps_(u64 start, u64 end)
{
    LxVma *v = lx_vma_first(g_as);

    while (v != (LxVma *)0) {
        if (v->start < end && start < v->end) {
            return 1;
        }
        v = v->next;
    }
    return 0;
}

/* first-fit：在 VMA 链表里找第一个 >= n 的空洞（map 区以下）。
 * 返回 0 表示没有合适的洞。 */
static u64 mmap_pick_free_(u64 n)
{
    u64 base = (u64)C6OS_LINUX_MMAP_BASE;
    LxVma *v = lx_vma_first(g_as);
    LxVma *prev = (LxVma *)0;
    u64 at = 0ull;

    while (v != (LxVma *)0) {
        if (v->start >= base) {          /* 比 mmap 区还高：跳过 */
            v = v->next;
            continue;
        }
        if (prev != (LxVma *)0 && v->start > prev->end &&
            v->start - prev->end >= n) {
            return v->start - n;
        }
        prev = v;
        v = v->next;
    }
    if (prev != (LxVma *)0 && base > prev->end && base - prev->end >= n) {
        at = base - n;
    }
    if (at == 0ull) {
        u64 bot = (prev != (LxVma *)0) ? prev->start : base;

        if (bot >= n + 0x100000ull) {
            at = bot - n;
        }
    }
    return at;
}

/* G6：文件映射页计数（只读文件页缓存落地前先去量"到底拷了多少页"）。
 * g_fmap_pages = 总页数，g_fmap_shared = 走零拷贝共享的页数；
 * 私有系统调用 0x2c8 把它们交给 userspace（tests/g6bench.c）。 */
static u64 g_fmap_pages;
/* 跨 open 共享的开关（私有 syscall 0x2ca）。默认关：Chrome 在共享打开时
 * 会在截图路径上 SIGSEGV（详见 docs D.38/D.39），而 g6bench 的自检需要
 * 打开它才能真正测到"共享 + COW"。*/
static u32 g_fmap_pathkey;
/* 缓存 8 路探测仍满时只能丢弃这一页（等价于"没共享成"）。Chrome 一次要
 * 映射 ~50 万页，而表只有 65536 槽 —— 这个计数器是判断"共享为什么没效果"
 * 的直接证据。 */
static u64 g_fmap_drop;
/* 真正产生"私有副本"的次数：文件页被 COW 复制一份（写缺页 / mprotect 加 W）。
 * 零拷贝的正确定义应该是"没有被私有复制的文件页比例"（D.41.3），而不是
 * "缓存命中率"——命中率取决于 workload 会不会重复 mmap 同一页。 */
static u64 g_fmap_copies;
/* 惰性文件映射缺页但页缓存里没有（不该发生；发生了就是数据错误，要显式统计） */
static u64 g_fmap_lazy_miss;
static u64 g_fmap_drops_full;        /* 因内存告急整表丢弃的次数 */
static u64 g_fmap_refused;           /* 因水位不足而拒绝入缓存的页数 */
static u64 g_fmap_used;              /* 当前缓存里有多少页（OOM 自救要快速判空） */
static u64 g_fmap_lazy_maps;
static u64 g_fmap_nonro;             /* 没能走缓存的私有文件映射次数 */
static u64 g_fmap_sharedmaps;        /* MAP_SHARED 的文件映射次数 */
static u64 g_fmap_nofnode;           /* fnode 认不出来的文件映射次数 */         /* 建成惰性文件映射的 mmap 次数 */
static u64 g_fmap_lazy_faults;       /* 由缺页补上来的页数 */
/* 打开共享但拿不到路径（fpath==0）的映射次数：这类 mmap 只能退回 per-open
 * 键，等于没共享。用来解释"开关开了但命中率不动"。 */
static u64 g_fmap_nopath;
static u64 g_fmap_shared;
static u64 g_fmap_ro_maps;

/* ELF 装载器把只读段直接共享映射出去时，也把页数记进同一组计数器，
 * G6 的命中率才算得全。 */
void lx_fmap_note(u64 shared_pages, u64 total_pages)
{
    g_fmap_shared += shared_pages;
    g_fmap_pages += total_pages;
}

/* ---- 只读文件页缓存（G6 零拷贝）---------------------------------------
 * 键 = (路径, 页偏移) 的哈希。命中的页直接只读映射进新进程，省掉一次 4 KB
 * 拷贝；未命中的页在拷贝之后放进来。只在 PROT_READ 且非 MAP_SHARED 的映射上
 * 生效（.so 的代码段/只读数据段），PROT_WRITE 的 .data 仍然逐页拷贝。
 * 表满就不再插入（退化成老路径），不回收——和现有 ShmFile 页缓存一致。 */
/* 槽数 = 能同时记住多少个"文件页"（24B/项）。实测：Chrome 一次要映射
 * ~49.7 万页，65536 槽装不满它的零头，但**加大到 262144 之后命中数一点没
 * 变**（862，见 D.41）—— 因为命中要求"同一文件页被再次 mmap"，而 Chrome 的
 * 子进程是 fork 继承映射、不重新 mmap，所以这个 workload 里根本没有复用。
 * 真正该降的是 RSS（需要惰性映射），不是这个比值。 */
/* 槽数 = 能同时记住多少个"文件页"。惰性映射要求"每一页都在缓存里"，
 * 否则缺页会落到零页；Chrome 要 ~49.7 万页，所以给到 100 万槽
 * （24B × 1M = 24MB 连续物理页；分配失败时惰性映射自动退化成急切映射）。 */
#define FMAP_CACHE_MAX 1048576u
/* 真正能同时钉住多少页（24MB 的表只是哈希槽，不是页预算）。300k 页 ≈ 1.2GB。 */
#define FMAP_CACHE_MAX_PAGES 300000ull

typedef struct {
    u64 key;                 /* 0 = 空槽；否则是 hash(path, off) | 1 */
    u64 pa;
    u64 pk;                  /* hash(path, 0)：文件被写/截断时按它整片失效 */
} FmapEnt;

static FmapEnt *g_fmap_cache;

static u64 fmap_hash_(const char *path, u64 off)
{
    u64 h = 1469598103934665603ull;      /* FNV-1a */

    while (path != (const char *)0 && *path != '\0') {
        h ^= (u64)(u8)*path;
        h *= 1099511628211ull;
        path++;
    }
    h ^= off;
    h *= 1099511628211ull;
    return (h != 0ull) ? h : 1ull;
}

static u64 fmap_cache_get_(const char *path, u64 off)
{
    u64 key;
    u32 i;

    if (g_fmap_cache == (FmapEnt *)0) {
        return 0ull;
    }
    key = fmap_hash_(path, off);
    for (i = 0u; i < 8u; i++) {
        FmapEnt *e = &g_fmap_cache[(u32)((key + (u64)i) % (u64)FMAP_CACHE_MAX)];

        if (e->key == 0ull) {
            return 0ull;
        }
        if (e->key == key) {
            return e->pa;
        }
    }
    return 0ull;
}

/* 放进页缓存；成功返回 1（表满丢弃返回 0，调用方要据此决定能不能走惰性映射） */
static int fmap_cache_put_(const char *path, u64 off, u64 pa)
{
    u64 key;
    u32 i;

    if (g_fmap_cache == (FmapEnt *)0) {
        g_fmap_cache = (FmapEnt *)port_kcalloc((u64)FMAP_CACHE_MAX,
                                               (u64)sizeof(FmapEnt));
        if (g_fmap_cache == (FmapEnt *)0) {
            return 0;
        }
    }
    /* 页数预算：缓存会把文件页一直钉住（进程退出也不放），无上限时
     * Chrome 一个 headless 流程就能把它喂到 2GB 级，把 3GB 的池子挤爆
     * （G1 的 OOM）。到这里就"不再收新页"，惰性映射随之退回急切映射 —— 
     * 语义不变，只是零拷贝命中率封顶。 */
    if (g_fmap_used >= (u64)FMAP_CACHE_MAX_PAGES) {
        g_fmap_refused++;
        return 0;
    }
    if (port_phys_free_kb() < 200000ull) {
        /* 水位不足：缓存是加速器不是权威，这一页不进缓存（调用方按"放不进"
         * 退回逐页私有映射），免得把内存彻底耗干。 */
        g_fmap_refused++;
        return 0;
    }
    key = fmap_hash_(path, off);
    for (i = 0u; i < 8u; i++) {
        FmapEnt *e = &g_fmap_cache[(u32)((key + (u64)i) % (u64)FMAP_CACHE_MAX)];

        if (e->key == 0ull) {
            port_phys_ref(pa);           /* 缓存自己持有一份引用 */
            e->pk = fmap_hash_(path, 0ull);
            e->key = key;
            e->pa = pa;
            g_fmap_used++;
            return 1;
        }
        if (e->key == key) {
            return 1;
        }
    }
    g_fmap_drop++;
    return 0;
}

/* 文件被写/截断之后必须整片失效：缓存键是 (路径, 页偏移)，内容换了键不变，
 * 复用旧页就是"读到别人上一版的数据"。实测（g6bench 的 fmap 自检）：
 * 重写同一个文件后再映射，读到的是旧内容；Chrome 的 /tmp 缓存文件正是
 * "写完再 mmap"，这类脏页会直接把它的数据结构读成垃圾。 */
void lx_fmap_note_copy(void)
{
    g_fmap_copies++;
}

void lx_fmap_invalidate(const char *path)
{
    u64 pk;
    u32 i;

    if (g_fmap_cache == (FmapEnt *)0 || path == (const char *)0) {
        return;
    }
    pk = fmap_hash_(path, 0ull);
    for (i = 0u; i < (u32)FMAP_CACHE_MAX; i++) {
        FmapEnt *e = &g_fmap_cache[i];

        if (e->key != 0ull && e->pk == pk) {
            port_phys_free_pages(e->pa, 1ull);   /* 还掉缓存那一份引用 */
            e->key = 0ull;
            e->pk = 0ull;
            e->pa = 0ull;
            if (g_fmap_used != 0ull) {
                g_fmap_used--;
            }
        }
    }
}

/* 惰性文件映射缺页时取页：**只查页缓存**，不做任何文件 I/O —— 缺页可能
 * 发生在持锁/异常栈上下文里，在里面走 VFS 会重入（D.43 就是被这个打死的）。
 * 页在 mmap 时已经由安全上下文填进缓存了；万一被丢弃，这里记一次 miss 并
 * 由调用方降级成零页，绝不静默。 */
/* 把整张页缓存丢掉（把缓存那份引用还回去）。缓存只是加速器：内存告急时
 * 它可以随时消失，语义仍然正确 —— 已经映射出去的页各自持有自己那份引用。
 * 只有"还没缺页取过"的惰性页会因此落空（退化成零页），所以只在真的分配
 * 不出内存时才走这条路。 */
u64 lx_fmap_cached_pages(void)
{
    return g_fmap_used;
}

void lx_fmap_drop_all(void)
{
    u32 i;

    if (g_fmap_cache == (FmapEnt *)0 || g_fmap_used == 0ull) {
        return;
    }
    g_fmap_used = 0ull;
    for (i = 0u; i < (u32)FMAP_CACHE_MAX; i++) {
        if (g_fmap_cache[i].key != 0ull) {
            port_phys_free_pages(g_fmap_cache[i].pa, 1ull);
            g_fmap_cache[i].key = 0ull;
            g_fmap_cache[i].pk = 0ull;
            g_fmap_cache[i].pa = 0ull;
        }
    }
    g_fmap_drops_full++;
}

u64 lx_fmap_page_get_lazy(const char *path, u64 off)
{
    u64 cpa;

    if (path == (const char *)0) {
        g_fmap_lazy_miss++;
        return 0ull;
    }
    cpa = fmap_cache_get_(path, off & ~4095ull);
    if (cpa == 0ull) {
        g_fmap_lazy_miss++;
        return 0ull;
    }
    port_phys_ref(cpa);
    g_fmap_shared++;
    g_fmap_pages++;
    g_fmap_lazy_faults++;
    return cpa;
}

/* ELF 装载器（内核自己的映像装载，不走 sys_mmap2）也要能查/填这张表：
 * 同一个二进制被多个进程 exec 时，第二个进程起就能直接共享第一个进程
 * 已经拷好的只读段页。off 是文件内偏移。 */
u64 lx_fmap_page_get(u32 node, u64 off)
{
    return fmap_cache_get_((const char *)0,
                           (u64)node + ((off & ~4095ull) << 20));
}

void lx_fmap_page_put(u32 node, u64 off, u64 pa)
{
    fmap_cache_put_((const char *)0, (u64)node + ((off & ~4095ull) << 20), pa);
}

static u64 sys_mmap2(u64 addr, u64 len, u64 prot, u64 flags, u64 fd, u64 off)
{
    u64 at = addr;
    u64 n = (len + 4095ull) & ~4095ull;
    /* 文件映射要让内核把文件内容写进这些页，所以先一律给 W；
     * 真正的只读/RELRO/W^X 收窄等 mprotect 落地后再说（见 docs §6）。
     * PROT_NONE 例外：那是 guard page（PartitionAlloc 的 pool 间隔），必须
     * 保持不可访问，否则越界写不触发 SIGSEGV。 */
    u64 perm = ((prot & 7ull) == 0ull) ? 0ull : (C6OS_PROT_R | C6OS_PROT_W);
    u32 vf = ((flags & LX_MAP_ANONYMOUS) != 0ull) ? LX_VM_ANON : LX_VM_FILE;
    u32 no_replace = 0u;
    LxFile *mf = (LxFile *)0;
    LxProc *mp = lx_cur_proc();
    int dev_map = 0;
    u64 shm_pa = 0ull;
    u64 shm_pages = 0ull;

    if (n == 0ull) {
        return neg(LX_EINVAL);
    }
#if C6OS_DEBUG_MM
    if (mm_interesting(addr, len)) {
        mm_log("mmap", addr, len, prot, flags);
        port_puts("[mm]   fd=");
        put_dec(fd);
        port_puts(" off=");
        put_hex(off);
        port_puts("\n");
    }
#endif
    if ((prot & 2ull) != 0ull) {
        perm |= C6OS_PROT_W;
    }
    if ((prot & 4ull) != 0ull) {
        perm |= C6OS_PROT_X;              /* ld.so 映射 libc 代码段时必须有 X */
    }
    if ((flags & LX_MAP_SHARED) != 0ull) {
        vf |= LX_VM_SHARED;
    }
    if ((flags & LX_MAP_ANONYMOUS) != 0ull) {
        vf |= LX_VM_LAZY;                 /* 页在第一次访问时才补 */
    }
    if ((flags & LX_MAP_ANONYMOUS) == 0ull) {
        mf = lx_fdtab_get(mp != (LxProc *)0 ? mp->fd : (LxFdTab *)0, fd);
        if (mf == (LxFile *)0) {
            return neg(LX_EBADF);
        }
    }
    /* MAP_NORESERVE 在 flags 里被忽略（见上面的注释）：不拒绝未知提示位。 */
    if ((flags & LX_MAP_FIXED_NOREPLACE) != 0ull) {
        if ((flags & LX_MAP_FIXED) != 0ull) {
            return neg(LX_EINVAL);        /* 两个语义互斥的标志 */
        }
        no_replace = 1u;
    }
    if (at != 0ull && at + n < at) {
        return neg(LX_ENOMEM);
    }
    if (no_replace != 0u && at != 0ull) {
        u64 probe;

        at &= ~4095ull;
        for (probe = at; probe < at + n; probe += 4096ull) {
            if (lx_vma_find(g_as, probe) != (LxVma *)0) {
                return neg(LX_EEXIST);    /* 提示地址已被占用：Linux 语义 */
            }
        }
    } else if ((flags & LX_MAP_FIXED) != 0ull && at != 0ull) {
        at &= ~4095ull;                   /* ld.so 先探地址，再 MAP_FIXED 回来 */
    } else if (at == 0ull) {
        /* first-fit：VMA 链表按地址升序，扫一遍找第一个 >= n 的空洞。
         *   - 中间空洞：相邻两个 VMA 之间 [prev->end, cur->start)
         *   - 顶部空洞：最高 VMA 之上 [highest->end, C6OS_LINUX_MMAP_BASE)
         *   - 底部空洞：最低 VMA 之下
         * 以前纯 bump（只降不升）会让交错的 mmap/munmap 泄漏地址空间，
         * tests/mstress.c 能复现到 ENOMEM。 */
        at = mmap_pick_free_(n);
        if (at == 0ull) {
            return neg(LX_ENOMEM);
        }
        if (at < g_mmap_top) {
            g_mmap_top = at;
        }
    } else {
        at &= ~4095ull;
        /* 非 MAP_FIXED 的 addr 在 Linux 上只是"提示"：被占用就换地方。
         * Chromium 会给 V8 code range 之类传 0xd640000000 这种大提示，
         * 被占用时我们必须自选地址，否则它按 ENOMEM 处理 → 上层 OOM →
         * 线程 IMMEDIATE_CRASH（G5 里 0x68a0fbe 那条链就是这么来的）。
         *
         * 关键：必须查**整个区间**有没有被占用，不能只查首末两页。
         * Chrome 的 PartitionAlloc/V8 会拿一个覆盖了主程序 bss 的提示
         * （例如 cr2=0xd612664 那片 .bss），只查首末页会漏掉中间已经存在的
         * 段，于是把主二进制的 .bss 页覆盖成 PROT_NONE 匿名映射：浏览器线程
         * 下一次访问 .bss 就吃 SIGSEGV（观测到的 exc vec=14 err=0 + 立即
         * sig=5 终止），shared memory 段也跟着坏掉。 */
        if (mmap_overlaps_(at, at + n) != 0) {
            u64 alt = mmap_pick_free_(n);

            if (alt == 0ull) {
                return neg(LX_ENOMEM);
            }
            at = alt;
        }
    }
    if ((flags & LX_MAP_FIXED) != 0ull && no_replace == 0u && at != 0ull) {
        lx_vma_remove(g_as, at, at + n);   /* 覆盖映射：旧记账先作废 */
        (void)port_as_unmap(g_as, at, n);  /* 惰性映射下旧页不会自己消失 */
    }
#if C6OS_DEBUG_MM
    if (mm_interesting(at, n)) {
        mm_log("mmap-at", at, n, prot, flags);
    }
#endif
    if (mf != (LxFile *)0 && mf->kind == LX_FD_DEV && mf->dev != 0u) {
        /* G2：设备 mmap 走 ops（/dev/fb0 把扫描缓冲的物理页直接挂进页表）。
         * VMA 只在这里做临时描述：设备回调不能改地址，只能映射 [start,end)。 */
        LxVma tmp;
        i64 rc;

        tmp.start = at;
        tmp.end = at + n;
        tmp.prot = (u32)perm;
        tmp.flags = vf;
        tmp.file_off = off;
        tmp.next = (LxVma *)0;
        rc = lx_dev_mmap(lx_dev_of(mf->node), &tmp);
        if (rc != 0) {
            return (u64)rc;
        }
        dev_map = 1;
    } else if ((vf & LX_VM_SHARED) != 0u &&
               (flags & LX_MAP_ANONYMOUS) == 0ull &&
               lx_fs_shared_pa(fd, off, n, &shm_pa, &shm_pages) == 0) {
        /* MAP_SHARED 的 memfd：直接映射同一批页；以前按 MAP_PRIVATE 拷一份，
         * Wayland/Chrome 的 shm 客户端写像素服务端永远看不到。 */
        u64 k;
        for (k = 0ull; k < shm_pages; k++) {
            if (port_as_map(g_as, at + k * 4096ull, shm_pa + k * 4096ull,
                            4096ull, perm | C6OS_PROT_SHARED) != 0) {
                return neg(LX_ENOMEM);
            }
            port_phys_ref(shm_pa + k * 4096ull);
        }
    } else if ((flags & LX_MAP_ANONYMOUS) != 0ull &&
               (vf & LX_VM_SHARED) != 0u) {
        /* MAP_SHARED|MAP_ANONYMOUS：这块内存在 fork 之后必须父子**共享**。
         * 惰性补页在 fork 后各给一页新的零页，父子立刻分叉 —— Chrome 的
         * base::SharedMemory 在没有 memfd 的路径上就用它装
         * PersistentMemoryAllocator，子进程读到的头部全零，直接报
         * "Corruption detected in shared-memory segment"。
         * 这里一次性建好页并打 PTE_SHARED（port_as_copy 看到 SHARED 不 COW）。 */
        u64 q;

        vf = (u32)(vf & ~LX_VM_LAZY);
        for (q = 0ull; q < n; q += 4096ull) {
            u64 pa = port_phys_alloc();
            u8 *kp;
            u64 k;

            if (pa == 0ull) {
                (void)port_as_unmap(g_as, at, q);
                return neg(LX_ENOMEM);
            }
            kp = (u8 *)port_phys_map(pa);
            for (k = 0ull; k < 4096ull; k++) {
                kp[k] = 0u;
            }
            if (port_as_map(g_as, at + q, pa, 4096ull,
                            perm | C6OS_PROT_SHARED) != 0) {
                port_phys_free_pages(pa, 1ull);
                (void)port_as_unmap(g_as, at, q);
                return neg(LX_ENOMEM);
            }
            port_phys_ref(pa);
        }
    } else if ((flags & LX_MAP_ANONYMOUS) != 0ull) {
        /* 惰性：只记账，第一次访问由 #PF 补零页（M13-2b-3）。malloc 的 arena、
         * 线程栈这类大 mmap 不再一上来就把物理页吃光。 */
    } else {
        /* 文件映射（MAP_PRIVATE）：逐页"分配页框 → 从 initramfs 拷内容 → 挂页表"。
         * 次序很重要：先挂页表再写用户地址，在 TLB 里还是旧页框的情况下会把
         * 数据写丢（ld.so 的 .dynamic 就是这么被写成全零的）。 */
        u64 fsz = lx_fs_fd_size(fd);
        u64 p = 0ull;
        const char *fpath = (const char *)0;
        u64 fnode = ~0ull;
        int ro_only = 0;
        int lazy_file = 0;
        const char *fkey = (const char *)0;
        u64 fko = 0ull;
        static u32 g_fmap_n;

        if (g_fmap_n < 40u) {
            static const char hexd[] = "0123456789abcdef";
            u64 vals[3];
            u32 vi;
            int sh;

            g_fmap_n++;
            vals[0] = at;
            vals[1] = n;
            vals[2] = off;
            port_puts("[fm]");
            for (vi = 0u; vi < 3u; vi++) {
                port_puts((vi == 0u) ? " at=" : (vi == 1u) ? " n=" : " off=");
                for (sh = 36; sh >= 0; sh -= 4) {
                    port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
                }
            }
            port_puts(" sz=");
            {
                u64 v = fsz;

                for (sh = 36; sh >= 0; sh -= 4) {
                    port_putc((int)hexd[(v >> (u32)sh) & 15ull]);
                }
            }
            port_puts("\n");
        }

        fpath = lx_fs_fd_path(fd);
        fnode = lx_fs_fd_node(fd);
        /* 只读判定必须看用户给的 Linux prot（1=R/2=W/4=X）：perm 在开头就被
         * 设成 R|W 了（内核内部按"可读写"建页），拿 perm 判永远是 false。 */
        /* 可共享 = 私有文件映射 + 有路径。注意**不看 prot**：Chrome/ld.so
         * 映射 .so 时都带 PROT_WRITE，之后才 mprotect 收权（D.29），按"mmap
         * 时只读"根本挑不出映射。这里统一把缓存页只读映射，第一次写由
         * lx_vma_fault 的文件页 COW 路径复制一份私有页。 */
        /* 惰性文件映射（D.43.3）：先把内容**填进页缓存**（这里能安全做 I/O），
         * 但这一版先不挂进本进程页表；缺页时只查缓存挂页，不碰文件系统。
         * 只要有一页放不进缓存就整体退回急切映射（绝不能留半张映射）。 */
        lazy_file = ((vf & LX_VM_SHARED) == 0u) && (fnode != ~0ull) &&
                    (g_fmap_pathkey != 0u) && (fpath != (const char *)0);
        if (lazy_file) {
            u64 lp = 0ull;
            int bad = 0;

            while (lp < n) {
                u64 lko = off + lp;
                u64 lpa;
                u8 *lkp;
                u64 lk;

                if (fmap_cache_get_(fpath, lko) != 0ull) {
                    lp += 4096ull;
                    continue;
                }
                lpa = port_phys_alloc();
                if (lpa == 0ull) {
                    lx_fmap_drop_all();        /* 内存告急：丢缓存再试一次 */
                    lpa = port_phys_alloc();
                }
                if (lpa == 0ull) {
                    bad = 1;
                    break;
                }
                lkp = (u8 *)port_phys_map(lpa);
                lk = 0ull;
                while (lk < 4096ull) {
                    lkp[lk] = 0;
                    lk++;
                }
                if (lko < fsz) {
                    u64 cnt = fsz - lko;

                    if (cnt > 4096ull) {
                        cnt = 4096ull;
                    }
                    (void)lx_fs_pread_k(fd, (u64)lkp, cnt, lko);
                }
                if (fmap_cache_put_(fpath, lko, lpa) == 0) {
                    port_phys_free_pages(lpa, 1ull);
                    bad = 1;
                    break;
                }
                port_phys_free_pages(lpa, 1ull);   /* 缓存已持一份引用 */
                lp += 4096ull;
            }
            if (bad == 0) {
                u32 lvf = (u32)(vf | LX_VM_LAZY);

                if (lx_vma_add(g_as, at, at + n, (u32)perm, lvf, off) != 0) {
                    return neg(LX_ENOMEM);
                }
                (void)lx_vma_attach_file(g_as, at, at + n, fpath);
                g_fmap_lazy_maps++;
                return at;
            }
            /* 缓存装不下：落到下面的急切映射（缓存里已有的页会直接命中） */
        }
        if ((vf & LX_VM_SHARED) != 0u) {
            g_fmap_sharedmaps++;
        } else if (fnode == ~0ull) {
            g_fmap_nofnode++;
            {
                static u32 nn;

                if (nn < 8u) {
                    u64 info[3];

                    nn++;
                    info[0] = fd;
                    info[1] = lx_fs_fd_kind(fd);
                    info[2] = (u64)lx_fs_fd_node(fd);
                    port_puts("[nf] fd/kind/node=");
                    {
                        u32 vi;
                        int sh;

                        for (vi = 0u; vi < 3u; vi++) {
                            for (sh = 28; sh >= 0; sh -= 4) {
                                port_putc("0123456789abcdef"[
                                    (info[vi] >> (u32)sh) & 15ull]);
                            }
                            port_putc(vi == 2u ? '\n' : '/');
                        }
                    }
                }
            }
        } else {
            g_fmap_nonro++;               /* 占位：下面 ro_only 才算缓存映射 */
        }
        ro_only = ((vf & LX_VM_SHARED) == 0u) && (fnode != ~0ull);
        /* 缓存键：fnode 是每次 open 新分配的槽位号，同一个 .so 换个进程再
         * open 必然 miss（318/496386 就是它）；开关打开后改用路径哈希，
         * 跨 open 才能命中。 */
        {
            fkey = (g_fmap_pathkey != 0u) ? fpath : (const char *)0;
            if (fkey == (const char *)0 && g_fmap_pathkey != 0u) {
                g_fmap_nopath++;
            }
        }
        if (ro_only) {
            g_fmap_ro_maps++;
        }
        while (p < n) {
            u64 pa;
            u8 *kpg;
            u64 k;

            if (ro_only) {
                u64 cpa;

                fko = (fkey != (const char *)0) ? (off + p)
                                                : (fnode + ((off + p) << 20));
                cpa = fmap_cache_get_(fkey, fko);

                if (cpa != 0ull) {
                    if (port_as_map(g_as, at + p, cpa, 4096ull,
                                    perm & ~C6OS_PROT_W) != 0) {
                        return neg(LX_ENOMEM);
                    }
                    port_phys_ref(cpa);
                    g_fmap_shared++;
                    g_fmap_pages++;
                    p += 4096ull;
                    continue;
                }
            }
            pa = port_phys_alloc();
            if (pa == 0ull) {
                lx_fmap_drop_all();            /* 内存告急：丢缓存再试一次 */
                pa = port_phys_alloc();
            }
            if (pa == 0ull) {
                return neg(LX_ENOMEM);
            }
            kpg = (u8 *)port_phys_map(pa);
            k = 0ull;
            while (k < 4096ull) {
                kpg[k] = 0;
                k++;
            }
            if (p + off < fsz) {
                u64 cnt = fsz - (p + off);

                if (cnt > 4096ull) {
                    cnt = 4096ull;
                }
                (void)lx_fs_pread_k(fd, (u64)kpg, cnt, off + p);
            }
            if (ro_only) {
                /* 放进缓存，并且本进程也按只读映射这一页：以后谁写都会 COW，
                 * 不会把共享的缓存页写脏。 */
                fmap_cache_put_(fkey, fko, pa);
                if (port_as_map(g_as, at + p, pa, 4096ull,
                                perm & ~C6OS_PROT_W) != 0) {
                    return neg(LX_ENOMEM);
                }
                port_phys_ref(pa);
            } else if (port_as_map(g_as, at + p, pa, 4096ull, perm) != 0) {
                return neg(LX_ENOMEM);
            }
            g_fmap_pages++;
            p += 4096ull;
        }
    }
    /* 记账：munmap/mprotect/栈增长都靠这条链判断"这段地址是什么"。 */
    if (lx_vma_add(g_as, at, at + n, (u32)perm, vf, off) != 0) {
        if (dev_map != 0) {               /* 设备页已经挂上：回滚用户引用 */
            (void)port_as_unmap(g_as, at, n);
        }
#if C6OS_DEBUG_MM
        if (mm_interesting(at, n)) {
            mm_log("mmap-fail", at, n, prot, flags);
        }
#endif
        return neg(LX_ENOMEM);            /* 区间冲突/记账 OOM */
    }
#if C6OS_DEBUG_MM
    if (mm_interesting(at, n)) {
        mm_log("mmap-ok", at, n, prot, flags);
    }
#endif
    return at;
}

static u64 sys_mmap(u64 addr, u64 len, u64 prot, u64 flags, u64 fd, u64 off)
{
    return sys_mmap2(addr, len, prot, flags, fd, off);
}

/* mremap(2)：先支持私有匿名映射的缩小/搬移。Chrome 的 allocator 用它扩
 * malloc arena；真正的原地扩展先保守地走"新映射 + 拷贝 + 撤旧"。 */
static u64 sys_mremap(u64 old_addr, u64 old_len, u64 new_len, u64 flags,
                      u64 new_addr)
{
    LxVma *v;
    u64 osz = (old_len + 4095ull) & ~4095ull;
    u64 nsz = (new_len + 4095ull) & ~4095ull;
    u64 vf;
    u32 prot;
    u64 target;
    u64 i;

    if (osz == 0ull || nsz == 0ull ||
        (old_addr & 4095ull) != 0ull) {
        return neg(LX_EINVAL);
    }
    if ((flags & ~(LX_MREMAP_MAYMOVE | LX_MREMAP_FIXED)) != 0ull) {
        return neg(LX_EINVAL);
    }
    if ((flags & LX_MREMAP_FIXED) != 0ull) {
        if (new_addr == 0ull) {
            return neg(LX_EINVAL);
        }
        new_addr &= ~4095ull;
    } else if (new_addr != 0ull) {
        return neg(LX_EINVAL);
    }
    v = lx_vma_find(g_as, old_addr);
    if (v == (LxVma *)0 || old_addr + osz > v->end ||
        osz > v->end - old_addr) {
        return neg(LX_EFAULT);
    }
    prot = v->prot;
    vf = v->flags;
    {
        u64 old_off = v->file_off;

        if (nsz <= osz) {
            u64 keep_end = old_addr + nsz;

            if (nsz < osz) {
                (void)port_as_unmap(g_as, keep_end, osz - nsz);
            }
            lx_vma_remove(g_as, old_addr, old_addr + osz);
            if (lx_vma_add(g_as, old_addr, keep_end, prot, (u32)vf,
                           old_off) != 0) {
                return neg(LX_ENOMEM);
            }
            return old_addr;
        }
    }
    if ((vf & LX_VM_SHARED) != 0u || (vf & LX_VM_FILE) != 0u) {
        return neg(LX_ENOMEM);             /* 共享/文件映射暂不搬移 */
    }
    if ((flags & LX_MREMAP_MAYMOVE) == 0ull) {
        /* Linux 允许"原地长大"：只要 [old_addr+osz, old_addr+nsz) 里没有任何
         * 已存在的映射，就直接把这段 VMA 延长、新页按需/预映补上。
         * Chromium 启动早期会反复 mremap(stack_page, 0x1000, 0x2000, 0)
         * （flags=0，没有 MAYMOVE）——不实现这条每次都会 ENOMEM，上层按
         * OOM 处理就会走 PartitionAlloc 的 OnNoMemoryInternal →
         * IMMEDIATE_CRASH（G5 里线程 rip=0x68a0fbe 那个崩溃）。 */
        if (nsz > osz) {
            if (old_addr + nsz <= v->end) {
                /* 新范围本来就在同一个 VMA 里（Chrome 会对栈的子区间做
                 * mremap(0x1000→0x2000)），Linux 上直接成功。 */
                return old_addr;
            }
            if (lx_vma_find(g_as, old_addr + osz) == (LxVma *)0) {
                u64 old_off = v->file_off;

                lx_vma_remove(g_as, old_addr, old_addr + osz);
                if (lx_vma_add(g_as, old_addr, old_addr + nsz, prot,
                               (u32)vf, old_off) != 0) {
                    return neg(LX_ENOMEM);
                }
                (void)lx_vma_fault_range(g_as, old_addr + osz,
                                         old_addr + nsz,
                                         C6OS_PROT_R | C6OS_PROT_W);
                return old_addr;
            }
        }
        return neg(LX_ENOMEM);             /* 没有原地扩展路径 */
    }
    if (osz > 0x40000000ull || nsz > 0x40000000ull) {
        return neg(LX_ENOMEM);             /* 防内核逐字节拷贝把机器拖死 */
    }
    target = (flags & LX_MREMAP_FIXED) ? new_addr : 0ull;
    if (target != 0ull &&
        !(target + nsz <= old_addr || target >= old_addr + osz)) {
        return neg(LX_ENOMEM);             /* 重叠：先不支持 */
    }
    {
        u64 at = sys_mmap2(target, nsz, prot, LX_MAP_PRIVATE | LX_MAP_ANONYMOUS |
                           ((target != 0ull) ? LX_MAP_FIXED : 0ull), ~0ull, 0ull);

        if ((i64)at < 0) {
            return at;
        }
        target = at;
    }
    if (lx_vma_fault_range(g_as, target, target + osz,
                           C6OS_PROT_R | C6OS_PROT_W) != 0) {
        return neg(LX_ENOMEM);
    }
    for (i = 0ull; i < osz; i++) {
        *(u8 *)(target + i) = *(const u8 *)(old_addr + i);
    }
    (void)port_as_unmap(g_as, old_addr, osz);
    lx_vma_remove(g_as, old_addr, old_addr + osz);
    return target;
}

/* madvise(2)：MADV_DONTNEED/MADV_FREE 把私有匿名页还掉并保留 VMA；
 * 下次访问由缺页处理补零页（VMA 带 LX_VM_LAZY）。 */
static u64 sys_madvise(u64 addr, u64 len, u64 advice)
{
    u64 n = (len + 4095ull) & ~4095ull;
    u64 end;
    u64 at;
    LxVma *v;

    if ((addr & 4095ull) != 0ull) {
        return neg(LX_EINVAL);
    }
    if (len == 0ull) {
        return 0ull;
    }
    end = addr + n;
    if (end < addr) {
        return neg(LX_EINVAL);
    }
    /* Linux 要求整段已映射，中间有洞返回 ENOMEM（Chrome 对返回值做检查）。 */
    at = addr;
    while (at < end) {
        v = lx_vma_find(g_as, at);
        if (v == (LxVma *)0) {
            return neg(LX_ENOMEM);
        }
        at = (v->end < end) ? v->end : end;
    }
    if (advice == 8ull) {                     /* MADV_FREE：允许延迟回收，不动 */
        return 0ull;
    }
    if (advice != 4ull) {                     /* WILLNEED/NORMAL/HUGEPAGE/... 提示 */
        return 0ull;
    }
    /* MADV_DONTNEED：
     *   匿名私有页丢掉 → 再访问必须读到 0。这里把页表项拆掉并把 VMA 重新
     *   标成 LAZY，#PF 时补零页（以前只 unmap、VMA 没有 LAZY 标志，非 mmap
     *   来源的段丢了页就直接 SIGSEGV）。
     *   文件/共享映射的页保留（DONTNEED 是提示，允许"不丢"）；若真丢了，
     *   本内核没有页缓存，下次访问读不回文件内容。以前这里对文件映射返回
     *   EINVAL，glibc/PartitionAlloc 的 DiscardSystemPages 会当成失败。 */
    at = addr;
    while (at < end) {
        u64 e;

        v = lx_vma_find(g_as, at);
        if (v == (LxVma *)0) {
            break;                            /* 上面已校验过，防御性退出 */
        }
        e = (v->end < end) ? v->end : end;
        if ((v->flags & (LX_VM_FILE | LX_VM_SHARED)) == 0u) {
            (void)port_as_unmap(g_as, at, e - at);
            v->flags |= LX_VM_LAZY;
        }
        at = e;
    }
    return 0ull;
}

static 

void lx_syscall_do(LxRegs *r)
{
    u64 nr = r->rax;
    u64 a0 = r->rdi;

    {
        LxProc *scp = lx_cur_proc();

        if (scp != (LxProc *)0) {
            scp->sc_ring[scp->sc_pos & 63u] = (u32)nr;
            scp->sc_pos++;
        }
    }
    u64 a1 = r->rsi;
    u64 a2 = r->rdx;
    u64 a3 = r->r10;
    u64 a4 = r->r8;
    u64 a5 = r->r9;

    switch (nr) {
    case LX_SYS_writev:
        r->rax = lx_proc_writev(a0, a1, a2);
        return;
    case LX_SYS_readv:
        r->rax = lx_proc_readv(a0, a1, a2);
        return;

    case LX_SYS_write:
        r->rax = lx_proc_write(a0, a1, a2);
        return;
    case LX_SYS_read:
        r->rax = lx_proc_read(a0, a1, a2);
        return;

    case LX_SYS_open:
        /* open(path, flags, mode)：老 syscall。glibc 走的是 openat，
         * 所以这条一直到 M11-3 的裸 syscall 程序才被踩到——参数顺序不同，
         * 这里按 dirfd=AT_FDCWD 转给共用的实现。 */
        r->rax = lx_fs_openat((u64)0 - 100ull, a0, a1, a2);
        return;

    case LX_SYS_openat:
        r->rax = lx_fs_openat(a0, a1, a2, a3);
        return;

    /* M15-1b：写类 syscall（*at 的 dirfd 按 int 符号/零扩展兼容，fs.c 里处理） */
    case LX_SYS_mkdirat:
        r->rax = lx_fs_mkdirat((i64)(i32)a0, a1, a2);
        return;
    case LX_SYS_mkdir:
        r->rax = lx_fs_mkdirat((u64)0 - 100ull, a0, a1);
        return;
    case LX_SYS_rmdir:
        r->rax = lx_fs_rmdir(a0);
        return;
    case LX_SYS_unlinkat:
        r->rax = lx_fs_unlinkat((i64)(i32)a0, a1, a2);
        return;
    case LX_SYS_unlink:
        r->rax = lx_fs_unlinkat((u64)0 - 100ull, a0, 0ull);
        return;
    case LX_SYS_renameat:
        r->rax = lx_fs_renameat((i64)(i32)a0, a1, (i64)(i32)a2, a3);
        return;
    case LX_SYS_rename:
        r->rax = lx_fs_renameat((u64)0 - 100ull, a0, (u64)0 - 100ull, a1);
        return;
    case LX_SYS_truncate:
        r->rax = lx_fs_truncate(a0, a1);
        return;
    case LX_SYS_ftruncate:
        r->rax = lx_fs_ftruncate(a0, a1);
        return;
    case LX_SYS_chmod:
        r->rax = lx_fs_chmod(a0, a1);
        return;
    case LX_SYS_fchmodat:
        /* fchmodat(dirfd, path, mode, flags)：dirfd 按 int 解析 */
        r->rax = lx_fs_chmod_pathat((i64)(i32)a0, a1, a2);
        return;
    case LX_SYS_fchmod:
        /* fchmod(fd, mode)：fd 有效就成功（单用户无权限校验） */
        r->rax = (lx_fdtab_get((lx_cur_proc() != (LxProc *)0) ? lx_cur_proc()->fd
                               : (LxFdTab *)0, a0) != (LxFile *)0) ? 0ull
                                                                   : neg(LX_EBADF);
        return;
    /* M57：chown 族（单用户：接受并忽略 uid/gid，只做存在性校验）。 */
    case LX_SYS_chown:
        r->rax = lx_fs_chownat((u64)0 - 100ull, a0, a1, a2, 0u);
        return;
    case LX_SYS_lchown:
        r->rax = lx_fs_chownat((u64)0 - 100ull, a0, a1, a2, 1u);
        return;
    case LX_SYS_fchownat:
        r->rax = lx_fs_chownat(a0, a1, a2, a3,
                               (a4 & 0x100ull) != 0ull ? 1u : 0u); /* AT_SYMLINK_NOFOLLOW */
        return;
    case LX_SYS_fchown:
        r->rax = (lx_fdtab_get((lx_cur_proc() != (LxProc *)0) ? lx_cur_proc()->fd
                               : (LxFdTab *)0, a0) != (LxFile *)0) ? 0ull
                                                                   : neg(LX_EBADF);
        return;
    /* M57：链接/设备节点族。 */
    case LX_SYS_symlink:
        r->rax = lx_fs_symlinkat(a0, (u64)0 - 100ull, a1);
        return;
    case LX_SYS_symlinkat:
        r->rax = lx_fs_symlinkat(a0, (i64)(i32)a2, a1);   /* old, newdirfd, new */
        return;
    case LX_SYS_link:
        r->rax = lx_fs_linkat((u64)0 - 100ull, a0, (u64)0 - 100ull, a1);
        return;
    case LX_SYS_linkat:
        r->rax = lx_fs_linkat((i64)(i32)a0, a1, (i64)(i32)a2, a3);
        return;
    case LX_SYS_mknod:
        r->rax = lx_fs_mknodat((u64)0 - 100ull, a0, a1, a2);
        return;
    case LX_SYS_mknodat:
        r->rax = lx_fs_mknodat((i64)(i32)a0, a1, a2, a3);
        return;
    case LX_SYS_statfs:
        r->rax = lx_fs_statfs(a0, a1);
        return;
    case LX_SYS_fstatfs:
        /* fstatfs 的 a0 是 fd 而不是用户路径：两个 syscall 分开走，
         * 不能再共用 lx_fs_statfs（它现在会解析路径）。 */
        r->rax = lx_fs_fstatfs(a0, a1);
        return;
    case LX_SYS_utimensat:
        r->rax = lx_fs_utimensat((i64)(i32)a0, a1, a2);
        return;

    case LX_SYS_close:
        r->rax = lx_proc_close(a0);
        return;

    case LX_SYS_lseek:
        r->rax = lx_fs_lseek(a0, a1, a2);
        return;

    case LX_SYS_fstat:
        r->rax = lx_fs_fstat(a0, a1);
        return;

    case LX_SYS_newfstatat:
        r->rax = lx_fs_statat(a0, a1, a2, a3);
        return;

    case LX_SYS_statx:
        /* statx(dirfd, path, flags, mask, statx_buf)：mask(a3) 只作提示，
         * 本内核统一返回 BASIC_STATS，忽略具体请求位。 */
        r->rax = lx_fs_statx(a0, a1, a2, a4);
        return;

    case LX_SYS_copy_file_range:
        /* copy_file_range(fd_in, off_in*, fd_out, off_out*, len, flags) */
        r->rax = lx_fs_copy_file_range(a0, a1, a2, a3, a4, a5);
        return;

    case LX_SYS_fallocate:
        /* fallocate(fd, mode, offset, len) */
        r->rax = lx_fs_fallocate(a0, a1, a2, a3);
        return;

    case LX_SYS_stat:
        /* M12：老的 stat(path, buf)（x86_64 上是 4 号）。musl 编的是
         * newfstatat，但 Alpine 里的 busybox 是**静态老版本调用**混着用，
         * ash 的 lineedit 初始化时就会踩到；不认的话它直接 ENOSYS 退出。
         * 语义就是 newfstatat(AT_FDCWD, path, buf, 0)。 */
        r->rax = lx_fs_statat((u64)0 - 100ull, a0, a1, 0ull);
        return;

    case LX_SYS_lstat:
        r->rax = lx_fs_statat((u64)0 - 100ull, a0, a1, LX_AT_SYMLINK_NOFOLLOW);
        return;

    case LX_SYS_getdents64:
        r->rax = lx_fs_getdents64(a0, a1, a2);
        return;

    case LX_SYS_access:
        r->rax = lx_fs_access(a0, a1);
        return;
    case LX_SYS_faccessat:
    case LX_SYS_faccessat2:
        /* faccessat(dirfd, path, mode, flags)；faccessat2 只多一个 flags，
         * 语义相同。Chrome 131 会调 439，以前 ENOSYS 会让它的文件检查
         * 走异常分支。 */
        r->rax = lx_fs_faccessat(a0, a1, a2, a3);
        return;
    case LX_SYS_fchdir:
        /* fchdir(fd)：切到已打开目录 fd */
        r->rax = lx_fs_fchdir(a0);
        return;

    case LX_SYS_getcwd:
    {
        const char *cwd = lx_fs_cwd();
        u64 n = 0ull;
        u64 len;

        while (cwd[n] != '\0') {
            n++;
        }
        len = 1ull + n;                    /* 前导 '/' + cwd */
        if (a1 < len + 1ull) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (lx_user_ok(a0, len + 1ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        *(u8 *)a0 = '/';
        for (n = 0ull; cwd[n] != '\0'; n++) {
            *(u8 *)(a0 + 1ull + n) = (u8)cwd[n];
        }
        *(u8 *)(a0 + 1ull + n) = 0;
        r->rax = len;
        return;
    }

    case LX_SYS_exit:                      /* 只结束当前线程 */
        if (lx_proc_tgid() == lx_proc_tid()) {
            LxProc *scp = lx_cur_proc();
            u32 k;

            port_puts("\n[lx] exit(");
            put_dec(a0);
            port_puts(") —— 用户进程正常结束\n");
            port_puts("[sc] exit pid=");
            put_hex((scp != (LxProc *)0) ? (u64)scp->pid : 0ull);
            port_puts(" last16:");
            for (k = 0u; k < 16u; k++) {
                port_puts(" ");
                put_hex((scp != (LxProc *)0)
                            ? (u64)scp->sc_ring[(scp->sc_pos + k) & 15u]
                            : 0ull);
            }
            port_puts("\n");
        }
        lx_proc_exit(a0);                  /* 不返回 */
        return;

    case LX_SYS_exit_group:                /* 整组退出 */
        {
            u32 k;

            LxProc *scp = lx_cur_proc();

            port_puts("[sc] pid=");
            put_hex((scp != (LxProc *)0) ? (u64)scp->pid : 0ull);
            port_puts(" tgid=");
            put_hex((scp != (LxProc *)0) ? (u64)scp->tgid : 0ull);
            port_puts(" last16:");
            for (k = 0u; k < 16u; k++) {
                port_puts(" ");
                put_hex((scp != (LxProc *)0)
                            ? (u64)scp->sc_ring[(scp->sc_pos + k) & 15u]
                            : 0ull);
            }
            port_puts("\n");
        }
        lx_proc_exit_group(a0);            /* 不返回 */
        return;

    case LX_SYS_brk:
        r->rax = sys_brk(a0);
        return;

    case LX_SYS_mmap:
        r->rax = sys_mmap(a0, a1, a2, a3, a4, a5);
        /* 失败诊断：PartitionAlloc 把任意一次分配失败变成整个线程的
         * IMMEDIATE_CRASH（OnNoMemoryInternal），所以每次 ENOMEM 都要能
         * 在串口里看到参数，否则只能靠猜是哪笔分配失败。 */
        if ((i64)r->rax < 0) {
            port_puts("[mm] mmap fail addr=");
            put_hex(a0);
            port_puts(" len=");
            put_hex(a1);
            port_puts(" prot=");
            put_hex(a2);
            port_puts(" flags=");
            put_hex(a3);
            port_puts(" fd=");
            put_dec(a4);
            port_puts(" ret=");
            put_hex(r->rax);
            port_puts("\n");
        }
        return;

    case LX_SYS_pread64:
        r->rax = lx_fs_pread(a0, a1, a2, a3);
        return;

    case LX_SYS_pwrite64:
        /* pwrite(fd, buf, count, offset)：a3=r10 是 offset 低 32 位 */
        r->rax = lx_fs_pwrite(a0, a1, a2, a3);
        return;

    case LX_SYS_preadv:
        /* preadv(fd, iov, iovcnt, offset) */
        r->rax = lx_fs_preadv(a0, a1, a2, a3);
        return;

    case LX_SYS_pwritev:
        /* pwritev(fd, iov, iovcnt, offset) */
        r->rax = lx_fs_pwritev(a0, a1, a2, a3);
        return;

    case LX_SYS_preadv2:
        /* preadv2(fd, iov, iovcnt, offset, flags)：flags 是第 5 参数=a4，仅支持 0 */
        if (a4 != 0ull) { r->rax = neg(LX_EOPNOTSUPP); return; }
        r->rax = lx_fs_preadv(a0, a1, a2, a3);
        return;

    case LX_SYS_pwritev2:
        /* pwritev2(fd, iov, iovcnt, offset, flags)：flags 是第 5 参数=a4，仅支持 0 */
        if (a4 != 0ull) { r->rax = neg(LX_EOPNOTSUPP); return; }
        r->rax = lx_fs_pwritev(a0, a1, a2, a3);
        return;

    case LX_SYS_munmap:
        {
            u64 mn = (a1 + 4095ull) & ~4095ull;

            /* 先作废记账再还页：反过来会让缺页在"页已还、VMA 还在"的窗口里
             * 重新分配页，把 munmap 变成空操作。 */
            lx_vma_remove(g_as, a0, a0 + mn);
            (void)port_as_unmap(g_as, a0, mn);
            /* 顶部回收（LIFO 场景）：mmap 的地址空间是向下增长的 bump
             * 分配器，贴顶部的 unmap 把指针提回去。并发/交错场景下还不够
             * （见 tests/mstress.c 的复现），但先把最常见的一档修掉。 */
            if (a0 + mn == g_mmap_top) {
                g_mmap_top = a0;
            }
            r->rax = 0ull;
        }
        return;

    case LX_SYS_mprotect:
        {
            u64 mlen = (a1 + 4095ull) & ~4095ull;
            u64 end;

            /* Linux 语义：addr 必须页对齐（否则 EINVAL）；prot 只认低 3 位 +
             * PROT_SEM(0x8)/PROT_GROWSDOWN/PROT_GROWSUP；len=0 直接成功。 */
            if ((a0 & 4095ull) != 0ull ||
                (a2 & ~0x0300010full) != 0ull) {
                r->rax = neg(LX_EINVAL);
                return;
            }
            if (a1 == 0ull) {
                r->rax = 0ull;
                return;
            }
            end = a0 + mlen;
            if (end < a0) {
                r->rax = neg(LX_ENOMEM);
                return;
            }

#if C6OS_DEBUG_MM
            if (mm_interesting(a0, a1)) {
                mm_log("mprotect", a0, a1, a2, 0ull);
            }
#endif

            /* 先过 VMA：Linux 对"保护一段没映射的地址"返回 ENOMEM。只改页表
             * 而不管记账，会让后续 munmap/栈增长按旧属性判断。 */
            if (lx_vma_protect(g_as, a0, end, (u32)a2) != 0) {
                r->rax = neg(LX_ENOMEM);
                return;
            }
            /* 再改已存在的 PTE。惰性页没有 PTE 可改：VMA 记账成功就算成功，
             * 页会在缺页时按新 prot 生成（Linux 对未触碰页同样不做事）。
             * port_as_protect 缺页时跳过继续；只有 COW 私有化分配失败（-3）
             * 才是真 ENOMEM。PROT_NONE 把 PTE 改成不可访问，之后任何访问走
             * #PF → SIGSEGV（PartitionAlloc 的 guard page 依赖这个）。 */
            /* 加 W 之前把"共享的只读文件缓存页"私有化：这些页可能同时被
             * 别的进程映射（G6 零拷贝），直接置 W 会让写入漏到别人那里。 */
            if ((a2 & C6OS_PROT_W) != 0ull) {
                u64 pg;

                for (pg = a0; pg < end; pg += 4096ull) {
                    (void)lx_vma_cow(g_as, pg);
                }
            }
            {
                int prc = port_as_protect(g_as, a0, mlen, (u32)a2);

                if (prc == -3) {
                    r->rax = neg(LX_ENOMEM);
                    return;
                }
            }
            r->rax = 0ull;
        }
        return;

    case LX_SYS_msync:
        /* 匿名页没有回写后端：整段在 VMA 内就算成功，否则 ENOMEM（Linux 语义）。
         * 文件映射的脏页回写等 M15 的页缓存落地后再补。 */
        r->rax = (lx_vma_covered(g_as, a0,
                                 a0 + ((a1 + 4095ull) & ~4095ull)) != 0)
                 ? 0ull : neg(LX_ENOMEM);
        return;

    case LX_SYS_poll:
        /* 8 字节一项：{ i32 fd; i16 events; i16 revents; } */
        if (lx_user_ok(a0, a1 * 8ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        r->rax = (u64)lx_proc_poll(a0, a1, (i64)(i32)a2);
        return;

    case LX_SYS_ppoll:
        {
            i64 to = -1;

            if (a2 != 0ull) {
                if (lx_user_ok(a2, 16ull, C6OS_PROT_R) == 0) {
                    r->rax = neg(LX_EFAULT);
                    return;
                }
                if (*(const i64 *)a2 == 0 && *(const i64 *)(a2 + 8ull) == 0) {
                    to = 0;                  /* 零超时 = 立即返回 */
                }
            }
            if (lx_user_ok(a0, a1 * 8ull, C6OS_PROT_W) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            r->rax = (u64)lx_proc_poll(a0, a1, to);
        }
        return;

    /* M16-1a：select/pselect6。select 的 timeout 是 struct timeval{sec,usec}，
     * pselect6 是 struct timespec{sec,nsec} + 第 5 参 sigmask（单线程下忽略）。
     * 统一转成毫秒喂给 lx_proc_select；timeout=NULL → -1（无限等）。 */
    case LX_SYS_select:
        {
            i64 to = -1;

            if (a4 != 0ull) {
                if (lx_user_ok(a4, 16ull, C6OS_PROT_R) == 0) {
                    r->rax = neg(LX_EFAULT);
                    return;
                }
                to = *(const i64 *)a4 * 1000ll + *(const i64 *)(a4 + 8ull) / 1000ll;
                if (to < 0) {
                    to = -1;
                }
            }
            r->rax = (u64)lx_proc_select((i32)(i32)a0, a1, a2, a3, to);
        }
        return;

    case LX_SYS_eventfd2:
        r->rax = lx_proc_eventfd2(a0, a1);
        return;

    case LX_SYS_inotify_init:
        r->rax = lx_proc_eventfd2(0ull, 0ull);
        return;
    case LX_SYS_inotify_init1:
        r->rax = lx_proc_eventfd2(0ull, a0);
        return;
    case LX_SYS_inotify_add_watch:
        /* 没有真正的 fs notify 后端：给一个合法 watch 句柄，不产生事件。
         * Chrome 的 file_path_watcher 在无事件时走超时轮询，不会误判。 */
        if (lx_user_ok(a1, 1ull, C6OS_PROT_R) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            r->rax = 1ull;
        }
        return;
    case LX_SYS_inotify_rm_watch:
        r->rax = 0ull;
        return;

    case LX_SYS_pselect6:
        {
            i64 to = -1;

            if (a4 != 0ull) {
                if (lx_user_ok(a4, 16ull, C6OS_PROT_R) == 0) {
                    r->rax = neg(LX_EFAULT);
                    return;
                }
                to = *(const i64 *)a4 * 1000ll + *(const i64 *)(a4 + 8ull) / 1000000ll;
                if (to < 0) {
                    to = -1;
                }
            }
            r->rax = (u64)lx_proc_select((i32)(i32)a0, a1, a2, a3, to);
        }
        return;

    case LX_SYS_arch_prctl:
        if (a0 == LX_ARCH_SET_FS) {
            if (lx_cur_proc() != (LxProc *)0) {
                lx_cur_proc()->fs_base = a1;
            }
            port_user_set_fsbase(a1);
            r->rax = 0ull;
            return;
        }
        if (a0 == LX_ARCH_GET_FS) {
            if (lx_user_ok(a1, 8ull, C6OS_PROT_W) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            *(u64 *)a1 = (lx_cur_proc() != (LxProc *)0)
                             ? lx_cur_proc()->fs_base
                             : port_user_get_fsbase();
            r->rax = 0ull;
            return;
        }
        r->rax = neg(LX_EINVAL);
        return;

    case LX_SYS_set_tid_address:
        r->rax = lx_proc_set_tid_address(a0);
        return;

    case LX_SYS_set_robust_list:
        r->rax = 0ull;
        return;

    case LX_SYS_rseq:
        /* 我们没有可重启序列（不做抢占），**不能**假成功：登记成功意味着内核
         * 会维护那块 rseq 区，而我们不会。返回 ENOSYS 让 glibc 走回退路径，
         * 这正是老内核的行为。 */
        r->rax = neg(LX_ENOSYS);
        return;

    case LX_SYS_getrlimit:
    case LX_SYS_setrlimit: {
        /* getrlimit(resource, rlim*) / setrlimit(resource, rlim*) */
        LxProc *p = lx_cur_proc();
        u32 res = (u32)a0;

        if (p == (LxProc *)0 || res >= LX_NLIMITS || a1 == 0ull ||
            lx_user_ok(a1, 16ull, (nr == LX_SYS_setrlimit) ? C6OS_PROT_R : C6OS_PROT_W) == 0) {
            r->rax = neg((res >= LX_NLIMITS || a1 == 0ull) ? LX_EINVAL : LX_EFAULT);
            return;
        }
        if (nr == LX_SYS_getrlimit) {
            *(u64 *)a1 = p->rlim[res];
            *(u64 *)(a1 + 8ull) = p->rlim_max[res];
        } else {
            u64 cur = *(const u64 *)a1;
            u64 mx = *(const u64 *)(a1 + 8ull);
            if (cur > mx && mx != LX_RLIM_INFINITY) { r->rax = neg(LX_EINVAL); return; }
            p->rlim[res] = cur;
            p->rlim_max[res] = mx;
        }
        r->rax = 0ull;
        return;
    }
    case LX_SYS_prlimit64: {
        /* prlimit64(pid, resource, new_rlim*, old_rlim*)；仅支持 pid==self */
        LxProc *p = lx_cur_proc();
        u32 res = (u32)a1;

        if (p == (LxProc *)0 || res >= LX_NLIMITS) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (a0 != 0ull && a0 != (u64)p->pid) { r->rax = neg(LX_ESRCH); return; }
        if (a2 != 0ull) {
            u64 cur, mx;
            if (lx_user_ok(a2, 16ull, C6OS_PROT_R) == 0) { r->rax = neg(LX_EFAULT); return; }
            cur = *(const u64 *)a2;
            mx = *(const u64 *)(a2 + 8ull);
            if (cur > mx && mx != LX_RLIM_INFINITY) { r->rax = neg(LX_EINVAL); return; }
            p->rlim[res] = cur;
            p->rlim_max[res] = mx;
        }
        if (a3 != 0ull) {
            if (lx_user_ok(a3, 16ull, C6OS_PROT_W) == 0) { r->rax = neg(LX_EFAULT); return; }
            *(u64 *)a3 = p->rlim[res];
            *(u64 *)(a3 + 8ull) = p->rlim_max[res];
        }
        r->rax = 0ull;
        return;
    }
    case LX_SYS_getrusage:
        /* getrusage(who, ru*)：返回全零 rusage（144B），不引入计时统计。 */
        if (a0 > 2ull || a1 == 0ull || lx_user_ok(a1, 144ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        for (u64 i = 0ull; i < 144ull; i++) { ((u8 *)a1)[i] = 0u; }
        r->rax = 0ull;
        return;
    case LX_SYS_getpriority:
    case LX_SYS_setpriority: {
        /* getpriority(which, who) / setpriority(which, who, prio)；
         * Linux 语义：getpriority 返回 20-nice（值越大越友好），
         * setpriority 的 prio 是 20-nice 的"向上"值 —— 用 -prio 得 nice。 */
        LxProc *p = lx_cur_proc();

        if (p == (LxProc *)0) { r->rax = neg(LX_EINVAL); return; }
        if (nr == LX_SYS_getpriority) {
            if (a0 > 2ull || (a0 == 1ull && (u32)a1 != p->pgid)) {
                r->rax = neg(LX_ESRCH);
                return;
            }
            r->rax = (u64)(i64)(20 - p->nice);
        } else {
            i32 prio;
            if (a0 > 2ull) { r->rax = neg(LX_EINVAL); return; }
            prio = (i32)(i64)a2;
            if (prio < -20) { prio = -20; }
            if (prio > 19) { prio = 19; }
            p->nice = prio;                /* setpriority 第 3 参数就是 nice */
            r->rax = 0ull;
        }
        return;
    }
    case LX_SYS_mlock:
    case LX_SYS_munlock:
        /* 我们不换出页，锁住内存是天然成立的；接受并成功返回。 */
        r->rax = 0ull;
        return;
    case LX_SYS_sethostname:
        /* hostname 只在 uname.nodename 里体现（c6os）；sethostname 静默接受。 */
        if (a1 > 64ull) { r->rax = neg(LX_EINVAL); return; }
        r->rax = 0ull;
        return;
    case LX_SYS_fsync:
    case LX_SYS_fdatasync: {
        /* fsync/fdatasync(fd)：把 fd 的脏数据刷盘。VFS 后端 LOS_FsSync
         * 当前是无缓冲写通（no-op 成功），故只校验 fd 存在并返 0。 */
        LxProc *p = lx_cur_proc();
        LxFile *f = lx_fdtab_get((p != (LxProc *)0) ? p->fd : (LxFdTab *)0, a0);

        if (f == (LxFile *)0) { r->rax = neg(LX_EBADF); return; }
        r->rax = 0ull;                 /* LOS_FsSync 成功（写通，无脏页） */
        return;
    }
    case LX_SYS_flock: {
        /* flock(fd, operation)：咨询锁。单进程协作内核 + 无共享写者，
         * 锁状态记在 LxFile 上即可。LOCK_UN 解锁；LOCK_SH/EX 上锁；
         * LOCK_NB  contention 才返回 EWOULDBLOCK（我们无争用，恒成功）。 */
        LxProc *p = lx_cur_proc();
        LxFile *f = lx_fdtab_get((p != (LxProc *)0) ? p->fd : (LxFdTab *)0, a0);

        if (f == (LxFile *)0) { r->rax = neg(LX_EBADF); return; }
        {
            u32 op = (u32)a1;
            u32 typ = op & 0x3u;        /* SH=1 EX=2 UN=3(UN&3)，NB=4 位在外 */

            if ((op & LX_LOCK_UN) != 0u) {
                f->lock = 0u;
            } else if (typ == LX_LOCK_SH || typ == LX_LOCK_EX) {
                f->lock = typ;         /* 无争用，直接记为已锁 */
            } else {
                r->rax = neg(LX_EINVAL);
                return;
            }
        }
        r->rax = 0ull;
        return;
    }
    case LX_SYS_sync:
    case LX_SYS_syncfs:
        /* sync()/syncfs(fd)：全局/单 fs 刷盘，写通无脏页，恒成功。 */
        r->rax = 0ull;
        return;

    case LX_SYS_readlink:
        /* readlink(path, buf, bufsiz) == readlinkat(AT_FDCWD, ...) */
        if (user_streq(a0, "/proc/self/exe") != 0) {
            char p[128];
            u64 n = lx_proc_exe(p, sizeof(p));

            if (n == 0ull) { r->rax = neg(LX_ENOENT); return; }
            if (a2 < n) { r->rax = neg(LX_EINVAL); return; }
            if (lx_user_ok(a1, n, C6OS_PROT_W) == 0) { r->rax = neg(LX_EFAULT); return; }
            for (u64 i = 0; i < n; i++) { *(u8 *)(a1 + i) = (u8)p[i]; }
            r->rax = n;
            return;
        }
        /* M56：真实 initramfs 符号链接（/proc/self/exe 特例上面已处理）。 */
        r->rax = lx_fs_readlinkat((u64)0 - 100ull, a0, a1, a2);
        return;

    case LX_SYS_readlinkat:
        if (user_streq(a1, "/proc/self/exe") != 0) {
            char p[128];
            u64 n = lx_proc_exe(p, sizeof(p));

            if (n == 0ull) { r->rax = neg(LX_ENOENT); return; }
            if (a3 < n) { r->rax = neg(LX_EINVAL); return; }
            if (lx_user_ok(a2, n, C6OS_PROT_W) == 0) { r->rax = neg(LX_EFAULT); return; }
            for (u64 i = 0; i < n; i++) { *(u8 *)(a2 + i) = (u8)p[i]; }
            r->rax = n;
            return;
        }
        /* M56：真实 initramfs 符号链接（dirfd 版本）。 */
        r->rax = lx_fs_readlinkat(a0, a1, a2, a3);
        return;

    case LX_SYS_getrandom:
        r->rax = sys_getrandom(a0, a1, a2);
        return;

    case LX_SYS_fork:
        r->rax = lx_proc_fork(r);
        return;

    case LX_SYS_vfork:
        /* 真 vfork：CLONE_VM|CLONE_VFORK，父进程挂起到子进程 exec/exit。 */
        r->rax = lx_proc_clone_thread(r, LX_CLONE_VM | LX_CLONE_VFORK,
                                      0ull, 0ull, 0ull, 0ull);
        return;

    case LX_SYS_clone:
        if ((a0 & LX_CLONE_VM) != 0ull) {
            r->rax = lx_proc_clone_thread(r, a0, a1, a2, a3, a4);
        } else {
            r->rax = lx_proc_fork(r);
            if (r->rax != 0ull && (i64)r->rax > 0) {
                if (a2 != 0ull && lx_user_ok(a2, 4ull, C6OS_PROT_W) != 0) {
                    *(u32 *)a2 = 0u;
                }
                if (a3 != 0ull && lx_user_ok(a3, 4ull, C6OS_PROT_W) != 0) {
                    *(u32 *)a3 = 0u;
                }
            }
        }
        return;

    case LX_SYS_clone3:
        {
            u64 ca[11];
            u64 cf;
            u64 stk;
            u64 ssz;
            u64 ptid;
            u64 ctid;
            u64 tls;
            u32 k;

            if (lx_user_ok(a0, 88ull, C6OS_PROT_R) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            for (k = 0u; k < 11u; k++) {
                ca[k] = *(const u64 *)(a0 + (u64)k * 8ull);
            }
            cf = ca[0];
            ctid = ca[2];
            ptid = ca[3];
            stk = ca[5];
            ssz = ca[6];
            tls = ca[7];
            if ((cf & LX_CLONE_VM) != 0ull) {
                r->rax = lx_proc_clone_thread(r, cf, stk + ssz, ptid, ctid, tls);
            } else {
                r->rax = lx_proc_fork(r);
            }
        }
        return;

    case LX_SYS_execve:
        r->rax = lx_proc_execve(a0, a1, a2, r);
        return;

    case LX_SYS_wait4:
        /* Linux 的 pid 参数是 int：glibc 传 -1 时上游高 32 位不可信（常是零
         * 扩展），这里必须按 int 截断再符号扩展，否则 -1 会变成 +4294967295，
         * 进程表里找不到任何子进程，wait() 直接 ECHILD。*/
        r->rax = lx_proc_wait4((i64)(i32)a0, a1, a2, a3);
        return;

    case LX_SYS_waitid:
        /* waitid(idtype, id, siginfo*, options, rusage*)
         * idtype/id 都是 int 语义，按 32 位截断。 */
        r->rax = lx_proc_waitid((u32)a0, (u32)a1, a2, a3, a4);
        return;

    case LX_SYS_pipe:
        /* pipe(2) 只有 1 个参数：rsi 是残留值，绝不能当 pipe2 的 flags。
         * glibc busybox 恰好 rsi=0 蒙混过关，musl ash 的 rsi 是栈地址，
         * 传下去会被当成非法 flags → EINVAL → "can't create pipe"。 */
        r->rax = lx_proc_pipe2(a0, 0ull);
        return;
    case LX_SYS_pipe2:
        r->rax = lx_proc_pipe2(a0, a1);
        return;

    case LX_SYS_dup:
        r->rax = lx_proc_dup(a0);
        return;

    case LX_SYS_dup2:
        r->rax = lx_proc_dup2(a0, a1);
        return;

    case LX_SYS_getppid:
        if (lx_cur_proc() != (LxProc *)0) {
            r->rax = (u64)lx_cur_proc()->ppid;
        } else {
            r->rax = 0ull;
        }
        return;

    case LX_SYS_rt_sigaction:
        r->rax = lx_sig_action((u32)a0, a1, a2);
        return;

    case LX_SYS_rt_sigprocmask:
        r->rax = lx_sig_procmask((u32)a0, a1, a2);
        return;

    case LX_SYS_rt_sigtimedwait:   /* M55 */
        r->rax = lx_sig_timedwait(a0, a1, a2, a3);
        return;

    case LX_SYS_rt_sigreturn:
        r->rax = lx_sig_return(r);
        return;

    case LX_SYS_sigaltstack:
        r->rax = lx_sig_altstack(a0, a1);
        return;

    /* M60：ptrace。crashpad 在 guest 里 attach 崩溃进程、读寄存器与栈，
     * 这是把 renderer 的真实崩溃调用栈打出来的唯一通道。
     * 实现与请求号见 linux/ptrace.c；a1 是 i64（-1 也有意义）。 */
    case LX_SYS_ptrace:
        r->rax = lx_ptrace(a0, (i64)a1, a2, a3);
        return;

    case LX_SYS_kill:
        /* M14-2：pid<=0 的三种广播语义（0=本组，-1=全体，<-1=指定组）。
         * shell 的 `kill -TERM -%d` 和 Ctrl-C 都靠它。 */
        if (a1 >= (u64)LX_NSIG) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (a1 != 0ull && lx_proc_send((i64)(i32)a0, (u32)a1) == 0) {
            r->rax = 0ull;
        } else if (a1 == 0ull && lx_proc_send((i64)(i32)a0, 0u) == 0) {
            r->rax = 0ull;              /* 0 号信号：只探测存在性 */
        } else {
            r->rax = neg(LX_ESRCH);
        }
        return;

    case LX_SYS_rt_tgsigqueueinfo:         /* (tgid, tid, sig, siginfo, ...) */
        if (a2 >= (u64)LX_NSIG) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (a2 != 0ull && lx_proc_find((i64)(i32)a1) == (LxProc *)0) {
            r->rax = neg(LX_ESRCH);
            return;
        }
        if (a2 != 0ull) {
            lx_sig_send_one(lx_proc_find((i64)(i32)a1), (u32)a2, 0);
        }
        r->rax = 0ull;
        return;

    case LX_SYS_membarrier:
        /* 内存屏障是性能提示；单核 + 顺序一致的 x86 直接成功。 */
        r->rax = 0ull;
        return;

    case LX_SYS_tkill:
        if (a1 >= (u64)LX_NSIG) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (a1 != 0ull && lx_proc_find((i64)(i32)a0) == (LxProc *)0) {
            r->rax = neg(LX_ESRCH);
            return;
        }
        if (a1 != 0ull) {
            lx_sig_send_one(lx_proc_find((i64)(i32)a0), (u32)a1, 0);
        }
        r->rax = 0ull;
        return;

    case LX_SYS_set_mempolicy:
        r->rax = 0ull;
        return;

    case LX_SYS_get_mempolicy:
        /* Chrome/V8 启动时探测 NUMA；没有 NUMA，回 MPOL_DEFAULT。 */
        if (a0 != 0ull && lx_user_ok(a0, 4ull, C6OS_PROT_W) != 0) {
            *(u32 *)a0 = 0u;
        }
        r->rax = 0ull;
        return;

    case LX_SYS_landlock_create_ruleset:
        /* 没实现 Landlock；ENOSYS 让沙箱走 fallback，而不是误判为有权限。 */
        r->rax = neg(LX_ENOSYS);
        return;

    case LX_SYS_tgkill:                    /* tgkill(tgid, tid, sig) */
        if (a2 >= (u64)LX_NSIG) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        if (a2 != 0ull && lx_proc_find((i64)(i32)a1) == (LxProc *)0) {
            r->rax = neg(LX_ESRCH);
            return;
        }
        if (a2 != 0ull) {
            lx_sig_send_one(lx_proc_find((i64)(i32)a1), (u32)a2, 0);
        }
        r->rax = 0ull;
        return;

    /* B1：setpgid 以前和 chdir 共用一个 case，`setpgid(pid, pgid)` 实际执行的是
     * `chdir(pid 的指针)`。拆成两条，各自按各自的语义走。 */
    case LX_SYS_setpgid:
        r->rax = lx_proc_setpgid((i64)(i32)a0, (i64)(i32)a1);
        return;

    case LX_SYS_chdir:
        r->rax = lx_fs_chdir(a0);           /* M12-4：真的换目录（含相对路径） */
        return;

    case LX_SYS_setsid:
        r->rax = lx_proc_setsid();
        return;

    case LX_SYS_umask:
        r->rax = 022ull;                    /* 单用户 root：记录后恒返回旧值 */
        return;

    case LX_SYS_fcntl:
        r->rax = lx_proc_fcntl(a0, a1, a2);
        return;

    case LX_SYS_dup3:
        r->rax = lx_proc_dup3(a0, a1, a2);
        return;

    case LX_SYS_getpgrp:
        /* getpgrp 和 getpgid 必须同值（ash 会拿它们和 TIOCGPGRP 比），
         * 现在两者都读同一个 pgid 字段，天然一致。 */
        r->rax = lx_proc_getpgrp();
        return;

    case LX_SYS_getpgid:
        r->rax = lx_proc_getpgid((i64)(i32)a0);
        return;

    case LX_SYS_getuid:
    case LX_SYS_geteuid:
    case LX_SYS_getgid:
    case LX_SYS_getegid:
    case LX_SYS_setuid:
    case LX_SYS_setgid:
        r->rax = 0ull;                     /* 单用户 root */
        return;

    case LX_SYS_ioctl:
        /* M14-2：TIOCSPGRP/TIOCGPGRP 是作业控制的核心 —— ash 启动时会
         * `tcsetpgrp(0, getpid())` 把前台组设成自己，然后用 kill(-pgid) 给
         * 整条作业发信号。以前一律 ENOTTY，ash 只能退回"没有作业控制"的模式。 */
        /* TIOCSCTTY (0x540E)：把 fd 设为控制终端。本内核只有一个全局串口
         * 终端（tty 已启用时 fd 0/1/2 就是它），没有 per-process ctty 表，
         * 所以"接受"即可成功；未启用 tty 时 ENOTTY。busybox/ash 只在
         * setsid 之后调它，返回 0 就能继续走作业控制流程。 */
        if (a1 == 0x540eull) {
            if (a0 <= 2ull && lx_tty_enabled() != 0u) {
                r->rax = 0ull;
            } else {
                r->rax = neg(LX_ENOTTY);
            }
            return;
        }
        if (a0 <= 2ull && (a1 == 0x5410ull || a1 == 0x540full)) {
            if (a1 == 0x5410ull) {         /* TIOCSPGRP：arg 是 pid_t* */
                i64 v;

                if (lx_user_ok(a2, 4ull, C6OS_PROT_R) == 0) {
                    r->rax = neg(LX_EFAULT);
                    return;
                }
                v = (i64)(*(const i32 *)a2);
                r->rax = lx_proc_tcsetpgrp((i64)(i32)a0, v);
                return;
            }
            if (lx_user_ok(a2, 4ull, C6OS_PROT_W) == 0) {   /* TIOCGPGRP */
                r->rax = neg(LX_EFAULT);
                return;
            }
            {
                u64 v = lx_proc_tcgetpgrp((i64)(i32)a0);

                if ((i64)v < 0) {
                    r->rax = v;
                    return;
                }
                *(i32 *)a2 = (i32)v;
            }
            r->rax = 0ull;
            return;
        }
        /* M35：必须按 fd 的**实际种类**判终端，不能只看 fd<=2 —— dup2 之后
         * fd 0/1/2 可能是管道/socket，此时 isatty() 必须返回 ENOTTY，否则
         * busybox cat 会当成终端走另一条路径，导致外部命令管道静默丢数据。 */
        {
            LxFile *iofe = lx_fdtab_get(lx_cur_proc() != (LxProc *)0
                                        ? lx_cur_proc()->fd : (LxFdTab *)0, a0);

            /* M59：socket fd 上的 SIOCGIF* 由网络层处理，别落回 ENOTTY */
            if (iofe != (LxFile *)0 && iofe->kind == LX_FD_SOCK) {
                r->rax = lx_sock_ioctl(a0, a1, a2);
                return;
            }
            if (iofe != (LxFile *)0 && iofe->node == LX_FD_CONSOLE &&
                lx_tty_enabled() != 0u) {
                r->rax = (u64)lx_tty_ioctl(a0, a1, a2);
                return;
            }
            if (iofe != (LxFile *)0 && iofe->kind == LX_FD_PTY) {
                i64 pr = lx_pty_ioctl(iofe->node, a1, a2,
                                      iofe->pos == 0ull ? 1u : 0u);

                r->rax = (pr < 0) ? neg((u64)(-pr)) : (u64)pr;
                return;
            }
            /* G2：/dev/fb0、/dev/input/event0 的 ioctl 走设备 ops。参数里的
             * 用户指针校验在各设备的实现里做（每种请求长度不同）。 */
            if (iofe != (LxFile *)0 && iofe->kind == LX_FD_DEV &&
                iofe->dev != 0u) {
                i64 dr = lx_dev_ioctl(lx_dev_of(iofe->node), (u32)a1, a2);

                r->rax = (u64)dr;
                return;
            }
        }
        r->rax = neg(LX_ENOTTY);
        return;

    case LX_SYS_time:
        {
            u64 now = wall_sec_();

            if (a0 != 0ull && lx_user_ok(a0, 8ull, C6OS_PROT_W) != 0) {
                *(u64 *)a0 = now;
            }
            r->rax = now;
        }
        return;

    /* M16-2：gettimeofday/clock_getres/clock_settime。墙钟优先取 x86 CMOS
     * RTC，没有 RTC 的 port 仍用 TSC 假时钟；time()/gettimeofday()/
     * clock_gettime() 都走同一个 wall_sec_()，三者不会互相矛盾。 */
    case LX_SYS_gettimeofday:
        {
            u64 now = wall_sec_();
            u64 usec = (port_cycles() / 1000ull) % 1000000ull;

            if (a0 != 0ull) {
                if (lx_user_ok(a0, 16ull, C6OS_PROT_W) == 0) {
                    r->rax = neg(LX_EFAULT);
                    return;
                }
                *(u64 *)a0 = (i64)now;
                *(u64 *)(a0 + 8ull) = (i64)usec;
            }
            if (a1 != 0ull && lx_user_ok(a1, 8ull, C6OS_PROT_W) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            r->rax = 0ull;                 /* 没有时区：不写 tz 也成功 */
        }
        return;

    case LX_SYS_clock_getres:
        if (lx_user_ok(a1, 16ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        if (a0 > 5ull) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        *(u64 *)a1 = 0ull;                 /* sec = 0 */
        *(u64 *)(a1 + 8ull) = 1000000ull;  /* nsec = 1ms */
        r->rax = 0ull;
        return;

    case LX_SYS_clock_settime:
        /* 没有 RTC 也没有可写的墙上时钟源：校验参数后明确返回 EPERM，
         * 不假成功（busybox date -s 会据此判断能不能设时间）。 */
        if (a0 > 5ull || lx_user_ok(a1, 16ull, C6OS_PROT_R) == 0) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        r->rax = neg(LX_EPERM);
        return;

    case LX_SYS_nanosleep:
        /* M12：busybox 的 lineedit 初始化时发 ESC[6n 问光标位置；终端不回话就
         * 靠这个超时兜底，再按默认 80 列继续。以前返回 ENOSYS，ash 直接退出。
         * 没有真时钟可用，就按请求时长忙等（上限 1 秒，别让用户等太久）。 */
        if (lx_user_ok(a0, 16ull, C6OS_PROT_R) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        {
            i64 sec = *(const i64 *)a0;
            i64 nsec = *(const i64 *)(a0 + 8ull);
            u64 ms;

            if (sec < 0 || nsec < 0) {
                r->rax = neg(LX_EINVAL);
                return;
            }
            ms = (u64)sec * 1000ull + (u64)nsec / 1000000ull;
            if (ms > 1000ull) {
                ms = 1000ull;              /* 上限：这只是个超时兜底 */
            }
            if (ms > 0ull) {
                /* 按 1ms 切片，每片让调度器跑一次：以前整段都在内核里硬等，
                 * 多线程程序里别的线程会被活活饿死（tests/tsig.c 里
                 * pthread_create 就是这么挂住的）。 */
                u64 k;

                for (k = 0ull; k < ms; k++) {
                    port_delay_ms(1u);
                    lx_sched_yield();
                }
            }
        }
        r->rax = 0ull;
        return;

    case LX_SYS_alarm:
        /* alarm(2)：SIGALRM 闹钟。TSC 截止时刻存在 LxProc 上，由
         * resched_/PIT tick 两处检查到点投递（见 proc.c 的 lx_proc_alarm_check）。 */
        r->rax = lx_proc_alarm(a0);
        return;

    case LX_SYS_getitimer:
    case LX_SYS_setitimer: {
        /* getitimer(which, cur*) / setitimer(which, new*, old*)
         * itimerval = {it_interval:{sec,usec}, it_value:{sec,usec}} 32B。
         * REAL 复用 alarm_deadline（alarm() 与 ITIMER_REAL 是同一个定时器），
         * VIRTUAL/PROF 用 itimer_deadline[1/2]，周期存 itimer_interval[3]。
         * 到期投递复用 lx_proc_alarm_check 检查点。 */
        LxProc *p = lx_cur_proc();
        u32 which = (u32)a0;

        if (p == (LxProc *)0 || which > LX_ITIMER_PROF) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        /* 回写旧值（getitimer 的 cur / setitimer 的 old） */
        {
            u64 dst = (nr == LX_SYS_getitimer) ? a1 : a2;
            u64 dl = (which == LX_ITIMER_REAL) ? p->alarm_deadline : p->itimer_deadline[which];
            u64 now = port_cycles();
            u64 remain = (dl != 0ull && now < dl) ? (dl - now) : 0ull;
            u64 iv = p->itimer_interval[which];

            if (dst != 0ull) {
                if (lx_user_ok(dst, 32ull, C6OS_PROT_W) == 0) { r->rax = neg(LX_EFAULT); return; }
                *(u64 *)dst = iv / 1000000000ull;                    /* interval.sec */
                *(u64 *)(dst + 8ull) = (iv % 1000000000ull) / 1000ull; /* interval.usec */
                *(u64 *)(dst + 16ull) = remain / 1000000000ull;      /* value.sec */
                *(u64 *)(dst + 24ull) = (remain % 1000000000ull) / 1000ull; /* value.usec */
            }
        }
        if (nr == LX_SYS_setitimer) {
            u64 newp = a1;
            u64 sec, usec, val;

            if (newp == 0ull || lx_user_ok(newp, 32ull, C6OS_PROT_R) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            sec = *(u64 *)(newp + 16ull);       /* it_value.sec */
            usec = *(u64 *)(newp + 24ull);      /* it_value.usec */
            p->itimer_interval[which] = (*(u64 *)newp * 1000000000ull) +
                                        (*(u64 *)(newp + 8ull) * 1000ull);
            val = (sec * 1000000000ull) + (usec * 1000ull);
            if (which == LX_ITIMER_REAL) {
                p->alarm_deadline = (val == 0ull) ? 0ull : port_cycles() + val;
            } else {
                p->itimer_deadline[which] = (val == 0ull) ? 0ull : port_cycles() + val;
            }
        }
        r->rax = 0ull;
        return;
    }

    case LX_SYS_clock_nanosleep:
        /* glibc 的 sleep() 走这个而不是 nanosleep(2)。参数和 nanosleep 一样在
         * a2（req）/a3（rem），a0=clockid、a1=flags（TIMER_ABSTIME 时 a2 是绝对
         * 时刻，但我们没有真时钟基准，统一按相对时长处理）。 */
        if (lx_user_ok(a2, 16ull, C6OS_PROT_R) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        {
            i64 sec = *(const i64 *)a2;
            i64 nsec = *(const i64 *)(a2 + 8ull);
            u64 ms;

            if (sec < 0 || nsec < 0 || nsec >= 1000000000ll) {
                r->rax = neg(LX_EINVAL);
                return;
            }
            ms = (u64)sec * 1000ull + (u64)nsec / 1000000ull;
            if (ms > 10000ull) {
                ms = 10000ull;             /* 上限：别让 test 把 QEMU 挂太久 */
            }
            if (ms > 0ull) {
                u64 k;

                for (k = 0ull; k < ms; k++) {
                    port_delay_ms(1u);
                    lx_sched_yield();
                }
            }
        }
        r->rax = 0ull;
        return;

    case LX_SYS_clock_gettime:
        /* 同理：nanosleep 的超时逻辑和 busybox 的时间戳都要它。
         * MONOTONIC 用 TSC 假时钟；REALTIME 走 wall_sec_()（x86 上是 RTC）。 */
        if (lx_user_ok(a1, 16ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        {
            u64 now = port_cycles() / 1000000ull;      /* 假设 ~1GHz 量级的 TSC */

            if (a0 == 1ull) {                          /* CLOCK_MONOTONIC */
                *(u64 *)a1 = (i64)(now / 1000ull);
                *(u64 *)(a1 + 8ull) = (i64)((now % 1000ull) * 1000000ull);
            } else {                                   /* CLOCK_REALTIME */
                *(u64 *)a1 = (i64)wall_sec_();
                *(u64 *)(a1 + 8ull) = (i64)((now % 1000ull) * 1000000ull);
            }
        }
        r->rax = 0ull;
        return;

    case LX_SYS_getpid:
        r->rax = (u64)lx_proc_tgid();
        return;

    case LX_SYS_gettid:
        r->rax = (u64)lx_proc_tid();
        return;

    case LX_SYS_uname:
        if (lx_user_ok(a0, 390ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
            return;
        }
        {
            u8 *u = (u8 *)a0;
            const char *vals[6];
            u64 f;
            u64 i;

            vals[0] = "Linux";
            vals[1] = "c6os";
            vals[2] = "6.1.0-c6os";
            vals[3] = "#1";
            vals[4] = "x86_64";
            vals[5] = "(none)";
            for (f = 0; f < 6ull; f++) {
                for (i = 0; i < 65ull; i++) {
                    u[f * 65ull + i] = 0;
                }
                for (i = 0; vals[f][i] != '\0' && i < 64ull; i++) {
                    u[f * 65ull + i] = (u8)vals[f][i];
                }
            }
        }
        r->rax = 0ull;
        return;

    case LX_SYS_capget:
        /* capget(header, data)：单用户内核没有 capability 模型，按
         * “version 3 (0x20080522)、全部 capability 为 0”回。Chromium 的
         * sandbox/linux/services/credentials.cc 会先 capget 再 capset，
         * 拿 ENOSYS 就直接 CHECK 崩（multiprocess 下子进程就是这么死的）。 */
        if (a0 == 0ull || a1 == 0ull ||
            lx_user_ok(a0, 8ull, C6OS_PROT_W) == 0 ||
            lx_user_ok(a1, 24ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        *(u32 *)a0 = 0x20080522u;
        *(u32 *)(a0 + 4ull) = 0u;
        {
            u64 ci;

            for (ci = 0ull; ci < 24ull; ci++) {
                *(u8 *)(a1 + ci) = 0u;
            }
        }
        r->rax = 0ull;
        return;
    case LX_SYS_capset:
        /* 接受任意 capability 设置：没有权限模型就不拦。 */
        r->rax = 0ull;
        return;

    case LX_SYS_futex:
        /* futex(uaddr, op, val, timeout, uaddr2, val3)：6 个参数都要传，
         * REQUEUE/CMP_REQUEUE 的 uaddr2/val3 要用。 */
        r->rax = lx_futex(a0, (u32)a1, (u32)a2, a3, a4, a5);
        return;

    case LX_SYS_madvise:
        r->rax = sys_madvise(a0, a1, a2);
        return;

    case LX_SYS_mremap:
        r->rax = sys_mremap(a0, a1, a2, a3, a4);
        if ((i64)r->rax < 0) {
            port_puts("[mm] mremap fail old=");
            put_hex(a0);
            port_puts(" oldlen=");
            put_hex(a1);
            port_puts(" newlen=");
            put_hex(a2);
            port_puts(" flags=");
            put_hex(a3);
            port_puts(" ret=");
            put_hex(r->rax);
            port_puts("\n");
        }
        return;

    case LX_SYS_memfd_create:
        if (a0 == 0ull || lx_user_ok(a0, 1ull, C6OS_PROT_R) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            r->rax = lx_fs_memfd_create((const char *)a0, (u32)a1);
        }
        return;

    case 0x2c9ull:                     /* 私有：进程真实 RSS 页数（G6） */
    {
        LxProc *pp = (a0 == 0ull) ? lx_cur_proc() : lx_proc_find((u32)a0);

        if (pp == (LxProc *)0) {
            r->rax = neg(LX_ESRCH);
        } else {
            r->rax = port_as_present_pages(pp->as);
        }
        return;
    }

    case 0x2c8ull:                     /* 私有：文件 mmap 页计数（G6） */
        if (lx_user_ok(a0, 24ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            ((u64 *)a0)[0] = g_fmap_shared;
            ((u64 *)a0)[1] = g_fmap_pages;
            ((u64 *)a0)[2] = g_fmap_ro_maps;
            r->rax = 0ull;
        }
        return;

    case 0x2d3ull:                     /* 私有：[本端队列, 对端队列, 对端shut_wr] */
    {
        LxFile *uf = lx_fdtab_get(lx_cur_proc()->fd, a0);

        if (uf == (LxFile *)0 || uf->kind != LX_FD_UNIX ||
            lx_user_ok(a1, 24ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EINVAL);
        } else {
            u64 peer = 0ull;
            u64 cnt = 0ull;
            u64 shut = 0ull;

            lx_unix_dbg(uf->node, &peer, &cnt, &shut);
            ((u64 *)a1)[0] = cnt;
            if (peer != ~0ull && peer != 0ull) {
                u64 p2 = 0ull;
                u64 c2 = 0ull;
                u64 s2 = 0ull;

                lx_unix_dbg(peer, &p2, &c2, &s2);
                ((u64 *)a1)[1] = c2;
                ((u64 *)a1)[2] = s2;
            } else {
                ((u64 *)a1)[1] = 0ull;
                ((u64 *)a1)[2] = 0ull;
            }
            r->rax = 0ull;
        }
        return;
    }

    case 0x2d2ull:                     /* 私有：某 fd 的 unix 收包队列里还有多少字节 */
    {
        LxFile *uf = lx_fdtab_get(lx_cur_proc()->fd, a0);

        if (uf == (LxFile *)0) {
            r->rax = neg(LX_EBADF);
        } else if (uf->kind != LX_FD_UNIX) {
            r->rax = neg(LX_EINVAL);
        } else {
            u64 peer = 0ull;
            u64 cnt = 0ull;
            u64 shut = 0ull;

            lx_unix_dbg(uf->node, &peer, &cnt, &shut);
            r->rax = cnt;
        }
        return;
    }

    case 0x2d1ull:                     /* 私有：页缓存自救 [整表丢弃, 水位拒收] */
        if (lx_user_ok(a0, 16ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            ((u64 *)a0)[0] = g_fmap_drops_full;
            ((u64 *)a0)[1] = g_fmap_refused;
            r->rax = 0ull;
        }
        return;

    case 0x2d0ull:                     /* 私有：文件映射分类 [nofnode, shared, cache] */
        if (lx_user_ok(a0, 24ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            ((u64 *)a0)[0] = g_fmap_nofnode;
            ((u64 *)a0)[1] = g_fmap_sharedmaps;
            ((u64 *)a0)[2] = g_fmap_ro_maps;
            r->rax = 0ull;
        }
        return;

    case 0x2cfull:                     /* 私有：惰性文件映射统计 [maps, faults] */
        if (lx_user_ok(a0, 16ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EFAULT);
        } else {
            ((u64 *)a0)[0] = g_fmap_lazy_maps;
            ((u64 *)a0)[1] = g_fmap_lazy_faults;
            r->rax = 0ull;
        }
        return;

    case 0x2ceull:                     /* 私有：惰性映射缺页未命中页缓存的次数 */
        r->rax = g_fmap_lazy_miss;
        return;

    case 0x2cdull:                     /* 私有：文件页被私有副本化的次数 */
        r->rax = g_fmap_copies;
        return;

    case 0x2ccull:                     /* 私有：开了共享却拿不到路径的映射数 */
        r->rax = g_fmap_nopath;
        return;

    case 0x2cbull:                     /* 私有：共享缓存因满丢弃的页数 */
        r->rax = g_fmap_drop;
        return;

    case 0x2caull:                     /* 私有：跨 open 共享文件页开关 */
        g_fmap_pathkey = (a0 != 0ull) ? 1u : 0u;
        r->rax = 0ull;
        return;

    case 0x2c6ull:                     /* 私有：dump 全进程/线程状态 */
        if (a1 != 0ull) {
            lx_proc_dump_periodic();
        } else if (a0 == 0ull) {
            lx_proc_dump_all();
        } else {
            lx_proc_dump_later(a0);
        }
        r->rax = 0ull;
        return;

    case LX_SYS_prctl: {
        /* PR_SET_NAME=15 / PR_GET_NAME=16 必须真的存：Chrome 给每个线程命名，
         * 看门狗和 /proc/<pid>/comm 靠它区分 GpuMain / VizCompositor 等角色。 */
        LxProc *pp = lx_cur_proc();

        if (a0 == 15ull && pp != (LxProc *)0 && a1 != 0ull &&
            lx_user_ok(a1, 1ull, C6OS_PROT_R) != 0) {
            u32 k;

            for (k = 0u; k + 1u < (u32)sizeof pp->name; k++) {
                char c = 0;

                if (lx_user_ok(a1 + (u64)k, 1ull, C6OS_PROT_R) == 0) {
                    break;
                }
                c = *(const char *)(a1 + (u64)k);
                pp->name[k] = c;
                if (c == '\0') {
                    break;
                }
            }
            pp->name[sizeof pp->name - 1u] = '\0';
            r->rax = 0ull;
        } else if (a0 == 16ull && pp != (LxProc *)0 && a1 != 0ull &&
                   lx_user_ok(a1, 16ull, C6OS_PROT_W) != 0) {
            u32 k;

            for (k = 0u; k < (u32)sizeof pp->name; k++) {
                *(char *)(a1 + (u64)k) = pp->name[k];
            }
            r->rax = 0ull;
        } else {
            r->rax = 0ull;                 /* 其余 prctl：只影响性能，忽略 */
        }
        return;
    }

    case LX_SYS_sched_yield:
        lx_proc_yield();                   /* 协作式调度：真让一次 CPU */
        r->rax = 0ull;
        return;

    case LX_SYS_sched_getaffinity:
        /* sched_getaffinity(pid, cpusetsize, mask)！注意参数顺序：a1 是
         * **长度**、a2 才是 mask 指针。以前写成 a1=mask/a2=size，Chrome 每次
         * 调都是 EINVAL，它于是认为可用 CPU 数未知/为 0 —— 线程池
         * (ThreadPoolInstance) 直接不工作，renderer 子线程连不上，
         * 15s 后 ChildThreadImpl::EnsureConnected() 失败退出（single-process
         * 下表现为 chrome 干净退出 rc=0 但 --dump-dom 什么也没输出）。 */
        if (a1 < 8ull || lx_user_ok(a2, 8ull, C6OS_PROT_W) == 0) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        *(u64 *)a2 = 1ull;                 /* 单 CPU */
        r->rax = 8ull;
        return;
    case LX_SYS_sched_setaffinity:
        /* sched_setaffinity(pid, cpusetsize, mask)：单 CPU 下直接成功。 */
        if (a1 != 0ull && a1 < 8ull) {
            r->rax = neg(LX_EINVAL);
            return;
        }
        r->rax = 0ull;
        return;

    /* ---- M19：busybox applet 矩阵暴露的 syscall 缺口 ---- */
    case LX_SYS_sendfile:
        r->rax = lx_proc_sendfile(a0, a1, a2, a3);
        return;
    case LX_SYS_sysinfo:
        r->rax = lx_proc_sysinfo(a0);
        return;
    case LX_SYS_getgroups:
        r->rax = lx_proc_getgroups(a0, a1);
        return;
    /* M20：epoll */
    case LX_SYS_epoll_create1:
        r->rax = lx_epoll_create1(a0);
        return;
    case LX_SYS_epoll_ctl:
        r->rax = lx_epoll_ctl(a0, a1, a2, a3);
        return;
    case LX_SYS_epoll_wait:
        r->rax = lx_epoll_wait(a0, a1, a2, (i64)a3);
        return;
    case LX_SYS_epoll_pwait: {
        /* epoll_pwait(fd, events, maxevents, timeout, sigmask)：
         * 等待期间把 sigmask 设为调用者给定值，返回后恢复旧掩码。
         * a4=sigmask 指针（NULL 时等价 epoll_wait）。 */
        u64 old = 0ull;
        u64 set = 0ull;
        u64 rc;

        if (a4 != 0ull) {
            if (lx_user_ok(a4, 8ull, C6OS_PROT_R) == 0) {
                r->rax = neg(LX_EFAULT);
                return;
            }
            set = *(const u64 *)a4;
            old = (lx_cur_proc() != (LxProc *)0) ? lx_cur_proc()->sig_mask : 0ull;
            lx_cur_proc()->sig_mask = set &
                ~((1ull << ((u32)LX_SIGKILL - 1u)) | (1ull << ((u32)LX_SIGSTOP - 1u)));
        }
        rc = lx_epoll_wait(a0, a1, a2, (i64)a3);
        if (a4 != 0ull) {
            lx_cur_proc()->sig_mask = old;
        }
        r->rax = rc;
        return;
    }
    /* M21：timerfd */
    case LX_SYS_timerfd_create:
        r->rax = lx_timerfd_create(a0, a1);
        return;
    case LX_SYS_timerfd_settime:
        r->rax = lx_timerfd_settime(a0, a1, a2, a3);
        return;
    case LX_SYS_timerfd_gettime:
        r->rax = lx_timerfd_gettime(a0, a1);
        return;
    /* M22：signalfd */
    case LX_SYS_signalfd4:
        r->rax = lx_signalfd4(a0, a1, a2, a3);
        return;

    /* ---- M18：socket 族（linux/socket.c → LiteOS SAL）---- */
    case LX_SYS_socket:
        r->rax = lx_sock_socket(a0, a1, a2);
        return;
    case LX_SYS_bind:
        r->rax = lx_sock_bind(a0, a1, a2);
        return;
    case LX_SYS_connect:
        r->rax = lx_sock_connect(a0, a1, a2);
        return;
    case LX_SYS_listen:
        r->rax = lx_sock_listen(a0, a1);
        return;
    case LX_SYS_accept:
        r->rax = lx_sock_accept(a0, a1, a2);
        return;
    case LX_SYS_accept4:
        /* accept4(fd, addr, addrlen, flags) = accept + 给新 fd 设 CLOEXEC/NONBLOCK */
        {
            u64 cfd = lx_sock_accept(a0, a1, a2);
            LxProc *p = lx_cur_proc();

            if ((i64)cfd >= 0 && p != (LxProc *)0) {
                LxFdTab *tab = p->fd;
                u32 idx = (u32)cfd;

                if (tab != (LxFdTab *)0 && idx < tab->cap &&
                    tab->ent[idx].node != LX_FD_NONE) {
                    if ((a3 & LX_SOCK_CLOEXEC) != 0ull) {
                        tab->ent[idx].flags |= (u32)LX_FD_CLOEXEC;
                    }
                    if ((a3 & LX_SOCK_NONBLOCK) != 0ull) {
                        tab->ent[idx].oflags |= (u32)LX_O_NONBLOCK;
                    }
                }
            }
            r->rax = cfd;
            return;
        }
    case LX_SYS_sendto:
        r->rax = lx_sock_sendto(a0, a1, a2, a3, a4, a5);
        return;
    case LX_SYS_recvfrom:
        r->rax = lx_sock_recvfrom(a0, a1, a2, a3, a4, a5);
        return;
    /* M55：x86-64 的 64/65 是 semget/semop，不是 send/recv。glibc 的
     * send()/recv() 实际发 sendto(44)/recvfrom(45)，从不走这两个号；
     * 移除误接的 case 后它们落入 default → ENOSYS（未实现 SysV 信号量）。
     * lx_sock_send/recv 仍由 proc.c 的 read/write 内部路径直接调用。 */
    case LX_SYS_sendmsg:
        r->rax = lx_sock_sendmsg(a0, a1, a2);
        return;
    case LX_SYS_recvmsg:
        r->rax = lx_sock_recvmsg(a0, a1, a2);
        return;
    case LX_SYS_shutdown:
        r->rax = lx_sock_shutdown(a0, a1);
        return;
    case LX_SYS_setsockopt:
        r->rax = lx_sock_setsockopt(a0, a1, a2, a3, a4);
        return;
    case LX_SYS_getsockopt:
        r->rax = lx_sock_getsockopt(a0, a1, a2, a3, a4);
        return;
    case LX_SYS_getsockname:
        r->rax = lx_sock_getsockname(a0, a1, a2);
        return;
    case LX_SYS_getpeername:
        r->rax = lx_sock_getpeername(a0, a1, a2);
        return;
    case LX_SYS_socketpair:
        r->rax = lx_sock_socketpair(a0, a1, a2, a3);
        return;

    default:
        port_puts("[lx] ENOSYS nr=");
        put_dec(nr);
        port_puts("\n");
        r->rax = neg(LX_ENOSYS);
        return;
    }
}

/* 系统调用出口：所有处理完（含阻塞返回）之后统一让出一次 CPU。 */
/* 一次性诊断：记录失败的系统调用（只看前 30 条），用于定位 busybox
 * `&` 后台任务建立阶段到底哪一步失败。 */
static u32 g_fail_log;

void lx_syscall(LxRegs *r)
{
    LxProc *p = lx_cur_proc();
    u64 nr0 = r->rax;


    if (lx_tty_enabled() != 0u) {
        (void)lx_tty_pump();             /* 串口是轮询的：系统调用就是我们的"中断" */
    }
    if (p != (LxProc *)0) {
        p->in_syscall = 1u;
    }
    lx_syscall_do(r);
    if (p != (LxProc *)0) {
        p->in_syscall = 0u;
    }
    lx_proc_preempt_deferred();      /* 安全点：补上定时器里推迟的抢占 */
    (void)g_fail_log;
    /* L6：系统调用返回前投递挂起的信号（把 iret 帧改成"进 handler"）。
     * 系统调用帧就是完整 LxFrame（LxRegs 是它的第一个成员）。 */
    if (p != (LxProc *)0) {
        p->started = 1u;                 /* 能进系统调用，说明已经在用户态跑过了 */
        lx_sig_deliver_frame(p, (LxFrame *)r);
    }
    lx_sched_tick();
}
