/*
 * Tiny wasm32-linux guest that really forks, execve()s a second wasm image
 * from the guest VFS, and lets the parent wait4() its exit status.
 *
 * Uses the real musl libc wrappers (fork via tools/wasm-linux/forkshim.c,
 * waitpid -> SYS_wait4, execve -> SYS_execve) and no host process spawn.
 * The last line on success is `PASS: wasm-linux fork/execve/wait4`.
 */
#include <errno.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* musl's wasm32 port hides fork() behind #ifndef __wasm__; the shim defines it. */
pid_t fork(void);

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

int main(void)
{
	pid_t pid;

	wr("[fork-test] parent before fork\n");
	pid = fork();
	if (pid < 0) {
		wr("[fork-test] FAIL: fork returned ");
		putnum(pid);
		wr("\n");
		return 2;
	}
	if (pid == 0) {
		char *const av[] = { (char *)"prog", (char *)"world", 0 };
		char *const ev[] = { (char *)"FOO=bar", 0 };
		wr("[fork-test] child: fork returned 0, execve\n");
		execve("/prog.wasm", av, ev);
		wr("[fork-test] FAIL: execve failed\n");
		return 2;
	}

	wr("[fork-test] parent: fork returned ");
	putnum(pid);
	wr("\n");
	{
		int status = 0;
		pid_t got = waitpid(pid, &status, 0);
		wr("[fork-test] parent: wait4 pid=");
		putnum(got);
		wr(" status=");
		putnum(status);
		wr(" exit=");
		putnum(status >> 8);
		wr("\n");
		if (got != pid || (status >> 8) != 7) {
			wr("[fork-test] FAIL: wrong wait4 result\n");
			return 2;
		}
	}
	wr("PASS: wasm-linux fork/execve/wait4\n");
	return 0;
}
