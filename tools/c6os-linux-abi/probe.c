/*
 * c6os-linux-abi M0 consistency probe.
 *
 * One source file, two builds:
 *   - native x86_64 Linux with the host cc (semantic reference), and
 *   - wasm32-linux with build/wasm-linux/sysroot (musl + linux.syscall).
 *
 * It exercises the currently supported semantic set: write(stdout), getpid,
 * clock_gettime64, openat/read/_llseek/close on a temp file, and socketpair.
 * Every syscall number, struct layout, errno and flag comes from
 * include/c6os-linux-abi/; this file contains no ABI magic numbers.
 *
 * Output is line oriented.  Lines compared between the two builds:
 *   PROBE abi=c6os-linux-abi/<major>.<minor>
 *   PROBE pid>0
 *   PROBE write-check
 *   PROBE write=<bytes>
 *   PROBE clock=ok
 *   PROBE clock-wall=ok
 *   PROBE file=ok
 *   PROBE socketpair=ok
 *   PROBE-OK
 * Profile-specific lines (not compared):
 *   PROBE profile=wasm32|host-reference
 *   PROBE imports=<entry point used by this build>
 *
 * A failing check prints PROBE <name>=fail:<raw> and the final line becomes
 * PROBE-FAIL; `PROBE-OK` is only printed when every required check passed.
 */
#include <c6os-linux-abi/c6os_linux_abi.h>
#include <c6os-linux-abi/c6os_linux_abi_call.h>

/* ---------------------------------------------------------------------- */
/* Canonical output                                                       */
/* ---------------------------------------------------------------------- */

struct probe_line {
    char buf[160];
    c6os_u32 len;
};

/* Set when any output write or required check fails. */
static int g_all_ok = 1;

static void line_putc(struct probe_line *l, char c)
{
    if (l->len < (c6os_u32)(sizeof l->buf - 1)) l->buf[l->len++] = c;
    else g_all_ok = 0;
}

static void line_str(struct probe_line *l, const char *s)
{
    while (*s != '\0') line_putc(l, *s++);
}

static void line_u64(struct probe_line *l, c6os_u64 v)
{
    char tmp[20];
    c6os_u32 n = 0;

    if (v == 0) line_putc(l, '0');
    while (v != 0) {
        tmp[n++] = (char)('0' + (int)(v % 10));
        v /= 10;
    }
    while (n != 0) line_putc(l, tmp[--n]);
}

static void line_i64(struct probe_line *l, c6os_i64 v)
{
    if (v < 0) {
        line_putc(l, '-');
        /* Avoid signed overflow for INT64_MIN. */
        line_u64(l, (c6os_u64)(-(v + 1)) + 1u);
    } else {
        line_u64(l, (c6os_u64)v);
    }
}

/* One newline-terminated line through the ABI write syscall. */
static void line_emit(struct probe_line *l)
{
    c6os_ret_t r;

    if (l->len >= (c6os_u32)sizeof l->buf) {
        g_all_ok = 0;
        return;
    }
    l->buf[l->len++] = '\n';
    r = c6os_linux_syscall(C6OS_NR_write, (c6os_word_t)1,
                           (c6os_word_t)(uintptr_t)l->buf, (c6os_word_t)l->len,
                           0, 0, 0);
    if (r != (c6os_ret_t)l->len) g_all_ok = 0;
}

static void emit_str(const char *s)
{
    struct probe_line l = {0};
    line_str(&l, s);
    line_emit(&l);
}

static void report_ok(const char *name)
{
    struct probe_line l = {0};
    line_str(&l, "PROBE ");
    line_str(&l, name);
    line_str(&l, "=ok");
    line_emit(&l);
}

static void report_fail(const char *name, const char *step, c6os_ret_t raw)
{
    struct probe_line l = {0};

    line_str(&l, "PROBE ");
    line_str(&l, name);
    line_str(&l, "=fail:");
    if (step != (const char *)0) {
        line_str(&l, step);
        line_putc(&l, ':');
    }
    line_i64(&l, raw);
    line_emit(&l);
    g_all_ok = 0;
}

/* Signed 32-bit ABI argument (e.g. AT_FDCWD is -100). */
static c6os_word_t word_i32(c6os_i32 v)
{
    return (c6os_word_t)(c6os_u32)v;
}

static c6os_word_t word_ptr(const void *p)
{
    return (c6os_word_t)(uintptr_t)p;
}

/* ---------------------------------------------------------------------- */
/* Checks                                                                 */
/* ---------------------------------------------------------------------- */

static void probe_pid(void)
{
    c6os_ret_t r = c6os_linux_syscall(C6OS_NR_getpid, 0, 0, 0, 0, 0, 0);

    if (r > 0) emit_str("PROBE pid>0");
    else report_fail("pid", (const char *)0, r);
}

/* The write check writes a fixed marker line and verifies the return value
 * is exactly its byte length.  The marker is canonical so both builds can be
 * compared byte for byte.
 */
static void probe_write(void)
{
    static const char marker[] = "PROBE write-check\n";
    const c6os_u32 marker_len = (c6os_u32)(sizeof marker - 1);
    struct probe_line l = {0};
    c6os_ret_t r = c6os_linux_syscall(C6OS_NR_write, (c6os_word_t)1,
                                       word_ptr(marker),
                                       (c6os_word_t)marker_len, 0, 0, 0);

    if (r != (c6os_ret_t)marker_len) g_all_ok = 0;

    line_str(&l, "PROBE write=");
    line_u64(&l, (c6os_u64)marker_len);
    line_emit(&l);
}

static int timespec_sane(const struct c6os_timespec *ts, c6os_i64 min_sec)
{
    return ts->tv_sec >= min_sec && ts->tv_nsec >= 0 &&
           ts->tv_nsec < 1000000000 && ts->reserved == 0;
}

static void probe_clock_one(const char *name, c6os_u32 clk, c6os_i64 min_sec)
{
    struct c6os_timespec ts;
    c6os_ret_t r;

    ts.tv_sec = 0;
    ts.tv_nsec = 0;
    ts.reserved = 0xdeadbeefu;

    r = c6os_linux_syscall(C6OS_NR_clock_gettime64, (c6os_word_t)clk,
                           word_ptr(&ts), 0, 0, 0, 0);
    if (r < 0) {
        report_fail(name, (const char *)0, r);
        return;
    }
    if (!timespec_sane(&ts, min_sec)) {
        /* Report the field that made the result insane. */
        c6os_ret_t bad = (c6os_ret_t)ts.tv_sec;

        if (ts.tv_sec >= min_sec) {
            bad = (c6os_ret_t)(ts.tv_nsec < 0 || ts.tv_nsec >= 1000000000
                                   ? ts.tv_nsec
                                   : (c6os_i32)ts.reserved);
        }
        report_fail(name, (const char *)0, bad);
        return;
    }
    report_ok(name);
}

static void probe_clock(void)
{
    /* Monotonic: any non-negative second is valid. */
    probe_clock_one("clock", (c6os_u32)C6OS_CLOCK_MONOTONIC, 0);
    /* Realtime: require a plausible wall clock (after 2020-09-13). */
    probe_clock_one("clock-wall", (c6os_u32)C6OS_CLOCK_REALTIME, 1600000000LL);
}

static void probe_file(void)
{
    static const char path[] = "/tmp/c6os-linux-abi-probe.txt";
    static const char payload[] = "c6os-linux-abi file payload\n";
    const c6os_u32 payload_len = (c6os_u32)(sizeof payload - 1);

    char buf[sizeof payload];
    c6os_i64 off = -1;
    c6os_ret_t fd;
    c6os_ret_t r = 0;
    const char *step = "openat";
    c6os_u32 i;
    int content_ok;

    fd = c6os_linux_syscall(C6OS_NR_openat, word_i32(C6OS_AT_FDCWD),
                            word_ptr(path),
                            (c6os_word_t)(C6OS_O_RDWR | C6OS_O_CREAT |
                                          C6OS_O_TRUNC),
                            (c6os_word_t)0644, 0, 0);
    if (fd < 0) {
        r = fd;
        goto done;
    }

    step = "write";
    r = c6os_linux_syscall(C6OS_NR_write, fd, word_ptr(payload),
                           (c6os_word_t)payload_len, 0, 0, 0);
    if (r != (c6os_ret_t)payload_len) goto done;

    step = "llseek-end";
    r = c6os_linux_syscall(C6OS_NR__llseek, fd, 0, 0, word_ptr(&off),
                           (c6os_word_t)C6OS_SEEK_END, 0);
    if (r < 0) goto done;
    if (off != (c6os_i64)payload_len) {
        r = (c6os_ret_t)off;
        goto done;
    }

    step = "llseek-set";
    off = -1;
    r = c6os_linux_syscall(C6OS_NR__llseek, fd, 0, 0, word_ptr(&off),
                           (c6os_word_t)C6OS_SEEK_SET, 0);
    if (r < 0) goto done;
    if (off != 0) {
        r = (c6os_ret_t)off;
        goto done;
    }

    step = "read";
    r = c6os_linux_syscall(C6OS_NR_read, fd, word_ptr(buf),
                           (c6os_word_t)payload_len, 0, 0, 0);
    if (r != (c6os_ret_t)payload_len) goto done;

    step = "content";
    content_ok = 1;
    for (i = 0; i < payload_len; i++) {
        if (buf[i] != payload[i]) content_ok = 0;
    }
    if (!content_ok) {
        r = C6OS_ERROR(C6OS_EIO);
        goto done;
    }

    step = "close";
    r = c6os_linux_syscall(C6OS_NR_close, fd, 0, 0, 0, 0, 0);
    fd = -1;
    if (r < 0) goto done;

    step = "unlinkat";
    r = c6os_linux_syscall(C6OS_NR_unlinkat, word_i32(C6OS_AT_FDCWD),
                           word_ptr(path), 0, 0, 0, 0);
    if (r < 0) goto done;

    report_ok("file");
    return;

done:
    if (fd >= 0) {
        (void)c6os_linux_syscall(C6OS_NR_close, fd, 0, 0, 0, 0, 0);
    }
    report_fail("file", step, r);
}

static void probe_socketpair(void)
{
    static const char ping[] = "ping";
    const c6os_u32 ping_len = (c6os_u32)(sizeof ping - 1);
    struct c6os_fd_pair pair;
    char pong[sizeof ping];
    const char *step = "socketpair";
    c6os_ret_t r = 0;
    c6os_u32 i;
    int content_ok;

    pair.fd[0] = -1;
    pair.fd[1] = -1;

    r = c6os_linux_syscall(C6OS_NR_socketpair, (c6os_word_t)C6OS_AF_UNIX,
                           (c6os_word_t)C6OS_SOCK_STREAM, 0, word_ptr(&pair), 0,
                           0);
    if (r < 0) goto done;
    if (pair.fd[0] < 0 || pair.fd[1] < 0) {
        r = C6OS_ERROR(C6OS_EBADF);
        goto done;
    }

    step = "write";
    r = c6os_linux_syscall(C6OS_NR_write, pair.fd[0], word_ptr(ping),
                           (c6os_word_t)ping_len, 0, 0, 0);
    if (r != (c6os_ret_t)ping_len) goto done;

    step = "read";
    r = c6os_linux_syscall(C6OS_NR_read, pair.fd[1], word_ptr(pong),
                           (c6os_word_t)ping_len, 0, 0, 0);
    if (r != (c6os_ret_t)ping_len) goto done;

    step = "content";
    content_ok = 1;
    for (i = 0; i < ping_len; i++) {
        if (pong[i] != ping[i]) content_ok = 0;
    }
    if (!content_ok) {
        r = C6OS_ERROR(C6OS_EIO);
        goto done;
    }

    step = "close";
    r = c6os_linux_syscall(C6OS_NR_close, pair.fd[0], 0, 0, 0, 0, 0);
    pair.fd[0] = -1;
    if (r < 0) goto done;
    r = c6os_linux_syscall(C6OS_NR_close, pair.fd[1], 0, 0, 0, 0, 0);
    pair.fd[1] = -1;
    if (r < 0) goto done;

    report_ok("socketpair");
    return;

done:
    if (pair.fd[0] >= 0) {
        (void)c6os_linux_syscall(C6OS_NR_close, pair.fd[0], 0, 0, 0, 0, 0);
    }
    if (pair.fd[1] >= 0) {
        (void)c6os_linux_syscall(C6OS_NR_close, pair.fd[1], 0, 0, 0, 0, 0);
    }
    report_fail("socketpair", step, r);
}

/* ---------------------------------------------------------------------- */
/* Entry point                                                            */
/* ---------------------------------------------------------------------- */

int main(void)
{
    struct probe_line l = {0};

    line_str(&l, "PROBE abi=" C6OS_LINUX_ABI_VERSION_STRING);
    line_emit(&l);

    l.len = 0;
    line_str(&l, "PROBE profile=" C6OS_LINUX_ABI_PROFILE_NAME);
    line_emit(&l);

    l.len = 0;
    line_str(&l, "PROBE imports=" C6OS_LINUX_ABI_IMPORTS_USED);
    line_emit(&l);

    probe_pid();
    probe_write();
    probe_clock();
    probe_file();
    probe_socketpair();

    if (g_all_ok) {
        emit_str("PROBE-OK");
    } else {
        emit_str("PROBE-FAIL");
    }

    return g_all_ok ? 0 : 1;
}
