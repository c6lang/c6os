/*
 * Minimal wasm32-linux guest front-end for the opt-in native spawn bridge in
 * tools/wasm-linux/linux-host.mjs (syscall 1000).  It takes one JSON request
 * on argv, calls the bridge, echoes the child's stdout and exits with its
 * status.  This is a V1-V3 host-bridge trampoline, not a V4 pure-wasm shell.
 */
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

#define HOST_EXEC_SYSNR 1000

extern long syscall(long nr, ...);

/* Large enough for `git clone` progress and a small make log. */
static char out_buf[8 * 1024 * 1024];

static void err(const char *msg)
{
	write(2, msg, strlen(msg));
}

int main(int argc, char **argv)
{
	long need;
	int status = 127;

	if (argc != 2) {
		err("usage: host-exec '<json request>'\n");
		return 2;
	}

	need = syscall(HOST_EXEC_SYSNR, (long)(uintptr_t)argv[1],
		       (long)strlen(argv[1]), (long)(uintptr_t)out_buf,
		       (long)sizeof(out_buf));
	if (need < 0) {
		err("host-exec: syscall 1000 unavailable or denied\n");
		return 127;
	}
	if (need > (long)sizeof(out_buf)) {
		err("host-exec: output buffer too small\n");
		return 126;
	}
	if (need >= 4) {
		memcpy(&status, out_buf, 4);
		if (need > 4)
			write(1, out_buf + 4, (size_t)(need - 4));
	}
	return status;
}
