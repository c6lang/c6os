#!/usr/bin/env node
/*
 * check-rootfs-manifest.mjs — the deploy gate for the manifest↔container pair.
 *
 * `web/x64-alpine/rootfs-version.json` is the page's version key: the Worker
 * reads it on every boot and compares its `version` string with the copy
 * already in OPFS, so it must describe exactly the container this deploy
 * carries.  tools/wasm-browser/build-x64-alpine.mjs already checks that against
 * the SOURCE tree; this runs on the tree that is actually pushed (web/dist on
 * the build runner, the gh-pages checkout on the deploy step), where a renamed
 * file or a lost copy would otherwise ship as a permanent 404.
 *
 * What it refuses:
 *   - a manifest that does not parse, has the wrong format, or is not exactly
 *     one `default` asset (the single-file container);
 *   - an asset without a version, a 64-hex sha256 or a positive byte count;
 *   - a first URL that is not a same-origin `./` path (a Release download URL
 *     answers without Access-Control-Allow-Origin, so it can never be the
 *     browser's source — see tools/x64-rootfs-publish.mjs);
 *   - a missing staged file, or one whose byte count / sha256 differ;
 *   - a container digest that is not the two 32-hex halves the page joins
 *     (`containerSha256Head` + `containerSha256Tail`; one 64-hex key would be
 *     an 89-codepoint manifest line and JSON has no comment syntax).
 *
 * Usage:
 *   node tools/ci/check-rootfs-manifest.mjs --dist web/dist \
 *     [--manifest web/dist/rootfs-version.json]
 *
 * Exit codes: 0 the staged container matches the manifest; 1 a mismatch.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

const FORMAT = 'c6os-rootfs-distribution/1';
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const fail = (message) => {
  console.error('::error::' + message);
  process.exit(1);
};

/* The container digest travels as two 32-hex keys and the page joins them
 * (web/x64-alpine/web/rootfs-cache.mjs).  A manifest that carries the old
 * single key, or only one half, would boot with the second integrity gate
 * silently skipped, so the deploy stops here instead. */
function joinContainerSha256(asset) {
  if (asset.containerSha256 !== undefined) {
    return { error: 'carries one containerSha256; split it into'
      + ' containerSha256Head + containerSha256Tail (32 hex each)' };
  }
  const head = asset.containerSha256Head;
  const tail = asset.containerSha256Tail;
  if (head === undefined && tail === undefined) return { digest: '' };
  if (!HEX32.test(String(head)) || !HEX32.test(String(tail))) {
    return { error: 'has a malformed containerSha256Head/Tail (32 lowercase'
      + ' hex each)' };
  }
  return { digest: head + tail };
}

async function main(argv) {
  let dist = null;
  let manifestRel = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dist') dist = path.resolve(argv[++i]);
    else if (argv[i] === '--manifest') manifestRel = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: node tools/ci/check-rootfs-manifest.mjs --dist'
        + ' <dir> [--manifest <dir>/rootfs-version.json]');
      return;
    } else fail('unknown argument: ' + argv[i]);
  }
  if (!dist) fail('--dist is required');
  const manifestPath = manifestRel
    ? path.resolve(manifestRel)
    : path.join(dist, 'rootfs-version.json');

  let text;
  try {
    text = await fsp.readFile(manifestPath, 'utf8');
  } catch (err) {
    fail('cannot read ' + manifestPath + ': ' + (err && err.message));
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    fail(manifestPath + ' is not valid JSON: ' + (err && err.message));
  }
  if (doc.format !== FORMAT) {
    fail('manifest format is ' + JSON.stringify(doc.format)
      + ', expected ' + FORMAT);
  }
  if (!Array.isArray(doc.assets) || doc.assets.length !== 1) {
    fail('manifest must list exactly one asset (the single-file container),'
      + ' found ' + (Array.isArray(doc.assets) ? doc.assets.length : 'none'));
  }
  const asset = doc.assets[0];
  if (asset.slot !== 'default') {
    fail('the single asset must be slot "default", got '
      + JSON.stringify(asset.slot));
  }
  if (typeof asset.version !== 'string' || !asset.version.length
    || asset.version.length > 64) {
    fail('slot default has no usable version string');
  }
  if (!HEX64.test(String(asset.sha256))) {
    fail('slot default has no sha256 (64 lowercase hex)');
  }
  if (!Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
    fail('slot default has no positive byte count');
  }
  const csha = joinContainerSha256(asset);
  if (csha.error) fail('slot default ' + csha.error);
  const urls = Array.isArray(asset.urls) ? asset.urls : [];
  if (!urls.length) fail('slot default lists no URL');
  const first = String(urls[0]);
  if (!first.startsWith('./')) {
    fail('slot default urls[0] is ' + first + ', not a same-origin ./ path:'
      + ' a GitHub Release URL answers without Access-Control-Allow-Origin,'
      + ' so a browser cannot fetch it');
  }
  if (first.includes('..')) {
    fail('slot default urls[0] escapes the tree: ' + first);
  }

  const staged = path.join(dist, first.slice(2));
  let bytes;
  try {
    bytes = await fsp.readFile(staged);
  } catch (err) {
    fail('manifest names ' + first + ' but ' + staged + ' is not staged ('
      + (err && err.message) + ')');
  }
  if (bytes.length !== asset.bytes) {
    fail(staged + ' is ' + bytes.length + ' B, manifest says ' + asset.bytes
      + ' B: re-run tools/x64-rootfs-publish.mjs');
  }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== asset.sha256) {
    fail(staged + ' has sha256 ' + got + ', manifest says ' + asset.sha256);
  }
  const total = (await fsp.readdir(dist, { recursive: true }))
    .filter((rel) => rel && !rel.endsWith('/'));
  console.log('[rootfs-manifest] OK: slot default version ' + asset.version
    + ' -> ' + first + ' ' + bytes.length + ' B sha256 ' + got.slice(0, 16)
    + '…' + (csha.digest ? ', container ' + csha.digest.slice(0, 16) + '…' : '')
    + '; ' + total.length + ' staged files, exactly one container');
}

main(process.argv.slice(2)).catch((err) => {
  console.error('[rootfs-manifest] FAIL: ' + ((err && err.message) || err));
  process.exit(1);
});