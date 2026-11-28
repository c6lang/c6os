#ifndef C6OS_DISPLAY_H
#define C6OS_DISPLAY_H

#include "c6os/types.h"

/* G8：平台显示后端（docs/linux-abi-gui-chrome.md §3.6/§5.x）。
 *
 * 分两层：
 *   - os_display_to565()：纯逻辑，XRGB8888 → RGB565 的最近邻缩放。宿主单测
 *     （tests/host/t_display565.c）能直接跑，不依赖任何硬件；
 *   - os_display_present()：平台相关，S3 由 port/s3/display.c 实现（转 565
 *     后调 s3_lcd_blit 推 SPI 屏）；x86 的 VBE 路径留在 linux/fb.c 里。
 *
 * 返回值统一是"写出的像素数"，0 表示参数非法（调用方当空操作）。 */
u32 os_display_to565(u16 *dst, u32 dst_w, u32 dst_h,
                     const u32 *src, u32 src_w, u32 src_h, u32 src_line);

/* 把一个 XRGB8888 画布推到平台显示。S3 上就是 RGB565 + s3_lcd_blit。 */
void os_display_present(const u32 *px, u32 w, u32 h, u32 line);

#endif
