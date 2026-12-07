#!/usr/bin/env node
/*
 * check-x87-group-audit.mjs — pins tools/x64lang/x87-group-audit.mjs and the
 * numbers §8.4 of docs/x64lang-direct-d3-plan.md decides the S4a'/S4b/S4c/S4d
 * order on.
 *
 * The audit answers a question no other tool answers: `--survey` refuses the
 * whole `d9 f0..ff` group under the single name `x87`, so "which members does
 * the image actually use, and how many sites" has to be measured per opcode.
 * The answer is 24 sites / 17 bodies / 9 mnemonics present / 7 never used, and
 * those are the numbers the plan quotes — so they get a gate.
 *
 * Input preference, in this order (and the log says which one was used):
 *
 *   1. the image's OWN musl libc, taken out of the committed composite blob
 *      (`web/x64-alpine/image/image.bin` at the offset the committed
 *      `manifest.json` records for `/lib/ld-musl-x86_64.so.1`, which
 *      `/lib/libc.musl-x86_64.so.1` links to).  Nothing is downloaded; the
 *      extracted bytes are checked against the pinned sha256, so a regenerated
 *      image fails here instead of silently auditing a different libc;
 *
 *   2. if no image is committed, a synthesized ELF carrying the same
 *      `d9 f0..ff` bytes, replayed through `--listing` (see below).
 *
 * Both legs run: the fixture leg always (it is < 100 ms and it is the only test
 * of the `--listing` mode), and the libc leg whenever a host `objdump` exists.
 * objdump is located by explicit path first and only then by PATH, and the
 * libc leg prints SKIP lines when it is genuinely absent (the x87-golden
 * check's `bc` policy: an environment gap is announced, never a silent pass).
 *
 * What is asserted on the libc:
 *
 *   - totals: 24 sites, 17 bodies, 9 mnemonics present, `exact_sites=11`,
 *     `transcendental_sites=13`, and the 7 absent members by name;
 *   - the per-mnemonic site counts (`f2xm1` 4, `fyl2x` 4, `fpatan` 4,
 *     `fyl2xp1` 1, `fsqrt` 3, `frndint` 3, `fscale` 2, `fprem1` 2, `fprem` 1)
 *     and the 17 body names with their site counts;
 *   - `--verify` still passes its 13 self-checks (the count is parsed, never
 *     assumed) and every site's bytes still re-read from the file;
 *   - `--json` / `--md` are byte-identical across two runs, and the `--listing`
 *     replay of the same disassembly is byte-identical with them, so the
 *     offline mode cannot become a different measurement;
 *   - an INDEPENDENT raw-byte scan of the executable sections (own section
 *     header parse, no code from the tool) still finds 84 `d9 f0..ff` pairs, of
 *     which 24 are instruction starts and 60 are operand bytes, nothing else;
 *   - each site's `file_offset` really is its section's `offset + (addr - addr)`.
 *
 * Offline and hermetic: no network, no lift, no wasm toolchain, no docker.  The
 * only host tool is objdump, and it is optional.
 *
 * Usage: node tools/x64lang/check-x87-group-audit.mjs
 * Exit codes: 0 all assertions passed, 1 a failure.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const TOOL_REL = 'tools/x64lang/x87-group-audit.mjs';
const TOOL = path.join(REPO, TOOL_REL);
const IMAGE_REL = 'web/x64-alpine/image/image.bin';
const MANIFEST_REL = 'web/x64-alpine/image/manifest.json';

/* The libc the plan measured: ET_DYN, 662,120 B, sha256 6600020a…cb067552. */
const LIBC_SIZE = 662120;
const LIBC_SHA256 = '6600020aec4ea506e4310a4f48ce8a998e85885d90863bade0e7344dcb067552';
const LIBC_PATH = '/lib/libc.musl-x86_64.so.1';

/* §8.4 table, in opcode order: the 9 present members and their site counts. */
const PRESENT = {
	f2xm1: 4,
	fyl2x: 4,
	fpatan: 4,
	fprem1: 2,
	fprem: 1,
	fyl2xp1: 1,
	fsqrt: 3,
	frndint: 3,
	fscale: 2,
};
const ABSENT = ['fptan', 'fxtract', 'fdecstp', 'fincstp', 'fsincos', 'fsin', 'fcos'];
const BODY_SITES = {
	acosl: 2,
	asinl: 2,
	atan2l: 1,
	atanl: 1,
	expm1l: 1,
	exp2l: 4,
	expl: 2,
	floorl: 1,
	fmodl: 1,
	log10l: 1,
	log1pl: 2,
	log2l: 1,
	logl: 1,
	remainderl: 1,
	remquol: 1,
	rintl: 1,
	sqrtl: 1,
};
const MIN_VERIFY_ASSERTIONS = 13;

const started = process.hrtime.bigint();
let checks = 0;
let skipped = 0;
const failures = [];

function ok(cond, what) {
	checks += 1;
	if (cond) {
		process.stdout.write(`ok: ${what}\n`);
	} else {
		failures.push(what);
		process.stdout.write(`FAIL: ${what}\n`);
	}
}

function eq(actual, expected, what) {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	ok(a === b, a === b ? what : `${what} (got ${a}, expected ${b})`);
}

function skip(what) {
	skipped += 1;
	process.stdout.write(`SKIP: ${what}\n`);
}

function note(text) {
	process.stdout.write(`[x87-audit-check] ${text}\n`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'x87-group-audit-'));
process.on('exit', () => {
	try {
		fs.rmSync(TMP, { recursive: true, force: true });
	} catch {
		/* best effort: a leftover temp dir must never fail the check */
	}
});

const OBJDUMP_CANDIDATES = [
	'/usr/bin/objdump',
	'/bin/objdump',
	'/usr/local/bin/objdump',
	'/opt/homebrew/bin/objdump',
];

function findObjdump() {
	for (const candidate of OBJDUMP_CANDIDATES) {
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			/* try the next one */
		}
	}
	/* Last resort: an objdump that is only reachable through PATH.  The check
	 * still passes without it (the libc legs are announced as SKIP), and the
	 * fixture legs never need it. */
	const probe = spawnSync('objdump', ['--version'], { encoding: 'utf8' });
	return !probe.error && probe.status === 0 ? 'objdump' : null;
}

/* Run the audit.  `pathEnv` is the PATH the tool sees, so the objdump it spawns
 * is the one this check found (a `PATH=/usr/bin:/bin` caller still works). */
function runTool(args, options = {}) {
	return spawnSync(process.execPath, [TOOL, ...args], {
		cwd: REPO,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});
}

function sha256(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sameBytes(left, right) {
	try {
		return fs.readFileSync(left).equals(fs.readFileSync(right));
	} catch {
		return false;
	}
}

/* ------------------------------------------------ own ELF section reader */

/* Deliberately independent of tools/x64lang/x87-group-audit.mjs: it only needs
 * the executable PROGBITS sections to re-do the raw byte scan by hand. */
function execSections(buf) {
	if (buf.length < 0x40 || buf.readUInt32LE(0) !== 0x464c457f) return [];
	const shoff = Number(buf.readBigUInt64LE(0x28));
	const shentsize = buf.readUInt16LE(0x3a);
	let shnum = buf.readUInt16LE(0x3c);
	if (shoff === 0 || shentsize < 0x40) return [];
	if (shnum === 0) shnum = Number(buf.readBigUInt64LE(shoff + 0x20));
	const out = [];
	for (let i = 0; i < shnum; i += 1) {
		const base = shoff + i * shentsize;
		if (base + 0x40 > buf.length) break;
		const type = buf.readUInt32LE(base + 0x04);
		const flags = Number(buf.readBigUInt64LE(base + 0x08));
		const addr = Number(buf.readBigUInt64LE(base + 0x10));
		const offset = Number(buf.readBigUInt64LE(base + 0x18));
		const size = Number(buf.readBigUInt64LE(base + 0x20));
		if ((flags & 0x4) !== 0 && type === 1 && size !== 0) out.push({ addr, offset, size });
	}
	return out;
}

function scanPairs(buf, sections) {
	const pairs = [];
	for (const sec of sections) {
		for (let off = sec.offset; off + 1 < sec.offset + sec.size; off += 1) {
			if (buf[off] !== 0xd9) continue;
			const next = buf[off + 1];
			if (next < 0xf0 || next > 0xff) continue;
			pairs.push({ addr: sec.addr + (off - sec.offset), opcode: `d9 ${next.toString(16)}` });
		}
	}
	return pairs;
}

/* Instruction [addr, addr+len) ranges parsed straight out of the `objdump -d`
 * listing, so "the leftover pairs are inside an instruction" is checked against
 * a text this check parsed itself. */
function instructionRanges(listingText) {
	const ranges = [];
	for (const line of listingText.split('\n')) {
		const m = /^\s+([0-9a-f]+):\t([0-9a-f ]+?)\s*\t/.exec(line);
		if (m === null) continue;
		const bytes = m[2].replace(/\s+/g, '');
		if (bytes.length < 2 || (bytes.length & 1) !== 0) continue;
		ranges.push({ addr: Number.parseInt(m[1], 16), len: bytes.length / 2 });
	}
	return ranges;
}

/* ------------------------------------- the image's own musl libc, no download */

function locateImageLibc() {
	const manifestFile = path.join(REPO, MANIFEST_REL);
	const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
	const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
	const link = entries.find((e) => e.path === LIBC_PATH);
	let target = LIBC_PATH;
	if (link !== undefined && link.kind === 'symlink' && typeof link.target === 'string') {
		target = path.posix.normalize(
			path.posix.join(path.posix.dirname(LIBC_PATH), link.target),
		);
	}
	const file = entries.find(
		(e) =>
			e.path === target &&
			e.kind === 'file' &&
			Number.isSafeInteger(e.offset) &&
			Number.isSafeInteger(e.bytes),
	);
	return { manifest, link, target, file };
}

let libcPath = null;
let usedRealLibc = false;

note(`repo: ${REPO}`);
note(`tool: ${TOOL_REL}`);
ok(fs.existsSync(TOOL), `the tool exists (${TOOL_REL})`);

{
	const image = path.join(REPO, IMAGE_REL);
	ok(fs.existsSync(image), `the committed image blob exists (${IMAGE_REL})`);
	let located = null;
	if (fs.existsSync(image)) {
		try {
			located = locateImageLibc();
		} catch (e) {
			located = null;
			note(`manifest not readable: ${e.message}`);
		}
	}
	ok(located !== null && located.link !== undefined && located.file !== undefined,
		`the committed manifest records ${LIBC_PATH} and the file it links to`);
	if (located !== null && located.file !== undefined) {
		note(`libc in the image: ${located.target} @ ${located.file.offset} ` +
			`(${located.file.bytes} B, the symlink ${located.link ? 'present' : 'missing'})`);
		const blob = fs.readFileSync(image);
		const end = located.file.offset + located.file.bytes;
		const extracted = end <= blob.length ? blob.subarray(located.file.offset, end) : null;
		ok(extracted !== null && extracted.length === LIBC_SIZE,
			`the image slice is the pinned libc size (${LIBC_SIZE} B)`);
		if (extracted !== null) {
			const digest = sha256(extracted);
			note(`sha256(libc) = ${digest}`);
			ok(digest === LIBC_SHA256,
				`the extracted libc is the pinned sha256 (${LIBC_SHA256.slice(0, 16)}…), so the ` +
					'audited bytes are the ones the plan quotes');
			if (digest === LIBC_SHA256) {
				libcPath = path.join(TMP, 'libc.musl-x86_64.so.1');
				fs.writeFileSync(libcPath, extracted);
				usedRealLibc = true;
			}
		}
	} else {
		skip('the committed image has no musl libc entry, so the real-libc legs are not run');
	}
}

/* ------------------------------------------------ the synthesized fixture */

/* A tiny ET_DYN with one executable section holding the group bytes, plus the
 * `objdump -d` listing for it.  `--listing` replays the listing, so this leg
 * needs no binutils: it is the offline mode's own test and the fallback when no
 * image is committed. */
const FIX_ADDR = 0x4000e8;
const FIX_TEXT_OFF = 0x40;
const FIX_ITEMS = [
	{ addr: FIX_ADDR, bytes: 'd9 f0', text: 'f2xm1' },
	{ addr: FIX_ADDR + 0x02, bytes: '66 d9 f3', text: 'fpatan' },
	{ addr: FIX_ADDR + 0x05, bytes: 'd9 fa', text: 'fsqrt' },
	{ addr: FIX_ADDR + 0x07, bytes: '48 b8 d9 fe 90 90 90 90 90 90', text: 'movabs $0x909090909090fed9,%rax' },
	{ addr: FIX_ADDR + 0x11, bytes: 'c3', text: 'ret' },
];

function buildFixture() {
	const shstr = Buffer.from('\0.text\0.shstrtab\0', 'latin1');
	const text = Buffer.concat(FIX_ITEMS.map((item) => Buffer.from(item.bytes.replace(/ /g, ''), 'hex')));
	const SHOFF = 0x80;
	const total = SHOFF + 3 * 64;
	const buf = Buffer.alloc(total);
	buf.write('\x7fELF', 0, 'latin1');
	buf[4] = 2; // ELFCLASS64
	buf[5] = 1; // ELFDATA2LSB
	buf[6] = 1;
	buf.writeUInt16LE(3, 0x10); // ET_DYN
	buf.writeUInt16LE(62, 0x12); // EM_X86_64
	buf.writeUInt32LE(1, 0x14);
	buf.writeBigUInt64LE(BigInt(FIX_ADDR), 0x18); // e_entry
	buf.writeBigUInt64LE(0n, 0x20); // e_phoff
	buf.writeBigUInt64LE(BigInt(SHOFF), 0x28); // e_shoff
	buf.writeUInt16LE(64, 0x34); // e_ehsize
	buf.writeUInt16LE(56, 0x36); // e_phentsize
	buf.writeUInt16LE(0, 0x38); // e_phnum
	buf.writeUInt16LE(64, 0x3a); // e_shentsize
	buf.writeUInt16LE(3, 0x3c); // e_shnum
	buf.writeUInt16LE(2, 0x3e); // e_shstrndx
	text.copy(buf, FIX_TEXT_OFF);
	shstr.copy(buf, 0x60);
	const writeShdr = (index, nameOff, type, flags, addr, offset, size) => {
		const base = SHOFF + index * 64;
		buf.writeUInt32LE(nameOff, base);
		buf.writeUInt32LE(type, base + 4);
		buf.writeBigUInt64LE(BigInt(flags), base + 8);
		buf.writeBigUInt64LE(BigInt(addr), base + 0x10);
		buf.writeBigUInt64LE(BigInt(offset), base + 0x18);
		buf.writeBigUInt64LE(BigInt(size), base + 0x20);
		buf.writeBigUInt64LE(16n, base + 0x30);
	};
	writeShdr(1, 1, 1, 6, FIX_ADDR, FIX_TEXT_OFF, text.length); // .text, SHF_ALLOC|EXEC
	writeShdr(2, 7, 3, 0, 0, 0x60, shstr.length); // .shstrtab
	const listing = [
		'fixture.so:     file format elf64-x86-64',
		'',
		'Disassembly of section .text:',
		'',
		...FIX_ITEMS.map(
			(item) =>
				`  ${item.addr.toString(16)}:\t${item.bytes.padEnd(23)} \t${item.text}`,
		),
		'',
	].join('\n');
	return { buf, listing };
}

{
	const fixture = buildFixture();
	const elfPath = path.join(TMP, 'fixture.so');
	const listingPath = path.join(TMP, 'fixture.dis.txt');
	fs.writeFileSync(elfPath, fixture.buf);
	fs.writeFileSync(listingPath, fixture.listing);
	note(`fixture: ${elfPath} (${fixture.buf.length} B, section .text at ${FIX_TEXT_OFF})`);

	const jsonPath = path.join(TMP, 'fixture.json');
	const run = runTool([elfPath, '--listing', listingPath, '--json', jsonPath, '--quiet']);
	ok(run.status === 0,
		`--listing replays a saved disassembly with no objdump at all (status ${run.status})`);
	let model = null;
	try {
		model = readJson(jsonPath);
	} catch {
		model = null;
	}
	ok(model !== null, 'the fixture report is parseable JSON');
	if (model !== null) {
		eq(model.instructions.map((s) => [s.hex, s.mnemonic, s.prefix_len]),
			[
				['0x4000e8', 'f2xm1', 0],
				['0x4000ea', 'fpatan', 1],
				['0x4000ed', 'fsqrt', 0],
			],
			'the fixture finds the 3 group instructions (prefix_len 1 for the 0x66 form)');
		eq([model.totals.sites, model.totals.bodies, model.totals.mnemonics_present,
			model.totals.exact_sites, model.totals.transcendental_sites],
		[3, 3, 3, 1, 2],
		'the fixture totals: 3 sites / 3 bodies / 3 present, 1 exact + 2 transcendental');
		eq(model.raw_scan.inside_another_instruction + model.raw_scan.data_or_padding,
			model.raw_scan.not_instruction_starts.length,
			'the fixture raw scan accounts for every non-start byte pair one by one');
		eq([model.raw_scan.group_byte_pairs, model.raw_scan.instruction_starts,
			model.raw_scan.inside_another_instruction, model.raw_scan.data_or_padding],
		[4, 3, 2, 0],
		'the fixture raw scan: 4 byte pairs, 3 instruction starts, 2 bytes inside ' +
			'instructions (the 0x66 opcode byte and the d9 fe buried in the movabs immediate), ' +
			'0 data/padding');
	}

	const verify = runTool([elfPath, '--listing', listingPath, '--verify', '--quiet']);
	const verifyLine = /verify ok: (\d+) assertions/.exec(verify.stdout || '');
	ok(verify.status === 0, `the fixture --verify exits 0 (status ${verify.status})`);
	ok(verifyLine !== null && Number(verifyLine[1]) >= MIN_VERIFY_ASSERTIONS,
		`the fixture --verify passes its ${MIN_VERIFY_ASSERTIONS} self-checks (` +
			`${verifyLine === null ? 'no count' : verifyLine[1]} assertions)`);
}

/* ------------------------------------------------------ the real libc legs */

const objdump = findObjdump();
if (libcPath === null) {
	skip('no committed libc to audit, so the 24-site legs above are not run');
} else if (objdump === null) {
	note('objdump is not installed; the libc legs run only where a host disassembler exists');
	skip('objdump: genuinely missing on this machine, so the real-libc legs are not run');
} else {
	note(`objdump: ${objdump}`);
	const pathEnv = objdump.startsWith('/')
		? `${path.dirname(objdump)}:/usr/bin:/bin`
		: process.env.PATH;

	/* One explicit `objdump -d` here: the independent scan below needs real
	 * instruction boundaries, and this is also the listing the offline replay
	 * leg feeds back in. */
	const listing = spawnSync(objdump, ['-d', libcPath], {
		encoding: 'utf8',
		maxBuffer: 1 << 30,
		env: { ...process.env, LC_ALL: 'C' },
	});
	const listingText = listing.status === 0 ? listing.stdout || '' : '';
	ok(listing.status === 0 && listingText.length > 0,
		`objdump -d produced a listing (${(listingText.length / 1e6).toFixed(1)} MB)`);

	/* Two default-mode runs (objdump spawned by the tool) for determinism. */
	const outA = { json: path.join(TMP, 'libc-a.json'), md: path.join(TMP, 'libc-a.md') };
	const outB = { json: path.join(TMP, 'libc-b.json'), md: path.join(TMP, 'libc-b.md') };
	const runMode = (out) =>
		runTool([libcPath, '--json', out.json, '--md', out.md, '--quiet'], {
			env: { ...process.env, PATH: pathEnv, LC_ALL: 'C' },
		});
	const a = runMode(outA);
	const b = runMode(outB);
	ok(a.status === 0 && b.status === 0,
		`the audit of the image's musl libc exits 0 twice (status ${a.status}/${b.status})`);
	let model = null;
	try {
		model = readJson(outA.json);
	} catch {
		model = null;
	}
	ok(model !== null, 'the libc report is parseable JSON');

	if (model !== null) {
		/* -- the pinned §8.4 facts -- */
		eq(model.input.sha256, LIBC_SHA256, 'the audited input is the pinned libc (sha256 in the JSON)');
		eq([model.totals.sites, model.totals.bodies, model.totals.mnemonics_present],
			[24, 17, 9],
			'§8.4: 24 sites in 17 bodies, 9 mnemonics present');
		eq(model.totals.mnemonics_absent, ABSENT,
			'§8.4: the 7 never-used members are fptan/fxtract/fdecstp/fincstp/fsincos/fsin/fcos');
		eq([model.totals.exact_sites, model.totals.transcendental_sites], [11, 13],
			'§8.4: 11 sites are exactly computable and 13 are the transcendentals');
		const counts = Object.create(null);
		for (const m of model.mnemonics) if (m.sites !== 0) counts[m.mnemonic] = m.sites;
		eq(counts, PRESENT,
			'§8.4 per mnemonic: f2xm1 4, fyl2x 4, fpatan 4, fyl2xp1 1, fsqrt 3, frndint 3, ' +
				'fscale 2, fprem1 2, fprem 1');
		const bodies = Object.create(null);
		for (const body of model.bodies) bodies[body.name] = body.count;
		eq(bodies, BODY_SITES,
			'§8.4 per body: the 17 long-double bodies carry the 24 sites ' +
				'(exp2l 4, acosl/asinl/expl/log1pl 2 each, the rest 1)');
		ok(model.bodies.reduce((n, body) => n + body.count, 0) === model.totals.sites,
			'the body rows still sum to the site count');
		ok(model.instructions.every((s) => s.text_agrees && s.bytes_match_file),
			'every site is still named by objdump the way the table says and re-reads from the file');

		/* -- the raw-byte cross-check, re-done here from the section headers -- */
		const buf = fs.readFileSync(libcPath);
		const sections = execSections(buf);
		const pairs = scanPairs(buf, sections);
		const ranges = instructionRanges(listingText);
		const siteAddrs = new Set(model.instructions.map((s) => Number(s.addr)));
		const notStarts = pairs.filter((p) => !siteAddrs.has(p.addr));
		const inside = notStarts.filter((p) =>
			ranges.some((r) => r.addr <= p.addr && p.addr < r.addr + r.len));
		eq([pairs.length, siteAddrs.size, notStarts.length, inside.length],
			[84, 24, 60, 60],
			'independent scan: 84 d9 f0..ff byte pairs, 24 of them instruction starts, ' +
				'60 bytes inside an instruction, 0 data/padding');
		ok(model.raw_scan.group_byte_pairs === pairs.length &&
			model.raw_scan.instruction_starts === siteAddrs.size &&
			model.raw_scan.inside_another_instruction === inside.length &&
			model.raw_scan.data_or_padding === notStarts.length - inside.length,
			'the tool\'s raw_scan agrees with the scan done here from the section headers');
		ok(model.raw_scan.not_instruction_starts
			.every((n) => !siteAddrs.has(Number.parseInt(n.addr, 16))),
			'no instruction start is listed as a non-start byte pair');

		let badRead = 0;
		let badOffset = 0;
		for (const site of model.instructions) {
			const bytes = Buffer.from(site.bytes.replace(/ /g, ''), 'hex');
			const at = site.file_offset;
			if (at < 0 || at + bytes.length > buf.length || !buf.subarray(at, at + bytes.length).equals(bytes)) {
				badRead += 1;
				continue;
			}
			const sec = sections.find((s) => Number(site.addr) >= s.addr && Number(site.addr) < s.addr + s.size);
			if (sec === undefined || sec.offset + (Number(site.addr) - sec.addr) !== at) badOffset += 1;
		}
		ok(badRead === 0, 'all 24 sites re-read from the file at their own file_offset, byte for byte');
		ok(badOffset === 0,
			'every file_offset is its section\'s offset + (addr - addr), so no address is trusted from objdump');

		/* -- self-checks and reproducibility -- */
		const verify = runTool([libcPath, '--verify', '--quiet'], {
			env: { ...process.env, PATH: pathEnv, LC_ALL: 'C' },
		});
		const verifyLine = /verify ok: (\d+) assertions/.exec(verify.stdout || '');
		ok(verify.status === 0, `--verify on the libc exits 0 (status ${verify.status})`);
		ok(verifyLine !== null && Number(verifyLine[1]) >= MIN_VERIFY_ASSERTIONS,
			`--verify passes its ${MIN_VERIFY_ASSERTIONS} self-checks (` +
				`${verifyLine === null ? 'no count' : verifyLine[1]} assertions)`);

		ok(sameBytes(outA.json, outB.json),
			'"same input twice, same bytes": two runs write byte-identical JSON');
		ok(sameBytes(outA.md, outB.md),
			'"same input twice, same bytes": two runs write byte-identical Markdown');

		/* The offline mode must not be a different measurement: replay the very
		 * listing produced above and compare the JSON with the spawned run. */
		if (listingText.length > 0) {
			const listingPath = path.join(TMP, 'libc.dis.txt');
			fs.writeFileSync(listingPath, listingText);
			const outC = { json: path.join(TMP, 'libc-c.json'), md: path.join(TMP, 'libc-c.md') };
			const c = runTool([libcPath, '--listing', listingPath, '--json', outC.json,
				'--md', outC.md, '--quiet']);
			ok(c.status === 0, `the --listing replay of the same libc exits 0 (status ${c.status})`);
			ok(sameBytes(outA.json, outC.json),
				'--listing is byte-identical with the objdump-spawned run, so the offline mode ' +
					'measures the same thing');
		}
	}
}

/* ---------------------------------------------------------------- summary */

const seconds = Number(process.hrtime.bigint() - started) / 1e9;
process.stdout.write(`checks: ${checks} assertions in ${seconds.toFixed(2)}s\n`);
if (skipped) process.stdout.write(`skipped: ${skipped} leg(s) announced as SKIP above\n`);
if (failures.length) {
	process.stdout.write(`x87-group-audit: FAIL (${failures.length}/${checks} assertions failed)\n`);
	process.exit(1);
}
process.stdout.write(`x87-group-audit: ok (${checks} assertions, ${seconds.toFixed(2)} s)\n`);
process.exit(0);
