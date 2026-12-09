# Pages `uya-agent`: `c6os module run failed`

## Symptom

After the container ping fix substituted the signal-capable standalone BusyBox
guest for the direct container guest, typing `uya-agent` in the deployed page
shell now prints:

```text
sh: uya-agent: c6os module run failed
```

The shell itself remains alive and returns to a prompt. The message is the
BusyBox `uyaagentcmd` wrapper translating a failed module-run request; in the
adapter it corresponds to the `runModule()` catch path that logs
`[c6os] module run failed: ...` and returns `-EIO`
(`web/x64-alpine/web/adapter.mjs`).

## Verified call boundary

- BusyBox `ash` exposes `uya-agent` as a shell builtin. Its `uyaagentcmd`
  forwards the shell argv/environ vectors through
  `C6OS_NR_MODULE_RUN` (`0x434F5301`) to the adapter.
- The adapter has two legacy entry shapes for that request:
  1. syscall number `C6OS_NR_MODULE_RUN` itself, with
     `a0=argvPtr, a1=argc, a2=envPtr, a3=envc`;
  2. syscall `292` with `a0=C6OS_NR_MODULE_RUN`, then
     `a1=argvPtr, a2=argc, a3=envPtr, a4=envc`.
- `runModule(a0,a1,a2,a3)` expects the argv/environ vectors in the *calling
  shell instance's* linear memory. It copies them out before creating the agent
  instance, then stages them for the kernel module lifecycle
  (`c6os_module_load -> c6os_module_start -> c6os_run ->
  c6os_module_exit`). The agent's own host-argv imports are backed by the JS-side
  copies; its `linux.syscall` calls reuse `_guestDispatch`, with
  `_guestMemRef.mem` temporarily swapped to the agent memory.
- A throw anywhere inside that try block is collapsed to the same
  `[c6os] module run failed: <message>` log + `-EIO`. The first task is therefore
  to capture the exact host error, rather than treating every failure alike.

## Suspects, ranked

1. **Pointer namespace mismatch for the substituted module guest.** The
   standalone guest is a module/IR-mode image, while the container guest is a
   direct soft-MMU image. Direct guests pretranslate selected buffer pointers
   before `linux.syscall`; module guests carry their own runtime translation.
   The `C6OS_NR_MODULE_RUN` number is not in `DIRECT_PRETRANSLATED`, so if the
   substituted guest's builtin issues the request through a different entry
   (for example syscall 292 with already-translated/private pointers, or the
   dedicated number with guest-virtual rather than linear offsets),
   `runModule` will read the wrong memory in `_readGuestVector` and throw,
   yielding exactly this symptom.
2. **Argument-shape mismatch.** The module-mode builtin may pass argc/envc or
   the vector pointers with a different width/order than the direct builtin
   assumed. `_readGuestVector` bounds (argv 64, envp 512) and its
   soft-MMU-aware string walk (`_directXlate` probe) are the first places the
   exact error will name.
3. **Agent delivery/shape rejection.** The container's `kind:"program"`
   uya-agent module (or the gz-delivered `uya-agent-tui.wasm`) may be rejected
   by `_moduleHostLoad` (import shape, missing `linux.syscall`, no exported
   memory) or the kernel module lifecycle may return a negative id. This would
   also surface at the same catch, but the log line differs:
   `module_load failed:` / `c6os_module_load -> <id>` precede it.
4. **Nested dispatch memory swap.** While the agent runs, adapter code swaps
   `_guestMemRef.mem` between shell and agent. If the substituted shell's
   runtime re-enters the dispatch (or a signal/host-argv import reads
   `_guestMemRef.mem`) at a point the swap does not cover, the agent step can
   throw and be reported as a module-run failure even though argv copying
   succeeded.

## Evidence required before editing

- A Node reproduction that boots both shapes (direct container guest vs
  substituted standalone guest, same container parse + same agent bytes) and
  runs `uya-agent --version` (or the smallest builtin invocation that reaches
  `C6OS_NR_MODULE_RUN`), capturing:
  - the exact `[c6os] ...` log lines (which of `runModule rejected`,
    `c6os_module_load ->`, `module_load failed`, `module_start argv failed`,
    `module_step trapped`, `module run failed` appears, with its message);
  - `stats().lastModuleRun` / module counters if exposed;
  - whether the direct-guest arm still works in the same harness (regression
    control) or also fails (pre-existing/environmental).
- The failing arm's syscall number and raw argument registers at
  `C6OS_NR_MODULE_RUN` / 292, plus the pointer values `_readGuestVector`
  resolved them to.

## Fix shape (choose by evidence, narrowest first)

- If the module guest reaches the builtin via a different syscall shape, teach
  the adapter dispatch to recognize that shape and normalize the pointers the
  same way peer pointer arguments are normalized for that guest mode — do not
  special-case `uya-agent` strings.
- If `_readGuestVector` misreads soft-MMU guest addresses for the module guest,
  fix the translation/probe there so both guest shapes read the caller's real
  linear memory; keep the existing range validation.
- If the agent module itself is rejected, fix the accepted import shape in
  `_moduleHostLoad` (or the delivery bytes) and keep the kernel lifecycle
  unchanged.
- Preserve the current honest failure contract: a real failure still returns an
  errno to the shell; it must not wedge the terminal or require a guest restart.

## Regression gate

New `check-uya-agent-module-node.mjs` (or extend the closest existing agent
gate if one covers the builtin): boot the **substituted** container route
(container parse + standalone boot guest + spliced store + real agent bytes),
run `uya-agent --version`, and assert the version banner/`$?=0`, prompt return,
and `handlerDelivery=true` (the same substituted guest). Negative control: the
gate must be red before the fix with the captured host error.

## Acceptance (monitor-verified)

- New gate PASS post-fix (red pre-fix).
- `check-ping-container-guest-node.mjs` PASS (ping fix not regressed).
- `check-sleep-node.mjs`, `check-ping-interrupt-node.mjs`,
  `check-container-ping-interrupt-node.mjs` PASS.
- `make check-c6os-arch` 56/56 and `node tests/x4d/test-x4d.mjs` PASS.
- Existing uya-agent/selftest suites that were green before remain green
  (exact list from `tools/ci/run-node-suites.mjs` grep at fix time).
- Live Pages re-check only if the user asks to push again.
