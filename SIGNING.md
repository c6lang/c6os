# SIGNING — c6app packages (`c6os-app/1`)

Normative spec: `docs/c6os-wasm-linux-app.md` §8 (签名) and §0.2 (容器).
Implementation: `tools/c6app-manifest.mjs` (library, no dependencies),
`tools/c6app-sign.mjs` (CLI), `tools/c6app-sign.test.mjs` (the matrix below).
Container/installer background: `docs/x64-installer.md`.

Signing binds **application identity + the set of instruction formats + every
artifact byte**.  A verifier that has a trust anchor and a package can answer
“did this publisher produce exactly these bytes for this app?” without a
network or a key server.

## 1. Container and where the signature lives

A package is a `c6os-app/1` tar whose **first regular member is
`manifest.json`**; the manifest declares `artifacts[]` (`format`, `path`,
`sha256`, `size`, and for `c6wasm` the `module` block).  Signatures are the
top-level `signatures` array of that same manifest:

```json
"signatures": [
  { "alg": "ed25519", "keyId": "9f3c…", "sig": "base64…", "role": "publisher" }
]
```

`signatures` is **excluded** from the digest, so adding, removing or re-signing
a package does not invalidate the other signatures, and signing twice with the
same key is byte-identical (Ed25519 is deterministic; the CLI's tar writer uses
mtime 0 and fixed modes).  Private keys never enter the container: the build
farm signs in the last packing step.

## 2. Canonical form (§8.1)

`canonicalize(manifest)` is JSON with:

* keys sorted by their **UTF-8 bytes** (not UTF-16 code units — an independent
  C implementation can reproduce it);
* no insignificant whitespace (`{"a":1,"b":2}`);
* numbers in the shortest round-trip decimal (`6.0` → `6`, `-0` → `0`,
  `1e21` → `1e+21`); non-finite numbers, `undefined`, functions and cycles are
  rejected;
* strings escaped with `JSON.stringify` rules; output is UTF-8;
* top-level `signatures` removed.

Two-pass rule: `canonicalize(JSON.parse(canonicalize(m))) === canonicalize(m)`.
The tests permute key order and re-serialize to pin it.

## 3. Digest (§8.1) — exact byte definition

```
canonical = UTF-8( canonicalize(manifest) )              # signatures removed
lines     = for each artifact, in array order:
              "artifact " + format + "|" + path + "|" + sha256 + "|" + size + "\n"
preimage  = "c6os-app/1:manifest-digest\n" +
            "manifest " + decimal(byteLength(canonical)) + "\n" + canonical +
            "artifacts " + decimal(count) + "\n" + concat(lines)
digest    = sha256(preimage)          # 32 bytes; manifestDigest() = lowercase hex
```

The length prefix on `canonical` and the count prefix on the artifact lines make
the preimage unambiguous.  `format` and `path` are validated to exclude `|`,
newline and NUL, so the `|`-joined fields cannot be re-split.  The canonical
manifest already carries every artifact's metadata (module block included); the
four-component lines bind exactly the fields §8.1 names.  Array order is part of
the identity (artifacts are not sorted).

### Test vector (use this to align the C verifier)

Artifact bytes `demo\n` (sha256 `eb9c26ba…a80604`), one `x64` artifact:

```
canonical = {"app":{"abi":"c6os-linux/1","entry":"/bin/demo","name":"demo","needs":[],"version":"1.0"},"artifacts":[{"format":"x64","path":"/bin/demo","sha256":"eb9c26baee47f19e4993a77bca936d0ff09e355a82d3db79bf154ebff1a80604","size":5}],"format":"c6os-app/1","install":{"links":[],"modulesDir":"/usr/lib/c6os-modules"}}
manifest digest = 90a6649d3f20aaccd117056c906e61a7931e5f85ff59c5652a2d595acc60b013
```

A throwaway Ed25519 key for the same digest (public test material, not a
secret):

```
raw public key (32 B, base64) = t85fPmEMMkrppFynDTN/JLSSEfuZ7nW9aBk9S7Sb3QU=
keyId (sha256(raw)[0..16], hex) = ed7e593170381f511c47319ab444a36d
sig over the 32 digest bytes (base64) = uVTlmKrrAQS/wOwmzhS4O4c+uz3yx/Q1ZTs49D9gnXcFGK81ynJ5PERm2bl4BksHPP1iRbhvpBeLC81iYSHCCA==
```

## 4. Signature entries and keyIds (§8.2)

| field | rule |
|---|---|
| `alg` | `ed25519` (required) or `ecdsa-p256-sha256` (optional, DER signature over the same 32 digest bytes) |
| `keyId` | first **16 bytes** of `sha256(raw public key)`, lowercase hex → 32 chars. Raw = the 32-byte Ed25519 key, or the 65-byte uncompressed P-256 point |
| `sig` | standard base64 of the signature over the 32 digest bytes (not over the hex string) |
| `role` | `publisher` / `repository` / `distro` — policy input, not a permission by itself |

## 5. Trust store and policy (§8.3)

* Trust anchors: `<trustDir>/<keyId>.pub`.  The file is the public key plus
  optional `#` comments — either a SPKI PEM or **base64 of the raw key** (what
  `keygen`/`trust add` write, so the C verifier needs no ASN.1 parser).  A file
  whose content hashes to a different keyId than its name is rejected: renaming
  a key never widens the trust set.
* Revocation: `<revokedDir>/<keyId>` exists ⇒ revoked.  The default
  `revokedDir` is `trustDir`'s sibling `revoked.d` (i.e. `/etc/c6os/trust.d` →
  `/etc/c6os/revoked.d`).  A revoked keyId is **fatal under every policy**,
  including `allow-unsigned`: revocation is an explicit decision.
* Policy (`/etc/c6os/install.conf` `signature-policy`):

| policy | accepted | result on unsigned package |
|---|---|---|
| `require` (production default) | ≥1 signature that is trusted, non-revoked and cryptographically valid | reject `-ENOSIG` |
| `allow-unsigned` (dev) | any package; trusted+valid ⇒ secure, otherwise `insecure:true` | install with `verified:false, insecure:true` |
| `strict` | **every** signature trusted + valid, and ≥1 of role `publisher` | reject `-ENOSIG` |

  Untrusted extra signatures are reported but not fatal under `require` (one
  trusted publisher suffices); `strict` rejects them.  A signature that fails
  to parse or verify is always a verification failure — there is no
  “failed but continue” branch anywhere in the library.
* TOFU: the first signer keyId seen for an app is pinned in
  `/var/lib/c6os/trust.d/seen` (`{"version":1,"apps":{"<name>":{"keyId":…,
  "firstSeen":…,"rotatedFrom":…}}}`).  A different keyId is a rotation and
  requires explicit confirmation (`tofuCheck`/`tofuCommit`, CLI
  `verify --tofu-seen --tofu-confirm`).  A rotation transition package may
  carry both old and new signatures; the trust store still decides which keys
  are believable.

## 6. Error codes (§8.4)

Every reason string carries `keyId` and `alg` where one exists, plus the cause.

| code | when |
|---|---|
| `-ENOSIG` | policy requires a signature (or strict's publisher) and there is none |
| `-EKEYREJECTED` | unknown keyId, revoked keyId, bad signature, unsupported algorithm, trust anchor/file mismatch, TOFU rotation unconfirmed |
| `-EBADMSG` | manifest digest/bytes disagree, missing artifact bytes, size/sha256 mismatch, malformed signature entry, container not `c6os-app/1` |
| `-ENOTSUP` | unknown `artifacts[].format`, unparseable container form / PAX tar |
| `-EPOLICY` | unknown `signature-policy` value |

## 7. CLI

```
node tools/c6app-sign.mjs keygen --out DIR [--alg ed25519|ecdsa-p256-sha256] [--force]
node tools/c6app-sign.mjs sign <pkg-dir> --key k.pem --role publisher [--out out.tar] [--update-hashes]
node tools/c6app-sign.mjs sign --tar in.tar --key k.pem --role publisher --out out.tar
node tools/c6app-sign.mjs verify <pkg-dir|pkg.tar|manifest.json> --trust-dir DIR
                          [--policy require|allow-unsigned|strict] [--revoked-dir DIR] [--json]
                          [--tofu-seen FILE] [--tofu-confirm]
node tools/c6app-sign.mjs trust add DIR <private.pem|public.pem|key.pub>
node tools/c6app-sign.mjs trust remove DIR <keyId>
node tools/c6app-sign.mjs trust list DIR [--json]
node tools/c6app-sign.mjs trust revoke DIR <keyId> [--undo]
node tools/c6app-sign.mjs id --key k.pem
node tools/c6app-sign.mjs digest <pkg-dir|pkg.tar|manifest.json>
```

`keygen` writes `c6app-signing.pem` (0600), `c6app-signing.pub` (SPKI PEM) and
`trust.pub` (trust.d-shaped raw key).  `sign <pkg-dir>` is also the packer: it
writes a deterministic tar with `manifest.json` first and refuses to sign a
manifest whose declared `sha256`/`size` do not match the files on disk unless
`--update-hashes` says to adopt them.  `verify` on a bare `manifest.json` checks
signatures only (no bytes exist) and reports `artifacts: skipped`; a directory or
a tar is checked end to end.

Exit codes:

| code | meaning |
|---|---|
| 0 | ok |
| 1 | package rejected: bad/absent/revoked signature, digest or artifact mismatch, policy failure, TOFU rotation without confirmation |
| 2 | usage error: bad arguments, missing package path, malformed manifest JSON |
| 3 | key/trust material error: missing/unreadable key, nonexistent trust dir, anchor that does not match its keyId, keygen refusing to clobber |

## 8. Test matrix (`tools/c6app-sign.test.mjs`, `node --test`)

| case | assertion |
|---|---|
| canonical stability | re-serialization identical; `signatures` excluded; unicode key byte-order |
| shortest numbers | `6.0`/`-0`/`1e21`/`0.1`; NaN/∞/cycle rejected |
| input permutations | 6 key-order permutations digest identically |
| digest binding | `format`, `path`, `sha256`, `size`, module metadata, add/remove/reorder artifacts each move the digest |
| manifest tamper | one changed field (version) → `-EKEYREJECTED` |
| artifact tamper | one flipped blob byte → `-EBADMSG` with path |
| artifact table tamper | swapped path, changed format, added/removed artifact, changed module.kind → fail |
| artifacts (§8.4) | sha256, size, missing bytes → `-EBADMSG`; unknown format → `-ENOTSUP` |
| wrong key / unknown keyId | `-EKEYREJECTED`, reason carries keyId+alg |
| revoked keyId | `-EKEYREJECTED` under all three policies |
| missing signature | `require` → `-ENOSIG`, `allow-unsigned` → ok+`insecure`, `strict` → `-ENOSIG` |
| multiple signatures | one untrusted: `require` ok, `strict` fail; all trusted+publisher: both ok; repository-only: strict fail |
| anchor filename mismatch | `-EKEYREJECTED` |
| p256 | optional algorithm round-trips |
| TOFU | first-seen pin, same key, rotation blocked until confirmed, record updated |
| tar rules | manifest.json must be first; non-ustar rejected; bare manifest = signatures only |
| dir vs tar | `verifyPackageDir` and `verifyPackage` agree on digest/signer |
| CLI | keygen→sign→verify round-trip, tampered tar → exit 1 `-EBADMSG`, byte-identical re-sign, exit codes 0/1/2/3, `--json`, trust add/list/remove/revoke, `--tofu-seen` rotation gate, `--update-hashes` |
| real tarball | `sign`→`verify` on a `c6os-app/1` tar built by `tools/guest-installer/mkpkg.mjs` when present, else the in-test packer |

## 9. Integration notes (for the next patch — nothing here is wired yet)

The installer already has every primitive; the intended call is one function,
before anything is written to disk:

```js
import { verifyPackage } from './c6app-manifest.mjs';

const result = verifyPackage(tarBytes, {
  trustDir: '/etc/c6os/trust.d',    // anchors; <keyId>.pub
  revokedDir: '/etc/c6os/revoked.d',// default: trust.d's sibling revoked.d
  policy,                           // require | allow-unsigned | strict
});
if (!result.ok) {
  // result.code is -ENOSIG / -EKEYREJECTED / -EBADMSG / -ENOTSUP / -EPOLICY;
  // result.reasons already carry keyId+alg+path — surface them verbatim.
  // No "warn and continue": §8.4 forbids it.
}
```

Sketch of the host-installer option (the in-flight `tools/x64lang-install.mjs`
patch owns the file; this is the shape to add there):

```
--signature-policy require|allow-unsigned|strict   default: /etc/c6os/install.conf
--trust-dir DIR                                    default: /etc/c6os/trust.d
--revoked-dir DIR                                  default: <trust-dir>/../revoked.d
--tofu-seen FILE                                   default: /var/lib/c6os/trust.d/seen
--tofu-confirm                                     accept a key rotation explicitly
--insecure                                         = --signature-policy allow-unsigned;
                                                   must record verified:false, insecure:true
                                                   in the install manifest, and is refused
                                                   under strict
```

Integration points:

1. **Before extraction/translation**: `verifyPackage(tarBytes, …)` on the
   downloaded tar.  `-EBADMSG` covers “the artifact bytes are not what the
   signed manifest says”, so the translator never sees unverified bytes.
2. **Install manifest**: copy `app.format`, `digest`, `signerKeyId`,
   `signerRole`, `insecure` from the result into the `c6os-modules/1` record;
   `verified:false` is mandatory for `allow-unsigned`.
3. **TOFU**: after a green verify, `tofuCheck(seenFile, {app, keyId})` and
   `tofuCommit`; a rotation that is not confirmed is `-EKEYREJECTED`.
4. **Guest/loader (optional, §8.4)**: re-hash each installed module against the
   manifest's `sha256` before instantiation; reject with path + keyId.
5. **C verifier**: implement §3 with the vector above; trust anchors are the
   raw 32-byte base64 form; Ed25519 verification is a small public-domain
   implementation.  Keep the error strings shaped `<code>: keyId=<id>
   alg=<alg> <reason>` so operator logs match this CLI.

Schema compatibility: the constants and manifest rules here
(`PACKAGE_FORMAT`, `KNOWN_ARTIFACT_FORMATS`, `validateManifest`) intentionally
mirror `tools/verify-c6wasm.mjs` from the in-flight validator patch: same
container name, same `artifacts[].format` vocabulary, same “manifest.json
first” rule.  No file from that patch or the installer patch is modified here.