/* wasm-apk-compat.c - the one symbol musl-wasm hides and apk-tools references.
 *
 * fork() must exist at link time for apk-tools' script runner.  The host's
 * clone(2) and Linux clone/clone3 syscalls are deliberately absent (the
 * wasm32-linux host has no process creation except the Asyncify fork bridge,
 * which apk is not built with), so this returns an honest ENOSYS.  See
 * wasm-apk-compat.h.
 */
#include <errno.h>
#include <stddef.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

/* musl's faccessat() is implemented with __clone() on this port, which pulls in
 * clone.o and its __tls_base global and is rejected by the wasm validator when
 * apk-tools is linked -static.  apk only calls faccessat(fd, path, F_OK, 0)
 * (package.c), and the host implements both raw syscalls, so route directly. */
int faccessat(int dirfd, const char *path, int mode, int flags)
{
	long r;

	if (flags)
		r = syscall(SYS_faccessat2, dirfd, path, mode, flags);
	else
		r = syscall(SYS_faccessat, dirfd, path, mode);
	return (int)r;
}

/* apk-tools' file-backed mmap istream is behind `if (0)` (regular fd reads are
 * used), but its symbols still need a definition.  The host only accepts
 * anonymous private mappings, so these fail honestly if ever called. */
void *mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off)
{
	(void)addr;
	(void)len;
	(void)prot;
	(void)flags;
	(void)fd;
	(void)off;
	errno = ENOSYS;
	return (void *)-1;
}

int munmap(void *addr, size_t len)
{
	(void)addr;
	(void)len;
	errno = ENOSYS;
	return -1;
}

/* musl's wasm32 sigaction.c references __restore/__restore_rt.  This host's
 * signal model invokes the guest handler directly (there is no native signal
 * frame or restorer trampoline), so these are never called; defining them keeps
 * restore.o out of the link and avoids its linux.copy_siginfo import.  apk only
 * installs 1-argument handlers (SIGINT/SIGPIPE/SIGWINCH, and SIGALRM only with
 * --wait), which the host calls with sig/siginfo/ucontext as normal. */
void __restore(void) { }
void __restore_rt(void) { }
