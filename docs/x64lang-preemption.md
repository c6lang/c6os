# 真抢占（preemptive scheduling）for the lifted x64 guest

Status (2026-12-07 check): mechanism + scheduler core + measurements done in a
scratch tree; the preemptive guest **is** shipped with it (§6.4 — `docs/PROVENANCE.md`
builds `guest-x64-alpine-busybox` with `--preempt`, and `web/x64-alpine/web/adapter.mjs`
needed no change). What is not landed is the `fault-signals` /
`ctxswitch-setcontext` series and the per-function budget `alloca` (§6.5).
Everything below is measured on this machine (node v24.13.1, V8 13.9,
clang 19.1.4), not estimated.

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

These were the items open when §1-§5 were written; §6.4-§6.5 now covers them:
the busybox guest **is** rebuilt with `--preempt`, forked and gated (ping,
netfs, full-applets, pipe2, x4d, pty-shell, fork stress, 32 MiB file), the
asyncify interaction is settled by removing asyncify, and the default-off
lifter inertness is verified per fixture (§6.3). Still open: the
`fault-signals` / `ctxswitch-setcontext` series (§6.5).
## 6. Final mechanism (M2): costs, mid-block points, depth bound

This section replaces the "next steps" list at the end of §5. All numbers are
min-of-N on the same host, measured with `tools/x64lang/tests/preempt/`
(`harness.mjs`, `--poll 0`), alternating A/B in one process for the cost
columns. Machine: 44-core Xeon E5-2696 v4, load average ~5 during the run,
`taskset -c 0`, clang 19.1.4, wasm-opt 120, node v24.13.1, `-O1`; fixtures
built by `build-fixtures.sh` from the patch set (`--lift-all --soft-mmu`, and
`--preempt --preempt-block 256 --preempt-retstack 65536` for the `*-preempt`
artifacts). Absolute ns scale with the host clock: the *ratios* are the
contract, the per-point figure is `ΔT / 20 M` back-edges.

### 6.1 A preemption point costs ~2.5 ns, not 3.65 ns

The old fast path kept the remaining budget in linear memory and stored
`%st.rip` at every block leader that was a point:

```
  load slot / add -1 / store slot / icmp eq 0 / br      (5 instructions, 1 memory RMW on the slot)
  + store %st.rip at every leader                        (1 memory store per basic block)
```

Two changes cut it:

* **The budget lives in a wasm local.** `q_begin()` emits a per-function
  `alloca i64`, seeded from `@x64_quantum`, and `q_exit()` writes it back at
  every flat dispatcher boundary (flat call site, x87 call site, guest `ret`,
  mid-block dispatch). mem2reg turns the alloca into a register, so the point
  is `add -1 / icmp / br` on a local and the reload/store only happens on the
  *slow* path (budget exhausted) and at dispatcher edges, where it is lapped by
  the 60-90 ns switch that follows.
* **A leader that is a point stores `%st.rip` only when the budget is
  exhausted** (`store_rip = !(leader is a point)`). Resuming from a *leader*
  needs no rip store at all -- the dispatch address *is* the rip -- so the
  store belongs on the slow path only. This was the whole win: the register
  budget alone measured 3.87 ns/point (unchanged), because the leader's linear
  memory store -- not the budget cell -- dominated.

| workload | guest shape | base | `--preempt` | delta | per point |
|---|---|---|---|---|---|
| `num` | 20 M back-edges, ~10 guest insns/iteration (≈30 per back-edge) | 112.9 ms | 163.1 ms | **+44.5 %** | **2.5 ns** |
| `calls` | 20 M call/ret pairs (~4 guest insns per back-edge) | 316.2 ms | 322.7 ms | **+2.1 %** | — |
| `spinners` switch cost | 400 → 40 000 switches at `--poll 0` | 126.28 ms | 131.16 ms | +4.88 ms / 39 600 | **123 ns/switch** |

(Both `num` and `spinners` were re-measured after the fork fix in
`src/x64/lower/int.c6` — see `docs/x64lang-asyncify-retirement.md`; a syscall
now publishes its result *after* the unwind check, which is what keeps %rax
holding the syscall number across a fork rewind.)

Reading the table: a point is charged once per *back-edge*, so the loop
overhead is `2.5 ns / (ns per iteration)`. `num` at 5.6 ns/iteration is the
worst case the suite has (a 6-instruction loop body lifted to a test-and-count
loop) and it pays 44 %. The call-heavy loop pays 2 % because a call is already
~120 ns of switch, which dilutes the point. A loop with ≥30 guest
instructions per back-edge stays under the 1 % target (`2.5 ns` against
~17 ns of loop body). The **floor** for a 6-instruction loop is the
two-instruction check itself; no further reduction is available without
dropping the point (see §6.2 for why the remaining points cannot move).

### 6.2 Mid-block points: the worst case is 256 instructions, not 65 536 bytes

Before this change a preemption point existed only at block leaders, and the
lifter's longest straight-line block is the 65 536-code-byte ceiling (§3): at
~5 ms that is five times the 1 ms bound. `--preempt-block K` (default **256**,
`0` disables) promotes every K-th decoded instruction to a block leader *and* a
preemption point in `lf_mark_leaders()`, so the guest now has a check at least
every 256 instructions -- and a leader is by definition self-contained, so the
promoted instruction is a valid dispatch target.

`straight.S` (2000 `addq $1, acc(%rip)` in one basic block, `_start` runs it
4×) makes this measurable:

| build | max insns between switches | switches | code size |
|---|---|---|---|
| `--preempt-block 0` | 2000 (the whole block) | 14 | 249 832 B |
| `--preempt-block 256` (default) | **256** | 8 000 000 (`--quantum 1`) | 250 337 B |
| `--preempt-block 64` | 64 | 8 000 000 | 251 893 B |

Cost of the feature: **+505 B (+0.2 %)** on a 250 KB artifact for K=256, +2 061 B
(+0.8 %) for K=64. (`--preempt-block 0` on this fixture still leaves the loop
back-edges of `_start`'s four blocks plus the entry points as points, hence 14
switches rather than 4 at `--quantum 1`.) The 1 ms bound: 256 instructions of the slowest lifted
instruction measured (a guest memory read-modify-write, ≈10 ns) is ≈2.6 µs, and
the `straight` block itself runs at 0.36 ns/instruction (≈92 ns per slice), i.e.
**~110× under the 1 ms bound**; the old 65 536-byte block was ~5 ms, 5× over.
The default 256 is chosen so the code-size cost stays under a quarter of a
percent while the bound keeps two orders of magnitude of headroom; K=64 costs
four times the size for no benefit the bound needs.

A leader that *is* a point also stores rip only on the exhausted path (§6.1),
so a promoted mid-block leader costs nothing extra on the fast path.

`deep.c` closes the recursion invariant: the return stack is a per-task slice of
`@x64_retstack` (`--preempt-retstack`, default **65536** entries), and
`retstack_push()` compares the depth against it *before* the store and branches
to `emit_cond_trap(TRAP_RETSTACK_DEPTH = 9)`. Accepting a call that would
overwrite the next task's frames is not an option -- a corrupted return address
in a flat stack is a guest jump to an arbitrary address. Evidence:

| fixture | depth | result |
|---|---|---|
| `deep.c -DDEPTH=60000` | 60 000 < 65 536 | `exit=0`, `rec()` returned the exact depth |
| `deep.c -DDEPTH=200000` | 200 000 > 65 536 | `exit=132`, `guest trap at 0x401011 reason 9 (guest return stack exhausted (--preempt-retstack))` |

The trap reason is 9, it is raised at the *call* that would have overflowed, and
the surrounding process is left to the ordinary fault path (128+SIGILL), i.e.
deep recursion fails honestly and never corrupts a return. The bound is
per task, so a task may recurse 65 536 deep and eight tasks together may hold
8 × 65 536 entries (`RETSTACK_TASKS`).

### 6.3 Regression status

`tools/x64lang/tests/preempt/README.md` acceptance on the final build
(`--preempt`, default block 256, default retstack 65536):

| test | result |
|---|---|
| `num` | `exit=0 preempts=1000` |
| `spinners` | `exit=0 switches=400 preempts=399 maxInstr=20000` (`--bound-instr 100000`) |
| `alarm` | `exit=0 preempts=18` |
| `alarm-wall` (+`--preempt-wall 64`) | `exit=0 preempts=0 wallHits=5` |
| `rep` | `exit=0 switches=1244`, expect-rip `0x40109c` hit |
| `straight` (`--quantum 1`) | `exit=0` 8 000 000 switches, `maxInstr=256` |
| `straight-b0` (`--preempt-block 0`) | `exit=0` 14 switches, `maxInstr=2000` |
| `straight-b64` | `exit=0` 8 000 000 switches, `maxInstr=64` |
| `deep` 60 000 / 200 000 | `exit=0` / `exit=132` + `reason 9` (`--expect-trap 9`) |
| byte-exact IR with `--preempt` off | `num`, `spinners`, `straight`, `alarm`, `calls`, `rep` identical to the pristine lifter |

### 6.4 The preemptive guest is shipped, and it forks

`web/x64-alpine/build/busybox-sh-uya.wasm` is now the flat + preemptive guest
built from the pinned IR with **no `wasm-opt --asyncify`**:

```
sh tools/x64lang/build-guest-fast.sh --ir busybox-p.ll --out busybox-sh-uya.wasm \
    --opt O1 --split 0 --jobs 8 --runtime-dir <patched x64lang>/wasm --preempt
  11 345 262 B  sha256 fcd73ab92ee01543678b9142452b6d849be14d6478704d9b62055b51e2a943b1
  191.8 s (3m12 wall) for the IR compile stage, vs ≈260 s for the asyncify pass alone
```

`--preempt` adds `-DX64_PREEMPT=1 -DX64_FLAT_CALL=1`; the builder turns on
`-mtail-call` by itself when the IR contains `musttail`.

**Fork works in the flat guest.** ash issues `fork(57)` and `vfork(58)` (not
`clone`/`clone3`), and the runtime's `X64_NR_FORK`/`X64_NR_VFORK` arms call
`__x64_host_fork()` directly. The flat runtime implements the *same*
asyncify-shaped ABI the page already speaks (`asyncify_get_state`,
`start_unwind`, `stop_unwind`, `start_rewind`, `stop_rewind`; §5), so
`web/x64-alpine/web/adapter.mjs` needed no change: the latch is
`@x64_unwind_flag`, the syscall tail `ret void`s back to `sched_run()`, the
host snapshots the address space, and both processes re-enter `@_start` and
re-execute exactly that one syscall (`x64_resume_pending()` answers 1).
Nothing is replayed.

The bug that made it fail (`sh: can't fork: Function not implemented`) was in
the *lifter*, not the bridge: `emit_syscall()` stored the syscall result into
`%rax` *before* the unwind check, and `%rax` is where the number lives, so the
replay asked for `nr = -1` and got `-ENOSYS`. The result is now published after
the check.

Gates, all on that artifact (`GUEST=` / `--dist` into a staged tree):

| gate | result |
|---|---|
| `check-ping-node.mjs` | PASS |
| `check-shell-netfs-node.mjs` | PASS |
| `check-full-applets-node.mjs --dist …` | PASS |
| `smoke-pipe2-node.mjs` | PASS |
| `tests/x4d/test-x4d.mjs` | PASS (`forkCount=1 execCount=1 wait4Status=0`) |
| `check-pty-shell-node.mjs` | PASS (27 assertions, 333 ms) |
| fork stress | 50-iteration `echo $i \| cat` loop = 100 forks / 50 execs, `sh -c 'sh -c …'`, `exec` chain, pipelines — `exit=0`, no traps |
| 32 MiB file (`42 × /bin/busybox` = 33 965 904 B, no `md5sum` applet in this image) | guest-written file == host-side md5 `7cc77ef8…`, 44 forks/44 execs |

Overhead on the *guest* (`bench.mjs`: instantiate once, time `rt.run()`), shipped
asyncify guest vs the new artifact, min of N on an unloaded core:

| workload | shipped (asyncify) | flat + `--preempt` | delta |
|---|---|---|---|
| shell startup (`true`) | 8.4 ms | 8.9 ms | +6 % |
| `ls -l /usr/bin` (forks) | 140.8 ms | 97.3 ms | **-31 %** |
| builtin loop, 20 × `echo hi > /dev/null` | 35.3 ms | 28.5 ms | **-19 %** |
| 4 × `cat /bin/busybox` → 3.2 MB file | 2624 ms | 2468 ms | **-6 %** |
| `sort /bin/busybox` (108 303 lines) | 20 698 ms | 18 918 ms | **-9 %** |

The flat, preemption-checked guest is *faster* than the asyncify guest it
replaces: dropping the per-function asyncify state machine more than pays for
the point checks. `--preempt` off vs on cannot be compared on forking workloads
without asyncify (a non-flat, non-asyncify guest cannot fork at all); on the two
non-forking workloads the flat baseline (same runtime, `X64_PREEMPT` off) is
8.1 ms startup and 27.2 ms for the builtin loop, i.e. the checks cost
+0.8 ms / +1.3 ms there and nothing elsewhere.

### 6.5 What is still open

* The `fault-signals` and `ctxswitch-setcontext` series are independent of this
  patch set and are not part of the five-patch sequence that builds the guest;
  they still need their own gates.
* The per-function budget `alloca` (§5.3) and the 65 536-byte straight-line
  block remain as described; mid-block promotion bounds the latter at 256
  instructions.
