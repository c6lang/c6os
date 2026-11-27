/* tests/tdev.c —— /dev 设备层冒烟测试。
 *
 * Chrome 与 shell 都依赖 /dev/null（重定向、后台任务）与 /dev/urandom
 * （Crashpad/沙箱/随机数）；busybox 里 `cmd &` 打不开 /dev/null 会直接
 * 报 "No error information"。这里把几个字符设备的 open/read/write 语义
 * 逐条打印出来，便于把内核返回值与 Linux 对照。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <sys/stat.h>

static int g_bad;

static void show(const char *what, long v, int err)
{
    printf("tdev: %-28s ret=%-5ld errno=%d (%s)\n", what, v, err,
           (err != 0) ? strerror(err) : "ok");
}

int main(void)
{
    char buf[16];
    struct stat st;
    int fd;
    long n;

    setvbuf(stdout, (char *)0, _IONBF, 0u);

    errno = 0;
    if (stat("/dev/null", &st) == 0) {
        show("stat(/dev/null)", 0, 0);
        printf("tdev: /dev/null mode=0%o rdev=%llu\n", (unsigned)st.st_mode,
               (unsigned long long)st.st_rdev);
    } else {
        show("stat(/dev/null)", -1, errno);
        g_bad++;
    }

    errno = 0;
    fd = open("/dev/null", O_RDWR);
    show("open(/dev/null,O_RDWR)", fd, errno);
    if (fd >= 0) {
        errno = 0;
        n = write(fd, "xx", 2);
        show("write(/dev/null)", n, errno);
        if (n != 2) { g_bad++; }
        errno = 0;
        n = read(fd, buf, sizeof buf);
        show("read(/dev/null)", n, errno);
        if (n != 0) { g_bad++; }
        close(fd);
    } else {
        g_bad++;
    }

    errno = 0;
    fd = open("/dev/zero", O_RDONLY);
    show("open(/dev/zero)", fd, errno);
    if (fd >= 0) {
        memset(buf, 0x5a, sizeof buf);
        errno = 0;
        n = read(fd, buf, 8);
        show("read(/dev/zero,8)", n, errno);
        if (n != 8) { g_bad++; }
        for (int i = 0; i < 8; i++) {
            if (buf[i] != 0) { g_bad++; }
        }
        close(fd);
    } else {
        g_bad++;
    }

    errno = 0;
    fd = open("/dev/urandom", O_RDONLY);
    show("open(/dev/urandom)", fd, errno);
    if (fd >= 0) {
        memset(buf, 0, sizeof buf);
        errno = 0;
        n = read(fd, buf, 8);
        show("read(/dev/urandom,8)", n, errno);
        if (n != 8) { g_bad++; }
        close(fd);
    } else {
        g_bad++;
    }

    errno = 0;
    fd = open("/dev/full", O_WRONLY);
    show("open(/dev/full)", fd, errno);
    if (fd >= 0) {
        errno = 0;
        n = write(fd, "x", 1);
        show("write(/dev/full)", n, errno);
        if (n != -1 || errno != ENOSPC) { g_bad++; }
        close(fd);
    }

    printf("tdev: done bad=%d\n", g_bad);
    return (g_bad == 0) ? 0 : 1;
}
