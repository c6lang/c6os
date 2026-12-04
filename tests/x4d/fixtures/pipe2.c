/* pipe2: synthetic x86-64 fixture for the X4f pipe(22)/pipe2(293)
 * forwarding cases in wasm/x64_runtime.c.
 *
 * The fixture issues raw syscalls for both guest numbers.  Every fd pair it
 * passes is a normal guest virtual address (a static array in the lifted
 * image): the Node harness behind `linux.syscall` asserts that the runtime
 * translated it to a wasm linear-memory offset, writes two little-endian i32
 * fds there, and the fixture reads them back.  It also proves that pipe(22)
 * arrives with flags 0, that pipe2 flags cross untouched (an unsupported flag
 * is the host's -EINVAL, not a faked success), and that a NULL pair is
 * refused locally with -EFAULT.
 *
 * No libc, no crt, static non-PIE.  Build from the x64lang tree:
 *
 *   gcc -nostdlib -static -no-pie -O1 -fno-asynchronous-unwind-tables \
 *       -fno-stack-protector -fcf-protection=none -fno-pic \
 *       tests/x4d/fixtures/pipe2.c -o build/pipe2
 *   ./build/x64lang --lift-all build/pipe2 -o build/pipe2.ll
 *   clang --target=wasm32 -Oz -Wno-override-module -nostdlib \
 *       -Wl,--no-entry -Wl,--export=_start -Wl,--export-memory \
 *       -Wl,--allow-undefined -fno-builtin -DX64_LINUX_ABI=1 \
 *       build/pipe2.ll wasm/x64_runtime.c -o build/pipe2.wasm
 */

#define SYS_write 1
#define SYS_pipe  22
#define SYS_pipe2 293
#define SYS_exit  60

#define O_NONBLOCK 00004000

static int pipe_pair[2];
static int pipe2_pair[2];
static const char ok_msg[] = "PIPE2-FIXTURE-OK\n";

/* Raw x86-64 syscall: nr in RAX, a1..a6 in RDI/RSI/RDX/R10/R8/R9. */
static long syscall6(long nr, long a1, long a2, long a3, long a4, long a5,
                     long a6)
{
    long ret;
    register long r10 __asm__("r10") = a4;
    register long r8 __asm__("r8") = a5;
    register long r9 __asm__("r9") = a6;

    __asm__ volatile ("syscall"
                      : "=a"(ret)
                      : "a"(nr), "D"(a1), "S"(a2), "d"(a3),
                        "r"(r10), "r"(r8), "r"(r9)
                      : "rcx", "r11", "memory");
    return ret;
}

static void fail(int code)
{
    (void)syscall6(SYS_exit, code, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}

void _start(void)
{
    long r;

    /* pipe(22): the runtime must forward it as pipe2(293) with flags 0. */
    pipe_pair[0] = -1;
    pipe_pair[1] = -1;
    r = syscall6(SYS_pipe, (long)pipe_pair, 0, 0, 0, 0, 0);
    if (r != 0)
        fail(1);
    if (pipe_pair[0] != 3 || pipe_pair[1] != 5)
        fail(2);

    /* pipe2(293): the flags argument must cross untouched (O_NONBLOCK). */
    pipe2_pair[0] = -1;
    pipe2_pair[1] = -1;
    r = syscall6(SYS_pipe2, (long)pipe2_pair, O_NONBLOCK, 0, 0, 0, 0);
    if (r != 0)
        fail(3);
    if (pipe2_pair[0] != 7 || pipe2_pair[1] != 9)
        fail(4);

    /* An unsupported flag must be the kernel's -EINVAL: the runtime may not
     * validate flags itself and fake a success. */
    pipe2_pair[0] = -1;
    pipe2_pair[1] = -1;
    r = syscall6(SYS_pipe2, (long)pipe2_pair, 1, 0, 0, 0, 0);
    if (r != -22)
        fail(5);

    /* A NULL fd-pair pointer is -EFAULT before any host call. */
    r = syscall6(SYS_pipe, 0, 0, 0, 0, 0, 0);
    if (r != -14)
        fail(6);

    r = syscall6(SYS_write, 1, (long)ok_msg, (long)sizeof(ok_msg) - 1, 0, 0, 0);
    if (r != (long)sizeof(ok_msg) - 1)
        fail(7);
    (void)syscall6(SYS_exit, 0, 0, 0, 0, 0, 0);
    __builtin_unreachable();
}
