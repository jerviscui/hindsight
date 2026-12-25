/**
 * oh-my-pi's extension entrypoint (`omp`, npm `@oh-my-pi/pi-coding-agent`).
 *
 * OMP discovers `.js`/`.ts` files under `~/.omp/agent/extensions/` (or configured extension paths)
 * and calls the default export with its ExtensionAPI. OMP is a fork of pi, so the adapter lives in
 * src/harness/omp-extension.ts and reuses the shared RuntimeCore, while keeping OMP's own identity
 * for config lookup, `{harness}` templating, diagnostics and document tags.
 */
import { createOmpExtension, type OmpExtensionFactory } from "./harness/omp-extension";

const extension: OmpExtensionFactory = createOmpExtension("omp");

export { extension };
export default extension;
