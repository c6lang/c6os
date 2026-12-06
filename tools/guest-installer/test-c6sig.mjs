#!/usr/bin/env node
/*
 * test-c6sig.mjs — conformance matrix for the C c6os-app verifier
 * (tools/guest-installer/{c6sig.c,c6os-verify.c}).
 *
 * This suite is deliberately independent of the Node signer implementation:
 * it builds packages, keys and signatures with node:crypto and computes the
 * canonical digest from the prose in docs/c6os-wasm-linux-app.md §8.1 /
 * SIGNING.md §3.  When tools/c6app-manifest.mjs is present (the signing patch)
 * it is imported as well and every digest is cross-checked against it, so the
 * two canonicalisers must agree byte for byte or this file fails.
 *
 * The C side is compiled from source into a temp dir with the same flags the
 * Makefile uses (`-std=c11 -O2 -Wall -Wextra -Werror`), so `-Werror` clean-ness
 * is part of the test, not a separate incantation.
 *
 *   node --test tools/guest-installer/test-c6sig.mjs
 *   node tools/guest-installer/test-c6sig.mjs          (same thing, TAP out)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CC = process.env.CC || 'cc';

/* The Node-side library, when this tree also carries the signing patch. */
let nodeLib = null;
try {
	nodeLib = await import(new URL('../c6app-manifest.mjs', import.meta.url).href);
} catch {
	nodeLib = null;
}

/* ------------------------------------------------------------------------- */
/* canonical JSON + manifest digest (§8.1), straight from SIGNING.md §2/§3   */
/* ------------------------------------------------------------------------- */

const byteCompare = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function canon(value) {
	if (value === null) return 'null';
	switch (typeof value) {
		case 'boolean': return value ? 'true' : 'false';
		case 'string': return JSON.stringify(value);
		case 'number': return JSON.stringify(value); /* shortest round-trip */
		case 'object': break;
		default: throw new Error(`not JSON: ${typeof value}`);
	}
	if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
	const keys = Object.keys(value).sort(byteCompare);
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}`;
}

function withoutSignatures(manifest) {
	const copy = {};
	for (const k of Object.keys(manifest)) if (k !== 'signatures') copy[k] = manifest[k];
	return copy;
}

function canonicalText(manifest) {
	return canon(withoutSignatures(manifest));
}

function digestPreimage(manifest) {
	const m = withoutSignatures(manifest);
	const c = Buffer.from(canon(m), 'utf8');
	const artifacts = Array.isArray(m.artifacts) ? m.artifacts : [];
	const parts = [
		Buffer.from('c6os-app/1:manifest-digest\n', 'utf8'),
		Buffer.from(`manifest ${c.length}\n`, 'utf8'),
		c,
		Buffer.from(`artifacts ${artifacts.length}\n`, 'utf8'),
	];
	for (const a of artifacts) {
		parts.push(Buffer.from(`artifact ${a.format}|${a.path}|${a.sha256}|${a.size}\n`, 'utf8'));
	}
	return Buffer.concat(parts);
}

function manifestDigestBytes(manifest) {
	return crypto.createHash('sha256').update(digestPreimage(manifest)).digest();
}

const sha256hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/* ------------------------------------------------------------------------- */
/* tar writer (deterministic ustar, manifest.json first) and keys            */
/* ------------------------------------------------------------------------- */

function tarHeader(name, size) {
	assert.ok(Buffer.byteLength(name) <= 100, `tar member name too long: ${name}`);
	const h = Buffer.alloc(512);
	const octal = (v, off, len) => h.write(v.toString(8).padStart(len - 1, '0') + '\0', off, len, 'latin1');
	h.write(name, 0, 100, 'latin1');
	octal(0o644, 100, 8);
	octal(0, 108, 8);
	octal(0, 116, 8);
	octal(size, 124, 12);
	octal(0, 136, 12);
	h.write('        ', 148, 8, 'latin1');
	h.write('0', 156, 1, 'latin1');
	h.write('ustar\0', 257, 6, 'latin1');
	h.write('00', 263, 2, 'latin1');
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += h[i];
	h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
	return h;
}

function tarBytes(members) {
	const parts = [];
	for (const m of members) {
		const data = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data, 'utf8');
		parts.push(tarHeader(m.name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

function newKey(role = 'publisher') {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
	const der = publicKey.export({ type: 'spki', format: 'der' });
	const raw = der.subarray(der.length - 32);
	const keyId = sha256hex(raw).slice(0, 32);
	return { publicKey, privateKey, raw, keyId, role };
}

function trustFile(key) {
	const id = key.keyId || key.keyIdFromRaw;
	return `# c6os trust anchor ${id} (ed25519)\n${key.raw.toString('base64')}\n`;
}

function writeTrustDir(dir, keys) {
	fs.mkdirSync(dir, { recursive: true });
	for (const k of keys) fs.writeFileSync(path.join(dir, `${k.keyId}.pub`), trustFile(k));
	return dir;
}

function writeRevokedDir(dir, keys) {
	fs.mkdirSync(dir, { recursive: true });
	for (const k of keys) fs.writeFileSync(path.join(dir, k.keyId), '');
	return dir;
}

/* ------------------------------------------------------------------------- */
/* package fixture builder                                                   */
/* ------------------------------------------------------------------------- */

const DEFAULT_APP = {
	name: 'demo',
	version: '1.0',
	abi: 'c6os-linux/1',
	entry: '/bin/demo',
	needs: [],
};

/**
 * Build a signed-or-not package.  Returns every intermediate form so a test can
 * tamper with exactly one thing.
 */
function makePackage({
	app = DEFAULT_APP,
	artifacts = [{ format: 'x64', path: '/bin/demo', data: Buffer.from('demo\n') }],
	extra = {},
	signers = [],
	manifestText = null,
	memberNameFor = (p) => p.replace(/^\/+/, ''),
	name = 'manifest.json',
} = {}) {
	const arts = artifacts.map((a) => {
		const data = Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data, 'utf8');
		return { ...a, data, sha256: sha256hex(data), size: data.length };
	});
	const manifest = {
		format: 'c6os-app/1',
		app,
		artifacts: arts.map((a) => {
			const out = { format: a.format, path: a.path, sha256: a.sha256, size: a.size };
			if (a.module) out.module = a.module;
			return out;
		}),
		install: { modulesDir: '/usr/lib/c6os-modules', links: [] },
		...extra,
	};
	if (signers.length) {
		const digest = manifestDigestBytes(manifest);
		manifest.signatures = signers.map((k) => ({
			alg: 'ed25519',
			keyId: k.keyId,
			sig: crypto.sign(null, digest, k.privateKey).toString('base64'),
			role: k.role || 'publisher',
		}));
	}
	const text = manifestText ?? `${JSON.stringify(manifest, null, 2)}\n`;
	const members = [
		{ name, data: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8') },
		...arts.map((a) => ({ name: memberNameFor(a.path), data: a.data })),
	];
	return { manifest, text, members, bytes: tarBytes(members), artifacts: arts };
}

/* ------------------------------------------------------------------------- */
/* C build + CLI driver                                                      */
/* ------------------------------------------------------------------------- */

let TMP = null;
let BIN = null;

before(() => {
	TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c6sig-'));
	BIN = path.join(TMP, 'c6os-verify');
	const r = spawnSync(CC, [
		'-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
		'-o', BIN,
		path.join(HERE, 'c6os-verify.c'),
		path.join(HERE, 'c6sig.c'),
	], { encoding: 'utf8' });
	assert.equal(r.status, 0,
		`cc failed to build the C verifier with -Werror:\n${r.stderr || r.stdout}`);
});

after(() => {
	if (TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function tmpFile(name, bytes) {
	counter += 1;
	const p = path.join(TMP, `${counter}-${name}`);
	fs.writeFileSync(p, bytes);
	return p;
}

function run(args) {
	const r = spawnSync(BIN, args, { encoding: 'utf8' });
	let json = null;
	const line = (r.stdout || '').trim().split('\n').pop();
	if (line && line.startsWith('{')) {
		try {
			json = JSON.parse(line);
		} catch {
			json = null;
		}
	}
	return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
}

/** Verify one package file with the CLI; returns the parsed --json result. */
function verify(pkg, { trustDir = null, revokedDir = null, policy = 'require' } = {}) {
	const file = Buffer.isBuffer(pkg) ? tmpFile('pkg.tar', pkg) : pkg;
	const args = [file];
	if (trustDir) args.push('--trust-dir', trustDir);
	if (revokedDir) args.push('--revoked-dir', revokedDir);
	args.push('--policy', policy, '--json');
	return run(args);
}

const CODE_EXIT = { '-EKEYREJECTED': 1, '-ENOSIG': 1, '-EBADMSG': 1, '-ENOTSUP': 1 };
function expectCode(res, code) {
	assert.equal(res.json?.code ?? null, code,
		`expected ${code}, got ${res.json?.code} (exit ${res.status}, ${res.stdout}${res.stderr})`);
	assert.equal(res.status, CODE_EXIT[code], `exit code for ${code}`);
}

/* ------------------------------------------------------------------------- */
/* fixtures shared by several tests                                          */
/* ------------------------------------------------------------------------- */

function signedFixture(opts = {}) {
	const key = opts.key || newKey();
	const pkg = makePackage({ ...opts, signers: opts.signers || [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-${key.keyId}`), [key]);
	return { key, pkg, trustDir, file: tmpFile('pkg.tar', pkg.bytes) };
}

/* ------------------------------------------------------------------------- */
/* 1. the fixed vector from SIGNING.md §3                                    */
/* ------------------------------------------------------------------------- */

const VECTOR_MANIFEST_TEXT = `{
  "format": "c6os-app/1",
  "app": { "name": "demo", "version": "1.0", "abi": "c6os-linux/1",
           "entry": "/bin/demo", "needs": [] },
  "artifacts": [
    { "format": "x64", "path": "/bin/demo",
      "sha256": "eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604",
      "size": 5 }
  ],
  "install": { "links": [], "modulesDir": "/usr/lib/c6os-modules" },
  "signatures": [
    { "alg": "ed25519", "keyId": "ed7e593170381f511c47319ab444a36d",
      "sig": "uVTlmKrrAQS/wOwmzhS4O4c+uz3yx/Q1ZTs49D9gnXcFGK81ynJ5PERm2bl4BksHPP1iRbhvpBeLC81iYSHCCA==",
      "role": "publisher" }
  ]
}
`;
const VECTOR_CANONICAL = '{"app":{"abi":"c6os-linux/1","entry":"/bin/demo","name":"demo","needs":[],"version":"1.0"},"artifacts":[{"format":"x64","path":"/bin/demo","sha256":"eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604","size":5}],"format":"c6os-app/1","install":{"links":[],"modulesDir":"/usr/lib/c6os-modules"}}';
const VECTOR_DIGEST = '90a6649d3f20aaccd117056c906e61a7931e5f85ff59c5652a2d595acc60b013';
const VECTOR_PUB_B64 = 't85fPmEMMkrppFynDTN/JLSSEfuZ7nW9aBk9S7Sb3QU=';
const VECTOR_KEY_ID = 'ed7e593170381f511c47319ab444a36d';

test('SIGNING.md §3 vector: canonical bytes + digest + signature', () => {
	const raw = Buffer.from(VECTOR_PUB_B64, 'base64');
	assert.equal(raw.length, 32);
	assert.equal(sha256hex(raw).slice(0, 32), VECTOR_KEY_ID);
	const trustDir = fs.mkdtempSync(path.join(TMP, 'trust-vector-'));
	fs.writeFileSync(path.join(trustDir, `${VECTOR_KEY_ID}.pub`), `# vector\n${VECTOR_PUB_B64}\n`);

	/* bare manifest: canonical text is reported, no artifact bytes exist */
	const bare = tmpFile('manifest.json', Buffer.from(VECTOR_MANIFEST_TEXT, 'utf8'));
	const res = verify(bare, { trustDir });
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(res.json.ok, true);
	assert.equal(res.json.digest, VECTOR_DIGEST);
	assert.equal(res.json.canonical, VECTOR_CANONICAL, 'C canonical bytes must match the vector');
	assert.equal(res.json.signerKeyId, VECTOR_KEY_ID);
	assert.equal(res.json.signerRole, 'publisher');
	assert.equal(res.json.signerAlg, 'ed25519');

	/* and the tarball form, with the real artifact bytes */
	const tar = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(VECTOR_MANIFEST_TEXT, 'utf8') },
		{ name: 'bin/demo', data: Buffer.from('demo\n') },
	]);
	const ok = verify(tar, { trustDir });
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
	assert.equal(ok.json.digest, VECTOR_DIGEST);

	/* the same vector digest must be what the Node implementation computes */
	assert.equal(manifestDigestBytes(JSON.parse(VECTOR_MANIFEST_TEXT)).toString('hex'), VECTOR_DIGEST);
	if (nodeLib) {
		assert.equal(nodeLib.manifestDigest(JSON.parse(VECTOR_MANIFEST_TEXT)), VECTOR_DIGEST);
		assert.equal(nodeLib.canonicalize(JSON.parse(VECTOR_MANIFEST_TEXT)), VECTOR_CANONICAL);
	}
});

/* ------------------------------------------------------------------------- */
/* 2. happy path                                                             */
/* ------------------------------------------------------------------------- */

test('a signed, trusted package verifies under require/strict/allow-unsigned', () => {
	const { pkg, key, trustDir, file } = signedFixture();
	for (const policy of ['require', 'strict', 'allow-unsigned']) {
		const res = verify(file, { trustDir, policy });
		assert.equal(res.status, 0, `${policy}: ${res.stdout}${res.stderr}`);
		assert.equal(res.json.ok, true, policy);
		assert.equal(res.json.code, null, policy);
		assert.equal(res.json.digest, manifestDigestBytes(pkg.manifest).toString('hex'));
		assert.equal(res.json.signerKeyId, key.keyId);
		assert.equal(res.json.signerRole, 'publisher');
		assert.equal(res.json.insecure, false);
		assert.equal(res.json.verified, true);
		assert.equal(res.json.artifacts, 1);
		assert.equal(res.json.app.name, 'demo');
	}
});

test('whitespace/indentation-only manifest reformat still verifies', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-${key.keyId}`), [key]);
	/* pretty-print with different indentation and no trailing newline */
	const reformatted = `${JSON.stringify(pkg.manifest, null, '\t')}`;
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(reformatted, 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	assert.equal(res.status, 0, res.stdout + res.stderr);
});

test('unsorted keys still verify (canonicalisation sorts by UTF-8 bytes)', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-${key.keyId}`), [key]);
	/* emit every object with its keys in reverse byte order */
	const reversed = (v) => {
		if (v === null || typeof v !== 'object') return JSON.stringify(v);
		if (Array.isArray(v)) return `[${v.map(reversed).join(',')}]`;
		const keys = Object.keys(v).sort(byteCompare).reverse();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${reversed(v[k])}`).join(',')}}`;
	};
	const text = reversed(pkg.manifest);
	assert.notEqual(text, canonicalText(pkg.manifest), 'fixture really is unsorted');
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(text, 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(res.json.digest, manifestDigestBytes(pkg.manifest).toString('hex'));
});

test('duplicate keys: last value wins, like JSON.parse', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-${key.keyId}`), [key]);
	/* same semantic manifest, but `version` appears twice: the stale 0.0 first */
	const dup = `{"format":"c6os-app/1","app":{"name":"demo","version":"0.0","version":"1.0",` +
		`"abi":"c6os-linux/1","entry":"/bin/demo","needs":[]},` +
		`"artifacts":[{"format":"x64","path":"/bin/demo","sha256":"${pkg.artifacts[0].sha256}",` +
		`"size":${pkg.artifacts[0].size}}],` +
		`"install":{"links":[],"modulesDir":"/usr/lib/c6os-modules"},` +
		`"signatures":${JSON.stringify(pkg.manifest.signatures)}}`;
	assert.equal(JSON.parse(dup).app.version, '1.0');
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(dup, 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	assert.equal(res.status, 0, res.stdout + res.stderr);
});

/* ------------------------------------------------------------------------- */
/* 3. tamper matrix                                                          */
/* ------------------------------------------------------------------------- */

test('one-byte manifest change is rejected with -EKEYREJECTED', () => {
	const { pkg, trustDir } = signedFixture();
	const tampered = pkg.text.replace('"version": "1.0"', '"version": "1.1"');
	assert.notEqual(tampered, pkg.text);
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(tampered, 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EKEYREJECTED');
	assert.match(res.json.reason, /keyId=/);
	assert.match(res.json.reason, /alg=ed25519/);
});

test('one-byte artifact change is rejected with -EBADMSG and names the path', () => {
	const { pkg, trustDir } = signedFixture();
	const blob = Buffer.from(pkg.artifacts[0].data);
	blob[0] ^= 0x01;
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(pkg.text, 'utf8') },
		{ name: 'bin/demo', data: blob },
	]);
	for (const policy of ['require', 'allow-unsigned', 'strict']) {
		const res = verify(bytes, { trustDir, policy });
		expectCode(res, '-EBADMSG');
		assert.match(res.json.reason, /\/bin\/demo/);
	}
});

test('wrong key (same keyId, different signature) is -EKEYREJECTED', () => {
	const a = newKey();
	const b = newKey();
	const pkg = makePackage({ signers: [a] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-wrong-${a.keyId}`), [a, b]);
	/* re-sign with b but keep a's keyId: the anchor is found, the sig is not a's */
	pkg.manifest.signatures[0].sig = crypto
		.sign(null, manifestDigestBytes(pkg.manifest), b.privateKey)
		.toString('base64');
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(JSON.stringify(pkg.manifest), 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EKEYREJECTED');
	assert.match(res.json.reason, /does not verify/);
});

test('unknown keyId is -EKEYREJECTED (not in the trust store)', () => {
	const key = newKey();
	const ghost = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-ghost-${key.keyId}`), [key]);
	pkg.manifest.signatures[0].keyId = ghost.keyId;
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(JSON.stringify(pkg.manifest), 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EKEYREJECTED');
	assert.match(res.json.reason, /not in the trust store/);
	assert.ok(res.json.reason.includes(ghost.keyId));
});

test('revoked keyId is -EKEYREJECTED under every policy', () => {
	const { key, pkg, trustDir, file } = signedFixture();
	const revoked = writeRevokedDir(path.join(TMP, `revoked-${key.keyId}`), [key]);
	for (const policy of ['require', 'allow-unsigned', 'strict']) {
		const res = verify(file, { trustDir, revokedDir: revoked, policy });
		expectCode(res, '-EKEYREJECTED');
		assert.match(res.json.reason, /revoked/);
	}
	/* explicit --revoked-dir naming the same key elsewhere must not matter */
	const other = writeRevokedDir(path.join(TMP, `revoked-empty-${key.keyId}`), []);
	const ok = verify(file, { trustDir, revokedDir: other, policy: 'require' });
	assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

test('missing signature: require -> -ENOSIG, allow-unsigned -> insecure, strict -> -ENOSIG', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-nosig-${key.keyId}`), [key]);
	const file = tmpFile('unsigned.tar', pkg.bytes);

	const req = verify(file, { trustDir, policy: 'require' });
	expectCode(req, '-ENOSIG');

	const strict = verify(file, { trustDir, policy: 'strict' });
	expectCode(strict, '-ENOSIG');

	const dev = verify(file, { trustDir, policy: 'allow-unsigned' });
	assert.equal(dev.status, 0, dev.stdout + dev.stderr);
	assert.equal(dev.json.code, null);
	assert.equal(dev.json.insecure, true, 'allow-unsigned must be recorded insecure');
	assert.equal(dev.json.verified, false, 'allow-unsigned must not claim verified');
});

test('a signature entry that is not base64 is -EBADMSG', () => {
	const { pkg, trustDir } = signedFixture();
	pkg.manifest.signatures[0].sig = 'not base64 !!!';
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(JSON.stringify(pkg.manifest), 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EBADMSG');
});

test('strict rejects a repository-only signature; require accepts it', () => {
	const key = newKey('repository');
	const pkg = makePackage({ signers: [{ ...key, role: 'repository' }] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-repo-${key.keyId}`), [key]);
	const file = tmpFile('repo.tar', pkg.bytes);
	const req = verify(file, { trustDir, policy: 'require' });
	assert.equal(req.status, 0, req.stdout + req.stderr);
	const strict = verify(file, { trustDir, policy: 'strict' });
	expectCode(strict, '-EKEYREJECTED');
	assert.match(strict.json.reason, /publisher/);
});

test('an untrusted extra signature is tolerated by require, rejected by strict', () => {
	const trusted = newKey();
	const stranger = newKey();
	const pkg = makePackage({ signers: [trusted, stranger] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-extra-${trusted.keyId}`), [trusted]);
	const file = tmpFile('extra.tar', pkg.bytes);
	const req = verify(file, { trustDir, policy: 'require' });
	assert.equal(req.status, 0, req.stdout + req.stderr);
	assert.equal(req.json.signerKeyId, trusted.keyId);
	const strict = verify(file, { trustDir, policy: 'strict' });
	expectCode(strict, '-EKEYREJECTED');
});

/* ------------------------------------------------------------------------- */
/* 4. container-level failures                                               */
/* ------------------------------------------------------------------------- */

test('truncated tar is -EBADMSG', () => {
	const { pkg, trustDir } = signedFixture();
	assert.ok(pkg.bytes.length > 700);
	const truncated = pkg.bytes.subarray(0, 700);
	const res = verify(truncated, { trustDir });
	expectCode(res, '-EBADMSG');
});

test('non-UTF8 manifest bytes are -EBADMSG', () => {
	const { pkg, trustDir } = signedFixture();
	const bad = Buffer.from(pkg.text, 'utf8');
	const at = bad.indexOf('"demo"');
	assert.ok(at > 0);
	bad[at + 2] = 0xff; /* inside the app.name string */
	const bytes = tarBytes([
		{ name: 'manifest.json', data: bad },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EBADMSG');
	assert.match(res.json.reason, /UTF-8/);
});

test('tar whose first member is not manifest.json is -EBADMSG', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-first-${key.keyId}`), [key]);
	const bytes = tarBytes([
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
		{ name: 'manifest.json', data: Buffer.from(pkg.text, 'utf8') },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EBADMSG');
	assert.match(res.json.reason, /manifest\.json/);
});

test('a PAX tar is -ENOTSUP', () => {
	const { pkg, trustDir } = signedFixture();
	const pax = tarHeader('PaxHeaders/manifest.json', 0);
	pax[156] = 'x'.charCodeAt(0);
	/* recompute the checksum after changing the type byte */
	pax.write('        ', 148, 8, 'latin1');
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += pax[i];
	pax.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1');
	const bytes = Buffer.concat([
		pax,
		pkg.bytes,
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-ENOTSUP');
});

test('an unknown artifact format is -ENOTSUP', () => {
	const key = newKey();
	const pkg = makePackage({ signers: [key] });
	const trustDir = writeTrustDir(path.join(TMP, `trust-fmt-${key.keyId}`), [key]);
	pkg.manifest.artifacts[0].format = 'mips64';
	pkg.manifest.signatures = [{
		alg: 'ed25519',
		keyId: key.keyId,
		sig: crypto.sign(null, manifestDigestBytes(pkg.manifest), key.privateKey).toString('base64'),
		role: 'publisher',
	}];
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(JSON.stringify(pkg.manifest), 'utf8') },
		{ name: 'bin/demo', data: pkg.artifacts[0].data },
	]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-ENOTSUP');
	assert.match(res.json.reason, /mips64/);
});

test('a missing artifact blob is -EBADMSG', () => {
	const { pkg, trustDir } = signedFixture();
	const bytes = tarBytes([{ name: 'manifest.json', data: Buffer.from(pkg.text, 'utf8') }]);
	const res = verify(bytes, { trustDir });
	expectCode(res, '-EBADMSG');
	assert.match(res.json.reason, /missing from the package/);
});

/* ------------------------------------------------------------------------- */
/* 5. gzip container                                                         */
/* ------------------------------------------------------------------------- */

test('gzip-wrapped tar verifies (and a corrupt gzip is -EBADMSG)', () => {
	const { pkg, trustDir } = signedFixture();
	const gz = zlib.gzipSync(pkg.bytes);
	const res = verify(gz, { trustDir });
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(res.json.digest, manifestDigestBytes(pkg.manifest).toString('hex'));

	const broken = Buffer.from(gz);
	broken[broken.length - 8] ^= 0xff; /* flip a CRC byte */
	const bad = verify(broken, { trustDir });
	expectCode(bad, '-EBADMSG');
});

/* ------------------------------------------------------------------------- */
/* 6. canonical digest parity with the Node side (3 fixtures)                */
/* ------------------------------------------------------------------------- */

const PARITY_FIXTURES = [
	{
		name: 'signing-md-vector',
		manifest: JSON.parse(VECTOR_MANIFEST_TEXT),
	},
	{
		name: 'numbers-escapes-unicode',
		manifest: {
			format: 'c6os-app/1',
			app: { name: 'démo "quoted"', version: '1.0', abi: 'c6os-linux/1', entry: '/bin/demo', needs: [] },
			artifacts: [{ format: 'x64', path: '/bin/demo', sha256: 'eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604', size: 5 }],
			install: { modulesDir: '/usr/lib/c6os-modules', links: [] },
			probe: {
				z: 1e21, tiny: 1e-7, a: 6.0, negzero: -0, rate: 0.1,
				pi: 3.141592653589793, big: 67108864, neg: -1234.5,
				escaped: 'a\tb\nc"d\\e', unicode: 'héllo\u2028wörld',
				nested: { z: 1, a: [3, { y: 2, x: 1 }] },
			},
		},
	},
	{
		name: 'c6wasm-module-metadata',
		manifest: {
			format: 'c6os-app/1',
			app: { name: 'busybox', version: '1.36.1', abi: 'c6os-linux/1', entry: '/bin/busybox', needs: ['libc.c6wasm'] },
			artifacts: [
				{
					format: 'c6wasm', path: '/bin/busybox.c6wasm',
					module: { kind: 'program', soname: null, needed: ['libc.c6wasm'], memoryBytes: 67108864, tableSlots: 4096 },
					sha256: 'eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604', size: 5,
				},
				{ format: 'x64', path: '/bin/busybox', sha256: 'eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604', size: 5 },
			],
			install: { modulesDir: '/usr/lib/c6os-modules', links: ['/usr/bin/bb'] },
		},
	},
];

test('C digest equals the Node digest on 3 fixtures (and canonical text matches)', () => {
	for (const fixture of PARITY_FIXTURES) {
		const mine = manifestDigestBytes(fixture.manifest).toString('hex');
		const mineCanon = canonicalText(fixture.manifest);
		if (nodeLib) {
			assert.equal(nodeLib.manifestDigest(fixture.manifest), mine,
				`${fixture.name}: our own Node digest disagrees with tools/c6app-manifest.mjs`);
			assert.equal(nodeLib.canonicalize(fixture.manifest), mineCanon,
				`${fixture.name}: canonical bytes disagree with tools/c6app-manifest.mjs`);
		}
		/* a bare manifest reports both digest and canonical text */
		const file = tmpFile(`${fixture.name}.json`, Buffer.from(JSON.stringify(fixture.manifest, null, 2), 'utf8'));
		const res = verify(file, { policy: 'allow-unsigned' });
		assert.equal(res.json.digest, mine, `${fixture.name}: C digest ${res.json.digest} != Node ${mine}`);
		assert.equal(res.json.canonical, mineCanon, `${fixture.name}: C canonical bytes differ`);
	}
});

test('the digest binds every artifact field and the array order', () => {
	const base = PARITY_FIXTURES[2].manifest;
	const digestOf = (m) => manifestDigestBytes(m).toString('hex');
	const original = digestOf(base);

	const swaps = [
		(m) => { m.artifacts[0].path = '/bin/other.c6wasm'; },
		(m) => { m.artifacts[0].format = 'x64'; },
		(m) => { m.artifacts[0].size = 6; },
		(m) => { m.artifacts[0].module.kind = 'dso'; },
		(m) => { m.artifacts.reverse(); },
		(m) => { m.artifacts.push({ ...m.artifacts[0], path: '/bin/third' }); },
		(m) => { m.app.version = '1.36.2'; },
	];
	for (const mutate of swaps) {
		const copy = JSON.parse(JSON.stringify(base));
		mutate(copy);
		assert.notEqual(digestOf(copy), original, `digest did not move: ${mutate}`);
	}
});

/* ------------------------------------------------------------------------- */
/* 7. CLI contract                                                            */
/* ------------------------------------------------------------------------- */

test('CLI: exit codes 0/1/2/3 and the documented human output', () => {
	const { pkg, trustDir, file } = signedFixture();

	const ok = run([file, '--trust-dir', trustDir, '--policy', 'require']);
	assert.equal(ok.status, 0);
	assert.match(ok.stdout, /^ok require [0-9a-f]{64} keyId=[0-9a-f]{32}/);

	const human = run([file, '--trust-dir', trustDir]);
	assert.equal(human.status, 0, 'policy defaults to require');

	const rejected = run([file, '--trust-dir', trustDir, '--policy', 'strict', '--revoked-dir',
		writeRevokedDir(path.join(TMP, 'cli-revoked'), [])]);
	assert.equal(rejected.status, 0, rejected.stdout);

	const tampered = Buffer.from(pkg.bytes);
	const idx = tampered.indexOf(Buffer.from('demo\n'));
	assert.ok(idx > 0);
	tampered[idx] = 'D'.charCodeAt(0);
	const bad = run([tmpFile('cli-bad.tar', tampered), '--trust-dir', trustDir]);
	assert.equal(bad.status, 1);
	assert.match(bad.stdout, /^rejected -EBADMSG:/);

	assert.equal(run([]).status, 2, 'no package path is a usage error');
	assert.equal(run([file, '--policy', 'nope']).status, 2, 'unknown policy is a usage error');
	assert.equal(run([path.join(TMP, 'does-not-exist.tar')]).status, 3, 'unreadable package is exit 3');
	assert.equal(run(['--help']).status, 0);
});

test('CLI --json shape is stable for the installer', () => {
	const { file, trustDir, key } = signedFixture();
	const res = verify(file, { trustDir });
	const required = ['ok', 'code', 'reason', 'policy', 'digest', 'signerKeyId', 'signerRole',
		'signerAlg', 'insecure', 'verified', 'app', 'artifacts', 'signatures'];
	for (const field of required) assert.ok(field in res.json, `--json lost the ${field} field`);
	assert.equal(res.json.signatures, 1);
	assert.equal(res.json.signerKeyId, key.keyId);
	assert.equal(res.json.artifacts, 1);
	assert.equal(res.json.app.name, 'demo');
	assert.equal(res.json.app.version, '1.0');
});

/* ------------------------------------------------------------------------- */
/* 8. agreement with the Node verifier when it is present                    */
/* ------------------------------------------------------------------------- */

test('C and Node agree on the same tampered package (when tools/c6app-manifest.mjs exists)', (t) => {
	if (!nodeLib) {
		t.diagnostic('tools/c6app-manifest.mjs not in this tree; skipped the Node cross-check');
		return;
	}
	const { pkg, key, trustDir } = signedFixture();
	const blob = Buffer.from(pkg.artifacts[0].data);
	blob[1] ^= 0x02;
	const bytes = tarBytes([
		{ name: 'manifest.json', data: Buffer.from(pkg.text, 'utf8') },
		{ name: 'bin/demo', data: blob },
	]);
	const c = verify(bytes, { trustDir });
	const js = nodeLib.verifyPackage(bytes, { trustDir, policy: 'require' });
	assert.equal(c.status, 1);
	assert.equal(js.ok, false);
	assert.equal(c.json.code, js.code, 'the C and Node verifiers must agree on the error code');
	assert.ok(js.reasons[0].includes(key.keyId) || js.reasons[0].includes('/bin/demo'));
});