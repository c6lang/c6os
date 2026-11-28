/* G8：XRGB8888 → RGB565 缩放转换（纯逻辑，宿主单测覆盖）。
 * 与 linux/fb.c 里 VBE 的 32bpp 缩放 blit 用同一套最近邻采样规则：
 *   sx = dx * src_w / dst_w，sy = dy * src_h / dst_h
 * 这样 S3（RGB565 SPI 屏）和 x86（VBE 32bpp）看到的是同一幅画面的不同位深。 */
#include "c6os/display.h"

static u16 rgb565_(u32 px)
{
    u32 r = (px >> 16) & 0xffu;
    u32 g = (px >> 8) & 0xffu;
    u32 b = px & 0xffu;

    return (u16)(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3));
}

u32 os_display_to565(u16 *dst, u32 dst_w, u32 dst_h,
                     const u32 *src, u32 src_w, u32 src_h, u32 src_line)
{
    u32 dy;
    u32 dx;
    u32 n = 0u;

    if (dst == (u16 *)0 || src == (const u32 *)0 || dst_w == 0u ||
        dst_h == 0u || src_w == 0u || src_h == 0u) {
        return 0u;
    }
    for (dy = 0u; dy < dst_h; dy++) {
        u32 sy = (u32)(((u64)dy * (u64)src_h) / (u64)dst_h);
        const u32 *row = (const u32 *)((const u8 *)src + (u64)sy * (u64)src_line);

        for (dx = 0u; dx < dst_w; dx++) {
            u32 sx = (u32)(((u64)dx * (u64)src_w) / (u64)dst_w);

            dst[(u64)dy * (u64)dst_w + dx] = rgb565_(row[sx]);
            n++;
        }
    }
    return n;
}
