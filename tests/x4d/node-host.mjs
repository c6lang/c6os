/*
 * node-host.mjs — the Node host bindings for web/adapter.mjs.
 *
 * The implementation moved to tools/c6os-arch/c6os-arch-node.mjs: the c6os
 * arch layer (docs/c6os-arch.md §4.2) owns the single MemoryTty + loadImage
 * source, and the x4d tests keep importing it from here unchanged.
 *
 * Only these bindings differ between Node and the browser Worker:
 *   - a deterministic in-memory TTY (scripted input, captured output);
 *   - image loading from the build-image.mjs output.
 *
 * The adapter itself, the c6os kernel and the x64lang guest are identical.
 */
export { loadImage, MemoryTty } from '../../tools/c6os-arch/c6os-arch-node.mjs';