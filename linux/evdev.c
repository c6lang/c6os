/* G2：/dev/input/event0 —— 最小 evdev（docs/linux-abi-gui-chrome.md §3.3）。
 *
 *   - input_event 是 x86-64 Linux 的 24 B 布局：timeval(16) + type/code(4) +
 *     value(4)，一个字节都不能差；
 *   - read() 按整事件返回（len < 24 报 EINVAL）；空队列返回 -EAGAIN，由
 *     linux/fs.c 的阻塞循环决定是 lx_proc_block 还是把 EAGAIN 透给用户；
 *   - poll() 有事件报 POLLIN；
 *   - C6EVIOCINJECT 是 TDD 私有注入通道（x86 的 i8042 真路径是 G2b），
 *     生产内核用 -DC6OS_TEST_HOOKS=0 关掉。
 *
 * 队列只有一个：event0 是整机唯一的虚拟输入设备，多 open 共享同一个
 * 硬件的语义（Linux evdev 每 client 一份队列，等真驱动时再拆）。 */
#include "c6os/types.h"
#include "c6os/port.h"
#include "c6os/linux_abi.h"
#include "c6os/linux_proc.h"
#include "c6os/linux_dev.h"

#define EV_QMAX      64u
#define EV_SIZE      24u

#define EV_SYN       0u
#define EV_KEY       1u
/* G8：Linux input 的电源/睡眠键码（evdev 定义，不是 PS/2 扫描码） */
#define KEY_POWER    116
#define KEY_SLEEP    142
#define EV_REL       2u
#define EV_ABS       3u

#define SYN_REPORT   0u

#define KEY_ENTER    28u
#define KEY_A        30u
#define KEY_Z        44u
#define KEY_SPACE    57u
/* PS/2 set-1 → Linux keycode 需要的其余键（include/uapi/linux/input-event-codes.h
 * 里的数值，只抄用得到的）。 */
#define KEY_ESC         1u
#define KEY_1           2u
#define KEY_2           3u
#define KEY_3           4u
#define KEY_4           5u
#define KEY_5           6u
#define KEY_6           7u
#define KEY_7           8u
#define KEY_8           9u
#define KEY_9          10u
#define KEY_0          11u
#define KEY_MINUS      12u
#define KEY_EQUAL      13u
#define KEY_BACKSPACE  14u
#define KEY_TAB        15u
#define KEY_Q          16u
#define KEY_W          17u
#define KEY_E          18u
#define KEY_R          19u
#define KEY_T          20u
#define KEY_Y          21u
#define KEY_U          22u
#define KEY_I          23u
#define KEY_O          24u
#define KEY_P          25u
#define KEY_LEFTBRACE  26u
#define KEY_RIGHTBRACE 27u
#define KEY_LEFTCTRL   29u
#define KEY_S          31u
#define KEY_D          32u
#define KEY_F          33u
#define KEY_G          34u
#define KEY_H          35u
#define KEY_J          36u
#define KEY_K          37u
#define KEY_L          38u
#define KEY_SEMICOLON  39u
#define KEY_APOSTROPHE 40u
#define KEY_GRAVE      41u
#define KEY_LEFTSHIFT  42u
#define KEY_BACKSLASH  43u
#define KEY_X          45u
#define KEY_C          46u
#define KEY_V          47u
#define KEY_B          48u
#define KEY_N          49u
#define KEY_M          50u
#define KEY_COMMA      51u
#define KEY_DOT        52u
#define KEY_SLASH      53u
#define KEY_RIGHTSHIFT 54u
#define KEY_KPASTERISK 55u
#define KEY_LEFTALT    56u
#define KEY_CAPSLOCK   58u
#define KEY_UP         103u
#define KEY_LEFT       105u
#define KEY_RIGHT      106u
#define KEY_DOWN       108u
#define KEY_KPENTER    96u

#define REL_X        0u
#define REL_Y        1u
#define ABS_X        0u
#define ABS_Y        1u

#define EV_VERSION   0x010001u

#define EVIOCGVERSION 0x80044501u
#define EVIOCGID      0x80084502u
#define EVIOCGNAME   0x80404506u          /* 实际按请求里的 size 字段变长 */
#define C6EVIOCINJECT 0x401845f0u         /* _IOW('E', 0xf0, struct input_event) */

#define FB_W 1280
#define FB_H 800

/* x86-64 Linux 的 timeval 是两个 64 位；下面 padding 让结构体正好 24 B。 */
typedef struct {
    u64 sec;
    u64 usec;
    u16 type;
    u16 code;
    i32 value;
} LxInputEvent;

typedef struct {
    u16 bustype;
    u16 vendor;
    u16 product;
    u16 version;
} LxInputId;

typedef struct {
    i32 value;
    i32 minimum;
    i32 maximum;
    i32 fuzz;
    i32 flat;
    i32 resolution;
} LxInputAbsinfo;

typedef struct {
    LxInputEvent q[EV_QMAX];
    u32 head;
    u32 tail;
    u32 count;
} LxEvdev;

static LxEvdev g_ev;

/* Linux 的 evdev 是**每个打开实例一份队列**：多个读者（合成器 c6wl 和 CDP
 * 输入桥 g5keysend）各自看到完整的事件流，谁都不抢谁的。以前全局只有一条
 * 队列，第二个读者会把事件从第一个读者嘴里吃掉。 */
#define EV_MAX_OPEN 8
typedef struct {
    LxEvdev q;
    int in_use;
} LxEvOpen;
static LxEvOpen g_ev_open[EV_MAX_OPEN];

/* 取这次 open 的私有队列：第一次用时从槽位里分配并挂到 f->fh 上。 */
static LxEvdev *ev_slot_(struct LxOsFile *f)
{
    unsigned i;

    if (f == (struct LxOsFile *)0) {
        return (LxEvdev *)0;
    }
    if (f->fh != (void *)0 && f->fh != (void *)&g_ev) {
        return (LxEvdev *)f->fh;
    }
    for (i = 0u; i < EV_MAX_OPEN; i++) {
        if (g_ev_open[i].in_use == 0) {
            u64 z;

            g_ev_open[i].in_use = 1;
            for (z = 0ull; z < (u64)sizeof(g_ev_open[i].q); z++) {
                ((u8 *)&g_ev_open[i].q)[z] = 0u;
            }
            f->fh = (void *)&g_ev_open[i].q;
            return &g_ev_open[i].q;
        }
    }
    /* 槽位用完了：退化成共享队列（至少还能工作，只是会和别人抢）。 */
    f->fh = (void *)&g_ev;
    return &g_ev;
}

static void ev_close_(struct LxOsFile *f)
{
    unsigned i;

    if (f == (struct LxOsFile *)0) {
        return;
    }
    for (i = 0u; i < EV_MAX_OPEN; i++) {
        if ((void *)&g_ev_open[i].q == f->fh) {
            g_ev_open[i].in_use = 0;
            break;
        }
    }
    f->fh = (void *)0;
}

_Static_assert(sizeof(LxInputEvent) == EV_SIZE, "input_event ABI");
_Static_assert(sizeof(LxInputId) == 8, "input_id ABI");
_Static_assert(sizeof(LxInputAbsinfo) == 24, "input_absinfo ABI");

static void ev_zero_(u8 *p, u64 n)
{
    u64 i;

    for (i = 0ull; i < n; i++) {
        p[i] = 0u;
    }
}

static void ev_copy_out_(u8 *dst, const LxInputEvent *src)
{
    u32 i;

    for (i = 0u; i < EV_SIZE; i++) {
        dst[i] = ((const u8 *)src)[i];
    }
}

static void ev_copy_in_(LxInputEvent *dst, const u8 *src)
{
    u32 i;

    for (i = 0u; i < EV_SIZE; i++) {
        ((u8 *)dst)[i] = src[i];
    }
}

static i64 ev_read_(struct LxOsFile *f, void *buf, u64 len)
{
    LxEvdev *e = ev_slot_(f);
    u64 take;
    u64 max;
    u64 i;

    if (e == (LxEvdev *)0) {
        return -(i64)LX_ENODEV;
    }
    if (len < EV_SIZE) {
        return -(i64)LX_EINVAL;
    }
    if (e->count == 0u) {
        return -(i64)LX_EAGAIN;             /* fs.c 决定 block 还是透传 */
    }
    max = len / EV_SIZE;
    take = (max < (u64)e->count) ? max : (u64)e->count;
    for (i = 0ull; i < take; i++) {
        u32 at = e->head;
        u8 *out = (u8 *)buf + i * EV_SIZE;

        ev_copy_out_(out, &e->q[at]);
        e->head = (e->head + 1u) % EV_QMAX;
        e->count--;
    }
    return (i64)(take * EV_SIZE);
}

static i64 ev_write_(struct LxOsFile *f, const void *buf, u64 len)
{
    (void)f;
    (void)buf;
    (void)len;
    return -(i64)LX_EINVAL;                 /* 用户不能伪造输入事件 */
}

/* ---- PS/2 键盘（i8042 IRQ1）------------------------------------------
 * port 层只负责读 0x60 并把字节丢过来；这里做 set-1 扫描码 → Linux keycode
 * 的翻译，再按 input 子系统的约定发 KEY 事件 + SYN_REPORT。只覆盖 G2/G5
 * 需要的键（字母/数字/常用符号/回车/空格/Esc/Tab/退格/方向键），其它键
 * 直接丢掉——evdev 的按键位图也只声明了这几个。 */
static const u16 g_sc1_map[0x40] = {
    0u,        KEY_ESC,   KEY_1,     KEY_2,      KEY_3,     KEY_4,
    KEY_5,     KEY_6,     KEY_7,     KEY_8,      KEY_9,     KEY_0,
    KEY_MINUS, KEY_EQUAL, KEY_BACKSPACE, KEY_TAB,
    KEY_Q,     KEY_W,     KEY_E,     KEY_R,      KEY_T,     KEY_Y,
    KEY_U,     KEY_I,     KEY_O,     KEY_P,      KEY_LEFTBRACE, KEY_RIGHTBRACE,
    KEY_ENTER, KEY_LEFTCTRL,
    KEY_A,     KEY_S,     KEY_D,     KEY_F,      KEY_G,     KEY_H,
    KEY_J,     KEY_K,     KEY_L,     KEY_SEMICOLON, KEY_APOSTROPHE, KEY_GRAVE,
    KEY_LEFTSHIFT, KEY_BACKSLASH,
    KEY_Z,     KEY_X,     KEY_C,     KEY_V,      KEY_B,     KEY_N,
    KEY_M,     KEY_COMMA, KEY_DOT,   KEY_SLASH,  KEY_RIGHTSHIFT,
    KEY_KPASTERISK, KEY_LEFTALT, KEY_SPACE, KEY_CAPSLOCK,
};

void os_kbd_scancode(u8 sc)
{
    static u8 ext;
    u16 code;
    u32 value;

    if (sc == 0xE0u) {                     /* 扩展键前缀（方向键等） */
        ext = 1u;
        return;
    }
    if (sc == 0xE1u) {                     /* Pause 之类，忽略整串 */
        ext = 0u;
        return;
    }
    if (ext != 0u) {
        ext = 0u;
        code = 0u;
        switch (sc) {
        case 0x48: code = KEY_UP; break;
        case 0x50: code = KEY_DOWN; break;
        case 0x4B: code = KEY_LEFT; break;
        case 0x4D: code = KEY_RIGHT; break;
        case 0x1C: code = KEY_KPENTER; break;
        default: break;
        }
        if (code == 0u) {
            return;
        }
    } else {
        u8 make = (u8)(sc & 0x7Fu);

        if (make >= 0x40u) {
            return;
        }
        code = g_sc1_map[make];
        if (code == 0u) {
            return;
        }
    }
    value = ((sc & 0x80u) != 0u) ? 0u : 1u;   /* bit7 = 断码（松开） */
    {
        /* 诊断：只打前 16 个事件，确认 IRQ1 → evdev 这条线通了。 */
        static u32 kbd_log_n;

        if (kbd_log_n < 16u) {
            char nb[12];
            u32 v;

            kbd_log_n++;
            port_puts("[kbd] sc=");
            v = (u32)sc;
            nb[0] = "0123456789abcdef"[(v >> 4) & 15u];
            nb[1] = "0123456789abcdef"[v & 15u];
            nb[2] = '\0';
            port_puts(nb);
            port_puts(" code=");
            v = (u32)code;
            nb[0] = "0123456789abcdef"[(v >> 12) & 15u];
            nb[1] = "0123456789abcdef"[(v >> 8) & 15u];
            nb[2] = "0123456789abcdef"[(v >> 4) & 15u];
            nb[3] = "0123456789abcdef"[v & 15u];
            nb[4] = '\0';
            port_puts(nb);
            port_puts(" val=");
            nb[0] = (char)('0' + (int)value);
            nb[1] = '\0';
            port_puts(nb);
            port_puts("\n");
        }
    }
    lx_evdev_push((u16)EV_KEY, code, (i32)value);
    lx_evdev_push((u16)EV_SYN, (u16)SYN_REPORT, 0);
    /* G8：电源键直接触发 S3（和 /sys/power/state 走同一个入口）。
     * 只在按下沿做，且必须在事件入队**之后** —— 挂起期间用户态读不到队列，
     * 恢复后按键事件仍然在，应用不会觉得"丢了一个键"。 */
    if ((u16)EV_KEY == (u16)EV_KEY && value == 1 &&
        (code == KEY_POWER || code == KEY_SLEEP)) {
        (void)lx_pm_suspend();
    }
}

static u16 ev_poll_(struct LxOsFile *f, u16 events)
{
    LxEvdev *e = ev_slot_(f);

    (void)events;
    if (e != (LxEvdev *)0 && e->count != 0u) {
        return (u16)LX_POLLIN;
    }
    return 0u;
}

static void ev_push_one_(LxEvdev *e, const LxInputEvent *ev)
{
    if (e == (LxEvdev *)0 || e->count >= EV_QMAX) {
        return;
    }
    e->q[e->tail] = *ev;
    e->tail = (e->tail + 1u) % EV_QMAX;
    e->count++;
}

void lx_evdev_push(u16 type, u16 code, i32 value)
{
    LxInputEvent ev;
    unsigned i;

    ev.sec = port_wallclock_sec();
    ev.usec = (port_cycles() / 1000ull) % 1000000ull;
    ev.type = type;
    ev.code = code;
    ev.value = value;
    /* 广播：每个打开实例都收到一份（Linux evdev 的语义）。 */
    for (i = 0u; i < EV_MAX_OPEN; i++) {
        if (g_ev_open[i].in_use != 0) {
            ev_push_one_(&g_ev_open[i].q, &ev);
        }
    }
    lx_proc_wake_all();
}

static i64 ev_inject_(LxEvdev *e, u64 uarg)
{
    LxInputEvent ev;
    u32 i;

    if (lx_user_ok(uarg, (u64)EV_SIZE, C6OS_PROT_R) == 0) {
        return -(i64)LX_EFAULT;
    }
    ev_copy_in_(&ev, (const u8 *)uarg);
    if (ev.type > EV_ABS) {
        return -(i64)LX_EINVAL;
    }
    if (ev.sec == 0ull && ev.usec == 0ull) {
        ev.sec = port_wallclock_sec();
        ev.usec = (port_cycles() / 1000ull) % 1000000ull;
    }
    if (e->count >= EV_QMAX) {
        return -(i64)LX_ENOSPC;
    }
    e->q[e->tail] = ev;
    e->tail = (e->tail + 1u) % EV_QMAX;
    e->count++;
    lx_proc_wake_all();
    return 0;
}

static u32 ev_name_(char *out, u32 cap)
{
    const char *s = "c6os virtual keyboard";
    u32 n = 0u;
    u32 i = 0u;

    while (s[n] != '\0') {
        n++;
    }
    if (cap == 0u) {
        return 0u;
    }
    while (i < n && i + 1u < cap) {
        out[i] = s[i];
        i++;
    }
    out[i] = '\0';
    return i + 1u;
}

static void ev_bits_(u32 ev, u8 *bits, u32 n)
{
    ev_zero_(bits, (u64)n);
    if (ev == EV_SYN) {
        bits[0] = (u8)((1u << EV_SYN) | (1u << EV_KEY) |
                       (1u << EV_REL) | (1u << EV_ABS));
    } else if (ev == EV_KEY) {
        bits[KEY_ENTER / 8u] |= (u8)(1u << (KEY_ENTER % 8u));
        bits[KEY_A / 8u] |= (u8)(1u << (KEY_A % 8u));
        bits[KEY_Z / 8u] |= (u8)(1u << (KEY_Z % 8u));
        bits[KEY_SPACE / 8u] |= (u8)(1u << (KEY_SPACE % 8u));
    } else if (ev == EV_REL) {
        bits[REL_X / 8u] |= (u8)(1u << (REL_X % 8u));
        bits[REL_Y / 8u] |= (u8)(1u << (REL_Y % 8u));
    } else if (ev == EV_ABS) {
        bits[ABS_X / 8u] |= (u8)(1u << (ABS_X % 8u));
        bits[ABS_Y / 8u] |= (u8)(1u << (ABS_Y % 8u));
    }
}

static i64 ev_ioctl_(struct LxOsFile *f, u32 req, u64 arg)
{
    LxEvdev *e = ev_slot_(f);
    u32 nr;
    u32 len;
    u32 i;

    if (e == (LxEvdev *)0) {
        return -(i64)LX_ENODEV;
    }
#if C6OS_TEST_HOOKS
    if (req == C6EVIOCINJECT) {
        return ev_inject_(e, arg);
    }
#endif
    if (req == EVIOCGVERSION) {
        u32 ver = EV_VERSION;

        if (lx_user_ok(arg, 4ull, C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        for (i = 0u; i < 4u; i++) {
            ((u8 *)arg)[i] = (u8)((ver >> (i * 8u)) & 0xffu);
        }
        return 0;
    }
    if (req == EVIOCGID) {
        LxInputId id;

        if (lx_user_ok(arg, 8ull, C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        id.bustype = 0x0019u;               /* BUS_VIRTUAL */
        id.vendor = 0x0001u;
        id.product = 0xc6f0u;
        id.version = 0x0001u;
        for (i = 0u; i < 8u; i++) {
            ((u8 *)arg)[i] = ((const u8 *)&id)[i];
        }
        return 0;
    }

    nr = req & 0xffu;
    len = (req >> 16) & 0x3fffu;
    if (len == 0u) {
        return -(i64)LX_EINVAL;
    }
    if (nr == 0x06u) {                      /* EVIOCGNAME(len) */
        u32 wrote;

        if (lx_user_ok(arg, (u64)len, C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        wrote = ev_name_((char *)arg, len);
        if (wrote == 0u) {
            return -(i64)LX_EINVAL;
        }
        return (i64)wrote;
    }
    if (nr >= 0x20u && nr <= 0x3fu) {       /* EVIOCGBIT(ev,len) */
        u8 bits[64];
        u32 ev = nr - 0x20u;
        u32 n = (len < (u32)sizeof(bits)) ? len : (u32)sizeof(bits);

        if (lx_user_ok(arg, (u64)n, C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        ev_bits_(ev, bits, n);
        for (i = 0u; i < n; i++) {
            ((u8 *)arg)[i] = bits[i];
        }
        return 0;
    }
    if (nr >= 0x40u && nr <= 0x5fu) {       /* EVIOCGABS(abs) */
        u32 abs = nr - 0x40u;
        LxInputAbsinfo ai;

        if (len < (u32)sizeof(LxInputAbsinfo) ||
            lx_user_ok(arg, (u64)sizeof(LxInputAbsinfo), C6OS_PROT_W) == 0) {
            return -(i64)LX_EFAULT;
        }
        ev_zero_((u8 *)&ai, (u64)sizeof(ai));
        if (abs == ABS_X) {
            ai.value = FB_W / 2;
            ai.minimum = 0;
            ai.maximum = FB_W - 1;
        } else if (abs == ABS_Y) {
            ai.value = FB_H / 2;
            ai.minimum = 0;
            ai.maximum = FB_H - 1;
        } else {
            return -(i64)LX_EINVAL;
        }
        for (i = 0u; i < (u32)sizeof(ai); i++) {
            ((u8 *)arg)[i] = ((const u8 *)&ai)[i];
        }
        return 0;
    }
    return -(i64)LX_ENOTTY;
}

static const OsFileOps g_ev_ops = {
    ev_read_,
    ev_write_,
    ev_poll_,
    ev_ioctl_,
    (i64 (*)(struct LxOsFile *, struct LxVma *))0,
    ev_close_,
};

void lx_evdev_init(void)
{
    (void)lx_dev_register("dev/input/event0", &g_ev_ops, (void *)&g_ev);
    port_puts("evdev: /dev/input/event0（c6os virtual keyboard，24B input_event）\n");
}