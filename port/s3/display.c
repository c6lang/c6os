/* G8：S3（MaixCam）RGB565 SPI 屏的显示后端。
 *
 * 屏幕是 240x240 ST7789 一类面板（见 rt/panel.c 的 os_panel_pick），驱动在
 * port/s3/panel.c 里已经提供了 s3_lcd_blit(const u16 *fb, w, h)。
 * 这里把 Linux ABI 侧的 XRGB8888 画布转成 RGB565（os_display_to565），再交给
 * 面板驱动 —— 也就是 docs §3.6 说的"把 fb0/evdev 的 OsFileOps 接到
 * port/s3/panel.c"。 */
#include "c6os/types.h"
#include "c6os/display.h"

#define S3_LCD_W 240u
#define S3_LCD_H 240u

void s3_lcd_blit(const u16 *fb, u32 w, u32 h);       /* port/s3/panel.c */

static u16 g_s3_frame[S3_LCD_W * S3_LCD_H];

void os_display_present(const u32 *px, u32 w, u32 h, u32 line)
{
    if (px == (const u32 *)0 || w == 0u || h == 0u) {
        return;
    }
    if (os_display_to565(g_s3_frame, S3_LCD_W, S3_LCD_H, px, w, h, line) == 0u) {
        return;
    }
    s3_lcd_blit(g_s3_frame, S3_LCD_W, S3_LCD_H);
}
