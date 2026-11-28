/* tests/wl_keyprobe.c —— G5 输入隔离探针（最小的自包含 Wayland 客户端）。
 *
 * 为什么需要它：D.24–D.32 已经证明"内核 i8042 → evdev → c6wl → 客户端"这一段
 * 在 Chrome 上收不到反应，但 Chrome 内部不可观测。这里换一个**我们自己的**
 * 客户端走同一套协议：如果它能收到 wl_keyboard.key 并把屏幕刷绿，就说明
 * 合成器/内核这一段是好的，问题只在 Chrome 侧；反过来就能直接在本项目里修。
 *
 * 行为（全程只用一个进程，自己 fork c6wl，绕开 busybox 不工作的后台任务）：
 *   1) fork → exec /usr/bin/c6wl（800x600，/dev/fb0，/dev/input/event0）
 *   2) 连 wayland-0，bind compositor/shm/seat/xdg_wm_base，并 get_keyboard
 *   3) 建 xdg toplevel，第一帧整屏红色 → 打印 keyprobe-ready
 *   4) 处理 wl_keyboard 事件：
 *        keymap   → 打印 keymap 大小
 *        enter    → 打印 keyprobe-enter
 *        key      → 打印 keyprobe-key code=<code> state=<state>
 *      收到 'a'(30) 按下 → 第二帧整屏绿色 + 打印 keyprobe-green
 *   5) 退出前 kill c6wl，打印 keyprobe-done
 *
 * 验收脚本（tools/check-linuxabi-g5-in.sh）看到 keyprobe-ready 后发 sendkey a，
 * 然后等 keyprobe-green：这条链通了，G5 的输入就只剩 Chrome 内部的问题。
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>
#include "../user/c6wl/wire.h"

#define OID_DISPLAY     1u
#define OID_REGISTRY    2u
#define OID_COMPOSITOR  3u
#define OID_SHM         4u
#define OID_SEAT        5u
#define OID_WM_BASE     6u
#define OID_SURFACE     7u
#define OID_XDG_SURFACE 8u
#define OID_TOPLEVEL    9u
#define OID_POOL        10u
#define OID_BUFFER      11u
#define OID_FRAME       12u
#define OID_KEYBOARD    13u

static int g_fd = -1;
static uint32_t g_w = 800u;
static uint32_t g_h = 600u;
static int g_configured;
static int g_frame_done;
static uint32_t *g_pix;

static void say(const char *s)
{
    printf("%s\n", s);
}

static void die(const char *m)
{
    printf("keyprobe-err=%s:%s\n", m, strerror(errno));
    exit(2);
}

static void put_u32(uint8_t *b, size_t *o, uint32_t v)
{
    memcpy(b + *o, &v, 4u);
    *o += 4u;
}

static void put_str(uint8_t *b, size_t *o, const char *s)
{
    uint32_t n = (uint32_t)strlen(s) + 1u;
    size_t pad = (4u - (n & 3u)) & 3u;

    put_u32(b, o, n);
    memcpy(b + *o, s, n);
    *o += n;
    memset(b + *o, 0, pad);
    *o += pad;
}

static void send_msg(uint32_t oid, uint16_t opcode, const void *body, size_t n)
{
    uint8_t buf[WL_MAX_MSG];
    uint32_t hdr[2];
    size_t total = 8u + n;
    size_t off = 0u;

    hdr[0] = oid;
    hdr[1] = wl_word((uint32_t)total, opcode);
    memcpy(buf, hdr, 8u);
    if (n != 0u) {
        memcpy(buf + 8u, body, n);
    }
    while (off < total) {
        ssize_t w = write(g_fd, buf + off, total - off);

        if (w <= 0) {
            if (errno == EINTR) {
                continue;
            }
            die("write");
        }
        off += (size_t)w;
    }
}

static void send_fd_msg(uint32_t oid, uint16_t opcode, const void *body,
                        size_t n, int fd)
{
    uint8_t buf[WL_MAX_MSG];
    uint32_t hdr[2];
    size_t total = 8u + n;
    struct iovec iov;
    struct msghdr mh;
    char cbuf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr *cm;

    hdr[0] = oid;
    hdr[1] = wl_word((uint32_t)total, opcode);
    memcpy(buf, hdr, 8u);
    memcpy(buf + 8u, body, n);
    memset(&mh, 0, sizeof(mh));
    iov.iov_base = buf;
    iov.iov_len = total;
    mh.msg_iov = &iov;
    mh.msg_iovlen = 1;
    mh.msg_control = cbuf;
    mh.msg_controllen = sizeof(cbuf);
    cm = CMSG_FIRSTHDR(&mh);
    cm->cmsg_level = SOL_SOCKET;
    cm->cmsg_type = SCM_RIGHTS;
    cm->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(cm), &fd, sizeof(int));
    if (sendmsg(g_fd, &mh, 0) < 0) {
        die("sendmsg");
    }
}

typedef struct {
    uint8_t b[WL_MAX_MSG];
    size_t n;
    size_t off;
} Rx;

static uint32_t r_u32(Rx *r)
{
    uint32_t v = 0;

    if (r->off + 4u <= r->n) {
        memcpy(&v, r->b + r->off, 4u);
    }
    r->off += 4u;
    return v;
}

static void r_str(Rx *r, char *s, size_t cap)
{
    uint32_t n = r_u32(r);
    size_t i;

    for (i = 0u; i + 1u < cap && i < n; i++) {
        char c = (char)r->b[r->off + i];

        if (c == 0) {
            break;
        }
        s[i] = c;
    }
    if (i < cap) {
        s[i] = 0;
    }
    s[cap - 1u] = 0;
    r->off += (n + 3u) & ~3u;
}

static void r_skip_array(Rx *r)
{
    uint32_t n = r_u32(r);

    r->off += (n + 3u) & ~3u;
}

static void paint(uint32_t color)
{
    uint32_t i;

    for (i = 0u; i < g_w * g_h; i++) {
        g_pix[i] = color;
    }
}

static void commit_frame(void)
{
    uint8_t b[64];
    size_t o;

    o = 0u;
    put_u32(b, &o, OID_BUFFER);
    put_u32(b, &o, 0u);
    put_u32(b, &o, 0u);
    send_msg(OID_SURFACE, 1u, b, o);              /* attach(buffer,0,0) */
    o = 0u;
    put_u32(b, &o, 0u);
    put_u32(b, &o, 0u);
    put_u32(b, &o, g_w);
    put_u32(b, &o, g_h);
    send_msg(OID_SURFACE, 2u, b, o);              /* damage(0,0,w,h) */
    o = 0u;
    put_u32(b, &o, OID_FRAME);
    send_msg(OID_SURFACE, 3u, b, o);              /* frame(new_id) */
    g_frame_done = 0;
    send_msg(OID_SURFACE, 6u, (const void *)0, 0u);   /* commit */
}

/* 校验 keymap fd 的内容：Chrome 静默丢键最可能是它拿到的 keymap 不能用。
 * 这里像 libwayland 一样把 fd 读出来，检查是不是自包含的 xkb_keymap。 */
static void check_keymap(int fd, uint32_t size)
{
    char head[512];
    ssize_t got;
    int bad = 0;

    if (fd < 0) {
        printf("keyprobe-keymap-bad reason=no-fd size=%u\n", (unsigned)size);
        return;
    }
    (void)lseek(fd, 0, SEEK_SET);
    got = read(fd, head, sizeof(head) - 1u);
    if (got <= 0) {
        printf("keyprobe-keymap-bad reason=read:%s size=%u\n", strerror(errno),
               (unsigned)size);
        return;
    }
    head[got] = '\0';
    if (strncmp(head, "xkb_keymap", 10) != 0) {
        bad = 1;
    }
    if (strstr(head, "xkb_symbols") == (char *)0) {
        bad = 1;
    }
    printf("keyprobe-keymap-%s bytes=%u size=%u head=%.32s\n",
           bad ? "bad" : "ok", (unsigned)got, (unsigned)size, head);
    if (!bad && (size_t)got < (size_t)size) {
        printf("keyprobe-keymap-truncated got=%u want=%u\n", (unsigned)got,
               (unsigned)size);
    }
}

/* 收一轮事件，返回 0 正常、-1 断开、30 表示收到 'a' 按下。want: 1 等 configure、2 等 frame。 */
static int pump(int want)
{
    for (;;) {
        uint8_t buf[WL_MAX_MSG * 2];
        struct iovec iov;
        struct msghdr mh;
        char cbuf[CMSG_SPACE(4 * sizeof(int))];
        struct cmsghdr *cm;
        ssize_t n;
        size_t off = 0u;
        int got_fd = -1;

        memset(&mh, 0, sizeof(mh));
        iov.iov_base = buf;
        iov.iov_len = sizeof(buf);
        mh.msg_iov = &iov;
        mh.msg_iovlen = 1;
        mh.msg_control = cbuf;
        mh.msg_controllen = sizeof(cbuf);
        n = recvmsg(g_fd, &mh, 0);
        if (n <= 0) {
            return -1;
        }
        /* keymap 会带一个 fd 过来；留下来交给 check_keymap() 读内容。 */
        for (cm = CMSG_FIRSTHDR(&mh); cm != (struct cmsghdr *)0;
             cm = CMSG_NXTHDR(&mh, cm)) {
            if (cm->cmsg_level == SOL_SOCKET && cm->cmsg_type == SCM_RIGHTS) {
                int got;

                memcpy(&got, CMSG_DATA(cm), sizeof(got));
                if (got_fd < 0) {
                    got_fd = got;
                } else {
                    close(got);
                }
            }
        }
        while (off + 8u <= (size_t)n) {
            uint32_t oid;
            uint32_t w;
            uint16_t op;
            size_t msz;
            Rx r;

            memcpy(&oid, buf + off, 4u);
            memcpy(&w, buf + off + 4u, 4u);
            op = (uint16_t)(w & 0xFFFFu);
            msz = (size_t)(w >> 16);
            if (msz < 8u || off + msz > (size_t)n) {
                break;
            }
            r.n = msz - 8u;
            r.off = 0u;
            memcpy(r.b, buf + off + 8u, r.n);
            off += msz;

            if (oid == OID_REGISTRY && op == 0u) {
                continue;
            }
            if (oid == OID_XDG_SURFACE && op == 0u) {         /* configure */
                uint32_t serial = r_u32(&r);
                uint8_t ab[8];
                size_t ao = 0u;

                put_u32(ab, &ao, serial);
                send_msg(OID_XDG_SURFACE, 4u, ab, ao);        /* ack_configure */
                g_configured = 1;
            } else if (oid == OID_FRAME && op == 0u) {        /* done */
                (void)r_u32(&r);
                g_frame_done = 1;
            } else if (oid == OID_KEYBOARD && op == 0u) {     /* keymap */
                uint32_t format = r_u32(&r);
                uint32_t size = r_u32(&r);

                printf("keyprobe-keymap format=%u size=%u\n",
                       (unsigned)format, (unsigned)size);
                check_keymap(got_fd, size);
                if (got_fd >= 0) {
                    close(got_fd);
                    got_fd = -1;
                }
            } else if (oid == OID_KEYBOARD && op == 1u) {     /* enter */
                uint32_t serial = r_u32(&r);
                uint32_t surf = r_u32(&r);

                r_skip_array(&r);
                printf("keyprobe-enter serial=%u surface=%u\n",
                       (unsigned)serial, (unsigned)surf);
            } else if (oid == OID_KEYBOARD && op == 2u) {     /* leave */
                say("keyprobe-leave");
            } else if (oid == OID_KEYBOARD && op == 3u) {     /* key */
                uint32_t serial = r_u32(&r);
                uint32_t time = r_u32(&r);
                uint32_t code = r_u32(&r);
                uint32_t state = r_u32(&r);

                printf("keyprobe-key serial=%u time=%u code=%u state=%u\n",
                       (unsigned)serial, (unsigned)time, (unsigned)code,
                       (unsigned)state);
                if (code == 30u && state == 1u) {
                    return 30;
                }
            } else if (oid == OID_KEYBOARD && op == 4u) {     /* modifiers */
                uint32_t s = r_u32(&r);
                uint32_t d = r_u32(&r);
                uint32_t l = r_u32(&r);
                uint32_t k = r_u32(&r);
                uint32_t g = r_u32(&r);

                printf("keyprobe-modifiers serial=%u dep=%u lat=%u lock=%u "
                       "group=%u\n", (unsigned)s, (unsigned)d, (unsigned)l,
                       (unsigned)k, (unsigned)g);
            }
        }
        if (got_fd >= 0) {
            close(got_fd);
        }
        if ((want == 1 && g_configured) || (want == 2 && g_frame_done)) {
            return 0;
        }
    }
}

static pid_t start_c6wl(void)
{
    pid_t pid = fork();

    if (pid == 0) {
        execl("/usr/bin/c6wl", "c6wl",
              "--socket=/run/user/0/wayland-0", "--fb=/dev/fb0",
              "--input=/dev/input/event0", "--width=800", "--height=600",
              (char *)0);
        _exit(127);
    }
    return pid;
}

static void bind_global(const char *iface, uint32_t name, uint32_t ver,
                        uint32_t new_id)
{
    uint8_t b[256];
    size_t o = 0u;

    put_u32(b, &o, name);
    put_str(b, &o, iface);
    put_u32(b, &o, ver);
    put_u32(b, &o, new_id);
    send_msg(OID_REGISTRY, 0u, b, o);                 /* registry.bind */
}

int main(void)
{
    struct sockaddr_un a;
    const char *sockpath = "/run/user/0/wayland-0";
    uint8_t b[512];
    size_t o;
    int mfd;
    int i;
    int got_a = 0;
    pid_t c6wl;
    int st = 0;

    setvbuf(stdout, (char *)0, _IONBF, 0u);
    say("keyprobe-start");
    c6wl = start_c6wl();
    if (c6wl < 0) {
        die("fork c6wl");
    }
    g_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (g_fd < 0) {
        die("socket");
    }
    memset(&a, 0, sizeof(a));
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, sockpath, sizeof(a.sun_path) - 1u);
    {
        int try;

        for (try = 0; try < 4000; try++) {
            if (connect(g_fd, (struct sockaddr *)&a, sizeof(a)) == 0) {
                break;
            }
            sched_yield();
        }
        if (try == 4000) {
            die("connect");
        }
    }
    say("keyprobe-connected");

    o = 0u;
    put_u32(b, &o, OID_REGISTRY);
    send_msg(OID_DISPLAY, 1u, b, o);                  /* get_registry */

    /* 收齐 global，按接口名 bind。 */
    {
        int got = 0;

        while (got < 5) {
            uint8_t buf[WL_MAX_MSG * 2];
            ssize_t n = recv(g_fd, buf, sizeof(buf), 0);
            size_t off = 0u;

            if (n <= 0) {
                die("recv globals");
            }
            while (off + 8u <= (size_t)n) {
                uint32_t oid;
                uint32_t w;
                uint16_t op;
                size_t msz;
                Rx r;
                char iface[128];
                uint32_t name;

                memcpy(&oid, buf + off, 4u);
                memcpy(&w, buf + off + 4u, 4u);
                op = (uint16_t)(w & 0xFFFFu);
                msz = (size_t)(w >> 16);
                if (msz < 8u || off + msz > (size_t)n) {
                    break;
                }
                r.n = msz - 8u;
                r.off = 0u;
                memcpy(r.b, buf + off + 8u, r.n);
                off += msz;
                if (oid != OID_REGISTRY || op != 0u) {
                    continue;
                }
                name = r_u32(&r);
                r_str(&r, iface, sizeof(iface));
                (void)r_u32(&r);                      /* version */
                if (!strcmp(iface, "wl_compositor")) {
                    bind_global(iface, name, 4u, OID_COMPOSITOR);
                    got++;
                } else if (!strcmp(iface, "wl_shm")) {
                    bind_global(iface, name, 1u, OID_SHM);
                    got++;
                } else if (!strcmp(iface, "wl_seat")) {
                    bind_global(iface, name, 5u, OID_SEAT);
                    got++;
                } else if (!strcmp(iface, "xdg_wm_base")) {
                    bind_global(iface, name, 2u, OID_WM_BASE);
                    got++;
                } else {
                    got++;
                }
            }
        }
    }
    say("keyprobe-bound");

    /* 键盘：seat.get_keyboard(new_id) */
    o = 0u;
    put_u32(b, &o, OID_KEYBOARD);
    send_msg(OID_SEAT, 1u, b, o);

    /* surface → xdg_surface → toplevel → commit（等 configure） */
    o = 0u;
    put_u32(b, &o, OID_SURFACE);
    send_msg(OID_COMPOSITOR, 0u, b, o);               /* create_surface */
    o = 0u;
    put_u32(b, &o, OID_XDG_SURFACE);
    put_u32(b, &o, OID_SURFACE);
    send_msg(OID_WM_BASE, 2u, b, o);                  /* get_xdg_surface */
    o = 0u;
    put_u32(b, &o, OID_TOPLEVEL);
    send_msg(OID_XDG_SURFACE, 1u, b, o);              /* get_toplevel */
    send_msg(OID_SURFACE, 6u, (const void *)0, 0u);   /* commit */
    if (pump(1) != 0) {
        die("configure");
    }
    say("keyprobe-window");

    /* shm pool + buffer（XRGB8888） */
    mfd = memfd_create("wl-keyprobe", 0);
    if (mfd < 0) {
        die("memfd");
    }
    if (ftruncate(mfd, (off_t)g_w * (off_t)g_h * 4) != 0) {
        die("ftruncate");
    }
    g_pix = mmap(NULL, (size_t)g_w * (size_t)g_h * 4u,
                 PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
    if (g_pix == MAP_FAILED) {
        die("mmap");
    }
    o = 0u;
    put_u32(b, &o, OID_POOL);
    put_u32(b, &o, g_w * g_h * 4u);
    send_fd_msg(OID_SHM, 0u, b, o, mfd);              /* create_pool */
    o = 0u;
    put_u32(b, &o, OID_BUFFER);
    put_u32(b, &o, 0u);
    put_u32(b, &o, g_w);
    put_u32(b, &o, g_h);
    put_u32(b, &o, g_w * 4u);
    put_u32(b, &o, WL_SHM_FORMAT_XRGB8888);
    send_msg(OID_POOL, 0u, b, o);                     /* create_buffer */

    /* 第一帧：整屏红，证明窗口已经上屏。 */
    paint(0x00ff0000u);
    commit_frame();
    if (pump(2) != 0) {
        die("frame done");
    }
    say("keyprobe-ready");

    /* 等按键：pump 会一直阻塞在 recvmsg 上，直到 sendkey 把事件送进来。 */
    for (i = 0; i < 1200; i++) {
        int rc = pump(0);

        if (rc < 0) {
            say("keyprobe-eof");
            break;
        }
        if (rc == 30) {
            got_a = 1;
            say("keyprobe-key-a");
            paint(0x0000ff00u);                       /* 整屏绿 */
            commit_frame();
            if (pump(2) == 0) {
                say("keyprobe-green");
            }
            break;
        }
    }
    if (got_a == 0) {
        say("keyprobe-timeout");
    }
    kill(c6wl, SIGKILL);
    (void)waitpid(c6wl, &st, 0);
    say("keyprobe-done");
    return got_a ? 0 : 1;
}
