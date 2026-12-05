/* SPDX-License-Identifier: MIT */
/* layout.c -- the %x64.state contract the task table depends on.
 *
 * The runtime copies a 592-byte register image in and out of the guest's single
 * %x64.state alloca (wasm/x64_runtime.c, SmpRegs).  If the lifter changes the
 * state layout, every task switch silently corrupts registers, so the test
 * asserts the numbers the runtime hard-codes.  Built and run natively.
 */
#include <stdio.h>
#include <stddef.h>

typedef unsigned long u64;
typedef unsigned int u32;
typedef __int128 i128;

struct x64_state {
    u64 gpr[16];
    u64 rip;
    u64 rflags;
    u64 fs_base;
    u64 gs_base;
    i128 xmm[16];
    i128 x87[8];
    u64 sw;
    u64 cw;
    u64 tag;
    u64 mxcsr;
    u64 expected;
};

/* mirrors SmpRegs in wasm/x64_runtime.c */
struct smp_regs {
    u64 gpr[16];
    u64 rip;
    u64 rflags;
    u64 fs_base;
    u64 gs_base;
    unsigned char fp[416];
    u64 expected;
    u64 pad;      /* the state type is 16-byte aligned: 584 -> 592 */
};

int main(void)
{
    int fails = 0;

    printf("sizeof(x64_state)=%zu sizeof(smp_regs)=%zu\n",
           sizeof(struct x64_state), sizeof(struct smp_regs));
    if (sizeof(struct x64_state) != 592) {
        printf("FAIL x64.state is 592 bytes\n");
        fails++;
    } else
        printf("ok x64.state is 592 bytes\n");
    if (sizeof(struct smp_regs) != 592) {
        printf("FAIL SmpRegs is 592 bytes\n");
        fails++;
    } else
        printf("ok SmpRegs is 592 bytes\n");
    if (offsetof(struct smp_regs, rip) != 128 || offsetof(struct smp_regs, fs_base) != 144 ||
        offsetof(struct smp_regs, expected) != 576) {
        printf("FAIL member offsets\n");
        fails++;
    } else
        printf("ok rip@128 fs_base@144 ret_expected@576\n");
    printf("%s layout\n", fails ? "FAIL" : "PASS");
    return fails != 0;
}
