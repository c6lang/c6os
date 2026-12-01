/*
 * wasm32-linux guest acceptance for the real in-memory PTY / termios core.
 *
 * Everything is driven through ordinary musl calls (openpty from pty-shim.c,
 * ioctl/isatty/read/write/close) and the guest only imports linux.*.  The
 * host must provide the bytes, the termios state and the errno values: any
 * "fake success" ioctl or precomputed answer makes one of these checks fail.
 *
 * Every line printed on success is asserted verbatim by check-pty.mjs.
 */
#include <errno.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

/* Linux asm-generic: measured against build/wasm-linux/sysroot/include. */
typedef char assert_termios_60[sizeof(struct termios) == 60 ? 1 : -1];
#define LX_FIONREAD 0x541b

int openpty(int *, int *, char *, const struct termios *, const struct winsize *);

static void wr(const char *s)
{
	ssize_t ignored = write(1, s, strlen(s));
	(void)ignored;
}

static void fail(const char *tag)
{
	wr("[pty-test] FAIL: ");
	wr(tag);
	wr("\n");
}

static int eq(const char *buf, const char *want, ssize_t n)
{
	return n == (ssize_t)strlen(want) && memcmp(buf, want, (size_t)n) == 0;
}

int main(void)
{
	int master = -1, slave = -1;
	struct termios t, back;
	struct winsize ws, ws2;
	char buf[16];
	char name[16] = "stale";
	int pipefd[2] = { -1, -1 };
	int avail = -1;

	if (openpty(&master, &slave, name, NULL, NULL) != 0) {
		fail("openpty"); return 2;
	}
	if (!isatty(slave) || !isatty(master)) { fail("isatty"); return 2; }
	wr("[pty-test] openpty+isatty ok\n");

	memset(&t, 0, sizeof t);
	if (ioctl(slave, TCGETS, &t) != 0 || t.c_lflag == 0) {
		fail("TCGETS"); return 2;
	}
	memset(&ws, 0, sizeof ws);
	if (ioctl(slave, TIOCGWINSZ, &ws) != 0 || ws.ws_row == 0 || ws.ws_col == 0) {
		fail("TIOCGWINSZ default"); return 2;
	}
	ws.ws_row = 40;
	ws.ws_col = 100;
	if (ioctl(slave, TIOCSWINSZ, &ws) != 0) { fail("TIOCSWINSZ"); return 2; }
	memset(&ws2, 0, sizeof ws2);
	if (ioctl(master, TIOCGWINSZ, &ws2) != 0 ||
		ws2.ws_row != 40 || ws2.ws_col != 100) {
		fail("winsize master view"); return 2;
	}
	if (ioctl(slave, TIOCGWINSZ, &ws2) != 0 ||
		ws2.ws_row != 40 || ws2.ws_col != 100) {
		fail("winsize slave view"); return 2;
	}
	wr("[pty-test] winsize get/set ok\n");

	/* Raw mode: the exact 60 bytes written with TCSETS must come back. */
	t.c_iflag = 0;
	t.c_oflag = 0;
	t.c_lflag &= ~(ICANON | ECHO);
	t.c_cc[VMIN] = 1;
	t.c_cc[VTIME] = 0;
	if (ioctl(slave, TCSETS, &t) != 0) { fail("TCSETS"); return 2; }
	memset(&back, 0, sizeof back);
	if (ioctl(master, TCGETS, &back) != 0 ||
		memcmp(&t, &back, sizeof t) != 0 ||
		(back.c_lflag & (ICANON | ECHO)) != 0) {
		fail("termios retained"); return 2;
	}
	wr("[pty-test] termios retained ok\n");

	if (write(master, "m2s", 3) != 3 ||
		read(slave, buf, sizeof buf) != 3 || !eq(buf, "m2s", 3)) {
		fail("master->slave"); return 2;
	}
	wr("[pty-test] forward transfer ok\n");

	if (write(slave, "s2m", 3) != 3 ||
		read(master, buf, sizeof buf) != 3 || !eq(buf, "s2m", 3)) {
		fail("slave->master"); return 2;
	}
	wr("[pty-test] reverse transfer ok\n");

	/* ECHO is a real termios flag: on -> bytes come back to the master. */
	t.c_lflag |= ECHO;
	if (ioctl(slave, TCSETS, &t) != 0) { fail("TCSETS ECHO"); return 2; }
	if (write(master, "echo", 4) != 4 ||
		read(master, buf, sizeof buf) != 4 || !eq(buf, "echo", 4) ||
		read(slave, buf, sizeof buf) != 4 || !eq(buf, "echo", 4)) {
		fail("echo bytes"); return 2;
	}
	wr("[pty-test] echo ok\n");

	t.c_lflag &= ~ECHO;
	if (ioctl(slave, TCSETS, &t) != 0) { fail("TCSETS no ECHO"); return 2; }
	if (write(master, "quiet", 5) != 5 ||
		read(slave, buf, sizeof buf) != 5 || !eq(buf, "quiet", 5) ||
		ioctl(master, LX_FIONREAD, &avail) != 0 || avail != 0) {
		fail("echo off"); return 2;
	}
	wr("[pty-test] echo off ok\n");

	if (close(slave) != 0 || read(master, buf, sizeof buf) != 0) {
		fail("master EOF"); return 2;
	}
	errno = 0;
	if (write(master, "x", 1) != -1 || errno != EPIPE) {
		fail("master EPIPE"); return 2;
	}
	if (close(master) != 0) { fail("close master"); return 2; }
	wr("[pty-test] EOF+EPIPE ok\n");

	/* Honesty: these ioctls are not TTY operations on a pipe fd. */
	if (pipe(pipefd) != 0 || isatty(pipefd[0])) { fail("pipe setup"); return 2; }
	memset(&t, 0, sizeof t);
	errno = 0;
	if (ioctl(pipefd[0], TCGETS, &t) != -1 || errno != ENOTTY) {
		fail("TCGETS pipe ENOTTY"); return 2;
	}
	errno = 0;
	if (ioctl(pipefd[1], TCSETS, &t) != -1 || errno != ENOTTY) {
		fail("TCSETS pipe ENOTTY"); return 2;
	}
	errno = 0;
	if (ioctl(pipefd[0], TIOCGWINSZ, &ws) != -1 || errno != ENOTTY) {
		fail("TIOCGWINSZ pipe ENOTTY"); return 2;
	}
	if (close(pipefd[0]) != 0 || close(pipefd[1]) != 0) {
		fail("close pipe"); return 2;
	}
	wr("[pty-test] non-tty ENOTTY ok\n");

	wr("PASS: wasm-linux PTY termios\n");
	return 0;
}
