/*
 * wasm32-linux compatibility object for the git build (V1 prerequisite).
 *
 * Two host gaps are handled here; neither fakes success on a path that
 * init/add/commit actually needs.  Both shims live in this file and in the
 * force-included compat header -- the git source tree is never patched.
 *
 * 1) musl's wasm32 port does not provide fork(2): <unistd.h> does not declare
 *    it and libc.a has no clone/fork implementation the host could run.
 *    git's run-command.c and transport-helper.c still reference fork(), so
 *    the final `wasm-ld` link would fail with "undefined symbol: fork".
 *    wasm-git-compat.h declares it for every compile unit and this object
 *    satisfies it with -1/ENOSYS.  It is never reached by init/add/commit;
 *    a real child path reports ENOSYS instead of appearing to work.
 *
 * 2) musl's wasm32 signal restorer (src/signal/wasm32/restore.c) declares
 *    __wasm_copy_siginfo as an *import* `linux.copy_siginfo`, which
 *    tools/wasm-linux/linux-host.mjs does not provide (it supplies only
 *    linux.syscall and linux.get_thread_area).  git links sigaction() and
 *    hence the restorer, so the module fails to instantiate with a LinkError.
 *    Supplying __restore / __restore_rt here keeps restore.o out of the
 *    link; a strong local __wasm_copy_siginfo covers the case where a libc
 *    object still resolves to that symbol.  The host stubs rt_sigaction and
 *    never delivers signals, so these restorer bodies are unreachable today;
 *    they keep the import list to linux.* without changing signal semantics
 *    for any path the acceptance exercises.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

/* --- fork: an honest failure, not a fake child -------------------------- */

pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

/* --- signal restorer: same shape as musl, no host copy_siginfo ---------- */

__attribute__((visibility("hidden"))) void __restore(void)
{
}

__attribute__((visibility("hidden"))) void
__restore_rt(uintptr_t fn, int sig)
{
	void (*handler)(int, siginfo_t *, void *) = (void *)fn;
	siginfo_t info;
	unsigned char context[256] = {0};

	memset(&info, 0, sizeof info);
	handler(sig, &info, context);
}

/*
 * Local definition of the symbol musl's restore.c declares as an imported
 * function (import_module("linux"), import_name("copy_siginfo")).  A strong
 * definition here lets wasm-ld resolve references to this function instead of
 * leaving an unserved host import.  musl's signature is
 * `int __wasm_copy_siginfo(siginfo_t *)`; zeroing the structure is the closest
 * available behaviour when the host has no siginfo to copy.
 */
int __wasm_copy_siginfo(siginfo_t *info)
{
	if (info)
		memset(info, 0, sizeof *info);
	return 0;
}

/* --- pread: git's NO_MMAP fallback needs it, the host does not ---------- */

/*
 * git's compat/mmap.c reads config files and object headers with xpread(),
 * which calls libc pread(2).  musl's wasm32 pread issues a syscall the
 * linux-host does not implement, so config.c fails with
 *   error: unable to mmap '/.../.git/config': Permission denied
 * even though the file is perfectly readable.  Implement pread in terms of
 * the host-supported lseek(fd,0,SEEK_CUR) / lseek(fd,off,SEEK_SET) / read()
 * trio and restore both the file offset and errno on the way out.  This is a
 * single-process, single-threaded guest, so the save/restore is safe.
 */
extern ssize_t pread(int fd, void *buf, size_t count, off_t offset);

ssize_t pread(int fd, void *buf, size_t count, off_t offset)
{
	off_t saved;
	ssize_t n;
	int saved_errno;

	saved = lseek(fd, 0, SEEK_CUR);
	if (saved == (off_t)-1)
		return -1;
	if (lseek(fd, offset, SEEK_SET) == (off_t)-1)
		return -1;
	n = read(fd, buf, count);
	saved_errno = errno;
	if (lseek(fd, saved, SEEK_SET) == (off_t)-1)
		return -1;
	errno = saved_errno;
	return n;
}

/* --- chmod: the host VFS has no permission model ------------------------ */

/*
 * git's config writer copies the old config file's mode onto its .lock file
 * with chmod().  The linux-host VFS does not implement chmod/fchmod (its
 * files have no guest-visible mode bits; umask is already a stub), so these
 * calls return ENOSYS and `git init` fails at "could not set core.filemode".
 * A no-op is faithful to that VFS: both files already have the same host
 * mode, so there is no permission change for the guest to observe.  This is
 * NOT a stub for fork/exec/mmap or any other operation we cannot perform.
 */
extern int chmod(const char *path, mode_t mode);
extern int fchmod(int fd, mode_t mode);

int chmod(const char *path, mode_t mode)
{
	(void)path;
	(void)mode;
	return 0;
}

int fchmod(int fd, mode_t mode)
{
	(void)fd;
	(void)mode;
	return 0;
}
