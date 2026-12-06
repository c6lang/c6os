/* streams: the direct backend's *whole* syscall surface in one straight-line
 * program, with no libc to hide it.
 *
 * Freestanding (no crt, no libc), so it builds and lifts on the direct backend
 * as well as on the IR one: write(2) to stdout and stderr, read(2) from stdin,
 * brk(2) to prove the module's heap window answers, and a non-zero exit(2) so
 * the harness compares rc as well as both streams.  Every buffer lives on the
 * stack or in .data, i.e. in a window row the host has to translate.
 *
 * build: gcc -nostdlib -no-pie -O1 -fcf-protection=none
 */
static const char out[] = "stdout: streams\n";
static const char err[] = "stderr: streams\n";
static const char crlf[] = "read: ";

static long sys3(long nr, long a, long b, long c)
{
	long ret;
	__asm__ volatile ("syscall"
			  : "=a"(ret)
			  : "a"(nr), "D"(a), "S"(b), "d"(c)
			  : "rcx", "r11", "memory");
	return ret;
}

void _start(void)
{
	char buf[32];
	long n;

	/* write(1, out, sizeof(out) - 1) */
	sys3(1, 1, (long)out, (long)(sizeof(out) - 1));
	/* write(2, err, sizeof(err) - 1) */
	sys3(1, 2, (long)err, (long)(sizeof(err) - 1));
	/* brk(0): the direct module answers this out of its own window row */
	sys3(12, 0, 0, 0);
	/* read(0, buf, sizeof(buf)) then echo it back with a fixed prefix */
	n = sys3(0, 0, (long)buf, (long)sizeof(buf));
	if (n > 0) {
		sys3(1, 1, (long)crlf, (long)(sizeof(crlf) - 1));
		sys3(1, 1, (long)buf, n);
	}
	/* exit(3) */
	sys3(60, 3, 0, 0);
	__builtin_unreachable();
}