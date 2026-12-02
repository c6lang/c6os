#!/usr/bin/env node
/*
 * c6os-linux-abi number/layout gate (M1).
 *
 *   node tools/c6os-linux-abi/check-tables.mjs --check
 *
 * Exit code 0 only when every check below passes.  The last stdout line is
 * always one of:
 *
 *   check-tables: ok header=N doc=89 native-cases=M gaps=K legacy=B
 *   check-tables: FAIL <n> problem(s)
 *
 * Checks (docs/c6os-linux-abi.md is the normative spec):
 *   a. include/c6os-linux-abi/c6os_linux_abi.h is the one x86_64 number table:
 *      every C6OS_NR_* equals tools/c6os-linux-abi/linux-x64-table.mjs, every
 *      table row exists in the header (both directions), and no two names
 *      share a number;
 *   a2. the C6OS_E* constants equal docs section 3.3 (the x64 errno table);
 *   b. every (nr, name) row of the docs section 4 table exists in the header
 *      with that exact number;
 *   c. every size in the docs section 6 struct table matches the
 *      `_Static_assert(sizeof(struct c6os_X) == N, ...)` text in the header;
 *      a "variable length" row must NOT have a sizeof assert;
 *   d. include/c6os/linux_abi.h carries no numbers: every `#define LX_SYS_x`
 *      must be exactly `C6OS_NR_x` (the old asm-generic numbers must not come
 *      back);
 *   e. linux/sys.c coverage of the docs section 4 subset: a missing call must
 *      be listed in tools/c6os-linux-abi/known-gaps.tsv, and a listed call
 *      that is now implemented is a failure too (stale allowlist);
 *   f. abi/wasm-linux/wasm_abi.h + wasm_syscall.c6 are the LEGACY uya-agent
 *      ABI (send=44/recv=45/sendto=46/recvfrom=47, ILP32 structs).  They are
 *      counted only and never compared against the x64 table: reporting drift
 *      there would be wrong by construction.  See docs section 10.
 *
 * The script is read-only; there is nothing to regenerate.  `--check` is the
 * documented invocation, plain invocation runs the same checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LINUX_X64_BY_NAME,
	LINUX_X64_BY_NR,
	LINUX_X64_SYSCALLS,
	LINUX_X64_TABLE_SOURCE,
} from './linux-x64-table.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TOOLS_DIR, '../..');

const AUTHORITY_H = path.join(REPO_ROOT, 'include/c6os-linux-abi/c6os_linux_abi.h');
const NATIVE_H = path.join(REPO_ROOT, 'include/c6os/linux_abi.h');
const DOC = path.join(REPO_ROOT, 'docs/c6os-linux-abi.md');
const SYS_C = path.join(REPO_ROOT, 'linux/sys.c');
const WASM_ABI_H = path.join(REPO_ROOT, 'abi/wasm-linux/wasm_abi.h');
const WASM_SYSCALL_C6 = path.join(REPO_ROOT, 'abi/wasm-linux/wasm_syscall.c6');
const KNOWN_GAPS = path.join(TOOLS_DIR, 'known-gaps.tsv');

const GAP_SURFACES = new Set(['linux-sys']);

const problems = [];
function fail(msg) {
	problems.push(msg);
}
function note(msg) {
	console.log(`check-tables: ${msg}`);
}

function readText(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch (err) {
		fail(`cannot read ${path.relative(REPO_ROOT, file)}: ${err.message}`);
		return '';
	}
}

/* Slice the text between a start regex and the next end regex. */
function sliceBetween(text, startRe, endRe) {
	const start = startRe.exec(text);
	if (!start) return null;
	const rest = text.slice(start.index + start[0].length);
	const end = endRe.exec(rest);
	return end ? rest.slice(0, end.index) : rest;
}

function sortedKeys(map) {
	return [...map.keys()].sort();
}

/* ---- load inputs ------------------------------------------------------- */

const headerText = readText(AUTHORITY_H);
const nativeText = readText(NATIVE_H);
const docText = readText(DOC);
const sysText = readText(SYS_C);
const wasmAbiText = readText(WASM_ABI_H);
const wasmSyscallText = readText(WASM_SYSCALL_C6);

/* ---- (a) authority header vs the x64 table ----------------------------- */

const enumBody = sliceBetween(headerText, /enum\s+c6os_syscall_nr\s*\{/, /\n\};/);
const headerNr = new Map(); /* name -> nr */
const headerNrNames = new Map(); /* nr -> [names] */
if (enumBody == null) {
	fail('authority header: enum c6os_syscall_nr not found');
} else {
	for (const m of enumBody.matchAll(/^\s*C6OS_NR_([a-z0-9_]+)\s*=\s*(\d+)\s*,/gm)) {
		const [, name, nrText] = m;
		const nr = Number(nrText);
		if (headerNr.has(name)) {
			fail(`authority header: C6OS_NR_${name} defined twice`);
			continue;
		}
		headerNr.set(name, nr);
		const names = headerNrNames.get(nr) ?? [];
		names.push(name);
		headerNrNames.set(nr, names);
	}
	if (headerNr.size === 0) fail('authority header: enum c6os_syscall_nr is empty');
}

let tableMatches = 0;
for (const [name, nr] of headerNr) {
	const tableNr = LINUX_X64_BY_NAME.get(name);
	if (tableNr == null) {
		fail(`authority header: C6OS_NR_${name}=${nr} is not an x86_64 syscall name`);
	} else if (tableNr !== nr) {
		fail(
			`authority header: C6OS_NR_${name}=${nr} but linux-x64-table says ${tableNr}`
		);
	} else {
		tableMatches += 1;
	}
}
let tableMissing = 0;
for (const [nr, name] of LINUX_X64_SYSCALLS) {
	if (!headerNr.has(name)) {
		fail(`authority header: missing C6OS_NR_${name} = ${nr} (x64 table row)`);
		tableMissing += 1;
	}
}
for (const [nr, names] of headerNrNames) {
	if (names.length > 1) {
		fail(`authority header: ${nr} is assigned to ${names.join(', ')}`);
	}
}

/* ---- (a2) errno constants vs docs section 3.3 -------------------------- */

const docErrno = new Map(); /* name -> nr */
const docErrnoSection = sliceBetween(docText, /^### 3\.3.*$/m, /^## 4\./m);
if (docErrnoSection == null) {
	fail('docs: section 3.3 (errno) not found');
} else {
	for (const m of docErrnoSection.matchAll(/^\|\s*(\d+)\s*\|\s*`(E[A-Z0-9_]+)`\s*\|/gm)) {
		docErrno.set(m[2], Number(m[1]));
	}
}
const enumErrnoBody = sliceBetween(headerText, /enum\s+c6os_errno\s*\{/, /\n\};/);
const headerErrno = new Map();
if (enumErrnoBody == null) {
	fail('authority header: enum c6os_errno not found');
} else {
	for (const m of enumErrnoBody.matchAll(/^\s*C6OS_(E[A-Z0-9_]+)\s*=\s*(\d+)\s*,/gm)) {
		headerErrno.set(m[1], Number(m[2]));
	}
}
let errnoMatches = 0;
for (const [name, nr] of docErrno) {
	if (!headerErrno.has(name)) {
		fail(`authority header: missing C6OS_${name} = ${nr} (docs 3.3)`);
	} else if (headerErrno.get(name) !== nr) {
		fail(
			`authority header: C6OS_${name}=${headerErrno.get(name)} but docs 3.3 says ${nr}`
		);
	} else {
		errnoMatches += 1;
	}
	}
for (const [name, nr] of headerErrno) {
	if (!docErrno.has(name)) {
		fail(`authority header: C6OS_${name}=${nr} is not in docs 3.3`);
	}
}

/* ---- (b) docs section 4 subset vs the authority header ----------------- */

const doc4Section = sliceBetween(docText, /^## 4\./m, /^## 5\./m);
const docCalls = new Map(); /* name -> nr, in doc order */
const docCallOrder = [];
if (doc4Section == null) {
	fail('docs: section 4 not found');
} else {
	for (const m of doc4Section.matchAll(/^\|\s*(\d+)\s*\|\s*([a-z][a-z0-9_]*)\s*\|/gm)) {
		const nr = Number(m[1]);
		const name = m[2];
		if (docCalls.has(name)) {
			fail(`docs 4: ${name} is listed twice`);
			continue;
		}
		docCalls.set(name, nr);
		docCallOrder.push(name);
	}
	if (docCalls.size === 0) fail('docs: section 4 table is empty');
}
let docMatches = 0;
for (const [name, nr] of docCalls) {
	const headerValue = headerNr.get(name);
	if (headerValue == null) {
		fail(`docs 4: ${name}=${nr} has no C6OS_NR_${name} in the authority header`);
	} else if (headerValue !== nr) {
		fail(`docs 4: ${name} is ${nr} but C6OS_NR_${name} is ${headerValue}`);
	} else {
		docMatches += 1;
	}
	const tableNr = LINUX_X64_BY_NAME.get(name);
	if (tableNr == null) {
		fail(`docs 4: ${name}=${nr} is not an x86_64 syscall number`);
	} else if (tableNr !== nr) {
		fail(`docs 4: ${name} is ${nr} but x86_64 Linux says ${tableNr}`);
	}
}

/* ---- (c) docs section 6 struct sizes vs the header asserts ------------- */

const sizeAsserts = new Map(); /* header struct name (without c6os_) -> size */
let offsetAsserts = 0;
for (const m of headerText.matchAll(
	/_Static_assert\(sizeof\(struct c6os_([a-z0-9_]+)\)\s*==\s*(\d+)\s*,/g
)) {
	if (sizeAsserts.has(m[1])) fail(`authority header: sizeof assert for c6os_${m[1]} twice`);
	sizeAsserts.set(m[1], Number(m[2]));
}
for (const m of headerText.matchAll(/_Static_assert\(offsetof\(struct c6os_[a-z0-9_]+/g)) {
	void m;
	offsetAsserts += 1;
}

const docStructs = new Map(); /* doc name -> size | null (variable length) */
const doc6Section = sliceBetween(docText, /^## 6\./m, /^## 7\./m);
if (doc6Section == null) {
	fail('docs: section 6 not found');
} else {
	for (const m of doc6Section.matchAll(/^\|\s*`struct ([a-z0-9_]+)`\s*\|\s*([^|]+?)\s*\|/gm)) {
		const sizeText = m[2].replace(/[\s*]/g, '');
		docStructs.set(m[1], /^\d+$/.test(sizeText) ? Number(sizeText) : null);
	}
	if (docStructs.size === 0) fail('docs: section 6 struct table is empty');
}
let structMatches = 0;
let variableStructs = 0;
for (const [name, size] of docStructs) {
	if (size == null) {
		variableStructs += 1;
		if (sizeAsserts.has(name)) {
			fail(
				`docs 6: \`struct ${name}\` is variable length but the header asserts ${sizeAsserts.get(name)} bytes`
			);
		}
		continue;
	}
	const asserted = sizeAsserts.get(name);
	if (asserted == null) {
		fail(`docs 6: \`struct ${name}\` (${size} bytes) has no sizeof assert in the header`);
	} else if (asserted !== size) {
		fail(`docs 6: \`struct ${name}\` is ${size} bytes but the header asserts ${asserted}`);
	} else {
		structMatches += 1;
	}
}

/* ---- (d) native LX_SYS_* must be aliases, never numbers ---------------- */

const nativeAliases = new Map(); /* name -> rhs */
for (const m of nativeText.matchAll(/^#define\s+LX_SYS_([a-z0-9_]+)\s+(\S+)\s*$/gm)) {
	const [, name, rhs] = m;
	if (nativeAliases.has(name)) fail(`native header: LX_SYS_${name} defined twice`);
	nativeAliases.set(name, rhs);
	if (rhs !== `C6OS_NR_${name}`) {
		fail(`native header: LX_SYS_${name} is '${rhs}', expected 'C6OS_NR_${name}'`);
	}
	if (!headerNr.has(name)) {
		fail(`native header: LX_SYS_${name} aliases a missing C6OS_NR_${name}`);
	}
}
if (nativeAliases.size === 0) fail('native header: no LX_SYS_* aliases found');

/* ---- (e) linux/sys.c coverage vs docs section 4 + known gaps ----------- */

const nativeCases = new Set();
for (const m of sysText.matchAll(/case\s+LX_SYS_([a-z0-9_]+)\s*:/g)) {
	nativeCases.add(m[1]);
}
if (nativeCases.size === 0) fail('linux/sys.c: no case LX_SYS_* labels found');

const gaps = new Map(); /* name -> surface */
const gapsText = readText(KNOWN_GAPS);
let gapLineNo = 0;
for (const raw of gapsText.split('\n')) {
	gapLineNo += 1;
	const line = raw.trim();
	if (line === '' || line.startsWith('#')) continue;
	const parts = raw.split('\t');
	if (parts.length < 3) {
		fail(`known-gaps.tsv:${gapLineNo}: expected surface<TAB>name<TAB>reason`);
		continue;
	}
	const [surface, name] = parts.map((p) => p.trim());
	if (!GAP_SURFACES.has(surface)) {
		fail(`known-gaps.tsv:${gapLineNo}: unknown surface '${surface}'`);
		continue;
	}
	if (!/^[a-z][a-z0-9_]*$/.test(name)) {
		fail(`known-gaps.tsv:${gapLineNo}: bad syscall name '${name}'`);
		continue;
	}
	if (gaps.has(name)) {
		fail(`known-gaps.tsv:${gapLineNo}: duplicate entry for ${name}`);
		continue;
	}
	gaps.set(name, surface);
}

const missingFromNative = [];
for (const name of docCallOrder) {
	if (!nativeCases.has(name)) missingFromNative.push(name);
}
for (const name of missingFromNative) {
	if (!gaps.has(name)) {
		fail(`linux/sys.c: ${name} is in docs 4 but not implemented and not in known-gaps.tsv`);
	}
}
for (const name of sortedKeys(gaps)) {
	if (!docCalls.has(name)) {
		fail(`known-gaps.tsv: ${name} is not a docs 4 syscall; remove the stale entry`);
	} else if (nativeCases.has(name)) {
		fail(`known-gaps.tsv: ${name} is implemented in linux/sys.c; remove the stale entry`);
	}
}
const implementedDocCalls = docCallOrder.filter((name) => nativeCases.has(name)).length;

/* ---- (f) legacy uya ABI: counted, never compared ----------------------- */

/* The legacy dispatcher compares `nr == (i64)WASM_LX_SYS_x` and the legacy
 * header defines those as LX_SYS_* literals inside its own #ifndef block.
 * Count both shapes; they are a different ABI (send=44/recv=45/sendto=46/
 * recvfrom=47) and must not be folded into the x64 table.
 */
const legacyNames = new Set();
let legacySites = 0;
for (const m of wasmSyscallText.matchAll(
	/nr\s*==\s*\(i64\)\s*WASM_LX_SYS_([a-z0-9_]+)/g
)) {
	legacyNames.add(m[1]);
	legacySites += 1;
}
for (const m of wasmSyscallText.matchAll(/case\s+WASM_LX_SYS_([a-z0-9_]+)\s*:/g)) {
	legacyNames.add(m[1]);
	legacySites += 1;
}
const legacyHeaderDefs = [
	...wasmAbiText.matchAll(/^#define\s+WASM_LX_SYS_([a-z0-9_]+)\s+/gm),
].length;
if (legacyNames.size === 0) {
	fail('abi/wasm-linux/wasm_syscall.c6: no legacy WASM_LX_SYS_* branches found');
}
if (legacyHeaderDefs === 0) {
	fail('abi/wasm-linux/wasm_abi.h: no legacy WASM_LX_SYS_* definitions found');
}

/* ---- report ------------------------------------------------------------ */

note(`source: ${LINUX_X64_TABLE_SOURCE}`);
if (problems.length === 0) {
	note(
		`header: ${tableMatches}/${LINUX_X64_SYSCALLS.length} x64 numbers match, ` +
			`${tableMissing} missing, no duplicate values`
	);
	note(`doc3: ${errnoMatches}/${docErrno.size} errno values match`);
	note(`doc4: ${docMatches}/${docCalls.size} calls match C6OS_NR_* and x86_64`);
	note(
		`doc6: ${structMatches}/${docStructs.size - variableStructs} struct sizes match, ` +
			`${variableStructs} variable-length, ${offsetAsserts} offset asserts`
	);
	note(
		`native: ${nativeAliases.size} LX_SYS_* aliases, ${nativeCases.size} case labels, ` +
			`${implementedDocCalls}/${docCallOrder.length} docs 4 calls implemented, ` +
			`${gaps.size} known gaps`
	);
	note(
		`legacy: ${legacyNames.size} names / ${legacySites} comparison sites in ` +
			`abi/wasm-linux (uya ABI, not compared to x64)`
	);
	console.log(
		`check-tables: ok header=${headerNr.size} doc=${docCalls.size} ` +
			`native-cases=${nativeCases.size} gaps=${gaps.size} legacy=${legacyNames.size}`
	);
	process.exit(0);
}

for (const problem of problems) console.error(`FAIL: ${problem}`);
console.log(`check-tables: FAIL ${problems.length} problem(s)`);
process.exit(1);
