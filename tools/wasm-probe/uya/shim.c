/* wasm32 C shim: bridges Uya's generated uya_syscallN helpers to JS imports.
 *
 * The C99 backend emits uya_syscall0..6 as `static inline` wrappers. On an
 * unknown target (wasm32 is neither __linux__ nor _WIN32) the #else is a bare
 * #error. This shim is compiled into the same translation unit as the
 * generated C via `-include shim.c`: it defines UYA_TARGET_WINDOWS so the
 * Windows branch is selected, and overrides `uya_windows_syscall` with a wasm
 * import that forwards syscall nr + up to 6 args to JS.
 */
#ifndef UYA_WASM_SHIM_H
#define UYA_WASM_SHIM_H

#ifndef UYA_TARGET_WINDOWS
#define UYA_TARGET_WINDOWS 1
#endif

/* Import supplied by harness.mjs (env.uya_wasm_syscall); i64 -> BigInt. */
__attribute__((import_module("env"), import_name("uya_wasm_syscall")))
extern long long uya_wasm_syscall(long long nr, long long a1, long long a2,
                                  long long a3, long long a4, long long a5,
                                  long long a6);

/* The generated C's @syscall sites call uya_syscallN -> uya_windows_syscall.
 * We provide the funnel here (the generated C's own Windows bridge is replaced
 * by preprocess.py, so no duplicate definition). */
static long long uya_windows_syscall(long long nr, long long a1, long long a2,
                                     long long a3, long long a4, long long a5,
                                     long long a6) {
    return uya_wasm_syscall(nr, a1, a2, a3, a4, a5, a6);
}

/* Minimal libc stubs the generated C references but never uses in this probe. */
void _exit(int code) { (void)code; }
void exit(int code) { (void)code; }
void *opendir(const char *p) { (void)p; return 0; }
void *readdir(void *d) { (void)d; return 0; }
int closedir(void *d) { (void)d; return 0; }
void *memmove(void *d, const void *s, unsigned long n) { (void)s; (void)n; return d; }
void *memset(void *d, int c, unsigned long n) { (void)c; (void)n; return d; }
void *memchr(const void *s, int c, unsigned long n) { (void)s; (void)c; (void)n; return 0; }
int printf(const char *f, ...) { (void)f; return 0; }
int snprintf(char *b, unsigned long n, const char *f, ...) { (void)b; (void)n; (void)f; return 0; }
int puts(const char *s) { (void)s; return 0; }
int errno = 0;

#endif /* UYA_WASM_SHIM_H */
