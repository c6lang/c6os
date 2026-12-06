# Wiring the all-applet suite into `tools/x64lang-parity.mjs`

The generic parity harness (`tools/x64lang-parity.mjs`) owns `run`/`suite`,
the corpus format and the first-diff report.  The 405-applet corpus lives in
this directory and is executed by `all-applets.mjs`; the harness only needs
two lines so `suite --all-applets` is routed here.  Nothing in the harness's
own code or corpus changes.

```js
// tools/x64lang-parity.mjs, at the top of the imports
import { handleAllApplets } from './parity/harness-dispatch.mjs';

// first statement of main(), before the harness parses its own arguments
if (await handleAllApplets(process.argv.slice(2))) return;
```

That is the whole patch.  `handleAllApplets()` returns `false` when
`--all-applets` is absent, so every existing harness invocation is unchanged.
Flags understood after `suite --all-applets`:

```
--backend ir|auto|direct   recorded provenance (default ir)
--jobs N                   parallel cases (default 4)
--timeout-ms N             per-case timeout (default 20000; FAILED-TIMEOUT is a failure)
--filter RE                only applets matching RE
--image REF                native busybox image (default busybox:1.36.1-uclibc)
--guest PATH               wasm guest (default build/parity/guest.wasm)
--firmware PATH            guest firmware (default build/parity/guest.c6img.gz)
--json FILE                per-case result document
--dry-run                  validate corpus/fixtures, no docker, no wasm
```

then:

```
node tools/x64lang-parity.mjs suite --all-applets --backend ir
node tools/x64lang-parity.mjs suite --all-applets --backend direct --jobs 8
```

The summary line and exit code are the same contract as the standalone
runner: `applets 405, cases 405, byte-identical N, mismatched M, excluded K
(reasons: ...)`, exit 1 on any mismatch/`FAILED-TIMEOUT`/unexplained
exclusion.  If the harness's own summary printer has a different shape,
`handleAllApplets` writes this line itself; the monitor can also consume the
`--json` document and print it with the harness's formatter.
