#include "c6os/types.h"
#include "c6os/port.h"

/* x86-64 MMU：物理帧分配器 + 4 级页表 + 内核直接映射窗口。
 *
 * 地址空间布局（docs/linux-abi.md §3）：
 *   PML4[0]   : 低半区。0..4MB = 内核（identity, supervisor），
 *               4MB..1GB = 用户区（4KB 页，按需建表）
 *   PML4[256] : 直接映射窗口 0xFFFF8000_00000000 → 物理 0..8GB
 *               （2MB 页；E820 usable 用 WB，PCI hole/MMIO 用 UC）
 *
 * 为什么需要直接映射窗口：页表自身也住在物理页里，内核必须能读写它们；
 * 而用户区会占用 4MB 以上的虚拟地址，所以不能再靠 identity 访问物理内存。
 * 直接把物理内存挂到 PML4[256]（Linux 用同样的位置）是代价最小的做法。
 * G0：QEMU -m 3072 的一部分 RAM 在 4GB 以上的 E820 条目，DMAP 必须覆盖到
 * 8GB，且 1GB 以上的 RAM 不能像 PCI hole 那样用 UC 映射。
 */

#define PAGE_SZ   4096ull
#define PTE_P     0x001ull
#define PTE_W     0x002ull
#define PTE_U     0x004ull
#define PTE_PS    0x080ull
#define PTE_PWT   0x008ull
#define PTE_PCD   0x010ull
#define PTE_NX    (1ull << 63)
/* 软件位：COW 共享页。bit 9-11 硬件不用，正好用来标记"父子共享、写时复制"。
 * 置 COW 时一定同时清 W：写触发 #PF，由 port_pf_resolve 复制出新页。 */
#define PTE_COW   (1ull << 9)
#define PTE_DEV   (1ull << 10)   /* MMIO 设备页：不参与 PMM 引用计数/COW */
#define PTE_SHARED (1ull << 11)  /* 普通共享页：unmap 仍 put，但不 COW */
#define PTE_ADDR  0x000ffffffffff000ull

#define DMAP_BASE 0xffff800000000000ull

#define IDX4(va) (((va) >> 39) & 0x1ffull)
#define IDX3(va) (((va) >> 30) & 0x1ffull)
#define IDX2(va) (((va) >> 21) & 0x1ffull)
#define IDX1(va) (((va) >> 12) & 0x1ffull)

static void put_hex(u32 v);

/* boot16.S 收集的 E820 表：count@0x5000，条目@0x5010（24B/条）。 */
#define E820_COUNT (*(volatile u32 *)0x5000u)
#define E820_ENTRY(pa, i) (*(volatile u64 *)((pa) + (u64)(i) * 24ull))
#define E820_TABLE 0x5010u

/* ---- 物理帧分配器 ------------------------------------------------------ */

#define PMM_MAX_FRAMES (8ull * 1024ull * 1024ull * 1024ull / PAGE_SZ) /* 8GB / 4KB */
/* 位图 256KB。内核镜像必须整体留在 0xA0000 以下，不能放 .bss，放到 1MB 处
 * （0x100000..0x140000，落在 KERNEL_RESERVED_END=4MB 内，stage1 已 identity 映射）。 */
#define PMM_BITMAP_PA 0x100000ull
static u8 *g_bmp = (u8 *)PMM_BITMAP_PA;
/* 每帧引用计数：一个页框可以同时是父子地址空间的映射、页缓存的内容，只有最后
 * 一个引用消失才能回 free list。表不能放 .bss：内核必须整体留在 0xA0000 以下
 * （0xA0000-0xFFFFF 是 VGA/BIOS 空洞，写进去就是写设备寄存器，QEMU 会直接
 * abort）。所以启动后从 PMM 里取一段连续页做表，指针经直接映射窗口访问。
 * NULL = 表还没建好（或没放下）：此时退化为"立即回收"，早期页表页从不共享。 */
static u8 *g_ref;
static u64 g_ref_bytes;                   /* 表覆盖多少字节（= 1 byte/frame） */
static u64 g_frames;                      /* 最高可用帧号（分配扫描上界） */
static u64 g_total_frames;                /* E820 usable 帧总数（MemTotal 口径） */
static u64 g_free;
static u64 g_rover = 4ull;                /* 从 4MB 起分配 */

static int bmp_get(u64 f) { return (int)((g_bmp[f >> 3] >> (u8)(f & 7ull)) & 1u); }
static void bmp_set(u64 f) { g_bmp[f >> 3] = (u8)(g_bmp[f >> 3] | (u8)(1u << (u8)(f & 7ull))); }
static void bmp_clr(u64 f) { g_bmp[f >> 3] = (u8)(g_bmp[f >> 3] & (u8)~(u8)(1u << (u8)(f & 7ull))); }

#define KERNEL_RESERVED_END 0x400000ull   /* 内核镜像（含 .bss 与引导栈）区间上界 */

static void pmm_init(void)
{
    u32 n = E820_COUNT;
    u32 i;
    u64 k;

    if (n > 32u) {
        n = 32u;
    }
    for (k = 0; k < PMM_MAX_FRAMES / 8ull; k++) {
        g_bmp[k] = 0xffu;                 /* 先全保留，只放开 E820 的 usable */
    }
    g_free = 0;
    g_frames = 0;
    g_total_frames = 0;

    for (i = 0; i < n; i++) {
        u64 base = E820_ENTRY(E820_TABLE, i);
        u64 len  = E820_ENTRY(8u + E820_TABLE, i);
        u32 type = (u32)E820_ENTRY(16u + E820_TABLE, i);
        u64 s;
        u64 e;

        if (type != 1u) {
            continue;                     /* 只认 ACPI usable */
        }
        s = (base + PAGE_SZ - 1ull) & ~(PAGE_SZ - 1ull);
        e = base + len;
        if (e > (PMM_MAX_FRAMES << 12)) {
            e = PMM_MAX_FRAMES << 12;     /* 管理到 8GB；更高的 RAM 暂不纳入 */
        }
        e &= ~(PAGE_SZ - 1ull);
        while (s + PAGE_SZ <= e) {
            u64 f = s >> 12;
            if (f >= 4ull && f < PMM_MAX_FRAMES && bmp_get(f)) {
                bmp_clr(f);
                g_free++;
                g_total_frames++;
            }
            s += PAGE_SZ;
        }
    }
    /* 内核自己就住在低端：boot16 装到 0x10000，stage1 后面紧跟链接在
     * 0x11000，.bss 到 ~0x92000。这段在 E820 里是 usable，必须整块扣掉
     * —— 否则分配器跑到内核镜像之后会把内核代码/数据当作页表页清零
     * （L2 一次映射上百页时必然踩到）。 */
    for (k = 4ull; k < (KERNEL_RESERVED_END >> 12); k++) {
        if (!bmp_get(k)) {
            bmp_set(k);
            g_free--;
            if (g_total_frames > 0ull) {
                g_total_frames--;
            }
        }
    }

    /* 管理上界取最高的可用帧（用于 free_kb 报表） */
    for (k = PMM_MAX_FRAMES; k > 0ull; k--) {
        if (!bmp_get(k - 1ull) || k == 4ull) {
            g_frames = k;
            break;
        }
    }
}

u64 port_phys_alloc(void)
{
    u64 f = g_rover;
    u64 scanned = 0;

    while (scanned < g_frames) {
        if (f >= g_frames) {
            f = 4ull;
        }
        if (!bmp_get(f)) {
            bmp_set(f);
            if (g_ref != (u8 *)0 && f < g_ref_bytes) {
                g_ref[f] = 1u;
            }
            g_free--;
            g_rover = f + 1ull;
            return f << 12;
        }
        f++;
        scanned++;
    }
    /* 分配不到页框时给"页缓存"一次自救机会：它只是加速器，随时可以整表丢
     * 掉（D.45/D.44）。丢掉之后重扫一遍，能起来就不算 OOM。
     * 以前只在内核自己填文件页的地方重试，clone/COW 这类 port 路径照样
     * 直接看到 free_kb=0 —— G1（headless dump-dom）就是死在这里。 */
    {
        extern void lx_fmap_drop_all(void);
        extern u64 lx_fmap_cached_pages(void);

        if (lx_fmap_cached_pages() != 0ull) {
            lx_fmap_drop_all();
            return port_phys_alloc();
        }
    }
    port_puts("[oom] pmm alloc failed free_kb=");
    put_hex((u32)((g_free * PAGE_SZ) / 1024ull));
    port_puts(" total_kb=");
    put_hex((u32)((g_total_frames * PAGE_SZ) / 1024ull));
    {
        extern u64 lx_fmap_cached_pages(void);

        port_puts(" cached_pages=");
        put_hex((u32)lx_fmap_cached_pages());
    }
    port_puts("\n");
    return 0;
}

void port_phys_ref(u64 pa)
{
    u64 f = pa >> 12;

    if (g_ref == (u8 *)0 || f >= g_ref_bytes || f < 4ull || bmp_get(f) == 0) {
        return;
    }
    if (g_ref[f] < 255u) {
        g_ref[f]++;
    }
}

/* 计数归零才真正回 free list；对未分配/保留帧幂等（防 double free）。 */
/* 把一帧"钉住"：引用计数拉满，之后无论多少次映射/解除映射都不会归零释放。
 * 给 initramfs 这类常驻内存、但 PMM 里引用计数是 0 的页用（ELF 装载器把只读段
 * 直接共享映射出去时必须钉住，否则进程退出时 munmap 会把它还给 free list）。 */
void port_phys_pin(u64 pa)
{
    u64 f = pa >> 12;

    if (g_ref == (u8 *)0 || f >= g_ref_bytes || f < 4ull || bmp_get(f) == 0) {
        return;
    }
    g_ref[f] = 255u;
}

void port_phys_put(u64 pa)
{
    u64 f = pa >> 12;

    if (f < 4ull || f >= PMM_MAX_FRAMES || bmp_get(f) == 0) {
        return;
    }
    if (g_ref != (u8 *)0 && f < g_ref_bytes) {
        if (g_ref[f] > 1u) {
            g_ref[f]--;
            return;
        }
        g_ref[f] = 0u;
    }
    bmp_clr(f);
    g_free++;
}

void port_phys_free(u64 pa)
{
    port_phys_put(pa);
}

/* 连续 n 页物理帧：页表页、内核堆的 slab 页都要求"页对齐起点 + 整页"，大对象
 * 还要物理连续（直接映射窗口里才连续可读写）。失败返回 0。 */
u64 port_phys_alloc_pages(u64 n)
{
    u64 f = g_rover;
    u64 scanned = 0ull;
    u64 run = 0ull;
    u64 base = 0ull;

    if (n == 0ull) {
        return 0ull;
    }
    while (scanned < g_frames) {
        if (f >= g_frames) {
            f = 4ull;
            run = 0ull;                   /* 绕回低端：连续性在这里断掉 */
        }
        if (!bmp_get(f)) {
            if (run == 0ull) {
                base = f;
            }
            run++;
            if (run >= n) {
                u64 k;

                for (k = base; k < base + n; k++) {
                    bmp_set(k);
                    if (g_ref != (u8 *)0 && k < g_ref_bytes) {
                        g_ref[k] = 1u;
                    }
                    g_free--;
                }
                g_rover = base + n;
                return base << 12;
            }
        } else {
            run = 0ull;
        }
        f++;
        scanned++;
    }
    return 0ull;
}

/* 还剩多少空闲物理页（4KB）：OOM 诊断用。 */
u64 port_phys_free_count(void)
{
    return g_free;
}

u64 port_phys_total_count(void)
{
    return g_total_frames;
}

void port_phys_free_pages(u64 pa, u64 n)
{
    u64 k;

    for (k = 0ull; k < n; k++) {
        port_phys_put(pa + (k << 12));
    }
}

u64 port_dmap_base(void)
{
    return DMAP_BASE;
}

/* 当前引用数。COW 用：只剩一个引用时直接放开写，不必复制。
 * 表还没建好时返回 1（退化为"独占"）。 */
static u32 phys_refs_(u64 pa)
{
    u64 f = pa >> 12;

    if (g_ref == (u8 *)0 || f >= g_ref_bytes) {
        return 1u;
    }
    return (g_ref[f] == 0u) ? 1u : (u32)g_ref[f];
}

void port_phys_reserve(u64 pa, u64 bytes)
{
    u64 f = pa >> 12;
    u64 n = (bytes + PAGE_SZ - 1ull) >> 12;
    u64 i;

    for (i = 0; i < n; i++) {
        u64 idx = f + i;

        if (idx < 4ull || idx >= PMM_MAX_FRAMES) {
            continue;
        }
        if (!bmp_get(idx)) {
            bmp_set(idx);
            g_free--;
        }
    }
}

u64 port_phys_total_kb(void) { return (g_total_frames * PAGE_SZ) / 1024ull; }
u64 port_phys_free_kb(void)  { return (g_free * PAGE_SZ) / 1024ull; }

/* ---- 页表 -------------------------------------------------------------- */

static int g_dmap_ready;
static u64 g_dmap_pdpt;                   /* 所有地址空间共享的直接映射 PDPT */
static u64 g_kernel_as;

/* 页表内存的访问方式：激活内核地址空间前用 identity，之后用直接映射窗口。 */
static void *ptab(u64 pa)
{
    return g_dmap_ready ? (void *)(pa | DMAP_BASE) : (void *)(u64)pa;
}

void *port_phys_map(u64 pa)
{
    return (void *)(pa | DMAP_BASE);
}

/* 建立"每帧一字节"的引用计数表：从 PMM 空闲区取一段连续页，经直接映射访问。
 * 表本身是 1 byte/frame（256MB→64KB，1GB→256KB），所以不能放 .bss；放不下
 * 就保持 NULL，退化为"put 立即回收"（早期内核页表页从不共享，不会出错）。 */
static void ref_table_init(void)
{
    u64 need = g_frames;                  /* 1 byte per frame */
    u64 pages = (need + PAGE_SZ - 1ull) >> 12;
    u64 base = 0ull;
    u64 run = 0ull;
    u64 f;

    if (pages == 0ull) {
        return;
    }
    for (f = 4ull; f < g_frames; f++) {
        if (!bmp_get(f)) {
            if (run == 0ull) {
                base = f;
            }
            run++;
            if (run >= pages) {
                break;
            }
        } else {
            run = 0ull;
        }
    }
    if (run < pages) {
        return;
    }
    for (f = base; f < base + pages; f++) {
        bmp_set(f);
        g_free--;
    }
    g_ref = (u8 *)port_phys_map(base << 12);
    g_ref_bytes = pages * PAGE_SZ;
    for (f = 0ull; f < g_ref_bytes; f++) {
        g_ref[f] = 0u;
    }
}

static u64 alloc_frame_zero(void)
{
    u64 pa = port_phys_alloc();
    u64 *p;
    u32 i;

    if (pa == 0ull) {
        return 0ull;
    }
    p = (u64 *)ptab(pa);
    for (i = 0; i < 512u; i++) {
        p[i] = 0ull;
    }
    return pa;
}

static u64 *tbl(u64 entry)
{
    return (u64 *)ptab(entry & PTE_ADDR);
}

/* 建 4KB 用户页；中间层一律 U|W（叶子决定实际权限）。 */
static int map4k(u64 pml4_pa, u64 va, u64 pa, u64 leaf)
{
    u64 *p4 = tbl(pml4_pa);
    u64 *p3;
    u64 *p2;
    u64 *p1;
    u64 *slot;

    slot = &p4[IDX4(va)];
    if ((*slot & PTE_P) == 0ull) {
        u64 f = alloc_frame_zero();
        if (f == 0ull) {
            return -1;
        }
        *slot = f | PTE_P | PTE_W | PTE_U;
    }
    p3 = tbl(*slot);

    slot = &p3[IDX3(va)];
    if ((*slot & PTE_P) == 0ull) {
        u64 f = alloc_frame_zero();
        if (f == 0ull) {
            return -1;
        }
        *slot = f | PTE_P | PTE_W | PTE_U;
    }
    p2 = tbl(*slot);

    slot = &p2[IDX2(va)];
    if ((*slot & PTE_PS) != 0ull) {
        return -2;                        /* 已被 2MB 页占用（内核区） */
    }
    if ((*slot & PTE_P) == 0ull) {
        u64 f = alloc_frame_zero();
        if (f == 0ull) {
            return -1;
        }
        *slot = f | PTE_P | PTE_W | PTE_U;
    }
    p1 = tbl(*slot);
    p1[IDX1(va)] = (pa & PTE_ADDR) | PTE_P | leaf;
    return 0;
}

static void invlpg(u64 va)
{
    __asm__ __volatile__("invlpg (%0)" : : "r"(va) : "memory");
}

static void enable_nxe(void)
{
    u32 lo;
    u32 hi;

    __asm__ __volatile__("rdmsr" : "=a"(lo), "=d"(hi) : "c"(0xc0000080u));
    lo |= 0x800u;                         /* EFER.NXE */
    __asm__ __volatile__("wrmsr" : : "a"(lo), "d"(hi), "c"(0xc0000080u));
}

void port_as_activate(u64 as)
{
    __asm__ __volatile__("movq %0, %%cr3" : : "r"(as) : "memory");
    /* 旧 AS 的最后一个引用可能是在它还挂在 CR3 上时放掉的；现在换下来了，
     * 可以安全回收它的页表。 */
    port_as_gc();
}

/* 内核低端：0..4MB identity、supervisor；再挂上共享的直接映射窗口。 */
static u64 build_as(void)
{
    u64 pml4 = alloc_frame_zero();
    u64 pdpt = alloc_frame_zero();
    u64 pd = alloc_frame_zero();
    u64 *p4;
    u64 *p3;
    u64 *p2;
    u32 i;

    if (pml4 == 0ull || pdpt == 0ull || pd == 0ull) {
        return 0ull;
    }
    p4 = tbl(pml4);
    p4[0] = pdpt | PTE_P | PTE_W | PTE_U;
    p4[256] = g_dmap_pdpt | PTE_P | PTE_W;
    p3 = tbl(pdpt);
    p3[0] = pd | PTE_P | PTE_W | PTE_U;
    p2 = tbl(pd);
    for (i = 0; i < 2u; i++) {
        p2[i] = ((u64)i * 0x200000ull) | PTE_P | PTE_W | PTE_PS;   /* supervisor */
    }
    return pml4;
}

/* E820 中 [pa, pa+2MB) 是否完整落在一条 usable 区间里。用于决定 DMAP
 * 的 2MB 页是 WB（普通 RAM）还是 UC（PCI hole/MMIO）。 */
static int dmap_page_is_ram(u64 pa)
{
    u32 i;
    u32 n = E820_COUNT;

    if (pa < 0x100000ull) {
        return 1;                          /* 低 1MB：内核/BIOS 数据，按 RAM 处理 */
    }
    if (n > 32u) {
        n = 32u;
    }
    for (i = 0u; i < n; i++) {
        u64 base = E820_ENTRY(E820_TABLE, i);
        u64 len  = E820_ENTRY(8u + E820_TABLE, i);
        u32 type = (u32)E820_ENTRY(16u + E820_TABLE, i);

        if (type != 1u) {
            continue;
        }
        if (pa >= base && (pa + 0x200000ull) <= (base + len)) {
            return 1;
        }
    }
    return 0;
}

/* 直接映射窗口：物理 0..8GB 出现在 0xFFFF8000_00000000，NX。
 * 每个 2MB 页按 E820 选内存类型：usable RAM 用 WB（cache 开），
 * PCI hole/MMIO 用 UC（PCD|PWT）——e1000 的 BAR 落在 0xFExxxxxx，
 * VBE LFB 也在这一段，靠 UC 访问；1GB 以上的 RAM 不能再按 UC 映射，否则
 * 内核访问高内存会奇慢并与用户 WB 映射形成内存类型别名。 */
static u64 build_dmap(void)
{
    u64 pdpt = alloc_frame_zero();
    u64 *p3;
    u32 i;
    u32 gb;

    if (pdpt == 0ull) {
        return 0ull;
    }
    p3 = tbl(pdpt);
    for (gb = 0u; gb < 8u; gb++) {
        u64 pdg = alloc_frame_zero();
        u64 base;
        u64 *p2g;

        if (pdg == 0ull) {
            return 0ull;
        }
        base = (u64)gb * 0x40000000ull;
        p3[gb] = pdg | PTE_P | PTE_W;
        p2g = tbl(pdg);
        for (i = 0; i < 512u; i++) {
            u64 pa = base + ((u64)i * 0x200000ull);
            u64 flags = PTE_P | PTE_W | PTE_PS | PTE_NX;

            if (!dmap_page_is_ram(pa)) {
                flags |= PTE_PCD | PTE_PWT;
            }
            p2g[i] = pa | flags;
        }
    }
    g_dmap_pdpt = pdpt;
    return pdpt;
}

static void put_hex(u32 v)
{
    const char *d = "0123456789abcdef";
    int i;

    for (i = 28; i >= 0; i -= 4) {
        port_putc((int)d[(v >> (u32)i) & 0xfu]);
    }
}

void port_mmu_init(void)
{
    enable_nxe();
    pmm_init();
    port_puts("mmu: e820=");
    put_hex(E820_COUNT);
    port_puts(" free_kb=");
    put_hex((u32)((g_free * PAGE_SZ) / 1024ull));
    port_puts("\n");
    if (build_dmap() == 0ull) {
        port_puts("mmu: FAIL dmap\n");
        return;
    }
    g_kernel_as = build_as();             /* 此时还在 stage1 的 identity 映射上 */
    if (g_kernel_as == 0ull) {
        port_puts("mmu: FAIL kernel as\n");
        return;
    }
    port_puts("mmu: cr3=");
    put_hex((u32)g_kernel_as);
    port_puts("\n");
    port_as_activate(g_kernel_as);
    g_dmap_ready = 1;                     /* 之后所有页表内存走直接映射窗口 */
    ref_table_init();                     /* 引用计数表要等直接映射可用 */
    port_kmem_init();                     /* 内核堆：内核对象（VMA/动态表）的地基 */
}

/* ---- 地址空间生命周期 ----------------------------------------------------
 *
 * 句柄就是 PML4 的物理地址，没有地方塞引用计数，所以先用一张小登记表：
 * 线程组共享一个 AS（CLONE_VM），最后一个线程退出才真正销毁。槽位可复用；
 * 表满时 create 失败（不静默覆盖）。M13-2 把它收进 OsAs 对象后这张表消失。
 *
 * 销毁必须做三件事：还叶子页框、还中间页表页、还 PML4 自己。漏掉任何一层
 * 都会在"反复 fork/exec"的负载下把内存吃光 —— 这是 L2 里 fork 100 次就
 * OOM 的根因。
 */

#define AS_SLOTS 64u

static u64 g_as_pml4[AS_SLOTS];
static u32 g_as_ref[AS_SLOTS];

static u64 cur_as_(void)
{
    u64 v;

    __asm__ __volatile__("movq %%cr3, %0" : "=r"(v));
    return v;
}

static int as_slot_find_(u64 as)
{
    u32 i;

    for (i = 0u; i < AS_SLOTS; i++) {
        if (g_as_pml4[i] == as) {
            return (int)i;
        }
    }
    return -1;
}

static int as_slot_alloc_(u64 as)
{
    u32 i;

    for (i = 0u; i < AS_SLOTS; i++) {
        if (g_as_pml4[i] == 0ull) {
            g_as_pml4[i] = as;
            g_as_ref[i] = 1u;
            return (int)i;
        }
    }
    return -1;
}

/* AS 释放钩子：上层（linux/vma.c 等）在地址空间真正拆掉前要把自己的元信息还掉。
 * port 层不认识 VMA/进程，所以只发事件、不反向依赖 linux/。 */
static void (*g_as_free_hook)(u64 as);

void port_as_set_free_hook(void (*fn)(u64 as))
{
    g_as_free_hook = fn;
}

static void as_free_(u64 as)
{
    u64 *p4;
    u32 i4;

    if (as == 0ull || as == g_kernel_as) {
        return;
    }
    p4 = tbl(as);
    for (i4 = 0u; i4 < 512u; i4++) {
        u64 e4 = p4[i4];
        u64 *p3;
        u32 i3;

        /* 内核/DMAP 的 PML4 项没有 U 位：共享，不能还 */
        if ((e4 & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            continue;
        }
        p3 = tbl(e4);
        for (i3 = 0u; i3 < 512u; i3++) {
            u64 e3 = p3[i3];
            u64 *p2;
            u32 i2;

            if ((e3 & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
                continue;
            }
            p2 = tbl(e3);
            for (i2 = 0u; i2 < 512u; i2++) {
                u64 e2 = p2[i2];
                u64 *p1;
                u32 i1;

                if ((e2 & PTE_P) == 0ull || (e2 & PTE_PS) != 0ull ||
                    (e2 & PTE_U) == 0ull) {
                    continue;
                }
                p1 = tbl(e2);
                for (i1 = 0u; i1 < 512u; i1++) {
                    u64 e1 = p1[i1];

                    if ((e1 & (PTE_P | PTE_U)) == (PTE_P | PTE_U)) {
                        port_phys_put(e1 & PTE_ADDR);
                        p1[i1] = 0ull;
                    }
                }
                port_phys_put(e2 & PTE_ADDR);       /* PT 页 */
            }
            port_phys_put(e3 & PTE_ADDR);           /* PD 页 */
        }
        port_phys_put(e4 & PTE_ADDR);               /* PDPT 页 */
    }
    port_phys_put(as);                              /* PML4 页 */
    if (g_as_free_hook != (void (*)(u64))0) {
        g_as_free_hook(as);                         /* 上层还自己的元信息 */
    }
}

u64 port_as_create(void)
{
    u64 as = build_as();

    if (as == 0ull) {
        return 0ull;
    }
    if (as_slot_alloc_(as) < 0) {
        as_free_(as);
        return 0ull;
    }
    return as;
}

void port_as_destroy(u64 as)
{
    int slot = as_slot_find_(as);

    as_free_(as);
    if (slot >= 0) {
        g_as_pml4[slot] = 0ull;
        g_as_ref[slot] = 0u;
    }
}

void port_as_ref(u64 as)
{
    int slot = as_slot_find_(as);

    if (slot >= 0 && g_as_ref[slot] != 0xffffffffu) {
        g_as_ref[slot]++;
    }
}

void port_as_unref(u64 as)
{
    int slot = as_slot_find_(as);

    if (slot < 0) {
        return;
    }
    if (g_as_ref[slot] > 1u) {
        g_as_ref[slot]--;
        return;
    }
    g_as_ref[slot] = 0u;
    if (as == cur_as_()) {
        return;                             /* 还在 CPU 上：交给 port_as_gc */
    }
    g_as_pml4[slot] = 0ull;
    as_free_(as);
}

void port_as_gc(void)
{
    u64 cur = cur_as_();
    u32 i;

    for (i = 0u; i < AS_SLOTS; i++) {
        u64 as = g_as_pml4[i];

        if (as == 0ull || g_as_ref[i] != 0u || as == cur) {
            continue;
        }
        g_as_pml4[i] = 0ull;
        as_free_(as);
    }
}

/* 叶子页是否已经映射。惰性匿名页第一次缺页后就有页了；之后 copy_*_user
 * 的 VMA 校验不能再把它换成新零页 —— port_as_map 会先还掉旧页框，用户刚
 * 写进去的数据（malloc 的 chunk header 等）会被整个抹掉。 */
static int mapped_leaf_(u64 as, u64 va)
{
    u64 *p4 = tbl(as);
    u64 *p3;
    u64 *p2;
    u64 e;

    if ((p4[IDX4(va)] & PTE_P) == 0ull) {
        return 0;
    }
    p3 = tbl(p4[IDX4(va)]);
    if ((p3[IDX3(va)] & (PTE_P | PTE_PS)) != PTE_P) {
        return 0;
    }
    p2 = tbl(p3[IDX3(va)]);
    e = p2[IDX2(va)];
    if ((e & (PTE_P | PTE_PS)) != PTE_P) {
        return 0;
    }
    e = tbl(e)[IDX1(va)];
    return (e & (PTE_P | PTE_U)) == (PTE_P | PTE_U);
}

/* 覆盖映射：把 va 上已有的用户叶子页还掉。页表层级不存在 = 本来就没映射。 */
static void unmap_leaf_(u64 as, u64 va)
{
    u64 *p4 = tbl(as);
    u64 *p3;
    u64 *p2;
    u64 *p1;
    u64 e;

    if ((p4[IDX4(va)] & PTE_P) == 0ull) {
        return;
    }
    p3 = tbl(p4[IDX4(va)]);
    if ((p3[IDX3(va)] & PTE_P) == 0ull) {
        return;
    }
    p2 = tbl(p3[IDX3(va)]);
    e = p2[IDX2(va)];
    if ((e & (PTE_P | PTE_PS)) != PTE_P) {
        return;
    }
    p1 = tbl(e);
    e = p1[IDX1(va)];
    if ((e & (PTE_P | PTE_U)) == (PTE_P | PTE_U) &&
        (e & PTE_DEV) == 0ull) {
        port_phys_put(e & PTE_ADDR);
    }
    p1[IDX1(va)] = 0ull;
}

/* 数一个地址空间里"真正挂着物理页"的用户页数（G6 的 RSS 用）。
 * 以前 /proc/<pid>/status 的 VmRSS 直接拿 VmSize 顶替，Chrome 这种保留了几百
 * GB 虚拟地址的进程会报出天文数字，量不了内存。这里走一遍 4 级页表：
 * PML4 → PDPT → PD → PT，只数 present 且 U/S=1 的 4K 页（大页按 2 MB/1 GB 折算）。 */
/* 查一个用户地址当前挂到哪个物理页，以及它是不是可写（G6 的文件页 COW 用）。
 * 返回 1 = present，0 = 没挂。 */
int port_as_translate(u64 as, u64 va, u64 *out_pa, u32 *out_writable)
{
    u64 *pml4;
    u64 *pdpt;
    u64 *pd;
    u64 *pt;
    u64 e;

    if (as == 0ull) {
        return 0;
    }
    pml4 = (u64 *)port_phys_map(as & ~0xfffull);
    if (pml4 == (u64 *)0) {
        return 0;
    }
    e = pml4[(va >> 39) & 511ull];
    if ((e & 1ull) == 0ull) {
        return 0;
    }
    pdpt = (u64 *)port_phys_map(e & 0x000ffffffffff000ull);
    if (pdpt == (u64 *)0) {
        return 0;
    }
    e = pdpt[(va >> 30) & 511ull];
    if ((e & 1ull) == 0ull) {
        return 0;
    }
    if ((e & 0x80ull) != 0ull) {                 /* 1 GB 大页 */
        if (out_pa != (u64 *)0) {
            *out_pa = (e & 0x000fffffc0000000ull) | (va & 0x3fffffffull);
        }
        if (out_writable != (u32 *)0) {
            *out_writable = (u32)((e >> 1) & 1ull);
        }
        return 1;
    }
    pd = (u64 *)port_phys_map(e & 0x000ffffffffff000ull);
    if (pd == (u64 *)0) {
        return 0;
    }
    e = pd[(va >> 21) & 511ull];
    if ((e & 1ull) == 0ull) {
        return 0;
    }
    if ((e & 0x80ull) != 0ull) {                 /* 2 MB 大页 */
        if (out_pa != (u64 *)0) {
            *out_pa = (e & 0x000fffffffe00000ull) | (va & 0x1fffffull);
        }
        if (out_writable != (u32 *)0) {
            *out_writable = (u32)((e >> 1) & 1ull);
        }
        return 1;
    }
    pt = (u64 *)port_phys_map(e & 0x000ffffffffff000ull);
    if (pt == (u64 *)0) {
        return 0;
    }
    e = pt[(va >> 12) & 511ull];
    if ((e & 1ull) == 0ull) {
        return 0;
    }
    if (out_pa != (u64 *)0) {
        *out_pa = e & 0x000ffffffffff000ull;
    }
    if (out_writable != (u32 *)0) {
        *out_writable = (u32)((e >> 1) & 1ull);
    }
    return 1;
}

u64 port_as_present_pages(u64 as)
{
    u64 *pml4;
    u64 n = 0ull;
    u32 i4;
    u32 i3;
    u32 i2;
    u32 i1;

    if (as == 0ull) {
        return 0ull;
    }
    pml4 = (u64 *)port_phys_map(as & ~0xfffull);
    if (pml4 == (u64 *)0) {
        return 0ull;
    }
    /* 只统计用户半边（PML4[0..255]）且 PTE 带 U/S 位的页：内核在用户地址
     * 空间里的共享映射（内核镜像、物理窗口）不算进程 RSS，否则每个进程都
     * 会背上一份内核镜像的量，RSS 统计完全失真。 */
    for (i4 = 0u; i4 < 256u; i4++) {
        u64 e4 = pml4[i4];
        u64 *pdpt;

        if ((e4 & 1ull) == 0ull) {
            continue;
        }
        pdpt = (u64 *)port_phys_map(e4 & 0x000ffffffffff000ull);
        if (pdpt == (u64 *)0) {
            continue;
        }
        for (i3 = 0u; i3 < 512u; i3++) {
            u64 e3 = pdpt[i3];
            u64 *pd;

            if ((e3 & 1ull) == 0ull) {
                continue;
            }
            if ((e3 & 0x80ull) != 0ull) {          /* 1 GB 大页 */
                if ((e3 & 4ull) != 0ull) {
                    n += 262144ull;
                }
                continue;
            }
            pd = (u64 *)port_phys_map(e3 & 0x000ffffffffff000ull);
            if (pd == (u64 *)0) {
                continue;
            }
            for (i2 = 0u; i2 < 512u; i2++) {
                u64 e2 = pd[i2];
                u64 *pt;

                if ((e2 & 1ull) == 0ull) {
                    continue;
                }
                if ((e2 & 0x80ull) != 0ull) {      /* 2 MB 大页 */
                    if ((e2 & 4ull) != 0ull) {
                        n += 512ull;
                    }
                    continue;
                }
                pt = (u64 *)port_phys_map(e2 & 0x000ffffffffff000ull);
                if (pt == (u64 *)0) {
                    continue;
                }
                for (i1 = 0u; i1 < 512u; i1++) {
                    u64 e1 = pt[i1];

                    if ((e1 & 1ull) != 0ull && (e1 & 4ull) != 0ull) {
                        n++;
                    }
                }
            }
        }
    }
    return n;
}

int port_as_map(u64 as, u64 vaddr, u64 paddr, u64 bytes, u32 prot)
{
    u64 off = 0;

    if (as == 0ull || bytes == 0ull) {
        return -1;
    }
    if ((vaddr & (PAGE_SZ - 1ull)) != 0ull || (bytes & (PAGE_SZ - 1ull)) != 0ull) {
        return -1;
    }
    if (paddr != 0ull && (paddr & (PAGE_SZ - 1ull)) != 0ull) {
        return -1;
    }
    while (off < bytes) {
        u64 va = vaddr + off;
        u64 pa = (paddr != 0ull) ? (paddr + off) : port_phys_alloc();
        u64 leaf = 0ull;

        if (pa == 0ull) {
            return -2;
        }
        if ((prot & C6OS_PROT_W) != 0u) {
            leaf |= PTE_W;
        }
        if ((prot & C6OS_PROT_X) == 0u) {
            leaf |= PTE_NX;
        }
        if ((prot & C6OS_PROT_DEV) != 0u) {
            leaf |= PTE_DEV | PTE_PCD | PTE_PWT;
        }
        if ((prot & C6OS_PROT_SHARED) != 0u) {
            leaf |= PTE_SHARED;
        }
        /* MAP_FIXED：先还掉旧页框，再装新页（否则旧帧永远漏掉） */
        unmap_leaf_(as, va);
        if (map4k(as, va, pa, leaf | PTE_U) != 0) {
            if (paddr == 0ull) {
                port_phys_put(pa);
            }
            return -3;
        }
        /* 同一 VA 重映射（MAP_FIXED 覆盖旧页）时，TLB 里可能还是旧页框；
         * 不刷的话紧接着写这个 VA 会写进已经没人看的旧帧。 */
        invlpg(va);
        off += PAGE_SZ;
    }
    return 0;
}

/* 惰性匿名页：分配→清零→挂表。清零必须在这里做：port_as_map 的分配路径不清零
 * （它也可能是 MAP_FIXED 换页），漏了就是"新进程读到别人数据"的信息泄漏。
 * 只挂一页，失败时自己还帧（port_as_map 对给定 paddr 的失败不负责回收）。 */
int port_as_map_zero(u64 as, u64 vaddr, u32 prot)
{
    u64 pa;
    u8 *p;
    u64 i;

    /* 已经映射过就直接返回：lx_user_ok 每次校验用户缓冲都会走
     * lx_vma_fault_range，而 LAZY 标记在首次缺页后并没有清掉。 */
    if (mapped_leaf_(as, vaddr) != 0) {
        return 0;
    }
    pa = port_phys_alloc();
    if (pa == 0ull) {
        return -1;
    }
    p = (u8 *)port_phys_map(pa);
    for (i = 0ull; i < PAGE_SZ; i++) {
        p[i] = 0u;
    }
    if (port_as_map(as, vaddr, pa, PAGE_SZ, prot) != 0) {
        port_phys_put(pa);
        return -2;
    }
    return 0;
}

u64 port_as_current(void)
{
    return cur_as_();
}

/* 临时诊断（G5）：Chrome 的 GPU 线程在 V8 cage 里读到"VMA 在、页不在"的地址。
 * 盯住 [0x13cff0000, 0x13d0000000) 这段的 unmap，打印调用者返回地址，
 * 找出是谁把页撤掉的（VMA 还留着）。 */
static u32 g_um_watch_n;

int port_as_unmap(u64 as, u64 vaddr, u64 bytes)
{
    u64 off = 0;

    if (as == 0ull) {
        return -1;
    }
    if (vaddr < 0x13d0000000ull && vaddr + bytes > 0x13cff0000ull &&
        g_um_watch_n < 40u) {
        static const char hexd[] = "0123456789abcdef";
        u64 vals[3];
        u32 vi;

        g_um_watch_n++;
        vals[0] = vaddr;
        vals[1] = bytes;
        vals[2] = (u64)(unsigned long)__builtin_return_address(0);
        port_puts("[um]");
        for (vi = 0u; vi < 3u; vi++) {
            int sh;

            for (sh = 36; sh >= 0; sh -= 4) {
                port_putc((int)hexd[(vals[vi] >> (u32)sh) & 15ull]);
            }
            port_puts((vi == 0u) ? " len=" : (vi == 1u) ? " lr=" : "\n");
        }
    }
    /* 1TB 的 PROT_NONE 映射 munmap 时不能逐 4KB 空转 2.6 亿次。
     * 按页表层级跳：PML4/PDPT/PD 缺项时整段（512GB/1GB/2MB）跳过。 */
    while (off < bytes) {
        u64 va = vaddr + off;
        u64 *p4 = tbl(as);
        u64 *p3;
        u64 *p2;
        u64 *p1;
        u64 e;
        u64 next;
        u32 i;
        int empty = 1;

        if ((p4[IDX4(va)] & PTE_P) == 0ull) {
            next = (va | ((1ull << 39) - 1ull)) + 1ull;
            off = next - vaddr;
            continue;
        }
        p3 = tbl(p4[IDX4(va)]);
        if ((p3[IDX3(va)] & PTE_P) == 0ull) {
            next = (va | ((1ull << 30) - 1ull)) + 1ull;
            off = next - vaddr;
            continue;
        }
        p2 = tbl(p3[IDX3(va)]);
        if ((p2[IDX2(va)] & (PTE_P | PTE_PS)) != PTE_P) {
            next = (va | ((1ull << 21) - 1ull)) + 1ull;
            off = next - vaddr;
            continue;
        }
        p1 = tbl(p2[IDX2(va)]);
        /* 只处理这个 2MB 窗口里属于 [vaddr,vaddr+bytes) 的 4KB 页。 */
        {
            u64 end = vaddr + bytes;
            u64 win = (va | ((1ull << 21) - 1ull)) + 1ull;
            u32 last;

            if (win > end) {
                win = end;
            }
            last = IDX1(win - 1ull);
            for (i = IDX1(va); i <= last; i++) {
                e = p1[i];
                if (e == 0ull) {
                    continue;
                }
                if ((e & (PTE_P | PTE_U)) == (PTE_P | PTE_U) &&
                    (e & PTE_DEV) == 0ull) {
                    port_phys_put(e & PTE_ADDR);
                }
                p1[i] = 0ull;
                invlpg((va & ~((1ull << 21) - 1ull)) + ((u64)i << 12));
            }
            off = win - vaddr;
        }
        /* 整张 PT 空了就还掉：长期进程反复 mmap/munmap 也不漏页表页 */
        for (i = 0u; i < 512u; i++) {
            if (p1[i] != 0ull) {
                empty = 0;
                break;
            }
        }
        if (empty != 0) {
            u64 pt = p2[IDX2(va)] & PTE_ADDR;

            p2[IDX2(va)] = 0ull;
            port_phys_put(pt);
        }
    }
    return 0;
}

/* 把 slot 上的 COW 页私有化（ref>1 时复制，ref==1 时原地去 COW）。
 * 返回 1 = 已处理（slot 里没有 COW 了）；0 = 本来就是私有页或没内存。
 * mprotect 必须先走这一步：否则"改权限"与 COW 软件位会互相打架
 * （例如 PROT_READ 之后又 PROT_WRITE，会把共享页直接变成可写）。 */
/* 把 slot 上的 COW 页私有化。**这是"为写而破 COW"**：无论复制还是
 * 引用已降到 1，都必须顺手把 PTE_W 置上。以前只清 COW 位不置 W，会留下
 * "present、只读、无 COW"的页：之后 port_pf_resolve 不再认它，用户一写
 * 就变成无法解析的 SIGSEGV（Chrome 线程栈就是这样被打死的）。
 * 返回 1 = 已处理（slot 里没有 COW 了）；0 = 本来就是私有页或没内存。
 * mprotect 会先走这一步再按目标权限改 PTE。 */
static int cow_break_(u64 *slot)
{
    u64 e = *slot;
    u64 pa = e & PTE_ADDR;
    u64 npa;
    u8 *src;
    u8 *dst;
    u32 k;

    if ((e & PTE_COW) == 0ull) {
        return 0;
    }
    if (phys_refs_(pa) <= 1u) {
        *slot = (e & ~PTE_COW) | PTE_W;
        return 1;
    }
    npa = port_phys_alloc();
    if (npa == 0ull) {
        port_puts("[oom] cow_break pa=");
        put_hex((u32)(pa >> 12));
        port_puts(" refs=");
        put_hex(phys_refs_(pa));
        port_puts(" free_kb=");
        put_hex((u32)((g_free * PAGE_SZ) / 1024ull));
        port_puts("\n");
        return 0;
    }
    src = (u8 *)port_phys_map(pa);
    dst = (u8 *)port_phys_map(npa);
    for (k = 0u; k < 4096u; k++) {
        dst[k] = src[k];
    }
    port_phys_put(pa);
    *slot = (npa & PTE_ADDR) | (e & 0xfffull & ~PTE_COW) | PTE_W | (e & PTE_NX);
    return 1;
}

int port_as_protect(u64 as, u64 vaddr, u64 bytes, u32 prot)
{
    u64 off;

    if (as == 0ull) {
        return -1;
    }
    for (off = 0ull; off < bytes; off += PAGE_SZ) {
        u64 va = vaddr + off;
        u64 *p4 = tbl(as);
        u64 *p3;
        u64 *p2;
        u64 *p1;
        u64 e;

        if ((p4[IDX4(va)] & PTE_P) == 0ull) {
            continue;                      /* 惰性页还没有 PTE：VMA 记账才是权威 */
        }
        p3 = tbl(p4[IDX4(va)]);
        if ((p3[IDX3(va)] & PTE_P) == 0ull) {
            continue;
        }
        p2 = tbl(p3[IDX3(va)]);
        e = p2[IDX2(va)];
        if ((e & (PTE_P | PTE_PS)) != PTE_P) {
            continue;
        }
        p1 = tbl(e);
        e = p1[IDX1(va)];
        if ((e & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            continue;
        }
        if ((e & PTE_COW) != 0ull) {
            /* 共享页先私有化：mprotect 的"意图权限"要落在独占页上，否则
             * COW 软件位与 W 位互相覆盖，父子隔离就破了。 */
            if (cow_break_(&p1[IDX1(va)]) == 0) {
                return -3;                 /* 没内存 */
            }
            e = p1[IDX1(va)];
        }
        e &= ~(PTE_W | PTE_NX);
        if ((prot & C6OS_PROT_W) != 0u) {
            e |= PTE_W;
        }
        if ((prot & C6OS_PROT_X) == 0u) {
            e |= PTE_NX;
        }
        p1[IDX1(va)] = e;
        invlpg(va);
    }
    return 0;
}

int port_as_user_range_ok(u64 as, u64 vaddr, u64 len, u32 prot)
{
    u64 va;

    if (as == 0ull) {
        return 0;
    }
    for (va = vaddr & ~(PAGE_SZ - 1ull); va < vaddr + len; va += PAGE_SZ) {
        u64 *p4 = tbl(as);
        u64 *p3;
        u64 *p2;
        u64 *p1;
        u64 e;

        if ((p4[IDX4(va)] & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            return 0;
        }
        p3 = tbl(p4[IDX4(va)]);
        if ((p3[IDX3(va)] & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            return 0;
        }
        p2 = tbl(p3[IDX3(va)]);
        e = p2[IDX2(va)];
        if ((e & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            return 0;
        }
        if ((e & PTE_PS) != 0ull) {
            if ((prot & C6OS_PROT_X) != 0u) {
                return 0;                 /* 2MB 内核页不给用户执行 */
            }
            continue;
        }
        p1 = tbl(e);
        e = p1[IDX1(va)];
        if ((e & (PTE_P | PTE_U)) != (PTE_P | PTE_U)) {
            return 0;
        }
        /* COW 页必须在**内核写之前**私有化：CR0.WP=1 下内核写只读页也会
         * #PF；这里主动 cow_break 掉，copy_to_user/信号帧写入才不会踩共享页。 */
        if ((prot & C6OS_PROT_W) != 0u) {
            if ((e & PTE_COW) != 0ull) {
                if (cow_break_(&p1[IDX1(va)]) == 0) {
                    return 0;             /* 没内存：调用方给 EFAULT */
                }
                e = p1[IDX1(va)];
                /* cow_break_ 是**原地改 PTE**（只读+COW → 可写+私有页）。
                 * 不刷 TLB 的话 CPU 还拿着旧的只读项，紧接着的内核写会再
                 * 次 #PF；那时 COW 位已经没了，port_pf_resolve 认不出这是
                 * COW 页，只能放弃 → 内核态不可解析异常。 */
                invlpg(va);
            }
            if ((e & PTE_W) == 0ull) {
                return 0;
            }
        }
        if ((prot & C6OS_PROT_X) != 0u && (e & PTE_NX) != 0ull) {
            return 0;
        }
    }
    return 1;
}

/* fork：把 src_as 的用户页共享给 dst_as（写时复制）。
 *
 * 只处理 4KB 叶子且带用户位的页：内核低端 0..4MB 的 identity 与 DMAP 都是
 * 2MB 页 + supervisor，既不该也不能共享。
 *
 * 可写页：两边都清 W、置软件位 PTE_COW，页框引用 +1；任何一方写都会 #PF，
 * 由 port_pf_resolve 复制出新页（引用只剩 1 时直接放开 W）。
 * 只读页（代码/RELRO）：只加引用、原样映射，写它仍然是 SIGSEGV。
 *
 * src 的 PTE 被改成只读了，必须逐页 invlpg：否则父进程 TLB 里还是可写项，
 * 会绕过 COW 直接改写共享页。 */
int port_as_copy(u64 dst_as, u64 src_as)
{
    u64 *p4;
    u64 i4;

    if (dst_as == 0ull || src_as == 0ull) {
        return -1;
    }
    p4 = tbl(src_as);
    for (i4 = 0; i4 < 512ull; i4++) {
        u64 *p3;
        u64 i3;

        if ((p4[i4] & PTE_P) == 0ull) {
            continue;
        }
        p3 = tbl(p4[i4]);
        for (i3 = 0; i3 < 512ull; i3++) {
            u64 *p2;
            u64 i2;

            if ((p3[i3] & PTE_P) == 0ull || (p3[i3] & PTE_PS) != 0ull) {
                continue;
            }
            p2 = tbl(p3[i3]);
            for (i2 = 0; i2 < 512ull; i2++) {
                u64 *p1;
                u64 i1;

                if ((p2[i2] & PTE_P) == 0ull || (p2[i2] & PTE_PS) != 0ull) {
                    continue;
                }
                p1 = tbl(p2[i2]);
                for (i1 = 0; i1 < 512ull; i1++) {
                    u64 e = p1[i1];
                    u64 pa;
                    u64 nf;
                    u64 va;

                    if ((e & PTE_P) == 0ull || (e & PTE_U) == 0ull) {
                        continue;
                    }
                    va = (i4 << 39) | (i3 << 30) | (i2 << 21) | (i1 << 12);
                    pa = e & PTE_ADDR;
                    nf = e;
                    /* PTE_SHARED（MAP_SHARED 的匿名页/memfd 页）在 fork 之后
                     * 必须父子共享，不能走 COW：否则 Chrome 的共享内存段在
                     * 子进程里看到的是 fork 那一刻的旧副本，写方改动读方看不
                     * 到（persistent_memory_allocator 报 Corruption）。 */
                    if ((e & PTE_DEV) == 0ull && (e & PTE_W) != 0ull &&
                        (e & PTE_SHARED) == 0ull) {
                        nf = (e & ~PTE_W) | PTE_COW;
                        p1[i1] = nf;              /* 父进程也变成只读 */
                        invlpg(va);
                    }
                    if (map4k(dst_as, va, pa,
                              (nf & 0xfffull) | (nf & PTE_NX)) != 0) {
                        return -3;
                    }
                    if ((e & PTE_DEV) == 0ull) {
                        port_phys_ref(pa);
                    }
                }
            }
        }
    }
    return 0;
}

/* #PF 兜底：写一个 COW 页时把页框私有化。
 *
 * 由异常出口（port/x86_64/linux.c 的 x86_exc_dump）调用：ring3 直接写会进来，
 * 内核写用户缓冲（copy_to_user / wait4 的状态写回）也会进来 —— 后者如果只按
 * CS==3 判断就会漏掉，所以这个函数不看 CPL，只看 PTE。
 *
 * 返回 1 = 已修好，原指令可以重试；0 = 不是 COW 缺页，交给上层投 SIGSEGV。
 * err 位：bit0 = present（保护违例），bit1 = 写，bit2 = 用户页。 */
int port_pf_resolve(u64 va, u32 err)
{
    u64 as = cur_as_();
    u64 *p4 = tbl(as);
    u64 *p3;
    u64 *p2;
    u64 *p1;
    u64 e;

    if ((err & 3u) != 3u) {               /* 必须是 present + write；内核写同样处理 */
        return 0;
    }
    if ((p4[IDX4(va)] & PTE_P) == 0ull) {
        return 0;
    }
    p3 = tbl(p4[IDX4(va)]);
    if ((p3[IDX3(va)] & PTE_P) == 0ull) {
        return 0;
    }
    p2 = tbl(p3[IDX3(va)]);
    if ((p2[IDX2(va)] & (PTE_P | PTE_PS)) != PTE_P) {
        return 0;
    }
    p1 = tbl(p2[IDX2(va)]);
    e = p1[IDX1(va)];
    if ((e & (PTE_P | PTE_U | PTE_COW)) != (PTE_P | PTE_U | PTE_COW)) {
        return 0;
    }
    if (cow_break_(&p1[IDX1(va)]) == 0) {
        return 0;                          /* 没内存：交上层 */
    }
    p1[IDX1(va)] |= PTE_W;
    invlpg(va);
    return 1;
}
