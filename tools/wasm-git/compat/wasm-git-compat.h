/*
 * wasm32-linux compatibility header for the git build (V1 prerequisite).
 *
 * musl's wasm32 port removes fork(2) entirely: <unistd.h> does not declare it
 * and libc.a does not define it.  git still calls fork() from run-command.c
 * and transport-helper.c, so a plain build stops with
 *   "call to undeclared function 'fork'" -Wimplicit-function-declaration
 * before the link even runs.  The generated wasm-git-cc wrapper force-includes
 * this header into every git translation unit; the real symbol is provided by
 * wasm-git-compat.c as an honest -1/ENOSYS failure.  It is never reached by
 * init/add/commit.
 */
#ifndef WASM_GIT_COMPAT_H
#define WASM_GIT_COMPAT_H

#include <sys/types.h>

/* Provided by wasm-git-compat.c; always fails with ENOSYS. */
pid_t fork(void);

#endif /* WASM_GIT_COMPAT_H */