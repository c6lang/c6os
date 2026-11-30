/*
 * Guest-side openpty(3) for the wasm32-linux host.
 *
 * Linux has no openpty syscall, and musl's own implementation tries
 * posix_openpt() + /dev/ptmx + /dev/pts/N, none of which exist in the guest
 * VFS.  This shim uses the host's explicit PTY syscall (1001) instead: it is
 * the only way to obtain a real master/slave fd pair here.  No host process
 * is spawned and no /dev/pts node is invented -- callers asking for a name
 * get an empty string, which is honest about the absence of a device node.
 */
#include <errno.h>
#include <pty.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

/* Host extension, asm-generic numbering space (1000 is the exec bridge). */
#define LX_SYS_PTY_PAIR 1001

extern long syscall(long, ...);

int openpty(int *amaster, int *aslave, char *name,
	const struct termios *termp, const struct winsize *winp)
{
	int sv[2];
	int saved;

	if (syscall(LX_SYS_PTY_PAIR, sv, 0) != 0) return -1;
	if (termp && ioctl(sv[1], TCSETS, (void *)termp) != 0) goto err;
	if (winp && ioctl(sv[1], TIOCSWINSZ, (void *)winp) != 0) goto err;
	if (name) name[0] = '\0';
	*amaster = sv[0];
	*aslave = sv[1];
	return 0;
err:
	saved = errno;
	close(sv[0]);
	close(sv[1]);
	errno = saved;
	return -1;
}
