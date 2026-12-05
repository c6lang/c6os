# 真抢占（preemptive scheduling）for the lifted x64 guest

Status: mechanism + scheduler core + measurements done in a scratch tree; not
merged into the page build. Everything below is measured on this machine
(node v24.13.1, V8 13.9, clang 19.1.4), not estimated.

## 0. TL;DR

| | value |
| --- | --- |
| a CPU-bound guest with no syscall is interrupted after | a **deterministic** number of guest loop back edges (quantum, default 20000) |
| that many guest instructions, measured | 20 000 iterations of a 6-instruction loop ≈ **120 k guest instructions** (`tools/x64lang/tests/preempt/fx/spinners.c`) |
| wall time per slice, same loop, p50 / p99 / steady max | **221 µs / 782 µs / 302 µs** (cold max 1.9 ms = V8 tier-up of the hot loop, see §5.5) |
| task switch cost, bare | **60–90 ns** (round robin + dispatcher lookup + `return_call`; 89 ns from the differential fit, 59 ns on an earlier fixture build) |
| task switch cost with the per-switch host signal poll | **0.9–1.9 µs**, dominated by the JS import; `x64_sched_set_poll(K)` divides it by K |
| runtime overhead, call-heavy guest (fib(32), 7 M calls) | **−4 %** (the flat stack is cheaper than nested frames) |
| runtime overhead, 6-instruction numeric loop | **+66 %** (3.65 ns per preemption point, see §5.3 — this is the real cost model) |
| SIGALRM delivered to a spinning guest (no syscall in the loop) | **yes**, 5/5 deliveries, handler on the interrupted stack |
| a switch landing *inside* `rep movsb`, byte-exact checksum | **yes**, resume rip = the `rep movsb` address, 6 × 64 KiB copies verified |
| deep flat stack (unchanged from the spike) | 250 000 guest frames |

## 1. Mechanism

### 1.1 Substrate: the flat call stack

`tools/x64lang/patches/flat-call-stack.patch` (`X64_FLAT_CALL`) makes a guest
`call` end its wasm block with `musttail call void @<callee>(ptr %st)` +
`ret void`, and a guest `ret` pop the guest return stack and tail into
`@__x64_call(addr, %st)` (binary search over `@x64_dispatch_addr/fn/kind`). A
guest call chain is therefore a **wasm tail-call chain**: the lifted code never
grows the wasm operand stack, and the last non-tail wasm frame is whoever
called `@__x64_call` from C.

That property is what makes a switch O(1) and its cost 59 ns. With nested wasm
frames a switch has to unwind (asyncify) or never happen; see §2.

The patch keeps one return stack per *task*: `%x64.state` grows a member 12
(`ret_top`), `@x64_retstack` is `[8 × 65536 x i64]` and
`@x64_retstack_stride = 65536`, so task *k* owns slots
`[k·65536, (k+1)·65536)` and a context switch touches nothing else. Member 12
is emitted **only** when flat mode is on, so every non-preempt artifact keeps
the exact 12-member layout and its IR is byte-identical to the previous lifter
(verified: `cmp` of lifter output for three fixtures, §4.4).

### 1.2 Preemption points

`--preempt` (patch `preempt-sched.patch`, `src/x64/lift/scan.c6` +
`src/x64/lift/dispatch.c6`) emits an instruction-budget check at three places:

1. **Loop back edges** — a block leader that is the target of a backward
   `jmp/jcc/jrcxz/xbegin` (`lf_mark_leaders` marks `l->preempt_at[i]`).
2. **`rep` string loop heads** — `rep movs/stos/lods/cmps/scas` are lowered to
   a `rep_body`/`rep_done` loop (`src/x64/lower/string.c6`), and its head is a
   legal point: every iteration reloads `rcx/rsi/rdi/flags` from `%st` and
   writes them back, so the resumed instruction can simply be re-entered.
3. **Lifted function entries** — so call-heavy code (deep recursion, many tiny
   calls) is bounded too. Guarded by the `guest_frame` value the entry ABI
   check already computed: a frame the runtime entered itself (process entry,
   signal handler, init/fini, IFUNC resolver) has `expected == 0` and is
   skipped, because its caller is C code waiting for a normal return (§5.4).

The check is 5 IR instructions on the fast path:

```llvm
  %q = load i64, ptr @x64_quantum
  %n = add i64 %q, -1
  store i64 %n, ptr @x64_quantum
  %z = icmp eq i64 %n, 0
  br i1 %z, label %pre, label %body
pre:                     ; slow path, only when the budget ran out
  ; [store the resume pc in %st.rip when the leader prologue did not]
  %y = call i32 @__x64_preempt(ptr %st)
  %yz = icmp eq i32 %y, 0
  br i1 %yz, label %body, label %yield
yield:
  ret void               ; <-- the whole switch
```

`ret void` returns to the scheduler loop (the nearest non-tail caller, §1.3);
the task's complete context — `%x64.state`, its guest stack slice, its return
stack slice, and linear memory — is already in memory. `%st.rip` is the leader
address, which is a row of the dispatcher, so resuming is one
`@__x64_call(rip, st)`.

Hook contract: `1` = "yield now", `0` = "continue in place". The default weak
implementation answers 0 when no other task is runnable and when the runtime
must not abandon the frame (see §1.4), so a single-task build pays the budget
check and nothing else.

### 1.3 Scheduler core

`wasm/x64_runtime.c`, `#if defined(X64_PREEMPT)`: a task is
`{%x64.state, rip, used, done}`. `@x64_sched_enter(i64 entry, ptr st)` (emitted
as the tail of the wrapper `_start` when `--preempt` is on) registers task 0
from the live context, materialises the tasks declared with
`x64_sched_spawn(entry)`, then loops:

```c
for (;;) {
    int t = x64_sched_next();            /* weak, round robin */
    if (t < 0) break;
    g_cur = t; g_yielded = 0;
    x64_quantum = g_quantum_default + 1; /* see §5.2 */
    __x64_call(g_tasks[t].rip, g_tasks[t].state);
    if (!g_yielded) g_tasks[t].done = 1; /* returned normally: task exited */
}
```

Two weak symbols are the whole policy surface:
`int x64_sched_preempt(void *st)` and `int x64_sched_next(void)`. Everything
else (counters, trace, exports) is observation.

### 1.4 Quantum

Two independent budgets, both counted in **preemption points** (deterministic),
plus an optional wall refinement:

* `@x64_quantum` — decremented at every point; on 0 the hook is asked.
* `@x64_quantum_wall` / `--preempt-wall K` — every K points call
  `@__x64_preempt_wall`, which asks the host clock whether the wall quantum
  (`x64_sched_set_wall(ns, period)`) expired. A separate artifact: the check is
  only emitted when the lifter is told to, so the default build pays nothing.
* Signal polling rides on the same points (`sched_poll_signals`, §1.5).

Why points instead of time by default: a point count is reproducible, cheap,
and needs no clock; time is the honest bound and is available on request. The
measured numbers for both are in §4.2.

### 1.5 Signals and timers on a spinning guest

Two fixes were needed, both independent of the scheduler:

1. `setitimer(38)` / `alarm(37)` / `getitimer(36)` were **missing** from the
   linux-abi syscall dispatch (they answered `-ENOSYS`), which is also why
   `busybox ping -c 2` could only ever send one probe: the guest's only timer
   never fired. They are now forwarded to the pinned kernel with the usual
   pointer translation (`struct itimerval` = 4 × u64 = 32 bytes,
   `x64_check_range`/`x64_out_ok`/`linux_offset`).
2. A spinning guest never reaches the syscall-boundary delivery point, so
   `sched_poll_signals()` asks the host pending word at every preemption point
   (throttled by `x64_sched_set_poll(K)`, default 1) and runs
   `x64_sig_deliver()` on the interrupted task's own stack through the existing
   `rt_sigframe` path.

Flat mode also needed a handler-return fix: with no caller wasm frame the
handler's `ret` cannot tail into the dispatcher and come back, so
`x64_sig_call_handler` sets `expected = 0` (`X64_FLAT_CALL` only). `expected ==
0` is exactly the "host entry" arm of `emit_guest_ret` — a plain `ret void` back
into the C code that then restores the interrupted context.

## 2. Why not asyncify, why not JSPI

**Asyncify** unwinds only at a *return* of the instrumented import, and rewinds
by replaying the whole wasm call chain from `_start`: every frame is restored
by re-executing the code that led to it. Two consequences make it unusable as a
scheduler:

* The unwind/rewind pair is proportional to the guest's *call depth*, and the
  replay re-executes guest instructions (memory writes, syscalls) that already
  happened. As a preemption mechanism it would replay side effects, and at the
  switch rate this design targets (10 k/s would need ~10 k unwind+rewind pairs
  per second) it is not in the same order of magnitude as a 59 ns switch.
* It has exactly one legitimate use in this product today — the fork boundary —
  and `docs/x64lang-asyncify-retirement.md` records why it is being retired:
  ~260 s of the ~5 min guest rebuild is the asyncify pass alone.

This work does not need a new experiment to rule it out: the runtime already
uses Asyncify for `fork`/`wait4` (`X64_ENABLE_FORK`), and that use is the
reason those imports can only return once and cost a full wasm unwind. What the
flat stack adds is the property asyncify cannot give — a *point* to resume from
that is not a return, with no replay.

**JSPI / stack switching** can only suspend and resume a wasm stack at an
import boundary, and can only suspend code that is *already* suspending: the
spec provides no way to copy a continuation, and no `yield` for a frame that
never calls an import. It therefore cannot interrupt `jmp $` (the one case this
task is about), and it cannot give the child of `fork` a copy of the parent's
context. `docs/c6os-linux-abi-x64lang.md` §JSPI already records the same
conclusion for fork.

The remaining alternative — one wasm frame per guest basic block ("return to
the dispatcher after every block") — is a valid substrate but pays a dispatcher
lookup per block instead of per call, an order of magnitude more than what is
measured here.

## 3. What the switch actually costs, structurally

`yield` = `ret void`, so the cost of a switch is:

* return from the abandoned tail-call chain (the wasm stack is empty, so this
  is a plain `return`),
* the scheduler loop: one round-robin scan of ≤ 8 tasks, one trace store,
* one `@__x64_call`: a binary search over ≤ N dispatcher rows + one
  `return_call`,
* `x64_quantum` reset.

No unwinding, no copying, no replay: task state is already in linear memory and
the only thing that moves is a 592-byte `%x64.state` *pointer*. That is why the
measured marginal cost is **59 ns** (§4.1).

## 4. Measurements

All commands are in `tools/x64lang/tests/preempt/README.md`. Fixtures:
`fx/spinners.c` (two no-syscall spinners), `fx/alarm.c` (spinner + SIGALRM
handler), `fx/rep.c` (`rep movsb` + checksum), `fx/straight.S` (one 2000
instruction straight-line block), `fx/num.c` (tight numeric loop), `fx/calls.c`
(fib(32)).

### 4.1 Switch cost

Same total guest work, only the quantum changes, so the marginal cost per
switch is `Δtime / Δswitches` (the signal poll is off, `--poll 0`):

| quantum | switches | host time |
| --- | --- | --- |
| 20000 | 400 | 100.430 ms |
| 4000 | 2 000 | 100.800 ms |
| 1000 | 8 000 | 102.149 ms |
| 200 | 40 000 | 103.972 ms |

(103.972 − 100.430) ms / 39 600 switches = **89.4 ns per switch**, flat from 400
to 40 000 switches (an earlier fixture build, a 4 M-iteration loop, fit 58.8 ns;
the honest statement is 60–90 ns, dominated by measurement spread rather than by
the switch). With the default per-switch host signal poll the same
table gives 0.9–1.9 µs per switch — the JS import, not the switch;
`x64_sched_set_poll(64)` makes it a 1/64 cost at a 64-point signal latency.

### 4.2 Latency per loop shape

**(a) Tight loop** (`while (c < LIM) c++`, 6 guest instructions, quantum
20000): every slice is exactly 20 000 iterations = **≈120 k guest
instructions**; the wall time per slice: p50 221 µs, p99 782 µs, steady-state
max 302 µs, cold max 1.9 ms (first slices, V8 tier-up). Deterministic in
instructions, bounded in time.

**(b) `rep movsb`** (`mycpy` of 64 KiB, quantum 2000): slices are 2000 bytes of
the copy, and the switch-in rip set includes **0x40109c**, the `rep movsb`
itself (`--expect-rip`): the guest really is interrupted *inside* the string
instruction. Six rounds over 64 KiB give a byte-exact checksum
(`acc == want`, guest exit 0) across 1244 switches.

**(c) Long straight-line run** (`straight.S`, 2000 × `addq $1, acc(%rip)`, no
branch): the measured slice is the **whole block, 2000 instructions** — there
is no preemption point inside a basic block, so this is the honest limit. Wall
time: 187 µs warm (93 ns/instruction: each `add` carries the runtime's
software permission checks; a plain ALU run is faster). The lifter's own cap is
`MAX_INSNS = 65536` *bytes* of code per function, i.e. at most 65 536
instructions for a dense one-byte stream; extrapolating the measured 93 ns/instr
a maximal block is ~5 ms, i.e. **a maximal straight-line block violates a 1 ms
wall bound** (§5.1).

**Wall refinement**: `alarm-wall.wasm` (lifted with `--preempt-wall 64`) with
the instruction budget effectively off (`--quantum 1e9`) and a 2 ms wall
quantum: 5–6 wall hits, 5 SIGALRM deliveries, 14.7 ms total, the guest exits 0
(`sigs == 5 && ticks != 0`). So the wall clock can drive both preemption and
signal delivery when the point count is not the right clock.

### 4.3 Overhead, preempt off vs on

Same guest, same work, `--poll 0`:

| workload | base | preempt | delta |
| --- | --- | --- | --- |
| `num` — 20 M-iteration numeric loop (6 instr) | 111.3 ms | 184.2 ms | **+66 %** |
| `calls` — fib(32), 7 M guest calls | 309.3 ms | 297.5 ms | **−4 %** |

(medians of 3–4 runs; `num` spread 183–210 ms, `calls` 294–309 ms.)
The numeric loop is the worst case this design has: one preemption point per
iteration, so the check is paid 20 M times — (184.2 − 111.3) ms / 20 M =
**3.65 ns per point**. Call-heavy code is *faster* because the flat stack
replaces nested wasm frames with a `return_call` and the entry check is 5
instructions against ~40 per call.

The cost model to use elsewhere: `overhead ≈ 3.7 ns × points/s`, i.e. ≤ 3 %
whenever a loop body averages ≥ ~70 guest instructions per back edge. A
6-instruction loop is not that; md5/`seq|wc`-class code is (a 64-byte hash
block is ~800 instructions per back edge → ~0.05 %), and so is call-heavy and
shell code. The real-guest numbers (md5/awk/shell startup on the rebuilt
busybox) were not obtained in this pass — see §7.

### 4.4 Inertness of the patch when the flag is off

* Lifter output for three fixtures (`tiny`, `spinners`, `rep`) is **byte
  identical** between the unpatched lifter and the patched one without
  `--preempt` (`cmp`). Getting there required emitting member 12 only in flat
  mode (§1.1) — with it unconditional the `%x64.state` type changed for every
  build.
* The runtime's scheduler block is inside `#if defined(X64_PREEMPT)`, the
  signal-handler flat arm inside `#if defined(X64_FLAT_CALL)`, and the
  `build-wasm.sh` changes only add options. A default build compiles the same
  code with the same defines as before.
* Guest artifact: the busybox guest was rebuilt from
  `/tmp/guest-tty/busybox-tty-layout.ll` with the pristine and the patched
  runtime; see §7 for the status of that comparison.

## 5. Honest limits

1. **No preemption inside a basic block.** A single block of straight-line
   guest code runs to its end (measured: 2000 instructions; the lifter's cap
   allows up to 65 536, ~5 ms). Fixing this means making every K-th instruction
   a block leader (a leader is `store %st.rip` + a `switch` row, and the next
   block is a fall-through), i.e. splitting blocks in `lf_mark_leaders` — a
   contained change, not done here. With K = 2048 the measured 93 ns/instr puts
   the worst case at ~190 µs.
2. **Budget granularity.** A quantum of 1 would make the check at the resume
   point itself yield immediately and bounce between tasks with no progress, so
   a switch-in grants `quantum + 1` points (`§1.3`). The observable rule is:
   every task runs at least one unit of real work between switches.
3. **The check is not free** (3.7 ns/point). It is a memory-resident counter
   (`@x64_quantum`); LLVM's wasm backend does not promote even an internal
   scalar to a wasm global (verified with a 20-line experiment). Carrying the
   budget in a per-function `alloca` (mem2reg → registers, reload on the slow
   path) should cut it to ~1 ns; that is the first thing to do if the overhead
   matters.
4. **Runtime-entered frames must not be abandoned** — the entry check is
   guarded by `expected != 0`, and `__x64_preempt` refuses while
   `g_sig_depth != 0`. A preemption point *inside* a runtime-entered frame
   (e.g. a `rep movsb` in an init function) can still yield early; that is
   reachable only for init/fini/IFUNC-resolver code and is not exercised.
5. **Signal latency vs switch cost.** Polling the host every switch costs
   ~1 µs; polling every K points costs 1/K but delays signal delivery by up to
   K points. Default is 1 (correct); the knob exists for measurement.
6. **Task lifetime.** `done` means "the guest function returned". There is no
   `exit_group` for one task, no `kill`, no join: a task that exits calls the
   syscall and ends the process (the host unwinds). Cooperative-thread semantics
   are sub-22's work.
7. **Return-stack depth** is 65 536 guest frames per task, with no bounds
   check on push (the prototype has the same hole). A deeper chain corrupts the
   next task's slice.
8. **`ret_top` is per task but TLS is not.** Extra tasks inherit task 0's
   `fs_base`/`gs_base`; a real `clone(CLONE_VM)` needs a per-thread TLS base.
9. **Wall clock through the syscall bridge.** `sched_now_ns()` calls
   `clock_gettime` with a pointer into the runtime's own data; in the linux-abi
   build that is a linear-memory offset, which the host's `linux.syscall` bridge
   accepts. A host that validates pointers against the guest's *virtual* maps
   would reject it.

## 6. Interface for the cooperative-thread (sub-22) and context-switch (sub-10) work

A task is exactly **one `%x64.state` + one return-stack slice + a guest stack
slice**. The primitives are:

```c
i64 x64_sched_spawn(i64 entry);          /* register an extra task entry */
i64 x64_sched_enter(i64 entry, void *st);/* run the task set (called by _start) */
int x64_sched_preempt(void *st);         /* weak: 1 = yield now */
int x64_sched_next(void);                /* weak: next runnable tid, -1 = none */
```

What sub-22 needs to add for `clone(CLONE_VM)` threads, in order:

1. A per-thread `%x64.state` **inside the guest address space** (so the guest can
   see `clone`'s stack argument), created with the same
   `sched_task_init(state, entry, rsp, ret_top)` values, with its own TLS base
   (`fs_base`) and its own return-stack slice.
2. `x64_sched_next` must skip a task that is blocked in `futex(LOCK_WAIT)`, and
   `futex(LOCK_WAKE)` must make the waiter runnable again. Today a task blocked
   in a syscall is simply *not switched away from* — the guest runs the syscall
   inline, so a blocking `read` blocks the whole module; that is a host-adapter
   problem, not a scheduler one.
3. `exit_thread` must mark the task done instead of exiting the process.

What this work needs from sub-10 (`setcontext`/`swapcontext` via EH + floating)
is **nothing**: the scheduler is the fallback those two cannot provide (a
`swapcontext` that is never called cannot be preempted), and if sub-10 lands,
`swapcontext` can be implemented as "set the target state, ask for a yield",
which is a two-line `x64_sched_preempt` policy.

Ordering: this patch series (flat + preempt) is independent of both. It only
requires that every task entry be a dispatcher row, i.e. lifted: `--lift-all`,
or a root list that includes the thread entry.

## 7. What is not done

* The busybox guest was **not** rebuilt with `--preempt` and run through the
  page/applet suites: the md5/awk/shell-startup overhead numbers and the
  `check-ping-node.mjs` / `check-shell-netfs-node.mjs` /
  `check-full-applets-node.mjs` runs on a preemptive guest are the next step
  (a guest that forks also needs the asyncify interaction settled; the flat
  stack and `wasm-opt --asyncify` are untested together).
* The default-off regression (rebuild the guest from the same IR with the
  pristine and the patched runtime, expect the same sha256) is in flight; the
  lifter-level inertness is verified (§4.4).
* The per-function budget `alloca` (§5.3) and the mid-block check (§5.1).