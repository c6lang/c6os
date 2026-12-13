/* tests/linux/wl_input_demo.c —— 交互式 Wayland 客户端（自包含 wire，不链接 libwayland）
 *
 * 与 tests/linux/wl_demo.c 的区别，也是这个程序存在的唯一理由：wl_demo 只
 * bind `wl_seat`，从不 `get_pointer`/`get_keyboard`，所以服务端没有 pointer
 * 资源可以投递，输入只能证明到"页面 → 层队列"。这个客户端 **真的消费输入**：
 *
 *   socket/connect -> registry -> bind wl_compositor/wl_shm/wl_seat(v5)/xdg_wm_base
 *   -> wl_seat.get_pointer + wl_seat.get_keyboard
 *   -> create_surface/get_xdg_surface/get_toplevel/commit -> configure/ack
 *   -> memfd + shm pool + buffer -> 背景帧 commit（映射窗口，拿到 focus）
 *   -> recv 循环：wl_pointer.enter/motion 把方块画到 **该指针坐标** 并 commit；
 *      wl_pointer.button / wl_keyboard.key 各记一次
 *   -> 累计 3 个 pointer motion 后 wl_display.sync，收到 callback.done 就 exit 0
 * 退出码：2 socket / 3 connect / 4 registry / 5 configure / 6 shm / 7 send /
 * 8 对端断开 / 9 服务端报错 / 10 等待预算用尽。
 *
 * 没有 printf：musl 的 %-格式化在 direct 后端上是 reason-4 trap
 * （docs/wasm-gui-w4-lift-findings.md §5），一次 dprintf("%s") 就把进程打死、
 * 且一个字都出不来。所以失败只用 **退出码** 说话：
 *
 *   2 socket    3 connect   4 registry   5 configure   6 shm/mmap
 *   7 write/sendmsg          8 对端断开（recv 回 0）  9 display error
 *
 * 用法：wl_input_demo --socket=/run/user/0/wayland-0 [--width=160 --height=160]
 *
 * 画的东西（测试要能直接量）：深灰底 0x00202020，20x20 纯绿 0x0000ff00 方块，
 * 方块左上角 = 指针坐标（按 16.16 定点解码后取整，clamp 到缓冲区里）。
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include "../../user/c6wl/wire.h"

#define BG_COLOR 0x00202020u
#define FG_COLOR 0x0000ff00u
#define BLOCK    20

/* 客户端选的 id（与 wl_demo 同风格：服务端接受客户端给的 id）。 */
enum {
    ID_DISPLAY = 1, ID_REGISTRY = 2, ID_COMPOSITOR = 3, ID_SHM = 4,
    ID_SEAT = 5, ID_XDG_WM = 6, ID_SURFACE = 7, ID_XDG_SURFACE = 8,
    ID_TOPLEVEL = 9, ID_POOL = 10, ID_BUFFER = 11, ID_POINTER = 12,
    ID_KEYBOARD = 13, ID_SYNC = 14,
};

static int g_fd = -1;
static int g_w = 160, g_h = 160;
static uint32_t *g_pix;
static int g_configured;
static int g_px, g_py;            /* 方块左上角（guest 像素坐标） */
static int g_motions, g_buttons, g_keys;
static int g_sync_sent, g_sync_done;
static int g_rounds;              /* 交替 poll / 阻塞 recv 的节拍 */
/* 自缚的预算：等待轮数用完就带原因退出，而不是永远卡在等待里。 一轮 = 一次
 * poll(120 ms) 或一次阻塞 recv；正常握手只用几十轮（每轮都会跑一次 pump，
 * 服务端就在那里被驱动）。 没有这个上限，一个不再应答的服务端会让本进程永远
 * 等下去——在 node harness 里那会把整个测试挂死。 */
#define WAIT_BUDGET 60000
static int g_waits;

static void fail(int code) { _exit(code); }

static void put_u32(uint8_t *b, size_t *o, uint32_t v)
{
    memcpy(b + *o, &v, 4u);
    *o += 4u;
}

static void put_str(uint8_t *b, size_t *o, const char *s)
{
    /* Wayland 协议：长度包含结尾 NUL，数据带 NUL 后按 4 字节对齐。 */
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
    size_t off = 0;

    hdr[0] = oid;
    hdr[1] = wl_word((uint32_t)total, opcode);
    memcpy(buf, hdr, 8u);
    if (n) memcpy(buf + 8u, body, n);
    while (off < total) {
        ssize_t w = write(g_fd, buf + off, total - off);

        if (w <= 0) {
            if (errno == EINTR) continue;
            fail(7);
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
    if (n) memcpy(buf + 8u, body, n);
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
    if (sendmsg(g_fd, &mh, 0) < 0) fail(7);
}

typedef struct { uint8_t b[WL_MAX_MSG]; size_t n; size_t off; } Rx;

static uint32_t r_u32(Rx *r)
{
    uint32_t v = 0;

    if (r->off + 4u <= r->n) memcpy(&v, r->b + r->off, 4u);
    r->off += 4u;
    return v;
}

/* 16.16 定点 -> 整数像素（服务端 postMotion 用 efix() 编码）。 */
static int r_fixed(Rx *r)
{
    int32_t v = (int32_t)r_u32(r);

    return (int)((v + (v >= 0 ? 32768 : -32768)) / 65536);
}

static void r_str(Rx *r, char *s, size_t cap)
{
    uint32_t n = r_u32(r);
    size_t i;

    for (i = 0; i + 1u < cap && i < n; i++) {
        char c = (char)r->b[r->off + i];

        if (c == 0) break;
        s[i] = c;
    }
    if (i < cap) s[i] = 0;
    s[cap - 1u] = 0;
    r->off += (n + 3u) & ~3u;
}

/* ---- 画面：背景 + 指针处的方块 ------------------------------------- */

static void paint(void)
{
    int x0 = g_px, y0 = g_py;
    int x, y;

    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x0 > g_w - BLOCK) x0 = g_w - BLOCK;
    if (y0 > g_h - BLOCK) y0 = g_h - BLOCK;
    g_px = x0;
    g_py = y0;
    for (y = 0; y < g_h; y++) {
        for (x = 0; x < g_w; x++) {
            int in = x >= x0 && x < x0 + BLOCK && y >= y0 && y < y0 + BLOCK;

            g_pix[y * g_w + x] = in ? FG_COLOR : BG_COLOR;
        }
    }
}

/* attach + damage + commit：一次 commit 就是页面的一帧（服务端 onCommit）。 */
static void commit_frame(void)
{
    uint8_t b[64];
    size_t o = 0;

    o = 0;
    put_u32(b, &o, ID_BUFFER);
    put_u32(b, &o, 0u);
    put_u32(b, &o, 0u);
    send_msg(ID_SURFACE, 1u, b, o);              /* wl_surface.attach */
    o = 0;
    put_u32(b, &o, 0u);
    put_u32(b, &o, 0u);
    put_u32(b, &o, (uint32_t)g_w);
    put_u32(b, &o, (uint32_t)g_h);
    send_msg(ID_SURFACE, 2u, b, o);              /* wl_surface.damage */
    send_msg(ID_SURFACE, 6u, NULL, 0u);          /* wl_surface.commit */
}

/* 指针到了一个坐标：重画 + commit（这就是"app 真的读到了输入"）。 */
static void pointer_at(Rx *r)
{
    g_px = r_fixed(r);
    g_py = r_fixed(r);
    paint();
    commit_frame();
}

/* ---- 事件分派 ------------------------------------------------------- */

static int g_globals;

static void on_global(Rx *r)
{
    char iface[128];
    uint32_t name = r_u32(r);
    uint8_t b[256];
    size_t o;

    g_globals += 1;
    r_str(r, iface, sizeof(iface));
    (void)r_u32(r);                              /* version */
    if (!strcmp(iface, "wl_compositor")) {
        o = 0; put_u32(b, &o, name); put_str(b, &o, iface);
        put_u32(b, &o, 4u); put_u32(b, &o, ID_COMPOSITOR);
        send_msg(ID_REGISTRY, 0u, b, o);
    } else if (!strcmp(iface, "wl_shm")) {
        o = 0; put_u32(b, &o, name); put_str(b, &o, iface);
        put_u32(b, &o, 1u); put_u32(b, &o, ID_SHM);
        send_msg(ID_REGISTRY, 0u, b, o);
    } else if (!strcmp(iface, "wl_seat")) {
        o = 0; put_u32(b, &o, name); put_str(b, &o, iface);
        put_u32(b, &o, 5u); put_u32(b, &o, ID_SEAT);
        send_msg(ID_REGISTRY, 0u, b, o);
    } else if (!strcmp(iface, "xdg_wm_base")) {
        o = 0; put_u32(b, &o, name); put_str(b, &o, iface);
        put_u32(b, &o, 2u); put_u32(b, &o, ID_XDG_WM);
        send_msg(ID_REGISTRY, 0u, b, o);
    }
}

/* 一条报文 -> 状态。 未知 oid/opcode 一律忽略（服务端的 output/shm.format/
 * seat.capabilities 都落在这里）。 */
static void dispatch(uint32_t oid, uint16_t op, Rx *r)
{
    if (oid == ID_DISPLAY && op == 1u) return;           /* delete_id */
    if (oid == ID_DISPLAY && op == 0u) fail(9);          /* wl_display.error */
    if (oid == ID_REGISTRY && op == 0u) { on_global(r); return; }
    if (oid == ID_XDG_SURFACE && op == 0u) {             /* configure(serial) */
        uint8_t b[8];
        size_t o = 0;

        put_u32(b, &o, r_u32(r));
        send_msg(ID_XDG_SURFACE, 4u, b, o);              /* ack_configure */
        g_configured = 1;
        return;
    }
    if (oid == ID_TOPLEVEL && op == 0u) return;          /* configure(w,h,states) */
    if (oid == ID_POINTER) {
        if (op == 0u) {                                  /* enter(serial,surf,x,y) */
            (void)r_u32(r);
            (void)r_u32(r);
            pointer_at(r);
        } else if (op == 2u) {                           /* motion(serial,time,x,y) */
            (void)r_u32(r);
            (void)r_u32(r);
            pointer_at(r);
            g_motions += 1;
        } else if (op == 3u) {                           /* button(serial,time,btn,state) */
            g_buttons += 1;
        }
        return;
    }
    if (oid == ID_KEYBOARD && op == 3u) { g_keys += 1; return; }
    if (oid == ID_SYNC && op == 0u) { g_sync_done = 1; return; }
}

/* 诊断行：直接 write(2) 一行固定文本。 不用 printf/dprintf —— musl 的格式化在
 * direct 后端上是 reason-4 trap（见 docs/wasm-gui-w4-lift-findings.md）。 */
static void say(const char *msg)
{
    size_t n = strlen(msg);

    if (write(2, msg, n) != (ssize_t)n) {
        /* 诊断写不出去不影响协议流程，忽略。 */
    }
}

/* 分派一批事件。返回 0，或负数（对端断开/真错误）。 */
/* 流重组。一次 recv 的边界和一条报文的边界没有关系：服务端泵一次就把待发字节
 * 全部写出（configure 对和 enter+frame 常常在同一个批次里），而 adapter 的
 * ep.read(max) 又会分块，所以半条报文落在两次 recv 之间是完全正常的。下面原来
 * 的写法在尾部遇到半条时 break 后就把它丢了——丢掉的正好可能是
 * xdg_surface.configure，于是 g_configured 永远不为真，客户端卡在等 configure
 * 的阻塞 recv 里，不退出也不建 canvas；node 里一次就过、浏览器里过不了，就是
 * 因为两边的分块时机不同。所以这里保留没读完的尾部，下一批接着解。 */
static uint8_t g_stream[WL_MAX_MSG * 4];
static size_t g_stream_n;

static int handle_batch(uint8_t *buf, size_t n)
{
    size_t off = 0;

    if (g_stream_n + n > sizeof(g_stream)) {
        if (n >= sizeof(g_stream)) {
            say("wl-input-demo: message too long");
            return -1;
        }
        /* 只剩半条报文却装不上下一批：半条比一批短，重来一次仍能对齐。 */
        g_stream_n = 0;
    }
    memcpy(g_stream + g_stream_n, buf, n);
    g_stream_n += n;
    while (g_stream_n - off >= 8u) {
        uint32_t oid, w;
        uint16_t op;
        size_t msz;
        Rx r;

        memcpy(&oid, g_stream + off, 4u);
        memcpy(&w, g_stream + off + 4u, 4u);
        op = (uint16_t)(w & 0xFFFFu);
        msz = (size_t)(w >> 16);
        if (msz < 8u || off + msz > g_stream_n) break;
        r.n = msz - 8u;
        r.off = 0;
        if (r.n) memcpy(r.b, g_stream + off + 8u, r.n);
        dispatch(oid, op, &r);
        off += msz;
    }
    if (off) {
        memmove(g_stream, g_stream + off, g_stream_n - off);
        g_stream_n -= off;
    }
    return 0;
}

/* 非阻塞地读一批：MSG_DONTWAIT，所以"没数据"是 EAGAIN 而不是卡住。
 * 返回 1 = 读了事件，0 = 这一轮没数据（调用方去等），-1 = 断开/真错误。 */
static int pump_once(void)
{
    uint8_t buf[WL_MAX_MSG * 2];
    ssize_t n = recv(g_fd, buf, sizeof(buf), MSG_DONTWAIT);

    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return 0;
        say("wl-input-demo: recv error\n");
        return -1;
    }
    if (n == 0) {
        say("wl-input-demo: peer closed\n");
        return -1;
    }
    return handle_batch(buf, (size_t)n);
}

/* 等服务端有话可说——两种等待交替使用，缺一不可：
 *
 *  - wait_batch() 是 poll(2)：adapter 的 _schedWaitReady 每轮会去跑**其他**
 *    runnable 的 guest 进程，所以一起跑的第二个 app 才有 CPU；
 *  - wait_pump() 是阻塞 recv：adapter 的 _pairWaitReady 每轮把空闲交给
 *    idleHook，也就是 GUI pump——JS 侧的 wayland 服务端只在那里被驱动。
 *
 * 只用 poll 会把 pump 饿死（r11/r12 实测：两个客户端互相谦让，谁都不落到
 * _idleOnce，服务端永远读不到请求，窗口根本不出现）；只用阻塞 recv 会把
 * 别的 guest 冻住（r10 实测：wl-demo 一直等到本进程退出才 execve，两个
 * canvas 从来没有同时存在过）。 交替着等，两边都有份。
 *
 * usleep/sched_yield 都不行：usleep 落在 hostSleepNs 上只 poll tty 不跑
 * pump（实测连第一个 configure 都等不到）；sched_yield 是忙等，页面会被
 * 淹掉（实测 30 s 不响应）。 */
static int give_up_waiting(void)
{
    say("wl-input-demo: out of patience waiting for the server\n");
    fail(10);
    return -1;
}

static int wait_batch(int ms)
{
    struct pollfd p;
    int r;

    if (++g_waits > WAIT_BUDGET) return give_up_waiting();
    p.fd = g_fd;
    p.events = POLLIN;
    p.revents = 0;
    r = poll(&p, 1, ms);
    if (r < 0 && errno != EINTR) return -1;
    return 0;
}

static int wait_pump(void)
{
    uint8_t buf[WL_MAX_MSG * 2];
    ssize_t n;

    if (++g_waits > WAIT_BUDGET) return give_up_waiting();
    n = recv(g_fd, buf, sizeof(buf), 0);

    if (n < 0) {
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return 0;
        say("wl-input-demo: recv error\n");
        return -1;
    }
    if (n == 0) {
        say("wl-input-demo: peer closed\n");
        return -1;
    }
    return handle_batch(buf, (size_t)n);
}

int main(int argc, char **argv)
{
    const char *sockpath = NULL;
    char sockbuf[128];
    struct sockaddr_un a;
    uint8_t b[256];
    size_t o;
    int i, mfd;

    for (i = 1; i < argc; i++) {
        if (!strncmp(argv[i], "--socket=", 9)) sockpath = argv[i] + 9;
        else if (!strncmp(argv[i], "--width=", 8)) g_w = atoi(argv[i] + 8);
        else if (!strncmp(argv[i], "--height=", 9)) g_h = atoi(argv[i] + 9);
    }
    if (g_w < BLOCK * 2 || g_w > 4096) g_w = 160;
    if (g_h < BLOCK * 2 || g_h > 4096) g_h = 160;
    if (!sockpath) {
        /* 不用 snprintf：musl 的格式化在 direct 后端上是 reason-4 trap。 */
        const char *xdg = getenv("XDG_RUNTIME_DIR");
        const char *base = (xdg && *xdg) ? xdg : "/tmp";
        size_t n = strlen(base);

        if (n > sizeof(sockbuf) - 16u) n = sizeof(sockbuf) - 16u;
        memcpy(sockbuf, base, n);
        memcpy(sockbuf + n, "/wayland-0", 11u);
        sockpath = sockbuf;
    }

    g_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (g_fd < 0) fail(2);
    memset(&a, 0, sizeof(a));
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, sockpath, sizeof(a.sun_path) - 1u);
    {
        int try;

        for (try = 0; try < 2000; try++) {
            if (connect(g_fd, (struct sockaddr *)&a, sizeof(a)) == 0) break;
            sched_yield();
        }
        if (try == 2000) fail(3);
    }

    /* 1. registry：五个 global，bind 其中四个。 */
    o = 0;
    put_u32(b, &o, ID_REGISTRY);
    send_msg(ID_DISPLAY, 1u, b, o);              /* wl_display.get_registry */
    while (g_globals < 5) {
        if (pump_once() < 0) fail(4);
        if (g_globals < 5) {
            if (g_rounds++ & 1) {
                if (wait_pump() < 0) fail(4);
            } else if (wait_batch(120) != 0) {
                fail(4);
            }
        }
    }

    /* 2. seat 的两个代理：这一条是 wl_demo 没有的，也是"app 真的读到输入"的
     *    前提——服务端只有在 get_pointer 之后才有 wl_pointer 资源可以投递。 */
    o = 0;
    put_u32(b, &o, ID_POINTER);
    send_msg(ID_SEAT, 0u, b, o);                 /* wl_seat.get_pointer */
    o = 0;
    put_u32(b, &o, ID_KEYBOARD);
    send_msg(ID_SEAT, 1u, b, o);                 /* wl_seat.get_keyboard */

    /* 3. surface / xdg_surface / toplevel / 无 buffer 的 commit -> configure。 */
    o = 0;
    put_u32(b, &o, ID_SURFACE);
    send_msg(ID_COMPOSITOR, 0u, b, o);           /* create_surface */
    o = 0;
    put_u32(b, &o, ID_XDG_SURFACE);
    put_u32(b, &o, ID_SURFACE);
    send_msg(ID_XDG_WM, 2u, b, o);               /* get_xdg_surface */
    o = 0;
    put_u32(b, &o, ID_TOPLEVEL);
    send_msg(ID_XDG_SURFACE, 1u, b, o);          /* get_toplevel */
    send_msg(ID_SURFACE, 6u, NULL, 0u);          /* commit -> configure pair */
    while (!g_configured) {
        if (pump_once() < 0) fail(5);
        if (!g_configured) {
            if (g_rounds++ & 1) {
                if (wait_pump() < 0) fail(5);
            } else if (wait_batch(120) != 0) {
                fail(5);
            }
        }
    }

    /* 4. shm pool + buffer，先画一帧背景把窗口映射出来（服务端在第一个带
     *    buffer 的 commit 上给 focus，之后指针事件才会投到这个 surface）。 */
    mfd = memfd_create("wl-input-demo", 0);
    if (mfd < 0) fail(6);
    if (ftruncate(mfd, (off_t)g_w * g_h * 4) != 0) fail(6);
    g_pix = mmap(NULL, (size_t)g_w * g_h * 4u, PROT_READ | PROT_WRITE,
                 MAP_SHARED, mfd, 0);
    if (g_pix == MAP_FAILED) fail(6);
    g_px = 0;
    g_py = 0;
    paint();
    o = 0;
    put_u32(b, &o, ID_POOL);
    put_u32(b, &o, (uint32_t)(g_w * g_h * 4));
    send_fd_msg(ID_SHM, 0u, b, o, mfd);          /* create_pool */
    o = 0;
    put_u32(b, &o, ID_BUFFER);
    put_u32(b, &o, 0u);
    put_u32(b, &o, (uint32_t)g_w);
    put_u32(b, &o, (uint32_t)g_h);
    put_u32(b, &o, (uint32_t)(g_w * 4));
    put_u32(b, &o, WL_SHM_FORMAT_XRGB8888);
    send_msg(ID_POOL, 0u, b, o);                 /* create_buffer */
    commit_frame();

    say("wl-input-demo: mapped, waiting for pointer\n");

    /* 5. 事件循环：三个 motion 之后 sync 并退出。 */
    for (;;) {
        if (pump_once() < 0) fail(8);
        if (g_motions >= 3 && !g_sync_sent) {
            o = 0;
            put_u32(b, &o, ID_SYNC);
            send_msg(ID_DISPLAY, 0u, b, o);      /* wl_display.sync(new_id) */
            g_sync_sent = 1;
        }
        if (g_sync_done) break;
        if (g_rounds++ & 1) {
            if (wait_pump() < 0) fail(8);
        } else if (wait_batch(120) != 0) {
            fail(8);
        }
    }
    say("wl-input-demo: sync done\n");
    (void)g_buttons;
    (void)g_keys;
    close(g_fd);
    return 0;
}
