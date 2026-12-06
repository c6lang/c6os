#!/usr/bin/env node
/*
 * c6app-manifest.mjs — the shared c6app manifest layer: canonical form,
 * content digest, signatures, trust store/policy and artifact verification.
 *
 * Implements docs/c6os-wasm-linux-app.md §8 (signing, normative) on top of the
 * `c6os-app/1` container from §0.2.  Everything here is one implementation used
 * by `tools/c6app-sign.mjs` (CLI), the tests, and — via `verifyPackage` — the
 * installers that need to accept or reject a package before it touches disk.
 *
 * No dependencies (node:crypto, node:fs, node:path only), Node >= 20.
 *
 * §8.1 digest, byte-for-byte definition (also in SIGNING.md):
 *
 *   canonical(manifest) = JSON with keys sorted by their UTF-8 bytes, no
 *                         insignificant whitespace, UTF-8, numbers in the
 *                         shortest round-trip decimal, top-level `signatures`
 *                         removed.  Re-serializing the canonical text must be
 *                         byte-identical (§8.1's "two-pass" rule).
 *
 *   preimage = "c6os-app/1:manifest-digest\n"
 *              "manifest " <byte length of canonical> "\n" canonical
 *              "artifacts " <artifact count> "\n"
 *              for each artifact, in array order:
 *                "artifact " <format> "|" <path> "|" <sha256> "|" <size> "\n"
 *   digest   = sha256(preimage), 32 bytes; manifestDigest() returns lowercase hex.
 *
 *   The length prefix on `manifest` and the count prefix on the artifact lines
 *   make the preimage unambiguous; `format`/`path` are validated to exclude
 *   '|' and control characters so the '|'-joined fields cannot be re-split.
 *   The canonical manifest already carries every artifact's metadata (module
 *   block included), and the four-component lines bind exactly the fields §8.1
 *   names, so neither side can be changed without moving the digest.
 *
 * A signature entry (§8.2) is
 *   { "alg": "ed25519" | "ecdsa-p256-sha256",
 *     "keyId": <first 16 bytes of sha256(raw public key), hex>,
 *     "sig": <base64 of the signature over the 32 digest bytes>,
 *     "role": "publisher" | "repository" | "distro" }
 * and `signatures` is excluded from the digest, so signing is idempotent:
 * signing the same manifest twice yields the same entry and the same bytes.
 *
 * Error codes (§8.4): -ENOSIG (policy wants a signature, there is none),
 * -EKEYREJECTED (unknown/revoked key, bad signature, unsupported algorithm),
 * -EBADMSG (digest/size/format/manifest-byte mismatch), -ENOTSUP (unknown
 * artifact format, container form this reader cannot parse).
 */
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign as cryptoSign,
	verify as cryptoVerify,
} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_FORMAT = 'c6os-app/1';
export const MANIFEST_NAME = 'manifest.json';

/* §0.2: `x64 | c6wasm | arm64 | riscv64 …`; an unknown value must be rejected. */
export const KNOWN_ARTIFACT_FORMATS = ['x64', 'c6wasm', 'arm64', 'riscv64'];
export const KNOWN_MODULE_KINDS = ['program', 'dso'];
export const APP_ABI_RE = /^c6os-linux\/([0-9]+)$/;

export const POLICIES = ['require', 'allow-unsigned', 'strict'];
export const ROLES = ['publisher', 'repository', 'distro'];
export const ALGS = ['ed25519', 'ecdsa-p256-sha256'];

export const ERR = Object.freeze({
	ENOSIG: '-ENOSIG',
	EKEYREJECTED: '-EKEYREJECTED',
	EBADMSG: '-EBADMSG',
	ENOTSUP: '-ENOTSUP',
	EPOLICY: '-EPOLICY',
});

export const DIGEST_DOMAIN = `${PACKAGE_FORMAT}:manifest-digest`;

/* The first 16 bytes of sha256(raw public key): 32 lowercase hex characters. */
export const KEY_ID_RE = /^[0-9a-f]{32}$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

export class PackageError extends Error {
	constructor(message, code = ERR.EBADMSG) {
		super(message);
		this.name = 'PackageError';
		this.code = code;
	}
}

/* ------------------------------------------------------------------------- */
/* canonical JSON (§8.1)                                                     */
/* ------------------------------------------------------------------------- */

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.length > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;

const byteCompare = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

function writeCanonical(value, out, stack) {
	if (value === null) {
		out.push('null');
		return;
	}
	switch (typeof value) {
		case 'boolean':
			out.push(value ? 'true' : 'false');
			return;
		case 'string':
			/* JSON.stringify's escaping is minimal and deterministic (it is the
			 * one JSON decoder/encoder both sides of this contract share). */
			out.push(JSON.stringify(value));
			return;
		case 'number':
			if (!Number.isFinite(value)) {
				throw new PackageError(`canonicalize: ${value} is not a JSON number`);
			}
			/* JSON.stringify emits the shortest round-trip decimal, so 6.0,
			 * 6.00 and 6 all become "6"; -0 becomes "0". */
			out.push(JSON.stringify(value));
			return;
		case 'object':
			break;
		default:
			throw new PackageError(`canonicalize: ${typeof value} is not JSON`);
	}
	if (stack.has(value)) throw new PackageError('canonicalize: cyclic structure');
	stack.add(value);
	if (Array.isArray(value)) {
		out.push('[');
		value.forEach((item, i) => {
			if (i) out.push(',');
			writeCanonical(item, out, stack);
		});
		out.push(']');
	} else {
		/* Byte order, not UTF-16 code-unit order: non-ASCII keys sort by their
		 * UTF-8 bytes, which is what an independent implementation (C) does. */
		const keys = Object.keys(value).sort(byteCompare);
		out.push('{');
		keys.forEach((key, i) => {
			if (i) out.push(',');
			out.push(JSON.stringify(key), ':');
			writeCanonical(value[key], out, stack);
		});
		out.push('}');
	}
	stack.delete(value);
}

/** Canonical JSON text of any JSON value (no `signatures` stripping). */
export function canonicalizeValue(value) {
	const out = [];
	writeCanonical(value, out, new Set());
	return out.join('');
}

function withoutSignatures(manifest) {
	if (!isObject(manifest)) throw new PackageError('manifest is not a JSON object');
	if (!Object.prototype.hasOwnProperty.call(manifest, 'signatures')) return manifest;
	const copy = {};
	for (const key of Object.keys(manifest)) {
		if (key !== 'signatures') copy[key] = manifest[key];
	}
	return copy;
}

/**
 * Canonical form of a manifest, exactly as signed (§8.1): `signatures` is
 * excluded, keys are byte-sorted, whitespace is gone.  Plain string out: the
 * signature is over the UTF-8 bytes of this text.
 */
export function canonicalize(manifest) {
	return canonicalizeValue(withoutSignatures(manifest));
}

/* ------------------------------------------------------------------------- */
/* manifest digest (§8.1)                                                    */
/* ------------------------------------------------------------------------- */

function assertDigestField(value, what) {
	if (typeof value !== 'string' || value.length === 0) {
		throw new PackageError(`manifest digest: ${what} is missing`);
	}
	if (/[|\n\r\0]/.test(value)) {
		throw new PackageError(`manifest digest: ${what} contains '|', newline or NUL: ` +
			JSON.stringify(value));
	}
	return value;
}

/** The exact bytes that are hashed and then signed. */
export function digestPreimage(manifest) {
	const m = withoutSignatures(manifest);
	const canonical = Buffer.from(canonicalizeValue(m), 'utf8');
	const artifacts = Array.isArray(m.artifacts) ? m.artifacts : [];
	const parts = [
		Buffer.from(`${DIGEST_DOMAIN}\n`, 'utf8'),
		Buffer.from(`manifest ${canonical.length}\n`, 'utf8'),
		canonical,
		Buffer.from(`artifacts ${artifacts.length}\n`, 'utf8'),
	];
	for (const [i, a] of artifacts.entries()) {
		if (!isObject(a)) throw new PackageError(`manifest digest: artifacts[${i}] is not an object`);
		const format = assertDigestField(a.format, `artifacts[${i}].format`);
		const p = assertDigestField(a.path, `artifacts[${i}].path`);
		const sha = assertDigestField(a.sha256, `artifacts[${i}].sha256`);
		if (!SHA256_RE.test(sha)) {
			throw new PackageError(`manifest digest: artifacts[${i}].sha256 is not 64 hex digits`);
		}
		if (!isCount(a.size)) {
			throw new PackageError(`manifest digest: artifacts[${i}].size is not a non-negative integer`);
		}
		parts.push(Buffer.from(`artifact ${format}|${p}|${sha}|${a.size}\n`, 'utf8'));
	}
	return Buffer.concat(parts);
}

/** sha256 over the §8.1 preimage, lowercase hex. */
export function manifestDigest(manifest) {
	return createHash('sha256').update(digestPreimage(manifest)).digest('hex');
}

/** The 32 raw digest bytes a signature is computed over. */
export function manifestDigestBytes(manifest) {
	return createHash('sha256').update(digestPreimage(manifest)).digest();
}

/* ------------------------------------------------------------------------- */
/* keys and keyIds (§8.2)                                                    */
/* ------------------------------------------------------------------------- */

function asPublicKey(key) {
	if (key && typeof key === 'object' && key.type === 'public') return key;
	if (key && typeof key === 'object' && key.type === 'private') return createPublicKey(key);
	return createPublicKey(key);
}

function asPrivateKey(key) {
	if (key && typeof key === 'object' && key.type === 'private') return key;
	return createPrivateKey(key);
}

function algForKey(key) {
	if (key.asymmetricKeyType === 'ed25519') return 'ed25519';
	if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
		return 'ecdsa-p256-sha256';
	}
	throw new PackageError(
		`unsupported key type ${key.asymmetricKeyType || '(unknown)'} ` +
		`(need ed25519 or ec/prime256v1)`, ERR.EKEYREJECTED);
}

/** The raw public key bytes the keyId fingerprints: 32 (ed25519) or 65 (p256). */
export function publicKeyRawBytes(key) {
	const pub = asPublicKey(key);
	if (pub.asymmetricKeyType === 'ed25519') {
		const der = pub.export({ format: 'der', type: 'spki' });
		/* Ed25519 SPKI is a fixed 12-byte prefix + the 32 raw bytes. */
		const prefix = Buffer.from('302a300506032b6570032100', 'hex');
		if (der.length === 44 && der.subarray(0, prefix.length).equals(prefix)) {
			return Buffer.from(der.subarray(12));
		}
		return Buffer.from(der.subarray(der.length - 32));
	}
	if (pub.asymmetricKeyType === 'ec' && pub.asymmetricKeyDetails?.namedCurve === 'prime256v1') {
		const jwk = pub.export({ format: 'jwk' });
		if (typeof jwk.x === 'string' && typeof jwk.y === 'string') {
			return Buffer.concat([
				Buffer.from([0x04]),
				Buffer.from(jwk.x, 'base64url'),
				Buffer.from(jwk.y, 'base64url'),
			]);
		}
	}
	throw new PackageError(`unsupported key type ${pub.asymmetricKeyType}`, ERR.EKEYREJECTED);
}

/** §8.2 keyId = first 16 bytes of sha256(raw public key), lowercase hex. */
export function keyIdFromKey(key) {
	return createHash('sha256').update(publicKeyRawBytes(key)).digest('hex').slice(0, 32);
}

/** keyId from trust.d material (raw base64 field or a SPKI PEM). */
export function keyIdFromPublicKeyText(text) {
	return keyIdFromKey(parsePublicKeyText(text));
}

/** Generate a signing key: ed25519 (default) or ecdsa-p256-sha256. */
export function generateKeyPair({ alg = 'ed25519' } = {}) {
	if (!ALGS.includes(alg)) throw new PackageError(`unknown algorithm ${alg} (known: ${ALGS.join(', ')})`);
	const pair = alg === 'ed25519'
		? generateKeyPairSync('ed25519')
		: generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
	const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
	const publicKeyPem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
	const raw = publicKeyRawBytes(pair.publicKey);
	return {
		alg,
		privateKey: pair.privateKey,
		publicKey: pair.publicKey,
		privateKeyPem,
		publicKeyPem,
		rawPublicKey: raw,
		keyId: keyIdFromKey(pair.publicKey),
		publicKeyText: formatTrustKey(raw, { keyId: keyIdFromKey(pair.publicKey), alg }),
	};
}

/* ------------------------------------------------------------------------- */
/* signing (§8.2)                                                            */
/* ------------------------------------------------------------------------- */

function signatureOver(alg, digestBytes, privateKey) {
	if (alg === 'ed25519') return cryptoSign(null, digestBytes, privateKey);
	return cryptoSign('sha256', digestBytes, privateKey);
}

function signatureVerifies(alg, digestBytes, publicKey, sigBytes) {
	try {
		if (alg === 'ed25519') return cryptoVerify(null, digestBytes, publicKey, sigBytes);
		return cryptoVerify('sha256', digestBytes, publicKey, sigBytes);
	} catch {
		return false;
	}
}

/**
 * Sign the §8.1 digest.  Returns the §8.2 signature entry; it does not mutate
 * the manifest (`addSignature` does that).  Signing is deterministic for
 * ed25519, so re-signing the same manifest with the same key is byte-identical.
 */
export function signManifest(manifest, privateKeyPem, { role = 'publisher', alg } = {}) {
	const privateKey = asPrivateKey(privateKeyPem);
	const chosen = alg || algForKey(privateKey);
	if (!ALGS.includes(chosen)) {
		throw new PackageError(`unknown algorithm ${chosen} (known: ${ALGS.join(', ')})`, ERR.ENOTSUP);
	}
	if (!ROLES.includes(role)) {
		throw new PackageError(`unknown role ${JSON.stringify(role)} (known: ${ROLES.join(', ')})`);
	}
	const digest = manifestDigestBytes(manifest);
	const sig = signatureOver(chosen, digest, privateKey);
	return {
		alg: chosen,
		keyId: keyIdFromKey(privateKey),
		sig: sig.toString('base64'),
		role,
	};
}

/**
 * Append a signature, replacing any existing entry with the same keyId so a
 * re-sign is idempotent rather than accreting duplicates.
 */
export function addSignature(manifest, entry) {
	const existing = Array.isArray(manifest.signatures) ? manifest.signatures : [];
	const kept = existing.filter((s) => !(isObject(s) && s.keyId === entry.keyId));
	return { ...manifest, signatures: [...kept, entry] };
}

/** Convenience: sign and return a new manifest with the signature added. */
export function signPackageManifest(manifest, privateKeyPem, opts = {}) {
	return addSignature(manifest, signManifest(manifest, privateKeyPem, opts));
}

/* ------------------------------------------------------------------------- */
/* trust store (§8.3)                                                        */
/* ------------------------------------------------------------------------- */

/** `<trustDir>/<keyId>.pub` (raw base64 or SPKI PEM, `#` comments allowed). */
export function trustKeyPath(trustDir, keyId) {
	return path.join(trustDir, `${keyId}.pub`);
}

/** The revoked.d directory next to trust.d, unless one is given explicitly. */
export function defaultRevokedDir(trustDir) {
	return path.join(path.dirname(path.resolve(trustDir)), 'revoked.d');
}

/* A trust.d file is "public key + comment": PEM or a base64 raw key, with '#'
 * comment lines.  We write the base64 raw form because the guest installer's C
 * verifier needs 32 bytes, not an ASN.1 parser. */
export function formatTrustKey(rawPublicKey, { keyId, alg = 'ed25519', comment = '' } = {}) {
	const id = keyId || keyIdFromKey(rawPublicKey);
	const header = `# c6os trust anchor ${id} (${alg})`;
	const body = Buffer.from(rawPublicKey).toString('base64');
	return `${header}\n${comment ? `# ${comment.replace(/\n/g, ' ')}\n` : ''}${body}\n`;
}

function parsePublicKeyText(text) {
	const raw = String(text);
	if (raw.includes('-----BEGIN')) {
		const begin = raw.indexOf('-----BEGIN');
		const end = raw.indexOf('-----END');
		if (end < 0) throw new PackageError('trust key: truncated PEM', ERR.EKEYREJECTED);
		const lineEnd = raw.indexOf('\n', end);
		return createPublicKey(raw.slice(begin, lineEnd < 0 ? raw.length : lineEnd + 1));
	}
	const tokens = raw.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
	const token = tokens.find((l) => /^[A-Za-z0-9+/=_-]+$/.test(l));
	if (!token) throw new PackageError('trust key: no base64 key material', ERR.EKEYREJECTED);
	const bytes = Buffer.from(token, 'base64');
	if (bytes.length === 32) {
		const prefix = Buffer.from('302a300506032b6570032100', 'hex');
		return createPublicKey({
			key: Buffer.concat([prefix, bytes]),
			format: 'der',
			type: 'spki',
		});
	}
	if (bytes.length === 65 && bytes[0] === 0x04) {
		/* Uncompressed P-256 point; wrap it in SPKI by hand (no external lib). */
		const spkiPrefix = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
		return createPublicKey({
			key: Buffer.concat([spkiPrefix, bytes]),
			format: 'der',
			type: 'spki',
		});
	}
	throw new PackageError(`trust key: unexpected raw key length ${bytes.length}`, ERR.EKEYREJECTED);
}

/**
 * Load and cross-check one trust anchor.  A file whose content does not hash to
 * its own filename is rejected: renaming a key must never widen the trust set.
 */
export function loadTrustKey(trustDir, keyId) {
	const file = trustKeyPath(trustDir, keyId);
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (err) {
		if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
		throw err;
	}
	let publicKey;
	try {
		publicKey = parsePublicKeyText(text);
	} catch (err) {
		return { keyId, file, publicKey: null, error: `unreadable trust anchor: ${err.message}` };
	}
	const actual = keyIdFromKey(publicKey);
	if (actual !== keyId) {
		return {
			keyId,
			file,
			publicKey: null,
			error: `trust anchor file name ${keyId} does not match its key (${actual})`,
		};
	}
	return { keyId, file, publicKey, alg: algForKey(publicKey) };
}

/** keyIds present in a trust dir (sorted), for `trust list` and diagnostics. */
export function listTrustKeys(trustDir) {
	let names;
	try {
		names = fs.readdirSync(trustDir);
	} catch (err) {
		if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
		throw err;
	}
	return names
		.filter((n) => n.endsWith('.pub'))
		.map((n) => n.slice(0, -4))
		.sort();
}

export function isRevoked(revokedDir, keyId) {
	if (!revokedDir) return false;
	try {
		fs.accessSync(path.join(revokedDir, keyId));
		return true;
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------------- */
/* verification (§8.3, §8.4)                                                 */
/* ------------------------------------------------------------------------- */

function reason(code, message) {
	return `${code}: ${message}`;
}

function unwrapManifest(pkg) {
	if (isObject(pkg) && isObject(pkg.manifest)) return pkg.manifest;
	return pkg;
}

/**
 * Verify the signatures on a manifest under a policy.
 *
 * @param {object} pkg              the manifest (or `{manifest}` wrapper)
 * @param {object} opts
 * @param {string} opts.trustDir    .../trust.d directory (§8.3)
 * @param {string} [opts.revokedDir].../revoked.d; defaults to trust.d's sibling
 * @param {string} [opts.policy]    require (default) | allow-unsigned | strict
 * @returns {{ok:boolean, code:string|null, policy:string, digest:string|null,
 *            signerKeyId:string|null, signerRole:string|null, insecure:boolean,
 *            reasons:string[], signatures:object[]}}
 */
export function verifyManifest(pkg, opts = {}) {
	const manifest = unwrapManifest(pkg);
	const policy = opts.policy ?? 'require';
	const revokedDir = opts.revokedDir ?? (opts.trustDir ? defaultRevokedDir(opts.trustDir) : null);
	const reasons = [];
	const out = {
		ok: false,
		code: null,
		policy,
		digest: null,
		signerKeyId: null,
		signerRole: null,
		insecure: false,
		reasons,
		signatures: [],
	};
	if (!POLICIES.includes(policy)) {
		out.code = ERR.EPOLICY;
		reasons.push(reason(ERR.EPOLICY,
			`unknown signature policy '${policy}' (known: ${POLICIES.join(', ')})`));
		return out;
	}
	let digestBytes;
	try {
		digestBytes = manifestDigestBytes(manifest);
		out.digest = digestBytes.toString('hex');
	} catch (err) {
		out.code = err.code || ERR.EBADMSG;
		reasons.push(reason(out.code, err.message));
		return out;
	}
	const sigs = Array.isArray(manifest.signatures) ? manifest.signatures : [];
	const validTrusted = [];
	let fatal = null;
	const fail = (code, message) => {
		reasons.push(reason(code, message));
		if (!fatal) fatal = code;
	};

	for (const [i, sig] of sigs.entries()) {
		const label = `signatures[${i}]`;
		const record = {
			alg: isObject(sig) ? sig.alg : null,
			keyId: isObject(sig) ? sig.keyId : null,
			role: isObject(sig) ? sig.role : null,
			trusted: false,
			revoked: false,
			valid: false,
			error: null,
		};
		if (!isObject(sig)) {
			record.error = `${label} is not an object`;
			fail(ERR.EBADMSG, `${label} is not an object; keyId=(none) alg=(none)`);
			out.signatures.push(record);
			continue;
		}
		if (!ALGS.includes(sig.alg)) {
			record.error = `unsupported algorithm ${JSON.stringify(sig.alg)}`;
			fail(ERR.EKEYREJECTED,
				`${label}: unsupported algorithm ${JSON.stringify(sig.alg)} (known: ${ALGS.join(', ')}), ` +
				`keyId=${sig.keyId ?? '(none)'}`);
			out.signatures.push(record);
			continue;
		}
		if (!ROLES.includes(sig.role)) {
			record.error = `unknown role ${JSON.stringify(sig.role)}`;
			fail(ERR.EBADMSG,
				`${label}: role ${JSON.stringify(sig.role)} is not ${ROLES.join('/')}, keyId=${sig.keyId ?? '(none)'}`);
			out.signatures.push(record);
			continue;
		}
		if (typeof sig.keyId !== 'string' || !KEY_ID_RE.test(sig.keyId)) {
			record.error = 'keyId is not 32 lowercase hex characters';
			fail(ERR.EBADMSG,
				`${label}: keyId ${JSON.stringify(sig.keyId)} is not a 16-byte sha256 fingerprint`);
			out.signatures.push(record);
			continue;
		}
		if (typeof sig.sig !== 'string' || sig.sig.length === 0) {
			record.error = 'sig is missing';
			fail(ERR.EBADMSG, `${label}: sig is missing, keyId=${sig.keyId} alg=${sig.alg}`);
			out.signatures.push(record);
			continue;
		}
		let sigBytes;
		try {
			sigBytes = Buffer.from(sig.sig, 'base64');
		} catch {
			sigBytes = Buffer.alloc(0);
		}
		if (sigBytes.length === 0) {
			record.error = 'sig is not base64';
			fail(ERR.EBADMSG, `${label}: sig is not base64, keyId=${sig.keyId} alg=${sig.alg}`);
			out.signatures.push(record);
			continue;
		}
		if (isRevoked(revokedDir, sig.keyId)) {
			record.revoked = true;
			record.error = 'revoked';
			fail(ERR.EKEYREJECTED,
				`${label}: keyId=${sig.keyId} alg=${sig.alg} is revoked in ${revokedDir}`);
			out.signatures.push(record);
			continue;
		}
		const trust = opts.trustDir ? loadTrustKey(opts.trustDir, sig.keyId) : null;
		if (!trust) {
			record.error = opts.trustDir
				? `keyId not in trust store ${opts.trustDir}`
				: 'no trust dir given';
			fail(ERR.EKEYREJECTED,
				`${label}: keyId=${sig.keyId} alg=${sig.alg} is not in the trust store ` +
				`(${opts.trustDir || '(none)'})`);
			out.signatures.push(record);
			continue;
		}
		if (!trust.publicKey) {
			record.error = trust.error;
			fail(ERR.EKEYREJECTED,
				`${label}: keyId=${sig.keyId} alg=${sig.alg} rejected: ${trust.error}`);
			out.signatures.push(record);
			continue;
		}
		record.trusted = true;
		const ok = signatureVerifies(sig.alg, digestBytes, trust.publicKey, sigBytes);
		record.valid = ok;
		if (!ok) {
			record.error = 'signature does not verify';
			fail(ERR.EKEYREJECTED,
				`${label}: keyId=${sig.keyId} alg=${sig.alg} signature does not verify over digest ` +
				`${out.digest}`);
		} else {
			validTrusted.push(record);
			if (!out.signerKeyId || (sig.role === 'publisher' && out.signerRole !== 'publisher')) {
				out.signerKeyId = sig.keyId;
				out.signerRole = sig.role;
			}
		}
		out.signatures.push(record);
	}

	if (policy === 'allow-unsigned') {
		if (sigs.length === 0) {
			out.insecure = true;
			reasons.push(reason(ERR.ENOSIG,
				`policy allow-unsigned: the manifest carries no signature; ` +
				`record verified:false insecure:true`));
		} else if (validTrusted.length === 0) {
			out.insecure = true;
			reasons.push(reason(ERR.EKEYREJECTED,
				`policy allow-unsigned: none of the ${sigs.length} signature(s) is trusted and valid; ` +
				`record insecure:true`));
		}
		/* Dev mode tolerates absent/untrusted signatures, never a revocation:
		 * a revoked keyId stays fatal under every policy. */
		out.ok = !out.signatures.some((s) => s.revoked);
		out.code = out.ok ? null : ERR.EKEYREJECTED;
		return out;
	}

	if (sigs.length === 0) {
		out.code = ERR.ENOSIG;
		reasons.push(reason(ERR.ENOSIG,
			`policy ${policy}: the manifest carries no signature ` +
			`(${policy === 'strict' ? 'strict needs every signature trusted' : 'require needs one valid signature'})`));
		out.ok = false;
		return out;
	}
	if (policy === 'require') {
		if (validTrusted.length === 0) {
			out.code = fatal || ERR.EKEYREJECTED;
			reasons.push(reason(ERR.EKEYREJECTED,
				`policy require: no trusted, non-revoked, valid signature among ${sigs.length} ` +
				`(signer keys: ${sigs.map((s) => (isObject(s) ? s.keyId : '(bad)')).join(', ') || '(none)'})`));
			out.ok = false;
			return out;
		}
		if (fatal) {
			/* One trusted publisher signature suffices: untrusted extra
			 * signatures are reported, not fatal (that is `strict`'s job). */
			out.ok = !out.signatures.some((s) => s.revoked);
			out.code = out.ok ? null : ERR.EKEYREJECTED;
			return out;
		}
		out.ok = true;
		out.code = null;
		return out;
	}

	/* strict: every signature must be trusted + valid, and one must be a publisher. */
	const allTrustedAndValid = out.signatures.every((s) => s.trusted && s.valid);
	const hasPublisher = validTrusted.some((s) => s.role === 'publisher');
	const anyRevoked = out.signatures.some((s) => s.revoked);
	out.ok = allTrustedAndValid && hasPublisher && !anyRevoked;
	if (!out.ok) {
		if (!hasPublisher) {
			reasons.push(reason(ERR.EKEYREJECTED,
				`policy strict: no trusted publisher signature ` +
				`(roles seen: ${sigs.map((s) => (isObject(s) ? s.role : '(bad)')).join(', ') || '(none)'})`));
		}
		if (!allTrustedAndValid && !anyRevoked && !fatal) {
			reasons.push(reason(ERR.EKEYREJECTED, 'policy strict: not every signature is trusted and valid'));
		}
		out.code = fatal || ERR.EKEYREJECTED;
	} else {
		out.code = null;
	}
	return out;
}

/* ------------------------------------------------------------------------- */
/* manifest schema (§0.2 rules the signing layer must not sign around)        */
/* ------------------------------------------------------------------------- */

/** §0.2's rule table as readable violations (empty array = conforming). */
export function validateManifest(m, { baseName = MANIFEST_NAME } = {}) {
	const issues = [];
	if (!isObject(m)) return [`${baseName} is not a JSON object`];
	if (m.format !== PACKAGE_FORMAT) {
		issues.push(`format is ${JSON.stringify(m.format)}, not "${PACKAGE_FORMAT}"`);
	}
	const app = m.app;
	if (!isObject(app)) {
		issues.push('app is missing or not an object (name/version/abi/entry/needs)');
	} else {
		if (!isText(app.name)) issues.push('app.name is missing or empty');
		if (typeof app.version !== 'string' && typeof app.version !== 'number') {
			issues.push('app.version is missing (a version string, e.g. "1.36.1")');
		}
		if (!isText(app.abi)) issues.push('app.abi is missing (e.g. "c6os-linux/1")');
		else if (!APP_ABI_RE.test(app.abi)) issues.push(`app.abi ${JSON.stringify(app.abi)} is not c6os-linux/<N>`);
		if (app.entry !== undefined && typeof app.entry !== 'string') issues.push('app.entry must be a string');
		if (app.needs !== undefined && !(Array.isArray(app.needs) && app.needs.every(isText))) {
			issues.push('app.needs must be an array of strings');
		}
	}
	const seenPaths = new Set();
	if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) {
		issues.push('artifacts is missing or empty (a c6app has at least one artifact)');
	} else {
		m.artifacts.forEach((a, i) => {
			const label = `artifacts[${i}]`;
			if (!isObject(a)) {
				issues.push(`${label} is not an object`);
				return;
			}
			if (!isText(a.format)) issues.push(`${label}.format is missing`);
			else if (!KNOWN_ARTIFACT_FORMATS.includes(a.format)) {
				issues.push(`${label}.format ${JSON.stringify(a.format)} is unknown ` +
					`(known: ${KNOWN_ARTIFACT_FORMATS.join(', ')})`);
			}
			if (!isText(a.path)) {
				issues.push(`${label}.path is missing`);
			} else {
				if (/[|\n\r\0]/.test(a.path)) {
					issues.push(`${label}.path ${JSON.stringify(a.path)} contains '|', newline or NUL ` +
						`(the §8.1 digest line cannot be framed)`);
				}
				if (!a.path.startsWith('/')) issues.push(`${label}.path ${JSON.stringify(a.path)} is not absolute`);
				if (seenPaths.has(a.path)) issues.push(`${label}.path ${JSON.stringify(a.path)} is not unique`);
				seenPaths.add(a.path);
			}
			if (!isText(a.sha256) || !SHA256_RE.test(a.sha256)) {
				issues.push(`${label}.sha256 is missing or not 64 hex digits`);
			}
			if (!isCount(a.size)) issues.push(`${label}.size is missing or not a non-negative integer`);
			if (a.abi !== undefined && a.abi !== app?.abi) {
				issues.push(`${label}.abi ${JSON.stringify(a.abi)} disagrees with app.abi ${JSON.stringify(app?.abi)}`);
			}
			if (a.format === 'c6wasm') {
				if (!isObject(a.module)) {
					issues.push(`${label}.module is missing (a c6wasm artifact carries §2–§5 metadata)`);
				} else {
					const mod = a.module;
					if (!KNOWN_MODULE_KINDS.includes(mod.kind)) {
						issues.push(`${label}.module.kind is ${JSON.stringify(mod.kind)}, not ${KNOWN_MODULE_KINDS.join('/')}`);
					}
					if (mod.soname !== undefined && mod.soname !== null && typeof mod.soname !== 'string') {
						issues.push(`${label}.module.soname must be a string or null`);
					}
					if (mod.needed !== undefined && !(Array.isArray(mod.needed) && mod.needed.every(isText))) {
						issues.push(`${label}.module.needed must be an array of strings`);
					}
					if (mod.memoryBytes !== undefined && !isCount(mod.memoryBytes)) {
						issues.push(`${label}.module.memoryBytes must be a non-negative integer`);
					}
					if (mod.tableSlots !== undefined && !isCount(mod.tableSlots)) {
						issues.push(`${label}.module.tableSlots must be a non-negative integer`);
					}
				}
			}
		});
	}
	if (m.install !== undefined) {
		if (!isObject(m.install)) issues.push('install must be an object');
		else {
			if (m.install.modulesDir !== undefined && typeof m.install.modulesDir !== 'string') {
				issues.push('install.modulesDir must be a string');
			}
			if (m.install.links !== undefined && !Array.isArray(m.install.links)) {
				issues.push('install.links must be an array');
			}
		}
	}
	if (m.signatures !== undefined && !Array.isArray(m.signatures)) {
		issues.push('signatures must be an array');
	}
	return issues;
}

/* ------------------------------------------------------------------------- */
/* artifact verification (§8.4)                                              */
/* ------------------------------------------------------------------------- */

const normalizeMemberName = (p) => String(p).replace(/^\.\//, '').replace(/^\/+/, '');

/** Build a normalized path→bytes map from a Map, an object, or tar members. */
export function bytesByPathIndex(source) {
	const index = new Map();
	if (!source) return index;
	if (source instanceof Map) {
		for (const [k, v] of source) index.set(normalizeMemberName(k), v);
		return index;
	}
	if (Array.isArray(source)) {
		for (const m of source) {
			if (m && m.path !== undefined) index.set(normalizeMemberName(m.path), m.data ?? m.bytes);
		}
		return index;
	}
	for (const [k, v] of Object.entries(source)) index.set(normalizeMemberName(k), v);
	return index;
}

function asBytes(value) {
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof Uint8Array) return Buffer.from(value);
	throw new PackageError('artifact bytes are not a Buffer/Uint8Array');
}

/**
 * Check every artifact's bytes against `format|sha256|size` (§8.4).
 * Missing/short/long/mismatched bytes are -EBADMSG; an artifact format the
 * container rules do not know is -ENOTSUP (an unknown value must be rejected).
 */
export function verifyArtifacts(pkg, bytesByPath) {
	const manifest = unwrapManifest(pkg);
	const index = bytesByPathIndex(bytesByPath);
	const reasons = [];
	const checked = [];
	let fatal = null;
	const fail = (code, message) => {
		reasons.push(reason(code, message));
		if (!fatal) fatal = code;
	};
	const artifacts = Array.isArray(manifest?.artifacts) ? manifest.artifacts : [];
	if (artifacts.length === 0) fail(ERR.EBADMSG, 'manifest has no artifacts to verify');
	for (const [i, a] of artifacts.entries()) {
		const label = `artifacts[${i}]`;
		const record = {
			path: isObject(a) ? a.path : null,
			format: isObject(a) ? a.format : null,
			declaredSize: isObject(a) ? a.size : null,
			actualSize: null,
			declaredSha256: isObject(a) ? a.sha256 : null,
			actualSha256: null,
			ok: false,
			code: null,
			message: null,
		};
		if (!isObject(a)) {
			record.code = ERR.EBADMSG;
			record.message = `${label} is not an object`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		if (!KNOWN_ARTIFACT_FORMATS.includes(a.format)) {
			record.code = ERR.ENOTSUP;
			record.message = `${a.path}: artifact format ${JSON.stringify(a.format)} is unknown ` +
				`(known: ${KNOWN_ARTIFACT_FORMATS.join(', ')})`;
			fail(ERR.ENOTSUP, record.message);
			checked.push(record);
			continue;
		}
		if (typeof a.sha256 !== 'string' || !SHA256_RE.test(a.sha256)) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path}: sha256 is missing or not 64 hex digits`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		if (!isCount(a.size)) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path}: size is missing or not a non-negative integer`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		const key = normalizeMemberName(a.path);
		const raw = index.get(key);
		if (raw === undefined || raw === null) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path} (format ${a.format}): bytes are missing from the package`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		let bytes;
		try {
			bytes = asBytes(raw);
		} catch (err) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path}: ${err.message}`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		record.actualSize = bytes.length;
		record.actualSha256 = createHash('sha256').update(bytes).digest('hex');
		if (bytes.length !== a.size) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path} (format ${a.format}): size ${bytes.length} != ${a.size} declared`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		if (record.actualSha256 !== a.sha256.toLowerCase()) {
			record.code = ERR.EBADMSG;
			record.message = `${a.path} (format ${a.format}): sha256 ${record.actualSha256} != ` +
				`${a.sha256} declared`;
			fail(ERR.EBADMSG, record.message);
			checked.push(record);
			continue;
		}
		record.ok = true;
		checked.push(record);
	}
	return { ok: fatal === null, code: fatal, reasons, artifacts: checked };
}

/* ------------------------------------------------------------------------- */
/* tar (ustar) — deterministic writer and a strict reader                    */
/* ------------------------------------------------------------------------- */

const BLOCK = 512;
const TAR_MAGIC = 'ustar';

const pad512 = (n) => (BLOCK - (n % BLOCK)) % BLOCK;

function cstr(buf, off, len) {
	let end = off;
	while (end < off + len && buf[end] !== 0) end += 1;
	return buf.subarray(off, end).toString('utf8');
}

function octalField(buf, off, len, what) {
	const raw = cstr(buf, off, len).trim();
	if (raw === '') return 0;
	if (!/^[0-7]+$/.test(raw)) throw new PackageError(`tar header: ${what} field '${raw}' is not octal`);
	const value = Number.parseInt(raw, 8);
	if (!Number.isSafeInteger(value)) throw new PackageError(`tar header: ${what} overflows a safe integer`);
	return value;
}

function headerChecksum(hdr) {
	let sum = 0;
	for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : hdr[i];
	return sum;
}

/**
 * Split a path for ustar's name/prefix fields.  Prefer the longest prefix so
 * the short name stays meaningful.
 */
function splitUstarName(name) {
	if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
	for (let i = name.length - 1; i > 0; i -= 1) {
		if (name[i] !== '/') continue;
		const prefix = name.slice(0, i);
		const short = name.slice(i + 1);
		if (Buffer.byteLength(short) <= 100 && Buffer.byteLength(prefix) <= 155) {
			return { name: short, prefix };
		}
	}
	throw new PackageError(`tar: member name too long for ustar (${Buffer.byteLength(name)} bytes): ${name}`);
}

/** One deterministic ustar member (regular file). */
export function encodeTarMember(name, data, { mode = 0o644, mtime = 0, uid = 0, gid = 0 } = {}) {
	const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
	const split = splitUstarName(String(name));
	if (bytes.length > 0o77777777777) throw new PackageError(`tar: ${name} is too large for ustar`);
	const hdr = Buffer.alloc(BLOCK, 0);
	const put = (str, off, len) => {
		const raw = Buffer.from(str, 'latin1');
		if (raw.length > len) throw new Error(`tar header: field '${str}' overflows ${len} bytes`);
		raw.copy(hdr, off);
	};
	put(split.name, 0, 100);
	put(mode.toString(8).padStart(7, '0') + '\0', 100, 8);
	put(uid.toString(8).padStart(7, '0') + '\0', 108, 8);
	put(gid.toString(8).padStart(7, '0') + '\0', 116, 8);
	put(bytes.length.toString(8).padStart(11, '0') + '\0', 124, 12);
	put(mtime.toString(8).padStart(11, '0') + '\0', 136, 12);
	put('        ', 148, 8); // spaces while summing
	put('0', 156, 1); // regular file
	put(TAR_MAGIC + '\0', 257, 6);
	put('00', 263, 2);
	put(split.prefix, 345, 155);
	put(headerChecksum(hdr).toString(8).padStart(6, '0') + '\0 ', 148, 8);
	return Buffer.concat([hdr, bytes, Buffer.alloc(pad512(bytes.length), 0)]);
}

/**
 * Every member of a ustar archive, in order.  Header checksums are verified so
 * a flipped header byte is a -EBADMSG here, not a plausible-looking member.
 * PAX/global extensions are rejected rather than silently ignored.
 */
export function tarMembers(bytes, name = 'package') {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.length === 0) throw new PackageError(`${name}: the file is empty`);
	const members = [];
	let p = 0;
	let sawEnd = false;
	while (p + BLOCK <= buf.length) {
		const hdr = buf.subarray(p, p + BLOCK);
		if (hdr.every((b) => b === 0)) {
			sawEnd = true;
			break;
		}
		if (hdr.subarray(257, 262).toString('latin1') !== TAR_MAGIC) {
			throw new PackageError(`${name}: tar member at byte ${p} is not a ustar header`);
		}
		const stored = octalField(hdr, 148, 8, 'checksum');
		if (stored !== headerChecksum(hdr)) {
			throw new PackageError(
				`${name}: tar header checksum ${stored} at byte ${p} does not match ${headerChecksum(hdr)}`);
		}
		const size = octalField(hdr, 124, 12, 'size');
		const typeByte = String.fromCharCode(hdr[156] || 0x30);
		if (typeByte === 'x' || typeByte === 'g') {
			throw new PackageError(`${name}: PAX/global tar extensions are not supported (member at byte ${p})`);
		}
		const type = typeByte === '0' || typeByte === '\0' ? 'file'
			: typeByte === '5' ? 'dir' : 'other';
		const prefix = cstr(hdr, 345, 155);
		const shortName = cstr(hdr, 0, 100);
		const dataStart = p + BLOCK;
		const dataEnd = dataStart + size;
		if (dataEnd > buf.length) {
			throw new PackageError(`${name}: tar member '${shortName}' claims ${size} bytes but the archive ends early`);
		}
		members.push({
			name: prefix ? `${prefix}/${shortName}` : shortName,
			size,
			type,
			typeByte,
			data: buf.subarray(dataStart, dataEnd),
		});
		p = dataEnd + pad512(size);
	}
	if (members.length === 0) throw new PackageError(`${name}: the tar archive has no members`);
	if (!sawEnd && p < buf.length) {
		throw new PackageError(`${name}: trailing garbage after the last tar member`);
	}
	return members;
}

/**
 * Read a `c6os-app/1` container: a tar whose first regular member is
 * `manifest.json` (§0.2), or a bare manifest.json (the tooling form).
 */
export function readPackage(bytes, name = 'package') {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.length === 0) throw new PackageError(`${name}: the file is empty`);
	const head = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8').replace(/^\uFEFF/, '');
	if (/^\s*\{/.test(head)) {
		return { container: 'json', manifestText: buf.toString('utf8'), manifest: null, members: null };
	}
	if (buf.length >= BLOCK && buf.subarray(257, 262).toString('latin1') === TAR_MAGIC) {
		const members = tarMembers(buf, name);
		const first = members.find((m) => m.type === 'file');
		if (!first || path.posix.basename(first.name) !== MANIFEST_NAME) {
			throw new PackageError(
				`${name}: the first tar member is '${first ? first.name : '(none)'}', not '${MANIFEST_NAME}' ` +
				`(${PACKAGE_FORMAT} requires it first)`);
		}
		return { container: 'tar', manifestText: first.data.toString('utf8'), manifest: null, members };
	}
	throw new PackageError(`${name}: not a ${PACKAGE_FORMAT} container (neither a JSON manifest nor a ustar tar)`);
}

function parseManifestText(text, name = MANIFEST_NAME) {
	let manifest;
	try {
		manifest = JSON.parse(text);
	} catch (err) {
		throw new PackageError(`${name}: invalid JSON: ${err.message}`);
	}
	const issues = validateManifest(manifest, { baseName: name });
	if (issues.length) {
		throw new PackageError(`${name}: ${issues.slice(0, 4).join('; ')}` +
			(issues.length > 4 ? `; …and ${issues.length - 4} more` : ''));
	}
	return manifest;
}

/**
 * Deterministically pack a manifest + files.  `manifest.json` is the first
 * member (the §0.2 rule); the rest are sorted by member name.  mtime is 0 and
 * modes are fixed, so the same input always yields the same bytes.
 */
export function packPackage(manifest, files = {}, { manifestText } = {}) {
	const text = manifestText ?? `${JSON.stringify(manifest, null, 2)}\n`;
	const index = bytesByPathIndex(files);
	const members = [encodeTarMember(MANIFEST_NAME, Buffer.from(text, 'utf8'))];
	for (const key of [...index.keys()].sort(byteCompare)) {
		if (key === MANIFEST_NAME) continue;
		members.push(encodeTarMember(key, index.get(key)));
	}
	return Buffer.concat(members);
}

/* ------------------------------------------------------------------------- */
/* TOFU (§8.3)                                                               */
/* ------------------------------------------------------------------------- */

/** Read `/var/lib/c6os/trust.d/seen` (or any seen file); missing = empty. */
export function readSeen(seenPath) {
	let text;
	try {
		text = fs.readFileSync(seenPath, 'utf8');
	} catch (err) {
		if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
			return { version: 1, apps: {} };
		}
		throw err;
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		throw new PackageError(`TOFU record ${seenPath}: invalid JSON: ${err.message}`);
	}
	if (!isObject(parsed) || !isObject(parsed.apps)) {
		throw new PackageError(`TOFU record ${seenPath}: expected {"version":1,"apps":{...}}`);
	}
	return parsed;
}

/**
 * Trust-on-first-use for one app name.
 * First sighting: ok (caller then commits it).  Same keyId: ok.  A different
 * keyId is a rotation and needs explicit confirmation.
 */
export function tofuCheck(seenSource, { app, keyId, confirm = false } = {}) {
	if (!isText(app)) throw new PackageError('TOFU: app name is required');
	if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) {
		throw new PackageError('TOFU: keyId is not 32 lowercase hex characters');
	}
	const seen = typeof seenSource === 'string' ? readSeen(seenSource) : seenSource;
	const record = seen.apps?.[app];
	if (!isObject(record) || typeof record.keyId !== 'string') {
		return { ok: true, status: 'first', app, keyId, previousKeyId: null, requiresConfirmation: false };
	}
	if (record.keyId === keyId) {
		return { ok: true, status: 'same', app, keyId, previousKeyId: record.keyId, requiresConfirmation: false };
	}
	if (confirm) {
		return {
			ok: true, status: 'rotation', app, keyId, previousKeyId: record.keyId,
			requiresConfirmation: false, confirmed: true,
		};
	}
	return {
		ok: false,
		code: ERR.EKEYREJECTED,
		status: 'rotation',
		app,
		keyId,
		previousKeyId: record.keyId,
		requiresConfirmation: true,
		reason: `${ERR.EKEYREJECTED}: TOFU record for app '${app}' pins keyId ${record.keyId}, ` +
			`package is signed by ${keyId}; confirm the key rotation explicitly`,
	};
}

/** Persist the TOFU pin for an app (atomic write, mode 0644). */
export function tofuCommit(seenPath, { app, keyId, now = new Date().toISOString() } = {}) {
	const seen = readSeen(seenPath);
	const previous = seen.apps[app];
	seen.version = 1;
	seen.apps[app] = {
		keyId,
		firstSeen: isObject(previous) && previous.keyId === keyId ? (previous.firstSeen ?? now) : now,
		...(isObject(previous) && previous.keyId !== keyId ? { rotatedFrom: previous.keyId } : {}),
	};
	fs.mkdirSync(path.dirname(path.resolve(seenPath)), { recursive: true });
	const tmp = `${seenPath}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, `${JSON.stringify(seen, null, 2)}\n`);
	fs.renameSync(tmp, seenPath);
	return seen;
}

/* ------------------------------------------------------------------------- */
/* whole-package verification                                                */
/* ------------------------------------------------------------------------- */

function packageErrorResult(err) {
	return {
		ok: false,
		code: err.code || ERR.EBADMSG,
		policy: null,
		digest: null,
		signerKeyId: null,
		signerRole: null,
		insecure: false,
		reasons: [reason(err.code || ERR.EBADMSG, err.message)],
		signatures: [],
		artifacts: { ok: false, code: err.code || ERR.EBADMSG, reasons: [err.message], artifacts: [] },
		manifest: null,
		container: null,
	};
}

function combineResults(container, manifest, sig, artifacts) {
	const reasons = [...sig.reasons];
	if (!artifacts.ok) reasons.push(...artifacts.reasons);
	const ok = sig.ok && artifacts.ok;
	let code = sig.code || (!artifacts.ok ? artifacts.code : null);
	if (ok) code = null;
	return {
		ok,
		code,
		policy: sig.policy,
		digest: sig.digest,
		signerKeyId: sig.signerKeyId,
		signerRole: sig.signerRole,
		insecure: sig.insecure,
		reasons,
		signatures: sig.signatures,
		artifacts,
		manifest,
		container,
	};
}

/**
 * Verify a `c6os-app/1` tarball end to end:
 *   parse tar -> canonicalize -> verify signatures -> verify every artifact.
 * Accepts the bare-manifest tooling form too, where only signatures can be
 * checked (no artifact bytes exist); that is reported as `artifacts.skipped`.
 *
 * @param {Buffer|Uint8Array} tarBytes
 * @param {object} opts  {trustDir, revokedDir, policy, files?}
 */
export function verifyPackage(tarBytes, opts = {}) {
	let pkg;
	try {
		pkg = readPackage(tarBytes, opts.name ?? 'package');
	} catch (err) {
		return packageErrorResult(err instanceof PackageError ? err : new PackageError(err.message));
	}
	let manifest;
	try {
		manifest = parseManifestText(pkg.manifestText, pkg.container === 'tar' ? MANIFEST_NAME : (opts.name ?? MANIFEST_NAME));
	} catch (err) {
		return { ...packageErrorResult(err), container: pkg.container };
	}
	const sig = verifyManifest(manifest, opts);
	let artifacts;
	if (pkg.container === 'json' && !opts.files) {
		artifacts = {
			ok: true,
			code: null,
			skipped: true,
			reasons: ['artifacts: not checked (a bare manifest.json carries no bytes; verify the tarball or the unpacked dir)'],
			artifacts: [],
		};
	} else {
		const files = opts.files ?? (pkg.members
			? new Map(pkg.members.filter((m) => m.type === 'file').map((m) => [m.name, m.data]))
			: {});
		artifacts = verifyArtifacts(manifest, files);
	}
	const result = combineResults(pkg.container, manifest, sig, artifacts);
	return result;
}

/**
 * Same checks for an unpacked package directory (manifest.json + the artifact
 * files at their manifest paths, leading '/' stripped).
 */
export function verifyPackageDir(dir, opts = {}) {
	let manifestText;
	try {
		manifestText = fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8');
	} catch (err) {
		return { ...packageErrorResult(new PackageError(`${dir}/${MANIFEST_NAME}: ${err.message}`)), container: 'dir' };
	}
	let manifest;
	try {
		manifest = parseManifestText(manifestText, path.join(dir, MANIFEST_NAME));
	} catch (err) {
		return { ...packageErrorResult(err), container: 'dir' };
	}
	const files = new Map();
	for (const a of manifest.artifacts) {
		const rel = normalizeMemberName(a.path);
		const file = path.join(dir, rel);
		try {
			files.set(rel, fs.readFileSync(file));
		} catch {
			/* left out on purpose: verifyArtifacts reports it as -EBADMSG. */
		}
	}
	const sig = verifyManifest(manifest, opts);
	const artifacts = verifyArtifacts(manifest, files);
	return combineResults('dir', manifest, sig, artifacts);
}

/** Parse any trust material (private PEM, public PEM, or raw base64) into a
 *  public-key view: {publicKey, raw, keyId, alg, secret}.  Used by `trust add`. */
export function inspectPublicKeyText(text) {
	const raw = String(text);
	if (/PRIVATE KEY/.test(raw)) {
		const pub = createPublicKey(createPrivateKey(raw));
		return {
			publicKey: pub,
			raw: publicKeyRawBytes(pub),
			keyId: keyIdFromKey(pub),
			alg: algForKey(pub),
			secret: true,
		};
	}
	const pub = parsePublicKeyText(raw);
	return {
		publicKey: pub,
		raw: publicKeyRawBytes(pub),
		keyId: keyIdFromKey(pub),
		alg: algForKey(pub),
		secret: false,
	};
}
