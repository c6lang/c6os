/* G8 主机单元：XRGB8888 → RGB565 的缩放转换（rt/display565.c，纯逻辑）。
 * 不依赖 S3 硬件：同一份代码在 S3 上就是"把 fb0 画布推给 SPI 屏"的那一步。 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>

#include "../../include/c6os/types.h"
#include "../../include/c6os/display.h"

static int g_fail;

static void chk565(const char *name, uint32_t argb, uint16_t want)
{
    uint32_t src[1] = {argb};
    uint16_t dst[1] = {0};

    if (os_display_to565(dst, 1u, 1u, src, 1u, 1u, 4u) != 1u) {
        printf("FAIL: %s（to565 返回 0）\n", name);
        g_fail++;
        return;
    }
    if (dst[0] != want) {
        printf("FAIL: %s got=0x%04x want=0x%04x\n", name,
               (unsigned)dst[0], (unsigned)want);
        g_fail++;
    }
}

int main(void)
{
    /* 1) 纯色转换：红 0xF800 / 绿 0x07E0 / 蓝 0x001F / 白 0xFFFF / 黑 0 */
    chk565("red", 0x00ff0000u, 0xf800u);
    chk565("green", 0x0000ff00u, 0x07e0u);
    chk565("blue", 0x000000ffu, 0x001fu);
    chk565("white", 0x00ffffffu, 0xffffu);
    chk565("black", 0x00000000u, 0x0000u);

    /* 2) 2x2 → 2x2 原样转换 */
    {
        uint32_t src[4] = {0x00ff0000u, 0x0000ff00u, 0x000000ffu, 0x00ffffffu};
        uint16_t dst[4] = {0};
        uint16_t want[4] = {0xf800u, 0x07e0u, 0x001fu, 0xffffu};

        if (os_display_to565(dst, 2u, 2u, src, 2u, 2u, 8u) != 4u ||
            memcmp(dst, want, sizeof(want)) != 0) {
            printf("FAIL: 2x2 恒等转换\n");
            g_fail++;
        }
    }

    /* 3) 放大：1 个绿像素铺满 4x4 */
    {
        uint32_t src[1] = {0x0000ff00u};
        uint16_t dst[16];
        uint32_t i;

        memset(dst, 0, sizeof(dst));
        if (os_display_to565(dst, 4u, 4u, src, 1u, 1u, 4u) != 16u) {
            printf("FAIL: 4x4 放大像素数\n");
            g_fail++;
        }
        for (i = 0; i < 16u; i++) {
            if (dst[i] != 0x07e0u) {
                printf("FAIL: 4x4 放大第 %u 个像素=0x%04x\n", i, dst[i]);
                g_fail++;
                break;
            }
        }
    }

    /* 4) 缩小：4x4 → 2x2，最近邻取左上角的样本 */
    {
        uint32_t src[16];
        uint16_t dst[4] = {0};
        uint32_t y;
        uint32_t x;

        for (y = 0u; y < 4u; y++) {
            for (x = 0u; x < 4u; x++) {
                src[y * 4u + x] = (y < 2u) ? 0x00ff0000u : 0x000000ffu;
            }
        }
        if (os_display_to565(dst, 2u, 2u, src, 4u, 4u, 16u) != 4u) {
            printf("FAIL: 4x4→2x2 像素数\n");
            g_fail++;
        }
        /* dy=0→sy=0（红），dy=1→sy=2（蓝） */
        if (dst[0] != 0xf800u || dst[1] != 0xf800u ||
            dst[2] != 0x001fu || dst[3] != 0x001fu) {
            printf("FAIL: 4x4→2x2 采样 got=%04x %04x %04x %04x\n",
                   dst[0], dst[1], dst[2], dst[3]);
            g_fail++;
        }
    }

    /* 5) 非法参数一律返回 0 */
    {
        uint32_t src[1] = {0};
        uint16_t dst[1] = {0};

        if (os_display_to565(0, 1u, 1u, src, 1u, 1u, 4u) != 0u ||
            os_display_to565(dst, 0u, 1u, src, 1u, 1u, 4u) != 0u ||
            os_display_to565(dst, 1u, 1u, 0, 1u, 1u, 4u) != 0u) {
            printf("FAIL: 非法参数没有返回 0\n");
            g_fail++;
        }
    }

    if (g_fail != 0) {
        printf("FAIL: t_display565（%d 处）\n", g_fail);
        return 1;
    }
    printf("PASS: t_display565（RGB565 转换 + 最近邻缩放）\n");
    return 0;
}
