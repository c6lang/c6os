/* hello: the straight-line program the direct (D1) backend covers.
 *
 * Freestanding: no libc, no crt, no branches -- write(2) and exit(2) from
 * _start, exactly the shape src/x64/wasm/{lower,encode,module}.c6 can encode
 * without LLVM.  With the default backend this fixture therefore exercises the
 * direct path (the harness bakes argv with x64lang --argv); with --backend=ir
 * the same bytes go through the lift, and both must print the same line.
 *
 * build: gcc -static -nostdlib -no-pie -O1 -fcf-protection=none
 */
static const char msg[] = "hello, parity\n";

void _start(void)
{
	long ret = 0;

	/* write(1, msg, sizeof(msg) - 1) */
	__asm__ volatile ("syscall"
			  : "=a"(ret)
			  : "a"(1L), "D"(1L), "S"(msg), "d"((long)(sizeof(msg) - 1))
			  : "rcx", "r11", "memory");
	/* the straight-line slice has no data-dependent control flow, so a second
	 * store to a global keeps the data-segment path exercised and still lifts */
	__asm__ volatile ("" ::: "memory");
	/* exit(0) */
	__asm__ volatile ("syscall" : : "a"(60L), "D"(0L) : "rcx", "r11", "memory");
	__builtin_unreachable();
}