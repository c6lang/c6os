/* tests/g8probe.c —— G8 验收用的 guest 探针（S3 休眠/恢复）。
 *
 * 只用 open/read/write/close/time + 自己的十进制打印：不碰 stdio。
 * 原因见 docs D.49.2 —— 静态 glibc 程序在 g8 镜像里第一次 printf 就报
 * "stack smashing detected"（canary 被踩），而同一镜像里 write 完全正常；
 * 探针只需要打标记，不值得为了 printf 把一个疑似内核结构体填充 bug 引进
 * 验收链路。printf 那条单独归档待查。
 *
 * 契约（tools/check-linuxabi-g8.sh 按这些标记断言）：
 *   g8-probe-start pid=<pid>
 *   g8-power-state=<内容，换行换成 '|'>
 *   g8-arming ts=<epoch> pid=<pid>
 *   g8-resumed ts=<epoch> pid=<pid>
 *   g8-done
 */
#include <unistd.h>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <time.h>
#include <errno.h>

static long sys_write(int fd, const char *s, unsigned long n)
{
    long rc = write(fd, s, n);

    return rc;
}

static void out(const char *s)
{
    const char *p = s;
    unsigned long n = 0;

    while (p[n] != '\0') {
        n++;
    }
    (void)sys_write(1, s, n);
}

static void out_num(long v)
{
    char b[24];
    int i = 24;
    unsigned long u;

    if (v < 0) {
        out("-");
        u = (unsigned long)(-v);
    } else {
        u = (unsigned long)v;
    }
    if (u == 0ul) {
        out("0");
        return;
    }
    while (u != 0ul && i > 1) {
        b[--i] = (char)('0' + (int)(u % 10ul));
        u /= 10ul;
    }
    (void)sys_write(1, b + i, (unsigned long)(24 - i));
}

int main(void)
{
    char buf[64];
    long n;
    int fd;
    int pid = (int)getpid();
    long t0;

    out("g8-probe-start pid=");
    out_num(pid);
    out("\n");

    fd = open("/sys/power/state", O_RDONLY);
    if (fd < 0) {
        out("g8-power-state-open-fail errno=");
        out_num(errno);
        out("\n");
        return 1;
    }
    n = read(fd, buf, sizeof buf - 1);
    (void)close(fd);
    if (n < 0) {
        out("g8-power-state-read-fail errno=");
        out_num(errno);
        out("\n");
        return 1;
    }
    {
        long i;

        for (i = 0; i < n; i++) {
            if (buf[i] == '\n') {
                buf[i] = '|';
            }
        }
    }
    buf[n] = '\0';
    out("g8-power-state=");
    out(buf);
    out("\n");

    t0 = (long)time(0);
    out("g8-arming ts=");
    out_num(t0);
    out(" pid=");
    out_num(pid);
    out("\n");

    fd = open("/sys/power/state", O_WRONLY);
    if (fd < 0) {
        out("g8-write-open-fail errno=");
        out_num(errno);
        out("\n");
        return 1;
    }
    n = write(fd, "mem", 3);
    if (n != 3) {
        out("g8-write-fail n=");
        out_num(n);
        out(" errno=");
        out_num(errno);
        out("\n");
        (void)close(fd);
        return 1;
    }
    (void)close(fd);

    out("g8-resumed ts=");
    out_num((long)time(0));
    out(" pid=");
    out_num((int)getpid());
    out("\n");
    out("g8-done\n");

    /* 第二段：走 evdev 电源键（C6EVIOCINJECT 注入 KEY_POWER），验证
     * "按键 → 挂起 → 恢复"和 /sys/power/state 是同一条内核路径。 */
    {
        struct input_event {
            long sec;
            long usec;
            unsigned short type;
            unsigned short code;
            int value;
        } ev;
        int dfd;

        out("g8-key-arming\n");
        dfd = open("/dev/input/event0", O_WRONLY);
        if (dfd < 0) {
            out("g8-key-open-fail errno=");
            out_num(errno);
            out("\n");
            return 1;
        }
        ev.sec = 0;
        ev.usec = 0;
        ev.type = 1;              /* EV_KEY */
        ev.code = 116;            /* KEY_POWER */
        ev.value = 1;
        if (ioctl(dfd, 0x401845f0ul, &ev) != 0) {   /* C6EVIOCINJECT */
            out("g8-key-inject-fail errno=");
            out_num(errno);
            out("\n");
            (void)close(dfd);
            return 1;
        }
        (void)close(dfd);
        out("g8-key-resumed ts=");
        out_num((long)time(0));
        out(" pid=");
        out_num((int)getpid());
        out("\n");
    }
    out("g8-key-done\n");
    return 0;
}
