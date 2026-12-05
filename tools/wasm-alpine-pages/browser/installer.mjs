/*
 * installer.mjs — install an app once, then run it from the store forever.
 *
 * THE PROBLEM THIS SOLVES
 *   docs/wasm-app-interrupt-options.md §11 instruments every module on the
 *   *loader*, which is the right mechanism and the wrong trigger: the rewrite
 *   costs ~180 ms for BusyBox, is paid again on every page load and every
 *   Worker restart, and none of it survives the memfs.  §9 says to treat it as
 *   an installation step; §9.1 says the app itself has to live in the same
 *   persistent place, or the cache outlives the program.
 *
 * THE THREE INSTALL POINTS
 *   (a) unpack — the guest writes a `*.wasm` file (that is what `apk add`
 *       does, byte for byte, through Vfs.write()): fs-shim tells us when a
 *       written file is closed or renamed, we instrument it *then*, and queue
 *       `raw.wasm` + `instr.wasm` for the page to persist.  The first `execve`
 *       is already a cache hit, so `apk add foo; foo` pays nothing extra.
 *   (b) first execution — anything that reaches execve without an unpack event
 *       (a host-directory drop, `cp`, a package unpacking through an
 *       unexpected path) is instrumented once at execve and cached; that is
 *       the same hook, resolving a miss.
 *   (c) boot — every verified entry is overlaid onto the read-only image at
 *       its guest path before the shell starts, so an installed app survives a
 *       reload with no rewrite at all.  Anything still un-instrumented at that
 *       point is the load-time first-sight path (the image itself).
 *
 * WHAT A CACHE HIT LOOKS LIKE FROM THE LOADER'S POINT OF VIEW
 *   linux-host calls `options.instrument(bytes, hostPath)`.  A hit returns the
 *   stored instrumented bytes without ever calling the rewriter — that is what
 *   the gate asserts (`rewrites === 0`, `scans === 0`) — and a `supported`
 *   refusal throws the stored reason without retrying, which is what makes
 *   `unsupported` sticky.
 *
 * WHAT IS *NOT* HERE
 *   No OPFS access in the synchronous hooks: the guest is one long synchronous
 *   call once runWasm() starts, so the page (a free thread) is the writer of
 *   record during the session.  Boot reads and boot repairs do happen here,
 *   because before the guest starts this Worker can still await.
 */
import fs from './fs-shim.mjs';
import {
	INSTRUMENTER_REV,
	InstrumentError,
	emittedPolicyTag,
	instrumentModule,
	readBudgetStamp,
} from '../../wasm-browser/instrument-budget.mjs';
import {
	STORE_INSTR_FILE,
	STORE_RAW_FILE,
	deleteEntry,
	dropEntryInstr,
	entryKey,
	measureStore,
	readEntryFile,
	readIndex,
	sha256Hex,
	storeCapability,
	storeIdentity,
	storageEstimate,
	writeIndex,
} from './app-store.mjs';

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const APK_DB = '/lib/apk/db/installed';

/* Two copies per app (raw + instrumented).  The store may use this share of the
 * reported quota; past it (or past HIGH_WATER of total usage) `instr.wasm` is
 * dropped LRU-style and `raw.wasm` is kept, which costs one rewrite on the next
 * launch instead of an uninstall. */
const MAX_QUOTA_SHARE = 0.02;
const HIGH_WATER = 0.8;
const DEGRADE_TARGET = 0.5;

export function looksLikeWasm(bytes) {
	if (!bytes || bytes.byteLength <= 8) return false;
	return WASM_MAGIC.every((byte, index) => bytes[index] === byte);
}

function copyBytes(bytes) {
	const out = new Uint8Array(bytes.byteLength);
	out.set(bytes);
	return out;
}

function sameBytes(a, b) {
	if (!a || !b || a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function offsetOf(error) {
	return Number.isInteger(error && error.offset) ? error.offset : null;
}

function reasonOf(error) {
	return String((error && (error.reason || error.message)) || error);
}

/**
 * @param {object} options
 * @param {(message: object, transfer?: Transferable[]) => void} options.post
 * @param {boolean} [options.persist] false in a Node run (no OPFS): the
 *   instrument-once logic still works, nothing is cached.
 * @param {number} [options.maxStoreBytes] forced ceiling for the quota policy
 *   (diagnostic seam: the page's `?storeMaxBytes=` query parameter).
 */
export function createInstaller(options = {}) {
	const post = typeof options.post === 'function' ? options.post : () => {};
	const persist = options.persist !== false;
	const forcedMaxBytes = Number(options.maxStoreBytes) || 0;
	/*
	 * The instrumenter revision this Worker installs with.  It is normally the
	 * constant compiled into the rewriter; `?storeRev=` (page -> Worker) can
	 * stand in an older/newer number so the acceptance gate can prove that a
	 * rev bump invalidates every cached entry exactly once instead of waiting
	 * for a real rewriter change to ship.
	 */
	const activeRev = Number(options.rev) > 0 ? Math.floor(Number(options.rev)) : INSTRUMENTER_REV;

	/* guest path -> { status, instrBytes, rawBytes, loops, reason, ... }.
	 * Session cache: exactly what the loader and the unpack hook consult. */
	const session = new Map();
	const counters = {
		scans: 0,        // instrumentModule() invocations
		rewrites: 0,     // of those, the ones that emitted new bytes
		passthrough: 0,  // already carried env.__budget
		hits: 0,         // answered from the store with no rewriter call
		unpacked: 0,     // files instrumented at unpack time
		misses: 0,       // execve of a module the store did not have
		refusals: 0,     // rewriter rejected (first time)
		sticky: 0,       // rejected again? no: served from a stored refusal
		puts: 0,         // store writes requested
	};
	let apkDb = { source: null, byPath: new Map() };
	let bootReport = null;
	const startedAt = Date.now();

	/* ---- apk ownership (name/version/provides) --------------------------- */

	function apkIndex() {
		let text = '';
		try {
			text = fs.readFileSync(APK_DB, 'utf8');
		} catch {
			return apkDb.byPath;
		}
		if (text === apkDb.source) return apkDb.byPath;
		const byPath = new Map();
		let pkg = null;
		let dir = [];
		const flush = () => {
			if (pkg && pkg.paths.length) {
				for (const path of pkg.paths) {
					byPath.set(path, {
						name: pkg.name, version: pkg.version,
						provides: pkg.provides.slice(), origin: pkg.origin,
					});
				}
			}
		};
		for (const rawLine of text.split('\n')) {
			const line = rawLine.replace(/\r$/, '');
			if (!line) {
				flush();
				pkg = null;
				dir = [];
				continue;
			}
			const tag = line[0];
			const value = line.slice(2);
			if (tag === 'P') {
				pkg = { name: value, version: '', provides: [], origin: '', paths: [] };
				dir = [];
				continue;
			}
			if (!pkg) continue;
			if (tag === 'V') pkg.version = value;
			else if (tag === 'o') pkg.origin = value;
			else if (tag === 'p') pkg.provides.push(value);
			/* `F:` is the FULL package-relative directory (`F:usr`, then
			 * `F:usr/bin`), not a path fragment to append: measured from a
			 * real `apk add` db, appending produced /usr/usr/bin/<file>. */
			else if (tag === 'F') dir = value && value !== '.' ? value.split('/') : [];
			else if (tag === 'R' && value) {
				pkg.paths.push('/' + dir.concat(value).join('/'));
			}
		}
		flush();
		apkDb = { source: text, byPath };
		return byPath;
	}

	function apkFor(path) {
		const found = apkIndex().get(path);
		return found ? { ...found, provides: found.provides.slice() } : null;
	}

	/*
	 * apk extracts the payload and *then* writes /lib/apk/db/installed, so at
	 * unpack time the app has no owner yet.  Every later hook (the first
	 * execve, the next unpack, the exit report) re-reads the db and posts the
	 * owner for entries that were stored without one.  Nothing polls: this
	 * only runs when the guest itself gave us a reason to look.
	 */
	function refreshApkMeta() {
		if (!persist) return 0;
		let updated = 0;
		for (const [path, known] of session) {
			if (known.apk || (known.source !== 'apk' && known.source !== 'drop')) continue;
			const owner = apkFor(path);
			if (!owner) continue;
			known.apk = owner;
			updated += 1;
			try {
				post({
					type: 'store-meta',
					entry: { path, apk: owner, uses: known.uses | 0 },
					counters: { ...counters },
				});
			} catch { /* never let bookkeeping crash the guest */ }
		}
		return updated;
	}

	/* ---- store writes ---------------------------------------------------- */

	/*
	 * Queue one entry for the page to persist.  `raw` is always the exact
	 * module the app was installed as; `instr` is absent for a refusal, which
	 * is what makes `status: "unsupported"` representable on disk.
	 */
	function queuePut(path, detail) {
		if (!persist) return;
		const rawView = detail.raw ? copyBytes(detail.raw) : null;
		const instrView = detail.instr ? copyBytes(detail.instr) : null;
		const entry = {
			path,
			// The page fills rawSha/instrSha/key/bytes: it is the writer and it
			// can await crypto.subtle, this hook cannot.
			key: null,
			rawSha: null,
			rawBytes: rawView ? rawView.byteLength : 0,
			instrSha: null,
			instrBytes: instrView ? instrView.byteLength : 0,
			loops: detail.loops | 0,
			rev: activeRev,
			policy: emittedPolicyTag(),
			ms: Math.round((detail.ms || 0) * 1000) / 1000,
			status: detail.status,
			reason: detail.reason || null,
			offset: Number.isInteger(detail.offset) ? detail.offset : null,
			source: detail.source || 'apk',
			apk: detail.apk || apkFor(path),
			installedAt: Date.now(),
			lastUsedAt: Date.now(),
			uses: detail.uses | 0,
			bytesIn: detail.bytesIn | 0,
			bytesOut: detail.bytesOut | 0,
		};
		counters.puts += 1;
		const transfer = [];
		if (rawView) transfer.push(rawView.buffer);
		if (instrView) transfer.push(instrView.buffer);
		try {
			/* The counters ride along: the page is the only side that can still
			 * update the HUD while the guest is running (this Worker is inside
			 * one synchronous wasm call and cannot answer status questions). */
			post({
				type: 'store-put', entry, raw: rawView, instr: instrView,
				counters: { ...counters },
			}, transfer);
		} catch {
			/* A posting failure must never turn into a guest crash. */
		}
	}

	/* Counter update for the page.  This Worker cannot answer questions once
	 * the guest runs, so the few decisions the HUD and the gates care about
	 * (a rewrite, a store hit, a refusal) push their numbers out.  Called per
	 * execve at most — there is nothing periodic and nothing idle-time. */
	function postStat(kind) {
		try {
			post({ type: 'store-stat', kind, counters: { ...counters } });
		} catch { /* a posting failure must not crash the guest */ }
	}

	function refusal(known) {
		const error = new InstrumentError(
			known.reason || 'module refused by the loop rewriter', known.offset ?? -1);
		error.cached = true;
		return error;
	}

	/* ---- instrumentation ------------------------------------------------- */

	/*
	 * One rewrite attempt, with the result recorded in the session cache and
	 * queued for persistence.  `source` says where the bytes came from so the
	 * boot pass can tell an installed app (apk) from an image file whose
	 * content the image later changed (image).
	 */
	function installNow(path, bytes, source, options = {}) {
		const began = Date.now();
		counters.scans += 1;
		let result;
		try {
			/* `rev` travels into the c6os.budget stamp, so the bytes and the
			 * store record agree on the revision that produced them. */
			result = instrumentModule(bytes, { validate: true, rev: activeRev });
		} catch (error) {
			counters.refusals += 1;
			const known = {
				status: 'unsupported',
				reason: reasonOf(error),
				offset: offsetOf(error),
				loops: 0,
				source,
				rawBytes: bytes,
				uses: 1,
			};
			session.set(path, known);
			if (options.persist !== false) {
				queuePut(path, {
					raw: bytes, instr: null, status: 'unsupported',
					reason: known.reason, offset: known.offset, loops: 0,
					ms: Date.now() - began, source, uses: 1,
				});
			}
			throw error;
		}
		if (result.alreadyInstrumented) {
			counters.passthrough += 1;
			/* Already carries the import: it is runnable as-is, but we cannot
			 * persist it (its raw bytes are not what we were handed). */
			const known = {
				status: 'instrumented',
				instrBytes: bytes,
				rawBytes: null,
				loops: result.loops | 0,
				source,
				uses: 1,
				unstored: true,
			};
			session.set(path, known);
			return {
				bytes, loops: known.loops, alreadyInstrumented: true,
				bytesIn: bytes.byteLength, bytesOut: bytes.byteLength,
				elapsedMs: result.elapsedMs, stats: result.stats,
			};
		}
		counters.rewrites += 1;
		const known = {
			status: 'instrumented',
			instrBytes: result.bytes,
			rawBytes: bytes,
			loops: result.loops | 0,
			source,
			uses: 1,
			ms: result.elapsedMs,
		};
		session.set(path, known);
		if (options.persist !== false) {
			queuePut(path, {
				raw: bytes, instr: result.bytes, status: 'instrumented',
				loops: result.loops, bytesIn: result.bytesIn, bytesOut: result.bytesOut,
				ms: result.elapsedMs, source, uses: 1,
			});
		}
		return result;
	}

	/*
	 * linux-host's `options.instrument` hook.  Called for EVERY module the host
	 * instantiates: the shell, every execve, every fork's re-exec.
	 */
	function execHook(bytes, path) {
		const known = session.get(path);
		if (known) {
			if (known.status === 'instrumented' && known.instrBytes) {
				/* A store hit only counts when the bytes really are the ones the
				 * store holds: a guest that overwrote the file must be
				 * instrumented again, not run on a stale claim.  The *raw* bytes
				 * of that same module also count: an installer (apk) that writes
				 * its payload after we adopted a temporary copy leaves the
				 * pristine bytes on disk, and re-instrumenting identical input
				 * would be a second rewrite of the same content. */
				if (sameBytes(bytes, known.instrBytes) ||
					(known.rawBytes && sameBytes(bytes, known.rawBytes))) {
					counters.hits += 1;
					known.uses = (known.uses | 0) + 1;
					known.lastUsedAt = Date.now();
					refreshApkMeta();
					postStat('hit');
					return {
						bytes: known.instrBytes,
						loops: known.loops | 0,
						alreadyInstrumented: true,
						bytesIn: known.instrBytes.byteLength,
						bytesOut: known.instrBytes.byteLength,
						elapsedMs: 0,
						cached: true,
					};
				}
				session.delete(path);
			} else if (known.status === 'unsupported' || known.status === 'rejected') {
				/* Sticky: a stored refusal is not retried per launch. */
				counters.sticky += 1;
				refreshApkMeta();
				postStat('sticky');
				throw refusal(known);
			} else if (known.status === 'pending') {
				counters.misses += 1;
				const result = installNow(path, bytes, known.source || 'exec');
				postStat('rewrite-pending');
				return result;
			}
		}
		counters.misses += 1;
		const result = installNow(path, bytes, 'exec');
		postStat('rewrite-new');
		return result;
	}

	/*
	 * Install point (a): a `*.wasm` file the guest just wrote (apk unpack).
	 * `bytes` are the file's bytes as they landed in the guest VFS; `renamed`
	 * says the path we were told about is a rename target of the path that was
	 * actually written (apk-tools unpacks to a temporary name in some paths).
	 */
	function unpacked(path, bytes, detail = {}) {
		if (!looksLikeWasm(bytes)) return null;
		const known = session.get(path);
		if (known && known.status === 'instrumented' &&
			(sameBytes(bytes, known.instrBytes) ||
				(known.rawBytes && sameBytes(bytes, known.rawBytes)))) {
			/* Already installed under this path: either the instrumented file
			 * itself or the pristine payload it was rewritten from.  Either way
			 * the store entry is byte-valid, so this costs no rewrite. */
			return known;
		}
		counters.unpacked += 1;
		const transient = /\.apk\./.test(path.slice(path.lastIndexOf('/') + 1));
		if (!transient && adoptTransient(path, bytes)) {
			refreshApkMeta();
			return session.get(path) || null;
		}
		try {
			const result = installNow(path, bytes, detail.source || 'apk', { persist: !transient });
			/* The unpack hook also runs for files unpacked by a *previous*
			 * package in this same apk transaction, whose db record exists by
			 * now: cheap way to fill in an owner that was unknown earlier. */
			refreshApkMeta();
			postStat(transient ? 'unpack-temp' : 'unpack');
			return session.get(path) || result;
		} catch {
			postStat('unpack-refused');
			return session.get(path) || null;
		}
	}

	/* apk may hand the payload over twice: once as `/usr/bin/.apk.<sha>` and
	 * again at its final path (a write, not a rename, on this VFS).  Both calls
	 * carry the same bytes, so the second one must adopt the rewrite the first
	 * one already paid for instead of instrumenting an identical module again:
	 * "instrument once, key by content" means one rewrite per installed app. */
	function adoptTransient(path, bytes) {
		for (const [from, known] of session) {
			if (!known || !known.rawBytes) continue;
			if (!/\.apk\./.test(from.slice(from.lastIndexOf('/') + 1))) continue;
			if (!sameBytes(bytes, known.rawBytes)) continue;
			session.delete(from);
			session.set(path, known);
			if (persist) {
				queuePut(path, {
					raw: known.rawBytes, instr: known.instrBytes || null,
					status: known.status, reason: known.reason, offset: known.offset,
					loops: known.loops, source: known.source, uses: known.uses | 0,
					ms: known.ms || 0,
				});
				/* The temporary name was never persisted; a store that saw it
				 * must not keep a ghost entry for it. */
				post({ type: 'store-delete', entry: { path: from } });
			}
			postStat('adopt-transient');
			return true;
		}
		return false;
	}

	/* An app written under a temporary name and renamed into place keeps its
	 * installed identity, so the cache is keyed by the path the shell will run. */
	function renamed(from, to) {
		const known = session.get(from);
		if (!known) return false;
		session.delete(from);
		session.set(to, known);
		if (persist && known.rawBytes) {
			queuePut(to, {
				raw: known.rawBytes, instr: known.instrBytes || null,
				status: known.status, reason: known.reason, offset: known.offset,
				loops: known.loops, source: known.source, uses: known.uses | 0,
				ms: known.ms || 0,
			});
			/* The transient name was never persisted, but a store that saw it
			 * (an older build, or a rename without the skip above) must not
			 * keep a ghost entry for it. */
			if (from !== to && /\.apk\./.test(from.slice(from.lastIndexOf('/') + 1))) {
				post({ type: 'store-delete', entry: { path: from } });
			}
			postStat('rename');
		}
		return true;
	}

	/* ---- boot: verify, repair, overlay ---------------------------------- */

	function imageFileMap(manifest) {
		const map = new Map();
		for (const entry of manifest.entries) {
			if (entry.kind !== 'file') continue;
			map.set(entry.path, {
				sha256: entry.sha256 || null,
				bytes: Number(entry.bytes) || 0,
				mode: entry.mode ? parseInt(entry.mode, 8) : 0o755,
			});
		}
		/* A symlink resolves to its target: the overlay follows it, so the
		 * target's content is what the guest executes. */
		return map;
	}

	function overlay(path, bytes, mode) {
		const parent = path.slice(0, path.lastIndexOf('/')) || '/';
		try {
			fs.mkdirSync(parent, { recursive: true });
		} catch { /* exists */ }
		fs.writeFileSync(path, bytes);
		try {
			fs.chmodSync(path, Number.isInteger(mode) ? mode : 0o755);
		} catch { /* mode is cosmetic in memfs */ }
	}

	/**
	 * Load the store, verify it against the image, repair what is provably
	 * broken, and overlay every usable entry into the guest VFS.
	 * @returns {Promise<object>} the store report
	 */
	async function boot(manifest) {
		const began = Date.now();
		const report = {
			available: false,
			reason: null,
			identity: storeIdentity(),
			entries: 0,
			installed: [],
			overlaid: [],
			rejected: [],
			stale: [],
			invalidated: [],
			orphaned: [],
			unsupported: [],
			pending: [],
			repaired: { deleted: 0, droppedInstr: 0 },
			hits: 0,
			misses: 0,
			rewrites: 0,
			scans: 0,
			puts: 0,
			bytes: { raw: 0, instr: 0, index: 0, total: 0 },
			quota: null,
			degraded: null,
			ms: 0,
		};
		const capability = storeCapability();
		if (!persist || !capability.available) {
			report.reason = persist ? capability.reason : 'persistence disabled';
			bootReport = report;
			return report;
		}
		report.available = true;
		const index = await readIndex();
		const image = imageFileMap(manifest);
		let dirty = false;
		/* One rawSha directory can back more than one guest path (`cp`), so a
		 * repair must not delete bytes another entry still needs. */
		const rawRefs = new Map();
		for (const entry of Object.values(index.entries)) {
			rawRefs.set(entry.rawSha, (rawRefs.get(entry.rawSha) || 0) + 1);
		}
		const dropFiles = async (rawSha) => {
			if (!rawSha) return;
			const refs = (rawRefs.get(rawSha) || 1) - 1;
			rawRefs.set(rawSha, refs);
			if (refs > 0) return; // still referenced by another path
			await deleteEntry(rawSha).catch(() => {});
			report.repaired.deleted += 1;
		};

		const paths = Object.keys(index.entries);
		for (const path of paths) {
			const entry = index.entries[path];
			if (!entry) continue;
			if (!entry.path) entry.path = path;
			const drop = (why, kind) => {
				if (entry.rawSha) {
					dropFiles(entry.rawSha).catch(() => {});
				}
				dirty = true;
				report[kind].push({ path, reason: why });
				delete index.entries[path];
			};
			const raw = await readEntryFile(entry.rawSha, STORE_RAW_FILE);
			if (!raw) {
				drop('raw.wasm is missing', 'rejected');
				continue;
			}
			const rawSha = await sha256Hex(raw);
			if (!rawSha || rawSha !== entry.rawSha || raw.byteLength !== entry.rawBytes) {
				drop('raw.wasm does not match the index (torn write)', 'rejected');
				continue;
			}
			const inImage = image.get(path);
			if (inImage && inImage.sha256 && inImage.sha256 !== entry.rawSha) {
				/* The image now ships different bytes at this path: the app the
				 * entry was made from is gone, and the image wins.  It is
				 * rewritten (once) by the load-time path below. */
				report.stale.push({ path, imageSha: inImage.sha256, rawSha: entry.rawSha });
				dirty = true;
				await dropFiles(entry.rawSha);
				delete index.entries[path];
				continue;
			}

			let status = entry.status;
			let instr = null;
			if (status === 'instrumented') {
				instr = await readEntryFile(entry.rawSha, STORE_INSTR_FILE);
				let problem = null;
				if (!instr) problem = 'instr.wasm is missing';
				else if (instr.byteLength !== entry.instrBytes) problem = 'instr.wasm size mismatch';
				else {
					const instrSha = await sha256Hex(instr);
					if (!instrSha || instrSha !== entry.instrSha) problem = 'instr.wasm does not match instrSha';
				}
				if (!problem) {
					const stamp = readBudgetStamp(instr);
					if (!stamp || stamp.rev !== activeRev ||
						entry.rev !== activeRev ||
						entry.policy !== emittedPolicyTag()) {
						problem = 'instrumenter_rev changed (' + entry.rev + ' -> ' +
							activeRev + ')';
						report.invalidated.push({ path, from: entry.rev, to: activeRev });
					}
				}
				if (problem) {
					const invalidated = report.invalidated.some((i) => i.path === path);
					/* Never execute bytes we could not verify.  Two different
					 * failures, two different responses:
					 *  - a torn/corrupt instr.wasm is `rejected`: report it, run
					 *    the raw module this launch, and heal on the NEXT boot
					 *    (a corruption is not something to paper over);
					 *  - a revision/policy change is `invalidated`: it is a
					 *    planned event, so the same launch rewrites it exactly
					 *    once (that is what makes a rev bump cost one rewrite,
					 *    not a lost session). */
					if (!invalidated) report.rejected.push({ path, reason: problem });
					instr = null;
					status = invalidated ? 'pending' : 'rejected';
					entry.status = 'pending';
					entry.verifyError = problem;
					dirty = true;
					await dropEntryInstr(entry.rawSha).catch(() => {});
					report.repaired.droppedInstr += 1;
				}
			} else if (status === 'unsupported') {
				instr = null;
				report.unsupported.push({ path, reason: entry.reason });
			} else {
				/* pending: raw only; the first execve rewrites once */
				instr = null;
				report.pending.push({ path, reason: entry.verifyError || entry.reason || null });
			}

			const payload = status === 'instrumented' ? instr : raw;
			/* status 'pending' means raw bytes in memfs + "rewrite me now". */
			if (entry.source === 'image' && !inImage) {
				/* The image used to ship this module and no longer does.  The
				 * entry was an explicit install, so it is kept (and overlaid);
				 * the HUD says "orphaned" so nobody wonders why it still runs. */
				report.orphaned.push({ path });
			}
			overlay(path, payload, inImage ? inImage.mode : 0o755);
			report.overlaid.push({ path, status, bytes: payload.byteLength });
			session.set(path, {
				status,
				instrBytes: status === 'instrumented' ? instr : null,
				rawBytes: status === 'instrumented' ? null : raw,
				loops: entry.loops | 0,
				reason: entry.reason || entry.verifyError || null,
				offset: entry.offset,
				source: entry.source,
				apk: entry.apk,
				uses: entry.uses | 0,
			});
			report.installed.push({
				path, status, rawSha: entry.rawSha, source: entry.source || null,
				apk: entry.apk || null,
			});
		}
		report.entries = report.installed.length;

		/* Space: what the store really occupies vs what the origin may use. */
		const bytes = await measureStore(index);
		report.bytes = {
			raw: bytes.raw, instr: bytes.instr, index: bytes.index,
			total: bytes.raw + bytes.instr + bytes.index,
			entries: bytes.entries, instrEntries: bytes.instrEntries,
		};
		const estimate = await storageEstimate();
		report.quota = estimate;
		const maxBytes = forcedMaxBytes || (estimate && estimate.quota > 0
			? Math.max(4 * 1024 * 1024, Math.floor(estimate.quota * MAX_QUOTA_SHARE))
			: 0);
		const usageRatio = estimate && estimate.ratio !== null ? estimate.ratio : null;
		const pressure = (usageRatio !== null && usageRatio > HIGH_WATER) ||
			(maxBytes > 0 && report.bytes.total > maxBytes);
		report.quotaPolicy = {
			maxBytes,
			usageRatio,
			highWater: HIGH_WATER,
			share: MAX_QUOTA_SHARE,
			forced: forcedMaxBytes > 0,
			pressure,
		};
		if (pressure) {
			/* Degrade by dropping the *instrumented* copy (LRU first) and
			 * keeping raw.wasm: the next launch pays one rewrite, it does not
			 * lose the app. */
			const target = Math.floor((maxBytes || report.bytes.total) * DEGRADE_TARGET);
			const order = Object.values(index.entries)
				.filter((entry) => entry.status === 'instrumented' && entry.instrBytes > 0)
				.sort((a, b) => (a.lastUsedAt || a.installedAt || 0) -
					(b.lastUsedAt || b.installedAt || 0));
			let total = report.bytes.total;
			let dropped = 0;
			let freed = 0;
			const droppedRaws = new Set();
			for (const entry of order) {
				if (total <= target) break;
				const known = session.get(entry.path);
				if (!droppedRaws.has(entry.rawSha)) {
					droppedRaws.add(entry.rawSha);
					await dropEntryInstr(entry.rawSha).catch(() => {});
					freed += entry.instrBytes;
					total -= entry.instrBytes;
					dropped += 1;
					report.repaired.droppedInstr += 1;
				}
				entry.status = 'pending';
				entry.instrSha = '';
				entry.instrBytes = 0;
				report.degraded = report.degraded || {
					reason: forcedMaxBytes > 0 ? 'forced store ceiling' :
						(usageRatio !== null && usageRatio > HIGH_WATER
							? 'origin usage over ' + Math.round(HIGH_WATER * 100) + '% of quota'
							: 'store over its quota share'),
					targetBytes: target,
					dropped: 0,
					freedBytes: 0,
					keptRaw: true,
					paths: [],
				};
				report.degraded.dropped = dropped;
				report.degraded.freedBytes = freed;
				report.degraded.paths.push(entry.path);
				if (known) {
					/* Still runnable this session: the raw module is in memfs. */
					known.status = 'pending';
					known.instrBytes = null;
				}
				dirty = true;
			}
			report.bytes.instr -= freed;
			report.bytes.total -= freed;
		}

		if (dirty) {
			try {
				index.entries = Object.fromEntries(
					Object.entries(index.entries).filter(([, entry]) => entry && entry.rawSha));
				await writeIndex(index);
			} catch { /* a failed repair is retried on the next boot */ }
		}
		report.ms = Date.now() - began;
		/* Live counters: what boot itself did, and what the exec hooks do
		 * afterwards, are all reported from the same place (report()). */
		bootReport = report;
		return report;
	}

	/* ---- boot: the image's own modules (load-time first-sight path) ------ */

	/*
	 * Same shape as the shipped instrumentImage(): instrument every wasm file
	 * in the just-installed image and write the result back to memfs, EXCEPT
	 * for the paths the store already overlaid (those are hits — no rewriter
	 * call at all, which is the "second boot rewrites nothing" guarantee).
	 */
	function instrumentImage(manifest) {
		const modules = [];
		const failures = [];
		let loops = 0;
		let spentMs = 0;
		let cached = 0;
		for (const entry of manifest.entries) {
			if (entry.kind !== 'file') continue; // symlinks resolve to their target
			let original;
			try {
				original = fs.readFileSync(entry.path);
			} catch {
				continue; // not readable: not our file to rewrite
			}
			if (!looksLikeWasm(original)) continue;
			const known = session.get(entry.path);
			if (known && known.status === 'instrumented') {
				/* Store hit: the bytes in memfs are already instrumented. */
				counters.hits += 1;
				cached += 1;
				loops += known.loops | 0;
				modules.push({
					path: entry.path, loops: known.loops | 0,
					bytes: original.byteLength, elapsedMs: 0, cached: true,
				});
				continue;
			}
			if (known && (known.status === 'unsupported' || known.status === 'rejected')) {
				failures.push({
					path: entry.path,
					reason: known.reason || 'refused by the loop rewriter (cached)',
					offset: Number.isInteger(known.offset) ? known.offset : null,
					cached: true,
				});
				continue;
			}
			const began = Date.now();
			try {
				const before = counters.rewrites;
				const result = installNow(entry.path, original, 'image');
				const elapsedMs = Date.now() - began;
				if (counters.rewrites !== before) {
					fs.writeFileSync(entry.path, result.bytes);
					loops += result.loops | 0;
					spentMs += elapsedMs;
					modules.push({
						path: entry.path,
						loops: result.loops,
						bytesIn: result.bytesIn,
						bytes: result.bytesOut,
						elapsedMs,
					});
				} else {
					modules.push({
						path: entry.path, loops: 0, bytes: original.byteLength,
						elapsedMs, already: true,
					});
				}
			} catch (error) {
				failures.push({
					path: entry.path,
					reason: reasonOf(error),
					offset: offsetOf(error),
				});
			}
		}
		const shell = modules.find((m) => m.path === '/bin/busybox') ??
			modules.find((m) => m.path.endsWith('busybox'));
		return {
			path: shell ? 'instrumented' : (failures.length ? 'fallback' : 'absent'),
			modules,
			failures,
			loops,
			elapsedMs: spentMs,
			cached,
			shell: shell ? shell.path : null,
			shellLoops: shell ? shell.loops | 0 : 0,
		};
	}

	/* ---- reporting ------------------------------------------------------- */

	function report() {
		refreshApkMeta();
		const countersNow = { ...counters };
		const maxBytes = bootReport && bootReport.quotaPolicy
			? bootReport.quotaPolicy.maxBytes : 0;
		return {
			available: !!(bootReport && bootReport.available),
			identity: storeIdentity(),
			entries: session.size,
			overlaid: bootReport ? bootReport.overlaid.length : 0,
			installed: bootReport ? bootReport.installed : [],
			rejected: bootReport ? bootReport.rejected : [],
			stale: bootReport ? bootReport.stale : [],
			invalidated: bootReport ? bootReport.invalidated : [],
			orphaned: bootReport ? bootReport.orphaned : [],
			unsupported: bootReport ? bootReport.unsupported : [],
			pending: bootReport ? bootReport.pending : [],
			bytes: bootReport ? bootReport.bytes : null,
			quota: bootReport ? bootReport.quota : null,
			quotaPolicy: bootReport ? bootReport.quotaPolicy : null,
			degraded: bootReport ? bootReport.degraded : null,
			maxBytes,
			bootMs: bootReport ? bootReport.ms : 0,
			hits: countersNow.hits,
			misses: countersNow.misses,
			rewrites: countersNow.rewrites,
			scans: countersNow.scans,
			passthrough: countersNow.passthrough,
			unpacked: countersNow.unpacked,
			refusals: countersNow.refusals,
			sticky: countersNow.sticky,
			puts: countersNow.puts,
			elapsedMs: Date.now() - startedAt,
		};
	}

	return {
		boot,
		instrumentImage,
		execHook,
		unpacked,
		renamed,
		report,
		apkFor,
		key: (rawSha) => entryKey(rawSha),
		manifestFor: imageFileMap,
		session,
		counters,
	};
}