/*
 * musl-side fork shim for wasm32-linux guests.
 *
 * The pinned tombl/musl wasm32 port deliberately has no fork(): its
 * <unistd.h> hides the declaration and libc.a has no definition.  Asyncify
 * also cannot suspend in a normal `linux.syscall` import: binaryen only
 * instruments imports named in `--pass-arg=asyncify-imports@...`.  So the
 * shim defines fork()/vfork() in terms of a dedicated async import,
 * `linux.fork()`.  Link guests with this object (instead of relying on a
 * libc fork) and run wasm-opt via tools/wasm-linux/asyncify.mjs.
 *
 * clone() has the same shape for the fork-like call used by musl vfork:
 * (flags, stack) -> pid.  It ignores the child stack pointer because the
 * wasm child resumes from a memory snapshot at exactly the fork call site.
 */
#include <sys/types.h>

__attribute__((import_module("linux"), import_name("fork")))
extern int lx_fork(void);

pid_t fork(void)
{
	return (pid_t)lx_fork();
}

pid_t vfork(void)
{
	return (pid_t)lx_fork();
}
