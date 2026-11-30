/*
 * L2 filesystem acceptance program for the wasm32-linux Node host.
 *
 * It exercises the VFS syscalls BusyBox/coreutils applets need, using the
 * real musl libc wrappers (so statx->fstat fallback, the _llseek ABI, the
 * 64-bit-argument splitting of ftruncate, etc. are all covered):
 *
 *   mkdirat openat write fstat newfstatat lseek read getdents64 renameat
 *   faccessat symlinkat readlinkat fdatasync ftruncate chdir getcwd unlinkat
 *
 * Conventions:
 *   - no printf/stdio: everything is write(1, ...) so this stays independent
 *     of the stdio machinery (that is the next L2 step);
 *   - every failure prints `FAIL: <what> errno=<n>` and exits 2;
 *   - the last line on success is exactly `PASS: wasm-linux fs`, which
 *     check-fs.mjs asserts;
 *   - argv[1] is the guest work directory (default "/work"); it is created
 *     when missing and removed again in that case, so check-fs.mjs can point
 *     it at a throwaway root.
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

struct linux_dirent64 {
	unsigned long long d_ino;
	long long d_off;
	unsigned short d_reclen;
	unsigned char d_type;
	char d_name[];
};

/* musl declares renameat() in <stdio.h>; keep this program stdio-free. */
int renameat(int, const char *, int, const char *);

static size_t slen(const char *s)
{
	size_t n = 0;
	while (s[n]) n++;
	return n;
}

static void say(const char *s)
{
	size_t left = slen(s);
	while (left) {
		ssize_t n = write(1, s, left);
		if (n <= 0) _exit(3);
		s += n;
		left -= (size_t)n;
	}
}

static void num(long value)
{
	char buf[24];
	int i = (int)sizeof buf;
	unsigned long v;

	if (value < 0) {
		say("-");
		v = (unsigned long)(-value);
	} else {
		v = (unsigned long)value;
	}
	buf[--i] = 0;
	if (v == 0) buf[--i] = '0';
	while (v) {
		buf[--i] = (char)('0' + v % 10);
		v /= 10;
	}
	say(&buf[i]);
}

static void oct(unsigned long value)
{
	char buf[24];
	int i = (int)sizeof buf;

	buf[--i] = 0;
	if (value == 0) buf[--i] = '0';
	while (value) {
		buf[--i] = (char)('0' + value % 8);
		value /= 8;
	}
	say(&buf[i]);
}

static void fail(const char *what)
{
	int e = errno;
	say("FAIL: ");
	say(what);
	say(" errno=");
	num(e);
	say("\n");
	_exit(2);
}

#define CHECK(cond, what) do { if (!(cond)) fail(what); } while (0)

/*
 * faccessat() in this musl port lives in the same object as the fork/clone
 * path (faccessat.c references __clone), and clone_entry.c does
 * `global.set __tls_base`, which wasm-ld cannot validate for a single-thread
 * module.  Call the syscall directly instead: the F_OK/R_OK/W_OK/EACCES
 * translation is exactly what the host must implement either way.
 */
static int raw_faccessat(int dirfd, const char *path, int amode)
{
	return (int)syscall(SYS_faccessat, dirfd, path, amode);
}

static int saw_b;
static int b_type;
static long dir_entries;

static void scan_dir(int fd)
{
	char buf[512];

	for (;;) {
		long n = syscall(SYS_getdents64, fd, buf, sizeof buf);
		if (n < 0) fail("getdents64");
		if (n == 0) break;
		for (long off = 0; off < n;) {
			struct linux_dirent64 *d = (struct linux_dirent64 *)(buf + off);
			if (d->d_reclen == 0) fail("getdents64-reclen");
			say("[fs-test] dirent name=");
			say(d->d_name);
			say(" type=");
			num(d->d_type);
			say("\n");
			if (strcmp(d->d_name, "b.txt") == 0) {
				saw_b = 1;
				b_type = d->d_type;
			}
			dir_entries++;
			off += d->d_reclen;
		}
	}
}

int main(int argc, char **argv)
{
	const char *work = argc > 1 ? argv[1] : "/work";
	char cwd[256];
	struct stat st;
	int created_work = 0;
	int fd;
	int dirfd;
	ssize_t n;

	static const char payload[] = "wasm32-linux fs payload\n";
	const ssize_t payload_len = (ssize_t)sizeof payload - 1;

	say("[fs-test] guest workdir=");
	say(work);
	say("\n");

	/* initial cwd must be the guest root */
	CHECK(getcwd(cwd, sizeof cwd) != 0, "getcwd-before");
	say("[fs-test] getcwd=");
	say(cwd);
	say("\n");
	CHECK(strcmp(cwd, "/") == 0, "getcwd-not-root");

	/* work directory (check-fs.mjs pre-creates it in a temp root) */
	if (mkdirat(AT_FDCWD, work, 0755) == 0) created_work = 1;
	else CHECK(errno == EEXIST, "mkdirat-work");
	CHECK(chdir(work) == 0, "chdir-work");
	CHECK(getcwd(cwd, sizeof cwd) != 0, "getcwd-work");
	say("[fs-test] chdir ok -> ");
	say(cwd);
	say("\n");
	CHECK(strcmp(cwd, work) == 0, "chdir-work-cwd");

	/* mkdirat + EEXIST */
	CHECK(mkdirat(AT_FDCWD, "d1", 0755) == 0, "mkdirat-d1");
	say("[fs-test] mkdirat d1 ok\n");
	errno = 0;
	CHECK(mkdirat(AT_FDCWD, "d1", 0755) == -1 && errno == EEXIST, "mkdirat-d1-exists");

	/* openat + write + fstat (R/W so the same fd can be read back later) */
	fd = openat(AT_FDCWD, "d1/a.txt", O_CREAT | O_RDWR | O_TRUNC, 0644);
	CHECK(fd >= 0, "openat-create");
	n = write(fd, payload, (size_t)payload_len);
	CHECK(n == payload_len, "write-payload");
	say("[fs-test] openat+write d1/a.txt bytes=");
	num((long)payload_len);
	say("\n");

	CHECK(fstat(fd, &st) == 0, "fstat");
	say("[fs-test] fstat size=");
	num((long)st.st_size);
	say(" mode=0o");
	oct((unsigned long)(st.st_mode & 0177777));
	say("\n");
	CHECK(st.st_size == payload_len, "fstat-size");
	CHECK((st.st_mode & S_IFMT) == S_IFREG, "fstat-mode-regular");
	CHECK((st.st_mode & 0777) == 0644, "fstat-mode-0644");

	/* lseek: SEEK_END, SEEK_SET, SEEK_CUR (musl uses SYS__llseek here) */
	CHECK(lseek(fd, 0, SEEK_END) == payload_len, "lseek-end");
	CHECK(lseek(fd, 7, SEEK_SET) == 7, "lseek-set");
	CHECK(lseek(fd, 8, SEEK_CUR) == 15, "lseek-cur");
	say("[fs-test] lseek end=");
	num((long)payload_len);
	say(" set=7 cur=15\n");

	CHECK(lseek(fd, 0, SEEK_SET) == 0, "lseek-rewind");
	memset(cwd, 0, sizeof cwd);
	n = read(fd, cwd, sizeof cwd);
	CHECK(n == payload_len, "read-back");
	CHECK(memcmp(cwd, payload, (size_t)payload_len) == 0, "read-back-content");
	say("[fs-test] read back=");
	num((long)n);
	say("\n");
	CHECK(close(fd) == 0, "close-a");

	/* newfstatat (musl: statx -> ENOSYS -> SYS_newfstatat) */
	CHECK(fstatat(AT_FDCWD, "d1/a.txt", &st, 0) == 0, "fstatat");
	say("[fs-test] newfstatat size=");
	num((long)st.st_size);
	say(" is_reg=");
	num((st.st_mode & S_IFMT) == S_IFREG ? 1 : 0);
	say("\n");
	CHECK(st.st_size == payload_len, "fstatat-size");

	/* renameat + old path disappears */
	CHECK(renameat(AT_FDCWD, "d1/a.txt", AT_FDCWD, "d1/b.txt") == 0, "renameat");
	say("[fs-test] renameat d1/a.txt -> d1/b.txt ok\n");
	errno = 0;
	CHECK(fstatat(AT_FDCWD, "d1/a.txt", &st, 0) == -1 && errno == ENOENT, "renameat-old-gone");

	/* getdents64: must see the renamed file, with d_type=DT_REG */
	dirfd = openat(AT_FDCWD, "d1", O_RDONLY | O_DIRECTORY);
	CHECK(dirfd >= 0, "openat-dir");
	scan_dir(dirfd);
	CHECK(close(dirfd) == 0, "close-dir");
	CHECK(saw_b && b_type == DT_REG, "getdents-b");
	say("[fs-test] getdents64 sees b.txt type=8 entries=");
	num(dir_entries);
	say("\n");

	/* faccessat (raw SYS_faccessat: see raw_faccessat() above) */
	CHECK(raw_faccessat(AT_FDCWD, "d1/b.txt", R_OK) == 0, "faccessat-r-ok");
	errno = 0;
	CHECK(raw_faccessat(AT_FDCWD, "d1/missing", F_OK) == -1 && errno == ENOENT, "faccessat-missing");
	say("[fs-test] faccessat b.txt R_OK ok, missing=ENOENT\n");

	/* symlinkat + readlinkat + AT_SYMLINK_NOFOLLOW stat */
	CHECK(symlinkat("b.txt", AT_FDCWD, "d1/link") == 0, "symlinkat");
	n = readlinkat(AT_FDCWD, "d1/link", cwd, sizeof cwd);
	CHECK(n == 5 && memcmp(cwd, "b.txt", 5) == 0, "readlinkat");
	say("[fs-test] readlinkat d1/link -> b.txt\n");
	CHECK(fstatat(AT_FDCWD, "d1/link", &st, AT_SYMLINK_NOFOLLOW) == 0, "fstatat-nofollow");
	CHECK((st.st_mode & S_IFMT) == S_IFLNK, "fstatat-nofollow-symlink");

	/* fsync + ftruncate (64-bit length split in two syscall args) */
	fd = openat(AT_FDCWD, "d1/b.txt", O_RDWR);
	CHECK(fd >= 0, "openat-rw");
	CHECK(fsync(fd) == 0, "fsync");
	CHECK(ftruncate(fd, 4) == 0, "ftruncate");
	CHECK(fstat(fd, &st) == 0, "fstat-truncated");
	CHECK(st.st_size == 4, "ftruncate-size");
	say("[fs-test] fsync + ftruncate ok size=");
	num((long)st.st_size);
	say("\n");
	CHECK(close(fd) == 0, "close-rw");

	/* chdir relative + getcwd reflects it */
	CHECK(chdir("d1") == 0, "chdir-d1");
	CHECK(getcwd(cwd, sizeof cwd) != 0, "getcwd-d1");
	say("[fs-test] chdir d1 ok cwd=");
	say(cwd);
	say("\n");
	CHECK(chdir("..") == 0, "chdir-back");

	/* sandbox: ".." is clamped at the guest root and never escapes it */
	CHECK(chdir("/") == 0, "chdir-root");
	CHECK(chdir("..") == 0, "chdir-dotdot-root");
	CHECK(getcwd(cwd, sizeof cwd) != 0, "getcwd-root");
	CHECK(strcmp(cwd, "/") == 0, "chdir-dotdot-stays-root");
	errno = 0;
	CHECK(openat(AT_FDCWD, "../etc/passwd", O_RDONLY) == -1 && errno == ENOENT, "escape-relative");
	errno = 0;
	CHECK(openat(AT_FDCWD, "/etc/passwd", O_RDONLY) == -1 && errno == ENOENT, "escape-absolute");
	say("[fs-test] sandbox /.. stays at root, ../etc/passwd=ENOENT\n");

	/* unlinkat + AT_REMOVEDIR */
	CHECK(chdir(work) == 0, "chdir-back-work");
	CHECK(unlinkat(AT_FDCWD, "d1/link", 0) == 0, "unlinkat-link");
	CHECK(unlinkat(AT_FDCWD, "d1/b.txt", 0) == 0, "unlinkat-file");
	CHECK(unlinkat(AT_FDCWD, "d1", AT_REMOVEDIR) == 0, "rmdir-d1");
	errno = 0;
	CHECK(fstatat(AT_FDCWD, "d1", &st, 0) == -1 && errno == ENOENT, "rmdir-d1-gone");
	say("[fs-test] unlinkat+rmdir d1 ok\n");

	if (created_work) {
		if (unlinkat(AT_FDCWD, work, AT_REMOVEDIR) != 0 && errno != ENOTEMPTY)
			fail("rmdir-work");
	}

	say("PASS: wasm-linux fs\n");
	return 0;
}