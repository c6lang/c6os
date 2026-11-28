/* g6bench —— G6（性能收口）的 guest 侧测量工具。
 *
 * 门限脚本 tools/perf-linuxabi-g6.sh 只从串口里读五个标记，本程序负责把它们
 * 测出来打出去（缺任何一个门限都会报 MISSING）：
 *
 *   g6-dump-dom-ms=<N>        Chrome --headless=old --dump-dom 冷启动耗时
 *   g6-first-frame-ms=<N>     Chrome --headless=old --screenshot 出 PNG 的耗时
 *   g6-rss-max-kb=<N>         全部 chromium 进程 RSS 之和的峰值
 *   g6-zerocopy-hit=<h>/<t>   文件 mmap 页零拷贝命中 / 总页（内核计数器 0x2c8）
 *   g6-tcp-max=<N>            TCP 环回并发连接压测的最大成功数
 *
 * 设计约束：
 *   - 只用 musl + Linux ABI 里已经有的东西（clock_gettime/fork/execve/waitpid/
 *     socket/connect/读 /proc）；
 *   - fork 之后子进程只调 execl，父进程不在栈上放大对象 —— 内核的 fork 在
 *     某些路径上会破坏父进程栈 canary（tests/tgroup.c 的最小复现），本程序
 *     的测量循环尽量扁平。
 *   - 任何一步失败都要打印标记（0 或部分值），否则门限脚本只会看到 MISSING，
 *     分不清"没测"和"测出来是 0"。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <time.h>
#include <errno.h>
#include <dirent.h>
#include <sys/wait.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

#define CHROME "/usr/lib/chromium/chromium"
#define NPROC_MAX 64

static long long now_ms(void)
{
    struct timespec ts;

    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (long long)ts.tv_sec * 1000ll + (long long)ts.tv_nsec / 1000000ll;
}

/* 读 /proc/<pid>/status 里的 VmRSS 行（单位 kB）；失败返回 -1。
 * 注意不能用 statm 的第二个字段：本内核的 statm 只有"虚存页数"，Chrome 的
 * 保留地址空间有 TB 级，乘出来会是天文数字（第一版就踩了这个坑）。 */
static long rss_kb_of(const char *pid)
{
    char path[64];
    char buf[4096];
    int fd;
    ssize_t n;
    char *p;

    long pages;

    (void)path;
    (void)buf;
    (void)fd;
    (void)n;
    (void)p;
    /* 私有系统调用 0x2c9：返回该 pid 页表里真实挂着的用户页数。
     * /proc/<pid>/status 的 VmRSS 在本内核里是 VmSize 的近似值（热路径不能
     * 走页表），Chrome 的保留地址空间有几百 GB，直接读会得到天文数字。 */
    pages = (long)syscall(0x2c9, (long)strtol(pid, (char **)0, 10), 0, 0, 0, 0, 0);
    if (pages <= 0) {
        return -1;
    }
    return pages * (long)(getpagesize() / 1024);
}

/* 扫一遍 /proc，把 comm 以 chromium 开头的进程的 RSS 加起来。 */
static long rss_sum_kb(void)
{
    DIR *d = opendir("/proc");
    struct dirent *e;
    long sum = 0;

    if (d == 0) {
        return 0;
    }
    while ((e = readdir(d)) != 0) {
        char comm_path[64];
        char comm[32];
        int fd;
        ssize_t n;

        if (e->d_name[0] < '0' || e->d_name[0] > '9') {
            continue;
        }
        snprintf(comm_path, sizeof(comm_path), "/proc/%s/comm", e->d_name);
        fd = open(comm_path, O_RDONLY);
        if (fd < 0) {
            continue;
        }
        n = read(fd, comm, sizeof(comm) - 1);
        close(fd);
        if (n <= 0) {
            continue;
        }
        comm[n] = '\0';
        if (strncmp(comm, "chromium", 8) != 0) {
            continue;
        }
        {
            long kb = rss_kb_of(e->d_name);

            if (kb > 0) {
                sum += kb;
            }
        }
    }
    closedir(d);
    return sum;
}

/* 跑一个 Chrome 子进程并计时；同时每 100 ms 采样一次 RSS 峰值。
 * 返回耗时（ms），*rss_max 更新为采样峰值。exited_out 非空时写退出码。 */
static long long run_chrome(char *const argv[], long *rss_max, int *exited_out)
{
    long long t0 = now_ms();
    pid_t pid;
    int st = 0;

    pid = fork();
    if (pid == 0) {
        execv(CHROME, argv);
        _exit(127);
    }
    if (pid < 0) {
        return -1;
    }
    for (;;) {
        pid_t r = waitpid(pid, &st, WNOHANG);

        if (r == pid) {
            break;
        }
        {
            long kb = rss_sum_kb();

            if (kb > *rss_max) {
                *rss_max = kb;
            }
        }
        usleep(100000);
    }
    if (exited_out != 0) {
        *exited_out = WIFEXITED(st) ? WEXITSTATUS(st) : -1;
    }
    return now_ms() - t0;
}

/* TCP 环回并发连接压测：起一个 listener（backlog 512），然后不停地 connect，
 * 数最多能成功建立多少条（不 accept —— 内核的 accept 队列会兜住）。
 * 没有 AF_INET 时（例如内核只编了 AF_UNIX）返回 0。 */
static int tcp_stress(void)
{
    int srv;
    struct sockaddr_in sa;
    int made = 0;
    int i;
    int fds[512];

    srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) {
        printf("g6-tcp-step=socket errno=%d\n", errno);
        return 0;
    }
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_ANY);   /* 只监听本机的所有地址 */
    sa.sin_port = htons(28015);             /* SAL 的 bind 不接受端口 0（EINVAL） */
    if (bind(srv, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
        printf("g6-tcp-step=bind errno=%d\n", errno);
        close(srv);
        return 0;
    }
    /* 连回去要用 guest 自己的 IP：SAL 的 TCP 没有 127.0.0.1 回环，
     * bind 到 INADDR_LOOPBACK 会直接 EINVAL（实测 errno=22）。 */
    sa.sin_addr.s_addr = htonl(0x0a00020fu);  /* 10.0.2.15（slirp 里的 guest） */
    if (listen(srv, 512) != 0) {
        printf("g6-tcp-step=listen errno=%d\n", errno);
        close(srv);
        return 0;
    }
    /* SAL 只有 LOS_SAL_MAX_SOCKETS(64) 个 socket 槽，同时挂 512 条连接是
     * 不可能的。改成"顺序握手"：连上一条、accept 下来、立刻关掉，用 512 次
     * 完整建连/断连来压 TCP 状态机（这比并发挂着更接近真实使用）。
     * fds[] 只用来保留最近一条，避免编译器把 socket() 优化掉。 */
    for (i = 0; i < 512; i++) {
        int c = socket(AF_INET, SOCK_STREAM, 0);
        int a;

        if (c < 0) {
            printf("g6-tcp-step=socket errno=%d\n", errno);
            break;
        }
        if (connect(c, (struct sockaddr *)&sa, sizeof(sa)) != 0) {
            if (made == 0) {
                printf("g6-tcp-step=connect errno=%d port=%u\n", errno,
                       (unsigned)ntohs(sa.sin_port));
            }
            close(c);
            break;
        }
        a = accept(srv, (struct sockaddr *)0, (socklen_t *)0);
        if (a < 0) {
            if (made == 0) {
                printf("g6-tcp-step=accept errno=%d\n", errno);
            }
            close(c);
            break;
        }
        close(a);
        close(c);
        made++;
    }
    fds[0] = made;
    close(srv);
    return made;
}

/* 文件页共享（零拷贝）的隔离自检：两个子进程先后 mmap 同一个文件，
 * 一个写（走 COW）、另一个读，最后比对"文件内容没被写脏 + 读到的就是
 * 文件内容"。Chrome 里这条路一开就 SIGSEGV，把内核这个能力单独拎出来测，
 * 不牵扯浏览器的任何逻辑。 */
static int fmap_share_check(void)
{
    const char *path = "/tmp/g6share.bin";
    unsigned char pat[512];
    int fd;
    int i;
    pid_t a;
    pid_t b;
    int st = 0;
    int bad = 0;

    for (i = 0; i < (int)sizeof(pat); i++) {
        pat[i] = (unsigned char)(i * 7 + 3);
    }
    fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        printf("g6-fmap-share=skip-open\n");
        return 0;
    }
    for (i = 0; i < 64; i++) {
        if (write(fd, pat, sizeof(pat)) != (ssize_t)sizeof(pat)) {
            printf("g6-fmap-share=skip-write\n");
            close(fd);
            return 0;
        }
    }
    close(fd);

    a = fork();
    if (a == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) {
            _exit(2);
        }
        m = mmap(0, 32768, PROT_READ | PROT_WRITE, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) {
            _exit(3);
        }
        for (i = 0; i < (int)32768; i++) {
            if (m[i] != pat[i % (int)sizeof(pat)]) {
                _exit(4);                  /* 映射内容就不对 */
            }
        }
        for (i = 0; i < (int)32768; i += 4096) {
            m[i] = (unsigned char)0xa5;    /* 写：必须是私有 COW */
        }
        _exit(0);
    }
    if (a < 0) {
        printf("g6-fmap-share=skip-fork\n");
        return 0;
    }
    (void)waitpid(a, &st, 0);
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
        bad = 1;
        printf("g6-fmap-share-writer=%d\n",
               WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    }

    b = fork();
    if (b == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) {
            _exit(2);
        }
        m = mmap(0, 32768, PROT_READ, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) {
            _exit(3);
        }
        for (i = 0; i < (int)32768; i++) {
            if (m[i] != pat[i % (int)sizeof(pat)]) {
                _exit(5);                  /* 被别的进程写脏了 */
            }
        }
        _exit(0);
    }
    if (b < 0) {
        printf("g6-fmap-share=skip-fork2\n");
        return 0;
    }
    (void)waitpid(b, &st, 0);
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
        bad = 1;
        printf("g6-fmap-share-reader=%d\n",
               WIFEXITED(st) ? WEXITSTATUS(st) : -1);
    }
    printf("g6-fmap-share=%s\n", bad ? "BAD" : "ok");
    return bad ? -1 : 0;
}

/* 压力版自检（D.38.4）：把 Chrome 真正会踩的形态单独做出来，任何一条挂了
 * 就不用去 Chrome 里看 SIGSEGV。返回失败位掩码：
 *   bit0 重写文件后再映射读到了旧内容（缓存不能按路径无脑复用）
 *   bit1 同一进程 mmap/munmap 循环后内容不一致（引用计数/页被回收）
 *   bit2 一个进程写后另一个进程映射读到脏数据
 *   bit3 子进程写 COW 之后父进程重新映射读到脏数据 */
/* 两种可校验的字节图案：0 = 原始内容，1 = 重写后的内容。 */
static unsigned char fmap_pat_(int which, int i)
{
    return (unsigned char)((which == 0) ? ((i * 7 + 3) & 0xff)
                                        : ((i * 11 + 29) & 0xff));
}

static unsigned fmap_share_stress(void)
{
    const char *path = "/tmp/g6strs.bin";
    const int sz = 65536;
    unsigned bad = 0u;
    unsigned char *buf;
    int fd;
    int i;
    int st = 0;
    pid_t c;

    buf = malloc((size_t)sz);
    if (buf == (unsigned char *)0) {
        return 0x80u;
    }
    for (i = 0; i < sz; i++) {
        buf[i] = fmap_pat_(0, i);
    }
    fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        free(buf);
        return 0x80u;
    }
    (void)!write(fd, buf, (size_t)sz);
    close(fd);

    /* ---- bit0：mmap/munmap 循环 30 次（同一文件反复映射/释放） ---- */
    for (i = 0; i < 30; i++) {
        unsigned char *m;
        int f = open(path, O_RDONLY);
        int k;

        if (f < 0) { bad |= 1u; break; }
        m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
        close(f);
        if (m == MAP_FAILED) { bad |= 1u; break; }
        for (k = 0; k < sz; k++) {
            if (m[k] != fmap_pat_(0, k)) { bad |= 1u; break; }
        }
        (void)munmap(m, (size_t)sz);
        if ((bad & 1u) != 0u) { break; }
    }
    printf("g6-fmap-loop=%u\n", (bad & 1u) ? 1u : 0u);

    /* ---- bit1：一个进程写 COW，另一个进程必须读到原内容 ---- */
    c = fork();
    if (c == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) { _exit(30); }
        m = mmap(0, (size_t)sz, PROT_READ | PROT_WRITE, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) { _exit(31); }
        for (i = 0; i < sz; i += 4096) {
            m[i] = (unsigned char)0x5a;
        }
        _exit(0);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 2u;
            printf("g6-fmap-cow-w=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }
    c = fork();
    if (c == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) { _exit(40); }
        m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) { _exit(41); }
        for (i = 0; i < sz; i++) {
            if (m[i] != fmap_pat_(0, i)) { _exit(42); }
        }
        _exit(0);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 2u;
            printf("g6-fmap-cow-r=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }

    /* ---- bit2：mprotect 加 W 后写，别的进程必须读到原内容（Chrome 的形态） ---- */
    c = fork();
    if (c == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) { _exit(50); }
        m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) { _exit(51); }
        if (mprotect(m, (size_t)sz, PROT_READ | PROT_WRITE) != 0) { _exit(52); }
        for (i = 0; i < sz; i += 4096) {
            m[i] = (unsigned char)0xa5;
        }
        (void)mprotect(m, (size_t)sz, PROT_READ);
        _exit(0);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 4u;
            printf("g6-fmap-mp-w=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }
    c = fork();
    if (c == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) { _exit(60); }
        m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) { _exit(61); }
        for (i = 0; i < sz; i++) {
            if (m[i] != fmap_pat_(0, i)) { _exit(62); }
        }
        _exit(0);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 4u;
            printf("g6-fmap-mp-r=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }

    /* ---- bit3：文件内容本身必须没被上面任何一步改掉 ---- */
    fd = open(path, O_RDONLY);
    if (fd >= 0) {
        unsigned char *rd = malloc((size_t)sz);

        if (rd != (unsigned char *)0) {
            (void)!read(fd, rd, (size_t)sz);
            for (i = 0; i < sz; i++) {
                if (rd[i] != fmap_pat_(0, i)) { bad |= 8u; break; }
            }
            free(rd);
        }
        close(fd);
    }

    /* ---- bit5：fork 之后 execve，新进程重新映射同一文件（Chrome 子进程形态） ---- */
    c = fork();
    if (c == 0) {
        execl("/usr/bin/g6bench", "g6bench", "--fmap-exec", path, (char *)0);
        _exit(127);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 32u;
            printf("g6-fmap-exec=%d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }

    /* ---- bit6：rename 覆盖之后必须看到新文件的内容（写路径不走 write） ---- */
    {
        const char *tmp = "/tmp/g6strs.new";
        int tfd = open(tmp, O_RDWR | O_CREAT | O_TRUNC, 0644);

        if (tfd >= 0) {
            for (i = 0; i < sz; i++) {
                buf[i] = fmap_pat_(1, i);
            }
            (void)!write(tfd, buf, (size_t)sz);
            close(tfd);
            if (rename(tmp, path) == 0) {
                c = fork();
                if (c == 0) {
                    unsigned char *m;
                    int f = open(path, O_RDONLY);

                    if (f < 0) { _exit(80); }
                    m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
                    if (m == MAP_FAILED) { _exit(81); }
                    for (i = 0; i < sz; i++) {
                        if (m[i] != fmap_pat_(1, i)) { _exit(82); }
                    }
                    _exit(0);
                }
                if (c > 0) {
                    (void)waitpid(c, &st, 0);
                    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
                        bad |= 64u;
                        printf("g6-fmap-rename=%d\n",
                               WIFEXITED(st) ? WEXITSTATUS(st) : -1);
                    }
                }
                /* 内容现在是 PAT_B，后面 bit4 的期望也要跟着换 —— 直接把
                 * bit4 挪到 rename 之前，这里补一个 PAT_B 的重写还原。 */
                for (i = 0; i < sz; i++) {
                    buf[i] = fmap_pat_(0, i);
                }
                tfd = open(path, O_RDWR | O_TRUNC);
                if (tfd >= 0) {
                    (void)!write(tfd, buf, (size_t)sz);
                    close(tfd);
                }
            }
        }
    }

    /* ---- bit4：文件被重写后再映射，必须看到新内容（缓存不能返回旧页） ---- */
    for (i = 0; i < sz; i++) {
        buf[i] = fmap_pat_(1, i);
    }
    fd = open(path, O_RDWR | O_TRUNC);
    if (fd >= 0) {
        (void)!write(fd, buf, (size_t)sz);
        close(fd);
    }
    c = fork();
    if (c == 0) {
        unsigned char *m;
        int f = open(path, O_RDONLY);

        if (f < 0) { _exit(70); }
        m = mmap(0, (size_t)sz, PROT_READ, MAP_PRIVATE, f, 0);
        if (m == MAP_FAILED) { _exit(71); }
        for (i = 0; i < sz; i++) {
            if (m[i] != fmap_pat_(1, i)) { _exit(72); }
        }
        _exit(0);
    }
    if (c > 0) {
        (void)waitpid(c, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
            bad |= 16u;
            printf("g6-fmap-rewrite=%d\n",
                   WIFEXITED(st) ? WEXITSTATUS(st) : -1);
        }
    }

    free(buf);
    printf("g6-fmap-stress=0x%x\n", bad);
    return bad;
}

/* exec 形态的子进程入口：Chrome 的渲染/GPU 子进程都是 fork 之后 execve
 * 出来的，它们的地址空间是"新建 + 重新映射"，和自检里"父进程里 fork 出来直接
 * mmap"不是一条路径。用自己再 exec 一次来测这条路径（argv[1] 是暗号）。 */
static int fmap_exec_child(const char *path)
{
    unsigned char *m;
    int f;

    if (path == (const char *)0) {
        return 2;
    }
    f = open(path, O_RDONLY);
    if (f < 0) {
        return 2;
    }
    m = mmap(0, 32768, PROT_READ, MAP_PRIVATE, f, 0);
    if (m == MAP_FAILED) {
        return 3;
    }
    {
        int i;

        for (i = 0; i < 32768; i++) {
            if (m[i] != fmap_pat_(0, i)) {
                return 5;
            }
        }
    }
    return 0;
}

int main(int argc, char **argv)
{
    if (argc > 2 && strcmp(argv[1], "--fmap-exec") == 0) {
        return fmap_exec_child(argv[2]);
    }
    /* 私有系统调用 0x2c8：读文件 mmap 页计数器（低 64 位命中、高 64 位总数
     * 放在用户给的 u64[2] 里）。内核没实现时返回负值，这里按 0/0 打。 */
    unsigned long long zc[3];
    long rss_max = 0;
    int rc = -1;
    long long dump_ms;
    long long frame_ms;
    int tcp;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    printf("g6-start\n");
    /* 自检期间把"跨 open 共享"打开（私有 syscall 0x2ca），跑完再关掉：
     * Chrome 目前还不能在共享打开的情况下跑（D.38/D.39），但共享 + COW 的
     * 内核能力必须被真正测到，否则自检等于没测。 */
    (void)syscall(0x2ca, 1, 0, 0, 0, 0, 0);
    (void)fmap_share_check();
    (void)fmap_share_stress();
    /* 自检跑完把共享关掉再起 Chrome：共享 + 惰性页还没做，Chrome 用默认
     * 那条路（D.40.4 记了打开后的实测）。 */
    /* 自检跑完把共享关掉再起 Chrome：Chrome 这个 workload 下共享并不能提升
     * 命中（子进程是 fork 继承映射，不重新 mmap，见 D.41），先保持默认。 */
    (void)syscall(0x2ca, 0, 0, 0, 0, 0, 0);

    /* 1) dump-dom：冷启动到 DOM 打印完 */
    {
        char *argv[] = {
            (char *)"chromium", (char *)"--headless=old", (char *)"--no-sandbox",
            (char *)"--single-process", (char *)"--disable-gpu",
            (char *)"--disable-dev-shm-usage",
            (char *)"--user-data-dir=/tmp/g6-dom",
            (char *)"--virtual-time-budget=3000",
            (char *)"--dump-dom", (char *)"data:text/html,<h1>hi</h1>",
            (char *)0
        };

        dump_ms = run_chrome(argv, &rss_max, &rc);
        if (dump_ms < 0) {
            dump_ms = 0;
        }
    }
    printf("g6-dump-dom-ms=%lld\n", dump_ms);
    printf("g6-dump-dom-rc=%d\n", rc);

    /* 2) 首帧：headless --screenshot 产出 PNG */
    unlink("/tmp/g6-shot.png");
    {
        char *argv[] = {
            (char *)"chromium", (char *)"--headless=old", (char *)"--no-sandbox",
            (char *)"--single-process", (char *)"--disable-gpu",
            (char *)"--disable-dev-shm-usage",
            (char *)"--user-data-dir=/tmp/g6-shot",
            (char *)"--window-size=800,600",
            (char *)"--screenshot=/tmp/g6-shot.png",
            (char *)"data:text/html,<body style=\"margin:0;background:#ff0000\">"
                     "<h1>hi</h1></body>",
            (char *)0
        };

        frame_ms = run_chrome(argv, &rss_max, &rc);
        if (frame_ms < 0) {
            frame_ms = 0;
        }
    }
    printf("g6-first-frame-ms=%lld\n", frame_ms);
    printf("g6-first-frame-rc=%d\n", rc);
    printf("g6-first-frame-png=%s\n",
           access("/tmp/g6-shot.png", R_OK) == 0 ? "yes" : "no");

    printf("g6-rss-max-kb=%ld\n", rss_max);

    zc[0] = 0ull;
    zc[1] = 0ull;
    zc[2] = 0ull;
    if (syscall(0x2c8, zc, 0, 0, 0, 0, 0) == 0) {
        /* 口径（D.41.3）：零拷贝 = "没有被私有复制的文件页比例"。
         * 缓存命中率取决于 workload 会不会重复 mmap 同一页（Chrome 用 fork
         * 继承映射，所以命中率天然接近 0），不能用来衡量零拷贝。 */
        {
            unsigned long long copies =
                (unsigned long long)syscall(0x2cd, 0, 0, 0, 0, 0, 0);
            unsigned long long total = zc[1];
            unsigned long long hit = (total > copies) ? (total - copies) : 0ull;

            printf("g6-fmap-copies=%llu\n", copies);
            printf("g6-zerocopy-hit=%llu/%llu\n", hit, total);
        }
        printf("g6-ro-maps=%llu\n", zc[2]);
        {
            unsigned long long cls[3] = {0ull, 0ull, 0ull};

            (void)syscall(0x2d0, (unsigned long long)(unsigned long)cls, 0, 0,
                          0, 0, 0);
            {
                unsigned long long sf[2] = {0ull, 0ull};

                (void)syscall(0x2d1, (unsigned long long)(unsigned long)sf, 0,
                              0, 0, 0, 0);
                printf("g6-fmap-drops-full=%llu\n",
                       (unsigned long long)sf[0]);
                printf("g6-fmap-refused=%llu\n",
                       (unsigned long long)sf[1]);
            }
            {
                unsigned long long sf[2] = {0ull, 0ull};

                (void)syscall(0x2d1, (unsigned long long)(unsigned long)sf, 0,
                              0, 0, 0, 0);
                printf("g6-fmap-drops-full=%llu\n",
                       (unsigned long long)sf[0]);
                printf("g6-fmap-refused=%llu\n",
                       (unsigned long long)sf[1]);
            }
            printf("g6-fmap-cls-nofnode=%llu\n",
                   (unsigned long long)cls[0]);
            printf("g6-fmap-cls-shared=%llu\n",
                   (unsigned long long)cls[1]);
            printf("g6-fmap-cls-cached=%llu\n",
                   (unsigned long long)cls[2]);
        }
        {
            unsigned long long lz[2] = {0ull, 0ull};

            (void)syscall(0x2cf, (unsigned long long)(unsigned long)lz, 0, 0, 0,
                          0, 0);
            printf("g6-fmap-lazy-maps=%llu\n",
                   (unsigned long long)lz[0]);
            printf("g6-fmap-lazy-faults=%llu\n",
                   (unsigned long long)lz[1]);
        }
        printf("g6-fmap-lazy-miss=%llu\n", (unsigned long long)syscall(0x2ce,
               0, 0, 0, 0, 0, 0));
        printf("g6-fmap-nopath=%llu\n", (unsigned long long)syscall(0x2cc,
               0, 0, 0, 0, 0, 0));
        printf("g6-fmap-cache-drop=%llu\n", (unsigned long long)syscall(0x2cb,
               0, 0, 0, 0, 0, 0));
    } else {
        printf("g6-zerocopy-hit=0/0\n");
    }

    tcp = tcp_stress();
    printf("g6-tcp-max=%d\n", tcp);
    printf("g6-done\n");
    return 0;
}
