/*
 * wasm32-linux compatibility header for the c6 core build.
 *
 * This header is force-included into every c6 translation unit by
 * build-c6.sh; the c6 source tree is never patched.  It carries only the
 * declarations/macros needed to compile the three backends that the
 * wasm32-linux sysroot cannot compile on their own:
 *
 *   1) llvm-link.c calls fork() but only includes <sys/wait.h>; musl's
 *      wasm32 <unistd.h> hides fork() behind #ifndef __wasm__ anyway.
 *      The honest -1/ENOSYS definition lives in wasm-c6-compat.c.
 *   2) c99-gen.c / llvm-gen.c use RC_LRET from their own TARGET_DEFS_ONLY
 *      block and CODE_OFF_BIT from tccgen.c.  All TUs are compiled with the
 *      default x86_64 target defs so that every file sees the same
 *      TCCState layout; supplying the two constants here avoids switching
 *      the target mid-build (which would change struct layout and break
 *      the link).
 *   3) llvm-link.c refers to s1->llvm_compile_only.  That field exists
 *      only when TCC_TARGET_LLVM is defined; this build keeps the common
 *      llvm_emit_only field, so alias the name at compile time.  A separate
 *      LLVM-backend object is compiled with -DTCC_TARGET_LLVM (where both
 *      fields really exist) and therefore sets WASM_C6_COMPAT_NO_LLVM_ALIAS
 *      to suppress that alias.
 *
 * execvp/setjmp/longjmp/sem_* are declared by the musl headers and are
 * provided by the wasm32-linux sysroot's libc.a, so the link resolves them
 * without extra shims.
 */
#ifndef WASM_C6_COMPAT_H
#define WASM_C6_COMPAT_H

#include <sys/types.h>

/* Defined in wasm-c6-compat.c; never pretends a child was created. */
pid_t fork(void);

#ifndef RC_LRET
#define RC_LRET 0x0004
#endif
#ifndef CODE_OFF_BIT
#define CODE_OFF_BIT 0x20000000
#endif

/* llvm-link.c:191 (TCC_TARGET_LLVM-only field name). */
#ifndef WASM_C6_COMPAT_NO_LLVM_ALIAS
#define llvm_compile_only llvm_emit_only
#endif

#endif /* WASM_C6_COMPAT_H */
