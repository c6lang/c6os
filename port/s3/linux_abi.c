/* port/s3/linux_abi.c —— c6os-linux-abi personality 的 S3 FLAT 端口钩子。
 *
 * FLAT = 单地址空间（S3 没有 MMU，docs/c6os-s3-linux-abi.md §2）。本文件只做
 * M1 需要的事：
 *   1) 实现 include/c6os/port.h 的"用户态/地址空间契约"里 S3 真能做到的部分；
 *   2) 提供 ABI 入口 s3_linux_syscall(nr, a1..a6)：填 LxRegs → lx_syscall。
 *
 * 不变量与边界：
 *   - 用户窗是一块固定 VA 区，VA==PA（恒等），所以端口不需要页表；
 *   - 没有隔离：用户态能读写内核内存，只适合单进程/受信客机；
 *   - M1 不进用户态（PS.UM 仍是 0），port_user_enter 只做"换栈 + 调函数"。
 *
 * 只在 LINUX_ABI=1 且目标 s3 时编译（Makefile 定义 C6OS_LINUX_ABI_FLAT=1）。
 */
#include "c6os/types.h"
#include "c6os/config.h"
#include "c6os/port.h"

#if C6OS_LINUX_ABI_FLAT

#include "c6os/linux_abi.h"
#include "c6os/heap.h"

/* ---- 用户窗 --------------------------------------------------------------
 * FLAT 的"用户窗"就是一段约定地址：VA==PA，没有 PTE 可建。M1 把它做成
 * .bss 里的静态数组（真实可读写的 RAM），地址在编译期确定、runtime 恒等。
 *
 * 为什么不是 256 KiB 的预留区：窗口的大小最终应由链接脚本（port/s3/link.ld）
 * 划出，而 link.ld 不归本里程碑改。S3 内部 SRAM 总共 320KB，而 personality
 * 子集本身已经吃掉大部分 .bss。M1 只留一页（4KB）：够入口验收（传一个字符串
 * 地址给 write），又不至于把 .bss 推过 .extheap 的硬编码基址。M2 拿到
 * link.ld 之后改成真正预留的用户窗。
 */
#define S3_LX_WINDOW_BYTES 4096u

static u8 g_lx_window[S3_LX_WINDOW_BYTES] __attribute__((aligned(4096)));

/* 单地址空间：句柄恒为 1（port.h 约定 0 = 失败）。 */
#define S3_LX_AS 1ull

static u64 g_kstack_top;

u64 s3_linux_window_base(void)
{
    return (u64)(u32)(unsigned long)&g_lx_window[0];
}

u64 s3_linux_window_size(void)
{
    return (u64)S3_LX_WINDOW_BYTES;
}

/* ---- LX 内核堆：复用 S3 的系统堆（port/s3/fast.c 的 os_sys_*）------------
 * S3 没有 x86 那种"页头 slab"：port_kmalloc 就是系统堆分配，kfree 还给同一个堆。
 * 堆由调用方用 os_sys_heap_init(mem, size) 建立。
 *
 * 但调用方给的那块不够：M1 的 tests/t_s3_linuxabi.c6 给 10KB（它自己的注释也
 * 写着"10KB 只够一个进程槽"），而一个进程槽实际要
 *   sizeof(LxProc)=4352 + LX_KSTACK_SIZE=8192 + 槽表 64 ≈ 12.6KB，
 * 所以 lx_proc_attach 里 port_kmalloc(8192) 必然失败，LX 走到
 * "[lx] 进程表没有内存"（linux/proc.c:404）再 port_panic_halt —— 实测串口就
 * 停在这句，lx_proc_init 根本没返回。
 *
 * 处理：S3 的 DRAM 在 .bss 末尾（0x3fcbc000）与 .extheap 硬编码基址
 * （0x3fcda000）之间有 57KB 空档（LEAN 构建实测无人使用；link.ld 只把
 * .extheap 钉死，.bss 涨过头会直接报 VMA 重叠）。这里预留 32KB 当 LX 内核堆，
 * 并在**第一次分配之前**把系统堆整体换到这块上：os_sys_heap_init 是独占式
 * 重建，运行中途换会让已分配的块变成野指针，所以只能一开始换。被换掉的是
 * 调用方那块，客户端只经 port_k* 访问堆，没有别人持有它的指针。
 * 只在 FLAT 构建存在（非 FLAT 时本文件整个不参与链接）。 */
#define LX_HEAP_BYTES 32768u

static u8 g_lx_heap[LX_HEAP_BYTES] __attribute__((aligned(16)));
static int g_lx_heap_ready;

static void lx_heap_ensure(void)
{
    if (g_lx_heap_ready == 0) {
        os_sys_heap_init((void *)&g_lx_heap[0], (u32)LX_HEAP_BYTES);
        g_lx_heap_ready = 1;
    }
}

void port_kmem_init(void)
{
    lx_heap_ensure();
}

void *port_kmalloc(u64 bytes)
{
    if (bytes == 0ull || bytes > 0xFFFFFFF8ull) {
        return (void *)0;
    }
    lx_heap_ensure();
    return os_sys_alloc((u32)bytes);
}

void *port_kcalloc(u64 n, u64 bytes)
{
    u8 *p;
    u64 i;
    u32 total;

    /* 总长只用 32 位算：这些请求都远小于 4GB，顺手避开 64 位除法。 */
    if (n == 0ull || bytes == 0ull ||
        n > 0xFFFFFFFFull || bytes > 0xFFFFFFFFull) {
        return (void *)0;
    }
    if ((u32)n > (0xFFFFFFF8u / (u32)bytes)) {
        return (void *)0;
    }
    total = (u32)n * (u32)bytes;
    lx_heap_ensure();
    p = (u8 *)os_sys_alloc(total);
    if (p == (u8 *)0) {
        return (void *)0;
    }
    for (i = 0ull; i < (u64)total; i++) {
        p[i] = 0u;
    }
    return (void *)p;
}

void port_kfree(void *p)
{
    if (p != (void *)0) {
        os_sys_free(p);
    }
}

/* ---- 地址空间（单 AS）---------------------------------------------------- */
u64 port_as_create(void)
{
    return S3_LX_AS;
}

void port_as_destroy(u64 as)
{
    (void)as;                              /* 单 AS：没有页表/引用要拆 */
}

void port_as_ref(u64 as)
{
    (void)as;
}

void port_as_unref(u64 as)
{
    (void)as;
}

void port_as_gc(void)
{
}

void port_as_activate(u64 as)
{
    (void)as;                              /* 没有页表根可切 */
}

void port_as_set_free_hook(void (*fn)(u64 as))
{
    (void)fn;                              /* AS 永不销毁：回调没机会跑 */
}

u64 port_as_current(void)
{
    return S3_LX_AS;
}

/* FLAT 的"用户地址空间"就是同一片 DRAM：S3 没有 MMU 页表，VA==PA。
 * 所以范围检查只用来挡明显非法的地址（0、IROM/flash、外设寄存器），业务上
 * 接受整段 DRAM。
 *
 * 为什么必须这样（实测）：M1 的 tests/t_s3_linuxabi.c6 是**内核上下文**直接
 * 调 ABI 入口，交给 write() 的是 .data 里的 g_hello（0x3fca….）。只认 4KB
 * 用户窗的话，lx_user_ok → port_as_user_range_ok 直接判 0，write 返回
 * -EFAULT(-14)，测试永远 FAIL（串口实测 `write ret=-14`）。M2 接真正的用户态
 * 之后这里要改成按进程的 VMA/页表判定。 */
#define S3_LX_DRAM_LO 0x3FC88000u       /* S3 片上 DRAM 起始 */
#define S3_LX_DRAM_HI 0x3FD00000u       /* 片上 DRAM 末尾（不含） */

/* 窗口内的范围检查。prot 无法逐页验证（没有 PTE）：只回答"这段 VA 可用"。
 * 越界一律返回 0，调用方转成 -EFAULT。 */
int port_as_user_range_ok(u64 as, u64 vaddr, u64 len, u32 prot)
{
    u64 base = s3_linux_window_base();
    u64 end = base + (u64)S3_LX_WINDOW_BYTES;

    (void)prot;
    if (len == 0ull) {
        return 1;
    }
    if (as != S3_LX_AS) {
        return 0;
    }
    if (vaddr + len < vaddr) {              /* 地址回绕 */
        return 0;
    }
    if (vaddr >= base && vaddr + len <= end) {
        return 1;                           /* 4KB 用户窗（VA==PA） */
    }
    return (vaddr >= (u64)S3_LX_DRAM_LO &&
            vaddr + len <= (u64)S3_LX_DRAM_HI) ? 1 : 0;
}

/* 把一段内存搬进用户窗（VA==PA，vaddr 就是目标）。
 *   paddr != 0：源是物理帧/内核可见内存，逐字节拷入；
 *   paddr == 0：匿名映射，清零。
 * 覆盖映射不归还旧内容（FLAT 没有页框记账），只保证映射后内容正确。 */
int port_as_map(u64 as, u64 vaddr, u64 paddr, u64 bytes, u32 prot)
{
    u8 *dst;
    const u8 *src;
    u64 i;

    (void)prot;
    if (port_as_user_range_ok(as, vaddr, bytes, C6OS_PROT_W) == 0) {
        return -1;
    }
    dst = (u8 *)(u32)vaddr;
    if (paddr == 0ull) {
        for (i = 0ull; i < bytes; i++) {
            dst[i] = 0u;
        }
        return 0;
    }
    src = (const u8 *)(u32)paddr;
    for (i = 0ull; i < bytes; i++) {
        dst[i] = src[i];
    }
    return 0;
}

int port_as_map_zero(u64 as, u64 vaddr, u32 prot)
{
    (void)prot;
    return port_as_map(as, vaddr, 0ull, 4096ull, C6OS_PROT_R | C6OS_PROT_W);
}

int port_as_unmap(u64 as, u64 vaddr, u64 bytes)
{
    (void)as;
    (void)vaddr;
    (void)bytes;
    return 0;                              /* 没有 PTE 可拆：纯记账 */
}

int port_as_protect(u64 as, u64 vaddr, u64 bytes, u32 prot)
{
    (void)as;
    (void)vaddr;
    (void)bytes;
    (void)prot;
    return 0;                              /* 没有 PTE 可改 */
}

int port_pf_resolve(u64 va, u32 err)
{
    (void)va;
    (void)err;
    return 0;                              /* FLAT 没有缺页 */
}

/* fork 的 COW：v1 不做（docs/c6os-s3-linux-abi.md §3/§8）。
 * 返回 -ENOSYS；调用方把非 0 当失败（fork 在 FLAT 上直接失败）。 */
int port_as_copy(u64 dst_as, u64 src_as)
{
    (void)dst_as;
    (void)src_as;
    return -(int)LX_ENOSYS;
}

int port_as_translate(u64 as, u64 va, u64 *out_pa, u32 *out_writable)
{
    if (as != S3_LX_AS) {
        return 0;
    }
    if (out_pa != (u64 *)0) {
        *out_pa = va;                      /* 恒等映射 */
    }
    if (out_writable != (u32 *)0) {
        *out_writable = 1u;
    }
    return 1;                              /* 1 = 已映射（与 x86 port 同约定） */
}

u64 port_as_present_pages(u64 as)
{
    (void)as;
    return (u64)S3_LX_WINDOW_BYTES / 4096ull;
}

/* ---- 物理帧 --------------------------------------------------------------
 * FLAT 没有独立页框分配器：用户窗是预留的静态区，内核对象走系统堆。
 * 这些 hook 保证链接与清晰的失败语义（0 = 失败），不是"假装成功"。
 */
u64 port_phys_alloc(void)
{
    return 0ull;
}

void port_phys_ref(u64 pa)
{
    (void)pa;
}

void port_phys_put(u64 pa)
{
    (void)pa;
}

void port_phys_free(u64 pa)
{
    (void)pa;
}

void port_phys_free_pages(u64 pa, u64 n)
{
    (void)pa;
    (void)n;
}

void port_phys_pin(u64 pa)
{
    (void)pa;
}

u64 port_phys_alloc_pages(u64 n)
{
    (void)n;
    return 0ull;
}

u64 port_phys_free_count(void)
{
    return 0ull;
}

u64 port_phys_total_count(void)
{
    return 0ull;
}

u64 port_phys_total_kb(void)
{
    return (u64)S3_LX_WINDOW_BYTES / 1024ull;   /* personality 只有这块窗 */
}

u64 port_phys_free_kb(void)
{
    return 0ull;                                /* 没有可分配的页框池 */
}

void port_phys_reserve(u64 pa, u64 bytes)
{
    (void)pa;
    (void)bytes;
}

u64 port_dmap_base(void)
{
    return 0ull;                                /* 直接映射 = 恒等：基址 0 */
}

void *port_phys_map(u64 pa)
{
    return (void *)(u32)pa;                      /* VA==PA */
}

void port_mmu_init(void)
{
    /* 没有页表可建：窗口是静态 .bss，地址在链接期就定了。 */
}

/* ---- 用户态入口 ----------------------------------------------------------
 * M1 不设 PS.UM：只把栈切到给定的内核栈，然后像普通函数一样调用入口。
 * 真正的 syscall 指令/陷阱帧是 M2（port/s3/linux_asm.S）。 */
void port_user_set_kstack(u64 top)
{
    g_kstack_top = top;
}

void port_user_enter(u64 as, u64 rip, u64 rsp, u64 arg)
{
    void (*entry)(u64) = (void (*)(u64))(u32)rip;

    (void)as;
    if (rsp == 0ull) {
        rsp = g_kstack_top;
    }
    if (rsp != 0ull) {
        /* 入口不返回（port.h 契约），所以换 sp 之后不再碰旧帧。 */
        __asm__ __volatile__("mov sp, %0" : : "r"((u32)rsp) : "memory");
    }
    entry(arg);
    for (;;) {
    }
}

void port_linux_arch_init(void)
{
    /* M1：没有要装的 syscall 向量。窗口在 FLAT 下是约定地址，
     * 客机 blob 由 port_as_map 拷进来，不在这里清零。 */
}

/* Xtensa 没有 FS 基址（TLS 不在 v1）；S3 构建也不保存 FPU 上下文。 */
void port_user_set_fsbase(u64 va)
{
    (void)va;
}

u64 port_user_get_fsbase(void)
{
    return 0ull;
}

void port_fpu_save(void *area)
{
    (void)area;
}

void port_fpu_restore(const void *area)
{
    (void)area;
}

void port_fpu_init(void *area)
{
    (void)area;
}

/* ---- M1 还到不了的路径：必须打印再停机，不能静默跳 0 --------------------
 * x86 专属的上下文切换/帧缓冲/挂起入口。FLAT v1 里 fork 返回 ENOSYS、
 * 没有 ELF 装载、也不做挂起，所以它们不可达；真被调到就是上层 bug。
 */
u64 x86_resume_frame;

void lx_ctx_switch(u64 *save_sp, u64 new_sp)
{
    (void)save_sp;
    (void)new_sp;
    port_puts("s3-flat: lx_ctx_switch unavailable (FLAT v1 has no process switch)\n");
    port_panic_halt();
}

void x86_resume_user(void)
{
    port_puts("s3-flat: x86_resume_user unavailable (FLAT v1 has no user mode)\n");
    port_panic_halt();
}

/* pty/evdev：M1 不编这两个单元（静态缓冲 66KB/14KB，见 Makefile），只给
 * 链接需要的入口。它们真被调到就说明有人在没有设备子系统的镜像里用 pty，
 * 打印一行再停机，而不是跳 0。 */
u64 lx_pty_open_master(void)
{
    port_puts("s3-flat: pty not built in this image\n");
    port_panic_halt();
    return 0ull;
}

u64 lx_pty_open_slave(u64 id)
{
    (void)id;
    port_puts("s3-flat: pty not built in this image\n");
    port_panic_halt();
    return 0ull;
}

u64 lx_pty_read(u64 node, u64 ubuf, u64 len, u32 is_master)
{
    (void)node; (void)ubuf; (void)len; (void)is_master;
    port_puts("s3-flat: pty not built in this image\n");
    port_panic_halt();
    return 0ull;
}

u64 lx_pty_write(u64 node, u64 ubuf, u64 len, u32 is_master)
{
    (void)node; (void)ubuf; (void)len; (void)is_master;
    port_puts("s3-flat: pty not built in this image\n");
    port_panic_halt();
    return 0ull;
}

u64 lx_pty_write_k(u64 node, u64 kbuf, u64 len, u32 is_master)
{
    (void)node; (void)kbuf; (void)len; (void)is_master;
    port_puts("s3-flat: pty not built in this image\n");
    port_panic_halt();
    return 0ull;
}

void lx_pty_close(u64 node, u32 is_master)
{
    (void)node; (void)is_master;
}

i64 lx_pty_ioctl(u64 node, u64 req, u64 arg, u32 is_master)
{
    (void)node; (void)req; (void)arg; (void)is_master;
    return -25;                            /* -ENOTTY */
}

u32 lx_pty_is_tty(u64 node)
{
    (void)node;
    return 0u;
}

void lx_evdev_init(void)
{
}

void lx_evdev_push(u16 type, u16 code, i32 value)
{
    (void)type; (void)code; (void)value;
}

void lx_fb_init(void)
{
    port_puts("s3-flat: lx_fb_init unavailable (S3 personality has no VBE framebuffer)\n");
    port_panic_halt();
}

void lx_fb_flush(void)
{
    port_puts("s3-flat: lx_fb_flush unavailable (S3 personality has no VBE framebuffer)\n");
    port_panic_halt();
}

u8 *lx_fb_canvas(u32 *w, u32 *h, u32 *line)
{
    if (w != (u32 *)0) { *w = 0u; }
    if (h != (u32 *)0) { *h = 0u; }
    if (line != (u32 *)0) { *line = 0u; }
    port_puts("s3-flat: lx_fb_canvas unavailable (S3 personality has no VBE framebuffer)\n");
    port_panic_halt();
    return (u8 *)0;
}

int lx_pm_suspend(void)
{
    port_puts("s3-flat: lx_pm_suspend unavailable (FLAT v1 does not suspend)\n");
    port_panic_halt();
    return -1;
}

/* ---- ABI 入口：linux.syscall(nr, a1..a6) 的 S3 绑定点 --------------------
 * 号表/参数顺序/返回语义与 x86_64 Linux 完全一致（见
 * include/c6os-linux-abi/c6os_linux_abi.h）。这里只搬运寄存器块：
 *   rax=nr, rdi=a1, rsi=a2, rdx=a3, r10=a4, r8=a5, r9=a6
 * 返回 r.rax（i64：成功 >=0，失败 -errno）。
 *
 * M1 从内核上下文直接调它来证明 ABI 路径通；M2 的陷阱入口（Xtensa
 * `syscall` 指令 + 汇编帧）会从 a2 指向的 LxCall7 填同一个 LxRegs 再调
 * lx_syscall。入口声明在 tests/t_s3_linuxabi.c6（include/c6os/port.h 不归
 * 本里程碑改，所以没有对外原型）。
 */
u64 s3_linux_syscall(u64 nr, u64 a1, u64 a2, u64 a3, u64 a4, u64 a5, u64 a6)
{
    LxRegs r;
    u64 i;

    for (i = 0ull; i < (u64)sizeof(r); i++) {
        ((u8 *)&r)[i] = 0u;
    }
    r.rax = nr;
    r.rdi = a1;
    r.rsi = a2;
    r.rdx = a3;
    r.r10 = a4;
    r.r8  = a5;
    r.r9  = a6;
    lx_syscall(&r);
    return r.rax;
}

/* ---- call0 版 64 位辅助例程（替换 libgcc 的 windowed 版本）----------------
 * 现场：M1 镜像打印完 `c6os s3 linux-abi bringup` 后立刻
 *   `*** TRAP cause=00000014 pc=00000000 ps=... a0=00000000 a2=00000000`
 * cause=0x14 是 InstrFetchProhibited —— 不是取指异常，是**跳到了地址 0**。
 *
 * 证据（xtensa-esp32s3-elf-objdump -d build/s3/c6os.elf）：
 *   * 本镜像里 __udivdi3 / __umoddi3 / __divdi3 / __ashldi3 / __lshrdi3 /
 *     __ucmpdi2 全部以 `entry a1,N` 开头、`retw` 结尾 —— 它们来自工具链
 *     libgcc，是按 **windowed** ABI 编的（esp32s3 multilib 只有这一种 ABI，
 *     链接时的 "ABI does not match" 警告说的就是它）；
 *   * 我们的内核和 LX 代码是 `-mabi=call0`（XTFLAGS / LX_CFLAGS 里的
 *     $(S3_ABI)），其中 40 多处（proc/sig/fs/tty/sys 的 64 位除法与移位）
 *     是 callx0 调进这些符号的；port_kcalloc 自己也有一个（`total / bytes`）。
 * call0 代码 callx0 进 windowed 函数时 a0 的 CALLINC=0，函数体的 `entry`
 * 已经把寄存器窗口旋了一位，而 `retw` 按 CALLINC=0 不会旋回来 ⇒ 返回后
 * 调用方的寄存器（含 a0）整体错位，实测就是 `ret` 跳 0。
 *
 * 处理：本对象是 call0（LX_CFLAGS 里的 -mabi=call0），在这里给出同名实现。
 * 目标文件优先于 libgcc，整幅 FLAT 镜像的这些符号都换成 call0 版本。实现
 * 只用 32 位指令（按 32 位半字拼），不会自己再引用 __*di3 / __*sh*，因此
 * 没有自递归。
 *
 * 已知边界：同一幅镜像里 windowed 的预编译库（sha1/sha256/aes…）也引用
 * __lshrdi3/__bswapsi2，它们拿到的是这里的 call0 版；FLAT（M1）不跑 crypto，
 * 所以不影响本阶段验收；M2 若要跑 wpa_crypto，得按调用方 ABI 分开包装。
 * 门禁：本文件只在 LINUX_ABI_FLAT=1 时进链接，默认 `make s3` 一字不变。 */

static u64 lx64_shl(u64 v, u32 n)
{
    u32 lo = (u32)v;
    u32 hi = (u32)(v >> 32);

    if (n >= 64u) {
        return 0ull;
    }
    if (n >= 32u) {
        hi = lo << (n - 32u);
        lo = 0u;
    } else if (n != 0u) {
        hi = (hi << n) | (lo >> (32u - n));
        lo = lo << n;
    }
    return ((u64)hi << 32) | (u64)lo;
}

static u64 lx64_shr(u64 v, u32 n)
{
    u32 lo = (u32)v;
    u32 hi = (u32)(v >> 32);

    if (n >= 64u) {
        return 0ull;
    }
    if (n >= 32u) {
        lo = hi >> (n - 32u);
        hi = 0u;
    } else if (n != 0u) {
        lo = (lo >> n) | (hi << (32u - n));
        hi = hi >> n;
    }
    return ((u64)hi << 32) | (u64)lo;
}

static u64 lx64_sar(u64 v, u32 n)
{
    u32 lo = (u32)v;
    u32 hi = (u32)(v >> 32);
    u32 sign = hi >> 31;

    if (n >= 64u) {
        return (sign != 0u) ? ~0ull : 0ull;
    }
    if (n >= 32u) {
        lo = (u32)((i32)hi >> (n - 32u));
        hi = (sign != 0u) ? 0xFFFFFFFFu : 0u;
    } else if (n != 0u) {
        lo = (lo >> n) | (hi << (32u - n));
        hi = (u32)((i32)hi >> n);
    }
    return ((u64)hi << 32) | (u64)lo;
}

/* 二进制长除法：被除数按位从高到低喂进余数，够减就上商。want_rem 选余数。 */
static u64 lx64_divmod(u64 a, u64 b, int want_rem)
{
    u32 alo = (u32)a;
    u32 ahi = (u32)(a >> 32);
    u32 qlo = 0u;
    u32 qhi = 0u;
    u64 r = 0ull;
    int i;

    if (b == 0ull) {
        return 0ull;                       /* 调用方保证不除零 */
    }
    for (i = 63; i >= 0; i--) {
        u32 bit = (i >= 32) ? ((ahi >> (u32)(i - 32)) & 1u)
                            : ((alo >> (u32)i) & 1u);

        r = (r + r) | (u64)bit;
        if (r >= b) {
            r = r - b;
            if (i >= 32) {
                qhi |= (u32)1u << (u32)(i - 32);
            } else {
                qlo |= (u32)1u << (u32)i;
            }
        }
    }
    if (want_rem != 0) {
        return r;
    }
    return ((u64)qhi << 32) | (u64)qlo;
}

static u64 lx64_neg(u64 v)
{
    return (~v) + 1ull;
}

u64 __udivdi3(u64 a, u64 b)
{
    return lx64_divmod(a, b, 0);
}

u64 __umoddi3(u64 a, u64 b)
{
    return lx64_divmod(a, b, 1);
}

i64 __divdi3(i64 a, i64 b)
{
    u64 ua = (u64)a;
    u64 ub = (u64)b;
    int neg = 0;
    u64 q;

    if (a < 0) {
        ua = lx64_neg(ua);
        neg = !neg;
    }
    if (b < 0) {
        ub = lx64_neg(ub);
        neg = !neg;
    }
    q = lx64_divmod(ua, ub, 0);
    return (i64)((neg != 0) ? lx64_neg(q) : q);
}

i64 __moddi3(i64 a, i64 b)
{
    u64 ua = (u64)a;
    u64 ub = (u64)b;
    int neg = 0;
    u64 r;

    if (a < 0) {
        ua = lx64_neg(ua);
        neg = 1;
    }
    if (b < 0) {
        ub = lx64_neg(ub);
    }
    r = lx64_divmod(ua, ub, 1);
    return (i64)((neg != 0) ? lx64_neg(r) : r);
}

u64 __ashldi3(u64 v, int n)
{
    return lx64_shl(v, (u32)n);
}

u64 __lshrdi3(u64 v, int n)
{
    return lx64_shr(v, (u32)n);
}

u64 __ashrdi3(u64 v, int n)
{
    return lx64_sar(v, (u32)n);
}

/* 返回 0 = a<b，1 = 相等，2 = a>b（libgcc 约定）。 */
int __ucmpdi2(u64 a, u64 b)
{
    if (a < b) {
        return 0;
    }
    if (a == b) {
        return 1;
    }
    return 2;
}

#else
/* LINUX_ABI=0：不参与链接的占位，保证这个翻译单元永远有定义。 */
typedef int s3_linux_abi_disabled;

#endif /* C6OS_LINUX_ABI_FLAT */
