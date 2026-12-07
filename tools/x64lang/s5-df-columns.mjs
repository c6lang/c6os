#!/usr/bin/env node
/**
 * s5-df-columns.mjs — §5.3.2 of docs/x64lang-s5-tcb-argv-plan.md as a runnable
 * gate: `busybox df -h` against the same image under Docker, compared over the
 * bytes that are *comparable*, with the environment-dependent columns excluded
 * by name and by reason (the same shape as §5.3.1's `uname -a`).
 *
 *   node tools/x64lang/s5-df-columns.mjs --guest <wasm> --firmware <c6img> [--image alpine:3.22]
 *   node tools/x64lang/s5-df-columns.mjs --self-test
 *
 * WHY THIS IS NOT A `--argv` ROW OF s5-four-commands.mjs
 *   That gate's explicit rows are `compare: 'bytes'` on purpose: a command name
 *   that happens to look like `uname -a` must not inherit §5.3.1, so an
 *   exclusion is tied to the plan's own row and to the field list in this
 *   document, never to a string.  `df -h` has no such row (§5.2's four are
 *   `ls /`, `cat /etc/os-release`, `uname -a`, `busybox --list`), so its
 *   §5.3.2 rule lives here — and this gate *drives* s5-four-commands.mjs rather
 *   than re-implementing it: the two cases below are run by that tool (one
 *   boot per case, one docker run per case), and only the verdict over the
 *   captured bytes is added.  There is no second boot and no second docker
 *   invocation in this file.
 *
 * WHAT `df` READS (measured in the guest, not assumed)
 *   busybox 1.37's `df` with no arguments opens `/proc/mounts` and walks it
 *   with getmntent(3); each row it keeps is then priced with one statfs(2).
 *   It skips an entry whose type is `rootfs` (the initramfs dummy fs, exactly
 *   as util-linux's df does).  The guest's /proc/mounts is the runtime's
 *   synthesized procfs (web/x64-alpine/web/procfs.mjs, `mountsText()`), which
 *   answers one honest line:
 *
 *     rootfs / rootfs rw,relatime 0 0
 *
 *   so df skips it, calls statfs(2) zero times, and prints the 67-byte header
 *   and nothing else.  The adapter's profile for that boot is
 *   `{writev:1, write:2, open:1, fstat:3, read:2, close:1, exit_group:1}` —
 *   one open, two reads (the whole 32-byte file then EOF), no getdents64, no
 *   statfs.  Adding any non-`rootfs` line through the same hook (a host
 *   directory mount does exactly that) makes it call statfs(2) once and print
 *   a real row, so the statfs path and the -h formatting are both live; only
 *   the mount-table entry is filtered.
 *
 * THE HONEST CALL (§5.3.2 = the plan's §5.3 item 5, written down)
 *   A byte-identical table is not achievable without inventing data, so it is
 *   not attempted.  The native leg is `docker run --rm … alpine:3.22
 *   /bin/busybox df -h`: its 65 rows are the *container's* mount namespace and
 *   each row's Size/Used/Available/Use% is that mount's statfs(2) — the
 *   docker host's overlay (110.0G / 88.6G here), the host's tmpfs, the docker
 *   daemon's three bind mounts, and the host's own leaked systemd/udev rows
 *   (the count changes with the host).  The guest's `/` is the firmware's
 *   ImageFs (12.3 MB) and its table has one `rootfs /` entry.  Excluded, by
 *   name and with the reason in DF_EXCLUSION below: the Filesystem/Size/Used/
 *   Available/Use% *values* and the row set.  Still compared byte-for-byte:
 *   the 67-byte header — the bytes that encode the applet's `-h` decision, so
 *   a busybox built without `-h` (usage text) or a lost writev (0 bytes) still
 *   FAILS — plus the exit code and one provenance rule for the wasm rows:
 *   every row the guest prints must be backed by the guest's *own*
 *   `/proc/mounts` (mount point present, device equal).  That rule is what
 *   makes the exclusion non-vacuous: a row is never waived just because it
 *   appears in the body; `--self-test` pins it with a row that must fail.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const S5_TOOL = path.join(HERE, 's5-four-commands.mjs');
export const TOOL = 's5-df-columns';
export const SECTION = '§5.3.2';

/* The plan's §5.3 item for uname is called §5.3.1 in code; this is its
 * sibling.  `case` is the label both rows are run under (`--label`, so the
 * JSON carries a name that does not depend on argv-1/argv-2 ordering). */
export const DF_CASE = 'df -h';
export const MOUNTS_CASE = 'cat /proc/mounts';
export const DF_ARGV = ['busybox', 'df', '-h'];
export const MOUNTS_ARGV = ['busybox', 'cat', '/proc/mounts'];

/* busybox's df column set for `-h` (the widths are busybox's business and are
 * not pinned; the label *set* is the format decision this gate certifies). */
export const DF_HEADER_LABELS = ['Filesystem', 'Size', 'Used', 'Available', 'Use% Mounted on'];

/* One record, one reason, printed on every run and written to the JSON —
 * the same contract `EXCLUSIONS` in s5-four-commands.mjs keeps for §5.3.1. */
export const DF_EXCLUSION = {
	case: DF_CASE,
	section: SECTION,
	compared: ['header', 'exit-code', 'guest-row-provenance'],
	excluded: ['Filesystem', 'Size', 'Used', 'Available', 'Use%', 'row-set'],
	reason: 'df\'s Size/Used/Available/Use% are statfs(2) capacity of the filesystem each row ' +
		'names, and its rows are the mount table of the process\'s own mount namespace: the native ' +
		'leg runs in a docker container whose / is an overlay on the host\'s disk, whose /dev and ' +
		'/dev/shm are the host\'s tmpfs, and whose /proc/mounts also carries the docker daemon\'s ' +
		'bind mounts and the host\'s own mounts (65 rows on this host, a different count on ' +
		'another). The guest\'s / is the firmware\'s ImageFs and its table is one honest ' +
		'`rootfs / rootfs` entry, which busybox df skips by design. Matching those values would ' +
		'mean inventing sizes the guest cannot know, so the value columns and the row set are ' +
		'excluded by name (§5.3.2); the header — the bytes that encode the -h decision — is still ' +
		'compared byte-for-byte, and every guest row must be backed by the guest\'s own ' +
		'/proc/mounts.',
};

/* ------------------------------------------------------------------------ *
 * Parsing.  Pure, no I/O: --self-test and the node test drive these directly.
 * ------------------------------------------------------------------------ */
const ROW_RE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/;
const HUMAN_RE = /^\d+(?:\.\d+)?[BKMGTPEZY]?$/;   /* df -h: 110.0G, 64.0M, 0, 1.0K */
const PCT_RE = /^\d+%$/;

function splitLines(text) {
	const t = String(text);
	const lines = t.split('\n');
	const terminated = t.endsWith('\n');
	if (terminated) lines.pop();
	return { lines, terminated };
}

/* The label set in order, with `\s+` between labels: the column *widths* are
 * busybox's business (they follow the widest value, which is exactly what this
 * gate excludes), the labels are the format decision.  "Used Available" is
 * separated by one space in the real header, which is why this is a regex and
 * not a split on the runs of spaces. */
export const DF_HEADER_RE = /^Filesystem\s+Size\s+Used\s+Available\s+Use%\s+Mounted on$/;

export function headerLabels(header) {
	const h = String(header).trimEnd();
	/* The exact df -h header: report the canonical labels.  Anything else is
	 * diagnosed with a plain whitespace split (`df -P`'s
	 * "1024-blocks/Capacity", usage text, a truncated write). */
	if (DF_HEADER_RE.test(h)) return DF_HEADER_LABELS.slice();
	return h.split(/\s+/).filter(Boolean);
}

export function parseDfRow(line) {
	const m = ROW_RE.exec(String(line));
	if (!m) {
		return { ok: false, why: 'not six space-separated df columns', line: String(line) };
	}
	const row = {
		ok: true, line: String(line),
		filesystem: m[1], size: m[2], used: m[3], available: m[4], usePct: m[5], mountedOn: m[6],
	};
	if (!HUMAN_RE.test(row.size)) return { ...row, ok: false, why: `Size ${JSON.stringify(row.size)} is not a -h quantity` };
	if (!HUMAN_RE.test(row.used)) return { ...row, ok: false, why: `Used ${JSON.stringify(row.used)} is not a -h quantity` };
	if (!HUMAN_RE.test(row.available)) return { ...row, ok: false, why: `Available ${JSON.stringify(row.available)} is not a -h quantity` };
	if (!PCT_RE.test(row.usePct)) return { ...row, ok: false, why: `Use% ${JSON.stringify(row.usePct)} is not a percentage` };
	if (!row.mountedOn.startsWith('/')) return { ...row, ok: false, why: `Mounted on ${JSON.stringify(row.mountedOn)} is not an absolute path` };
	return row;
}

export function parseDfTable(text) {
	const { lines, terminated } = splitLines(text);
	const header = lines.length ? lines[0] : '';
	const rows = lines.slice(1).map(parseDfRow);
	return {
		text: String(text),
		bytes: Buffer.byteLength(String(text)),
		header,
		labels: headerLabels(header),
		terminated,
		rows,
		rowCount: rows.length,
	};
}

/** /proc/mounts as the guest answered it: one `device mountpoint type opts …`
 * line per mount.  The gate only needs the first three fields. */
export function parseMounts(text) {
	const { lines } = splitLines(text);
	const entries = [];
	for (const line of lines) {
		const fields = String(line).trim().split(/\s+/).filter(Boolean);
		if (fields.length < 3) continue;
		entries.push({ device: fields[0], mountPoint: fields[1], type: fields[2], options: fields[3] || '', line: String(line) });
	}
	return entries;
}

/* ------------------------------------------------------------------------ *
 * The comparison.  `checks` are the §5.1-shaped evidence; `excluded` records
 * what was deliberately not compared, with the reason, so a PASS can never be
 * read as "the tables matched".
 * ------------------------------------------------------------------------ */
export function compareDfTable({ nativeText, wasmText, guestMountsText, nativeRc = 0, wasmRc = 0 }) {
	const native = parseDfTable(nativeText);
	const wasm = parseDfTable(wasmText);
	const mounts = parseMounts(guestMountsText);
	const checks = [];

	const exitOk = nativeRc === wasmRc;
	checks.push({
		rule: 'exit-code',
		ok: exitOk,
		detail: exitOk ? `both exit ${nativeRc}` : `native exit ${nativeRc} vs wasm exit ${wasmRc}`,
	});

	/* 1. the header record, byte-for-byte (the line *and* its newline: the
	 * native leg writes 67 B for it, so the count is the one §5.1's full-stream
	 * comparison sees).  This is §5.1's rule applied to the only bytes in the
	 * stream that encode the applet's own decision (-h chose the human-readable
	 * table), and it is what a busybox built without -h, or a guest whose stdio
	 * write never landed (0 B), fails. */
	const nativeHeader = native.header + '\n';
	const wasmHeader = wasm.header + '\n';
	const headerOk = native.header === wasm.header && native.header.length > 0;
	checks.push({
		rule: 'header',
		ok: headerOk,
		detail: headerOk
			? `${Buffer.byteLength(nativeHeader)} B identical (line + newline): ${JSON.stringify(native.header)}`
			: `native ${JSON.stringify(native.header)} vs wasm ${JSON.stringify(wasm.header)}`,
	});

	/* 2. and that header is df's table header, not usage text or a -P/-T one. */
	const labelsOk = JSON.stringify(wasm.labels) === JSON.stringify(DF_HEADER_LABELS) &&
		JSON.stringify(native.labels) === JSON.stringify(DF_HEADER_LABELS);
	checks.push({
		rule: 'header-labels',
		ok: labelsOk,
		detail: labelsOk
			? `${DF_HEADER_LABELS.join(' | ')} on both legs`
			: `native ${JSON.stringify(native.labels)} vs wasm ${JSON.stringify(wasm.labels)} ` +
				`(want ${JSON.stringify(DF_HEADER_LABELS)})`,
	});

	/* 3. the native reference really is a table: at least one well-formed row
	 * and one row for `/`.  A native df that printed nothing would make the
	 * comparison vacuous, which is a FAIL, not a PASS. */
	const nativeBad = native.rows.filter((r) => !r.ok);
	const nativeRoot = native.rows.some((r) => r.ok && r.mountedOn === '/');
	const nativeOk = native.rows.length > 0 && nativeBad.length === 0 && nativeRoot && native.terminated;
	checks.push({
		rule: 'native-shape',
		ok: nativeOk,
		detail: nativeOk
			? `${native.rows.length} row(s), every one six -h columns, one for /`
			: `${native.rows.length} row(s), ${nativeBad.length} malformed` +
				`${nativeRoot ? '' : ', none for /'}${native.terminated ? '' : ', not newline-terminated'}` +
				(nativeBad.length ? `: ${nativeBad[0].why} ${JSON.stringify(nativeBad[0].line)}` : ''),
	});

	/* 4. every wasm row is a row this guest can account for: well-formed, and
	 * a mount point (and device) the guest's own /proc/mounts declares.  A row
	 * is never waived for merely being in the table — this is the check the
	 * negative self-test case exercises. */
	const wasmBad = wasm.rows.filter((r) => !r.ok);
	const unbacked = [];
	for (const row of wasm.rows) {
		if (!row.ok) continue;
		const entry = mounts.find((m) => m.mountPoint === row.mountedOn);
		if (!entry) {
			unbacked.push(`${JSON.stringify(row.mountedOn)} is not in the guest's /proc/mounts`);
			continue;
		}
		if (entry.device !== row.filesystem) {
			unbacked.push(`${JSON.stringify(row.mountedOn)}: Filesystem ${JSON.stringify(row.filesystem)} ` +
				`but /proc/mounts declares ${JSON.stringify(entry.device)}`);
		}
	}
	const wasmOk = wasmBad.length === 0 && unbacked.length === 0 && wasm.terminated;
	checks.push({
		rule: 'guest-row-provenance',
		ok: wasmOk,
		detail: wasmOk
			? (wasm.rows.length === 0
				? `0 row(s) — nothing was printed that needs a mount to back it; the guest's ` +
					`/proc/mounts declares ${mounts.length} mount(s): ` +
					(mounts.map((m) => `${m.device} ${m.mountPoint} ${m.type}`).join('; ') || 'none')
				: `${wasm.rows.length} row(s), every one backed by the guest's /proc/mounts`)
			: [wasmBad.length ? `${wasmBad.length} malformed: ${wasmBad[0].why} ${JSON.stringify(wasmBad[0].line)}` : '',
				...unbacked].filter(Boolean).join('; ') +
				(wasm.terminated ? '' : '; the wasm table is not newline-terminated'),
	});

	const ok = checks.every((c) => c.ok);
	const rawBytesOk = native.bytes === wasm.bytes && Buffer.compare(Buffer.from(native.text, 'utf8'), Buffer.from(wasm.text, 'utf8')) === 0;
	return {
		ok,
		checks,
		rawBytesOk,
		viaExclusion: ok && !rawBytesOk,
		native: { bytes: native.bytes, rows: native.rows.length, exitCode: nativeRc, header: native.header },
		wasm: { bytes: wasm.bytes, rows: wasm.rows.length, exitCode: wasmRc, header: wasm.header },
		guestMounts: mounts,
		excluded: { case: DF_EXCLUSION.case, section: DF_EXCLUSION.section, columns: DF_EXCLUSION.excluded.slice(), reason: DF_EXCLUSION.reason },
		note: ok
			? (rawBytesOk
				? 'PASS: the merged bytes are identical — no exclusion was needed'
				: 'PASS via §5.3.2: the header is identical and every difference is in the excluded columns')
			: null,
	};
}

/* ------------------------------------------------------------------------ *
 * --self-test: the comparison logic, with no guest and no docker.  Twelve
 * synthetic pairs, each constructed to differ in exactly one rule, plus the
 * structural assertions over the exclusion record.
 * ------------------------------------------------------------------------ */
export const NATIVE_HEADER = 'Filesystem                Size      Used Available Use% Mounted on';
export const NATIVE_TABLE = NATIVE_HEADER + '\n' +
	'overlay                 110.0G     88.6G     15.7G  85% /\n' +
	'tmpfs                    64.0M         0     64.0M   0% /dev\n' +
	'shm                      64.0M         0     64.0M   0% /dev/shm\n' +
	'/dev/nvme0n1p3          110.0G     88.6G     15.7G  85% /etc/hosts\n';
export const GUEST_MOUNTS_TODAY = 'rootfs / rootfs rw,relatime 0 0\n';
/* The shape a guest whose root is declared as its own type would answer (the
 * probe that proved the rootfs skip used exactly this line). */
export const GUEST_MOUNTS_IMAGE = '/dev/c6os / imagefs rw,relatime 0 0\n';
/* The shape that can back a full native-looking table (only used by the
 * "identical bytes" pair, where no exclusion is invoked). */
export const GUEST_MOUNTS_ALL = 'overlay / overlay rw,relatime 0 0\n' +
	'tmpfs /dev tmpfs rw,relatime 0 0\n' +
	'shm /dev/shm shm rw,relatime 0 0\n' +
	'/dev/nvme0n1p3 /etc/hosts ext4 rw,relatime 0 0\n';
export const GUEST_HEADER_ONLY = NATIVE_HEADER + '\n';
export const GUEST_HONEST_ROW = GUEST_HEADER_ONLY +
	'/dev/c6os                12.3M      6.2M      6.2M  50% /\n';

export function selfTest(log = console.log) {
	let n = 0;
	let bad = 0;
	const say = (ok, label, detail) => {
		n += 1;
		if (!ok) bad += 1;
		log((ok ? 'ok    ' : 'FAIL  ') + label + (ok || !detail ? '' : `  (${detail})`));
	};

	/* The pair shape both real legs have today: native 4 rows, guest header
	 * only, the guest's one `rootfs /` entry skipped by df. */
	const base = { nativeText: NATIVE_TABLE, wasmText: GUEST_HEADER_ONLY, guestMountsText: GUEST_MOUNTS_TODAY, nativeRc: 0, wasmRc: 0 };

	const pairs = [
		{
			label: 'today: native table vs the guest\'s 67 B header -> PASS via §5.3.2',
			want: 'PASS-via', input: base,
		},
		{
			label: 'a real guest row backed by its /proc/mounts -> PASS via §5.3.2',
			want: 'PASS-via',
			input: { ...base, wasmText: GUEST_HONEST_ROW, guestMountsText: GUEST_MOUNTS_IMAGE },
		},
		{
			label: 'identical bytes -> plain PASS (no exclusion invoked)',
			want: 'PASS',
			input: { nativeText: NATIVE_TABLE, wasmText: NATIVE_TABLE, guestMountsText: GUEST_MOUNTS_ALL },
		},
		{
			label: 'usage text instead of the -h table -> FAIL (header)',
			want: 'FAIL', rule: 'header',
			input: { ...base, wasmText: 'df: unrecognized option: h\nUsage: df [-PkmhT] [FILE]...\n' },
		},
		{
			label: '0 bytes (a lost write) -> FAIL (header)',
			want: 'FAIL', rule: 'header',
			input: { ...base, wasmText: '' },
		},
		{
			label: 'header one byte off ("Mounted  on") -> FAIL (header)',
			want: 'FAIL', rule: 'header',
			input: { ...base, wasmText: NATIVE_HEADER.replace('Mounted on', 'Mounted  on') + '\n' },
		},
		{
			label: 'a guest row for /data that /proc/mounts never declared -> FAIL, NOT waived',
			want: 'FAIL', rule: 'guest-row-provenance',
			input: {
				...base,
				wasmText: GUEST_HEADER_ONLY + 'hostdir                  16.0G      1.0G     15.0G   6% /data\n',
				guestMountsText: GUEST_MOUNTS_TODAY,
			},
		},
		{
			label: 'a backed row whose Filesystem is not its declared device -> FAIL, NOT waived',
			want: 'FAIL', rule: 'guest-row-provenance',
			input: {
				...base,
				wasmText: GUEST_HEADER_ONLY + 'tmpfs                    12.3M      6.2M      6.2M  50% /\n',
				guestMountsText: GUEST_MOUNTS_IMAGE,
			},
		},
		{
			label: 'a five-column guest row (Use% missing) -> FAIL (guest-row-provenance)',
			want: 'FAIL', rule: 'guest-row-provenance',
			input: { ...base, wasmText: GUEST_HEADER_ONLY + 'rootfs 12.3M 6.2M 6.2M /\n' },
		},
		{
			label: 'a guest -P header (1024-blocks/Capacity) -> FAIL (header-labels)',
			want: 'FAIL', rule: 'header-labels',
			input: {
				...base,
				wasmText: 'Filesystem           1024-blocks    Used Available Capacity Mounted on\n',
				nativeText: 'Filesystem           1024-blocks    Used Available Capacity Mounted on\ntmpfs 65536 0 65536 0% /dev\n',
			},
		},
		{
			label: 'a native leg with no rows -> FAIL (native-shape)',
			want: 'FAIL', rule: 'native-shape',
			input: { ...base, nativeText: NATIVE_HEADER + '\n' },
		},
		{
			label: 'exit codes differ -> FAIL (exit-code)',
			want: 'FAIL', rule: 'exit-code',
			input: { ...base, wasmRc: 1 },
		},
	];

	for (const p of pairs) {
		const v = compareDfTable(p.input);
		let ok;
		if (p.want === 'PASS') ok = v.ok && !v.viaExclusion;
		else if (p.want === 'PASS-via') ok = v.ok && v.viaExclusion && /§5\.3\.2/.test(v.note || '');
		else ok = !v.ok && (v.checks.find((c) => c.rule === p.rule) || {}).ok === false;
		say(ok, p.label, `${v.ok ? 'PASS' : 'FAIL'} ${JSON.stringify(v.checks.filter((c) => !c.ok).map((c) => c.rule))}`);
	}

	/* Structural: the exclusion is named, carries a reason, and never claims the
	 * tables matched. */
	say(DF_EXCLUSION.case === 'df -h', 'the exclusion names the case `df -h`', DF_EXCLUSION.case);
	say(DF_EXCLUSION.section === '§5.3.2', 'the exclusion names §5.3.2', DF_EXCLUSION.section);
	say(JSON.stringify(DF_EXCLUSION.excluded) === JSON.stringify(['Filesystem', 'Size', 'Used', 'Available', 'Use%', 'row-set']),
		'the excluded columns are the five value columns + the row set', JSON.stringify(DF_EXCLUSION.excluded));
	say(DF_EXCLUSION.reason.length > 200 && /statfs\(2\)/.test(DF_EXCLUSION.reason) && /inventing sizes/.test(DF_EXCLUSION.reason),
		'the reason names statfs(2), the row set, and why matching would invent data', `${DF_EXCLUSION.reason.length} B`);
	say(JSON.stringify(DF_EXCLUSION.compared) === JSON.stringify(['header', 'exit-code', 'guest-row-provenance']),
		'the compared fields are the header, the exit code and row provenance', JSON.stringify(DF_EXCLUSION.compared));
	const today = compareDfTable(base);
	say(today.rawBytesOk === false && today.viaExclusion === true,
		'the real shape is PASS *via the exclusion*, never a bare PASS',
		`rawBytesOk=${today.rawBytesOk} via=${today.viaExclusion}`);
	say(/PASS via §5\.3\.2/.test(today.note || '') && !/^PASS:/.test(today.note || ''),
		'the verdict line says "PASS via §5.3.2"', JSON.stringify(today.note));

	const total = n;
	const msg = `self-test: ${total - bad}/${total} checks behaved as specified`;
	log('');
	if (bad) {
		log(`FAIL: ${msg}`);
		return { ok: false, checks: total, failed: bad };
	}
	log(msg);
	return { ok: true, checks: total, failed: 0 };
}

/* ------------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------------ */
const USAGE = `usage:
  node tools/x64lang/s5-df-columns.mjs --guest <wasm> [--firmware <c6img>] [--image <ref>]
                                        [--json <file>] [--timeout-ms N] [--verbose]
  node tools/x64lang/s5-df-columns.mjs --self-test

  Runs s5-four-commands.mjs with two explicit rows (df -h, cat /proc/mounts)
  and applies §5.3.2 to the bytes it captured.  Exit 0 = PASS (possibly via
  the exclusion), 1 = FAIL/BLOCKED, 2 = usage/environment error.`;

function parseArgs(argv) {
	const opts = { selfTest: false, guest: null, firmware: null, image: null, json: null, timeoutMs: 60000, verbose: false, help: false };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		const need = () => {
			if (i + 1 >= argv.length) { process.stderr.write(`${a} needs a value\n${USAGE}\n`); process.exit(2); }
			i += 1;
			return argv[i];
		};
		switch (a) {
			case '--self-test': opts.selfTest = true; break;
			case '--guest': opts.guest = path.resolve(need()); break;
			case '--firmware': opts.firmware = path.resolve(need()); break;
			case '--image': opts.image = need(); break;
			case '--json': opts.json = path.resolve(need()); break;
			case '--verbose': opts.verbose = true; break;
			case '--timeout-ms': {
				const n = Number(need());
				if (!Number.isFinite(n) || n <= 0) { process.stderr.write(`--timeout-ms needs a positive number\n${USAGE}\n`); process.exit(2); }
				opts.timeoutMs = Math.floor(n);
				break;
			}
			case '-h': case '--help': opts.help = true; break;
			default:
				process.stderr.write(`unknown argument ${a}\n${USAGE}\n`);
				process.exit(2);
		}
	}
	return opts;
}

function runS5(opts, jsonPath) {
	const args = [S5_TOOL,
		'--argv', DF_ARGV.join(','), '--label', DF_CASE,
		'--argv', MOUNTS_ARGV.join(','), '--label', MOUNTS_CASE,
		'--json', jsonPath, '--timeout-ms', String(opts.timeoutMs)];
	if (opts.guest) args.push('--guest', opts.guest);
	if (opts.firmware) args.push('--firmware', opts.firmware);
	if (opts.image) args.push('--image', opts.image);
	if (opts.verbose) args.push('--verbose');
	const r = spawnSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'inherit', 'inherit'], timeout: opts.timeoutMs + 120000 });
	if (r.error) throw new Error(`cannot run ${S5_TOOL}: ${r.error.message}`);
	return r.status === null ? 2 : r.status;   /* timeout/kill -> environment */
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) { process.stdout.write(USAGE + '\n'); return 0; }
	if (opts.selfTest) {
		const t = selfTest();
		return t.ok ? 0 : 1;
	}
	if (!opts.guest) {
		process.stderr.write(`${TOOL}: --guest <wasm> is required (or --self-test)\n${USAGE}\n`);
		return 2;
	}
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 's5df-'));
	/* s5's own document is read here and never kept at --json's path: that path
	 * belongs to this gate's verdict, so the two records cannot overwrite each
	 * other (and the evidence s5 recorded stays on disk as <tmp>/s5.json). */
	const s5JsonPath = path.join(work, 's5.json');
	const rc = runS5(opts, s5JsonPath);
	if (rc === 2) {
		process.stderr.write(`\n${TOOL}: ENVIRONMENT — s5-four-commands.mjs refused to run the two cases ` +
			`(docker/image/harness); nothing was compared, so nothing is certified.\n`);
		return 2;
	}
	let doc = null;
	try { doc = JSON.parse(fs.readFileSync(s5JsonPath, 'utf8')); } catch (err) {
		process.stderr.write(`\n${TOOL}: s5-four-commands.mjs wrote no readable ${s5JsonPath} ` +
			`(${String(err && err.message).split('\n')[0]}); its verdict is unknown.\n`);
		return 2;
	}
	const byName = (name) => (doc.cases || []).find((c) => c.command === name);
	const df = byName(DF_CASE);
	const mounts = byName(MOUNTS_CASE);
	for (const [name, c] of [[DF_CASE, df], [MOUNTS_CASE, mounts]]) {
		if (!c) { process.stderr.write(`\n${TOOL}: s5-four-commands.mjs did not report the ${JSON.stringify(name)} row\n`); return 2; }
	}
	const blockers = [
		df.verdict === 'BLOCKED' ? `${DF_CASE}: ${df.note || 'the guest did not run'}` : null,
		mounts.verdict === 'BLOCKED' ? `${MOUNTS_CASE}: ${mounts.note || 'the guest did not run'}` : null,
	].filter(Boolean);
	if (blockers.length) {
		process.stdout.write(`\n${TOOL}: BLOCKED — ${blockers.join('; ')}\n` +
			`  a guest that never ran is a wall, not a byte difference: §5.3.2 cannot certify it.\n`);
		return 1;
	}
	const b64 = (side) => (side && side.mergedB64 ? Buffer.from(side.mergedB64, 'base64') : Buffer.alloc(0));
	const nativeDf = b64(df.native);
	const wasmDf = b64(df.wasm);
	const wasmMounts = b64(mounts.wasm);
	const verdict = compareDfTable({
		nativeText: nativeDf.toString('utf8'),
		wasmText: wasmDf.toString('utf8'),
		guestMountsText: wasmMounts.toString('utf8'),
		nativeRc: df.native ? df.native.exitCode : null,
		wasmRc: df.wasm ? df.wasm.exitCode : null,
	});

	process.stdout.write(`\n${TOOL}: ${SECTION} — df -h, over the bytes s5-four-commands.mjs just captured\n`);
	process.stdout.write(`  native   ${opts.image || 'alpine:3.22'}  ${verdict.native.bytes} B  ` +
		`${verdict.native.rows} row(s) + header  exit ${verdict.native.exitCode}\n`);
	process.stdout.write(`  wasm     ${path.basename(opts.guest)}  ${verdict.wasm.bytes} B  ` +
		`${verdict.wasm.rows} row(s) + header  exit ${verdict.wasm.exitCode}\n`);
	process.stdout.write(`  guest /proc/mounts: ${wasmMounts.length} B, ` +
		`${verdict.guestMounts.length} line(s): ${JSON.stringify(wasmMounts.toString('utf8'))}\n`);
	for (const c of verdict.checks) process.stdout.write(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.rule.padEnd(20)} ${c.detail}\n`);
	process.stdout.write(`  excluded (§5.3.2): ${DF_EXCLUSION.excluded.join(' / ')}\n    ${DF_EXCLUSION.reason}\n`);
	process.stdout.write(`  raw merged bytes: ${verdict.rawBytesOk ? 'identical' : 'FAIL'} — the value columns are the ` +
		`runtime's statfs, not a lift result\n`);
	process.stdout.write(`  verdict: ${verdict.note}\n`);

	if (opts.json) {
		const out = {
			tool: TOOL,
			schema: 1,
			section: SECTION,
			case: DF_CASE,
			argv: ['/bin/busybox', ...DF_ARGV],
			exclusion: { ...DF_EXCLUSION, excluded: DF_EXCLUSION.excluded.slice(), compared: DF_EXCLUSION.compared.slice() },
			native: verdict.native,
			wasm: verdict.wasm,
			guestMounts: verdict.guestMounts,
			checks: verdict.checks,
			rawBytesIdentical: verdict.rawBytesOk,
			viaExclusion: verdict.viaExclusion,
			verdict: verdict.ok ? 'PASS' : 'FAIL',
			note: verdict.note,
		};
		fs.writeFileSync(opts.json, JSON.stringify(out, null, 2) + '\n');
		process.stdout.write(`\n${TOOL}: wrote ${opts.json}\n`);
	}
	/* s5's document is only an intermediate here; keep it when the verdict is
	 * red (the bytes are the only way to diagnose a FAIL), drop it when green. */
	if (verdict.ok) fs.rmSync(work, { recursive: true, force: true });
	else process.stdout.write(`\n${TOOL}: s5's captured document kept for diagnosis: ${s5JsonPath}\n`);
	return verdict.ok ? 0 : 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main());