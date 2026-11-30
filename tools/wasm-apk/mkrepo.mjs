#!/usr/bin/env node
/*
 * mkrepo.mjs - build a REAL apk v2 repository containing wasm-only packages.
 *
 * Layout produced under the guest root:
 *   /repo/wasm/wasm32/APKINDEX.tar.gz
 *   /repo/wasm/wasm32/hello-1.0-r0.apk
 *
 * The .apk is the apk 2.x format used by apk-tools 2.14: two concatenated gzip
 * members.  The first member is the control tar (.PKGINFO), the second is the
 * data tar.  Both tars are genuine ustar archives written by the small writer
 * below.  The index package checksum is SHA1 over the stored control gzip
 * member (C:Q1<base64>) and the .PKGINFO datahash is SHA256 over the stored
 * data gzip member; apk-tools hashes the compressed sections as it reads the
 * package and verifies both on install.  Inserting an x86_64 ELF payload is
 * impossible here because the payload bytes come from hello.wasm, and the
 * resulting file is checked for the wasm magic by check-apk.mjs.
 *
 * No network, no signing key, no official Alpine package is used.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PKG_NAME = "hello";
const PKG_VERSION = "1.0-r0";
const PKG_ARCH = "wasm32";
const BUILD_TIME = 1700000000; // deterministic index/package timestamps

/** Write one 512-byte ustar header. */
function tarHeader(name, size, mode, type = "0") {
	const h = Buffer.alloc(512);
	h.write(name, 0, 100, "utf8"); // name
	h.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii"); // mode
	h.write("0000000\0", 108, 8, "ascii"); // uid
	h.write("0000000\0", 116, 8, "ascii"); // gid
	h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii"); // size
	h.write(BUILD_TIME.toString(8).padStart(11, "0") + "\0", 136, 12, "ascii"); // mtime
	h.fill(0x20, 148, 156); // checksum field spaces
	h.write(type, 156, 1, "ascii"); // typeflag
	h.write("ustar\0", 257, 6, "ascii"); // magic
	h.write("00", 263, 2, "ascii"); // version
	h.write("root", 265, 32, "ascii"); // uname
	h.write("root", 297, 32, "ascii"); // gname
	// devmajor/devminor stay "0000000\0"
	h.write("0000000\0", 329, 8, "ascii");
	h.write("0000000\0", 337, 8, "ascii");
	let sum = 0;
	for (const b of h) sum += b;
	h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
	return h;
}

function tarEntry(name, data, mode, type = "0", checksum = "") {
	const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
	if (body.length > 0o77777777777) throw new Error(`tar entry too large: ${name}`);
	const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
	const parts = [];
	if (checksum) {
		// apk v2 stores per-file checksums in a PAX extended header named
		// APK-TOOLS.checksum.SHA1.  Without it apk warns "packages without
		// embedded checksums" and marks the package's files broken.
		const record = `APK-TOOLS.checksum.SHA1=${checksum}\n`;
		let total = Buffer.byteLength(record) + 2;
		let text;
		for (;;) {
			text = `${total} ${record}`;
			const actual = Buffer.byteLength(text);
			if (actual === total) break;
			total = actual;
		}
		const pax = Buffer.from(text, "utf8");
		parts.push(tarHeader(`PaxHeaders.0/${name}`, pax.length, 0o644, "x"));
		parts.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512));
	}
	parts.push(tarHeader(name, body.length, mode, type), body, pad);
	return Buffer.concat(parts);
}

/** A ustar archive; `endBlocks` is normally the two required zero blocks. */
function tar(entries, endBlocks = 1024) {
	return Buffer.concat([
		...entries.map(([name, data, mode, type, checksum]) =>
			tarEntry(name, data, mode, type, checksum)),
		Buffer.alloc(endBlocks),
	]);
}

/**
 * Compile the wasm payload with the repository's existing wasm32-linux
 * sysroot.  This is a real compile+link, not a copied fixture.
 */
export function buildHelloWasm(root, outFile) {
	const sysroot = process.env.WASM_LINUX_SYSROOT ||
		path.join(root, "build", "wasm-linux", "sysroot");
	const crt1 = path.join(sysroot, "lib", "crt1.o");
	const libc = path.join(sysroot, "lib", "libc.a");
	for (const f of [crt1, libc]) {
		if (!fs.existsSync(f)) throw new Error(`missing ${f}; build tools/wasm-linux first`);
	}
	const clang = process.env.CLANG || "clang";
	const args = [
		"--target=wasm32", "-matomics", "-mbulk-memory", "-O2",
		`--sysroot=${sysroot}`, "-nostdlib", "-static",
		"-Wl,--no-entry", "-Wl,--export=_start", "-Wl,--export=__heap_base",
		"-Wl,--stack-first", "-Wl,-z,stack-size=1048576",
		crt1, path.join(root, "tools", "wasm-apk", "hello.c"), libc,
		"-o", outFile,
	];
	const r = spawnSync(clang, args, { encoding: "utf8" });
	if (r.status !== 0) {
		throw new Error(`hello.wasm compile failed (${r.status}):\n${r.stderr || r.stdout}`);
	}
	return outFile;
}

/**
 * Create the repository and package.  `helloWasm` is the bytes of the wasm
 * payload; `root` is a host directory that linux-host.mjs will expose as "/".
 */
export function createRepo({ root, helloWasm }) {
	const wasm = fs.readFileSync(helloWasm);
	if (wasm.length < 8 || wasm[0] !== 0x00 || wasm[1] !== 0x61 ||
	    wasm[2] !== 0x73 || wasm[3] !== 0x6d) {
		throw new Error(`${helloWasm} is not a wasm module (no \\0asm magic)`);
	}

	const readme = Buffer.from(
		"Installed by the wasm32-linux apk-tools demo.\n" +
		"This payload is a wasm module; no ELF files are present.\n",
		"utf8");
	const installedSize = wasm.length + readme.length;

	const dataTar = tar([
		["usr/", Buffer.alloc(0), 0o755, "5"],
		["usr/bin/", Buffer.alloc(0), 0o755, "5"],
		["usr/bin/hello", wasm, 0o755, "0",
			createHash("sha1").update(wasm).digest("hex")],
		["usr/share/", Buffer.alloc(0), 0o755, "5"],
		["usr/share/hello/", Buffer.alloc(0), 0o755, "5"],
		["usr/share/hello/README", readme, 0o644, "0",
			createHash("sha1").update(readme).digest("hex")],
	]);

	const dataGz = zlib.gzipSync(dataTar, { level: 9 });
	const dataHash = createHash("sha256").update(dataGz).digest("hex");

	const pkginfo = Buffer.from([
		"# Generated by tools/wasm-apk/mkrepo.mjs",
		`pkgname = ${PKG_NAME}`,
		`pkgver = ${PKG_VERSION}`,
		`arch = ${PKG_ARCH}`,
		`size = ${installedSize}`,
		"origin = hello",
		"pkgdesc = wasm32-linux hello (no ELF)",
		"url = https://example.invalid/wasm-apk",
		"commit = wasm-apk-local",
		"maintainer = wasm-apk",
		`builddate = ${BUILD_TIME}`,
		`datahash = ${dataHash}`,
		"",
	].join("\n"), "utf8");
	const controlTar = tar([
		[".PKGINFO", pkginfo, 0o644, "0"],
	], 512); // one zero block: apk's tar parser continues into the data member

	// Two gzip members concatenated: control tar, then data tar.  apk's
	// gunzip mpart parser reinitializes inflate at each member boundary and
	// hashes the stored (compressed) bytes of each member, which is what the
	// index C: checksum and .PKGINFO datahash cover.
	const controlGz = zlib.gzipSync(controlTar, { level: 9 });
	const identity = createHash("sha1").update(controlGz).digest("base64");
	const apk = Buffer.concat([controlGz, dataGz]);

	const repoDir = path.join(root, "repo", "wasm", PKG_ARCH);
	fs.mkdirSync(repoDir, { recursive: true });
	const apkName = `${PKG_NAME}-${PKG_VERSION}.apk`;
	fs.writeFileSync(path.join(repoDir, apkName), apk);

	const indexEntry = [
		`C:Q1${identity}`,
		`P:${PKG_NAME}`,
		`V:${PKG_VERSION}`,
		`A:${PKG_ARCH}`,
		`S:${apk.length}`,
		`I:${installedSize}`,
		"T:wasm32-linux hello (no ELF)",
		"U:https://example.invalid/wasm-apk",
		"L:MIT",
		"o:hello",
		"m:wasm-apk",
		`t:${BUILD_TIME}`,
		"",
	].join("\n");
	const indexTar = tar([
		["DESCRIPTION", "wasm32-linux local repository (wasm payloads only)\n", 0o644, "0"],
		["APKINDEX", indexEntry, 0o644, "0"],
	]);
	fs.writeFileSync(path.join(repoDir, "APKINDEX.tar.gz"),
		zlib.gzipSync(indexTar, { level: 9 }));

	return {
		repoDir,
		apkPath: path.join(repoDir, apkName),
		apkBytes: apk.length,
		controlTar,
		dataTar,
		identity,
		dataHash,
		installedSize,
	};
}

// CLI: node tools/wasm-apk/mkrepo.mjs --root <host-root> [--hello <wasm>]
if (import.meta.url === `file://${process.argv[1]}`) {
	const args = process.argv.slice(2);
	let root = "";
	let hello = "";
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--root") root = args[++i];
		else if (args[i] === "--hello") hello = args[++i];
		else throw new Error(`unknown argument: ${args[i]}`);
	}
	if (!root) throw new Error("usage: mkrepo.mjs --root <host-root> [--hello <wasm>]");
	const repoRoot = path.resolve(root);
	fs.mkdirSync(repoRoot, { recursive: true });
	if (!hello) {
		hello = path.join(repoRoot, "hello.wasm");
		buildHelloWasm(path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", ".."), hello);
	}
	const info = createRepo({ root: repoRoot, helloWasm: hello });
	console.log(`repo: ${info.repoDir}`);
	console.log(`apk:  ${info.apkPath} (${info.apkBytes} bytes)`);
	console.log(`control sha1 Q1${info.identity}`);
	console.log(`data sha256 ${info.dataHash}`);
}
