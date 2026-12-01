/*
 * Guest-visible acceptance for the VFS-owned device nodes.
 *
 * The wasm32-linux host exports a plain directory as guest "/", so it cannot
 * mknod(2).  The VFS answers /dev/urandom, /dev/random and /dev/null itself
 * (vfs.mjs DEVICE_NODES) and the image only carries empty placeholders.  This
 * fixture proves the observable semantics through real libc calls:
 *
 *   - /dev/urandom and /dev/random are S_IFCHR and yield 16 fresh bytes on
 *     every read (never all-zero, and two reads differ);
 *   - a zero-length read returns 0 and consumes nothing, dup() keeps the
 *     device usable after the original fd is closed;
 *   - /dev/null is S_IFCHR, reads EOF (0), accepts and discards writes without
 *     growing a file, and a read-only fd refuses writes with EBADF.
 *
 * Conventions (same as fs-test.c):
 *   - no printf/stdio: every line is write(1, ...), so this stays independent
 *     of the stdio machinery and needs no compiler-rt long-double helpers;
 *   - every failure prints `[devrandom] FAIL: <what> errno=<n>`;
 *   - the last line on success is exactly `PASS: wasm-linux devrandom`, which
 *     check-devrandom.mjs asserts.
 */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int failures;

static size_t slen(const char *s)
{
	size_t n = 0;
	while (s[n])
		n++;
	return n;
}

static void out(const char *s)
{
	size_t left = slen(s);
	const char *p = s;
	while (left) {
		ssize_t n = write(1, p, left);
		if (n <= 0)
			return;
		p += n;
		left -= (size_t)n;
	}
}

static void out_num(int value)
{
	char buf[16];
	int i = 0;

	if (value < 0) {
		out("-");
		value = -value;
	}
	if (value == 0) {
		out("0");
		return;
	}
	while (value > 0 && i < (int)sizeof(buf)) {
		buf[i++] = (char)('0' + value % 10);
		value /= 10;
	}
	while (i > 0)
		write(1, &buf[--i], 1);
}

static void check(int ok, const char *what)
{
	if (ok)
		return;
	out("[devrandom] FAIL: ");
	out(what);
	out(" errno=");
	out_num(errno);
	out("\n");
	failures++;
}

static int read_full(int fd, unsigned char *buf, size_t len)
{
	size_t got = 0;
	while (got < len) {
		ssize_t n = read(fd, buf + got, len - got);
		if (n < 0)
			return -1;
		if (n == 0)
			break;
		got += (size_t)n;
	}
	return (int)got;
}

static int all_zero(const unsigned char *buf, size_t len)
{
	size_t i;
	for (i = 0; i < len; i++)
		if (buf[i] != 0)
			return 0;
	return 1;
}

int main(void)
{
	unsigned char first[16], second[16];
	struct stat st;
	int fd, dup_fd, null_fd, n;

	/* ---- /dev/urandom -------------------------------------------------- */
	fd = open("/dev/urandom", O_RDONLY);
	check(fd >= 0, "open(/dev/urandom, O_RDONLY)");
	if (fd < 0) {
		out("[devrandom] cannot continue without /dev/urandom\n");
		return 1;
	}

	memset(&st, 0, sizeof(st));
	check(fstat(fd, &st) == 0, "fstat(/dev/urandom)");
	check(S_ISCHR(st.st_mode), "fstat(/dev/urandom) reports S_IFCHR");
	out("[devrandom] /dev/urandom fstat S_IFCHR ok\n");

	check(read(fd, first, 0) == 0, "zero-length read returns 0");
	n = read_full(fd, first, sizeof(first));
	check(n == (int)sizeof(first), "read 16 bytes from /dev/urandom");
	check(!all_zero(first, sizeof(first)), "/dev/urandom bytes are not all zero");
	n = read_full(fd, second, sizeof(second));
	check(n == (int)sizeof(second), "second read of 16 bytes from /dev/urandom");
	check(!all_zero(second, sizeof(second)), "second /dev/urandom read is not all zero");
	check(memcmp(first, second, sizeof(first)) != 0, "two /dev/urandom reads differ");
	out("[devrandom] /dev/urandom 16+16 fresh bytes, two reads differ ok\n");

	/* dup() must keep the same device usable after the original closes. */
	dup_fd = dup(fd);
	check(dup_fd >= 0, "dup(/dev/urandom fd)");
	check(close(fd) == 0, "close original /dev/urandom fd");
	if (dup_fd >= 0) {
		memset(first, 0, sizeof(first));
		n = read_full(dup_fd, first, sizeof(first));
		check(n == (int)sizeof(first), "read through duped /dev/urandom fd");
		check(!all_zero(first, sizeof(first)), "duped /dev/urandom read is not all zero");
		check(close(dup_fd) == 0, "close duped /dev/urandom fd");
	}
	out("[devrandom] /dev/urandom dup/close refcount ok\n");

	/* /dev/random is the same honest random source. */
	fd = open("/dev/random", O_RDONLY);
	check(fd >= 0, "open(/dev/random, O_RDONLY)");
	if (fd >= 0) {
		memset(&st, 0, sizeof(st));
		check(fstat(fd, &st) == 0 && S_ISCHR(st.st_mode),
			"fstat(/dev/random) reports S_IFCHR");
		memset(first, 0, sizeof(first));
		n = read_full(fd, first, sizeof(first));
		check(n == (int)sizeof(first), "read 16 bytes from /dev/random");
		check(!all_zero(first, sizeof(first)), "/dev/random bytes are not all zero");
		check(close(fd) == 0, "close /dev/random");
		out("[devrandom] /dev/random random alias ok\n");
	}

	/* ---- /dev/null ----------------------------------------------------- */
	null_fd = open("/dev/null", O_RDWR);
	check(null_fd >= 0, "open(/dev/null, O_RDWR)");
	if (null_fd < 0) {
		out("[devrandom] cannot continue without /dev/null\n");
		return 1;
	}

	memset(&st, 0, sizeof(st));
	check(fstat(null_fd, &st) == 0, "fstat(/dev/null)");
	check(S_ISCHR(st.st_mode), "fstat(/dev/null) reports S_IFCHR");
	check(st.st_size == 0, "fstat(/dev/null) size stays 0");
	check(read(null_fd, first, sizeof(first)) == 0, "read(/dev/null) returns EOF 0");
	memset(first, 0xAA, sizeof(first));
	check(write(null_fd, first, sizeof(first)) == (int)sizeof(first),
		"write(/dev/null) accepts the whole buffer");
	check(lseek(null_fd, 0, SEEK_SET) == 0, "lseek(/dev/null) reports no movement");
	check(read(null_fd, first, sizeof(first)) == 0,
		"write(/dev/null) grew no file: next read is still EOF");
	memset(&st, 0, sizeof(st));
	check(stat("/dev/null", &st) == 0 && S_ISCHR(st.st_mode),
		"stat(/dev/null) reports S_IFCHR");
	check(st.st_size == 0, "stat(/dev/null) size stays 0");
	check(close(null_fd) == 0, "close(/dev/null)");
	out("[devrandom] /dev/null EOF+discard+fstat S_IFCHR ok\n");

	null_fd = open("/dev/null", O_RDONLY);
	check(null_fd >= 0, "open(/dev/null, O_RDONLY)");
	if (null_fd >= 0) {
		errno = 0;
		check(write(null_fd, first, 1) == -1 && errno == EBADF,
			"write on O_RDONLY /dev/null is EBADF");
		check(close(null_fd) == 0, "close read-only /dev/null");
		out("[devrandom] /dev/null read-only write EBADF ok\n");
	}

	if (failures) {
		out("[devrandom] device checks failed: ");
		out_num(failures);
		out("\n");
		return 1;
	}
	out("PASS: wasm-linux devrandom\n");
	return 0;
}
