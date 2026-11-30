/*
 * See wasm-compat.h.
 *
 * musl's wasm32 port has no process model: fork.o/vfork.o/mmap.o in the sysroot
 * libc.a are empty archive members, so any reference to those names is an
 * undefined symbol.
 *
 *   - BusyBox's libbb/xfuncs_printf.c compiles xfork() into libbb, so it always
 *     references fork();
 *   - BusyBox's awk calls system()/popen() unconditionally for its system()
 *     builtin and pipe redirection.  Leaving them unresolved would instead pull
 *     in musl's popen.o -> posix_spawn.o -> clone.o, which uses a wasm global
 *     (__tls_base) that this single-threaded static link cannot express.
 *
 * L2 is explicitly single-process; L4 (docs/wasm-linux-generic-design.md) adds
 * a host spawn bridge.  Until then these entry points fail with ENOSYS.  This
 * object never adds an import: the stubs are plain guest code.
 */
#include <errno.h>
#include <stdio.h>
#include <sys/types.h>

pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

pid_t vfork(void)
{
	return fork();
}

int system(const char *command)
{
	(void)command;
	errno = ENOSYS;
	return -1;
}

FILE *popen(const char *command, const char *mode)
{
	(void)command;
	(void)mode;
	errno = ENOSYS;
	return NULL;
}

int pclose(FILE *stream)
{
	(void)stream;
	errno = ENOSYS;
	return -1;
}