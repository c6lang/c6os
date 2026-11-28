/* G7：/dev/dri/card0 —— 最小 DRM/KMS 后端（docs/linux-abi-gui-chrome.md §5.3）。
 *
 * 目标不是跑 Chrome 的 ozone-drm（它要 GBM/EGL，超出本线），而是给**合成器**
 * 一个 page-flip 后端：dumb buffer 由 PMM 分配、用户态 mmap 进去画，SETCRTC /
 * PAGE_FLIP 时把这块缓冲缩放 blit 到 VBE 面板（复用 fb0 的 flush 路径）。
 *
 * 为了不把 DRM 的十几种 ioctl 结构体全搬进来，这里定义一个本内核专用的
 * 96 字节"通用参数块" C6DrmIoctl：p1..p4 放指针/句柄，v[0..7] 放标量。
 * 每个 ioctl 的字段含义在下面逐个注释；tests/g7drm.c 与它逐字节对齐。
 *
 * ioctl 号：_IOWR('d', nr, sizeof(C6DrmIoctl)) = 0xc060_64_nn。 */
#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_vma.h"
#include "c6os/linux_dev.h"

#define C6_DRM_NR_VERSION      0u
#define C6_DRM_NR_GETRESOURCES 1u
#define C6_DRM_NR_GETCONNECTOR 2u
#define C6_DRM_NR_GETENCODER   3u
#define C6_DRM_NR_CREATE_DUMB  4u
#define C6_DRM_NR_MAP_DUMB     5u
#define C6_DRM_NR_ADDFB2       6u
#define C6_DRM_NR_SETCRTC      7u
#define C6_DRM_NR_PAGE_FLIP    8u

typedef struct {
    u64 p1;
    u64 p2;
    u64 p3;
    u64 p4;
    u32 v[8];
    u64 r[4];                  /* 保留：把参数块凑到 96 B，和 ioctl 号里的 size 一致 */
} C6DrmIoctl;

typedef struct {
    u64 pa;                    /* 物理基址（驱动长期持有一份引用） */
    u64 size;                  /* 字节数（页对齐） */
    u32 w;
    u32 h;
    u32 pitch;
    u32 used;                  /* CREATE_DUMB 过 */
} C6Dumb;

static C6Dumb g_dumb;
static u32 g_fb_id;

static i64 drm_ioctl_(struct LxOsFile *f, u32 req, u64 arg)
{
    C6DrmIoctl a;
    u32 nr;

    (void)f;
    if ((req & 0xffff0000u) != 0xc0600000u) {
        return -(i64)LX_ENOTTY;
    }
    nr = req & 0xffu;
    if (lx_user_ok(arg, (u64)sizeof(a), C6OS_PROT_R | C6OS_PROT_W) == 0) {
        return -(i64)LX_EFAULT;
    }
    a = *(const C6DrmIoctl *)arg;

    switch (nr) {
    case C6_DRM_NR_VERSION:
        /* v[0..2] = major/minor/patch，p1 = 名字缓冲地址（<= 47 字节） */
        a.v[0] = 1u;
        a.v[1] = 0u;
        a.v[2] = 0u;
        a.v[3] = 4u;
        if (a.p1 != 0ull) {
            char *dst = (char *)a.p1;

            dst[0] = 'c';
            dst[1] = '6';
            dst[2] = 'd';
            dst[3] = 'r';
            dst[4] = 'm';
            dst[5] = '\0';
        }
        break;
    case C6_DRM_NR_GETRESOURCES:
        /* v[0]=fb 数，v[1]=crtc 数，v[2]=connector 数，v[3]=encoder 数 */
        a.v[0] = (g_dumb.used != 0u) ? 1u : 0u;
        a.v[1] = 1u;
        a.v[2] = 1u;
        a.v[3] = 0u;
        break;
    case C6_DRM_NR_GETCONNECTOR:
        /* v[0]=connector id，v[1]=encoder id，v[2]=已连接，v[3..4]=模式宽高 */
        a.v[0] = 1u;
        a.v[1] = 1u;
        a.v[2] = 1u;
        a.v[3] = 800u;
        a.v[4] = 600u;
        break;
    case C6_DRM_NR_GETENCODER:
        a.v[0] = 1u;                   /* 只有一个假编码器 */
        a.v[1] = 1u;
        break;
    case C6_DRM_NR_CREATE_DUMB: {
        /* v[0]=宽，v[1]=高，v[2]=bpp → p1=句柄，p2=行跨度，p3=大小 */
        u32 w = a.v[0];
        u32 h = a.v[1];
        u32 bpp = a.v[2];
        u64 pitch;
        u64 size;
        u64 pages;
        u64 pa;

        if (bpp != 32u || w == 0u || h == 0u || w > 4096u || h > 4096u) {
            return -(i64)LX_EINVAL;
        }
        if (g_dumb.used != 0u) {
            return -(i64)LX_EBUSY;     /* 本后端只支持一块 dumb buffer */
        }
        pitch = (u64)w * 4ull;
        size = pitch * (u64)h;
        pages = (size + 4095ull) >> 12;
        pa = port_phys_alloc_pages(pages);
        if (pa == 0ull) {
            return -(i64)LX_ENOMEM;
        }
        {
            u8 *kp = (u8 *)port_phys_map(pa);
            u64 k;

            for (k = 0ull; k < pages * 4096ull; k++) {
                kp[k] = 0u;
            }
        }
        g_dumb.pa = pa;
        g_dumb.size = pages << 12;
        g_dumb.w = w;
        g_dumb.h = h;
        g_dumb.pitch = (u32)pitch;
        g_dumb.used = 1u;
        a.p1 = 1ull;                   /* 句柄恒为 1 */
        a.p2 = pitch;
        a.p3 = size;
        break;
    }
    case C6_DRM_NR_MAP_DUMB:
        /* v[0]=句柄 → p1=mmap 偏移（这块缓冲恒为 0，驱动只支持一个句柄） */
        if (a.v[0] != 1u || g_dumb.used == 0u) {
            return -(i64)LX_EINVAL;
        }
        a.p1 = 0ull;
        break;
    case C6_DRM_NR_ADDFB2:
        /* v[0]=句柄 → v[1]=fb id */
        if (a.v[0] != 1u || g_dumb.used == 0u) {
            return -(i64)LX_EINVAL;
        }
        g_fb_id = 1u;
        a.v[1] = g_fb_id;
        break;
    case C6_DRM_NR_SETCRTC:
    case C6_DRM_NR_PAGE_FLIP: {
        /* v[0]=fb id → 把 dumb buffer 缩放 blit 到 fb0 画布并推到面板。
         * PAGE_FLIP 的 cookie 走 p1（同步实现，翻完立刻可见）。 */
        u8 *canvas;
        u32 cw = 0u;
        u32 ch = 0u;
        u32 cline = 0u;
        u32 dy;
        u32 dx;

        if (a.v[0] != g_fb_id || g_dumb.used == 0u) {
            return -(i64)LX_EINVAL;
        }
        canvas = lx_fb_canvas(&cw, &ch, &cline);
        if (canvas == (u8 *)0) {
            return -(i64)LX_EINVAL;
        }
        {
            const u8 *src = (const u8 *)port_phys_map(g_dumb.pa);
            u32 row;

            for (row = 0u; row < ch; row++) {
                u32 sy = (u32)(((u64)row * (u64)g_dumb.h) / (u64)ch);
                const u32 *sp = (const u32 *)(src + (u64)sy * (u64)g_dumb.pitch);
                u32 *dp = (u32 *)(canvas + (u64)row * (u64)cline);

                for (dx = 0u; dx < cw; dx++) {
                    u32 sx = (u32)(((u64)dx * (u64)g_dumb.w) / (u64)cw);

                    dp[dx] = sp[sx];
                }
            }
        }
        (void)dy;
        lx_fb_flush();
        if (nr == C6_DRM_NR_PAGE_FLIP) {
            a.p1 = 1ull;               /* cookie */
        } else {
            a.p2 = 1ull;               /* 成功标记 */
        }
        break;
    }
    default:
        return -(i64)LX_ENOTTY;
    }
    *(C6DrmIoctl *)arg = a;
    return 0;
}

static i64 drm_read_(struct LxOsFile *f, void *buf, u64 len)
{
    (void)f;
    (void)buf;
    (void)len;
    return -(i64)LX_EINVAL;            /* 像素走 mmap —— 和 /dev/fb0 一致 */
}

static i64 drm_write_(struct LxOsFile *f, const void *buf, u64 len)
{
    (void)f;
    (void)buf;
    (void)len;
    return -(i64)LX_EINVAL;
}

static u16 drm_poll_(struct LxOsFile *f, u16 events)
{
    (void)f;
    (void)events;
    return 0;
}

static i64 drm_mmap_(struct LxOsFile *f, struct LxVma *vma)
{
    u64 as;
    u64 len;
    u64 pages;
    u64 i;
    u64 j;

    (void)f;
    if (g_dumb.used == 0u) {
        return -(i64)LX_ENODEV;
    }
    if (vma == (struct LxVma *)0 || vma->file_off != 0ull) {
        return -(i64)LX_EINVAL;
    }
    len = vma->end - vma->start;
    if (len == 0ull || (len & 4095ull) != 0ull || len > g_dumb.size) {
        return -(i64)LX_EINVAL;
    }
    as = lx_as_get();
    if (as == 0ull) {
        return -(i64)LX_EINVAL;
    }
    pages = len >> 12;
    for (i = 0ull; i < pages; i++) {
        port_phys_ref(g_dumb.pa + (i << 12));
    }
    for (i = 0ull; i < pages; i++) {
        if (port_as_map(as, vma->start + (i << 12), g_dumb.pa + (i << 12),
                        4096ull, vma->prot | C6OS_PROT_SHARED) != 0) {
            for (j = 0ull; j < i; j++) {
                (void)port_as_unmap(as, vma->start + (j << 12), 4096ull);
            }
            for (j = i; j < pages; j++) {
                port_phys_put(g_dumb.pa + (j << 12));
            }
            return -(i64)LX_ENOMEM;
        }
    }
    return 0;
}

static const OsFileOps g_drm_ops = {
    drm_read_,
    drm_write_,
    drm_poll_,
    drm_ioctl_,
    drm_mmap_,
    (void (*)(struct LxOsFile *))0,
};

void lx_drm_init(void)
{
    if (lx_dev_register("dev/dri/card0", &g_drm_ops, (void *)0) ==
        (LxDev *)0) {
        port_puts("drm: /dev/dri/card0 注册失败\n");
        return;
    }
    port_puts("drm: /dev/dri/card0（G7 dumb buffer + page flip）\n");
}
