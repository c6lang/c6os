# tests/preempt — preemption harness and fixtures

The four claims this directory exists to keep honest:

1. a guest task that never makes a syscall is still interrupted, its state saved,
   another task run, and the first resumed;
2. a signal driven by a host timer reaches that spinning guest and its handler
   runs on the interrupted stack;
3. a switch inside a `rep movsb` does not corrupt the copy (byte-exact
   checksum);
4. the wall-clock cost of the mechanism, per shape, in instructions and µs.

`docs/x64lang-preemption.md` is the design and the measurement record; this file
is only how to rerun it.

## What is here

| path | what |
| --- | --- |
| `guest-host.mjs` | minimal synchronous Node host: both import surfaces (`env.__x64_host_*` for the ten-service build, `linux.syscall` + `env.__x64_host_signal_*` for `X64_LINUX_ABI`), a real host clock, and a JS `setitimer(ITIMER_REAL)` that turns expiry into a pending `SIGALRM` |
| `harness.mjs` | runs one `.wasm` to completion, spawns the extra tasks, sets the quantum, reads the scheduler's switch trace and reports switches / preemptions / per-slice guest instructions and µs; asserts `--bound-instr`, `--bound-us`, `--expect-rip` |
| `build-fixtures.sh` | compiles the fixtures (`gcc -nostdlib`) and lifts them twice (baseline and `--preempt`), plus the `--preempt-wall` alarm |
| `fx/*.c`, `fx/straight.S` | fixture sources |
| `fx/*.wasm` | the artifacts the numbers in the doc were measured on |

## Prerequisites

A patched x64lang tree (both patches applied, `./build.sh` run) — the build
script calls its `scripts/build-wasm.sh`:

```sh
X64LANG=/path/to/x64lang ./build-fixtures.sh          # rebuild the fixtures
X64LANG=/path/to/x64lang ./build-fixtures.sh spinners # one fixture
```

`gcc` must be able to link `-nostdlib -static -no-pie`.

## Fixtures and their guest addresses

Addresses are stable for a given source+flags; the build script prints them
from `nm`. `rep.c` and `alarm.c` are compiled at `-O1`: at `-O2`, `rep.c` hits a
pre-existing lifter limit (`unsupported ...` on that code shape, reproduced
with the unpatched lifter) and `alarm.c` uses an aligned SSE store that traps
with reason 6 (the same class of bug `patches/sigframe-rsp-parity.patch` fixes
in the real guest).

| fixture | what it is | task entry | watched cell |
| --- | --- | --- | --- |
| `spinners` | two 4 M-iteration counters, no syscall in either loop; task 0 waits on task 1 in guest code | `0x401030` (`spinB`) | `0x402008` (`countA`) |
| `alarm` | `rt_sigaction(SIGALRM)` + `setitimer(2 ms)` then a counter loop until 5 signals | — | `0x402008` (`sigs`) |
| `rep` | 6 × 64 KiB `rep movsb` copies, dest checksummed; a spinner is the other task | `0x401000` (`spinB`) | `0x402008` (`spin_c`) |
| `straight` | one 2000-instruction straight-line block (`addq $1, acc(%rip)`), no branch | `0x404e81` (`spin_other`) | `0x405000` (`acc_straight`) |
| `num` | 20 M-iteration numeric loop, no call, no syscall (overhead) | — | — |
| `calls` | `fib(32)`, ~7 M guest calls (overhead) | — | — |
| `deep` | `rec(n)` = `1 + rec(n-1)` (`-O1`, otherwise gcc turns it into a loop), run at depth 60 000 and 200 000 | — | — |

## Rerun the four correctness runs

```sh
cd tools/x64lang/tests/preempt

# 1) two no-syscall spinners alternate; every slice is <= quantum iterations
node harness.mjs --wasm fx/spinners-preempt.wasm --spawn 0x401030 \
    --watch 0x402008 --quantum 20000 --label spinners --bound-instr 100000

# 2) SIGALRM on a real 2 ms host timer reaches the spinning guest (no syscall
#    in the loop, so the preemption point is the only delivery chance)
node harness.mjs --wasm fx/alarm-preempt.wasm --quantum 20000 --label alarm

# 2b) same, but the wall clock drives it: instruction budget off, 2 ms quantum,
#     probe the host clock every 64 points
node harness.mjs --wasm fx/alarm-wall.wasm --quantum 1000000000 \
    --wall 2000000 --wall-period 64 --label alarm-wall

# 3) a switch lands inside `rep movsb` and the copy is still byte-exact
node harness.mjs --wasm fx/rep-preempt.wasm --spawn 0x401000 --quantum 2000 \
    --expect-rip 0x40109c --label rep
```

Pass = `exit=0` in the header and no `FAIL:` line. Observed:

```
spinners    exit=0 switches=400  preempts=399  maxInstr=20000  p50=222us p99=831us warm-max=291us
alarm       exit=0 switches=0    preempts=17   (5 SIGALRM, handler on the interrupted stack)
alarm-wall  exit=0 switches=0    preempts=0    wallHits=5, 14.9 ms
rep         exit=0 switches=1244 expect-rip 0x40109c hit, checksum matched
```

## Rerun the measurements

```sh
# switch cost: same work, different quantum; marginal cost = dT/dS
for q in 20000 4000 1000 200; do
    node harness.mjs --wasm fx/spinners-preempt.wasm --spawn 0x401030 \
        --quantum $q --poll 0 --label q$q | head -2 | tail -1
done
# 400 -> 40000 switches for 100.43 -> 103.97 ms  =>  59..89 ns per switch
# --poll 0 is required: the default per-switch host signal poll costs ~1 us

# latency per shape: --watch turns on the per-switch timeline
node harness.mjs --wasm fx/spinners-preempt.wasm --spawn 0x401030 \
    --watch 0x402008 --quantum 20000 --label spinners

# wall-driven alarm, straight-line block
node harness.mjs --wasm fx/alarm-wall.wasm --quantum 1000000000 \
    --wall 2000000 --wall-period 64 --label alarm-wall
node harness.mjs --wasm fx/straight-preempt.wasm --spawn 0x404e81 \
    --watch 0x405000 --quantum 1 --label straight    # needs ./build-fixtures.sh straight

# overhead, preempt off vs on (num: +64 %, calls: -14 %)
for m in base preempt; do
    node harness.mjs --wasm fx/num-$m.wasm --poll 0 --label num-$m | head -2 | tail -1
    node harness.mjs --wasm fx/calls-$m.wasm --poll 0 --label calls-$m | head -2 | tail -1
done
```

## Harness options

```
--wasm FILE          guest to run (required)
--spawn ADDR         register an extra task at this guest entry (repeatable
                     in the API; one per run is enough here)
--watch ADDR         record this guest cell + the host clock at every switch
--quantum N          preemption points per quantum (default 20000)
--wall NS --wall-period K   wall-clock refinement (needs a --preempt-wall build)
--poll N             signal-poll period in points (0 = off, 1 = every point)
--watch-tid T        which task's slices the latency statistics use
--expect-rip ADDR    fail unless some switch-in resumed at ADDR
--bound-instr N / --bound-us N   fail unless every slice is under the bound
--expect-trap K      the guest must exit 132 with trap reason K (`deep200` uses 9)
--expect-exit N      the guest must exit with this status (default 132 with
                     `--expect-trap`, 0 otherwise)
--json               machine-readable report
```

## Rerun the return-stack depth bound

```sh
./build-fixtures.sh deep                    # -O1 is required, see the table above
node harness.mjs --wasm fx/deep60-preempt.wasm  --quantum 20000 --expect-exit 0 --label deep60
node harness.mjs --wasm fx/deep200-preempt.wasm --quantum 20000 --expect-trap 9 --label deep200
#   deep60   exit=0
#   deep200  exit=132, x64lang: guest trap at 0x401011 reason 9
#            (guest return stack exhausted (--preempt-retstack))
```

`exit=0` also requires the guest's own exit status to be 0, so every fixture
encodes its own check in the exit code (checksum, `sigs == 5`, counters at the
limit).