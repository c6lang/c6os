/*
 * boot-shell-thread.mjs — the page's Worker in a Node thread.
 *
 * `check-single-file-boot-node.mjs` §4 boots `web/worker.js` in the test
 * process itself: the SAB is pre-loaded with every line the user will type,
 * so the guest never has to *wait* for input.  A shell that has to wait is a
 * different code path (the adapter's blocking `poll(2)`/`read(2)` on the
 * console pair), and that is exactly where the published page's shell died
 * right after a foreground child (`ls -lah`).
 *
 * This file is that missing thread: `worker_threads` is the Worker, and
 * `parentPort` is the page.  It boots nothing of its own -- it imports the
 * real `web/worker.js` and hands it the same `start` message `page.js`
 * posts, with only `self` and `fetch` stubbed (reads out of the working
 * tree) so no network and no browser are needed.
 *
 * The parent drives it in `check-single-file-boot-node.mjs` §5:
 *   posts:  { ch: 'ready' }                      worker.js is imported
 *           { ch: 'post', message }              every page-bound message
 *   takes:  { type: 'start', sab, ... }           the page's boot message
 */
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const PAGE = workerData.page;
/* The page's own origin shape: a GitHub Pages project site.  Only the path
 * matters (`new URL(rel, self.location)`), and a Pages origin keeps the
 * Worker on its production branch rather than the dev-fallback one. */
const ORIGIN = 'https://c6lang.github.io';
const BASE = ORIGIN + '/c6os/';

const post = (message) => {
	try {
		parentPort.postMessage({ ch: 'post', message });
	} catch { /* the parent is gone; nothing left to tell */ }
};

/* Pages URL -> the same file in the working tree.  A missing file answers
 * like Pages does: an HTML body under a 404. */
globalThis.fetch = async (url) => {
	const href = String(url);
	const rel = href.startsWith(BASE)
		? decodeURIComponent(href.slice(BASE.length).split('?')[0]) : '';
	const file = rel ? path.join(PAGE, rel) : null;
	if (!file || !fs.existsSync(file)) {
		return new Response('<html>404</html>',
			{ status: 404, headers: { 'content-type': 'text/html' } });
	}
	const bytes = fs.readFileSync(file);
	return new Response(bytes, {
		status: 200,
		headers: {
			'content-length': String(bytes.length),
			'last-modified': fs.statSync(file).mtime.toUTCString(),
		},
	});
};

/* worker.js touches `self` at import time and posts its page messages
 * through it.  Structured-clone of the `meta`/`exit` rows is fine as-is;
 * the tests read them, not a DOM. */
globalThis.self = {
	location: new URL(BASE + 'index.html'),
	postMessage: post,
	addEventListener: () => {},
};

await import(pathToFileURL(path.join(PAGE, 'web', 'worker.js')).href);

parentPort.on('message', (message) => {
	if (!message || message.type !== 'start') return;
	/* A failed boot must still reach the parent as the page's own error
	 * message, so a broken wiring cannot look like a silent hang. */
	Promise.resolve(globalThis.self.onmessage({ data: message }))
		.catch((err) => post({
			type: 'error',
			error: String((err && err.stack) || err),
		}));
});
parentPort.postMessage({ ch: 'ready' });