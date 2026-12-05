#!/usr/bin/env python3
"""GNU-time replacement (this host has no /usr/bin/time) with process-tree RSS.

usage: mtime.py [--timeout SEC] [--label NAME] [--out FILE] -- cmd [args...]

Prints one tab-separated line on stdout:

    MTIME <label> wall=<s> maxrss=<MB> treemax=<MB> rc=<n> out=<bytes> cpu=.. sys=..

  maxrss   wait4()/RUSAGE_CHILDREN ru_maxrss: peak RSS of the largest single
           process  -> what `/usr/bin/time -v` calls "Maximum resident set size"
  treemax  peak of the SUM of RSS over the child and all its descendants,
           sampled every 250 ms -> the number that matters for "will this take
           the machine into swap", especially for a parallel -j build.

On timeout the whole process group is SIGKILLed so a clang/lld pair never
outlives the measurement, and rc is reported as 124.
"""
import argparse
import os
import resource
import signal
import subprocess
import sys
import threading
import time

PAGE = os.sysconf("SC_PAGE_SIZE")


def _ppid_map():
    ppid = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/stat" % name, "rb") as f:
                data = f.read()
            rp = data.rfind(b")")
            fields = data[rp + 2 :].split()
            ppid[int(name)] = int(fields[1])
        except (OSError, IndexError, ValueError):
            continue
    return ppid


def _rss_kb(pid):
    try:
        with open("/proc/%d/statm" % pid, "rb") as f:
            return int(f.read().split()[1]) * PAGE // 1024
    except (OSError, IndexError, ValueError):
        return 0


class Sampler(threading.Thread):
    def __init__(self, root, interval=0.25):
        super().__init__(daemon=True)
        self.root = root
        self.interval = interval
        self.peak = 0
        self.stop = False

    def run(self):
        while not self.stop:
            ppid = _ppid_map()
            kids = {self.root}
            changed = True
            while changed:
                changed = False
                for p, pp in ppid.items():
                    if pp in kids and p not in kids:
                        kids.add(p)
                        changed = True
            total = sum(_rss_kb(p) for p in kids)
            self.peak = max(self.peak, total)
            time.sleep(self.interval)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--timeout", type=float, default=0.0)
    ap.add_argument("--label", default="cmd")
    ap.add_argument("--out", default="")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd and a.cmd[0] == "--" else a.cmd
    if not cmd:
        ap.error("no command")

    t0 = time.time()
    p = subprocess.Popen(cmd, start_new_session=True)
    samp = Sampler(p.pid)
    samp.start()
    rc = None
    try:
        rc = p.wait(timeout=a.timeout if a.timeout > 0 else None)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.wait()
        rc = 124
    wall = time.time() - t0
    time.sleep(0.3)  # let the sampler see the last spike
    samp.stop = True
    samp.join(timeout=2)

    ru = resource.getrusage(resource.RUSAGE_CHILDREN)
    size = "-"
    if a.out:
        try:
            size = str(os.path.getsize(a.out))
        except OSError:
            size = "-"
    print(
        "MTIME\t%s\twall=%.1fs\tmaxrss=%dMB\ttreemax=%dMB\trc=%d\tout=%s\tcpu=%.1fs\tsys=%.1fs"
        % (
            a.label,
            wall,
            ru.ru_maxrss // 1024,
            samp.peak // 1024,
            rc,
            size,
            ru.ru_utime,
            ru.ru_stime,
        ),
        flush=True,
    )
    return 0 if rc == 0 else 1


if __name__ == "__main__":
    sys.exit(main())