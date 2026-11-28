/* G7：/dev/dri/card0 的最小 DRM/KMS 客户端（配合 linux/drm.c）。
 *
 * 流程（docs/linux-abi-gui-chrome.md §5.3）：
 *   open → DRM_IOCTL_VERSION → GETRESOURCES → GETCONNECTOR →
 *   CREATE_DUMB → MAP_DUMB → mmap 填色 → ADDFB2 → SETCRTC → PAGE_FLIP
 * 填的是纯绿 (0,255,0)，QEMU screendump 一拍就能断言"page-flip 之后屏幕上
 * 确实是这块 dumb buffer 的内容"。
 *
 * 参数块与内核的 C6DrmIoctl 逐字节一致：4×u64 + 8×u32 + 4×u64 = 96 B，
 * ioctl 号 = _IOWR('d', nr, 96) = 0xc060_64_nn。 */
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <sys/ioctl.h>
#include <sys/mman.h>

#define DRM_NR_VERSION      0u
#define DRM_NR_GETRESOURCES 1u
#define DRM_NR_GETCONNECTOR 2u
#define DRM_NR_GETENCODER   3u
#define DRM_NR_CREATE_DUMB  4u
#define DRM_NR_MAP_DUMB     5u
#define DRM_NR_ADDFB2       6u
#define DRM_NR_SETCRTC      7u
#define DRM_NR_PAGE_FLIP    8u
#define DRM_IOCTL(nr)       (0xc0606400ul | (unsigned long)(nr))

typedef struct {
    uint64_t p1;
    uint64_t p2;
    uint64_t p3;
    uint64_t p4;
    uint32_t v[8];
    uint64_t r[4];
} DrmArgs;

static int do_ioctl(int fd, unsigned nr, DrmArgs *a)
{
    int rc = ioctl(fd, DRM_IOCTL(nr), a);

    if (rc != 0) {
        printf("g7-ioctl%d-err=%d\n", (int)nr, errno);
        return -1;
    }
    return 0;
}

int main(void)
{
    DrmArgs a;
    int fd;
    char name[64];
    unsigned handle;
    unsigned pitch;
    unsigned size;
    unsigned fb_id;
    void *map;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    printf("g7-start\n");
    fd = open("/dev/dri/card0", O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        printf("g7-open-err=%d\n", errno);
        return 1;
    }

    memset(&a, 0, sizeof(a));
    name[0] = '\0';
    a.p1 = (uint64_t)(uintptr_t)name;
    if (do_ioctl(fd, DRM_NR_VERSION, &a) != 0) {
        return 1;
    }
    printf("g7-version=%u.%u.%u name=%s\n", a.v[0], a.v[1], a.v[2], name);

    memset(&a, 0, sizeof(a));
    if (do_ioctl(fd, DRM_NR_GETRESOURCES, &a) != 0) {
        return 1;
    }
    printf("g7-resources fbs=%u crtcs=%u connectors=%u encoders=%u\n",
           a.v[0], a.v[1], a.v[2], a.v[3]);

    memset(&a, 0, sizeof(a));
    if (do_ioctl(fd, DRM_NR_GETCONNECTOR, &a) != 0) {
        return 1;
    }
    printf("g7-connector id=%u enc=%u connected=%u mode=%ux%u\n",
           a.v[0], a.v[1], a.v[2], a.v[3], a.v[4]);

    memset(&a, 0, sizeof(a));
    if (do_ioctl(fd, DRM_NR_GETENCODER, &a) != 0) {
        return 1;
    }

    /* CREATE_DUMB：800x600x32 */
    memset(&a, 0, sizeof(a));
    a.v[0] = 800u;
    a.v[1] = 600u;
    a.v[2] = 32u;
    if (do_ioctl(fd, DRM_NR_CREATE_DUMB, &a) != 0) {
        return 1;
    }
    handle = (unsigned)a.p1;
    pitch = (unsigned)a.p2;
    size = (unsigned)a.p3;
    printf("g7-dumb handle=%u pitch=%u size=%u\n", handle, pitch, size);

    /* MAP_DUMB */
    memset(&a, 0, sizeof(a));
    a.v[0] = handle;
    if (do_ioctl(fd, DRM_NR_MAP_DUMB, &a) != 0) {
        return 1;
    }
    map = mmap(0, (size_t)size, PROT_READ | PROT_WRITE, MAP_SHARED, fd,
               (off_t)a.p1);
    if (map == MAP_FAILED) {
        printf("g7-mmap-err=%d\n", errno);
        return 1;
    }
    {
        uint32_t *px = (uint32_t *)map;
        size_t i;

        size_t y;

        for (i = 0; i < (size_t)800u * 600u; i++) {
            px[i] = 0x0000ff00u;         /* 纯绿底 */
        }
        /* 中间画一块红方块：整屏单一颜色的话 screendump 的 nonblank 检查会
         * 判"没有画面"，而且这一步也顺便证明用户态真的能写进 dumb buffer。 */
        for (y = 225u; y < 375u; y++) {
            size_t x;

            for (x = 300u; x < 500u; x++) {
                px[y * 800u + x] = 0x00ff0000u;
            }
        }
    }
    printf("g7-filled\n");

    /* ADDFB2 */
    memset(&a, 0, sizeof(a));
    a.v[0] = handle;
    if (do_ioctl(fd, DRM_NR_ADDFB2, &a) != 0) {
        return 1;
    }
    fb_id = a.v[1];
    printf("g7-fb=%u\n", fb_id);

    /* SETCRTC */
    memset(&a, 0, sizeof(a));
    a.v[0] = fb_id;
    if (do_ioctl(fd, DRM_NR_SETCRTC, &a) != 0) {
        return 1;
    }
    printf("g7-setcrtc-ok\n");

    /* PAGE_FLIP：翻完立刻可见（同步实现） */
    memset(&a, 0, sizeof(a));
    a.v[0] = fb_id;
    if (do_ioctl(fd, DRM_NR_PAGE_FLIP, &a) != 0) {
        return 1;
    }
    printf("g7-pageflip cookie=%llu\n", (unsigned long long)a.p1);

    munmap(map, (size_t)size);
    close(fd);
    printf("g7-done\n");
    return 0;
}
