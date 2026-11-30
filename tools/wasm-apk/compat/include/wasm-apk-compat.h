/* wasm-apk-compat.h - forced-include compatibility declarations.
 *
 * The tombl/musl wasm32 port hides fork()/vfork() in <unistd.h> behind
 * `#ifndef __wasm__` because the wasm guest has no process creation.  apk-tools
 * still references fork() in apk_db_run_script() (the package script/trigger
 * runner), so the unmodified source would not compile.  Declaring it here and
 * linking a -ENOSYS implementation keeps the real code path intact: a package
 * that actually ships a script fails with a clear "fork: Function not
 * implemented" at install time instead of silently pretending to run it.
 * The local wasm package in this repository has no scripts or triggers.
 */
#ifndef WASM_APK_COMPAT_H
#define WASM_APK_COMPAT_H

#include <stddef.h>
#include <sys/types.h>
#include <sys/mman.h>

pid_t fork(void);

/* musl's wasm32 <sys/mman.h> hides mmap()/munmap() and the MAP_SHARED and
 * PROT_READ constants because the wasm port has no file-backed mmap.  io.c
 * still contains apk-tools' mmap istream, referenced only from an `if (0)`
 * branch, so the code must compile and link; the implementations below fail
 * with ENOSYS and are never reached.  Regular fd reads are used instead. */
#ifndef PROT_READ
#define PROT_READ 1
#endif
#ifndef MAP_SHARED
#define MAP_SHARED 0x01
#endif
void *mmap(void *, size_t, int, int, int, off_t);
int munmap(void *, size_t);

#endif
