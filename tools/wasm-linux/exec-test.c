/*
 * execve() target for the wasm-linux fork acceptance.  It reads argv/env
 * through the host's custom SYS_wasm_get_args (245) like musl's crt does,
 * prints argv[1], and exits 7 so the parent's wait4() has a real status.
 */
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

struct wasm_args {
	int len, envc, argc;
	char **argv, **envp;
	char data[];
};

static void wr(const char *s)
{
	ssize_t ignored = write(1, s, strlen(s));
	(void)ignored;
}

int main(void)
{
	static char buf[4096];
	struct wasm_args *a;
	long rc;

	rc = syscall(SYS_wasm_get_args, (long)(unsigned long)buf, (long)sizeof buf);
	if (rc < 0 || ((int *)buf)[2] < 2) {
		wr("[exec-test] FAIL: no argv via wasm_get_args\n");
		return 2;
	}
	a = (struct wasm_args *)buf;
	wr("[fork-test] exec: argv[1]=");
	wr(a->argv[1]);
	wr("\n");
	return 7;
}
