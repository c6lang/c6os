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
 * L2 is explicitly single-process; the async recipe-shell relink (see
 * tools/wasm-linux/check-make-recipe.mjs) overrides these weak definitions
 * with forkshim.c's linux.fork import.  Until then these entry points fail
 * with ENOSYS.  This object never adds an import: the stubs are plain guest
 * code.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/types.h>

/* Weak so that forkshim.c's strong fork/vfork can replace them at link time
 * without producing a duplicate-symbol error. */
__attribute__((weak)) pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

__attribute__((weak)) pid_t vfork(void)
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

/*
 * ash installs signal handlers via sigaction.  musl's wasm32 signal restorer
 * references __wasm_copy_siginfo as a `linux.copy_siginfo` host import, which
 * linux-host.mjs does not provide.  Define it (and the restorer symbols) in
 * guest code so the module's imports stay linux.syscall/get_thread_area.
 * The host stubs rt_sigaction/rt_sigprocmask and never delivers a signal, so
 * these bodies are not reached; unlike a real restorer they do not pretend a
 * signal was delivered.
 */
__attribute__((visibility("hidden"))) void __restore(void)
{
}

__attribute__((visibility("hidden"))) void __restore_rt(uintptr_t fn, int sig)
{
	(void)fn;
	(void)sig;
}

int __wasm_copy_siginfo(siginfo_t *info)
{
	if (info)
		memset(info, 0, sizeof *info);
	return 0;
}