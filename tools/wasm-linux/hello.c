/*
 * L0 wasm32-linux hello: the smallest musl-linked program that proves the
 * sysroot, crt1.o and the `linux.syscall` host bridge all line up.
 *
 * Keep it free of argv/env and stdio: stdio would pull ioctl(TIOCGWINSZ) and
 * writev, which the minimal host intentionally leaves as -ENOSYS for now.
 */
#include <unistd.h>

int main(void)
{
	static const char msg[] = "hello wasm32-linux\n";
	const size_t len = sizeof msg - 1;
	ssize_t n = write(STDOUT_FILENO, msg, len);

	return n == (ssize_t)len ? 0 : 1;
}