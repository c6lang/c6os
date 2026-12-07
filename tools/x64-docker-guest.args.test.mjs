#!/usr/bin/env node
/*
 * x64-docker-guest.args.test.mjs — hermetic gate for the x64lang backend
 * wiring in tools/x64-docker-guest.mjs.
 *
 * x64lang main (docs/x64lang-backend-default.md) made the direct wasm encoder
 * the default, closed D5 (the direct backend has its own soft MMU: it emits a
 * window table) and removed `auto`.  So the guest tool must
 * (1) default to direct, (2) pass `--backend=<v>` to x64lang on both paths,
 * (3) pass `--soft-mmu --lift-all` on BOTH paths, (4) bake the process argv
 * into a direct module with `--argv a,b,c`, and (5) classify a failed x64lang
 * run instead of always pointing at stripped-entry.patch.
 *
 * This suite needs no docker, no x64lang and no wasm toolchain: it imports the
 * exported argv builders / backend resolver / hint classifier, reads the
 * source for the wiring guard, and runs `--help` once.
 *
 * Coverage:
 *   1. direct argv: `--backend=direct --soft-mmu --lift-all`, plus `--argv`;
 *   2. ir argv: `--backend=ir --lift-all --soft-mmu`, plus libs/paths;
 *   3. the two vectors differ only in the backend flag and the backend-only
 *      flags (direct bakes argv, IR takes libs);
 *   4. backend precedence: --backend > $X64LANG_BACKEND > direct;
 *   5. invalid values (flag and env) are usage errors, `auto` included: x64lang
 *      has no auto and neither does the tool;
 *   6. hint classification for all six classes from captured/documented stderr
 *      fixtures, including the stale-toolchain one that used to say "rerun with
 *      --backend=ir" and the emitter's own `d3:` program-model tag (D3 S1-S4);
 *   6b. the `stats backend=direct` capture: x64lang prints two such lines and
 *      the program-plan one (`modules=`/`relocs=`) is the artifact fact, not
 *      the instruction counters that `String.match` used to keep;
 *   7. `--help` states the default, the soft-MMU/argv recipe and the IR escape
 *      hatch;
 *   8. the tool actually calls the builders, and passes `--soft-mmu` to both;
 *   9. the summary timings line: the direct path records a real lift duration,
 *      and an unknown timing prints `n/a` instead of `NaN`.
 *
 * Success ends with exactly: PASS <n> checks
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, 'x64-docker-guest.mjs');

const M = await import(pathToFileURL(TOOL).href);
const {
	BACKEND_DEFAULT,
	BACKEND_MODES,
	HINT_CLASSES,
	classifyX64langFailure,
	directArgvFor,
	directStatsLine,
	formatSummary,
	parseArgs,
	resolveBackend,
	toSecs,
	x64langDirectArgs,
	x64langIrArgs,
} = M;

let checks = 0;
let failures = 0;

function check(name, cond, detail = '') {
	checks++;
	if (cond) {
		console.log(`ok   ${name}${detail ? `  (${detail})` : ''}`);
	} else {
		failures++;
		console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
	}
	return !!cond;
}

function throwsUsage(fn) {
	try {
		fn();
		return null;
	} catch (err) {
		return err?.code ?? String(err?.message ?? err);
	}
}

function onlyIn(a, b) {
	const rest = b.slice();
	return a.filter((item) => {
		const at = rest.indexOf(item);
		if (at === -1) return true;
		rest.splice(at, 1);
		return false;
	});
}

/* ------------------------------------------------ 1/2/3. argv matrices ---- */

const ELF = '/w/rootfs/bin/busybox';
const OUT = '/w/guest.wasm';
const direct = x64langDirectArgs({ elf: ELF, out: OUT });
const ir = x64langIrArgs({ elf: ELF, out: OUT });

check(
	'direct argv is exactly [elf, --backend=direct, --soft-mmu, --lift-all, -o, out, --stats]',
	JSON.stringify(direct) === JSON.stringify([ELF, '--backend=direct', '--soft-mmu', '--lift-all', '-o', OUT, '--stats']),
	JSON.stringify(direct)
);
check('direct argv contains --backend=direct', direct.includes('--backend=direct'));
check('direct argv passes --soft-mmu (D5 closed: the direct backend has a window table)', direct.includes('--soft-mmu'));
check('direct argv passes --lift-all (the direct backend lifts too)', direct.includes('--lift-all'));
check('direct argv omits --argv when no argv was requested', !direct.includes('--argv'));

/* A direct module is self-contained: x64lang bakes argv into its initial stack
 * at build time, so the tool has to hand it over (comma-separated, max 64). */
const directArgv = x64langDirectArgs({ elf: ELF, out: OUT, argv: ['busybox', 'echo', 'hello'] });
check(
	'direct argv bakes --argv a,b,c before -o',
	JSON.stringify(directArgv) ===
		JSON.stringify([ELF, '--backend=direct', '--soft-mmu', '--lift-all', '--argv', 'busybox,echo,hello', '-o', OUT, '--stats']),
	JSON.stringify(directArgv)
);

/* D3: the direct backend's program model is `--lib` per DSO, in plan order,
 * ahead of the backend selector; a static lift passes none (see above). */
const directLibs = x64langDirectArgs({ elf: ELF, out: OUT, argv: ['busybox'], libs: ['/w/libc.so.1', '/w/libz.so.1'] });
check(
	'direct argv carries --lib per DSO in plan order before --backend=direct',
	JSON.stringify(directLibs) ===
		JSON.stringify([
			ELF,
			'--lib', '/w/libc.so.1',
			'--lib', '/w/libz.so.1',
			'--backend=direct', '--soft-mmu', '--lift-all',
			'--argv', 'busybox',
			'-o', OUT, '--stats',
		]),
	JSON.stringify(directLibs)
);
check(
	'direct argv keeps --argv when --lib is present (one program image bakes one argv)',
	directLibs.includes('--argv') && directLibs[directLibs.indexOf('--argv') + 1] === 'busybox',
	JSON.stringify(directLibs)
);

/* The argv default is shared by the build and --dry-run, so it is pinned here. */
check(
	'directArgvFor prefers --argv over the image config',
	JSON.stringify(directArgvFor({ opts: { argv: ['x', 'y'] }, imageConfig: { entrypoint: ['/bin/sh'], cmd: [] }, guestPath: '/bin/app' })) ===
		JSON.stringify(['x', 'y'])
);
check(
	'directArgvFor falls back to Entrypoint+Cmd',
	JSON.stringify(directArgvFor({ opts: { argv: null }, imageConfig: { entrypoint: ['/bin/sh'], cmd: ['-c', 'true'] }, guestPath: '/bin/app' })) ===
		JSON.stringify(['/bin/sh', '-c', 'true'])
);
check(
	'directArgvFor then falls back to the entry basename',
	JSON.stringify(directArgvFor({ opts: { argv: null }, imageConfig: null, guestPath: '/bin/app' })) === JSON.stringify(['app'])
);

check(
	'ir argv contains --backend=ir',
	ir.includes('--backend=ir'),
	JSON.stringify(ir)
);
check('ir argv contains --lift-all', ir.includes('--lift-all'));
check('ir argv contains --soft-mmu', ir.includes('--soft-mmu'));
check('ir argv never contains --backend=direct', !ir.includes('--backend=direct'));
check(
	'ir argv never bakes argv (the IR guest reads it from createRuntime)',
	!ir.includes('--argv'),
	JSON.stringify(ir)
);

/* Same elf and out, so the difference is exactly the backend selector plus the
 * flags only one backend has. */
const directOnly = onlyIn(direct, ir);
const irOnly = onlyIn(ir, direct);
check(
	'the two argv vectors differ only in the backend-specific flags',
	JSON.stringify(directOnly) === JSON.stringify(['--backend=direct']) &&
		JSON.stringify(irOnly) === JSON.stringify(['--backend=ir']),
	`direct-only=${JSON.stringify(directOnly)} ir-only=${JSON.stringify(irOnly)}`
);

const irLibs = x64langIrArgs({ elf: ELF, out: OUT, libs: ['/lib/libc.so.6'], libPaths: ['/lib'] });
check(
	'ir argv carries --lib/--lib-path in order',
	JSON.stringify(irLibs) ===
		JSON.stringify([ELF, '--backend=ir', '--lift-all', '--soft-mmu', '--lib', '/lib/libc.so.6', '--lib-path', '/lib', '-o', OUT, '--stats']),
	JSON.stringify(irLibs)
);
check(
	'builders omit --stats when asked',
	!x64langDirectArgs({ elf: ELF, out: OUT, stats: false }).includes('--stats') &&
		!x64langIrArgs({ elf: ELF, out: OUT, stats: false }).includes('--stats')
);
check('direct is the documented default', BACKEND_DEFAULT === 'direct' && BACKEND_MODES.includes('direct') && BACKEND_MODES.includes('ir'));

/* ------------------------------------------- 4/5. backend precedence ------ */

const DEFAULT = resolveBackend(null, {});
check(
	'no flag, no env -> direct/default',
	DEFAULT.backend === 'direct' && DEFAULT.source === 'default',
	JSON.stringify(DEFAULT)
);

const FROM_ENV = resolveBackend(null, { X64LANG_BACKEND: 'ir' });
check(
	'no flag, X64LANG_BACKEND=ir -> ir/env',
	FROM_ENV.backend === 'ir' && FROM_ENV.source === 'env',
	JSON.stringify(FROM_ENV)
);

const ENV_TRIMMED = resolveBackend(undefined, { X64LANG_BACKEND: '  DIRECT ' });
check(
	'env is trimmed and lowercased -> direct/env',
	ENV_TRIMMED.backend === 'direct' && ENV_TRIMMED.source === 'env',
	JSON.stringify(ENV_TRIMMED)
);

const FLAG_WINS_IR = resolveBackend('ir', { X64LANG_BACKEND: 'direct' });
check(
	'--backend ir beats X64LANG_BACKEND=direct',
	FLAG_WINS_IR.backend === 'ir' && FLAG_WINS_IR.source === 'flag',
	JSON.stringify(FLAG_WINS_IR)
);

const FLAG_WINS_DIRECT = resolveBackend('direct', { X64LANG_BACKEND: 'ir' });
check(
	'--backend direct beats X64LANG_BACKEND=ir',
	FLAG_WINS_DIRECT.backend === 'direct' && FLAG_WINS_DIRECT.source === 'flag',
	JSON.stringify(FLAG_WINS_DIRECT)
);

check(
	'empty X64LANG_BACKEND counts as unset -> default direct',
	resolveBackend(null, { X64LANG_BACKEND: '' }).backend === 'direct'
);

const envAuto = throwsUsage(() => resolveBackend(null, { X64LANG_BACKEND: 'auto' }));
check(
	'X64LANG_BACKEND=auto is a usage error (x64lang refuses auto too)',
	envAuto === 'EUSAGE',
	String(envAuto)
);

const badFlag = throwsUsage(() => resolveBackend('wasm', {}));
check('--backend=wasm is a usage error', badFlag === 'EUSAGE', String(badFlag));

const flagAuto = throwsUsage(() => resolveBackend('auto', {}));
check(
	'--backend=auto is a usage error: x64lang removed auto, so the tool has no fallback to offer',
	flagAuto === 'EUSAGE',
	String(flagAuto)
);

/* parseArgs validates the flag eagerly but leaves the env/default to
 * buildGuest(), so `backend === null` means "resolve later". */
check('parseArgs leaves an absent --backend unresolved', parseArgs(['--elf', 'x']).backend === null);
check('parseArgs accepts --backend=ir', parseArgs(['--elf', 'x', '--backend=ir']).backend === 'ir');
check('parseArgs accepts --backend direct', parseArgs(['--elf', 'x', '--backend', 'direct']).backend === 'direct');
const parseAuto = throwsUsage(() => parseArgs(['--elf', 'x', '--backend=auto']));
check('parseArgs rejects --backend=auto eagerly', parseAuto === 'EUSAGE', String(parseAuto));
check(
	'parseArgs accepts --argv a,b,c',
	JSON.stringify(parseArgs(['--elf', 'x', '--argv', 'busybox,echo,hello']).argv) === JSON.stringify(['busybox', 'echo', 'hello']),
	JSON.stringify(parseArgs(['--elf', 'x', '--argv', 'busybox,echo,hello']).argv)
);
const emptyFlag = throwsUsage(() => resolveBackend('', {}));
check('an empty --backend= is a usage error, not a silent default', emptyFlag === 'EUSAGE', String(emptyFlag));
const parseBad = throwsUsage(() => parseArgs(['--elf', 'x', '--backend=bogus']));
check('parseArgs rejects --backend=bogus before any work', parseBad === 'EUSAGE', String(parseBad));

/* ------------------------------------------------ 6. hint classification -- */

/* (a) stripped-entry / IFUNC synthesis needed.
 * Sample: docs/x64lang-dynamic-linking.md §"下一个缺口：stripped ELF 入口". */
const STRIPPED_STDERR = 'x64lang: entry point is not the start of a sized function at 0x6ed1';
const stripped = classifyX64langFailure(STRIPPED_STDERR, { backend: 'ir' });
check('(a) stripped-entry sample is classified stripped-entry', stripped.class === HINT_CLASSES.STRIPPED, stripped.class);
check(
	'(a) hint names tools/x64lang/patches/stripped-entry.patch',
	stripped.hints.some((h) => h.includes('tools/x64lang/patches/stripped-entry.patch')),
	JSON.stringify(stripped.hints)
);
check(
	'(a) the diagnostic line is kept untouched',
	stripped.diagnostic === STRIPPED_STDERR,
	JSON.stringify(stripped.diagnostic)
);

/* (b) the old "--soft-mmu is IR-only" line can only come from an x64lang built
 * before D5 closed.  Sample: verbatim from x64lang 42475ad, the failure the
 * tool used to work around. */
const SOFT_MMU_STDERR = 'x64lang: --soft-mmu only exists on the IR path; the direct backend maps guest addresses 1:1 (D5)';
const softMmu = classifyX64langFailure(SOFT_MMU_STDERR, { backend: 'direct' });
check('(b) the pre-D5 line is classified stale-x64lang', softMmu.class === HINT_CLASSES.STALE, softMmu.class);
check(
	'(b) the hint says to rebuild x64lang, not to rerun with --backend=ir',
	softMmu.hints.some((h) => /rebuild x64lang/i.test(h)) && !softMmu.hints.some((h) => /rerun|--backend=ir/.test(h)),
	JSON.stringify(softMmu.hints)
);
check(
	'(b) a --backend=direct failure never gets the stripped-entry hint',
	!softMmu.hints.some((h) => /stripped-entry\.patch/.test(h)),
	JSON.stringify(softMmu.hints)
);
check(
	'(b) there is no soft-mmu class left in HINT_CLASSES',
	HINT_CLASSES.SOFT_MMU === undefined,
	String(HINT_CLASSES.SOFT_MMU)
);

/* (c) unsupported instruction from the direct encoder.
 * Sample: the diagnostic format documented in docs/x64lang-backend-default.md §1
 * (`<elf>: <addr> [<bytes>] <insn> unsupported by the direct backend`). */
const INSN_STDERR = 'x64lang: /bin/busybox: 0x413a72 [66 0f 38 dc] aesenc unsupported by the direct backend';
const insn = classifyX64langFailure(INSN_STDERR, { backend: 'direct' });
check('(c) unsupported instruction is classified unsupported-instruction', insn.class === HINT_CLASSES.UNSUPPORTED_INSN, insn.class);
check(
	'(c) hint is exactly "use --backend=ir to fall back until the instruction is covered"',
	JSON.stringify(insn.hints) === JSON.stringify(['use --backend=ir to fall back until the instruction is covered']),
	JSON.stringify(insn.hints)
);
check(
	'(c) diagnostic keeps the address/bytes/insn line untouched',
	insn.diagnostic === INSN_STDERR,
	JSON.stringify(insn.diagnostic)
);

/* (d) dynamic ELF / PT_INTERP.
 * Sample: verbatim from docs/x64lang-dynamic-linking.md (the DT_RELR report). */
const DYNAMIC_STDERR = [
	'x64lang: .../bin/busybox: DT_RELR is not supported;',
	'         relink with -Wl,-z,nopack-relative-relocs',
].join('\n');
const dynamic = classifyX64langFailure(DYNAMIC_STDERR, { backend: 'ir' });
check('(d) DT_RELR sample is classified dynamic-elf', dynamic.class === HINT_CLASSES.DYNAMIC, dynamic.class);
check(
	'(d) hint says the runtime has no dynamic loader',
	dynamic.hints.some((h) => /no dynamic loader/i.test(h)),
	JSON.stringify(dynamic.hints)
);
check(
	'(d) hint points at docs/x64lang-dynamic-linking.md',
	dynamic.hints.some((h) => h.includes('docs/x64lang-dynamic-linking.md')),
	JSON.stringify(dynamic.hints)
);
check(
	'(d) both captured stderr lines survive in the diagnostic',
	dynamic.diagnostic.split('\n').length === 2 &&
		dynamic.diagnostic.split('\n')[1].includes('nopack-relative-relocs'),
	JSON.stringify(dynamic.diagnostic)
);
const ptInterp = classifyX64langFailure(
	'x64lang: /bin/app: PT_INTERP /lib64/ld-linux-x86-64.so.2: no interpreter in the wasm runtime',
	{ backend: 'ir' }
);
check('(d) a PT_INTERP line is classified dynamic-elf too', ptInterp.class === HINT_CLASSES.DYNAMIC, ptInterp.class);

/* (e) anything else gets no speculative hint. */
const unknown = classifyX64langFailure('x64lang: internal error: out of memory', { backend: 'ir' });
check('(e) unknown failure is classified unknown', unknown.class === HINT_CLASSES.UNKNOWN, unknown.class);
check('(e) unknown failure gets NO hint at all', unknown.hints.length === 0, JSON.stringify(unknown.hints));
const empty = classifyX64langFailure('', { backend: 'direct' });
check(
	'(e) empty stderr is unknown with no diagnostic and no hint',
	empty.class === HINT_CLASSES.UNKNOWN && empty.hints.length === 0 && empty.diagnostic === '',
	JSON.stringify(empty)
);

/* (f) the emitter's own `d3:` program-model tag (D3 S1-S4).  Sample: verbatim
 * from the S4 build, `x64lang fixmain --lib libdso.so` without --soft-mmu.
 * Before the D3 class existed this fell through to `unknown` with no hint, so
 * a compiler-stage refusal read like an unexplained guest problem. */
const D3_STDERR = 'x64lang: stats backend=direct modules=2 relocs=3 copies=0 plts=1\n' +
	'x64lang: d3: a multi-module program needs --soft-mmu: module 1 is placed at ' +
	'MODULE_BASE 0x10000000 (src/x64/link.c6:65), outside the 1:1 shape\'s 453 pages ' +
	'(src/x64/wasm/module.c6:W_GUEST_PAGES)';
const d3 = classifyX64langFailure(D3_STDERR, { backend: 'direct' });
check('(f) a d3 program-model refusal is classified d3', d3.class === HINT_CLASSES.D3, d3.class);
check(
	'(f) the hint says this is D3, not a guest defect',
	d3.hints.length === 1 && /not a guest defect/.test(d3.hints[0]) && /D3/.test(d3.hints[0]),
	JSON.stringify(d3.hints)
);
check(
	'(f) the d3 hint blames neither the ELF nor the runtime loader',
	!d3.hints.some((h) => /stripped-entry\.patch|no dynamic loader/i.test(h)),
	JSON.stringify(d3.hints)
);
check(
	'(f) the d3 diagnostic keeps both real lines untouched',
	d3.diagnostic === D3_STDERR,
	JSON.stringify(d3.diagnostic)
);

/* (g) two `stats backend=direct` lines: the program-plan one is the artifact
 * fact (modules=/relocs=), the instruction counters are not.  Both samples are
 * verbatim from the S4 build of the S3 pair (/tmp/d3s3/fix). */
const STATS_COUNTERS = 'x64lang: stats backend=direct funcs=7 blocks=4 instructions=17 ' +
	'syscalls=3 bytes=6655 structured=2 dispatcher=0 reachable=2 plan=2 ' +
	'direct_functions=2 direct_insns=17 unsupported_insns=0';
const STATS_PLAN = 'x64lang: stats backend=direct modules=2 relocs=3 copies=0 plts=1';
const STATS_STDERR = [
	'x64lang: wrote fixmain (6655 bytes of wasm)',
	STATS_COUNTERS,
	'x64lang: stats coverage=83 opcodes',
	'x64lang: stats soft_mmu=1 windows=7 mem_pages=451 mem_bytes=29556736',
	STATS_PLAN,
].join('\n');
check(
	'(g) the plan line (modules=/relocs=) is captured, not the first match',
	directStatsLine(STATS_STDERR) === STATS_PLAN,
	JSON.stringify(directStatsLine(STATS_STDERR))
);
check(
	'(g) a toolchain that prints only the counters line keeps it',
	directStatsLine(STATS_COUNTERS) === STATS_COUNTERS,
	JSON.stringify(directStatsLine(STATS_COUNTERS))
);
check(
	'(g) no stats line at all is null, never a fabricated string',
	directStatsLine('x64lang: internal error: out of memory') === null,
	JSON.stringify(directStatsLine('x64lang: internal error: out of memory'))
);

/* ------------------------------------------------ 7. --help documents it -- */

const help = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8' });
const helpText = String(help.stdout || '');
check('--help exits 0', help.status === 0, `exit ${help.status}`);
check('--help names --backend <direct|ir>', /--backend <direct\|ir>/.test(helpText));
check('--help states the default is direct', /default direct/i.test(helpText));
check('--help documents --backend=ir as the old pipeline', /--backend=ir/.test(helpText) && /old pipeline/.test(helpText));
check('--help gives the direct recipe --backend=direct --soft-mmu', /--soft-mmu/.test(helpText) && /\bdirect\b/.test(helpText));
check('--help documents --argv (a direct module bakes its process argv)', /--argv/.test(helpText));
check('--help says there is no auto', /no auto|not auto|auto is/i.test(helpText));
check(
	'--help documents the flag > env > default precedence',
	/X64LANG_BACKEND/.test(helpText) && /Precedence/i.test(helpText)
);

/* ---------------------------------------------- 8. the wiring is real ----- */

const source = fs.readFileSync(TOOL, 'utf8');
const softMmuLiterals = source.match(/'--soft-mmu'/g) || [];
check(
	'--soft-mmu is a literal in both builders (two paths, one flag)',
	softMmuLiterals.length === 2,
	`${softMmuLiterals.length} literal(s)`
);
check('buildGuest builds the direct argv with x64langDirectArgs()', /x64langDirectArgs\(\{/.test(source));
check(
	'buildGuest hands the direct backend its argv (--argv comes from the builder)',
	/directArgv/.test(source) && /'\.\.\.argv'|\.\.\.argv\b/.test(source) === false
);
check('the auto fallback is gone from the tool', !/BACKEND_LEGACY_MODES|directMiss/.test(source));
check('buildGuest builds the lift argv with x64langIrArgs()', /x64langIrArgs\(\{/.test(source));
check(
	'the old always-stripped direct hint is gone',
	!source.includes('a stripped ELF is IR-only today')
);
check(
	'the old unconditional lift hints are gone',
	!source.includes('check that the ELF entry is a sized function and the binary is a supported static ELF64')
);

/* ------------------------------- 9. the timings line never prints NaN ----- */

/* The direct backend lifts in one x64lang spawn (no IR, no wasm-ld), so it
 * used to leave `timings.liftMs` undefined while the summary formatted it
 * anyway: `timings: lift NaNs`.  Both paths now record it, and an unknown
 * timing prints `n/a`.  The fixtures below are summaries, not runs. */
function fixtureSummary(overrides = {}) {
	return {
		source: 'local',
		input: 'busybox:1.36.1-uclibc',
		image: { normalized: 'busybox:1.36.1-uclibc' },
		imageId: 'sha256:0123456789abcdef',
		exe: {
			guestPath: '/bin/busybox',
			size: 811160,
			mode: '0755',
			elf: { static: true, stripped: true, class: 'ELF64', machine: 'x86_64' },
		},
		wasm: { out: '/w/guest.wasm', bytes: 43118110, sha256: 'a'.repeat(64), imports: ['linux.syscall'] },
		firmware: null,
		warnings: [],
		timings: { resolveMs: 10, exportMs: 20, selectMs: 30, liftMs: 21300, linkMs: 0, inspectMs: 1, totalMs: 21340 },
		kept: null,
		...overrides,
	};
}

function timingsLine(summary) {
	return (formatSummary(summary).match(/^ {2}timings: .*$/m) || [''])[0];
}

/* A direct run: the lift is the whole 21.3 s, there is no separate link. */
const directLine = timingsLine(fixtureSummary());
check(
	'a direct summary prints "lift <n>s  link <n>s  total <n>s"',
	/^ {2}timings: lift 21\.3s {2}link 0\.0s {2}total 21\.3s$/.test(directLine),
	JSON.stringify(directLine)
);
check('the direct summary line contains no NaN', !/NaN/.test(formatSummary(fixtureSummary())), JSON.stringify(directLine));

/* A phase that never ran has no number; it must read `n/a`, not `NaN`. */
const unknownLine = timingsLine(fixtureSummary({ timings: { resolveMs: 10, exportMs: 20, selectMs: 30, totalMs: 21340 } }));
check(
	'an unknown timing prints n/a instead of NaN',
	/^ {2}timings: lift n\/a {2}link n\/a {2}total 21\.3s$/.test(unknownLine),
	JSON.stringify(unknownLine)
);
check(
	'toSecs formats numbers and degrades to n/a',
	toSecs(0) === '0.0s' && toSecs(21300) === '21.3s' && toSecs(undefined) === 'n/a' && toSecs(NaN) === 'n/a' && toSecs(null) === 'n/a',
	`${toSecs(0)} ${toSecs(21300)} ${toSecs(undefined)} ${toSecs(NaN)} ${toSecs(null)}`
);

/* Wiring: the direct branch times its own x64lang spawn into liftMs, and both
 * branches record it (one per backend). */
const directBlock = source.slice(
	source.indexOf("if (requestedBackend === 'direct') {"),
	source.indexOf('let irBytes = 0;')
);
check(
	'the direct branch times its x64lang spawn',
	/t = now\(\);/.test(directBlock) && /timings\.liftMs = now\(\) - t;/.test(directBlock),
	`${directBlock.length} B block`
);
check(
	'both backends record timings.liftMs',
	(source.match(/timings\.liftMs = now\(\) - t;/g) || []).length === 2,
	`${(source.match(/timings\.liftMs = now\(\) - t;/g) || []).length} assignment(s)`
);

/* ---------------------------------------------------------------- finish -- */

if (failures > 0) {
	console.error(`FAIL ${failures}/${checks} checks`);
	process.exit(1);
}
console.log(`PASS ${checks} checks`);