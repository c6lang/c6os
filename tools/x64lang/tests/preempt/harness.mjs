/* /tmp/preempt/test.mjs -- preemption harness.
 *
 * Runs one lifted guest to completion and reports what the scheduler did:
 * switches, preemption points hit, and (from the switch trace) the worst
 * latency between two preemption points, converted to guest instructions and
 * microseconds.
 *
 * node test.mjs --wasm fx/spinners-preempt.wasm --spawn 0x401031 \
 *               --watch 0x402008 --quantum 20000 [--wall 5000 --wall-period 32]
 *               [--watch-tid 1] [--bound-instr 100000] [--bound-us 1000] [--json]
 *
 * Exit status: 0 when the guest exited 0 and every --bound-* assertion held,
 * 1 when the guest failed or an assertion failed.
 */
import { createHost, outText, errText, GuestExit } from './guest-host.mjs';

function arg(name, def) {
    const i = process.argv.indexOf(name);
    return i < 0 ? def : process.argv[i + 1];
}
function flag(name) { return process.argv.includes(name); }
function hex(v) { return v === undefined ? 0 : Number(BigInt(v)); }

const wasm = arg('--wasm');
if (!wasm) { console.error('need --wasm'); process.exit(2); }
const spawn = hex(arg('--spawn', '0'));
const watch = hex(arg('--watch', '0'));
const quantum = Number(arg('--quantum', '20000'));
const wallNs = Number(arg('--wall', '0'));
const wallPeriod = Number(arg('--wall-period', '0'));
const watchTid = Number(arg('--watch-tid', '-1'));
const poll = Number(arg('--poll', '1'));
const expectRip = hex(arg('--expect-rip', '0'));
const stopAfter = Number(arg('--stop', '0'));
const boundInstr = Number(arg('--bound-instr', '0'));
const boundUs = Number(arg('--bound-us', '0'));
/* --expect-trap K: the run is supposed to die with guest trap reason K (a
 * deliberate bound -- the return-stack depth trap, reason 9), so the guest's
 * non-zero exit is the pass condition rather than a failure. */
const expectTrap = Number(arg('--expect-trap', '0'));
const expectExit = Number(arg('--expect-exit', expectTrap ? '132' : '0'));
const label = arg('--label', wasm.split('/').pop());
const json = flag('--json');

const host = await createHost(wasm, {});
const ex = host.exports;
const preemptBuild = !!ex.x64_sched_enter;
if (preemptBuild) {
    if (spawn) ex.x64_sched_spawn(BigInt(spawn));
    if (quantum) ex.x64_sched_set_quantum(BigInt(quantum));
    if (wallNs) ex.x64_sched_set_wall(BigInt(wallNs), BigInt(wallPeriod || 32));
    if (watch) ex.x64_sched_watch(BigInt(watch));
    if (ex.x64_sched_set_poll) ex.x64_sched_set_poll(BigInt(poll));
}

const t0 = process.hrtime.bigint();
let code = null, err = null, report_trap = null;
try {
    code = Number(ex._start());
} catch (e) {
    if (e instanceof GuestExit) code = e.code;
    else err = e;
}
const t1 = process.hrtime.bigint();
if (err) { console.error(`${label}: host error: ${err.stack || err}`); process.exit(1); }

if (ex.x64_last_trap) {
    report_trap = {
        kind: Number(ex.x64_last_trap()),
        mod: ex.x64_last_trap_module ? Number(ex.x64_last_trap_module()) : -1,
        off: ex.x64_last_trap_offset ? Number(ex.x64_last_trap_offset()) : -1,
    };
}
const switches = preemptBuild ? Number(ex.x64_sched_switches()) : 0;
const preempts = preemptBuild ? Number(ex.x64_sched_preempts()) : 0;
const wallHits = preemptBuild ? Number(ex.x64_sched_wall_hits()) : 0;
const n = preemptBuild ? Number(ex.x64_sched_trace_count()) : 0;
const traceOff = preemptBuild ? Number(ex.x64_sched_trace()) : 0;
const mem = new DataView(host.memRef.mem.buffer);
const tr = [];
for (let i = 0; i < n; i++) {
    const o = traceOff + i * 32;
    tr.push({
        tid: Number(mem.getBigUint64(o, true)),
        rip: Number(mem.getBigUint64(o + 8, true)),
        watched: Number(mem.getBigUint64(o + 16, true)),
        ms: Number(mem.getBigUint64(o + 24, true)) / 1e6,
    });
}
/* Slice = the run of one task between two switch-in points. Only the task that
 * owns the watched cell says anything about guest progress, so the latency
 * statistics use the slices of --watch-tid (default: whichever task moved the
 * counter most). */
let tid = watchTid;
if (tid < 0) {
    const moved = new Map();
    for (let i = 0; i + 1 < tr.length; i++) {
        const d = tr[i + 1].watched - tr[i].watched;
        if (d > 0) moved.set(tr[i].tid, (moved.get(tr[i].tid) || 0) + d);
    }
    let best = -1, bestD = 0;
    for (const [k, v] of moved) if (v > bestD) { best = k; bestD = v; }
    tid = best;
}
const slices = [];
for (let i = 0; i + 1 < tr.length; i++) {
    if (tr[i].tid !== tid) continue;
    slices.push({
        instr: tr[i + 1].watched - tr[i].watched,
        us: (tr[i + 1].ms - tr[i].ms) * 1000,
        from: tr[i].rip, to: tr[i + 1].rip,
    });
}
/* V8 tiers the hot loop up during the first slices, so the first few are
 * reported separately instead of hiding the steady-state worst case. */
const warm = slices.slice(3);
const usSorted = slices.map((s) => s.us).sort((a, b) => a - b);
const pct = (p) => (usSorted.length ? usSorted[Math.min(usSorted.length - 1, Math.floor(usSorted.length * p))] : 0);
const maxInstr = slices.reduce((a, s) => Math.max(a, s.instr), 0);
const maxUs = slices.reduce((a, s) => Math.max(a, s.us), 0);
const maxUsWarm = warm.reduce((a, s) => Math.max(a, s.us), 0);
const meanUs = slices.length ? slices.reduce((a, s) => a + s.us, 0) / slices.length : 0;
const meanUsWarm = warm.length ? warm.reduce((a, s) => a + s.us, 0) / warm.length : 0;
const totalUs = Number(t1 - t0) / 1000;
const perSwitchNs = switches ? (totalUs * 1000) / switches : 0;

const rips = [...new Set(tr.map((t) => t.rip))].sort((a, b) => a - b);
const report = {
    label,
    preemptBuild,
    guestExit: code,
    hostMs: +(totalUs / 1000).toFixed(3),
    switches, preempts, wallHits,
    traceEntries: n,
    watchedTid: tid,
    slices: slices.length,
    maxInstr, maxUs: +maxUs.toFixed(3), maxUsWarm: +maxUsWarm.toFixed(3),
    meanUs: +meanUs.toFixed(3), meanUsWarm: +meanUsWarm.toFixed(3),
    p50Us: +pct(0.5).toFixed(3), p99Us: +pct(0.99).toFixed(3),
    perSwitchNs: +perSwitchNs.toFixed(1),
    stdout: outText(host).slice(0, 200),
    stderr: errText(host).slice(0, 200),
    trap: report_trap,
    rips: rips.map((r) => '0x' + r.toString(16)),
    expectRipHit: expectRip ? rips.includes(expectRip) : null,
};
const trapReason = (() => {
    const m = /reason (\d+)/.exec(errText(host));
    return m ? Number(m[1]) : 0;
})();
const fail = [];
if (expectRip && !rips.includes(expectRip))
    fail.push(`no switch-in at 0x${expectRip.toString(16)} (saw ${rips.slice(0, 8).map((r) => '0x' + r.toString(16)).join(',')})`);
if (expectTrap) {
    if (trapReason !== expectTrap)
        fail.push(`expected trap reason ${expectTrap}, saw ${trapReason || 'none'}`);
    if (code !== expectExit) fail.push(`guest exit ${code} (expected ${expectExit})`);
} else if (code !== 0) fail.push(`guest exit ${code}`);
if (boundInstr && maxInstr > boundInstr) fail.push(`maxInstr ${maxInstr} > ${boundInstr}`);
if (boundUs && maxUs > boundUs) fail.push(`maxUs ${maxUs.toFixed(1)} > ${boundUs}`);
report.pass = fail.length === 0;
report.fail = fail;

if (json) console.log(JSON.stringify(report, null, 2));
else {
    console.log(`${label}`);
    console.log(`  exit=${code} host=${report.hostMs}ms switches=${switches} preempts=${preempts} wallHits=${wallHits}`);
    console.log(`  slices(task ${tid})=${slices.length} maxInstr=${maxInstr} maxUs=${report.maxUs} (warm ${report.maxUsWarm}) p50=${report.p50Us} p99=${report.p99Us} mean=${report.meanUs} (warm ${report.meanUsWarm})`);
    if (report.stdout) console.log(`  stdout=${JSON.stringify(report.stdout)}`);
    if (report.stderr) console.log(`  stderr=${JSON.stringify(report.stderr)}`);
    if (code !== 0 && report.trap) console.log(`  trap=${JSON.stringify(report.trap)}`);
    if (fail.length) console.log(`  FAIL: ${fail.join('; ')}`);
}
process.exit(report.pass ? 0 : 1);
