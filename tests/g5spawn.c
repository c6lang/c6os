/* tests/g5spawn.c —— G5 验收用的最小启动器。
 *
 * 为什么需要它：busybox ash 的 `&` 后台任务在 c6os 上不工作（子 shell 会在
 * 建立阶段就 exit，见 docs/linux-abi-g5-wayland-gaps.md），而 G5 验收要求
 * c6wl（合成器）和 Chrome 同时跑。这里自己 fork()+exec，绕开 shell 的后台
 * 任务机制；fork+exec 本身是经过验证可用的（`sh -c '...'` 就靠它）。
 *
 * 行为：
 *   1) 自检 epoll 唤醒 + recvmsg（把内核问题和 Chrome 问题分开）
 *   2) gdk-pixbuf PNG 解码自检（rootfs 的 mime 数据库回归，见 D.18）
 *   3) fork → exec c6wl（Wayland 合成器，前台子进程）
 *   4) sleep 2 让 socket 就绪
 *   5) 打印 g5-ready（验收脚本看到它后开始 screendump）
 *   6) fork → exec Chrome（--ozone-platform=wayland，单进程模式）
 *   7) 等 Chrome 退出，打印 chrome-exit=<code>，kill c6wl，打印 g5-done
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <time.h>
#include <sys/wait.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/syscall.h>

static const char *kUrl =
    "data:text/html;base64,"
    "PGJvZHkgc3R5bGU9Im1hcmdpbjowO2JhY2tncm91bmQ6I2ZmMDAwMCI+PGgxIHN0eWxl"
    "PSJjb2xvcjojMDAwO2ZvbnQ6NzAwIDQ4cHggc2Fucy1zZXJpZjttYXJnaW46MCI+aGk8"
    "L2gxPjxzY3JpcHQ+YWRkRXZlbnRMaXN0ZW5lcigibW91c2Vkb3duIixlPT57ZG9jdW1l"
    "bnQudGl0bGU9IkNMSUNLLSIrZS5idXR0b247ZG9jdW1lbnQuYm9keS5zdHlsZS5iYWNr"
    "Z3JvdW5kPSIjMDAwMGZmIn0pO2RvY3VtZW50LnRpdGxlPSJSRUQtUEFHRS1PSyI7YWRk"
    "RXZlbnRMaXN0ZW5lcigia2V5ZG93biIsZT0+e2RvY3VtZW50LnRpdGxlPSJLRVktIitl"
    "LmtleTtkb2N1bWVudC5ib2R5LnN0eWxlLmJhY2tncm91bmQ9IiMwMGZmMDAifSk7PC9z"
    "Y3JpcHQ+PC9ib2R5Pg==";

/* 自检：复现 Chrome/libwayland 的等待机制 —— epoll 阻塞等 + recvmsg 收。
 * 子进程 sleep 200ms 后往 socketpair 写 24 字节；父进程先 epoll_wait（阻塞），
 * 被唤醒后 recvmsg。若这里卡住/收不到，就是内核的 epoll 唤醒或 recvmsg 路径
 * 有问题，而不是 Chrome 的问题。 */
static int self_test(void)
{
    int sv[2];
    int ep;
    pid_t pid;
    char buf[64];
    struct epoll_event ev;
    struct epoll_event out;
    struct iovec iov;
    struct msghdr mh;
    ssize_t n = -1;
    int rc;

    {
        struct timespec t1;
        struct timespec t2;
        struct timespec sl;
        long dms;

        clock_gettime(CLOCK_MONOTONIC, &t1);
        sl.tv_sec = 0;
        sl.tv_nsec = 100000000L;
        (void)nanosleep(&sl, NULL);
        clock_gettime(CLOCK_MONOTONIC, &t2);
        dms = (long)((t2.tv_sec - t1.tv_sec) * 1000L +
                     (t2.tv_nsec - t1.tv_nsec) / 1000000L);
        printf("selftest: mono_delta_ms=%ld (expect ~100) t1=%ld.%09ld\n",
               dms, (long)t1.tv_sec, (long)t1.tv_nsec);
    }
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
        printf("selftest: socketpair failed\n");
        return -1;
    }
    pid = fork();
    if (pid == 0) {
        struct timespec ts;

        close(sv[0]);
        ts.tv_sec = 0;
        ts.tv_nsec = 200000000L;
        (void)nanosleep(&ts, NULL);
        n = write(sv[1], "0123456789abcdef01234567", 24);
        printf("selftest: child wrote %d\n", (int)n);
        _exit(0);
    }
    close(sv[1]);
    ep = epoll_create1(0);
    ev.events = EPOLLIN;
    ev.data.fd = sv[0];
    if (ep < 0 || epoll_ctl(ep, EPOLL_CTL_ADD, sv[0], &ev) != 0) {
        printf("selftest: epoll setup failed\n");
        return -1;
    }
    memset(&out, 0, sizeof(out));
    rc = epoll_wait(ep, &out, 1, 3000);
    printf("selftest: epoll_wait=%d revents=%x\n", rc, (unsigned)out.events);
    memset(&mh, 0, sizeof(mh));
    iov.iov_base = buf;
    iov.iov_len = sizeof(buf);
    mh.msg_iov = &iov;
    mh.msg_iovlen = 1;
    n = recvmsg(sv[0], &mh, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
    printf("selftest: recvmsg=%d ctl=%llu\n", (int)n,
           (unsigned long long)mh.msg_controllen);
    (void)waitpid(pid, NULL, 0);
    close(sv[0]);
    close(ep);
    return (n == 24) ? 0 : -1;
}

/* gdk-pixbuf PNG 解码自检（D.18 回归）：
 * G5 的 Chrome 即使在 --ozone-platform=wayland 下也会初始化 GTK，GTK 从
 * libgtk 的 .gresource.gtk 段加载内置 PNG 图标，走 gdk-pixbuf。Alpine 的
 * gdk-pixbuf 编译时开了 GIO mime sniffing（libgdk_pixbuf 依赖
 * g_content_type_guess），选 loader 前要先由 GIO 认出 "image/png"；而
 * shared-mime-info 的编译产物 /usr/share/mime/magic 不在 apk 里（要靠
 * post-install trigger 生成）。rootfs 缺它时连合法 PNG 都报
 * "Unrecognized image file format"，GTK 图标断言直接 abort 掉 Chrome。
 * 这里每次启动先用 rootfs 自带的 thumbnailer 解一张真实 PNG，把这类
 * rootfs 打包回归在 G5 启动阶段就暴露出来（Makefile 的 CHROME_MARK 规则
 * 负责在构建时生成 mime 数据库）。 */
static void gprobe(void)
{
    static const char *icon =
        "/usr/share/icons/hicolor/16x16/apps/chromium.png";
    pid_t pid;
    int st = 0;

    if (access("/usr/bin/gdk-pixbuf-thumbnailer", X_OK) != 0 ||
        access(icon, R_OK) != 0) {
        printf("gprobe: thumbnailer/icon 不在 rootfs 里，跳过\n");
        return;
    }
    pid = fork();
    if (pid == 0) {
        execl("/usr/bin/gdk-pixbuf-thumbnailer", "gdk-pixbuf-thumbnailer",
              icon, "/tmp/gp.png", (char *)0);
        _exit(127);
    }
    if (pid < 0) {
        printf("gprobe: fork thumbnailer 失败\n");
        return;
    }
    (void)waitpid(pid, &st, 0);
    printf("gprobe: gdk-pixbuf png decode %s (exit=%d)\n",
           (WIFEXITED(st) && WEXITSTATUS(st) == 0) ? "ok" : "FAIL",
           WIFEXITED(st) ? WEXITSTATUS(st) : -1);
}

/* 起一个 c6wl（合成器）。返回子进程 pid，失败返回 -1。 */
static pid_t start_c6wl(void)
{
    pid_t pid = fork();

    if (pid == 0) {
        execl("/usr/bin/c6wl", "c6wl",
              "--socket=/run/user/0/wayland-0", "--fb=/dev/fb0",
              "--input=/dev/input/event0", "--width=800", "--height=600",
              (char *)0);
        perror("g5spawn: exec c6wl");
        _exit(127);
    }
    return pid;
}

/* 用真正的 libwayland 客户端（Alpine 的 wayland-info）验一遍握手：
 * 它 bind 全部 global 并打印。c6wl 目前只 accept 一个客户端，所以探完要
 * 重启 c6wl 再给 Chrome 用。 */
static void wl_probe(void)
{
    pid_t pid;
    int st = 0;

    if (access("/usr/bin/wayland-info", X_OK) != 0) {
        printf("wlprobe: wayland-info 不在 rootfs 里，跳过\n");
        return;
    }
    pid = fork();
    if (pid == 0) {
        execl("/usr/bin/wayland-info", "wayland-info", (char *)0);
        perror("g5spawn: exec wayland-info");
        _exit(127);
    }
    if (pid > 0) {
        (void)waitpid(pid, &st, 0);
        printf("wlprobe: wayland-info exit=%d\n",
               WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    }
}

int main(void)
{
    pid_t c6wl;
    pid_t chrome;
    int st = 0;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    (void)self_test();
    /* GTK 图标加载的前置条件：guest 里 gdk-pixbuf 能认出 PNG（D.18）。 */
    gprobe();
    /* 让内核每 5 秒 dump 一次全线程状态（私有 syscall 0x2c6，最多 12 次）：
     * Wayland 这条路上 Chrome 发完 get_registry+sync 就不再 bind，需要看
     * 稳定状态下每个线程到底卡在哪。 */
    (void)syscall(0x2c6, 0, 1, 0, 0, 0, 0);
    /* c6wl 自带的请求日志：打开后每个 Wayland 请求都会打到 stderr，
     * 用来确认 Chrome 到底走到了哪一步（registry.bind? shm? xdg?）。 */
    setenv("C6WL_DEBUG", "1", 1);

    c6wl = start_c6wl();
    if (c6wl < 0) {
        perror("g5spawn: fork c6wl");
        return 1;
    }
    printf("g5-compositor-up\n");

    sleep(2);
    wl_probe();
    /* 探针用掉了唯一的 accept 槽位：重启合成器再交给 Chrome。 */
    kill(c6wl, SIGKILL);
    (void)waitpid(c6wl, &st, 0);
    c6wl = start_c6wl();
    if (c6wl < 0) {
        perror("g5spawn: fork c6wl(2)");
        return 1;
    }
    sleep(1);
    printf("g5-ready\n");

    /* --app=<url> + --kiosk：只开一个全屏应用窗口，没有标签栏/NTP/profile
     * picker，是把"我们的页面"钉在屏幕上最省事的方式。HOME 必须指向一个
     * 可写目录（kScript 里 export HOME=/root）：HOME 不可写时 Chrome 会建出
     * "Profile error occurred" 窗口盖住应用窗口，页面照样加载、JS 照样跑，
     * 但屏幕上永远看不到它（D.20）。 */
    {
        static char app_arg[1024];

        (void)snprintf(app_arg, sizeof(app_arg), "--app=%s", kUrl);
        chrome = fork();
        if (chrome == 0) {
            /* libwayland 自带的消息级调试：Chrome 侧看到/发出每一条 Wayland
             * 消息都会打到 stderr，用来判断"回包是否被客户端正确解析"。 */
            setenv("WAYLAND_DEBUG", "1", 1);
            execl("/usr/lib/chromium/chromium", "chromium",
                  "--ozone-platform=wayland", "--no-sandbox",
                  app_arg,
                  "--single-process", "--in-process-gpu", "--no-zygote",
                  "--disable-gpu", "--disable-dev-shm-usage",
                  "--disable-breakpad", "--disable-crash-reporter",
                  "--no-first-run", "--no-default-browser-check",
                  "--profile-directory=Default",
                  "--user-data-dir=/tmp/chrome",
                  "--disk-cache-dir=/tmp/chrome/cache",
                  "--window-size=800,600",
                  "--enable-logging=stderr", "--v=1",
                  "--vmodule=ozone*=3,wayland*=3,wayland_event_source=3,event_source=3,*/ui/events/*=3,profile*=3",
                  (char *)0);
            perror("g5spawn: exec chrome");
            _exit(127);
        }
    }
    if (chrome < 0) {
        perror("g5spawn: fork chrome");
        kill(c6wl, SIGKILL);
        return 1;
    }

    if (waitpid(chrome, &st, 0) == chrome) {
        printf("chrome-exit=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    } else {
        printf("chrome-exit=wait-failed\n");
    }
    kill(c6wl, SIGKILL);
    (void)waitpid(c6wl, &st, 0);
    printf("g5-done\n");
    return 0;
}
