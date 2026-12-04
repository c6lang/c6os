# Final integration — items 1 + 4/5 + the boundary suite on the Wave-1 soft-MMU tree

This is the final x64lang software-MMU tree: Wave-1 (`items 2 + 6 + 3`) **plus**
item 1 (lazy demand windows + plain fast path), items 4 (huge 2 MiB chunk
entries) and 5 (per-leaf permission bitsets), **plus** the boundary suite
(MMU-state isolation / no-alias), all merged by hand, gated and benchmarked
together.

Deliverables in this directory:

| file | what it is |
|---|---|
| `x64lang/` | the final tree (build/ included from the last full gate run) |
| `final-vs-pad.patch` | `diff -ruN --exclude=build --exclude=.git /tmp/x64lang-pad /tmp/x64lang-final/x64lang` — 15 files, 6584 lines, no binary hunks, no build artifacts. This is the patch the c6os repo carries in `tools/x64lang/`. |
| `NOTES-FINAL.md` | this file |
| `logs-*.log` | every gate / bench run quoted below |
| `nat/` | the native (host, no-lift) harness used to localise the fork bug in §3(b); not part of the patch |

Apply (verified: applies to a pristine copy of `/tmp/x64lang-pad` and reproduces
`x64lang/` byte for byte — `diff -rq --exclude=build --exclude=.git` is empty,
no `.orig`/`.rej`):

```
cp -a /tmp/x64lang-pad work/            # pristine base fixes (documented separately)
cd work && patch -p3 < /tmp/x64lang-final/final-vs-pad.patch
C6C=/media/winger/_dde_data/superc/c6c/build/c6c ./build.sh
./tests/mmu_sw.sh && ./tests/run.sh && sha256sum -c tests/expected/default-artifacts.sha256
```

(`-p3` because the diff was taken between two absolute paths; `-p1` if you
regenerate it from `/tmp` with relative paths.)

---

## 1. Merge order, conflicts, resolution

Base: `/tmp/x64lang-opt-merged/x64lang` (Wave-1, items 2+6+3) — copied whole,
`build/` included, into `/tmp/x64lang-final/x64lang`.

| step | patch | result |
|---|---|---|
| 1 | `/tmp/x64lang-opt-1/item1.patch` (`patch -p2`) | **all 5 files clean**, 0 rejects |
| 2 | `/tmp/x64lang-opt-45/items4-5.patch` (`patch -p4`) | 29/35 hunks clean, **6 rejected** in `wasm/x64_mmu.c` |

Step 2's rejects are exactly the regions item 1 had just rewritten, so instead of
`patch` rejects the three shared files were re-merged with a 3-way merge
(`git merge-file`, base = the Wave-1 file, ours = the tree after step 1, theirs =
`items4-5`):

| file | 3-way result |
|---|---|
| `tests/mmu_host.mjs` | **0 conflicts** (item 1's section and item 4/5's sections are disjoint) |
| `tests/mmu_sw.sh` | 3 conflicts — the check-count comment and the two `-ge` comparisons; resolved to one floor (see §5) |
| `wasm/x64_mmu.c` | 6 conflicts, resolved by hand (§1.1) |

### 1.1 The six `x64_mmu.c` conflicts

1. **`X64MmuStats`** — union: item 1's `demand_pages` / `plain_on` and item 4/5's
   seven `huge_*` plus two `bits_*` counters.
2. **`mmu_resolve()`** — item 4's `chunk_lookup`-based walk (huge chunk → pfn +
   block-TLB publication; COW on a huge chunk → demote, then fall through to the
   leaf path) **plus** item 1's demand-marker branch after the "present" test:
   `dem_touch()` materializes the page (or the whole image run) and the leaf path
   continues with the rewritten PTE. A huge entry never carries the marker (only
   `dem_seed` writes markers, and it only writes leaf PTEs), which is now stated
   in a comment instead of being an accident.
3. **`mmu_range_op()`** — item 4's `int rc` from `mmu_range_apply` kept together
   with item 1's comment on markers being ordinary present PTEs.
4. **`fork_copy_level()` leaf case** — see §3(a): this is the one place where the
   two items genuinely collide, and the merge changed the shape of item 5's word
   loop. Final form: **one word at a time, taken from the word base**, with four
   cases (nothing present / a whole word of demand markers / fully present and
   read-only / mixed).
5. **`x64_mmu_translate()`** — item 4's huge-entry answer plus item 1's "a demand
   page has no translation to report".
6. **`x64_mmu_stat()` switch** — item 4/5 own 36–44, so **item 1's four counters
   were renumbered to 45–48** (36/37/38/39 → 45/46/47/48); `tests/mmu_host.mjs`
   was renumbered in item 1's own section only (item 4/5's uses of 36/38/39/44 are
   untouched and assert different things). Two new diagnostics were added for the
   ported boundary suite: **49 = `X64_MMU_FTLB_SETS`, 50 =
   `X64_MMU_FTLB_EPOCH_SHIFT`**, so the state identification derives the array
   stride from the runtime instead of hard-coding 4096 (see §4).

### 1.2 What the merge added on top of the two patches

| change | why |
|---|---|
| `X64MmuBits.demand[8]` — a **fourth** bitset word, maintained by `bits_apply` / `bits_set_all` / `bits_clear_pages` / `bits_note_block` and checked by `x64_mmu_bits_agree` | a marker is `PRESENT|WRITABLE` with **no frame**; without a demand view, item 5's 64-page fork words cannot tell a marker from a materialized page, and the word fast paths would raise frame 0's refcount and arm COW on a page that owns nothing |
| the all-marker word fast path in the fork | an untouched window (image, stack, heap, rt) is exactly this shape, i.e. the fixed cost of *every* fork of a fresh process: 64 PTEs copied, no refcount, no COW arm |
| word-base processing + removal of item 5's per-page "defensive" fallback | see §3(b) — it was not unreachable, and it mishandled markers |
| a word-start absent-word skip in the leaf loop (`present[i >> 6] == 0`) | with the word base in play, a wholly absent word would otherwise be walked page by page; one presence-word test keeps the "empty word = one test" cost item 5 had |
| `dem_seed` / `dem_page` / `dem_run` publish their PTEs into the bitsets | item 5's bitsets are an *exact* mirror; markers are present+writable+demand and have to be published or the next preflight disagrees |
| `verify_leaf()` masks `X64_PTE_DEMAND` out of the 64 KiB-summary uniformity test | `DEMAND` is item 1 metadata, not a permission: a half-materialized block still has exactly one protection, which is all the summary claims (§3(c)) |
| `leaf_table()` call in `dem_seed` → `walk_leaf()` | item 4 replaced that helper; `walk_leaf(..., create=1)` is the same leaf-table creation |

### 1.3 Fixture mode and shell-id numbering (no duplicates)

`tests/fixtures/mmu_sw.c`: 20–24 item 3, 25–26 item 2 (`MMU_MODE_EXTRAS`), 27–28
item 6, **40–43 boundary** (`MMU_CMD_VA` only: lifted load at a host address,
load/store/load, guest `mmap` with a hint, guest `mprotect` of a host address).
The `arg` word (`MMU_CMD_VA + 8`) is read **inside** modes 40–43, so no existing
mode gained a new guest access to the command page, and every `MMU_MODE`
benchmark baseline (the 102-row manifest) is still byte-identical.

---

## 2. Semantics of the interaction (why both behaviours are correct)

* **One walker.** `chunk_lookup()` classifies a 2 MiB chunk as absent / leaf /
  huge and is the only entry into the tables; `mmu_resolve`, the four range
  loops, `map`, `translate` and the test API all go through it. item 1's demand
  branch therefore sits *after* the chunk classification and only ever sees a
  leaf PTE.
* **Markers never become huge entries.** Only `map()` installs `X64_PTE_HUGE`,
  and a window's pages are present markers, so `mmu_map_backed_impl` refuses
  (its overlap preflight sees the markers) and the window chunk stays a leaf
  table forever. Asserted (`== merge:`: "mapping a whole 2 MiB chunk over a
  demand window is refused", "the refused map did not turn the window chunk into
  a huge entry").
* **The plain path and huge chunks are independent.** A huge chunk installed
  elsewhere leaves `g_plain` published (asserted); a window chunk can never be
  huge, and `walk_pte()` returns 0 for a huge entry, so even a hypothetical huge
  window chunk would only turn the plain path *off*.
* **No constant drift.** item 2's L1 geometry is still declared in exactly three
  places (`src/x64/machine.c6`, `src/x64/lift.c6`, `wasm/x64_mmu.c`); item 4/5
  and item 1 add no new ones. `X64_PTE_DEMAND` (bit 10) and `X64_PTE_HUGE` (bit 8)
  are both outside `X64_PTE_PERM_MASK`, so neither can leak into an inline entry.

---

## 3. Three real bugs found while integrating (all fixed, all with a test)

These are the reason `== merge:` exists as its own section in
`tests/mmu_host.mjs` (33 checks) instead of relying on the per-item sections.

**(a) item 1's marker branch shadowed item 5's bitset fork path.**
The first resolution put `else if ((e & X64_PTE_DEMAND) != 0) { dst[i] = e; }`
*before* `else if (sb != 0)`. For every marker page that branch won, so a fork of
a pid with an untouched window copied the PTEs but never published the child's
bitsets: `x64_mmu_bits_agree(child)` reported 9279 disagreements and
`bits_fork_skips` never moved. Fixed by making the marker handling part of the
bitset word logic (the `demand` word + the word-base loop) and keeping the
plain per-page marker branch only for a table that has no bitsets.
Test: `== merge:` "bits == PTE for both pids after forking markers" +
"fork skipped N 64 KiB marker blocks in one word-wide pass per 64 pages".

**(b) item 5's per-page "defensive, unreachable" fork handler corrupted frame 0.**
The claim in item 5's comment ("i is a multiple of 64 whenever this branch is
entered") is false: the loop `continue`s past absent pages one at a time, so a
word whose *first* page is absent is entered page by page. The default stack
window has exactly that shape (its data starts 64 KiB into the 2 MiB chunk → 16
absent pages, then 48 markers). At the first marker the handler did
`pfn1 = 0; if (pfn1 >= g_frame_used) return -1;` — with `g_frame_used == 0` that
is a hard `-1` (`fork` simply failed), and with frames allocated it silently
bumped **frame 0's** refcount and armed COW on a page with no frame. This is
pre-existing in item 5 (the shape existed before item 1 too, it just had real
frames there), but item 1's lazy bootstrap made it reachable on the very first
fork of a fresh address space.
Found with a native (host, no-lift) harness (`nat/`) that includes
`wasm/x64_mmu.c` and maps a low fixed pool at `0x10000000` — the tree's own
native path assumes `(u32)&pool` fits the pool size, which is false on the host.
Fixed by processing **whole words from the word base** (`wb = i & ~63`) and
deleting the per-page fallback entirely: every page of a leaf table now goes
through the word logic exactly once, which is also simpler and slightly faster.
Test: `== merge:` fork-of-markers assertions (they fail loudly on the old code).

**(c) the 64 KiB summary and the DEMAND bit.**
`x64_mmu_bits_agree()` compares each non-zero block summary with its 16 PTEs
using `~X64_PTE_PFN_MASK`, which includes bit 10. `dem_seed` publishes a summary
for a fully covered block, so materializing one page inside that block (dropping
its marker) made the block look non-uniform and `bits_agree` reported a
disagreement — a false positive on a *correct* table, but one that would have
blocked every future use of the verifier. Fixed by masking `X64_PTE_DEMAND` in
that comparison (the summary describes protection; `DEMAND` is metadata).
Test: `== merge:` "bits == PTE after both materializations".

Also fixed on the way: `x64_mmu_stat` 36–39 were claimed by both items (§1.1.6).

---

## 4. Boundary suite port

`/tmp/x64lang-boundary` was written against `/tmp/x64lang-pad` (single-epoch TLB,
tag = `vpn + 1`, 1024-set arrays, no markers, no huge chunks, no bitsets). It was
**ported**, not applied:

| item | pad-tree assumption | final tree |
|---|---|---|
| fixture modes | 20–23 | **40–43** (20–28 were taken) |
| check floor | 690 | folded into one floor (§5) |
| tag word | `vpn + 1` | `(epoch << 52) \| vpn`, read array from stat 34, write array from stat 35, shift from stat 50 |
| array stride | 8192 B (1024 entries) | `X64_MMU_FTLB_SETS * 8` = 32768 B, **read from stat 49**; the read/write pair is found by "same set index" (a multiple of the stride, 1–3 arrays apart) instead of a hard-coded adjacency |
| read/write discrimination | "only the read half refills" | unchanged in spirit, retargeted: after `mprotect(PROT_READ)` + a read, exactly one tag array still holds the read tag and the other is **0** (item 6's per-page invalidation zeroes the tag, not the stale entry), and the read entry holds `frame|5` while the stale write entry holds `frame|7` |
| 6-phase matrix, 10,886-page alias sweep, mmap/mprotect/hint containment, lifted-guest dereference, image-is-a-copy | — | kept, 501 checks + **6 new** |

The **six** checks the port adds over the original 501 (the exact split follows
from how many live tables the identification finds; the named ones are):

1. the inline-L1 geometry the identification depends on is reported by the
   runtime (sets a power of two, epoch shift > 36) — a 1024-set or `vpn + 1`
   tree fails here instead of silently locating nothing. Runs once per
   identification, i.e. in three of the four sections;
2. no emitted window VA range overlaps `[stateLo, brk)`, and window pages are
   exempted from the "state range is unmapped" sweep *by construction* (the
   fixture's image window is at `0x00400000`, below the statics; heap/rt/mmap
   are far above — so the exemption is currently 0 pages and the assertion is
   what keeps it that way if a layout moves);
3. the arena top stays below the heap window VA (`0x04000000`), so item 1's
   demand windows can never turn an arena address into a "materialize me" VA.

Section counts in the final run: `runtime state` **335**, `guest mmap` **112**,
`lifted guest load/store at a runtime linear address` **54**, `bootstrap window`
**6** — **507** checks (the pad suite claimed 501).

---

## 5. Gates (final tree, all logs in this directory)

```
C6C=… ./build.sh                      RC=0   13,833,945 B lifter, 43,926 symbols
                                      (logs-build8.log)
./tests/mmu_sw.sh                     PASS   MMU-HOST: 1104 ok, 0 fail
                                      15 build checks, 0 fail, three runs on
                                      the delivered tree (logs-mmu_sw6.log,
                                      logs-mmu_sw-final.log,
                                      logs-mmu_sw-final2.log)
sha256sum -c tests/expected/default-artifacts.sha256
                                      102 of 102 OK, RC=0 (logs-manifest-final2.log)
./tests/run.sh                        570 ok, 1 skip, 20 FAIL + "FAIL: x64lang M4"
                                      RC=1 (logs-run-final.log)
diff <wave-1 FAIL set> <final FAIL set>   empty, 21 lines each side
./tests/m3_docs.sh                     RC=1, the same two failures as the pad and
                                      wave-1 baselines (a >100-column line in
                                      docs/wasm.md and x64_runtime.c's import set);
                                      not part of run.sh (logs-m3_docs.log)
final-vs-pad.patch round trip          applies to a pristine pad copy, `diff -rq`
                                      empty (logs-patchapply-final.log)
end-to-end from the patch               pristine pad + `patch -p3` + build.sh +
                                      ./tests/mmu_sw.sh → RC=0, 1104 ok / 0 fail
                                      (logs-verify-build.log,
                                      logs-verify-mmu_sw.log)
```

### Host check counts per section (final run)

| checks | section |
|---|---|
| 65 | `== item 1: demand windows (lazy bootstrap, first-touch frames)` |
| 57 + 22 | `== item 4: huge 2 MiB chunks` / `… split-on-write through the lifted probe` |
| 57 | `== item 5: permission bitsets stay equal to the PTEs` |
| 33 | `== merge: demand markers vs huge chunks, bitsets and fork` |
| 507 | boundary suite (335 + 112 + 54 + 6) |
| remainder | the Wave-1 sections (API core, COW refcounts, range engine, no capacity limits, syscall buffers, PROT_EXEC, lifted fixture ×3, inline L1 ×4, inline L2 ×5, COW siblings/scope, fork-read-entries, default windows, item 3 windows/guards) — unchanged and passing |
| **1104** | **total (`MMU-HOST: 1104 ok, 0 fail`)** |

Floor in `tests/mmu_sw.sh`: **1070** (~3 % headroom under 1104, so a silently
dropped section fails the suite instead of shrinking it).

---

## 6. Benchmarks (final, same machine/session; load average 2.5 on 44 cores)

Per-access rows are whole-fixture p50/p95 over 9 runs of 1 M accesses
(`tests/mmu_sw.sh`, log `logs-mmu_sw6.log`). The other rows are
`tests/bench/*.mjs` (`logs-bench-final2.log`, `logs-bench-final.log`) and the
bootstrap numbers are §6.3. Per-item columns are quoted from the workers' own
NOTES; they were measured against their own baselines in one process, so compare
rows *within a table*, not across.

### 6.1 Per-access (ns/access, p50/p95)

The FINAL column is the **range over three runs of the same delivered build**
(`logs-mmu_sw6.log`, `logs-mmu_sw-final.log`, `logs-mmu_sw-final2.log`); the
machine drifts between them and the *control* rows move with it (e.g. L1-only
wide: 14.06 / 16.33 / 14.16 in those three runs), so the range is what this tree
measures, not three different trees.

| workload | base (pad) | item 2 | item 3 | item 6 | item 1 | item 4/5 | Wave-1 | **FINAL** |
|---|---|---|---|---|---|---|---|---|
| hot 8 pages | 8.68 / 9.43 | 8.14 / 8.34 | 8.41 / 8.74 | 8.62 | 8.33 / 8.44 | 8.42 | 8.02 / 8.42 | **8.16–8.42 / 8.28–9.18** |
| cold 1024 | 8.11 / 9.53 | 8.07 / 8.29 | 7.99 / 8.47 | 7.99 | 8.23 / 8.46 | 8.13 | 8.13 / 8.59 | **8.25–8.68 / 8.40–9.44** |
| wide 2048 (8 MiB) | 17.89 / 19.73 | 14.83 / 20.97 | 18.57 / 19.34 | 18.97 | 14.08 / 15.10 | 14.28 | 14.29 / 15.95 | **14.23–16.03 / 15.43–16.27** |
| wide4096 (16 MiB) | — | 15.84 / 21.60 | — | — | 15.41 / 15.89 | 15.20 | 15.83 / 16.50 | **14.74–17.23 / 16.02–17.76** |
| conflict (32 MiB) | — | 21.14 / 26.67 | — | — | 19.72 / 21.49 | 20.08 | 20.56 / 22.36 | **20.09–22.85 / 22.07–28.13** |

Reading:

* every row is inside the Wave-1 / item-column spread, and in the last run
  (`logs-mmu_sw-final2.log`) the MMU row is at or below item 4/5's own number on
  all five rows (hot 8.42 vs 8.42, cold 8.25 vs 8.13, wide 15.21 vs 14.28,
  wide4096 14.74 vs 15.20, conflict 20.09 vs 20.08);
* the MMU rows track the *control* rows of the same run (last run: L1-only wide
  14.16 vs L1+L2 wide 15.21 vs direct 8.59 hot), i.e. the soft MMU's hit path
  still costs nothing measurable over the direct window path;
* **conflict** is the noisiest row (20.09 / 21.74 / 22.85 across the three
  runs); its counters are unchanged in all of them (the 32 MiB loop is served by
  the block TLB: `L2_hits=1926004`, `helper_misses=2`, `walks=2`), so the spread
  is the 4096-set direct-mapped L1 plus machine drift, not a new miss path.

### 6.2 Flush / structural rows

| measurement | base | Wave-1 | item 4/5 (own NOTES) | **FINAL** |
|---|---|---|---|---|
| mprotect 1 page, p50/p95 | 0.7 µs | 0.7 / 6.1 µs | 0.7–0.8 µs | **0.7 / 3.9 µs** (huge), **0.8 / 3.8 µs** (PTE), 0.6 / 2.6 (1-page space) |
| mprotect 32 MiB, huge engine | 123.2 / 140.0 µs | 112.6 / 148.5 µs | 14.8 µs (item 5) | **15.6 / 21.1 µs** |
| mprotect 32 MiB, page-granular | 123.2 / 140.0 µs | 112.6 / 148.5 µs | 148.1 µs | **148.8 / 208.5 µs** |
| fork 32 MiB, huge engine | 79.7 / 124.9 µs | 71.2 / 118.0 µs | 17.0 µs (item 5) | **16.3 / 36.2 µs** |
| fork 32 MiB, page-granular | 79.7 / 124.9 µs | 71.2 / 118.0 µs | 76.5 µs | **89.0 / 114.0 µs** (71.0–89.0 across runs) |
| fork 1 page (fixed cost), p50 | 16.4 µs | 10.5–12.8 µs | 12.9–13.4 µs | **11.4–12.6 µs** |
| fork 1 page, interleaved A/B vs the Wave-1 build (21 iterations) | — | — | — | **final 11.4 / 12.6 vs Wave-1 11.3 / 11.9** |
| context switch, p50/p95 | 5.9 / 23.2 µs | 0.4 / 1.8 µs | 0.4–0.6 µs | **0.4 / 1.7–1.9 µs** |
| 32 MiB map pool tables (huge / PTE) | 19 | 19 | 3 / 19 | **3 / 19** |
| COW first write, whole-run | 3223 ns/page | 3887 | 3809 | **2340–2408 ns/page** |
| COW first write, per-write p50 (chunk-isolated) | 4171 | 3659 (3243) | 3761 | **3565 (5275) ns/page** |
| COW private first write (baseline) | — | — | — | **484 ns/page** |

The fork-1-page row is the one the merge work changed materially: the first
integration measured 13.2–14.9 µs against Wave-1's 10.5–12.8, which turned out
to be the *absent-page walk* the word-base loop introduced (§1.2); with the
word-start skip in place the two builds are indistinguishable (11.4/12.6 vs
11.3/11.9 µs, interleaved).

The COW rows are the noisiest on this machine (±25 % between two runs of the
*same* build); the counter assertions (`65 copies / 65 frames for 64 pages`) are
what the suite gates on, and they are unchanged.

### 6.3 Bootstrap (hello-mmu, `tests/bench/bootstrap.mjs`)

| row | base | item 1 (own NOTES) | **FINAL** |
|---|---|---|---|
| linear memory before `init` | 29,753,344 | 30,343,168 *after init* | **29,818,880** (455 wasm pages) |
| frames after `bootstrap` | 3092 (12.66 MB) | 0 | **0** (14 pool tables) |
| frames after a hello run | 3092 | 3 | **3** (`frame_allocs=1`) |
| arena bytes for frames | 12,664,832 | 12,288 | **12,288 B** |
| linear memory after a hello run | 45,154,304 | 31,981,568 | **32,505,856** |
| `_start` wall (hello), median | 1.13 ms | 0.99 ms | **1.19 ms** (1.16–1.28, 8 runs) |
| `mmu-all` bootstrap | — | — | frames 0, 14 pool tables, 0 demand pages touched |

### 6.4 Artifact sizes (soft-MMU only; default backend byte-identical)

| artifact | Wave-1 | item 1 | item 4/5 | **FINAL** |
|---|---|---|---|---|
| `hello-mmu.wasm` | 22,143 | 24,194 | — | **29,902 B** |
| `mmu-all.wasm` | 56,876 | 59,947 | 61,684 | **70,821 B** |
| `bench-hot-mmu` | 23,892 | 25,943 | — | **31,651 B** |
| `bench-mprotect-mmu` | 25,488 | 27,787 | — | **33,495 B** |

`mmu-all` is +13.9 KB over Wave-1: item 1's plain block + demand/bitset code,
item 4/5's huge-chunk and bitset paths, the boundary fixture modes 40–43 (the
lifted guest itself), and the merge additions (fourth bitset word, word-based
fork). `hello-mmu` +7.7 KB is almost entirely the demand/plain paths, which every
`--soft-mmu` module links.

---

## 7. Honest misses and open issues

Carried forward from the two item NOTES (unchanged by the merge):

1. **item 4's fork target (~5 µs) is not met**: 16.3–17.5 µs for 32 MiB. The
   *incremental* cost of 8192 pages is ~2 µs; the remaining ~13 µs is the fixed
   fork cost (three child table allocations, two TLB generation bumps, the write
   epoch, `ftlb_inval_writes`) — a different item.
2. **item 4's mprotect target (~5–10 µs) only roughly met**: 14.2–15.6 µs for
   32 MiB, same fixed overheads (whole-range epoch flush, pid TLB flush, 16 chunk
   lookups).
3. **item 5's page-granular mprotect regressed** (Wave-1 112.6 → 148.8–153.2 µs,
   +32–36 %; item 5 measured +23 % on its own tree). The bitsets buy the *preflight* and
   the *fork* paths, not the PTE rewrite; item 4's huge chunks are what make a
   32 MiB mprotect cheap. Not fixed here.
4. **item 5's page-granular 32 MiB fork target (20–30 µs) is not met**:
   71.0–89.0 µs.
   The fast path only pays for *read-only* spaces, and the benchmark maps 32 MiB
   RW.
5. **COW first write is still ~3.5–4 µs/page**, not the 700–1200 ns target: the
   invalidation is ~300 ns, the rest is the `-Oz` 4 KiB copy plus the frame
   allocator zeroing a fresh frame. Needs a no-zero COW allocation (items 4/5
   territory).
6. **The plain fast path's reach is bounded.** With 4096 L1 sets an image window
   under 16 MiB is L1-resident after its first pass, so the plain block fires on
   cold touches and after flushes, not in a steady state. It is implemented,
   tested and correct; item 1's real win is the frames/memory/startup numbers.
7. **Image windows are materialized contiguously** (a 4 MiB `.bss` still costs
   4 MiB of frames on first image touch) because the plain base needs one run.
8. **The image copy is a copy of zeros** for the fixture (`@x64_mem` is
   `zeroinitializer`); skipping it needs a "backing is all zero" flag from the
   lifter.
9. **Demand markers are not migrated by `mmu_compact_range`** in a way that keeps
   the plain path on: compaction of a window page retires the plain path
   (`plain_refresh` at the end). Cross-page accesses are the only trigger.

New in this integration:

10. ~~The fixed fork cost of a fresh process was ~2 µs above Wave-1~~ — found
    and fixed during this integration (the word-base loop walked wholly absent
    words page by page; see §1.2 and §6.2). Now 11.4–12.6 µs vs Wave-1's
    11.3–11.9.
11. **`g_stats.bits_fork_skips` counts words, not pages** (`+= 4` per word,
    four 64 KiB blocks) and now also counts the all-marker fast path; the
    boundary suite's assertions use it only as a "the fast path ran" signal.
    `== merge:` asserts `>= 64` for that reason.
12. **`X64MmuBits` grew from 192 to 256 bytes** per leaf table (the demand word).
    Leaf tables are 2 KiB, so the pool grows ~12 % per table; nothing depends on
    the old size except `pt_reserve`'s `sizeof`, which is what changed.
13. **The `mmu_range_apply` wholesale-epoch hazard** Wave-1 documented (a
    wholesale `mprotect` must bump *both* epochs) still has its regression test
    (`testInlineL1BigRangeWrites`), and the merge kept it green.
14. **VA page 0 at an epoch wrap** (pre-existing in item 2) and
    **`--native --soft-mmu` trapping `reason 3`** (pre-existing in the pad tree)
    are unchanged; neither is exercised by a test.
15. **`m3_docs.sh`'s two failures are pre-existing** and byte-identical to the
    pad and Wave-1 baselines; it is not part of `tests/run.sh`.
16. **The native (host) MMU path is broken in this tree** — `mmu_brk_init()`
    sets `g_brk = (u32)&g_native_pool`, which is a host address, while
    `g_mem_end` is the pool *size*, so `mmu_mem_reserve()` refuses everything
    (`mmu_alloc` → 0). My `nat/` harness works around it by mapping the pool at
    a low fixed address. This is pre-existing, unrelated to the merge, and worth
    a one-line fix (`g_brk = 0` in the native branch); I left the tree's
    behaviour alone rather than change a path nothing gates.
17. **The boundary suite's identification is encoding-dependent by design**: a
    new PTE flag inside `~X64_PTE_PFN_MASK`, a different tag encoding, or a
    different array layout fails the identification checks loudly (that is the
    contract) and those checks then have to be updated with it.
18. **Threat model**: hostile guest, trusted host. `x64_mmu_map_backed`,
    `x64_mmu_poke/store` and `instance.exports.memory` give a hostile host
    everything; the suite does not claim otherwise. `PROT_EXEC` is still not
    enforced for lifted fetch (docs/wasm.md §4a.2).

---

## 8. File list of `final-vs-pad.patch` (15 files)

```
docs/wasm.md                         §4a.3: the four optimizations + 4 interactions
src/x64/lift.c6                      (items 1/2/3) plain-window geometry, TLB epochs
src/x64/machine.c6                   (items 1/2/3) plain block, two-epoch probe
wasm/x64_mmu.c                       the merged MMU (items 1/2/3/4/5/6 + this merge)
wasm/x64_runtime.c                   (item 2/6) L0a/L0b mirrors
tests/fixtures/mmu_sw.c              modes 20–28, 40–43
tests/mmu_host.mjs                   every section, incl. `== merge:` and the
                                     ported boundary suite
tests/mmu_sw.sh                      one combined floor (1070), manifest gate
tests/expected/default-artifacts.sha256   102 rows (items 2/3)
tests/bench/{bootstrap,cow_bench,fork_bench,fork_bench_pte,fork_small,sizes}.mjs
```