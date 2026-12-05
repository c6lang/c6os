/* /tmp/preempt/host.mjs -- minimal Node host for the preemption harness.
 *
 * Implements both runtime import surfaces:
 *   - the ten env.__x64_host_* M3 services (default build), and
 *   - linux.syscall + env.__x64_host_signal_* (X64_LINUX_ABI signal engine).
 *
 * Exports helpers so the test cases can drive the preemption scheduler:
 *   createHost(path, opts) -> { inst, mem, exports, calls, ticks, ... }
 * The host is deliberately small and synchronous: the wasm runs to completion
 * (or throws on exit), exactly like the real page adapter, so a preemption
 * point is the only place a signal can be noticed.
 */
import { readFileSync } from 'node:fs';

export const E = {
    EPERM: 1, ENOENT: 2, EFAULT: 14, EINVAL: 22, ENOSYS: 38, EAGAIN: 11,
    EINTR: 4, ENOMEM: 12, EEXIST: 17, EBADF: 9, EACCES: 13, ENOTTY: 25,
    ESPIPE: 29, EPIPE: 32, ERANGE: 34, ENOTSUP: 95, EHOSTUNREACH: 113,
};
export const ENOSYS = -E.ENOSYS;

function i32(v) { return Number(BigInt.asIntN(32, BigInt(v))); }
function i64(v) { return Number(BigInt.asIntN(64, BigInt(v))); }

/* A trap-safe way to stop the guest: the host throws, and every wasm frame
 * unwinds. The real adapter does the same from __x64_host_exit. */
export class GuestExit extends Error {
    constructor(code) { super(`guest exit ${code}`); this.code = code; }
}

export async function createHost(path, opts = {}) {
    const bytes = readFileSync(path);
    const module = new WebAssembly.Module(bytes);
    const imports = WebAssembly.Module.imports(module);
    const wantsLinux = imports.some((i) => i.module === 'linux' && i.name === 'syscall');

    const state = {
        stdout: [],
        stderr: [],
        exit: null,
        /* rt_sigaction table: handler / flags / restorer / mask per signal. */
        act: new Map(),
        blocked: 0n,
        pending: 0n,
        /* JS-side itimer: setitimer(ITIMER_REAL) drives SIGALRM "pending". */
        timerDeadline: null,
        timerInterval: null,
        now: () => Number(process.hrtime.bigint() / 1000n) / 1000, /* ms */
        dispatches: 0,
        kernelCalls: new Map(),
        verbose: !!opts.verbose,
    };
    // Real host time, in ms. It is what clock_gettime(2) answers, what
    // setitimer compares against, and what the switch trace timestamps, so a
    // timer that fires "inside" a spinning guest is a real host deadline that
    // the next preemption point observes.
    state.now = () => Number(process.hrtime.bigint() / 1000n) / 1000;

    const memRef = {};
    const mem = () => memRef.mem;
    function bytesAt(ptr, len) {
        const m = mem();
        return new Uint8Array(m.buffer, ptr, len);
    }
    function writeGuest(ptr, src) {
        bytesAt(ptr, src.length).set(src);
    }
    function cstrAt(ptr, max = 4096) {
        const m = new Uint8Array(mem().buffer);
        let e = ptr;
        while (e < m.length && m[e] !== 0 && e - ptr < max) e++;
        return new TextDecoder().decode(m.subarray(ptr, e));
    }
    function readU64(ptr) { return new DataView(mem().buffer).getBigUint64(ptr, true); }
    function readU32(ptr) { return new DataView(mem().buffer).getUint32(ptr, true); }
    function writeU64(ptr, v) { new DataView(mem().buffer).setBigUint64(ptr, BigInt.asUintN(64, BigInt(v)), true); }
    function writeU32(ptr, v) { new DataView(mem().buffer).setUint32(ptr, Number(BigInt.asUintN(32, BigInt(v))), true); }

    function signalBit(sig) { return 1n << BigInt(sig - 1); }

    function pendingNow() {
        if (state.timerDeadline !== null && state.now() >= state.timerDeadline) {
            state.pending |= signalBit(14); /* SIGALRM */
            if (state.timerInterval !== null) {
                state.timerDeadline = state.now() + state.timerInterval;
            } else {
                state.timerDeadline = null;
            }
        }
        return state.pending & ~state.blocked;
    }

    function takeSignal() {
        const m = pendingNow();
        if (m === 0n) return 0n;
        let sig = 1;
        while (sig <= 64 && (m & signalBit(sig)) === 0n) sig++;
        state.pending &= ~signalBit(sig);
        return BigInt(sig);
    }

    const env = {
        __x64_host_fd_write(fd, ptr, len) {
            const b = Buffer.from(bytesAt(ptr >>> 0, len >>> 0));
            if (fd === 1) state.stdout.push(b); else state.stderr.push(b);
            return len;
        },
        __x64_host_fd_read(fd, ptr, len) {
            const b = opts.stdin ?? new Uint8Array(0);
            const n = Math.min(b.length, len >>> 0);
            writeGuest(ptr >>> 0, b.subarray(0, n));
            opts.stdin = b.subarray(n);
            return n;
        },
        __x64_host_fd_close() { return 0; },
        __x64_host_clock_gettime(clk, secP, nsecP) {
            const ms = state.now();
            writeU64(secP >>> 0, Math.floor(ms / 1000));
            writeU64(nsecP >>> 0, Math.floor((ms % 1000) * 1e6));
            return 0;
        },
        __x64_host_getpid() { return 1; },
        __x64_host_exit(code) { throw new GuestExit(code & 0xff); },
        __x64_host_argc() { return (opts.argv ?? []).length; },
        __x64_host_envc() { return 0; },
        __x64_host_arg(i, dst, cap) {
            const s = new TextEncoder().encode((opts.argv ?? [])[Number(i)] ?? '');
            if (cap === 0) return s.length;
            if (cap < s.length) return -2;
            writeGuest(dst >>> 0, s);
            return s.length;
        },
        __x64_host_env() { return -1; },
        __x64_host_signal_pending() { return BigInt(pendingNow()); },
        __x64_host_signal_take() { return takeSignal(); },
        __x64_host_signal_info(sig, kind) {
            const a = state.act.get(Number(sig));
            if (!a) return 0n;
            return BigInt.asUintN(64, BigInt([a.handler, a.flags, a.restorer, a.mask][Number(kind)] ?? 0));
        },
        __x64_host_signal_blocked() { return BigInt.asUintN(64, state.blocked); },
        /* The real page adapter's fork bridge; unused by these fixtures. */
        __x64_host_fork() { return -1; },
        __x64_host_wait4() { return -10; },
    };

    function kernel(nr, a) {
        state.kernelCalls.set(nr, (state.kernelCalls.get(nr) || 0) + 1);
        const n = i64(nr);
        switch (n) {
        case 0: { /* read */
            const dst = a[0] >>> 0, len = a[1] >>> 0;
            const b = opts.stdin ?? new Uint8Array(0);
            const k = Math.min(b.length, len);
            writeGuest(dst, b.subarray(0, k));
            opts.stdin = b.subarray(k);
            if (k === 0) return BigInt(-E.EAGAIN);
            return BigInt(k);
        }
        case 1: { /* write(fd, buf, count): buf is a linear offset */
            const fd = i64(a[0]);
            const p = a[1] >>> 0;
            const len = i64(a[2]);
            if (fd < 0) return BigInt(-E.EBADF);
            const b = Buffer.from(bytesAt(p, len));
            (fd === 2 ? state.stderr : state.stdout).push(b);
            return BigInt(b.length);
        }
        case 3: return 0n; /* close */
        case 12: return 0n; /* brk: keep the fixed window */
        case 13: { /* rt_sigaction(sig, act, oldact, setsize) */
            const sig = i64(a[0]);
            const actP = a[1] >>> 0, oldP = a[2] >>> 0;
            const old = state.act.get(sig) || { handler: 0, flags: 0, restorer: 0, mask: 0 };
            if (oldP) {
                writeU64(oldP, old.handler); writeU64(oldP + 8, old.flags);
                writeU64(oldP + 16, old.restorer); writeU64(oldP + 24, old.mask);
            }
            if (actP) {
                const handler = i64(readU64(actP));
                const flags = i64(readU64(actP + 8));
                let restorer = i64(readU64(actP + 16));
                /* musl's sigaction layout when SA_RESTORER: restorer is at +16
                 * and the mask at +24; without it, mask is at +16. The flat
                 * runtime does not need a restorer (it uses the host-entry
                 * return), so fixtures pass flags without SA_RESTORER. */
                const mask = i64(readU64(actP + 24));
                state.act.set(sig, { handler, flags, restorer, mask });
            }
            return 0n;
        }
        case 14: { /* rt_sigprocmask */
            const how = i64(a[0]);
            const setP = a[1] >>> 0, oldP = a[2] >>> 0;
            if (oldP) writeU64(oldP, state.blocked);
            if (setP) {
                const w = BigInt.asUintN(64, readU64(setP));
                if (how === 0) state.blocked |= w;
                else if (how === 1) state.blocked &= ~w;
                else state.blocked = w;
            }
            return 0n;
        }
        case 15: { /* rt_sigreturn: the runtime handles it before the host */
            return 0n;
        }
        case 35: case 230: { /* nanosleep / clock_nanosleep: sleep for real */
            const reqP = a[0] >>> 0;
            const until = state.now() + Number(readU64(reqP)) * 1000
                + Number(readU64(reqP + 8)) / 1e6;
            while (state.now() < until) { /* spin: the host is synchronous */ }
            return 0n;
        }
        case 36: /* getitimer */
        case 37: /* alarm */
        case 38: { /* setitimer */
            const which = n === 38 ? i64(a[0]) : 0;
            const newP = n === 38 ? a[1] >>> 0 : 0;
            const oldP = n === 38 ? a[2] >>> 0 : 0;
            if (n === 38 && oldP) {
                writeU64(oldP, 0); writeU64(oldP + 8, 0); writeU64(oldP + 16, 0); writeU64(oldP + 24, 0);
            }
            if (n === 37) {
                const secs = Math.max(0, i64(a[0]));
                state.timerDeadline = secs ? state.now() + secs * 1000 : null;
                state.timerInterval = null;
                return 0n;
            }
            if (which === 0) { /* ITIMER_REAL only */
                const ivSec = Number(readU64(newP)), ivUs = Number(readU64(newP + 8));
                const vSec = Number(readU64(newP + 16)), vUs = Number(readU64(newP + 24));
                const iv = ivSec * 1000 + ivUs / 1000;
                const v = vSec * 1000 + vUs / 1000;
                state.timerInterval = iv > 0 ? iv : null;
                state.timerDeadline = v > 0 ? state.now() + v : null;
            }
            return 0n;
        }
        case 39: return 1n; /* getpid */
        case 60: case 231: throw new GuestExit(i64(a[0]) & 0xff);
        case 62: { /* kill(pid, sig): to ourselves */
            if (i64(a[1]) === 0) return 0n;
            state.pending |= signalBit(i64(a[1]));
            return 0n;
        }
        case 228: { /* clock_gettime */
            const ms = state.now();
            writeU64(a[1] >>> 0, Math.floor(ms / 1000));
            writeU64((a[1] >>> 0) + 8, Math.floor((ms % 1000) * 1e6));
            return 0n;
        }
        case 102: case 104: case 106: case 107: case 108: case 110: case 111:
            return 0n;
        default:
            state.unknown = (state.unknown || []).concat(n);
            return BigInt(-E.ENOSYS);
        }
    }

    /* Optional preemption accounting: the wasm calls back into the host from
     * the quantum-expiry slow path (the wall refinement), so a test can see
     * exactly when a switch was due. */
    env.__x64_host_now_us = () => BigInt(Math.round(state.now() * 1000));

    const importObject = { env };
    if (wantsLinux) {
        importObject.linux = {
            syscall: (nr, a0, a1, a2, a3, a4, a5) =>
                kernel(nr, [a0, a1, a2, a3, a4, a5].map((v) => Number(BigInt.asUintN(32, BigInt(v))))),
        };
    }

    const instance = await WebAssembly.instantiate(module, importObject);
    memRef.mem = instance.exports.memory;
    state.inst = instance;
    state.exports = instance.exports;
    state.imports = imports;
    state.wantsLinux = wantsLinux;
    state.kernel = kernel;
    state.memRef = memRef;
    return state;
}

export function outText(state) {
    return Buffer.concat(state.stdout).toString('latin1');
}
export function errText(state) {
    return Buffer.concat(state.stderr).toString('latin1');
}
