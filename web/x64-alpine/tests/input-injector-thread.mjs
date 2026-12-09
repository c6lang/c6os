/*
 * input-injector-thread.mjs — type into the TTY IN ring only AFTER the
 * ash prompt appears.
 *
 * Why this exists (measured, CI run 48226638109 / single-file-boot §4):
 * §4 used to preload the IN ring before `onmessage(start)`. With the
 * DIRECT container guest that works (control: plain
 * '/ # echo hello\r\nhello\r\n/ # exit\r\n', RESOLVED). With the
 * SUBSTITUTED module guest (worker.js swaps in the signal-capable
 * fallback guest since the ping fix) the same preload is consumed
 * 16/16 (IN_TAIL=IN_HEAD) BEFORE the prompt, echoed + banner + prompt
 * only (90 B: "\r\n\r\necho hello\r\nexit\r\nBusyBox v1.38.0 ... ash)\r\n\r\n# "),
 * `hello`/`exit` never execute, and the shell then waits forever
 * (WAIT_CALLS +2/500ms). So input is now typed only after the prompt,
 * exactly like page.js / a user at a real terminal.
 *
 * The worker thread watches the OUT ring READ-ONLY (never advances
 * OUT_TAIL), waits for the ash prompt (`/ # ` or `# `) at the snapshot
 * end, pushes the lines into the IN ring, then waits until the worker
 * side has consumed them (IN_TAIL reaches the target head).
 *
 * workerData: { sab, layoutPath, lines }
 * Messages:   { state: 'prompt-timeout'|'consume-timeout'|'consumed', ... }
 * Exit codes: 0 consumed, 2 prompt timeout, 3 consume timeout.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const { sab, layoutPath, lines } = workerData;
const ttyLayout = await import(pathToFileURL(layoutPath).href);
const views = ttyLayout.attachTtyViews(sab);
const { IN_HEAD, IN_TAIL, OUT_HEAD, OUT_TAIL } = ttyLayout.TTY_INDEX;
const { inputCap, inputMask, outputCap, outputMask } = ttyLayout.TTY_LAYOUT;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function outSnapshot() {
	const head = Atomics.load(views.ctrl, OUT_HEAD);
	const tail = Atomics.load(views.ctrl, OUT_TAIL);
	const len = Math.min(head - tail, outputCap);
	if (len <= 0) return '';
	const start = tail & outputMask;
	const bytes = Buffer.alloc(len);
	const first = Math.min(len, outputCap - start);
	bytes.set(views.output.subarray(start, start + first), 0);
	if (len > first) bytes.set(views.output.subarray(0, len - first), first);
	return bytes.toString('utf8').replace(ANSI, '');
}

const PROMPT_RE = /(?:^|\n|\r)\/ # $/;
/* `# ` at end also matches; the slash form is checked first above via
 * the same regex class — keep one robust test: */
function hasPrompt(text) {
	return /(?:^|\n|\r)# $/.test(text);
}

/* 1. Wait for the ash prompt (bounded 120s). */
let promptSeen = false;
{
	const deadline = Date.now() + 120000;
	while (Date.now() < deadline) {
		if (hasPrompt(outSnapshot()) || PROMPT_RE.test(outSnapshot())) {
			promptSeen = true;
			break;
		}
		await sleep(25);
	}
}
if (!promptSeen) {
	parentPort.postMessage({
		state: 'prompt-timeout',
		tail: outSnapshot().slice(-300),
	});
	process.exit(2);
}

/* 2. Push the lines, respecting free ring space. */
const payload = Buffer.from(lines.join('\n') + '\n', 'utf8');
let head = Atomics.load(views.ctrl, IN_HEAD);
let written = 0;
while (written < payload.length) {
	const tail = Atomics.load(views.ctrl, IN_TAIL);
	const free = inputCap - (head - tail);
	if (free <= 0) {
		await sleep(25);
		continue;
	}
	const n = Math.min(free, payload.length - written);
	for (let i = 0; i < n; i += 1) {
		views.input[(head + i) & inputMask] = payload[written + i];
	}
	written += n;
	head += n;
	Atomics.store(views.ctrl, IN_HEAD, head);
	Atomics.notify(views.ctrl, IN_HEAD, n);
}
const target = head;

/* 3. Wait until the worker side consumed everything (bounded 120s). */
{
	const deadline = Date.now() + 120000;
	while (Date.now() < deadline) {
		const tail = Atomics.load(views.ctrl, IN_TAIL);
		if (tail >= target) {
			parentPort.postMessage({ state: 'consumed', bytes: target });
			process.exit(0);
		}
		await sleep(25);
	}
}
parentPort.postMessage({
	state: 'consume-timeout',
	inTail: Atomics.load(views.ctrl, IN_TAIL),
	target,
});
process.exit(3);
