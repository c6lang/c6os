#!/usr/bin/env python3
"""Rough timing/correctness comparison for the x86_64 -> wasm AOT spike.

Reference points:
  * native:  run the static x86_64 ELF directly;
  * qemu:    qemu-x86_64, a dynamic binary translator (NOT wasm AOT);
  * wasm:    the module produced by lift_x86_64_to_llvm.py + LLVM 19, run by
             Node via run_wasm.mjs.

The wasm number is measured in-process (module compiled once, one
WebAssembly.Instance per iteration) so Node's process startup is excluded.
Native/qemu numbers include process startup.  The second "node whole
process" line is provided so the comparison is not hidden.  For the loop
probe the loop dominates, so the numbers are comparable in practice.
"""

from __future__ import annotations

import argparse
import json
import platform
import statistics
import subprocess
import sys
import time
from pathlib import Path


def tool_version(cmd):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        return (r.stdout or r.stderr).splitlines()[0].strip()
    except Exception as e:  # noqa: BLE001 - best-effort environment record
        return f"<unavailable: {e}>"


def cpu_model():
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or "unknown"


def timed(cmd, iterations, warmup=1):
    for _ in range(warmup):
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    samples = []
    codes = set()
    for _ in range(iterations):
        t0 = time.perf_counter()
        r = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        samples.append((time.perf_counter() - t0) * 1000.0)
        codes.add(r.returncode)
    return {
        "median_ms": statistics.median(samples),
        "min_ms": min(samples),
        "max_ms": max(samples),
        "exit_codes": sorted(codes),
        "samples": len(samples),
    }


def run_capture(cmd):
    return subprocess.run(cmd, capture_output=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent))
    ap.add_argument("--node", default="node")
    ap.add_argument("--qemu", default="qemu-x86_64")
    ap.add_argument("--skip-qemu", action="store_true")
    args = ap.parse_args()

    root = Path(args.root)
    build = root / "build"
    runner = str(root / "run_wasm.mjs")
    hello = build / "hello_x86_64"
    loop = build / "sumloop_x86_64"
    hello_wasm = build / "hello_x86_64.wasm"
    hello_manifest = build / "hello_x86_64.manifest.json"
    loop_wasm = build / "sumloop_x86_64.wasm"
    loop_manifest = build / "sumloop_x86_64.manifest.json"

    for p in (hello, loop, hello_wasm, hello_manifest, loop_wasm, loop_manifest):
        if not p.exists():
            sys.exit(f"missing {p}; run build_and_verify.sh first")

    # ---- correctness --------------------------------------------------
    native_hello = run_capture([str(hello)])
    wasm_hello = run_capture([args.node, runner, "--wasm", str(hello_wasm),
                              "--manifest", str(hello_manifest)])
    if native_hello.stdout != wasm_hello.stdout:
        sys.exit(f"hello stdout mismatch: native={native_hello.stdout!r} "
                 f"wasm={wasm_hello.stdout!r}")
    if native_hello.returncode != wasm_hello.returncode:
        sys.exit("hello exit code mismatch")
    qemu_hello = None
    if not args.skip_qemu:
        qemu_hello = run_capture([args.qemu, str(hello)])
        if qemu_hello.stdout != native_hello.stdout:
            sys.exit("qemu hello stdout mismatch")

    native_loop = run_capture([str(loop)])
    wasm_loop = run_capture([args.node, runner, "--wasm", str(loop_wasm),
                             "--manifest", str(loop_manifest)])
    if native_loop.returncode != wasm_loop.returncode:
        sys.exit(f"loop exit mismatch: native={native_loop.returncode} "
                 f"wasm={wasm_loop.returncode}")
    qemu_loop = None
    if not args.skip_qemu:
        qemu_loop = run_capture([args.qemu, str(loop)])
        if qemu_loop.returncode != native_loop.returncode:
            sys.exit("qemu loop exit mismatch")

    # ---- timings ------------------------------------------------------
    hello_native = timed([str(hello)], 30)
    hello_node = timed([args.node, runner, "--wasm", str(hello_wasm),
                        "--manifest", str(hello_manifest)], 10)
    wasm_hello_bench = json.loads(subprocess.run(
        [args.node, runner, "--wasm", str(hello_wasm),
         "--manifest", str(hello_manifest), "--bench", "--iterations", "300"],
        capture_output=True, text=True, check=True).stdout)
    loop_native = timed([str(loop)], 5)
    wasm_loop_bench = json.loads(subprocess.run(
        [args.node, runner, "--wasm", str(loop_wasm),
         "--manifest", str(loop_manifest), "--bench", "--iterations", "3"],
        capture_output=True, text=True, check=True).stdout)

    hello_qemu = loop_qemu = None
    if not args.skip_qemu:
        hello_qemu = timed([args.qemu, str(hello)], 20)
        loop_qemu = timed([args.qemu, str(loop)], 3)

    env = {
        "host": platform.platform(),
        "cpu": cpu_model(),
        "python": sys.version.split()[0],
        "node": tool_version([args.node, "--version"]),
        "clang": tool_version(["clang", "--version"]),
        "qemu": "skipped" if args.skip_qemu else tool_version([args.qemu, "--version"]),
        "wasm_hello_per_iter_ms": wasm_hello_bench["per_iter_ms"],
        "wasm_loop_per_iter_ms": wasm_loop_bench["per_iter_ms"],
        "wasm_hello_stdout": wasm_hello_bench["last_stdout"],
    }

    def ratio(a, b):
        return f"{a / b:.2f}x" if b else "-"

    rows = []
    rows.append((
        "hello (one run, spawn included)",
        f"{hello_native['median_ms']:.3f}",
        f"{hello_qemu['median_ms']:.3f}" if hello_qemu else "-",
        f"{wasm_hello_bench['per_iter_ms']:.3f}*",
        ratio(wasm_hello_bench["per_iter_ms"], hello_native["median_ms"]),
        ratio(hello_qemu["median_ms"], hello_native["median_ms"]) if hello_qemu else "-",
    ))
    rows.append((
        "sumloop (100M iter, in-process)",
        f"{loop_native['median_ms']:.1f}",
        f"{loop_qemu['median_ms']:.1f}" if loop_qemu else "-",
        f"{wasm_loop_bench['per_iter_ms']:.1f}",
        ratio(wasm_loop_bench["per_iter_ms"], loop_native["median_ms"]),
        ratio(loop_qemu["median_ms"], loop_native["median_ms"]) if loop_qemu else "-",
    ))

    print("environment:")
    print(f"  host: {env['host']}")
    print(f"  cpu:  {env['cpu']}")
    print(f"  node: {env['node']}")
    print(f"  clang: {env['clang']}")
    print(f"  qemu: {env['qemu']}")
    print()
    print("| workload | native x86_64 (ms) | qemu-x86_64 (ms) | AOT wasm (ms) | wasm/native | qemu/native |")
    print("|---|---:|---:|---:|---:|---:|")
    for r in rows:
        print("| " + " | ".join(r) + " |")
    print()
    print(f"* hello wasm is in-process instantiate+run over 300 iterations; "
          f"node whole-process median is {hello_node['median_ms']:.1f} ms "
          f"(Node startup dominates).")
    print(f"  native/qemu medians: hello n={hello_native['samples']}/"
          f"{hello_qemu['samples'] if hello_qemu else 0}, "
          f"loop n={loop_native['samples']}/{loop_qemu['samples'] if loop_qemu else 0}.")
    print(f"  loop exit codes: native={native_loop.returncode}, "
          f"qemu={qemu_loop.returncode if qemu_loop else '-'}, "
          f"wasm={wasm_loop_bench['exit_codes'][0]}.")
    print(f"  hello output: {native_hello.stdout!r}")
    print()
    print("json: " + json.dumps({
        "environment": env,
        "hello": {"native": hello_native, "qemu": hello_qemu,
                  "wasm_in_process": wasm_hello_bench,
                  "node_whole_process": hello_node,
                  "stdout": native_hello.stdout.decode(errors="replace")},
        "sumloop": {"native": loop_native, "qemu": loop_qemu,
                    "wasm_in_process": wasm_loop_bench,
                    "exit_codes": {"native": native_loop.returncode,
                                   "qemu": qemu_loop.returncode if qemu_loop else None,
                                   "wasm": wasm_loop_bench["exit_codes"][0]}},
    }, sort_keys=True))


if __name__ == "__main__":
    main()
