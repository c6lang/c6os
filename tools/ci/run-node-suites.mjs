#!/usr/bin/env node
/*
 * run-node-suites.mjs — the ONE list of deterministic Node suites.
 *
 * `make check-node-suites` and .github/workflows/tests.yml both invoke this
 * file, so the list, the per-suite environment and the timeout live in exactly
 * one place and cannot drift between the Makefile and CI.
 *
 * Every suite here is booted from the committed tree (no `web/dist` staging,
 * no network, no browser): `--dist web/x64-alpine` points the dist-relative
 * suites at the source tree, and `GUEST=` pins the guest wasm so a suite can
 * never silently test a different artifact than the page ships.
 *
 * Known-red suites are listed in KNOWN_RED with a TODO reason and are
 * reported (not silently skipped) on every run.  They are excluded from the
 * required gate until they are green; `--include-known-red` runs them anyway.
 *
 * A suite may also carry `timeoutMs` to raise the per-suite limit for work
 * that is legitimately slow (a headless browser); the default is --timeout-ms.
 *
 * How a suite is killed.  Each suite runs as the leader of its OWN process
 * group (`detached`) and its stdout/stderr go straight to a file descriptor,
 * never through a pipe.  Both halves matter, and one of them used to hang the
 * gate: a suite that forked a server (`--serve`) and then died left that
 * orphan holding the inherited write end of the runner's stdout pipe open, the
 * pipe never reached EOF, and the runner waited on it forever instead of
 * reporting a TIMEOUT and moving on.  Now the log is an fd the runner does not
 * read, so nothing can hold the runner open, and `kill(-pid)` removes the whole
 * group so no orphan survives its suite.
 *
 * A suite in SUITES may carry a `precheck`: it returns null to run, or one
 * line saying what is missing.  That is how a suite whose prerequisites are
 * external (a headless browser, a staged deploy, a lifted build artifact)
 * joins the gate without turning it red on a machine that has none of them:
 * the skip reason is printed on EVERY run, a skipped suite is never counted as
 * a pass, and where the prerequisites exist the suite really runs.
 *
 * Usage:
 *   node tools/ci/run-node-suites.mjs [--list] [--only id[,id]] [--verbose]
 *                                     [--include-known-red] [--fail-fast]
 *                                     [--timeout-ms N]
 *
 * Exit codes: 0 all required suites passed, 1 a required suite failed/timed
 * out, 2 usage error.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const GUEST_REL = 'web/x64-alpine/build/busybox-sh-uya.wasm';
const GUEST = path.join(REPO, GUEST_REL);
const LOG_DIR = path.join(REPO, 'build', 'ci-suites');
/* Ceiling on the kill itself: a suite's exit event must arrive within this
 * window after the group SIGKILL, otherwise the runner reports and moves on. */
const KILL_GRACE_MS = 5000;

/* The required gate.  `args` are appended to the script path; `env` is merged
 * over the parent environment.  Keep the order cheap-to-expensive so a broken
 * tree fails in seconds. */
const SUITES = [
	{
		id: 'image-cache',
		file: 'web/x64-alpine/tests/image-cache.test.mjs',
		args: [],
		why: 'OPFS firmware cache: put/last/get/clear roundtrip, pruning, quota fallback, ' +
			'schema/format eviction, and the Worker start-message decision — a reload must ' +
			'never inflate a cached .c6img.gz again (fake OPFS, no browser)',
	},
	{
		id: 'c6os-arch',
		file: 'tools/c6os-arch/contract.test.mjs',
		args: [],
		why: 'one shared arch contract + four end modules (browser/node/x64/esp32s3): ' +
			'hermetic conformance, descriptor and kernel-reuse checks only — no ' +
			'Chromium, no qemu, no hardware boot in this suite',
	},
	{
		id: 'default-image',
		file: 'web/x64-alpine/tests/check-default-image-node.mjs',
		args: [],
		why: 'the published page\'s DEFAULT image is ONE /2 container ' +
			'(image/image-uya.c6img.gz) built from the alpine:3.22-uya docker ' +
			'image\'s own rootfs: 526 entries and seven module rows — the ' +
			'image\'s own /bin/busybox as kind:"image" (that row is the guest, ' +
			'so no separate wasm is downloaded), the prebuilt agent as ' +
			'kind:"program" at /usr/local/bin/uya-agent and the five lifted ' +
			'util rows (getent, iconv, getconf, scanelf, apk) — and ImageFs + ' +
			'createRuntime({modules}) boots it with no upload (busybox --list ' +
			'is byte-identical to the image\'s own output, echo hello exits 0); ' +
			'a bad container is refused with a typed code, the priority is ' +
			'?firmware= > upload > bundled container, and the ' +
			'index.html/staging/pages.yml/rootfs-version.json wiring matches ' +
			'(no browser, no docker)',
	},
	{
		id: 'agent-image',
		file: 'web/x64-alpine/tests/check-agent-image-node.mjs',
		args: [],
		why: 'the OPT-IN agent image (image/image-agent.c6img.gz, built by ' +
			'web/x64-alpine/image/build-agent-image.mjs from Dockerfile.agent: alpine:3.22 + ' +
			'`apk add nodejs` + the host-local uya-agent ELF) is a SECOND /2 container whose ' +
			'kind:"image" entry row is byte-identical to the default image\'s /bin/busybox and ' +
			'whose kind:"program" row is /usr/local/bin/uya-agent: booted the page\'s way it runs ' +
			'busybox --list unchanged (2,031 B, same sha256) and execs the agent from a guest ' +
			'shell — full path AND bare name through the /usr/bin symlink — printing exactly ' +
			'`uya-agent 1.1.0` with exit 0 twice; node has no row, and the container records both ' +
			'why (manifest.notLifted: the lifter\'s MAX_INSNS line) and what it withheld ' +
			'(manifest.withheld) (no browser, no docker)',
	},
	{
		id: 'rootfs-cache',
		file: 'web/x64-alpine/tests/check-rootfs-cache-node.mjs',
		args: [],
		why: 'the rootfs DISTRIBUTION layer (web/rootfs-cache.mjs): a ' +
			'manifest is parsed and its fields required, the cache decision is a ' +
			'pure version compare (no row -> download, same version -> cache hit ' +
			'with zero requests, version moved -> download, manifest-unavailable ' +
			'-> boot the cached version, nothing cached -> typed error), the ' +
			'OPFS publish is atomic (temp object, verify on disk, commit ' +
			'index.json last, no half cache, rollback to a still-cached version ' +
			'costs 0 bytes), a sha/length mismatch caches NOTHING, mirrors fall ' +
			'through, a same-origin ./ URL is resolved against the manifest URL ' +
			'(a GitHub Release download URL is refused: no ACAO), and the ' +
			'committed rootfs-version.json still describes ' +
			'image/image-uya.c6img.gz byte-for-byte (fake OPFS + counting fake ' +
			'fetch, no browser, no network)'
	},
	{
		id: 'single-file-boot',
		file: 'web/x64-alpine/tests/check-single-file-boot-node.mjs',
		args: [],
		why: 'the single-file firmware actually BOOTS: one /2 container whose ' +
			'kind:"image" row is the guest and whose kind:"program" row is ' +
			'/usr/local/bin/uya-agent — through the page\'s own ' +
			'createRuntime() the busybox four (echo hello, --list 2,031 B and ' +
			'its sha256, sh -c "echo hi", df -h 67 B header) are byte-identical ' +
			'to the alpine:3.22-uya docker image\'s own output, and ' +
			'`uya-agent --version` typed in the shell prints `uya-agent 1.1.0` ' +
			'and exits 0 because PATH finds the name and execve() swaps in the ' +
			'container row (with the adapter\'s default PATH the same name is ' +
			'NOT found, so the Worker\'s envp is load-bearing) (no browser, no ' +
			'docker)',
	},
	{
		id: 'hosts',
		file: 'web/x64-alpine/tests/check-hosts-node.mjs',
		args: [],
		why: 'the /etc/hosts record the page installs over docker\'s 0-byte ' +
			'placeholder (`docker export` writes the run-time bind mount out ' +
			'empty, so `getent hosts localhost` answered rc 2 and `ping ' +
			'localhost` "bad address"): the installed bytes are the two lines ' +
			'`127.0.0.1<TAB>localhost\\n127.0.1.1<TAB>c6os\\n` exactly (35 B — ' +
			'the second names the kernel nodename; /etc/hostname is synthesized ' +
			'FIRST by installHostname and this record names it, see the hostname ' +
			'suite), the guest reads 35 B and `getent hosts localhost` answers ' +
			'`127.0.0.1 localhost localhost` with rc 0 (measured reverse lookup: ' +
			'`getent hosts 127.0.0.1` still answers localhost, the first record; ' +
			'`getent hosts 127.0.1.1` answers c6os), the record is read-only, ' +
			'the container\'s own row is still the zero-byte export, and a REAL ' +
			'image /etc/hosts (the minirootfs\'s 79 B file) is never replaced ' +
			'(no browser, no docker)',
	},
	{
		id: 'hostname',
		file: 'web/x64-alpine/tests/check-hostname-node.mjs',
		args: [],
		why: 'the /etc/hostname record synthesized over docker\'s 0-byte ' +
			'placeholder from the wasm kernel uname nodename "c6os" ' +
			'(abi/wasm-linux/wasm_linux_abi.c6, lx_uname field 1): the installed ' +
			'bytes are `c6os\\n` exactly (5 B, page-installed row, image mode ' +
			'kept), in the real guest `hostname` == `uname -n` == ' +
			'`cat /etc/hostname`, `getent hosts $(hostname)` rc 0 naming c6os ' +
			'and `getent hosts localhost` still rc 0, blank/all-NUL nameless ' +
			'files are synthesized, a REAL image /etc/hostname (the minirootfs ' +
			'`localhost\\n` and a synthetic `c6os-test\\n`) is never replaced, ' +
			'and the neighbouring placeholders are gated as-is (/etc/resolv.conf ' +
			'already synthesized, /.dockerenv the untouched 0 B marker) ' +
			'(no browser, no docker)',
	},
	{
		id: 'agent-cache',
		file: 'web/x64-alpine/tests/check-agent-cache-node.mjs',
		args: [],
		why: 'OPFS wasm-asset cache: first load fetches + inflates the gz once, the second ' +
			'load restores the inflated module with 0 body fetches and 0 inflates (only one ' +
			'HEAD revalidation), a deploy at the same URL is a miss, and corrupt/unavailable ' +
			'OPFS is a safe boot (fake OPFS + fake fetch, no browser)',
	},
	{
		id: 'term-lineheight',
		file: 'web/x64-alpine/tests/check-term-lineheight-node.mjs',
		args: [],
		why: 'the terminal cell must leave DejaVu Sans Mono\'s underscore a pixel of room: ' +
			'lineHeight 1.0 makes a 16px cell whose row (overflow: hidden) ends above the ' +
			'underscore ink row, so every "_" rendered as a space; parses the Terminal ' +
			'options out of page.js and re-checks the font tables when the .ttf is installed',
	},
	{
		id: 'procfs',
		file: 'web/x64-alpine/tests/test-procfs.mjs',
		args: [],
		why: '/proc text files (cpuinfo/meminfo/stat/uptime) are byte-exact and the cpuinfo model is not host-probed',
	},
	{
		id: 'procfs-fd',
		file: 'web/x64-alpine/tests/check-procfs-fd-node.mjs',
		args: [],
		why: '/proc/self/fd/<n> readlink answers from the caller fd row ' +
			'(tty -> its /dev/pts/<n>, pipe -> pipe:[id], file -> its path, ' +
			'closed -> ENOENT) so busybox tty works on the console pty',
	},
	{
		id: 'proc-mem',
		file: 'web/x64-alpine/tests/check-proc-mem-node.mjs',
		args: [],
		env: { GUEST },
		why: 'memory accounting is one definition on the real guest: resident is soft-MMU ' +
			'frames (not the linear-memory reservation), MemTotal is the live frame pools ' +
			'(not a hard-coded 2 GiB), MemFree stays positive on an idle guest / after 20 ' +
			'reaped children / with 3 co-resident children, a reaped child bills 0 and is ' +
			'gone from /proc, and repeated top -b -n 2 does not drift',
	},
	{
		id: 'net-host',
		file: 'web/x64-alpine/tests/test-net-host.mjs',
		args: [],
		why: 'adapter net imports: sockaddr encode/decode and the fd allocator contract',
	},
	{
		id: 'sockopt',
		file: 'web/x64-alpine/tests/check-sockopt-node.mjs',
		args: [],
		env: { GUEST },
		why: 'setsockopt(2) on the options every guest listener sets first: ' +
			'SO_REUSEADDR/SO_REUSEPORT/SO_SNDBUF/SO_RCVBUF/SO_BROADCAST answer 0 ' +
			'like Linux (they were -92 ENOPROTOOPT from the kernel\'s four-option ' +
			'allowlist, which killed every "start a server" path before bind), ' +
			'optlen < sizeof(int) is -EINVAL and a bad optval -EFAULT (both used ' +
			'to be returned with the wrong sign), unknown optnames and SO_LINGER/' +
			'SO_RCVLOWAT stay -ENOPROTOOPT instead of a blanket 0, SO_KEEPALIVE/' +
			'TCP_NODELAY still go through the kernel, bind+getsockname still work, ' +
			'and when gcc + the alpine:3.22-uya image are present the same ' +
			'option list is measured inside that image and must match',
	},
	{
		id: 'wayland-sys',
		file: 'web/x64-alpine/tests/check-wayland-sys-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the Wayland *client* syscall layer a lifted GUI app needs before ' +
			'it can draw one pixel (tests/linux/wl_demo.c, x64lang ' +
			'--backend=direct): socket(AF_UNIX,SOCK_STREAM) is an adapter-owned ' +
			'fd with no kernel row, connect(/run/user/0/wayland-0) builds the ' +
			'pair and exports the server end as rt.waylandEndpoints (path/fd/' +
			'end 1, readable/read/write/takeFd/sendFd/close), any other unix ' +
			'path is -ECONNREFUSED because this page has no bind/listen/accept, ' +
			'memfd_create(319)+ftruncate(77) own the sized shm record (76 is ' +
			'path truncate and 285 fallocate, both still -ENOSYS), ' +
			'mmap(MAP_SHARED,memfd) registers proc.shmMaps and munmap(11) drops ' +
			'it, SCM_RIGHTS travels through the pair instead of the blanket ' +
			'-EOPNOTSUPP (and works on a plain socketpair too), the real data ' +
			'plane stays write(2)/recvfrom(45) with glued and split messages ' +
			'reassembling, and sched_yield(24) is 0',
	},
	{
		id: 'heavy-run',
		file: 'tools/ci/check-heavy-run-node.mjs',
		args: [],
		/* Host-only, ~7 s: drives tools/ci/heavy-run.mjs as short-lived child
		 * processes, never builds a module and never forks a guest.  Every leg
		 * uses its own mkdtemp TMPDIR, so the heavy-run lock cannot collide
		 * with a real heavy run — and this list runs its entries one at a time
		 * (see the `for ... await runOne` loop), so no serial marker is due.
		 * It is ~7 s and not ~4 s because the RSS legs hold their peak across
		 * 12 sample windows (heavy-run.mjs SAMPLE_MS): the cost follows that
		 * interval, not this file. */
		why: 'the heavy-run mutex cannot silently stop locking: two concurrent ' +
			'instances (the second must refuse with rc 75, name the holder pid ' +
			'and never start its command), release after the holder exits, a ' +
			'non-zero status passed through with the lock cleaned up, --max / ' +
			'--max-rss usage errors, peak-RSS/wall/rc reporting and a dead ' +
			'holder\'s stale lock reclaimed — the private TMPDIR keeps the lock ' +
			'out of every real heavy run (no wasm, no guest, no docker)',
	},
	{
		id: 'wasm-size-report',
		file: 'tools/x64lang/check-wasm-size-report.mjs',
		args: [],
		why: 'the D5 size KPI is measured, not estimated: a synthesized module\'s wasm ' +
			'section table is hand-walked and must account for every byte (header + ids + ' +
			'size fields + payloads == file size) while raw/gz agree with independent zlib ' +
			'calls, and the shipped guest must report code at > 80% of the file, a data ' +
			'section, 0 < gz < raw, known section ids, and the same numbers through ' +
			'--json / --compare / --insns (offline, no lift, no wasm toolchain)',
	},
	{
		id: 'x87-golden',
		file: 'tools/x64lang/check-x87-golden.mjs',
		args: [],
		why: 'the §S4 x87 conformance corpus cannot rot: `gen --n 200` must reproduce the ' +
			'committed 800-row tools/x64lang/x87-golden.json byte for byte (sha256 in the ' +
			'log), so a hand-edited vector, a moved seed, a changed input set or a reference ' +
			'change that moves a single result fails; the file must keep its shape ' +
			'(800 rows, 200 per op, 20-hex-digit 80-bit values, finite inputs, a note per ' +
			'row, the 4 overflow and 8 -0 policy rows), the harness selftest must stay ' +
			'green with >= 72 assertions, the comparison must stay bit-exact (one 1-ULP ' +
			'change -> mismatches=1, ulp 1, exit 1, invisible to a double), and six rows ' +
			'plus the full 800-row sweep are re-derived with an independent BigInt ' +
			'exp/ln/atan reference (no bc, no floats, nothing imported from the tool)',
	},
	{
		id: 'x87-exact-golden',
		file: 'tools/x64lang/check-x87-exact-golden.mjs',
		args: [],
		why: 'the exact x87 d9 f0..ff corpus cannot rot: gen must reproduce the committed ' +
			'1216-row x87-exact-golden.json byte for byte (sha256 e0f072ed...), the shape ' +
			'and the edge rows (151 C2=1 rows, frndint ties in all four rounding modes, ' +
			'signed zeros, min-subnormal square roots, fxtract zero/denormal split, the ' +
			'fdecstp/fincstp TOP transitions) must stay, the harness selftest must stay ' +
			'green at 147 assertions, and the comparison must stay bit-identical to 64-bit ' +
			'significands with RNE - 0 ULP, no tolerance - so a tampered row or a reference ' +
			'change that moves one result fails',
	},
	{
		id: 'x87-group-audit',
		file: 'tools/x64lang/check-x87-group-audit.mjs',
		args: [],
		why: 'the §8.4 x87 measurement that orders S4a\'/S4b/S4c/S4d is pinned: the image\'s ' +
			'own musl libc is taken out of the committed image.bin at the offset its manifest ' +
			'records (nothing downloaded, sha256 6600020a… checked), and the audit must still ' +
			'say 24 sites / 17 bodies / 9 mnemonics present / the same 7 absent / ' +
			'exact_sites=11 / transcendental_sites=13 with the per-mnemonic and per-body counts ' +
			'of the plan; --verify must pass its 13 self-checks, --json and --md must be ' +
			'byte-identical across two runs, and an independent section-header scan must ' +
			'still find 84 `d9 f0..ff` byte pairs (24 instruction starts, 60 bytes inside an ' +
			'instruction, 0 data) — a decoder change, a new libc in the image or a drifted ' +
			'opcode table all fail here (host objdump only for the libc leg; a synthesized ' +
			'fixture covering the --listing offline mode always runs)',
	},
	{
		id: 'direct-coverage-inventory',
		file: 'tools/x64lang/check-direct-coverage-inventory.mjs',
		args: [],
		why: 'the S4 burn-down table cannot rot into a hand-edited number: on a synthesized ' +
			'3-ELF/2-unique/1-alias rootfs the inventory must still report the pinned shape ' +
			'(corpus "3 ELF files, 2 unique (1 aliases), 1 survey(s), 0 error(s)", refused=18 ' +
			'= x87 13 + xadd 5 with no unclassified sites), recover the refusal site back to ' +
			'the ELF vaddr by searching the bytes, write byte-identical JSON+MD on two ' +
			'--replay runs of the same transcript, treat a program the transcript does not ' +
			'cover as a survey error instead of 0 refusals, and reject a non-ELF --libs input ' +
			'by name (exit 2) — no x64lang build, no toolchain, no docker',
	},
	{
		id: 'goal-acceptance',
		file: 'tools/x64lang/goal-acceptance.mjs',
		args: ['--self-test'],
		why: 'the goal as one command cannot rot into a green-looking report: the five-row ' +
			'stage/verdict machinery must keep every row reportable when a later stage dies ' +
			'(an unrecorded row is BLOCKED, never a silent PASS) and exit 0 only when all five ' +
			'PASS; stage 3 must drive exactly the goal\'s four --argv/--label pairs in the goal\'s ' +
			'order (echo hello / --list / sh -c \'echo hi\' / df -h), and of those the df -h row is ' +
			'decided by the §5.3.2 channel (s5-df-columns), not by the gate\'s byte-only row — a raw ' +
			'df FAIL printed alongside a channel PASS is stage PASS with the row marked ' +
			'via-exclusion (the raw 67 B vs 6023 B numbers still printed in every case), a channel ' +
			'FAIL is stage FAIL, a channel BLOCKED is stage BLOCKED with its cause, a BLOCKED row ' +
			'makes the stage BLOCKED with the trap address / -ENOSYS named, a FAIL row makes it FAIL ' +
			'with the byte mismatch named, and a green verdict on the plan §5 four is refused by ' +
			'row; stage 2 must lift with --lift-all (the product path tools/x64-docker-guest.mjs ' +
			'uses for the page) and its row detail must name that product artifact, while the ' +
			'default walk must still be measured and printed as an informational line (its size, ' +
			'reachable= and the applet-dispatch sh -c trap) that never decides the stage — and a ' +
			'stage-3 PASS must be impossible from a guest lifted without --lift-all (the guard ' +
			'names the flag and the tool); the "from the image, not from source" guard must accept the ' +
			'image-shaped musl pair and refuse — by name — a glibc interpreter, a glibc NEEDED, a static ELF, ' +
			'aarch64, ELF32, a non-ELF, a truncated file, DWARF, .symtab, a wrong libc SONAME, a ' +
			'non-DYN libc and a byte mismatch; the /1 container plan, its reader and the ' +
			'--stats/--survey parsers (refused=, unsupported_insns= read from the lifter\'s own ' +
			'line shapes, null when absent) stay exact — no docker, no guest, no network',
	},
	{
		id: 'cpuinfo',
		file: 'web/x64-alpine/tests/check-cpuinfo-node.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'real guest `cat /proc/cpuinfo` matches the fixed virtual CPU model',
	},
	{
		id: 'pipe2',
		file: 'web/x64-alpine/tests/smoke-pipe2-node.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'real shell pipeline `echo hi | cat`',
	},
	{
		id: 'x4d',
		file: 'tests/x4d/test-x4d.mjs',
		args: [],
		env: { GUEST, ARGV: '["busybox","sh","-c","echo hi; ls /; exit"]' },
		why: 'X4d real process model: fork=1 execve=1 wait4=0 on the shipped guest',
	},
	{
		id: 'kill-semantics',
		file: 'web/x64-alpine/tests/check-kill-semantics-node.mjs',
		args: [],
		env: { GUEST },
		why: 'kill(2) existence semantics: a reaped pid answers ESRCH with rc=1, a live ' +
			'kill delivers (rc=0) and its freed slot is reused safely, and no process ' +
			'ever inherits a poisoned SIGKILL (exit 137) — the stale pid->slot map regression',
	},
	{
		id: 'applets',
		file: 'web/x64-alpine/tests/check-full-applets-node.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'the shipped guest really is the 48-applet BusyBox (the manifest is re-checked by check-wasm-provenance)',
	},
	{
		id: 'seq',
		file: 'web/x64-alpine/tests/check-seq-node.mjs',
		args: [],
		why: '`seq` is a BusyBox applet that formats every number ' +
			'through musl\'s %f engine, so it gates the guest\'s x87 float path ' +
			'end to end: `seq 1 5`, `seq 1 3`, `seq 5`, `busybox seq 1 5` and ' +
			'`seq 1 100000 | tail -1` must print docker\'s bytes ' +
			'(alpine:3.22-uya, re-measured when docker is here) and exit 0 with ' +
			'no host diagnostic — today the product comes back from the lifted ' +
			'x87 multiply as a zero with an unnormalised exponent, fmt_fp\'s limb ' +
			'loop never converges, and the run-away store leaves the stack row as ' +
			'`bad guest address 0x7fffff811010 width 0x4` (exit 134); a red row ' +
			'names the x87 lowering, never the window check',
	},
	{
		id: 'parity',
		file: 'tools/x64lang-parity.test.mjs',
		args: [],
		/* The docker/image leg builds a 44 MB guest (~20 min cold), so the gate
		 * keeps it opt-in; run the file without this variable (or run
		 * `x64lang-parity.mjs run --image ...` by hand) for full coverage. */
		env: { X64LANG_PARITY_NO_IMAGE: '1' },
		why: 'native-vs-wasm byte parity (stdout/stderr/rc) for the §6.4 corpus: corpus schema, first-diff formatting, normalization policy, the fixture legs, the default direct backend with its window-table host, and per-case backend declarations',
	},
	{
		id: 'df-columns',
		file: 'tools/x64lang/s5-df-columns.test.mjs',
		args: [],
		why: 'the §5.3.2 exclusion for `df -h` (§5.3 item 5): the 67-byte header is compared ' +
			'byte-for-byte while the statfs value columns and the mount-namespace row set are ' +
			'excluded with a reason, every guest row must be backed by the guest\'s own ' +
			'/proc/mounts (a row no mount declares FAILS, it is never waived), and the verdict ' +
			'line always says "PASS via §5.3.2" (no docker, no guest)',
	},
	{
		id: 'shell-netfs',
		file: 'web/x64-alpine/tests/check-shell-netfs-node.mjs',
		args: [],
		env: { GUEST },
		why: '/etc/resolv.conf, /usr/bin/curl, the $ENV curl() fragment and shebang execve',
	},
	{
		id: 'dns-tcp',
		file: 'web/x64-alpine/tests/check-dns-tcp-node.mjs',
		args: [],
		why: 'net worker DNS-over-TCP first, DoH fallback, honest SERVFAIL/timeout/no-relay (114 assertions)',
	},
	{
		id: 'wget-tls',
		file: 'web/x64-alpine/tests/check-wget-tls-node.mjs',
		args: [],
		env: { GUEST },
		why: 'socketpair(2): adapter pair contract plus the real guest following http -> https ' +
			'through a real relay and a real TLS 1.2 handshake (the live "wget: socketpair: ' +
			'Function not implemented")',
	},
	{
		id: 'pty',
		file: 'web/x64-alpine/tests/check-pty-node.mjs',
		args: [],
		env: { GUEST },
		why: 'devfs (/dev/null,/dev/zero,/dev/tty) and the first pty pair; green after the TIOCSCTTY fix',
	},
	{
		id: 'termios36',
		file: 'web/x64-alpine/tests/check-termios-guest36-node.mjs',
		args: [],
		env: { GUEST },
		why: 'ioctl(TCGETS/TCSETS) copies the 36-byte kernel uapi struct termios on the ' +
			'guest side (a 60-byte copy overran the caller and killed the uClibc guest)',
	},
	{
		id: 'isatty',
		file: 'web/x64-alpine/tests/check-isatty-node.mjs',
		args: [],
		env: { GUEST },
		why: 'isatty(3) is ioctl(fd, TIOCGWINSZ) == 0, not TCGETS: only a terminal ' +
			'may answer it (0/1/2 -> 0, a regular file or a pipe -> ENOTTY, a closed ' +
			'fd -> EBADF), on the page path and on the raw kernel syscall alike — the ' +
			'fs-ioctl fallback used to synthesize geometry for every descriptor, so ' +
			'`test -t` was true for a redirected stdout',
	},
	{
		id: 'winsize',
		file: 'web/x64-alpine/tests/check-winsize-node.mjs',
		args: [],
		env: { GUEST },
		why: 'ioctl(TIOCGWINSZ) answers the page\'s real geometry instead of a ' +
			'compiled-in 24x80 (120x40 -> 90x30, read back out of guest memory, kernel ' +
			'and adapter paths alike), TIOCSWINSZ is remembered per terminal, and each ' +
			'resize raises exactly one SIGWINCH — a TUI sized for a width the renderer ' +
			'does not have is the "ragged dialog box" report',
	},
	{
		id: 'getuid',
		file: 'web/x64-alpine/tests/check-getuid-node.mjs',
		args: [],
		env: { GUEST },
		why: 'getuid/geteuid/getgid/getegid and getgroups/getresuid/getresgid answer ' +
			'uid/gid 0 through the guest dispatch (the pinned runtime used to answer ' +
			'102/104/107/108 with -ENOSYS, so busybox `id -u` printed 4294967258)',
	},
	{
		id: 'vfs-fd',
		file: 'web/x64-alpine/tests/check-vfs-fd-node.mjs',
		args: [],
		env: { GUEST },
		why: 'recycled 256-slot host fd pool under fd churn (the `top: no process info` class of bug)',
	},
	{
		id: 'writev',
		file: 'web/x64-alpine/tests/check-writev-node.mjs',
		args: [],
		env: { GUEST },
		why: 'writev(2) (nr 20), the syscall musl stdio writes through: every iovec is ' +
			'written in order through write(2)\'s own console-tagging path, -EBADF before ' +
			'any byte, -EINVAL/-EFAULT like Linux, and the df guest gets its header back ' +
			'(0 B with exit 0 before this)',
	},
	{
		id: 'ping',
		file: 'web/x64-alpine/tests/check-ping-node.mjs',
		args: [],
		env: { GUEST },
		why: 'raw ICMP through the relay, real RTT, honest errno, DNS via the relay answer',
	},
	{
		id: 'ping-loopback',
		file: 'web/x64-alpine/tests/check-ping-loopback-node.mjs',
		args: [],
		env: { GUEST },
		why: '`ping -c 3 127.0.0.1` with NO net bridge (the wasm kernel links no ' +
			'ICMP stack, so a loopback probe used to die in socket(2) with ' +
			'"can\'t create raw socket"): three real probes, three replies with ' +
			'seq=0,1,2, a true 3/3 0%-loss statistics block, not one ' +
			'"recvfrom: Resource temporarily unavailable" line, every reply backed ' +
			'by a probe the host really reflected, and 192.0.2.1 refused ' +
			'(sendto: Network unreachable) instead of answered',
	},
	{
		id: 'ping-loopback-bridge',
		file: 'web/x64-alpine/tests/check-ping-loopback-bridge-node.mjs',
		args: [],
		env: { GUEST },
		why: '`ping -c 3 127.0.0.1` on the DEPLOYED page shape, i.e. WITH a ' +
			'relay configured (that is what index.html sets, so SocketHost owns ' +
			'the raw ICMP descriptor): three replies seq=0,1,2 with ttl=64, a true ' +
			'3/3 0%-loss statistics block, no "recvfrom: Resource temporarily ' +
			'unavailable", and a relay stub that counts every ICMP echo request it ' +
			'was asked for records ZERO for 127/8 (it answers such a probe with ' +
			'-EAGAIN on purpose, so a regression cannot hide); 127.0.0.53 is local ' +
			'too, and a non-loopback probe is still measured by the relay',
	},
	{
		id: 'ping-container-guest',
		file: 'web/x64-alpine/tests/check-ping-container-guest-node.mjs',
		args: [],
		why: 'the /2 container route with the signal-capable fallback guest substituted for the direct kind:"image" guest at boot AND in the execve store (worker.js splice): ping -c 3 127.0.0.1 prints seq=0,1,2 with handlerDelivery true and no EAGAIN flood; CHECK_PING_CONTAINER_GUEST_NO_SPLICE=1 leaves the direct row resolvable by explicit `busybox ping` and must fail (the red control the suite never runs)',
	},
	{
		id: 'uya-agent-container',
		file: 'web/x64-alpine/tests/check-uya-agent-container-node.mjs',
		args: [],
		why: 'bare `uya-agent` under the substituted signal-capable guest on the /2 container route (no staged agentWasm): runModule falls back to the installed kind:"program" agent run as a child process, version banner prints with $?=0 twice in a row, the shell prompt survives and handlerDelivery is restored true afterwards; pre-fix it died with -ENOSYS -> `c6os module run failed` (126)',
	},
	{
		id: 'sleep',
		file: 'web/x64-alpine/tests/check-sleep-node.mjs',
		args: [],
		env: { GUEST },
		why: '`sleep` takes real wall time on the wasm port (the kernel\'s nanosleep ' +
			'used to jump its virtual clock and return at once): `sleep 1` in the real ' +
			'guest shell returns in [0.9 s, 2.5 s] with $?=0, `sleep 5` + ^C gives the ' +
			'prompt back in < 1.5 s with $?=130 in the SAME shell and never trips the ' +
			'page\'s 1 s frozen-beat restart, and CLOCK_MONOTONIC before/after the sleep ' +
			'moved by >= the requested time and no further than the wall clock',
	},
	{
		id: 'ping-interrupt',
		file: 'web/x64-alpine/tests/check-ping-interrupt-node.mjs',
		args: [],
		env: { GUEST },
		why: '`ping qq.com` + ^C against the page\'s own liveness rule (guest in a ' +
			'Worker, decideInterrupt() on the main thread): the 5 s blocking ICMP ' +
			'recvfrom is spent in 100 ms poll slices, so no queued ^C ever reaches ' +
			'the 1 s grace -- statistics print, prompt returns, no interrupt-undeliverable ' +
			'restart; $? is the guest\'s own status (0 with replies, 1 without, 130 for ' +
			'sleep) and a frozen guest thread still escalates, so the rule is intact',
	},
	{
		id: 'container-ping-interrupt',
		file: 'web/x64-alpine/tests/check-container-ping-interrupt-node.mjs',
		args: [],
		why: 'the /2 container route (guest links no signal engine): `ping qq.com` ' +
			'+ ^C ends in <=300 ms with $?=130, a ^C/kill -INT 1 at an idle prompt ' +
			'is taken and dropped at pid 1 instead of killing the session, and an ' +
			'8 s run without ^C shows no -EINTR storm (one recvfrom path, bounded ' +
			'interrupts); probe >= 2 is the documented second stage',
	},
	{
		id: 'shell-agent',
		file: 'web/x64-alpine/tests/smoke-shell-agent-node.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'shell -> uya-agent TUI -> Ctrl-C -> shell on the shipped gz-only agent module',
	},
	{
		id: 'tty-nested',
		file: 'web/x64-alpine/tests/check-tty-nested-node.mjs',
		args: [],
		env: { GUEST },
		why: 'a nested pty the way `/tty` needs one: a forked guest gets the slave as its ' +
			'controlling terminal, both directions carry data through the line discipline, ' +
			'the master reads -EIO (not a hang) after the child exits, poll() reports ' +
			'POLLIN|POLLHUP and stays 0 when idle, and `/tty` stays inside the agent while ' +
			'the outer console keeps working',
	},
	{
		id: 'tty-freeze',
		file: 'web/x64-alpine/tests/check-tty-freeze-node.mjs',
		args: [],
		why: 'the /tty pane inside the real uya-agent TUI takes typed input and ' +
			'Ctrl-P (echo + frame growth), kill(0,SIGTTIN)/TIOCGPGRP stay far below ' +
			'spin scale, and the console shell still does job control after the ' +
			'pane round-trip (background + fg %1, read from /dev/tty, [ -t 0 ] ' +
			'false on a redirected file)',
	},
	{
		id: 'tui-frame',
		file: 'web/x64-alpine/tests/check-tui-frame-node.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'the uya-agent TUI frame measured from the guest\'s own byte stream: every box ' +
			'row is rectangular under East-Asian-Width math (wide/combining characters are ' +
			'2/0 cells, not 1) and the borders move when the requested width changes ' +
			'(80 vs 120 columns) — the "popup borders do not line up" report pinned end to end',
	},
	{
		id: 'load-interrupt',
		file: 'web/x64-alpine/tests/check-load-interrupt-node.mjs',
		args: [],
		why: 'a ^C on the loading screen is swallowed (ring cleared, one notice) and never ' +
			'restarts the boot a busy loader is performing, while the post-prompt ' +
			'interrupt-undeliverable escalation (frozen beat >= the grace) still restarts; ' +
			'pure decision function, no browser',
	},
	{
		id: 'agent-tls',
		file: 'web/x64-alpine/tests/check-agent-tls-policy-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the shipped uya-agent\'s TLS trust model from inside the x64 guest: ' +
			'`--print-config` reports tls_verify = tofu with a writable pin store, an unseen ' +
			'leaf is pinned and a rotated leaf for the same host fails closed without ' +
			'touching the pin, `--ca-bundle` is the TOFU learn input (not chain mode), and ' +
			'chain mode reads only the three hard-coded bundle paths — so the next ' +
			'"certificate problem" report is diagnosed instead of guessed',
	},
	{
		id: 'agent-net',
		file: 'web/x64-alpine/tests/check-agent-net-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the shipped uya-agent\'s whole network chain from inside the x64 guest against ' +
			'local mocks: guest DNS through the page UDP/53 relay contract -> guest TCP -> ' +
			'in-guest TLS with TOFU pinning the mock leaf -> POST /v1/responses HTTP 200, ' +
			'with stats().syscalls proving socket(41)/connect(42)/sendto(44)/recvfrom(45)/' +
			'setsockopt(54) and no -ENOSYS/-EINVAL/-EFAULT on that path — so ' +
			'"网络或 TLS 校验" is never again guessed from a single page screenshot',
	},
	{
		id: 'agent-continue-loop',
		file: 'web/x64-alpine/tests/check-agent-continue-loop-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the uya-agent *turn loop* past a clamped answer -- the user\'s "调用 2-3 次 ' +
			'API 就卡死": a mock HTTPS endpoint answers the first 3 turn requests with ' +
			'response.incomplete / incomplete_details.reason = max_output_tokens (the shape ' +
			'the agent answers by appending 继续 and asking again), and the 4th POST must ' +
			'still reach the endpoint, carry the partial text, and put its reply on the ' +
			'TUI screen inside 90 s. Before the fix it never did: the direct module\'s ' +
			'16 MiB mmap window was a one-way bump (munmap(2) accepted as a no-op), musl ' +
			'mallocng and Rust\'s allocator freed 12.4 MiB of the 14.7 MiB they mapped over ' +
			'three TLS turns, and every later mmap(2) answered -ENOMEM -- the agent retried ' +
			'the allocation (~20 000 syscalls, no relay call) and the turn never reached ' +
			'connect(2). The fix puts a munmap(2) range back on the window\'s released list ' +
			'and lets the next mmap(2) take it',
	},
	{
		id: 'agent-tui-epoll',
		file: 'web/x64-alpine/tests/check-agent-tui-epoll-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the uya-agent *TUI* — the program that puts the session on the async ' +
			'runtime — boots inside the shipped x64 container, reaches a mock endpoint and ' +
			'puts the reply on the screen: epoll_create1(291)/ctl(233)/wait(232) are answered ' +
			'by the adapter (before the epoll rows the guest saw -ENOSYS at its first ' +
			'epoll_create1, rt_run() returned RT_RC_FAILED and the TUI never opened a socket, ' +
			'which is what "uya-agent 网络通了，TUI 里不行" was), then socket(41)/connect(42)/' +
			'sendto(44)/sendmsg(46) with a streaming POST /v1/responses and no negative ' +
			'syscall. check-agent-net-node.mjs stays green through that failure because ' +
			'--probe never enters the event loop',
	},
	{
		id: 'agent-fork-memory',
		file: 'web/x64-alpine/tests/check-agent-fork-memory-node.mjs',
		args: [],
		why: 'one agent tool round must not pin a whole guest image after its ' +
			'fork+exec+wait child is reaped: a `uya-agent --chat --no-tui` turn ' +
			'with a mock endpoint scripting 5 bash tool calls runs all 5 rounds ' +
			'and LOOP-OK, while stats().snapshotRetainedBytes stays below one ' +
			'image (pre-fix it grew 69.7 -> 100.3 -> 130.8 -> 161.4 -> 191.9 -> ' +
			'222.5 MiB, +30.6 MB per fork) and parent RSS from the 2nd fork ' +
			'sample to the end grows < 64 MiB; ADAPTER=<pre-fix copy> is the red ' +
			'knob',
	},
	{
		id: 'parity-applets',
		file: 'tools/x64lang-parity-applets.test.mjs',
		args: [],
		why: 'all-applet native-vs-wasm parity corpus: 405/405 entries (404 listed + the ' +
			'multicall busybox applet), an acceptance-tested invocation or a declared ' +
			'exclusion reason per applet, byte-identical generator output, and the ' +
			'runner --list/--dry-run interfaces (no docker, no wasm)',
	},
	{
		id: 'parity-fork',
		file: 'tools/x64lang-parity-fork.test.mjs',
		args: [],
		why: 'the direct backend\'s fork/execve/wait4 bridge on the real parity guest: ' +
			'the replay child resumes with 0 while the parent gets its pid, execve keeps ' +
			'the pid, wait4 hands the parent the child\'s status, a forked child inherits ' +
			'the parent\'s descriptors (redirections and pipes included), and ' +
			'sh -c "cp ... && cat ..." / zcat match native (skips when the ~40 MB guest ' +
			'is not built)',
	},
	{
		id: 'guest-args',
		file: 'tools/x64-docker-guest.args.test.mjs',
		args: [],
		why: 'x64-docker-guest backend wiring: the direct/ir x64lang argv (both get ' +
			'--soft-mmu --lift-all; only the direct one bakes --argv), --backend > ' +
			'$X64LANG_BACKEND > direct precedence, no auto, and the failure-hint classes ' +
			'(stripped-entry, unsupported instruction, dynamic ELF, stale-x64lang, none) ' +
			'from stderr fixtures (no docker, no x64lang, no wasm toolchain)',
	},
	{
		id: 'dynamic-resolver',
		file: 'tools/x64-docker-dynamic.test.mjs',
		args: [],
		why: 'the dynamic-image resolver (stage D2): ELF64 PT_INTERP/DT_NEEDED/SONAME/' +
			'RUNPATH parsing, in-memory rootfs SONAME index (musl path file included), and a ' +
			'refused-not-partial module plan for a missing NEEDED (the zig libc.so vs musl ' +
			'SONAME near-miss stays an error), >16 modules, a >16 MiB module and a glibc ' +
			'loader — the four hard limits a lifter must never discover at lift time ' +
			'(synthesized ELFs, no docker, no x64lang, no network)',
	},
	{
		id: 'linux-syscall-errors',
		file: 'tools/wasm-linux-abi/check-linux-syscall-errors.mjs',
		args: ['web/x64-alpine/c6os/build/wasm-load/c6os.wasm'],
		why: 'the design\'s 620-probe number matrix as an enforced gate on the committed ' +
			'kernel: all 78 handled x86-64 numbers keep a proven error path (66 ' +
			'success+errno; 12 named success-only allowlist entries, each with the reason it ' +
			'has no error path), 0 errno-only / 0 zero-hit / 0 generic probes, and the 12 ' +
			'honest refusals (12/43/46/47/48/49/50/51/52/53/288/299) stay -ENOSYS at the ' +
			'source, runtime and corpus level — a half-implemented number, a legacy rewire or ' +
			'an implemented brk/accept/bind turns it red',
	},
	{
		id: 'page-syscalls',
		file: 'tools/wasm-linux-abi/check-page-syscalls.mjs',
		args: ['--dist', 'web/x64-alpine'],
		why: 'freezes what the real page workload reaches: the 50 shell commands and the 27 ' +
			'syscall numbers they hit (26/78 handled, 49:bind served above linux_syscall) are ' +
			'a baseline, so a broken applet/VFS path or a syscall that stops being dispatched ' +
			'cannot silently narrow coverage — the 52 handled-but-unreached numbers stay as an ' +
			'explicit pending list and any new number is reported as progress (offline, no ' +
			'docker, no kernel build)',
	},
	{
		id: 'c6app-sign',
		file: 'tools/c6app-sign.test.mjs',
		args: [],
		why: 'c6app signing (§8): canonical digest stability, ed25519/p256 signatures, ' +
			'trust.d/revoked.d + require/allow-unsigned/strict policy, the artifact tamper ' +
			'matrix, TOFU key rotation, and the sign->verify CLI round-trip',
	},
	{
		id: 'c6sig',
		file: 'tools/guest-installer/test-c6sig.mjs',
		args: [],
		why: 'C c6os-app verifier (§8): canonical manifest digest byte-identical to the ' +
			'JSON canonicaliser in tools/c6app-manifest.mjs, attributed ed25519/SHA-256, ' +
			'trust.d + revoked.d under all three policies, the tamper matrix ' +
			'(manifest byte, artifact byte, wrong key, unknown keyId, revoked key), ' +
			'gzip containers and the documented c6os-verify exit codes',
	},
	{
		id: 'x64lang-install',
		file: 'tools/x64lang-install.test.mjs',
		args: [],
		why: 'host installer: ELF classification, NEEDED/SONAME, content-addressed cache hit, ' +
			'byte-identical manifest, failed[] reasons, /2 firmware round-trip, adapter module store, ' +
			'c6os-app/1 signature verification + provenance + verify-installed ' +
			'(hermetic stub translator; real x64lang legs are skipped without X64LANG_BIN)',
	},
	{
		id: 'agent-dns-fork-replay',
		file: 'web/x64-alpine/tests/check-agent-dns-fork-replay-node.mjs',
		args: [],
		env: { GUEST },
		why: 'the fork replay carries a receive payload: an agent tool round behind a ' +
			'*hostname* endpoint (the resolver closes its UDP socket before the tool fork) ' +
			'must still complete — two POST /v1/responses requests, the tool child replays ' +
			'to its fork and execs, the reply renders, and the adapter log has no ' +
			'`fork replay ... diverged`. Pre-fix the replayed recvfrom(45) returned 54 ' +
			'with the buffer still holding the query the child had rebuilt, the DNS parse ' +
			'failed, the replay diverged (a munmap(11) where the record had socket(41)), ' +
			'the child never exec\'d and the parent spun at ~100% CPU in wait4 with the ' +
			'page frozen. The plain-HTTP-to-127.0.0.1 control in the same suite (no DNS ' +
			'query at all) is the causality half: it passes either way, so the hostname ' +
			'scenario is what pins the receive.',
	},
	{
		id: 'check-wayland-server-node',
		file: 'web/x64-alpine/tests/check-wayland-server-node.mjs',
		args: [],
		env: {},
		why: 'the transport-free Wayland server core (web/x64-alpine/web/' +
			'wayland-server.mjs), the JS half of the c6wl split, driven by a ' +
			'scripted byte stream: wire encoding (header `oid,(size<<16)|opcode`, ' +
			'string length INCLUDING the NUL — the G5 bug that made Chrome bind ' +
			'nothing), exactly the 5 globals of wire.h with c6wl\'s versions and ' +
			'bind under the id the CLIENT chose, shm.format ARGB8888 before ' +
			'XRGB8888, seat capabilities+name, output geometry/mode/done at the ' +
			'server size, the xdg-shell configure PAIR in order (toplevel.configure ' +
			'first, xdg_surface.configure with a moving serial last) on ' +
			'get_toplevel and again on the first commit with ack_configure ' +
			'accepted, create_pool consuming the out-of-band fd TOKEN (no memory ' +
			'read), attach/damage/frame silent until commit, the first real commit ' +
			'entering pointer(+frame)+keyboard then completing the frame callback ' +
			'with callback.done + display.delete_id, the buffer released on the ' +
			'NEXT commit only, 16.16 pointer coordinates reaching the mapped ' +
			'surface through postMotion/postButton/postKey, postResize ' +
			're-configuring every toplevel, sync/destroy replying delete_id, two ' +
			'clients keeping two id namespaces and two queues apart, and a partial ' +
			'or unknown request ignored instead of fatal (no adapter, no socket, ' +
			'no browser, no guest)',
	},
	{
		id: 'check-gui-page-node',
		file: 'web/x64-alpine/tests/check-gui-page-node.mjs',
		args: [],
		env: {},
		why: 'the page integration of the Wayland stack (web/x64-alpine/web/' +
			'gui-layout.mjs), the seam between the W1 endpoint and the W2 server ' +
			'core: a SharedArrayBuffer layout both sides derive from its header ' +
			'alone (control words + an input ring + one double-buffered pixel ring ' +
			'per window slot, a foreign buffer refused rather than blitted); ' +
			'XRGB8888 read out of the CLIENT\'s own memory through readMem/shmWindow ' +
			'and published as RGBA8888 with head/tail atomics, so a producer past a ' +
			'hidden page counts drops instead of corrupting the frame under the ' +
			'reader; the input ring draining FIFO with a full ring refused; the ' +
			'window table (toplevel -> slot -> canvas) with cascade placement, slot ' +
			'reuse after an unmap and exactly one focused window; the pump driving a ' +
			'fake endpoint whose bytes arrive split at arbitrary boundaries, with the ' +
			'SCM_RIGHTS record resolved to (pid, va, len, off) and a commit naming an ' +
			'unknown token publishing nothing; then the real demo — wl_demo\'s exact ' +
			'request stream against the real server core: one client is one window, ' +
			'three commits are three frames in the ring with the green square at ' +
			'x0 = 100/300/500 on the 1280x800 red background, a second client is a ' +
			'second slot whose motion/button/key reach ITS pointer and nobody ' +
			'else\'s, the close button producing xdg_toplevel.close, the client\'s ' +
			'destroy producing the unmap and set_title reaching the titlebar; the ' +
			'page-side keycode/button/local-point/clamp helpers, and the wiring of ' +
			'worker.js and page.js including that every tty message type and the tty ' +
			'layout itself are untouched (no adapter boot, no browser, DOM stubbed ' +
			'out)',
	},
	{
		id: 'chromium-gui-page',
		file: 'web/x64-alpine/tests/check-gui-page-chromium.mjs',
		args: [],
		env: {},
		/* IN the gate when the three external things it needs are present:
		 * a headless Chromium, a staged deploy (web/dist) and the two lifted
		 * clients (`make wl-demo`, `make wl-input-demo`).  Without them it is
		 * SKIPPED with the command that builds the missing piece, so a tree
		 * with no browser stays green and a tree with one gets the real run.
		 * The candidate lists mirror that test's DEMO_PROGRAMS. */
		/* Boot (~40 s on this machine) + four legs + a browser start; 300 s is
		 * not enough on a loaded box and a TIMEOUT would say nothing. */
		timeoutMs: 900000,
		precheck: () => {
			const chromium = process.env.CHROMIUM || '/usr/bin/chromium';
			if (!fs.existsSync(chromium)) {
				return 'no headless Chromium at ' + chromium + ' (set $CHROMIUM)';
			}
			const dist = process.env.C6OS_DIST
				? path.resolve(process.env.C6OS_DIST)
				: path.join(REPO, 'web', 'dist');
			if (!fs.existsSync(path.join(dist, 'web', 'worker.js'))) {
				return 'no staged deploy at ' + path.relative(REPO, dist) +
					' (run: node tools/wasm-browser/build-x64-alpine.mjs)';
			}
			const programs = [
				{ name: 'wl-demo', env: 'C6OS_WL_DEMO_GZ',
					paths: [path.join(REPO, 'build', 'wl-demo.wasm.gz'),
						path.join(REPO, 'build', 'x64lang-wl-demo', 'wl-demo.wasm.gz'),
						'/tmp/c6os-w4/wl-demo.wasm.gz'] },
				{ name: 'wl-input-demo', env: 'C6OS_WL_INPUT_DEMO_GZ',
					paths: [path.join(REPO, 'build', 'wl-input-demo.wasm.gz'),
						'/tmp/c6os-w4/wl-input-demo.wasm.gz'] },
			];
			for (const prog of programs) {
				const staged = path.join(dist, 'build', prog.name + '.wasm.gz');
				const candidates = [process.env[prog.env], staged,
					...prog.paths].filter(Boolean);
				if (!candidates.some((file) => fs.existsSync(file))) {
					return 'no lifted ' + prog.name + ' gz (run: make ' + prog.name + ')';
				}
			}
			return null;
		},
		why: 'milestone W4 acceptance in a real browser, over the deployed tree ' +
			'(web/dist): the Worker boots from exactly the files a Pages publish ' +
			'serves (wayland-server.mjs + gui-layout.mjs are part of its module ' +
			'graph), the lifted wl_demo runs from the execve module store and maps ' +
			'one <canvas> per xdg_toplevel, legB reads three 1600x1200 frames out of ' +
			'the canvas (green square at x0 = 100/300/500, y0 = 250, on the ' +
			'0x00ff0000 field) and proves the argv the shell passed replaced the baked one, ' +
			'legC pushes three encoded pointer/key events through page -> Worker -> ' +
			'layer (the transport), and legD runs the interactive client ' +
			'(wl_input_demo: real wl_seat.get_pointer/get_keyboard) at the same time ' +
			'as wl_demo — two apps, two canvases — injects three DOM pointermove ' +
			'events on its canvas and reads the block back at the injected ' +
			'coordinates, then grades its exit 0 after three motions and a ' +
			'wl_display.sync round trip (no browser-less path can prove this)',
	},
];

/* Explicit known-red list: a TODO comment, not a silent skip.  These are
 * printed by every run and can be run with --include-known-red. */
const KNOWN_RED = [
	{
		id: 'chromium-shell-agent',
		file: 'web/x64-alpine/tests/check-shell-agent.mjs',
		args: [],
		env: {},
		todo: 'RED on 2026-12-05: `counter ttyEchoBytes did not grow across TUI: 0 -> 0` ' +
			'after the agent starts (web/x64-alpine/web/tty-host.mjs is being changed). ' +
			'Needs headless Chromium: add a second CI job with playwright/system chromium once green.',
	},
	{
		id: 'chromium-full-page',
		file: 'web/x64-alpine/tests/check-full-page.mjs',
		args: [],
		env: {},
		todo: 'NOT IN THE GATE: needs a staged web/dist with the /full/ arm and headless Chromium. ' +
			'The chromium job is added once check-shell-agent.mjs is green too.',
	},
];

const argv = process.argv.slice(2);
let listOnly = false;
let verbose = false;
let includeKnownRed = false;
let failFast = false;
let only = null;
let timeoutMs = 300000;
for (let i = 0; i < argv.length; i += 1) {
	switch (argv[i]) {
		case '--list': listOnly = true; break;
		case '--verbose': verbose = true; break;
		case '--include-known-red': includeKnownRed = true; break;
		case '--fail-fast': failFast = true; break;
		case '--only': only = new Set(String(argv[++i] || '').split(',').filter(Boolean)); break;
		case '--timeout-ms': timeoutMs = Number(argv[++i]); break;
		case '-h':
		case '--help':
			process.stdout.write('usage: node tools/ci/run-node-suites.mjs [--list] ' +
				'[--only id[,id]] [--verbose] [--include-known-red] [--fail-fast] ' +
				'[--timeout-ms N]\n');
			process.exit(0);
			break;
		default:
			process.stderr.write('[suites] unknown argument: ' + argv[i] + '\n');
			process.exit(2);
	}
}
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
	process.stderr.write('[suites] --timeout-ms must be a positive number\n');
	process.exit(2);
}

function suiteList() {
	const list = SUITES.slice();
	if (includeKnownRed) {
		for (const k of KNOWN_RED) list.push({ ...k, knownRed: true });
	}
	if (only) return list.filter((s) => only.has(s.id));
	return list;
}

const planned = suiteList();
if (only) {
	const unknown = [...only].filter((id) => !planned.some((s) => s.id === id));
	if (unknown.length) {
		process.stderr.write('[suites] unknown suite id(s): ' + unknown.join(', ') +
			' (see --list)\n');
		process.exit(2);
	}
}

if (listOnly) {
	for (const s of SUITES) {
		process.stdout.write('required\t' + s.id + '\t' + s.file + '\n');
	}
	for (const k of KNOWN_RED) {
		process.stdout.write('known-red\t' + k.id + '\t' + k.file + '\t' + k.todo + '\n');
	}
	for (const s of SUITES) {
		if (typeof s.precheck !== 'function') continue;
		let reason = null;
		try {
			reason = s.precheck();
		} catch (err) {
			reason = 'precheck threw: ' + ((err && err.message) || err);
		}
		if (reason) process.stdout.write('skip-if-missing\t' + s.id + '\t' + reason + '\n');
	}
	process.exit(0);
}

/* Fail fast on a list that points at a file that is not there: a missing
 * suite must never look like a green gate. */
const missing = planned.filter((s) => !fs.existsSync(path.join(REPO, s.file)));
if (missing.length) {
	for (const s of missing) process.stderr.write('[suites] suite file missing: ' + s.file + ' (' + s.id + ')\n');
	process.exit(2);
}
if (!fs.existsSync(GUEST)) {
	process.stderr.write('[suites] guest wasm missing: ' + GUEST_REL +
		' (the suites must run against the shipped artifact)\n');
	process.exit(2);
}

fs.mkdirSync(LOG_DIR, { recursive: true });

/* Process groups of the suites that are alive right now.  The runner sweeps
 * them before exiting (and on SIGINT/SIGTERM) so no orphaned `--serve` child
 * can outlive the gate. */
const liveGroups = new Set();

/* How many LIVE processes the group holds besides its leader (the suite
 * itself), or null on a platform without /proc.  Counted BEFORE the kill so the
 * report says honestly how many processes the group kill swept up.  Zombies are
 * skipped: they are already dead, and the leader is excluded because it is the
 * suite process, not a leftover. */
function groupOrphans(pgid) {
	if (typeof pgid !== 'number' || !fs.existsSync('/proc')) return null;
	let n = 0;
	for (const name of fs.readdirSync('/proc')) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		if (pid === pgid) continue;
		let stat;
		try {
			stat = fs.readFileSync('/proc/' + name + '/stat', 'latin1');
		} catch {
			continue; /* process vanished between readdir and read */
		}
		/* "pid (comm) state ppid pgrp session ..." — comm may hold spaces and
		 * ')' characters, so parse from the last ')' instead of split(' ')[3]. */
		const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		if (fields[0] === 'Z') continue;
		if (Number(fields[2]) === pgid) n += 1;
	}
	return n;
}

/* SIGKILL the whole process group.  `kill(-pgid)` is what turns a per-suite
 * timeout into a real end: killing only the direct child used to leave the
 * suite's own children alive.  ESRCH simply means the group is already gone —
 * the normal case when a suite exited before the timer fired.  Returns how many
 * leftover processes were in the group (null = not countable here). */
function killGroup(pgid) {
	if (typeof pgid !== 'number') return 0;
	const size = groupOrphans(pgid);
	try {
		process.kill(-pgid, 'SIGKILL');
	} catch (err) {
		if (err && err.code !== 'ESRCH') {
			process.stderr.write('[suites] kill -' + pgid + ' failed: ' +
				(err.message || err) + '\n');
		}
		liveGroups.delete(pgid);
		return 0;
	}
	liveGroups.delete(pgid);
	return size;
}

function formatKilled(n) {
	return n === null ? 'unknown' : String(n);
}

function runOne(suite) {
	return new Promise((resolve) => {
		const started = process.hrtime.bigint();
		const logPath = path.join(LOG_DIR, suite.id + '.log');
		const fd = fs.openSync(logPath, 'w');
		const child = spawn(process.execPath, [suite.file, ...(suite.args || [])], {
			cwd: REPO,
			env: { ...process.env, ...(suite.env || {}) },
			/* Own process group, so the timeout can take the suite's whole tree
			 * down with one `kill(-pid)`. */
			detached: true,
			/* Log straight to the fd.  A pipe would keep the runner waiting for
			 * EOF as long as ANY process that inherited the write end lives —
			 * that is what hung the gate on an orphaned --serve child.  With an
			 * fd there is no pipe and no EOF to wait for; resolution below keys
			 * on the child's exit event, never on stdio draining. */
			stdio: ['ignore', fd, fd],
		});
		/* The child holds its own copy of the write end; the runner does not
		 * need this one and must not leak it. */
		fs.closeSync(fd);
		if (typeof child.pid === 'number') liveGroups.add(child.pid);
		let timedOut = false;
		let spawnError = null;
		let killed = null;
		let settled = false;
		/* A suite may raise its own limit (`timeoutMs`): a browser suite that
		 * boots a Worker, lifts two 9 MB modules and drives a headless
		 * Chromium does not fit the 300 s the deterministic suites get, and a
		 * TIMEOUT there reports nothing about the code under test. */
		const limit = Number.isFinite(suite.timeoutMs) ? suite.timeoutMs : timeoutMs;
		const finish = (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			clearTimeout(watchdog);
			liveGroups.delete(child.pid);
			const seconds = Number(process.hrtime.bigint() - started) / 1e9;
			resolve({
				suite,
				code,
				signal,
				timedOut,
				spawnError,
				killed,
				group: child.pid,
				seconds,
				logPath,
			});
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killed = killGroup(child.pid);
		}, limit);
		/* Hard ceiling on the resolution itself: the timeout kill is issued
		 * synchronously, but if the child's exit event were lost anyway the
		 * runner must still report and move on instead of hanging the gate
		 * forever.  Cleared by finish() on any earlier exit. */
		const watchdog = setTimeout(() => {
			if (settled) return;
			timedOut = true;
			killed = killGroup(child.pid);
			spawnError = spawnError || new Error('no exit event within ' +
				KILL_GRACE_MS + ' ms of the timeout kill');
			finish(null, 'SIGKILL');
		}, limit + KILL_GRACE_MS);
		child.on('error', (err) => { spawnError = err; });
		/* A suite that exits while its own children are still alive in the group
		 * is a leak the next run must not inherit: kill the rest of the group
		 * with it and report how many there were. */
		child.on('exit', (code, signal) => {
			if (!timedOut) killed = killGroup(child.pid);
			if (!settled) finish(code, signal);
		});
		/* Belt and braces: with fd stdio 'close' follows 'exit', but a spawn
		 * error (no 'exit' event) still arrives here. */
		child.on('close', (code, signal) => {
			if (!settled) finish(code, signal);
		});
	});
}

function tail(file, lines) {
	try {
		return fs.readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
	} catch {
		return '(no log)';
	}
}

const results = [];
/* Registered BEFORE the first spawn: suites now live in their own process
 * groups, so a Ctrl-C that used to reach them through the shared group no
 * longer does — the runner has to forward it as a group kill, or every run
 * interrupted by hand leaves a --serve orphan behind. */
for (const sig of ['SIGINT', 'SIGTERM']) {
	process.on(sig, () => {
		const groups = [...liveGroups];
		for (const pgid of groups) killGroup(pgid);
		process.stderr.write('[suites] ' + sig + ': killed ' + groups.length +
			' suite process group(s)\n');
		process.exit(130);
	});
}
process.stdout.write('[suites] repo: ' + REPO + '\n');
process.stdout.write('[suites] ' + SUITES.length + ' required, ' + KNOWN_RED.length +
	' known-red (TODO, not in the gate)' +
	(includeKnownRed ? '; --include-known-red: running them' : '') + '\n');

for (const k of KNOWN_RED) {
	process.stdout.write('[suites] SKIP(todo) ' + k.id + ' — ' + k.todo + '\n');
}

/* `precheck` -> null means run, a string is the reason to skip.  Evaluated for
 * every planned suite, so `--only` cannot pass by not running, and a skip is
 * printed on every run instead of looking like a green suite. */
const skipped = [];
const runnable = [];
for (const suite of planned) {
	let reason = null;
	if (typeof suite.precheck === 'function') {
		try {
			reason = suite.precheck();
		} catch (err) {
			reason = 'precheck threw: ' + ((err && err.message) || err);
		}
	}
	if (reason) skipped.push({ suite, reason });
	else runnable.push(suite);
}
for (const s of skipped) {
	process.stdout.write('[suites] SKIP(prereq) ' + s.suite.id + ' — ' + s.reason + '\n');
}

for (const suite of runnable) {
	process.stdout.write('[suites] RUN  ' + suite.id + ' (' + suite.file + ')\n');
	const r = await runOne(suite);
	results.push(r);
	const state = r.spawnError ? 'ERROR' : r.timedOut ? 'TIMEOUT' : r.code === 0 ? 'ok' : 'FAIL';
	let line = '[suites] ' + state.padEnd(7) + ' ' + suite.id.padEnd(14) +
		r.seconds.toFixed(2).padStart(8) + ' s';
	if (r.timedOut) {
		/* An honest TIMEOUT: name, elapsed time, and what the group kill took
		 * down — then move on to the next suite. */
		line += '  (suite exceeded its ' +
			(Number.isFinite(suite.timeoutMs) ? suite.timeoutMs : timeoutMs) +
			' ms limit: process group ' + r.group + ' SIGKILLed, suite main plus ' +
			formatKilled(r.killed) + ' leftover process(es))';
	} else if (r.killed > 0) {
		line += '  (reaped ' + formatKilled(r.killed) +
			' process(es) the suite left behind in its group)';
	}
	if (state !== 'ok') line += '  (log: ' + path.relative(REPO, r.logPath) + ')';
	process.stdout.write(line + '\n');
	if (state !== 'ok') {
		process.stdout.write('----- tail ' + path.relative(REPO, r.logPath) + ' -----\n' +
			tail(r.logPath, 40) + '\n----- end tail -----\n');
		if (failFast) break;
	}
}

const failed = results.filter((r) => r.spawnError || r.timedOut || r.code !== 0);
const total = results.reduce((acc, r) => acc + r.seconds, 0);
process.stdout.write('[suites] summary (required suites only)\n');
process.stdout.write('[suites] ' + 'id'.padEnd(16) + 'result'.padEnd(10) + 'seconds\n');
for (const r of results) {
	const state = r.spawnError ? 'ERROR' : r.timedOut ? 'TIMEOUT' : r.code === 0 ? 'ok' : 'FAIL';
	process.stdout.write('[suites] ' + r.suite.id.padEnd(16) + state.padEnd(10) +
		r.seconds.toFixed(2) + '\n');
}
/* Suite-defined runtimes are printed by the suites themselves; the CI job
 * budget is the total below plus process startup. */
for (const r of results) {
	const text = tail(r.logPath, 200);
	const m = /checks: (\d+) assertions in ([\d.]+)s/.exec(text);
	if (m && verbose) process.stdout.write('[suites] ' + r.suite.id + ': ' + m[1] +
		' assertions in ' + m[2] + ' s\n');
}
process.stdout.write('[suites] ' + (results.length - failed.length) + '/' +
	results.length + ' passed' + (failed.length ? '; FAILED: ' +
	failed.map((r) => r.suite.id).join(', ') : '') +
	(skipped.length ? '; ' + skipped.length + ' skipped (prerequisites absent: ' +
		skipped.map((s) => s.suite.id).join(', ') + ')' : '') +
	'; total ' + total.toFixed(1) + ' s\n');
if (!failed.length) process.stdout.write('[suites] PASS: ' + results.length +
	' deterministic Node suite(s)' + (skipped.length ? ' (' + skipped.length +
	' skipped, prerequisites absent)' : '') + '\n');
else process.stdout.write('[suites] FAIL: ' + failed.length + ' suite(s) need attention\n');
/* Nothing of ours may outlive the runner: sweep any group still tracked (a
 * suite whose exit event somehow never arrived). */
const swept = [...liveGroups];
for (const pgid of swept) killGroup(pgid);
if (swept.length) {
	process.stdout.write('[suites] swept ' + swept.length +
		' suite process group(s) that were still alive at exit\n');
}
/* Set the code and let the event loop drain (process.exit() can truncate the
 * summary when stdout is a redirected pipe).  The timer is unref'd: it never
 * delays a clean run, but it is the ceiling that stops a wedged handle from
 * turning into the hang this file used to have. */
process.exitCode = failed.length ? 1 : 0;
setTimeout(() => process.exit(failed.length ? 1 : 0), 5000).unref();