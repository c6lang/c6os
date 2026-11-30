/*
 * wasm32-linux compatibility object for the GNU make build.
 *
 * Nothing here pretends that subprocesses work.  Two host gaps are handled so
 * that make.wasm can be linked and can instantiate under
 * tools/wasm-linux/linux-host.mjs:
 *
 *   1. musl's wasm32 port declares fork() in <unistd.h> but libc.a has no
 *      definition, so any make binary that references fork() fails to link.
 *      The local definition returns -1/ENOSYS: `make -n` never calls it, and a
 *      real recipe reports an honest "fork: Function not implemented".
 *
 *   2. musl's wasm32 signal restorer (src/signal/wasm32/restore.c) declares
 *      __wasm_copy_siginfo as `linux.copy_siginfo`, a host import that
 *      linux-host.mjs does not supply.  Supplying __restore/__restore_rt and
 *      a strong __wasm_copy_siginfo keeps the module's import list limited to
 *      linux.syscall / linux.get_thread_area.  The host stubs rt_sigaction
 *      and never delivers a signal, so these bodies are unreachable in the
 *      dry-run acceptance.  If the host ever delivers signals, this shim
 *      should be replaced by a real host-side copy_siginfo implementation.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/types.h>

pid_t fork(void)
{
	errno = ENOSYS;
	return -1;
}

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

int __wasm_copy_siginfo(siginfo_t *info)
{
	if (info)
		memset(info, 0, sizeof *info);
	return 0;
}

/* --- musl wasm32 entry adapter for make's 3-argument main() -------------- */

/*
 * tombl/musl's crt1.o calls __main_void(), whose weak __main_argc_argv helper
 * forwards (argc, argv, envp) to __main_argc_argv_envp.  GNU make declares
 * `int main(int argc, char **argv, char **envp)`, but its object file exposes
 * the symbol `main`, so wasm-ld reports
 *   libc.a(__main_argc_argv.o): undefined symbol: __main_argc_argv_envp.
 * This is an entry-point adapter only: it passes the real arguments through
 * unchanged and does not alter any syscall behaviour.
 */
extern int main(int argc, char **argv, char **envp);

int __main_argc_argv_envp(int argc, char **argv, char **envp)
{
	return main(argc, argv, envp);
}
