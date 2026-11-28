/* G2：/dev/fb0 —— 内存扫描缓冲（docs/linux-abi-gui-chrome.md §3.2）。
 *
 * 本里程碑不做 VBE/i8042 真硬件（那是 G2b），先把 ABI 与 mmap 语义钉死：
 *   - 扫描缓冲是 PMM 分配的**物理连续页**（1280x800 XRGB8888 = 4,096,000 B
 *     = 正好 1000 页）；驱动长期持有每页的 1 份引用；
 *   - 用户 mmap 时逐页 port_phys_ref，munmap/进程退出由 port_as_unmap 的
 *     port_phys_put 抵消，所以用户映射消失后扫描缓冲仍在（不会把 fb 还进 PMM）；
 *   - 这里**不能**用 C6OS_PROT_DEV/PTE_DEV：那是给 x86 VBE 的 MMIO 用的；
 *     DRAM 帧缓冲是普通 PMM 页，必须走引用计数。
 *
 * struct 布局按 x86-64 Linux（fb_var_screeninfo 160 B / fb_fix_screeninfo 80 B），
 * 下面有编译期断言，改动字段时构建会先炸而不是让用户态读错。 */
#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_vma.h"
#include "c6os/linux_dev.h"
#include "c6os/display.h"
#include "c6os/panel.h"

#define FB_W        1280u
#define FB_H        800u
#define FB_BPP      32u
#define FB_LINE     (FB_W * 4u)
#define FB_SIZE     (FB_LINE * FB_H)       /* 4,096,000 = 1000 * 4096 */
#define FB_PAGES    (FB_SIZE / 4096u)

#define FBIOGET_VSCREENINFO 0x4600u
#define FBIOPUT_VSCREENINFO 0x4601u
#define FBIOGET_FSCREENINFO 0x4602u
#define FBIOBLANK           0x4611u
#define C6FBIOFLUSH         0x40104610u    /* _IOW('F', 0x10, struct c6_fb_rect) */

#define FB_VISUAL_TRUECOLOR 2u

typedef struct {
    u32 offset;
    u32 length;
    u32 msb_right;
} FbBitfield;

typedef struct {                           /* 160 B */
    u32 xres;
    u32 yres;
    u32 xres_virtual;
    u32 yres_virtual;
    u32 xoffset;
    u32 yoffset;
    u32 bits_per_pixel;
    u32 grayscale;
    FbBitfield red;
    FbBitfield green;
    FbBitfield blue;
    FbBitfield transp;
    u32 nonstd;
    u32 activate;
    u32 height;
    u32 width;
    u32 accel_flags;
    u32 pixclock;
    u32 left_margin;
    u32 right_margin;
    u32 upper_margin;
    u32 lower_margin;
    u32 hsync_len;
    u32 vsync_len;
    u32 sync;
    u32 vmode;
    u32 rotate;
    u32 colorspace;
    u32 reserved[4];
} FbVarScreeninfo;

typedef struct {                           /* 80 B */
    char id[16];
    u64 smem_start;
    u32 smem_len;
    u32 type;
    u32 type_aux;
    u32 visual;
    u16 xpanstep;
    u16 ypanstep;
    u16 ywrapstep;
    u32 line_length;
    u64 mmio_start;
    u32 mmio_len;
    u32 accel;
    u32 capabilities;
    u16 reserved[2];
} FbFixScreeninfo;

typedef struct {
    u32 x;
    u32 y;
    u32 w;
    u32 h;
} FbRect;

_Static_assert(sizeof(FbVarScreeninfo) == 160, "fb_var_screeninfo ABI");
_Static_assert(sizeof(FbFixScreeninfo) == 80, "fb_fix_screeninfo ABI");
_Static_assert(sizeof(FbRect) == 16, "c6_fb_rect ABI");
_Static_assert(FB_SIZE == FB_PAGES * 4096u, "fb size must be whole pages");

typedef struct {
    FbVarScreeninfo var;
    FbFixScreeninfo fix;
    u64 pa;
    u64 size;
    u8 *kmap;                  /* 直接映射窗口里的内核视图 */
    u32 is_dev;                /* 1 = MMIO LFB（PTE_DEV），0 = RAM 扫描缓冲 */
    u32 line;                  /* bytes per scanline */
} LxFb;

/* boot16 VBE 面板（真实屏幕）。fb0 始终是 1280x800 的 RAM 扫描缓冲；
 * C6FBIOFLUSH 把脏矩形缩放到这块 LFB 上。 */
typedef struct {
    u64 pa;
    u32 w;
    u32 h;
    u32 line;
    u32 bpp;
    u8 *kmap;
} LxPanel;

static LxFb g_fb;
static LxPanel g_panel;

static void bytes_zero_(u8 *p, u64 n)
{
    u64 i;

    for (i = 0ull; i < n; i++) {
        p[i] = 0u;
    }
}

static void id_copy_(char *id, const char *s)
{
    u32 i = 0u;

    while (i < 15u && s[i] != '\0') {
        id[i] = s[i];
        i++;
    }
    id[i] = '\0';
}

static i64 fb_read_(struct LxOsFile *f, void *buf, u64 n)
{
    (void)f;
    (void)buf;
    (void)n;
    return -(i64)LX_EINVAL;                 /* 帧缓冲没有 read(2) 语义 */
}

static i64 fb_write_(struct LxOsFile *f, const void *buf, u64 n)
{
    (void)f;
    (void)buf;
    (void)n;
    return -(i64)LX_EINVAL;                 /* 像素走 mmap；写路径留给 G3 */
}

static u16 fb_poll_(struct LxOsFile *f, u16 events)
{
    (void)f;
    (void)events;
    return (u16)LX_POLLOUT;                 /* 帧缓冲永远可写 */
}

/* 把整块扫描缓冲缩放到 VBE 面板（C6FBIOFLUSH 与 G7 的 page-flip 共用）。 */
static void fb_blit_panel_(LxFb *fb)
{
    u32 dy;
    u32 dx;

#if defined(__riscv) || defined(__xtensa__)
    /* G8：S3/MaixCam 这类裸机平台没有 VBE，画布交给 port/s3/display.c 的
     * RGB565 后端（os_display_to565 + s3_lcd_blit）。x86 上没有这个符号，
     * 走下面的 VBE 缩放 blit。 */
    if (fb != (LxFb *)0 && fb->kmap != (u8 *)0) {
        os_display_present((const u32 *)fb->kmap, fb->var.xres, fb->var.yres,
                           fb->line);
    }
    return;
#else
    if (fb == (LxFb *)0 || g_panel.pa == 0ull || g_panel.bpp != 32u ||
        g_panel.kmap == (u8 *)0) {
        return;
    }
#endif
    for (dy = 0u; dy < g_panel.h; dy++) {
        u32 sy = (u32)(((u64)dy * (u64)fb->var.yres) / (u64)g_panel.h);
        u32 *src = (u32 *)(fb->kmap + (u64)sy * (u64)fb->line);
        u8 *dst = g_panel.kmap + (u64)dy * (u64)g_panel.line;
        for (dx = 0u; dx < g_panel.w; dx++) {
            u32 sx = (u32)(((u64)dx * (u64)fb->var.xres) / (u64)g_panel.w);
            ((u32 *)dst)[dx] = src[sx];
        }
    }
}

static i64 fb_ioctl_(struct LxOsFile *f, u32 req, u64 arg)
{
    LxFb *fb = (f != (struct LxOsFile *)0) ? (LxFb *)f->fh : (LxFb *)0;

    if (fb == (LxFb *)0) {
        return -(i64)LX_ENODEV;
    }
    if (req == FBIOGET_VSCREENINFO) {
        if (lx_user_ok(arg, (u64)sizeof(FbVarScreeninfo), C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        *(FbVarScreeninfo *)arg = fb->var;
        return 0;
    }
    if (req == FBIOGET_FSCREENINFO) {
        if (lx_user_ok(arg, (u64)sizeof(FbFixScreeninfo), C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        *(FbFixScreeninfo *)arg = fb->fix;
        return 0;
    }
    if (req == FBIOPUT_VSCREENINFO) {
        FbVarScreeninfo nv;

        if (lx_user_ok(arg, (u64)sizeof(FbVarScreeninfo), C6OS_PROT_R) == 0) {
            return -(i64)LX_EFAULT;
        }
        nv = *(const FbVarScreeninfo *)arg;
        /* 只接受同分辨率/同 bpp；xoffset/yoffset 也必须还是 0（单一缓冲）。 */
        if (nv.xres != fb->var.xres || nv.yres != fb->var.yres ||
            nv.bits_per_pixel != fb->var.bits_per_pixel ||
            nv.xres_virtual < nv.xres || nv.yres_virtual < nv.yres ||
            nv.xres_virtual > fb->var.xres_virtual ||
            nv.yres_virtual > fb->var.yres_virtual ||
            nv.xoffset != 0u || nv.yoffset != 0u) {
            return -(i64)LX_EINVAL;
        }
        fb->var = nv;
        return 0;
    }
    if (req == FBIOBLANK) {
        /* FB_BLANK_UNBLANK/NORMAL/POWERDOWN 都接受：控制台/合成器会试这几个。 */
        return 0;
    }
    if (req == C6FBIOFLUSH) {
        FbRect r;

        if (lx_user_ok(arg, (u64)sizeof(FbRect), C6OS_PROT_R) == 0) {
            return -(i64)LX_EFAULT;
        }
        r = *(const FbRect *)arg;
        if (r.x >= fb->var.xres || r.y >= fb->var.yres ||
            r.w > fb->var.xres - r.x || r.h > fb->var.yres - r.y) {
            return -(i64)LX_EINVAL;
        }
        /* 有 VBE 面板就做一次 32bpp 缩放 blit；没有面板就是纯 RAM 帧缓冲，
         * flush 是合法的空操作（G2 测试在无显示环境下也走这条）。 */
        fb_blit_panel_(fb);
        return 0;
    }
    return -(i64)LX_ENOTTY;
}

static i64 fb_mmap_(struct LxOsFile *f, struct LxVma *vma)
{
    LxFb *fb = (f != (struct LxOsFile *)0) ? (LxFb *)f->fh : (LxFb *)0;
    u64 as;
    u64 len;
    u64 pages;
    u64 i;
    u64 j;

    if (fb == (LxFb *)0 || fb->pa == 0ull) {
        return -(i64)LX_ENODEV;
    }
    if (vma == (struct LxVma *)0 || vma->file_off != 0ull) {
        return -(i64)LX_EINVAL;
    }
    len = vma->end - vma->start;
    if (len == 0ull || (len & 4095ull) != 0ull || len > fb->size) {
        return -(i64)LX_EINVAL;
    }
    as = lx_as_get();
    if (as == 0ull) {
        return -(i64)LX_EINVAL;
    }
    pages = len >> 12;
    if (fb->is_dev != 0u) {
        /* MMIO LFB：PTE_DEV 页不参与 PMM 引用计数，unmap 也不 put。 */
        for (i = 0ull; i < pages; i++) {
            if (port_as_map(as, vma->start + (i << 12),
                            fb->pa + (i << 12), 4096ull,
                            vma->prot | C6OS_PROT_DEV) != 0) {
                for (j = 0ull; j < i; j++) {
                    (void)port_as_unmap(as, vma->start + (j << 12), 4096ull);
                }
                return -(i64)LX_ENOMEM;
            }
        }
        return 0;
    }
    /* 先给每页加一份"用户映射"引用：port_as_unmap/AS 销毁时的 put 正好抵消。
     * 驱动自己那一份引用在 lx_fb_init 里由 alloc_pages 建立，永不归还。 */
    for (i = 0ull; i < pages; i++) {
        port_phys_ref(fb->pa + (i << 12));
    }
    for (i = 0ull; i < pages; i++) {
        if (port_as_map(as, vma->start + (i << 12),
                        fb->pa + (i << 12), 4096ull,
                        vma->prot | C6OS_PROT_SHARED) != 0) {
            for (j = 0ull; j < i; j++) {
                (void)port_as_unmap(as, vma->start + (j << 12), 4096ull);
            }
            for (j = i; j < pages; j++) {
                port_phys_put(fb->pa + (j << 12));
            }
            return -(i64)LX_ENOMEM;
        }
    }
    return 0;
}

static const OsFileOps g_fb_ops = {
    fb_read_,
    fb_write_,
    fb_poll_,
    fb_ioctl_,
    fb_mmap_,
    (void (*)(struct LxOsFile *))0,
};

static void vbe_bringup_(void)
{
    u16 id;

    __asm__ __volatile__("outw %0, %1" : : "a"((u16)0u), "Nd"((u16)0x1CEu));
    __asm__ __volatile__("inw %1, %0" : "=a"(id) : "Nd"((u16)0x1CFu));
    if (id < 0xB0C0u || id > 0xB0C5u) return;
#define VBE_SET(I, V) do { \
        u16 __i = (u16)(I); u16 __v = (u16)(V); \
        __asm__ __volatile__("outw %0, %1" : : "a"(__i), "Nd"((u16)0x1CEu)); \
        __asm__ __volatile__("outw %0, %1" : : "a"(__v), "Nd"((u16)0x1CFu)); \
    } while (0)
    VBE_SET(1u, 800u); VBE_SET(2u, 600u); VBE_SET(3u, 32u);
    VBE_SET(6u, 800u); VBE_SET(7u, 600u); VBE_SET(4u, 0x41u);
    *(volatile u32 *)0x7080u = 0x42463643u;
    *(volatile u32 *)0x7084u = 0xFD000000u;
    *(volatile u32 *)0x7088u = 800u;
    *(volatile u32 *)0x708Cu = 600u;
    *(volatile u32 *)0x7090u = 32u;
    *(volatile u32 *)0x7094u = 3200u;
}

void lx_fb_init(void)
{
    u64 pa;
    u32 i;

    if (g_fb.pa != 0ull) {
        return;                            /* 已初始化（幂等） */
    }
    vbe_bringup_();
    /* boot16.S 的 VBE 探测结果（0x7080）：magic 'C6FB' + PA/宽/高/bpp/行跨度。
     * 有真实 LFB 只用于 C6FBIOFLUSH 的屏幕 blit；fb0 的 ABI 尺寸保持
     * 1280x800（Chrome/Wayland 的稳定目标），不随 QEMU 显示模式变化。 */
    if (*(volatile u32 *)(u64)0x7080u == 0x42463643u) {
        u32 pw = *(volatile u32 *)(u64)0x7088u;
        u32 ph = *(volatile u32 *)(u64)0x708Cu;
        u32 pb = *(volatile u32 *)(u64)0x7090u;
        u32 pl = *(volatile u32 *)(u64)0x7094u;

        if ((*(volatile u32 *)(u64)0x7084u) != 0u && pw >= 640u && ph >= 480u &&
            pb == 32u && pl >= pw * 4u) {
            g_panel.pa = (u64)*(volatile u32 *)(u64)0x7084u;
            g_panel.w = pw;
            g_panel.h = ph;
            g_panel.bpp = pb;
            g_panel.line = pl;
            g_panel.kmap = (u8 *)port_phys_map(g_panel.pa);
            port_puts("fb: VBE panel ");
            port_putc((int)('0' + (int)(pw / 100u)));
            port_putc((int)('0' + (int)((pw / 10u) % 10u)));
            port_putc((int)('0' + (int)(pw % 10u)));
            port_puts("x");
            port_putc((int)('0' + (int)(ph / 100u)));
            port_putc((int)('0' + (int)((ph / 10u) % 10u)));
            port_putc((int)('0' + (int)(ph % 10u)));
            port_puts("（C6FBIOFLUSH 缩放输出）\n");
        }
    }

    pa = port_phys_alloc_pages((u64)FB_PAGES);
    if (pa == 0ull) {
        port_puts("fb: FAIL 扫描缓冲分配失败（需要 4MB 连续物理页）\n");
        return;                            /* 不注册 → /dev/fb0 open 返回 ENOENT */
    }
    g_fb.pa = pa;
    g_fb.size = (u64)FB_SIZE;
    g_fb.kmap = (u8 *)port_phys_map(pa);
    g_fb.is_dev = 0u;
    g_fb.line = FB_LINE;
    /* 分配器不清零：第一次映射不能把上一个进程的残留当像素暴露给用户。 */
    bytes_zero_(g_fb.kmap, (u64)FB_SIZE);

    bytes_zero_((u8 *)&g_fb.var, (u64)sizeof(g_fb.var));
    g_fb.var.xres = FB_W;
    g_fb.var.yres = FB_H;
    g_fb.var.xres_virtual = FB_W;
    g_fb.var.yres_virtual = FB_H;
    g_fb.var.bits_per_pixel = FB_BPP;
    g_fb.var.grayscale = 0u;
    g_fb.var.red.offset = 16u;
    g_fb.var.red.length = 8u;
    g_fb.var.green.offset = 8u;
    g_fb.var.green.length = 8u;
    g_fb.var.blue.offset = 0u;
    g_fb.var.blue.length = 8u;
    g_fb.var.transp.offset = 24u;
    g_fb.var.transp.length = 8u;
    g_fb.var.activate = 0u;                 /* FB_ACTIVATE_NOW */
    g_fb.var.width = FB_W;
    g_fb.var.height = FB_H;
    g_fb.var.vmode = 0u;                    /* FB_VMODE_NONINTERLACED */
    g_fb.var.colorspace = 0u;

    bytes_zero_((u8 *)&g_fb.fix, (u64)sizeof(g_fb.fix));
    id_copy_(g_fb.fix.id, "c6os-fb0");
    g_fb.fix.smem_start = pa;
    g_fb.fix.smem_len = (u32)FB_SIZE;
    g_fb.fix.type = 0u;                     /* FB_TYPE_PACKED_PIXELS */
    g_fb.fix.type_aux = 0u;
    g_fb.fix.visual = FB_VISUAL_TRUECOLOR;
    g_fb.fix.xpanstep = 0u;
    g_fb.fix.ypanstep = 0u;
    g_fb.fix.ywrapstep = 0u;
    g_fb.fix.line_length = FB_LINE;
    g_fb.fix.mmio_start = 0ull;
    g_fb.fix.mmio_len = 0u;
    g_fb.fix.accel = 0u;                    /* FB_ACCEL_NONE */
    g_fb.fix.capabilities = 0u;

    for (i = 0u; i < 4u; i++) {
        g_fb.var.reserved[i] = 0u;
    }
    (void)lx_dev_register("dev/fb0", &g_fb_ops, (void *)&g_fb);
    port_puts("fb: /dev/fb0 1280x800 XRGB8888（4MB 物理连续扫描缓冲）\n");
}

/* G7（DRM/KMS 后端）用：拿 fb0 的画布，再把整屏推到面板。 */
u8 *lx_fb_canvas(u32 *w, u32 *h, u32 *line)
{
    if (g_fb.pa == 0ull) {
        return (u8 *)0;
    }
    if (w != (u32 *)0) {
        *w = g_fb.var.xres;
    }
    if (h != (u32 *)0) {
        *h = g_fb.var.yres;
    }
    if (line != (u32 *)0) {
        *line = g_fb.line;
    }
    return g_fb.kmap;
}

void lx_fb_flush(void)
{
    fb_blit_panel_(&g_fb);
}
