#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_vma.h"
#include "c6os/linux_abi.h"

/* VMA 表：AS 句柄 → VMA 链头。
 *
 * 注册表本身也是动态的（port_kcalloc 倍增），活跃 AS 有多少就多大；AS 在 port 层
 * 真正拆掉时通过 port_as_set_free_hook 回调过来，把链和条目一起还掉 —— 否则
 * PML4 的物理地址被下一个 AS 复用时，旧 VMA 会被算到别人头上（这是最阴的一类
 * bug，只在反复 fork 后偶发）。
 */

typedef struct {
    u64 as;
    LxVma *head;
} VmaEnt;

static VmaEnt *g_ent;
static u64 g_cap;
static u64 g_n;

static void vma_on_as_free(u64 as);

void lx_vma_init(void)
{
    /* AS 释放回调必须**无条件**注册。lx_vma_init 是在 lx_exec_build 之后
     * 才被 lx_proc_init 调到的，那时 ent_get 已经把 g_ent 懒分配好了；早退
     * 会把注册一起跳过，AS 真正拆掉时 VMA 账目就还不掉。PML4 物理地址被
     * 下一个 AS 复用后，lx_vma_copy 会撞上这些陈旧条目并返回 -1，fork 变成
     * ENOMEM（sh 打 can't fork 后以 2 退出，F 段反复 fork 到六十来条就断）。 */
    port_as_set_free_hook(vma_on_as_free);
    if (g_ent != (VmaEnt *)0) {
        return;
    }
    g_ent = (VmaEnt *)port_kcalloc(8ull, (u64)sizeof(VmaEnt));
    if (g_ent != (VmaEnt *)0) {
        g_cap = 8ull;
    }
    g_n = 0ull;
    port_as_set_free_hook(vma_on_as_free);
}

static VmaEnt *ent_get(u64 as, int create)
{
    u64 i;

    for (i = 0ull; i < g_n; i++) {
        if (g_ent[i].as == as) {
            return &g_ent[i];
        }
    }
    if (create == 0) {
        return (VmaEnt *)0;
    }
    if (g_n == g_cap) {
        u64 ncap = (g_cap == 0ull) ? 8ull : g_cap * 2ull;
        VmaEnt *ne = (VmaEnt *)port_kcalloc(ncap, (u64)sizeof(VmaEnt));
        u64 k;

        if (ne == (VmaEnt *)0) {
            return (VmaEnt *)0;
        }
        for (k = 0ull; k < g_n; k++) {
            ne[k] = g_ent[k];
        }
        if (g_ent != (VmaEnt *)0) {
            port_kfree(g_ent);
        }
        g_ent = ne;
        g_cap = ncap;
    }
    g_ent[g_n].as = as;
    g_ent[g_n].head = (LxVma *)0;
    g_n++;
    return &g_ent[g_n - 1ull];
}

LxVma *lx_vma_first(u64 as)
{
    VmaEnt *e = ent_get(as, 0);

    return (e == (VmaEnt *)0) ? (LxVma *)0 : e->head;
}

LxVma *lx_vma_find(u64 as, u64 va)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;

    if (e == (VmaEnt *)0) {
        return (LxVma *)0;
    }
    c = e->head;
    while (c != (LxVma *)0) {
        if (va >= c->start && va < c->end) {
            return c;
        }
        if (va < c->start) {
            break;                         /* 有序：再往后不可能命中 */
        }
        c = c->next;
    }
    return (LxVma *)0;
}

/* 整段 [start,end) 是否都被 VMA 覆盖（mprotect/msync 的前置条件）。 */
int lx_vma_covered(u64 as, u64 start, u64 end)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u64 at = start;

    if (e == (VmaEnt *)0 || end <= start) {
        return 0;
    }
    c = e->head;
    while (at < end && c != (LxVma *)0) {
        if (at >= c->start && at < c->end) {
            at = c->end;
        }
        c = c->next;
    }
    return (at >= end) ? 1 : 0;
}

/* 栈向下增长：va 落在某个栈 VMA 下方的增长窗口里就返回它。 */
static LxVma *stack_growable(u64 as, u64 va)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u64 pg = va & ~4095ull;

    if (e == (VmaEnt *)0) {
        return (LxVma *)0;
    }
    c = e->head;
    while (c != (LxVma *)0) {
        u64 floor = (c->start > LX_VM_STACK_GAP) ?
                    (c->start - LX_VM_STACK_GAP) : 0ull;

        if ((c->flags & LX_VM_STACK) != 0u && pg < c->start && pg >= floor) {
            return c;
        }
        c = c->next;
    }
    return (LxVma *)0;
}

/* 文件映射页的写保护下降级（G6 零拷贝）：页表里这一页是只读的共享缓存页，
 * 第一次写复制一份私有页并改成可写。
 * 由 #PF 的"present + 写"分支调用 —— 那条路不走 lx_vma_fault（只在 not-present
 * 时进）。返回 1 = 已修好，0 = 这一页不是共享文件页（交给上层报 SIGSEGV）。 */
/* 失败诊断：打印 64 位全值（只在失败路径调用） */
static void cow_fail_(const char *tag, u64 a, u64 b, u64 c, u64 d)
{
    static u32 n;
    u64 dbg[4];
    u32 vi;
    int sh;

    if (n >= 8u) {
        return;
    }
    n++;
    dbg[0] = a;
    dbg[1] = b;
    dbg[2] = c;
    dbg[3] = d;
    port_puts(tag);
    for (vi = 0u; vi < 4u; vi++) {
        port_putc(' ');
        for (sh = 60; sh >= 0; sh -= 4) {
            port_putc("0123456789abcdef"[(dbg[vi] >> (u32)sh) & 15ull]);
        }
    }
    port_puts("\n");
}

int lx_vma_cow(u64 as, u64 va)
{
    u64 pg = va & ~4095ull;
    LxVma *v = lx_vma_find(as, va);
    u64 spa = 0ull;
    u32 sw = 0u;
    u64 npa;
    u8 *dst;
    const u8 *src;
    u64 k;

    if (v == (LxVma *)0 || (v->prot & C6OS_PROT_W) == 0u) {
        cow_fail_("[cowg]", va, (u64)(v != (LxVma *)0),
                  (v != (LxVma *)0) ? (u64)v->flags : 0ull,
                  (v != (LxVma *)0) ? (u64)v->prot : 0ull);
        return 0;
    }
    if ((v->flags & LX_VM_FILE) == 0u) {
        /* 匿名私有页却"present + 只读 + 没有 COW 软件位"：VMA 记账说这里
         * 可写，PTE 却是只读。典型来源是 mprotect 升级过权限、惰性补页、
         * 或者 VMA 合并后残留的旧 PTE。私有页直接按 VMA 意图提权即可
         * （port_as_protect 会先破 COW 再设 W）；比报 SIGSEGV 更贴语义。
         * 共享页不走这里 —— 它们的 prot 本来就带 W，压根不会缺页。 */
        if (port_as_protect(as, pg, 4096ull, v->prot) == 0) {
            return 1;
        }
        return 0;
    }
    {
        int tr = port_as_translate(as, pg, &spa, &sw);

        if (tr != 1 || sw != 0u) {
            cow_fail_("[cowt]", va, (u64)(u32)tr, (u64)sw, spa);
            return 0;
        }
    }
    npa = port_phys_alloc();
    if (npa == 0ull) {
        lx_fmap_drop_all();                /* 内存告急：先丢缓存再试一次 */
        npa = port_phys_alloc();
        if (npa == 0ull) {
            return 0;
        }
    }
    dst = (u8 *)port_phys_map(npa);
    src = (const u8 *)port_phys_map(spa & ~4095ull);
    for (k = 0ull; k < 4096ull; k++) {
        dst[k] = src[k];
    }
    if (port_as_map(as, pg, npa, 4096ull, v->prot) != 0) {
        cow_fail_("[cowm]", va, npa, (u64)v->prot, spa);
        port_phys_free_pages(npa, 1ull);
        return 0;
    }
    lx_fmap_note_copy();                   /* 一页文件页变成了私有副本 */
    return 1;
}

/* 给文件映射区间记上文件身份（页缓存键用的路径串，内核常驻） */
int lx_vma_attach_file(u64 as, u64 start, u64 end, const char *path)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *cur;
    int hit = 0;

    if (e == (VmaEnt *)0) {
        return -1;
    }
    for (cur = e->head; cur != (LxVma *)0; cur = cur->next) {
        if (cur->start == start && cur->end == end) {
            cur->fpath = path;
            hit = 1;
            break;
        }
    }
    return hit ? 0 : -1;
}

int lx_vma_fault(u64 as, u64 va)
{
    u64 pg = va & ~4095ull;
    LxVma *v = lx_vma_find(as, va);

    if (v != (LxVma *)0) {
        /* PROT_NONE（mprotect 过的 guard page / mmap(PROT_NONE) 预留）：任何
         * 访问都必须 SIGSEGV。不能在这里补一页 prot=0 的"零页"——那会变成
         * present 页，第二次写访问走 COW 路径反而变成可写，guard 就失效了。 */
        if (v->prot == 0u) {
            return 0;
        }
        if ((v->flags & (LX_VM_FILE | LX_VM_LAZY)) ==
            (LX_VM_FILE | LX_VM_LAZY)) {
            /* 惰性文件映射：页在 mmap 时已经填进页缓存，这里只查缓存挂页
             * （纯页表操作）。万一没命中，降级成零页并计数 —— 以前这里对
             * "VMA 在、页不在"的文件段就是映射零页兜底的。 */
            u64 pa = 0ull;

            if (v->fpath != (const char *)0) {
                pa = lx_fmap_page_get_lazy(v->fpath,
                                           v->file_off + (pg - v->start));
            }
            if (pa != 0ull) {
                if (port_as_map(as, pg, pa, 4096ull,
                                v->prot & ~C6OS_PROT_W) == 0) {
                    return 1;
                }
                port_phys_free_pages(pa, 1ull);
                return 0;
            }
            return (port_as_map_zero(as, pg, v->prot) == 0) ? 1 : 0;
        }
        if ((v->flags & LX_VM_LAZY) == 0u &&
            (v->flags & LX_VM_FILE) != 0u) {
            /* 文件映射的页本该在（mmap 时逐页预拷）。但 Chrome 的 GPU 线程
             * 实测会读到"VMA 在、页不在"的文件段（cr2=0x13cffb2d9400，
             * prot=1/FILE，err=4），随后 SIGSEGV 直接带走 GPU 线程，viz 就
             * 永远建不起命令缓冲。这里补一页零页并打一次警告：先让 GPU 线程
             * 活下来（缺的页若是纯数据段，零值可接受；若后续出现内容错乱，
             * 再回来查是谁把页撤掉的）。 */
            static u32 file_hole_n;

            if (file_hole_n < 8u) {
                file_hole_n++;
                static const char hexd[] = "0123456789abcdef";
                u64 vals[4];
                u32 vi;

                vals[0] = pg;
                vals[1] = v->start;
                vals[2] = v->end;
                vals[3] = v->file_off;
                port_puts("[vm] file-hole");
                for (vi = 0u; vi < 4u; vi++) {
                    int sh;

                    port_puts((vi == 0u) ? " pg=" : (vi == 1u) ? " vma=" :
                              (vi == 2u) ? "-" : " off=");
                    for (sh = 36; sh >= 0; sh -= 4) {
                        port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
                    }
                }
                port_puts(" fl=");
                port_puts((v->flags & LX_VM_FILE) ? "F" : "-");
                port_puts((v->flags & LX_VM_SHARED) ? "S" : "-");
                port_puts((v->flags & LX_VM_ANON) ? "A" : "-");
                port_puts((v->flags & LX_VM_LAZY) ? "L" : "-");
                port_puts("\n");
            }
            return (port_as_map_zero(as, pg, v->prot) == 0) ? 1 : 0;
        }
        /* 匿名/堆/栈 VMA：非 present 就是按需补页。栈 VMA 建的时候是
         * ANON|STACK（flags=5，没有 LAZY），以前这里一律 return 0，于是
         * Chrome 多进程里 renderer 写栈上还没碰过的页就吃 SIGSEGV
         * （exc vec=14 err=6 cr2=0x7ffffffdd000，cr2 明明在 VMA 里）。 */
        return (port_as_map_zero(as, pg, v->prot) == 0) ? 1 : 0;
    }
    v = stack_growable(as, va);
    if (v == (LxVma *)0) {
        return 0;                         /* 野指针/越界：SIGSEGV */
    }
    if (port_as_map_zero(as, pg, v->prot) != 0) {
        return 0;
    }
    if (pg < v->start) {
        v->start = pg;                    /* 栈 VMA 往下长一页 */
    }
    return 1;
}

int lx_vma_fault_range(u64 as, u64 start, u64 end, u32 prot)
{
    u64 va;

    if (end <= start) {
        return 0;
    }
    for (va = start & ~4095ull; va < end; va += 4096ull) {
        LxVma *v = lx_vma_find(as, va);

        if (v == (LxVma *)0) {
            if (lx_vma_fault(as, va) == 0) {
                return -1;
            }
            continue;
        }
        if ((v->flags & LX_VM_LAZY) != 0u) {
            if ((v->prot & prot) != prot) {
                return -1;                /* 权限不足：让上层给 EFAULT */
            }
            /* 匿名惰性页补零页；文件惰性页按页缓存补页（lx_vma_fault 分派）。
             * 内核读写用户缓冲也会走这里。 */
            if (lx_vma_fault(as, va) == 0) {
                return -1;
            }
        }
    }
    return 0;
}

int lx_vma_add(u64 as, u64 start, u64 end, u32 prot, u32 flags, u64 off)
{
    VmaEnt *e = ent_get(as, 1);
    LxVma *prev = (LxVma *)0;
    LxVma *cur;
    LxVma *n;

    if (e == (VmaEnt *)0 || end <= start) {
        return -1;
    }
    cur = e->head;
    while (cur != (LxVma *)0 && cur->start < start) {
        prev = cur;
        cur = cur->next;
    }
    if (cur != (LxVma *)0 && cur->start < end) {
        return -1;                         /* 与后一段重叠 */
    }
    if (prev != (LxVma *)0 && prev->end > start) {
        return -1;                         /* 与前一段重叠 */
    }
    /* 相邻且属性相同的匿名段合并，避免 ld.so 的逐段 mmap 把链拉长 */
    if (prev != (LxVma *)0 && prev->end == start && prev->prot == prot &&
        prev->flags == flags && (flags & LX_VM_FILE) == 0u) {
        prev->end = end;
        return 0;
    }
    if (cur != (LxVma *)0 && cur->start == end && cur->prot == prot &&
        cur->flags == flags && (flags & LX_VM_FILE) == 0u) {
        cur->start = start;
        if (prev != (LxVma *)0) {          /* 合并后可能又和前一段相邻 */
            if (prev->end == cur->start && prev->prot == cur->prot &&
                prev->flags == cur->flags) {
                prev->end = cur->end;
                prev->next = cur->next;
                port_kfree(cur);
            }
        } else {
            e->head = cur;
        }
        return 0;
    }
    n = (LxVma *)port_kmalloc((u64)sizeof(LxVma));
    if (n == (LxVma *)0) {
        return -1;
    }
    n->start = start;
    n->end = end;
    n->prot = prot;
    n->flags = flags;
    n->file_off = off;
    n->next = cur;
    if (prev != (LxVma *)0) {
        prev->next = n;
    } else {
        e->head = n;
    }
    return 0;
}

/* fork：子进程拿到一份和父进程完全一样的 VMA 链。页表由 port_as_copy 复制，
 * 但 VMA 是 linux/ 层的记账，必须自己深拷贝 —— 漏了它，子进程的第一次缺页
 * 就会因为"地址没有 VMA"而变成 SIGSEGV（Chrome zygote → renderer 正是这样）。 */
int lx_vma_copy(u64 dst_as, u64 src_as)
{
    VmaEnt *se;
    VmaEnt *de;
    LxVma *c;
    LxVma *prev = (LxVma *)0;

    if (dst_as == src_as) {
        return 0;                          /* 线程共享同一 AS：不用复制 */
    }
    de = ent_get(dst_as, 1);
    if (de == (VmaEnt *)0) {
        return -1;
    }
    if (de->head != (LxVma *)0) {
        return -1;                         /* 目标已有记账：不是新 AS */
    }
    se = ent_get(src_as, 0);
    if (se == (VmaEnt *)0) {
        return 0;                          /* 源没有 VMA：空链 */
    }
    for (c = se->head; c != (LxVma *)0; c = c->next) {
        LxVma *n = (LxVma *)port_kmalloc((u64)sizeof(LxVma));

        if (n == (LxVma *)0) {
            lx_vma_free_all(dst_as);
            return -1;
        }
        *n = *c;
        n->next = (LxVma *)0;
        if (prev != (LxVma *)0) {
            prev->next = n;
        } else {
            de->head = n;
        }
        prev = n;
    }
    return 0;
}

void lx_vma_remove(u64 as, u64 start, u64 end)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *prev = (LxVma *)0;
    LxVma *cur;

    if (e == (VmaEnt *)0 || end <= start) {
        return;
    }
    cur = e->head;
    while (cur != (LxVma *)0) {
        LxVma *nx = cur->next;
        u64 s = cur->start;
        u64 en = cur->end;

        if (en <= start || s >= end) {
            prev = cur;
            cur = nx;
            continue;
        }
        if (s >= start && en <= end) {              /* 整段落在洞里：删 */
            if (prev != (LxVma *)0) {
                prev->next = nx;
            } else {
                e->head = nx;
            }
            port_kfree(cur);
        } else if (s < start && en > end) {         /* 中间挖洞：拆两段 */
            LxVma *tail = (LxVma *)port_kmalloc((u64)sizeof(LxVma));

            if (tail == (LxVma *)0) {
                prev = cur;                 /* 分配失败：保守保留整段 */
            } else {
                /* 必须先拷再改 cur：先改 cur->end 会把 end<start 的坏节点拷进
                 * tail，链上出现"倒挂区间"后所有查找/插入都会错乱（踩过）。 */
                *tail = *cur;
                tail->start = end;
                tail->file_off = cur->file_off + (end - s);
                tail->next = nx;
                cur->end = start;
                cur->next = tail;
                prev = tail;
            }
        } else if (s < start) {                     /* 砍尾部 */
            cur->end = start;
            prev = cur;
        } else {                                    /* 砍头部：去掉 [start,end) */
            cur->file_off += (end - s);
            cur->start = end;
            prev = cur;
        }
        cur = nx;
    }
}

int lx_vma_protect(u64 as, u64 start, u64 end, u32 prot)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *cur;
    int found = 0;

    if (e == (VmaEnt *)0 || end <= start) {
        return -1;
    }
    /* 先确认整段都被覆盖：Linux 对"保护未映射区间"返回 ENOMEM */
    cur = e->head;
    {
        u64 at = start;

        while (at < end && cur != (LxVma *)0) {
            if (at >= cur->start && at < cur->end) {
                at = cur->end;
            }
            cur = cur->next;
        }
        if (at < end) {
            return -1;
        }
    }
    /* 再按段拆：区间边界落在段中间就分裂 */
    cur = e->head;
    while (cur != (LxVma *)0) {
        LxVma *nx = cur->next;

        if (cur->end <= start || cur->start >= end) {
            cur = nx;
            continue;
        }
        found = 1;
        if (cur->start < start) {
            /* [cur->start, start) 保留旧权限；[start, end) 改成新权限；
             * [end, cur->end) 如果还有，必须恢复成**旧**权限。 */
            u32 oldprot = cur->prot;
            LxVma *tail = (LxVma *)port_kmalloc((u64)sizeof(LxVma));
            LxVma *r = (LxVma *)0;

            if (tail == (LxVma *)0) {
                return -1;                  /* ENOMEM：链保持原样 */
            }
            if (end < cur->end) {           /* 洞再切一刀 */
                r = (LxVma *)port_kmalloc((u64)sizeof(LxVma));
                if (r == (LxVma *)0) {
                    port_kfree(tail);
                    return -1;
                }
            }
            *tail = *cur;
            tail->start = start;
            tail->file_off = cur->file_off + (start - cur->start);
            tail->prot = prot;
            tail->next = nx;
            cur->end = start;
            cur->next = tail;
            if (r != (LxVma *)0) {
                *r = *tail;
                r->start = end;
                r->file_off = tail->file_off + (end - start);
                r->prot = oldprot;          /* 曾经的 bug：这里复制成了新 prot */
                r->next = nx;
                tail->prot = prot;
                tail->end = end;
                tail->next = r;
            }
            cur = tail->next;
        } else if (cur->end > end) {             /* 砍尾部 */
            LxVma *r = (LxVma *)port_kmalloc((u64)sizeof(LxVma));

            if (r == (LxVma *)0) {
                return -1;
            }
            *r = *cur;
            r->start = end;
            r->file_off = cur->file_off + (end - cur->start);
            r->next = nx;
            cur->end = end;
            cur->prot = prot;
            cur->next = r;
            cur = nx;
        } else {                                 /* 整段在区间内 */
            cur->prot = prot;
            cur = nx;
        }
    }
    return (found != 0) ? 0 : -1;
}

/* 十六进制输出（width 是**最少**位数：Linux 的 %08lx 会零填充）。 */
static u32 vhex_(char *buf, u32 o, u32 cap, u64 v, u32 width)
{
    static const char hx[] = "0123456789abcdef";
    u32 digits = 1u;
    u32 i;
    u64 t = v;

    while (t >= 16ull) {
        t >>= 4;
        digits++;
    }
    if (digits < width) {
        digits = width;
    }
    for (i = 0u; i < digits && o < cap; i++) {
        buf[o++] = hx[(v >> (u32)((digits - 1u - i) * 4u)) & 0xfu];
    }
    return o;
}

static u32 vcat_(char *buf, u32 o, u32 cap, const char *s)
{
    while (*s != '\0' && o < cap) {
        buf[o++] = *s++;
    }
    return o;
}

static u32 vnum_(char *buf, u32 o, u32 cap, u64 v)
{
    char tmp[24];
    u32 n = 0u;

    if (v == 0ull) {
        if (o < cap) { buf[o++] = '0'; }
        return o;
    }
    while (v != 0ull) {
        tmp[n++] = (char)('0' + (u32)(v % 10ull));
        v /= 10ull;
    }
    while (n > 0u && o < cap) {
        buf[o++] = tmp[--n];
    }
    return o;
}

/* 一行 maps 头：起始-结束 权限 offset dev inode（路径按 proc(5) 允许省略）。
 * Linux 的格式串是 "%08lx-%08lx %4s %08lx %02x:%02x %lu %s\n" —— 之前这里
 * 把 dev 打在了 offset 的位置、inode 又当成 dev，ProcMapsIterator 直接解析
 * 错位（Chrome 启动早期会读它）。 */
static u32 vma_hdr_(const LxVma *c, char *buf, u32 o, u32 cap)
{
    u64 off = ((c->flags & LX_VM_FILE) != 0u) ? c->file_off : 0ull;

    o = vhex_(buf, o, cap, c->start, 16u);
    if (o < cap) { buf[o++] = '-'; }
    o = vhex_(buf, o, cap, c->end, 16u);
    if (o < cap) { buf[o++] = ' '; }
    if (o < cap) { buf[o++] = (c->prot & 1u) ? 'r' : '-'; }
    if (o < cap) { buf[o++] = (c->prot & 2u) ? 'w' : '-'; }
    if (o < cap) { buf[o++] = (c->prot & 4u) ? 'x' : '-'; }
    if (o < cap) { buf[o++] = ((c->flags & LX_VM_SHARED) != 0u) ? 's' : 'p'; }
    if (o < cap) { buf[o++] = ' '; }
    o = vhex_(buf, o, cap, off, 8u);
    /* inode 后面必须有空格：crashpad 的 memory_map.cc 用 GetDelim(' ') 取
     * inode，紧接着 GetDelim('\n') 取路径，少了这个空格它会一路读到下一行，
     * StringToNumber("0\n7fff...-...") 失败 → "format error" → 整个 minidump
     * 放弃。真实 Linux 的 "…%02x:%02x %lu %s\n" 在空路径下就是 "0 \n"。 */
    o = vcat_(buf, o, cap, " 00:00 0 ");
    /* Linux 给特殊匿名段起名字：主线程栈是 "[stack]"，brk 区是 "[heap]"。
     * 少了 [stack] 时 Crashpad 的 ProcessReaderLinux 报 "no stack mapping"，
     * minidump 里没有栈 → 崩溃报告不可用。 */
    if ((c->flags & LX_VM_STACK) != 0u) {
        o = vcat_(buf, o, cap, "[stack]");
    } else if ((c->flags & LX_VM_HEAP) != 0u) {
        o = vcat_(buf, o, cap, "[heap]");
    }
    if (o < cap) { buf[o++] = '\n'; }
    return o;
}

u32 lx_vma_maps(u64 as, char *buf, u32 cap)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u32 o = 0u;

    if (e == (VmaEnt *)0) return 0u;
    for (c = e->head; c != (LxVma *)0; c = c->next) {
        if (o + 48u >= cap) {
            break;                     /* 保证整行落盘，不写半行 */
        }
        o = vma_hdr_(c, buf, o, cap);
    }
    if (o < cap) buf[o] = '\0';
    return o;
}

/* /proc/self/status 的 Vm* 统计（字节）。power-of-two 近似：Rss 用映射长度，
 * 本内核还没有按 VMA 统计驻留页的账本。 */
void lx_vma_account(u64 as, u64 *vmsize, u64 *vmdata, u64 *vmstk,
                    u64 *vmexe, u64 *vmlib)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u64 sz = 0ull;
    u64 data = 0ull;
    u64 stk = 0ull;
    u64 exe = 0ull;
    u64 lib = 0ull;

    if (vmsize != (u64 *)0) { *vmsize = 0ull; }
    if (vmdata != (u64 *)0) { *vmdata = 0ull; }
    if (vmstk != (u64 *)0) { *vmstk = 0ull; }
    if (vmexe != (u64 *)0) { *vmexe = 0ull; }
    if (vmlib != (u64 *)0) { *vmlib = 0ull; }
    if (e == (VmaEnt *)0) {
        return;
    }
    for (c = e->head; c != (LxVma *)0; c = c->next) {
        u64 len = c->end - c->start;

        sz += len;
        if ((c->flags & LX_VM_STACK) != 0u) {
            stk += len;
        }
        if ((c->prot & 4u) != 0u) {
            exe += len;
        }
        if ((c->flags & LX_VM_FILE) != 0u) {
            lib += len;
        }
        if ((c->prot & 2u) != 0u && (c->flags & LX_VM_STACK) == 0u) {
            data += len;
        }
    }
    if (vmsize != (u64 *)0) { *vmsize = sz; }
    if (vmdata != (u64 *)0) { *vmdata = data; }
    if (vmstk != (u64 *)0) { *vmstk = stk; }
    if (vmexe != (u64 *)0) { *vmexe = exe; }
    if (vmlib != (u64 *)0) { *vmlib = lib; }
}

/* /proc/self/smaps：每个 VMA 一段，头行与 maps 相同，后跟 Linux 的统计字段。
 * 值都是"按映射长度"的近似值（没有逐页驻留账本），字段名/顺序/单位对齐
 * proc(5)——解析器（含 Chrome 的 SmapsParser）按字段名取值，不会因为数值
 * 近似而崩。 */
u32 lx_vma_smaps(u64 as, char *buf, u32 cap)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u32 o = 0u;

    if (e == (VmaEnt *)0) return 0u;
    for (c = e->head; c != (LxVma *)0; c = c->next) {
        u64 kb = (c->end - c->start + 1023ull) / 1024ull;
        u64 anon = ((c->flags & LX_VM_FILE) == 0u) ? kb : 0ull;
        u64 flags = 0ull;
        const char *vmf;

        if (o + 900u >= cap) {
            break;
        }
        o = vma_hdr_(c, buf, o, cap);
        o = vcat_(buf, o, cap, "Size:");
        o = vnum_(buf, o, cap, kb);
        o = vcat_(buf, o, cap, " kB\nKernelPageSize:        4 kB\n"
                                 "MMUPageSize:           4 kB\nRss:");
        o = vnum_(buf, o, cap, kb);
        o = vcat_(buf, o, cap, " kB\nPss:");
        o = vnum_(buf, o, cap, kb);
        o = vcat_(buf, o, cap,
                  " kB\nPss_Dirty:             0 kB\n"
                  "Shared_Clean:          0 kB\nShared_Dirty:          0 kB\n"
                  "Private_Clean:         0 kB\nPrivate_Dirty:");
        o = vnum_(buf, o, cap, kb);
        o = vcat_(buf, o, cap, " kB\nReferenced:");
        o = vnum_(buf, o, cap, kb);
        o = vcat_(buf, o, cap, " kB\nAnonymous:");
        o = vnum_(buf, o, cap, anon);
        o = vcat_(buf, o, cap,
                  " kB\nLazyFree:              0 kB\n"
                  "AnonHugePages:         0 kB\nShmemPmdMapped:        0 kB\n"
                  "FilePmdMapped:         0 kB\nShared_Hugetlb:        0 kB\n"
                  "Private_Hugetlb:       0 kB\nSwap:                  0 kB\n"
                  "SwapPss:               0 kB\nLocked:                0 kB\n"
                  "THPeligible:           0\nProtectionKey:         0\n"
                  "VmFlags: ");
        if ((c->prot & 1u) != 0u) { o = vcat_(buf, o, cap, "rd "); }
        if ((c->prot & 2u) != 0u) { o = vcat_(buf, o, cap, "wr "); }
        if ((c->prot & 4u) != 0u) { o = vcat_(buf, o, cap, "ex "); }
        if ((c->flags & LX_VM_SHARED) != 0u) { o = vcat_(buf, o, cap, "sh "); }
        if ((c->flags & LX_VM_LAZY) != 0u) { flags |= 1ull; }
        (void)flags;
        vmf = "mr mw me";
        o = vcat_(buf, o, cap, vmf);
        if (o < cap) { buf[o++] = '\n'; }
    }
    if (o < cap) buf[o] = '\0';
    return o;
}

void lx_vma_free_all(u64 as)
{
    VmaEnt *e = ent_get(as, 0);
    LxVma *c;
    u64 i;

    if (e == (VmaEnt *)0) {
        return;
    }
    c = e->head;
    while (c != (LxVma *)0) {
        LxVma *nx = c->next;

        port_kfree(c);
        c = nx;
    }
    /* 从注册表里摘掉，末尾条目补位 */
    for (i = 0ull; i < g_n; i++) {
        if (g_ent[i].as == as) {
            g_ent[i] = g_ent[g_n - 1ull];
            g_n--;
            break;
        }
    }
}

static void vma_on_as_free(u64 as)
{
    lx_vma_free_all(as);
}
