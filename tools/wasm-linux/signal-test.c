/*
 * wasm32-linux guest for synchronous signal delivery acceptance.
 *
 * The host really calls the installed wasm handler through
 * __indirect_function_table with (sig, siginfo_t*, ucontext_t*).  This guest
 * exercises:
 *   1. sigaction(SIGUSR1, SA_SIGINFO) returning 0;
 *   2. raise(SIGUSR1) (musl wasm32 issues tkill(130)) returning 0;
 *   3. the handler running exactly once and incrementing a counter;
 *   4. siginfo/ucontext contents observed inside the handler;
 *   5. an unsupported flag being rejected with -EINVAL/errno EINVAL;
 *   6. a signal with no handler (SIGUSR2) taking the default action, which
 *      terminates the guest with WIFSIGNALED status in a separate run.
 *
 * musl's wasm32 restore.o imports `linux.copy_siginfo`, which the host does
 * not serve.  Supplying local restorer definitions keeps the import list to
 * linux.syscall/linux.get_thread_area (same approach as the git/busybox
 * compatibility objects).  They are never invoked: synchronous host
 * delivery calls the application handler directly.
 *
 * Every line printed on success is asserted verbatim by check-signal.mjs.
 */
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

/* musl wasm32 headers do not declare these raw syscall numbers. */
extern long syscall(long nr, ...);
#define LX_NR_kill 129
#define LX_NR_tkill 130
#define LX_NR_tgkill 131
#define LX_NR_rt_sigaction 134
#define LX_NR_rt_sigprocmask 135

/* From signal-shim.c: explicit install channel + local restorers. */
int install_handler_explicit(int sig, void (*fn)(int, siginfo_t *, void *), unsigned flags);

static volatile int handler_hits;
static volatile int handler_sig;
static volatile int handler_si_signo;
static volatile int handler_si_code;
static volatile unsigned handler_uc_mask;

static void wr(const char *s)
{
	ssize_t ignored = write(1, s, strlen(s));
	(void)ignored;
}

static void putnum(int n)
{
	char digits[16];
	int len = 0;
	unsigned int v;
	if (n < 0) { wr("-"); v = (unsigned int)(-(long)n); }
	else v = (unsigned int)n;
	if (v == 0) { wr("0"); return; }
	while (v && len < 16) { digits[len++] = (char)('0' + v % 10); v /= 10; }
	while (len > 0) {
		char one[2] = { digits[--len], 0 };
		wr(one);
	}
}

/*
 * SA_SIGINFO handler: the host passes a real 128-byte siginfo and a
 * 168-byte ucontext in guest linear memory, then calls this function.
 */
static void usr1_handler(int sig, siginfo_t *si, void *uc)
{
	handler_hits++;
	handler_sig = sig;
	handler_si_signo = si->si_signo;
	handler_si_code = si->si_code;
	handler_uc_mask = ((unsigned int *)uc)[10]; /* uc_sigmask @ offset 40 */
}

/* mode 1: negative case -- unsupported rt_sigaction flag must be rejected. */
static int bad_flag_case(void)
{
	/* The raw syscall takes musl's 24-byte k_sigaction, not the 140-byte
	 * userspace struct sigaction: handler@0 / flags@4 / mask@8. */
	uint32_t ksa[6] = { 0, 0x00000400 /* SA_UNSUPPORTED */, 0, 0, 0, 0 };
	long rc;
	/* musl's syscall() wrapper turns -EINVAL into errno=EINVAL, rc=-1. */
	rc = syscall(LX_NR_rt_sigaction, SIGUSR2, ksa, 0, 8);
	wr("[signal-test] bad flag rc=");
	putnum((int)rc);
	wr(" errno=");
	putnum(errno);
	wr("\n");
	return rc == -1 && errno == EINVAL ? 0 : 2;
}

/* mode 2: default action -- SIGUSR2 has no handler, so the host terminates. */
static int no_handler_case(void)
{
	wr("[signal-test] before unhandled SIGUSR2\n");
	(void)syscall(LX_NR_kill, 1, SIGUSR2);
	/* If the host returned instead of terminating, report it honestly. */
	wr("[signal-test] FAIL: unhandled signal did not terminate\n");
	return 2;
}

int main(int argc, char **argv)
{
	struct sigaction sa;
	long rc;
	int mode = 0;

	if (argc > 1) {
		if (!strcmp(argv[1], "--bad-flag")) mode = 1;
		else if (!strcmp(argv[1], "--no-handler")) mode = 2;
	}
	if (mode == 1) return bad_flag_case();
	if (mode == 2) return no_handler_case();

	/* Install via the explicit channel: wasm32 handler table index 1 collides
	 * with the raw SIG_IGN encoding, so pass the kind separately. */
	rc = install_handler_explicit(SIGUSR1, usr1_handler, SA_SIGINFO);
	wr("[signal-test] sigaction rc=");
	putnum((int)rc);
	wr("\n");
	if (rc != 0) return 2;

	rc = raise(SIGUSR1);
	wr("[signal-test] raise rc=");
	putnum((int)rc);
	wr("\n");
	if (rc != 0) return 2;

	wr("[signal-test] handler hits=");
	putnum(handler_hits);
	wr(" sig=");
	putnum(handler_sig);
	wr(" si_signo=");
	putnum(handler_si_signo);
	wr(" si_code=");
	putnum(handler_si_code);
	wr("\n");

	/* A second raise must increment exactly one more time. */
	if (syscall(LX_NR_tgkill, 1, 1, SIGUSR1) != 0) return 2;
	wr("[signal-test] second delivery hits=");
	putnum(handler_hits);
	wr("\n");
	if (handler_hits != 2 || handler_sig != SIGUSR1 ||
		handler_si_signo != SIGUSR1 || handler_si_code != SI_USER) return 2;

	wr("PASS: wasm-linux signal delivery\n");
	return 0;
}
