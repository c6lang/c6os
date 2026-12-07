#!/usr/bin/env node
/*
 * s5-df-columns.test.mjs — hermetic tests for the §5.3.2 df -h gate.
 *
 * What must never break (each is a test below):
 *   - the exclusion is *named*: one record with the case, the section, the
 *     compared fields, the excluded columns and a reason (§5.3.1's contract,
 *     applied to df);
 *   - the compared bytes: the header line, byte-for-byte.  A busybox without
 *     `-h` (usage text), a lost stdio write (0 B, the pre-writev symptom) and a
 *     one-byte header change all FAIL — they are not waived into a PASS;
 *   - the wasm leg's provenance rule: a row the guest prints must be backed by
 *     the guest's own /proc/mounts (mount point present, device equal).  A row
 *     that no mount declares is a FAIL, never a waived row — that is the
 *     negative case §5.3.2 exists for;
 *   - the shape of the native reference: no rows, a malformed row or a missing
 *     `/` row makes the comparison vacuous, which is a FAIL;
 *   - the verdict line says "PASS via §5.3.2" and never a bare PASS.
 *
 * The suite needs no docker, no guest, no network: the two legs are the
 * synthetic tables below (the real df -h row shape measured on alpine:3.22 is
 * quoted in the plan's §5.3.2), and the CLI's plumbing is exercised with
 * --self-test, which is the same code path the gate runs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const GATE = path.join(HERE, 's5-df-columns.mjs');

const M = await import(pathToFileURL(GATE).href);
const {
	TOOL,
	SECTION,
	DF_CASE,
	DF_HEADER_LABELS,
	DF_EXCLUSION,
	compareDfTable,
	headerLabels,
	parseDfRow,
	parseDfTable,
	parseMounts,
	NATIVE_HEADER,
	NATIVE_TABLE,
	GUEST_MOUNTS_TODAY,
	GUEST_MOUNTS_IMAGE,
	GUEST_HEADER_ONLY,
	GUEST_HONEST_ROW,
	selfTest,
} = M;

/* The native side as measured (alpine:3.22, this docker host): 66 lines,
 * 6023 B, of which the first is the 67-byte header record. */
const NATIVE_DF = NATIVE_TABLE;
/* The guest side as measured today: the 67-byte header and nothing else,
 * because its /proc/mounts is one `rootfs /` line and busybox df skips it. */
const WASM_DF = GUEST_HEADER_ONLY;
const WASM_MOUNTS = GUEST_MOUNTS_TODAY;

const run = (input) => compareDfTable({ nativeText: NATIVE_DF, wasmText: WASM_DF, guestMountsText: WASM_MOUNTS, nativeRc: 0, wasmRc: 0, ...input });

/* --------------------------------------------------------------- the record */

test('the exclusion names df -h, §5.3.2, the compared bytes and the excluded columns', () => {
	assert.equal(TOOL, 's5-df-columns');
	assert.equal(SECTION, '§5.3.2');
	assert.equal(DF_EXCLUSION.case, 'df -h');
	assert.equal(DF_EXCLUSION.case, DF_CASE);
	assert.deepEqual(DF_EXCLUSION.compared, ['header', 'exit-code', 'guest-row-provenance']);
	assert.deepEqual(DF_EXCLUSION.excluded, ['Filesystem', 'Size', 'Used', 'Available', 'Use%', 'row-set']);
	assert.ok(DF_EXCLUSION.reason.length > 200, 'the reason is a paragraph, not a label');
	assert.match(DF_EXCLUSION.reason, /statfs\(2\)/);
	assert.match(DF_EXCLUSION.reason, /inventing sizes/);
	assert.match(DF_EXCLUSION.reason, /rootfs \/ rootfs/);
});

test('the header label set is busybox df\'s, with "Mounted on" as one label', () => {
	assert.deepEqual(headerLabels(NATIVE_HEADER), DF_HEADER_LABELS);
	assert.deepEqual(DF_HEADER_LABELS, ['Filesystem', 'Size', 'Used', 'Available', 'Use% Mounted on']);
	/* -P's labels are a different format and must not be mistaken for -h's. */
	assert.notDeepEqual(headerLabels('Filesystem 1024-blocks Used Available Capacity Mounted on'),
		DF_HEADER_LABELS);
});

/* ------------------------------------------------------------ the real shape */

test('today: a 65-row native table vs the guest\'s 67 B header is PASS via §5.3.2', () => {
	const v = run();
	assert.equal(v.ok, true);
	assert.equal(v.viaExclusion, true, 'the bytes do differ; the verdict comes from the exclusion');
	assert.equal(v.rawBytesOk, false);
	assert.equal(v.wasm.rows, 0);
	assert.equal(v.native.rows, 4);
	assert.equal(v.native.bytes, Buffer.byteLength(NATIVE_DF));
	/* The header record is 67 B on the native side — the number §5.1 compares. */
	const headerCheck = v.checks.find((c) => c.rule === 'header');
	assert.match(headerCheck.detail, /67 B identical/);
	assert.match(v.note, /^PASS via §5\.3\.2/);
	assert.doesNotMatch(v.note, /^PASS:/, 'never a bare PASS');
	for (const c of v.checks) assert.equal(c.ok, true, `${c.rule}: ${c.detail}`);
});

test('identical bytes are a plain PASS, and the exclusion is not invoked', () => {
	const v = run({
		wasmText: NATIVE_DF,
		guestMountsText: 'overlay / overlay rw,relatime 0 0\n' +
			'tmpfs /dev tmpfs rw,relatime 0 0\nshm /dev/shm shm rw,relatime 0 0\n' +
			'/dev/nvme0n1p3 /etc/hosts ext4 rw,relatime 0 0\n',
	});
	assert.equal(v.ok, true);
	assert.equal(v.rawBytesOk, true);
	assert.equal(v.viaExclusion, false);
	assert.match(v.note, /^PASS:/);
});

test('a guest row backed by its own /proc/mounts is PASS via §5.3.2', () => {
	const v = run({ wasmText: GUEST_HONEST_ROW, guestMountsText: GUEST_MOUNTS_IMAGE });
	assert.equal(v.ok, true);
	assert.equal(v.viaExclusion, true);
	assert.equal(v.wasm.rows, 1);
	const prov = v.checks.find((c) => c.rule === 'guest-row-provenance');
	assert.equal(prov.ok, true);
	assert.match(prov.detail, /1 row\(s\), every one backed/);
});

/* -------------------------------------------------------- negative: no waive */

test('a row for a mount point /proc/mounts never declared is NOT waived', () => {
	const v = run({
		wasmText: GUEST_HEADER_ONLY + 'hostdir   16.0G   1.0G   15.0G   6% /data\n',
		guestMountsText: GUEST_MOUNTS_TODAY,
	});
	assert.equal(v.ok, false);
	const prov = v.checks.find((c) => c.rule === 'guest-row-provenance');
	assert.equal(prov.ok, false);
	assert.match(prov.detail, /"\/data" is not in the guest's \/proc\/mounts/);
	assert.equal(v.note, null);
});

test('a row whose Filesystem is not the device /proc/mounts declares is NOT waived', () => {
	const v = run({
		wasmText: GUEST_HEADER_ONLY + 'tmpfs   12.3M   6.2M   6.2M  50% /\n',
		guestMountsText: GUEST_MOUNTS_IMAGE,
	});
	assert.equal(v.ok, false);
	const prov = v.checks.find((c) => c.rule === 'guest-row-provenance');
	assert.equal(prov.ok, false);
	assert.match(prov.detail, /\/proc\/mounts declares "\/dev\/c6os"/);
});

test('a malformed guest row (five columns) is NOT waived', () => {
	const v = run({ wasmText: GUEST_HEADER_ONLY + 'rootfs 12.3M 6.2M 6.2M /\n' });
	assert.equal(v.ok, false);
	const prov = v.checks.find((c) => c.rule === 'guest-row-provenance');
	assert.equal(prov.ok, false);
	assert.match(prov.detail, /not six space-separated df columns/);
});

test('usage text instead of the -h table is NOT waived', () => {
	const v = run({ wasmText: 'df: unrecognized option: h\nUsage: df [-PkmhT] [FILE]...\n' });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'header').ok, false);
	assert.equal(v.viaExclusion, false);
});

test('a lost write (0 bytes, the pre-writev symptom) is NOT waived', () => {
	const v = run({ wasmText: '' });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'header').ok, false);
	assert.equal(v.note, null);
});

test('a one-byte change in the header is NOT waived', () => {
	const v = run({ wasmText: NATIVE_HEADER.replace('Mounted on', 'Mounted  on') + '\n' });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'header').ok, false);
});

test('a -P table is a different format, not a df -h table', () => {
	const p = 'Filesystem           1024-blocks    Used Available Capacity Mounted on\n' +
		'tmpfs                     65536       0     65536      0% /dev\n';
	const v = run({ nativeText: p, wasmText: p });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'header-labels').ok, false);
});

test('a native leg with no rows makes the comparison vacuous and FAILS', () => {
	const v = run({ nativeText: NATIVE_HEADER + '\n' });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'native-shape').ok, false);
});

test('a native leg without a `/` row FAILS (nothing to compare the guest\'s root against)', () => {
	const v = run({
		nativeText: NATIVE_HEADER + '\ntmpfs   64.0M   0   64.0M   0% /dev\n',
		guestMountsText: 'tmpfs /dev tmpfs rw,relatime 0 0\n',
	});
	assert.equal(v.ok, false);
	assert.match(v.checks.find((c) => c.rule === 'native-shape').detail, /none for \//);
});

test('an exit-code difference FAILS', () => {
	const v = run({ wasmRc: 1 });
	assert.equal(v.ok, false);
	assert.equal(v.checks.find((c) => c.rule === 'exit-code').ok, false);
});

/* ------------------------------------------------------------------ parsing */

test('parseDfTable reads the header and the -h columns, and rejects bad rows', () => {
	const t = parseDfTable(NATIVE_TABLE);
	assert.equal(t.header, NATIVE_HEADER);
	assert.deepEqual(t.labels, DF_HEADER_LABELS);
	assert.equal(t.rows.length, 4);
	assert.equal(t.terminated, true);
	assert.equal(t.bytes, Buffer.byteLength(NATIVE_TABLE));
	assert.deepEqual(
		t.rows[0].ok ? [t.rows[0].filesystem, t.rows[0].size, t.rows[0].used, t.rows[0].available, t.rows[0].usePct, t.rows[0].mountedOn] : null,
		['overlay', '110.0G', '88.6G', '15.7G', '85%', '/']);
	assert.equal(parseDfRow('overlay 110.0G 88.6G 15.7G 85% /').ok, true);
	assert.equal(parseDfRow('overlay 110 88 15 8 /').ok, false, 'Use% must be a percentage');
	assert.equal(parseDfRow('overlay 110.0X 88.6G 15.7G 85% /').ok, false, 'the unit suffix is df -h\'s');
	assert.equal(parseDfRow('overlay 110.0G 88.6G 15.7G 85% dev').ok, false, 'Mounted on is absolute');
	assert.equal(parseDfRow('overlay 110.0G 88.6G 15.7G 85%').ok, false, 'one column missing');
});

test('parseMounts keeps device / mount point / type, one entry per /proc/mounts line', () => {
	const m = parseMounts('rootfs / rootfs rw,relatime 0 0\nhostdir /mnt/usb hostdir rw 0 0\n');
	assert.equal(m.length, 2);
	assert.deepEqual([m[0].device, m[0].mountPoint, m[0].type], ['rootfs', '/', 'rootfs']);
	assert.deepEqual([m[1].device, m[1].mountPoint, m[1].type], ['hostdir', '/mnt/usb', 'hostdir']);
});

/* ------------------------------------------------ the CLI's own self-test leg */

test('the gate\'s --self-test is green and the CLI exits by verdict', () => {
	const r = spawnSync(process.execPath, [GATE, '--self-test'], { cwd: REPO, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /self-test: 19\/19 checks behaved as specified/);
	const direct = selfTest(() => {});
	assert.deepEqual([direct.ok, direct.failed], [true, 0]);
});
