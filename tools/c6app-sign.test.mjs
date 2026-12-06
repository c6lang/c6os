#!/usr/bin/env node
/*
 * c6app-sign.test.mjs — the c6app signing suite (§8 of
 * docs/c6os-wasm-linux-app.md).
 *
 *   node --test tools/c6app-sign.test.mjs
 *
 * Hermetic: keys are generated per run, packages are built in a temp dir, and
 * no network, no clock, no fixtures on disk.  The matrix pinned here is the one
 * §8.5 asks for plus the canonicalization rules §8.1 makes normative:
 *
 *   - canonical form: byte-sorted keys, no whitespace, shortest decimals,
 *     two-pass idempotence, `signatures` excluded, key-order permutations of
 *     the input all digest to the same value;
 *   - manifest tamper: one field byte, artifact blob byte, swapped artifact
 *     path, added/removed artifact, changed format, wrong key, unknown keyId,
 *     revoked keyId, missing signature under all three policies, multiple
 *     signatures with one untrusted (require vs strict);
 *   - TOFU: first-seen pin, same key, rotation needs confirmation;
 *   - `sign` -> `verify` round-trip on a real ustar `c6os-app/1` tarball
 *     (`tools/guest-installer/mkpkg.mjs` when it exists, else the in-test
 *     packer), plus the CLI's exit codes and `--json` output.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	ERR,
	MANIFEST_NAME,
	PackageError,
	canonicalize,
	canonicalizeValue,
	defaultRevokedDir,
	digestPreimage,
	encodeTarMember,
	formatTrustKey,
	generateKeyPair,
	inspectPublicKeyText,
	keyIdFromKey,
	manifestDigest,
	manifestDigestBytes,
	packPackage,
	publicKeyRawBytes,
	readPackage,
	signManifest,
	signPackageManifest,
	tofuCheck,
	tofuCommit,
	trustKeyPath,
	verifyArtifacts,
	verifyManifest,
	verifyPackage,
	verifyPackageDir,
} from './c6app-manifest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(HERE, 'c6app-sign.mjs');
const MKPKG = path.join(HERE, 'guest-installer', 'mkpkg.mjs');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `c6app-sign-${label}-`));

/* Two independent publishers, generated once for the whole run. */
const A = generateKeyPair();
const B = generateKeyPair();
const C = generateKeyPair();

/* ------------------------------------------------------------------------- */
/* fixtures                                                                  */
/* ------------------------------------------------------------------------- */

const X64_BYTES = Buffer.from('\x7fELF\x02\x01\x01\x00 fake x64 busybox binary\n', 'latin1');
const WASM_BYTES = Buffer.from('c6wasm: fake busybox module bytes\n', 'latin1');

function baseManifest(overrides = {}) {
	return {
		format: 'c6os-app/1',
		app: {
			name: 'busybox',
			version: '1.36.1',
			abi: 'c6os-linux/1',
			entry: '/bin/busybox',
			needs: [],
		},
		artifacts: [
			{
				format: 'c6wasm',
				path: '/bin/busybox.c6wasm',
				module: {
					kind: 'program',
					soname: null,
					needed: [],
					memoryBytes: 67108864,
					tableSlots: 4096,
				},
				sha256: sha256(WASM_BYTES),
				size: WASM_BYTES.length,
			},
			{
				format: 'x64',
				path: '/bin/busybox',
				sha256: sha256(X64_BYTES),
				size: X64_BYTES.length,
			},
		],
		install: { modulesDir: '/usr/lib/c6os-modules', links: [] },
		...overrides,
	};
}

/** path -> Buffer for the two fixture artifacts (leading '/' stripped). */
function baseFiles() {
	return new Map([
		['bin/busybox.c6wasm', WASM_BYTES],
		['bin/busybox', X64_BYTES],
	]);
}

function writePackageDir(dir, manifest, files = baseFiles()) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
	for (const [rel, bytes] of files) {
		const file = path.join(dir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, bytes);
	}
	return dir;
}

/** A trust.d directory holding anchors for the given generated keys. */
function trustDirFor(keys, { revoked = [] } = {}) {
	const root = tmp('trust');
	const dir = path.join(root, 'trust.d');
	fs.mkdirSync(dir, { recursive: true });
	fs.mkdirSync(path.join(root, 'revoked.d'), { recursive: true });
	for (const key of keys) {
		fs.writeFileSync(trustKeyPath(dir, key.keyId), formatTrustKey(key.rawPublicKey, {
			keyId: key.keyId,
			alg: key.alg,
		}));
	}
	for (const key of revoked) {
		fs.writeFileSync(path.join(root, 'revoked.d', key.keyId), '# revoked in test\n');
	}
	return { root, dir, revokedDir: path.join(root, 'revoked.d') };
}

function signedManifest(keys = [A], manifest = baseManifest()) {
	let out = manifest;
	for (const key of keys) out = signPackageManifest(out, key.privateKeyPem, { role: 'publisher' });
	return out;
}

function signedTar(keys = [A], manifest = baseManifest(), files = baseFiles()) {
	return packPackage(signedManifest(keys, manifest), files);
}

function runCli(args, { cwd } = {}) {
	const r = spawnSync(process.execPath, [CLI, ...args], {
		cwd: cwd || REPO,
		encoding: 'utf8',
		env: { ...process.env, NODE_NO_WARNINGS: '1' },
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const hasReason = (result, needle) => result.reasons.some((r) => r.includes(needle));

/* ------------------------------------------------------------------------- */
/* canonicalization (§8.1)                                                   */
/* ------------------------------------------------------------------------- */

test('canonicalize: byte-sorted keys, no whitespace, two-pass idempotent', () => {
	const manifest = baseManifest({ zExtra: 1, alpha: { b: 2, a: 1 } });
	const text = canonicalize(manifest);
	assert.ok(!/\s/.test(text), `canonical JSON has whitespace: ${text}`);
	assert.ok(text.startsWith('{"alpha":{"a":1,"b":2},"app":'), text.slice(0, 60));
	assert.equal(canonicalize(JSON.parse(text)), text, 're-serialization must be byte-identical');
	assert.ok(!text.includes('signatures'));
});

test('canonicalize: keys sort by UTF-8 bytes, not UTF-16 code units', () => {
	/* U+FF5E is 0xEF 0xBD 0x9E in UTF-8 and 0xFF5E in UTF-16; U+1F600 is
	 * 0xF0 0x9F 0x98 0x80 in UTF-8 and the surrogate pair 0xD83D 0xDE00 in
	 * UTF-16.  The two orders disagree, and the byte order is the contract. */
	const fullwidth = '\uff5e';
	const emoji = '\u{1f600}';
	const a = canonicalizeValue({ [emoji]: 1, [fullwidth]: 2 });
	assert.ok(a.indexOf(JSON.stringify(fullwidth)) < a.indexOf(JSON.stringify(emoji)), a);
	const b = canonicalizeValue({ [fullwidth]: 2, [emoji]: 1 });
	assert.equal(a, b, 'insertion order must not matter');
});

test('canonicalize: shortest decimal numbers and JSON-only values', () => {
	assert.equal(canonicalizeValue({ n: 6.0, z: -0, e: 1e21, f: 0.1 }), '{"e":1e+21,"f":0.1,"n":6,"z":0}');
	assert.throws(() => canonicalizeValue({ n: Number.NaN }), PackageError);
	assert.throws(() => canonicalizeValue({ n: Number.POSITIVE_INFINITY }), PackageError);
	const cyclic = {};
	cyclic.self = cyclic;
	assert.throws(() => canonicalizeValue(cyclic), /cyclic/);
	assert.throws(() => canonicalizeValue({ f: () => 1 }), /not JSON/);
});

test('canonicalize: signatures are excluded from the canonical form', () => {
	const manifest = baseManifest();
	const withSigs = signedManifest([A], manifest);
	assert.equal(canonicalize(withSigs), canonicalize(manifest));
	assert.equal(manifestDigest(withSigs), manifestDigest(manifest));
});

test('digest: key-order permutations of the input yield the same digest', () => {
	const base = baseManifest();
	const reference = manifestDigest(base);
	const permute = (obj) => {
		const keys = Object.keys(obj).reverse();
		const out = {};
		for (const key of keys) out[key] = obj[key];
		return out;
	};
	const variants = [
		base,
		permute(base),
		{ ...permute(base), app: permute(base.app) },
		{ ...permute(base), app: permute(base.app), install: permute(base.install) },
		{
			...base,
			artifacts: base.artifacts.map((a, i) => (i === 0
				? { size: a.size, sha256: a.sha256, module: a.module, path: a.path, format: a.format }
				: { size: a.size, sha256: a.sha256, path: a.path, format: a.format })),
		},
		JSON.parse(JSON.stringify(base)),
	];
	for (const variant of variants) assert.equal(manifestDigest(variant), reference);
});

test('digest: artifact format/path/sha256/size each move the digest', () => {
	const base = baseManifest();
	const reference = manifestDigest(base);
	const flip = (i, patch) => {
		const m = structuredClone(base);
		Object.assign(m.artifacts[i], patch);
		return manifestDigest(m);
	};
	assert.notEqual(flip(1, { format: 'c6wasm' }), reference);
	assert.notEqual(flip(1, { path: '/bin/busybox.alt' }), reference);
	assert.notEqual(flip(1, { sha256: sha256(Buffer.from('different')) }), reference);
	assert.notEqual(flip(1, { size: 1 }), reference);
	/* ...and the preimage makes the four names explicit, in order. */
	const preimage = digestPreimage(base).toString('utf8');
	assert.ok(preimage.includes(`artifact x64|/bin/busybox|${sha256(X64_BYTES)}|${X64_BYTES.length}\n`));
	assert.ok(preimage.startsWith('c6os-app/1:manifest-digest\nmanifest '));
	assert.ok(preimage.includes(`artifacts 2\n`));
});

test('digest: adding, removing or reordering artifacts moves the digest', () => {
	const base = baseManifest();
	const reference = manifestDigest(base);
	const added = structuredClone(base);
	added.artifacts.push({
		format: 'arm64',
		path: '/bin/busybox.arm64',
		sha256: sha256(Buffer.from('arm64 elF')),
		size: 10,
	});
	const removed = structuredClone(base);
	removed.artifacts.pop();
	const reordered = structuredClone(base);
	reordered.artifacts.reverse();
	assert.notEqual(manifestDigest(added), reference);
	assert.notEqual(manifestDigest(removed), reference);
	assert.notEqual(manifestDigest(reordered), reference);
});

test('digest: repeated serialization and signing are byte-stable', () => {
	const manifest = baseManifest();
	const once = signedManifest([A], manifest);
	const twice = signedManifest([A], JSON.parse(JSON.stringify(once)));
	assert.equal(canonicalize(once), canonicalize(twice));
	assert.equal(manifestDigest(once), manifestDigest(twice));
	assert.deepEqual(once.signatures, twice.signatures, 're-signing replaces, never accretes');
	/* The preimage is a pure function of the JSON value, not the text. */
	assert.deepEqual(digestPreimage(manifest), digestPreimage(JSON.parse(JSON.stringify(manifest))));
});

/* ------------------------------------------------------------------------- */
/* keyId and trust material (§8.2, §8.3)                                    */
/* ------------------------------------------------------------------------- */

test('keyId is sha256(raw public key)[0..16] in lowercase hex', () => {
	const raw = publicKeyRawBytes(A.publicKey);
	assert.equal(raw.length, 32);
	assert.match(A.keyId, /^[0-9a-f]{32}$/);
	assert.equal(A.keyId, sha256(raw).slice(0, 32));
	assert.equal(keyIdFromKey(A.publicKeyPem), A.keyId);
	assert.equal(inspectPublicKeyText(A.publicKeyPem).keyId, A.keyId);
	assert.equal(inspectPublicKeyText(A.privateKeyPem).keyId, A.keyId);
});

test('trust material round-trips as raw base64 and as PEM', () => {
	const rawText = formatTrustKey(A.rawPublicKey, { keyId: A.keyId, alg: A.alg });
	const pemText = A.publicKeyPem;
	const { dir } = trustDirFor([]);
	fs.writeFileSync(trustKeyPath(dir, A.keyId), rawText);
	assert.equal(verifyManifest(signedManifest([A]), { trustDir: dir }).signerKeyId, A.keyId);
	fs.writeFileSync(trustKeyPath(dir, A.keyId), pemText);
	assert.equal(verifyManifest(signedManifest([A]), { trustDir: dir }).signerKeyId, A.keyId);
});

test('a trust anchor whose content does not match its file name is rejected', () => {
	const { dir } = trustDirFor([]);
	/* B.pub holds A's key: the file name is B's keyId, the bytes hash to A. */
	fs.writeFileSync(trustKeyPath(dir, B.keyId), formatTrustKey(A.rawPublicKey, { keyId: A.keyId, alg: A.alg }));
	const result = verifyManifest(signedManifest([B]), { trustDir: dir });
	assert.equal(result.ok, false);
	assert.equal(result.code, ERR.EKEYREJECTED);
	assert.ok(hasReason(result, 'does not match its key'), result.reasons.join('\n'));
});

test('ecdsa-p256-sha256 is supported as the optional second algorithm', () => {
	const E = generateKeyPair({ alg: 'ecdsa-p256-sha256' });
	assert.match(E.keyId, /^[0-9a-f]{32}$/);
	const { dir } = trustDirFor([E]);
	const signed = signedManifest([E]);
	assert.equal(signed.signatures[0].alg, 'ecdsa-p256-sha256');
	const result = verifyManifest(signed, { trustDir: dir });
	assert.equal(result.ok, true, result.reasons.join('\n'));
});

/* ------------------------------------------------------------------------- */
/* signatures and policies (§8.3, §8.4)                                     */
/* ------------------------------------------------------------------------- */

test('sign -> verify round-trip: signerKeyId, digest and entry shape', () => {
	const manifest = baseManifest();
	const entry = signManifest(manifest, A.privateKeyPem, { role: 'publisher' });
	assert.equal(entry.alg, 'ed25519');
	assert.equal(entry.keyId, A.keyId);
	assert.equal(entry.role, 'publisher');
	assert.equal(Buffer.from(entry.sig, 'base64').length, 64);
	assert.deepEqual(Object.keys(entry).sort(), ['alg', 'keyId', 'role', 'sig']);

	const signed = signPackageManifest(manifest, A.privateKeyPem, { role: 'publisher' });
	const { dir } = trustDirFor([A]);
	const result = verifyManifest(signed, { trustDir: dir, policy: 'require' });
	assert.equal(result.ok, true, result.reasons.join('\n'));
	assert.equal(result.code, null);
	assert.equal(result.signerKeyId, A.keyId);
	assert.equal(result.signerRole, 'publisher');
	assert.equal(result.digest, manifestDigest(manifest));
});

test('tamper: one changed manifest field invalidates the signature', () => {
	const signed = signedManifest([A]);
	const { dir } = trustDirFor([A]);
	const tampered = structuredClone(signed);
	tampered.app.version = '1.36.2';
	const result = verifyManifest(tampered, { trustDir: dir });
	assert.equal(result.ok, false);
	assert.equal(result.code, ERR.EKEYREJECTED);
	assert.notEqual(result.digest, manifestDigest(signed));
	assert.ok(hasReason(result, 'signature does not verify'), result.reasons.join('\n'));
	/* §8.4: the error string carries keyId and algorithm. */
	assert.ok(result.reasons.some((r) => r.includes(`keyId=${A.keyId}`) && r.includes('alg=ed25519')));
});

test('tamper: swapped artifact path, changed format, added/removed artifact', () => {
	const { dir } = trustDirFor([A]);
	const signed = signedManifest([A]);
	const mutate = (fn) => {
		const m = structuredClone(signed);
		fn(m);
		return m;
	};
	const cases = {
		'swapped path': mutate((m) => { m.artifacts[0].path = m.artifacts[1].path; }),
		'changed format': mutate((m) => { m.artifacts[1].format = 'c6wasm'; }),
		'added artifact': mutate((m) => {
			m.artifacts.push({ format: 'x64', path: '/bin/extra', sha256: sha256(Buffer.from('x')), size: 1 });
		}),
		'removed artifact': mutate((m) => { m.artifacts.pop(); }),
		'changed module metadata': mutate((m) => { m.artifacts[0].module.kind = 'dso'; }),
	};
	for (const [label, tampered] of Object.entries(cases)) {
		const result = verifyManifest(tampered, { trustDir: dir });
		assert.equal(result.ok, false, `${label} must not verify`);
		assert.equal(result.code, ERR.EKEYREJECTED, label);
	}
});

test('tamper: wrong key, unknown keyId and revoked keyId', () => {
	const signed = signedManifest([A]);
	const signedByB = signedManifest([B]);

	const onlyA = trustDirFor([A]);
	assert.equal(verifyManifest(signedByB, { trustDir: onlyA.dir }).ok, false,
		'B is not in the trust store');
	assert.equal(verifyManifest(signedByB, { trustDir: onlyA.dir }).code, ERR.EKEYREJECTED);

	const empty = trustDirFor([]);
	const unknown = verifyManifest(signed, { trustDir: empty.dir });
	assert.equal(unknown.ok, false);
	assert.equal(unknown.code, ERR.EKEYREJECTED);
	assert.ok(hasReason(unknown, 'not in the trust store'));

	const revoked = trustDirFor([A], { revoked: [A] });
	const revokedResult = verifyManifest(signed, { trustDir: revoked.dir });
	assert.equal(revokedResult.ok, false);
	assert.equal(revokedResult.code, ERR.EKEYREJECTED);
	assert.ok(hasReason(revokedResult, 'revoked'), revokedResult.reasons.join('\n'));
	assert.equal(revokedResult.signatures[0].revoked, true);
	/* Revocation is fatal under every policy, allow-unsigned included. */
	for (const policy of ['allow-unsigned', 'strict']) {
		const r = verifyManifest(signed, { trustDir: revoked.dir, policy });
		assert.equal(r.ok, false, `policy ${policy} must keep a revoked keyId fatal`);
	}
});

test('missing signature under each policy', () => {
	const manifest = baseManifest();
	const { dir } = trustDirFor([A]);
	const require = verifyManifest(manifest, { trustDir: dir, policy: 'require' });
	assert.equal(require.ok, false);
	assert.equal(require.code, ERR.ENOSIG);

	const dev = verifyManifest(manifest, { trustDir: dir, policy: 'allow-unsigned' });
	assert.equal(dev.ok, true);
	assert.equal(dev.insecure, true);
	assert.ok(hasReason(dev, ERR.ENOSIG));

	const strict = verifyManifest(manifest, { trustDir: dir, policy: 'strict' });
	assert.equal(strict.ok, false);
	assert.equal(strict.code, ERR.ENOSIG);

	const bogus = verifyManifest(manifest, { trustDir: dir, policy: 'bogus' });
	assert.equal(bogus.ok, false);
	assert.equal(bogus.code, ERR.EPOLICY);
});

test('multiple signatures: require needs one trusted publisher, strict needs all trusted', () => {
	const signedAB = signedManifest([A, B]);
	assert.equal(signedAB.signatures.length, 2);

	const onlyA = trustDirFor([A]);
	const require = verifyManifest(signedAB, { trustDir: onlyA.dir, policy: 'require' });
	assert.equal(require.ok, true, 'one trusted publisher signature suffices under require');
	assert.equal(require.signerKeyId, A.keyId);

	const strict = verifyManifest(signedAB, { trustDir: onlyA.dir, policy: 'strict' });
	assert.equal(strict.ok, false, 'strict rejects a signature from an unknown key');
	assert.equal(strict.code, ERR.EKEYREJECTED);

	const both = trustDirFor([A, B]);
	assert.equal(verifyManifest(signedAB, { trustDir: both.dir, policy: 'strict' }).ok, true);

	/* Two trusted keys but no publisher role under strict. */
	let repoOnly = baseManifest();
	repoOnly = signPackageManifest(repoOnly, A.privateKeyPem, { role: 'repository' });
	const repoTrust = trustDirFor([A]);
	assert.equal(verifyManifest(repoOnly, { trustDir: repoTrust.dir, policy: 'require' }).ok, true);
	const strictRepo = verifyManifest(repoOnly, { trustDir: repoTrust.dir, policy: 'strict' });
	assert.equal(strictRepo.ok, false);
	assert.ok(hasReason(strictRepo, 'no trusted publisher'), strictRepo.reasons.join('\n'));
});

test('verify: a revoked keyId is fatal even when a trusted publisher also signs', () => {
	const signedAB = signedManifest([A, B]);
	const trust = trustDirFor([A, B], { revoked: [B] });
	assert.equal(verifyManifest(signedAB, { trustDir: trust.dir, policy: 'require' }).ok, false,
		'a revoked keyId in the signature set is fatal under require too');
	const strict = verifyManifest(signedAB, { trustDir: trust.dir, policy: 'strict' });
	assert.equal(strict.ok, false);
	assert.equal(strict.code, ERR.EKEYREJECTED);
	assert.equal(isRevokedFile(trust.revokedDir, B.keyId), true);
});

function isRevokedFile(dir, keyId) {
	return fs.existsSync(path.join(dir, keyId));
}

/* ------------------------------------------------------------------------- */
/* artifact verification (§8.4)                                              */
/* ------------------------------------------------------------------------- */

test('artifacts: matching bytes pass; blob/size/path/format faults get the §8.4 codes', () => {
	const manifest = baseManifest();
	const files = baseFiles();
	const good = verifyArtifacts(manifest, files);
	assert.equal(good.ok, true, good.reasons.join('\n'));
	assert.equal(good.artifacts.length, 2);

	const flipped = Buffer.from(WASM_BYTES);
	flipped[0] ^= 0xff;
	const blob = verifyArtifacts(manifest, new Map([['bin/busybox.c6wasm', flipped], ['bin/busybox', X64_BYTES]]));
	assert.equal(blob.ok, false);
	assert.equal(blob.code, ERR.EBADMSG);
	assert.ok(hasReason(blob, 'sha256'));

	const short = verifyArtifacts(manifest, new Map([['bin/busybox.c6wasm', WASM_BYTES.subarray(0, 4)], ['bin/busybox', X64_BYTES]]));
	assert.equal(short.code, ERR.EBADMSG);
	assert.ok(hasReason(short, 'size'));

	const missing = verifyArtifacts(manifest, new Map([['bin/busybox', X64_BYTES]]));
	assert.equal(missing.code, ERR.EBADMSG);
	assert.ok(hasReason(missing, 'missing'));

	const swapped = structuredClone(manifest);
	swapped.artifacts[0].path = swapped.artifacts[1].path;
	const swappedResult = verifyArtifacts(swapped, files);
	assert.equal(swappedResult.code, ERR.EBADMSG);

	const unknownFormat = structuredClone(manifest);
	unknownFormat.artifacts[1].format = 'mips';
	assert.equal(verifyArtifacts(unknownFormat, files).code, ERR.ENOTSUP);
});

test('package: a tampered artifact byte fails verification with -EBADMSG', () => {
	const tar = signedTar();
	const { dir } = trustDirFor([A]);
	assert.equal(verifyPackage(tar, { trustDir: dir }).ok, true);

	const at = tar.indexOf(WASM_BYTES);
	assert.ok(at > 0, 'fixture artifact bytes are visible in the tar');
	const tampered = Buffer.from(tar);
	tampered[at] ^= 0xff;
	const result = verifyPackage(tampered, { trustDir: dir });
	assert.equal(result.ok, false);
	assert.equal(result.code, ERR.EBADMSG);
	assert.ok(hasReason(result, '/bin/busybox.c6wasm'));
});

test('package: tar rules — manifest.json first, ustar only, no artifact bytes', () => {
	const { dir } = trustDirFor([A]);
	const manifest = signedManifest([A]);
	const wrongFirst = Buffer.concat([
		encodeTarMember('bin/busybox', X64_BYTES),
		encodeTarMember(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest))),
	]);
	assert.throws(() => readPackage(wrongFirst), /first tar member/);

	const notTar = Buffer.from('this is not a tar archive at all');
	assert.throws(() => readPackage(notTar), /not a c6os-app\/1 container/);

	const noManifest = Buffer.concat([encodeTarMember('bin/busybox', X64_BYTES)]);
	const result = verifyPackage(noManifest, { trustDir: dir });
	assert.equal(result.ok, false);
	assert.equal(result.code, ERR.EBADMSG);

	/* A bare manifest.json is the tooling form: signatures only. */
	const bare = verifyPackage(Buffer.from(JSON.stringify(manifest)), { trustDir: dir });
	assert.equal(bare.ok, true);
	assert.equal(bare.container, 'json');
	assert.equal(bare.artifacts.skipped, true);
});

test('package: verifyPackageDir and verifyPackage agree', () => {
	const signed = signedManifest([A]);
	const { dir: trust } = trustDirFor([A]);
	const pkgDir = writePackageDir(path.join(tmp('pkg'), 'busybox'), signed);
	const fromTar = verifyPackage(packPackage(signed, baseFiles()), { trustDir: trust });
	const fromDir = verifyPackageDir(pkgDir, { trustDir: trust });
	assert.equal(fromTar.ok, true);
	assert.equal(fromDir.ok, true);
	assert.equal(fromTar.digest, fromDir.digest);
	assert.equal(fromTar.signerKeyId, fromDir.signerKeyId);
});

/* ------------------------------------------------------------------------- */
/* TOFU (§8.3)                                                               */
/* ------------------------------------------------------------------------- */

test('TOFU: first-seen pin, same key, rotation needs explicit confirmation', () => {
	const seenPath = path.join(tmp('tofu'), 'seen');
	const first = tofuCheck(seenPath, { app: 'busybox', keyId: A.keyId });
	assert.deepEqual(first, {
		ok: true, status: 'first', app: 'busybox', keyId: A.keyId,
		previousKeyId: null, requiresConfirmation: false,
	});
	tofuCommit(seenPath, { app: 'busybox', keyId: A.keyId, now: '2026-01-01T00:00:00.000Z' });

	const same = tofuCheck(seenPath, { app: 'busybox', keyId: A.keyId });
	assert.equal(same.status, 'same');
	assert.equal(same.ok, true);

	const rotation = tofuCheck(seenPath, { app: 'busybox', keyId: B.keyId });
	assert.equal(rotation.ok, false);
	assert.equal(rotation.status, 'rotation');
	assert.equal(rotation.previousKeyId, A.keyId);
	assert.equal(rotation.requiresConfirmation, true);
	assert.equal(rotation.code, ERR.EKEYREJECTED);
	assert.match(rotation.reason, /confirm/);

	const confirmed = tofuCheck(seenPath, { app: 'busybox', keyId: B.keyId, confirm: true });
	assert.equal(confirmed.ok, true);
	assert.equal(confirmed.status, 'rotation');
	tofuCommit(seenPath, { app: 'busybox', keyId: B.keyId, now: '2026-02-01T00:00:00.000Z' });
	const record = JSON.parse(fs.readFileSync(seenPath, 'utf8'));
	assert.equal(record.apps.busybox.keyId, B.keyId);
	assert.equal(record.apps.busybox.rotatedFrom, A.keyId);
	assert.equal(record.apps.busybox.firstSeen, '2026-02-01T00:00:00.000Z');
	/* The old pin is gone: going back to A is now a rotation too. */
	assert.equal(tofuCheck(seenPath, { app: 'busybox', keyId: A.keyId }).status, 'rotation');
});

/* ------------------------------------------------------------------------- */
/* CLI (§8.5)                                                                */
/* ------------------------------------------------------------------------- */

test('CLI: keygen -> sign -> verify round-trip, and the tampered package fails', () => {
	const root = tmp('cli');
	const keys = path.join(root, 'keys');
	const pkgDir = writePackageDir(path.join(root, 'pkg', 'busybox'), baseManifest());
	const tar = path.join(root, 'busybox.tar');
	const trust = path.join(root, 'trust.d');

	const keygen = runCli(['keygen', '--out', keys]);
	assert.equal(keygen.status, 0, keygen.stderr);
	assert.match(keygen.stdout, /keyId [0-9a-f]{32} \(ed25519\)/);
	const keyId = /keyId ([0-9a-f]{32})/.exec(keygen.stdout)[1];
	assert.ok(fs.existsSync(path.join(keys, 'c6app-signing.pem')));
	assert.equal(fs.statSync(path.join(keys, 'c6app-signing.pem')).mode & 0o777, 0o600);

	const signed = runCli(['sign', pkgDir, '--key', path.join(keys, 'c6app-signing.pem'),
		'--role', 'publisher', '--out', tar]);
	assert.equal(signed.status, 0, signed.stderr);
	assert.match(signed.stdout, new RegExp(`keyId=${keyId} role=publisher`));
	assert.ok(fs.existsSync(tar));

	fs.mkdirSync(trust, { recursive: true });
	const add = runCli(['trust', 'add', trust, path.join(keys, 'c6app-signing.pub')]);
	assert.equal(add.status, 0, add.stderr);
	assert.ok(fs.existsSync(path.join(trust, `${keyId}.pub`)));

	const list = runCli(['trust', 'list', trust, '--json']);
	assert.equal(list.status, 0, list.stderr);
	assert.deepEqual(JSON.parse(list.stdout).keys.map((k) => k.keyId), [keyId]);

	const verify = runCli(['verify', tar, '--trust-dir', trust]);
	assert.equal(verify.status, 0, `${verify.stdout}\n${verify.stderr}`);
	assert.match(verify.stdout, /^ok /);
	assert.match(verify.stdout, new RegExp(keyId));

	const json = runCli(['verify', tar, '--trust-dir', trust, '--json']);
	assert.equal(json.status, 0, json.stderr);
	const parsed = JSON.parse(json.stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.signerKeyId, keyId);
	assert.equal(parsed.policy, 'require');
	assert.equal(parsed.app.name, 'busybox');

	/* Flip one artifact byte in the tarball and verify again. */
	const at = fs.readFileSync(tar).indexOf(WASM_BYTES);
	const bytes = Buffer.from(fs.readFileSync(tar));
	bytes[at] ^= 0xff;
	const badTar = path.join(root, 'busybox-bad.tar');
	fs.writeFileSync(badTar, bytes);
	const bad = runCli(['verify', badTar, '--trust-dir', trust]);
	assert.equal(bad.status, 1, bad.stdout);
	assert.match(bad.stdout, /-EBADMSG/);

	/* Signing the same directory twice is byte-identical. */
	const second = path.join(root, 'busybox2.tar');
	assert.equal(runCli(['sign', pkgDir, '--key', path.join(keys, 'c6app-signing.pem'),
		'--out', second]).status, 0);
	assert.deepEqual(fs.readFileSync(second), fs.readFileSync(tar));
});

test('CLI: exit codes — usage is 2, missing key/trust material is 3', () => {
	assert.equal(runCli([]).status, 0);
	assert.equal(runCli(['bogus-command']).status, 2);
	assert.equal(runCli(['verify', 'x.tar']).status, 2);
	assert.equal(runCli(['verify']).status, 2);
	assert.equal(runCli(['keygen']).status, 2);
	assert.equal(runCli(['sign', '/nonexistent-pkg-dir', '--key', 'k.pem']).status, 2);
	assert.equal(runCli(['keygen', '--out', tmp('noc'), '--alg', 'rsa2048']).status, 3);
	assert.equal(runCli(['id', '--key', '/nonexistent.pem']).status, 3);

	/* A verify without a trust dir under `require` is a material error. */
	const pkgTar = path.join(tmp('cli-code'), 'p.tar');
	fs.writeFileSync(pkgTar, signedTar());
	assert.equal(runCli(['verify', pkgTar]).status, 3);
	assert.equal(runCli(['verify', pkgTar, '--trust-dir', '/nonexistent-trust']).status, 3);
	assert.equal(runCli(['verify', pkgTar, '--trust-dir', tmp('t'), '--policy', 'nope']).status, 2);

	/* Keygen refuses to clobber an existing key without --force. */
	const keys = tmp('cli-force');
	assert.equal(runCli(['keygen', '--out', keys]).status, 0);
	assert.equal(runCli(['keygen', '--out', keys]).status, 3);
	assert.equal(runCli(['keygen', '--out', keys, '--force']).status, 0);
});

test('CLI: allow-unsigned installs the unsigned package as insecure', () => {
	const root = tmp('cli-dev');
	const tar = path.join(root, 'unsigned.tar');
	fs.writeFileSync(tar, packPackage(baseManifest(), baseFiles()));
	const trust = path.join(root, 'trust.d');
	fs.mkdirSync(trust, { recursive: true });

	const required = runCli(['verify', tar, '--trust-dir', trust, '--policy', 'require']);
	assert.equal(required.status, 1);
	assert.match(required.stdout, /-ENOSIG/);

	const dev = runCli(['verify', tar, '--trust-dir', trust, '--policy', 'allow-unsigned', '--json']);
	assert.equal(dev.status, 0, dev.stderr);
	const parsed = JSON.parse(dev.stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.insecure, true);
	assert.ok(parsed.reasons.some((r) => r.includes('-ENOSIG')));

	const strict = runCli(['verify', tar, '--trust-dir', trust, '--policy', 'strict']);
	assert.equal(strict.status, 1);
	assert.match(strict.stdout, /-ENOSIG/);
});

test('CLI: trust revoke turns a green verify red; remove deletes the anchor', () => {
	const root = tmp('cli-trust');
	const keys = path.join(root, 'keys');
	assert.equal(runCli(['keygen', '--out', keys]).status, 0);
	const keyId = (/keyId ([0-9a-f]{32})/.exec(runCli(['id', '--key', path.join(keys, 'c6app-signing.pem')]).stdout))[1];
	const trust = path.join(root, 'trust.d');
	fs.mkdirSync(trust, { recursive: true });
	assert.equal(runCli(['trust', 'add', trust, path.join(keys, 'c6app-signing.pub')]).status, 0);

	const tar = path.join(root, 'p.tar');
	const pkgDir = writePackageDir(path.join(root, 'pkg'), baseManifest());
	assert.equal(runCli(['sign', pkgDir, '--key', path.join(keys, 'c6app-signing.pem'), '--out', tar]).status, 0);
	assert.equal(runCli(['verify', tar, '--trust-dir', trust]).status, 0);

	/* revoke lives in the sibling revoked.d, like /etc/c6os/revoked.d. */
	const revoke = runCli(['trust', 'revoke', trust, keyId]);
	assert.equal(revoke.status, 0, revoke.stderr);
	assert.ok(fs.existsSync(path.join(path.dirname(trust), 'revoked.d', keyId)));
	assert.equal(runCli(['verify', tar, '--trust-dir', trust]).status, 1);
	const list = JSON.parse(runCli(['trust', 'list', trust, '--json']).stdout);
	assert.equal(list.keys[0].revoked, true);

	assert.equal(runCli(['trust', 'revoke', trust, keyId, '--undo']).status, 0);
	assert.equal(runCli(['verify', tar, '--trust-dir', trust]).status, 0);

	assert.equal(runCli(['trust', 'remove', trust, keyId]).status, 0);
	assert.equal(runCli(['verify', tar, '--trust-dir', trust]).status, 1);
	assert.equal(runCli(['trust', 'remove', trust, keyId]).status, 3);
});

test('CLI: verify --tofu-seen pins the signer and gates a key rotation', () => {
	const root = tmp('cli-tofu');
	const seen = path.join(root, 'validation', 'seen');
	const trust = path.join(root, 'trust.d');
	fs.mkdirSync(trust, { recursive: true });
	fs.writeFileSync(trustKeyPath(trust, A.keyId), formatTrustKey(A.rawPublicKey, { keyId: A.keyId, alg: A.alg }));
	fs.writeFileSync(trustKeyPath(trust, B.keyId), formatTrustKey(B.rawPublicKey, { keyId: B.keyId, alg: B.alg }));

	const tarA = path.join(root, 'a.tar');
	const pkgDir = writePackageDir(path.join(root, 'pkg'), baseManifest());
	const keyA = path.join(root, 'a.pem');
	const keyB = path.join(root, 'b.pem');
	fs.writeFileSync(keyA, A.privateKeyPem);
	fs.writeFileSync(keyB, B.privateKeyPem);
	assert.equal(runCli(['sign', pkgDir, '--key', keyA, '--out', tarA]).status, 0);

	const first = runCli(['verify', tarA, '--trust-dir', trust, '--tofu-seen', seen, '--json']);
	assert.equal(first.status, 0, first.stderr);
	assert.equal(JSON.parse(first.stdout).tofu.status, 'first');

	const again = runCli(['verify', tarA, '--trust-dir', trust, '--tofu-seen', seen, '--json']);
	assert.equal(again.status, 0);
	assert.equal(JSON.parse(again.stdout).tofu.status, 'same');

	const tarB = path.join(root, 'b.tar');
	assert.equal(runCli(['sign', pkgDir, '--key', keyB, '--out', tarB]).status, 0);
	const rotated = runCli(['verify', tarB, '--trust-dir', trust, '--tofu-seen', seen]);
	assert.equal(rotated.status, 1, rotated.stdout);
	assert.match(rotated.stdout, /-EKEYREJECTED/);
	assert.match(rotated.stdout, /rotation/);

	const confirmed = runCli(['verify', tarB, '--trust-dir', trust, '--tofu-seen', seen, '--tofu-confirm', '--json']);
	assert.equal(confirmed.status, 0, confirmed.stderr);
	assert.equal(JSON.parse(confirmed.stdout).tofu.status, 'rotation');
});

test('CLI: sign --tar re-signs byte-identically; hash mismatch is rejected', () => {
	const root = tmp('cli-tar');
	const keys = path.join(root, 'keys');
	assert.equal(runCli(['keygen', '--out', keys]).status, 0);
	const key = path.join(keys, 'c6app-signing.pem');
	const pkgDir = writePackageDir(path.join(root, 'pkg'), baseManifest());
	const tar = path.join(root, 'p.tar');
	assert.equal(runCli(['sign', pkgDir, '--key', key, '--out', tar]).status, 0);

	const resigned = path.join(root, 'p.resigned.tar');
	assert.equal(runCli(['sign', '--tar', tar, '--key', key, '--out', resigned]).status, 0);
	assert.deepEqual(fs.readFileSync(resigned), fs.readFileSync(tar), 're-signing must be byte-identical');

	/* A manifest that misdescribes its bytes must not be signed... */
	const badDir = writePackageDir(path.join(root, 'bad'), { ...baseManifest() });
	fs.writeFileSync(path.join(badDir, 'bin', 'busybox'), 'swapped bytes, wrong size\n');
	const mismatch = runCli(['sign', badDir, '--key', key, '--out', path.join(root, 'bad.tar')]);
	assert.equal(mismatch.status, 1, mismatch.stdout + mismatch.stderr);
	assert.match(mismatch.stdout || mismatch.stderr, /size|sha256/);

	/* ...unless --update-hashes explicitly adopts them. */
	const adopted = path.join(root, 'adopted.tar');
	const adopt = runCli(['sign', badDir, '--key', key, '--update-hashes', '--out', adopted]);
	assert.equal(adopt.status, 0, adopt.stderr);
	const verified = runCli(['verify', adopted, '--policy', 'allow-unsigned']);
	assert.equal(verified.status, 0, verified.stdout);
});

/* ------------------------------------------------------------------------- */
/* real packer if it lands; otherwise the in-test packer is the real thing    */
/* ------------------------------------------------------------------------- */

test('sign -> verify on a c6os-app/1 tarball built by mkpkg (or the in-test packer)', () => {
	const root = tmp('mkpkg');
	const pkgDir = writePackageDir(path.join(root, 'src'), baseManifest());
	const tar = path.join(root, 'busybox.tar');
	let builtBy = 'in-test packer';

	if (fs.existsSync(MKPKG)) {
		const r = spawnSync(process.execPath, [MKPKG, pkgDir, '--out', tar], { encoding: 'utf8' });
		if (r.status === 0 && fs.existsSync(tar) && fs.readFileSync(tar).subarray(257, 262).toString('latin1') === 'ustar') {
			builtBy = 'tools/guest-installer/mkpkg.mjs';
		}
	}
	if (builtBy === 'in-test packer') fs.writeFileSync(tar, packPackage(baseManifest(), baseFiles()));

	const keys = path.join(root, 'keys');
	assert.equal(runCli(['keygen', '--out', keys]).status, 0);
	const trust = path.join(root, 'trust.d');
	fs.mkdirSync(trust, { recursive: true });
	assert.equal(runCli(['trust', 'add', trust, path.join(keys, 'c6app-signing.pub')]).status, 0);
	const signedTar = path.join(root, 'busybox.signed.tar');
	/* Sign the directory bytes (the manifest in the tar must describe them). */
	const sign = runCli(['sign', pkgDir, '--key', path.join(keys, 'c6app-signing.pem'),
		'--role', 'publisher', '--out', signedTar]);
	assert.equal(sign.status, 0, sign.stderr);
	const result = runCli(['verify', signedTar, '--trust-dir', trust, '--json']);
	assert.equal(result.status, 0, `${builtBy}: ${result.stdout}\n${result.stderr}`);
	const parsed = JSON.parse(result.stdout);
	assert.equal(parsed.ok, true, builtBy);
	assert.equal(parsed.policy, 'require');
	assert.equal(parsed.artifacts.ok, true, builtBy);
	assert.equal(parsed.artifacts.artifacts.length, 2);
	assert.match(parsed.digest, /^[0-9a-f]{64}$/);
	/* The signed manifest's digest survives the pack/parse round trip. */
	const fromTar = readPackage(fs.readFileSync(signedTar));
	const digestAgain = manifestDigest(JSON.parse(fromTar.manifestText));
	assert.equal(parsed.digest, digestAgain);
});

/* ------------------------------------------------------------------------- */
/* library surface used by the next integration                              */
/* ------------------------------------------------------------------------- */

test('verifyPackage is exported and self-contained (what the installer calls)', () => {
	assert.equal(typeof verifyPackage, 'function');
	const { dir } = trustDirFor([A]);
	const result = verifyPackage(signedTar(), { trustDir: dir, policy: 'require' });
	assert.equal(result.ok, true);
	assert.equal(typeof result.digest, 'string');
	assert.equal(result.manifest.format, 'c6os-app/1');
	assert.equal(result.container, 'tar');
	/* The schema rules the installer relies on are enforced by verifyPackage. */
	const badFormat = verifyPackage(packPackage(baseManifest({ format: 'c6os-app/2' }), baseFiles()),
		{ trustDir: dir });
	assert.equal(badFormat.ok, false);
	assert.equal(badFormat.code, ERR.EBADMSG);
	assert.ok(badFormat.reasons.some((r) => r.includes('c6os-app/1')));
});

test('readPackage tolerates the bare manifest form and keeps signatures', () => {
	const signed = signedManifest([A]);
	const pkg = readPackage(Buffer.from(JSON.stringify(signed)));
	assert.equal(pkg.container, 'json');
	assert.equal(JSON.parse(pkg.manifestText).signatures.length, 1);
	const { dir } = trustDirFor([A]);
	assert.equal(verifyManifest(JSON.parse(pkg.manifestText), { trustDir: dir }).ok, true);
});

test('signManifest rejects roles/keys it cannot represent and malformed artifacts', () => {
	assert.throws(() => signManifest(baseManifest(), A.privateKeyPem, { role: 'root' }), /unknown role/);
	const malformed = baseManifest();
	delete malformed.artifacts[2 - 2].sha256;
	assert.throws(() => manifestDigest(malformed), /sha256 is missing/);
	const piped = baseManifest();
	piped.artifacts[1].path = '/bin/a|b';
	assert.throws(() => manifestDigest(piped), /\|/);
});
