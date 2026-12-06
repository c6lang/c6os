#!/usr/bin/env node
/*
 * mkpkg.mjs — pack a `c6os-app/1` package directory into a deterministic tar.
 *
 *   node tools/guest-installer/mkpkg.mjs <pkg-dir> --out <pkg.tar>
 *        [--update-hashes] [--quiet]
 *
 * `docs/c6os-wasm-linux-app.md` §0.2: the container is a ustar whose first
 * regular member is `manifest.json`; every artifact named by the manifest is a
 * member at `artifacts[].path` with the leading '/' stripped.  This tool is the
 * "pack" step before signing: it re-reads every artifact from disk, refuses to
 * pack when the declared `sha256`/`size` disagree (unless --update-hashes says
 * to adopt the bytes), and writes mtime 0 / uid 0 / gid 0 with members sorted,
 * so the same directory always yields the same tar.
 *
 * It shares the canonical container writer/reader with `tools/c6app-manifest.mjs`
 * (the same code `tools/c6app-sign.mjs` and the installer verify with), so a tar
 * packed here is byte-identical to what `c6app-sign sign <pkg-dir>` would pack.
 *
 * Exit codes: 0 ok, 2 usage/bad manifest or missing artifact, 3 hash mismatch.
 */
import fs from 'node:fs';
import path from 'node:path';

import { createHash } from 'node:crypto';

import {
	MANIFEST_NAME,
	PackageError,
	packPackage,
	validateManifest,
} from '../c6app-manifest.mjs';

const EXIT = { OK: 0, MANIFEST: 2, HASH: 3 };

const USAGE = `usage: node tools/guest-installer/mkpkg.mjs <pkg-dir> --out <pkg.tar>
   [--update-hashes] [--quiet]

  <pkg-dir>      directory holding manifest.json and the artifact files
  --out          the tar to write (required)
  --update-hashes  adopt the on-disk sha256/size instead of refusing a mismatch
`;

function die(message, code = EXIT.MANIFEST) {
	const err = new Error(message);
	err.exitCode = code;
	throw err;
}

function parse(argv) {
	const flags = { out: null, 'update-hashes': false, quiet: false, help: false };
	const positional = [];
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--out') { flags.out = argv[i + 1]; i += 1; }
		else if (a === '--update-hashes') flags['update-hashes'] = true;
		else if (a === '--quiet') flags.quiet = true;
		else if (a === '-h' || a === '--help') flags.help = true;
		else if (a.startsWith('-')) die(`unknown option ${a}`);
		else positional.push(a);
	}
	if (!flags.help && positional.length !== 1) die('mkpkg needs exactly one <pkg-dir> (or --help)');
	return { positional, flags };
}

/** Every regular file under `dir`, relative, sorted; `manifest.json` omitted. */
function regularFilesUnder(dir, exclude) {
	const out = new Map();
	const walk = (current) => {
		for (const d of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const full = path.join(current, d.name);
			if (d.isDirectory()) walk(full);
			else if (d.isFile() && !exclude.has(path.resolve(full))) {
				const rel = path.relative(dir, full).split(path.sep).join('/');
				if (rel === MANIFEST_NAME) continue;
				out.set(rel, fs.readFileSync(full));
			}
		}
	};
	walk(dir);
	return out;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function main() {
	const { positional, flags } = parse(process.argv.slice(2));
	if (flags.help) { process.stdout.write(USAGE); return EXIT.OK; }
	if (!flags.out) die('--out is required');
	const pkgDir = path.resolve(positional[0]);
	if (!fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) {
		die(`${positional[0]}: not a directory`);
	}
	const manifestPath = path.join(pkgDir, MANIFEST_NAME);
	let manifest;
	try {
		manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
	} catch (err) {
		die(`${manifestPath}: ${err.message}`);
	}
	const issues = validateManifest(manifest);
	if (issues.length) {
		die(`${manifestPath}: ${issues.slice(0, 4).join('; ')}` +
			(issues.length > 4 ? `; …and ${issues.length - 4} more` : ''));
	}

	const outFile = path.resolve(flags.out);
	const files = regularFilesUnder(pkgDir, new Set([outFile]));
	const artifacts = [];
	const problems = [];
	for (const [i, a] of manifest.artifacts.entries()) {
		const member = a.path.replace(/^\/+/, '');
		const bytes = files.get(member);
		if (!bytes) {
			problems.push(`artifacts[${i}] ${a.path}: no file ${JSON.stringify(member)} under ${pkgDir}`);
			continue;
		}
		const actual = { sha256: sha256(bytes), size: bytes.length };
		const declared = { sha256: String(a.sha256 || ''), size: Number(a.size) };
		if (actual.sha256 !== declared.sha256 || actual.size !== declared.size) {
			problems.push(`artifacts[${i}] ${a.path}: declared ${declared.sha256.slice(0, 16)}…/${declared.size} B ` +
				`but the file is ${actual.sha256.slice(0, 16)}…/${actual.size} B`);
		}
		artifacts.push({ ...a, ...actual });
	}
	if (problems.length && !flags['update-hashes']) {
		die(`${manifestPath}: ${problems.join('; ')} (pass --update-hashes to adopt the on-disk bytes)`, EXIT.HASH);
	}
	const packed = { ...manifest, artifacts };

	let bytes;
	try {
		bytes = packPackage(packed, files);
	} catch (err) {
		die(`${outFile}: ${err instanceof PackageError ? err.message : err.message}`);
	}
	fs.mkdirSync(path.dirname(outFile), { recursive: true });
	fs.writeFileSync(outFile, bytes);
	if (!flags.quiet) {
		const app = packed.app || {};
		process.stdout.write(
			`mkpkg: ${app.name || '?'}@${app.version || '?'} -> ${outFile} ` +
			`(${artifacts.length} artifact(s), ${bytes.length} B)\n`,
		);
	}
	return EXIT.OK;
}

main().then((code) => process.exit(code)).catch((err) => {
	process.stderr.write(`mkpkg: ${(err && err.message) || err}\n`);
	process.exit((err && err.exitCode) || EXIT.MANIFEST);
});