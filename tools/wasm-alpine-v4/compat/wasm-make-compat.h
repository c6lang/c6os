/*
 * Declare-only shim for GNU make's wasm32-linux build.
 *
 * musl's <unistd.h> wraps `pid_t fork(void);` in `#ifndef __wasm__`, because
 * its wasm32 port has no fork implementation.  GNU make nevertheless calls
 * fork() (job.c: vfork is #defined to fork when only fork exists), so without
 * this declaration clang stops at "call to undeclared function 'fork'".
 *
 * build-make.sh force-includes this header into every compile unit; the
 * definition lives in wasm-make-compat.c and returns -1/ENOSYS.  It declares
 * nothing that could make a recipe look successful.
 */
#ifndef WASM_ALPINE_MAKE_COMPAT_H
#define WASM_ALPINE_MAKE_COMPAT_H

#include <sys/types.h>

pid_t fork(void);

#endif /* WASM_ALPINE_MAKE_COMPAT_H */
