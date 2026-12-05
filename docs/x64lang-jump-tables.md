# x64lang: relative-32 jump-table seeding

## The bug

The lifted uya-agent trapped with `reason 4` at `0x8837c0` and `0x884240`,
inside `__strncmp_sse2`. Those two addresses are cases of a 31-entry switch
table in `.rodata` at `0xa12480`, not functions and not direct branch targets.
The table stores **signed 32-bit offsets from the table base**:

```
lea    table(%rip),%r10
movslq (%r10,%idx,4),%r9
add    %r10,%r9          # or: lea (%r10,%r9,1),%r10
jmp    *%r9
```

so the words are half an absolute pointer and carry no relocation, and no
direct `call`/`jmp` names the case labels. Neither the absolute-pointer data
scan nor the call-target seed could see them, and `--lift-all` still skipped
`0x8837c0`; the agent died the first time `__strncmp_sse2` took that switch.

## What the patch does

`src/x64/lift/discover.c6`, new section *relative-32 jump tables*, called from
the top of `lf_seed_data_refs` **before** its `ET_EXEC` gate (a relative table
needs no relocation, so the pass also applies to a PIE/DSO):

1. **Find the base.** Byte-scan every executable section for a RIP-relative
   `lea` (`8d /r`, `mod=00`, `rm=101`, optional REX prefix) and keep every
   materialised address that lands in an allocated, non-executable section
   the absolute scan already treats as a table home (`.rodata*`, `.data*`,
   `.got*`), 4-byte aligned. Bases are sorted, de-duplicated and capped at
   `LF_MAX_REL32_BASES = 262144`.
2. **Accept a base.** At least two of its first eight signed-32 entries
   (`lf_rel32_at`) must name code of this module (`lf_rel32_in_text`: inside a
   `PF_X` section, not a `.plt` stub). This rejects ordinary data that happens
   to follow a `lea`.
3. **Seed the entries.** Each accepted table is bounded by the **next accepted
   base in the same section** (glibc emits adjacent tables; reading past the
   end would reinterpret the next table against this base). Per entry
   `target = base + off` — offsets are from the table base, never from the
   entry:
   - exact start of a sized `STT_FUNC` → `lf_add_func_sized`;
   - inside a sized `STT_FUNC` → `lf_add_extra_block` (a block label, promoted
     by `lf_mark_leaders` only when it is a decoded instruction boundary);
   - no symbol → only when the module is symbol-less
     (`lf_symtab_stripped`), like the stripped-pointer seed.
   Two consecutive misses end a table; caps are
   `LF_MAX_REL32_TABLE = 4096` per table and
   `LF_MAX_REL32_ENTRIES = 65536` per module.

`src/x64/lift/driver.c6` adds the three caps and `struct LfBases`.

`tests/run.sh` section **8r** (14 ok checks) plus two fixtures:

- `tests/fixtures/jumptable.c` — `lea table(%rip),%r10; movslq
  (%r10,%rdi,4),%rax; add %r10,%rax; jmp *%rax`; the two table entries are
  `.long jt_low - jt_table` / `.long jt_high - jt_table`, and `jt_low` /
  `jt_high` follow non-terminator instructions in *different* functions, so
  only the table can make them leaders. Exit 95 proves all five transfers.
- `tests/fixtures/jumptable_bad.c` — both entries are `jt_bad_label + 2` (the
  immediate byte of `mov $0x11223344,%eax`); the lifter must not invent a
  case/label there, and lifted and wasm32 runs must still trap reason 4 at
  that exact address.

No c6 unit test was added: `src/x64/lift.c6`'s closure already registers
exactly 512 `test` blocks, and `c6c`'s `TESTS[512]` registry silently drops a
513th (`/media/winger/_dde_data/superc/c6c/src/parse.c6:3540`), which would
leave `passes != ran`. The coverage lives in the fixture legs instead.

## Evidence

| check | result |
|---|---|
| control pair `dmain` + `libfoo.so` | IR **byte-identical** with and without the patch: sha256 `5289d43ad681a77fe93631e0499b500dac0ed0630987c0451a83e76736153688`, 71,882 B, `functions=3 instructions=71 dispatcher=13` |
| agent reachable lift | `functions=7875 instructions=814989 dispatcher=109694 skipped=90` (dispatcher +234; functions/instructions/skipped unchanged), IR 1,162,394,421 B (+40,158 B) |
| agent `--lift-all --soft-mmu` | 275 s, `functions=9769 instructions=1094645 dispatcher=218938 skipped=94` (+244), IR 1,647,181,963 B (+41,526 B = +0.0025 %) |
| the two trap addresses | both are rows of `@x64_dispatch_addr` in `agent.ll` |
| determinism | two lifts of the `jumptable` fixture are byte-identical |
| `tests/run.sh` | **586 ok, 1 skip**, all 14 new 8r ok lines pass; every FAIL is pre-existing (x87 unit legs `decode` 118/1, `machine` 164/1, `lower` 395/2, `lift` 512/3; the `m2` DT_RELR acceptance that predates the tree's `dt-relr` patch; the `m3 cache` canonical text without `soft_mmu`) |
| `tests/insns.sh` | PASS, 229 ok lines |
| patch replay | `patch -p1` on a pristine strip2 copy reproduces the tree byte-exactly |
| wasm32 link | 1175 s, `LINK_RC=0`; wasm 172,940,902 B (+11,356 B vs the callseed build), gz 15,769,072 B (−3,041 B) |
| `agent-argv-test` | `rc=0 trap=null`, 3/3 module runs `rc=0`, `base_url` sources `cli/env/cli`, `api_key` sources `env/cli` — the `0x8837c0` trap is gone |
| shell smoke | `smoke-shell-agent-node.mjs` PASS, `agentTransferBytes=15769072`, no traps |

The one remaining `agent-argv-test` FAIL is a stale harness expectation: it
wants the **unmasked** key (`sk-env-test` / `sk-argv-test`) while the agent
prints `sk-…test`; the **native** uya-agent prints exactly the same mask for
both rounds, so it is not a lifting artifact. The repo test
`web/x64-alpine/tests/check-agent-argv.mjs` asserts the masked display form.

## Limits

- Only the RIP-relative `lea` spelling of a table base is found. A base built
  by `mov $imm` or by other arithmetic is out of scope.
- The base must land in `.rodata*`/`.data*`/`.got*`; a table inside `.text` is
  not scanned (same section set the absolute scan uses).
- An entry is only turned into an extra block when it is an instruction
  boundary; the negative fixture (`+2` into an instruction) still traps.
- A base needs two of its first eight entries to look like module code; a
  table whose first two entries are the default case or external targets is
  not accepted.

## Reproduce

```sh
# patched lifter tree (copy of the current x64lang tree)
cd /tmp/x64lang-jump && ./build.sh

./tests/run.sh          # 586 ok, 1 skip; 14 new 8r oks
./tests/insns.sh        # PASS

./build/x64lang <uya-agent> --lift-all --soft-mmu -o agent.ll --stats
sh /tmp/jump-relift/link.sh agent.ll uya-agent-tui.wasm   # 1175 s, rc=0
```

The patch lives in the c6os tree as `tools/x64lang/patches/jump-table.patch`
(31,929 B, sha256 `02eb82c3c29b49fda2e55539f50d678397e2569d0c32b48595000a6e0d0ddafc`);
the raw agent wasm is not committed (GitHub's 100 MB limit), only the
15,769,072 B gz used by the page.
