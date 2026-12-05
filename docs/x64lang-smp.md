# x64lang SMP, milestone 1: guest threads on N emulated vCPUs

Status: **M1 delivered**.  A lifted x86-64 guest can create real tasks
(`clone(2)`/`clone3(2)` with `CLONE_VM|CLONE_THREAD|CLONE_SIGHAND`), the runtime
schedules them round-robin over N emulated vCPUs inside **one** host thread,
`futex(2)` implements the pthread primitives, `gettid`/`set_tid_address`/
`sched_yield`/`sched_get/setaffinity`/`tgkill`/`tkill` are real, and the guest
can see N through the affinity syscalls (`sysconf(_SC_NPROCESSORS_ONLN)`,
`nproc`).

Everything here is opt-in with `-DX64_SMP=1` on the wasm32 runtime
(`wasm/x64_runtime.c`): the default build, the native reference and the
shipped page guest compile the same file and stay byte-identical (section 9).

* runtime patch: `tools/x64lang/patches/smp-threads.patch`
* tests: `tools/x64lang/tests/smp/` (`run.sh`, `host.mjs`, `t_*.c`)
* build switch: `tools/x64lang/build-guest-fast.sh --smp`

---

## 1. The vCPU model

The guest sees N CPUs. They are **emulated**: there is one wasm instance, one
guest address space and one host thread, and `N` is a scheduling parameter
(default 4, `--ncpu` on the test host, `(ncpu << 8) | flags` from
`env.__x64_host_smp`).  A task is `(tid, tgid, %x64.state, spill buffer, run
queue slot, vCPU id, signal mask/pending, robust-list head, clear-tid word)`.

Why emulated instead of one wasm instance per vCPU: a wasm module owns its
linear memory and its globals.  Two instances cannot share the guest address
space, so a second instance would be a second *process*, not a thread — exactly
what `CLONE_VM` must not be.  Real parallelism therefore needs shared memory
and `memory.atomic` guest accesses (Track B, section 8), not just a second
instance.  What N buys today, at zero host cost, is everything a guest can
*observe*: the affinity masks, `sysconf`, `nproc`, `/proc/cpuinfo`, `getcpu`,
and a scheduling order that is a function of N.

Task placement: the boot task is on vCPU 0; a new task lands on
`(creates + 1) % N`; `sched_setaffinity` pins a task to the lowest vCPU its mask
allows (a per-task mask is kept, inherited by new tasks, clamped to the online
set, `-EINVAL` when it does not intersect it).  `sched_getaffinity` reports that
mask, so `sysconf(_SC_NPROCESSORS_ONLN)` and `nproc` report N — verified in
`t_sched` (`ncpu=4` with `--ncpu 4`, and `ncpu=1` with `--ncpu 1`).

`/proc/cpuinfo` is written by the procfs worker, not here.  The fields it needs
from this model are `processor` per online vCPU run `0..N-1` and one block per
vCPU; the count must come from the same N the affinity path uses (the kernel
row it reads, not a second constant), or `nproc` and `/proc/cpuinfo` disagree.
No change is needed in `abi/wasm-linux/*` for M1: the affinity answers come from
the runtime, and `/proc/<pid>/status`'s `Cpus_allowed` is optional.

## 2. Scheduling

* **Run queues**: one FIFO ring per vCPU (`X64_SMP_RQ_MAX` entries).  The task
  table is `X64_SMP_MAX_TASKS` slots; a slot of a task that exited is reaped at
  the next scheduler entry, so a program can create threads for ever (a
  100-create/join loop is one of the tests).
* **Round robin**: `x64_sched_pick` scans vCPUs starting after the last one that
  ran, and takes the head of its queue.  Rotating the *vCPU* first is what keeps
  a task that never blocks from starving a task on another vCPU.
* **Timeslice**: `X64_SMP_SLICE_NS` (10 ms, overridable).  A task that switches
  out before its slice ends is pushed back on the **head** of its queue, so a
  wake-up or a short yield does not cost a full round trip; past the slice it
  goes to the tail.
* **Switch points** (all of them voluntary except the last):
  `clone`/`clone3`, `sched_yield`, every `futex` wait that actually blocks, a
  `read` on a pipe/pty that has no data, `nanosleep`/`clock_nanosleep`,
  `wait4` on a process child, and `exit`/`exit_group`.
* **Idle**: when no task is runnable, the host sleeps until the earliest
  deadline (`x64_sched_idle_ns` returns it; `0` means "nothing to wait for", a
  real deadlock, which the host reports instead of spinning).  Measured: a
  400 ms `nanosleep` with nothing else runnable costs the host ~2-4 ms of CPU
  (`t_idle`), i.e. it sleeps, it does not poll.

### The switch primitive: Asyncify

A switch is `asyncify_start_unwind(buf)` in the host import, which unwinds the
whole wasm chain back to the host, plus `asyncify_start_rewind(buf)` to resume
another task's chain.  `smp_switch()` is deliberately shaped so that the two
passes are the two halves of the switch:

```c
static i64 smp_switch(i64 reason, i64 ret)
{
    if (g_smp_cur < 0) return ret;
    t = &g_smp_tasks[g_smp_cur];
    if (!g_smp_replay) {            /* unwind pass: save and park */
        memcpy(&g_smp_regs[g_smp_cur], (void *)t->st, sizeof(SmpRegs));
        t->ret = ret;
        ...enqueue...
        (void)__x64_host_switch(reason);   /* asyncify unwinds here */
    }
    g_smp_replay = 0;               /* rewind pass resumes *inside* */
    return g_smp_tasks[g_smp_cur].ret;
}
```

The import call is the **last statement** of the function on purpose: asyncify's
rewind replays the frame, re-invokes the import (the host calls
`asyncify_stop_rewind()` there) and continues right after it, so the code below
the call is the rewind continuation and it hands the parked syscall's saved
result back.  Each task owns a 1 MiB spill slot; the asyncify data header
`[cursor, end]` is rewritten before every unwind.

Why not the alternatives:

* `@__x64_call` (the runtime's jump-into-a-block-leader primitive) leaks one
  wasm frame per switch — measured before: 2659 switches, then V8's
  "Maximum call stack size exceeded" (`docs/x64lang-context-switch.md`).  A
  thread's switches are unbounded, so it cannot be the thread switch.
* the setcontext/wasm-EH work in `docs/x64lang-context-switch.md` belongs to the
  process-level context-switch track and needs lifter support; asyncify is
  already shipped for the fork guests and needs **no lifter change** for M1.

A clone is the one switch that produces *two* runnable contexts: the host copies
the parent's spill image into the child's slot, relocates the two header words,
and patches the child's register file (`rsp = child_stack`, `rax = 0`,
`fs_base = tls`).  There is no fresh-chain entry, so a task always resumes by
rewinding an image that exists.  The single `%x64.state` alloca is shared by all
tasks; the runtime keeps a `SmpRegs` copy per task and memcpys it in/out at
`smp_switch`/`x64_sched_prep`.

The order of switches is deterministic (run queues, not a race), which is why
`t_clone_basic` can assert the exact event string: `events=CPcpx` with
`--ncpu 4` (the child is the only runnable task on the other vCPU) and
`events=PpCcx` with `--ncpu 1` (the child queues behind its creator).  That
difference *is* the vCPU count being real.

### Preemption budget, and the honest caveat

`-DX64_SMP_PREEMPT` adds one bounded check at the syscall boundary: after the
dispatch returns, a task that has used more than its slice is rotated out
(`smp_tick`).  It is off by default.  Reading the clock is a host import
(~130 ns), so with `-DX64_SMP_PREEMPT_STRIDE=16` the slice is only consulted
once every 16 syscalls and the check itself is one increment plus a mask: that
puts the cost under this benchmark's noise (<5%, ~20 ns/syscall), and the
preemption latency is the stride, which is nothing against a 10 ms slice.

**A pure userspace loop — no syscall, no yield — is never preempted.**  There is
no host-side timer that can interrupt wasm, and the only other place a check
could live is the lifted dispatcher (`@__x64_call` / the block leader), i.e. a
lifter change.  `t_preempt` measures both halves of that statement: with the
budget and a 0.2 ms slice, two tasks spinning in a `getpid` loop both move;
without it, the creator runs its whole 200 ms window and the worker counter
stays 0.  Code that busy-waits *without* a syscall (`while (!flag);`) still
hangs the group, exactly like a CPU-bound thread on a single-CPU kernel with
preemption disabled — except that here it is not a bug in the scheduler, it is
the absence of an interrupt source.

## 3. futex(2)

Implemented in the runtime (`smp_futex`), state in the task table:

| op | behaviour |
| --- | --- |
| `FUTEX_WAIT` | compares the word with `val` (`-EAGAIN` if it differs), parks the task until a wake, a timeout (`-ETIMEDOUT`) or a signal (`-EINTR`) |
| `FUTEX_WAIT_BITSET` | same, plus the `val3` bit mask; `FUTEX_CLOCK_REALTIME` makes the timeout absolute against the realtime clock instead of relative monotonic |
| `FUTEX_WAKE` | wakes up to `val` waiters on the address, runnable at the queue tail |
| `FUTEX_WAKE_BITSET` | same, only waiters whose mask intersects `val3` |
| `FUTEX_REQUEUE` | moves up to `val` waiters from `uaddr` to `uaddr2`, wakes up to `val2` |
| `FUTEX_CMP_REQUEUE` | same, but only if `*uaddr == val3` (`-EAGAIN` otherwise) |
| `FUTEX_PRIVATE_FLAG` | accepted; the address space is single, so it selects nothing |
| `FUTEX_CLOCK_REALTIME` | accepted with `WAIT_BITSET` |
| unknown op | `-ENOSYS` |

A wait records `(addr, bits, deadline)`; a wake scans the table, so no hash
bucket is needed at these sizes.  A blocked task is woken by: a wake on its
address, its deadline (the host sleeps exactly until then when nothing else is
runnable), or a thread-directed signal.  `t_mutex` is 2 tasks × 100 000
lock/unlock with an exact final count; `t_bench` adds a 2000-round wake→run
ping-pong.

## 4. Threads and processes

* `clone`/`clone3` with `CLONE_VM|CLONE_THREAD|CLONE_SIGHAND` creates a task:
  same address space, fds, cwd; own `%x64.state`, own guest stack
  (`child_stack`), own signal mask and pending set, FS base from the TLS
  argument (`CLONE_SETTLS`).  `-EINVAL` if the trio is not all present or
  `child_stack` is NULL, `-EAGAIN` when the table is full, `-ENOSYS` when the
  host has no asyncify.
* `CLONE_PARENT_SETTID` stores the tid in the **parent's** context before
  `clone` returns.  `CLONE_CHILD_SETTID` stores it in the **child's** context on
  the child's first schedule (Linux does that in the child's `schedule_tail`),
  so a parent that reads that word right after `clone` may still see 0 — this is
  asserted both ways in `t_clone_basic`.
* `CLONE_CHILD_CLEARTID`: at exit the runtime zeroes the word and
  `FUTEX_WAKE`s it, which is `pthread_join`.
* `exit(2)` (60) ends **one** task; `exit_group(2)` (231) ends the group.  Both
  abandon the wasm chain through the scheduler.  `t_exit` proves the group
  survives a thread's `exit`, `t_exit_group` proves the group dies (status 5)
  and that the main task never runs again.
* `gettid(186)` is the task's tid (the leader's equals the pid),
  `set_tid_address(218)` records the clear-tid word and returns the tid.
* `wait4(61)` sees **process** children only: a tid of the thread group is
  `-ECHILD` (`t_clone_basic`), and a `CLONE_THREAD` child never appears in the
  host's process table at all.

## 5. Signals

The signal engine (`docs/x64lang-signal-engine-design.md`) already owns
disposition, `rt_sigframe` building and `rt_sigreturn`.  M1 makes the *pending
set and mask per task*:

* `rt_sigprocmask` updates the calling task's mask (and still forwards to the
  host kernel, which owns dispositions);
* `tkill`/`tgkill` record the signal on the **named task** and wake it if it is
  blocked, so the handler runs on that task — `t_tgkill`'s handler records
  `gettid()` and the test asserts it equals the tid `tgkill` named;
* the delivery point is each task's own syscall boundary (`x64_sigcall` asks
  that task's pending set), so a signal aimed at a task is not delivered to the
  task that happens to be running;
* a **fatal** signal aimed at one thread follows the Linux group rule: the
  default action of a terminating signal kills the whole thread group.  That is
  `x64_sig_terminate` → `smp_exit(128+sig, group=1)`; `t_sigfatal` asserts exit
  143 for SIGTERM aimed at a worker;
* no `SIGCHLD` is generated for a thread exit — Linux does not either (only the
  death of the last thread, which is the process exit the host already sees).

## 6. Robust futex lists

`set_robust_list(273)` records `(head, 24)` per task and `get_robust_list(274)`
serves it back (`-ESRCH` for an unknown tid, `-EINVAL` for a bad length), and a
new task inherits its creator's head.  The list is **not walked** when an owner
dies, so a robust mutex whose owner died stays locked instead of being handed to
the next locker as `EOWNERDEAD`.  What pthreads loses: only
`pthread_mutexattr_setrobust` / `PTHREAD_MUTEX_ROBUST` recovery and
`pthread_mutex_consistent`; plain mutexes, condvars, rwlocks, semaphores,
`pthread_join`/`detach`/`once`/TLS and cancellation-by-flag do not need the walk.

## 7. Build and run

```sh
# runtime patch (signal-engine tree, e.g. /tmp/sig-verify/base/x64lang)
cd <tree> && patch -p1 < tools/x64lang/patches/smp-threads.patch

# a guest, one-shot (what tests/smp/run.sh does)
clang -O2 -static -no-pie -nostdlib -fno-builtin -fno-stack-protector \
      -Wl,-e,_start -Wl,--build-id=none t_x.c smp_clone.S -o t_x.elf
x64lang --lift-all t_x.elf -o t_x.ll --stats
clang --target=wasm32 -Oz -Wno-override-module -nostdlib -Wl,--no-entry \
      -Wl,--export=_start -Wl,--export-memory -Wl,--allow-undefined \
      -fno-builtin -DX64_LINUX_ABI=1 -DX64_ENABLE_FORK=1 -DX64_SMP=1 \
      t_x.ll <tree>/wasm/x64_runtime.c -o t_x.link.wasm
wasm-opt -O2 --asyncify \
      --pass-arg=asyncify-imports@env.__x64_host_switch \
      t_x.link.wasm -o t_x.wasm

# a real (busybox-scale) guest
sh tools/x64lang/build-guest-fast.sh --ir busybox.ll --out guest.wasm \
   --opt Oz --split auto --asyncify --smp --runtime-dir <tree>/wasm
```

Test suite: `X64LANG=<lifter> X64LANG_RT=<tree> sh tools/x64lang/tests/smp/run.sh`
(last line `PASS: smp (M1)`; the patched runtime is applied to a *copy* under
`$WORK/src`, the tree is never modified).

### Host contract

Four new imports, all `i64` (JS must return `BigInt`):

```c
i64 __x64_host_smp(void);          /* (ncpu << 8) | flags, bit0 = asyncify usable */
i64 __x64_host_switch(i64 why);    /* unwind the current task, or stop_rewind */
i64 __x64_host_now_ns(void);       /* monotonic nanoseconds */
i64 __x64_host_fd_ready(i64 fd, i64 events);  /* poll probe, 1 = ready */
```

Exports the host drives (`tests/smp/host.mjs` is the reference loop, ~40 lines):

```js
_start();
for (;;) {
  if (asyncify_get_state() === 1) { asyncify_stop_unwind(); x64_sched_post_unwind(); }
  const n = x64_sched_pick();            // -1 idle, -2 group done
  if (n === -2) break;
  if (n === -1) { sleep(x64_sched_idle_ns()); continue; }
  asyncify_start_rewind(x64_sched_prep(BigInt(n)));
  _start();
}
// x64_switch_buf()    spill slot of the task switching out
// x64_sched_exit_code()  the group's status
// x64_sched_stat(i)   switches/creates/wakes/idle_ns/ncpu/current tid
```

For the page adapter (`web/x64-alpine/web/adapter.mjs`): it must accept the four
imports above (and `env.__x64_host_fork/wait4/execve/argv/env` stay as they are),
embed this loop in `_runProcessInner`, and answer `__x64_host_switch` with
`asyncify_start_unwind(x64_switch_buf())` / `asyncify_stop_rewind()`.  Until it
does, an `X64_SMP` guest will be refused at instantiation — the default page
guest does not import them, so nothing changes for the shipped build.

## 8. Track B: what real parallelism needs

1. **Shared memory.** One wasm *module* instantiated N times with a shared
   `WebAssembly.Memory` (or threads) so N vCPUs see one address space; today the
   memory belongs to the single instance.  The guest's mmap allocator, brk and
   the software MMU page tables must then live in that shared memory.
2. **Atomics.** Guest loads/stores become `memory.atomic.*` (or the lift keeps
   plain accesses but the runtime's scheduler-critical words become atomic), and
   futex wait/wake become `memory.atomic.wait/notify` — the current `smp_futex`
   is a cooperative list and would be racy across real threads.
3. **Kernel-level locking and per-CPU state.** The kernel side (`abi/wasm-linux`)
   has per-process globals and no locks: fd table, signal row, mmap state,
   `/proc` views, and the runtime's own `g_sig_*`/`g_smp_*`/mmap tables all
   assume one executor.  Real SMP needs a spinlock per structure, per-CPU
   current-task pointers, and an atomic task table.
4. **The switch primitive.** Asyncify unwinds a *single* wasm stack; two host
   threads each running their own instance would each unwind their own stack,
   which is fine, but the *task* would then have to be pinned to an instance
   (it is, by vCPU), and the register-file swap would have to move the state in
   shared memory instead of one alloca.
5. **The ABI.** `sched_getaffinity` should then report the real CPU set, and
   `getcpu` the real vCPU, which the current model already does from N.

## 9. Numbers (this host: AMD64, node v24.13.1, clang 19.1.4, wasm-opt 120)

Guest-measured with `rdtsc` (the runtime's monotonic nanosecond counter),
`t_bench --ncpu 4`; host-measured by `host.mjs --stats`.  These are the numbers
of the *cooperative* model, i.e. what M1 costs before any Track B work.

| what | value |
| --- | --- |
| thread create + join (clone + exit + futex join) | 41.6 µs |
| futex wake→run→wake round trip (2 switches) | 6.7 µs |
| one task switch (`sched_yield`, 2 tasks) | 1.9 µs |
| 2-task shared counter throughput | 119-124 increments/µs |
| idle: 400 ms `nanosleep`, nothing runnable | 399.8 ms asleep, 1.9-2.9 ms process CPU |
| syscall-heavy loop (getpid + counter), no budget | 431-457 ns/iteration |
| the same loop with the budget over it (shares the CPU 50/50) | unchanged per CPU-ns; a per-syscall clock read would have cost +130 ns/syscall |
| preemption latency | the stride (16 syscalls) |
| guest `.wasm` for a test | 44 KB (t_mutex) … 52 KB (t_pipe) |

`t_preempt` is the measurement behind the caveat, as two intervals:

```
budget:    main=[4780913,346367861] worker=[4633358,349077393] overlap=1
no budget: main=[187657222,360176218] worker=[4662273,187371157] overlap=0
```

With the budget the two 400 000-iteration `getpid` loops interleave (both
intervals span the whole run); without it the second loop only starts after the
first has ended, because nothing forced a switch.

The switch cost is dominated by asyncify's unwind/rewind of the whole chain
(depth × frame copy), not by the 592-byte register swap; it is in the same range
as the `ctxfix` prototype's ~1.5 µs per context switch.

## 10. Limits

* no preemption of syscall-free userspace code (section 2), hence no fair
  scheduling of CPU-bound threads — the classic cooperative limitation;
* N is a *scheduling* parameter, not parallelism (section 1);
* one vCPU per task: `sched_setaffinity` is a placement, and a task never
  migrates mid-slice;
* the robust list is recorded but not walked (section 6);
* `wait4` cannot block on a process child from inside a task (the host's
  recursive child run owns that), so a guest that both forks and joins
  processes keeps the pre-M1 behaviour;
* `futex` requeue is O(tasks); fine at `X64_SMP_MAX_TASKS = 8`;
* the shared `%x64.state` means a task's register file is only correct while it
  is running: nothing else may enter the guest between a syscall boundary and
  the register save (the signal engine's `g_sig_depth` marks handler context and
  is not a switch point).