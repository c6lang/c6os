/* SPDX-License-Identifier: MIT */
/* t_sig_host.c -- the scripted native host for the -EINTR / SA_RESTART halves
 * of the signal-engine test.
 *
 * The native reference has no kernel and no asynchronous signal source, so it
 * cannot be interrupted in the middle of a blocking call. It *can* be asked a
 * question at a syscall boundary, which is exactly the contract the engine
 * uses: this host answers `pending()` / `take()` with SIGINT for the syscall the
 * engine is currently asking about (x64_sig_probe_nr). That is the same state
 * the page's adapter produces when it injects SIGINT for a child blocked in a
 * host read.
 *
 *   read(0)   fires on the entry probe (pending()): the call is refused with
 *             -EINTR unless the handler asked for SA_RESTART.
 *   pause()   fires on the exit take(): the host call itself reports -EINTR,
 *             which is the "interrupted in the middle" case.
 *
 * The strong definitions here override the runtime's weak native stand-ins;
 * everything that is real state (dispositions, the mask, kill-raised signals)
 * still goes through x64_sig_native_take/pending below.
 */
typedef long i64;

#define SYS_READ  0
#define SYS_PAUSE 34
#define SIGINT    2

/* The runtime's own stand-in table, used for everything this script does not
 * synthesise. */
extern i64 x64_sig_native_take(void);
extern i64 x64_sig_native_pending(void);
extern i64 x64_sig_action_query(i64 sig, i64 kind);
/* The syscall number the engine is currently asking about. */
extern i64 x64_sig_probe_nr;

static int g_armed;  /* a read entry armed a delivery */
static int g_paused; /* the pause exit already reported -EINTR */

i64 __x64_host_signal_pending(void)
{
    i64 real = x64_sig_native_pending();

    if (real != 0)
        return real;
    if (x64_sig_probe_nr == SYS_READ) {
        g_armed = 1;
        return 1;
    }
    return 0;
}

i64 __x64_host_signal_take(void)
{
    i64 real = x64_sig_native_take();

    if (real != 0)
        return real;
    if (g_armed) {
        g_armed = 0;
        return SIGINT;
    }
    if (x64_sig_probe_nr == SYS_PAUSE && !g_paused) {
        g_paused = 1;
        return SIGINT;
    }
    return 0;
}

i64 __x64_host_signal_info(i64 sig, i64 kind)
{
    return x64_sig_action_query(sig, kind);
}

i64 __x64_host_signal_blocked(void)
{
    return 0;
}