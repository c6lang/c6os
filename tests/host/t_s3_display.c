/* G8 主机单元：S3 显示后端 port/s3/display.c 的 os_display_present()。
 *
 * 这是 "fb0 的 XRGB8888 画布 → 240x240 RGB565 面板" 那座桥。真机上它最后
 * 调 s3_lcd_blit() 走 SPI；宿主上把 s3_lcd_blit 换成一个抓帧桩，就能在没有
 * 硬件的情况下断言"推给面板的 565 缓冲区内容对不对"（缩放、stride、颜色）。
 *
 * 覆盖：
 *   1. 240x240 源（1:1）：上下半屏红/蓝 → 抓到的 565 帧上下半屏 F800/001F；
 *   2. 480x480 源（最近邻缩小 2x）：左上角红、右下角蓝；
 *   3. 带 stride 的源（每行多 16 字节填充）：不能把填充当像素；
 *   4. 非法参数（px=0 / w=0）必须安全返回且不调 blit。
 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>

#include "../../include/c6os/types.h"
#include "../../include/c6os/display.h"

#define W 240u
#define H 240u

static u16 g_cap[W * H];
static u32 g_cap_w;
static u32 g_cap_h;
static int g_blit_calls;
static int g_fail;

/* port/s3/display.c 里声明的面板入口：宿主桩 */
void s3_lcd_blit(const u16 *fb, u32 w, u32 h)
{
    g_blit_calls++;
    g_cap_w = w;
    g_cap_h = h;
    if (fb != (const u16 *)0 && w <= W && h <= H) {
        memcpy(g_cap, fb, (size_t)w * (size_t)h * sizeof(u16));
    }
}

static void fail_(const char *name, unsigned got, unsigned want)
{
    printf("FAIL: %s got=0x%04x want=0x%04x\n", name, got, want);
    g_fail++;
}

static void fill_canvas(u32 *px, u32 w, u32 h, u32 line,
                        u32 top_rgb, u32 bot_rgb)
{
    u32 y;

    for (y = 0u; y < h; y++) {
        u32 x;
        u32 rgb = (y < h / 2u) ? top_rgb : bot_rgb;

        for (x = 0u; x < w; x++) {
            px[(size_t)y * (line / 4u) + x] = rgb;
        }
    }
}

static void case_1to1(void)
{
    static u32 px[W * H];

    g_blit_calls = 0;
    fill_canvas(px, W, H, W * 4u, 0x00ff0000u, 0x000000ffu);
    os_display_present(px, W, H, W * 4u);
    if (g_blit_calls != 1) {
        printf("FAIL: 1:1 应调用 blit 一次，实际 %d\n", g_blit_calls);
        g_fail++;
        return;
    }
    if (g_cap_w != W || g_cap_h != H) {
        printf("FAIL: 1:1 面板尺寸 got=%ux%u want=%ux%u\n",
               g_cap_w, g_cap_h, W, H);
        g_fail++;
        return;
    }
    if (g_cap[0] != 0xF800u) { fail_("1:1 左上红", g_cap[0], 0xF800u); }
    if (g_cap[W * (H - 1u) + (W - 1u)] != 0x001Fu) {
        fail_("1:1 右下蓝", g_cap[W * (H - 1u) + (W - 1u)], 0x001Fu);
    }
}

static void case_half(void)
{
    static u32 px[480u * 480u];

    g_blit_calls = 0;
    fill_canvas(px, 480u, 480u, 480u * 4u, 0x00ff0000u, 0x000000ffu);
    os_display_present(px, 480u, 480u, 480u * 4u);
    if (g_blit_calls != 1) {
        printf("FAIL: 2x 缩小应调用 blit 一次，实际 %d\n", g_blit_calls);
        g_fail++;
        return;
    }
    if (g_cap[0] != 0xF800u) { fail_("2x 左上红", g_cap[0], 0xF800u); }
    if (g_cap[W * (H - 1u) + (W - 1u)] != 0x001Fu) {
        fail_("2x 右下蓝", g_cap[W * (H - 1u) + (W - 1u)], 0x001Fu);
    }
}

static void case_stride(void)
{
    static u32 px[(W + 4u) * H];

    g_blit_calls = 0;
    memset(px, 0xAA, sizeof px);            /* 填充区全是垃圾 */
    fill_canvas(px, W, H, (W + 4u) * 4u, 0x0000ff00u, 0x0000ff00u);
    os_display_present(px, W, H, (W + 4u) * 4u);
    if (g_blit_calls != 1) {
        printf("FAIL: stride 用例应调用 blit 一次，实际 %d\n", g_blit_calls);
        g_fail++;
        return;
    }
    if (g_cap[0] != 0x07E0u) { fail_("stride 首像素绿", g_cap[0], 0x07E0u); }
    if (g_cap[W * (H - 1u) + (W - 1u)] != 0x07E0u) {
        fail_("stride 末像素绿", g_cap[W * (H - 1u) + (W - 1u)], 0x07E0u);
    }
}

static void case_bad(void)
{
    g_blit_calls = 0;
    os_display_present((const u32 *)0, W, H, W * 4u);
    os_display_present((const u32 *)0, 0u, 0u, 4u);
    if (g_blit_calls != 0) {
        printf("FAIL: 非法参数不该调 blit，实际 %d 次\n", g_blit_calls);
        g_fail++;
    }
}

int main(void)
{
    case_1to1();
    case_half();
    case_stride();
    case_bad();
    if (g_fail != 0) {
        printf("FAIL: t_s3_display（%d 项）\n", g_fail);
        return 1;
    }
    printf("PASS: t_s3_display（fb0 画布 → 240x240 RGB565 面板：1:1/2x/stride/非法参数）\n");
    return 0;
}
