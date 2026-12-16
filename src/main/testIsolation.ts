// Vitest sets VITEST before it imports setup files. Keep the check at the
// effect boundary, independent of module caching, mock order or setup hooks.
const isolatedAtLoad = !!(process.env.VITEST || process.env.NIMIS_ISOLATED_TEST);
export function isolatedTest(): boolean {
  return isolatedAtLoad || !!(process.env.VITEST || process.env.NIMIS_ISOLATED_TEST);
}
