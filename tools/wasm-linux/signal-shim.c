/*
 * wasm32 signal shim for the linux-host signal-delivery acceptance test.
 *
 * musl's wasm32 `sigaction()` wrapper converts the userspace struct into a
 * 24-byte k_sigaction whose handler field is a wasm table index.  The value 1
 * is overloaded: it means SIG_IGN in the raw Linux ABI, but it is also a
 * perfectly valid wasm function-table index for a real handler.  The host
 * therefore offers an explicit import `linux.sigaction(sig, kind, index,
 * flags, mask)` where kind is 0=SIG_DFL / 1=SIG_IGN / 2=handler.  This shim
 * takes the address of the application handler, determines its table index,
 * and calls the explicit import.
 *
 * musl's restore.o imports `linux.copy_siginfo`, which the host does not
 * serve, so local restorer definitions keep that object out of the link.
 */
#include <signal.h>
#include <stdint.h>

__attribute__((import_module("linux"), import_name("sigaction")))
int linux_sigaction_explicit(int sig, int kind, unsigned index, unsigned flags, unsigned mask);

__attribute__((visibility("hidden"))) void __restore(void) {}
__attribute__((visibility("hidden"))) void __restore_rt(uintptr_t fn, int sig)
{
	(void)fn; (void)sig;
}

/* Return the wasm table index of a function pointer (wasm32 ABI). */
unsigned signal_table_index(void (*fn)(int, siginfo_t *, void *))
{
	return (uint32_t)(uintptr_t)fn;
}

int install_handler_explicit(int sig, void (*fn)(int, siginfo_t *, void *),
                             unsigned flags)
{
	return linux_sigaction_explicit(sig, 2, signal_table_index(fn), flags, 0);
}

int ignore_signal_explicit(int sig)
{
	return linux_sigaction_explicit(sig, 1, 0, 0, 0);
}
