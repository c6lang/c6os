/* tests/g5shot.c —— G5 首帧上屏（截图路径）
 *
 * 目的：把 **Chrome 131 自己渲染出来的首帧** 真正画到 /dev/fb0 上，给出
 * "首帧像素上屏" 的可验收证据（tools/check-linuxabi-g5-fb.sh 采样 fb0 像素）。
 *
 * 为什么不用 Wayland 合成路径：docs/linux-abi-gui-chrome.md 的 D.5/D.7 记录了
 * Chrome 浏览器模式在 Wayland registry 往返之后不再发 bind 请求的阻塞，那条
 * 路还在查。但 Chrome 的 headless 渲染本身已经完全可用（--dump-dom 已 PASS，
 * SwANGLE + chromium-swiftshader 打通），所以先用 Chrome 官方支持的
 * `--screenshot` 拿到渲染结果，再由本程序解码 PNG 并按 fb 分辨率缩放上屏。
 *
 * 流程：
 *   1) fork/exec chromium --headless=old --screenshot=/tmp/g5shot.png <red page>
 *   2) 等它退出（最多 120s）
 *   3) 解 PNG（8bit、非隔行、RGB/RGBA；IDAT 用 zlib inflate）
 *   4) FBIOGET_VSCREENINFO 取 /dev/fb0 几何 + mmap，最近邻缩放着色
 *   5) 打印 g5fb-shot= / g5fb-fb= / g5fb-done（验收脚本只看这些标记 + 像素）
 *
 * 构建：宿主 gcc -static（与 tdev/tfutex 同一套做法），-lz 静态链接。
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>

#ifndef C6FBIOFLUSH
struct c6_fb_rect { uint32_t x, y, w, h; };
#define C6FBIOFLUSH _IOW('F', 0x10, struct c6_fb_rect)
#endif
#include <sys/syscall.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

#define SHOT_PATH "/tmp/g5shot.png"

/* 与 g5spawn.c 同一条测试页：红底，keydown 改绿（截图路径只用红底）。 */
static const char *kUrl =
    "data:text/html;base64,"
    "PGJvZHkgc3R5bGU9Im1hcmdpbjowO2JhY2tncm91bmQ6I2ZmMDAwMCI+PHNjcmlwdD5hZGRFdmVu"
    "dExpc3RlbmVyKCJrZXlkb3duIiwoKT0+ZG9jdW1lbnQuYm9keS5zdHlsZS5iYWNrZ3JvdW5kPSIj"
    "MDBmZjAwIik8L3NjcmlwdD48L2JvZHk+";

static int read_file(const char *path, uint8_t **out, size_t *out_len)
{
    FILE *f = fopen(path, "rb");
    long n;
    uint8_t *buf;

    if (f == NULL) { return -1; }
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return -1; }
    n = ftell(f);
    if (n <= 0 || n > (256 << 20)) { fclose(f); return -1; }
    rewind(f);
    buf = (uint8_t *)malloc((size_t)n);
    if (buf == NULL) { fclose(f); return -1; }
    if (fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); fclose(f); return -1; }
    fclose(f);
    *out = buf;
    *out_len = (size_t)n;
    return 0;
}

static uint32_t be32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

/* 解 PNG：返回 malloc 出来的 RGB888（每像素 3 字节，行紧密排列）。 */
static int png_decode(const uint8_t *png, size_t n, uint8_t **out,
                      uint32_t *ow, uint32_t *oh)
{
    static const uint8_t sig[8] = {0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
    size_t off = 8;
    uint32_t w = 0, h = 0;
    int depth = 0, ctype = 0, interlace = 0;
    uint8_t *idat = NULL;
    size_t idat_len = 0;
    uint8_t *raw;
    uLongf raw_len;
    uint8_t *img;
    uint32_t bpp, stride;
    uint32_t y;

    if (n < 8 || memcmp(png, sig, 8) != 0) { return -1; }
    while (off + 8 <= n) {
        uint32_t len = be32(png + off);
        const uint8_t *type = png + off + 4;
        const uint8_t *data = png + off + 8;

        if (off + 12 + (size_t)len > n) { break; }
        if (memcmp(type, "IHDR", 4) == 0 && len >= 13) {
            w = be32(data);
            h = be32(data + 4);
            depth = data[8];
            ctype = data[9];
            interlace = data[12];
        } else if (memcmp(type, "IDAT", 4) == 0) {
            uint8_t *p = (uint8_t *)realloc(idat, idat_len + len);

            if (p == NULL) { free(idat); return -1; }
            idat = p;
            memcpy(idat + idat_len, data, len);
            idat_len += len;
        } else if (memcmp(type, "IEND", 4) == 0) {
            break;
        }
        off += 12 + (size_t)len;
    }
    if (w == 0 || h == 0 || depth != 8 || interlace != 0 || idat == NULL) {
        free(idat);
        return -1;
    }
    if (ctype == 6) { bpp = 4; }
    else if (ctype == 2) { bpp = 3; }
    else { free(idat); return -1; }           /* 只支持 RGB/RGBA 8bit */

    stride = w * bpp;
    raw_len = (uLongf)((stride + 1u) * h);
    raw = (uint8_t *)malloc((size_t)raw_len);
    img = (uint8_t *)malloc((size_t)w * h * 3u);
    if (raw == NULL || img == NULL) { free(raw); free(img); free(idat); return -1; }
    if (uncompress(raw, &raw_len, idat, (uLong)idat_len) != Z_OK) {
        free(raw); free(img); free(idat);
        return -1;
    }
    free(idat);

    /* 反滤波（PNG filter 0..4），输出 RGB888。注意 up/paeth 用的是**上一行
     * 反滤波后的原始字节**（stride 长度），不是打包成 RGB 的结果。 */
    {
        uint8_t *prev = (uint8_t *)calloc(1, stride);
        uint8_t *line = (uint8_t *)malloc(stride);

        if (prev == NULL || line == NULL) {
            free(prev); free(line); free(raw); free(img);
            return -1;
        }
        for (y = 0; y < h; y++) {
            const uint8_t *src = raw + (size_t)y * (stride + 1u) + 1u;
            uint8_t ft = raw[(size_t)y * (stride + 1u)];
            uint32_t x;

            for (x = 0; x < stride; x++) {
                uint8_t a = (x >= bpp) ? line[x - bpp] : 0u;
                uint8_t b = prev[x];
                uint8_t c = (x >= bpp) ? prev[x - bpp] : 0u;
                int16_t v;

                switch (ft) {
                case 0: v = (int16_t)src[x]; break;
                case 1: v = (int16_t)(src[x] + a); break;
                case 2: v = (int16_t)(src[x] + b); break;
                case 3: v = (int16_t)(src[x] + ((uint16_t)(a + b) >> 1)); break;
                case 4: {
                    int16_t p = (int16_t)((int16_t)a + (int16_t)b - (int16_t)c);
                    int16_t pa = (int16_t)(p - (int16_t)a);
                    int16_t pb = (int16_t)(p - (int16_t)b);
                    int16_t pc = (int16_t)(p - (int16_t)c);

                    if (pa < 0) { pa = (int16_t)-pa; }
                    if (pb < 0) { pb = (int16_t)-pb; }
                    if (pc < 0) { pc = (int16_t)-pc; }
                    if (pa <= pb && pa <= pc) { v = (int16_t)(src[x] + a); }
                    else if (pb <= pc) { v = (int16_t)(src[x] + b); }
                    else { v = (int16_t)(src[x] + c); }
                    break;
                }
                default:
                    free(prev); free(line); free(raw); free(img);
                    return -1;
                }
                line[x] = (uint8_t)v;
            }
            for (x = 0; x < w; x++) {
                img[((size_t)y * w + x) * 3u + 0u] = line[x * bpp + 0u];
                img[((size_t)y * w + x) * 3u + 1u] = line[x * bpp + 1u];
                img[((size_t)y * w + x) * 3u + 2u] = line[x * bpp + 2u];
            }
            memcpy(prev, line, stride);
        }
        free(prev);
        free(line);
    }
    free(raw);
    *out = img;
    *ow = w;
    *oh = h;
    return 0;
}

static int run_chrome(void)
{
    pid_t pid;
    int st = 0;
    time_t t0;

    pid = fork();
    if (pid < 0) { perror("g5shot: fork"); return -1; }
    if (pid == 0) {
        execl("/usr/lib/chromium/chromium", "chromium",
              "--headless=old", "--no-sandbox", "--single-process",
              "--disable-gpu", "--disable-dev-shm-usage", "--disable-breakpad",
              "--disable-crash-reporter", "--no-first-run",
              "--no-default-browser-check", "--user-data-dir=/tmp/g5shot",
              "--window-size=800,600", "--screenshot=" SHOT_PATH,
              "--virtual-time-budget=4000", kUrl, (char *)0);
        perror("g5shot: exec chromium");
        _exit(127);
    }
    t0 = time(NULL);
    {
        unsigned iter = 0u;

        for (;;) {
            pid_t r = waitpid(pid, &st, WNOHANG);

            if (r == pid) { break; }
            if (r < 0 && errno != EINTR) { perror("g5shot: waitpid"); return -1; }
            if (time(NULL) - t0 > 75) {
                printf("g5shot: chromium timeout, kill pid=%d\n", (int)pid);
                kill(pid, SIGKILL);
                (void)waitpid(pid, &st, 0);
                fprintf(stderr, "g5shot: chromium timeout\n");
                return -1;
            }
            /* 每 5 秒打一行：guest 里没有 strace，靠这个判断它卡在哪 */
            if ((iter++ % 50u) == 0u) {
                printf("g5shot: waiting %us r=%d\n",
                       (unsigned)(time(NULL) - t0), (int)r);
            }
            usleep(100 * 1000);
        }
    }
    printf("g5shot: chrome-exit=%d\n",
           WIFEXITED(st) ? WEXITSTATUS(st) : -(WTERMSIG(st)));
    return 0;
}

int main(int argc, char **argv)
{
    uint8_t *png = NULL;
    size_t png_len = 0;
    uint8_t *rgb = NULL;
    uint32_t sw = 0, sh = 0;
    int fb;
    struct fb_var_screeninfo vi;
    struct fb_fix_screeninfo fi;
    uint8_t *mem;
    size_t fb_len;
    uint32_t x, y;

    /* 用法：g5shot [shot.png]
     *   不带参数：自己 fork/exec Chrome 拿截图（单进程跑方便）；
     *   带参数：只解码 + 上屏。guest 里由 kScript 分两步跑——先让 shell 直接
     *   执行 chrome（不经本进程 fork），因为 fork 出来的父进程目前会被内核
     *   某处破坏栈 canary（tests/tgroup.c 同源，见 docs D.8）。 */
    /* 串口控制台下 stdout 常常是全缓冲：进程一 abort，之前所有 printf 都丢，
     * 排查时看不到到底走到哪一步。这里强制无缓冲。 */
    (void)setvbuf(stdout, NULL, _IONBF, 0);
    if (argc > 1 && strcmp(argv[1], "--dump-periodic") == 0) {
        long rc = (long)syscall(0x2c6, 0, 1, 0, 0, 0, 0);

        printf("g5shot: dump-periodic rc=%ld\n", rc);
        return 0;
    }
    if (argc > 2 && strcmp(argv[1], "--dump-later") == 0) {
        long rc = (long)syscall(0x2c6, (long)atoi(argv[2]), 0, 0, 0, 0, 0);

        printf("g5shot: dump-later rc=%ld\n", rc);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "--dump") == 0) {
        /* 触发内核 dump 全进程/线程状态（看门狗用的同一份），用于定位 Chrome
         * 卡在哪个线程（线程名来自 prctl(PR_SET_NAME)）。 */
        (void)syscall(0x2c6, 0, 0, 0, 0, 0, 0);
        return 0;
    }
    if (argc > 1) {
        if (read_file(argv[1], &png, &png_len) != 0) {
            printf("g5shot: png-missing %s\n", argv[1]);
            return 1;
        }
    } else {
        unlink(SHOT_PATH);
        if (run_chrome() != 0) { return 1; }
        if (read_file(SHOT_PATH, &png, &png_len) != 0) {
            printf("g5shot: png-missing\n");
            return 1;
        }
    }
    if (png_decode(png, png_len, &rgb, &sw, &sh) != 0) {
        printf("g5shot: png-decode-fail\n");
        free(png);
        return 1;
    }
    free(png);
    printf("g5fb-shot=%ux%u\n", sw, sh);
    {
        size_t k;
        size_t np = (size_t)sw * (size_t)sh;
        unsigned long sr = 0ul;
        unsigned long sg = 0ul;
        unsigned long sb = 0ul;
        unsigned mr = 0u;
        unsigned mg = 0u;
        unsigned mb = 0u;

        for (k = 0u; k < np; k++) {
            unsigned r = rgb[k * 3u + 0u];
            unsigned g = rgb[k * 3u + 1u];
            unsigned b = rgb[k * 3u + 2u];

            sr += r; sg += g; sb += b;
            if (r > mr) { mr = r; }
            if (g > mg) { mg = g; }
            if (b > mb) { mb = b; }
        }
        if (np != 0u) {
            printf("g5fb-px avg=%lu,%lu,%lu max=%u,%u,%u n=%lu\n",
                   sr / (unsigned long)np, sg / (unsigned long)np,
                   sb / (unsigned long)np, mr, mg, mb, (unsigned long)np);
        }
    }
    fflush(stdout);

    fb = open("/dev/fb0", O_RDWR);
    if (fb < 0) { perror("g5shot: open /dev/fb0"); free(rgb); return 1; }
    memset(&vi, 0, sizeof vi);
    memset(&fi, 0, sizeof fi);
    if (ioctl(fb, FBIOGET_VSCREENINFO, &vi) != 0 ||
        ioctl(fb, FBIOGET_FSCREENINFO, &fi) != 0) {
        perror("g5shot: FBIO ioctl");
        close(fb);
        free(rgb);
        return 1;
    }
    printf("g5fb-fb=%ux%u bpp=%u stride=%u\n",
           vi.xres, vi.yres, vi.bits_per_pixel, fi.line_length);

    fb_len = (size_t)fi.line_length * vi.yres;
    mem = (uint8_t *)mmap(NULL, fb_len, PROT_READ | PROT_WRITE, MAP_SHARED, fb, 0);
    if (mem == MAP_FAILED) {
        perror("g5shot: mmap fb");
        close(fb);
        free(rgb);
        return 1;
    }
    /* 最近邻缩放铺满整个 fb：首帧的可见证据（红底测试页）。 */
    for (y = 0; y < vi.yres; y++) {
        uint32_t sy = (uint32_t)((uint64_t)y * sh / vi.yres);
        uint8_t *row = mem + (size_t)y * fi.line_length;

        if (sy >= sh) { sy = sh - 1u; }
        for (x = 0; x < vi.xres; x++) {
            uint32_t sx = (uint32_t)((uint64_t)x * sw / vi.xres);
            const uint8_t *px;

            if (sx >= sw) { sx = sw - 1u; }
            px = rgb + ((size_t)sy * sw + sx) * 3u;
            if (vi.bits_per_pixel == 32) {
                uint32_t *p32 = (uint32_t *)(row + (size_t)x * 4u);

                *p32 = ((uint32_t)px[0] << 16) | ((uint32_t)px[1] << 8) |
                       (uint32_t)px[2];
            } else if (vi.bits_per_pixel == 16) {
                uint16_t *p16 = (uint16_t *)(row + (size_t)x * 2u);
                uint16_t r = (uint16_t)(px[0] >> 3);
                uint16_t g = (uint16_t)(px[1] >> 2);
                uint16_t b = (uint16_t)(px[2] >> 3);

                *p16 = (uint16_t)((r << 11) | (g << 5) | b);
            } else if (vi.bits_per_pixel == 24) {
                row[(size_t)x * 3u + 0u] = px[2];
                row[(size_t)x * 3u + 1u] = px[1];
                row[(size_t)x * 3u + 2u] = px[0];
            }
        }
    }
    munmap(mem, fb_len);
    /* fb0 只是 RAM 扫描缓冲；要真正出现在屏幕上（QEMU screendump 采样的是
     * VBE 面板）必须再 C6FBIOFLUSH 一次，把脏矩形缩放到物理 LFB。 */
    {
        struct c6_fb_rect r;

        r.x = 0u;
        r.y = 0u;
        r.w = vi.xres;
        r.h = vi.yres;
        if (ioctl(fb, C6FBIOFLUSH, &r) != 0) {
            perror("g5shot: C6FBIOFLUSH");
        } else {
            printf("g5fb-flush=%ux%u\n", r.w, r.h);
        }
    }
    close(fb);
    free(rgb);
    printf("g5fb-done\n");
    return 0;
}
