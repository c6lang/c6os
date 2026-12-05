# Guest faults become Linux signals (P0: a mistake must not kill the session)

STATUS: landed, verified in the page's own harness. Artifact and numbers in
§7/§8; the exact reproduction recipe is §7.2. The signal path (§2–§6) is only
half of the P0: the pid-1 deaths in §1 were *two* bugs, and the second one was
not in the fault path at all — it was how the lifter emits `longjmp` (§10).

## 1. What was broken

A guest mistake killed the whole page session. On the shipped guest
(`web/x64-alpine/build/busybox-sh-uya.wasm`, sha256 `3ac7e279…696fb`) every one
of these ended the shell, and the page froze with no prompt:

| command | guest terminal showed | status |
| --- | --- | --- |
| `cat < /nope` | `sh: can't open /nope: no such file` + `x64lang: bad guest address 0x0000000000000001 width 1` | session dead, 134 |
| `echo x > /nope/x` | `sh: can't create /nope/x: Read-only file system` + the same line | 134 |
| `exec 3</nope` | `sh: can't open /nope: no such file` + the same line | 134 |
| `cd /nope` | `sh: cd: can't cd to /nope: …` + the same line | 134 |
| `uname -a` | `x64lang: guest trap at 0x000000000101ea1c reason 1 (fell off the end of a lifted function)` | 132 |

Two different fatal paths, both `diag_exit()`:

* `__x64_bad_addr` / `__x64_prot_fault` — the address model found an access
  outside every window, printed a diagnostic and called `diag_exit(134)`
  (`wasm/x64_runtime.c`).
* `__x64_trap` — an unknown opcode, a divide error, a fall off the end of a
  lifted function; printed a diagnostic and called `diag_exit(132)`.

`diag_exit` ends the *process*. In this design pid 1 **is** the shell, so ending
it ends the session — and unlike a real Linux shell there is no parent to reap
it, print a status and keep the terminal. A guest fault is not a host
diagnostic: real hardware raises a signal, the kernel runs the disposition, and
with no handler the *process* dies while its parent shell reports
`Segmentation fault` and carries on. That is the behaviour implemented here.

The audit also found the adapter's half of the same failure: for pid 1 the
adapter re-raised the trap (`if (proc.pid === 1) throw err`), the worker
reported `{type:'error'}`, and the follow-up `stats()` call threw
`TypeError: this._kernExport is not a function`, so the page could not even say
what had happened.

## 2. The shape of the fix

```
guest load/store ──► x64_mmu_{read,write} ──► mmu_trap ──► __x64_bad_addr
guest insn      ──► emitted __x64_trap ─────────────────► __x64_trap
                                                             │
                                    ┌────────────────────────┘
                                    ▼
                        x64_sig_fault(sig, si_code, addr, where)
                                    │
                  ┌─────────────────┴──────────────────┐
      the guest entry is running              before it (loader, relocs,
      (@x64_in_run != 0)                       constructors, MMU bootstrap)
                  │                                    │
     @x64_fault_pending = 1                            │
     return (nothing else runs)              x64_sig_terminate(sig)
                  │                            = diag_exit(128 + sig)
   every lifted call site tests the flag and
   returns: the wasm frames unwind one plain
   return at a time, guest state untouched
                  │
   @__x64_run's loop sees the flag, calls
   __x64_fault_deliver(%st)
                  │
   x64_sig_deliver2 → handler? ──yes──► __x64_call(handler)
                  │                        (rt_sigframe on the guest stack:
                  │                          exact GPRs/%rsp/%rflags,
                  │                          %rip = the faulting instruction,
                  │                          si_code and si_addr)
                  │                              │
                  │                        rt_sigreturn → resume
                  │                              │
                  no handler                     │
                  │                              │
   x64_sig_terminate(sig) → diag_exit(128+sig) ◄─┘
```

Three properties matter:

1. **The fault becomes a signal, not a diagnostic.** Nothing is written to fd 2
   by the fault path in a signal-engine build; the process's status is what a
   Linux process would have.
2. **A handler runs on the exact interrupted state and can resume it.** The
   frame is the runtime's existing `rt_sigframe`, whose registers are the
   guest's live state (the state struct is memory-backed, so every GPR, `%rsp`
   and `%rflags` is exact), with `%rip` patched to the *faulting instruction*
   rather than its basic block's leader.
3. **Containment is in-process.** No per-command fork was added: a fork costs
   76 ms and copies a 45.6 MB guest image (measured, `/tmp/prod/rtt.mjs`),
   while a fault costs a load, a compare and one return per frame.

## 3. Unwinding to the signal entry

The fault site is a `call` inside a lifted function. A handler call at that
point would leave the faulting wasm frames alive underneath, so the handler
would return into the abandoned chain. The frames have to go.

**Why not wasm exceptions.** The first implementation threw out of the fault
site to a `catchswitch`/`catch_all` landing pad in `@__x64_run`. It worked on a
small fixture, but the real guest cannot be built that way: `wasm-opt
--asyncify` aborts on an exception-handling module of this size
(`unexpected expression type`, `Asyncify.cpp:1142`), and fork support requires
`--asyncify`. The page build therefore cannot carry EH at all.

**Returns instead.** A fault is unwound by plain returns, one frame per call
site, and nothing in the module uses exception handling:

```
        fault in @f
             │  x64_mmu_read returns the scratch page,
             │  @x64_fault_pending = 1
             ▼
   @f:  %t = call ptr @x64_store_addr(...)     ; emits the access
        %p = load volatile i64, ptr @x64_fault_pending
        %f = icmp ne i64 %p, 0
        br i1 %f, label %x64fw1, label %x64fn1
   x64fw1:  ret void                            ; leave @f, guest %rsp untouched
   x64fn1:  store i64 %v, ptr %t, align 1       ; only when no fault
             ▲
             │  the caller's own check sees the flag and returns too
             ▼
   @__x64_call → @__x64_run's loop
        %p = load volatile i64, ptr @x64_fault_pending
        br i1 ..., label %x64run.deliver, label %x64run.done
   x64run.deliver:
        call void @__x64_fault_deliver(ptr %st) ; signal engine
        br label %x64run                        ; re-enter at the new %rip
```

Each unwinding return is a plain `ret void` in the *middle* of the function, so
no guest `ret` epilogue runs: `%rsp` stays at the fault-time value, which is
what the frame needs. `@__x64_run` is then the whole landing pad -- a loop, not
a landing pad in the EH sense -- and the state it delivers is exactly the state
the faulting instruction left behind.

The check is emitted at every site that can fault, which is every call that
leaves a lifted function:

* `@x64_addr` / `@x64_store_addr` (the emitted access function), right after
  the call and before the instruction's own load or store;
* the MMU probe's helper fallback, where the fault is actually raised;
* every call to another lifted function, every `@__x64_call` dispatch, the
  runtime trampolines and the PLT aliases;
* `@__x64_trap`'s call sites, where the block used to end in `unreachable`
  (`danger: the trap returns in this mode, so the block now ends in `ret
  void`).

Cost, measured on the real guest: one `load` + `icmp` + never-taken `br` per
call site, and the IR grows 109 433 745 → 116 297 332 bytes (+6.3 %). No cost
at all in the default build, which is byte-identical (`cmp`, see 7.3).

### 3.1 The exact faulting pc

`%st.rip` is written at every basic-block leader, which is enough to *report* a
fault but not to resume one: a handler that skips the faulting instruction
needs its address, and sigreturn has to land on it. So the emitted access path
publishes the instruction address in `@x64_fault_pc` on the one path that can
fault -- the helper-fallback block of the inline TLB probe
(`src/x64/machine.c6`, `mmu_fast_probe`) and the out-of-line
`@x64_addr`/`@x64_store_addr` call sites:

```
x64ms<id>:                       ; TLB miss / L2 miss / permission denied
  store i64 <insn addr>, ptr @x64_fault_pc
  %p = call ptr @x64_mmu_write(i64 %addr, i64 %w)
```

One store per miss, never on an L1/L2/plain-window hit. A fault with no
published pc (a runtime-initiated `x64_addr` call during a syscall) falls back
to `%st.rip`, which is the right basic block and only lacks the offset within
it.

`x64_in_run` separates the two cases the runtime must treat differently: a
fault while the guest entry runs has wasm frames to unwind; a fault before it
(loader, relocations, constructors, MMU bootstrap) does not, and can only
terminate.

### 3.2 The scratch page

The emitted instruction still needs a pointer when its access faulted. It is
given the runtime's `x64_fault_page()` -- one zeroed 4 KB page whose reads are
zeroes and whose writes are discarded -- and the very next thing emitted is the
fault check, so the loaded value is never used and the store never lands in
guest memory.

## 4. What a handler sees: siginfo

`x64_sig_call_handler` now takes `si_code` and `si_addr` and writes them into
the `rt_sigframe` it already built:

| field | offset | value |
| --- | --- | --- |
| `si_signo` | `X64_SF_INFO + 0` | the signal |
| `si_code` | `X64_SF_INFO + 8` | `SEGV_MAPERR` / `SEGV_ACCERR` / `FPE_INTDIV` / … |
| `si_addr` | `X64_SF_INFO + 16` | the faulting address (union arm `_sigfault`) |

A signal the host queued (kill(2), SIGCHLD) keeps `SI_KERNEL` and the old
`pid`/`uid` union arm, byte for byte, so every existing frame test still
matches.

The fault-class mapping is the hardware one:

| trap reason (`__x64_trap`) | signal | `si_code` |
| --- | --- | --- |
| 1 fell off the end of a lifted function | SIGSEGV | `SEGV_MAPERR` |
| 2 divide error | SIGFPE | `FPE_INTDIV` |
| 3 undefined instruction | SIGILL | `ILL_ILLOPC` |
| 4 unknown control-flow target | SIGSEGV | `SEGV_MAPERR` |
| 5 privileged instruction | SIGSEGV | `SEGV_ACCERR` |
| 6 misaligned SSE operand | SIGSEGV | `SEGV_ACCERR` |
| 7 misaligned guest call stack | SIGBUS | `BUS_ADRALN` |
| 8 guest return address mismatch | SIGSEGV | `SEGV_MAPERR` |
| bad load/store outside every window | SIGSEGV | `SEGV_MAPERR` |
| window access denied by the page table | SIGSEGV | `SEGV_ACCERR` |

Reasons 5 and 6 are `#GP` on x86-64, which Linux reports as SIGSEGV/`SEGV_ACCERR`,
not SIGILL; reason 7 is a stack the ABI cannot produce, which hardware reports
as an alignment fault, i.e. SIGBUS. Exit statuses follow: 139 (SIGSEGV), 132
(SIGILL), 136 (SIGFPE), 135 (SIGBUS).

## 5. The runtime's trap record

`__x64_bad_addr`/`__x64_trap` used to fill kind 1/2 of the frozen 144-byte
record (`docs/m3-design.md` §6.2). They now fill an additive **kind 4**
(`docs`-local constant `X64_TRAP_KIND_FAULT`), because the host needs the *signal*
and the *si_code* in the same record:

| field | meaning for kind 4 |
| --- | --- |
| `where` | the faulting guest pc |
| `addr` | `si_addr` |
| `value` | `(sig << 32) \| si_code` |
| `bytes`/`name` | the instruction bytes are not read (the page table just disagreed with them); `name` is the containing symbol, from the pure hint table |

Kinds 1–3 keep their old meaning and their old behaviour in every build
*without* `X64_SIG_ENGINE`, which is what keeps the M1/M2 diagnostic tests and
their exact bytes intact (`x64lang: bad guest address … width N`, exit 134).

## 6. Adapter containment (`web/x64-alpine/web/adapter.mjs`)

* **wait status.** `_hostWait4` used to build only `(exitCode & 0xff) << 8`, so a
  signal death was inexpressible. A child whose runtime reported
  `x64_sig_terminate` now gets `termSignal`, and the status is `termSignal & 0x7f`
  — `WIFSIGNALED` with `WTERMSIG` in the low seven bits and no core bit, so ash
  prints `Segmentation fault` (not `(core dumped)`) and carries on. `exit 139`
  from a program that *exited* still encodes as `WIFEXITED 139`: the two are
  distinguished by the kind-4 record, not by the number.
* **structured traps.** `stats().traps` entries are objects now:
  `{kind:'fault', signal, siCode, pc, addr, name, pid, module, offset}` for a
  guest fault, `{kind:'kernel', syscall, nr, message, pid}` for a kernel-bridge
  trap. `traps.length` still counts them, which is what the existing acceptance
  tests read.
* **`stats()` survives a torn-down instance.** The worker calls `stats()` from
  its own error path (`web/worker.js`), so one missing kernel counter must not
  turn a report into a second failure: the kernel counters go through a guarded
  accessor and the memory sizes check for a live buffer.
* **no pid-1 re-raise for a guest fault.** A guest fault no longer reaches the
  trap catch at all (the runtime converts it and exits with a status). The
  `{type:'error'}` path remains for real host failures — a kernel-bridge trap,
  a malformed instance, an adapter bug — and pid 1 still re-raises those,
  because there is nothing sane to continue with.

## 7. Build

### 7.1 Flags

`--fault-signals` changes the IR (it adds the exact-pc stores and the per-call
fault checks), so the *build* has to know which runtime to link: one that can
terminate on a fault, or one that returns and lets the emitted checks unwind.
`tools/x64lang/build-guest-fast.sh` reads that from the IR, so the artifact and
its flags can never disagree:

```sh
if grep -q 'catchswitch' "$IR"; then            # a context-switch image
	EH_FLAGS='-fwasm-exceptions'
	DEFS="$DEFS -DX64_CTXSWITCH=1 -DX64_FAULT_EH=1"
elif grep -q 'x64_fault_pending' "$IR"; then    # the page's shape
	DEFS="$DEFS -DX64_FAULT_UNWIND=1"
fi
```

* `-DX64_FAULT_UNWIND=1` is the page build: the runtime raises the signal and
  returns, and the emitted checks unwind. No exception handling anywhere, so
  `--asyncify` (fork support) works.
* `-DX64_FAULT_EH=1` is for a module that already needs a landing pad because
  the image calls `setcontext`/`swapcontext`; there the fault rides the same
  EH tag. Such a module must be built without `--asyncify`.
* Neither: the default build, with the old diagnostic-and-exit behaviour.

`X64_GUEST_EH=0` forces the old flags, which reproduces the shipped artifact
exactly.

### 7.2 Reproducing the artifact

```sh
# 1. lift with the fault pad (from the same ELF the shipped guest came from)
build/x64lang /tmp/guest-tty/busybox-tty-lift.elf -o /tmp/contain/guest-fault.ll \
    --lift-all --soft-mmu --fault-signals --stats
# 2. grow the mmap window exactly as the shipped guest does
python3 /tmp/guest-tty/patch-layout3.py /tmp/contain/guest-fault.ll \
    /tmp/contain/guest-fault-layout.ll
# 3. build (the fault mode is detected from the IR; the object cache keys on it)
sh tools/x64lang/build-guest-fast.sh \
    --ir /tmp/contain/guest-fault-layout.ll \
    --out /tmp/contain/busybox-sh-fault.wasm \
    --opt Oz --split auto --jobs 8 --asyncify \
    --runtime-dir <x64lang tree>/wasm --cache-dir /tmp/guest-tty/cache
```

`--split auto` resolves to the single-object path for this image (the IR is
104 MB, below the 8 × 48 MB partition threshold), so the artifact is one clang
`-Oz` compile of the whole module followed by `wasm-opt -Oz` and
`wasm-opt --asyncify`.

## 8. Numbers

Measured on this machine (2026-12-05):

| what | value |
| --- | --- |
| base guest (shipped) | `3ac7e279c34bb12ebf7c7df2cb57ac3409d8aa34f0263d32cba7d12c177696fb`, 11 060 056 B |
| fault-signal guest | `8091d8563c73d8ac8ba68197e1a00b2031f9c51b68c4da9a9e83dbfd48acd36e`, 13 201 934 B |
| IR lift (per fault) | ~10 s, 137 177 814 B (109 433 745 B before: the per-site checks and unwind arms are +25%) |
| clang `-Oz` compile of the IR | 929 s, 43.8 MB object |
| `wasm-opt -Oz` + `--asyncify` | 33.9 s -> 11.6 MB, then 315.8 s -> 12.6 MB; 351 s warm, 1272 s cold |
| a fault costs | one volatile load and one branch per emitted call site |
| one `longjmp` unwind costs | 4.6 ms per command (`cat < /nope` 30.3 ms vs `true` 25.7 ms, 20 runs each, same page) |
| per-command overhead of the checks | 6.0 ms per trivial command (shipped guest 19.7 ms -> 25.7 ms mean for `true`, 20 runs, same page) |
| per-command fork avoided | 76 ms + 45.6 MB image copy |

The two page numbers are the mean of 20 identical commands through
`web/x64-alpine/tests`' page harness on one machine: `true` is a full prompt
round trip with no fork, and `cat < /nope` is the same round trip through the
ash error path, i.e. through a real `longjmp` unwind. The 6 ms are what the
checks cost a guest that never faults; the 4.6 ms are what one complete unwind
costs on top. Both are well below the 76 ms + 45.6 MB that forking every command
would have cost instead.

## 9. Limits (nothing hidden)

* **A fault handler that returns is not a portable fix-up.** `rt_sigreturn`
  restores exactly the interrupted state, so it resumes *at* the faulting
  instruction. That is Linux's behaviour too: a handler that means to continue
  rewrites the saved `%rip`, and busybox's `longjmp` out of the handler works
  only because the handler does not return.
* **A stack-overflow fault may not be deliverable.** The frame is built below
  the guest `%rsp`; if `%rsp` itself is the bad address there is nowhere to put
  it. Linux solves this with a `sigaltstack` (`SA_ONSTACK`); the runtime has the
  flag plumbing but no altstack allocation, so such a fault terminates.
* **`%rflags` is exact only if the faulting instruction wrote flags.** The state
  member is updated by every flag-writing instruction, so it is the value the
  interrupted instruction would have read, not necessarily the value after it.
* **A faulting load may update its destination register before the handler
  runs.** Real hardware aborts the instruction, so the register keeps its old
  value; here the emitted load reads the scratch page first and the unwind
  starts one instruction later. A handler that inspects that particular
  register sees the scratch value. Everything a resumed process observes is
  still exact, because a handler that returns resumes *at* the faulting
  instruction and re-executes it.
* **Faults before the guest entry terminate.** Loader, relocation, constructor
  and MMU-bootstrap faults have no frames to unwind and no handler to run; they
  exit with `128 + sig` (the same documented fallback as a build without
  `--fault-signals`).
* **A `longjmp` resumes at the `setjmp` return point or not at all.** §10 lands
  in the instruction after a `call setjmp`, the only address a `longjmp` can
  name (and the lifter already had to treat it as a block leader). A corrupted
  jump buffer naming anything else, or a target outside every lifted function,
  unwinds to `@__x64_run` and is reported as an unknown control-flow target
  (reason 4, `SIGSEGV`/`SEGV_MAPERR`).
* **The longjmp hand-off is one global slot.** `@x64_unwind_target` is a single
  i64, which is enough because the unwinding returns run to completion before
  any other guest code does: a fault (or a second `longjmp`) *during* the unwind
  is not modelled, and would be reported as whatever the first one was.
* **A double fault terminates.** A fault inside the signal delivery (a bad
  `%rsp` for the frame, a bad guest address in the handler) happens with
  `@x64_in_run` still set, so it raises the flag again -- which the delivery
  path has no check for. The wasm then traps, the adapter reports it and the
  process exits 127.

## 10. The other half of the P0: the pid-1 faults were `longjmp`

With the signal path in place the pid-1 deaths in §1 changed shape but did not
go away, and the trap record (§5) said why:

```
cat < /nope
  sh: can't open /nope: no such file
  trap kind=4 pc=0x102dd2b addr=0x1 signal=11 si_code=SEGV_MAPERR
      in raise_exception+0x23 (pid 1)
```

`raise_exception` (`shell/ash.c`) is:

```c
static void raise_exception(int e)
{
	if (vforked)
		_exit(exitstatus);
	INTOFF;
	exception_type = e;
	longjmp(exception_handler->loc, 1);
}
```

and the faulting instruction at `0x102dd2b` is the *branch target* of the
`if (vforked)`:

```
102dd09: mov  ash_ptr_to_globals_misc,%rax
102dd10: cmpb $0x0,0x3(%rax)      ; vforked
102dd14: jne  102dd2b             ; if (vforked) -> _exit(exitstatus)
102dd16: … INTOFF, exception_type = e
102dd26: call 104aa80 <longjmp>
102dd2b: movzbl (%rax),%edi        ; <-- fault: 1 byte at 0x1
102dd2e: call 1055470 <_exit>
```

`%rax` is the longjmp return value (`_longjmp` returns 1), so the fault is a
read at address 1 — but nothing jumped there: `%rip` **fell through** to it.
`longjmp`'s target is a `jmp *0x38(%rdi)`, an indirect jump, and an indirect
jump in this model is a tail call:

```
   call void @__x64_call(i64 %target, ptr %st)
   ret void
```

For a real tail call that is right: the target's own `ret` pops the outer
caller's frame, so returning through wasm lands in the frame that made the call.
A `longjmp` is not a tail call. It restores `%rsp` and jumps to a `setjmp` point
*some frames up*, so the chain that comes back (ash's error handling, which runs
the same wasm instance from the `setjmp` return) eventually `ret`s with a guest
return address belonging to a caller that is *above* everything the jump
abandoned. The wasm frames below are still `longjmp`'s, so that return unwinds
into `longjmp`'s own caller — `raise_exception` — right after its `call`, i.e.
at `0x102dd2b`, with `%rax` still holding the longjmp value. Hence address 1.
`uname -a` was the same bug one frame up: `uname_main` exits through
`fflush_stdout_and_exit()` → `xfunc_die()` → `die_func` = `jump` →
`_longjmp`, and the fall-through landed at `0x101ea1c` — the trap reason 1 in
§1's table, with no output because the exit path never came back.

**The fix** is a second, independent use of the same return-based unwind: a
`longjmp` publishes its target and lets the frames return, and the one function
that owns the target resumes it.

```
   `longjmp`, at its indirect jump:
        store %target, @x64_unwind_target
        ret void                                   ; one plain return
   every lifted call site (the check emit_fault_check already emits):
        %f = load volatile @x64_fault_pending      ; (unchanged)
        br i1 .., %x64fw, %x64fn
   x64fn:
        %u = load volatile @x64_unwind_target
        br i1 eq(%u,0), %x64fok, %x64uw            ; hot path: one load + branch
   x64uw:
        ; does this function own %u?  (its [addr, addr+size) are literals)
        %mine = and icmp uge %u,<addr>, icmp ult %u,<addr+size>
        br i1 %mine, %x64uwgo, %x64uwout
   x64uwout:  ret void                              ; not mine: keep unwinding
   x64uwgo:
        store i64 0, @x64_unwind_target
        store %u, %st.rip
        br label %x64sw                            ; back to the entry switch
   x64sw:  %pc = load %st.rip
           switch %pc, ...  -> the setjmp-continuation leader
```

The last step is why this works where a trampoline does not. The lifter already
knew about `setjmp` returning twice (`setjmp_call_cont`, `src/x64/machine.c6`):
the instruction after a `call setjmp`/`__setjmp`/`sigsetjmp` is a block leader
and a dispatcher case, emitted as the `x64lj<addr>` block. In the nested-wasm
model that block stores `-1` into the frame's `expected` member and so stands
the return-address check down; in the flat model it restores the return-stack
top and `expected` the call site recorded, because the abandoned frames'
`ret`s -- which used to pop that stack -- never run (`docs/x64lang-preemption.md`
§1.1). A resumed `longjmp` lands exactly there, in its own function, with the
registers `longjmp` restored and `%rsp` as it restored it -- and the wasm frames
are genuinely unwound, not leaked.

Two alternatives were tried and rejected first: re-dispatching from the
`longjmp` site in a loop (the resumed chain's *returns* name mid-function
continuations, which `@__x64_call` cannot enter -- it traps reason 4, "unknown
control-flow target"), and giving the dispatcher a row for every call
continuation (every call site in the image, for a mechanism that is rare).

A target no lifted function owns is a jump into nothing: it unwinds to
`@__x64_run`, whose loop reports it as a reason-4 trap instead of returning
quietly.

The unwind arm is part of `--fault-signals`, because that is where the per-call
checks live; a build without the flag keeps the old shape (dispatch in place and
return) and so keeps its byte-identical IR. The page's guest is a
`--fault-signals` build, which is the one that needs `uname -a` to work.
