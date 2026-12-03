/* tools/wasm-linux-abi/echo-guest.c
 *
 * 最小 x64lang 形状的 wasm32 TCP echo guest（只导入 linux.syscall）。由
 * tools/wasm-linux-abi/check-socket-echo.mjs 用仓库的 canonical guest 编译
 * 配方（--target=wasm32 --sysroot=build/wasm-linux/sysroot -nostdlib）每次
 * 带上 -DC6_ECHO_PORT=<server port> 重编。
 *
 * 流程与验收一一对应：
 *   socket(41, AF_INET, SOCK_STREAM, 0)
 *   setsockopt(54, IPPROTO_TCP, TCP_NODELAY, &one, 4)
 *   connect(42, fd, sockaddr_in{127.0.0.1:port}, 16)
 *   sendto(44, fd, "ping", 4, 0, NULL, 0)  // x64 的 send() 就是 sendto(NULL)
 *   recvfrom(45, fd, buf, 4, 0, NULL, 0)
 *   -> 回显必须是 "ping"；再用 "pong" 做第二条往返
 *   close(3, fd); write(1, "echo-ok\n"); exit_group(231, 0)
 *
 * 任何一步失败都往 fd 1 写 "echo-fail\n" 并以非 0 退出（2..7 区分步骤），
 * 绝不静默成功。只使用 linux.syscall，无 libc。 */
#include <c6os-linux-abi/c6os_linux_abi_call.h>

#ifndef C6_ECHO_PORT
#error "C6_ECHO_PORT must be defined to the echo server's TCP port"
#endif

typedef struct {
    c6os_u16 sin_family;
    c6os_u16 sin_port;
    c6os_u32 sin_addr;
    c6os_u8 sin_zero[8];
} echo_sockaddr_in;

_Static_assert(sizeof(echo_sockaddr_in) == 16, "sockaddr_in must be 16 bytes");

static echo_sockaddr_in g_sa;
static unsigned char g_buf[8] __attribute__((aligned(8)));
static c6os_i32 g_nodelay = 1;

static const char k_ping[4] = {'p', 'i', 'n', 'g'};
static const char k_pong[4] = {'p', 'o', 'n', 'g'};
static const char k_ok[] = "echo-ok\n";
static const char k_fail[] = "echo-fail\n";

static c6os_u16 htons(c6os_u16 v)
{
    return (c6os_u16)((c6os_u16)(v << 8) | (c6os_u16)(v >> 8));
}

static void write_all(const char *s, c6os_u32 n)
{
    (void)c6os_linux_syscall(C6OS_NR_write, (c6os_word_t)1,
                             (c6os_word_t)(unsigned long)s, (c6os_word_t)n,
                             0, 0, 0);
}

static void die(c6os_i64 code)
{
    (void)c6os_linux_syscall(C6OS_NR_exit_group, (c6os_word_t)code,
                             0, 0, 0, 0, 0);
    /* The host bridge must turn exit_group into a GuestExit sentinel. */
    __builtin_trap();
}

static void fail(c6os_i64 step)
{
    write_all(k_fail, (c6os_u32)(sizeof(k_fail) - 1));
    die(step);
}

static int bytes_equal(const unsigned char *a, const char *b, c6os_u32 n)
{
    c6os_u32 i;

    for (i = 0; i < n; i++) {
        if (a[i] != (unsigned char)b[i]) return 0;
    }
    return 1;
}

static c6os_ret_t roundtrip(c6os_word_t fd, const char *payload)
{
    c6os_ret_t r;

    r = c6os_linux_syscall(C6OS_NR_sendto, fd,
                           (c6os_word_t)(unsigned long)payload, (c6os_word_t)4,
                           0, 0, 0);
    if (r != (c6os_ret_t)4) return (c6os_ret_t)-1;
    r = c6os_linux_syscall(C6OS_NR_recvfrom, fd,
                           (c6os_word_t)(unsigned long)g_buf, (c6os_word_t)4,
                           0, 0, 0);
    if (r != (c6os_ret_t)4) return (c6os_ret_t)-1;
    if (!bytes_equal(g_buf, payload, 4)) return (c6os_ret_t)-1;
    return 0;
}

__attribute__((export_name("_start"))) void _start(void)
{
    c6os_ret_t r;
    c6os_word_t fd;
    c6os_u32 i;

    g_sa.sin_family = (c6os_u16)C6OS_AF_INET;
    g_sa.sin_port = htons((c6os_u16)C6_ECHO_PORT);
    /* 127.0.0.1 in network byte order, stored little-endian. */
    g_sa.sin_addr = (c6os_u32)0x0100007fu;
    for (i = 0; i < (c6os_u32)sizeof(g_sa.sin_zero); i++) {
        g_sa.sin_zero[i] = 0;
    }

    r = c6os_linux_syscall(C6OS_NR_socket, (c6os_word_t)C6OS_AF_INET,
                           (c6os_word_t)C6OS_SOCK_STREAM, 0, 0, 0, 0);
    if (r < 0) fail(2);
    fd = (c6os_word_t)r;

    r = c6os_linux_syscall(C6OS_NR_setsockopt, fd,
                           (c6os_word_t)C6OS_IPPROTO_TCP,
                           (c6os_word_t)C6OS_TCP_NODELAY,
                           (c6os_word_t)(unsigned long)&g_nodelay,
                           (c6os_word_t)4, 0);
    if (r != 0) fail(7);

    r = c6os_linux_syscall(C6OS_NR_connect, fd,
                           (c6os_word_t)(unsigned long)&g_sa, (c6os_word_t)16,
                           0, 0, 0);
    if (r != 0) fail(3);

    if (roundtrip(fd, k_ping) != 0) fail(4);
    if (roundtrip(fd, k_pong) != 0) fail(5);

    r = c6os_linux_syscall(C6OS_NR_close, fd, 0, 0, 0, 0, 0);
    if (r != 0) fail(6);

    write_all(k_ok, (c6os_u32)(sizeof(k_ok) - 1));
    die(0);
}
