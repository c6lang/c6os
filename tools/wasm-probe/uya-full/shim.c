/* wasm32 shim for the full uya-agent single-TU C99 output.
 *
 * Injected with `clang -include shim.c`.  Four jobs:
 *   1. Select the generated @syscall "Windows funnel" branch via
 *      UYA_TARGET_WINDOWS (wasm32 otherwise hits a bare #error), and replace
 *      the elided Win32 bridge with an env.uya_wasm_syscall import.
 *   2. Supply declarations the generated single TU omits (`uya_win_*` externs,
 *      `wint_t`, the two Win32 helper families left behind after bridge
 *      elision).  Undefined declarations become wasm imports at link time.
 *   3. Provide weak no-op/JS-import libc stubs for symbols the generated C
 *      references but a bare wasm32 link cannot resolve.  Weak keeps us
 *      compatible with any strong definition emitted by codegen.
 *   4. Keep the prototype-facing errno variable defined exactly once.
 */
#ifndef UYA_WASM_UYA_FULL_SHIM_H
#define UYA_WASM_UYA_FULL_SHIM_H

#ifndef UYA_TARGET_WINDOWS
#define UYA_TARGET_WINDOWS 1
#endif

/* clang's builtin <stddef.h> defines wchar_t but not wint_t. */
typedef unsigned int wint_t;

/* JS side logs every syscall and aborts at the first one (see harness.mjs). */
__attribute__((import_module("env"), import_name("uya_wasm_syscall")))
extern long long uya_wasm_syscall(long long nr, long long a1, long long a2,
                                  long long a3, long long a4, long long a5,
                                  long long a6);

static long long uya_windows_syscall(long long nr, long long a1, long long a2,
                                     long long a3, long long a4, long long a5,
                                     long long a6) {
    return uya_wasm_syscall(nr, a1, a2, a3, a4, a5, a6);
}

/* --- declarations omitted by the C99 backend (all become wasm imports) --- */
struct Stat;
struct err_union_int32_t;
struct DIR;
struct Dirent;
extern struct err_union_int32_t uya_windows_stat(const char *path, struct Stat *buf);
extern void *uya_windows_host_opendir(const char *name);
extern int uya_windows_host_readdir_fill(void *dir, void *out);
extern int uya_windows_host_closedir(void *dir);

extern char **uya_win_envp(void);
extern int uya_win_prepare(void);
extern void uya_win_restore(void);
extern int uya_win_is_console(void);
extern int uya_win_read(char *buf, int cap, int timeout_ms);
extern int uya_win_size(int *out);
extern int uya_win_timer_period(void);
extern int uya_win_clip_kind(void);
extern int uya_win_clip_text(char *buf, int cap);
extern int uya_win_clip_dib(char *buf, int cap);

#define UYA_WEAK __attribute__((weak))

UYA_WEAK void _exit(int code) { (void)code; for (;;) {} }
UYA_WEAK void exit(int code) { (void)code; for (;;) {} }
UYA_WEAK void abort(void) { for (;;) {} }
UYA_WEAK int errno = 0;

/* Memory helpers: real (small) implementations so static initialisers work.
 * NOTE: opendir/readdir/closedir are intentionally NOT stubbed here: the
 * generated TU defines `struct DIR *opendir(...)` itself and a weak `void *`
 * definition would be a conflicting type. */
UYA_WEAK void *memset(void *d, int c, unsigned long n) {
    unsigned char *p = (unsigned char *)d;
    while (n--) *p++ = (unsigned char)c;
    return d;
}
UYA_WEAK void *memcpy(void *d, const void *s, unsigned long n) {
    unsigned char *p = (unsigned char *)d;
    const unsigned char *q = (const unsigned char *)s;
    while (n--) *p++ = *q++;
    return d;
}
UYA_WEAK void *memmove(void *d, const void *s, unsigned long n) {
    unsigned char *p = (unsigned char *)d;
    const unsigned char *q = (const unsigned char *)s;
    if (p > q) { while (n) { p[n - 1] = q[n - 1]; n--; } }
    else { while (n--) *p++ = *q++; }
    return d;
}
UYA_WEAK int memcmp(const void *a, const void *b, unsigned long n) {
    const unsigned char *p = (const unsigned char *)a;
    const unsigned char *q = (const unsigned char *)b;
    while (n--) { if (*p != *q) return (int)*p - (int)*q; p++; q++; }
    return 0;
}
UYA_WEAK unsigned long strlen(const char *s) {
    const char *p = s;
    while (*p) p++;
    return (unsigned long)(p - s);
}
UYA_WEAK int strcmp(const char *a, const char *b) {
    while (*a && *a == *b) { a++; b++; }
    return (int)(unsigned char)*a - (int)(unsigned char)*b;
}

/* Variadic stubs: first syscall happens before any formatting matters. */
UYA_WEAK int printf(const char *f, ...) { (void)f; return 0; }
UYA_WEAK int fprintf(void *fp, const char *f, ...) { (void)fp; (void)f; return 0; }
UYA_WEAK int snprintf(char *b, unsigned long n, const char *f, ...) {
    (void)b; (void)n; (void)f; return 0;
}
UYA_WEAK int puts(const char *s) { (void)s; return 0; }
UYA_WEAK int fputs(const char *s, void *fp) { (void)s; (void)fp; return 0; }

#endif /* UYA_WASM_UYA_FULL_SHIM_H */
