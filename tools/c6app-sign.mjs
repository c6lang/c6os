#!/usr/bin/env node
/*
 * c6app-sign.mjs — sign, verify and manage trust for `c6os-app/1` packages.
 *
 *   node tools/c6app-sign.mjs keygen --out DIR [--alg ed25519|ecdsa-p256-sha256] [--force]
 *   node tools/c6app-sign.mjs sign <pkg-dir> --key k.pem --role publisher [--out out.tar]
 *   node tools/c6app-sign.mjs sign --tar in.tar --key k.pem --role publisher --out out.tar
 *   node tools/c6app-sign.mjs verify <pkg-dir|pkg.tar|manifest.json> --trust-dir DIR
 *                                    [--policy require|allow-unsigned|strict]
 *                                    [--revoked-dir DIR] [--json]
 *                                    [--tofu-seen FILE] [--tofu-confirm]
 *   node tools/c6app-sign.mjs trust add DIR <private.pem|public.pem|key.pub>
 *   node tools/c6app-sign.mjs trust remove DIR <keyId>
 *   node tools/c6app-sign.mjs trust list DIR [--json]
 *   node tools/c6app-sign.mjs trust revoke DIR <keyId> [--undo]
 *   node tools/c6app-sign.mjs id --key k.pem
 *   node tools/c6app-sign.mjs digest <pkg-dir|pkg.tar|manifest.json>
 *
 * `sign <pkg-dir>` is also the packer: it writes a deterministic tar (manifest
 * first) and keeps the artifact hashes already declared in manifest.json unless
 * `--update-hashes` asks it to adopt the bytes on disk.  Never sign a package
 * whose declaration you have not looked at.
 *
 * Exit codes (documented in SIGNING.md and --help):
 *   0  ok
 *   1  the package was rejected (bad/absent/revoked signature, digest or
 *      artifact mismatch, policy failure, TOFU rotation without confirmation)
 *   2  usage error (bad arguments, unreadable package, malformed manifest)
 *   3  key/trust material error (missing/unreadable key, unusable trust dir,
 *      trust anchor that does not match its keyId)
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
	MANIFEST_NAME,
	POLICIES,
	PackageError,
	ROLES,
	defaultRevokedDir,
	encodeTarMember,
	formatTrustKey,
	generateKeyPair,
	inspectPublicKeyText,
	isRevoked,
	listTrustKeys,
	loadTrustKey,
	manifestDigest,
	packPackage,
	readPackage,
	signPackageManifest,
	trustKeyPath,
	tofuCheck,
	tofuCommit,
	validateManifest,
	verifyPackage,
	verifyPackageDir,
} from './c6app-manifest.mjs';

const EXIT = { OK: 0, VERIFY: 1, USAGE: 2, MATERIAL: 3 };

class CliError extends Error {
	constructor(message, exitCode = EXIT.USAGE) {
		super(message);
		this.name = 'CliError';
		this.exitCode = exitCode;
	}
}

const USAGE = `usage:
  c6app-sign.mjs keygen --out DIR [--alg ed25519|ecdsa-p256-sha256] [--force]
  c6app-sign.mjs sign <pkg-dir> --key k.pem --role publisher [--out out.tar] [--update-hashes]
  c6app-sign.mjs sign --tar in.tar --key k.pem --role publisher [--out out.tar] [--update-hashes]
  c6app-sign.mjs verify <pkg-dir|pkg.tar|manifest.json> [--trust-dir DIR]
                        [--policy ${POLICIES.join('|')}] [--revoked-dir DIR] [--json]
                        [--tofu-seen FILE] [--tofu-confirm]
  c6app-sign.mjs trust add DIR <private.pem|public.pem|key.pub>
  c6app-sign.mjs trust remove DIR <keyId>
  c6app-sign.mjs trust list DIR [--json]
  c6app-sign.mjs trust revoke DIR <keyId> [--undo]
  c6app-sign.mjs id --key k.pem
  c6app-sign.mjs digest <pkg-dir|pkg.tar|manifest.json>

roles: ${ROLES.join(' / ')}
exit:  0 ok, 1 package rejected, 2 usage, 3 key/trust material
`;

function parse(argv, spec) {
	const positional = [];
	const flags = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') {
			positional.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith('--')) {
			const eq = arg.indexOf('=');
			const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
			if (name === 'help') {
				flags.help = true;
				continue;
			}
			const kind = spec[name];
			if (kind === undefined) throw new CliError(`unknown option --${name}`);
			if (kind === 'bool') {
				if (eq >= 0) throw new CliError(`option --${name} takes no value`);
				flags[name] = true;
				continue;
			}
			if (eq >= 0) {
				flags[name] = arg.slice(eq + 1);
			} else {
				if (i + 1 >= argv.length) throw new CliError(`option --${name} needs a value`);
				flags[name] = argv[i += 1];
			}
			continue;
		}
		if (arg.startsWith('-') && arg !== '-') throw new CliError(`unknown option ${arg}`);
		positional.push(arg);
	}
	return { positional, flags };
}

function requireFlag(flags, name, what = `--${name}`) {
	if (typeof flags[name] !== 'string' || flags[name] === '') {
		throw new CliError(`${what} is required`);
	}
	return flags[name];
}

function out(text) {
	process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function readJsonFile(file, exitCode = EXIT.USAGE) {
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch (err) {
		throw new CliError(`${file}: ${err.message}`, exitCode);
	}
	try {
		return { text, json: JSON.parse(text) };
	} catch (err) {
		throw new CliError(`${file}: invalid JSON: ${err.message}`, EXIT.USAGE);
	}
}

function loadManifestFromDir(dir) {
	const file = path.join(dir, MANIFEST_NAME);
	const { json } = readJsonFile(file);
	const issues = validateManifest(json, { baseName: file });
	if (issues.length) throw new CliError(`${file}: ${issues.join('; ')}`, EXIT.USAGE);
	return json;
}

function regularFilesUnder(dir, exclude = new Set()) {
	const files = new Map();
	const walk = (rel) => {
		const abs = path.join(dir, rel);
		for (const ent of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const childRel = rel ? `${rel}/${ent.name}` : ent.name;
			const childAbs = path.join(dir, childRel);
			if (exclude.has(path.resolve(childAbs))) continue;
			if (ent.isDirectory()) walk(childRel);
			else if (ent.isFile()) files.set(childRel, fs.readFileSync(childAbs));
		}
	};
	walk('');
	return files;
}

const sha256hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

function cmdKeygen(argv) {
	const { flags } = parse(argv, { out: 'value', alg: 'value', force: 'bool', help: 'bool' });
	if (flags.help) return out(USAGE);
	const dir = path.resolve(requireFlag(flags, 'out'));
	const alg = flags.alg || 'ed25519';
	const privateFile = path.join(dir, 'c6app-signing.pem');
	const publicFile = path.join(dir, 'c6app-signing.pub');
	const trustFile = path.join(dir, 'trust.pub');
	for (const file of [privateFile, publicFile, trustFile]) {
		if (fs.existsSync(file) && !flags.force) {
			throw new CliError(`${file} already exists (use --force to overwrite)`, EXIT.MATERIAL);
		}
	}
	const pair = generateKeyPair({ alg });
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(privateFile, pair.privateKeyPem, { mode: 0o600 });
	fs.writeFileSync(publicFile, pair.publicKeyPem);
	/* A trust.d-shaped copy of the public key, ready for `trust add`. */
	fs.writeFileSync(trustFile, formatTrustKey(pair.rawPublicKey, { keyId: pair.keyId, alg: pair.alg }));
	out(`keygen: keyId ${pair.keyId} (${pair.alg})`);
	out(`private ${privateFile}`);
	out(`public  ${publicFile}`);
	out(`trust   ${trustFile}   (cp into <trust.d>/${pair.keyId}.pub)`);
	return EXIT.OK;
}

function cmdSign(argv) {
	const { positional, flags } = parse(argv, {
		tar: 'value', key: 'value', role: 'value', out: 'value', alg: 'value',
		'update-hashes': 'bool', help: 'bool',
	});
	if (flags.help) return out(USAGE);
	const role = flags.role || 'publisher';
	if (!ROLES.includes(role)) throw new CliError(`--role ${role} is not ${ROLES.join('/')}`);
	/* Argument shape first, then the key: usage errors must not look like
	 * missing key material (and vice versa). */
	if (flags.tar && positional.length) {
		throw new CliError('give either a <pkg-dir> or --tar <pkg.tar>, not both');
	}
	if (!flags.tar) {
		if (positional.length !== 1) throw new CliError('sign needs exactly one <pkg-dir> (or --tar <pkg.tar>)');
		const target = positional[0];
		if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
			throw new CliError(`${target}: not a directory`, EXIT.USAGE);
		}
	}
	const keyFile = requireFlag(flags, 'key', '--key');
	let privateKeyPem;
	try {
		privateKeyPem = fs.readFileSync(path.resolve(keyFile));
	} catch (err) {
		throw new CliError(`${keyFile}: ${err.message}`, EXIT.MATERIAL);
	}

	if (flags.tar) {
		const tarFile = path.resolve(flags.tar);
		let pkg;
		try {
			pkg = readPackage(fs.readFileSync(tarFile), tarFile);
		} catch (err) {
			throw new CliError(err.message, EXIT.USAGE);
		}
		const manifest = loadManifestJsonText(pkg.manifestText, tarFile);
		const files = new Map(pkg.members.filter((m) => m.type === 'file').map((m) => [m.name, m.data]));
		const bytesFor = (p) => files.get(normalizeTarName(p));
		let toSign = manifest;
		if (flags['update-hashes']) toSign = withHashesFrom(toSign, bytesFor);
		const issues = hashIssues(toSign, bytesFor);
		if (issues.length) throw new CliError(issues.join('; '), EXIT.VERIFY);
		let signed;
		try {
			signed = signPackageManifest(toSign, privateKeyPem, { role, alg: flags.alg });
		} catch (err) {
			throw new CliError(err.message, EXIT.MATERIAL);
		}
		const members = pkg.members
			.filter((m) => m.type === 'file' && path.posix.basename(m.name) !== MANIFEST_NAME);
		const parts = [encodeTarMember(MANIFEST_NAME, Buffer.from(`${JSON.stringify(signed, null, 2)}\n`, 'utf8'))];
		for (const m of members) parts.push(encodeTarMember(m.name, m.data));
		const outFile = path.resolve(flags.out || tarFile.replace(/\.tar$/, '') + '.signed.tar');
		writeOut(outFile, Buffer.concat(parts));
		reportSigned(signed, outFile);
		return EXIT.OK;
	}

	const dir = positional[0];
	const outFile = path.resolve(flags.out || `${path.basename(path.resolve(dir))}.tar`);
	const manifest = loadManifestFromDir(dir);
	const files = regularFilesUnder(dir, new Set([outFile]));
	const bytesFor = (p) => files.get(normalizeTarName(p));
	let toSign = manifest;
	if (flags['update-hashes']) toSign = withHashesFrom(toSign, bytesFor);
	const issues = hashIssues(toSign, bytesFor);
	if (issues.length) throw new CliError(issues.join('; '), EXIT.VERIFY);
	let signed;
	try {
		signed = signPackageManifest(toSign, privateKeyPem, { role, alg: flags.alg });
	} catch (err) {
		throw new CliError(err.message, EXIT.MATERIAL);
	}
	const packed = new Map(files);
	packed.delete(MANIFEST_NAME);
	writeOut(outFile, packPackage(signed, packed));
	reportSigned(signed, outFile);
	return EXIT.OK;
}

function loadManifestJsonText(text, name) {
	let json;
	try {
		json = JSON.parse(text);
	} catch (err) {
		throw new CliError(`${name}: invalid manifest JSON: ${err.message}`, EXIT.USAGE);
	}
	const issues = validateManifest(json, { baseName: name });
	if (issues.length) throw new CliError(`${name}: ${issues.join('; ')}`, EXIT.USAGE);
	return json;
}

const normalizeTarName = (p) => String(p).replace(/^\.\//, '').replace(/^\/+/, '');

function withHashesFrom(manifest, bytesFor) {
	return {
		...manifest,
		artifacts: manifest.artifacts.map((a) => {
			const bytes = bytesFor(a.path);
			if (!bytes) throw new CliError(`${a.path}: artifact bytes are missing from the package`, EXIT.VERIFY);
			return { ...a, sha256: sha256hex(bytes), size: bytes.length };
		}),
	};
}

function hashIssues(manifest, bytesFor) {
	const issues = [];
	for (const a of manifest.artifacts) {
		const bytes = bytesFor(a.path);
		if (!bytes) {
			issues.push(`${a.path}: artifact bytes are missing from the package`);
			continue;
		}
		if (bytes.length !== a.size) issues.push(`${a.path}: size ${bytes.length} != ${a.size} declared`);
		else if (sha256hex(bytes) !== String(a.sha256).toLowerCase()) {
			issues.push(`${a.path}: sha256 does not match the declared ${a.sha256}`);
		}
	}
	return issues;
}

function writeOut(file, bytes) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, bytes);
}

function reportSigned(manifest, outFile) {
	const id = manifest.signatures?.[manifest.signatures.length - 1];
	out(`signed ${manifest.app?.name ?? '(unnamed)'}@${manifest.app?.version ?? '?'} ` +
		`keyId=${id?.keyId ?? '(none)'} role=${id?.role ?? '?'} digest=${manifestDigest(manifest)}`);
	out(`wrote ${outFile} (${fs.statSync(outFile).size} bytes)`);
}

function cmdVerify(argv) {
	const { positional, flags } = parse(argv, {
		'trust-dir': 'value', policy: 'value', 'revoked-dir': 'value', json: 'bool',
		'tofu-seen': 'value', 'tofu-confirm': 'bool', help: 'bool',
	});
	if (flags.help) return out(USAGE);
	if (positional.length !== 1) throw new CliError('verify needs exactly one <pkg-dir|pkg.tar|manifest.json>');
	const target = positional[0];
	const policy = flags.policy || 'require';
	if (!POLICIES.includes(policy)) {
		throw new CliError(`--policy ${policy} is not ${POLICIES.join('/')}`);
	}
	if (!fs.existsSync(target)) throw new CliError(`${target}: no such file or directory`, EXIT.USAGE);
	const opts = {
		trustDir: flags['trust-dir'] ? path.resolve(flags['trust-dir']) : null,
		revokedDir: flags['revoked-dir'] ? path.resolve(flags['revoked-dir']) : null,
		policy,
	};
	if (!opts.trustDir && policy !== 'allow-unsigned') {
		throw new CliError(`--trust-dir is required under policy ${policy}`, EXIT.MATERIAL);
	}
	if (opts.trustDir && !fs.existsSync(opts.trustDir)) {
		throw new CliError(`${opts.trustDir}: trust directory does not exist`, EXIT.MATERIAL);
	}
	let result;
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
		result = verifyPackageDir(target, opts);
	} else {
		let bytes;
		try {
			bytes = fs.readFileSync(target);
		} catch (err) {
			throw new CliError(`${target}: ${err.message}`, EXIT.USAGE);
		}
		result = verifyPackage(bytes, { ...opts, name: target });
	}

	/* §8.3 TOFU: pin the signer per app; a rotation needs --tofu-confirm. */
	if (flags['tofu-seen'] && result.ok && result.signerKeyId && result.manifest?.app?.name) {
		const seenFile = path.resolve(flags['tofu-seen']);
		const app = result.manifest.app.name;
		try {
			const check = tofuCheck(seenFile, { app, keyId: result.signerKeyId, confirm: !!flags['tofu-confirm'] });
			result.tofu = check;
			if (!check.ok) {
				result.ok = false;
				result.code = check.code;
				result.reasons.push(check.reason);
			} else if (check.status === 'first' || check.status === 'rotation') {
				tofuCommit(seenFile, { app, keyId: result.signerKeyId });
				result.reasons.push(`TOFU: ${check.status} pin for app '${app}' updated to ${result.signerKeyId}`);
			}
		} catch (err) {
			throw new CliError(`TOFU record ${seenFile}: ${err.message}`, EXIT.MATERIAL);
		}
	}

	if (flags.json) {
		out(JSON.stringify({
			ok: result.ok,
			code: result.code,
			policy: result.policy,
			digest: result.digest,
			signerKeyId: result.signerKeyId,
			signerRole: result.signerRole,
			insecure: result.insecure,
			app: result.manifest?.app
				? { name: result.manifest.app.name, version: result.manifest.app.version, abi: result.manifest.app.abi }
				: null,
			reasons: result.reasons,
			signatures: result.signatures,
			artifacts: result.artifacts,
			tofu: result.tofu ?? null,
		}, null, 2));
	} else if (result.ok) {
		out(`ok ${target}`);
		out(`   policy ${result.policy}  digest ${result.digest ?? '(none)'}`);
		out(`   signer ${result.signerKeyId ?? '(none)'} role=${result.signerRole ?? '(none)'}` +
			(result.insecure ? '  insecure=true' : ''));
		if (result.artifacts?.skipped) out(`   artifacts: skipped (${result.artifacts.reasons[0]})`);
		for (const r of result.reasons) out(`   note ${r}`);
	} else {
		out(`FAIL ${target} (${result.code ?? 'unknown'})`);
		for (const r of result.reasons) out(`   ${r}`);
	}
	return result.ok ? EXIT.OK : EXIT.VERIFY;
}

function cmdTrust(argv) {
	const [sub, ...rest] = argv;
	const { positional, flags } = parse(rest, { json: 'bool', undo: 'bool', help: 'bool' });
	if (flags.help || !sub) return out(USAGE);
	if (sub === 'add') {
		if (positional.length !== 2) throw new CliError('trust add DIR <key-file>');
		const dir = path.resolve(positional[0]);
		const keyFile = positional[1];
		let text;
		try {
			text = fs.readFileSync(keyFile, 'utf8');
		} catch (err) {
			throw new CliError(`${keyFile}: ${err.message}`, EXIT.MATERIAL);
		}
		let info;
		try {
			info = inspectPublicKeyText(text);
		} catch (err) {
			throw new CliError(`${keyFile}: ${err.message}`, EXIT.MATERIAL);
		}
		fs.mkdirSync(dir, { recursive: true });
		const file = trustKeyPath(dir, info.keyId);
		fs.writeFileSync(file, formatTrustKey(info.raw, { keyId: info.keyId, alg: info.alg }));
		out(`trust add: ${info.keyId} (${info.alg}) -> ${file}`);
		return EXIT.OK;
	}
	if (sub === 'remove') {
		if (positional.length !== 2) throw new CliError('trust remove DIR <keyId>');
		const dir = path.resolve(positional[0]);
		const keyId = positional[1];
		const file = trustKeyPath(dir, keyId);
		if (!fs.existsSync(file)) throw new CliError(`${file}: no such trust anchor`, EXIT.MATERIAL);
		fs.unlinkSync(file);
		out(`trust remove: ${keyId} (${file})`);
		return EXIT.OK;
	}
	if (sub === 'list') {
		if (positional.length !== 1) throw new CliError('trust list DIR');
		const dir = path.resolve(positional[0]);
		if (!fs.existsSync(dir)) throw new CliError(`${dir}: trust directory does not exist`, EXIT.MATERIAL);
		const entries = listTrustKeys(dir).map((keyId) => {
			const revoked = isRevoked(defaultRevokedDir(dir), keyId);
			let alg = null;
			let error = null;
			try {
				const loaded = loadTrustKey(dir, keyId);
				alg = loaded?.alg ?? null;
				error = loaded?.error ?? null;
			} catch (err) {
				error = err.message;
			}
			return { keyId, alg, revoked, error };
		});
		if (flags.json) out(JSON.stringify({ trustDir: dir, keys: entries }, null, 2));
		else {
			out(`trust ${dir}: ${entries.length} anchor(s)`);
			for (const e of entries) {
				out(`  ${e.keyId}  ${e.alg ?? '(unreadable)'}${e.revoked ? '  REVOKED' : ''}` +
					(e.error ? `  ${e.error}` : ''));
			}
		}
		return EXIT.OK;
	}
	if (sub === 'revoke') {
		if (positional.length !== 2) throw new CliError('trust revoke DIR <keyId> [--undo]');
		const dir = path.resolve(positional[0]);
		const keyId = positional[1];
		const revokedDir = defaultRevokedDir(dir);
		const file = path.join(revokedDir, keyId);
		if (flags.undo) {
			if (fs.existsSync(file)) fs.unlinkSync(file);
			out(`trust revoke --undo: ${keyId}`);
			return EXIT.OK;
		}
		fs.mkdirSync(revokedDir, { recursive: true });
		fs.writeFileSync(file, `# revoked ${new Date().toISOString()}\n`);
		out(`trust revoke: ${keyId} -> ${file}`);
		return EXIT.OK;
	}
	throw new CliError(`unknown trust subcommand '${sub}' (add/remove/list/revoke)`);
}

function cmdId(argv) {
	const { flags } = parse(argv, { key: 'value', help: 'bool' });
	if (flags.help) return out(USAGE);
	const keyFile = requireFlag(flags, 'key', '--key');
	let text;
	try {
		text = fs.readFileSync(keyFile, 'utf8');
	} catch (err) {
		throw new CliError(`${keyFile}: ${err.message}`, EXIT.MATERIAL);
	}
	let info;
	try {
		info = inspectPublicKeyText(text);
	} catch (err) {
		throw new CliError(`${keyFile}: ${err.message}`, EXIT.MATERIAL);
	}
	out(`keyId ${info.keyId}`);
	out(`alg ${info.alg}`);
	if (info.secret) out(`public ${info.raw.toString('base64')}`);
	return EXIT.OK;
}

function cmdDigest(argv) {
	const { positional, flags } = parse(argv, { help: 'bool' });
	if (flags.help) return out(USAGE);
	if (positional.length !== 1) throw new CliError('digest needs exactly one <pkg-dir|pkg.tar|manifest.json>');
	const target = positional[0];
	let json;
	if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
		json = loadManifestFromDir(target);
	} else {
		let text;
		if (fs.existsSync(target)) text = fs.readFileSync(target, 'utf8');
		else throw new CliError(`${target}: no such file or directory`, EXIT.USAGE);
		let pkg;
		try {
			pkg = readPackage(fs.readFileSync(target), target);
		} catch (err) {
			throw new CliError(err.message, EXIT.USAGE);
		}
		json = loadManifestJsonText(pkg.manifestText, target);
	}
	out(manifestDigest(json));
	return EXIT.OK;
}

async function main(argv) {
	const [cmd, ...rest] = argv;
	if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
		out(USAGE);
		return EXIT.OK;
	}
	switch (cmd) {
		case 'keygen': return cmdKeygen(rest);
		case 'sign': return cmdSign(rest);
		case 'verify': return cmdVerify(rest);
		case 'trust': return cmdTrust(rest);
		case 'id': return cmdId(rest);
		case 'digest': return cmdDigest(rest);
		default:
			throw new CliError(`unknown command '${cmd}' (see --help)`);
	}
}

main(process.argv.slice(2)).then((code) => {
	process.exitCode = code;
}).catch((err) => {
	const exitCode = err instanceof CliError
		? err.exitCode
		: err instanceof PackageError ? EXIT.MATERIAL : EXIT.MATERIAL;
	process.stderr.write(`c6app-sign: ${err instanceof PackageError || err instanceof CliError ? err.message : err.stack}\n`);
	process.exitCode = exitCode;
});