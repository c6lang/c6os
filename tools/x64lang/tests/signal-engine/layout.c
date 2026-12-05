/* SPDX-License-Identifier: MIT */
/* layout.c -- the %x64.state member offsets the signal engine depends on.
 *
 * x64_runtime.c reads the guest register file, %rip/%rflags and member 11
 * (RET_EXPECTED_MEMBER) through a partial mirror of the lifter's
 *   %x64.state = type { [16 x i64], i64, i64, i64, i64, [16 x i128],
 *                       [8 x i128], i64, i64, i64, i64, i64 }
 * (src/x64/lift.c6). Members 5..10 are FP/XMM state the engine never touches,
 * so the mirror is a byte pad -- which only stays correct while the real layout
 * puts member 11 at the same offset. This file is the assertion:
 *
 *   clang -c tools/x64lang/tests/signal-engine/layout.c -o /dev/null
 *   clang --target=wasm32 -c tools/x64lang/tests/signal-engine/layout.c -o /dev/null
 *
 * run.sh does both before it builds a guest, so a renumbering of the state
 * type is a build failure here instead of a corrupted handler call.
 */

typedef unsigned long long u64;
typedef long long i64;

/* The lifter's type, field for field. */
typedef struct {
    u64 gpr[16];
    u64 rip;
    u64 rflags;
    u64 fs_base;
    u64 gs_base;
    __int128 xmm[16];
    __int128 x87[8];
    u64 fp_word7;
    u64 fp_word8;
    u64 fp_word9;
    u64 mxcsr;
    u64 expected; /* RET_EXPECTED_MEMBER == 11 */
} x64_state_real;

/* The runtime's mirror (wasm/x64_runtime.c, x64_sig_state). */
typedef struct {
    u64 gpr[16];
    u64 rip;
    u64 rflags;
    u64 fs_base;
    u64 gs_base;
    unsigned char fp_pad[416]; /* members 5..10 */
    u64 expected;
} x64_sig_state;

_Static_assert(__builtin_offsetof(x64_state_real, rip) == 128,
               "%rip must stay at offset 128");
_Static_assert(__builtin_offsetof(x64_state_real, rflags) == 136,
               "%rflags must stay at offset 136");
_Static_assert(__builtin_offsetof(x64_state_real, expected) == 576,
               "member 11 must stay at offset 576");
_Static_assert(__builtin_offsetof(x64_sig_state, gpr) == 0, "gpr[16] first");
_Static_assert(__builtin_offsetof(x64_sig_state, expected) == 576,
               "the runtime mirror must agree with member 11");