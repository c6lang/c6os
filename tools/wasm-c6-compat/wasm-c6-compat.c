/*
 * wasm32-linux compatibility object for the c6 core build.
 *
 * The only missing libc symbol is fork(): musl's wasm32 port neither
 * declares it in <unistd.h> nor defines it in libc.a, while
 * tcc/llvm-link.c's l_spawn() calls it on the --target= path.  The host
 * (tools/wasm-linux/linux-host.mjs) has no fork yet, so failing honestly
 * with ENOSYS is the correct behaviour: a child is never invented and the
 * caller reports "could not run 'clang': Function not implemented".
 *
 * execvp, setjmp/longjmp and sem_init/sem_wait/sem_post are real musl
 * functions in the wasm32-linux sysroot's libc.a and are deliberately NOT
 * shadowed here; dlopen is a weak libc symbol as well.
 */
#include <errno.h>
#include <stdlib.h>
#include <sys/types.h>

pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

/*
 * tcc.c:618 uses system() in its "try the next compiler location" fallback.
 * musl's system.o pulls in posix_spawn -> clone.o, whose clone_entry writes
 * the linker-owned immutable __tls_base global; wasm-ld emits an invalid
 * module for that combination ("immutable global #1 cannot be assigned").
 * The host has no process creation either way, so fail honestly here: no
 * child is invented and the driver falls through to its next candidate.
 */
int system(const char *command)
{
	(void)command;
	errno = ENOSYS;
	return -1;
}
