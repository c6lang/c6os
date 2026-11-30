/*
 * Minimal static x86-64 "hello" with no libc: only raw Linux syscalls.
 *
 * Built by build_and_verify.sh with:
 *   gcc -O2 -static -nostdlib -no-pie -fno-pic ...
 *
 * The point is to give the bounded x86_64 -> LLVM IR lifter a small,
 * compiler-generated input whose full instruction stream is visible.
 */
typedef unsigned long u64;

static long sys3(long nr, long a1, long a2, long a3)
{
	long ret;

	__asm__ volatile("syscall"
			 : "=a"(ret)
			 : "a"(nr), "D"(a1), "S"(a2), "d"(a3)
			 : "rcx", "r11", "memory");
	return ret;
}

void _start(void)
{
	static const char msg[] = "hello from statically lifted x86_64\n";

	sys3(1, 1, (long)msg, sizeof(msg) - 1);
	sys3(60, 0, 0, 0);
}
