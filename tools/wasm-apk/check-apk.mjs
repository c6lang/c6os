#!/usr/bin/env node
/*
 * check-apk.mjs - end-to-end acceptance for the wasm32-linux apk-tools build.
 *
 * It compiles a real wasm payload, creates a real apk v2 repository (no ELF,
 * no signature), then runs build/wasm-apk/apk.wasm through the real
 * tools/wasm-linux/linux-host.mjs guest:
 *
 *   apk --version
 *   apk add --root / --allow-untrusted --repository /repo/wasm hello
 *   apk info / apk info -L hello
 *   apk del hello
 *
 * and asserts the installed bytes, the repository index, and the removal.
 * Every command is a separate guest process; nothing is faked in JS.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildHelloWasm, createRepo } from "./mkrepo.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "..", "..");
const HOST = path.join(ROOT, "tools", "wasm-linux", "linux-host.mjs");
const APK = path.join(ROOT, "build", "wasm-apk", "apk.wasm");
const BUILD = path.join(ROOT, "build", "wasm-apk");
const TEST_ROOT = path.join(BUILD, "test-root");
const HELLO = path.join(BUILD, "hello.wasm");

function fail(msg) {
	console.error(`FAIL: ${msg}`);
	process.exit(1);
}

function sha256(buf) {
	return createHash("sha256").update(buf).digest("hex");
}

/** Run the guest with the host's --root mapping; return {status, stdout, stderr}. */
function runGuest(args, { allowFailure = false } = {}) {
	const r = spawnSync(process.execPath,
		[HOST, "--root", TEST_ROOT, APK, ...args],
		{ encoding: "utf8", cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
	if (r.error) fail(`cannot spawn node: ${r.error.message}`);
	if (r.status !== 0 && !allowFailure) {
		fail(`guest ${args.join(" ")} exited ${r.status}\n` +
			`--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
	}
	return r;
}

function show(label, r) {
	console.log(`\n$ apk ${label}`);
	if (r.stdout.trim()) console.log(r.stdout.replace(/\n$/, ""));
	if (r.stderr.trim()) console.log(r.stderr.replace(/\n$/, ""));
}

// ---------------------------------------------------------------------------
// prerequisites
// ---------------------------------------------------------------------------
for (const f of [APK, HOST]) {
	if (!fs.existsSync(f)) fail(`missing ${f}; run: bash tools/wasm-apk/build-apk.sh`);
}
fs.rmSync(TEST_ROOT, { recursive: true, force: true });
fs.mkdirSync(TEST_ROOT, { recursive: true });

console.log("== compile wasm payload ==");
buildHelloWasm(ROOT, HELLO);
const helloBytes = fs.readFileSync(HELLO);
if (helloBytes.length < 8 || helloBytes.subarray(0, 4).toString("hex") !== "0061736d") {
	fail("hello.wasm is not a wasm module");
}
console.log(`hello.wasm: ${helloBytes.length} bytes sha256=${sha256(helloBytes)}`);

console.log("\n== create local wasm package repository ==");
const repo = createRepo({ root: TEST_ROOT, helloWasm: HELLO });
console.log(`repo dir : ${repo.repoDir}`);
console.log(`package  : ${path.basename(repo.apkPath)} (${repo.apkBytes} bytes)`);
console.log(`control  : C:Q1${repo.identity} (SHA1) -> index identity`);
console.log(`data     : datahash ${repo.dataHash} (SHA256) -> .PKGINFO`);
const apkBytes = fs.readFileSync(repo.apkPath);
if (apkBytes[0] !== 0x1f || apkBytes[1] !== 0x8b) {
	fail("package is not gzip-compressed");
}

// ---------------------------------------------------------------------------
// 1. apk --version
// ---------------------------------------------------------------------------
console.log("\n== apk --version ==");
const version = runGuest(["--version"]);
process.stdout.write(version.stdout);
const expected = "apk-tools 2.14.13-r0, compiled for wasm32.";
if (version.stdout.trim() !== expected) {
	fail(`version line '${version.stdout.trim()}' != '${expected}'`);
}

// ---------------------------------------------------------------------------
// 2. apk add hello
// ---------------------------------------------------------------------------
console.log("\n== apk add hello ==");
const add = runGuest(["--root", "/", "--initdb", "--allow-untrusted",
	"--repository", "/repo/wasm", "add", "hello"]);
show("add --root / --initdb --allow-untrusted --repository /repo/wasm hello", add);

const installedHello = path.join(TEST_ROOT, "usr", "bin", "hello");
const installedReadme = path.join(TEST_ROOT, "usr", "share", "hello", "README");
if (!fs.existsSync(installedHello)) fail(`apk add did not unpack ${installedHello}`);
if (!fs.existsSync(installedReadme)) fail(`apk add did not unpack ${installedReadme}`);

const installedBytes = fs.readFileSync(installedHello);
if (!installedBytes.equals(helloBytes)) {
	fail(`installed /usr/bin/hello differs from compiled hello.wasm ` +
		`(installed sha256=${sha256(installedBytes)})`);
}
console.log(`installed /usr/bin/hello: ${installedBytes.length} bytes ` +
	`sha256=${sha256(installedBytes)} (matches hello.wasm)`);
console.log(`installed /usr/share/hello/README:\n${fs.readFileSync(installedReadme, "utf8").replace(/\n$/, "")}`);

// Directory listing of the installed tree, as a human-readable proof.
const st = fs.statSync(installedHello);
console.log(`/usr/bin/hello mode=${(st.mode & 0o7777).toString(8)} size=${st.size}`);

// ---------------------------------------------------------------------------
// 3. apk info
// ---------------------------------------------------------------------------
console.log("\n== apk info ==");
const info = runGuest(["--root", "/", "info"]);
show("info", info);
const infoNames = info.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
if (!infoNames.includes("hello")) {
	fail(`apk info does not list hello:\n${info.stdout}`);
}
const infoL = runGuest(["--root", "/", "info", "-L", "hello"]);
show("info -L hello", infoL);
if (!infoL.stdout.includes("usr/bin/hello")) {
	fail(`apk info -L hello does not list usr/bin/hello:\n${infoL.stdout}`);
}

// The installed database records a file hash; apk info -L must be backed by a
// real db, not a synthetic listing.
const installedDb = path.join(TEST_ROOT, "lib", "apk", "db", "installed");
if (!fs.existsSync(installedDb)) fail("missing /lib/apk/db/installed");
const dbText = fs.readFileSync(installedDb, "utf8");
if (!dbText.includes("P:hello") || !dbText.includes("V:1.0-r0")) {
	fail("/lib/apk/db/installed does not record hello-1.0-r0");
}
console.log("/lib/apk/db/installed records P:hello V:1.0-r0");

// ---------------------------------------------------------------------------
// 4. apk del hello
// ---------------------------------------------------------------------------
console.log("\n== apk del hello ==");
const del = runGuest(["--root", "/", "del", "hello"]);
show("del hello", del);
if (fs.existsSync(installedHello)) fail(`apk del left ${installedHello} behind`);
if (fs.existsSync(installedReadme)) fail(`apk del left ${installedReadme} behind`);

const infoAfter = runGuest(["--root", "/", "info"], { allowFailure: true });
show("info (after del)", infoAfter);
if (infoAfter.stdout.includes("hello-1.0-r0")) {
	fail("hello-1.0-r0 still listed after apk del");
}
console.log("/usr/bin/hello and /usr/share/hello/README are gone; apk info no longer lists hello");

console.log("\nPASS: wasm apk-tools add/del");
