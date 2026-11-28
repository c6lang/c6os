/* user/c6wl/c6wl.c —— G4 最小自包含 Wayland 合成器
 *
 * 不链接 libwayland-server/pixman：socket、wire 解包、wl_shm、xdg_shell、
 * 合成全部在这里。支持一个客户端（足够 Chrome/演示客户端），把 XRGB/ARGB
 * buffer 拷进 /dev/fb0 或 PPM（测试用）。
 *
 * 用法：
 *   c6wl [--socket=PATH] [--fb=/dev/fb0] [--output=/tmp/frame.ppm]
 *        [--width=1280] [--height=800] [--frames=N] [--input=/dev/input/event0]
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>
#include <sys/syscall.h>
#include "wire.h"

#ifndef C6FBIOFLUSH
struct c6_fb_rect { uint32_t x, y, w, h; };
#define C6FBIOFLUSH _IOW('F', 0x10, struct c6_fb_rect)
#endif

typedef struct {
    uint32_t id;
    uint32_t type;
    uint32_t parent;
    int      fd;
    size_t   fd_size;
    size_t   offset;
    int      w, h, stride, format;
    int      has_buffer;
    uint32_t buffer_id;
    int      released;      /* wl_buffer：已发过 release，防重复 */
    int      configured;
    uint32_t pending_callbacks[8];
    int      ncallbacks;
} WlObj;

/* 多客户端：Chrome 会开两条 wl_display 连接（浏览器进程一条、GPU/viz 一条），
 * 以前只 accept 一个、对象表也只有一份，第二条连接要么被丢在 backlog 里、要么
 * 把第一条挤掉（G5 里表现为"Chrome bind 完 wl_compositor/wl_shm/wl_seat 之后
 * 第二个 wl_display 一开始握手就卡住，永远没有 surface 上屏"）。
 *
 * 对象表按客户端分开：每个客户端有独立的 id 空间（都从 1 开始），当前正在处理
 * 的客户端由 cli_use()/cli_done() 切换，dispatch/发送代码本身不用改。 */
#define C6WL_MAX_CLI 4
#define C6WL_OBJ_MAX 512
static WlObj g_objs[C6WL_MAX_CLI][C6WL_OBJ_MAX];
static int g_nobjs[C6WL_MAX_CLI];
static int g_cfd[C6WL_MAX_CLI];
static int g_ncli;
static int g_cur;
static WlObj *g_obj = g_objs[0];
static int g_nobj;
static uint32_t g_serial;
static int g_input_fd = -1;
static uint32_t g_pointer_id;
static uint32_t g_keyboard_id;
static int g_pointer_cli = -1;   /* pointer/keyboard 各自属于哪个客户端（输入按客户端发） */
static int g_keyboard_cli = -1;
static int g_surface_cli = -1;   /* 当前上屏 surface 属于哪个客户端 */
/* Chrome 在同一个连接上会建多个 wl_keyboard（不同 seat/不同子系统各一个），
 * 只往最后一个发，按键常常落在它不用的那个对象上被丢掉。这里把所有键盘对象
 * 都记下来，按键逐个发。 */
static uint32_t g_kb_ids[4];
static uint32_t g_kb_enter[4];      /* 每个 wl_keyboard 各自"已经 enter 过的 surface" */
static unsigned g_nkb;
static uint32_t g_surface_id;
/* subsurface → parent（定义在 kb_focus_surface 之前，dispatch 里先用）。 */
static void sub_parent_set(uint32_t child, uint32_t parent);
static uint32_t surface_root(uint32_t id);
static int g_fd_pending = -1;
static int g_ptr_x = 640;
static int g_ptr_y = 400;
static int g_fd = -1;
static int g_client = -1;
static int g_running = 1;
static uint32_t g_width = 1280, g_height = 800;
static uint32_t g_kb_enter_surf;
static uint32_t g_active_surf;     /* 通过 xdg_activation 请求激活的 surface */
static uint32_t g_act_token_surf;  /* xdg_activation_token_v1.set_surface 记下的 surface */
static unsigned g_activation_pending;  /* 客户端请求过激活，但当时还没有窗口 */   /* 最后一次给客户端发过 wl_keyboard.enter 的 surface */
static int g_fullscreen;   /* Chrome --kiosk 会 set_fullscreen，必须回 configure 带该状态 */
static uint32_t g_fullscreen_surf;  /* 请求全屏的 wl_surface：只有它是可见窗口 */
static int g_fullscreen_painted;    /* 全屏窗口已经出过帧 */
static uint32_t *g_canvas;
static uint32_t *g_fb;
static size_t g_fb_len;
static int g_fb_fd = -1;
static const char *g_out;
static int g_frames;
static int g_max_frames;

static void die(const char *m)
{
    dprintf(2, "c6wl: %s: %s\n", m, strerror(errno));
    exit(2);
}

/* 切到客户端 i 的对象表（dispatch 期间所有 obj_new/obj_get 都作用在它上面）。 */
static void cli_use(int i)
{
    if (i < 0 || i >= C6WL_MAX_CLI) return;
    g_cur = i;
    g_client = g_cfd[i];
    g_obj = g_objs[i];
    g_nobj = g_nobjs[i];
}

/* 处理完一个客户端：把它新建的对象数存回去。 */
static void cli_done(void)
{
    if (g_cur >= 0 && g_cur < C6WL_MAX_CLI) g_nobjs[g_cur] = g_nobj;
}

static WlObj *obj_new(uint32_t id, uint32_t type, uint32_t parent)
{
    WlObj *o;
    if (g_nobj >= C6WL_OBJ_MAX) {
        return NULL;
    }
    o = &g_obj[g_nobj++];
    memset(o, 0, sizeof(*o));
    o->id = id;
    o->type = type;
    o->parent = parent;
    o->fd = -1;
    return o;
}

static WlObj *obj_get(uint32_t id)
{
    int i;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].id == id) return &g_obj[i];
    }
    return NULL;
}

static void obj_del(uint32_t id)
{
    int i;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].id == id) {
            if (g_obj[i].fd >= 0) close(g_obj[i].fd);
            g_obj[i] = g_obj[g_nobj - 1];
            g_nobj--;
            return;
        }
    }
}

/* ---- wire ---- */

typedef struct {
    uint8_t *p;
    size_t n;
    size_t off;
} Reader;

static uint32_t r_u32(Reader *r)
{
    uint32_t v = 0;
    if (r->off + 4u <= r->n) {
        memcpy(&v, r->p + r->off, 4u);
    }
    r->off += 4u;
    return v;
}

static int32_t r_i32(Reader *r)
{
    return (int32_t)r_u32(r);
}

static void r_str(Reader *r, char *out, size_t cap)
{
    uint32_t len = r_u32(r);
    size_t i;
    if (r->off + len > r->n) len = 0;
    /* 长度含 NUL：最多拷 len-1 个字符，自己补结尾（对"不含 NUL"的旧编码
     * 也容忍，拷满 len 个字符后照样收尾）。 */
    for (i = 0; i + 1u < cap && i < len; i++) {
        char c = (char)r->p[r->off + i];

        if (c == 0) { break; }
        out[i] = c;
    }
    if (i < cap) { out[i] = 0; }
    out[cap ? cap - 1u : 0] = 0;
    r->off += (len + 3u) & ~3u;
}

static uint32_t __attribute__((unused)) r_array_len(Reader *r)
{
    uint32_t n = r_u32(r);
    r->off += (n + 3u) & ~3u;
    return n;
}

/* 客户端 bind 的 seat 版本（wl_pointer 的版本不会超过它）。v5 起每个
 * 事件组后面必须跟一个 wl_pointer.frame，否则 Chromium 的 WaylandPointer
 * 会把事件攒着等 frame，等于全部丢光。 */
static uint32_t g_seat_ver;

static void send_msg(uint32_t oid, uint16_t opcode, const void *body, size_t n)
{
    uint8_t buf[WL_MAX_MSG];
    uint32_t hdr[2];
    size_t total = 8u + n;
    if (total > sizeof(buf)) return;
    hdr[0] = oid;
    hdr[1] = wl_word((uint32_t)total, opcode);
    memcpy(buf, hdr, 8u);
    if (n) memcpy(buf + 8u, body, n);
    if (getenv("C6WL_DEBUG")) dprintf(2, "SND oid=%u op=%u n=%u\n", oid, opcode, (unsigned)n);
    {
        size_t off = 0;
        while (off < total) {
            ssize_t w = write(g_client, buf + off, total - off);
            if (w <= 0) {
                if (errno == EINTR) continue;
                g_running = 0;
                return;
            }
            off += (size_t)w;
        }
    }
}

static void ptr_frame(void)
{
    if (g_seat_ver >= 5u && g_pointer_id != 0u) {
        send_msg(g_pointer_id, 5u, (const void *)0, 0u);
    }
}

static void send_msg_fd(uint32_t oid, uint16_t opcode, const void *body, size_t n, int fd)
{
    uint8_t buf[WL_MAX_MSG];
    uint32_t hdr[2];
    size_t total = 8u + n;
    struct iovec iov;
    struct msghdr mh;
    char cbuf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr *cm;

    if (total > sizeof(buf)) return;
    hdr[0] = oid;
    hdr[1] = wl_word((uint32_t)total, opcode);
    memcpy(buf, hdr, 8u);
    if (n) memcpy(buf + 8u, body, n);
    memset(&mh, 0, sizeof(mh));
    iov.iov_base = buf;
    iov.iov_len = total;
    mh.msg_iov = &iov;
    mh.msg_iovlen = 1;
    if (fd >= 0) {
        mh.msg_control = cbuf;
        mh.msg_controllen = sizeof(cbuf);
        cm = CMSG_FIRSTHDR(&mh);
        cm->cmsg_level = SOL_SOCKET;
        cm->cmsg_type = SCM_RIGHTS;
        cm->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(cm), &fd, sizeof(int));
    }
    if (sendmsg(g_client, &mh, 0) < 0) {
        g_running = 0;
    }
}

static void put_u32(uint8_t *b, size_t *o, uint32_t v) { memcpy(b + *o, &v, 4); *o += 4; }
static void put_i32(uint8_t *b, size_t *o, int32_t v) { memcpy(b + *o, &v, 4); *o += 4; }
/* Wayland 线上格式的 string：u32 长度（**不含** NUL）+ 字节 + 4 字节对齐填充。
 * 以前写成 strlen+1（把 NUL 也算进去），长度是 4 的倍数的名字（例如
 * "wl_subcompositor"，16 字节）会多发 4 字节，客户端 libwayland 收到
 * 尺寸不符的 global 事件后直接进协议错误状态：read 之后再也不发 bind 请求，
 * Chrome 就永远停在 Wayland 初始化里（G5 卡了很久的真凶）。 */
static void put_str(uint8_t *b, size_t *o, const char *s)
{
    /* Wayland 协议：string 的长度**包含**结尾的 NUL，数据也带 NUL，再按 4
     * 字节对齐填充。libwayland 的 decoder 会硬检查 `p[size-1] == '\0'`，
     * 不带 NUL 的字符串会让整条消息被丢弃（G5 里 Chrome 收到 7 个 global
     * 后一个都不 bind，就是这里：长度不含 NUL，且长度恰好是 4 的倍数时
     * 连填充的零都没有）。 */
    uint32_t n = (uint32_t)strlen(s) + 1u;
    size_t pad = (4u - (n & 3u)) & 3u;
    put_u32(b, o, n);
    memcpy(b + *o, s, n);
    *o += n;
    memset(b + *o, 0, pad);
    *o += pad;
}
static void put_array_empty(uint8_t *b, size_t *o)
{
    put_u32(b, o, 0);
}
/* xdg-toplevel 的 states 是 uint32 数组：数组长度（字节数）后跟元素。
 * 0=maximized 1=fullscreen 2=resizing 3=activated 4=tiled_left ... */
static void put_states(uint8_t *b, size_t *o, int fullscreen)
{
    uint32_t st[2];
    int n = 0;

    if (fullscreen) st[n++] = 2u;         /* XDG_TOPLEVEL_STATE_FULLSCREEN（枚举值 2） */
    st[n++] = 4u;                         /* XDG_TOPLEVEL_STATE_ACTIVATED（枚举值 4） */
    put_u32(b, o, (uint32_t)n * 4u);
    for (int i = 0; i < n; i++) put_u32(b, o, st[i]);
}

static void ev_global(uint32_t registry, uint32_t name, const char *iface, uint32_t ver)
{
    uint8_t b[256];
    size_t o = 0;
    put_u32(b, &o, name);
    put_str(b, &o, iface);
    put_u32(b, &o, ver);
    send_msg(registry, 0, b, o);
}

static void ev_done(uint32_t callback)
{
    uint8_t b[4];
    uint8_t d[4];
    size_t o = 0;
    size_t od = 0;
    put_u32(b, &o, ++g_serial);
    send_msg(callback, 0, b, o);                  /* wl_callback.done */
    put_u32(d, &od, callback);
    send_msg(1u, 1, d, od);                       /* wl_display.delete_id */
    obj_del(callback);
}

static void ev_configure(WlObj *xs, WlObj *tl)
{
    if (getenv("C6WL_DEBUG")) dprintf(2, "EV configure xs=%u tl=%u\n", xs?xs->id:0, tl?tl->id:0);
    uint8_t b[128];
    size_t o = 0;
    /* xdg-shell 要求 xdg_surface.configure 是配置序列的最后一个事件：
     * 先发 toplevel.configure（无 serial），再发 surface.configure(serial)。 */
    if (tl) {
        o = 0;
        put_i32(b, &o, (int32_t)g_width);
        put_i32(b, &o, (int32_t)g_height);
        put_states(b, &o, g_fullscreen);
        if (getenv("C6WL_DEBUG")) {
            size_t z;

            dprintf(2, "EV tl-cfg tl=%u w=%u h=%u fs=%d bytes=",
                    tl->id, g_width, g_height, g_fullscreen);
            for (z = 0; z < o; z++)
                dprintf(2, "%02x", (unsigned)b[z]);
            dprintf(2, "\n");
        }
        send_msg(tl->id, 0, b, o);                /* xdg_toplevel.configure */
    }
    if (!xs) return;
    o = 0;
    put_u32(b, &o, ++g_serial);
    send_msg(xs->id, 0, b, o);                    /* xdg_surface.configure */
}

static void ev_seat_caps(WlObj *seat)
{
    uint8_t b[64];
    size_t o = 0;
    put_u32(b, &o, 3u);                           /* pointer + keyboard */
    send_msg(seat->id, 0, b, o);
    o = 0;
    put_str(b, &o, "seat0");
    send_msg(seat->id, 1, b, o);                  /* wl_seat.name */
}

static void ev_output(WlObj *out)
{
    uint8_t b[256];
    size_t o = 0;
    put_i32(b, &o, 0); put_i32(b, &o, 0);         /* x,y */
    put_i32(b, &o, (int32_t)g_width); put_i32(b, &o, (int32_t)g_height);
    put_i32(b, &o, 0);                            /* subpixel */
    put_str(b, &o, "c6wl");
    put_str(b, &o, "c6wl");
    put_i32(b, &o, 1);                            /* transform normal */
    send_msg(out->id, 0, b, o);                   /* geometry */
    o = 0;
    put_u32(b, &o, 1u);                           /* WL_OUTPUT_MODE_CURRENT */
    put_i32(b, &o, (int32_t)g_width); put_i32(b, &o, (int32_t)g_height);
    put_i32(b, &o, 60000);
    send_msg(out->id, 1, b, o);                   /* mode */
    o = 0; put_u32(b, &o, 1); send_msg(out->id, 2, b, o); /* done */
}

static void ev_buffer_release(uint32_t buffer)
{
    WlObj *b = obj_get(buffer);
    if (!b || b->type != C6WL_T_BUFFER || b->released) return;
    b->released = 1;
    send_msg(buffer, 0, NULL, 0);                 /* wl_buffer.release */
}

static void ev_surface_enter(WlObj *surf, WlObj *out)
{
    uint8_t b[4];
    size_t o = 0;
    if (getenv("C6WL_DEBUG")) dprintf(2, "EV enter surf=%u out=%u\n", surf->id, out->id);
    put_u32(b, &o, out->id);
    send_msg(surf->id, 0, b, o);                  /* wl_surface.enter */
}

static void ev_surface_leave(WlObj *surf, WlObj *out)
{
    uint8_t b[4];
    size_t o = 0;
    if (getenv("C6WL_DEBUG")) dprintf(2, "EV leave surf=%u out=%u\n", surf->id, out->id);
    put_u32(b, &o, out->id);
    send_msg(surf->id, 1, b, o);                  /* wl_surface.leave */
}

/* ---- 合成 ---- */

static void ppm_write(void)
{
    FILE *f;
    uint32_t x, y;
    if (!g_out) return;
    f = fopen(g_out, "wb");
    if (!f) return;
    fprintf(f, "P6\n%u %u\n255\n", g_width, g_height);
    for (y = 0; y < g_height; y++) {
        for (x = 0; x < g_width; x++) {
            uint32_t p = g_canvas[y * g_width + x];
            uint8_t rgb[3] = { (uint8_t)(p >> 16), (uint8_t)(p >> 8), (uint8_t)p };
            fwrite(rgb, 1, 3, f);
        }
    }
    fclose(f);
}

static void fb_present(void)
{
    if (g_fb) {
        uint32_t y;
        size_t stride = g_fb_len / g_height / 4u;
        for (y = 0; y < g_height; y++) {
            memcpy(g_fb + y * stride, g_canvas + y * g_width, (size_t)g_width * 4u);
        }
        {
            struct c6_fb_rect r = { 0, 0, g_width, g_height };
            if (g_fb_fd >= 0) (void)ioctl(g_fb_fd, C6FBIOFLUSH, &r);
        }
    } else {
        ppm_write();
    }
}

static WlObj *surface_xdg(WlObj *s)
{
    int i;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].type == C6WL_T_XDG_SURFACE && g_obj[i].parent == s->id) {
            return &g_obj[i];
        }
    }
    return NULL;
}

static WlObj *surface_toplevel(WlObj *s)
{
    WlObj *xs = surface_xdg(s);
    int i;
    if (!xs) return NULL;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].type == C6WL_T_XDG_TOPLEVEL && g_obj[i].parent == xs->id) {
            return &g_obj[i];
        }
    }
    return NULL;
}

static WlObj *first_output(void)
{
    int i;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].type == C6WL_T_OUTPUT) return &g_obj[i];
    }
    return NULL;
}

/* buffer 对象即将销毁时，清掉 surface 上对它的引用，避免 id 复用后误 release。 */
static void surface_forget_buffer(uint32_t buffer)
{
    int i;
    for (i = 0; i < g_nobj; i++) {
        if (g_obj[i].type == C6WL_T_SURFACE && g_obj[i].buffer_id == buffer) {
            g_obj[i].buffer_id = 0;
            g_obj[i].has_buffer = 0;
        }
    }
}

/* 每个 surface 最后一次上屏的像素面积：输入焦点要给它，而不是给最后
 * 提交的那个（Chrome 会多开窗口，比如错误对话框就比页面小得多）。 */
static uint64_t g_surf_area[256];
static uint32_t g_surf_w[256];
static uint32_t g_surf_h[256];

static void composite(WlObj *surf)
{
    WlObj *buf = obj_get(surf->buffer_id);
    if (!buf || buf->fd < 0) return;
    if ((uint64_t)buf->w * (uint64_t)buf->h > g_surf_area[surf->id & 255u]) {
        g_surf_area[surf->id & 255u] = (uint64_t)buf->w * (uint64_t)buf->h;
        g_surf_w[surf->id & 255u] = buf->w;
        g_surf_h[surf->id & 255u] = buf->h;
    }
    {
        uint32_t x, y;
        size_t map_len = (size_t)buf->stride * (size_t)buf->h + buf->offset;
        uint8_t *src = mmap(NULL, map_len ? map_len : 1u, PROT_READ, MAP_SHARED,
                            buf->fd, 0);
        if (src == MAP_FAILED) return;
        for (y = 0; y < g_height && y < (uint32_t)buf->h; y++) {
            for (x = 0; x < g_width && x < (uint32_t)buf->w; x++) {
                uint32_t p;
                memcpy(&p, src + buf->offset + y * (size_t)buf->stride + x * 4u, 4u);
                if (buf->format == WL_SHM_FORMAT_ARGB8888) {
                    uint32_t a = p >> 24;
                    if (a == 0) continue;
                    if (a == 255) {
                        g_canvas[y * g_width + x] = p & 0xFFFFFFu;
                    } else {
                        uint32_t d = g_canvas[y * g_width + x];
                        uint32_t r = (((p >> 16) & 0xFFu) * a + ((d >> 16) & 0xFFu) * (255u - a)) / 255u;
                        uint32_t g = (((p >> 8) & 0xFFu) * a + ((d >> 8) & 0xFFu) * (255u - a)) / 255u;
                        uint32_t b = ((p & 0xFFu) * a + (d & 0xFFu) * (255u - a)) / 255u;
                        g_canvas[y * g_width + x] = (r << 16) | (g << 8) | b;
                    }
                } else {
                    g_canvas[y * g_width + x] = p & 0xFFFFFFu;
                }
            }
        }
        munmap(src, map_len ? map_len : 1u);
    }
    fb_present();
    ev_buffer_release(buf->id);                   /* 已拷入 canvas/fb，归还 buffer */
    g_frames++;
    if (g_max_frames > 0 && g_frames >= g_max_frames) {
        g_running = 0;
    }
}

/* ---- 请求分发 ---- */

static void on_bind(WlObj *reg, Reader *r)
{
    uint32_t name = r_u32(r);
    char iface[128];
    uint32_t ver = 0;
    uint32_t id = 0;
    WlObj *o;
    r_str(r, iface, sizeof(iface));
    ver = r_u32(r);
    id = r_u32(r);
    if (getenv("C6WL_DEBUG")) dprintf(2, "BIND %s ver=%u id=%u\n", iface, ver, id);
    (void)reg; (void)name; (void)ver;
    if (strcmp(iface, "wl_compositor") == 0) {
        o = obj_new(id, C6WL_T_COMPOSITOR, 0);
    } else if (strcmp(iface, "wl_shm") == 0) {
        o = obj_new(id, C6WL_T_SHM, 0);
        {
            uint8_t b[4]; size_t k = 0;
            put_u32(b, &k, WL_SHM_FORMAT_ARGB8888);
            send_msg(id, 0, b, k);
            k = 0;
            put_u32(b, &k, WL_SHM_FORMAT_XRGB8888);
            send_msg(id, 0, b, k);
        }
    } else if (strcmp(iface, "wl_seat") == 0) {
        if (ver > g_seat_ver) {
            g_seat_ver = ver;
        }
        o = obj_new(id, C6WL_T_SEAT, 0);
        ev_seat_caps(o);
    } else if (strcmp(iface, "wl_output") == 0) {
        o = obj_new(id, C6WL_T_OUTPUT, 0);
        ev_output(o);
    } else if (strcmp(iface, "xdg_wm_base") == 0) {
        obj_new(id, C6WL_T_XDG_WM, 0);
    } else if (strcmp(iface, "wl_subcompositor") == 0) {
        obj_new(id, C6WL_T_SUBCOMPOSITOR, 0);
    } else if (strcmp(iface, "xdg_activation_v1") == 0) {
        obj_new(id, C6WL_T_ACTIVATION, 0);
    } else if (strcmp(iface, "wl_data_device_manager") == 0) {
        obj_new(id, C6WL_T_DATA_MGR, 0);
    } else {
        return;
    }
}

static void dispatch(uint32_t oid, uint16_t opcode, Reader *r, int fd)
{
    WlObj *o = obj_get(oid);
    if (getenv("C6WL_DEBUG")) dprintf(2, "REQ cli=%d oid=%u op=%u type=%u\n", g_cur, oid, opcode, o ? o->type : 0);
    if (!o) return;
    switch (o->type) {
    case C6WL_T_DISPLAY:
        if (opcode == 0) {                           /* sync */
            uint32_t id = r_u32(r);

            WlObj *cb = obj_new(id, C6WL_T_CALLBACK, 0);
            if (cb) ev_done(cb->id);
        } else if (opcode == 1) {                    /* get_registry */
            uint32_t id = r_u32(r);

            WlObj *reg;
            if (id == 0) return;
            reg = obj_new(id, C6WL_T_REGISTRY, 0);
            if (reg) {
                ev_global(id, C6WL_NAME_COMPOSITOR, "wl_compositor", 4);
                ev_global(id, C6WL_NAME_SHM, "wl_shm", 1);
                ev_global(id, C6WL_NAME_SEAT, "wl_seat", 5);
                ev_global(id, C6WL_NAME_OUTPUT, "wl_output", 3);
                ev_global(id, C6WL_NAME_XDG_WM, "xdg_wm_base", 2);
                ev_global(id, C6WL_NAME_SUBCOMP, "wl_subcompositor", 1);
                ev_global(id, C6WL_NAME_DATA_MGR, "wl_data_device_manager", 3);
                ev_global(id, C6WL_NAME_ACTIVATION, "xdg_activation_v1", 1);
            }
        }
        break;
    case C6WL_T_REGISTRY:
        if (opcode == 0) on_bind(o, r);
        break;
    case C6WL_T_COMPOSITOR:
        if (opcode == 0) {                           /* create_surface */
            uint32_t id = r_u32(r);
            WlObj *s = obj_new(id, C6WL_T_SURFACE, o->id);
            WlObj *out;
            if (!s) break;
            out = first_output();
            if (out) ev_surface_enter(s, out);       /* P1-1 */
        }
        break;
    case C6WL_T_SHM:
        if (opcode == 0) {                           /* create_pool */
            uint32_t id = r_u32(r);
            uint32_t size = r_u32(r);
            WlObj *p = obj_new(id, C6WL_T_SHM_POOL, o->id);
            if (fd < 0 && g_fd_pending >= 0) {
                fd = g_fd_pending;
                g_fd_pending = -1;
            }
            if (p) {
                p->fd = fd;
                p->fd_size = size;
            } else if (fd >= 0) {
                close(fd);
            }
        }
        break;
    case C6WL_T_SHM_POOL:
        if (opcode == 0) {                           /* create_buffer */
            uint32_t id = r_u32(r);
            uint32_t off = r_u32(r);
            uint32_t w = r_u32(r);
            uint32_t h = r_u32(r);
            uint32_t stride = r_u32(r);
            uint32_t fmt = r_u32(r);
            WlObj *b = obj_new(id, C6WL_T_BUFFER, o->id);
            if (b) {
                b->fd = -1;
                b->fd_size = o->fd_size;
                b->offset = off;
                b->w = (int)w; b->h = (int)h;
                b->stride = (int)stride; b->format = (int)fmt;
                /* dup pool fd，pool 销毁后 buffer 仍可读 */
                if (o->fd >= 0) {
                    b->fd = dup(o->fd);
                }
            }
        }
        break;
    case C6WL_T_XDG_WM:
        if (opcode == 2) {                           /* get_xdg_surface */
            uint32_t id = r_u32(r);
            uint32_t sid = r_u32(r);
            obj_new(id, C6WL_T_XDG_SURFACE, sid);
        } else if (opcode == 3) {                    /* pong */
            r_u32(r);
        }
        break;
    case C6WL_T_XDG_SURFACE:
        if (opcode == 0) {                           /* destroy */
            uint32_t xsid = o->id;
            int i = 0;
            while (i < g_nobj) {
                if (g_obj[i].type == C6WL_T_XDG_TOPLEVEL &&
                    g_obj[i].parent == xsid) {
                    obj_del(g_obj[i].id);
                } else {
                    i++;
                }
            }
            obj_del(xsid);
        } else if (opcode == 1) {                    /* get_toplevel */
            uint32_t id = r_u32(r);
            WlObj *tl = obj_new(id, C6WL_T_XDG_TOPLEVEL, o->id);

            /* 初始 configure 在 get_toplevel 之后立刻发（xdg-shell 的常规做法）。
             * 以前只在 wl_surface 首次 commit 时才发，Chrome 的 Ozone/Wayland
             * 却要等初始 configure 才肯创建第一个 shm buffer、才提交第一帧 ——
             * 两边互等，G5 就永远看不到窗口（对齐 mesa/weston 的行为：客户端
             * 还没 commit 也要先给配置）。 */
            /* 先发一条"提前的" configure（Chrome 拿到尺寸才会去分配 buffer），
             * 但**不置 configured**：xdg-shell 要求初始 configure 出现在客户端
             * 首次 commit 之后，提前发的那条 Chrome 可能按协议丢弃（现场表现为
             * 它永远看不到 ACTIVATED 状态、按键不往 renderer 转）。所以
             * commit 那条路径保留，保证 commit 之后一定再发一条合法的。 */
            ev_configure(o, tl);
        } else if (opcode == 4) {                    /* ack_configure */
            r_u32(r);
        }
        break;
    case C6WL_T_XDG_TOPLEVEL:
        /* set_title/app_id/... 忽略；move/resize 也无窗口管理器。
         * 但 set_fullscreen/unset_fullscreen 必须处理：Chrome --kiosk 会先请求
         * 全屏，然后等一个带 FULLSCREEN 状态的 configure 才肯创建/提交首帧
         * （不然一直 buffer-less commit，屏幕上什么都没有）。 */
        if (opcode == 0) {
            obj_del(o->id);                          /* destroy */
        } else if (opcode == 11 || opcode == 12) {    /* set/unset_fullscreen */
            WlObj *xs = obj_get(o->parent);
            int want = (opcode == 11) ? 1 : 0;

            if (want != g_fullscreen) {
                WlObj *sf = xs ? obj_get(xs->parent) : (WlObj *)0;

                g_fullscreen = want;
                g_fullscreen_surf = (want && sf) ? sf->id : 0u;
                if (getenv("C6WL_DEBUG"))
                    dprintf(2, "EV fullscreen=%d tl=%u surf=%u\n",
                            want, o->id, g_fullscreen_surf);
                if (xs) ev_configure(xs, o);
            }
        }
        break;
    case C6WL_T_SURFACE:
        if (opcode == 0) {                           /* destroy */
            WlObj *out = first_output();
            uint32_t sid = o->id;
            uint32_t bid = o->buffer_id;
            uint32_t cbs[8];
            int ncb = o->ncallbacks;
            int i;
            if (out) ev_surface_leave(o, out);       /* P1-1 */
            if (bid) ev_buffer_release(bid);
            if (ncb > (int)(sizeof(cbs) / sizeof(cbs[0])))
                ncb = (int)(sizeof(cbs) / sizeof(cbs[0]));
            memcpy(cbs, o->pending_callbacks, sizeof(cbs[0]) * (size_t)ncb);
            o->ncallbacks = 0;
            for (i = 0; i < ncb; i++) ev_done(cbs[i]);
            obj_del(sid);
        } else if (opcode == 1) {                    /* attach */
            uint32_t bid = r_u32(r);
            r_i32(r); r_i32(r);
            if (bid != 0) {
                WlObj *nb = obj_get(bid);
                if (nb && nb->type == C6WL_T_BUFFER) nb->released = 0;
            }
            if (o->buffer_id != 0 && o->buffer_id != bid) {
                ev_buffer_release(o->buffer_id);     /* 旧 buffer 被替换 */
            }
            o->buffer_id = bid;
            o->has_buffer = bid != 0;
        } else if (opcode == 2) {                    /* damage */
            r_i32(r); r_i32(r); r_i32(r); r_i32(r);
        } else if (opcode == 3) {                    /* frame */
            uint32_t id = r_u32(r);
            obj_new(id, C6WL_T_CALLBACK, o->id);
            if (o->ncallbacks < (int)(sizeof(o->pending_callbacks) / sizeof(uint32_t))) {
                o->pending_callbacks[o->ncallbacks++] = id;
            } else {
                ev_done(id);                         /* 队列满：立即完成，避免客户端卡住 */
            }
        } else if (opcode == 6) {                    /* commit */
            WlObj *xs = surface_xdg(o);
            WlObj *tl = surface_toplevel(o);
            /* 初始 configure 只等该 xdg_surface 的首次 commit：正常是
             * buffer-less 的初始化 commit；若客户端先 commit 后建
             * xdg_surface，则第一次带 buffer 的 commit 也算首次。 */
            if (xs && !o->configured) {
                ev_configure(xs, tl);
                o->configured = 1;
            }
            if (o->has_buffer) {
                if (getenv("C6WL_DEBUG") && g_surface_id != o->id)
                    dprintf(2, "EV composite cli=%d surf=%u (was %u cli=%d)\n",
                            g_cur, o->id, g_surface_id, g_surface_cli);
                g_surface_id = o->id;
                g_surface_cli = g_cur;
                if (g_pointer_id != 0u) {
                    uint8_t pb[20]; size_t po = 0;
                    put_u32(pb, &po, ++g_serial);
                    put_u32(pb, &po, o->id);
                    put_i32(pb, &po, (int32_t)(g_ptr_x << 8));
                    put_i32(pb, &po, (int32_t)(g_ptr_y << 8));
                    send_msg(g_pointer_id, 0, pb, po);   /* enter */
                }
                if (g_keyboard_id != 0u) {
                    uint8_t kb[16]; size_t ko = 0;
                    put_u32(kb, &ko, ++g_serial);
                    put_u32(kb, &ko, o->id);
                    put_array_empty(kb, &ko);
                    send_msg(g_keyboard_id, 1, kb, ko);  /* enter */
                }
                /* 没有窗口管理器，屏幕上只能画一个窗口：优先请求全屏的那个
                 * （kiosk 应用窗口）。但在它出第一帧之前不能黑屏，所以全屏窗口
                 * 还没画过时先让别的窗口上屏。 */
                if (g_activation_pending != 0u) {
                    WlObj *xs = surface_xdg(o);

                    g_activation_pending = 0u;
                    g_active_surf = o->id;
                    if (xs != (WlObj *)0) {
                        ev_configure(xs, surface_toplevel(o));
                    }
                }
                if (g_fullscreen_surf == 0u || g_fullscreen_surf == o->id) {
                    composite(o);
                    if (g_fullscreen_surf != 0u && o->id == g_fullscreen_surf)
                        g_fullscreen_painted = 1;
                } else if (!g_fullscreen_painted) {
                    composite(o);
                }
                {
                    uint32_t cbs[8];
                    int ncb = o->ncallbacks;
                    int i;
                    if (ncb > (int)(sizeof(cbs) / sizeof(cbs[0])))
                        ncb = (int)(sizeof(cbs) / sizeof(cbs[0]));
                    memcpy(cbs, o->pending_callbacks, sizeof(cbs[0]) * (size_t)ncb);
                    o->ncallbacks = 0;
                    for (i = 0; i < ncb; i++) ev_done(cbs[i]);
                }
            }
        }
        break;
    case C6WL_T_BUFFER:
        if (opcode == 0) {
            surface_forget_buffer(o->id);
            obj_del(o->id);
        }
        break;
    case C6WL_T_SUBCOMPOSITOR:
        if (opcode == 0) {
            uint32_t id = r_u32(r), surf = r_u32(r), parent = r_u32(r);
            obj_new(id, C6WL_T_DUMMY, o->id);
            /* 记下父子关系：键盘焦点必须落在 toplevel 的根 surface 上，
             * 落在 subsurface 上时 Chrome 的 WaylandEventSource 找不到对应
             * 的 WaylandWindow（FromWlSurface 返回空），按键会被静默丢掉。 */
            sub_parent_set(surf, parent);
        }
        break;
    case C6WL_T_DATA_MGR:
        if (opcode == 0) {
            uint32_t id = r_u32(r), seat = r_u32(r);
            (void)seat;
            obj_new(id, C6WL_T_DUMMY, o->id);
        }
        break;
    case C6WL_T_ACTIVATION:
        if (opcode == 0) {                        /* get_activation_token */
            uint32_t id = r_u32(r);

            obj_new(id, C6WL_T_ACT_TOKEN, o->id);
        } else if (opcode == 1) {                 /* activate(token, surface) */
            uint32_t tok = r_u32(r);
            uint32_t sid = r_u32(r);
            WlObj *sf;

            if (sid == 0u) {
                sid = g_act_token_surf;           /* 有的客户端只在 token 上设 surface */
            }
            if (sid == 0u) {
                /* xdg_activation 允许 surface=NULL（"激活这个应用"）：挑一个
                 * 合理的窗口——优先 kiosk 全屏窗口，其次当前上屏的那个。 */
                sid = (g_fullscreen_surf != 0u) ? g_fullscreen_surf : g_surface_id;
            }
            if (sid == 0u) {
                /* 窗口还没提交过：先记下"这个应用要激活"，等它出第一帧再补。 */
                g_activation_pending = 1u;
            }
            sf = obj_get(sid);

            if (getenv("C6WL_DEBUG"))
                dprintf(2, "EV activate tok=%u surf=%u\n", tok, sid);
            /* 把该 surface 标成激活：重发一条带 ACTIVATED 的 configure，并把
             * 键盘焦点给它。没有窗口管理器时，这是 Chrome 拿到"窗口是前台
             * 窗口"的唯一途径（否则按键不会转给 renderer）。 */
            if (sf != (WlObj *)0) {
                WlObj *xs = surface_xdg(sf);

                g_surface_id = sid;
                g_active_surf = sid;
                if (xs != (WlObj *)0) {
                    ev_configure(xs, surface_toplevel(sf));
                }
            }
        }
        break;
    case C6WL_T_ACT_TOKEN:
        if (opcode == 3) {                        /* commit：回 done(serial) */
            uint8_t b[8]; size_t z = 0;

            put_u32(b, &z, ++g_serial);
            send_msg(o->id, 0, b, z);             /* xdg_activation_token_v1.done */
        } else if (opcode == 2) {                 /* set_surface(surface) */
            g_act_token_surf = r_u32(r);
            if (getenv("C6WL_DEBUG"))
                dprintf(2, "EV act-token surf=%u\n", g_act_token_surf);
        } else {
            (void)r_u32(r);                       /* set_serial/set_app_id */
        }
        break;
    case C6WL_T_DUMMY:
        break;
    case C6WL_T_SEAT:
        if (opcode == 0) {                           /* get_pointer */
            uint32_t id = r_u32(r);
            obj_new(id, C6WL_T_POINTER, o->id);
            g_pointer_id = id;
            g_pointer_cli = g_cur;
        } else if (opcode == 1) {                    /* get_keyboard */
            uint32_t id = r_u32(r);
            WlObj *k = obj_new(id, C6WL_T_KEYBOARD, o->id);
            g_keyboard_id = id;
            g_keyboard_cli = g_cur;
            if (g_nkb < (unsigned)(sizeof(g_kb_ids) / sizeof(g_kb_ids[0]))) {
                g_kb_ids[g_nkb++] = id;
            }
            if (getenv("C6WL_DEBUG"))
                dprintf(2, "EV get_keyboard cli=%d kb=%u surf_cli=%d surf=%u\n",
                        g_cur, id, g_surface_cli, g_surface_id);
            if (k) {
                /* 内置 US keymap：EVDEV 的 keycode 偏移 8 后映射到 XKB keycode，
                 * 这里只发一个最小 keymap，Chrome 拿它做键位解释。 */
                /* 优先用 rootfs 里宿主 xkbcomp 展开好的自包含 keymap：
                 * 带 include 的最小 keymap 要靠客户端自己的 xkbcommon 去
                 * /usr/share/X11/xkb 展开，失败时 Chrome 会静默丢键。 */
                static char map[65536];
                static size_t maplen;
                int fd;
                int mf;

                if (maplen == 0u) {
                    mf = open("/usr/share/c6wl/keymap.xkb", O_RDONLY);
                    if (mf >= 0) {
                        ssize_t got = read(mf, map, sizeof(map) - 1u);
                        close(mf);
                        if (got > 0) maplen = (size_t)got;
                    }
                    if (maplen == 0u) {
                        static const char mini[] =
                            "xkb_keymap {\n"
                            "xkb_keycodes { include \"evdev+aliases(qwerty)\" };\n"
                            "xkb_types { include \"complete\" };\n"
                            "xkb_compat { include \"complete\" };\n"
                            "xkb_symbols { include \"pc+us\" };\n"
                            "};\n";
                        memcpy(map, mini, sizeof(mini));
                        maplen = sizeof(mini);
                    }
                }
                fd = memfd_create("c6wl-keymap", 0);
                if (fd >= 0) {
                    uint8_t b[1024]; size_t z = 0;
                    off_t sz = (off_t)maplen;
                    if (write(fd, map, maplen) < 0) { /* ignore */ }
                    /* wl_keyboard.keymap(format, fd, size)：fd 走 SCM_RIGHTS */
                    put_u32(b, &z, 1u);            /* XKB_V1 */
                    put_u32(b, &z, (uint32_t)sz);
                    send_msg_fd(k->id, 0, b, z, fd);
                    close(fd);
                }
            }
        }
        break;
    default:
        break;
    }
}

/* ---- socket ---- */

static void server_socket(const char *path)
{
    struct sockaddr_un a;
    int one = 1;
    if (strlen(path) >= sizeof(a.sun_path)) die("socket path too long");
    unlink(path);
    g_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (g_fd < 0) die("socket");
    memset(&a, 0, sizeof(a));
    a.sun_family = AF_UNIX;
    strcpy(a.sun_path, path);
    setsockopt(g_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    if (bind(g_fd, (struct sockaddr *)&a, sizeof(a)) != 0) die("bind");
    if (listen(g_fd, 1) != 0) die("listen");
    chmod(path, 0600);
}

static int open_fb(const char *path)
{
    struct fb_var_screeninfo vi;
    struct fb_fix_screeninfo fi;
    if (!path || !*path) return 0;
    g_fb_fd = open(path, O_RDWR);
    if (g_fb_fd < 0) return -1;
    if (ioctl(g_fb_fd, FBIOGET_VSCREENINFO, &vi) != 0 ||
        ioctl(g_fb_fd, FBIOGET_FSCREENINFO, &fi) != 0) {
        return -1;
    }
    g_width = vi.xres;
    g_height = vi.yres;
    g_fb_len = (size_t)fi.line_length * g_height;
    g_fb = mmap(NULL, g_fb_len, PROT_READ | PROT_WRITE, MAP_SHARED, g_fb_fd, 0);
    if (g_fb == MAP_FAILED) { g_fb = NULL; return -1; }
    return 0;
}

/* 把键盘焦点交给"当前上屏的那个 surface"。
 * Chrome 只有在收到某个 wl_surface 的 wl_keyboard.enter 之后才会把按键送进
 * 那个窗口；而 enter 只在"带 buffer 的 commit"里发。G5 的应用窗口只提交一次
 * （之后都是 GPU 侧的另一条连接在提交），键盘对象又是在它提交之后才 bind 的，
 * 于是那个窗口永远没收到 enter —— 按键到了客户端却被丢掉。这里在按键到达时
 * 补一次 enter + modifiers。 */
/* subsurface → parent surface（Wayland 的 subsurface 可以有嵌套）。 */
static uint32_t g_sub_parent[128];
static uint32_t g_sub_child[128];
static unsigned g_nsub;

static void sub_parent_set(uint32_t child, uint32_t parent)
{
    unsigned i;

    for (i = 0u; i < g_nsub; i++) {
        if (g_sub_child[i] == child) {
            g_sub_parent[i] = parent;
            return;
        }
    }
    if (g_nsub < (unsigned)(sizeof(g_sub_child) / sizeof(g_sub_child[0]))) {
        g_sub_child[g_nsub] = child;
        g_sub_parent[g_nsub] = parent;
        g_nsub++;
    }
}

/* 沿着 subsurface 链往上找到根 surface（toplevel 的那个）。 */
static uint32_t surface_root(uint32_t id)
{
    unsigned depth;

    for (depth = 0u; depth < 8u; depth++) {
        unsigned i;
        uint32_t up = 0u;

        for (i = 0u; i < g_nsub; i++) {
            if (g_sub_child[i] == id) {
                up = g_sub_parent[i];
                break;
            }
        }
        if (up == 0u || up == id) {
            break;
        }
        id = up;
    }
    return id;
}

/* 真正显示页面的 surface：上屏面积最大的那个。Chrome 的 Wayland 后端会
 * 同时存在多个 xdg_toplevel（应用窗口 + 对话框/错误页），把 enter/按键发给
 * 对话框那一个时，事件全被那个窗口吃掉，renderer 永远收不到 —— 这就是
 * "键盘按了没反应、DOM 不变"的直接原因。 */
static uint32_t input_target_surface(void)
{
    uint32_t i;
    uint32_t best = 0u;
    uint64_t best_area = 0ull;

    for (i = 0u; i < 256u; i++) {
        uint32_t oid = i;

        if (g_surf_area[i] == 0ull) {
            continue;
        }
        if (obj_get(oid) == (WlObj *)0) {
            continue;
        }
        if (g_surf_area[i] > best_area) {
            best_area = g_surf_area[i];
            best = oid;
        }
    }
    if (best == 0u) {
        return 0u;
    }
    return surface_root(best);
}

static void kb_focus_surface(void)
{
    unsigned i;
    /* 焦点要给"应用窗口"，不是"最后提交的那个 surface"：Chrome 会同时提交
     * 多个 surface（应用窗口 + 其它 WebUI 窗口），后者拿到 enter 时按键就
     * 进了没有内容的那个窗口。kiosk 应用窗口（请求过全屏的那个）优先。 */
    {
        uint32_t tgt = input_target_surface();

        if (tgt != 0u) {
            g_surface_id = tgt;
        } else if (g_fullscreen_surf != 0u) {
            g_surface_id = g_fullscreen_surf;
        }
    }
    /* 焦点 surface 必须是根（toplevel）surface：子 surface 上 enter 时
     * Chrome 找不到对应的 WaylandWindow，按键会被丢掉。 */
    g_surface_id = surface_root(g_surface_id);
    uint8_t b[32];
    size_t o;

    if (g_nkb == 0u || g_surface_id == 0u) {
        return;
    }
    /* 先把窗口"激活"一遍：Chrome 认为窗口是前台窗口才会把键盘事件转给
     * renderer（没有 ACTIVATED 时按键会在浏览器进程里被丢掉）。 */
    {
        WlObj *sf = obj_get(g_surface_id);
        WlObj *xs = (sf != (WlObj *)0) ? surface_xdg(sf) : (WlObj *)0;

        if (xs != (WlObj *)0) {
            ev_configure(xs, surface_toplevel(sf));
        }
    }
    /* enter + modifiers 必须发给**每一个** wl_keyboard：Chrome 会 bind 两个
     * 键盘对象（主输入 + IME/子 seat），只给最后一个发 enter 时，真正处理
     * 输入的那个对象永远没有焦点，按键就静默丢掉。 */
    for (i = 0u; i < g_nkb; i++) {
        if (g_kb_enter[i] == g_surface_id) {
            continue;
        }
        o = 0;
        put_u32(b, &o, ++g_serial);
        put_u32(b, &o, g_surface_id);
        put_array_empty(b, &o);
        send_msg(g_kb_ids[i], 1, b, o);      /* wl_keyboard.enter */
        o = 0;
        put_u32(b, &o, ++g_serial);
        put_u32(b, &o, 0u);                  /* depressed */
        put_u32(b, &o, 0u);                  /* latched */
        put_u32(b, &o, 0u);                  /* locked */
        put_u32(b, &o, 0u);                  /* group */
        send_msg(g_kb_ids[i], 4, b, o);      /* wl_keyboard.modifiers */
        g_kb_enter[i] = g_surface_id;
    }
    g_kb_enter_surf = g_surface_id;
    if (getenv("C6WL_DEBUG"))
        dprintf(2, "EV kb-focus surf=%u\n", g_surface_id);
}

static void input_handle(const struct input_event *ev)
{
    /* 输入事件只发给拥有 pointer/keyboard 的那个客户端 */
    if (g_pointer_cli >= 0 && g_cfd[g_pointer_cli] >= 0) {
        cli_use(g_pointer_cli);
    } else if (g_keyboard_cli >= 0 && g_cfd[g_keyboard_cli] >= 0) {
        cli_use(g_keyboard_cli);
    }
    if (ev->type == EV_REL && g_pointer_id != 0u) {
        if (ev->code == REL_X) g_ptr_x += ev->value;
        if (ev->code == REL_Y) g_ptr_y += ev->value;
        if (g_ptr_x < 0) g_ptr_x = 0;
        if (g_ptr_y < 0) g_ptr_y = 0;
        if ((uint32_t)g_ptr_x >= g_width) g_ptr_x = (int)g_width - 1;
        if ((uint32_t)g_ptr_y >= g_height) g_ptr_y = (int)g_height - 1;
        {
            uint8_t b[16]; size_t o = 0;
            put_u32(b, &o, ++g_serial);
            put_u32(b, &o, 0u);                  /* time */
            put_i32(b, &o, (int32_t)(g_ptr_x << 8));
            put_i32(b, &o, (int32_t)(g_ptr_y << 8));
            send_msg(g_pointer_id, 2, b, o);     /* wl_pointer.motion */
        ptr_frame();
        }
        return;
    }
    if (ev->type == EV_KEY && ev->code == BTN_LEFT && g_pointer_id != 0u) {
        uint8_t b[20]; size_t o = 0;
        put_u32(b, &o, ++g_serial);
        put_u32(b, &o, 0u);
        put_u32(b, &o, (uint32_t)BTN_LEFT);
        put_u32(b, &o, ev->value ? 1u : 0u);
        send_msg(g_pointer_id, 3, b, o);         /* wl_pointer.button */
        ptr_frame();
        return;
    }
    if (ev->type == EV_KEY && g_keyboard_id != 0u) {
        uint8_t b[16]; size_t o;
        unsigned i;

        /* 诊断：按键之前先给指针一次"点击"，看 Chrome 是不是要 pointer-down
         * 才会把窗口激活（Aura 的 click-to-focus）。 */
        if ((getenv("C6WL_CLICK_FOCUS") || getenv("C6WL_CLICK_ONLY")) &&
            g_pointer_id != 0u) {
            uint8_t pb[24]; size_t po;
            uint32_t tgt = input_target_surface();

            if (tgt != 0u) {
                g_surface_id = tgt;
            }
            po = 0;
            put_u32(pb, &po, ++g_serial);
            put_u32(pb, &po, g_surface_id);
            put_i32(pb, &po, (int32_t)(g_ptr_x << 8));
            put_i32(pb, &po, (int32_t)(g_ptr_y << 8));
            send_msg(g_pointer_id, 0, pb, po);       /* wl_pointer.enter */
            ptr_frame();
            po = 0;
            put_u32(pb, &po, ++g_serial);
            put_u32(pb, &po, 0u);
            put_i32(pb, &po, (int32_t)(g_ptr_x << 8));
            put_i32(pb, &po, (int32_t)(g_ptr_y << 8));
            send_msg(g_pointer_id, 2, pb, po);       /* wl_pointer.motion */
            ptr_frame();
            po = 0;
            put_u32(pb, &po, ++g_serial);
            put_u32(pb, &po, 0u);
            put_u32(pb, &po, 0x110u);                /* BTN_LEFT */
            put_u32(pb, &po, 1u);
            send_msg(g_pointer_id, 3, pb, po);       /* wl_pointer.button down */
            ptr_frame();
            po = 0;
            put_u32(pb, &po, ++g_serial);
            put_u32(pb, &po, 0u);
            put_u32(pb, &po, 0x110u);
            put_u32(pb, &po, 0u);
            send_msg(g_pointer_id, 3, pb, po);       /* wl_pointer.button up */
            ptr_frame();
        }
        /* 诊断：只要指针事件、不转发键盘 —— 用来分辨"Chrome 的 Wayland 输入
         * 整条路都死了"还是"只有键盘这一路丢了"。 */
        if (getenv("C6WL_CLICK_ONLY")) {
            /* 诊断：事件发完之后隔一会儿看 Chrome 到底读没读 —— 0x2d2 返回
             * 本进程某个 fd 的 unix 收包队列剩余字节数。队列一直不空就是
             * "对端事件循环冻住了"，立刻变空就是"读了但丢了"。 */
            {
                unsigned long long q[3] = {0ull, 0ull, 0ull};

                (void)syscall(0x2d3, (long)g_client,
                              (long)(unsigned long)q, 0, 0, 0, 0);
                dprintf(2, "WLDBG t0 own=%llu peer=%llu shutdown=%llu\n",
                        q[0], q[1], q[2]);
                usleep(300000);
                (void)syscall(0x2d3, (long)g_client,
                              (long)(unsigned long)q, 0, 0, 0, 0);
                dprintf(2, "WLDBG t300 own=%llu peer=%llu shutdown=%llu\n",
                        q[0], q[1], q[2]);
                usleep(700000);
                (void)syscall(0x2d3, (long)g_client,
                              (long)(unsigned long)q, 0, 0, 0, 0);
                dprintf(2, "WLDBG t1s own=%llu peer=%llu shutdown=%llu\n",
                        q[0], q[1], q[2]);
            }
            return;
        }
        kb_focus_surface();
        for (i = 0u; i < g_nkb; i++) {
            o = 0;
            put_u32(b, &o, ++g_serial);
            put_u32(b, &o, 0u);
            put_u32(b, &o, (uint32_t)ev->code);
            put_u32(b, &o, ev->value ? 1u : 0u);
            send_msg(g_kb_ids[i], 3, b, o);      /* wl_keyboard.key */
        }
        if (g_nkb != 0u) {
            goto key_done;
        }
        o = 0;
        put_u32(b, &o, ++g_serial);
        put_u32(b, &o, 0u);
        put_u32(b, &o, (uint32_t)ev->code);
        put_u32(b, &o, ev->value ? 1u : 0u);
        send_msg(g_keyboard_id, 3, b, o);        /* wl_keyboard.key */
key_done:;
    }
}

static int client_read_(void)
{
    uint8_t buf[WL_MAX_MSG * 2];
    uint8_t cmsgbuf[CMSG_SPACE(sizeof(int) * 4)];
    struct iovec iov = { buf, sizeof(buf) };
    struct msghdr mh;
    ssize_t n;
    int fd = -1;
    struct cmsghdr *cm;

    memset(&mh, 0, sizeof(mh));
    mh.msg_iov = &iov;
    mh.msg_iovlen = 1;
    mh.msg_control = cmsgbuf;
    mh.msg_controllen = sizeof(cmsgbuf);
    n = recvmsg(g_client, &mh, 0);
    if (n <= 0) {
        return -1;
    }
    for (cm = CMSG_FIRSTHDR(&mh); cm; cm = CMSG_NXTHDR(&mh, cm)) {
        if (cm->cmsg_level == SOL_SOCKET && cm->cmsg_type == SCM_RIGHTS) {
            memcpy(&fd, CMSG_DATA(cm), sizeof(int));
            g_fd_pending = fd;
        }
    }
    {
        size_t off = 0;
        while (off + 8u <= (size_t)n) {
            uint32_t oid, w;
            uint16_t op;
            size_t msz;
            Reader rr;
            memcpy(&oid, buf + off, 4u);
            memcpy(&w, buf + off + 4u, 4u);
            op = (uint16_t)(w & 0xFFFFu);
            msz = (size_t)(w >> 16);
            if (msz < 8u || off + msz > (size_t)n) break;
            rr.p = buf + off + 8u;
            rr.n = msz - 8u;
            rr.off = 0;
            dispatch(oid, op, &rr, fd);
            fd = -1;
            off += msz;
        }
    }
    return 0;
}

int main(int argc, char **argv)
{
    const char *sockpath = NULL;
    const char *fbpath = "/dev/fb0";
    char sockbuf[256];
    int i;

    for (i = 1; i < argc; i++) {
        if (!strncmp(argv[i], "--socket=", 9)) sockpath = argv[i] + 9;
        else if (!strncmp(argv[i], "--fb=", 5)) fbpath = argv[i] + 5;
        else if (!strncmp(argv[i], "--output=", 9)) { g_out = argv[i] + 9; fbpath = ""; }
        else if (!strncmp(argv[i], "--width=", 8)) g_width = (uint32_t)atoi(argv[i] + 8);
        else if (!strncmp(argv[i], "--height=", 9)) g_height = (uint32_t)atoi(argv[i] + 9);
        else if (!strncmp(argv[i], "--frames=", 9)) g_max_frames = atoi(argv[i] + 9);
        else if (!strncmp(argv[i], "--input=", 8)) g_input_fd = open(argv[i] + 8, O_RDONLY | O_NONBLOCK);
    }
    if (!sockpath) {
        const char *xdg = getenv("XDG_RUNTIME_DIR");
        snprintf(sockbuf, sizeof(sockbuf), "%s/wayland-0",
                 (xdg && *xdg) ? xdg : "/tmp");
        sockpath = sockbuf;
    }
    signal(SIGPIPE, SIG_IGN);
    for (i = 0; i < C6WL_MAX_CLI; i++) g_cfd[i] = -1;
    g_cur = 0;
    cli_use(0);
    (void)obj_new(1u, C6WL_T_DISPLAY, 0u);
    cli_done();
    if (open_fb(fbpath) != 0 && !g_out) {
        die("open fb");
    }
    /* open_fb 会按 /dev/fb0 的 FBIOGET_VSCREENINFO 覆盖 g_width/g_height，
     * canvas 必须在那之后再分配，避免 fb 实际尺寸大于命令行参数时越界。 */
    g_canvas = calloc((size_t)g_width * g_height, 4u);
    if (!g_canvas) die("calloc");
    server_socket(sockpath);
    dprintf(1, "c6wl: listening on %s (%ux%u)\n", sockpath, g_width, g_height);
    while (g_running) {
        struct pollfd pf[C6WL_MAX_CLI + 2];
        int slot[C6WL_MAX_CLI + 2];      /* pf 下标 -> 客户端下标 */
        int nf = 0;
        int li;
        int ii = -1;
        int pr;
        int i;

        pf[nf].fd = g_fd;                /* 监听 socket：新客户端随时接 */
        pf[nf].events = POLLIN;
        pf[nf].revents = 0;
        li = nf;
        nf++;
        for (i = 0; i < C6WL_MAX_CLI; i++) {
            if (g_cfd[i] < 0) continue;
            pf[nf].fd = g_cfd[i];
            pf[nf].events = POLLIN;
            pf[nf].revents = 0;
            slot[nf] = i;
            nf++;
        }
        if (g_input_fd >= 0) {
            pf[nf].fd = g_input_fd;
            pf[nf].events = POLLIN;
            pf[nf].revents = 0;
            ii = nf;
            nf++;
        }
        pr = poll(pf, (nfds_t)nf, 500);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;
        if ((pf[li].revents & POLLIN) != 0) {
            int c = accept(g_fd, NULL, NULL);
            int k = -1;

            for (i = 0; i < C6WL_MAX_CLI; i++) {
                if (g_cfd[i] < 0) { k = i; break; }
            }
            if (c < 0) {
                /* 没接住就算了 */
            } else if (k < 0) {
                dprintf(2, "c6wl: 客户端太多，拒绝 fd=%d\n", c);
                close(c);
            } else {
                g_cfd[k] = c;
                g_nobjs[k] = 0;
                g_ncli++;
                cli_use(k);
                (void)obj_new(1u, C6WL_T_DISPLAY, 0u);
                cli_done();
                dprintf(1, "c6wl: client %d connected (fd=%d)\n", k, c);
            }
        }
        for (i = 0; i < nf; i++) {
            int cli;

            if (i == li || i == ii) continue;
            if ((pf[i].revents & (POLLIN | POLLHUP | POLLERR)) == 0) continue;
            cli = slot[i];
            cli_use(cli);
            if (client_read_() != 0) {
                int k;

                /* 该客户端断开：关掉它的对象 fd 和连接，其它客户端继续服务 */
                for (k = 0; k < g_nobj; k++) {
                    if (g_obj[k].fd >= 0) close(g_obj[k].fd);
                }
                g_nobj = 0;
                g_nobjs[cli] = 0;
                close(g_cfd[cli]);
                g_cfd[cli] = -1;
                if (g_ncli > 0) g_ncli--;
                g_fd_pending = -1;
                if (g_pointer_cli == cli) { g_pointer_cli = -1; g_pointer_id = 0u; }
                if (g_keyboard_cli == cli) { g_keyboard_cli = -1; g_keyboard_id = 0u; }
                dprintf(1, "c6wl: client %d disconnected\n", cli);
            } else {
                cli_done();
            }
        }
        if (ii >= 0 && (pf[ii].revents & POLLIN) != 0) {
            struct input_event ev[32];
            ssize_t r = read(g_input_fd, ev, sizeof(ev));
            ssize_t k;
            for (k = 0; k + (ssize_t)sizeof(ev[0]) <= r; k += (ssize_t)sizeof(ev[0])) {
                input_handle(&ev[k / (ssize_t)sizeof(ev[0])]);
            }
        }
    }
    if (g_out) {
        ppm_write();
        dprintf(1, "c6wl: output %s (%d frames)\n", g_out, g_frames);
    }
    if (g_fb) munmap(g_fb, g_fb_len);
    for (i = 0; i < C6WL_MAX_CLI; i++) {
        if (g_cfd[i] >= 0) close(g_cfd[i]);
    }
    close(g_fd);
    unlink(sockpath);
    free(g_canvas);
    return 0;
}
