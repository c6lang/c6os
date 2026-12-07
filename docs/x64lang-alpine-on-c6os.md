# x86_64 Alpine on c6os via x64lang

Status: active design, 2026-12-03; **implemented as X4d on 2026-12-04**.
Supersedes the wasm32 BusyBox-on-c6os MVP (`docs/archive/c6os-wasm-alpine-tty.md`);
the wasm32 evidence is kept as a regression path, not the final architecture.
Current implementation and evidence: `docs/c6os-x4d-real-process.md`.

## Decision

Use **x86_64 Alpine userland** and the **x64lang** x86-64 static DBT, with the
**c6os canonical Linux ABI** as the kernel. Node and browser share the same c6os
wasm core and adapter. The browser uses xterm.js as the c6os TTY. Inside the
Alpine shell, run the real static x86_64 `uya-agent` TUI.

## Correction on the MMU

x64lang currently has **no page table / MMU**. It maps four software windows
(image, stack, heap, mmap) into wasm linear memory; `mprotect` is a validated
no-op (`wasm/x64_runtime.c` says so explicitly). `fork`/`exec` are outside its
M1–M3 scope. Multi-process must therefore be added as a real process layer, not
inherited from an MMU:

- per-process x64lang context (memory windows + CPU state),
- memory snapshot and copy-on-write policy over those windows,
- per-process fd/signal/termios tables (c6os fd state is global today),
- fork/exec/wait4/clone with an address-space copy strategy,
- scheduler cooperation with c6os tasks.

X4d now implements the process layer: dynamic c6os process tables
(per-process fd/signal rows grown on demand, with the host recycling kernel
slots -- no fixed 32-slot ceiling), fork/vfork/clone-fork, same-image execve and
wait4 in the browser/Node path; the real Alpine shell's `ls` is a
fork+execve+wait4 child.
The **hardware MMU/page-table** part of this correction remains true:
x64lang still has no hardware page table, `mprotect` is software, and the
shipped X4d guest uses a full 34,340,864 B memory snapshot per fork rather
than page-sharing COW. See `docs/c6os-x4d-real-process.md` for the boundaries.

## Asyncify: not a requirement

`Asyncify` is a Binaryen transform that snapshots a wasm call stack/locals so
one instance can suspend and resume. It is **not** the process model:

- The current browser page (X4c) does not need it. The Alpine shell is one
  guest module; `uya-agent` is a second c6os module run, and module
  load/start/step/exit already gives a cooperative boundary. No fork is
  involved.
- A real `fork()` in one wasm instance does need a continuation snapshot
  (COW page tables duplicate memory, not the wasm host call stack). But the
  preferred design is **one wasm instance per process** with its own linear
  memory (or software-MMU page table), forking at the syscall boundary with
  saved guest CPU state and a resume trampoline. That avoids Asyncify and is
  the better fit for the browser and ESP32-S3.
- If separate instances are impossible for BusyBox ash, Asyncify is a
  fallback for a specific test only. It should not be enabled globally: it
  grows code, adds a shadow stack and slows every call, which is the wrong
  trade on 512 KiB SRAM.
- COW and Asyncify are orthogonal: COW handles memory pages; a separate
  instance or a saved continuation handles control state. Do not present COW
  alone as a fork implementation.

## Milestones

### X1. x86_64 Alpine BusyBox through x64lang/c6os (single process)

- Source: official Alpine `alpine-minirootfs-3.22.8-x86_64` (already cached as
  `build/alpine-rootfs/alpine-minirootfs-3.22.8-x86_64.tar.gz`), plus a static
  BusyBox 1.38.0 for x86_64 (build from the existing BusyBox source with
  `-static`, or an official static package).
- Lift the static BusyBox ELF with x64lang; link the canonical one-import wasm
  variant; run it on the current c6os kernel.
- Acceptance: `busybox sh -c 'echo hi; ls /'` prints `hi` and a real Alpine root
  listing, with output through c6os, no linux-host guest. Node first.
- Dynamic Alpine `/bin/busybox` is PIE with `DT_RELR`, which current x64lang
  rejects; do not pretend it lifted. The static build or a relinked
  `-z nopack-relative-relocs` build is required.

### X2. Real process layer in x64lang

- Start with a static hello/reparent POC: a parent forks, child writes/exit,
  parent waits and gets the status. Then exec.
- Then per-process fd tables and a shell that can run two applets concurrently.
- Acceptance: a Node test with parent/child pids, exit statuses, no host JS
  `spawn` or second independent shell; memory windows copied/COW-accounted.
- Only after this can we claim multi-process Alpine. If the POC is impossible
  without a rewrite, report the exact blocker before touching the Page.

### X2b. Real `mprotect` / software page protection

`mprotect` is currently a validated no-op; there is no hardware page table to
program. The real implementation is a **software page-permission table**:

- `mmap`/`munmap`/`mprotect` maintain per-page PROT_NONE/READ/WRITE/EXEC state
  over the four software windows.
- Guest load/store/call sites that reach protected pages must trap with a
  deterministic fault (or `-EFAULT` where the ABI only permits errno); no silent
  success.
- Because wasm linear memory has no page-fault mechanism, the check lives in
  the lifted access path (or a helper called by it). This costs performance;
  the memory benchmark must report the checked variant too.
- Acceptance: PROT_NONE read/write traps; read-only write traps; adding write
  permission makes the same access succeed; `mprotect` returns `-ENOMEM` for
  unmapped ranges; benchmark reports the overhead.

### X3. Browser: same c6os/x64lang core + xterm.js TTY

- Worker hosts c6os and the x64lang Alpine guest; SAB input/output ring;
  xterm.js raw input.
- VFS from the Alpine minirootfs (read-only files; writable tmpfs).
- Acceptance: headless Chromium prompt, `echo hi`, `ls /`, `uya-agent` later;
  COOP/COEP headers or the existing COI service worker.

### X4. `uya-agent` in the Alpine shell

- Static x86_64 `uya-agent` binary is available at `/home/winger/.local/bin/uya-agent`
  and is already liftable by x64lang. Install it in the Alpine VFS.
- The shell must `exec`/launch it through the real process layer (X2), with the
  same c6os TTY and the existing agent TUI/settings. No iframe, no fake applet.

### X5. Public Pages

- Build static site; deploy `gh-pages`. Public URL
  `https://c6lang.github.io/c6os/` (custom domain requires DNS/CNAME control).
- No API key in repo/build; the TUI keeps using the local settings panel.

## Risks

- x64lang static DBT supports static ET_EXEC/ET_DYN + a closed DSO set but not
  arbitrary dynamic loaders; Alpine dynamic binaries may not lift directly.
- The current x64lang image/stack/heap/mmap windows are fixed-size; copy-on-write
  over the whole windows is memory-heavy. Measure before promising a full shell.
- c6os canonical ABI originally covered file/process-state/network subsets but
  not fork/exec; X4d now adds fork/vfork/clone-fork, same-image execve and
  wait4 (see `docs/c6os-x4d-real-process.md`).
- c6os fd and signal rows are now per-process; termios remains a single shared
  TTY object. Full COW page sharing is not used by the shipped X4d guest.
- Browser memory: c6os 2 MiB + Alpine guest + agent 7.7 MB static + x64lang
  runtime; test the actual footprint.
- Do not use the wasm32 host-fork adapter as evidence for x64lang multiprocess.
## mprotect vs process isolation

`mprotect` is **not** process isolation, even when implemented in software:

- In Linux, mprotect changes permissions inside one process's address space.
  Isolation comes from separate page tables/address spaces (CR3/MMU), privilege
  levels and a kernel boundary. mprotect alone does not create another process.
- A software page-permission table in x64lang can make a guest access trap
  (PROT_NONE/read-only write), which is real intra-address-space protection. It
  does not by itself give a second process an independent address space, fd
  table, signal table or scheduler context.
- If all guests share one wasm linear memory and one runtime, a buggy or
  malicious guest can still reach anything the shared runtime does not check.
  Software protection is only as strong as every load/store/syscall path using
  the check, and the guest must not be able to rewrite the permission table.
- Process isolation requires per-process address-space objects (windows/maps),
  a context switch that swaps them, separate fd/signal/termios state, and a
  software user/kernel gate (there is no hardware privilege level on S3). For
  fork, it also needs memory snapshot/COW.
- On a no-MMU MCU there is no hardware fault on a bad pointer; the isolation is
  cooperative/software and cannot be marketed as hardware-equivalent security.

So X2b (software mprotect) is a **building block** for memory protection and
fork/COW, not a substitute for X2 (process contexts). Do not claim process
isolation from mprotect alone.

## Is a real page table/MMU scheduled?

No real page table/MMU is scheduled, because x64lang's primary target is wasm32
linear memory. WebAssembly memory has no page table, no per-page hardware
protection and no page-fault exception; a guest load/store cannot trap through
an OS page walker. The native x86-64 differential can use the host MMU, but that
is the host OS, not an x64lang MMU, and it does not apply to the browser/S3
targets.

What is scheduled instead:

- **X2b software page protection**: a per-page permission table over the
  software windows; mprotect updates it; every lifted access path checks it and
  traps on a violation. This is real protection semantics but a **software**
  check, not a page table/TLB.
- **X2 process contexts**: separate guest contexts, fd/signal/termios state and
  snapshot/COW for fork.
- **X2c candidate (not started) per-process address spaces**: give each process
  its own wasm instance/linear memory (or a window set), so process memory is
  separated by construction; context switch swaps instances. This provides
  isolation without page tables. It costs memory and makes fd/console sharing
  explicit.
- A hardware page table/MMU would only be meaningful on a target that has one
  (e.g. native x86-64/ARM with an OS), and x64lang does not currently build such
  a kernel/user split.

So: "no page table/MMU" is correct; it is not being hand-waved as implemented.
The plan is software page permissions + process contexts + optional separate
address spaces, and the limits must be stated in any performance/security claim.

## Translation-time software MMU (X2c option)

The user's proposal is valid in principle: x64lang can lower **every guest
memory access** to a call such as `x64_mmu_load(process, vaddr, size,
access_kind)` / `x64_mmu_store(...)`, which consults a per-process page table
and returns a host pointer (or traps). This is a **software MMU**, not a
hardware one, but it can provide address-space isolation:

- Each process gets a page table mapping guest virtual pages to physical
  offsets in the runtime's memory (or to a separate wasm memory).
- A context switch installs the process's page table; the same guest virtual
  address can map to different physical pages in different processes.
- Permissions (PROT_NONE/READ/WRITE/EXEC) are checked in the helper; mprotect
  updates them; a violation traps deterministically.
- COW for fork: shared physical pages are marked read-only; a write helper
  copies the page, updates the table and retries. No hardware page fault is
  needed, but every write goes through the check.
- Isolation is only as strong as the TCB: every load/store/call, stack access,
  syscall copy-in/out, atomics and vector access must go through the MMU, and
  guest code must never receive a raw host pointer. One linear memory contains
  all physical pages, so a bug in the helper/runtime can break isolation; this
  is not hardware-grade security.
- Performance: a page-table/TLB lookup per access is much more expensive than
  the current window-range check. The benchmark must report both (a) current
  range-check and (b) software-MMU checked access, with a software TLB fast path
  and a worst-case page walk. Do not promise native-MMU speed.
- On a no-MMU MCU (S3), the same software MMU is the only option; it still does
  not give hardware fault isolation or a privileged kernel.

Acceptance for the POC: two processes map the same virtual address to different
physical pages; process A cannot read process B's page even though both live in
one wasm memory; mprotect PROT_NONE traps; a COW write is copied; benchmark
reports ns/access and page-walk/TLB-hit split.

## Is the software MMU backend-decoupled?

Yes, the intended architecture is **decoupled at the address-space layer** and
**coupled only at a small target port layer**:

```
x64lang lifter / lowering
        |  every guest load/store/fetch becomes an MMU access
        v
portable software-MMU core (C)
  page tables, map/unmap/protect, per-process AS, COW, TLB,
  trap reasons, copy-in/out policy
        |
        +-- wasm32 port: one linear memory, helper calls, deterministic trap
        +-- x86-64 native port: optional hardware MMU fast path
        +-- Xtensa/S3 port: PSRAM arena, software checks, no page faults
```

The MMU core must not depend on wasm, PSRAM, or x86 page tables. The backend is
responsible for:

- lowering every guest memory access to `mmu_load`/`mmu_store`/`mmu_fetch`
  (or an inlined TLB fast path that calls the same core on a miss);
- preserving access size/alignment/atomic/vector semantics;
- trapping on MMU faults and delivering the deterministic fault record;
- context-switch hooks that install the process's address space;
- code-page execute permission (or an explicit no-execute limitation).

What is **not** fully decoupled:

- the access **lowering** and TLB fast path are per backend (performance);
- trap/exception delivery and syscall entry are per target/RTOS;
- physical memory placement differs (single wasm memory vs PSRAM vs host);
- hardware MMU targets may bypass the software tables, so semantics/perf must
  be differential-tested;
- atomics/unaligned/vector accesses need backend-specific handling.

So the page-table/COW/policy layer is portable, but "MMU access" still requires
a small backend contract. The X2c POC is the portable core; integration must
define the helper ABI and prove that no raw guest pointer escapes the MMU path.

## If the target has a hardware MMU

On a target with a real MMU (native x86-64, ARM64, RISC-V with MMU), the fast
path is to let the hardware translate guest pages instead of calling a software
MMU helper for every access:

- reserve the guest window VAs in a dedicated host process/address space with
  fixed `mmap`/`MAP_FIXED_NOREPLACE` (image, stack, heap, mmap windows);
- populate host page tables for the guest mappings; set PROT_READ/WRITE/EXEC
  and NX; use huge pages where possible;
- handle hardware page faults (SIGSEGV/userfaultfd or a kernel fault handler) to
  implement demand paging, PROT_NONE, and COW;
- fork/COW: mark shared pages read-only, copy on the first write;
- context switch: switch the host page table (address space) per process;
- process isolation: one host process/address space per guest process, or an
  explicit kernel/user boundary; mprotect alone is still not process isolation.

Important limitations:

- x64lang emits **translated host code**, not guest x86 code. Guest `PROT_EXEC`
  and self-modifying-code semantics cannot be enforced by the host MMU on the
  translated code pages; SMC detection/invalidation is still needed.
- The guest's fixed 64-bit VA layout may collide with the host runtime; a
  dedicated address space and fixed mappings are required.
- The current x64lang IR includes software bounds checks/`x64_addr`; a hardware
  MMU mode must remove or short-circuit them, or they will defeat the speedup.
- The native x86-64 target can use the host MMU, but on an x86 host one could
  simply run native x86 code; x64lang's value is wasm/ARM/RISC-V targets. Those
  hosts need a hardware-MMU runtime port and a fault/COW policy.
- Browser wasm and ESP32-S3 have no hardware MMU; they must use the software
  MMU (and pay the check/TLB cost).

So: with a hardware MMU, use real page tables and faults, keep the same portable
address-space policy (map/protect/COW), and only let the backend's access
lowering omit the software check when the hardware guarantees the mapping. That
is a separate backend mode, not automatic.
