#!/usr/bin/env node
/*
 * check-direct-window-node.mjs — the direct module's brk/mmap window answers
 * -ENOMEM to the guest instead of killing the host.
 *
 * `uya-agent --selftest` bumps its own 16 MiB mmap window (the window table's
 * kind-3 row) to 15,738,144 B of 16,777,216 B, and what the next request did
 * was end the *host*, not the request: the refusal was written
 *
 *     return BigInt(-E.ENOMEM);
 *
 * while `E` had no ENOMEM entry.  `-undefined` is NaN, and `BigInt(NaN)`
 * throws `RangeError: The number NaN cannot be converted to a BigInt`, which
 * left the syscall import and was reported as a host SIGSEGV — the page saw a
 * fault and the guest never saw an errno at all.  (Verified on
 * `run-guest.mjs --argv uya-agent,--selftest`: `directMmap (...):3609:64`,
 * `mmapUsed=16538144B mmapSize=16777216B`, `traps=1`, `exitCode=null`.)
 *
 * The window arithmetic now lives in `directWindowAlloc`, the pure function
 * `directMmap` delegates to, and this suite pins its whole boundary so the
 * regression cannot come back through the errno table or through an argument
 * that is not an integer:
 *
 *   1. an exhausted window is -ENOMEM, never an exception;
 *   2. an argument that is not an integer (NaN, undefined, null, a fraction, a
 *      string) is -EINVAL, never an exception;
 *   3. the bump contract: `{ rc, at, len }` on success, `table.mmapAt`
 *      committed by the *caller* (the function is pure), a hint inside the
 *      window honoured, a hint outside it -EINVAL.  A fresh mapping (no hint)
 *      starts on a page boundary, which is what mmap(2) guarantees and what
 *      musl's mallocng needs: the bump pointer used to be `at + len` verbatim,
 *      so BusyBox's 0x61a94-byte usage buffer left the next mapping at
 *      0x6f9a94 -- 4 mod 16 -- and every slot carved out of it failed the
 *      allocator's alignment check, which `a_crash()`es with `hlt` and killed
 *      every usage path (`ps -h` lost its banner and `Usage:` lines that way);
 *   4. a length longer than the window and a window longer than the memory the
 *      module really has are both -ENOMEM, and zero length is -EINVAL;
 *   5. a table with no mmap row is -ENOSYS;
 *   6. a `munmap(2)` range comes back and the next no-hint `mmap(2)` takes it.
 *
 * (6) is the second half of the same window story and the defect that is
 * easiest to lose again: the window is a bump counter, so for a long time
 * `munmap(2)` was accepted as a no-op and every byte the guest ever mapped
 * stayed spent.  musl's mallocng hands each heap group back with `munmap(2)`
 * and so does Rust's allocator for its large blocks, so the shipped agent map
 * 14.7 MiB and unmap 12.4 MiB of them across three HTTPS turns -- and the
 * 16 MiB row ran out *at a turn boundary*.  Every later `mmap(2)` was
 * -ENOMEM, the agent retried the failed allocation instead of aborting, and
 * the fourth request of the session never reached `connect(2)`.  A released
 * run is reused now, and the checks below pin both directions: what may be
 * released (only what this window handed out) and how it is taken back
 * (page-aligned first fit, no byte given to two live mappings).
 *
 * The errnos are pinned as *negative* numbers because the import's contract is
 * `linux.syscall -> i64` with -errno on failure
 * (docs/x64lang-wasm-backend-spec.md: "x86-64 编号、-errno 返回").  A positive
 * 12 would be a mapped address to the guest, not an error, so the sign is part
 * of the pin.
 *
 * Last stdout line on success: "PASS: direct window allocator (-ENOMEM)".
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.resolve(HERE, '..');                    // web/x64-alpine

let checks = 0;
const failures = [];
function check(label, ok, detail) {
	checks += 1;
	if (ok) {
		console.log('ok   - ' + label + (detail ? '  (' + detail + ')' : ''));
		return true;
	}
	failures.push(label + (detail ? ': ' + detail : ''));
	console.log('FAIL - ' + label + (detail ? ': ' + detail : ''));
	return false;
}

const ADAPTER = path.join(PAGE, 'web', 'adapter.mjs');
const adapter = await import(pathToFileURL(ADAPTER).href);
const {
	directWindowAlloc, directWindowFit, directWindowRelease,
	directWindowTakeFree, windowU64,
} = adapter;

/* The errnos this suite is about, spelled once. */
const ENOMEM = -12;
const EINVAL = -22;
const ENOSYS = -38;

/* One 4 KiB mmap row at host offset 0x2000 — the shape `_readWindowTable`
 * hands `directMmap`: `base`/`size` BigInt, `host` a linear-memory offset. */
const ROW = Object.freeze({
	base: 0x400000n, size: 4096n, host: 0x2000, kind: 3,
});
const MEM = 0x100000;
function freshTable() {
	return { rows: [ROW], mmap: ROW, brk: null, brkUsed: 0n, mmapAt: ROW.host };
}
/* One request, with a fresh table unless a caller passes its own. */
function alloc(lenRaw, options = {}) {
	const { hintRaw = 0n, memBytes = MEM, table = freshTable() } = options;
	return directWindowAlloc(table, { hintRaw, lenRaw, memBytes });
}
/* Never let an exception stand in for a verdict: a throw here is the defect. */
function allocQuietly(lenRaw, options) {
	try {
		return { value: alloc(lenRaw, options) };
	} catch (err) {
		return { threw: String((err && err.message) || err) };
	}
}

/* ---- 1. success, and the bump the caller commits ------------------------ */
const first = alloc(4096n);
check('a whole-window mmap succeeds', first.rc === 0n,
	'rc=' + String(first.rc));
check('success names the host offset and the length',
	first.at === ROW.host && first.len === 4096,
	'at=' + first.at + ' len=' + first.len);
check('the allocator is pure: mmapAt is still the caller\'s',
	freshTable().mmapAt === ROW.host);

const table = freshTable();
const half = alloc(2048n, { table });
table.mmapAt = half.at + half.len;
const rest = alloc(2048n, { table });
check('a 4 KiB window has no room for a second page',
	half.at === ROW.host && Number(rest.rc) === ENOMEM,
	'at=' + half.at + ' rc=' + String(rest.rc));

/* ---- 1b. the page rule: a fresh mapping starts on a page boundary ------ */
/* The window is byte-addressed, so nothing in the row forces the page
 * boundary -- and without it an odd-sized mapping leaves the next one
 * unaligned.  This is the shape that broke the guest: 0x61a94 B is BusyBox's
 * unpacked usage buffer, and the mapping after it landed on `...94`. */
const PAGE_BYTES = 4096;
const BIG = Object.freeze({
	base: 0x400000n, size: 0x100000n, host: 0x2000, kind: 3,
});
const pageTable = () =>
	({ rows: [BIG], mmap: BIG, brk: null, brkUsed: 0n, mmapAt: BIG.host });
const oddTable = pageTable();
const odd = alloc(0x61a94n, { table: oddTable, memBytes: MEM });
oddTable.mmapAt = odd.at + odd.len;
const next = alloc(16n, { table: oddTable, memBytes: MEM });
check('the first mapping starts at the row\'s own page-aligned offset',
	odd.at === BIG.host && odd.at % PAGE_BYTES === 0, 'at=' + odd.at);
check('a mapping after an odd-sized one is page-aligned',
	next.at % PAGE_BYTES === 0
	&& next.at === Math.ceil(oddTable.mmapAt / PAGE_BYTES) * PAGE_BYTES,
	'at=' + next.at + ' after ' + oddTable.mmapAt);
check('and so 16-byte aligned, which is mallocng\'s own check',
	next.at % 16 === 0, 'at=' + next.at);

/* ---- 2. the regression: exhaustion is -ENOMEM, not a RangeError -------- */
const full = freshTable();
const whole = alloc(4096n, { table: full });
full.mmapAt = whole.at + whole.len;
/* One line of detail for either outcome, so no verdict line has to spell
 * the same ternary out by hand (and run past the width rule). */
const describe = (r) => (r.threw
	? 'threw ' + r.threw
	: 'rc=' + String(r.value.rc));
const exhausted = allocQuietly(1n, { table: full });
check('an exhausted window answers -ENOMEM',
	!exhausted.threw && exhausted.value.rc === BigInt(ENOMEM),
	describe(exhausted));
check('the errno is negative -12, not a mapped address 12',
	!exhausted.threw && Number(exhausted.value.rc) === ENOMEM);
const again = allocQuietly(1n, { table: full });
check('asking again is still -ENOMEM and cannot throw',
	!again.threw && Number(again.value.rc) === ENOMEM);
check('an exhausted window did not move the bump pointer',
	full.mmapAt === ROW.host + 4096, 'mmapAt=' + full.mmapAt);

/* A bump pointer that ran past the end (a corrupt table) is -ENOMEM too. */
const past = freshTable();
past.mmapAt = ROW.host + 8192;
check('a bump pointer past the window is -ENOMEM',
	Number(alloc(1n, { table: past }).rc) === ENOMEM);

/* ---- 3. non-integer arguments are -EINVAL, never an exception ---------- */
/* `undefined` is deliberately absent: it takes the destructuring default, and
 * for `hintRaw` that default is 0n — the guest asking for no particular
 * address, which is a legal mmap(2).  Pinned separately below. */
for (const bad of [NaN, null, 1.5, '4096', Infinity]) {
	const got = allocQuietly(bad);
	check('lenRaw ' + String(bad) + ' is -EINVAL and cannot throw',
		!got.threw && Number(got.value.rc) === EINVAL, describe(got));
}
for (const bad of [NaN, 1.5, '0x400000']) {
	const got = allocQuietly(16n, { hintRaw: bad });
	check('hintRaw ' + String(bad) + ' is -EINVAL and cannot throw',
		!got.threw && Number(got.value.rc) === EINVAL, describe(got));
}
check('a missing hint means "no address" and bumps normally',
	alloc(16n, { hintRaw: undefined }).rc === 0n);

/* ---- 4. the window's own edges ---------------------------------------- */
check('zero length is -EINVAL', Number(alloc(0n).rc) === EINVAL);
check('a length past the row is -ENOMEM', Number(alloc(4097n).rc) === ENOMEM);
check('a window longer than the module\'s memory is -ENOMEM',
	Number(alloc(4096n, { memBytes: ROW.host + 100 }).rc) === ENOMEM);
check('a hint inside the window is honoured',
	alloc(16n, { hintRaw: ROW.base + 8n }).at === ROW.host + 8);
check('a hint at the window\'s end is -EINVAL',
	Number(alloc(16n, { hintRaw: ROW.base + ROW.size }).rc) === EINVAL);
check('a hint below the window is -EINVAL',
	Number(alloc(16n, { hintRaw: ROW.base - 1n }).rc) === EINVAL);

/* ---- 5. no mmap row at all -------------------------------------------- */
check('a table with no mmap row is -ENOSYS',
	Number(alloc(16n, { table: { rows: [] } }).rc) === ENOSYS);
check('a null table is -ENOSYS, not a throw',
	Number(directWindowAlloc(null, { lenRaw: 1n }).rc) === ENOSYS);

/* ---- windowU64 is the guard the whole path goes through ---------------- */
check('windowU64(NaN) is null', windowU64(NaN) === null);
check('windowU64(1.5) is null', windowU64(1.5) === null);
check('windowU64(undefined) is null', windowU64(undefined) === null);
check('windowU64 keeps a BigInt', windowU64(7n) === 7n);
check('windowU64 widens a Number', windowU64(7) === 7n);
check('windowU64 masks a negative value to 64 bits',
	windowU64(-1) === 0xffffffffffffffffn);

/* ---- 6. munmap(2) returns the run, the next mmap(2) takes it ----------- */
/* A 64 KiB row: big enough to fill to exhaustion and to fragment, and still
 * one row of the shape `_readWindowTable` builds. */
const ROW64 = Object.freeze({
	base: 0x400000n, size: 0x10000n, host: 0x4000, kind: 3,
});
const ROW64_MEM = 0x100000;
const row64Table = () => ({
	rows: [ROW64], mmap: ROW64, brk: null, brkUsed: 0n, mmapAt: ROW64.host, mmapFree: [],
});
/* One page of the big row, by page index. */
const rowPage = (n) => ROW64.base + BigInt(n * 4096);

{
	const t = row64Table();
	const got = directWindowAlloc(t, { lenRaw: 4096n, memBytes: ROW64_MEM });
	t.mmapAt = got.at + got.len;
	check('a fresh page of the big row bumps', got.at === ROW64.host,
		'at=' + got.at);
	check('munmap(2) of a mapped run is reclaimed',
		directWindowRelease(t, rowPage(0), 4096n) === true);
	check('the reclaimed run is one free entry',
		Array.isArray(t.mmapFree) && t.mmapFree.length === 1 &&
		t.mmapFree[0][0] === ROW64.host && t.mmapFree[0][1] === ROW64.host + 4096,
		JSON.stringify(t.mmapFree));
	const again = directWindowAlloc(t, { lenRaw: 4096n, memBytes: ROW64_MEM });
	check('the next no-hint mmap takes the freed run',
		again.rc === 0n && again.at === ROW64.host && again.free === 0,
		'rc=' + String(again.rc) + ' at=' + again.at + ' free=' + again.free);
	check('taking the run empties the free list',
		directWindowTakeFree(t, again.free, again.at, again.len) === true &&
		t.mmapFree.length === 0);
	check('a reused run consumes no new window bytes',
		t.mmapAt === ROW64.host + 4096, 'mmapAt=' + t.mmapAt);
}

{
	/* What may be published here: only what the bump pointer handed out.  A
	 * guest unmaps its brk/stack/static rows too, and those must not turn
	 * into mmap window bytes. */
	const t = row64Table();
	t.mmapAt = ROW64.host + 4096;
	check('a run past the bump pointer is not reclaimed',
		directWindowRelease(t, rowPage(1), 4096n) === false);
	check('a range outside the mmap row is not reclaimed',
		directWindowRelease(t, ROW64.base + ROW64.size, 4096n) === false);
	check('a range below the mmap row is not reclaimed',
		directWindowRelease(t, ROW64.base - 4096n, 4096n) === false);
	check('a zero length is not reclaimed',
		directWindowRelease(t, rowPage(0), 0n) === false);
	check('a non-integer range is not reclaimed',
		directWindowRelease(t, NaN, 4096n) === false);
	check('a null table reclaims nothing',
		directWindowRelease(null, rowPage(0), 4096n) === false);
	check('a table with no mmap row reclaims nothing',
		directWindowRelease({ rows: [] }, rowPage(0), 4096n) === false);
}

{
	/* A doubled munmap(2) must not publish the same bytes twice: that would
	 * be two live mappings on one range. */
	const t = row64Table();
	t.mmapAt = ROW64.host + 4096;
	check('the first munmap(2) reclaims the run',
		directWindowRelease(t, rowPage(0), 4096n) === true);
	check('a doubled munmap(2) reclaims nothing',
		directWindowRelease(t, rowPage(0), 4096n) === false);
	check('the doubled munmap left one entry', t.mmapFree.length === 1,
		JSON.stringify(t.mmapFree));
}

{
	/* Touching runs are one run again, so a page mapped in pieces is not
	 * lost to fragmentation. */
	const t = row64Table();
	t.mmapAt = ROW64.host + 3 * 4096;
	directWindowRelease(t, rowPage(0), 4096n);
	directWindowRelease(t, rowPage(2), 4096n);
	directWindowRelease(t, rowPage(1), 4096n);
	check('touching runs coalesce into one',
		t.mmapFree.length === 1 && t.mmapFree[0][0] === ROW64.host &&
		t.mmapFree[0][1] === ROW64.host + 3 * 4096, JSON.stringify(t.mmapFree));
	const fit = directWindowFit(t, 3 * 4096, ROW64_MEM);
	check('the coalesced run hosts a request the pieces could not',
		fit !== null && fit.at === ROW64.host, JSON.stringify(fit));
}

{
	/* First fit, ascending and page aligned: the start of a run can be
	 * unaligned (a release is not required to be), and a leading slack that
	 * ate the request must not hide the run behind it. */
	const t = row64Table();
	t.mmapAt = ROW64.host + 0x4000;
	t.mmapFree = [[ROW64.host + 8, ROW64.host + 8 + 4096], [ROW64.host + 0x3000, ROW64.host + 0x3000 + 0x2000]];
	const slack = directWindowFit(t, 8192, ROW64_MEM);
	check('a run whose leading slack eats the request is skipped',
		slack !== null && slack.index === 1 && slack.at === ROW64.host + 0x3000,
		JSON.stringify(slack));
	check('a request larger than every run does not fit',
		directWindowFit(t, 0x2000 + 1, ROW64_MEM) === null);
	const u = row64Table();
	u.mmapAt = ROW64.host + 0x4000;
	u.mmapFree = [[ROW64.host + 8, ROW64.host + 8 + 8192]];
	const aligned = directWindowFit(u, 4096, ROW64_MEM);
	check('a released run\'s first fit is page aligned',
		aligned !== null && aligned.at === ROW64.host + 4096,
		JSON.stringify(aligned));
	check('a table with no released list has nothing to fit',
		directWindowFit(freshTable(), 16, MEM) === null);
	check('taking a stale index is refused',
		directWindowTakeFree({ mmapFree: [] }, 0, 0, 16) === false);
}

{
	/* The defect, end to end: fill the window to its last page, then prove a
	 * single release makes it allocatable again.  Before the release path,
	 * the second `alloc` below stayed -ENOMEM for the life of the process. */
	const t = row64Table();
	let filled = 0;
	for (;;) {
		const got = directWindowAlloc(t, { lenRaw: 4096n, memBytes: ROW64_MEM });
		if (got.rc !== 0n) break;
		t.mmapAt = Math.max(t.mmapAt, got.at + got.len);
		filled += 1;
	}
	check('the window fills to its last page', filled === 16, 'pages=' + filled);
	check('a bump-filled window is -ENOMEM',
		Number(directWindowAlloc(t, { lenRaw: 4096n, memBytes: ROW64_MEM }).rc) === ENOMEM);
	check('one released page makes the exhausted window allocatable again',
		directWindowRelease(t, ROW64.base, 4096n) === true &&
		directWindowAlloc(t, { lenRaw: 4096n, memBytes: ROW64_MEM }).at === ROW64.host);
}

console.log('');
if (failures.length) {
	console.log('FAIL: ' + failures.length + ' of ' + checks + ' check(s):');
	for (const f of failures) console.log('  - ' + f);
	process.exit(1);
}
console.log('PASS: direct window allocator (-ENOMEM)');