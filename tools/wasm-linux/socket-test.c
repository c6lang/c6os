/*
 * wasm32-linux guest for AF_UNIX socketpair acceptance.
 *
 * musl's wasm32 headers do not expose socketpair(), so this guest calls the
 * raw syscall itself.  The number below is __NR_socketpair from the pinned
 * wasm32/asm-generic sysroot header (musl wasm32 uses 199, not x86-64's 53).
 * fork() comes from tools/wasm-linux/forkshim.c so the child is an Asyncify
 * wasm process, with no host spawn.
 *
 * Every byte printed on success is asserted verbatim by check-socket.mjs.
 */
#include <errno.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#define LX_NR_socketpair 199
#define LX_AF_UNIX 1
#define LX_SOCK_STREAM 1

extern long syscall(long nr, ...);
pid_t fork(void); /* forkshim.c */

static void wr(const char *s)
{
	ssize_t ignored = write(1, s, strlen(s));
	(void)ignored;
}

static void putnum(int n)
{
	char digits[16];
	int len = 0;
	unsigned int v;
	if (n < 0) { wr("-"); v = (unsigned int)(-(long)n); }
	else v = (unsigned int)n;
	if (v == 0) { wr("0"); return; }
	while (v && len < 16) { digits[len++] = (char)('0' + v % 10); v /= 10; }
	while (len > 0) {
		char one[2] = { digits[--len], 0 };
		wr(one);
	}
}

static void fail(const char *tag)
{
	wr("[socket-test] FAIL: ");
	wr(tag);
	wr("\n");
}

static int make_pair(int sv[2])
{
	long rc = syscall(LX_NR_socketpair, LX_AF_UNIX, LX_SOCK_STREAM, 0, sv);
	return rc == 0 ? 0 : -1;
}

static int send_all(int fd, const char *s)
{
	size_t len = strlen(s);
	return write(fd, s, len) == (ssize_t)len ? 0 : -1;
}

static int recv_exact(int fd, const char *want)
{
	size_t len = strlen(want);
	char buf[32];
	ssize_t n = read(fd, buf, sizeof buf);
	return (n == (ssize_t)len && memcmp(buf, want, len) == 0) ? 0 : -1;
}

static int recv_eof(int fd)
{
	char buf[8];
	return read(fd, buf, sizeof buf) == 0 ? 0 : -1;
}

int main(void)
{
	int sv[2] = { -1, -1 };
	int pair[2] = { -1, -1 };
	char buf[8];
	ssize_t n;
	pid_t pid;
	int status = -1;
	pid_t got;

	if (make_pair(sv) != 0) { fail("socketpair"); return 2; }

	if (send_all(sv[0], "ping") != 0 || recv_exact(sv[1], "ping") != 0) {
		fail("forward transfer"); return 2;
	}
	wr("[socket-test] forward transfer ok\n");

	if (send_all(sv[1], "pong") != 0 || recv_exact(sv[0], "pong") != 0) {
		fail("reverse transfer"); return 2;
	}
	wr("[socket-test] reverse transfer ok\n");

	if (close(sv[1]) != 0 || recv_eof(sv[0]) != 0) { fail("EOF on close"); return 2; }
	wr("[socket-test] EOF on close ok\n");

	errno = 0;
	n = write(sv[0], "x", 1);
	if (n != -1 || errno != EPIPE) { fail("EPIPE after peer close"); return 2; }
	wr("[socket-test] EPIPE after peer close ok\n");
	if (close(sv[0]) != 0) { fail("close"); return 2; }

	/* A second pair crosses an Asyncify fork: real fd inheritance. */
	if (make_pair(pair) != 0) { fail("fork socketpair"); return 2; }
	wr("[socket-test] before fork\n");
	pid = fork();
	if (pid < 0) { fail("fork"); return 2; }
	if (pid == 0) {
		if (send_all(pair[1], "child") != 0) _exit(3);
		if (close(pair[1]) != 0 || close(pair[0]) != 0) _exit(4);
		wr("[socket-test] child wrote\n");
		_exit(0);
	}

	if (close(pair[1]) != 0 || recv_exact(pair[0], "child") != 0) {
		fail("parent read child"); return 2;
	}
	wr("[socket-test] parent read child ok\n");
	if (recv_eof(pair[0]) != 0) { fail("parent EOF after child exit"); return 2; }
	wr("[socket-test] parent EOF after child exit ok\n");

	got = waitpid(pid, &status, 0);
	if (got != pid || status != 0) { fail("wait4"); return 2; }
	wr("[socket-test] child exit=0\n");
	if (close(pair[0]) != 0) { fail("close inherited fd"); return 2; }

	wr("PASS: wasm-linux AF_UNIX socketpair\n");
	return 0;
}
